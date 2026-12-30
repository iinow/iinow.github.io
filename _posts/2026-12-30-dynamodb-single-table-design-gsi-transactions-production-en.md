---
layout: post
title: "Amazon DynamoDB Single-Table Design in Production — Partition Keys, GSI, Transactions & Global Tables MRSC"
summary: "A production guide to DynamoDB single-table design: partition keys and hot partitions, GSI and LSI, transactions, TTL, Streams, and Global Tables MRSC."
image: /img/og/dynamodb-single-table-design-gsi-transactions-production-en.png
image_alt: "Amazon DynamoDB Single-Table Design in Production — Partition Keys, GSI, Transactions & Global Tables MRSC"
category: Dev
lang: en
ref: dynamodb-single-table-design-gsi-transactions-production
permalink: /en/posts/dynamodb-single-table-design-gsi-transactions-production/
---

<dl class="facts">
  <div><dt>Per partition</dt><dd class="long">1,000<small>WCU</small></dd></div>
  <div><dt>GSIs per table</dt><dd class="long">20<small>max</small></dd></div>
  <div><dt>Transaction cap</dt><dd class="long">4<small>MB</small></dd></div>
  <div><dt>MRSC Regions</dt><dd class="long">15<small>total</small></dd></div>
</dl>

In DynamoDB, performance breaks not under heavy traffic but at the moment a **single key chosen during table design** starts to hurt. When writes pile onto one partition key, the table can have plenty of spare capacity while that partition is capped at 1,000 WCU. Attach a GSI key without thinking and its write throttling back-pressures the base table's writes too. Conversely, blindly following "put everything in one DynamoDB table" bundles data with different backup, encryption, and retention needs into a single blob. DynamoDB design is not about counting tables — it is **translating access patterns into keys and indexes**.

The outer conditions around DynamoDB have also changed considerably in the last two years. On November 14, 2024, AWS cut on-demand throughput prices by 50% and Global Tables prices by up to 67% (effective November 1). On June 30, 2025, **Multi-Region Strong Consistency (MRSC)** became generally available. On November 19, 2025, GSIs gained multi-attribute composite keys of up to eight attributes, and on February 3, 2026, **multi-account global tables** arrived. This post walks through single-table modeling, partitions, GSIs, capacity modes, transactions, TTL, Streams, Global Tables, and an operational checklist, based on the official documentation as of December 2026.

1. Single-table vs multi-table — where modeling starts
2. Partition keys and hot partitions — Adaptive Capacity, Split for Heat, Write Sharding
3. GSI, LSI, sparse indexes, GSI overloading — choosing the second key
4. Capacity modes, Warm Throughput, table classes — three cost switches
5. Transactions and conditional writes — where ACID actually holds
6. TTL, Streams, Global Tables, operations — expiry, replication, monitoring, a 12-item checklist

## 1. Single-table vs multi-table — where modeling starts

### 1.1 One table per service and the item collection

The official AWS documentation offers two starting points for a DynamoDB schema: **single-table design** and **multi-table design**. Single-table design stores multiple entity types in one table, grouping related data in an **item collection** — the set of items that share a partition key — and separating them by sort key (SK). Items in the same item collection sit physically close, so data read together, such as an order header and its line items, can be fetched **with a single `Query`**. The docs describe this benefit as a **materialized join** that the key design performs ahead of time instead of the application.

Here are the advantages and disadvantages the documentation lists for single-table design.

| Aspect | Detail |
|---|---|
| Pro — data locality | Read several entities in one call and cut round trips. Two items under 4 KB in one query cost 0.5 RCU eventually consistent; two queries cost 1 RCU |
| Pro — simpler operations | One table to manage for IAM, encryption keys, CloudWatch alarms, and capacity |
| Pro — smoother traffic | Mixed usage patterns aggregate into steadier consumption, improving utilization on provisioned tables |
| Con — learning curve | Designing against relational instincts is hard at first |
| Con — shared constraints | Backups are all-or-nothing, encryption is table-wide, and every change flows to Streams. Different per-item needs suffer |
| Con — classes and tools | Mixed hot and cold data weakens Standard-IA savings, and class-mapping tools such as GraphQL resolvers or the Enhanced Client struggle when one response holds several types |

The starting point is clear. Do not build a normalized model first and bolt queries on later; **write down the list of questions (access patterns) the table must answer, then design keys so each question is answered in one read**. The same idea recurs in patterns like [cursor-based pagination](/en/posts/cursor-pagination-design/), where DynamoDB's `LastEvaluatedKey` becomes the cursor for the next page.

### 1.2 When multi-table is the right answer

The docs say multi-table is sometimes better. If entities are **rarely queried together**, splitting them into tables is simpler and safer. Single-table design is an optimization for strongly coupled access patterns, not a universal rule.

| Situation | Recommendation | Reason |
|---|---|---|
| Query several entities together (order + items, user + profile) | Single table | One `Query` inside the item collection does the join |
| Analytics and aggregation (OLAP) | Multiple tables or another store | DynamoDB `Scan` is not for analytics. Export to S3, use Redshift zero-ETL or OpenSearch |
| Different lifecycle or retention per entity | Multiple tables | Apply Standard-IA per table; scope backups and deletes separately |
| Different team, security boundary, or per-tenant CMK | Multiple tables | Table-level IAM, KMS, and resource policy boundaries |
| Simple CRUD with few access patterns | Multiple tables | One table per entity is easy to read and maintain; GraphQL resolvers map 1:1 |
| Access patterns change often | Consider multiple tables | Changing keys means reloading data and adding a GSI means a backfill. Keep boundaries narrow |
| Hot and cold data in one table | Consider splitting | Standard-IA savings apply only to the cold table |

```mermaid
flowchart TB
  A["List access patterns"] --> B{"Query several entities<br/>in one call?"}
  B -->|"Yes"| C{"Same lifecycle<br/>and security?"}
  B -->|"No"| D["Multi-table design"]
  C -->|"Yes"| E["Single table<br/>+ GSI overloading"]
  C -->|"No"| D
  D --> F["One table per entity<br/>+ needed GSIs"]
```

The dividing line is not the number of entities but whether data is **read together (access correlation)** and whether its **operational requirements match**. If you must attach least-privilege policies across several tables in one account, the resource-level policy patterns in [AWS IAM Least Privilege and Cross-Account Security](/en/posts/aws-iam-least-privilege-policy-evaluation-sts-design/) apply directly.

