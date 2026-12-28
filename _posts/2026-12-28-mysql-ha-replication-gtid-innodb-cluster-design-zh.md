---
layout: post
title: "MySQL 8.4与9.7高可用(HA)与复制实战设计：GTID、Semi-Sync、InnoDB Cluster与Router/ProxySQL"
summary: "以 MySQL 8.4.13.1 与 9.7.4.1 LTS 为基准，梳理 GTID、Semi-Sync、Clone，InnoDB Cluster 与 Router、ProxySQL、Orchestrator 的对比，故障切换 30 秒的构成、Split-Brain 防御与 12 项运维检查清单。"
image: /img/og/mysql-ha-replication-gtid-innodb-cluster-design-zh.png
image_alt: "MySQL 8.4与9.7高可用(HA)与复制实战设计：GTID、Semi-Sync、InnoDB Cluster与Router/ProxySQL"
category: 开发
lang: zh
ref: mysql-ha-replication-gtid-innodb-cluster-design
permalink: /zh/posts/mysql-ha-replication-gtid-innodb-cluster-design/
---

<dl class="facts">
  <div><dt>MySQL 8.4 LTS</dt><dd class="long">8.4.13.1</dd></div>
  <div><dt>MySQL 9.7 LTS</dt><dd class="long">9.7.4.1</dd></div>
  <div><dt>expelTimeout 默认</dt><dd>5<small>秒</small></dd></div>
  <div><dt>实测故障切换</dt><dd class="long">24~31<small>秒</small></dd></div>
</dl>

加一台副本看起来就有了高可用，但异步复制只是把二进制日志发过去再回放而已。源库卡住的那一刻，谁成为新的源库、客户端什么时候知道、若旧源库恢复时已有别的节点接任，怎样拦住它上面的写入——这些都是复制之外的问题。在 MySQL 里，这些判断由 **Group Replication（共识）**、**MySQL Router·ProxySQL（路由）** 和 **Orchestrator（拓扑管理）** 分担。

先看一个数字。2026 年 12 月公布的一次三节点 InnoDB Cluster 实测中，在默认配置（MySQL 8.4.13、Router 8.4.10）下冻结 PRIMARY，写入停了 **24~31 秒**，其中 9 笔失败的写入发生在集群已经选出新 PRIMARY 之后。把两个设置（`expelTimeout=0` 与 Router `connect_timeout=1`）改掉，同样的场景可缩短到 **约 7.5 秒**。但这两个设置也有代价：6 秒的网络抖动就可能把成员驱逐出去。本文就以“这 30 秒从哪里来、能改什么、不能改什么”为线索，梳理 MySQL 的高可用设计。

基准版本为 **MySQL 8.4.13.1 LTS**（2026-11-24）与 **MySQL 9.7.4.1 LTS**（2026-11-24）、**MySQL Router 26.10.0**、**MySQL Shell 26.10.0.1**、**ProxySQL 3.0.13**（2026-11-28）以及 **Orchestrator 4.32.1**（2026-11-20）。第 1 章讲 2026 年末的版本版图和 11 月紧急安全补丁，第 2 章讲 GTID、Semi-Sync、并行复制与 Clone，第 3 章讲 InnoDB Cluster 与 Group Replication 的默认值，第 4 章比较 Router、ProxySQL 与 Orchestrator，第 5 章讲故障切换延迟、Split-Brain 与故障排查，第 6 章讲 InnoDB 调优和 12 项运维检查清单。

1. 2026 年末 MySQL 版本版图与影响 HA 的变更——8.4、9.7 LTS，26.10 Innovation，11 月 CSPU，9.7 下放到 Community Edition 的组件
2. GTID、Semi-Sync、并行复制与 Clone——复制平面的设计与默认值
3. InnoDB Cluster 与 Group Replication 设计——一致性级别、流控、分布式恢复与限制
4. MySQL Router vs ProxySQL、Orchestrator——流量路由与故障切换对比
5. 故障切换延迟、Split-Brain 与故障排查——30 秒的构成与 ERROR 3100、1290
6. InnoDB 调优、监控与 12 项运维检查清单

复制延迟与读写分离的应用侧设计见 [DB 读写分离与 PgBouncer 实战设计](/zh/posts/database-read-write-split-pgbouncer-design/)，其他引擎上的同一问题见 [PostgreSQL 高可用与自动故障切换设计](/zh/posts/postgresql-ha-patroni-replication-failover-design/)，InnoDB 锁与死锁见 [MySQL InnoDB 锁与死锁实战](/zh/posts/mysql-innodb-locks-and-deadlocks/)，隔离级别见 [事务隔离与 MVCC](/zh/posts/transaction-isolation-mvcc-design/)，在线变更表结构见 [零停机模式迁移](/zh/posts/zero-downtime-schema-migration/)，连接池与超时见 [超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)，关闭顺序见 [Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/)。

## 1. 2026 年末 MySQL 版本版图与影响 HA 的变更

### 1.1 你现在运行的版本处在什么位置

以 2026 年 10 月 20 日的发布和 11 月 24 日紧急安全补丁为基准，仍在支持中的只有三条线：LTS 的 **8.4** 与 **9.7**，以及 Innovation 线 **26.10**。8.0 在 2026 年 4 月结束 Extended Support，只保留 Oracle Sustaining Support；Innovation 线 26.7 已被 26.10 取代。

| 版本线 | GA · 最新补丁（2026-12） | Premier / Extended | 备注 |
|---|---|---|---|
| MySQL 8.4 LTS | 2024-04-30 · 8.4.13.1 (2026-11-24) | 2029-04 / 2032-04 | 默认禁用 `mysql_native_password` |
| MySQL 9.7 LTS | 2026-04-21 · 9.7.4.1 (2026-11-24) | 2031-04 / 2034-04 | 9.7.0 将 4 个企业版复制组件下放 CE |
| MySQL 26.10 Innovation | 2026-10-20 · 26.10.0.1 (2026-11-24) | 至下一个 Innovation | CalVer 轨道，CE 新增 Health Monitor |
| MySQL 8.0 | 2018-04 · 8.0.46 | 已结束（Premier 2025-04） | Extended 2026-04 结束，仅 Sustaining Support |
| MySQL 26.7 Innovation | 2026-07-28 · 26.7.1 (2026-08-18) | 已结束 | 已被 26.10 取代 |

8.4 的 Premier Support 到 2029 年 4 月，暂时不急，但既然已有 9.7 LTS，新集群自然应该选 9.7：它比 8.4 多两年支持期，并且 1.3 节所述的高可用可观测性组件已经进入 Community Edition。反过来，若组织已统一在 8.4，应先补丁到 9.7.4.1，再迁到 9.7 LTS 线。

### 1.2 2026 年 11 月 CSPU——服务器之外的漏洞更严重

Oracle 于 2026-11-17 发布 11 月 Critical Security Patch Update（CSPU），MySQL 源码与二进制在 2026-11-24 公开。MySQL 相关修复共 10 项，其中 3 项无需账号、可经网络利用。

| CVE | CVSS 3.1 | 组件 | 协议 | 影响范围 |
|---|---|---|---|---|
| CVE-2026-115557 | 9.8 | MySQL Shell Core Client（内置 Python） | HTTP | MySQL Shell 26.10.0 |
| CVE-2026-114952 | 9.1 | MySQL Server 客户端程序 | MySQL Protocol | 8.4.0~8.4.13、9.7.0~9.7.4、26.10 |
| CVE-2026-92392 | 8.1 | 打包的 curl | HTTP/2 | 8.4.0~8.4.13、9.7.0~9.7.4、26.10 |
| 其余 7 项 | 2.5~7.2 | 服务器（Replication、Optimizer、Logging、GIS 等） | MySQL Protocol | 需要已认证账号 |

常被引用的“最高 CVSS 9.1”只是**服务器侧**的数值。整个 CSPU 中最高分不在服务器，而在 MySQL Shell 内置 Python 的 9.8（CVE-2026-115557），只升级服务器并不能关闭它。若你用 MySQL Shell 运行 AdminAPI，Shell 也应升到 26.10.0.1。同样的修复已随 Percona Server for MySQL（8.4.13-13、9.7.4-4）和 Percona XtraDB Cluster 在 2026-12-23 前后落地。

MySQL 8.4 中 `mysql_native_password` 已默认禁用，并在 9.0 移除；8.4 起默认认证插件为 `caching_sha2_password`。HA 架构里新增的复制、Router、监控账号也不例外，旧手册里的 `IDENTIFIED WITH mysql_native_password` 在 9.7 上会直接失败。Router 26.10.0 修复了 `caching_sha2_password` 完整认证需要 TLS 组合时 `COM_CHANGE_USER` 返回 1045 的缺陷（#40022146），因此 Shell 与 Router 都应更新到最新补丁。

