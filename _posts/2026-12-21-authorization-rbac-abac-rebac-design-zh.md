---
layout: post
title: "Authorization 实战设计：RBAC、ABAC、ReBAC、OpenFGA、OPA 与 Spring Security 7"
summary: "从认证与授权的边界、RBAC、ABAC、ReBAC 的选型，到 OpenFGA 1.23、OPA 1.23、Spring Security 7.2 与 PostgreSQL RLS 性能陷阱的实战设计。"
image: /img/og/authorization-rbac-abac-rebac-design-zh.png
image_alt: "Authorization 实战设计：RBAC、ABAC、ReBAC、OpenFGA、OPA 与 Spring Security 7"
category: 开发
lang: zh
ref: authorization-rbac-abac-rebac-design
permalink: /zh/posts/authorization-rbac-abac-rebac-design/
---

<dl class="facts">
  <div><dt>OpenFGA</dt><dd>v1.23.1</dd></div>
  <div><dt>OPA</dt><dd>v1.23.3</dd></div>
  <div><dt>Security</dt><dd>7.2.1</dd></div>
  <div><dt>数据库隔离</dt><dd>RLS</dd></div>
</dl>

授权事故很少表现为“忘了验签”，更多是**认证通过了，授权却在某处缺失，或者只在错误的层做了检查**。JWT 签名有效，但换成另一个租户的文档 ID 仍然返回 200；管理员角色检查有了，“只能看自己创建的文档”却没写。授权不像认证那样一个中间件就能结束，它需要在一条线上串起模型选择、策略引擎、框架集成和数据库隔离。

本文以 2026 年 12 月的基线——**OpenFGA v1.23.1**（2026-12-10）、**OPA v1.23.3**（2026-12-16）、**Spring Security 7.2.1**（2026-12-18，Spring Boot 4.2.0 对应 7.2.0）和 **PostgreSQL 18**——把授权设计分成六个部分。

1. 认证与授权的边界，以及 RBAC、ABAC、ReBAC 的选择标准
2. OpenFGA v1.23.1——ReBAC 建模、查询与一致性
3. OPA v1.23.3——Rego v1 与 v2、策略包、安全注意事项
4. Spring Security 7.2——方法安全与自定义 `AuthorizationManager`
5. PostgreSQL RLS 的性能陷阱与索引模式
6. 分层授权架构、运维与迁移检查清单

认证（登录与令牌）部分以 [OAuth 2.0 与 OIDC 实战设计](/zh/posts/oauth2-oidc-pkce-bff-design/)和 [JWT 认证与 Refresh Token Rotation 实战设计](/zh/posts/jwt-refresh-token-design/)为前提。租户隔离见 [多租户架构实战设计](/zh/posts/multitenancy-architecture-design/)，索引见 [PostgreSQL 索引实战设计](/zh/posts/postgresql-index-design/)。

## 1. 认证与授权的边界：RBAC、ABAC、ReBAC

### 1.1 认证结束的地方，授权开始

- **认证（Authentication）**：“你是谁”。OIDC 的 `id_token`、JWT 访问令牌、会话 Cookie 给出答案。
- **授权（Authorization）**：“你能否对这个资源执行这个动作”。输入是主体（subject）、动作（action）、资源（resource）以及时间、IP、MFA 状态等上下文（context）。

HTTP 状态码也区分两种失败。按 RFC 9110，`401 Unauthorized` 表示凭证缺失或无效，必须带 `WWW-Authenticate` 头；`403 Forbidden` 表示已认证但无权限。需要隐藏资源是否存在时，往往返回 404 而不是 403（例如其他租户的文档 ID）。

令牌只是授权的输入，不是决定。`sub`、`aud`、`scope`、`roles`、`tenant_id` 等声明是**签发时刻的快照**，撤销权限后到令牌过期前仍然有效。需要实时性的决定必须从策略决策点（PDP）或数据库重新读取，而不是依赖令牌声明。令牌存放位置与即时失效见 [JWT 认证与 Refresh Token Rotation 实战设计](/zh/posts/jwt-refresh-token-design/)中的 `jti` 黑名单、`token_version` 等机制。

### 1.2 RBAC：角色、权限与角色层级

**RBAC（Role-Based Access Control）**把权限绑定到角色，再把角色授予用户。NIST 的 RBAC 模型（1996，ANSI INCITS 359-2004）在核心 RBAC 之上定义了角色层级和职责分离（静态与动态 SoD）。

- **适用场景**：管理后台的功能权限、组织内的岗位分离、按路径的粗粒度检查（`/api/admin/**` 需要 `ROLE_ADMIN`）。
- **局限 1——角色爆炸（role explosion）**：租户 × 组织 × 项目 × 例外的组合相乘，角色会膨胀到几百个。“这个项目的审批人”这种绑定到单个资源的角色只能按用户和项目逐一授予，静态角色无法维持。
- **局限 2——对象级所有权**：“只能看我创建的文档”“只看分享给我的文档”，不做“每用户一个角色”就无法表达。
- **局限 3——缺少上下文**：“非工作时间需要两名审批人”“超过 1000 万的金额需要财务”“只允许公司 IP 段”，用角色定义表达并不自然。

### 1.3 ABAC：属性与条件的策略

**ABAC（Attribute-Based Access Control）**根据主体（`user.department`、clearance、`mfa`、`tenant_id`）、资源（`resource.classification`、owner、`tenant_id`）、动作和环境（`context.time`、IP、geo）的属性评估策略。NIST SP 800-162（2014）是这一模型的参考文档。

- **优点**：直接表达条件和上下文，策略与代码分离。租户、组织和金额上限可以写在同一种策略语言里。
- **弱点**：属性可信度依赖人。如果 `user.department` 昨天因组织调整而改变，策略输入还是旧值，决定也就过时了。策略变大后测试、调试和审计都变难，每次决定还要查询属性。
- **适用场景**：时间、网络、金额、风险等环境条件，合规策略（WORM、基于同意的访问），以及需要把同一套策略下发到多个服务的组织。

### 1.4 ReBAC：从关系图推导权限

**ReBAC（Relationship-Based Access Control）**源自 Google 公开的 **Zanzibar**（USENIX ATC 2019）。它不把权限表达为用户的属性或角色，而是**对象与用户之间的关系**。

- 关系元组写作 `object#relation@user`，例如 `document:roadmap#viewer@user:anne`、`document:roadmap#viewer@group:eng#member`、`folder:docs#viewer@user:*`。
- 权限由关系的并集、交集、差集以及继承（`viewer from parent`）推导：“文件夹的查看者是文档的查看者”“组成员是编辑者，编辑者是查看者”。
- 除了 Check（“anne 能看这份文档吗”），**ListObjects**（“anne 能看哪些文档”）这类反向查询是一等公民。对有分享功能的产品（文档、网盘、项目管理、SaaS 成员关系）非常自然。

局限在于时间和属性条件。“授予后 24 小时内有效”难以仅靠关系模型表达，需要组合**条件关系**（2.6 节）或 ABAC 引擎。图越深越宽，查询成本越高，而且领域数据与元组存储的一致性要靠 Outbox 之类的机制维护（[Transactional Outbox 模式实战设计](/zh/posts/transactional-outbox-pattern/)）。

