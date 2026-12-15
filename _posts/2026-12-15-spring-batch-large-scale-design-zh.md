---
layout: post
title: "SpringBatch6大规模批处理：Reader选型、Retry/Skip事务边界与本地分块分区"
summary: "1200万条提醒邮件的批处理从40分钟变成6小时，起因只是升级到Spring Boot 4。Batch 6的新分块模型改了什么，Reader如何选型，原地重试为什么会把事务弄坏，以及本地分块与分区该如何取舍，按实战顺序整理。"
image: /img/og/spring-batch-large-scale-design-zh.png
image_alt: "SpringBatch6大规模批处理：Reader选型、Retry/Skip事务边界与本地分块分区"
category: 开发
lang: zh
ref: spring-batch-large-scale-design
permalink: /zh/posts/spring-batch-large-scale-design/
---

<dl class="facts">
  <div><dt>Batch 6.0</dt><dd>2025<small>.12</small></dd></div>
  <div><dt>retryLimit</dt><dd>重试</dd></div>
  <div><dt>Reader</dt><dd>Keyset</dd></div>
  <div><dt>并行</dt><dd>分区</dd></div>
</dl>

## “1200万条，却跑了6个小时”

那是一个结算提醒邮件的批处理。目标会员1200万，分块大小1000，耗时6小时20分钟。前一天只要40分钟。唯一改动是**从 Spring Boot 3.5 升到 4.0**。

翻日志发现，每处理完一个分块就多出一条 `select count(*)`，而且越往后分块处理时间单调上升。到第3000页附近，单个分块要4秒。原因有三个。

1. `RepositoryItemReader` 配 `Pageable` 用的是**OFFSET 分页**，越往后越慢。
2. `JpaItemWriter` 默认走 **`merge()`**，明明是纯新增，却每条都先发一次 SELECT。
3. `retryLimit(3)` 在 5.x 是“总共尝试3次”，在 6.x 变成**“重试3次，共4次”**，失败的分块多跑了一轮。

Spring Batch 6 不是普通的版本升级。领域模型改为不可变，分块处理引擎被重写，重试变成**在同一个分块事务内原地执行**。用 5.x 的手感调出来的参数，在 6.x 里含义往往不同。

本文按大规模批处理真正出问题的顺序整理。

1. **Boot 4 / Batch 6 改了什么，该选哪个 starter**（第1节）
2. **Reader：什么时候用游标，为什么分页必须是 Keyset**（第2节）
3. **Writer：`JdbcBatchItemWriter` 与 `JpaItemWriter` 的真实差别**（第3节）
4. **Retry、Skip 与事务相遇的地方——本文核心**（第4节）
5. **多线程 Step、本地分块、分区三种并行方式**（第5节）
6. **生产检查清单**（第6节）

## 1. Spring Boot 4 + Spring Batch 6 的骨架

### 1.1 starter 一分为二

Spring Batch 6.0 于 2025 年 12 月 GA，6.1 于 2026 年 11 月 19 日发布。最低 Java 版本仍是 17，但底层框架整体上了一代：Spring Framework 7、Spring Integration 7、Spring Data 4、Spring AMQP 4、Spring for Apache Kafka 4、Micrometer 1.16。

最先撞上的是 **starter 拆分**。

```gradle
// 内存（无资源）批处理——元数据不落在任何地方
implementation 'org.springframework.boot:spring-boot-starter-batch'

// 需要 JDBC 元数据（BATCH_* 表）就用这个
implementation 'org.springframework.boot:spring-boot-starter-batch-jdbc'
```

从 Boot 4.0 起，只引 `spring-boot-starter-batch` 时默认是 **`ResourcelessJobRepository`**（3.4 / Batch 5.2 引入，6.0 升为默认）。即使容器里有 `DataSource`，也不会自动切成 JDBC 仓库，必须显式选择。

这在生产里意味着什么，比依赖列表更重要。

