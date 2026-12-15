---
layout: post
title: "JVM内存与GC实战调优：JDK25下的G1GC与分代ZGC、NMT与JFR分析"
summary: "堆使用率只有60%，Pod却因Exit 137反复被杀。算清堆外内存、区分4种OOM、JDK 25的Compact Object Headers、G1GC与分代ZGC调优，以及GC日志、NMT、JFR的排查顺序。"
image: /img/og/jvm-gc-memory-tuning-design-zh.png
image_alt: "JVM内存与GC实战调优：JDK25下的G1GC与分代ZGC、NMT与JFR分析"
category: 开发
lang: zh
ref: jvm-gc-memory-tuning-design
permalink: /zh/posts/jvm-gc-memory-tuning-design/
---

<dl class="facts">
  <div><dt>JDK 25</dt><dd>LTS</dd></div>
  <div><dt>对象头</dt><dd>64<small>位</small></dd></div>
  <div><dt>G1</dt><dd>200<small>ms</small></dd></div>
  <div><dt>ZGC</dt><dd>1<small>ms</small></dd></div>
</dl>

## “堆只用了60%，Pod却死了”

一个内存 limit 为 2GiB 的 Pod，每天会因 `Exit 137` 死两次。奇怪的是堆。`jcmd GC.heap_info` 显示的堆使用率从未超过 60%，GC 日志里也没有一行 `Pause Full`。堆是健康的，只有容器在死。

原因有三个。

1. **堆外内存** — 动态代理和 CGLIB 类让 `Metaspace` 长到 120MB，连接池和 Tomcat 的 300 个线程各自预留 1MiB 栈，图像处理用的 `ByteBuffer.allocateDirect` 缓存则一路涨到 `MaxDirectMemorySize`（未设置，等于最大堆）。
2. **算错的堆比例** — 用 `-XX:MaxRAMPercentage=50` 把 1GiB 单独给了堆，却指望剩下的 1GiB 同时承担堆外内存和页缓存。
3. **读错的退出码** — 把 `Exit 137` 当成“堆 OOM”。实际是内核 cgroup OOM killer 发出的 `SIGKILL`，JVM 连 `OutOfMemoryError` 和堆转储都来不及留下。

JVM 内存不是“给堆多少”的问题，而是**堆外到底在长什么**的问题。所以这篇文章把诊断放在调优前面。

1. **JDK 25 在内存与 GC 上改了什么**（第1节）
2. **JVM 内存全貌 — RSS 不等于堆**（第2节）
3. **G1GC 实战调优 — 默认值与不能碰的地方**（第3节）
4. **分代 ZGC — 何时切换，堆给多少**（第4节）
5. **区分 4 种 OOM 与 Exit 137**（第5节）
6. **三种诊断：统一 GC 日志、NMT、JDK 25 的 JFR**（第6节）
7. **生产检查清单**（第7节）

## 1. JDK 25 在内存与 GC 上改了什么

JDK 25 是 2025 年 9 月 16 日发布的 LTS。这个版本里，直接影响内存运维的改动有三组。

### 1.1 ZGC 只剩下一种模式（JEP 490）

JDK 24 删除了 ZGC 的**非分代（non-generational）模式**。现在只要 `-XX:+UseZGC`，启动的就是分代 ZGC。

| 启动选项 | 实际行为 |
|---|---|
| `-XX:+UseZGC` | 分代 ZGC |
| `-XX:+UseZGC -XX:+ZGenerational` | 分代 ZGC + obsolete 警告 |
| `-XX:+UseZGC -XX:-ZGenerational` | 分代 ZGC + obsolete 警告 |

`ZGenerational` 已是 obsolete 选项，只打印警告并被忽略；按预告，未来版本会**完全不识别它，JVM 直接拒绝启动**。如果旧脚本、Helm chart 或 Dockerfile 里还留着这个参数，现在就删掉。警告会淹没在日志里，到期那天启动会突然失败。

### 1.2 Compact Object Headers 成为产品功能（JEP 519）

JDK 24 里的实验功能 **Compact Object Headers**，在 JDK 25 变成正式产品选项。不需要 `-XX:+UnlockExperimentalVMOptions`，直接给 `-XX:+UseCompactObjectHeaders` 即可。默认仍然是关闭。

