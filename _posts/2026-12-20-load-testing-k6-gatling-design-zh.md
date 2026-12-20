---
layout: post
title: "负载测试实战设计：k6 与 Gatling 对比、Open/Closed 模型与 Coordinated Omission"
summary: "以 k6 v2.4.0 与 Gatling 3.17.0 为基准，梳理 Open、Closed、Hybrid 模型、Coordinated Omission、SLO 与阈值设计、瓶颈诊断以及 CI 自动化。"
image: /img/og/load-testing-k6-gatling-design-zh.png
image_alt: "负载测试实战设计：k6 与 Gatling 对比、Open/Closed 模型与 Coordinated Omission"
category: 开发
lang: zh
ref: load-testing-k6-gatling-design
permalink: /zh/posts/load-testing-k6-gatling-design/
---

<dl class="facts">
  <div><dt>k6</dt><dd>v2.4.0</dd></div>
  <div><dt>Gatling</dt><dd>3.17.0</dd></div>
  <div><dt>推荐模型</dt><dd>Open</dd></div>
  <div><dt>SLO 基准</dt><dd>p95·p99</dd></div>
</dl>

## 负载测试为什么会说谎

一份好的负载测试结果，说的不是“每秒处理了多少请求”，而是**在什么条件下出现了多少延迟，以及它是否仍在用户 SLO 之内**。但很多团队先选工具、再跑脚本，看到“p99 80ms，非常好”的摘要就上线了。到了流量高峰，真实用户的响应却是 8 秒。这种错觉很大一部分不是工具缺陷，而是**测量模型的选择**造成的。

本文以 2026 年 12 月的最新基准——**Grafana k6 v2.4.0**（2026-11-12）与 **Gatling 3.17.0**（2026-12-15）——为主线，分六个部分整理：负载测试为何失真、脚本怎么写、如何观测，以及如何接入 CI/CD。

1. 负载测试为什么会说谎 —— Coordinated Omission 与 Open、Closed、Hybrid 模型
2. 六种测试类型与 SLO 设计
3. Grafana k6 v2.4.0 实战脚本
4. Gatling 3.17 与 3.16 —— Java SDK 与 k6 对比
5. 指标观测与瓶颈诊断
6. CI/CD 自动化与上线前检查清单

超时与连接池容量规划可参考[《超时与连接池实战设计》](/zh/posts/timeout-and-connection-pool-design/)，重试风暴与故障传播可参考[《断路器与重试实战设计》](/zh/posts/circuit-breaker-and-retry-design/)，其中的原则在这里同样适用。

## 1. 负载测试为什么会说谎 —— Coordinated Omission 与 Open、Closed、Hybrid

### 1.1 Closed 模型会把慢的时段整个抹掉

大多数入门级负载测试都是 **Closed 模型**：10 个虚拟用户（VU）各发一个请求，**必须等响应回来**才发下一个，同时在途的请求数固定不变。

在这种模型下，服务器一卡住，加压端也**跟着停**。一个目标 100 RPS、响应时间 100ms 的测试，10 个 VU 就够了。现在假设服务器整整卡住 5 秒。

- 10 个 VU 各发一个请求后一起等 5 秒，最终只记录下 **10 个 5 秒的样本**。
- 而正常运行时这 5 秒内本应到达的请求有 500 个。这 500 个请求根本**没有被发出**，直接从测量中消失。
- 在一个 60 秒、约 6,000 个请求的测试里，5 秒卡顿只占约 0.16%：p99 仍停留在 100ms 量级，只有 p99.9 才露出那 5 秒。

这就是 Gil Tene 命名的 **Coordinated Omission（协调遗漏）**。测量工具会顺着服务器的延迟降低到达率，卡顿越长，它在样本中占的比例反而越小。服务器卡 10 秒时，p99 甚至会显得更好看。

解决办法有两个。第一是用 **Open 模型**加压，把到达时刻与响应时间分开（1.2 节）。第二是校正已经采到的样本：HdrHistogram 用 `recordValue()` 记录真实耗时 `endOfOperation - intendedStart`，要补齐被遗漏的请求，则用 `recordValueWithExpectedInterval(value, expectedInterval)` 按预期到达间隔补入样本。k6 与 Gatling 都提供 Open 模型执行器，所以可以在工具层面直接消除遗漏。

### 1.2 Open 模型承诺的是到达率

