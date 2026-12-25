---
layout: post
title: "Redis Cluster and Valkey in Production: Sentinel vs Cluster, Hash Slots, CoW Memory, and Lettuce"
summary: "Redis 8.12.2 and Valkey 9.2.2 in production: Sentinel vs Cluster, 16,384 hash slots, write-loss windows, fork CoW memory, forkless, and Lettuce 7.8."
image: /img/og/redis-cluster-valkey-production-design-en.png
image_alt: "Redis Cluster and Valkey in Production: Sentinel vs Cluster, Hash Slots, CoW Memory, and Lettuce"
category: Dev
lang: en
ref: redis-cluster-valkey-production-design
permalink: /en/posts/redis-cluster-valkey-production-design/
---

<dl class="facts">
  <div><dt>Redis</dt><dd class="long">8.12.2</dd></div>
  <div><dt>Valkey</dt><dd class="long">9.2.2</dd></div>
  <div><dt>Hash slots</dt><dd class="long">16,384</dd></div>
  <div><dt>node-timeout</dt><dd class="long">15,000<small>ms</small></dd></div>
</dl>

When caches, sessions, distributed locks, and rate limiters pile onto a single Redis instance, you hit two walls. Memory and write throughput are trapped on one node, and the moment that node dies the whole service stops with it. The choices are usually three: protect one master with Sentinel, split data and load across several masters with Redis Cluster (or Valkey Cluster) and its 16,384 hash slots, or stay on a single instance while the data fits in one node.

Choosing Cluster changes the nature of operations. Multi-key commands and Lua scripts work only inside one slot, clients must follow `MOVED` and `ASK` redirects and refresh their topology, and writes replicate asynchronously, so a failover can lose writes that were already acknowledged. And every BGSAVE or AOF rewrite forks a child whose Copy-on-Write memory can grow to twice the dataset, so sizing `maxmemory` alone leaves a container that gets OOMKilled.

As of December 2026, Redis Open Source is at `8.12.2` (2026-12-08, SECURITY) and Valkey is at `9.2.2` (2026-12-09, SECURITY). Both projects shipped security releases in the first two weeks of December, and both included a **Sentinel config injection via hello messages**. Valkey 9.2 added **forkless operations** that save RDB snapshots and run full syncs without `fork()`, and Redis 8.4 added atomic slot migration (`CLUSTER MIGRATION`), so resharding and memory operations are shifting at the edges.

This article is based on **Redis Open Source 8.12.2, Valkey 9.2.2, and Spring Boot 4.2.1 / Spring Data Redis 4.2.1 / Lettuce 7.8.0**, and lays out the design decisions to settle before putting a cluster into production in six parts.

1. Redis and Valkey today, and how to choose between Standalone, Sentinel, and Cluster
2. 16,384 hash slots — hash tags, `CROSSSLOT`, `MOVED` vs `ASK`, and zero-downtime resharding
3. Write safety and split-brain — `cluster-node-timeout`, `cluster-require-full-coverage`, `min-replicas-to-write`
4. CoW memory and Linux tuning, Valkey 9.2 forkless, hot keys and big keys
5. Spring Boot 4.2 and Lettuce 7.8 in practice — topology refresh, `SocketOptions`, warm-up, `ReadFrom`
6. Failure playbook and a 12-item checklist

## 1. Redis and Valkey, and Choosing Standalone, Sentinel, or Cluster

### 1.1 Versions and security patches as of December 2026

Redis Open Source moved quickly through 8.2 → 8.4 → 8.6 → 8.8 → 8.10 → 8.12 during 2026, and six lines (8.2, 8.4, 8.6, 8.8, 8.10, 8.12) are now patched in parallel. `8.12.0` shipped on 2026-11-22 and `8.6.0` on 2026-02-10. The most recent patches are below.

| Date | Version | What it fixes |
|---|---|---|
| 2026-12-08 | `8.12.2` (SECURITY) | `SCRIPT DEBUG` I/O was bound to a global connection instead of the running client, allowing access across ACL users and a use-after-free; Sentinel hello run IDs and addresses were written unquoted into `sentinel.conf`, allowing config injection; commands still queued in `MULTI`/`EXEC` or woken from a block ran as the `default` user after a client's ACL user was deleted or its auth revoked; deeply nested JSON in Vector Sets could crash the server |
| 2026-12-08 | `8.10.5`, `8.8.6`, `8.6.10`, `8.4.10`, `8.2.13` (SECURITY) | The ACL delete/revoke privilege issue above |
| 2026-12-04 | `8.12.1`, `8.10.4`, `8.8.5`, `8.6.9`, `8.4.9`, `8.2.12` (HIGH) | `#16307` with TLS enabled, clients hung in the TLS handshake once the server passed 1,024 connections due to an out-of-bounds read in the event loop. `8.10.4` also includes `#16153`: `ZRANGESTORE` with the same source and destination key could cause a use-after-free when `key-memory-histograms` or `cluster-slot-stats-enabled` was on |
| 2026-10-26 | `8.4.8` and others | Heap buffer overflow when propagating a `PUBLISH`/`SPUBLISH` larger than 4GB over the cluster bus in cluster mode |

Valkey is developed under the Linux Foundation under the BSD-3-Clause license. `9.2.0` shipped on 2026-11-18, `9.2.1` on 11-26, and `9.2.2` on 2026-12-09. `9.2.2` (SECURITY) fixes eight CVEs from CVE-2026-125939 through 125947: script debugger use-after-free and heap overflow, a use-after-free when `RESTORE` loads a hash with a duplicate expired field, a heap buffer overflow in the `FUNCTION RESTORE` argument splitter on arguments over 4GiB, **Sentinel hello messages disclosing the primary's password and redirecting monitoring to an attacker address, and Sentinel config injection through a newline in a hello hostname**, an integer overflow in the `HSETEX` field count, and a use-after-free of the Lua state after `CLUSTER REPLICATE NO ONE`. `9.1.5`, `9.0.9`, `8.1.13`, `8.0.14`, and `7.2.17` were released the same day.

That both projects fixed the Sentinel hello config injection in the same week matters in practice. If you run Sentinel, **apply this patch first**, before debating whether to move to Cluster.

### 1.2 What Redis 8.6 and Valkey 9.2 changed that matters in operations

