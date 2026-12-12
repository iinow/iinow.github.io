---
layout: post
title: "Kubernetes存活检查与CPU内存限制实战：Liveness、Readiness、Startup与OOMKilled"
summary: "探针留空时，进程一启动就接收流量，数据库抖动一下全部 Pod 重启。CFS 配额计算、区分 137 退出码、JVM 堆预算、K8s 1.37 MemoryQoS，按实战顺序整理。"
image: /img/og/k8s-probes-and-resources-design-zh.png
image_alt: "Kubernetes存活检查与CPU内存限制实战：Liveness、Readiness、Startup与OOMKilled"
category: 开发
lang: zh
ref: k8s-probes-and-resources-design
permalink: /zh/posts/k8s-probes-and-resources-design/
---

<dl class="facts">
  <div><dt>探针默认值</dt><dd>10<small>秒</small></dd></div>
  <div><dt>Liveness 职责</dt><dd>死锁恢复</dd></div>
  <div><dt>Readiness 职责</dt><dd>流量闸门</dd></div>
  <div><dt>CPU Limit</dt><dd>CFS 配额</dd></div>
  <div><dt>OOMKilled</dt><dd>Exit 137</dd></div>
</dl>

## “发布成功，却连续 90 秒返回 502”

周五下午发布。rollout 报告 `successfully rolled out`。但看板上仍记录了约 90 秒的 502，到了周一凌晨，一个 Pod 的 `RESTARTS` 已经是 7。应用代码什么都没改。

这类情况里，大多数元凶是 Deployment 的 YAML。Kubernetes 的默认值只告诉你“容器进程还活着”。它不知道这个进程是否已经能接请求、是否卡在死锁、离内存上限还有多远。把默认值原样留着，下面四件事会同时发生。

1. **探针留空**，容器一变成 `Running` 就被注册进端点。Spring 上下文还在启动，流量已经进来。
2. **在 Liveness 里查数据库**，数据库抖动 30 秒，所有 Pod 同时开始重启。重启结束数据库仍未恢复，于是继续重启。
3. **CPU limit 设成 1 核**，内核每 100ms 补一次配额，瞬间集中的线程会在剩下的周期里整体停住。平均 CPU 只有 20%，p99 却翻了三倍。
4. **把 OOMKilled 误判成应用泄漏**，堆加多少都会再死一次。Exit code 137 并不只出现在 OOM。

本文按顺序处理这四件事：三类探针的职责划分、与 Spring Boot 4 Actuator 可用性状态的对接、CFS 配额的计算与限流观测、在 cgroup 内存上限里设计 JVM 堆，以及 K8s 1.37 的 MemoryQoS 与 In-Place Pod Resize，都给出实战中可直接使用的数值和坑。

## 1. 三个探针回答三个不同的问题

| 探针 | 提出的问题 | 失败时 | 何时运行 |
|---|---|---|---|
| Startup | “初始化是否完成” | 杀掉容器并应用重启策略 | 启动时一次，直到成功 |
| Liveness | “只有重启才能解脱吗” | 重启容器 | Startup 成功后持续 |
| Readiness | “现在能接流量吗” | 从 EndpointSlice 移除 Pod IP | Startup 成功后持续 |

三者的默认值相同：`initialDelaySeconds 0`、`periodSeconds 10`、`timeoutSeconds 1`、`successThreshold 1`、`failureThreshold 3`。HTTP 探针把 200 以上、400 以下视为成功。这些数字怎么组合会出事，就是本节剩下的内容。

### 1.1 Startup 探针：把启动时间变成预算

Startup 探针存在的理由只有一个：**不要让 Liveness 的 `initialDelaySeconds` 去承担缓慢启动**。

过去做法是在 Liveness 上写 `initialDelaySeconds: 120`，这有两个损失。

- 启动需要 121 秒仍然失败。要抬高数值，又会让启动很快时的故障检测同样变慢。
- `initialDelaySeconds` 只是第一次检查前的等待，启动后段若陷入死锁，剩下的时间没人发现。

Startup 探针把启动阶段单独切出来。`failureThreshold × periodSeconds` 成为启动预算，超出就杀掉容器并应用重启策略。例如 `periodSeconds: 5`、`failureThreshold: 24` 就是 120 秒（每次检查还可能有 `timeoutSeconds`）。预算还在消耗期间，Liveness 和 Readiness **完全不运行** —— 官方文档明确写着“Startup 探针成功之前不执行 Liveness 与 Readiness 探针”。

两条实战经验。

- **Startup 与 Liveness 指向同一个端点。** Kubernetes 文档也这样建议。启动判定与存活判定用不同标准，就会出现“Startup 过了、Liveness 一直失败”的区间。
- **启动预算取实测值的两倍。** 部署日志里出现 `Started Application in 42.3 seconds`，就给 90~120 秒。JVM 预热、schema 迁移、缓存加载都会拉长尾部。按理想值卡得太紧，只会在部署变慢的那天迎来重启循环。

