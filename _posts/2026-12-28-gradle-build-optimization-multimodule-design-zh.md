---
layout: post
title: "Gradle 9.9 构建优化与多模块实战设计：Configuration Cache、Isolated Projects、build-logic 与 CI 调优"
summary: "以 Gradle 9.9.4 为基准，梳理 Configuration Cache 与 Build Cache 的区别、Isolated Projects 的约束与迁移、Version Catalog 与 build-logic 多模块设计、CI JVM 调优以及依赖锁定与验证。"
image: /img/og/gradle-build-optimization-multimodule-design-zh.png
image_alt: "Gradle 9.9 构建优化与多模块实战设计：Configuration Cache、Isolated Projects、build-logic 与 CI 调优"
category: 开发
lang: zh
ref: gradle-build-optimization-multimodule-design
permalink: /zh/posts/gradle-build-optimization-multimodule-design/
---

<dl class="facts">
  <div><dt>Gradle</dt><dd>9.9.4</dd></div>
  <div><dt>Isolated Projects</dt><dd class="long">孵化阶段 · 9.7+</dd></div>
  <div><dt>Configuration Cache</dt><dd class="long">Gradle 10 默认</dd></div>
  <div><dt>Foojay resolver</dt><dd class="long">1.0.0</dd></div>
</dl>

一次 `./gradlew build` 要经过三个阶段：初始化（执行 init 和 settings 脚本）、配置（评估所有项目的构建脚本并计算任务图）、执行（运行任务）。当模块超过三十个，每个构建脚本里插件和 `subprojects {}` 块开始纠缠时，体感构建时间的大头就来自**配置阶段**和**缓存反复失效的任务**。一行代码没改 CI 却要跑八分钟，原因通常也是这两者。

2026 年下半年的 Gradle 9.7～9.9.4 版本正是冲着这个问题来的。**Isolated Projects** 在 9.7.0（2026-08-06）告别 experimental 进入 incubating，**Configuration Cache** 已被预告“将在 Gradle 10 默认开启”，9.9.0（2026-11-06）引入了 **Kotlin DSL 脚本增量编译**，在 `buildSrc` 或 included build 签名变化后脚本重新编译最多快 65%。与此同时，10 月 7 日到 12 月 10 日之间公布了 13 个安全公告（Critical 2、High 10、Medium 1），升级到最新补丁本身就是构建安全的一部分工作。

基准版本是 **Gradle 9.9.4**（2026-12-10，SHA-256 `b2e9488498a2495d12f499d55c9a16fc48b1961ef051d384e13276e333de9f9b`）。8.x 线上 **8.14.9**（2026-12-10）是 Gradle 10 之前只接收维护修复的最后一个次版本。第 1 章梳理 9.7～9.9.4 的变更与安全补丁，第 2 章讲 Configuration Cache 与 Build Cache，第 3 章讲 Isolated Projects 与迁移，第 4 章讲 Version Catalog、`build-logic` 与 included build 的多模块设计，第 5 章讲 JVM、守护进程与 GitHub Actions 调优，第 6 章讲依赖锁定、验证与 12 项检查清单。相关文章：[Spring Boot Docker 镜像优化](/zh/posts/spring-boot-docker-image-optimization/)、[Spring Boot 测试实战策略](/zh/posts/spring-boot-testing-strategy/)、[GitHub Actions CI/CD 安全与优化](/zh/posts/github-actions-cicd-security-optimization/)、[JVM 内存与 GC 实战调优](/zh/posts/jvm-gc-memory-tuning-design/)、[供应链安全（SBOM、Cosign、SLSA）](/zh/posts/supply-chain-security-sbom-cosign-slsa-design/)、[Spring Boot 4 OpenAPI Gradle 插件](/zh/posts/spring-boot-4-openapi-gradle/)、[Spring Modulith 模块化单体设计](/zh/posts/spring-modulith-modular-monolith-design/)。

## 1. Gradle 9.7～9.9.4：2026 年下半年版本与安全补丁

### 1.1 版本时间线与基准版本

为什么构建优化的文章要先看版本时间线？因为 Configuration Cache 和 Isolated Projects 的默认值与属性名在最近三四个次版本里一直在变，旧博客和 Stack Overflow 上的示例在 9.9.4 上往往原样跑不通。

| 版本 | 日期 | 主要变更 |
|---|---|---|
| 9.7.0 | 2026-08-06 | Isolated Projects 从 experimental 升为 **incubating**。`org.gradle.isolated-projects` 与 `--isolated-projects` 成为正式名称，`org.gradle.unsafe.isolated-projects.*` 标记为废弃（仍作为别名可用）。默认遇到第一个违规立即失败，新增 diagnostics 与 dangerously-ignore-problems 模式。Isolated Projects 下支持 `-x`/`--exclude-tasks` |
| 9.8.0 | 2026-09-24 | 守护进程与工具链支持 **Java 27**。复用 Maven 的 mirror 设置（`org.gradle.mirror.maven.settings=true`）。Maven Publish 插件参与 up-to-date 检查（不再无谓重新生成 `GenerateMavenPom`）。`Copy`/`Sync` 新增惰性 `destinationDirectory` |
| 9.9.0 | 2026-11-06 | 基于 Kotlin Build Tools API 的 **Kotlin DSL 脚本增量编译**，`buildSrc` 或 included build 变更后重新编译最多缩短 65%。非方法形式的 JUnit Platform 测试（ArchUnit `@ArchTest`、Spek）也适用 `--tests` 过滤。`wrapper` 任务保留自定义属性。Problems API 增加 11 个根分组（如 `Compilation > Java`）。Eclipse Buildship 支持 Isolated Projects。User Manual 提供 Markdown 版并新增构建安全章节 |
| 9.9.1 | 2026-11-10 | 3 个安全修复：Version catalog 代码注入（Critical 9.3，8.14.7 同步修复）、守护进程注册表信任（High 8.6）、过期注册表项/端口抢占（High 7.0） |
| 9.9.2 | 2026-11-19 | 4 个安全修复：SFTP 仓库未校验主机密钥（High 8.9）、传递性 snapshot 依赖跳过验证（High 8.8）、TestKit 临时目录可预测（High 7.0）、守护进程注册表创建竞争（High 7.0） |
| 9.9.3 | 2026-11-27 | 修复 `GRADLE_USER_HOME` 位于 ImDisk 内存盘时 9.9.2 无法启动的问题 |
| 9.9.4 | 2026-12-10 | 2 个安全修复：**Kotlin DSL 插件 accessor 代码注入（Critical 9.3）**、仓库内容过滤器 `includeModule` 按正则匹配（High 8.9，自 8.1 起的旧行为）。升级 Commons Codec 1.23.0、Apache MINA SSHD 2.20.1、dd-plist 1.31 |
| 8.14.9 | 2026-12-10 | Gradle 8 的最后一个次版本（仅维护）。与 9.9.4 一起修复上述全部 13 个公告 |

兼容范围需要说清楚。Gradle 9.9.4 **在 Java 17～27 上运行**（尚不支持 JVM 28+），内嵌 Kotlin 2.4.21（9.9.0 起），测试覆盖 Kotlin 2.0.0～2.5.0-Beta1；Android Gradle Plugin 支持范围为 9.0～9.5.0-alpha10。Java 25、26、27 分别在 9.1.0、9.4.0、9.8.0 起支持用于守护进程和工具链，因此要用较新 JDK 构建，9.9.4 是最安全的选择。

### 1.2 9.9.1、9.9.2、9.9.4 安全补丁

Gradle 团队在 2026-12-11 的博客中总结了 10 月 7 日至 12 月 10 日公布的 13 个公告。9.9.4 与 8.14.9 累积修复了全部 13 个。与写构建脚本的人直接相关的几项如下。

