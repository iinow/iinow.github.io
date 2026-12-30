---
layout: post
title: "Amazon DynamoDB单表设计与实战优化：分区键、GSI、事务与Global Tables MRSC"
summary: "基于官方文档整理DynamoDB单表设计与实战优化：分区键与热分区、GSI和LSI、事务、TTL与Streams、Global Tables MRSC。"
image: /img/og/dynamodb-single-table-design-gsi-transactions-production-zh.png
image_alt: "Amazon DynamoDB单表设计与实战优化：分区键、GSI、事务与Global Tables MRSC"
category: 开发
lang: zh
ref: dynamodb-single-table-design-gsi-transactions-production
permalink: /zh/posts/dynamodb-single-table-design-gsi-transactions-production/
---

<dl class="facts">
  <div><dt>单分区写入</dt><dd class="long">1,000<small>WCU</small></dd></div>
  <div><dt>GSI上限</dt><dd class="long">20<small>个</small></dd></div>
  <div><dt>事务上限</dt><dd class="long">4<small>MB</small></dd></div>
  <div><dt>MRSC区域</dt><dd class="long">15<small>个</small></dd></div>
</dl>

在DynamoDB里，性能崩掉的时刻往往不是大流量到来时，而是**建表时定下的某一个键**开始出问题时。写流量集中到一个分区键，即使整张表还有大量余量，这个分区也会被卡在1,000 WCU。不加思考地给GSI挂一个键，它的写限流还会通过背压把基表的写入一起拖住。反过来，只听“DynamoDB就该把所有东西放进一张表”而坚持单表设计，会把备份、加密、生命周期各不相同的各种数据捆在一起。DynamoDB设计不是决定表的数量，而是**把访问模式翻译成键和索引**。

过去两年DynamoDB的外部条件也变了不少。2024年11月14日，按需吞吐价格下调50%，Global Tables价格最多下调67%（11月1日起生效）；2025年6月30日，**Multi-Region Strong Consistency（MRSC）**正式商用。2025年11月19日，GSI支持最多8个属性的复合键；2026年2月3日，跨账户复制的**multi-account global tables**推出。本文依据2026年12月的官方文档，按实战顺序梳理单表建模、分区、GSI、容量模式、事务、TTL、Streams、Global Tables以及运维检查清单。

1. 单表 vs 多表——建模的起点
2. 分区键与热分区——Adaptive Capacity、Split for Heat、Write Sharding
3. GSI、LSI、稀疏索引、GSI重载——如何选择第二个键
4. 容量模式、Warm Throughput、表类——决定成本的三个开关
5. 事务与条件写入——ACID真正生效的边界
6. TTL、Streams、Global Tables、运维——过期清理、复制、监控与12项检查清单

## 1. 单表 vs 多表——建模的起点

### 1.1 每个服务一张表与Item Collection

AWS官方文档给出DynamoDB模式的两种起点：**单表设计（single table design）**与**多表设计（multi table design）**。单表设计把多种实体类型放在一张表里，同时把相关数据收在同一个**item collection**（共享同一分区键的条目集合）内，用排序键（SK）区分。同一item collection里的条目在物理上相邻存放，因此订单头和订单明细这类总是一起读的数据可以**用一次`Query`**取回。文档所说的这一好处，相当于把JOIN前移到键设计里完成的**物化连接**。

官方文档列出的单表优缺点如下。

| 维度 | 内容 |
|---|---|
| 优点——数据局部性 | 一次调用读取多个实体，减少往返。4KB以内的两个条目一次查询为最终一致0.5 RCU，两次查询为1 RCU |
| 优点——运维简化 | IAM策略、加密密钥、CloudWatch告警、容量管理都集中在一张表 |
| 优点——流量平滑 | 不同性质的访问模式汇总到一张表，消费曲线更平滑，预置模式的利用率更高 |
| 缺点——学习曲线 | 需要与关系型思路相反的建模方式，上手难度高 |
| 缺点——共享约束 | 备份是全有或全无，加密是整表共享，所有变更都会流入Streams；各条目要求不同时不利 |
| 缺点——表类与工具 | 热数据和冷数据混在一起会削弱Standard-IA的节省；GraphQL解析器或Enhanced Client等按类映射实体的工具，遇到同一响应里多种类型时较难处理 |

起点很明确：不要像关系型数据库那样先做规范化模型再补查询，而要**先写下这张表要回答的问题列表（访问模式），再为每个问题设计一次读取就能回答的键**。同样思路也体现在[游标分页设计](/zh/posts/cursor-pagination-design/)这类把DynamoDB的`LastEvaluatedKey`直接用作下一页游标的模式中。

### 1.2 什么时候多表才是正确答案

官方文档也指出多表有时更好。如果实体**几乎不会一起查询**，拆成多张表更简单也更安全。单表设计不是万能的，它是访问模式高度耦合时的优化。

| 场景 | 建议 | 原因 |
|---|---|---|
| 一次查询多个实体（订单＋明细、用户＋资料） | 单表 | 在item collection内用一次`Query`完成连接 |
| 分析、聚合（OLAP） | 多表或另一套存储 | DynamoDB的`Scan`不适合分析。导出到S3、用Redshift zero-ETL或OpenSearch |
| 各实体的生命周期、保留期不同 | 多表 | 按表应用Standard-IA，备份与删除范围分开 |
| 团队、安全边界或租户级CMK不同 | 多表 | 表级IAM、KMS与资源策略边界 |
| 简单CRUD、访问模式很少 | 多表 | 每个实体一张表好读好维护；GraphQL解析器一对一映射 |
| 访问模式经常变化 | 考虑多表 | 改键要重灌数据，加GSI要回填。把边界收窄 |
| 一张表里热冷数据混杂 | 考虑拆分 | Standard-IA的节省只作用在冷数据表上 |

```mermaid
flowchart TB
  A["列出访问模式"] --> B{"一次查询多个<br/>实体?"}
  B -->|"是"| C{"生命周期与<br/>安全边界相同?"}
  B -->|"否"| D["多表设计"]
  C -->|"是"| E["单表<br/>+ GSI重载"]
  C -->|"否"| D
  D --> F["每个实体一张表<br/>+ 必要的GSI"]
```

拆表的依据不是实体数量，而是**是否一起读（access correlation）**以及**运维要求是否一致**。如果在同一账户中要给多张表分别配置最小权限策略，[AWS IAM最小权限与跨账户安全](/zh/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)里的资源级策略模式可以直接套用。

