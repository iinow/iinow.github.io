---
layout: post
title: "Saga模式与分布式事务实战设计：Choreography、Orchestration、回滚与Temporal"
summary: "Saga模式实战设计：2PC的局限与ACD、Choreography与Orchestration选型、补偿事务三原则、缺失隔离的六大对策，以及Temporal Java SDK 1.42.0与Spring Boot 4.2落地。"
image: /img/og/saga-pattern-distributed-transaction-design-zh.png
image_alt: "Saga模式与分布式事务实战设计：Choreography、Orchestration、回滚与Temporal"
category: 开发
lang: zh
ref: saga-pattern-distributed-transaction-design
permalink: /zh/posts/saga-pattern-distributed-transaction-design/
---

<dl class="facts">
  <div><dt>原典</dt><dd>1987</dd></div>
  <div><dt>隔离性</dt><dd>ACD</dd></div>
  <div><dt>对策</dt><dd>6项</dd></div>
  <div><dt>SDK</dt><dd>1.42.0</dd></div>
</dl>

## 当一笔订单要跨四个服务

订单服务创建订单，库存服务预占库存，支付服务授权扣款，配送服务生成运单。前三个都提交了，最后一个创建运单却失败了，会发生什么？订单还在，库存少了，钱扣了，包裹却没有。如果这些都在一个服务里，一个 `@Transactional` 就能解决。可一旦事务跨过服务边界，原本由数据库兜底的原子性和隔离性就变成了应用自己的责任。`@Transactional` 本身的坑，另见 [Spring @Transactional 实战陷阱](/zh/posts/spring-transactional-pitfalls/)。

处理分布式事务有两条大路：所有参与者持锁一起提交的 **2PC（XA）**，以及每一步都用本地事务提交、失败时再以语义方式撤销前面结果的 **Saga**。始于1987年论文的 Saga，之所以在2026年又和 Temporal、Spring Boot 4.2 一起被讨论，是因为 2PC 覆盖不到的地方变得越来越宽。

本文梳理：为什么选 Saga 而不是 2PC（以及什么时候根本不该用 Saga）、Choreography 与 Orchestration 的分界、补偿事务与三类事务划分、隔离性缺失（ACD）带来的异常和六种对策，最后用 Temporal Java SDK 1.42.0 和 Spring Boot 4.2 实现一个订单 Saga。

## 1. 为什么用 Saga 而不是 2PC（XA）

### 1.1 2PC（XA）失效的三个点

2PC（Two-Phase Commit）分 Prepare 和 Commit 两个阶段。协调者（事务管理器）向所有参与者发送 Prepare，全部回答“可以”后再发 Commit。它在数据库内部工作良好，但一旦跨服务边界，就有三个问题。

- **协调者单点故障与阻塞** — 协调者在 Prepare 之后、Commit 之前宕机，参与者就抱着已拿到的锁停在 in-doubt 状态等待。2PC 是典型的阻塞协议：已准备好的事务要等协调者恢复才能释放。只要有一个参与者不响应，整个事务既提交不了也回滚不了。
- **长持锁与可用性耦合** — 从 Prepare 到 Commit，行锁一直被持有。如果中间夹着等待外部 API 的支付授权，锁的时间就跟着拉长；只要一个参与服务挂掉，所有进行中的事务都会停住。Chris Richardson 把这一点称为 2PC 的 tight runtime coupling：换来 ACID 的简单，代价是提交时所有参与者必须同时在线。
- **异构资源不支持 XA** — XA 以实现了 `XAResource` 的资源管理器（JDBC 驱动、JMS 代理等）为前提。Kafka、Redis、MongoDB 这类 NoSQL 存储和消息代理大多不提供 XA 事务参与者。在订单库、库存库、Kafka 主题、S3 混用的今天，2PC 能覆盖的范围本身就有限。

当然 2PC 并没有消失。边界小、资源同源时（同一数据库产品的两个资源，或都支持 XA 的数据库与消息代理），它仍然是有效选择。问题在于把 2PC 当成 **服务与存储真正拆分之后** 的默认方案。

### 1.2 模块化单体不要用 Saga

很多文章把 Saga 说成所有分布式流程的标准答案，但作者本人的建议恰恰相反。Chris Richardson 在 2023 年系列文章 “How modular can your monolith go?” 第6篇（2023-11-13）里，把模块化单体的事务管理分成三种方式：

1. **一个命令一个 ACID 事务** — 最简单，数据库保证原子性和隔离性。
2. **一个领域一个事务** — 跨多个领域的命令用 Saga 实现，复杂度大幅上升。
3. **一个命令多个事务** — 最后又回到前两种的问题。