Spring Boot 这边还有一点。Actuator 文档说“通常并不一定需要 Startup 探针”，因为初始化结束前 Readiness 一直失败，流量本来就进不来。真正需要它的是**启动时间长到 Liveness 会在启动中途杀掉应用**的情况。

### 1.2 Liveness 探针：“只有重启才能解脱吗”

Liveness 只需要回答一个问题：**“除了重启这个容器，还有别的办法离开当前状态吗？”** 死锁、致命的内部锁、无法恢复的线程池耗尽属于这一类。

这里最常见、代价最高的错误是**把外部依赖检查放进 Liveness**。下面这种配置在实际项目里很常见。

```yaml
# 不要这样：liveness 去看数据库
livenessProbe:
  httpGet:
    path: /actuator/health      # 聚合了 DB、Redis、Kafka
    port: 8080
  periodSeconds: 10
  failureThreshold: 3
```

`/actuator/health` 默认聚合所有 HealthIndicator。数据库挂 30 秒会发生什么？

1. 30 秒内所有 Pod 的 Liveness 连续失败三次。
2. kubelet 同时重启所有 Pod。
3. 新 Pod 没有数据库起不来。上下文初始化拿不到连接就直接退出。
4. 重启反复发生，剩下的 Pod 也没有了，整个服务下线。

数据库只是抖了 30 秒，却演变成集群级重建风暴。这就是 Kubernetes 文档在 Liveness 旁边附上“错误实现会导致级联故障”警告的原因，也是 Spring Boot 写“Liveness 不应依赖外部系统的健康检查”的原因。

可以放进 Liveness 的，只有进程内部可判定的状态。

- 进程是否活着（HTTP 服务器是否响应）
- 内部工作线程池是否完全耗尽，任何请求都无法推进
- 死锁检测器是否已经捕获

另一个常用模式是：两者指向同一个廉价端点，但把 Liveness 的 `failureThreshold` 设得比 Readiness 大。Readiness 先失败把流量摘掉，仍然无法恢复时才由 Liveness 触发重启。

### 1.3 Readiness 探针：“现在能接流量吗”

Readiness 失败时，kubelet 把 Pod 的 `Ready` 条件设为 `false`，EndpointSlice 控制器把该 Pod IP 从所有匹配 Service 的 EndpointSlice 中移除。恢复后自动加回。容器不会被杀。

有三点需要精确掌握。

- **第一次检查之前视为失败。** 官方表述是“Readiness 的结果在初始延迟之前被视为 Failure”。还在 `initialDelaySeconds` 里的 Pod 被当作未就绪。
- **未就绪期间检查频率可能高于周期。** 这是为了让 Pod 尽快变 Ready，所以 `periodSeconds` 设成 10 秒，不代表恢复一定按 10 秒粒度体现。
- **所有 Pod 都未就绪时是连接拒绝，而不是 503。** ClusterIP 或 NodePort 的 Service 在端点为空的时不接受连接，根本没有 HTTP 响应，客户端看到 `Connection refused`。Spring Boot 文档专门说明了这一点。

所以“Readiness 里要不要查数据库”不是喜好，而是取舍。

| 选择 | 共享数据库挂掉时 | 得到 / 失去 |
|---|---|---|
| 加入数据库检查 | 全部 Pod 未就绪 → 端点为零 → 连接拒绝 | 不返回错误响应 / 可用性被数据库绑死 |
| 不加 | 流量继续进来，返回 5xx 或降级结果 | 保留部分功能 / 错误率上升，需要上游超时 |
| 选择性加入 | 只拦截核心路径 | 复杂度上升，需要维护健康分组 |

Spring Boot 的默认值是**Readiness 分组里不放其他 HealthIndicator**，只看 `readinessState`。这个默认是合理的。共享数据库一挂就把所有 Pod 摘掉，用户得到的是沉默而不是 5xx，同时还失去了不依赖数据库的功能（静态内容、缓存命中）。

Readiness 真正有用的场景在别处。

- **摘掉正在关闭的 Pod** —— 但这件事控制面更快，graceful shutdown 文章里单独讲过。
- **维护模式** —— 运维把某个 Pod 设为 `REFUSING_TRAFFIC`，从轮转中移除。
- **过载时自我摘除** —— 队列长度或线程饱和时变为未就绪，流量分散到其他 Pod。但要设上限，因为全部 Pod 同时饱和就会变成零端点。

### 1.4 从默认值出发，用实测收窄

| 字段 | 默认值 | 何时调大 | 何时调小 | 注意 |
|---|---|---|---|---|
| `periodSeconds` | 10 | 检查成本高 | 需要更快发现问题 | 过短会给 kubelet 和应用加压 |
| `timeoutSeconds` | 1 | 应用响应慢 | — | 默认 1 秒扛不住一次 GC 停顿 |
| `failureThreshold` | 3 | 需要容忍短暂抖动 | 希望更快重启 | 设成 1 会让一次延迟变成重启 |
| `successThreshold` | 1 | 抑制 Readiness 抖动 | — | Liveness 与 Startup 必须为 1 |
| `initialDelaySeconds` | 0 | 仅在没有 Startup 时 | — | 有 Startup 时会被忽略 |