| 公告 | 严重级别（CVSS v4） | 受影响条件 | 修复版本 |
|---|---|---|---|
| Kotlin DSL 插件 accessor 代码注入 | Critical 9.3 | `buildSrc` 或应用了 `kotlin-dsl` 的 included build 中的 **precompiled script plugin**。编译类路径上任意 jar 都可通过 `META-INF/gradle-plugins/*.properties` 中的 `implementation-class` 执行代码 | 8.14.9、9.9.4 |
| Version catalog accessor 代码注入 | Critical 9.3 | 导入已发布 version catalog 的构建。版本、坐标或插件 ID 中的 `*/` 或 `\u` 逃出生成的 Java 源码 | 8.14.7、9.9.1 |
| `includeModule` 正则匹配 | High 8.9 | 用 `includeModule` 过滤低信任仓库的构建。自 8.1 起参数被当作正则表达式，`com.acme.foo` 中的点会匹配任意字符 | 8.14.9、9.9.4 |
| SFTP 仓库未校验主机密钥 | High 8.9 | 声明了 `sftp://` 仓库的构建 | 8.14.8、9.9.2 |
| 传递性 snapshot 依赖跳过验证 | High 8.8 | 启用依赖验证并从提供 snapshot 的仓库解析 | 8.14.8、9.9.2 |
| 5 个守护进程相关公告（注册表信任、端口抢占、注册表竞争、认证前反序列化等） | High 8.6～7.0 | 共享的多用户构建主机，或检出不可信仓库后在 IDE 中打开/运行 Gradle | 8.14.6～8.14.8、9.8.1～9.9.2 |

有两点值得记住。第一，**version catalog 和插件描述符本是数据，却被当作代码处理**。9.9.1 与 8.14.7 在加载目录条目时拒绝含 `*/` 或 `\u` 的值并让构建失败，9.9.4 与 8.14.9 则跳过非法插件描述符并给出警告。

```text
In version catalog libs, on alias 'example' version '…' contains '*/', which is not allowed
Ignoring 1 plugin descriptor(s) with an invalid plugin id or implementation class in '<path to the jar>'.
```

第二，**依赖验证（dependency verification）拦不住这种攻击**。验证看的是“是否拿到了记录在案的那个 jar”，而不是“这个 jar 是否无害”。插件 accessor 注入用一个 `compileOnly` 依赖、一个传递依赖，甚至一个不含任何类的 jar 就能做到。如果曾使用可疑仓库，公告里给出了取证方法。

```bash
grep -rnE 'plugin implemented by \[.*\*/' --include=PluginSpecBuilders.kt .
```

该文件位于含有 precompiled script plugin 的项目中的 `build/generated-sources/kotlin-dsl-external-plugin-spec-builders/PluginSpecBuilders.kt`。公告同时指出，没有找到痕迹并不能断定没有被攻击。

### 1.3 构建的三个阶段与优化的作用点

一张图就能理顺三个优化手段分别作用于哪里：**初始化总是执行**；Configuration Cache **整段跳过配置阶段**；Isolated Projects 把配置阶段**按项目并行化**；Build Cache 在**执行阶段复用任务输出**。

```mermaid
flowchart TD
  START["gradlew build"] --> INIT["初始化<br/>执行 init 与 settings 脚本"]
  INIT --> HIT{"Configuration Cache<br/>条目与输入一致？"}
  HIT -->|"命中"| LOAD["加载序列化的任务图"]
  HIT -->|"未命中"| CONF["配置<br/>开启 Isolated Projects 时按项目并行"]
  CONF --> STORE["序列化任务图后再加载<br/>未命中同样走加载路径"]
  STORE --> LOAD
  LOAD --> EXEC["执行<br/>运行任务"]
  EXEC --> BCHIT{"Build Cache<br/>任务输入一致？"}
  BCHIT -->|"命中"| FROM["FROM-CACHE<br/>复用之前的输出"]
  BCHIT -->|"未命中"| RUN["直接执行任务"]
```

一个容易被忽略的细节：即使未命中，Gradle 也会把刚写入的缓存条目重新读出来、按加载后的副本执行。这种“总是加载”的设计让命中与未命中走同一条执行路径，使序列化问题在**第一次构建**就暴露，而不是等到之后的命中。顺带一提，未命中时同样可以享受任务并行执行的好处。

### 1.4 升级到 9.9.4 的顺序

从 wrapper 开始改最稳妥。9.9.0 起 `wrapper` 任务会保留 `gradle-wrapper.properties` 中已有的自定义属性（分发包类型 `bin`/`all`、网络超时、重试、路径等），所以 `gradlew wrapper --gradle-version 9.9.4` 不会抹掉手工设置。唯一例外是 `distributionUrl` 会被重新生成，如果用了内部镜像主机需手动改回。

```bash
# 从可信的 Gradle 生成 wrapper，并固定分发包校验和
gradle wrapper --gradle-version 9.9.4 \
  --distribution-type bin \
  --gradle-distribution-sha256-sum=b2e9488498a2495d12f499d55c9a16fc48b1961ef051d384e13276e333de9f9b

./gradlew --version
```

在 `gradle/wrapper/gradle-wrapper.properties` 中设置 `distributionSha256Sum`，wrapper 会校验下载的分发包。官方安全文档特别要求该值取自 `gradle.org/release-checksums`（从刚下载的文件里计算是抓不到篡改的）。wrapper JAR 可能随版本变化，因此 CI 中也要开启 wrapper 校验；`gradle/actions/setup-gradle` 自 v4 起默认执行校验（当前最新为 v6）。

升级后马上可能出问题的有两处。用到 SFTP 仓库时，主机加入 OpenSSH known hosts 之前构建会一直失败（这个失败正是修复生效的证据）；同时使用依赖验证和 snapshot 时，在 `verification-metadata.xml` 覆盖这些 snapshot 之前会持续出现验证失败。

## 2. Configuration Cache 与 Build Cache：各自省掉什么

### 2.1 两个缓存的区别

名字相似但作用的阶段和数据不同。

| 维度 | Build Cache | Configuration Cache |
|---|---|---|
| 存储内容 | 任务输出与 artifact transform 输出 | 配置阶段的结果——任务图、各任务的配置状态、依赖信息 |
| 缓存键 | 各任务声明的输入（源码、类路径、动作实现） | 构建逻辑与环境（构建脚本、init 脚本、配置阶段读取的环境变量与属性等） |
| 跳过的阶段 | 任务执行（复用之前的输出） | 整个配置阶段（命中时不重新评估脚本和插件） |
| 与并行的关系 | 正交，可与 `--parallel` 组合实现跨项目并行 | 使同一项目内的任务也能并行执行 |
| 存储位置 | `GRADLE_USER_HOME` 下的 build-cache 目录，或配置的远程缓存 | 构建根目录的 `.gradle/configuration-cache/` |
| 9.9.4 默认值 | 关闭（`org.gradle.caching=true` 开启） | 关闭（`org.gradle.configuration-cache=true` 开启），预告 Gradle 10 默认启用 |

Configuration Cache 自 Gradle 9.0.0 起被描述为“首选执行模式（preferred mode of execution）”，但仍有局限：部分核心插件支持不完整，构建和插件必须满足要求，且 **IDE 的 import/sync 尚不使用 Configuration Cache**（这块由 Isolated Projects 补上）。CI 支持也仍在演进。

### 2.2 开启方式与关键选项

| 选项 | 命令行 | `gradle.properties` | 说明 |
|---|---|---|---|
| 开启 | `--configuration-cache` | `org.gradle.configuration-cache=true` | 用 `--no-configuration-cache` 临时关闭 |
| 问题降为警告 | `--configuration-cache-problems=warn` | `org.gradle.configuration-cache.problems=warn` | 迁移与临时诊断用。警告模式即使有问题也会写入缓存条目，命中时可能执行**悄悄出错**的状态。推荐做法是给问题任务标 `notCompatibleWithConfigurationCache()`，保持默认的 `fail` |
| 问题上限 | `-Dorg.gradle.configuration-cache.max-problems=5` | `org.gradle.configuration-cache.max-problems=5` | 默认 512。`problems=fail` 时第一个问题就停 |
| 并行写入 | `-Dorg.gradle.configuration-cache.parallel=true` | `org.gradle.configuration-cache.parallel=true` | 孵化阶段。读取本来就是并行，写入默认串行。需配合 `--parallel` 才能吃满收益；`ConcurrentModificationException` 是常见的不兼容症状 |
| 只读 | `-Dorg.gradle.configuration-cache.read-only=true` | `org.gradle.configuration-cache.read-only=true` | 孵化阶段。适用于磁盘不保留的临时 CI。未命中时跳过序列化，因此检测不到执行期违规 |
| 完整性检查 | `-Dorg.gradle.configuration-cache.integrity-check=true` | `org.gradle.configuration-cache.integrity-check=true` | 8.14+。仅用于排查问题，条目更大、读写更慢 |

文档对警告模式的危险性讲得很重：有问题也会保存缓存条目，命中时反序列化的状态可能不完整或错误，从而产生悄悄错误的结果或难以理解的报错。尽早开启 `STABLE_CONFIGURATION_CACHE` 特性预览（`enableFeaturePreview("STABLE_CONFIGURATION_CACHE")`），可以在尚未启用 Configuration Cache 时，就以警告形式先看到构建监听器注册等未来会成为默认的严格校验。

