---
layout: post
title: "PostgreSQL VACUUM与Autovacuum实战：Bloat、Wraparound与PG17-19解析"
summary: "autovacuum每天都在跑，表却一直变大。从MVCC死元组与VACUUM各阶段，到触发公式(50+0.2×N)、PG18上限、worker预算陷阱、四种xmin horizon、回卷与eager freezing，一次讲清。"
image: /img/og/postgresql-vacuum-autovacuum-tuning-zh.png
image_alt: "PostgreSQL VACUUM与Autovacuum实战：Bloat、Wraparound与PG17-19解析"
category: 开发
lang: zh
ref: postgresql-vacuum-autovacuum-tuning
permalink: /zh/posts/postgresql-vacuum-autovacuum-tuning/
---

<dl class="facts">
  <div><dt>默认比例</dt><dd>20<small>%</small></dd></div>
  <div><dt>Freeze Max Age</dt><dd>2亿</dd></div>
  <div><dt>PG18 上限</dt><dd>1亿</dd></div>
  <div><dt>Failsafe</dt><dd>16亿</dd></div>
</dl>

## “autovacuum每天都在跑，表却大了四倍”

一张订单历史表的磁盘占用在三周内翻了四倍。`pg_stat_all_tables` 里的 `last_autovacuum` 每天都有记录，日志里也没有报错。于是排查就停在“autovacuum 确实在跑”这一步。

实际上是三件事同时发生了。

1. 表有 2 亿行，所以 autovacuum 要等到 **死元组超过 4000 万条** 才会启动。公式是 `50 + 0.2 × reltuples`。
2. 在回收那 4000 万条的同时，下一个 4000 万条又堆了上来。有一段时间，产生速度超过了回收速度。
3. 批处理时段里，一个 `idle in transaction` 会话钉住了 **xmin horizon**，于是 VACUUM 扫过的页根本回收不了。

这三件事，“有没有开启 autovacuum”都回答不了。本文按顺序处理接下来的问题：**什么时候开始（触发）、跑得多快（代价）、什么在挡住它（xmin horizon）、以及最危险的失效是什么（回卷）**。

堆页结构、索引结构、以及 `Index Only Scan` 为何依赖可见性映射，写在 [PostgreSQL 索引设计实战](/zh/posts/postgresql-index-design/) 里。这里聚焦的是 **这些页是怎么被回收的**。

## 1. MVCC 与死元组：VACUUM 到底做了什么

### 1.1 UPDATE 只是打标记，并不删除

PostgreSQL 用 MVCC 处理并发。`UPDATE` 不修改原行，而是 **在别处写入新版本**，并把当前事务 ID 写进旧版本的 `xmax`。`DELETE` 不写新版本，只把 `xmax` 打上。

```sql
-- 同一行更新三次，堆里就留下三个版本
UPDATE orders SET status = 'PAID'    WHERE id = 42;
UPDATE orders SET status = 'SHIPPED' WHERE id = 42;
UPDATE orders SET status = 'DONE'    WHERE id = 42;
```

三个版本的 `xmin`/`xmax` 各不相同。某个事务可能需要看第一个版本，另一个事务要看第三个，所以谁都不能随手删掉。正因如此，读不会阻塞写；也正因如此，**再也没人能看见的版本（死元组）** 会堆积。

死元组带来两笔代价。

- **堆空间**：回收之前，别的行用不了那块位置。表文件不会缩小，只会变大。
- **索引条目**：索引仍然指向那些位置。查询顺着指针过去确认，再丢掉。索引越大，损耗越大。

### 1.2 VACUUM 的阶段

`VACUUM` 不会重写整张表。它的进度直接暴露在 `pg_stat_progress_vacuum.phase` 里。

```mermaid
flowchart TB
  A["VACUUM 开始"] --> B["scanning heap<br/>收集死 TID · TidStore"]
  B --> C["vacuuming indexes<br/>删除死索引条目"]
  C --> D["vacuuming heap<br/>回收 line pointer · 更新 VM"]
  D --> E{"堆扫描<br/>结束了吗"}
  E -->|"否（内存不足）"| B
  E -->|"是"| F["cleaning up indexes"]
  F --> G{"末尾有<br/>空页吗"}
  G -->|"有"| H["truncating heap<br/>ACCESS EXCLUSIVE"]
  G -->|"没有"| I["final cleanup<br/>统计 · relfrozenxid"]
  H --> I
```

