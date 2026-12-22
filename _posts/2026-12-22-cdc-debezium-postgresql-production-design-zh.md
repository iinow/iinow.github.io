---
layout: post
title: "CDC 与 Debezium 3.8 + PostgreSQL 实战设计：WAL 增长控制、主备切换与 Outbox EventRouter"
summary: "以 Debezium 3.8.0.Final 与 PostgreSQL 15–19 为基准，梳理逻辑解码原理、WAL 膨胀的三层防线、故障转移槽位与 pg_upgrade，以及 Outbox EventRouter 的实战配置与陷阱。"
image: /img/og/cdc-debezium-postgresql-production-design-zh.png
image_alt: "CDC 与 Debezium 3.8 + PostgreSQL 实战设计：WAL 增长控制、主备切换与 Outbox EventRouter"
category: 开发
lang: zh
ref: cdc-debezium-postgresql-production-design
permalink: /zh/posts/cdc-debezium-postgresql-production-design/
---

<dl class="facts">
  <div><dt>Debezium</dt><dd class="long">3.8.0</dd></div>
  <div><dt>支持版本</dt><dd class="long">PG 15–19</dd></div>
  <div><dt>空闲槽位上限</dt><dd class="long">PG 18+</dd></div>
  <div><dt>输出插件</dt><dd class="long">pgoutput</dd></div>
</dl>

CDC（Change Data Capture）读取数据库本来就在写的日志，把变更作为事件流发送出去。在 PostgreSQL 中，这意味着用**逻辑解码（logical decoding）**把 WAL（Write-Ahead Log）解析出来，再把结果发往 Kafka 这类消息系统。Debezium 的 PostgreSQL 连接器就在这一层之上工作，**2026 年 12 月 17 日 Debezium 3.8.0.Final** 正式 GA。它支持 PostgreSQL 19 和 SQL Server 2025，PostgreSQL 连接器还新增了在关闭期间排空复制流的选项，以及 `pgoutput` 字符串解码优化。

生产环境中让 CDC 变难的，往往不是「捕获变更并发到 Kafka」这个主体，而是**它周围的失败模式**。槽位建好之后连接器停了，WAL 就会无限累积直到主库磁盘写满；反过来槽位一旦失效，就得重新做快照。主库切换后逻辑槽位消失；对旧的 outbox 表重新快照，已经发出的事件又会再发一遍。本文以 **Debezium 3.8.0.Final 和 PostgreSQL 15–19** 为基准，用代码和 SQL 整理把 CDC 上生产之前必须定下来的事情。

1. CDC 架构与逻辑复制原理 —— WAL、槽位、发布、快照
2. Debezium 3.8.0.Final 的主要变化与 PostgreSQL 15–19 兼容性
3. WAL 膨胀的原因与三层防线 —— `max_slot_wal_keep_size`、`idle_replication_slot_timeout`、`heartbeat.action.query`
4. Failover Slots 与近乎无停机的 `pg_upgrade`、快照策略
5. Outbox EventRouter SMT 实战配置与常见陷阱
6. 运维监控 SQL、故障处置手册与上线前检查清单

## 1. CDC 架构与逻辑复制原理

### 1.1 读取 WAL 的 CDC 三部件

PostgreSQL 的每一次变更在覆盖表页之前都会先写入 **WAL**。逻辑解码读取这份物理日志，把它转成「哪张表的哪一行如何变化」的逻辑消息，这需要三个部件。

- **输出插件（output plugin）**：把 WAL 记录转成消费者能读的格式。PostgreSQL 内置的是 `pgoutput`，它自己的逻辑复制也用它。Debezium 支持 `pgoutput` 和社区维护的 `decoderbufs`，而 `plugin.name` 的**默认值是 `decoderbufs`**，所以要用 `pgoutput` 就必须显式设置。
- **复制槽位（replication slot）**：记录解码起始位置和尚未消费的 WAL 位置的持久对象。只要槽位还在，PostgreSQL 就不会删除该位置之前的 WAL，也不会清理解码所需的系统目录行。槽位名在整个集群内唯一，同一时刻只有一个消费者能读取。
- **发布（publication）**：告诉 `pgoutput` 要发布哪些表的变更。可以列出表（`CREATE PUBLICATION cdc_pub FOR TABLE public.orders, public.order_items;`），也可以用 `FOR ALL TABLES` 包含全部。如果发布是 `FOR ALL TABLES` 而连接器的 `table.include.list` 很小，槽位仍然会解码所有表的变更。不要把过滤只交给连接器，发布里也要一起收窄。

这里还涉及 `REPLICA IDENTITY`。`UPDATE` 和 `DELETE` 事件的 `before` 镜像由主键或 `REPLICA IDENTITY` 指定的列构成。没有主键的表应使用 `REPLICA IDENTITY FULL` 或排除在 CDC 之外；在写入繁忙的无主键表上用 `FULL` 会显著放大 WAL。

```mermaid
flowchart TD
  A["业务事务<br/>INSERT · UPDATE · DELETE"] --> B["PostgreSQL WAL<br/>wal_level = logical"]
  B --> C["逻辑解码 pgoutput<br/>按发布过滤"]
  C --> D["复制槽位<br/>restart_lsn<br/>confirmed_flush_lsn"]
  D --> E["Debezium 连接器<br/>快照 · 偏移 · 模式历史"]
  E --> F["Kafka 主题<br/>topic.prefix.schema.table"]
  F --> G["下游消费者<br/>收件箱去重"]
```

### 1.2 槽位记住的两个 LSN 与至少一次投递

在 `pg_replication_slots` 里最先要看的两个列是 LSN。

| 列 | 含义 | 运维怎么看 |
|---|---|---|
| `restart_lsn` | 为该槽位 PostgreSQL **还不能删除的最旧 WAL** 位置 | 与 `pg_current_wal_lsn()` 的差值，就是槽位占住的 WAL 数量 |
| `confirmed_flush_lsn` | 消费者**已确认收到**的位置 | 若落后于 `restart_lsn`，说明解码/重发在进行，或 `restart_lsn` 清理滞后 |
| `active` / `inactive_since` | 是否正在流式传输、从何时起空闲 | `active=false` 持续很久，说明连接器故障、停止或槽位被遗弃 |
| `wal_status` | `reserved`、`extended`、`unreserved`、`lost` | `unreserved` 警告下一个检查点可能删除 WAL；`lost` 表示不可用 |
| `safe_wal_size` | 在变成 `lost` 之前还能写入的 WAL 字节数 | `max_slot_wal_keep_size` 为 `-1` 或槽位已 `lost` 时为 `NULL` |

