---
layout: post
title: "AWS Aurora PostgreSQL in Production: 6-Copy Storage, Serverless 0 ACU, Failover, Blue/Green, Limitless & DSQL"
summary: "Aurora PostgreSQL from the storage quorum to I/O-Optimized pricing, Serverless 0 ACU, failover, Blue/Green, Limitless and DSQL, from AWS docs of December 2026."
image: /img/og/aws-aurora-postgresql-architecture-failover-scaling-design-en.png
image_alt: "AWS Aurora PostgreSQL in Production: 6-Copy Storage, Serverless 0 ACU, Failover, Blue/Green, Limitless & DSQL"
category: Dev
lang: en
ref: aws-aurora-postgresql-architecture-failover-scaling-design
permalink: /en/posts/aws-aurora-postgresql-architecture-failover-scaling-design/
---

<dl class="facts">
  <div><dt>Storage copies</dt><dd>6<small>copies</small></dd></div>
  <div><dt>auto-pause floor</dt><dd>0<small>ACU</small></dd></div>
  <div><dt>Failover (typical)</dt><dd>30<small>s</small></dd></div>
  <div><dt>Read replica cap</dt><dd>15<small>max</small></dd></div>
</dl>

Aurora PostgreSQL is less "managed PostgreSQL" than **a database rebuilt with storage and compute separated**. The writer never writes data pages to a shared disk; it sends only redo log records to the storage tier, and storage nodes keep 10 GiB segments in six copies across three Availability Zones, enforcing consistency with a quorum (4/6 for writes, 3/6 for reads). Up to 15 readers share the same volume, so adding a replica copies no tables, and when the writer fails one of them is promoted in around 30 seconds. Without this picture, cost (Standard vs I/O-Optimized), Serverless 0 ACU pause, and the DNS and connection-pool trouble during failover all look like unrelated settings to memorize.

Quite a few things changed in 2026 as well. In **April 2026** Aurora Serverless v2 was renamed **Aurora serverless**, and newer platform and engine versions widened the capacity range to **0–384 ACU** (earlier versions stop at 256 ACU). Aurora PostgreSQL major 18 arrived in June 2026 (18.3) and 18.7 shipped on December 23. **Aurora DSQL**, GA in May 2025, packed in PL/pgSQL (November), triggers (December 17), 1,000 schemas per database, PITR (up to 35 days) and three-Region peered clusters (December 17) during 2026 — the old "no triggers, no extensions" summary no longer holds for triggers.

This post follows AWS documentation as of December 30, 2026 (`docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/`, `docs.aws.amazon.com/aurora-dsql/`, the Aurora pricing page and the AWS price file): storage architecture, cost, Serverless, failover, Blue/Green, and write scaling (Limitless and DSQL). Dollar prices are US East (N. Virginia, us-east-1) unless noted.

1. Separated storage — 10 GiB segments, six copies, 4/6 and 3/6 quorums, self-healing
2. Cost — Aurora Standard vs I/O-Optimized, break-even and switching rules
3. Aurora serverless — 0 ACU auto-pause, 0–384 ACU, and what blocks the pause
4. High availability and failover — priority tiers, CNAME and DNS, RDS Proxy, Advanced JDBC Wrapper
5. Blue/Green Deployments — logical replication staging, switchover, PostgreSQL limits
6. Write scaling — Global Database, Limitless and DSQL, troubleshooting, a 12-item checklist

## 1. Separated storage — 10 GiB segments, six copies, 4/6 and 3/6 quorums, self-healing

### 1.1 Log-structured storage and quorums

The Aurora **cluster volume** is a single virtual volume on SSDs, but the data actually lives on **six storage nodes spread across three Availability Zones** in one Region. The docs say: "When data is written to the primary DB instance, Aurora synchronously replicates it across Availability Zones to six storage nodes." Crucially, that replication is **independent of the number of DB instances** — writer and readers, the data is always six copies, and adding a reader copies nothing.

Aurora storage is **log-structured**. Stock PostgreSQL writes pages to disk and WAL separately; an Aurora DB instance sends **only redo log records** to the storage tier, and the storage nodes materialize data pages from the log. So the writer does no page I/O and no checkpoint I/O. In AWS's words, this "eliminates I/O freezes and minimizes latency spikes during system backups."

The volume is split into **10 GiB segments**, each replicated six ways as one protection group. The 2017 AWS Database Blog explains the layout: three of the six copies are full segments holding data pages plus log, three are tail segments holding only log (one full and one tail per AZ). A single 10 GiB segment can be repaired in about **10 seconds over a 10 Gbps link**, which keeps the mean time to repair short and makes double failures very unlikely.

Consistency comes from quorums. Aurora sends the write to all six copies and commits when **four** acknowledge (write quorum 4/6); reads need any **three** (3/6). The result:

| Element | Value | Guarantee · meaning |
|---|---|---|
| Segment | 10 GiB | Unit of an independent protection group; failures and repair happen per segment |
| Replication | 6 copies · 3 AZs (2 per AZ) | An entire AZ can fail and writes continue (AZ+1 durability) |
| Write quorum | 4/6 | Write availability survives the loss of two copies |
| Read quorum | 3/6 | Reads survive three lost copies; the quorum used to rebuild |
| Self-healing | automatic scan and repair | Blocks and disks are continuously checked and rebuilt from other copies |
| Volume limit | 256 TiB (by version) | 256 TiB for PG 17.5+, 16.9+, 15.13+; 128 TiB before that |

Readers share this volume, so a reader's replication lag is not disk replay lag — it is **how far the reader's page cache trails the writer's**. CloudWatch `ReplicaLag` (Aurora PostgreSQL) and `AuroraReplicaLag` show it, and in SQL `aurora_replica_status()` does.

