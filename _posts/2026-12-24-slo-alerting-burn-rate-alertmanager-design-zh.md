---
layout: post
title: "SLO 与 Alerting 实战设计：错误预算、Multi-Burn-Rate、Prometheus 3.17 与 Alertmanager"
summary: "以 Google SRE Workbook 的 Multi-Window Multi-Burn-Rate 为核心，梳理错误预算计算、Prometheus 3.17 记录与告警规则、Sloth v0.16.0 的 SLO 代码化，以及 Alertmanager 0.35.1 的路由与抑制设计。"
image: /img/og/slo-alerting-burn-rate-alertmanager-design-zh.png
image_alt: "SLO 与 Alerting 实战设计：错误预算、Multi-Burn-Rate、Prometheus 3.17 与 Alertmanager"
category: 开发
lang: zh
ref: slo-alerting-burn-rate-alertmanager-design
permalink: /zh/posts/slo-alerting-burn-rate-alertmanager-design/
---

<dl class="facts">
  <div><dt>Prometheus</dt><dd>3.17.0</dd></div>
  <div><dt>Alertmanager</dt><dd>0.35.1</dd></div>
  <div><dt>Page 快速</dt><dd>14.4<small>×</small></dd></div>
  <div><dt>Sloth</dt><dd>v0.16.0</dd></div>
</dl>

告警应当告诉你的不是“机器很忙”，而是“用户正在受苦”。可是很多团队仍然给 CPU 80% 这类原因指标配置 Page，等故障发生时再翻几十条无关通知去找原因。基于 SLO 的告警把用户体验量成比率（SLI），给它设定目标（SLO），只有当允许的失败量——错误预算——比平时消耗得更快时才叫人起来。告警的判断标准从“资源用了多少”变成了“按这个速度，还守得住承诺的可用性吗”。

截至 2026 年 12 月第四周，版本情况如下：Prometheus 最新稳定版是 `3.17.0`（2026-12-10），一年期支持的 LTS 3.13 线为 `3.13.7`（2026-12-09）；Alertmanager 为 `0.35.1`（2026-11-24），SLO 规则生成器 Sloth 为 `v0.16.0`（2026-04-04）。Prometheus 3.17.0 从告警标签和 `ALERTS` 系列中移除了保留 schema 标签 `__type__`、`__unit__`（#20407），并为记录规则增加了 `metadata` 块（#20243）。Alertmanager 0.35.1 把 HTTP 服务器的 idle timeout 从 90 秒提高到 6 分钟，使其长于 Prometheus 的 5 分钟客户端 idle timeout（#5744）；0.35.0 把 `--auto-gomemlimit` 提升为独立参数（#5464）。

本文以 **Prometheus 3.17.0 / LTS 3.13.7、Alertmanager 0.35.1、Sloth v0.16.0** 为基准，分六个部分梳理上线前需要确定的设计。

1. 为什么需要基于症状的告警和 SLO —— 原因指标的陷阱、告警疲劳，SLI、SLO、错误预算的定义
2. Multi-Window Multi-Burn-Rate —— Burn Rate 公式、四个窗口、99.9%、99.95%、99.99% 的预算计算、低流量陷阱
3. Prometheus 3.17 记录规则与告警规则 —— `level:metric:operations`、标签不匹配与分母为零、3.17 的标签清理
4. Sloth v0.16.0 与 OpenSLO —— 从规格生成规则、生成结果的结构、K8s transformer plugin
5. Alertmanager 0.35.1 —— 路由树、分组时间、抑制与 `equal` 陷阱、静默时段、0.35.x 的变化
6. 值班运维与检查清单 —— Watchdog、运行手册与仪表盘注解、告警疲劳复盘、12 项检查清单

## 1. 为什么需要症状驱动的告警与 SLO

### 1.1 原因驱动告警的陷阱

“节点 CPU 使用率超过 80% 就 Page”这类规则写起来容易、看上去也很有说服力，但两个方向都错。CPU 到了 80%，请求也可能照常无延迟处理（只是流量大）；反过来，响应延迟涨到平时的十倍，CPU 也可能只有 40%（数据库锁、外部依赖变慢、线程池耗尽）。原因指标说的是“系统很忙”，并不直接说“用户很难受”。

更大的代价是告警疲劳。当没有可处理动作的 Page 反复出现，值班的人就会开始忽略它，或者把声音关掉，等凌晨真正出故障时反应就慢了。Page 只有在紧急、可操作、并且确实影响用户时才该响。原因指标不是要删掉，而是要把职责分开：**症状进告警，原因进仪表盘、日志和链路追踪**。指标与日志结构可以接着看[结构化日志与指标实战设计](/zh/posts/structured-logging-and-metrics-design/)，请求级根因追踪可以看 [OpenTelemetry 分布式追踪设计](/zh/posts/opentelemetry-distributed-tracing-design/)。

### 1.2 SLI、SLO、错误预算与 SLA

| 术语 | 含义 | 示例 |
|---|---|---|
| SLI | 把用户体验量成比率的指标 | 最近 5 分钟 HTTP 请求中非 5xx 响应的占比 |
| SLO | SLI 的目标与统计周期 | 30 天滚动 99.9% |
| 错误预算 | 1 − SLO，该周期内容许失败的额度 | 0.1% = 30 天中的 43 分 12 秒 |
| SLA | 对外合同与补偿条款 | 月可用性 99.5%，未达标给补偿 |

SLA 是对客户的承诺，SLO 是内部运营目标，通常 SLO 要严于 SLA。如果 SLA 是 99.5%、SLO 也是 99.5%，错误预算用完的那一刻就是违约的那一刻，没有反应余地。把 SLO 定在 99.9%，预算接近见底时就能提前收到警示，远早于 99.5%。

错误预算与其说是“允许失败的量”，不如说是**可用于变更和实验的预算**。预算还有余额，就继续发布和做功能；预算耗尽，就把精力集中到可靠性上。没有这条运营规则（错误预算策略），SLO 就只是仪表盘上的一个数字。

