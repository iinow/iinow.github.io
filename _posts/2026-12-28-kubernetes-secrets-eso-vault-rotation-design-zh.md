---
layout: post
title: "Kubernetes Secret管理实战设计：KMS v2、ESO v3、Vault/OpenBao与无停机轮换"
summary: "从 KMS v2 信封加密到 ESO v3.0 移除 v1beta1 与 RBAC 变更，再到 EKS Pod Identity 与 IRSA 的认证边界、Vault/OpenBao 投放方式以及基于 Reloader 的无停机轮换，梳理 Secret 管理的实战设计。"
image: /img/og/kubernetes-secrets-eso-vault-rotation-design-zh.png
image_alt: "Kubernetes Secret管理实战设计：KMS v2、ESO v3、Vault/OpenBao与无停机轮换"
category: 开发
lang: zh
ref: kubernetes-secrets-eso-vault-rotation-design
permalink: /zh/posts/kubernetes-secrets-eso-vault-rotation-design/
---

<dl class="facts">
  <div><dt>Secret 加密</dt><dd class="long">KMS v2</dd></div>
  <div><dt>ESO</dt><dd class="long">v3.0</dd></div>
  <div><dt>Reloader</dt><dd class="long">v1.4.25</dd></div>
  <div><dt>检查清单</dt><dd class="long">12<small>项</small></dd></div>
</dl>

默认配置下，Kubernetes 的 Secret 在 etcd 中几乎原样保存。如果 API 服务器启动时没有 `--encryption-provider-config`，唯一的提供者就是 `identity`，`data` 字段会以 Base64 字符串直接写进 etcd。Base64 只是编码而不是加密：能访问 etcd 或拥有 Secret 读权限的人会看到原值。更糟的是，任何能创建挂载该 Secret 的 Pod 的人，即使没有直接读权限，也能把值取出来。

2026 年 12 月的发布节奏说明这个领域正在快速变化。Kubernetes 1.38 于 12 月 16 日发布；External Secrets Operator（ESO）在 12 月 18 日的 **v3.0.0** 中彻底移除了 `external-secrets.io/v1beta1`。Sealed Secrets 最新为 10 月 26 日的 `v0.41.2`，HashiCorp Vault 为 2.2.3（12 月 21 日），OpenBao 为 2.7.2（10 月 26 日），Vault Secrets Operator（VSO）2.0.0（11 月 12 日）去掉了边车，Stakater Reloader 同时提供稳定版 `v1.4.25`（Helm chart 2.2.21）和基于 Operator SDK 重写的 v2 测试版。

本文以 **Kubernetes 1.38、ESO v3.0.0、Vault 2.2.3 / OpenBao 2.7.2、Reloader v1.4.25 为基准**，用六个部分梳理 Secret 的保存、投放与替换。

1. 为什么默认的 Kubernetes Secret 不够用 —— etcd 存储与 KMS v2 信封加密
2. 投放方式对比 —— Sealed Secrets、SOPS、ESO、Vault Agent、CSI 驱动、VSO
3. ESO v3 实战设计 —— `external-secrets.io/v1`、移除 `v1beta1`、Store 权限边界
4. EKS Pod Identity 与 IRSA —— 认证边界和 ESO 的坑
5. 无停机轮换流水线 —— Reloader、文件挂载与环境变量、应用重载
6. 安全与运维排障表，以及 12 项实战检查清单

## 1. 为什么默认的 Kubernetes Secret 不够用 —— KMS v2 信封加密

### 1.1 Secret 以明文躺在 etcd 里

Secret 出问题的地方有三处：**存储**、**访问**、**投放与轮换**。先看存储。

- `identity` 提供者不做任何转换。Kubernetes 官方文档明确写道：默认情况下 API 服务器将资源的明文表示存入 etcd。
- `data` 中的 Base64 是传输和展示用编码。文档也指出它不提供任何高于明文的机密性。
- etcd 备份、快照、节点磁盘，以及被复制出集群的 `kubectl get secret -o yaml` 输出，都是明文泄露路径。

访问控制也有官方警告。Kubernetes 的《Good practices for Kubernetes Secrets》写道：**能创建使用某 Secret 的 Pod 的用户，也能看到该 Secret 的值**。即使从未授予 `get secret`，只要能在该命名空间创建 Pod，就能挂载 Secret 并读出值。同一文档还指出，**授予 `list` 权限就隐含允许获取 Secret 内容**。因此要划分命名空间边界，对人的 `get`/`watch`/`list` 只给到最低限度，并把 etcd 访问限定给集群管理员。

### 1.2 EncryptionConfiguration —— 选择提供者

`EncryptionConfiguration` 的 `providers` 是有序列表：第一个提供者加密新的写入，读取时按顺序尝试直到解密成功。按 Kubernetes 1.38 文档，可选项如下。

| 提供者 | 方式 | 轮换与注意 | 状态 |
|---|---|---|---|
| `identity` | 不转换（明文） | 无 | 默认，无机密性 |
| `aescbc` | AES-CBC + PKCS#7 | 因填充预言攻击不推荐 | 密钥在控制平面主机上 |
| `aesgcm` | AES-GCM，随机 nonce | **每 20 万次写入必须轮换**，不自动化就别用 | 密钥在控制平面主机上 |
| `secretbox` | XSalsa20 + Poly1305 | 密钥在控制平面主机上 | 强度高，但可能过不了评审要求 |
| `kms` v1 | 信封，每个资源一个 DEK | 1.28 弃用，**1.29 起默认禁用**（`--feature-gates=KMSv1=true`） | 不建议使用 |
| `kms` v2 | 信封，基于 API 服务器种子的单次 DEK | 种子随 KEK 轮换一起轮换，**1.29 起稳定** | 生产默认选择 |

本地密钥（`aescbc`、`aesgcm`、`secretbox`）能防 etcd 泄露，却防不了主机被攻破，因为密钥就在同一个 `EncryptionConfiguration` 文件里。这就是把 KEK 放在远程 KMS 的 `kms` v2 成为实战基线的理由。应用层信封加密如何与之分工，可以继续看 [Argon2id 与 KMS 信封加密设计](/zh/posts/data-encryption-argon2id-kms-envelope-design/)。

### 1.3 KMS v2 —— 由 API 服务器种子派生单次 DEK

KMS v2 在控制平面主机的 Unix 域套接字上运行 gRPC 插件，`kube-apiserver` 通过它用远程 KMS 中的 KEK 包装数据加密密钥（DEK）。与 v1 最大的区别在于 DEK 的生成方式。