改了什么：64 位 JVM 的对象头本来是 **8 字节 mark word + 4 字节类指针 = 96 位（12 字节）**，现在压缩到 **64 位（8 字节）**。类指针挪进 mark word，mark word 同时容纳 22 位类指针和 31 位 identity hash，另外为 Project Valhalla 预留 4 位。

JEP 519 引用的测量值：

- SPECjbb2015 上**堆减少 22%，CPU 时间减少 8%**
- 另一种 SPECjbb2015 配置下 **GC 次数减少 15%**（G1 与 Parallel 都一样）
- 高度并行的 JSON 解析基准**执行时间减少 10%**

对象变小，堆就变小；堆变小，GC 跑得更少，缓存局部性也更好。但不是**每个对象都少 8 字节**。对象按 8 字节对齐，只有原本存在 4 字节填充的对象才实测少 8 字节，单个 `int` 字段的对象不变。常见形态确实受益：`HashMap.Node`（32→24 字节）、`Long`（24→16 字节）、`byte[12]`（32→24 字节）。

启用时请同时确认三件事。

```bash
# 1) 真的开启了吗
java -XX:+UseCompactObjectHeaders -XX:+PrintFlagsFinal -version | grep UseCompactObjectHeaders

# 2) CDS 归档是否匹配（JDK 镜像里自带 classes_coh.jsa）
java -XX:+UseCompactObjectHeaders -Xlog:cds -version | grep -i coh
```

3. **不要和 `-XX:-UseCompressedClassPointers` 一起用。** 这个功能以压缩类指针为前提。两者同时给出时，JVM **只打两行警告，就悄悄关掉该功能，以退出码 0 正常启动。**（`UseCompressedClassPointers` 本身在 JDK 25 也会带 deprecated 警告。）`-Xmx` 大到压缩 oops 关闭是可以的，但关掉类指针不是。

如果用 `jlink` 构建自定义运行时镜像，CDS 归档需要自己生成，因为 JDK 镜像里的 `classes_coh.jsa` 不在你的镜像里。

```bash
jlink --add-modules java.base,java.logging --output /opt/jre
/opt/jre/bin/java -XX:+UseCompactObjectHeaders -Xshare:dump   # 生成 classes_coh.jsa
```

之前讲过的 AOT 缓存（[Spring Boot Docker 镜像优化](/zh/posts/spring-boot-docker-image-optimization/)）也有同类陷阱。AOT 缓存训练时的参数组合（压缩 oops、压缩类指针、compact headers）与运行时不一致就会被拒绝。如果在镜像里跑过一次训练生成缓存，就要让那次训练和真实启动的参数**一字不差**。

下一轮也已经排上：**JEP 534（Compact Object Headers by Default）会在 JDK 27 把它设为默认。** 到那时反而是用 `-XX:-UseCompactObjectHeaders` 关掉。这就是每次升级 JDK 都要用 `-XX:+PrintFlagsFinal` 确认“我记住的默认值是否还成立”的原因。

### 1.3 JFR 在三个方向变好（JEP 518、509、520）

JDK 25 的 JFR 有三处能直接用上 GC 与内存诊断的变化。

- **JEP 518 — Cooperative Sampling。** 旧的执行采样器在非 safepoint 的位置异步读取栈。快，但启发式判断错了会让 JVM 崩溃。现在采样器只记录目标线程的 PC 和 SP 放入队列，等线程**到达下一个 safepoint** 时再还原栈，并对 safepoint bias 做补偿；运行原生代码时仍走旧路径。对于 ZGC 这类并发处理很多的堆，性能分析变得安全了。
- **JEP 509 — CPU-Time Profiling（实验，Linux）。** 使用内核的 CPU 定时器，按 **CPU 周期**采样。新增 `jdk.CPUTimeSample` 事件，原生代码消耗的 CPU 也会归到调用它的 Java 方法上。它标注了 `@Experimental`，但**与其他实验功能不同，不需要 `-XX:+UnlockExperimentalVMOptions`。** 默认 throttle 为 `500/s`，JDK 的 `profile.jfc` 里是 `10ms`。丢失采样时 `jdk.CPUTimeSamplesLost` 会给出数量。
- **JEP 520 — Method Timing & Tracing。** 用 `jdk.MethodTiming`、`jdk.MethodTrace` 两个事件，通过字节码插桩统计**指定方法的调用次数、平均耗时和栈**。不用改源码，也不用装 agent。过滤器写成 `java.util.HashMap::resize`，也支持 `::<clinit>`（所有类的静态初始化）、`com.example.OrderService`（整个类）、`@jakarta.ws.rs.GET`（注解）。