### 1.3 MySQL 9.7 LTS 下放到 Community Edition 的 HA 工具

9.7.0（2026-04-21）最大的变化是 4 个企业版专属复制组件和 Telemetry 进入 Community Edition。对 HA 运维而言，含义很明确：现在可以用 SQL 直接看到“复制为什么慢、集群为什么限流、谁会当上 PRIMARY”。

| 组件 | URN | 提供的内容 |
|---|---|---|
| Replication Applier Metrics | `file://component_replication_applier_metrics` | `performance_schema.replication_applier_metrics`、`replication_applier_progress_by_worker` 表：等待次数与耗时、已提交事务、事件与字节数、各 worker 进度 |
| Group Replication Flow Control Statistics | `file://component_group_replication_flow_control_stats` | `Gr_flow_control_throttle_count`、`Gr_flow_control_throttle_active_count`、`Gr_flow_control_throttle_time_sum`、`Gr_flow_control_throttle_last_throttle_timestamp` 状态变量 |
| Group Replication Resource Manager | 插件组件 | 监控各成员的 applier 与 recovery 通道延迟及内存占用，驱逐过载成员，条件恢复后再让其重新加入 |
| Group Replication Primary Election | `file://component_group_replication_elect_prefers_most_updated` | 故障切换时优先选择积压最少（最新）的从节点 |
| Telemetry | — | 向 OpenTelemetry、Prometheus 导出指标（WL #17224） |

安装与使用很简单。Applier Metrics 用 `INSTALL COMPONENT 'file://component_replication_applier_metrics';` 安装；当 `replica_parallel_workers` 为 0 时它不工作，因此必须开启并行复制。Primary Election 需要在所有成员安装组件并在每个成员设置 `group_replication_elect_prefers_most_updated.enabled=ON`；未在所有成员一致启用时会退回按权重与 UUID 顺序选择。它的状态变量是 `Gr_latest_primary_election_by_most_uptodate_members_trx_delta`（新 PRIMARY 与最领先从节点的事务差）和 `Gr_latest_primary_election_by_most_uptodate_member_timestamp`。

9.7 还改变了复制版本策略。**`replica_allow_higher_version_source`**（9.7.0，WL #17202）默认为 `ON`；设为 `OFF` 后，副本拒绝连接更高版本的源库，但同一 LTS 系列内的补丁差（例如源库 9.7.5、副本 9.7.1）仍然允许。它正是用来挡住升级期间“新版本源库挂到旧版本副本上”这类事故的开关。

另一方面，9.7.2 将 `group_replication_communication_stack` 与 `group_replication_ip_allowlist` 标记为已弃用（WL #17300）。前者用于选择 XCom 栈还是 MySQL 通信栈，而 InnoDB Cluster 的默认值已经是 `MYSQL`。若独立部署的 Group Replication 仍使用 XCom，需规划迁移到 MySQL 通信栈（支持认证与网络命名空间），因为这两个变量计划移除。

### 1.4 Router、ProxySQL、Orchestrator、Shell——工具轨道

与服务器不同，路由与管理工具的发布模式不一样。MySQL Shell 与 MySQL Router 自 26.7（2026-07-28）起改为**单版本发布模式**：8.4、9.7 系列停止，最新版本同时支持 8.4、9.7、26.10 服务器。按服务器版本号去匹配 Router 版本的习惯应当舍弃。

| 工具 | 最新版本（日期） | 与 HA 相关的变更 |
|---|---|---|
| MySQL Router | 26.10.0 (2026-10-20)、26.10.0.1 (2026-11-24) | TLS 证书、密钥、CA、CRL 无需重启异步重载（`--reload-tls`、SIGHUP）。默认密码套件移除 DHE 系。修复瞬时故障后路由被隔离（quarantine）导致 6446 再也打不开的缺陷（#38256424）、重启后 6446 RW 监听器立即关闭的缺陷（#39215253） |
| MySQL Router 26.7 | 26.7.0 (2026-07-28) | `[http_server]` 新增 `max_http_connections` 1024、`max_request_body_size` 与 `max_response_body_size` 上限 16MiB（此前无限制） |
| MySQL Shell | 26.10.0.1 (2026-11-24) | 提供 AdminAPI（`dba.createCluster`、`cluster.setOption`）。26.10.0.1 修复内置 Python 漏洞 |
| ProxySQL | 3.0.13 Stable (2026-11-28) | REST API 与 Prometheus `/metrics` 支持 HTTPS（`admin-restapi_use_ssl`），可只启动 MySQL 或只启动 PostgreSQL，修复 MySQL 报文处理内存破坏（GHSA-w9p8-gf9c-hffr），修复 `transaction_persistent` 下失败语句之后的 SELECT 脱离路由的缺陷（#6618）。3.1.13 Innovative 与 4.0.13 Plugin Chassis 为预发布 |
| Orchestrator | 4.32.1 (2026-11-20) | 自 2026-04（`4.30.0`）起由 ProxySQL 维护。修复重启恢复 Raft 状态前缓存未初始化的崩溃，以及级联复制下误报 errant GTID。内置 ProxySQL 主机组自动更新钩子 |

ProxySQL 3.0.13 是 Stable 线的安全与缺陷修复版本，但现场更常见的错误是记错监控周期。ProxySQL 有内置默认值（read_only 检查 1000ms），而打包的 `/etc/proxysql.cnf` 首次写入的是 1500ms，两者不同。第 4 章再展开。

### 1.5 典型的 InnoDB Cluster 架构

本文的基准架构是三节点 InnoDB Cluster（Group Replication 单主模式）前置 MySQL Router。应用连接 Router 的读写端口（6446）、只读端口（6447）或自动读写分离端口（6450），Router 依靠元数据缓存（默认 ttl 0.5 秒）跟踪当前 PRIMARY。

```mermaid
flowchart TB
  APP["应用 · HikariCP<br/>重试 2013 · 2003 · 1290"] --> RT["MySQL Router 26.10<br/>元数据 ttl 0.5 秒"]
  RT -->|"6446 · 6450 写入"| P["PRIMARY<br/>MySQL 8.4.13.1"]
  RT -->|"6447 读取"| S1["SECONDARY 1<br/>MySQL 8.4.13.1"]
  RT -->|"6447 读取"| S2["SECONDARY 2<br/>MySQL 8.4.13.1"]
  P -->|"共识 · 认证"| S1
  P -->|"共识 · 认证"| S2
  S1 -->|"共识 · 认证"| S2
  DBA["DBA · MySQL Shell 26.10<br/>AdminAPI"] -.->|"状态 · 切换"| P
```

在这个架构里，数据平面是 Group Replication，决策平面分成 Group Replication 的共识（谁是 PRIMARY）和 Router 的缓存（往哪发）。两者之间夹着的时间，即**怀疑 → 驱逐 → 选举 → Router 刷新**，就是第 5 章拆解的 30 秒。反过来，异步复制（一源两副本）之上叠 Orchestrator 与 ProxySQL 的经典架构依然有效，第 4 章用同一套标准比较两者。

## 2. GTID、Semi-Sync、并行复制与 Clone——复制平面设计

### 2.1 开启基于 GTID 的复制的顺序

MySQL 8.4 的默认值是 `gtid_mode=OFF`、`enforce_gtid_consistency=OFF`。要启用 GTID 必须在线切换，且一次只能前进一级；容易漏掉的是必须先设 `enforce_gtid_consistency=ON` 才能设 `gtid_mode=ON`。

```sql
-- 1) 所有服务器：只允许 GTID 安全语句
SET PERSIST enforce_gtid_consistency = ON;
-- 2) 所有服务器：新事务仍为 anonymous，复制的可带 GTID
SET PERSIST gtid_mode = OFF_PERMISSIVE;
-- 3) 所有服务器：新事务分配 GTID
SET PERSIST gtid_mode = ON_PERMISSIVE;
-- 4) 确认 anonymous 事务已消失（必须为 0）
SELECT @@GLOBAL.gtid_executed;
SHOW STATUS LIKE 'Ongoing_anonymous_transaction_count';
-- 5) 所有服务器
SET PERSIST gtid_mode = ON;
```

| `gtid_mode` | 新事务 | 复制的事务 | 使用时机 |
|---|---|---|---|
| `OFF` | anonymous | 仅 anonymous | 默认值，不用 GTID |
| `OFF_PERMISSIVE` | anonymous | anonymous 或 GTID | 切换第一步，开始接受 GTID 复制 |
| `ON_PERMISSIVE` | GTID | anonymous 或 GTID | 切换第二步，消化旧版本源库的 anonymous |
| `ON` | 仅 GTID | 仅 GTID | 目标状态，可用 `SOURCE_AUTO_POSITION=1` |