有一个性质很重要：**槽位的当前位置只在检查点时持久化到磁盘。** 因此服务器崩溃后，槽位可能回退到上一个检查点，期间的变更会被再次发送。再加上 Kafka Connect 偏移提交与 WAL 流之间的间隙，Debezium CDC 是**至少一次（at-least-once）**投递。重复是正常的，消费者必须按事件 `id` 或业务键做幂等处理。消费侧的收件箱模式和重试/DLQ 设计见[Transactional Outbox 模式实战设计](/zh/posts/transactional-outbox-pattern/)与 [Kafka 消费者重试与 DLQ 实战设计](/zh/posts/kafka-consumer-retry-dlq-design/)。

### 1.3 上线前要定下来的 PostgreSQL 配置与权限

`wal_level` 只能在服务器启动时变更（需要重启），发送进程数和槽位数要留足余量。**PostgreSQL 19 有一个例外**：即使 `wal_level=replica`，只要存在一个逻辑槽位，服务器就会自动把 `effective_wal_level` 提升为 `logical`；最后一个逻辑槽位被删除或失效时再降回 `replica`。这时备库上已同步的逻辑槽位可能被失效，所以有备库的集群最好在主库显式设置 `wal_level=logical`。

```sql
-- postgresql.conf（wal_level 变更需要重启，其余 reload 生效）
wal_level = logical
max_wal_senders = 20          -- 备库 + 连接器 + 重连余量
max_replication_slots = 20    -- 物理槽位 + 逻辑槽位 + 替换余量
max_slot_wal_keep_size = '20GB'      -- 槽位可保留的 WAL 上限（超出则失效）
idle_replication_slot_timeout = '3d' -- PostgreSQL 18+，空闲槽位时间上限（超出则失效）
```

```sql
-- 专用复制账号：与业务账号分离
CREATE ROLE debezium LOGIN PASSWORD :'debezium_password';
ALTER ROLE debezium WITH REPLICATION;
GRANT USAGE ON SCHEMA public TO debezium;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO debezium;
GRANT EXECUTE ON FUNCTION pg_logical_emit_message(boolean, text, text) TO debezium;

-- 发布预先建好，连接器就不需要超级用户权限
CREATE PUBLICATION cdc_pub FOR TABLE public.orders, public.order_items, public.outbox;
```

`pg_logical_emit_message` 默认对 `PUBLIC` 开放执行权限，但如果集群做过权限加固把它收回了，就需要上面的 `GRANT EXECUTE`。如果让连接器自己创建发布，`pgoutput` 需要 `CREATE` 权限或超级用户，所以生产上更稳妥的做法是预先建好发布，并用 `publication.autocreate.mode=disabled` 让配置错误在启动时就暴露出来。

### 1.4 快照与 WAL 流的交界

连接器首次启动时会在 `REPEATABLE READ` 级别的一致时间点读取表，发出**快照**事件（`op=r`），再从该时间点的 LSN 接着流式读取 WAL。如果快照中途失败，偏移里不会记录完成，重启后会从头再做快照。因此大表要盯住：快照能否跑完，期间 WAL 累积了多少（1.2 节里的 LSN 差值）。快照模式的选择和陷阱在 4.3 节整理。

## 2. Debezium 3.8.0.Final 的主要变化与 PostgreSQL 15–19 兼容性

### 2.1 基准线：3.8.0.Final（2026-12-17）

截至 2026 年 12 月 22 日确认的 Debezium 3.8 测试矩阵如下。

| 组件 | 3.8.0.Final 基准 | 备注 |
|---|---|---|
| Java | 17+（连接器），21+（Server、Operator、Outbox、Quarkus 扩展） | AI 决策 SMT 等功能需要 21+ |
| Kafka Connect | 3.1 及以上 | |
| PostgreSQL | **15、16、17、18、19** | PostgreSQL 14 于 2026-11-12 上游 EOL 后移出矩阵（dbz#3178） |
| 输出插件 | `pgoutput`、`decoderbufs` | `pgoutput` 是 PostgreSQL 内置的 |
| PostgreSQL JDBC | `42.7.15` | 安全版本 |

这次发布的其他重点是新增 Elasticsearch sink 连接器、JDBC sink 默认切换到共享 sink 框架、Oracle 事务缓冲区重写等。只看我们关心的 PostgreSQL 连接器及其周边，变化如下。

### 2.2 PostgreSQL 连接器的主要变化

| 变化 | 默认值/条件 | 对运维的影响 |
|---|---|---|
| `database.shutdown.drain.timeout.ms` | `0`（禁用） | 服务器在 fast shutdown 时切断普通连接后，连接器仍会在限定时间内继续读取复制流，确认最后处理的提交 LSN（dbz#2951）。PG 17+ 的 `pg_upgrade` 只有在变更全部确认后才能迁移逻辑槽位，所以想尽量平滑升级就打开它 |
| `pgoutput` 字符串解码优化 | 始终生效 | 长度前缀字符串吞吐提升 1.4~2 倍，null 结尾字符串最高 4.6 倍，GC 压力下降（dbz#2710） |
| `include.schema.comments` | `false` | 开启后，在快照或模式刷新时读到的列注释会作为事件模式文档随数据下发（dbz#2534） |
| 槽位/偏移不一致警告 | 始终生效 | 启动时槽位与已存偏移对不上会告警，等待 WAL 期间也会周期性提示检查 `offset.mismatch.strategy`（dbz#1337） |
| `text[]`/`varchar[]` 默认值 | 已修复 | `DEFAULT '{}'` 这类数组默认值现在会写进模式（dbz#1269） |
| `ENUM` 数组中的 `NULL` 元素 | 模式变更 | `ARRAY['plain', NULL]` 会被保留。元素模式从 required 变为 optional，Avro/Schema Registry 会生成新的模式版本（dbz#2771） |
| `VARBIT(1)` 映射 | 模式变更 | 不再是 boolean，而是 `io.debezium.data.Bits`（BYTES）。`BIT(1)` 仍是 boolean（dbz#2772） |
| 支持 PostgreSQL 19 | — | `pgoutput` 与 `decoderbufs` 都在 PostgreSQL 19 上测试过，并提供 `quay.io/debezium/postgres:19` 镜像（dbz#2228） |