他的结论很直接：模块化单体里跨多个领域的操作应当实现为单个 ACID 事务，并建议避开 Saga、Transactional Outbox、Idempotent Receiver 等模式的复杂度与开销。文末那句是 “Life's too short. Keep things simple as possible. Solve actual business problems.” 他还在同一篇文章里补充：如果确实要选最终一致性，就把 Saga 设计成不需要补偿事务的结构——第一步承担所有会因业务规则失败的检查作为枢轴，后面只剩重试。

所以判断标准是 **数据实际在哪里**。多个模块共用一个数据库时，本地 ACID 事务更简单也更安全。服务各管各的库，或者还要同时改动别的系统（支付机构、物流公司、消息代理）的状态时，再拿出 Saga。即便在单体里，`@Transactional` 的传播和回滚规则用错了也会让数据错位，详见 [Spring @Transactional 实战陷阱](/zh/posts/spring-transactional-pitfalls/)。

### 1.3 Saga 的原典——1987 年的 ACD

Saga 由 Hector Garcia-Molina 和 Kenneth Salem 在 1987 年 SIGMOD Record 论文 “Sagas” 中提出。当时的问题是 **长事务（Long Lived Transaction，LLT）**：银行月度对账单、保险理赔这类耗时很长的操作长期占有锁，让短事务排队。他们把长事务切成小块，让 **其他事务可以在步骤之间穿插**，并为每一步附上用来撤销部分执行的 **补偿事务（compensating transaction）**。

- Saga 是一串本地事务 `T1, T2, …, Tn`，每个步骤对应一个补偿 `C1, …, Cn-1`。
- 它保证两种结果之一：全部成功 `T1 … Tn`，或在中途 `j` 停下并执行 `T1 … Tj, Cj … C1`。
- 补偿是 **语义上的撤销**：取消机票预订、撤销卡授权、退回预占库存。由于中间可能有别的事务插进来，它并不会把数据库逐字节恢复到过去某个时刻。
- 因此 Saga 是 **ACD**：原子性（全做或补偿）、一致性、持久性都还在，**唯独没有隔离性（Isolation）**。其他事务能看到另一条 Saga 的中间提交。

```mermaid
sequenceDiagram
  participant O as 订单服务
  participant I as 库存服务
  participant P as 支付服务
  O->>I: 预占库存
  I-->>O: 预占ID
  O->>P: 授权支付
  P-->>O: 额度不足失败
  Note over O,P: 枢轴失败 · 开始补偿
  O->>I: 释放预占
  I-->>O: 已释放
  Note over O,I: 以语义撤销已提交的结果
```

图中库存服务已经提交了“已预占”。支付被拒后，补偿事务释放预占。在释放完成之前，其他用户会看到这份库存处于已预占的中间状态。缩短这个窗口并安全地处理它，就是设计的主线。

## 2. Choreography vs Orchestration —— 谁决定下一步

Saga 有两种执行方式：由领域事件唤醒下一个服务的 **Choreography**，和由中央编排器发送命令的 **Orchestration**。区别在于“对流程的认知放在哪里”。

### 2.1 Choreography —— 由事件串起来的流程

在 Choreography 中，每个服务完成本地事务后发布 **领域事件**，下一个服务订阅该事件并作出反应；失败时发布补偿事件。没有一个组件在中央指挥顺序。

例如 `OrderCreated` → 库存服务发出 `StockReserved` → 支付服务发出 `PaymentAuthorized` → 配送服务发出 `ShipmentCreated`。支付发出 `PaymentDeclined` 时，库存服务监听并释放预占。

优点是松耦合：每个服务只认事件契约，不需要知道邻居的 API。参与者两三个、流程简单时，代码也短。但参与者一多，问题就出现了。

- **没人看得到完整流程** — “这笔订单走到哪了？”的答案散落在多个服务的订阅列表和处理代码里。新来的开发者得顺着所有事件定义才能画出流程。
- **循环依赖与超时管理** — 服务 A 的事件唤醒 B，B 又回头等 A 的另一个事件，循环很容易形成。没有监管者发现“库存占了但支付30分钟没回应”并启动补偿，就得另做一套超时调度器或看门狗。
- **补偿顺序分散** — 要查明某个时刻已经执行了哪些补偿，得拼多个服务的状态。部分失败叠加时，很容易出现重复补偿或漏掉补偿。
- **事件基础设施的功课要自己背** — 防止数据库更新与事件发布分裂需要 [Transactional Outbox 模式](/zh/posts/transactional-outbox-pattern/)，消费者要幂等以承受重复投递，重试和 DLQ 的设计也得各服务各自扛（[Kafka 消费者重试与 DLQ 实战设计](/zh/posts/kafka-consumer-retry-dlq-design/)）。

所以 Choreography 适合 **两三个参与者、短而简单的流程、以事件为中心的组织**。超出这个范围，就需要一个能一眼看清流程的地方。

### 2.2 Orchestration —— 中央编排器发送命令

