---
layout: post
title: "PostgreSQL 备份、PITR 与 DR 实战设计：物理备份、增量备份、pgBackRest 与还原测试"
summary: "PostgreSQL 19 的 WAL 归档与 PITR、原生增量备份与 pg_combinebackup、pgBackRest 2.60，以及 CloudNativePG 1.31 与 Barman Cloud Plugin：从 RPO/RTO 设计到还原演练清单。"
image: /img/og/postgresql-backup-pitr-dr-design-zh.png
image_alt: "PostgreSQL 备份、PITR 与 DR 实战设计：物理备份、增量备份、pgBackRest 与还原测试"
category: 开发
lang: zh
ref: postgresql-backup-pitr-dr-design
permalink: /zh/posts/postgresql-backup-pitr-dr-design/
---

<dl class="facts">
  <div><dt>PostgreSQL</dt><dd>19</dd></div>
  <div><dt>pgBackRest</dt><dd>2.60.1</dd></div>
  <div><dt>CNPG</dt><dd>1.31.0</dd></div>
  <div><dt>Barman</dt><dd>0.16.0</dd></div>
</dl>

## 有备份和能恢复是两回事

运营 PostgreSQL 久了就会明白，“备份每天晚上都在跑”和“把库退回到昨天 12 点 55 分”之间隔着很大的距离。`pg_dump` 导出的逻辑转储适合恢复一张表，但无法回到某个具体时刻；`pg_basebackup` 拿到的物理备份，单独使用时也只能恢复到备份结束的那一刻。把两者连起来的是**连续归档**——持续保存已完成的 WAL 段，这也是 **PITR（Point-in-Time Recovery）** 的基础。PostgreSQL 19 的文档说得很明确：“`pg_dump` 和 `pg_dumpall` 不产生文件系统级备份，不能用于连续归档方案。这类转储是逻辑的，不含 WAL 重放所需的信息。”REPACK、`pg_plan_advice` 等功能变化已在 [PostgreSQL 19 实战整理](/zh/posts/postgresql-19/) 中介绍；本文讨论的是备份什么、放在哪里、多久一次，以及怎样证明它真的能恢复。

截至 2026 年 12 月，这一领域的最新基线如下。

- **PostgreSQL 19** —— 原生增量备份已经成熟：`pg_basebackup --incremental`、WAL 摘要（`summarize_wal`）和 `pg_combinebackup`。
- **pgBackRest v2.60.1**（2026-11-16）—— v2.60.0（2026-10-18）加入了 `checksum-page-error`，默认把错误页校验和当作错误；v2.59.3（2026-10-04）紧急修复了弱加密子密钥生成漏洞。
- **CloudNativePG 1.31.0**（2026-12-10）—— 支持 PostgreSQL 19 与 Kubernetes 1.37。这是最后一个支持内置（in-tree）Barman Cloud 备份的次版本（1.32.0 起移除）。
- **Barman Cloud Plugin v0.16.0**（2026-11-09）—— CloudNativePG 中负责对象存储备份的 CNPG-I 插件。

本文分六部分，整理运营中会直接动手的内容。

1. 备份策略与 RPO/RTO 设计 —— 逻辑、物理、连续归档对比，3-2-1-1-0
2. WAL 归档与 PITR 原理 —— `archive_command` 与 `archive_library`、五种恢复目标、`recovery_target_action` 的坑
3. PostgreSQL 原生增量备份与合成 —— `pg_basebackup --incremental`、`pg_combinebackup`、`pg_verifybackup`
4. pgBackRest 2.60 实战配置 —— stanza、full/diff/incr、S3 仓库与保留策略、PITR 恢复
5. Kubernetes：CloudNativePG 1.31 + Barman Cloud Plugin 0.16 —— 从内置方案迁移、`ObjectStore`、`ScheduledBackup`、PITR
6. 还原演练与故障诊断清单

## 1. 备份策略与 RPO/RTO 设计

### 1.1 逻辑、物理与连续归档对比

PostgreSQL 可选的备份大致分三层。任何一层都不能替代另一层，三层各司其职地同时保留才是常态。

| 项目 | 逻辑备份（`pg_dump`） | 物理备份（`pg_basebackup`） | 物理 + WAL 归档（PITR） |
|---|---|---|---|
| 范围 | 可选择数据库、对象 | 整个集群 | 整个集群 |
| 格式 | SQL 脚本或自定义格式（`-Fc`、`-Fd`、`-Ft`） | 数据文件副本 + `backup_manifest` | 基础备份 + 已完成的 WAL 段 |
| 恢复时点 | 转储看到的一致性快照时刻 | 备份结束时刻（或含 `-X stream` 带入的 WAL） | 归档中任意时点 |
| PITR | 不可（官方文档明示） | 配合 WAL 归档则可行 | 本来目的 |
| 恢复速度 | 慢（导入、重建索引） | 快 | 基础恢复 + WAL 重放量成正比 |
| 版本、架构可移植 | 可跨主版本、架构 | 同主版本、同架构 | 同主版本、同架构 |
| 典型用途 | 部分恢复、升级检查、审计快照 | 周期性全量备份、初始化备库 | 要求亚分钟级 RPO 的容灾 |

- **`pg_dump`** 读取 MVCC 快照，生成一致的逻辑转储。配合 `-Fd`（目录格式）和 `-j` 可按表并行转储和恢复。但它不是文件系统级备份，不能用于 WAL 重放，恢复时还要重建索引，数据量大时 RTO 会拉长。
- **`pg_basebackup`** 通过复制协议在文件级复制整个集群。备份期间会自动进入和退出备份模式，结果中带有记录文件校验和的 `backup_manifest`（默认校验算法 `CRC32C`）。备份是在线进行的，但恢复后要以一致状态打开，还需要备份期间和之后产生的 WAL（`-X stream` 会把这段 WAL 一并放进备份）。
- **连续归档（PITR）** 把已完成的 WAL 段（默认 16MB）持续放入归档，从而能从基础备份时点重放到任意时刻。限制也很明确：只能恢复整个集群，不能做部分恢复；必须拥有回溯到基础备份起始时点的连续 WAL；归档存储会随 WAL 生成量持续增长。

### 1.2 按 RPO/RTO 选择组合

RPO（Recovery Point Objective）是“最多能丢多少数据”，RTO（Recovery Time Objective）是“多快必须恢复服务”。不要先挑工具，而是先定下这两个数字，再选组合。