### 1.3 好的 SLI 与坏的 SLI

SLI 永远写成**比率**：分子是对用户而言的好事件（或坏事件），分母是该时间窗内的有效事件数。

| SLI 类型 | 好事件 | 有效事件 |
|---|---|---|
| 可用性 | `status` 不是 5xx 的 HTTP 响应 | 未按策略排除的全部 HTTP 响应 |
| 延迟 | 在 300ms 内完成的 HTTP 响应 | 全部 HTTP 响应 |
| 新鲜度 | 最近同步在 5 分钟内的样本 | 每分钟采集的快照样本 |

延迟 SLI 绝不能用平均值（“平均响应时间 250ms”），平均值会遮住慢请求的长尾。要用用户认可的门槛做比率，比如“300ms 内完成的请求占比”。4xx 算不算错误、429（限流）算不算错误，都要用策略定下来。比如 Sloth 文档示例就把 5xx 和 429 一起算作错误。若决定排除客户端错误，分子和分母要套用同一条规则，比率才不会被扭曲。

测量点也要定。在负载均衡器或 API 网关上测，反映的是客户实际体验；在应用内部测，便于调试。两者数字不一致时，两个都放到仪表盘上，但**告警挂在客户视角（SLO）**上。SLI 一开始不需要多，可用性和延迟两个就够起步，再按服务特性逐个增加，SLI 越少告警越好解释。

### 1.4 症状驱动告警的结构

SLO 告警通常分三层。

- **Page**：错误预算正以几小时内耗尽的速率燃烧，必须现在叫人起来处理。
- **Ticket**：预算在几天里持续下降，可以等到下一个工作日处理，不需要响铃。
- **Watchdog**：证明告警流水线本身还活着的信号。这个信号停了，就说明 Prometheus 或 Alertmanager 出了故障。

```mermaid
flowchart TB
  A["用户请求<br/>5xx · 延迟"] --> B["SLI 源指标<br/>http_requests_total"]
  B --> C["Recording Rule<br/>slo:sli_error:ratio_rate5m"]
  C --> D["Burn Rate 告警规则<br/>Prometheus 3.17"]
  D -->|"ALERTS 序列"| E["Alertmanager 0.35.1<br/>路由 · 分组 · 抑制 · 静默"]
  E -->|"page"| F["值班呼叫<br/>PagerDuty · 电话"]
  E -->|"ticket"| G["Slack · 工单系统<br/>下一个工作日"]
  E -->|"Watchdog"| H["外部 Dead Man's Switch"]
  I["原因指标<br/>CPU · 内存 · 队列深度"] -.-> J["仪表盘 · 链路追踪<br/>根因诊断"]
  B -.-> J
```

在这个结构里，Prometheus 只负责记录 SLI 比率并判断 Burn Rate 是否越过阈值；发给谁、怎么合并、什么时候发、抑制哪些告警，由 Alertmanager 负责。把职责分开后，调整 SLO 阈值就不需要碰 Alertmanager 的路由。

## 2. Multi-Window Multi-Burn-Rate（MWMBR）

### 2.1 单窗口与 `for` 的陷阱

Google SRE Workbook 的“Alerting on SLOs”一章反复修改告警规则，展示了单窗口的局限。

1. **短窗口错误率阈值**（10 分钟窗口内错误率超过 SLO 门槛 0.1%）：检测很快（完全中断时 0.6 秒），但 10 分钟内出现 0.1% 的错误就会响铃，而它只消耗了月度预算的 0.02%。这类告警一天响 144 次也仍然能守住 SLO，精度很低。
2. **拉长窗口**（把 30 天预算的 5% 放进 36 小时窗口）：精度提高了，但恢复（reset）时间变成 36 小时。完全中断 2 分钟就会响，问题结束后还会继续响 36 小时。长窗口的内存和 I/O 开销也更大。
3. **用 `for` 加持续时间**（1 分钟窗口加 `for: 1h`）：完全中断也要等 1 小时才响，与 0.2% 错误的检测时间一样，而这 1 小时会消耗 30 天预算的 140%。只要指标有一瞬间回到 SLO 内，计时器就重置，于是每 10 分钟出现 5 分钟 100% 错误的服务（消耗预算 35%）一次都不会响。Workbook 建议不要在 SLO 告警条件里使用 `for`（duration）。
4. **Burn Rate（燃烧速率）**：把错误表示成相对 SLO 的预算燃烧速度，就能保持窗口很短，同时以“烧掉了多少预算”为准。

### 2.2 Burn Rate 公式

Burn Rate 是观测错误率除以允许错误率。

- `Burn Rate = 观测错误率 ÷ (1 − SLO)`
- 对 99.9% SLO（允许错误率 0.1%），错误率持续 0.1% 时 Burn Rate 为 1，30 天窗口结束时刚好用完预算。
- Burn Rate 为 N 时，预算会在 `30 天 ÷ N` 内耗尽。
- 告警触发时消耗的预算比例是 `Burn Rate × 窗口长度 ÷ SLO 周期`。因此窗口长度一定，“允许烧掉预算的百分之几”就直接决定了阈值。

| Burn Rate | 99.9% SLO 下的错误率 | 预算耗尽时间 | 用途 |
|---|---|---|---|
| 1× | 0.1% | 30 天 | 刚好用完 30 天窗口的速度 |
| 3× | 0.3% | 10 天 | Ticket 快速档 |
| 6× | 0.6% | 5 天 | Page 慢速档 |
| 14.4× | 1.44% | 约 50 小时 | Page 快速档 |
| 100× | 10% | 7.2 小时 | |
| 1000× | 100% | 约 43 分钟 | 完全中断 |

例如 14.4× 持续 1 小时会消耗 30 天周期的 2%（14.4 小时 ÷ 720 小时）；6× 持续 6 小时消耗 5%，1× 持续 3 天消耗 10%。这三组数字就是把告警分成“短窗口快速 vs 长窗口慢速”的依据。

### 2.3 99.9%、99.95%、99.99% 的错误预算

