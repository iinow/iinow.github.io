---
layout: post
title: "Redis Cluster 与 Valkey 运维实战设计：Sentinel 对比、Hash Slot、CoW 内存与 Lettuce 配置"
summary: "以 Redis 8.12.2 与 Valkey 9.2.2 为基准，梳理 Sentinel 与 Cluster 选型、16,384 哈希槽与在线迁移、异步复制的写入丢失窗口、fork CoW 内存与 forkless，以及 Lettuce 7.8 配置。"
image: /img/og/redis-cluster-valkey-production-design-zh.png
image_alt: "Redis Cluster 与 Valkey 运维实战设计：Sentinel 对比、Hash Slot、CoW 内存与 Lettuce 配置"
category: 开发
lang: zh
ref: redis-cluster-valkey-production-design
permalink: /zh/posts/redis-cluster-valkey-production-design/
---

<dl class="facts">
  <div><dt>Redis</dt><dd class="long">8.12.2</dd></div>
  <div><dt>Valkey</dt><dd class="long">9.2.2</dd></div>
  <div><dt>哈希槽</dt><dd class="long">16,384</dd></div>
  <div><dt>node-timeout</dt><dd class="long">15,000<small>ms</small></dd></div>
</dl>

当缓存、会话、分布式锁、限流器都挤在一个 Redis 实例上时，会撞上两堵墙：内存和写入吞吐被锁在单个节点，而这个节点一挂，整个服务也跟着停。通常有三个选择：用 Sentinel 守住一个主节点；用 Redis Cluster（或 Valkey Cluster）把 16,384 个哈希槽分到多个主节点，把数据和负载拆开；或者数据还能塞进单节点时先继续用单个实例。

一旦选择 Cluster，运维的性质就变了。多键命令和 Lua 脚本只能在同一个槽内工作，客户端必须跟随 `MOVED`、`ASK` 重定向并刷新拓扑，写入以异步复制传播，故障切换时已确认的写入可能丢失。而且每次 BGSAVE 或 AOF 重写都会 fork 出一个子进程，Copy-on-Write 内存最多能涨到数据量的两倍，只对齐 `maxmemory` 会让容器被 OOMKilled 杀掉。

截至 2026 年 12 月，Redis Open Source 最新为 `8.12.2`（2026-12-08，SECURITY），Valkey 最新为 `9.2.2`（2026-12-09，SECURITY）。两个项目都在 12 月前两周密集发布了安全补丁，而且都包含**通过 Sentinel hello 消息的配置注入**漏洞。Valkey 9.2 新增了不调用 `fork()` 即可完成 RDB 保存和全量同步的 **forkless operations**，Redis 8.4 新增了原子槽迁移（`CLUSTER MIGRATION`），在线迁移和内存运维的方式也在逐步变化。

本文以 **Redis Open Source 8.12.2、Valkey 9.2.2、Spring Boot 4.2.1 / Spring Data Redis 4.2.1 / Lettuce 7.8.0** 为基准，分六章梳理把集群上生产之前需要定下来的设计。

1. Redis 与 Valkey 的现状，以及 Standalone、Sentinel、Cluster 的选型
2. 16,384 个哈希槽——Hash Tag、`CROSSSLOT`、`MOVED` 与 `ASK`、无中断迁移
3. 写入安全性与 Split-Brain——`cluster-node-timeout`、`cluster-require-full-coverage`、`min-replicas-to-write`
4. CoW 内存与 Linux 调优、Valkey 9.2 Forkless、Hot Key 与 Big Key
5. Spring Boot 4.2 · Lettuce 7.8 实战配置——拓扑刷新、`SocketOptions`、预热、`ReadFrom`
6. 故障应对与 12 项检查清单

## 1. Redis 与 Valkey，以及 Standalone、Sentinel、Cluster 的选型

### 1.1 2026 年 12 月的版本与安全补丁

Redis Open Source 在 2026 年沿着 8.2 → 8.4 → 8.6 → 8.8 → 8.10 → 8.12 快速增加小版本线，现在六条线（8.2、8.4、8.6、8.8、8.10、8.12）并行打补丁。`8.12.0` 于 2026-11-22 发布，`8.6.0` 于 2026-02-10 发布。最近的补丁如下。

| 日期 | 版本 | 修复内容 |
|---|---|---|
| 2026-12-08 | `8.12.2`（SECURITY） | `SCRIPT DEBUG` 的 I/O 绑定到全局连接而不是正在执行的客户端，可能导致跨 ACL 用户访问和 use-after-free；Sentinel hello 中的 run ID 和地址未加引号写入 `sentinel.conf`，可导致配置注入；ACL 用户被删除或认证被撤销后，仍在 `MULTI`/`EXEC` 队列中或被解除阻塞的命令以 `default` 用户执行；Vector Sets 中深层嵌套 JSON 导致服务器崩溃 |
| 2026-12-08 | `8.10.5`、`8.8.6`、`8.6.10`、`8.4.10`、`8.2.13`（SECURITY） | 上述 ACL 删除/撤销后的权限问题 |
| 2026-12-04 | `8.12.1`、`8.10.4`、`8.8.5`、`8.6.9`、`8.4.9`、`8.2.12`（HIGH） | `#16307` 启用 TLS 时，连接数超过 1,024 后事件循环越界读导致 TLS 握手挂起。`8.10.4` 还包含 `#16153`：开启 `key-memory-histograms` 或 `cluster-slot-stats-enabled` 时，对同一键执行 `ZRANGESTORE` 可能触发 use-after-free |
| 2026-10-26 | `8.4.8` 等 | 集群模式下通过集群总线传播超过 4GB 的 `PUBLISH`/`SPUBLISH` 时堆缓冲区溢出 |

Valkey 以 BSD-3-Clause 许可在 Linux Foundation 下开发，`9.2.0` 发布于 2026-11-18，`9.2.1` 于 11-26，`9.2.2` 于 2026-12-09。`9.2.2`（SECURITY）修复了 CVE-2026-125939 至 125947 共八项：脚本调试器的 use-after-free 与堆溢出；`RESTORE` 加载含重复过期字段的哈希时的 use-after-free；参数超过 4GiB 时 `FUNCTION RESTORE` 参数分割器的堆缓冲区溢出；**Sentinel hello 泄露主节点密码并把监控目标重定向到攻击者地址，以及 hello 主机名中的换行导致配置注入**；`HSETEX` 字段数整数溢出；`CLUSTER REPLICATE NO ONE` 后 Lua 状态的 use-after-free。同日还发布了 `9.1.5`、`9.0.9`、`8.1.13`、`8.0.14`、`7.2.17`。