```sql
SELECT server_id,
       CASE WHEN session_id = 'MASTER_SESSION_ID' THEN 'writer' ELSE 'reader' END AS role,
       replica_lag_in_msec AS lag_ms,
       cur_replay_latency_in_usec
FROM aurora_replica_status()
ORDER BY replica_lag_in_msec NULLS FIRST;
```

### 1.2 Volume size and read replicas

The volume limit depends on the engine version. **Aurora PostgreSQL 17.5, 16.9 and 15.13 and later** support up to **256 TiB**; earlier versions stop at 128 TiB (it doubled from 128 TiB on June 30, 2025). A single PostgreSQL table maxes out at 32 TiB, so large tables belong with partitioning. The volume grows automatically as data grows, and after `DROP TABLE` or `TRUNCATE` the allocated space shrinks too (older versions never gave it back). Watch `AuroraVolumeBytesLeftTotal` and `VolumeBytesUsed`.

Reads scale out to **at most 15 Aurora Replicas (readers)**. Because a reader reads the same volume, it attaches in minutes without copying tables, and it is also the failover target. Applications connect only through the **cluster endpoint** (always the current writer) and the **reader endpoint** (load-balanced across readers); instance endpoints are for diagnostics. If readers differ in size, **custom endpoints** group a subset.

### 1.3 The architecture at a glance

```mermaid
flowchart TB
  C["Application"] --> E["Cluster endpoint<br/>CNAME to writer"]
  E --> W["Writer instance"]
  W -->|"Redo log only"| Q["6 storage nodes<br/>3 AZs × 2 copies"]
  Q -->|"Write 4/6 · Read 3/6"| P["10 GiB segments<br/>self-healing"]
  E -.->|"CNAME flips on failover"| R["Up to 15 readers<br/>priority promoted"]
  R --> Q
```

### 1.4 Compared with RDS Multi-AZ and self-managed Patroni

| Item | Aurora PostgreSQL | RDS for PostgreSQL · self-managed |
|---|---|---|
| Storage replication | 6 copies across 3 AZs, quorum, independent of instances | Multi-AZ: one synchronous standby (or two readable standbys). Self-managed: streaming replication + Patroni |
| Failover | Promote a reader; often under 30 s, typically under 60 s | Multi-AZ typically 60–120 s (two readable standbys under 35 s). Self-managed: DCS and leader election of your own |
| Read scaling | Up to 15, sharing one volume | Up to 15 read replicas (separate storage, replication lag). Self-managed: standby read use is limited |
| Capacity | Up to 256 TiB (by version) | RDS on EBS; self-managed on your own disks |
| Operations | Managed by AWS (patching, backup, restore) | Self-managed backups, failover and switchover are on you |

Self-managed HA (Patroni 5.0, etcd, PgBouncer, HAProxy) is covered in [PostgreSQL high availability and automated failover](/en/posts/postgresql-ha-patroni-replication-failover-design/). Moving to Aurora hands streaming replication, quorum membership and promotion scripts to AWS, but **DNS switching, connection pools and retries remain your application's job** (Section 4).

## 2. Cost — Aurora Standard vs I/O-Optimized, break-even and switching rules

### 2.1 Two cluster storage configurations

Aurora picks **Aurora Standard** or **Aurora I/O-Optimized** per cluster. The difference is whether you pay per I/O request or pay slightly more for instances and storage with I/O included.

| Item | Aurora Standard | Aurora I/O-Optimized |
|---|---|---|
| Storage (us-east-1) | $0.10 / GB-month | $0.225 / GB-month |
| I/O requests | $0.20 / million | Included |
| Provisioned instances | Base rate | About 30% higher (db.r7g.xlarge $0.553 → $0.719/hr) |
| Aurora serverless | $0.12 / ACU-hour | $0.16 / ACU-hour |
| Best fit | Low to moderate I/O workloads | I/O spend is **25% or more** of total Aurora spend; up to 40% savings |
| Switching | To I/O-Optimized **once every 30 days** | Back to Standard **at any time** |
| Downtime on switch | NVMe-based classes (Optimized Reads etc.) restart. Serverless and non-NVMe do not | Same |

The documented rule is simple — **I/O-Optimized wins when I/O spending exceeds 25% of total Aurora spending**, Standard wins below that. The configuration applies to the whole cluster, and because of the 30-day limit you should do the arithmetic first. Switching to I/O-Optimized within a month of the last switch returns `StorageTypeNotAvailableFault`; `IOOptimizedNextAllowedModificationTime` tells you when you can switch next.

### 2.2 us-east-1 rates (December 2026)

| Class · capacity | Aurora Standard | Aurora I/O-Optimized |
|---|---|---|
| db.t4g.medium | $0.073 / hr | $0.095 / hr |
| db.r7g.large | $0.276 / hr | $0.359 / hr |
| db.r7g.xlarge | $0.553 / hr | $0.719 / hr |
| db.r7g.2xlarge | $1.106 / hr | $1.437 / hr |
| Aurora serverless 1 ACU | $0.12 / hr | $0.16 / hr |

Storage is billed for a single logical copy ("six copies across three AZs, you pay for one copy"). Automated backups are free up to the latest cluster volume size (`VolumeBytesUsed`), and snapshots inside the retention period (1–35 days) are free too; manual snapshots beyond it are billed per GB-month.

### 2.3 Break-even math and the CLI switch

Take one writer and one reader (`db.r7g.xlarge` × 2) and a 1,000 GB volume. Moving to I/O-Optimized adds this every month:

- Instance difference: 2 × ($0.719 − $0.553) = $0.332/hr × 730 hours ≈ **$242**
- Storage difference: 1,000 GB × ($0.225 − $0.10) = **$125**
- Total increase: about **$367/month** → at Standard's $0.20 per million I/O requests, the break-even is roughly **1.84 billion I/O requests a month**.

