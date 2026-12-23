---
layout: post
title: "GitOps 与 Argo CD 实战设计：ApplicationSet、Sync Wave、Secret 管理与安全加固"
summary: "以 Argo CD 3.6.7 为基准，梳理仓库拆分、ApplicationSet、Sync Wave 与 Hook、Server-Side Apply、Secret 管理，以及 2026 年 12 月 CVSS 9.9 修复。"
image: /img/og/gitops-argocd-production-design-zh.png
image_alt: "GitOps 与 Argo CD 实战设计：ApplicationSet、Sync Wave、Secret 管理与安全加固"
category: 开发
lang: zh
ref: gitops-argocd-production-design
permalink: /zh/posts/gitops-argocd-production-design/
---

<dl class="facts">
  <div><dt>最新稳定</dt><dd class="long">3.6.7</dd></div>
  <div><dt>紧急修复</dt><dd class="long">CVSS 9.9</dd></div>
  <div><dt>内置 Helm</dt><dd class="long">4.3.3</dd></div>
  <div><dt>Secret 注入</dt><dd class="long">ESO v1</dd></div>
</dl>

GitOps 把集群期望的状态放在 Git 里，并持续拿它和真实集群对照、同步。Argo CD 把这个对照循环实现为 Kubernetes 控制器：你在 Application 这个自定义资源里声明部署目标，`argocd-application-controller` 就把 Git 渲染出的清单与线上状态比较，然后同步。因为拉取仓库的是集群里的控制器，而不是 CI 往集群里推，CI 流水线只需要构建镜像并提交清单，完全不需要集群凭证。

2026 年 12 月 15 日，Argo CD 发布了 `3.6.7`、`3.5.13` 和 `3.4.19`，修复了 repo-server 上两个远程代码执行漏洞（`GHSA-43vj-mr2c-f2gw`、`GHSA-32j2-vqvw-hj3m`，CVSS 均为 9.9）。两者条件都很低：对单个 Application 有 `applications,get` 权限，或者能往被跟踪的仓库推送即可触发，而且补丁只进了这三个版本。更早的 12 月 10 日，`3.6.6` 把内置 Helm 升到 4.3.3，堵住了 `values.schema.json` 的外部 `$ref` 问题（`GHSA-93vf-7wpc-3qjq`）；12 月 16 日又出了 `3.7.0-rc1`。按项目支持策略，只有最近三个次版本（3.4、3.5、3.6）能拿到补丁，所以 3.3 在 3.6 正式版（2026 年 11 月 3 日）发布时就退出了支持窗口，2.x 则完全没有补丁。

本文以 **Argo CD 3.4.19 / 3.5.13 / 3.6.7 为基准**，把上生产前必须定下来的设计分成六块来梳理。

1. GitOps 与 Argo CD 3.x 架构 —— pull 对照循环、3.x 的默认值变化、仓库拆分
2. App-of-Apps 与 ApplicationSet —— 生成器、实战目录结构、模板变更的注意事项
3. Sync Policy、Phase、Hook 与 Wave —— 执行顺序、逆序剪枝、迁移 Job 与冒烟测试
4. Diffing、漂移与 Server-Side Apply —— `ignoreDifferences` 与 `RespectIgnoreDifferences`、HPA 冲突
5. Secret 管理策略 —— ESO `external-secrets.io/v1`、Sealed Secrets、CSI、渲染期注入的风险
6. RBAC、AppProject 与 2026 年 12 月安全修复 —— 两个 CVSS 9.9、Helm `$ref`、升级清单

## 1. GitOps 与 Argo CD 3.x 架构

### 1.1 基于 pull 的对照循环

Argo CD 各组件的职责很清楚。`argocd-repo-server` 拉取 Application 指向的 Git 仓库，用 Kustomize、Helm 或配置管理插件渲染清单，并把结果放进 Redis 缓存。`argocd-application-controller` 把渲染结果和集群线上状态比较，判定 `Synced`/`OutOfSync`，需要时执行 Sync 操作（阶段、波次、钩子）。`argocd-server` 提供 UI、CLI 和 gRPC/REST API，SSO 接 Dex 或 OIDC 提供方。部署权限在集群内的控制器而不在 CI，所以 CI 只负责推镜像和提交清单。

默认对照周期是 120 秒加上最多 60 秒的抖动（`timeout.reconciliation: 120s`、`timeout.reconciliation.jitter: 60s`）。收到仓库推送 Webhook 可以立刻唤醒对照，3.6 还新增了 Bitbucket Server、Harbor 和 DockerHub 的 Webhook 支持。仓库很大时，用 `argocd.argoproj.io/manifest-generate-paths` 注解只让触及相关路径的提交触发对照。

```mermaid
flowchart TD
  A["开发者 · CI<br/>构建镜像后提交清单"] --> B["部署清单 Git 仓库<br/>期望状态"]
  B --> C["argocd-repo-server<br/>Kustomize · Helm · 插件渲染"]
  C --> D["argocd-application-controller<br/>与线上比较 · OutOfSync 判定"]
  E["目标集群 API 服务器<br/>线上状态"] --> D
  D -->|"需要同步"| F["执行 Sync<br/>Phase → Wave<br/>Kind → Name"]
  F --> E
  C --> G["Redis 缓存<br/>渲染后的清单"]
  H["argocd-server<br/>UI · CLI · API"] --> D
```

### 1.2 3.x 带来了哪些变化

3.0 号称是“低风险升级”，但运维人员每天能感觉到的默认值有几处变了。把 3.5 的 Helm 4 切换和 3.6 新增的 RBAC、注解与模板功能放在一起，是这样一张表。