在 Orchestration 中，**编排器（process manager）** 保存 Saga 状态，向各服务发送命令并接收结果。“预占库存”，回来就“授权支付”，失败就“释放预占”——每一步都由编排器按顺序决定。

- **流程可见性** — 分支、顺序、超时、补偿规则集中在一处，易读好改。“现在在等什么”的问题也有一个地方能回答。
- **补偿顺序可控** — 编排器准确知道哪些步骤成功了，因此能倒序、无遗漏地发出补偿。即使有分支或并行步骤也好管理。
- **超时与重试策略统一** — 每次调用设期限，按失败类型决定重试还是补偿。熔断和重试本身的设计可参考 [熔断器与重试实战设计](/zh/posts/circuit-breaker-and-retry-design/)。
- **需要注意** — 如果编排器不仅管流程还揽下领域规则，就会变成“什么都知道的上帝服务”。编排器只负责 **流程和状态**，库存、支付这些业务规则留在各自服务。另外，编排器自己挂了 Saga 也得继续，所以状态必须持久化；如果用手写状态表和定时轮询来实现，等于半重写一个工作流引擎。这正是持久化执行引擎（如 Temporal）登场的地方（第5节）。

### 2.3 对比与选择标准

| 维度 | Choreography | Orchestration |
|---|---|---|
| 耦合度 | 低——只共享事件契约 | 编排器与参与者之间有耦合 |
| 流程可见性 | 分散在订阅图中 | 集中可见 |
| 适合规模 | 2~3个参与者、简单流程 | 4个以上参与者、分支、并行、长流程 |
| 超时与补偿控制 | 需要各服务看门狗 | 编排器集中控制 |
| 故障追踪与调试 | 需要拼接事件日志 | Saga 状态与历史集中保留 |
| 修改流程 | 要改多个相关服务 | 主要改编排器 |
| 典型实现 | Kafka、SNS/SQS、事件存储 | Temporal、AWS Step Functions、状态机 |

```mermaid
flowchart TD
  Q["流程会修改多个服务的数据库吗?"] -->|"否 · 单一DB"| L["本地ACID事务"]
  Q -->|"是"| A{"2~3个参与者且<br/>事件订阅就够了吗?"}
  A -->|"是"| C["Choreography<br/>领域事件 · Outbox"]
  A -->|"否 · 4个以上"| B{"需要长时运行 · 定时器 ·<br/>补偿顺序控制吗?"}
  B -->|"是"| T["Orchestration + 持久化执行<br/>Temporal · Step Functions"]
  B -->|"否"| O["轻量编排器<br/>状态机 + Outbox"]
```

## 3. 补偿事务与三类事务划分

### 3.1 Compensatable → Pivot → Retriable

Chris Richardson 在 *Microservices Patterns* 中以 **枢轴（pivot）** 为界，把 Saga 的步骤分成三类。这个分类是 Saga 设计的骨架。

| 类型 | 含义 | 失败时 | 例子 |
|---|---|---|---|
| Compensatable | 枢轴之前的步骤，必须有能撤销提交的补偿 | 后续失败则执行补偿 | 创建订单（`PENDING`）、预占库存 |
| Pivot | 最后一步可能因业务规则失败的步骤——Go/No-Go 边界 | 补偿前面的 compensatable 步骤 | 支付授权（占用信用额度） |
| Retriable | 枢轴之后的步骤，必须完成，只重试暂时性技术故障 | 不补偿；重试到成功（forward recovery） | 批准订单、请求配送、发送通知 |

枢轴是 **不需要补偿的边界**。支付授权一旦成功，之后配送请求的临时失败就是技术失败而不是业务失败：该重试配送，而不是退款。反之，支付授权失败时，就要从后往前补偿前面所有 compensatable 步骤。设计时先决定把最危险的业务校验放在哪一步，再在其前后排步骤，补偿范围就自然清楚了。

### 3.2 Backward Recovery 与 Forward Recovery

1987 年的论文区分了处理部分执行的两种方式。

- **Backward recovery（向后恢复）** — 对失败点 `Tj+1` 之前的提交按 `Cj, Cj-1, …, C1` 的顺序补偿，也就是通常说的回滚。
- **Forward recovery（向前恢复）** — 回滚到保存点再重新执行，或重试失败的步骤直到成功、把流程走完。枢轴之后的 Retriable 步骤就属于向前恢复。

落到实践中，这个区分对应 **错误的性质**。超时、临时 5xx、worker 崩溃属于技术失败，交给重试；额度不足、缺货属于业务失败，重试不会改变结果，必须开始补偿。在 Temporal 里这个区分体现在代码上。Activity 的默认 RetryOptions 是 **最大尝试次数无限制**（`maximumAttempts = 0`）、初始间隔1秒、退避系数2.0、最大间隔100秒，所以技术失败会自动一直重试。可如果把业务失败也当普通异常抛出去，Activity 会永远重试，Saga 永远走不到补偿。所以业务失败要用不可重试的异常标记。

