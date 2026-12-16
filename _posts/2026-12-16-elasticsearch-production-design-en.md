---
layout: post
title: "Elasticsearch in Production: Nori Analysis, search_after + PIT, Zero-Downtime Reindex, and Hybrid RRF"
summary: "Searching 'non-covered' returned only 'covered'. On dynamic mapping's 256-character trap, the Nori XPN default, search_after with PIT, reindex and RRF."
image: /img/og/elasticsearch-production-design-en.png
image_alt: "Elasticsearch in Production: Nori Analysis, search_after + PIT, Zero-Downtime Reindex, and Hybrid RRF"
category: Dev
lang: en
ref: elasticsearch-production-design
permalink: /en/posts/elasticsearch-production-design/
---

<dl class="facts">
  <div><dt>Result window</dt><dd>10,000</dd></div>
  <div><dt>nori decompound</dt><dd>discard</dd></div>
  <div><dt>refresh default</dt><dd>1s</dd></div>
  <div><dt>RRF rank_constant</dt><dd>60</dd></div>
</dl>

## "I searched for non-covered and only got covered"

An insurance support search for the Korean word `비급여` (non-covered) returned documents about `급여` (covered). The index was fine. The query was fine. The analyzer was the problem.

The Korean analyzer `nori` splits `비급여` into `비` (a noun prefix, tagged `XPN`) and `급여` (a common noun), then the default `nori_part_of_speech` filter removes `XPN`. What gets indexed is just `급여`. The meaning is inverted, quietly, at index time.

This is not my guess about a quirk. **The official documentation carries it as a warning**: “The default `stoptags` include `XPN` (prefix). For Korean terms where a meaning-carrying prefix is emitted as `XPN`, the default `nori` analyzer removes the prefix. For example, `비급여` is analyzed as `급여`.” It was documented in June 2026 (`elastic/elasticsearch#151157`), raised in `#151094`.

Korean full-text search on production hits the same shape of accident in four places.

1. **Mapping** — dynamic mapping turns a string into `text` plus a `.keyword` sub-field with `ignore_above: 256`. Values longer than 256 characters silently drop out of exact matching, sorting and aggregation. Dump raw JSON events in and the 1000-field limit starts rejecting documents.
2. **Analysis** — the `XPN` trap above, decompounding mode, user dictionaries.
3. **Pagination** — page 501 returns `Result window is too large`. `index.max_result_window` defaults to 10,000.
4. **Migration** — mappings cannot be changed in place, so a reindex is required, and search must not blink while it runs.

Hybrid search (BM25 plus vectors) now sits on top of all of that. This post covers all five, from an operations angle. Version basis: **Elasticsearch 9.6.0** (released 2026-12-07), the latest as of 2026-12-16; 9.4 reached end of support the same day.

## 1. Mapping — what dynamic mapping builds without asking

### 1.1 A string becomes `text` plus `.keyword`

With the default `dynamic: true`, a new field's type is inferred from the document.

| JSON value | Dynamic mapping (`dynamic: true`) | `dynamic: runtime` |
|---|---|---|
| `null` | no field added | no field added |
| `true` / `false` | `boolean` | `boolean` |
| number | `long` / `float` | `long` / `double` |
| object | `object` | no field added |
| string that passes date detection | `date` | `date` |
| string that passes neither date nor numeric detection | **`text` with a `.keyword` sub-field** | `keyword` |

The last row is where the trouble starts. You get a full-text field and an exact-match field, and that `.keyword` sub-field **gets `ignore_above: 256` for free**. In the docs' words: values longer than 256 characters are only available for full-text search and have no value in their `.keyword` sub-field, so they cannot be used for exact matching over `_search`.

```json
PUT products/_doc/1
{ "sku": "A-1024", "memo": "Customer asked for double-boxed packing ...(300 chars)" }
```

A `term` query on `memo.keyword` will not match that document, and it will not error either. It is also missing from aggregations and cannot be sorted on. When short values work and long ones do not, the 256 is the first place to look.

Date detection is just as quiet: with `date_detection` on by default, a string like `"2026/12/16"` becomes a `date`. Numeric detection is off by default, so `"1"` stays `text`. For indices that ingest external JSON verbatim, set `date_detection: false` explicitly.