| | `ResourcelessJobRepository`（默认） | JDBC `JobRepository` |
|---|---|---|
| 重启失败的作业 | 不行——没有 ExecutionContext | 可以，从断点继续 |
| 已完成后重复执行判定 | 没有（每次都是新执行） | `JobInstanceAlreadyCompleteException` |
| 多实例（多个 Pod） | 各说各话 | 数据库是唯一事实 |
| 执行历史查询 | 没有 | `BATCH_*` 表 |
| 测试 | `JobRepositoryTestUtils` 抛 `UnsupportedOperationException` | 正常 |

`JobRepositoryTestUtils.removeJobExecutions()` 内部调用 `deleteJobExecution()`，而无资源实现不支持该方法。测试需要清理时，用 `@DirtiesContext` 重建上下文最实际。Boot 4 连测试 starter 也拆成了 `spring-boot-starter-batch-test` 与 `spring-boot-starter-batch-jdbc-test`，要和主 starter 配对。

**生产批处理就该用 `spring-boot-starter-batch-jdbc`。** 除非有明确理由，没有道理放弃重启与重复执行判定。

```mermaid
flowchart TB
  A["spring-boot-starter-batch"] --> B{"元数据要落库吗"}
  B -->|"否——一次性或测试"| C["ResourcelessJobRepository<br/>无重启、无重复判定"]
  B -->|"是——生产"| D["spring-boot-starter-<br/>batch-jdbc"]
  D --> E{"自动配置还是显式配置"}
  E -->|"自动配置"| F["spring.batch.jdbc.* 属性<br/>自动创建 BATCH_* 表"]
  E -->|"显式配置"| G["@EnableBatchProcessing<br/>+ @EnableJdbcJobRepository"]
  G --> H["也可继承<br/>JdbcDefaultBatch<br/>Configuration"]
```

### 1.2 配置方式：`@EnableBatchProcessing` 只负责“公共”部分

5.x 里 `@EnableBatchProcessing` 和 JDBC 基础设施绑在一起。6.0 拆开了职责。

```java
// v5
@EnableBatchProcessing(dataSourceRef = "batchDataSource", taskExecutorRef = "batchTaskExecutor")

// v6
@EnableBatchProcessing(taskExecutorRef = "batchTaskExecutor")
@EnableJdbcJobRepository(dataSourceRef = "batchDataSource")
```

`EnableJdbcJobRepository` / `EnableMongoJobRepository` 负责存储相关设置，`@EnableBatchProcessing` 只处理公共属性。编程式配置则继承 **`JdbcDefaultBatchConfiguration`**，而不是 `DefaultBatchConfiguration`。

这里有个坑。**想用 Boot 自动配置，就不要再加 `@EnableBatchProcessing`。** `BatchJdbcAutoConfiguration` 的 `@ConditionalOnMissingBean(value = DefaultBatchConfiguration.class, annotation = EnableBatchProcessing.class)` 会让它退让，两者混用，连建表（`spring.batch.jdbc.initialize-schema`）都要自己负责。

### 1.3 接口被合并

- `JobRepository extends JobExplorer`——不再需要单独的 `JobExplorer` 工厂，它已废弃。
- `JobOperator extends JobLauncher`——`JobLauncher` 也废弃，启动走 `JobOperator`。
- `MapJobRegistry` 变成**可选**。注册为 bean 就会自动填充容器里的作业（`JobRegistrySmartInitializingSingleton` 已废弃）。
- `JobOperatorFactoryBean` 以及 tasklet、chunk Step 的**事务管理器变成可选**。
- `BatchConfigurer` 早已移除。

### 1.4 领域模型变为不可变

- `JobParameter` 变成 **record**，参数名进了参数本身（`JobParameters` 现在持有 `Set` 而非 `Map`）。
- 实体 ID 从 `Long` 变为 **`long`**。用 null 判断“还没保存”的代码直接编译不过。
- **不能用默认构造器加 setter 创建 Reader/Writer。** 必需依赖必须走构造器。好在 `*Builder` 都还在，只有自定义组件需要改。
- 不能再“浅查询”执行历史。不要在内存里长期持有大量作业实例，坚持一 JVM 一作业的习惯。