| 变更 | 版本 | 对运维的影响 |
|---|---|---|
| 日志 RBAC 默认强制 | 3.0 | 没有 `logs, get` 权限就看不到 Pod 日志页签。`server.rbac.log.enforce.enable` 标志已移除；使用 `policy.default: role:readonly` 或 `role:admin` 的用户不受影响 |
| Application `update`/`delete` 权限细分 | 3.0 | `update`、`delete` 只作用于 Application 本身，不再传递到下级资源。下级资源要单独授予 `update/*`、`delete/*` 模式；`server.rbac.disableApplicationFineGrainedRBACInheritance: "false"` 可以恢复 2.x 行为 |
| 内置 Helm 4 | 3.5（Helm 4.2.0） | 渲染结果可能与 3.4 的 Helm 3.19.4 不同。尤其是 chart 默认值为 `null` 的键，合并规则变了，部分 chart 升级后立刻变成 `OutOfSync` |
| 资源级 `argocd.argoproj.io/ignore-differences` 注解 | 3.6（#29616） | 不改 Application 的 `spec.ignoreDifferences`，直接在资源清单上声明 JSON Pointer 忽略规则 |
| ApplicationSet `tpl` 函数 | 3.6（#16302） | 把生成器参数值当字符串再按 Go 模板渲染一次 |
| 独立的 `rollback` 权限 | 3.6（#28924） | Application 回滚成为单独的 RBAC 权限 |
| OCI 生成器 | 3.6（#26121） | 按 OCI 产物的目录或文件结构生成 Application |
| `SkipHealthCheck=true` 同步选项 | 3.7.0-rc1（#29623） | 波次不等资源变成 `Healthy` 就进入下一波。该项在 3.6 分支切出后才合入，3.6.7 里没有 |

支持线如下。

| 版本线 | 最新补丁 | 说明 |
|---|---|---|
| 3.6 | `3.6.7`（2026-12-15） | 内置 Helm 4.3.3，包含 12 月安全修复 |
| 3.5 | `3.5.13`（2026-12-15） | Helm 4.2 系列，包含 12 月安全修复 |
| 3.4 | `3.4.19`（2026-12-15） | Helm 3.19.4，包含 12 月安全修复 |
| 3.3 | `3.3.19`（2026-11-02） | 3.6 正式版（2026-11-03）发布后退出支持窗口 |
| 3.7 | `3.7.0-rc1`（2026-12-16） | 预发布，正式版计划为 2027-02-02 |

Argo CD 的安全策略写明：只有最近三个次版本能获得安全与缺陷修复。3.6 一发布正式版，3.3 就出局了，2.x 则没有任何补丁路径。12 月 15 日的修复也只在 `3.4.19`、`3.5.13`、`3.6.7` 中提供。

### 1.3 应用源码仓库与部署清单仓库

生产上第一个要定的是仓库边界。把应用代码放在一个仓库，把要应用到集群的清单放在另一个仓库，并让 Argo CD 只看后者。

| 仓库 | 内容 | 写入方 | Argo CD 的访问 |
|---|---|---|---|
| 应用源码仓库 | 应用代码、Dockerfile、单元测试 | 开发者和应用 CI | 不读取 |
| 镜像仓库 | 构建产物的标签 | 应用 CI | 不是渲染对象 |
| 部署清单仓库 | Kustomize、Helm 值、Application、ApplicationSet、AppProject | CI 机器人和平台团队 | 只读 `sourceRepos` 允许的内容 |
| Secret | ExternalSecret、SealedSecret 等引用清单 | 平台团队 | 只读引用，不读密钥值 |

理由有五条。

- **避免 CI 死循环**：应用仓库的 CI 提交清单，而这次提交又唤醒 CI，就成环了。拆出部署仓库后，只有 Argo CD 看它，CI 只单向写入。
- **最小权限**：应用 CI 只拿到推镜像和写部署仓库的权限；Argo CD 只读部署仓库。开发者拿不到集群凭证。
- **审计与回滚**：一次部署就是部署仓库里的一个提交，回滚就是一次 revert。谁在什么时候改了什么，都留在 Git 历史里。
- **缩小 repo-server 的影响面**：repo-server 用同一个用户身份克隆它跟踪的所有仓库，环境里还带着仓库凭证和 Redis 密码。12 月两个漏洞都是“repo-server 上任意命令执行”也正是这个原因。把 Argo CD 能触及的仓库收窄到部署仓库，出事时能被读到的内容也会减少。
- **减轻 repo-server 负载**：只接收要渲染的清单，克隆更小、渲染更快。如果非用大 monorepo 不可，可以用 ApplicationSet 的 Git 目录生成器和基于路径的 Webhook 划范围，或者让 CI 渲染出最终清单再提交到部署仓库，也就是“Rendered Manifests”模式。

CI 与仓库权限怎么分，见 [GitHub Actions CI/CD 安全与优化](/zh/posts/github-actions-cicd-security-optimization/)；部署仓库如何与 Terraform、OpenTofu 这类 IaC 一起管理，见 [Terraform、OpenTofu IaC 实战设计](/zh/posts/terraform-opentofu-iac-production-design/)。

## 2. App-of-Apps 与 ApplicationSet

### 2.1 App-of-Apps 的局限与用武之地

App-of-Apps 是指一个 Application 指向存放 Application 清单的目录。根 Application 同步目录里的 Application 资源后，每个子 Application 再同步各自的 Git 路径。它在引导阶段仍然有用：把 AppProject 和 ApplicationSet 配置放在 wave 0，把服务 Application 放在后面的 wave，就能表达依赖顺序。

问题是每个 Application 都要一张 YAML，按集群、环境只改名字的清单会被复制多份。集群超过十个，靠人手改参数就难免出错，新增一个集群还要手改好几张 YAML。

### 2.2 ApplicationSet —— 生成器与 Go 模板

ApplicationSet 控制器从 Argo CD 2.3 起内置。生成器产出参数，`template` 根据参数渲染出 Application 资源，控制器负责创建、更新，并删除不再需要的 Application。生成器有十来种。