切换完成后，副本使用 `CHANGE REPLICATION SOURCE TO ... SOURCE_AUTO_POSITION=1`，按 GTID 集合而非文件与偏移连接。有了 GTID，故障切换时不需要人计算“哪个二进制日志的哪个字节”；当源库清理掉了副本仍需要的 GTID 时，会立即报 `ERROR 1236`。Group Replication 建立在 GTID 复制之上，因此 InnoDB Cluster 必然要求 GTID。

```ini
# /etc/my.cnf - 公共（source / replica）
[mysqld]
server-id                = 1
log_bin                  = mysql-bin
binlog_format            = ROW
gtid_mode                = ON
enforce_gtid_consistency = ON
log_replica_updates      = ON
binlog_expire_logs_seconds = 604800   # 默认 2592000（30 天）→ 缩短为 7 天
sync_binlog              = 1
innodb_flush_log_at_trx_commit = 1
```

`log_bin` 在 MySQL 8.4 中默认开启（只有 `--initialize` 手动初始化时关闭）。`binlog_expire_logs_seconds` 默认 2592000 秒（30 天），`binlog_expire_logs_auto_purge` 默认 `ON`。如果经常用 Clone 或新建副本，二进制日志保留期就是“多旧的副本还能增量追上”的上限，因此要把保留期和磁盘一起算，而不是默认留 30 天把磁盘吃满。

### 2.2 Semi-Sync——提交路径与 AFTER_SYNC vs AFTER_COMMIT

Semi-Sync 服务于**异步复制拓扑**：源库至少收到一台副本的 ACK 后才向客户端返回提交成功。Group Replication 通过自身的多数派认证解决同一问题，所以 InnoDB Cluster 不需要再开 Semi-Sync 插件。

```sql
-- 源库
INSTALL PLUGIN rpl_semi_sync_source SONAME 'semisync_source.so';
-- 副本
INSTALL PLUGIN rpl_semi_sync_replica SONAME 'semisync_replica.so';
-- 两侧 my.cnf 或 SET GLOBAL
-- rpl_semi_sync_source_enabled = ON
-- rpl_semi_sync_replica_enabled = ON
```

| 变量 | 默认值 | 含义 |
|---|---|---|
| `rpl_semi_sync_source_enabled` | `OFF` | 源库启用 Semi-Sync |
| `rpl_semi_sync_replica_enabled` | `OFF` | 副本回送 ACK |
| `rpl_semi_sync_source_timeout` | `10000`ms | ACK 等待上限，超时降级为异步 |
| `rpl_semi_sync_source_wait_for_replica_count` | `1` | 每个事务需要的 ACK 数 |
| `rpl_semi_sync_source_wait_no_replica` | `ON` | 等待期间副本数减少也继续等到超时 |
| `rpl_semi_sync_source_wait_point` | `AFTER_SYNC` | 等待 ACK 的时点 |

```mermaid
sequenceDiagram
  participant A as 应用程序
  participant S as SOURCE
  participant B as 二进制日志
  participant R as REPLICA
  A->>S: COMMIT
  S->>B: 写入事务并 fsync
  S->>R: 发送事件
  R->>R: 写中继日志后返回 ACK
  R-->>S: 收到 ACK
  S->>S: 提交 InnoDB 并返回 OK
  Note over S,R: 默认 AFTER_SYNC，ACK 之前其他客户端看不到提交
```

| 项目 | `AFTER_SYNC`（默认） | `AFTER_COMMIT` |
|---|---|---|
| 等待 ACK 的时点 | 二进制日志 fsync 之后、InnoDB 提交之前 | InnoDB 提交之后、返回客户端之前 |
| 对其他客户端的可见性 | ACK 后才公开提交，所有客户端同时看到 | 提交后、ACK 前其他客户端已能看到 |
| 源库故障时的丢失 | 已 ACK 的事务在副本中继日志里 → 不丢 | 其他客户端看到却未 ACK 的提交可能丢失（幻读） |
| 故障后复用源库 | 二进制日志可能含未提交事务，冲突风险 → 弃用源库 | — |
| 延迟 | 提交延迟增加一次 ACK 往返 | 相同 |

运维中最容易忽视的是**超时降级**。副本变慢或断连时，源库等满 10 秒就退回异步，之后的提交都可能丢失。`Rpl_semi_sync_source_status` 为 1 表示正在等待有响应的副本，为 0 表示已禁用或已降级；`Rpl_semi_sync_source_no_tx` 是未以 Semi-Sync 提交的事务数，`Rpl_semi_sync_source_yes_tx` 是已收到 ACK 的数量。不监控这三个值，就会出现“开了 Semi-Sync”与实际保证不一致的瞬间。

### 2.3 并行复制——8.4 的默认值已经是多线程

MySQL 8.4 副本默认值为 `replica_parallel_workers=4`、`replica_preserve_commit_order=ON`、`replica_parallel_type=LOGICAL_CLOCK`，也就是说无需任何配置就按多线程回放。`replica_parallel_workers=0` 已弃用并告警，想要单线程应设为 1。`replica_preserve_commit_order=ON` 让 worker 按中继日志顺序提交，保证“最后执行的事务之前都已执行”这一前提成立；若为 OFF，提交顺序会乱，日志与恢复时可能出现已执行事务集的空洞。

| 变量 | MySQL 8.4 默认值 | 说明 |
|---|---|---|
| `replica_parallel_workers` | `4` | `0` 已弃用。设为 1 时单 worker 加协调线程，自动保序 |
| `replica_preserve_commit_order` | `ON` | 仅在 `LOGICAL_CLOCK` 下可开启 |
| `replica_parallel_type` | `LOGICAL_CLOCK` | 已弃用。`DATABASE` 并行化计划移除 |
| `binlog_transaction_dependency_tracking` | 无 | 8.4.0 移除。服务器始终以 WRITESET 方式记录依赖 |
| `replica_allow_higher_version_source` | `ON`（9.7.0+） | 设为 `OFF` 拒绝更高版本源库（同 LTS 补丁允许） |

`binlog_transaction_dependency_tracking` 在 8.4.0 被移除，意味着照搬旧的 my.cnf 会让服务器直接启动失败（设置已移除的变量会报错）。现在服务器始终以 WRITESET 方式写入事务依赖信息，副本据此并行回放。9.7 中 Applier Metrics 组件把“等待空闲 worker 的时间（WAITS_FOR_AVAILABLE_WORKER）”与“等待依赖事务提交的时间（WAITS_COMMIT_SCHEDULE_DEPENDENCY）”分开显示，可以作为判断复制延迟来自源库过载还是副本磁盘的依据。

### 2.4 Semi-Sync、并行化与持久性默认值

降低复制延迟最可靠的办法，是让副本在同一时刻能回放更多事务。InnoDB 在事务提交时确定依赖信息，因此短小频繁的事务更利于并行；反之，一个改动数十万行的事务会让副本单 worker 一直忙到它结束。这与 3.6 节 Group Replication 的事务大小限制同源。

持久性默认值为 `innodb_flush_log_at_trx_commit=1`、`sync_binlog=1`。把它们调低（例如 2 与 0）会减少每次提交的 fsync、提高吞吐，但操作系统崩溃时可能丢失最多 1 秒的提交，Semi-Sync 的“不丢失”也随之失效。`AFTER_SYNC` 是在二进制日志 fsync 之后等待 ACK，所以“副本有副本”与“源库 InnoDB 已落盘”是两回事。该模式的前提是故障后不再复用旧源库。

### 2.5 Clone Plugin——新副本与集群成员的供给

用空数据目录启动新副本或 Group Replication 成员，需要重新回放数以亿计的事务。Clone 插件把 donor（供体）的物理数据作为一致快照整体复制，并一并转移复制坐标，为接收方建立“从这个点往后追即可”的起点。

```sql
-- 供体与接收方都执行
INSTALL PLUGIN clone SONAME 'mysql_clone.so';
-- 在供体设置允许列表（含接收方主机）
SET GLOBAL clone_valid_donor_list = 'db1.internal:3306';
-- 在接收方执行（其数据目录会被清空并重启）
CLONE INSTANCE FROM 'clone_user'@'db2.internal':3306
  IDENTIFIED BY '***'
  DATA DIRECTORY = '/var/lib/mysql';
-- 查看进度
SELECT STATE, ERROR_NO, BINLOG_FILE, BINLOG_POSITION, GTID_EXECUTED
FROM performance_schema.clone_status;
```