表结构也变了一个：序列 `BATCH_JOB_SEQ` 改为 **`BATCH_JOB_INSTANCE_SEQ`**。6.0 的迁移脚本在 `spring-batch-core/src/main/resources/org/springframework/batch/core/migration/6.0`。另外，**5.x 里失败的作业实例在 6.x 无法重启**，因为参数序列化格式变了。升级前先把失败实例处理成成功或清理掉。

### 1.5 新的分块模型

```java
// 旧实现（5.x）——整个 v6 期间保持废弃
new StepBuilder("step", jobRepository).<Member, Mail>chunk(1000, transactionManager)

// 新实现
new StepBuilder("step", jobRepository)
    .<Member, Mail>chunk(1000)
    .transactionManager(transactionManager)
    .reader(reader)
    .processor(processor)
    .writer(writer)
    .build();
```

以 `chunk(int)` 开始的新模型**连分块处理引擎都换了**。旧的 `chunk(int, PlatformTransactionManager)` 在 v6 期间保持废弃、保留 5.x 行为，但不再维护。第4节里重试与监听器的行为差异全部针对**新模型**，用旧方法则保留旧行为。这正是迁移期混乱的主要来源。

可观测性也变了。不再使用 Micrometer 全局 `MeterRegistry`，必须注册 **`ObservationRegistry` bean**，批处理指标才会被采集。

## 2. Reader：什么时候用游标，为什么分页要用 Keyset

### 2.1 `JdbcCursorItemReader`——快，但有条件

它流式读取单个 `ResultSet`。实现简单，一次打开游标，读取本身最快。代价是三条限制。

- **非线程安全。** 多线程 Step 不能直接共用，分区时也要每个分区一个实例。
- **整个 Step 期间占用连接。** 6 小时的 Step 就占着池里一条连接 6 小时。
- **必须了解 JDBC 驱动的抓取行为。**

驱动之间差异很大。

| 数据库 / 驱动 | 真正走游标的条件 | 容易忽略的点 |
|---|---|---|
| MySQL（Connector/J） | `fetchSize = Integer.MIN_VALUE` + forward-only、read-only | 默认会把整个结果集读进内存 |
| PostgreSQL（pgJDBC） | **`autoCommit = false`** 且 `fetchSize > 0` | autoCommit 打开时，`fetchSize` 被忽略 |
| Oracle | 只给 `fetchSize` 就够 | 驱动默认已是游标 |

Spring Batch 的 `JdbcCursorItemReader` 可以设置 `fetchSize`，但不碰 autoCommit。通常 Step 事务会处理，问题不大；但在 **`autoCommit=true` 的步骤**（例如没有事务的 tasklet 路径）中使用，PostgreSQL 会安静地把全部数据读进来。

### 2.2 `JdbcPagingItemReader`——其实就是 Keyset 分页

很多人以为分页就是 OFFSET。Spring Batch 的 `JdbcPagingItemReader` 一旦给了 `sortKey`，生成的是**键集查询**：第一页 `LIMIT n`，从第二页起追加 `WHERE sort_key > ?`。

```java
@Bean
public JdbcPagingItemReader<Member> reader(DataSource dataSource) throws Exception {
    Map<String, Object> params = Map.of("status", "ACTIVE");

    return new JdbcPagingItemReaderBuilder<Member>()
            .name("remindReader")
            .dataSource(dataSource)
            .queryProvider(queryProvider(dataSource))
            .parameterValues(params)
            .rowMapper((rs, n) -> new Member(rs.getLong("id"), rs.getString("email")))
            .pageSize(1000)
            .build();
}

@Bean
public SqlPagingQueryProviderFactoryBean queryProvider(DataSource dataSource) {
    SqlPagingQueryProviderFactoryBean provider = new SqlPagingQueryProviderFactoryBean();
    provider.setDataSource(dataSource);
    provider.setSelectClause("select id, email");
    provider.setFromClause("from member");
    provider.setWhereClause("where status = :status");
    provider.setSortKey("id");
    return provider;
}
```