手动失效只需删除 `.gradle/configuration-cache` 目录。Gradle 最多每 24 小时检查一次条目是否还在使用，并**自动删除超过 7 天未使用的条目**。

### 2.3 命中与未命中

每次调用开始时，Gradle 用请求的任务、参数和环境信息组成缓存键；若存在同键条目，就把当前配置输入与条目中记录的**指纹**（准备条目时发现的输入及其取值）逐一比对。所有记录输入都一致即命中，任一变化或没有条目即未命中。判定输入包括 `GRADLE_USER_HOME`、Gradle 版本、构建与 init 脚本内容、配置阶段读到的环境变量/系统属性/Gradle 属性、`buildSrc` 与 included build 的构建逻辑、从文件系统读到的值等。

命中时整个配置阶段被跳过：init 脚本执行、settings 脚本、`buildSrc` 构建、构建脚本与插件应用、任务图计算全都不做。因此**配置期回调在命中时不会再次执行**，包括 `BuildListener`、`Gradle.beforeProject`、`Gradle.afterProject`、`Gradle.taskGraph.whenReady`。需要响应任务执行的逻辑应移到注册为 `OperationCompletionListener` 的 Build Service 中。

### 2.4 为什么执行期不能引用 `Project`

Configuration Cache 会序列化任务的字段和任务动作（`@TaskAction`、`doFirst {}`、`doLast {}`）。无法序列化的类型会成为“Configuration Cache 问题”并让构建失败。最常见的三类：

- **实时 JVM 状态**：`ClassLoader`、`Thread`、`OutputStream`、`Socket`，以及 `java.util.concurrent` / `java.util.concurrent.locks` 中的并发原语（`Lock`、`Semaphore`、`CountDownLatch`、`CyclicBarrier` 等）。`synchronized` 块也无法用于任务间同步（这种情况 Gradle 无法自动检测）。任务间共享状态请用共享 Build Service。
- **Gradle 模型类型**：`Gradle`、`Settings`、`Project`、`SourceSet`、`Configuration` 等。不要在执行期读 `project.version`，而应把值声明为 `Property<String>` 输入。
- **依赖管理类型**：用 `FileCollection` 代替 `Configuration`，用 `FileTree` 代替 `SourceDirectorySet`。不要直接引用解析结果（`ResolvedArtifact` 等），改用 `ResolutionResult.getRootComponent()` 返回的 `Provider` 或 `ArtifactCollection.getResolvedArtifacts()`。

错误写法与两种修正：

```kotlin
// 错误：doLast 在执行期引用了 Project 模型
tasks.register("writeVersionStamp") {
    val output = layout.buildDirectory.file("version.txt")
    outputs.file(output)
    doLast {
        output.get().asFile.writeText(project.version.toString())
    }
}

// 正确 1：用 providers.provider {} 延迟捕获值
tasks.register("writeVersionStamp") {
    val versionProvider = providers.provider { project.version.toString() }
    val output = layout.buildDirectory.file("version.txt")
    outputs.file(output)
    doLast {
        output.get().asFile.writeText(versionProvider.get())
    }
}

// 正确 2：用带类型的任务类声明输入——还能自动获得 up-to-date 检查
abstract class WriteVersionStampTask : DefaultTask() {
    @get:Input
    abstract val version: Property<String>

    @get:OutputFile
    abstract val output: RegularFileProperty

    @TaskAction
    fun run() {
        output.get().asFile.writeText(version.get())
    }
}
```

执行期调用 `project.copy {}` 的任务应改为注入服务。常用的有 `FileSystemOperations`、`ExecOperations`、`ArchiveOperations`、`ObjectFactory`、`ProjectLayout`、`ProviderFactory`。常见替换：`project.logger` → `task.logger`，`project.file(path)` → `layout.projectDirectory.file(path)`（先捕获到局部变量），`project.exec {}` → `ExecOperations.exec {}`，`project.files()` → `ObjectFactory.fileCollection()`。

还有一个 9.9.4 的注意点：在任务字段中引用**自定义集合或 Map 子类型**（如 `class MyList : ArrayList<String>()`）已废弃，Gradle 10 会报错。请改用标准集合类型，把附加数据放到单独的字段中。

### 2.5 Kotlin DSL 脚本变量捕获陷阱

在 Kotlin DSL 中，脚本顶层的 `val`/`var` 会编译成构建脚本类的属性。因此 `doLast {}` 中引用顶层变量，lambda 会连带捕获**整个构建脚本对象**，而它不可序列化。这个坑在 Kotlin DSL 里比 Groovy DSL 常见得多。

```kotlin
val outputFile = layout.buildDirectory.file("output.txt")

tasks.register("produce") {
    outputs.file(outputFile)
    doLast {
        outputFile.get().asFile.writeText("Hello")   // 捕获了构建脚本对象
    }
}

// 修正：在任务配置块内用局部变量遮蔽
tasks.register("produce") {
    val reportFile = layout.buildDirectory.file("report.txt")
    outputs.file(reportFile)
    doLast {
        reportFile.get().asFile.writeText("Hello")
    }
}
```

在 Groovy DSL 中，在 `doLast` 里直接引用 `version` 之类的项目属性会捕获整个项目作用域；要先在任务块内赋值给局部变量（`val projectVersion = version`）。类型拓宽（type widening）让接口类型变量指向不可序列化对象时，根因相同。

### 2.6 Build Service、ValueSource 与秘密值

对 Configuration Cache 友好的构建逻辑原则很简单：配置期不读外部世界，用声明式方式连接值与服务。

- 环境变量、系统属性、Gradle 属性用 `providers.environmentVariable()`、`providers.systemProperty()`、`providers.gradleProperty()` 读取。像 `Project.findProperty()` 这样的动态查找在 Isolated Projects 下也是违规。
- Gradle 无法追踪的输入（外部文件、命令、网络）用 `ValueSource` 包起来，使其进入指纹。
- 凭证应在**执行期**通过 `providers.credentials(…)` 或环境变量 provider 解析。若在配置期解析并放进任务输入，值会被序列化进缓存文件。文档说明磁盘上的缓存是加密的，但“尚不支持选择性排除敏感值”，并建议不要把缓存目录放在共享网络挂载上或提交进版本控制。可以用 `GRADLE_ENCRYPTION_KEY` 环境变量提供加密密钥。
- 任务图完成后的处理不要用 `taskGraph.afterTask`/`buildFinished`，改用 Build Service（`OperationCompletionListener`）或 Dataflow Action。

## 3. Isolated Projects：并行化配置阶段

### 3.1 9.7 起进入孵化阶段

Isolated Projects 禁止已配置的项目彼此触碰可变状态，借此安全地并行配置项目。9.7.0 让它从 experimental 升为 incubating，并确立了以下规则：

- 开启方式：`org.gradle.isolated-projects=true`（`gradle.properties`）或 `--isolated-projects`。用于 IDE sync 时必须写在 `gradle.properties`。
- 旧名 `org.gradle.unsafe.isolated-projects*` 仍可作为别名，但已废弃。两个名字中任一个显式为 `false` 都会关闭该功能。
- 默认**遇到第一个违规立即失败**。想一次收集尽可能多的违规，同时开启 `org.gradle.isolated-projects.diagnostics=true`（诊断模式）。
- 想在修违规之前先估算收益，可用 `org.gradle.isolated-projects.dangerously-ignore-problems=true`。顾名思义这是**危险**模式，输出可能错误，不能用来产出构件。开启时构建开始和结束都会打印横幅提示。
- Configuration Cache 兼容是前提；开启 Isolated Projects 等于同时开启了 Configuration Cache。

### 3.2 初始化串行，项目配置并行

| 阶段 | Isolated Projects 的作用 |
|---|---|
| 初始化（init 脚本、settings 评估） | 仍为串行，本来就相对较快 |
| 配置（各项目脚本的编译与评估） | **并行**。同级项目同时配置，脚本也并行编译。并行度受 `org.gradle.workers.max`（默认 CPU 核数）限制 |
| 任务图发现 | 串行。像 `./gradlew check` 这种跨全部项目的任务可能在这里成为瓶颈 |
| 任务图保存与加载 | 保存（Configuration Cache）变并行；加载本来就是并行 |
| 执行 | 无影响 |

别指望“N 核就快 N 倍”。文档直接举例：如果配置阶段占构建时间的 40%，Isolated Projects 能压缩的上限就是 40%。大型构建里哪怕几个百分点也意味着好几十分钟的价值，但先用 `--profile` 或 Build Scan 测出配置阶段占比。

