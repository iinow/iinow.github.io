---
layout: post
title: "PostgreSQL High Availability in Practice — Patroni 5.0, etcd, Sync Replication, and Split-Brain Prevention"
summary: "Patroni 5.0.0 and etcd 3.7.5 on PostgreSQL streaming replication: sync and quorum modes, pg_rewind, watchdog, failsafe_mode, HAProxy, and a 5.0 checklist."
image: /img/og/postgresql-ha-patroni-replication-failover-design-en.png
image_alt: "PostgreSQL High Availability in Practice — Patroni 5.0, etcd, Sync Replication, and Split-Brain Prevention"
category: Dev
lang: en
ref: postgresql-ha-patroni-replication-failover-design
permalink: /en/posts/postgresql-ha-patroni-replication-failover-design/
---

<dl class="facts">
  <div><dt>Patroni</dt><dd>5.0.0</dd></div>
  <div><dt>etcd</dt><dd>3.7.5</dd></div>
  <div><dt>Default TTL</dt><dd>30<small>s</small></dd></div>
  <div><dt>Watchdog</dt><dd class="long">softdog</dd></div>
</dl>

Running two PostgreSQL servers feels like high availability, but streaming replication only copies data. It does not decide whether the standby is alive, which node should take writes, who promotes when the primary dies, how the rest follow the promoted node, or how to reconcile a diverged timeline when the old primary comes back. Those decisions belong to an automated failover layer built on a **consensus-backed leader lock** — and the work is not complete until client traffic is routed to the right node and writes stop in the worst case.

The baselines in this article are **Patroni 5.0.0** (2026-12-16), maintenance lines **4.1.6 / 4.0.12** (2026-12-14), **etcd v3.7.5 / v3.6.18 / v3.5.37** (2026-12-15), and **PostgreSQL 19** (2026-11-19) / 18 / 17. Patroni 5.0.0 changes operational behavior in several places — the `*` fallback removal in `synchronous_mode_strict`, logical slot cleanup on PG 17+, the `promoted` role, site-aware clusters (`site`), and `manage_synchronized_standby_slots` — so a 4.x example can behave differently without a warning. The etcd 3.7.5, 3.6.18, and 3.5.37 releases on the same day fix an RBAC scope bypass and missing rafthttp timeouts, which is reason enough to upgrade even a Patroni-only etcd.

The article runs in six parts: chapter 1 on why replication alone is not enough and the full architecture; chapter 2 on streaming, synchronous, and quorum replication; chapter 3 on Patroni + etcd leader election and `pg_rewind` rejoin; chapter 4 on split-brain prevention with watchdog and `failsafe_mode`; chapter 5 on the REST API, HAProxy, PgBouncer, and Kubernetes probes; and chapter 6 on the 5.0 / etcd 3.7 upgrade and an incident checklist. Backup and PITR live in [PostgreSQL backup, PITR, and disaster recovery](/en/posts/postgresql-backup-pitr-dr-design/), read/write splitting and replication lag in [DB read/write split with PgBouncer](/en/posts/database-read-write-split-pgbouncer-design/), logical slots and CDC in [CDC, Debezium, and PostgreSQL logical replication](/en/posts/cdc-debezium-postgresql-production-design/), isolation during failover in [transaction isolation and MVCC](/en/posts/transaction-isolation-mvcc-design/), and pools and timeouts in [timeouts and connection pool design](/en/posts/timeout-and-connection-pool-design/).

1. Why plain PostgreSQL replication is not enough — four layers of the HA stack, failure modes, baseline versions
2. Streaming replication and sync, async, and quorum modes — `synchronous_commit`, `FIRST` vs `ANY`, Patroni `synchronous_mode`, the 5.0 sentinel
3. Patroni + etcd consensus, leader election, and failover — timing defaults, DCS keys, timeline divergence and `pg_rewind`
4. Split-brain prevention — watchdog time budget, fencing, `failsafe_mode`, 5.0 site-aware mode
5. Traffic routing and operations — REST API endpoints, HAProxy, PgBouncer, Kubernetes probes
6. Patroni 5.0 and etcd 3.7 upgrade checklist, plus a 12-item incident checklist

## 1. Why plain PostgreSQL replication is not enough

### 1.1 Replication is the data plane; availability is the decision plane

PostgreSQL physical streaming replication is an excellent data plane. The primary ships WAL; standbys receive and replay it. But replication itself has no ledger that says "this is the primary right now." Which of two live nodes should accept writes, whether to wait ten seconds when the primary stops answering, whether the promoted node truly has every commit — none of that is decided inside replication.

Patroni is the automation for those decisions. It runs as an agent beside each PostgreSQL node, renews a leader lock in **etcd** (or ZooKeeper, Consul, the Kubernetes API), promotes the most advanced candidate when the leader disappears, and rewinds an old leader back to the common point with `pg_rewind` so it can rejoin as a standby. Because **leader election, promotion, and rejoin** all happen on a lease in the consensus store, at most one node holds the leader lock at any moment.

```mermaid
flowchart TB
  APP["Application<br/>PgJDBC multi-host"] --> POOL["PgBouncer<br/>transaction pooling"]
  POOL --> HA["HAProxy<br/>primary / replica split"]
  HA -->|"writes · GET /primary"| P1["PostgreSQL primary<br/>node A"]
  HA -->|"reads · GET /replica?lag=1MB"| P2["PostgreSQL replica<br/>node B"]
  HA -->|"reads"| P3["PostgreSQL replica<br/>node C"]
  P1 -->|"WAL streaming"| P2
  P1 -->|"WAL streaming"| P3
  subgraph DCS["Consensus layer · etcd 3.7.5"]
    E1["etcd-1"]
    E2["etcd-2"]
    E3["etcd-3"]
  end
  PA1["Patroni 5.0.0<br/>node A"] -->|"lease renew · CAS"| DCS
  PA2["Patroni 5.0.0<br/>node B"] --> DCS
  PA3["Patroni 5.0.0<br/>node C"] --> DCS
  PA1 -.->|"local control"| P1
  PA2 -.-> P2
  PA3 -.-> P3
  WD["Linux softdog<br/>/dev/watchdog"] -.->|"hard reset before TTL"| P1
```

### 1.2 The four layers of an HA stack

| Layer | Job | Typical component | What breaks without it |
|---|---|---|---|
| Data plane | WAL shipping and replay, replication slots, sync acknowledgement | PostgreSQL 19 streaming replication, `synchronous_standby_names` | A standby can exist without guaranteeing it has the latest data |
| Consensus plane | Leader lock, cluster configuration, sync candidate list | etcd 3.7.5 (or ZooKeeper, Consul, K8s API) | Two nodes both claim leadership (split-brain) |
| Decision plane | Health checks, election, promotion, rejoin, exposing routing state | Patroni 5.0.0 agent + `patronictl` + REST API | Failover stays a manual procedure |
| Data path | Writes to the leader, reads to replicas | HAProxy, PgBouncer 1.26.2, Kubernetes Service | Traffic does not reach the promoted node and the write outage drags on |
| Kernel fencing | Guarantee the old leader stops before the lease expires | Linux watchdog (`softdog`), power fencing | A frozen Patroni or host keeps committing after losing the lock |

That last row is the one that gets skipped. When Patroni runs normally, a failed leader lock renewal demotes PostgreSQL immediately. But if the Patroni process is killed by OOM, the VM is paused by the hypervisor, or PostgreSQL shutdown takes longer than `ttl`, demotion does not happen — and meanwhile another node takes the lock and accepts writes. The watchdog is the layer for "the software did not stop it in time."

### 1.3 What protects against each failure mode