`timeoutSeconds` 默认 1 秒在 JVM 服务上经常出问题。一次 G1 Full GC 或一次 JIT 编译尖峰就可能超过 1 秒。此时 Liveness 失败，应用明明健康却被重启。调到 2~3 秒更稳妥。

`successThreshold` 只对 Readiness 有意义。它决定失败后需要连续成功几次才回到 Ready。设成 2 可以减少网络瞬断造成的端点反复增删。

```mermaid
flowchart TB
  subgraph START[1 启动]
    S[创建容器] --> SP{Startup 探针}
  end
  subgraph READY[2 流量准备]
    RP{Readiness 探针}
    T[IP 加入 EndpointSlice<br/>流量进入]
    NT[IP 移出 EndpointSlice<br/>流量阻断]
  end
  subgraph LIVE[3 存活监控]
    LP{Liveness 探针}
    RS[容器重启]
  end
  SP -- 成功 --> RP
  SP -- 预算耗尽 --> RS
  RP -- 成功 --> T
  RP -- 失败 --> NT
  NT -- 恢复 --> RP
  T --> LP
  LP -- 失败 --> RS
```

## 2. Spring Boot 4 Actuator 与可用性状态

### 2.1 两个状态机

Spring Boot 用两个枚举管理应用可用性。

| 接口 | 状态 | 含义 |
|---|---|---|
| `ApplicationAvailability.LivenessState` | `CORRECT` / `BROKEN` | 应用内部是否健康 |
| `ApplicationAvailability.ReadinessState` | `ACCEPTING_TRAFFIC` / `REFUSING_TRAFFIC` | 是否能接收流量 |

两者分别通过 `LivenessStateHealthIndicator` 和 `ReadinessStateHealthIndicator` 暴露为 HealthIndicator。在 `/actuator/health` 里作为组件出现，也作为独立的健康分组暴露。

```
GET /actuator/health/liveness   → {"status":"UP"}
GET /actuator/health/readiness  → {"status":"UP"} 或 503 {"status":"OUT_OF_SERVICE"}
```

这些分组**在 Kubernetes 环境中自动启用**。要在本地访问同样的路径，需显式设置 `management.endpoint.health.probes.enabled=true`。`readiness` 处于 `REFUSING_TRAFFIC` 时 HTTP 状态码是 503，所以 Readiness 探针按 200/503 判定；Liveness 只有 `BROKEN` 时才返回 503。

### 2.2 拆了管理端口，就把 /livez、/readyz 暴露到主端口

用 `management.server.port` 分离 Actuator 对安全有好处。代价是**探针会说谎。** 管理端口不共享主应用的 Web 基础设施（端口、连接池、框架组件），所以主服务器已经无法接受新连接时，探针仍可能返回 200。Spring Boot 文档正是因此建议公开附加路径。

```yaml
management:
  server:
    port: 9090
  endpoint:
    health:
      probes:
        enabled: true
        add-additional-paths: true   # 在主端口提供 /livez、/readyz
```

这样 kubelet 检查的是主端口（8080）上的 `/livez` 和 `/readyz`，判定依据变成真正接收流量的服务器。

这里有个坑。不要按分组直接指定路径。

```yaml
# 危险：这会新建同名分组，并把所有 HealthIndicator 装进去
management:
  endpoint:
    health:
      group:
        readiness:
          additional-path: server:/readyz
```

直接给分组写 `additional-path`，Spring Boot 会**新建**一个同名分组。`include` 为空会被解释为“包含所有 HealthIndicator”，于是 DB、Redis、磁盘检查全进了 Readiness。任何一个分组失败，`/readyz` 就失败，Pod 被摘出流量 —— 正是 1.3 节想避开的配置。使用 `additional-path` 时一定要同时写 `include: readinessState`，或者像上面那样用 `probes.add-additional-paths`。

### 2.3 从代码里改变状态

注入 `ApplicationAvailability`，应用就能自己切换状态。

```java
@Component
class MaintenanceMode {

    private final ApplicationAvailability availability;

    MaintenanceMode(ApplicationAvailability availability) {
        this.availability = availability;
    }

    void enter() {
        AvailabilityChangeEvent.publish(availability, ReadinessState.REFUSING_TRAFFIC);
    }

    void exit() {
        AvailabilityChangeEvent.publish(availability, ReadinessState.ACCEPTING_TRAFFIC);
    }
}
```

Liveness 要更谨慎。发布 `LivenessState.BROKEN` 会让 K8s 重启容器，只用在内部状态确实无法恢复的时候。比如工作线程池陷入死锁、无法接受新任务、也没有自愈机制，那时 `BROKEN` 才是对的。

