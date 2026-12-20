---
layout: post
title: "Kubernetes 自动缩放实战设计：HPA、KEDA、Karpenter 与 VPA 组合与实践"
summary: "Kubernetes 自动缩放实战设计：HPA v2 behavior 与 1.37 tolerance、缩容到零，KEDA 2.21 事件驱动与安全修复，Karpenter 1.15 节点管理与 Disruption，VPA 1.8 In-Place 与冲突规避组合。"
image: /img/og/k8s-autoscaling-hpa-keda-karpenter-design-zh.png
image_alt: "Kubernetes 自动缩放实战设计：HPA、KEDA、Karpenter 与 VPA 组合与实践"
category: 开发
lang: zh
ref: k8s-autoscaling-hpa-keda-karpenter-design
permalink: /zh/posts/k8s-autoscaling-hpa-keda-karpenter-design/
---

<dl class="facts">
  <div><dt>Kubernetes</dt><dd>v1.37</dd></div>
  <div><dt>KEDA</dt><dd>v2.21.2</dd></div>
  <div><dt>Karpenter</dt><dd>v1.15.3</dd></div>
  <div><dt>VPA</dt><dd>v1.8.1</dd></div>
</dl>

## 自动缩放不是打开一个组件就完事

运营 Kubernetes 集群一段时间后，负载一上来，总会在三个地方遇到瓶颈。第一是 Pod 数量不够，第二是没有节点能承载新 Pod，第三是给 Pod 设置的 CPU、内存请求和实际用量对不上。只开 HPA 能越过第一道墙，却会在第二、第三道墙前停住；加上 KEDA 可以按事件缩到 0，但分区数和节点容量这两块天花板依然存在。自动缩放是一项把“缩放什么”拆分清楚的架构设计工作，而不是装上某一个缩放器。

截至 2026 年 12 月，这四件组件都有近期版本。

- **Kubernetes v1.37**（2026-08-26）— HPA 按指标配置的 `tolerance` 字段正式 GA（`HPAConfigurableTolerance`，v1.33 以 Alpha 引入），`minReplicas: 0` 缩容到零（`HPAScaleToZero`）进入 Beta 并默认启用。
- **KEDA v2.21.2**（2026-12-16）— 包含三项修复的安全版本。同属 2.21 系列的 v2.21.0（2026-09-23）修复了严重级别的 CVE-2026-77524。
- **Karpenter v1.15.3**（2026-12-15）— v1.15 系列的最新补丁（1.15.0 发布于 2026-10-10）。
- **VPA v1.8.1**（2026-10-21）— 继 1.8.0（2026-09-23）之后的补丁，支持 Kubernetes 1.36 至 1.38。

本文不是版本介绍，而是讲生产集群里马上要动手处理的六个问题。

1. 四个缩放器的分工与整体循环
2. HPA v2 — `behavior` 默认值、1.37 `tolerance`、`minReplicas: 0` 与防止抖动
3. KEDA 2.21 — `ScaledObject` 与 `ScaledJob`、Kafka 和 Prometheus 触发器、2.21.0 至 2.21.2 的安全注意事项
4. Karpenter 1.15 — `NodePool`、`Balanced` 整合策略、Disruption Budget 与优雅关闭
5. VPA 1.8 — 五种 `updateMode`、In-Place Resize、避免与 HPA 冲突的组合
6. 生产故障排查与检查清单

Probe、资源限制、OOMKilled 与 CPU 限流的基础请先读 [Kubernetes Probe 与资源限制实战设计](/zh/posts/k8s-probes-and-resources-design/)；部署期间避免 502 的关闭顺序请读 [Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/)。本文在其之上回答：扩到几个、什么时候扩、看哪个信号。

## 1. 四个缩放器的分工与整体循环

### 1.1 调整的轴各不相同

名字很接近，容易混淆，但这四个工具调整的是不同的对象。

- **HPA（HorizontalPodAutoscaler）** — 调整 Deployment、StatefulSet 等工作负载的 `replicas`。它属于核心 API（`autoscaling/v2`），不需要额外安装。它根据 CPU、内存等资源指标，或自定义、外部指标来增减副本数。
- **KEDA** — 读取事件源（Kafka lag、消息队列长度、Prometheus 查询结果等），自己处理 0↔1 的切换，把 1↔N 交给它创建的 HPA。它的核心作用是把“Pod 为 0 时依然存在的信号”通过外部指标暴露出来。
- **Karpenter** — 调整的不是 Pod 而是**节点**。它看到无法调度的 Pod 就供给所需节点，再通过整合（consolidation）、漂移、过期和修复清理多余节点。
- **VPA（VerticalPodAutoscaler）** — 调整 Pod 的 `requests` 和 `limits`。它不增加个数，而是根据历史用量重新计算“一个 Pod 该给多少资源”。

### 1.2 一览对比

| 项目 | HPA | KEDA | Karpenter | VPA |
|---|---|---|---|---|
| 调整对象 | 工作负载 `replicas` | 工作负载 `replicas` 与 Job | 节点（`NodeClaim`） | 容器 `requests`、`limits` |
| 输入信号 | CPU、内存、自定义与外部指标 | 60 多种缩放器（Kafka、Prometheus、队列等） | 无法调度的 Pod、节点价格与容量 | 历史 CPU、内存用量，OOM 事件 |
| 方向与范围 | 1↔N（1.37 起有限支持 0↔N） | 0↔1 由 KEDA，1↔N 由 HPA | 节点增减与替换 | requests、limits 上调与下调 |
| 生效时机 | 15 秒同步周期，稳定窗口 | `pollingInterval` 默认 30 秒，`cooldownPeriod` 默认 300 秒 | 供给节点需要数十秒到数分钟 | 推荐持续生成，应用取决于模式 |
| 主要约束 | 没有 requests 时 utilization 未定义 | 分区数与 `maxReplicaCount` 上限 | NodePool `limits`、实例可用性、PDB | 禁止与 HPA 共用同一资源指标 |
| 典型失败 | 抖动、扩容慢、误用内存扩缩 | 卡在分区数、无法从 0 唤醒 | Pending 无人管、PDB 阻断整合 | 推荐变化导致重建、与 HPA 互相追赶 |

### 1.3 整体循环

```mermaid
flowchart TD
  T["流量与事件源 (HTTP、Kafka、队列)"] --> K["KEDA (外部指标、0↔1 激活)"]
  T --> MS["指标服务器 (CPU、内存用量)"]
  K --> H["HPA (1↔N、behavior)"]
  MS --> H
  H --> R["Deployment replicas 变化"]
  R --> PP["Pod 增加 → 容量不足时进入 Pending"]
  PP --> KP["Karpenter (NodePool、NodeClass)"]
  KP --> N["节点供给与整合"]
  N --> MS
  V["VPA 推荐 (调整 requests)"] --> R
  V -.->|"禁止共用同一 CPU 指标"| H
```

- **上半部分（Pod 数量）** — KEDA 把事件信号暴露为外部指标并负责 0↔1，1↔N 由 HPA 按 `behavior` 规则决定。
- **下半部分（节点）** — HPA 新增的 Pod 放不进现有节点就会 Pending，Karpenter 按 NodePool 的要求拉起新节点。负载下降时 HPA 减少副本，Karpenter 清理空节点和利用率偏低的节点。
- **右侧（requests）** — VPA 调整的 requests 会改变 Pod 规格，也就改变了 HPA 看到的 utilization 的分母。所以 VPA 的虚线特意画成不与 HPA 相交。