按 30 天（43,200 分钟）计算如下。

| SLO | 允许错误率 | 30 天错误预算 | 每 100 万请求允许失败 | 1× Burn Rate 的错误率 |
|---|---|---|---|---|
| 99.9% | 0.1% | 43 分 12 秒 | 1,000 次 | 0.1% |
| 99.95% | 0.05% | 21 分 36 秒 | 500 次 | 0.05% |
| 99.99% | 0.01% | 4 分 19 秒 | 100 次 | 0.01% |

每多一个 9，预算就变成十分之一。99.99%（four nines）一个月只有 4 分多钟，一次发布重启就能吃掉一大块。Burn Rate 阈值同样与允许错误率成正比：同样是 14.4×，99.9% 时在错误率 1.44% 触发，99.99% 时在 0.144% 就触发。所以规则里 `14.4 * 0.001` 的 `0.001` 必须换成该 SLO 自己的 `1 − SLO`。

### 2.4 四个窗口 —— 长窗口与短窗口

SRE Workbook 表 5-8 推荐的起始值是三行（Page 快速 1h/5m/14.4×/2%、Page 慢速 6h/30m/6×/5%、Ticket 慢速 3d/6h/1×/10%），同一节的示例表达式和 Sloth 内置的 30 天窗口里还包含 Ticket 快速档（1d/2h/3×/10%）。实践中把这四个作为默认值，再按服务特性调整。

| 级别 | 长窗口 | 短窗口 | Burn Rate | 触发时消耗预算 | 99.9% 下的阈值错误率 |
|---|---|---|---|---|---|
| Page — 快速 | 1h | 5m | 14.4× | 2% | 1.44% |
| Page — 慢速 | 6h | 30m | 6× | 5% | 0.6% |
| Ticket — 快速 | 1d | 2h | 3× | 10% | 0.3% |
| Ticket — 慢速 | 3d | 6h | 1× | 10% | 0.1% |

Workbook 的指导是短窗口取长窗口的 1/12（5m/1h、30m/6h、2h/1d、6h/3d）。条件是**长窗口超过阈值，并且短窗口此刻也超过阈值**。长窗口回答“有多少预算处于危险中”，短窗口回答“现在是否还在继续烧”。错误一停，短窗口先跌回阈值以下，告警就能很快恢复。在 Workbook 的例子里（错误率 15% 持续 10 分钟，99.9% SLO），多窗口告警在第 5 分钟触发，错误停止 5 分钟后（第 15 分钟）恢复；单 1 小时窗口同样在第 5 分钟触发，但要等到错误停止 60 分钟后（第 70 分钟）才恢复。

```mermaid
flowchart TB
  subgraph S1["单窗口 · 1h 错误率对照 14.4× 阈值"]
    direction TB
    A0["0 分 · 15% 错误开始"] --> A1["5 分 · 1h 均值超阈值 → 触发"]
    A1 --> A2["10 分 · 错误停止"]
    A2 --> A3["70 分 · 1h 均值回落 → 恢复"]
  end
  subgraph S2["多窗口 · 1h 长窗 + 5m 短窗"]
    direction TB
    B0["0 分 · 15% 错误开始"] --> B1["5 分 · 1h 与 5m 都超阈值 → 触发"]
    B1 --> B2["10 分 · 错误停止"]
    B2 --> B3["15 分 · 5m 均值回落 → 恢复"]
  end
```

还有一点要记住：消耗 10% 预算同时也满足 5% 和 2% 的条件。Workbook 提醒这时可能同时响多个告警，所以同一级别的快慢条件要用 `or` 合进一条规则（3.3 节示例），不同级别之间的重叠用 Alertmanager 分组或抑制处理。

### 2.5 低流量服务的陷阱

比率 SLI 的分母很小时，一次失败就会变得巨大。按 Workbook 的例子，每小时只有 10 个请求的服务失败 1 次，小时错误率就是 10%。在 99.9% SLO 下，这一次失败吃掉 30 天预算的 13.9%，立刻越过 Page 条件；这个服务一个月只允许失败 7 次。一次偶发、不值得处理的失败就要让人半夜起来。

低流量服务可以组合以下做法。

- **最小流量护栏**：在告警表达式里加分母下限，例如 `and sum(rate(http_requests_total{service="..."}[5m])) > 1`，流量接近零时不 Page。但低于下限期间发生的故障必须由 Watchdog 或合成监控接住。
- **聚合与拉长窗口**：把端点或实例求和来放大分母，或使用更长的窗口，代价是恢复变慢。
- **降低级别**：一次失败就吃掉一大块预算时，用 Ticket 或邮件代替 Page，并用合成探针（周期性外部调用）另设一个可用性 SLI。
- **无数据处理**：请求为零时 `rate()` 返回空结果，`0/0` 是 NaN，告警不会响。“没有告警”不等于“健康”，无数据要用 Watchdog 和 `absent_over_time()` 这类单独规则处理。

低流量服务要选好阈值，可以先用压测确认延迟分布和 SLI 门槛；[k6 与 Gatling 压测设计](/zh/posts/load-testing-k6-gatling-design/)这篇接着讲了如何把 SLO 当作测试标准。

## 3. Prometheus 3.17 的记录规则与告警规则

### 3.1 Recording Rule 命名与比率聚合

Prometheus 官方最佳实践把记录规则命名为 `level:metric:operations`。`level` 是聚合层级（结果上保留的标签），`metric` 是原指标名（对计数器使用 `rate()`、`irate()` 时去掉 `_total`），`operations` 从最新操作写起。比率用 `_per_` 连接分子分母，操作名写 `ratio`，例如 `job:request_failures_per_requests:ratio_rate5m`。

有三条关键规则。

- **分子和分母分别聚合后再相除。**不要对比率求平均，也不要对平均再平均。
- **分子和分母使用相同的 `by (...)` 标签**，否则除法匹配不上。
- **用 `without (...)` 明确写出聚合时去掉的标签**，保留 `job` 这类有用标签，去掉 `instance`、`path` 这类多余标签。