**Open 模型**不理会服务器状态，按“每秒 N 个”把请求送达。服务器变慢时，请求数量不会减少，而是在途请求越堆越多，延迟和失败如实记录。这更接近真实用户流量。

到达率与并发请求数的关系由利特尔法则给出。

```
并发请求数 = 到达率(RPS) × 平均响应时间(秒)
```

例如 300 RPS、p95 响应时间 800ms 时，稳态并发为 300 × 0.8 = 240。如果响应时间恶化到 3 秒，要维持同样的 300 RPS 就需要 900 个并发请求。因此 Open 模型必须预留足够宽松的 VU 池来吸收这部分增长。池子不够时请求发不出去，**dropped iterations** 就会累积（3.4 节）。

### 1.3 Hybrid 模型 —— 用户旅程在响应之后才进入下一步

真实用户会依次发送多个请求：登录 → 浏览商品 → 加购 → 下单。到达（新用户登录）应当是 Open 的，但单个用户的下一步必须等上一步响应回来。这种**到达为 Open、每个用户的步骤在响应后推进**的方式就是 Hybrid 模型。

在 k6 中，只要在 Open 执行器（`ramping-arrival-rate`）的一个 iteration 里顺序放多个 HTTP 调用，就自然形成了 Hybrid。在 Gatling 中可以**分别**定义 Open 配置的场景与 Closed 配置的场景；如果两类人群需要交换数据，3.16 的 shared queues 就是它们之间的桥梁。

### 1.4 选择测量模型

```mermaid
flowchart TD
  A["您了解流量的到达模式吗？"] -->|"了解，知道每秒到达率"| B["只测单个请求的延迟吗？"]
  A -->|"不了解，只知道并发用户数"| C["并发用户数才是真正的约束吗？（工作线程池、呼叫中心）"]
  B -->|"是"| D["Open 模型（constant/ramping-arrival-rate）"]
  B -->|"否，是多步骤用户旅程"| E["Hybrid 模型（Open 到达 + 响应后进入下一步）"]
  C -->|"是"| F["Closed 模型（constant/ramping-vus）"]
  C -->|"否，多为公开 API"| D
```

| 模型 | 控制的对象 | 服务器停顿时记录什么 | 典型执行器 | 适用场景 |
|---|---|---|---|---|
| Closed | 并发 VU 数 | 被遗漏（延迟被低估） | k6 `constant-vus`/`ramping-vus`，Gatling `injectClosed` | 固定工作池、内部批量调用 |
| Open | 每秒到达数 | 如实记录 | k6 `constant-arrival-rate`/`ramping-arrival-rate`，Gatling `injectOpen` | 公开 API、有流量预测的服务 |
| Hybrid | 到达（Open）+ 顺序步骤 | 记为旅程延迟 | k6 Open 执行器的多步 iteration，Gatling Open 场景 + 分组 | 登录、下单等多步骤旅程 |

## 2. 六种测试类型与 SLO 设计

### 2.1 六种测试类型

| 类型 | 目的 | 负载形态 | 结束与通过标准 | 工具映射示例 |
|---|---|---|---|---|
| Smoke | 验证脚本、环境、鉴权可用 | 1~5 VU，1~2 分钟 | 零错误，所有 check 通过 | k6 小量 `constant-vus`，Gatling `atOnceUsers(2)` |
| Load | 目标流量下是否满足 SLO | 预期峰值的 100%，30~60 分钟 | p95、p99、错误率、吞吐量 SLO 通过 | k6 `ramping-arrival-rate` + 保持阶段 |
| Stress | 找极限与劣化形态 | 阶梯式升到目标的 150~300% | SLO 在哪一点失守，如何恢复或崩溃 | 阶梯到达率，Gatling `incrementUsersPerSec` |
| Soak（Endurance） | 长时间运行排查泄漏与资源耗尽 | 目标的 70~80%，2~24 小时 | 延迟趋势平稳，内存、连接、GC 正常 | 低到达率长时间运行 |
| Spike | 应对瞬间激增 | 数秒内激增 3~10 倍后回落 | 激增期间 5xx 与超时上限、恢复时间 | k6 短 stage `ramping-arrival-rate`，Gatling `stressPeakUsers` |
| Breakpoint | 摸清最大吞吐量 | 缓慢持续上升直到中止条件 | 吞吐不再上升或错误骤增的拐点 | 长 ramp，用 `abortOnFail` 保护 |

