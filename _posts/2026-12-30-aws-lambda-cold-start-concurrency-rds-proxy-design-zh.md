---
layout: post
title: "AWS Lambda实战：冷启动、SnapStart、Java25、SQS并发与RDS Proxy"
summary: "从冷启动、并发与SQS事件源映射到RDS Proxy连接池，结合Java 25 AOT cache、SnapStart、Provisioned Concurrency与Managed Instances，基于官方文档整理AWS Lambda实战设计。"
image: /img/og/aws-lambda-cold-start-concurrency-rds-proxy-design-zh.png
image_alt: "AWS Lambda实战：冷启动、SnapStart、Java25、SQS并发与RDS Proxy"
category: 开发
lang: zh
ref: aws-lambda-cold-start-concurrency-rds-proxy-design
permalink: /zh/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/
---

<dl class="facts">
  <div><dt>1个vCPU</dt><dd class="long">1,769<small>MB</small></dd></div>
  <div><dt>SQS默认上限</dt><dd class="long">1,250<small>并发</small></dd></div>
  <div><dt>Proxy连接寿命</dt><dd class="long">24<small>小时</small></dd></div>
  <div><dt>管理费(CPU)</dt><dd class="long">15<small>%</small></dd></div>
</dl>

Lambda函数每次调用都会创建一个执行环境，并在其中只运行一个处理程序。所以一开始看起来几乎不需要配置。但是进入生产环境后，大部分慢响应都来自处理程序代码之外：新的执行环境要启动JVM、组装Spring上下文、建立数据库连接——这就是所谓的**冷启动**。官方文档指出，冷启动通常出现在不到1%的调用中，耗时从不到100ms到超过1秒不等。平均值很小，但在流量突增时决定体验的p99，恰恰由剩下的那1%造就。

2025年末到2026年，Lambda的外部条件也变了很多。**2025年11月14日**，**Java 25托管运行时**正式发布，CDS被替换为Project Leyden的**AOT cache**，SnapStart和Provisioned Concurrency也解除了tiered compilation在C1的停止。同年11月30日（re:Invent 2025），**AWS Lambda Managed Instances**正式发布，可以在VPC内的EC2实例上以多并发方式运行函数。2026年10月Lambda Web Functions推出后，经典Lambda在文档中开始被称为“Event Function”——本文中的“Lambda”指的就是这个Event Function。SQS事件源映射新增了**预置模式**（`ProvisionedPollerConfig`），而RDS Proxy仍保留着连接寿命24小时这样的固定上限，以及liveness检查的陷阱。

本文基于2026年12月的官方AWS文档（`docs.aws.amazon.com/lambda/`、Lambda定价页、`docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-*`），按实战顺序梳理执行模型、SQS并发、RDS Proxy连接池以及成本与运维检查。美元价格如无特别说明，均为美国东部（弗吉尼亚北部，us-east-1）价格。

1. 执行环境与冷启动——Init、Invoke、Shutdown，1,769MB = 1 vCPU，Arm64
2. Java 25与SnapStart vs Provisioned Concurrency——AOT cache、Uniqueness、计费
3. AWS Lambda Managed Instances——多并发、EC2计费 + 管理费
4. 并发与SQS事件源映射——默认1,250、预置模式100,000、部分批处理失败
5. VPC与RDS Proxy连接池设计——Hyperplane ENI、Pinning、超时包络
6. 成本、监控、故障排查与12项检查清单

## 1. 执行环境与冷启动——Init、Invoke、Shutdown，1,769MB = 1 vCPU，Arm64

### 1.1 执行环境生命周期与三个时限

Lambda在名为执行环境（execution environment）的隔离空间中处理调用。执行环境的生命周期分为**Init → Invoke → Shutdown**三个阶段；调用结束后并不会消失，而是被**冻结（freeze）**以等待下一次调用。唤醒冻结环境继续处理，就是**热启动**。

| 阶段 | 做什么 | 时限 |
|---|---|---|
| Init | 初始化扩展、启动运行时、执行处理程序外的静态代码 | 按需模式10秒；Provisioned Concurrency、SnapStart、Managed Instances最多15分钟 |
| Invoke | 运行处理程序。函数超时限制整个阶段 | 默认3秒，最大900秒（Managed Instances的异步与ESM为5,400秒） |
| Shutdown | 清理已注册的外部扩展，超时则发送SIGKILL | 无扩展0ms、内部扩展500ms、外部扩展2,000ms |

按需模式的Init超过10秒时，Lambda会丢弃这次初始化，并在第一次调用时按函数超时重试。日志中会留下类似`INIT_REPORT Init Duration: ... Phase: init Status: timeout`的行。反之，Provisioned Concurrency、SnapStart和Managed Instances的初始化最长可以用15分钟——准确公式是**max(130秒, 配置的函数超时（最长900秒）)**。对需要启动JVM和Spring Boot的Java函数，这段余量很关键。

调用结束后的执行环境每隔几小时会被Lambda强制回收，以应用运行时补丁。所以不能假设热环境会一直存在。处理程序外的全局变量会被复用，但环境消失后会重新创建。`/tmp`可以配置为512MB到10,240MB，同一执行环境的下一次调用仍能看到其中的内容。常量、客户端和连接池放在处理程序外；剩余时间和每次调用的状态放在处理程序内，这是基本形态。

冷启动是“下载代码、准备环境、执行初始化代码”全部完成之前的延迟，这段时间同样计费。初始化代码放在处理程序外时，这段时间会计入`Duration`，Init Duration单独输出在`INIT_REPORT`中。因此，即使处理程序只用了20ms，只要冷启动用了2秒，这次调用就会按2秒多计费。

### 1.2 按内存比例分配CPU与Arm64（Graviton）计费

Lambda的CPU不是单独选择的，而是**按内存比例**分配。内存可以在128MB到10,240MB之间以1MB为单位设置，**1,769MB相当于1个vCPU**，最高约6个vCPU。对CPU瓶颈的函数，提高内存、缩短单次处理时间往往更省钱。反过来，只吃内存不吃CPU的函数配置1,769MB，只会让账单增加。

架构可选**x86_64**或**arm64**。arm64运行在AWS Graviton处理器上，请求价格相同，但每GB-秒的Duration单价比x86低**20%**。AWS在Graviton2发布时介绍“相同任务最快提升19%性能、降低20%成本、价格性能比最高提升34%”。文档说明Lambda不保证特定的Graviton代际，可能因区域硬件情况运行在不同代际上——代码只需保持arm64（AArch64）兼容。包含原生二进制的依赖、层、扩展和容器镜像需要重新为arm64构建。

| 项目（us-east-1，2026-12） | x86_64 | arm64（Graviton） | 说明 |
|---|---|---|---|
| 请求 | $0.20 / 100万 | $0.20 / 100万 | 异步事件超过256KB的部分，每64KB加1次请求 |
| Duration（第一档） | $0.0000166667 / GB-秒 | $0.0000133334 / GB-秒 | arm64低20% |
| Provisioned Concurrency | $0.0000041667 / GB-秒 | $0.0000033334 / GB-秒 | 按配置时长计费 |
| 启用Provisioned Concurrency时的Duration | $0.0000097222 / GB-秒 | $0.0000077778 / GB-秒 | 请求费另计 |
| 临时存储 | 512MB免费，超出部分 $0.0000000309 / GB-秒 | 相同 | 512MB至10,240MB |
| 免费额度 | 每月100万请求 + 400,000 GB-秒 | 相同 | 请求与GB-秒按架构合并计算 |