逐个阶段看：

1. **扫描堆** — 查可见性映射，跳过已经是 all-frozen 的页。其余页里找出死元组、记住 TID，并在能就地整理（prune）时顺手整理。收集到的 TID 从 PG 17 起放在 **TidStore**（radix 树）里。
2. **整理索引** — 用收集到的 TID 从每个索引删掉死条目。每个索引一趟，可以并行。
3. **回收堆** — 把死掉的 line pointer 标记为可复用，并更新这些页的可见性映射位。空闲空间映射也一起更新。
4. **截断末尾页** — 如果表尾有整页是空的，并且能拿到 `ACCESS EXCLUSIVE` 锁，就缩短文件。只有这一步会把空间还给操作系统。
5. **final cleanup** — 更新 `pg_class` 统计、`relfrozenxid` 和累积统计。

容易忽略的是 2~3 步 **可能重复多次**。存放死元组 TID 的内存（`maintenance_work_mem`，autovacuum 用 `autovacuum_work_mem`）不够时，VACUUM 还没扫完堆就转去做索引整理，然后回来再扫。这个次数就是 `index_vacuum_count`。

```sql
SELECT pid, relid::regclass AS table,
       phase, heap_blks_scanned, heap_blks_total,
       index_vacuum_count, dead_tuple_bytes
FROM pg_stat_progress_vacuum;
```

`index_vacuum_count` 大于 1 说明内存不够，这张表会按索引数量把扫描重复好几轮。五个索引的表这个值是 4，等于把索引从头到尾摸了二十遍。PG 17 里这个结构怎么变，见第 6 节。

### 1.3 HOT 与 fillfactor

如果 `UPDATE` 没有碰索引列，并且同一页上还有放新版本的空间，PostgreSQL 会做 **HOT（Heap-Only Tuple）** 更新。这时会发生两件事。

- 不新建索引条目。索引继续指向原位置，而原位置改成了指向新版本的标记。
- 被反复更新的行，**最旧版本与最新版本之间的中间版本在 `SELECT` 执行过程中就会被清掉**。不用等 vacuum。

所以 HOT 比例高的表膨胀得慢得多。比例可以直接从统计视图读。

```sql
SELECT relname,
       n_tup_upd, n_tup_hot_upd, n_tup_newpage_upd,
       round(100.0 * n_tup_hot_upd / greatest(n_tup_upd, 1), 1) AS hot_pct
FROM pg_stat_all_tables
WHERE relname = 'orders';
```

`n_tup_upd` 同时包含 HOT 与非 HOT 更新，`n_tup_newpage_upd` 是满足了 HOT 条件但因为页里没空间而移到新页的更新。所以 **`hot_pct` 低而 `n_tup_newpage_upd` 高**，说明问题不在索引，而在页里的空闲空间。

办法是降低 `fillfactor`。

```sql
ALTER TABLE orders SET (fillfactor = 85);
-- 要重写一次才生效
VACUUM FULL orders;   -- 或 PG 19+ 的 REPACK
```

默认值 100 意味着“把页塞满”，在这种状态下每次更新都只能去新页。降到 85~90，每页留出 10~15% 的余量，HOT 的成功率就上来了。代价是同样的行数需要更多页，表会略大一些。对 **更新频繁、读取也频繁的表**，这笔交易通常值。

`fillfactor` 只对之后写入的页生效，已有的页在重写之前保持原样。改完值要重写一次，不然看不到效果。

## 2. Autovacuum 触发：公式与大表陷阱

### 2.1 公式

autovacuum 在三个条件之一成立时接手一张表。

- **更新/删除触发**：`死元组数 ≥ autovacuum_vacuum_threshold + autovacuum_vacuum_scale_factor × reltuples`
- **插入触发**：`插入数 ≥ autovacuum_vacuum_insert_threshold + autovacuum_vacuum_insert_scale_factor × reltuples × (未冻结比例)`
- **freeze 触发**：`age(relfrozenxid) ≥ autovacuum_freeze_max_age`

PG 18 给第一个式子加了上限。

```
vacuum threshold = Minimum(autovacuum_vacuum_max_threshold,
                           autovacuum_vacuum_threshold
                         + autovacuum_vacuum_scale_factor × reltuples)
```

默认值如下。