## 2. JVM 内存全貌 — RSS 不是堆

容器看到的是 `container_memory_working_set_bytes`（或 `memory.current`），它接近**进程 RSS**。JVM 实际使用的内存这样切分。

| 区域 | 里面是什么 | 默认值 / 控制 |
|---|---|---|
| Heap | 对象 | 物理内存的 1/4（`-XX:MaxRAMPercentage=25`）、`-Xmx` |
| Metaspace | 类元数据 | **无上限**（未设 `-XX:MaxMetaspaceSize` 时） |
| Compressed class space | 类指针指向的空间 | 预留 1GiB（`-XX:CompressedClassSpaceSize`） |
| Code cache | JIT 编译后的代码 | 240MiB（`-XX:ReservedCodeCacheSize`） |
| Direct memory | `ByteBuffer.allocateDirect`、NIO | **等于最大堆**（未设 `-XX:MaxDirectMemorySize` 时） |
| Thread stack | 每个线程的栈 | 1MiB（`-Xss`，Linux/x64），**AArch64 是 2MiB** |
| GC 结构 | remembered set、marking bitmap 等 | 与堆大小成正比 |
| JVM 内部 | malloc/arena、符号、attach listener | 用 `-XX:NativeMemoryTracking` 查看 |

```mermaid
flowchart LR
  A["容器 limit<br/>memory.max"] --> B["进程 RSS<br/>working set"]
  B --> C["Heap<br/>-Xmx"]
  B --> D["Metaspace<br/>默认无上限"]
  B --> E["Code cache<br/>240MiB"]
  B --> F["Direct<br/>默认等于 -Xmx"]
  B --> G["线程栈<br/>1MiB x N"]
  B --> H["GC 结构 +<br/>JVM 内部"]
  C --> I["8 字节对齐<br/>对象头 12→8"]
  D --> J["类加载器泄漏<br/>动态代理"]
  G --> K["AArch64 为 2MiB<br/>300 线程 = 600MiB"]
```

实战里要记住三件事。

第一，**堆外也住着几百 MB。** 一个 Spring Boot 服务，Metaspace 100~150MB、code cache 50~100MB、线程栈（200 线程 × 1MiB = 200MB）、direct buffer、GC 结构加起来，300~500MB 是常态。2GiB limit 配 `MaxRAMPercentage=50`，就是 1GiB 堆加 400MB 堆外，已经 1.4GiB；再叠加瞬时分配和页缓存，就到了 137。

第二，**Metaspace 默认没有上限。** 如果代码不断创建类加载器（每请求生成代理、热加载、脚本引擎），堆可能一直健康，只有 RSS 一路上扬。设了 `-XX:MaxMetaspaceSize`，问题会以 OOM 的形式暴露出来，定位容易得多。

第三，**ARM 上线程栈是两倍。** Graviton、Ampere 这类 AArch64 节点上，`-Xss` 默认是 2MiB。线程数相同，栈却要多一倍。改用虚拟线程，这一项会大幅下降（[Spring Boot 4 虚拟线程](/zh/posts/spring-boot-4-virtual-threads/)）。

## 3. G1GC 实战调优

G1 从 JDK 9 起就是默认收集器。服务器级机器（2 个以上处理器、物理内存 1792MB 以上）什么都不配就会用 G1。

### 3.1 先把默认值记住

下面是 JDK 25 文档里的 G1 调优默认值。调优就是在这些值的基础上决定“改什么、为什么改”。

