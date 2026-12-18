---
layout: post
title: "Kubernetes Gateway API实战设计：从Ingress-NGINX停用到HTTPRoute、流量切分、TLS与Envoy Gateway"
summary: "借Ingress-NGINX停止维护之机迁移到Gateway API的实战设计：GatewayClass、Gateway、HTTPRoute三层角色分离，v1.4至v1.7的Standard晋升特性，金丝雀、超时、重试与TLS模式，迁移的五个陷阱，以及Envoy Gateway扩展策略。"
image: /img/og/kubernetes-gateway-api-design-zh.png
image_alt: "Kubernetes Gateway API实战设计：从Ingress-NGINX停用到HTTPRoute、流量切分、TLS与Envoy Gateway"
category: 开发
lang: zh
ref: kubernetes-gateway-api-design
permalink: /zh/posts/kubernetes-gateway-api-design/
---

<dl class="facts">
  <div><dt>Ingress-NGINX</dt><dd>2026.03</dd></div>
  <div><dt>Gateway API</dt><dd>v1.7</dd></div>
  <div><dt>Retry</dt><dd>v1.7</dd></div>
  <div><dt>ReferenceGrant</dt><dd>v1</dd></div>
</dl>

## “2026年3月，Ingress-NGINX将停止安全补丁”

打开任何一个集群，十有八九能看到 `ingress-nginx` 的 Pod 在运行。它从 Kubernetes 早期起就是 Ingress 的事实标准，许多托管 Kubernetes 平台也都把这个控制器作为插件提供。

2025年11月12日，Kubernetes SIG Network 与 Security Response Committee 正式宣布 Ingress NGINX 退役。

> Best-effort maintenance will continue until March 2026. Afterward, there will be no further releases, no bugfixes, and no updates to resolve any security vulnerabilities that may be discovered.

关键在于**已经部署的 Ingress-NGINX 会继续运行**，Helm chart 和容器镜像也仍然保留。所以退役当天什么都不会发生，不主动检查就很容易在不知不觉中走过去。2026年1月29日，Steering Committee 与 Security Response Committee 再次发表联合声明，引用 Datadog 的调查指出“约50%的云原生环境依赖这个工具”，并直言“准备时间只剩两个月”。

用一条命令就能确认自己的集群是否受影响。

```bash
kubectl get pods --all-namespaces \
  --selector app.kubernetes.io/name=ingress-nginx
```

名字相近的 **F5 NGINX Ingress** 是另一个项目。Kubernetes 社区退役的只有 **Ingress-NGINX**，两者除了都用 NGINX 作数据面之外并无关系。云厂商有时会在自己这边延长支持——例如 AKS 表示其 Application Routing 插件在2026年11月之前只提供关键安全补丁。这只是厂商替工具延长了一段寿命，并不能改变开源项目停止安全更新的事实。

本文讨论的是那之后的设计：Gateway API 为什么被称为 Ingress 的后继（三层角色分离），v1.4到v1.7有哪些特性晋升到 Standard，如何用 HTTPRoute 实现金丝雀、超时、重试与 TLS，从 Ingress-NGINX 迁移必然踩到的五个陷阱和 Ingress2Gateway 1.0，最后是比较主流实现以及 Envoy Gateway 的扩展策略。无中断的关闭顺序请见[Graceful Shutdown实战设计](/zh/posts/graceful-shutdown-design/)，Pod 状态检查请见[Kubernetes Probe与资源限制](/zh/posts/k8s-probes-and-resources-design/)。

## 1. 为什么是现在：Ingress-NGINX 退役与三层角色分离

### 1.1 2026年3月，维护结束

公告说得很明确。到2026年3月仍维持尽力而为的维护，之后不再有新版本、不再修 bug、也不再处理新发现的安全漏洞。GitHub 仓库会变为只读并保留，已经部署的环境以及 Helm chart、镜像仍可继续使用。原本用来替代 Ingress-NGINX 的后续控制器 InGate 也没能成熟，一并退役。

公告给出两个原因：一是人力——多年来只有一两个人利用下班和周末维护；二是灵活本身造成的技术债务。

> What were once considered helpful options have sometimes come to be considered serious security flaws, such as the ability to add arbitrary NGINX configuration directives via the “snippets” annotations. Yesterday's flexibility has become today's insurmountable technical debt.