通常按 **Smoke → Load → Stress → Soak → Spike** 的顺序扩展。Breakpoint 则单独运行，用于容量规划，例如确定[《Kubernetes 自动扩缩容实战设计》](/zh/posts/k8s-autoscaling-hpa-keda-karpenter-design/)中的 HPA 目标值。

### 2.2 把 SLO 变成测试的通过标准

SLO 不能写成一句话，而必须写成**数字与聚合方式**。

- **延迟**：以 p95、p99 为主，平均值只作参考，因为用户体验是在尾部崩掉的。p99.9 与最大值能在 Open 模型下抓住停顿、重启这类罕见事件。
- **错误率**：HTTP 5xx 与网络错误的比例。如果 429（限流）是预期行为，应单独作为指标（[《API Rate Limiting 实战设计》](/zh/posts/api-rate-limiting-design/)）。
- **吞吐量**：是否真正达到目标 RPS（`http_reqs` 的 count/rate），以及**被丢弃的请求数**（`dropped_iterations`）。
- **耐久性**：Soak 中比较最后 10 分钟与最初 10 分钟的 p95，看是否显著变差。

SLO 必须接入**自动判定通过与否的阈值**。k6 用 `thresholds`，Gatling 从 3.17 起用 `slos(...)`。只有阈值失败时 CI 也失败，负载测试才是质量门禁，而不是文档。

### 2.3 测试数据与环境

- **数据准备**：预置登录账号、商品库存、幂等键等测试数据，每次运行都恢复到同一状态。缓存状态同样属于测试条件（[《Redis 缓存实战设计》](/zh/posts/redis-cache-design/)）。
- **流量模型**：从生产指标中提取 URL 与方法比例、思考时间、会话时长分布，写进场景。
- **隔离**：尽量在与生产同规格的预发环境运行。若只能共享环境，应提前告知压测时段，并隔离写请求。
- **预热**：JIT 编译、连接池、缓存填满之前的区间不计入测量。JVM 服务还要同时观察[《JVM 内存与 GC 调优实战设计》](/zh/posts/jvm-gc-memory-tuning-design/)中的指标。

### 2.4 负载测试执行流程

```mermaid
sequenceDiagram
  participant CI as CI 运行器
  participant G as 加压端
  participant S as 目标服务
  participant M as 指标存储
  CI->>G: 执行 Smoke，验证脚本与鉴权
  G->>S: 小量请求
  S-->>G: 正常响应
  CI->>G: 执行 Load，升到目标到达率并保持
  loop 测量区间
    G->>S: 每秒到达 N 个请求
    S-->>G: 记录响应与延迟
    G->>M: 发送 k6 或 OpenTelemetry 指标
  end
  Note over CI,G: 阈值失败时以非零退出码让 CI 失败
  CI->>G: 运行 Stress 与 Spike 找极限
```

## 3. Grafana k6 v2.4.0 实战脚本

### 3.1 k6 v2.4.0 基准

**Grafana k6 v2.4.0** 于 2026-11-12 发布，在 v2.3.0（2026-09-21）之后加入了以下内容。

- **执行层级链路追踪（实验性）**：`--features=native-tracing --traces-output=otel=http://localhost:4318` 会把 `k6.run → scenario → vu → iteration` 的 span 发送到 OpenTelemetry，浏览器 span 也会挂在对应 iteration 之下。
- **WebCrypto Ed25519 与 X25519**：通过 WebCrypto API 进行签名、验证与密钥协商，支持密钥生成、导入导出以及 JWK。
- **调试日志凭据脱敏**：`--http-debug-redact`（或 `K6_HTTP_DEBUG_REDACT`）会遮蔽 `Authorization`、`Cookie`、`X-API-Key` 等请求头以及 gRPC 元数据。默认关闭，不遮蔽 URL 查询串和请求体。
- **结构化 gRPC 错误**：`grpc-status-details-bin` 的详情通过 `response.error.details` 暴露，脚本可以检查字段校验错误、重试信息等。
- **HTTP QUERY 方法**：新增 `http.query(url, body, params)` 便捷函数。
- **输出弃用**：内置的 `influxdb` 与 `experimental-prometheus-rw` 输出已被标记为**将在 k6 v3 移除**并打印弃用警告，官方建议迁移到 **`opentelemetry` 指标输出**。
- 升级时需注意 `browser_data_received` 改用 Chrome DevTools 上报的编码后传输大小，压缩响应下数值可能变化，应重新确认阈值。