| 选项 | 默认值 | 含义 |
|---|---|---|
| `-XX:MaxGCPauseMillis` | 200 | 目标最大停顿时间 |
| `-XX:+G1UseAdaptiveIHOP` | on | 依据观测自动调整 IHOP |
| `-XX:InitiatingHeapOccupancyPercent` | 45 | 观测不足时的标记启动阈值 |
| `-XX:G1HeapRegionSize` | ergonomic | 约 2048 个区域，最大 32MB，可指定 1~512MB（2 的幂） |
| `-XX:G1NewSizePercent` / `-XX:G1MaxNewSizePercent` | 5 / 60 | 年轻代大小范围（占当前堆） |
| `-XX:G1HeapWastePercent` | 5 | 结束回收前允许的未回收空间 |
| `-XX:G1MixedGCCountTarget` | 8 | Space-Reclamation 阶段分成几次 GC |
| `-XX:G1MixedGCLiveThresholdPercent` | 85 | 存活率更高的老年代区域不进入 Mixed |
| `-XX:GCTimeRatio` | 12 | GC 时间目标 1/(1+12) ≈ 8% |

`GCTimeRatio=12` 意为“GC 最多占 8% 的时间”，达不到目标 G1 就扩堆。OpenJDK 在修改 G1 堆伸缩策略的同时，把这个默认值提高到 24（JDK-8247843）。升到更新的 JDK 时请用 `-XX:+PrintFlagsFinal` 确认。会在你不知情时变化的默认值，又多了一个。

### 3.2 `MaxGCPauseMillis` 不是免费的

把 200ms 降到 50ms，p99 会好看，但 G1 是靠把年轻代调小、从而**更频繁地 GC** 来达成的。吞吐下降，CPU 使用率上升。实战顺序是：

1. 先看 **p99 延迟和 GC 日志里的实际 pause**。目标是 200ms 而实测 15~30ms，已经足够了。
2. pause 超标时，先查**堆是不是不够**（`Pause Full`、`Evacuation Failure`），再考虑降目标。
3. 如果 tail latency 真的是问题，与其削 G1 的 pause，不如考虑**换 ZGC**（第4节）。

### 3.3 固定年轻代就会关掉停顿控制

这是最常见的错误。JDK 25 文档写得很明确：

> `-XX:NewSize` 与 `-XX:MaxNewSize` **只要指定其中一个**，年轻代大小就会固定为该值，**这会禁用停顿时间控制。**

用 `-Xmn`（= `-XX:NewSize`）或 `-XX:NewRatio` 钉死年轻代，G1 就失去了达成 pause 目标的手段。很多人是因为“年轻代老是变大变小”才加的 `-Xmn`，但加上的那一刻，G1 就变成了固定大小的收集器。年轻代大小请只用 `G1NewSizePercent`/`G1MaxNewSizePercent` 的**范围**来管。

### 3.4 区域大小与 Humongous 对象

G1 把堆划分成等大的区域。默认按约 2048 个区域选尺寸，上限 32MB。这里有一条重要规则。

**大小达到区域一半的对象被归为 Humongous，直接分配到老年代，原则上不移动。**

堆 8GiB 时区域是 4MiB，也就是**2MiB 以上的数组全是 Humongous**。如果一个服务每秒产生几百个 3MB 的 `byte[]`，老年代里会不断堆积 Humongous 区域，而 G1 只检查它们的存活情况、不做搬迁。碎片变多，Full GC 的概率上升。

两个应对方向：

- **把对象变小** — 大响应走流式、分块，`ArrayList` 不要反复扩容，预先定好容量。
- **把区域变大** — `-XX:G1HeapRegionSize=16m` 把 Humongous 阈值抬到 8MiB，3MB 的数组就成为普通对象。代价是区域数量变少、并行收集的粒度变粗，区域内部浪费也会增加。

### 3.5 Mixed GC 不跑，老年代就会堆积

G1 在老年代占用超过 IHOP 时启动并发标记，随后用 Mixed GC 一并回收老年代区域。一直回收不掉的区域积起来，最后就是 Full GC。

- `G1MixedGCLiveThresholdPercent=85` — 存活率超过 85% 的老年代区域根本不进入候选。如果存在大量“几乎全活”的老年代（比如缓存），可以适当提高这个值扩大回收范围，但 pause 会变长。
- `G1HeapWastePercent=5` — 回收收益低于 5% 时，G1 会提前结束 Space-Reclamation。
- `G1MixedGCCountTarget=8` — 候选区域分摊到 8 次 GC。调大能让单次 pause 更短，但阶段更长。

