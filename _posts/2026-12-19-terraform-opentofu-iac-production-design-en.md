---
layout: post
title: "Terraform & OpenTofu IaC in Production — S3 Native Locking, Ephemeral Secrets, State Encryption & Refactoring"
summary: "Terraform & OpenTofu IaC in production: S3 native locking, ephemeral and write-only secrets, OpenTofu encryption and provider for_each, refactoring and drift."
image: /img/og/terraform-opentofu-iac-production-design-en.png
image_alt: "Terraform & OpenTofu IaC in Production — S3 Native Locking, Ephemeral Secrets, State Encryption & Refactoring"
category: Dev
lang: en
ref: terraform-opentofu-iac-production-design
permalink: /en/posts/terraform-opentofu-iac-production-design/
---

<dl class="facts">
  <div><dt>Terraform</dt><dd>1.17.3</dd></div>
  <div><dt>OpenTofu</dt><dd>1.13.12</dd></div>
  <div><dt>S3 locking</dt><dd>GA</dd></div>
  <div><dt>Encryption</dt><dd>AES-GCM</dd></div>
</dl>

## In IaC, the state file is your second database

When you manage infrastructure with Terraform or OpenTofu, the JSON file `terraform.tfstate` becomes the real asset. Which resources exist and under which IDs, what depends on what, and every attribute value that went into a resource all live in that file. The problem is that database passwords, API keys, and private keys sit inside those attribute values in plain text. Anyone who can read one state file can read half your infrastructure.

As of December 2026, the latest releases are Terraform **v1.17.3** (2026-12-02; 1.17.0 on 2026-10-21) and OpenTofu **v1.13.12** (2026-12-17; 1.13.0 on 2026-09-30). OpenTofu 1.13.x is supported until 2027-08-01 and 1.12.x until 2027-02-01, while 1.11 reached end of support on 2026-08-01. Terraform 1.17 made its policy engine generally available, added `-minimal-refresh`, and allowed variables and locals in `required_providers`; OpenTofu 1.13 shipped functions for reducing unknowns during planning and an early linting experiment.

This post is not a version tour. It covers five things you touch directly in a production IaC repository.

1. S3 native state locking (`use_lockfile`) and a zero-downtime migration off DynamoDB
2. Moving secrets out of state and plan with `ephemeral` values and write-only attributes (`*_wo`)
3. OpenTofu-only capabilities: state and plan encryption (`encryption` block) and provider `for_each`
4. Declarative refactoring and drift with `moved`, `import`, `removed`, and `-refresh-only`
5. State boundaries, version pinning, role separation, and a CI/CD checklist

For the pipeline side, see [Spring Boot Docker image optimization](/en/posts/spring-boot-docker-image-optimization/) and [GitHub Actions CI/CD in production](/en/posts/github-actions-cicd-security-optimization/) for deployment credentials.

## 1. S3 native state locking — retiring DynamoDB

### 1.1 Never write state concurrently without a lock

`terraform plan` and `apply` read state, compute in memory, and write it back. If two runs read the same state at the same time, the later writer overwrites the resource records the earlier one wrote. That is why Terraform has long used an item in a DynamoDB table keyed on `LockID` (partition key, string) as a lock. State lived in S3 while the lock lived in DynamoDB — two resources to manage for one job.

Terraform **1.10** (2024-11-27) added an experimental `use_lockfile` to the S3 backend, and **1.11.0** (2025-02-27) made S3 native locking GA and deprecated `dynamodb_table` and `dynamodb_endpoint`. OpenTofu adopted `use_lockfile` in **1.10**, creating the lock object with S3 conditional writes via the `If-None-Match` header.

The mechanics are simple. A conditional PUT creates a lock object at `<key>.tflock`, right next to the state object. If the lock object already exists, S3 returns `412 Precondition Failed` and Terraform prints the lock info and stops. When the run finishes, the lock object is deleted. That collapses a DynamoDB table, its capacity mode, and its IAM into one thing.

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

