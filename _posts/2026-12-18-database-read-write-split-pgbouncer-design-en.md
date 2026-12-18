---
layout: post
title: "Database Read/Write Splitting & PgBouncer in Practice — LazyConnectionDataSourceProxy, Replication Lag, and Read-Your-Own-Writes"
summary: "Read/write splitting: LazyConnectionDataSourceProxy routing, propagation, PgBouncer 1.26.2 pooling, replication lag, hot standby, and Read-Your-Own-Writes."
image: /img/og/database-read-write-split-pgbouncer-design-en.png
image_alt: "Database Read/Write Splitting & PgBouncer in Practice — LazyConnectionDataSourceProxy, Replication Lag, and Read-Your-Own-Writes"
category: Dev
lang: en
ref: database-read-write-split-pgbouncer-design
permalink: /en/posts/database-read-write-split-pgbouncer-design/
---

<dl class="facts">
  <div><dt>PgBouncer</dt><dd>1.26.2</dd></div>
  <div><dt>prepared</dt><dd>200</dd></div>
  <div><dt>standby wait</dt><dd>30<small>s</small></dd></div>
  <div><dt>RYOW</dt><dd>LSN</dd></div>
</dl>

## You added a second database, and reads still go to the primary

When traffic grows, the first remedy that comes to mind is **read/write splitting**. Send writes to the primary and reads to a streaming replica, and put PgBouncer in front of the application to cut connection counts. The diagram looks simple enough. Yet once it is running, the replica's read traffic is close to zero and the primary's connection count has not dropped.

The cause is usually one of three things. First, Spring's connection-acquisition order makes **read-only transactions leak to the primary**. Second, transaction semantics such as `REQUIRED` propagation and the first-level cache **override the routing decision**. Third, PgBouncer's **transaction pooling and prepared statements** interact and produce errors. Once routing works, you meet **replication lag** and **Read-Your-Own-Writes (RYOW)**: "I just saved it, and it is gone when I reopen it."

This article covers Spring Boot 4.2 (Framework 7.1), PostgreSQL, and PgBouncer 1.26.2:

1. Why `AbstractRoutingDataSource` and `LazyConnectionDataSourceProxy` part ways, and what changed in 6.1.2+
2. Where transaction propagation (`REQUIRED`, `REQUIRES_NEW`, `SUPPORTS`) meets `readOnly`
3. The PgBouncer 1.26.2 security release, the three pooling modes, what is not allowed in transaction pooling, and how to work around it
4. Measuring replication lag with LSNs, and the conflict between `max_standby_streaming_delay` and `hot_standby_feedback`
5. Guaranteeing RYOW with TTL pins, LSN watermarks, `synchronous_commit = remote_apply`, and a fallback circuit breaker

The pitfalls of `@Transactional` itself are covered in [Spring @Transactional Pitfalls](/en/posts/spring-transactional-pitfalls/); here we focus on what happens after read-only routing is in place.

## 1. Why read/write splitting does not work as expected — the AbstractRoutingDataSource trap

### 1.1 The usual routing setup

The most widely copied example creates two `DataSource` beans (primary and replica), wraps them in `AbstractRoutingDataSource`, and has `determineCurrentLookupKey()` pick the target by checking `TransactionSynchronizationManager.isCurrentTransactionReadOnly()`.

```java
public class ReadWriteRoutingDataSource extends AbstractRoutingDataSource {
    @Override
    protected Object determineCurrentLookupKey() {
        return TransactionSynchronizationManager.isCurrentTransactionReadOnly()
            ? "replica" : "primary";
    }
}
```

The idea — services annotated `@Transactional(readOnly = true)` go to the replica, everything else goes to the primary — is right. The problem is **when `determineCurrentLookupKey()` is called**.

### 1.2 It is about the order of connection acquisition

Follow the start of a transaction:

1. `JpaTransactionManager.doBegin()` creates the `EntityManager` and calls `HibernateJpaDialect.beginTransaction()`, which obtains a JDBC `Connection` **first** — it has to apply the isolation level, read-only flag, and flush mode to that connection.
2. At that point `DataSource.getConnection()` is invoked, and `AbstractRoutingDataSource` immediately calls `determineCurrentLookupKey()`.
3. `TransactionSynchronizationManager.prepareSynchronization()` runs **after** that. `isCurrentTransactionReadOnly()` returns `true` only once the synchronization attributes are populated — after step 2.

```mermaid
sequenceDiagram
  participant C as Caller
  participant TM as JpaTransactionManager
  participant D as AbstractRoutingDataSource
  participant P as Primary pool
  participant S as TransactionSynchronizationManager
  C->>TM: getTransaction(readOnly = true)
  TM->>D: doBegin · getConnection()
  D->>S: isCurrentTransactionReadOnly()
  S-->>D: false · synchronization not set yet
  D->>P: lookupKey = primary
  TM->>S: prepareSynchronization · readOnly = true
  Note over TM,S: connection already bound to the primary
```