另外，k6 同时维护 1.x 维护线（1.8.3，2026-11-13）与 2.x 最新线。新项目应以 2.4.0 为基准。

### 3.2 两类执行器 —— Open 与 Closed

| 类别 | 执行器 | 主要选项 | 特点 |
|---|---|---|---|
| Open | `constant-arrival-rate` | `rate`、`timeUnit`、`duration`、`preAllocatedVUs`、`maxVUs` | 恒定的 iteration 到达率 |
| Open | `ramping-arrival-rate` | `startRate`、`timeUnit`、`stages[{target,duration}]`、`preAllocatedVUs`、`maxVUs` | 分阶段调整到达率 |
| Closed | `constant-vus` | `vus`、`duration` | 固定 VU 数 |
| Closed | `ramping-vus` | `stages[{target,duration}]`、`startVUs` | 分阶段调整 VU 数 |
| Closed | `shared-iterations`、`per-vu-iterations` | `iterations`、`maxDuration` | 只执行固定次数 |

- Open 执行器的一次 iteration 可以顺序包含多个 HTTP 请求：到达按固定间隔，步骤在响应后推进，正好实现 1.3 节的 Hybrid。
- v2.0 已移除 `externally-controlled` 执行器，从外部调节 VU 的脚本需要迁移。
- `preAllocatedVUs` 是启动时预留的 VU，`maxVUs` 是可按需扩展的上限。用利特尔法则算出 `目标 RPS × p95 响应(秒)`，再留 1.5~3 倍余量。

### 3.3 实战脚本 —— 订单 API

```javascript
import http from 'k6/http';
import { check } from 'k6';
import { Trend, Rate } from 'k6/metrics';

const loginDuration = new Trend('login_duration', true);
const orderCreated = new Rate('order_created');

export const options = {
  scenarios: {
    // Open 模型：到达率每秒 20 -> 300，随后保持 10 分钟
    orders: {
      executor: 'ramping-arrival-rate',
      startRate: 20,
      timeUnit: '1s',
      preAllocatedVUs: 120,      // 300 RPS x 约 0.4 秒的余量
      maxVUs: 600,               // 延迟上升时最多吸收约 2 倍响应时间
      stages: [
        { target: 100, duration: '2m' },
        { target: 300, duration: '3m' },
        { target: 300, duration: '10m' },
        { target: 0, duration: '1m' },
      ],
    },
  },
  thresholds: {
    // 同一指标的多条阈值必须放在同一个数组里
    http_req_duration: [
      { threshold: 'p(95)<800', abortOnFail: true, delayAbortEval: '30s' },
      { threshold: 'p(99)<2000' },
    ],
    'http_req_duration{name:POST /orders}': ['p(95)<1200'],
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
    dropped_iterations: ['count<30'],
  },
};

export default function () {
  const base = __ENV.BASE_URL;
  const login = http.post(`${base}/auth/login`, JSON.stringify({
    email: __ENV.TEST_EMAIL, password: __ENV.TEST_PASSWORD,
  }), { headers: { 'Content-Type': 'application/json' }, tags: { name: 'POST /auth/login' } });
  loginDuration.add(login.timings.duration);
  check(login, { 'login 200': (r) => r.status === 200 });
  if (login.status !== 200) return;

  const token = login.json('accessToken');
  const res = http.post(`${base}/orders`, JSON.stringify({
    sku: 'SKU-1001', qty: 1, idempotencyKey: `${__VU}-${__ITER}`,
  }), {
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    tags: { name: 'POST /orders' },
  });
  const ok = check(res, { 'order 201': (r) => r.status === 201 });
  orderCreated.add(ok);
}
```

- 用 `tags: { name: ... }` 固定请求名，就能按端点设置 `http_req_duration{name:POST /orders}` 这样的阈值。带路径参数的 URL 必须固定标签名，否则标签基数会爆炸。
- 只开 `abortOnFail: true` 可能因最初几个样本就中断测试，用 `delayAbortEval: '30s'` 给早期数据留出积累时间。Grafana Cloud k6 每 60 秒评估一次阈值，因此中止最多可能延后 60 秒。
- `http_req_failed` 默认把 200~399 之外的响应和网络错误算作失败。如果把 409 这类正常业务响应排除在外，需要自定义 `responseCallback` 或单独的 Rate 指标。
- 在对象里重复写同一个指标键，由于 JavaScript 对象的特性**只会保留最后一个，前面的被静默忽略**。必须像上面那样合并成数组。