官方文档把一条条件说得很死。

> It is important to have a unique key constraint on the `sortKey` to guarantee that no data is lost between executions.

**`sortKey` 上没有唯一约束和索引，行就会在分页边界处丢失或重复。** 例如只按 `created_at` 排序，同一秒写入的行跳在边界上时会被 `> ?` 丢掉。实战中用 `(created_at, id)` 这样的唯一复合键，或者干脆用主键做排序键。重启时读取器用最后一次的 `sortKey` 值定位第一页，这个值不唯一，重启点也会错。

### 2.3 `JpaPagingItemReader` / `RepositoryItemReader`——OFFSET 的坑

JPA 系的读取器内部用 `setFirstResult` / `setMaxResults`，也就是 **OFFSET / FETCH**。随之而来三种成本。

1. **越往后越 `O(N)`。** `OFFSET 1,199,000` 要先数过并丢掉前面 120 万行才返回 1000 行，有索引也减不掉扫描。
2. **每页清空持久化上下文。** `JpaPagingItemReader` 会调用 `EntityManager.clear()`。内存安全了，但同一事务里回溯前一条数据的逻辑会坏。
3. **`RepositoryItemReader` 返回 `Page` 时每页多一条 `count` 查询。** 分块 1000 就是每千条一次。

1200 万条规模下，首页和末页的处理时间能差十倍以上。出路有三条。

- **换成 `JdbcPagingItemReader`。** 不需要实体时最简单、收益最大。
- **继承 `AbstractPaginatedDataItemReader` 写自定义 Keyset 读取器**，在 `doPageRead()` 里直接写 `WHERE (created_at, id) > (?, ?)`（也就是[游标分页实战设计](/zh/posts/cursor-pagination-design/)里整理的做法）。
- **把排序键固定为主键并切分范围**，自然过渡到第5节的分区。

### 2.4 `pageSize` 和 `chunkSize` 要对齐

文档建议的是**较大的 `pageSize` 加同样大小的提交间隔**。`pageSize=1000`、`chunk=1000` 时一次查询正好对应一个分块。`pageSize=100`、`chunk=1000` 是每个分块十次查询；`pageSize=1000`、`chunk=100` 则取来又丢掉。几乎没有理由让两者不同。

## 3. Writer：`JdbcBatchItemWriter` 与 `JpaItemWriter`

### 3.1 `JdbcBatchItemWriter`

通过 `NamedParameterJdbcTemplate` 执行批处理。真正的性能来自**打开驱动的批量重写**。

```properties
# MySQL Connector/J——多条 INSERT 重写成一条多值 INSERT
spring.datasource.url=jdbc:mysql://db:3306/app?rewriteBatchedStatements=true

# PostgreSQL pgJDBC——批量 INSERT 合并为多值语句
spring.datasource.url=jdbc:postgresql://db:5432/app?reWriteBatchedInserts=true
```

这两个开关关着时，JDBC 的 `addBatch()` **几乎等于一条一条发**。往返次数不变，“明明用了批处理还是慢”大多输在这里。

```java
@Bean
public JdbcBatchItemWriter<Mail> writer(DataSource dataSource) {
    return new JdbcBatchItemWriterBuilder<Mail>()
            .dataSource(dataSource)
            .sql("insert into mail_queue (member_id, subject, created_at) values (:memberId, :subject, :createdAt)")
            .beanMapped()
            .build();
}
```

`beanMapped()` 按属性名填充参数。属性名与 SQL 参数不同时，用 `itemSqlParameterSourceProvider` 显式映射。

### 3.2 `JpaItemWriter`

默认行为是 `EntityManager.merge()`。**merge 是“有则更新、无则插入”，实体不在持久化上下文里时，会先发一条 SELECT。** 纯新增的批处理里，这条 SELECT 完全是浪费。

```java
@Bean
public JpaItemWriter<Mail> writer(EntityManagerFactory emf) {
    JpaItemWriter<Mail> writer = new JpaItemWriter<>(emf);
    writer.setUsePersist(true);   // 用 persist 代替 merge——省掉 SELECT
    return writer;
}
```

