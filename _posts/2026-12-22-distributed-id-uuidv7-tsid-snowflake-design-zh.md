---
layout: post
title: "分布式 ID 生成实战：从 UUID v4 到 UUID v7、TSID、Snowflake 与 PostgreSQL 18"
summary: "从 UUID v4 的 B-Tree 碎片化讲到 RFC 9562 UUID v7 位结构与单调递增、TSID 和 Snowflake 的时钟与 worker ID 陷阱、PostgreSQL 18·19 的 uuidv7()、MySQL BINARY(16) 以及 Hibernate 7.4 实战。"
image: /img/og/distributed-id-uuidv7-tsid-snowflake-design-zh.png
image_alt: "分布式 ID 生成实战：从 UUID v4 到 UUID v7、TSID、Snowflake 与 PostgreSQL 18"
category: 开发
lang: zh
ref: distributed-id-uuidv7-tsid-snowflake-design
permalink: /zh/posts/distributed-id-uuidv7-tsid-snowflake-design/
---

<dl class="facts">
  <div><dt>UUID v7</dt><dd>RFC 9562</dd></div>
  <div><dt>TSID</dt><dd>64<small>bit</small></dd></div>
  <div><dt>PostgreSQL</dt><dd>18+</dd></div>
  <div><dt>Hibernate</dt><dd>7.4</dd></div>
</dl>

表的什么列做主键（PK），是建表时决定一次、之后几乎不再改动的选择。但这个决定会在十年甚至更久里影响写入性能、索引大小、分区、外部 API 的安全以及服务之间的数据合并。在只有一个数据库、只用 `AUTO_INCREMENT` 或 `BIGSERIAL` 的年代，这基本没有问题。如今数据行在不同的服务和地域生成，事件通过 Kafka 和 Webhook 传递，Kubernetes 中的 Pod 频繁替换。如果把 ID 当作“数据库发的号”，在这个环境里瓶颈和冲突很快就会显现。

截至 2026 年 12 月，可选方案已经相当清晰。RFC 9562（2024 年 5 月）把 UUID v7 定为标准，PostgreSQL 18（2025-09-25）内置了 `uuidv7()`，19（2026-11-19）又增加了 `uuid` 与 `bytea` 的转换以及保持排序的 `base32hex` 编码。Java 方面，Hibernate ORM 7.4.18.Final（2026-12-07，由 Spring Boot 4.2.1 管理）提供 `UuidGenerator.Style.VERSION_7`；需要 64 位整数时，TSID 和 Snowflake 仍是强有力的选择。本文用六部分说明**为什么**选、**在哪里**会出问题，并配上实际配置和代码。

1. 为什么主键和 ID 的选择决定性能与运维 —— AUTO_INCREMENT 的局限、UUID v4 的 B-Tree 碎片化、对比表
2. RFC 9562 UUID v7 —— 位结构、同一毫秒内保持单调的三种方法、安全与隐私
3. Snowflake 与 TSID —— 64 位整数 ID 的时钟回拨与 worker ID 陷阱，以及与 ULID 的对比
4. PostgreSQL 18·19 的 `uuidv7()` 与 MySQL 存储策略 —— `BINARY(16)`、`UUID_TO_BIN`、分区
5. Java、Spring Boot、Hibernate 7 实战 —— `VERSION_7`、uuid-creator、TSID、JSON 序列化、`Persistable` 陷阱
6. 选型决策指南、迁移与运维检查清单

如果想直接生成值或粘贴分析，可以使用站内的 [UUID v7 生成器](/zh/online/uuid-v7/) 和 [TSID 生成器](/zh/online/tsid/)。两者都只在浏览器内计算，不会把输入发送到服务器。

## 1. 为什么数据库主键或 ID 的选择主导性能与运维

### 1.1 `AUTO_INCREMENT` 与 `BIGSERIAL` 的局限

顺序整数主键在很多场景下仍是最佳选择：8 字节、很小，值单调递增，B-Tree 插入只发生在最右端，人也容易读。问题出在“这个值属于**单个数据库的序列**”这一前提。

- **分布式环境中的单点瓶颈**：序列归一个数据库实例所有。多个服务要共用一套编号，就得每次向中心数据库或专用 ID 服务询问，这个往返落在写路径上。序列缓存（`CACHE`）或 Hi/Lo 块分配可以减少往返，但又多出“哪些参与者持有块”的运维状态，参与者重启后还会留下空洞。
- **多库与分片合并冲突**：不同数据库各自使用 `BIGSERIAL` 会生成相同的号。以后合并数据或汇总到分析库时，为避免主键冲突，需要手动切分偏移（把分片 ID 压进高位）或维护映射表。
- **序号与规模暴露与 IDOR**：URL 中出现 `/orders/1001`，说明系统规模和生成顺序，还能猜出下一个值（`1002`）去试访问。**IDOR（不安全的直接对象引用）**正是从这里开始的。如果没有授权校验，只改一个号就能打开别人的订单。隐藏主键永远不能替代授权，但顺序号让猜测和批量枚举太容易了。
- **事务回滚与缓存造成的空洞**：序列不受事务控制。`CACHE 100` 重启一次就会整段跳过 100 个号，失败的 insert 也会消耗编号。“编号等于条数”的假设随之破产。

一句话，单库、单服务、不对外暴露的内部 ID，用 `BIGINT` 序列最简单也最好。只要前提有一条不成立，就该看其他方案。

### 1.2 随机 `UUID v4` 的 B-Tree 碎片化

UUID v4 的 122 位全是随机数。任何节点生成都不会冲突，也无法从值推知生成时间和顺序。代价是它**完全没有排序性**。新行的键随机散落在整个索引中，对 B-Tree 造成以下开销。

**MySQL InnoDB —— 聚簇索引就是表**

InnoDB 按主键顺序把行存放在**聚簇索引**（B+Tree）里，二级索引的叶子节点也保存主键值。用随机主键插入时：

- 每次落到索引的随机叶子页，页满时发生**页分裂**，分出的两页各约一半满，之后这些空闲很少被填满。同样的行数占用更多页，表文件变大，缓冲池要装更多页，缓存未命中增加。
- 每次插入都要读写随机叶子页，**写放大**加剧；二级索引也按同样的随机顺序插入。每个二级索引都复制一份 16 字节的主键，所以索引都比 8 字节整数主键时更大。
- 顺序主键只需在右端页插入，页分裂也只在右端发生，页面填充率高得多。批量插入基准里常见随机主键的表大小接近翻倍，就是这一差异。