两个项目在同一周修复了 Sentinel hello 配置注入，这对运维很重要。如果还在用 Sentinel，不管要不要迁到 Cluster，都应当**最先**打上这个补丁。

### 1.2 Redis 8.6 与 Valkey 9.2 中对运维有用的变化

- **Redis 8.6（8.6.0，2026-02-10）**：Stream `XADD` 幂等（`IDMP`/`IDMPAUTO`，以及默认值 `stream-idmp-duration`、`stream-idmp-maxsize`）；新的淘汰策略 `volatile-lrm`、`allkeys-lrm`（least recently modified）；热键检测命令 `HOTKEYS`；TLS 证书 CN 自动映射到 ACL 用户的 `tls-auth-clients-user`（默认 `off`）；开启按槽资源统计的 `cluster-slot-stats-enabled`（`cpu`、`net`、`mem`，`mem` 只能在启动时开启）；按数据类型的内存直方图 `key-memory-histograms`；无盘复制关闭 RDB 压缩（`#14575`）；`repl-diskless-load` 的 `flushdb` 选项（`#14596`）。`8.6.7`（2026-09-17）新增 `cluster-bus-port-protected-mode`（默认 `no`；设为 `yes` 时未用 `tls-cluster` 认证总线的节点拒绝启动），总线端口未认证时会输出启动警告。
- **Redis 8.4.0**：原子槽迁移 `CLUSTER MIGRATION`（`IMPORT`、`STATUS`、`CANCEL`）。Redis 8.2.0 增加了按槽统计命令 `CLUSTER SLOT-STATS`。
- **Valkey 9.0**：原子槽迁移 `CLUSTER MIGRATESLOTS`、`CLUSTER GETSLOTMIGRATIONS`、`CLUSTER CANCELSLOTMIGRATIONS`。
- **Valkey 9.2（9.2.0，2026-11-18）**：forkless save 与 forkless full sync；服务端热键检测（`hotkeys-top-k` 与 `HOTKEYS GET`/`RESET`）；RDB 压缩 `rdbcompression lz4`、Zstd；复制流 LZ4 压缩（`repl-compression`，按副本协商）；复制延迟时减缓写入而不是断开副本的 `repl-throttling-enabled`；为管理连接预留槽位的 `priority-subnets`、`maxclients-reserved`；自动故障切换中决定副本优先级的 `cluster-replica-priority`；防止从未收到数据的副本参与故障切换的 `cluster-replica-no-failover if-empty`；集群总线入站包 16MB 上限（Pub/Sub 和模块消息除外）；后台线程保存 `nodes.conf` 的 `cluster-config-save-behavior` best-effort 模式。

### 1.3 Standalone、Sentinel、Cluster 对比

| 项目 | Standalone | Sentinel | Cluster |
|---|---|---|---|
| 分片与扩展 | 无（单节点） | 无（单个主节点） | 16,384 个槽分给多个主节点 |
| 故障切换 | 无 | Sentinel 达到 quorum 投票晋升副本 | 主节点多数票晋升副本 |
| 最小部署 | 1 个节点 | 1 主 + 1 副本 + 3 个 Sentinel（奇数） | 推荐 3 主 + 3 副本 |
| 客户端 | 普通连接 | 向 Sentinel 查询主节点地址 | 集群感知（`MOVED`、`ASK`、拓扑刷新） |
| 多键与 Lua | 无限制 | 无限制 | 仅同槽（Hash Tag），仅 DB 0（不支持 `SELECT`） |
| 运维负担 | 低 | 中 | 高（迁移、槽统计、节点更换） |
| Spring Boot 配置 | `spring.data.redis.host` | `spring.data.redis.sentinel.master`、`nodes` | `spring.data.redis.cluster.nodes` |
| 适用场景 | 开发、小规模、数据能放进单节点 | 读扩展与高可用，数据能放进单节点 | 大数据量、高写入吞吐、高可用 |

### 1.4 Sentinel 的工作方式与局限

Sentinel 监控主节点、副本和其他 Sentinel，在 `down-after-milliseconds`（默认 30,000ms）内没有响应的节点被标记为主观下线（SDOWN）；达到 `quorum` 个 Sentinel 同意后升级为客观下线（ODOWN）。随后 Sentinel 之间以多数票选出执行故障切换的 leader，按 `replica-priority` 等规则选出一个副本晋升为主节点，并用 `+switch-master` 的 Pub/Sub 事件通知。应用配置 `spring.data.redis.sentinel.master` 和 `spring.data.redis.sentinel.nodes`，Lettuce 会向 Sentinel 查询主节点地址，并在故障切换后跟随新地址。

局限很明确：**写入和数据集大小都被锁在单个主节点上，没有分片。** Sentinel 不是代理，客户端必须理解 Sentinel；复制是异步的，所以故障切换瞬间主节点已确认的写入可能丢失。当数据能放进单节点内存、目标是读扩展和高可用时，Sentinel 比 Cluster 更简单、故障半径也更小。Spring Boot 还支持用 `spring.data.redis.masterreplica.nodes` 直接指定主从节点，不经过 Sentinel。

### 1.5 Cluster 的基本结构

集群节点开两个 TCP 端口：面向客户端的数据端口（例如 6379）和**集群总线端口**（数据端口加 10000，例如 16379，可用 `cluster-port` 修改）。总线承载节点间的故障检测、配置传播、故障切换投票和槽迁移，因此每个节点上两个端口都要对所有节点和客户端可达。NAT 改写地址或端口的环境（普通 Docker 端口映射）不被支持，需要 host 网络模式。

最小可用配置是 3 个主节点，生产推荐**3 主 + 3 副本共 6 个节点**。故障切换需要主节点的多数票，所以只有 2 个主节点时，挂一个就失去多数，自动故障切换无从谈起。每个节点在 `nodes.conf`（`cluster-config-file`）中保存集群状态，这个文件不要手工编辑。客户端通过 `CLUSTER SHARDS` 获取并缓存槽与节点的映射（`CLUSTER SLOTS` 已弃用）。节点对外宣告的地址由 `cluster-preferred-endpoint-type` 决定，默认是 `ip`。从副本读取需要客户端发送 `READONLY`，代价是可能读到滞后的数据。Cluster 只支持数据库 0，不允许 `SELECT`。

### 1.6 部署形态的选择