`setClearPersistenceContext(true)` 是默认值（5.1 起），每个分块清空上下文。内存安全，但同一事务里回溯前面的条目会多发 SELECT。

| | `JdbcBatchItemWriter` | `JpaItemWriter` |
|---|---|---|
| SQL 控制 | 自己写（调优空间最大） | JPA 生成 |
| 纯新增 | 开批量重写后极快 | 需要 `usePersist(true)` |
| 更新 | 需 `CASE WHEN` 或临时表 | `merge` 很自然 |
| 实体生命周期 | 无（审计、事件不触发） | `@PrePersist`、`@LastModifiedDate` 生效 |
| 大批量性能 | 最好 | 中等（持久化上下文成本） |

**大批量新增用 `JdbcBatchItemWriter`，需要实体事件或审计用 `JpaItemWriter`**，这是实战的界线。两者混用时注意顺序：先让 JPA writer flush，再交给 JDBC writer，因为共用一个事务，flush 时点错开会出问题。

## 4. Retry、Skip 与事务相遇的地方（核心）

这是 6.0 变化最大、也最容易被误解的部分。

### 4.1 重试在分块事务“内部”原地执行

5.x 的重试是 **stateful retry**：基于 Spring Retry，分块写入失败就**回滚事务，再在新事务里重放整个分块**。6.0 的新分块模型使用 Spring Framework 7 的 stateless retry，**在同一个分块事务里再次调用处理器或写入器**，不回滚，原地重试。

```mermaid
sequenceDiagram
  participant S as 分块 Step
  participant T as 事务
  participant D as 数据库
  S->>T: 开始 1000 条分块
  T->>D: BEGIN
  S->>D: INSERT 1000 条（第 1 次）
  D-->>S: 约束违反异常
  Note over S,D: 5.x 回滚后在新事务里重放分块
  Note over S,D: 6.x 在同一事务里原地重试
  S->>D: 再次 INSERT（第 2 次）
  D-->>S: PostgreSQL 事务已 aborted
  S->>T: 尝试提交
  T-->>S: 失败并回滚分块
```

问题在于：**让事务不可用的异常，重试救不回来。**

- **PostgreSQL 只要一条语句失败，整个事务就进入 aborted 状态。** 之后同一事务里的任何语句都只返回 `current transaction is aborted, commands ignored until end of transaction block`。原地重试就在这个坏状态里再发 INSERT，必然失败。
- **JPA flush 失败**同理。`EntityManager` 坏了，同一事务里不能再 flush。
- **失败尝试的副作用不会撤销。** 原地重试之间没有回滚，第 1 次写了一半，第 2 次会在其之上再写。

所以规则变了。

> **只对“无副作用或幂等”的异常使用重试；会把事务弄坏的异常必须用 `skip`。**

`skip` 不一样。发生 skip 时，**分块被回滚，然后逐条扫描重试（chunk scanning）**。每条在自己的事务里处理，PostgreSQL 的 aborted 事务就在这里被切开。

```java
new StepBuilder("remindStep", jobRepository)
    .<Member, Mail>chunk(1000)
    .transactionManager(transactionManager)
    .reader(reader)
    .processor(processor)
    .writer(writer)
    .faultTolerant()
    .skip(DataIntegrityViolationException.class)   // 会弄坏事务的异常
    .skip(FlatFileParseException.class)
    .skipLimit(500)
    .retry(TransientDataAccessException.class)     // 无副作用的瞬时错误
    .retryLimit(2)                                 // 重试 2 次 = 最多 3 次尝试
    .build();
```

### 4.2 `retryLimit(n)` 的含义变了

这是最安静的坑。能编译，也不报警告。

| 设置 | 5.x（总尝试次数） | 6.x 新模型（重试次数） |
|---|---|---|
| `retryLimit(1)` | 1 次（不重试） | 2 次（重试 1 次） |
| `retryLimit(3)` | 3 次（重试 2 次） | 4 次（重试 3 次） |
| `retryLimit(0)` | 不可用 | 1 次（不重试） |

