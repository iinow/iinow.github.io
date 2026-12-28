---
layout: post
title: "MySQL 8.4 & 9.7 HA and Replication Design: GTID, Semi-Sync, InnoDB Cluster, and Router vs ProxySQL"
summary: "MySQL 8.4.13.1 and 9.7.4.1 LTS: GTID, semi-sync, clone, InnoDB Cluster vs Router/ProxySQL, failover timing, split-brain defense, and a 12-point checklist."
image: /img/og/mysql-ha-replication-gtid-innodb-cluster-design-en.png
image_alt: "MySQL 8.4 & 9.7 HA and Replication Design: GTID, Semi-Sync, InnoDB Cluster, and Router vs ProxySQL"
category: Dev
lang: en
ref: mysql-ha-replication-gtid-innodb-cluster-design
permalink: /en/posts/mysql-ha-replication-gtid-innodb-cluster-design/
---

<dl class="facts">
  <div><dt>MySQL 8.4 LTS</dt><dd class="long">8.4.13.1</dd></div>
  <div><dt>MySQL 9.7 LTS</dt><dd class="long">9.7.4.1</dd></div>
  <div><dt>Expel timeout</dt><dd>5<small>s</small></dd></div>
  <div><dt>Measured failover</dt><dd class="long">24–31<small>s</small></dd></div>
</dl>

Adding a replica feels like it should give you high availability, but asynchronous replication only ships and replays binary logs. The moment the source freezes, nothing inside replication decides who becomes the new source, when clients learn about it, or how writes to the old source are stopped if it comes back after another node has already taken over. In MySQL those decisions are split between **Group Replication (consensus)**, **MySQL Router or ProxySQL (routing)**, and **Orchestrator (topology management)**.

One number sets the scene. In a public December 2026 measurement on a three-node InnoDB Cluster, freezing the PRIMARY with default settings (MySQL 8.4.13, Router 8.4.10) stopped writes for **24 to 31 seconds**, and 9 of the failed writes happened after the group had already elected a new PRIMARY. Two settings (`expelTimeout=0` and Router `connect_timeout=1`) cut the same scenario to about **7.5 seconds**. That comes with a price: a six-second network blip can now expel a member. This article walks through where those 30 seconds come from, what can be tuned, and what must not be touched — as the basis for a MySQL HA design.

The baselines are **MySQL 8.4.13.1 LTS** (2026-11-24) and **MySQL 9.7.4.1 LTS** (2026-11-24), **MySQL Router 26.10.0**, **MySQL Shell 26.10.0.1**, **ProxySQL 3.0.13** (2026-11-28), and **Orchestrator 4.32.1** (2026-11-20). Chapter 1 covers the late-2026 version map and the November critical patch update; chapter 2 covers GTID, semi-sync, parallel replication, and clone; chapter 3 covers InnoDB Cluster and Group Replication defaults; chapter 4 compares Router, ProxySQL, and Orchestrator; chapter 5 covers failover latency, split-brain, and troubleshooting; and chapter 6 covers InnoDB tuning plus a 12-point operations checklist.

1. The late-2026 MySQL version map and what changed for HA — 8.4 and 9.7 LTS, 26.10 Innovation, the November CSPU, components 9.7 brought to Community Edition
2. GTID, semi-sync, parallel replication, and clone — designing the replication plane
3. InnoDB Cluster and Group Replication design — consistency levels, flow control, distributed recovery, limits
4. MySQL Router vs ProxySQL and Orchestrator — traffic routing and failover compared
5. Failover latency, split-brain, and troubleshooting — the anatomy of 30 seconds and ERROR 3100 / 1290
6. InnoDB tuning, monitoring, and a 12-point operations checklist

For the application side of replication lag and read/write splitting, see [DB Read/Write Split and PgBouncer](/en/posts/database-read-write-split-pgbouncer-design/); for the same problem on another engine, [PostgreSQL High Availability and Failover](/en/posts/postgresql-ha-patroni-replication-failover-design/); for InnoDB locks and deadlocks, [MySQL InnoDB Locks and Deadlocks](/en/posts/mysql-innodb-locks-and-deadlocks/); for isolation levels, [Transaction Isolation and MVCC](/en/posts/transaction-isolation-mvcc-design/); for online schema changes, [Zero-Downtime Schema Migration](/en/posts/zero-downtime-schema-migration/); for pools and timeouts, [Timeouts and Connection Pools](/en/posts/timeout-and-connection-pool-design/); and for shutdown ordering, [Graceful Shutdown in Practice](/en/posts/graceful-shutdown-design/).

## 1. The late-2026 MySQL version map and what changed for HA

### 1.1 Where the versions you run stand today

As of the October 20, 2026 releases and the November 24 critical patch, three lines are supported: the LTS lines **8.4** and **9.7**, and the Innovation line **26.10**. MySQL 8.0 left Extended Support in April 2026 and sits in Oracle Sustaining Support only, and Innovation line 26.7 was superseded by 26.10.

| Line | GA · latest patch (Dec 2026) | Premier / Extended | Notes |
|---|---|---|---|
| MySQL 8.4 LTS | 2024-04-30 · 8.4.13.1 (2026-11-24) | 2029-04 / 2032-04 | `mysql_native_password` disabled by default |
| MySQL 9.7 LTS | 2026-04-21 · 9.7.4.1 (2026-11-24) | 2031-04 / 2034-04 | 9.7.0 moved four Enterprise replication components to CE |
| MySQL 26.10 Innovation | 2026-10-20 · 26.10.0.1 (2026-11-24) | until next Innovation | CalVer track, Health Monitor added to CE |
| MySQL 8.0 | 2018-04 · 8.0.46 | ended (Premier 2025-04) | Extended ended 2026-04, Sustaining Support only |
| MySQL 26.7 Innovation | 2026-07-28 · 26.7.1 (2026-08-18) | ended | Superseded by 26.10 |

8.4 Premier Support runs to April 2029, so it is not urgent, but with 9.7 LTS available a new cluster naturally goes to 9.7. It has two more years of support than 8.4 and includes the HA observability components covered in section 1.3 in Community Edition. If your organization standardized on 8.4, patch to 9.7.4.1 first and then move to the 9.7 LTS line.

### 1.2 The November 2026 CSPU — the biggest fixes were outside the server

Oracle published its November Critical Security Patch Update on 2026-11-17, and MySQL source and binaries followed on 2026-11-24. There are ten MySQL fixes, and three of them can be exploited over the network without an account.

| CVE | CVSS 3.1 | Component | Protocol | Affected |
|---|---|---|---|---|
| CVE-2026-115557 | 9.8 | MySQL Shell Core Client (bundled Python) | HTTP | MySQL Shell 26.10.0 |
| CVE-2026-114952 | 9.1 | MySQL Server client programs | MySQL Protocol | 8.4.0–8.4.13, 9.7.0–9.7.4, 26.10 |
| CVE-2026-92392 | 8.1 | Bundled curl | HTTP/2 | 8.4.0–8.4.13, 9.7.0–9.7.4, 26.10 |
| Other 7 fixes | 2.5–7.2 | Server (Replication, Optimizer, Logging, GIS and others) | MySQL Protocol | Requires an authenticated account |

The often-quoted "highest CVSS 9.1" is **server-side only**. The highest score in the CSPU is 9.8 in the Python bundled with MySQL Shell (CVE-2026-115557), and patching the server does not close it. If you drive AdminAPI from MySQL Shell, upgrade Shell to 26.10.0.1 as well. Percona Server for MySQL (8.4.13-13, 9.7.4-4) and Percona XtraDB Cluster carried the same fixes by 2026-12-23.