**PostgreSQL —— 堆无序，但索引有序**

PostgreSQL 向堆表追加行时不关心物理顺序，表本身的页分裂问题比 InnoDB 小得多。但主键约束建立的一棵唯一 B-Tree 索引，叶子节点收进随机键，同样会出现页分裂和缓存未命中。此外：

- 随机位置的索引页被更新时，**WAL 量**增加；检查点之后某页的第一次修改还要记录整页的 **full page writes**，WAL 更大。
- 频繁随机更新与页分裂导致索引膨胀，需要 `REINDEX` 或 `VACUUM` 回收空间。
- `uuid` 键是 16 字节，是 `bigint` 8 字节的两倍，所有 B-Tree 索引项都随之变大，范围扫描和页分裂的比较、排序成本也更高。

反过来讲，如果主键只做单行查找（`WHERE id = ?`），写入量也不大，UUID v4 完全够用。麻烦在于时间范围查询、最新优先排序、大批量写入和索引大小控制。本文其余部分就是解决这些问题的方法。

### 1.3 分布式 ID 真正需要什么

比较候选方案之前，先把需求理清。

| 需求 | 含义 | 破坏后果 |
|---|---|---|
| 全局唯一 | 多节点、多地域无需协调也不冲突 | 主键冲突、数据丢失 |
| 时间有序（k-sorted） | 生成顺序与存储顺序基本一致 | 索引碎片化、最新排序昂贵 |
| 体积小 | 8–16 字节，复制进索引也不沉重 | 表和索引膨胀 |
| 不可猜测 | 外部看到也难猜下一个值和规模 | 枚举、IDOR 尝试 |
| 可运维 | 时钟异常时安全失败，不重复不逆序 | 数据一致性受损 |

最后一行最常被遗忘。UUID v7 和 Snowflake 都**依赖时钟**，所以必须设计时钟后退或同一毫秒集中发号时的行为。而且没有一种 ID 能同时满足所有条件，生产系统常把**内部主键与外部公开 ID 分开**：连接和外键用 8 字节 `BIGINT`（或 TSID），API 响应和 URL 用不可猜测的公开 ID（`public_id uuid`）。这样就能分别优化内部的排序性和体积与外部的不可暴露性。

### 1.4 候选方案对比

| 候选 | 体积 | 时间有序 | 唯一性来源 | 主要陷阱 |
|---|---|---|---|---|
| `BIGINT` IDENTITY / BIGSERIAL | 8 字节 | 是 | 数据库序列（集中） | 单库瓶颈、分片或多库冲突、序号暴露 |
| UUID v4 | 16 字节 | 否 | 122 位随机数 | B-Tree 碎片化、索引膨胀、无法按时间排序 |
| UUID v7 | 16 字节 | 是（ms） | 随机数 + 可选计数器 | 时间暴露；同一 ms 顺序取决于实现 |
| ULID | 16 字节（26 字符） | 是（ms） | 80 位随机数 | 非 RFC 标准，数据库原生类型和函数弱 |
| TSID | 8 字节（13 字符） | 是（ms） | 节点 ID + 计数器 | 2020 纪元；节点 ID 分配与运维 |
| Snowflake | 8 字节 | 是（ms） | worker ID + 序列号 | 时钟回拨、worker ID 分配和自动伸缩陷阱 |
| 数据库 Hi/Lo、序列缓存 | 8 字节 | 是 | 数据库块或集中协调 | 依赖数据库、参与者管理、序号暴露 |

表格只给出大致特征，真正的选择取决于数据库类型、发号量和是否对外暴露。第 6 节用流程图总结。索引设计的一般讨论见 [PostgreSQL 索引设计实战](/zh/posts/postgresql-index-design/)，把排序键用于游标的方法见 [游标分页设计实战](/zh/posts/cursor-pagination-design/)。

## 2. RFC 9562 UUID v7 的位结构与单调递增设计

### 2.1 RFC 9562 —— 2024 年的 UUID 重整

RFC 9562（2024 年 5 月，Standards Track）取代 RFC 4122，新增定义 UUID v6、v7、v8。v1 和 v6 使用格里高利历 100 纳秒时间戳，处理不便；v4 无法按时间排序。v7 把 **Unix 纪元毫秒时间戳 48 位放在最前面**，其余填随机数和可选计数器，使字节序比较就是时间顺序。

Java 需要留意：JDK 的 `java.util.UUID` 不提供版本 7 生成器，只有 `randomUUID()`（v4）、`nameUUIDFromBytes()`（v3）和 `fromString()`。需要 v7 就得用库或数据库函数（第 5 节）。

### 2.2 位结构

RFC 9562 §5.7 定义的 UUIDv7 字段布局如下。

```mermaid
flowchart TD
  A["unix_ts_ms 48 位<br/>Unix 纪元毫秒时间戳"] --> B["ver 4 位<br/>0111 = 7"]
  B --> C["rand_a 12 位<br/>随机数、亚毫秒或计数器"]
  C --> D["var 2 位<br/>10 = RFC 9562 变体"]
  D --> E["rand_b 62 位<br/>随机数或单调计数器"]
  E --> F["合计 128 位<br/>48 位 ms 可表示到约<br/>10889 年"]
```

在去掉连字符的文本形式中，第 13 个十六进制字符是版本（`7`），第 17 个是变体（`8`、`9`、`a`、`b`）。以 PostgreSQL 文档的示例 `019535d9-3df7-79fb-b466-fa907fa17f9e` 为例：

- 前 12 位 `019535d93df7`（十六进制）= `1740365184503` ms → **2025-02-24 02:46:24.503 UTC**
- 第 13 位 `7` = 版本 7
- 第 17 位 `b` = 变体 `10xx`

48 位毫秒可表示 `2^48` ms ≈ 8,919 年，从 1970 年到约 10889 年。但这只是**时间戳**，毫秒精度并不保证同一毫秒内生成的 UUID 有顺序；一毫秒内超过 1,000 个时，前 48 位完全相同。

### 2.3 同一毫秒内保持单调 —— RFC 9562 §6.2 的三种方法

RFC 9562 说明，版本和变体之外的 74 位可以用三种方法填充，使同一毫秒内的值也递增，可按需选择或组合。