像 `configuration-snippet` 这样直接注入 NGINX 配置的注解曾经很强，如今已被归为安全缺陷。公告的建议很明确：必须留在 Ingress 就换别的控制器，否则就迁移到 **Gateway API——Ingress 的现代替代品**。

### 1.2 堆在一个 Ingress 上的注解 vs 三层分离的角色

Ingress API 很简洁，实现方却为了塞进自己的功能，把它扭成了**注解、ConfigMap 和 CRD**。rewrite、regex、超时、请求体大小、CORS 全都变成了 `nginx.ingress.kubernetes.io/...` 这样的字符串键，而且一个键可能对整个主机产生副作用（这就是4.1节的陷阱）。

Gateway API 通过**拆分角色**来解决这个问题。

- **`GatewayClass`** —— 归基础设施提供方。它定义由哪个控制器（数据面）处理这个类，相当于 Ingress 的 `ingressClassName`，但它是集群级资源，集群管理员声明一次即可。
- **`Gateway`** —— 归集群运营方（平台团队）。它决定监听器（端口、协议、主机名）、TLS 证书、外部地址，以及允许哪些命名空间的路由挂载（`allowedRoutes`）。
- **Route 资源** —— 归应用开发者。`HTTPRoute`、`GRPCRoute`、`TLSRoute`（v1.5起为 v1），以及 `TCPRoute`、`UDPRoute`（v1.6起为 v1），承载路径与头部匹配、过滤器以及后端权重。

```mermaid
flowchart TD
  GC["GatewayClass<br/>基础设施提供方 · 控制器"] --> GW["Gateway<br/>平台团队 · 监听器 · TLS · 地址"]
  GW --> HR["HTTPRoute<br/>应用团队 · 路径 · 头部匹配"]
  GW --> GR["GRPCRoute<br/>gRPC 路由"]
  GW --> TR["TLSRoute<br/>SNI 透传"]
  HR --> SVC["Service<br/>应用命名空间"]
  GR --> SVC
  TR --> SVC
  RG["ReferenceGrant<br/>跨命名空间许可"] -.-> HR
  RG -.-> GW
```

跨命名空间引用通过 **`ReferenceGrant`** 显式许可。例如 `app-ns` 里的 `HTTPRoute` 要指向 `backend-ns` 里的 Service，ReferenceGrant 就要放在**被引用资源所在的命名空间（`backend-ns`）**。由资源所有者决定谁（哪个命名空间的哪种资源）可以引用它。

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: ReferenceGrant
metadata:
  name: allow-app-routes
  namespace: backend-ns        # 被引用的 Service 所在的命名空间
spec:
  from:
  - group: gateway.networking.k8s.io
    kind: HTTPRoute
    namespace: app-ns
  to:
  - group: ""
    kind: Service
    name: orders-api
