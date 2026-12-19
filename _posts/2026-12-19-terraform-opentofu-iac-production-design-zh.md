---
layout: post
title: "Terraform 与 OpenTofu IaC 实战设计：S3 原生并发控制、Ephemeral 临时值、状态加密与重构"
summary: "Terraform 与 OpenTofu 的 IaC 实战设计：S3 原生状态锁与 DynamoDB 迁移、ephemeral 与 write-only 密钥、OpenTofu 状态加密与 provider for_each、moved/import/removed 重构以及漂移管理。"
image: /img/og/terraform-opentofu-iac-production-design-zh.png
image_alt: "Terraform 与 OpenTofu IaC 实战设计：S3 原生并发控制、Ephemeral 临时值、状态加密与重构"
category: 开发
lang: zh
ref: terraform-opentofu-iac-production-design
permalink: /zh/posts/terraform-opentofu-iac-production-design/
---

<dl class="facts">
  <div><dt>Terraform</dt><dd>1.17.3</dd></div>
  <div><dt>OpenTofu</dt><dd>1.13.12</dd></div>
  <div><dt>S3 锁</dt><dd>GA</dd></div>
  <div><dt>加密</dt><dd>AES-GCM</dd></div>
</dl>

## 在 IaC 里，状态文件就是第二个数据库

用 Terraform 或 OpenTofu 管理基础设施时，`terraform.tfstate` 这个 JSON 文件才是真正的资产。哪些资源以什么 ID 存在、依赖关系如何、资源属性里写了什么，全都在这一个文件里。问题在于，这些属性值里混着明文数据库密码、API 密钥和私钥。能读到一个状态文件，就等于读到了半个基础设施。

截至 2026 年 12 月，两个实现的最新版本是 Terraform **v1.17.3**（2026-12-02，1.17.0 发布于 2026-10-21）和 OpenTofu **v1.13.12**（2026-12-17，1.13.0 发布于 2026-09-30）。OpenTofu 1.13.x 支持到 2027-08-01，1.12.x 支持到 2027-02-01，1.11 已在 2026-08-01 停止支持。Terraform 1.17 让策略引擎正式 GA，新增了 `-minimal-refresh`，并允许在 `required_providers` 中使用变量和局部值；OpenTofu 1.13 则带来了减少计划阶段 unknown 值的函数以及早期的 lint 实验功能。

本文不是版本巡礼，而是围绕生产 IaC 仓库里立刻要动手的五个主题展开。

1. S3 原生状态锁（`use_lockfile`）以及从 DynamoDB 的零停机迁移
2. 用 `ephemeral` 临时值和 write-only 属性（`*_wo`）把密钥移出 state 与 plan
3. OpenTofu 独有能力：状态与 plan 加密（`encryption` 块）和 provider `for_each`
4. 用 `moved`、`import`、`removed` 块与 `-refresh-only` 实现声明式重构和漂移管理
5. state 边界设计、版本固定、角色分离和 CI/CD 检查清单

容器镜像构建与发布流水线可接着看 [Spring Boot Docker 镜像优化实战](/zh/posts/spring-boot-docker-image-optimization/)，部署凭据可接着看 [GitHub Actions CI/CD 实战设计](/zh/posts/github-actions-cicd-security-optimization/)。

## 1. S3 原生状态锁 — 拆掉 DynamoDB

### 1.1 没有锁，就不能并发写状态文件

`terraform plan` 和 `apply` 会读取 state，在内存中计算，然后写回。两次执行同时读到同一份 state 时，后写的一方会覆盖先写的资源记录。所以 Terraform 长期以来一直用 DynamoDB 表中以 `LockID`（分区键，字符串）为键的条目来加锁。状态存在 S3，锁却存在 DynamoDB——一件事要管两套资源。

Terraform **1.10**（2024-11-27）为 S3 后端加入了实验性的 `use_lockfile`，**1.11.0**（2025-02-27）将 S3 原生锁升为 GA，同时弃用 `dynamodb_table` 和 `dynamodb_endpoint`。OpenTofu 在 **1.10** 中采用了 `use_lockfile`，并通过 S3 的 `If-None-Match` 条件写入来创建锁对象。

机制很简单：在 state 对象旁边同一个路径创建 `<key>.tflock` 锁对象，用的是一次条件 PUT。如果锁对象已经存在，S3 返回 `412 Precondition Failed`，Terraform 打印锁信息并停下。任务结束后删除锁对象。这样 DynamoDB 表、容量模式和 IAM 就合并成了一样东西。