| 参数 | 默认值 | 含义 |
|---|---|---|
| `autovacuum_vacuum_threshold` | `50` | 固定下限 |
| `autovacuum_vacuum_scale_factor` | `0.2` | 表大小的 20% |
| `autovacuum_vacuum_max_threshold` | `100,000,000`（PG 18+） | 上限，`-1` 取消 |
| `autovacuum_vacuum_insert_threshold` | `1000` | 插入触发下限，`-1` 则不再因插入触发 |
| `autovacuum_vacuum_insert_scale_factor` | `0.2` | 未冻结页的 20% |
| `autovacuum_analyze_threshold` / `_scale_factor` | `50` / `0.1` | ANALYZE 一侧 |

容易忽略的是 `reltuples` 的性质：它是上一次 `VACUUM` 或 `ANALYZE` 留下的 **估算值**。统计过时，触发也按过时的数字算。统计更新落后的表，autovacuum 的判断依据也一起落后。

### 2.2 20% 在大表上太大

把 `0.2` 翻译成具体数字。

| 行数 | 触发阈值（死元组） | 按每行 100 字节计的回收对象 |
|---|---|---|
| 100 万 | 20 万 | 约 20 MB |
| 1000 万 | 200 万 | 约 200 MB |
| 1 亿 | 2000 万 | 约 2 GB |
| 3 亿 | 6000 万 | 约 6 GB |
| 5 亿以上 | 1 亿（PG 18 上限） | 约 10 GB |

也就是说，1 亿行的表要等死元组攒到 2000 万条，autovacuum **才开始动手**。这段时间里表膨胀到 20%，查询也要多读这些多出来的页。

这里特别容易误读 PG 18 的 `autovacuum_vacuum_max_threshold`。这个上限只在 `0.2 × reltuples` 超过 1 亿时生效，也就是 **行数超过 5 亿的表**。3 亿行的表阈值仍然是 6000 万。上限是“不许无限拖延”的保险丝，不是修大表 20% 问题的开关。

### 2.3 按表设定

大表不要等全局默认值，按表决定。

```sql
-- 1 亿行：从 1% 或 10 万条中较大的那个开始
ALTER TABLE orders SET (
  autovacuum_vacuum_scale_factor = 0.01,
  autovacuum_vacuum_threshold = 100000
);

-- 干脆不要比例，只用固定值，最好预测
ALTER TABLE orders SET (
  autovacuum_vacuum_scale_factor = 0,
  autovacuum_vacuum_threshold = 200000
);
```

把 `scale_factor` 设成 0，触发就与表大小无关了。对行数持续增长的表，这种方式可预测得多，因为规则变成了“每 20 万条死元组来一次”。

三点注意。

- **按表设置 `autovacuum_vacuum_cost_delay` 或 `autovacuum_vacuum_cost_limit`，这个 worker 会退出代价分摊算法。** 官方文档写得很明确：它用自己的值，不再与其他 worker 共享全局预算。要按表钉住代价参数，就得自己算总预算。
- **分区父表不会被 autovacuum 处理。** 每个分区会被处理，但父表的统计不会自动刷新。父表参与的计划变差时，需要手动对父表 `ANALYZE`。
- **临时表也不在范围内。** 要在会话里直接 `VACUUM`。

## 3. 基于代价的延迟与 worker 预算

VACUUM 会自己限速，避免独占 I/O。每读一页、每弄脏一页都记一笔代价，累计到上限就短暂休眠。

| 设置 | 默认值 |
|---|---|
| `vacuum_cost_page_hit` | `1`（页已在共享缓冲区） |
| `vacuum_cost_page_miss` | `2`（需要从磁盘读） |
| `vacuum_cost_page_dirty` | `20`（被 VACUUM 弄脏的页） |
| `autovacuum_vacuum_cost_delay` | `2ms` |
| `autovacuum_vacuum_cost_limit` | `-1` → 使用 `vacuum_cost_limit`（`200`） |

`autovacuum_vacuum_cost_limit` 等于 `-1` 并不表示“autovacuum 没有上限”，而是 **使用普通的 `vacuum_cost_limit` 值 200**。而这 200 是 **由正在运行的 worker 分摊的**。