### 1.4 衔接处产生的延迟与约束

1. **扩容不会立刻发生。** HPA 每 15 秒判断一次，新 Pod 还要经过调度、拉镜像、启动、通过 Probe 才能接流量。如果需要新节点，Karpenter 供给还要再加数十秒到数分钟。对延迟敏感的服务要么给 `minReplicas` 留足余量，要么用备用容量或暂停 Pod（pause pod）保留余量。镜像大、启动慢时这段延迟会直接放大，缩小镜像的方法见 [Spring Boot Docker 镜像优化实战设计](/zh/posts/spring-boot-docker-image-optimization/)。
2. **仅靠 HPA 无法按 CPU、内存缩到 0。** Pod 为 0 时就没有对象可以上报 CPU、内存指标。v1.37 的 `minReplicas: 0` 也只在存在 Object 或 External 指标时才能生效。这正是 KEDA 的主场。
3. **VPA 推荐受节点大小制约。** 无论 VPA 推荐多大的 requests，只要超过最大实例的可分配量，Pod 就会一直 Pending。用 `maxAllowed` 设上限，并和 Karpenter NodePool 的实例约束一起看。
4. **Karpenter 整合会重建 Pod。** 它通过驱逐 Pod 来省钱，如果 PDB 和终止宽限期跟不上，整合就会被卡住或影响可用性。

## 2. HPA v2 实战配置 — behavior、tolerance、缩容到零

### 2.1 计算公式与默认行为

HPA 控制器基本按当前指标值与目标值的比例计算期望副本数。

`desiredReplicas = ceil(currentReplicas × currentMetricValue / desiredMetricValue)`

例如目标为 `100m`、当前每 Pod 平均 `200m`，比例为 2.0，副本数翻倍；`50m` 时比例为 0.5，减半。但如果比例足够接近 1.0（默认容忍度 10%，即 0.9 至 1.1），则什么都不做。修改集群级默认容忍度的是 kube-controller-manager 的 `--horizontal-pod-autoscaler-tolerance` 参数。

有几个容易忽略的细节。

- **同步周期** — `--horizontal-pod-autoscaler-sync-period` 默认 15 秒读取指标并决策。
- **缩容稳定化** — 不另行配置时，取 `--horizontal-pod-autoscaler-downscale-stabilization` 默认 5 分钟内推荐值的**最高值**。也就是说短暂的负载回落不会马上缩容（设置 `behavior.scaleDown.stabilizationWindowSeconds` 时以它为准）。
- **启动中的 Pod 与缺失指标** — 按 CPU 指标判断时，尚未 Ready 的 Pod 在扩容计算中被保守地视为消耗 0%。相关参数为 `--horizontal-pod-autoscaler-initial-readiness-delay`（默认 30 秒）和 `--horizontal-pod-autoscaler-cpu-initialization-period`（默认 5 分钟）。像 JVM 这样启动时耗 CPU 的应用，如果没有用 `startupProbe` 覆盖这段窗口，HPA 会在启动瞬间过度扩容。
- **多个指标时** — 取各指标算出的 desiredReplicas 中的**最大值**。某个指标取不到、其余指标建议缩容时跳过缩容；建议扩容则照常采纳。
- **没有 requests，utilization 就未定义。** 如果 Pod（没有 Pod 级 requests 时按常规容器与边车容器之和）没有设置该资源的请求，该指标被忽略；只有 CPU 指标的 HPA 将什么都不做。`kubectl describe hpa` 出现 `unknown` 或 `FailedGetResourceMetric` 时，先检查 requests。

### 2.2 behavior 默认值 — 15 秒还是 60 秒

省略 `autoscaling/v2` 的 `behavior` 时，控制器使用以下默认值。

| 方向 | `stabilizationWindowSeconds` | 默认 `policies` | 默认 `selectPolicy` |
|---|---|---|---|
| `scaleUp` | 0（无稳定化） | 每 15 秒最多 4 个**或**每 15 秒最多 100%，取较大者 | `Max` |
| `scaleDown` | 300 | 每 15 秒 100%（可缩到 minReplicas） | `Max` |

这里存在一处文档不一致。Kubernetes API 参考的 `HorizontalPodAutoscalerBehavior` 描述写着 scaleUp 默认值为“每 60 秒 4 个或每 60 秒翻倍”，但同一页的 `HPAScalingRules` 写的是“15 秒窗口内 4 个或翻倍”，概念文档的默认 behavior 示例和控制器默认值也都是 `periodSeconds: 15`。计算实际行为时要以 **15 秒**为准。

下面是生产中常用的写法。

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: order-api
  namespace: prod
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: order-api
  minReplicas: 3
  maxReplicas: 40
  metrics:
  - type: Resource
    resource:
      name: cpu
      target:
        type: Utilization
        averageUtilization: 60
  behavior:
    scaleUp:
      stabilizationWindowSeconds: 0
      tolerance: 0.05          # 5%，v1.37 GA
      selectPolicy: Max
      policies:
      - type: Percent
        value: 100
        periodSeconds: 15
      - type: Pods
        value: 4
        periodSeconds: 15
    scaleDown:
      stabilizationWindowSeconds: 300
      tolerance: 0.1           # 10%
      selectPolicy: Max
      policies:
      - type: Percent
        value: 100
        periodSeconds: 15
```

- `selectPolicy: Max` 在策略中选**允许变化最大**的一方。设为 `Min` 会采用更保守的策略，设为 `Disabled` 则停用该方向的缩放。
- `policies` 不一定非要两条。想“每 15 秒最多加 4 个”，只留 `Pods` 一条即可；流量突增时觉得 4 个太慢，就同时加上 `Percent` 并设 `Max`。
- `stabilizationWindowSeconds` 最大 3600 秒，`periodSeconds` 最大 1800 秒。

### 2.3 Kubernetes v1.37 — 按指标配置的 tolerance 正式 GA

v1.37（2026-08-26）将 KEP-4951 的 `HPAConfigurableTolerance` 升为 GA。它在 v1.33 以 Alpha 引入，1.33 至 1.36 需要开启特性门控；现在门控已锁定，不能关闭或退出（显式写入门控也会被 Kubernetes 忽略，且不报错）。

- 可以在 `spec.behavior.scaleUp.tolerance` 和 `scaleDown.tolerance` 分别指定容忍度。类型为 `Quantity`，`0.05` 表示 5%，`0.1` 表示 10%，必须大于等于 0。
- 不设置时使用集群级默认 10%（`--horizontal-pod-autoscaler-tolerance`）。
- 例如内存目标为 100Mi、scaleUp tolerance 为 5%（0.05）时，只有用量超过 105Mi 才会扩容。

用途很明确。对延迟敏感的服务把 `scaleUp.tolerance` 收紧到 0.02 至 0.05，让负载上升时更快反应；把 `scaleDown.tolerance` 放宽到 0.1 至 0.2，避免被小波动带跑。指标本身噪声较大的工作负载可以把两侧都放宽以减少抖动。不过容忍度终究是“偏离目标多少才行动”，设为 0 的话每个周期都可能因微小波动而缩放。

### 2.4 minReplicas: 0 — 仅用 HPA 缩到 0

v1.37 中 `HPAScaleToZero` 升为 Beta 并默认启用（自 v1.16 为 Alpha）。现在 HPA 可以设置 `minReplicas: 0`，但有条件。

- **至少要有一个 Object 或 External 指标。** 对于只有资源指标（CPU、内存）的 HPA，API 服务器会拒绝 `minReplicas: 0`，因为 Pod 为 0 时没有可测量的 Pod。
- **用 `ScaledToZero` 条件**区分是 HPA 缩到 0 还是运维人员手动停到 0。HPA 将副本从 1 个以上缩到 0 时会记录 `ScaledToZero=True`，之后继续评估指标；重新扩容后变为 `ScaledToZero=False`（`NotScaledToZero`）。如果副本为 0 但没有 `ScaledToZero=True`，视为手动暂停，HPA 不会唤醒它。
- **HTTP 服务需要缓冲层。** Kubernetes Service 在没有 Ready Pod 时不会缓存请求，因此适合有队列的消费者、批处理、GPU 任务这类“活可以排着、晚点处理”的工作负载。HTTP API 要在前面加队列或缓冲层，或者把 `minReplicas` 保持在 1 以上。
- **冷启动代价** — 指标到了才拉起 Pod，唤醒到 1 个副本的时间就是额外延迟。HPA 默认的 `scaleDown` 稳定窗口 5 分钟同样生效。

下面是一个外部指标 HPA 示例，假设 Prometheus Adapter 等适配器通过 External Metrics API（`external.metrics.k8s.io`）暴露 `queue_consumer_lag`。

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: queue-worker
  namespace: prod
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: queue-worker
  minReplicas: 0
  maxReplicas: 10
  metrics:
  - type: External
    external:
      metric:
        name: queue_consumer_lag
        selector:
          matchLabels:
            name: worker_tasks
      target:
        type: Value
        value: "30"
```

