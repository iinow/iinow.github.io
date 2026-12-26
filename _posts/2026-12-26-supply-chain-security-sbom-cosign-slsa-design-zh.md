---
layout: post
title: "软件供应链安全实战：SBOM、Cosign v3、SLSA 1.2与Kyverno验证"
summary: "从 CycloneDX 1.7 与 SPDX 3.0.1 SBOM、跨扫描器盲区，到 Cosign v3.1.7 签名、SLSA v1.2 源版本轨道、GitHub Attestations 与 Kyverno 1.20 准入验证。"
image: /img/og/supply-chain-security-sbom-cosign-slsa-design-zh.png
image_alt: "软件供应链安全实战：SBOM、Cosign v3、SLSA 1.2与Kyverno验证"
category: 开发
lang: zh
ref: supply-chain-security-sbom-cosign-slsa-design
permalink: /zh/posts/supply-chain-security-sbom-cosign-slsa-design/
---

<dl class="facts">
  <div><dt>cosign</dt><dd>3.1.7</dd></div>
  <div><dt>SBOM</dt><dd class="long">CycloneDX 1.7</dd></div>
  <div><dt>SLSA</dt><dd>v1.2</dd></div>
  <div><dt>策略引擎</dt><dd class="long">Kyverno 1.20</dd></div>
</dl>

软件供应链安全不是“给镜像签个名”一行就能结束的事。构建镜像的源码是不是对的、镜像里装了哪些包、这些包有没有已知漏洞、签名的 Workflow 是不是你信任的那个、集群是不是**真的验证通过才放行**，这条链要一环扣一环。少一环，其他环节就只是在“假装验证”。生成 SBOM 后换了扫描器，大多数 OS 漏洞会悄悄消失；只签名不做准入策略，没签名的镜像照样能跑。

本文的基准版本是 **CycloneDX 1.7**（2025-10-21，ECMA-424 第 2 版 2025-12-10）、**SPDX 3.0.1**、**Trivy 0.78.0**（2026-12-14）/ **Syft 1.58.0**（2026-12-16）/ **Grype 0.124.0**（2026-12-17）、**Cosign 3.1.7**（2026-12-17）、**SLSA v1.2**（2025-11-24 Approved）、GitHub **actions/attest@v4**、**Kyverno 1.20.0**（2026-11-11）、**Sigstore Policy Controller 0.15.1**（2026-03-26）。最近一个月变化很多——Trivy 的 SPDX 3.0 输出、Cosign 验证参数语义变化、Kyverno 1.20 移除 legacy `ClusterPolicy`——照搬 2025 年的教程，命令可能跑不起来，或者以错误的理由通过。

全文六章：第 1 章是威胁模型与整条流水线；第 2 章是 SBOM 标准与跨扫描器盲区；第 3 章是 Sigstore 与 Cosign v3 的 Bundle 签名；第 4 章是 SLSA v1.2 与 GitHub Artifact Attestations；第 5 章是 Kubernetes 准入验证（Kyverno 与 Policy Controller）的坑；第 6 章是端到端工作流与检查清单。CI Workflow 本身见 [GitHub Actions CI/CD 安全优化](/zh/posts/github-actions-cicd-security-optimization/)，镜像层见 [Spring Boot Docker 镜像优化](/zh/posts/spring-boot-docker-image-optimization/)，部署见 [GitOps 与 Argo CD](/zh/posts/gitops-argocd-production-design/)，Pod 隔离见 [Cilium 网络策略](/zh/posts/kubernetes-networkpolicy-cilium-ebpf-design/)，签名信任的根基 TLS 见 [TLS 1.3、mTLS 与 cert-manager](/zh/posts/tls-mtls-cert-manager-production-design/)。

1. 威胁模型与流水线全貌——五个部件、基准版本、各自证明什么又不证明什么
2. SBOM 标准与跨扫描器盲区——CycloneDX 1.7 与 SPDX 3.0.1、Trivy 0.77·0.78 变化、混用扫描器实测、用 VEX 分离误报
3. Sigstore 与 Cosign v3——protobuf Bundle 默认值、keyless 与 KMS、v3.1.7 阈值参数、legacy Bundle 验证绕过
4. SLSA v1.2 与 GitHub Artifact Attestations——Build Track L0–L3、Source Track L1–L4、`actions/attest@v4`、`gh attestation verify`
5. Kubernetes 准入验证——Kyverno 1.20 `ImageValidatingPolicy`、Policy Controller 0.15.1 的静态密钥限制、无 Referrers API 的仓库陷阱
6. 端到端流水线与运维——完整工作流、digest 固定、分阶段上线、症状对照表、12 项检查清单

## 1. 威胁模型与流水线全貌

### 1.1 防的是什么

供应链攻击从“不是你的代码”的地方进来。实务中常见的五类：

- **依赖或基础镜像被篡改**：Tag 没变但内容变了。Tag 是可变的，`nginx:1.25.0` 可能在某天指向另一个 digest。
- **构建环境被污染**：CI Runner 上的脚本或插件偷偷改动构建产物。PR 标题变成 Shell 命令的 pwn request 也属于这一类。
- **身份伪造**：把别的 Workflow、别的仓库或用攻击者密钥签名的镜像当成“自家的”接收。
- **漏报**：扫描跑了，但工具组合导致大部分漏洞被丢掉。这是最安静也最常见的问题。
- **推送后被篡改**：按 Tag 而不是 digest 部署，跑起来的是另一个镜像。

对应的手段是 SBOM、漏洞扫描与 VEX、构建来源（provenance）、签名、准入策略。它们各自证明的东西不同。

### 1.2 五个部件——证明什么、不证明什么

| 部件 | 代表工具 | 证明 | 不**证明** |
|---|---|---|---|
| SBOM | Syft 1.58.0、Trivy 0.78.0 | 镜像里有什么（组件、版本、许可证） | 是否有漏洞、是否安全 |
| 漏洞扫描 + VEX | Grype 0.124.0、Trivy、OpenVEX | 与已知 CVE 的匹配、不受影响的判断 | 尚未公开的漏洞 |
| 构建来源 | SLSA v1.2、`actions/attest@v4` | 哪个仓库、Workflow、提交在哪平台上构建 | 代码质量、没有漏洞 |
| 签名 | Cosign 3.1.7、Sigstore | 谁（哪个身份）签了这份 digest | 签名者是否善意 |
| 准入策略 | Kyverno 1.20、Policy Controller 0.15.1 | 不符合条件的镜像被**拦下** | 是否覆盖了所有路径（那是网络策略等层的职责） |

表最后两列是本文核心。常见误解是“有 provenance（构建凭据）就安全”，但 GitHub 文档写得很清楚：provenance 是**来源证明，不是质量或安全证明**。构建来源确认镜像出自你指定的 Workflow，漏洞要另外扫描，签名则把产物与批准它的身份绑定起来。

### 1.3 基准版本与近期变化