### 1.3 电商与SaaS的PK/SK建模示例

下面是一个经典的单表模型，一张表里放着租户、用户、订单、订单明细、商品和支付。`PK`/`SK`是主键，`GSI1PK`/`GSI1SK`是被多种实体共享的**重载GSI**。

| 实体 | PK | SK | GSI1PK | GSI1SK | 典型查询 |
|---|---|---|---|---|---|
| 租户 | `TENANT#t1` | `META` | – | – | 租户设置 |
| 用户 | `TENANT#t1` | `USER#u1` | `USER#u1` | `PROFILE` | 租户的用户列表 |
| 订单 | `ORDER#o1` | `META` | `TENANT#t1` | `ORDER#2026-12-30#o1` | 订单头＋明细 |
| 订单明细 | `ORDER#o1` | `ITEM#i1` | `PRODUCT#p1` | `ORDER#o1` | 按商品查订单 |
| 商品 | `PRODUCT#p1` | `META` | `CATEGORY#books` | `PRODUCT#p1` | 按分类查商品 |
| 支付 | `ORDER#o1` | `PAYMENT#v1` | – | – | 订单的支付记录 |

这个设计最常用的三种访问模式如下。

- **订单头＋明细**：一次`Query`，`PK = "ORDER#o1"`，按排序键顺序返回`META`和`ITEM#…`。
- **租户的订单列表**：在`GSI1`上，`GSI1PK = "TENANT#t1"`、`begins_with(GSI1SK, "ORDER#")`；日期范围用`BETWEEN`缩小。
- **按商品查订单**：同一个`GSI1`上，`GSI1PK = "PRODUCT#p1"`。租户、商品、分类三种实体共用一个索引。

SK不是简单的后缀，而要设计成**分层的复合排序键**。把分组标记和日期放在前面，如`ORDER#2026-12-30#o1`，就能用`begins_with`按“12月的订单”这类范围按键序读取，而不是靠字符串技巧。下面是用`PutItem`写入订单头条目的DynamoDB JSON。

```json
{
  "TableName": "AppTable",
  "Item": {
    "PK": { "S": "ORDER#o1" },
    "SK": { "S": "META" },
    "GSI1PK": { "S": "TENANT#t1" },
    "GSI1SK": { "S": "ORDER#2026-12-30#o1" },
    "entity": { "S": "Order" },
    "status": { "S": "CREATED" },
    "total": { "N": "59000" },
    "version": { "N": "1" },
    "updatedAt": { "S": "2026-12-30T09:00:00Z" }
  },
  "ConditionExpression": "attribute_not_exists(PK)"
}
```

`entity`属性是Enhanced Client或运维工具用来区分条目类型的辅助字段。单个条目的最大尺寸是**400 KB**（包含属性名）；属性名最长64 KB，嵌套最多32层。超过限制的文档、图片或日志正文不要放进表里，放到S3只保存键。

## 2. 分区键与热分区——Adaptive Capacity、Split for Heat、Write Sharding

### 2.1 单个分区的上限

DynamoDB把数据保存在**分区**里，每个分区都有读写吞吐和容量上限。即使整张表的预置容量充足，请求集中在一个分区也会触发`KeyRangeThroughputExceeded`。读和写在每个分区上分别限流，所以同一个分区可能读被限住而写仍正常。

| 项目 | 上限 | 说明 |
|---|---|---|
| 单分区读 | 3,000 RCU/秒 | 最终一致读两次为1 RCU，强一致读一次为1 RCU（按4KB计） |
| 单分区写 | 1,000 WCU/秒 | 1 WCU = 每秒一次1KB写入；事务写入为2倍 |
| 分区大小 | 约10 GB | 写满后自动分裂 |
| 条目大小 | 400 KB | 包含属性名 |
| 分区键 / 排序键 | 2,048 / 1,024字节 | 最小1字节 |
| `Query`返回大小 | 1 MB | 超出时用`LastEvaluatedKey`继续读 |
| Item collection大小 | 10 GB | 仅当表有LSI时适用；没有LSI时集合可跨分区拆分 |
| 表数量 | 每区域2,500张 | 可申请到10,000张，更多则拆分账户 |

条目大小会直接乘到读单位上。例如平均20KB的条目做强一致读，一次就要**5 RCU**，单个分区每秒大约只能处理600次这样的读。把400KB的条目放在热分区，一次读要100 RCU，每秒30次就撞上3,000 RCU上限。“小而频”是DynamoDB的基本原则。

### 2.2 Adaptive Capacity与Split for Heat

分区之间流量不均衡时，DynamoDB会自动启用**Adaptive Capacity**，无需开启也没有额外费用。它做两件事：一是把更多容量临时分给热分区（突发容量）；二是当某个分区持续高负载时，用**Split for Heat**把它一分为二，各自获得容量。分裂后的条目不会重新合并，分区**只分裂不合并**。曾经高预置又调低的表会一直保留分裂出来的分区。

Split for Heat有两个重要限制。

- **表上有LSI时无法拆开item collection。** LSI与基表共享同一分区键，所以同一PK的条目必须留在同一分区。AWS官方博客建议用相同分区键的GSI代替LSI。
- **单调递增的排序键让分裂失去意义。** 用一个分区键配时间戳这类不断增大的SK写入，无论从哪里切，新写入都会落到后一个分区。Split for Heat会识别这种模式而不分裂，因此这个分区键的写入永远被限制在**1,000 WCU**。GSI同理：低基数的GSI分区键配上递增SK，GSI写限流会传导成基表的写背压。

正如官方博客所说，分区键搭配随机的排序键，这个分区键几乎可以支撑无限的WCU；按时间排序的键则享受不到分裂的好处。

```mermaid
flowchart TB
  A["写入集中到<br/>一个分区"] --> B{"Split for Heat<br/>分裂有效?"}
  B -->|"有效"| C["分区分裂<br/>容量翻倍"]
  B -->|"无效"| D["维持1,000 WCU上限"]
  D --> E["Write Sharding<br/>后缀 #0~#9"]
  E --> F["Scatter-Gather<br/>N次Query后合并"]
```

### 2.3 Write Sharding模式

分散写热键的标准做法是**Write Sharding**：在分区键（或GSI分区键）后追加0到N-1的分片后缀，把一个逻辑键拆到N个物理分区。