单价低，调用量上去后也会变多。以1,000万次调用、平均200ms、1GB计算，x86约$28.47，arm64约$23.13。迁移到arm64通常只需改一行配置，但使用容器镜像或JNI的Java函数需要重新构建依赖。

### 1.3 降低冷启动的三条路线

官方给出的冷启动手段有三种。

```mermaid
flowchart TB
  A["Lambda冷启动方案"] --> B{"流量可预测且<br/>长期高并发?"}
  B -->|"是"| C["Lambda Managed Instances<br/>EC2价格 + 15%管理费"]
  B -->|"否"| D{"p99延迟要求<br/>很严格?"}
  D -->|"是"| E["Provisioned Concurrency<br/>按GB-秒计费 · 即时响应"]
  D -->|"否"| F{"Java 11+ · Python 3.12+<br/>.NET 8+?"}
  F -->|"是"| G["SnapStart<br/>Java托管运行时免费"]
  F -->|"否"| H["默认Lambda<br/>Init优化 · arm64"]
```

- **Provisioned Concurrency**：预先初始化执行环境并常驻待命。延迟最低，但会产生GB-秒费用。
- **SnapStart**：发布函数版本时对已初始化执行环境的内存与磁盘状态拍快照，调用时从快照恢复。Java托管运行时没有额外费用。
- **Managed Instances**：在VPC内的EC2实例上预先准备执行环境并同时处理多次调用。没有冷启动，适合可预测的常驻负载，享受EC2计费模式。

在这些之前还有基础优化：Spring Boot延迟初始化、只加载用到的SDK服务客户端、去掉初始化代码里不必要的远程调用。下面各章看每种手段的真实条件与陷阱。

## 2. Java 25与SnapStart vs Provisioned Concurrency——AOT cache、Uniqueness、计费

### 2.1 Java 25托管运行时——AOT cache与tiered compilation的变化

Java 25运行时（`java25`）于2025年11月14日正式发布。既可以作为托管运行时，也可以作为容器基础镜像发布，底层是Amazon Corretto（OpenJDK）。这个版本的核心是针对冷启动的三项JVM默认值变化。

1. **CDS → AOT cache（Project Leyden）**：到Java 21为止使用`-Xshare:on -XX:SharedArchiveFile=/var/lang/lib/server/runtime.jsa`的CDS归档。Java 25默认内置面向运行时接口客户端（RIC）的AOT cache `-XX:AOTCache=/var/lang/app.aot`，AWS基准测试显示它比CDS的冷启动更快。AOT cache与CDS不能同时使用，启用CDS会关闭AOT cache。
2. **托管运行时不建议使用自定义AOT cache**：AOT cache绑定到具体的JVM构建。Lambda通过定期补丁升级运行时后，自己生成的cache可能失效或行为异常，因此AWS强烈建议不要在托管运行时中使用自定义AOT cache。容器镜像不可变，因此在那里可以自行制作AOT cache——在`JAVA_TOOL_OPTIONS`中传入`-XX:AOTCache=/path/to/app.aot`（若用CDS则`-Xshare:on -XX:SharedArchiveFile=...`）。
3. **解除tiered compilation的C1停止**：Java 17和21默认让JIT停在C1。Java 25的默认相同，但使用**SnapStart、Provisioned Concurrency、Managed Instances**的函数会解除C1停止，改用JVM默认的tiered compilation。这三种情况下JIT编译发生在调用路径之外（快照前的初始化或预置阶段），所以没有冷启动惩罚。因此这三种情况下，在初始化阶段预先执行热代码路径的**预热（priming）**很有用。

Java 25托管运行时的默认JVM选项有完整文档。`JAVA_TOOL_OPTIONS`是在默认值上追加选项，而仅Java 25支持的`AWS_LAMBDA_JAVA_TOOL_OPTIONS`则是**完全替换**Lambda的默认值。

| Java 25默认选项 | 何时添加 | 要在`JAVA_TOOL_OPTIONS`中跳过时写 |
|---|---|---|
| `-XX:MaxHeapSize=计算值` | 所有函数（按内存计算） | 托管运行时无法跳过；只有Managed Instances允许`-Xmx` |
| `-XX:+UseSerialGC` | `JAVA_TOOL_OPTIONS`未选择其他GC时 | `-XX:+UseParallelGC`、`-XX:+UseG1GC`等 |
| `-XX:AOTCache=/var/lang/app.aot` | **未使用**SnapStart、Provisioned Concurrency、Managed Instances时 | `-XX:AOTCache=`、`-XX:AOTCacheOutput`、`-XX:SharedArchiveFile=`等 |
| `-XX:+TieredCompilation -XX:TieredStopAtLevel=1` | **未使用**上述三种时 | `-XX:+TieredCompilation`或`-XX:-TieredCompilation` |

有一个容易忽略的陷阱：设置`AWS_LAMBDA_JAVA_TOOL_OPTIONS`后，Lambda默认添加的RIC AOT cache（`-XX:AOTCache=/var/lang/app.aot`）和tiered compilation选项也会被去掉，想保留的默认值必须在变量里自己重新写上。另外，只写`-XX:TieredStopAtLevel`无效，必须同时写`-XX:+TieredCompilation`。Java 25也不再挂载Log4j的Log4Shell补丁代理。

### 2.2 SnapStart——发布时初始化，调用时恢复

SnapStart在**发布函数版本时**执行Init阶段，对已初始化执行环境的内存和磁盘状态生成Firecracker MicroVM快照，加密后缓存。调用到来时，Lambda不再从头初始化，而是从快照恢复（Restore）执行环境。

```mermaid
flowchart TB
  A["发布函数版本<br/>java25 + SnapStart"] --> B["Init最长15分钟<br/>初始化代码<br/>+ beforeCheckpoint"]
  B --> C["MicroVM快照<br/>内存与磁盘加密"]
  C --> D["首次调用或扩容时<br/>Restore阶段"]
  D --> E["加载运行时 + afterRestore<br/>10秒限制 · 超时报错"]
  E --> F["Invoke处理程序<br/>与热启动相同路径"]
```

- SnapStart只能用于**已发布的版本和指向该版本的别名**，不能用于未发布的`$LATEST`。
- Restore阶段必须在**10秒**内完成运行时加载与`afterRestore`钩子，否则抛出`SnapStartTimeoutException`。该阶段同样计费，日志中输出`RESTORE_REPORT`。
- Init时限（15分钟，即max(130秒, 函数超时上限900秒)）也包含`beforeCheckpoint`钩子的执行时间。
- 快照会保留多份副本，Lambda自动应用运行时安全补丁。为应用补丁而重新执行初始化代码时，那段时间照常计费。
- 启用SnapStart发布的版本会继承发布时的运行时更新模式，已发布版本无法修改。要修改需改动`$LATEST`、修改代码或配置后发布新版本。

### 2.3 SnapStart不支持的功能与计费

