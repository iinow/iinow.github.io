---
layout: post
title: "Cursor-Based Pagination in Practice: From OFFSET Pitfalls to Keyset Indexes and Opaque Cursors"
summary: "OFFSET only says how many rows to skip. As pages get deep it degrades to O(N + K), and a single insert meanwhile shifts every boundary, so rows repeat or vanish. This walks through keyset predicates with an (created_at, id) tiebreaker, the opposite optimizer behavior of PostgreSQL row value comparison versus MySQL 8.0/8.4, the mixed sort direction and NULL traps, deriving hasNext from limit + 1 instead of COUNT(*), Spring Data Window<T> with KeysetScrollPosition, and an HMAC-signed opaque cursor API."
image: /img/og/cursor-pagination-design-en.png
image_alt: "Cursor-Based Pagination in Practice: From OFFSET Pitfalls to Keyset Indexes and Opaque Cursors"
category: Dev
lang: en
ref: cursor-pagination-design
permalink: /en/posts/cursor-pagination-design/
---

<dl class="facts">
  <div><dt>OFFSET cost</dt><dd>O(N<small> + K</small>)</dd></div>
  <div><dt>At 2M rows</dt><dd>300<small>ms → 0.1ms</small></dd></div>
  <div><dt>hasNext</dt><dd>limit<small> + 1</small></dd></div>
  <div><dt>Cursor</dt><dd>HMAC<small>-SHA256</small></dd></div>
</dl>

## "The first post on page 2 is the last post on page 1"

Monday morning brings a support ticket. "The post I saw on page 3 isn't on page 4." It is easy to reproduce. While you are reading the list, one new post is published, and every post after it shifts by one. Posts you already read come back, and one post you never read slips past you for good.

The cause is that `OFFSET` points at a **position**. `OFFSET 20` does not mean "start at the 21st post". It means "skip the first 20". Which 20 rows those are is decided by the data at the moment of the request, and that data may already be different by the moment of the response.

Cursor-based pagination — keyset pagination — remembers a **value** instead of a position. Not "after this post" but "after the row whose `created_at` is this and whose `id` is this". Values do not move, so a new post does not disturb the boundary.

This article goes in order: the two ways OFFSET breaks (cost and correctness), the keyset SQL and its index, the point where PostgreSQL and MySQL behave in **opposite** ways, the sort direction and `NULL` traps, removing `COUNT(*)` with `limit + 1`, Spring Data `Window<T>` with `KeysetScrollPosition`, and an opaque cursor API that never exposes the raw value.

## 1. The two limits of OFFSET

### 1.1 Read and throw away — O(N + K)

```sql
SELECT id, title, created_at
  FROM post
 ORDER BY created_at DESC
 LIMIT 20 OFFSET 20000;
```

To return 20 rows, this query reads **20,020**. An index does not change that. The index scan walks 20,020 leaf entries from the front and discards the first 20,000. If the sort happens in memory it is worse — that is the moment `Sort Method: external merge Disk:` shows up in `EXPLAIN (ANALYZE)`.

The cost scales with the page number. Page 1 reads 21 rows, page 1,000 reads 20,021, page 100,000 reads 2,000,021. At the 2 million row mark, an OFFSET page with the same filter takes over 300ms; keyset paging at the same point lands around 0.1ms. The absolute numbers depend on hardware and row width, but the shape does not: **OFFSET is linear, keyset is constant**.

If the screen must also say "120,000 posts, 6,000 pages", there is a second problem: a `COUNT(*)` on every page, at a cost that repeats for every page.

```sql
-- Re-counting the entire predicate each time you page
SELECT COUNT(*) FROM post WHERE board_id = 7 AND deleted_at IS NULL;
```

### 1.2 Data drift — duplicates and missing rows

The correctness problem is quieter and nastier.