| 目标 | 需要什么 | 现实手段 |
|---|---|---|
| RPO 24 小时，RTO 数小时 | 每天一次全量备份 | 每日执行 `pg_dump` 或 `pg_basebackup` |
| RPO 数分钟，RTO 数十分钟到数小时 | 每周到每天一次物理全量 + WAL 归档 | pgBackRest 等物理全量 + `archive_timeout` 60 秒左右 |
| RPO 0（同步复制），RTO 数分钟 | 同步备库 + 独立的归档备份 | `synchronous_commit`、同步备库 + 对象存储备份 |
| 应对区域级故障 | 异地对象存储保存基础备份与 WAL | 另一区域的 S3 桶、版本控制与 Object Lock |

真正决定 RPO 的不只是 `archive_timeout`，而是 `min(archive_timeout, WAL 生成速度, 归档管线延迟)` 中最慢的那一环。即使 `archive_timeout` 设为 60 秒，如果归档命令已经失败十分钟，此刻的 RPO 就超过十分钟。RTO 是基础备份大小、恢复带宽、需要重放的 WAL 量、提升与流量切换时间的总和。选每周全量还是每天全量，更多取决于要重放的 WAL 量（即 RTO）和归档保留成本，而不是 RPO 本身。读扩展与故障切换设计可结合 [读写分离与 PgBouncer 实战设计](/zh/posts/database-read-write-split-pgbouncer-design/) 一起看。

### 1.3 3-2-1-1-0 规则

把广泛使用的 **3-2-1-1-0** 备份规则落到 PostgreSQL 运营上：

| 数字 | 含义 | PostgreSQL 中的实现 |
|---|---|---|
| 3 | 至少三份数据副本 | 主库 + 备库 + 独立存储中的备份 |
| 2 | 至少两种不同介质 | 本地块存储（备库）+ 对象存储 |
| 1 | 至少一份异地副本 | 另一区域、另一账号的存储桶 |
| 1 | 一份离线或不可变（immutable）副本 | S3 Object Lock、版本控制锁定，或离线保管的介质 |
| 0 | 恢复校验零错误 | 定期还原演练：实际恢复、启动并核对一致性 |

最后的 0 是关键。要防勒索软件或运维误删、覆盖，需要不可变副本；如果不验证这份副本确实能恢复，其余数字就只是装饰。对象存储生命周期和按分区的清理策略，应与 [PostgreSQL 分区与数据保留设计](/zh/posts/postgresql-partitioning-retention-design/) 中的保留思路一并设计。

### 1.4 整体备份与恢复流程

```mermaid
flowchart TD
  A["主库 PostgreSQL"] -->|"流复制"| B["备库 (热备)"]
  A -->|"pg_basebackup / pgBackRest full·diff·incr"| C["基础备份存储"]
  A -->|"已完成的 WAL 段 (默认 16MB)"| D["WAL 归档 (S3、对象存储)"]
  C --> E["恢复目标 (隔离的实例或命名空间)"]
  D --> E
  E --> F["pg_combinebackup 与 pg_verifybackup 校验"]
  F --> G{"到达恢复目标了吗?"}
  G -->|"暂停 (pause)"| H["用 SELECT 检查后执行 pg_wal_replay_resume()"]
  G -->|"提升 (promote)"| I["在新时间线上恢复服务"]
  H --> I
```

- **左侧分支（备库）** 负责可用性和短 RTO。但备库会原样复制主库的失误——误 `DELETE` 一经提交，备库也有——所以它不能替代备份。
- **中间与下方分支（基础备份 + WAL）** 是 PITR 的原料。基础备份是某个时点的起点，WAL 归档提供其后的全部变更。
- **恢复目标** 必须先在隔离于生产的环境验证。停在 `pause`，用只读查询确认是不是想要的时点，再用 `pg_wal_replay_resume()` 收尾，这是最稳妥的流程。

## 2. WAL 归档与 PITR 原理

### 2.1 WAL 归档配置 —— wal_level、archive_mode、archive_command 与 archive_library

WAL 归档只对“已完成”的段生效。段写满 16MB 或发生强制切换后，归档命令才会被调用。相关设置如下。

| 设置 | 值 | 说明 |
|---|---|---|
| `wal_level` | `replica`（默认）以上，逻辑解码用 `logical` | 为 `minimal` 时不能开启 `archive_mode`。只能改配置并重启 |
| `archive_mode` | `off` / `on` / `always` | 需重启。`always` 在恢复或备库状态下也归档 |
| `archive_command` | Shell 命令，替换 `%p`（路径）、`%f`（文件名） | 只有成功才返回 0。可重载配置修改 |
| `archive_library` | C 归档模块名 | 与 `archive_command` **同时**设置会报错 |
| `archive_timeout` | 通常 60 秒左右 | 低流量时强制切换，切换出的段仍为 16MB |

- **`archive_mode = always`** 在处于恢复或备库状态的服务器上也开启归档。用于再归档备库收到的 WAL，或从备库做备份的场景。正常运行时 `on` 与 `always` 没有差别。
- **`archive_command` 与 `archive_library`** 互斥，同时设置服务器会报错。`archive_mode = on` 而 `archive_command` 为空字符串（`''`）时归档处于临时停用状态，WAL 会不断堆积在 `pg_wal/`（磁盘写满时 PostgreSQL 会以 PANIC 退出）。
- **切勿用 `/bin/true` 之类的绕法。** 文档警告：“把 `archive_command` 设为什么都不做、只返回 true 的命令，实际上等于停用归档，但也会打断归档恢复所需的 WAL 文件链。”只有成功才返回 0，并在前面加 `test ! -f` 防止覆盖已有归档。
- 归档命令被信号终止（关机用的 SIGTERM 除外）、以大于 125 的状态码退出（例如找不到命令）或输出 `ERROR`/`FATAL` 时，归档进程会中止并由 postmaster 重启。这种情况不会计入 `pg_stat_archiver`，所以还要看日志。
- 崩溃后服务器可能会再次归档同一个 WAL 文件。如果已有归档内容相同且已完整持久化，返回 0（或 `true`）；内容不同则必须返回非零。

```conf
# postgresql.conf
wal_level = replica
archive_mode = on
archive_command = 'test ! -f /archive/wal/%f && cp %p /archive/wal/%f'
archive_timeout = 60
```