In other words, above a billion requests a month I/O-Optimized is worth calculating; at 100 million, Standard is far cheaper. Make the call after looking at the "I/O requests" line in Cost Explorer and the 30-day restriction.

```bash
# Aurora Standard -> I/O-Optimized (once every 30 days)
aws rds modify-db-cluster \
  --db-cluster-identifier prod-orders \
  --storage-type aurora-iopt1 \
  --apply-immediately

# I/O-Optimized -> Aurora Standard (any time)
aws rds modify-db-cluster \
  --db-cluster-identifier prod-orders \
  --storage-type aurora \
  --apply-immediately
```

## 3. Aurora serverless — 0 ACU auto-pause, 0–384 ACU, and what blocks the pause

### 3.1 Name and capacity range

**Aurora Serverless v2 was renamed "Aurora serverless" in April 2026.** API names such as `ServerlessV2ScalingConfiguration` stayed; the legacy Serverless v1 is a separate, deprecated product. Capacity is measured in **ACUs (Aurora Capacity Units)**, where **1 ACU is about 2 GiB of memory** plus proportional CPU and networking. Scaling happens in **0.5 ACU steps**, from **0 to 384 ACU** on the newest platform and engine versions, and 0–256 ACU on earlier ones (the first autoscaling version was 0.5–128 ACU).

| Capacity range (ACU) | Aurora PostgreSQL minimum version | Aurora MySQL minimum version |
|---|---|---|
| 0.5–128 | 13.6+ · 14.3+ · 15.2+ · 16.1+ | 3.02.0+ |
| 0.5–256 | 13.13+ · 14.10+ · 15.5+ · 16.1+ | 3.06.0+ |
| 0–256 (0 ACU) | 13.15+ · 14.12+ · 15.7+ · 16.3+ · 17.4+ · 18.3+ | 3.08.0+ |
| 0–384 (0 ACU) | 14.23+ · 15.18+ · 16.14+ · 17.10+ · 18.4+ | 3.14.0+ · 8.4.10+ |

The range is decided by the lower of the engine version and the **platform version**. Platform versions are 1 (0–128), 2 (0–256), 3 (0–256, up to 30% faster than 2) and 4 (0–384, up to 30% faster than 3); platform version 4 is available in 26 Regions including Seoul. Check `ServerlessV2PlatformVersion` to see where a cluster runs. The 2026 pricing page also notes that serverless scales down "up to 15x faster" than before, and that larger capacities change in larger increments.

Remember that **the writer and each reader have their own ACU**. Total capacity is `instances × ACU` and you are billed for the ACU-hours actually consumed. `ServerlessDatabaseCapacity` and `ACUUtilization` show each instance's capacity.

### 3.2 0 ACU auto-pause — when it pauses and how long it takes

Set the minimum capacity to **0 ACU** and the cluster gets **auto-pause**. With no user connections for a while, instances pause automatically and resume on the next connection. While paused, **instance charges are zero** (storage and backups continue) and `ServerlessV2Usage` reports 0. The status stays "available"; `CPUUtilization` and `ACUUtilization` report 0.

- **Idle timer**: `SecondsUntilAutoPause` in `ServerlessV2ScalingConfiguration`. **300 s (5 min) minimum, 86,400 s (24 h) maximum, default 300 s.**
- **Resume time**: typically **about 15 seconds**, so AWS recommends setting client timeouts such as `connectTimeout` and `sslResponseTimeout` above 15 seconds.
- **Paused more than 24 hours**: Aurora may put the instance into a deeper sleep where resume takes **30 seconds or longer**, roughly a reboot. For workloads idle for days, use 30-second-or-longer connect timeouts.
- **A connection with wrong credentials still resumes the instance.** If many connections arrive while it is resuming, some may fail — add connection retries (for example three).
- **While paused**: Data API requests, parameter group changes, cluster modifications, backtrack and engine upgrades resume it. Taking or deleting snapshots does not (cloning resumes the source writer). Engine-scheduled jobs such as `pg_cron` are **skipped**, not queued, if their time falls while paused.

```bash
# New cluster: 0-32 ACU, pause after 10 minutes idle
aws rds create-db-cluster \
  --db-cluster-identifier dev-orders \
  --engine aurora-postgresql \
  --engine-version 18.7 \
  --serverless-v2-scaling-configuration MinCapacity=0,MaxCapacity=32,SecondsUntilAutoPause=600

# Existing cluster: 0-64 ACU, pause after 1 hour idle
aws rds modify-db-cluster \
  --db-cluster-identifier dev-orders \
  --serverless-v2-scaling-configuration MinCapacity=0,MaxCapacity=64,SecondsUntilAutoPause=3600
```

Raising the minimum to 0.5 or more turns auto-pause off and removes `SecondsUntilAutoPause`. Turning it back on lets you set a new idle interval.

### 3.3 Conditions that prevent auto-pause

The docs warn that combining auto-pause with incompatible features produces **no error** — the cluster simply never pauses. If a cluster refuses to go to 0 ACU, check these first.

| Condition | Why · result |
|---|---|
| Minimum capacity 0.5 ACU or more | Auto-pause is off |
| Open user connections | Also patching and upgrades. Aurora's own health-check connections are not counted |
| **RDS Proxy** attached | The proxy keeps a connection to every instance, so the cluster never pauses |
| **Global Database** | The primary writer (and tier 0–1 readers) stay active; secondary-cluster instances never auto-pause |
| PostgreSQL **logical replication** enabled | Health checks keep the writer and tier 0–1 readers awake. Readers with priority 2–15 can still pause on their own |
| Redshift **zero-ETL** integration | Writer and tier 0–1 readers stay awake |
| **Babelfish** enabled | Activity on the T-SQL port also keeps the instance awake |
| Maintenance and upgrades | Resume during the work and wait at least 20 minutes before pausing again |