内部映射到 `RetryPolicy.Builder#maxRetries(n)`。想保持 5.x 的尝试次数，**要减一**。

还有一点：**写入的重试以整个分块为单位。** 分块里的 1000 条共用一个重试预算，而读取和处理是按条目计算。“1000 条里 3 条失败，各重试 3 次”不是这个意思，而是“整个分块重试 3 次”。

另外，XML（`retry-limit`）和旧的 `chunk(int, PlatformTransactionManager)` **保持 5.x 语义**。一个项目里混用两种模型，重试次数会因步骤而异。

### 4.3 监听器异常现在是“致命”的

5.x 里，`ItemReadListener`、`ItemProcessListener`、`ItemWriteListener` 抛出的异常会被包成 `StepListenerFailedException`，**当作条目失败处理**：可以重试，skip 策略允许时该条目被跳过、步骤照样成功。

6.x 把这当成框架缺陷。监听器是 read/process/write 阶段周边的扩展点而不是其一部分，方法签名也不声明异常。因此**监听器异常不再走重试或 skip，而是以 `FatalStepExecutionException` 让步骤立即失败**（`StepListenerFailedException` 已标记为待移除）。

- 在监听器内部捕获异常并记录日志。
- 想跳过或重试的错误，要在 **reader、processor、writer** 里抛出，不要放在监听器里。

### 4.4 `ChunkListener` 回调全部移入分块事务

5.x 里三个回调跑在三种事务上下文：`beforeChunk` 在事务内，`afterChunk` 在**提交之后**，`afterChunkError` 在回滚后的 `afterCompletion` 回调里。6.x 三个都在分块事务**内部**调用。

| 回调 | 6.x 的调用时点 |
|---|---|
| `beforeChunk` | 分块读取完毕、处理之前 |
| `afterChunk` | 分块写入完毕、**提交之前** |
| `onChunkError` | 处理或写入失败时、**回滚之前** |

由此产生两种常见错误。

1. **不要在 `afterChunk` 里做“提交后的外部通知”。** `afterChunk` 之后提交仍可能失败。通知已经发出而分块回滚，数据与通知就不一致了。提交后的工作应放到 **`TransactionExecutionListener`**，或装饰事务管理器。
2. **`onChunkError` 里的数据库操作会加入即将回滚的事务。** 失败日志要落库必须用 **`PROPAGATION_REQUIRES_NEW`**。

## 5. 并行与扩展：多线程 Step、本地分块、分区

### 5.1 多线程 Step——6.0 里只有“处理”并行

5.x 加上 `taskExecutor` 后，整个分块（读、处理、写）都在工作线程里跑。6.0 的并发模型按 producer-consumer 重写，结果不一样了。

- **只有 `ItemProcessor` 会被多线程调用。** 处理逻辑必须线程安全。
- **读写仍在主线程串行执行。** Reader/Writer 不再需要同步，但**读写速度成了吞吐上限**。
- 工作线程的事务不会传播进分块事务。处理里需要事务就用 `PROPAGATION_REQUIRED` 自己开。
- 线程池大小要不小于并发数。`DataSource` 池不够时，步骤不是在干活而是在池上等。

**也就是说，5.x 里为了“并行写入”而加的 `taskExecutor`，在 6.x 里没有那个效果了。** 升级后觉得“批处理变慢了”，很大一部分来自这里。

### 5.2 本地分块（6.0 新增）

`ChunkTaskExecutorItemWriter` 把分块委派给本地线程池——把远程分块搬到了本地线程。

```java
@Bean
public ChunkTaskExecutorItemWriter<Mail> chunkWriter(ChunkProcessor<Mail> chunkProcessor) {
    ThreadPoolTaskExecutor executor = new ThreadPoolTaskExecutor();
    executor.setCorePoolSize(4);
    executor.setThreadNamePrefix("chunk-worker-");
    executor.setWaitForTasksToCompleteOnShutdown(true);
    executor.afterPropertiesSet();
    return new ChunkTaskExecutorItemWriter<>(chunkProcessor, executor);
}
```

