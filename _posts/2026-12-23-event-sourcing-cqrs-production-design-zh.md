---
layout: post
title: "Event Sourcing 与 CQRS 实战设计：事件存储、序列断层、投影与模式升级"
summary: "以 KurrentDB 26.2、Axon 5.4、Marten 10 为基准，梳理 PostgreSQL 事件存储与乐观并发、序列断层与 High-Water Mark、投影重建、事件升级与 GDPR 应对。"
image: /img/og/event-sourcing-cqrs-production-design-zh.png
image_alt: "Event Sourcing 与 CQRS 实战设计：事件存储、序列断层、投影与模式升级"
category: 开发
lang: zh
ref: event-sourcing-cqrs-production-design
permalink: /zh/posts/event-sourcing-cqrs-production-design/
---

<dl class="facts">
  <div><dt>KurrentDB</dt><dd class="long">26.2.3</dd></div>
  <div><dt>Axon</dt><dd class="long">5.4.3</dd></div>
  <div><dt>并发</dt><dd class="long">UNIQUE</dd></div>
  <div><dt>检查点</dt><dd class="long">HWM</dd></div>
</dl>

Event Sourcing 不只保存当前状态，而是**按顺序保存所有改变状态的事实（事件）**。需要时从头应用（fold）事件重建状态，面向查询的视图由名为投影（Projection）的独立读模型维护。把写模型和读模型分开，这就是 CQRS。最大的好处是能从数据本身回答“发生了什么、为什么发生”，代价则是事件存储、投影和模式演进带来的运维工作。

截至 2026 年 12 月，这一领域的工具分为三路。专用事件存储 **KurrentDB**（原 EventStoreDB）最新为 `26.2.3`（2026-10-19），`26.2`（2026-09-30）修改了许可模式，**单节点可免费使用全部付费功能**。Java 阵营的 **Axon Framework** 为 `5.4.3`（2026-12-08），.NET 阵营的 **Marten** 以 PostgreSQL 作为事件存储，已到 `10.6.0`（2026-12-22）。直接在 PostgreSQL 表上自行实现仍然是常见选择，而断层问题这类陷阱也就落到了自己手里。

本文分六个部分，讲清上线之前必须定下来的设计。

1. Event Sourcing 与 CQRS 适合与不适合的场景，以及 2026 年的工具生态
2. PostgreSQL 事件存储模式与乐观并发
3. 序列断层（Gap）问题与 High-Water Mark 检查点
4. 快照、投影与蓝绿重建
5. 事件模式演进（Upcasting）、GDPR 与个人信息
6. 实战导入清单与相关文章

## 1. Event Sourcing 与 CQRS 适合与不适合的场景

### 1.1 事件是状态的源头

在 CRUD 系统中，`orders` 表的一行就是此刻的订单状态。Event Sourcing 不再保存这一行，而是把 `OrderPlaced`、`OrderLineAdded`、`OrderShipped` 这样的事件追加到只增不改的日志里。订单的当前状态是按顺序应用该流事件的结果，不会在别处再存一份“正本”。

写请求的处理方式是：聚合从事件重建当前状态，决定产生哪些新事件，再追加到存储。此时必须同时做乐观并发检查（“只有我读到的版本仍然有效时才写入”），而且已保存的事件既不更新也不删除。如果事实记错了，就追加一条更正事件。

读请求由投影消费事件，再物化成查询需要的形状：列表、聚合、搜索索引。同一个日志可以派生任意多个读模型，新需求来了也能从头重算。写模型只需守住一致性，读模型只需优化查询——这就是 CQRS 分离的价值。

```mermaid
flowchart TB
  C["写请求<br/>Command"] --> A["聚合<br/>状态 = 事件的 fold"]
  A --> V{"期望版本<br/>匹配?"}
  V -->|"是"| ES[("事件存储<br/>append-only")]
  V -->|"否"| R["409 Conflict<br/>重新读取并重试"]
  ES --> P["投影<br/>幂等消费 · 检查点"]
  ES --> S["快照<br/>每 N 个事件保存一次"]
  S --> A
  P --> RM[("读模型<br/>查询用表")]
  Q["读请求<br/>Query"] --> RM
```

### 1.2 与 CRUD、Transactional Outbox、复式记账账本的比较

考虑引入 Event Sourcing 之前，先问现有模式是否已经够用。四种做法的目的有重叠，但“谁是正本”不同。

| 做法 | 保存什么 | 读取 | 适合 | 成本与局限 |
|---|---|---|---|---|
| CRUD | 一份当前状态 | 直接查领域表 | 简单的主数据、强即时一致 | 历史和审计要另建表，变更原因丢失 |
| Transactional Outbox | 当前状态 + 待发布消息 | 领域表 | 从现有系统安全地发布集成事件 | 状态源头仍是表，无法重建过去状态 |
| 复式记账账本 | 借方、贷方分录（append） | 余额视图、账本 | 金额一致性与审计为核心的支付清算 | 专精于金额和账户，用在所有领域都过重 |
| Event Sourcing + CQRS | 所有状态变化事件 | 投影读模型 | 复杂领域、完整历史、再处理、多个读模型 | 模式演进、投影运维、重建成本 |