- **选分片**：`hash(目标ID) % N`或随机。对同一用户的事件列表这类以后要一起看的数据用哈希；简单计数器用随机即可。
- **写入**：每个请求落到一个分片（如`SHARD#3`），单分区写量降为原来的N分之一。
- **读取（Scatter-Gather）**：对N个分片分别`Query`，在应用层合并。N次查询各自消耗RCU，预置模式还要有承受瞬时并行读的容量。文档建议并行执行时检查预置容量和成本影响。
- **权衡**：分片越多写上限越高，但读调用次数和成本也一起增加。从10个左右开始，看写指标再调整。

```json
{
  "TableName": "AppTable",
  "Item": {
    "PK": { "S": "USER#u1" },
    "SK": { "S": "EVENT#2026-12-30T09:00:00Z#e-8f21" },
    "GSI1PK": { "S": "EVENT_SHARD#3" },
    "GSI1SK": { "S": "2026-12-30T09:00:00Z#e-8f21" },
    "type": { "S": "ORDER_PAID" },
    "shard": { "N": "3" }
  }
}
```

这个例子按`GSI1PK = hash(userId) % 10`把事件写入对应分片；要查“最近一小时的事件”时，对10个分片并行执行`GSI1PK = EVENT_SHARD#n AND GSI1SK BETWEEN :from AND :to`再合并。热门商品的库存或浏览量计数器这类集中写单个条目的场景也用同一办法：分散到10个计数器条目累加，精确总和定期计算或通过Streams汇总。

### 2.4 热分区信号与应对

CloudWatch里`WriteKeyRangeThroughputThrottleEvents`（或`ReadKeyRangeThroughputThrottleEvents`）上升，且`ThrottledRequests`的`ThrottlingReason`是`KeyRangeThroughputExceeded`，说明撞到了分区级限制。整表`ConsumedWriteCapacityUnits`没到上限却写入被拒时，先看这个信号。Split for Heat有时几分钟内会自动解决，所以先确认限流是否很快消失，持续存在再从下面选一种应对。

| 原因 | 症状 | 应对 |
|---|---|---|
| 按时间或自增键写入集中 | 单分区卡在1,000 WCU上限 | Write Sharding、随机后缀 |
| 低基数分区键（如`STATUS#OPEN`） | GSI写限流，背压到基表 | 在键里组合日期、分片或租户 |
| 流量集中在一个热门条目 | 只有某个PK被限流 | 分片计数器、条目拆分 |
| 带LSI的表 | 无法拆分item collection，10GB限制 | 用GSI替代LSI |
| 条目很大（几十到几百KB） | 少量请求就耗尽RCU/WCU | 拆分属性、卸载到S3、压缩 |
| 预置过高后再调低 | 分区数量不会减少 | 一开始就按预计量预置 |

## 3. GSI、LSI、稀疏索引、GSI重载——如何选择第二个键

### 3.1 GSI vs LSI

二级索引用于按主键以外的属性查询。**GSI（全局二级索引）**可以有与基表不同的分区键和排序键；**LSI（本地二级索引）**与基表共享分区键，只换一个排序键。实战中几乎总是应该避开LSI、使用GSI。

| 项目 | GSI | LSI |
|---|---|---|
| 默认配额 | 每表20个（可申请调整） | 每表5个（不可调整） |
| 创建时机 | 建表后可在线上添加 | 只能在建表时 |
| 键结构 | 分区键＋可选排序键（自由组合） | 与基表相同的分区键＋另一个排序键 |
| 读一致性 | 只有最终一致 | 支持强一致读 |
| 未投影属性 | 无法从GSI回查基表 | 自动从基表抓取（延迟和成本更高） |
| 容量 | 每个索引独立的RCU/WCU，有写背压 | 与基表共享容量 |
| Item collection上限 | 无 | 每个分区键10 GB |
| Split for Heat | 支持 | 阻止item collection分裂 |
| MRSC Global Tables | 支持（GSI读为最终一致） | 不支持 |
| 存储成本 | 索引条目单独计费 | 与基表一起计费 |

GSI的同步是**异步、最终一致**的。写入通常不到一秒就反映出来，但故障时可能延迟，所以要把GSI读的结果当作可能不是最新的。GSI上只能用`Query`和`Scan`，不能`GetItem`或`BatchGetItem`。索引键属性必须是顶层的`String`/`Number`/`Binary`；写入条目时索引键属性类型与模式不符会抛`ValidationException`。

投影可选`KEYS_ONLY`、`INCLUDE`或`ALL`。主键和索引键总是包含在内；用`INCLUDE`指定的非键属性，在所有二级索引上合计不能超过**100个**（同一个属性名放进两个索引算两个）。`ALL`的存储和写入成本最高。

### 3.2 稀疏索引与GSI重载

**稀疏索引**直接利用GSI的默认行为：条目缺少索引键属性就不会写入索引。因此只把索引键属性放在**满足条件的条目**上，就能让索引保持很小，大幅降低存储、写入和读取成本。官方文档的例子是“未发货订单”：在订单上放一个`isOpen`属性，发货时删除；以`isOpen`为键的索引里就只剩未完成的订单。

**GSI重载**是把不同实体的键值混进同一个索引。1.3节的`GSI1PK`/`GSI1SK`就是典型重载：`TENANT#t1`返回租户的订单列表，`PRODUCT#p1`返回按商品的订单历史，`CATEGORY#books`返回分类下的商品。不必为每种实体单独建GSI，省下索引数量和写入成本。

```json
{
  "TableName": "AppTable",
  "Item": {
    "PK": { "S": "ORDER#o1" },
    "SK": { "S": "META" },
    "GSI1PK": { "S": "OPEN#TENANT#t1" },
    "GSI1SK": { "S": "2026-12-30T09:00:00Z#o1" },
    "status": { "S": "OPEN" }
  }
}
```

当`status`变成`SHIPPED`时，用`UpdateExpression`执行`REMOVE GSI1PK, GSI1SK`，这笔订单就从“未完成订单”索引里消失了。查询`GSI1PK = "OPEN#TENANT#t1"`只返回未完成的订单，最新的在前。索引变小，索引写入WCU和查询RCU也随之下降。

### 3.3 GSI写入成本与在线创建索引

GSI不只增加读成本，它还**直接挂在基表的写入路径上**。写基表时每个受影响的GSI也要写；GSI写容量不够，这份背压就会去限流基表写入。对预置模式，官方文档建议把GSI的写容量设为**大于等于**基表的写容量。