启动阶段也可以用 Readiness。在缓存预热或大配置加载完成前保持 `REFUSING_TRAFFIC`，没有 Startup 探针也能控制流量进入的时点。此时 Liveness 必须留在 `CORRECT` —— 不能因为还在预热就把应用杀掉。

### 2.4 与 Graceful Shutdown 交汇的地方

收到 SIGTERM 后，Spring Boot 停止接收新请求并完成在途请求。过程中 Readiness 变成 `REFUSING_TRAFFIC`，`/actuator/health/readiness` 返回 503。`server.shutdown` 从 Spring Boot 3.4 起默认就是 `graceful`。

但这个切换发生在**较晚的时刻**。kubelet 发出 SIGTERM 的瞬间，控制面已经把 Pod 标记为 terminating 并移除了端点，服务器套接字也在关闭。作为摘流量的手段，Readiness 比控制面慢。用 `preStop` 吸收这段时差的方法，以及按 `terminationGracePeriodSeconds` 设计关闭预算，都在 [Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/) 里。

## 3. CPU limit 不是上限，而是每 100ms 重置一次的配额

### 3.1 cpu.max 里到底是什么

cgroup v2 的 CPU 带宽限制就是一个文件 `cpu.max`，格式为 `$MAX $PERIOD`，单位微秒。默认是 `max 100000`，即“不限制，周期 100ms”。

- `limits.cpu: 1` → `100000 100000`
- `limits.cpu: 1.5` → `150000 100000`
- `limits.cpu: 500m` → `50000 100000`
- `limits.cpu: 250m` → `25000 100000`

最重要的性质是：**`$MAX` 不是墙上时间，而是该周期内这个 cgroup 所有线程在所有 CPU 上使用的 CPU 时间之和。** 配额会在各 CPU 的运行队列间按需切片分配，用尽后那些线程在下一周期补满前都无法运行。这就是限流（throttling）。

kubelet 侧的配置也值得一看。`cpuCFSQuota`（默认 `true`）开启执行本身，`cpuCFSQuotaPeriod` 默认为 `100ms`。要改周期需要 `CustomCPUCFSQuotaPeriod` 特性门控，取值必须在 1ms 到 1s 之间。

### 3.2 多线程应用里 p99 为何爆掉

算一下。`limits.cpu: 1`（`100000 100000`），Tomcat 200 个线程，一个请求消耗 50ms CPU。

每秒十来个请求时根本碰不到配额。流量一涨，8 个线程同时处理，它们共享配额：8 个可运行线程在**约 12.5ms** 内耗尽 100ms 的额度，然后 8 个线程在剩下的 87.5ms 里全部停住。每个请求需要 50ms CPU，墙上时间却变成自己的 50ms 加等待，很容易超过 130ms。

监控上看到的是：

- 平均 CPU：20~30%（看起来还有余量）
- `container_cpu_cfs_throttled_periods_total` 比例：60% 以上
- p50：60ms，**p99：400ms 以上**

“CPU 明明空着，为什么慢”的答案就在这里。平均值展示的是整个周期的余量，延迟发生在**配额见底的那一刻**。JVM 线程多，尤其吃亏：GC 线程、JIT 编译线程、池管理线程都在和请求线程分同一份配额。

Go、Node.js 也一样。核数越多、瞬时突发越大，配额耗尽越快。100ms 这个周期比人能感知的停顿更长，所以周期边界的停顿直接变成用户延迟。

### 3.3 不留 CPU limit 的策略

因此很多团队直接去掉 CPU limit：**只设 request，limit 留空。**

| | 只设 request（无 limit） | request = limit（Guaranteed） |
|---|---|---|
| 调度 | 按 request 保证 | 按 request 保证 |
| 瞬时突发 | 可用节点剩余资源 | 被 limit 截断 |
| 限流 | 无 | 每个周期都可能发生 |
| 对邻居的影响 | 突发可能拖慢邻居 | 隔离 |
| HPA | 按 request 使用率扩缩 | 相同 |
| 风险 | 节点过密时挤占他人 | p99 失真、无谓重启 |

只设 request 的代价是“可能影响邻居”，所以配合几个条件使用。

- 节点有余量，并用 `kubeReserved`、`systemReserved` 预留系统份额。
- HPA 按 request 使用率扩缩，因此 request 要贴近实测 p95。
- 批量任务、夜间作业等突发大的负载放在独立节点池。

如果必须保留 limit（多租户、计费、隔离要求），**request 的 4~8 倍**是更好的选择。1 核 request 配 1 核 limit 会持续限流；1 核 request 配 4 核 limit 既放行瞬时突发，又能拦住失控。

### 3.4 观测限流

可以直接在 Pod 里读取。

```bash
kubectl exec deploy/order-api -- cat /sys/fs/cgroup/cpu.max
# 100000 100000

kubectl exec deploy/order-api -- cat /sys/fs/cgroup/cpu.stat
# nr_periods 148212
# nr_throttled 92041
# throttled_usec 812344512
```