| 分类 | 内容 |
|---|---|
| 支持运行时 | Java 11+、Python 3.12+、.NET 8+及对应的Lambda基础镜像（ZIP与容器镜像均支持） |
| 不支持运行时 | Node.js、Ruby、仅操作系统运行时。使用.NET Annotations需`Amazon.Lambda.Annotations` 1.6.0以上 |
| 不能同时使用 | **Provisioned Concurrency、Amazon EFS、Amazon S3 Files、超过512MB的临时存储** |
| 区域 | 大部分商业区域；不支持亚太（新西兰）与亚太（台北） |
| 计费（Java托管运行时） | **无额外费用**。请求、Duration、内存计费照常 |
| 计费（Python、.NET等） | 版本存活期间按GB-秒计缓存（最低**3小时**，之后按ms）+ 每次恢复按GB计费 |

us-east-1的Python/.NET SnapStart价格为缓存$0.0000015046/GB-秒、恢复$0.0001397998/GB。按AWS示例（1GB函数、一个版本存活一个月、1%的调用发生恢复），缓存$4.03、恢复$10.40。不删除不用的版本，缓存费会一直产生，因此用`ListVersionsByFunction`查看版本并清理。Java托管运行时完全不收这项缓存与恢复费用。

SnapStart缩短的是创建执行环境的时间，而不是消除低频函数初始化的成本。文档也指出SnapStart最适合有一定调用规模的函数。调用很少时，一次冷启动占比很大，反而Provisioned Concurrency或基础优化更合适。

### 2.4 Uniqueness——快照复制的那些东西

SnapStart最危险的不是性能，而是正确性。一个快照会恢复出许多执行环境，**在Init阶段生成的唯一值会在所有执行环境中变得相同**。唯一ID、随机种子、缓存的密钥或令牌、初始化时建立的网络连接都是典型。

| 留在Init里会出问题的东西 | 应对 |
|---|---|
| UUID、实例标识 | 在处理程序内生成，或在`afterRestore`重新生成 |
| 伪随机种子 | 使用CSPRNG。Java只有`new SecureRandom()`（NativePRNG）有保证；`SecureRandom.getInstance("DRBG")`和`SHA1PRNG`不能保证恢复后的唯一性。Python用`random.SystemRandom`，.NET用`RandomNumberGenerator` |
| 缓存的密钥、会过期的临时凭证、时间戳 | 在处理程序中使用前刷新 |
| Init中打开的数据库或TCP连接 | 恢复后的状态没有保证。在钩子中关闭并重开，或延迟连接。AWS SDK连接大多会自动恢复 |

恢复时内核RNG会从`/dev/random`和`/dev/urandom`重新注入熵。问题不在内核，而在于已经加载到内存中的RNG对象状态与缓冲区。Java使用CRaC（Coordinated Restore at Checkpoint）钩子：实现`org.crac.Resource`的`beforeCheckpoint()`（按注册逆序执行）和`afterRestore()`（按注册顺序执行），并通过`Core.getGlobalContext().register(this)`注册。`Context`只持有**弱引用（WeakReference）**，对象被GC后钩子会悄无声息地不执行——必须保持强引用。Java还有开源SnapStart扫描工具，静态查找假设唯一性的代码。

```java
public class OrderHandler implements RequestHandler<SQSEvent, SQSBatchResponse>, Resource {
  private static HikariDataSource dataSource;          // 保持static引用，钩子才会执行

  public OrderHandler() {
    dataSource = createPool();                         // Init阶段
    Core.getGlobalContext().register(this);            // 注册到CRaC全局Context
  }

  @Override
  public void beforeCheckpoint(org.crac.Context<? extends Resource> context) {
    dataSource.close();                                // 不把已打开的连接留在快照里
    dataSource = null;
  }

  @Override
  public void afterRestore(org.crac.Context<? extends Resource> context) {
    dataSource = createPool();                         // 必须在Restore的10秒限制内完成
  }

  @Override
  public SQSBatchResponse handleRequest(SQSEvent event, Context ctx) {
    try (Connection c = dataSource.getConnection()) {
      return process(event, c);
    }
  }
}
```

一个运维提示：相比在afterRestore里重开连接，延迟到第一次处理程序调用再连接有时更好。afterRestore占用恢复的10秒预算且会计费，因此可以只创建连接池，让第一次查询再真正建立连接。无论哪种，规则都是“不要相信快照之前打开的套接字”。

### 2.5 Provisioned Concurrency与选择标准

Provisioned Concurrency预先初始化执行环境，让请求在两位数毫秒内响应。数值只能设置在**版本或别名**上，不能用于`$LATEST`，并可用Application Auto Scaling按时段自动调整。

- **上限**：账户未预留并发（unreserved）− 100。若账户上限1,000且没有预留任何并发，单个函数最多可设900。留下的100单位是未预留并发函数的分额。
- **与Reserved concurrency的关系**：同一函数可以同时设置两者，但必须满足**Provisioned Concurrency ≤ Reserved concurrency**。按版本计算，上限是函数预留并发减去其他版本的预置并发。
- **计费**：按配置的GB-秒 × 启用时长，起止时刻**按5分钟向上取整**，不适用免费额度。启用期间在其上执行的Duration按更低单价（$0.0000097222 x86、$0.0000077778 arm）计费；超出预置并发的流量按按需价格计费。
- **判断溢出**：执行环境的`AWS_LAMBDA_INITIALIZATION_TYPE`环境变量值为`provisioned-concurrency`还是`on-demand`。环境存活期间该值不变。
- **容量规划**：官方建议在预期并发上加**10%缓冲**，例如峰值为200并发则设220。以CloudWatch `ConcurrentExecutions`最大值为基准；若`ProvisionedConcurrencySpilloverInvocations`不为0，说明预置不足。
- **陷阱**：即使函数配置了预置并发，如果事件源指向其他版本或别名，就用不到这些环境。仍看到冷启动时，先检查别名与触发器是否一致。

| 标准 | SnapStart | Provisioned Concurrency |
|---|---|---|
| 减少什么 | 从Init变为恢复，缩短启动延迟 | 把初始化完全移出调用路径 |
| 延迟 | 数百ms以下（恢复上限10秒） | 两位数毫秒 |
| 计费 | Java托管运行时免费，Python/.NET为缓存最低3小时 + 恢复 | GB-秒 × 时长，5分钟取整，无免费额度 |
| 支持 | Java 11+、Python 3.12+、.NET 8+ | 所有运行时 |
| 限制 | 不能用EFS、S3 Files、Provisioned Concurrency、超过512MB的`/tmp`；仅已发布版本 | 不能用`$LATEST`；不超过预留并发；账户上限 −100 |
| 适合负载 | 初始化重的服务、频繁扩容的函数 | p99延迟严格的交互式API、时段集中的流量 |

比较两者，把服务迁到Java 25的团队首先应看“SnapStart + 别名”：没有额外费用，恢复时间降到数百毫秒以下。如果交互式API合同要求两位数毫秒，再加Provisioned Concurrency并按流量模式排程。若处理量大且可预测为常驻负载，第3章的Managed Instances成为候选。

## 3. AWS Lambda Managed Instances——多并发、EC2计费 + 管理费

### 3.1 工作方式——capacity provider与多并发

**AWS Lambda Managed Instances**于2025年11月30日（当地时间，re:Invent 2025）登上AWS What's New。AWS在客户账户的VPC内**直接部署并管理EC2实例**，在其上运行Lambda事件函数。可以按需选择最新一代CPU、GPU、网络优化等实例类型，实例生命周期、OS与运行时补丁、路由、负载均衡与自动扩缩容都由Lambda负责。