先确认指标确实能通过适配器读到。

```bash
kubectl get --raw \
  '/apis/external.metrics.k8s.io/v1beta1/namespaces/prod/queue_consumer_lag?labelSelector=name%3Dworker_tasks'
```

如果读不到，创建了 HPA 也无法从 0 唤醒。适配器无响应时 HPA 会显示 `ScalingActive=False`（`FailedGetExternalMetric` 等），此时要先修复指标链路或手动扩容。

### 2.5 防止抖动的组合

抖动是指反复“扩了又缩”，同时损害成本和可用性。阻止它的手段有四个，作用各不相同。

1. **`stabilizationWindowSeconds`** — 决定从近期窗口的推荐中取哪个值。缩容侧取窗口内的最大值，所以短暂空闲不会立即缩容。
2. **`tolerance`** — 偏离目标未超过容忍区间就完全不动。1.37 起可以按方向分别设置。
3. **`policies`** — 限制单个周期内最多能变化多少。想快速应对突增就检查上限，想求稳就收紧。
4. **把测量本身做干净** — 正确设置 `startupProbe`、`readinessProbe`，用 `cpu-initialization-period` 或 Probe 覆盖启动期吃 CPU 的运行时（JVM 等）预热。有边车的 Pod 可以用 `type: ContainerResource` 只观察主容器。

反过来，给 scaleUp 设很长的稳定窗口会让突增响应变慢。保持默认 0，用 `minReadySeconds`、Probe 和扩缩策略来管理新 Pod 就绪前的时间更稳妥。

## 3. KEDA v2.21 事件驱动缩放

### 3.1 KEDA 叠在 HPA 之上的东西

KEDA 主要由 operator 和 metrics server（metrics adapter）两个组件运行。创建 `ScaledObject` 后，KEDA 会为该目标创建 HPA 对象（`keda-hpa-<名称>`），并把缩放器读到的指标通过外部指标 API 暴露出来。分工如下。

- **0↔1（激活）** — KEDA 根据缩放器的 `IsActive` 结果直接处理。只有超过 `activationThreshold` 才从 0 升到 1（默认 0，即值大于等于 1 时激活）。激活值必须大于 0，且激活阈值优先于缩放阈值。
- **1↔N（缩放）** — 由 KEDA 创建的 HPA 处理。`threshold` 是目标值，`advanced.horizontalPodAutoscalerConfig.behavior` 可以原样使用第 2 章的 `behavior` 字段。
- **当 `minReplicaCount` 大于等于 1 时**，缩放器始终视为激活，`activationThreshold` 被忽略，全部交给 HPA。

主要默认值为 `pollingInterval` 30 秒、`cooldownPeriod` 300 秒、`minReplicaCount` 0、`maxReplicaCount` 100。`cooldownPeriod` 是最后一次看到激活后等待**缩到 0** 的时间，1↔N 由 HPA 负责。维护期间可以用 `autoscaling.keda.sh/paused`、`paused-replicas`、`paused-scale-in`、`paused-scale-out`、`force-activation` 等注解暂停缩放或限制方向，避免检修、发布时误缩到 0。需要把多个缩放器的值用公式合成时，使用 `advanced.scalingModifiers.formula`。

### 3.2 ScaledObject 与 ScaledJob

| 项目 | `ScaledObject` | `ScaledJob` |
|---|---|---|
| 目标 | Deployment、StatefulSet 或带 `/scale` 子资源的 CR | 每个处理单元创建一个 Kubernetes `Job` |
| Pod 生命周期 | 长期运行的消费者 | 一个 Job 处理一个事件（或一项工作）直到结束并退出 |
| 缩放方式 | KEDA 负责 0↔1，HPA 负责 1↔N | 按队列长度、事件数创建 Job，最多 `maxReplicaCount` |
| 适用场景 | 持续运行的 HTTP 服务、消费者组 | 耗时任务、批处理、导出、一次性作业 |
| 主要字段 | `minReplicaCount`、`maxReplicaCount`、`cooldownPeriod`、`advanced` | `jobTargetRef`、`maxReplicaCount`、`scalingStrategy`、`successfulJobsHistoryLimit`、`failedJobsHistoryLimit` |

`ScaledJob` 示例。成功和失败 Job 的保留数量默认各 100 个，最好调小，避免 Job 对象堆积。

```yaml
apiVersion: keda.sh/v1alpha1
kind: ScaledJob
metadata:
  name: report-export
  namespace: prod
spec:
  jobTargetRef:
    backoffLimit: 3
    template:
      spec:
        restartPolicy: Never
        containers:
        - name: export
          image: registry.example.com/report-export:1.4.2
  pollingInterval: 30
  maxReplicaCount: 20
  successfulJobsHistoryLimit: 3
  failedJobsHistoryLimit: 5
  scalingStrategy:
    strategy: accurate
  triggers:
  - type: prometheus
    metadata:
      serverAddress: http://prometheus.monitoring.svc:9090
      query: sum(report_export_queue_depth)
      threshold: "1"
```

`scalingStrategy.strategy` 可取 `default`、`accurate`、`eager`、`custom`。想计入正在运行的 Job、避免扩得过猛，`accurate` 比较稳妥。

### 3.3 Kafka 触发器 — 按 lag 扩，但别忘了分区数

Kafka 是 KEDA 最常用的触发器。关键参数如下。