### 3.4 dropped_iterations 与 abort

`dropped_iterations` 是 Open 执行器在“此刻该发出的 iteration”没有空闲 VU 可用时丢弃的次数。按 k6 官方文档，原因有两类。

1. **配置不足**：测试一开始就出现，说明 `preAllocatedVUs`/`maxVUs` 太小。
2. **SUT 劣化**：中段开始增长，说明响应变慢、VU 被占用，这是**提示故障的指标**。

应当用阈值设定上限（`dropped_iterations: ['count<30']`）。不过 Prometheus remote write 存在已知问题（grafana/k6#5455，截至 2026 年 8 月仍未关闭）：丢包为 0 时根本不会发送 `k6_dropped_iterations_total` 时间序列。仪表盘需要把“无数据”当作 0，或用 `absence()`、默认 0 来处理。

```mermaid
flowchart TD
  A["ramping-arrival-rate 调度器"] -->|"计算 stage 目标到达率"| B["到达时刻请求开始一次 iteration"]
  B --> C{"有空闲的 VU 吗？"}
  C -->|"有"| D["执行 iteration：顺序发出多个 HTTP 请求"]
  D -->|"响应完成"| E["归还 VU，记录延迟与 check"]
  E --> B
  C -->|"没有，maxVUs 也已用尽"| F["dropped_iterations 增加"]
  F --> G{"是从测试开头就出现吗？"}
  G -->|"是"| H["增加 preAllocatedVUs 与 maxVUs"]
  G -->|"否，从中段开始增长"| I["排查 SUT 瓶颈：连接池耗尽、GC、CPU 节流"]
```

## 4. Gatling 3.17 与 3.16 —— Java SDK 与 k6 对比

### 4.1 从 3.16.0 到 3.17.0

- **Gatling 3.16.0**（2026-09-29）为虚拟用户之间的通信加入了 **shared queues**（`sharedQueue("name").put/take/poll/size`，`take` 可指定 `timeout`）、面向 JVM 的 **GraphQL SDK**（查询与变更、对 `data`/`errors`/`extensions` 的检查、错误策略、APQ、WebSocket 订阅）、从单个 PKCS#12 文件为每个 VU 提供客户端证书的 **mTLS 改进**、`setInSession`、增量计数器、`postCheck`，以及 `randomString`、`randomOneOf` EL 函数。3.16.1 补丁发布于 2026-11-16。
- **Gatling 3.17.0**（2026-12-15）让 **SLO 取代 assertion**：通过 `setUp(...).slos(...)` 声明延迟、错误率、吞吐量目标，未达成就让运行失败。原有的 `assertions` 标记为弃用但仍可运行，会按等价 SLO 评估并在日志中给出替换代码。此外还加入了按 VU 隔离序列的 `perUser` feeder、像浏览器 `fetch` 一样工作的 CORS 支持（`enableCors`）、遵循 RFC 9535 的 JsonPath，以及 `#{foo.default(bar)}` EL 函数。
- **运行环境**：JVM SDK 支持 Java、Kotlin、Scala 与 64 位 OpenJDK LTS 11~25，需要 Maven 3.6.3+ 或 Gradle 7.6+。JavaScript/TypeScript SDK 需要 Node.js 24+ LTS 与 npm 11+，协议只支持 HTTP（GraphQL SDK 也仅限 JVM）。
- **许可**：核心是 Apache 2.0，但默认的 HTML 报告模块基于非开源的 Highcharts（`gatling-highcharts`）。k6 使用 AGPL-3.0。如果公司有内部部署或嵌入政策，两者都要确认。

### 4.2 注入配置 —— 用 API 把 Open 与 Closed 分开

Gatling 把模型选择直接体现在 API 名称上。

- **Open** `injectOpen(...)`：`nothingFor`、`atOnceUsers`、`rampUsers(...).during(...)`、`constantUsersPerSec(r).during(d)`（`.randomized()` 让间隔随机）、`rampUsersPerSec(r1).to(r2).during(d)`、用于阶梯加压的 `incrementUsersPerSec(...)`、`stressPeakUsers(n).during(d)`。
- **Closed** `injectClosed(...)`：`constantConcurrentUsers(n).during(d)`、`rampConcurrentUsers(n1).to(n2).during(d)`、`incrementConcurrentUsers(...)`。