- **只是想留下历史**，Outbox 或 CDC 就够了。Outbox 的安全发布、轮询与清理见 [Transactional Outbox 模式实战设计](/zh/posts/transactional-outbox-pattern/)，把数据库变更本身变成事件流见 [CDC、Debezium 与 PostgreSQL 逻辑复制实战设计](/zh/posts/cdc-debezium-postgresql-production-design/)。
- **只关心金额一致性**，复式记账账本是更直接的工具。模式、锁顺序与三方对账见 [复式记账账本与支付清算实战设计](/zh/posts/double-entry-ledger-payment-design/)。
- **需要从事件重建状态、按过去时点重算、并派生多个读模型**，Event Sourcing 才合适。

### 1.3 适合与不适合的场景

Event Sourcing 很适合这些条件：

- **审计与可解释性是硬需求**：受监管行业、清算、库存、预订等事后必须能重现“谁、何时、为何”的领域
- **时间旅行与再处理**：确实需要修复有 bug 的投影并把事件从头重放
- **读模型有多个或经常变化**：列表、聚合、搜索、看板都由同一份日志派生
- **要向外系统传递事实**：把命令结果留作事件，供其他服务消费

反过来，在这些情况下成本容易超过收益：

- **简单的 CRUD 主数据**：没有历史要求，一张表就够
- **强即时一致性是本质**：写完必须在同一事务里读的复杂查询（这种需求只应局部保留，其余用投影解决）
- **团队没有运维准备**：没有人手和工具处理断层、投影延迟、重建和模式演进时，CRUD + Outbox 更合适
- **个人信息天然混入事件**且删除请求强烈（见第 5 章）
- **事件量与存储成本大、保留期又短**：只增日志难以删除，必须先设计保留策略

### 1.4 2026 年 12 月的实现选择

| 选择 | 存储 | 最新版本 | 本文关注点 |
|---|---|---|---|
| 自行实现 | PostgreSQL | PG 18、19 | 控制力最大，断层、检查点、升级、重建都要自己设计 |
| KurrentDB | 专用事件存储 | `26.2.3`（2026-10-19），LTS `26.0` | 26.2 起单节点免费包含付费功能，多节点为 Enterprise |
| Axon Framework | JPA、JDBC、PostgreSQL、Axon Server | `5.4.3`（2026-12-08） | 5.4 以遗留模块恢复 Saga 与 Deadline，5.4.3 加入快照转换 |
| Marten | PostgreSQL | `10.6.0`（2026-12-22），`9.64.2` 维护线 | 库自带异步投影与 High-Water Mark 检测 |

**KurrentDB 26.x**：`26.2`（2026-09-30）是短期支持（STS）版本，许可模式更简单。单节点无需许可密钥即可使用连接器、Arrow Flight SQL、OAuth 与 LDAP、基于策略的授权、OpenTelemetry 导出器和自动 scavenge；反之，**多节点部署（集群、只读副本）、归档和静态加密需要 Enterprise 许可**。新加入的 **Kontrol Plane** 是负责选举领导者的可选 Raft 层，默认关闭，原有 Paxos 选举仍是默认。用户自定义索引现在可以覆盖多个字段，Web UI 合并为一套，还加入了丢弃 persistent subscription 停放消息的 truncate API、只关闭传输层安全的 `DisableTls` 选项，以及最多 60 万个 chunk（约 150TB）。升级时要注意：**transient projection 已被移除，改用基于索引的 SQL 查询**。补丁方面，`26.2.2`（2026-10-07）修复了 gRPC 流式调用内存泄漏，并让订阅落后时可通过兼容级别 2 选择接收 `FellBehind` 通知；`26.2.3`（2026-10-19）整理了订阅终止日志。`26.1`（2026-05-04）引入的实验性 **Projections V2** 提供分区并行处理和原子检查点，但检查点与状态格式和 V1 不兼容（见第 4 章）。

**Axon Framework 5.4**：`5.4.0`（2026-10-12）把 5.x 中移除的 Saga 和 Deadline 以 Axoniq 的 `axoniq-legacy` 模块恢复，并加入 Spring Boot 兼容矩阵（5.0.3+ 支持 Boot 3、4；4.13 支持 Boot 2、3、4）。`5.4.2`（2026-11-16）加入 Spring Cloud Connector 的 Spring Boot 4 示例，并修复了从快照继续溯源时 JPA 事件存储引擎 Consistency Marker 位置错误的问题（`#5256`）。`5.4.3`（2026-12-08）使快照存储抛异常时溯源不再失败（`#5363`），并按名称与可接受版本查找快照；同一天，Axoniq Framework 5.4.3 加入了把旧快照迁移到新格式的 **Snapshot Transformation**。