关掉 Adaptive IHOP 并固定 `InitiatingHeapOccupancyPercent`，适用于**分配速率剧烈波动**的负载。观测跟不上、标记启动太晚时，老年代会在这段空档里填满，从而出现 `Evacuation Failure`。

### 3.6 日志里出现这一行，就是另一个问题了

```
[9.740s][info][gc] GC(26) Pause Young (Normal) (G1 Evacuation Pause)
  (Evacuation Failure: Allocation/Pinned) 2159M->402M(3000M) 6.108ms
```

`Evacuation Failure` 表示**没有地方搬存活对象**。原因有两种。

- `Allocation` — 目标空间不足。堆太小，或者分配速度超过回收速度。
- `Pinned` — 对象被 `GetPrimitiveArrayCritical` 这类 JNI 调用钉住而无法移动（JEP 423 的区域钉住）。用了压缩、图像、加密类 JNI 库就会遇到。

Evacuation Failure 反复出现，G1 最终会安排 Full GC（全堆压缩），可能耗时数秒，服务在这期间停住。应急手段是扩堆，并消除碎片来源（Humongous、Pinned）。

## 4. 分代 ZGC — 何时切换，堆给多少

### 4.1 它保证了什么

ZGC **不会让应用线程停顿超过 1 毫秒**。停顿时间与堆大小无关，从几百 MB 到 16TB 都保持同样特性。JDK 24 起只剩分代模式，年轻代与老年代分开处理，吞吐比过去的非分代 ZGC 更好。

### 4.2 唯一重要的旋钮是 `-Xmx`

ZGC 是**并发收集**。GC 运行时应用仍在分配对象，所以堆里必须同时装下两样东西：

- **live set** — 不会被回收、继续存活的对象
- **分配余量** — GC 运行期间新产生的对象

没有这份余量，应用线程只能等内存腾出来。这就是 **Allocation Stall**，也是 ZGC 里唯一看起来像长停顿的现象。文档的说法是“给 ZGC 的内存越多越好，但也不能浪费”。经验法则是把 `-Xmx` 取到 **live set 的 2~3 倍**，看到 stall 就再加。

### 4.3 平时用 `SoftMaxHeapSize` 压低占用

堆给得宽裕，空闲时就白占着内存。这正是软上限的用途。

```bash
# 平时不超过 4GiB，若会引发 stall 则允许用到 5GiB
java -XX:+UseZGC -Xmx5g -XX:SoftMaxHeapSize=4g -jar app.jar
```

ZGC 会尽量不把堆长过 4GiB，但如果 4GiB 以内会让应用停住，就用到 5GiB。也就是**把上限留作安全网，只降低平时的 footprint**。

### 4.4 Uncommit 与延迟

ZGC 默认会**把不用的内存还给操作系统**（`-XX:+ZUncommit`）。归还前的等待时间 `-XX:ZUncommitDelay` 默认是 **300 秒**。

两点注意。

- `-Xms` 与 `-Xmx` 相等时，uncommit 会被**隐式关闭**（堆不能缩到最小堆以下）。
- commit/uncommit 本身也会带来延迟。**如果目标就是极低延迟**，应该用 `-Xms=-Xmx` 加 `-XX:+AlwaysPreTouch`，启动时全部预页化，放弃 uncommit。

和 JIT 代码缓存一样，ZGC 的“归还内存”也是 footprint 与延迟之间的交易。

### 4.5 G1 还是 ZGC

| 场景 | G1GC | 分代 ZGC |
|---|---|---|
| p99、p999 尾部延迟 | pause 在 10~200ms 间波动 | **低于 1ms，与堆大小无关** |
| 相同 CPU 下的吞吐 | **略高** | 并发收集线程要分走 CPU |
| 内存效率 | **小堆更有利** | 需要 live set 加余量 |
| 堆大小 | 几十 GB 以内都稳妥 | 几百 MB ~ 16TB |
| 极高分配速率 | 有 Full GC 风险 | 有余量就扛得住 |
| 调优难度 | 选项多且相互牵扯 | **一个 `-Xmx` 解决大部分** |
| 典型选择 | 批处理、中小型 API、内存紧张的 Pod | 支付、搜索、游戏服务器、大堆 |