```mermaid
flowchart TB
  Q["数据量与写入吞吐<br/>能放进单个节点吗？"]
  Q -->|"能"| HA{"需要高可用吗？"}
  Q -->|"不能"| C{"需要分片吗？"}
  HA -->|"不需要"| S["Standalone<br/>最简单 · 单点"]
  HA -->|"需要"| SE["Sentinel<br/>1 主 + 副本<br/>+ 3 个哨兵"]
  C -->|"不需要"| SE
  C -->|"需要"| CL["Redis/Valkey Cluster<br/>16,384 槽<br/>3 个以上主节点"]
  CL --> CL1["集群感知客户端<br/>MOVED·ASK<br/>同槽多键"]
```

## 2. 16,384 个哈希槽与无中断迁移

### 2.1 哈希槽的计算

Cluster 不使用一致性哈希，而是把每个键映射到**哈希槽**。槽共 16,384 个，公式很简单。

```
HASH_SLOT = CRC16(key) mod 16384
```

CRC16 是 XMODEM（ZMODEM、CRC-16/ACORN）变体：多项式 `0x1021`，初值 `0x0000`，输入输出均不反转，XOR 常量 `0x0000`，`"123456789"` 的输出为 `0x31C3`。16 位中只使用 14 位，所以对 16384 取模。`CLUSTER KEYSLOT user:1000` 可以直接查出键所在的槽。槽的所有权只在主节点，副本只是代替主节点提供读服务。

### 2.2 用 Hash Tag 把键固定到同一个槽

键里出现 `{...}` 模式时，只对括号内的字符串做哈希。规则很精确：键里有一个 `{`，它**右边有一个 `}`**，并且第一个 `{` 和第一个 `}` 之间有**至少一个字符**，才哈希中间的字符串；否则哈希整个键。

| 键 | 被哈希的部分 | 说明 |
|---|---|---|
| `user:{1000}:profile` | `1000` | 与 `user:{1000}:account` 同槽 |
| `{user1000}.following` | `user1000` | 与 `{user1000}.followers` 同槽 |
| `foo{}{bar}` | 整个键 `foo{}{bar}` | 第一个 `{` 与 `}` 之间为空，不算 tag |
| `foo{` + `{bar` + `}}zap` | `{bar` | 从第一个 `{` 到第一个 `}` |

因此可以像 `MSET {user:1000}.name Angela {user:1000}.surname White` 这样把多键命令放进一个槽。反过来，**Hash Tag 取得太粗就会形成热槽。** 如果把所有订单键都包成 `{orders}:...`，全部流量会挤进 16,384 分之一的一个槽，只把一个主节点打热。tag 要像 `{user:1000}` 那样有足够的基数，只用于必须同槽的键组（例如限流器的计数器和元数据键）。

### 2.3 CROSSSLOT——多键命令失效的地方

在 Cluster 中，多键命令、事务和 Lua 脚本涉及的所有键必须在同一个槽。如果 `MGET`/`MSET`、`SUNION`/`SINTER`、`ZUNIONSTORE`、`PFMERGE`、`RENAME`/`COPY`、`EVAL`/`EVALSHA`、`MULTI`/`EXEC` 触及不同槽的键，服务器会以 `-CROSSSLOT Keys in request don't hash to the same slot` 拒绝。Valkey 9.2 中涉及多键的条件 `EXEC`（`IFEQ`/`IFNE`/`NX`/`XX`）同样受此约束。

有三种解法：① 给键加共同的 Hash Tag，落到同一个槽；② 把多键命令拆成单键命令，在客户端组合；③ 用 Lua 脚本时，脚本触及的每个键都加同一个 tag。这与 [API 限流实战设计](/zh/posts/api-rate-limiting-design/) 中 Token Bucket 计数器和元数据键共用哈希 tag、[分布式锁实战设计](/zh/posts/distributed-lock-design/) 中锁键是单键因而不受约束的内容一脉相承。

### 2.4 MOVED 与 ASK，以及 TRYAGAIN

| 重定向 | 何时出现 | 客户端该做什么 |
|---|---|---|
| `MOVED <slot> <host:port>` | 槽的所有权永久转到其他节点（故障切换、迁移完成） | 更新槽到节点的映射，把命令重发到目标节点 |
| `ASK <slot> <host:port>` | 槽正在迁移，这个键已在目标节点 | 不更新映射，向目标节点发送 `ASKING` 后再发一次命令 |
| `-TRYAGAIN` | 迁移中，多键命令的键分散在源和目标，或尚不存在 | 短暂退避后重试 |

`ASKING` 只对**紧接着的一条命令**生效。迁移期间，仍在源节点的键由源正常处理，已经迁走的键或不存在的键会收到指向目标的 `ASK`。如果客户端把 `ASK` 当成 `MOVED` 一样去刷新映射，整个迁移期间映射都会被反复冲刷。Lettuce 这类集群感知客户端在内部区分两者，并按 `ClusterClientOptions` 的 `maxRedirects`（默认 5）跟随重定向。

### 2.5 传统迁移与原子槽迁移

**传统方式（`CLUSTER SETSLOT`）**先在源节点把槽标为 `MIGRATING`、在目标节点标为 `IMPORTING`，再用 `MIGRATE` 逐个迁移键，最后向所有主节点传播 `NODE`。

```bash
# 准备把源 A(7000) 的槽 866 迁到目标 B(7001)
redis-cli -p 7000 CLUSTER SETSLOT 866 MIGRATING <B-node-id>
redis-cli -p 7001 CLUSTER SETSLOT 866 IMPORTING <A-node-id>

# 列出键并分批 MIGRATE（实际由 redis-cli --cluster reshard 代劳）
redis-cli -p 7000 CLUSTER GETKEYSINSLOT 866 100
redis-cli -p 7000 MIGRATE 127.0.0.1 7001 "" 0 5000 KEYS k1 k2 k3

# 迁移完成后通知所有主节点槽的归属
redis-cli -p 7000 CLUSTER SETSLOT 866 NODE <B-node-id>
redis-cli -p 7001 CLUSTER SETSLOT 866 NODE <B-node-id>
```

实际使用的是 `redis-cli --cluster reshard 127.0.0.1:7000 --cluster-from <id> --cluster-to <id> --cluster-slots 1000 --cluster-yes`、`--cluster rebalance`、`--cluster check`。这种方式在迁移中槽横跨源和目标，会出现 `ASK` 和 `TRYAGAIN`，多键命令可能短暂失败。