| 生成器 | 参数来源 | 典型用途 |
|---|---|---|
| List | 字面量列表 | 少数固定目标 |
| Cluster | Argo CD 中登记的集群 | 按标签把同一插件部署到匹配的集群 |
| Git（目录或文件） | 仓库目录结构，或 JSON/YAML 值 | monorepo 里按服务生成 Application |
| Matrix | 两个生成器的所有组合 | 服务 × 集群 |
| Merge | 合并两个生成器的值 | 在默认值上叠加环境覆盖 |
| SCM Provider、Pull Request | GitHub、GitLab API | 整个组织的仓库、PR 预览环境 |
| Cluster Decision Resource | 外部自定义资源 | 对接 Open Cluster Management 等外部调度器 |
| Plugin、OCI | HTTP RPC、OCI 产物 | 内部目录、固定版本的产物 |

生产上最常见的组合是 Git 目录生成器与 Cluster 生成器的 Matrix。把 `goTemplate: true` 和 `goTemplateOptions: ["missingkey=error"]` 配在一起，参数名写错时会报错，而不是渲染成空字符串。

{% raw %}
```yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: services
  namespace: argocd
spec:
  goTemplate: true
  goTemplateOptions: ["missingkey=error"]
  generators:
    - matrix:
        generators:
          - git:
              repoURL: https://github.com/iinow/deploy-config.git
              revision: HEAD
              directories:
                - path: workloads/*
          - clusters:
              selector:
                matchLabels:
                  argocd.argoproj.io/secret-type: cluster
  template:
    metadata:
      name: '{{.path.basename}}-{{.name}}'
    spec:
      project: '{{index .metadata.labels "environment"}}'
      source:
        repoURL: https://github.com/iinow/deploy-config.git
        targetRevision: HEAD
        path: '{{.path.path}}'
      destination:
        server: '{{.server}}'
        namespace: '{{.path.basename}}'
      syncPolicy:
        syncOptions:
          - CreateNamespace=true
        automated:
          selfHeal: true
```
{% endraw %}

`{% raw %}{{.path.basename}}{% endraw %}` 是服务名，`{% raw %}{{.name}}{% endraw %}` 是集群名。3.6 新增的 `tpl` 函数可以把生成器值里嵌套的模板再渲染一次，但分不清哪些值是数据、哪些是模板，只在确实需要时用。

```mermaid
flowchart TD
  A["Git 目录生成器<br/>workloads/*"] --> C["Matrix 生成器<br/>计算所有组合"]
  B["Cluster 生成器<br/>environment 标签"] --> C
  C --> D["参数组合<br/>path.basename × 集群名"]
  D --> E["渲染模板<br/>创建 · 更新 Application CR"]
  E --> F["staging Application"]
  E --> G["production Application"]
  F --> H["Application 控制器<br/>Sync · Wave · Hook"]
  G --> H
```

### 2.3 实战目录结构

部署仓库这样拆，App-of-Apps 和 ApplicationSet 就能建立在同一套原则上。

```text
deploy-config/
  apps/
    root.yaml                # App-of-Apps 根 Application（projects → applicationsets 顺序）
  projects/
    platform.yaml            # AppProject
  applicationsets/
    services.yaml            # Git Directory × Cluster Matrix
    addons.yaml              # 仅 Cluster 生成器
  workloads/
    service-a/
      base/
      overlays/staging/
      overlays/production/
  clusters/
    staging/values.yaml
    production/values.yaml
  secrets/
    service-a/externalsecret.yaml
```

根 Application 先同步 `projects/` 和 `applicationsets/`，ApplicationSet 生成的子 Application 再各自同步 `workloads/` 下的路径。规模小的时候一个 App-of-Apps 就够；集群和服务多起来后，用根 App-of-Apps 来安装 ApplicationSet 的混合形态最稳。

### 2.4 处理模板变更与删除

改动 ApplicationSet 的 `template`，变更会传播到它生成的所有 Application。开着 `automated` 的话，所有服务会同时同步。这里有三重保险。

- **`spec.syncPolicy.applicationsSync`**：`sync`（默认）允许创建、更新、删除；`create-only` 只创建，`create-update` 也允许更新，`create-delete` 也允许删除。试验模板时用 `create-only` 或 `create-update` 比较合适。
- **`preserveResourcesOnDeletion: true`**：删除 ApplicationSet 时，保留 Application 部署到集群的资源。默认是 `false`，删掉 ApplicationSet 时 Application 上的 `resources-finalizer.argocd.argoproj.io` 会跟着生效，把已部署的资源也删掉。即使用 `kubectl delete --cascade=orphan` 只删 ApplicationSet，Application 上的 finalizer 仍在，资源最终照样会被删。
- **渐进式同步**：用 `strategy.type: RollingSync` 和 `matchExpressions` 按标签把 Application 分组，每组只更新 `maxUpdate` 个。和金丝雀、蓝绿以及基于开关的发布组合，见 [Feature Flag 与渐进式交付实战设计](/zh/posts/feature-flags-progressive-delivery-design/)。

## 3. Sync Policy、Phase、Hook 与 Wave

### 3.1 自动同步策略

`spec.syncPolicy.automated` 有三个字段。`prune` 删除 Git 里已经消失的资源，`selfHeal` 把线上被改动的资源退回 Git 状态，`allowEmpty` 在渲染结果为空时也允许剪枝。三者默认都是 `false`。还可以用 `automated.enabled` 显式开关；`enabled` 为 null 时等同于 `automated: {}`。

| 字段 | 默认 | 开启后的行为 | 生产提示 |
|---|---|---|---|
| `prune` | `false` | 删除 Git 中消失的资源 | 生产中与 `Prune=confirm`、`PruneLast=true` 同用 |
| `selfHeal` | `false` | 把线上漂移还原 | 先用 `ignoreDifferences` 处理 HPA 或 operator 写入的字段 |
| `allowEmpty` | `false` | 渲染为空也剪枝 | 谨慎开启，避免一个路径笔误删光全部 |
| `retry.limit`、`backoff` | 无 | 失败后按指数退避重试 | `limit: -1` 无限重试，生产中危险 |