### 1.3 An e-commerce and SaaS PK/SK model

Here is a typical single-table model holding tenants, users, orders, line items, products, and payments. `PK`/`SK` is the primary key, and `GSI1PK`/`GSI1SK` is an **overloaded GSI** shared by several entity types.

| Entity | PK | SK | GSI1PK | GSI1SK | Typical query |
|---|---|---|---|---|---|
| Tenant | `TENANT#t1` | `META` | – | – | Tenant settings |
| User | `TENANT#t1` | `USER#u1` | `USER#u1` | `PROFILE` | Users of a tenant |
| Order | `ORDER#o1` | `META` | `TENANT#t1` | `ORDER#2026-12-30#o1` | Order header + items |
| Order item | `ORDER#o1` | `ITEM#i1` | `PRODUCT#p1` | `ORDER#o1` | Orders per product |
| Product | `PRODUCT#p1` | `META` | `CATEGORY#books` | `PRODUCT#p1` | Products by category |
| Payment | `ORDER#o1` | `PAYMENT#v1` | – | – | Payment history of an order |

Three access patterns dominate this design.

- **Order header + items**: one `Query` with `PK = "ORDER#o1"` returns `META` and `ITEM#…` in sort key order.
- **A tenant's orders**: on `GSI1`, `GSI1PK = "TENANT#t1"` and `begins_with(GSI1SK, "ORDER#")`; narrow dates with `BETWEEN`.
- **Orders per product**: on the same `GSI1`, `GSI1PK = "PRODUCT#p1"`. Tenants, products, and categories share one index.

Design the SK as a **hierarchical composite sort key**, not a plain suffix. Leading `ORDER#2026-12-30#o1` with a group token and a date lets `begins_with` answer "orders in December" by key order rather than string tricks. Below is the DynamoDB JSON for a `PutItem` of the order header item.

```json
{
  "TableName": "AppTable",
  "Item": {
    "PK": { "S": "ORDER#o1" },
    "SK": { "S": "META" },
    "GSI1PK": { "S": "TENANT#t1" },
    "GSI1SK": { "S": "ORDER#2026-12-30#o1" },
    "entity": { "S": "Order" },
    "status": { "S": "CREATED" },
    "total": { "N": "59000" },
    "version": { "N": "1" },
    "updatedAt": { "S": "2026-12-30T09:00:00Z" }
  },
  "ConditionExpression": "attribute_not_exists(PK)"
}
```

The `entity` attribute is an auxiliary field that the Enhanced Client or operational tools use to tell item types apart. The maximum item size is **400 KB**, including attribute names; attribute names may be up to 64 KB, and nesting is allowed to 32 levels. Documents, images, or log bodies beyond that limit do not belong in the table — store them in S3 and keep only the key.

## 2. Partition keys and hot partitions — Adaptive Capacity, Split for Heat, Write Sharding

### 2.1 Limits of a single partition

DynamoDB stores data in **partitions**, and each partition has read, write, and size ceilings. Even when the table's provisioned capacity is ample, requests concentrated on one partition hit `KeyRangeThroughputExceeded`. Reads and writes are limited independently per partition, so the same partition can throttle reads while writes continue.

| Item | Limit | Note |
|---|---|---|
| Reads per partition | 3,000 RCU/s | One eventually consistent read costs 0.5 RCU, one strongly consistent read 1 RCU per 4 KB |
| Writes per partition | 1,000 WCU/s | 1 WCU = one 1 KB write per second; transactional writes cost 2× |
| Partition size | about 10 GB | Splits automatically when full |
| Item size | 400 KB | Including attribute names |
| Partition key / sort key | 2,048 / 1,024 bytes | Minimum 1 byte |
| `Query` response size | 1 MB | Continue with `LastEvaluatedKey` |
| Item collection size | 10 GB | Only when the table has an LSI. Without an LSI, collections split across partitions |
| Tables | 2,500 per Region | Up to 10,000 on request; beyond that, use separate accounts |

Item size multiplies the read unit. A 20 KB item read with strong consistency costs **5 RCU** per call, so one partition can serve about 600 such reads per second. A 400 KB item on a hot partition costs 100 RCU per read and reaches the 3,000 RCU cap in 30 reads per second. "Small and frequent" is the default rule in DynamoDB.

### 2.2 Adaptive Capacity and Split for Heat

When traffic is uneven across partitions, DynamoDB's **Adaptive Capacity** kicks in automatically. There is nothing to enable and no extra cost. It does two things: it lends extra capacity to hot partitions (burst capacity), and when a partition stays hot, **Split for Heat** splits it into two partitions that each get capacity. Items do not move back together, and partitions are **only split, never merged**. A table provisioned high and then lowered keeps its split partitions.

Split for Heat has two important limits.

- **An LSI prevents splitting within an item collection.** An LSI shares the base table's partition key, so items with the same PK must stay together physically. The AWS blog recommends a GSI with the same partition key instead of an LSI.
- **A monotonically increasing sort key makes splitting useless.** Writing to one partition key with an ever-increasing SK such as a timestamp sends every new write to the trailing partition no matter where you cut. Split for Heat detects this pattern and does not split, so writes to that partition key stay capped at **1,000 WCU** forever. The same holds for a GSI: a low-cardinality GSI partition key with an increasing SK turns GSI write throttling into base table backpressure.

As the official blog puts it, if the partition key carries a random sort key, that partition key can effectively serve unlimited WCU. A time-ordered key gains nothing from splitting.

```mermaid
flowchart TB
  A["Writes pile on<br/>one partition"] --> B{"Split for Heat<br/>helps?"}
  B -->|"Yes"| C["Partition splits<br/>capacity doubles"]
  B -->|"No"| D["1,000 WCU ceiling<br/>stays"]
  D --> E["Write Sharding<br/>suffix #0 to #9"]
  E --> F["Scatter-gather<br/>N queries then merge"]
```

### 2.3 The Write Sharding pattern

The standard way to spread a hot write key is **write sharding**: append a shard suffix from 0 to N-1 to the partition key (or GSI partition key), dividing one logical key across N physical partitions.

