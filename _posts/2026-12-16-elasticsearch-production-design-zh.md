---
layout: post
title: "Elasticsearch实战设计：Nori分词、search_after+PIT、零停机Reindex与混合查询RRF"
summary: "搜索“비급여”却只返回“급여”。从动态映射的256字符陷阱、Nori的XPN默认去掉前缀，到search_after+PIT、零停机Reindex与RRF，按生产视角整理。"
image: /img/og/elasticsearch-production-design-zh.png
image_alt: "Elasticsearch实战设计：Nori分词、search_after+PIT、零停机Reindex与混合查询RRF"
category: 开发
lang: zh
ref: elasticsearch-production-design
permalink: /zh/posts/elasticsearch-production-design/
---

<dl class="facts">
  <div><dt>结果窗口上限</dt><dd>10,000</dd></div>
  <div><dt>nori 分解默认</dt><dd>discard</dd></div>
  <div><dt>refresh 默认</dt><dd>1s</dd></div>
  <div><dt>RRF rank_constant</dt><dd>60</dd></div>
</dl>

## “搜索 비급여，却只返回 급여”

保险咨询的搜索里输入 `비급여`（非给付），返回的全是 `급여`（给付）文档。索引没问题，查询也没问题。问题出在分词器上。

韩语默认分词器 `nori` 会把 `비급여` 切成 `비`（体言前缀，词性标记 `XPN`）和 `급여`（普通名词），随后默认的 `nori_part_of_speech` 会把 `XPN` 去掉。最终进入索引的只有 `급여`。含义在索引阶段就被反转了，而且悄无声息。

这不是我的猜测：**官方文档已经把它写成警告**（2026 年 6 月通过 `elastic/elasticsearch#151157` 补充，由 `#151094` 提出）。文档原话是默认 `stoptags` 包含 `XPN`（前缀），而 `비급여` 会被分析成 `급여`。

韩语全文检索上生产，同类事故通常出现在四个地方。

1. **映射** —— 动态映射把字符串变成 `text` 加 `.keyword(ignore_above: 256)`。超过 256 字符的值会从精确匹配、排序和聚合中悄悄消失。把原始 JSON 事件直接灌进去，还可能撞上 1000 个字段的上限，导致文档被拒。
2. **分词器** —— 上面的 `XPN` 陷阱、复合名词分解模式、用户词典。
3. **分页** —— 第 501 页开始返回 `Result window is too large`。`index.max_result_window` 默认 10,000。
4. **切换** —— 映射无法原地修改，必须重建索引，而重建期间搜索不能停。

如今上面还要再加一层**混合检索**（BM25 加向量）。本文按生产视角整理这五件事。版本基准是 2026-12-16 时的最新版 **Elasticsearch 9.6.0**（2026-12-07 发布），9.4 在同一天结束支持。

## 1. 映射 —— 动态映射悄悄造出来的东西

### 1.1 字符串会变成 `text` 加 `.keyword`

`dynamic` 停在默认值（`true`）时，新字段的类型由文档内容推断。

| JSON 值 | 动态映射结果（`dynamic: true`） | `dynamic: runtime` |
|---|---|---|
| `null` | 不添加字段 | 不添加字段 |
| `true` / `false` | `boolean` | `boolean` |
| 数字 | `long` / `float` | `long` / `double` |
| 对象 | `object` | 不添加字段 |
| 能通过日期检测的字符串 | `date` | `date` |
| 日期、数字检测都不命中的字符串 | **`text` 加 `.keyword` 子字段** | `keyword` |

关键是最后一行。全文检索用的 `text` 和精确匹配用的 `.keyword` 会一起生成，而那个 `.keyword` 子字段**自动带上 `ignore_above: 256`**。文档的说法是：超过 256 字符的值只保留在全文检索里，`.keyword` 子字段没有值，因此无法用于 `_search` 的精确匹配。

```json
PUT products/_doc/1
{ "sku": "A-1024", "memo": "客户要求改为双层包装 ...(300字符)" }
```

对 `memo.keyword` 做 `term` 查询，这条文档既不会报错，也永远不会返回。聚合里没有它，排序也用不了它。如果“短值有效、长值不灵”，先怀疑这个 256。