| 项目 | 内容 |
|---|---|
| 被传输的内容 | InnoDB 数据与系统表、复制元数据（`mysql.slave_master_info` 等）、二进制日志位置（`BINLOG_FILE`、`BINLOG_POSITION`）、`gtid_executed` 集合 |
| 不被传输的内容 | 二进制日志文件与中继日志文件本身 |
| 因此需要 | 在供体清理二进制日志之前挂上副本，否则握手失败。原则是“复制完立即加入” |
| 接收方注意 | 数据目录会被清空覆盖，必须先备份。流程包含 `RESTART` 阶段，服务器会重启 |
| 进度阶段 | `DROP DATA` → `FILE COPY` → `PAGE COPY` → `REDO COPY` → `FILE SYNC` → `RESTART` → `RECOVERY`（`performance_schema.clone_progress`） |

Group Replication 将 Clone 内嵌于分布式恢复：当加入成员与供体的事务差超过 `group_replication_clone_threshold`，或所需二进制日志已被清理而无法增量传输时，会自动执行远程 Clone。但要注意**默认值是 `9223372036854775807`（最大值）**，所以默认情况下几乎总是先尝试二进制日志增量，Clone 只在无法增量时触发。`group_replication_start_on_boot=ON` 时，Clone 后的重启由集群自动处理。文档也警告：把阈值设低，Clone 期间新事务超过阈值会再次触发 Clone，甚至无限循环；因此运维中保持默认值，并用二进制日志保留期保证增量可行更稳妥。

| 方式 | 速度 | 一致性起点 | 对供体的压力 | 适用场景 |
|---|---|---|---|---|
| Clone | 物理复制，最快 | 二进制日志位置 + GTID | 供体磁盘读 | 新副本、长期离线成员重入、大延迟恢复 |
| `mysqldump --single-transaction` / `mysqlpump` | 与数据量成正比 | 一致快照 + 坐标 | 供体 CPU 与 IO | 小规模、过滤、逻辑迁移 |
| 空实例回放复制 | 最慢 | GTID 自动定位 | 供体二进制日志读 | 差距小、历史短时 |

## 3. InnoDB Cluster 与 Group Replication 设计

### 3.1 三节点集群的创建与端口

InnoDB Cluster 是 Group Replication、MySQL Shell AdminAPI 与元数据模式（`mysql_innodb_cluster_metadata`）的组合。逐个准备实例，创建集群后再添加从节点。默认端口为 MySQL 3306、X Protocol 33060、组通信（`group_replication_local_address`）33061。组通信端口必须在主机间开放，一个组最多 9 个成员。

```javascript
// MySQL Shell (JavaScript) - 准备实例
dba.configureInstance('admin@db1:3306', {
  clusterAdmin: 'clusteradmin',
  restart: true
});

// 创建集群（8.4 默认 consistency = BEFORE_ON_PRIMARY_FAILOVER）
var cluster = dba.createCluster('shop', {
  localAddress: 'db1:33061',
  expelTimeout: 5
});

// 添加从节点 - 选择恢复方式
cluster.addInstance('admin@db2:3306', { recoveryMethod: 'clone' });
cluster.addInstance('admin@db3:3306', { recoveryMethod: 'clone' });

cluster.status({ extended: 2 });
```

`cluster.addInstance()` 的 `recoveryMethod` 可取 `auto`、`clone`、`incremental`。`auto` 根据差距决定，需要 Clone 时会重启接收方实例。三节点以上时由某个从节点担任 Clone 供体，需同时考虑它的磁盘与二进制日志负载。

### 3.2 Group Replication 默认值——8.4 改变了什么

MySQL 8.4 改了两个 Group Replication 默认值：`group_replication_consistency` 从 `EVENTUAL` 改为 **`BEFORE_ON_PRIMARY_FAILOVER`**，`group_replication_exit_state_action` 从 `READ_ONLY` 改为 **`OFFLINE_MODE`**。两者都是在默认情况下挡住故障切换后异常读写变化的方向。

| 变量 | 8.4 默认值 | 含义 |
|---|---|---|
| `group_replication_single_primary_mode` | `ON` | 一台 PRIMARY 接受写入，其余为 SECONDARY |
| `group_replication_consistency` | `BEFORE_ON_PRIMARY_FAILOVER` | 新 PRIMARY 回放完积压之前，暂缓新事务 |
| `group_replication_exit_state_action` | `OFFLINE_MODE` | 非预期离开集群时 `offline_mode=ON` 且 `super_read_only=ON` |
| `group_replication_member_expel_timeout` | `5` 秒 | 产生怀疑后到驱逐的额外等待（初始 5 秒检测另计） |
| `group_replication_autorejoin_tries` | `3` | 被驱逐后自动重入 3 次，每次间隔 5 分钟 |
| `group_replication_unreachable_majority_timeout` | `0` | 无法联系多数派的少数派分区无限等待 |
| `group_replication_transaction_size_limit` | `150000000` 字节（约 143MiB） | 超过的事务回滚且不会广播 |
| `group_replication_message_cache_size` | `1073741824`（1GiB） | 为可能重连的成员保留错过的消息 |
| `group_replication_flow_control_certifier_threshold` | `25000` | 认证队列积压达到阈值触发流控 |
| `group_replication_flow_control_applier_threshold` | `25000` | 回放队列积压阈值 |
| `group_replication_communication_stack` | `XCOM`（独立 GR）／`MYSQL`（InnoDB Cluster） | 9.7.2 已弃用 |
| `group_replication_auto_increment_increment` | `7` | 多主自动增量步长（覆盖最多 9 成员） |

解读 `group_replication_member_expel_timeout` 时要注意前面还有“5 秒检测期”。按文档说法，默认值 5 表示**“5 秒检测后产生怀疑，再等 5 秒才可能被驱逐”**。实现上还会叠加额外时间，这正是第 5 章实测中 `expelTimeout=1` 与 `5` 都在 21 秒左右才选出的原因。

### 3.3 事务一致性级别——保证什么、付出什么

与异步复制不同，Group Replication 的写入本身就经过集群多数派认证（certification）。但“PRIMARY 提交的事务何时在 SECONDARY 可见”由 `group_replication_consistency` 决定，8.4 默认为 `BEFORE_ON_PRIMARY_FAILOVER`。

| 级别 | 写延迟 | 读延迟 | 保证 |
|---|---|---|---|
| `EVENTUAL` | 无 | 无 | 最终一致。故障切换后可能读到旧值 |
| `BEFORE_ON_PRIMARY_FAILOVER`（默认） | 无 | 仅故障切换时 | 新 PRIMARY 回放完积压前暂缓新事务；平时读仍然快 |
| `BEFORE` | 等待先前事务完成 | 等待先前事务完成 | 任意成员读取都能看到先前提交 |
| `AFTER` | 等待其他成员回放 | 无 | 本事务结束后所有成员都能看到变更；适合读多写少 |
| `BEFORE_AND_AFTER` | 两头都等 | 等待先前完成 | 保证最强，代价最高 |

实践中保持全局 `BEFORE_ON_PRIMARY_FAILOVER`，只把“写完立刻要读”的请求在会话级设为 `SET SESSION group_replication_consistency = 'BEFORE';` 性价比最高。`AFTER` 只适合读占主导的集群，写入比例高的 OLTP 中提交延迟会明显增加。

### 3.4 流控与 9.7 的可观测性

集群里的慢成员会拖住所有人。当某成员的回放队列（或认证队列）超过阈值 25000，Group Replication 会对较快成员的写入限流（throttle），给慢成员追赶时间。这就是流控，“写入延迟为什么突然上升”的很多时刻都出于此。

MySQL 9.7 Community Edition 可以直接用状态变量看到流控。

```sql
INSTALL COMPONENT 'file://component_group_replication_flow_control_stats';
SELECT VARIABLE_NAME, VARIABLE_VALUE
FROM performance_schema.global_status
WHERE VARIABLE_NAME LIKE 'Gr_flow_control%';
-- Gr_flow_control_throttle_active_count  当前被限流的事务数
-- Gr_flow_control_throttle_count         累计限流次数
-- Gr_flow_control_throttle_time_sum      累计限流时间（微秒）
-- Gr_flow_control_throttle_last_throttle_timestamp  最近一次限流时刻
```

这些变量是成员作用域，在服务器重启、集群引导、新成员加入时重置，也就是看“最近一次成员加入以来限流了多少”。若 `throttle_time_sum` 持续增长，应先排查慢成员的磁盘、CPU 或网络；同时也要理解 9.7 下放到 CE 的 Resource Manager 会驱逐、再重入延迟过大的成员——被驱逐的成员进入 `ERROR`，重入时走 Clone 或二进制日志状态传输。