下面是 `payments-api` 可用性 SLI 的八个窗口中的两个。同一个指标名靠不同的 `window` 标签区分窗口（完整规格会生成 5m、30m、1h、2h、6h、1d、3d、30d 八个）。

```yaml
groups:
  - name: slo-payments-api
    interval: 30s
    rules:
      - record: slo:sli_error:ratio_rate5m
        expr: |
          sum by (service) (rate(http_requests_total{service="payments-api", status=~"5.."}[5m]))
          /
          sum by (service) (rate(http_requests_total{service="payments-api"}[5m]))
        labels:
          window: 5m
      - record: slo:sli_error:ratio_rate1h
        expr: |
          sum by (service) (rate(http_requests_total{service="payments-api", status=~"5.."}[1h]))
          /
          sum by (service) (rate(http_requests_total{service="payments-api"}[1h]))
        labels:
          window: 1h
```

### 3.2 常见陷阱

- **`sum by` 标签不一致**：分子用 `sum by (service, status)`、分母用 `sum without (instance)`，两边标签集合不同，除法结果就是空向量。这是最危险的错误，因为告警会安静地永远不响。两边用相同的 `by (service)`，或用 `ignoring`/`on` 对齐标签，并用 `promtool test rules` 确认结果向量非空。
- **分母为零**：`0/0` 是 NaN，`> 0.0144` 比较为假，不会响；反过来只有分子、分母为零则得到 `+Inf`，会响。无流量时段和刚抓取完、`rate()` 样本不足两个的空档要分开处理。
- **窗口与抓取间隔**：15 秒抓取时 `[5m]` 有 20 个样本，60 秒抓取时只有 5 个。至少需要 2 个样本，抓取间隔长于窗口时 `rate()` 直接为空。窗口至少取抓取间隔的 4 倍比较安全。
- **窗口标签与 `and` 匹配**：每个窗口带 `window` 标签时，用 `and` 连接短窗口和长窗口会因为 `window` 值不同而匹配失败。告警表达式里要用 `max(...) without (window)` 去掉这个标签。Sloth 用 `sloth_window` 标签正是为此。
- **跳过规则评估**：规则组到下一次评估时间还没算完，就会跳过下一次评估，`rule_group_iterations_missed_total` 增加。不要把长窗口规则全堆进一个组，要按间隔和规则数量拆组。

### 3.3 告警规则 YAML

把 2.4 节的四个窗口写成表达式如下。Page 规则把快速（1h/5m、14.4×）和慢速（6h/30m、6×）用 `or` 合成一条规则，让每个服务只产生一条 Page 告警；`0.001` 是 99.9% SLO 的允许错误率。

```yaml
groups:
  - name: slo-payments-api-alerts
    rules:
      - alert: PaymentsApiErrorBudgetBurnPage
        expr: |
          (
            max(slo:sli_error:ratio_rate1h{service="payments-api"} > (14.4 * 0.001)) without (window)
            and
            max(slo:sli_error:ratio_rate5m{service="payments-api"} > (14.4 * 0.001)) without (window)
          )
          or
          (
            max(slo:sli_error:ratio_rate6h{service="payments-api"} > (6 * 0.001)) without (window)
            and
            max(slo:sli_error:ratio_rate30m{service="payments-api"} > (6 * 0.001)) without (window)
          )
        labels:
          severity: page
          service: payments-api
          slo: payments-api-availability
        annotations:
          summary: "payments-api availability is burning its error budget fast"
          runbook_url: "https://runbooks.example.com/slo/payments-api"
          dashboard_url: "https://grafana.example.com/d/slo/payments-api"
      - alert: PaymentsApiErrorBudgetBurnTicket
        expr: |
          (
            max(slo:sli_error:ratio_rate3d{service="payments-api"} > (1 * 0.001)) without (window)
            and
            max(slo:sli_error:ratio_rate6h{service="payments-api"} > (1 * 0.001)) without (window)
          )
          or
          (
            max(slo:sli_error:ratio_rate1d{service="payments-api"} > (3 * 0.001)) without (window)
            and
            max(slo:sli_error:ratio_rate2h{service="payments-api"} > (3 * 0.001)) without (window)
          )
        labels:
          severity: ticket
          service: payments-api
          slo: payments-api-availability
        annotations:
          summary: "payments-api availability is slowly burning its error budget"
          runbook_url: "https://runbooks.example.com/slo/payments-api"
          dashboard_url: "https://grafana.example.com/d/slo/payments-api"
```

规则文件用 `promtool check rules rules.yml` 检查语法，用 `promtool test rules test.yml` 对输入序列测试触发与不触发。“短暂闪一下错误又消失的序列不响”这类回归测试放进 CI，改窗口或阈值时就有安全保障。

### 3.4 `for`、`keep_firing_for`、组 `limit`、`query_offset`

- **`for`**：Burn Rate 告警已经用长短窗口和 `and` 表达了持续性，通常不再加 `for`。正如 2.1 节所说，`for` 会不管故障多严重都拖慢检测。
- **`keep_firing_for`**：条件消失后还让告警继续触发一段时间，适合防止抖动或数据缺失造成的假恢复；但它会推迟恢复，Burn Rate 告警本身靠短窗口已经能快速恢复，所以只在确实需要时使用。
- **组 `limit`**：规则组能产生的告警和序列数量上限（0 为不限）。超出时该规则产生的序列和告警全部丢弃，并记为评估错误。给标签基数很大的表达式加上它，可能让告警整批消失，要谨慎。
- **`query_offset`**：把规则评估时间往前偏移一段时间，减少接收 remote write 的 Prometheus 这类指标比评估时间晚到的环境里的空结果。

### 3.5 Prometheus 3.17.0 与 LTS 3.13.7 的变化