| Failure mode | Detection | Protection | Residual risk |
|---|---|---|---|
| Primary process crash | Patroni HA loop, etcd leader lease expiry | Automatic failover after `ttl` | Lost commits when replication is asynchronous |
| Primary host power loss | Lease expiry | Same as above | Same as above |
| Network partition isolates primary from etcd and standbys | Leader lock renewal failure (beyond `retry_timeout`) | Leader demotes and restarts itself; new leader is elected | With `failsafe_mode`, stays primary only if every member answers REST |
| Host alive but Patroni frozen or stalled | Nobody detects it | Watchdog timeout hard-resets the host | Without a watchdog, split-brain |
| Primary slow enough to answer queries but cannot reach etcd | Lease renewal failure | `failsafe_mode` checks all members over REST, demotes on failure | Cannot tell a DCS outage from a real partition |
| Standby far behind | `pg_stat_replication` lag, Patroni `maximum_lag_on_failover` | Sync mode restricts promotion candidates | In async mode, set the lag limit so a stale candidate is never promoted |
| Newly promoted node fails | New lease expiry | Promote the next candidate | With sync mode and no candidate, writes block |
| etcd loses quorum | Patroni DCS errors | No new leader; existing leader cannot renew | Writes stop unless `failsafe_mode` is enabled |
| Old primary returns | Timeline divergence | `pg_rewind` or full `pg_basebackup` rebuild | Without checksums or `wal_log_hints`, a full rebuild is forced |

### 1.4 Baseline versions

| Component | Version | Date | Why it matters here |
|---|---|---|---|
| Patroni | **5.0.0** | 2026-12-16 | Strict sync sentinel, PG 17+ slot cleanup, `promoted`, `site`, `manage_synchronized_standby_slots` |
| Patroni maintenance | 4.1.6 / 4.0.12 | 2026-12-14 | Full PostgreSQL 19 compatibility, `pg_hosts.conf`, atomic config file writes, `pg_stat_get_recovery()` timeline detection |
| etcd | **v3.7.5** / v3.6.18 / v3.5.37 | 2026-12-15 | RBAC scope bypass fix, rafthttp read/write timeouts, lease keepalive delay reduction, bbolt and Go 1.26.12 |
| PostgreSQL | **19** (18, 17) | 2026-11-19 | Streaming and synchronous replication, `pg_rewind`, data checksums default in `initdb` since PG 18 |
| PgBouncer | 1.26.2 | 2026-12-15 | Transaction pooling limits and security fixes are covered in the [read/write split article](/en/posts/database-read-write-split-pgbouncer-design/) |
| HAProxy | 2.8+ / 3.x | — | `option httpchk` against Patroni REST 8008, `on-marked-down shutdown-sessions` |

## 2. Streaming replication and sync, async, and quorum modes

### 2.1 Minimum requirements for streaming replication

Physical streaming replication needs the primary at `wal_level = replica` (default) or higher with `max_wal_senders` (default 10) open, and the standby connecting to the primary's `replication` pseudo-database with a `standby.signal` file and `primary_conninfo`. The standby can be a hot standby serving read queries. Patroni manages that wiring: it writes the replication line into `postgresql.pg_hba`, creates per-node physical replication slots with `use_slots: true` (default on PG 9.4+), and sets `application_name` in `primary_conninfo` to the node name — the exact name `synchronous_standby_names` refers to.

Replication slots guarantee WAL retention, and that has a cost. If a standby stays disconnected, `pg_wal` grows to match. PostgreSQL 13+'s `max_slot_wal_keep_size` (default `-1`, unlimited) caps how much WAL a slot may retain and invalidates the slot beyond that to keep the primary alive. PostgreSQL 18's `idle_replication_slot_timeout` (seconds, default 0 = disabled) invalidates inactive slots at checkpoint time. Patroni keeps a down node's slot for `member_slots_ttl` (default 30 minutes) before dropping it. WAL growth from logical slots and `idle_replication_slot_timeout` are covered in depth in the [CDC article](/en/posts/cdc-debezium-postgresql-production-design/).

### 2.2 The five `synchronous_commit` levels

With synchronous replication, `synchronous_commit` decides when the primary reports success. The default is `on`.

| Value | Success is returned when | Possible loss | Latency |
|---|---|---|---|
| `remote_apply` | The sync standby has **received, flushed, and replayed** the commit record so it is visible to queries | Only if primary and sync standby are lost together | Highest (includes replay time) |
| `on` (default) | The sync standby has **received and flushed** the commit record to durable storage | If primary and sync standby storage are both corrupted | Medium |
| `remote_write` | The sync standby has **received and written** it to its filesystem | Lost if the standby OS crashes | Lower than `on` |
| `local` | Local flush on the primary only | Lost if no standby received it | Low |
| `off` | Response before asynchronous flush | Up to `3 × wal_writer_delay` lost on crash | Lowest |

The setting can change per transaction. `SET LOCAL synchronous_commit TO OFF` makes one transaction commit asynchronously, and the reverse is possible too: leave the default at `on` and raise only the "write then immediately read" path to `remote_apply`. The need to read a just-written value from a replica is designed with the LSN watermark, `remote_apply`, and primary fallback in the [read/write split article](/en/posts/database-read-write-split-pgbouncer-design/).

### 2.3 `synchronous_standby_names`: `FIRST` vs `ANY`

PostgreSQL 19 documents three forms.

```ini
-- Priority-based: the first two names are the preferred sync standbys (FIRST may be omitted)
synchronous_standby_names = 'FIRST 2 (s1, s2, s3)'
-- Quorum-based: any two of the listed standbys acknowledging is enough
synchronous_standby_names = 'ANY 2 (s1, s2, s3)'
-- Pre-9.6 syntax, equivalent to FIRST 1 (s1, s2)
synchronous_standby_names = 's1, s2'
```

- **`FIRST n`**: the first n names are the synchronous standbys; when one disconnects, the next in priority replaces it immediately. If you rank standbys by AZ ("local AZ, then adjacent AZ, then far AZ"), this is the right shape. The far-AZ standby never participates in sync acknowledgement, so its failure does not change write latency.
- **`ANY n`**: commits succeed when at least n of the listed standbys acknowledge. One slow standby's latency spike is absorbed by the others. The price is that promotion has to verify who actually has the latest commit — the quorum check that Patroni automates with `synchronous_mode: quorum`.
- `*` matches any standby name. It is valid per the PostgreSQL docs, but in Patroni's `synchronous_mode_strict` **the `*` fallback is gone since 5.0.0** (section 2.5).

### 2.4 Patroni's three `synchronous_mode` values and the `/sync` key

With Patroni, the leader Patroni writes `synchronous_standby_names`, not a human. The controls are dynamic settings stored in DCS `/config`: `synchronous_mode`, `synchronous_node_count`, and `synchronous_mode_strict`.

| `synchronous_mode` | PG setting | Sync candidates | When no standby exists | Commit loss |
|---|---|---|---|---|
| `off` (default) | Untouched (async) | None | Writes continue | `maximum_lag_on_failover` plus the last `ttl` seconds |
| `on` | `FIRST n (candidates...)` | `synchronous_node_count` standbys (default 1) | Sync is disabled and writes continue | Any commit acknowledged by a sync standby is verified before promotion |
| `quorum` | `ANY n (candidates...)` | Every sync standby votes; promotion needs `quorum` matching LSNs | Sync is disabled and writes continue | Split votes are resolved by comparing LSNs at promotion |

Patroni keeps the sync state in the `/sync` DCS key. With `synchronous_mode: quorum`, `synchronous_node_count: 2`, and three standbys, `/sync` looks like this.

```json
{
  "leader": "node0",
  "sync_standby": "node1,node2,node3",
  "quorum": 1
}
```

PostgreSQL receives `ANY 2 (node1,node2,node3)`. If node0 dies, two of node1, node2, node3 received the latest commit, but nobody knows which two. To check whether node1 is current, compare its LSN with **at least one** of node2 and node3 (`quorum: 1`). If node1 is not behind either, it can be promoted without user-visible loss.