```

规范明确规定：“除跨命名空间的 Gateway 与 Route 挂载外，Gateway API 中所有跨命名空间引用都需要 ReferenceGrant。”没有许可时，实现必须拒绝该引用；许可被删除后，实现也必须撤销此前允许的访问。Gateway 或 HTTPRoute 指向其他命名空间的 Secret（证书）或 Service 时同样如此。ReferenceGrant 在 v1.5 晋升为 `v1`，因此使用 `apiVersion: gateway.networking.k8s.io/v1`。

## 2. Gateway API v1.4 至 v1.7：Standard 通道有哪些变化

Gateway API 分两个通道发布。**Standard** 是 GA 通道，进入这里的 API 承诺不做破坏兼容的变更。**Experimental** 使用 `v1alpha2` 之类的版本，变化更频繁。从 v1.4 起大约一年间进入 Standard 的特性，大幅改变了实际可选项。

### 2.1 版本晋升时间线

| 版本 | 时间 | 晋升到 Standard |
|---|---|---|
| v1.4 | 2025-10-06 | `BackendTLSPolicy`, `supportedFeatures`, Route rule `name` |
| v1.5 | 2026-02-27 | `TLSRoute` v1, `ListenerSet`, CORS 过滤器, `ReferenceGrant` v1 |
| v1.6 | 2026-06-29 | `TCPRoute`·`UDPRoute` v1, 实验 API 组分离 |
| v1.7 | 2026-10-29 | HTTPRoute `retry` (`codes`·`attempts`·`backoff`) |

旧文章里还写着 `apiVersion: gateway.networking.k8s.io/v1beta1` 的都是过时写法；已经升到 v1 的资源要用 `v1`。另外，如果 CRD 比实现先升级，控制器可能悄悄忽略它不认识的资源，所以升级前要对齐两边的版本，并用 `GatewayClass.status.supportedFeatures` 确认实际支持。

### 2.2 v1.4：Gateway 到后端的 TLS 与 BackendTLSPolicy

v1.4（2025-10-06）最大的变化是 **`BackendTLSPolicy`** 晋升到 Standard。在那之前，Gateway API 没有用于加密 Gateway 到后端这一跳的标准 API。

- 通过 `targetRefs` 指向 Service，并且必须与 **Service 处于同一命名空间**（目的是避免跨命名空间共享信任）。
- `validation.hostname` 既是 Gateway 连接后端时使用的 **SNI**，默认也用于证书校验。
- 设置了 `subjectAltNames` 时，`hostname` 只用作 SNI，校验改为针对 SAN 列表进行。SAN 最多 **5 个**，类型可为 Hostname 或 URI。如果希望连 `hostname` 的值一起校验，就需要把它也写进 SAN。
- CA 通过 `caCertificateRefs`（v1.4 最多8个，v1.6 扩到16个）或 `wellKnownCACertificates: System` 指定。

同一版本还把 **`GatewayClass.status.supportedFeatures`** 升为 Standard。实现把自己的能力声明到状态里，一致性测试就按这份清单运行。“这个实现支持 `HTTPRouteRetryCodes` 吗？”这类问题可以直接从集群状态得到答案，而不用翻文档。

```bash
kubectl get gatewayclass <名称> \
  -o jsonpath='{.status.supportedFeatures}'
```

第三项是路由规则上的 **`name`** 字段（v1.4 加到 `HTTPRouteRule` 与 `HTTPRouteMatch`，v1.7 起在 Standard 通道强制名称唯一）。状态消息、日志和策略的 `sectionName` 都能指到具体规则，规则较多的路由给规则起名会让运维轻松不少。

### 2.3 v1.5：ReferenceGrant v1、TLSRoute v1、ListenerSet 与 CORS

v1.5（2026-02-27）是一次把实验特性批量推上 GA 的发布。晋升到 Standard 的六项是 `ListenerSet`、`TLSRoute`、HTTPRoute CORS 过滤器、客户端证书校验、Gateway TLS 发起证书选择以及 `ReferenceGrant`。

- **`TLSRoute` v1** —— 根据客户端在 TLS 握手中发送的 **SNI** 路由到后端。监听器的 TLS 模式有 `Passthrough` 与 `Terminate` 两种。Passthrough 直接转发加密字节流，Gateway 看不到私钥也看不到明文，适合两端直接相互验证证书的 mTLS，或无法把证书放在 Gateway 上的环境。TLSRoute 的 CEL 校验需要 Kubernetes 1.31 以上。
- **`ListenerSet`** —— 挂在 Gateway 上的一组监听器。它可以突破单个 Gateway 最多64个监听器的上限，也能把监听器的归属分给应用团队。不过父 Gateway 必须通过 `allowedListeners` 允许，**默认不允许**。挂在 Gateway 上的 ReferenceGrant 不会被子 ListenerSet 继承。
- **HTTPRoute CORS 过滤器** —— 以路由规则过滤器的形式声明 `allowOrigins`（可用通配符 `*` 或 `https://*.bar.com` 这类半指定来源）、`allowMethods`、`allowHeaders`、`exposeHeaders`、`allowCredentials` 和 `maxAge`。Ingress 时代靠其他工具模仿 `enable-cors` 注解的日子结束了。
- **客户端证书校验（GEP-91）** 与 **Gateway TLS 发起证书选择（GEP-3155）** 也升为 Standard。

升级时也有磕绊。把 v1.5 Standard CRD 装在 v1.4 及更早的 Experimental CRD 之上，原有 Experimental 的 `TLSRoute`（`v1alpha2`）就不能用了。此外 v1.5 会一起部署名为 **`safe-upgrades.gateway.networking.k8s.io`** 的 ValidatingAdmissionPolicy，阻止两件事：① 在 Standard CRD 之上安装 Experimental CRD；② 安装 v1.5 及以上版本后降级到 v1.5 以下。发布说明提示，确实需要时先删除这个 VAP。