### 3.5 基于 Clone 的分布式恢复与重入

成员被驱逐或长时间停机后回来时，集群开始分布式恢复。它先通过 `group_replication_recovery` 通道追供体的二进制日志（增量）；若不可行或差距超过 `group_replication_clone_threshold`，则执行 Clone。Clone 会清掉该成员原有的数据字典与 errant 事务，换成供体的快照。因此与其先担心“恢复后数据对不对”，不如先确认“是否发生了 Clone”。

```sql
-- 成员状态与通道状态
SELECT MEMBER_HOST, MEMBER_PORT, MEMBER_STATE, MEMBER_ROLE, MEMBER_VERSION
FROM performance_schema.replication_group_members;

SELECT CHANNEL_NAME, SERVICE_STATE, LAST_ERROR_MESSAGE
FROM performance_schema.replication_connection_status;

SELECT CHANNEL_NAME, WORKER_ID, APPLYING_TRANSACTION, LAST_APPLIED_TRANSACTION, APPLYING_TRANSACTION_ORIGINAL_COMMIT_TIMESTAMP
FROM performance_schema.replication_applier_status_by_worker
WHERE CHANNEL_NAME = 'group_replication_applier';
```

### 3.6 Group Replication 的限制与应对

Group Replication 不是万能的。若设计忽略了文档列出的限制，在故障切换瞬间或批量操作时就会立刻出问题。

| 限制 | 内容 | 应对 |
|---|---|---|
| 存储引擎 | 仅 InnoDB；包括临时表在内的 MEMORY 等引擎可能报错 | `disabled_storage_engines="MyISAM,BLACKHOLE,FEDERATED,ARCHIVE,MEMORY"` |
| 主键 | 每张表都需要 PK 或非空唯一键 | 迁移阶段清理无 PK 的表；评估 `sql_require_primary_key=ON` |
| 事务大小 | 超过默认 150,000,000 字节（约 143MiB）会回滚，可能表现为 `ERROR 3100` | 拆分批次；临时提高上限可行但增加内存与带宽负担 |
| 成员数 | 最多 9 | 3、5、7 的奇数。5 台以上需考虑 WAN 延迟 |
| 多主模式 | `SERIALIZABLE` 被拒；`CASCADE` 外键被拒（`enforce_update_everywhere_checks=ON` 时）；`SELECT ... FOR UPDATE` 会死锁；间隙锁不参与认证 | 默认单主。多主仅配 `READ COMMITTED` 且清楚限制时有限使用 |
| DDL | 多主模式下不同成员的并发 DDL 不被冲突检测覆盖 | DDL 仅在 PRIMARY、由单一发布管道执行 |
| 重型 DDL 与锁 | DDL 同样经过集群认证，长 DDL 会引发流控与超时 | 参考[零停机模式迁移](/zh/posts/zero-downtime-schema-migration/)的 expand-contract 模式 |

## 4. MySQL Router vs ProxySQL、Orchestrator——流量路由与故障切换对比

### 4.1 MySQL Router 26.10——端口、元数据缓存、配置

Router 读取 InnoDB Cluster 元数据来区分 PRIMARY 与 SECONDARY，并把连接转给合适的节点。`--bootstrap` 生成的配置默认包含以下端口。

| 端口 | 协议 · 目标 | 说明 |
|---|---|---|
| 6446 | Classic · PRIMARY | 读写共用，`first-available` |
| 6447 | Classic · SECONDARY | 只读，`round-robin-with-fallback` |
| 6448 | X Protocol · PRIMARY | 文档存储、X DevAPI |
| 6449 | X Protocol · SECONDARY | |
| 6450 | Classic · PRIMARY + SECONDARY | 读写分离路由（`[routing:read_write_split]`、`access_mode=auto`、`connection_sharing=1`） |

6450 端口在 bootstrap 时默认生成，可用 `--disable-rw-split` 关闭。会话级可执行 `ROUTER SET access_mode='read_write'` 或 `query_attribute router.access_mode read_write`；`wait_for_my_writes=1` 时读查询会等待“本会话最后一次写入的事务”可见（等待上限 `wait_for_my_writes_timeout` 默认 1 秒，超时回退 PRIMARY）。但它不能防止“先读后写”事务的更新丢失，因此读写同事务的路径应明确走 6446 或 6450 之一。