当前实现的限制：

- 所有项目总是被配置，Configuration on Demand 无效。
- 子项目要等所有父项目配置完才能开始，限制了并行度。
- 并行做更多工作，配置阶段可能需要更多内存。
- **included build 的变更会使所有缓存结果失效**，包括无关的结果。
- Tooling model 缓存只在本地，不支持跨用户主目录或远程共享。
- Isolated Projects 违规以 Configuration Cache 问题的形式报告。
- IDE 并行模型构建在 IntelliJ IDEA 2026.1.1+、Android Studio Electric Eel（2022.1.1）+ 中自动生效；9.9.0 起 Eclipse Buildship 也能 sync 开启 Isolated Projects 的构建。

### 3.3 允许与禁止

约束分四类，违规在**运行期**检测，只要有一个构建就失败。

| 约束 | 方向 | 典型例子 | 被限制的可变状态 |
|---|---|---|---|
| Cross-project access | 项目 → 其他项目 | `rootProject.version`、`project(":other").tasks` | `description`、`group`、`version`、`status`、`buildDir`、`tasks`、`dependencies`、`configurations`、`artifacts`、`repositories`、`components`、`plugins`、`extensions`、`ext`、`layout`、`providers`、`objects`、`dependencyFactory` |
| Project-to-build access | 项目 → 构建 | 项目脚本访问 `gradle.extensions`、调用 `apply(plugin = ...)` | `addListener`、`beforeProject`/`afterProject`/`lifecycle`、`apply`/`plugins`/`pluginManager`、`extensions`、`sharedServices.registrations` 上除 `findByName` 以外的方法 |
| Cross-build access | 构建 → 其他构建 | `gradle.parent` | 尚未完全强制 |
| Build-to-project access | 构建 → 项目 | 回调捕获构建作用域的可变状态 | 尚未完全强制 |

弄清**允许**的部分也能省下不必要的重构：

- 其他项目的**不可变**信息：`name`、`displayName`、`path`、`buildTreePath`、`depth`、`projectDir`、`buildFile`、`rootDir`。注意 `group`、`version` 是可变状态（禁止），`buildDir`、`layout` 同样禁止。
- 项目层级导航本身：`rootProject`、`parent`、`project(...)`、`childProjects`、`subprojects()`/`allprojects()` 重载、`isolated: IsolatedProject`。
- 构建的不可变信息：`gradleVersion`、`gradleUserHomeDir`、`gradleHomeDir`、`buildPath`、`includedBuilds`、`includedBuild(name)`、`providers`、`startParameter`。
- 通过 `gradle.sharedServices.registerIfAbsent(...) { parameters { ... } }` 注册 Build Service 是安全的；但在块外修改参数会变成共享可变状态，应避免。

9.6.0 起父项目属性/方法的隐式查找已废弃，在 Isolated Projects 下更是根本不发生。`Project.findProperty()` 采用宽松查找，可能不报错却返回**不同的值**，因此更危险。开启 `enableFeaturePreview("NO_IMPLICIT_LOOKUP_IN_PARENT_PROJECTS")` 可提前统一两种模式的行为。

### 3.4 迁移步骤

文档推荐的顺序是“用诊断模式收集 → 按模式重构 → IDE sync → 其余工作流”。手段按优先级排列：**convention plugin → 状态隔离的生命周期回调 → `IsolatedProject` →（最后手段）守卫**。

```mermaid
flowchart TD
  A["先确认 Configuration Cache 兼容"] --> B["以 diagnostics 模式运行 help 任务<br/>收集违规"]
  B --> C{"违规模式"}
  C -->|"allprojects · subprojects<br/>配置其他项目"| D["改为 convention plugin<br/>各项目自己应用"]
  C -->|"读取 rootProject 的值"| E["gradle.lifecycle.beforeProject<br/>或 isolated.rootProject"]
  C -->|"查询其他项目状态"| F["使用 IsolatedProject API<br/>isolatedProject()"]
  D --> G["关闭 diagnostics 并设置<br/>org.gradle.isolated-projects=true"]
  E --> G
  F --> G
  G --> H["开启并行配置<br/>用 profile 测量收益"]
```

诊断模式串行执行项目配置与缓存写入，关闭按项目的模型复用，并忽略 Configuration on Demand，好让**一次运行报出尽可能多的违规**。它刻意很慢，不要提交进版本控制，只在迁移期使用。诊断模式干净也不保证完全兼容：藏在惰性配置后面的违规会在运行其他任务时冒出来。

### 3.5 Convention plugin → 生命周期回调 → IsolatedProject

最常见的违规是用 `allprojects {}`/`subprojects {}` 配置其他项目。正解是让每个项目给自己应用 convention plugin，效果一样却不违规。

```kotlin
// settings.gradle.kts —— 整个构建只写一次
pluginManagement {
    includeBuild("build-logic")
}
```

但如果确实需要“在一处给所有项目做统一配置”，就从 **settings 脚本或 settings convention plugin** 注册 `gradle.lifecycle.beforeProject`/`afterProject`，它们会在每个项目私有的隔离上下文中执行。

```kotlin
// settings.gradle.kts
include("sub1")
include("sub2")

gradle.lifecycle.beforeProject {
    apply(plugin = "base")
    repositories {
        mavenCentral()
    }
    group = "org.example.app"
    version = providers.fileContents(
        isolated.rootProject.projectDirectory.file("version.txt")
    ).asText.get()
}
```

这里的 `isolated.rootProject` 是 `IsolatedProject`，只暴露安全信息。需要读其他项目的数据时，用 `isolatedProject()` 得到的 `IsolatedProject` 比直接操作 `Project` 更安全。

有个当前限制很坑人：`gradle.lifecycle.beforeProject` 回调**只能应用已在项目插件类路径上的插件**。像 `pluginManagement.includeBuild("build-logic")` 的 convention plugin 或仓库中的第三方插件这类延迟解析的插件，从回调里 `apply(plugin = "...")` 会以 `Plugin with id '...' not found` 失败。两种绕法：

1. **从 settings convention plugin 注册 `beforeProject`（推荐）**：在 `build-logic` 中同时提供项目 convention plugin 和 settings convention plugin，由 settings 插件注册 `gradle.lifecycle.beforeProject { it.apply(plugin = "my.convention") }`，再在 `settings.gradle.kts` 的 `plugins {}` 中应用该 settings 插件。
2. **在 settings 的 `plugins {}` 中提前解析**：声明 `id("my.convention") apply false`，把类路径导出到所有项目，再在 `beforeProject` 中应用。

放在 `buildSrc` 的 convention plugin 会被立即构建并导出到所有项目的类路径，因此不受此限。但仅为绕开这个限制而把构建逻辑搬进 `buildSrc` 并不可取——Gradle 最佳实践更推荐 `build-logic` 复合构建而非 `buildSrc`。

### 3.6 需要清除的写法

| 现有代码 | 问题 | 替换为 |
|---|---|---|
| 根项目 `subprojects { apply(plugin = "x") }` | 配置其他项目，立即违规 | 在各模块 `plugins {}` 中应用 `x-conventions` 插件 |
| 模块读取 `rootProject.version` | 跨项目可变状态 | version catalog，或在 `gradle.lifecycle.beforeProject` 中设置 |
| `project(":other").tasks.getByName(...)` | 其他项目的可变状态 | 项目依赖（`implementation(project(":other"))`）或 outgoing variant |
| `allprojects { repositories { ... } }` | 跨项目配置且仓库分散 | `dependencyResolutionManagement { repositoriesMode = RepositoriesMode.FAIL_ON_PROJECT_REPOS }` |
| 模块脚本访问 `gradle.extensions`、调用 `apply(plugin)` | project-to-build 违规 | settings 中的 `gradle.lifecycle.beforeProject` 或 settings 插件 |
| 隐式查找父项目的 extra 属性 | 9.6 已废弃，Isolated Projects 下值还不同 | 在当前项目声明，或用 `providers.gradleProperty()` |

## 4. 多模块结构设计：Version Catalog、build-logic、Included Builds

### 4.1 Version Catalog —— `gradle/libs.versions.toml`

`gradle/libs.versions.toml` 是自动导入的默认目录（`libs`），分为 `[versions]`、`[libraries]`、`[bundles]`、`[plugins]` 四节；别名中的 `-`、`_` 在类型安全 accessor 中变成点号（`ktor-client-core` → `libs.ktor.client.core`）。以下示例以 Spring Boot 4.2.1（2026-12-17）和 Gradle 9.9.4 为基准。