### 1.5 三种模型的比较与选择

| 模型 | 决定输入 | 优势 | 局限 | 典型用途 |
|---|---|---|---|---|
| RBAC | 用户→角色→权限，角色层级 | 简单、快、易懂 | 角色爆炸；对象所有权与上下文弱 | 管理后台、路径级访问控制 |
| ABAC | 主体、资源、动作、环境属性 | 条件、上下文、合规 | 属性可信度、策略复杂度、查询成本 | 金额上限、工作时间、IP、风险策略 |
| ReBAC | 对象与用户的关系元组、继承 | 分享、所有权、反向查询 | 条件表达能力有限、图成本、同步 | 文档分享、组织/团队/项目成员关系 |

```mermaid
flowchart TD
  A["决定需要哪些输入?"] -->|"只有角色和岗位"| B["RBAC：角色与权限、角色层级"]
  A -->|"时间、IP、属性、金额等条件"| C["ABAC：属性策略，OPA 等引擎"]
  A -->|"对象级所有者、分享、继承"| D["ReBAC：关系元组与图，OpenFGA"]
  C --> E["在同一条决定路径中组合 ABAC 与 ReBAC"]
  D --> E
  B --> F["评估 Spring Security 的角色层级与方法安全是否足够"]
  E --> G["一起设计缓存、一致性、fail-closed 与审计日志"]
  F --> G
```

实践中很少只选一种。**RBAC 守住粗粒度入口，对象级交给 ReBAC 或 PDP，时间和属性条件用 OPA 策略或条件关系叠加。**

## 2. OpenFGA v1.23.1：ReBAC 建模、查询与一致性

### 2.1 从 Zanzibar 到 OpenFGA

OpenFGA 是由 Okta 背景团队打造的开源授权引擎，把 Zanzibar 论文的数据模型（元组存储加用户集重写规则）以 API 形式提供。它于 2022 年 9 月作为沙箱项目加入 CNCF，2025 年 10 月 28 日晋升为孵化项目，也是 Auth0 FGA 的基础。

核心对象有四个。

- **Store**：租户或环境级的隔离空间。
- **Authorization model**：定义类型、关系和条件的版本化文档（`authorization_model_id`）。
- **Relationship tuple**：`object#relation@user` 形式的存储单元。
- **查询 API**：Check、BatchCheck、ListObjects、ListUsers、Expand、Read、ReadChanges。

### 2.2 模型 DSL：类型、关系与继承

OpenFGA 的 DSL 用于 Playground、CLI 和 IDE 插件；API 收到的是同一内容的 JSON。

```fga
model
  schema 1.1

type user

type group
  relations
    define member: [user, group#member]

type folder
  relations
    define parent: [folder]
    define owner: [user]
    define editor: [user, group#member] or owner
    define viewer: [user, group#member] or editor or viewer from parent

type document
  relations
    define parent_folder: [folder]
    define owner: [user]
    define editor: [user, group#member] or owner
    define viewer: [user, user:*, group#member] or editor or viewer from parent_folder
    define can_share: owner or editor
    define can_read: viewer
```

- `[user, group#member]` 是**直接关系类型限制**。只有这些类型的对象能作为该关系的用户写入元组。带 `#` 的 `group#member` 是**用户集（userset）**，表示该组的所有成员都是用户。
- `user:*` 是绑定类型的公开访问（type-bound public access）。它表达链接分享中的“所有用户”，但滥用会破坏租户隔离，只用于真正公开的资源。
- `or`、`and`、`but not` 组合并集、交集、差集；`viewer from parent` 引用另一个对象的关系。
- **把关系与权限分开。** `viewer` 是授予的关系，`can_share`、`can_read` 是从关系派生的权限。`can_share` 没有直接关系类型限制，不能写成元组，始终由 `owner`、`editor` 计算。
- 写入模型会生成新版本。请求不带 `authorization_model_id` 时使用最新模型；为了防止发布过程中模型变化，把模型 ID 固定在应用部署上更安全。

### 2.3 关系元组与 Write API

元组写成 `document:roadmap#owner@user:anne`。对应上面模型的几个例子：

```text
document:roadmap#owner@user:anne
document:roadmap#viewer@group:eng#member
group:eng#member@user:bob
folder:engineering#viewer@folder:engineering#editor
```

`POST /stores/{store_id}/write` 的请求体由 `writes.tuple_keys` 和 `deletes.tuple_keys` 组成。实践中常被忽略的一点是：**Write API 默认不是幂等的**。

- 重复写入已存在的元组，或删除不存在的元组，会返回错误。
- 要允许重试和重复导入，在 `writes` 上设 `"on_duplicate": "ignore"`，在 `deletes` 上设 `"on_missing": "ignore"`。
- 同一请求混用 ignore 与 error 操作时，更严格的 error 优先；只要有一项失败，整个事务回滚。
- 单次 Write 默认最多 **100 个元组**（`max-tuples-per-write`），大批量回填要分批。

### 2.4 Check、BatchCheck、ListObjects：哪个 API 回答哪个问题

| API | 问题 | 实践要点 |
|---|---|---|
| Check | “user:X 对 object:Z 是否有 relation Y” | 单个决定；会解析模型的全部重写规则，而非只看元组是否存在 |
| BatchCheck | “一次检查多个 (user, relation, object)” | 每请求默认 **50 个**（`max-checks-per-batch-check`），每项需要唯一 `correlation_id`（最多 36 字符）。官方文档提示少于 10 个时并行 Check 可能更快 |
| ListObjects | “user:X 对哪些 type T 对象拥有 relation Y” | 反向查询；分页（`page_size`、`continuation_token`） |
| ListUsers | “谁对 object:Z 拥有 relation Y” | 需要用户列表时 |
| Expand | “这个关系由哪棵树成立” | 调试与解释 |
| Read / ReadChanges | 已存元组查询 / 变更日志 | 同步、审计、重建 |

```json
{
  "tuple_key": {
    "user": "user:anne",
    "relation": "can_read",
    "object": "document:roadmap"
  },
  "contextual_tuples": [],
  "context": {},
  "consistency": "MINIMIZE_LATENCY"
}
```

- **搜索与授权混用**是最常见的陷阱。列表页对 N 条文档逐个 Check 会变成 N+1。用 `ListObjects` 取 ID 列表，或者先在数据库里过滤排序，再用 `BatchCheck` 筛选——即“search with permissions”模式。
- **contextual tuples** 是只在本次请求有效的临时元组，可附加到 Check、BatchCheck、ListObjects、ListUsers、Expand。若数据库中已有相同元组，请求中的元组优先。用于尚未保存的“草稿分享”之类的关系，官方文档给出的上限是每请求 **100 个**。
- Check 不会告诉你“为什么被拒绝”。调试策略用 Expand 或模型测试（`fga model test`）。

### 2.5 一致性：还没有 Zookie，用 consistency 偏好

Zanzibar 论文里有 Write 返回的一致性令牌 **Zookie**。但 OpenFGA 官方文档（2026-09 更新）写的是“正在考虑在未来版本中提供类似功能”。**当前 OpenFGA 没有 Zookie。** 取而代之的是每个请求的 `consistency` 偏好。