### 3.4 Designing HA around auto-pause

Auto-pause targets dev and test clusters, internal tools and agent workloads with long idle windows and loose SLOs. To use it in production, lean on **failover priority**:

- The writer and **priority 0–1** readers **pause and resume together**. That is the pattern for a Multi-AZ pair that fails over quickly while still dropping both to 0 ACU when idle.
- **Priority 2–15** readers pause independently. Keep writer and tier 0–1 awake, and let rarely used readers go to 0 ACU.
- A connection to the reader endpoint resumes the chosen paused reader and **resumes the writer first** (a reader cannot be active without a writer).
- A failover while paused may resume an instance and promote it straight to writer.
- With IAM authentication or rotating Secrets Manager credentials, fit the 15–30 second resume into token and connection timeout budgets.

### 3.5 Cost feel

At the us-east-1 Standard rate of $0.12/ACU-hour over 730 hours, an average of **4 ACU** costs $350.40 a month, **2 ACU** $175.20 and **0.5 ACU** $43.80. For comparison, provisioned `db.r7g.large` (2 vCPU, 16 GiB) is $0.276 × 730 ≈ $201/month and `db.r7g.xlarge` (4 vCPU, 32 GiB) about $404/month. Highly variable or nightly-idle workloads win big with 0 ACU pause; steady workloads may be cheaper on provisioned instances or I/O-Optimized.

## 4. High availability and failover — priority tiers, CNAME and DNS, RDS Proxy, Advanced JDBC Wrapper

### 4.1 How failover works and how long it takes

When the writer has a problem, Aurora either **promotes a reader** (if there is one) or **recovers a new instance in the same AZ** (if there is none).

- Reader promotion: "service is typically restored in less than 60 seconds, and often less than 30 seconds." Reads and writes fail with exceptions during the interruption, and the application must retry.
- Single-instance recovery: rebuilds the host in the same AZ and **typically takes less than 10 minutes**, far slower than promotion.
- The cluster endpoint is a **CNAME** to the current writer and is flipped on failover. The reader endpoint may briefly point at the new writer right after promotion.
- AWS recommends keeping **at least one reader in a different AZ** from the writer.

**Promotion order comes from failover priority (promotion tier) 0–15**, lower numbers first. If several readers share a tier, the **largest** instance is promoted; if sizes tie too, an arbitrary one in the tier. You can change priority at any time without triggering a failover. One easily missed detail: **after five unsuccessful failover attempts, Aurora stops considering promotion tiers.** The usual layout puts a large reader in tier 0 and another AZ's reader in tier 1.

### 4.2 Failover timeline

```mermaid
sequenceDiagram
  participant App as Application
  participant EP as Cluster endpoint
  participant W as Writer
  participant R as Target reader
  App->>EP: connect (resolve CNAME)
  EP->>W: connect
  W-->>App: connection lost
  Note over W,R: RDS picks a reader by priority tier
  R->>R: promoted to writer
  Note over EP: CNAME now points to new writer
  App->>EP: reconnect with retry
  EP->>R: connect to new writer
  R-->>App: served (often under 30 s)
```

### 4.3 What the application must do — DNS, TCP, retries

Half of failover time is not the database but **the client holding on to the old address**. AWS's "Fast failover with Aurora PostgreSQL" guide recommends:

- **JVM DNS cache**: Java caches DNS answers. Set `networkaddress.cache.ttl` to **1 second** and `networkaddress.cache.negative.ttl` to **3 seconds**; otherwise the JVM keeps dialing the old IP after the CNAME has moved.
- **TCP keepalive**: aggressive settings such as `tcp_keepalives_idle=1`, `tcp_keepalives_interval=1`, `tcp_keepalives_count=5` detect a dead connection within seconds. In the JDBC URL, set `tcpKeepAlive=true`.
- **Short connect timeouts**: `loginTimeout=2`, `connectTimeout=2`, `cancelSignalTimeout=2`, `socketTimeout=60` keep one host from stalling the attempt. On Serverless clusters, raise these to survive the roughly 15-second resume.
- **Multi-host URL**: pgJDBC accepts a host list with `targetServerType=primary`: `jdbc:postgresql://cluster:5432,cluster-ro:5432/db?targetServerType=primary&loginTimeout=2&connectTimeout=2&socketTimeout=60&tcpKeepAlive=true` tries both endpoints to find the new writer.
- **Retries and idempotency**: in-flight transactions fail during failover. Use request-ID idempotency for the cases where the commit result is unknown.
- **Cluster Cache Management (CCM)**: on Aurora PostgreSQL, `apg_ccm_enabled=1` keeps a **tier-0 reader's buffer cache synchronized** with the writer so promotion does not start cold. Put one reader of the **same instance class** as the writer in tier 0 and **send it no workload**. CCM is not supported on Global Database secondary clusters.

```java
public final class AuroraDnsDefaults {
  static {
    // Short JVM DNS cache so a failover finds the new writer quickly
    java.security.Security.setProperty("networkaddress.cache.ttl", "1");
    java.security.Security.setProperty("networkaddress.cache.negative.ttl", "3");
  }
  private AuroraDnsDefaults() {}
}
```

### 4.4 RDS Proxy and the AWS Advanced JDBC Wrapper

There are three ways to absorb failover in the application.

| Approach | What it shortens | Watch out for |
|---|---|---|
| Cluster endpoint only | The CNAME flips automatically | You implement DNS TTL, JVM cache, short timeouts and retries. Typically 30–60 s |
| **RDS Proxy** | Bypasses DNS caches and **preserves application connections**, cutting failover time **by up to 66%** | It holds connections open, so Serverless **auto-pause stops working**. Pinning and idle-timeout traps; billed per DB vCPU |
| **Advanced JDBC Wrapper** | Background topology monitoring; the `failover2` plugin reconnects to the new writer | Add the wrapper JAR, change the JDBC URL. Needs IAM permission for topology queries |