| 变更 | PR | 对运维的影响 |
|---|---|---|
| 从 `Alert.Labels`、`ALERTS`、`ALERTS_FOR_STATE` 中移除保留标签 `__type__`、`__unit__` | #20407 | 即使在告警规则或组 `labels` 中显式设置也会被去掉。之前用它做路由或模板的，要换别的标签 |
| 记录规则新增 `metadata` 块（`help`、`type`、`unit`） | #20243 | 给记录序列附元数据。与 `--enable-feature=auto-recording-metadata`（#20274）一起用会自动推断类型和单位，需要 `metadata-wal-records` 或 `type-and-unit-labels` |
| `metadata-default-time-range` 参数 | #20308 | series、label、search API 省略起止时间时套用默认范围并返回警告 |
| OTLP 的 `otlp-deltatocumulative` 弃用，改用 `otlp-native-delta-ingestion` | #19950 | 使用 OTLP delta 采集配置的，改参数名 |
| `__meta_kubernetes_service_loadbalancer_ip` 弃用，改用 `__meta_kubernetes_service_loadbalancer_ips` | #20411 | 3.17.0 又只从 `spec.loadBalancerIP` 填充旧标签，计划在 4.0 删除 |
| `metadata-relabeling` 参数允许重标 `__type__`、`__unit__`、`__help__` | #20101 | 如果已经在 `metric_relabel_configs` 中把这些名字当临时标签用，行为会变。`__type__` 的静态 `replacement` 值只允许已知的 OpenMetrics 类型 |
| 安全：Go 1.26.10（CVE-2026-111943）、`golang.org/x/net` v0.62.0、`/graph` 重定向开放重定向修复 | #20156 #20211 #20055 | 升到 3.17.0，或在 LTS 3.13.7 上拿到补丁 |

LTS 策略是这样的：Prometheus 3.13 于 2026-07-01 发布，支持到 2027-07-31，只接收精选修复——CVSS 7.0 及以上的高危问题和工具链更新。3.13.7（2026-12-09）给按架构构建的容器镜像加了 `--platform`（#19437）。需要新功能（3.17 的 `metadata` 块、标签清理）就选 3.17.0，想尽量少变动就选 3.13.7，但新功能只会进 3.17 线。Pod 重启期间指标空档与告警恢复叠加的问题，可以接着看 [Kubernetes Probe 与资源配置设计](/zh/posts/k8s-probes-and-resources-design/)和 [Graceful Shutdown 设计](/zh/posts/graceful-shutdown-design/)。

## 4. Sloth v0.16.0 与 OpenSLO —— 把 SLO 写成代码

### 4.1 手写规则的维护成本

一个 SLO 需要 8 条窗口记录规则、7 条元记录规则和 2 条告警规则（Page、Ticket）。十个服务就是约 170 条规则。漏掉一个窗口、某个服务的 `0.001` 忘了改还留着 `0.0001`、少了 `sloth_window`，这些错误都出在手工维护上。Sloth 是生成器：把 SLO 写成 YAML 规格，它就会确定性地重建这一整套规则。它默认遵循 Google SRE 的 Multi-Window Multi-Burn-Rate 方法，并可用 SLI、SLO 插件复用计算式。

### 4.2 Sloth 规格与生成结果

`prometheus/v1` 规格的最小例子如下。实际规格里，`error_query` 和 `total_query` 的窗口长度位置要放 Sloth 按窗口替换的模板变量，这样一次就会生成 5m、30m、1h、2h、6h、1d、3d、30d 八个窗口的记录规则。下面为了易读写成 `[5m]`。

```yaml
version: "prometheus/v1"
service: "payments-api"
labels:
  team: "payments"
slos:
  - name: "availability"
    objective: 99.9
    description: "Successful HTTP responses for payments-api."
    sli:
      events:
        error_query: sum(rate(http_requests_total{service="payments-api", status=~"5.."}[5m]))
        total_query: sum(rate(http_requests_total{service="payments-api"}[5m]))
    alerting:
      name: PaymentsApiAvailabilityBurn
      page_alert:
        labels:
          severity: page
      ticket_alert:
        labels:
          severity: ticket
```

```bash
sloth generate -i payments-slo.yml -o payments-slo-rules.yml
sloth validate --input ./slos
```

生成结果是 `sloth-slo-sli-recordings-<service>-<slo>`、`sloth-slo-meta-recordings-...`、`sloth-slo-alerts-...` 三个规则组。

- **SLI 记录规则**：从 `slo:sli_error:ratio_rate5m` 到 `slo:sli_error:ratio_rate30d`（28 天 SLO 为 `4w`），标签为 `sloth_id`、`sloth_service`、`sloth_slo`、`sloth_window`。
- **元记录规则**：`slo:objective:ratio`、`slo:error_budget:ratio`、`slo:current_burn_rate:ratio`、`slo:period_burn_rate:ratio`、`slo:period_error_budget_remaining:ratio`、`sloth_slo_info` 等 7 条。
- **告警规则**：按 `alerting.name` 指定的名字生成 Page 和 Ticket 两条规则，两者共用同一个 `alertname`，靠 `sloth_severity`（`page` 或 `ticket`）区分。Page 规则用 `or` 合并快速（短+长）与慢速（短+长）两对，每一对里两边窗口先用 `max(...) without (sloth_window)` 再用 `and` 匹配。

30 天 SLO 的内置窗口为：Page 快速 2%·5m·1h、Page 慢速 5%·30m·6h、Ticket 快速 10%·2h·1d、Ticket 慢速 10%·6h·3d；另外内置了 28 天窗口。同样是预算百分比，周期变短，Burn Rate 系数也会变：28 天时 `0.02 × 28 天 ÷ 1h = 13.44`、`0.10 × 28 天 ÷ 1d = 2.8`，也就是 30 天的 14.4、6、3、1 变成 13.44、5.6、2.8、0.93。改 SLO 周期不用手改窗口和系数，这是生成器的优势。

### 4.3 Kubernetes 模式与 K8s transformer plugin