```mermaid
sequenceDiagram
  participant U as User
  participant API as API server
  participant DB as PostgreSQL
  U->>API: page 1, offset 0 limit 3
  API->>DB: ORDER BY created_at DESC LIMIT 3 OFFSET 0
  DB-->>API: A, B, C
  Note over U,DB: meanwhile a new post N lands at the top
  U->>API: page 2, offset 3 limit 3
  API->>DB: ORDER BY created_at DESC LIMIT 3 OFFSET 3
  DB-->>API: C, D, E
  Note over U: C seen twice - N never seen
```

The same thing happens in the other direction. Read page 1, then someone deletes an early post: page 2 shifts up by one and starts at E instead of D, and D appears on no page at all. The user concludes that a post disappeared, and you receive a bug report you cannot reproduce.

This is data drift. When the sort column is something that **changes**, like `updated_at`, it happens even with no inserts or deletes: edit one post so it rises to the top, and everything below shifts by one.

## 2. Keyset — turn "from here" into a predicate

Keyset paging puts the sort values of the last row you saw straight into the `WHERE` clause.

```sql
-- First page: sort only, no predicate
SELECT id, title, created_at
  FROM post
 WHERE board_id = 7
 ORDER BY created_at DESC, id DESC
 LIMIT 21;

-- Next page: the last row's (created_at, id) becomes the predicate
SELECT id, title, created_at
  FROM post
 WHERE board_id = 7
   AND (created_at, id) < ('2026-12-05 09:00:00+09', 1042)
 ORDER BY created_at DESC, id DESC
 LIMIT 21;
```

`LIMIT 21` is not a typo. You return 20 rows and use the extra one only to decide whether there is a next page (section 6).

### 2.1 Without a tiebreaker, rows disappear

The most common implementation mistake is using `created_at` alone.

```sql
-- This silently drops some rows that share a timestamp
WHERE created_at < '2026-12-05 09:00:00+09'
ORDER BY created_at DESC
LIMIT 20;
```

If five rows share that `created_at` and you have seen three of them, the next page uses `created_at < ...` and **skips the other two**. Five rows landing on the same timestamp is ordinary: a batch insert, sub-millisecond truncation, or a low-resolution clock will do it.

The sort key must form a **total order**. That is what the unique `id` provides.

```sql
ORDER BY created_at DESC, id DESC          -- sort
WHERE (created_at, id) < ($1, $2)          -- cursor
```

The columns and directions in the sort and in the cursor must match **exactly**. With `ORDER BY created_at DESC, id DESC` but a cursor of `(created_at, id) > (...)`, the direction reverses and you serve the first page again. That bug passes the build and the tests and only shows up when "load more" jumps back to the top of an infinite scroll.

If the primary key is a UUID, a sortable UUIDv7 makes a good tiebreaker. A random UUIDv4 is not a valid sort key — it fragments the index and scatters page boundaries on every insert.

### 2.2 The index is the query

All of keyset's performance comes from the index. Without a composite index in the same order and direction as the sort, the database still has to scan widely to find matching rows.

```sql
CREATE INDEX idx_post_board_created_id
    ON post (board_id, created_at DESC, id DESC);
```

- **Put filter columns first.** If `board_id = 7` is always present, the index should be `(board_id, created_at DESC, id DESC)`. With only `(created_at, id)` the scan uses the index but applies the board filter afterwards.
- **Write the direction into the index.** PostgreSQL can scan an index backwards, so an ascending `(created_at, id)` index can cover a `DESC` sort — but mixed directions (section 4) change the story.
- **Sort keys must be `NOT NULL`.** This is the `NULL` problem in section 4.

## 3. PostgreSQL — row value comparison reaches the index

In PostgreSQL, the `(created_at, id) < ($1, $2)` from section 2 becomes an index condition as written.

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

Four buffers touched. Roughly four no matter how deep the page is. That is the whole trick.

### 3.1 The equivalent OR expansion falls back to a filter

It is tempting to write the condition out "for readability".