Beta1 还修复了一个问题：**槽位已经失效，连接器却一直重试而任务仍显示 `RUNNING`**。如果你在 3.7 及更早版本见过槽位已经 `lost` 而连接器界面还是绿色，3.8 会把它暴露为失败。直接监控槽位状态依然不可替代。

### 2.3 升级前要确认的事情 —— JDBC 驱动与下游契约

- **JDBC 42.7.15**：如果没有设置 `sslmode` 而给驱动的 `ssl` 属性传了非法值，驱动现在会直接拒绝。如果你把驱动属性直接传给连接器或 JDBC sink，请显式设置 `sslmode`。
- **PostgreSQL 14**：已不在支持矩阵里。如果还在用 14，应把升级到 15~19 和 Debezium 3.8 放到同一个计划里。
- **模式契约**：`ENUM` 数组元素模式（转为 optional）和 `VARBIT(1)`（BOOLEAN→BYTES）可能破坏下游反序列化。先检查 Schema Registry 的兼容性规则和消费者代码。
- **JDBC sink**：旧模式被移除，`buffer.mode` 默认值 `deduplication`（同一批次中同键只写最新事件）改变了行为。要写入每个事件就设置 `buffer.mode=passthrough`。
- **Debezium Server**：Kafka sink 的 `wait.message.delivery.timeout.ms` 默认值改为 `0`，交给生产者的 `delivery.timeout.ms`。如果原来依赖 30 秒，要显式设置。

### 2.4 基准连接器配置

以下是提交给 Kafka Connect REST 的基准配置。漏掉 `plugin.name` 会悄悄使用默认的 `decoderbufs`，所以显式写 `pgoutput` 是第一个检查点。

```json
{
  "name": "commerce-cdc",
  "config": {
    "connector.class": "io.debezium.connector.postgresql.PostgresConnector",
    "tasks.max": "1",
    "database.hostname": "pg-primary.internal",
    "database.port": "5432",
    "database.user": "debezium",
    "database.password": "${file:/opt/kafka/secrets/pg.properties:debezium_password}",
    "database.dbname": "commerce",
    "topic.prefix": "commerce",
    "plugin.name": "pgoutput",
    "slot.name": "debezium_commerce",
    "slot.drop.on.stop": "false",
    "publication.name": "cdc_pub",
    "publication.autocreate.mode": "disabled",
    "table.include.list": "public.orders,public.order_items,public.outbox",
    "schema.history.internal.kafka.bootstrap.servers": "kafka-1:9092,kafka-2:9092",
    "schema.history.internal.kafka.topic": "schema-changes.commerce",
    "heartbeat.interval.ms": "10000",
    "heartbeat.action.query": "SELECT pg_logical_emit_message(false, 'heartbeat', now()::varchar)",
    "status.update.interval.ms": "10000",
    "database.shutdown.drain.timeout.ms": "120000",
    "provide.transaction.metadata": "false"
  }
}
```

PostgreSQL 连接器的 `tasks.max` 是 1。`topic.prefix` 之后不能改，模式历史主题（`schema.history.internal.kafka.topic`）应是 compact 主题。`slot.drop.on.stop` 默认 `false`，Debezium 文档明确说明它只用于测试。

## 3. WAL 膨胀的原因与三层防线

### 3.1 槽位占住 WAL 的典型场景

整个集群只有一份 WAL，而槽位是**按数据库**的。这种不对称制造了绝大多数事故。

- **同实例的另一个数据库很忙**：被捕获的数据库很安静时，槽位收不到任何变更，`confirmed_flush_lsn` 停住不动，同时另一个数据库产生的 WAL 也被这个槽位占住。
- **目标表没变更，其他表很忙**：发布是 `FOR ALL TABLES`，或者连接器解码所有表变更再按 `table.include.list` 过滤时，连接器几乎不产出事件，偏移提交和 LSN 确认都很稀少。
- **连接器停止、失败或删除**：默认 `slot.drop.on.stop=false` 会留下槽位。删了连接器却没删槽位，WAL 就会一直累积。
- **被遗忘的测试槽位**：测试用的 chart 或其他工具留下的槽位。这就是要先看 `pg_replication_slots` 的原因。
- **很长的快照**：快照运行期间，流式读取停留在快照起始 LSN。

症状是 `pg_wal` 目录增长、`pg_replication_slots.wal_status` 从 `extended` 掉到 `unreserved` 的告警，最后是磁盘耗尽。一旦进入 `unreserved`，下一个检查点会删除 WAL，槽位变成 `lost`。

### 3.2 第一层防线 —— 低流量时也让槽位前进：`heartbeat.action.query`

首先要做的是给槽位一个前进的理由。只开 `heartbeat.interval.ms` 时，Debezium 会发出**连接器侧的心跳记录**（默认主题 `__debezium-heartbeat.<topic.prefix>`），但**不会在 PostgreSQL 里产生 WAL 记录**。没有新变更就没有新的 LSN 可以确认，槽位原地不动。所以要配合 `heartbeat.action.query` 定期把真实变更写进 WAL。有两种方式。

**方式 A —— 不用表的逻辑消息（PostgreSQL 14+，仅 `pgoutput`）**

```json
"heartbeat.interval.ms": "10000",
"heartbeat.action.query": "SELECT pg_logical_emit_message(false, 'heartbeat', now()::varchar)"
```

`pg_logical_emit_message` 把逻辑解码消息直接写进 WAL。Debezium 把它当作 `op: "m"` 消息事件读取，默认发到 `<topic.prefix>.message` 主题。不需要表、权限或发布登记，还可以用 `message.prefix.include.list`/`message.prefix.exclude.list` 与其他消息前缀一起过滤。