在 Kubernetes 里，同一个规格写成 `apiVersion: sloth.slok.dev/v1`、`kind: PrometheusServiceLevel` 自定义资源，由 Sloth 控制器转成 Prometheus Operator 的 `PrometheusRule`。v0.16.0 增加了 **K8s transformer plugin**：默认插件 `sloth.dev/k8stransform/prom-operator-prometheus-rule/v1` 输出 PrometheusRule，用 `--k8s-transform-plugin-id` 和 `--plugins-path` 选择其他插件，就可以输出 ConfigMap、VictoriaMetrics 的 `VMRule`、Google Managed Prometheus 规则，或多个自定义资源。

不过控制器的 reconcile 是**加法式（additive）**的：每次都会创建和更新，但不会删除以前创建的对象。插件输出的名字或数量一旦变化，就可能留下孤立对象。如果环境要求 Argo CD、Flux 这类 GitOps 工具管理 pruning，用 Sloth 的 CLI 生成模式、让 GitOps 拥有生成的 YAML 会更干净。

### 4.4 OpenSLO v1alpha、校验与 UI

Sloth 也支持 OpenSLO `v1alpha` 规格，但限制很明确：SLO 周期只支持 30 天，目标只支持 ratio 指标，查询只支持 Prometheus/PromQL；Sloth 特有功能（自定义标签、详细告警设置、SLI 插件、Kubernetes 模式）在 OpenSLO 规格里不可用。如果没有统一到 OpenSLO 的计划，默认的 `prometheus/v1` 或 Kubernetes 规格功能更完整。

`sloth validate` 会递归发现输入目录、走一遍生成流程然后丢弃结果；v0.16.0 起还会检查重复 SLO（用 `--ignore-slo-duplicates` 关闭），适合放在 CI 里快速反馈。v0.16.0 还新增了 `sloth server` 命令提供的 Web UI，能搜索服务和 SLO，并查看每个 SLO 的告警状态、SLI 图表和周期预算消耗图表。但 Sloth 只生成规则，**Alertmanager 的路由、抑制、运行手册和值班轮换它都不管**，这部分要在第 5 章自己设计。

## 5. Alertmanager 0.35.1 的路由、分组、抑制与静默

### 5.1 职责与高可用

Alertmanager 负责对 Prometheus 发来的告警去重、分组、路由、静默（silence）和抑制（inhibition），再发给配置好的接收方（PagerDuty、Slack、邮件、Webhook 等）。高可用部署时每个实例都独立接收告警，gossip 只复制**静默和通知（notification）状态**，活动告警本身不复制。因此要在 Prometheus 的 `alerting.alertmanagers` 里列出所有 Alertmanager 实例，让每个实例都收到相同告警；即使告警重复，集群也会协调成只发一次通知。

### 5.2 路由树与继承规则

路由是一棵树。最顶层的 `root` 路由不能有 matcher（它接收所有告警），子路由按顺序检查，在第一个匹配处停下；设了 `continue: true` 则匹配后继续检查兄弟路由。matcher 用 `matchers` 列表（`=`、`!=`、`=~`、`!~`），取代旧的 `match`/`match_re`。

| 设置 | 向子路由的继承 |
|---|---|
| `receiver`、`group_by`、`group_wait`、`group_interval`、`repeat_interval` | 继承（子路由设置则覆盖） |
| `labels` | 父到子**合并**（按 key 覆盖） |
| `mute_time_intervals`、`active_time_intervals` | **不继承**。子路由没写就是没有时间限制 |
| `matchers` | 每个节点各自检查，root 必须为空 |

`mute_time_intervals` 不继承这一点在实战中经常踩坑。如果在父路由挂上夜间静默、以为子路由也会安静，子路由在夜里照样会响。静默时段要写在**各条叶子路由**上，同时记住 root 上不能设置 `mute_time_intervals` 或 `active_time_intervals`。

```yaml
route:
  receiver: slack-triage
  group_by: [alertname, service, cluster]
  group_wait: 30s
  group_interval: 5m
  repeat_interval: 4h
  routes:
    - matchers:
        - severity="page"
      receiver: pagerduty-pages
      group_wait: 10s
      group_interval: 2m
      repeat_interval: 1h
    - matchers:
        - severity="ticket"
      receiver: slack-tickets
      group_by: [service, slo]
      group_interval: 30m
      repeat_interval: 12h
      routes:
        - matchers:
            - service="payments-api"
          receiver: jira-payments
          mute_time_intervals: [off-hours]
    - matchers:
        - alertname="Watchdog"
      receiver: deadmans-switch
      group_wait: 10s
      group_interval: 1m
      repeat_interval: 5m

time_intervals:
  - name: off-hours
    time_intervals:
      - times:
          - start_time: "20:00"
            end_time: "08:00"
        weekdays: ["monday:sunday"]
        location: Asia/Seoul
```

`group_by` 只写一个 `'...'` 会完全关闭分组、逐条转发告警，只在告警量极少或上游系统自己做分组时使用。`time_intervals` 省略 `location` 时按 **UTC** 解释，所以韩国时间的夜间静默一定要写 `location: Asia/Seoul`。时间范围包含起点、不包含终点；星期范围两端都包含。0.35.0 起还支持像 `friday:monday` 这样跨周回绕的星期范围。

```mermaid
flowchart TD
  R["root route<br/>group_by: alertname, service, cluster<br/>group_wait 30s · group_interval 5m · repeat_interval 4h"]
  R -->|"severity=page"| P["pagerduty-pages 接收方<br/>group_wait 10s<br/>repeat_interval 1h"]
  R -->|"severity=ticket"| T["slack-tickets 接收方<br/>group_by: service, slo<br/>repeat_interval 12h"]
  T -->|"service=payments-api"| TJ["jira-payments 接收方<br/>mute_time_intervals<br/>off-hours"]
  R -->|"alertname=Watchdog"| W["deadmans-switch 接收方<br/>group_interval 1m · repeat_interval 5m"]
  R -->|"其他"| D["slack-triage 默认接收方"]
```

### 5.3 分组时间：`group_wait`、`group_interval`、`repeat_interval`

默认值是 `group_wait: 30s`、`group_interval: 5m`、`repeat_interval: 4h`。