```sql
WHERE created_at < '2026-12-05 09:00:00+09'
   OR (created_at = '2026-12-05 09:00:00+09' AND id < 1042)
```

Same meaning, different plan.

```text
Limit  (cost=0.43..4127.00 rows=21 width=64) (actual time=0.041..6.902 rows=21 loops=1)
  ->  Index Scan using idx_post_board_created_id on post
        Filter: ((created_at < '...'::timestamptz) OR ((created_at = '...'::timestamptz) AND (id < 1042)))
        Rows Removed by Filter: 118420
Execution Time: 7.024 ms
```

That is a `Filter`, not an `Index Cond`. The scan walks the `board_id = 7` range and evaluates the predicate per row. `Rows Removed by Filter: 118420` means **118,420 index entries were read and discarded**. When a page boundary happens to fill 21 rows quickly it looks fine; on a sparse page it is no better than OFFSET.

So in PostgreSQL, **row value comparison is the answer and the OR expansion is the trap**. Depending on planner version, statistics, and selectivity, the OR form can also be resolved another way (`BitmapOr`), so the conclusion always comes from `EXPLAIN (ANALYZE, BUFFERS)`. Three lines to judge by: is it an `Index Scan`, does `Index Cond` contain `ROW(...)`, and is `Rows Removed by Filter` small.

## 4. MySQL 8.0/8.4 — exactly the opposite

This is the most practical trap in the article. **In MySQL, the same row value comparison is not optimized into an index range.**

The MySQL 8.0/8.4 manual, section 10.2.1.22 "Row Constructor Expression Optimization", shows this example on a table with `PRIMARY KEY(c1, c2, c3)`.

```sql
-- (1) Row constructor: only the index prefix is used
SELECT * FROM t1 WHERE c1 = 1 AND (c2, c3) > (1, 1);
-- type: ref, key_len: 4  <- c1 only, c2 and c3 compared per row

-- (2) Expanded predicate: the whole index is used as a range
SELECT * FROM t1 WHERE c1 = 1 AND (c2 > 1 OR ((c2 = 1) AND (c3 > 1)));
-- type: range, key_len: 12 <- c1, c2 and c3 all used
```

`key_len` growing from 4 to 12 is the point. Form (1) walks the `c1` range and compares `(c2, c3)` **row by row**; form (2) seeks a start position in the index and reads from there. The manual goes on to advise not mixing row constructors with `AND`/`OR` expressions — use one or the other.

So in MySQL you write this.

```sql
SELECT id, title, created_at
  FROM post
 WHERE board_id = ?
   AND (created_at < ?
        OR (created_at = ? AND id < ?))
 ORDER BY created_at DESC, id DESC
 LIMIT ?;
```

Check three fields of `EXPLAIN`.

```text
type: range
key: idx_post_board_created_id
rows: 21  (estimated rows scanned is close to the page size)
```

A few more notes.

- **Descending indexes actually work from MySQL 8.0.** In 5.7 the `DESC` keyword was ignored and the index was stored ascending. Matching `ORDER BY created_at DESC, id DESC` needs 8.0 or later.
- **The `OR` collapses into two index ranges.** One for `created_at < ?` and one for `created_at = ? AND id < ?`. Confirm with `EXPLAIN` that the optimizer merges them: `type: ALL` means no usable index or a predicate wrapped in a function.
- **A remaining `ORDER BY` with `LIMIT` adds sort cost.** If `Extra` shows `Using filesort`, the index does not cover the ordering.

**Conclusion: do not share one keyset SQL between the two databases.** PostgreSQL takes `(a, b) < ($1, $2)`; MySQL takes `a < ? OR (a = ? AND b < ?)`. When you migrate, put keyset queries on the list of statements that must be re-checked with `EXPLAIN`.