```mermaid
flowchart TD
  A["UUID v7 生成请求"] --> B{"与上一个 UUID 同一毫秒？"}
  B -->|"否"| C["用新时间戳和新种子初始化"]
  B -->|"是"| D["保证同一 ms 内单调递增"]
  D --> E["Method 1：rand_a 12 位<br/>固定计数器<br/>最高位 0 作回绕保护"]
  D --> F["Method 2：rand_b 62 位<br/>随机种子计数器<br/>按随机整数递增"]
  D --> G["Method 3：rand_a 12 位<br/>存放 1/4096 ms 时间分数"]
  E --> H{"计数器回绕"}
  F --> H
  H -->|"是"| I["等到下一 ms，或<br/>推进时间戳后重新初始化"]
```

**Method 1 —— 固定位长专用计数器（Fixed Bit-Length Dedicated Counter）**

把 `rand_a` 的 12 位（必要时扩展到 `rand_b` 左侧）当计数器。时间戳不变时计数器加 1，进入新的毫秒时用随机数重新播种。通常**把最高位置 0 作回绕保护**，实际得到 11 位计数器，同一毫秒可保证 2,048 个值的顺序；不够时再从 `rand_b` 左端借位。RFC 建议计数器长度一般在 12 到 42 位之间。计数器溢出时，RFC 要求**冻结计数器等待下一个时间戳**，或把时间戳推进至少 1ms 后重新初始化；绝不能明知会重复还让它回绕。

**Method 2 —— 单调随机（Monotonic Random）**

把 `rand_b` 全部 62 位视为“随机播种的计数器”。每个新毫秒用 62 位随机数重新播种，同一毫秒重复时**加上一个大于零的整数**。加 1 容易被猜，重视不可预测性的系统应使用随机增量（如 1 到 2^32）。回绕保护同理：留出最左位，或让最大增量小于随机区域。

**Method 3 —— 提高时钟精度（Increased Clock Precision）**

把毫秒**以下**的时间作为分数放进 `rand_a` 的 12 位：取当前时间戳的毫秒小数部分（0 到 1）乘以 4096 并向下取整。RFC 示例中 `.4567` ms 得到 `0.4567 × 4096 = 1870` → `0x74E` 写入 `rand_a`。在有纳秒或微秒时钟的平台上，无需单独计数器，同一毫秒内的值也按时间递增。该方法可与 Method 1、2 组合，此时计数器跟在时间分数之后。

三种方法都要重视**单调错误检查（Monotonic Error Checking）**。RFC 建议检查刚生成的 UUID 是否大于上一个，若不是，就视为时钟回拨、计数器回绕或闰秒处理问题并抛错，至少也要修正使下一个值更大。省掉这项检查，时钟一旦后退，排序就会从那一刻起悄悄坏掉。

| 方法 | 使用位 | 优点 | 局限 |
|---|---|---|---|
| Method 1 | `rand_a` 12 位（+ `rand_b` 左端） | 实现简单，保证同一 ms 顺序 | 计数器长度和回绕设计、每 ms 上限 |
| Method 2 | `rand_b` 62 位 | 计数器长、上限高 | 需要校验随机增量和重新播种 |
| Method 3 | `rand_a` 12 位 | 直接利用时钟精度，无需计数器 | 依赖时钟分辨率，每秒约 409.6 万个上限 |

### 2.4 安全与隐私 —— 如何看待时间暴露

UUID v7 的前 48 位带着生成时间。这是功能，也是风险。拿到 ID 的人可以通过 `uuid_extract_timestamp()` 或简单解析得知**生成时间精确到毫秒**；同一 ms 有多个值时，还能从随机部分的分布推测发号量。

- **时间戳本身敏感时**（注册时间、支付时间、不想暴露的内部事件时间），不要把 UUID v7 直接对外。公开 ID 用单独的随机值（`public_id`）或混入时间后的值，内部主键再用 v7 或 TSID。
- 不要把 UUID v7 当**秘密令牌**。会话令牌、密码重置链接这类以不可预测性为安全前提的值，需要 128 位以上的 CSPRNG 随机数；v7 前 48 位是固定的时间，实际熵会减少。
- **计数器每次加 1** 会让连续 ID 的随机部分几乎一样，暴露序号和发号量。对外可见的 ID 更适合 Method 2 的随机增量或直接使用 `rand_b` 的 62 位随机数。
- 反过来说，如果生成时间本来就公开（如文章发布时间），时间暴露就不是负担。

### 2.5 Java 中的 UUID v7 —— 选择库

JDK 没有，就用库。常见的 `com.github.f4b6a3:uuid-creator` 遵循 RFC 9562，分别提供三种方法（API 和版本见 5.3 节）。Hibernate 7 的 `@UuidGenerator(style = VERSION_7)` 也内置了基于 Method 3 的生成器（5.2 节）。无论用哪个，都要分清**进程内单调**与**多实例之间唯一**。UUID v7 的随机部分很宽，跨节点唯一性是安全的；但来自多个实例的 ID 合在一起时，精确的时间顺序只在各实例内部有保证。

## 3. Snowflake 与 TSID —— 64 位整数 ID 的设计与运维陷阱

### 3.1 Snowflake 的传统布局

Twitter 公开的 Snowflake 把 64 位有符号整数分成：

| 字段 | 位 | 含义 |
|---|---|---|
| 符号 | 1 | 恒为 0（避免负数） |
| 时间戳 | 41 | 自定义纪元起的毫秒。Twitter 纪元为 `1288834974657`（2010-11-04 01:42:54.657 UTC） |
| 机器 ID | 10 | 数据中心 5 位 + worker 5 位，最多 1,024 个节点 |
| 序列号 | 12 | 同一毫秒每节点最多 4,096 个 |

41 位毫秒是 `2^41` ms ≈ **69.7 年**。单节点理论上限为每毫秒 4,096 个，即每秒约 409.6 万个。64 位有符号整数直接放进 `BIGINT`，占 8 字节，对索引负担小。纪元决定使用寿命，要比服务预期寿命留足余量。

Snowflake 真正的难点不在位分配，而在**时钟和 worker ID**。

### 3.2 时钟回拨（Clock Skew / Rollback）

Snowflake 系生成器依赖“当前时间大于或等于上一个时间”的假设。但系统时钟可能后退：NTP 判断偏差过大而一次**步进（step）**调整时间、VM 在线迁移或休眠唤醒、闰秒处理等。时钟后退 5ms，这 5ms 区间的时间戳已经用过，按常规逻辑就会再次生成相同的（时间戳、worker、序列号）组合，造成**重复 ID**。