**Marten**：基于 PostgreSQL 的 .NET 事件存储，库自己管理异步投影守护进程和 High-Water Mark 检测。`10.6.0`（2026-12-22）为最新，`9.64.2` 在 9.x 维护线。本文第 3 章把 Marten 在 2026 年 7 月公开的 High-Water Mark 检测加固（V9.16.1，PR #4977）讲成可直接用于 PostgreSQL 自行实现的方案。

## 2. PostgreSQL 事件存储模式与乐观并发

### 2.1 最小模式：streams 与 events

事件存储的核心是两张表。`streams` 保存每个流的当前版本和类型，`events` 保存实际事件。

```sql
CREATE TABLE streams (
  stream_id   uuid PRIMARY KEY,
  stream_type text   NOT NULL,
  version     bigint NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE events (
  global_position bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  stream_id       uuid   NOT NULL REFERENCES streams(stream_id),
  sequence_number bigint NOT NULL,                 -- 流内从 1 开始的编号
  event_type      text   NOT NULL,                 -- 如 'OrderPlaced' 的过去式名称
  schema_version  integer NOT NULL DEFAULT 1,      -- 升级所用版本
  payload         jsonb  NOT NULL,
  metadata        jsonb  NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key text,                            -- 可选：重复命令防护
  txid            xid8   NOT NULL DEFAULT pg_current_xact_id(),
  recorded_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT events_stream_seq_unique UNIQUE (stream_id, sequence_number)
);

CREATE UNIQUE INDEX events_idempotency_unique
  ON events (stream_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX events_type_position_idx ON events (event_type, global_position);
```

设计要点：

- **`(stream_id, sequence_number)` 上的 UNIQUE 约束**是数据库强制乐观并发的最后防线：同一流中同一个编号不可能写入两次。
- **`global_position` 只是便利的全局顺序**。无论是 `IDENTITY` 还是 `BIGSERIAL`，编号都来自序列，在事务提交前就分配好了，可能与提交顺序交错。第 3 章的断层问题就出在这里。
- **`payload` 用 JSONB**，但把 `event_type` 和 `schema_version` 提为列，因为索引和升级链都依赖这两个值。
- **`txid`（xid8）**用来在之后借助 MVCC 信息判断“写入此事件的事务是否已经结束”。
- **`metadata`** 放关联 ID、用户 ID、追踪 ID 等与事件正文不同的上下文，不放个人信息。

### 2.2 append SQL 与乐观并发

流版本检查和事件插入可以用一条语句完成。只有期望版本匹配时才提升 `streams.version`，并直接把该版本用作 `sequence_number`。

```sql
-- $1 stream_id, $2 stream_type, $3 expected_version, $4 event_type,
-- $5 schema_version, $6 payload, $7 metadata, $8 idempotency_key
WITH appended AS (
  INSERT INTO streams (stream_id, stream_type, version)
  VALUES ($1, $2, 1)
  ON CONFLICT (stream_id) DO UPDATE
    SET version = streams.version + 1
    WHERE streams.version = $3
  RETURNING version
)
INSERT INTO events (stream_id, sequence_number, event_type, schema_version,
                    payload, metadata, idempotency_key)
SELECT $1, version, $4, $5, $6::jsonb, $7::jsonb, $8
FROM appended;
```

新建流时传 `expected_version = 0`。如果其他写者先向同一个流提交了，`ON CONFLICT ... WHERE streams.version = $3` 更新不到任何行，CTE `appended` 为空，事件也插入 0 行。应用看到 0 rows affected，就返回 `409 Conflict`，或重新读取流并重放命令。

**不要用全局 advisory lock 把 append 串行化。**流之间是独立的，不同流的 append 可以无竞争地并行。Marten 关于 High-Water Mark 的文章也指出，全局 advisory lock 会严重拖垮应用吞吐。

```mermaid
sequenceDiagram
  participant W1 as 写者 A
  participant W2 as 写者 B
  participant DB as PostgreSQL
  W1->>DB: 读取流 · version 7
  W2->>DB: 读取流 · version 7
  W1->>DB: UPDATE streams SET version = 8 WHERE version = 7
  DB-->>W1: 更新 1 行 · INSERT seq 8
  W1->>DB: COMMIT
  W2->>DB: UPDATE streams SET version = 8 WHERE version = 7
  DB-->>W2: 更新 0 行 · 期望版本不匹配
  W2->>DB: ROLLBACK 后重读 · 重试
```

一次追加多个事件时，按期望版本和数量预先算出编号，让 `UNIQUE (stream_id, sequence_number)` 拒绝重复。离开进程的副作用（邮件、消息发布）应像 [Transactional Outbox 模式实战设计](/zh/posts/transactional-outbox-pattern/)那样，在同一事务里写 outbox 行再处理。

### 2.3 幂等键——重试不会造出第二个事件

网络超时后客户端重发同一命令很常见，再次 append 会让流里出现重复事实。在 `idempotency_key` 上建部分唯一索引，数据库就只接收一次。

```sql
-- 相同键的事件已存在则什么也不做
INSERT INTO events (stream_id, sequence_number, event_type, schema_version,
                    payload, metadata, idempotency_key)
VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)
ON CONFLICT (stream_id, idempotency_key) WHERE idempotency_key IS NOT NULL
DO NOTHING
RETURNING global_position;

```