```hcl
terraform {
  backend "s3" {
    bucket       = "acme-tfstate-prod"
    key          = "app/terraform.tfstate"
    region       = "ap-northeast-2"
    use_lockfile = true
    encrypt      = true
    kms_key_id   = "arn:aws:kms:ap-northeast-2:111122223333:key/00000000-0000-0000-0000-000000000000"
  }
}
```

- **要开启存储桶版本控制。** 万一 state 对象被误覆盖或删除，这是回滚到旧版本的最后手段。
- **同时使用 SSE-KMS。** 指定 `encrypt = true` 和 `kms_key_id` 后会在存储时加密。但这是针对存储字节的加密，有读取权限的人看到的仍是原样的 state。这一局限在第 3 节的 OpenTofu 状态加密和第 2 节的 ephemeral 临时值中处理。
- **`-lock-timeout=5m`** 这样的等待时间能让并发执行不立即失败，而是等待锁被释放。适合 plan 和 apply 可能重叠的 CI 流水线。
- **锁残留时**，先看报错里的 Lock ID，确认没有正在运行的任务后，再用 `terraform force-unlock <LOCK_ID>` 解除。强行解除别人的锁是最后手段。
- **在开启版本控制的桶上**，锁对象每次创建和删除都会堆积一个新版本。OpenTofu 文档建议用 S3 生命周期规则清理锁对象的旧版本。

### 1.2 分开 state 文件和锁文件的 IAM 权限

`use_lockfile = true` 时，每个对象需要的权限不同。state 文件本身不会被删除，所以不需要 `s3:DeleteObject`；锁文件在任务结束时必须删掉，因此需要 `s3:DeleteObject`。