```mermaid
flowchart TB
  T1["死元组 ≥ 50 + 0.2 × reltuples"] --> L["autovacuum launcher<br/>naptime 1 分钟"]
  T2["插入 ≥ 1000 + 0.2 × 未冻结比例"] --> L
  T3["age(relfrozenxid) ≥ 2亿"] --> L
  L --> W["worker<br/>max_workers 3 · worker_slots 16"]
  W --> K["代价累计<br/>hit 1 · miss 2 · dirty 20"]
  K --> P["cost_limit 200 ÷ 活跃 worker 数<br/>用尽则 cost_delay 2ms 休眠"]
  P --> R["堆页回收"]
  X["xmin horizon 被钉住<br/>长事务 · 槽 · 2PC · feedback"] -.->|"阻断回收"| R
```

### 3.1 算一下吞吐上限

用完 200 点代价再睡 2ms，每秒的代价预算大约是 `200 / 0.002 = 100,000`。除以每页单价就得到上限。

- 页命中：100,000 ÷ 1 = **10 万页/s**（8KB 约 780MB/s）
- 页未命中：÷ 2 = **5 万页/s**
- 页弄脏：÷ 20 = **5000 页/s**（约 40MB/s）

也就是说 VACUUM 弄脏的页越多，速度越被 dirty 单价锁死。实际运行里读本身的耗时更大，通常到不了这些数字，但它们是 **判断“为什么这么慢”的基准**。

### 3.2 加 worker 反而更慢的陷阱

这是本文最想被引用的一段。

把 `autovacuum_max_workers` 从 3 提到 6，代价上限还是 200。于是每个 worker 的预算变成 200/6 ≈ 33，比之前的 200/3 ≈ 67 小一半，每个 worker **睡两倍的次数**。总吞吐不变，但完成一张表的时间翻倍。更多 worker 长时间抱着大表，其他表只能排队，最后得到“worker 加多了，膨胀反而更严重”的结论。

加 worker 就要同时加预算。

```sql
-- 6 个 worker，每个约 100
ALTER SYSTEM SET autovacuum_max_workers = 6;
ALTER SYSTEM SET autovacuum_vacuum_cost_limit = 600;
SELECT pg_reload_conf();
```

PG 18 起 `autovacuum_worker_slots`（默认 16）预先保留后端槽位，`autovacuum_max_workers` 可以在这个上限内 **不重启** 调整。反过来说，`max_workers` 超过 `worker_slots` 的部分毫无作用。`worker_slots` 本身只能在服务器启动时修改。

### 3.3 还有被锁挡回去的情况

autovacuum 会取 `SHARE UPDATE EXCLUSIVE` 锁。持续与之冲突的操作会把它挤走。

- 短周期反复跑 `ANALYZE` 的脚本
- `CREATE INDEX CONCURRENTLY` 的部分阶段
- `ALTER TABLE` 一类命令

官方文档警告说，定期执行与 `SHARE UPDATE EXCLUSIVE` 冲突的命令，可能让 autovacuum 永远无法完成。但有一个重要例外：**为防止回卷而运行的 autovacuum（`pg_stat_activity` 里的查询以 `(to prevent wraparound)` 结尾）不会被自动中断。** 因为它属于危险路径，这是刻意的设计。

## 4. 死元组回收不了的四个原因

VACUUM 很勤奋地跑，页却回收不了。原因几乎总是 **xmin horizon**。VACUUM 不能删掉“某个事务可能还看得见”的版本，所以最旧的快照不前进，回收就停住。

### 4.1 长事务与 idle in transaction

```sql
SELECT pid, state, xact_start,
       now() - xact_start AS duration,
       age(backend_xmin) AS xmin_age,
       left(query, 60) AS query
FROM pg_stat_activity
WHERE backend_xmin IS NOT NULL
ORDER BY age(backend_xmin) DESC
LIMIT 10;
```

如果有一行是 `state = 'idle in transaction'` 且 `xact_start` 在几小时前，那就是 horizon。典型来源是连接池只发了 `BEGIN` 就去闲着，或者 ORM 打开事务之后在里面调用外部 API。

应对有两个：在代码里收窄事务边界，以及在服务端加保险。

```sql
-- 超过五分钟的空闲事务直接终止
ALTER SYSTEM SET idle_in_transaction_session_timeout = '5min';
```

与 `statement_timeout`、`lock_timeout` 分层设置的方法，写在 [零停机模式迁移实战](/zh/posts/zero-downtime-schema-migration/) 里。

