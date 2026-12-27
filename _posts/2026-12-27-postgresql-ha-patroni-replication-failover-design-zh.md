---
layout: post
title: "PostgreSQL高可用(HA)实战设计：Patroni5.0、etcd、同步复制、切换与双主防护"
summary: "在PostgreSQL流复制之上用Patroni 5.0.0和etcd 3.7.5设计自动故障切换：同步与仲裁复制、pg_rewind、watchdog与failsafe_mode、HAProxy路由，以及5.0升级清单。"
image: /img/og/postgresql-ha-patroni-replication-failover-design-zh.png
image_alt: "PostgreSQL高可用(HA)实战设计：Patroni5.0、etcd、同步复制、切换与双主防护"
category: 开发
lang: zh
ref: postgresql-ha-patroni-replication-failover-design
permalink: /zh/posts/postgresql-ha-patroni-replication-failover-design/
---

<dl class="facts">
  <div><dt>Patroni</dt><dd>5.0.0</dd></div>
  <div><dt>etcd</dt><dd>3.7.5</dd></div>
  <div><dt>默认 TTL</dt><dd>30<small>s</small></dd></div>
  <div><dt>Watchdog</dt><dd class="long">softdog</dd></div>
</dl>

起两台 PostgreSQL 看起来就像高可用了，但流复制只负责复制数据。备用节点是否活着、哪个节点该接收写入、主库挂掉后由谁提升、其余节点如何跟随新主、旧主回来时已经分叉的时间线怎么对齐——这些都不在复制本身里。把这些判断放到**基于共识的 leader 锁**上自动完成，把客户端流量导到安全的节点，并在最坏情况下停住写入，这才是一套 HA 设计。

本文的基准版本是 **Patroni 5.0.0**（2026-12-16）、维护线 **4.1.6 / 4.0.12**（2026-12-14）、**etcd v3.7.5 / v3.6.18 / v3.5.37**（2026-12-15），以及 **PostgreSQL 19**（2026-11-19）/ 18 / 17。Patroni 5.0.0 更改了不少运行行为——`synchronous_mode_strict` 去掉 `*` 回退、PG 17+ 的逻辑槽清理、`promoted` 角色显示、站点感知集群管理（`site`）、`manage_synchronized_standby_slots`——照抄 4.x 的示例可能会在没有任何警告的情况下得到不同结果。同一天发布的 etcd 3.7.5、3.6.18、3.5.37 修复了 RBAC 权限范围绕过和 rafthttp 超时缺失，即使 etcd 只给 Patroni 用也有充分的升级理由。

全文分六章：第 1 章说明为什么只靠复制不够以及整体架构；第 2 章设计流复制、同步与仲裁复制；第 3 章讲 Patroni + etcd 的 leader 选举、故障切换和 `pg_rewind` 重新加入；第 4 章讲 watchdog、fencing、`failsafe_mode` 与双主防护；第 5 章讲 REST API、HAProxy、PgBouncer 和 Kubernetes 探针；第 6 章给出 5.0 / etcd 3.7 升级清单和故障应对清单。备份与 PITR 见 [PostgreSQL 备份、PITR 与灾备](/zh/posts/postgresql-backup-pitr-dr-design/)，读写分离与复制延迟见 [DB 读写分离与 PgBouncer](/zh/posts/database-read-write-split-pgbouncer-design/)，逻辑槽与 CDC 见 [CDC、Debezium 与 PostgreSQL 逻辑复制](/zh/posts/cdc-debezium-postgresql-production-design/)，故障切换期间的隔离见 [事务隔离与 MVCC](/zh/posts/transaction-isolation-mvcc-design/)，连接池与超时见 [超时与连接池设计](/zh/posts/timeout-and-connection-pool-design/)。

1. 为什么只靠 PostgreSQL 复制不够——HA 栈的四层、故障模式、基准版本
2. Streaming Replication 与同步、异步、仲裁模式设计——`synchronous_commit`、`FIRST` 与 `ANY`、Patroni `synchronous_mode`、5.0 哨兵值
3. Patroni + etcd 共识、leader 选举与故障切换——时间参数默认值、DCS 键、时间线分叉与 `pg_rewind`
4. 双主（Split-Brain）防护——watchdog 时间预算、fencing、`failsafe_mode`、5.0 站点感知模式
5. 流量路由与运维配置——REST API 端点、HAProxy、PgBouncer、Kubernetes 探针
6. Patroni 5.0 与 etcd 3.7 升级清单，以及 12 项故障应对清单

## 1. 为什么只靠 PostgreSQL 复制不够

### 1.1 复制是数据面，可用性是决策面

PostgreSQL 物理流复制是优秀的数据面：主库发送 WAL，备库接收并重放。但复制本身没有一本记录“现在谁是主库”的账。两个节点都活着时谁接收写入、主库 10 秒不响应时该等还是立刻提升、被提升的节点是否真的拥有所有提交——这些都不在复制里决定。

Patroni 就是把这些判断自动化的组件。它作为代理运行在每个 PostgreSQL 节点旁边，更新 **etcd**（或 ZooKeeper、Consul、Kubernetes API）上的 leader 锁；leader 消失时提升 WAL 最靠前的候选；需要重新加入的旧 leader 用 `pg_rewind` 回退到公共点再作为备库接入。由于**leader 选举、提升、重新加入**都发生在共识存储的租约之上，任何时刻持有 leader 锁的节点只有一个。

```mermaid
flowchart TB
  APP["应用<br/>PgJDBC multi-host"] --> POOL["PgBouncer<br/>transaction pooling"]
  POOL --> HA["HAProxy<br/>primary / replica 分离"]
  HA -->|"写入 · GET /primary"| P1["PostgreSQL primary<br/>节点 A"]
  HA -->|"读取 · GET /replica?lag=1MB"| P2["PostgreSQL replica<br/>节点 B"]
  HA -->|"读取"| P3["PostgreSQL replica<br/>节点 C"]
  P1 -->|"WAL 流复制"| P2
  P1 -->|"WAL 流复制"| P3
  subgraph DCS["共识层 · etcd 3.7.5"]
    E1["etcd-1"]
    E2["etcd-2"]
    E3["etcd-3"]
  end
  PA1["Patroni 5.0.0<br/>节点 A"] -->|"租约续期 · CAS"| DCS
  PA2["Patroni 5.0.0<br/>节点 B"] --> DCS
  PA3["Patroni 5.0.0<br/>节点 C"] --> DCS
  PA1 -.->|"本地控制"| P1
  PA2 -.-> P2
  PA3 -.-> P3
  WD["Linux softdog<br/>/dev/watchdog"] -.->|"TTL 到期前强制重启"| P1
```

### 1.2 HA 栈的四层

| 层 | 职责 | 典型组件 | 缺少时的问题 |
|---|---|---|---|
| 数据面 | WAL 传输与重放、复制槽、同步确认 | PostgreSQL 19 流复制、`synchronous_standby_names` | 有备库也无法保证它拥有最新数据 |
| 共识面 | leader 锁、集群配置、同步候选列表 | etcd 3.7.5（或 ZooKeeper、Consul、K8s API） | 两个节点都声称自己是主库（双主） |
| 决策面 | 健康检查、选举、提升、重新加入、暴露路由状态 | Patroni 5.0.0 代理 + `patronictl` + REST API | 故障切换仍靠人工 |
| 数据路径 | 写走 leader，读走副本 | HAProxy、PgBouncer 1.26.2、Kubernetes Service | 流量到不了新主，写入故障拖长 |
| 内核 fencing | 在租约到期前确保旧 leader 停止 | Linux watchdog（`softdog`）、断电 fencing | Patroni 卡死或主机冻结时旧主继续提交 |

最后一行最常被漏掉。Patroni 正常运行时，续约失败会立刻降级 PostgreSQL。但如果 Patroni 进程被 OOM 杀掉、虚拟机被 hypervisor 暂停、或者 PostgreSQL 关闭耗时超过 `ttl`，降级就不会发生，与此同时另一个节点拿到锁开始接收写入。watchdog 就是为“软件没能及时停住”准备的最后一层。

### 1.3 各故障模式的防线