- **Turn on bucket versioning.** It is your last resort for rolling back an overwritten or deleted state object.
- **Use SSE-KMS too.** `encrypt = true` with `kms_key_id` encrypts the stored bytes. But that is storage-level encryption: anyone with read permission still sees the state exactly as written. Section 3 (OpenTofu state encryption) and section 2 (ephemeral values) address that gap.
- **`-lock-timeout=5m`** makes a concurrent run wait for the lock instead of failing immediately. Useful in CI where plan and apply can overlap.
- **When a lock is left behind**, read the Lock ID from the error message, confirm no run is in progress, and release it with `terraform force-unlock <LOCK_ID>`. Force-unlocking someone else's run is a last resort.
- **On a versioned bucket**, every lock create and delete piles up another object version. The OpenTofu docs recommend a lifecycle rule to expire old versions of lock objects.

### 1.2 Split IAM permissions between the state object and the lock object

With `use_lockfile = true`, the required permissions differ per object. Terraform never deletes the state object, so it does not need `s3:DeleteObject` there. The lock object must be deleted when a run ends, so it does need `s3:DeleteObject`.

| Object | S3 actions required |
|---|---|
| Bucket (`s3:prefix` condition) | `s3:ListBucket` |
| State `<key>` | `s3:GetObject`, `s3:PutObject` |
| Lock `<key>.tflock` | `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` |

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

The point is separate statements for the state path and the lock path. Allowing `s3:DeleteObject` on the state path means one typo or script bug can wipe the state file. With workspaces, state paths become `env:/<workspace>/<key>`, so add the `env:/*/app/terraform.tfstate` and `.tflock` paths as well.

### 1.3 Zero-downtime migration from DynamoDB

If you already use DynamoDB locking, do not switch in one step. Keep a period with both locks enabled. Both Terraform 1.11 and OpenTofu 1.10 support a transition path where `use_lockfile = true` and `dynamodb_table` are set together. After changing the backend config, reinitialize with `terraform init -reconfigure` (or `tofu init -reconfigure`).

```hcl
terraform {
  backend "s3" {
    bucket         = "acme-tfstate-prod"
    key            = "app/terraform.tfstate"
    region         = "ap-northeast-2"
    use_lockfile   = true
    dynamodb_table = "acme-tfstate-lock" # keep only during the transition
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
  alt lock object absent
    S3-->>TF: 200 Created
    TF->>TF: compute plan
    TF->>S3: PUT app/terraform.tfstate
    TF->>S3: DELETE app/terraform.tfstate.tflock
  else lock object exists
    S3-->>TF: 412 Precondition Failed
    TF->>TF: wait for lock-timeout then print Lock Info
  end
```

- **During the transition**, a lock is acquired only if neither lock is already held. The OpenTofu docs explain that it tries the S3 lock first and then the DynamoDB lock, and considers the lock acquired only when both succeed. That is why concurrent runs stay blocked even while older runners still look only at DynamoDB.
- **When to remove DynamoDB**: after every runner and branch environment is on 1.11+ (Terraform) or 1.10+ (OpenTofu). Remove `dynamodb_table`, run `init -reconfigure` again, and delete the DynamoDB table only after a few quiet days.
- **Switching in one step is risky.** If you drop `dynamodb_table` and keep only `use_lockfile`, a CI job or a teammate's laptop still on the old config can hold the DynamoDB lock while the new config holds the S3 lock — two runs touching the same state at once.

## 2. Getting secrets out of state — ephemeral values and write-only attributes

### 2.1 `sensitive = true` masks, it does not delete

Marking a variable or output `sensitive = true` replaces the value with `(sensitive value)` in CLI output. But as the Terraform docs say plainly, sensitive variable values are still stored in state. Open the state and the `password` is right there, and it is in the plan file too. Anyone who can read the state bucket, a script that dumps the plan into CI logs, and a local `terraform.tfstate.backup` are all exposure paths.

There are two more tools for keeping secrets from ever reaching state.

| Tool | Stored in state/plan | CLI output | Where it can be used |
|---|---|---|---|
| `sensitive = true` | plain text | masked | anywhere |
| `ephemeral` | never | masked, restricted | ephemeral resources, variables, outputs, locals, providers, provisioners, connection, write-only args |
| write-only `*_wo` | not stored (version only) | masked | resource attributes that declare `*_wo` |