| 部件 | 基准版本 | 日期 | 本文关注的变化 |
|---|---|---|---|
| CycloneDX | 1.7 / ECMA-424 第 2 版 | 2025-10-21 / 2025-12-10 | CBOM、citations、TLP、专利、外部组件 |
| SPDX | 3.0.1 | 2024-12-17 | JSON-LD `@graph`、Profile、Security Profile |
| Trivy | 0.78.0 | 2026-12-14 | 0.71.0 起支持 CycloneDX 1.7，0.77.0 多 digest 与密码资产检查 |
| Syft / Grype | 1.58.0 / 0.124.0 | 2026-12-16 / 2026-12-17 | Grype 0.124.0 架构感知与搜索规则 |
| Cosign | 3.1.7 | 2026-12-17 | P-384、`--rekor-threshold` 与 `--timestamp-threshold` |
| SLSA | v1.2 | 2025-11-24 | 新增 Source Track（L1–L4） |
| actions/attest | v4 | — | 三种模式（provenance、SBOM、custom） |
| Kyverno | 1.20.0 | 2026-11-11 | 移除 legacy `ClusterPolicy`，只剩 CEL 策略 |
| Policy Controller | 0.15.1 | 2026-03-26 | 依赖 cosign v3，静态密钥 Bundle 限制仍在 |

Trivy 最新稳定版是 0.78.0，截至 2026-12-26 还没有 0.78.1 或 0.79.0。下文讨论的 `spdx3-json` 输出和 SPDX 3.0 的漏洞记录已合入 main，会在下个版本发布。

### 1.4 串成一条线的流水线

```mermaid
flowchart TB
  A["GitHub Actions Workflow<br/>reusable workflow"] --> B["构建镜像<br/>生成 digest"]
  B --> C["生成 SBOM<br/>Syft 或 Trivy"]
  C --> D["漏洞扫描 + VEX<br/>同一生态配对"]
  D --> E["provenance attest<br/>actions/attest@v4"]
  E --> F["Cosign 签名与 attest<br/>protobuf bundle"]
  F --> G["OCI 仓库<br/>digest 固定 · Referrers"]
  G --> H["Kyverno IVPol<br/>身份与 attestation 验证"]
  H --> I["Pod 运行<br/>digest 镜像"]
```

流向是从左上到右下，但故障集中在两处。一处是第 3–4 步之间——SBOM 生成器与扫描器不属于同一生态，OS 漏洞就会消失；另一处是第 7–8 步之间——仓库看不到签名，或者策略不认识静态密钥 Bundle，签名明明没问题，准入却过度拦截或者被绕过。

### 1.5 信任的起点是 digest

Tag 是给人看的别名，digest（`sha256:...`）才是内容的身份。每一步——attestation 的 subject、签名对象、Kyverno 的匹配键、部署清单——都按 **digest** 对齐。Kyverno `ImageValidatingPolicy` 的 `validationConfigurations.mutateDigest: true`（默认）会把引用 Tag 的 Pod 改写成 digest，但不要只靠它：Helm values 与 Kustomize 的镜像 digest 也要固定到构建产物的 digest。像 [Kubernetes Probe 与资源配置](/zh/posts/k8s-probes-and-resources-design/) 那样把部署清单当代码管理，在这里很值。

## 2. SBOM 标准与跨扫描器盲区

### 2.1 CycloneDX 1.7 与 SPDX 3.0.1

两者都描述镜像里的组件清单，但设计理念不同。CycloneDX 围绕安全（BOM）快速演进；SPDX 从许可证与合规出发，在 3.x 扩展为 Profile 结构。

| 维度 | CycloneDX 1.7 | SPDX 3.0.1 |
|---|---|---|
| 标准化 | OWASP → Ecma TC54，**ECMA-424 第 2 版**（2025-12-10） | Linux Foundation，提交 ISO/OMG |
| 序列化 | JSON、XML、Protobuf | JSON-LD（`@context` + 扁平 `@graph`）、JSON、Turtle 等 |
| 结构 | `metadata`、`components`、`dependencies`、`vulnerabilities`、`compositions` | 节点与关系图（包、文件、关系、注解都是 `@graph` 中的元素） |
| 安全表达 | `vulnerabilities`（含 VEX）、CBOM、ML BOM | **Security Profile**：`security_Vulnerability`、CVSS v2/v3/v4、EPSS、KEV、SSVC、VEX assessment 关系 |
| 最新新增 | citations、TLP、专利、外部组件、许可证细节 | Profile：Core、Software、Security、Licensing、Build、AI、Dataset、Lite、Extension |
| 工具生态 | Syft、Trivy、Grype、Dependency-Track、Cosign attest（`cyclonedx`） | Trivy（`spdx`/`spdx-json`=2.3、`spdx3-json`=3.0 实验）、大型企业与监管报告 |

实务判断很简单：**消费方指定了格式就按要求输出，否则默认用 CycloneDX 1.7**，它把生成器、扫描器和 attest 连得最顺。Trivy 的 `--format spdx` 与 `spdx-json` 仍输出 SPDX 2.3；SPDX 3.0 只以 2026-12-21 合并的 PR `#11846` 新增的实验格式 `spdx3-json` 出现。SPDX 3.1 还在 `3.1-rc1` 标签阶段，基准是 3.0.1。

SPDX 3.0 的 Security Profile 把 CVSS、EPSS、KEV、SSVC、VEX 都表达为关系类。一个 CVE 是 `security_Vulnerability` 元素，`security_CvssV3VulnAssessmentRelationship` 携带分数、等级和向量，`security_VexNotAffectedVulnAssessmentRelationship` 用 `justificationType` 或 `impactStatement` 记录“不受影响”。消费方常踩两个序列化细节：数值字段是 JSON 字符串（例如 `"score": "9.8"`），属性名带 `security_` 前缀。

### 2.2 Trivy 0.77.0 与 0.78.0 的变化

Trivy 0.71.0（2026-06-01）加入 CycloneDX 1.7 读写，0.77.0（2026-12-01）与 0.78.0（2026-12-14）又加了：

- **多个包 digest**：一个包可以带多个哈希及其来源（`rpm-sigmd5`、`dpkg-available-sha256`、`file-content` 等）。JSON 报告新增 `Digests` 字段；旧 `Digest` 在 0.77.0 保留，但最早 2027-06-01 之后移除。CycloneDX 中以 `aquasecurity:trivy:SourcedDigest` 属性输出。解析 Trivy JSON 的消费者应迁到 `Digests`。
- **密码资产检查（实验）**：SHA-1 签名证书（`CRYPTO-0001`）、小于 2048 位的 RSA（`CRYPTO-0002`）、P-192 等弱曲线（`CRYPTO-0003`）、过期证书（`CRYPTO-0004`）、可被猜出的小 EC 私钥（`CRYPTO-0005`）。CycloneDX 输出只以 CBOM 体现，可用 `.trivyignore.yaml` 按规则 ID 抑制。
- **0.78.0**：识别 Amazon Linux 2027，描述 ML-KEM、SLH-DSA 密钥与签名算法，从根模块目录解析 Terraform 路径，修复 Python `uv` 多版本锁解析等。
- **SPDX 3.0（实验，下个版本）**：`#11846`（2026-12-21 合并）加入 `spdx3-json` 输出以及 `trivy sbom` 读取 SPDX 3.0.0/3.0.1；`#11892`（2026-12-25 合并）在 `--scanners vuln` 时把漏洞写入 Security Profile（`security_Vulnerability`、CVSS assessment、affected/underInvestigation VEX）；`#11887` 读取 SPDX 3.0 attestation，`#11989` 修复重扫时漏洞与组件的关联。这些都不在 0.78.0（2026-12-14）里，`--format spdx3-json` 要等 main 构建或下个版本。