```ini
# /etc/mysqlrouter/mysqlrouter.conf - bootstrap 之后需关注的部分
[DEFAULT]
connect_timeout=5          # bootstrap 写入的值。同机房可测试 1~2
max_idle_server_connections=64

[metadata_cache:shop]
cluster_type=gr
router_id=1
user=mysql_router1_xxxx
metadata_cluster=shop
ttl=0.5                    # 默认 0.5 秒；--conf-use-gr-notifications 时 ttl=60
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

使用 `use_gr_notifications=1`（bootstrap 时 `--conf-use-gr-notifications`）后，成员通过 X Protocol 端口推送成员变更，`ttl` 可以放大到 60 秒。反之在默认（`use_gr_notifications=0`、`ttl=0.5`）下，Router 每 0.5 秒刷新元数据，故障时每次尝试已停止的 PRIMARY 都要等 `connect_timeout`（默认 5 秒）。第 5 章的 30 秒就是这两段时间叠加的结果。

Router 26.10.0 有两个值得记住的运维变更。其一，TLS 证书、CA、CRL 可通过 `mysqlrouter --reload-tls` 或 `systemctl reload mysqlrouter.service` 热重载（文件路径、TLS 模式、密码列表不变）。其二，瞬时网络故障把所有目标隔离（quarantine）、导致 6446 监听器关闭后即使后端恢复也打不开的缺陷（#38256424）已修复。遇到这个缺陷会表现为“节点都活着但 Router 什么都不发”，仅凭这一点就值得升级到 26.10 以上。

### 4.2 ProxySQL 3.0.13——主机组模型与监控默认值

与 Router 不同，ProxySQL 基于主机组（writer 10、reader 20、offline 30 等）的规则来分流。它分别有面向 Group Replication 的 `mysql_group_replication_hostgroups` 和面向异步复制的 `mysql_replication_hostgroups`。GR 成员监控自 ProxySQL 3.0.2（2025-08-06）起支持 MySQL 8.4 与 9.x，因此与 8.4/9.7 服务器搭配时应使用 3.0.13 以上。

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

下表的变量均带 `mysql-monitor_` 前缀；默认值列按“内置默认值 / 打包 proxysql.cnf”顺序给出。

| 变量（`mysql-monitor_` 前缀） | 内置默认值 / 打包 | 含义 |
|---|---|---|
| `read_only_interval` | 1000ms / 1500ms | `read_only` 检查周期 |
| `read_only_timeout` | 800ms / 500ms | 单次检查超时 |
| `ping_interval` | 8000ms / 10000ms | ping 周期 |
| `ping_timeout` | 1000ms / 500ms | ping 超时 |
| `ping_max_failures` | 3 / 3 | 连续失败后摘除节点并断开连接 |
| `groupreplication_healthcheck_interval` | 5000ms / 5000ms | GR 状态检查周期 |
| `groupreplication_max_transactions_behind_count` | 3 / 3 | `max_transactions_behind` 连续超限多少次进入 SHUNNED |

这里常见的误解是“ProxySQL 默认轮询 1500ms”。二进制内置默认值是 1000ms，1500ms 是打包配置文件首次启动时写入的值（该文件还会把 ping 设为 10000ms、read_only timeout 设为 500ms 等）。在运维文档里用 `SELECT * FROM runtime_global_variables WHERE variable_name LIKE 'mysql-monitor_read_only%';` 确认当前生效值并记录下来才准确。

ProxySQL 放在 Group Replication 前面时，最关键的延迟来自 **read_only 检查周期**。新晋升的 PRIMARY 变为 `read_only=0`，旧 PRIMARY 变为 `super_read_only=1`。ProxySQL 要等下一次 read_only 轮询才知道晋升，再把节点移入 writer 主机组。这段时间（默认 1000~1500ms 加超时）里仍发往旧 writer 的写入会被 **`ERROR 1290`**（super-read-only）拒绝。若应用对 1290 做短退避重试，这个窗口大部分可以被吸收。`transaction_persistent=1` 防止事务内的 SELECT 漏到 reader；3.0.13 修复了“失败的 INSERT 之后的 SELECT 不留在 writer”的缺陷（#6618），依赖该配置时需升级。

### 4.3 Orchestrator 4.32.1——异步拓扑的自动故障切换

没有 InnoDB Cluster 的传统架构（一源 N 副本）中，Orchestrator 承担同样的职责：定期发现并保存拓扑，用 Raft 共识（建议三节点）选出 leader 并执行自动恢复。2026 年 4 月起 ProxySQL 接手维护，内置了直接更新 ProxySQL 主机组的钩子（Pre-failover 把旧 master 在 ProxySQL 中置为 `OFFLINE_SOFT` 退场，Post-failover 重新分配 writer/reader 主机组）。

| 项目 | Orchestrator + ProxySQL | InnoDB Cluster + Router |
|---|---|---|
| 复制方式 | 异步（或 Semi-Sync）一源多副本 | Group Replication 共识 |
| 数据丢失 | 异步时可能丢失，Semi-Sync 缓解 | 多数派认证下实际不丢（但少数派分区拒绝写入） |
| 切换决策者 | Orchestrator（Raft leader） | 集群成员自身 |
| Split-Brain 防御 | `super_read_only`、隔离钩子、errant GTID 检查 | 无多数派即 `ERROR 3100`、OFFLINE_MODE |
| 流量路由 | ProxySQL（需单独部署） | MySQL Router（官方，集群元数据缓存） |
| 运维负担 | 两种组件加 Raft | 一种组件（GR 内置）加 Router |
| 适用场景 | 既有异步拓扑、以读扩展为主、PostgreSQL 也想用同一工具 | 新服务、强一致与自动切换优先 |

Orchestrator 的 `PreFailoverProcesses` 钩子是在切换前隔离旧 master 的位置。若不在这里挂上 `SET GLOBAL super_read_only=ON` 或 ProxySQL 的 `OFFLINE_SOFT` 切换，旧 master 还活着而新 master 已晋升的瞬间就可能出现双写。4.32.1 修复了级联复制中未把中间服务器 `Master_UUID` 纳入 ancestry、把正常事务误判为 errant GTID 的问题；也修复了 Raft 成员重启时在恢复状态前未初始化缓存导致崩溃的问题，因此低于 4.32.x 建议升级。

### 4.4 Router vs ProxySQL——按什么标准选

| 标准 | MySQL Router 26.10 | ProxySQL 3.0.13 |
|---|---|---|
| 安装与配置 | 一次 `--bootstrap` 连接集群元数据 | 向 Admin 表写入服务器、主机组、查询规则 |
| 集群感知 | 直接读取 InnoDB Cluster 元数据 | 轮询 GR（read_only、成员状态、延迟）并重排主机组 |
| 读写分离 | 6447（只读）、6450（自动分离） | 查询规则（`^SELECT`）路由 |
| 切换反映 | metadata ttl 0.5 秒 + connect_timeout | read_only 轮询周期（1~1.5 秒） |
| 查询缓存、多路复用、防火墙 | 无 | 查询缓存、连接多路复用、查询防火墙、镜像 |
| 协议 | Classic、X Protocol | MySQL、PostgreSQL（3.x） |
| 运维观测 | 日志 + Router REST API（8443） | Admin 统计表、Prometheus（3.0.13 支持 HTTPS） |
| 典型故障模式 | 刷新元数据时等待 `connect_timeout` | 晋升传播期内的 `ERROR 1290` |
| 许可 | GPL（Oracle 官方） | GPLv3 加开源 |

归纳起来：**使用 InnoDB Cluster 时 Router 是默认选择**，无需额外部署即可跟随集群元数据，并自带 6450 读写分离与 `wait_for_my_writes`。ProxySQL 适用于异步拓扑，或需要查询缓存、路由规则、多路复用等其特有功能的场景。两者不必同时使用，叠两层缓存与轮询只会把故障切换延迟加两遍。Orchestrator 并不与 Router、ProxySQL 竞争，它是异步拓扑中决定“谁来晋升”的故障切换控制器。

### 4.5 路由设计中容易犯的错误

1. **把 6446 与 6447 当作独立连接池却又期待读后写一致。** 6447 读到的值可能不是最新，同一事务内又读又写时延迟会纠缠。
2. **把 6450 的 `wait_for_my_writes` 当万能。** 它只等待本会话最后一次写入，不防止并发更新丢失；涉及更新丢失的路径应发往 6446。
3. **不理解 ProxySQL 的 `writer_is_also_reader`。** 默认 0 时 PRIMARY 不进入 reader 主机组，单节点故障时读容量会比预期下降更多；需要读容量时评估 `1`（writer 也做 reader）或 `2`（仅 backup writer 做 reader）。
4. **应用不重试故障期间的错误。** Router 切换期间会返回 `ERROR 2013`（连接中断）、`ERROR 2003`（连接被拒），ProxySQL 前面还会有 `ERROR 1290`。若连接池或封装层没有对这三类做短退避重试，即使有 HA，故障也会直接成为用户可见的错误。

## 5. 故障切换延迟、Split-Brain 与故障排查

### 5.1 30 秒的构成——实测时间线

2026 年 12 月 1 日公布的一次三节点 InnoDB Cluster 实测（MySQL 8.4.13、Router 8.4.10）用数字说明了“默认配置下切换很慢”。方法是冻结 PRIMARY（db1），同时客户端每 0.2 秒写入一笔订单。

| 时刻 | 事件 | 说明 |
|---|---|---|
| 0 秒 | PRIMARY 冻结 | TCP 仍接受连接，但收不到 MySQL 握手包 |
| 5 秒 | 其他成员产生怀疑 | 初始检测期 5 秒 |
| 15.7 秒 | Router 停止向 db1 发送新连接 | Router 重新读取元数据时先碰到 db1，等待 `connect_timeout` 5 秒；6446 监听关闭，客户端收到 `ERROR 2003` |
| 21.6 秒 | 驱逐完成，选出新 PRIMARY（db2） | `member_expel_timeout=5` 却用了 21 秒左右，推测与未文档化的复查周期有关 |
| 30.8 秒 | Router 重新开放 6446，首次写入成功 | Router 跟上新 PRIMARY 又多花了 8~9 秒 |

默认配置下写入中断为 24~31 秒（冻结 db1 时 30.8 秒与 30.4 秒，冻结 db2 时 24.2 秒——因为 Router 先从 db1 得到响应）。还有 9 笔失败写入发生在集群已选出新 PRIMARY 之后，原因只是 Router 关着 6446 监听器。

能缩短的是两处。实验中 `cluster.setOption('expelTimeout', 0)` 把选举时刻提前到 6.3 秒（`1` 与 `5` 同为 21.4 秒）；Router `[DEFAULT]` 的 `connect_timeout=1` 把 Router 继续向 db1 发送的时长从 15.7 秒提前到 7.6 秒。两者同时启用、冻结 db2 的场景中，**7.5 秒**即恢复写入，且 6446 端口从未关闭。

```mermaid
flowchart TB
  T0["0 秒<br/>PRIMARY 冻结<br/>TCP 仍可连接"] --> T1["5 秒<br/>其他成员产生怀疑"]
  T1 --> T2["15.7 秒<br/>Router 元数据刷新失败<br/>6446 停止监听并断开连接"]
  T2 --> T3["21.6 秒<br/>驱逐完成<br/>选出新 PRIMARY"]
  T3 --> T4["30.8 秒<br/>Router 6446 重新开放<br/>首次写入成功"]
  T1 -.-> T5["expelTimeout 0<br/>6.3 秒选出"]
  T5 -.-> T6["同时 connect_timeout 1<br/>约 7.5 秒恢复写入"]