日期检测同样安静。`date_detection` 默认 `true`，所以 `"2026/12/16"` 这样的字符串会变成 `date`。反过来 `numeric_detection` 默认 `false`，`"1"` 仍然是 `text`。如果是原样接收外部 JSON 的索引，显式写上 `date_detection: false` 更容易预测。

### 1.2 `keyword` 真正的上限是 Lucene 的 32766 字节

`keyword` 看起来默认无上限，其实不是。

| 索引类型 | `ignore_above` 默认值 | 效果 |
|---|---|---|
| 标准索引 | `2147483647`（实际无上限） | 值超过 Lucene 词项上限 **32766 字节**时，**整个文档被拒** |
| `logsdb` 索引 | `8191` | 超过 8191 字符的值不索引，但仍保留在 `_source` |
| 动态映射的字符串 | `text` 加 `.keyword`（`ignore_above: 256`） | 超过 256 字符的值不在 `.keyword` 中 |

`ignore_above` 按**字符数**计，Lucene 按**字节数**计。UTF-8 一个字符最多 4 字节，所以安全上限是 `32766 / 4 = 8191`，官方文档也建议设在 8191 或更低以消除文档被拒的风险。在可能收到长韩文或表情符号的字段上放一个无上限的 `keyword`，等于留了一个能用一个批次停掉整个索引的配置。

`logsdb` 索引模式会在索引级别（`index.mapping.ignore_above`）把该值设为 8191，并把 `ignore_malformed` 打开。字段级的 `ignore_above` 优先。

### 1.3 映射爆炸 —— 1000 个字段

`index.mapping.total_fields.limit` 默认 **1000**。字段与对象映射、别名、运行时字段都计入，而且**子字段各算一个**：`host.os.name` 算三个映射（`host`、`host.os`、`host.os.name`），`text` 加 `.keyword` 算两个。

把原始事件 JSON 灌进去而看到下面的报错，就是映射爆了。

```text
Limit of total fields [1000] has been exceeded while adding new fields [3]
```

三种应对：

- `index.mapping.total_fields.ignore_dynamic_beyond_limit: true` —— 超出上限的动态字段不加入映射，改记到 `_ignored`，索引继续。`logsdb`/`logsdb_columnar` 模式默认为 `true`，其他模式默认为 `false`。
- `flattened` 类型 —— 把键名随意增长的整个对象存成一个字段。
- `subobjects: false` —— 点号名称按字面保存，不生成中间对象，上面的例子从三个映射变成一个。

### 1.4 生产环境用 `dynamic: strict` 加模板

在生产索引上相信动态映射，等于把 schema 交给写文档的人。用索引模板固定下来。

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

`dynamic: strict` 遇到映射里没有的字段会**拒绝**文档（`strict_dynamic_mapping_exception`）。把它当成快速发现设计遗漏的装置，而不是当成故障。挂 `nori` 分析器的部分在第 2 节继续。

```mermaid
flowchart TD
  A["写入文档"] --> B{"字段已在<br/>映射中吗"}
  B -->|"在"| C["按映射写入"]
  B -->|"不在"| D{"dynamic 设置"}
  D -->|"true · runtime"| E["自动添加映射<br/>字符串变成 text + .keyword<br/>ignore_above 256"]
  D -->|"false"| F["丢弃字段并记录到 _ignored"]
  D -->|"strict"| G["拒绝文档<br/>strict_dynamic_mapping_<br/>exception"]
  E --> H["超过256字符的值不在 .keyword<br/>精确匹配 · 排序 · 聚合都拿不到"]
```

## 2. Nori —— 韩语分析的默认值与陷阱

### 2.1 `nori` 分析器由四个部件组成

- `nori_tokenizer` —— 用 mecab-ko-dic 词典做形态素切分
- `nori_part_of_speech` —— 按词性标签（`stoptags`）去掉词项
- `nori_readingform` —— 汉字转韩文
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

写索引之前，一定先用 `_analyze` 看一眼真实词项。这一次调用能提前抓住下面大部分陷阱。

```json
GET products/_analyze
{ "analyzer": "nori", "text": "비급여 가곡역" }
```