```java
throw ApplicationFailure.newNonRetryableFailure(
    "已超过信用额度", "INSUFFICIENT_CREDIT");
```

### 3.3 补偿事务的三条原则

补偿事务要在生产里真正起作用，必须守住三条。缺一条，就会出现“补偿完了，数据又往反方向歪了”。

#### ① 幂等性 —— 执行两次安全，从未执行也安全

补偿至少可能重复执行一次，也可能被调用在根本没有执行过的前一步上。Temporal 的 Activity 是 at-least-once 语义：worker 在报告结果前挂掉就会重跑；而把补偿注册放在正向调用 **之前**，还会在调用超时、结果未知时触发补偿。因此补偿必须先看“当前状态是什么”，再据此行动。

```sql
-- 补偿：只有预占还在时才释放，否则安静地成功结束
UPDATE inventory_reservation
   SET status = 'RELEASED', released_at = now()
 WHERE order_id = :orderId
   AND status = 'RESERVED';
-- 影响行数为0：已释放或从未预占 → no-op
```

调用方给每个补偿传唯一键（订单 ID、预占 ID、请求 ID）来过滤重复请求。幂等键的完整设计——请求头标准、存储、加锁、过期——见 [API 幂等键实战设计](/zh/posts/idempotency-key-design/)。

#### ② Outbox 原子性 —— 不拆开状态保存与消息发布

“先提交本地事务，再发事件”的代码，如果在提交后立刻崩溃，事件就丢了；如果在发布后立刻崩溃，就重复发布。Saga 的下一步（或补偿）靠事件衔接，所以这种双写会直接变成 **漏掉的补偿**。把状态变更与插入 outbox 行放进 **同一个本地事务**，再让独立的接力器（轮询或 Debezium CDC）读取 outbox 并发布，也就是 [Transactional Outbox 模式](/zh/posts/transactional-outbox-pattern/)。编排器同理——状态迁移和下一条命令发布必须在同一个原子单元里，重启后才能接着走。

#### ③ 防范补偿本身的失败

补偿也是普通的远程调用：退款 API 可能挂了，库存库可能被锁。所以补偿也要配套设计：

- **重试预算与退避** — 补偿 Activity 同样配置 RetryOptions（间隔、次数、期限）。
- **重试用尽后的路径** — 把仍失败的补偿送进 DLQ、告警或人工处理队列，并把订单留在 `COMPENSATION_PENDING` 之类运营能看到的状态。用 Kafka 时直接沿用 [Kafka 消费者重试与 DLQ 实战设计](/zh/posts/kafka-consumer-retry-dlq-design/) 的 DLT 与重放规则。
- **部分补偿失败也要继续** — Temporal 的 `Saga.Options` 用 `continueWithError(true)`，让顺序补偿中某一项失败后仍继续下一项。记录失败的补偿，并照常上报原始业务失败。
- **Saga 历史就是事实** — 何时注册了哪项补偿、执行到哪一步，必须留有记录。Temporal 的工作流历史扮演这个角色，自己实现就需要 saga log 表。

## 4. 隔离性缺失（ACD）的异常与六种实战对策

### 4.1 会出现什么 —— Dirty Read、Lost Update、Non-repeatable Read

Saga 不提供隔离性，其他 Saga 或查询能看到中间状态。熟悉的三种异常会以 Saga 为单位出现。

- **Dirty Read** — Saga A 把库存提交为“已预占”，但支付失败后马上要补偿。期间 Saga B 读到库存，判断“已被预占”而拒绝订单。B 读到的是一个即将消失的中间结果。
- **Lost Update** — 创建订单 Saga 刚插入 `PENDING` 订单，取消请求就到了。取消 Saga 无法取消 `PENDING` 订单就跳过了，随后创建 Saga 把订单改成 `APPROVED`。用户以为取消了，订单还在，信用额度也一直被占着。
- **Non-repeatable Read** — 同一个 Saga 里两次读库存，中间别的 Saga 改了数量，值变了。“读的时候还剩1件，批准前就卖完了”。

```mermaid
sequenceDiagram
  participant C as 创建订单Saga
  participant O as 订单DB
  participant X as 取消订单Saga
  C->>O: INSERT 订单 PENDING
  X->>O: SELECT 订单状态
  O-->>X: PENDING · 无法取消
  X->>O: 放弃取消
  C->>O: UPDATE 订单 APPROVED
  Note over C,X: 取消请求消失的Lost Update
```

### 4.2 六种对策（Countermeasures）

*Microservices Patterns* 总结了应用层面的设计技巧：一部分模拟数据库隔离，一部分降低业务风险。