```mermaid
flowchart LR
  A["服务特征"] --> B{"p99 目标<br/>低于 10ms"}
  B -->|"否"| C["保持 G1GC<br/>默认 200ms"]
  B -->|"是"| D{"堆是否<br/>4GiB 以上"}
  D -->|"否"| E["先调 G1<br/>试 50~100ms"]
  D -->|"是"| F["分代 ZGC<br/>-XX:+UseZGC"]
  F --> G["-Xmx = live set x 2~3<br/>SoftMaxHeapSize 压低平时"]
  G --> H{"日志里有<br/>Allocation Stall"}
  H -->|"有"| I["调大 -Xmx<br/>调整 ZUncommitDelay"]
  H -->|"没有"| J["考虑 Xms=Xmx +<br/>AlwaysPreTouch"]
```

切换不要一步到位。让同样的流量在两个收集器上各跑 30 分钟，比较 **p99、p999、吞吐、RSS、CPU** 最可靠。ZGC 更费 CPU，CPU limit 紧张的 Pod 可能吞吐下降。能不能加堆、CPU 有没有余量，才是真正的决定因素。

## 5. 区分 4 种 OOM 与 Exit 137

`OutOfMemoryError` 不是一种。消息会指出原因，应对方式完全不同。

| 消息 | 什么耗尽了 | 确认方式 | 应对 |
|---|---|---|---|
| `Java heap space` | 堆 | `GC.heap_info`、堆转储、GC 日志 | 扩堆、去泄漏、检查 `MaxRAMPercentage` |
| `Metaspace` | 类元数据 | NMT `Class`、已加载类数趋势 | 修复类加载器泄漏、设 `MaxMetaspaceSize` |
| `Compressed class space` | 类指针空间（预留 1GiB） | NMT `Class` 下的 class space | 调整 `CompressedClassSpaceSize`、消除类爆炸 |
| `Direct buffer memory` | NIO direct buffer | `BufferPoolMXBean`（`java.nio:type=BufferPool,name=direct`） | 明确 `MaxDirectMemorySize`、复用缓冲区 |
| `unable to create native thread` | 线程/进程上限 | 线程转储、`pids.max`、`ulimit -u` | 限制线程池、共享池、减小栈 |
| （无消息）`Exit 137` | **cgroup 内存** | `memory.events`、`dmesg`、working set | 重算含堆外的预算、下调堆比例 |

`Exit 137` 是 **128 + 9（SIGKILL）**。超过容器内存上限，内核直接杀掉进程，JVM 什么也留不下：没有堆转储，也没有 `OutOfMemoryError` 栈。这正好对应“堆没满却一直被杀”的现象（[Kubernetes Probe 与资源限制实战设计](/zh/posts/k8s-probes-and-resources-design/)）。

JVM 留下的退出码也能用来区分。

- `-XX:+ExitOnOutOfMemoryError` → 出现 `OutOfMemoryError` 后立即以**退出码 3** 结束（`os::_exit(3)`）
- `-XX:+CrashOnOutOfMemoryError` → abort，`SIGABRT` 系列代码（134）
- 两者都不加，OOM 只会**被抛出**，线程死掉。工作线程死了进程还活着，于是表现为“偶尔有请求失败”。

线程创建失败在 JDK 11 之后的准确消息是 `unable to create native thread: possibly out of memory or process/resource limits reached`（JDK 8 是 `unable to create new native thread`）。原因不是堆，而是**进程与线程的限制**：`pids.max`、`ulimit -u`、`kernel.threads-max`、`vm.max_map_count`，或者栈内存不足。`-Xmx` 调大反而会让这个错误更早出现。

## 6. 三种诊断：统一 GC 日志、NMT、JDK 25 的 JFR

### 6.1 统一 GC 日志 — 一直开着

JDK 9 把 GC 日志并入统一日志（`-Xlog`）。`-Xloggc:` 和 `-XX:+PrintGCDetails` 已不再使用。生产基线可以这样：

```bash
-Xlog:gc*,gc+phases=debug:file=/var/log/app/gc.log:time,uptime,level,tags:filecount=5,filesize=20m
```