### 2.3 最安静的坑——混用 SBOM 生成器与扫描器会丢掉 OS 漏洞

用 Syft 生成 SBOM 再 `trivy sbom` 扫描，或者用 Trivy 生成再 Grype 扫描，两者都会报告“成功读取 CycloneDX 1.7 JSON”，却**跳过大部分 OS 包漏洞**。2026-12-06 公布的一组实测在 `nginx:1.25.0`（Debian 11.7，linux/amd64）上量化了这个差距（trivy 0.77.0、syft 1.57.2、grype 0.122.1）。

| 扫描路径 | 总发现 | 唯一 CVE | `libssl1.1` 发现 | 备注 |
|---|---:|---:|---:|---|
| `trivy image nginx:1.25.0`（直接） | 1,028 | 610 | 61 | 基准 |
| `trivy sbom`（Trivy 生成的 SBOM） | 1,028 | 610 | 61 | 保留 `aquasecurity:trivy:SrcName=openssl` |
| `trivy sbom`（Syft 生成的 SBOM） | 255 | 255 | 0 | **漏掉 75.2%** |
| `grype sbom:`（Syft 生成的 SBOM） | 659 | 413 | 32 | 靠 `upstream=openssl` PURL qualifier |
| `grype sbom:`（Trivy 生成的 SBOM） | 140 | 140 | 0 | **漏掉 78.8%** |

原因是 Debian、Ubuntu 的公告按**源码包名**（`openssl`）匹配，而镜像里看到的是二进制包（`libssl1.1`）。把二者关联起来的元数据，各工具放在不同位置。

- Trivy 把 `aquasecurity:trivy:SrcName=openssl`、`SrcVersion` 写进 CycloneDX 组件的 `properties`，`trivy sbom` 只读这些属性当源码包名。
- Syft 写在 PURL qualifier `upstream=openssl` 与 `syft:metadata:source`。
- 所以 `trivy sbom` 无法把 Syft SBOM 的 `upstream=` 映射成源码包，`libssl1.1` 从 61 条掉到 0；Grype 在 Trivy SBOM 里找不到 `upstream=`，32 条掉到 0。

这个问题从 2024 年起就见于 Trivy 讨论 `#7850`，不只是 Alpine，Debian 系普遍受影响（测试的 22 个公开镜像中 14 个有明显损失）。规则只有一条：**只要 OS 包在范围内，SBOM 生成器和漏洞扫描器就要在同一生态里配对。** Syft 配 Grype，Trivy image 配 `trivy sbom`。

```mermaid
flowchart TB
  S["开始镜像扫描"] --> G{"SBOM 生成器"}
  G -->|"Syft"| T1{"漏洞扫描器"}
  G -->|"Trivy"| T2{"漏洞扫描器"}
  T1 -->|"Grype"| OK1["正常匹配<br/>upstream= PURL qualifier"]
  T1 -->|"trivy sbom"| BAD1["OS 源码包缺失<br/>nginx 例 漏 75.2%"]
  T2 -->|"trivy sbom"| OK2["正常匹配<br/>保留 SrcName 属性"]
  T2 -->|"Grype"| BAD2["OS 源码包缺失<br/>nginx 例 漏 78.8%"]
```

只看语言包（npm、Maven、Go）的 SBOM 时，三个扫描器结论大体一致。问题出在容器镜像这类混有 OS 包的对象上。所以容器扫描要在一个生态里走到底，语言依赖则用构建插件（Gradle CycloneDX 插件、`cyclonedx-npm` 等）单独生成，**合并**进去，或者至少记录哪一边覆盖了哪个范围。

### 2.4 用 SPDX 生成，OS 本身会消失

CycloneDX 的组合也要小心，SPDX 更麻烦。用 `trivy sbom` 扫描 Syft 生成的 SPDX-JSON，Trivy 会把 OS 家族判成 `none`，整段跳过 OS 包分析，报告 **0 个漏洞**（Trivy 讨论 `#11140`，2026-08）。同一个 tar 上，Syft CycloneDX 有 137 条，Syft SPDX 只认出一个包、0 条；`debian:bookworm-slim` 也是 89 个包变成 0 条。

原因是 Trivy 在 SPDX 里只靠 `SPDXRef-OperatingSystem-` 前缀找 OS。Trivy 自己写的 SPDX 有这个条目，而 Syft 不在 SPDX 里写操作系统，发行版信息只留在 PURL qualifier（`distro=debian-12`）里。CycloneDX 有 `"type": "operating-system"` 组件，Trivy 读得到；SPDX 没有对应位置。应急办法是 `trivy sbom --distro debian/12` 手动指定发行版，OS 包会回来，但源码包映射仍然丢失。所以**给 Trivy 扫描的 SBOM 要生成成 CycloneDX**。

### 2.5 按同一生态整理命令

```bash
# 组合 A —— Syft 生成，Grype 扫描（OS 与语言）
syft scan "registry:ghcr.io/acme/orders@${DIGEST}" -o cyclonedx-json=sbom.cdx.json
grype "sbom:sbom.cdx.json" --fail-on high --only-fixed -o sarif=grype.sarif

# 组合 B —— Trivy 生成、Trivy 扫描（与直接扫描一致）
trivy image --format cyclonedx --output sbom.cdx.json "ghcr.io/acme/orders@${DIGEST}"
trivy sbom --severity HIGH,CRITICAL --exit-code 1 sbom.cdx.json
```

Syft 的 `registry:`、`sbom:` 前缀和 Trivy 的 `--exit-code 1` 是为了做成 CI 门禁。Grype 触发 `--fail-on` 时以退出码 2 结束。SBOM 文件作为同一次 run 的产物保留，再用 `actions/attest`（第 4 章）或 `cosign attest`（第 3 章）绑定到镜像 digest。

### 2.6 误报用 VEX 分离，而不是抑制清单

扫描结果不会归零。基础镜像带来的 CVE 动辄数百条，其中不少是“代码路径够不到”“组件不存在”之类的误报。只用 `.trivyignore` 删掉 CVE 编号，**为什么**删就没了，下一个人又会把它放回来。VEX（Vulnerability Exploitability eXchange）把针对每个漏洞的判断写成文档。

一个最小的 OpenVEX 例子：

```json
{
  "@context": "https://openvex.dev/ns/v0.2.0",
  "author": "security@acme.example",
  "timestamp": "2026-12-26T09:00:00Z",
  "version": 1,
  "statements": [
    {
      "vulnerability": { "name": "CVE-2025-00000" },
      "products": [
        {
          "@id": "pkg:oci/orders@sha256:1111...?repository_url=ghcr.io/acme/orders",
          "subcomponents": [{ "@id": "pkg:deb/debian/libxml2" }]
        }
      ],
      "status": "not_affected",
      "justification": "vulnerable_code_not_in_execute_path",
      "impact_statement": "libxml2 的该函数在 XML 解析路径中不会被调用"
    }
  ]
}
```