**原子槽迁移**消除了这个窗口。Redis 8.4 在目标节点用 `CLUSTER MIGRATION IMPORT <start> <end>` 启动，用 `CLUSTER MIGRATION STATUS`、`CANCEL` 管理。Valkey 9.0 向源节点发送 `CLUSTER MIGRATESLOTS SLOTSRANGE <start> <end> NODE <target-id>`，用 `CLUSTER GETSLOTMIGRATIONS` 查看进度。内部通过专门的迁移连接发送快照并追平期间变更，剩余差距低于阈值后源节点**短暂暂停写入**并移交槽的所有权。Redis 中这次暂停必须在 `cluster-slot-migration-write-pause-timeout`（默认 10,000ms）内完成，切换时机由 `cluster-slot-migration-handoff-max-lag-bytes`（默认 1mb）控制。Valkey 会把导入中的槽从目标节点的 `KEYS`、`SCAN`、`DBSIZE`、`FLUSHDB` 中隐藏，迁移期间执行 `FLUSHDB`/`FLUSHALL` 会使迁移失败。

两种方式**在生成快照时都会使用 `fork()`**。即使在 Valkey 9.2 中开启了 forkless，正在通过原子迁移接收槽的目标节点也会在迁移结束前回退到 `fork()`（`forkless_fallbacks_slot_import`）。

```mermaid
sequenceDiagram
  participant C as 客户端
  participant A as 源节点 A
  participant B as 目标节点 B
  C->>A: GET user:{1000}:profile
  A-->>C: ASK 866 10.0.0.12:6379
  C->>B: ASKING
  C->>B: GET user:{1000}:profile
  B-->>C: 返回结果
  A->>A: 其余键 MIGRATE 完成
  A-->>C: 之后请求返回 MOVED 866 10.0.0.12:6379
```

### 2.6 迁移的运维步骤与注意事项

- **先拆分大键。** `MIGRATE` 一次序列化一个键，几十 MB 的哈希或列表会卡住源节点事件循环，在原子迁移中还会拉长写入暂停。
- **在低峰期、分槽迁移。** `redis-cli --cluster reshard` 有 `--cluster-pipeline`（默认 10）可以调节在途键数量。
- **关注迁移中的内存。** 目标节点的复制缓冲区和源节点的集群链路发送缓冲区都会上涨。`cluster-link-sendbuf-limit` 默认是 `0`（无限制），需要时设上限。
- **查看进度与状态**用 `CLUSTER INFO`（`cluster_state:ok`、`cluster_slots_assigned:16384`、`cluster_size`）、`CLUSTER SHARDS`、`CLUSTER NODES` 和 `redis-cli --cluster check`。按槽看负载用 `CLUSTER SLOT-STATS ORDERBY CPU DESC LIMIT 10`。默认只记录 `key-count`，Redis 8.6 中开启 `cluster-slot-stats-enabled "cpu net"`（或 `mem`，`mem` 仅启动时）后才会积累 CPU、网络、内存统计。

## 3. 写入安全性与 Split-Brain

### 3.1 异步复制留下的写入丢失窗口

Redis Cluster 不保证强一致性。官方文档原话是：在某些条件下，可能丢失已向客户端确认的写入。主节点先向客户端返回 `OK`，再把写入传播给副本，所以如果主节点在传播前挂掉而副本被晋升，已确认的写入就消失了。窗口更大的是**分断中连着主节点的客户端向该主节点写入的数据**：多数派一侧晋升副本后，少数派主节点在分区期间收到的写入全部丢失。因此少数派主节点在 `cluster-node-timeout` 之后直接拒绝写入。

### 3.2 多数派分区与少数派分区

节点在 `cluster-node-timeout` 内无法与主节点多数派通信就进入故障状态；副本在同样时长内认为自己的主节点失效后发起投票，获得主节点多数同意即晋升。晋升通常在超时后 1~2 秒内完成。要记住两点：

- **多数派一侧也不是免费的。** 晋升前窗口内确认的写入仍可能丢失，而且晋升完成前该槽不会响应。
- **归来的旧主节点会丢掉数据。** 按“最后一次故障切换获胜”的原则，旧主节点重新加入后成为新主节点的副本，接受全量同步并清空自己的数据。如果恢复前还有客户端按旧路由表向它写入，那些写入也会丢失。

### 3.3 集群超时与安全相关配置

| 配置 | 默认值 | 含义与注意点 |
|---|---|---|
| `cluster-node-timeout` | `15000` ms | 超过这个时间无响应视为故障。太短会因 GC 停顿或网络抖动误触发故障切换。要高于应用的 p99.9 延迟和最大 GC 暂停时间 |
| `cluster-replica-validity-factor` | `10` | 副本断开超过 `node-timeout × factor + repl-ping-replica-period`（默认 10 秒）就不尝试故障切换。`0` 表示总是尝试 |
| `cluster-migration-barrier` | `1` | 多余副本向没有副本的主节点迁移时，原主节点要保留的最少副本数 |
| `cluster-allow-replica-migration` | `yes` | 允许多余副本自动迁移 |
| `cluster-require-full-coverage` | `yes` | 有槽无法服务时整个集群拒绝请求。见 3.4 |
| `cluster-allow-reads-when-down` | `no` | 处于故障状态（`cluster_state:fail`）的节点是否仍提供读。开启后可能读到不一致的数据 |
| `cluster-replica-no-failover` | `no` | 为 `yes` 时副本不参与自动故障切换。Valkey 9.2 还支持 `if-empty`（从未同步过的副本拒绝晋升） |
| `min-replicas-to-write`、`min-replicas-max-lag` | `0`、`10` 秒 | 在线副本少于 N 个或延迟超过 M 秒时主节点拒绝写入。`0` 表示关闭 |
| `repl-backlog-size` | `1mb` | 副本短暂断开后还能部分重同步的缓冲区。估算见 4.4 |
| `cluster-bus-port-protected-mode` | `no` | Redis 8.6.7+。设为 `yes` 时，未经 `tls-cluster` 认证总线的节点拒绝启动 |

### 3.4 cluster-require-full-coverage 与可用性

默认 `yes` 时，Cluster 只有**全部 16,384 个槽都能服务**才算正常（`cluster_state:ok`）。如果某个主节点挂掉却没有副本，或因为有效性条件无法晋升，未覆盖的槽会让整个集群以 `CLUSTERDOWN` 拒绝请求——数据明明还在，却变成全局故障。改成 `no` 后，有覆盖的槽照常服务，其余返回 `CLUSTERDOWN Hash slot not served`。可用性提高了，但 `SCAN`、`KEYS` 只能看到部分节点，涉及缺失槽的命令仍会失败。除非主节点只有 1~2 个、本来就不可能自动故障切换，否则保持默认的 `yes` 更一致。

### 3.5 min-replicas-to-write 与 WAIT、WAITAOF 的局限

