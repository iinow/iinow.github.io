---
layout: post
title: "事务性发件箱（Transactional Outbox）实战设计 — 从双写问题到 SKIP LOCKED 轮询、Debezium CDC 与分区清理"
summary: "订单已经提交、事件却消失了——事务性发件箱把这个问题变成「只写一个存储」。本文用 PostgreSQL 的范围分区表、部分索引、基于 FOR UPDATE SKIP LOCKED 的轮询中继，以及 Debezium 3.7.1.Final 的 EventRouter CDC，给出两条完整设计路线。涵盖同一聚合根的顺序保证、毒消息与 DLQ、至少一次投递后的消费者幂等、复制槽 WAL 堆积与用分区 DROP 代替 DELETE 的清理方式。"
image: /img/og/transactional-outbox-pattern-zh.png
image_alt: "事务性发件箱（Transactional Outbox）实战设计 — 从双写问题到 SKIP LOCKED 轮询、Debezium CDC 与分区清理"
category: 开发
lang: zh
ref: transactional-outbox-pattern
permalink: /zh/posts/transactional-outbox-pattern/
---

<dl class="facts">
  <div><dt>轮询批次</dt><dd>200<small> 条</small></dd></div>
  <div><dt>投递保证</dt><dd>至少一次</dd></div>
  <div><dt>CDC 基准版</dt><dd>3.7.1<small>.Final</small></dd></div>
  <div><dt>清理方式</dt><dd>DROP<small> PARTITION</small></dd></div>
</dl>

## 当一个操作要写两个存储

假设只有一个订单 API。它把订单写进 `orders` 表，同时还要向 Kafka 发一条事件，告诉其他服务这件事发生了。

```java
orderRepository.save(order);              // 1. 提交数据库
kafkaTemplate.send("order-created", ev);  // 2. 发往消息中间件
```

这两行之间永远有缝隙，而哪一步失败，就会产生不同种类的谎言。

- **1 成功、2 失败**：订单在，事件没了。库存、配送、结算服务永远不会知道这张订单，除非有人翻日志手工补发。
- **2 成功、1 失败**：世界上多了一条「订单已创建」的事件，但订单并不存在。消费者查不到订单而报错，更糟的是它自己去创建订单。

还有第三种情况：**两步都成功，只是响应丢了**，客户端重试，事件就发了两遍。

这就是双写（Dual Write）问题。直觉是上分布式事务（2PC），但即便消息中间件支持 XA，2PC 也会在整个提交期间抓住参与者，协调者一挂，参与者就锁死在那里。为了几笔支付引入它并不划算。

答案在于换个方向：**不要写两处，只写一处。** 把业务数据变更和「必须发这条事件」这个事实放进**同一个本地事务**，消息中间件的发送交给提交之后的另一个进程。原子性由数据库保证，发送失败由重试吸收。

```mermaid
flowchart LR
  subgraph DW["双写 · 两个存储"]
    A1["数据库提交成功"] --> A2["发往消息中间件"]
    A2 -. "发送失败" .-> A3["事件丢失<br/>只剩订单"]
    A4["发送成功"] --> A5["数据库提交"]
    A5 -. "提交失败" .-> A6["幽灵事件<br/>订单并不存在"]
  end
  subgraph OB["Outbox · 一个存储"]
    B1["业务数据变更"] --> B2["同一事务内 INSERT outbox"]
    B2 --> B3["提交（原子）"]
    B3 --> B4["中继在提交后发送"]
    B4 --> B5["至少一次投递 + 重试"]
  end
```

本文把那个「另一个进程」设计成两种形态：应用内的**轮询中继**，以及读取 WAL 的 **Debezium CDC**。两者的表结构不同，获得顺序保证的方式也不同。最后给出选择标准。

## 1. 表设计 —— 分区与部分索引

Outbox 表是一个**队列**：每秒进几百行，超过保留期的数据必须整体消失。在 PostgreSQL 里同时满足这两点的结构是分区表。