| 写入动作 | GSI写入次数 |
|---|---|
| 新条目定义了索引键属性 | 1次插入 |
| 索引键值从A变为B | 2次（删除＋插入） |
| 删除了索引键属性 | 1次删除 |
| 索引键不变，仅投影属性变化 | 1次更新 |
| 既不是索引键也不是投影属性 | 0次 |
| 原本不在索引中的条目又有了键值 | 1次插入 |

索引条目的存储大小＝基表主键＋索引键＋投影属性＋**每个条目100字节开销**。索引条目超过1KB，写入WCU也按比例增加。还要记住：把易变属性设为索引键，同一次更新在GSI上会被计为2次写入。

给已有表添加GSI时，DynamoDB会读取基表进行回填。过程在线进行、不中断业务，但回填会消耗写容量并可能触发限流。通过控制台或CloudWatch的`OnlineIndexPercentageProgress`、`OnlineIndexConsumedWriteCapacity`、`OnlineIndexThrottleEvents`观察进度和影响。按默认配额，基表超过**50 TB**时未经加白不能创建GSI。如果表的写入量很大或存在热分区，在开始回填前先把GSI写容量提上去。

```mermaid
flowchart TB
  A["PutItem / UpdateItem"] --> B["基表写入"]
  B --> C{"存在GSI<br/>键属性?"}
  C -->|"否"| D["不写GSI<br/>稀疏索引"]
  C -->|"是"| E["异步写GSI<br/>改键计2次"]
  E --> F{"GSI写容量<br/>充足?"}
  F -->|"是"| G["完成，毫秒级可见"]
  F -->|"否"| H["背压限流<br/>基表写入"]
```

### 3.4 多属性GSI键与近期变化

自2025年11月19日起，GSI的分区键和排序键各最多可用4个属性，合计最多**8个属性**的复合键。例如把分区键定义为`(tenantId, region)`、排序键定义为`(round, bracket, matchId)`，就不必再拼`TOURNAMENT#WINTER#SEASON#NA`这样的合成字符串。查询时用等值指定全部分区键属性，排序键属性按定义顺序从左到右使用，不能跳着用。可以直接用已有属性建索引，减少为回填而造值，也没有额外费用。

其他近期变化也会影响设计选择。

| 时间 | 变化 | 对设计的影响 |
|---|---|---|
| 2024-11-14 | 按需吞吐降价50%、Global Tables最多降价67%（11-01生效） | 大多数负载默认选按需模式 |
| 2025-06-30 | Global Tables MRSC正式商用 | 需要跨区域强一致时的选择 |
| 2025-11-19 | GSI多属性复合键（最多8个属性） | 直接用自然属性建索引，无需合成键或回填 |
| 2026-02-03 | multi-account global tables（仅MREC） | 以账户隔离、DR为边界进行复制 |
| 2026-08-05 | 向量搜索正式商用（`SearchVectors`、向量索引） | 嵌入向量放在同一张表里做相似度搜索 |
| 2026-11-05 | Bulk Put Items（S3到现有表） | 把批量导入与应用写入分开 |

向量索引默认每表5个（可申请到20个），同样占用GSI配额。向量维度最大4,096，`SearchVectors`的`TopK`最大100。如果只是给现有DynamoDB应用加一列嵌入向量，可以不另设向量存储。

## 4. 容量模式、Warm Throughput、表类——决定成本的三个开关

### 4.1 按需 vs 预置

DynamoDB的计费和扩缩从**容量模式**开始。官方文档把按需描述为默认选项，也是大多数负载推荐的选择。

| 项目 | 按需 | 预置 |
|---|---|---|
| 计费 | 按请求：RRU（4KB读）、WRU（1KB写） | 按小时对预置的RCU和WCU计费 |
| 默认表配额 | 40,000 RRU＋40,000 WRU | 40,000 RCU＋40,000 WCU |
| 默认账户配额 | 无 | 80,000 RCU＋80,000 WCU |
| 新表初始性能 | 每秒12,000读、4,000写 | 取决于预置值 |
| 扩展特性 | 可瞬时承受上一次峰值的2倍；30分钟内超过2倍可能限流 | Auto Scaling；扩容快、降容每小时受限 |
| 上限设置 | 可用`OnDemandMaxReadRequestUnits`和`WriteRequestUnits`按表设置 | 预置值本身就是上限 |
| 切换 | 预置→按需每24小时滚动窗口最多4次 | 按需→预置随时 |
| 最小单位 | – | 每张表或GSI为1 RCU / 1 WCU |

两种模式的容量单位算法相同。

- **读**：1 RCU（或RRU）＝每秒一次不超过4KB的强一致读，或每秒两次最终一致读；超过4KB向上取整。
- **写**：1 WCU（或WRU）＝每秒一次不超过1KB的写入；超过1KB向上取整。
- **事务**：读和写都消耗**2倍**。因条件失败而取消的事务也会按尝试过的条目收费。
- **GSI读**：只有最终一致，所以每4KB消耗0.5 RCU。

新的按需表从每秒12,000读、4,000写起步，流量增长时可瞬时承受上一次峰值的2倍。例如峰值曾达到每秒50,000次强一致读的表，下次可直接处理到100,000次。但超过峰值2倍的增幅若在**30分钟内**出现就可能被限流，所以预定的大型活动要提前用Warm Throughput预热，或把增长摊到30分钟以上。

预置模式的降容按天受限。每个UTC日从4次可用降容开始，每小时增加1次，最多同时持有4次——一整天最多可降容27次。表和GSI的降容额度相互独立，但一次请求里同时降低两者且其中任一超限时，整次请求会被拒绝。

### 4.2 Warm Throughput

**Warm Throughput**是表和GSI“此刻立刻”能承受的读写量。所有表和GSI默认都有，DynamoDB会依据历史用量自动调整，查看和自动增长都不收费。新按需表的基线大约在每秒4,000 WCU、12,000 RCU，预置表则随预置值而定。手动调高称为**预热（pre-warming）**。

| 项目 | 内容 |
|---|---|
| 计费时机 | 默认值免费；仅手动调高时，按当前值与新值之差收取一次性费用 |
| 费率（以us-east-1为例） | 每增加1个读单位$0.00013（RCU费率），每增加1个写单位$0.00065（WCU费率） |
| 计算示例 | 读单位从12,000提到100,000：88,000 × $0.00013 = **$11.44** |
| 回退 | 升高后的Warm Throughput不能调低 |
| Global Tables | 设置同步到所有副本，并且**在每个区域分别计费** |
| Witness区域 | 没有rWCU、存储和复制传输费用 |
| 表类 | Standard和Standard-IA相同 |