| 值 | 行为 |
|---|---|
| `MINIMIZE_LATENCY`（默认） | 开启缓存时从缓存返回 |
| `HIGHER_CONSISTENCY` | 跳过缓存，直接查询数据库（配置了只读副本则查主库） |

- **缓存默认关闭。** 关闭时即使 `MINIMIZE_LATENCY` 也是强一致。问题出在开启 Check 缓存（`check-query-cache-enabled`、`check-iterator-cache-enabled`）之后：刚写完元组就用 `MINIMIZE_LATENCY` Check 受影响的关系，可能拿到旧的缓存结果。
- 实践模式遵循文档建议：**根据资源的修改时间在运行时选择**。分享变更时更新领域表的 `modified_at`；在缓存 TTL 内被修改过的资源用 `HIGHER_CONSISTENCY`。所有请求都带 `HIGHER_CONSISTENCY` 代价很大。
- **只读副本**：v1.22.0 增加了 MySQL 只读副本（`--datastore-secondary-uri`），PostgreSQL 也有相同配置。非 `HIGHER_CONSISTENCY` 的读取走副本，而 `GetStore`、`ListStores`、`ReadAssertions`、`ReadAuthorizationModel(s)`、`FindLatestAuthorizationModel`、`ReadChanges` **无论一致性设置如何都走副本**。有复制延迟时，写入后立刻读取可能看到旧值。
- 条件关系与缓存一起使用时，务必查看安全补丁历史。1.13.1 修复了条件 + Check 缓存返回错误结果的问题（CVE-2026-33729），1.14.0 修复了同一元组的 BatchCheck 重复项问题（CVE-2026-34972）。使用 v1.23.1 及以上更安全。

```mermaid
sequenceDiagram
  participant App as 应用
  participant FGA as OpenFGA
  participant DB as PostgreSQL
  App->>FGA: Write 元组, document:roadmap viewer 指向 group:eng member
  FGA->>DB: 事务保存元组
  DB-->>FGA: 提交
  FGA-->>App: 200 OK
  App->>FGA: Check user:anne, can_read, document:roadmap, HIGHER_CONSISTENCY
  FGA->>DB: 跳过缓存直接查询
  DB-->>FGA: 关系评估所需行
  FGA-->>App: allowed true
  Note over App,FGA: MINIMIZE_LATENCY 在开启缓存时可能看不到刚写入的元组
```

### 2.6 条件关系：用 CEL 叠加 ABAC

条件关系（conditional relationship tuples）给关系附加 CEL 表达式，表达“关系存在，但只有条件满足时才有效”。这是把 ABAC 融入 Zanzibar 类引擎最实用的方式。

```fga
type document
  relations
    define viewer: [user with non_expired_grant]

condition non_expired_grant(current_time: timestamp, grant_time: timestamp, grant_duration: duration) {
  current_time < grant_time + grant_duration
}
```

写入元组时同时带上条件名和保存的上下文。

```json
{
  "writes": {
    "tuple_keys": [
      {
        "user": "user:anne",
        "relation": "viewer",
        "object": "document:roadmap",
        "condition": {
          "name": "non_expired_grant",
          "context": {
            "grant_time": "2026-12-20T00:00:00Z",
            "grant_duration": "24h"
          }
        }
      }
    ]
  }
}
```

- Check、ListObjects、ListUsers 等查询在请求的 `context` 中传 `current_time`。元组中保存的上下文与请求上下文合并，**相同键以元组中保存的值为准**。
- 支持的参数类型有 `int`、`uint`、`double`、`bool`、`bytes`、`string`、`duration`、`timestamp`、`any`、`list<T>`、`map<T>`、`ipaddress`。IP 允许段、时间窗口、套餐上限都可以写成条件。
- 元组上保存的条件上下文上限 32KB，服务器请求上限 512KB。缺少上下文参数会导致条件求值失败；1.22.1 修复了 ListObjects 返回“Internal Server Error”而不是条件错误的问题。
- **Dynamic Conditions** 在 v1.21.0 以实验功能加入，需要实验开关，生产依赖要谨慎决定。

### 2.7 到 v1.23.1 的变更

| 版本 | 日期 | 实践上重要的变化 |
|---|---|---|
| v1.23.1 | 2026-12-09/10 | PostgreSQL `pgx` v5.13.0：请求取消时关闭健康连接池连接（#3339）、轮换后的客户端证书未生效直至重启（#3428）修复 |
| v1.23.0 | 2026-11-20 | 类型化查询 AST 与 `Querier` 接口（#3316，对实现自定义 `RelationshipTupleReader` 的库使用者是破坏性变更）、CEL 依赖迁移至 `cel.dev/cel-go` v0.33.2（#3391）、`FindLatestAuthorizationModel` 只读取最新模型的行（#3377）、grpc-gateway v2.33.0 不再转发 `Grpc-Metadata-*` 并拒绝格式错误的查询参数（#3363） |
| v1.22.0 | 2026-10-06 | 支持 MySQL 只读副本（`--datastore-secondary-uri`，#3290）；最低 Go 1.26.0 |
| v1.21.0 | 2026-09-20 | Dynamic Conditions 实验功能（#3313） |
| v1.14.0 | 2026-04-03 | 内置 Playground 默认关闭并弃用；修复 BatchCheck 重复元组问题（CVE-2026-34972） |
| v1.13.1 / v1.13.0 | 2026-03 | 修复条件 + 缓存的 Check 错误结果（CVE-2026-33729）/ AuthZEN 1.0 实验支持（#2875） |

### 2.8 建模与运维陷阱

- **不要把权限写成元组。** `can_read`、`can_share` 等派生权限只在模型中计算；元组里存 `owner`、`editor`、`viewer` 这样的事实。
- **领域数据库与元组的一致性**：领域事务提交和 OpenFGA 写入无法放进同一个事务。提交后 OpenFGA 写入失败会留下缺失的权限，需要用 [Transactional Outbox 模式实战设计](/zh/posts/transactional-outbox-pattern/)中的发件箱 + 重试 + 幂等写入（`on_duplicate: "ignore"`）对齐。
- **孤儿元组**：删除文档时也要删除指向它的元组。设置定期任务把 `Read` 结果与领域表对账。
- **深层递归**：文件夹树和 `group#member` 嵌套会增加图遍历成本。`but not`（黑名单）与 `group#member` 重叠时可能出现意外排除，务必保留测试。
- **模型测试**：用 OpenFGA CLI 的 `.fga.yaml` 测试在 CI 中验证各模型版本的期望决定。模型变更只新增版本，回滚就是把 `authorization_model_id` 指回旧版本。

## 3. OPA v1.23.3：Rego v1 与 v2、策略包与安全注意事项

### 3.1 OPA 把决定变成数据

**OPA（Open Policy Agent）**是把策略决策点从应用中剥离出来的 CNCF 毕业项目。应用在执行点（PEP）组装输入，发送到 OPA 的 Decision API（`POST /v1/data/authz/allow`）；OPA 合并 Rego 策略与数据包后返回决定。