返回 0 行时，读取同键的已有事件并返回其结果。`ON CONFLICT DO NOTHING` 不会抛异常，事务可以继续；但如果前面的 CTE 已经提升了 `streams.version`，那处更新必须一起回滚。所以实际实现里，把 2.2 的 append 语句放在保存点或独立事务中，捕获唯一冲突（SQLSTATE `23505`）后再查已有事件更简单。键的范围、保留期、指纹比较等通用原则与 [API 幂等键实战设计](/zh/posts/idempotency-key-design/)一致。

### 2.4 索引与分区

- **读取流**由 `UNIQUE (stream_id, sequence_number)` 直接覆盖：`WHERE stream_id = $1 ORDER BY sequence_number` 按索引顺序返回。
- **按类型订阅**需要 `(event_type, global_position)` 索引。按全局顺序读全部事件的投影沿主键（`global_position`）前进。
- **索引保持最少**。即使是只增表，每个索引都会增加 INSERT 成本与 VACUUM 负担。索引原则见 [PostgreSQL 索引实战设计](/zh/posts/postgresql-index-design/)，Bloat 与 VACUUM 见 [PostgreSQL VACUUM 与 Autovacuum 实战](/zh/posts/postgresql-vacuum-autovacuum-tuning/)。
- **有保留期的事件**可考虑按 `recorded_at` 做 RANGE 分区；但事件日志能否真的删除，要和第 5 章的 GDPR 与保留策略一起决定。分区运维见 [PostgreSQL 分区与数据保留实战设计](/zh/posts/postgresql-partitioning-retention-design/)。
- **事件 ID 用代理键而非自然键**。需要对外暴露标识符时，用 [分布式 ID 生成实战设计](/zh/posts/distributed-id-uuidv7-tsid-snowflake-design/)中 UUID v7 或 TSID 这类可按时间排序的值。

## 3. 序列断层（Gap）问题与 High-Water Mark 检查点

### 3.1 断层为什么会出现

序列（`IDENTITY`、`BIGSERIAL`）**与事务无关**地发号，所以全局顺序号 `global_position` 会出现空洞。

1. **提交顺序倒置**：事务 A 拿到 1000 尚未提交，事务 B 拿到 1001 先提交。此时已提交的事件是 `…999, 1001, 1002`，1000 看起来是空的。
2. **回滚**：拿到 1000 的事务回滚，1000 永远空着。
3. **长事务**：提交要花几秒的事务会造成慢提交。

流内的 `sequence_number` 来自 `streams.version`，不存在这种断层。断层只对**按全局顺序读取多个流的投影和订阅者**构成问题。

### 3.2 越过 High-Water Mark 跳过的意外

投影在 `checkpoints(projection_name, last_position)` 中记录处理到哪里。如果投影器的 `last_position = 999`，却只看到 1001 和 1002，有两个选择：

- 1000 还没提交，所以**在 999 等待**（正确做法）。
- 认定 1000 已经回滚，**处理 1001 和 1002 并把检查点推到 1002**（事故）。

选了第二种，后来 1000 提交时已经落到检查点下面，永远不会被投影。事件明明在事件存储里，却只在读模型中缺失——这是无声的数据丢失。**High-Water Mark（HWM）**是“已提交且连续无洞区间的最后位置”，投影只能推进到 HWM。

这样的事真实发生过。Marten 在 2026 年 7 月的文章 “Never Skip an Event” 中公开：它的 High-Water Mark 检测器曾跳过正在提交的事务所占的编号，原因是 **READ COMMITTED 下每条语句的快照不同**。头部断层探测、内部断层查询和 `max()` 回退一起执行，中途有提交插入，三条语句各自看到了不同时刻。修复办法是让每个检测器**只执行一条语句、共享一个快照**（V9.16.1，PR #4977），并把靠墙上时钟猜测的做法改成查看事务存活证据的 `GapLivenessProbe`。

```mermaid
sequenceDiagram
  participant TA as 事务 A
  participant TB as 事务 B
  participant DB as events
  participant P as 投影器
  TA->>DB: INSERT 1000 · 未提交
  TB->>DB: INSERT 1001 · 1002
  TB-->>DB: COMMIT
  P->>DB: 计算 High-Water Mark
  DB-->>P: 确定位置 999 · 1000 仍在飞行
  Note over P: 在 999 等待 1000 提交
  TA-->>DB: COMMIT
  P->>DB: 重新计算
  DB-->>P: 确定位置 1002
  P->>DB: 从 1000 到 1002 顺序处理
```

### 3.3 断层策略比较