**方式 B —— 更新心跳表**

```sql
CREATE TABLE public.debezium_heartbeat (
    id         int PRIMARY KEY,
    updated_at timestamptz NOT NULL
);
INSERT INTO public.debezium_heartbeat (id, updated_at) VALUES (1, now())
ON CONFLICT (id) DO NOTHING;
ALTER PUBLICATION cdc_pub ADD TABLE public.debezium_heartbeat;
GRANT SELECT, INSERT, UPDATE ON public.debezium_heartbeat TO debezium;
```

```json
"heartbeat.interval.ms": "10000",
"heartbeat.action.query": "INSERT INTO public.debezium_heartbeat (id, updated_at) VALUES (1, now()) ON CONFLICT (id) DO UPDATE SET updated_at = excluded.updated_at"
```

心跳表**必须包含在发布里**。不在发布里，即使 WAL 记录产生了，连接器也消费不到，槽位不会前进。表建好后它的变更也会流到 Kafka 主题，所以要放进 `table.include.list` 并让消费者忽略，或者用其他过滤器清掉。两种方式的间隔 10~30 秒就够，用 `message.prefix.exclude.list=heartbeat` 或 SMT predicate 保持下游主题干净。

顺带了解 `lsn.flush.mode`。默认 `connector` 在处理变更事件时确认 LSN。`connector_and_driver` 即使在没有变更事件时，也由 JDBC 驱动的 keep-alive 确认服务器报告的 LSN，让槽位跟随未被监控的 WAL 活动（`CHECKPOINT`、`VACUUM`、`pg_switch_wal()`）。但槽位可能因此跑到已存偏移前面，需要把 `offset.mismatch.strategy` 设为 `trust_slot` 或 `trust_greater_lsn`。如果 `heartbeat.interval.ms=0` 且 `provide.transaction.metadata=false`，连接器会在内部把心跳间隔设为 10 分钟（600000ms）。

### 3.3 第二、第三层防线 —— 时间上限与大小上限

心跳是预防，而**保护主库**靠的是两个上限。从 PostgreSQL 18 开始，大小和时间可以同时设上限。

| | 大小上限 `max_slot_wal_keep_size` | 时间上限 `idle_replication_slot_timeout` |
|---|---|---|
| 引入版本 | PostgreSQL 13+ | **PostgreSQL 18+** |
| 默认值 | `-1`（无限制） | `0`（禁用） |
| 单位 | 未指定时为 MB | 未指定时为秒 |
| 衡量对象 | `restart_lsn` 落后当前 LSN 多少 | 从 `pg_replication_slots.inactive_since` 起空闲了多久 |
| 失效时机 | 检查点 | 检查点（手动 `CHECKPOINT` 可立即触发） |
| `invalidation_reason` | `wal_removed` | `idle_timeout` |
| 豁免 | — | 从未保留 WAL 的槽位；备库上 `synced=true` 的槽位 |

大小上限是**保住磁盘、牺牲 CDC**的选择。超过上限后，下一个检查点槽位失效、WAL 被删，主库保住了，但连接器要重新做快照。上限应设得比「磁盘余量减去 WAL 归档和备库需求」更小，并让告警在它触发之前就响。设置了 `max_slot_wal_keep_size` 后，`pg_replication_slots.safe_wal_size` 会显示剩余余量。

时间上限抓住的是**低流量数据库上大小上限迟迟不触发的问题**。流量小的数据库的槽位只占住很少 WAL，却能空闲好几天，期间 `catalog_xmin` 被固定，造成目录和表膨胀，严重时逼近事务 ID 回卷的防线（见 [PostgreSQL VACUUM 与 Autovacuum 实战调优](/zh/posts/postgresql-vacuum-autovacuum-tuning/)）。时间上限会把这种槽位以 `idle_timeout` 失效。失效后的槽位不会消失，仍留在 `pg_replication_slots` 里，需要自己执行 `pg_drop_replication_slot()` 删除。服务器日志会出现 `invalidating obsolete replication slot`。

时间上限有一个微妙的坑：**服务器重启时 `inactive_since` 会被重置为当前时间。** 被遗弃的槽位只要碰上 一次重启，就能重新获得完整的宽限期。该值在 `postgresql.conf` 里改、reload 生效（上下文是 `sighup`），且只在检查点检查，所以最多会延迟一个 `checkpoint_timeout` 才生效。这也意味着把运行中的连接器暂停超过该时间再恢复，槽位可能已经失效。

```mermaid
flowchart TD
  A["槽位占住的 WAL 增长<br/>查看 pg_replication_slots"] --> B{"是否用 heartbeat.action.query<br/>为低流量库产生 WAL"}
  B -->|"是"| C["槽位持续前进<br/>catalog_xmin 固定被解除"]
  B -->|"否"| D{"PG 18+ 且设置了<br/>idle_replication_slot_timeout"}
  D -->|"是"| E["超过宽限期后 idle_timeout<br/>槽位失效 · 重新快照"]
  D -->|"否"| F{"是否设置<br/>max_slot_wal_keep_size"}
  F -->|"是"| G["超限后 wal_removed<br/>槽位失效 · 保护主库"]
  F -->|"否"| H["pg_wal 写满磁盘<br/>主库故障"]
  C --> I["监控 safe_wal_size · inactive_since<br/>备好重新快照手册"]
  E --> I
  G --> I
```

### 3.4 把三层放进同一份配置

```ini
# postgresql.conf —— 用 ALTER SYSTEM + pg_reload_conf() 生效（wal_level 仍需重启）
wal_level = logical
max_slot_wal_keep_size = '20GB'
idle_replication_slot_timeout = '3d'   # PostgreSQL 18+
checkpoint_timeout = '5min'            # 失效检查周期 —— 越短生效越快
```

```properties
# 连接器 —— 给槽位前进的理由，并在关闭时排空
heartbeat.interval.ms=10000
heartbeat.action.query=SELECT pg_logical_emit_message(false, 'heartbeat', now()::varchar)
message.prefix.exclude.list=heartbeat
status.update.interval.ms=10000
offset.flush.interval.ms=60000
database.shutdown.drain.timeout.ms=120000
```