- **Redis 8.6 (8.6.0, 2026-02-10)**: Stream `XADD` idempotency (`IDMP`/`IDMPAUTO`, with `stream-idmp-duration` and `stream-idmp-maxsize` defaults), new eviction policies `volatile-lrm` and `allkeys-lrm` (least recently modified), the `HOTKEYS` command, TLS certificate CN to ACL user auto-mapping via `tls-auth-clients-user` (default `off`), per-slot resource stats via `cluster-slot-stats-enabled` (`cpu`, `net`, `mem`; `mem` only at startup), per-type memory histograms via `key-memory-histograms`, disabling RDB compression for diskless replication (`#14575`), and the `flushdb` option for `repl-diskless-load` (`#14596`). `8.6.7` (2026-09-17) added `cluster-bus-port-protected-mode` (default `no`; with `yes` a node refuses to start unless `tls-cluster` authenticates the bus) and a startup warning when the bus port is left unauthenticated.
- **Redis 8.4.0**: atomic slot migration, `CLUSTER MIGRATION` (`IMPORT`, `STATUS`, `CANCEL`). Redis 8.2.0 added `CLUSTER SLOT-STATS`.
- **Valkey 9.0**: atomic slot migration via `CLUSTER MIGRATESLOTS`, `CLUSTER GETSLOTMIGRATIONS`, `CLUSTER CANCELSLOTMIGRATIONS`.
- **Valkey 9.2 (9.2.0, 2026-11-18)**: forkless save and forkless full sync, server-side hot key detection (`hotkeys-top-k` with `HOTKEYS GET`/`RESET`), RDB compression `rdbcompression lz4` and Zstd, LZ4 replication stream compression (`repl-compression`, negotiated per replica), `repl-throttling-enabled` to slow writes instead of disconnecting a lagging replica, `priority-subnets` and `maxclients-reserved` to reserve connection slots for admin clients, `cluster-replica-priority` for automatic failover, `cluster-replica-no-failover if-empty` so a replica that never received data refuses to fail over, a 16MB cap on inbound cluster bus packets (except Pub/Sub and module messages), and a best-effort background mode for saving `nodes.conf` (`cluster-config-save-behavior`).

### 1.3 Standalone vs Sentinel vs Cluster

| Aspect | Standalone | Sentinel | Cluster |
|---|---|---|---|
| Sharding / scale | None (single node) | None (one master) | 16,384 slots split across masters |
| Failover | None | Sentinel quorum elects a replica | Majority of masters elects a replica |
| Minimum setup | 1 node | 1 master + 1 replica + 3 sentinels (odd) | 3 masters + 3 replicas recommended |
| Client | Plain connection | Asks Sentinel for the master address | Cluster-aware (`MOVED`/`ASK`, topology refresh) |
| Multi-key / Lua | Unrestricted | Unrestricted | Same slot only (hash tags), DB 0 only (no `SELECT`) |
| Operational load | Low | Medium | High (resharding, slot stats, node swaps) |
| Spring Boot properties | `spring.data.redis.host` | `spring.data.redis.sentinel.master` and `.nodes` | `spring.data.redis.cluster.nodes` |
| Good fit | Dev, small data that fits one node | Read scaling and HA, data fits one node | Large data, high write throughput, HA |

### 1.4 How Sentinel works and where it stops

Sentinel watches the master, its replicas, and the other Sentinels. A node that does not answer for `down-after-milliseconds` (default 30,000ms) is marked subjectively down (SDOWN); once `quorum` Sentinels agree it becomes objectively down (ODOWN). Sentinels then elect a failover leader by majority vote, promote a replica based on `replica-priority` and other rules, and announce the change with a `+switch-master` Pub/Sub event. Applications set `spring.data.redis.sentinel.master` and `spring.data.redis.sentinel.nodes`; Lettuce asks Sentinel for the master address and follows the new one after failover.

The limits are clear. **Writes and dataset size stay on one master, and there is no sharding.** Sentinel is not a proxy, so the client must speak Sentinel, and replication is asynchronous, so writes the master acknowledged can be lost at failover. When the data fits a single node's memory and the goal is read scaling and availability, Sentinel is simpler than Cluster and has a smaller blast radius. Spring Boot also supports `spring.data.redis.masterreplica.nodes` to point at a master and replicas directly, without Sentinel.

### 1.5 How Cluster is put together

A Cluster node opens two TCP ports: the client data port (say 6379) and the **cluster bus port**, which is the data port plus 10000 (say 16379, or `cluster-port`). The bus carries failure detection, configuration propagation, failover votes, and slot migration, so both ports must be reachable from every node and client. Environments where NAT rewrites addresses or ports (ordinary Docker port mapping) do not work; host networking is required.

The smallest working cluster has three masters, and production guidance is **three masters plus three replicas, six nodes**. Failover needs a majority of masters to vote, so with only two masters a single failure removes the majority and automatic failover becomes impossible. Each node persists cluster state in `nodes.conf` (`cluster-config-file`), which you never edit by hand. Clients fetch and cache the slot-to-node map with `CLUSTER SHARDS` (`CLUSTER SLOTS` is deprecated). The address a node advertises follows `cluster-preferred-endpoint-type`, default `ip`. Reading from a replica requires the client to send `READONLY`, and the price is possibly stale data. Cluster supports database 0 only; `SELECT` is not allowed.

### 1.6 Choosing a deployment shape

```mermaid
flowchart TB
  Q["Do data and write load<br/>fit in one node?"]
  Q -->|"Yes"| HA{"Need high availability?"}
  Q -->|"No"| C{"Need sharding?"}
  HA -->|"No"| S["Standalone<br/>simplest · SPOF"]
  HA -->|"Yes"| SE["Sentinel<br/>1 master + replicas<br/>+ 3 sentinels"]
  C -->|"No"| SE
  C -->|"Yes"| CL["Redis/Valkey Cluster<br/>16,384 slots<br/>3+ masters"]
  CL --> CL1["Cluster-aware client<br/>MOVED·ASK<br/>same-slot multi-key"]
```

## 2. 16,384 Hash Slots and Zero-Downtime Resharding

### 2.1 Computing the hash slot

Cluster does not use consistent hashing; it maps each key to a **hash slot**. There are 16,384 slots, and the formula is simple.

```
HASH_SLOT = CRC16(key) mod 16384
```

