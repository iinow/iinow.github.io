---
layout: post
title: "Gradle 9.9 Build Optimization & Multi-Module Design: Configuration Cache, Isolated Projects, build-logic, and CI Tuning"
summary: "A practical guide to Gradle 9.9.4: Configuration Cache vs Build Cache, Isolated Projects, version catalogs, build-logic, CI JVM tuning, and dependency locking."
image: /img/og/gradle-build-optimization-multimodule-design-en.png
image_alt: "Gradle 9.9 Build Optimization & Multi-Module Design: Configuration Cache, Isolated Projects, build-logic, and CI Tuning"
category: Dev
lang: en
ref: gradle-build-optimization-multimodule-design
permalink: /en/posts/gradle-build-optimization-multimodule-design/
---

<dl class="facts">
  <div><dt>Gradle</dt><dd>9.9.4</dd></div>
  <div><dt>Isolated Projects</dt><dd class="long">Incubating · 9.7+</dd></div>
  <div><dt>Configuration Cache</dt><dd class="long">Default in Gradle 10</dd></div>
  <div><dt>Foojay resolver</dt><dd class="long">1.0.0</dd></div>
</dl>

A single `./gradlew build` passes through three phases: initialization (evaluating settings and init scripts), configuration (evaluating every project's build script and computing the task graph), and execution (running tasks). Once a build passes thirty modules and build scripts start weaving plugins and `subprojects {}` blocks together, most of the wall-clock time comes from **the configuration phase** and from **tasks whose caches keep missing**. That is also why CI takes eight minutes when you changed a single line of code.

The Gradle 9.7 to 9.9.4 releases in the second half of 2026 attack exactly this. **Isolated Projects** left experimental and became incubating in 9.7.0 (2026-08-06), **Configuration Cache** is now announced as "enabled by default in Gradle 10", and 9.9.0 (2026-11-06) brought **incremental compilation of Kotlin DSL scripts**, making script recompilation after a `buildSrc` or included-build signature change up to 65% faster. At the same time, thirteen security advisories (two Critical, ten High, one Medium) were published between October 7 and December 10, so upgrading to the latest patch is itself build-security work.

The baseline is **Gradle 9.9.4** (2026-12-10, SHA-256 `b2e9488498a2495d12f499d55c9a16fc48b1961ef051d384e13276e333de9f9b`). On the 8.x line, **8.14.9** (2026-12-10) is the last minor and receives maintenance fixes only until Gradle 10. Chapter 1 covers what changed in 9.7 through 9.9.4 and the security patches; chapter 2 covers Configuration Cache and Build Cache; chapter 3 covers Isolated Projects and how to migrate; chapter 4 covers multi-module structure with version catalogs, `build-logic`, and included builds; chapter 5 covers JVM, daemon, and GitHub Actions tuning; chapter 6 covers dependency locking, verification, and a 12-item checklist. Related reading: [Spring Boot Docker image optimization](/en/posts/spring-boot-docker-image-optimization/), [Spring Boot testing strategy](/en/posts/spring-boot-testing-strategy/), [GitHub Actions CI/CD security and optimization](/en/posts/github-actions-cicd-security-optimization/), [JVM memory and GC tuning](/en/posts/jvm-gc-memory-tuning-design/), [supply chain security (SBOM, Cosign, SLSA)](/en/posts/supply-chain-security-sbom-cosign-slsa-design/), [Spring Boot 4 OpenAPI Gradle plugin](/en/posts/spring-boot-4-openapi-gradle/), and [Spring Modulith modular monolith design](/en/posts/spring-modulith-modular-monolith-design/).

## 1. Gradle 9.7 to 9.9.4: H2 2026 releases and security patches

### 1.1 Release timeline and baseline versions

Why start a build-optimization post with a release timeline? Because defaults and property names around Configuration Cache and Isolated Projects have kept changing across the last three or four minors. Old blog posts and Stack Overflow answers often no longer work as written on 9.9.4.

| Version | Date | Highlights |
|---|---|---|
| 9.7.0 | 2026-08-06 | Isolated Projects moves from experimental to **incubating**. `org.gradle.isolated-projects` and `--isolated-projects` become the canonical names; `org.gradle.unsafe.isolated-projects.*` is deprecated (still an alias). Failing immediately on the first violation becomes the default; diagnostics and dangerously-ignore-problems modes added. `-x`/`--exclude-tasks` supported with Isolated Projects |
| 9.8.0 | 2026-09-24 | **Java 27** supported for the daemon and toolchains. Reuse Maven mirror settings (`org.gradle.mirror.maven.settings=true`). Maven Publish plugin participates in up-to-date checks (`GenerateMavenPom` no longer regenerated unnecessarily). Lazy `destinationDirectory` on `Copy`/`Sync` |
| 9.9.0 | 2026-11-06 | **Incremental compilation of Kotlin DSL scripts** via the Kotlin Build Tools API, up to 65% faster recompilation after `buildSrc` or included-build changes. `--tests` filters now apply to JUnit Platform tests not declared as methods (ArchUnit `@ArchTest`, Spek). `wrapper` task preserves customized properties. Problems API gains 11 root groups (e.g. `Compilation > Java`). Eclipse Buildship supports Isolated Projects. User Manual available as Markdown, plus a new build-security chapter |
| 9.9.1 | 2026-11-10 | Three security fixes: version catalog code injection (Critical 9.3, also fixed in 8.14.7), daemon registry trust (High 8.6), stale registry entries/port squatting (High 7.0) |
| 9.9.2 | 2026-11-19 | Four security fixes: SFTP repositories do not verify host keys (High 8.9), transitive snapshot dependencies skip verification (High 8.8), TestKit predictable temp directory (High 7.0), daemon registry creation race (High 7.0) |
| 9.9.3 | 2026-11-27 | Fix: 9.9.2 fails to start when `GRADLE_USER_HOME` is on an ImDisk RAM disk |
| 9.9.4 | 2026-12-10 | Two security fixes: **code injection in Kotlin DSL plugin accessors (Critical 9.3)**, repository content filter `includeModule` matched as regex (High 8.9; behavior since 8.1). Upgrades Commons Codec 1.23.0, Apache MINA SSHD 2.20.1, dd-plist 1.31 |
| 8.14.9 | 2026-12-10 | Last minor of Gradle 8 (maintenance only). With 9.9.4, fixes all thirteen advisories |

Compatibility is worth stating plainly. Gradle 9.9.4 **runs on Java 17 to 27** (JVM 28+ is not supported yet), embeds Kotlin 2.4.21 (as of 9.9.0), and is tested with Kotlin 2.0.0 through 2.5.0-Beta1. Android Gradle Plugin support spans 9.0 through 9.5.0-alpha10. Java 25, 26, and 27 are supported for both daemon and toolchains from 9.1.0, 9.4.0, and 9.8.0 respectively, so building on a recent JDK makes 9.9.4 the safest choice.

### 1.2 The 9.9.1, 9.9.2, and 9.9.4 security patches

In a December 11, 2026 post, the Gradle team summarized the thirteen advisories published between October 7 and December 10. Gradle 9.9.4 and 8.14.9 fix all thirteen cumulatively. Here are the ones that matter directly to people who write build scripts.

| Advisory | Severity (CVSS v4) | Who is exposed | Fixed in |
|---|---|---|---|
| Code injection in Kotlin DSL plugin accessors | Critical 9.3 | **Precompiled script plugins** in `buildSrc` or an included build applying `kotlin-dsl`. Any jar on the compile classpath could inject code through `implementation-class` in `META-INF/gradle-plugins/*.properties` | 8.14.9, 9.9.4 |
| Code injection in version catalog accessors | Critical 9.3 | Builds importing a published version catalog. A version, coordinate, or plugin ID containing `*/` or `\u` escaped out of the generated Java source | 8.14.7, 9.9.1 |
| `includeModule` regex matching | High 8.9 | Builds filtering a less-trusted repository with `includeModule`. Since 8.1 the arguments were treated as regexes, so the dots in `com.acme.foo` matched any character | 8.14.9, 9.9.4 |
| SFTP repositories do not verify host keys | High 8.9 | Builds declaring an `sftp://` repository | 8.14.8, 9.9.2 |
| Transitive snapshot dependencies skip verification | High 8.8 | Dependency verification with repositories serving snapshots | 8.14.8, 9.9.2 |
| Five daemon advisories (registry trust, port squatting, registry race, pre-auth deserialization, etc.) | High 8.6–7.0 | Shared multi-user build hosts, or running Gradle / opening an untrusted repository in an IDE | 8.14.6–8.14.8, 9.8.1–9.9.2 |

Two lessons stand out. First, **version catalogs and plugin descriptors are data, but they were being treated like code**. Gradle 9.9.1 and 8.14.7 fail the build while loading a catalog whose entries contain `*/` or `\u`, and 9.9.4 and 8.14.9 skip invalid plugin descriptors with a warning.

```text
In version catalog libs, on alias 'example' version '…' contains '*/', which is not allowed
Ignoring 1 plugin descriptor(s) with an invalid plugin id or implementation class in '<path to the jar>'.
```

Second, **dependency verification does not stop this attack**. Verification checks whether you got the jar you recorded, not whether that jar is harmless. The plugin-accessor injection worked with a `compileOnly` or transitive dependency, or even a jar containing no classes. If you suspect a repository you consumed, the advisory includes a forensic recipe.

```bash
grep -rnE 'plugin implemented by \[.*\*/' --include=PluginSpecBuilders.kt .
```

That file lives at `build/generated-sources/kotlin-dsl-external-plugin-spec-builders/PluginSpecBuilders.kt` in the project holding the precompiled script plugins. The advisory also notes that the absence of such traces does not prove no attack happened.

### 1.3 Three build phases and where each optimization acts

A single diagram keeps Configuration Cache, Build Cache, and Isolated Projects straight. **Initialization always runs.** Configuration Cache **skips the configuration phase entirely**. Isolated Projects **parallelizes** that configuration phase across projects. Build Cache **reuses task outputs** in the execution phase.

```mermaid
flowchart TD
  START["gradlew build"] --> INIT["Initialization<br/>evaluate init and settings scripts"]
  INIT --> HIT{"Configuration Cache<br/>entry and inputs match?"}
  HIT -->|"Hit"| LOAD["Load serialized task graph"]
  HIT -->|"Miss"| CONF["Configuration<br/>parallel per project with Isolated Projects"]
  CONF --> STORE["Store and reload the graph<br/>misses still run the load path"]
  STORE --> LOAD
  LOAD --> EXEC["Execution<br/>run tasks"]
  EXEC --> BCHIT{"Build Cache<br/>task inputs match?"}
  BCHIT -->|"Hit"| FROM["FROM-CACHE<br/>reuse previous outputs"]
  BCHIT -->|"Miss"| RUN["Run the task"]
```

One easily missed detail: even on a miss, Gradle reloads the graph from the entry it just wrote and executes against the loaded copy. That "always-load" behavior makes hits and misses share one code path, so serialization bugs surface **on the first build** rather than on a later hit. It also means parallel task execution is available even on a miss.

### 1.4 Upgrading to 9.9.4

Start with the wrapper. Since 9.9.0 the `wrapper` task preserves customized properties in `gradle-wrapper.properties` (distribution type `bin`/`all`, network timeout, retries, paths), so `gradlew wrapper --gradle-version 9.9.4` no longer wipes what you set by hand. The one exception is `distributionUrl`, which is regenerated, so a custom internal mirror host has to be restored manually.

```bash
# From a trusted Gradle installation, pinning the distribution checksum
gradle wrapper --gradle-version 9.9.4 \
  --distribution-type bin \
  --gradle-distribution-sha256-sum=b2e9488498a2495d12f499d55c9a16fc48b1961ef051d384e13276e333de9f9b

./gradlew --version
```

Setting `distributionSha256Sum` in `gradle/wrapper/gradle-wrapper.properties` makes the wrapper verify the distribution it downloads. The official security documentation insists you take that value from `gradle.org/release-checksums` — computing it from the file you just downloaded cannot catch tampering. Wrapper JARs change between releases, so also run wrapper validation in CI; `gradle/actions/setup-gradle` performs it by default since v4 (current latest is v6).

Two things can break right after the upgrade. If you use SFTP repositories, the build fails until the host is listed in your OpenSSH known hosts file (that failure is the fix working). If you use dependency verification together with snapshots, you get verification failures until `verification-metadata.xml` covers those snapshots.

## 2. Configuration Cache and Build Cache: what each one saves

### 2.1 How the two caches differ

They sound alike but act on different phases and data.

| Aspect | Build Cache | Configuration Cache |
|---|---|---|
| What it stores | Task outputs and artifact transform outputs | The result of configuration: task graph, each task's configured state, dependency information |
| Cache key | Each task's declared inputs (sources, classpath, action implementation) | Build logic and environment (build scripts, init scripts, env vars and properties read at configuration time, etc.) |
| Phase skipped | Task execution (reuses earlier outputs) | The entire configuration phase (scripts and plugins are not re-evaluated on a hit) |
| Parallelism | Orthogonal; composes with `--parallel` for cross-project parallelism | Enables parallel task execution, even within one project |
| Where it lives | Local build-cache directory under `GRADLE_USER_HOME`, or a configured remote cache | `.gradle/configuration-cache/` in the build root |
| Default in 9.9.4 | Off (`org.gradle.caching=true` to enable) | Off (`org.gradle.configuration-cache=true` to enable); announced as default in Gradle 10 |

Configuration Cache has been described as the "preferred mode of execution" since Gradle 9.0.0, but it still has limitations: support in some core plugins is partial, builds and plugins must meet its requirements, and **IDE import/sync does not use Configuration Cache yet** (Isolated Projects fills that gap). CI support is still evolving.

### 2.2 How to enable it and the options that matter

| Option | Command line | `gradle.properties` | Notes |
|---|---|---|---|
| Enable | `--configuration-cache` | `org.gradle.configuration-cache=true` | `--no-configuration-cache` to turn off for one run |
| Turn problems into warnings | `--configuration-cache-problems=warn` | `org.gradle.configuration-cache.problems=warn` | Migration and troubleshooting aid. Warning mode stores entries even with problems, so a hit can run against **silently wrong** state. The recommended alternative is `notCompatibleWithConfigurationCache()` on the offending task and keeping the default `fail` |
| Max problems | `-Dorg.gradle.configuration-cache.max-problems=5` | `org.gradle.configuration-cache.max-problems=5` | Default 512. With `problems=fail`, the build stops at the first problem |
| Parallel store | `-Dorg.gradle.configuration-cache.parallel=true` | `org.gradle.configuration-cache.parallel=true` | Incubating. Loading is always parallel; storing is sequential by default. Full benefit needs `--parallel`. `ConcurrentModificationException` is the common symptom of an incompatible build |
| Read-only | `-Dorg.gradle.configuration-cache.read-only=true` | `org.gradle.configuration-cache.read-only=true` | Incubating. For ephemeral CI where the disk does not persist. On a miss it skips serialization, so execution-time violations are not detected |
| Integrity check | `-Dorg.gradle.configuration-cache.integrity-check=true` | `org.gradle.configuration-cache.integrity-check=true` | 8.14+. Troubleshooting only: larger entries and slower cache operations |

The documentation warns strongly about warning mode: it stores cache entries even when problems exist, and on a hit Gradle deserializes possibly incomplete or incorrect state, which can produce silently wrong results or confusing errors. Enabling the `STABLE_CONFIGURATION_CACHE` feature preview (`enableFeaturePreview("STABLE_CONFIGURATION_CACHE")`) surfaces upcoming stricter validation — such as build listener registration — as warnings even before you turn Configuration Cache on.

To invalidate the cache manually, delete `.gradle/configuration-cache`. Gradle checks at most every 24 hours whether entries are still in use, and **automatically removes entries unused for 7 days**.

### 2.3 Hit and miss

At the start of every invocation Gradle builds a cache key from the requested tasks, arguments, and environment, then compares the build's current configuration inputs with the **fingerprint** recorded in the entry (the set of inputs discovered while preparing that entry and their values). If every recorded input still matches, it is a hit; if anything changed or no entry exists, it is a miss. Inputs include `GRADLE_USER_HOME`, the Gradle version, build and init script contents, environment variables, system properties and Gradle properties read at configuration time, `buildSrc` and included-build logic, and files read from the file system.

On a hit, the whole configuration phase is skipped: init scripts, settings script, `buildSrc` build, build scripts and plugins, and task graph calculation. That is why **configuration-time callbacks do not run again on a hit**. `BuildListener`, `Gradle.beforeProject`, `Gradle.afterProject`, and `Gradle.taskGraph.whenReady` are all affected. Logic that must react to task execution belongs in a Build Service registered as an `OperationCompletionListener`.

### 2.4 Why tasks must not reference `Project` at execution time

Configuration Cache serializes task fields and task actions (`@TaskAction`, `doFirst {}`, `doLast {}`). Types that cannot be serialized become "Configuration Cache problems" and fail the build. Three families cause most of them:

- **Live JVM state**: `ClassLoader`, `Thread`, `OutputStream`, `Socket`, and concurrency primitives from `java.util.concurrent` / `java.util.concurrent.locks` (`Lock`, `Semaphore`, `CountDownLatch`, `CyclicBarrier`, ...). `synchronized` blocks cannot synchronize across tasks either (Gradle cannot detect this one automatically). Share state between tasks with shared Build Services.
- **Gradle model types**: `Gradle`, `Settings`, `Project`, `SourceSet`, `Configuration`. Instead of reading `project.version` at execution time, declare the value as a `Property<String>` input.
- **Dependency management types**: use `FileCollection` instead of `Configuration`, `FileTree` instead of `SourceDirectorySet`. Do not reference resolved results (`ResolvedArtifact`, ...) directly; use the `Provider` from `ResolutionResult.getRootComponent()` or `ArtifactCollection.getResolvedArtifacts()`.

A bad pattern and two fixes:

```kotlin
// Bad: doLast references the Project model at execution time
tasks.register("writeVersionStamp") {
    val output = layout.buildDirectory.file("version.txt")
    outputs.file(output)
    doLast {
        output.get().asFile.writeText(project.version.toString())
    }
}

// Good 1: capture lazily through providers.provider {}
tasks.register("writeVersionStamp") {
    val versionProvider = providers.provider { project.version.toString() }
    val output = layout.buildDirectory.file("version.txt")
    outputs.file(output)
    doLast {
        output.get().asFile.writeText(versionProvider.get())
    }
}

// Good 2: a typed task class — you also get up-to-date checking for free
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

A task that calls `project.copy {}` at execution time should inject a service instead. The common ones are `FileSystemOperations`, `ExecOperations`, `ArchiveOperations`, `ObjectFactory`, `ProjectLayout`, and `ProviderFactory`. Everyday substitutions: `project.logger` → `task.logger`, `project.file(path)` → `layout.projectDirectory.file(path)` (captured into a local), `project.exec {}` → `ExecOperations.exec {}`, `project.files()` → `ObjectFactory.fileCollection()`.

One more note for 9.9.4: referencing **custom collection or map subtypes** (for example `class MyList : ArrayList<String>()`) from task fields is deprecated and becomes an error in Gradle 10. Use standard collection types and put extra data in separate, explicitly serialized fields.

### 2.5 The Kotlin DSL script-level variable trap

In Kotlin DSL, top-level `val` and `var` declarations compile to properties of the build script class. Referencing a top-level variable inside a `doLast {}` lambda therefore captures the **build script object**, which is not serializable. This trap is much more common in Kotlin DSL than in Groovy DSL.

```kotlin
val outputFile = layout.buildDirectory.file("output.txt")

tasks.register("produce") {
    outputs.file(outputFile)
    doLast {
        outputFile.get().asFile.writeText("Hello")   // captures the build script object
    }
}

// Fix: shadow it with a local variable inside the task configuration block
tasks.register("produce") {
    val reportFile = layout.buildDirectory.file("report.txt")
    outputs.file(reportFile)
    doLast {
        reportFile.get().asFile.writeText("Hello")
    }
}
```

In Groovy DSL, referencing a project property such as `version` inside `doLast` captures the whole project scope; assign it to a local inside the task block (`val projectVersion = version`). Type widening — an interface-typed variable holding a non-serializable object — has the same root cause.

### 2.6 Build Services, ValueSources, and secrets

The principle behind Configuration-Cache-friendly build logic is simple: do not read the outside world at configuration time; wire values and services declaratively.

- Read environment variables, system properties, and Gradle properties with `providers.environmentVariable()`, `providers.systemProperty()`, and `providers.gradleProperty()`. Dynamic lookups such as `Project.findProperty()` are also Isolated Projects violations.
- Wrap inputs Gradle cannot track — external files, commands, network — in a `ValueSource` so they join the fingerprint.
- Resolve credentials **at execution time** via `providers.credentials(…)` or environment providers. Resolving them at configuration time and storing them in a task input serializes the value into the cache file. The docs note the on-disk cache is encrypted, but "selective exclusion of specific sensitive values is not yet implemented", and advise keeping `.gradle/configuration-cache/` on trusted local disk and out of version control. An encryption key can be supplied via the `GRADLE_ENCRYPTION_KEY` environment variable.
- Replace `taskGraph.afterTask` and `buildFinished` with a Build Service (`OperationCompletionListener`) or a Dataflow Action.

## 3. Isolated Projects: parallel project configuration

### 3.1 Incubating since 9.7

Isolated Projects stops projects from touching each other's mutable state during configuration, which is what makes parallel project configuration safe. 9.7.0 graduated it from experimental to incubating with these rules:

- Enable with `org.gradle.isolated-projects=true` in `gradle.properties` or `--isolated-projects`. IDE sync requires the `gradle.properties` entry.
- Legacy `org.gradle.unsafe.isolated-projects*` names still work as aliases but are deprecated. An explicit `false` from either name disables the feature.
- The build **fails immediately on the first violation**. To collect as many violations as possible in one run, add `org.gradle.isolated-projects.diagnostics=true` (Diagnostics mode).
- To estimate the speed-up before fixing anything, use `org.gradle.isolated-projects.dangerously-ignore-problems=true`. As the name says, this is dangerous: outputs may be incorrect, so do not use it to produce artifacts. Gradle prints a banner at start and end while it is active.
- Configuration Cache compatibility is a prerequisite; enabling Isolated Projects implies the Configuration Cache.

### 3.2 Sequential initialization, parallel project configuration

| Phase | Effect of Isolated Projects |
|---|---|
| Initialization (init scripts, settings) | Still sequential. Already relatively quick |
| Configuration (per-project script compilation and evaluation) | **Parallel**. Sibling projects configure concurrently and scripts compile in parallel. Degree controlled by `org.gradle.workers.max` (default: CPU cores) |
| Work graph discovery | Sequential. Unqualified tasks such as `./gradlew check` can bottleneck here |
| Graph store and load | Store (Configuration Cache) becomes parallel; load was already parallel |
| Execution | No effect |

Forget the "N cores, N times faster" expectation. The docs give the example directly: if configuration is 40% of build time, 40% is the ceiling. On large builds a few percent still translates to minutes. Measure first with `--profile` or a Build Scan.

Current limitations:

- All projects are always configured; Configuration on Demand has no effect.
- A subproject cannot start configuring until all parent projects are done.
- The configuration phase may need more memory because more work runs in parallel.
- **Changes to included builds invalidate all cached results**, even unrelated ones.
- Tooling model caching is local only, with no sharing across user homes or remote caches.
- Isolated Projects violations are reported as Configuration Cache problems.
- Parallel model building in IDEs is automatic in IntelliJ IDEA 2026.1.1+ and Android Studio Electric Eel (2022.1.1)+. Since 9.9.0, Eclipse Buildship can sync builds with Isolated Projects enabled.

### 3.3 What is allowed and what is forbidden

There are four constraint categories. Violations are detected at **runtime** and fail the build.

| Constraint | Direction | Typical example | Mutable state that is restricted |
|---|---|---|---|
| Cross-project access | project → another project | `rootProject.version`, `project(":other").tasks` | `description`, `group`, `version`, `status`, `buildDir`, `tasks`, `dependencies`, `configurations`, `artifacts`, `repositories`, `components`, `plugins`, `extensions`, `ext`, `layout`, `providers`, `objects`, `dependencyFactory` |
| Project-to-build access | project → build | Accessing `gradle.extensions` or calling `apply(plugin = ...)` from a project script | `addListener`, `beforeProject`/`afterProject`/`lifecycle`, `apply`/`plugins`/`pluginManager`, `extensions`, anything on `sharedServices.registrations` other than `findByName` |
| Cross-build access | build → another build | `gradle.parent` | Not fully enforced yet |
| Build-to-project access | build → project | Callbacks capturing build-scoped mutable state | Not fully enforced yet |

Knowing what remains **allowed** also avoids unnecessary refactoring:

- Another project's **immutable** data: `name`, `displayName`, `path`, `buildTreePath`, `depth`, `projectDir`, `buildFile`, `rootDir`. Note that `group` and `version` are mutable and forbidden, as are `buildDir` and `layout`.
- Hierarchy navigation itself: `rootProject`, `parent`, `project(...)`, `childProjects`, the `subprojects()` and `allprojects()` overloads, and `isolated: IsolatedProject`.
- Immutable build data: `gradleVersion`, `gradleUserHomeDir`, `gradleHomeDir`, `buildPath`, `includedBuilds`, `includedBuild(name)`, `providers`, `startParameter`.
- Registering a Build Service via `gradle.sharedServices.registerIfAbsent(...) { parameters { ... } }` is safe. Mutating the parameters outside that block creates shared mutable state and should be avoided.

Implicit lookup of properties and methods in parent projects was deprecated in 9.6.0 and does not happen at all under Isolated Projects. `Project.findProperty()` performs a lenient lookup, so it can silently return a **different value** instead of failing. Enabling `enableFeaturePreview("NO_IMPLICIT_LOOKUP_IN_PARENT_PROJECTS")` aligns the behavior ahead of time.

### 3.4 Migration procedure

The recommended order is: collect violations in Diagnostics mode, refactor by pattern, migrate IDE sync, then the remaining workflows. Strategies are ordered by preference: **convention plugins → state-isolating lifecycle callbacks → `IsolatedProject` → guards as a last resort**.

```mermaid
flowchart TD
  A["Confirm Configuration Cache compatibility first"] --> B["Run the help task in diagnostics mode<br/>collect violations"]
  B --> C{"Violation pattern"}
  C -->|"allprojects · subprojects<br/>configuring other projects"| D["Convert to convention plugins<br/>each project applies its own"]
  C -->|"Reading rootProject values"| E["gradle.lifecycle.beforeProject<br/>or isolated.rootProject"]
  C -->|"Querying another project's state"| F["Use IsolatedProject API<br/>isolatedProject()"]
  D --> G["Turn diagnostics off and set<br/>org.gradle.isolated-projects=true"]
  E --> G
  F --> G
  G --> H["Parallel configuration active<br/>measure gain with a profile"]
```

Diagnostics mode runs project configuration sequentially, stores the cache sequentially, disables per-project model reuse, and ignores Configuration on Demand so it can report **as many violations as possible in one run**. It is slow by design: do not commit it to version control or leave it on. A clean diagnostic run does not guarantee full compatibility either; violations hidden behind lazy task configuration appear when other tasks run.

### 3.5 Convention plugins, then lifecycle callbacks, then IsolatedProject

The most common violation is configuring other projects through `allprojects {}` or `subprojects {}`. The answer is for each project to apply a convention plugin to itself — same effect, no violation.

```kotlin
// settings.gradle.kts — once for the whole build
pluginManagement {
    includeBuild("build-logic")
}
```

When you still need "configure every project in one place", register `gradle.lifecycle.beforeProject` or `afterProject` from the **settings script or a settings convention plugin**. Those actions run in a private, isolated context for each project.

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

Here `isolated.rootProject` is an `IsolatedProject` exposing only safe information. When you need to read another project's data, prefer an `IsolatedProject` obtained via `isolatedProject()` over touching a `Project` directly.

One current limitation bites hard: a `gradle.lifecycle.beforeProject` callback can apply **only plugins already on the project's plugin classpath**. A lazily resolved plugin — a convention plugin from `pluginManagement.includeBuild("build-logic")` or a third-party plugin from a repository — fails with `Plugin with id '...' not found` when applied from the callback. Two workarounds:

1. **Register `beforeProject` from a settings convention plugin (recommended)**: publish both the project convention plugin and a settings convention plugin from `build-logic`; the settings plugin registers `gradle.lifecycle.beforeProject { it.apply(plugin = "my.convention") }`, and `settings.gradle.kts` applies that settings plugin in its `plugins {}` block.
2. **Pre-resolve in the settings `plugins {}` block**: declare `id("my.convention") apply false` so the classpath is exported to every project, then apply it from `beforeProject`.

Plugins in `buildSrc` are built eagerly and their classpath is exported to every project, so the limitation does not apply there. Moving build logic into `buildSrc` just to dodge this limitation is not recommended, though: Gradle best practice favors the `build-logic` composite build over `buildSrc`.

### 3.6 Patterns to remove

| Current code | Problem | Replace with |
|---|---|---|
| Root `subprojects { apply(plugin = "x") }` | Configures other projects — immediate violation | Apply an `x-conventions` plugin from each module's `plugins {}` |
| Module reads `rootProject.version` | Cross-project mutable state | Version catalog, or set it in `gradle.lifecycle.beforeProject` |
| `project(":other").tasks.getByName(...)` | Another project's mutable state | A project dependency (`implementation(project(":other"))`) or an outgoing variant |
| `allprojects { repositories { ... } }` | Cross-project configuration and scattered repositories | `dependencyResolutionManagement { repositoriesMode = RepositoriesMode.FAIL_ON_PROJECT_REPOS }` |
| `gradle.extensions` or `apply(plugin)` from a module script | Project-to-build violation | `gradle.lifecycle.beforeProject` in settings, or a settings plugin |
| Implicit lookup of parent extra properties | Deprecated in 9.6; returns a different value under Isolated Projects | Declare on the current project or use `providers.gradleProperty()` |

## 4. Multi-module structure: version catalogs, build-logic, included builds

### 4.1 Version catalog: `gradle/libs.versions.toml`

`gradle/libs.versions.toml` is auto-imported as the default catalog (`libs`). It has four sections — `[versions]`, `[libraries]`, `[bundles]`, `[plugins]` — and `-`/`_` in aliases become dots in type-safe accessors (`ktor-client-core` → `libs.ktor.client.core`). Example against Spring Boot 4.2.1 (2026-12-17) and Gradle 9.9.4:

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

Catalog facts that are easy to get wrong in practice:

- **Versions are requests, not enforcement.** Conflict resolution, platforms, and constraints can still select another version. Use constraints or a platform to enforce.
- **Coordinates only.** Classifiers, artifact types (`@aar`, `@zip`), excludes, and capabilities cannot be declared in TOML. Wrap at the use site: `variantOf(libs.my.lib) { classifier("linux-x86_64") }`.
- When a BOM aligns versions (as with Spring Boot), leave the version out of `[libraries]` entries and let the platform supply it. Put plugin versions in `[plugins]` and use `alias(libs.plugins.spring.boot) apply false`.
- Since 9.9.1 / 8.14.7, catalog entries containing `*/` or `\u` fail the build (section 1.2).
- A version catalog belongs to the build that defines it. **At the time an included build such as `build-logic` is compiled, Gradle cannot know which catalog will be present where the plugin is applied**, so the `libs` accessor is not generated there automatically. Section 4.3 covers this.

### 4.2 build-logic convention plugins

`build-logic` is a separate Gradle build pulled in by `pluginManagement { includeBuild("build-logic") }`. Layout:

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

The root `settings.gradle.kts` centralizes repositories and forbids per-project repository declarations.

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

`build-logic` is its own build, so it needs its own settings. Point it at the root catalog to reuse it.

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
    // The libs accessor works here, in the build-logic build script
    implementation(libs.spring.boot.gradle.plugin)
}
```

A precompiled script plugin in `src/main/kotlin/<plugin-id>.gradle.kts` gets its ID from the file name (`my.spring-boot-conventions.gradle.kts` → `my.spring-boot-conventions`).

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

A module becomes short.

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

### 4.3 Using `libs` inside build-logic: issue #15383 is still open

There is a catch in the example above. `libs` works in `build-logic/build.gradle.kts`, but inside the **precompiled script plugin** (the body of `my.spring-boot-conventions.gradle.kts`), `libs.spring.boot.starter.web` fails with `Unresolved reference: libs`. The catalog is defined by the build that *applies* the plugin, so the build that *compiles* `build-logic` cannot know what catalog will exist at runtime.

That request (gradle/gradle#15383, "Make generated type-safe version catalogs accessors accessible from precompiled script plugins") has been open since 2020-12-01, with 171 comments as of June 2026, and is **still open**. Gradle 9.9.4 does not provide it out of the box. There is an official route and a widely used workaround.

1. **Official route — string API**: `versionCatalogs.named("libs").findLibrary("commons-text").orElseThrow()` via the `VersionCatalogsExtension`. You lose type safety, but it is a supported API.
2. **Common workaround — put the accessor generator on the plugin classpath**: add the following to `build-logic/build.gradle.kts`, then `val libs = the<LibrariesForLibs>()` in the plugin.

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

The workaround depends on Gradle internals (`libs.javaClass.superclass`) and can break on a minor upgrade. My preference is to keep library versions out of convention plugins and let module scripts use `libs.*`; use the official string API or the workaround only when the convention must enforce a dependency version (platforms, BOMs, constraints), and subscribe to issue #15383.

### 4.4 buildSrc vs build-logic vs includeBuild

| Aspect | `buildSrc` | `build-logic` (included build) | General `includeBuild` |
|---|---|---|---|
| How it is picked up | Automatic when present at the root | Explicit: `pluginManagement { includeBuild(...) }` | Explicit: `includeBuild(...)` |
| When it builds | **Eagerly**, before any build script is evaluated | On demand, results cached | On demand, as an independent build |
| Classpath exposure | Automatically to every project | Only to projects that apply it in `plugins {}` | Only to declarations that depend on it |
| Effect of changes | Invalidates configuration and **re-runs all tasks** | Only projects using that plugin | Projects depending on its outputs |
| Count limit | One at the root | Multiple | Multiple |
| Best fit | Very small shared logic, tests | Organization-wide convention plugins | Independent services/libraries in a large monorepo, coexisting stacks |

The docs recommend `build-logic` composite builds over `buildSrc`: included builds are visible in `settings.gradle.kts`, are versioned like dependencies, and have a clearer trust boundary. `buildSrc` compiles and applies automatically, which makes changes spread instantly and also makes it easy to miss in security review.

### 4.5 When not to use build-logic

Convention plugins are not free. Build logic is code and costs compile time, tests, and maintenance. Skip `build-logic` in these cases:

| Situation | Verdict | Alternative |
|---|---|---|
| One or two modules | Overhead exceeds the gain | A single root `build.gradle.kts`, or simple copies |
| The only shared thing is dependency versions | Catalog is enough | `gradle/libs.versions.toml` plus a BOM (platform) |
| The shared code must actually be published | That is product code, not build logic | Publish as a library module/repository |
| One-off special configuration | No reuse benefit | Keep it in that module's script |
| The team cannot maintain Kotlin DSL build logic | The convention becomes a black box | Use public Plugin Portal plugins as-is |
| Projects have very different needs | The convention turns into if-else soup | Split into feature-sized plugins |

My rule of thumb: "the same configuration repeats in three or more modules, and I want to change it in one place". Until then, a catalog and a BOM will carry you.

### 4.6 Incremental monorepo migration with includeBuild

When a repository grows to dozens or hundreds of services and Gradle, Spring Boot, and Kotlin versions diverge, upgrading a single multi-project build at once becomes impractical. Composite builds (`includeBuild`) let **builds on different stacks coexist**: each included build keeps its own `settings.gradle.kts`, its own versions, and its own CI, and the root only composes what it needs.

```kotlin
// Root settings.gradle.kts — shared build logic plus a few services
pluginManagement {
    includeBuild("platform/build-logic")
    repositories { gradlePluginPortal(); mavenCentral() }
}

includeBuild("services/orders")     // own Gradle 9.9.4 and Boot 4.2
includeBuild("services/billing")    // still Gradle 8.14.9 and Boot 3.5, migrating
```

Practical notes:

- Included builds are independent builds, so **verification metadata is not shared**. The outer build's `gradle/verification-metadata.xml` is what applies; an included build's own file is ignored (section 6.2). Including a new build may require adding its artifacts to the outer metadata.
- Under Isolated Projects, **changes in an included build invalidate all cached results**. Frequently changing builds in the root hurt cache efficiency.
- Included-build plugins behave like versioned dependencies, so during migration an old build and a new build can use different versions of the same convention plugin.
- While moving from `buildSrc` to `build-logic`, the two can coexist. Convert one module at a time with `plugins { id(...) }`, then delete `buildSrc` last.

## 5. JVM, daemon, and CI tuning for a 16GB GitHub Actions runner

### 5.1 At least four JVMs are running

Looking at Gradle as one JVM leads to misdiagnosing OOMs. These are separate processes:

| Process | Role | Memory setting | Default (9.9.4) |
|---|---|---|---|
| Gradle client VM | Command-line I/O, connects to the daemon | `GRADLE_OPTS` | Lightweight; rarely touched |
| Gradle Daemon | Orchestrates configuration and execution, runs most build logic | `org.gradle.jvmargs` (gradle.properties) | `-Xmx512m -XX:MaxMetaspaceSize=384m`. Stops after 3 idle hours (`org.gradle.daemon.idletimeout=10800000`) |
| Kotlin Daemon | Compiles Kotlin | `kotlin.daemon.jvmargs`, `kotlin { kotlinDaemonJvmArgs }` | Inherits `-Xmx`, `-XX:MaxMetaspaceSize`, `-XX:ReservedCodeCacheSize` from the Gradle daemon (code cache defaults to 320m). Uses the same JDK as the Gradle daemon. Stops after 2 idle hours without Kotlin compilation |
| Forked Test Worker | Test JVMs for `Test` tasks | `test { maxHeapSize; maxParallelForks; forkEvery }` | `maxHeapSize` null (JVM default heap), `maxParallelForks` 1, `forkEvery` 0 (no limit) |
| Build workers, TestKit, etc. | Worker processes | `org.gradle.workers.max`, `--max-workers` | Number of CPU processors |

`maxParallelForks` cannot exceed `max-workers`, and Gradle also limits the total number of test processes started across all `Test` tasks. `org.gradle.parallel` defaults to `false`; when enabled, up to `org.gradle.workers.max` projects run in parallel. Avoid setting a low non-zero `forkEvery` — it can severely hurt test performance.

### 5.2 GitHub Actions runner specs: public and private differ

The fact most often missed in runner docs is that **the same `ubuntu-latest` label is half the machine in a private repository**.

| Runner label | Public repository | Private repository | SSD |
|---|---|---|---|
| `ubuntu-latest`, `ubuntu-24.04`, `ubuntu-26.04`, `ubuntu-22.04` | 4 vCPU, 16 GB | **2 vCPU, 8 GB** | 14 GB |
| `ubuntu-24.04-arm` and other arm64 | 4 vCPU, 16 GB | 2 vCPU, 8 GB | 14 GB |
| `ubuntu-slim` | 1 vCPU, 5 GB | 1 vCPU, 5 GB | 14 GB |

Public repositories are free and unlimited with 16GB; switching to private — or starting private — means 8GB and 2 cores. That is the main reason JVM settings that pass in a public project suddenly OOM in a private one. `-latest` is a GitHub-managed alias whose OS minor version can change, so pin `ubuntu-24.04` when reproducibility matters.

### 5.3 A 16GB runner memory budget: daemon heap 4GB vs 3GB vs 2.5GB

On a 16GB, 4 vCPU public runner, the daemon heap is far from the whole bill. Daemon metaspace, code cache, direct buffers, thread stacks, the Kotlin daemon, test workers, the OS, and page cache all have to fit in 16GB. The table below is not a fixed answer; it is the trade-off for **starting values** depending on project size. Measure with `--profile`, `jcmd GC.heap_info`, and `VM.native_memory summary` (NMT).

| Gradle daemon `-Xmx` | Benefits | Risks | Fits |
|---|---|---|---|
| 4GB (`-XX:MaxMetaspaceSize=768m`) | Fewer GCs on large task graphs; room for humongous allocations | With Kotlin daemon (2GB) and test workers (2×1GB) the total approaches 10GB — impossible on an 8GB private runner | 100+ modules, mixed Kotlin/Android, large heap dumps |
| 3GB (`-XX:MaxMetaspaceSize=512m`) | Balanced for most server multi-module builds; leaves room for test workers and the Kotlin daemon | GC time may grow on very large graphs | Typical Spring Boot multi-module, 30–80 modules |
| 2.5GB (`-XX:MaxMetaspaceSize=512m`) | Fits an 8GB private runner or 2 vCPU | Full GC risk from humongous allocations; shrink the Kotlin daemon too | 8GB runners, 10–30 modules |
| Default 512m | Do nothing | Frequent metaspace/heap OOM beyond small projects | Tiny projects only |

One sample budget for a 16GB runner (30–60 modules, Kotlin+Java, 2 test forks): OS and page cache ~3GB; Gradle daemon heap 3GB + metaspace 512m + code cache 240m + direct buffers 512m ≈ 4.3GB; Kotlin daemon `-Xmx1536m` + code cache 320m ≈ 2GB; test workers 2×768m ≈ 1.5GB; around 5GB left for page cache and spikes. Keep the sum under 16GB.

```properties
# gradle.properties (shared by CI and local, example for a 16GB public runner)
org.gradle.jvmargs=-Xms512m -Xmx3g -XX:MaxMetaspaceSize=512m -XX:+UseG1GC -Dfile.encoding=UTF-8
kotlin.daemon.jvmargs=-Xmx1536m -XX:ReservedCodeCacheSize=320m
org.gradle.parallel=true
org.gradle.caching=true
org.gradle.configuration-cache=true
org.gradle.workers.max=4
```

A word on G1: it divides the heap into roughly 2048 regions (1–32MB each), and **any object or array at least half the region size** is a humongous object allocated straight into Old Gen. With a 2GB heap the region is 1MB, so any `byte[]` or string buffer over 512KB can become humongous and trigger frequent Full GCs. Shrinking the daemon heap shrinks regions and can create more humongous objects — the reverse of what you want. For deeper GC and memory diagnostics, see [JVM memory and GC tuning](/en/posts/jvm-gc-memory-tuning-design/).

### 5.4 Reading OOM messages and exit codes

Seeing one `OutOfMemoryError` in a CI log and bumping only the daemon heap often fixes the wrong thing. Separate the cause by message and exit code first.

| Symptom | Area | Action |
|---|---|---|
| `java.lang.OutOfMemoryError: Java heap space` | Daemon (or test worker) heap | Raise `-Xmx` or reduce workers. Inspect big objects with `jcmd GC.class_histogram` |
| `... Metaspace` / `... Compressed class space` | Class metadata, plugin loading | Raise `-XX:MaxMetaspaceSize` (daemon and Kotlin daemon separately) |
| `... Direct buffer memory` | Off-heap buffers (NIO, Netty, mapped files) | Set `-XX:MaxDirectMemorySize` (defaults to max heap). Look for per-thread buffer leaks |
| `... unable to create native thread` | Thread stacks / process limits | Reduce `--max-workers` and test forks; check container `pids` and `ulimit -u` |
| Process exits **137** with no log | cgroup OOM killer (SIGKILL = 128+9) | Reduce the total of daemon + workers + tests relative to the container limit. No JVM OOM message is the tell |
| `GC overhead limit exceeded` | Heap nearly full, GC consuming most time | Raise the heap or split the build; shrinking makes it worse |

### 5.5 CI workflow example

Below, PR builds only **read** from the cache and only `main` builds **write**. `gradle/actions/setup-gradle` v6 handles Gradle User Home caching and wrapper validation (on by default). The action's own default already sets `cache-read-only: true` on non-default branches; the explicit condition documents the intent.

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
          # PR and fork builds restore build state but never save it
          cache-read-only: ${{ github.ref != 'refs/heads/main' }}
          # Wrapper JAR checksum validation (default true since v4)
          validate-wrappers: true
      - name: Build
        env:
          # Encryption key for the Configuration Cache file (optional but safer)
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

Uploading test reports only on failure keeps artifact size and disk use down. The runner SSD is 14GB and the VM is discarded when the job ends.

### 5.6 Remote Build Cache security

The "Securing the Build Tool" chapter new in the Gradle 9.9.0 User Manual defines it this way: **the remote build cache stores task outputs keyed by task inputs, so an attacker who can write to it can inject arbitrary bytes as the "output" of a compile, package, or test task on every build that requests it.** Write access to the remote cache is code execution. Gradle's Build Cache does not sign or verify cache entries; trust rests entirely on the **write-side ACL**.

```mermaid
flowchart TD
  PR["PR · fork builds<br/>untrusted code"] -->|"Read only"| CACHE[("Remote Build Cache")]
  MAIN["main merge · release builds<br/>trusted authors"] -->|"Read and write"| CACHE
  DEV["Developer local builds"] -->|"Read only"| CACHE
  CACHE --> RULE["Write access equals code execution<br/>HTTPS · auth · separate namespaces"]
```

Four guidelines:

1. **Restrict push to trusted builds**: typically release or main-branch CI only. Developer builds and PR CI are pull-only. A blanket `isPush = System.getenv().containsKey("CI")` turns PR CI into a writer too.
2. **Require authentication**: `HttpBuildCache` supports HTTP Basic credentials. Do not leave anonymous read/write open.
3. **Serve over HTTPS**: HTTP is a downgrade.
4. **Separate namespaces**: production builds and untrusted-branch builds must not share a cache namespace. A fork PR writing an entry that a release build later reads is the classic cache poisoning path.

On Develocity, **Trusted Artifact Isolation** (2026.4 docs) closes that path: it splits each cache key into trusted and untrusted entries, lets only trusted workloads write trusted, and lets release builds read trusted only. It is off by default and applies only to OIDC workload identity credentials. For configuration cache, the file is encrypted on disk, but selective exclusion of sensitive values is not implemented, so never capture credentials at configuration time — resolve them at execution time via `providers.credentials(…)`. Daemons are keyed by JVM args, Java version, and Gradle version; after building an untrusted project, stop the daemon with `./gradlew --stop`, or on CI use `--no-daemon` or a private `GRADLE_USER_HOME` per job.

### 5.7 Toolchains, Foojay, and daemon JVM criteria

There are three layers to pinning the JDK your build uses.

- **Project toolchain**: `java { toolchain { languageVersion = JavaLanguageVersion.of(25) } }` pins the compile and test JDK. Gradle auto-detects installed JDKs (`org.gradle.java.installations.auto-detect=true`) and auto-downloads when missing (`auto-download=true`), which warns if no download repository is configured. The official **Foojay resolver convention** plugin is at **1.0.0** (May 2025; requires Java 17+ and Gradle 7.6+).

```kotlin
// settings.gradle.kts
plugins {
    id("org.gradle.toolchains.foojay-resolver-convention") version "1.0.0"
}
```

- **Daemon JVM criteria**: `./gradlew updateDaemonJvm --jvm-version=25` writes `gradle/gradle-daemon-jvm.properties`, which you commit. Like the wrapper it pins the daemon JVM and takes precedence over `JAVA_HOME` and `org.gradle.java.home`. It requires toolchain download repositories (Foojay) to be configured.
- **Wrapper**: Gradle 9.9.4 plus `distributionSha256Sum` from section 1.4.

Java 27 is supported for daemon and toolchains since 9.8.0, so you can compile with a recent JDK while running Gradle itself on Java 25 LTS. Separating the toolchain language version from the Gradle runtime JVM keeps JDK upgrades from being tied to Gradle upgrades.

## 6. Dependency locking, verification, and reproducible builds

### 6.1 Dependency locking

Dynamic versions (`1.+`, `[1.0,2.0)`) resolve differently depending on when you build. Dependency locking records resolved versions in `gradle.lockfile` and forces the same result on later builds.

```kotlin
// Root build.gradle.kts (or a convention plugin)
dependencyLocking {
    lockAllConfigurations()
    // lockMode = LockMode.STRICT  // optional
}
```

```bash
./gradlew dependencies --write-locks                 # create or update lock state
./gradlew dependencies --update-locks org.apache.commons:commons-lang3,org.slf4j:slf4j-api
```

- The lock file lives at each project root as `gradle.lockfile` (`buildscript-gradle.lockfile` for buildscript classpaths) and is committed to version control. `lockAllConfigurations()` locks project configurations but not the buildscript classpath; add `buildscript { configurations.classpath { resolutionStrategy.activateDependencyLocking() } }` to lock plugin versions too.
- Locking injects `strictly` constraints during resolution. If the version you declare directly is **higher** than the lock, the build fails on a conflict (a require at or below the lock resolves to the locked version). When "the lock file is stale and breaks the build", this is the mechanism.
- `LockMode`: **default** fails on mismatch, missing resolved modules, or extra modules. **`STRICT`** additionally fails if a locked configuration has no lock state at all. **`LENIENT`** only pins dynamic versions and tolerates adding/removing dependencies or a shifting transitive version — useful for testing nightly or snapshot builds.
- **Locking is meaningless for changing versions such as `-SNAPSHOT`**: the coordinates stay the same while the content changes. Gradle warns when persisting lock state if changing dependencies appear. Before 9.9.2, transitive snapshot dependencies also skipped dependency verification (High, section 1.2).
- To enforce reproducibility without locking, add `resolutionStrategy.failOnNonReproducibleResolution()` (6.1+), equivalent to `failOnDynamicVersions()` plus `failOnChangingVersions()`. Paired with locking, it catches new dynamic versions early.
- To exclude a group from locking: `dependencyLocking { ignoredDependencies.add("com.example:*") }` (`*:*` is rejected). Locking does not apply to source dependencies.

### 6.2 Dependency verification: `gradle/verification-metadata.xml`

Once `gradle/verification-metadata.xml` exists, Gradle verifies checksums, and optionally PGP signatures, for every downloaded artifact — jars, POM/Gradle module metadata, and plugins.

```bash
# Baseline: trusts whatever your repositories currently serve
./gradlew --write-verification-metadata sha256,pgp
```

| Aspect | Detail |
|---|---|
| Checksums | `MD5`, `SHA1`, `SHA-256`, `SHA-512` supported. Only **SHA-256 and SHA-512** are safe today; SHA-1 has known collisions and MD5 should not be used |
| Signatures | Only ASCII-armored PGP (`.asc`). `pgp` values and trusted keys require **full 40-character fingerprints** (short IDs are trivially collidable) |
| Scope | **Global**: one file applies to the root, all subprojects, and `buildSrc`. If an included build ships its own `verification-metadata.xml`, it is **ignored** and the outer build's file applies. Adding an included build may require updating the outer metadata |
| Modes | `strict` (default), `lenient`, `off` via `--dependency-verification lenient` or `-Dorg.gradle.dependency.verification=lenient`. Lenient locally and strict on CI is a common split |
| Bootstrap caveat | `--write-verification-metadata` trusts the repositories as they are. A compromised dependency gets recorded, so **review the generated file** |
| Sources and javadocs | `<trusted-artifacts>` regexes can auto-trust `-sources.jar` and `-javadoc.jar` that IDEs fetch (at the cost of not detecting tampering) |
| Failure reporting | Summary plus an HTML report by default; `org.gradle.dependency.verification.console=verbose` for CI logs |
| Recent patches | 9.9.2 fixed transitive snapshot verification skipping. 9.9.4's plugin accessor injection is not stopped by verification: it checks the jar you recorded, not whether it is harmless |

In short: **locking protects versions, verification protects integrity and provenance of the files you receive, and the wrapper checksum protects Gradle itself.** They complement rather than replace each other.

### 6.3 Troubleshooting by symptom

| Symptom | Cause | Fix |
|---|---|---|
| `Configuration cache problems found ... cannot serialize object of type 'org.gradle.api.Project'` | Task field or action references `Project` | Capture values into typed `Property`/`RegularFileProperty`, inject services (`FileSystemOperations`, ...). Last resort: `notCompatibleWithConfigurationCache()` |
| Unexplained errors such as `Index 4 out of bounds for length 3` | Corrupted cache serialization with minimal checks | Run with `-Dorg.gradle.configuration-cache.integrity-check=true` to name the task and field |
| `Project ':app' cannot access 'Project.version' functionality on another project ':'` | Isolated Projects cross-project mutable access | Stop reading root values; use the version catalog, a convention plugin, or `gradle.lifecycle.beforeProject` |
| `Plugin with id 'my.conventions' not found` in a beforeProject callback | Lazily resolved plugins cannot be applied from callbacks | Register `beforeProject` from a settings convention plugin, or pre-resolve with `apply false` in settings `plugins {}` |
| `Unresolved reference: libs` in a precompiled script plugin | Catalog accessors are not generated for included-build plugins (#15383, still open) | Use `VersionCatalogsExtension`, or the `files(libs.javaClass.superclass.protectionDomain.codeSource.location)` workaround |
| `No matching toolchains found for requested specification: {languageVersion=25}` | No JDK and no download repository | Apply Foojay resolver 1.0.0, or set `org.gradle.java.installations.paths` |
| `OutOfMemoryError: Metaspace` / `Compressed class space` | Daemon or Kotlin daemon metaspace | Raise `-XX:MaxMetaspaceSize` / `-XX:CompressedClassSpaceSize` on each |
| `OutOfMemoryError: Direct buffer memory` | Off-heap direct buffers | Set `-XX:MaxDirectMemorySize`; check for buffer leaks |
| `java.lang.OutOfMemoryError: unable to create native thread` | Thread/process limits | Lower `--max-workers` and `maxParallelForks`; check `ulimit -u` and container pids |
| `exit 137` with no log | cgroup OOM killer | Reduce total memory against the container/runner limit. No JVM OOM message is the clue |
| `... which is not part of the dependency lock state` / lock mismatch | Forgot `--write-locks` after an intended change, or a direct version above the lock | `--write-locks` or `--update-locks` after confirming the change |
| `Dependency verification failed for ...` checksum mismatch | New version or source, or a re-published snapshot | Review version and source, then update metadata. For snapshots use signatures or trusted artifacts |
| `ConcurrentModificationException` during configuration | Build incompatible with `configuration-cache.parallel=true` | Turn off parallel store; enable only for compatible (e.g. decoupled multi-project) builds |

### 6.4 A 12-item checklist

1. Upgrade the wrapper to **9.9.4** and set `distributionSha256Sum`. Run wrapper validation in CI.
2. Enable `org.gradle.configuration-cache=true` and keep `problems=fail`. Mark offending tasks with `notCompatibleWithConfigurationCache()` instead of relying on warn mode.
3. Enable `org.gradle.caching=true` and a remote cache. **Push from main/release CI only**; PRs and local builds are read-only. Separate namespaces per trust boundary.
4. Set `org.gradle.parallel=true` and size `org.gradle.workers.max` to the runner cores.
5. Run Isolated Projects in diagnostics mode, drive violations to zero, then set `org.gradle.isolated-projects=true`.
6. Manage versions, libraries, bundles, and plugins in one `libs.versions.toml`. Enforce versions with constraints or platforms.
7. Move shared logic into `build-logic` convention plugins and remove `subprojects {}`/`allprojects {}`. Set `repositoriesMode = RepositoriesMode.FAIL_ON_PROJECT_REPOS`.
8. Inside `build-logic`, use the official `VersionCatalogsExtension` or an agreed workaround for `libs`, and track issue #15383.
9. Pin the build and daemon JDK with project toolchains, Foojay resolver **1.0.0**, and `updateDaemonJvm`.
10. Budget daemon, Kotlin daemon, and test worker memory together against the runner spec (public 16GB vs private 8GB). On CI use `--no-daemon` or a per-job `GRADLE_USER_HOME`.
11. Commit `dependencyLocking { lockAllConfigurations() }` + `failOnNonReproducibleResolution()` + `gradle/verification-metadata.xml` (sha256,pgp) and agree on the update procedure.
12. Never read secrets or the environment at configuration time (`providers.credentials`, `environmentVariable`). Never commit `.gradle/configuration-cache`.

## Summary

The order that cuts Gradle 9.9.4 build time is surprisingly simple. Skip configuration with **Configuration Cache**, parallelize configuration with **Isolated Projects**, and reuse task outputs with **Build Cache**. On top of that, `build-logic` convention plugins and version catalogs give the multi-module build its shape, while JVM/daemon memory budgets and remote cache permissions keep CI stable. Finally, dependency locking and verification plus upgrading to the patched 9.9.4 close all thirteen security advisories from H2 2026 in one step.

Build the changes from the compatibility floor up, not from the most visible pain: Configuration Cache compatibility → Isolated Projects diagnostics and cleanup → structure (catalog, build-logic) → JVM and CI tuning → locking and verification. After those five steps, `./gradlew build` stops spending time deciding what to recompute and spends it only recomputing what changed.