- **capacity provider**是运行基础：包含VPC、子网、安全组、可选的实例要求和扩缩容配置。把函数挂到capacity provider上并**发布版本**，该版本即变为`ACTIVE`。
- 发布时为实现AZ冗余，默认启动**3个实例**并先准备3个执行环境。挂到已有其他函数的capacity provider上时可复用空闲容量。
- 隔离不是Firecracker MicroVM，而是**EC2 Nitro实例上的容器**。安全边界是capacity provider，实例由Lambda管理，默认不出现在EC2控制台与API列表中，也不能直接终止（通过`aws:lambda:capacity-provider`标签和`DescribeInstances`的`Operator`字段识别）。销毁需删除capacity provider。
- **多并发（multiconcurrency）**：一个执行环境同时处理多次调用，与默认Lambda“一个执行环境同时只处理一次调用”差别最大。适合I/O密集的Web服务和批处理，但代码必须线程安全：避免共享可变对象，调用级数据放线程局部或方法局部变量，`/tmp`文件名按请求区分。
- **生命周期**：执行环境在调用之间不冻结，持续活跃。多个运行时worker分担调用，单次调用超时也不会终止整个环境。但超时的代码可能继续在后台运行，需要用`Context`的剩余时间自行停止。
- **扩缩容**：不在调用路径创建环境，而是根据CPU利用率和并发饱和度异步扩展。没有冷启动；没有流量时也不会缩到零（保持配置的最小执行环境）。文档称默认在**5分钟内**跟随流量翻倍。发布博客说明默认可吸收最高50%的突发而不扩容，达到最大容量时会以429限流保护。CloudWatch还提供`CPUThrottles`、`MemoryThrottles`、`DiskThrottles`、`ConcurrencyThrottles`细分指标，指出瓶颈资源。
- **限制**：目前只支持Lambda**事件函数**。异步调用与事件源映射调用（Amazon MQ和DocumentDB除外）的函数超时可延长到**5,400秒（90分钟）**。文件描述符上限为4,096，高于默认Lambda的1,024。发布区域为美国东部（弗吉尼亚北部、俄亥俄）、美国西部（俄勒冈）、亚太（东京）、欧洲（爱尔兰）。

### 3.2 计费——请求 + EC2 + 管理费

Managed Instances由三部分组成。

1. **请求费**：每100万请求**$0.20**，与默认Lambda相同。
2. **EC2实例费**：capacity provider启动的实例按标准EC2价格计费，可使用Compute Savings Plans、EC2 Instance Savings Plans、Reserved Instances折扣。
3. **管理费**：按EC2按需价格，**CPU实例加收15%**，**GPU G系列加收9.75%**。注意折扣只作用于EC2计算部分，不作用于管理费。

与默认Lambda不同，**没有按请求的Duration费用**。不过EC2折扣只降低计算费用，管理费仍按按需价格计算，因此Savings Plan折扣再大，管理费也不会同比例下降。使用预置事件轮询器（EPU）的Kafka、SQS事件源另行收取EPU费用。

用AWS的示例感受规模：每月1亿请求、平均200ms的API服务，使用`m7g.xlarge`（4 vCPU、16GB、Graviton3）并采用3年Compute Savings Plan（72%折扣）。

| 项目 | 计算 | 月费用 |
|---|---|---|
| 请求 | 100M ÷ 1M × $0.20 | $20.00 |
| EC2实例 | 约2,000小时 × $0.0457（折后） | $91.40 |
| 管理费 | 2,000小时 × ($0.1632 × 15% = $0.02448) | $48.96 |
| 合计 | | **$160.36** |

与默认Lambda直接比较并不容易。相同负载下默认Lambda按需单价（按1GB，200ms × 1亿次 = 20,000,000 GB-秒 × $0.0000166667 ≈ $333）看起来贵很多，但Managed Instances的实例小时取决于多并发对实例的利用率。请使用AWS价格计算器的“Lambda Managed Instances vs Lambda vs EC2”对比，并先确认是否存在稳定的常驻负载。

### 3.3 默认Lambda vs Managed Instances vs ECS/EKS

| 标准 | Lambda（默认） | Lambda Managed Instances | ECS/EKS（Fargate或EC2） |
|---|---|---|---|
| 隔离单位 | Firecracker MicroVM，多租户共享机群 | 客户账户内EC2 Nitro上的容器 | 容器（任务、Pod） |
| 并发模型 | 一个执行环境处理一次调用 | 一个执行环境同时处理多次调用 | 容器内线程与进程 |
| 冷启动 | 有（Init + Invoke） | 无（预置执行环境） | 任务或Pod启动时间 |
| 缩到零 | 可以 | 不可以（保留最小执行环境） | 按配置 |
| 计费 | 请求 + GB-秒 | 请求 + EC2 + 管理费 | vCPU/内存秒或EC2 |
| 硬件选择 | x86_64/arm64、内存 | 最新EC2实例类型与GPU | EC2类型、GPU、Fargate |
| 运维负担 | 最小 | 不管实例，只管capacity provider | 自管编排、部署与补丁 |
| 适合负载 | 间歇、突发、可缩到零的负载 | 可预测的高常驻流量、需要EC2折扣或特殊硬件 | 长时进程、边车容器、细粒度网络 |

选择标准可归结为三行：流量起伏且需要缩到零，用默认Lambda；常驻高流量且希望获得EC2承诺折扣或特殊硬件、网络，用Managed Instances；需要容器编排、边车、长连接等函数模型之外的能力，用ECS/EKS。

## 4. 并发与SQS事件源映射——默认1,250、预置模式100,000、部分批处理失败

### 4.1 账户上限1,000与四类并发控制

Lambda并发的起点是**每账户每区域默认1,000**。新账户起点更低，会随用量自动提高。并发按`平均每秒请求数 × 平均请求时长（秒）`计算；并发为1时，同步调用每秒最多处理10次。单个函数每10秒最多新增1,000个执行环境。

容易混淆的控制有四种，关键是它们位于不同层次。

| 控制 | 决定什么 | 范围与默认 | 费用 | 陷阱 |
|---|---|---|---|---|
| Reserved concurrency | 函数可用的并发**上限和下限** | 最多账户未预留 − 100。设为0函数即停止 | 免费 | 挤占其他函数；小于SQS最大并发之和时会限流 |
| Provisioned Concurrency | 预初始化待命的执行环境数 | 未预留 − 100，且不超过预留并发 | GB-秒 | 不能用于`$LATEST`；触发器指向其他版本则无效 |
| SQS `MaximumConcurrency` | 该事件源最多调用的并发 | 2至1,000，按事件源 | 免费 | **不能与预置模式同时使用**；不得超过预留并发 |
| SQS预置模式轮询器 | 专用轮询器的最小与最大数 | 最小2至200，最大2至10,000 | 收费（EPU） | 与`MaximumConcurrency`互斥；轮询器数即并发 |

SQS事件源的`MaximumConcurrency`与函数的预留并发**相互独立**。因此文档警告：多个SQS事件源指向同一函数时，各源最大并发之和必须 ≤ 函数的预留并发，否则Lambda会限流消息。反过来，只设最大并发而不给足预留并发，就会与其他事件源或函数争抢账户额度。

### 4.2 SQS标准模式的扩缩容上限

SQS标准队列事件源映射的默认（标准）模式由Lambda根据消息量增减轮询器。