```mermaid
flowchart TB
  S["Lose zero commits · RPO 0 required"] --> Q{"Patroni synchronous_mode"}
  Q -->|"on"| F["FIRST N priority sync<br/>synchronous_standby_names"]
  Q -->|"quorum"| A["ANY N quorum sync<br/>quorum recorded in /sync"]
  F --> FS{"All standbys down?"}
  A --> FS
  FS -->|"strict false"| ASYNC["Fall back to async<br/>writes continue"]
  FS -->|"strict true"| BLK["Block commits on last /sync nodes<br/>or the placeholder"]
  T["Some loss acceptable"] --> AS2["Async replication<br/>limit candidates with maximum_lag_on_failover"]
```

`synchronous_mode: on` guarantees that any transaction that got a success response is on the promoted node, but when no standby exists it disables sync and the primary keeps taking writes. If the primary then dies, there is no sync standby to promote and the surviving standby waits until the old primary returns. That is the meaning of the mode — "writes stay available, a single-node loss may lose data" — and why it is usable on a two-node cluster.

If every write must land on at least two nodes regardless, add `synchronous_mode_strict: true`. Then what should `synchronous_standby_names` say when there is no eligible standby at all?

### 2.5 The 5.0.0 strict sentinel — `*` is gone

Up to 4.x, strict mode could fall back to `synchronous_standby_names = '*'` when no eligible standby was streaming. `*` means "any standby regardless of name", so an unqualified node (`nosync`, a lagging replica, an external receiver such as `pg_receivewal --synchronous`) could satisfy the sync requirement. 5.0.0 removes that fallback and decides in this order.

1. If `/sync` holds last-known sync nodes, keep those names. For example, if `/sync` is `leader=node1, sync_standby=node2,node3` with `synchronous_node_count: 2` and both standbys disconnect, Patroni keeps `synchronous_standby_names = '2 (node2,node3)'` and narrows it when one reconnects. In quorum mode the form is `ANY N (node2,node3)` where N is the number of `sync_standby` entries minus `quorum`.
2. If `/sync` is empty (strict just enabled, or a freshly bootstrapped cluster with no standbys), Patroni writes the built-in sentinel **`__patroni_strict_sync_replica_placeholder__`**. It matches no real node name, so all commits block.
3. The name is reserved. If `name` in `patroni.yaml` is set to it, Patroni refuses to start.

While strict mode is active, Patroni logs `"No active replication connections from Patroni members and synchronous_mode_strict is requested. Commits will be delayed."` once per activation. If you see it, application writes are stalled on `INSERT`/`UPDATE`, and the cause is a standby disconnect, loss of sync eligibility, or the `synchronous_cross_site` filter.

There is also a PostgreSQL limit worth remembering. If a backend waiting on synchronous acknowledgement is cancelled by a client timeout or backend failure, its transaction changes can become visible to other backends **without having been replicated**. The PostgreSQL and Patroni docs both note that transactions can still be lost under strict mode. If you need true RPO 0, add commit-then-verify (an LSN watermark), or a dedicated device or synchronous wait design.

### 2.6 In practice: three nodes with `ANY` quorum

The most common production shape is three PostgreSQL servers, three Patroni agents, and three (or five) etcd members spread across AZs or data centers. With three nodes, `synchronous_node_count: 2` + `synchronous_mode: quorum` keeps writes alive when one node dies and guarantees through the quorum check that whichever node is promoted has the latest commit.

```yaml
# patroni.yml — node0 of three (bootstrap.dcs applies only on first bootstrap)
scope: pg-prod
namespace: /pg
name: pg-node-0
site: az-a                    # Patroni 5.0.0 site-aware mode, set identically on all nodes

restapi:
  listen: 0.0.0.0:8008
  connect_address: 10.0.1.10:8008
  # authentication: {username: patroni, password: ...}

etcd3:
  hosts: 10.0.3.11:2379,10.0.3.12:2379,10.0.3.13:2379
  ttl: 30

bootstrap:
  initdb:
    - encoding: UTF8
    - data-checksums        # required for pg_rewind
  dcs:
    ttl: 30
    loop_wait: 10
    retry_timeout: 10
    synchronous_mode: quorum
    synchronous_node_count: 2
    synchronous_mode_strict: false   # true blocks writes when no standby exists
    maximum_lag_on_failover: 1048576
    failsafe_mode: true
    manage_synchronized_standby_slots: true   # PG 17+, ties logical slots to sync standbys
    postgresql:
      use_pg_rewind: true
      use_slots: true
      parameters:
        wal_level: replica
        hot_standby: "on"
        max_wal_senders: 10
        max_replication_slots: 10
        hot_standby_feedback: "on"
  pg_hba:
    - host replication replicator 10.0.0.0/16 scram-sha-256
    - host all all 10.0.0.0/16 scram-sha-256

postgresql:
  listen: 0.0.0.0:5432
  connect_address: 10.0.1.10:5432
  data_dir: /var/lib/postgresql/19/data
  authentication:
    replication: {username: replicator, password: ...}
    superuser: {username: postgres, password: ...}
    rewind: {username: rewind_user, password: ...}
  parameters:
    unix_socket_directories: /var/run/postgresql

watchdog:
  mode: required
  device: /dev/watchdog
  safety_margin: 5

tags:
  nofailover: false
  clonefrom: true
  nostream: false
```

`site` is new in 5.0.0 and must not be set while any node runs below 5.0.0 (section 6.1). `manage_synchronized_standby_slots: true` only takes effect on PG 17+ and exists for CDC and logical subscribers that need the same logical slots synced to the synchronous standbys. In quorum mode Patroni puts **all** sync standbys into `synchronized_standby_slots`, and both PostgreSQL and Patroni docs warn that one permanently lagging standby can stall logical slot progress indefinitely. If CDC runs on the same cluster, review it together with slot failover in the [CDC article](/en/posts/cdc-debezium-postgresql-production-design/).

`maximum_lag_on_syncnode` (default `-1`, disabled) is the lag threshold at which a lagging sync standby is swapped for a healthy async one. At or below zero it never swaps; pick a value large enough that high write volume does not trigger constant swaps.

## 3. Patroni + etcd consensus, leader election, and failover

### 3.1 HA loop timing defaults

Everything Patroni does comes out of one HA loop. Here are the defaults, minimums, and the inequality that must hold.

| Parameter | Default | Minimum | Meaning |
|---|---|---|---|
| `loop_wait` | 10 s | 1 s | Sleep between HA loop iterations |
| `ttl` | 30 s | 20 s | Leader lock (etcd lease) lifetime; upper bound on when failover starts |
| `retry_timeout` | 10 s | 3 s | Retry window for DCS and PostgreSQL operations; shorter network glitches do not demote |
| `primary_start_timeout` | 300 s | — | Time primary may recover before failover fires; 0 means immediate |
| `maximum_lag_on_failover` | example 1 MiB | — | Standbys lagging more than this are excluded from automatic promotion |
| `maximum_lag_on_syncnode` | -1 | — | Lag threshold to swap a sync standby; -1 never swaps |
| `primary_race_backoff` | 0 (new in 5.0.0) | — | Postpone the leader race while WAL streaming is still advancing |
| `member_slots_ttl` | 30 min | — | How long a down member's physical slot is kept |
| `synchronous_node_count` | 1 | — | Number of sync standbys; reduced automatically if candidates are short |
| `failsafe_mode` | false | — | Keep leadership during a DCS outage if all members answer REST |

The rule is **`loop_wait + 2 × retry_timeout ≤ ttl`**. With defaults, 10 + 20 = 30 ≤ 30. Break it and either the leader lock expires while retries are still running, or another node races before the promoted node is established. Want faster failover by lowering `ttl`? Lower `loop_wait` and `retry_timeout` with it — and accept more sensitivity to network jitter.

### 3.2 Keys Patroni keeps in DCS

Patroni uses only a handful of keys under `/<namespace>/<scope>/` in etcd.