设置 `min-replicas-to-write 1`、`min-replicas-max-lag 10` 后，主节点只有在至少一个副本在线且延迟不超过 10 秒时才接受写入。但文档说得清楚：这个配置**只是缩小写入丢失的窗口，不是强一致性保证**，因为副本在线并不意味着它已持久保存。

要按命令等待同步，可以用 `WAIT numreplicas timeout`（等 N 个副本确认）或 `WAITAOF numlocal numreplicas timeout`（等待本地和副本 AOF 的 fsync，Redis 7.0+）。两者都只针对那一条命令；在复杂故障中，数据更落后的副本仍可能通过多数票当选。如果一致性关系到钱或库存这种不可逆的东西，就别把最终判定交给 Redis：像 [分布式锁实战设计](/zh/posts/distributed-lock-design/) 中的 Fencing Token 那样，把最终判定放在存储的条件 UPDATE 或唯一约束上，Redis 只做前面的缓存与加速层。

### 3.6 故障切换、Split-Brain 与空数据集重启

- **手动故障切换**在副本上执行 `CLUSTER FAILOVER`。默认模式与主节点协调，等副本追平后短暂暂停写入再晋升，不丢数据。`FORCE` 用于主节点不可达；`TAKEOVER` 不经其他节点同意直接晋升，更落后的副本可能成为主节点，是最后手段。
- **Split-Brain** 表现为与多数派失去联系的节点在 `cluster-node-timeout` 内继续接收写入，之后转为拒绝。这个窗口要短，但超时要按真实的延迟与 GC 分布来设，避免抖动造成误故障切换。
- **空数据集重启**的节点最危险。Kubernetes 中主节点丢了 `emptyDir` 或卷后又起来时，节点 ID 和槽所有权还在，数据却是空的。副本做全量同步跟过去，这个槽的数据就被清掉了。使用 `appendonly yes` 和持久卷，并在数据为空的主节点重新加入前拦住它。Valkey 9.2 的 `cluster-replica-no-failover if-empty` 可以防止从未同步过的副本晋升，减少这类事故。容器内存上限与 OOMKilled 见 [Kubernetes 存活检查与 CPU 内存限制实战](/zh/posts/k8s-probes-and-resources-design/)。
- **集群总线安全**：没有 `tls-cluster yes` 时总线没有认证，能触及总线端口的主机就能尝试加入集群。总线端口只应对节点间私网开放，Redis 8.6.7+ 可考虑 `cluster-bus-port-protected-mode yes`。Valkey 9.2 把入站总线包限制在 16MB。

```mermaid
flowchart TB
  P["发生网络分区"] --> M{"能与主节点<br/>多数派通信吗？"}
  M -->|"能 · 多数派"| W["继续服务<br/>node-timeout 后副本晋升"]
  M -->|"不能 · 少数派"| R["node-timeout 后<br/>拒绝写入"]
  W --> F["晋升前窗口内的写入<br/>可能丢失<br/>旧主节点回归时全量同步"]
```

## 4. CoW 内存、Linux 调优、Valkey 9.2 Forkless、Hot Key

### 4.1 fork 与 Copy-on-Write

RDB 保存（`BGSAVE`）、AOF 重写、主节点到副本的无盘全量同步都会用 `fork()` 创建子进程。子进程复制父进程的页表、共享同一份物理内存；父进程在期间接收写入并修改页面时，只复制那一页（Copy-on-Write）。问题是保存时间越长、写入越分散，CoW 就越大，极端情况下数据会翻倍（最多 2×）。

`maxmemory` 是 Redis 管理的数据内存，fork 子进程的 CoW 内存不在这个计算内。如果容器内存上限等于 `maxmemory`，BGSAVE 一跑，RSS 超过上限，内核就以 OOMKilled 杀掉。`maxmemory` 和 `maxmemory-policy` 如何设定在 [Redis 缓存设计](/zh/posts/redis-cache-design/) 中讨论过，这里的关键是**上限 = 数据 + CoW 峰值 + 缓冲与碎片余量**。没有实测数据时，稳妥做法是把内存上限设成数据的 2 倍以上，或把 `maxmemory` 控制在上限的一半以下，并盯住 4.3 的 CoW 指标。

### 4.2 Linux 内核设置——overcommit_memory 与 THP

| 设置 | 推荐值 | 原因 |
|---|---|---|
| `vm.overcommit_memory` | `1` | 默认 `0`（启发式）下，无法预先保证 CoW 可能需要的虚拟内存，`fork: Cannot allocate memory` 会让保存失败。例如 3GB 数据集只剩 2GB 空闲 RAM 时，BGSAVE 一开始 fork 就被拒。`overcommit_memory` 为 0 时 Redis 会在日志中警告 |
| Transparent Huge Pages | `never` | 开启 THP 后 CoW 以 2MB 而非 4KB 为单位发生，内存膨胀快得多，还会出现延迟尖刺。在启动脚本中把 `/sys/kernel/mm/transparent_hugepage/enabled` 固定为 `never`（至少 `madvise`）。Redis 与 Valkey 默认 `disable-thp yes` 在进程级尝试关闭，但主机全局设置更可靠 |
| swap | 关闭，或 `vm.swappiness` 设为 `1` 左右 | 换页会让延迟不可预测。`overcommit_memory=1` 时没有 swap 也不会 fork 失败 |
| `ulimit -n`、`net.core.somaxconn` | `maxclients` 加余量、511 以上 | 撞上默认的 1,024 文件描述符会拒绝连接，`somaxconn` 太小会让连接队列溢出 |

### 4.3 观测 CoW——INFO persistence

CoW 难以预测，要看指标。`INFO persistence` 与 `INFO stats` 中需要关注：

| 字段 | 含义 |
|---|---|
| `rdb_last_cow_size` | 上一次 RDB 保存使用的 CoW 字节数 |
| `aof_last_cow_size` | 上一次 AOF 重写使用的 CoW 字节数 |
| `current_cow_size`、`current_cow_peak` | 正在进行的保存的当前 CoW 与峰值 |
| `current_cow_size_age`、`current_fork_perc` | 当前 CoW 采样的经过秒数与进度 |
| `latest_fork_usec`（`INFO stats`） | 最近一次 fork 耗时（微秒） |
| `rdb_last_bgsave_status`、`aof_last_bgrewrite_status` | `ok` 或 `err`。默认 `stop-writes-on-bgsave-error yes` 时，RDB 保存失败会连写入一起拒绝 |

当 `current_cow_peak` 接近节点空闲内存时告警，`rdb_last_bgsave_status:err` 立即升级处理。告警可以配合 [SLO 与 Alerting 实战设计](/zh/posts/slo-alerting-burn-rate-alertmanager-design/) 的预算告警一起看。