The **AWS Advanced JDBC Wrapper** is at **4.8.0** (December 8, 2026) on top of pgJDBC 42.7.15. If `wrapperPlugins` is not specified, the **Failover Plugin v2 (`failover2`)** is enabled by default. v2 does not monitor per connection: a separate thread's **topology monitor** confirms the new writer and wakes all waiting connections, then refreshes faster for 30 seconds after finding it.

| Parameter | Default · behavior |
|---|---|
| `wrapperPlugins` | `failover2` (default when unset) |
| `failoverMode` | `strict-writer` — follow the writer. `reader-or-writer` on the read-only endpoint |
| `failoverTimeoutMs` | `300000` (5 min) — maximum time to reconnect after failover |
| `clusterTopologyRefreshRateMs` | `30000` — normal topology refresh interval |
| `clusterTopologyHighRefreshRateMs` | `100` — fast refresh for 30 s after a new writer appears |
| `failoverReaderHostSelectorStrategy` | `random` — reader selection during failover (2.4.0+) |
| `clusterInstanceHostPattern` | Required when connecting through a CNAME or custom domain; without it the driver cannot build instance hosts |

RDS Proxy pinning, idle timeouts and the `SELECT 1` trap are covered in [AWS Lambda in Production: RDS Proxy connection pools](/en/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/), and layered timeout design in [Timeouts and connection pools in practice](/en/posts/timeout-and-connection-pool-design/).

### 4.5 Spring and HikariCP example

```java
@Configuration
class AuroraDataSourceConfig {

  @Bean
  DataSource dataSource() {
    HikariConfig config = new HikariConfig();
    config.setJdbcUrl(
        "jdbc:aws-wrapper:postgresql://prod-orders.cluster-xxxx.ap-northeast-2.rds.amazonaws.com:5432/orders"
            + "?wrapperPlugins=failover2"
            + "&failoverMode=strict-writer"
            + "&failoverTimeoutMs=300000"
            + "&clusterTopologyRefreshRateMs=30000"
            + "&connectTimeout=5&socketTimeout=60&tcpKeepAlive=true");
    config.setUsername("orders_app");
    config.setPassword(System.getenv("DB_PASSWORD"));  // use Secrets Manager or IAM auth in production
    config.setMaximumPoolSize(20);
    config.setConnectionTimeout(5_000);   // 5 s instead of the 30 s default: drop dead connections fast
    config.setValidationTimeout(2_000);
    config.setMaxLifetime(1_800_000);     // 30 min: recycle pool connections
    config.setKeepaliveTime(300_000);     // 5 min: detect broken connections early
    return new HikariDataSource(config);
  }
}
```

HikariCP's `connectionTimeout` is how long a caller waits to borrow a connection, so a short value fails requests quickly and hands them to the retry loop during failover. Keep `maxLifetime` short (20–30 minutes) so stale connections do not outlive an endpoint change, and keep `keepaliveTime` below it. On **Serverless auto-pause** clusters, however, `connectionTimeout` must exceed the resume time (15 seconds, 30+ after a day idle) so callers do not give up while the instance wakes.

## 5. Blue/Green Deployments — logical replication staging, switchover, PostgreSQL limits

### 5.1 What Blue/Green does

**Aurora Blue/Green Deployments** copy the production environment (blue) into a separate, synchronized staging environment (green), where you rehearse a major or minor engine upgrade or a parameter group change. Aurora builds green by **cloning the production volume**, and the green volume only stores its own incremental changes. Aurora PostgreSQL uses **logical replication** to keep green in sync. When ready, **switchover** promotes green to production with downtime **typically under one minute**. Blue/Green supports Aurora MySQL, Aurora PostgreSQL and Aurora Global Database.

### 5.2 Switchover steps and timeout

Switchover is not the same as manually choosing "Promote" on green; promoting breaks replication and puts the deployment in `Invalid configuration`. A proper switchover runs in this order:

1. **Guardrail checks** — green replication health, lag against the timeout, active writes, Kerberos; blue external replication, long-running writes and DDL, and unsupported PostgreSQL changes (DDL, large objects)
2. **Stop new writes** on both environments
3. **Drop connections** in both and block new ones
4. Wait for **green replication to catch up**
5. **Rename** — green cluster, instances and endpoints take the blue names; blue gets a suffix such as `-old1`
6. Allow connections to both
7. Allow writes on the new production environment

- **Timeout**: `--switchover-timeout` is **30–3,600 seconds**, default **300 seconds (5 minutes)**. If it runs over or stops early, **everything is rolled back** and neither environment changes.
- After switchover, blue is **read-only** until you delete the Blue/Green deployment. To roll back you build a new deployment; you cannot promote blue back.
- **PITR history resets.** Green keeps its own resource ID, so the new production cluster can only be restored to a point **at or after green was created**. Keep the `-old1` blue cluster for your recovery window to retain earlier points (it keeps billing while retained).
- With RDS Proxy, the proxy follows the switchover to green; while blue turns read-only during switchover, Aurora PostgreSQL returns `AdminShutdown: terminating connection due to administrator command` and the application must retry.

```bash
# Create the deployment (green on 18.7 with a new parameter group)
aws rds create-blue-green-deployment \
  --blue-green-deployment-name orders-pg18-upgrade \
  --source arn:aws:rds:ap-northeast-2:123456789012:cluster:prod-orders \
  --target-engine-version 18.7 \
  --target-db-cluster-parameter-group-name prod-orders-pg18

# Switch over (timeout 600 s, default 300 s)
aws rds switchover-blue-green-deployment \
  --blue-green-deployment-identifier bgd-xxxx \
  --switchover-timeout 600
```