6.0 里需要 `spring-batch-integration` 依赖，但**从 6.1 起该类移到 `org.springframework.batch.core.step.item`**，不再需要集成模块（旧包保留为废弃子类）。真正干活的 `ChunkProcessor` 用 6.1 的 `DefaultChunkProcessor` 比较方便。

重要的是**责任转移**。文档写得很清楚：

> transaction management of the chunk as well as fault tolerance features (like retry, skip, chunk scanning, etc) are not handled by the `ChunkTaskExecutorItemWriter` nor the driving step, and are the responsibility of the delegate chunk processor.

也就是说，事务边界、Skip/Retry、分块扫描都要**在 `ChunkProcessor` 里自己处理**。6.0.2 之前这里有计数聚合与异常传播的缺陷，6.0.3 才收拾干净。在步骤上配 skip 策略却变成**整块被跳过**而不是按条跳过，也源于此。

### 5.3 分区——大规模的标准做法

按 key 范围切分数据，让**每个分区拥有独立的 `StepExecution`、`ExecutionContext` 和事务**。这份独立带来三件事。

- **线程安全**：每个分区有各自的 Reader/Writer（Step 作用域）。
- **可重启**：`saveState=true` 保存每个分区的进度。
- **故障隔离**：一个分区失败不影响其他分区完成。

```java
@Bean
public Partitioner rangePartitioner() {
    return gridSize -> {
        Map<String, ExecutionContext> result = new HashMap<>();
        long size = 1_000_000L;
        for (int i = 0; i < gridSize; i++) {
            ExecutionContext ctx = new ExecutionContext();
            ctx.putLong("from", i * size);
            ctx.putLong("to", (i + 1) * size);
            result.put("partition-" + i, ctx);
        }
        return result;
    };
}

@Bean
public TaskExecutorPartitionHandler partitionHandler(Step workerStep, TaskExecutor taskExecutor) {
    TaskExecutorPartitionHandler handler = new TaskExecutorPartitionHandler();
    handler.setStep(workerStep);
    handler.setTaskExecutor(taskExecutor);
    handler.setGridSize(8);
    return handler;
}
```

工作步骤的 Reader 用 `@StepScope` 接收 `#{stepExecutionContext['from']}`，以 `WHERE id >= :from AND id < :to` 缩小范围。分区唯一的硬性条件是**范围不重叠、不缺口**。边界算错一位就会安静地重复发送，统一用 `from <= id < to` 这样的半开区间。

`DataSource` 池要**不少于并发分区数**。8 个分区 + 主线程 + 其他占连接的作业，`maximumPoolSize` 需要 10 到 12。池被榨干时，批处理不是“变慢”，而是像死锁一样停住（[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)）。

```mermaid
flowchart TB
  A["大规模 Step"] --> B{"处理是瓶颈吗"}
  B -->|"是"| C["taskExecutor<br/>6.0 起只并行处理"]
  B -->|"不是"| D{"写入是瓶颈吗"}
  D -->|"是"| E["本地分块<br/>ChunkTaskExecutor<br/>ItemWriter"]
  D -->|"读写都要，且需重启"| F["分区<br/>TaskExecutorPartition<br/>Handler"]
  C --> G["Reader 与 Writer 在主线程<br/>保留 saveState"]
  E --> H["事务与 Skip 由<br/>ChunkProcessor 负责"]
  F --> I["每个分区一个 StepExecution<br/>saveState=true 可重启"]
```

### 5.4 怎么选

| 场景 | 选择 | 理由 |
|---|---|---|
| CPU 密集型加工（加密、转换） | 多线程 Step | 只并行处理就够 |
| 写入是瓶颈、重启不太重要 | 本地分块 | 按分块并行写 |
| 数百万以上、必须能重启 | 分区 | 独立 StepExecution + saveState |
| 外部 API 慢 | 分区 + 退避 | 分区隔离 + [熔断与重试](/zh/posts/circuit-breaker-and-retry-design/) |

## 6. 生产检查清单