- **status**：`not_affected`、`affected`、`fixed`、`under_investigation` 四种。
- **justification**：`component_not_present`、`vulnerable_code_not_present`、`vulnerable_code_not_in_execute_path`、`vulnerable_code_cannot_be_controlled_by_adversary`、`inline_mitigations_already_exist`。`not_affected` 必须带 justification 或 impact statement。
- **工具**：用 `vexctl create` 生成。Trivy 通过 `--vex vex/`（文件或目录）读取 OpenVEX、CSAF、CycloneDX VEX，把 `not_affected` 从报告和 `--exit-code` 统计中剔除，用 `--show-suppressed` 查看被压掉了什么。
- **OCI 附加（实验）**：`cosign attest --predicate vex.json --type openvex <IMAGE>` 把 VEX attestation 挂到镜像上，`trivy image --vex oci` 会自动找到。但 Trivy 官方文档警告 `--vex oci` **不验证 attestation 签名**，有仓库推送权限的人都能挂一份抑制 VEX。只在信任的仓库用，而且产品 purl 要与 Trivy 生成的 purl 完全一致。

VEX 不是 SBOM 的替代品，而是 SBOM 旁边的判断记录。把依据和工单号一起留下，定期复审。

## 3. Sigstore 与 Cosign v3——迁到 Bundle 格式的签名

### 3.1 Keyless 与基于密钥的签名

| 方式 | 签名材料 | 身份核验 | 优点 | 缺点 |
|---|---|---|---|---|
| Keyless | OIDC token → Fulcio 短期证书（约 10 分钟） | 证书 SAN 对 `--certificate-identity`、`--certificate-oidc-issuer` | 无需轮换或保管私钥，绑定到 Workflow 身份 | 依赖 Fulcio、Rekor，身份字符串必须精确固定 |
| KMS | AWS、GCP、Azure KMS、HashiCorp Vault Transit | 公钥（或 KMS URI） | 可离线验证，自己掌控 | 密钥轮换、权限、审计要另行管理 |
| 静态 PEM 密钥 | 文件或 Secret | 公钥 | 最简单 | 泄露即致命，无法区分身份与 Workflow |

在 GitHub Actions 做 keyless 签名时，证书 subject 是**实际执行签名步骤的 Workflow**（`job_workflow_ref`），不是调用它的 Workflow。身份由 reusable workflow 的路径决定，这一点在第 4.6 节设计 Kyverno 策略时会用到。

### 3.2 Cosign v3 的三个默认值

Cosign v3.0.0 把 v2.6 的新能力**默认打开**。本文写作时最新是 v3.1.7。

1. **protobuf Bundle 格式为默认**：签名、证书、透明日志条目、时间戳打包成一个标准 Sigstore Bundle（`application/vnd.dev.sigstore.bundle.v0.3+json`，v0.3），输出输入都是它。`--new-bundle-format` 已弃用，但仍可关闭。
2. **TUF 签名配置为默认**：签名时的服务 URL（Fulcio、Rekor、TSA）从 TUF 的 public-good signing config 获取；验证通过 `--trusted-root`（或自动 TUF）取信任根。
3. **OCI 1.1 Referrers 存储为默认**：容器签名与 attestation 存成 referring artifact，不再用 `.sig`、`.att` 标签。`cosign tree` 会在 subject digest 下把它们列为 referrer。

v3.1.7（2026-12-17）有三处变化。为配合 Sigstore 公共实例迁移到 ECDSA P-384，加入 **P-384 密钥支持**（sigstore-go 1.4.2，`#5323`、`#5324`、`#5327`），回移 Azure credential helper 修复，并通过 `#5230` 新增验证参数 **`--rekor-threshold` 与 `--timestamp-threshold`**，默认值均为 1。

- `--rekor-threshold=N`：至少 N 条已验证的透明日志条目；`0` 跳过日志验证。
- `--timestamp-threshold=N`：至少 N 个已验证的 RFC 3161 时间戳。不显式设置时，只有“仅含 Rekor v2 条目、没有 v1”的 Bundle 才要求时间戳。
- 旧 `--insecure-ignore-tlog=true` 对应 `--rekor-threshold=0`，`--use-signed-timestamps=true` 对应 `--timestamp-threshold=1`，但**语义变严了**。旧参数是“有时间戳就验证”，新阈值是“至少一条，必须有”。照提示直接替换，昨天还能过的非 Bundle（legacy）签名可能今天就以 `signed timestamp threshold not met: 0 < 1` 失败。非 Bundle 签名最多只能带一条日志条目和一个时间戳，`--rekor-threshold=2` 之类也会被拒绝。

安全修复同样频繁。v3.1.5（2026-11-24）、v3.1.6（2026-11-25）、v2.6.6（2026-12-03）修复了 11–12 月的公告（GHSA-2x42-5f92-cm4x、GHSA-vv3j-mww7-7h5p、GHSA-m887-h3mp-ww97、GHSA-8984-84r5-8mvx），所以要使用 **3.1.7 及以上**，并在 CI 日志里同时记下安装器版本与 `cosign version` 输出。v4 尚无正式发布（只有 v4 Go 模块的开发构建），v3.1.2 的发布说明预告 v4 将移除已弃用功能。

### 3.3 为 v4 做准备要清理的弃用参数

v4 准备 issue `#4696` 与删除 PR `#4959` 汇总了这份清单。v3.x 里它们带警告仍可用，但依赖它们的流水线到 v4 会断。

| 现在的 flag | 替代 |
|---|---|
| `--new-bundle-format` | 始终用 Bundle，不再关闭 |
| `--output-signature`、`--output`、`--output-certificate`、`--output-payload`、`--b64`、`--signature` | 都在 Bundle 内，要落盘用 `--bundle` |
| `--rekor-url` | Bundle 内的透明日志条目；签名用 `--signing-config` |
| `--attachment`、`--attachment-tag-prefix`、`--replace`、`--experimental-oci11` | OCI 1.1 Referrers（始终启用） |
| `--ca-roots`、`--ca-intermediates`、`--certificate`、`--certificate-chain`、`--timestamp-certificate-chain` | `--trusted-root` |
| `--sct`、`--record-creation-timestamp`、`--rfc3161-timestamp` | 包含在 Bundle 中 |
| `--signature-digest-algorithm`、`--sign-container-identity` | Bundle 与 Referrers 替代（前者进 Bundle，后者 Referrers 不携带） |
| `--private-infrastructure` | `--insecure-ignore-tlog` |
| `--fulcio-url`、`--oidc-issuer`、`--timestamp-server-url` | `--signing-config`（TUF 或文件） |

实务目标是除了 `cosign sign --yes <image>@<digest>` 和 `cosign verify <image>@<digest> --certificate-identity ... --certificate-oidc-issuer ...` 之外什么都不加。

### 3.4 legacy Bundle 验证绕过——GHSA-fx35-mq7g-6g98

2026-08-06 公布的 High（7.4，CWE-295 与 CWE-347）。给 `cosign verify-blob` 或 `cosign verify-blob-attestation` 传入**legacy JSON Bundle**（带 `cert` 字段的 `LocalSignedPayload`）时，如果 `cert` 无法解析为 X.509 证书，Cosign 会悄悄把它当成**原始公钥**加载并填入 `co.SigVerifier`。一旦设置了 `SigVerifier`，证书链校验和 `CheckCertificatePolicy` 就被跳过，`--certificate-identity`、`--certificate-oidc-issuer` 被无视，签名在密码学上有效就返回退出码 0 与 `Verified OK`。Bundle 内的公钥还会覆盖显式传入的 `--key`。