| Key | Writer | Content |
|---|---|---|
| `/leader` | Leader only | Term, leader name, leader's last WAL position (`last_leader_operation`, etc.). Bound to an etcd lease with TTL `ttl` |
| `/status` | Leader | Cluster state, timeline, leader site (`current_site`, 5.0), and more |
| `/config` | `patronictl edit-config` etc. | Dynamic settings (`ttl`, `synchronous_mode`, `failsafe_mode`, `slots`, ...) |
| `/sync` | Leader | In sync mode: latest leader, `sync_standby`, `quorum` |
| `/history` | Promoted node | Timeline history entries. `max_timelines_history: 0` keeps all |
| `/failsafe` | Leader | Member list for failsafe mode |
| `/members/<name>` | Each node | Node's REST address, role, state; one lease per node |
| `/initialize` | Bootstrapping node | Marks cluster initialization complete |

etcd is the store because it gives these keys linearizable conditional writes. The leader lock is acquired only with a lease and a compare-and-swap (`compare` + `create` transaction). When a lease expires, etcd v3 deletes every key bound to it, so when the primary dies the `/leader` key disappears by itself and the other nodes can take it with CAS. The important property is that the source of truth for "who is leader" is not a node's memory but a quorum of a replicated store.

### 3.3 Automatic failover sequence

```mermaid
sequenceDiagram
  participant P as primary node A
  participant R as replica node B
  participant R2 as replica node C
  participant D as etcd 3 nodes
  participant L as HAProxy
  P->>D: renew leader lease TTL 30s every loop_wait 10s
  R->>D: watch /members /sync /config
  Note over P: process frozen or host down
  D-->>D: lease expires, /leader key deleted
  L->>P: GET /primary returns 503
  L->>R: GET /primary returns 200, switch traffic
  R->>D: try /leader CAS
  R2->>D: try /leader CAS
  D-->>R: node with most advanced WAL wins
  R->>R: pg_ctl promote
  R->>D: record promoted in /status
  R->>R2: POST /wakeup to follow the new leader
  Note over P: old primary returns, timeline diverged
  P->>R: pg_rewind back to the common point
```

Step by step:

1. The leader Patroni renews the `/leader` lease every `loop_wait`. If renewal does not succeed within `retry_timeout`, it demotes PostgreSQL immediately. "Lose the lock, demote first" is the rule that prevents split-brain on the normal path.
2. When the leader dies and its lease expires, `/leader` disappears. Standby Patronis see this on their next loop and join the leader race.
3. Before racing, candidates check their eligibility: `nofailover` / `nostream` tags, `maximum_lag_on_failover`, `pg_isready`, and whether the watchdog can be enabled (mandatory with `mode: required`). In sync mode only the last leader or a sync standby listed in `/sync` may participate.
4. Candidates compare WAL positions through each other's REST API (`GET /patroni`). The most advanced candidate takes `/leader` with CAS and promotes with `pg_ctl promote`.
5. Since 5.0.0, until promotion completes and PostgreSQL is read-write, `/cluster` and `patronictl list` show the node as **`promoted`**, not `leader`. During that window `patronictl --role primary` does not match it. Automation that reads promotion state must handle `promoted`.
6. The new leader sends `POST /wakeup` to members that can stream from it so they follow sooner (5.0.0). With `primary_race_backoff` (5.0.0, default 0), standbys skip the race for the first `loop_wait` seconds after the leader key disappears and keep postponing while WAL streaming advances, up to that many seconds — a way to avoid needless failovers caused by a briefly unresponsive Patroni.
7. When the old primary returns, its data directory sits on a diverged timeline. Patroni tries `pg_rewind` to rejoin it as a standby, and falls back to `pg_basebackup` when rewinding is not possible.

The documented worst-case automatic failover time is `loop_wait + primary_start_timeout + loop_wait`, or just `loop_wait` when `primary_start_timeout` is 0. The 300-second default means "do not fail over just because the primary paused." To get an RTO under a minute, lower it — and weigh the lost commits asynchronous replication may leave on the table.

### 3.4 Timeline divergence and `pg_rewind`

PostgreSQL increments the timeline on every promotion (1 → 2). WAL the old leader generated on timeline 1 and the new leader's timeline 2 diverge, and if the old leader simply tries to follow, it fails with errors such as `requested timeline 2 is not in the WAL archive`. `pg_rewind` compares the timeline histories of the two clusters, finds the point of divergence (the last common checkpoint), and copies **only the blocks changed on the target** since then from the source (the new leader). It is far faster than a fresh `pg_basebackup` and replays far less WAL.

For `pg_rewind` to work:

- The target cluster must have been initialized with **data checksums** or run with `wal_log_hints = on`. Since PostgreSQL 18, `initdb` enables data checksums by default (`--no-data-checksums` disables it), so a new cluster needs no extra setup. But a cluster upgraded from PG 17 or earlier, or created without checksums, needs `wal_log_hints = on` — which requires a restart, and WAL written before that restart has no hint bits.
- `full_page_writes` must be `on` (default).
- The target's `pg_wal` must reach back to the divergence point. If the target ran a long time after diverging and old WAL is gone, restore it from the archive or let pg_rewind search with `-c` / `--restore-target-wal`.
- Patroni needs `postgresql.use_pg_rewind: true`; it scans the target's `pg_wal` to work out which blocks to copy. 5.0.0 adds `postgresql.rewind` for extra `pg_rewind` options and `progress: true` under `postgresql.rewind` / `postgresql.basebackup` to stream command output to the log. 5.0.0 also logs at `DEBUG` why `pg_rewind` cannot be used (for example, no checksums and no `wal_log_hints`).

Enable `use_pg_rewind: true` and satisfy the conditions up front. Without them Patroni rebuilds the old leader with a full `pg_basebackup`; on a multi-terabyte database, rejoin takes a long time and the cluster runs one replica short until it finishes.

### 3.5 etcd 3.7.5 and Patroni's etcd3 integration

Patroni talks to the etcd v3 API through the `etcd3` section. Per the docs, it sends traffic through etcd's gRPC-gateway (proxy), which means TLS client-certificate common-name authentication is not possible.

```yaml
etcd3:
  hosts: 10.0.3.11:2379,10.0.3.12:2379,10.0.3.13:2379
  # ttl: 30            # omit to use the dynamic ttl
  # username: patroni
  # password: ...
  # protocol: https
  # cafile / certfile / keyfile
  # verify: true       # new in 5.0.0: chain verification
  # verify_hostname: true  # new in 5.0.0: hostname verification
```

5.0.0 adds `verify`, `verify_hostname`, and `hostname_checks_common_name` for the etcd and etcd3 backends. Setting `verify: false` disables **both** chain and hostname verification (even if `verify_hostname: true`), so do not use it outside isolated test networks.

etcd 3.7.5 / 3.6.18 / 3.5.37 (2026-12-15) are security releases carrying the same fixes across all three lines. From a Patroni DCS perspective:

- **RBAC scope bypass fix**: a user authorized for only one specific key could send a non-null, zero-length `range_end` (such as `\x00`), which was treated as an open-ended range and exposed every key after it (v3.7.5 PR #23024, v3.6.18 PR #22867, v3.5.37 PR #23026). If Patroni authenticates to etcd with a least-privilege account scoped to `/<namespace>/...`, that boundary was a real security boundary.
- **rafthttp read/write timeouts applied**: peer connections were missing read and write timeouts (PR #23079, #23080, #23081), reducing the chance that one slow peer drags down an etcd member.
- **Shorter lease keepalive delay**: skipping the read-index wait when Raft detects loss of leadership reduces delays in lease keepalive (PR #23099, #23100, #23101) — directly relevant to delayed Patroni leader lease renewal causing needless demotions.
- **Dependencies**: built with Go 1.26.12, bbolt 1.5.1 (1.4.4 on 3.6.18, 1.3.13 on 3.5.37), `golang.org/x/net` 0.64.0, OpenTelemetry 1.47.0, and other CVE fixes.
- **etcd 3.7 breaking changes**: the v2 API (`client/v2`, v2discovery, `apply_v2.go`) is removed. Patroni uses the `etcd3` section, but any older tooling that still reads the same etcd with `etcdctl v2` commands must be cleaned up before moving to 3.7.

etcd's own operating rules have not changed: three or five (odd) members, each in a separate failure domain, a majority alive to accept writes, dedicated disk IOPS for the DCS, and regular snapshots. Once etcd latency starts crossing Patroni's `retry_timeout`, the leader is demoted even though PostgreSQL is healthy — which is why etcd and PostgreSQL workloads should not share a disk. Lock the network between Patroni and etcd down to the minimum, as in [Cilium network policies](/en/posts/kubernetes-networkpolicy-cilium-ebpf-design/), but keep 2379/2380 and Patroni REST 8008 reachable between them.

## 4. Split-brain prevention — watchdog, fencing, and `failsafe_mode`

### 4.1 How split-brain shows up

Split-brain means two PostgreSQL nodes are both primary and both accept writes. The damage is not "writes went to two places for a moment" — the two nodes become separate worlds on different timelines, and whichever you keep, the other side's commits are lost. In practice, network faults are not the usual cause; **stalled processes** are.

- Patroni died from a bug, OOM, or a mistake while PostgreSQL kept running.
- The VM was paused by the hypervisor for tens of seconds (GC pause, live migration, storage stall) and then woke up.
- PostgreSQL shutdown took longer than `ttl` while backends kept committing.
- The network partitioned: the old leader cannot reach etcd, a majority elects a new leader, and the old leader fails to demote itself.

Patroni's baseline defense is "if the leader lock renewal fails, demote within `retry_timeout`." That only works while the software is running. So defenses stack.

### 4.2 Four layers of defense

1. **Lease and demotion**: etcd leader lease (`ttl`) plus Patroni's `retry_timeout` demotion. Covers the normal network partition path.
2. **Watchdog (kernel fencing)**: the leader Patroni arms `/dev/watchdog` before promotion and sends keepalives from the HA loop. If Patroni or the host freezes, the kernel resets the machine before `ttl` expires.
3. **External fencing**: cloud API instance termination, PDU/IPMI power-off, or blocking the SAN or switch port. On virtualization without a usable watchdog, IP-based STONITH can fill in — but the decision of who to fence must come from consensus, so this layer only works together with layer 1.
4. **`failsafe_mode` and site awareness**: when the DCS itself fails, a single node cannot tell a partition from a total DCS outage, so the leader keeps serving only if every member answers REST. Across sites, 5.0's `site` prefers promoting within the former leader's site to limit cross-site damage.

### 4.3 The watchdog time budget

Patroni's watchdog docs spell out the budget for the defaults: `ttl=30`, `loop_wait=10`, `retry_timeout=10`, `safety_margin=5`.

```mermaid
flowchart TB
  T0["t = 0s<br/>last leader lock renewal · watchdog keepalive"] --> T1["t = 10s<br/>next HA loop after loop_wait"]
  T1 --> T2["t = 20s<br/>retry_timeout expires<br/>DCS outage confirmed"]
  T2 --> T3["t = 25s<br/>watchdog timeout<br/>ttl 30 - safety_margin 5"]
  T3 --> T4["t = 30s<br/>leader key expires<br/>new leader can be elected"]
  T2 -.-> T5["primary demotes before that<br/>5s left to close client connections"]
```

- The watchdog fires at `ttl - safety_margin` = 25 s, 5 seconds before `ttl` expires, closing the window in which the old leader could outlive its lease.
- The HA loop has `ttl - safety_margin - loop_wait` = 15 s of budget to finish its work.
- After DCS failures hit `retry_timeout`, there are `ttl - safety_margin - loop_wait - retry_timeout` = 5 s left to terminate client connections.
- Setting `safety_margin` to `-1` makes the watchdog expire at `ttl // 2` = 15 s. Use it when you need to remove the documented window where a process frozen right after confirming the renewal but before sending the keepalive delays the watchdog by up to `safety_margin`. The price: the HA loop budget becomes `ttl - ttl//2 - loop_wait` = 5 s, so raise `ttl` or reduce `loop_wait` and `retry_timeout`.

`watchdog.mode` can be `off`, `automatic` (use it if present, ignore if not), or `required` (refuse to become leader unless it can be enabled). Use `required` in production; `automatic` silently runs unprotected on a host whose device disappeared.

```yaml
watchdog:
  mode: required
  device: /dev/watchdog
  safety_margin: 5
```

The Linux software watchdog is the `softdog` kernel module.

```bash
modprobe softdog
chown postgres /dev/watchdog      # the Patroni user
# For testing, log to the kernel ring buffer instead of rebooting
modprobe softdog soft_noboot=1    # visible in dmesg
```

Patroni arms the watchdog before promoting; if arming fails and `mode: required`, the node refuses to become leader. It disarms the watchdog after demoting (manual failover, etc.), if the leader key is lost before promotion (cancelled promotion, failed `pre_promote` script), and while paused. During demotion, once PostgreSQL shutdown has started and all user backends have exited, it can disarm the watchdog without waiting for the rest of shutdown.

Remember that a watchdog firing reboots the host. The feature earns its keep on stateless nodes where an occasional reboot is acceptable, and you must include reboot time, PostgreSQL startup, and replication rejoin in the availability budget. If storage fencing or instance termination gives the same guarantee more quietly, prefer that.

### 4.4 `failsafe_mode` — stay writable when the DCS is down?

If etcd fails as a whole, even a live leader cannot renew its lock. Patroni's default is to assume a network partition and demote, which leaves a healthy PostgreSQL with writes stopped. `failsafe_mode` (default `false`) is the option for that case.

It works like this:

- A permanent `/failsafe` key lists all members; the current leader maintains it.
- If leader lock renewal fails for a reason **other than a version/value/index mismatch** (for example, DCS unreachable), the leader sends `POST /failsafe` to the REST API of every member in `/failsafe`.
- If **all** members answer, the leader stays primary. If even one does not, it demotes.
- Replicas treat an incoming `POST /failsafe` as proof the leader is alive and cache it for `ttl` seconds.
- Only members listed in `/failsafe` may join the leader race; a new node added while DCS is down cannot be promoted.

Why all members instead of a quorum? The docs explain it precisely: etcd members are spread evenly across AZs, but Patroni nodes have no such rule or enforcement. The losing side of a partition can contain a majority of Patroni nodes (including the leader) while the winning side has a minority. A quorum check would let the leader see its own majority and keep writing, while a new leader stands on the minority side. Checking all members filters that case out.

`failsafe_mode` has trade-offs.

- **Enabled**: during an etcd outage the leader keeps serving if all nodes are reachable. But failover is impossible while DCS is down, and if any member is unreachable (including a node that was terminated), the leader stays demoted until DCS returns. Upgrade every member to the current Patroni before enabling it (documented requirement).
- **Disabled**: DCS failure equals a write outage. The Patroni docs note the chance is close to zero when etcd is dedicated to Patroni with three or more members — but you are accepting that "if the DCS dies, the database stops."

5.0.0 treats etcd3 authentication errors (expired password, certificate issue) as a DCS outage so `failsafe_mode` can take effect, and adds the `patroni_failsafe_mode_enabled` and `patroni_failsafe_member` Prometheus metrics. If failsafe mode is enabled and the metric flips from 0 to 1, the cluster is currently riding out a DCS outage.

### 4.5 Patroni 5.0.0 site-aware mode (`site`)

For clusters spanning sites (AZs, regions) where automatic failover is needed but keeping writes in the original site is preferred, 5.0.0 adds site-aware mode. Set `site` (or `PATRONI_SITE`) on every member; Patroni reflects it in promotion, clone source selection, and synchronous standby selection.

- **Automatic failover**: after the standard health checks (WAL position, `nofailover`, `maximum_lag_on_failover`, watchdog, ...), if the most advanced candidates include one in the **former leader's site**, members in other sites decline to race and failover stays local. Otherwise Patroni logs a cross-site failover and proceeds. Site preference **never overrides WAL position**: a node in another site with more WAL is promoted to minimize data loss. Among equally eligible members after the site filter, `failover_priority` decides.
- **Clone source**: during bootstrap and `patronictl reinit`, Patroni prefers a site-local `clonefrom` member, then the leader if it is in the same site, then the whole cluster.
- **Manual switchover**: `patronictl switchover --site dc2` or the `"site"` field of `POST /switchover` moves the leader to any healthy member of that site. `--candidate` and `--site` are mutually exclusive, and `POST /switchover` ignores `site` when `candidate` is present. `patronictl failover --site` only narrows the interactive prompt; failover still requires an explicit candidate. With sync mode, only sync standbys can be promoted, so the requested site must host one.
- **Cross-site synchronous replication**: dynamic `synchronous_cross_site` chooses among `any` (default), `local_only`, `remote_only`, `prefer_local`, `prefer_remote`, and `balanced`. `local_only` only lets same-site replicas acknowledge commits, so with none it falls back to async — or blocks writes under `synchronous_mode_strict`. `balanced` picks round-robin across sites but does not guarantee in quorum mode that acknowledgements come from different sites.

The docs are explicit about one caution: set `site` on **all members or none**. With only some members tagged, the untagged nodes are never site-local to anyone and drop out of promotion, clone source, and sync selection in hard-to-predict ways; and if the leader has no site, `synchronous_cross_site` is ignored. Also, do not use `site` while any node is below 5.0.0, and changing `site` requires a Patroni restart.

### 4.6 What to check when you suspect split-brain

| Check | Healthy | Split-brain signal |
|---|---|---|
| `patronictl list` | Exactly one `Leader` (or `promoted` mid-promotion) | Two nodes each think they lead, or nobody does |
| `SELECT pg_is_in_recovery()` on each node | Only the leader returns `false` | Two nodes return `false` |
| `etcdctl get --prefix /pg/pg-prod/leader` | One key pointing at one node | No key, yet two nodes accept writes (writing without a lease) |
| `pg_stat_replication` on each node | Senders visible on the leader, WAL stream on standbys | Two nodes on different timeline numbers |
| Watchdog activation log | Leader logs successful activation | `mode: required` yet activation-failure logs |
| `dmesg` | — | softdog reset record |

The first move when split-brain is suspected is to **remove one node from the write path** — pull it from the HAProxy backend or block 5432 — then check etcd for which node holds the leader lock and bring the other side back with `pg_rewind` or a rebuild.

## 5. Traffic routing and operations — Patroni REST API, HAProxy, PgBouncer, Kubernetes probes

### 5.1 Patroni REST API health endpoints

Patroni exposes a REST API on port 8008 (configurable) on each node. It is what HAProxy, Kubernetes, and monitoring ask: "what role can this node safely serve right now?" Per the 5.0.0 docs:

| Endpoint | Returns 200 when | Use |
|---|---|---|
| `/`, `/primary`, `/read-write` | Running as primary with the leader lock | Write-backend health check |
| `/leader` | Holds the leader lock (primary or standby_leader) | Lock ownership check |
| `/standby-leader` | Leader of a standby cluster | DR site |
| `/replica` | State `running`, role replica, `noloadbalance` not set | Default read-backend check |
| `/replica?lag=1MB` | Above, plus lag below the limit | Read-backend lag cap |
| `/read-only` | Replica or primary | Read-only traffic (allowed during promotion) |
| `/sync` (`/synchronous`) | Running as a synchronous standby | Route only to sync standbys |
| `/async` (`/asynchronous`) | Running as an asynchronous standby; supports `?lag=` | Async read backend |
| `/quorum` | Listed as a quorum node in the primary's `synchronous_standby_names` | Quorum sync candidate |
| `/readiness?lag=&mode=apply\|write` | Leader, or PG up, replicating, and within lag | Kubernetes `readinessProbe` |
| `/liveness` | HA loop healthy (last run within `ttl` on primary, `2×ttl` on replica) | Kubernetes `livenessProbe` |
| `/health` | PostgreSQL is running, nothing else | **Do not use for routing or liveness** |
| `/patroni` | Node status JSON (same document as the leader race) | Monitoring and debugging |
| `/metrics` | Prometheus format | `patroni_failover_priority` (5.0), `patroni_failsafe_*`, REST certificate expiry, etc. |

Two mistakes are easy to make here.

- **Do not use `/health` for HAProxy routing.** `/health` only checks that PostgreSQL is running. A standby returns 200, a node mid-recovery after promotion returns 200, a node without the leader lock returns 200. Point a write backend at it and traffic goes to replicas, where every write fails with `cannot execute INSERT in a read-only transaction`. Use `/primary` (writes) and `/replica` (reads).
- **Do not use `/liveness` for routing, and do not use `/readiness` as liveness.** `/liveness` only asks whether the Patroni loop is running; PostgreSQL could be stalled and it still returns 200 (Patroni will be trying to restart it). Conversely, `/readiness` returns 503 when lag is high: making that a liveness probe restarts lagging replicas and makes things worse.

5.0.0 adds a `replication_state=<state>` filter to `/replica`, `/read-only`, `/sync`, `/async`, and `/quorum`. For example, `GET /replica?replication_state=streaming` drops standbys that are in archive recovery (`in archive recovery`) after streaming broke. `/readiness` defaults `lag` to `maximum_lag_on_failover` and `mode` to `apply` (replayed), while `mode=write` returns 200 as soon as WAL is received. If read traffic must satisfy read-your-writes, keep `apply`.

### 5.2 HAProxy — separate primary and replica backends

Patroni's official `haproxy.cfg` uses `option httpchk`, `http-check expect status 200`, `default-server inter 3s fall 3 rise 2 on-marked-down shutdown-sessions`, and `server ... check port 8008`. Here is a production-shaped example with primary/replica separation.

```haproxy
global
    maxconn 1000

defaults
    log global
    mode tcp
    retries 2
    timeout client 30m
    timeout connect 4s
    timeout server 30m
    timeout check 5s

listen stats
    mode http
    bind *:7000
    stats enable
    stats uri /

# Writes: only nodes whose Patroni REST /primary returns 200
listen postgres-primary
    bind *:5000
    option httpchk
    http-check send meth GET uri /primary ver HTTP/1.1 hdr Host localhost
    http-check expect status 200
    default-server inter 3s fall 3 rise 2 on-marked-down shutdown-sessions
    server pg-node-0 10.0.1.10:5432 maxconn 100 check port 8008
    server pg-node-1 10.0.1.11:5432 maxconn 100 check port 8008
    server pg-node-2 10.0.1.12:5432 maxconn 100 check port 8008

# Reads: /replica?lag=1MB, streaming standbys only
listen postgres-read
    bind *:5001
    option httpchk
    http-check send meth GET uri "/replica?lag=1MB&replication_state=streaming" ver HTTP/1.1 hdr Host localhost
    http-check expect status 200
    default-server inter 3s fall 3 rise 2 on-marked-down shutdown-sessions
    server pg-node-0 10.0.1.10:5432 maxconn 100 check port 8008
    server pg-node-1 10.0.1.11:5432 maxconn 100 check port 8008
    server pg-node-2 10.0.1.12:5432 maxconn 100 check port 8008
```

The points that matter:

- Without `on-marked-down shutdown-sessions`, a node that drops out of health checks **still has its existing connections**, and queries keep going to a demoted node. Patroni's official example includes this option for exactly that reason: terminate sessions at demotion so clients reconnect to the new leader.
- The health check uses `check port 8008`, the Patroni REST port, not PostgreSQL. Using `option pgsql-check` on 5432 only tells you PostgreSQL is alive, not whether it is the leader.
- `timeout client`/`server` 30m keeps idle connections alive. If applications hold transactions open for long, extend it; otherwise use `idle_client_timeout` together with server `statement_timeout` and `idle_in_transaction_session_timeout` to keep them short ([timeouts article](/en/posts/timeout-and-connection-pool-design/)).
- `inter 3s fall 3 rise 2` means "remove after about 9 seconds of failures, restore after 6 seconds of success." That must be shorter than `ttl` 30 s and the 10–20 s failover time so the switch to the new leader is not slow.
- To include the primary in the read backend, use `/read-only?lag=...`; on the primary `/read-only` computes zero lag.

### 5.3 Running with PgBouncer

The path can be app → PgBouncer → HAProxy → PostgreSQL or app → HAProxy → per-node PgBouncer → PostgreSQL. What matters is that **health checks do not go through PgBouncer**: HAProxy's `check port 8008` talks straight to the Patroni REST API on the PostgreSQL host, so placing PgBouncer in front does not affect routing decisions. If PgBouncer sits behind HAProxy, separate the write and read pools and respect transaction-pooling limits (SET, session advisory locks, `LISTEN`, PREPARE, and so on). PgBouncer 1.26.2's ten CVEs, `max_prepared_statements`, `RECONNECT`, and prepared-statement pitfalls are covered in the [read/write split article](/en/posts/database-read-write-split-pgbouncer-design/).

On the application side, a PgJDBC multi-host URL with `targetServerType=primary` (writes), `targetServerType=secondary` (reads), or `loadBalanceHosts=true` can work around an HAProxy or DNS failure. But when PgJDBC's own host selection overlaps HAProxy routing, stale connections can linger longer during failover. Make "one entry point: HAProxy; the app only knows HAProxy" the default, and use multi-host only when HAProxy itself is redundant.

### 5.4 Kubernetes probes

Patroni's documented default uses `/readiness` and `/liveness` on port 8008.

```yaml
readinessProbe:
  httpGet:
    scheme: HTTP
    path: /readiness
    port: 8008
  initialDelaySeconds: 3
  periodSeconds: 10
  timeoutSeconds: 5
  successThreshold: 1
  failureThreshold: 3
livenessProbe:
  httpGet:
    scheme: HTTP
    path: /liveness
    port: 8008
  initialDelaySeconds: 3
  periodSeconds: 10
  timeoutSeconds: 5
  successThreshold: 1
  failureThreshold: 3
```

- `/readiness` returns 200 only when the node is leader, or PostgreSQL is up, replicating, and within `maximum_lag_on_failover`. Fresh pods become Ready only after catching up to the leader; combined with a PodDisruptionBudget, a rolling restart will not take the leader down too early, and lagging replicas stay out of read traffic.
- With `initialDelaySeconds: 3`, `periodSeconds: 10`, and `failureThreshold: 3`, `/liveness` starts failing around 30 seconds — matching the point where the leader key expires under `ttl` 30 s — so kubelet restarts a pod whose Patroni is dead.
- A probe restarting PostgreSQL inside a pod is separate from Patroni's promotion and demotion. When liveness restarts the container, Kubernetes is doing the fencing that `/dev/watchdog` would usually do (containers typically cannot use it).
- Probe settings themselves, OOM, CPU throttling, and PDBs are covered in [Kubernetes probes and resource limits](/en/posts/k8s-probes-and-resources-design/). If you use an operator such as CloudNativePG instead of running Patroni directly, Patroni is inside it, and the timing, sync mode, failsafe, and watchdog concepts here apply unchanged. Backup, PITR, and CloudNativePG 1.31.0 changes are in the [PostgreSQL backup article](/en/posts/postgresql-backup-pitr-dr-design/).

### 5.5 What to monitor

| Signal | Where | Why |
|---|---|---|
| Role, State, Lag in MB from `patronictl list` | 1-minute script or exporter | A node stuck in `promoted`, no leader, lag spikes |
| `/primary` and `/replica` status codes | HAProxy stats, Blackbox exporter | Number of routable nodes differs from expectation |
| `patronictl failover` events | Patroni logs, metrics | Frequent failovers (network, etcd latency, watchdog) |
| etcd `etcd_server_leader_changes_seen_total`, `etcd_disk_wal_fsync_duration_seconds`, DB size | etcd `/metrics` | etcd leader changes and disk latency lead to demotions |
| `patroni_failsafe_mode_enabled`, `patroni_failsafe_member` (5.0) | Patroni `/metrics` | Riding out a DCS outage |
| `patroni_restapi_certificate_expiry` (5.0) | Patroni `/metrics` | REST API TLS certificate expiry |
| `pg_stat_replication` `write_lag`, `flush_lag`, `replay_lag` | PostgreSQL | Source of commit latency in sync mode |
| `pg_replication_slots.wal_status`, `safe_wal_size` | PostgreSQL | Slot WAL growth filling the primary disk |
| Watchdog activation/reset logs | `dmesg`, Patroni logs | Whether the watchdog is actually armed |

Connect lag and availability targets to burn-rate alerts from [SLO and alerting design](/en/posts/slo-alerting-burn-rate-alertmanager-design/): record each failover, but alert on "two or more in five minutes" as an error-budget burn. Whether reads stay consistent through failover can be verified by driving traffic during a failover with scenarios like [load testing design](/en/posts/load-testing-k6-gatling-design/).

## 6. Patroni 5.0 and etcd 3.7 upgrade checklist & a 12-item incident checklist

### 6.1 Patroni 4.x → 5.0.0 upgrade order

The release-note warnings are the procedure.

1. **Upgrade every member to 5.0.0 first.** Do not set `site` before that, and for Citus do not replace `citus.database` with `citus.databases` yet. Older members reject a Citus section without `database`, silently disable Citus, and change the DCS keys they use.
2. **For ZooKeeper X.509 ACL principals containing a colon, prefix `x509:`.** Otherwise the text before the first colon is parsed as the scheme and ZooKeeper rejects the ACL, blocking znode creation.
3. **Verify strict sync behavior**: `synchronous_mode_strict` no longer has the `*` fallback. When all standbys disconnect, commits block by design. Configurations relying on a `nosync` standby or `pg_receivewal --synchronous` to satisfy sync no longer work. A node named `__patroni_strict_sync_replica_placeholder__` is refused at startup.
4. **Watch PG 17+ logical slot cleanup**: on the first HA cycle after upgrading, a standby can drop inactive, non-temporary logical slots with `failover=true` and `synced=false`. Active slots are not dropped, but cleanup ignores `ignore_slots` and pause mode. If you manage CDC or logical replication slots directly on standbys, check before upgrading ([CDC article](/en/posts/cdc-debezium-postgresql-production-design/)).
5. **`promoted` role**: right after promotion, `/cluster` and `patronictl list` return `promoted` instead of `leader`. Dashboards and automation parsing the Role string must accept it.
6. **`site` needs a restart**: after the upgrade completes, add `site` to every member and restart Patroni. It is local YAML/environment configuration, not dynamic, so a reload will not apply it.
7. **Review new dynamic settings**: `primary_race_backoff` (default 0), `synchronous_cross_site` (default `any`), `manage_synchronized_standby_slots` (default false; needs `synchronous_mode` and `use_slots`), and the `progress` option under `postgresql.rewind` / `postgresql.basebackup`.
8. **Role-based configuration**: suffixes `_primary` / `_replica` / `_standby_leader` on `parameters`, `pg_hba`, `pg_ident`, and `pg_hosts` override per role. Role-specific `parameters` override individual entries; `pg_hba`, `pg_ident`, and `pg_hosts` **replace the list in full**. Suffixes on other settings are ignored.
9. **Failsafe metrics**: `patroni_failsafe_mode_enabled` and `patroni_failsafe_member` are new; wire them into alert rules.
10. **PG 19 compatibility from 4.1.6 / 4.0.12 (2026-12-14)**: you need at least this version to run PG 19. It manages `pg_hosts.conf` via `postgresql.pg_hosts`, supports PG 19 `CHECKPOINT (FLUSH_UNLOGGED)`, auxiliary backend handling, updated `pg_waldump` LSN parsing, and standby timeline detection via `pg_stat_get_recovery()`.

### 6.2 etcd 3.7.5 upgrade checklist

1. All three lines (3.7.5, 3.6.18, 3.5.37) fix the RBAC `range_end` bypass and rafthttp timeouts; upgrade to the release for your line with a rolling restart.
2. Moving to etcd 3.7 means the **v2 API is gone**. Check for `etcdctl v2` commands, v2 discovery, and v2 clients in scripts. Patroni only needs the `etcd3` section.
3. If Patroni uses a dedicated etcd account via `username`/`password`, the RBAC boundary may not have been real before the patch; review etcd audit logs and the account's key scope.
4. Check `etcdctl endpoint health` and `endpoint status` on each member, and compare `etcd_server_leader_changes_seen_total` and WAL fsync latency before and after.
5. Take an etcd data directory snapshot first (`etcdctl snapshot save`). A Patroni cluster can be rebuilt without it, but rollback is slow if the upgrade fails.
6. If Patroni's etcd3 TLS settings are customized, confirm 5.0.0's `verify`/`verify_hostname` keep the previous behavior (client defaults), and set them explicitly if needed.
7. When moving or rebuilding etcd members, do not break the etcd quorum all at once; keep the lease alive so Patroni does not demote.

### 6.3 Moving to PostgreSQL 19

- **Data checksums**: since PostgreSQL 18, `initdb` enables checksums by default. `pg_upgrade` requires matching checksum settings between clusters, so upgrading a pre-18 cluster created without checksums means either `pg_checksums --enable` (offline) before `pg_upgrade`, or creating the new cluster with `--no-data-checksums`. Having checksums also makes `pg_rewind` available for HA rejoin.
- **Patroni 4.1.6 or newer**: PG 19 GUC validation, `pg_hosts.conf` management, and `pg_stat_get_recovery()` timeline detection are required for safe PG 19 operation.
- **Back up before upgrading**: rehearse logical slots, physical slots, and recovery points with the procedure in the [PostgreSQL backup and PITR article](/en/posts/postgresql-backup-pitr-dr-design/), and document the order for upgrading standbys and the primary.
- **Schema change locks**: separate from the upgrade, keep `ALTER TABLE` under the rules of [zero-downtime schema migration](/en/posts/zero-downtime-schema-migration/) so lock waits do not stack on top of a leader change.

### 6.4 Incident response by symptom

| Symptom | Likely cause | Response |
|---|---|---|
| Writes suddenly hang | No sync standby under `synchronous_mode_strict`, `synchronous_cross_site` filter, standby tagged `nosync` | Check `patronictl list`, `/sync`, whether `synchronous_standby_names` holds the placeholder; check standby streaming and tags |
| `patronictl list` shows no leader | etcd quorum lost, leader demoted by `failsafe_mode`, lease renewal failed | etcd `endpoint health`, leader log retry/failsafe messages, network |
| Role stays `promoted` after promotion | PostgreSQL promotion failed or recovery delayed, `restore_command` waiting | New leader's PostgreSQL log, `pg_is_in_recovery()`, sync standby availability |
| Old primary cannot rejoin | `pg_rewind` conditions unmet (no checksums, no `wal_log_hints`), WAL missing | Patroni `DEBUG` log for rewind reasons, `pg_rewind -c` or `pg_basebackup` rebuild |
| `requested timeline ... is not in the WAL archive` | Target timeline history is broken | Restore WAL from archive or rebuild |
| Replica keeps lagging | Network, disk, `max_wal_senders` saturation, `hot_standby_feedback` bloat | `pg_stat_replication` lag, recovery conflicts in `pg_stat_activity`, [VACUUM article](/en/posts/postgresql-vacuum-autovacuum-tuning/) |
| Repeated failovers | etcd latency, watchdog misfire, bad `loop_wait`/`ttl` balance, network jitter | etcd metrics, Patroni logs, recheck `loop_wait + 2 × retry_timeout ≤ ttl` |
| Write routing lands on a replica | HAProxy uses `/health` or lacks `check port` | Switch to `/primary`, `check port 8008`, verify `on-marked-down shutdown-sessions` |
| Failsafe stays on | etcd outage or one member unreachable over REST | Restore etcd, check 8008 firewall and REST `connect_address` |
| Frequent watchdog resets | `safety_margin: -1`, short `ttl`, long `loop_wait`, overloaded host | Recalculate the time budget; test with `soft_noboot=1` before tuning |

### 6.5 A 12-item production checklist

1. At least three PostgreSQL servers, three Patroni agents, and an odd etcd cluster of three or more, spread across failure domains.
2. `ttl`, `loop_wait`, and `retry_timeout` satisfy `loop_wait + 2 × retry_timeout ≤ ttl` (default 10 + 20 ≤ 30).
3. `synchronous_mode` (`on`/`quorum`) and `synchronous_node_count` match the RPO requirement, and the "block writes with zero standbys" choice (`synchronous_mode_strict`) is made explicitly.
4. Under Patroni 5.0.0, no node is named `__patroni_strict_sync_replica_placeholder__`, and no sync configuration depends on `nosync` or external receivers.
5. `use_pg_rewind: true`, and every cluster has data checksums (PG 18+ `initdb` default) or `wal_log_hints = on`.
6. The watchdog is enabled with `mode: required`, `/dev/watchdog`, and `safety_margin`, and `softdog` activation plus the `ttl - safety_margin - loop_wait` budget have been verified.
7. The `failsafe_mode` decision is made; if enabled, every member runs Patroni 5.0 and `/failsafe` plus `patroni_failsafe_*` metrics are monitored.
8. Site-aware `site` is set identically on all members (or on none), and the fallback and strict behavior of `synchronous_cross_site` is understood.
9. HAProxy uses `/primary` (writes) and `/replica?lag=...&replication_state=streaming` (reads), with `check port 8008` and `on-marked-down shutdown-sessions`. `/health` is not used for routing.
10. On Kubernetes, `/readiness` and `/liveness` probes plus a PDB are set, and the `promoted` role and `failureThreshold` relative to `ttl` have been reviewed.
11. etcd is at 3.7.5 / 3.6.18 / 3.5.37 or newer for the RBAC `range_end` and rafthttp timeout fixes, and the v2 API removal has been checked.
12. Monitoring connects `patronictl list`, `/metrics`, etcd metrics, and watchdog logs, and the symptom table (section 6.4) is in the on-call runbook.

### 6.6 Closing

PostgreSQL HA is not "run two replicas." It is designing **one agreed leader, the promotion order when it dies, and a time budget that stops the old leader from writing**. Patroni 5.0.0 replaces the strict-sync `*` fallback with a sentinel and adds site-aware promotion and `manage_synchronized_standby_slots`, making multi-site clusters with CDC easier to operate. etcd 3.7.5 closes an RBAC scope bypass that could have targeted a Patroni DCS. So the order is always the same — **timing inequality → replication and sync mode → etcd and leader lock → watchdog and failsafe → routing and probes → upgrade and incident runbook**.

Put [PostgreSQL 19](/en/posts/postgresql-19/)'s new features, [backup and PITR](/en/posts/postgresql-backup-pitr-dr-design/) drills, [read/write split with PgBouncer](/en/posts/database-read-write-split-pgbouncer-design/) lag handling, [CDC and Debezium](/en/posts/cdc-debezium-postgresql-production-design/) slot failover, and the etcd revision and fencing ideas from [distributed locks](/en/posts/distributed-lock-design/) together, and you get a cluster that can explain with data which node was the real leader when things went wrong.