As a result, even a read-only transaction sees `false` when the key is chosen, and every transaction goes to the primary. The code reads as if it were correct, yet it leaves no trace in the logs or dashboards. `DataSourceTransactionManager` has the same shape: it obtains the connection first and applies readOnly afterwards. Hibernate also adjusts `FlushMode` inside `beginTransaction()`, so the early connection acquisition in `doBegin()` is unavoidable.

### 1.3 Defer physical connection acquisition with LazyConnectionDataSourceProxy

The fix is to not take a physical connection until the **first `Statement` is created**. That is what `LazyConnectionDataSourceProxy` does. At transaction start it hands back only a `ConnectionProxy` handle; the actual JDBC connection is fetched when the first SQL is sent. By then `prepareSynchronization()` has finished and `isCurrentTransactionReadOnly()` returns the right value. The javadoc also states that no connection is obtained before the first Statement is created, and `commit()`/`rollback()` finish without a connection if no Statement was ever created.

So you do not have to throw away the routing code. Just wrap the routing `DataSource` in one layer of `LazyConnectionDataSourceProxy`.

```java
AbstractRoutingDataSource routing = new ReadWriteRoutingDataSource();
routing.setTargetDataSources(targets);          // "primary", "replica"
routing.setDefaultTargetDataSource(primary);
routing.afterPropertiesSet();

return new LazyConnectionDataSourceProxy(routing);
```

### 1.4 Spring Framework 6.1.2+ — setReadOnlyDataSource is enough