### 6.1 `JobRepository` 隔离级别

`create*` 操作的默认隔离级别是 **`ISOLATION_SERIALIZABLE`**。历史更准确，但多个作业同时跑会争用和等锁。并发较多时考虑 `READ_COMMITTED` 或 `REPEATABLE_READ`。

```properties
spring.batch.jdbc.isolation-level-for-create=READ_COMMITTED
```

用 `@EnableJdbcJobRepository` 显式配置时，通过注解属性指定。

### 6.2 必须清理 `BATCH_*` 表

`BATCH_STEP_EXECUTION`、`BATCH_JOB_EXECUTION`、`BATCH_STEP_EXECUTION_CONTEXT` 每次执行都会增长。一天 4 次 × 365 天 × 10 个步骤，一年就超过 1.4 万行，而 `ExecutionContext` 是 JSON，单行可能几十 KB。定好保留期，另设归档或删除的作业。

`ExecutionContext` 本身也不能无限膨胀。序列化列 `maxVarCharLength` 默认 **2500 字符**，超出会让 `JobExecution` 失败。如果每个分块都往 `ExecutionContext` 里累加计数，先怀疑这个上限。

### 6.3 真的跑一遍重启场景

只有 `saveState=true` 的 Reader/Writer 能重启。实际验证：

- 中途杀掉时，已处理的行会不会再处理一遍（是否幂等）。
- `JdbcPagingItemReader` 能否用最后的 `sortKey` 精确恢复起点。
- `JpaPagingItemReader` 是**按页回退**的，可能退到上次分块保存点之前。没有幂等就会重复处理。
- 游标类 Reader 打开 `saveState` 容易恢复错位。不需要重启就明确写 `saveState=false`。

### 6.4 上线前检查清单

- [ ] 生产批处理是不是只引了 `spring-boot-starter-batch`（无资源）。
- [ ] 是不是把 Boot 自动配置和 `@EnableBatchProcessing` 混在一起，导致建表责任消失。
- [ ] `JdbcPagingItemReader` 的 `sortKey` 是否有唯一约束和索引。
- [ ] `pageSize` 与 `chunkSize` 是否一致。
- [ ] 大批量写入路径是否打开了 `rewriteBatchedStatements` / `reWriteBatchedInserts`。
- [ ] 纯新增是否还在用 `JpaItemWriter` 默认的 `merge()`。
- [ ] `retryLimit` 是否从 5.x 原样抄过来（大了 1）。
- [ ] 会把事务弄成 aborted 的异常是否留在 `retry` 而没进 `skip`。
- [ ] 监听器是否在往外抛异常（现在会让步骤立即失败）。
- [ ] `afterChunk` 里是否有提交后的外部通知。
- [ ] 是否还指望多线程 Step 给出 5.x 那样的并行写入。
- [ ] 分区范围是否不重叠、不缺口（统一半开区间）。
- [ ] `DataSource` 池是否不小于并发线程数。
- [ ] 是否清楚 `BATCH_*` 的清理策略与 `ExecutionContext` 的大小上限。

## 结语

大规模批处理更像是一门**知道出错时会怎样**的技术，而不是把它写快的技术。6.0 把重试改成原地执行，不是为了性能，而是为了让事务语义变简单；代价是“靠重试恢复的错误”和“只能靠 skip 恢复的错误”被清楚地分开了。理解这条界线之后，Reader/Writer 的选择反而简单：读用 Keyset 保持恒定，写靠批量重写一次完成，失败用 skip 收到单条粒度；还需要更多并行，就用分区把数据切开。

配套阅读：[游标分页实战设计](/zh/posts/cursor-pagination-design/)、[Spring @Transactional 实战陷阱](/zh/posts/spring-transactional-pitfalls/)、[JPA N+1 与抓取策略](/zh/posts/jpa-n-plus-one-and-fetch-strategy/)、[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)、[熔断与重试实战设计](/zh/posts/circuit-breaker-and-retry-design/)、[Spring Boot 4 虚拟线程](/zh/posts/spring-boot-4-virtual-threads/)。