- **输入**：`{"input": {"user": {...}, "action": "...", "resource": {...}, "context": {...}}}`
- **策略**：`package authz` 下的 Rego 模块，以及 `data` 文档（角色矩阵、拒绝名单等）
- **工具**：`opa eval`、`opa test`、`opa check`、`opa fmt`、`opa build`、Regal 检查器
- **嵌入**：可编译为 Wasm 或 IR，嵌入 Envoy、网关或服务；在 Kubernetes 上由 Gatekeeper 评估准入策略。

如果说 OpenFGA 是专为“关系”打造的存储，OPA 就是评估任意属性和策略的通用引擎。用 OPA 模仿 ReBAC 也可以，但图数据导入、对账和反向查询都要自己做。

### 3.2 Rego v1 基线：OPA 1.0.0（2024-12-20）之后

OPA 1.0 把此前需要 `import rego.v1` 的语法变成了默认。

- 规则体必须写 **`if`**，多值规则（集合、对象）必须写 **`contains`**。
- `every`、`in` 等关键字无需 import。
- 以前只有 `opa check --strict` 才报的重复 import 和互相遮蔽的 import 现在是默认错误。
- 标准模式是 `default allow := false` 实现默认拒绝，再用 `deny contains msg if { ... }` 生成拒绝原因集合。

```rego
package authz

default allow := false

allow if {
    input.action == "document.read"
    some role in input.user.roles
    role in data.role_permissions[input.resource.type].read
    not deny
}

deny contains msg if {
    not input.user.mfa
    input.action == "document.download"
    glob.match("*.secret", ["."], input.resource.name)
    msg := sprintf("MFA is required to download %s", [input.resource.name])
}
```

- `some role in input.user.roles` 与 `role in data...` 中，`in` 同时做成员检查和遍历，旧的 `some role; input.user.roles[_] == role` 缩成一行。
- 只要有一个绑定使规则为真，规则就成立。`not deny` 仅在 `deny` 集合为空时为真。
- 把拒绝原因作为字符串返回，API 层可以直接用于日志和响应。

也可以把关系图作为 OPA 数据来评估 ReBAC。`graph.reachable(graph, initial)` 是返回从初始节点可达节点集合的内置函数。

```rego
is_related(user_id, object_id) if {
    reachable := graph.reachable(data.folder_edges, {object_id})
    some node in reachable
    user_id in data.viewers[node]
}
```

### 3.3 Rego v2：`import rego.v2`（OPA v1.22.0，2026-10-29）

v1.22.0 增加了 **`import rego.v2`**。一条 import 同时启用 `and`、`or` 关键字和改进后的 `not` 语义，取代 `future.keywords.and`、`future.keywords.or`、`future.keywords.not`；在 v0 模块中还会隐含 `rego.v1`。它由 `rego_v2_import` capability 开关控制。

```rego
package example

import rego.v2

allow if input.user.admin or not (input.user.suspended or input.user.locked)
```

- 可以在包 manifest 中声明 `rego_version: 2`，或用 `file_rego_versions` 按文件标记；Go API 接受 `ast.RegoV2`。以这种方式加载的模块中，`import rego.v2` 是冗余的 no-op。
- v2 仍是可选项。策略规模不大时 v1 足够，等 `or`、`and` 增多再迁移更稳妥。

### 3.4 包与分发：v1.23.0 的破坏性变更

策略包是包含 `policy.rego`、`data.json` 和 `.manifest` 的目录或 `.tar.gz` 归档。OPA 服务器通过 bundle 插件定期拉取。

**v1.23.0（2026-11-26）把包根目录固定为存放 `.manifest` 的目录。** 之前根目录随加载路径变化。

- 目录包（`opa build -b`、`opa run -b` 等）以包含 `.manifest` 的目录为根，其上的文件不属于包。`opa build`、`opa sign` 会对被排除文件告警，其他命令不告警，所以不要让含测试用 `.manifest` 的目录被当作包加载。
- 从磁盘读取的 tarball 包必须在根目录有 `.manifest`。通过 HTTP、OCI 获取的包仍可加载但会告警，**未来版本将拒绝加载**，需要用 `opa build` 重新构建。
- 签名（`.signatures.json`）中的文件名改为相对包根的 `/` 分隔路径，旧版本签名的包必须重新签名。

```yaml
services:
  bundle_server:
    url: https://bundles.example.com

bundles:
  authz:
    service: bundle_server
    resource: authz/bundle.tar.gz
    polling:
      min_delay_seconds: 10
      max_delay_seconds: 60
```

- 在 OPA 中配置验证公钥后，签名不匹配的包会被拒绝。包分发是“不部署服务就能改策略”的通道，必须同时具备签名、访问控制和审计。
- v1.23.0 的其他变化：Compile API 增加 Lucene（Solr）目标、MySQL 编译目标加固（拒绝 `startswith`、`endswith`、`contains`）、规则索引器性能改进、新增 `json.pointer_escape` 内置函数。

```mermaid
flowchart TD
  A["API 请求"] --> B["PEP：组装 input (subject, action, resource, context)"]
  B --> C["查询 OPA Decision API"]
  C --> D{"策略评估结果"}
  D -->|"allow true，deny 为空"| E["允许请求"]
  D -->|"其他"| F["403 Forbidden 并记录原因"]
  G["包服务器"] -->|"定期轮询，校验签名"| H["OPA 包加载器"]
  H --> D
  D --> I["决策日志，PII 脱敏后发送"]
```

### 3.5 v1.23.3 的 7 项安全修复：挡住了什么

**v1.23.3（2026-12-16）**是包含 7 项安全修复的补丁版本。算上 1.23.2（2026-12-09），12 月共有 8 项。除了常被引用的 5 项，Policy API 保护和优化构建相关的 2 项也必须关注。

| GHSA | 问题 | 影响范围 | 实践应对 |
|---|---|---|---|
| GHSA-5g9p-48c5-fv9h | 常量 `glob.match` 模式匹配的值中含反斜杠时，规则索引会跳过该规则，从而绕过 deny | 0.13.0–1.23.2（Wasm、`--disable-indexing` 除外） | 升级到 1.23.3 之前先拒绝匹配值中的反斜杠 |
| GHSA-7f3v-xhx9-r8wj | Wasm 中 `json.is_valid("true")` 释放 interned 布尔值，破坏模块内存，之后无关请求得到错误结果 | 0.37.0–1.23.2 编译的 Wasm | 用 1.23.3 **重新编译**。直接求值与 IR 不受影响 |
| GHSA-3vxw-p2w9-mgrj | 对象推导式覆盖哈希冲突的键（`["db","delete"]` 与 `["delete","db"]`）时会丢失同桶其他键，使 `deny` 查找 fail-open | 1.8.0–1.23.2，数组/集合/对象作为键 | 升级。字符串键与部分规则不受影响 |
| GHSA-j899-53v3-qr3r | `object.subset` 在 `super` 为数组、`sub` 为集合时，重复元素可顶替缺失元素而返回 true | 0.43.0–1.23.2 | 若用 `object.subset(input.approvals, set)` 校验审批列表，立即升级 |
| GHSA-23v7-jj5x-3vqm | `opa build -O` 与多 entrypoint 组合时，优化可能错误评估否定 | `-O` 构建且多个 entrypoint | 不用 `-O`，或按 entrypoint 分包；升级后重新构建 |
| GHSA-vr2q-gvqr-8546 | Policy API 现在默认拒绝 `system` 包（此前拥有 PUT 权限即可定义 `system.authz` 接管授权） | 所有服务器 | 若通过 `/v1/policies/<id>` 管理 `system.*`，配置 `server.apis.policy.protected_packages`、`allowed_packages`（启动时读取） |
| GHSA-9fg8-2894-vcxm | 部分求值与优化构建删掉了仅在 `not` 中使用的变量的 defined-check，使优化后的策略放行原策略拒绝的输入 | `opa build -O 2` 等优化 + 可能未定义的值 | 不优化不受影响；升级后重新构建优化包 |
| （1.23.2）GHSA-3286-9922-cjp3 | 返回集合值的单值规则与同一引用的 `contains` 规则会修改共享 interned 空集合，污染整个进程的后续决定 | 0.56.0–1.23.1（interned 路径自 1.5.0） | 使用 1.23.2+；不要在同一引用放两种规则形态 |