Since Spring Framework **6.1.2**, `LazyConnectionDataSourceProxy.setReadOnlyDataSource(replicaDataSource)` exists (issue #31785). You no longer need to write `AbstractRoutingDataSource` and `determineCurrentLookupKey()` yourself. Read-only transactions lazily obtain a connection from the `readOnlyDataSource`; everything else uses the default target `DataSource`. This works on Boot 3.2+ and equally on Boot 4.2 / Framework 7.1.

Some details from the javadoc are easy to misread, so here they are.

- Spring does **not** touch `Connection.setReadOnly(boolean)` in this mode. It assumes the replica `DataSource` is already configured read-only (a PostgreSQL hot standby is read-only by nature, or set `default_transaction_read_only = on` on the replica). The default auto-commit and isolation level must match the primary.
- The read-only decision applies **only inside a Spring-managed transaction**. Outside a transaction, or on paths with no transaction such as `NOT_SUPPORTED` / `SUPPORTS`, routing goes to the default target (primary).
- If you also use `TransactionAwareDataSourceProxy`, that one must be the **outermost**.
- Since 6.1.2 the default connection properties are initialized on first connection access; if you want to verify them at startup, call `checkDefaultConnectionProperties()`.

### 1.5 Configuration and what to verify

```java
@Configuration
public class DataSourceConfig {

    @Bean
    @ConfigurationProperties("spring.datasource.primary.hikari")
    public HikariDataSource primaryDataSource() {
        return new HikariDataSource();
    }

    @Bean
    @ConfigurationProperties("spring.datasource.replica.hikari")
    public HikariDataSource replicaDataSource() {
        return new HikariDataSource();
    }

    @Bean
    @Primary
    public DataSource dataSource(HikariDataSource primaryDataSource,
                                 HikariDataSource replicaDataSource) {
        LazyConnectionDataSourceProxy proxy =
            new LazyConnectionDataSourceProxy(primaryDataSource);
        proxy.setReadOnlyDataSource(replicaDataSource);   // 6.1.2+
        return proxy;
    }
}
```

```yaml
spring:
  datasource:
    primary:
      hikari:
        jdbc-url: jdbc:postgresql://pgbouncer-primary:6432/app
        maximum-pool-size: 10
        connection-timeout: 3000
    replica:
      hikari:
        jdbc-url: jdbc:postgresql://pgbouncer-replica:6432/app
        maximum-pool-size: 10
        connection-timeout: 3000
```

Verify three things: that the `@Primary` `DataSource` bean is injected into `JpaTransactionManager`, that `open-in-view` is off (section 2.4), and that replica connections are actually acquired (check `application_name` in `pg_stat_activity` or `SHOW POOLS` in PgBouncer on the replica side). The trap this proxy solves is the same story as the read-only routing section of [Spring @Transactional Pitfalls](/en/posts/spring-transactional-pitfalls/).

## 2. When transaction propagation flips the routing decision

Even after routing is fixed, **where the transaction boundary sits** determines whether reads go to the primary or writes go to the replica and fail. The routing rule is simply "is the currently active Spring transaction `readOnly = true`?", so the outcome differs per propagation mode.

### 2.1 REQUIRED merges readOnly too

The default propagation, `REQUIRED`, **joins** an existing transaction. The outer transaction definition wins.

| Outer transaction | Inner call | Actual result |
|---|---|---|
| `readOnly = false` | `@Transactional(readOnly = true)` (REQUIRED) | Joins — readOnly ignored, goes to primary |
| `readOnly = true` | `@Transactional` (REQUIRED, write) | Joins — goes to replica and fails with `cannot execute ... in a read-only transaction` |
| `readOnly = true` | `@Transactional(readOnly = true)` | Joins — replica |
| `readOnly = true` | `@Transactional(propagation = REQUIRES_NEW)` | New transaction — new synchronization, new connection |

The common bug is the second row. An order-query API starts with `@Transactional(readOnly = true)`, and a same-propagation service call tries to write a query log or bump a view count. That write is routed to the replica. Unit tests on H2 or a single database pass; production breaks the moment the replica is attached. Fix it one of two ways: separate the write method with `REQUIRES_NEW`, or drop readOnly from the outer transaction and mark reads at the method level.

### 2.2 REQUIRES_NEW, SUPPORTS, and the connection pool

- `REQUIRES_NEW` suspends the outer transaction and takes a **second connection**. If you open a write transaction (primary) inside a read transaction (replica), you hold one connection in each pool. Under concurrency this can exhaust HikariCP pool size and cause deadlock-like waiting. The `REQUIRES_NEW` trap where a transaction waits on the same pool while inside it is described in [Timeout & Connection Pool Design in Practice](/en/posts/timeout-and-connection-pool-design/).
- `PROPAGATION_SUPPORTS` joins an existing transaction and runs without one otherwise. Without a transaction there is no readOnly flag in `TransactionSynchronizationManager`, so routing goes to the primary. `NOT_SUPPORTED` has the same result. Putting `SUPPORTS` on a read method and expecting the replica "even without a transaction" is wrong.
- Calling another method on the same bean directly (`this.readMethod()`) is a **self-invocation**; it bypasses the proxy, so `@Transactional(readOnly = true)` never applies. Inside an open write transaction, the read goes to the primary.

### 2.3 First-level cache, FlushMode, and what readOnly really means

`@Transactional(readOnly = true)` is both a routing switch and a Hibernate hint. Spring's `HibernateJpaDialect` sets `FlushMode.MANUAL` for read-only transactions, turning off dirty checking and automatic flush. So changing a managed entity's field inside a readOnly transaction sends **no UPDATE and is silently ignored**. Putting readOnly on a write method by mistake produces no error at all.

The first-level cache (persistence context) also lives for the transaction regardless of readOnly. Loading the same entity twice in one readOnly transaction hits the database only once, so it cannot see another transaction's change. Conversely, if another readOnly method in the same request opens a new transaction right after a write commits, the first-level cache is now empty and it looks at the replica — and there replication lag shows up (section 5).

In short, `readOnly = true` is a **contract**: "this transaction does not write." If the database must enforce that, the replica has to be genuinely read-only (a PostgreSQL hot standby is by default), and in general you leave the primary's `default_transaction_read_only` alone.

### 2.4 With OSIV enabled

The default of `spring.jpa.open-in-view` in Spring Boot 4.0.x is `true`. With OSIV on, an `EntityManager` is bound when the request arrives, and lazy loading during view rendering grabs a connection outside the transaction. That path has no readOnly flag and goes to the primary. This is why N+1 queries run from the view all pile onto the primary even when routing works. In practice, set `spring.jpa.open-in-view=false`, finish the needed loading inside the service, and both routing and predictability improve. See [JPA N+1 and Fetch Strategies in Practice](/en/posts/jpa-n-plus-one-and-fetch-strategy/).

## 3. PgBouncer 1.26.2 and transaction pooling in practice

### 3.1 The 2026-12-15 security release, 1.26.2

The latest PgBouncer is **1.26.2** (2026-12-15, codename "Ten for the price of one"). It fixes **ten security vulnerabilities, CVE-2026-145678 through CVE-2026-145687**, and all PgBouncer users are advised to upgrade. The ones tied to pooling and authentication are:

- **CVE-2026-145681** — an out-of-memory error while handling a `Parse` message could free prepared statement data twice. Versions 1.21.0 through 1.26.1 are affected when `max_prepared_statements` is enabled, and in that situation a server connection whose prepared statement state no longer matched could be returned to the pool instead of being closed. **This connects directly to section 3.4.**
- **CVE-2026-145683** — in transaction and statement pooling, a server connection could be released while the client was still forwarding a packet (for example a large `CopyData`), and the rest of that packet went to whichever server connection next reused the slot — including one authenticated as another user in another database. The default session pooling is not affected.
- **CVE-2026-145678** — when `auth_query` returned a NULL password, PgBouncer stored the string `md5` as the user's password and then accepted `md5` as a valid password for that user. Roles with an expired password (`VALID UNTIL`) or with no password are affected.
- **CVE-2026-145682** — with `auth_query`, a client could finish logging in before being unlinked from `auth_user`'s server connection and run queries with `auth_user`'s privileges.
- **CVE-2026-145680** — with `auth_type = scram-sha-256`, a user whose stored password was empty could log in with an empty password.

The preceding releases complete the picture. 1.26.1 (2026-10-14) fixed a SCRAM user authentication bypass (CVE-2026-107350) and two infinite-loop DoS issues. 1.26.0 (2026-09-23) added `search_path` and `default_transaction_read_only` to the default tracked parameters, added `pool_idle_timeout`, allowed per-user and per-database `query_wait_timeout`, and removed the deprecated online restart (`-R`). **Anything below 1.26.2 has a large security gap; as of this writing, 1.26.2 is the floor.**

One correction to the brief: `max_prepared_statements` defaulting to `200` was not changed in 1.26.2. It has been the default since **1.24.0 (2025-01-10)**; 1.26.2 fixes CVE-2026-145681 for environments where that feature is enabled.

### 3.2 The three pooling modes

| | Session pooling | Transaction pooling | Statement pooling |
|---|---|---|---|
| Server connection returned | when the client disconnects | when the transaction ends | when the statement ends |
| Multi-statement transactions | allowed | allowed | disallowed (enforces autocommit) |
| Compatibility | every PostgreSQL feature | some session features restricted | transaction restrictions plus no multi-statement transaction |
| Good for | apps that use session state, `SET`, `LISTEN`, temp tables; admin tools | typical web/API apps (ORM, HikariCP) | simple query workloads, special setups like PL/Proxy |
| Multiplexing effect | low (a server connection is held while the client is idle) | high | high |

In practice most systems use **transaction pooling**. Spring Boot + HikariCP + JPA keeps session state only within a transaction, so it generally fits. You just have to know that the features in the next section break under it.

### 3.3 What transaction pooling does not allow

PgBouncer's official feature table marks these "Never." Each row includes the workaround you normally reach for.

| Feature | Transaction pooling | Workaround |
|---|---|---|
| `SET` / `RESET` | Never (six startup parameters excepted) | Pass via startup parameters (`application_name`, `client_encoding`, `DateStyle`, `IntervalStyle`, `TimeZone`, `standard_conforming_strings`) or add to `track_extra_parameters`. PgBouncer 1.26.0 also tracks `search_path` and `default_transaction_read_only` by default |
| `LISTEN` | Never | Give the dedicated database/user entry its own session-pooled PgBouncer, or connect directly without PgBouncer |
| `WITH HOLD` cursor | Never | Consume a `WITHOUT HOLD` cursor inside the transaction |
| `PRESERVE ROWS` / `DELETE ROWS` temp tables | Never | Use `ON COMMIT DROP` temp tables within one transaction |
| Session-level advisory locks | Never | Use transaction-level `pg_advisory_xact_lock()` |
| SQL-level `PREPARE` / `EXECUTE` / `DEALLOCATE` | Never | Use the driver's protocol-level prepared statements (section 3.4) |
| `LOAD` statement | Never | Unsupported; connect directly if needed |
| `NOTIFY` | allowed | — |
| `ON COMMIT DROP` temp tables | allowed | — |
| Protocol-level prepared plans | allowed | requires `max_prepared_statements > 0` |

`SET` and temp tables are often used behind Hibernate's or Spring's back. If you run `SET LOCAL statement_timeout` or `SET search_path` outside a transaction and expect it to affect the next query in the same request, the server connection may be handed to another client in between — the setting vanishes or leaks to that client. `SET LOCAL` is valid only inside a transaction and fits transaction pooling well; session-level `SET` is handled with startup parameters, `track_extra_parameters`, or `server_reset_query_always`.

### 3.4 Protocol-level prepared statements and PGBOUNCER_{id}

The PostgreSQL JDBC driver (pgjdbc) defaults to `prepareThreshold=5`: after the same query runs five times, it is promoted to a server-side prepared statement. In transaction pooling the next transaction may be assigned a different server connection, so without handling the driver fails with errors like `prepared statement "S_1" does not exist`. PgBouncer absorbs this at the protocol level when `max_prepared_statements` (default **200**, since 1.24.0) is non-zero.

- PgBouncer gives each unique prepared statement query string an internal name `PGBOUNCER_{unique_id}`, rewrites the client's statement name to that internal name before forwarding, and transparently prepares the statement if the assigned server connection does not have it yet.
- The value of `max_prepared_statements` is the size of the LRU cache kept per server connection. Setting it to 0 disables prepared statement support in transaction and statement pooling. Pick a value larger than the number of statements the app commonly uses; higher values raise memory use in both PostgreSQL and PgBouncer (the docs' example: 1,000 clients, 200 unique queries, 5kB average → about 17MB).
- SQL-level `PREPARE`/`EXECUTE`/`DEALLOCATE` are not tracked or rewritten and are forwarded to PostgreSQL as-is. The exceptions are `DEALLOCATE ALL` and `DISCARD ALL`, which clear the statements PgBouncer tracked for that client.

A common production error here is:

```
ERROR: cached plan must not change result type
```

It appears when multiple clients expect different argument or result types for the same query string, or — most commonly — **when a DDL migration adds a column or changes a column type**, and PostgreSQL decides the cached prepared statement's result type no longer matches. PgBouncer's documentation recommends running `RECONNECT` on the admin console after the migration so the server connections re-prepare their statements. If you combine this with a zero-downtime migration, add `RECONNECT` (or draining that pool) at the end of the Expand-Contract procedure in [Zero-Downtime Schema Migrations](/en/posts/zero-downtime-schema-migration/).

Alternatively you can set `prepareThreshold=0` on the JDBC URL to never use server-side prepared statements. That frees you from result-type change errors and the `PGBOUNCER_{id}` cache, but you pay parse and plan cost on every execution and lose the PgBouncer prepared statement benefit (many clients sharing one parse). Prefer the defaults first (threshold 5, `max_prepared_statements = 200`), and consider `prepareThreshold=0` only for apps with frequent type changes or heavy dynamic SQL.

### 3.5 Sizing HikariCP + PgBouncer pools

Both layers have connection pools, so split their roles: **HikariCP small per application instance, and PgBouncer's `default_pool_size` (default 20) consolidating in front of PostgreSQL**.

```ini
; pgbouncer.ini (in front of the primary)
[databases]
app = host=primary.db.internal port=5432 dbname=app pool_size=80

[pgbouncer]
listen_port = 6432
pool_mode = transaction
default_pool_size = 80
max_client_conn = 2000
max_prepared_statements = 200
```

- For example, 20 app instances × Hikari `maximum-pool-size: 10` is up to 200 client connections. With PgBouncer `pool_size = 80`, PostgreSQL sees at most 80 server connections. Size `default_pool_size` from `max_connections` (usually in the hundreds) and memory (per-connection `work_mem` etc.).
- PgBouncer applies `default_pool_size` **per user/database pair**; `pool_size` in the `[databases]` entry overrides it. Typically you run separate PgBouncer instances (or separate `[databases]` entries with different `host=`) for primary and replica. PgBouncer does not route reads and writes itself — the application chooses the node.
- Use `pool_idle_timeout` (added in 1.26.0) to trim idle connections, and `query_wait_timeout` to cap waiting. `reserve_pool_size` (default 0) decides whether to absorb brief bursts.
- When load spikes, a mismatch between PgBouncer's queue and HikariCP's `connectionTimeout` (default 30s) produces timeouts that are hard to diagnose. Look at `connection-timeout` and `query_wait_timeout` together, and set the pool size and timeout layers per [Timeout & Connection Pool Design in Practice](/en/posts/timeout-and-connection-pool-design/). Virtual threads raise concurrency and pool contention, so check the sizing section of [Virtual threads in Spring Boot 4](/en/posts/spring-boot-4-virtual-threads/) as well.

```mermaid
flowchart TD
  APP["Spring Boot 4.2 app<br/>HikariCP small pool"] --> PROXY["LazyConnectionDataSourceProxy<br/>setReadOnlyDataSource"]
  PROXY -->|"write transaction"| HP["Primary Hikari<br/>maximum-pool-size 10"]
  PROXY -->|"readOnly transaction"| HR["Replica Hikari<br/>maximum-pool-size 10"]
  HP --> PB1["PgBouncer Primary<br/>pool_mode transaction<br/>pool_size 80"]
  HR --> PB2["PgBouncer Replica<br/>pool_mode transaction<br/>pool_size 80"]
  PB1 --> PG1["PostgreSQL Primary"]
  PG1 -->|"streaming replication"| PG2["PostgreSQL Replica<br/>hot standby"]
  PB2 --> PG2
```

## 4. Measuring replication lag and hot standby conflicts

### 4.1 Measure lag with LSNs

PostgreSQL streaming replication represents the WAL (Write-Ahead Log) position as an LSN (Log Sequence Number). The difference between the primary's current position and the replica's replayed position is the replication lag.

- Primary: `pg_current_wal_lsn()` — current WAL write position
- Replica: `pg_last_wal_replay_lsn()` — last replayed position; `pg_last_wal_receive_lsn()` — last received position
- `pg_wal_lsn_diff(lsn_a, lsn_b)` — difference between two LSNs in bytes

The primary's `pg_stat_replication` view shows each replica's progress stage by stage:

```sql
-- run on the primary
SELECT application_name,
       client_addr,
       state,
       sent_lsn, write_lsn, flush_lsn, replay_lsn,
       pg_wal_lsn_diff(sent_lsn, replay_lsn) AS replay_bytes_behind,
       replay_lag
FROM pg_stat_replication;
```

| Column | Meaning |
|---|---|
| `sent_lsn` | position sent from the primary to the replica |
| `write_lsn` | position written to the OS by the replica |
| `flush_lsn` | position flushed to disk (durable) on the replica |
| `replay_lsn` | position actually replayed and visible to queries on the replica |
| `replay_lag` | time gap (interval) between the last transaction commit and its application on the replica |

For read consistency, **`replay_lsn`** is what matters. Even if the WAL reached `flush_lsn`, data is not visible to queries until it is replayed. For monitoring, track `pg_wal_lsn_diff(sent_lsn, replay_lsn)` (bytes) and `replay_lag` (time) together and alert past a threshold. On the replica, check `SELECT pg_last_wal_replay_lsn(), pg_is_in_recovery();`.

### 4.2 The trap in now() - pg_last_xact_replay_timestamp()

An old lag query is `SELECT now() - pg_last_xact_replay_timestamp()`. That function returns the commit timestamp of the last transaction the replica replayed, so on a primary with steady traffic it reflects lag well. On an **idle primary**, however, there are no new commits, so the value keeps growing. A "replication lag 3 hours" alert on a system with no overnight traffic is the classic false positive.

So judge lag from the LSN difference, and use `pg_last_xact_replay_timestamp()` only as a secondary hint when recent transactions exist. Also check whether the replica is actually in recovery (`pg_is_in_recovery() = false` or a broken connection).

### 4.3 max_standby_streaming_delay and hot_standby_feedback

While read queries run on the replica, replaying WAL can conflict with them — for example, the primary's VACUUM wants to clean up rows an old query is still holding, or a DDL such as `DROP TABLE` is replayed. PostgreSQL delays replay and waits for the query, but only up to a limit.

- **`max_standby_streaming_delay`** — the maximum time replay may be delayed in streaming replication. Default **30 seconds**; `-1` waits indefinitely. Past the limit, the replica forces replay and cancels the conflicting query:

  ```
  ERROR: canceling statement due to conflict with recovery
  ```

  (surfaces as SQLSTATE `40001`, `serialization_failure`.)
- **`max_standby_archive_delay`** — the same limit for the WAL archive recovery path (default 30 seconds).
- **`hot_standby_feedback = on`** — the replica includes its oldest `xmin` (and catalog xmin) in the feedback messages its WAL receiver sends to the primary. The primary's VACUUM will not remove rows older than that xmin, so it does not conflict with replica queries. Messages are sent at most every **`wal_receiver_status_interval`** (default **10 seconds**).

The trade-off is clear. With `hot_standby_feedback` on, replica queries are not canceled, but long-running reads block dead-tuple cleanup on the primary and cause **bloat**. VACUUM cannot remove old rows, tables and indexes swell, and the swelling slows scans further. For bloat management and autovacuum tuning see [PostgreSQL VACUUM and Autovacuum Tuning in Practice](/en/posts/postgresql-vacuum-autovacuum-tuning/), and for table cleanup and retention see [PostgreSQL Partitioning & Retention in Production](/en/posts/postgresql-partitioning-retention-design/).

Three practical choices:

1. **Defaults (streaming delay 30s, feedback off)** — if only short online queries go to the replica, conflicts are rare. Simplest.
2. **Long analytics and reporting queries on a dedicated replica** — set `max_standby_streaming_delay = -1` and `hot_standby_feedback = on` only on that replica, and monitor primary bloat. Cap long queries with `statement_timeout`.
3. **Retry in the application on conflict** — on a `40001` error, retry with a short backoff on the primary or another replica. Follow [Circuit Breaker and Retry Design](/en/posts/circuit-breaker-and-retry-design/) for the retry policy.

## 5. Read-Your-Own-Writes (RYOW) and a safe fallback design

### 5.1 Data disappearing right after a write

With read/write splitting on, the first user complaint comes from **reading right after writing**. A user edits and saves a profile, and the redirect page reads from the replica and shows the old value. A payment completes, and the order detail says "order not found." This happens during the short window (usually milliseconds to hundreds of milliseconds, up to seconds under load, GC, or network trouble) between the primary committing the write and the WAL being delivered and replayed on the replica. The property that prevents it is **Read-Your-Own-Writes (RYOW)**: "what I wrote is always visible when I read it back."

The solution is not one mechanism but layers: routing control that decides **where to read right after a write** (TTL pin, LSN watermark), a replication option that removes the gap (`synchronous_commit = remote_apply`), and a safe fallback when the replica misbehaves.

### 5.2 Option 1 — a short TTL pin

The simplest approach is "a user who just wrote reads from the primary for a while." After a write commits, leave a short-TTL pin in Redis, the session, or a cookie; the router picks the primary instead of the replica while the pin exists.

```java
// right after the write commits
redis.opsForValue().set("rw:pin:" + userId, "1", Duration.ofSeconds(5));

// read routing
boolean pinned = redis.hasKey("rw:pin:" + userId);
if (pinned) {
    return TransactionDefinition.PROPAGATION_REQUIRES_NEW;  // readOnly=false transaction routed to primary
}
```

- **The TTL must be longer than the upper bound of replication lag.** With 100ms typical lag, 5 seconds is plenty — but if lag spikes to 3 seconds, you can still see stale data inside the TTL. A pin is a rough safety net; exact guarantees come from an LSN watermark or `remote_apply`.
- Decide the pin granularity: user, session, or request. Per user routes all tabs and devices to the primary (broad effect); per request (cookie) is narrower.
- If the read method is already open with `@Transactional(readOnly = true)`, the pin does not help: it still goes to the replica. When pinned, you need to turn readOnly off or force the outer route to the primary.

### 5.3 Option 2 — LSN watermark routing

Instead of guessing whether "my write reached the replica," **check the WAL position exactly**. Right after the write transaction commits, store the primary's WAL position as a watermark. At read time, if the replica's replay position (`pg_last_wal_replay_lsn()`) is at or past the watermark, the replica has applied the write and can serve the read. If not, read the primary or wait briefly.

```java
// 1) record the watermark right after the write commits
String watermark = jdbcTemplate.queryForObject(
    "SELECT pg_current_wal_lsn()::text", String.class);
redis.opsForValue().set("ryow:lsn:" + userId, watermark, Duration.ofSeconds(30));

// 2) compare the replay position on the replica connection
Boolean caughtUp = replicaJdbcTemplate.queryForObject(
    "SELECT pg_last_wal_replay_lsn() >= ?::pg_lsn", Boolean.class, watermark);

if (!Boolean.TRUE.equals(caughtUp)) {
    // fall back to the primary or wait briefly and re-check
}
```

A few details to keep in mind:

- **LSN comparison is only meaningful within the same PostgreSQL cluster.** LSNs from different clusters or instances are not comparable. Within a cluster the LSN is cluster-wide, so if the replica has replayed past the watermark, every earlier WAL record (including your commit) is applied.
- **`pg_current_wal_lsn()` is the WAL write position.** If `COMMIT` returned under the default `synchronous_commit = on`, the commit WAL has been flushed to the primary's disk. With `synchronous_commit = off` the commit is written asynchronously, so the LSN at COMMIT return may not match the actual commit record's LSN — guaranteeing RYOW precisely while using `synchronous_commit = off` is hard.
- **The replay position you compare and the query you run must use the same replica.** With multiple replicas behind a load balancer or PgBouncer pool, the replica that reported the LSN and the one serving data may differ. Pin one replica per pool, or track the position per replica inside the application and compare within the same replica.
- You can also use `replay_lsn` from the primary's `pg_stat_replication` as a reference, but having the replica return its own `pg_last_wal_replay_lsn()` is fresher and more accurate.
- If the watermark does not catch up within a bounded time (replication stall), do not wait forever — fall back to the primary (section 5.5).

```mermaid
sequenceDiagram
  participant C as Client
  participant A as Application
  participant P as Primary
  participant R as Replica
  C->>A: save profile
  A->>P: UPDATE commits
  P-->>A: OK
  A->>P: pg_current_wal_lsn()
  P-->>A: 0/1A2B3C0 · store watermark
  C->>A: reload profile
  A->>R: pg_last_wal_replay_lsn() >= watermark?
  R-->>A: not yet
  A->>P: read from primary and respond
  Note over A,R: once the replica catches up, later reads use it
```

### 5.4 Option 3 — synchronous_commit = remote_apply

You can also eliminate the lag window itself. PostgreSQL's `synchronous_commit` decides how far a transaction commit waits.

| Setting | Commit waits for | RYOW guarantee |
|---|---|---|
| `off` | local WAL write only (asynchronous flush) | none |
| `local` | flush on the primary disk | none (stale by replica lag) |
| `on` (default) | **flush** on the synchronous replica | flushed, but may not be replayed yet |
| `remote_write` | OS write on the synchronous replica | may not be replayed yet |
| `remote_apply` | **replay** on the synchronous replica | any read after this commit on that replica sees it |

With `synchronous_commit = remote_apply`, the commit waits until the synchronous replica has **applied (replayed)** it, so reading that replica after the commit returns guarantees the new value. There is a price:

- **Latency** — every commit adds a network round trip plus replica replay time. A local commit of 1–2ms can become several to tens of milliseconds with `remote_apply`, directly affecting write throughput.
- **Availability** — if no synchronous replica listed in `synchronous_standby_names` is available, commits queue. Decide an operational policy to switch the synchronous target to asynchronous (`synchronous_standby_names` change/reload) so a replica outage does not stop writes.
- **Scope** — usually only one replica is synchronous. A second replica stays asynchronous and still lags.

So instead of a global `synchronous_commit = remote_apply`, it is more realistic to use `SET LOCAL synchronous_commit = remote_apply` per session for the few transactions that cannot be lost — for example a payment completion that must be visible immediately after commit.

### 5.5 Fallback on replica failure or lag

If a replica is down or its lag exceeds a threshold, continuing to send reads to it produces errors or accumulating stale reads. Sending every read straight to the primary instead makes the primary carry both writes and reads and can **cascade into slow writes**. Design it as a closed loop:

```mermaid
flowchart TD
  Q["Read request"] --> RO{"Spring readOnly transaction?"}
  RO -->|"no"| P1["Primary"]
  RO -->|"yes"| PIN{"Post-write pin present?"}
  PIN -->|"yes"| P2["Primary"]
  PIN -->|"no"| CB{"Replica circuit closed?<br/>lag under threshold?"}
  CB -->|"no · failure or lag"| P3["Primary fallback<br/>+ record state"]
  CB -->|"yes"| WM{"Replica caught up to<br/>the LSN watermark?"}
  WM -->|"yes · no watermark"| R1["Replica"]
  WM -->|"no"| W{"Caught up within<br/>a short wait?"}
  W -->|"yes"| R1
  W -->|"no"| P4["Primary fallback"]
```

- **Health checks and thresholds** — periodically check each replica's `pg_is_in_recovery()`, connection state, `replay_lag`, or `pg_wal_lsn_diff` bytes. Open the circuit past a threshold (e.g., `replay_lag > 2s` or N consecutive errors).
- **Circuit breaker** — wrap replica calls in the state machine from [Circuit Breaker and Retry Design](/en/posts/circuit-breaker-and-retry-design/) (half-open probes intermittently). While open, fall back to the primary.
- **Do not let the fallback kill the primary** — fallback must not arrive from every read at once. Set a cap on fallback ratio against primary headroom, offload with caching or static responses, and do not amplify failed reads with retries. Reopen traffic to the replica gradually (hysteresis).
- **Prioritize reads** — route reads that need accuracy (inventory checks) to the primary from the start, and only lag-tolerant reads (lists, search) to the replica; fallback becomes simpler. In a multi-tenant system, design routing together with the tenant isolation model ([Multi-Tenancy in Practice](/en/posts/multitenancy-architecture-design/)).
- **Observability** — record routing outcomes (primary/replica ratio), fallback count, wait and fallback time due to unmet watermarks, and conflict cancellations (`40001`). Bad index or query plans make replica queries long, which grows both hot standby conflicts and bloat; fix queries first using [PostgreSQL Index Design in Practice](/en/posts/postgresql-index-design/).

## 6. Wrap-up — checklist before adopting

- **Does routing actually work?** — With only `AbstractRoutingDataSource`, `doBegin` grabs the connection first and everything goes to the primary. Wrap it in `LazyConnectionDataSourceProxy`, or on 6.1.2+ use `setReadOnlyDataSource(replica)`, and verify by looking at replica `pg_stat_activity`.
- **Check transaction boundaries** — a `REQUIRED` write inside an outer `readOnly` transaction goes to the replica and fails. `REQUIRES_NEW` uses two connections; review it against pool size. Also check self-invocation, `SUPPORTS`, and OSIV (`open-in-view=false`).
- **readOnly is a contract** — FlushMode becomes `MANUAL` and UPDATEs are silently ignored. Keep the replica genuinely read-only (hot standby).
- **PgBouncer 1.26.2 or later** — the 2026-12-15 release fixes ten CVEs (including prepared statement double free CVE-2026-145681 and transaction pooling packet mix-up CVE-2026-145683). The `max_prepared_statements` default of 200 dates from 1.24.0.
- **Avoid transaction pooling's "Never" features** — session `SET`, `LISTEN`, `WITH HOLD` cursors, `PRESERVE ROWS` temp tables, session advisory locks, SQL-level `PREPARE`. Convert each to startup parameters, `SET LOCAL`, `pg_advisory_xact_lock()`, `ON COMMIT DROP`. After DDL, if `cached plan must not change result type` appears, consider `RECONNECT`.
- **Split the pools in two layers** — HikariCP small per instance (e.g., 10), PgBouncer `default_pool_size` consolidating in front of PostgreSQL. Run separate PgBouncer instances for primary and replica.
- **Measure lag with LSNs** — `pg_wal_lsn_diff(sent_lsn, replay_lsn)` and `replay_lag`. `now() - pg_last_xact_replay_timestamp()` grows falsely large on an idle primary.
- **Design for hot standby conflicts** — `max_standby_streaming_delay` defaults to 30s, then cancels with `40001`. `hot_standby_feedback = on` reduces cancellations but grows primary bloat (`wal_receiver_status_interval` default 10s).
- **Guarantee RYOW in layers** — TTL pin → LSN watermark check → `synchronous_commit = remote_apply` if needed (latency and availability trade-offs) → circuit breaker primary fallback on replica failure (including overload protection).

Read/write splitting is not "add one more database"; it is handling **transaction boundaries, session limits, and the timing gap of replication** in code and configuration. If you verify only that routing works and move on, the RYOW problems of section 5 hit you in production, and if you use PgBouncer with defaults alone, prepared statements and session features trip you. Walk through the four points — connection acquisition timing, propagation, PgBouncer pooling, replication lag — and the split setup becomes much quieter.

Related reading: [Spring @Transactional Pitfalls](/en/posts/spring-transactional-pitfalls/), [Timeout & Connection Pool Design in Practice](/en/posts/timeout-and-connection-pool-design/), [Virtual threads in Spring Boot 4](/en/posts/spring-boot-4-virtual-threads/), [Multi-Tenancy in Practice](/en/posts/multitenancy-architecture-design/), [PostgreSQL Index Design in Practice](/en/posts/postgresql-index-design/), [PostgreSQL VACUUM and Autovacuum Tuning in Practice](/en/posts/postgresql-vacuum-autovacuum-tuning/), [PostgreSQL Partitioning & Retention in Production](/en/posts/postgresql-partitioning-retention-design/), [Distributed Locks in Practice](/en/posts/distributed-lock-design/), [Zero-Downtime Schema Migrations](/en/posts/zero-downtime-schema-migration/), [Circuit Breaker and Retry Design](/en/posts/circuit-breaker-and-retry-design/).