| 故障模式 | 检测 | 防护 | 残余风险 |
|---|---|---|---|
| 主库进程崩溃 | Patroni HA 循环、etcd leader 租约到期 | `ttl` 后自动故障切换 | 异步复制时丢失最近的提交 |
| 主库主机断电 | 租约到期 | 同上 | 同上 |
| 网络分区使主库与 etcd、备库隔离 | leader 锁续约失败（超过 `retry_timeout`） | 主库自行降级并重启，选出新 leader | 开启 `failsafe_mode` 时只有所有成员 REST 确认成功才保持 |
| 主机活着但 Patroni 停止或停滞 | 无人能检测 | watchdog 超时强制重启主机 | 未配 watchdog 则双主 |
| 主库很慢，能应答查询但到不了 etcd | 租约续约失败 | `failsafe_mode` 通过 REST 检查全部成员，失败就降级 | 无法区分 DCS 整体故障和真正的分区 |
| 备库落后太多 | `pg_stat_replication` 延迟、Patroni `maximum_lag_on_failover` | 同步模式限制提升候选 | 异步模式要设好延迟上限，避免落后节点被提升 |
| 新提升的节点又失败 | 新租约到期 | 提升下一个候选 | 同步模式下无候选则写入阻塞 |
| etcd 失去仲裁 | Patroni 报 DCS 错误 | 无法选出新 leader，现有 leader 也无法续约 | 未开 `failsafe_mode` 则写入停止 |
| 旧主恢复 | 时间线分叉 | `pg_rewind` 或整库 `pg_basebackup` 重建 | 未开校验和且无 `wal_log_hints` 时只能整库重建 |

### 1.4 基准版本表

| 组件 | 版本 | 日期 | 本文关注点 |
|---|---|---|---|
| Patroni | **5.0.0** | 2026-12-16 | strict 同步哨兵值、PG 17+ 槽清理、`promoted`、`site`、`manage_synchronized_standby_slots` |
| Patroni 维护线 | 4.1.6 / 4.0.12 | 2026-12-14 | 完全兼容 PostgreSQL 19、`pg_hosts.conf`、配置文件原子写入、`pg_stat_get_recovery()` 时间线检测 |
| etcd | **v3.7.5** / v3.6.18 / v3.5.37 | 2026-12-15 | RBAC 范围绕过修复、rafthttp 读写超时、lease keepalive 延迟降低、bbolt 与 Go 1.26.12 |
| PostgreSQL | **19**（18、17） | 2026-11-19 | 流复制与同步复制、`pg_rewind`、PG 18 起 `initdb` 默认开启数据校验和 |
| PgBouncer | 1.26.2 | 2026-12-15 | 事务池限制与安全修复见[读写分离文章](/zh/posts/database-read-write-split-pgbouncer-design/) |
| HAProxy | 2.8+ / 3.x | — | `option httpchk` 指向 Patroni REST 8008，`on-marked-down shutdown-sessions` |

## 2. Streaming Replication 与同步、异步、仲裁模式设计

### 2.1 流复制的最低条件

物理流复制要求主库 `wal_level = replica`（默认）以上并打开 `max_wal_senders`（默认 10），备库带 `standby.signal` 文件、用 `primary_conninfo` 连接主库的 `replication` 伪数据库。备库可作为热备接收只读查询。Patroni 负责这套接线：把复制行写进 `postgresql.pg_hba`，用 `use_slots: true`（PG 9.4+ 默认）为每个节点建物理复制槽，并把 `primary_conninfo` 里的 `application_name` 设为节点名——这正是 `synchronous_standby_names` 所引用的名字。

复制槽保证 WAL 不被回收，但代价是：备库长时间断开时主库的 `pg_wal` 会随之增长。PostgreSQL 13+ 的 `max_slot_wal_keep_size`（默认 `-1`，无限制）限制单个槽能保留的 WAL 上限，超过后使槽失效以保住主库。PostgreSQL 18 的 `idle_replication_slot_timeout`（单位秒，默认 0 表示禁用）会在检查点时让不活跃的槽失效。Patroni 在节点宕机后仍保留其槽 `member_slots_ttl`（默认 30 分钟）再清理。逻辑复制槽导致 WAL 暴涨以及 `idle_replication_slot_timeout` 在 [CDC 文章](/zh/posts/cdc-debezium-postgresql-production-design/)里有详细讨论。

### 2.2 `synchronous_commit` 的五个级别

开启同步复制后，`synchronous_commit` 决定主库何时返回成功。默认为 `on`。

| 值 | 何时返回成功 | 可能丢失 | 延迟 |
|---|---|---|---|
| `remote_apply` | 同步备库已**接收、落盘并重放**提交记录，查询可见 | 仅主库与同步备库同时丢失 | 最大（含重放时间） |
| `on`（默认） | 同步备库已**接收并 flush** 提交记录到持久存储 | 主库与同步备库存储同时损坏 | 中 |
| `remote_write` | 同步备库已**接收并写入文件系统** | 备库操作系统崩溃时丢失 | 小于 `on` |
| `local` | 仅主库本地 flush | 备库未收到则丢失 | 低 |
| `off` | 先响应，后异步 flush | 崩溃时最多丢失 `3 × wal_writer_delay` 区间 | 最低 |

该值可按事务切换。`SET LOCAL synchronous_commit TO OFF` 让单个事务异步提交；反过来，默认保持 `on`，只把“写完马上要读”的关键路径提到 `remote_apply` 也可以。从副本读取刚写入的值这一需求，需结合[读写分离文章](/zh/posts/database-read-write-split-pgbouncer-design/)中的 LSN 水位、`remote_apply` 和回退主库一起设计。

### 2.3 `synchronous_standby_names`：`FIRST` 与 `ANY`

PostgreSQL 19 文档给出三种写法。

```ini
-- 基于优先级：前两个名字是首选同步备库（FIRST 可省略）
synchronous_standby_names = 'FIRST 2 (s1, s2, s3)'
-- 基于仲裁：列出的备库中任意两台确认即可提交
synchronous_standby_names = 'ANY 2 (s1, s2, s3)'
-- 9.6 之前的语法，等价于 FIRST 1 (s1, s2)
synchronous_standby_names = 's1, s2'
```

- **`FIRST n`**：列表前 n 个是同步备库，前面的断开时下一优先级立刻替补。如果按 AZ 排优先级（同 AZ → 邻近 AZ → 远端 AZ），选这种。远端 AZ 的备库从不参与同步确认，它挂掉不会改变写入延迟。
- **`ANY n`**：所列候选中至少 n 台确认，提交即成功。某一台慢导致的延迟尖峰会被其他备库吸收。代价是提升时要另行确认“谁持有最新提交”——Patroni 用 `synchronous_mode: quorum` 把这件事自动化。
- `*` 匹配任意备库名。文档上合法，但在 Patroni 的 `synchronous_mode_strict` 中，**自 5.0.0 起这个 `*` 回退已被移除**（2.5 节）。

### 2.4 Patroni 的三种 `synchronous_mode` 与 `/sync` 键

在 Patroni 中，`synchronous_standby_names` 不是人手写的，而是由 leader 上的 Patroni 动态写入。控制项是 DCS `/config` 里的动态设置：`synchronous_mode`、`synchronous_node_count`、`synchronous_mode_strict`。

| `synchronous_mode` | PG 设置 | 同步候选 | 没有任何备库时 | 提交丢失 |
|---|---|---|---|---|
| `off`（默认） | 不干预（异步） | 无 | 写入继续 | `maximum_lag_on_failover` 加最近 `ttl` 秒 |
| `on` | `FIRST n (候选...)` | `synchronous_node_count` 台（默认 1） | 关闭同步，写入继续 | 被同步备库确认的提交在提升前会校验 |
| `quorum` | `ANY n (候选...)` | 所有同步候选投票，`quorum` 个 LSN 一致即可提升 | 关闭同步，写入继续 | 票分散时提升前比较 LSN 确认最新提交 |

Patroni 把同步状态放在 DCS 的 `/sync` 键。假设 `synchronous_mode: quorum`、`synchronous_node_count: 2`、三台备库，`/sync` 如下。

```json
{
  "leader": "node0",
  "sync_standby": "node1,node2,node3",
  "quorum": 1
}
```