`nr_periods` 是已经过的执行周期数，`nr_throttled` 是被限流的周期数，`throttled_usec` 是被限流的总时间。cgroup v2 中这些都是微秒；v1 的 `throttled_time` 是纳秒，单位不同。

`cpu.stat` 里这五个带宽字段只统计**本 cgroup 自身上限造成的限流**，不包含因父 cgroup 上限而停下的时间。要看那部分，读 `cpu.stat.local` 的 `throttled_usec`（某些内核没有这个文件）。

在 Prometheus 里用 cAdvisor 指标做比例。

```promql
sum by (pod) (rate(container_cpu_cfs_throttled_periods_total[5m]))
  / sum by (pod) (rate(container_cpu_cfs_periods_total[5m]))
```

cAdvisor 有个特性：`container_cpu_cfs_*` 系列指标**只在 CPU 配额非零时暴露**。去掉 limit 的 Pod 这些指标就消失了。看板为空要读成“根本没有上限”，而不是“没有限流”。不设 limit 的集群应该改看节点级信号：`node_cpu_seconds_total`、节点 load、邻居 Pod 的延迟。

## 4. 内存无法压缩

CPU 可以用配额让它“少用一点”，已分配的内存却收不回来。超过上限，内核就杀掉进程。Kubernetes 文档也明确这个区别：CPU limit 通过限流立即执行，**内存 limit 通过 OOM kill 被动执行** —— 超限不会立刻死，内核检测到内存压力时才动手。

### 4.1 OOMKilled 与 Exit 137

超过 cgroup 的 `memory.max` 时，内核 OOM Killer 会杀掉该 cgroup 内的进程。kubelet 把终止原因记为 `OOMKilled`，容器按重启策略重新拉起。

```bash
kubectl describe pod order-api-7d9c9f8b6-2xk4p -n prod
```

```
    Last State:     Terminated
      Reason:       OOMKilled
      Exit Code:    137
      Started:      Fri, 12 Dec 2026 03:11:42 +0900
      Finished:     Fri, 12 Dec 2026 03:41:07 +0900
    Restart Count:  7
```

**Exit code 137 不是 OOM 专属。** 137 = 128 + 9（SIGKILL）。同样的 137 也会出现在下面这些情况。

| 退出码 | 信号 | 常见原因 |
|---|---|---|
| 137 | SIGKILL | cgroup OOM、超过 `terminationGracePeriodSeconds` 被 kubelet 强杀、`-XX:+ExitOnOutOfMemoryError` |
| 143 | SIGTERM | 收到正常终止信号（graceful shutdown 成功） |
| 139 | SIGSEGV | 本地库崩溃 |
| 1 | — | 应用因异常退出 |

区分靠 `Reason` 字段。`OOMKilled` 才是超过 cgroup 上限；`Error` 配 137 是别的原因（关闭宽限期超时、外部 SIGKILL）。`reason: Error` 出现 137 的典型场景，是 `preStop` 或排空期间超过了关闭预算。把它误判成内存泄漏，就会一路加堆又回到同一个地方。

还有一点。如果 Pod 事件里没有 `OOMKilled` 却反复重启，要看 cgroup 之外 —— **节点级 OOM** 或运行时问题。把 `kubectl get events` 和节点的 `dmesg` 一起看。

### 4.2 JVM 堆预算

JVM 能感知容器（JDK 10 起，已回移到 8u191）。`UseContainerSupport` 默认开启，不指定 `-Xmx` 时最大堆取自 cgroup 上限的一定比例。

| 参数 | 默认值 | 含义 |
|---|---|---|
| `-XX:MaxRAMPercentage` | 25 | 最大堆占可用内存的比例 |
| `-XX:InitialRAMPercentage` | 1.5625 | 初始堆比例 |
| `-XX:MinRAMPercentage` | 50 | 极低内存（约 256MB 以下）时改用该比例 |

默认 25% 偏保守。1GiB 上限下堆只有 256MiB，剩下 768MiB 空着。但直接套用常被推荐的 70~75%，下面这些就必须挤进剩下的 25~30%。

| 项目 | 大致规模 | 说明 |
|---|---|---|
| Metaspace | 80~150MiB | 随类数量增长，默认无上限 |
| 线程栈 | 1MiB × 线程数 | 200 线程就是 200MiB 预留 |
| Direct ByteBuffer | 最大可达最大堆 | `MaxDirectMemorySize` 默认等于最大堆 |
| Code Cache | 50~250MiB | JIT 编译产物 |
| GC 结构 | 堆的百分之几 | G1 卡表、记忆集 |
| JVM C++ 堆、malloc | 数十 MiB | 用 Native Memory Tracking 确认 |
| Page Cache | 可变 | 文件读取，计入容器 cgroup |

1GiB 上限配 `MaxRAMPercentage=70`，堆是 716MiB，剩下 308MiB。塞进 200MiB 线程栈后，其他项目只剩约 100MiB。负载把栈的常驻推上去、Direct 缓冲变大，就会超限并被 OOMKilled。如果堆里没有 OutOfMemoryError、只有容器死，先怀疑这个结构。