### 4.4 maxmemory、复制积压区与输出缓冲的估算

- **内存上限**：`上限 ≥ maxmemory + CoW 峰值 + 复制积压区 + 客户端输出缓冲 + 碎片（1.2~1.5）`。用容器时这个和必须落在 cgroup 上限内。超过 `maxmemory` 的行为（默认 `noeviction`，缓存用 `allkeys-lru` 等）按用途决定。
- **复制积压区**：`repl-backlog-size` 默认只有 `1mb`，偏小。按 **每秒写入字节数 × 预期最长断开时间 × 2 倍余量** 来设。例如每秒写 10MB、副本最长可能断开 60 秒，就是 600MB，留余量取 1GB。积压区不够时，断开的副本会回退到全量同步，那时又会 `fork()` 产生 CoW。完全没有副本时，积压区在 `repl-backlog-ttl`（默认 3600 秒）后释放。
- **副本输出缓冲区**：默认是 `client-output-buffer-limit replica 256mb 64mb 60`：超过 64MB 持续 60 秒触发软限制，超过 256MB 立即断开。断开又会全量同步，所以副本慢一点就可能陷入全量同步的死循环。普通客户端是 `normal 0 0 0` 无限制，接收大 `HGETALL` 结果的客户端可能把缓冲撑大，需要用 `maxmemory-clients`（默认 0，例如 `5%` 或 `1g`）做淘汰。
- **无盘复制**：默认 `repl-diskless-sync yes`，`repl-diskless-load` 默认 `disabled`。Redis 8.6 在无盘复制中关闭了 RDB 压缩（`#14575`），并新增 `repl-diskless-load flushdb`，加载前总是清空数据集。`swapdb` 模式在加载期间仍让已连接客户端看到旧数据，内存里会同时存在两份，需要更多余量。

### 4.5 Valkey 9.2 forkless save 与 full sync

Valkey 9.2 不调用 `fork()`，而是在进程内（后台线程）生成快照，完成 RDB 保存和向副本的全量同步。它用**写入短暂等待、延迟略升**的代价换掉了 CoW 带来的内存最多 2 倍膨胀。默认关闭。

- `forkless-infrastructure-enabled yes`——仅启动时可设，每个键多占 4 字节元数据。
- `forkless-policy prefer-forkless`——可在运行时从默认的 `require-fork` 切换，前提是基础设施开关已开。
- **回退条件**：加载了任意不支持 forkless 的模块（`forkless_fallbacks_module`）；节点正在通过原子槽迁移接收槽（`forkless_fallbacks_slot_import`）；副本低于 9.2、使用 `repl-diskless-load swapdb` 的无盘同步、或副本上的模块不支持（`forkless_fallbacks_missing_inband_repl`）；开启 `repl-compression`（`forkless_fallbacks_compression`）；只含函数的 RDB 请求（`forkless_fallbacks_exclude_data`）。这些情况都会回到 `fork()`。
- **取消**：`FLUSHDB` 会取消 forkless 保存（无盘全量同步时，只有被清空的数据库占键数一半以上才取消）。槽导入开始也会取消 forkless 全量同步。
- **对客户端的影响**：写入可能短暂等待，键越大几率和等待越久。512 字节以内的字符串值通常不受影响；读命令除了 `PFCOUNT` 这类内部会改数据的命令之外不会等待。因此**大键写入频繁的负载最吃亏**，拆分大集合几乎是启用 forkless 的前提。
- **仍然 fork 的操作**：AOF 重写与原子槽迁移。
- **观测**：`INFO persistence` 中的 `rdb_current_bgsave_type`（`fork`/`forkless`/`none`）、`rdb_last_bgsave_type`、`forkless_estimated_seconds_remaining`（-1 表示没有进行中），`INFO debug` 中的 `forkless_fallbacks_*` 计数器；服务器日志会记录每次保存与全量同步的方式和回退原因。

```mermaid
flowchart TB
  S["BGSAVE · AOF 重写<br/>全量同步"] --> D{"可用 forkless 吗？<br/>Valkey 9.2 prefer-forkless"}
  D -->|"可以"| FL["进程内快照<br/>写入短暂等待 · 无 CoW"]
  D -->|"不可以 · 回退"| FK["fork() + CoW<br/>内存最多 2 倍"]
  FK --> M{"有足够空闲 RAM 且<br/>overcommit_memory=1？"}
  M -->|"不足"| E["fork 失败 · 保存失败<br/>stop-writes-on-bgsave-error"]
  M -->|"充足"| O["监控 current_cow_peak"]
  FL --> O
```

### 4.6 Hot Key 与 Big Key 的检测和缓解

**检测工具**

- `redis-cli --hotkeys`：只在 LFU 策略（`allkeys-lfu`、`volatile-lfu`）下工作，否则报错。`redis-cli --bigkeys` 用 `SCAN` 找出各类型的最大键，`--memkeys` 显示每个键的内存。
- `MEMORY USAGE <key> SAMPLES 5`、`OBJECT ENCODING <key>`、`SLOWLOG GET`、`LATENCY LATEST` 查看单个键和延迟。
- Redis 8.6 的 `HOTKEYS`：用 `HOTKEYS START METRICS 2 CPU NET COUNT 10 DURATION 60 SAMPLE 10` 开始，`HOTKEYS GET` 取结果，`HOTKEYS STOP`、`HOTKEYS RESET` 清理会话（同一时间只能一个会话）。Valkey 9.2 设置 `hotkeys-top-k` 后用 `HOTKEYS GET`/`HOTKEYS RESET` 查看。
- 按槽看：`CLUSTER SLOT-STATS ORDERBY CPU DESC LIMIT 10`（Redis 8.6 中开启 `cluster-slot-stats-enabled "cpu net"` 才包含 CPU 和网络）。

**缓解**

- **打散热键**：把计数器拆到 `hot:{0}` 到 `hot:{9}` 等多个槽再汇总。不要用同一个哈希 tag 包起来，否则分散就白做了。
- **本地 L1 缓存**：读偏斜的键用 [Redis 缓存设计](/zh/posts/redis-cache-design/) 中 Caffeine L1 + Pub/Sub 失效的方式在应用内存里吸收。
- **用副本分担读**：用 5.5 的 `ReadFrom.REPLICA_PREFERRED` 把读交给副本。需要最新值时保持 `MASTER`。
- **拆分大键，不要整块读**：用 `HSCAN` 和范围读取代替 `HGETALL`、`SMEMBERS`、`LRANGE 0 -1`；删除用 `UNLINK`（异步释放）和 `lazyfree-lazy-user-del yes`。哈希字段级过期（`HEXPIRE`，7.4+）可以避免一个巨大哈希同时整体过期。
- **保护输出缓冲**：接收大结果的客户端用 `maxmemory-clients` 设上限。