```sql
CREATE TABLE outbox (
    id             uuid        NOT NULL,
    aggregate_type text        NOT NULL,   -- order, payment, shipment
    aggregate_id   text        NOT NULL,   -- 顺序的单位
    event_type     text        NOT NULL,   -- OrderCreated, OrderCancelled
    payload        jsonb       NOT NULL,
    headers        jsonb       NOT NULL DEFAULT '{}'::jsonb,
    created_at     timestamptz NOT NULL DEFAULT now(),
    available_at   timestamptz NOT NULL DEFAULT now(),   -- 退避后的重试时间
    attempts       smallint    NOT NULL DEFAULT 0,
    locked_until   timestamptz,                          -- 中继持有的租约
    delivered_at   timestamptz,
    last_error     text,
    PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);

-- 按周分区，旧分区整体 DROP 掉
CREATE TABLE outbox_2026w48 PARTITION OF outbox
    FOR VALUES FROM ('2026-11-23') TO ('2026-11-30');

-- 只包含未投递行的部分索引
CREATE INDEX outbox_pending_idx ON outbox (created_at)
    WHERE delivered_at IS NULL;

-- 用于维护同一聚合根的顺序
CREATE INDEX outbox_aggregate_idx ON outbox (aggregate_id, created_at)
    WHERE delivered_at IS NULL;
```

有五点需要强调。

**主键里为什么有 `created_at`。** PostgreSQL 要求分区表的唯一约束必须包含分区键。只写 `PRIMARY KEY (id)` 会报 `there is no unique constraint matching given keys for referenced table`。所以主键是 `(id, created_at)`，中继定位行时也要同时用这两个值。`id` 用 UUID v7 这类时间有序的值，索引局部性更好。

**部分索引是性能的关键。** Outbox 里绝大多数行已经投递完成。全量索引要把这些死行也装进去，批次查询还得在里面翻找活着的 0.01%。把 `WHERE delivered_at IS NULL` 写进索引定义，索引大小就与**当前积压量**成正比：稳态只有几 MB，真正堵住的时候才会变大。

**用 `DROP TABLE` 而不是 `DELETE`。** 删除已投递的行会堆积死元组，`VACUUM` 必须跟上。每秒几百行时 vacuum 永远追不上。删分区只是删文件，不需要清理元组。一个按保留期（比如 7 天）丢弃旧分区的任务就完成了全部清理。

**`locked_until` 是租约。** 领走批次的中继在发送途中挂掉，这些行会永远被占着。`locked_until` 过期之后，其他中继可以重新领走。

**`available_at` 是退避。** 失败的行如果立刻被重新领走，一条毒消息就会让整个批次一直失败。把下次尝试时间写在行上，之前跳过它。

> 使用分区也意味着**查询必须带上 `created_at` 条件**。没有它，分区裁剪不会发生，每次都要扫所有分区。批次查询请写明范围，例如 `delivered_at IS NULL AND created_at >= now() - interval '7 days'`。

## 2. 中继方案一 —— 轮询 + `FOR UPDATE SKIP LOCKED`

最省事的做法：应用里放一个调度器，用短事务领走一批，然后发送。

核心是 **`SKIP LOCKED`**。只用 `FOR UPDATE` 时，第二个中继会在第一个中继锁住的行上**等待**。一批 200 条处理期间，其他实例什么也做不了，加实例只会加等待。`SKIP LOCKED` 跳过被锁的行，从下一行开始取。一个关键字就把表变成了多个中继可以无争用地分享的工作队列。

```sql
WITH batch AS (
    SELECT id, created_at
      FROM outbox
     WHERE delivered_at IS NULL
       AND available_at <= now()
       AND (locked_until IS NULL OR locked_until < now())
       AND created_at >= now() - interval '7 days'
     ORDER BY created_at
     LIMIT 200
       FOR UPDATE SKIP LOCKED
)
UPDATE outbox o
   SET locked_until = now() + interval '60 seconds',
       attempts     = o.attempts + 1
  FROM batch b
 WHERE o.id = b.id AND o.created_at = b.created_at
RETURNING o.id, o.created_at, o.aggregate_type, o.aggregate_id,
          o.event_type, o.payload, o.headers, o.attempts;
```

一条语句完成「领取 + 标记租约 + 增加尝试次数」。提交之后行锁释放，其他中继靠 `locked_until` 跳过这些行。

发送和标记在事务之外完成。**绝对不要在一个事务里发送**——事件已经到了中间件，数据库却回滚，就会出现幽灵事件，也就是我们想消灭的那个问题。