| 策略 | 做法 | 优点 | 风险 |
|---|---|---|---|
| 墙上时钟超时跳过 | 空洞超过 N 秒就跳过 | 实现简单 | 把慢提交误判为回滚而丢事件；阈值越短越频繁 |
| settle-then-process / txid low-watermark | 推进到 `txid < xmin` 的行中的最大位置 | 不靠猜测；已结束事务造成的回滚空洞可安全越过 | 长期未关闭的事务（包括只读）会卡住 xmin 导致停滞 |
| 事务存活证据（Marten `GapLivenessProbe`） | 用 `pg_locks`、`pg_stat_activity`、`pg_snapshot_xip` 确认还能填充断层的事务是否存活，只跳过已证死的断层 | 安全，又能从回滚空洞中脱身 | 实现复杂，需要观测与日志 |
| 全局 advisory lock 串行 append | 根本不产生断层 | 简单 | 写吞吐串行化，无法扩展 |
| 只保证流内顺序 | 按流版本投影 | 不需要全局顺序时最简单 | 需要跨流顺序的投影不适用 |

这里的 `xmin` 是快照的 `pg_snapshot_xmin(pg_current_snapshot())` 值，完整表达式与查询见 3.4 节。

### 3.4 在 PostgreSQL 中计算 HWM

最简单的 HWM 是“从 `last_position + 1` 起已提交事件连续延伸到的最后位置”。在一条语句中用 `lag` 窗口函数找第一个断层，就能在单一快照下做出一致判断。

```sql
WITH cp AS (
  SELECT last_position FROM projection_checkpoints WHERE projection_name = $1
),
batch AS (
  SELECT e.global_position,
         lag(e.global_position, 1, (SELECT last_position FROM cp))
           OVER (ORDER BY e.global_position) AS prev_position
  FROM events e
  WHERE e.global_position > (SELECT last_position FROM cp)
  ORDER BY e.global_position
  LIMIT 1000
)
SELECT COALESCE(
  (SELECT prev_position FROM batch
    WHERE global_position > prev_position + 1
    LIMIT 1),
  (SELECT max(global_position) FROM batch),
  (SELECT last_position FROM cp)
) AS high_water_mark;
```

遇到第一个断层时停在它之前的确定位置（`prev_position`），没有断层就推进到本批的末尾。每次轮询都会重新计算，所以慢事务提交后 HWM 会自然跟上。

**回滚留下的永久空洞**靠这套计算过不去，这时 `txid` 低水位就有用了。

```sql
-- txid 小于 xmin 的行属于已提交或已回滚的事务
SELECT COALESCE(max(global_position), 0) AS settled_position
FROM events
WHERE txid < pg_snapshot_xmin(pg_current_snapshot());
```

`pg_snapshot_xmin` 是仍在进行中的事务里最小的 xid。`txid` 比它小的行已经属于有结局的事务：已提交的行可见，已回滚的编号永远为空，因此可以安全推进到这个值。但要设置较短的 `idle_in_transaction_session_timeout`（例如 30 秒到 1 分钟，批处理与报表会话分开），避免**不写入却长期打开的事务**卡住 xmin。

Marten 的 `GapLivenessProbe` 又进了一步。以首次观察到断层的时间为基准，检查 `pg_locks`（事件表系列上持有的 RowExclusiveLock）、`pg_stat_activity`（观察之前已开始的打开事务）和 `pg_snapshot_xip`（低于观察时快照 xmax 的进行中写 xid）：**只要有任何存活证据就等待，只有证明已死的断层才跳过**。跳过范围也不超过首次观察到断层时记录的预留上限（reserved ceiling），每次跳过都以 `Warning` 记录。默认值为 `ProjectionOptions.UseTransactionEvidenceForGapSkipping = true`，`SkipStaleGapsDespiteLiveTransactionsAfter` 默认 `null`（不跳过已知存活的写入者）。自行实现时，照搬这三个信号加上“距首次观察的时间”就是安全的做法。

### 3.5 生产观测点

- 输出 **HWM 与检查点之差**（lag）、**最老断层的年龄**、**跳过区间的数量**作为指标；跳过的区间应当报警。
- 断层停留过久时，先在 `pg_stat_activity` 找 `idle in transaction` 会话和长事务，绝大多数停滞来自这里。
- 多个投影器时，用 `FOR UPDATE SKIP LOCKED` 或 advisory lock 保证**一个投影的批次只被一个 worker 拿取**，但不要和 append 侧全局锁混淆。
- 把跳过的区间记入 `skipped_ranges(projection_name, from_position, to_position, reason, skipped_at)` 之类的表，事后才能回答“这里为什么是空的”。

## 4. 快照、投影与重建运维

### 4.1 快照——降低读取成本的一次性缓存

流的事件超过数千条后，每次从头 fold 的代价越来越大。**快照**每 N 个事件（通常 100～500）把聚合当前状态序列化保存；恢复时先读快照，只应用其后的增量。

- 快照要和**流版本、模式版本、序列化格式版本**一起保存。改了事件模式或修复了升级器，就把旧快照视为无效并删除。
- **快照必须可以随时丢弃**。快照缺失或损坏时，回退到全量事件重放。Axon 5.4.3 修复的“快照存储抛异常时溯源不失败”（`#5363`）正是这一原则。
- 之所以要转换快照，是因为事件数极多的实体重建代价高。Axoniq Framework 5.4.3 加入了把旧快照转为新格式的 **Snapshot Transformation**。不过通常保留“随时重新生成快照”的能力，比维护转换代码更简单。