## 5. Spring Boot 4.2 · Lettuce 7.8 实战配置

### 5.1 版本基准

截至 2026 年 12 月，最新为 Spring Boot `4.2.1`（2026-12-18）、Spring Data Redis `4.2.1`（2026-12-18），默认客户端 Lettuce 为 `7.8.0.RELEASE`，Jedis 为 `8.0.2`（Spring Boot `4.2.0` 发布于 2026-11-20，基于 Spring Framework 7.1 与 Spring Data 2026.1.0）。`4.2.1` 修复了 Cluster 中跨槽 `RENAME` 丢失 TTL 的问题（`#3476`、`#3481`、`#3483`）以及 `MIGRATE` 选项被忽略的 `#3467`，所以至少使用这个版本。`4.2.0` 还有一处变化值得记住：以前使用 `spring.data.redis.masterreplica.nodes` 时 `spring.data.redis.database` 会被悄悄忽略、只用 DB 0，现在会生效。Cluster 仍只支持 DB 0。

### 5.2 application.yml 示例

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

`pool` 只在类路径有 commons-pool2 时生效，不开启时 Lettuce 共享一条多路复用连接。池的默认值是 `max-active 8`、`max-idle 8`、`max-wait -1`。Lettuce 连接本身线程安全、可共享，只有在混用阻塞命令（`BLPOP` 等）或 Pub/Sub 连接时才值得单独开池。`timeout` 是命令超时，`connect-timeout` 是 TCP 连接超时。分层超时预算要与 [超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/) 对齐。

### 5.3 拓扑刷新——Lettuce 7 中改变的默认值

集群客户端的槽映射过期后就会不断收到 `MOVED`，直到刷新为止。Lettuce 的 `ClusterTopologyRefreshOptions` 有两类刷新。

- **定期刷新（periodic）**：默认关闭（`DEFAULT_PERIODIC_REFRESH_ENABLED = false`）。开启后默认周期 60 秒，用 `spring.data.redis.lettuce.cluster.refresh.period` 设置。
- **自适应刷新（adaptive）**：响应 `MOVED_REDIRECT`、`ASK_REDIRECT`、`PERSISTENT_RECONNECTS`、`UNCOVERED_SLOT` 四个触发器。**从 Lettuce 7.0 起所有触发器默认开启**，限速窗口（`adaptiveRefreshTriggersTimeout`）默认 5 秒。Lettuce 6.x 文档里“默认关闭”和 `enableAllAdaptiveRefreshTriggers()` 的说法已经过时（该方法自 7.0 起 deprecated，调用无效果）。

Spring Boot 4.2.1 的自动配置只暴露 `spring.data.redis.lettuce.cluster.refresh.period` 和 `dynamic-refresh-sources`（默认 `true`）。旧版 Boot 文档和示例中的 `...cluster.refresh.adaptive` 属性在 4.2.1 的 `DataRedisProperties` 中已不存在。要改限速窗口或触发器，需用 `LettuceClientOptionsBuilderCustomizer` 直接设置 `ClusterTopologyRefreshOptions`。`ClusterClientOptions` 的默认值是 `maxRedirects 5`、`validateClusterNodeMembership false`、`dynamicRefreshSources true`。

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

### 5.4 SocketOptions 与超时——覆盖 Boot 自动配置的陷阱

Lettuce `SocketOptions` 的默认值是 `connectTimeout 10 秒`、TCP keepalive 开启（idle 13 秒、interval 13 秒、count 3）、`tcpUserTimeout` 关闭（默认时长 idle + interval × count = 52 秒）、`tcpNoDelay true`。`tcpUserTimeout` 是对方宕机不再回 ACK 时，内核在多长时间后断开连接。在 NAT 和负载均衡后面，只靠 keepalive 有时会让空闲连接先被切断，所以要一起打开。

陷阱在 Boot 对 `connect-timeout` 的处理。设置了 `spring.data.redis.connect-timeout` 时，Boot 会用 `SocketOptions.builder().connectTimeout(...).build()` **整体替换 SocketOptions**。所以只写这个属性会保留 keepalive 默认值（true）和 `tcpUserTimeout` 关闭，反过来在 customizer 里重建 `SocketOptions` 时必须自己带上 `connectTimeout`。customizer 在 Boot 自身设置之后执行，最后设的值生效。命令超时由 `spring.data.redis.timeout` 写入 `commandTimeout`（不设时 Lettuce 默认 60 秒），Boot 始终开启 `TimeoutOptions.enabled()`。`shutdown-timeout` 默认 100ms。

| 层次 | Boot/Lettuce 设置 | 默认值 | 实践建议 |
|---|---|---|---|
| TCP 连接 | `spring.data.redis.connect-timeout` | 10 秒 | 1~3 秒，节点或 LB 故障时尽快切换 |
| TCP keepalive | `SocketOptions.keepAlive` | 开启（13s/13s/3） | 保持开启，短于 LB 的 idle timeout |
| TCP user timeout | `SocketOptions.tcpUserTimeout` | 关闭 | 开启并设 20~30 秒，让内核清理死连接 |
| 命令超时 | `spring.data.redis.timeout` | Lettuce 60 秒 | 1~2 秒，短于上游 HTTP 超时 |
| 拓扑刷新 | `lettuce.cluster.refresh.period` | 关闭 | 30 秒周期，保留 adaptive 默认值 |
| 关闭等待 | `lettuce.shutdown-timeout` | 100ms | 100~500ms |

### 5.5 ReadFrom.REPLICA_PREFERRED 与数据新鲜度

`spring.data.redis.lettuce.read-from: replica-preferred` 表示优先从副本读，没有副本时回退到主节点（Boot 会把值规范化为 `REPLICA_PREFERRED`）。`replica` 只读副本，`any-replica` 只读任意副本，`master-preferred` 优先主节点、主节点不可用时才读副本，`nearest` 选拓扑发现时测得延迟最低的节点。写命令无论怎么设置都走主节点。

代价是新鲜度。Lettuce 不检查副本的复制延迟，所以刚写完主节点就从副本读，可能读到旧值。写后立即读的流程、锁和计数器这类需要最新值的地方、`@Transactional` 内的读取，要么保持 `MASTER`，要么与副本读分开。节点跨可用区、读占比高时，用它来降低读延迟和主节点负载才是合适的。

### 5.6 连接预热与就绪检查

