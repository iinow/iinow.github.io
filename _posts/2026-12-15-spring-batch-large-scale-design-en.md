---
layout: post
title: "Spring Batch 6 at Scale: Readers, Retry/Skip Transaction Traps, Local Chunking & Partitioning"
summary: "A 12-million-row batch went from 40 minutes to 6 hours after a Spring Boot 4 upgrade. Reader choice, retry/skip transaction traps, and parallelism in Batch 6."
image: /img/og/spring-batch-large-scale-design-en.png
image_alt: "Spring Batch 6 at Scale: Readers, Retry/Skip Transaction Traps, Local Chunking & Partitioning"
category: Dev
lang: en
ref: spring-batch-large-scale-design
permalink: /en/posts/spring-batch-large-scale-design/
---

<dl class="facts">
  <div><dt>Batch 6.0</dt><dd>2025<small>.12</small></dd></div>
  <div><dt>retryLimit</dt><dd>retries</dd></div>
  <div><dt>Reader</dt><dd>Keyset</dd></div>
  <div><dt>Parallel</dt><dd>Partition</dd></div>
</dl>

## “12 million rows, and it took six hours”

It was a settlement reminder mail job. Twelve million members, chunk size 1,000, and a run time of six hours and twenty minutes. The day before it had taken forty minutes. The only thing that changed was **moving from Spring Boot 3.5 to 4.0**.

The logs showed an extra `select count(*)` after every chunk, and chunk processing time that grew monotonically as the reader moved forward. Around the three-thousandth page, a single chunk took four seconds. There were three causes.

1. `RepositoryItemReader` with `Pageable` is **OFFSET paging**, so it degrades the further it goes.
2. `JpaItemWriter` defaults to **`merge()`**, so every insert-first row still triggered a SELECT.
3. `retryLimit(3)` meant “three attempts total” in 5.x but **“three retries, four attempts”** in 6.x, so a failing chunk ran one extra time.

Spring Batch 6 is not a routine upgrade. The domain model became immutable, the chunk processing engine was reimplemented, and retries now happen **in place, inside the same chunk transaction**. Plenty of values tuned with 5.x instincts behave differently.

This article follows the order in which large jobs actually break.

1. **What changed in Boot 4 / Batch 6, and which starter to pick** (section 1)
2. **Readers: when a cursor, and why paging has to be keyset** (section 2)
3. **Writers: the real difference between `JdbcBatchItemWriter` and `JpaItemWriter`** (section 3)
4. **Where retry and skip meet transactions — the core of this article** (section 4)
5. **Multi-threaded step vs local chunking vs partitioning** (section 5)
6. **Production checklist** (section 6)

## 1. The shape of Spring Boot 4 + Spring Batch 6

### 1.1 The starter split in two

Spring Batch 6.0 went GA in December 2025, and 6.1 arrived on November 19, 2026. The minimum Java version is still 17, but the framework generation underneath moved: Spring Framework 7, Spring Integration 7, Spring Data 4, Spring AMQP 4, Spring for Apache Kafka 4, Micrometer 1.16.

The first thing you hit is the **starter split**.

```gradle
// In-memory (resourceless) batch — metadata is stored nowhere
implementation 'org.springframework.boot:spring-boot-starter-batch'

// Only if you need JDBC metadata (the BATCH_* tables)
implementation 'org.springframework.boot:spring-boot-starter-batch-jdbc'
```

Since Boot 4.0, `spring-boot-starter-batch` alone gives you a **`ResourcelessJobRepository`** (introduced in 3.4 / Batch 5.2, promoted to the default in 6.0). Having a `DataSource` bean no longer switches you to a JDBC repository; you have to opt in.

What that means in production matters more than the dependency list.

| | `ResourcelessJobRepository` (default) | JDBC `JobRepository` |
|---|---|---|
| Restart a failed job | No — there is no ExecutionContext | Yes, from the last saved point |
| Duplicate run of a completed job | Not detected (every run is new) | `JobInstanceAlreadyCompleteException` |
| Several instances (pods) | Each has its own disconnected view | The database is the single truth |
| Execution history | None | `BATCH_*` tables |
| Tests | `JobRepositoryTestUtils` throws `UnsupportedOperationException` | Works |