例如把12,000 RCU、4,000 WCU的表预热到100,000 RCU、40,000 WCU，增量的88,000 RCU和36,000 WCU按us-east-1约需$11.44＋$23.40＝$34.84的一次性费用（随区域费率和实际差值变化）。只在发布或大促这类预告有十倍以上瞬时流量时使用；日常流量交给按需自动扩展更省钱。Global Table在一个区域预热就会让所有副本达到相同值并在每个区域计费，所以要乘以副本所在区域数。

### 4.3 表类——Standard vs Standard-IA

**表类（table class）**是在存储成本和吞吐成本之间切换比例的开关。新表默认是**DynamoDB Standard**。

| 项目 | DynamoDB Standard | DynamoDB Standard-IA |
|---|---|---|
| 存储成本 | 基准 | 约**低60%** |
| 读写成本 | 基准（比IA低约20%） | 约**高25%** |
| 性能与持久性 | 相同 | 相同 |
| 切换 | 每30天2次 | 每30天2次 |
| 预留容量 | 支持 | 不支持 |
| 区域 | 所有区域 | 中国区域和GovCloud除外 |
| 适用场景 | 存储成本约占月费用50%以下 | 存储成本约占50%以上，以长期保存为主、更新读取少 |

判断标准很简单：月费用里存储过半且更新读取不频繁，Standard-IA更划算——应用日志、旧订单历史、往季数据都是典型。频繁更新的业务表套用IA，读写成本高出的25%会吃掉存储节省。官方文档也把这一点列为单表的缺点：把热数据和冷数据混在一张表里，很难享受到IA的节省。整体成本优化可以结合[AWS VPC网络与成本优化](/zh/posts/aws-vpc-nat-gateway-privatelink-networking-design/)那样按服务审视流量路径。

## 5. 事务与条件写入——ACID真正生效的边界

### 5.1 条件写入基础

条件写入是DynamoDB里成本最低的一致性工具。给`PutItem`、`UpdateItem`、`DeleteItem`加上`ConditionExpression`，条件为真才执行写入，为假则返回`ConditionalCheckFailedException`（HTTP 400）。这类失败计入`ConditionalCheckFailedRequests`指标，但不算进`UserErrors`。

- **仅插入**：用`attribute_not_exists(PK)`防止同一键被创建两次，是支付请求和Webhook处理的第一道防线。
- **乐观锁**：给条目放一个`version`属性，用`SET version = version + :one ... ConditionExpression: version = :expected`更新。两个并发更新同一流目的请求里，后到的那个会失败并重试。在DynamoDB上处理读—改—写的竞争，这种模式在成本和延迟上都优于分布式锁（[分布式锁设计](/zh/posts/distributed-lock-design/)）。
- **查看条件失败原因**：事务中`CancellationReasons`会给出逐条目的原因；普通的`ConditionalCheckFailedException`要看到失败条目之前的值，可指定`ReturnValuesOnConditionCheckFailure = ALL_OLD`。

下面是一个防止重复创建同一订单ID的`PutItem`请求。

```json
{
  "TableName": "AppTable",
  "Item": {
    "PK": { "S": "ORDER#o1" },
    "SK": { "S": "META" },
    "entity": { "S": "Order" },
    "status": { "S": "CREATED" },
    "version": { "N": "1" },
    "total": { "N": "59000" }
  },
  "ConditionExpression": "attribute_not_exists(PK)",
  "ReturnValuesOnConditionCheckFailure": "ALL_OLD"
}
```

### 5.2 TransactWriteItems与TransactGetItems的规则

DynamoDB事务由`TransactWriteItems`（最多100个`Put`、`Update`、`Delete`、`ConditionCheck`）和`TransactGetItems`（最多100个`Get`）组成。官方文档的限制整理如下。

| 项目 | 规则 |
|---|---|
| 条目数量 | 每个事务最多**100个**不同条目 |
| 请求大小 | 最多**4 MB**。条件失败时，失败条目的存储大小之和也超过4MB则返回`ValidationException`而不是`TransactionCanceledException` |
| 同条目重复 | 同一事务里不能对同一条目做两个动作（`ConditionCheck`＋`Update`不允许） |
| 范围 | 仅限同一AWS账户、同一区域的表。不支持跨区域事务 |
| 索引 | 事务不能以索引为目标 |
| 隔离级别 | 事务之间，以及事务与单条`PutItem`、`UpdateItem`、`DeleteItem`、`GetItem`之间为可串行化；与`BatchGetItem`、`Query`、`Scan`之间为读已提交 |
| 冲突 | 与其他事务冲突抛`TransactionCanceledException`＋`CancellationReasons`；普通写入碰到进行中的事务则抛`TransactionConflictException`。`TransactionConflict`指标递增 |
| 重试 | SDK不会自动重试`TransactionCanceledException`；`TransactionInProgressException`默认重试 |
| 容量 | 每个条目做准备和提交两次底层读写 → **2倍消耗**。条件失败被取消的事务也按尝试过的条目计费 |
| 幂等性 | `ClientRequestToken`在请求完成后**10分钟**内有效，之后同一令牌按新请求处理。窗口内用不同参数复用同一令牌会抛`IdempotentParameterMismatch` |
| Streams | 同一事务的记录可能在不同时刻到达并与其他事务交错。消费者不能假设原子性 |
| 备份与导出 | 在传播过程中做备份或导出，可能只包含事务的一部分 |
| DAX | 支持。`TransactWriteItems`透传DAX，响应后DAX会在后台调用`TransactGetItems`填充缓存，消耗额外RCU |

```json
{
  "TransactItems": [
    {
      "Update": {
        "TableName": "AppTable",
        "Key": {
          "PK": { "S": "ORDER#o1" },
          "SK": { "S": "META" }
        },
        "UpdateExpression": "SET #s = :paid, version = version + :one",
        "ConditionExpression": "version = :expected AND #s = :created",
        "ExpressionAttributeNames": { "#s": "status" },
        "ExpressionAttributeValues": {
          ":paid": { "S": "PAID" },
          ":created": { "S": "CREATED" },
          ":one": { "N": "1" },
          ":expected": { "N": "1" }
        }
      }
    },
    {
      "Put": {
        "TableName": "AppTable",
        "Item": {
          "PK": { "S": "ORDER#o1" },
          "SK": { "S": "PAYMENT#v1" },
          "status": { "S": "APPROVED" },
          "amount": { "N": "59000" }
        },
        "ConditionExpression": "attribute_not_exists(SK)"
      }
    },
    {
      "ConditionCheck": {
        "TableName": "AppTable",
        "Key": {
          "PK": { "S": "ORDER#o1" },
          "SK": { "S": "STOCK#p1" }
        },
        "ConditionExpression": "available >= :qty",
        "ExpressionAttributeValues": { ":qty": { "N": "1" } }
      }
    }
  ],
  "ClientRequestToken": "pay-order-o1-20261230"
}
```