- 此外，1.23.3 将 `golang.org/x/net` 更新到 v0.64.0，并修复对象键冲突问题（#9742）。1.23.1 用 Go 1.27.5 构建二进制，并把 `klauspost/compress` 升到 1.20.5。
- **安全补丁不只覆盖引擎二进制，也覆盖构建产物。** 旧版本生成的 Wasm 包和 `-O` 优化包本身就有漏洞，升级 OPA 后必须用新版本重新构建。

### 3.6 OPA、OpenFGA 与应用代码的比较

| 方式 | 数据 | 查询 | 适用场景 | 运维成本 |
|---|---|---|---|---|
| Spring Security 方法安全 | 注解、权限字符串 | 单次检查 | 少量角色/所有权检查，变更少 | 策略变更随应用发布 |
| OPA | 策略包（Rego + JSON 数据） | 属性与上下文评估、任意逻辑 | 时间、金额、IP、合规，多服务共用策略 | 包分发、版本、决策日志 |
| OpenFGA | 关系元组（存储） | 关系图评估、反向查询 | 分享、继承、成员关系为核心 | 元组同步、模型版本、一致性 |
| 组合 | OpenFGA 关系 + OPA 条件 | 两阶段或条件关系 | 复杂企业场景 | 两者兼有 |

实践中常见的清晰划分是：**把 OpenFGA 的 Check 结果放进 OPA 的 `input` 叠加条件**，或者只把能用条件关系表达的条件（时间、IP）挂在关系上，把组织、金额等领域属性策略放在 OPA。

## 4. Spring Security 7.2：方法安全与自定义 AuthorizationManager

### 4.1 基线

- 最新补丁为 **7.2.1**（2026-12-18），7.2.0 于 2026-11-20 发布。Spring Boot 4.2.0（2026-11-20）管理 Spring Security 7.2.0 与 Spring Framework 7.1.0。
- 7.1.4 与 7.0.10 也在 2026-12-17 打了补丁；7.0 系列对应 Boot 4.0。
- 7.0 引入了 Java 17+ 基线和 JSpecify 空值标注。

### 4.2 请求级授权：SecurityFilterChain

```java
@Bean
SecurityFilterChain apiSecurity(HttpSecurity http) throws Exception {
    http.authorizeHttpRequests(auth -> auth
            .requestMatchers("/actuator/health/**").permitAll()
            .requestMatchers(HttpMethod.GET, "/api/documents/**").hasAuthority("document:read")
            .requestMatchers("/api/admin/**").hasRole("ADMIN")
            .anyRequest().authenticated());
    return http.build();
}
```

- `hasRole("ADMIN")` 默认加前缀 `ROLE_`，要求 `ROLE_ADMIN`；`hasAuthority` 按原字符串比较。
- 定义 `AuthorizationManager<RequestAuthorizationContext>` Bean 并用 `.access(projectAuthorizationManager)` 挂上，就能把请求路径、参数、请求头纳入授权。
- **7.x 的角色层级**：存在 `RoleHierarchy` Bean 和 `GrantedAuthorityDefaults`（自定义前缀）Bean 时，`AuthorizeHttpRequestsConfigurer` 会用它们构建 `DefaultAuthorizationManagerFactory`。方法安全侧 `PrePostMethodSecurityConfiguration` 也会自动注入 `RoleHierarchy` Bean（已在 7.2.1 源码确认）。没有特别理由时，**只注册一个 `RoleHierarchy` Bean 就够了**。

### 4.3 方法安全：拦截器顺序与注解

`@EnableMethodSecurity` 默认启用 `@PreAuthorize`、`@PostAuthorize`、`@PreFilter`、`@PostFilter`；`@Secured` 需要 `securedEnabled = true`，JSR-250（`@RolesAllowed`）需要 `jsr250Enabled = true`。Spring Boot 的安全 starter 默认不启用方法安全。

| 注解 | 执行时机 | 作用 |
|---|---|---|
| `@PreFilter` | 方法前 | 用授权表达式过滤集合参数 |
| `@PreAuthorize` | 方法前 | 根据参数与 `authentication` 决定是否允许调用 |
| `@Secured` / `@RolesAllowed` | 方法前 | 角色检查（各自需要开启选项） |
| `@PostAuthorize` | 方法后 | 通过 `returnObject` 检查返回对象的所有权与属性（防 IDOR） |
| `@PostFilter` | 方法后 | 过滤返回集合 |

- 拦截器顺序由 `AuthorizationInterceptorsOrder` 决定：`PRE_FILTER` 100 → `PRE_AUTHORIZE` 200 → `SECURED` 300 → `JSR250` 400 → `SECURE_RESULT` 450 → `POST_AUTHORIZE` 500 → `POST_FILTER` 600。由于序号较低，授权先于 `@Transactional`（默认 `LOWEST_PRECEDENCE`）执行。可用 `@EnableMethodSecurity(offset = ...)` 调整优先级。
- 同一方法上多个注解会**依次评估**，效果类似 AND。
- `@PostAuthorize("returnObject.owner == authentication.name")` 在对象加载后判断，所以要测试结果为空（`returnObject == null`）时的表现，通常是表达式失败返回 403，这也正是预期行为。
- **把拒绝当作值而不是异常**：加 `@HandleAuthorizationDenied(handlerClass = NullMethodAuthorizationDeniedHandler.class)` 并注册 `MethodAuthorizationDeniedHandler` Bean，就能对被拒绝的字段返回 `null` 或脱敏值（6.3+，对 `@PreAuthorize`、`@PostAuthorize` 以及方法抛出的 `AuthorizationDeniedException` 都有效）。默认行为是抛出 `AuthorizationDeniedException`（`AccessDeniedException` 的子类）。

### 4.4 自定义 AuthorizationManager：6.5 与 7 源码不兼容

Spring Security 6.4 为 `AuthorizationManager` 增加了返回 `AuthorizationResult` 的 `authorize()`，并将 `check()` 标记为弃用。**7.0 移除了 `check()`。** 在 6.x 实现 `check(Supplier<Authentication>, T)` 的自定义管理器在 7 上无法编译。