- **`group_wait`（30s）**：新分组的第一条通知发出前，给其他规则组、其他 Prometheus 和用于抑制的 source 告警留出到达时间。等待期间告警恢复则不发送。调短可以让第一条通知更快，但本该被抑制的告警可能先发出去。Page 路由常缩到 10 秒左右。
- **`group_interval`（5m）**：`group_wait` 结束后开始的重复计时器。每个周期检查是否有新触发或已恢复的告警，有则发通知；没有则看 `repeat_interval` 是否已到。这个值同时是**通知流水线的 context timeout**：发送耗时超过 `group_interval`，通知会被取消。设得太短，发往慢接收方（如响应慢的 Webhook）的通知就会失败。
- **`repeat_interval`（4h）**：重复发送同一内容的间隔。每个 `group_interval` 检查一次，所以要设成 `group_interval` 的倍数，不是倍数会向上取整到下一个倍数。若比 `--data.retention` 还长，则会在数据保留期结束时重发。

Page 路由把 `repeat_interval` 设短些（1 小时上下），Ticket 路由设 12～24 小时。`group_by` 是防止告警风暴的关键：比如集群故障时按 `[alertname, service, cluster]` 把每个实例的告警合并成一条通知，里面仍列出受影响的实例。

### 5.4 抑制（Inhibition）与 `equal` 标签陷阱

抑制是：当某个 source 告警正在触发时，不发与之相关的 target 告警。例如 `ClusterDown` 在响时，同一集群里的其他 page、ticket 告警都不发。

```yaml
inhibit_rules:
  - name: cluster-down
    source_matchers:
      - alertname="ClusterDown"
    target_matchers:
      - severity=~"page|ticket"
    equal: [cluster]
  - name: node-down
    source_matchers:
      - alertname="NodeDown"
    target_matchers:
      - alertname=~"Pod.*"
    equal: [cluster, node]
```

```mermaid
flowchart TB
  S1["source · ClusterDown<br/>cluster=prod-a"] -->|"equal: cluster"| T1["target · 同集群的<br/>page · ticket 告警"]
  S2["source · NodeDown<br/>cluster=prod-a<br/>node=ip-10-0-1-7"] -->|"equal: cluster, node"| T2["target · 该节点上的<br/>Pod 告警"]
```

必须理解 `equal` 的准确含义，才不会出现意外的抑制。

- **不存在的标签等同于空字符串。** `equal` 里的 `node` 在 source 和 target 上都不存在时，因为“两边都没有”而算相等，规则就会生效。如果 `equal` 里的标签两边全都缺失，实际上会抑制所有 target。`equal` 只放两边都确实存在的标签；反过来，一边有值一边缺失则不相等，不会抑制。
- **同时匹配两边的告警不会抑制自己。** 同时满足 source 和 target matcher 的告警，不会被同样条件的其他告警（包括自己）抑制。但设计时让 source 和 target 不重叠，推理起来更简单。
- **给规则起名字会产生按规则粒度的指标。** 允许重名，但会让每个名字的抑制指标混在一起，所以每条规则给唯一 `name`。
- **抑制只是不发通知，不会删掉告警。** source 恢复后，被抑制的告警会在下一个分组周期发出去。

### 5.5 Silence 与 mute/active time interval

Silence 是通过 UI、API 或 `amtool silence add` 创建的一次性静默，一定有到期时间；`mute_time_intervals` 是写在配置里的周期静默。两者都会停止通知，但被 mute 的路由仍然正常执行路由匹配——被 mute 的路由一旦以 `continue: false` 匹配结束，告警不会流向后边的路由。所以静默要放在叶子路由上，或者把 `continue` 设计进去。

检修、发布这类计划内工作，用带注释和到期时间的 silence，做完就删。像“每周日清晨”这种周期静默，写进配置的 `mute_time_intervals` 和 `time_intervals`，更容易追溯。

### 5.6 Alertmanager 0.35.x 与 0.34.2 的变化

| 版本 | 日期 | 变更 | 对运维的影响 |
|---|---|---|---|
| 0.35.1 | 2026-11-24 | HTTP 服务器 idle timeout 从 90 秒提高到 6 分钟（#5744） | 避免服务器比 Prometheus 的 5 分钟客户端 idle timeout 更早关闭 keep-alive 连接导致告警 POST 失败 |
| 0.35.0 | 2026-11-09 | `auto-gomemlimit` 功能开关提升为 `--auto-gomemlimit` 参数（#5464） | 破坏性变更：移除了 `--enable-feature=auto-gomemlimit`。默认关闭，在容器内存 limit 环境启用 `--auto-gomemlimit` 会自动设置 GOMEMLIMIT。另有 `--auto-gomemlimit.ratio`、`--auto-gomemlimit.refresh-interval`（为 0 时只在启动时检测一次，适合 VPA 这类 limit 会变化的环境） |
| 0.35.0 | 2026-11-09 | 其他功能 | distroless 镜像、实验性 ConnectRPC API（`/api/`）、`/ui/` 上的全新 Mantine UI、模板函数 `addDuration`、Telegram `timeout`、Slack 线程回复（`post_updates_to_thread`）、可回绕的星期范围（`friday:monday`） |
| 0.34.2 | 2026-10-29 | 默认不再发送 CORS 头（#5664） | 对 `api/v2` 的跨源请求被拒绝。若有浏览器调用 Alertmanager API 的内部工具，要用 `--web.cors.origin` 指定匹配完整 origin 的正则 |

改完配置后用 `amtool check-config alertmanager.yml` 检查语法，用 `amtool config routes test --config.file=alertmanager.yml --tree service=payments-api severity=page` 预览路由去向。路由与抑制光靠肉眼很难读，把这两条命令放进 CI 或变更流程里更稳妥。

## 6. 值班运维与实战检查清单

### 6.1 Watchdog —— 告警流水线的 Dead Man's Switch

SLO 规则写得再好，只要 Prometheus 挂了、规则评估停了或 Alertmanager 路由配错了，告警就会悄无声息。为了区分“没有告警”和“一切正常”，要放一条永远在触发的 Watchdog 告警。