```sql
SELECT archived_count, failed_count,
       last_archived_wal, last_archived_time,
       last_failed_wal, last_failed_time
FROM pg_stat_archiver;
```

如果 `failed_count` 上升或 `last_archived_time` 离当前时间越来越远，就要立即排查。同时监控 `pg_wal/` 目录大小，可以防止归档进程停摆后磁盘被写满。

### 2.2 archive_timeout 与存储成本

`archive_timeout` 用来避免流量稀疏的时段里未写满的段迟迟不归档导致 RPO 拉长。大于 0 时，自上次段切换起经过该时间且数据库有活动（包括检查点）时，服务器会强制切换到新段。问题在于**被强制关闭的段同样是完整的 16MB**。归档容量计算如下：

`每天最多段数 = 86,400 ÷ archive_timeout（秒）`，`每天最大容量 = 段数 × 16MiB`

| `archive_timeout` | 每天最多段数 | 每天最大容量（仅强制切换） |
|---|---|---|
| 30 秒 | 2,880 | 约 45GiB |
| 60 秒 | 1,440 | 约 22.5GiB |
| 300 秒（5 分钟） | 288 | 约 4.5GiB |
| 900 秒（15 分钟） | 96 | 约 1.5GiB |

- 60 秒处于文档所说“一分钟左右通常合理”的区间，也能让低流量时段的 RPO 保持在一分钟以内。但保留 7 天仅强制切换就约 157GiB。如果实际 WAL 生成量更大，那个数才是上限。
- 容量压力大时，可以加大 `archive_timeout`（代价是低流量时段 RPO 变长），用对象存储生命周期管理保留期，并利用 pgBackRest 等工具的压缩。确实需要更短 RPO，应使用流复制（同步备库）而不是归档。
- 估算费用时要区分段的原始大小（未压缩）与实际存储量（压缩、生命周期、版本控制）。开启版本控制或 Object Lock 后，被删除的对象也可能继续计费。

### 2.3 五种恢复目标

默认行为是重放到 WAL 末尾。要在更早的时点停下，下面这些参数**最多只能设置一个**，在配置文件里写两个以上服务器会报错。它们都只能在启动时生效。

| 设置 | 依据 | 用途 |
|---|---|---|
| `recovery_target = 'immediate'` | 一旦达到一致状态（在线备份即备份结束时刻） | 验证备份本身能否打开 |
| `recovery_target_name` | 由 `pg_create_restore_point()` 创建的命名恢复点 | 应用在发布、迁移前主动打点 |
| `recovery_target_time` | 时间戳，带时区偏移（`+09`）或 IANA 名称（`Asia/Seoul`），不能用时区缩写 | 误操作发生时刻（例如 `2026-12-20 12:55:00+09`） |
| `recovery_target_lsn` | `pg_lsn` 值（例如 `0/16B3748`） | 精确的 WAL 位置、CDC 或复制基准 |
| `recovery_target_xid` | 32 位或 64 位事务 ID（64 位只用低 32 位，须不小于 3） | 某个事务的紧前或紧后 |

- **`recovery_target_inclusive`**（默认 `on`）决定是否包含恰好落在 `time`、`lsn`、`xid` 目标上的事务。设为 `off` 则在目标紧前停下。
- **`recovery_target_timeline`**（默认 `latest`）决定跟随哪条时间线。`current` 是基础备份所在的时间线；带 `0x` 前缀的十六进制值（如 `0x11`）是特定时间线 ID。
- 在发布流水线里预先打命名恢复点会很方便。例如在模式迁移前执行 `SELECT pg_create_restore_point('pre-migration-20261220');`，一旦发布出错就能用 `recovery_target_name` 精确回退。迁移本身的安全顺序见 [零停机模式迁移实战](/zh/posts/zero-downtime-schema-migration/)。

### 2.4 recovery_target_action 的坑 —— pause、promote、shutdown

到达恢复目标后服务器的动作由 `recovery_target_action` 决定。

| 值 | 行为 | 注意 |
|---|---|---|
| `pause`（默认） | 停止重放并允许只读查询，调用 `pg_wal_replay_resume()` 后结束恢复 | `hot_standby` 关闭时行为等同 `shutdown`；提升进行中时等同 `promote`。如果不是想要的时点，应停库、把目标往后调再重启 |
| `promote` | 结束恢复、允许写入，切换到新时间线 | 适合自动恢复与演练 |
| `shutdown` | 在目标处停库 | **`recovery.signal` 不会自动删除。** 不修改配置或手动删除信号文件就重启，会立即退出 |

- 恢复模式由数据目录中的信号文件决定。有 `recovery.signal` 时恢复到指定目标（未指定则到归档末尾）；有 `standby.signal` 时运行在备库模式。**两者同时存在时 `standby.signal` 优先。** 正常完成恢复后，服务器会删除 `recovery.signal`，避免再次进入恢复模式。
- 指定了目标但归档在到达目标前就结束，服务器会以 FATAL 错误退出，不会出现“看似恢复成功、其实早于目标时点”的静默结果。
- 未设置恢复目标时 `recovery_target_action` 无效。
- `restore_command` 从归档取 WAL 段，遇到归档中不存在的文件时必须返回非零。`%f`（文件名）、`%p`（目标路径）、`%r`（最近有效重启点的文件名）会被替换。

```conf
# 恢复时的 postgresql.conf（恢复完成后删除或还原为默认值）
restore_command = 'pgbackrest --stanza=app archive-get %f "%p"'
recovery_target_time = '2026-12-20 12:55:00+09'
recovery_target_inclusive = on
recovery_target_timeline = 'latest'
recovery_target_action = 'promote'
```

### 2.5 时间线分叉

恢复后的服务器通过 `promote` 开始写入，或备库被提升时，PostgreSQL 不会延续原有时间线，而是**把时间线 ID（TLI）加一，开启新时间线**。归档中会留下 `00000002.history` 之类的历史文件，记录与旧时间线的分叉点。同一来源提升两次，时间线会像 1 → 2 与 1 → 2′ 那样分叉，归档里便混有多条时间线的 WAL。

```mermaid
sequenceDiagram
  participant P as 原主库
  participant A as WAL 归档
  participant R as 恢复服务器
  P->>A: 时间线 1 的 WAL 00000001000000000000000A
  Note over P: 12:00 故障后发生提升
  P->>A: 写入 00000002.history 后开启时间线 2
  P->>A: 时间线 2 的 WAL 00000002000000000000000B
  R->>A: 请求 recovery_target_time 11:55 (时间线 1)
  A-->>R: 重放时间线 1 的 WAL 后停止
  Note over R: 提升时分叉到新时间线 3
```