### 4.2 非活跃复制槽

逻辑复制槽记录消费者读到了哪里。消费者消失而槽还留着，这个槽的 `xmin` 就成了 horizon，**它之后的所有死元组都回收不了**。

```sql
SELECT slot_name, slot_type, active,
       age(xmin) AS xmin_age,
       age(catalog_xmin) AS catalog_age,
       wal_status
FROM pg_replication_slots
ORDER BY age(xmin) DESC NULLS LAST;
```

`active = false` 且 `xmin_age` 很大的槽必须删掉。删掉可能意味着那台副本要重建，所以先确认它不是还在用的消费者。

### 4.3 没有结局的两阶段提交

`PREPARE TRANSACTION` 留下的不是提交也不是回滚，但它一直握着快照。

```sql
SELECT gid, prepared, age(transaction) AS xid_age
FROM pg_prepared_xacts
ORDER BY age(transaction) DESC;
```

分布式事务协调器消失后很容易留下这种记录。拿 `gid` 去协调器那边核对，用 `COMMIT PREPARED` 或 `ROLLBACK PREPARED` 收尾。

### 4.4 hot_standby_feedback 与备库上的长查询

`hot_standby_feedback = on` 时，备库会持续告诉主库自己的查询需要哪个 horizon。这避免了复制延迟期间的查询被取消，代价是 **主库的 vacuum 被拖住**。文档写得很直白：它“在某些负载下会造成主库膨胀”。

在主库就能看到。

```sql
SELECT pid, application_name, state,
       age(backend_xmin) AS standby_xmin_age, backend_xmin
FROM pg_stat_replication
ORDER BY age(backend_xmin) DESC;
```

这里的 `backend_xmin` 就是那台备库报告的 horizon。值很大时，去备库找出跑得久的查询，要么限制它，要么把它迁到能承受延迟的路径上。

四句话合成一句：**发现死元组回收不了，就在 `pg_stat_activity`、`pg_replication_slots`、`pg_prepared_xacts`、`pg_stat_replication` 四个地方找最旧的 horizon。** 四处就是全部。

## 5. 事务 ID 回卷与 freezing

### 5.1 42 亿与 21 亿

事务 ID 是 32 位。用掉约 42.9 亿个就会绕回 0（回卷）。比较按模 2³² 进行，所以任何 XID“看起来在过去”的范围只有 **约 21.5 亿个事务**。比这更旧的会突然显得在未来，那一刻数据就看不见了。

因此 PostgreSQL 给旧行打上 **frozen** 标记。9.4 之后不再改写 `xmin`，只立一个标志位。frozen 行对任何事务都永远显得旧，所以 XID 空间绕圈也安全。

结论只有一个：**每个数据库的每张表，每 20 亿个事务至少要 vacuum 一次。**

### 5.2 四个阈值

```mermaid
flowchart TB
  A["age(relfrozenxid) 增长"] --> B["普通 VACUUM<br/>只跳过 all-frozen 页"]
  B --> C["Eager Freeze（PG18）<br/>失败率 3% 内提前冻结"]
  C --> D["Aggressive 扫描<br/>vacuum_freeze_table_age 1.5亿"]
  D --> E["Anti-Wraparound<br/>autovacuum_freeze_max_age 2亿"]
  E --> F["Failsafe<br/>vacuum_failsafe_age 16亿"]
  F --> G["只剩 300 万 → 拒绝写入"]
```

| 参数 | 默认值 | 会发生什么 |
|---|---|---|
| `vacuum_freeze_min_age` | 5000 万 | 更旧的 XID 所在行成为冻结候选 |
| `vacuum_freeze_table_age` | 1.5 亿 | 超过就做 aggressive 扫描，未冻结页也全扫 |
| `autovacuum_freeze_max_age` | 2 亿 | 超过则 **即使 `autovacuum = off`** 也会强制 autovacuum |
| `vacuum_failsafe_age` | 16 亿 | 最后手段，见下 |

`vacuum_freeze_table_age` 会被悄悄限制在 `autovacuum_freeze_max_age` 的 95%，留出空间让普通 VACUUM 在强制 autovacuum 之前先动手。

**failsafe** 是最后的保险。过了 16 亿，VACUUM 会做三件事。