同样的操作换成AWS SDK for Java 2.x如下。关键在于传入`ClientRequestToken`，并在`TransactionCanceledException`里自行根据`CancellationReasons`分支处理。

```java
import java.util.List;
import java.util.Map;
import software.amazon.awssdk.services.dynamodb.DynamoDbClient;
import software.amazon.awssdk.services.dynamodb.model.AttributeValue;
import software.amazon.awssdk.services.dynamodb.model.Put;
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem;
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest;
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException;
import software.amazon.awssdk.services.dynamodb.model.Update;

public class OrderPayment {
  private final DynamoDbClient ddb = DynamoDbClient.create();

  public void markPaid(String orderId, int expectedVersion) {
    var orderKey = Map.of(
        "PK", AttributeValue.fromS("ORDER#" + orderId),
        "SK", AttributeValue.fromS("META"));

    var updateOrder = TransactWriteItem.builder().update(Update.builder()
        .tableName("AppTable")
        .key(orderKey)
        .updateExpression("SET #s = :paid, version = version + :one")
        .conditionExpression("version = :expected AND #s = :created")
        .expressionAttributeNames(Map.of("#s", "status"))
        .expressionAttributeValues(Map.of(
            ":paid", AttributeValue.fromS("PAID"),
            ":created", AttributeValue.fromS("CREATED"),
            ":one", AttributeValue.fromN("1"),
            ":expected", AttributeValue.fromN(Integer.toString(expectedVersion))))
        .build()).build();

    var putPayment = TransactWriteItem.builder().put(Put.builder()
        .tableName("AppTable")
        .item(Map.of(
            "PK", AttributeValue.fromS("ORDER#" + orderId),
            "SK", AttributeValue.fromS("PAYMENT#v" + expectedVersion),
            "status", AttributeValue.fromS("APPROVED")))
        .conditionExpression("attribute_not_exists(SK)")
        .build()).build();

    try {
      ddb.transactWriteItems(TransactWriteItemsRequest.builder()
          .clientRequestToken("pay-" + orderId + "-" + expectedVersion)
          .transactItems(List.of(updateOrder, putPayment))
          .build());
    } catch (TransactionCanceledException e) {
      // SDK不会重试，需要检查CancellationReasons再决定。
      throw new IllegalStateException("cancelled: " + e.cancellationReasons(), e);
    }
  }
}
```

### 5.3 BatchWriteItem vs TransactWriteItems

名字相近，行为完全不同。`BatchWriteItem`用于批量导入，`TransactWriteItems`用于业务不变量。

| 项目 | BatchWriteItem | TransactWriteItems |
|---|---|---|
| 原子性 | 无。可能只有部分成功，失败项在`UnprocessedItems`返回 | 全有或全无 |
| 允许的操作 | 仅`Put`和`Delete`，不能`UpdateItem` | `Put`、`Update`、`Delete`、`ConditionCheck` |
| 条件表达式 | 不支持 | 每条目独立条件 |
| 上限 | 25个请求、16 MB | 100个条目、4 MB |
| 容量 | 与普通写入相同 | 2倍 |
| 失败处理 | 对`UnprocessedItems`做指数退避重试 | 不要重试`TransactionCanceledException`，按原因分支 |
| 用途 | 批量导入、批量退避 | 订单、支付、库存等必须一起提交的业务 |

### 5.4 Global Tables与事务边界

事务的ACID保证**只在发起写入调用的区域内有效**。官方文档明确说明Global Tables不支持跨区域事务。例如在一个在us-east-2和us-west-2都有副本的Global Table上从us-east-1执行`TransactWriteItems`，变更在源区域提交后才复制，所以其他区域可能观察到**只应用了一部分的中间状态**。需要多个条目的一致快照时，用`TransactGetItems`一起读取。

特别地，MRSC Global Tables**根本不支持事务**：不能调用`TransactWriteItems`和`TransactGetItems`，也不支持TTL和LSI。选择MRSC前要拿这些限制对照功能需求。

事务之外的一致性也要设计。重试幂等依靠`ClientRequestToken`只有10分钟有效期，需要更长的窗口就要在表里保存幂等记录（[幂等键设计](/zh/posts/idempotency-key-design/)）。提交后若还要通知外部系统、发送或建索引，用Streams作事件源配合[Transactional Outbox模式](/zh/posts/transactional-outbox-pattern/)一起设计。

## 6. TTL、Streams、Global Tables、运维——过期清理、复制、监控与12项检查清单

### 6.1 TTL规则与陷阱

**TTL（Time to Live）**给条目设置过期时间，让过时数据自动清理。

- 过期属性必须是**Number类型的Unix epoch秒**。字符串或其他类型会被TTL忽略。
- 过期条目通常在**几天内**（API参考说一般两天内）异步删除，这种删除**不消耗WCU**，但并非立即消失。
- 过期但尚未删除的条目仍会被`GetItem`、`Query`、`Scan`**原样返回**。要在结果里排除，需用`FilterExpression`加上`ttl > now`。`FilterExpression`在读取之后过滤，所以RCU按过滤前的量计费。
- 等待删除的过期条目仍可更新；把TTL属性改到未来或删掉，它就不再是过期对象。
- 开启或关闭TTL的`UpdateTimeToLive`**每张表每小时只能调用一次**。开启后完全生效约需1小时；期间对同一张表再次调用，或在TTL已启用的表上换用其他属性名再次启用，都会返回`ValidationException`。遇到“已启用”的错误可当作配置已生效的确认。
- 关闭TTL后删除还可能持续约30分钟；从备份恢复的表需要重新配置TTL。属性名区分大小写。
- **MRSC Global Tables不支持TTL。** 在MREC Global Table上发生TTL删除时，源区域的删除不消耗WCU，但复制过去的删除会在每个副本区域按rWCU（预置）或rWRU（按需）计费。