### 1.2 The real limit on `keyword` is Lucene's 32766 bytes

`keyword` looks unbounded by default, but it is not.

| Index type | Default `ignore_above` | Effect |
|---|---|---|
| Standard index | `2147483647` (effectively unbounded) | A value past Lucene's **32766-byte** term limit **rejects the whole document** |
| `logsdb` index | `8191` | Values over 8191 characters are not indexed but stay in `_source` |
| Dynamically mapped string | `text` + `.keyword` (`ignore_above: 256`) | Values over 256 characters are absent from `.keyword` |

`ignore_above` counts characters; Lucene counts bytes. A UTF-8 character takes up to 4 bytes, so the safe ceiling is `32766 / 4 = 8191`, and the docs recommend 8191 or less to remove any risk of document rejection. An unbounded `keyword` field that occasionally receives long Korean text or emoji is a setting where one bad batch can halt an index.

`logsdb` index mode sets this at the index level (`index.mapping.ignore_above`) to 8191 and turns on `ignore_malformed`. A field-level `ignore_above` still wins.

### 1.3 Mapping explosion — 1000 fields

`index.mapping.total_fields.limit` defaults to **1000**. Field and object mappings, aliases and runtime fields all count, and **sub-fields count individually**: `host.os.name` is three mappers (`host`, `host.os`, `host.os.name`), and `text` plus `.keyword` is two.

When raw event JSON blows past it, you get:

```text
Limit of total fields [1000] has been exceeded while adding new fields [3]
```

Three responses:

- `index.mapping.total_fields.ignore_dynamic_beyond_limit: true` — dynamic fields past the limit are not added to the mapping; they go to `_ignored` and indexing continues. Default `true` for `logsdb`/`logsdb_columnar`, `false` otherwise.
- The `flattened` type — one field for an object whose keys grow arbitrarily.
- `subobjects: false` — store dotted names literally without intermediate objects, which turns the three mappers above into one.

### 1.4 In production: `dynamic: strict` plus templates

Trusting dynamic mapping in an operational index means handing the schema to whoever writes the document. Pin it with an index template.

```json
PUT _index_template/products
{
  "index_patterns": ["products-*"],
  "template": {
    "settings": { "number_of_shards": 3, "number_of_replicas": 1 },
    "mappings": {
      "dynamic": "strict",
      "properties": {
        "sku":        { "type": "keyword" },
        "name":       { "type": "text", "fields": { "keyword": { "type": "keyword", "ignore_above": 256 } } },
        "name_ko":    { "type": "text", "analyzer": "nori" },
        "memo":       { "type": "text", "analyzer": "nori" },
        "memo_raw":   { "type": "keyword", "ignore_above": 8191 },
        "price":      { "type": "long" },
        "updated_at": { "type": "date" }
      }
    }
  }
}
```

`dynamic: strict` **rejects** documents with unmapped fields (`strict_dynamic_mapping_exception`). Treat it as a fast signal for a design gap, not as an outage. Attaching the `nori` analyzer is section 2.

```mermaid
flowchart TD
  A["Index a document"] --> B{"Field already<br/>in the mapping?"}
  B -->|"yes"| C["Index as mapped"]
  B -->|"no"| D{"dynamic setting"}
  D -->|"true · runtime"| E["Mapping added automatically<br/>string becomes text + .keyword<br/>ignore_above 256"]
  D -->|"false"| F["Field dropped and recorded in _ignored"]
  D -->|"strict"| G["Document rejected<br/>strict_dynamic_mapping_<br/>exception"]
  E --> H["Values over 256 chars missing from .keyword<br/>gone from exact match, sort, aggregation"]
```

## 2. Nori — defaults and traps in Korean analysis

### 2.1 The `nori` analyzer is four parts

- `nori_tokenizer` — morphological segmentation with the mecab-ko-dic dictionary
- `nori_part_of_speech` — drops tokens by part-of-speech tag (`stoptags`)
- `nori_readingform` — converts Hanja to Hangul
- `lowercase`