- `bootstrapServers`、`consumerGroup`、`topic` — 省略 `topic` 时看消费者组订阅的全部主题的 lag 总和。
- `lagThreshold` — 所有分区的 lag 总和超过该值时开始缩放（默认 10）。
- `activationLagThreshold` — 0↔1 的激活阈值（默认 0）。通常设得比 `lagThreshold` 小，先唤醒 1 个再继续扩。
- `offsetResetPolicy` — 新消费者的起始位置，默认 `latest`。
- `allowIdleConsumers` — 默认 `false`。**为 false 时副本数不会超过主题的分区数**，因为比分区更多的消费者反正会闲着。省略 `topic` 时上限是消费者组全部主题的分区数之和。
- `limitToPartitionsWithLag` — 为 `true` 时副本数不超过 lag 大于 0 的分区数（必须指定 `topic`，不能与 `allowIdleConsumers` 同用）。
- `ensureEvenDistributionOfPartitions` — 让分区尽量均匀分到各消费者。
- `fullMetadata` — 默认 `true`。在大集群中要省内存可设为 `false` 并必须指定 `topic`。
- `partitionLimitation`、`sasl`、`tls`、`version` 等。

```yaml
apiVersion: keda.sh/v1alpha1
kind: ScaledObject
metadata:
  name: order-consumer
  namespace: prod
spec:
  scaleTargetRef:
    name: order-consumer
  minReplicaCount: 0
  maxReplicaCount: 24
  pollingInterval: 15
  cooldownPeriod: 300
  triggers:
  - type: kafka
    metadata:
      bootstrapServers: kafka.prod.svc:9093
      consumerGroup: order-consumer
      topic: order.events
      lagThreshold: "1000"
      activationLagThreshold: "1"
      offsetResetPolicy: latest
      sasl: scram_sha512
      tls: enable
    authenticationRef:
      name: kafka-auth
---
apiVersion: keda.sh/v1alpha1
kind: TriggerAuthentication
metadata:
  name: kafka-auth
  namespace: prod
spec:
  secretTargetRef:
  - parameter: username
    name: kafka-credentials
    key: username
  - parameter: password
    name: kafka-credentials
    key: password
  - parameter: ca
    name: kafka-credentials
    key: ca
```

有个坑：如果消费者组从未提交过 offset 且 `minReplicaCount` 为 0，lag 可能显示为 0，缩到 0 之后就找不到主题、无法再唤醒。解决办法是把 `minReplicaCount` 设为至少 1，或者再加一个明确指定 `topic` 的触发器。另外，`maxReplicaCount` 设得比分区数大，若不是 `allowIdleConsumers: true`，仍会在分区数处停下。第 6 章会再讨论。

### 3.4 Prometheus 触发器 — 查询必须返回单个向量

Prometheus 触发器根据一条 PromQL 查询的结果缩放。`query` 必须返回**只有一个元素的向量或标量**，`threshold` 是目标值，`activationThreshold` 是激活值。`ignoreNullValues` 默认 `true`（空结果被忽略）；若希望 Prometheus 目标消失时暴露为错误，就设为 `false`。认证通过 `authModes`（`bearer`、`basic`、`tls`、`custom` 等）和 `TriggerAuthentication` 配置。

```yaml
apiVersion: keda.sh/v1alpha1
kind: TriggerAuthentication
metadata:
  name: prom-auth
  namespace: prod
spec:
  secretTargetRef:
  - parameter: bearerToken
    name: prom-token
    key: token
---
apiVersion: keda.sh/v1alpha1
kind: ScaledObject
metadata:
  name: invoice-renderer
  namespace: prod
spec:
  scaleTargetRef:
    name: invoice-renderer
  minReplicaCount: 1
  maxReplicaCount: 30
  pollingInterval: 30
  cooldownPeriod: 180
  triggers:
  - type: prometheus
    metadata:
      serverAddress: http://prometheus.monitoring.svc:9090
      query: sum(pending_invoice_jobs{namespace="prod"})
      threshold: "50"
      activationThreshold: "1"
      ignoreNullValues: "false"
      authModes: bearer
    authenticationRef:
      name: prom-auth
```

2026-12-14 报告的一个缺陷（#8482）也值得注意。2.21.1 及之前的 Prometheus 缩放器用 `val.(string)` 强制取出样本值，如果兼容服务器把值作为 JSON 数字返回就会 panic，而缩放循环没有恢复机制，导致**整个 keda-operator 进程退出**。修复（#8485，2.21 分支 cherry-pick #8494）已进入 v2.21.2（2026-12-16），使用 Prometheus 触发器请升级到 2.21.2 以上。为应对缩放器出错，可以设置 `fallback`（`failureThreshold`、`replicas`），在指标源故障时保底容量（不支持 CPU、内存触发器，仅 `ScaledObject` 支持）。

### 3.5 TriggerAuthentication 与 ClusterTriggerAuthentication

- `TriggerAuthentication` 必须与 `ScaledObject` 在**同一命名空间**。它把密钥、Pod Identity、Vault 等认证信息与缩放资源分开，必要时可以交给其他团队管理。
- `ClusterTriggerAuthentication` 是集群级资源，可被多个命名空间的 `ScaledObject` 共享，在 `authenticationRef` 中指定 `kind: ClusterTriggerAuthentication`。

2.21.2 起这个区别会影响行为。启用了多租户加固选项 `KEDA_RESTRICT_SECRET_ACCESS=true`（Helm `permissions.operator.restrict.secret`）的集群中，Secret 现在只对 **`ClusterTriggerAuthentication` 或位于 KEDA 命名空间中的 `TriggerAuthentication`** 解析。其他命名空间的 `TriggerAuthentication` 引用 Secret 将不再生效，需要迁移到 `ClusterTriggerAuthentication`。未启用该选项的集群不受影响。

### 3.6 2.21.0 至 2.21.2 的安全修复 — 为什么必须升级

KEDA 的 operator 会读取并处理租户创建的 CRD（`ScaledObject`、`TriggerAuthentication`）。因此公告大多是“能创建 ScaledObject 的用户能否滥用 operator 权限”的形式。近期补丁修复了四件事。

| 版本 | 公告 | 内容 | 升级后的变化 |
|---|---|---|---|
| 2.21.0 | CVE-2026-77524（GHSA-637c-6jxx-4rwm，Critical） | 命名空间管理员可通过 `TriggerAuthentication` 让 operator 把它自己的 ServiceAccount 令牌（集群级 Secret 读取权限）发往攻击者 URL | 默认 `operator.serviceAccountTokens.mode: enforce-audience`。Vault Kubernetes 认证以及所有 `boundServiceAccountToken` 认证（Metrics API、Prometheus、Loki、Datadog Cluster Agent 等）需要配置 audience 映射 |
| 2.21.2 | GHSA-g2j2-cwr8-7p65（High） | MySQL 缩放器的 `connectionString` 含 `allowAllFiles=true` 时可读取 operator Pod 上的任意文件（影响 1.2.0 至 2.21.1） | 含 `allowAllFiles=true` 的连接串被拒绝（`connectionString must not set 'allowAllFiles'`），没有关闭选项 |
| 2.21.2 | GHSA-cq2x-jhr2-mfr4（High） | 开启 `KEDA_RESTRICT_SECRET_ACCESS=true` 时，其他命名空间的 `TriggerAuthentication` 可读取 KEDA 命名空间的 Secret（2.13.0 至 2.21.1） | 见 3.5 节的行为变化 |
| 2.21.2 | GHSA-3873-j865-m24m（Moderate） | operator 与 metrics server 之间的 gRPC mTLS 信任系统 CA 存储中任意 CA 签发的证书（2.10.0 至 2.21.1） | `ca.crt` 必须包含签发 `tls.crt` 的 CA。在两个组件上设置 `KEDA_SERVICE_TRUST_SYSTEM_CA_POOL=true` 可恢复旧行为，但不推荐 |