```yaml
groups:
  - name: deadman
    rules:
      - alert: Watchdog
        expr: vector(1)
        labels:
          severity: none
        annotations:
          summary: "Alert pipeline heartbeat"
```

Watchdog 设为 `severity: none`，在 Alertmanager 里发往外部 dead man's switch（收不到心跳就叫人的服务，例如 PagerDuty 心跳、Healthchecks 之类的监控服务）。用较短的周期反复发送——`group_wait: 10s`、`group_interval: 1m`、`repeat_interval: 5m`——规定时间内没收到心跳，外部服务就会叫人。要确认抑制规则的 `target_matchers` 排除了 Watchdog（例如 `severity=~"page|ticket"`），并且不要在 Watchdog 路由上挂 `mute_time_intervals`。

再配两条辅助规则更完整。

- **规则评估失败**：用 `rate(prometheus_rule_group_iterations_missed_total[10m]) > 0` 之类的规则监控评估跳过。
- **无数据监控**：关键指标消失时，用 `absent_over_time(up{job="payments-api"}[10m])` 这类规则或外部合成探针接住。

### 6.2 告警文案、运行手册与仪表盘

好的告警要让收到的人在 30 秒内知道该做什么，这些信息写在 label 和 annotations 里。

- **label**：只放用于路由、取值少而稳定的标签，如 `severity`、`team`、`service`、`slo`、`cluster`。请求 ID、用户 ID 这类高基数取值绝不能放进告警标签。
- **annotations**：放 `summary`（一行摘要）、`description`（影响与范围）、`runbook_url`、`dashboard_url`。Prometheus 告警模板可以引用 `$labels`、`$value` 以及配置中的外部标签 `$externalLabels`，同一段文案可以按服务自动填充。
- **运行手册**：按“先查什么 → 回滚什么 → 通知谁”来写，例如先回滚最近一次发布，再放宽限流，再查依赖状态。延迟 SLI 告警时也要看超时和连接池配置（[超时与连接池设计](/zh/posts/timeout-and-connection-pool-design/)）。依赖故障扩散时，熔断器的行为会影响告警何时恢复，把 [Circuit Breaker 与 Retry 设计](/zh/posts/circuit-breaker-and-retry-design/)里的配置链进运行手册。
- **仪表盘**：把 SLO 达成率、剩余错误预算、当前与周期 Burn Rate、各窗口错误率放在一屏。Sloth 的元指标（`slo:current_burn_rate:ratio`、`slo:period_error_budget_remaining:ratio`）可以直接做成面板。

### 6.3 值班运营与告警疲劳复盘

告警体系不是一次搭完就结束，要持续精简。每月（或每个迭代）看这些：

- **每班 Page 数量**和**可处理的比例**。收到 Page 却什么也没做、或者只是重复确认同一件事，那它就不该是 Page，或者应该删除。
- **发送通知最多的前十名规则**。特别是没有 `for`、用原因指标响铃的规则，要把它们改成症状指标。
- **从未响过的规则**。往往是阈值太松，或者表达式写错只返回空向量；要结合 `ALERTS` 历史和规则评估错误一起看。
- **抑制与分组质量**。大的故障时通知合并成了几条，抑制有没有挡住不该挡的告警。

错误预算策略也要公开。预算用完的服务暂停新功能发布，集中做可靠性工作（稳定性修复、补充测试、改进运行手册）。复盘（postmortem）的后续事项要落到告警、运行手册或 SLO 的修订上，并记录谁在什么时候改了什么。

### 6.4 上线前检查清单

- [ ] SLI 按“好事件 ÷ 有效事件”定义成比率，延迟用的是阈值内完成的比例而不是平均值。
- [ ] 算并行文了 SLO 目标、周期（28 天或 30 天滚动）和错误预算，且 SLO 严于 SLA。
- [ ] 按团队 Page 负担选定了 Page 快慢、Ticket 快慢四个窗口，短窗口取长窗口的 1/12。
- [ ] 8 个窗口的记录规则按 `level:metric:operations` 命名并用相同的 `by (...)` 聚合，处理了分母为零和低流量（最小流量护栏）。
- [ ] 告警表达式用 `without (window)` 去掉 `window` 标签让 `and` 能匹配，`14.4 * 0.001` 里的允许错误率按每个 SLO 填对。
- [ ] 把 `promtool check rules`、`promtool test rules` 放进 CI，覆盖触发、不触发和空向量。
- [ ] Prometheus 为 3.17.0 或 LTS 3.13.7，并检查了使用保留标签 `__type__`、`__unit__` 的规则和模板。
- [ ] SLO 已用 Sloth v0.16.0 规格代码化，`sloth validate` 进了 CI；若用 K8s 控制器模式，已确定孤立对象清理（GitOps）方案。
- [ ] Alertmanager 路由分成 Page、Ticket、Watchdog 和默认接收方，Page 的 `group_wait` 较短、Ticket 的 `repeat_interval` 较长。
- [ ] 确认 `mute_time_intervals` 不继承并分别写在叶子路由上，`time_intervals` 里写明 `location: Asia/Seoul`。
- [ ] 抑制规则的 `equal` 标签在 source 和 target 两边都存在，两边 matcher 不重叠，且 Watchdog 不在抑制和静默范围内。
- [ ] Watchdog 发往外部 dead man's switch，`amtool check-config`、`amtool config routes test` 和每月告警疲劳复盘已纳入运维流程。

---

SLO 告警的核心，是“什么时候叫人”不靠感觉，而靠预算的消耗速度。把 Google SRE Workbook 的四个窗口作为默认值，用 Prometheus 3.17 的记录与告警规则计算 Burn Rate，用 Sloth v0.16.0 把 SLO 规格当作代码维护，再用 Alertmanager 0.35.1 的路由、分组与抑制只把真正需要人处理的告警送达。再加上一个 Watchdog 看住告警流水线悄无声息死掉的情况，才能真正相信“没有告警”就是“一切正常”。