PostgreSQL 拿到的是 `ANY 2 (node1,node2,node3)`。node0 挂掉后，node1、node2、node3 中有两台收到了最新提交，但不知道是哪两台。要确认 node1 是否最新，只需把它的 LSN 与 node2、node3 中**至少一台**（`quorum: 1`）比较；node1 不落后于其中任何一台，就能无损提升。

```mermaid
flowchart TB
  S["一个提交都不能丢 · RPO 0"] --> Q{"Patroni synchronous_mode"}
  Q -->|"on"| F["FIRST N 优先级同步复制<br/>synchronous_standby_names"]
  Q -->|"quorum"| A["ANY N 仲裁同步复制<br/>/sync 记录 quorum"]
  F --> FS{"所有备库都不行?"}
  A --> FS
  FS -->|"strict false"| ASYNC["退回异步<br/>写入继续"]
  FS -->|"strict true"| BLK["用最后的 /sync 节点或<br/>placeholder 阻塞提交"]
  T["允许少量丢失"] --> AS2["异步复制<br/>maximum_lag_on_failover 限制候选"]
```

`synchronous_mode: on` 保证“返回过成功的提交一定在提升节点上”，但当备库完全不存在时它会关闭同步，主库继续接收写入。此时主库挂掉就没有同步备库可提升，剩下的备库只能等旧主回来。这就是该模式的含义——“写入可用，但单机损失时允许丢数据”——也是它能在两节点集群上使用的原因。

如果要求无论有没有备库，每个写入都必须落到至少两个节点上，就加上 `synchronous_mode_strict: true`。这时没有任何合格备库，leader 该把 `synchronous_standby_names` 写成什么？

### 2.5 Patroni 5.0.0 的 strict 同步哨兵值——`*` 没有了

4.x 及以前，strict 模式下没有合格同步备库时可能回退到 `synchronous_standby_names = '*'`。`*` 意味着“不管名字是哪个备库”，于是不合格的节点（打 `nosync` 标签的、落后的副本、`pg_receivewal --synchronous` 之类的外部接收者）都能满足同步要求。5.0.0 去掉了这个回退，改为按以下顺序决定。

1. `/sync` 里还留着最后已知的同步节点时，保留这些名字。例如 `/sync` 为 `leader=node1, sync_standby=node2,node3`、`synchronous_node_count: 2`，两台备库都断开时仍保持 `synchronous_standby_names = '2 (node2,node3)'`，其中一台重连后再收窄。仲裁模式下形式为 `ANY N (node2,node3)`，N 为 `/sync` 的 `sync_standby` 数减去 `quorum`。
2. `/sync` 为空时（刚开 strict、或刚初始化的集群还没有备库），写入内置哨兵值 **`__patroni_strict_sync_replica_placeholder__`**。它不匹配任何真实节点名，所有提交都被阻塞。
3. 该值是 Patroni 保留名。若把 `patroni.yaml` 的 `name` 设为它，Patroni 拒绝启动。

strict 模式生效期间，Patroni 会在每次激活时打一条 `"No active replication connections from Patroni members and synchronous_mode_strict is requested. Commits will be delayed."` 警告。看到它说明应用写入正卡在 `INSERT`/`UPDATE` 上，原因可能是备库断开、失去同步资格或 `synchronous_cross_site` 过滤。

还有一个容易忽略的 PostgreSQL 限制：等待同步确认的后端若因客户端超时或后端失败被取消，该事务的更改可能**对其他后端已经可见，却还没复制出去**。PostgreSQL 与 Patroni 文档都明确指出 strict 模式下仍可能丢失事务。真正需要 RPO 0 时，要增加提交后复制确认（LSN 水位）或专用设备、同步等待设计。

### 2.6 实战配置：三节点加 `ANY` 仲裁

最常见的生产形态是三台 PostgreSQL、三个 Patroni、三台（或五台）etcd，分布在不同的 AZ 或数据中心。三台用 `synchronous_node_count: 2` + `synchronous_mode: quorum`，一台挂掉写入仍可用，任何一台被提升都能通过仲裁校验最新提交。

```yaml
# patroni.yml — 三节点中的 node0（bootstrap.dcs 只在首次初始化时生效）
scope: pg-prod
namespace: /pg
name: pg-node-0
site: az-a                    # Patroni 5.0.0 站点感知模式，所有节点设相同值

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
    - data-checksums        # pg_rewind 必需
  dcs:
    ttl: 30
    loop_wait: 10
    retry_timeout: 10
    synchronous_mode: quorum
    synchronous_node_count: 2
    synchronous_mode_strict: false   # true 时无备库会阻塞写入
    maximum_lag_on_failover: 1048576
    failsafe_mode: true
    manage_synchronized_standby_slots: true   # PG 17+，把逻辑槽绑定到同步备库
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

`site` 是 5.0.0 的新功能，有节点低于 5.0.0 时不能设置（见 6.1 节）。`manage_synchronized_standby_slots: true` 只在 PG 17+ 有效，用于需要把同一逻辑槽同步到同步备库的 CDC 与逻辑订阅方。仲裁模式下 Patroni 会把同步候选**全部**写进 `synchronized_standby_slots`，PostgreSQL 和 Patroni 文档都警告：若有一台备库永久落后，逻辑槽的推进也会被永久拖住。如果同一集群上跑 CDC，请结合 [CDC 文章](/zh/posts/cdc-debezium-postgresql-production-design/)的槽 failover 一起评估。

`maximum_lag_on_syncnode`（默认 `-1`，禁用）是同步备库开始落后时换成健康异步备库的阈值。小于等于 0 不切换；要设得足够大，避免高写入量时频繁切换。

## 3. Patroni + etcd 共识、leader 选举与故障切换

### 3.1 HA 循环时间参数默认值

Patroni 的一切动作都出自一个 HA 循环。默认值、最小值与必须满足的不等式如下。

| 参数 | 默认 | 最小 | 含义 |
|---|---|---|---|
| `loop_wait` | 10 秒 | 1 秒 | HA 循环一轮后的休眠时间 |
| `ttl` | 30 秒 | 20 秒 | leader 锁（etcd 租约）寿命，故障切换启动时间的上限 |
| `retry_timeout` | 10 秒 | 3 秒 | DCS 与 PostgreSQL 操作的重试窗口；更短的抖动不会触发降级 |
| `primary_start_timeout` | 300 秒 | — | 主库故障后允许的恢复时间，0 表示立刻切换 |
| `maximum_lag_on_failover` | 示例 1MiB | — | 落后超过该值的备库不参与自动提升 |
| `maximum_lag_on_syncnode` | -1 | — | 切换同步备库的延迟阈值，-1 不切换 |
| `primary_race_backoff` | 0（5.0.0 新增） | — | WAL 流仍在推进时推迟 leader 竞争的时间 |
| `member_slots_ttl` | 30 分钟 | — | 宕机成员的物理槽保留时间 |
| `synchronous_node_count` | 1 | — | 同步备库数量，候选不足时自动缩小 |
| `failsafe_mode` | false | — | DCS 故障时通过全部成员 REST 确认保持 leader |

规则是 **`loop_wait + 2 × retry_timeout ≤ ttl`**。默认 10 + 20 = 30 ≤ 30。违反它会导致“还在重试，leader 锁先到期”，或者提升节点尚未确立就有别的节点竞争。想通过降低 `ttl` 来加快故障切换，就必须同时降低 `loop_wait` 和 `retry_timeout`，并对网络抖动更敏感。

### 3.2 Patroni 在 DCS 里留下的键

Patroni 在 etcd 中只使用 `/<namespace>/<scope>/` 下的少量键。

| 键 | 写入者 | 内容 |
|---|---|---|
| `/leader` | 仅 leader | 任期、leader 名、leader 最后 WAL 位置（`last_leader_operation` 等），绑定 TTL 为 `ttl` 的 etcd 租约 |
| `/status` | leader | 集群状态、时间线、leader 站点（`current_site`，5.0）等 |
| `/config` | `patronictl edit-config` 等 | 动态设置（`ttl`、`synchronous_mode`、`failsafe_mode`、`slots` 等） |
| `/sync` | leader | 同步模式下的最新 leader、`sync_standby`、`quorum` |
| `/history` | 被提升的节点 | 时间线历史，`max_timelines_history: 0` 保留全部 |
| `/failsafe` | leader | failsafe 模式的全部成员列表 |
| `/members/<name>` | 各节点 | 节点的 REST 地址、角色、状态；每节点一个租约 |
| `/initialize` | 初始化的节点 | 集群初始化完成标记 |

选 etcd 是因为它能为这些键提供线性一致的条件写入。leader 锁只能用租约加 compare-and-swap（`compare` + `create` 事务）获取。etcd v3 在租约到期后自动删除绑定在该租约上的键，所以主库一挂 `/leader` 键自己就消失，其他节点随后用 CAS 抢走。“谁是 leader”的源头不是某个节点的记忆，而是复制存储的多数派——这一点是关键。

### 3.3 自动故障切换顺序

```mermaid
sequenceDiagram
  participant P as primary 节点 A
  participant R as replica 节点 B
  participant R2 as replica 节点 C
  participant D as etcd 三节点
  participant L as HAProxy
  P->>D: 每 loop_wait 10s 续期 leader 租约 TTL 30s
  R->>D: 监视 /members /sync /config
  Note over P: 进程停止或主机宕机
  D-->>D: 租约到期, /leader 键被删除
  L->>P: GET /primary 返回 503
  L->>R: GET /primary 返回 200, 切换流量
  R->>D: 尝试 CAS 获取 /leader
  R2->>D: 尝试 CAS 获取 /leader
  D-->>R: WAL 最靠前的节点获得
  R->>R: pg_ctl promote 提升
  R->>D: 在 /status 记录 promoted
  R->>R2: POST /wakeup 跟随新 leader
  Note over P: 旧主恢复后检测到时间线分叉
  P->>R: pg_rewind 回退到公共点