```toml
[versions]
springBoot = "4.2.1"
springDependencyManagement = "1.1.7"
junit = "6.1.3"
archunit = "1.5.1"

[libraries]
spring-boot-starter-web = { module = "org.springframework.boot:spring-boot-starter-web" }
spring-boot-starter-test = { module = "org.springframework.boot:spring-boot-starter-test" }
junit-jupiter = { module = "org.junit.jupiter:junit-jupiter", version.ref = "junit" }
archunit-junit5 = { module = "com.tngtech.archunit:archunit-junit5", version.ref = "archunit" }

[bundles]
test-core = ["spring-boot-starter-test", "junit-jupiter", "archunit-junit5"]

[plugins]
spring-boot = { id = "org.springframework.boot", version.ref = "springBoot" }
spring-dependency-management = { id = "io.spring.dependency-management", version.ref = "springDependencyManagement" }
```

实践中容易误解的目录特性：

- **版本只是请求（requested），不是强制。** 冲突解决、平台、约束仍可能选出其他版本；需要强制请用 constraints 或 platform。
- **只装坐标。** classifier、artifact type（`@aar`、`@zip`）、exclude、capability 不能写进 TOML。需要 classifier 时在使用处用 `variantOf(libs.my.lib) { classifier("linux-x86_64") }` 包装。
- 像 Spring Boot 这样由 BOM 对齐版本的情况，`[libraries]` 中不写版本、交给平台；插件版本放进 `[plugins]`，用 `alias(libs.plugins.spring.boot) apply false`。
- 自 9.9.1/8.14.7 起，目录值含 `*/` 或 `\u` 会让构建失败（见 1.2 节）。
- version catalog 属于定义它的那个构建。**像 `build-logic` 这样的 included build 在编译时并不知道插件最终会在哪个带有同名目录的构建里被应用**，所以 `libs` accessor 不会自动生成。4.3 节详细讨论。

### 4.2 build-logic convention plugin

`build-logic` 是通过 `settings.gradle.kts` 的 `pluginManagement { includeBuild("build-logic") }` 引入的独立 Gradle 构建。结构如下：

```text
.
├── build-logic/
│   ├── settings.gradle.kts
│   ├── build.gradle.kts
│   └── src/main/kotlin/
│       └── my.spring-boot-conventions.gradle.kts
├── gradle/libs.versions.toml
├── settings.gradle.kts
├── api/build.gradle.kts
└── worker/build.gradle.kts
```

根 `settings.gradle.kts` 集中声明仓库，并禁止各项目自行声明仓库。

```kotlin
pluginManagement {
    includeBuild("build-logic")
    repositories {
        gradlePluginPortal()
        mavenCentral()
    }
}

dependencyResolutionManagement {
    repositoriesMode = RepositoriesMode.FAIL_ON_PROJECT_REPOS
    repositories {
        mavenCentral()
    }
}

rootProject.name = "my-platform"
include("api", "worker")
```

`build-logic` 是自己的构建，需要自己的 settings；想复用它指向根目录的目录文件即可。

```kotlin
// build-logic/settings.gradle.kts
rootProject.name = "build-logic"

dependencyResolutionManagement {
    repositories {
        gradlePluginPortal()
        mavenCentral()
    }
    versionCatalogs {
        create("libs") {
            from(files("../gradle/libs.versions.toml"))
        }
    }
}
```

```kotlin
// build-logic/build.gradle.kts
plugins {
    `kotlin-dsl`
}

dependencies {
    // 在 build-logic 的构建脚本里，libs accessor 是可用的
    implementation(libs.spring.boot.gradle.plugin)
}
```

把 convention plugin 放在 `src/main/kotlin/<plugin-id>.gradle.kts`，文件名就是插件 ID（`my.spring-boot-conventions.gradle.kts` → `my.spring-boot-conventions`）。

```kotlin
// build-logic/src/main/kotlin/my.spring-boot-conventions.gradle.kts
plugins {
    java
    id("org.springframework.boot")
}

java {
    toolchain {
        languageVersion = JavaLanguageVersion.of(25)
    }
}

tasks.named<Test>("test") {
    useJUnitPlatform()
    maxParallelForks = (Runtime.getRuntime().availableProcessors() / 2).coerceAtLeast(1)
}

tasks.named<JavaCompile>("compileJava") {
    options.release = 25
    options.compilerArgs.addAll(listOf("-Xlint:all", "-Werror"))
}
```

模块脚本一下子就短了。

```kotlin
// api/build.gradle.kts
plugins {
    id("my.spring-boot-conventions")
}

dependencies {
    implementation(libs.spring.boot.starter.web)
    testImplementation(libs.bundles.test.core)
}
```

### 4.3 在 build-logic 里用 `libs` 的问题——#15383 至今未关闭

上面的例子有个陷阱。`build-logic/build.gradle.kts` 里 `libs` 能用，但在 **precompiled script plugin 内部**（`my.spring-boot-conventions.gradle.kts` 的正文）写 `libs.spring.boot.starter.web` 会报 `Unresolved reference: libs`。目录定义在**应用**插件的构建里，而**编译** `build-logic` 的构建不可能知道运行时会有哪个目录。

这个需求（Issue gradle/gradle#15383，“Make generated type-safe version catalogs accessors accessible from precompiled script plugins”）自 2020-12-01 开启，到 2026 年 6 月有 171 条评论，**仍然处于 open 状态**。9.9.4 也没有开箱提供，只有官方途径和一种广泛使用的变通办法。

1. **官方方式——字符串 API**：用 `VersionCatalogsExtension`，如 `versionCatalogs.named("libs").findLibrary("commons-text").orElseThrow()`。会失去类型安全，但属于受支持的 API。
2. **常见变通——把 accessor 生成器放进插件类路径**：在 `build-logic/build.gradle.kts` 添加下面的依赖，然后在插件里 `val libs = the<LibrariesForLibs>()`。

```kotlin
// build-logic/build.gradle.kts
dependencies {
    implementation(files(libs.javaClass.superclass.protectionDomain.codeSource.location))
}
```

```kotlin
// build-logic/src/main/kotlin/my.spring-boot-conventions.gradle.kts
import org.gradle.accessors.dm.LibrariesForLibs

val libs = the<LibrariesForLibs>()

dependencies {
    implementation(libs.spring.boot.starter.web)
}
```

变通办法依赖 Gradle 内部实现（`libs.javaClass.superclass`），次版本升级时可能失效。我的建议是 convention plugin 不直接管理库版本，让模块脚本用 `libs.*`；只有 convention 必须强制依赖版本（平台、BOM、约束）时才用官方字符串 API 或变通办法，并订阅 Issue #15383 跟进进展。

### 4.4 buildSrc vs build-logic vs includeBuild

| 维度 | `buildSrc` | `build-logic`（included build） | 一般 `includeBuild` |
|---|---|---|---|
| 识别方式 | 在根目录存在即自动引入 | 显式 `pluginManagement { includeBuild(...) }` | 显式 `includeBuild(...)` |
| 构建时机 | 在所有构建脚本评估前**立即**编译 | 按需编译并缓存结果 | 作为独立构建按需编译 |
| 类路径暴露 | 自动暴露给所有项目 | 仅限在 `plugins {}` 中应用的项目 | 仅限声明了依赖的地方 |
| 变更影响 | 使配置失效并**重新执行所有任务** | 使用该插件的项目 | 依赖其产出的项目 |
| 数量限制 | 根目录只能有一个 | 可以多个 | 可以多个 |
| 适用场景 | 极小的共享逻辑、测试 | 组织的 convention plugins | 大型 monorepo 的独立服务与库、技术栈共存 |

文档把 `build-logic` 复合构建列为优于 `buildSrc` 的最佳实践：included build 的配置在 `settings.gradle.kts` 中一目了然，插件像依赖一样有版本，信任边界也更清晰。而 `buildSrc` 会自动编译和应用，改动瞬间扩散到所有项目，也容易在安全审查中被忽略。

### 4.5 什么时候不该用 build-logic

convention plugin 不是免费的。构建逻辑也是代码，要付出 Kotlin DSL 编译、测试、维护的成本。符合以下情况时最好别用。