### 2.2 `decompound_mode` —— 复合名词怎么处理

| 值 | 行为 | `가곡역` |
|---|---|---|
| `none` | 不分解 | `가곡역` |
| `discard`（**默认**） | 分解并丢掉原形 | `가곡`, `역` |
| `mixed` | 分解并**保留原形** | `가곡역`, `가곡`, `역` |

默认是 `discard`，这点在实践中经常咬人：搜“가곡역”能命中，但索引里根本没有 `가곡역` 这个词项。如果需要对复合词本身精确匹配，得用 `.keyword` 或单独字段。

`mixed` 下原形词项**占用两个位置**（`positionLength: 2`）。短语查询、高亮和基于位置的聚合都会看到不同的位置结构，切换前请用同一份语料对比结果。

### 2.3 用户词典 —— `user_dictionary` 与 `user_dictionary_rules`

文件格式是 `<token> [<token 1> ... <token n>]`。第一个词是登记词，后面写想要的分割结果。

```text
c++
C쁠쁠
세종
세종시 세종 시
```

这样登记后 `세종시` 会被切成 `세종` 和 `시`，而分割结果怎么呈现由 `decompound_mode` 决定。想内联写就用 `user_dictionary_rules`：

```json
"tokenizer": {
  "type": "nori_tokenizer",
  "decompound_mode": "mixed",
  "user_dictionary_rules": ["세종", "세종시 세종 시"]
}
```

这两个选项**不能同时使用**（`It is not allowed to use [user_dictionary] in conjunction with [user_dictionary_rules]`）。文件需要分发到每个节点，内联则留在索引设置里、可复现。词典驱动的服务用内联更好运维。

### 2.4 `XPN` 陷阱 —— 默认 `stoptags` 吃掉了前缀

`nori_part_of_speech` 的默认 `stoptags`：

```json
["IC", "MAG", "MAJ", "MM", "SP", "SSC", "SSO", "SC", "SE",
 "XPN", "XSA", "XSN", "XSV", "UNA", "NA", "VSV"]
```

`XPN` 是体言前缀。`비`、`부`、`무`、`미` 这类**反转语义**的前缀都落在这一类里。于是：

```text
비급여 → 비(XPN) + 급여(NNG) → [급여]
```

在保险、医疗、法务文档里，`비급여` 和 `급여` 是反义词，但在索引阶段它们变成同一个词项。搜索看起来很好用，却会把与问题相反的“依据”当成依据呈现。这不是相关性调优问题，是**领域正确性**问题。

两种解法，各有代价：

- **用 `user_dictionary_rules` 登记 `비급여`** —— 它变成一个名词词项。能精确抓住领域词，也没有前缀噪声，但例外词要持续维护。
- **自定义 `stoptags` 去掉 `XPN`** —— 所有前缀都保留。`부가세`、`무상`、`미납` 一起解决，但 `비`、`부` 这类碎片词项会变多，召回率和准确率一起波动。

最好在生产语料上把两种方案都测一遍再选。至少要知道：**用于过滤和聚合的 `keyword` 字段不经过分析器，原文原样保留** —— 精确匹配走 `.keyword`、语义检索走 `nori`，这个陷阱的影响范围就会小很多。

```mermaid
flowchart TD
  T["输入文本"] --> A["nori_tokenizer<br/>mecab-ko-dic · decompound_mode"]
  A --> B["nori_part_of_speech<br/>按 stoptags 去掉助词与前缀"]
  B --> C["nori_readingform<br/>汉字转韩文"]
  C --> D["lowercase"]
  D --> E["索引词项"]
  B -->|"XPN 默认被去掉"| F["비급여 变成 급여<br/>含义反转后写入索引"]
```

### 2.5 9.0 换了词典 —— 建议重建索引

Elasticsearch 9.0 使用 Lucene 10，而 Lucene 10 带上了**更新后的韩语词典（mecab-ko-dic-2.1.1-20180720）**。9.0 发布说明把它列为破坏性变更，并明确“已有的全文检索索引建议重建”。Snowball 词干器也因同样原因更新了。