```

逐步展开：

1. leader 上的 Patroni 每 `loop_wait` 续期一次 `/leader` 租约。若在 `retry_timeout` 内续期失败，立刻降级 PostgreSQL。“丢锁先降级”是阻止正常路径双主的规则。
2. leader 宕机、租约到期后 `/leader` 消失。备库 Patroni 在下一轮循环看到后开始 leader 竞争。
3. 竞争前先检查候选资格：`nofailover`、`nostream` 标签，`maximum_lag_on_failover`，`pg_isready`，以及 watchdog 能否启用（`mode: required` 时必须）。同步模式下只有上一任 leader 或 `/sync` 里的同步备库能参与。
4. 候选通过彼此的 REST API（`GET /patroni`）比较 WAL 位置。最靠前的候选用 CAS 拿走 `/leader`，并 `pg_ctl promote` 提升。
5. 从 5.0.0 起，提升完成、PostgreSQL 以读写模式启动之前，`/cluster` 和 `patronictl list` 会把节点显示为 **`promoted`** 而不是 `leader`。这段短暂窗口内 `patronictl --role primary` 不会匹配它。读角色字符串的监控和自动化需要处理 `promoted`。
6. 新 leader 向可直接从它流复制的成员发送 `POST /wakeup`，让它们更快跟上（5.0.0）。开启 `primary_race_backoff`（5.0.0，默认 0）后，备库在 leader 键消失后的头 `loop_wait` 秒跳过竞争，只要 WAL 流还在推进就继续推迟，最多到该秒数——用来减少 Patroni 短暂卡顿引起的无谓切换。
7. 旧主恢复时，它的数据目录处于分叉的时间线。Patroni 先尝试 `pg_rewind` 把它作为备库接回，无法回退时用 `pg_basebackup` 整库重建。

文档给出的自动故障切换最坏等待时间是 `loop_wait + primary_start_timeout + loop_wait`，`primary_start_timeout` 为 0 时只是 `loop_wait`。默认 300 秒意味着“不因主库短暂停顿就切换”。要把 RTO 压到一分钟内就调小它，同时权衡异步复制可能丢掉的提交。

### 3.4 时间线分叉与 `pg_rewind`

PostgreSQL 每次提升都会递增时间线号（1 → 2）。旧主在时间线 1 上继续产生的 WAL 与新主的时间线 2 分叉，旧主若直接跟随会报 `requested timeline 2 is not in the WAL archive` 之类错误。`pg_rewind` 比较两个集群的时间线历史，找到分叉点（最后一个公共检查点），只把该点之后**在目标端被修改的数据块**从源端（新主）复制回来。它比重新做一次完整 `pg_basebackup` 快得多，需要重放的 WAL 也少得多。

`pg_rewind` 可用的条件：

- 目标集群在 `initdb` 时开启了**数据校验和**，或设置了 `wal_log_hints = on`。PostgreSQL 18 起 `initdb` 默认开启数据校验和（可用 `--no-data-checksums` 关闭），新集群不用额外配置。但从 PG 17 或更早升级上来的、或建库时未开校验和的集群仍需 `wal_log_hints = on`，而且它需要重启，重启之前写入的 WAL 没有 hint 位。
- `full_page_writes` 为 `on`（默认）。
- 目标的 `pg_wal` 还保留着分叉点以来的 WAL。若分叉后运行很久、旧 WAL 已被删，要从归档恢复或用 `-c` / `--restore-target-wal` 让 pg_rewind 搜索归档。
- Patroni 需要 `postgresql.use_pg_rewind: true`，它会扫描目标 `pg_wal` 来决定复制哪些块。5.0.0 新增 `postgresql.rewind` 传递额外 `pg_rewind` 参数，以及 `postgresql.rewind.progress: true`、`postgresql.basebackup.progress: true` 把命令输出写到日志。5.0.0 还会用 `DEBUG` 日志说明无法使用 `pg_rewind` 的原因（例如既没有校验和也没有 `wal_log_hints`）。

尽量打开 `use_pg_rewind: true` 并提前满足条件。缺少条件时 Patroni 会用 `pg_basebackup` 完整重拉旧主；数据在 TB 级时重新加入会很久，这期间集群冗余少一台。

### 3.5 etcd 3.7.5 与 Patroni 的 etcd3 集成

Patroni 用 `etcd3` 段配置 etcd v3 API。按文档，它通过 etcd 的 gRPC-gateway（代理）与 V3 API 通信，因此无法使用以 TLS 客户端证书 CN 作为用户名的认证方式。

```yaml
etcd3:
  hosts: 10.0.3.11:2379,10.0.3.12:2379,10.0.3.13:2379
  # ttl: 30            # 省略则使用动态 ttl
  # username: patroni
  # password: ...
  # protocol: https
  # cafile / certfile / keyfile
  # verify: true       # 5.0.0 新增：证书链校验
  # verify_hostname: true  # 5.0.0 新增：主机名校验