用Streams接收TTL删除做归档或结算也很常见。TTL删除记录带有`userIdentity.type = "Service"`和`userIdentity.principalId = "dynamodb.amazonaws.com"`，用来与用户删除区分。但在Global Table中，只有TTL实际执行的区域里的记录带`userIdentity`，复制到其他区域的记录无法用该字段识别。Lambda事件源映射的过滤条件如下。

```json
{
  "Filters": [
    {
      "Pattern": "{\"userIdentity\":{\"type\":[\"Service\"],\"principalId\":[\"dynamodb.amazonaws.com\"]}}"
    }
  ]
}
```

Streams本身的保留期是**24小时**，记录按条目维度保证顺序。Lambda默认对每个打开的shard用一个函数实例顺序处理；把`ParallelizationFactor`（最大10）调高增加并发时，同一条目的顺序仍然保持。官方文档建议对Global Table把每个shard的并发读取者限制为1个。

### 6.2 Global Tables——MREC vs MRSC

Global Tables当前版本是`2019.11.21 (Current)`，是提供99.999%可用性SLA的多区域主动-主动复制。一致性模式有**MREC（多区域最终一致）**和**MRSC（多区域强一致）**两种，默认是MREC。同一个Global Table不能混用不同模式的副本，也不能原地切换模式——需要先把副本退回单区域表，再新建。

| 项目 | MREC | MRSC |
|---|---|---|
| 复制方式 | 异步、后台 | 每个条目变更**同步复制到至少另一个区域**后才返回写入成功 |
| 冲突处理 | last-writer-wins | 并发修改同一条目时抛`ReplicatedWriteConflictException`，重试 |
| 读一致性 | 其他区域读为最终一致 | 默认最终一致，`ConsistentRead=true`为强一致。条件表达式也按最新版本评估 |
| RPO | 大于0 | 已确认写入的**RPO为0** |
| 参与区域 | 2个及以上，区域不限 | **恰好3个**（3个副本，或2个副本＋1个Witness），2026年9月时从15个区域中选择 |
| 延迟 | 写入和强一致读延迟较低 | 跨区域协调会增加写入和强一致读延迟 |
| TTL | 支持（复制删除按rWCU/rWRU计费） | **不支持** |
| 事务 | 仅限区域内，不能跨区域 | **不支持** |
| LSI | 支持（消耗复制写入单位） | 不支持 |
| GSI | 支持 | 支持（读为最终一致） |
| Streams | 用于复制 | 不用于复制。启用后同一条目的更新在各副本间顺序一致 |
| `ReplicationLatency`指标 | 发布 | 不发布 |
| 可用性行为 | 新鲜度差距受复制延迟限制 | 只要能与另一个参与区域（副本或Witness）通信，就能写入和强一致读；否则只能最终一致读 |
| 账户 | 同账户 / 多账户（MREC） | 仅同账户 |
| Witness成本 | – | Witness没有rWCU、存储和复制传输费用 |

MRSC支持的区域在2026年9月23日扩展到15个：us-east-1、us-east-2、us-west-2、ca-central-1、eu-west-1、eu-west-2、eu-west-3、eu-central-1、eu-north-1、eu-south-2、ap-northeast-1（东京）、ap-northeast-2（首尔）、ap-northeast-3（大阪）、ap-south-1（孟买）、ap-southeast-1（新加坡）。可以任选其中**任意三个**，也允许跨大洲组合。Witness区域不会作为一张表出现在账户里，用`DescribeTable`的`GlobalTableWitnesses`和`ReplicaStatus`查看状态。

无论是3个副本还是2个副本＋Witness，MRSC的可用性单位都是**“另一个参与区域”而不是多数派**。活跃副本只要能与另一个参与区域（副本或Witness）通信，就能继续处理写入和强一致读；一旦被隔离，就只能提供最终一致读。故障区域恢复后DynamoDB自动追赶；追赶完成前，对该副本的写入和强一致读会以可重试的服务器错误失败，最终一致读仍返回现有数据。要提前演练区域隔离故障，可用AWS Fault Injection Service的DynamoDB Global Tables动作。该实验期间最终一致读仍可用，但计费模式、吞吐等表设置更新会被阻止。

即使表里已有数据，也可以把单区域表转换为MRSC。在源区域调用`UpdateTable`，指定`MultiRegionConsistency=STRONG`以及两个新副本（或一个副本＋Witness），DynamoDB会保留原表、创建副本并复制数据。请求后几分钟内，原表的写入和强一致读延迟就会达到MRSC水平，并在转换完成后继续保持。数据复制视规模可能需要数小时，期间原表仍处理非事务读写。新副本变为`ACTIVE`之前不要把它当作故障转移目标。进行中的转换只有在新副本仍为`CREATING`时才能中止；已完成的MRSC不能再加副本，也不能只删一个副本或Witness。

价格方面，自2024年11月1日起，跨区域复制写入的价格与单区域写入一致。复制写入单位**rWCU/rWRU与单区域WCU/WRU同价**，副本之间复制不收跨区域数据传输费。rWCU/rWRU在每个有副本的**区域分别计费**。MRSC与MREC的复制写入单位结构相同，只有Witness区域免收。2026年2月3日推出的**multi-account global tables**把每个副本放在不同账户和区域，仅支持MREC。每个副本都要把`GlobalTableSettingsReplication`设为`ENABLED`，并通过资源策略允许其他账户加入。它也会发布`ReplicationLatency`指标。

```mermaid
flowchart TB
  A["需要多区域"] --> B{"RPO 0与<br/>强一致读?"}
  B -->|"否"| C["MREC<br/>异步·LWW"]
  B -->|"是"| D{"要用TTL或<br/>事务?"}
  D -->|"是"| E["不能选MRSC<br/>保持单区域"]
  D -->|"否"| F["MRSC<br/>恰好3个区域"]
  F --> G["3个副本，或<br/>2个副本 + Witness"]
```

### 6.3 监控指标与诊断

DynamoDB把表、GSI和Global Table指标发送到CloudWatch。以下指标按1分钟粒度聚合：`ConditionalCheckFailedRequests`、`ConsumedReadCapacityUnits`、`ConsumedWriteCapacityUnits`、`ReadThrottleEvents`、`WriteThrottleEvents`、`ThrottledRequests`、`TransactionConflict`、`SystemErrors`、`UserErrors`、`SuccessfulRequestLatency`、`TimeToLiveDeletedItemCount`等。