- **影响**：`cosign verify-blob`、`cosign verify-blob-attestation` 加 legacy Bundle；最高 v3.1.2、v2.6.4。
- **不受影响**：`cosign verify`、`cosign verify-attestation`（OCI 镜像），以及新的 protobuf Bundle。
- **修复**：v3.1.3、v2.6.5。
- **排查与迁移**：检查 Bundle 的 `mediaType`（`application/vnd.dev.sigstore.bundle+json` 是新格式），legacy 用 `cosign bundle create` 转换。在流水线里加一条负向测试——用错误身份验证必须失败——以后再有类似绕过，测试会先变红。

```bash
# 在仓库与脚本里找 blob 验证的用法
grep -rEn "verify-blob(-attestation)?" .github scripts Makefile 2>/dev/null

# 检查 Bundle 格式
jq -r '.mediaType // "no mediaType (legacy)"' artifact.bundle.json

# 把 legacy Bundle 转成新 Bundle（参数以当前版本 --help 为准）
cosign bundle create --bundle old.bundle.json --artifact release.tar.gz --out release.sigstore.json
```

### 3.5 实际的签名与验证命令

```bash
# 在 GitHub Actions 内 keyless 签名（Workflow 需 id-token: write、packages: write）
cosign sign --yes ghcr.io/acme/orders@sha256:1111...

# 验证——同时固定身份与签发方
cosign verify ghcr.io/acme/orders@sha256:1111... \
  --certificate-identity "https://github.com/acme/orders/.github/workflows/release.yml@refs/heads/main" \
  --certificate-oidc-issuer "https://token.actions.githubusercontent.com"

# 用 KMS 密钥签名与验证
cosign sign --key awskms:///alias/cosign-orders ghcr.io/acme/orders@sha256:1111...
cosign verify --key awskms:///alias/cosign-orders ghcr.io/acme/orders@sha256:1111...

# 附加并校验 SBOM 与 provenance attestation
cosign attest --yes --predicate sbom.cdx.json --type cyclonedx ghcr.io/acme/orders@sha256:1111...
cosign attest --yes --predicate provenance.json --type slsaprovenance1 ghcr.io/acme/orders@sha256:1111...
cosign verify-attestation --type cyclonedx \
  --certificate-identity "https://github.com/acme/orders/.github/workflows/release.yml@refs/heads/main" \
  --certificate-oidc-issuer "https://token.actions.githubusercontent.com" \
  ghcr.io/acme/orders@sha256:1111...

# 列出镜像上的签名、attestation、SBOM
cosign tree ghcr.io/acme/orders@sha256:1111...
```

GitHub Actions 里的最小签名步骤：

```yaml
permissions:
  contents: read
  id-token: write
  packages: write
steps:
  - uses: sigstore/cosign-installer@v4
  - run: cosign version
  - run: cosign sign --yes ghcr.io/acme/orders@{% raw %}${{ steps.build.outputs.digest }}{% endraw %}
```

`cosign-installer@v4` 在 2026-11 末内置 cosign 3.1.5，但每次发布都会变，所以把 `cosign version` 打进日志。验证端优先用**精确的 `--certificate-identity`** 而不是 `--certificate-identity-regexp`，并明确 `--insecure-ignore-tlog` 一类参数不是延迟对策，而是放弃信任的选择。

### 3.6 keyless 签名与验证流程

```mermaid
sequenceDiagram
  participant CI as GitHub Actions
  participant OIDC as GitHub OIDC
  participant F as Fulcio
  participant R as Rekor
  participant REG as OCI 仓库
  participant K as Kyverno
  CI->>OIDC: 以 Workflow 身份申请 id-token
  OIDC-->>CI: OIDC JWT
  CI->>F: 用 JWT 申请短期证书
  F-->>CI: 10 分钟证书
  CI->>REG: 推送镜像并确定 digest
  CI->>R: 记录签名条目
  R-->>CI: 含透明日志条目的 Bundle
  CI->>REG: 以 referrer 上传签名 Bundle
  K->>REG: 获取 referrer（Referrers API 或回退标签）
  K->>R: 核对日志条目与信任根
  K-->>K: 身份与签发方一致则放行
```

证书 10 分钟就过期，但验证时证书不必仍有效——Rekor 条目（或 RFC 3161 时间戳）提供了“签名时证书有效”的时间证据。所以 keyless 模式下用 `--rekor-threshold=0` 关掉日志，也就同时丢掉了验证过期证书的依据。要开启 `--timestamp-threshold`，先确认 Rekor v2 与 TSA 的配置。

## 4. SLSA v1.2 与 GitHub Artifact Attestations

### 4.1 SLSA v1.2——Build Track 与 Source Track

SLSA v1.2 于 2025-11-24 获批，与 v1.1 向后兼容。最大的新增是 **Source Track**；Build Environment Track 与 Dependency Track 仍在开发。

**Build Track**（L0–L3）：

| 级别 | 要求 | 重点 |
|---|---|---|
| L0 | 无 | 无 |
| L1 | 存在记录构建方式的 provenance | 防错误、留文档 |
| L2 | 托管构建平台生成并签名 provenance | 防构建后篡改 |
| L3 | 强化构建平台（运行间隔离，签名材料对用户构建步骤不可见） | 防构建中篡改 |

**Source Track**（L1–L4）：

| 级别 | 要求 | 重点 |
|---|---|---|
| L1 | 使用版本控制系统 | 精确消费源码修订 |
| L2 | 保留变更历史并生成 Source Provenance（连续、不可变的历史，每个修订有 attestation） | 通过强制控制与证据获得可靠历史 |
| L3 | 对特定 Named Reference 持续强制执行组织的技术控制 | 消费方知道被保证的控制 |
| L4 | 受保护分支的所有变更要求两人审查 | 抵御内部威胁与单方变更 |

实务里说“我们是 SLSA L2”必须说明**是哪条 Track 的第几级**。GitHub Artifact Attestations 面向 Build Track：默认配置是 Build L2，把构建移到 reusable workflow 可以争取 Build L3。Source Track 要靠 repository ruleset、分支保护、必须审查单独提升。

### 4.2 provenance 是来源证明，不是安全证明

GitHub 文档的原话是：“artifact attestation 不保证产物安全，它只是把产物与生成它的源码和构建指令连接起来。” provenance 确认的是“这份 digest 出自你指定的仓库、分支、Workflow 与 Runner”。依赖漏洞、构建脚本里的恶意代码、Workflow 权限过大，provenance 都抓不到。所以第 2 章的扫描与 VEX、第 5 章的准入策略仍然需要。

### 4.3 actions/attest@v4——三种模式与权限

| 模式 | 使用条件 | 产物 |
|---|---|---|
| Provenance | 未提供 `sbom-path` 或 predicate 输入 | 默认 **SLSA build provenance**（`https://slsa.dev/provenance/v1`） |
| SBOM | 提供 `sbom-path` | CycloneDX 或 SPDX SBOM attestation |
| Custom | 提供 `predicate-type`、`predicate` 或 `predicate-path` | 自定义 predicate |