```

5.0.0 为 etcd/etcd3 后端增加了 `verify`、`verify_hostname`、`hostname_checks_common_name`。`verify: false` 会**同时**关闭证书链与主机名校验（即使 `verify_hostname: true` 也被忽略），除隔离测试网外不要使用。

etcd 3.7.5 / 3.6.18 / 3.5.37（2026-12-15）是三条线同步修复的安全版本。从 Patroni DCS 的角度看：

- **RBAC 权限范围绕过修复**：只对某一个键有权限的用户，发送非 null 且长度为 0 的 `range_end`（如 `\x00`）时会被当作“开放结尾的范围”，从而能读到该键之后的所有键（v3.7.5 PR #23024、v3.6.18 PR #22867、v3.5.37 PR #23026）。如果 Patroni 用 `username`/`password` 并只授权 `/<namespace>/...` 的最小权限账号，这个边界就是真实的安全边界。
- **rafthttp 读写超时生效**：修复了 peer 连接未应用读写超时的问题（PR #23079、#23080、#23081），减少一个慢 peer 拖住 etcd 成员的情况。
- **缩短 lease keepalive 延迟**：Raft 检测到失去领导权后跳过 read-index 等待，降低 lease keepalive 延迟（PR #23099、#23100、#23101）——与 Patroni 续期变慢导致无谓降级直接相关。
- **依赖**：用 Go 1.26.12 构建，bbolt 1.5.1（3.6.18 为 1.4.4，3.5.37 为 1.3.13），`golang.org/x/net` 0.64.0，OpenTelemetry 1.47.0 等 CVE 修复。
- **etcd 3.7 的破坏性变更**：v2 API（`client/v2`、v2discovery、`apply_v2.go`）已删除。Patroni 用 `etcd3` 段即可，但如果有旧工具还在用 `etcdctl v2` 读同一个 etcd，迁到 3.7 前要清理。

etcd 自身的运维标准没变：3 台或 5 台奇数成员，每个成员在不同故障域，多数派存活才能写，DCS 使用独立且足够的磁盘 IOPS，定期快照。一旦 etcd 延迟开始超过 Patroni 的 `retry_timeout`，即使 PostgreSQL 完全健康，leader 也会降级——这就是 etcd 与 PostgreSQL 负载不能共用磁盘的原因。Patroni 与 etcd 之间的网络按 [Cilium 网络策略](/zh/posts/kubernetes-networkpolicy-cilium-ebpf-design/)那样收紧到最小，但 2379/2380 与 Patroni REST 8008 需要相互可达。

## 4. 双主（Split-Brain）防护——watchdog、fencing、`failsafe_mode`

### 4.1 双主是怎么来的

双主是指两台 PostgreSQL 同时作为主库接收写入。它的危害不是“两个地方短暂都写了”，而是两台节点变成处于不同时间线的两个世界，无论留下哪一边，另一边已经提交的数据都会丢失。现实中造成它的通常不是网络，而是**停住的进程**。

- Patroni 因 bug、OOM 或误操作死掉，PostgreSQL 却还在运行。
- 虚拟机被 hypervisor 暂停几十秒（GC 停顿、热迁移、存储抖动）后又醒来。
- 超过 `ttl` 的时间里 PostgreSQL 关闭很慢，后端仍在提交。
- 网络分区：旧 leader 连不上 etcd，新 leader 一侧拿到多数派完成提升，而旧 leader 没能降级自己。

Patroni 的基础防线是“leader 锁续约失败后，在 `retry_timeout` 内降级”，这只有在软件正常运行时才有效，所以防护要层层叠加。

### 4.2 四层防护

1. **租约与降级**：etcd leader 租约（TTL `ttl`）加 Patroni 的 `retry_timeout` 降级，封住正常网络分区路径。
2. **watchdog（内核 fencing）**：leader 上的 Patroni 在提升前启用 `/dev/watchdog`，并在 HA 循环里发 keepalive。Patroni 或主机卡死时，内核会在 `ttl` 到期前重置系统。
3. **外部 fencing**：云 API 终止实例、PDU/IPMI 断电、封禁 SAN 或交换机端口。在无法使用 watchdog 的虚拟化环境里可以加 IP 级 STONITH，但“该敲掉谁”必须由共识决定，所以它必须和第 1 层配合。
4. **`failsafe_mode` 与站点感知**：DCS 本身故障时单节点无法区分分区还是 DCS 整体不可用，因此由全部成员的 REST 确认决定是否保持写入。跨站点集群则用 5.0 的 `site` 优先在原 leader 站点内提升，降低跨站点分区的伤害。

### 4.3 watchdog 时间预算

Patroni 的 watchdog 文档明确给出了默认值下的预算：`ttl=30`、`loop_wait=10`、`retry_timeout=10`、`safety_margin=5`。

```mermaid
flowchart TB
  T0["t = 0s<br/>最后一次 leader 锁续期 · watchdog keepalive"] --> T1["t = 10s<br/>loop_wait 后进入下一轮 HA"]
  T1 --> T2["t = 20s<br/>retry_timeout 结束<br/>确认 DCS 故障"]
  T2 --> T3["t = 25s<br/>watchdog 超时<br/>ttl 30 - safety_margin 5"]
  T3 --> T4["t = 30s<br/>leader 键到期<br/>可选出新 leader"]
  T2 -.-> T5["在此之前 primary 降级<br/>剩 5s 关闭客户端连接"]
```

- watchdog 在 `ttl - safety_margin` = 25 秒触发，比 `ttl` 到期（30 秒）早 5 秒，消除旧 leader 活得比租约更久的窗口。
- HA 循环完成工作的预算是 `ttl - safety_margin - loop_wait` = 15 秒。
- DCS 因超时失败后，留给关闭客户端连接的时间是 `ttl - safety_margin - loop_wait - retry_timeout` = 5 秒。
- 把 `safety_margin` 设为 `-1`，watchdog 触发时间变为 `ttl // 2` = 15 秒。文档警告：确认续期成功之后、发送 keepalive 之前进程恰好冻结时，watchdog 可能晚触发最多 `safety_margin`；要消除这个窗口就用该设置。代价是 HA 循环预算变成 `ttl - ttl//2 - loop_wait` = 5 秒，需要增大 `ttl` 或减小 `loop_wait`、`retry_timeout`。

watchdog 通过 `watchdog.mode` 开启：`off`（禁用）、`automatic`（有设备就用，没有就忽略）、`required`（无法启用就不能成为 leader）。生产建议 `required`；`automatic` 会在设备消失的主机上悄悄无防护地当上 leader。

```yaml
watchdog:
  mode: required
  device: /dev/watchdog
  safety_margin: 5
```

Linux 软件 watchdog 是 `softdog` 内核模块，Patroni 官方文档的步骤：

```bash
modprobe softdog
chown postgres /dev/watchdog      # Patroni 运行用户
# 测试时不重启，只写内核日志
modprobe softdog soft_noboot=1    # 只出现在 dmesg
```

Patroni 在提升前启用 watchdog，`mode: required` 时启用失败就不能成为 leader。手动故障切换等降级后重新关闭；失去 leader 锁但尚未提升（例如 `pre_promote` 脚本失败）时、以及 pause 状态下也会关闭。降级过程中，一旦 PostgreSQL 开始关闭且所有用户后端退出，可以不等待剩余关闭工作就关掉 watchdog。

watchdog 一旦触发，主机就会重启。所以它最适合可接受偶尔重启的无状态节点，而且要把重启时间、PostgreSQL 启动和复制重新加入算进可用性预算。如果存储 fencing 或实例终止能以更安静的方式提供同等保证，优先选后者。

### 4.4 `failsafe_mode`——DCS 挂了还要不要保持可写

etcd 整体故障时，活着的主库也无法续期 leader 锁。Patroni 默认假设“发生了网络分区”并降级 leader，结果 PostgreSQL 明明健康却停止写入。`failsafe_mode`（默认 `false`）就是为这种情况准备的选项。

机制如下：

- DCS 中出现永久键 `/failsafe`，当前 leader 维护全部成员列表。
- 当 leader 锁续约失败的原因是**版本、值、索引不匹配之外**的情况（如 DCS 不可达），leader 向 `/failsafe` 里每个成员的 REST API 发送 `POST /failsafe`。
- **所有**成员都响应，leader 保持 primary；只要有一个不响应，就降级。
- 副本把收到的 `POST /failsafe` 当作“leader 还活着”的信号，并缓存 `ttl` 秒。
- 只有 `/failsafe` 里的成员才能参加 leader 竞争；DCS 不可用期间新加的节点无法被提升。

为什么是全体而不是多数派？文档解释得很清楚：etcd 成员均分到各 AZ，但 Patroni 节点没有这种强制。分区后“输的一侧”可能拥有 Patroni 的多数（包括 leader），而“赢的一侧”只有少数。只检查多数派会让 leader 看到己方多数继续写入，而实际上少数派一侧已经能选出新 leader。检查全体才能过滤掉这种情况。

`failsafe_mode` 有权衡：

- **开启**：etcd 故障期间，只要 leader 还活着且所有节点网络互通，写入继续。但 DCS 不可用期间也无法故障切换，且只要有一个成员响应不了（包括节点被终止），leader 就会一直保持降级直到 DCS 恢复。启用前要把所有成员升到最新 Patroni（文档要求）。
- **关闭**：DCS 故障等于写入中断。Patroni 文档说 etcd 专供 Patroni 且 3 台以上时这种概率几乎为零——但意味着你接受了“DCS 死了数据库也停”。

5.0.0 把 etcd3 认证错误（密码过期、证书问题等）视为 DCS 故障，使 `failsafe_mode` 生效，并新增 `patroni_failsafe_mode_enabled` 与 `patroni_failsafe_member` Prometheus 指标。若开启了 failsafe 而该指标从 0 变 1，说明集群正在绕过 DCS 故障维持运行。

### 4.5 Patroni 5.0.0 站点感知模式（`site`）