### 2.2 Ephemeral values — Terraform 1.10

Terraform **1.10** (2024-11-27) introduced the `ephemeral` concept: ephemeral resources (similar to data sources, but re-read during each phase and never persisted to state) plus ephemeral input variables and outputs. Ephemeral values exist only in memory and are never recorded in the plan or state file.

You cannot put an ephemeral value just anywhere. As the Terraform docs list, the valid contexts are arguments of ephemeral resources, ephemeral variables and outputs, `locals`, provider configurations, provisioners, a resource's `connection` block, and write-only attributes. Put one in a normal attribute of a normal resource and planning fails. Where you need a normal value (say, a `count` condition), use the `ephemeralasnull()` function, which replaces ephemeral values with `null` and keeps everything else.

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

### 2.3 Write-only arguments — Terraform 1.11

Terraform **1.11** (2025-02-27) added write-only arguments (`*_wo`) to managed resources. The provider receives the value when it creates or updates the resource, and Terraform discards it without storing it in plan or state. A write-only argument accepts both ephemeral and non-ephemeral values.

There is a catch. Because Terraform does not store the value in state, it cannot tell that a write-only argument changed and cannot produce a plan diff for it. Providers therefore pair it with a version argument (`*_wo_version`), and you increment that number to signal a rotation.

```hcl
ephemeral "random_password" "db_password" {
  length = 24
}

resource "aws_secretsmanager_secret_version" "db_password" {
  secret_id                = aws_secretsmanager_secret.db.id
  secret_string_wo         = ephemeral.random_password.db_password.result
  secret_string_wo_version = 1 # bump to 2, 3 when rotating the password
}
```

- Since AWS provider **5.88.0**, `aws_db_instance.password_wo`, `aws_secretsmanager_secret_version.secret_string_wo`, `aws_rds_cluster.master_password_wo`, `aws_ssm_parameter.value_wo` and others are supported. Check the resource page in the Terraform Registry for which attributes are write-only.
- Because the value is not in state, the provider receives it on every operation. Bump the version argument to rotate; without a bump nothing rotates.
- If a `password` attribute is already sitting in state in plain text, move to `password_wo` and then clean up the state backups and bucket versions that still hold the old value. Renaming the attribute does not erase what was already recorded.

```mermaid
sequenceDiagram
  participant CI as CI runner with OIDC
  participant TF as Terraform
  participant SM as Secrets Manager
  participant AWS as AWS API
  CI->>TF: terraform apply
  TF->>SM: read via ephemeral resource
  SM-->>TF: plaintext value kept in memory only
  TF->>AWS: pass password_wo
  AWS-->>TF: resource created
  TF->>TF: state and plan record only *_wo_version
  Note over TF,AWS: the secret never reaches state, plan, or CLI output
```

### 2.4 Ephemeral and write-only in OpenTofu 1.11

OpenTofu accepted ephemeral resources and write-only attributes in **1.11.0** (2025-12-09). Attribute names differ by provider; the Kubernetes provider's Secret resource, for example, uses `data_wo` and `data_wo_revision`. The same release added the `enabled` meta-argument, which turns a resource off conditionally with `enabled = false` in a `lifecycle` block.

One more change in OpenTofu 1.11. Because ephemeral variable values cannot be saved into a plan file, `tofu apply planfile` now accepts `-var` and `-var-file` to pass ephemeral variable values again. Supplying a different value for a non-ephemeral variable than the one used at plan time is an error, so in CI make sure `TF_VAR_` environment variables match between plan and apply.

- Check the release notes and registry docs to confirm the provider actually declares the ephemeral resource or write-only attribute. Without a provider upgrade the attribute does not exist.
- OpenTofu 1.11 uses the `tofu` command instead of `terraform` but reads the same HCL and `.tf` files. If a team mixes both tools, remember that the lock file (`.terraform.lock.hcl`) and the default provider registry hostname differ between them.