```java
@Component
public class OutboxPoller {

    private static final int BATCH = 200;
    private static final int MAX_ATTEMPTS = 10;

    private final JdbcClient jdbc;
    private final KafkaTemplate<String, String> kafka;

    @Scheduled(fixedDelayString = "${outbox.poll-interval:500}")
    public void poll() {
        var rows = jdbc.sql("""
                WITH batch AS (
                    SELECT id, created_at
                      FROM outbox
                     WHERE delivered_at IS NULL
                       AND available_at <= now()
                       AND (locked_until IS NULL OR locked_until < now())
                       AND created_at >= now() - interval '7 days'
                     ORDER BY aggregate_id, created_at
                     LIMIT :limit
                       FOR UPDATE SKIP LOCKED
                )
                UPDATE outbox o
                   SET locked_until = now() + interval '60 seconds',
                       attempts     = o.attempts + 1
                  FROM batch b
                 WHERE o.id = b.id AND o.created_at = b.created_at
                RETURNING o.id, o.created_at, o.aggregate_type, o.aggregate_id,
                          o.event_type, o.payload::text AS payload, o.headers::text AS headers,
                          o.attempts
                """)
            .param("limit", BATCH)
            .query(OutboxRow.class)
            .list();

        String currentAggregate = null;
        for (OutboxRow row : rows) {
            // 同一聚合根的前一条事件失败了，后面的就先不发
            if (row.aggregateId().equals(currentAggregate)) break;

            try {
                var record = new ProducerRecord<>(
                        "outbox.event." + row.aggregateType(),
                        row.aggregateId(),                       // 分区键 = 顺序单位
                        row.payload());
                record.headers().add("id", row.id().toString().getBytes(StandardCharsets.UTF_8));
                record.headers().add("type", row.eventType().getBytes(StandardCharsets.UTF_8));
                kafka.send(record).get(5, TimeUnit.SECONDS);      // 等到 acks=all

                jdbc.sql("UPDATE outbox SET delivered_at = now(), last_error = NULL " +
                         "WHERE id = :id AND created_at = :createdAt")
                    .param("id", row.id()).param("createdAt", row.createdAt())
                    .update();
            } catch (Exception e) {
                backoffOrPark(row, e);
                currentAggregate = row.aggregateId();             // 这个聚合根到此为止
            }
        }
    }

    private void backoffOrPark(OutboxRow row, Exception e) {
        if (row.attempts() >= MAX_ATTEMPTS) {
            jdbc.sql("""
                    UPDATE outbox
                       SET delivered_at = NULL, locked_until = NULL,
                           last_error = :err, available_at = 'infinity'
                     WHERE id = :id AND created_at = :createdAt
                    """)
                .param("err", abbreviate(e)).param("id", row.id()).param("createdAt", row.createdAt())
                .update();
            return;
        }
        jdbc.sql("""
                UPDATE outbox
                   SET locked_until = NULL,
                       available_at = now() + (interval '1 second' * power(2, attempts))
                                      + (random() * interval '1 second'),
                       last_error = :err
                 WHERE id = :id AND created_at = :createdAt
                """)
            .param("err", abbreviate(e)).param("id", row.id()).param("createdAt", row.createdAt())
            .update();
    }
}
```

整体流程如下。

```mermaid
sequenceDiagram
  autonumber
  participant R as 中继实例
  participant P as PostgreSQL
  participant K as Kafka
  R->>P: 领取批次（FOR UPDATE SKIP LOCKED）
  P-->>R: 200 条 + locked_until 60 秒，提交
  loop 批次中的每条事件
    R->>K: produce（key 是 aggregate_id）
    K-->>R: acks all 确认
    R->>P: UPDATE outbox SET delivered_at = now()
  end
  Note over R,P: 在 ack 与标记之间挂掉，下个周期同一条事件会再发一次
  Note over R,K: 所以 Outbox 是至少一次投递
```

如果把顺序倒过来——先标记再发送——就会出现相反的故障：发送前挂掉，**事件永远消失**，正是 Outbox 要防的事。所以顺序必须是**发送、确认、标记**，代价是重复。重复可以由消费者消掉（后面讲），丢失消不掉。

### 同一聚合根的顺序

`ORDER BY aggregate_id, created_at` 加 `break` 是保持顺序最便宜的办法。批次按聚合根排好了序，某个聚合根的某条事件失败时，它后面的就推到下个周期，不会越过失败的那条。

这里有个陷阱：**`created_at` 是事务开始时间（`now()`）**。事务 A 在 10:00:00 开始、10:00:05 提交，事务 B 在 10:00:01 开始、10:00:02 提交，那么 B 的事件先落库，但 A 的 `created_at` 更早。两个事务同时改同一个聚合根时，轮询可能把顺序**发反**。

现实中的三种应对：