所需权限为 `id-token: write`（用 OIDC token 申请 Sigstore 签名证书）、`attestations: write`（保存 attestation）、`artifact-metadata: write`（创建产物存储记录），再加 checkout 与推送用的 `contents: read`、`packages: write`。公开仓库用 Sigstore 公共实例，私有/内部仓库用 **GitHub 私有 Sigstore 实例**。按 GitHub 文档，Free、Pro、Team 套餐的 Artifact Attestations 仅支持公开仓库，私有仓库需要 GitHub Enterprise Cloud。

### 4.4 把构建、SBOM、签名放进一个 Workflow

```yaml
name: release
on:
  push:
    tags: ["v*"]

permissions:
  contents: read
  id-token: write
  attestations: write
  artifact-metadata: write
  packages: write

jobs:
  release:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: docker/setup-buildx-action@v4
      - id: build
        uses: docker/build-push-action@v7
        with:
          push: true
          tags: ghcr.io/acme/orders:release
      - name: Install scanners
        run: |
          curl -sSfL https://raw.githubusercontent.com/anchore/syft/main/install.sh | sh -s -- -b /usr/local/bin v1.58.0
          curl -sSfL https://raw.githubusercontent.com/anchore/grype/main/install.sh | sh -s -- -b /usr/local/bin v0.124.0
      - name: SBOM and scan
        run: |
          DIGEST="{% raw %}${{ steps.build.outputs.digest }}{% endraw %}"
          syft scan "registry:ghcr.io/acme/orders@${DIGEST}" -o cyclonedx-json=sbom.cdx.json
          grype "sbom:sbom.cdx.json" --fail-on high --only-fixed
      - name: Attest provenance
        uses: actions/attest@v4
        with:
          subject-name: ghcr.io/acme/orders
          subject-digest: "{% raw %}${{ steps.build.outputs.digest }}{% endraw %}"
          push-to-registry: true
      - name: Attest SBOM
        uses: actions/attest@v4
        with:
          subject-name: ghcr.io/acme/orders
          subject-digest: "{% raw %}${{ steps.build.outputs.digest }}{% endraw %}"
          predicate-type: https://cyclonedx.org/bom
          predicate-path: sbom.cdx.json
          push-to-registry: true
      - uses: sigstore/cosign-installer@v4
      - run: cosign sign --yes "ghcr.io/acme/orders@{% raw %}${{ steps.build.outputs.digest }}{% endraw %}"
```

构建、attest、签名都在一个 job 里完成，所以是 **Build L2**。`push-to-registry: true` 会把 attestation 同时存进 OCI 仓库，Kyverno 可以直接从仓库读；否则只存在 GitHub attestations API。SBOM 来自 `syft scan`，漏洞扫描就必须用同生态的 Grype（2.3 节）。

### 4.5 Build L3——用 reusable workflow 划出签名边界

Build L3 要求构建运行之间互不影响、provenance 的签名材料不暴露给用户构建步骤。在 GitHub 上就是把构建逻辑移进 **reusable workflow**（`workflow_call`），调用方与 reusable workflow 给同样的权限，由 reusable workflow 里的 `attest` 步骤签名。证书 subject 就固定在 reusable workflow 路径上。

```yaml
# .github/workflows/reusable-build.yml — 组织共用构建
on:
  workflow_call:
    inputs:
      image:
        required: true
        type: string

permissions:
  contents: read
  id-token: write
  attestations: write
  artifact-metadata: write
  packages: write

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: docker/setup-buildx-action@v4
      - id: build
        uses: docker/build-push-action@v7
        with:
          push: true
          tags: "{% raw %}${{ inputs.image }}{% endraw %}:release"
      - uses: actions/attest@v4
        with:
          subject-name: "{% raw %}${{ inputs.image }}{% endraw %}"
          subject-digest: "{% raw %}${{ steps.build.outputs.digest }}{% endraw %}"
          push-to-registry: true
```

```yaml
# 调用方 Workflow
jobs:
  release:
    uses: acme/platform/.github/workflows/reusable-build.yml@main
    with:
      image: ghcr.io/acme/orders
    permissions:
      contents: read
      id-token: write
      attestations: write
      artifact-metadata: write
      packages: write
```

验证用 `gh attestation verify`。`--repo` 或 `--owner` 告诉它从哪里取 attestation、签名 Workflow 属于哪里；`--signer-workflow` 精确固定签名 Workflow 文件。

```bash
# 验证容器镜像的 provenance
gh attestation verify "oci://ghcr.io/acme/orders@${DIGEST}" \
  --repo acme/orders \
  --signer-workflow acme/platform/.github/workflows/reusable-build.yml \
  --predicate-type https://slsa.dev/provenance/v1

# 验证二进制产物
gh attestation verify ./dist/orders.jar --owner acme \
  --signer-workflow acme/platform/.github/workflows/reusable-build.yml
```

如果 reusable workflow 在别的仓库，再加 `--signer-repo`。证书 subject 指向**执行签名步骤的 Workflow**，所以要固定 reusable workflow 的路径，而不是调用方仓库名。

### 4.6 把身份收敛成一个

Kyverno 的 Sigstore Bundle 验证路径**每个 attestor 只接受一个身份**（放第二个会报 `unsupported: multiple identities are not supported at this time`）。所以组织共用一个 reusable workflow 很有吸引力：所有仓库的 attestation 共享一个身份，一条策略就能放行。但这个身份被所有能调用该 Workflow 的人共享，策略除了看“哪个 Workflow 签的”，还得检查 **provenance 里的调用仓库、所有者、Runner 环境**。公开仓库的 reusable workflow 任何人都能调用，这一点尤其重要。

## 5. Kubernetes 准入验证——Kyverno 1.20 与 Policy Controller

### 5.1 Kyverno 的代际更替：1.17 → 1.20

| Kyverno | 日期 | 镜像验证的变化 |
|---|---|---|
| 1.17 | — | Cosign v3 支持从 `ImageValidatingPolicy`（CEL）开始，`ClusterPolicy` 不适用（`#15327`） |
| 1.18 | — | `ImageValidatingPolicy`、`NamespacedImageValidatingPolicy` 稳定 |
| 1.19 | — | `ClusterPolicy`、`Policy`、legacy `PolicyException` 弃用，CEL 策略功能对齐 |
| 1.20.0 | 2026-11-11 | 移除 legacy 引擎，`ClusterPolicy`、`verifyImages` 不再执行 |
| 1.20.1-rc.2 / 1.19.3-rc.2 | 2026-12-23 | 只有 RC；截至 2026-12-26 稳定版是 1.20.0 |

1.20.0 给 `ImageValidatingPolicy` 加了不少：支持私有 Sigstore 部署（自建 Fulcio、Rekor）与 **GitHub artifact attestations** 验证、Fulcio 证书 `additionalExtensions` 匹配、同时处理 cosign v2 与 v3 注解并评估最新 attestation、拒绝未验证 referrer（fail closed）、缓存绑定到已验证内容与 attestor、命名空间策略的仓库凭据隔离。如果从 1.19 没迁移，升级前必须先改成 CEL 策略；Helm chart 默认启用升级闸门，legacy 策略还在就会阻止升级。

### 5.2 用 ImageValidatingPolicy 同时要求签名与 SBOM attestation