分析结果稍有变化，旧索引里的词项和新的查询词项就对不上。如果计划升级到 9.x，第 4 节的零停机重建流程可以直接用。另外，9.6 的 columnar 索引模式对 `ignore_above` 的处理不同（不丢值，从 `_source` 重建），混用模式的集群里，9.6 之前与之后创建的索引行为可能不一致。

## 3. 深分页 —— 从 `from`/`size` 到 `search_after` 加 PIT

### 3.1 `from` + `size` 的上限是 10,000

搜索会分散到多个分片，**每个分片都要把请求的页以及它之前所有页的命中结果装进内存**。想看第 500 页，就要堆 500 页的量。安全阀是 `index.max_result_window: 10000`。

```text
Result window is too large, from + size must be less than or equal to: [10000]
```

把这个值调大不是解法。内存和 CPU 随页深线性增长，节点会挂。

### 3.2 `search_after` —— 用排序值接着取

`search_after` 把上一页最后一条命中的 `sort` 值原样放进下一次请求。`query` 和 `sort` 必须保持一致，而且**排序里必须有唯一的 tiebreaker**。官方文档明确警告：不加 tiebreaker 字段，分页结果可能漏命中或重复，因为同排序值的文档内部 doc ID 在各副本之间可能不同。

```json
GET products/_search
{
  "size": 200,
  "sort": [ { "updated_at": "desc" }, { "sku": "asc" } ],
  "track_total_hits": false
}
```

### 3.3 PIT —— 页与页之间索引变化也不漂移

只用 `search_after`，两次请求之间发生 refresh 就会改变顺序，页面会错位或重复。这时要开 **point in time（PIT）**。

```json
POST /products/_pit?keep_alive=2m
```

之后的搜索使用 `pit.id`，并且**路径里不再写索引名**（索引、routing、preference 都从 PIT 复制）。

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

用了 PIT，会自动附加一个名为 **`_shard_doc` 的隐式 tiebreaker**。它在 PIT 内对每条文档唯一且不变，所以不自己写也能稳定。想自己控制顺序，可以显式把 `_shard_doc` 放进排序。

用 PIT 必须守住的几条：

- 响应里的 `pit_id` 可能与你发送的**不同**。始终用**最近一次收到的 `pit_id`** 发下一个请求（并发时取返回的任意一个，尽量取最新）。
- 要用 `from` 的话只允许 **`0`（默认）或 `-1`**。PIT 加 `from`/`size` 依然只能到前 10,000 条，再往后只能靠 `search_after`。
- `keep_alive` 在打开时和**每次搜索**都要发送以延长。不必覆盖全部数据，只要能撑到下一次请求。
- 结束时**显式关闭**。

```json
DELETE /_pit
{ "id": "46ToAw..." }
```

没有关闭的 PIT 会**阻止旧段被删除**。合并照常进行，但在用的段会留下，占用磁盘和文件句柄；在删除、更新频繁的索引上，PIT 还要追踪“当时哪些文档还活着”，额外吃堆内存。打开中的上下文数量可以通过节点统计查看。

```text
GET _nodes/stats/indices/search
```

另外，PIT **不会阻止索引被删除**。残留的 PIT 保护不了任何东西，所以 PIT 的生命周期要和应用游标的生命周期一起管理。

```mermaid
sequenceDiagram
  participant C as 客户端
  participant E as Elasticsearch
  C->>E: POST /products/_pit?keep_alive=2m
  E-->>C: pit_id
  C->>E: 搜索 pit_id size 200 sort updated_at desc, sku asc
  E-->>C: 200条与最后一条命中的 sort 值
  C->>E: 搜索 search_after=最后的 sort 值 keep_alive 2m
  E-->>C: 下200条与更新后的 pit_id
  Note over C: 游标里同时保存 pit_id 与最后的 sort 值
  C->>E: DELETE /_pit
  E-->>C: 已释放
```

### 3.4 应用侧实现

以官方 Java API Client 9.x 为例（构建器名称随客户端版本略有差异，请与上面的 REST 示例对照）。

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
        .reduce((a, b) -> b)                 // 最后一条命中
        .map(Hit::sort)
        .orElse(List.of());