7.2.1 的接口如下。

```java
public interface AuthorizationManager<T> {

    default void verify(Supplier<? extends @Nullable Authentication> authentication, T object) {
        AuthorizationResult result = authorize(authentication, object);
        if (result != null && !result.isGranted()) {
            throw new AuthorizationDeniedException("Access Denied", result);
        }
    }

    @Nullable
    AuthorizationResult authorize(Supplier<? extends @Nullable Authentication> authentication, T object);
}
```

- 只需实现 `authorize()` 一个方法，返回 `AuthorizationDecision`（true/false）或 `ExpressionAuthorizationDecision`（表达式与细节）。`verify()` 是默认方法，拒绝时抛 `AuthorizationDeniedException`。
- 把 6.5 里 `verify()` 调用 `AuthorizationDecision check(...)` 的代码迁到 7，就是改为 `authorize()` 返回 `AuthorizationResult`。`AuthorizationDecision` 实现了 `AuthorizationResult`，多数 true/false 逻辑照常工作，但覆写 `check()` 的签名已不存在，所以确实源码不兼容。

**请求级自定义管理器**示例：

```java
public final class ProjectAuthorizationManager
        implements AuthorizationManager<RequestAuthorizationContext> {

    private final ProjectPermissionPolicy policy;

    public ProjectAuthorizationManager(ProjectPermissionPolicy policy) {
        this.policy = policy;
    }

    @Override
    public AuthorizationResult authorize(Supplier<? extends @Nullable Authentication> authentication,
                                         RequestAuthorizationContext context) {
        Authentication user = authentication.get();
        String projectId = context.getRequest().getParameter("projectId");
        if (user == null || !user.isAuthenticated() || projectId == null) {
            return new AuthorizationDecision(false);
        }
        return new AuthorizationDecision(policy.canManage(user, projectId));
    }
}
```

```java
http.authorizeHttpRequests(auth -> auth
    .requestMatchers("/api/projects/**").access(projectAuthorizationManager)
    .anyRequest().authenticated());
```

**方法级**检查在 SpEL 中调用 Bean 最简洁。

```java
@Component("docPerm")
public class DocumentPermission {

    private final OpenFgaClient fga;

    public DocumentPermission(OpenFgaClient fga) {
        this.fga = fga;
    }

    public boolean canRead(Authentication auth, String documentId) {
        if (auth == null || !auth.isAuthenticated()) {
            return false;
        }
        return fga.check(new ClientCheckRequest()
                .user("user:" + auth.getName())
                .relation("can_read")
                ._object("document:" + documentId)
                .consistency(ConsistencyPreference.HigherConsistency))
            .get()
            .getAllowed();
    }
}
```

```java
@PreAuthorize("@docPerm.canRead(authentication, #documentId)")
public DocumentResponse read(String documentId) { ... }
```

- SpEL 中的 `authentication` 是当前认证对象。与返回值组合如 `@PostAuthorize("@docPerm.canRead(authentication, returnObject.id)")`，就是加载后的所有权检查。
- 外部 PDP 调用必须设置超时，失败时 **fail-closed**（拒绝）。不要写把异常解释为“允许”的辅助方法。
- 两种做法：① 上面的 SpEL Bean 调用；② 实现 `AuthorizationManagerFactory<MethodInvocation>`，连 `hasRole`、`authenticated` 等标准管理器一起定制。委托给 `DefaultAuthorizationManagerFactory<MethodInvocation>`，再用 `AuthorizationManagers.anyOf(...)` 组合，是官方文档的“Customizing Authorization Managers”模式。

### 4.5 RoleHierarchy 与 rolePrefix：7.0 起弃用

`AbstractSecurityExpressionHandler.setRoleHierarchy()` 在 **7.0 起弃用**（`@Deprecated(since = "7.0")`），不是 7.1。替代方式是把角色层级与前缀放到 `DefaultAuthorizationManagerFactory`。

```java
@Bean
RoleHierarchy roleHierarchy() {
    return RoleHierarchyImpl.withRolePrefix("ROLE_")
            .role("ADMIN").implies("EDITOR")
            .role("EDITOR").implies("VIEWER")
            .build();
}

@Bean
DefaultAuthorizationManagerFactory<MethodInvocation> methodSecurityAuthorizationManagerFactory(
        RoleHierarchy roleHierarchy) {
    var factory = new DefaultAuthorizationManagerFactory<MethodInvocation>();
    factory.setRoleHierarchy(roleHierarchy);
    factory.setRolePrefix("ROLE_");
    return factory;
}
```

- 只注册 `RoleHierarchy` Bean，Web（`AuthorizeHttpRequestsConfigurer`）和方法安全（`PrePostMethodSecurityConfiguration`）都会自动使用。上面第二个 Bean 只在需要改 `rolePrefix` 或 `additionalAuthorization`（例如要求 MFA）等额外设置时才定义。
- 也可以用字符串构造：`RoleHierarchyImpl.fromHierarchy("ROLE_ADMIN > ROLE_EDITOR\nROLE_EDITOR > ROLE_VIEWER")`。层级越深，`hasRole` 解析出的权限越广，用测试固定下来。
- 要完全控制 HTTP 侧，可直接注册 `AuthorizationManagerFactory<RequestAuthorizationContext>` Bean。`AuthorizeHttpRequestsConfigurer` 只有在该类型 Bean 不存在时才用 `RoleHierarchy`、`GrantedAuthorityDefaults` 构建默认工厂。

### 4.6 代理陷阱与 403 处理

- **自调用（self-invocation）**：同一类的另一个方法调用 `this.read(id)` 不经过代理，`@PreAuthorize` 不会执行。跨控制器/服务边界调用，或拆到另一个 Bean。
- **private、final、static 方法与 final 类**：AOP 代理无法覆写，注解可能被忽略。放在 public 实例方法上。
- **接口与实现类**：方法安全注解放在实现类的方法上更安全。JDK 动态代理与 CGLIB 设置的查找路径不同，接口没有 `-parameters`，按参数名的 SpEL（`#id`）可能失败。`@EnableMethodSecurity(mode = AdviceMode.ASPECTJ)` 用编译期织入能捕获自调用，但构建配置更复杂。
- **与 `@Transactional` 的顺序**：默认顺序使授权先于事务开启。反过来先开事务会让被拒绝的请求也占用连接并需要回滚，不推荐。
- **403 响应格式**：方法安全抛出的 `AuthorizationDeniedException` 是 `AccessDeniedException` 的子类，在 Servlet 中由 `ExceptionTranslationFilter` 交给 `AccessDeniedHandler`。要把 403 渲染成 RFC 9457 Problem Details，就在 `AccessDeniedHandler` 中委托给 `handlerExceptionResolver`（见 [Spring Boot 异常处理与 Problem Details 实战设计](/zh/posts/spring-boot-error-handling-problem-details/)）。
- **异步与响应式**：`@Async` 线程不会传播 `SecurityContext`，需要 `DelegatingSecurityContextExecutor` 或上下文传播配置。WebFlux 使用 `@EnableReactiveMethodSecurity` 与 `ReactiveAuthorizationManager`，不要在响应式链中调用 `block()`。