- **v1** 每次写入都生成新 DEK，每次解密都要调用 KMS 解包，调用频繁且慢。
- **v2** 用 API 服务器持有的秘密种子与随机数据经密钥派生函数生成**单次 DEK**。KEK 轮换时种子随之轮换。解包过的 DEK 会以明文缓存在 API 服务器内存中，可无限期解密而不再调用 KMS。
- 因此 v2 **没有 `cachesize`**。文档说明 KMS v2 不支持 `cachesize`，解包后的 DEK 缓存在内存中。
- 插件响应超时 `timeout` 默认为 **3 秒**。

插件通过 `Status` 调用报告兼容版本与 `key_id`（当前 KEK 名称），API 服务器在健康时**约每分钟**轮询一次，不健康时**每 10 秒**一次。`key_id` 变化表示 KEK 已轮换，API 服务器会把旧数据标记为 stale。受轮询间隔影响，KEK 轮换不会立即生效，API 服务器会依靠最后一次有效状态撑约 **3 分钟**。插件实现有几条规则。

- 若 `EncryptRequest` 返回的 `key_id` 与 `Status` 不同，响应会被丢弃且插件被视为不健康。
- 轮换期间 `key_id` 不能在两个值之间来回跳，且**已用过的 `key_id` 不得复用**（返回类似 `A_001` 的派生值或新值）。
- Kubernetes 无法控制写入次数，官方文档建议**至少每 90 天轮换一次 KEK**。
- 插件应把 `EncryptRequest` 控制在 100ms 以内、`DecryptRequest` 控制在 10ms 以内，因为 API 服务器启动时可能为填充 watch 缓存发出数千次 `DecryptRequest`。1.38 仍支持 `v2beta1` API，但稳定目标是 `v2`。

etcd 中保存的 Secret 以带提供者名称的前缀开头，KMS v2 为 `k8s:enc:kms:v2:`。

```bash
# 直接在 etcd 中查看 Secret 被哪个提供者加密
etcdctl get /registry/secrets/default/my-secret | head -c 300
```

```mermaid
flowchart TB
  subgraph CP["控制平面"]
    A["kubectl apply<br/>Secret 清单"] --> B["kube-apiserver<br/>EncryptionConfiguration<br/>首个提供者 = kms v2"]
    B -->|"gRPC · Unix 套接字"| C["KMS 插件<br/>timeout 默认 3 秒"]
    C <-->|"Encrypt · Decrypt<br/>每 1 分钟轮询 Status"| D["远程 KMS<br/>KEK · key_id"]
    B -->|"由种子与随机数派生 DEK<br/>AES-GCM 加密"| E["etcd<br/>k8s:enc:kms:v2: 前缀"]
  end
  F["默认 identity<br/>Base64 等同明文"] -.-> E
  G["automatic-reload<br/>每 1 分钟检查配置文件"] -.-> B
```

### 1.4 更换密钥 —— 自动重载与重新加密

`kube-apiserver` 默认只在启动时读取一次 `--encryption-provider-config` 文件。启用 `--encryption-provider-config-automatic-reload=true` 后，它**每分钟轮询**文件变化，无需重启 API 服务器即可换密钥。生效时间可通过指标 `apiserver_encryption_config_controller_automatic_reload_last_timestamp_seconds` 查看。

添加密钥并重写现有 Secret 的顺序如下。

```yaml
apiVersion: apiserver.config.k8s.io/v1
kind: EncryptionConfiguration
resources:
  - resources:
      - secrets
    providers:
      - kms:
          apiVersion: v2
          name: my-kms-provider
          endpoint: unix:///var/run/kms-plugin/kms.sock
          timeout: 3s
      - identity: {}
```

1. 把新密钥作为首个提供者加入 `EncryptionConfiguration`，并安全备份密钥材料。
2. 将配置推送到所有 API 服务器（重启或等待自动重载）。
3. 用新密钥重写现有 Secret。

```bash
# 用当前首个提供者重新保存所有命名空间的 Secret
kubectl get secrets --all-namespaces -o json | kubectl replace -f -
```

4. 用 `etcdctl` 确认前缀已是新提供者（`k8s:enc:kms:v2:`）后，才从配置中移除 `identity`。过早移除会让仍为明文的 Secret 无法读取。
5. 丢失密钥后，用该密钥加密的资源将无法通过 API 读取。文档警告唯一的补救办法是在 etcd 中直接删除对应条目。

### 1.5 访问边界 —— RBAC 与 etcd

启用了存储加密但访问控制松散也毫无意义。实战中守住这些线：

- 对人的 Secret `get`、`watch`、`list` 只作为例外授予。**`list` 等于读取内容。**
- 能创建挂载某 Secret 的 Pod 的人，实际上能读到它。团队可创建 Pod 的命名空间里，有哪些 Secret 本身就是安全边界。
- etcd 访问（包括只读）只属于集群管理员，etcd 备份和快照按同等级保护。
- 用 1.22 起推荐的 `TokenRequest` 短期令牌（投影卷）替代长期存在的 `kubernetes.io/service-account-token` Secret。
- 配置审计（audit）规则，捕捉同一主体短时间内连续读取多个 Secret 等泄露迹象。

## 2. 投放方式对比 —— Sealed Secrets、SOPS、ESO、Vault Agent、CSI、VSO

秘密的源头放在哪里、如何送到 Pod，决定了选哪类工具。生产里常见的六种如下。

| 方式 | Pod 收到什么 | 轮换 | 仓库与运维负担 |
|---|---|---|---|
| Sealed Secrets | 控制器解密后的 Kubernetes Secret | sealing key 每 30 天更新，真实值轮换另算 | Git 里只放 SealedSecret 密文 |
| SOPS（age、KMS） | 部署时解密的 Secret | 只在渲染时解密，无自动轮换 | 加密文件进 Git，但渲染路径会出现明文 |
| ESO v3.0 | 由 `ExternalSecret` 同步的 Kubernetes Secret | 每 `refreshInterval` 重读外部存储 | Git 里只有引用清单，控制器权限较宽 |
| Vault Secrets Operator 2.0 | 从 Vault/OpenBao 同步的 Kubernetes Secret | CRD 的 `refreshAfter`、`rolloutRestartTargets` | Vault 专用，原生 Secret 与 Reloader 契合 |
| Vault Agent Injector | 边车渲染的文件 `/vault/secrets`（tmpfs） | 租约在 2/3 处续期，静态值每 5 分钟 | 每个 Pod 一边车，依赖 Vault 可用性 |
| Secrets Store CSI Driver v1.6.2 | tmpfs 卷挂载（+可选 Secret 同步） | 自动轮换仍为 **alpha**，`RequiresRepublish` | DaemonSet（特权），需管理 SecretProviderClass |