2.21.0 还有其他变化。Temporal 缩放器移除了已弃用的 `buildId`、`selectAllActive`、`selectUnversioned`，包含这些字段的 `ScaledObject`、`ScaledJob` 会在元数据解析时失败（带版本的 worker 迁移到 `workerDeploymentName` 和 `workerDeploymentBuildId`，无版本的直接删除）。Azure Pipelines 缩放器默认包含已分配但未完成的 Job（`scaleOnInFlight: true`）。Liiklus 缩放器因上游停止维护被标记弃用。

CVE-2026-77524 的迁移可以用 Helm 值整理。在 `enforce-audience` 模式下，向 `permissions.operator.restrict.serviceAccountTokenCreationRoles` 添加包含 `name`、`namespace`、`audience` 的条目，只为确切的 ServiceAccount 签发令牌，`audience` 选 Kubernetes API 服务器不接受的值（例如 `vault`、`metrics-api`）。令牌接收端也要配置为接受该 audience。`TriggerAuthentication`、`ClusterTriggerAuthentication` 不能自行选择 audience。此外，在多租户集群中，把创建 `ScaledObject`、`ScaledJob`、`TriggerAuthentication` 的 RBAC 收窄到可信用户，是这些公告共同的前提。

## 4. Karpenter v1.15 的节点供给与 Disruption

### 4.1 NodePool 与 NodeClass

Karpenter 通过 `karpenter.sh/v1` 的 `NodePool` 和各云厂商的 NodeClass（AWS 为 `karpenter.k8s.aws/v1` 的 `EC2NodeClass`）配置。`v1beta1` API 自 Karpenter 1.1.0 起移除，升级前需要迁移。NodePool 决定节点模板（要求、taint、寿命）与策略（上限、disruption），NodeClass 决定子网、安全组、AMI、IAM 角色等基础设施细节。

```yaml
apiVersion: karpenter.sh/v1
kind: NodePool
metadata:
  name: general
spec:
  template:
    spec:
      nodeClassRef:
        group: karpenter.k8s.aws
        kind: EC2NodeClass
        name: general
      requirements:
      - key: karpenter.k8s.aws/instance-category
        operator: In
        values: ["c", "m", "r"]
      - key: karpenter.k8s.aws/instance-generation
        operator: Gte
        values: ["6"]
      - key: kubernetes.io/arch
        operator: In
        values: ["arm64", "amd64"]
      - key: karpenter.sh/capacity-type
        operator: In
        values: ["spot", "on-demand"]
      - key: topology.kubernetes.io/zone
        operator: In
        values: ["ap-northeast-2a", "ap-northeast-2b", "ap-northeast-2c"]
      expireAfter: 720h
      terminationGracePeriod: 2h
  limits:
    cpu: "200"
    memory: 800Gi
  disruption:
    consolidationPolicy: Balanced
    consolidateAfter: 1m
    budgets:
    - nodes: "10%"
    - nodes: "0"
      schedule: "0 0 * * mon-fri"
      duration: 9h
      reasons: ["Underutilized"]
---
apiVersion: karpenter.k8s.aws/v1
kind: EC2NodeClass
metadata:
  name: general
spec:
  role: KarpenterNodeRole-prod
  amiSelectorTerms:
  - alias: al2023@latest
  subnetSelectorTerms:
  - tags:
      karpenter.sh/discovery: prod
  securityGroupSelectorTerms:
  - tags:
      karpenter.sh/discovery: prod
  kubelet:
    kubeReserved:
      cpu: 200m
      memory: 100Mi
    systemReserved:
      cpu: 100m
      memory: 100Mi
```

- `requirements` 限制实例类别、代数、架构、容量类型和可用区。Alpha 字段 `minValues` 可以强制调度器至少考虑若干个实例系列。
- `limits` 是 NodePool 的总上限（cpu、memory、nodes）。触顶后 Karpenter 不再创建节点。
- `expireAfter` 默认 `720h`（30 天），可设为 `Never`。`terminationGracePeriod` 是排空所允许的最长时间，修改现有 NodePool 的值会导致 NodeClaim 漂移。
- 还有 `weight`（越大越优先）、`replicas`（维持固定节点数的静态 NodePool）、`startupTaints`（初始化用 taint）等。
- EC2NodeClass 中 `subnetSelectorTerms` 和 `securityGroupSelectorTerms` 必需，节点身份需要 `role` 或 `instanceProfile` 之一。像 `alias: al2023@latest` 这样的 alias 项不能与其他项混用。NodeClass 未 `Ready` 时一个节点也不会启动，要检查 `ValidationSucceeded` 等条件。

### 4.2 三种整合（Consolidation）策略

同一个 `consolidationPolicy` 字段，在成本节约和 Pod 中断之间的取舍不同。

| 策略 | 考虑的节点 | 何时选择 |
|---|---|---|
| `WhenEmpty` | 只剩 disruption 成本为 0 的 Pod（DaemonSet、用户覆盖、标记为便宜的 Pod）的“空”节点 | 最保守，只清理不驱逐真实 Pod 的空节点 |
| `Balanced` | 成本节约大于运行中 Pod 中断成本的节点 | 想获得 `WhenEmptyOrUnderutilized` 的大部分节约，又不想因边缘整合而频繁折腾 |
| `WhenEmptyOrUnderutilized`（默认） | 所有能降低成本（删除或替换）的节点 | 要最低成本，并接受相应的 Pod 中断 |

`Balanced` 给每次整合操作打分。

`score = (savings / nodepool_total_cost) / (disruption_cost / nodepool_total_disruption_cost)`

当 `score >= 1/k` 时批准，默认 `k = 2`，阈值为 0.5。每个 Pod 基础 disruption 成本为 1.0；`pod.spec.priority` 更高或带 disruption 成本注解的 Pod 权重更大，其所在节点更难被整合。Karpenter v1.15 使用 `karpenter.sh/disruption-cost` 注解调整，原有的 `controller.kubernetes.io/pod-deletion-cost` 已弃用（仅在 Alpha 的 `PodDeletionCostManagement` 门控关闭时回退使用）。被批准的操作会在 Node、NodeClaim（单节点）或 NodePool（多节点）上发出 `ConsolidationApproved` 事件，评分可通过 `karpenter_consolidation_score`、`karpenter_consolidation_moves_total` 指标和调试日志查看。

这里有个常见误解：`Balanced` **不是 v1.15 才出现的，而是在 v1.14.0**（2026-07-11，#2962）引入，v1.15 继续提供。v1.15.3（2026-12-15）是把整合候选排序改回按 disruption cost 的修复补丁（#3459 回移）。

`consolidateAfter` 是 Pod 增加或删除后，等待多久才把该节点视为整合候选。默认 `0s`，设为 `Never` 可关闭整合（1.14 起也作用于目标节点）。设得太短会让还在波动的负载立刻被合并，增加折腾；配合 `Balanced` 时设 1 至 5 分钟更稳定。

v1.15 还有值得注意的变化。Node Auto Repair 从强制删除改为**自愿 disruption 方法**，受 Disruption Budget 的 `Unhealthy` 原因约束，某个 NodePool 中超过 20% 的节点异常时停止修复（v1.1.0 Alpha，`NodeRepair` 门控）。修复时原地重启（`RebootForRepair` AWS 门控，Alpha）以及面向容量受限 NodePool 的 terminate-first 漂移与修复（`TerminateFirstDrift`、`TerminateFirstRepair` 门控）也以 Alpha 加入。

### 4.3 Disruption Budget 计算公式