```mermaid
flowchart TB
  L[memory.max<br/>容器内存上限] --> H[Heap<br/>MaxRAMPercentage]
  L --> NH[Non-Heap]
  L --> PC[Page Cache]
  NH --> M[Metaspace]
  NH --> TS[线程栈<br/>1MiB x 线程数]
  NH --> D[Direct ByteBuffer]
  NH --> CC[Code Cache、GC 结构]
  NH --> N[JVM C++ 堆、malloc]
  H --> SUM[常驻合计]
  NH --> SUM
  PC --> SUM
  SUM -- 超过上限 --> K[内核 OOM Killer]
  K --> E[Exit 137、OOMKilled]
```

所以实战中要按上限调整堆比例。

- 512MiB~1GiB：`MaxRAMPercentage=60~65`，同时削减线程（Tomcat `threads.max` 不超过 50，或改用虚拟线程）
- 2GiB：`MaxRAMPercentage=70`
- 4GiB 以上：`MaxRAMPercentage=70~75`，并同时指定 `-XX:MaxMetaspaceSize`

线程多的服务用虚拟线程能大幅压缩栈预算。Spring Boot 4 里一行开启的方法和 pinning 注意事项在 [Spring Boot 4 虚拟线程](/zh/posts/spring-boot-4-virtual-threads/) 里。

### 4.3 诊断顺序

遇到 OOMKilled 时，固定的顺序能省时间。

1. **先看终止原因。** 确认 `kubectl describe` 的 `Last State.Reason` 是 `OOMKilled`，不要只盯着 137 这个数字。
2. **看是什么超了上限。** 比较 `memory.current` 与 `memory.max`，在 `memory.stat` 里把 `anon` 和 `file` 分开。`anon` 接近上限而 `file` 很小，是真实占用；`file` 很可能是页缓存。
3. **按工作集比较。** cAdvisor 的 `container_memory_working_set_bytes` 等于 `usage - inactive_file`，与上限比较要用这个值。
4. **看 JVM 内部。** `jcmd <pid> GC.heap_info` 看堆使用，`jcmd <pid> VM.native_memory summary`（开启 NMT 时）看本地内存。distroless 的 JRE 镜像没有 `jcmd`，需要挂调试镜像或临时容器。
5. **看趋势。** 观察重启前几小时的堆与工作集曲线。锯齿形说明 GC 正常、上限偏小；持续上扬说明泄漏。

```promql
container_memory_working_set_bytes{container="app"}
  / on(pod) kube_pod_container_resource_limits{resource="memory"}
```

如果有 Pod 的这个比率超过 0.9，下次发布前上调上限或下调堆比例。

### 4.4 K8s 1.37 的 MemoryQoS

Kubernetes 1.37（2026-08-26 发布）中 MemoryQoS 升为 Beta 并**默认启用**。不过它被设计成升级不改变既有工作负载的行为。

- `MemoryQoS` 门控是开的，但 `memoryThrottlingFactor` 默认为 `nil`，因此不写入 `memory.high`。文档的说法是“仅开启门控不会让节点发生任何变化”。
- `memoryReservationPolicy` 默认为 `None`，也不写入 `memory.min`、`memory.low`。

显式开启后的行为如下。

| 设置 | 作用对象 | 效果 |
|---|---|---|
| `memoryThrottlingFactor: 0.9` | Burstable、BestEffort | 用 `memory.high` 在上限前放慢分配 |
| `memoryReservationPolicy: TieredReservation` | Guaranteed | `memory.min` = request，内核不可回收 |
| `memoryReservationPolicy: TieredReservation` | Burstable | `memory.low` = request，优先保留 |
| — | BestEffort | 无保护 |

`memory.high` 的计算公式是：

```
memory.high = requests + memoryThrottlingFactor × (limits - requests)
```

256MiB request、1GiB limit、factor 0.9 时约为 947MiB：在硬上限之前让内核放慢分配，从而推迟 OOM kill。Guaranteed 的 Pod 因为 request 等于 limit，不会设置 `memory.high`。

有三点要注意。

- **`TieredReservation` 是节点级策略。** 所有 Guaranteed Pod 获得 `memory.min`，所有 Burstable Pod 获得 `memory.low`，无法按 Pod 开关。而且 `memory.min` 把页缓存也算进去，读大文件的 Pod 会占住本可被邻居回收的内存。
- **Guaranteed 配 `TieredReservation` 会让 `memory.min` 等于 `memory.max`。** 页缓存回收不掉，就会先撞上限触发 OOM。上限里要留出页缓存余量。
- 建议内核 5.9 以上。更早的内核里 `memory.high` 限流有 livelock 缺陷，kubelet 会记录警告。

默认是 `nil`、`None` 这点在运维上很重要：升到 1.37 不会突然开始限流内存；反过来，如果你之前开启过，要确认 `memoryThrottlingFactor` 是显式写的，才能在升级后保留。