```yaml
apiVersion: policies.kyverno.io/v1
kind: ImageValidatingPolicy
metadata:
  name: verify-orders
spec:
  validationActions: [Deny]
  failurePolicy: Fail
  matchConstraints:
    resourceRules:
      - apiGroups: [""]
        apiVersions: [v1]
        operations: [CREATE, UPDATE]
        resources: [pods]
  matchImageReferences:
    - glob: "ghcr.io/acme/orders*"
  attestors:
    - name: release
      cosign:
        keyless:
          identities:
            - subject: "https://github.com/acme/platform/.github/workflows/reusable-build.yml@refs/heads/main"
              issuer: "https://token.actions.githubusercontent.com"
          ctlog:
            url: "https://rekor.sigstore.dev"
  attestations:
    - name: sbom
      intoto:
        type: "https://cyclonedx.org/bom"
  validations:
    - expression: >-
        images.containers.map(image,
          verifyImageSignatures(image, [attestors.release])).all(e, e > 0)
      message: "需要来自受信任发布 Workflow 的签名。"
    - expression: >-
        images.containers.map(image,
          verifyAttestationSignatures(image, attestations.sbom, [attestors.release])).all(e, e > 0)
      message: "需要 CycloneDX SBOM attestation。"
  validationConfigurations:
    mutateDigest: true
    verifyDigest: true
    required: true
```

三点：第一，`matchImageReferences` 只匹配自家镜像 glob，其他镜像放行；把同一策略挂到集群所有镜像会拦住节点和系统 Pod，范围要收窄。第二，`identity` 要写第 4.5 节 reusable workflow 的路径。第三，`mutateDigest: true` 把 Tag 引用改写成 digest，让准入和运行看到同一个 digest；`verifyDigest: true` 检查镜像名是 digest 而非 tag；`required: true` 让仓库响应不确定时等待或失败而不是放行。

### 5.3 策略先用 Audit 打开

新策略一上来就 `Deny`，会阻断现有 Pod 的替换和重新调度。先用 `validationActions: [Audit]`，从 PolicyReport 收集哪些镜像因何被拒，再升到 `Deny`。`failurePolicy: Fail` 表示 webhook 无响应时拦截（fail closed）而不是放行，所以先检查 Kyverno 可用性（至少 3 副本加 PDB）与 webhook 超时。[Kubernetes Probe 与资源配置](/zh/posts/k8s-probes-and-resources-design/) 里的 readiness probe 在这里同样是 Kyverno Pod 能否接收 webhook 流量的信号。如果服务之间直接通信、没有 TLS 终结点，信任根的部署要单独规划，见 [TLS 1.3、mTLS 与 cert-manager](/zh/posts/tls-mtls-cert-manager-production-design/)。

### 5.4 Sigstore Policy Controller 0.15.1 的静态密钥限制

Policy Controller 在 0.15.0（2026-03-26）从 cosign v2 升到 v3，0.15.1 是最新版本。常踩的坑是 issue `#1958`（2026-04-02 提交，截至 2026-12-04 仍 open）：`ClusterImagePolicy` 的 authority 使用静态公钥（包括 Vault Transit、KMS）或 PEM 密钥，并设置 `signatureFormat: bundle` 时，Cosign v3 签名的镜像会被**拒绝**：

```
creating CheckOpts: when using the new bundle format, the authority must be keyless
```

`pkg/webhook/validator.go` 因为“新 Bundle 格式只支持 keyless authority”而拦下。`signatureFormat` 留空则默认 `legacy`，找不到 Cosign v3 默认的 Bundle 签名，返回 `no signatures found`。也就是说 Policy Controller 0.15.1 里**静态密钥 authority 加 Cosign v3 默认 Bundle** 根本不匹配。PR `#1968` 为新 Bundle 格式补上 keyless 与 RFC 3161 时间戳 authority，但不会放开静态密钥 authority。

| 场景 | Policy Controller 0.15.1 | Kyverno 1.20 IVPol |
|---|---|---|
| keyless（Cosign v3 默认 Bundle 格式） | 可以 | 可以 |
| 静态密钥或 KMS 加 Bundle 格式 | **不可以**（`must be keyless`） | 1.20 起可以 |
| 静态密钥加 legacy 格式（`--new-bundle-format=false`） | 可以 | 可以 |
| 私有 Sigstore 信任根 | 另行配置 | `keyless.trustedRoot`（CEL） |

三条路：把集群准入验证迁到 Kyverno、改用 keyless 签名、或者暂时用 legacy 格式签名。第三条只是权宜，v4 会移除 legacy。

### 5.5 不支持 Referrers API 的仓库陷阱

Cosign v3 把签名存成 OCI 1.1 **Referrers**。仓库实现了 `/v2/<repo>/referrers/<digest>` 就很简单；没实现，客户端会建一个**回退标签** `sha256-<digest>` 的索引列出 referrer。麻烦在于索引成员 descriptor 的 `artifactType` 有时是 `application/vnd.oci.empty.v1+json`，真正的 artifact type 只在被引用的 manifest 上。

Kyverno issue `#16664`（2026-07-19）就是这一例。仓库对 Referrers API 返回 404 时，`go-containerregistry` 读回退标签，而 Kyverno 1.18.2 的 `fetchBundles` 只看 descriptor 的 `artifactType` 是否以 `application/vnd.dev.sigstore.bundle` 开头，把它们全丢掉了。结果是 `no signatures found`，而同一个镜像用 `cosign verify` 直接验证却成功。后续评论说 cosign v3.1.4 会在回退索引条目里写入 `application/vnd.dev.sigstore.bundle.v0.3+json`，问题不再复现；PR `#16754` 让 `oci.empty` 条目再多读一次 manifest。但 Kyverno 1.19.0 的 `ImageValidatingPolicy` 验证 `dhi.io`（Referrers API 404）仍然失败，见 `#17343`。

| 仓库 | Referrers API | 检查点 |
|---|---|---|
| ACR | 已实现（见 issue `#17363` 正文） | 无需额外处理 |
| GHCR | `#16664` 时点为 404 | 检查回退标签与 Kyverno 版本 |
| `dhi.io` | 按 `#17343` 为 404 | 有 Kyverno IVPol 失败报告 |
| 普通 `registry:2` | 无（回退标签） | cosign 3.1.4+、Kyverno 1.19.2 有通过报告 |

部署前自己先查最快：

```bash
curl -sI -H "Accept: application/vnd.oci.image.index.v1+json" \
  "https://ghcr.io/v2/acme/orders/referrers/sha256:1111..."
# 200 → 有 Referrers API
# 404 → 检查回退标签
curl -s -H "Accept: application/vnd.oci.image.index.v1+json" \
  "https://ghcr.io/v2/acme/orders/manifests/sha256-1111..." | jq '.manifests[].artifactType'
```

如果 `artifactType` 是 `application/vnd.oci.empty.v1+json`，Kyverno 策略可能找不到签名。升级仓库、用 cosign 3.1.4 及以上重新签名、或者应用 Kyverno 补丁版本，任选其一解决。

### 5.6 准入判定流程