`JobRepositoryTestUtils.removeJobExecutions()` calls `deleteJobExecution()`, which the resourceless implementation does not support. If your tests need a clean slate, `@DirtiesContext` to start a fresh context is the practical route. Boot 4 also split the test starter into `spring-boot-starter-batch-test` and `spring-boot-starter-batch-jdbc-test`, so match it to the starter you use.

**For a production job, use `spring-boot-starter-batch-jdbc`.** Unless you have a specific reason to go resourceless, there is no reason to give up restart and duplicate detection.

```mermaid
flowchart TB
  A["spring-boot-starter-batch"] --> B{"Store batch metadata in a DB"}
  B -->|"No — one-shot or tests"| C["ResourcelessJobRepository<br/>no restart, no duplicate check"]
  B -->|"Yes — production"| D["spring-boot-starter-<br/>batch-jdbc"]
  D --> E{"Auto-config or explicit config"}
  E -->|"Auto-config"| F["spring.batch.jdbc.* properties<br/>BATCH_* tables created"]
  E -->|"Explicit"| G["@EnableBatchProcessing<br/>+ @EnableJdbcJobRepository"]
  G --> H["Or extend<br/>JdbcDefaultBatch<br/>Configuration"]
```

### 1.2 Configuration: `@EnableBatchProcessing` now covers only the common part

In 5.x, `@EnableBatchProcessing` was tied to a JDBC-based infrastructure. In 6.0 the responsibilities split.

```java
// v5
@EnableBatchProcessing(dataSourceRef = "batchDataSource", taskExecutorRef = "batchTaskExecutor")

// v6
@EnableBatchProcessing(taskExecutorRef = "batchTaskExecutor")
@EnableJdbcJobRepository(dataSourceRef = "batchDataSource")
```

`EnableJdbcJobRepository` / `EnableMongoJobRepository` own the store-specific settings, and `@EnableBatchProcessing` handles the common attributes. In the programmatic style, extend **`JdbcDefaultBatchConfiguration`** instead of `DefaultBatchConfiguration`.

There is a trap here. **If you want Boot's auto-configuration, do not add `@EnableBatchProcessing`.** `BatchJdbcAutoConfiguration` backs off on `@ConditionalOnMissingBean(value = DefaultBatchConfiguration.class, annotation = EnableBatchProcessing.class)`, so mixing the two leaves schema initialization (`spring.batch.jdbc.initialize-schema`) in your hands.

### 1.3 The interfaces merged

- `JobRepository extends JobExplorer` — no separate `JobExplorer` bean is needed, and it is now deprecated.
- `JobOperator extends JobLauncher` — the `JobLauncher` bean is deprecated too; launch through `JobOperator`.
- `MapJobRegistry` is **optional**. Register it as a bean and it populates itself from the context (`JobRegistrySmartInitializingSingleton` is deprecated).
- The transaction manager on `JobOperatorFactoryBean` and on tasklet/chunk steps is now **optional**.
- `BatchConfigurer` is already gone.

### 1.4 The domain model is immutable

- `JobParameter` is a **record**, and the parameter name lives inside it (`JobParameters` now holds a `Set`, not a `Map`).
- Entity IDs changed from `Long` to **`long`**. Code that used the null check to mean “not saved yet” will not compile.
- **You cannot build readers and writers with a default constructor plus setters.** Required dependencies come through the constructor. The `*Builder` classes are still there, so only custom artefacts need the change.
- You cannot query “shallow” entities anymore. Avoid holding many job instances in memory, and keep the one-job-per-JVM habit.

One schema change: the sequence `BATCH_JOB_SEQ` became **`BATCH_JOB_INSTANCE_SEQ`**. Migration scripts live under `spring-batch-core/src/main/resources/org/springframework/batch/core/migration/6.0`. And **failed 5.x job instances cannot be restarted in 6.x**, because the job parameter serialization format changed. Finish or clean up failed instances before you upgrade.

### 1.5 The new chunk model