- `gc*` — 所有以 `gc` 开头的标签（基础信息、堆、pause、metaspace 等）
- `gc+phases=debug` — 细到 `Ext Root Scanning`、`Object Copy` 等 Evacuation 子阶段
- `filecount=5,filesize=20m` — 轮转。没有它，磁盘会先挂。
- 容器里通过 stdout 收集：`-Xlog:gc*:stdout:time,uptime,level,tags`

阅读顺序：

1. 有没有 `Pause Full`？有就先查堆不足、碎片、Evacuation Failure。
2. `Pause Young` 的 `aM->bM(cM)` 里**中间那个数（回收后存活）**是否一路上升？是就怀疑泄漏。
3. pause 分布 — 看**最大值**，不看平均值。
4. ZGC 就 grep `Allocation Stall`。

### 6.2 NMT — 按区域清点堆外的唯一办法

```bash
# 启动时（summary 有 5~10% 性能开销，detail 更重）
java -XX:NativeMemoryTracking=summary -jar app.jar

# 预热后建立基线
jcmd <pid> VM.native_memory baseline

# 30 分钟后只看差值
jcmd <pid> VM.native_memory summary.diff
jcmd <pid> VM.native_memory detail.diff
```

`summary.diff` 按区域显示增减。摘自文档示例：

```
Total: reserved=33485260KB +28KB, committed=497784KB +96KB
-      Java Heap (reserved=30916608KB, committed=393216KB)
-          Class (reserved=1048702KB,  committed=254KB)
-         Thread (reserved=35984KB,    committed=1432KB +68KB)
-           Code (reserved=247729KB,   committed=7593KB)
-             GC (reserved=1209971KB,  committed=77267KB)
```

必须理解的区别是 **reserved 与 committed**。`-Xms100m -Xmx1000m` 时，JVM **预留（reserved）** 1000MB，但实际只**提交（committed）** 100MB。64 位下预留只是地址空间，问题出在 committed 增长。容器 OOM 也是按 committed 判定的。

还要知道 NMT **看不到什么**。NMT 只跟踪 JVM 内部的分配。JNI 库和第三方原生代码里的 `malloc`、JDK 类库的一部分都不在其中。于是“NMT 总量没变，RSS 却在涨”完全可能。这时只能用 `pmap`/`smaps_rollup` 看 anon 区域，再逐个排除可疑的 JNI 库。NMT 会给每次分配加两个机器字的头部，NMT 自身的内存也统计在 NMT 里。

### 6.3 JDK 25 的 JFR — 可以常开的剖析器

JFR 的设计目标是把开销控制在 1% 以内。生产上按 60~120 秒记录一段最现实。

```bash
# 附着到运行中的 JVM 记录 2 分钟
jcmd <pid> JFR.start name=heapcheck settings=profile duration=120s filename=/tmp/app.jfr

# 导出到文件 / 停止
jcmd <pid> JFR.dump name=heapcheck filename=/tmp/app.jfr
jcmd <pid> JFR.stop name=heapcheck

# 快速看堆状态
jcmd <pid> GC.heap_info
jcmd <pid> GC.class_histogram
```

JDK 25 新增的能力可以直接用于追因。

**找 CPU 花在哪里（JEP 509）。** 在 Linux 上先造一个配置文件再记录：

```bash
jfr configure --input "$JAVA_HOME/lib/jfr/profile.jfc" --output /tmp/cpu_profile.jfc \
  jdk.CPUTimeSample#enabled=true jdk.CPUTimeSample#throttle=20ms
jcmd <pid> JFR.start settings=/tmp/cpu_profile.jfc duration=4m filename=/tmp/cpu.jfr
jfr view cpu-time-hot-methods /tmp/cpu.jfr
```

**给某个方法计时（JEP 520）。** 用**全量计次**而不是采样来确认“这个方法慢吗”。

```bash
# 从启动开始插桩
java -XX:StartFlightRecording:method-timing=com.example.OrderService::<init>,filename=/tmp/init.jfr -jar app.jar

# 在运行中的 JVM 上
jcmd <pid> JFR.start method-timing=com.example.OrderService::placeOrder duration=60s filename=/tmp/m.jfr
jfr view method-timing /tmp/m.jfr
```