- **Pick the shard**: `hash(targetId) % N` or at random. Use hashing for data you later want to scan together, such as one user's events; random is enough for simple counters.
- **Writes**: each request goes to one shard (`SHARD#3` and so on), so write load per partition drops by a factor of N.
- **Reads (scatter-gather)**: `Query` each of the N shards and merge in the application. N queries each consume RCU, and provisioned tables need headroom for the parallel burst. The docs advise checking provisioned capacity and cost impact for parallel execution.
- **Trade-off**: more shards raise the write ceiling but also multiply read calls and cost. Start around ten shards and tune against write metrics.

```json
{
  "TableName": "AppTable",
  "Item": {
    "PK": { "S": "USER#u1" },
    "SK": { "S": "EVENT#2026-12-30T09:00:00Z#e-8f21" },
    "GSI1PK": { "S": "EVENT_SHARD#3" },
    "GSI1SK": { "S": "2026-12-30T09:00:00Z#e-8f21" },
    "type": { "S": "ORDER_PAID" },
    "shard": { "N": "3" }
  }
}
```

This example loads events into a shard chosen by `GSI1PK = hash(userId) % 10`. To read "events in the last hour", query all ten shards in parallel with `GSI1PK = EVENT_SHARD#n AND GSI1SK BETWEEN :from AND :to` and combine the results. A counter for a popular product's stock or view count that concentrates writes on a single item uses the same idea: accumulate across ten counter items and compute the exact total periodically or through Streams.

### 2.4 Hot partition signals and responses

If `WriteKeyRangeThroughputThrottleEvents` (or `ReadKeyRangeThroughputThrottleEvents`) rises in CloudWatch and the `ThrottlingReason` on `ThrottledRequests` is `KeyRangeThroughputExceeded`, you are hitting a partition limit. When table-wide `ConsumedWriteCapacityUnits` is below its cap yet writes bounce, check this signal first. Split for Heat sometimes resolves it within minutes, so confirm whether the throttling is brief before choosing a fix.

| Cause | Symptom | Response |
|---|---|---|
| Time-ordered or auto-incrementing key | One partition pinned at the 1,000 WCU ceiling | Write sharding, random suffix |
| Low-cardinality partition key (`STATUS#OPEN` etc.) | GSI write throttle, backpressure to the base table | Combine date, shard, or tenant in the key |
| Traffic concentrated on one popular item | Only one PK throttles | Sharded counters, item splitting |
| Table with an LSI | Item collection cannot split; 10 GB limit | Replace the LSI with a GSI |
| Very large items (tens to hundreds of KB) | Few requests exhaust RCU/WCU | Split attributes, offload to S3, compress |
| Over-provisioned then scaled down | Partition count never shrinks | Provision to the expected load from the start |

## 3. GSI, LSI, sparse indexes, GSI overloading — choosing the second key

### 3.1 GSI vs LSI

Secondary indexes let you query by attributes other than the primary key. A **GSI (global secondary index)** can have a different partition key and sort key from the base table; an **LSI (local secondary index)** shares the base table's partition key with a different sort key. In practice, avoiding LSIs and using GSIs is almost always right.

| Aspect | GSI | LSI |
|---|---|---|
| Default quota | 20 per table (adjustable on request) | 5 per table (not adjustable) |
| Creation | Can be added online after table creation | Only at table creation |
| Key | Partition key + optional sort key, free choice | Same partition key as base + one alternate sort key |
| Read consistency | Eventually consistent only | Supports strongly consistent reads |
| Non-projected attributes | Cannot fetch from the base table | Automatically fetched from the base table (higher latency and cost) |
| Capacity | Separate RCU/WCU per index; write backpressure | Shares base table capacity |
| Item collection size limit | None | 10 GB per partition key |
| Split for Heat | Supported | Blocks splitting an item collection |
| MRSC Global Tables | Supported (GSI reads are eventually consistent) | Not supported |
| Storage cost | Index items billed separately | Billed with the base table |

GSI synchronization is **asynchronous and eventually consistent**. Writes usually appear in under a second but can be delayed during failures, so treat GSI reads as possibly stale. Only `Query` and `Scan` work on a GSI; `GetItem` and `BatchGetItem` cannot target it. Index key attributes must be top-level `String`, `Number`, or `Binary`, and writing an item whose index key attribute type does not match the schema raises `ValidationException`.

Projection is `KEYS_ONLY`, `INCLUDE`, or `ALL`. Primary and index keys are always included; non-key attributes listed with `INCLUDE` count toward a table-wide limit of **100 attributes** summed across all secondary indexes (the same attribute in two indexes counts twice). `ALL` has the highest storage and write cost.

### 3.2 Sparse indexes and GSI overloading

A **sparse index** simply uses a built-in GSI behavior: if an item lacks an index key attribute, it is not written to the index. Give only the items that match a condition those key attributes, and the index stays small, cutting storage, write, and read cost. The documentation's example is open orders. Keep an `isOpen` attribute on orders until they ship, then delete it; an index keyed on `isOpen` holds only open orders.

**GSI overloading** mixes key values for different entities into one index. The `GSI1PK`/`GSI1SK` in section 1.3 is exactly that. `TENANT#t1` returns a tenant's orders, `PRODUCT#p1` returns orders per product, and `CATEGORY#books` returns products in a category. One index serves several entity types, saving index count and write cost.

```json
{
  "TableName": "AppTable",
  "Item": {
    "PK": { "S": "ORDER#o1" },
    "SK": { "S": "META" },
    "GSI1PK": { "S": "OPEN#TENANT#t1" },
    "GSI1SK": { "S": "2026-12-30T09:00:00Z#o1" },
    "status": { "S": "OPEN" }
  }
}
```

When `status` changes to `SHIPPED`, an `UpdateExpression` with `REMOVE GSI1PK, GSI1SK` removes the order from the open-orders index. A query on `GSI1PK = "OPEN#TENANT#t1"` returns only open orders, newest first. A smaller index means lower index write WCU and query RCU.

### 3.3 GSI write cost and online index creation

A GSI does not only add read cost; it sits **directly on the base table's write path**. Writing to the base table also writes to each affected GSI, and when a GSI lacks write capacity that backpressure throttles base table writes. For provisioned tables, the docs recommend setting a GSI's write capacity **equal to or greater than** the base table's.

| Write action | GSI writes |
|---|---|
| New item defines index key attributes | 1 insert |
| Index key value changes from A to B | 2 (delete + insert) |
| Index key attribute removed | 1 delete |
| Index key unchanged, projected attribute changes | 1 update |
| Only non-key, non-projected attributes change | 0 |
| Item previously absent from index gains key values | 1 insert |