- 有消息时从**5个并发调用**开始，每分钟最多增加**300个**，最多到**1,250个**并发调用。
- 流量下降时回到5个，且未设置最大并发时可优化到**2个**，以减少SQS API费用。
- 即使账户上限提到10,000，单个此类事件源仍最多1,250。需要更多就用预置模式。
- FIFO队列在同一消息组内保序，函数报错后会先重试该组再接收后续消息。可达到的并发数取`消息组数量`与`MaximumConcurrency`的较小值。

批处理设置要与扩缩容上限一起看。标准队列批大小**最大10,000条记录**，批处理窗口**0至300秒**；批大小超过10时窗口至少1秒。FIFO队列默认批大小10，**10,000条和批处理窗口仅在预置模式可用**。单个批次总大小不能超过同步调用负载上限6MB，SQS元数据也计入其中。

可见性超时是最常配错的值。文档要求源队列的可见性超时**至少为函数超时的6倍**；批处理窗口大于0时为**6 × 函数超时 + `MaximumBatchingWindowInSeconds`**。Lambda只在创建或更新事件源映射时校验函数超时 ≤ 可见性超时，之后单独调大函数超时会导致同一消息在无警告的情况下被处理两次。建议把源队列重发策略的`maxReceiveCount`设为至少5。

### 4.3 预置模式——ProvisionedPollerConfig

预置模式为事件源映射分配**专用事件轮询器**，通过`UpdateEventSourceMapping`的`ProvisionedPollerConfig`设置最小与最大轮询器数。

```bash
aws lambda update-event-source-mapping \
  --uuid "a1b2c3d4-5678-90ab-cdef-EXAMPLE11111" \
  --provisioned-poller-config '{"MinimumPollers": 10, "MaximumPollers": 200}' \
  --function-response-types "ReportBatchItemFailures"
```

| 项目 | 值 | 说明 |
|---|---|---|
| `MinimumPollers` | 2至200，默认2 | 常驻的专用轮询器 |
| `MaximumPollers` | 2至10,000，默认200 | 必须 ≥ `MinimumPollers` |
| 单轮询器吞吐 | 最高1MB/秒、10个并发调用、每秒10次SQS轮询API | 长轮询，每个轮询器都产生SQS API费用 |
| 扩容 | 每分钟最多增加1,000个并发调用 | 文档称比标准模式快3倍 |
| 最大并发 | 最多100,000个并发调用 | 是标准模式上限1,250的80倍 |
| FIFO | 批大小10,000、窗口300秒 | 仅在预置模式允许 |
| `MaximumConcurrency` | **不能同时使用** | 并发通过最大轮询器数控制 |

轮询器数量可按以下公式估算。

```
单轮询器EPS = min(
  ceil(1024 / 平均事件大小KB),
  ceil(10 / 平均函数执行时长（秒）) × 批大小,
  min(100, 10 × 批大小)
)
所需最小轮询器 = 峰值每秒事件数 ÷ 单轮询器EPS
```

按文档示例，批大小10、平均3KB、100ms函数时，单个轮询器每秒处理约100条，为应对每秒1,000条需最少10个轮询器。同样队列若函数耗时1秒，单轮询器降到每秒10条，就需要最少100个。批大小保持在10以上对轮询器效率有利。FIFO队列要移除预置模式，需在同一请求中把`MaximumBatchingWindowInSeconds`设为0、`BatchSize`设为10或更小。

它有费用，不要因为“队列慢”就一概开启。若SQS积压的原因不是并发不足，而是下游（例如RDS）饱和，增加轮询器只会带来更多限流与费用。先看`ConcurrentExecutions`、`Throttles`和函数`Duration`，确认瓶颈是在账户额度、预留并发还是下游。

### 4.4 部分批处理失败响应ReportBatchItemFailures

默认行为是：批处理中只要有一条失败，**包括成功消息在内的全部消息**都会在可见性超时后重新出现。启用部分批处理响应后，只让失败的消息重新可见。在事件源映射上设置`FunctionResponseTypes: ["ReportBatchItemFailures"]`，函数把失败的消息ID作为`batchItemFailures`中的`itemIdentifier`返回。

```json
{
  "batchItemFailures": [
    { "itemIdentifier": "id2" },
    { "itemIdentifier": "id4" }
  ]
}
```

五条消息（id1至id5）中id1、id3、id5处理成功时，只返回上面示例里的id2和id4，Lambda会在可见性超时后让这两条重新可见。容易忽略的规则：

- 函数**返回**`batchItemFailures`时，Lambda不应用退避。即使失败不少，处理速率也不会下降，因此要明确选择返回失败还是抛出异常。抛出异常或超时会被当作**整批失败**，触发退避并降低并发。
- **FIFO队列**中应在第一次失败后停止处理，并把失败消息与所有未处理消息都放进`batchItemFailures`以保持顺序。
- 未启用部分响应，或响应中没有失败项时，Lambda认为整批成功并删除消息。处理程序吞掉异常返回空列表，消息就会静默消失。
- 为减少整批失败，对每条记录做`try/catch`，不要把整批放进同一个事务。Powertools for AWS Lambda的Batch Processor可代劳这部分逻辑。

```java
// 依赖: com.amazonaws:aws-lambda-java-events, com.amazonaws:aws-lambda-java-core
public class OrderBatchHandler implements RequestHandler<SQSEvent, SQSBatchResponse> {

  @Override
  public SQSBatchResponse handleRequest(SQSEvent event, Context context) {
    List<SQSBatchResponse.BatchItemFailure> failures = new ArrayList<>();
    List<SQSEvent.SQSMessage> records = event.getRecords();
    for (int i = 0; i < records.size(); i++) {
      SQSEvent.SQSMessage message = records.get(i);
      try {
        process(message, context);            // 幂等处理
      } catch (Exception e) {
        failures.add(new SQSBatchResponse.BatchItemFailure(message.getMessageId()));
        // 如果是FIFO，把剩余消息也全部加入failures后break
      }
    }
    return new SQSBatchResponse(failures);
  }
}
```

```mermaid
flowchart TB
  A["收到SQS批次<br/>Standard最多10,000条"] --> B["调用Lambda"]
  B --> C{"批次处理结果"}
  C -->|"全部成功 · 失败列表为空"| D["删除批次消息"]
  C -->|"ReportBatchItemFailures<br/>只返回失败itemIdentifier"| E["仅失败消息在可见性超时后重现<br/>无退避"]
  C -->|"异常 · 超时"| F["整批失败 + 退避<br/>并发降低"]
  E --> G{"超过maxReceiveCount?"}
  F --> G
  G -->|"是"| H["DLQ · OnFailure目标"]
  G -->|"否"| A
```

### 4.5 异步调用——默认重试2次与OnFailure目标

S3、SNS、EventBridge、Step Functions等服务调用Lambda，或SDK以`InvocationType=Event`调用时，属于**异步调用**。Lambda把事件放入内部队列并返回`202`。处理失败时的默认策略：