### 4.2 投影检查点与幂等应用

投影要把**事件应用与检查点更新放在同一个事务**里，否则读模型或检查点会有一个先行。

```sql
BEGIN;

-- 读模型按事件位置做幂等更新
INSERT INTO order_summary (order_id, status, total_minor, last_position)
VALUES ($1, $2, $3, $4)
ON CONFLICT (order_id) DO UPDATE
  SET status = EXCLUDED.status,
      total_minor = EXCLUDED.total_minor,
      last_position = EXCLUDED.last_position
  WHERE order_summary.last_position < EXCLUDED.last_position;

-- 检查点用 CAS 防止慢 worker 把它回退
UPDATE projection_checkpoints
   SET last_position = $4, updated_at = now()
 WHERE projection_name = 'order_summary'
   AND last_position < $4;

COMMIT;
```

读模型用 `last_position` 比较更新，或用 `processed_events(projection_name, global_position)` 唯一索引过滤，都能让至少一次（at-least-once）投递得到只应用一次的结果。处理器里调用外部 API、发邮件等副作用应移出投影事务，走 outbox。

### 4.3 蓝绿重建

修改读模型形状或修复有 bug 的投影时，**不要清空正在服务的表**，而是重建到新表里。

1. 新建读模型表（`order_summary_v2`）和新投影名（`order_summary_v2`）。
2. 从 `global_position = 0` 起分批重放事件。日志很大时可能要几个小时，用批量大小和 sleep 控制数据库负载。
3. 检查点追上最新 HWM 后，对比两张表的行数、合计和样本行。
4. 把查询代码或视图切到 `v2`，暂时保留 `v1`，便于回滚。
5. 稳定后清理 `v1` 投影和表。

```mermaid
flowchart TB
  ES[("事件存储")] --> P1["投影 v1<br/>读模型 A"]
  ES --> P2["投影 v2<br/>读模型 B（新建）"]
  P2 --> CMP{"检查点追上<br/>HWM 了吗?"}
  CMP -->|"否"| W["对比行数 · 合计 · 样本"]
  W --> CMP
  CMP -->|"是"| SW["切换查询代码 · 视图<br/>到读模型 B"]
  SW --> DROP["清理读模型 A<br/>与 v1 投影"]
```

能否重建是选择 Event Sourcing 的重要理由。反过来说，**不定期测量重建时间**，故障时就无法估算恢复时间。修改投影表定义本身时，按 [零停机模式迁移实战设计](/zh/posts/zero-downtime-schema-migration/)的 Expand-Contract 顺序更安全。

### 4.4 最终一致性与 UX

投影是异步的，于是会有“刚建了订单却还不在列表里”的窗口。需要立刻看到用户刚做完的操作结果时，让**读模型校验版本**。

- 写响应返回处理后的流版本或 `global_position`。
- 查询时检查“是否已投影到该版本以上”，没有就短暂轮询或等待（例如每 300ms 一次，最多 2 秒）。
- 仍没有的话，先用写响应里的值把刚创建的项展示出来并标记“生效中”。
- 长驻的实时页面可以用 SSE 或 WebSocket 推送投影完成事件。浏览器连接保持成本见 [SSE 与 WebSocket 实战设计](/zh/posts/sse-vs-websocket-realtime-design/)。

### 4.5 KurrentDB 的 Projections V2 与自行轮询

使用 KurrentDB 时，投影有两种做法。

| 方式 | 做法 | 优点 | 注意 |
|---|---|---|---|
| 内置投影（JS） | KurrentDB 内部的 JS 处理器消费事件 | 不需要额外进程，可做流转换和派生流 | V2 为实验性，不支持 `outputState()` 结果流、`trackEmittedStreams`、bi-state |
| `$all` 订阅 + 自管检查点 | 客户端读取 `$all` 并写入读模型库 | 读模型、事务、重建都留在 PostgreSQL 掌控 | 断层、检查点、去重都要自己处理 |

- **Projections V2**（26.1，实验性）：只在**创建时**用 `engineversion=2` 选择。分区并行处理（默认 4 个槽位），检查点以单次多流写入原子记录。但检查点事件类型（`$ProjectionCheckpoint.V2`）和状态格式与 V1 不兼容，没有自动迁移：需停止 V1 投影、删除、用 `engineversion=2` 重建并从 `TFPos(0, 0)` 重新处理。V1 的 `outputState()` 结果流、`trackEmittedStreams` 和 bi-state（`$initShared`）在 V2 中不受支持。V1 仍是默认，V2 按投影选择加入。
- **26.2 的变化**：移除 transient projection，改用基于二级索引与用户自定义索引的 SQL 查询。Arrow Flight SQL（26.1）和 SQL 索引在 26.2 起单节点免费，多字段用户自定义索引也在 26.2 加入。
- **自行轮询**在读模型已放在 PostgreSQL、又想让事务、重建和部署用同一套工具管理时仍然实际可行。KurrentDB 的 persistent subscription 由服务器管理消费者位置，比裸 `$all` 少了检查点负担，但仍与读模型事务分离，幂等性同样必不可少。