| 对策 | 做什么 | 主要应对 | 实现示例 |
|---|---|---|---|
| Semantic Lock | 在处理中的数据上留“进行中”标记 | Dirty Read、Lost Update、Non-repeatable Read | `status = 'PENDING'` / `APPROVAL_PENDING` |
| Commutative Updates | 把运算设计成顺序无关 | Lost Update | `reserved = reserved + :delta` |
| Pessimistic View | 调整危险步骤的顺序，减少风险暴露 | Dirty Read 的业务影响 | 把危险步骤后移或前置 |
| Reread Value | 覆盖前重读，确认是否已变化 | Lost Update、Dirty Read | 乐观锁 `WHERE version = :v` |
| Version File | 给请求记录版本与顺序，之后按序执行 | 顺序颠倒造成的错误 | 保存请求日志再按序处理 |
| By Value | 按风险选择机制 | 成本与风险平衡 | 高额走2PC/强隔离，小额走Saga |

#### Semantic Lock —— 用状态标记造一把看不见的锁

用得最广的对策。Saga 改动某行期间，给它打上 `PENDING`、`APPROVAL_PENDING`、`RESERVED` 之类状态。其他 Saga 或查询看到这个状态，就知道“结果还没定”，于是等待或拒绝。补偿结束改成 `REJECTED` 或 `CANCELLED`，成功改成 `APPROVED`。

关键区别在于这把锁是 **应用状态而不是数据库锁**。事务结束数据库锁就没了，但 `PENDING` 标记还在，下一个事务仍能看到。不过 Saga 中途停住时，标记可能永远停在 `PENDING`，所以也要有过期和清理规则（超时后复查、运营手动解除）。数据库行锁、条件 UPDATE、租约（lease）这类分布式锁的通用设计，见 [分布式锁实战设计](/zh/posts/distributed-lock-design/)。

#### Commutative Updates —— 改成与顺序无关的运算

与其“把余额设为 10,000”，不如设计成“扣 2,000”“加回 2,000”这样的 **增减运算**，顺序换了结果也一样。库存预占同理，`reserved = reserved + 1` 与 `reserved = reserved - 1` 互相抵消，补偿不会覆盖掉别人的预占。反过来，“读出当前值再覆盖写成新值”可能抹掉别的 Saga 的提交，容易出 Lost Update。

#### Pessimistic View —— 调整危险步骤的位置

这是降低业务风险的对策。比如提高信用额度那一步的结果可能马上被另一笔订单的审批用到，就把它放到 Saga 后面，让前面步骤已经没有补偿可能的阶段才暴露出来。Richardson 的例子是：额度恢复提交得太早，另一条 Saga 看到它批准了订单，结果原取消失败又把额度扣了回去。调整步骤顺序，可以减小这类 Dirty Read 的业务损失。

#### Reread Value —— 覆盖前再确认一次

更新前立刻重读该行，确认期间没有变化。可以用乐观锁（`@Version`、`WHERE version = :expected`）或条件 UPDATE（`WHERE status = 'PENDING'`）。放到前面的取消例子里，就是给“把订单改成 `APPROVED` 的 UPDATE”加上 `status = 'PENDING'` 条件；如果取消先改了，影响行数为0，就能检测到并启动补偿。

#### Version File —— 记录顺序，稍后排序

收到顺序颠倒的请求时，如果前一个请求还没到，该不该丢掉？Version File 给每个请求带版本号（序号）保存下来，前一个到了再按顺序执行。它能处理对顺序敏感的非交换运算（比如“取消”先于“创建”到达），但会增加延迟和复杂度，只在必要处使用。

#### By Value —— 按风险选择

不必对所有 Saga 用同一套对策，而是按金额和风险选择机制：高额订单用 2PC 或强隔离，小额订单走 Saga。不过 Richardson 在第二版（MEAP）里把这一选项作为不推荐用于现代微服务的方向来介绍，因为它会让运维复杂度翻倍。表里仍列出它，但基本组合应当定为“Semantic Lock + 幂等补偿 + 条件 UPDATE”，只有当成本差距确实很大时才考虑 By Value。

## 5. Temporal Java SDK 1.42.0 + Spring Boot 4.2 实战 Orchestration

### 5.1 自建编排器 vs Temporal vs Step Functions

自己造编排器，就得手写状态表、重试、定时器（“支付5分钟不回来就补偿”）、重复命令防护和故障后恢复。真把它写好了，那就是一个工作流引擎。Temporal 用 **工作流代码和事件历史** 来处理这个问题：工作流用 Java 代码写，Temporal 服务把执行过程记进历史，worker 挂了就重放（replay）历史，从完全相同的位置继续。与外部世界的通信拆成 Activity，成为重试、超时、幂等控制的单元。