```mermaid
flowchart TB
  subgraph PG["PostgreSQL"]
    P1["(created_at, id) < ($1, $2)"] --> P2["Index Cond<br/>idx_post_board_created_id"]
    P3["created_at < $1<br/>OR (created_at = $1 AND id < $2)"] --> P4["Filter<br/>Rows Removed by Filter"]
    P2 --> P5["4 buffers · 0.18ms"]
    P4 --> P6["118k index entries read and dropped · 7ms"]
  end
  subgraph MY["MySQL 8.0 / 8.4"]
    M1["(created_at, id) < (?, ?)"] --> M2["type: ref<br/>key_len stops at the prefix"]
    M3["created_at < ?<br/>OR (created_at = ? AND id < ?)"] --> M4["type: range<br/>full key_len"]
  end
  P5 --> X["Verify with EXPLAIN<br/>Index Cond · type · rows"]
  P6 --> X
  M2 --> X
  M4 --> X
```

## 5. Sort direction and NULL

### 5.1 Mixed directions break the row value comparison

Sometimes the product wants `ORDER BY created_at DESC, id ASC` — newest first, oldest id first within the same instant. The row comparison `(created_at, id) < ($1, $2)` is lexicographic, so it does not match that ordering.

- Page 1 is sorted `DESC, ASC` while the cursor cuts on a `DESC, DESC` basis. Rows sharing a timestamp reappear or get skipped on page 2.
- The planner also struggles to use it as an index condition. Even with an index on `(created_at DESC, id ASC)`, `ROW(...)` compares column by column in order, so a reversed direction on the second key limits the index condition to the first key.

Two ways out: **unify the direction** (`DESC, DESC` or `ASC, ASC`), or if you truly need it mixed, **split it with `UNION ALL`**.

```sql
-- Keeping created_at DESC, id ASC: query the same-instant band and the older band separately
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
  A["Two sort keys"] --> B{Are the directions the same}
  B -->|"Yes - DESC, DESC"| C["One row value comparison<br/>index (a DESC, b DESC)"]
  B -->|"Mixed - DESC, ASC"| D{Must it be mixed}
  D -->|"No"| E["Unify the direction"]
  D -->|"Yes"| F["UNION ALL in two branches<br/>each branch single-direction"]
  C --> G{Any NULL in sort columns}
  E --> G
  F --> G
  G -->|"None - NOT NULL"| H["Proceed"]
  G -->|"Some"| I["Make it NOT NULL or<br/>COALESCE + expression index"]
  I --> H
```

### 5.2 NULL makes the comparison UNKNOWN

If `created_at` or `updated_at` can be `NULL`, keyset breaks silently.

```sql
SELECT (NULL::timestamptz, 5) < ('2026-12-05'::timestamptz, 10);
-- Result: NULL (UNKNOWN)
```

`WHERE` treats `UNKNOWN` like `FALSE`, so that row drops out. A row with `updated_at IS NULL` is unreachable by any cursor. Worse, the sort position of `NULL` depends on each database's default for the direction (PostgreSQL defaults to `NULLS FIRST` for `DESC`), so the boundary slips somewhere between page 1 and page 2.

The Spring Data documentation states the same constraint: **keyset filtering requires the sort properties to be non-nullable**, because of store-specific `NULL` comparison behavior and the need for an indexed source.

Three options.

1. **Make the column `NOT NULL`.** Best. A default (`DEFAULT now()`) plus a backfill gets you there.
2. **Sort on `COALESCE` and create an expression index.** `ORDER BY COALESCE(updated_at, 'epoch') DESC, id DESC` plus `CREATE INDEX ... ON post ((COALESCE(updated_at, 'epoch')) DESC, id DESC)`. The index expression and the query expression must match **character for character** for the planner to use it.
3. **Carry a null flag in the cursor.** Compare three columns, `(is_null, created_at, id)`. It works, but the cursor grows and every query must follow the same rule.

## 6. hasNext from limit + 1, and forget COUNT(*)

Unless the screen genuinely needs a total, there is no reason to run `COUNT(*)` per page. With keyset you only need to know whether there is a next page.