```mermaid
sequenceDiagram
  participant G as ID 生成器
  participant C as 系统时钟 chrony
  participant M as 监控与告警
  G->>C: 读取当前时间
  C-->>G: now 小于 lastTimestamp（检测到回拨）
  alt 回拨幅度较小（如 10ms 以内）
    G->>G: 等到下一毫秒后重试
    G-->>G: 保持单调递增
  else 回拨幅度较大
    G->>M: ClockMovedBackwards 异常并告警
    G-->>G: 拒绝发号（防止重复和逆序）
  end
  Note over G,C: 不要把时间戳预支到未来或固定为当前时间
```

实际应对有三条原则。

1. **小幅回拨就等待。** 例如 10ms 以内的回拨，常见做法是睡到上一个时间戳时刻再重试。论文 *Stateless Snowflake*（arXiv:2512.11643，2025-12-12）也是 10ms 以内等待、更大则快速抛出 `ClockMovedBackwardsException`。无限等待会堆积请求，所以设上限，超过就失败并告警更安全。
2. **不要把时间戳预支到未来，也不要钳制到过去。** 用“每用一次就 +1ms”把时钟向前推，重启后或与其他节点混用时差距越拉越大，发号会被卡住直到真实时钟追上。钳制到当前时间则会让旧时间戳重现而重复。RFC 9562 允许计数器回绕时“把时间戳略微推进再重新初始化”，思路相同，但幅度应控制在 1ms 量级。
3. **用 `chrony` 平滑（slew）同步时钟。** 不要让它平时大步进：`makestep` 只在启动后允许，日常靠 `maxslewrate` 逐步调整。还要检查在线迁移后的时间跳变和闰秒 smearing。把回拨次数和 offset 暴露为指标并告警。

### 3.3 worker ID 分配的运维陷阱

Snowflake/TSID 的节点（worker）ID 一旦重叠，两个节点可能在同一毫秒用同一序列号而**冲突**。在容器时代，这项分配出乎意料地棘手。

- **Kubernetes Deployment 与自动伸缩**：事先不知道会起多少 Pod，新 Pod 的名字也是随机的。用 `random(0, 1023)` 选 worker ID，Pod 越多，生日问题下的碰撞概率越高。例如 100 个节点时，存在一对碰撞的概率已接近 99%。即使碰撞了只要不同毫秒就没事，也不是安全设计。
- **StatefulSet ordinal 的局限**：把 `pod-0`、`pod-1` 的序号当 worker ID 比 Deployment 好一些，但扩容上限受 ordinal 范围限制，也和期望任意 ordinal 的自动伸缩器不匹配；还要确认滚动更新和重启时 ordinal 不会重叠。
- **租约（lease）—— DB、Redis、etcd**：节点启动时取一个 `worker_id` 并续期**带 TTL 的租约**，只把租约已过期的 ID 分给新节点，并在租约上附带**单调递增的 fencing 令牌**，使“旧持有者即使还活着，也只有在当前持有者的写入有效”。数据库里用 `INSERT ... ON CONFLICT` 或条件 `UPDATE ... WHERE expires_at < now()` 原子地获取，并用心跳延长；Redis 用 TTL 键加 Lua CAS；etcd 用 lease。这一方式的陷阱是 **GC 停顿或网络分区导致无法续期、ID 被回收**。旧节点暂停后恢复，用同一个 worker ID 发号就会重叠。因此丢失租约必须立即停止发号（fail-closed），新持有者要凭 fencing 确认从上一个持有者用过的序列号和时间戳之后开始。
- **网络派生（Stateless Snowflake）**：论文（arXiv:2512.11643）用 Pod 已唯一分配的**私有 IPv4 后 16 位**作 worker ID，省掉租约服务。位布局为 1-41-16-6：worker 16 位、序列号 6 位（每 ms 64 个）。它主张同一子网内 IP 唯一、同一时间不把同一 IP 分给两个 Pod 时碰撞概率为 0。但前提是：(1) 子网不小于 /16；(2) 每 ms 仅 64 个，上限低；(3) 多网卡、IPv6、不同 CNI 或 IP 段切分需与网络团队确认；(4) IP 复用后时钟必须严格超前于上一个使用者。只有在负载简单、Pod IP 稳定时才是可选方案。

归根结底，worker ID 不是“分配时不重叠的问题”，而是“即使重叠也不能发出重复 ID 的问题”。序列号只在节点内递增，跨节点顺序靠时间戳承担。

### 3.4 TSID —— Time-Sorted Unique Identifier

TSID 融合 Twitter Snowflake 与 ULID 的思路，是 2010 年代后期提出的 64 位 ID 格式，默认布局为：

| 字段 | 位 | 含义 |
|---|---|---|
| 时间戳 | 42 | **2020-01-01 00:00:00 UTC** 起的毫秒 |
| 节点 | 10 | 默认；可在 0 到 20 位之间调整 |
| 计数器 | 12 | 默认；节点位增加则减少（节点 + 计数器 = 22 位） |

- 42 位毫秒按无符号约 **139 年**，放进有符号 64 位 `BIGINT`（最高位作符号）约 **69 年**。以 2020 为纪元，有符号 `BIGINT` 可用到 2089 年。
- 默认节点 10 位（1,024 个）、计数器 12 位（每 ms 4,096 个），节点位在 0 到 20 之间调整会相应增减计数器位。计数器每毫秒用新的随机数重新播种。
- 节点可用库的环境变量（`TSID_NODE`、`TSID_NODE_COUNT` 等）或系统属性指定，不指定就**随机**选择。与 Snowflake 一样，节点 ID 唯一是运行前提。
- 字符串形式是 **Crockford Base32 的 13 个字符**：URL 安全、不区分大小写、没有连字符，比 UUID（36 字符）和 ULID（26 字符）都短，例如 `01226N0640J7Q`。在 JavaScript 这类无法精确处理超过 2^53 整数的环境里就用这个字符串。
- `f4b6a3/tsid-creator` 处于维护模式（只维护不加新功能），Vlad Mihalcea 的 `io.hypersistence:hypersistence-tsid` 是为集成 Hibernate 而分叉的库（2.1.4，2025-02-13）。使用时要明确选的是哪一个并锁定版本。

### 3.5 ULID 与 UUID v7、TSID 的对比

ULID 是 128 位（48 位 ms + 80 位随机数），用 26 个 Crockford Base32 字符表示。没有版本和变体位，同一毫秒内通常由实现保证随机部分递增。布局与 UUID v7 相近，但有区别。