```mermaid
flowchart TB
  A["秘密的源头在哪里"] --> B{"只靠 Git 仓库<br/>管理吗"}
  B -->|"是 · 离线 kubeseal"| C["Sealed Secrets<br/>sealing key 每 30 天更新"]
  B -->|"是 · age · KMS"| D["SOPS + age · KMS<br/>Argo CD KSOPS · AVP"]
  B -->|"否 · 外部存储"| E{"以 Kubernetes<br/>Secret 注入 Pod 吗"}
  E -->|"是"| F["ESO v3 · VSO 2.0<br/>ExternalSecret → Secret<br/>用 Reloader 滚动"]
  E -->|"否 · 文件挂载"| G{"能接受<br/>边车吗"}
  G -->|"能"| H["Vault Agent Injector<br/>tmpfs /vault/secrets"]
  G -->|"不能"| I["Secrets Store CSI Driver<br/>SecretProviderClass<br/>轮换为 alpha"]
```

### 2.1 Sealed Secrets v0.41.2 —— sealing key 更新与 CVE-2026-59341

Sealed Secrets 用 `kubeseal` 生成的 `SealedSecret`，由集群内控制器解密还原成 Secret。可以把密文提交到公开仓库是优点，但正因如此，**提交过的密文永远留在历史里，删不掉**。一旦 sealing key 泄露，就应把用该密钥加密的所有 SealedSecret 视为已泄露。

10 月 23 日的 `v0.41.0` 和 10 月 26 日的最新版 `v0.41.2` 带来几处控制器行为变化。

- 使用 `--watch-for-secrets` 后，控制器可**无需重启**检测 sealing key Secret 的新增、修改与删除（#2034）。
- 若有人手工修改了受管 Secret 的数据或类型，控制器会检测并**按 SealedSecret 自动修复**（#2073）。该修复可用 `--skip-recreate` 关闭，标签和注解的修改不会触发；但默认模式下修复会顺带清理模板里没有的标签和注解。
- 修复了使用 `--additional-namespaces` 时的启动崩溃（"concurrent map read and map write"，#2046）。

sealing key 默认**每 30 天**新建一次（`--key-renew-period`，设为 `0` 可关闭），旧密钥不会删除，因此旧的 SealedSecret 仍能解密。这里有个常见误解：**sealing key 的更新并不是真实密钥值的轮换。** README 明确指出，SealedSecret 的密钥更新和重新加密不能替代对真实密钥值的周期轮换。若 sealing key 泄露，应先用 `--key-cutoff-time`（或 `SEALED_SECRETS_KEY_CUTOFF_TIME`）生成新密钥，再修改真实密码并重新封印；顺序反过来会把新值也交给攻击者。

补丁级别也要确认。**CVE-2026-59341**（CVSS 4.2，Medium，`GHSA-qj4p-m373-p2wg`）影响 `v0.38.4` 及更早版本。未认证的 `POST /v1/verify` 和 `/v1/rotate` 处理器会先用 `Unseal()` 解密目标 Secret，再以解密结果为上下文执行 `spec.template.data` 中的 Go 模板；模板失败返回 HTTP 409、成功返回 200，于是处理器变成**逐字符猜测的解密预言机**。根因是 AEAD 的标签绑定没有包含 `spec.template.data`，攻击者可以保留合法的密文和元数据而替换模板逻辑。`v0.39.0` 修了 `/v1/verify`，`v0.40.0` 修了 `/v1/rotate`，当前最新是 `v0.41.2`。无法立即升级时，应封住到控制器 8080 端口的入口流量，但要记住集群内任何 Pod 都能访问它，`kubectl port-forward` 也能绕过；根本解法是升级。用 NetworkPolicy 收紧控制器命名空间边界的方法见 [Kubernetes NetworkPolicy 与 Cilium 实战设计](/zh/posts/kubernetes-networkpolicy-cilium-ebpf-design/)。

### 2.2 SOPS 与 age/KMS

SOPS 按值加密 YAML 或 JSON 内容，把文件提交到 Git。在 Argo CD 上通常用 KSOPS 或 AVP（Argo Vault Plugin）等插件在渲染时解密。它的优点是不把明文放进仓库，但渲染结果和缓存（例如 repo-server 的 Redis）中又会留下明文 Secret。解密密钥应放在部署系统而不是 Git 作者手里；由于没有自动轮换，值替换、重新加密和重新提交都要人工或另建流水线。GitOps 仓库结构和渲染路径的风险在 [GitOps 与 Argo CD 实战设计](/zh/posts/gitops-argocd-production-design/)第 5 章有整理。

### 2.3 ESO v3 —— 拉取成原生 Secret

External Secrets Operator 通过 `SecretStore`（或 `ClusterSecretStore`）让 `ExternalSecret`（或 `ClusterExternalSecret`）从 AWS Secrets Manager、Vault、OpenBao 等读取值，生成**原生 Kubernetes Secret**。对 Pod 来说它就是普通 Secret，既有的挂载、Reloader 和 GitOps 都能沿用。ESO 每隔 `refreshInterval` 重读外部存储并更新 Secret。v3.0.0 的 API 和权限变化在第 3 章单独说明。

### 2.4 Vault Agent Injector —— 边车与 tmpfs

Vault Agent Injector 是一个拦截 Pod `CREATE`、`UPDATE` 的变更 webhook。看到 `vault.hashicorp.com/agent-inject: "true"` 注解后，它会改写 Pod spec，注入 **init 容器和边车容器**。所有容器都会把共享内存卷（tmpfs）挂载到 `/vault/secrets`，init 容器在主容器启动前填充，边车负责持续的认证和渲染。

- 用 `vault.hashicorp.com/agent-inject-secret-<name>: <路径>` 指定秘密，用 `agent-inject-template-<name>` 定义 Consul Template 语法的渲染格式。
- 带租约的秘密在**租期 2/3** 处续期；无租约的静态值（KV v2）默认**每 5 分钟**重新获取（`static_secret_render_interval`）；有租约但不可续期的动态值在 **TTL 的 90%** 处重新获取（`lease_renewal_threshold`，默认 0.9）。带 `rotation_period` 的数据库 static role 会跟随 Vault 中的值变化。
- 值以文件形式到达，应用必须监视文件变化；它不创建 Kubernetes Secret，所以不在 Reloader 的范围内。
- init 容器要等 Vault 响应才会启动，因此 **Pod 启动和自动扩缩容直接依赖 Vault 可用性**。Vault 变慢或不可用时新 Pod 起不来，每个 Pod 还要多跑一个边车。