Debezium 文档建议 `database.shutdown.drain.timeout.ms` 取 `offset.flush.interval.ms`（默认 60 秒）与 `status.update.interval.ms`（默认 10 秒）之和更长。默认 60 秒 + 10 秒再加上处理剩余变更的时间，取 120 秒比较稳妥。当 `lsn.flush.mode=manual` 时该选项会被忽略。

三层的分工是：**心跳**让槽位不停下来；**时间上限**防止停下来的槽位长期占住旧的 `catalog_xmin`；**大小上限**防止期间 WAL 撑爆磁盘。只设大小上限会漏掉低流量库的膨胀，只设时间上限会漏掉写入突增。两个都设才是关键。

## 4. Failover Slots 与近乎无停机的 `pg_upgrade`、快照策略

### 4.1 主库一切换槽位就没了 —— Failover Slots（PostgreSQL 17+）

逻辑槽位原本只在主库上。备库提升为主库后槽位不存在，连接器没有可以续上的位置，只能重新快照或丢失中间的变更。PostgreSQL 17 的**故障转移槽位（failover slots）**把以 `failover=true` 创建的逻辑槽位定期同步到备库，让提升后也能从同一 LSN 继续。

配置分布在主库、备库和连接器三处。

- **连接器**：`slot.failover=true`（Debezium 3.0.5+，只有连接 PostgreSQL 17+ 主库时才真正生效）。槽位由连接器自动创建，如果已有槽位需要重建才能带上该标志。
- **备库（`postgresql.conf`）**：用 `primary_slot_name` 指定物理槽位，设置 `hot_standby_feedback=on`、`sync_replication_slots=on`，并且在 `primary_conninfo` 中**包含 `dbname=`**。`dbname` 只用于槽位同步。
- **主库（`postgresql.conf`）**：`synchronized_standby_slots='standby_a'`（备库的物理槽位名）。逻辑 WAL 发送进程会等到备库确认收到 WAL，避免消费者跑在备库前面，导致提升后出现数据缺口。

```sql
-- 主库：确认槽位启用了 failover
SELECT slot_name, failover, synced, active, wal_status
FROM pg_replication_slots
WHERE slot_name = 'debezium_commerce';

-- 备库：提升前检查故障转移是否就绪
SELECT slot_name, (synced AND NOT temporary AND invalidation_reason IS NULL) AS failover_ready
FROM pg_replication_slots
WHERE slot_name = 'debezium_commerce';

-- 需要手动同步时（推荐自动 slotsync，手动仅用于测试和调试）
SELECT pg_sync_replication_slots();
```

```mermaid
sequenceDiagram
  participant P as 主库 (PG 17+)
  participant S as 备库
  participant D as Debezium 连接器
  D->>P: 用 slot.failover=true 逻辑槽位流式读取
  Note over S: primary_slot_name<br/>sync_replication_slots=on<br/>hot_standby_feedback=on · 含 dbname
  P->>S: WAL 流（物理槽位 standby_a）
  S->>S: slotsync 进程同步 failover 槽位
  Note over P: synchronized_standby_slots=standby_a<br/>消费者不能跑在备库前面
  Note over P: 主库故障
  S->>S: 提升（synced=true · 非临时槽位）
  D->>S: 把连接器 database.hostname 改到新主库
  S-->>D: 从同一 LSN 恢复流式读取
```

提升后的处置按 Debezium 文档的步骤来。**不要删除或重建槽位。** 先暂停连接器，确认槽位完好，再把连接目标主机改成新主库并恢复。备库上同步过来的槽位只有在提升前已经是持久状态（`synced=true`、`temporary=false`）才能用，提升时仍是临时槽位的会消失。养成在计划内切换前执行 `failover_ready` 检查的习惯。

PostgreSQL 19 让这套同步更好运维。`pg_sync_replication_slots()` 会对备库因缺少 WAL 还未能持久化的槽位自行重试，并且可以通过 `pg_stat_replication_slots.slotsync_skip_count`、`slotsync_last_skip` 和 `pg_replication_slots.slotsync_skip_reason`（`wal_not_flushed`、`wal_or_rows_removed`、`no_consistent_snapshot`、`slot_invalidated`）在 SQL 里看到跳过同步的原因，不必再去日志里找槽位同步悄悄落后的问题。

### 4.2 `pg_upgrade` 与逻辑槽位的保留

`pg_upgrade` **只有在旧集群是 17.0 及以上时**才会把逻辑槽位迁移到新集群；更早版本的槽位会被静默忽略。迁移条件在 PostgreSQL 文档中写得很清楚。

- 新集群的 `wal_level` 必须是 `replica` 或 `logical`。
- 新集群的 `max_replication_slots` 必须不小于旧集群的槽位数。
- 旧集群槽位使用的输出插件必须已安装在新可执行文件目录，并列入 `output_plugin_libraries`。
- **旧集群必须已把所有事务和逻辑解码消息投递（确认）给订阅方。** 如果还有槽位没追上的 WAL，会失败。
- 所有槽位都必须可用（`conflicting=false`，未失效）。
- 新集群不能有永久逻辑槽位（只允许临时槽位）。

按步骤整理如下。

1. **事前检查**：确认旧集群是 17.0 及以上、没有槽位失效（`conflicting=false`）、`output_plugin_libraries` 配置正确。
2. **准备 drain**：在连接器上开启 `database.shutdown.drain.timeout.ms`，等到所有槽位都追上 WAL。
3. **正常停止连接器**：让 Kafka Connect 提交偏移后正常退出。保留槽位（不要使用 `slot.drop.on.stop`）。
4. **执行 `pg_upgrade`**：用 `--link` 或 `--copy` 完成升级并启动新集群。
5. **验证与恢复**：在新集群查看 `pg_replication_slots` 中的槽位和 LSN，再恢复连接器。主机变了就重新登记连接信息。