- **函数错误**（代码异常、超时）：默认**重试2次**，前两次间隔**1分钟**，第二与第三次间隔**2分钟**。可用`MaximumRetryAttempts` 0至2减少。
- **限流（429）与系统错误（5xx）**：事件退回队列，最多**6小时**以指数退避（从1秒到最大5分钟）重试。
- 事件保留上限为`MaximumEventAgeInSeconds` 60至21,600秒（6小时）。
- 用尽重试或超过年龄的事件会被丢弃。要保留，需配置**OnFailure目标**或DLQ。目标可以是Lambda函数、标准SQS队列、标准SNS主题、EventBridge事件总线，以及仅限OnFailure的S3存储桶（SQS FIFO和SNS FIFO不能作目标）。存放失败事件的S3存储桶生命周期与加密见[AWS S3存储类与Lifecycle设计](/zh/posts/aws-s3-storage-classes-lifecycle-security-optimization/)。

```mermaid
flowchart TB
  A["异步调用 Event"] --> B["Lambda内部事件队列"]
  B --> C["第1次Invoke"]
  C -->|"成功"| D["OnSuccess目标"]
  C -->|"函数错误"| E["重试1 · 1分钟后"]
  E --> F["重试2 · 2分钟后"]
  F -->|"失败"| G["OnFailure目标 · DLQ"]
  C -.->|"限流429 · 系统错误500"| H["最多6小时指数退避<br/>1秒至5分钟"]
  H --> C
```

```bash
# 保留2次重试，并把失败事件发送到SQS DLQ
aws lambda update-function-event-invoke-config \
  --function-name orders-async \
  --maximum-retry-attempts 2 \
  --maximum-event-age-in-seconds 3600 \
  --destination-config '{"OnFailure":{"Destination":"arn:aws:sqs:ap-northeast-2:123456789012:orders-dlq"}}'
```

异步调用的内部队列是最终一致的，成功调用也可能收到同一事件两次；队列很长时事件还会超龄被丢弃。因此异步函数和SQS映射函数都以**幂等性**为前提：`FunctionResponseTypes`把失败范围缩得再小，下游写入若重复，部分批处理响应也失去意义。幂等键设计见[API幂等键实战设计](/zh/posts/idempotency-key-design/)，基于条件写入的实现见[DynamoDB单表设计](/zh/posts/dynamodb-single-table-design-gsi-transactions-production/)，异步事件并发与年龄用`AsyncEventAge`、`AsyncEventsDropped`、`DestinationDeliveryFailures`观察。

## 5. VPC与RDS Proxy连接池设计——Hyperplane ENI、Pinning、超时包络

### 5.1 Hyperplane ENI与VPC连接的延迟点

Lambda函数要访问VPC内的RDS，需要配置VPC。此时Lambda并不直接创建ENI，而是使用**Hyperplane ENI**这种托管网络接口。使用相同子网与安全组组合的函数共享同一个ENI，每个ENI最多承载**65,000个连接（端口）**；超过上限时Lambda按流量与并发自动增加ENI。

在运维里真正卡人的不是“冷启动”，而是ENI的生命周期。

- 为新函数创建ENI期间，函数处于`Pending`状态无法调用，文档称可能需要数分钟；变为`Active`后才能调用。
- 14天没有调用的函数，Lambda会回收其Hyperplane ENI并把函数置为`Inactive`。下一次调用失败，重建ENI期间又回到`Pending`。移除VPC配置时，删除ENI最多需要20分钟。
- 执行角色需要`ec2:CreateNetworkInterface`、`DescribeNetworkInterfaces`、`DescribeSubnets`、`DeleteNetworkInterface`、`AssignPrivateIpAddresses`、`UnassignPrivateIpAddresses`（托管策略`AWSLambdaVPCAccessExecutionRole`）。这些权限同时也会授予函数代码本身；为保持最小权限，应附加以`lambda:SourceFunctionArn`为条件拒绝函数代码调用EC2的策略。最小权限策略评估见[AWS IAM最小权限设计](/zh/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)。
- 挂到VPC的函数默认不能访问互联网。私有子网需经NAT Gateway；S3和DynamoDB可用Gateway Endpoint，其他AWS API用Interface Endpoint（PrivateLink）。NAT按GB计费与免费S3 Gateway Endpoint的差别整理在[AWS VPC网络设计](/zh/posts/aws-vpc-nat-gateway-privatelink-networking-design/)。
- 在VPC内Lambda并发涨到1,000时，ENI端口与子网IP也要同时消耗。把RDS Proxy放在前面的一半理由就是这笔并发连接数。

### 5.2 RDS Proxy核心参数

Lambda一个执行环境同时只处理一次调用。并发500就是最多500个执行环境，每个都开一条数据库连接，很快超过数据库的`max_connections`。**Amazon RDS Proxy**站在中间，接收客户端连接并多路复用（multiplexing）到少量后端数据库连接。它从Secrets Manager读取凭证，支持TLS与IAM身份验证，并在故障切换时保持应用连接。Lambda要连接代理，必须与代理位于同一VPC。

| 参数 | 默认值 | 范围 | 实战说明 |
|---|---|---|---|
| `IdleClientTimeout` | 1,800秒（30分钟） | **1分钟至8小时**（1至28,800秒） | 仅在客户端连接真正空闲时关闭 |
| `MaxConnectionsPercent` | 100 | 1（MaxIdleConnectionsPercent与1的较小值）至100 | 占数据库`max_connections`的上限。在峰值用量之上留30%余量 |
| `MaxIdleConnectionsPercent` | `MaxConnectionsPercent`的50%（SQL Server为5%） | 0至`MaxConnectionsPercent` | 后端连接5分钟无活动即视为空闲 |
| `ConnectionBorrowTimeout` | 120秒（2分钟） | 0至5分钟 | 连接池满或故障切换时的等待。**不建议为0** |
| 客户端连接最大寿命 | **24小时** | 不可更改 | 应用连接池的max lifetime要紧于24小时 |
| 初始化查询 | 无 | 一条或多条SQL | 每个新后端连接执行一次；把会话设置移到这里可减少pinning |

- **24小时最大寿命**是不可更改的固定上限。代理可能在30分钟空闲超时之前就因24小时断开连接，因此应用连接池的最大寿命要短于24小时。代理也会在24小时后关闭不再使用的后端连接。
- **`MaxConnectionsPercent`留30%余量**并非只是一句建议，而是运维中经常碰到的要求。代理在内部节点间分配连接配额、内部容量变化时，没有余量就会让`DatabaseConnectionsBorrowLatency`飙升、查询延迟上升。多个代理指向同一数据库时，合计不能超过100%。
- **`ConnectionBorrowTimeout`为0**时，只要连接池里没有现成空闲连接就立即报错，即使低于最大容量、本可新开也一样。它堵死了连接池变大的机会，所以使用非零值。
- **预热连接池**：连接池不会预先长到最大。希望应对突增时，提高`MaxIdleConnectionsPercent`保留空闲连接。
- RDS Proxy会定期ping后端连接，因此数据库侧的空闲计时器与代理视角不同。数据库的`idle_in_transaction_session_timeout`等设置与代理的空闲处理分开考虑。

### 5.3 Pinning——阻碍连接复用的东西

RDS Proxy的多路复用是事务结束后把后端连接还给其他客户端的机制。但遇到改变会话状态的语句时，代理会把该客户端连接**固定（pinning）**到某个后端连接上。被固定的会话直到结束都用同一条数据库连接，其他会话无法复用。如果几乎所有连接都被固定，代理就发挥不出连接池的价值。