### 2.5 Secrets Store CSI Driver v1.6.2

Secrets Store CSI 驱动是各节点上由 kubelet 调用的 DaemonSet。在 `SecretProviderClass` 里声明用哪个提供者（Vault、AWS、Azure 等）取哪些键，挂载为 Pod 卷时，驱动会通过 gRPC 从提供者取值并写入 **tmpfs 卷**（Linux）。节点内部进行挂载操作需要 hostPath，驱动和提供者的套接字也放在 hostPath 上。驱动 DaemonSet 以 `privileged` 运行，Windows 节点上值会写到节点文件系统。

- 用 `syncSecret.enabled=true` 可以把同样的值同步为 Kubernetes Secret，只有这时 Reloader 之类的原生工具才适用。
- **自动轮换目前仍是 alpha**（`enableSecretRotation`）。`v1.6.0` 删除了专用轮换控制器，改用 CSI 的 `RequiresRepublish` 机制：kubelet 定期调用 `NodePublishVolume`，驱动借此重新取值。`--rotation-poll-interval`（默认 2 分钟）是**最短缓存时间**而非精确周期，轮换状态看 `SecretProviderClassPodStatus`。`v1.6.2`（11 月 5 日）修复了同步 Secret 的恢复与挂载处理问题。
- 读取挂载文件的应用必须监视文件变化；用环境变量的应用仍需重启。

### 2.6 Vault Secrets Operator 2.0.0

VSO 是面向 Vault 的 Kubernetes Operator，通过 `VaultStaticSecret`、`VaultDynamicSecret`、`VaultPKISecret`、`VaultAuth`、`VaultConnection` 等 CRD 把 Vault 秘密同步为 Kubernetes Secret。它与 ESO 同属“原生 Secret”阵营，与 Reloader、GitOps 契合。

- `v2.0.0`（2026-11-12）移除了部署中的 `kube-rbac-proxy` 边车。Operator 自己在 8443 上以 HTTPS 暴露 `/metrics`，并用 `TokenReview`、`SubjectAccessReview` 做认证授权。Prometheus 标签变为 `container="manager"`，无效 bearer token 的响应从 401 变为 500，仪表盘和告警需要调整。
- `v1.6.0` 增加了基于 Vault 事件的即时更新（`spec.syncConfig.instantUpdates`），并移除了 HCP Vault Secrets 支持。
- `rolloutRestartTargets` 现在只在 Secret 数据真正变化时重启滚动（v2.0.0 修复了 spec 变化导致的无效重启）。像 cert-manager `Certificate` 这样会改写 Secret 的工具，可以参考 [TLS 1.3、mTLS 与 cert-manager 实战设计](/zh/posts/tls-mtls-cert-manager-production-design/)。

## 3. ESO v3 实战设计 —— v1 API、移除 v1beta1、Store 边界

### 3.1 v3.0.0 发布 —— `v1beta1` 彻底移除

2026 年 12 月 18 日发布的 ESO `v3.0.0` 最大变化是 `#7395`：**从 CRD、Go 包和代码中整体删除 `external-secrets.io/v1beta1`**。涉及 `ExternalSecret`、`ClusterExternalSecret`、`SecretStore`、`ClusterSecretStore` 四种资源，只剩 `v1` 一个版本。Helm 值 `crds.unsafeServeV1Beta1` 也被删除，若它仍为 `true` 就升级到 3.0，chart 安装会失败。

版本演进如下。

| 版本 | `v1beta1` 变化 |
|---|---|
| v0.16.0 | 引入 `v1`，新建和更新对象以 `v1` 持久化 |
| v0.17.0 | `v1beta1` 弃用，不再对外提供 |
| v1.3.0 | 通过 `crds.unsafeServeV1Beta1` 暂时重新提供 `v1beta1` |
| **3.0** | 删除 `v1beta1` 与 `crds.unsafeServeV1Beta1` |

升级前每个集群要确认两件事：是否仍在提供 `v1beta1`（chart 是否设了 `crds.unsafeServeV1Beta1: true`）；etcd 中是否还有以 `v1beta1` 保存的对象（`status.storedVersions` 是否仍有记录）。两项都要在当前 2.x 上处理完再升 3.0。

```bash
# 检查 4 个 CRD 的 served/storage 版本与 storedVersions
for crd in externalsecrets clusterexternalsecrets secretstores clustersecretstores; do
  kubectl get crd "${crd}.external-secrets.io" \
    -o jsonpath='{.metadata.name}{"\n"}{range .spec.versions[*]}  {.name}{" served="}{.served}{" storage="}{.storage}{"\n"}{end}  storedVersions={.status.storedVersions}{"\n"}'
done
```

如果曾提供 `v1beta1`，先把清单、Helm release 和线上流量全部切到 `v1`，移除 `crds.unsafeServeV1Beta1`，再升到 3.0。除 alibaba 和 device42 提供者外，所有 `v1beta1` 字段在 `v1` 中都存在，改 `apiVersion` 并用 `kubectl apply --dry-run=server` 验证即可。注意，如果上一次 Helm release 的清单里还有 `v1beta1` 对象，3.0 chart 的升级或卸载可能失败，所以要在 2.x 上先用 `v1` 做一次 `helm upgrade`。

若 `storedVersions` 仍列出 `v1beta1`，3.0 的 CRD 会被直接拒绝。

```
The CustomResourceDefinition "externalsecrets.external-secrets.io" is invalid:
status.storedVersions[0]: Invalid value: "v1beta1": missing from spec.versions ...
```

此时**严禁删除 CRD**。删掉它会垃圾回收该类型的所有对象及其拥有的 Secret。正确做法是用 `v1` 重写对象再清理 `storedVersions`。

```bash
# 以当前存储版本（v1）重写所有对象
for kind in externalsecrets clusterexternalsecrets secretstores clustersecretstores; do
  kubectl get "${kind}.external-secrets.io" --all-namespaces -o json | kubectl replace -f -
done

# 告知 API 服务器只剩 v1
for crd in externalsecrets clusterexternalsecrets secretstores clustersecretstores; do
  kubectl patch crd "${crd}.external-secrets.io" --subresource=status --type=merge \
    -p '{"status":{"storedVersions":["v1"]}}'
done
```