在这个流程里，Debezium 3.8 的 `database.shutdown.drain.timeout.ms` 起作用。即使服务器在 fast shutdown 时切断了普通连接，连接器仍会在限定时间内继续读复制流，确认剩余变更并确认最后处理的提交 LSN。时间要大于 `offset.flush.interval.ms`（60 秒）+ `status.update.interval.ms`（10 秒）+ 处理剩余变更的时间。不过**升级时不要用删除槽位的选项（`slot.drop.on.stop`）**，Debezium 文档明确说它只用于测试。PostgreSQL 19 还把 `pg_upgrade` 的「槽位是否追上」检查优化为每个数据库只看最落后的一个槽位，槽位多的集群检查时间因此缩短。升级前后的备份与 PITR 时机见 [PostgreSQL 备份、PITR 与 DR 设计](/zh/posts/postgresql-backup-pitr-dr-design/)，PostgreSQL 19 的完整变化见 [PostgreSQL 19](/zh/posts/postgresql-19/)。

### 4.3 快照策略 —— `snapshot.mode` 与增量快照信号

`snapshot.mode` 决定连接器何时读取整张表。看错默认值，每次重启都会把同样的行再堆进主题。

| `snapshot.mode` | 何时做快照 | 使用场景 |
|---|---|---|
| `initial`（默认） | 没有偏移时做一次 | 首次上线。之后重启从已存 LSN 继续流式读取 |
| `initial_only` | 做一次快照后停止，不流式读取 | 仅初始加载（例如 Debezium Engine） |
| `no_data` | 不做快照。没有偏移时从槽位创建时刻开始流式读取 | 只在确信关注的数据都还在 WAL 里时使用。无法回补新表的过往数据 |
| `when_needed` | 没有偏移，或已存 LSN 在服务器上已找不到 | 槽位失效或 LSN 丢失后的恢复 |
| `always` | 每次启动都做全量快照 | **绝不能当生产默认值。** 每次重启都会把旧行以 `op=r` 再发一遍 |

`always` 的陷阱不只是重复。每次重启都要重读大表，期间流式读取落后；如果 outbox 表也在快照里，已经发布过的事件会再次发出（5.3 节）。需要回补新表的过往数据时，用**增量快照信号**而不是 `always`。

```sql
-- 信号表：id、type、data 三列是基础形态
CREATE TABLE public.debezium_signal (
    id   varchar(42) PRIMARY KEY,
    type varchar(32) NOT NULL,
    data varchar(2048)
);

-- 不停流式读取，重新读取 orders 的历史数据
INSERT INTO public.debezium_signal (id, type, data)
VALUES ('backfill-orders-20261222', 'execute-snapshot',
        '{"data-collections": ["public.orders"], "type": "incremental"}');
```

信号表要包含在发布里，连接器设置 `signal.data.collection=public.debezium_signal`（默认通道 `signal.enabled.channels=source`）。在 3.8 中，`signal.data.collection` 会在配置校验阶段检查，并在启动时报告表是否存在、格式是否正确、经过列过滤后是否仍至少有三列（dbz#2633）。不过 `signal.data.collection.validation.enabled` 默认是 `false`，想强制校验就要设为 `true`。信号表和普通表一样会产生变更事件，所以要么不放进 `table.include.list`，要么让消费者和 SMT 忽略它。

## 5. Outbox EventRouter SMT 实战配置与常见陷阱

### 5.1 EventRouter 做什么，以及默认列

**Transactional Outbox 模式**把业务数据和要发布的事件写在同一个数据库事务里，再通过 CDC 把 outbox 表流出去，从根源上消除「数据库已提交但事件没发出」的间隙。Debezium 的 `io.debezium.transforms.outbox.EventRouter` SMT 把 outbox 的一行变成一条 Kafka 消息。默认表结构和选项如下。

| outbox 列（默认） | SMT 选项 | 作用 |
|---|---|---|
| `id` | `table.field.event.id` | 事件标识写进消息头 `id`，作为消费者的去重键 |
| `aggregateid` | `table.field.event.key` | 成为消息**键**。同键进同一分区，顺序得以保持 |
| `aggregatetype` | `route.by.field` | 成为主题名的一部分 |
| `type` | 通过 `table.fields.additional.placement` 放进消息头/信封 | 事件类型（例如 `OrderCreated`） |
| `payload` | `table.field.event.payload` | 消息值。默认是 JSON 字符串，开启展开选项后是 JSON 对象 |

主题名来自 `route.topic.replacement` 的默认值 `outbox.event.${routedByValue}`，其中 `${routedByValue}` 被替换成 `aggregatetype` 的值。`aggregatetype` 为 `order` 就发到 `outbox.event.order`。`table.expand.json.payload=true` 把被转义的 JSON 字符串展开成真正的 JSON，同时建议把 `value.converter` 设为 `JsonConverter` 并设置 `value.converter.schemas.enable=false`。

### 5.2 实战配置 —— 用 predicate 只作用于 outbox

连接器会把 outbox 之外的其他表、心跳和逻辑消息事件送进同一条 SMT 管道。全局开启 EventRouter 会让它去转换非 outbox 形状的记录，导致报错或静默丢失。一定要用 **predicate 限制到 outbox 主题**。

```properties
# 只对 outbox 表应用 EventRouter
transforms=outbox
transforms.outbox.type=io.debezium.transforms.outbox.EventRouter
transforms.outbox.predicate=isOutbox
transforms.outbox.route.by.field=aggregatetype
transforms.outbox.route.topic.replacement=outbox.event.${routedByValue}
transforms.outbox.table.field.event.id=id
transforms.outbox.table.field.event.key=aggregateid
transforms.outbox.table.field.event.payload=payload
transforms.outbox.table.expand.json.payload=true
transforms.outbox.table.fields.additional.placement=type:header:eventType,occurred_at:header:occurredAt,traceparent:header:traceparent
transforms.outbox.table.op.invalid.behavior=fatal
transforms.outbox.table.field.additional.missing=fatal

predicates=isOutbox
predicates.isOutbox.type=io.debezium.transforms.predicates.TopicNameMatches
predicates.isOutbox.pattern=.*\.outbox

value.converter=org.apache.kafka.connect.json.JsonConverter
value.converter.schemas.enable=false
```