| 项目 | ULID | UUID v7 | TSID |
|---|---|---|---|
| 体积 | 128 位（16B） | 128 位（16B） | 64 位（8B） |
| 字符串 | Crockford Base32，26 字符 | 36 字符（带连字符）/ 32 字符（去掉） | Crockford Base32，13 字符 |
| 时间戳 | 48 位 ms | 48 位 ms | 42 位 ms（2020 纪元） |
| 其余 | 80 位随机数 | `rand_a` 12 + `rand_b` 62 | 节点 + 计数器 22 位 |
| 标准 | 社区规范 | **RFC 9562 标准** | 社区库（事实标准） |
| 数据库支持 | 几乎没有原生类型和函数 | PostgreSQL 18+ 的 `uuid`、`uuidv7()` | 存为 `BIGINT` |
| 节点概念 | 无（无跨节点单调性） | 无（同一 ms 顺序因实现而异） | 有（需要节点 ID） |
| 适合场景 | 128 位随机字符串 ID | 使用标准 UUID 类型的数据库和 API | 8 字节主键、排序、Hibernate |

ULID 的 80 位随机数全是随机的，也没有节点 ID，所以同一毫秒内多台服务器生成的值的顺序没有保证。UUID v7 是标准且有 PostgreSQL 原生支持，TSID 则只有 8 字节、对索引最轻。三者的共同点是：**时间顺序只保证在节点内部**。

## 4. PostgreSQL 18·19 的 `uuidv7()` 与 MySQL 存储策略

### 4.1 PostgreSQL 18 的原生 `uuidv7()`

PostgreSQL 18（2025-09-25）新增了 `uuidv7()` 和 `uuidv4()`。

| 函数 | 说明 |
|---|---|
| `uuidv7()` | 生成 RFC 9562 UUID v7 |
| `uuidv7(shift interval)` | 把当前时间移动 `shift` 后生成 v7 时间戳（用于回填）。无穷大或越界移动从 18.6 起报错 |
| `uuidv4()` | `gen_random_uuid()` 的别名 |
| `uuid_extract_timestamp(uuid)` | 提取 v1、v7 的时间戳。对 v7 的支持从 18 开始（函数本身在 17 为 v1 出现） |
| `uuid_extract_version(uuid)` | 提取 RFC 9562 变体的版本号（17 起） |

实现采用 **RFC 9562 Method 3**：在 `rand_a` 的 12 位存放 1/4096ms 分辨率的亚毫秒分数，并在同一后端（会话）内由 `get_real_time_ns_ascending()` 保证返回的时间戳至少比上一次大一个步长（`SUBMS_MINIMAL_STEP_NS`），因此**同一后端内即使时钟后退或高频发号也保持单调递增**。理论上限约每秒 409.6 万个。

平台有差异：macOS 和 MSVC 构建的实时时钟是微秒分辨率，亚毫秒信息只有 10 位（1/1024ms）。PostgreSQL 仍使用 12 位字段，但**把最低 2 位与 CSPRNG 随机数混合**（`uuid->data[7] ^= uuid->data[8] >> 6`），在保持单调的同时补充随机性。

```sql
-- PostgreSQL 18+
CREATE TABLE orders (
    id          uuid PRIMARY KEY DEFAULT uuidv7(),
    customer_id uuid NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);

SELECT uuid_extract_version(id)   AS version,      -- 7
       uuid_extract_timestamp(id) AS generated_at
FROM orders
ORDER BY id DESC
LIMIT 10;
```

**两点注意。** 第一，单调性只在**同一后端进程内**有保证。把多个连接或多个实例（PgBouncer 事务池、读写分离、副本）生成的 UUID 合在一起，同一毫秒内的顺序可能交错。需要全局顺序时，要在应用层强制序列，或同时按 `created_at` 排序（见 [数据库读写分离与 PgBouncer 设计](/zh/posts/database-read-write-split-pgbouncer-design/)）。第二，`uuidv7(interval)` 适合回填，但 **interval 的 day 单位计算会跟随会话时区**，混用不同 shift 可能破坏排序。18.6 之前的次版本会把越界 shift 静默回绕成错误 UUID，所以回填前要确认次版本，并固定 `SET TimeZone = 'UTC'`。

### 4.2 PostgreSQL 19 的变化

PostgreSQL 19（2026-11-19）的 UUID 函数本身与 18 相同，改进的是**存储与传输格式**。

- 新增了 `uuid` 与 `bytea` 之间的转换，之前需要绕道 `uuid::text`。
- `encode()`、`decode()` 支持 **`base32hex`** 和 `base64url`。把 UUID v7 的 16 字节编码为 `base32hex` 得到 26 个字符（含 `=` 填充共 32 个，可用 `rtrim` 去掉），并且在 **`C` 排序规则下保持排序顺序**，比 36 字符的 UUID 字符串更短，适合日志和外部键。

```sql
-- PostgreSQL 19+
SELECT encode(uuidv7()::bytea, 'base32hex');                      -- 26 字符加 '=' 填充
SELECT rtrim(encode(uuidv7()::bytea, 'base32hex'), '=');           -- 去掉填充
SELECT decode(rtrim(encode(uuidv7()::bytea, 'base32hex'), '='), 'base32hex');
```

注意这是**文本而不是 UUID 类型**，比较依赖排序规则。要按顺序比较就固定 `COLLATE "C"`，存储仍用 `uuid` 列。

### 4.3 索引、分区与查询模式

UUID v7 主键的优势是**插入只发生在最右端**。`ORDER BY id` 就是生成时间顺序，也能作游标分页的排序键。但时间范围查询有陷阱。

- **同时保留 `created_at`，把时间条件下在它上面。** `uuid_extract_timestamp(id)` 是函数，很难走索引（可以建表达式索引，但 `created_at` 列更简单）。
- **用 UUID 做边界时要意识到那是毫秒边界。** `WHERE id >= uuidv7(INTERVAL '-1 day')` 用的是一天前同一毫秒的随机 UUID 作边界，**该 1ms 内的值可能有一部分被包含或漏掉**。作为粗过滤可以，精确边界交给 `created_at`。
- **分区用 `created_at` 的 RANGE 最稳妥。** UUID v7 做哈希分区会放弃时间有序的好处；按 `id` 做 RANGE 则要用 `uuidv7(...)` 取新分区边界，人难读且回填时边界会漂移。按 `created_at` 建月分区或日分区，旧分区 `DROP` 就能简化保留策略（见 [PostgreSQL 分区与保留设计](/zh/posts/postgresql-partitioning-retention-design/)）。

```sql
CREATE TABLE events (
    id         uuid        NOT NULL DEFAULT uuidv7(),
    created_at timestamptz NOT NULL DEFAULT now(),
    payload    jsonb       NOT NULL,
    PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);

-- 通过整块摘除旧分区来做保留
-- ALTER TABLE events DETACH PARTITION events_2026_11;
-- DROP TABLE events_2026_11;
```