```json
PUT products/_settings
{
  "analysis": {
    "analyzer": {
      "nori": { "type": "nori", "decompound_mode": "mixed", "stoptags": ["IC","MAG","MAJ","MM","SP","SSC","SSO","SC","SE","XSA","XSN","XSV","UNA","NA","VSV"] }
    }
  }
}
```

Before you index anything, look at the actual tokens with `_analyze`. That single call catches most of what follows.

```json
GET products/_analyze
{ "analyzer": "nori", "text": "비급여 가곡역" }
```

### 2.2 `decompound_mode` — what to do with compound nouns

| Value | Behaviour | `가곡역` |
|---|---|---|
| `none` | No decomposition | `가곡역` |
| `discard` (**default**) | Decompose, discard the original | `가곡`, `역` |
| `mixed` | Decompose and **keep the original** | `가곡역`, `가곡`, `역` |

That `discard` is the default bites in practice: searching for `가곡역` matches, but the token `가곡역` itself is not in the index. If you need exact matching on the compound, use a `.keyword` field or a separate field.

`mixed` gives the original token **two positions** (`positionLength: 2`). Phrase queries, highlighting and position-based aggregation all see a different layout, so compare results on the same corpus before switching.

### 2.3 User dictionaries — `user_dictionary` and `user_dictionary_rules`

The file format is `<token> [<token 1> ... <token n>]`. The first token is the entry; what follows is the segmentation you want.

```text
c++
C쁠쁠
세종
세종시 세종 시
```

With that entry, `세종시` splits into `세종` and `시`, and `decompound_mode` decides how the split is presented. The inline alternative is `user_dictionary_rules`:

```json
"tokenizer": {
  "type": "nori_tokenizer",
  "decompound_mode": "mixed",
  "user_dictionary_rules": ["세종", "세종시 세종 시"]
}
```

The two options **cannot be combined** (`It is not allowed to use [user_dictionary] in conjunction with [user_dictionary_rules]`). A file has to be deployed to every node; inline rules live in the index settings and reproduce anywhere. For a dictionary-driven domain, inline is easier to operate.

### 2.4 The `XPN` trap — the default `stoptags` eats prefixes

The default `stoptags` for `nori_part_of_speech`:

```json
["IC", "MAG", "MAJ", "MM", "SP", "SSC", "SSO", "SC", "SE",
 "XPN", "XSA", "XSN", "XSV", "UNA", "NA", "VSV"]
```

`XPN` is the noun prefix tag, and Korean prefixes like `비`, `부`, `무`, `미` **invert meaning**. So:

```text
비급여 → 비(XPN) + 급여(NNG) → [급여]
```

In insurance, medical or legal documents, `비급여` and `급여` are opposites. At index time they collapse into the same token. Search still looks helpful, but it can hand back evidence for the opposite of what was asked. That is not a relevance problem; it is a domain-correctness problem.

Two fixes, each with a cost:

- **Register `비급여` via `user_dictionary_rules`** — it becomes one noun token. Precise, no prefix noise, but you maintain the exception list.
- **Drop `XPN` from a custom `stoptags`** — every prefix survives. `부가세`, `무상`, `미납` come along, and so does noise from single-token `비`, `부` fragments that shift both recall and precision.

Measure both on your own corpus. At minimum, remember that **`keyword` fields used for filters and aggregations skip the analyzer and keep the raw string** — split exact matching (`.keyword`) from semantic search (`nori`) and the blast radius of this trap shrinks.

```mermaid
flowchart TD
  T["Input text"] --> A["nori_tokenizer<br/>mecab-ko-dic · decompound_mode"]
  A --> B["nori_part_of_speech<br/>removes particles and prefixes by stoptags"]
  B --> C["nori_readingform<br/>Hanja to Hangul"]
  C --> D["lowercase"]
  D --> E["Indexed tokens"]
  B -->|"XPN removed by default"| F["비급여 becomes 급여<br/>indexed with inverted meaning"]
```

### 2.5 The dictionary changed in 9.0 — reindex advised

Elasticsearch 9.0 ships Lucene 10, and Lucene 10 carries an **updated Korean dictionary (mecab-ko-dic-2.1.1-20180720)**. The 9.0 release notes list it as a breaking change and advise reindexing existing full-text indices. Snowball stemmers were upgraded for the same reason.