Index item size is the base primary key plus index key plus projected attributes plus **100 bytes of overhead per item**. Index items larger than 1 KB cost proportionally more WCU. Remember that choosing a mutable attribute as an index key charges one update as two GSI writes.

Adding a GSI to an existing table makes DynamoDB backfill it by reading the base table. It runs online with no downtime, but backfill consumes write capacity and can throttle. Watch `OnlineIndexPercentageProgress`, `OnlineIndexConsumedWriteCapacity`, and `OnlineIndexThrottleEvents`. Under the default quota, a GSI cannot be created without allowlisting when the base table exceeds **50 TB**. If the table has high write volume or hot partitions, raise GSI write capacity before starting the backfill.

```mermaid
flowchart TB
  A["PutItem or UpdateItem"] --> B["Base table write"]
  B --> C{"GSI key attributes<br/>present?"}
  C -->|"No"| D["No GSI write<br/>sparse index"]
  C -->|"Yes"| E["Async GSI write<br/>2 writes on key change"]
  E --> F{"Enough GSI<br/>write capacity?"}
  F -->|"Yes"| G["Done, visible in ms"]
  F -->|"No"| H["Backpressure on<br/>base table writes"]
```

### 3.4 Multi-attribute GSI keys and recent changes

Since November 19, 2025, a GSI can use up to four attributes for its partition key and four for its sort key, **up to eight attributes** in total. For example, a partition key of `(tenantId, region)` and a sort key of `(round, bracket, matchId)` removes the need for synthetic strings like `TOURNAMENT#WINTER#SEASON#NA`. On query, specify every partition key attribute with equality and use sort key attributes left to right without skipping. You can build an index from attributes that already exist, avoiding synthetic backfill values, at no extra charge.

Other recent DynamoDB changes influence design choices.

| Date | Change | Design impact |
|---|---|---|
| 2024-11-14 | On-demand throughput −50%, Global Tables up to −67% (effective 11-01) | On-demand became the default choice for most workloads |
| 2025-06-30 | MRSC Global Tables GA | An option when tables need strong consistency across Regions |
| 2025-11-19 | Multi-attribute GSI composite keys (up to 8 attributes) | Index natural attributes without synthetic keys or backfill |
| 2026-02-03 | Multi-account global tables (MREC only) | Replicate across account and Region boundaries for isolation and DR |
| 2026-08-05 | Vector search GA (`SearchVectors`, vector indexes) | Keep embeddings in the same table for similarity search |
| 2026-11-05 | Bulk Put Items (S3 to an existing table) | Separate bulk loads from application writes |

Vector indexes default to 5 per table (up to 20 on request) and count toward the GSI quota. Dimensions reach 4,096, and `TopK` on `SearchVectors` is capped at 100. If you are only adding an embedding column to an existing DynamoDB application, you may not need a separate vector store.

## 4. Capacity modes, Warm Throughput, table classes — three cost switches

### 4.1 On-demand vs provisioned

Billing and scaling in DynamoDB start with the **capacity mode**. The docs describe on-demand as the default and recommended option for most workloads.

| Aspect | On-demand | Provisioned |
|---|---|---|
| Billing | Per request: RRU (4 KB read), WRU (1 KB write) | Per hour for provisioned RCU and WCU |
| Default table quota | 40,000 RRU + 40,000 WRU | 40,000 RCU + 40,000 WCU |
| Default account quota | Not applicable | 80,000 RCU + 80,000 WCU |
| New table performance | 12,000 reads/s, 4,000 writes/s | Per provisioned value |
| Scaling | Instant up to 2× the previous peak; exceeding 2× within 30 minutes can throttle | Auto Scaling; fast up, limited decreases per hour |
| Maximum limits | Set per table with `OnDemandMaxReadRequestUnits` and `WriteRequestUnits` | The provisioned value itself |
| Switching | Provisioned to on-demand up to 4 times in a 24-hour rolling window | On-demand to provisioned at any time |
| Minimum | – | 1 RCU / 1 WCU per table or GSI |

Capacity unit math is identical in both modes.

- **Reads**: 1 RCU (or RRU) = one strongly consistent read per second of an item up to 4 KB, or two eventually consistent reads per second. Round up for larger items.
- **Writes**: 1 WCU (or WRU) = one write per second of an item up to 1 KB. Round up for larger items.
- **Transactions**: both reads and writes cost **2×**. A canceled transaction still consumes capacity for the items it attempted.
- **GSI reads**: eventually consistent only, so 0.5 RCU per 4 KB.

A new on-demand table starts at 12,000 reads and 4,000 writes per second and instantly accepts up to double its previous peak. A table whose peak was 50,000 strongly consistent reads per second will handle 100,000 next. If traffic rises beyond double within **30 minutes**, it can throttle, so pre-warm with Warm Throughput or ramp growth over at least 30 minutes.

Decreases in provisioned mode are limited per day. Each UTC day starts with 4 available decreases, and one more becomes available every hour up to a maximum of 4 held at once — up to 27 decreases over a full day. Table and GSI decrease limits are separate, but a single request that decreases both is rejected as a whole if either exceeds its limit.

### 4.2 Warm Throughput

**Warm throughput** is the read and write volume a table or GSI can serve instantaneously. Every table and GSI has it by default, and DynamoDB adjusts it automatically from past usage at no cost. A new on-demand table starts around 4,000 WCU and 12,000 RCU per second; provisioned tables follow their provisioned values. Raising it manually is called **pre-warming**.

| Aspect | Detail |
|---|---|
| When billed | Default values are free. Only a manual increase costs, one time, on the difference between current and new values |
| Rate (us-east-1 example) | $0.00013 per added read unit (RCU rate), $0.00065 per added write unit (WCU rate) |
| Example | Raising reads from 12,000 to 100,000: 88,000 × $0.00013 = **$11.44** |
| Rollback | Warm throughput cannot be lowered once raised |
| Global Tables | Setting synchronizes to every replica and is **billed in each Region** |
| Witness Region | No rWCU, storage, or replication transfer charges |
| Table classes | Same for Standard and Standard-IA |