| 引擎 | 导致pinning的操作 | 不会pinning的操作 |
|---|---|---|
| **所有引擎** | **文本超过16KB的任何语句** | 16KB及以下的语句 |
| PostgreSQL | `SET`（显式事务块内的`SET LOCAL`例外；`set_config(name, value, true)`仍会pinning）、`PREPARE`、`DEALLOCATE`、`EXECUTE`、`DISCARD`、临时表/序列/视图、声明游标、`LISTEN`、加载模块、用`nextval`/`setval`等函数操作序列、`pg_advisory_lock`/`pg_try_advisory_lock`、以`DISCARD ALL`作重置查询的连接池 | 事务级咨询锁（`pg_advisory_xact_lock`系列） |
| MySQL / MariaDB | 临时表、预处理语句（SQL文本或二进制协议）、用户与系统变量修改（`EXCLUDE_VARIABLE_SETS` pinning过滤器可豁免一部分，且仅MySQL有此过滤器）、`GET_LOCK`、`LOCK TABLES`、`ROW_COUNT`/`FOUND_ROWS`（有时）、可执行注释`/*! ... */` | `SET LOCAL`；存储过程调用（但代理看不到其中的会话变更） |
| SQL Server | MARS、分布式事务（DTC）、临时表、游标、预处理语句、部分`SET`语句 | 被跟踪的`SET`语句（如`SET ANSI_NULLS`） |

生产中最常遇到三类。

1. **pgJDBC的服务端预处理语句**：pgJDBC默认`prepareThreshold=5`，同一语句执行5次后会创建服务端预处理语句。PostgreSQL代理把`PREPARE`/`EXECUTE`视为pinning，因此在JDBC URL后加`prepareThreshold=0`（或改用`preferQueryMode=simple`）是常见做法。Spring和JPA共用同一连接池，这一个设置就能明显改变pinning比例。
2. **超过16KB的语句**：大段`INSERT ... VALUES`、巨大的`IN`列表、带JSON的超长语句超过16KB就会固定会话。批量插入要拆到16KB以下；即使设置`reWriteBatchedInserts=true`，也要确认代理看到的语句大小。
3. **`DISCARD ALL`重置查询**：像PgBouncer那样在归还连接时发送`DISCARD ALL`的连接池，在PostgreSQL上会在释放时触发pinning。HikariCP默认不发送`DISCARD ALL`。

如果确实需要长时间的会话状态，把`SET`语句放进目标组的**初始化查询**，每个新后端连接只执行一次。pinning频率用CloudWatch指标`DatabaseConnectionsCurrentlySessionPinned`观察。

### 5.4 liveness检查与超时包络

`IdleClientTimeout`有一个常见误解。官方文档明确指出，**连接必须真正空闲**计时器才有效，哪怕只是`SELECT 1;`这类简单健康检查或MySQL的`COM_PING`协议ping，都不算空闲。应用连接池自带的liveness检查会唤醒计时器，让代理一直抓着本应关闭的连接；被固定的空闲连接又会占住数据库连接，别人用不了。

- HikariCP的`keepaliveTime`会定期ping连接。在RDS Proxy前设为`0`（关闭），或交给远短于代理`IdleClientTimeout`的连接池`idleTimeout`。
- 应用池的`idleTimeout`要**短于**代理的`IdleClientTimeout`。应用先关闭，代理超时是兜底。
- 应用池的`maxLifetime`要短于24小时。HikariCP对接近寿命上限的连接有停用策略，所以不要贴着24小时设，常见是20至55分钟。
- `ConnectionBorrowTimeout`要长于应用等待连接的时间。HikariCP默认`connectionTimeout` 30秒 < 代理`ConnectionBorrowTimeout` 120秒就是这个关系：应用先超时快速暴露故障，代理则扛住故障切换等短暂停顿。

总体原则是让各层超时像**包络（envelope）**一样嵌套：上层（客户端）设置 ≤ 下层（代理）设置 ≤ 再下层（数据库）设置，并在边界留几秒余量。文档的表达是`client timeout < proxy timeout < database timeout`。分层超时与HikariCP、pgJDBC细节见[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)。

| 层 | 设置 | 示例值 | 关系 |
|---|---|---|---|
| 应用池获取 | Hikari `connectionTimeout` | 15秒 | < `ConnectionBorrowTimeout` |
| 代理借出 | `ConnectionBorrowTimeout` | 120秒 | 默认值 |
| 应用池空闲关闭 | Hikari `idleTimeout` | 5分钟 | < `IdleClientTimeout` |
| 代理空闲关闭 | `IdleClientTimeout` | 30分钟 | 默认值，1分钟至8小时 |
| 应用池最大寿命 | Hikari `maxLifetime` | 20至55分钟 | < 24小时 |
| 代理最大寿命 | 固定 | 24小时 | 不可更改 |
| Lambda函数超时 | 整个处理程序 | 大于查询预算 | 可见性超时 ≥ 6倍 |

### 5.5 Java 25与Spring配置示例

在Lambda里使用RDS Proxy的Java配置有三个要点。端点要用**代理端点**而非RDS实例。连接池规模要**小**（2至4），因为一个执行环境同时只处理一次调用——总连接数是执行环境数 × 池大小，而代理会多路复用，除非借出成为瓶颈，否则没必要加大连接池。还要加避免预处理语句pinning的JDBC选项（`prepareThreshold=0`）。

```java
@Configuration
class RdsProxyDataSourceConfig {

  @Bean
  DataSource dataSource() {
    HikariConfig config = new HikariConfig();
    // 使用RDS Proxy端点，而不是RDS实例端点
    config.setJdbcUrl("jdbc:postgresql://orders-proxy.proxy-abcd1234.ap-northeast-2.rds.amazonaws.com:5432/orders"
        + "?prepareThreshold=0");            // 不创建服务端预处理语句（避免pinning）
    config.setUsername("lambda_orders");      // 凭证配合Secrets Manager或IAM身份验证管理
    config.setMaximumPoolSize(2);            // 一个执行环境 = 同一时刻一次调用
    config.setConnectionTimeout(15_000);     // 短于ConnectionBorrowTimeout（120秒）
    config.setIdleTimeout(300_000);          // 短于IdleClientTimeout（30分钟）
    config.setMaxLifetime(1_200_000);        // 远短于代理强制的24小时
    config.setKeepaliveTime(0);              // 不让SELECT 1 liveness重置空闲计时器
    return new HikariDataSource(config);
  }
}
```

使用IAM身份验证时，每次连接都要生成15分钟过期的IAM认证令牌；令牌过期后，只要现有连接未被固定（pinned），重新认证仍可正常工作。如果觉得静态密码是负担，可以评估RDS Proxy的IAM身份验证配合`DefaultAuthScheme=IAM_AUTH`（代理到数据库也使用IAM认证）。

## 6. 成本、监控、故障排查与12项检查清单

### 6.1 价格对比