1. **按聚合根串行化**：同一订单的变更一次只在一个事务里处理（悲观锁，或按 key 分片的队列）。从源头消掉顺序问题。
2. **版本字段**：在 `payload` 里放 `aggregate_version`，消费者丢弃「比当前版本旧」的事件。顺序颠倒了，最终状态还是对的。
3. **分桶**：用 `hashtext(aggregate_id) % N = worker_idx` 把聚合根固定分配给 N 台中继。每个实例只处理自己的桶，同一聚合根不会同时从两台中继发出。代价是扩缩容时需要重排桶。

```sql
-- 只选 3 台中第 1 台负责的聚合根
AND hashtext(aggregate_id) % 3 = 1
```

## 3. 毒消息与 DLQ

失败要分成两类。**暂时性失败**（中间件选主、超时）重试就能过。**永久性失败**（记录超过中间件的 `max.message.bytes`、序列化错误）试多少次都一样。不区分这两者，一条毒消息就会把中继永远卡住。

- 在行上放 `attempts`，每次尝试加一。
- 失败时用指数退避推迟 `available_at`（上面代码里是 `2^attempts` 秒加抖动）。
- 超过上限（比如 10 次）就设 **`available_at = 'infinity'`** 隔离并告警。它从此退出正常的批次查询，修好原因后有人把 `available_at = now()` 改回来就又开始流动。

也有团队单独建 DLQ 表。好处是能把隔离的消息列出来逐条重投，坏处是表变两张、事务边界多一个。建议先**在同一张表上用 `available_at = 'infinity'`**，等手工重处理变成日常再拆表。

消息的生命周期可以用一张状态图讲完。

```mermaid
stateDiagram-v2
  state "等待" as PENDING
  state "发送中" as CLAIMED
  state "已投递" as DELIVERED
  state "退避等待" as BACKOFF
  state "隔离 (DLQ)" as DEAD
  [*] --> PENDING: 与业务变更同一提交
  PENDING --> CLAIMED: SKIP LOCKED 领取批次
  CLAIMED --> DELIVERED: 中间件确认 + delivered_at
  CLAIMED --> BACKOFF: 发送失败
  BACKOFF --> CLAIMED: 到达 available_at
  BACKOFF --> DEAD: attempts 超出上限
  DEAD --> PENDING: 修复原因后人工重投
  DELIVERED --> [*]: 保留期过后分区 DROP
```

## 4. 中继方案二 —— Debezium CDC 的 EventRouter

轮询简单，但要付出**不停扫表**的代价：流量低时延迟等于轮询间隔，流量高时批次 `UPDATE` 又给索引压力。把这部分工作搬出数据库的办法就是 CDC。Debezium 读取 PostgreSQL 已经写进 WAL 的变更，流到 Kafka。不需要中继代码，不需要 `delivered_at` 标记，也不需要 `UPDATE`。

数据库侧准备三件事。

```sql
-- 1. 开启逻辑解码（需要重启）
ALTER SYSTEM SET wal_level = 'logical';
-- postgresql.conf 里的 max_replication_slots、max_wal_senders 也要留足

-- 2. 把 outbox 表登记为发布对象
CREATE PUBLICATION iinow_outbox_pub FOR TABLE outbox;

-- 3. 给 Debezium 角色复制权限与读取权限
ALTER ROLE debezium WITH REPLICATION;
GRANT SELECT ON outbox TO debezium;
```

Outbox 表要使用 EventRouter 期望的默认列名。名字不同可以用 SMT 选项映射，但一开始跟着默认走，文档和示例就能直接照抄。

```sql
CREATE TABLE outbox (
    id            uuid         NOT NULL,
    aggregatetype varchar(255) NOT NULL,   -- 主题名片段
    aggregateid   varchar(255) NOT NULL,   -- 消息键 = 分区键
    type          varchar(255) NOT NULL,   -- 事件类型
    payload       jsonb,
    created_at    timestamptz  NOT NULL DEFAULT now()
) PARTITION BY RANGE (created_at);
```

连接器配置如下。

```properties
connector.class=io.debezium.connector.postgresql.PostgresConnector
plugin.name=pgoutput
slot.name=iinow_outbox
publication.name=iinow_outbox_pub
table.include.list=public.outbox

# 只对 outbox 表应用转换
transforms=outbox
transforms.outbox.type=io.debezium.transforms.outbox.EventRouter
transforms.outbox.route.by.field=aggregatetype
transforms.outbox.route.topic.replacement=outbox.event.${routedByValue}
transforms.outbox.table.expand.json.payload=true

# 别让复制槽一直占着 WAL
heartbeat.interval.ms=30000
heartbeat.action.query=SELECT pg_logical_emit_message(false, 'outbox_heartbeat', now()::varchar)
```