## 5. 事件模式演进（Upcasting）、GDPR 与个人信息

### 5.1 不可变日志与模式变更

事件存储里的事件是已经发生的事实，不能删除或修改。但时间一长，`OrderPlaced` 需要加上 `currency`，`shippingAddress` 需要拆开，字段要改名。存储的旧事件保持旧形状，而新代码期待新形状。填补这个落差有四种方法。

### 5.2 四种策略比较

| 策略 | 方法 | 重写? | 优点 | 缺点 |
|---|---|---|---|---|
| Weak schema | 宽松反序列化（缺字段用默认值，未知字段忽略） | 否 | 实现和发布最简单 | 难以表达语义变化；默认值不对会悄悄产生错状态 |
| Upcasting | 读取时通过版本转换链转成最新形状 | 否 | 存储数据保持不可变，转换历史留在代码里 | 转换器永远不能删（旧事件一直存在），读取有开销 |
| 新事件类型 | 定义 `OrderShippedV2`，新事件开始使用 | 否 | 语义变化体现在类型上，处理版本明确 | 订阅者和处理器要同时处理两种类型 |
| Copy-and-transform | 把事件重新写入新流或新类型 | 是 | 解决大规模清理与破坏性变更 | 成本大，过渡期要管理双写与双订阅 |

实战中通常组合使用：**新增字段和默认值变化用 Weak schema，有语义的转换用 Upcasting，确实是另一件事就用新事件类型**。Copy-and-transform 只在确有必要时使用，并先确认新事件类型或升级器无法解决。

### 5.3 单步升级器链

每个升级器只做**一步**转换（v1 → v2、v2 → v3），读取时把多步连到最新版本。存储中的事件保持不动。

```java
public interface EventUpcaster {
    String eventType();
    int fromVersion();                 // 接收该版本的 payload
    JsonNode upcast(JsonNode payload); // 返回 fromVersion + 1 的形状
}

public final class UpcasterChain {
    private final Map<String, Map<Integer, EventUpcaster>> steps;

    public UpcasterChain(List<EventUpcaster> upcasters) {
        this.steps = upcasters.stream().collect(
            Collectors.groupingBy(EventUpcaster::eventType,
                Collectors.toMap(EventUpcaster::fromVersion, Function.identity())));
    }

    public StoredEvent upcast(StoredEvent event) {
        JsonNode payload = event.payload();
        int version = event.schemaVersion();
        while (true) {
            EventUpcaster step = steps
                .getOrDefault(event.eventType(), Map.of())
                .get(version);
            if (step == null) break;
            payload = step.upcast(payload);
            version++;
        }
        return new StoredEvent(event.eventType(), version, payload, event.metadata());
    }
}

// OrderPlaced v1 -> v2：新增 currency（默认 KRW）
// OrderPlaced v2 -> v3：把 shippingAddress 拆成 street · city · zipCode
```

- **每个事件都保存 `schema_version`**，新写入的事件总是最新版本；读取时跑完整条链，就得到最新形状。
- 升级器写成**纯函数**，并用旧 payload 样本做单元测试。依赖外部 API 或当前时间会让同一个事件产生不同状态。
- 加入升级器的发布顺序是**先读后写**。写新版本的代码先上线时，不认识新版本的订阅者会失去事件语义。
- 投影重建也会经过升级器，所以改了升级器，就把对应处理器的投影标记为需要重建。
- 升级器变更时让快照失效（4.1 节）。

### 5.4 GDPR 与个人信息——首先是不放进事件

事件日志难删且留存久。**最好的对策是不把直接标识信息放进事件 payload**。

- 事件里只放 `customer_id` 这样的**引用 ID**，姓名、邮箱、电话、地址、卡信息放在单独的表（或加密存储）。
- 个人信息存储按**主体（用户）一个密钥**加密字段。
- 收到删除请求时**销毁该用户的密钥**（crypto-shredding），让事件里的个人信息无法读取，事件流本身保持完好。

| 做法 | 做什么 | 优点 | 注意 |
|---|---|---|---|
| PII 分离 | 事件只放引用 ID，PII 放单独存储 | 日志不变，删除与更正更容易 | 解读事件需要关联；存储访问控制必不可少 |
| Crypto-shredding | 销毁主体密钥，让密文不可解密 | 保持事件不可变，无需删除流 | **加密后的个人信息若仍可能被重新识别，仍可能被视为个人信息**——需要法务与 DPA 评估；密钥不能残留在备份或 KMS |
| 流删除或截断 | 删除、scavenge 或 truncate 该流 | 物理移除 | 其他事件与投影的一致性；备份、PITR 与 WAL 中仍有副本 |
| Copy-and-transform 更正 | 把不含 PII 事件的新流重写出来 | 可渐进清理 | 重写周期与成本；原流的保留策略 |