```java
// Legacy (5.x implementation) — deprecated for all of v6
new StepBuilder("step", jobRepository).<Member, Mail>chunk(1000, transactionManager)

// New implementation
new StepBuilder("step", jobRepository)
    .<Member, Mail>chunk(1000)
    .transactionManager(transactionManager)
    .reader(reader)
    .processor(processor)
    .writer(writer)
    .build();
```

The new model that starts with `chunk(int)` **is a different chunk processing engine.** The legacy `chunk(int, PlatformTransactionManager)` stays deprecated for the whole 6.x generation and keeps 5.x behaviour, but it is not maintained. Every behavioural difference in section 4 — in-place retry, listener fatality, `ChunkListener` scoping — applies to the **new model**, and the legacy method keeps the old behaviour. That is the main source of confusion during a migration.

Observability changed as well: batch metrics no longer use Micrometer's global `MeterRegistry`, so you must register an **`ObservationRegistry` bean**.

## 2. Readers: when a cursor, and why paging has to be keyset

### 2.1 `JdbcCursorItemReader` — fast, with conditions

It streams a single `ResultSet`. Simple to implement, one cursor open, so reading itself is the fastest option. Three constraints come with it.

- **Not thread-safe.** Do not share it in a multi-threaded step, and give every partition its own instance.
- **Holds a connection for the entire step.** A six-hour step holds one pooled connection for six hours; with a small pool, everything else starves.
- **You have to know how the driver fetches.**

It differs by driver.

| DB / driver | Condition for real cursor fetching | The easy thing to miss |
|---|---|---|
| MySQL (Connector/J) | `fetchSize = Integer.MIN_VALUE` + forward-only, read-only | Default loads the whole result set into memory |
| PostgreSQL (pgJDBC) | **`autoCommit = false`** and `fetchSize > 0` | With autoCommit on, `fetchSize` is ignored |
| Oracle | `fetchSize` alone is enough | The driver default is already a cursor |

Spring Batch's `JdbcCursorItemReader` lets you set `fetchSize` but does not touch autoCommit. The step transaction normally handles that for you, so the trap appears in **steps that run with `autoCommit=true`** (for example a tasklet path without a transaction): PostgreSQL then silently reads everything.

### 2.2 `JdbcPagingItemReader` — keyset paging in practice

Most people assume paging means OFFSET. Spring Batch's `JdbcPagingItemReader` with a `sortKey` builds **keyset** queries: the first page is `LIMIT n`, and from the second page on it adds `WHERE sort_key > ?`.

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

The reference documentation is blunt about one condition.

> It is important to have a unique key constraint on the `sortKey` to guarantee that no data is lost between executions.

**Without a unique constraint and an index on `sortKey`, rows disappear or duplicate at page boundaries.** Sorting only by `created_at`, for example, drops rows written in the same second when they straddle a boundary and the `> ?` comparison skips them. In practice, use a unique composite key such as `(created_at, id)`, or sort by the primary key. On restart the reader locates the first page from the last `sortKey` value, so a non-unique value also loses the restart point.

### 2.3 `JpaPagingItemReader` / `RepositoryItemReader` — the OFFSET trap

The JPA readers use `setFirstResult` / `setMaxResults`, in other words **OFFSET / FETCH**. Three costs follow.

1. **Later pages are `O(N)`.** `OFFSET 1,199,000` counts and discards 1.2 million rows before returning 1,000. An index does not remove the scan cost.
2. **The persistence context is cleared every page.** `JpaPagingItemReader` calls `EntityManager.clear()`. That is what keeps memory bounded, but logic that refers back to earlier items breaks.
3. **`RepositoryItemReader` runs a `count` query per page when the method returns `Page`.** With a chunk of 1,000, that is one count query per thousand items.

At twelve million rows, the first and last pages differ by more than ten times. There are three ways out.

- **Switch to `JdbcPagingItemReader`.** If you do not need entities, this is the cheapest big win.
- **Extend `AbstractPaginatedDataItemReader` and write a keyset reader** that uses `WHERE (created_at, id) > (?, ?)` in `doPageRead()` — the same technique from [keyset pagination in practice](/en/posts/cursor-pagination-design/).
- **Fix the sort key to the primary key and split the range**, which leads naturally into partitioning in section 5.