同一个场景的注入配置里不能混用 Open 与 Closed 步骤，混用会抛异常。可以把走用户旅程的人群放进 `injectOpen` 场景、把固定工作池人群放进 `injectClosed` 场景，一起注册到 `setUp`。如果两类人群需要传递 ID 等数据，3.16 的 shared queue 正好充当桥梁。

```java
import io.gatling.javaapi.core.*;
import io.gatling.javaapi.http.*;

import static io.gatling.javaapi.core.CoreDsl.*;
import static io.gatling.javaapi.http.HttpDsl.*;

public class OrderSimulation extends Simulation {
  HttpProtocolBuilder httpProtocol = http.baseUrl("https://staging.example.com");

  ScenarioBuilder shoppers = scenario("shoppers")
      .exec(http("Login").post("/auth/login").body(StringBody("...")).asJson()
          .check(jmesPath("accessToken").saveAs("token")))
      .pause(1, 3)
      .exec(http("Create order").post("/orders").asJson()
          .body(StringBody("{\"sku\":\"SKU-1001\",\"qty\":1}"))
          .header("Authorization", session -> "Bearer " + session.getString("token"))
          .check(status().is(201)));

  {
    setUp(
        shoppers.injectOpen(
            rampUsersPerSec(20).to(300).during(180),
            constantUsersPerSec(300).during(600))
            .protocols(httpProtocol)
    ).slos(
        slo.requests().responseTime().percentile(95.0).lt(800.0),
        slo.requests().responseTime().percentile(99.0).lt(2000.0),
        slo.requests().errorRatio().lt(1.0)
    );
  }
}
```

- `slo.requests()` 针对全部请求，`slo.forEachRequest()` 逐请求判断，`slo.group("Checkout")` 按分组。度量包括 `responseTime()`、`errorRatio()`、`throughput()` 等，条件用 `lt`/`lte`/`between` 收尾。响应时间统计可选 `percentile(95.0)`、`mean()`、`max()`。
- 3.17 之前的项目大概在写 `.assertions(global().responseTime().percentile(95.0).lt(800.0), ...)`。它仍然可用，但新测试应改用 SLO；CI 失败条件同样是退出码 1。

### 4.3 k6 与 Gatling 选择对比

| 项目 | Grafana k6 v2.4.0 | Gatling 3.17.0 |
|---|---|---|
| 脚本语言 | JavaScript（Go 引擎内的 Sobek） | Java、Kotlin、Scala 的 JVM SDK，JS/TS SDK（Node 24+，仅 HTTP），GraphQL SDK（JVM） |
| Open 执行器 | `constant-arrival-rate`、`ramping-arrival-rate` | `injectOpen` |
| Closed 执行器 | `constant-vus`、`ramping-vus`、iteration 执行器 | `injectClosed` |
| 通过/失败判定 | `thresholds`（长格式支持 `abortOnFail`） | `slos(...)`（3.17，assertion 已弃用） |
| 报告 | 文本摘要、`handleSummary()`、发往 Grafana/OTel | HTML 报告（Highcharts 模块）、Graphite、InfluxDB、OTel |
| 扩展 | xk6 扩展、浏览器模块、云端 | Enterprise（分布式运行）、Recorder、细粒度场景 DSL |
| 许可 | AGPL-3.0 | 核心 Apache 2.0，默认 HTML 报告模块为非 OSS |
| 适合的团队 | 熟悉 JS/TS，想在 CI 中轻量接入并用 Grafana 技术栈 | JVM 团队，需要复杂用户旅程与 HTML 报告 |

两者都明确提供了 Open 与 Closed 模型，因此**场景和阈值的质量**比工具差异更决定结果。加压端自身的瓶颈在两种工具上表现方式是一样的。

## 5. 指标观测与瓶颈诊断

### 5.1 Prometheus remote write 与 Native Histograms

k6 把结果送往长期存储和仪表盘的传统方式是 `experimental-prometheus-rw` 输出。它在 v2.4.0 中被弃用，并将在 v3 移除，新建设施建议使用 `opentelemetry` 输出。如果保留现有管道，要准确掌握这些环境变量。