```java
int size = 20;
List<PostRow> rows = query.fetch(cursor, size + 1);   // read one extra row

boolean hasNext = rows.size() > size;
if (hasNext) {
    rows = rows.subList(0, size);                     // trim from the response
}
ScrollCursor next = hasNext ? ScrollCursor.of(rows.get(size - 1)) : null;
```

`COUNT(*)` is expensive for a clear reason: it must count the **entire** index range that matches, at the same cost on every page regardless of depth. If a 12-million-row board offers 6,000 pages, more time goes into counting than into drawing the list.

If you do need a total, split the problem.

- **An estimate is enough**: take it from statistics. PostgreSQL offers `pg_class.reltuples` (updated by VACUUM/ANALYZE) or the `rows` estimate from `EXPLAIN`; MySQL offers `information_schema.TABLES.TABLE_ROWS` (an InnoDB estimate).
- **An exact number is required**: cache it. Keep a per-board counter table and adjust it in the post create/delete transaction, or keep a Redis counter with a periodic recalculation. Updating inside the transaction means the list and the total disagree briefly; updating outside means the list arrives first. Either way, the honest label on screen is "about 120,000".
- **Only the first page needs it**: run `COUNT(*)` on the first request only and carry the number inside the cursor.

## 7. Spring Data JPA — Window&lt;T&gt; and KeysetScrollPosition

Spring Data 3.1 added `Window<T>` and `KeysetScrollPosition`, so you do not have to assemble the keyset predicate yourself.

```java
public interface PostRepository extends Repository<Post, Long> {

    // Sort in the method name, cursor through ScrollPosition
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
        // No position means the first window. ScrollPosition.keyset() is the very beginning
        KeysetScrollPosition start = position instanceof KeysetScrollPosition k
                ? k
                : ScrollPosition.keyset();

        Window<Post> window = posts.findFirst20ByBoardIdOrderByCreatedAtDescIdDesc(boardId, start);

        List<Post> items = window.getContent();                 // up to 20 rows
        boolean hasNext = window.hasNext();                     // is there another window
        ScrollPosition next = hasNext
                ? window.positionAt(items.size() - 1)           // position of the last returned row
                : null;

        return new FeedResponse(items, next, hasNext);
    }
}
```

If `window.getContent()` returns fewer than 20 rows, that was the last window; `window.isLast()` gives the same answer. Pass the `ScrollPosition` you received straight into the next request — positions are exclusive, so paging resumes after that row.

### 7.1 Constraints the documentation states

- **Sort properties must be `NOT NULL`.** This is the `NULL` problem of section 5.2. The documentation warns that keyset filtering on nullable properties "will lead to unexpected results".
- **Every sort property must be part of the query result.** With the entity itself that comes for free; with interface or DTO projections it is easy to leave out `created_at` or `id`, and extracting the cursor then fails.
- **The primary key is appended to the sort automatically.** The documentation says the keyset mechanism amends the sort order with the primary key (or the remaining parts of a composite key) so each result row is unique. In other words, the framework supplies the tiebreaker from section 2.1. You still have to **create the index** — what it appends is an ordering, not an index.
- **Be careful with dynamic `Sort`.** If clients can change the sort per request, the index must cover that combination, and a changed sort key set invalidates earlier cursors. Hashing the sort spec into the cursor (section 8) is the safer route.

### 7.2 When raw SQL is the better call

`Window` fits derived queries well. Reach for a hand-built cursor (section 8) when:

- joins, `GROUP BY`, or window functions make it awkward to project the sort keys
- search predicates are assembled dynamically (QueryDSL, Criteria)
- one codebase must support several databases (sections 3 and 4 apply)
- the cursor is exposed to clients and needs opacity, signing, and expiry

## 8. Opaque cursors — hide the value, sign the payload

Putting `"2026-12-05T09:00:00Z|1042"` directly into `nextCursor` is convenient. It also loses three things.