String nextPitId = page.pitId();             // 用响应里的 pit_id 更新
```

把游标交回客户端时，要把 `pit_id` 与最后的 `sort` 值一起、**签名后**携带。没有签名，用户可以替换 `pit_id`，把别的查询条件的结果接上来。过期的 PIT 会让搜索失败，映射成 4xx 并提示用户从第一页重来。游标分页的一般做法见[基于游标的分页实战设计](/zh/posts/cursor-pagination-design/)。

在搜索结果或自动补全外面加缓存时的数据一致性问题，见 [Redis 缓存实战设计](/zh/posts/redis-cache-design/)。PIT 是“那一刻的快照”，缓存是“那个键的最后值”，两者的失效规则最好集中在一处。

## 4. 零停机 Reindex 与别名切换

### 4.1 `_reindex` 不会替你做的事

`POST /_reindex` 从源读取、写入目标。先看官方文档写明的约束：

- **源必须开启 `_source`。**
- **设置和映射不会被复制。** 分片数、副本数、映射都要提前在目标上建好，模板也不会自动应用。
- `conflicts` 默认 `abort`。不想因版本冲突中断就设 `proceed`。
- 耗时任务用 `wait_for_completion=false` 提交，再用 `_tasks` 查看。

```json
POST /_reindex?wait_for_completion=false
{
  "source": { "index": "products-v1" },
  "dest":   { "index": "products-v2" },
  "conflicts": "proceed"
}
```

### 4.2 大批量写入前把目标放松

重建索引本质上就是批量写入。目标索引暂时放松会快很多。

```json
PUT /products-v2/_settings
{
  "index": {
    "refresh_interval": "-1",
    "number_of_replicas": 0
  }
}
```

- `refresh_interval` 默认 `1s`，设成 `-1` 关闭周期性 refresh。注意：如果**不显式设置**，在 `index.search.idle.after`（默认 `30s`）内没有搜索的分片本来就不会做后台 refresh。不要依赖这个默认值，自己写明。
- `number_of_replicas: 0` 去掉复制开销，完成后务必恢复。
- `refresh_interval: -1` 期间新文档**搜索看不到**。验证阶段要调一次 `_refresh`，或者先恢复设置再确认。

并行度用 `slices`。`auto` 会在上限内按分片各给一个。`requests_per_second`（默认 `-1`，不限速）用来压住写入速度、保护搜索节点的负载。

```json
POST /_reindex?slices=auto&requests_per_second=2000&wait_for_completion=false
{ "source": { "index": "products-v1" }, "dest": { "index": "products-v2" } }
```

### 4.3 切换前的增量才是真问题

重建索引读的是启动那一刻的快照。**这期间写进源的变更不在目标里。** 零停机切换的难点就在这里。三种选项：

| 方式 | 做法 | 代价 |
|---|---|---|
| 短暂停写 | 对源设置 `index.blocks.write: true`，做最后一次增量重建后切换 | 停写期间写入失败（应用侧要排队或重试）。停写可压到秒级 |
| 双写 | 过渡期应用同时写两个索引 | 改应用，处理两侧的部分失败 |
| 增量重建 | 用 `updated_at > 重建开始时间` 再跑一次 | 要接受时钟偏差和延迟提交的事务 |

改动最小的是**短暂停写**。读一直活着，用户看不到；写由应用的队列或重试吸收。如果领域正确性直接对应金额，就要显式设计双写或增量重建。同类问题在 schema 上的通论见[零停机 schema 迁移实战](/zh/posts/zero-downtime-schema-migration/)。

### 4.4 别名切换放在一个原子请求里

应用只认**别名**，不认索引名。切换就是把别名挪过去。

```json
POST /_aliases
{
  "actions": [
    { "remove": { "index": "products-v1", "alias": "products", "must_exist": true } },
    { "add":    { "index": "products-v2", "alias": "products", "is_write_index": true } }
  ]
}
```

- `remove` 上加 `must_exist: true`，别名不存在时会直接失败而不是默默跳过，是一个只在预期状态下才切换的保险。
- `add` 上加 `is_write_index: true`，写入会去新索引。一个别名挂多个索引时，这用来指明写入目标。
- 同一个请求里的动作一起生效，不存在别名消失的瞬间。

切换后立刻要做的事：

1. `_refresh`、恢复 `number_of_replicas`、把 `refresh_interval` 改回 `1s`
2. 用 `GET /products/_count` 和几条样例查询对比 v1 与 v2 的结果
3. 用 `GET /products/_alias` 确认写入目标
4. **不要马上删 v1**。回滚只需要一个别名请求，删掉的索引回不来。

```mermaid
sequenceDiagram
  participant O as 运维
  participant E as Elasticsearch
  participant A as 应用
  O->>E: 创建目标索引 新映射与新分片数
  O->>E: refresh_interval -1 replicas 0
  O->>E: POST /_reindex wait_for_completion=false
  E-->>O: task id
  O->>E: GET /_tasks/task_id 查看进度
  E-->>O: 完成 created 与 updated 条数
  O->>E: refresh 并恢复 replicas 与 refresh_interval
  O->>E: POST /_aliases 一次完成 remove 与 add
  E-->>O: acknowledged true
  A->>E: 继续通过别名搜索与写入