- 关掉基于代价的延迟。不再节省 I/O。
- 跳过索引 vacuum。此时冻结比回收堆更急。
- 解除 Buffer Access Strategy，使用全部共享缓冲区。

走到这一步，系统已经在危险区，日志里的告警就是信号。PG 18 之前在距回卷 4000 万个事务时告警，PG 19 起改为 **1 亿个事务**。如果继续无视，到只剩 300 万个时，服务器就不再分配新 XID 并拒绝写入。

```sql
-- 按危险程度排数据库
SELECT datname, age(datfrozenxid) AS xid_age,
       round(100.0 * age(datfrozenxid) / 2000000000, 2) AS pct_to_wraparound
FROM pg_database
ORDER BY age(datfrozenxid) DESC;
```

还有一点。提高 `autovacuum_freeze_max_age` 会让强制 vacuum 的周期变慢，但不是免费的：`pg_xact` 和 `pg_commit_ts` 会随之变大。按文档，默认 2 亿意味着 `pg_xact` 约 50MB、`pg_commit_ts` 约 2GB；最大 20 亿则约为 0.5GB 和 20GB。

### 5.3 PG 18 的 eager freezing

PG 18 之前，vacuum 从不碰 all-visible 的页。于是“all-visible 但还不是 all-frozen”的页不断累积，等到 aggressive vacuum 时必须一次性全扫。大表上这一趟可能就是几个小时。

PG 18 让普通 vacuum 也 **顺手先冻结一部分** 这样的页。调节值是 `vacuum_max_eager_freeze_failure_rate`（默认 `0.03`）。

- 允许扫描后冻结失败的比例达到关系总页数的 3%，超过就停止 eager 扫描。
- 成功冻结另有上限：不超过 **all-visible 但未 all-frozen 页的 20%**。

这个上限是为了避免白干。快被再次修改的页提前冻结，等于把工夫扔掉。20% 的上限把浪费控制在可接受范围，同时稳定减少下一次 aggressive vacuum 要扫的页数。

设为 `0` 就关闭 eager 扫描，也可以用存储参数按表设置。

### 5.4 MultiXact 单独计算

多个事务同时锁一行会产生 multixact ID。它同样是 32 位，单独管理。默认 `autovacuum_multixact_freeze_max_age` 为 4 亿，`vacuum_multixact_freeze_table_age` 为 1.5 亿。multixact 存储超过约 10GB 时，所有表会更频繁地做 aggressive 扫描。大量使用 `SELECT FOR UPDATE` 的负载要一并盯着。

## 6. PG 17 ~ 19 的变化

### 6.1 PG 17：TidStore

PG 16 之前，vacuum 把死元组的位置存在 **一个数组** 里。这个结构有三个问题。

- 单次分配，上限 1GB。
- 按表大小悲观地预先分配。
- 二分查找，对 CPU 缓存不友好。

PG 17 把这个数组换成了 TidStore，基于 **radix 树（ART）**：块号是键，偏移位图是值。提交信息总结的效果是：

- 1GB 的上限消失了。
- 内存占用常常 **小一个数量级甚至更多**，取决于块与偏移的分布；一些基准报告最多可到 20 倍。
- 索引整理时查 TID 快了好几倍。

生产里能感觉到的是 `index_vacuum_count`。因为 `maintenance_work_mem` 不够而反复扫堆的情况大幅减少。进度信息也随之变了。

- `max_dead_tuples` → `max_dead_tuple_bytes`
- `num_dead_tuples` → `num_dead_item_ids`
- 新增 `dead_tuple_bytes`

进度从“多少条”变成“多少字节”，因为用 TidStore 之后条数与内存的关系不再可预测。

### 6.2 PG 18：安全绳与可观测性

| 变化 | 内容 |
|---|---|
| `autovacuum_vacuum_max_threshold` | 触发阈值上限（默认 1 亿，`-1` 取消） |
| `autovacuum_worker_slots` | 预留 worker 槽位（默认 16），`max_workers` 可不重启调整 |
| `vacuum_max_eager_freeze_failure_rate` | eager freezing 比例（默认 0.03） |
| `vacuum_truncate` | 升级为服务器变量（默认 `true`） |
| `io_method` · `pg_aios` | 异步 I/O，vacuum 的顺序读也在内 |
| `pg_stat_all_tables` 时间列 | `total_vacuum_time`、`total_autovacuum_time`、`total_analyze_time`、`total_autoanalyze_time` |
| `track_cost_delay_timing` | 打开后填充 `pg_stat_progress_vacuum.delay_time` |