### 3.2 支持策略 —— 只支持最新次版本

ESO **只支持最新的一个小版本**。新小版本一发布，旧的就结束。2.x 时代大约每两到四周发布一次，因此表中的 EOL 日期很密集。

| ESO | Kubernetes | 发布 | EOL |
|---|---|---|---|
| **3.0** | 1.37 | 2026-12-18 | 下一个版本发布前 |
| 2.15 | 1.37 | 2026-11-10 | 2026-12-18 |
| 2.14 | 1.37 | 2026-10-16 | 2026-11-10 |
| 2.13 | 1.36 | 2026-10-16 | 2026-10-23 |

3.0 发布当天 2.15 立即 EOL，3.0 列出的 Kubernetes 版本是 **1.37**（集群最新是 1.38，但 ESO 表里写的测试目标是 1.37）。官方建议一次升一个小版本。Helm chart 也升到 3.0.0，`kubeVersion` 要求 `>= 1.30.0-0`。

### 3.3 Chart RBAC 的破坏性变更 —— Store 属于集群管理员

v3.0.0 也改了 chart 的默认 RBAC（`#7463`）。以前命名空间的 `edit` 角色聚合了 `SecretStore`、`ClusterSecretStore` 和生成器的写权限，但按 ESO 的威胁模型，**SecretStore 与生成器属于集群管理员资源**，因此这些权限被拆到 `platform-admin` 角色。普通编辑者现在只能管理 `ExternalSecret`（以及启用时的 `PushSecret`）。

- 升级后，以前靠 edit 权限创建 `SecretStore` 的团队需要额外绑定 `external-secrets-platform-admin` 类角色。
- 检查现有 ClusterRole 聚合标签（如 `rbac.authorization.k8s.io/aggregate-to-edit`）是否会把新权限意外继承下去。
- 同一版本还移除了 TLS 1.0、1.1（#7427），拒绝 kubeconfig 中的本地凭据字段（#7410），并将 Go 升到 1.27.4（CVE-2026-97054，#7337）。

这类边界设计遵循与 [授权（Authorization）实战设计](/zh/posts/authorization-rbac-abac-rebac-design/)相同的角色分离原则。控制器持有强权限，谁能创建哪种 Store，就决定了该集群能读到的外部秘密范围。

### 3.4 SecretStore 与 ClusterSecretStore

| 项目 | `SecretStore` | `ClusterSecretStore` |
|---|---|---|
| 范围 | 单个命名空间 | 整个集群 |
| 被谁引用 | 同命名空间的 ExternalSecret | `spec.conditions` 允许的命名空间 |
| `serviceAccountRef` | 只需名字 | **必须带 `namespace`** |
| 风险 | 命名空间编辑者可创建并借用控制器身份 | 对所有命名空间开放则租户边界崩塌 |

`ClusterSecretStore` 的 `spec.conditions` 支持 `namespaceSelector`（标签选择器）、`namespaces`（名称列表）和 `namespaceRegexes`。多租户集群应通过这些条件限制每个 Store 可用的命名空间，并把 `SecretStore` 的创建权限只留给平台团队。

{% raw %}
```yaml
apiVersion: external-secrets.io/v1
kind: ClusterSecretStore
metadata:
  name: vault-kv
spec:
  conditions:
    - namespaceSelector:
        matchLabels:
          secrets.example.io/team: payments
  provider:
    vault:
      server: "https://vault.example.internal:8200"
      path: "kv"
      version: "v2"
      auth:
        kubernetes:
          mountPath: "kubernetes"
          role: "eso-payments"
          serviceAccountRef:
            name: "eso-payments"
            namespace: "payments"
```
{% endraw %}

### 3.5 ExternalSecret 的约定 —— 默认值与生成器

`ExternalSecret` 的 `target` 默认 `creationPolicy: Owner`、`deletionPolicy: Retain`。

- `creationPolicy` 可取值 `Owner`（ExternalSecret 拥有 Secret）、`Orphan`、`Merge`、`None`，以及 v3 新增的 `CreateOrMerge`。
- `deletionPolicy` 可取值 `Delete`（外部值消失时删除 Secret）、`Merge`（只删键）、`Retain`（保留 Secret）。
- `refreshInterval: 0` 表示不做周期同步。间隔短会增加外部 API 调用和 etcd 写入，过长则轮换生效慢。
- 通过 `spec.dataFrom[].sourceRef.generatorRef` 使用的**生成器每次调用都会产生新值**。若 `refreshInterval` 很短，Secret 会不停更新，加上 Reloader 就会反复滚动。
- `PushSecret`、`ClusterPushSecret` 相反，是把 Kubernetes Secret 推向外部存储的资源，仍在 `v1alpha1`。`generators.external-secrets.io/v1alpha1` 组共有 19 个 CRD：`ECRAuthorizationToken`、`Password`、`VaultDynamicSecret`、`STSSessionToken` 等 17 种生成器，加 `ClusterGenerator`，以及在 v3 中列为管理员资源的 `GeneratorState`。
- v3 在 `generatorStatePolicy` 中增加了拒绝非字符串用户名的校验（#7464）。

{% raw %}
```yaml
apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata:
  name: payment-db
  namespace: payments
spec:
  refreshInterval: 1h
  secretStoreRef:
    kind: ClusterSecretStore
    name: vault-kv
  target:
    name: payment-db
    creationPolicy: Owner
    deletionPolicy: Retain
  data:
    - secretKey: password
      remoteRef:
        key: payments/database
        property: password
    - secretKey: jdbc-url
      remoteRef:
        key: payments/database
        property: url
```
{% endraw %}

## 4. EKS Pod Identity 与 IRSA —— 认证边界和 ESO 的坑

ESO 要读取 AWS Secrets Manager 或 Parameter Store，需要 AWS 凭据。可以把静态密钥写进 SecretStore，但在 EKS 上通常用 IRSA 或 EKS Pod Identity。两者发放凭据的方式不同，而且 **ESO 在使用 Pod Identity 时有一个坑**。

### 4.1 IRSA —— OIDC 联邦与 ServiceAccount 注解

IRSA（IAM Roles for Service Accounts）把集群的 OIDC 提供者注册为 IAM 身份提供者，并给 ServiceAccount 打上 `eks.amazonaws.com/role-arn` 注解，用该 SA 的投影令牌向 AWS 换取角色，SDK 走 `AssumeRoleWithWebIdentity`。