1. **Tamperability** — a client can send any value and start from any point. If authorization depends on cursor contents, that is a hole.
2. **No filter change detection** — a cursor issued for `board_id=7` reused on a `board_id=8` request starts halfway through a different board. The user sees "I switched boards and only half the posts are there".
3. **Schema leakage** — column names, types, and the ordering become part of the API contract. Changing the sort key immediately breaks compatibility.

The fix is **Base64URL encoding plus an HMAC-SHA256 signature**.

```json
{
  "items": [
    { "id": 1042, "title": "Cursor-Based Pagination in Practice", "createdAt": "2026-12-05T09:00:00Z" }
  ],
  "nextCursor": "djF8MjAyNi0xMi0wNVQwOTowMDowMFp8MTA0MnxzaGEyNTY6OWYzYzFkfDdmYTNmYzJh",
  "hasNext": true
}
```

Inside, before URL-safe Base64 wrapping, the cursor looks like this.

```text
v1|2026-12-05T09:00:00Z|1042|sha256:9f3c1d...|1764973200|9c1f4a...
   ^ version  ^ sort key value ^ id ^ filter hash ^ expiry(epoch) ^ HMAC
```

```java
public final class CursorCodec {

    private static final String VERSION = "v1";
    private static final char SEP = '|';

    private final Mac mac;          // HmacSHA256, key from KMS or env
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

        // Constant-time comparison so length does not leak through timing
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

Decisions to make.

- **Sign the filter hash.** Normalize the predicates (`board_id`, `q`, `tag` — sorted, lower-cased), SHA-256 them, put the result in the cursor, and recompute it on each request. On a mismatch, answer `400 invalid_cursor` and have the client start from the first page.
- **Include a version.** Without `v1` you cannot tell old cursors apart when the sort key changes later.
- **Include an expiry.** Cursors are read-only and carry no server state, so a long life is not very dangerous, but a cursor older than your retention policy (say 90 days) is meaningless. Answer `410 gone` and let the client reload.
- **Rotate the signing key.** Without a key id inside the cursor, rotating the key invalidates every cursor at once. If that is just a deploy, fine; usually you sign a `kid` alongside, as in `v1|kid|...`.
- **Never answer `500`.** A bad cursor is a client error. Use `400` with a body like `{"code":"invalid_cursor","message":"Please reload the list from the start"}` so the client knows how to recover.

```mermaid
flowchart TB
  A["GET /posts?boardId=7&cursor=..."] --> B["Base64URL decode"]
  B --> C{"HMAC-SHA256<br/>signature matches"}
  C -->|"No"| E["400 invalid_cursor<br/>reload from page 1"]
  C -->|"Yes"| D{"Filter hash matches<br/>board_id, q, tag"}
  D -->|"No"| E
  D -->|"Yes"| V{"Expired"}
  V -->|"Yes"| G["410 gone<br/>reload from the start"]
  V -->|"No"| F["Build keyset predicate<br/>created_at, id"]
  F --> H["LIMIT size + 1"]
  H --> I{"rows > size"}
  I -->|"No"| J["hasNext false<br/>nextCursor null"]
  I -->|"Yes"| K["Trim the last row<br/>issue nextCursor"]
  J --> L["Respond items, nextCursor, hasNext"]
  K --> L