省略 `disruption.budgets` 时，Karpenter 默认使用一条 `nodes: 10%` 的预算。预算只约束漂移、整合、节点自动修复等自愿 disruption，**无法阻止强制性的过期（Expiration）和中断（Interruption）。**

- `reasons` 可取 `Drifted`、`Underutilized`、`Empty`、`Unhealthy`。留空表示适用于所有原因。对同一原因生效的多条预算取**最小值**。
- 节点数基数是“已完成初始化的、属于该 NodePool 的节点”减去正在被 Karpenter 删除或重启的节点以及 NotReady 节点（未初始化、实例已在终止的完全不计数）。
- 百分比预算公式为 `allowed_disruptions = roundup(total × percentage) - total_deleting - total_notready`。`Unhealthy` 原因特殊，不减去 NotReady 节点（省略 `- total_notready`），因为它们正是要修复的对象。
- 例如 10 个节点中有 2 个 NotReady、预算 `10%`，修复最多允许 `roundup(10 × 0.1) - 0 = 1` 个，其他原因的 disruption 为 0。因为向上取整，只要有节点，非零百分比至少允许 1 个 disruption。
- `schedule` 是 UTC cron（不支持时区，支持 `@daily` 等宏），`duration` 可写 `10h5m` 这类组合，两者必须同时设置。

### 4.4 优雅关闭与 PDB

Karpenter 为每个节点和 NodeClaim 加上 finalizer。收到删除请求后，Termination Controller 按以下顺序处理。

1. 打上 `karpenter.sh/disrupted:NoSchedule` taint，阻止新 Pod 调度。
2. 通过 Kubernetes Eviction API 驱逐 Pod，此时**尊重 PDB**，跳过静态 Pod、容忍该 taint 的 Pod 以及成功或失败的 Pod，等待节点完全排空。
3. 确认可排空 Pod 的 `VolumeAttachment` 已删除。
4. 在云厂商侧终止 NodeClaim。
5. 移除节点 finalizer，让 API 服务器删除节点对象。

设置 `terminationGracePeriod`（NodePool 的 `spec.template.spec`）后，排空开始满该时间就会强制删除剩余 Pod 并终止实例。设置该值后，即使存在被 PDB 或 `karpenter.sh/do-not-disrupt` 注解卡住的 Pod，漂移也能继续，并会在截止时间前提前删除 Pod 以保留其 `terminationGracePeriodSeconds`。反过来，如果 Pod 的 `terminationGracePeriodSeconds` 大于节点侧的值，Pod 可能比预期更早被删除。做终止预算时，可以把 [Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/)里的算术原样搬到节点层。

PDB 太紧会阻断整合。例如 `minAvailable: 100%`、`maxUnavailable: 0`，或单副本 Deployment 上有 PDB，就一个 Pod 也驱逐不了。Karpenter 会在这些节点上发出 `Unconsolidatable` 事件（`pdb default/inflate-pdb prevents pod evictions`、`can't replace with a lower-priced node` 等）。看到这类事件先怀疑 PDB。反之，如果整合过于频繁导致应用报错，可以考虑 `karpenter.sh/do-not-disrupt` 注解或调整 `consolidateAfter`。偏好性反亲和和拓扑分布也可能限制整合。

### 4.5 Disruption 方法一览

| 方法 | 触发条件 | 预算原因 | 性质 |
|---|---|---|---|
| Consolidation | 整合策略 | `Underutilized`、`Empty` | 自愿（遵守预算与 PDB） |
| Drift | NodePool 或 NodeClass 变更 | `Drifted` | 自愿。`weight`、`limits`、`disruption.*` 等行为字段不会引起漂移 |
| Node Auto Repair | 节点状态条件（如 Ready=False 持续 30 分钟） | `Unhealthy` | 自愿（v1.15，20% 熔断） |
| Expiration | `expireAfter`（默认 720h） | 不适用 | 强制，立即开始排空 |
| Interruption | Spot 中断通知、维护事件 | 不适用 | 近似强制，提前排空并准备替代节点 |

### 4.6 Disruption 决策流程

```mermaid
flowchart TD
  A["Disruption 信号 (Drift、Consolidation、Repair)"] --> B["筛选候选节点 (检查无法驱逐的 Pod)"]
  B --> C{"NodePool Disruption Budget 还有余量?"}
  C -->|"否"| W["DisruptionBlocked，等待"]
  C -->|"是"| D["调度模拟，预先启动替代节点"]
  D --> E["karpenter.sh/disrupted:NoSchedule<br/>taint"]
  E --> F["通过 Eviction API 驱逐 Pod (遵守 PDB)"]
  F --> G["清理卷挂载后终止 NodeClaim"]
  G --> H["删除节点，移除 finalizer"]
```

## 5. VPA v1.8 与 In-Place Resize

### 5.1 VPA 的组成与推荐

VPA 以 CRD（`autoscaling.k8s.io/v1`）安装，由三部分组成。

- **recommender** — 分析历史用量与 OOM 事件，把 target、lower bound、upper bound 三种推荐写入 `.status.recommendation`。
- **updater** — 当运行中 Pod 的 requests 与推荐相差较大时，按 `updateMode` 驱逐 Pod 或原地修改资源。
- **admission controller** — 一个 mutating webhook，在新建 Pod 时把推荐中的 target 值填入 requests。

它需要 Metrics Server（`metrics.k8s.io`），并遵守 PDB。VPA 1.8.x 支持 Kubernetes 1.36 至 1.38。v1.8.1（2026-10-21）修复了 InPlace 中把几天前的 `lastState` OOM 误判为新 OOM 的问题（#10385），以及 DaemonSet 副本数改为基于 `DesiredNumberScheduled` 计算（#10373）。v1.8.0（2026-09-23）增加了 admission 请求体 5MB 限制并返回 413 的保护（#9690）、`controlledResources` 取值校验（#9951）以及检查点加载修复（#10045）。

### 5.2 五种 updateMode（以及已弃用的 Auto）

| 模式 | 何时应用推荐 | Pod 中断 | 特点 |
|---|---|---|---|
| `Off` | 不应用 | 无 | 只在 `.status` 记录推荐，用于手动应用或试运行 |
| `Initial` | 仅 Pod 创建时 | 无 | 不修改运行中的 Pod |
| `Recreate`（默认） | 驱逐并重建 Pod | 有 | 尊重 PDB，最传统的方式 |
| `InPlaceOrRecreate` | 优先原地更新，不可行则驱逐 | 优先原地 | VPA 1.6.0 GA，需要 K8s 1.33+ 的 `InPlacePodVerticalScaling` |
| `InPlace` | 只尝试原地更新 | 无（永不驱逐） | VPA 1.7.0 Alpha，需要 VPA 的 `InPlace` 特性门控 |
| `Auto`（已弃用） | — | 有 | 自 VPA 1.4.0 弃用，目前是 `Recreate` 的别名 |

需要提醒一点：API 文档与 `types.go` 中，省略 `updateMode` 时的默认值是 **`Recreate`**（“The default is 'Recreate'”）。只想看推荐，必须显式写 `updateMode: Off`。只创建一个 `VerticalPodAutoscaler` 对象，updater 是可能驱逐 Pod 的。

### 5.3 In-Place 更新与回退重建

`InPlaceOrRecreate` 先尝试原地修改容器资源，不行再回退到驱逐。触发更新的条件是：

- 容器 requests 超出推荐的下限或上限；
- 发生快速 OOM；
- 运行超过 12 小时的 Pod 推荐变化超过 10%。