### 5.3 Aurora PostgreSQL limitations

Because the replication is PostgreSQL logical replication, **schema changes on blue break the sync**. The docs put the deployment in `Replication degraded`, and the fix is to **delete the deployment and green databases and recreate them**.

| Limit | Behavior · response |
|---|---|
| DDL (`CREATE TABLE`, `CREATE SCHEMA`, ...) | Not replicated to green → `Replication degraded`, switchover blocked. No DDL during the deployment |
| DCL (`GRANT`, `REVOKE`, ...) | Blocked for the same reason |
| Large objects | Only existing ones copied; creating or modifying them triggers `Replication degraded` |
| Sequence `NEXTVAL` | Not synchronized; switchover bumps green sequences to match blue, and hundreds of thousands may time out → raise the timeout |
| Materialized views | Not refreshed on green; refresh manually after switchover. Older versions (below 13.20, 14.17, 15.12, 16.8, 17.4) treat a blue refresh as DDL and block |
| Tables without a primary key | `UPDATE` and `DELETE` cannot replicate. Add a PK or `REPLICA IDENTITY FULL` (slower) |
| Apply worker | Green's logical apply is **single-threaded**; heavy write workloads may lag or fail |
| Unlogged tables | Replicated only with `rds.logically_replicate_unlogged_tables=1`; do not change it after creation |
| Extensions | `pg_partman`, `pglogical`, `pgactive` disabled on blue; `pg_cron` disabled on green; `apg_plan_mgmt` baseline capture `off` on green |
| Partitions | Existing partitions replicate, but **creating new partitions is not supported** |
| Self-managed logical replication | Blue cannot be a logical publisher or subscriber |
| General | No stop/start, no Secrets Manager master password management, Auto Scaling policies are not copied |

### 5.4 Which tool for which change

```mermaid
flowchart TB
  A["Change in production"] --> B{"What changes?"}
  B -->|"Major version · parameter group"| C["Blue/Green deployment"]
  B -->|"Schema DDL"| D["Expand-Contract<br/>online migration"]
  C --> E{"Any DDL · large object<br/>changes during the deployment?"}
  E -->|"No"| F["Sync green · verify<br/>switch over at low traffic"]
  E -->|"Yes"| G["Remove blockers, recreate<br/>or take another path"]
  F --> H["Switchover usually under 1 min<br/>rolled back on failure"]
```

Use Blue/Green for changes that are **hard to roll back**, like a major version upgrade; use Expand-Contract for changes that can be split into online steps, like adding a column or swapping an index. The latter is covered in [Zero-downtime schema migration](/en/posts/zero-downtime-schema-migration/), and backup and PITR planning before an upgrade in [PostgreSQL backup, PITR and DR](/en/posts/postgresql-backup-pitr-dr-design/). Aurora PostgreSQL also offers in-place major upgrades, but they block writes during the upgrade and cannot be rehearsed in advance the way Blue/Green can.

## 6. Write scaling — Global Database, Limitless and DSQL, troubleshooting, a 12-item checklist

### 6.1 Three options

A default Aurora cluster has **one writer**. When you need more write throughput or another Region, there are three answers.

| Option | What it solves · limits |
|---|---|
| **Aurora Global Database** | Cross-Region replication, disaster recovery and local reads. Up to **10 secondary Regions**, up to 16 readers per secondary. Writes stay in the primary (or use write forwarding) |
| **Aurora PostgreSQL Limitless Database** | **Sharding** to go beyond single-Region write and storage limits. A DB shard group (routers and shards), 16–6144 ACU. PostgreSQL 16.4 and 16.6 only |
| **Aurora DSQL** | Serverless, distributed, active-active SQL. A separate product (PostgreSQL 16-compatible wire protocol). OCC, 3,000 rows per transaction, no extensions |

### 6.2 Global Database — cross-Region replication and write forwarding