| 维度 | Kafka + Outbox 自建 | Temporal | AWS Step Functions |
|---|---|---|---|
| 运维负担 | 状态表、定时器、重试都要自己运维 | 自托管服务器或 Temporal Cloud | 托管服务 |
| 流程表达 | 状态机 + 消费者代码 | Java 工作流代码 | JSON 状态机（ASL） |
| 测试 | 以集成测试为主 | 内存测试服务器做工作流单元测试 | 状态机运行与模拟集成 |
| 长时运行与定时器 | 自己实现轮询器 | `Workflow.sleep`、定时器、信号 | Wait 状态与回调模式 |
| 业务逻辑 | 分散在服务和编排器 | 与 Java 服务同语言 | Lambda 与 SDK 集成 |
| 生态绑定 | Kafka 生态 | Temporal 服务器与 SDK | AWS 生态 |

### 5.2 依赖与 Spring Boot 4.2 配置

Temporal Java SDK 最新版本是 **1.42.0**（2026-12-08 发布，Maven Central 2026-12-10 上线），Spring Boot 集成启动器 `io.temporal:temporal-spring-boot-starter` 也发布了同一个 1.42.0。Temporal 文档写明 Spring Boot 集成支持 Spring Boot 2.x、3.x、4.x，所以在 Spring Boot 4.2 上可以直接使用。1.42.0 发布说明里值得注意的变化：

- `io.temporal:temporal-spring-ai` 从 SDK BOM（`io.temporal:temporal-bom:1.42.0`）中移除。它经过 1.41.0、1.41.1 的 relocation POM 之后独立出来；单独使用该集成时要给 `io.temporal:spring-ai` 写明版本。Spring AI 1 / Spring Boot 3 应用仍留在 `io.temporal:temporal-spring-ai:1.40.x`。
- gRPC Java 从 1.76.0 升级到 1.86.0。
- Spring Boot 自动配置为根命名空间和非根命名空间提供 `ActivityClient` 与 `NexusClient` bean。

```groovy
dependencies {
    implementation(platform("io.temporal:temporal-bom:1.42.0"))
    implementation("io.temporal:temporal-spring-boot-starter")
}
```

`application.yml` 里指定连接地址、命名空间、worker 和自动扫描包。带 `@WorkflowImpl(taskQueues = "order-saga")` 的实现类和带 `@ActivityImpl(workers = "order-saga")` 的 bean 会被扫描并注册到 worker。

```yaml
spring:
  temporal:
    connection:
      target: ${TEMPORAL_ADDRESS:127.0.0.1:7233}
      namespace: ${TEMPORAL_NAMESPACE:default}
    workers:
      - task-queue: order-saga
        capacity:
          max-concurrent-activity-task-pollers: 8
    workers-auto-discovery:
      packages:
        - com.example.ordersaga
```

测试时可以换成内存 Java 测试服务器。开启这个开关后，由 `TestWorkflowEnvironment` bean 取代连接配置。

```yaml
# src/test/resources/application.yml
spring:
  temporal:
    test-server:
      enabled: true
```

### 5.3 订单 Saga 工作流 —— 注册补偿与分离作用域

下面是使用 Temporal Java SDK 编写的创建订单 Saga。顺序是预占库存 → 授权支付 → 创建运单，每一步正向调用前先注册补偿。

```java
public interface OrderSagaWorkflow {
    String placeOrder(OrderRequest request);
}
```

```java
@WorkflowImpl(taskQueues = "order-saga")
public class OrderSagaWorkflowImpl implements OrderSagaWorkflow {

    private static final Logger log = Workflow.getLogger(OrderSagaWorkflowImpl.class);

    private final InventoryActivities inventory = Workflow.newActivityStub(
        InventoryActivities.class,
        ActivityOptions.newBuilder()
            .setStartToCloseTimeout(Duration.ofSeconds(10))
            .setRetryOptions(RetryOptions.newBuilder()
                .setInitialInterval(Duration.ofSeconds(1))
                .setBackoffCoefficient(2.0)
                .setMaximumInterval(Duration.ofSeconds(30))
                .setMaximumAttempts(5)
                .build())
            .build());

    private final PaymentActivities payment = Workflow.newActivityStub(
        PaymentActivities.class, paymentOptions());
    private final ShippingActivities shipping = Workflow.newActivityStub(
        ShippingActivities.class, paymentOptions());

    @Override
    public String placeOrder(OrderRequest req) {
        Saga saga = new Saga(new Saga.Options.Builder()
            .setParallelCompensation(false)
            .setContinueWithError(true)
            .build());

        String orderId = req.orderId();
        try {
            // 1) 先注册补偿再正向调用 — 即使调用超时补偿也还在
            String reservationId = Workflow.randomUUID().toString();
            saga.addCompensation(
                inventory::releaseReservation, orderId, reservationId);
            inventory.reserve(orderId, req.items(), reservationId);

            // 2) 枢轴：支付授权。业务失败抛 NonRetryable
            String paymentKey = Workflow.randomUUID().toString();
            saga.addCompensation(payment::refund, orderId, paymentKey);
            payment.authorize(orderId, req.amount(), paymentKey);

            // 3) 枢轴之后：retriable。临时故障交给 Activity 重试
            String shipmentId = Workflow.randomUUID().toString();
            saga.addCompensation(shipping::cancelShipment, orderId, shipmentId);
            shipping.createShipment(orderId, shipmentId);

            return "APPROVED";
        } catch (TemporalFailure e) {
            // 即使工作流被取消，也让补偿 Activity 能正常调度的分离作用域
            Workflow.newDetachedCancellationScope(() -> {
                try {
                    saga.compensate();
                } catch (Saga.CompensationException ce) {
                    log.error("Compensation failed for " + orderId, ce);
                }
            }).run();
            throw e;   // 把原始失败留作工作流结果
        }
    }

    private static ActivityOptions paymentOptions() {
        return ActivityOptions.newBuilder()
            .setStartToCloseTimeout(Duration.ofSeconds(20))
            .setRetryOptions(RetryOptions.newBuilder()
                .setMaximumAttempts(5)
                .build())
            .build();
    }
}
```