### 4.5 In-Place Pod Resize

为了改资源就删掉重建 Pod 的时代过去了。In-Place Pod Resize 从 1.27 alpha、1.33 beta，到 **1.35 GA**。

```bash
kubectl patch pod order-api-7d9c9f8b6-2xk4p -n prod \
  --subresource resize \
  --type merge \
  -p '{"spec":{"containers":[{"name":"app","resources":{"requests":{"memory":"1536Mi"},"limits":{"memory":"1536Mi"}}}]}}'
```

- `spec.containers[].resources` 是“期望值”，`status.containerStatuses[].resources` 是“实际生效值”。
- 容器的 `resizePolicy.restartPolicy` 为 `NotRequired` 时只更新 cgroup，为 `RestartContainer` 则重启容器。
- 1.35 起**允许下调内存 limit**。kubelet 只在当前用量低于新上限时应用，但这个检查是 best-effort。
- 因资源不足被推迟的 resize 会记录为 `PodResizePending`（`Infeasible`、`Deferred`），按 PriorityClass、QoS 等级、已推迟时长的顺序重试。
- **会改变 QoS 等级的 resize 在准入阶段被拒绝。** 改变 request 与 limit 关系的补丁不会生效。

Pod 级资源（`spec.resources`）从 1.34 Beta，Pod 级 in-place resize 从 1.36 Beta。对 sidecar 多的 Pod，不必再逐容器估算。

自动化也跟上了。VPA 的 `InPlaceOrRecreate` 模式在 VPA 1.6.0 成为 GA，只有无法原地更新时才回退到重建 Pod。不过 `PreferNoRestart` 策略下不支持下调内存 limit，会回退到重建；会改变 QoS 等级的更新则直接失败。

## 5. 发布与故障时流量移动的顺序

检验探针配置最好的办法是**把流量何时进入、何时离开画出来**。

```mermaid
sequenceDiagram
  participant D as Deployment
  participant KL as kubelet
  participant APP as Spring Boot Pod
  participant ES as EndpointSlice
  participant ING as Ingress / Service
  D->>KL: 调度新 Pod 并创建容器
  KL->>APP: 进程启动
  Note over KL,APP: Startup 成功前不执行 Liveness 与 Readiness
  KL->>APP: Startup 探针 GET /livez
  APP-->>KL: 200 OK
  KL->>APP: Readiness 探针 GET /readyz
  APP-->>KL: 200 OK ACCEPTING_TRAFFIC
  KL->>ES: Ready 条件 true
  ES->>ING: 端点列表加入 IP
  ING->>APP: 流量进入
  Note over APP: 数据库延迟导致线程饱和
  KL->>APP: Readiness 探针
  APP-->>KL: 503 REFUSING_TRAFFIC
  KL->>ES: Ready 条件 false
  ES->>ING: 从端点移除 IP
  ING->>APP: 新流量停止
  KL->>APP: Liveness 探针
  APP-->>KL: 200 OK 不重启
  Note over ES,APP: 数据库恢复后 200 自动回到端点
```

要读出四点。

- Startup 结束前 Liveness 也不运行，所以缓慢启动不会变成重启。
- Readiness 失败时 Pod 仍然活着。只是流量被摘掉，Liveness 继续返回 200。这个分离正是“数据库故障变成重启风暴”的防线。
- 端点移除是异步的。Readiness 返回 503 之后仍可能有几秒延迟到达的请求，由应用自己处理或由上游重试吸收。重试设计在 [熔断与重试实战设计](/zh/posts/circuit-breaker-and-retry-design/)，分层超时预算在 [超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)。
- Liveness 返回 200 时什么都不会发生，这是正常的。重启应该是最后手段。

## 6. 可直接复制的生产清单

### 6.1 Deployment

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: order-api
  namespace: prod