对于跨站点（AZ、区域）的集群，如果既需要自动故障切换又希望尽量留在原站点，可用 5.0.0 的站点感知模式。给所有成员设同一个 `site`（或环境变量 `PATRONI_SITE`），Patroni 会在提升、克隆源选择、同步备库选择中考虑站点。

- **自动故障切换**：先走标准健康检查（WAL 位置、`nofailover`、`maximum_lag_on_failover`、watchdog 等），在仍属最靠前的一组候选中，如果**原 leader 站点**有成员，其他站点成员会退出竞争，故障切换留在本站点；否则 Patroni 记录跨站点故障切换并继续。站点偏好**不能压过 WAL 位置**：其他站点节点收到了更多 WAL，就会被提升以减少数据丢失。站点过滤后条件相同的候选再比较 `failover_priority`。
- **克隆源选择**：初始化和 `patronictl reinit` 时优先同站点的 `clonefrom` 成员，其次同站点的 leader，都没有才扩大到整个集群。
- **手动 switchover**：`patronictl switchover --site dc2` 或 `POST /switchover` 的 `"site"` 字段可以把 leader 切到指定站点的任一健康成员。`--candidate` 与 `--site` 互斥；请求体里有 `candidate` 时 `site` 被忽略。`patronictl failover --site` 只缩小交互提示里的候选范围，failover 仍然必须指定候选。同步模式下只能提升同步备库，所以指定站点里必须有同步备库。
- **跨站点同步复制**：动态设置 `synchronous_cross_site` 可选 `any`（默认）、`local_only`、`remote_only`、`prefer_local`、`prefer_remote`、`balanced`。`local_only` 只让同站点副本参与同步确认，没有就退回异步，`synchronous_mode_strict` 时则阻塞写入。`balanced` 按站点轮询选择，但在仲裁模式下不保证确认来自不同站点。

文档明确提醒：`site` 要么**所有成员都设，要么一个都别设**。只设一部分时，没标签的节点永远不会被视为任何人的同站点，会以难以预测的方式从提升、克隆源、同步候选中消失；若 leader 没有 `site`，`synchronous_cross_site` 会被忽略。另外，有节点低于 5.0.0 时不能使用 `site`，修改 `site` 需要重启 Patroni。

### 4.6 怀疑双主时检查什么

| 检查 | 正常 | 双主信号 |
|---|---|---|
| `patronictl list` | 恰好一个 `Leader`（提升中显示 `promoted`） | 两个节点都认为自己是 leader，或谁都不是 |
| 各节点 `SELECT pg_is_in_recovery()` | 只有 leader 返回 `false` | 两个节点都返回 `false` |
| `etcdctl get --prefix /pg/pg-prod/leader` | 一个键指向一个节点 | 没有键却有两个节点在写入（无租约写入） |
| 各节点 `pg_stat_replication` | leader 上有发送端，备库有 WAL 流 | 两个节点的时间线号不同 |
| watchdog 启用日志 | leader 记录启用成功 | `mode: required` 却记录启用失败 |
| `dmesg` | — | softdog 重置记录 |

怀疑双主时第一步是**把其中一台从写入路径摘掉**——从 HAProxy 后端移除或封掉 5432——然后在 etcd 里确认谁持有 leader 锁，再把另一侧用 `pg_rewind` 或重建拉回来。

## 5. 流量路由与运维配置——Patroni REST API、HAProxy、PgBouncer、Kubernetes 探针

### 5.1 Patroni REST API 健康检查端点

Patroni 在每个节点的 8008 端口（可配置）提供 REST API。HAProxy、Kubernetes 和监控通过它询问“这个节点现在能安全承担什么角色”。按 5.0.0 文档整理如下。

| 端点 | 返回 200 的条件 | 用途 |
|---|---|---|
| `/`、`/primary`、`/read-write` | 持有 leader 锁并以 primary 运行 | 写后端健康检查 |
| `/leader` | 持有 leader 锁（primary 或 standby_leader 均可） | 锁持有确认 |
| `/standby-leader` | 备用集群的 leader | 灾备站点 |
| `/replica` | 状态 `running`、角色 replica、未设 `noloadbalance` 标签 | 读后端基础检查 |
| `/replica?lag=1MB` | 上述条件加延迟低于阈值 | 读后端延迟限制 |
| `/read-only` | replica 或 primary | 只读流量（提升期间也允许） |
| `/sync`（`/synchronous`） | 正作为同步备库运行 | 只路由到同步备库 |
| `/async`（`/asynchronous`） | 正作为异步备库运行，支持 `?lag=` | 异步读后端 |
| `/quorum` | 在 leader 的 `synchronous_standby_names` 中列为仲裁节点 | 仲裁同步候选 |
| `/readiness?lag=&mode=apply\|write` | 是 leader，或 PG 存活、复制中且延迟在范围 | Kubernetes `readinessProbe` |
| `/liveness` | HA 循环正常（最近一次运行在 primary 为 `ttl`、replica 为 `2×ttl` 内） | Kubernetes `livenessProbe` |
| `/health` | 只要 PostgreSQL 在运行就返回 200 | **不要用于路由或 liveness** |
| `/patroni` | 节点状态 JSON（与 leader 竞争同一文档） | 监控与调试 |
| `/metrics` | Prometheus 格式 | `patroni_failover_priority`（5.0）、`patroni_failsafe_*`、REST 证书过期等 |

这里有两个容易犯的错。

- **不要把 `/health` 用于 HAProxy 路由**：`/health` 只看 PostgreSQL 是否在运行。备库返回 200，提升后尚在恢复的节点返回 200，没有 leader 锁的节点也返回 200。把它配到写后端，流量会落到副本，所有写入报 `cannot execute INSERT in a read-only transaction`。写用 `/primary`，读用 `/replica`。
- **不要用 `/liveness` 做路由，也不要把 `/readiness` 当 liveness**：`/liveness` 只看 Patroni 循环是否在跑；PostgreSQL 卡住时它仍可能是 200（此时 Patroni 在尝试重启它）。反过来 `/readiness` 在延迟大时返回 503，若拿它当 liveness，就会重启落后的备库，越弄越糟。

5.0.0 为 `/replica`、`/read-only`、`/sync`、`/async`、`/quorum` 增加了 `replication_state=<状态>` 过滤。例如 `GET /replica?replication_state=streaming` 会把流复制中断、正在归档恢复（`in archive recovery`）的备库从后端去掉。`/readiness` 的 `lag` 默认取 `maximum_lag_on_failover`，`mode` 默认 `apply`（已重放），`mode=write` 只要收到 WAL 就返回 200。读流量需要满足读写自己所见时，保持 `apply`。

### 5.2 HAProxy 配置——分离 primary 与 replica 后端

Patroni 官方 `haproxy.cfg` 使用 `option httpchk`、`http-check expect status 200`、`default-server inter 3s fall 3 rise 2 on-marked-down shutdown-sessions`、`server ... check port 8008`。在其基础上加入主从分离的实战示例：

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

# 写入：只有 Patroni REST /primary 返回 200 的节点
listen postgres-primary
    bind *:5000
    option httpchk
    http-check send meth GET uri /primary ver HTTP/1.1 hdr Host localhost
    http-check expect status 200
    default-server inter 3s fall 3 rise 2 on-marked-down shutdown-sessions
    server pg-node-0 10.0.1.10:5432 maxconn 100 check port 8008
    server pg-node-1 10.0.1.11:5432 maxconn 100 check port 8008
    server pg-node-2 10.0.1.12:5432 maxconn 100 check port 8008

# 读取：/replica?lag=1MB，且正在流复制的副本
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

要点：

- 没有 `on-marked-down shutdown-sessions`，被健康检查摘掉的节点**已有连接仍然存活**，查询会继续打到已降级的节点。Patroni 官方示例也一定带上这个选项，在降级时切断会话让客户端连向新 leader。
- 健康检查用 `check port 8008` 看 Patroni REST 端口而不是 PostgreSQL。用 `option pgsql-check` 直连 5432 只能知道 PostgreSQL 活着，不知道它是不是 leader。
- `timeout client`/`server` 30m 用于保持空闲连接。事务长期不提交的工作负载可设更长；否则用 `idle_client_timeout` 配合服务端 `statement_timeout`、`idle_in_transaction_session_timeout` 缩短（见[超时文章](/zh/posts/timeout-and-connection-pool-design/)）。
- 检查间隔 `inter 3s fall 3 rise 2` 表示“约 9 秒连续失败摘除，6 秒成功恢复”。它必须短于 `ttl` 30 秒和 10~20 秒的故障切换时间，否则切到新 leader 会很慢。
- 想让主库也进读后端就用 `/read-only?lag=...`，在 primary 上 `/read-only` 按零延迟计算。