- `recovery_target_timeline = 'latest'`（默认）会跟随归档中找到的最新时间线。备库跟随提升时很合适，但想查看故障之前的时点，可能会选到并非本意的时间线。
- 想停在故障前的时间线上，要显式指定 `current` 或十六进制 ID（`0x11`）。CloudNativePG 中对应 `recoveryTarget.targetTLI`。
- 分叉之后，仅凭归档无法判断哪条才是生产的真实历史。应把恢复服务器的时间线编号、历史文件以及 `pg_controldata` 中的最新检查点时间线一并记录。

## 3. PostgreSQL 原生增量备份与合成

### 3.1 WAL 摘要（summarize_wal）

PostgreSQL 的原生增量备份靠服务器用 WAL 摘要文件算出“上次备份之后哪些块发生了变化”。摘要文件累积在 `pg_wal/summaries` 目录，增量备份需要覆盖**上次备份起始 LSN 到本次备份起始 LSN** 的全部摘要文件。

```conf
# postgresql.conf —— summarize_wal 需要重启服务器
wal_level = replica
summarize_wal = on
wal_summary_keep_time = '30d'
```

- `summarize_wal` 默认 `off`。主库或备库都能开启，但 `wal_level = minimal` 的服务器无法以 `summarize_wal = on` 启动（启动后再改，摘要进程会运行，但不会为 `minimal` WAL 生成摘要）。
- `wal_summary_keep_time` 默认 10 天（以分钟为单位设置）。要设得比依赖它的增量备份间隔宽裕得多。所需摘要被删除或摘要进程跟不上，增量备份就会失败。服务器在确定本次备份起始 LSN 后马上查找所需摘要，尚未落盘的会等待出现，但若已被删除，等待也无济于事。
- 所需摘要的 LSN 范围必须连续，所以不能跳过链条中间的备份，也不能混用其他服务器的清单。

### 3.2 `pg_basebackup --incremental`

增量备份通过把上一次备份的清单（`backup_manifest`，位于备份目录根部）交给服务器来获取。

```bash
# 1) 基准全量备份
pg_basebackup -h pg-primary -U repl -D /backup/base/20261220-full \
  -F plain -X stream -c fast -l "full-20261220" -P

# 2) 第一次增量: 传入上一次（全量）备份的 backup_manifest
pg_basebackup -h pg-primary -U repl -D /backup/base/20261220-incr1 \
  -F plain -X stream -c fast -l "incr1-20261220" -P \
  --incremental=/backup/base/20261220-full/backup_manifest

# 3) 下一次增量: 传入紧邻的上一次增量的清单（链条）
pg_basebackup -h pg-primary -U repl -D /backup/base/20261220-incr2 \
  -F plain -X stream -c fast -l "incr2-20261220" -P \
  --incremental=/backup/base/20261220-incr1/backup_manifest
```

- 结果备份中，非关系（表、索引）文件会完整复制，部分关系文件被替换为只含上次备份以来变化块及元数据的增量文件。
- 上次备份可以位于服务器更早的时间线上，但不能需要该时间线切换点之后的 WAL，否则要另选上次备份或重新做全量。
- **检查点约束**：只有能在比上次备份更晚的检查点开始重放时，增量备份才成立。主库上每次备份都会触发新检查点，总是满足。备库从最近的 restartpoint 开始重放，如果上次备份之后活动很少、没有产生新 restartpoint，增量备份可能失败。从备库做增量时，要确认期间有活动或检查点间隔足以产生 restartpoint。
- `-c fast` 在备份开始时请求快速检查点；默认的 `spread` 会等下一个预定检查点。

### 3.3 pg_combinebackup 与 pg_verifybackup

增量备份**不能直接启动**。必须从全量到最新增量集齐整条依赖链，生成合成全量备份（synthetic full）后才能启动服务器。

```bash
# 按从旧到新的顺序列出
pg_combinebackup -o /restore/20261220-synthetic \
  /backup/base/20261220-full \
  /backup/base/20261220-incr1 \
  /backup/base/20261220-incr2

# 按清单校验合成结果
pg_verifybackup /restore/20261220-synthetic
```

- 参数**从最旧的全量到最新的增量**排列，输出目录必须用 `-o` 指定。合成结果还可以作为以后增量的基准，因此可把旧链条合并成一个备份，缩短链长。
- `pg_combinebackup` 只校验输入之间是否构成合法链条，不检查每个备份是否完整；文件完整性要用 `pg_verifybackup` 另行确认。
- 想加快复制可用 `-k`（硬链接）、`--clone`（Btrfs、XFS、APFS 的 reflink）或 `--copy-file-range`（Linux、FreeBSD）。`-k` 要求输入输出在同一文件系统，修改输出目录（例如启动服务器）会影响输入备份，所以只用于之后要丢弃的副本。表空间位置用 `-T old=new` 迁移。
- **校验和注意**：`pg_combinebackup` 不会重新计算页校验和。把关闭校验和与开启校验和时做的备份混在一起，结果可能留下校验和无效的页。用 `pg_checksums` 改变过校验和状态后，应重新做一次全量备份。

### 3.4 限制与保留链管理

- **PostgreSQL 不跟踪依赖关系。** 官方文档明确写道：“PostgreSQL 没有内建机制来判断恢复后续增量备份还需要哪些备份。你必须自行记录全量与增量备份之间的关系。”一旦使用原生增量，就要自己维护备份目录：全量 → 增量 1 → 增量 2、创建时间、清单路径、过期日期。
- **增量适合较大的数据库。** 文档说明它通常只适合“数据大部分不变或变化缓慢的较大数据库”；小库用全量更简单，而整体频繁变化的大库，增量并不比全量小多少。
- **保留规则**：删除某个全量前，先清理依赖它的增量。用 `pg_combinebackup` 合并过链条，就把合成备份的清单记为新的基准。确认保留策略同时覆盖备份链和自最旧基础备份起始时点起的 WAL 归档。
- **备份历史文件**：做基础备份会在归档中留下类似 `0000000100001234000055CD.007C9330.backup` 的历史文件。编号早于该文件所需 WAL 段的段，对这个基础备份已不再需要。保留多套备份时，只按最旧的那个备份清理。