### 2.4 v1.6 至 v1.7：重试进入 Standard

v1.6（2026-06-29）把范围扩展到 L4。`TCPRoute` 和 `UDPRoute` 以 `v1` 成为 GA；今后新增的实验资源不再只在同一组里换版本号，而是进入 **`gateway.networking.x-k8s.io` 组并带 `X` 前缀**（`XBackend`、`XMesh`）。`BackendTLSPolicy` 的 CA 引用上限也从8个提高到16个。

v1.7（2026-10-29）中，**HTTPRoute 的 `retry` 终于升为 Standard**，字段有三个：`codes`、`attempts` 和 `backoff`。

- `codes` —— 触发重试的 HTTP 状态码。`500`、`502`、`503`、`504` 始终支持，其余代码取决于实现。
- `attempts` —— **初次请求之后**的最大重试次数。默认值为1，`2` 表示总共最多请求3次。v1.6 曾把最小值收紧到1，v1.7 又降回允许0，`0` 表示关闭该规则的重试。
- `backoff` —— 重试间隔的**基准值**（`100ms`、`1s`）。实际退避曲线和抖动由实现决定，立即重试的实现不得声称支持该字段。规范把指数退避加抖动列为常见实现。

规范也区分了应当重试的连接错误：连接从未建立（连接超时、连接被拒绝、TLS 握手失败），或后端在**处理前**就拒绝（HTTP/2 `REFUSED_STREAM`、gRPC `UNAVAILABLE`）时建议重试；而请求可能已经被处理的失败（发送后连接重置等）默认不应重试——因为它们对非幂等请求不安全。这两种行为分别对应一致性特性 `HTTPRouteRetryCodes` 与 `HTTPRouteRetryConnectionError`，可在实现的 `supportedFeatures` 中查看。

## 3. HTTPRoute 实战模式：金丝雀、超时与重试、TLS

### 3.1 用 weight 做金丝雀，用头部做预验证

流量切分依靠 `backendRefs` 的 `weight`。权重不是百分比，而是**比例值**；省略时为1，只有一个后端时不论权重都接收100%流量。再加一条头部匹配规则，就能完整表达“先只把测试流量送给新版本，再逐步提高权重”的金丝雀流程。匹配越具体优先级越高，所以带 `x-canary: true` 的请求会先命中头部规则，而不是权重规则。

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: orders-canary
  namespace: app-ns
spec:
  parentRefs:
  - name: prod-gateway
    sectionName: https
  hostnames:
  - orders.example.com
  rules:
  - name: canary-header
    matches:
    - headers:
      - name: x-canary
        value: "true"
    backendRefs:
    - name: orders-v2
      port: 8080
  - name: weighted-split
    matches:
    - path:
        type: PathPrefix
        value: /v1/orders
    filters:
    - type: RequestMirror
      requestMirror:
        backendRef:
          name: orders-v2-shadow
          port: 8080
    backendRefs:
    - name: orders-v1
      port: 8080
      weight: 90
    - name: orders-v2
      port: 8080
      weight: 10
```

`RequestMirror` 过滤器把同一请求复制到另一个后端并忽略其响应。从 v1.2 起可用 `percent`（整数）或 `fraction` 只镜像一部分比例，适合把少量生产流量引到新版本比较错误率和延迟。镜像只是附带效果，不影响客户端响应延迟，但为了避免复制的请求在后端造成重复写入，最好只挂在 `GET` 这类只读路径上。

### 3.2 timeouts 与 retry：预算给整个请求，单次尝试要短

`timeouts` 从 v1.2 起就是 Standard。`request` 是向客户端返回响应的总时间，`backendRequest` 是 Gateway 到后端的**单次尝试**时间。`backendRequest` 不能大于 `request`，`0s` 表示关闭该超时。

```yaml
    timeouts:
      request: 2s
      backendRequest: 500ms
    retry:
      codes: [503, 504]
      attempts: 2
      backoff: 100ms