| 对象 | 需要的 S3 操作 |
|---|---|
| 桶（`s3:prefix` 条件） | `s3:ListBucket` |
| state `<key>` | `s3:GetObject`、`s3:PutObject` |
| 锁 `<key>.tflock` | `s3:GetObject`、`s3:PutObject`、`s3:DeleteObject` |

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::acme-tfstate-prod",
      "Condition": { "StringEquals": { "s3:prefix": "app/" } }
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject"],
      "Resource": "arn:aws:s3:::acme-tfstate-prod/app/terraform.tfstate"
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::acme-tfstate-prod/app/terraform.tfstate.tflock"
    }
  ]
}
```

要点是把 state 路径和锁路径写进不同的 Statement。如果连 state 路径也允许 `s3:DeleteObject`，一次笔误或脚本 bug 就能删掉状态文件。使用工作区时，state 路径会变成 `env:/<workspace>/<key>` 的形式，所以要一并加上 `env:/*/app/terraform.tfstate` 和 `.tflock` 路径。

### 1.3 从 DynamoDB 零停机迁移

如果仓库已经在用 DynamoDB 锁，不要一步切换，而要留一段两个锁同时生效的过渡期。Terraform 1.11 和 OpenTofu 1.10 都支持同时指定 `use_lockfile = true` 和 `dynamodb_table` 的迁移路径。改完后端配置后，用 `terraform init -reconfigure`（或 `tofu init -reconfigure`）重新初始化后端。

```hcl
terraform {
  backend "s3" {
    bucket         = "acme-tfstate-prod"
    key            = "app/terraform.tfstate"
    region         = "ap-northeast-2"
    use_lockfile   = true
    dynamodb_table = "acme-tfstate-lock" # 只在过渡期保留
  }
}
```

```mermaid
sequenceDiagram
  participant CI as CI runner
  participant TF as Terraform or OpenTofu
  participant S3 as S3 backend
  CI->>TF: terraform plan
  TF->>S3: PUT app/terraform.tfstate.tflock
  alt 没有锁文件
    S3-->>TF: 200 Created
    TF->>TF: 计算计划
    TF->>S3: PUT app/terraform.tfstate
    TF->>S3: DELETE app/terraform.tfstate.tflock
  else 锁文件已存在
    S3-->>TF: 412 Precondition Failed
    TF->>TF: 等待 lock-timeout 后输出 Lock Info
  end
```

- **过渡期内**，两把锁只要有一把被占，就拿不到锁。OpenTofu 文档说明它先尝试 S3 锁，再获取 DynamoDB 锁，两把都成功才算拿到锁。这就是旧版 runner 只看 DynamoDB 时并发执行仍会被挡住的原因。
- **移除时机**是所有 runner 和分支环境都已升级到 1.11（Terraform）或 1.10（OpenTofu）以上之后。删掉 `dynamodb_table` 再跑一次 `init -reconfigure`，几天内没有问题再删除 DynamoDB 表。
- **一步切换有风险。** 只保留 `use_lockfile` 而去掉 `dynamodb_table`，仍用旧配置的 CI 任务或同事本地会在 DynamoDB 上加锁，新配置却在 S3 上加锁，同一份 state 就会被并发访问。

## 2. 把密钥移出 state — ephemeral 临时值与 write-only 属性

### 2.1 `sensitive = true` 只是遮住，不是删除

给变量或输出加上 `sensitive = true`，CLI 输出里会显示成 `(sensitive value)`。但 Terraform 文档说得很直接：敏感变量的值仍然保存在 state 里。打开 state，`password` 原样躺在那里，plan 文件里也有。能读 state 桶的人、把 plan 打到 CI 日志里的脚本、本地的 `terraform.tfstate.backup`，都是泄露路径。

让密钥不碰 state 还有两样手段。

| 手段 | state/plan 是否保存 | CLI 输出 | 可用位置 |
|---|---|---|---|
| `sensitive = true` | 明文保存 | 遮住 | 任何地方 |
| `ephemeral` | 不保存 | 遮住、引用受限 | ephemeral 资源/变量/输出、local、provider、provisioner、connection、write-only 属性 |
| write-only `*_wo` | 不保存（仅版本） | 遮住 | 声明了 `*_wo` 的资源属性 |

### 2.2 Ephemeral 临时值 — Terraform 1.10

Terraform **1.10**（2024-11-27）引入了 `ephemeral` 概念：类似数据源、但每个阶段重新读取且不写入 state 的 ephemeral 资源，以及 ephemeral 输入变量和输出。ephemeral 值只存在于内存，既不写进 plan 文件，也不写进 state 文件。

ephemeral 值不能放在任意位置。Terraform 文档列出的合法上下文是：ephemeral 资源的参数、ephemeral 变量与输出、`locals`、provider 配置、provisioner、资源的 `connection` 块，以及 write-only 属性。放进普通资源的普通属性，plan 就会报错。需要普通值的地方（比如 `count` 条件），用 `ephemeralasnull()` 函数把 ephemeral 值换成 `null`。

```hcl
variable "db_password" {
  type      = string
  ephemeral = true
}

ephemeral "aws_secretsmanager_secret_version" "db" {
  secret_id = aws_secretsmanager_secret.db.id
}

resource "aws_db_instance" "main" {
  identifier          = "app-prod"
  engine              = "postgres"
  instance_class      = "db.r7g.large"
  username            = "app"
  password_wo         = ephemeral.aws_secretsmanager_secret_version.db.secret_string
  password_wo_version = 1
  skip_final_snapshot = true
}
```

### 2.3 Write-only 属性 — Terraform 1.11

Terraform **1.11**（2025-02-27）为托管资源加入了 write-only 属性（`*_wo`）。provider 在创建或更新资源时接收值并使用，Terraform 不把它存进 plan 或 state，直接丢弃。write-only 属性既能接受 ephemeral 值，也能接受普通值。

这里有个坑。因为值不存进 state，Terraform 无法知道 write-only 属性发生了变化，也做不出 plan diff。所以 provider 会配一个版本参数（`*_wo_version`），用户在轮换值的时候把这个数字加一来通知。

```hcl
ephemeral "random_password" "db_password" {
  length = 24
}

resource "aws_secretsmanager_secret_version" "db_password" {
  secret_id                = aws_secretsmanager_secret.db.id
  secret_string_wo         = ephemeral.random_password.db_password.result
  secret_string_wo_version = 1 # 换密码时增加到 2、3
}
```

- 从 AWS provider **5.88.0** 起支持 `aws_db_instance.password_wo`、`aws_secretsmanager_secret_version.secret_string_wo`、`aws_rds_cluster.master_password_wo`、`aws_ssm_parameter.value_wo` 等。哪些属性是 write-only，要看 Terraform Registry 的资源页面。
- 因为 state 里没有值，provider 每次操作都会收到 write-only 值。不增加版本参数就不会轮换，增加了才会真正改密码。
- 如果 state 里已经躺着明文 `password` 属性，迁到 `password_wo` 之后还要清理仍留着旧值的 state 备份和存储桶版本。仅仅改属性名不会抹掉已经记录的值。

```mermaid
sequenceDiagram
  participant CI as CI runner with OIDC
  participant TF as Terraform
  participant SM as Secrets Manager
  participant AWS as AWS API
  CI->>TF: terraform apply
  TF->>SM: 通过 ephemeral 资源读取密钥
  SM-->>TF: 明文值只保留在内存
  TF->>AWS: 传入 password_wo
  AWS-->>TF: 资源创建完成
  TF->>TF: state 与 plan 只记录 *_wo_version
  Note over TF,AWS: 密钥不会留在 state、plan 或 CLI 输出中
```

### 2.4 OpenTofu 1.11 的 ephemeral 与 write-only

OpenTofu 在 **1.11.0**（2025-12-09）中接受了 ephemeral 资源和 write-only 属性。属性名因 provider 而异，例如 Kubernetes provider 的 Secret 资源使用 `data_wo` 和 `data_wo_revision`。同一个版本还给 `lifecycle` 块加了 `enabled = false`，可以用 `enabled` 元参数有条件地关掉资源。

OpenTofu 1.11 还有一处变化。ephemeral 变量的值没法存进 plan 文件，所以用 `tofu apply planfile` 执行已保存的 plan 时，现在允许再用 `-var` 和 `-var-file` 传入 ephemeral 变量的值。此时给普通变量传入与 plan 阶段不同的值会报错，所以在 CI 里要确认 plan 和 apply 之间的 `TF_VAR_` 环境变量一致。

- 用发布说明和 registry 文档确认 provider 确实声明了 ephemeral 资源或 write-only 属性。不升级 provider，属性本身就不存在。
- OpenTofu 1.11 用 `tofu` 命令而不是 `terraform`，但读取的 HCL 和 `.tf` 文件是同一套。混用两个工具的团队要记住，lock 文件（`.terraform.lock.hcl`）和 provider registry 的默认主机名在两者之间不同。

## 3. OpenTofu 的独有能力 — 状态加密与 provider for_each

### 3.1 状态与 plan 加密 — `encryption` 块

Terraform 没有在客户端加密 state 内容的这项功能。S3 的 SSE-KMS 是存储层加密：有权限读 state 桶的主体看到的是解密后的明文，本地的 plan 文件和备份更是明文。OpenTofu 从 **1.7** 起用 `encryption` 块（或 `TF_ENCRYPTION` 环境变量）在客户端加密 state 和 plan。

结构分两层：key provider 和 method。key provider 生成数据加密密钥（或用 KMS 密钥包裹它），`method "aes_gcm"` 用这把密钥加密 state 和 plan。`state`、`plan`、`remote_state_data_sources` 块分别决定用哪个 method。环境变量和代码同时存在时，环境变量优先并与之合并。

```hcl
terraform {
  encryption {
    key_provider "aws_kms" "state" {
      kms_key_id               = "arn:aws:kms:ap-northeast-2:111122223333:key/11111111-1111-1111-1111-111111111111"
      region                   = "ap-northeast-2"
      key_spec                 = "AES_256"
      encrypted_metadata_alias = "app-prod-state"
      encryption_context = {
        Environment = "prod"
        Application = "app"
      }
    }

    method "aes_gcm" "state" {
      keys = key_provider.aws_kms.state
    }

    state {
      method   = method.aes_gcm.state
      enforced = true
    }

    plan {
      method   = method.aes_gcm.state
      enforced = true
    }

    remote_state_data_sources {
      default {
        method = method.aes_gcm.state
      }
    }
  }
}
```

- **key provider 类型**：`pbkdf2`（口令至少 16 个字符，迭代至少 200,000、默认 600,000，密钥长度默认 32 字节）、`aws_kms`、`gcp_kms`、`azure_vault`、`openbao`（兼容 Vault 1.14 的 transit）、`external`（自写程序）。
- **KMS 类会为每份 state/plan 生成新的数据密钥。** OpenTofu 文档建议每个 state 文件用单独的 KMS 密钥：state 之间密码学隔离，还能用 KMS 访问控制做按文件的权限。
- **aes_gcm 的密钥长度是 16、24、32 字节。** AES-GCM 用同一把密钥加密的数据量接近上限（“密钥饱和”）时安全性会下降，所以要开启 KMS 密钥自动轮换，或者为 `pbkdf2`/KMS 组合准备 `fallback` 轮转。
- **`enforced = true`** 是安全阀：当 `TF_ENCRYPTION` 不存在且代码配置也缺失时，阻止明文写入。只有 CI 用环境变量供密钥的配置一定要打开它。
- **`remote_state_data_sources`** 决定用 `terraform_remote_state` 数据源读取其他项目 state 时的解密方式，可以按 `default` 或数据源名分别指定 method。
- **加密防不住什么**：数据丢失、重放旧的 state/plan，以及运行 `tofu` 命令的人本身。如果很多人需要接触 state，OpenTofu 文档也建议把生产 plan 和 apply 放到 CI 里执行。

#### 改密钥名字或轮换密钥时

加密后的 state 会随数据一起保存元数据，里面带着 key provider 和 method 的名字。启用加密后再改 key provider 的名字就会解密失败。有两种办法避开。

1. **`encrypted_metadata_alias`**（OpenTofu 1.9+）：给 key provider 一个固定别名，和配置名分开保存。上面例子里的 `"app-prod-state"` 就是这个别名。两个项目用不同的 key provider 名字读同一份 state 时，只要别名相同就能解密。
2. **`fallback` 块**：把新 method 作为主用，旧 method 写在 `fallback` 里。OpenTofu 用新 method 读失败时会用 fallback 重试，保存时永远用新 method。

```hcl
state {
  method = method.aes_gcm.new_method
  fallback {
    method = method.aes_gcm.old_method
  }
}
```

#### 从明文 state 迁移到加密

在已有明文 state 的仓库里只打开 `encryption` 块，OpenTofu 会拒绝读取明文 state。这是为了防止读取被篡改过的明文。迁移步骤如下。

1. 先备份 state 文件和密钥，并检查恢复流程。
2. 加入 `method "unencrypted" "migrate" {}`，把 `state` 块的 method 设为新的 `aes_gcm` method，同时加上 `fallback { method = method.unencrypted.migrate }`。
3. 运行 `tofu apply`，state 会被加密写回。从 OpenTofu 1.9 起，即使没有资源变更，加密配置的变更也会自动应用。
4. 去掉 `fallback` 块，打开 `enforced = true`。`plan` 块按同样顺序迁移。

回退时反着来：把原 method 放进 `fallback`，主 method 改成 `method.unencrypted.migrate`，再跑 `tofu apply`。迁移完成之前不要删除原 method 的配置。

```mermaid
flowchart TD
  A["tofu plan / apply"] --> M["method aes_gcm"]
  K1["key_provider aws_kms"] --> M
  K2["key_provider pbkdf2"] --> M
  K3["key_provider openbao"] --> M
  M --> ST["加密 state 文件"]
  M --> PL["加密 plan 文件"]
  M --> RS["remote_state_data_sources"]
  ST --> F{"新 method 能解密吗"}
  F -->|"能"| OK["读取成功，保存用新 method"]
  F -->|"不能"| FB["用 fallback method 重试"]
  FB --> OK
```

### 3.2 Provider `for_each` — OpenTofu 1.9+，Terraform 没有

要在多个区域部署同一套基础设施，以前要么按区域数量用 alias 复制 `provider "aws"` 块，要么按区域拆根模块。OpenTofu **1.9.0**（2025-01-09）允许在带 alias 的 provider 配置上使用 `for_each`，消掉了这份重复。截至 2026 年 12 月，Terraform 没有同等功能。Terraform 1.17 让 `required_providers` 里可以使用 `const = true` 变量和局部值（#39153），说的是 provider 版本和 source，不是 provider 实例的重复。

```hcl
variable "regions" {
  type    = set(string)
  default = ["ap-northeast-2", "us-east-1"]
}

variable "disabled_regions" {
  type    = set(string)
  default = []
}

provider "aws" {
  alias    = "by_region"
  for_each = var.regions
  region   = each.value
}

module "deploy" {
  source    = "./deploy"
  for_each  = setsubtract(var.regions, var.disabled_regions)
  providers = { aws = aws.by_region[each.key] }
}
```

- **必须有 alias**：默认 provider 配置只能有一个，所以 `for_each` 只能加在带 alias 的配置上。
- **只能是静态值**：`for_each` 只接受变量、局部值这类静态可知的值，暂时不能用依赖数据源或资源属性的表达式。
- **provider 引用静态，实例键动态**：资源里写 `provider = aws.by_region[each.key]`。同一个 provider 配置块下的实例可以各自绑定不同的资源实例。
- **用 `disabled_regions` 下线**：销毁资源时同样需要 provider 实例。如果资源的 `for_each` 和 provider 的 `for_each` 是同一个集合，去掉一个区域时 provider 也消失了，destroy 就无法执行。所以资源侧的 `for_each` 用 `setsubtract(var.regions, var.disabled_regions)`，比 provider 晚一步缩。要退役某个区域，先把它加进 `disabled_regions` 并 apply 销毁资源，下一轮再从 `regions` 里去掉。OpenTofu 在资源的 `for_each` 与 provider 完全一致时会发出警告。
- **模块只能传单个 provider**：还不能把 provider 集合整体传给模块，要用 `providers` 映射逐个传实例。

## 4. 声明式重构与漂移 — moved、import、removed、refresh-only

### 4.1 `moved` — 改名也不 destroy

改了资源名或把它移进模块，Terraform 会想删掉旧资源再新建一个。`moved` 块（Terraform **1.1**+）声明把 state 从旧地址搬到新地址。plan 里只出现 `has moved to`、destroy 为 0 才算正常。

```hcl
moved {
  from = aws_s3_bucket.bucket
  to   = aws_s3_bucket.exports
}

moved {
  from = aws_instance.web[0]
  to   = aws_instance.web["api"]
}

moved {
  from = module.db
  to   = module.orders_db
}
```

- 抽取模块（`aws_db_instance.orders` → `module.db.aws_db_instance.orders`）、改模块调用名、从 `count` 切到 `for_each`，都用同一个块。
- `moved` 块可以串联。有 `a → b` 和 `b → c` 时，state 里的 `a` 会解析成 `c`。
- **共享模块里要长期保留。** 在使用方还没 apply 之前就从别的团队使用的模块里删掉 `moved`，对方一升级就会撞上 destroy 加 recreate。根模块则可以在所有环境都应用之后再删。
- `from` 还在配置里时会报错。跨资源类型的移动只支持 provider 允许的组合，所以通常要走 `removed` 加 `import` 的组合。

### 4.2 `import` — 声明式接管已有资源

把控制台建的桶或其他工具建的资源拉进 state，长期以来只有 `terraform import` 一条命令。**1.5** 加入的 `import` 块把它搬进配置文件，走 plan、apply 同一套评审流程。已经在 state 里的资源会被跳过，所以执行多少次结果都一样。

```hcl
import {
  to = aws_s3_bucket.exports
  id = "orders-exports-prod"
}

resource "aws_s3_bucket" "exports" {
  bucket = "orders-exports-prod"
}
```

- 用 `terraform plan -generate-config-out=generated.tf` 可以生成 import 目标的 `resource` 块草稿。生成的文件连 provider 返回的默认值和计算值都写进去了，所以要把字面量改成引用、删掉多余属性，一直调到 plan 只显示 import、变更为 0 为止。
- **1.7** 起 `import` 块支持 `for_each`，一个块就能导入多个相似资源。
- `import` 块只能放在根模块里。
- 如果 plan 里出现 replacement，说明配置还没有准确描述真实资源，不能就这样 apply。

### 4.3 `removed` — 不再管理但不销毁

把 S3 桶交给别的团队，或把资源移出 Terraform 管理时，以前用 `terraform state rm`。这条命令不经评审就立刻改 state。**1.7** 的 `removed` 块把同样的事写成声明，先在 plan 里展示。

```hcl
removed {
  from = aws_s3_bucket.legacy_reports

  lifecycle {
    destroy = false
  }
}
```

- 省略 `lifecycle.destroy` 或设为 `true` 时，从 state 移除的同时会销毁真实资源，效果等同于删掉资源块，但意图更明确。只想解除管理就设 `destroy = false`。
- `from` 不能带实例键（如 `[0]`），不能只摘掉某个 `for_each` 实例，而是作用于整个资源。
- 要删掉资源块及其他地方对它的引用，可以用 `terraform validate` 找出残留引用。
- 把 state 一分为二时按这个顺序：新配置里加 `import`，只用 plan 确认；旧配置里加 `removed`（`destroy = false`）先 apply；再 apply 新配置完成接管。关键是不要让两份 state 同时管理同一个资源。

### 4.4 用 `plan -refresh-only` 审查漂移

有人在控制台改了安全组或摘了标签，state 和真实基础设施就对不上。`terraform refresh` 不经过评审直接把差异盖回 state。应该先用 `terraform plan -refresh-only` 看把 state 对齐到真实值会发生什么，确认是预期变更后再用 `terraform apply -refresh-only` 接受。

- **`plan -refresh-only`** 展示把 state 同步成真实值后会发生哪些变化。如果 plan 里的值来自控制台的改动，就决定是写进代码还是恢复原状。
- **Terraform 1.17 的 `-minimal-refresh`** 只刷新有拟定变更的资源，用来给大 state 的 plan 提速。它和查看全部漂移的 `-refresh-only` 目的不同。
- **漂移检测自动化**：在 CI 里定期跑 `plan -refresh-only -detailed-exitcode`，有差异时以退出码 2 通知。这样能在代码评审里抓到是谁在控制台改了什么。

```mermaid
flowchart TD
  A["需要改 state"] --> B{"要做什么"}
  B -->|"改名或移动"| C["moved 块"]
  B -->|"接管已有资源"| D["import 块"]
  B -->|"仅解除管理"| E["removed + destroy = false"]
  B -->|"真正删除"| F["删除资源块或 removed"]
  B -->|"与真实值对比"| G["plan -refresh-only"]
  C --> H["plan 显示 has moved，destroy 为 0"]
  D --> I["plan 显示 import，变更为 0"]
  E --> J["plan 显示 will not be destroyed"]
```

## 5. 模块与 state 边界、CI/CD、检查清单

### 5.1 按什么切分 state

把所有资源塞进一份 state，任何变更都抢同一把锁，风险半径也一样大。实践中按环境和层级切分。

| 层级 | 资源示例 | 变更频率 | 访问权限 |
|---|---|---|---|
| bootstrap | state 桶、KMS 密钥、OIDC 信任 | 几乎没有 | 平台 |
| network | VPC、子网、路由、防火墙 | 低 | 网络 |
| data | RDS、ElastiCache、S3 | 低 | DBA/安全 |
| app | ECS/EKS、ALB、IAM 角色 | 高 | 应用团队 |

- **每个环境一份 state**（dev、staging、prod），账号或桶分开。prod 的 state 桶只有 prod 部署角色能读。
- **跨层传值用 `terraform_remote_state` 或 SSM Parameter/Secrets Manager。** 不直接编辑其他层的 state。
- **越小、变更越频繁的资源越往下放。** plan 时间和锁等待都会下降，应用发布期间也不会锁住网络 state。

### 5.2 固定版本、分离角色

```hcl
terraform {
  required_version = ">= 1.11.0, < 2.0.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}
```

- **用 `required_version` 钉住工具版本。** 要用 `use_lockfile`（Terraform 1.11 GA、OpenTofu 1.10）和 write-only 属性（Terraform 1.11、OpenTofu 1.11），至少得是这个版本。迁往 OpenTofu 的团队要确认 `required_version` 约束不和 Terraform 的版本约束打架。
- **provider 版本用 `~>` 固定次版本范围**，并提交 lock 文件。只有在明确的 PR 里才跑 `init -upgrade`。
- **把 state 桶角色和部署角色分开。** 后端的 `assume_role` 只有 state 桶的读写和锁权限，provider 的 `assume_role` 才是部署工作负载的角色。

```hcl
terraform {
  backend "s3" {
    bucket       = "acme-tfstate-prod"
    key          = "app/prod/terraform.tfstate"
    region       = "ap-northeast-2"
    use_lockfile = true
    assume_role {
      role_arn = "arn:aws:iam::111122223333:role/tfstate-access"
    }
  }
}

provider "aws" {
  region = "ap-northeast-2"
  assume_role {
    role_arn = "arn:aws:iam::111122223333:role/app-prod-deploy"
  }
}
```

### 5.3 接入 CI/CD

- **PR 只做 plan，apply 只在 main。** 人工评审 plan 之后，main 上的 apply 执行已保存的 plan。保存的 plan 里可能有密钥（非 ephemeral、非 write-only 的值），要限制制品访问或配合 OpenTofu 的 plan 加密。
- **用 OIDC 获取短期凭据。** 不要把长期 AWS 访问密钥放进仓库 secret。GitHub Actions 里 OIDC 信任策略和不可变 subject 声明的写法，见 [GitHub Actions CI/CD 实战设计](/zh/posts/github-actions-cicd-security-optimization/)。
- **把并发执行串行化。** 用 CI 的并发组让同一环境只有一个 apply，再加上 `-lock-timeout=5m`。锁文件也能挡住人在本地执行的情况，不只是 CI。
- **固定校验顺序。** 依次跑 `terraform fmt -check -recursive`、`terraform validate`、`terraform plan`，把格式、语法、计划错误挡在 PR 里。`tofu` 只是命令名不同，做法一样。
- **分离密钥的生命周期。** Terraform 通过 write-only 属性传入创建资源所需的初始密码；应用在运行时重新读取密钥的部分见 [Spring AWS Secrets Manager 不重启重新加载](/zh/posts/spring-aws-secrets-manager-reload/)。
- **分离基础设施变更与发布。** 先上线基础设施，应用发布用 [功能开关与渐进式交付实战设计](/zh/posts/feature-flags-progressive-delivery-design/) 里的金丝雀、蓝绿来控制，这样 IaC plan 的风险和发布风险可以分开看。
- **网关与路由**见 [Kubernetes Gateway API 实战设计](/zh/posts/kubernetes-gateway-api-design/)，**按租户隔离基础设施**见 [多租户实战设计](/zh/posts/multitenancy-architecture-design/)，**数据库 schema 变更**见 [零停机 schema 迁移实战](/zh/posts/zero-downtime-schema-migration/)，**替换资源时的优雅停机**见 [Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/)。

### 5.4 上线前检查清单

- **打开 S3 锁**：`use_lockfile = true`、桶版本控制、SSE-KMS（`encrypt = true` + `kms_key_id`），`s3:DeleteObject` 只给 `.tflock` 路径。DynamoDB 要经过两个锁并存的过渡期，等所有 runner 都在 1.11（Terraform）或 1.10（OpenTofu）以上再拆。
- **按对象拆 IAM**：桶 `s3:ListBucket`（prefix 条件），state `GetObject`/`PutObject`，`.tflock` `GetObject`/`PutObject`/`DeleteObject`。不要给 state 授 `DeleteObject`。
- **把密钥移出 state**：明白 `sensitive = true` 只是遮住，能移就迁到 `ephemeral` 值和 `*_wo` 属性。在运维手册里写明必须增加 `*_wo_version` 才会轮换。
- **用 OpenTofu 就打开状态加密**：`key_provider`（尽量每个 state 单独一把 KMS 密钥）加 `method "aes_gcm"`，`state`、`plan` 都设 `enforced = true`，用 `encrypted_metadata_alias` 防改名。从明文迁移时把 `unencrypted` 方法放进 `fallback`，并先做备份。
- **重构在 plan 里评审**：`moved` 显示 destroy 为 0，`import` 显示变更为 0，`removed`（`destroy = false`）显示“will not be destroyed”。紧急情况之外不用 `state mv`、`state rm` 和 `terraform refresh`。
- **定好 state 边界**：按环境 × 层级（bootstrap、network、data、app）拆开，跨层引用只用 `terraform_remote_state` 或参数存储。
- **固定版本与角色**：`required_version`、provider 的 `~>` 约束、提交 lock 文件，分离后端 `assume_role` 和 provider `assume_role`。
- **在 CI 里自动检查**：PR 跑 `fmt -check`、`validate`、`plan`，main 跑 apply，并设置并发组和 `-lock-timeout`，定期用 `plan -refresh-only` 检测漂移。

IaC 事故大多不是从 plan 的绿色行开始，而是从 **state 里还剩下什么** 开始。锁挡住并发执行，ephemeral 和 write-only 把密钥移出 state，OpenTofu 的加密给剩下的 state 再裹一层。重构用 `moved`、`import`、`removed` 在 plan 里评审，漂移先用 `-refresh-only` 看清楚再接受——这五样齐了，state 就仍然是支撑运维的管理指针。

相关阅读：[GitHub Actions CI/CD 实战设计](/zh/posts/github-actions-cicd-security-optimization/)、[Spring AWS Secrets Manager 不重启重新加载](/zh/posts/spring-aws-secrets-manager-reload/)、[零停机 schema 迁移实战](/zh/posts/zero-downtime-schema-migration/)、[Kubernetes Gateway API 实战设计](/zh/posts/kubernetes-gateway-api-design/)、[功能开关与渐进式交付实战设计](/zh/posts/feature-flags-progressive-delivery-design/)、[多租户实战设计](/zh/posts/multitenancy-architecture-design/)、[Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/)。