逐项拆开看：`aggregatetype` 为 `order` 的行进入 `outbox.event.order` 主题，`payment` 进入 `outbox.event.payment`（`route.topic.replacement` 里的 `${routedByValue}` 会被 `route.by.field` 的值替换）。`aggregateid` 成为 **Kafka 消息键**，键相同就进同一分区，同一订单的事件顺序自然保持。`id` 进入消息头，成为消费者的去重键。`table.expand.json.payload=false`（默认）时 `payload` 会作为**被转义的 JSON 字符串**发出，消费者还要解析一次；设为 `true` 则发出真正的 JSON 对象。

```mermaid
sequenceDiagram
  autonumber
  participant A as 订单服务
  participant P as PostgreSQL
  participant D as Debezium 连接器
  participant K as Kafka
  participant C as 消费者
  A->>P: BEGIN
  A->>P: INSERT orders
  A->>P: INSERT outbox (aggregatetype=order)
  A->>P: COMMIT
  P-->>D: WAL 流（pgoutput）
  D->>D: EventRouter SMT 转换
  D->>K: outbox.event.order（key 是 aggregateid）
  K-->>C: 按分区顺序投递
```

这里与轮询设计分道扬镳的是**清理**。EventRouter 会自动过滤 `DELETE` 事件，而 `UPDATE` 在默认配置下只打一条警告然后忽略（`table.op.invalid.behavior`）。Outbox 表被当成**只追加的队列**。因此「标记已投递再删除」的形态并不匹配。清理依然是**分区 `DROP`**：DDL 不产生行事件，CDC 路径上什么也不会流出。

## 5. 如何在两者之间选择

| | 轮询 + `SKIP LOCKED` | Debezium CDC + EventRouter |
|---|---|---|
| 延迟 | 轮询间隔（通常 200ms~2s） | 数十到数百 ms（WAL 流式） |
| 数据库负载 | 周期性索引扫描 + 批次 `UPDATE` | WAL 解码 + 复制槽占用 |
| 额外基础设施 | 无（应用内调度器） | Kafka Connect 或 Debezium Server、Kafka |
| 顺序保证 | 自己设计（排序、break、分桶） | WAL 提交顺序 + `aggregateid` 键 |
| 故障恢复 | `attempts`、退避、隔离全靠自己 | 连接器 offset，重启后重发 |
| 清理 | `delivered_at` + 分区 `DROP` | 分区 `DROP`（`DELETE` 自动过滤） |
| 表结构 | 随意（可加标记列） | 建议用 EventRouter 默认列名 |
| 上手难度 | 低 | 中到高 |
| 适用 | 一两个服务、团队没有 Kafka 运维 | 已有 Kafka 与 Connect，消费者较多 |

我的判断是：**先从轮询开始。** 一百行左右就能写完，所有失败模式都在自己的表里看得见。等到轮询延迟真的成了问题、`UPDATE` 的负载真的被测出来、或者消费者团队变多需要集中管理主题契约，再迁到 CDC。只要表一开始就做了分区，迁移不过是**整理列名和标记列**的一次改动。

反方向同样成立：如果 Kafka Connect 已经在跑、也有人管复制槽，就没有理由再写一个轮询中继。

## 6. 至少一次投递，以及消费者那一半

Outbox 保证的是**至少一次（at-least-once）**，不是恰好一次。

- 轮询：发送成功与写入 `delivered_at` 之间挂掉，这条事件会再发一次。
- CDC：消费者提交 offset 之前挂掉，连接器会从同一个 WAL 位置重读。

所以**消费者必须能扛住重复**。标准做法是把「处理过」的记录写在同一个事务里。

```sql
CREATE TABLE consumed_event (
    consumer    text        NOT NULL,   -- 服务或处理器名
    event_id    uuid        NOT NULL,
    consumed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (consumer, event_id)
);

-- 处理与记录在同一个事务
INSERT INTO consumed_event (consumer, event_id) VALUES ('shipping', :eventId)
ON CONFLICT (consumer, event_id) DO NOTHING;
-- 0 行表示已处理过，提交并推进 offset 即可
```