与由工具管理 diff/incr 链和过期的方案（pgBackRest）对比如下。

| 项目 | PostgreSQL 原生增量 | pgBackRest 2.60 |
|---|---|---|
| 链条与过期 | 手动（不跟踪依赖） | 工具维护 full/diff/incr 依赖并执行 expire |
| 存储 | 以文件系统为主 | S3、GCS、Azure、SFTP、本地，支持捆绑与块级增量 |
| 加密与压缩 | 取决于备份手段 | 内置 `repo1-cipher-type`、`zstd` 等 |
| 并行 | `-j`（压缩、传输） | `process-max`、`repo1-block` |
| 适用场景 | 只想用标准工具做增量、尽量少依赖 | 运营备份全局：保留、校验、对象存储 |

## 4. pgBackRest 2.60 实战配置

### 4.1 stanza-create 与备份类型

在 pgBackRest 中，stanza 是一个集群的备份配置单位。先让 PostgreSQL 使用 pgBackRest 的归档命令。

```conf
# postgresql.conf
wal_level = replica
archive_mode = on
archive_command = 'pgbackrest --stanza=app archive-push %p'
```

```bash
# 创建 stanza 并检查连通性
pgbackrest --stanza=app stanza-create
pgbackrest --stanza=app check

# 全量 / 差异（diff：上次全量之后）/ 增量（incr：上次任意备份之后）
pgbackrest --stanza=app --type=full backup
pgbackrest --stanza=app --type=diff backup
pgbackrest --stanza=app --type=incr backup

# 仓库状态（JSON 输出便于做仪表盘与告警）
pgbackrest --stanza=app info --output=json
```

- **full** 是全量备份，**diff** 是上次全量之后的变更，**incr** 是上次任意类型备份之后的变更。incr 链越长，恢复时要读的备份越多，常见组合是周末全量 + 工作日 incr + 每月一次 diff。
- `repo1-block=y`（块级增量）只保存大文件中变化的块，`repo1-bundle=y` 把许多小文件捆绑起来减少对象存储请求数。两者在对象存储上收益都很大。
- `pgbackrest check` 确认归档命令确实可用、仓库可访问、WAL 归档没有缺口。应作为定时任务定期执行。

### 4.2 pgbackrest.conf —— S3 仓库、保留策略与并行

```ini
[global]
repo1-type=s3
repo1-path=/pg-backup
repo1-s3-bucket=acme-pg-backups
repo1-s3-region=ap-northeast-2
repo1-s3-endpoint=s3.ap-northeast-2.amazonaws.com
repo1-s3-uri-style=auto
repo1-storage-verify-tls=y

# 存储方式: 小文件捆绑，大文件块级增量
repo1-bundle=y
repo1-block=y
repo1-block-size=4

# 加密: 口令不要明文写在本文件里，
# 通过 PGBACKREST_REPO1_CIPHER_PASS 环境变量（由密钥管理注入）传入
repo1-cipher-type=aes-256-cbc

# 保留: 全量 4 个（按个数）、diff 2 个、归档按全量基准过期
repo1-retention-full=4
repo1-retention-full-type=count
repo1-retention-diff=2
repo1-retention-archive=4

# 压缩、并行、归档
compress-type=zst
compress-level=3
process-max=4
start-fast=y
archive-async=y
archive-push-queue-max=8GiB
spool-path=/var/spool/pgbackrest

[global:archive-push]
process-max=2

[app]
pg1-path=/var/lib/postgresql/19/main
pg1-port=5432
pg1-user=postgres
```

- **保留**：`repo1-retention-full=4` 最多保留 4 个全量（`repo1-retention-full-type=count`，按时间则设为相应期限）。`repo1-retention-diff=2` 保留 2 个 diff，`repo1-retention-archive` 决定归档保留到哪个全量基准。它默认跟随全量保留设置，设得比它短就会导致最旧的全量无法恢复。
- **并行**：`process-max` 是备份、恢复时并行处理文件的进程数。在 `[global:archive-push]` 下单独调低，可以避免备份繁忙时 WAL 归档因资源竞争而被拖慢。
- **`start-fast=y`** 在备份开始时强制快速检查点，不等预定检查点。`archive-async=y` 异步执行归档推送，让 PostgreSQL 的 `archive_command` 尽快返回。此时要一并关注暂存路径（`spool-path`）的容量。
- **`archive-push-queue-max`** 是最危险也最需要理解的选项。队列超过上限时，pgBackRest 会告诉 PostgreSQL“归档成功”并**丢弃 WAL**。从那一刻起归档日志流中断，此后时点无法 PITR，必须重新全量。上限要设得宽裕，同时结合 `pg_wal` 所需磁盘余量估算；日志出现该警告时立即处理。
- `repo1-cipher-pass` 不要像注释所说写进配置文件，用环境变量或收紧权限的文件注入。访问 S3 相比长期密钥，更建议用 IRSA 或基于角色的凭证。

### 4.3 2.60 版本注意事项

| 版本 | 日期 | 主要变更 |
|---|---|---|
| v2.60.1 | 2026-11-16 | 修复 `annotate` 给非默认仓库的备份加注时覆盖默认仓库 `backup.info`、丢失加密密钥导致备份无法恢复的漏洞。另修复 SFTP 块级增量恢复失败（文件句柄泄漏）、重连后 use-after-free、内存占用过高、OpenSSL 最低 TLS 版本与错误报告问题 |
| v2.60.0 | 2026-10-18 | 新增 `checksum-page-error` 选项、GCS Workload Identity Federation（`repo-gcs-key-type=web-id`）、对象存储 multi-file/range prefetch（`repo-storage-prefetch` 默认 3、`repo-storage-read-over` 默认 64KiB） |
| v2.59.3 | 2026-10-04 | 紧急修复：OpenSSL 获取系统随机数失败时被忽略，可能生成弱加密子密钥与盐（现在会报错） |
| v2.59.2 | 2026-09-27 | 支持 PostgreSQL 19beta4/rc1/rc2 |