### 2.4 Match `pageSize` and `chunkSize`

The reference recommends a fairly large `pageSize` with a commit interval of the same size. With `pageSize=1000` and `chunk=1000`, one query maps exactly to one chunk. With `pageSize=100` and `chunk=1000` you issue ten queries per chunk; with `pageSize=1000` and `chunk=100` you fetch rows you then throw away. There is almost never a reason for the two to differ.

## 3. Writers: `JdbcBatchItemWriter` vs `JpaItemWriter`

### 3.1 `JdbcBatchItemWriter`

It executes batches through `NamedParameterJdbcTemplate`. The real performance appears when you turn on the **driver's batch rewriting**.

```properties
# MySQL Connector/J — rewrite many INSERTs into one multi-value INSERT
spring.datasource.url=jdbc:mysql://db:3306/app?rewriteBatchedStatements=true

# PostgreSQL pgJDBC — group batch INSERTs into multi-value statements
spring.datasource.url=jdbc:postgresql://db:5432/app?reWriteBatchedInserts=true
```

With these off, JDBC `addBatch()` is **close to sending one command at a time**. The round trips do not shrink, which is where most “I used a batch writer and it is still slow” reports come from.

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

`beanMapped()` fills parameters by property name. When a property name differs from the SQL parameter, use `itemSqlParameterSourceProvider`.

### 3.2 `JpaItemWriter`

The default is `EntityManager.merge()`. **Merge means “update if present, insert otherwise”, so an entity outside the persistence context costs a SELECT first.** In an insert-only job that SELECT is pure waste.

```java
@Bean
public JpaItemWriter<Mail> writer(EntityManagerFactory emf) {
    JpaItemWriter<Mail> writer = new JpaItemWriter<>(emf);
    writer.setUsePersist(true);   // persist instead of merge — skips the SELECT
    return writer;
}
```

`setClearPersistenceContext(true)` is the default (since 5.1), so the context is cleared per chunk. Memory stays bounded, but referring back to earlier items inside the same transaction issues extra SELECTs.

| | `JdbcBatchItemWriter` | `JpaItemWriter` |
|---|---|---|
| SQL control | Yours (maximum tuning room) | Generated by JPA |
| Insert-only | Very fast with batch rewriting | Needs `usePersist(true)` |
| Updates | Needs `CASE WHEN` or a staging table | `merge` is natural |
| Entity lifecycle | None (no auditing, no events) | `@PrePersist`, `@LastModifiedDate` work |
| Bulk performance | Best | Moderate (persistence context cost) |

**Bulk inserts: `JdbcBatchItemWriter`. Entity events or auditing: `JpaItemWriter`.** When mixing both, keep the order — flush through the JPA writer first, then hand off to the JDBC writer, because both share the same transaction and the flush point matters.

## 4. Where retry and skip meet transactions (core)

This is the biggest behavioural change in 6.0, and the most misunderstood part.

### 4.1 Retry runs *inside* the chunk transaction

Retry in 5.x was **stateful**: on a failed write the chunk transaction was rolled back and the whole chunk replayed in a new transaction (Spring Retry). The 6.0 chunk model uses Spring Framework 7's stateless retry, so the processor or writer is **invoked again in the same chunk transaction**. No rollback between attempts — in-place retry.

```mermaid
sequenceDiagram
  participant S as Chunk step
  participant T as Transaction
  participant D as Database
  S->>T: Start chunk of 1000 items
  T->>D: BEGIN
  S->>D: INSERT 1000 rows (attempt 1)
  D-->>S: Constraint violation
  Note over S,D: 5.x rolls back and replays the chunk in a new transaction
  Note over S,D: 6.x retries in place in the same transaction
  S->>D: INSERT again (attempt 2)
  D-->>S: PostgreSQL transaction already aborted
  S->>T: Attempt commit
  T-->>S: Fails, chunk rolled back
```

Why this matters: **an exception that makes the transaction unusable cannot be recovered by retry.**