开了自动剪枝的系统里，最好给 Namespace 这类关键资源加 `argocd.argoproj.io/sync-options: Prune=confirm`。删除前会要求通过 UI、CLI 或 `argocd.argoproj.io/deletion-approved` 注解确认。`PruneLast=true` 把剪枝推迟到最后一个隐式波次，`PrunePropagationPolicy` 在 `foreground`（默认）、`background`、`orphan` 中选择传播策略。

### 3.2 阶段、钩子与波次

Sync 用**阶段（phase）**表达粗粒度顺序，用**波次（wave）**表达同一阶段内的细粒度顺序。钩子用 `argocd.argoproj.io/hook` 注解指定。

| 钩子 | 执行时机 | 用途 |
|---|---|---|
| `PreSync` | 应用清单之前 | 数据库迁移、前置检查 |
| `Sync` | 所有 `PreSync` 成功之后，与清单同时 | 初始化任务 |
| `PostSync` | 所有 `Sync` 成功且资源 `Healthy` 之后 | 冒烟测试、通知 |
| `SyncFail` | Sync 失败时 | 清理、失败告警 |
| `PreDelete` | Application 被删除之前 | 备份、清理外部资源（普通 Sync 和剪枝时不执行） |
| `PostDelete` | Application 的资源全部删除之后 | 清理残留（v2.10+） |
| `Skip` | 不应用 | 需要按条件排除的清单 |

选择性同步（selective sync）不会执行钩子。钩子清理由 `argocd.argoproj.io/hook-delete-policy` 决定，取值为 `HookSucceeded`、`HookFailed`、`BeforeHookCreation`（未指定时的默认值）。钩子 Job 不要用 `ttlSecondsAfterFinished`：Argo CD 要读 Job 才能判断成败，Kubernetes 要是先删掉它，Sync 就会一直等一个不存在的钩子。

波次是写在 `argocd.argoproj.io/sync-wave` 注解上的整数，默认 0，可以是负数。Argo CD 按 **阶段 → 波次 → 类型（Kind）→ 名称** 排序。波次之间有延迟，默认 2 秒，可用 `ARGOCD_SYNC_WAVE_DELAY` 环境变量调整。每个波次必须等资源 `Healthy` 后才进入下一个，永远不健康的资源会把后面的波次全堵住。3.7.0-rc1 的 `SkipHealthCheck=true` 可以跳过这个等待，3.6.7 里没有。`argocd.argoproj.io/ignore-healthcheck` 只是让资源不参与 Application 健康度汇总，不影响波次等待。

剪枝按创建的逆序执行：先删高波次，某个波次剪枝失败，更低的波次就不会处理。

### 3.3 数据库迁移 Job 与冒烟测试

最常见的搭配是 `PreSync` 波次 -1 的迁移 Job 加 `PostSync` 的冒烟测试 Job。迁移要在应用期待新 schema 之前结束，冒烟测试要在所有波次都健康之后跑。

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: db-migrate
  namespace: payment
  annotations:
    argocd.argoproj.io/hook: PreSync
    argocd.argoproj.io/hook-delete-policy: HookSucceeded
    argocd.argoproj.io/sync-wave: "-1"
spec:
  backoffLimit: 1
  activeDeadlineSeconds: 600
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: migrate
          image: ghcr.io/iinow/payment-migrator:1.42.0
          args: ["migrate", "--to", "latest"]
---
apiVersion: batch/v1
kind: Job
metadata:
  name: smoke-test
  namespace: payment
  annotations:
    argocd.argoproj.io/hook: PostSync
    argocd.argoproj.io/hook-delete-policy: HookSucceeded
    argocd.argoproj.io/sync-wave: "5"
spec:
  backoffLimit: 0
  activeDeadlineSeconds: 300
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: smoke
          image: ghcr.io/iinow/payment-smoke:1.42.0
          args: ["--base-url", "http://payment-api.payment.svc.cluster.local"]
```

这里要留意一点：Argo CD 只看钩子 Job **是否以 0 退出**。如果迁移以 0 退出但数据库状态不符合应用预期，Argo CD 照样进入下一波次。迁移本身的幂等性、前置检查和可回滚性要交给工具（Flyway、Liquibase、goose 等），schema 变更按扩展与收缩（expand-contract）的顺序拆分。健康检查类型和资源请求与限制见 [Kubernetes Probe 与资源设计](/zh/posts/k8s-probes-and-resources-design/)，Pod 终止时连接如何收尾见 [Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/)。

```mermaid
sequenceDiagram
  participant C as Argo CD 控制器
  participant K as 目标集群
  participant J as PreSync 迁移 Job
  participant S as PostSync 冒烟测试 Job
  C->>J: PreSync · 应用波次 -1
  J-->>C: Job 完成 exit 0
  C->>K: Sync 波次 0 Namespace · ConfigMap
  K-->>C: 确认 Healthy 后进入下一波
  C->>K: Sync 波次 1 Deployment · Service
  K-->>C: 确认 Healthy
  C->>S: 应用 PostSync 冒烟测试
  S-->>C: Job 完成 exit 0
  Note over C: 失败时执行 SyncFail 钩子 · 剪枝按波次逆序