- **`checksum-page-error` 的行为变化直接影响运营。** v2.60.0 起 `backup` 逐文件警告并在结尾报告警告总数（默认警告），而 `restore` 与 `expire` 默认是**错误**。恢复过程中遇到页校验和无效的文件会中止，集群不完整且无法启动。`expire` 在最旧的保留备份含校验和错误时拒绝过期，该仓库的归档过期也随之被阻止。
- 这一变化意在阻止“悄悄恢复损坏数据”，但一个坏页就会让保留策略停摆、存储持续增长。看到校验和警告时，应先确认哪个文件、哪个块，调查原因（磁盘、内存、复制路径）。必须只靠警告继续过期时，用 `checksum-page-error=n`；若仍有损坏可能，应重新做全量备份开启新链条。
- **仍在使用 v2.59.3 之前版本且仓库加密的话，应立即升级。** 该漏洞会在获取系统随机数失败时，用内存中的非随机值生成子密钥和盐。
- v2.60.1 修复了加密仓库下一次 `annotate` 就可能丢失默认仓库恢复密钥的漏洞，因此尽量使用 2.60.1 及以上版本。

### 4.4 PITR 恢复步骤

```bash
# 1) 在空的目标目录中按指定时间恢复
pgbackrest --stanza=app restore \
  --type=time --target="2026-12-20 12:55:00+09" \
  --target-action=promote \
  --destination=/restore/pgdata \
  --delta

# 2) 检查目标目录的所有者与权限后启动
pg_ctl -D /restore/pgdata -l /restore/postgres.log start

# 3) 检查恢复结果
psql -h /restore -c "SELECT pg_is_in_recovery(), pg_last_xact_replay_timestamp();"
```

- `--type` 可选 `default`（到归档末尾）、`immediate`、`time`、`lsn`、`xid`、`name`、`standby`。`--target` 写时间时要带时区偏移。`--target-action` 为 `pause`（默认）、`promote`、`shutdown`，`--target-exclusive` 在目标紧前停止。
- 不指定 `--set` 时，工具会选择最贴合目标的备份集（全量及其依赖的 diff、incr）。`--delta` 只恢复与目标目录中已有文件不同的部分。
- `--type=immediate` 或指定时间在确定备份集后较快，`--type=name`、`xid` 可能扫描整个归档而较慢。应在演练中实测这一差异。

```mermaid
flowchart TD
  A["恢复请求 (时间、LSN、名称)"] --> B["pgbackrest restore --type=time"]
  B --> C["恢复匹配的全量 + diff·incr 链"]
  C --> D["通过 restore_command 重放 WAL 归档"]
  D --> E{"到达恢复目标了吗?"}
  E -->|"否 — 缺少段"| F["确认缺失段与时间线后中止"]
  E -->|"是"| G{"target-action"}
  G -->|"pause"| H["执行校验查询后 pg_wal_replay_resume()"]
  G -->|"promote"| I["提升到新时间线并恢复服务"]
  G -->|"shutdown"| J["在精确时点停止，检查 recovery.signal"]
  H --> I
```

## 5. Kubernetes：CloudNativePG 1.31 + Barman Cloud Plugin 0.16

### 5.1 从内置方案迁移到插件

CloudNativePG 从 1.26 开始逐步弃用内置的 Barman Cloud 备份（`spec.backup.barmanObjectStore`），**1.31 是最后一个支持的次版本**。1.32.0 起移除原生支持，所以截至本文写作（1.31.0，2026-12-10）如果计划升级到 1.32，必须先迁移到插件。

| 项目 | 内置 `spec.backup.barmanObjectStore` | Barman Cloud Plugin |
|---|---|---|
| 状态 | 1.26 起弃用，1.31 为最后支持，1.32.0 移除 | 推荐。需要 CNPG 1.30+ 以及 cert-manager、mTLS 证书，与 operator 安装在同一命名空间 |
| 配置位置 | `Cluster.spec.backup` | `ObjectStore` CR（`barmancloud.cnpg.io/v1`）+ `Cluster.spec.plugins` |
| 保留策略 | `Cluster.spec.backup.retentionPolicy` | `ObjectStore.spec.retentionPolicy` |
| 执行备份 | `Backup`、`ScheduledBackup` 的 `method: barmanObjectStore` | `method: plugin` + `pluginConfiguration.name: barman-cloud.cloudnative-pg.io` |
| 外部集群 | `externalClusters[].barmanObjectStore` | `externalClusters[].plugin` |
| 指标 | `cnpg_collector_last_failed_backup_timestamp` 等 | 改名为 `barman_cloud_cloudnative_pg_io_last_failed_backup_timestamp` 等 |
| 与已有备份兼容 | — | 与内置备份兼容，可无损迁移 |

- 迁移顺序：① 安装插件 → ② 原样搬用现有 `barmanObjectStore` 内容创建 `ObjectStore`（保留策略从 `Cluster` 移到 `ObjectStore.spec.retentionPolicy`）→ ③ 对 `Cluster` 做**一次原子修改**：删除 `spec.backup`，在 `plugins` 中加入 `barman-cloud.cloudnative-pg.io`（`isWALArchiver: true`）（此时发生滚动更新）→ ④ 将 `ScheduledBackup` 改为 `method: plugin` → ⑤ 把 `externalClusters` 的 `barmanObjectStore` 改为 `plugin` → ⑥ 替换指标名称。
- `ObjectStore` 的 `serverName` 只为兼容内置 API 保留，**必须留空**。需要服务器名时，通过 `Cluster` 的插件参数（`parameters.serverName`）传入。
- **CNPG 1.31.0** 支持 PostgreSQL 19，新集群默认镜像为 `19.0-system-trixie`。它支持 Kubernetes 1.37，是晋升 CNCF Incubating 后的首个次版本，并修复了 `GHSA-725c-v6f3-3fwv`（initdb import 的 `monolith` 方式在 `roles` 非空时把源角色口令验证器写入日志）。该修复已回移到 1.29.x 与 1.30.3。
- 升级会触发所有集群的一次滚动更新，实例 Pod 的 `automountServiceAccountToken` 被禁用，引导方式从 Job 改为 init 容器。在线卷快照备份不再包含专用 WAL 卷，所以从快照恢复同样需要可用的 WAL 归档。新集群证书改为 ECDSA P-384，operator 创建的数据库会从 `PUBLIC` 收回 `CONNECT`。
- **Barman Cloud Plugin v0.16.0**（2026-11-09）以边车形式运行在每个实例 Pod 旁，负责 WAL 归档、基础备份与恢复。底层 `barman-cloud` v0.7.0 带来了基础备份的 `zstd` 压缩、`s3AddressingStyle` 和 SSE-C（客户提供密钥），v0.13.0 加入了 `lz4` 压缩。正如 CNPG 文档所说，**对象存储备份不支持增量或差异副本。** 需要增量就自行运营物理备份，或结合卷快照（取决于存储类能力）。配置 WAL 归档后，CNPG 说明开箱即可提供 5 分钟以内的 RPO。