For example, pre-warming a table from 12,000 RCU and 4,000 WCU to 100,000 RCU and 40,000 WCU costs a one-time fee for 88,000 RCU and 36,000 WCU — about $11.44 + $23.40 = $34.84 in us-east-1 (rates vary by Region and actual difference). Use it only for launches or sales with expected bursts of ten times or more; day-to-day traffic is cheaper on on-demand autoscaling. On a global table, pre-warming one Region sets every replica to the same value and bills each Region, so multiply by the number of replicas.

### 4.3 Table classes — Standard vs Standard-IA

The **table class** shifts the balance between storage cost and throughput cost. The default for new tables is **DynamoDB Standard**.

| Aspect | DynamoDB Standard | DynamoDB Standard-IA |
|---|---|---|
| Storage cost | Baseline | About **60% lower** |
| Read/write cost | Baseline (about 20% lower than IA) | About **25% higher** |
| Performance, durability | Same | Same |
| Switching | Twice per 30 days | Twice per 30 days |
| Reserved capacity | Supported | Not supported |
| Regions | All Regions | All except China Regions and GovCloud |
| Best fit | Storage is about 50% or less of monthly cost | Storage is about 50% or more of monthly cost; long retention with few updates or reads |

The rule of thumb is simple. If storage is more than half the monthly bill and reads and writes are infrequent, Standard-IA wins — application logs, old order history, past-season data. Put IA on a frequently updated operational table and the 25% throughput premium eats the storage savings. The docs also list this as a single-table drawback: mixing hot and cold data in one table makes it hard to capture IA's savings. For broader cost work, it helps to look at traffic paths service by service, as in [AWS VPC Networking and Cost Optimization](/en/posts/aws-vpc-nat-gateway-privatelink-networking-design/).

## 5. Transactions and conditional writes — where ACID actually holds

### 5.1 The basics of conditional writes

Conditional writes are the cheapest consistency tool in DynamoDB. Attach a `ConditionExpression` to `PutItem`, `UpdateItem`, or `DeleteItem` and the write runs only if the condition holds; otherwise you get `ConditionalCheckFailedException` (HTTP 400). The failure increments `ConditionalCheckFailedRequests` but is not counted in `UserErrors`.

- **Insert-only**: `attribute_not_exists(PK)` prevents creating the same key twice. It is the first line of defense for payment requests and webhook handling.
- **Optimistic locking**: keep a `version` attribute and update with `SET version = version + :one ... ConditionExpression: version = :expected`. Of two concurrent updates to the same item, the later one fails and retries. For read-modify-write contention on DynamoDB, this pattern beats a distributed lock in both cost and latency — see [Distributed Lock Design](/en/posts/distributed-lock-design/).
- **Inspecting why a condition failed**: in a transaction, `CancellationReasons` lists per-item outcomes; on a plain `ConditionalCheckFailedException`, set `ReturnValuesOnConditionCheckFailure = ALL_OLD` to see the previous item.

Below is a `PutItem` request that prevents creating the same order ID twice.

```json
{
  "TableName": "AppTable",
  "Item": {
    "PK": { "S": "ORDER#o1" },
    "SK": { "S": "META" },
    "entity": { "S": "Order" },
    "status": { "S": "CREATED" },
    "version": { "N": "1" },
    "total": { "N": "59000" }
  },
  "ConditionExpression": "attribute_not_exists(PK)",
  "ReturnValuesOnConditionCheckFailure": "ALL_OLD"
}
```

### 5.2 Rules for TransactWriteItems and TransactGetItems

DynamoDB transactions come in `TransactWriteItems` (up to 100 `Put`, `Update`, `Delete`, and `ConditionCheck` actions) and `TransactGetItems` (up to 100 `Get` actions). Here are the documented limits.

| Aspect | Rule |
|---|---|
| Item count | Up to **100** distinct items per transaction |
| Request size | Up to **4 MB**. If the stored size of items whose conditions fail also exceeds 4 MB, DynamoDB returns `ValidationException` instead of `TransactionCanceledException` |
| Same item twice | No two actions may target the same item (`ConditionCheck` plus `Update` is rejected) |
| Scope | Tables in the same AWS account and Region only. No cross-Region transactions |
| Indexes | Transactions cannot target indexes |
| Isolation | Serializable between transactional operations and single-item `PutItem`, `UpdateItem`, `DeleteItem`, `GetItem`. Read-committed against `BatchGetItem`, `Query`, `Scan` |
| Conflicts | Conflicts raise `TransactionCanceledException` with `CancellationReasons`; a standard write colliding with an ongoing transaction gets `TransactionConflictException`. The `TransactionConflict` metric increments |
| Retries | SDKs do not retry `TransactionCanceledException` automatically; `TransactionInProgressException` is retried by default |
| Capacity | Two underlying reads or writes per item (prepare and commit) → **2× consumption**. A transaction canceled by a failed condition still consumes for every item it attempted |
| Idempotency | `ClientRequestToken` is valid for **10 minutes** after the request finishes. After that the same token is a new request. Reusing it within the window with different parameters raises `IdempotentParameterMismatch` |
| Streams | Records from one transaction can arrive at different times and interleave with other transactions. Consumers must not assume atomicity |
| Backups and exports | A backup or export taken mid-propagation can contain only part of a transaction |
| DAX | Supported. `TransactWriteItems` passes through DAX, and DAX runs `TransactGetItems` in the background to populate the cache, consuming additional RCUs |

```json
{
  "TransactItems": [
    {
      "Update": {
        "TableName": "AppTable",
        "Key": {
          "PK": { "S": "ORDER#o1" },
          "SK": { "S": "META" }
        },
        "UpdateExpression": "SET #s = :paid, version = version + :one",
        "ConditionExpression": "version = :expected AND #s = :created",
        "ExpressionAttributeNames": { "#s": "status" },
        "ExpressionAttributeValues": {
          ":paid": { "S": "PAID" },
          ":created": { "S": "CREATED" },
          ":one": { "N": "1" },
          ":expected": { "N": "1" }
        }
      }
    },
    {
      "Put": {
        "TableName": "AppTable",
        "Item": {
          "PK": { "S": "ORDER#o1" },
          "SK": { "S": "PAYMENT#v1" },
          "status": { "S": "APPROVED" },
          "amount": { "N": "59000" }
        },
        "ConditionExpression": "attribute_not_exists(SK)"
      }
    },
    {
      "ConditionCheck": {
        "TableName": "AppTable",
        "Key": {
          "PK": { "S": "ORDER#o1" },
          "SK": { "S": "STOCK#p1" }
        },
        "ConditionExpression": "available >= :qty",
        "ExpressionAttributeValues": { ":qty": { "N": "1" } }
      }
    }
  ],
  "ClientRequestToken": "pay-order-o1-20261230"
}
```