```mermaid
sequenceDiagram
  participant C as 控制器
  participant P as Spring AOP 代理
  participant I as BeforeMethodInterceptor
  participant M as 自定义 AuthorizationManager
  participant FGA as OpenFGA
  C->>P: documentService.read(id)
  P->>I: PreAuthorize 拦截
  I->>M: authorize(authentication, methodInvocation)
  M->>FGA: Check user:sub, can_read, document:id
  FGA-->>M: allowed
  alt 允许
    M-->>I: AuthorizationDecision true
    I-->>P: 继续执行方法
    P-->>C: 返回值
  else 拒绝
    M-->>I: AuthorizationDecision false
    I-->>P: AuthorizationDeniedException
    P-->>C: ExceptionTranslationFilter 处理 403
  end
```

## 5. PostgreSQL RLS 的性能陷阱与索引模式

### 5.1 基础在前文，本章讲性能

[多租户架构实战设计](/zh/posts/multitenancy-architecture-design/)已经讲了 RLS 的基础：`ENABLE` + `FORCE`、非表所有者的运行时角色、`SET LOCAL` 或 `set_config(..., true)`、`NULLIF(current_setting('app.tenant_id', true), '')::uuid`，以及用标量子查询 `(SELECT ...)` 把策略表达式变成 `InitPlan`。本章在此基础上，用实测数据梳理**策略表达式按行求值或导致无法使用索引的五类陷阱**。

### 5.2 陷阱 1：PL/pgSQL 函数默认为 VOLATILE

```sql
CREATE OR REPLACE FUNCTION app.current_tenant() RETURNS uuid
LANGUAGE plpgsql AS $$
BEGIN
  RETURN NULLIF(current_setting('app.tenant_id', true), '')::uuid;
END $$;

CREATE POLICY tenant_isolation ON documents
  USING (tenant_id = app.current_tenant());
```

PostgreSQL 中函数的默认易变性是 `VOLATILE`。优化器认为 `VOLATILE` 函数可能逐行返回不同值，于是**每一行**都调用策略表达式。在大表上这种写法耗时 **1,877 ms**；把同一函数声明为 `STABLE`，或内联为标量子查询 `(SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid)` 后降到 **14.5 ms**。

- `STABLE` 承诺“同一条语句内结果相同”。在事务开始时设定的 `current_setting('app.tenant_id')` 在语句内不变，所以 `STABLE` 是准确的。反过来，对每次调用都可能变化的函数（序列、外部状态）标 `STABLE` 则是错误声明。
- PL/pgSQL 本身也有调用开销，所以尽量在策略里直接写 SQL 表达式；需要函数时考虑 `STABLE` 和 `SQL` 语言。用 `EXPLAIN (ANALYZE, BUFFERS)` 确认是否出现 `InitPlan`。

### 5.3 陷阱 2：成员子查询不如请求开始时设定的单一值

```sql
-- 应避免的写法：策略对每个请求重新检查成员关系
CREATE POLICY tenant_member ON documents
  USING (
    tenant_id IN (
      SELECT m.tenant_id FROM memberships m
      WHERE m.user_id = current_setting('app.user_id', true)::uuid
    )
  );
```

这种写法耗时 **80 ms**。相反，如果在请求开始时由应用（或会话设置阶段）一次验证用户属于当前活动租户，把 `app.tenant_id` 设为**单个 uuid**，策略只比较 `tenant_id = (SELECT ...::uuid)`，耗时只有 **0.30 ms**。

- 当策略变成“与单一值的等值比较”时，就能用 `(tenant_id, ...)` 首列索引作为 Index Cond。成员 `IN` 子查询会残留为逐行 SubPlan 或半连接，挡住索引路径。
- 用户属于多个租户时，只把本次请求选中的那个租户放进 `app.tenant_id`，成员关系在请求认证阶段验证；切换租户的请求在新事务里重设。
- 这个成员验证也是独立于 RLS 的**API 层租户边界检查**。不要盲信令牌里的 `tenant_id`，要确认活动租户归属。

### 5.4 陷阱 3：LEAKPROOF 与非 leakproof 条件

PostgreSQL 文档对 RLS 策略写道：“该表达式会在用户查询带来的任何条件或函数之前**逐行**求值。（唯一的例外是 leakproof 函数，它们保证不泄露信息，优化器可以把它们放在行安全检查之前。）”

- 用户查询的 `WHERE lower(customer_email) = ...` 或 `WHERE customer_email LIKE 'kim%'` 里用到的 `lower()` 和 `LIKE`（`~~`）**不是 leakproof**。优化器无法把它们提到策略检查之前，也就不能先用 email 索引缩小范围；只能先按策略的租户索引扫描，再用 `Filter` 过滤 email，大租户上耗时 **34–45 ms**。
- 方案 1——**生成列 + 等值比较**：把 `lower()` 移到写入时，用生成列 `customer_email_lower` 建索引，查询也写 `customer_email_lower = $1`（参数已是小写）。等值运算符是 leakproof，可以作为索引条件下推到策略之前，耗时 **0.25 ms**。
- 方案 2——**`text_pattern_ops` 与范围运算符**：建 `customer_email text_pattern_ops` 索引，把前缀搜索写成 `customer_email ~>=~ 'kim' AND customer_email ~<~ 'kim' || chr(127)`。`~>=~`、`~<~` 是 leakproof，索引可以在策略之前使用，耗时 **0.30 ms**。
- **给自定义函数标 `LEAKPROOF` 近乎禁止。** 这个标记承诺不会通过错误消息或时序泄露其他行的信息，标错就是策略绕过。而且只有超级用户可以设置，普通应用角色根本做不到。

### 5.5 陷阱 4：管理员绕过的 CASE 会退化成 Filter

```sql
-- 应避免的写法：CASE WHEN 让策略变成无法走索引的条件
CREATE POLICY tenant_or_admin ON documents
  USING (
    CASE WHEN current_setting('app.is_admin', true) = 'true' THEN true
         ELSE tenant_id = (SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    END
  );
```

- `CASE WHEN` 是条件表达式，而不是 `tenant_id = ...` 这样的简单不等式，优化器无法把它当索引条件，只能作为**扫描后的 Filter** 求值。管理员请求要读整张表；如果策略是普通请求唯一的租户条件，普通请求也失去索引优势。
- 解决分两层：① 应用查询始终带显式 `WHERE tenant_id = ?`（Hibernate `@TenantId` 或仓储条件）；② 管理员跨租户路径不用 `CASE`，而是**独立角色与独立策略**。`CREATE POLICY ... TO app_role` 把策略绑定到角色，普通角色和管理员角色就拿到不同策略。
- 管理员路径要记审计日志；与普通请求共用连接池时，只用 `SET LOCAL` 或 `set_config(..., true)`，避免会话变量串到下一个请求。

### 5.6 陷阱 5：会话污染与 fail-closed