When analysis output shifts slightly, old postings and new query tokens stop lining up. If you plan a 9.x upgrade, the zero-downtime reindex in section 4 is the procedure to use. Also worth knowing: 9.6's columnar index mode treats `ignore_above` differently (values are kept and rebuilt from `_source`), so a cluster mixing modes can behave differently between indices created before and after 9.6.

## 3. Deep pagination — from `from`/`size` to `search_after` and PIT

### 3.1 `from` + `size` stops at 10,000

A search fans out across shards, and **every shard loads the requested page plus all the pages before it into memory**. Page 500 means holding 500 pages' worth. The safety valve is `index.max_result_window: 10000`.

```text
Result window is too large, from + size must be less than or equal to: [10000]
```

Raising that setting is not a fix. Memory and CPU grow with page depth, and nodes fall over.

### 3.2 `search_after` — continue from the sort values

`search_after` takes the `sort` values of the last hit on the previous page and passes them as the next request. `query` and `sort` must stay identical, and **the sort needs a unique tiebreaker**. The docs are explicit that without a tiebreaker field the paged results can miss hits or duplicate them, because Lucene's internal doc IDs are not the same across replicas.

```json
GET products/_search
{
  "size": 200,
  "sort": [ { "updated_at": "desc" }, { "sku": "asc" } ],
  "track_total_hits": false
}
```

### 3.3 PIT — so a refresh between pages cannot shift the window

With `search_after` alone, a refresh between requests can reorder results and make pages overlap or skip. That is what a **point in time (PIT)** prevents.

```json
POST /products/_pit?keep_alive=2m
```

Searches then carry `pit.id` and **omit the index from the request path** (index, routing and preference are copied from the PIT).

```json
GET /_search
{
  "size": 200,
  "pit": { "id": "46ToAw...", "keep_alive": "2m" },
  "sort": [ { "updated_at": "desc" }, { "sku": "asc" } ],
  "search_after": [ "2026-12-16T03:11:02.114Z", "A-1024" ],
  "track_total_hits": false
}
```

A PIT adds an **implicit `_shard_doc` tiebreaker**. It is unique per document within the PIT and constant there, so pagination is stable without writing one yourself. You can also sort on `_shard_doc` explicitly to control the order.

Rules that matter with PIT:

- The `pit_id` in the response **may differ** from the one you sent. Always continue with the **most recently received** one (with concurrent requests, any of the returned values, preferring the newest).
- `from`, if used, must be **`0` (default) or `-1`**. PIT with `from`/`size` still only reaches the first 10,000 hits; past that, `search_after` only.
- `keep_alive` is sent when opening **and on every search** to extend it. It does not need to cover the whole dataset, just the next request.
- Close it explicitly.

```json
DELETE /_pit
{ "id": "46ToAw..." }
```

An open PIT **prevents old segments from being deleted**. Merging continues, but the segments in use stay, holding disk space and file handles; on indices with heavy deletes and updates the PIT also tracks which documents were live at that point, which costs heap. Check how many contexts are open:

```text
GET _nodes/stats/indices/search
```

Note that a PIT **does not prevent the index from being deleted**. A stale PIT does not protect anything, so manage its lifetime together with your cursor lifetime.

```mermaid
sequenceDiagram
  participant C as Client
  participant E as Elasticsearch
  C->>E: POST /products/_pit?keep_alive=2m
  E-->>C: pit_id
  C->>E: Search pit_id size 200 sort updated_at desc, sku asc
  E-->>C: 200 hits and the sort values of the last hit
  C->>E: Search search_after=last sort values keep_alive 2m
  E-->>C: next 200 hits and an updated pit_id
  Note over C: Store pit_id and the last sort values together in the cursor
  C->>E: DELETE /_pit
  E-->>C: Context closed
```

### 3.4 On the application side

With the official Java API Client 9.x it looks like this (builder names vary slightly by client version; compare with the REST examples above).