```

想在切换过程中看到延迟与错误，就像 [OpenTelemetry 分布式追踪实战设计](/zh/posts/opentelemetry-distributed-tracing-design/)那样，把别名和索引版本作为标签写进客户端 span。“到底什么时候开始变慢”在对齐发布时间时是决定性的。

## 5. 混合检索 —— RRF retriever

### 5.1 为什么合并名次而不是分数

BM25 的分数随文档和查询变化，向量相似度则集中在 0 到 1 附近。直接相加会让一方吞掉另一方。用手调权重不如只用**名次**，这就是 reciprocal rank fusion（RRF）。

```text
score(d) = Σ over each result set q: 1 / (k + rank(q, d))
```

`rank` 从 1 开始，`k` 越大，排名靠后的文档影响越大。几乎不需要调参是 RRF 的优点。

### 5.2 请求形态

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

子 retriever **至少两个**。`standard` 是 BM25（或 ELSER 之类的稀疏向量），`knn` 是稠密向量一侧。

| 参数 | 默认值 | 含义 |
|---|---|---|
| `rank_constant` | `60` | 越大，低名次的影响越大。须为 1 以上 |
| `rank_window_size` | `size`（默认 10） | 每个子 retriever 取多少条。须不小于 `size` 且不小于 1 |
| `weight` | `1.0` | 包装形式（`{"retriever": {...}, "weight": 2.0}`）中给每个子项加权。不可为负 |
| `filter` | 无 | 对所有子项共同生效的布尔过滤器 |

权重会乘到分数上：`Σ weight_i × rrf_i`。“更信任韩语词形匹配一些”这种判断，可以用一个数字表达。

### 5.3 RRF 做不到的事

`rrf` 包住整个请求，所以很多熟悉的选项带不进来。

- **不能**与顶层 `query`、`knn` 同时使用（`query` 与 `retrievers` 二选一）。
- **不支持 `sort`、`rescore`、`scroll`**。支持的是聚合、`from`、suggester、高亮、collapse、profiling。
- `search_after` 依赖 `sort` 值，实际上用不了。分页用 `from`，上限仍是 `max_result_window`（10,000）。
- **不要自己传 PIT。** RRF 会在内部创建一个供所有子项共享，从外部传入只会破坏一致性。

分页上还有一点：`rank_window_size` 默认绑定在 `size` 上，如果每页的 `size` 不同，子项结果集就不同，**分数会抖**。给混合检索加分页时，请显式固定 `rank_window_size`。

`knn` 的默认值也值得知道：`k` 默认等于 `size`，`num_candidates` 默认 `1.5 × k`（最多 10,000）。`k` 大于 `rank_window_size` 时会被截断到 `rank_window_size`。

### 5.4 生产中的判断

- **混合检索不是免费的。** 稠密向量字段会一起增加索引时间、磁盘和内存。如果子串、代码、数字查询很多，那些留在 `standard` retriever 就好。
- **没有评估集就别开 RRF。** `rank_window_size` 和 `weight` 应该用固定的查询集和标准答案比较，而不是凭感觉。
- **过滤器放 `filter`。** 给每个子项复制同一份过滤器，最容易漏掉其中一个。
- **RRF 分数不是绝对值。** 不能像 BM25 那样用 `min_score` 截断，只有名次有意义。

## 6. 生产检查清单

- [ ] 还有索引停留在动态映射上吗。知道 `.keyword` 自带 `ignore_above: 256` 吗。
- [ ] 用于精确匹配、排序、聚合的字符串可能超过 256 字符吗。如果可能，字段映射写明确了吗。
- [ ] `keyword` 字段的 `ignore_above` 是否设在 8191 以内，长值会不会进到无上限的 `keyword`。
- [ ] 字段数量是否会逼近 `index.mapping.total_fields.limit`（默认 1000）。考虑过 `flattened`、`subobjects: false`、`ignore_dynamic_beyond_limit` 吗。
- [ ] 生产索引有 `dynamic: strict` 和索引模板吗。
- [ ] 每个走 `nori` 的字段，都用 `_analyze` 看过真实词项吗。
- [ ] 知道 `decompound_mode` 默认是 `discard`（丢掉原形）吗。
- [ ] `stoptags` 里的 `XPN` 还在吗。领域里存在 `비`、`무`、`미` 这类反转前缀吗。
- [ ] 用户词典是文件分发还是内联。各节点词典一致吗。
- [ ] 升级到 9.x 时，对 Nori 词典变化的索引重建有计划吗。
- [ ] 有页面能用 `from`/`size` 翻过 10,000 条吗。是调大 `max_result_window` 还是改用 `search_after`。
- [ ] `search_after` 的排序有唯一 tiebreaker 吗。用 PIT 时是否交给 `_shard_doc`。
- [ ] 是否用响应里的 `pit_id` 更新。游标过期是否映射为 4xx。是否调用 `DELETE /_pit`。
- [ ] 有观测打开中 PIT 数量的指标吗（`_nodes/stats/indices/search`）。
- [ ] 重建前是否先建好目标索引、对齐映射和分片数。源有 `_source` 吗。
- [ ] 批量写入期间用 `refresh_interval: -1`、`number_of_replicas: 0`，完成后恢复了吗。
- [ ] 切换前的增量怎么追上（停写、双写、增量重建）有文档吗。
- [ ] 别名切换是一个请求里的 `remove(must_exist: true)` 加 `add(is_write_index: true)` 吗。有回滚步骤吗。
- [ ] 混合检索固定了 `rank_window_size` 吗。没有用 `sort`、`scroll`、`min_score` 吧。
- [ ] RRF 的权重是用评估集定下来的吗。

## 结语

开头那个“搜索 비급여 却返回 급여”的问题，不是某一行配置写错，而是**没读默认值就上了生产**的结果。本文的四个地方形状完全一样。

1. **映射** —— `text` 加 `.keyword(256)`、Lucene 的 32766 字节、1000 个字段。默认值会悄悄削减数据。生产用 `dynamic: strict` 和模板固定下来。
2. **分析器** —— `decompound_mode` 默认 `discard`，默认 `stoptags` 会删掉 `XPN`。一次 `_analyze` 就能看见大部分。
3. **分页** —— `from`/`size` 在 10,000 条停住。`search_after` 加 PIT 加 `_shard_doc`，再加上没关掉的 PIT 的代价，是一整套。
4. **切换** —— 重建索引既不复制映射也不复制增量。别名要原子切换，旧索引留给回滚。
5. **混合检索** —— RRF 合并的是名次而不是分数。没有 `sort`、没有 `scroll`，分页靠 `from` 和固定的 `rank_window_size`。

搜索看起来是“有结果就行”的功能，实际上是**只有理解默认值的人才能安静运行**的领域。

相关阅读：[基于游标的分页实战设计](/zh/posts/cursor-pagination-design/)、[零停机 schema 迁移实战](/zh/posts/zero-downtime-schema-migration/)、[Redis 缓存实战设计](/zh/posts/redis-cache-design/)、[OpenTelemetry 分布式追踪实战设计](/zh/posts/opentelemetry-distributed-tracing-design/)。