- **Crypto-shredding 的法律解释**：GDPR Recital 26 规定匿名信息不适用规则，但同时指出借助额外信息仍可识别的数据属于个人信息。密钥还在时，加密值更接近假名化数据。要确认密钥真的被销毁，没有留在备份、KMS 或密钥轮换历史里，派生读模型中也没有明文。
- **投影侧也要一起删**。事件已经 crypto-shredded，但读模型里还留着解密后的姓名，那就白做了。收到删除请求时，要一并检查读模型、搜索索引、缓存与备份策略。
- **用更正事件而不是破坏性编辑**来修正事实，如 `AddressChanged`、`OrderCorrected`，只把误记的 PII 用上面的方法去掉。
- **保留期与分区**：到期就 DROP 分区或销毁记录。备份与 PITR 保留期也要遵循同一策略，和 [PostgreSQL 备份、PITR 与灾难恢复实战设计](/zh/posts/postgresql-backup-pitr-dr-design/)一起设计。

## 6. 实战导入清单与相关文章

### 6.1 导入前的问题

- [ ] 本系统的状态必须**能从事件重建**吗？只是要历史或审计的话，Outbox、CDC、账本够不够？
- [ ] 读模型不止一个，或者经常变化吗？有没有人运维多个投影？
- [ ] 流 ID 是什么，单个流的一致性边界到哪里？有没有必须同时修改两个流的事务？
- [ ] 事件里会有 PII 吗？如果有，密钥管理与删除流程设计了吗？
- [ ] 有事件量（日数、保留期、库大小）以及索引、VACUUM、分区计划吗？
- [ ] 模式版本、升级器规则和发布顺序（先读后写）写成文档了吗？
- [ ] 测过重建时间与重建期间数据库的负载吗？
- [ ] 若使用 KurrentDB、Axon、Marten 等框架，确认过版本与许可吗（例如 KurrentDB 26.2 多节点需要许可）？

### 6.2 故障应对要点

| 症状 | 先看 | 应对 |
|---|---|---|
| 投影延迟（lag）增长 | 检查点与 HWM 的差、worker 数、批量大小 | 并行化、调整批量、去掉处理器里的外部调用 |
| 检查点卡在一处 | 断层年龄、`pg_stat_activity` 中的 `idle in transaction` | 结束长事务、设置 `idle_in_transaction_session_timeout`，有死亡证据才跳过 |
| 读模型缺某个事件 | 跳过区间日志或 `skipped_ranges`、事件存储中是否有原件 | 把 HWM 回退到安全点，或只重放该流、重建 |
| 处理器异常导致批次反复失败 | 毒事件、deserialization 错误 | 移到隔离表或 DLQ，修复升级器后重放 |
| 快照与事件不一致 | 快照模式与版本、最近的升级器变更 | 让快照失效，回退到全量事件重放 |
| append 的 409 激增 | 同一流的竞争、重试策略 | 重新审视流边界，有界重试加抖动 |
| 投影重建太慢 | 事件数、批量大小、索引与负载 | 并行化蓝绿重建、专用重建 worker、定期演练并计时 |

### 6.3 一起读的文章

- 安全发布事件：[Transactional Outbox 模式实战设计](/zh/posts/transactional-outbox-pattern/)
- Saga 与补偿事务：[Saga 模式分布式事务实战设计](/zh/posts/saga-pattern-distributed-transaction-design/)
- 金额一致性与账本：[复式记账账本与支付清算实战设计](/zh/posts/double-entry-ledger-payment-design/)
- 把数据库变更变成事件：[CDC、Debezium 与 PostgreSQL 逻辑复制实战设计](/zh/posts/cdc-debezium-postgresql-production-design/)
- 长时运行编排：[Temporal 与 Durable Execution 实战设计](/zh/posts/temporal-durable-execution-spring-boot-design/)
- 重试与去重防护：[API 幂等键实战设计](/zh/posts/idempotency-key-design/)
- 索引、VACUUM、分区：[PostgreSQL 索引实战设计](/zh/posts/postgresql-index-design/) · [PostgreSQL VACUUM 与 Autovacuum 实战](/zh/posts/postgresql-vacuum-autovacuum-tuning/) · [PostgreSQL 分区与数据保留实战设计](/zh/posts/postgresql-partitioning-retention-design/)
- 事件 ID 与可排序标识符：[分布式 ID 生成实战设计](/zh/posts/distributed-id-uuidv7-tsid-snowflake-design/)
- 把投影结果推送到浏览器：[SSE 与 WebSocket 实战设计](/zh/posts/sse-vs-websocket-realtime-design/)
- 零停机模式变更：[零停机模式迁移实战设计](/zh/posts/zero-downtime-schema-migration/)

Event Sourcing 的成败更多取决于**安全读取事件、重算事件、演进事件的运维规则**，而不是“保存事件”这个想法本身。把乐观并发交给数据库约束，不让 High-Water Mark 越过存活的断层，让投影随时可以重建，并从第一天就设计好事件模式与个人信息策略，Event Sourcing 的收益才能长久保持。