```java
SearchResponse<Product> page = client.search(s -> s
        .pit(p -> p.id(pitId).keepAlive(Time.of(t -> t.time("2m"))))
        .size(200)
        .sort(so -> so.field(f -> f.field("updated_at").order(SortOrder.Desc)))
        .sort(so -> so.field(f -> f.field("sku").order(SortOrder.Asc)))
        .trackTotalHits(t -> t.enabled(false))
        .searchAfter(lastSortValues),
    Product.class);

List<FieldValue> next = page.hits().hits().stream()
        .reduce((a, b) -> b)                 // last hit
        .map(Hit::sort)
        .orElse(List.of());

String nextPitId = page.pitId();             // take the returned pit_id
```

When the cursor goes back to the client, carry `pit_id` and the last `sort` values together and **sign them**. Without a signature, a user can splice a `pit_id` into a different query. An expired PIT fails the search, so map that to a 4xx and tell the client to start from page one. The general shape of cursor pagination is in [Cursor-Based Pagination in Practice](/en/posts/cursor-pagination-design/).

Caching search results or autocomplete on top of this brings its own consistency questions; see [Redis Cache Design in Practice](/en/posts/redis-cache-design/). A PIT is a snapshot of a moment and a cache is the last value for a key, so keep the invalidation rules in one place.

## 4. Zero-downtime reindex and alias swaps

### 4.1 What `_reindex` does not do for you

`POST /_reindex` reads from a source and writes to a destination. Start with the constraints the docs spell out:

- **`_source` must be enabled** on the source.
- **Settings and mappings are not copied.** Shard count, replicas and mappings must exist on the destination already, and a template is not applied for you.
- `conflicts` defaults to `abort`. Use `proceed` if version conflicts should not stop the run.
- For a long run, send `wait_for_completion=false` and watch it through `_tasks`.

```json
POST /_reindex?wait_for_completion=false
{
  "source": { "index": "products-v1" },
  "dest":   { "index": "products-v2" },
  "conflicts": "proceed"
}
```

### 4.2 Loosen the destination before bulk indexing

A reindex is bulk indexing. A temporarily relaxed destination is much faster.

```json
PUT /products-v2/_settings
{
  "index": {
    "refresh_interval": "-1",
    "number_of_replicas": 0
  }
}
```

- `refresh_interval` defaults to `1s`; `-1` disables periodic refresh. Note that if you **do not set it**, shards that see no search traffic for `index.search.idle.after` (default `30s`) skip background refreshes anyway. Set it rather than rely on that.
- `number_of_replicas: 0` removes replication cost. Restore the original value afterwards, without fail.
- With `refresh_interval: -1`, new documents are **not visible to search**. Either call `_refresh` for verification or restore the setting first.

Parallelism comes from `slices`; `auto` uses one per shard within limits. `requests_per_second` (default `-1`, unlimited) protects the cluster from the indexing load.

```json
POST /_reindex?slices=auto&requests_per_second=2000&wait_for_completion=false
{ "source": { "index": "products-v1" }, "dest": { "index": "products-v2" } }
```

### 4.3 The delta before the swap is the real problem

A reindex reads a snapshot from when it starts. **Changes that land in the source while it runs are not in the destination.** That is the hard part of a zero-downtime switch. Three options:

| Approach | How | Cost |
|---|---|---|
| Brief write pause | Set `index.blocks.write: true` on the source, run a final delta reindex, then swap | Writes fail during the pause (queue or retry in the app). The pause can be seconds |
| Dual write | The app writes to both indices during the transition | App changes, partial-failure handling on both |
| Delta reindex | Run once more with `updated_at > reindex start time` | Clock skew and late-committing transactions |

The smallest change is the **brief write pause**. Reads stay up, so users see nothing, and the app's retry or queue absorbs the writes. If your domain's correctness is measured in money, design dual writes or delta reindex explicitly. General treatment of the same problem for schemas: [Zero-Downtime Schema Migration in Practice](/en/posts/zero-downtime-schema-migration/).

### 4.4 Swap the alias in one atomic request

The application should only ever reference an **alias**, which makes the cutover a matter of moving it.