在 ESO 中通过 SecretStore 的 `spec.provider.aws.auth.jwt.serviceAccountRef` 走这条路径。若是 `ClusterSecretStore`，必须填写 `serviceAccountRef.namespace`，因为单看 Store 无法知道是哪个命名空间的 SA。角色信任策略把 OIDC 的 `sub` 限定为 `system:serviceaccount:<namespace>:<sa>`，并把 `aud` 限定为 `sts.amazonaws.com`。

### 4.2 EKS Pod Identity —— 节点代理发放凭据

EKS Pod Identity 由每个节点上的代理（Amazon EKS Pod Identity Agent）调用 EKS Auth API 的 `AssumeRoleForPodIdentity` 取得临时凭据并交给 Pod。集群会注入链路本地地址 `http://169.254.170.23/v1/credentials` 和令牌文件（`/var/run/secrets/pods.eks.amazonaws.com/serviceaccount/eks-pod-identity-token`，audience `pods.eks.amazonaws.com`，有效期 86400 秒），供 SDK 的容器凭据提供者使用。无需注册 OIDC 提供者。

角色信任策略的主体是 `pods.eks.amazonaws.com`，必须允许 `sts:AssumeRole` 和 `sts:TagSession`。关联通过 EKS API 创建。

```bash
aws eks create-pod-identity-association \
  --cluster-name my-cluster \
  --namespace external-secrets \
  --service-account external-secrets \
  --role-arn arn:aws:iam::111122223333:role/eso-secrets-reader
```

### 4.3 ESO 的坑 —— `serviceAccountRef` 不能与 Pod Identity 混用

在 EKS Pod Identity 下，Pod 只能拿到**绑定在自己 ServiceAccount 上的角色**的凭据。ESO 控制器无法冒充其他 ServiceAccount 去获取 Pod Identity 凭据，因此在用 Pod Identity 的 Store 里写 `serviceAccountRef` 会报 `unable to create session: an IAM role must be associated with service account ...`。此时 Store 里根本不要写 `auth` 段，控制器靠其 `external-secrets` ServiceAccount 上的那一条关联获取凭据。

但当同一个控制器能读所有命名空间的秘密时，命名空间边界就消失了。解决方法是**角色链**。

1. 在控制器角色（例如 `eso-secrets-reader`）的信任策略里允许它 `sts:AssumeRole` 各团队的子角色。
2. 在每个 Store 的 `spec.provider.aws.role` 写上该团队的子角色。
3. 打开 `spec.provider.aws.sessionTagsPolicy: Simple`，ESO 会自动附加会话标签 `esoNamespace`（ExternalSecret 所在命名空间）、`esoStoreName`、`esoStoreKind`。
4. 子角色的信任策略用 `aws:PrincipalTag/esoNamespace` 等条件强制“只有该命名空间的 ExternalSecret 能使用这个角色”。需要 `sts:TagSession` 权限。

{% raw %}
```yaml
apiVersion: external-secrets.io/v1
kind: SecretStore
metadata:
  name: aws-payments
  namespace: payments
spec:
  provider:
    aws:
      service: SecretsManager
      region: ap-northeast-2
      role: arn:aws:iam::111122223333:role/payments-secrets-reader
      sessionTagsPolicy: Simple
```
{% endraw %}

还要记住：任何能创建 Store 的人都可以写上控制器有权担任的任意角色名。应把 `SecretStore` 创建权限收紧到平台团队，或像 3.4 节那样用 `conditions` 限制 `ClusterSecretStore` 并配合会话标签条件。`sessionTagsPolicy: Custom` 可追加 `customSessionTags`，`sessionTags` 与 `transitiveTagKeys` 可指定跨角色链保留的固定标签。

### 4.4 IRSA 与 Pod Identity 对比

| 项目 | IRSA | EKS Pod Identity |
|---|---|---|
| 信任主体 | 集群 OIDC 提供者 | `pods.eks.amazonaws.com` |
| 配置单位 | ServiceAccount 注解 + IAM 信任策略 | Pod Identity 关联（命名空间、SA、角色） |
| 凭据路径 | `AssumeRoleWithWebIdentity` | 节点代理 → `AssumeRoleForPodIdentity` |
| Pod 前提 | 投影 SA 令牌（OIDC） | 节点上有 Pod Identity 代理 |
| ESO 配置 | `auth.jwt.serviceAccountRef`（ClusterSecretStore 需 `namespace`） | 不写 `auth`，需要时用 `role` + `sessionTagsPolicy` |
| 按命名空间分角色 | 可为每个 SA 直接绑定不同角色 | 控制器不能冒充 SA → 子角色链 + 会话标签条件 |
| 节点外、其他集群 | 有 OIDC 即可 | 只在装了 Pod Identity 代理的节点上 |

在 EKS 上新建时，Pod Identity 配置更少，靠节点级代理工作。但它与 ESO“Store 指定任意 SA”的模式不匹配，因此按团队隔离要用 4.3 节的角色链来解决。

## 5. 无停机轮换流水线 —— Reloader、文件挂载、应用重载

即使秘密保存得当、读取顺畅，最后一道关是**值一变就让运行中的 Pod 用上新值**。

### 5.1 环境变量与文件挂载

把 Secret 放进 Pod 有两种方式，刷新行为不同。

| 注入方式 | Secret 变化时 | 应用如何用上新值 |
|---|---|---|
| 环境变量（`env`、`envFrom`） | 运行中的 Pod **不会更新** | 重建 Pod（滚动） |
| 卷挂载 | kubelet 跟踪并更新卷（最终一致） | 应用重读文件或重启 |
| `subPath` 挂载 | **不会自动更新** | 滚动 |
| Vault Agent、CSI 边车/卷 | 文件按周期或事件刷新 | 应用监视文件 |

卷挂载也不是即时的。官方文档说明，从 Secret 更新到新键投射进 Pod 的延迟可能长达 **kubelet 同步周期 + 缓存传播延迟**（按缓存方式为 watch 传播、配置的缓存 TTL，或直接轮询时为 0）。kubelet 默认同步周期为 1 分钟。用 `subPath` 挂载会完全退出自动更新，因此需要轮换的 Secret 应不带 `subPath` 按目录挂载，让应用跟随 `..data` 软链接切换。

### 5.2 Reloader —— v1.4.25 是稳定版，v2 是测试版