| 情况 | 判断 | 替代 |
|---|---|---|
| 只有 1～2 个模块 | 开销大于收益 | 单个根 `build.gradle.kts`，或简单复制 |
| 共享的只是依赖版本 | 目录就够 | `gradle/libs.versions.toml` + `BOM`（platform） |
| 共享代码实际需要发布 | 那是产品代码，不是构建逻辑 | 作为库模块/仓库发布 |
| 一次性的特殊配置 | 没有复用收益 | 直接写在对应模块脚本里 |
| 团队没有余力维护 Kotlin DSL 构建逻辑 | convention 会变成黑盒 | 直接使用 Plugin Portal 的公开插件 |
| 各项目需求差异很大 | convention 会变成条件分支的泥潭 | 拆成按功能划分的小插件 |

我的经验法则是“同一段配置在三个及以上模块重复，而且希望改一处即可”。在此之前，目录加 BOM 足够撑住。

### 4.6 用 includeBuild 渐进迁移 monorepo

仓库膨胀到几十上百个服务，Gradle、Spring Boot、Kotlin 版本开始分裂时，一次升级整个多项目构建就不现实了。这时用复合构建（`includeBuild`）让**不同技术栈的构建共存**：每个 included build 可以有各自的 `settings.gradle.kts`、版本和 CI，根构建只合成需要的部分。

```kotlin
// 根 settings.gradle.kts —— 公共构建逻辑与部分服务
pluginManagement {
    includeBuild("platform/build-logic")
    repositories { gradlePluginPortal(); mavenCentral() }
}

includeBuild("services/orders")     // 自己的 Gradle 9.9.4 和 Boot 4.2
includeBuild("services/billing")    // 仍是 Gradle 8.14.9 和 Boot 3.5，渐进迁移中
```

实践要点：

- included build 是独立构建，**验证元数据不共享**。以根构建的 `gradle/verification-metadata.xml` 为准，included build 自己的文件会被忽略（见 6.2 节）。引入新构建后，可能需要把它的产物校验和补进根元数据。
- 在 Isolated Projects 下，**included build 的变更会让所有缓存结果失效**。把频繁变动的构建 include 进根构建会拉低缓存效率。
- included build 的插件像有版本的依赖一样被处理，迁移期间新旧构建可以使用同一个 convention plugin 的不同版本。
- 从 `buildSrc` 迁到 `build-logic` 时两者可以暂时共存：一个模块一个模块改成 `plugins { id(...) }`，最后再删掉 `buildSrc`。

## 5. JVM、守护进程与 CI 调优——以 GitHub Actions 16GB 为基准

### 5.1 至少会起来四个 JVM

只把“Gradle 构建”当作一个 JVM 看，很容易误判 OOM 的原因。实际上以下进程各自独立：

| 进程 | 作用 | 内存设置 | 默认值（9.9.4） |
|---|---|---|---|
| Gradle client VM | 命令行输入输出，连接守护进程 | `GRADLE_OPTS` | 很轻，通常不碰 |
| Gradle Daemon | 协调配置与执行，运行大部分构建逻辑 | `org.gradle.jvmargs`（gradle.properties） | `-Xmx512m -XX:MaxMetaspaceSize=384m`。空闲 3 小时后退出（`org.gradle.daemon.idletimeout=10800000`） |
| Kotlin Daemon | 编译 Kotlin | `kotlin.daemon.jvmargs`、`kotlin { kotlinDaemonJvmArgs }` | 继承 Gradle 守护进程的 `-Xmx`、`-XX:MaxMetaspaceSize`、`-XX:ReservedCodeCacheSize`（代码缓存未指定时为 320m）。与 Gradle 守护进程用同一个 JDK。没有 Kotlin 编译时空闲 2 小时退出 |
| Forked Test Worker | `Test` 任务的测试 JVM | `test { maxHeapSize; maxParallelForks; forkEvery }` | `maxHeapSize` 为 null（JVM 默认堆），`maxParallelForks` 1，`forkEvery` 0（无上限） |
| 构建 worker、TestKit 等 | worker 进程 | `org.gradle.workers.max`、`--max-workers` | CPU 处理器数量 |

`maxParallelForks` 不能超过 `max-workers`，所有 `Test` 任务合计启动的测试进程数也受限。`org.gradle.parallel` 默认为 `false`，开启后最多并行执行 `org.gradle.workers.max` 个项目。`forkEvery` 设成非零的低值会严重拖慢测试，通常不要动。

### 5.2 GitHub Actions runner 规格——public 与 private 不同

runner 文档里最容易漏掉的一点是：**同一个 `ubuntu-latest` 标签在私有仓库里只有一半大小**。

| Runner 标签 | public 仓库 | private 仓库 | SSD |
|---|---|---|---|
| `ubuntu-latest`、`ubuntu-24.04`、`ubuntu-26.04`、`ubuntu-22.04` | 4 vCPU、16 GB | **2 vCPU、8 GB** | 14 GB |
| `ubuntu-24.04-arm` 等 arm64 | 4 vCPU、16 GB | 2 vCPU、8 GB | 14 GB |
| `ubuntu-slim` | 1 vCPU、5 GB | 1 vCPU、5 GB | 14 GB |

public 仓库免费不限量且有 16GB；一旦转成 private 或一开始就是 private，就只有 8GB（2 核）。这是公开项目里跑得通的 JVM 配置一转到私有仓库就 OOM 的主因。`-latest` 是 GitHub 管理的别名，OS 小版本会变，需要可复现时请钉住 `ubuntu-24.04`。

### 5.3 16GB runner 的内存预算——守护进程堆 4GB vs 3GB vs 2.5GB

在 16GB、4 vCPU 的 public runner 上，构建占用的内存远不止守护进程堆。守护进程的元空间、代码缓存、直接缓冲区、线程栈，Kotlin 守护进程，各测试 worker，操作系统与页缓存，全都要装进 16GB。下表不是“标准答案”，而是按项目规模选择的**起始值权衡**；实测请用 `--profile`、`jcmd GC.heap_info` 和 `VM.native_memory summary`（NMT）。

| Gradle 守护进程 `-Xmx` | 优点 | 风险 | 适合的构建 |
|---|---|---|---|
| 4GB（`-XX:MaxMetaspaceSize=768m`） | 大任务图、多项目下 GC 频率低，humongous 分配有余量 | 加上 Kotlin 守护进程（2GB）和测试 worker（2×1GB），总计接近 10GB，8GB 的 private runner 用不了 | 100+ 模块、Kotlin/Android 混合、大堆转储 |
| 3GB（`-XX:MaxMetaspaceSize=512m`） | 大多数服务端多模块的平衡点，给测试 worker 和 Kotlin 守护进程留了空间 | 超大的配置图下 GC 时间可能变长 | 一般 Spring Boot 多模块 30～80 个 |
| 2.5GB（`-XX:MaxMetaspaceSize=512m`） | 能塞进 8GB private runner 或 2 vCPU | 大构建有 humongous 导致的 Full GC 风险，Kotlin 守护进程也要一起降 | 8GB runner、10～30 个模块 |
| 默认 512m | 什么都不用做 | 稍微大点就频繁元空间/堆 OOM | 仅限极小项目 |

16GB runner 的一个预算示例（30～60 个模块、Kotlin+Java、2 个测试 fork）：OS 与页缓存约 3GB；Gradle 守护进程堆 3GB + 元空间 512m + 代码缓存 240m + 直接缓冲区 512m ≈ 4.3GB；Kotlin 守护进程 `-Xmx1536m` + 代码缓存 320m ≈ 2GB；测试 worker 2×768m ≈ 1.5GB；剩下约 5GB 留给页缓存和峰值。合计不应超过 16GB。

```properties
# gradle.properties（CI 与本地共用，16GB public runner 的示例）
org.gradle.jvmargs=-Xms512m -Xmx3g -XX:MaxMetaspaceSize=512m -XX:+UseG1GC -Dfile.encoding=UTF-8
kotlin.daemon.jvmargs=-Xmx1536m -XX:ReservedCodeCacheSize=320m
org.gradle.parallel=true
org.gradle.caching=true
org.gradle.configuration-cache=true
org.gradle.workers.max=4
```

再说说 G1：它把堆划成约 2048 个 region（每个 1～32MB），**对象或数组大于等于 region 一半**就成为 humongous 对象直接分配进老年代。堆 2GB 时 region 为 1MB，超过 512KB 的 `byte[]` 或字符串缓冲很容易变成 humongous；humongous 分配不断累积会把老年代撑满、Full GC 变频繁。盲目调小守护进程堆会让 region 更小、humongous 更多，反而适得其反。更深入的 GC 与内存诊断见 [JVM 内存与 GC 实战调优](/zh/posts/jvm-gc-memory-tuning-design/)。