```

| 设置 | 默认值 | 调优 | 缩短的区间 | 代价 |
|---|---|---|---|---|
| `expelTimeout` | 5 秒 | 0 秒 | 怀疑到驱逐选举的 21 秒级 → 6.3 秒 | 6 秒网络抖动也会驱逐成员。8.0.21 之前的默认值是 0 |
| Router `connect_timeout` | 5 秒 | 1 秒 | 等待已故 PRIMARY 的时间 15.7 → 7.6 秒 | 同机房宽裕，跨地域太短 |
| `autorejoin_tries` | 3 | 0~1 | 不是恢复时间；缩短误驱逐后 5 分钟×3 的重入等待 | 放弃自动重入 |
| Router `ttl` / notifications | 0.5 秒 / off | 60 秒 / on | 降低元数据轮询负载 | 通知延迟、依赖 X Protocol 端口 |

表中的 `expelTimeout` 是 AdminAPI 选项 `group_replication_member_expel_timeout` 的简写，`autorejoin_tries` 是 `group_replication_autorejoin_tries` 的简写。

要注意这些数字来自单一实验环境（同一网络、Linux、8.4.13）。尤其是 `expelTimeout=1` 与 `5` 同为 21 秒级，说明把 expel timeout 稍微调小没有效果；想缩短就得在 0 与足够大的值（如 10~30 秒，用于容忍抖动）之间有意选择。网络不稳定的环境应避免 0；若 RTO 目标是“30 秒内交棒”，则组合使用 `expelTimeout=0` 与 Router `connect_timeout` 调优，并接受误驱逐后 Clone 与重入的代价。

### 5.2 通过 Router 设置缩短延迟

Router 侧可以动的有三个值。

- `[DEFAULT] connect_timeout`：bootstrap 写入 5。同一网络内可降到 1~2 秒，减少对已故节点的等待。
- `[metadata_cache] ttl`：默认 0.5 秒。使用成员通过 X Protocol 推送变更的 `--conf-use-gr-notifications`（`use_gr_notifications=1`）后，ttl 可提高到 60 以减少轮询负载。但通知来不了时（例如 X Protocol 端口被阻断），会在 ttl 期间使用旧信息。
- `[routing:*] routing_strategy`：读路由为 `round-robin-with-fallback`，SECONDARY 全部宕机时会回退到 PRIMARY。若不希望读负载压到 PRIMARY，需按此回退前提设计容量。

应用侧，若连接池（HikariCP 等）的 `connectionTimeout` 比 Router 的切换时间更短，获取连接会先失败。连接池获取超时应长于预期的切换时间（例如 30 秒以上），或用封装层对 `2013`、`2003`、`1290` 做短退避重试。连接池与超时预算可直接套用[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)的分层预算。

### 5.3 Split-Brain 防御——ERROR 3100 与 1290

Split-Brain 指网络分裂后两边都认为自己才是 PRIMARY。Group Replication 用多数派法定人数（quorum）防止这种情况：三节点中有一台被隔离，它拿不到多数派，任何事务都无法通过认证。

```mermaid
flowchart TB
  W["写入到达旧 PRIMARY<br/>read_only OFF"] --> Q{"能联系到多数派?"}
  Q -->|"是"| OK["认证通过<br/>正常提交"]
  Q -->|"否"| E3100["before_commit 观察者失败<br/>ERROR 3100 回滚"]
  E3100 --> EXIT["被驱逐时 OFFLINE_MODE<br/>断开连接<br/>super_read_only ON"]
  EXIT --> E1290["之后的写入 ERROR 1290<br/>或被 OFFLINE_MODE 拒绝"]
  E1290 --> RETRY["客户端重试<br/>Router 转向新 PRIMARY"]
  RETRY --> NEW["新 PRIMARY<br/>保持默认一致性<br/>回放积压后恢复"]
```

- **`ERROR 3100 (HY000): Error on observer while running replication hook 'before_commit'.`** 失去多数派的成员在提交前的观察者钩子处失败。8.4 默认 `exit_state_action=OFFLINE_MODE` 会同时设置 `offline_mode=ON` 与 `super_read_only=ON`，普通客户端连接在下次请求时被断开、新连接被拒，只有拥有 `CONNECTION_ADMIN` 权限的账号能进入。
- **`ERROR 1290 (HY000): The MySQL server is running with the --super-read-only option so it cannot execute this statement`** 写入落在 SECONDARY 或已被驱逐的成员上，连接是在故障切换前路由过去的。Router 的 ttl 0.5 秒或 ProxySQL 轮询周期（1~1.5 秒）内发往旧 PRIMARY 的写入以这个错误被拒绝，正是设计中的防线。
- **`group_replication_unreachable_majority_timeout`** 默认值 0 表示“少数派分区永远等待”：它保持状态、只拒绝写入。运维人员可以用 `cluster.forceQuorumUsingPartitionOf(...)` 强行建立法定人数，但这会把另一侧分区逐出集群，风险很高。更安全的做法是预先在多数派节点设置 `group_replication_unreachable_majority_timeout`（例如 30 秒）与 `exit_state_action=ABORT_SERVER`，让落败的一侧自行退场。
- **启动时 `super_read_only=ON`** 文档推荐的防线。Group Replication 只有在成员作为 PRIMARY 正常启动后才把它改为 OFF，可以防止设置了 `group_replication_start_on_boot=ON` 但加入失败的节点接受写入。
- **errant GTID** 恢复后的旧 PRIMARY 若残留集群没有的事务，重入会被拒或被 Clone 覆盖。重入前先比较 `SELECT @@GLOBAL.gtid_executed` 与 `performance_schema.replication_group_members`。

### 5.4 按症状排查

| 症状 | 最常见原因 | 检查 | 处理 |
|---|---|---|---|
| 写入报 `ERROR 3100` | 失去多数派、`before_commit` 观察者失败 | `performance_schema.replication_group_members` 的 ONLINE 数量 | 恢复多数派后重入。事务超过 150MB 也可能表现为同一错误 |
| 写入报 `ERROR 1290` | 被路由到 SECONDARY、旧 PRIMARY 为 read_only | `@@read_only`、`@@super_read_only`、Router/ProxySQL 日志 | 检查 Router ttl 与 ProxySQL 轮询；客户端重试 1290 |
| Router 6446 拒绝连接（`2003`） | Router 正在刷新元数据、监听器关闭 | Router 日志 `metadata_cache`、`routing` | 调低 `connect_timeout`，使用 26.10 以上（含 quarantine 修复） |
| 执行中的查询 `2013` | 故障切换时 Router 断开连接 | Router 日志 `got request to disconnect` | 连接池重建连接，重试 2013 |
| 反复 `UNREACHABLE` | 网络抖动、`expelTimeout=0` 误驱逐 | `replication_group_members`、网络延迟 | 提高 `expelTimeout`，检查 `message_cache_size` |
| 成员处于 `ERROR` 或 `OFFLINE` | 被驱逐、自动重入失败、applier 错误 | `SHOW REPLICA STATUS FOR CHANNEL 'group_replication_applier'` | `cluster.rejoinInstance()`；applier 错误通常需要 Clone |
| 复制延迟与写延迟同时升高 | 流控限流 | `Gr_flow_control_throttle_count`、`replication_group_member_stats` | 检查慢成员的磁盘与 CPU，拆分大事务 |
| `ERROR 1236` GTID required | 需要的二进制日志已被清理 | `SHOW REPLICA STATUS` 的 `Last_Error` | 用 Clone 重新供给，复查 `binlog_expire_logs_seconds` |
| Clone 失败 | 供体允许列表缺失、磁盘不足 | `performance_schema.clone_status` 的 `ERROR_NO`/`ERROR_MESSAGE` | 设置 `clone_valid_donor_list`，为接收方腾出磁盘 |
| 经 Router 出现 `caching_sha2_password` 认证失败 | 26.10 之前的 `COM_CHANGE_USER` 缺陷 | Router 日志、客户端 1045 | Router 26.10.0 以上，检查 TLS 一致性 |

### 5.5 故障切换操作手册

```javascript
// 1) 检查状态（MySQL Shell）
var cluster = dba.getCluster();
cluster.status({ extended: 2 });

// 2) 计划内切换
cluster.setPrimaryInstance('db2:3306');

// 3) 被驱逐成员重入 - 差距大时走 Clone
cluster.rejoinInstance('db1:3306');