`vacuum_truncate` 原本是存储参数，现在提升为服务器变量。默认 `true`，意味着 VACUUM 为了切掉末尾页会 **等待** `ACCESS EXCLUSIVE` 锁。在锁等待很痛的大表上，按表关掉它。

```sql
ALTER TABLE orders SET (vacuum_truncate = false);
```

异步 I/O 也作用于 vacuum。`io_method` 默认是 `worker`；要用 `io_uring` 需要带 liburing 的构建。`pg_aios` 视图能看到当前哪些文件句柄在异步队列里。

### 6.3 PG 19：REPACK、并行与优先级

PG 19（2026-11-19）最显眼的变化是 **`REPACK`**，用来替代 `VACUUM FULL` 和 `CLUSTER`，把表重写到新文件。

```sql
-- 不阻塞读写地消除物理膨胀
REPACK (CONCURRENTLY) orders;

-- 按索引重排并刷新统计
REPACK (CONCURRENTLY, ANALYZE) orders USING INDEX orders_created_idx;
```

`CONCURRENTLY` 的机制是这样的。

- 主体在 `SHARE UPDATE EXCLUSIVE` 下运行，**只有在最后交换文件的那一刻** 才取 `ACCESS EXCLUSIVE`。
- 重写期间产生变更用 **逻辑解码** 捕获，在交换前一刻应用。
- `REPACK (CONCURRENTLY)` 不是 MVCC 安全的：提交之后，持有操作开始前快照的事务会看到表是空的。

限制也很明确。

- 需要与表加索引总量相当的可用空间。
- 没有主键和基于索引的 replica identity 就不能用 `CONCURRENTLY`。
- 不能用于 `UNLOGGED` 表、分区表、物化视图、系统目录和非 heap 访问方法。
- 执行期间并发更新或删除的行超过约 1.04 亿时会失败。
- 需要逻辑解码槽，因此 `max_repack_replication_slots` 必须允许创建。
- 表上存在无效（INVALID）索引会被拒绝，先删掉或者 `REINDEX`。

进度在 `pg_stat_progress_repack` 里，`CLUSTER` 和 `VACUUM FULL` 也用同一个视图。

回收膨胀的手段整理如下。

| 手段 | 锁 | 归还空间 | 备注 |
|---|---|---|---|
| `VACUUM` | `SHARE UPDATE EXCLUSIVE` | 仅末尾页 | 可复用，但文件不缩小 |
| `VACUUM FULL` | `ACCESS EXCLUSIVE` | 全部 | 重写，服务中断 |
| `CLUSTER` | `ACCESS EXCLUSIVE` | 全部 | 顺带重排，服务中断 |
| `REPACK`（PG 19） | `ACCESS EXCLUSIVE` | 全部 | 重写 + 可选重排 |
| `REPACK (CONCURRENTLY)`（PG 19） | 短暂 `ACCESS EXCLUSIVE` | 全部 | 几乎零停机 |

PG 19 对 vacuum 本身也有改动。

- **并行 autovacuum**：`autovacuum_max_parallel_workers` 与按表 `autovacuum_parallel_workers` 让索引处理并行化。
- **优先级评分**：`autovacuum_*_score_weight` 决定先处理哪些表，结果可在 `pg_stat_autovacuum_scores` 查看。
- **共享代价上限**：并行 vacuum 的 leader 与 worker 共享代价上限。以前每个 worker 只算自己的代价，整体可能花掉预算的数倍。
- **进度视图扩展**：`pg_stat_progress_vacuum` 增加 `started_by`（谁发起）和 `mode`（是否 aggressive）。
- **查询也能设置 all-visible**：顺序扫描现在可以标记 all-visible 页，于是即使没有 vacuum，`Index Only Scan` 的 `Heap Fetches` 也可能下降。

## 7. 两个监控查询

### 7.1 哪张表有问题