The same work in AWS SDK for Java 2.x looks like this. The key parts are passing `ClientRequestToken` and branching on `CancellationReasons` when `TransactionCanceledException` arrives.

```java
import java.util.List;
import java.util.Map;
import software.amazon.awssdk.services.dynamodb.DynamoDbClient;
import software.amazon.awssdk.services.dynamodb.model.AttributeValue;
import software.amazon.awssdk.services.dynamodb.model.Put;
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem;
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest;
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException;
import software.amazon.awssdk.services.dynamodb.model.Update;

public class OrderPayment {
  private final DynamoDbClient ddb = DynamoDbClient.create();

  public void markPaid(String orderId, int expectedVersion) {
    var orderKey = Map.of(
        "PK", AttributeValue.fromS("ORDER#" + orderId),
        "SK", AttributeValue.fromS("META"));

    var updateOrder = TransactWriteItem.builder().update(Update.builder()
        .tableName("AppTable")
        .key(orderKey)
        .updateExpression("SET #s = :paid, version = version + :one")
        .conditionExpression("version = :expected AND #s = :created")
        .expressionAttributeNames(Map.of("#s", "status"))
        .expressionAttributeValues(Map.of(
            ":paid", AttributeValue.fromS("PAID"),
            ":created", AttributeValue.fromS("CREATED"),
            ":one", AttributeValue.fromN("1"),
            ":expected", AttributeValue.fromN(Integer.toString(expectedVersion))))
        .build()).build();

    var putPayment = TransactWriteItem.builder().put(Put.builder()
        .tableName("AppTable")
        .item(Map.of(
            "PK", AttributeValue.fromS("ORDER#" + orderId),
            "SK", AttributeValue.fromS("PAYMENT#v" + expectedVersion),
            "status", AttributeValue.fromS("APPROVED")))
        .conditionExpression("attribute_not_exists(SK)")
        .build()).build();

    try {
      ddb.transactWriteItems(TransactWriteItemsRequest.builder()
          .clientRequestToken("pay-" + orderId + "-" + expectedVersion)
          .transactItems(List.of(updateOrder, putPayment))
          .build());
    } catch (TransactionCanceledException e) {
      // SDK does not retry this. Inspect CancellationReasons and decide.
      throw new IllegalStateException("cancelled: " + e.cancellationReasons(), e);
    }
  }
}
```

### 5.3 BatchWriteItem vs TransactWriteItems

The names look alike, but the behavior is entirely different. `BatchWriteItem` is for bulk loading; `TransactWriteItems` is for business invariants.

| Aspect | BatchWriteItem | TransactWriteItems |
|---|---|---|
| Atomicity | None. Some actions may succeed; failures return in `UnprocessedItems` | All-or-nothing |
| Actions | `Put` and `Delete` only; no `UpdateItem` | `Put`, `Update`, `Delete`, `ConditionCheck` |
| Conditions | Not supported | Per-item condition expressions |
| Limits | 25 requests, 16 MB | 100 items, 4 MB |
| Capacity | Same as normal writes | 2× |
| Failure handling | Retry `UnprocessedItems` with exponential backoff | Do not retry `TransactionCanceledException`; branch on the reasons |
| Fit | Bulk loads, batch backoff | Order, payment, and stock that must commit together |

### 5.4 Global tables and the transaction boundary

A transaction's ACID guarantee holds **only in the Region where the write API is invoked**. The docs state that transactions are not supported across Regions in global tables. If you run `TransactWriteItems` in us-east-1 on a global table with replicas in us-east-2 and us-west-2, changes replicate only after they commit in the source Region, so another Region can observe a **partially applied transaction**. When you need a consistent snapshot of several items, read them together with `TransactGetItems`.

MRSC global tables in particular **do not support transactions at all**: `TransactWriteItems` and `TransactGetItems` cannot be called, and neither TTL nor LSIs are supported. Check these limits against your feature requirements before choosing MRSC.

Consistency outside transactions needs design too. `ClientRequestToken` only covers 10 minutes, so if you need a longer idempotency window, store an idempotency record in the table — see [Idempotency Key Design](/en/posts/idempotency-key-design/). When a commit must trigger notifications, deliveries, or indexing in other systems, use Streams as the event source together with the [Transactional Outbox pattern](/en/posts/transactional-outbox-pattern/).

## 6. TTL, Streams, Global Tables, operations — expiry, replication, monitoring, a 12-item checklist

### 6.1 TTL rules and traps

**TTL (Time to Live)** puts an expiry time on items so stale data is removed automatically.

- The expiry attribute must be a **Number holding Unix epoch seconds**. Strings or other types are ignored by TTL.
- Expired items are deleted asynchronously, typically **within a few days** (the API reference says usually within two days), and that delete **consumes no WCU**. It is not immediate.
- An item whose expiry time has passed but which is not yet deleted is still **returned** by `GetItem`, `Query`, and `Scan`. Filter results with a `FilterExpression` such as `ttl > now`. Filters apply after reading, so RCU is billed on what was read before filtering.
- You can still update an expired item pending deletion; moving its TTL attribute to the future or removing it cancels the deletion.
- `UpdateTimeToLive` can be called **once per hour per table**. Enabling takes about an hour to fully propagate, and calling again on the same table inside that window — or enabling TTL with a different attribute name while TTL is already active — returns `ValidationException`. Treat an "already enabled" error as confirmation that the setting is in place.
- After TTL is disabled, deletions may continue for about 30 minutes, and a table restored from backup must have TTL configured again. The attribute name is case sensitive.
- **MRSC global tables do not support TTL.** On MREC global tables, the initial TTL delete in the source Region consumes no WCU, but the replicated delete consumes rWCU (provisioned) or rWRU (on-demand) in each replica Region, with applicable charges.

Receiving TTL deletes through Streams for archiving or settlement is common. TTL delete records carry `userIdentity.type = "Service"` and `userIdentity.principalId = "dynamodb.amazonaws.com"` to distinguish them from user deletes. On a global table, however, `userIdentity` is set only in the Region where TTL ran, not in Regions that received the replicated delete. The Lambda event source filter looks like this.