```

与 `retry` 组合时的规则很关键：**只要设置了 `request`，初次请求和所有重试都必须在这个时间内完成。** 还在进行中的重试会被取消，Gateway 立即返回超时错误。`backendRequest` 对每次尝试单独生效：500ms 内没有响应就中止这次尝试，再发下一次。

算一下数字：500ms × 3次（初始1次 + 重试2次）= 1.5s，加上两次100ms退避共200ms，合计1.7s，正好落在 `request: 2s` 之内。官方指南的示例（`request: 2s`、`backendRequest: 500ms`、`attempts: 3`）算下来是 500ms × 4 = 2.0s，没有给退避留余地。配置重试时，最好自己按**“尝试次数 × backendRequest + 退避之和 < request”**来算。

对非幂等请求（没有幂等键的 `POST`），使用 `retry` 要谨慎。规范要求默认不重试那些请求可能已被处理的失败，但连接错误重试或实现配置仍可能产生重复请求。支付、下单这类路径，不要只依赖 Gateway 重试，应在应用侧配合[幂等键](/zh/posts/idempotency-key-design/)以及[熔断器与重试实战设计](/zh/posts/circuit-breaker-and-retry-design/)里的原则。分层预算设计可参见[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)。

### 3.3 TLS 的三种模式：Terminate、Passthrough、Re-encryption

Gateway API 把 TLS 归纳为三种模式。

```mermaid
flowchart TD
  C["客户端 TLS 连接"] --> Q{"Gateway 是否<br/>解密?"}
  Q -->|"是 · 证书在 Gateway"| T["Terminate<br/>边缘终止"]
  Q -->|"否 · 只看 SNI"| P["TLSRoute Passthrough<br/>端到端加密"]
  T --> B{"到后端还要<br/>再加密吗?"}
  B -->|"否"| H["HTTP 访问后端"]
  B -->|"是 · BackendTLSPolicy"| R["Re-encryption<br/>终止后再加密"]
```

**Edge Terminate** 是最常见的方式。监听器用 `mode: Terminate` 持有证书并解密，再以 HTTP 转给后端。

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: prod-gateway
  namespace: infra
spec:
  gatewayClassName: envoy-gateway
  listeners:
  - name: https
    protocol: HTTPS
    port: 443
    hostname: orders.example.com
    tls:
      mode: Terminate
      certificateRefs:
      - kind: Secret
        name: orders-tls
    allowedRoutes:
      namespaces:
        from: Selector
        selector:
          matchLabels:
            gateway-access: "true"
```

**End-to-End Passthrough** 中 Gateway 不持有证书，只看 SNI 并通过 `TLSRoute` 转发。监听器设置 `mode: Passthrough`，再挂上 `TLSRoute`。

**Re-encryption** 是前两者的结合。Gateway 先终止（`Terminate`），再把到后端的一跳重新加密。负责这一跳配置的正是2.2节的 `BackendTLSPolicy`。

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: BackendTLSPolicy
metadata:
  name: orders-upstream-tls
  namespace: app-ns             # 与 Service 相同的命名空间
spec:
  targetRefs:
  - group: ""
    kind: Service
    name: orders-api
  validation:
    hostname: orders-api.app-ns.svc.cluster.local
    wellKnownCACertificates: System