代码里有五点要留意。

1. **在正向调用之前用 `addCompensation` 注册。** 如果等调用成功后才注册，遇到“实际执行了但响应超时”的情况，补偿就不会被登记。Temporal 官方 Saga 文档示例也出于同样原因写着 “Register compensation for Step 2 BEFORE execution”。代价是补偿必须按“这一步可能根本没执行”来写，做到 **no-op 安全**（3.3节①）。
2. **理解 `Saga.Options` 的默认值。** `parallelCompensation` 默认 `false`，补偿按注册的 **逆序** 逐个执行。`continueWithError` 默认 `false`，且只对顺序补偿生效；设为 `true` 后，某一项失败也会继续下一项。若 `parallelCompensation(true)`，所有补偿同时发出，`continueWithError` 不再适用，失败的异常会收集进 `CompensationException` 抛出。
3. **分离取消作用域。** 工作流被取消时，根取消作用域会被标记取消，新的 Activity 调度会被 `CanceledFailure` 拒绝。用 `Workflow.newDetachedCancellationScope(() -> saga.compensate()).run()` 包起来，工作流取消后补偿 Activity 才能照常调度。捕获 `TemporalFailure` 可以同时处理 `ActivityFailure` 和 `CanceledFailure`。
4. **标识符用 `Workflow.randomUUID()` 生成。** 工作流代码必须是确定性的，重放时得到相同的值。用 `UUID.randomUUID()` 或 `System.currentTimeMillis()`，每次重放值都变，历史就对不上。要用工作流允许的 API（`Workflow.randomUUID()`、`Workflow.currentTimeMillis()`、`Workflow.sleep()`），或者把外部调用和随机数移到 Activity 里。
5. **记日志并重新抛出。** 补偿失败用 `log.error` 记下来，再把原始异常抛出去，保留工作流失败的根本原因。在 Temporal UI 的工作流历史里，能直接看到哪一步成功、哪项补偿失败。

```mermaid
flowchart TD
  S["placeOrder(orderId)"] --> A["预占库存<br/>先注册补偿"]
  A --> B["授权支付<br/>先注册补偿"]
  B --> C["创建运单<br/>先注册补偿"]
  C --> OK["APPROVED"]
  A -->|"缺货 · NonRetryable"| X["catch TemporalFailure"]
  B -->|"额度不足 · NonRetryable"| X
  C -->|"重试后仍失败"| X
  X --> D["newDetached<br/>CancellationScope<br/>saga.compensate()"]
  D --> E["逆序补偿<br/>取消运单 → 退款 → 释放库存"]
  E --> F["重新抛出原始异常"]
```

### 5.4 用 WorkflowId 阻止重复启动

在 Temporal 中，同一命名空间里每个 `WorkflowId` **同时只能有一个运行中的工作流**。所以直接把订单 ID 用作 `WorkflowId`，同一订单的重复请求就无法启动第二条 Saga。但必须先了解默认策略。

- **用正在运行的 ID 启动** — 默认 `WorkflowIdConflictPolicy` 是 `FAIL`，会抛 `WorkflowExecutionAlreadyStarted`。想让重复请求拿到现有工作流，用 `UseExisting`。
- **用已结束的 ID 再启动** — 默认 `WorkflowIdReusePolicy` 是 `AllowDuplicate`。也就是说第一条 Saga 结束后，同一个订单 ID 还能再跑一次。要阻止重试的 HTTP 请求重新启动已完成的订单，必须显式设 `REJECT_DUPLICATE`。该策略按保留期（默认30天）内留存的已结束执行来判断。