```

## 4. Diffing、漂移与 Server-Side Apply

### 4.1 为什么同步完立刻又是 `OutOfSync`

刚同步完却显示 `OutOfSync`，多半不是 bug，而是系统做了 Argo CD 不知道的事：清单里有 Kubernetes 会丢弃的未知字段，变更 Webhook 或控制器改了字段，Helm 的 `randAlphaNum` 这类函数每次渲染结果不同，或者 HPA 重排了 `spec.metrics` 的顺序（kubernetes#74099）。这些字段用 `ignoreDifferences` 排除在比较之外；像 HPA 这样归属明确的字段，就按管理器（manager）忽略。

### 4.2 `ignoreDifferences` 与 `RespectIgnoreDifferences`

`spec.ignoreDifferences` 接受 `jsonPointers`（RFC 6902 JSON Pointer）、`jqPathExpressions`（JQ）和 `managedFieldsManagers`。路径里有 `/` 时换成 `~1`，比如 `node-role.kubernetes.io/worker` 标签写成 `/metadata/labels/node-role.kubernetes.io~1worker`。

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: payment-api
  namespace: argocd
spec:
  ignoreDifferences:
    - group: apps
      kind: Deployment
      jsonPointers:
        - /spec/replicas
    - group: '*'
      kind: '*'
      managedFieldsManagers:
        - kube-controller-manager
  syncPolicy:
    syncOptions:
      - RespectIgnoreDifferences=true
```

默认情况下，`ignoreDifferences` **只用于计算 Diff**。同步时 Argo CD 原样应用期望状态，补丁由线上状态、期望状态和 `last-applied-configuration` 三方合并算出。因此 Git 里写的 `spec.replicas: 3` 可能把 HPA 已经扩到的 5 又改回 3。打开 `RespectIgnoreDifferences=true` 后，Argo CD 会在应用前从期望状态里预先去掉被忽略的字段。但要记住，这个选项只在资源已经存在于集群时才生效，新建资源仍然按期望状态原样应用。

3.6 起，也可以直接在资源清单上加 `argocd.argoproj.io/ignore-differences` 注解。该注解只支持 `jsonPointers`，会与同一资源、类型对应的 `spec.ignoreDifferences` 条目合并，重叠时取范围更宽的规则。只想对 ApplicationSet 生成的某几个 Application 生效时很方便。

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: payment-api
  annotations:
    argocd.argoproj.io/ignore-differences: |
      jsonPointers:
      - /spec/replicas
```

### 4.3 避免与 HPA 冲突

HPA 直接写 `Deployment`、`StatefulSet` 的 `spec.replicas`。如果 Argo CD 一直拿这个字段和 Git 比较，应用会永远显示 `OutOfSync`；开了 `selfHeal` 时，Argo CD 还会把 HPA 扩出来的副本数拉回 Git 值，两边互相打架。标准做法是两步一起上。

- 在 `ignoreDifferences` 里加入 `Deployment` 和 `StatefulSet` 的 `/spec.replicas`；
- 设置 `RespectIgnoreDifferences=true`，同步时也不覆盖该字段。

用 `managedFieldsManagers: [kube-controller-manager]` 忽略 HPA 拥有的字段也行，但同一管理器写的其他字段也会被一起排除，范围偏大。显式点名 `spec.replicas` 更好读。HPA、KEDA、Karpenter 的行为以及 `spec.metrics` 排序问题，见 [Kubernetes 自动扩缩容实战设计](/zh/posts/k8s-autoscaling-hpa-keda-karpenter-design/)。

### 4.4 Server-Side Apply、Replace 与 Force

应用方式也是生产中经常遇到的选择。

| 选项 | 执行的命令 | 适用场景 | 注意 |
|---|---|---|---|
| 默认 | `kubectl apply`（客户端） | 普通资源 | `last-applied-configuration` 注解超过 262144 字节会失败 |
| `ServerSideApply=true` | `kubectl apply --server-side --force-conflicts` | 大 CRD、大 CR，或与其他工具共享字段所有权 | 字段所有者为 `argocd-controller`。部分清单需要 `Validate=false` |
| `Replace=true` | `kubectl replace` 或 `kubectl create` | 超出注解上限的大资源的替代方案 | 资源会被重建，可能造成故障。**优先于 `ServerSideApply=true`** |
| `Force=true` | 先 `kubectl delete` 再 `create` | Job 这类每次都要重建的资源 | 只在配合 `Replace=true` 或客户端应用时生效；`ServerSideApply` 下会被忽略，只生效 `--force-conflicts` |

Server-Side Apply 不使用 `kubectl.kubernetes.io/last-applied-configuration` 注解，262144 字节的上限就不存在了。处理 Gateway API 这类大 CRD 或大 CR 时几乎是必需的；从客户端应用迁移过来时，`ClientSideApplyMigration`（默认开启）会把原管理器的字段所有权转给 `argocd-controller`。不过 SSA 用 `--force-conflicts` 应用，如果和其他控制器争同一字段，可能悄悄夺走。像 HPA 的 `spec.replicas` 这样归属不同的字段，必须按 4.3 节先用 `ignoreDifferences` 处理好。大 CRD 的实战见 [Kubernetes Gateway API 实战设计](/zh/posts/kubernetes-gateway-api-design/)。

```yaml
spec:
  syncPolicy:
    syncOptions:
      - ServerSideApply=true
      - RespectIgnoreDifferences=true
      - PruneLast=true