// 4) 检查某个节点能否重新加入集群
cluster.checkInstanceState('db1:3306');
```

故障切换后按顺序确认：新 PRIMARY 的 `group_replication_consistency` 仍为 `BEFORE_ON_PRIMARY_FAILOVER`、旧 PRIMARY 已以 `OFFLINE_MODE` 退场、Router 的 6446 已重新开放、应用连接池已建立新连接。计划内切换（`setPrimaryInstance`）也会因一致性与 Router ttl 出现短暂的写入拒绝，适合放在发布窗口一起执行。

## 6. InnoDB 调优、监控与 12 项运维检查清单

### 6.1 内存

InnoDB 内存预算的大头是缓冲池。在专用主机（只跑 MySQL）上把物理内存的 **60~70%** 给 `innodb_buffer_pool_size`，其余留给操作系统页缓存、连接缓冲、元数据以及 Clone 与备份的余量。容器与 Kubernetes 环境保守地取 cgroup 内存上限的 50~60%，并把 `innodb_buffer_pool_size` 调整需要重启（动态调整为块级）这一点纳入发布计划。

| 变量 | MySQL 8.4 默认值 | 建议与解读 |
|---|---|---|
| `innodb_buffer_pool_size` | 128MiB | 专用主机取内存的 60~70% |
| `temptable_max_ram` | 总内存的 3%（1~4GiB 范围） | 8.4 从固定 1GiB 改为按比例。3% 不足 1GiB 时按 1GiB。回落到磁盘临时表（`temptable_max_mmap` 默认 0）时 IO 会飙升 |
| `innodb_log_buffer_size` | 64MiB | 大事务、LOB 多时可调大 |
| `innodb_io_capacity` | 10000 | 8.4 针对 SSD/NVMe 上调；HDD 应调低 |
| `innodb_adaptive_hash_index` | OFF | 8.4 默认 OFF，仅在竞争小且访问模式固定时开启 |
| `innodb_flush_method` | Linux 上 `O_DIRECT`（若支持），否则 `fsync` | 8.4 起默认 O_DIRECT；文件系统不支持时自动退回 fsync |
| `innodb_use_fdatasync` | ON | 用 fdatasync 替代 fsync 类调用 |

8.4 的默认值变化保持原样即可。`innodb_flush_method=O_DIRECT` 成为默认后减少了文件系统缓存与缓冲池的双重缓存，`temptable_max_ram` 改为按比例也让内部临时表有更多机会留在内存。把 8.0 时代的 my.cnf 原样搬过来、保留 `innodb_io_capacity=200` 之类的值，只会让 NVMe 白白变慢。

### 6.2 IO 与持久性

`innodb_flush_log_at_trx_commit=1` 与 `sync_binlog=1` 与 Semi-Sync、Group Replication 的保证绑定在一起。把它们降到 2 和 0 会去掉每次提交的 fsync、提高吞吐，但断电时可能丢失最多 1 秒的提交。若目标是“故障切换不丢数据”，就保持这两个值，磁盘 fsync 成为瓶颈时用 NVMe、带电池保护缓存的控制器、redo 容量（`innodb_redo_log_capacity`）来解决。确需降低持久性时，必须把应用的再处理能力（幂等键）与由此得到的 RPO 一并写入文档。

### 6.3 监控——看什么、怎么看

```sql
-- 1) 集群成员状态（3 个 ONLINE 为正常）
SELECT CHANNEL_NAME, MEMBER_HOST, MEMBER_PORT, MEMBER_STATE, MEMBER_ROLE, MEMBER_VERSION
FROM performance_schema.replication_group_members;

-- 2) 集群事务统计
SELECT MEMBER_HOST, COUNT_TRANSACTIONS_IN_QUEUE, COUNT_TRANSACTIONS_CHECKED,
       COUNT_CONFLICTS_DETECTED, COUNT_TRANSACTIONS_REMOTE_IN_APPLIER_QUEUE,
       COUNT_TRANSACTIONS_REMOTE_APPLIED
FROM performance_schema.replication_group_member_stats;

-- 3) 复制通道与延迟
SHOW REPLICA STATUS\G
SELECT CHANNEL_NAME, WORKER_ID, STATE, LAST_ERROR_MESSAGE
FROM performance_schema.replication_applier_status_by_worker
WHERE CHANNEL_NAME LIKE 'group_replication%';

-- 4) Semi-Sync 降级检测（异步拓扑）
SHOW STATUS LIKE 'Rpl_semi_sync_source_status';
SHOW STATUS LIKE 'Rpl_semi_sync_source_no_tx';
SHOW STATUS LIKE 'Rpl_semi_sync_source_yes_tx';

-- 5) 9.7 Applier Metrics（安装组件后）
SELECT CHANNEL_NAME, TRANSACTIONS_PENDING_COUNT, TRANSACTIONS_COMMITTED_COUNT,
       WAITS_FOR_AVAILABLE_WORKER_COUNT, WAITS_COMMIT_SCHEDULE_DEPENDENCY_COUNT
FROM performance_schema.replication_applier_metrics;

-- 6) Clone 进度与结果
SELECT STATE, ERROR_NO, BINLOG_FILE, BINLOG_POSITION, GTID_EXECUTED
FROM performance_schema.clone_status;
```

| 指标 | 阈值示例 | 含义与处理 |
|---|---|---|
| `replication_group_members.MEMBER_STATE` | 存在非 `ONLINE` 成员 | `UNREACHABLE` 是暂时的，`ERROR` 需要人工介入 |
| `COUNT_CONFLICTS_DETECTED` | 持续增长 | 多主冲突；单主下也要检查是否有异常写入 |
| `COUNT_TRANSACTIONS_REMOTE_IN_APPLIER_QUEUE` | 持续数千以上 | 从节点回放延迟 → 考虑从读流量中摘除 |
| `Gr_flow_control_throttle_count` | 上升趋势 | 排查慢成员 |
| `Rpl_semi_sync_source_status` | 降到 0 | Semi-Sync 降级 → 存在丢失可能 |
| `Seconds_Behind_Source` | 超过 5 秒（视 SLA） | 副本延迟告警 |
| Router 6446 端口健康 | 连接被拒 | 正在切换或 Router 异常 |

告警应围绕**保证被破坏**而不是只围绕节点死亡来设计。例如 Semi-Sync 已启用而 `Rpl_semi_sync_source_status=0`，或三节点集群只有 2 个 `ONLINE` 持续超过 1 分钟才通知；切换期间 1 分钟内的 `UNREACHABLE` 可能只是噪声，可按持续时间判断。

### 6.4 升到 9.7 之后要观察什么

升级到 9.7 后，`Gr_flow_control_*` 状态变量与 `replication_applier_metrics` 第一次可见。升级后先收集 1~2 周基线，确认启用 9.7 CE 组件（Flow Control Statistics、Applier Metrics、Primary Election）后延迟与限流没有增加。仍把 `group_replication_communication_stack` 设为 `XCOM` 的独立 GR 环境在 9.7.2 已被弃用，应提前规划向 `MYSQL` 迁移。`replica_allow_higher_version_source=OFF` 有助于防止无停机升级时的事故，但应先确定升级顺序（先副本、后源库）再启用。

### 6.5 12 项运维检查清单

1. **版本固定**：服务器 8.4.13.1 或 9.7.4.1，Router 26.10.0 以上，Shell 26.10.0.1，ProxySQL 3.0.13——是否同时关闭了 2026-11 CSPU 的 CVE-2026-114952（服务器）与 CVE-2026-115557（Shell）。
2. **认证清理**：`mysql_native_password` 账号为 0，复制、Router、监控账号全部使用 `caching_sha2_password` 加 TLS。
3. **GTID**：所有节点 `gtid_mode=ON`、`enforce_gtid_consistency=ON`、`SOURCE_AUTO_POSITION=1`，`Ongoing_anonymous_transaction_count=0`。
4. **二进制日志保留**：`binlog_expire_logs_seconds` 与磁盘能否覆盖 Clone 与重入所需时间；没有关闭 auto purge。
5. **Semi-Sync（异步拓扑）**：`rpl_semi_sync_source_enabled=ON`，对 10000ms 超时降级有监控；GR 集群没有重复开启 Semi-Sync。
6. **并行复制**：确认 `replica_parallel_workers`（默认 4）与 `replica_preserve_commit_order=ON`，没有人设为 0。
7. **GR 默认值复核**：`consistency=BEFORE_ON_PRIMARY_FAILOVER`、`exit_state_action=OFFLINE_MODE`、`member_expel_timeout` 是有意选择（默认 5 还是 0）。
8. **Split-Brain 防御**：启动时 `super_read_only=ON`，过半数丢失时行为（`unreachable_majority_timeout`）与强制法定人数流程已文档化。
9. **Router 设置**：`connect_timeout`、`ttl`（或 `use_gr_notifications`）、是否使用 6450、版本是否 26.10 以上。
10. **客户端重试**：对 `2013`、`2003`、`1290`（ProxySQL）有短退避重试和连接池超时预算。
11. **Clone 与恢复演练**：实际做过一次 Clone 与 `cluster.rejoinInstance()`；检查了 `clone_valid_donor_list` 与接收方磁盘余量。
12. **观测与告警**：对 `replication_group_members`、`replication_group_member_stats`、`Gr_flow_control_*`（9.7）、`Rpl_semi_sync_source_status`（异步）有仪表盘与告警。

### 6.6 结语

MySQL 的高可用不是“搭一台副本”，而是“设计做决定的时间”。用 GTID 消除复制坐标，用 Semi-Sync 或 Group Replication 共识确定绝不丢什么，计算流量经 Router、ProxySQL 跟随所需的时间，信任 Split-Brain 时拒绝写入的默认值同时把强制法定人数这类例外流程写进文档——这四点正是 30 秒与 7.5 秒的分界。2026 年末 9.7 LTS 已把 HA 可观测性下放到 Community Edition，新集群以 9.7.4.1 为基线起步更合适。

把 6.5 节的 12 项当作每次故障切换演练的清单，并结合相关文章中的锁、隔离级别、模式变更、超时与关闭顺序一起读，就能把 HA 架构完整检查一遍。