- On **PostgreSQL, one failed statement aborts the entire transaction.** Every later statement in that transaction returns `current transaction is aborted, commands ignored until end of transaction block`. An in-place retry re-runs the INSERT in that broken state and fails every time.
- **A JPA flush failure** behaves the same way. Once the `EntityManager` is broken, the same transaction cannot flush again.
- **The side effects of the failed attempt are not undone.** There is no rollback between attempts, so anything written in attempt one is still there when attempt two runs.

So the rule changes:

> **Retry only for exceptions that are side-effect free or idempotent. Anything that breaks the transaction must be `skip`.**

`skip` is different. When a skip happens, **the chunk is rolled back and its items are re-attempted one at a time (chunk scanning).** Each item runs in its own transaction, which is exactly what breaks a PostgreSQL aborted transaction.

```java
new StepBuilder("remindStep", jobRepository)
    .<Member, Mail>chunk(1000)
    .transactionManager(transactionManager)
    .reader(reader)
    .processor(processor)
    .writer(writer)
    .faultTolerant()
    .skip(DataIntegrityViolationException.class)   // breaks the transaction
    .skip(FlatFileParseException.class)
    .skipLimit(500)
    .retry(TransientDataAccessException.class)     // transient, no side effects
    .retryLimit(2)                                 // 2 retries = 3 attempts
    .build();
```

### 4.2 `retryLimit(n)` means something else now

This is the quietest trap. It compiles and warns about nothing.

| Setting | 5.x (total attempts) | 6.x new model (retries) |
|---|---|---|
| `retryLimit(1)` | 1 attempt (no retry) | 2 attempts (1 retry) |
| `retryLimit(3)` | 3 attempts (2 retries) | 4 attempts (3 retries) |
| `retryLimit(0)` | not usable | 1 attempt (no retry) |

Internally it maps to `RetryPolicy.Builder#maxRetries(n)`. To keep the 5.x number of attempts, **subtract one**.

One more: **a write retry covers the whole chunk.** The 1,000 items in a chunk share one retry budget, while reads and processing get a budget per item. It is not “each of the 3 failing items retries 3 times”, it is “the chunk retries 3 times”.

XML (`retry-limit`) and the legacy `chunk(int, PlatformTransactionManager)` keep the **5.x meaning**. Mix both models in one project and retry counts differ by step.

### 4.3 Listener exceptions are fatal now

In 5.x, an exception from `ItemReadListener` / `ItemProcessListener` / `ItemWriteListener` was wrapped in `StepListenerFailedException` and **treated like an item failure** — retryable, and skippable if the skip policy allowed, after which the step succeeded.

6.x treats this as a framework bug. Listeners are extension points around the read/process/write phase, not part of it, and their method signatures do not declare exceptions. So **a listener exception is not subject to retry or skip; it fails the step immediately with `FatalStepExecutionException`** (`StepListenerFailedException` is deprecated for removal).

- Catch and log inside the listener instead of letting it escape.
- Throw errors you want skipped or retried from the **reader, processor or writer**, not from a listener.

### 4.4 `ChunkListener` callbacks moved inside the chunk transaction

In 5.x the three callbacks ran in three different transactional contexts: `beforeChunk` inside the transaction, `afterChunk` **after the commit**, `afterChunkError` from the `afterCompletion` callback after rollback. In 6.x all three run **inside** the chunk transaction.

| Callback | When it runs in 6.x |
|---|---|
| `beforeChunk` | After the chunk is read, before processing |
| `afterChunk` | After the chunk is written, **before the commit** |
| `onChunkError` | On a processing or writing failure, **before the rollback** |

This produces two common mistakes.

1. **Do not put “notify after commit” logic in `afterChunk`.** The commit can still fail afterwards. If you told an external system and the chunk rolled back, data and notification diverge. Move post-commit work to **`TransactionExecutionListener`**, or decorate the transaction manager.
2. **Database work inside `onChunkError` joins a transaction that is about to roll back.** If the failure log must survive, use **`PROPAGATION_REQUIRES_NEW`**.