```

概括起来：**需要路径路由就用 Terminate（可配合 BackendTLSPolicy）**；**需要端到端加密或无法把密钥放在 Gateway 上就用 Passthrough**。与使用内部 CA 或印章证书的服务网格集成时，要同时看 TLS 终止点和负载均衡层，相关内容见[gRPC实战设计](/zh/posts/grpc-production-design/)。

## 4. Ingress-NGINX 迁移的五个陷阱与 Ingress2Gateway 1.0

### 4.1 五个陷阱：转换表对了，行为也可能不同

从 Ingress 迁到 HTTPRoute，最危险的不是 YAML 写错，而是**同样的 YAML 行为不同**。以下五项来自 Kubernetes 官方博客《Before You Migrate: Five Surprising Ingress-NGINX Behaviors You Need to Know》（2026-02-27）。

**① 正则匹配是前缀匹配且不区分大小写**

Ingress-NGINX 的正则匹配默认是**前缀匹配且忽略大小写**。配合 `use-regex: "true"` 写入 `/[A-Z]{3}` 这样的模式，`/uuid`、`/uuid/other` 等以三个字母开头的路径都会匹配。而 Istio、Envoy Gateway、Kgateway 等 Envoy 系实现的 `RegularExpression` 是**全串区分大小写**的匹配。原样迁移时 `/uuid` 不匹配，直接变成404。要保留原有行为，需要显式写成 `(?i)/[a-z]{3}.*`。

**② `use-regex: "true"` 会传播到同一主机上的所有路径**

只要有一个 Ingress 带上 `use-regex: "true"`，该主机下**所有 Ingress 的所有路径**都会被当作正则处理。写成 `Exact` 的 `/Header`（打错了）也会变成忽略大小写的前缀正则，从而匹配 `/headers`。Gateway API 不会把 `Exact`、`Prefix` 悄悄解释成正则，原样迁移会让 `/headers` 返回404。若要有意保留，就改成 `RegularExpression` 加 `(?i)/Header`；否则改正拼写、保留 `Exact` 的 `/headers` 更合适。

**③ `rewrite-target` 会隐式启用正则**

只要该主机上有一个 Ingress 带 `nginx.ingress.kubernetes.io/rewrite-target`，即使没写 `use-regex`，**整个主机都会被当作正则**。Gateway API 的 `URLRewrite` 过滤器不会做这种隐式转换，因此原先在 Ingress-NGINX 里碰巧匹配的打错路径，到了 HTTPRoute 就会变成404。

**④ 没有末尾斜杠的请求会被自动301重定向**

对 `Exact` 为 `/my-path/` 的 Ingress 发出 `/my-path` 请求，Ingress-NGINX 会返回301跳转到 `/my-path/`，而不是404。符合规范的 Gateway API 实现**不会悄悄生成任何重定向**。如果客户端依赖这个301，就要在 HTTPRoute 里用 `RequestRedirect` 过滤器显式声明。

```yaml
  rules:
  - matches:
    - path:
        type: Exact
        value: /my-path
    filters:
    - type: RequestRedirect
      requestRedirect:
        statusCode: 301
        path:
          type: ReplaceFullPath
          replaceFullPath: /my-path/
  - matches:
    - path:
        type: Exact
        value: /my-path/
    backendRefs:
    - name: my-service
      port: 8000
```

**⑤ URL 规范化因实现而异**

Ingress-NGINX 在匹配之前会**规范化 URL**：去掉 `.` 段、用 `..` 消去前一段、合并连续斜杠（`//`），依据是 RFC 3986 §6.2。Gateway API 没有把 URL 规范化定为标准。Istio、Envoy Gateway、Kgateway 默认会规范化 `.` 和 `..`，但细节各不相同。对于 `//` 合并这类默认值不一的项目，要查看实现文档，并用包含 `..`、`//`、`.` 的真实请求测试。

五项的共同点是**不报错，却悄悄表现不同**。迁移前把同一份 `curl` 请求列表分别打到 Ingress-NGINX 和新 Gateway 上，对比状态码与 `Location` 头，是必不可少的步骤。

### 4.2 Ingress2Gateway 1.0：转换自动，判断手动

为了不必逐一硬扛这些陷阱，SIG Network 开发了转换工具 **Ingress2Gateway**。2026年3月20日发布的1.0大幅扩展了对 Ingress-NGINX 的支持。1.0之前只转换三种注解，1.0则转换 CORS、后端 TLS、正则、路径 rewrite 等**30多种注解**。它还包含控制器级集成测试：针对每种受支持的注解及其代表性组合，启动真实的 Ingress-NGINX 控制器和多个 Gateway API 控制器，比较路由、重定向、rewrite 的运行时行为，而不仅是 YAML 结构。

```bash
ingress2gateway print --providers=ingress-nginx --all-namespaces > gwapi.yaml
# 连实现的扩展一起输出
ingress2gateway print --providers=ingress-nginx --namespace my-api \
  --emitter envoy-gateway > gwapi.yaml
```

工具真正的价值在**警告日志**里，而不只是转换结果。它会用 WARN 提示 `configuration-snippet` 不受支持，`proxy-body-size` 在标准 Gateway API 中没有对应字段，`proxy-read-timeout`、`proxy-send-timeout` 则是尽力转换到了 `timeouts.request`。正则路径会生成 `(?i)/users/(\d+).*` 这样保留 Ingress-NGINX 忽略大小写前缀语义的模式，并附带一条 INFO，提示“正在使用忽略大小写的正则，你可能想改掉”。官方博客建议，大多数组织应当去掉开头的 `(?i)` 和末尾的 `.*`，改为精确区分大小写的匹配。它还会警告 URL 规范化不受 Gateway API 标准支持。