### 5.2 ObjectStore

```yaml
apiVersion: barmancloud.cnpg.io/v1
kind: ObjectStore
metadata:
  name: pg-prod-s3
  namespace: db
spec:
  configuration:
    destinationPath: s3://acme-pg-backups/prod
    endpointURL: https://s3.ap-northeast-2.amazonaws.com
    s3Credentials:
      accessKeyId:
        name: pg-prod-s3-creds
        key: ACCESS_KEY_ID
      secretAccessKey:
        name: pg-prod-s3-creds
        key: SECRET_ACCESS_KEY
    wal:
      compression: zstd
      maxParallel: 8
    data:
      compression: zstd
  retentionPolicy: "30d"
  instanceSidecarConfiguration:
    retentionPolicyIntervalSeconds: 1800
```

- `.spec.configuration` 与内置 `barmanObjectStore` 格式相同。`wal.maxParallel` 在恢复时并行下载 WAL，缩短恢复时间。
- `spec.retentionPolicy: "30d"` 是从 `Cluster` 移过来的位置。它同时管理备份保留与 WAL 保留，如果希望 PITR 窗口更长，就要调大。
- 生产中相比静态访问密钥 Secret，更建议用实例 ServiceAccount 配合 IRSA 或 Workload Identity 注入凭证。
- `instanceSidecarConfiguration` 作用于使用该对象存储的所有实例边车，修改后可能在下一次调谐时触发集群滚动更新。

### 5.3 Cluster 与 ScheduledBackup

```yaml
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata:
  name: pg-prod
  namespace: db
spec:
  instances: 3
  imageName: ghcr.io/cloudnative-pg/postgresql:19.0-system-trixie
  storage:
    size: 100Gi
  walStorage:
    size: 10Gi
  plugins:
    - name: barman-cloud.cloudnative-pg.io
      isWALArchiver: true
      parameters:
        barmanObjectName: pg-prod-s3
```

```yaml
apiVersion: postgresql.cnpg.io/v1
kind: ScheduledBackup
metadata:
  name: pg-prod-nightly
  namespace: db
spec:
  # 6 字段 cron（首位是秒）。按 operator Pod 的时区（通常 UTC）解析，
  # 所以 UTC 17:30 = KST 02:30
  schedule: "0 30 17 * * *"
  backupOwnerReference: self
  cluster:
    name: pg-prod
  method: plugin
  pluginConfiguration:
    name: barman-cloud.cloudnative-pg.io
```

- `spec.plugins` 中的 `isWALArchiver: true` 开启 WAL 归档，`parameters.barmanObjectName` 指向归档目标的 `ObjectStore`。仅这一处设置，基础备份也使用同一存储。
- `ScheduledBackup.schedule` 是**包含秒的 6 字段 cron**（Go `cron` 包格式），与 Kubernetes CronJob 的 5 字段不同。`spec.cluster` 创建后不可修改；`backupOwnerReference: self` 让 `ScheduledBackup` 成为 `Backup` 对象的所有者，便于清理。`suspend: true` 只暂停计划，`immediate: true` 在创建后立即执行一次。
- CNPG 文档说明“配置 WAL 归档后，即使跨区域也能开箱提供 5 分钟以内的 RPO”。这 5 分钟是归档管线健康时的数值，实际 RPO 取决于 `archive_timeout`（CNPG 默认值）和对象存储延迟。归档延迟与失败要通过指标监控。
- 如果用 GitOps 管理 CNPG 资源，可结合 [Terraform 与 OpenTofu IaC 实战设计](/zh/posts/terraform-opentofu-iac-production-design/) 中密钥与状态分离的原则。恢复后的集群是否正常启动，可参考 [Kubernetes Probe 与资源限制实战设计](/zh/posts/k8s-probes-and-resources-design/) 的 Probe 设计。

### 5.4 PITR 恢复 —— bootstrap.recovery

在 CNPG 中，恢复不是原地倒回现有集群，而是**从基础备份引导一个新集群**。

```yaml
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata:
  name: pg-prod-restore
  namespace: db
spec:
  instances: 3
  storage:
    size: 100Gi
  bootstrap:
    recovery:
      source: pg-prod-origin
      recoveryTarget:
        targetTime: "2026-12-20T03:55:00Z"   # 12:55 KST
        exclusive: false
  externalClusters:
    - name: pg-prod-origin
      plugin:
        name: barman-cloud.cloudnative-pg.io
        parameters:
          barmanObjectName: pg-prod-s3
          serverName: pg-prod
  plugins:
    - name: barman-cloud.cloudnative-pg.io
      isWALArchiver: true
      parameters:
        barmanObjectName: pg-prod-s3
```

- `bootstrap.recovery.source` 对应 `externalClusters` 中的条目名，该条目的 `plugin.parameters.serverName` 指向源集群的备份前缀。
- `recoveryTarget` 只能从 `targetTime`、`targetXID`、`targetName`、`targetLSN`、`targetImmediate` 中选一个。`targetTime` 为 RFC 3339 格式，不带时区的时间戳按 UTC 解析，因此要明确写 `Z` 或 `+09:00`。`exclusive: true` 在目标紧前停止，`targetTLI` 可固定时间线。
- 指定 `targetTime` 或 `targetLSN` 时，operator 会自动选择目标之前完成且最接近的备份。`targetName`、`targetXID`、`targetImmediate` 无法自动选择，必须同时指定 `backupID`（Barman 备份 ID，例如 `20261219T173000`）。
- 省略 `recoveryTarget` 时，会恢复到默认时间线（`latest`）上的最新 WAL。在提升之前不允许修改目录或覆盖角色，恢复完成后 `.spec.database`、`owner`、`secret` 才会生效。
- 如果要在恢复后的集群重新启用 WAL 归档，需同时保留 `spec.plugins`，也可以把只读的源存储与写入用的存储分开。结果用 `kubectl cnpg status`、`kubectl get backups` 查看。

## 6. 还原演练（Restore Drill）与故障诊断清单

### 6.1 验证可恢复性的自动化例行流程

验证备份只有一个办法：真正恢复出来并作为服务打开。把下面顺序固定下来，按计划执行。