spec:
  replicas: 4
  minReadySeconds: 10
  strategy:
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0
  selector:
    matchLabels:
      app: order-api
  template:
    metadata:
      labels:
        app: order-api
    spec:
      terminationGracePeriodSeconds: 60
      securityContext:
        runAsNonRoot: true
        runAsUser: 10001
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: app
          image: registry.example.com/order-api:1.9.0
          ports:
            - name: http
              containerPort: 8080
          env:
            - name: JAVA_TOOL_OPTIONS
              value: >-
                -XX:MaxRAMPercentage=70
                -XX:InitialRAMPercentage=70
                -XX:+ExitOnOutOfMemoryError
                -XX:NativeMemoryTracking=summary
                -XX:+HeapDumpOnOutOfMemoryError
                -XX:HeapDumpPath=/tmp
          resources:
            requests:
              cpu: 500m
              memory: 1Gi
            limits:
              memory: 1Gi          # 故意不设 CPU limit
          startupProbe:
            httpGet:
              path: /livez
              port: http
            periodSeconds: 5
            failureThreshold: 24   # 启动预算最多 120 秒
            timeoutSeconds: 2
          livenessProbe:
            httpGet:
              path: /livez
              port: http
            periodSeconds: 10
            timeoutSeconds: 2
            failureThreshold: 3
          readinessProbe:
            httpGet:
              path: /readyz
              port: http
            periodSeconds: 5
            timeoutSeconds: 2
            failureThreshold: 2
          lifecycle:
            preStop:
              exec:
                command: ["/bin/sh", "-c", "sleep 5"]
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
```

这些值是刻意选的。

- **内存 request = limit。** 内存需要可预测的边界；OOM 时点随节点状况漂移就没法诊断。
- **不设 CPU limit。** 理由见 3.3 节。request 500m 是调度和 HPA 的依据。
- **Startup 与 Liveness 用同一个 `/livez`。** 判定标准只保留一个。
- **Readiness `failureThreshold: 2`、`periodSeconds: 5`。** 约 10 秒摘掉流量；3 次 × 10 秒要 30 秒。
- **`minReadySeconds: 10`。** 让刚 Ready 就死的 Pod 通不过发布。
- **`preStop sleep 5`。** 吸收端点移除的传播延迟。走 ALB 时要更长。
- **`-XX:+ExitOnOutOfMemoryError`。** 堆崩溃时不要在半死状态下继续接流量，立即退出让 Kubernetes 快速替换。

### 6.2 application.yaml

```yaml
server:
  shutdown: graceful              # Boot 3.4 起的默认值
  tomcat:
    threads:
      max: 50                     # 在 1GiB 上限内留出栈预算
spring:
  lifecycle:
    timeout-per-shutdown-phase: 25s
management:
  endpoint:
    health:
      probes:
        enabled: true
        add-additional-paths: true   # 主端口提供 /livez、/readyz
      group:
        readiness:
          include: readinessState    # 不放 DB、Redis
  endpoints:
    web:
      exposure:
        include: health
```

`threads.max: 50` 不是喜好而是预算。200 个线程光栈就预留 200MiB；要在 1GiB 上限里留 700MiB 给堆，只能削减线程或改用虚拟线程。

### 6.3 三种 QoS 等级

| | Guaranteed | Burstable | BestEffort |
|---|---|---|---|
| 条件 | 所有容器的 cpu、memory request = limit | 非 Guaranteed，且至少有一个 request 或 limit | 完全没有 cpu、memory 的 request 与 limit |
| 驱逐顺序 | 最后 | 第二 | 最先 |
| 优点 | 可预测、隔离、可用 static CPU 策略 | 灵活、利用节点余量 | 配置简单 |
| 缺点 | 无法突发、持续限流、无内存余量 | 可能影响邻居 | 压力下最先死 |
| 适用 | DB 代理、支付、延迟敏感服务 | 通用 Web API（推荐：memory request = limit，无 CPU limit） | 批处理试验，不建议用于生产 |

实战中最平衡的组合是 **Burstable + 内存 request = limit + 不设 CPU limit**：内存可预测，CPU 允许突发，驱逐顺序排在 Guaranteed 之后。

还有一点。QoS 等级在 Pod 创建时确定，整个生命周期不变，所以会改变等级的 in-place resize 在准入阶段被拒绝。确认实际结果用：

```bash
kubectl get pod -n prod -l app=order-api \
  -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.status.qosClass}{"\n"}{end}'
```

## 7. 发布前检查清单

- [ ] 有 Startup 探针，启动预算（`failureThreshold × periodSeconds`）是实测的两倍
- [ ] Liveness 与 Startup 指向同一个端点
- [ ] Liveness 里没有数据库、Redis、外部 API 检查（没有用整个 `/actuator/health`）
- [ ] Readiness 分组里只有 `readinessState`（没有把 `additional-path` 直接写在分组上）
- [ ] 管理端口分离时，`/livez`、`/readyz` 暴露在主端口
- [ ] `timeoutSeconds` 不是默认的 1 秒，能扛住 JVM GC 停顿
- [ ] 若设了 CPU limit，至少是 request 的 4 倍，并且限流比例在看板上
- [ ] 内存 request = limit，`MaxRAMPercentage` 与线程数、Direct 缓冲都在上限之内
- [ ] 监控能区分 OOMKilled 和“137 但不是 OOM”的退出
- [ ] `terminationGracePeriodSeconds` 大于 preStop + 排空 + worker 关闭时间
- [ ] 用 HPA 时，request 贴合实测 p95

这份清单一半是探针，一半是资源。两者都只是几行 YAML，但错误的值会在每次发布时以 502 和凌晨重启的形式回来。探针决定**流量何时进入与离开**，资源决定**处理这些流量有多少余量**。两条轴分开设计、用指标确认、必要时用 in-place resize 调整，是实战中最不痛的顺序。

相关阅读：关闭顺序与 502 见 [Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/)，分层超时与连接池大小见 [超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)，阻断故障扩散见 [熔断与重试实战设计](/zh/posts/circuit-breaker-and-retry-design/)。