### 5.4 用 OOM 消息和退出码区分原因

CI 日志里出现一个 `OutOfMemoryError` 就只加守护进程堆，往往修错了地方。先按消息和退出码区分原因。

| 症状 | 原因域 | 处理 |
|---|---|---|
| `java.lang.OutOfMemoryError: Java heap space` | 守护进程（或测试 worker）堆不足 | 调大 `-Xmx` 或减少 worker。用 `jcmd GC.class_histogram` 查看大对象 |
| `... Metaspace` / `... Compressed class space` | 类元数据、插件加载 | 调大 `-XX:MaxMetaspaceSize`（守护进程与 Kotlin 守护进程分别设置） |
| `... Direct buffer memory` | NIO、Netty、文件映射等堆外缓冲 | 设置 `-XX:MaxDirectMemorySize`（默认等于最大堆），检查按线程的缓冲泄漏 |
| `... unable to create native thread` | 线程栈/进程数上限 | 减少 `--max-workers` 和测试 fork 数，检查容器的 `pids` 和 `ulimit -u` |
| 没有日志直接 **exit 137** | cgroup OOM killer（SIGKILL = 128+9） | 相对容器/runner 上限削减守护进程+worker+测试的总和。没有 JVM OOM 消息是其特征 |
| `GC overhead limit exceeded` | 堆几乎满了，GC 占用了大部分时间 | 加堆或拆分构建；减堆只会更糟 |

### 5.5 CI 工作流示例

下面的例子中，PR 构建只**读取**缓存，只有 `main` 合并构建**写入**缓存。`gradle/actions/setup-gradle` v6 负责 Gradle 用户主目录缓存和 wrapper 校验（默认开启）。该 action 自身默认对非默认分支设置 `cache-read-only: true`，这里显式写出条件以表明意图。

{% raw %}
```yaml
name: build

on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read

jobs:
  build:
    runs-on: ubuntu-24.04
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-java@v4
        with:
          distribution: temurin
          java-version: "25"
      - uses: gradle/actions/setup-gradle@v6
        with:
          # PR 与 fork 构建只恢复构建状态，不保存
          cache-read-only: ${{ github.ref != 'refs/heads/main' }}
          # wrapper JAR 校验和验证（v4 起默认 true）
          validate-wrappers: true
      - name: Build
        env:
          # Configuration Cache 文件加密密钥（可选，但更安全）
          GRADLE_ENCRYPTION_KEY: ${{ secrets.GRADLE_ENCRYPTION_KEY }}
        run: |
          ./gradlew build --configuration-cache --parallel --max-workers=4
      - name: Upload test reports
        if: failure()
        uses: actions/upload-artifact@v4
        with:
          name: test-reports
          path: "**/build/reports/tests/**"
```
{% endraw %}

只在失败时上传测试报告可以节省 artifact 体积和磁盘占用。runner 的 SSD 为 14GB，任务结束后 VM 会被销毁。

### 5.6 远程 Build Cache 的安全

Gradle 9.9.0 用户手册新设的“Securing the Build Tool”章节这样定性远程缓存：**远程缓存以任务输入为键存储输出，因此拥有写权限的攻击者可以把任意字节注入编译、打包、测试任务的“输出”，在每次请求该缓存条目的构建中生效。** 远程缓存的写权限就是代码执行权限。Gradle 的 Build Cache 不签名也不验证缓存条目，信任完全依赖**写侧 ACL**。

```mermaid
flowchart TD
  PR["PR · fork 构建<br/>不可信代码"] -->|"只读"| CACHE[("远程 Build Cache")]
  MAIN["main 合并 · 发布构建<br/>受信任作者"] -->|"读与写"| CACHE
  DEV["开发者本地构建"] -->|"只读"| CACHE
  CACHE --> RULE["写权限等于代码执行权限<br/>HTTPS · 认证 · 隔离命名空间"]
```

四条准则：

1. **写入只给受信任的构建**：通常只有 `main` 或发布 CI 才 push。开发者本地构建与 PR CI 只 pull。像 `isPush = System.getenv().containsKey("CI")` 这种粗糙条件会把 PR CI 也变成写入者。
2. **要求认证**：`HttpBuildCache` 支持 HTTP Basic 凭证，不要放开匿名读写。
3. **只用 HTTPS**：HTTP 是降级。
4. **隔离命名空间**：生产构建和不可信分支构建不能共用同一个缓存命名空间。fork PR 往缓存写、发布构建又去读，就是典型的缓存投毒路径。

用 Develocity 的话，2026.4 文档中的 **Trusted Artifact Isolation** 能堵住这条路径：它把每个缓存键拆成 trusted 与 untrusted 两个条目，只有受信任工作负载能写 trusted，发布构建只读 trusted（默认关闭，仅适用于 OIDC 工作负载身份凭证）。Configuration Cache 方面，磁盘文件是加密的，但还不能选择性排除敏感值，所以凭证不要在配置期捕获，而应在执行期用 `providers.credentials(…)` 解析。守护进程按 JVM 参数、Java 版本、Gradle 版本区分，构建过不可信项目后用 `./gradlew --stop` 停掉守护进程，或在 CI 用 `--no-daemon`，或每个 job 使用独立的 `GRADLE_USER_HOME`。

### 5.7 Toolchain、Foojay 与 Daemon JVM criteria

固定构建所用 JDK 有三层手段。

- **项目工具链**：`java { toolchain { languageVersion = JavaLanguageVersion.of(25) } }` 固定编译与测试 JDK。Gradle 默认自动检测已安装 JDK（`org.gradle.java.installations.auto-detect=true`），缺失时自动下载（`auto-download=true`），但未配置下载仓库时会告警。官方 **Foojay resolver convention** 插件最新版为 **1.0.0**（2025-05，要求 Java 17+ 和 Gradle 7.6+）。

```kotlin
// settings.gradle.kts
plugins {
    id("org.gradle.toolchains.foojay-resolver-convention") version "1.0.0"
}
```

- **Daemon JVM criteria**：`./gradlew updateDaemonJvm --jvm-version=25` 生成 `gradle/gradle-daemon-jvm.properties` 并提交到版本控制。它像 wrapper 一样固定守护进程 JVM，存在时优先于 `JAVA_HOME` 和 `org.gradle.java.home`。这一步需要配置工具链下载仓库（Foojay 等）。
- **Wrapper**：1.4 节的 9.9.4 + `distributionSha256Sum`。

9.8.0 起 Java 27 在守护进程和工具链两方面都受支持，所以可以一边用较新 JDK 编译、一边让 Gradle 自身跑在 Java 25 LTS 上。把工具链语言版本与 Gradle 运行 JVM 分开，JDK 升级就不会和 Gradle 升级绑在一起。

## 6. 依赖锁定、验证与可复现构建

### 6.1 Dependency locking

动态版本（`1.+`、`[1.0,2.0)`）的解析结果会随构建时间变化。依赖锁定把解析出的版本记进 `gradle.lockfile`，在后续构建中强制同一结果。

```kotlin
// 根 build.gradle.kts（或 convention plugin）
dependencyLocking {
    lockAllConfigurations()
    // lockMode = LockMode.STRICT  // 可选
}
```

```bash
./gradlew dependencies --write-locks                 # 生成或更新锁状态
./gradlew dependencies --update-locks org.apache.commons:commons-lang3,org.slf4j:slf4j-api
```

- 锁文件位于各项目根目录的 `gradle.lockfile`（构建脚本用 `buildscript-gradle.lockfile`），应提交进版本控制。`lockAllConfigurations()` 锁定项目配置但不锁 buildscript 类路径；要连插件版本一起锁，需加 `buildscript { configurations.classpath { resolutionStrategy.activateDependencyLocking() } }`。
- 锁定时解析会注入 `strictly` 约束。若你直接声明的版本比锁定版本**高**，会因冲突而失败（不高于锁版本的 require 会解析为锁定版本）。“锁文件过期导致构建坏掉”时请检查这一机制。
- `LockMode`：**默认**对不匹配、缺失解析模块、多余模块都报错。**`STRICT`** 另外要求每个被锁配置都必须有锁状态。**`LENIENT`** 只钉住动态版本，容忍增删依赖或传递版本漂移，适合夜间或 snapshot 构建实验。
- **对 `-SNAPSHOT` 这类 changing version 锁定没有意义**：坐标不变而内容变化，锁文件拦不住，保存锁状态时 Gradle 也会警告。而且 9.9.2 之前传递性 snapshot 依赖会跳过依赖验证（High，见 1.2 节）。
- 不用锁定也能强制可复现性：给各配置加 `resolutionStrategy.failOnNonReproducibleResolution()`（6.1+），等价于 `failOnDynamicVersions()` 加 `failOnChangingVersions()`。与锁定配合可尽早抓出偷偷混入的新动态版本。
- 只排除某个组：`dependencyLocking { ignoredDependencies.add("com.example:*") }`（不接受 `*:*`）。锁定不适用于 source dependency。