过滤器语法很简单：`类`（该类的所有方法）、`类::方法`、`::方法`（所有类）、`@注解`（`@jakarta.ws.rs.GET`）。多个用分号连接。写成 `java.io.FileDescriptor::<init>;java.io.FileDescriptor::close` 就能用创建与关闭配对找出**文件描述符泄漏**。本文开头那个场景（堆健康、只有 RSS 在涨的服务）最该先跑的就是它。

一点提醒：Method Timing/Tracing 是字节码插桩，超出 JFR “1% 以内”的承诺。请只用在**少数方法**上，时间也要短。想同时测很多方法，那属于采样剖析器的活儿。

### 6.4 按什么顺序看

```mermaid
flowchart LR
  A["Pod 被杀<br/>RSS 偏高"] --> B{"退出码<br/>是 137 吗"}
  B -->|"是"| C["cgroup OOM<br/>按含堆外重算预算"]
  B -->|"否"| D{"有 OOM<br/>消息吗"}
  D -->|"有"| E["按第5节表定位区域<br/>堆/Metaspace/Direct/线程"]
  D -->|"没有"| F["GC 日志"]
  F --> G{"Pause Full<br/>Evacuation Failure"}
  G -->|"有"| H["堆不足、碎片<br/>查 Humongous/Pinned"]
  G -->|"没有"| I["NMT 建基线后 diff<br/>看区域增长"]
  I --> J["JFR 追 CPU、方法<br/>与分配"]
```

## 7. 生产检查清单

- [ ] 按容器 limit 定了堆比例（`MaxRAMPercentage`），并把**堆外 300~500MB** 算进预算。
- [ ] 给 `Metaspace` 设了上限（`MaxMetaspaceSize`）。无上限会拖慢定位。
- [ ] 没有用 `-Xmn`、`-XX:NewRatio` 钉死年轻代（会关掉 G1 的停顿控制）。
- [ ] GC 日志开着，并且**会轮转**（`filecount`/`filesize`）。
- [ ] `Exit 137` 与 `OutOfMemoryError` 作为不同事件监控。
- [ ] `-XX:+HeapDumpOnOutOfMemoryError` 与 `-XX:HeapDumpPath` 指向**可写卷**（容器临时目录会随重启消失）。
- [ ] 决定了用 `ExitOnOutOfMemoryError` 还是 `CrashOnOutOfMemoryError`（退出码 3 与 abort）。
- [ ] 换 ZGC 时 `-Xmx` 取到 live set 的 2~3 倍，并在日志里监控 `Allocation Stall`。
- [ ] 没有残留 `-XX:-ZGenerational` 这类 obsolete 参数。
- [ ] 若开启 Compact Object Headers，确认了 CDS 归档（`-Xlog:cds`）与 AOT 缓存参数一致。
- [ ] 没有长期开着 NMT `detail`（5~10% 开销）。
- [ ] 若使用常开 JFR，调低了 `settings` 并设置了文件轮转。

## 结语

JVM 内存调优不是“加几个 GC 参数”，而是**把哪里有多少数清楚**。堆使用率 60% 不能让人安心，因为容器杀进程看的是 RSS 而不是堆。反过来，换到 ZGC 把 pause 压到 1ms 以下，只要堆外的 Metaspace 继续增长，一样会以 137 被杀。

顺序可以这样概括：**先开日志（GC 日志）→ 清点区域（NMT）→ 缩小范围（JFR）。** 之后才去动 G1 的 pause 目标，或者决定是否换 ZGC。JDK 25 在这个顺序上又添了三件工具——对象头省下 8 字节、更安全的 JFR 采样、不改代码的方法计时。工具越好用，先想清楚“要测什么”的人越占优势。

推荐一起阅读：[Kubernetes Probe 与资源限制](/zh/posts/k8s-probes-and-resources-design/)、[Spring Boot Docker 镜像优化](/zh/posts/spring-boot-docker-image-optimization/)、[Spring Boot 4 虚拟线程](/zh/posts/spring-boot-4-virtual-threads/)、[超时与连接池](/zh/posts/timeout-and-connection-pool-design/)、[零停机 schema 迁移](/zh/posts/zero-downtime-schema-migration/)。