| 指标 | 含义与注意点 |
|---|---|
| 消耗容量 | `ConsumedReadCapacityUnits`、`ConsumedWriteCapacityUnits`是实际消耗的容量。`TableName`维度不含GSI，所以GSI要按`GlobalSecondaryIndexName`单独看；写入的`Source`维度区分`Customer`和`GlobalTable`（复制写入） |
| 限流请求 | `ThrottledRequests`是被限流的请求数。用`ThrottlingReason`区分`KeyRangeThroughputExceeded`（分区）、预置上限、按需最大值 |
| 上限事件 | `ReadThrottleEvents`、`WriteThrottleEvents`是撞到容量上限的事件。分区级为`ReadKeyRangeThroughputThrottleEvents`、`WriteKeyRangeThroughputThrottleEvents`；按需上限为`ReadMaxOnDemandThroughputThrottleEvents`；账户上限为`ReadAccountLimitThrottleEvents` |
| 条件失败 | `ConditionalCheckFailedRequests`是条件为假的写入数。HTTP 400但不算进`UserErrors`，所以要先区分是正常流程（拦截重复请求）还是故障 |
| 事务冲突 | `TransactionConflict`是因事务冲突被拒的条目级请求数。上升说明同一条目被并发操作或事务过大，需要收窄 |
| 复制延迟 | `ReplicationLatency`是写入到达其他副本的延迟。MREC和multi-account会发布，**MRSC不发布** |
| 在线索引 | `OnlineIndexPercentageProgress`、`OnlineIndexThrottleEvents`是GSI回填进度与限流。仅在给已有表加索引时出现 |
| TTL删除 | `TimeToLiveDeletedItemCount`是TTL删除的条目数。用来确认TTL确实在工作 |
| KDS复制 | `AgeOfOldestUnreplicatedRecord`、`FailedToReplicateRecordCount`是Kinesis Data Streams复制延迟与失败。使用KDS流时观察 |
| 故障注入 | `FaultInjectionServiceInducedErrors`是AWS FIS实验诱发的错误。在故障演练时与正常错误区分 |

诊断最快的顺序是缩小“撞到哪个上限”。（1）看`ThrottledRequests`和`ThrottlingReason`确认类型；（2）分区级就套用第2章的热分区对策，预置上限就扩容量或开Auto Scaling，按需上限就看`OnDemandMaxReadRequestUnits`和`WriteRequestUnits`设置；（3）条件失败和事务冲突可能是正常流程而非错误，要结合调用方的重试策略看；（4）Global Table用`ReplicationLatency`和`PendingReplicationCount`看复制状态（MRSC没有`ReplicationLatency`，要看请求延迟结合`FaultInjectionServiceInducedErrors`）。

### 6.4 反模式与替代方案

| 反模式 | 症状 | 替代方案 |
|---|---|---|
| 列表查询用`Scan`＋`FilterExpression` | 读完整表再过滤，RCU暴涨 | 按访问模式设计GSI或复合键做`Query` |
| 按时间或单调递增SK集中写入 | 单分区1,000 WCU上限，Split for Heat无效 | Write Sharding、随机后缀、分片计数器 |
| 每种实体单独建GSI | 逼近20个配额，写入成本成倍 | 稀疏索引＋GSI重载 |
| 使用LSI | 10GB item collection限制、阻止分裂、MRSC不支持 | 换成相同分区键的GSI |
| 滥用`ALL`投影 | 索引存储和写入成本高 | 用`KEYS_ONLY`或`INCLUDE`，只放必需属性 |
| 事务包得过大 | 2倍容量、冲突、超过4MB | 只把必须一起提交的条目放一起 |
| 指望`BatchWriteItem`保证一致性 | 部分成功、无条件表达式 | 业务不变量用`TransactWriteItems`，批量用`BatchWriteItem`＋`UnprocessedItems`重试 |
| 把TTL当作立即删除 | 过期条目仍出现在读取结果 | `FilterExpression`过滤`ttl > now`，接受数天延迟 |
| 接近400KB的条目 | 一次读取消耗几十RCU | 拆分属性、卸载到S3 |
| 先高预置再调低 | 分区不会合并，效率持续偏低 | 按预计量起步并用Auto Scaling |
| 指望MREC有事务一致性 | 其他区域观察到部分应用 | 跨区域事务不可行，用`TransactGetItems`取快照 |
| 把MRSC和TTL、事务一起设计 | 功能不支持导致返工 | 先用6.2的对比表核对 |

### 6.5 实战12项检查清单

| # | 检查项 |
|---|---|
| 1 | 是否先列出访问模式，并为每个问题选好一次读取就能回答的PK/SK |
| 2 | 是否计算了分区键基数和单分区最大写入（1,000 WCU/秒） |
| 3 | 写入是否集中在单调递增的排序键上；是的话是否用了Write Sharding |
| 4 | 是否避开了LSI，从而躲开10GB item collection限制和Split for Heat阻断 |
| 5 | GSI是否通过重载和稀疏索引控制在默认配额20个以内 |
| 6 | GSI写容量是否不低于基表，并监控GSI限流对基表的背压 |
| 7 | 投影是否收敛到`KEYS_ONLY`/`INCLUDE`，非键属性合计不超过100个 |
| 8 | 是否考虑了容量模式（默认按需，按需才预置）和切换限额（24小时4次） |
| 9 | 大促等活动是否用Warm Throughput预热，并估算按区域、按副本的一次性费用 |
| 10 | 是否评估了冷数据拆分与Standard-IA（30天2次切换、不支持预留容量） |
| 11 | 事务是否遵守100条目、4MB、2倍容量、同一目不可重复，并处理了`ClientRequestToken`和`CancellationReasons` |
| 12 | 是否配置了TTL过期过滤、TTL删除识别（`userIdentity`）、Streams 24小时保留以及监控指标和告警 |

### 6.6 结语

DynamoDB单表设计的要点不是“一张表”，而是守住**访问模式 → 键 → 分区分布 → 索引 → 成本**这个顺序。知道单分区1,000 WCU和Split for Heat的边界再去选键，绝大多数热分区在设计阶段就能排除。GSI用重载和稀疏索引精简，容量模式以按需为默认，再用预热和表类调整成本。需要一致性的地方用条件写入和事务，但要接受2倍容量、4MB和区域边界；需要多区域时，先用表格确认MREC与MRSC的功能差异（MRSC不支持TTL、事务、LSI，且必须恰好3个区域）。守住这个顺序，DynamoDB就不只是“很快的键值存储”，而是成本和延迟都可预测的运营数据库。