1. **隔离恢复** —— 在与生产网络、凭证隔离的命名空间或主机上恢复最新的备份链（全量加依赖的 diff、incr）。不要授予连接生产数据库的权限。
2. **完整性校验** —— 用 `pg_verifybackup`（原生）或 pgBackRest 恢复日志、`pgbackrest info` 检查链条与校验和。启动后检查 `pg_is_in_recovery()`、`pg_last_xact_replay_timestamp()` 和时间线，并用查询检查行数、最新订单时间、序列值等应用不变量。怀疑索引完整性时用 `amcheck` 的 `bt_index_check()`，相关原理见 [PostgreSQL 索引实战设计](/zh/posts/postgresql-index-design/)。
3. **实测 RTO、RPO** —— 记录从开始恢复到能接受查询的时间（RTO），以及最后重放的 WAL 时间、LSN 与假想故障时刻的差（RPO）。超出目标 RTO 时，从备份大小、网络、WAL 重放量、`process-max` 中找原因。
4. **再备份往返验证** —— 在恢复出的集群上再做一次备份，用相同流程再恢复一次，捕获“恢复之后备份就坏了”的情况。
5. **记录与清理** —— 记录使用的链条、耗时、RPO/RTO、失败点，并清理隔离资源。基本节奏是每月至少一次全量恢复，每周至少一次增量链恢复。

### 6.2 最常见的五种失败

| 症状 | 原因 | 检查 | 处理 |
|---|---|---|---|
| 归档延迟 | `archive_command` 失败或太慢、暂存或磁盘不足、超过 `archive-push-queue-max` | `pg_stat_archiver.failed_count`、`last_failed_wal`、`pg_wal` 大小、pgBackRest `archive-push` 日志 | 解决权限、网络、容量等根因。队列超限导致 WAL 被丢弃的话，此后的 PITR 已不可能，需重新全量 |
| WAL 链断裂 | `/bin/true` 绕法、覆盖已有归档、手动删除、保留期过短误删所需 WAL | 恢复日志中的 `could not find file`、`pgbackrest info` 的 WAL 范围、缺失段名 | 归档不覆盖（`test ! -f`），保留期长于备份链加延迟余量，定期执行 `pgbackrest check` |
| 时间线不一致 | 提升导致时间线分叉、归档中有多条时间线、`recovery_target_timeline=latest` 选到非预期时间线 | `.history` 文件、WAL 文件名前 8 位（时间线 ID）、`pg_controldata` 的最新检查点时间线 | 恢复时指定 `current` 或 `0x..`。CNPG 用 `recoveryTarget.targetTLI` |
| 增量基准被删 | 原生增量中先让更早的全量、增量过期、无视依赖手动删除、`pg_combinebackup` 链缺环 | 备份链与清单列表、恢复日志中的 missing required backup | 维护链条依赖表。pgBackRest 会按依赖执行 expire，不要手动删除。原生增量先清理依赖的增量再删全量 |
| 校验和错误 | 磁盘、传输损坏，`pg_checksums` 状态变化后混用的链，pgBackRest 2.60.0 起 restore、expire 默认报错 | 备份、恢复日志中的校验和警告，`pg_verifybackup` | 调查原因并重新全量。`checksum-page-error=n` 只是仅警告的临时措施；过期拒绝会持续到最旧备份中的错误被解决为止 |

### 6.3 诊断流程

```mermaid
flowchart TD
  A["备份或恢复异常"] --> B{"恢复失败了吗?"}
  B -->|"是"| C{"错误里是否有 could not find file 或 missing WAL?"}
  C -->|"是"| D["检查 WAL 归档缺失与链断裂"]
  C -->|"否"| E{"是时间线错误吗?"}
  E -->|"是"| F["检查历史文件与时间线 ID 后显式指定"]
  E -->|"否"| G{"是校验和错误吗?"}
  G -->|"是"| H["调查损坏块并重新全量备份"]
  G -->|"否"| I["检查 pg_combinebackup 链与增量基准是否存在"]
  B -->|"否 — 只是归档延迟"| J{"pg_stat_archiver 失败或延迟吗?"}
  J -->|"是"| K["检查归档命令、凭证、容量、暂存目录"]
  J -->|"否"| L["检查 pg_wal 大小与 archive-push-queue-max"]
```

### 6.4 运营清单

**备份配置**

- `wal_level = replica` 以上，`archive_mode = on`（从备库备份或再归档用 `always`），`archive_command` 只在成功时返回 0 且不覆盖已有文件
- `archive_timeout` 设在 60 秒左右，并把强制切换产生的容量（60 秒时每天约 22.5GiB）计入保留期与存储费用
- 保留策略（全量个数或期限）是否同时覆盖备份链和自最旧全量起始时点的 WAL 归档
- 使用原生增量时，`summarize_wal = on`（需重启）且 `wal_summary_keep_time` 远大于增量间隔，是否维护链条依赖表
- pgBackRest 为 2.60.1 以上，加密仓库为 2.59.3 以上，`archive-push-queue-max` 与 `pg_wal` 磁盘余量是否一并估算
- CNPG 1.31 是否已迁移到 Barman Cloud Plugin（1.32 移除内置方案），`ObjectStore.serverName` 是否留空，`retentionPolicy` 是否移到 `ObjectStore`

**监控与告警**

- 对 `pg_stat_archiver.failed_count` 上升、`last_archived_time` 滞后、`pg_wal` 增长有告警吗
- 对 pgBackRest `info` 中最新 full、diff、incr 的年龄以及备份失败有告警吗
- CNPG 是否把 `barman_cloud_cloudnative_pg_io_last_failed_backup_timestamp`、`..._last_available_backup_timestamp`、`..._first_recoverability_point` 放上仪表盘
- 校验和警告与过期拒绝是否会被注意到

**还原演练**

- 每月至少一次用全量加最新增量链在隔离环境实际恢复
- 实测 RTO、RPO，未达标时记录原因
- 恢复后核对行数、最新时间、序列、索引等一致性
- 演练结果与运行手册保持最新

备份不是靠“在跑”证明的，只能靠“回得去”证明。把 `pg_stat_archiver`、备份仓库状态和定期还原演练记录放在同一块仪表盘上，只有三者同时亮绿灯，才能认为备份是活的。把这些指标集中查看的方法，可在 [结构化日志与指标实战设计](/zh/posts/structured-logging-and-metrics-design/) 中继续了解。