回退条件也已明确：原地更新不可行（节点资源不足等）、更新被推迟超过 5 分钟、进行中的更新超过 1 小时、会改变 Pod 的 QoS 等级，或需要对 `resizePolicy: PreferNoRestart` 的容器下调内存 limit。其他约束包括：

- Pod 内**所有容器一起更新**（不支持部分更新）。
- 原地更新若会改变 Pod QoS 等级则失败。
- 默认情况下，原地更新也要做 PDB（驱逐余量、最小副本）检查。只有所有容器对 CPU、内存都是 `NotRequired` 或未设置 resizePolicy、无需重启时，才可用 `--in-place-skip-disruption-budget`（默认 `false`）跳过。
- `InPlace` 模式（Alpha）绝不驱逐，会记录不可行的尝试，只有推荐降到更低时才重试；该记录在内存中，updater 重启后会再试一次。
- 相关指标有 `vpa_updater_in_place_updated_pods_total`、`vpa_updater_failed_in_place_update_attempts_total` 等。

底层的 Kubernetes In-Place Pod Resize 在 1.35 转为 GA（Pod 级资源与 Pod 级原地调整为 1.36 Beta），VPA 1.8 至少在 1.33+ 集群上以该特性门控为前提。原地调整过程中 Pod 可能经过 `PodResizePending`（Infeasible 或 Deferred）状态，需要把 Pod 条件和事件一起看。

### 5.4 VPA 配置示例

```yaml
apiVersion: autoscaling.k8s.io/v1
kind: VerticalPodAutoscaler
metadata:
  name: order-api-vpa
  namespace: prod
spec:
  targetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: order-api
  updatePolicy:
    updateMode: InPlaceOrRecreate
  resourcePolicy:
    containerPolicies:
    - containerName: "*"
      controlledResources: ["memory"]
      controlledValues: RequestsAndLimits
      minAllowed:
        memory: 256Mi
      maxAllowed:
        memory: 2Gi
```

- 省略 `controlledResources` 时同时管理 CPU 与内存；可以像 `["memory"]` 那样只管理一部分。v1.8.0 起非法取值会产生告警。
- `controlledValues` 为 `RequestsAndLimits`（默认，保持原 request:limit 比例）或 `RequestsOnly`（只调整 requests）。
- `minAllowed`、`maxAllowed` 限制推荐范围。推荐值超过最大节点的可分配量会让 Pod Pending，所以上限要现实，并与 Karpenter NodePool 的实例限制一起看。集群级上限也可以用 recommender 的 `--container-recommendation-max-allowed-cpu`、`--container-recommendation-max-allowed-memory`。
- 要排除某个容器，在 `containerPolicies` 中为它加 `mode: "Off"`。

### 5.5 HPA 与 VPA 冲突 — 不要同时作用于同一个资源指标

VPA 官方已知限制写得很清楚：**VPA 不应与 HPA 同时作用于同一资源指标（CPU 或内存）。** 但可以在不同资源指标上组合（VPA 管内存、HPA 管 CPU），或在 HPA 使用自定义、外部指标时组合。

原因在公式里。HPA 的 utilization 是 `usage / request`。VPA 提高 CPU request 后，同样的用量算出的 utilization 下降，HPA 决定缩容；缩容后单 Pod 用量又上升，HPA 再扩容。VPA 动分母、HPA 动分子，二者围绕同一个 CPU 互相追赶。

```mermaid
sequenceDiagram
  participant M as 指标服务器
  participant H as HPA
  participant V as VPA
  participant P as Pod
  P->>M: 上报 CPU 用量
  M->>H: 平均 utilization 65% (目标 60%)
  H->>P: 增加 replicas
  V->>P: 提高 CPU request (原地或重建)
  P->>M: 用量不变，request 增大
  M->>H: utilization 降到 40%
  H->>P: 减少 replicas
  Note over H,V: request 是分母、用量是分子，二者围绕同一个 CPU 相互挤压
```

现实可行的组合有三种。

| 模式 | VPA | HPA | 适用场景 |
|---|---|---|---|
| A. 只取推荐 | `updateMode: Off` | CPU utilization | 首次引入、按季度 right-sizing。看推荐后手动固定 requests |
| B. 拆分资源 | `controlledResources: ["memory"]`，推荐 `InPlaceOrRecreate` | CPU utilization | 内存用量波动大的 API 服务 |
| C. 拆分维度 | CPU、内存 | KEDA、自定义或外部指标（队列长度、RPS） | 事件驱动、队列消费者 |

- **模式 B** 中 VPA 只动内存，不会改变 HPA 的 CPU utilization 分母（CPU request）。但 `Recreate` 模式下每次内存推荐变化都会重建 Pod，用 `InPlaceOrRecreate` 免重启更好。
- **模式 C** 中 HPA 的目标与 CPU、内存比例无关，VPA 即使同时管理 CPU 和内存也不冲突。
- 把 HPA 从 `averageUtilization` 改为平均用量（`averageValue`）会降低对 request 变化的敏感度，但 issue 追踪里指出，如果 request 低于目标用量，限流可能让扩容信号变慢。官方文档建议的方向仍然是拆分指标。
- 即使是模式 B、C，也要定期确认 VPA 和 HPA 指向同一个 Deployment，且 `kubectl describe vpa`、`hpa` 事件里没有 `FailedGetResourceMetric`。

## 6. 生产故障排查与检查清单

### 6.1 Pod 一直 Pending，节点却不增加

HPA 加了副本但 Pod 停在 `Pending`、也没有新节点时，看 Karpenter 这边。

1. **NodePool 与 Pod 的要求是否重叠** — Pod 的 `nodeSelector`、affinity、toleration 与 NodePool 的 `requirements`、taint 不匹配时，Karpenter 不会用这个 NodePool 创建节点。看 `kubectl get nodepool` 的状态和 `kubectl describe pod` 的事件。
2. **是否撞上了 `limits`（cpu、memory、nodes）** — 检查 NodePool 状态的 `nodes` 与 `resources`。
3. **NodeClass 是否 Ready** — 子网、安全组、AMI 选择器为空或校验失败时，一个节点都不会起来。用 `kubectl get ec2nodeclass <名称> -o jsonpath='{.status.conditions}'` 查看 `SubnetsReady`、`SecurityGroupsReady`、`AMIsReady`、`ValidationSucceeded`。
4. **实例可用性** — Spot 容量不足或实例类型受限时，Karpenter 日志和 NodeClaim 事件里会出现 `InsufficientCapacity` 一类信息。用 `kubectl get nodeclaims` 看哪个 NodeClaim 失败了。
5. **请求本身是否太大** — 单个 Pod 的 CPU、内存请求超过 NodePool 允许的最大实例可分配量时会永远 Pending。降低 VPA 的 `maxAllowed` 或 requests。

### 6.2 Kafka 消费者卡在分区数

KEDA 的 Kafka 触发器默认把副本数限制在主题分区数（省略 `topic` 时是消费者组全部主题分区数之和），因为比分区更多的消费者会闲着。lag 堆积但 Pod 不超过分区数时，检查以下各项。