```

## 5. Secret 管理策略

### 5.1 Argo CD 官方建议 —— 在目标集群注入

Argo CD 文档把 Secret 的填充方式分成两类，并**强烈建议在目标集群注入**。External Secrets Operator、Sealed Secrets、Secrets Store CSI Driver、Vault Secrets Operator 都属于这一类。反过来，像 argocd-vault-plugin（AVP）或 KSOPS 这样由 Argo CD 在渲染清单时把密钥值塞进去的方式并不推荐，理由有两点：安全和易用性。

1. **安全**：在目标集群注入，Argo CD 完全不需要接触密钥值。渲染期注入则要 Argo CD 处理密钥值，而 Argo CD **会把渲染后的清单以明文存进 Redis 缓存**，结果还会通过 repo-server 的 gRPC API 暴露。能访问 Redis 或 repo-server 的人就能读到密钥。
2. **易用**：目标集群注入时，密钥更新与应用同步是解耦的。渲染期注入时，Secret 一变清单就变，无关的发布也可能混入 Secret 变更一起应用。

如果实在避不开渲染期注入，Argo CD 文档建议用 NetworkPolicy 阻止直接访问 Redis 和 repo-server，并把 Argo CD 放在没有其他应用的专用集群里。它也与“Rendered Manifests”模式不兼容，这一点要记住。

```mermaid
flowchart TD
  A["Secret 在哪里注入"] --> B{"集群外有<br/>密钥存储吗"}
  B -->|"有"| C["External Secrets Operator<br/>external-secrets.io/v1"]
  B -->|"没有"| D{"把密文放进 Git<br/>在集群内解密吗"}
  D -->|"是"| E["Sealed Secrets<br/>或 Secrets Store CSI Driver"]
  D -->|"否"| F{"确实需要<br/>渲染期注入吗"}
  F -->|"是"| G["使用 AVP · KSOPS<br/>Redis 明文缓存<br/>必须配 NetworkPolicy"]
  F -->|"否"| H["密钥值在 Git 外管理<br/>清单只做引用"]
```

### 5.2 External Secrets Operator —— `external-secrets.io/v1`

ESO 是把 Vault、AWS Secrets Manager、GCP Secret Manager 等外部存储的值同步到集群内 `Secret` 的 operator。`v1.0.0` 于 2025-11-07 GA，2026-12-18 的 `v3.0.0` 彻底移除了 `v1beta1`，现在清单只能使用 `external-secrets.io/v1`。Argo CD 只管理 `ExternalSecret` 这个引用清单，装着密钥值的 `Secret` 由目标集群上的 ESO 创建。

```yaml
apiVersion: external-secrets.io/v1
kind: ClusterSecretStore
metadata:
  name: vault-backend
spec:
  provider:
    vault:
      server: https://vault.internal
      path: kv
      version: v2
      auth:
        kubernetes:
          mountPath: kubernetes
          role: external-secrets
          serviceAccountRef:
            name: external-secrets
            namespace: external-secrets
---
apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata:
  name: payment-db
  namespace: payment
spec:
  refreshInterval: 1h
  secretStoreRef:
    name: vault-backend
    kind: ClusterSecretStore
  target:
    name: payment-db-credentials
    creationPolicy: Owner
  data:
    - secretKey: password
      remoteRef:
        key: payment/db
        property: password
```

每隔 `refreshInterval`，ESO 会重新读取外部存储并更新 `Secret`。`target.creationPolicy: Owner` 让 ESO 生成的 `Secret` 归 ExternalSecret 所有，删除 ExternalSecret 时一并清理。对 Application 来说只要同步 ExternalSecret 清单就够了，和渲染期注入不同，Argo CD 缓存里不会留下密钥值。同步顺序用 PreSync 钩子或波次对齐，但别忘了 ESO 创建 `Secret` 所需的时间与 Argo CD 的钩子完成判定是两回事。

### 5.3 Sealed Secrets 与 Secrets Store CSI Driver

**Sealed Secrets** 用控制器的公钥把密钥值加密成 `SealedSecret` 资源提交到 Git，集群内的控制器用私钥解开并生成 `Secret`。它不依赖外部存储，Git 里留的是可提交的密文。代价是一旦丢掉控制器私钥就无法解密，换密钥时还要重新加密已有的 `SealedSecret`；作用域（strict、namespace-wide、cluster-wide）要取窄，避免被挪到别的命名空间复用。最新版本是 `v0.41.2`（2026-10-26）。

**Secrets Store CSI Driver** 把外部存储的密钥挂载成 Pod 卷。默认不创建 Kubernetes `Secret` 对象，只有 `syncSecret.enabled=true` 时才一并创建。它用 `rotationPollInterval` 轮询更新，每个节点上的 node plugin 访问存储。它适合以文件读取的 TLS 证书、凭证文件；应用如果用环境变量接收，就要打开 `syncSecret`。证书轮换与 mTLS 见 [TLS、mTLS 与 cert-manager 实战设计](/zh/posts/tls-mtls-cert-manager-production-design/)。

### 5.4 渲染期注入插件与 SOPS 的取舍

AVP（argocd-vault-plugin）读取 Application 上的注解，在渲染时由插件替换 Vault 值。KSOPS 则在渲染时由插件解密 SOPS 加密的文件。两者都方便，但渲染结果会以明文清单缓存在 Redis 并暴露在 repo-server API 上，这个结构性风险依然存在。如果继续用这种方式，至少要做到以下几点。

- 用 NetworkPolicy 禁止直接访问 Redis 和 repo-server（用 Source Hydrator 时还包括 commit-server）。
- 把 Argo CD 放在没有其他工作负载的专用集群。
- 清单和日志里不留密钥值，并定期轮换插件使用的存储令牌。

用 SOPS（age、KMS）加密 Git 文件本身，和 Sealed Secrets 类似：密钥在 Git 里只是密文。但一旦由 Argo CD 解密，明文清单就进了 Redis。Git diff 里看到的是密文，评审也困难，还要决定 age 密钥或 KMS 权限给哪些集群和团队。相反，如果由目标集群上的 ESO 直接从 KMS 或 Vault 读取，Argo CD 连密文都不碰。Secret 更新通常伴随 Pod 重启或滚动更新；用环境变量接收的值在重启前不会变化，因此无中断替换的顺序要以 [Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/) 为基准。

| 方式 | 密钥值存放位置 | Argo CD 是否看到明文 | 更新方式 | 适合场景 |
|---|---|---|---|---|
| ESO（`external-secrets.io/v1`） | Vault 或云上密钥存储 | 否 | `refreshInterval` | 有外部密钥存储的标准配置 |
| Sealed Secrets | Git 里的 `SealedSecret` | 否 | 提交新的 `SealedSecret` | 没有外部存储、只用 Git |
| Secrets Store CSI Driver | 外部存储（卷挂载） | 否 | `rotationPollInterval` | 以文件读取的证书和凭证 |
| AVP、KSOPS | Vault 或 Git 里的 SOPS 文件 | 是（Redis 缓存） | 清单变更时 | 迁移完成前的过渡方案 |

## 6. RBAC、AppProject 与 2026 年 12 月安全修复

### 6.1 用 AppProject 划定边界

每个 Application 都属于一个 AppProject。不指定时就是 `default`，这个项目在创建时允许 `sourceRepos: ['*']`、所有集群和命名空间以及所有类型的资源。`default` 可以修改但不能删除，所以生产中应给每个团队或服务建 AppProject，并把 `default` 的权限清空或降到最低。

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: payments
  namespace: argocd
spec:
  sourceRepos:
    - https://github.com/iinow/deploy-config.git
  destinations:
    - server: https://kubernetes.default.svc
      namespace: payments-*
  clusterResourceWhitelist: []
  namespaceResourceBlacklist:
    - group: rbac.authorization.k8s.io
      kind: RoleBinding
  roles:
    - name: deployer
      policies:
        - p, proj:payments:deployer, applications, get, payments/*, allow
        - p, proj:payments:deployer, applications, sync, payments/*, allow
```