切换不要一步到位。Gateway API 用户指南建议保留 Ingress-NGINX，**并排运行 Gateway 拿到不同的外部 IP**，验证完一个主机就用加权 DNS 逐步迁移。

```mermaid
flowchart TD
  A["Ingress 清点<br/>全量排查注解"] --> B["ingress2gateway print<br/>--providers=ingress-nginx"]
  B --> C["检查警告<br/>不支持的注解"]
  C --> D["调整 HTTPRoute<br/>regex · rewrite · redirect"]
  D --> E["并排部署<br/>Ingress · Gateway 各自 LB IP"]
  E --> F["加权 DNS<br/>逐步切换流量"]
  F --> G["确认差异后<br/>下线 Ingress"]
```

## 5. 主流实现比较与 Envoy Gateway 扩展策略

### 5.1 四种实现一览

Gateway API 只是 API，数据面由实现决定。实际工作中常被比较的四种如下。

- **Envoy Gateway** —— 基于 Envoy Proxy。通过自有 CRD `BackendTrafficPolicy`、`SecurityPolicy`，以**声明式**方式处理限流、熔断、重试和 JWT/OIDC，被认为是策略 API 最完整的实现。
- **Cilium Gateway** —— Cilium CNI 内置的 eBPF 实现。在内核统一处理 L3/L4/L7，性能高，也便于与网络策略配合。但前提是 **`kubeProxyReplacement=true`**（以及 `l7Proxy=true`），并且不支持 HTTP 限流（Issue #33500），需要另找机制。
- **NGINX Gateway Fabric** —— NGINX（F5）推出的官方 Gateway API 实现。有 NGINX 运维经验的团队会感到熟悉，但它与 Ingress-NGINX 是不同项目，注解不能照搬。
- **Istio Gateway** —— 基于 Envoy，但与 Istio 控制平面结合，可同时获得自动 mTLS、流量管理和服务网格，也可以不启用网格、只当作 Gateway 使用。

### 5.2 Envoy Gateway 策略：targetRefs、targetSelectors 与 mergeType

需要策略时，首先想到的往往是 Envoy Gateway。它的策略 CRD 很好地沿用了 Gateway API 的 attached policy 模式。

- **`BackendTrafficPolicy`** —— 把 `rateLimit`（`local`/`global` 规则）、`circuitBreaker`（`maxConnections`、`maxPendingRequests`、`maxParallelRequests`、`maxParallelRetries` 默认值均为1024，以及 `retryBudget`）、重试等挂到路由、网关或后端上。
- **`SecurityPolicy`** —— 负责 JWT/OIDC 认证、外部认证（ext-authz）、客户端 IP 允许/拒绝、CORS 等。TCPRoute、UDPRoute 没有 HTTP 请求，因此只适用基于 IP 的授权。
- **目标指定** —— 支持 `targetRefs`（直接引用）和 `targetSelectors`（标签选择）两种方式，**匹配其中任意一种即生效**。目标包括 `Gateway`、`ListenerSet`、`HTTPRoute`、`GRPCRoute`、`TCPRoute`、`UDPRoute`、`TLSRoute`。策略与目标必须在**同一命名空间**。
- **策略合并（`mergeType`）** —— `StrategicMerge`（策略合并）或 `JSONMerge`（RFC 7396）。平台团队可以在 Gateway 级别设置基线，应用团队在路由级别追加自己的配置。`mergeType` 只能设置在路由这类**子资源目标**上，不能用于 `Gateway`、`ListenerSet`。留空则不合并，只生效最具体的那一条策略。同一功能两边都配置时子级优先。此外 Gateway 监听器与 ListenerSet 监听器属于兄弟作用域，经由 ListenerSet 挂上的路由策略不会与 Gateway 监听器策略合并。