predicate 的 `pattern` 匹配转换前记录的主题名（默认的 `topic.prefix.schema.table`，例如 `commerce.public.outbox`）。`table.fields.additional.placement=列:位置[:别名]` 的位置可以是 `header`、`envelope`、`partition`。放进 `envelope` 的字段会让消息值从单纯的 payload 变成包裹 `payload` 和附加字段的信封，因此要先和消费者约定契约。`source.lsn` 和 `txId` 默认不会带进消息，如果需要顺序追踪或追踪上下文传播，就要像上面那样把 `occurred_at`、`traceparent` 这样的**列放在 outbox 表里**再发到消息头。

### 5.3 常见陷阱 —— 删除、更新、快照重发

```mermaid
sequenceDiagram
  participant A as 订单服务
  participant P as PostgreSQL
  participant D as Debezium + EventRouter
  participant K as Kafka
  participant C as 消费者
  A->>P: BEGIN
  A->>P: INSERT orders
  A->>P: INSERT outbox (type OrderCreated)
  A->>P: COMMIT
  P-->>D: WAL 流 (public.outbox)
  D->>D: 检查 predicate 后做 EventRouter 转换
  D->>K: outbox.event.order (key 为 aggregateid)
  Note over K: 头 id · eventType / 值为 payload JSON
  K-->>C: 按分区顺序投递
  C->>C: 收件箱 INSERT ON CONFLICT DO NOTHING
```

- **`DELETE` 会被自动过滤。** 清理 outbox 时删除行不会产生事件，默认也不会产生 tombstone（`route.tombstone.on.empty.payload=false`）。清理更适合用分区 `DROP`，分区 DDL 不是行事件，不会进入 CDC。
- **`UPDATE` 不会变成事件。** `table.op.invalid.behavior` 默认 `warn` 只记日志然后跳过，`error` 只记录，`fatal` 会停止连接器。生产上建议设为 `fatal`，让误改 outbox 的代码尽早暴露。这也意味着不能和轮询中继在同一张表上用 `UPDATE published_at` 的方式混用。
- **快照（`op=r`）会通过。** EventRouter 会把快照行也当事件重新发布。使用 `snapshot.mode=always`、重新快照、增量快照或新连接器的首次快照时，只要 outbox 里还留着旧行，已经发过的事件就会再发一次。重新快照前先用 `DROP` 清掉过期的分区，或者把 outbox 拆到单独连接器、排除在快照之外。
- **心跳和消息事件在 predicate 之外。** 用 predicate 挡住 `pg_logical_emit_message` 产生的 `op=m` 消息（`<topic.prefix>.message`）和 `__debezium-heartbeat.<topic.prefix>` 心跳进入 EventRouter。再配合 `message.prefix.exclude.list=heartbeat` 让主题更干净。
- **消费者仍然要能承受至少一次投递。** 把消息头 `id` 设为消费者收件箱表的主键，在同一事务里用 `INSERT ... ON CONFLICT DO NOTHING` 处理。对顺序敏感的聚合依赖 `aggregateid` 键的分区顺序；服务间补偿与跨服务流程见[Saga 模式与分布式事务设计](/zh/posts/saga-pattern-distributed-transaction-design/)。HTTP 重试造成的重复属于另一层，见 [API 幂等键实战设计](/zh/posts/idempotency-key-design/)。

```sql
-- 分区 outbox：分区键必须包含在主键里
CREATE TABLE public.outbox (
    id            uuid        NOT NULL,
    aggregatetype varchar(64) NOT NULL,
    aggregateid   varchar(128) NOT NULL,
    type          varchar(128) NOT NULL,
    payload       jsonb       NOT NULL,
    occurred_at   timestamptz NOT NULL,
    traceparent   text,
    created_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);
```

`traceparent` 列是把已经写进 outbox 的追踪上下文搬到 Kafka 消息头的位置，做法见 [OpenTelemetry 分布式追踪实战设计](/zh/posts/opentelemetry-distributed-tracing-design/)。分区的创建与清理周期见 [PostgreSQL 分区与保留期设计](/zh/posts/postgresql-partitioning-retention-design/)。

## 6. 运维监控 SQL、故障处置手册与上线前检查清单

### 6.1 查看槽位与 WAL 的 SQL

仪表盘上为每个槽位放四项：**剩余 WAL（`safe_wal_size`）**、**空闲时间（`inactive_since`）**、**`wal_status` / `invalidation_reason`**、**连接器延迟（`confirmed_flush_lsn` 与当前 LSN 的差）**。

```sql
-- 一眼看清逻辑槽位状态
SELECT
    slot_name,
    active,
    wal_status,
    safe_wal_size,
    pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn))          AS retained_wal,
    pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), confirmed_flush_lsn))  AS unconsumed_wal,
    inactive_since,
    now() - inactive_since                                AS idle_for,
    invalidation_reason,
    failover,
    synced
FROM pg_replication_slots
WHERE slot_type = 'logical'
ORDER BY pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn) DESC NULLS LAST;
```

```sql
-- pg_wal 目录大小与文件数
SELECT count(*) AS wal_files, pg_size_pretty(sum(size)) AS wal_total
FROM pg_ls_waldir();

-- 每个槽位的解码工作量（PG 14+，spill 太大说明解码超出内存）
SELECT slot_name, total_txns, total_bytes, spill_txns, spill_count,
       pg_size_pretty(spill_bytes) AS spilled
FROM pg_stat_replication_slots;
```

告警阈值因团队而异，但至少要把这些设成通知：`wal_status` 为 `unreserved` 或 `invalidation_reason` 不为 `NULL` 时立即告警；`safe_wal_size` 低于阈值（例如 5GB）时警告；本应在运行的槽位 `inactive_since` 超过 5 分钟时警告；`unconsumed_wal` 持续增长时警告。`pg_wal` 占用的磁盘使用率也要一起看。Debezium 侧要看 Kafka Connect 的连接器 `state`（`RUNNING`/`FAILED`）和任务 `trace`。3.8 修复了失效槽位伪装成 `RUNNING` 的问题，但「RUNNING 却没有事件」仍然是独立的信号。

### 6.2 故障处置手册