`sourceRepos` 支持 `*`（单一路径段）和 `**`（所有下级路径）通配，也可以用 `!` 排除。不要用允许所有仓库的 `*`，尽量把仓库 URL 和路径写具体。`clusterResourceWhitelist` 留空，就完全不能创建集群级资源（ClusterRole、CRD、Namespace 等）。`namespaceResourceBlacklist` 用来挡住 RoleBinding、ServiceAccount 这类可能被用于提权的类型。AppProject 的 `roles` 定义只在该项目内有效的 RBAC 角色。

### 6.2 `argocd-rbac-cm` 与校验命令

已认证用户的默认权限由 `policy.default` 决定。**把 `policy.default` 设为 `role:readonly`** 更安全：默认策略给出的权限无法被 `deny` 规则拦截，开得太宽以后就很难收窄。权限写在 `policy.csv` 里，格式为 `p, <主体>, <资源>, <动作>, <对象>, <效果>`。`deny` 即使遇到同一对象上的 allow 规则也优先。

把 3.0 之后的变化落到 RBAC 写法上，是这样：

- `applications` 的 `update`、`delete` 只作用于 Application 本身。它管理的下级资源要修改或删除，得用 `update/*/Deployment/payments/payment-api` 这样 `<动作>/<组>/<类型>/<命名空间>/<名称>` 的模式单独授予。
- `logs, get` 从 3.0 起默认强制。要让别人看 Pod 日志，就在角色里明确写上 `logs, get`。
- 3.6 把回滚拆成了独立权限，不想让只有 `sync` 权限的人就能回滚时可以用上。

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-rbac-cm
  namespace: argocd