| 变量 | 含义 | 注意事项 |
|---|---|---|
| `K6_PROMETHEUS_RW_SERVER_URL` | remote write 端点 | Prometheus 2.x 需要 `--web.enable-remote-write-receiver` |
| `K6_PROMETHEUS_RW_TREND_STATS` | 要导出的 Trend 统计（`p(95),p(99),min,max,avg,med`） | 与 Native Histogram 同时使用会冲突 |
| `K6_PROMETHEUS_RW_TREND_AS_NATIVE_HISTOGRAM` | 把 Trend 作为 Native Histogram 发送 | 设为 `true` 时百分位在存储端计算 |
| `K6_PROMETHEUS_RW_PUSH_INTERVAL` | 推送间隔，默认 **5 秒** | 很短的测试要确认末尾样本是否丢失 |
| `K6_PROMETHEUS_RW_STALE_MARKERS` | 发送时序的 stale 标记 | 清理测试结束后的图表断档 |
| `K6_PROMETHEUS_RW_SIGV4_TOKEN` | AWS 会话凭据签名（v2.4.0 新增） | 与区域、访问密钥配合使用 |

把 Trend 作为 Native Histogram 发送，就不必事先固定平均值或百分位，可以直接在 Prometheus 中用 `histogram_quantile` 计算任意 p95、p99，很适合观察 Open 模型的尾部分布。指标名会带 `k6_` 前缀和单位后缀，例如 `k6_http_req_duration_seconds`。

### 5.2 加压端瓶颈检查清单

负载测试失败时，首先要确认的是**“慢的是服务端，还是加压端”**。

- **临时端口耗尽**：Linux 默认 `ip_local_port_range`（32768~60999）约 2.8 万个。对单个目标每秒建立数千连接会堆积 `TIME_WAIT`，出现 `cannot assign requested address`。关闭 keep-alive 复用的 `--no-connection-reuse`、`--no-vu-connection-reuse` 会更快耗尽端口。
- **文件描述符上限**：`ulimit -n` 过低会导致套接字打不开，应设得比 VU 数 × 并发连接数更大。
- **CPU 与内存**：k6 每个 VU 都运行一个 JS 运行时，TLS、JSON 解析较多的脚本会先让加压端 CPU 饱和。如果服务端延迟平稳但 `dropped_iterations` 上升，或加压端 CPU 接近 100%，问题就在这一侧。
- **DNS、NAT 与带宽**：每个请求都做域名解析、云 NAT 网关的连接数与带宽上限、TLS 握手成本，都会在碰到服务端之前把测试搞坏。把加压端分散到多台机器，并从与目标应用不同的子网或网卡发出更安全。
- **确认方法**：在加压端用 `ss -s`、`netstat` 查看 `TIME_WAIT` 与 `ESTABLISHED` 数量，并用另一个套接字直接发少量请求做对比。把 k6 的 `vus`、`dropped_iterations` 与加压端 CPU 放到同一时间轴上。

### 5.3 SUT 侧瓶颈检查清单

- **CPU 节流**：容器撞上 CPU 上限时，即使 CPU 使用率看起来不高，`cpu.stat` 的 `nr_throttled`、`throttled_usec` 也会骤增。
- **连接池耗尽**：HikariCP 的 `pending`、`active` 打满并触发 `connectionTimeout`（默认 30 秒）时，应用线程还在，吞吐量却已经崩塌（[《超时与连接池实战设计》](/zh/posts/timeout-and-connection-pool-design/)）。
- **数据库锁与连接上限**：在更新同一行的场景里观察锁等待与 `max_connections` 超限。重试叠加时，确认[《断路器与重试实战设计》](/zh/posts/circuit-breaker-and-retry-design/)中的退避是否起到了作用。
- **GC 停顿**：Open 模型下只有 p99 跳升而 p95 正常，就要怀疑 GC pause 或 safepoint 停顿，用 GC 日志与 JFR 做时间对齐（[《JVM 内存与 GC 调优实战设计》](/zh/posts/jvm-gc-memory-tuning-design/)）。
- **自动扩缩容延迟**：确认 HPA、KEDA、Karpenter 启动新实例所需的数十秒到数分钟内，系统是否有足够余量承接流量（[《Kubernetes 自动扩缩容实战设计》](/zh/posts/k8s-autoscaling-hpa-keda-karpenter-design/)）。
- **部署与关停边界**：压测期间发布会在排空阶段混入 502。要在[《优雅停机实战设计》](/zh/posts/graceful-shutdown-design/)的停机预算内验证请求不会丢失。
- **链路关联**：服务间瓶颈通过[《OpenTelemetry 分布式追踪实战设计》](/zh/posts/opentelemetry-distributed-tracing-design/)的链路查看，并用 k6 v2.4.0 的 `native-tracing` 把 iteration 与服务端 span 串起来。