Lettuce 的 ClusterClient 在第一条命令到来之前不会加载完整拓扑。部署后第一批流量如果还要承担拓扑发现和连接建立，p99 就会飙升。启动后马上用 `RedisClusterConnection` 读取节点列表填充拓扑，并向各主节点发送 `PING`。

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

就绪状态（readiness）由 Actuator 的 `RedisHealthIndicator` 向节点发送 `INFO` 来确认。`cluster_state:fail` 或失去多数时健康检查变差，可以期待 Kubernetes 把流量摘走。不过它只看自己连上的那个节点，而不是全部节点，所以集群状态要配合 `CLUSTER INFO` 指标一起看。

### 5.7 常见客户端陷阱

- **`CROSSSLOT`**：Spring Data Redis 的多键操作、`@Cacheable` 的多个键、`RedisTemplate.execute` 的管道跨槽时都会失败。对齐 tag 或把操作拆到单个键。
- **`RENAME`、`COPY` 跨槽**：4.2.1 修复了跨槽 `RENAME` 的 TTL 保留。旧版本要避免跨槽改名。
- **直接用 `RedisClusterConnection` 指定节点**：写入会自动路由到主节点，但直接调用某个 `RedisClusterNode` 就得自己处理路由。
- **`database` 设置**：Cluster 中不要把 `spring.data.redis.database` 设为非 0（不支持 `SELECT`）。
- **刷新风暴**：自适应刷新在每个触发器都会重新拉拓扑；`adaptiveRefreshTriggersTimeout` 设得太低，集群抖动时所有客户端会同时打 `CLUSTER SHARDS`。

## 6. 故障应对与检查清单

### 6.1 常见故障与应对

| 症状 | 常见原因 | 应对 |
|---|---|---|
| `CROSSSLOT` 错误 | 多键、Lua、事务的键在不同槽 | 加 Hash Tag，拆分命令，用 `CLUSTER KEYSLOT` 确认 |
| 不断收到 `MOVED` | 拓扑映射过期，自适应或定期刷新关闭 | 设置 `spring.data.redis.lettuce.cluster.refresh.period`，检查 customizer |
| 迁移中出现 `TRYAGAIN` | 多键命令碰到迁移中的槽 | 短暂退避重试，考虑原子迁移（`CLUSTER MIGRATION`、`CLUSTER MIGRATESLOTS`） |
| `CLUSTERDOWN` | 槽未分配、失去主节点多数、`cluster_state:fail` | 查看 `CLUSTER INFO`、`CLUSTER NODES`，确认副本晋升，审视 `cluster-require-full-coverage` |
| BGSAVE 后服务器 OOMKilled | 内存上限没算 CoW | 上限 ≥ 数据 + CoW 峰值，`vm.overcommit_memory=1`，THP `never` |
| `fork: Cannot allocate memory` | `overcommit_memory=0`，空闲内存不足 | `vm.overcommit_memory=1`，下调 `maxmemory` |
| 副本反复断开并全量同步 | 超过 `client-output-buffer-limit`、积压区太小、大键 | 调大缓冲和 `repl-backlog-size`，拆分大键 |
| 重启后的节点以空数据回到主节点 | 没配持久卷或 AOF，恢复流程不完善 | PV 和 `appendonly yes`，隔离空节点后再恢复，`cluster-replica-no-failover if-empty` |

### 6.2 12 项实战检查清单

- [ ] 已计算数据量与写入吞吐能否放进单个节点，并记录了选 Sentinel 还是 Cluster 的理由。
- [ ] 用 Sentinel 的话，已最优先应用 12 月安全补丁（Sentinel hello 配置注入）。
- [ ] 主节点 3 个以上（生产 3+3），两个端口（数据、总线）在节点间放通，且不在 NAT 环境。
- [ ] 集群总线隔离在私网，已审视 `tls-cluster` 或 `cluster-bus-port-protected-mode yes`（Redis 8.6.7+）。
- [ ] 已确定多键与 Lua 的 Hash Tag，基数足以避免 tag 变成热槽。
- [ ] `cluster-node-timeout` 高于应用的 p99.9 延迟与 GC 暂停时间。
- [ ] 已权衡 `cluster-require-full-coverage`、`min-replicas-to-write`、`cluster-replica-validity-factor`，强一致性由存储约束兜底。
- [ ] 已设置 `vm.overcommit_memory=1`、THP `never`、关闭 swap（或低 swappiness）、文件描述符与 `somaxconn`。
- [ ] 内存上限按 `maxmemory` + CoW 峰值 + 积压区、缓冲、碎片估算，并监控 `current_cow_peak`、`rdb_last_cow_size`、`rdb_last_bgsave_status`。
- [ ] `repl-backlog-size` 按写入量 × 最长断开时间取值，调整了 `client-output-buffer-limit` 与 `maxmemory-clients`。
- [ ] 已拆分大键并应用 `UNLINK`、`HSCAN`、`HEXPIRE`，用 slot stats 或 `HOTKEYS` 定期检查热键。
- [ ] 在 Spring Boot 4.2.1+ 明确设置了拓扑刷新、`SocketOptions`（keepalive、tcpUserTimeout）与超时，并有启动预热和拦截空数据节点的流程。

### 6.3 相关文章

- [Redis缓存设计：Cache-Aside一致性与击穿防护、SpringDataRedis4陷阱](/zh/posts/redis-cache-design/)
- [分布式锁实战设计 — Redis SET NX、Redisson Watchdog 与 Fencing Token](/zh/posts/distributed-lock-design/)
- [超时与连接池实战设计：防止级联故障的分层超时与HikariCP调优](/zh/posts/timeout-and-connection-pool-design/)
- [API限流实战设计 — Token Bucket、Sliding Window、GCRA与Redis Lua](/zh/posts/api-rate-limiting-design/)
- [Kubernetes存活检查与CPU内存限制实战：Liveness、Readiness、Startup与OOMKilled](/zh/posts/k8s-probes-and-resources-design/)
- [SLO 与 Alerting 实战设计：错误预算、Multi-Burn-Rate、Prometheus 3.17 与 Alertmanager](/zh/posts/slo-alerting-burn-rate-alertmanager-design/)

---

集群运维的核心不是“起好几台 Redis”，而是**知道槽、复制和内存会在哪里出问题，并提前在那里放好配置和告警**。用 Hash Tag 把多键收进同一个槽，理解 `cluster-node-timeout` 与 `min-replicas-to-write` 的边界，把 CoW 计入内存预算，明确写出 Lettuce 7 的默认值和 `SocketOptions`，集群就会成为扩展的工具，而不是故障的来源。