## 3. OpenTofu-only capabilities — state encryption and provider for_each

### 3.1 State and plan encryption — the `encryption` block

Terraform has no client-side encryption of state contents. S3 SSE-KMS is storage-level encryption: anyone allowed to read the state bucket sees decrypted plaintext, and local plan files and backups are plaintext outright. OpenTofu has encrypted state and plan client-side with the `encryption` block (or the `TF_ENCRYPTION` environment variable) since **1.7**.

The structure has two layers: a key provider and a method. The key provider produces a data encryption key (or wraps one with a KMS key), and `method "aes_gcm"` encrypts state and plan with that key. The `state`, `plan`, and `remote_state_data_sources` blocks choose which method each uses. When both environment and code configure encryption, the environment settings take precedence and the two are merged.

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

- **Key providers**: `pbkdf2` (passphrase at least 16 characters, iterations at least 200,000 with 600,000 default, key length 32 bytes by default), `aws_kms`, `gcp_kms`, `azure_vault`, `openbao` (Vault 1.14-compatible transit), and `external` (your own program).
- **KMS-backed providers generate a fresh data key per state or plan.** The OpenTofu docs recommend a separate KMS key for each state file: states stay cryptographically isolated, and KMS access control can scope permissions per file.
- **aes_gcm keys are 16, 24, or 32 bytes.** AES-GCM loses safety as the data encrypted under one key approaches its limit (“key saturation”), so enable KMS automatic rotation or prepare a `fallback` rollover for a `pbkdf2`/KMS setup.
- **`enforced = true`** stops OpenTofu from writing plaintext when `TF_ENCRYPTION` is missing and the code setting has been removed too. If only CI supplies the key through environment variables, always set it.
- **`remote_state_data_sources`** sets how `terraform_remote_state` data sources decrypt other projects' state. You can set a method for `default` or per data source name.
- **What encryption does not protect**: data loss, replay of an old state or plan, and the person running the `tofu` command. If many people need state access, run production plan and apply from CI, as the OpenTofu docs also advise.

#### Renaming keys or rotating them

Encrypted state carries metadata alongside the data, and that metadata contains the names of the key provider and method. Rename the key provider after enabling encryption and decryption fails. Two ways to avoid it:

1. **`encrypted_metadata_alias`** (OpenTofu 1.9+) — give the key provider a fixed alias stored independently of the configuration name. The `"app-prod-state"` in the example above is that alias. When two projects read the same state with different key provider names, the shared alias lets them decrypt it.
2. **A `fallback` block** — put the new method as primary and the old one in `fallback`. OpenTofu tries the new method first, retries with the fallback if reading fails, and always writes with the new method.

```hcl
state {
  method = method.aes_gcm.new_method
  fallback {
    method = method.aes_gcm.old_method
  }
}
```

#### Migrating from plaintext state to encryption

Enabling the `encryption` block on a repository with plaintext state makes OpenTofu refuse to read it. That is a protection against reading tampered plaintext. The migration goes like this:

1. Back up the state file and the keys, and rehearse the recovery steps first.
2. Add `method "unencrypted" "migrate" {}`, set the `state` block's method to the new `aes_gcm` method, and add `fallback { method = method.unencrypted.migrate }`.
3. Run `tofu apply`; state is re-written encrypted. Since OpenTofu 1.9, encryption configuration changes apply automatically even with no resource changes.
4. Remove the `fallback` block and set `enforced = true`. Move the `plan` block the same way.

To roll back, keep the original method in `fallback` and make `method.unencrypted.migrate` primary, then run `tofu apply`. Do not delete the original method configuration before the migration finishes.

```mermaid
flowchart TD
  A["tofu plan / apply"] --> M["method aes_gcm"]
  K1["key_provider aws_kms"] --> M
  K2["key_provider pbkdf2"] --> M
  K3["key_provider openbao"] --> M
  M --> ST["state file encrypted"]
  M --> PL["plan file encrypted"]
  M --> RS["remote_state_data_sources"]
  ST --> F{"decrypt with new method?"}
  F -->|"yes"| OK["read ok, writes use new method"]
  F -->|"no"| FB["retry with fallback method"]
  FB --> OK
```