data:
  policy.default: role:readonly
  policy.csv: |
    g, iinow:platform, role:platform-admin
    p, role:platform-admin, applications, get, */*, allow
    p, role:platform-admin, applications, sync, */*, allow
    p, role:platform-admin, applications, create, payments/*, allow
    p, role:platform-admin, applications, update, payments/*, allow
    p, role:platform-admin, applications, update/*, payments/*, allow
    p, role:platform-admin, logs, get, payments/*, allow
    p, role:payments-deployer, applications, get, payments/*, allow
    p, role:payments-deployer, applications, sync, payments/*, allow
```

应用策略之前，先用 `argocd admin settings rbac validate` 校验语法，再用 `argocd admin settings rbac can` 检查某个主体的权限。这个命令既能读本地文件，也能直接读集群里的 `argocd-rbac-cm`，所以在 CI 里验证权限变更是可行的。

```bash
argocd admin settings rbac validate \
  --policy-file argocd-rbac-cm.yaml

argocd admin settings rbac can iinow:platform sync applications 'payments/payment-api' \
  --namespace argocd

argocd admin settings rbac can iinow:platform delete applications 'payments/payment-api' \
  --namespace argocd
```

### 6.3 2026 年 12 月的两个修复与 Helm `$ref`

2026 年 12 月 15 日公布的两个漏洞，都提供了在 repo-server（启用 Source Hydrator 时还包括 commit-server）上执行任意命令的路径。共同点是：只要能往仓库里放文件，或者能读取 Application，就能尝试。

| 项目 | `GHSA-43vj-mr2c-f2gw` | `GHSA-32j2-vqvw-hj3m` |
|---|---|---|
| 严重程度 | Critical，CVSS 9.9 | Critical，CVSS 9.9 |
| 被突破的是什么 | Kustomize `helmCharts` 的 `releaseName` 写成 `--post-renderer=/bin/sh`，会被 `helm template` 当成参数。Helm 3 以该 shell 作为 post-renderer 执行，并把渲染后的 chart 送到标准输入，chart 模板里的命令替换随即执行 | 提交一个指向仓库内 `.git` 的符号链接。repo-server 回写 `kustomization.yaml` 或 Helm 依赖标记时，或者 commit-server 写 hydration 文件时，跟随链接覆盖 `.git` 的 `HEAD`、`config`。Git 随后把克隆当成 bare 仓库，在下次 fetch 时执行已提交配置里的命令 |
| 条件 | `kustomize.buildOptions` 中的 `--enable-helm`、渲染器为 Helm 3、对单个 Application 有 `applications,get` 权限（例如 `role:readonly`）。在通过 `GetManifestsWithFiles` 上传文件生成清单时触发，不需要 Sync | 1.8.0 及以上。Kustomize 路径（能查看 Application 并往被跟踪仓库的任意分支推送）、Helm 路径（两个 Helm 来源的 Application 跟踪同一仓库时的竞态）、Source Hydrator 路径（往 hydration 分支推送；Beta 功能，默认关闭） |
| 影响范围 | v2.1.0 及以上（2.x 无补丁），3.0.0–3.4.18 / 3.5.0–3.5.12 / 3.6.0–3.6.6 | v1.8.0 及以上（v1.7.14 及以下不受影响），3.0.0–3.4.18 / 3.5.0–3.5.12 / 3.6.0–3.6.6 |
| 补丁 | 3.4.19、3.5.13、3.6.7 —— 供 kustomize 使用的 helm wrapper 拒绝 `--post-renderer`、`--post-renderer-args` 并校验 release 名称 | 3.4.19、3.5.13、3.6.7 —— Git 只在显式指定时才接受 bare 仓库，镜像的系统 gitconfig 也同步了该设置 |
| 缓解措施 | 去掉 `--enable-helm`，或换成 Kustomize 5.8.2 及以上。Helm 4 只接受 post-renderer 插件名而不接受可执行文件，所以 3.5+ 的默认配置不满足这条路径；3.4 内置的是 Helm 3.19.4 | 在 repo-server 和 commit-server 挂载含 `[safe] bareRepository = explicit` 的 `/etc/gitconfig`；如果用了 Git LFS，保留原有过滤器设置 |

不打补丁的话，两者用“一次推送”或“只读账号”就能成立。反过来说，收窄能推送被跟踪仓库的人和能读取 Application 的人，也能缩小影响。但根治还是打补丁，3.4.19、3.5.13、3.6.7 是同时修掉这两个漏洞的版本。

第三个补丁在 Helm 本身。`GHSA-93vf-7wpc-3qjq`（Medium）是解析 `values.schema.json` 的外部 `$ref`（`http://`、`https://`、`file://`）时可能造成内存耗尽和有限盲 SSRF 的问题。Helm v4 4.3.2 及以下、v3 3.22.1 及以下受影响；Helm 4.3.3 和 3.22.2 直接拒绝外部 `$ref`。Argo CD 在 12 月 10 日的 `3.6.6` 中把内置 Helm 从 4.3.2 升到 4.3.3，带上了这个修复。因此，如果 chart 的 schema 引用了外部 URL，生成清单可能报 `external schema $ref resolution is not supported: <url>`。正确的修法是把定义内联到 chart 里；只有改不了 chart 时，才设 `spec.source.helm.skipSchemaValidation: true`，这会关闭 chart 值 schema 校验的全部内容，而不只是外部引用。

### 6.4 升级与运维清单

- [ ] 用 `argocd version` 确认服务端、CLI 版本以及内置 Helm、Kustomize 版本。如果不是 3.6.7、3.5.13、3.4.19 之一，现在就升。
- [ ] 升级时用 `kubectl apply -n argocd --server-side --force-conflicts -f ...` 应用整套清单，因为 Argo CD CRD 超过了客户端应用的容量上限。
- [ ] 不能马上升级就先做临时措施：从 `kustomize.buildOptions` 去掉 `--enable-helm`，给 repo-server 和 commit-server 挂载 `safe.bareRepository = explicit` 的 gitconfig，收窄能推送被跟踪仓库和持有 `applications,get` 的账号。
- [ ] 检查是否有自行构建的 Helm、Kustomize 二进制或 `kustomize.path.<version>` 配置，有的话换成已修复版本（Helm 4.3.3 或 3.22.2、Kustomize 5.8.2 及以上）。
- [ ] `values.schema.json` 用了外部 `$ref` 的 chart，在升到 3.6.6 及以上之前先用 `helm template` 验证。
- [ ] 清空 `default` AppProject 的权限，在按团队、服务划分的 AppProject 里明确写出 `sourceRepos`、`destinations`、`clusterResourceWhitelist`。
- [ ] 在 `argocd-rbac-cm` 设置 `policy.default: role:readonly`，只给需要的角色单独授予 `update`、`delete`、`logs`、`rollback`，并用 `argocd admin settings rbac can` 验证。
- [ ] 给 repo-server 和 Redis 加 NetworkPolicy，条件允许时把 Argo CD 放到专用的管理集群。
- [ ] 把 Secret 迁到目标集群注入（ESO `external-secrets.io/v1`、Sealed Secrets、CSI）。如果继续用 AVP、KSOPS，就落实 5.4 节的缓解措施。
- [ ] HPA 使用的 `spec.replicas` 等字段，用 `ignoreDifferences` 和 `RespectIgnoreDifferences=true` 一直保护到同步阶段。
- [ ] 大 CRD、大 CR 用 `ServerSideApply=true` 应用，并把 `Replace=true` 优先于 `ServerSideApply` 这一点告诉团队。
- [ ] 发布前把数据库迁移放进 `PreSync` Job、冒烟测试放进 `PostSync` Job，钩子 Job 不用 `ttlSecondsAfterFinished`。
- [ ] 用 ApplicationSet 时定好 `goTemplateOptions: ["missingkey=error"]` 以及 `applicationsSync`、`preserveResourcesOnDeletion` 策略，并清楚模板改动会传播到所有服务。

---

GitOps 的价值在于“集群里应用了什么，可以用 Git 历史解释”。要守住这个承诺，就得先划好仓库与权限的边界，用 ApplicationSet 和波次声明部署顺序，再用 `ignoreDifferences` 和 Server-Side Apply 管住漂移。还有，像 2026 年 12 月这两例条件很低的 repo-server 漏洞，补丁公布后几天内就可能出现攻击代码，所以升级到 `3.6.7`、`3.5.13`、`3.4.19` 要排在所有事情之前。把 Secret 从 Argo CD 的渲染路径移出、放到目标集群，是紧随其后的最大风险削减。