- `allowIdleConsumers: true` 可以突破分区数，但会多出闲置消费者，只应在需要更多 Pod 的其它原因（例如单 Pod 吞吐上限）下使用。
- `limitToPartitionsWithLag: true` 以 lag 大于 0 的分区数为上限，避免无谓扩容。
- 确实吞吐不够时增加主题分区。但共享同一 key 的消息顺序会在增加分区的那刻分开，需要结合 [Kafka 消费者重试与 DLQ 实战设计](/zh/posts/kafka-consumer-retry-dlq-design/)中的分区与 key 设计一起判断。
- `ensureEvenDistributionOfPartitions: true` 让分区均匀分配；大集群用 `fullMetadata: false` 降低元数据开销。

### 6.3 对内存缩放的误解

用内存作为 HPA 指标时，很容易以为“Pod 多了内存就会分摊”。但很多工作负载（内核、JVM 堆、连接池、缓存）增加 Pod 后单 Pod 内存并不会明显下降，在 GC 或驱逐发生前一直停在上限附近。结果内存 HPA 往往只涨不跌，贴在 `maxReplicas` 上。

- 把内存交给 VPA（模式 A、B）或手动调整 requests，HPA 用 CPU、RPS、队列长度这类随负载变化的指标更安全。
- 如果一定要用内存 HPA，把 `scaleDown.stabilizationWindowSeconds` 和 `tolerance` 设得宽松些，并考虑新 Pod 填充缓存时内存占用较小的预热阶段。
- 容器内存 limit 远大于 requests 时，utilization 看起来很低，实际上可能有一个 Pod 比平均值用得多。

### 6.4 PDB 阻断了 Consolidation

如果 `kubectl describe node` 出现 `Unconsolidatable` 事件且信息为 `pdb ... prevents pod evictions`，原因就是 PDB。

- `minAvailable: 100%`、`maxUnavailable: 0`、单副本 Pod 上的 PDB —— 一个都驱逐不了。改成 `maxUnavailable: 1` 或 `minAvailable: replicas - 1`，至少放行一个。
- 带 `karpenter.sh/do-not-disrupt` 注解的 Pod 会被整合和漂移跳过。只给真正需要的 Pod 加，并规划何时移除。
- 偏好性反亲和和拓扑分布也可能让 Karpenter 无法把收集起来的 Pod 重新放到别的节点。
- 想彻底关闭整合或只允许漂移，可以用 `consolidationPolicy: WhenEmpty`、`consolidateAfter: Never`，或按原因设置预算 `Underutilized: 0`。
- Karpenter 的 `disruption.budgets` 与 PDB **都必须**通过，Pod 才会移动；只放宽一个是没用的。

### 6.5 CPU 限流与 requests 未设置

- **没有 requests，HPA 会停摆。** CPU utilization 以 requests 为基准，没有 requests 的 Pod utilization 未定义，HPA 不动作。只有 limit 没有 request 的容器，在 admission 时可能被把 request 填成 limit，所以要显式写出想要的 request。
- **limit 太低时，utilization 不高也会被限流。** utilization 是用量相对 request。把 request 和 limit 卡得很紧、再遇上突发流量，可能在 HPA 到达目标（例如 60%）之前就撞上 CFS 配额，延迟变长。同时看 `cpu.stat` 的 `nr_throttled`、`throttled_usec` 或 `container_cpu_cfs_throttled_periods_total`。
- **request 过低会过早扩容，过高会扩不动。** request 远低于实际用量时 utilization 看起来总是很高，HPA 会过度扩容；反之，request 太高时即使负载集中，utilization 也达不到目标。至少用几天的用量分布，同时调整目标 utilization 与 request。细节见 [Kubernetes Probe 与资源限制实战设计](/zh/posts/k8s-probes-and-resources-design/)里限流与 QoS 的部分。

### 6.6 诊断流程

```mermaid
flowchart TD
  A["缩放行为与预期不符"] --> B{"Pod 是否 Pending?"}
  B -->|"是"| C["检查 NodePool limits、requirements 与 NodeClass 状态"]
  B -->|"否"| D{"HPA 事件中是否有 unknown 或 FailedGetResourceMetric?"}
  D -->|"是"| E["检查 requests 缺失、指标服务器与适配器"]
  D -->|"否"| F{"CPU 限流是否偏高?"}
  F -->|"是"| G["检查 limit 与 request 比例、CFS 配额"]
  F -->|"否"| H{"Kafka 消费者是否卡在分区数?"}
  H -->|"是"| I["检查分区数与 allowIdleConsumers"]
  H -->|"否"| J["检查 VPA、PDB、stabilizationWindow 与 tolerance"]
```

### 6.7 检查清单

**HPA**

- 每个容器都有 requests，目标 utilization 位于实测负载的 50% 至 70% 左右
- 在 `behavior` 中明确设置了 `stabilizationWindowSeconds`、`policies`、`tolerance`（并了解默认值）
- 启动较慢的应用由 `startupProbe`、`readinessProbe` 覆盖了启动阶段
- 有边车时使用 `ContainerResource` 指标只看主容器
- 没有让 VPA 共用同一 CPU、内存指标

**KEDA**

- 只有在能接受冷启动的工作负载上才用 `minReplicaCount: 0`（HTTP 是否有缓冲层）
- `activationThreshold` < `threshold`，`pollingInterval`、`cooldownPeriod` 符合 SLO
- 使用 Kafka 时确认了分区数、`allowIdleConsumers`、`limitToPartitionsWithLag`
- 密钥放在 `TriggerAuthentication`、`ClusterTriggerAuthentication` 中，并限制了创建 `ScaledObject` 的 RBAC
- 运行 v2.21.2 及以上；使用 BSAT 时已完成 audience 映射与 `enforce-audience` 迁移
- 设置了 `fallback.replicas`，在指标源故障时保证最低容量

**Karpenter**

- 各负载等级的 NodePool 互不重叠，或用 `weight` 明确了优先级
- 设置了 `limits`、`expireAfter`、`terminationGracePeriod`
- 有意识地选择了 `consolidationPolicy`（尤其是 `Balanced`）与 `consolidateAfter`
- 按原因拆分了 `disruption.budgets`，并核对了 UTC 时间表
- PDB 至少允许驱逐一个 Pod，并监控 `Unconsolidatable` 事件
- 检查了 NodeClass 条件（`Ready`），AMI 变更时从较小的漂移预算开始

**VPA**

- 显式写了 `updateMode`（记住省略时是 `Recreate`）
- 首次引入先用 `Off` 观察推荐再应用
- 用 `minAllowed`、`maxAllowed`、`controlledResources` 限制了范围
- 没有与 HPA 共用同一资源指标（VPA 只管内存，或 HPA 用自定义、外部指标）
- 使用 In-Place 时关注 `vpa_updater_in_place_*` 指标与 `PodResizePending` 状态

自动缩放配置不是一次调好就结束的值。流量模式、实例价格、应用启动时间发生变化，目标 utilization 和稳定窗口也要跟着变。把 HPA 事件、KEDA 缩放器错误、Karpenter 的 `DisruptionBlocked`、`Unconsolidatable` 事件以及 VPA 推荐变化放到仪表盘上，每季度重新看一遍，是最可靠的运营方式。发布阶段的渐进流量切换可以接着读 [功能开关与渐进式交付实战设计](/zh/posts/feature-flags-progressive-delivery-design/)，节点与 Pod 之间的超时预算读 [超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)，集群入口流量控制读 [Kubernetes Gateway API 实战设计](/zh/posts/kubernetes-gateway-api-design/)。追踪自动缩放指标时，还可以配合 [OpenTelemetry 分布式链路追踪实战设计](/zh/posts/opentelemetry-distributed-tracing-design/)。