主键用 `(id, created_at)` 复合键是因为 PostgreSQL 要求分区键必须包含在主键中。这样单独对 `id` 的唯一约束无法保证跨分区全局唯一：`id` 只在分区内唯一，全局唯一性依靠 UUID v7 的随机性。如果确实需要主键级别的严格全局唯一，就要约定用 `(id, created_at)` 组合来查询和引用。

### 4.4 MySQL 8.4 —— `BINARY(16)` 与 `UUID_TO_BIN`

MySQL 8.4 没有 UUID v7 生成函数（内置 `UUID()` 返回 v1；MariaDB 11.7 新增了 `UUID_v7()`）。因此 v7 要在**应用层生成**。

```sql
CREATE TABLE orders (
    id          BINARY(16) NOT NULL PRIMARY KEY,
    created_at  DATETIME(3) NOT NULL,
    total_cents BIGINT NOT NULL
) ENGINE = InnoDB;

-- 应用生成的 UUID v7：不交换（0），16 字节原样存入
INSERT INTO orders (id, created_at, total_cents)
VALUES (UUID_TO_BIN('019535d9-3df7-79fb-b466-fa907fa17f9e', 0), NOW(3), 4200);

SELECT BIN_TO_UUID(id, 0) AS id, created_at
FROM orders
WHERE id >= UUID_TO_BIN('019535d9-3df7-79fb-b466-fa907fa17f9e', 0)
ORDER BY id DESC
LIMIT 10;
```

- **用 `BINARY(16)`。** `CHAR(36)` 在 utf8mb4 下最多占 144 字节，按字符串排序规则比较更慢，还会复制进每个二级索引。
- **v7 用 `UUID_TO_BIN(uuid, 0)`。** 第二个参数 `1`（swap）是给 **v1** 用的，交换 `time_low` 和 `time_high` 把时间挪到前面。对 v7 用 `1` 会把 `019535d9-3df7-...` 变成 `79fb019535d9...`，**破坏时间顺序**。读取时也要用同一个标志。
- `BINARY(16)` 的字节序与 UUID 字节序一致，所以 v7 天然有序。MySQL 的 `BINARY` 比较按字节进行，不受排序规则影响。
- 在 InnoDB 聚簇索引中主键为 v7 时，插入只在最右端，v4 的页分裂和写放大问题消失。主键与二级索引和锁的关系见 [MySQL InnoDB 锁与死锁实战](/zh/posts/mysql-innodb-locks-and-deadlocks/)。
- 基于时间的查询和分区以 `created_at DATETIME(3)` 为准更直观，也利于索引。

## 5. Java、Spring Boot、Hibernate 7 实战

### 5.1 基准版本

2026 年 12 月核对到的版本如下。

| 组件 | 版本 | 说明 |
|---|---|---|
| Spring Boot | 4.2.1（2026-12-18） | 默认 Jackson 3 |
| Hibernate ORM | 7.4.18.Final（2026-12-07） | 由 Boot 4.2.1 管理；8.0.0.CR3（2026-12-11）在开发中 |
| uuid-creator | 6.1.1（2025-04-13） | `com.github.f4b6a3:uuid-creator` |
| hypersistence-tsid | 2.1.4（2025-02-13） | `io.hypersistence:hypersistence-tsid` |
| hypersistence-utils | 3.16.1（2026-12-14） | Hibernate 7.4、7.3 用 `hypersistence-utils-hibernate-73` |
| PostgreSQL JDBC | 42.7.15 | 由 Boot 4.2.1 管理 |

### 5.2 Hibernate 的 `@UuidGenerator(style = VERSION_7)` —— 7.0 起，仍是 `@Incubating`

Hibernate 7.0 在 `UuidGenerator.Style` 中加入了 `VERSION_6` 和 `VERSION_7`（6.5、6.6 没有）。用法只需一行。

```java
import jakarta.persistence.*;
import org.hibernate.annotations.UuidGenerator;

@Entity
@Table(name = "orders")
public class Order {

    @Id
    @UuidGenerator(style = UuidGenerator.Style.VERSION_7) // @Incubating (Hibernate 7.0+)
    private UUID id;

    @Column(nullable = false)
    private UUID customerId;

    @Column(nullable = false)
    private Instant createdAt;
}
```

实现类 `UuidVersion7Strategy` 组合了 **Method 3**（`rand_a` 12 位存放 1/4096ms 亚毫秒）和 **62 位伪随机序列**。同一毫秒内，如果随机序列大于上一次就直接使用；小于或等于时把**时间戳推进 245 纳秒**（足以跨过 1/4096ms 的最小纳秒步长）。因此同一策略实例内保持单调递增。但该类的 Javadoc 标有 `@Incubating`，上述行为以 7.4 源码为准，**每次升级都要重跑测试**。如果需要 RFC Method 1、2 那样的显式计数器，或想在数据库（PostgreSQL 18+）里生成，要另行比较。

另外，`@UuidGenerator` 的默认（`AUTO`→`RANDOM`）和 `@GeneratedValue(strategy = GenerationType.UUID)` 都是 v4；`@UuidGenerator(style = TIME)` 是 v1 系（基于 IP 的节点），与 v7 不同。

### 5.3 uuid-creator 6.1.1

完整实现 RFC 9562 的库，分别提供 v7 的三种变体。

```java
import com.github.f4b6a3.uuid.UuidCreator;

UUID a = UuidCreator.getTimeOrderedEpoch();       // Method 1: 48b 时间 + 26b 计数器(+1) + 48b 随机
UUID b = UuidCreator.getTimeOrderedEpochPlus1();  // Method 2: 74b 单调随机，每次 +1
UUID c = UuidCreator.getTimeOrderedEpochPlusN();  // Method 2: 74b 单调随机，1~2^32 随机增量
UUID d = UuidCreator.getTimeOrderedEpochFast();   // ThreadLocalRandom（日志等非安全用途）
UUID e = UuidCreator.getTimeOrderedEpoch(Instant.parse("2026-01-01T00:00:00Z")); // 指定时刻
```

- 默认的 `getTimeOrderedEpoch()` 采用 **Method 1**：时间戳相同则计数器加 1，进入新毫秒随机重新播种。对外暴露且需要不可预测性时，`PlusN`（随机增量）更难猜。
- `getTimeOrderedEpochFast()` 使用 `ThreadLocalRandom`，不是密码学安全的，文档也建议只用于日志等。
- 该库自 2025 年 4 月以后没有新版本，README 也写明不受任何组织支持或维护。应锁定版本，并用内部封装留出替换点。
- PostgreSQL 18+ 已有数据库的 `uuidv7()`，是否满足“同一后端单调递增”的要求，请参考 4.1 节决定。