```json
{
  "Filters": [
    {
      "Pattern": "{\"userIdentity\":{\"type\":[\"Service\"],\"principalId\":[\"dynamodb.amazonaws.com\"]}}"
    }
  ]
}
```

Streams themselves retain records for **24 hours**, with ordering guaranteed per item. Lambda reads each open shard in order with one function instance by default; raising `ParallelizationFactor` (up to 10) adds concurrency while preserving order for the same item. The docs recommend limiting concurrent readers per shard to one for global tables.

### 6.2 Global tables — MREC vs MRSC

The current global tables version is `2019.11.21 (Current)`, an active-active multi-Region replication feature with a 99.999% availability SLA. There are two consistency modes, **MREC (multi-Region eventual consistency)** and **MRSC (multi-Region strong consistency)**, with MREC as the default. Replicas with different modes cannot share a global table, and the mode cannot be changed in place — return a replica to a single-Region table and create a new global table.

| Aspect | MREC | MRSC |
|---|---|---|
| Replication | Asynchronous, in the background | Each item change is **synchronously replicated to at least one other Region** before the write returns success |
| Conflict handling | Last-writer-wins | Concurrent changes to the same item raise `ReplicatedWriteConflictException`; retry |
| Read consistency | Reads in other Regions are eventually consistent | Eventually consistent by default; `ConsistentRead=true` for strong reads. Conditions evaluate against the latest version |
| RPO | Greater than zero | **RPO 0** for acknowledged writes |
| Participating Regions | Two or more, any Regions | **Exactly three** (three replicas, or two replicas plus a witness), chosen from 15 Regions as of September 2026 |
| Latency | Lower write and strong-read latency | Higher write and strong-read latency from cross-Region coordination |
| TTL | Supported (replicated delete billed as rWCU/rWRU) | **Not supported** |
| Transactions | Within one Region only; not across Regions | **Not supported** |
| LSI | Supported (consumes replicated write units) | Not supported |
| GSI | Supported | Supported (reads eventually consistent) |
| Streams | Used for replication | Not used for replication. If enabled, updates to the same item appear in the same order across replicas |
| `ReplicationLatency` metric | Published | Not published |
| Availability behavior | Staleness bounded by replication delay | Writes and strong reads work while another participating Region (replica or witness) is reachable; otherwise only eventually consistent reads |
| Accounts | Same account / multi-account (MREC) | Same account only |
| Witness cost | – | No rWCU, storage, or replication transfer charges for the witness |

MRSC supported Regions expanded on September 23, 2026 to 15: us-east-1, us-east-2, us-west-2, ca-central-1, eu-west-1, eu-west-2, eu-west-3, eu-central-1, eu-north-1, eu-south-2, ap-northeast-1 (Tokyo), ap-northeast-2 (Seoul), ap-northeast-3 (Osaka), ap-south-1 (Mumbai), and ap-southeast-1 (Singapore). You can choose **any three**, including cross-continent combinations. A witness does not appear as a table in your account; check `GlobalTableWitnesses` and `ReplicaStatus` from `DescribeTable`.

Whether the configuration is three replicas or two plus a witness, MRSC availability rests on **one other participating Region**, not a majority. An active replica can process writes and strong reads while it can reach one other participating Region (replica or witness); isolated, it serves only eventually consistent reads. When a failed Region returns, DynamoDB catches it up automatically; until catch-up finishes, writes and strong reads to that replica fail with a retryable server error while eventually consistent reads return what is available. To rehearse Regional isolation, use the DynamoDB global tables actions in AWS Fault Injection Service. During an MRSC experiment, eventually consistent reads remain available, but table settings changes such as billing mode or throughput are blocked.

Converting an existing single-Region table to MRSC is possible even with data. From the original Region, call `UpdateTable` with `MultiRegionConsistency=STRONG` and either two new replicas or one replica and a witness; DynamoDB keeps the original table, creates the replicas, and copies data. Within minutes of the request, the original table takes on MRSC-level write and strong-read latency, and keeps it after conversion completes. Copying data can take hours depending on size, and the original continues serving non-transactional reads and writes meanwhile. Do not send failover traffic to a new replica until it is `ACTIVE`. An in-progress conversion can be stopped only while the new replicas are `CREATING`, and a completed MRSC configuration cannot add a replica or delete just one replica or witness.

On price, multi-Region replicated write pricing has matched single-Region writes since November 1, 2024. **rWCUs and rWRUs are priced the same as single-Region WCUs and WRUs**, and there are no cross-Region data transfer fees for replicating between replicas of a global table. Replicated write units are billed in **every Region containing a replica**. MRSC and MREC use the same replicated write unit structure; only a witness is exempt. Launched February 3, 2026, **multi-account global tables** place each replica in a distinct account and Region and support MREC only. Set `GlobalTableSettingsReplication` to `ENABLED` for each replica and allow other accounts to join through resource-based policies. Multi-account global tables publish `ReplicationLatency`.

```mermaid
flowchart TB
  A["Need multi-Region"] --> B{"RPO 0 and<br/>strong reads?"}
  B -->|"No"| C["MREC<br/>async, LWW"]
  B -->|"Yes"| D{"Need TTL or<br/>transactions?"}
  D -->|"Yes"| E["MRSC cannot<br/>stay single-Region"]
  D -->|"No"| F["MRSC<br/>exactly 3 Regions"]
  F --> G["3 replicas or<br/>2 replicas + witness"]
```

### 6.3 Monitoring metrics and diagnosis

DynamoDB publishes table, GSI, and global table metrics to CloudWatch. These metrics aggregate at one-minute intervals: `ConditionalCheckFailedRequests`, `ConsumedReadCapacityUnits`, `ConsumedWriteCapacityUnits`, `ReadThrottleEvents`, `WriteThrottleEvents`, `ThrottledRequests`, `TransactionConflict`, `SystemErrors`, `UserErrors`, `SuccessfulRequestLatency`, `TimeToLiveDeletedItemCount`, and others.