In MySQL 8.4 `mysql_native_password` is already disabled by default and was removed in 9.0; 8.4 defaults to `caching_sha2_password`. Accounts added for replication, Router, and monitoring are no exception, so the old `IDENTIFIED WITH mysql_native_password` recipe simply fails on 9.7. Router 26.10.0 fixed a `COM_CHANGE_USER` bug (#40022146) that returned 1045 for `caching_sha2_password` full authentication depending on the TLS combination, so bring both Shell and Router to the latest patch.

### 1.3 What MySQL 9.7 LTS brought to Community Edition for HA

The headline of 9.7.0 (2026-04-21) is that four Enterprise-only replication components and Telemetry moved into Community Edition. For HA operations they mean one thing: you can now see "why replication is slow, why the group is throttling, who will become PRIMARY" from SQL.

| Component | URN | What it provides |
|---|---|---|
| Replication Applier Metrics | `file://component_replication_applier_metrics` | `performance_schema.replication_applier_metrics`, `replication_applier_progress_by_worker`: wait counts and times, committed transactions, events and bytes, per-worker progress |
| Group Replication Flow Control Statistics | `file://component_group_replication_flow_control_stats` | `Gr_flow_control_throttle_count`, `Gr_flow_control_throttle_active_count`, `Gr_flow_control_throttle_time_sum`, `Gr_flow_control_throttle_last_throttle_timestamp` |
| Group Replication Resource Manager | plugin component | Watches per-member applier and recovery channel lag and memory use, expels overloaded members, and lets them rejoin when conditions improve |
| Group Replication Primary Election | `file://component_group_replication_elect_prefers_most_updated` | On failover, prefers the secondary with the smallest backlog (the most up-to-date one) |
| Telemetry | — | Metrics export to OpenTelemetry and Prometheus (WL #17224) |

Installation is simple. Applier Metrics installs with `INSTALL COMPONENT 'file://component_replication_applier_metrics';` and does nothing when `replica_parallel_workers` is 0, so parallel replication must be on. Primary Election needs the component on every member plus `group_replication_elect_prefers_most_updated.enabled=ON` on each member; otherwise selection falls back to weight and UUID order. Its status variables are `Gr_latest_primary_election_by_most_uptodate_members_trx_delta` (transaction gap between the new PRIMARY and the most advanced secondary) and `Gr_latest_primary_election_by_most_uptodate_member_timestamp`.

Version policy for replication changed too. **`replica_allow_higher_version_source`** (9.7.0, WL #17202) defaults to `ON`; set it `OFF` and a replica refuses to connect to a higher-version source. Patch differences within the same LTS series (for example source 9.7.5, replica 9.7.1) are still allowed. This is the switch that blocks the classic upgrade mistake of an old replica attaching to a new source.

On the other side, 9.7.2 deprecated `group_replication_communication_stack` and `group_replication_ip_allowlist` (WL #17300). The former chooses between the XCom stack and the MySQL communication stack, and InnoDB Cluster already defaults to `MYSQL`. If you run standalone Group Replication on XCom, plan the move to the MySQL communication stack (authentication and network namespace support) because those variables are scheduled for removal.

### 1.4 Router, ProxySQL, Orchestrator, Shell — the tool tracks

Tools follow a different release model from the server. Since 26.7 (2026-07-28), MySQL Shell and MySQL Router use a **single release model**: the 8.4 and 9.7 series are discontinued, and the latest release supports 8.4, 9.7, and 26.10 servers alike. The habit of matching Router's version to the server's is one to drop.

| Tool | Latest (date) | HA-relevant changes |
|---|---|---|
| MySQL Router | 26.10.0 (2026-10-20), 26.10.0.1 (2026-11-24) | Reload TLS certificates, keys, and CRLs without restart (`--reload-tls`, SIGHUP). DHE cipher suites removed from defaults. Fixes for port 6446 staying closed after routes were quarantined by a transient network failure (#38256424) and for the RW listener closing right after a restart (#39215253) |
| MySQL Router 26.7 | 26.7.0 (2026-07-28) | `[http_server]` limits: `max_http_connections` 1024, `max_request_body_size` and `max_response_body_size` 16MiB (previously unlimited) |
| MySQL Shell | 26.10.0.1 (2026-11-24) | AdminAPI (`dba.createCluster`, `cluster.setOption`). 26.10.0.1 fixes the bundled Python CVE |
| ProxySQL | 3.0.13 Stable (2026-11-28) | HTTPS for REST API and Prometheus `/metrics` (`admin-restapi_use_ssl`), MySQL-only or PostgreSQL-only startup, MySQL packet parsing memory corruption fix (GHSA-w9p8-gf9c-hffr), fix for a SELECT after a failed statement leaving the writer with `transaction_persistent` (#6618). 3.1.13 Innovative and 4.0.13 Plugin Chassis are prereleases |
| Orchestrator | 4.32.1 (2026-11-20) | Maintained by ProxySQL since April 2026 (`4.30.0`). Fixes a restart crash while restoring Raft state and false errant-GTID alerts on cascading replicas. Built-in ProxySQL hostgroup update hooks |

ProxySQL 3.0.13 is a stable security and bug-fix release, but the more common field mistake is knowing monitor intervals differently from the documentation. ProxySQL has built-in defaults (read_only check every 1000 ms) and package `/etc/proxysql.cnf` values (1500 ms) that differ. It comes up again in chapter 4.

### 1.5 The typical InnoDB Cluster stack

The baseline for this article is a three-node InnoDB Cluster (Group Replication, single-primary) behind MySQL Router. Applications connect to Router's read-write port (6446), read-only port (6447), or the automatic read-write split port (6450), and Router follows whichever node is PRIMARY using its metadata cache (default ttl 0.5 seconds).

```mermaid
flowchart TB
  APP["Application · HikariCP<br/>retry 2013 · 2003 · 1290"] --> RT["MySQL Router 26.10<br/>0.5s metadata cache ttl"]
  RT -->|"6446 · 6450 writes"| P["PRIMARY<br/>MySQL 8.4.13.1"]
  RT -->|"6447 reads"| S1["SECONDARY 1<br/>MySQL 8.4.13.1"]
  RT -->|"6447 reads"| S2["SECONDARY 2<br/>MySQL 8.4.13.1"]
  P -->|"consensus · certify"| S1
  P -->|"consensus · certify"| S2
  S1 -->|"consensus · certify"| S2
  DBA["DBA · MySQL Shell 26.10<br/>AdminAPI"] -.->|"status · switch"| P
```

The data plane is Group Replication; the decision plane is split between Group Replication's consensus (who is PRIMARY) and Router's cache (where to send the connection). The time in between — **suspicion, expulsion, election, Router refresh** — is the 30 seconds dissected in chapter 5. The classic source-plus-two-replicas topology with Orchestrator and ProxySQL on top is still valid, and chapter 4 compares the two on the same criteria.

## 2. GTID, semi-sync, parallel replication, and clone

### 2.1 Turning on GTID-based replication

MySQL 8.4 defaults to `gtid_mode=OFF` and `enforce_gtid_consistency=OFF`. Moving to GTID is an online, one-step-at-a-time transition, and it is easy to miss that `enforce_gtid_consistency=ON` must come before `gtid_mode=ON`.

```sql
-- 1) every server: allow only GTID-safe statements
SET PERSIST enforce_gtid_consistency = ON;
-- 2) every server: new transactions stay anonymous, replicated ones may carry GTIDs
SET PERSIST gtid_mode = OFF_PERMISSIVE;
-- 3) every server: new transactions get GTIDs
SET PERSIST gtid_mode = ON_PERMISSIVE;
-- 4) confirm no anonymous transactions remain (must be 0)
SELECT @@GLOBAL.gtid_executed;
SHOW STATUS LIKE 'Ongoing_anonymous_transaction_count';
-- 5) every server
SET PERSIST gtid_mode = ON;
```

| `gtid_mode` | New transactions | Replicated transactions | When to use |
|---|---|---|---|
| `OFF` | anonymous | anonymous only | default, no GTID |
| `OFF_PERMISSIVE` | anonymous | anonymous or GTID | step 1: begins accepting GTID replication |
| `ON_PERMISSIVE` | GTID | anonymous or GTID | step 2: finishes draining anonymous from older sources |
| `ON` | GTID only | GTID only | target state, enables `SOURCE_AUTO_POSITION=1` |

Once the transition is done, replicas connect with `CHANGE REPLICATION SOURCE TO ... SOURCE_AUTO_POSITION=1`, using the GTID set instead of a file and position. With GTID, failover no longer needs a human to compute "which binary log file and byte offset"; and if the source purges a GTID the replica still needs, `ERROR 1236` shows up immediately. Group Replication sits on GTID-based replication, so InnoDB Cluster makes GTID mandatory.

```ini
# /etc/my.cnf - common (source / replica)
[mysqld]
server-id                = 1
log_bin                  = mysql-bin
binlog_format            = ROW
gtid_mode                = ON
enforce_gtid_consistency = ON
log_replica_updates      = ON
binlog_expire_logs_seconds = 604800   # default 2592000 (30 days) → 7 days
sync_binlog              = 1
innodb_flush_log_at_trx_commit = 1
```

`log_bin` is on by default in MySQL 8.4 (only manual `--initialize` turns it off). `binlog_expire_logs_seconds` defaults to 2592000 seconds (30 days) and `binlog_expire_logs_auto_purge` to `ON`. If you provision replicas with clone often, the retention period is exactly "how old a replica can be and still catch up incrementally", so size retention and disk together instead of keeping 30 days by default.

### 2.2 Semi-sync — the commit path and AFTER_SYNC vs AFTER_COMMIT

Semi-sync is for **asynchronous topologies**: the source returns commit success to the client only after at least one replica acknowledges receipt. Group Replication solves the same problem with its own majority certification, so an InnoDB Cluster does not also need the semi-sync plugins.

```sql
-- source
INSTALL PLUGIN rpl_semi_sync_source SONAME 'semisync_source.so';
-- replica
INSTALL PLUGIN rpl_semi_sync_replica SONAME 'semisync_replica.so';
-- in my.cnf or SET GLOBAL on each side
-- rpl_semi_sync_source_enabled = ON
-- rpl_semi_sync_replica_enabled = ON
```

| Variable | Default | Meaning |
|---|---|---|
| `rpl_semi_sync_source_enabled` | `OFF` | Semi-sync active on the source |
| `rpl_semi_sync_replica_enabled` | `OFF` | Replica sends ACKs |
| `rpl_semi_sync_source_timeout` | `10000` ms | Maximum ACK wait; then falls back to async |
| `rpl_semi_sync_source_wait_for_replica_count` | `1` | ACKs required per transaction |
| `rpl_semi_sync_source_wait_no_replica` | `ON` | Keep waiting until the timeout even if replica count drops |
| `rpl_semi_sync_source_wait_point` | `AFTER_SYNC` | When the source waits for the ACK |

```mermaid
sequenceDiagram
  participant A as Application
  participant S as SOURCE
  participant B as Binary log
  participant R as REPLICA
  A->>S: COMMIT
  S->>B: write transaction and fsync
  S->>R: send events
  R->>R: write relay log then ACK
  R-->>S: ACK received
  S->>S: commit InnoDB and return OK
  Note over S,R: AFTER_SYNC default, commit stays invisible until ACK
```

| Aspect | `AFTER_SYNC` (default) | `AFTER_COMMIT` |
|---|---|---|
| Wait point | After binlog fsync, before InnoDB commit | After InnoDB commit, before replying to the client |
| Visibility to others | Commit is published after ACK; every client sees it at once | Other clients can see the commit before the ACK |
| Loss on source failure | Acknowledged transactions are in the replica relay log: no loss | Commits seen by other clients but not yet acknowledged can be lost (phantom reads) |
| Reusing the old source | Binary log may hold uncommitted transactions: discard the source | — |
| Latency | One network round trip added to commit | Same |

What gets missed in operations is the **timeout fallback**. If a replica stalls or disconnects for 10 seconds, the source reverts to async, and commits after that point can be lost. `Rpl_semi_sync_source_status` is 1 while waiting on a responsive replica, 0 when disabled or downgraded. `Rpl_semi_sync_source_no_tx` counts commits not acknowledged semi-synchronously and `Rpl_semi_sync_source_yes_tx` counts acknowledged ones. Without monitoring those three, "we turned semi-sync on" and the actual guarantee can diverge without anyone noticing.

### 2.3 Parallel replication — 8.4 is multi-threaded by default

In MySQL 8.4 the replica defaults are `replica_parallel_workers=4`, `replica_preserve_commit_order=ON`, and `replica_parallel_type=LOGICAL_CLOCK`. Nothing has to be enabled for a multi-threaded applier. `replica_parallel_workers=0` is deprecated (it warns); use 1 for a single applier thread. `replica_preserve_commit_order=ON` makes workers commit in relay log order so that "everything before the last executed transaction is executed" still holds. With it OFF, commits can land out of order and gaps appear in executed transaction sequences, affecting logging and recovery.

| Variable | MySQL 8.4 default | Notes |
|---|---|---|
| `replica_parallel_workers` | `4` | `0` deprecated. 1 means one worker plus coordinator, order preserved |
| `replica_preserve_commit_order` | `ON` | Requires `LOGICAL_CLOCK` |
| `replica_parallel_type` | `LOGICAL_CLOCK` | Deprecated. `DATABASE` parallelization scheduled for removal |
| `binlog_transaction_dependency_tracking` | none | Removed in 8.4.0. The server always writes WRITESET dependency information |
| `replica_allow_higher_version_source` | `ON` (9.7.0+) | `OFF` rejects higher-version sources (same LTS patch levels allowed) |

The removal of `binlog_transaction_dependency_tracking` in 8.4.0 means an old my.cnf that still sets it stops the server from starting (setting a removed variable is an error). The server now always records transaction dependencies the WRITESET way and replicas parallelize from it. In 9.7 the Applier Metrics component separates "time waiting for a free worker" (WAITS_FOR_AVAILABLE_WORKER) from "time waiting for a dependent transaction to commit" (WAITS_COMMIT_SCHEDULE_DEPENDENCY), which tells you whether lag comes from a busy source or a slow replica disk.

### 2.4 Semi-sync, parallelization, and durability defaults

The surest way to cut replication lag is to let the replica apply more transactions at the same moment. InnoDB fixes the dependency information at commit, so short, frequent commits parallelize well. One transaction that updates hundreds of thousands of rows, on the other hand, blocks a single worker until it finishes. That is the same root as the Group Replication transaction size limit in section 3.6.

Durability defaults are `innodb_flush_log_at_trx_commit=1` and `sync_binlog=1`. Lowering them (say to `2` and `0`) trades fsyncs per commit for throughput and can lose up to a second of commits if the OS dies, which also breaks semi-sync's no-loss promise. With `AFTER_SYNC` the source syncs the binary log then waits for the ACK, so "the replica has a copy" and "the source's InnoDB has it" are different things. The mode assumes the old source is never reused after failover.

### 2.5 The clone plugin — provisioning replicas and group members

Starting a new replica or group member from an empty data directory means replaying millions of transactions. The clone plugin copies the donor's physical data as one consistent snapshot and transfers the replication coordinates, giving the receiver a clean starting point.

```sql
-- on donor and recipient
INSTALL PLUGIN clone SONAME 'mysql_clone.so';
-- on the donor: allow the recipient host
SET GLOBAL clone_valid_donor_list = 'db1.internal:3306';
-- on the recipient (its data directory is wiped and the server restarts)
CLONE INSTANCE FROM 'clone_user'@'db2.internal':3306
  IDENTIFIED BY '***'
  DATA DIRECTORY = '/var/lib/mysql';
-- check progress
SELECT STATE, ERROR_NO, BINLOG_FILE, BINLOG_POSITION, GTID_EXECUTED
FROM performance_schema.clone_status;
```

| Aspect | Detail |
|---|---|
| Transferred | InnoDB data and system tables, replication metadata (`mysql.slave_master_info` and siblings), binary log position (`BINLOG_FILE`, `BINLOG_POSITION`), `gtid_executed` set |
| Not transferred | Binary log files and relay log files themselves |
| So what is needed | Attach the replica before the donor purges the binary logs, or the handshake fails. Clone and join immediately |
| Recipient caution | The data directory is wiped and overwritten. Back up first. Includes a `RESTART` stage |
| Stages | `DROP DATA` → `FILE COPY` → `PAGE COPY` → `REDO COPY` → `FILE SYNC` → `RESTART` → `RECOVERY` (`performance_schema.clone_progress`) |

Group Replication embeds clone in distributed recovery. If the transaction gap between the joining member and the donor exceeds `group_replication_clone_threshold`, or the required binary logs are already purged, it performs a remote clone automatically. Note that **the default is `9223372036854775807` (the maximum)**, so by default the group almost always attempts binary log state transfer and uses clone only when incremental transfer is impossible. `group_replication_start_on_boot=ON` lets the group handle the post-clone restart automatically. Lowering the threshold has a documented trap: more transactions than the threshold arriving during clone trigger another clone, possibly forever. Keep the default and size binary log retention so incremental transfer stays possible.

| Method | Speed | Consistency start point | Load on donor | Best for |
|---|---|---|---|---|
| Clone | Physical copy, fastest | Binary log position + GTID | Donor disk reads | New replicas, long-stale members, large lag |
| `mysqldump --single-transaction` / `mysqlpump` | Proportional to data size | Consistent snapshot plus coordinates | Donor CPU and IO | Small data, filtering, logical moves |
| Empty instance replaying replication | Slowest | GTID auto-position | Donor binary log reads | Small gaps, short history |

## 3. InnoDB Cluster and Group Replication design

### 3.1 Building a three-node cluster and its ports

InnoDB Cluster is Group Replication plus MySQL Shell AdminAPI plus the metadata schema (`mysql_innodb_cluster_metadata`). Prepare each instance, create the cluster, then add secondaries. Default ports are 3306 for MySQL, 33060 for X Protocol, and 33061 for group communication (`group_replication_local_address`). Group communication must be open between hosts, and a group holds at most 9 members.

```javascript
// MySQL Shell (JavaScript) - prepare instances
dba.configureInstance('admin@db1:3306', {
  clusterAdmin: 'clusteradmin',
  restart: true
});

// create the cluster (8.4 default consistency = BEFORE_ON_PRIMARY_FAILOVER)
var cluster = dba.createCluster('shop', {
  localAddress: 'db1:33061',
  expelTimeout: 5
});

// add secondaries - choose the recovery method
cluster.addInstance('admin@db2:3306', { recoveryMethod: 'clone' });
cluster.addInstance('admin@db3:3306', { recoveryMethod: 'clone' });

cluster.status({ extended: 2 });
```

`recoveryMethod` is `auto`, `clone`, or `incremental`. `auto` decides from the gap, and clone restarts the recipient instance. With three or more nodes one secondary serves as the clone donor, so watch its disk and binary log load.

### 3.2 Group Replication defaults — what 8.4 changed

MySQL 8.4 changed two Group Replication defaults: `group_replication_consistency` from `EVENTUAL` to **`BEFORE_ON_PRIMARY_FAILOVER`**, and `group_replication_exit_state_action` from `READ_ONLY` to **`OFFLINE_MODE`**. Both block the odd reads and writes right after failover by default.

| Variable | 8.4 default | Meaning |
|---|---|---|
| `group_replication_single_primary_mode` | `ON` | One PRIMARY takes writes, the rest are SECONDARY |
| `group_replication_consistency` | `BEFORE_ON_PRIMARY_FAILOVER` | Holds new transactions on the new PRIMARY until the backlog is applied |
| `group_replication_exit_state_action` | `OFFLINE_MODE` | On leaving the group unintentionally: `offline_mode=ON` plus `super_read_only=ON` |
| `group_replication_member_expel_timeout` | `5` s | Extra wait after suspicion before expulsion (the 5 s detection period is separate) |
| `group_replication_autorejoin_tries` | `3` | Three auto-rejoin attempts after expulsion, 5 minutes apart |
| `group_replication_unreachable_majority_timeout` | `0` | A minority partition waits forever |
| `group_replication_transaction_size_limit` | `150000000` bytes (~143 MiB) | Larger transactions are rolled back and never broadcast |
| `group_replication_message_cache_size` | `1073741824` (1 GiB) | Keeps missed messages for a member that might reconnect |
| `group_replication_flow_control_certifier_threshold` | `25000` | Certifier queue threshold that triggers flow control |
| `group_replication_flow_control_applier_threshold` | `25000` | Applier queue threshold |
| `group_replication_communication_stack` | `XCOM` (standalone GR) / `MYSQL` (InnoDB Cluster) | Deprecated in 9.7.2 |
| `group_replication_auto_increment_increment` | `7` | Multi-primary auto-increment step (covers up to 9 members) |

When reading `group_replication_member_expel_timeout`, remember the 5-second detection period comes first. As the documentation puts it, the default 5 means **5 seconds to raise a suspicion plus 5 seconds before the suspect is liable for expulsion**. Implementation adds more time on top. That is why the measurement in chapter 5 saw `expelTimeout=1` and `5` both elect at around 21 seconds.

### 3.3 Transaction consistency levels — what is guaranteed and what it costs

Unlike asynchronous replication, Group Replication certifies writes with a majority before committing. When a PRIMARY commit becomes visible on a SECONDARY is governed by `group_replication_consistency`, whose 8.4 default is `BEFORE_ON_PRIMARY_FAILOVER`.

| Level | Write latency | Read latency | Guarantee |
|---|---|---|---|
| `EVENTUAL` | none | none | Eventually consistent. Stale reads right after failover |
| `BEFORE_ON_PRIMARY_FAILOVER` (default) | none | failover only | New transactions wait on the new PRIMARY until the backlog is applied; normal reads stay fast |
| `BEFORE` | waits for prior transactions | waits for prior transactions | Every member sees preceding commits |
| `AFTER` | waits for other members to apply | none | Once this transaction ends, every member sees it. Suits read-heavy groups |
| `BEFORE_AND_AFTER` | both waits | waits for prior | Strongest guarantee, highest cost |

In practice keep `BEFORE_ON_PRIMARY_FAILOVER` globally and raise only specific requests per session, for example `SET SESSION group_replication_consistency = 'BEFORE';`. `AFTER` is only reasonable for read-dominant groups; in write-heavy OLTP commit latency grows sharply.

### 3.4 Flow control and 9.7 observability

A slow member drags the whole group. When one member's applier queue (or certifier queue) passes the 25000 threshold, Group Replication throttles writes on faster members to give the slow one time to catch up. That is flow control, and it explains many "why did write latency suddenly jump" moments.

MySQL 9.7 Community Edition exposes it as status variables.

```sql
INSTALL COMPONENT 'file://component_group_replication_flow_control_stats';
SELECT VARIABLE_NAME, VARIABLE_VALUE
FROM performance_schema.global_status
WHERE VARIABLE_NAME LIKE 'Gr_flow_control%';
-- Gr_flow_control_throttle_active_count  transactions throttled now
-- Gr_flow_control_throttle_count         cumulative throttles
-- Gr_flow_control_throttle_time_sum      cumulative throttle time in microseconds
-- Gr_flow_control_throttle_last_throttle_timestamp  last throttle time
```

These are member-scoped and reset on server restart, group bootstrap, and new member joins, so they answer "how much throttling since the last join". If `throttle_time_sum` keeps climbing, look at the slow member's disk, CPU, or network first — and remember that the Resource Manager new in CE on 9.7 expels and rejoins members that lag excessively; an expelled member goes to `ERROR` and rejoins by clone or binary log state transfer.

### 3.5 Clone-based distributed recovery and rejoin

When a member is expelled or comes back after a long absence, the group starts distributed recovery. It first follows the donor's binary log over the `group_replication_recovery` channel (incremental), and if that is impossible or the gap exceeds `group_replication_clone_threshold`, it clones. A clone replaces the member's data dictionary and any errant transactions with the donor's snapshot. So before asking "is the data correct after recovery", check whether a clone happened.

```sql
-- member and channel state
SELECT MEMBER_HOST, MEMBER_PORT, MEMBER_STATE, MEMBER_ROLE, MEMBER_VERSION
FROM performance_schema.replication_group_members;

SELECT CHANNEL_NAME, SERVICE_STATE, LAST_ERROR_MESSAGE
FROM performance_schema.replication_connection_status;

SELECT CHANNEL_NAME, WORKER_ID, APPLYING_TRANSACTION, LAST_APPLIED_TRANSACTION, APPLYING_TRANSACTION_ORIGINAL_COMMIT_TIMESTAMP
FROM performance_schema.replication_applier_status_by_worker
WHERE CHANNEL_NAME = 'group_replication_applier';
```

### 3.6 Group Replication limits and workarounds

Group Replication is not universal. Its documented limits surface right at failover or during bulk work if the design ignores them.

| Limit | Detail | Workaround |
|---|---|---|
| Storage engine | InnoDB only; MEMORY and other engines, even for temporary tables, can error | `disabled_storage_engines="MyISAM,BLACKHOLE,FEDERATED,ARCHIVE,MEMORY"` |
| Primary key | Every table needs a PK or a non-null unique key | Clean up PK-less tables during migration; consider `sql_require_primary_key=ON` |
| Transaction size | Above 150,000,000 bytes (~143 MiB) the transaction is rolled back, which can surface as `ERROR 3100` | Split batches. Raising the limit temporarily is possible but costs memory and bandwidth |
| Group size | Maximum 9 members | Odd counts: 3, 5, 7. With 5+, account for WAN latency |
| Multi-primary | `SERIALIZABLE` rejected, `CASCADE` foreign keys rejected (with `enforce_update_everywhere_checks=ON`), `SELECT ... FOR UPDATE` deadlocks, gap locks invisible to certification | Default to single-primary. Use multi-primary sparingly with `READ COMMITTED` |
| DDL | Concurrent DDL on different members is not conflict-detected in multi-primary | Run DDL on the PRIMARY only from one pipeline |
| Heavy DDL and locks | DDL goes through group certification; long DDL causes throttling and timeouts | Expand-contract from [Zero-Downtime Schema Migration](/en/posts/zero-downtime-schema-migration/) |

## 4. MySQL Router vs ProxySQL and Orchestrator — traffic routing and failover compared

### 4.1 MySQL Router 26.10 — ports, metadata cache, configuration

Router reads the InnoDB Cluster metadata to tell PRIMARY from SECONDARY and forwards connections accordingly. `--bootstrap` creates these ports by default.

| Port | Protocol · target | Notes |
|---|---|---|
| 6446 | Classic · PRIMARY | Read/write, `first-available` |
| 6447 | Classic · SECONDARY | Read-only, `round-robin-with-fallback` |
| 6448 | X Protocol · PRIMARY | Document store, X DevAPI |
| 6449 | X Protocol · SECONDARY | |
| 6450 | Classic · PRIMARY + SECONDARY | Read-write split route (`[routing:read_write_split]`, `access_mode=auto`, `connection_sharing=1`) |

Port 6450 is bootstrapped by default and can be turned off with `--disable-rw-split`. Per session you can send `ROUTER SET access_mode='read_write'` or `query_attribute router.access_mode read_write`. With `wait_for_my_writes=1`, read queries wait until the session's last written transaction is visible (timeout `wait_for_my_writes_timeout`, default 1 second, then falls back to the PRIMARY). It does not prevent lost updates in read-then-write transactions, so keep those paths explicitly on 6446 or 6450.

```ini
# /etc/mysqlrouter/mysqlrouter.conf - what to look at after bootstrap
[DEFAULT]
connect_timeout=5          # value written by bootstrap. 1-2 is worth testing in one DC
max_idle_server_connections=64

[metadata_cache:shop]
cluster_type=gr
router_id=1
user=mysql_router1_xxxx
metadata_cluster=shop
ttl=0.5                    # default 0.5s. With --conf-use-gr-notifications ttl=60
auth_cache_ttl=-1
auth_cache_refresh_interval=2
use_gr_notifications=0

[routing:shop_rw]
bind_address=0.0.0.0
bind_port=6446
destinations=metadata-cache://shop/?role=PRIMARY
routing_strategy=first-available
protocol=classic

[routing:shop_ro]
bind_address=0.0.0.0
bind_port=6447
destinations=metadata-cache://shop/?role=SECONDARY
routing_strategy=round-robin-with-fallback
protocol=classic

[routing:read_write_split]
bind_port=6450
destinations=metadata-cache://shop/?role=PRIMARY_AND_SECONDARY
routing_strategy=round-robin
access_mode=auto
protocol=classic
connection_sharing=1
```

With `use_gr_notifications=1` (`--conf-use-gr-notifications` at bootstrap), members push membership changes over the X Protocol port so `ttl` can be large (60 seconds). With the default (`use_gr_notifications=0`, `ttl=0.5`), Router re-reads metadata every 0.5 seconds and, during a failure, waits `connect_timeout` (5 seconds by default) each time it tries the dead PRIMARY. The 30 seconds in chapter 5 is these two clocks overlapping.

Two operational changes in Router 26.10.0 are worth remembering. First, TLS certificates, CA files, and CRLs can be reloaded without restart via `mysqlrouter --reload-tls` or `systemctl reload mysqlrouter.service` (paths, TLS modes, and cipher lists are not reloaded). Second, a transient network failure could quarantine every destination, close the 6446 listener, and leave it closed after the backend recovered (#38256424). That bug produces "all nodes are up but Router sends nothing", which alone justifies upgrading past 26.10.

### 4.2 ProxySQL 3.0.13 — hostgroups and monitoring defaults

Unlike Router, ProxySQL routes by hostgroups (writer 10, reader 20, offline 30, and so on). It has separate tables for Group Replication (`mysql_group_replication_hostgroups`) and asynchronous replication (`mysql_replication_hostgroups`). Group Replication monitoring has supported MySQL 8.4 and 9.x since ProxySQL 3.0.2 (2025-08-06), so 3.0.13 or later is the safe choice with 8.4 and 9.7 servers.

```sql
-- ProxySQL Admin (admin:6032)
INSERT INTO mysql_group_replication_hostgroups
  (writer_hostgroup, backup_writer_hostgroup, reader_hostgroup, offline_hostgroup,
   active, max_writers, writer_is_also_reader, max_transactions_behind, comment)
VALUES (10, 40, 20, 50, 1, 1, 0, 100, 'innodb cluster shop');

INSERT INTO mysql_servers (hostgroup_id, hostname, port) VALUES
  (10, 'db1.internal', 3306),
  (20, 'db2.internal', 3306),
  (20, 'db3.internal', 3306);

INSERT INTO mysql_users (username, password, default_hostgroup, transaction_persistent)
VALUES ('app', '***', 10, 1);

INSERT INTO mysql_query_rules (rule_id, active, match_digest, destination_hostgroup, apply) VALUES
  (1, 1, '^SELECT.*FOR UPDATE', 10, 1),
  (2, 1, '^SELECT', 20, 1);

LOAD MYSQL SERVERS TO RUNTIME;
LOAD MYSQL USERS TO RUNTIME;
LOAD MYSQL QUERY RULES TO RUNTIME;
SAVE MYSQL SERVERS TO DISK;
SAVE MYSQL USERS TO DISK;
SAVE MYSQL QUERY RULES TO DISK;
```

Every variable below takes the `mysql-monitor_` prefix; the default column reads `built-in / packaged proxysql.cnf`.

| Variable (`mysql-monitor_` prefix) | Built-in / packaged | Meaning |
|---|---|---|
| `read_only_interval` | 1000ms / 1500ms | `read_only` check interval |
| `read_only_timeout` | 800ms / 500ms | Per-check timeout |
| `ping_interval` | 8000ms / 10000ms | Ping interval |
| `ping_timeout` | 1000ms / 500ms | Ping timeout |
| `ping_max_failures` | 3 / 3 | Consecutive misses before node removal and connection kill |
| `groupreplication_healthcheck_interval` | 5000ms / 5000ms | GR health check interval |
| `groupreplication_max_transactions_behind_count` | 3 / 3 | Consecutive `max_transactions_behind` breaches before SHUNNED |

One common misconception is that "ProxySQL polls every 1500 ms by default". The binary default is 1000 ms; 1500 ms is what the packaged configuration file writes on first start (that file also sets ping to 10000 ms and read_only timeout to 500 ms). Check which is active with `SELECT * FROM runtime_global_variables WHERE variable_name LIKE 'mysql-monitor_read_only%';` and write it down.

The latency that matters when ProxySQL sits in front of Group Replication is the **read_only check interval**. The newly promoted PRIMARY has `read_only=0`; the old one has `super_read_only=1`. ProxySQL learns about the promotion on the next read_only poll and only then moves the node into the writer hostgroup. During that window (1000–1500 ms plus the timeout) writes that still reach the old writer fail with **`ERROR 1290`** (super-read-only). If the application retries 1290 with a short backoff, it absorbs most of the window. `transaction_persistent=1` keeps SELECTs inside a transaction on the writer, and 3.0.13 fixed a bug (#6618) where a SELECT after a failed INSERT did not stay on the writer, so upgrade if you rely on it.

### 4.3 Orchestrator 4.32.1 — automated failover for asynchronous topologies

Without InnoDB Cluster (one source plus N replicas), Orchestrator does the same job. It discovers and stores the topology, elects a leader over Raft (three nodes recommended), and runs automated recovery. Since ProxySQL took over maintenance in April 2026 it ships hooks that update ProxySQL hostgroups directly (pre-failover drains the old master to `OFFLINE_SOFT` in ProxySQL; post-failover rewrites writer and reader hostgroups).

| Aspect | Orchestrator + ProxySQL | InnoDB Cluster + Router |
|---|---|---|
| Replication | Asynchronous (or semi-sync) source-replica | Group Replication consensus |
| Data loss | Possible with async; mitigated with semi-sync | Effectively none with majority certification (a minority partition refuses writes) |
| Failover decision | Orchestrator (Raft leader) | Group members themselves |
| Split-brain defense | `super_read_only`, fencing hooks, errant GTID checks | No majority means `ERROR 3100`; `OFFLINE_MODE` |
| Traffic routing | ProxySQL (separate install) | MySQL Router (official, cluster metadata cache) |
| Operational load | Two components plus Raft | One component (GR built in) plus Router |
| Best for | Existing async topology, read scale, using one tool for PostgreSQL too | New services, strong consistency and automatic failover first |

Orchestrator's `PreFailoverProcesses` hook is where you fence the old master before promotion. Without `SET GLOBAL super_read_only=ON` or a ProxySQL `OFFLINE_SOFT` flip there, a live old master and a newly promoted master allow double writes. Version 4.32.1 fixes a cascading replication bug where the intermediate server's `Master_UUID` was not included in ancestry, flagging healthy transactions as errant GTIDs. It also fixes a Raft restart crash where instance caches were not initialized before restoring state, so upgrading below 4.32.x is recommended.

### 4.4 Router vs ProxySQL — how to choose

| Criterion | MySQL Router 26.10 | ProxySQL 3.0.13 |
|---|---|---|
| Setup | One `--bootstrap` against the cluster metadata | Insert rows into admin tables for servers, hostgroups, query rules |
| Cluster awareness | Reads InnoDB Cluster metadata directly | Polls GR (`read_only`, member state, lag) and reassigns hostgroups |
| Read/write split | 6447 read-only, 6450 automatic split | Query rules (`^SELECT`) |
| Failover reaction | Metadata ttl 0.5 s plus `connect_timeout` | read_only poll interval (1–1.5 s) |
| Query cache, multiplexing, firewall | None | Query cache, connection multiplexing, query firewall, mirroring |
| Protocols | Classic, X Protocol | MySQL, PostgreSQL (3.x) |
| Observability | Logs and Router REST API (8443) | Admin stats tables, Prometheus over HTTPS (3.0.13) |
| Typical failure mode | Waiting on `connect_timeout` during metadata refresh | `ERROR 1290` during promotion propagation |
| License | GPL (Oracle official) | GPLv3 and open source |

In short: **with InnoDB Cluster, Router is the default.** It follows cluster metadata with no extra install and includes 6450 read/write splitting and `wait_for_my_writes`. Choose ProxySQL for asynchronous topologies, or when you need its query cache, routing rules, or multiplexing. You do not need both; stacking two caches and two poll loops just adds two more layers of failover delay. Orchestrator is not a Router/ProxySQL competitor — it is the failover controller that decides who gets promoted in an asynchronous topology.

### 4.5 Easy mistakes in routing design

1. **Using 6446 and 6447 as separate pools while expecting read-after-write.** Reads from 6447 may be stale, and mixing reads and writes inside one transaction breaks.
2. **Treating 6450's `wait_for_my_writes` as a silver bullet.** It waits only for the session's own last write and does not prevent lost updates. Send update-sensitive paths to 6446.
3. **Misreading `writer_is_also_reader` in ProxySQL.** With the default 0 the PRIMARY is not in the reader hostgroup, so read capacity drops more than expected during a single node failure. Consider `1` (writer also reader) or `2` (only backup writers as readers).
4. **Not retrying errors during failover.** Router failover produces `ERROR 2013` (lost connection), `ERROR 2003` (connection refused), and `ERROR 1290` behind ProxySQL. Without short-backoff retries for those three in the pool or wrapper, HA still becomes user-visible errors.

## 5. Failover latency, split-brain, and troubleshooting

### 5.1 The anatomy of 30 seconds — a measured timeline

A public measurement dated December 1, 2026 (MySQL 8.4.13, Router 8.4.10, three-node InnoDB Cluster) puts numbers on "defaults are slow". The PRIMARY (db1) was frozen while a client wrote an order every 0.2 seconds.

| Time | Event | Note |
|---|---|---|
| 0 s | PRIMARY frozen | TCP is still accepted; only the MySQL greeting never comes |
| 5 s | Other members raise suspicion | Initial detection period |
| 15.7 s | Router stops sending new connections to db1 | Router re-reads metadata starting with db1 and waits `connect_timeout` 5 s. Port 6446 closes; clients get `ERROR 2003` |
| 21.6 s | Expulsion completes, db2 elected PRIMARY | `member_expel_timeout=5` should be 5 s after detection; the extra wait looks like an undocumented re-check cycle |
| 30.8 s | Router reopens 6446, first write succeeds | Router takes another 8–9 s to follow the new PRIMARY |

With defaults, writes stopped for 24 to 31 seconds (30.8 s and 30.4 s with db1 frozen; 24.2 s with db2 frozen because Router gets an answer from db1 first). Nine failed writes arrived after the group had already elected a new PRIMARY, simply because Router had 6446 closed.

Two settings narrow it. In the experiment `cluster.setOption('expelTimeout', 0)` moved election to 6.3 seconds (`1` behaved like `5` at 21.4 s), and `connect_timeout=1` in Router's `[DEFAULT]` section moved Router's cut-off from 15.7 to 7.6 seconds. With both, and db2 as the victim, writes resumed after **7.5 seconds** and port 6446 never closed.

```mermaid
flowchart TB
  T0["0s<br/>PRIMARY frozen<br/>TCP still accepts"] --> T1["5s<br/>members raise suspicion"]
  T1 --> T2["15.7s<br/>Router metadata fails<br/>6446 closes, cuts clients"]
  T2 --> T3["21.6s<br/>member expelled<br/>new PRIMARY elected"]
  T3 --> T4["30.8s<br/>Router 6446 reopens<br/>first write succeeds"]
  T1 -.-> T5["expelTimeout 0<br/>election at 6.3s"]
  T5 -.-> T6["with connect_timeout 1<br/>writes resume around 7.5s"]
```

| Setting | Default | Tuned | Segment reduced | Price |
|---|---|---|---|---|
| `expelTimeout` | 5 s | 0 s | Suspicion to election: ~21 s → 6.3 s | A 6 s network blip expels a member. 0 was the default before 8.0.21 |
| Router `connect_timeout` | 5 s | 1 s | Waiting on the dead PRIMARY: 15.7 → 7.6 s | Generous in one data center, too tight across regions |
| `autorejoin_tries` | 3 | 0–1 | Not recovery time; cuts 5 min × 3 waits after a false expulsion | Gives up automatic rejoin |
| Router `ttl` / notifications | 0.5 s / off | 60 s / on | Metadata polling load | Alert propagation depends on the X Protocol port |

In the table `expelTimeout` is the AdminAPI option for `group_replication_member_expel_timeout`, and `autorejoin_tries` is short for `group_replication_autorejoin_tries`.

Keep in mind these numbers come from one test rig (same network, Linux, 8.4.13). In particular, `expelTimeout=1` and `5` both landing at ~21 s means trimming the expel timeout a little buys nothing; if you want faster, choose 0 deliberately, and if you want tolerance for blips choose a larger value (10–30 s) deliberately. With unstable networks avoid 0; if the RTO target is "hand over within 30 seconds", combine `expelTimeout=0` with the Router `connect_timeout` tune and accept the clone/rejoin cost of false expulsions.

### 5.2 Router-side tuning

Router has three knobs worth touching.

- `[DEFAULT] connect_timeout`: bootstrap writes 5. On one network lower it to 1–2 seconds to cut waiting on a dead node.
- `[metadata_cache] ttl`: default 0.5 s. With `--conf-use-gr-notifications` (`use_gr_notifications=1`) members push changes over the X Protocol port and ttl can rise to 60 seconds. If notifications do not arrive (for example the X Protocol port is blocked), Router uses stale information for the whole ttl.
- `[routing:*] routing_strategy`: the read route uses `round-robin-with-fallback`, so when all SECONDARYs are down reads fall back to the PRIMARY. Size read capacity assuming that fallback.

On the application side, if the pool's (HikariCP etc.) `connectionTimeout` is shorter than Router's failover, pool acquisition fails first. Set pool acquisition timeout longer than expected failover (for example 30 seconds or more), or wrap `2013`, `2003`, and `1290` in short-backoff retries. Apply the layered budget from [Timeouts and Connection Pools](/en/posts/timeout-and-connection-pool-design/).

### 5.3 Split-brain defense — ERROR 3100 and 1290

Split-brain means a partition where both sides believe they are PRIMARY. Group Replication prevents it with a majority quorum: a node isolated from the majority in a three-node group cannot certify any transaction.

```mermaid
flowchart TB
  W["write reaches old PRIMARY<br/>read_only OFF"] --> Q{"reaches a majority?"}
  Q -->|"yes"| OK["certified<br/>commit succeeds"]
  Q -->|"no"| E3100["before_commit observer fails<br/>ERROR 3100, rolled back"]
  E3100 --> EXIT["on expulsion OFFLINE_MODE<br/>connections closed<br/>super_read_only ON"]
  EXIT --> E1290["later writes get ERROR 1290<br/>or OFFLINE_MODE refusal"]
  E1290 --> RETRY["client retries<br/>Router routes to PRIMARY"]
  RETRY --> NEW["new PRIMARY<br/>default consistency kept<br/>resumes after backlog"]
```

- **`ERROR 3100 (HY000): Error on observer while running replication hook 'before_commit'.`** A member that lost the majority failed at the pre-commit observer. With the 8.4 default `exit_state_action=OFFLINE_MODE`, `offline_mode=ON` and `super_read_only=ON` are both set; ordinary client connections are closed on their next request, new ones are refused, and only `CONNECTION_ADMIN` accounts get in.
- **`ERROR 1290 (HY000): The MySQL server is running with the --super-read-only option so it cannot execute this statement`** A write landed on a SECONDARY or an expelled member through a connection that was routed before failover. This is the expected defense during Router's ttl 0.5 s or ProxySQL's 1–1.5 s poll.
- **`group_replication_unreachable_majority_timeout`** The default 0 means a minority partition waits forever, keeping state and refusing writes. An operator can force a quorum with `cluster.forceQuorumUsingPartitionOf(...)`, which is dangerous because it evicts the other partition. The safer pattern is to set `group_replication_unreachable_majority_timeout` (for example 30 seconds) and `exit_state_action=ABORT_SERVER` on the majority nodes beforehand so the losing side steps down on its own.
- **`super_read_only=ON` at startup** Recommended in the documentation: Group Replication clears it on a PRIMARY only after the member starts properly. It prevents a node configured with `group_replication_start_on_boot=ON` from accepting writes when joining the group fails.
- **Errant GTIDs** If a recovered old PRIMARY holds transactions the group never saw, rejoin is rejected or clone overwrites it. Compare `SELECT @@GLOBAL.gtid_executed` against the group before rejoining.

### 5.4 Symptom-based troubleshooting

| Symptom | Usual cause | Check | Action |
|---|---|---|---|
| Writes fail with `ERROR 3100` | Lost majority, `before_commit` observer | ONLINE count in `replication_group_members` | Restore quorum and rejoin. An oversized transaction (150 MB) can surface the same error |
| Writes fail with `ERROR 1290` | Routed to SECONDARY, old PRIMARY is read-only | `@@read_only`, `@@super_read_only`, Router or ProxySQL logs | Check Router ttl and ProxySQL polling; retry 1290 in the client |
| Router 6446 refuses connections (`2003`) | Router refreshing metadata, listener closed | Router log `metadata_cache`, `routing` | Lower `connect_timeout`, use 26.10 or later (quarantine fix) |
| In-flight query `2013` | Router cut connections during failover | Router log `got request to disconnect` | Recreate pooled connections, retry 2013 |
| Repeated `UNREACHABLE` | Network blips, false expulsion from `expelTimeout=0` | `replication_group_members`, network latency | Raise `expelTimeout`, check `message_cache_size` |
| Member `ERROR` or `OFFLINE` | Expelled, auto-rejoin failed, applier error | `SHOW REPLICA STATUS FOR CHANNEL 'group_replication_applier'` | `cluster.rejoinInstance()`. Applier errors usually need clone |
| Replication lag and write latency rise together | Flow control throttling | `Gr_flow_control_throttle_count`, `replication_group_member_stats` | Check the slow member's disk and CPU; split large transactions |
| `ERROR 1236` required GTID | Needed binary logs purged | `Last_Error` in `SHOW REPLICA STATUS` | Re-provision with clone, revisit `binlog_expire_logs_seconds` |
| Clone fails | Donor allowlist missing, disk full | `ERROR_NO`, `ERROR_MESSAGE` in `clone_status` | Set `clone_valid_donor_list`, free disk on the recipient |
| `caching_sha2_password` auth failure via Router | `COM_CHANGE_USER` bug before 26.10 | Router log, client error 1045 | Router 26.10.0 or later, consistent TLS |

### 5.5 Failover runbook

```javascript
// 1) check state (MySQL Shell)
var cluster = dba.getCluster();
cluster.status({ extended: 2 });

// 2) planned switchover
cluster.setPrimaryInstance('db2:3306');

// 3) rejoin an expelled member - clone when the gap is large
cluster.rejoinInstance('db1:3306');

// 4) check whether a node can join the group again
cluster.checkInstanceState('db1:3306');
```

After a failover, verify in order that the new PRIMARY keeps `group_replication_consistency` at `BEFORE_ON_PRIMARY_FAILOVER`, the old PRIMARY is in `OFFLINE_MODE`, Router's 6446 is open again, and application pools have created new connections. A planned switchover (`setPrimaryInstance`) can still produce a brief write refusal because of consistency and Router ttl, so run it in the deployment window.

## 6. InnoDB tuning, monitoring, and a 12-point operations checklist

### 6.1 Memory

The buffer pool is most of InnoDB's memory budget. On a dedicated host (MySQL only) set `innodb_buffer_pool_size` to **60–70% of physical RAM**, leaving the rest for OS page cache, connection buffers, metadata, and clone or backup headroom. In containers and Kubernetes be conservative at 50–60% of the cgroup limit, and put buffer pool changes (dynamic via chunks, or a restart) into the rollout plan.

| Variable | MySQL 8.4 default | Recommendation or reading |
|---|---|---|
| `innodb_buffer_pool_size` | 128 MiB | 60–70% of RAM on a dedicated host |
| `temptable_max_ram` | 3% of total memory, within 1–4 GiB | Changed in 8.4 from a fixed 1 GiB to a ratio. Below 1 GiB the minimum applies. Falling through to disk temp tables (`temptable_max_mmap` default 0) spikes IO |
| `innodb_log_buffer_size` | 64 MiB | Raise for large transactions and LOBs |
| `innodb_io_capacity` | 10000 | Raised in 8.4 for SSD and NVMe. Lower it on HDD |
| `innodb_adaptive_hash_index` | OFF | Default OFF in 8.4. Enable only for stable patterns with little contention |
| `innodb_flush_method` | Linux `O_DIRECT` if supported, else `fsync` | Became the default in 8.4; falls back to fsync automatically |
| `innodb_use_fdatasync` | ON | Uses fdatasync instead of fsync where available |

Keep the 8.4 defaults. With `innodb_flush_method=O_DIRECT` by default, double caching between the filesystem and the buffer pool shrinks, and the ratio-based `temptable_max_ram` gives in-memory temporary tables more room. Carrying `innodb_io_capacity=200` from an 8.0 my.cnf just makes NVMe needlessly slow.

### 6.2 IO and durability

`innodb_flush_log_at_trx_commit=1` and `sync_binlog=1` move together with semi-sync and Group Replication guarantees. Lowering them to 2 and 0 removes an fsync per commit and raises throughput, at the cost of up to a second of lost commits on power loss. If the goal is "no data loss on failover", keep them and solve fsync bottlenecks with NVMe, battery-backed cache, and `innodb_redo_log_capacity`. Whenever you do relax durability, document it together with the application's reprocessing (idempotency keys) and the resulting RPO.

### 6.3 Monitoring — what to look at and how

```sql
-- 1) member state (three ONLINE members is healthy)
SELECT CHANNEL_NAME, MEMBER_HOST, MEMBER_PORT, MEMBER_STATE, MEMBER_ROLE, MEMBER_VERSION
FROM performance_schema.replication_group_members;

-- 2) group transaction statistics
SELECT MEMBER_HOST, COUNT_TRANSACTIONS_IN_QUEUE, COUNT_TRANSACTIONS_CHECKED,
       COUNT_CONFLICTS_DETECTED, COUNT_TRANSACTIONS_REMOTE_IN_APPLIER_QUEUE,
       COUNT_TRANSACTIONS_REMOTE_APPLIED
FROM performance_schema.replication_group_member_stats;

-- 3) channels and lag
SHOW REPLICA STATUS\G
SELECT CHANNEL_NAME, WORKER_ID, STATE, LAST_ERROR_MESSAGE
FROM performance_schema.replication_applier_status_by_worker
WHERE CHANNEL_NAME LIKE 'group_replication%';

-- 4) semi-sync fallback (async topology)
SHOW STATUS LIKE 'Rpl_semi_sync_source_status';
SHOW STATUS LIKE 'Rpl_semi_sync_source_no_tx';
SHOW STATUS LIKE 'Rpl_semi_sync_source_yes_tx';

-- 5) 9.7 Applier Metrics (after installing the component)
SELECT CHANNEL_NAME, TRANSACTIONS_PENDING_COUNT, TRANSACTIONS_COMMITTED_COUNT,
       WAITS_FOR_AVAILABLE_WORKER_COUNT, WAITS_COMMIT_SCHEDULE_DEPENDENCY_COUNT
FROM performance_schema.replication_applier_metrics;

-- 6) clone progress and result
SELECT STATE, ERROR_NO, BINLOG_FILE, BINLOG_POSITION, GTID_EXECUTED
FROM performance_schema.clone_status;
```

| Metric | Example threshold | Meaning and action |
|---|---|---|
| `replication_group_members.MEMBER_STATE` | Any member not `ONLINE` | `UNREACHABLE` is transient, `ERROR` needs a human |
| `COUNT_CONFLICTS_DETECTED` | keeps increasing | Multi-primary conflicts; check for stray writes even in single-primary |
| `COUNT_TRANSACTIONS_REMOTE_IN_APPLIER_QUEUE` | thousands and sustained | Secondary apply lag: consider excluding it from reads |
| `Gr_flow_control_throttle_count` | rising | Investigate the slow member |
| `Rpl_semi_sync_source_status` | drops to 0 | Semi-sync downgraded: loss is possible |
| `Seconds_Behind_Source` | above 5 seconds (per SLA) | Replica lag alert |
| Router 6446 port health | connection refused | Failover in progress or Router unhealthy |

Design alerts around **broken guarantees**, not just dead nodes. For example, alert when semi-sync is enabled and `Rpl_semi_sync_source_status=0`, or when a three-node cluster has only two `ONLINE` members for more than a minute. A one-minute `UNREACHABLE` during failover is noise, so judge by duration.

### 6.4 What to watch after moving to 9.7

After 9.7, `Gr_flow_control_*` and `replication_applier_metrics` become visible for the first time. Collect a 1–2 week baseline right after the upgrade, and confirm that turning on the 9.7 CE components (Flow Control Statistics, Applier Metrics, Primary Election) does not add latency or throttling. Standalone GR setups on `group_replication_communication_stack=XCOM` saw it deprecated in 9.7.2, so plan the `MYSQL` move. `replica_allow_higher_version_source=OFF` is useful to prevent upgrade accidents, but turn it on only after you have fixed the upgrade order (replicas first, source last).

### 6.5 The 12-point operations checklist

1. **Versions pinned**: servers 8.4.13.1 or 9.7.4.1, Router 26.10.0+, Shell 26.10.0.1, ProxySQL 3.0.13 — closing both CVE-2026-114952 (server) and CVE-2026-115557 (Shell) from the November 2026 CSPU.
2. **Authentication cleaned up**: zero accounts on `mysql_native_password`; replication, Router, and monitor accounts all on `caching_sha2_password` with TLS.
3. **GTID**: every node `gtid_mode=ON`, `enforce_gtid_consistency=ON`, `SOURCE_AUTO_POSITION=1`, `Ongoing_anonymous_transaction_count=0`.
4. **Binary log retention**: `binlog_expire_logs_seconds` and disk cover clone and rejoin time; auto purge is not disabled.
5. **Semi-sync (async topology)**: `rpl_semi_sync_source_enabled=ON`, the 10-second timeout downgrade is monitored, and semi-sync is not enabled on a GR cluster.
6. **Parallel replication**: `replica_parallel_workers` (default 4) and `replica_preserve_commit_order=ON`; nobody set workers to 0.
7. **GR defaults reviewed**: `consistency=BEFORE_ON_PRIMARY_FAILOVER`, `exit_state_action=OFFLINE_MODE`, and `member_expel_timeout` chosen on purpose (5 default vs 0).
8. **Split-brain defense**: `super_read_only=ON` at startup, `unreachable_majority_timeout` behavior and the forced-quorum procedure documented.
9. **Router settings**: `connect_timeout`, `ttl` (or `use_gr_notifications`), whether 6450 is used, and version 26.10 or later.
10. **Client retries**: short-backoff retries for `2013`, `2003`, and `1290` (ProxySQL) with a pool timeout budget.
11. **Clone and recovery drill**: clone and `cluster.rejoinInstance()` actually rehearsed; `clone_valid_donor_list` and recipient disk headroom checked.
12. **Observability and alerts**: dashboards and alerts for `replication_group_members`, `replication_group_member_stats`, `Gr_flow_control_*` (9.7), and `Rpl_semi_sync_source_status` (async).

### 6.6 Closing

MySQL high availability is not "standing up a replica"; it is designing the time in which decisions happen. Remove replication coordinates with GTID, decide what you refuse to lose with semi-sync or Group Replication consensus, calculate how long traffic takes to follow through Router or ProxySQL, and trust the defaults that refuse writes during split-brain while documenting the exceptions such as forced quorum. Those four choices separate 30 seconds from 7.5 seconds. As of late 2026, 9.7 LTS has brought HA observability into Community Edition, so start new clusters on 9.7.4.1.

Use the 12 items in section 6.5 on every failover drill, and read them alongside the related posts on locks, isolation levels, schema changes, timeouts, and shutdown order to cover the whole HA design in one pass.