```json
POST /_aliases
{
  "actions": [
    { "remove": { "index": "products-v1", "alias": "products", "must_exist": true } },
    { "add":    { "index": "products-v2", "alias": "products", "is_write_index": true } }
  ]
}
```

- `must_exist: true` on the remove makes it fail loudly if the alias is not there, instead of proceeding from an unexpected state.
- `is_write_index: true` on the add points indexing at the new index. That is how you name a write target when several indices share an alias.
- The actions in one request are applied together, so there is no moment when the alias does not exist.

Right after the swap:

1. `_refresh`, restore `number_of_replicas`, set `refresh_interval` back to `1s`
2. Compare `GET /products/_count` and a few sample queries between v1 and v2
3. Confirm the write target with `GET /products/_alias`
4. Do **not** delete v1. Rollback is one alias request; a deleted index is gone.

```mermaid
sequenceDiagram
  participant O as Operator
  participant E as Elasticsearch
  participant A as Application
  O->>E: Create the destination with the new mapping and shard count
  O->>E: refresh_interval -1 replicas 0
  O->>E: POST /_reindex wait_for_completion=false
  E-->>O: task id
  O->>E: GET /_tasks/task_id to watch progress
  E-->>O: done with created and updated counts
  O->>E: Refresh and restore replicas and refresh_interval
  O->>E: POST /_aliases with remove and add in one request
  E-->>O: acknowledged true
  A->>E: Keeps searching and indexing through the alias
```

If you want to see latency and errors during the cutover, tag client spans with the alias and index version, as in [OpenTelemetry Distributed Tracing in Practice](/en/posts/opentelemetry-distributed-tracing-design/). Knowing exactly when things got slower is what makes the comparison to a deploy time possible.

## 5. Hybrid search — the RRF retriever

### 5.1 Why fuse ranks instead of scores

BM25 scores vary with the document and the query, while vector similarity clusters near 0 to 1. Adding them lets one drown the other. Reciprocal rank fusion uses **ranks only**:

```text
score(d) = Σ over each result set q: 1 / (k + rank(q, d))
```

`rank` starts at 1, and a larger `k` gives lower-ranked documents more influence. Having almost nothing to tune is the point.

### 5.2 Request shape

```json
GET products/_search
{
  "retriever": {
    "rrf": {
      "retrievers": [
        { "standard": { "query": { "match": { "name_ko": "무선 이어폰" } } } },
        { "knn": { "field": "embedding", "query_vector": [0.12, -0.03, 0.88], "k": 50, "num_candidates": 200 } }
      ],
      "rank_window_size": 50,
      "rank_constant": 60
    }
  }
}
```

At least **two** child retrievers. `standard` is BM25 (or a sparse vector such as ELSER); `knn` is the dense vector side.

| Parameter | Default | Meaning |
|---|---|---|
| `rank_constant` | `60` | Higher gives lower ranks more influence. Must be 1 or more |
| `rank_window_size` | `size` (default 10) | Result set per child. Must be at least `size` and at least 1 |
| `weight` | `1.0` | Per-child weight in the wrapped form (`{"retriever": {...}, "weight": 2.0}`). Non-negative |
| `filter` | none | Boolean filter applied to every child |

Weights multiply the score: `Σ weight_i × rrf_i`. A judgement like “trust the Korean lexical match a bit more” becomes one number.

### 5.3 What RRF does not allow

`rrf` wraps the whole request, so several options you are used to cannot come along.

- It **cannot be combined** with top-level `query` or `knn` (either `query` or `retrievers`).
- **`sort`, `rescore` and `scroll` are unsupported.** Supported: aggregations, `from`, suggesters, highlighting, collapse, profiling.
- `search_after` depends on `sort` values, so in practice it is out. Paginate with `from`, and the ceiling is still `max_result_window` (10,000).
- **Do not pass a PIT.** RRF creates one internally and shares it across children; supplying your own can only hurt consistency.

One more on pagination: `rank_window_size` defaults to `size`, so if `size` changes per page the child result sets change and **scores wobble**. When you add `from` pagination to hybrid search, pin `rank_window_size`.

The kNN side is worth knowing too: `k` defaults to `size`, `num_candidates` defaults to `1.5 × k` (capped at 10,000). If `k` is larger than `rank_window_size`, results are truncated to `rank_window_size`.