### 3.2 Provider `for_each` — OpenTofu 1.9+, not in Terraform

Deploying the same infrastructure in several regions used to mean copying a `provider "aws"` block per region as aliases, or splitting root modules by region. OpenTofu **1.9.0** (2025-01-09) allowed `for_each` on aliased provider configurations and removed that duplication. Terraform has no equivalent as of December 2026. Terraform 1.17 allowing `const = true` variables and locals in `required_providers` (#39153) is about provider versions and sources, not repeating provider instances.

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

- **Alias required** — the default provider configuration must be exactly one, so `for_each` only works on an aliased configuration.
- **Static values only** — `for_each` takes values known statically, like variables and locals. Expressions depending on data sources or resource attributes are not allowed yet.
- **Static provider reference, dynamic instance key** — resources use `provider = aws.by_region[each.key]`. Each resource instance under the same provider configuration block can bind to a different provider instance.
- **Deprovision with `disabled_regions`** — a provider instance is still needed to destroy its resources. If the resource `for_each` matches the provider `for_each` exactly, removing a region removes its provider and destroy becomes impossible. So the resource `for_each` uses `setsubtract(var.regions, var.disabled_regions)` and shrinks one step after the provider. To retire a region, add it to `disabled_regions` and apply to destroy its resources, then remove it from `regions` on the next round. OpenTofu warns when the resource `for_each` equals the provider's.
- **Individual providers to modules** — there is no way yet to pass a whole provider set to a module; pass instances one at a time via the `providers` map.

## 4. Declarative refactoring and drift — moved, import, removed, refresh-only

### 4.1 `moved` — rename without destroying

Rename a resource or move it into a module and Terraform wants to destroy the old one and create a new one. A `moved` block (Terraform **1.1**+) declares that state should move from the old address to the new one. The plan should show only `has moved to` and zero destroys.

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

- The same block covers extracting a module (`aws_db_instance.orders` to `module.db.aws_db_instance.orders`), renaming a module call, and switching from `count` to `for_each`.
- `moved` blocks chain: with `a → b` and `b → c`, an `a` in state resolves to `c`.
- **Keep them long in shared modules.** Remove a `moved` block from a module other teams consume before they have applied it and their upgrade becomes a destroy and recreate. In a root module you can drop it once every environment has applied.
- An error appears if `from` still exists in configuration. Moving between resource types works only for pairs the provider allows, so in practice that becomes a `removed` plus `import` pair.

### 4.2 `import` — adopt existing resources declaratively

For a long time the only way to bring a console-created bucket or a resource made by another tool into state was `terraform import`. The `import` block, added in **1.5**, moves that into configuration so it goes through the same plan and apply review. Resources already in state are skipped, so running it repeatedly gives the same result.

```hcl
import {
  to = aws_s3_bucket.exports
  id = "orders-exports-prod"
}

resource "aws_s3_bucket" "exports" {
  bucket = "orders-exports-prod"
}
```

- `terraform plan -generate-config-out=generated.tf` drafts a `resource` block for the import target. The generated file includes every attribute the provider returned, defaults and computed values included, so turn literals into references, trim unnecessary attributes, and iterate until the plan shows only imports and zero changes.
- Since **1.7**, `import` blocks accept `for_each`, so many similar resources come in with one block.
- `import` blocks belong in the root module only.
- If the plan shows a replacement, the configuration does not yet describe the real resource. Do not apply.

### 4.3 `removed` — stop managing without destroying

When handing an S3 bucket to another team or taking a resource out of Terraform, people used to run `terraform state rm`. That changes state immediately with no review. The `removed` block in **1.7** declares the same thing in configuration and shows it in the plan first.

```hcl
removed {
  from = aws_s3_bucket.legacy_reports

  lifecycle {
    destroy = false
  }
}
```

- Omitting `lifecycle.destroy` or setting it `true` removes the resource from state and destroys the real resource. That matches deleting the resource block but makes the intent explicit. To stop managing only, set `destroy = false`.
- `from` cannot include an instance key (like `[0]`). You cannot remove a single `for_each` instance this way; it applies to the whole resource.
- Delete references to the resource from its resource block and elsewhere. `terraform validate` finds leftovers.
- To split a state in two, follow this order: add `import` to the new configuration and check the plan only, then add `removed` (`destroy = false`) to the old configuration and apply it first. Apply the new configuration next to adopt. The goal is to never have both states managing the same resource at once.

### 4.4 Review drift with `plan -refresh-only`

If someone changes a security group or strips a tag in the console, state and real infrastructure drift apart. `terraform refresh` overwrites state with that difference without review. Instead, run `terraform plan -refresh-only` to see what would change when state is brought in line with real infrastructure, then accept it with `terraform apply -refresh-only` if the change is intended.

- **`plan -refresh-only`** shows what changes when state matches the real values. If a value in the plan came from a console change, decide whether to codify or revert it.
- **Terraform 1.17's `-minimal-refresh`** refreshes only the resources with proposed changes. Use it to speed up plans on large states. It serves a different purpose from `-refresh-only`, which looks at all drift.
- **Automating drift detection** — run `plan -refresh-only -detailed-exitcode` on a schedule in CI to signal a difference with exit code 2. That lets code review catch who changed what in the console.

```mermaid
flowchart TD
  A["state change needed"] --> B{"what are you doing"}
  B -->|"rename or move"| C["moved block"]
  B -->|"adopt existing"| D["import block"]
  B -->|"stop managing"| E["removed + destroy = false"]
  B -->|"really delete"| F["delete resource block or removed"]
  B -->|"compare with reality"| G["plan -refresh-only"]
  C --> H["plan shows has moved, zero destroy"]
  D --> I["plan shows import, zero change"]
  E --> J["plan shows will not be destroyed"]
```

## 5. Module and state boundaries, CI/CD, checklist

### 5.1 How to split state

Put every resource in one state and every change grabs the same lock with the same blast radius. In practice you split by environment and layer.

| Layer | Example resources | Change frequency | Access |
|---|---|---|---|
| bootstrap | state bucket, KMS keys, OIDC trust | almost never | platform |
| network | VPC, subnets, routes, firewalls | low | network |
| data | RDS, ElastiCache, S3 | low | DBA/security |
| app | ECS/EKS, ALB, IAM roles | high | app teams |

- **Separate state per environment** (dev, staging, prod), with separate accounts or buckets. Only the prod deploy role reads the prod state bucket.
- **Pass values across layers with `terraform_remote_state` or SSM Parameter Store/Secrets Manager.** Do not edit another layer's state directly.
- **Keep fast-changing resources in the small layers.** Plan time and lock waits drop, and an app deploy never locks the network state.

### 5.2 Pinning versions and separating roles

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

- **Pin the tool with `required_version`.** `use_lockfile` (Terraform 1.11 GA, OpenTofu 1.10) and write-only attributes (Terraform 1.11, OpenTofu 1.11) need at least those versions. Teams moving to OpenTofu should check the `required_version` constraint does not conflict.
- **Pin provider minor ranges with `~>`** and commit the lock file. Run `init -upgrade` only in a deliberate PR.
- **Separate the state bucket role from the deploy role.** The backend's `assume_role` holds only state bucket read/write/lock permissions; the provider's `assume_role` is the role that deploys workloads.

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

### 5.3 Wiring into CI/CD

- **Plan on PRs, apply on main only.** After a human reviews the plan, the apply on main runs the saved plan. A saved plan can contain secrets (anything not ephemeral or write-only), so restrict artifact access or use OpenTofu plan encryption.
- **Get short-lived credentials via OIDC.** Do not store long-lived AWS access keys in repository secrets. For OIDC trust policies and immutable subject claims in GitHub Actions, see [GitHub Actions CI/CD in production](/en/posts/github-actions-cicd-security-optimization/).
- **Serialize concurrent runs.** Use a CI concurrency group so only one apply runs per environment, and add `-lock-timeout=5m`. The lock object also protects against humans running locally, not just CI.
- **Pin the validation steps.** Run `terraform fmt -check -recursive`, `terraform validate`, then `terraform plan` so format, syntax, and plan errors surface in the PR. The same goes for `tofu` with a different command name.
- **Separate secret lifecycles.** Terraform passes the initial password via a write-only attribute, while the application re-reads secrets at runtime — covered in [Reloading AWS Secrets Manager without restarting Spring Boot](/en/posts/spring-aws-secrets-manager-reload/).
- **Separate infrastructure change from deployment.** Roll out infrastructure first and control application rollout with canaries and blue-green from [Feature flags and progressive delivery in production](/en/posts/feature-flags-progressive-delivery-design/), so IaC plan risk and release risk stay apart.
- **Gateway and routing resources** connect to [Kubernetes Gateway API in production](/en/posts/kubernetes-gateway-api-design/), **per-tenant infrastructure** to [Multi-tenancy architecture in production](/en/posts/multitenancy-architecture-design/), **DB schema changes** to [Zero-downtime schema migration](/en/posts/zero-downtime-schema-migration/), and **graceful shutdown during replacement** to [Graceful shutdown in production](/en/posts/graceful-shutdown-design/).

### 5.4 Checklist before adopting

- **Turn on S3 locking** — `use_lockfile = true`, bucket versioning, SSE-KMS (`encrypt = true` + `kms_key_id`), and `s3:DeleteObject` only on the `.tflock` path. Move off DynamoDB through a period with both locks, once every runner is on 1.11 (Terraform) or 1.10 (OpenTofu).
- **Split IAM per object** — bucket `s3:ListBucket` (prefix condition), state `GetObject`/`PutObject`, `.tflock` `GetObject`/`PutObject`/`DeleteObject`. Never grant `DeleteObject` on state.
- **Move secrets out of state** — treat `sensitive = true` as masking only, and move to `ephemeral` values and `*_wo` attributes where the provider supports them. Note in the runbook that rotation requires bumping `*_wo_version`.
- **On OpenTofu, turn on state encryption** — `key_provider` (a separate KMS key per state where possible) plus `method "aes_gcm"`, `enforced = true` on `state` and `plan`, and `encrypted_metadata_alias` against renames. When migrating from plaintext, put the `unencrypted` method in `fallback` and back up first.
- **Review refactors in the plan** — `moved` shows zero destroys, `import` shows zero changes, `removed` (`destroy = false`) shows “will not be destroyed”. Avoid `state mv`, `state rm`, and `terraform refresh` outside emergencies.
- **Set state boundaries** — split by environment × layer (bootstrap, network, data, app) and reference across layers only with `terraform_remote_state` or a parameter store.
- **Pin versions and roles** — `required_version`, provider `~>` constraints, committed lock file, separate backend `assume_role` and provider `assume_role`.
- **Automate checks in CI** — `fmt -check`, `validate`, `plan` on PR; apply on main; concurrency group and `-lock-timeout`; periodic `plan -refresh-only` for drift.

Most IaC incidents start not from a green plan but from **what is left inside state**. Locking prevents concurrent runs, ephemeral and write-only keep secrets out of state, and OpenTofu's encryption adds another layer over what remains. Review refactors in the plan with `moved`, `import`, and `removed`, and accept drift only after looking at it with `-refresh-only`. With those five in place, state stays the management pointer your operations stand on.

Related reading: [GitHub Actions CI/CD in production](/en/posts/github-actions-cicd-security-optimization/), [Reloading AWS Secrets Manager without restarting Spring Boot](/en/posts/spring-aws-secrets-manager-reload/), [Zero-downtime schema migration](/en/posts/zero-downtime-schema-migration/), [Kubernetes Gateway API in production](/en/posts/kubernetes-gateway-api-design/), [Feature flags and progressive delivery in production](/en/posts/feature-flags-progressive-delivery-design/), [Multi-tenancy architecture in production](/en/posts/multitenancy-architecture-design/), [Graceful shutdown in production](/en/posts/graceful-shutdown-design/).