| 项目（us-east-1，2026-12） | 单价 | 说明 |
|---|---|---|
| 请求 | $0.20 / 100万 | x86与Arm相同。被限流的请求不计费 |
| Duration x86 | $0.0000166667 / GB-秒 | 每月前600亿GB-秒档 |
| Duration arm64 | $0.0000133334 / GB-秒 | 比x86低20% |
| Provisioned Concurrency | $0.0000041667 / GB-秒（x86）· $0.0000033334（Arm） | 按启用时长5分钟取整，无免费额度 |
| PC启用期间执行 | $0.0000097222 / GB-秒（x86）· $0.0000077778（Arm） | 请求费另计 |
| SnapStart缓存（Python/.NET） | $0.0000015046 / GB-秒 | 最低3小时。**Java托管运行时免费** |
| SnapStart恢复（Python/.NET） | $0.0001397998 / GB | 每次恢复 |
| Managed Instances | 请求 $0.20/100万 + EC2费用 + 管理费15%（GPU 9.75%） | 无按请求的Duration费用 |
| 临时存储 | 512MB免费，超出 $0.0000000309/GB-秒 | 512MB至10,240MB |
| SQS预置模式 | EPU（事件轮询器）费用另计 | 每个轮询器还产生SQS轮询API费用 |

让账单膨胀的陷阱有五个。第一，**Init时间也按Duration计费**——内存加大的Java函数冷启动每次几百毫秒到数秒都照单收费。第二，**Provisioned Concurrency对启用期间全部计费**，不做日程管理，夜里也在花钱。第三，Python/.NET的**SnapStart版本不删**，缓存费一直产生。第四，**把内存当CPU加**对I/O等待型函数反而是亏的。第五，VPC内经NAT的流量与CloudWatch Logs存储费在Lambda价目表之外增长。

### 6.2 要看的指标

| 领域 | 指标 | 怎么看 |
|---|---|---|
| 冷启动 | `INIT_REPORT`的Init Duration、`RESTORE_REPORT` | `Duration`不含冷启动时间，要与日志Init Duration和`Duration` p99一起看 |
| 并发 | `ConcurrentExecutions`、`Throttles`、`UnreservedConcurrentExecutions`、`ClaimedAccountConcurrency` | `Throttles`不为0时，检查预留并发、账户配额与下游哪一个是瓶颈 |
| 预置 | `ProvisionedConcurrentExecutions`、`ProvisionedConcurrencyUtilization`、`ProvisionedConcurrencySpilloverInvocations` | 利用率低是过多，有溢出是过少 |
| 异步 | `AsyncEventsReceived`、`AsyncEventAge`、`AsyncEventsDropped`、`DestinationDeliveryFailures` | 年龄堆积说明在重试或被限流 |
| SQS ESM | `ProvisionedPollers`、队列近似可见消息数、`Errors` | 预置模式轮询器顶到最大值说明到了扩容上限 |
| Managed Instances | `Throttles`与`CPUThrottles`、`MemoryThrottles`、`DiskThrottles`、`ConcurrencyThrottles` | 用细分指标判断限流源于哪种资源 |
| RDS Proxy | `DatabaseConnections`、`MaxDatabaseConnectionsAllowed`、`DatabaseConnectionsBorrowLatency`、`DatabaseConnectionsCurrentlySessionPinned`、`ClientConnections` | pinned数接近`DatabaseConnections`时，按5.3节排查 |

### 6.3 按症状排查

| 症状 | 常见原因 | 检查与处理 |
|---|---|---|
| 间歇性p99飙升 | 冷启动（Init、JVM、Spring） | 查`INIT_REPORT`的Init Duration；评估Java 25 + SnapStart，或PC、Managed Instances |
| 同步调用持续429 | 账户并发1,000用尽、预留并发不足 | 看`Throttles`、`ClaimedAccountConcurrency`；申请提额或重分配预留并发 |
| SQS积压但并发不涨 | 标准模式上限1,250、`MaximumConcurrency`上限 | 查最大并发与预留并发；必要时用预置模式 |
| 同一消息被反复处理 | 可见性超时 < 6×函数超时、未启用部分批次、异步重试 | 查可见性超时、`ReportBatchItemFailures`与幂等性 |
| 数据库连接耗尽 | 执行环境数 × 应用池大小 > `max_connections` | 前置RDS Proxy；检查`MaxConnectionsPercent`的30%余量 |
| 代理借出延迟上升 | pinning、`MaxIdleConnectionsPercent`过低、`ConnectionBorrowTimeout`为0 | 看`DatabaseConnectionsCurrentlySessionPinned`与`DatabaseConnectionsBorrowLatency` |
| 空闲连接不断开 | `SELECT 1`、keepalive、`COM_PING`重置了计时器 | 关闭连接池keepalive；应用`idleTimeout` < `IdleClientTimeout` |
| VPC函数首次调用失败 | ENI处于`Pending`，或14天空闲后`Inactive` | 查看函数状态，先调用唤醒再重试 |
| `SnapStartTimeoutException` | Restore超过10秒 | 精简`afterRestore`钩子，连接改延迟初始化 |
| SnapStart后唯一值重复 | Init中生成的UUID、随机种子、密钥、连接 | CSPRNG、`afterRestore`重新生成、运行扫描工具 |
| 只有管理费高于预期 | EC2折扣只作用于计算部分 | 管理费按按需价格的15%计算 |
| 异步事件丢失 | 重试或年龄耗尽且没有目标 | 配置OnFailure目标、DLQ，对`AsyncEventsDropped`告警 |

### 6.4 实战检查清单12项

1. 了解内存与vCPU的关系（1,769MB = 1 vCPU），并按CPU、I/O瓶颈定了内存。
2. 确认了arm64兼容性，能用的函数用arm64享受低20%的Duration单价。
3. 用`INIT_REPORT`的Init Duration测了冷启动p99，并按负载特征选了SnapStart、Provisioned Concurrency或Managed Instances。
4. Java 25托管运行时中不使用自定义AOT cache；使用`AWS_LAMBDA_JAVA_TOOL_OPTIONS`时自行重写要保留的默认选项。
5. 启用SnapStart时挂到了已发布版本与别名上，没有和`$LATEST`或Provisioned Concurrency混用。
6. 检查了SnapStart的Uniqueness（随机数、UUID、密钥、数据库连接），并以强引用注册了`beforeCheckpoint`、`afterRestore`。
7. 计算了Reserved concurrency、账户配额与SQS `MaximumConcurrency`的合计关系（合计 ≤ 预留并发）。
8. SQS可见性超时 ≥ 6 × 函数超时（+ 批处理窗口），`maxReceiveCount` ≥ 5。
9. 启用了`ReportBatchItemFailures`，只返回失败项；FIFO从第一次失败起连同剩余项一并返回。
10. 异步调用配置了OnFailure目标或DLQ与幂等处理，并按业务SLA定了重试次数与保留时间。
11. 在RDS Proxy前用`prepareThreshold=0`、小于16KB的语句、初始化查询减少pinning；应用池maxLifetime < 24小时且关闭keepalive。
12. 把超时按包络排好——Hikari connectionTimeout < ConnectionBorrowTimeout、Hikari idleTimeout < IdleClientTimeout、客户端 < 代理 < 数据库。

### 6.5 结语

Lambda的运维问题大多出在“函数代码之外”。弄清执行环境如何创建、冻结和消失，能涨到多少个并打开多少数据库连接，以及这些连接在代理里何时被固定，大多数陷阱就变成可预测的数字。Java 25的AOT cache与SnapStart、SQS预置模式、Managed Instances，都是把冷启动与并发上限换成钱的选择；RDS Proxy则把这股并发压到数据库承受得住的量。今天就可以先看三样东西——`INIT_REPORT`的Init Duration、`Throttles`与`ConcurrentExecutions`，以及`DatabaseConnectionsCurrentlySessionPinned`。