### 5.3 与 PgBouncer 搭配

路径可以是 应用 → PgBouncer → HAProxy → PostgreSQL，也可以是 应用 → HAProxy → 节点本地 PgBouncer → PostgreSQL。关键在于**健康检查不经过 PgBouncer**：HAProxy 的 `check port 8008` 直连 PostgreSQL 主机上的 Patroni REST，前面放 PgBouncer 不影响路由判断。若 PgBouncer 放在 HAProxy 后面，要把写池和读池分开，并遵守 `pool_mode = transaction` 的限制（SET、会话级 advisory lock、`LISTEN`、PREPARE 等）。PgBouncer 1.26.2 的 10 个 CVE 与 `max_prepared_statements`、`RECONNECT`、prepared statement 陷阱见[读写分离文章](/zh/posts/database-read-write-split-pgbouncer-design/)。

应用侧可以用 PgJDBC 多主机 URL 的 `targetServerType=primary`（写）、`targetServerType=secondary`（读）或 `loadBalanceHosts=true` 绕过 HAProxy、DNS 故障。但 PgJDBC 自己选主机与 HAProxy 路由重叠时，故障切换期间旧连接可能挂得更久。以“入口只有 HAProxy，应用只看 HAProxy”为默认，只有在 HAProxy 本身做高可用时才用多主机。

### 5.4 Kubernetes 探针

Patroni 文档的默认示例使用 8008 端口的 `/readiness` 与 `/liveness`。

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

- `/readiness` 只有在节点是 leader，或 PostgreSQL 存活、复制中且延迟在 `maximum_lag_on_failover` 内时才 200。新 Pod 要追平 leader 才 Ready；配合 PodDisruptionBudget，滚动重启不会过早砍掉 leader，落后的副本也不会接读流量。
- `/liveness` 用 `initialDelaySeconds: 3`、`periodSeconds: 10`、`failureThreshold: 3` 时大约 30 秒开始失败，正好对应 `ttl` 30 秒的 leader 键到期，kubelet 会重启 Patroni 已死的 Pod。
- 探针重启 Pod 里的 PostgreSQL 与 Patroni 的提升、降级是两回事。liveness 失败导致容器重启时，Kubernetes 承担了 `/dev/watchdog`（容器通常用不了）的 fencing 角色。
- 探针配置本身、OOM、CPU 节流与 PDB 见 [Kubernetes 探针与资源限制](/zh/posts/k8s-probes-and-resources-design/)。如果不直接运维 Patroni 而用 CloudNativePG 这类 operator，它内部就是 Patroni，本文的时间参数、同步模式、failsafe、watchdog 概念原样适用。备份、PITR 与 CloudNativePG 1.31.0 的变化见 [PostgreSQL 备份文章](/zh/posts/postgresql-backup-pitr-dr-design/)。

### 5.5 监控什么

| 信号 | 来源 | 原因 |
|---|---|---|
| `patronictl list` 的 Role、State、Lag in MB | 每分钟脚本或 exporter | 长时间停在 `promoted` 的节点、没有 leader、延迟激增 |
| `/primary`、`/replica` 状态码 | HAProxy stats、Blackbox exporter | 可路由节点数与预期不符 |
| `patronictl failover` 事件 | Patroni 日志、指标 | 频繁切换（网络、etcd 延迟、watchdog） |
| etcd `etcd_server_leader_changes_seen_total`、`etcd_disk_wal_fsync_duration_seconds`、DB 大小 | etcd `/metrics` | etcd leader 变更与磁盘延迟会引发 Patroni 降级 |
| `patroni_failsafe_mode_enabled`、`patroni_failsafe_member`（5.0） | Patroni `/metrics` | 是否正在绕过 DCS 故障 |
| `patroni_restapi_certificate_expiry`（5.0） | Patroni `/metrics` | REST API TLS 证书过期 |
| `pg_stat_replication` 的 `write_lag`、`flush_lag`、`replay_lag` | PostgreSQL | 同步模式提交延迟的根因 |
| `pg_replication_slots.wal_status`、`safe_wal_size` | PostgreSQL | 槽 WAL 暴涨撑满主库磁盘 |
| watchdog 启用/重置日志 | `dmesg`、Patroni 日志 | watchdog 是否真的启用 |

把延迟与可用性目标接到 [SLO 与告警设计](/zh/posts/slo-alerting-burn-rate-alertmanager-design/)的燃烧率告警上：记录每次切换，但告警按“五分钟内两次以上”这样的错误预算消耗来触发。故障切换期间读一致性是否保持，可用[负载测试设计](/zh/posts/load-testing-k6-gatling-design/)类场景在故障中持续压流量来验证。

## 6. Patroni 5.0 与 etcd 3.7 升级清单 & 故障应对 12 项清单

### 6.1 Patroni 4.x → 5.0.0 升级顺序

发布说明里的警告就是升级步骤。

1. **先把所有成员升到 5.0.0**。在此之前不要设置 `site`；用 Citus 的不要先把 `citus.database` 换成 `citus.databases`。旧版本成员会拒绝没有 `database` 的 Citus 段，悄悄关闭 Citus 并改变所用的 DCS 键。
2. **ZooKeeper 的 X.509 ACL principal 若含冒号，要加 `x509:` 前缀**，否则第一个冒号前的内容被当作 scheme，ZooKeeper 拒绝该 ACL 并阻止创建 znode。
3. **验证 strict 同步行为**：`synchronous_mode_strict` 不再有 `*` 回退。所有备库断开时提交被阻塞是设计行为。依赖 `nosync` 备库或 `pg_receivewal --synchronous` 满足同步的配置不再成立。把 `name` 设为 `__patroni_strict_sync_replica_placeholder__` 的节点会拒绝启动。
4. **注意 PG 17+ 逻辑槽清理**：升级后的第一个 HA 循环，备库上非活跃、非临时的逻辑槽若 `failover=true` 且 `synced=false`，可能被自动删除。活跃槽不会删，但清理会忽略 `ignore_slots` 和 pause 模式。若有在备库直接管理的 CDC 或逻辑复制槽，升级前先确认（[CDC 文章](/zh/posts/cdc-debezium-postgresql-production-design/)）。
5. **`promoted` 显示**：提升刚完成时，`/cluster` 和 `patronictl list` 返回 `promoted` 而不是 `leader`。解析 Role 字符串的仪表盘和自动化要加上它。
6. **`site` 需要重启**：升级完成后给所有成员加 `site` 并重启 Patroni。它不是动态配置，而是本地 YAML/环境变量，reload 不生效。
7. **审阅新的动态设置**：`primary_race_backoff`（默认 0）、`synchronous_cross_site`（默认 `any`）、`manage_synchronized_standby_slots`（默认 false，需要 `synchronous_mode` 与 `use_slots`），以及 `postgresql.rewind`、`postgresql.basebackup` 的 `progress` 选项。
8. **按角色配置**：在 `parameters`、`pg_hba`、`pg_ident`、`pg_hosts` 上加 `_primary` / `_replica` / `_standby_leader` 后缀可覆盖对应角色的配置。角色专属 `parameters` 按项覆盖；`pg_hba`、`pg_ident`、`pg_hosts` 是**整表替换**。其他设置上的后缀会被忽略。
9. **failsafe 指标**：新增 `patroni_failsafe_mode_enabled` 与 `patroni_failsafe_member`，接入告警规则。
10. **Patroni 4.1.6 / 4.0.12（2026-12-14）的 PG 19 兼容**：要跑 PG 19 至少需要这个版本。它通过 `postgresql.pg_hosts` 管理 `pg_hosts.conf`，支持 PG 19 的 `CHECKPOINT (FLUSH_UNLOGGED)`、辅助后端处理、更新后的 `pg_waldump` LSN 解析，以及通过 `pg_stat_get_recovery()` 检测备库时间线。