```sql
SELECT c.relname,
       pg_size_pretty(pg_table_size(c.oid))                    AS table_size,
       s.n_live_tup,
       s.n_dead_tup,
       round(100.0 * s.n_dead_tup
             / greatest(s.n_live_tup + s.n_dead_tup, 1), 1)    AS dead_pct,
       s.last_autovacuum,
       s.autovacuum_count,
       round((s.total_autovacuum_time / 1000.0)::numeric, 1)   AS autovacuum_sec,
       age(c.relfrozenxid)                                     AS xid_age
FROM pg_class c
JOIN pg_stat_all_tables s ON s.relid = c.oid
WHERE c.relkind = 'r'
  AND s.n_dead_tup > 10000
ORDER BY s.n_dead_tup DESC
LIMIT 20;
```

怎么看：

- **`dead_pct` 高而 `last_autovacuum` 很近**：vacuum 在跑但回收不了，去第 4 节。
- **`last_autovacuum` 很旧而 `n_dead_tup` 没到阈值**：触发太高，去 2.3 节。
- **`autovacuum_sec` 很长、`autovacuum_count` 很频繁**：被代价延迟拖慢，去第 3 节。
- **`xid_age` 超过 10 亿**：那张表就是回卷风险的中心，先调整处理顺序。

`n_dead_tup` 是估算值。用它排序，不要当绝对值信。

### 7.2 现在被什么挡住

```sql
-- 正在执行的 vacuum
SELECT pid, relid::regclass AS table, phase,
       heap_blks_scanned, heap_blks_total,
       index_vacuum_count, dead_tuple_bytes, delay_time
FROM pg_stat_progress_vacuum
ORDER BY dead_tuple_bytes DESC;

-- 持有最旧快照的会话
SELECT pid, state, now() - xact_start AS duration,
       age(backend_xmin) AS xmin_age, left(query, 60) AS query
FROM pg_stat_activity
WHERE backend_xmin IS NOT NULL
ORDER BY age(backend_xmin) DESC
LIMIT 5;

-- 钉住 horizon 的槽与 prepared 事务
SELECT slot_name, active, age(xmin) AS xmin_age, age(catalog_xmin) AS catalog_age
FROM pg_replication_slots
WHERE xmin IS NOT NULL OR catalog_xmin IS NOT NULL
ORDER BY age(xmin) DESC NULLS LAST;

SELECT gid, prepared, age(transaction) AS xid_age
FROM pg_prepared_xacts
ORDER BY age(transaction) DESC;
```

`delay_time` 只有在开启 PG 18 的 `track_cost_delay_timing` 后才有值。如果它占了总时间的一大块，瓶颈就不在 I/O，而在 **代价延迟设置**。

## 8. 总结：按顺序做好五件事

1. **让触发与表大小匹配。** 默认 20% 在 1 亿行的表上就是 2000 万条。大表把 `scale_factor` 降到 0.01 以下，或设成 0 改用固定阈值。PG 18 的 `max_threshold` 只在 5 亿行以上才生效。
2. **加 worker 就加预算。** 只提 `max_workers` 而不提 `autovacuum_vacuum_cost_limit`，预算被切碎，总吞吐不变而单表更慢。PG 18 的 `worker_slots` 是上限。
3. **回收不了就看四个地方。** `pg_stat_activity`（长事务与空闲事务）、`pg_replication_slots`（非活跃槽）、`pg_prepared_xacts`（2PC）、`pg_stat_replication`（`hot_standby_feedback` 的 horizon）。
4. **盯住回卷。** 把 `age(relfrozenxid)` 放到看板上。1.5 亿开始 aggressive，2 亿强制 autovacuum，16 亿触发 failsafe，PG 19 在还剩 1 亿时告警。PG 18 的 eager freezing 是把 aggressive vacuum 的负担提前分摊。
5. **回收膨胀要无停机。** PG 19 用 `REPACK (CONCURRENTLY)` 替代 `VACUUM FULL`。先确认 replica identity 和可用空间，再用 `pg_stat_progress_repack` 盯着。

最后，所有这些调整的起点是 **知道什么没有被回收**。每张表的三个数字——死元组比例、最后一次 vacuum 时间、XID age——能看到，大部分问题就会收敛到“阈值太高”或者“有人在握着 horizon”。区分这两件事，用了本文一半的篇幅。

PG 19 的其他变化如 `pg_plan_advice` 写在 [PostgreSQL 19：从 REPACK 到 pg_plan_advice](/zh/posts/postgresql-19/) 里，HOT 判定与可见性映射的细节在 [PostgreSQL 索引设计实战](/zh/posts/postgresql-index-design/) 里。