The CRC16 is the XMODEM (ZMODEM, CRC-16/ACORN) variant: polynomial `0x1021`, initial value `0x0000`, no input or output reflection, XOR constant `0x0000`, and the output for `"123456789"` is `0x31C3`. Only 14 of the 16 bits are used, hence the modulo 16384. `CLUSTER KEYSLOT user:1000` tells you a key's slot immediately. Only masters own slots; a replica just serves reads for its master's slots.

### 2.2 Pinning keys to one slot with hash tags

If a key contains a `{...}` pattern, only the string inside the braces is hashed. The rule is exact: the key contains a `{`, there is a `}` **to its right**, and there is **at least one character** between the first `{` and the first `}`. Anything else hashes the whole key.

| Key | Hashed part | Note |
|---|---|---|
| `user:{1000}:profile` | `1000` | Same slot as `user:{1000}:account` |
| `{user1000}.following` | `user1000` | Same slot as `{user1000}.followers` |
| `foo{}{bar}` | the whole key `foo{}{bar}` | Nothing between the first `{` and `}`, so no tag |
| `foo{` + `{bar` + `}}zap` | `{bar` | From the first `{` to the first `}` |

This lets multi-key commands land in one slot, as in `MSET {user:1000}.name Angela {user:1000}.surname White`. The flip side is that **a coarse hash tag creates a hot slot.** Tagging every order key as `{orders}:...` funnels all traffic into one of 16,384 slots and heats up a single master. Pick tags with enough cardinality, like `{user:1000}`, and use them only for the groups of keys that must share a slot (for example a rate limiter's counter and metadata keys).

### 2.3 CROSSSLOT — where multi-key commands break

In Cluster, every key of a multi-key command, transaction, or Lua script must be in the same slot. If `MGET`/`MSET`, `SUNION`/`SINTER`, `ZUNIONSTORE`, `PFMERGE`, `RENAME`/`COPY`, `EVAL`/`EVALSHA`, or `MULTI`/`EXEC` touches keys in different slots, the server rejects it with `-CROSSSLOT Keys in request don't hash to the same slot`. Newer multi-key commands such as Valkey 9.2's conditional `EXEC` (`IFEQ`/`IFNE`/`NX`/`XX`) carry the same constraint.

There are three fixes: ① add a shared hash tag so the keys land in one slot; ② split the multi-key command into per-key commands and combine them in the client; ③ if you use a Lua script, give every key the script touches the same tag. This connects to [API Rate Limiting in Practice](/en/posts/api-rate-limiting-design/), where the Token Bucket counter and metadata keys share a hash tag, and to [Distributed Locks in Practice](/en/posts/distributed-lock-design/), where a lock key is a single key and therefore unconstrained.

### 2.4 MOVED vs ASK, and TRYAGAIN

| Redirect | When it arrives | What the client must do |
|---|---|---|
| `MOVED <slot> <host:port>` | Slot ownership moved permanently to another node (failover, finished reshard) | Update the slot-to-node map and resend the command to the target |
| `ASK <slot> <host:port>` | Slot is migrating and this key is already on the target | Keep the map as is, send `ASKING` to the target, then resend the command once |
| `-TRYAGAIN` | During migration, a multi-key command's keys are split between source and target, or missing | Retry after a short backoff |

`ASKING` applies to **exactly the next command**. During resharding, keys still on the source are served normally, while keys already moved or missing get an `ASK` pointing at the target. A client that treats `ASK` as a cue to refresh its map like `MOVED` will keep thrashing the map throughout the reshard. Cluster-aware clients such as Lettuce handle the distinction internally and follow redirects up to `maxRedirects` (default 5) in `ClusterClientOptions`.

### 2.5 Legacy resharding and atomic slot migration

**The legacy way (`CLUSTER SETSLOT`)** marks the slot `MIGRATING` on the source and `IMPORTING` on the target, moves keys one by one with `MIGRATE`, and finally propagates `NODE` to every master.

```bash
# Prepare to move slot 866 from source A (7000) to target B (7001)
redis-cli -p 7000 CLUSTER SETSLOT 866 MIGRATING <B-node-id>
redis-cli -p 7001 CLUSTER SETSLOT 866 IMPORTING <A-node-id>

# List keys and MIGRATE them in batches (redis-cli --cluster reshard does this for you)
redis-cli -p 7000 CLUSTER GETKEYSINSLOT 866 100
redis-cli -p 7000 MIGRATE 127.0.0.1 7001 "" 0 5000 KEYS k1 k2 k3

# Once keys are moved, tell every master who owns the slot
redis-cli -p 7000 CLUSTER SETSLOT 866 NODE <B-node-id>
redis-cli -p 7001 CLUSTER SETSLOT 866 NODE <B-node-id>
```

In practice you use `redis-cli --cluster reshard 127.0.0.1:7000 --cluster-from <id> --cluster-to <id> --cluster-slots 1000 --cluster-yes`, `--cluster rebalance`, and `--cluster check`. With this method the slot is split across source and target during the move, so `ASK` and `TRYAGAIN` appear and multi-key commands can fail briefly.

**Atomic slot migration** removes that window. Redis 8.4 starts it on the target with `CLUSTER MIGRATION IMPORT <start> <end>` and manages it with `CLUSTER MIGRATION STATUS` and `CANCEL`. Valkey 9.0 sends `CLUSTER MIGRATESLOTS SLOTSRANGE <start> <end> NODE <target-id>` to the source and tracks progress with `CLUSTER GETSLOTMIGRATIONS`. Internally a dedicated migration link streams a snapshot and the changes since, and once the remaining gap drops under a threshold the source **briefly pauses writes** and hands over ownership. In Redis the pause must finish within `cluster-slot-migration-write-pause-timeout` (default 10,000ms) and the handoff point is set by `cluster-slot-migration-handoff-max-lag-bytes` (default 1mb). Valkey hides importing slots from the target's `KEYS`, `SCAN`, `DBSIZE`, and `FLUSHDB`, and a `FLUSHDB`/`FLUSHALL` during migration fails the migration.

Both methods **use `fork()` to take the snapshot.** Even with forkless enabled in Valkey 9.2, a node receiving slots in an atomic migration falls back to `fork()` until the migration finishes (`forkless_fallbacks_slot_import`).

```mermaid
sequenceDiagram
  participant C as Client
  participant A as Source node A
  participant B as Target node B
  C->>A: GET user:{1000}:profile
  A-->>C: ASK 866 10.0.0.12:6379
  C->>B: ASKING
  C->>B: GET user:{1000}:profile
  B-->>C: value returned
  A->>A: remaining keys MIGRATE done
  A-->>C: later requests get MOVED 866 10.0.0.12:6379
```

### 2.6 Running a reshard safely

- **Split big keys first.** `MIGRATE` serializes one key in a single step, so a hash or list tens of megabytes in size stalls the source event loop, and in atomic migration it lengthens the write pause.
- **Move during low traffic, in chunks of slots.** `redis-cli --cluster reshard` has `--cluster-pipeline` (default 10) to tune how many keys are in flight.
- **Watch memory during the move.** The target's replication buffer and the source's cluster link send buffers grow. `cluster-link-sendbuf-limit` defaults to `0` (unlimited), so set a cap if you need one.
- **Check progress and state** with `CLUSTER INFO` (`cluster_state:ok`, `cluster_slots_assigned:16384`, `cluster_size`), `CLUSTER SHARDS`, `CLUSTER NODES`, and `redis-cli --cluster check`. For per-slot load, use `CLUSTER SLOT-STATS ORDERBY CPU DESC LIMIT 10`. By default only `key-count` is recorded; in Redis 8.6 enable `cluster-slot-stats-enabled "cpu net"` (or `mem`, which is startup-only) to collect CPU, network, and memory stats.

## 3. Write Safety and Split-Brain

### 3.1 The write-loss window of asynchronous replication

Redis Cluster does not guarantee strong consistency. In the official wording, under certain conditions it is possible to lose writes that were acknowledged to the client. The master replies `OK` before the write reaches replicas, so if it dies before propagation and a replica is promoted, the acknowledged write is gone. The window is larger for **a client attached to a master in a minority partition**: once a replica is promoted on the majority side, every write that minority master accepted during the partition is lost. That is why a minority master stops accepting writes after `cluster-node-timeout`.

### 3.2 Majority and minority partitions

If a node cannot reach a majority of masters for `cluster-node-timeout`, it enters the failed state; a replica whose master has been failed for the same duration requests votes and is promoted once a majority of masters agree. Promotion usually completes 1 to 2 seconds after the timeout. Two things to remember:

- **The majority side is not free either.** Writes acknowledged in the window before promotion can be lost, and the slot does not answer until promotion completes.
- **A returning old master discards its data.** Last failover wins, so the old master rejoins as a replica of the new master, full-syncs, and wipes its own dataset. Any client still writing to it with a stale routing map loses those writes too.

### 3.3 Cluster timeouts and safety settings

| Setting | Default | Meaning and caveat |
|---|---|---|
| `cluster-node-timeout` | `15000` ms | A node silent for this long is failed. Too short and GC pauses or network jitter cause false failovers. Set it above the application's p99.9 latency and maximum GC pause |
| `cluster-replica-validity-factor` | `10` | A replica disconnected longer than `node-timeout × factor + repl-ping-replica-period` (10s default) will not attempt failover. `0` means always try |
| `cluster-migration-barrier` | `1` | Minimum replicas a master keeps before a spare replica may migrate to a master with none |
| `cluster-allow-replica-migration` | `yes` | Automatic migration of spare replicas |
| `cluster-require-full-coverage` | `yes` | If any slot is unserved the whole cluster refuses requests. See 3.4 |
| `cluster-allow-reads-when-down` | `no` | Whether a node in `cluster_state:fail` still serves reads. Enabling it risks inconsistent reads |
| `cluster-replica-no-failover` | `no` | `yes` keeps a replica out of automatic failover. Valkey 9.2 also supports `if-empty` (refuse for a replica that never synced) |
| `min-replicas-to-write` / `min-replicas-max-lag` | `0` / `10`s | Master refuses writes when fewer than N replicas are online or lag exceeds M seconds. `0` disables it |
| `repl-backlog-size` | `1mb` | Buffer that allows partial resync after a brief disconnect. Sizing in 4.4 |
| `cluster-bus-port-protected-mode` | `no` | Redis 8.6.7+. With `yes`, a node refuses to start unless `tls-cluster` authenticates the bus |

### 3.4 cluster-require-full-coverage and availability

With the default `yes`, Cluster is healthy (`cluster_state:ok`) only when **all 16,384 slots can be served**. If a master dies with no replica, or none can fail over because of validity conditions, the uncovered slots make the entire cluster refuse requests with `CLUSTERDOWN`, even though the remaining shards are fine. Setting it to `no` serves the covered slots and rejects the rest with `CLUSTERDOWN Hash slot not served`. Availability improves, but `SCAN` and `KEYS` see only part of the keyspace and commands on missing slots fail. Unless you run one or two masters where automatic failover is impossible anyway, keep the default `yes`.

### 3.5 min-replicas-to-write and the limits of WAIT and WAITAOF

With `min-replicas-to-write 1` and `min-replicas-max-lag 10`, a master accepts writes only while at least one replica is attached within 10 seconds of lag. But as the docs state plainly, this **narrows the window for lost writes; it is not a strong consistency guarantee**, because it does not mean a replica has durably stored the write.

For per-command synchronization there is `WAIT numreplicas timeout` (wait for N replicas to acknowledge) and `WAITAOF numlocal numreplicas timeout` (wait for fsync of the local and replicas' AOF, Redis 7.0+). Both wait only for that one command; under complex failures a replica that is further behind can still be elected. If consistency matters the way money or inventory does, do not lean on Redis: put the final decision in conditional UPDATEs or unique constraints in the store, as with fencing tokens in [Distributed Locks in Practice](/en/posts/distributed-lock-design/), and keep Redis as the fast layer in front.

### 3.6 Failover, split-brain, and restarting with an empty dataset

- **Manual failover** runs `CLUSTER FAILOVER` on a replica. The default mode coordinates with the master to wait until the replica catches up, briefly pauses writes, and promotes with no data loss. `FORCE` is for when the master is unreachable; `TAKEOVER` promotes without agreement from other nodes, so a more stale replica can become master — a last resort.
- **Split-brain** shows up as a node cut off from the majority that keeps accepting writes for up to `cluster-node-timeout` and then refuses. Keep that window short, but size the timeout against your real latency and GC distribution so jitter does not cause false failovers.
- **Restarting with an empty dataset** is the most dangerous case. If a master comes back in Kubernetes after losing its volume or with an `emptyDir`, it keeps its node ID and slot ownership but has no data. Its replicas full-sync from it and the slot's data is gone. Use `appendonly yes` and persistent volumes, and block an empty master from rejoining. Valkey 9.2's `cluster-replica-no-failover if-empty` prevents a replica that never synced from being promoted. Container memory limits and OOMKilled continue in [Kubernetes Probes & Resource Limits in Practice](/en/posts/k8s-probes-and-resources-design/).
- **Cluster bus security**: the bus has no authentication unless `tls-cluster yes`. Any host that can reach the bus port can attempt to join the cluster, so expose bus ports only on the private node network, and on Redis 8.6.7+ consider `cluster-bus-port-protected-mode yes`. Valkey 9.2 caps inbound bus packets at 16MB.

```mermaid
flowchart TB
  P["Network partition occurs"] --> M{"Can reach a majority<br/>of masters?"}
  M -->|"Yes · majority"| W["Keep serving<br/>replica promoted<br/>after node-timeout"]
  M -->|"No · minority"| R["Refuses writes<br/>after node-timeout"]
  W --> F["Writes in the window before<br/>promotion may be lost<br/>old master full-syncs<br/>on return"]
```

## 4. CoW Memory, Linux Tuning, Valkey 9.2 Forkless, Hot Keys

### 4.1 fork and Copy-on-Write

RDB saves (`BGSAVE`), AOF rewrites, and diskless full syncs from master to replica create a child with `fork()`. The child copies the parent's page tables and shares the same physical memory; when the parent handles a write and changes a page, that page alone is copied (Copy-on-Write). The trouble is that the longer the save runs and the more writes spread across the dataset, the larger CoW grows. In an extreme case memory doubles (up to 2×).

`maxmemory` is the data memory Redis manages; a forked child's CoW memory sits outside that accounting. If a container's memory limit equals `maxmemory`, RSS crosses the limit during BGSAVE and the kernel kills the pod with OOMKilled. Sizing `maxmemory` and picking `maxmemory-policy` is covered in [Redis Cache Design in Practice](/en/posts/redis-cache-design/); here the key is **limit = data + CoW peak + buffers and fragmentation headroom**. Without measurements, set the memory limit to at least twice the dataset, or keep `maxmemory` at half the limit or below and watch the CoW metrics in 4.3.

### 4.2 Linux kernel settings — overcommit_memory and THP

| Setting | Recommended | Why |
|---|---|---|
| `vm.overcommit_memory` | `1` | With the default `0` (heuristic), the virtual memory a CoW fork may need is not reserved up front and `fork: Cannot allocate memory` can fail the save. For example, a 3GB dataset with only 2GB free RAM cannot fork when BGSAVE starts. Redis logs a warning when `overcommit_memory` is 0 |
| Transparent Huge Pages | `never` | With THP on, CoW happens in 2MB units instead of 4KB, so memory blows up much faster and latency spikes appear. Pin `/sys/kernel/mm/transparent_hugepage/enabled` to `never` in boot scripts (at minimum `madvise`). Redis and Valkey default to `disable-thp yes` (per-process), but the host-wide setting is more reliable |
| swap | off, or `vm.swappiness` around `1` | Paging makes latency unpredictable. With `overcommit_memory=1`, fork does not fail without swap |
| `ulimit -n` and `net.core.somaxconn` | `maxclients` plus headroom, 511 or more | Hitting the default file descriptor limit of 1,024 rejects connections, and a small `somaxconn` overflows the accept queue |

### 4.3 Observing CoW — INFO persistence

CoW is hard to predict, so watch it. The fields to know in `INFO persistence` and `INFO stats`:

| Field | Meaning |
|---|---|
| `rdb_last_cow_size` | CoW bytes used by the last RDB save |
| `aof_last_cow_size` | CoW bytes used by the last AOF rewrite |
| `current_cow_size`, `current_cow_peak` | Current and peak CoW of the running save |
| `current_cow_size_age`, `current_fork_perc` | Seconds since the CoW sample and progress percentage |
| `latest_fork_usec` (`INFO stats`) | Duration of the last fork in microseconds |
| `rdb_last_bgsave_status`, `aof_last_bgrewrite_status` | `ok` or `err`. With `stop-writes-on-bgsave-error yes` (default), a failed RDB save also blocks writes |

Alert when `current_cow_peak` approaches a node's free memory, and escalate immediately on `rdb_last_bgsave_status:err`. Pair it with the budget alerts in [SLO & Alerting in Production](/en/posts/slo-alerting-burn-rate-alertmanager-design/).

### 4.4 Sizing maxmemory, the replication backlog, and output buffers

- **Memory limit**: `limit ≥ maxmemory + CoW peak + replication backlog + client output buffers + fragmentation (1.2 to 1.5)`. In containers this sum must fit inside the cgroup limit. Choose the over-limit behavior per use (`noeviction` by default, `allkeys-lru` and friends for caches).
- **Replication backlog**: `repl-backlog-size` defaults to a small `1mb`. Size it as **write bytes per second × expected maximum disconnect time × 2 for margin**. For example, 10MB/s of writes with replicas that could be cut off for up to 60 seconds means 600MB, so 1GB with headroom. When the backlog runs out, the disconnected replica falls back to a full sync, which forks and produces CoW again. With no replicas at all, the backlog is freed after `repl-backlog-ttl` (default 3600s).
- **Replica output buffer**: `client-output-buffer-limit replica 256mb 64mb 60` by default: 64MB exceeded for 60 seconds is the soft limit, 256MB is an immediate disconnect. A disconnect triggers another full sync, so a slow replica can cause an endless full-sync loop. Normal clients are unlimited (`normal 0 0 0`), so a client waiting on a large `HGETALL` result can inflate buffers; set `maxmemory-clients` (default 0; for example `5%` or `1g`) to evict them.
- **Diskless replication**: `repl-diskless-sync yes` by default and `repl-diskless-load disabled` by default. Redis 8.6 disables RDB compression for diskless replication (`#14575`) and adds `repl-diskless-load flushdb` to always flush the dataset before loading. The `swapdb` mode can keep the old dataset visible to connected clients while loading, so both copies exist in memory and you need more headroom.

### 4.5 Valkey 9.2 forkless save and full sync

Valkey 9.2 takes the snapshot in-process (on a background thread) without calling `fork()`, for both RDB saves and full syncs to replicas. Instead of CoW growing memory up to 2×, **writes can briefly wait and latency rises slightly**. It is off by default.

- `forkless-infrastructure-enabled yes` — startup only; stores an extra 4 bytes of metadata per key.
- `forkless-policy prefer-forkless` — changeable at runtime; allowed only when the infrastructure flag is on (default `require-fork`).
- **Fallbacks**: any loaded module that does not support forkless (`forkless_fallbacks_module`); a node receiving slots via atomic slot migration (`forkless_fallbacks_slot_import`); a replica older than 9.2, a `repl-diskless-load swapdb` replica with diskless sync, or a module on the replica with diskless sync (`forkless_fallbacks_missing_inband_repl`); `repl-compression` enabled (`forkless_fallbacks_compression`); a functions-only RDB request (`forkless_fallbacks_exclude_data`).
- **Cancellation**: `FLUSHDB` cancels a forkless save (for a diskless full sync, only when the flushed database holds more than half of all keys). The start of a slot import cancels a forkless full sync.
- **Client impact**: writes can briefly wait, and larger keys mean higher chance and longer waits. String values up to 512 bytes are generally unaffected, and reads do not wait except for a few commands that modify data internally such as `PFCOUNT`. **Workloads with very large keys under frequent writes lose the most**, so splitting large collections is close to a precondition for forkless.
- **Still forks**: AOF rewrite and atomic slot migration.
- **Observability**: `INFO persistence` shows `rdb_current_bgsave_type` (`fork`/`forkless`/`none`), `rdb_last_bgsave_type`, and `forkless_estimated_seconds_remaining` (-1 when idle); `INFO debug` has the `forkless_fallbacks_*` counters, and the server log records the method and fallback reason for every save and full sync.

```mermaid
flowchart TB
  S["BGSAVE · AOF rewrite<br/>full sync"] --> D{"Forkless available?<br/>Valkey 9.2 prefer-forkless"}
  D -->|"Yes"| FL["In-process snapshot<br/>writes briefly wait · no CoW"]
  D -->|"No · fallback"| FK["fork() + CoW<br/>memory up to 2×"]
  FK --> M{"Headroom RAM and<br/>overcommit_memory=1?"}
  M -->|"Not enough"| E["fork fails · save fails<br/>writes refused<br/>after save error"]
  M -->|"Enough"| O["Watch current_cow_peak"]
  FL --> O
```

### 4.6 Finding and mitigating hot keys and big keys

**Detection tools**

- `redis-cli --hotkeys` works only with an LFU policy (`allkeys-lfu` or `volatile-lfu`) and errors otherwise. `redis-cli --bigkeys` scans for the largest key per type, and `--memkeys` reports memory per key.
- `MEMORY USAGE <key> SAMPLES 5`, `OBJECT ENCODING <key>`, `SLOWLOG GET`, and `LATENCY LATEST` cover individual keys and latency.
- Redis 8.6 `HOTKEYS`: start with `HOTKEYS START METRICS 2 CPU NET COUNT 10 DURATION 60 SAMPLE 10`, read results with `HOTKEYS GET`, and clean up with `HOTKEYS STOP` and `HOTKEYS RESET` (one session at a time). Valkey 9.2 reports through `HOTKEYS GET` and `HOTKEYS RESET` once `hotkeys-top-k` is set.
- Per slot: `CLUSTER SLOT-STATS ORDERBY CPU DESC LIMIT 10` (enable `cluster-slot-stats-enabled "cpu net"` in Redis 8.6 for CPU and network).

**Mitigation**

- **Spread hot keys**: split a counter into `hot:{0}` through `hot:{9}` across slots and sum the parts. Do not wrap them in one hash tag, or the spread disappears.
- **Local L1 cache**: absorb read-skewed keys in application memory with Caffeine plus Pub/Sub invalidation, as in [Redis Cache Design in Practice](/en/posts/redis-cache-design/).
- **Distribute reads to replicas**: hand reads to replicas with `ReadFrom.REPLICA_PREFERRED` (5.5). When freshness matters, stay on `MASTER`.
- **Split big keys and stop reading them whole**: use `HSCAN` and ranged reads instead of `HGETALL`, `SMEMBERS`, or `LRANGE 0 -1`; delete with `UNLINK` (asynchronous free) and `lazyfree-lazy-user-del yes`. Hash field expiry (`HEXPIRE`, 7.4+) avoids one giant hash expiring all at once.
- **Protect output buffers**: cap clients that receive large results with `maxmemory-clients`.

## 5. Spring Boot 4.2 and Lettuce 7.8 in Practice

### 5.1 Versions

As of December 2026 the latest is Spring Boot `4.2.1` (2026-12-18) and Spring Data Redis `4.2.1` (2026-12-18), with Lettuce `7.8.0.RELEASE` as the default client and Jedis `8.0.2` (Spring Boot `4.2.0` shipped 2026-11-20 on Spring Framework 7.1 and Spring Data 2026.1.0). `4.2.1` fixes cluster `RENAME` across slots dropping the key's TTL (`#3476`, `#3481`, `#3483`) and `MIGRATE` ignoring its options (`#3467`), so use this version or later. One `4.2.0` change is worth remembering: `spring.data.redis.database` used to be silently ignored with `spring.data.redis.masterreplica.nodes` and connections always used DB 0, but the configured database now applies. Cluster still supports DB 0 only.

### 5.2 application.yml example

```yaml
spring:
  data:
    redis:
      cluster:
        nodes: redis-0.redis:6379,redis-1.redis:6379,redis-2.redis:6379
      timeout: 2s
      connect-timeout: 2s
      client-name: order-api
      lettuce:
        read-from: replica-preferred
        shutdown-timeout: 200ms
        cluster:
          refresh:
            period: 30s
            dynamic-refresh-sources: true
        pool:
          enabled: true
          max-active: 16
          max-idle: 16
          min-idle: 4
```

`pool` works only when commons-pool2 is on the classpath, and without it Lettuce shares a single multiplexed connection. Pool defaults are `max-active 8`, `max-idle 8`, and `max-wait -1`. Lettuce connections are thread-safe and shared, so a pool is mainly for blocking commands (`BLPOP` and friends) or mixed Pub/Sub connections. `timeout` is the command timeout and `connect-timeout` is the TCP connect timeout. Align them with the layered timeout budget in [Timeout & Connection Pool Design in Practice](/en/posts/timeout-and-connection-pool-design/).

### 5.3 Topology refresh — what changed in Lettuce 7

When a cluster client's slot map goes stale it collects `MOVED` redirects until it refreshes. Lettuce's `ClusterTopologyRefreshOptions` has two kinds of refresh.

- **Periodic**: disabled by default (`DEFAULT_PERIODIC_REFRESH_ENABLED = false`). When enabled the default period is 60 seconds, and Spring sets it with `spring.data.redis.lettuce.cluster.refresh.period`.
- **Adaptive**: reacts to four triggers — `MOVED_REDIRECT`, `ASK_REDIRECT`, `PERSISTENT_RECONNECTS`, and `UNCOVERED_SLOT`. **Since Lettuce 7.0 all triggers are on by default**, and the rate-limit window (`adaptiveRefreshTriggersTimeout`) defaults to 5 seconds. The "disabled by default" wording from Lettuce 6.x docs and `enableAllAdaptiveRefreshTriggers()` no longer apply (the method is deprecated since 7.0 and has no effect).

Spring Boot 4.2.1 auto-configuration exposes only `spring.data.redis.lettuce.cluster.refresh.period` and `dynamic-refresh-sources` (default `true`). The `...cluster.refresh.adaptive` property that older Boot docs and examples mention is not in 4.2.1's `DataRedisProperties`. To change the rate-limit window or disable a trigger, set `ClusterTopologyRefreshOptions` through a `LettuceClientOptionsBuilderCustomizer`. `ClusterClientOptions` defaults are `maxRedirects 5`, `validateClusterNodeMembership false`, and `dynamicRefreshSources true`.

```java
@Configuration
class RedisClusterClientConfig {

  @Bean
  LettuceClientOptionsBuilderCustomizer clusterClientOptions() {
    return builder -> {
      if (builder instanceof ClusterClientOptions.Builder cluster) {
        cluster.topologyRefreshOptions(ClusterTopologyRefreshOptions.builder()
                .enablePeriodicRefresh(Duration.ofSeconds(30))
                .adaptiveRefreshTriggersTimeout(Duration.ofSeconds(15))
                .dynamicRefreshSources(true)
                .build())
            .maxRedirects(5);
      }
      builder.socketOptions(SocketOptions.builder()
              .connectTimeout(Duration.ofSeconds(2))
              .keepAlive(KeepAliveOptions.builder()
                  .enable()
                  .idle(Duration.ofSeconds(30))
                  .interval(Duration.ofSeconds(10))
                  .count(3)
                  .build())
              .tcpUserTimeout(TcpUserTimeoutOptions.builder()
                  .enable()
                  .tcpUserTimeout(Duration.ofSeconds(30))
                  .build())
              .build())
          .timeoutOptions(TimeoutOptions.enabled(Duration.ofSeconds(5)));
    };
  }
}
```

### 5.4 SocketOptions and timeouts — the trap that overwrites Boot's settings

Lettuce `SocketOptions` defaults are `connectTimeout 10s`, TCP keepalive on (idle 13s, interval 13s, count 3), `tcpUserTimeout` off (its default duration is idle + interval × count = 52s), and `tcpNoDelay true`. `tcpUserTimeout` is how long the kernel keeps retransmitting to a peer that stopped acknowledging before it drops the connection; behind NAT and load balancers, keepalive alone sometimes lets idle connections get cut first, so enable both.

The trap is Boot's handling of `connect-timeout`. When `spring.data.redis.connect-timeout` is set, Boot builds `SocketOptions.builder().connectTimeout(...).build()` and **replaces SocketOptions as a whole**. So the property alone leaves the keepalive default (true) and `tcpUserTimeout` off, and a customizer that rebuilds `SocketOptions` must include `connectTimeout` itself. Customizers run after Boot's own settings, so the last value set wins. Command timeout comes from `spring.data.redis.timeout` into `commandTimeout` (Lettuce's default 60s when unset), and Boot always turns on `TimeoutOptions.enabled()`. The `shutdown-timeout` default is 100ms.

| Layer | Boot/Lettuce setting | Default | Practical value |
|---|---|---|---|
| TCP connect | `spring.data.redis.connect-timeout` | 10s | 1 to 3s so a dead node or LB fails fast |
| TCP keepalive | `SocketOptions.keepAlive` | on (13s/13s/3) | Keep on, shorter than the LB idle timeout |
| TCP user timeout | `SocketOptions.tcpUserTimeout` | off | On, 20 to 30s, so the kernel clears dead connections |
| Command timeout | `spring.data.redis.timeout` | Lettuce 60s | 1 to 2s, below the upstream HTTP timeout |
| Topology refresh | `lettuce.cluster.refresh.period` | disabled | 30s periodic plus the default adaptive triggers |
| Shutdown wait | `lettuce.shutdown-timeout` | 100ms | 100 to 500ms |

### 5.5 ReadFrom.REPLICA_PREFERRED and freshness

`spring.data.redis.lettuce.read-from: replica-preferred` reads from a replica first and falls back to the master when no replica is available (Boot normalizes the value to `REPLICA_PREFERRED`). `replica` reads replicas only, `any-replica` any replica only, `master-preferred` the master first and a replica only when the master is down, and `nearest` the node with the lowest measured latency at topology discovery. Writes always go to the master regardless of the setting.

The price is freshness. Lettuce does not check replication lag, so a read from a replica right after a write to the master can return the old value. Read-after-write flows, locks and counters that need the latest value, and reads inside `@Transactional` should stay on `MASTER` or be separated from replica reads. The right use is when nodes span availability zones and reads dominate: replica reads cut read latency and master load.

### 5.6 Connection warm-up and readiness

A Lettuce `ClusterClient` does not load the full topology until the first command. If the first traffic after a deploy carries topology discovery and connection setup, p99 spikes. Right after startup, load the node list through `RedisClusterConnection` to fill the topology and send `PING` to each master.

```java
@Component
class RedisClusterWarmup implements ApplicationRunner {

  private final RedisConnectionFactory connectionFactory;

  RedisClusterWarmup(RedisConnectionFactory connectionFactory) {
    this.connectionFactory = connectionFactory;
  }

  @Override
  public void run(ApplicationArguments args) {
    RedisClusterConnection cluster = connectionFactory.getClusterConnection();
    try (cluster) {
      for (RedisClusterNode node : cluster.clusterGetNodes()) {
        if (node.isMaster()) {
          cluster.ping(node);
        }
      }
    }
  }
}
```

For readiness, Actuator's `RedisHealthIndicator` sends `INFO` to a node. On `cluster_state:fail` or lost majority the health goes down and Kubernetes can pull traffic. It only sees the node it connects to, though, so watch cluster state alongside it with `CLUSTER INFO` metrics.

### 5.7 Common client traps

- **`CROSSSLOT`**: Spring Data Redis multi-key operations, `@Cacheable` with several keys, and `RedisTemplate.execute` pipelines fail when they cross slots. Align hash tags or split the operation per key.
- **`RENAME` and `COPY` across slots**: 4.2.1 fixes TTL preservation for cross-slot `RENAME`. On older versions, avoid renaming across slots.
- **`RedisClusterConnection` by node**: writes route to the master automatically, but calling a specific `RedisClusterNode` means handling routing yourself.
- **`database` setting**: do not set `spring.data.redis.database` to a non-zero value with Cluster (`SELECT` is not allowed).
- **Refresh storms**: adaptive refresh queries the topology on each trigger; setting `adaptiveRefreshTriggersTimeout` too low makes every client hit `CLUSTER SHARDS` at once when the cluster wobbles.

## 6. Failure Playbook and Checklist

### 6.1 Common failures and responses

| Symptom | Usual cause | Response |
|---|---|---|
| `CROSSSLOT` error | Multi-key, Lua, or transaction keys in different slots | Apply hash tags, split commands, check slots with `CLUSTER KEYSLOT` |
| `MOVED` keeps arriving | Stale topology map, adaptive or periodic refresh off | Set `spring.data.redis.lettuce.cluster.refresh.period`, check the customizer |
| `TRYAGAIN` during resharding | Multi-key command hits a migrating slot | Retry with short backoff, consider atomic migration (`CLUSTER MIGRATION`, `CLUSTER MIGRATESLOTS`) |
| `CLUSTERDOWN` | Unassigned slots, lost majority, `cluster_state:fail` | Check `CLUSTER INFO` and `CLUSTER NODES`, replica promotion, `cluster-require-full-coverage` |
| Server OOMKilled after BGSAVE | CoW left out of the memory budget | Limit ≥ data + CoW peak, `vm.overcommit_memory=1`, THP `never` |
| `fork: Cannot allocate memory` | `overcommit_memory=0`, low free memory | `vm.overcommit_memory=1`, lower `maxmemory` |
| Replicas keep disconnecting and full-syncing | `client-output-buffer-limit` exceeded, backlog too small, big keys | Raise buffer and `repl-backlog-size`, split big keys |
| Restarted node rejoins as an empty master | No persistent volume or AOF, weak recovery procedure | PV and `appendonly yes`, isolate empty nodes, `cluster-replica-no-failover if-empty` |

### 6.2 A 12-item practical checklist

- [ ] Sized data and write throughput against a single node, and documented why Sentinel or Cluster was chosen.
- [ ] On Sentinel, applied the December security patches (Sentinel hello config injection) first.
- [ ] Three or more masters (3+3 in production), both ports open between nodes, and no NAT.
- [ ] Cluster bus isolated on a private network; `tls-cluster` or `cluster-bus-port-protected-mode yes` (Redis 8.6.7+) considered.
- [ ] Hash tags decided for multi-key and Lua keys, with enough cardinality that the tag is not a hot slot.
- [ ] `cluster-node-timeout` is above the application's p99.9 latency and GC pause time.
- [ ] Trade-offs of `cluster-require-full-coverage`, `min-replicas-to-write`, and `cluster-replica-validity-factor` settled, with strong consistency backed by store constraints.
- [ ] `vm.overcommit_memory=1`, THP `never`, swap off (or low swappiness), file descriptors and `somaxconn` set.
- [ ] Memory limit = `maxmemory` + CoW peak + backlog, buffers, fragmentation; `current_cow_peak`, `rdb_last_cow_size`, `rdb_last_bgsave_status` monitored.
- [ ] `repl-backlog-size` sized as write rate × max disconnect time; `client-output-buffer-limit` and `maxmemory-clients` tuned.
- [ ] Big keys split, `UNLINK`/`HSCAN`/`HEXPIRE` applied, hot keys reviewed periodically with slot stats or `HOTKEYS`.
- [ ] On Spring Boot 4.2.1+, topology refresh, `SocketOptions` (keepalive, tcpUserTimeout), and timeouts are explicit; startup warm-up and empty-node blocking procedures exist.

### 6.3 Related posts

- [Redis Cache Design in Practice: Consistency, Stampede Prevention, and Spring Data Redis 4 Traps](/en/posts/redis-cache-design/)
- [Distributed Locks in Practice — Redis SET NX, Redisson Watchdog, and Fencing Tokens](/en/posts/distributed-lock-design/)
- [Timeout & Connection Pool Design in Practice — Layered Timeouts and HikariCP Sizing](/en/posts/timeout-and-connection-pool-design/)
- [API Rate Limiting in Practice — Token Bucket, Sliding Window, GCRA, and Redis Lua](/en/posts/api-rate-limiting-design/)
- [Kubernetes Probes & Resource Limits in Practice: Liveness, Readiness, Startup, CPU Throttling, OOMKilled & Spring Boot 4](/en/posts/k8s-probes-and-resources-design/)
- [SLO & Alerting in Production — Error Budget, Multi-Burn-Rate, Prometheus 3.17, and Alertmanager](/en/posts/slo-alerting-burn-rate-alertmanager-design/)

---

The point of running a cluster is not "several Redis servers" but **knowing where slots, replication, and memory break, and placing settings and alerts there in advance**. Pin multi-key operations to one slot with hash tags, understand the limits of `cluster-node-timeout` and `min-replicas-to-write`, put CoW into the memory budget, and make Lettuce 7's defaults and `SocketOptions` explicit — then Cluster becomes a tool for scaling instead of a source of outages.