```java
OrderSagaWorkflow workflow = workflowClient.newWorkflowStub(
    OrderSagaWorkflow.class,
    WorkflowOptions.newBuilder()
        .setTaskQueue("order-saga")
        .setWorkflowId("order-" + command.orderId())
        .setWorkflowIdReusePolicy(
            WorkflowIdReusePolicy.WORKFLOW_ID_REUSE_POLICY_REJECT_DUPLICATE)
        .setWorkflowIdConflictPolicy(
            WorkflowIdConflictPolicy.WORKFLOW_ID_CONFLICT_POLICY_USE_EXISTING)
        .build());

try {
    WorkflowClient.start(workflow::placeOrder, command);
} catch (WorkflowExecutionAlreadyStarted e) {
    // 订单已启动 — 返回409，或查询已有执行的结果
}
```

它和 HTTP 层的 `Idempotency-Key` 头分工不同。HTTP 幂等键在请求层过滤同一次请求的重试（[API 幂等键实战设计](/zh/posts/idempotency-key-design/)），`WorkflowId` 则保证一笔订单只有一个 Saga 实例。两者一起用，客户端重试和内部重复发布都不怕。

### 5.5 运维要点

- **拆分 Task Queue** — 把工作流任务和 Activity 任务放到不同的 worker 池，外部 API 变慢时也不会卡住工作流推进（定时器、补偿判断）。用 `spring.temporal.workers` 下的 `capacity` 调整并发轮询数。
- **工作流代码变更与版本管理** — 运行中工作流的历史会用新代码重放。在中间插入步骤，重放旧历史时命令会不一致。用 `Workflow.getVersion`（补丁）或按版本分 Task Queue 来管理兼容性。
- **业务失败必须是 NonRetryable** — 忘了默认重试是无限制的，“缺货”这类业务失败会让 Activity 永远重试，补偿永远不会开始。
- **监控补偿失败** — 把 `CompensationException` 和处于 `COMPENSATION_PENDING` 状态的工作流数量做成指标并告警。Temporal 会自动接上 Micrometer 的 `MeterRegistry` bean 和 OpenTelemetry。
- **测试** — 用 `spring.temporal.test-server.enabled: true` 启动内存测试服务器，单测验证补偿是否逆序调用、业务失败时补偿是否只执行一次。

## 6. 结语 —— 落地前检查清单

- **先看边界** — 单库、模块化单体之内保持本地 ACID 事务。只有服务与存储真正拆分了的流程才用 Saga。
- **2PC 不是默认值** — 协调者故障、持锁时间、异构资源不支持 XA、可用性耦合，只要涉及 Kafka 或 NoSQL，2PC 就很难覆盖。
- **按参与者数量选型** — 2~3个的简单事件流程用 Choreography + Outbox + 幂等消费者 + DLQ；4个以上、长流程、定时器、补偿顺序控制用 Orchestration。在自造编排器之前，考虑 Temporal 这类持久化执行引擎。
- **以枢轴为中心排步骤** — Compensatable → Pivot → Retriable。把最危险的业务规则集中到枢轴，区分业务失败（不可重试）和技术失败（重试）。
- **补偿三原则** — 幂等且对未执行安全；状态保存与消息发布用 Outbox 保证原子；补偿自身的失败靠重试、DLQ、告警处理。
- **把隔离性缺失写进设计** — 先列出 Dirty Read、Lost Update、Non-repeatable Read 的场景，再用 Semantic Lock（状态标记）、Commutative Updates、Reread Value（条件 UPDATE）和步骤重排应对。
- **Temporal 四条习惯** — `addCompensation` 放在正向调用之前；补偿在 `newDetachedCancellationScope` 内执行；标识符用 `Workflow.randomUUID()`；`WorkflowId` 明确设置 `REJECT_DUPLICATE`/`USE_EXISTING`。

Saga 不是“白送分布式事务”的模式，而是 **用隔离性换取可用性和更松耦合** 的交易。明白了要放弃什么（中间状态暴露、补偿代码、幂等性、可观测性），选择就简单多了。本地事务够用就保持原样；真要跨服务边界，就定好枢轴、把补偿做成幂等，编排交给 Temporal。

相关阅读：[Spring @Transactional 实战陷阱](/zh/posts/spring-transactional-pitfalls/)、[Transactional Outbox 模式实战设计](/zh/posts/transactional-outbox-pattern/)、[API 幂等键实战设计](/zh/posts/idempotency-key-design/)、[分布式锁实战设计](/zh/posts/distributed-lock-design/)、[Kafka 消费者重试与 DLQ 实战设计](/zh/posts/kafka-consumer-retry-dlq-design/)、[熔断器与重试实战设计](/zh/posts/circuit-breaker-and-retry-design/)。