Stakater Reloader 监视被引用的 Secret 和 ConfigMap，变化时给工作负载的 Pod 模板打补丁，触发滚动重启。2026 年 12 月的稳定线是 **`v1.4.25`**（11 月 20 日），Helm chart 为 **`2.2.21`**（11 月 23 日）。仓库把 v1 的 `master` 功能冻结，只修安全与严重 bug；基于 Operator SDK 重写的 **v2 仍是预发布**（`v2.0.0-beta.3`，11 月 20 日；chart `3.0.0-beta.6`）。新上生产建议固定 `v1.4.25`，v2 迁移另行规划。chart `2.2.21` 修复了尊重 Pod 模板上的排除注解（#1274）、monitor 的 `namespaceSelector`（#1275），以及 `scoped` 模式下 `reloadOnCreate` 的初始列表处理（#1283）。

| 注解 | 写在哪 | 作用 |
|---|---|---|
| `reloader.stakater.com/auto: "true"` | 工作负载 | 所引用的任意 ConfigMap、Secret 变化即重启 |
| `secret.reloader.stakater.com/auto: "true"` | 工作负载 | 只对引用的 Secret 变化反应 |
| `secret.reloader.stakater.com/reload: "my-secret"` | 工作负载 | 即使未引用也监视指定 Secret |
| `reloader.stakater.com/search: "true"` + `reloader.stakater.com/match: "true"` | 工作负载 + Secret/ConfigMap | 两者都标注才重启（避免共享 Secret 误触发） |
| `reloader.stakater.com/ignore: "true"` | Secret/ConfigMap | 该资源不会触发任何工作负载重启 |
| `secretproviderclass.reloader.stakater.com/auto: "true"` | 工作负载 | CSI 的 SecretProviderClass 变化时重启 |
| `reloader.stakater.com/rollout-strategy: "restart"` | Argo Rollouts | 不改模板、直接删 Pod 重启（避免漂移） |

在 Helm chart 中打开 **`reloader.enableCSIIntegration: true`**（默认 `false`）还能感知 CSI 挂载 Secret 的变化。`auto` 与 `search` 不能同时使用，`auto` 优先；`auto: "false"` 关闭单个工作负载的重启。

需要注意的是，Reloader 在 **Secret 每次变化时**都会滚动。如果给每次调用都产生新值的生成器（3.5 节）或几分钟就变的短期令牌 Secret 加上 `auto: "true"`，会引发滚动风暴。应改用 `match: "true"` + `search: "true"`、显式 `reload` 或 `ignore` 缩小范围，并把 `refreshInterval` 调长。与 Argo CD 同用时，Reloader 修改的 Pod 模板可能显示为 `OutOfSync`，可用 `ignoreDifferences` 忽略该字段；若是 Argo Rollouts，可考虑 `rollout-strategy: "restart"`（[GitOps 与 Argo CD 实战设计](/zh/posts/gitops-argocd-production-design/)第 4 章）。

### 5.3 应用重载 —— 以 Spring Boot 4 为例

Pod 拿到新 Secret，但应用继续用启动时读到的值也没有意义。Spring Boot 4 在启动时读取环境变量，文件注入的值也只有在应用重读时才会更新。

- **Spring Cloud AWS 的 Secrets Manager 重载**让应用定期重读 Secrets Manager，只在值变化时替换 Bean（默认检查周期 1 分钟）。Spring Boot 4.x + Spring Cloud AWS 4.2.2 下的三行配置和两种策略的区别见 [Spring 无需重启重读 AWS Secrets Manager 中的 Secret](/zh/posts/spring-aws-secrets-manager-reload/)。
- 像数据库密码这类由连接池持有的值，替换 Bean 后旧连接仍用旧密码。需要通过 Pod 滚动创建新连接池，或在 `maxLifetime` 内用新凭据重新连接。
- 滚动期间无中断依赖三个条件：Readiness Probe 通过后才接流量；收到 SIGTERM 后先处理完在途请求再退出；用 `maxUnavailable` 和 PDB 限制同时下线的 Pod 数。Probe 默认值和失败阈值见 [Kubernetes Probe 与资源限制实战设计](/zh/posts/k8s-probes-and-resources-design/)，退出顺序与预算见 [Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/)。

### 5.4 轮换顺序 —— 让两份凭据并存

无停机轮换的核心是**新值生效后才作废旧值**。对于数据库用户、密码或 API 密钥这类一替换旧值就立即失效的凭据，要在存储中建立“发放新值（保留旧值）→ 传播与滚动 → 确认无人再用旧值 → 作废旧值”的顺序。

```mermaid
stateDiagram-v2
    state "Active 生效" as Active
    state "Grace 并存" as Grace
    state "Retired 作废" as Retired
    [*] --> Active: 签发新凭据
    Active --> Grace: 到达轮换周期
    Grace --> Grace: 新 Pod Ready · 确认新值
    Grace --> Retired: 使用旧值的 Pod 为 0
    Retired --> [*]: 删除旧凭据
```

ESO 的 `refreshInterval`、VSO 的调谐、Vault Agent 的租约续期产生新值，Reloader（或监视文件的应用）把 Pod 迁到新值上。用序列图表示如下。

```mermaid
sequenceDiagram
  participant V as Vault · AWS Secrets Manager
  participant E as External Secrets Operator
  participant A as API 服务器 · etcd
  participant R as Reloader
  participant P as Pod
  E->>V: 每 refreshInterval 读取
  V-->>E: 新的 Secret 值
  E->>A: 更新 Secret
  A-->>R: watch 事件
  R->>A: 在 Pod 模板记录重启时间
  A-->>P: RollingUpdate · 新 Pod 启动
  P->>P: Readiness 通过后接流量
  Note over P: 若用文件挂载而非环境变量<br/>kubelet 会更新卷
```

旧值何时作废由生命周期最长的使用方决定：滚动完成前启动的 Pod、连接池的 `maxLifetime`、批处理 Job、缓存令牌的过期时间都要过去。把这个等待期写成“宽限窗口”，在窗口结束前不删除旧值。把滚动和轮换耗时记成指标（如 ExternalSecret 的 `Ready` 状态、Reloader 重启次数、401 与认证错误率），就能用数据判断宽限窗口是否足够。

## 6. 排障表与 12 项实战检查清单

### 6.1 常见症状