### 5.4 瓶颈诊断流程

```mermaid
flowchart TD
  A["负载测试中延迟或失败骤增"] --> B{"加压端 CPU、dropped_iterations、TIME_WAIT 如何？"}
  B -->|"很高"| C["加压端瓶颈：增加 VU 或分散加压端，检查端口与上限"]
  B -->|"正常"| D{"p50 也上升了吗？"}
  D -->|"是，整体变慢"| E["排查 CPU 节流、数据库锁、连接池等待、外部依赖"]
  D -->|"否，只有 p99 跳升"| F["排查 GC pause、慢查询、底层重试、某个异常实例"]
  E --> G["把指标与链路的时间轴对齐"]
  F --> G
  G --> H["修复后用同一配置重跑并做回归对比"]
```

## 6. CI/CD 自动化与上线前检查清单

### 6.1 在流水线中的位置

- **PR 与合并前**：只跑 Smoke 和短时 Load（2~5 分钟），抓住阈值违规与脚本错误，成本低、可频繁运行。
- **夜间与候选发布**：在预发环境运行完整 Load、Stress，每周一次 Soak，发布前跑 Spike。
- **失败传递**：k6 阈值失败时以退出码 **99** 结束，shell 能察觉失败。Gatling 在 SLO（或 assertion）未达时运行失败并以退出码 **1** 结束。不要用 `|| true` 把它吞掉。
- **结果留存**：k6 用 `handleSummary()` 或 `--summary-export` 把 JSON、HTML 摘要写成文件并作为 CI 产物上传，时序数据送往 Prometheus/OTel。Gatling 上传 HTML 报告作为产物。
- **趋势对比**：比起绝对数值，更应看**相对上次基线的回归**，而且必须在相同配置、相同数据、相同环境下比较。

{% raw %}
```yaml
name: load-test
on:
  workflow_dispatch:
  schedule:
    - cron: '0 18 * * *'

jobs:
  k6-load:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Run k6 load test
        run: |
          K6_PROMETHEUS_RW_SERVER_URL="${{ secrets.PROM_RW_URL }}" \
          K6_PROMETHEUS_RW_TREND_STATS="p(95),p(99),min,max,avg,med" \
          k6 run -o experimental-prometheus-rw --summary-export=summary.json tests/load.js
        env:
          BASE_URL: ${{ vars.STAGING_BASE_URL }}
          TEST_EMAIL: ${{ secrets.TEST_EMAIL }}
          TEST_PASSWORD: ${{ secrets.TEST_PASSWORD }}
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: k6-summary
          path: summary.json
```
{% endraw %}

> 该工作流中的 GitHub Actions 表达式在 Markdown 原文中被包在 raw 区块里，以免 Jekyll 的 Liquid 先对它求值。页面显示的是原始表达式。

### 6.2 上线前检查清单

- [ ] 场景中的请求比例、思考时间、会话与从生产指标推导的流量模型一致
- [ ] 能说明测量模型是 Open、Closed 还是 Hybrid，以及为什么
- [ ] SLO 以数字写明 p95、p99、错误率、吞吐量与 `dropped_iterations` 上限
- [ ] 阈值或 SLO 失败会传到 CI 退出码，并与基线做回归对比
- [ ] 已预先计算加压端的 CPU、端口、文件描述符与网络上限
- [ ] 预发环境与生产同规格同配置，测试数据每次恢复到相同状态
- [ ] 能按同一时间轴查看测试期间的服务端指标（CPU 节流、连接池、GC、数据库锁、自动扩缩容、链路）
- [ ] 测试结束后有清理临时数据、扩缩容产生的实例与告警的流程
- [ ] 不对生产直接加压；如必须加压，用流量镜像、影子流量或功能开关隔离

负载测试的目的不是拿一枚“通过”的印章，而是**提前知道系统在某个负载下会如何崩溃**。把测量模型设为 Open，把 SLO 翻译成阈值，并能分辨加压端与服务端谁先碰到极限，测试数字才第一次变得可信。