```yaml
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: BackendTrafficPolicy
metadata:
  name: orders-route-policy
  namespace: app-ns
spec:
  targetRefs:
  - group: gateway.networking.k8s.io
    kind: HTTPRoute
    name: orders-canary
  mergeType: StrategicMerge
  rateLimit:
    local:
      rules:
      - limit:
          requests: 100
          unit: Second
  circuitBreaker:
    maxConnections: 1024
    maxPendingRequests: 1024
    maxParallelRequests: 1024
```

`rateLimit` 的设计就是把[API Rate Limiting实战设计](/zh/posts/api-rate-limiting-design/)的原则变成声明式配置，`circuitBreaker` 与重试则对应[熔断器与重试实战设计](/zh/posts/circuit-breaker-and-retry-design/)。但这些策略属于实现扩展，不是 Gateway API 标准，换实现就得重写策略 CRD。可移植的做法是把共通部分（路由、权重、超时、重试）留在标准资源里，只把有差异的部分放进扩展 CRD。

### 5.3 如何选择

```mermaid
flowchart TD
  Q["选择 Gateway API 实现"] --> A{"已经在用<br/>服务网格?"}
  A -->|"是 · Istio"| I["Istio Gateway<br/>自动 mTLS · 网格集成"]
  A -->|"否"| B{"需要限流、JWT 等<br/>策略 CRD?"}
  B -->|"是"| E["Envoy Gateway<br/>BackendTrafficPolicy · SecurityPolicy"]
  B -->|"否"| C{"使用 Cilium CNI 的<br/>eBPF 层?"}
  C -->|"是"| CI["Cilium Gateway<br/>需 kubeProxyReplacement"]
  C -->|"否"| N["NGINX Gateway Fabric<br/>沿用 NGINX 运维经验"]
```

## 6. 结语：上线前检查清单

- **清点** —— 用 `kubectl get pods -A -l app.kubernetes.io/name=ingress-nginx` 确认是否在用，并逐个主机与路径排查注解（`use-regex`、`rewrite-target`、`configuration-snippet`、`proxy-*`）。
- **角色分离** —— 把资源分成 `GatewayClass`（基础设施）、`Gateway`（平台）、`HTTPRoute`、`GRPCRoute`、`TLSRoute`（应用），跨命名空间引用用 `ReferenceGrant`（v1）许可。
- **版本** —— v1.5 以上可用 `ReferenceGrant`、`TLSRoute` `v1` 与 `ListenerSet`，`retry` 从 v1.7 起为 Standard。升级 CRD 前查看实现发布说明和 `GatewayClass.status.supportedFeatures`。
- **陷阱测试** —— 用同一份 `curl` 列表在两个控制器上对比 regex（前缀、大小写）、`use-regex` 传播、`rewrite-target` 隐式正则、末尾斜杠301、URL 规范化五项。
- **工具** —— 用 `ingress2gateway print` 迁移，但要读完全部警告日志。并排部署（不同 LB IP）后，用加权 DNS 按主机逐步切换。
- **TLS** —— 需要路径路由用 Terminate，需要端到端加密或不能把密钥放在 Gateway 上用 TLSRoute Passthrough，内部再加密用同一命名空间的 `BackendTLSPolicy`。
- **超时与重试** —— 保证 `backendRequest ≤ request`，所有重试都必须落在 `request` 之内，非幂等请求配合幂等键设计。
- **实现** —— 需要策略 CRD 选 Envoy Gateway，看重 eBPF 性能与 CNI 集成选 Cilium Gateway，需要网格集成选 Istio，有 NGINX 经验选 NGINX Gateway Fabric。

Ingress-NGINX 的退役不是“换一个控制器”，而是**把网络配置的所有权按角色分开的转型**。Ingress 时代挂在单个资源注解上的重定向、正则、超时、TLS，在 Gateway API 里都变成了各有其位的字段。把这些位置一次定好，下次再换实现时，需要跟着搬的只有标准资源。推荐阅读：[Graceful Shutdown实战设计](/zh/posts/graceful-shutdown-design/)、[Kubernetes Probe与资源限制实战设计](/zh/posts/k8s-probes-and-resources-design/)、[熔断器与重试实战设计](/zh/posts/circuit-breaker-and-retry-design/)、[API Rate Limiting实战设计](/zh/posts/api-rate-limiting-design/)、[gRPC实战设计](/zh/posts/grpc-production-design/)。