```

### 8.1 The ways a cursor goes wrong

- **The sort key changed.** A cursor issued for `created_at` used against `like_count` ordering has a valid signature and a different meaning. Sign the sort spec too.
- **The cursor was cached.** If a CDN or proxy caches per `cursor`, the same cursor returns a different list later. Send `Cache-Control: private, no-store` or move the cursor into the request body.
- **The cursor was logged.** The right design is that the cursor is not a secret (the signature prevents tampering). But the filter hash reveals the user's predicates, so keep queries in the body if they are sensitive.
- **The sort value is mutable.** Sorting on `updated_at` reproduces the drift from section 1.2 even under keyset: when the value the cursor points at changes, that row moves elsewhere. Sort on immutable columns (`created_at`, `id`) or have the product accept that the order can change.

## 9. A practical checklist

| Item | How to check |
|---|---|
| Does the predicate reach the index | `Index Cond` in PostgreSQL `EXPLAIN (ANALYZE, BUFFERS)`; `type: range` in MySQL `EXPLAIN` |
| Is the sort key unique | `ORDER BY` includes the primary key or a unique column |
| Is the sort key `NOT NULL` | `information_schema.columns.is_nullable`; `SET NOT NULL` in a migration |
| Is the direction unified | `ORDER BY a DESC, b DESC`, or `UNION ALL` branches |
| Is the total not counted per page | grep the query log for `COUNT(*)` |
| Is the page size capped | max 100; `400` or clamp above it |
| Is the cursor signed | tamper with an unsigned Base64 cursor and expect `400` |
| Is a filter change detected | send the same cursor with a different `board_id` and expect `400` |
| Is deep paging abused | cap `OFFSET` for cursor-less clients; see [rate limiting](/en/posts/api-rate-limiting-design/) |

Deep pages are an attack surface by themselves. Repeating `OFFSET 1000000` makes the server read a million rows every time. An uncached OFFSET list belongs behind the protections in [API rate limiting in practice](/en/posts/api-rate-limiting-design/).

## 10. Common traps

- **Building the cursor from `created_at` alone** — rows sharing a timestamp vanish for good. Add `id` as the tiebreaker.
- **Sort and cursor directions disagree** — the first page repeats forever, or page 2 repeats rows from page 1.
- **Index column order fights the filter** — with only `(created_at, id)` and a `board_id` filter, the index is used but the predicate stays wide.
- **OR expansion on PostgreSQL** — it degrades to a `Filter` and `Rows Removed by Filter` explodes.
- **Row value comparison on MySQL** — `type: ref`, index used only up to the prefix.
- **Sorting on a nullable column** — the cursor evaluates to `UNKNOWN` and rows disappear.
- **`COUNT(*)` on every page** — the slowest query rides along with every list request.
- **Guessing `hasNext` without `limit + 1`** — the last page shows "load more" once more and returns an empty list.
- **Exposing the raw cursor** — tampering, filter mismatch, and schema coupling all at once.
- **No cursor version or expiry** — a sort change deploy makes old cursors quietly return wrong results.
- **No `size` cap** — a single `size=100000` takes the database down.
- **Sorting on a mutable column** — keyset on `updated_at` reproduces exactly the drift OFFSET had.

## Wrap-up

- `OFFSET` points at a position; a cursor points at a value. Positions move, values do not. Deeper pages make OFFSET `O(N + K)` and keyset constant.
- A cursor needs a **total order including a unique key**. Pair `ORDER BY created_at DESC, id DESC` with `(created_at, id) < ($1, $2)`.
- **Row value comparison on PostgreSQL, OR expansion on MySQL.** They are exact opposites, so do not share one SQL, and re-check `EXPLAIN` when you migrate.
- **Unify directions and remove `NULL`.** If you must mix, use `UNION ALL`; if `NULL` exists, enforce `NOT NULL` or use `COALESCE` with an expression index.
- **`hasNext` from `limit + 1`, totals from caches or estimates.** The most expensive query in a list screen is usually `COUNT(*)`.
- **Sign the cursor you hand out.** Version, filter hash, and expiry inside the signature block tampering, predicate changes, and deploy collisions at once.

Pagination is the first place a list API becomes a bottleneck and the last place anyone fixes. Thirty minutes spent on the index and the cursor shape at the start buys you the outages that page depth would otherwise cause three years later.

---

Related reading: [PostgreSQL 19 — from REPACK to pg_plan_advice](/en/posts/postgresql-19/), [API idempotency keys in practice](/en/posts/idempotency-key-design/), [API rate limiting in practice](/en/posts/api-rate-limiting-design/).