### 5.4 Judgement calls in production

- **Hybrid is not free.** Dense vector fields add indexing time, disk and memory. If many of your queries are substring, code or numeric lookups, leave those on the `standard` retriever.
- **Do not turn RRF on without an evaluation set.** `rank_window_size` and `weight` deserve a fixed query set with known answers, not a feeling.
- **Put filters in `filter`.** Copying the same filter into each child is how one child ends up missing it.
- **RRF scores are not absolute.** Do not cut with `min_score` the way you would with BM25; only the order means anything.

## 6. Checklist

- [ ] Are there indices still on dynamic mapping? Do you know that `.keyword` means `ignore_above: 256`?
- [ ] Can a string used for exact match, sorting or aggregation exceed 256 characters? If so, is its mapping explicit?
- [ ] Is `ignore_above` 8191 or less on `keyword` fields, and are long values kept out of unbounded ones?
- [ ] Will field count approach `index.mapping.total_fields.limit` (1000)? Considered `flattened`, `subobjects: false`, `ignore_dynamic_beyond_limit`?
- [ ] Do production indices have `dynamic: strict` and an index template?
- [ ] Have you looked at the real tokens with `_analyze` for every `nori` field?
- [ ] Do you know `decompound_mode` defaults to `discard` (original dropped)?
- [ ] Is `XPN` still in your `stoptags`? Does the domain use meaning-inverting prefixes like `비`, `무`, `미`?
- [ ] Is the user dictionary deployed by file to every node, or inline? Are the nodes consistent?
- [ ] Is there a reindex plan for the Nori dictionary change when moving to 9.x?
- [ ] Can any screen page past 10,000 with `from`/`size`? Did you move to `search_after` instead of raising `max_result_window`?
- [ ] Does the `search_after` sort have a unique tiebreaker, or does PIT's `_shard_doc` cover it?
- [ ] Do you continue with the returned `pit_id`? Map cursor expiry to 4xx? Call `DELETE /_pit`?
- [ ] Do you track open PITs (`_nodes/stats/indices/search`)?
- [ ] Is the reindex destination created ahead of time with matching mapping and shards? Is `_source` enabled on the source?
- [ ] Do you use `refresh_interval: -1` and `number_of_replicas: 0` during bulk indexing, and restore both?
- [ ] Is the pre-swap delta documented (write pause, dual write, or delta reindex)?
- [ ] Is the alias switch one request with `remove(must_exist: true)` and `add(is_write_index: true)`? Is there a rollback?
- [ ] Is `rank_window_size` pinned for hybrid search, and are `sort`, `scroll` and `min_score` absent?
- [ ] Were the RRF weights chosen with an evaluation set?

## Closing

The `비급여` search was not one wrong setting. It was shipping on defaults nobody had read. All four places in this post share that shape.

1. **Mapping** — `text` + `.keyword(256)`, Lucene's 32766 bytes, 1000 fields. Defaults quietly cut data. Pin them with `dynamic: strict` and templates.
2. **Analysis** — `decompound_mode` defaults to `discard`, default `stoptags` deletes `XPN`. One `_analyze` call shows almost all of it.
3. **Pagination** — `from`/`size` stops at 10,000. `search_after` plus PIT plus `_shard_doc`, and the cost of a PIT you never closed, are one package.
4. **Migration** — reindex copies neither mappings nor the delta. Swap the alias atomically and keep the old index for rollback.
5. **Hybrid** — RRF fuses ranks, not scores. No `sort`, no `scroll`, and pagination through `from` with a pinned `rank_window_size`.

Search looks like a feature that is fine as long as results appear. In practice it is an area where only people who know the defaults can keep it quiet.

Related: [Cursor-Based Pagination in Practice](/en/posts/cursor-pagination-design/), [Zero-Downtime Schema Migration in Practice](/en/posts/zero-downtime-schema-migration/), [Redis Cache Design in Practice](/en/posts/redis-cache-design/), [OpenTelemetry Distributed Tracing in Practice](/en/posts/opentelemetry-distributed-tracing-design/).