| 症状 | 原因 | 处理 |
|---|---|---|
| etcd 中的 Secret 没有 `k8s:enc:` 前缀 | 没有 `--encryption-provider-config`，或 `identity` 排在首位 | 把 KMS v2 设为首个提供者并重新保存全部 Secret |
| KMS v2 配置写了 `cachesize` 报错 | v2 不支持 `cachesize` | 删掉该项，交给内存缓存 |
| 换了 KEK 新写入仍用旧密钥 | `Status` 每分钟轮询 + 最长 3 分钟 coast | 等 3+N+M 分钟，或重写全部 Secret |
| `no matches for kind "ExternalSecret" in version "external-secrets.io/v1beta1"` | 清单或 GitOps 同步仍用 `v1beta1` | 把 `apiVersion` 改为 `external-secrets.io/v1`，用 `--dry-run=server` 验证 |
| Helm 升级失败：`crds.unsafeServeV1Beta1 was removed in 3.0` | chart 值还在 | 先把客户端迁到 `v1`，再删除该值 |
| CRD 被拒：`status.storedVersions[0] ... "v1beta1"` | etcd 中仍有 `v1beta1` 对象 | 用 `v1` 对全部对象 `replace`，再 patch `storedVersions`。不要删 CRD |
| Helm release 无法升级或卸载 | 上一版清单里有 `v1beta1` 对象 | 在 2.x 上用 `v1` 升级一次，或按 Helm 文档修正 release 清单 |
| 升级后编辑者无法创建 `SecretStore` | chart 3.0 的 RBAC 变更（#7463） | 绑定 `platform-admin` 类角色，检查聚合标签 |
| `unable to create session: an IAM role must be associated with service account` | EKS Pod Identity 与 `serviceAccountRef` 混用 | 去掉 Store 的 `auth`，用控制器 SA 关联 + `role` 角色链 |
| 带会话标签的 `AssumeRole` 报 `AccessDenied` | 信任策略缺 `sts:TagSession` 或 `PrincipalTag` 条件 | 在信任策略加 `sts:TagSession` 与 `aws:PrincipalTag/esoNamespace` 条件 |
| 轮换后 Pod 仍用旧值 | 环境变量注入、`subPath` 挂载、kubelet 同步延迟、应用缓存了启动值 | 改为不带 `subPath` 的卷挂载、用 Reloader 滚动、应用监视文件 |
| Secret 一变更就滚动风暴 | 生成器或短 TTL Secret 配了 `auto: "true"` | `search` + `match`、显式 `reload`、`ignore`、调整 `refreshInterval` |
| CSI 挂载的值不轮换 | `enableSecretRotation` 未开（alpha）、缓存时间未到、提供者不支持 gRPC | 开启轮换，检查 `rotationPollInterval` 与 `SecretProviderClassPodStatus` |
| Sealed Secrets 把手改的 Secret 改回去 | v0.41 的自动修复（#2073） | 不需要时用 `--skip-recreate`；标签注解修改不会触发 |

### 6.2 12 项实战检查清单

- [ ] 在每个集群确认 `--encryption-provider-config`，首个提供者为 `kms` v2。若首位是 `identity`，改为 KMS v2、重写全部 Secret 后再移除 `identity`。
- [ ] 至少每 90 天轮换一次 KMS KEK。同时检查 `--encryption-provider-config-automatic-reload=true`、插件 HA、`Status` 与 `key_id` 的稳定性、3 秒 `timeout`。
- [ ] 重写后用 `etcdctl` 确认前缀为 `k8s:enc:kms:v2:`，并记录密钥备份方式和丢失密钥的后果（相关资源无法读取）。
- [ ] 最小化 Secret 的 RBAC。对人的 `get`/`watch`/`list` 只作例外，并向团队说明 **`list` 等同于读内容、Pod 创建权限等同于该命名空间的 Secret 读权限**。同时确定 etcd 访问、备份和审计规则。
- [ ] 按服务选定并记录投放方式（Sealed Secrets、SOPS、ESO、VSO、CSI、Vault Agent）。GitOps 仓库里只放引用与密文。
- [ ] 将 ESO 升到 v3.0.0。确认清单和 chart 中 `external-secrets.io/v1beta1` 字符串为 0、`storedVersions` 只有 `v1`、Helm 值 `crds.unsafeServeV1Beta1` 已移除。
- [ ] 落实 ESO chart 3.0 的 RBAC 变更：把 `SecretStore`、`ClusterSecretStore`、生成器的管理拆到 `platform-admin` 角色，并检查现有 ClusterRole 聚合标签不会继承新权限。
- [ ] 用 `spec.conditions`（`namespaceSelector`、`namespaces`、`namespaceRegexes`）收紧 `ClusterSecretStore` 的可用命名空间，Store 创建权限只给平台团队。
- [ ] 确定 EKS 认证边界。Pod Identity：控制器 SA 关联 + `spec.provider.aws.role` + `sessionTagsPolicy: Simple` + `sts:TagSession` 与 `PrincipalTag` 信任条件；IRSA：按 SA 分角色，并确认 `ClusterSecretStore` 的 `serviceAccountRef.namespace`。
- [ ] 评估 `ExternalSecret` 的 `refreshInterval`（为 0 时不周期同步）、默认 `creationPolicy: Owner`、`deletionPolicy: Retain`，以及生成器每次调用都会产生新值这一点，定好取值。
- [ ] 做好无停机轮换：需要更新的值用不带 `subPath` 的卷挂载而非环境变量；Reloader 用 `auto` 或 `search` + `match` 缩小范围；用 Readiness、preStop、PDB 防止滚动期间掉流量；遵循“签发新凭据 → 传播与滚动 → 宽限窗口 → 作废旧值”的顺序。
- [ ] 将 Sealed Secrets 升到 `v0.41.2` 以上以覆盖 CVE-2026-59341，并**同时**运营 sealing key 更新（30 天）与真实值轮换。固定 Vault、OpenBao、VSO、CSI 驱动和 Reloader 的版本，定期查看发布与 CVE。

---

Secret 管理不是挑一个工具，而是把边界一层层垒起来：存储用 KMS v2，访问用 RBAC 与命名空间，投放用 ESO v3 或 VSO 这样的原生 Secret，落到 Pod 用 Reloader 与应用重载，替换顺序用两份凭据并存。2026 年 12 月的这些变化——ESO v3.0.0 移除 `v1beta1` 与 RBAC 变更、Sealed Secrets 的 CVE-2026-59341——就是现在该核对版本的理由。用签名和 SBOM 验证控制器镜像的方法，可继续看 [供应链安全：SBOM、cosign 与 SLSA 实战设计](/zh/posts/supply-chain-security-sbom-cosign-slsa-design/)。