### 5.4 TSID —— `hypersistence-tsid` 与 Hibernate 集成

需要 64 位 `BIGINT` 主键时，TSID 是好选择。库分两层：

- `io.hypersistence:hypersistence-tsid:2.1.4` —— TSID 生成核心（`TSID.Factory`、`TSID`）。
- `io.hypersistence:hypersistence-utils-hibernate-73:3.16.1` —— Hibernate 7.4、7.3 用的 `@Tsid` 注解和 `TsidGenerator`（Hibernate 8 用 `hypersistence-utils-hibernate-80`）。

```java
import io.hypersistence.utils.hibernate.id.Tsid;
import jakarta.persistence.*;

@Entity
@Table(name = "orders")
public class Order {

    @Id
    @Tsid
    private Long id;          // 支持 Long、String、TSID 类型

    @Column(nullable = false)
    private String status;
}
```

要显式指定节点，可以写一个 `Supplier<TSID.Factory>` 通过 `@Tsid(CustomTsidSupplier.class)` 传入，或直接注册生成器。

```java
import io.hypersistence.tsid.TSID;

// 节点 ID 从环境变量或系统属性注入；没有就明确失败，不要静默用默认值
int node = Integer.parseInt(System.getenv().getOrDefault("TSID_NODE", "0"));
TSID.Factory factory = TSID.Factory.builder()
        .withNode(node)
        .build();

long id    = factory.generate().toLong();     // BIGINT 主键
String ext = factory.generate().toString();   // Crockford Base32 13 字符（例 0J3T8RZ2K9Q5A）
```

- 默认节点 10 位、计数器 12 位（每 ms 4,096 个）。节点超过 1,024 个，或想用 Pod IP 作 worker 时，用 `withNodeBits(...)` 调整位分配，并计算计数器相应减少的代价。
- 不指定节点时库会**随机**选择。生产环境必须注入 `TSID_NODE`，并配合 3.3 节的租约方式保证每个 Pod 唯一。
- `TsidGenerator` 在 persist 时填 `id`，应用不预先生成。这样 `save()` 会走 `persist()` 路径（见 5.6 节）。

### 5.5 64 位 ID 的 JSON 序列化 —— JavaScript 的 `Number.MAX_SAFE_INTEGER`

Snowflake 和 TSID 用满 64 位整数。2026 年的 TSID 已达约 `9.2 × 10^17`，远超 JavaScript `Number` 能精确表示的最大整数 **`Number.MAX_SAFE_INTEGER = 2^53 − 1 = 9,007,199,254,740,991`**。JSON 把整数直接当数字发送，`JSON.parse()` 会悄悄四舍五入。

```javascript
JSON.parse('{"id":923001893683204096}').id
// 923001893683204100  ← 末尾数字已经变了
```

用同一个 ID 查询却得到不同的值，会造成缓存或键冲突，以及难以复现的 404。**响应中的 64 位 ID 应序列化为字符串。**

```java
import com.fasterxml.jackson.annotation.JsonFormat;

public record OrderResponse(
        @JsonFormat(shape = JsonFormat.Shape.STRING) Long id,  // "923001893683204096"
        String status
) {}
```

- `@JsonFormat` 在 Jackson 2 和 3 中包名相同（`com.fasterxml.jackson.annotation`）。Spring Boot 4 默认是 Jackson 3，`ToStringSerializer` 位于 `tools.jackson.databind.ser.std.ToStringSerializer`。
- 要**全局**防止遗漏，可在 Boot 4 的 `JsonMapperBuilderCustomizer` 中为 `Long`/`long` 注册字符串序列化器。但这会改变现有客户端契约，应从公开 ID 字段开始，或分 API 版本发布。
- OpenAPI 文档里也要标注 `type: string`，否则客户端生成器会生成 `number`。
- 更简单的做法是**从一开始就用字符串 ID**：字段类型直接是 TSID 的 13 字符 Crockford Base32 或 UUID v7 字符串，这个问题根本不会出现。

### 5.6 JPA `Persistable<ID>` 陷阱 —— 应用预先填 ID 会让 `merge()` 多一次 SELECT

Spring Data JPA 的 `save()` 会判断参数是否是新实体：是则 `persist()`，否则 `merge()`。默认判断是“id 为 null 即新”。如果 UUID v7 或 TSID 在**构造函数或工厂方法里预先填入**，id 已经有值，只要实体没有 `@Version`，即使是新行也会走 `merge()`，Hibernate 为了确认行是否存在会先执行一次 **`SELECT ... WHERE id = ?`** 再 INSERT。实测基准中，`saveAll()` 100 条发出了 100 次 SELECT（症状与 [JPA N+1 与抓取策略](/zh/posts/jpa-n-plus-one-and-fetch-strategy/) 的延迟加载 SELECT 相似，但原因不同）。

解决办法有三种。

1. **让 Hibernate 生成 ID。** 用 `@UuidGenerator(style = VERSION_7)` 或 `@Tsid`，persist 之前 id 为 null，`save()` 走 `persist()`，SELECT 为 0。
2. **实现 `Persistable<ID>`。** 如果必须预先生成 ID，就让实体自己回答是否为新。

```java
import jakarta.persistence.*;
import org.springframework.data.domain.Persistable;

@Entity
public class Order implements Persistable<UUID> {

    @Id
    private UUID id;               // 构造时填入 UUID v7

    @Transient
    private boolean isNew = true;

    @Override
    public UUID getId() { return id; }

    @Override
    public boolean isNew() { return isNew; }

    @PostLoad
    @PostPersist
    void markNotNew() { this.isNew = false; }
}
```

3. **加一个装箱的 `@Version Long version;` 字段。** 新实体的 `version == null`，Spring Data 会判定为新，代价是多一个乐观锁列。

在构造函数里填 ID（例如 `new Order(UuidCreator.getTimeOrderedEpoch(), ...)`）在测试中很方便，但不知道这个代价就会让每次 insert 多一个 SELECT。查看 SQL 日志里 `insert ...` 前面是否跟着 `select ... where id=?`。

### 5.7 验证生成器 —— 单调性与唯一性测试

无论用哪个生成器，都建议用单元测试把下面两点固定下来。