## 5. Parallelism: multi-threaded step vs local chunking vs partitioning

### 5.1 Multi-threaded step — in 6.0 only processing is parallel

In 5.x, adding a `taskExecutor` moved the whole chunk (read, process, write) onto worker threads. 6.0 rewrote concurrency as producer-consumer, and the outcome is different.

- **Only the `ItemProcessor` is called from multiple threads.** Processing logic must be thread-safe.
- **Reading and writing happen serially on the main thread.** Readers and writers no longer need synchronization, but **read and write speed becomes the ceiling** on throughput.
- Worker-thread transactions do not join the chunk transaction. If processing needs a transaction, it must start its own with `PROPAGATION_REQUIRED`.
- Size the pool at least as large as the concurrency. If the `DataSource` pool is too small, the step does not slow down — it waits.

**If you attached `taskExecutor` in 5.x expecting parallel writes, that effect is gone in 6.x.** This is a large part of the “the batch got slower after the upgrade” feeling.

### 5.2 Local chunking (new in 6.0)

`ChunkTaskExecutorItemWriter` hands chunks to a local thread pool — remote chunking, but with local threads.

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

In 6.0 this required `spring-batch-integration`, but **from 6.1 the class moved to `org.springframework.batch.core.step.item`**, so you no longer need the integration module (the old package remains as a deprecated subclass). For the `ChunkProcessor` that does the actual work, 6.1's `DefaultChunkProcessor` is convenient.

The important part is that **responsibility moves to you**. The documentation is explicit:

> transaction management of the chunk as well as fault tolerance features (like retry, skip, chunk scanning, etc) are not handled by the `ChunkTaskExecutorItemWriter` nor the driving step, and are the responsibility of the delegate chunk processor.

Transaction boundaries, skip and retry, and chunk scanning must be handled **inside the `ChunkProcessor`**. Up to 6.0.2 there were bugs in count aggregation and exception propagation here, fixed in 6.0.3. The behaviour where a skip policy configured on the step skips **the whole chunk** instead of individual items also comes from this.

### 5.3 Partitioning — the standard for large jobs

Split the data by key range so that **each partition gets its own `StepExecution`, `ExecutionContext` and transaction**. That independence gives you three things at once.

- **Thread safety**: each partition has its own reader and writer (step scope).
- **Restartability**: with `saveState=true`, progress is saved per partition.
- **Failure isolation**: one failed partition does not stop the others.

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

Keep the worker step's reader `@StepScope` and read `#{stepExecutionContext['from']}` so the query narrows with `WHERE id >= :from AND id < :to`. The one mandatory condition for partitioning is that **the ranges do not overlap and leave no gap**. An off-by-one in the boundary arithmetic quietly sends duplicate mail — standardize on a half-open interval and stay there.

Size the `DataSource` pool at **least at the number of concurrent partitions**. Eight partitions plus the main thread plus whatever else holds a connection means a `maximumPoolSize` around 10 to 12. When the pool runs dry the job does not just slow down, it sits in a deadlock-like wait ([timeouts and connection pools](/en/posts/timeout-and-connection-pool-design/)).

```mermaid
flowchart TB
  A["Large step"] --> B{"Processing is the bottleneck"}
  B -->|"Yes"| C["taskExecutor<br/>processing only since 6.0"]
  B -->|"No"| D{"Writing is the bottleneck"}
  D -->|"Yes"| E["Local chunking<br/>ChunkTaskExecutor<br/>ItemWriter"]
  D -->|"Read and write, restart needed"| F["Partitioning<br/>TaskExecutorPartition<br/>Handler"]
  C --> G["Reader and writer on the main thread<br/>saveState preserved"]
  E --> H["Transaction and skip are<br/>the ChunkProcessor's job"]
  F --> I["StepExecution per partition<br/>saveState=true, restartable"]
```

### 5.4 Choosing

| Situation | Choice | Why |
|---|---|---|
| CPU-heavy transformation (crypto, mapping) | Multi-threaded step | Parallel processing is all you need |
| Writing is the bottleneck, restart is less critical | Local chunking | Parallel writes per chunk |
| Millions of rows, restart required | Partitioning | Independent StepExecution + saveState |
| Slow external API calls | Partitioning + backoff | Partition isolation + [retry design](/en/posts/circuit-breaker-and-retry-design/) |