- `SET`（会话级）在 PgBouncer 的 transaction pooling 下是禁区：提交、回滚后仍留在会话中，被下一个请求继承。在事务内用 `SET LOCAL` 或 `set_config('app.tenant_id', ?, true)`（见 [多租户架构实战设计](/zh/posts/multitenancy-architecture-design/)第 2.4 节）。
- 一旦在会话中 `SET` 过，即使 `RESET`、`DISCARD ALL` 之后，`current_setting('app.tenant_id', true)` 返回的也是 `''` 而不是 `NULL`。所以每个策略都要 `NULLIF(..., '')`；漏了会报 `invalid input syntax for type uuid: ""`，而用 `COALESCE` 给默认值则会让空字符串通过。
- **fail-closed** 是指策略求值为 `tenant_id = NULL` 时返回 0 行。不要在策略里加 `COALESCE(..., 'default')` 之类的兜底。显式声明 `WITH CHECK`，也阻止向其他租户 INSERT、UPDATE。
- RLS 是表级防线。**想用 RLS 表达对象级分享（ReBAC）**就得逐行连接 ACL 表，性能和索引都会崩。租户边界交给 RLS，对象与关系交给 OpenFGA 或 OPA 才是正解。

### 5.7 索引模式一览

| 策略/条件 | 索引 | 在计划中确认 |
|---|---|---|
| `tenant_id = (SELECT ...::uuid)` | `(tenant_id, ...)` 复合索引首列 | Index Cond 含 `tenant_id`，存在 InitPlan |
| 忽略大小写等值 `lower(email) = ?` | `customer_email_lower` 生成列 + B-Tree | Index Cond 含生成列，`Rows Removed by Filter` 减少 |
| 前缀搜索 `email LIKE 'kim%'` | `email text_pattern_ops` + `~>=~`、`~<~` | 范围 Index Cond，无非 leakproof 函数 |
| 唯一约束 | `UNIQUE (tenant_id, invoice_no)` 含租户键 | 按租户唯一，无全局冲突 |
| 部分查询 | `(tenant_id, created_at DESC) WHERE deleted_at IS NULL` | 部分索引谓词与查询一致 |

- 在策略里把列包进函数，如 `tenant_id::text = ...`，就无法使用索引。按列的原类型比较。
- 所有计划都用 `EXPLAIN (ANALYZE, BUFFERS)` 确认：`Index Cond` 是否含租户，`Rows Removed by Filter` 是否过大，是否有 `InitPlan`，`loops` 是否逐行执行。索引设计的通用内容见 [PostgreSQL 索引实战设计](/zh/posts/postgresql-index-design/)。
- 每加一个索引都会增加写入成本、减少 HOT 更新。含租户键的复合索引要从数量上最小化。

## 6. 分层授权架构、运维与迁移检查清单

### 6.1 分层防线

| 层 | 做什么 | 不该做什么 |
|---|---|---|
| 网关/边缘 | 认证有无、路径访问、限流、令牌签名验证 | 对象级所有权判断 |
| HTTP 安全（`SecurityFilterChain`） | 路径、方法级权限，CSRF、CORS | 不做数据库查询就评估复杂关系 |
| 方法安全 | 动作与对象级授权（调用 PDP） | 成为租户隔离的唯一防线 |
| 数据（RLS、查询过滤） | 租户边界，强制 `tenant_id` | 计算对象分享关系 |

每一层都**用不同方式确认同一个事实**：令牌里有 `tenant_id`，服务验证活动租户归属，SQL 带显式 `WHERE tenant_id = ?`，RLS 最后兜底。一层失效下一层挡住，并审计记录是哪一层挡住的。

### 6.2 缓存与一致性

- **请求内缓存**：同一请求内对同一 (user, relation, object) 的 Check 做备忘，避免重复调用。
- **共享缓存**：在 Redis 缓存决定时，键要包含租户和策略版本（OpenFGA `authorization_model_id`、OPA 包 revision）。键设计沿用 [Redis 缓存实战设计](/zh/posts/redis-cache-design/)的失效模式。
- **否定（拒绝）缓存尤其要短**：刚授予权限后残留的“拒绝”缓存会挡住用户使用新权限；反之“允许”缓存在撤销后很危险，要在写入、撤销事件时失效。
- **源数据写入后**，明确选择一种：OpenFGA `HIGHER_CONSISTENCY`、确认 OPA 最新包 revision，或先失效再读取。

### 6.3 审计与可观测性

- 每次决定记录**谁、对什么、在哪一资源、允许/拒绝、原因、策略版本、关联 ID**。OpenFGA 的 Expand 与 Check 结果不足以说明“为什么”，所以要配合模型测试保留决策日志；OPA 决策日志可能包含完整的 `input`，必须先定 **PII 脱敏规则**（`mask_rule`）。
- 把拒绝率、PDP 延迟、超时、fail-closed 次数做成指标，并把 PDP 调用记为追踪 span（[OpenTelemetry 分布式追踪实战设计](/zh/posts/opentelemetry-distributed-tracing-design/)）。
- 审计日志放在 append-only 存储，运维人员不能删除或修改。

### 6.4 迁移：从 RBAC 到混合模型

1. **盘点决定点**：收集代码中分散的 `hasRole`、`isOwner`、`if (userId.equals(...))`，文档化角色权限矩阵与对象所有权。
2. **新 PDP 影子模式**：真实决定仍由旧代码给出，同时调用新的 OpenFGA/OPA 决定，只记录差异。看过不一致率和原因后再切换。
3. **回填 + 双写**：从现有 `owner_id`、`project_members` 生成元组，用发件箱把领域写入与元组写入绑在一起。先准备幂等写入（`on_duplicate: "ignore"`）与对账任务。
4. **按端点切换**：用功能开关逐个路径开启 PDP 决定，失败时必须能切回旧路径。
5. **模型版本管理**：OpenFGA 模型只追加新版本，应用部署固定 `authorization_model_id`；OPA 包保存已签名 revision 和用于回滚的上一个包。

### 6.5 检查清单

- [ ] 响应区分认证（401）与授权（403/404）；需要隐藏的资源返回 404
- [ ] 文档化了角色、关系、条件中哪个决定主导，并说明模型选择依据
- [ ] 决定了对象级访问（IDOR）在哪里拦截：`@PostAuthorize`、PDP 或查询过滤
- [ ] PDP 调用有超时，失败时 fail-closed
- [ ] 不把令牌声明当成实时权限，并有撤销、变更路径
- [ ] 租户边界用 RLS、显式 WHERE、会话上下文双重确认
- [ ] RLS 策略函数为 `STABLE` 或标量子查询并成为 `InitPlan`，用 `EXPLAIN (ANALYZE, BUFFERS)` 验证
- [ ] 非 leakproof 条件（`lower()`、`LIKE`）不会被迫落在策略之后，已使用生成列或运算符模式
- [ ] OpenFGA、OPA、Spring Security 已升级到最新补丁，Wasm 与 `-O` 包已重新构建
- [ ] 决策日志包含策略、模型版本与关联 ID，并应用了 PII 脱敏

授权不是“有没有角色”的一行检查，而是**决定在哪个层、用哪种模型确认哪一个事实**的工作。RBAC 守住粗粒度大门，对象级用 ReBAC 解决，条件用 OPA 或条件关系叠加，最后由 RLS 在数据层兜底——这样争点就从选哪个引擎，转向能否一致地解释和审计每一个决定。