```java
@Test
void tsidIsUniqueAndIncreasing() {
    TSID.Factory factory = TSID.Factory.builder().withNode(7).build();
    long prev = Long.MIN_VALUE;
    Set<Long> seen = new HashSet<>();
    for (int i = 0; i < 100_000; i++) {
        long id = factory.generate().toLong();
        assertTrue(id > prev, "not monotonic: " + id + " <= " + prev);
        assertTrue(seen.add(id), "duplicate: " + id);
        prev = id;
    }
}
```

UUID v7 则要同时看同一毫秒集中生成时的顺序（单调性）和多线程并发时的唯一性。更换生成器时，要用**真实的生成器配置**（节点 ID、时区、Hibernate 版本）重跑，而不只是单元测试。

## 6. 选型决策指南、迁移与检查清单

### 6.1 按负载选择的流程图

```mermaid
flowchart TD
  A["新表的主键与 ID 设计"] --> B{"ID 会出现在外部 URL 或 API 吗"}
  B -->|"是"| C["公开 ID 要不可猜测<br/>内部主键用 BIGINT、TSID、UUID v7 分开"]
  B -->|"否"| D{"是否 PostgreSQL 18+"}
  D -->|"是"| E["默认用 uuidv7()<br/>每秒数百万发号时考虑 TSID 或应用生成"]
  D -->|"否"| F{"需要 64 位整数 ID 吗"}
  F -->|"是"| G["TSID（节点 10 位<br/>计数器 12 位）<br/>大规模 worker、自定义纪元<br/>用 Snowflake + lease"]
  F -->|"否"| H["在应用中生成 UUID v7<br/>Hibernate VERSION_7 或 uuid-creator"]
```

- **如果有些 ID 要对外暴露**，先决定是否把公开 ID 与内部主键分开。这一决定能解决大部分安全、排序和体积问题。
- **PostgreSQL 18+ 的单服务**，用 `uuid DEFAULT uuidv7()` 以最少代码获得标准 UUID 加时间有序性。
- **需要 8 字节主键，或不想把 64 位整数以字符串形式送出去**，TSID 很自然，Hibernate 集成也成熟。
- **每秒数百万发号、多数据中心、自定义纪元**，需要 Snowflake 一类方案，而真正的工作是 worker ID 租约和时钟同步运维。

### 6.2 迁移 —— UUID v4 → v7，BIGSERIAL → TSID/UUID v7

换主键不是“改列类型”，而是**迁移到新的标识体系**。就地修改热表主键会被锁和级联外键破坏零停机。安全顺序遵循 [零停机 Schema 迁移实战](/zh/posts/zero-downtime-schema-migration/) 的 Expand-Contract 模式。

1. **新行先用新 ID。** 保留原有 `BIGSERIAL`，新增可空的 `id_v7 uuid`（或 `tsid bigint`）列，从新行开始填，用双写或触发器同时维护两者。
2. **回填分批做，并写入时间。** PostgreSQL 18.6+ 可用 `uuidv7(created_at - clock_timestamp())` 把行的原始时间刻进 UUID v7。设置 `SET TimeZone = 'UTC'`，限制批次大小，准备可中断续跑的游标，并记录边界（回填期间新行仍在进入）。重编旧 ID 会破坏外部链接，所以**已经对外暴露的 ID 绝不改动**。
3. **先切查询路径，再交换。** 把外键和唯一索引迁到新列，留一个让 API 响应输出新 ID 格式的过渡期。ID 从一开始就以字符串输出，避免外部客户端按数字解析。
4. **接受旧 UUID v4 与新 v7 不在同一时间线上。** v4 没有时间戳，不会与 v7 按同一时间排序。时间范围查询用 `created_at`，`ORDER BY id` 只在新行区间有意义。
5. **BIGSERIAL → TSID** 后值域完全不同（正的大整数）。如果对外暴露过 `BIGINT`，必须改成字符串，并先发布 JavaScript 客户端。

### 6.3 运维检查清单

- **时钟同步**：确认 `chrony`/NTP 平时是平滑调整，`makestep` 只在启动后允许。检查 VM 在线迁移、快照恢复、休眠后的时钟，把各节点 offset 做成指标。
- **时钟回拨处理**：测试小幅回拨会等待、大幅回拨会抛异常并告警；不要随意把时间戳预支到未来。
- **worker 与节点 ID**：租约（TTL + fencing）、重启和自动伸缩时的 ID 复用、节点数上限（TSID 10 位 = 1,024）。怀疑重复 ID 时先看同一 ms、同一节点的组合。
- **计数器上限**：每毫秒发号量是否超过序列号（每节点每 ms 4,096 个）或 UUID v7 计数器上限，超过时是等待还是失败。
- **JSON 序列化**：64 位 ID 在响应中是字符串，OpenAPI 与客户端生成器也一致；日志和链路属性里也不把 ID 当数字。
- **`Persistable` 与 `save()` 的 SELECT**：检查 SQL 日志中 insert 之前是否多出 `select ... where id = ?`。
- **索引大小与膨胀**：UUID v4→v7 迁移后，用 `pg_stat_user_indexes`、`pgstatindex`、InnoDB 页填充率测量索引大小和分裂是否下降。时间范围查询使用 `created_at` 索引。
- **分区与保留**：用 `created_at` RANGE 分区和旧分区 DROP 管理保留期。
- **隐私**：评估 UUID v7、TSID 的时间暴露是否属于敏感数据，敏感就把公开 ID 拆成随机值。不要用 UUID v7 作秘密令牌。
- **事件与 Outbox**：事件 ID 和幂等键遵循同样原则。[Transactional Outbox 模式](/zh/posts/transactional-outbox-pattern/) 与 [Idempotency-Key 设计](/zh/posts/idempotency-key-design/) 讨论了 ID 生成策略与消息重复、顺序的关系。

---

分布式 ID 从“生成不冲突的值”开始，但真正主导运维的是三条轴：**排序性（索引）**、**时钟与 worker（唯一性）**、**暴露（安全）**。有了 PostgreSQL 18+ 的 `uuidv7()` 和 Hibernate 7.4 的 `VERSION_7`，现在可以用标准 UUID 类型获得时间有序性；需要 8 字节时，TSID 是很好的替代。无论选哪一个，同一毫秒、时钟回拨、节点 ID、JSON 数字范围这些陷阱都要同样检查。想动手生成，可以用 [UUID v7 生成器](/zh/online/uuid-v7/) 和 [TSID 生成器](/zh/online/tsid/)；PostgreSQL 19 的其他变化见 [PostgreSQL 19](/zh/posts/postgresql-19/)。