## 6. Production checklist

### 6.1 `JobRepository` isolation level

The default isolation for `create*` operations is **`ISOLATION_SERIALIZABLE`**. History stays exact, but concurrent jobs contend and wait on locks. If you run several jobs at once, consider `READ_COMMITTED` or `REPEATABLE_READ`.

```properties
spring.batch.jdbc.isolation-level-for-create=READ_COMMITTED
```

When configuring explicitly with `@EnableJdbcJobRepository`, set it as an annotation attribute.

### 6.2 Clean the `BATCH_*` tables

`BATCH_STEP_EXECUTION`, `BATCH_JOB_EXECUTION` and `BATCH_STEP_EXECUTION_CONTEXT` grow with every run. Four runs a day × 365 days × ten steps is more than fourteen thousand rows a year, and the JSON `ExecutionContext` can be tens of kilobytes per row. Set a retention period and keep a job that archives or deletes.

Keep the `ExecutionContext` itself small, too. The serialized column `maxVarCharLength` defaults to **2,500 characters**, and exceeding it fails the `JobExecution`. If some code accumulates counters in the `ExecutionContext` on every chunk, suspect that limit first.

### 6.3 Rehearse the restart

Only readers and writers with `saveState=true` restart. Actually verify:

- Kill it mid-run: are already-processed rows processed again (is it idempotent)?
- Does `JdbcPagingItemReader` restore the exact point from the last `sortKey`?
- `JpaPagingItemReader` restarts **at page granularity**, which can be behind the last saved chunk — without idempotency you get duplicates.
- Cursor readers with `saveState` enabled are easy to restore incorrectly. If you do not need restart, say so with `saveState=false`.

### 6.4 Before you deploy

- [ ] A production job is not running on `spring-boot-starter-batch` (resourceless) alone.
- [ ] Boot auto-config and `@EnableBatchProcessing` are not mixed, silently dropping schema initialization.
- [ ] `JdbcPagingItemReader`'s `sortKey` has a unique constraint and an index.
- [ ] `pageSize` equals `chunkSize`.
- [ ] Bulk insert paths have `rewriteBatchedStatements` / `reWriteBatchedInserts` enabled.
- [ ] Insert-only jobs do not use `JpaItemWriter`'s default `merge()`.
- [ ] `retryLimit` values were not copied over from 5.x unchanged (they are one too high).
- [ ] Exceptions that abort the transaction are in `skip`, not in `retry`.
- [ ] Listeners do not let exceptions escape (that now kills the step).
- [ ] `afterChunk` does not notify external systems before the commit.
- [ ] A multi-threaded step is not expected to give 5.x-style parallel writes.
- [ ] Partition ranges do not overlap and leave no gaps (half-open intervals).
- [ ] The `DataSource` pool is at least as large as the concurrency.
- [ ] You know the retention rule for `BATCH_*` and the `ExecutionContext` size limit.

## Closing

Large batch jobs are less about making things fast than about **knowing what happens when they are wrong**. Moving retry in place in 6.0 was not a performance change; it was an attempt to simplify transaction semantics, and the price is a sharper line between errors that retry recovers and errors that only skip recovers. Once that boundary is clear, choosing readers and writers gets simpler: read with a steady keyset, write in one batch with rewriting on, and narrow failures with skip down to a single item. If you need more parallelism, split the data with partitioning.

Related reading: [keyset pagination in practice](/en/posts/cursor-pagination-design/), [Spring @Transactional pitfalls](/en/posts/spring-transactional-pitfalls/), [JPA N+1 and fetch strategies](/en/posts/jpa-n-plus-one-and-fetch-strategy/), [timeouts and connection pools](/en/posts/timeout-and-connection-pool-design/), [circuit breakers and retries](/en/posts/circuit-breaker-and-retry-design/), [virtual threads in Spring Boot 4](/en/posts/spring-boot-4-virtual-threads/).