### 6.2 依赖验证——`gradle/verification-metadata.xml`

只要存在 `gradle/verification-metadata.xml`，Gradle 每次构建都会校验所有下载产物（jar、POM/Gradle 模块元数据、插件）的校验和，并可选校验 PGP 签名。

```bash
# 初次：以信任当前仓库为前提生成基线
./gradlew --write-verification-metadata sha256,pgp
```

| 项目 | 说明 |
|---|---|
| 校验和 | 支持 `MD5`、`SHA1`、`SHA-256`、`SHA-512`；现代只有 **SHA-256、SHA-512** 安全，SHA-1 有已知碰撞，MD5 不应使用 |
| 签名 | 仅支持 ASCII-armored PGP（`.asc`）。`pgp` 值和受信任密钥要求**完整的 40 位指纹**（短 ID 容易被碰撞） |
| 范围 | **全局**：根项目、所有子项目、`buildSrc` 共用同一文件。included build 自带的 `verification-metadata.xml` 会被**忽略**，以外部构建的文件为准；引入新 included build 后要更新外部元数据 |
| 模式 | `strict`（默认）、`lenient`、`off`，可用 `--dependency-verification lenient` 或 `-Dorg.gradle.dependency.verification=lenient`。本地 lenient、CI strict 是常见组合 |
| 引导注意 | `--write-verification-metadata` 会如实信任当前仓库内容；若已被污染，也会把恶意校验和记下来，因此要**审查生成的文件** |
| sources/javadoc | IDE 自动下载的 `-sources.jar`、`-javadoc.jar` 可用 `<trusted-artifacts>` 正则信任（也就无法发现篡改） |
| 失败报告 | 默认输出摘要和 HTML 报告；CI 可设 `org.gradle.dependency.verification.console=verbose` |
| 本次补丁的性质 | 9.9.2 修复了传递性 snapshot 验证遗漏；9.9.4 的插件 accessor 注入则不是验证能拦的——它只检查你拿到的是否是记录的那个 jar，不判断它是否无害 |

概括来说：**锁定守护“版本”，验证守护“收到文件的完整性与来源”，wrapper 校验和守护“Gradle 本身”。** 三者互补而非替代。

### 6.3 按症状排查

| 症状 | 原因 | 解决 |
|---|---|---|
| `Configuration cache problems found ... cannot serialize object of type 'org.gradle.api.Project'` | 任务字段或动作引用了 `Project` | 把值捕获进带类型的 `Property`/`RegularFileProperty`，注入服务（`FileSystemOperations` 等）；最后手段是 `notCompatibleWithConfigurationCache()` |
| `Index 4 out of bounds for length 3` 之类莫名其妙的错误 | 缓存序列化损坏但只做了最小完整性检查 | 用 `-Dorg.gradle.configuration-cache.integrity-check=true` 定位任务和字段 |
| `Project ':app' cannot access 'Project.version' functionality on another project ':'` | Isolated Projects 跨项目可变访问 | 不要读根项目值，改用 version catalog、convention plugin 或 `gradle.lifecycle.beforeProject` |
| beforeProject 回调报 `Plugin with id 'my.conventions' not found` | 延迟解析的插件不能在回调中应用 | 从 settings convention plugin 注册 `beforeProject`，或在 settings 的 `plugins {}` 中用 `apply false` 提前解析 |
| precompiled script plugin 报 `Unresolved reference: libs` | version catalog accessor 不会为 included build 插件自动生成（#15383，仍未关闭） | 用 `VersionCatalogsExtension` 官方 API，或 `files(libs.javaClass.superclass.protectionDomain.codeSource.location)` 变通 |
| `No matching toolchains found for requested specification: {languageVersion=25}` | 没有 JDK 且未配置下载仓库 | 应用 Foojay resolver 1.0.0，或设置 `org.gradle.java.installations.paths` |
| `OutOfMemoryError: Metaspace` / `Compressed class space` | 守护进程或 Kotlin 守护进程元空间不足 | 分别调大 `-XX:MaxMetaspaceSize`、`-XX:CompressedClassSpaceSize` |
| `OutOfMemoryError: Direct buffer memory` | 堆外直接缓冲超限 | 设置 `-XX:MaxDirectMemorySize`，排查缓冲泄漏 |
| `java.lang.OutOfMemoryError: unable to create native thread` | 线程/进程上限 | 减少 `--max-workers`、`maxParallelForks`，检查 `ulimit -u` 和容器 pids |
| 没有日志的 `exit 137` | cgroup OOM killer | 相对容器/runner 上限削减总内存；没有 JVM OOM 消息是线索 |
| `... which is not part of the dependency lock state` / 锁定不一致 | 有意变更后忘了 `--write-locks`，或直接版本高于锁 | 确认意图后执行 `--write-locks` 或 `--update-locks` |
| `Dependency verification failed for ...` 校验和不匹配 | 新版本、不同来源，或 snapshot 重新发布 | 核对版本与来源后更新元数据；snapshot 用签名验证或 trusted artifact |
| 配置期间出现 `ConcurrentModificationException` | 与 `configuration-cache.parallel=true` 不兼容 | 关闭并行写入，只对兼容构建（如解耦的多项目）开启 |

### 6.4 实战落地 12 项检查清单

1. 把 wrapper 升到 **9.9.4** 并设置 `distributionSha256Sum`；CI 开启 wrapper 校验。
2. 开启 `org.gradle.configuration-cache=true` 并保持 `problems=fail`；给问题任务标 `notCompatibleWithConfigurationCache()`，不依赖警告模式。
3. 开启 `org.gradle.caching=true` 与远程缓存；**只让 main/发布 CI 推送**，PR 和本地只读；按信任边界隔离命名空间。
4. 设置 `org.gradle.parallel=true`，`org.gradle.workers.max` 按 runner 核数调整。
5. 用诊断模式运行 Isolated Projects，把违规清到零，再开启 `org.gradle.isolated-projects=true`。
6. 用一份 `libs.versions.toml` 管理版本、库、bundle 与插件；需要强制的版本用 constraints 或 platform。
7. 用 `build-logic` convention plugin 收拢公共逻辑并移除 `subprojects {}`/`allprojects {}`；设置 `repositoriesMode = RepositoriesMode.FAIL_ON_PROJECT_REPOS`。
8. `build-logic` 内的 `libs` 用官方 `VersionCatalogsExtension` 或团队约定的变通，并跟踪 Issue #15383。
9. 用项目工具链 + Foojay resolver **1.0.0** + `updateDaemonJvm` 固定构建与守护进程 JDK。
10. 按 runner 规格（public 16GB vs private 8GB）把守护进程、Kotlin 守护进程、测试 worker 的内存放在一起做总预算；CI 用 `--no-daemon` 或每个 job 独立的 `GRADLE_USER_HOME`。
11. 提交 `dependencyLocking { lockAllConfigurations() }` + `failOnNonReproducibleResolution()` + `gradle/verification-metadata.xml`（sha256,pgp），并约定更新流程。
12. 配置期不读秘密值与环境变量（用 `providers.credentials`、`environmentVariable`）；不要提交 `.gradle/configuration-cache`。

## 总结

在 Gradle 9.9.4 上缩短构建时间的顺序出奇地简单：用 **Configuration Cache** 跳过配置阶段，用 **Isolated Projects** 并行化配置阶段，用 **Build Cache** 复用任务输出。在此之上，`build-logic` convention plugin 与 Version Catalog 塑造多模块结构，JVM/守护进程内存预算与远程缓存权限保证 CI 稳定，最后是依赖锁定、验证以及升级到打好补丁的 9.9.4——一口气合上 2026 年下半年的 13 个安全公告。

改动顺序不要从最显眼的痛处开始，而要从兼容性地基往上垒：Configuration Cache 兼容 → Isolated Projects 诊断与清理 → 结构（目录、build-logic）→ JVM 与 CI 调优 → 锁定与验证。走完这五步，`./gradlew build` 就不再花时间思考“要重算什么”，而是只重算真正变了的东西。