| Metric | Meaning and caveat |
|---|---|
| Consumed capacity | `ConsumedReadCapacityUnits` and `ConsumedWriteCapacityUnits` are the capacity actually consumed. The `TableName` dimension excludes GSIs, so view a GSI by `GlobalSecondaryIndexName`; the write `Source` dimension separates `Customer` from `GlobalTable` (replicated writes) |
| Throttled requests | `ThrottledRequests` counts throttled requests. Use `ThrottlingReason` to separate `KeyRangeThroughputExceeded` (partition), provisioned limits, and on-demand maximums |
| Limit events | `ReadThrottleEvents` and `WriteThrottleEvents` count events that hit a capacity limit. Partition-level metrics are `ReadKeyRangeThroughputThrottleEvents` and `WriteKeyRangeThroughputThrottleEvents`; on-demand maximums use `ReadMaxOnDemandThroughputThrottleEvents`; the account limit uses `ReadAccountLimitThrottleEvents` |
| Condition failures | `ConditionalCheckFailedRequests` counts writes whose condition was false. It is HTTP 400 but not in `UserErrors`, so decide whether it is a normal flow (blocking duplicates) or an error |
| Transaction conflicts | `TransactionConflict` counts item-level requests rejected by a transaction conflict. Rising values mean hot keys or oversized transactions; narrow them |
| Replication lag | `ReplicationLatency` is the delay before a write appears in another replica. Published for MREC and multi-account; **not published for MRSC** |
| Online index | `OnlineIndexPercentageProgress` and `OnlineIndexThrottleEvents` show GSI backfill progress and throttling. They appear only when adding an index to an existing table |
| TTL deletes | `TimeToLiveDeletedItemCount` is the number of items deleted by TTL. Use it to confirm TTL is actually working |
| KDS replication | `AgeOfOldestUnreplicatedRecord` and `FailedToReplicateRecordCount` show Kinesis Data Streams replication lag and failures. Watch them when streaming to KDS |
| Fault injection | `FaultInjectionServiceInducedErrors` counts errors induced by AWS FIS experiments. Separate them from real errors during a test |

Diagnosis is fastest when you narrow down which limit was hit. (1) Check `ThrottledRequests` and its `ThrottlingReason`. (2) For partition-level throttling, apply the hot partition fixes in section 2; for provisioned limits, raise capacity or enable Auto Scaling; for on-demand limits, review `OnDemandMaxReadRequestUnits` and `WriteRequestUnits`. (3) Condition failures and transaction conflicts may be normal flows rather than errors, so read them alongside the caller's retry policy. (4) For global tables, watch `ReplicationLatency` and `PendingReplicationCount` — MRSC has no `ReplicationLatency`, so look at request latency together with `FaultInjectionServiceInducedErrors`.

### 6.4 Anti-patterns and alternatives

| Anti-pattern | Symptom | Alternative |
|---|---|---|
| `Scan` + `FilterExpression` for lists | Reads the whole table and filters, blowing up RCU | Design a GSI or composite key for a `Query` |
| Writes on a time-ordered or increasing SK | 1,000 WCU partition ceiling; Split for Heat cannot help | Write sharding, random suffix, sharded counters |
| A separate GSI per entity | Pushes the 20-index quota; multiplies write cost | Sparse index + GSI overloading |
| Using an LSI | 10 GB item collection limit, blocks splitting, unsupported on MRSC | Replace with a GSI on the same partition key |
| `ALL` projection everywhere | Higher index storage and write cost | `KEYS_ONLY` or `INCLUDE` with only needed attributes |
| Large transactions | 2× capacity, conflicts, 4 MB failures | Group only items that must commit together |
| Expecting consistency from `BatchWriteItem` | Partial success; no conditions | `TransactWriteItems` for invariants; `BatchWriteItem` + `UnprocessedItems` retry for bulk |
| Treating TTL as immediate deletion | Expired items still appear in reads | `FilterExpression` on `ttl > now`; accept the multi-day delay |
| Items near 400 KB | A single read costs tens of RCUs | Split attributes, offload to S3 |
| Over-provisioning then scaling down | Partitions never merge, leaving inefficiency | Start at expected load and use Auto Scaling |
| Expecting transactional consistency on MREC | Partial application observed in other Regions | No cross-Region transactions; use `TransactGetItems` snapshots |
| Designing MRSC with TTL or transactions | Unsupported features force redesign | Check the section 6.2 table first |

### 6.5 A 12-item production checklist

| # | Check |
|---|---|
| 1 | Did you list access patterns first and choose PK/SK so each question is answered in one read? |
| 2 | Did you compute partition key cardinality and the maximum write per partition (1,000 WCU/s)? |
| 3 | Do writes concentrate on a monotonic sort key? If so, did you apply write sharding? |
| 4 | Did you avoid LSIs to escape the 10 GB item collection limit and the Split for Heat block? |
| 5 | Are GSIs minimized with overloading and sparse indexes, and within the default quota of 20? |
| 6 | Is GSI write capacity at least the base table's, and do you monitor GSI-to-base write backpressure? |
| 7 | Did you minimize projections to `KEYS_ONLY`/`INCLUDE` and stay within 100 non-key attributes across indexes? |
| 8 | Did you choose the capacity mode (on-demand default, provisioned only if needed) and account for switching limits (4 per 24 hours)? |
| 9 | Did you pre-warm peak events with Warm Throughput and estimate the one-time cost per Region and replica? |
| 10 | Did you consider splitting cold data and applying Standard-IA (twice per 30 days, no reserved capacity)? |
| 11 | Do transactions respect 100 items, 4 MB, 2× capacity, and no duplicate items, with `ClientRequestToken` and `CancellationReasons` handling? |
| 12 | Do you filter expired TTL items, identify TTL deletes via `userIdentity`, respect the 24-hour Streams window, and have metrics and alarms in place? |

### 6.6 Wrapping up

The core of DynamoDB single-table design is not "one table" but keeping the order **access pattern → key → partition distribution → index → cost**. Choose keys knowing the 1,000 WCU partition ceiling and how Split for Heat behaves, and most hot partitions disappear at design time. Keep GSIs few with overloading and sparse indexes, default to on-demand capacity, and tune cost with pre-warming and table class. Use conditional writes and transactions where consistency matters, accepting 2× capacity, 4 MB, and the Region boundary; for multi-Region needs, check the MREC vs MRSC feature differences (no TTL, transactions, or LSI on MRSC; exactly three Regions) in a table first. Follow that order and DynamoDB becomes not just a fast key-value store but an operational database with predictable cost and latency.