这就是收件箱（Inbox）模式。`consumed_event` 同样会无限增长，要像 outbox 一样设置保留期并按分区清理。保留期要**长于「事件可能再次到来的最长时间」**，取 CDC 重处理窗口与中间件保留期中较长的那个。

HTTP 请求层面的重复是另一个问题，已在 [API 幂等键实战设计](/zh/posts/idempotency-key-design/) 中讨论。Outbox 解决的是**提交与发送之间的缝隙**，幂等键解决的是**客户端重试**。词汇相同，层次不同。

## 7. 运维指标 —— 看年龄，不要看数量

仪表盘上放「未发送条数」很难判断。流量高峰时正常也有一万条，没流量时出了故障也只有三条。要看的是**年龄**。

```sql
-- 1. 最老的未投递行年龄（秒），这是告警依据
SELECT coalesce(max(extract(epoch FROM now() - created_at)), 0) AS oldest_seconds
  FROM outbox
 WHERE delivered_at IS NULL
   AND available_at <> 'infinity';

-- 2. 被隔离（毒消息）的行数
SELECT count(*) AS poisoned
  FROM outbox
 WHERE available_at = 'infinity';
```

- **`oldest_seconds`**：超过 60 秒警告，超过 300 秒严重。它直接回答「数据还在流动吗」。数量是吞吐，年龄是健康度。
- **`poisoned`**：不为 0 就需要人来看，第一条就告警。
- **`attempts` 分布**：重试在增长，说明中间件或 schema 出了问题。

同样的原则适用于 CDC 一侧。连接器是否活着，不能靠「有没有消息出来」判断——安静的表在正常时也不出消息。要看的是**复制槽占着多少 WAL**。

```sql
SELECT slot_name, active, wal_status,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained_wal,
       pg_size_pretty(safe_wal_size) AS headroom,
       now() - inactive_since        AS idle_for
  FROM pg_replication_slots
 WHERE slot_name = 'iinow_outbox';
```

`wal_status` 会沿 `reserved` → `extended` → `unreserved` → `lost` 变化。进入 `unreserved` 后，下一次检查点可能让槽失效；一旦变成 `lost`，那段时间的变更就**读不回来了**，只能重新同步。

这里一定要确认默认值：**`max_slot_wal_keep_size` 默认是 `-1`，也就是无上限。** 连接器停着没人管，槽就会一直占着 WAL 直到磁盘写满。设一个值（比如 `16GB`），超过它的瞬间槽会被失效，**复制断了但磁盘活下来**。哪个更好取决于业务，但不设并不是一个选项。注意 `safe_wal_size` 在该参数为 `-1` 时是 `NULL`，这个 `NULL` 的意思是「还剩多少余量无从得知」。

PostgreSQL 18 起可以用 **`idle_replication_slot_timeout`** 自动处理这种情况。0（默认）表示关闭，给一个非零值就在下次检查点让闲置超过该时长的槽失效。连接器长期停摆时，这是一个保护磁盘的安全带。

## 8. 检查清单

- [ ] outbox 行与业务变更在**同一个事务**里吗（一个 `@Transactional` 边界）？
- [ ] 发送是在事务**之外**、提交之后做的吗？
- [ ] `PRIMARY KEY` 包含分区键（`created_at`）吗？
- [ ] 待发送查询走的是**部分索引**吗（用 `EXPLAIN` 确认）？
- [ ] 用了 `SKIP LOCKED` 吗？有回收过期租约（`locked_until`）的路径吗？
- [ ] 顺序：同一聚合根会不会同时从两个中继发出？会的话消费者是否用 `aggregate_version` 自保？
- [ ] 失败有退避吗？超过上限会隔离并告警吗？
- [ ] 消费者按 `event_id` 去重吗？去重记录也会被清理吗？
- [ ] 保留清理是分区 **`DROP`** 而不是 `DELETE` 吗？
- [ ] 告警看的是**最老未发送行的年龄**，而不是未发送条数吗？
- [ ] 用 CDC 的话，监控了 `wal_status`、`retained_wal` 并设置了 `max_slot_wal_keep_size` 吗？

事务性发件箱不是新的基础设施，而是关于**一张表和一条顺序规则**的承诺：业务变更与事件放进同一个提交，发送推迟到提交之后，重复由消费者抹掉。这三行守住了，事件丢失和幽灵事件就会消失。任何一行被「以后再说」推掉，数据就会恰好从那个地方开始悄悄错位。