```mermaid
flowchart TB
  P["Pod 创建请求"] --> M{"匹配 matchImageReferences"}
  M -->|"否"| A["通过"]
  M -->|"是"| R["从仓库获取签名 Bundle"]
  R --> F{"Referrers API 响应"}
  F -->|"404"| T["读取回退标签 sha256-digest"]
  F -->|"200"| V["解析 Bundle 并验签"]
  T --> V
  V --> S{"身份与签发方一致"}
  S -->|"否"| D["拒绝（Deny）"]
  S -->|"是"| AT{"attestation 条件通过"}
  AT -->|"否"| D
  AT -->|"是"| OK["放行并固定 digest"]
```

故障大致集中在三处——仓库里找不到 Bundle（5.5 节）、Bundle 在但身份不符（4.6 节）、attestation 的 predicate type 不对。把拒绝信息按这三类区分，运维排障会快很多。

## 6. 端到端流水线与运维

### 6.1 仓库结构

```text
.github/workflows/
  release.yml          # 标签推送时调用
  reusable-build.yml   # 构建、扫描、attest、签名（Build L3 边界）
deploy/
  kyverno/
    verify-orders.yaml # ImageValidatingPolicy（Audit → Deny）
policy/
  vex/
    orders.openvex.json
```

构建逻辑集中在一个 reusable workflow，各仓库的 Workflow 只负责调用。策略和 VEX 放在平台仓库而不是应用仓库，新服务上线时只需要放宽 glob，不用复制策略。

### 6.2 分四阶段上线

1. **观测**：在 CI 里加入 SBOM 生成（Syft 或 Trivy）与同生态扫描并保存结果。先不设门禁，或只对 `HIGH` 以上告警。这一阶段要和直接扫描对照，排除“换了工具 CVE 少了 75%”的错觉。
2. **来源与签名**：打开 `actions/attest@v4`（provenance 与 SBOM）和 `cosign sign`。把构建移到 reusable workflow 争取 Build L3，把 `gh attestation verify`、`cosign verify` 加进 CI 与发布清单。有脚本用 `cosign verify-blob` 的，先检查 Bundle 格式和 3.1.7 及以上（3.4 节）。
3. **审计模式的准入策略**：以 `Audit` 打开 Kyverno 1.20 `ImageValidatingPolicy`，从 PolicyReport 归类拒绝原因。Referrers API 有无、身份字符串、predicate type 在这一步理清。用 Policy Controller 的，确认静态密钥加 Bundle 是否被拒（5.4 节）。
4. **拦截与防回归**：升到 `Deny` 加 `failurePolicy: Fail`，用测试固定策略、Workflow、扫描器版本（错误身份必须失败、旧 digest 必须拒绝、没有 VEX 的 CVE 必须拦截）。扫描器、cosign、Kyverno 的升级只在测试通过后合并。

### 6.3 症状对照表

| 症状 | 原因 | 应对 |
|---|---|---|
| Kyverno `no signatures found` | 无 Referrers API 且回退标签 descriptor 为 `oci.empty` | 用 cosign 3.1.4+ 重新签名、应用 Kyverno 补丁（确认 1.20 已含）、升级仓库 |
| Policy Controller `authority must be keyless` | 静态密钥或 KMS authority 加 `signatureFormat: bundle` | 迁到 Kyverno IVPol、改用 keyless，或用 legacy 格式签名 |
| SBOM 扫描比直接扫描少很多 | 生成器与扫描器混生态（Trivy 对 Syft） | Syft 配 Grype，或 Trivy 配 `trivy sbom` |
| `trivy sbom` 对 SPDX 返回 0 条 | Syft SPDX 没有 OS 条目 | 输出 CycloneDX，或手动传 `--distro` |
| 设了 `--timestamp-threshold=1` 后非 Bundle 签名失败 | 参数语义从“有则验证”变成“必须有” | 迁到 Bundle 格式，或保留 `--use-signed-timestamps` |
| `cosign verify-blob` 用错误身份也能通过 | 3.1.2 及以下的 legacy Bundle 绕过（GHSA-fx35-mq7g-6g98） | 升到 3.1.7+、迁移 Bundle、加负向测试 |
| attestation 验证总是空 | predicate type 不一致（SBOM 为 `https://cyclonedx.org/bom`，GitHub attest 默认为 provenance） | 用 `cosign tree`、`gh attestation verify --predicate-type` 核对实际类型 |
| `failurePolicy: Fail` 时 Pod 卡住 | Kyverno webhook 超时或可用性不足 | 检查 Kyverno 副本、PDB、超时，缩小策略范围 |

### 6.4 12 项检查清单

1. 把 SBOM 生成器与漏洞扫描器配在**同一生态**（Trivy 配 `trivy sbom`，Syft 配 Grype），并与直接扫描对照过。
2. 如果用 Trivy，输出 CycloneDX 1.7 并改用 `Digests` 字段（旧 `Digest` 已定移除）。
3. 用 VEX 分离误报，每条 `not_affected` 都留下 justification 或 impact statement；`--vex oci` 只在信任的仓库用。
4. Cosign 为 **3.1.7 及以上**，CI 日志留下实际版本；`verify-blob` 路径没有 legacy Bundle 残留。
5. 签名与验证都针对 digest，精确固定 `--certificate-identity` 与 `--certificate-oidc-issuer`。
6. 对 Bundle 格式默认值与弃用参数（`--output-signature`、`--rekor-url`、`--attachment` 等）有移除计划。
7. 调整 `--rekor-threshold`、`--timestamp-threshold` 时测过不会弄坏非 Bundle 签名。
8. `actions/attest@v4` 只给需要的权限（`id-token`、`attestations`、`artifact-metadata`），私有仓库确认有 Enterprise Cloud。
9. 把构建移进 reusable workflow 争取 Build L3，用 `gh attestation verify --signer-workflow` 验证；Source Track 用分支保护、必须审查单独提升。
10. 把 provenance 仅当作来源证明，漏洞扫描、VEX、服务隔离另外维持。
11. Kyverno 已迁到 1.20 `ImageValidatingPolicy`（legacy `ClusterPolicy` 在 1.20 不再执行），并按 `Audit` → `Deny` 顺序上线。
12. 确认过目标仓库的 Referrers API 响应，拒绝信息能区分回退标签 descriptor、静态密钥 authority、身份不符三类症状。

### 6.5 结语

软件供应链安全是把五个部件串到**同一个 digest** 上的工作。SBOM 说里面有什么，VEX 说其中哪些真的要紧，provenance 说在哪构建，签名说谁批准，准入策略拦下违背承诺的镜像。每个部件过去一年都换过默认格式或默认值——protobuf Bundle、SPDX 3.0、SLSA Source Track、Kyverno CEL——照搬旧例子只会悄悄变弱。所以顺序始终不变：**对齐生态 → 固定 digest → 来源与签名 → 审计模式 → 拦截 → 回归测试**。把它和 [GitHub Actions CI/CD 安全优化](/zh/posts/github-actions-cicd-security-optimization/) 里的 Token 权限与 pwn request 防御、[GitOps 与 Argo CD](/zh/posts/gitops-argocd-production-design/) 的部署同步、[Cilium 网络策略](/zh/posts/kubernetes-networkpolicy-cilium-ebpf-design/) 的运行时隔离、[Kubernetes Gateway API](/zh/posts/kubernetes-gateway-api-design/) 的外部入口控制摆在一起，从构建到运行就成了一整条线。