- **Layout**: one primary Region plus **up to 10 secondary Regions**. Replication happens at the **storage layer**, not in the database engine, with latency typically **under one second** and little impact on the primary.
- **Read scaling**: each secondary can have up to **16 readers** (one more than a single cluster's 15). Aurora serverless readers make secondary capacity flexible.
- **Global writer endpoint**: always points at the primary writer and follows it across switchover and failover.
- **Switchover** (formerly "managed planned failover"): waits for full synchronization first, so **RPO is 0**. On Aurora PostgreSQL 16.8, 15.12, 14.17 and 13.20 and later, read/write recovery typically takes **under 30 seconds**. Same major and minor version required (patch level per compatibility table).
- **Failover** (unplanned): **RPO measured in seconds**, equal to replication lag. Aurora PostgreSQL can set and track an RPO bound with `rds.global_db_rpo`, but tightening it can affect primary transaction processing. Managed failover works even across minor versions, and other clusters are aligned to the new primary's version.
- **Write forwarding**: a secondary forwards write statements to the primary. **Off by default**, enabled per secondary without downtime. Supported on Aurora PostgreSQL 16+ (all minors), 15.4+ and 14.9+. Clients write through the secondary's **reader endpoint**; local write forwarding exists for read-after-write needs. Check `GlobalWriteForwardingStatus` is `enabled`.
- **Monitoring**: `visibility_lag_in_msec` from `aurora_global_db_instance_status()` and CloudWatch `AuroraGlobalDBReplicationLag` show cross-Region lag.

```bash
# Turn on write forwarding on the Tokyo secondary cluster
aws rds modify-db-cluster \
  --db-cluster-identifier orders-tokyo \
  --enable-global-write-forwarding
```

### 6.3 Limitless Database — DB shard groups and sharding

**Aurora PostgreSQL Limitless Database**, GA on October 31, 2024, is horizontal scaling (sharding) for Aurora. Instead of a writer and readers, a **DB shard group** contains **routers** and **shards**.

- **Shards** store subsets of the data. **Routers** accept client connections, parse SQL, send commands to shards, aggregate results and manage **distributed transactions**. Clients connect only to the cluster endpoint (default database `postgres_limitless`).
- **Capacity**: minimum **16 ACU**, maximum **16–6144 ACU** (ask AWS above that). The chosen maximum determines the initial router and shard count — 16–400 ACU gives 2 routers and 2 shards; 2301–6144 ACU gives 8 routers and 16 shards (24 nodes). Changing the maximum later does not change node counts; **shard splits and router additions** use SQL functions (merging is not supported).
- **Limits**: one DB shard group per cluster, at most five per Region. **Aurora I/O-Optimized only**. Enhanced Monitoring, Performance Insights (31+ day retention) and CloudWatch Logs export are mandatory. RDS Proxy, Global Database, Blue/Green, Secrets Manager, AWS Backup and the Data API are not supported.
- **Table types**: **standard** (default, stored on one shard, not distributed), **sharded** (hash-distributed by a shard key that must be part of every primary and unique key), **reference** (full copy on every shard for small lookup data), and **collocated** sharded tables that share a key. Shard key values **cannot be updated** — delete and recreate to change. Serializable isolation is not supported; repeatable read, read committed and read uncommitted are.

```sql
-- Inspect the shard group (routers and shards)
SELECT * FROM rds_aurora.limitless_subclusters;

-- Orders table hash-sharded by tenant_id (PK includes the shard key)
BEGIN;
SET LOCAL rds_aurora.limitless_create_table_mode = 'sharded';
SET LOCAL rds_aurora.limitless_create_table_shard_key = '{"tenant_id"}';
CREATE TABLE orders (
  tenant_id bigint      NOT NULL,
  order_id  bigint      NOT NULL,
  total     numeric(12,2) NOT NULL,
  PRIMARY KEY (tenant_id, order_id)
);
COMMIT;

-- Collocate order_items with orders on the same shard key for single-shard joins
BEGIN;
SET LOCAL rds_aurora.limitless_create_table_mode = 'sharded';
SET LOCAL rds_aurora.limitless_create_table_shard_key = '{"tenant_id"}';
SET LOCAL rds_aurora.limitless_create_table_collocate_with = 'orders';
CREATE TABLE order_items (
  tenant_id bigint NOT NULL,
  order_id  bigint NOT NULL,
  sku       text   NOT NULL,
  qty       int    NOT NULL,
  PRIMARY KEY (tenant_id, order_id, sku)
);
COMMIT;

-- Reference table copied in full to every shard
BEGIN;
SET LOCAL rds_aurora.limitless_create_table_mode = 'reference';
CREATE TABLE countries (code char(2) PRIMARY KEY, name text NOT NULL);
COMMIT;
```

```bash
# Create a DB shard group (max 1,000 ACU -> 4 routers and 6 shards)
aws rds create-db-shard-group \
  --db-shard-group-identifier prod-orders-shard \
  --db-cluster-identifier prod-orders-limitless \
  --max-acu 1000 \
  --min-acu 16
```

Choosing a shard key takes the same instinct as index design: joins and transactions that do not include the shard key force the router to hop between shards. B-Tree column order and covering indexes are covered in [PostgreSQL index design](/en/posts/postgresql-index-design/).

### 6.4 Aurora DSQL — serverless active-active SQL

**Aurora DSQL** is a **separate serverless distributed SQL service**, not an Aurora cluster mode. It speaks the PostgreSQL 16 wire protocol (v3.0+) so psql, pgJDBC and Hibernate connect. It went GA on May 27, 2025, and reached the **Seoul Region on July 3, 2025**. The table below captures what changed through December 2026.

| Item | As of December 2026 |
|---|---|
| Availability SLA | **99.99%** single-Region, **99.999%** multi-Region |
| Storage | Up to **256 TiB** per cluster (doubled from 128 TiB on November 19, 2025) |
| Concurrency | **Optimistic concurrency control (OCC)**, isolation fixed at **Repeatable Read**. Conflicts return serialization errors instead of blocking → **retry** |
| Transaction limits | **3,000 rows** modified per transaction (`INSERT`, `UPDATE`, `DELETE`), one DDL, DDL and DML in separate transactions |
| Connections · schema | Connections time out after **1 hour**. One database `postgres`, UTF-8, **C collation**, UTC. Up to 1,000 schemas per database (December 16, 2026; was 10) |
| SQL surface | PL/pgSQL (November 19, 2026), **triggers** (December 17, 2026), SAVEPOINT (December 16), partial indexes (September), foreign keys. **No extensions**, no temporary tables, no `SERIAL` (use `IDENTITY` or a sequence) |
| Operations | PITR up to **35 days** (December 10, 2026, off by default), CDC to Kinesis GA (July 2026), audit logging (November 18), three-Region peered clusters (December 17, no witness) |
| Performance | A November 19, 2026 storage upgrade lifted **write throughput by up to 50%**, with larger gains on always-increasing primary keys (timestamps, UUIDv7, ULID) |
| Pricing | us-east-1 **$8 per million DPUs**, storage $0.33/GB-month (Seoul $10 per million DPUs). 100,000 DPUs + 1 GB free monthly. Scales to zero when idle |

The billing unit, **DPU**, is the sum of `ComputeDPU + ReadDPU + WriteDPU` (plus `MultiRegionWriteDPU`, CDC `StreamDPU` and `AuditDPU`). Writes cost `max(bytes, 1,024) × 0.00004883` and reads `max(bytes, 2,048) × 0.00000183105`; aborted transactions are billed too. Random UUID primary keys reduce hot partitions, OCC conflicts and cost; after the November 2026 improvement, time-ordered keys write well too.

```sql
CREATE TABLE orders (
  id          uuid PRIMARY KEY,
  customer_id uuid          NOT NULL,
  total       numeric(12,2) NOT NULL,
  created_at  timestamptz   NOT NULL DEFAULT now()
);

-- DSQL builds indexes asynchronously instead of a blocking CREATE INDEX
CREATE INDEX ASYNC orders_customer_idx ON orders (customer_id);
```

### 6.5 Choosing a write-scaling path

```mermaid
flowchart TB
  A["Write throughput · Region needs"] --> B{"Single-Region writer<br/>at its limit?"}
  B -->|"No"| C{"Multi-Region reads ·<br/>disaster recovery needed?"}
  B -->|"Yes"| D{"Accept the PostgreSQL<br/>ecosystem limits?"}
  C -->|"Yes"| G["Aurora Global Database<br/>10 secondary Regions max"]
  C -->|"No"| H["Aurora PostgreSQL<br/>1 writer + 15 readers"]
  D -->|"No"| L["Limitless Database<br/>shard group · hash sharding"]
  D -->|"Yes"| S["Aurora DSQL<br/>OCC · 3,000 rows"]
```

To sum up: for **cross-Region reads and DR**, Global Database (write forwarding exists, but writes still traverse the primary Region, so latency is added). For **single-Region write limits** while keeping the PostgreSQL 16 ecosystem, Limitless. For a **new service with a simple schema** (no extensions, temporary tables or `SERIAL`) that wants active-active multi-Region and no maintenance windows, DSQL is the candidate.

### 6.6 Troubleshooting by symptom

| Symptom | Likely cause · action |
|---|---|
| First connection hangs 15–30 s, then succeeds | Serverless auto-pause resume. Set `connectTimeout` and `sslResponseTimeout` above 15 s (30 s after a day idle) and retry three times |
| Serverless never drops to 0 ACU | RDS Proxy, Global Database, logical replication, zero-ETL, Babelfish, or minimum capacity > 0. Check the 0 ACU setting and timer |
| App keeps hitting the old writer after failover | JVM DNS cache (`networkaddress.cache.ttl`) or long TTL. Set 1 s and use the wrapper or proxy |
| Failover takes over a minute, or close to 10 | No reader, so single-instance recovery (typically under 10 min), or five failed attempts dropped the tiers. Spread readers across AZs |
| Performance drops right after failover | Promoted reader starts with a cold buffer cache. Consider Cluster Cache Management (`apg_ccm_enabled=1`) |
| Blue/Green stuck in `Replication degraded` | DDL, DCL or large object changes during the deployment. Delete the deployment and green databases, then recreate |
| Switchover times out | Hundreds of thousands of sequences or replication lag. Raise `--switchover-timeout` and retry |
| I/O bill spikes | Check whether I/O passed 25% of Aurora spend, then consider I/O-Optimized (once per 30 days) |
| Volume filling up | 256 TiB volume and 32 TiB table limits. Watch `AuroraVolumeBytesLeftTotal` and `VolumeBytesUsed`; clean up large objects |
| Limitless queries are slow | Joins or aggregates without the shard key. Collocate or include the shard key. Shard key values cannot be updated |
| DSQL serialization errors | OCC conflicts. Retry transactions, spread hot keys with random PKs, keep transactions short |
| DSQL transaction limit errors | 3,000-row and one-DDL limits. Commit in batches; use `CREATE INDEX ASYNC` and `DELETE` |

### 6.7 A 12-item production checklist

1. Spread the writer and readers across **three AZs**, with at least one reader in another AZ.
2. Set failover priority (tier 0–15) per role, knowing ties go to the **largest** instance and tiers are ignored after five failed attempts.
3. The application uses only cluster and reader endpoints; no instance endpoint is hard-coded.
4. Failover reconnects are prepared: JVM `networkaddress.cache.ttl=1`, negative TTL 3, TCP keepalive, connect timeout of 5 seconds or less.
5. Absorb failover with RDS Proxy or the Advanced JDBC Wrapper (`failover2`), and add **retries and idempotency** for failed transactions.
6. Decided Standard vs I/O-Optimized from the I/O spend share, checked the **once-per-30-days** switch limit and whether NVMe instances will restart.
7. On Serverless, verified the engine and platform version actually offers the wanted 0–256 or 0–384 ACU range.
8. Before enabling auto-pause, checked for **pause blockers**: RDS Proxy, Global Database, logical replication, zero-ETL, Babelfish.
9. With auto-pause, set connect timeouts above the resume time (15 s, 30 s after a day idle), added retries, and accept that `pg_cron` jobs may be skipped.
10. Sized the Serverless minimum so the working set stays in the buffer pool (use 0 ACU only for loose SLOs) and monitor `ServerlessDatabaseCapacity` and `ACUUtilization`.
11. Before Blue/Green, checked DDL, DCL, large object, sequence and `pg_partman`/`pg_cron` limits, and kept blue through the recovery window because **PITR history restarts at green creation**.
12. Chose among Global Database (10 secondaries, switchover RPO 0), Limitless (16–6144 ACU, shard key in the PK) and DSQL (OCC, 3,000 rows, no extensions) with their limits in hand.

### 6.8 Closing

Aurora PostgreSQL operations mostly reduce to three numbers — the **quorum (4/6 and 3/6)**, the **failover time (typically 30 s, under 60 s)**, and **ACU (0–384, 0 ACU meaning a 15-second resume)**. Once you know storage is separated, "why readers attach without copying data" and "why a single-instance failure takes 10 minutes" follow from the same picture, and I/O-Optimized, auto-pause, Blue/Green, Limitless and DSQL each read as a different way to pay for the constraint you remove. Check today: `replica_lag_in_msec` from `aurora_replica_status()`, `ACUUtilization`, and the I/O request share in Cost Explorer.