### 6.2 etcd 3.7.5 升级清单

1. 三条线（3.7.5、3.6.18、3.5.37）都修复了 RBAC `range_end` 绕过与 rafthttp 超时，升级到所用线路的对应版本并滚动重启。
2. 升到 etcd 3.7 要确认 **v2 API 已移除**：检查脚本里有没有 `etcdctl v2` 命令、v2 discovery、v2 客户端。Patroni 用 `etcd3` 段即可。
3. 如果 Patroni 用 `username`/`password` 的专用 etcd 账号，打补丁之前该账号的键范围可能并不是真正的安全边界，检查 etcd 审计日志与访问范围。
4. 对每个成员执行 `etcdctl endpoint health`、`endpoint status`，比较升级前后的 `etcd_server_leader_changes_seen_total` 与 WAL fsync 延迟。
5. 先做 etcd 数据目录快照（`etcdctl snapshot save`）。Patroni 集群没有快照也能重建，但升级失败时回滚会慢。
6. 若定制了 Patroni 的 etcd3 TLS 设置，确认 5.0.0 的 `verify`、`verify_hostname` 保持原有行为（客户端默认），需要时显式设置。
7. 迁移或重建 etcd 成员时不要一次打破 etcd 仲裁，保持租约存活避免 Patroni 降级。

### 6.3 升到 PostgreSQL 19 时一起看的事

- **数据校验和**：PostgreSQL 18 起 `initdb` 默认开启校验和。`pg_upgrade` 要求两个集群的校验和设置一致，因此从 17 或更早且未开校验和的集群升级时，要在 `pg_upgrade` 前执行 `pg_checksums --enable`（离线），或用 `--no-data-checksums` 创建新集群。有校验和也能用 `pg_rewind`，对 HA 重新加入有利。
- **Patroni 4.1.6 以上**：包含 PG 19 GUC 校验、`pg_hosts.conf` 管理、`pg_stat_get_recovery()` 时间线检测的版本才能在 PG 19 上安全运行。
- **升级前备份**：逻辑槽、物理槽、恢复点按 [PostgreSQL 备份与 PITR 文章](/zh/posts/postgresql-backup-pitr-dr-design/)的流程预先验证，并把 `pg_upgrade` 时备库与主库的升级顺序写下来。
- **Schema 变更锁**：与升级无关，HA 期间的 `ALTER TABLE` 也要遵守[零停机 Schema 迁移](/zh/posts/zero-downtime-schema-migration/)规则，避免与 leader 切换叠加出长锁等待。

### 6.4 按症状应对故障

| 症状 | 可能原因 | 应对 |
|---|---|---|
| 写入突然卡在 `INSERT` | `synchronous_mode_strict` 下没有同步备库、`synchronous_cross_site` 过滤、备库 `nosync` | 看 `patronictl list`、`/sync`，确认 `synchronous_standby_names` 是否为 placeholder，检查备库流复制与标签 |
| `patronictl list` 没有 leader | etcd 失去仲裁、`failsafe_mode` 导致降级、租约续期失败 | etcd `endpoint health`、leader 日志中的 retry/failsafe 消息、网络 |
| 提升后 Role 一直 `promoted` | PostgreSQL 提升失败或恢复延迟、等 `restore_command` | 新 leader 的 PostgreSQL 日志、`pg_is_in_recovery()`、同步备库是否充足 |
| 旧主无法重新加入 | `pg_rewind` 条件不满足（无校验和、无 `wal_log_hints`）、缺少 WAL | Patroni `DEBUG` 日志里的 rewind 原因、`pg_rewind -c` 或 `pg_basebackup` 重建 |
| `requested timeline ... is not in the WAL archive` | 目标时间线历史断裂 | 从归档恢复 WAL 或重建 |
| 备库持续落后 | 网络、磁盘、`max_wal_senders` 饱和、`hot_standby_feedback` 导致膨胀 | `pg_stat_replication` 延迟、`pg_stat_activity` 的 recovery conflict、[VACUUM 文章](/zh/posts/postgresql-vacuum-autovacuum-tuning/) |
| 频繁故障切换 | etcd 延迟、watchdog 误触发、`loop_wait`/`ttl` 失衡、网络抖动 | etcd 指标、Patroni 日志、复查 `loop_wait + 2 × retry_timeout ≤ ttl` |
| 写路由落到副本 | HAProxy 用了 `/health` 或没设 `check port` | 改为 `/primary`、`check port 8008`、确认 `on-marked-down shutdown-sessions` |
| failsafe 一直开着 | etcd 故障或某个成员 REST 不通 | 恢复 etcd，检查 8008 防火墙与 REST `connect_address` |
| watchdog 频繁重置 | `safety_margin: -1`、`ttl` 太短、`loop_wait` 太长、主机过载 | 重算时间预算，用 `soft_noboot=1` 测试后再调 |

### 6.5 实战清单 12 项

1. 至少三台 PostgreSQL、三个 Patroni，etcd 为三台以上奇数，分布在不同的故障域。
2. `ttl`、`loop_wait`、`retry_timeout` 满足 `loop_wait + 2 × retry_timeout ≤ ttl`（默认 10 + 20 ≤ 30）。
3. 按 RPO 要求选定 `synchronous_mode`（`on`/`quorum`）与 `synchronous_node_count`，并明确决定“没有备库时是否阻塞写入”（`synchronous_mode_strict`）。
4. 在 Patroni 5.0.0 下没有节点叫 `__patroni_strict_sync_replica_placeholder__`，也没有依赖 `nosync` 或外部接收者的同步配置。
5. 开启 `use_pg_rewind: true`，所有集群具备数据校验和（PG 18+ `initdb` 默认）或 `wal_log_hints = on`。
6. watchdog 以 `mode: required`、`/dev/watchdog`、`safety_margin` 启用，验证过 `softdog` 启用与 `ttl - safety_margin - loop_wait` 预算。
7. 决定了 `failsafe_mode` 是否开启；开启的话所有成员 Patroni 已升到 5.0，并监控 `/failsafe` 与 `patroni_failsafe_*` 指标。
8. 站点感知 `site` 对所有成员设了相同值（或一个都没设），理解 `synchronous_cross_site` 的回退与 strict 行为。
9. HAProxy 使用 `/primary`（写）与 `/replica?lag=...&replication_state=streaming`（读），带 `check port 8008` 与 `on-marked-down shutdown-sessions`。`/health` 不用于路由。
10. Kubernetes 环境配置了 `/readiness`、`/liveness` 探针与 PDB，并审阅了 `promoted` 角色以及相对 `ttl` 的 `failureThreshold`。
11. etcd 升到 3.7.5 / 3.6.18 / 3.5.37 以上，落实 RBAC `range_end` 与 rafthttp 超时修复，并确认 v2 API 移除的影响。
12. 把 `patronictl list`、`/metrics`、etcd 指标、watchdog 日志串成监控，并把症状应对表（6.4 节）写进值班文档。

### 6.6 结语

PostgreSQL HA 不是“起两台副本”，而是设计**一个共识出来的 leader、它挂掉后的提升顺序，以及让旧 leader 写不进去的时间预算**。Patroni 5.0.0 把 strict 同步的 `*` 回退换成哨兵值，加入站点感知提升和 `manage_synchronized_standby_slots`，让多站点、带 CDC 的集群更易运维。etcd 3.7.5 关上了可能针对 Patroni DCS 的 RBAC 范围绕过。所以顺序总是同一个——**时间不等式 → 复制与同步模式 → etcd 与 leader 锁 → watchdog 与 failsafe → 路由与探针 → 升级与故障应对表**。

把 [PostgreSQL 19](/zh/posts/postgresql-19/) 的新特性、[备份与 PITR](/zh/posts/postgresql-backup-pitr-dr-design/) 的恢复演练、[读写分离与 PgBouncer](/zh/posts/database-read-write-split-pgbouncer-design/) 的延迟处理、[CDC 与 Debezium](/zh/posts/cdc-debezium-postgresql-production-design/) 的槽 failover，以及[分布式锁](/zh/posts/distributed-lock-design/)的 etcd revision 与 fencing 思路放在一起，故障发生时就能用数据说明哪一个节点才是真正的 leader。