| 症状 | 原因 | 处置 |
|---|---|---|
| `wal_status=unreserved`、`safe_wal_size` 急降 | 连接器延迟或停止、低流量库、快照过长 | 检查连接器状态和 `heartbeat.action.query`。失效迫近时先制定重新快照计划 |
| `invalidation_reason=wal_removed` / `idle_timeout` | 超过大小或时间上限 | 槽位已不可用。用 `pg_drop_replication_slot()` 删除，再以 `snapshot.mode=when_needed` 重启连接器，或重置偏移做新快照。期间的变更会再次进入主题，要接受消费者重复 |
| 槽位 `lost` 但连接器一直重试 | 3.7 及更早版本的无限重试 | 升到 3.8 后任务会显式失败。删除槽位并重新快照 |
| `pg_wal` 快写满磁盘 | 未设上限、槽位被遗弃 | 在 `pg_replication_slots` 里找到肇事槽位并 `pg_drop_replication_slot()`，紧急时扩容磁盘，之后设置 `max_slot_wal_keep_size` |
| 启动时提示槽位/偏移不一致 | 手动 `pg_replication_slot_advance()`、`lsn.flush.mode=connector_and_driver`、槽位重建、偏移丢失 | 检查 `offset.mismatch.strategy`。目的是发现数据丢失用 `trust_offset`，信任槽位用 `trust_slot`/`trust_greater_lsn` |
| 连接器 `RUNNING` 却没有事件 | 表不在发布里、`table.include.list` 不一致、`REPLICA IDENTITY` 问题、未设心跳 | 用 `pg_publication_tables` 检查发布内容，查看槽位 `active`、`confirmed_flush_lsn` 和连接器日志 |
| 流突然中断 | 主库故障后提升 | 检查提升后的服务器上槽位是否为 `synced=true` 且非临时。有就只改主机继续；没有就重新快照 |
| 升级后连接器失败 | `pg_upgrade` 没能迁移槽位（旧集群低于 17、未追上、缺 `output_plugin_libraries`） | 检查槽位状态，新建槽位并重新快照。重试前再对照 4.2 节的条件 |

主库故障的恢复顺序再理一遍：先暂停连接器，在提升后的集群查 `pg_replication_slots`，看有没有 `failover=true`、`synced=true`、`temporary=false`、`invalidation_reason IS NULL` 的槽位。有就把连接器的 `database.hostname` 改到新主库再恢复；如果同步槽位是临时的，提升时已消失，就用 `when_needed` 或增量快照追上来。读写分离和 PgBouncer 连接池的配置见[读写分离与 PgBouncer 实战设计](/zh/posts/database-read-write-split-pgbouncer-design/)。

### 6.3 上线前检查清单

- [ ] 主库设置 `wal_level=logical`。有备库时不要依赖 PG 19 的 `effective_wal_level` 自动切换。
- [ ] `max_wal_senders`、`max_replication_slots` 按备库、连接器和替换余量来算。
- [ ] 专用复制账号授予 `REPLICATION`、`SELECT` 和 `pg_logical_emit_message` 执行权限。发布预先建好并以 `publication.autocreate.mode=disabled` 启动。
- [ ] 显式设置 `plugin.name=pgoutput`（默认是 `decoderbufs`）。
- [ ] 每个连接器的 `slot.name` 唯一，并保持 `slot.drop.on.stop=false`。
- [ ] `max_slot_wal_keep_size` 设得小于磁盘余量，PG 18+ 还要设置 `idle_replication_slot_timeout`。把「两者都只在检查点失效」「服务器重启会重置空闲时钟」同步给团队。
- [ ] `heartbeat.interval.ms` 与 `heartbeat.action.query` 一起设置：`pg_logical_emit_message`（PG 14+、pgoutput）或已加入发布的心跳表。
- [ ] 确定心跳与消息主题（`__debezium-heartbeat.<topic.prefix>`、`<topic.prefix>.message`）的保留与过滤策略。
- [ ] 确认 `status.update.interval.ms` 和 `offset.flush.interval.ms`，把 `database.shutdown.drain.timeout.ms` 设得比两者之和更长。`lsn.flush.mode=manual` 时 drain 会被忽略。
- [ ] 记录 `lsn.flush.mode` 与 `offset.mismatch.strategy`。使用 `connector_and_driver` 时要确认信任槽位的前提（`trust_slot`/`trust_greater_lsn`）。
- [ ] PG 17+ 上配置 `slot.failover=true`、备库的 `sync_replication_slots=on`、`hot_standby_feedback=on`、`primary_slot_name`、`primary_conninfo` 里的 `dbname`，以及主库的 `synchronized_standby_slots`，切换前用 `failover_ready` 检查。
- [ ] `pg_upgrade` 前确认旧集群 17.0+、槽位已追上、`output_plugin_libraries`、没有失效槽位、新集群没有永久槽位。
- [ ] `snapshot.mode` 默认保持 `initial`，不使用 `always`。新表和回填用信号表的增量快照并验证。
- [ ] EventRouter 加上 predicate（`TopicNameMatches`），确认 `table.expand.json.payload=true`、`JsonConverter`、`schemas.enable=false`、`table.op.invalid.behavior=fatal`。
- [ ] 重新快照前删除过期的 outbox 分区防止重发。在 outbox 中保留 `occurred_at`、`traceparent` 等排序与追踪列。
- [ ] 监控：为 `wal_status`、`safe_wal_size`、`inactive_since`、`invalidation_reason`、`unconsumed_wal`、`pg_wal` 大小、连接器/任务状态设置告警。
- [ ] 升级到 Debezium 3.8 前，在预发环境确认 `ENUM` 数组模式、`VARBIT(1)`→BYTES、JDBC 42.7.15 的 `ssl`/`sslmode` 变更。
- [ ] 消费者按至少一次投递的前提，用消息头 `id` 做收件箱去重。

---

CDC 上手容易，因为 PostgreSQL 本来就在写它要读的 WAL；而生产上能否稳定，取决于**对槽位这个持久承诺的管理程度**。用心跳给槽位前进的理由，用时间和大小两个上限保护主库，用 PG 17+ 故障转移槽位和 3.8 的 drain 选项跨过切换与升级，用 predicate 和快照清理防止 outbox 重发。这四样齐了，Debezium 3.8 在 PostgreSQL 15–19 上就是一条可预期的事件管道。此后的消费侧用收件箱和幂等性、补偿流程用 Saga 模式接着设计即可。
