---
layout: post
title: "Spring Boot Docker 镜像优化实战：Layered JAR、BuildKit 缓存、AOT 缓存与 Distroless"
summary: "把 Uber JAR 原样 COPY 进镜像，改一行代码也会重建整个依赖层。用 jarmode=tools 切分四层、BuildKit 缓存与密钥挂载、Java 25 AOT 缓存、Distroless 与 jlink，把镜像体积与部署时间一起压下来的顺序。"
image: /img/og/spring-boot-docker-image-optimization-zh.png
image_alt: "Spring Boot Docker 镜像优化实战：Layered JAR、BuildKit 缓存、AOT 缓存与 Distroless"
category: 开发
lang: zh
ref: spring-boot-docker-image-optimization
permalink: /zh/posts/spring-boot-docker-image-optimization/
---

<dl class="facts">
  <div><dt>提取层数</dt><dd>4 层</dd></div>
  <div><dt>AOT 缓存</dt><dd class="long">Java 25+</dd></div>
  <div><dt>构建缓存</dt><dd class="long">BuildKit</dd></div>
  <div><dt>运行用户</dt><dd class="long">nonroot</dd></div>
</dl>

## “镜像 1.1GB，可我改的只有一行”

那是一个周五下午的发布。控制器里改了一个 `if`，提交只有一行。CI 用 40 秒构建完镜像，然后推送仓库用了 2 分钟，三台节点拉取又用了 3 分钟。发布总时间的 80% 花在搬运“没有变化的东西”上。

```text
$ docker images app
REPOSITORY   TAG       SIZE
app          a1b2c3d   1.13GB

$ docker history app:a1b2c3d
IMAGE        CREATED BY                                      SIZE
...          CMD ["java" "-jar" "/app/app.jar"]              0B
...          COPY /app.jar /app/app.jar # buildkit           1.02GB   ← 全在这里
...          ENV LANG=C.UTF-8                                0B
```

一个 1.02GB 的层里，依赖库和我们的代码住在了一起。改一行，这个层的哈希就变，Docker 会把整个 1.02GB 重新写成一个新层。仓库重新接收它早已拥有的几百 MB，节点也要重新下载。所以在缩小镜像之前，第一件要做的事是**把会变的和不会变的分开**。

这篇文章整理六个在生产里真正会卡住人的点。

1. **一行 `COPY app.jar` 把整个依赖集和代码绑在了同一个层里。** 用 `jarmode=tools` 切成四层。
2. **`COPY . .` 把 `.git` 和 `.env` 也塞进了构建上下文。** 用 `.dockerignore` 与 BuildKit 缓存、密钥挂载收拾干净。
3. **把私有仓库密码用 `ARG` 传进去，结果留在了镜像历史里。** 改用密钥挂载。
4. **升到 Java 25 却没开 AOT 缓存，启动时间一点没变。** 满足训练运行的五个条件。
5. **缩到 Alpine 后在高峰期报 `EAI_AGAIN`。** 这是 musl 解析器碰上 `ndots:5`。
6. **用 `jlink` 做出 40MB 运行时，却报 `ClassNotFoundException`。** 有一份容易被忘掉的模块清单。

## 1. 分层按“变更频率”，不按“体积”

### 1.1 官方文档指出的两项代价

Spring Boot 文档用两句话概括了把 Uber JAR 原样放进镜像的问题。

> There's always a certain amount of overhead when running an uber jar without unpacking it, and in a containerized environment this can be noticeable. (Spring Boot, *Efficient Container Images*)

> putting your application's code and all its dependencies in one layer in the Docker image is not optimal （同一文档）

第一项是运行开销：Uber JAR 必须先读内部的 `BOOT-INF/lib/*.jar`，类加载路径多了一层。第二项更麻烦。依赖几个月才变一次，我们的代码一天变好几次。放在同一层里，**变得勤的一侧永远拖着变得慢的一侧**。文档的说法是：把 jar 文件放在应用类之前的层里，Docker 通常只需要改动最底部那一层，其余从缓存中取。

### 1.2 `jarmode=tools`：Spring Boot 3.3 之后的标准做法

Spring Boot 会在 jar 内嵌 `layers.idx`，`tools` 模式把这几个层真正解包出来。

```shell
$ java -Djarmode=tools -jar app.jar list-layers
$ java -Djarmode=tools -jar app.jar extract --layers --destination extracted
```

结果是四个目录，而 **COPY 的顺序就是镜像层的顺序**。

```text
extracted/
├── dependencies/          # 正式发布的依赖（最少变）
├── spring-boot-loader/    # org/springframework/boot/loader
├── snapshot-dependencies/ # -SNAPSHOT 依赖
└── application/           # 我们的类 + 资源 + application.jar（runner）
```

文档定义的顺序一致：`dependencies` → `spring-boot-loader` → `snapshot-dependencies` → `application`。快照排在 `application` 之前，因为它比正式版变得勤，但比我们的代码变得慢。

```dockerfile
FROM eclipse-temurin:25-jdk AS builder
WORKDIR /builder
ARG JAR_FILE=build/libs/app.jar
COPY ${JAR_FILE} application.jar
RUN java -Djarmode=tools -jar application.jar extract --layers --destination extracted

FROM eclipse-temurin:25-jre
WORKDIR /application
COPY --from=builder /builder/extracted/dependencies/ ./
COPY --from=builder /builder/extracted/spring-boot-loader/ ./
COPY --from=builder /builder/extracted/snapshot-dependencies/ ./
COPY --from=builder /builder/extracted/application/ ./
ENTRYPOINT ["java", "-jar", "application.jar"]
```

`application/` 里的 `application.jar` 不是 Uber JAR。按文档的说法，它**只包含应用代码，并引用被解包出来的 jar 文件**。这个结构重要的原因不是体积，而是下一节的 AOT 缓存与 CDS 都以这个布局为前提。

```mermaid
flowchart TB
  S["改一行代码"] --> B["builder 阶段<br/>bootJar"]
  B --> J["application.jar<br/>(uber JAR)"]
  J --> X["jarmode=tools extract --layers"]
  X --> D1["dependencies/<br/>命中缓存"]
  X --> D2["spring-boot-loader/<br/>命中缓存"]
  X --> D3["snapshot-dependencies/<br/>命中缓存"]
  X --> D4["application/<br/>新层"]
  D1 --> R["运行时镜像"]
  D2 --> R
  D3 --> R
  D4 --> R
```

改代码时只有最后一层重建。推到仓库的数据只有几 MB，节点拉取的也只有这么多。

### 1.3 `layertools` 在 Spring Boot 4.1 已被删除

旧文章和博客里留下的 `-Djarmode=layertools` 现在不能用了。`tools` 在 3.3 作为替代进入，`layertools` 被标记为弃用，Spring Boot 4.1 的发布说明写道：

> The deprecated layertools jar mode has been removed in this release. If you were still using it, please move to `tools` that provides the same features (and more). (Spring Boot 4.1 Release Notes)

删除的 issue（spring-boot #48568）以 4.1.0-M1 里程碑关闭，负责人评论说“理想情况应该在 4.0 删掉，但错过了机会”。也就是说 **4.0.x 还能用（有警告），4.1 起直接失败**。这是升级时必须同时看 Dockerfile 的原因之一。

### 1.4 `ENTRYPOINT` 一定要用 exec form

```dockerfile
# PID 1 是 java，SIGTERM 直达 JVM
ENTRYPOINT ["java", "-jar", "application.jar"]

# PID 1 是 sh，SIGTERM 停在 sh，java 继续等
ENTRYPOINT java -jar application.jar
```

shell form 会用 `/bin/sh -c` 包一层，Kubernetes 发来的 SIGTERM 可能传不到子进程。于是容器等满宽限期后被杀，退出码 137（SIGKILL）。完整顺序在 [Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/) 里讲过。

## 2. 构建上下文、缓存挂载与密钥

### 2.1 没有 `.dockerignore`，缓存会一直失效

用 `COPY . .` 拷源码的构建阶段必须有 `.dockerignore`。Docker 依据被拷文件的元数据计算缓存校验和，而 `.git` 每次提交都会改索引，`build/` 每次构建都会变。

```text
# 构建不需要
.git
.github
.idea
*.iml

# 构建产物与缓存
build/
target/
out/
.gradle/
bin/

# 绝对不能进镜像的东西
.env
.env.*
*.pem
*.p12
application-local.yml
docker-compose*.yml
README.md
```

把 `README.md` 放进去的理由不是体积，而是**缓存失效**。改一行文档，它下面的所有层都会重建。`application-local.yml` 里有本地数据库密码，一次 `COPY . .` 就会把它烙进镜像。

### 2.2 缓存挂载：与层缓存分开的存储

层缓存在“指令相同、输入文件也相同”时命中。改动一个依赖，`./gradlew bootJar` 这一层会重跑，但 Gradle 缓存还在时，**下载可以跳过**。这就是 `--mount=type=cache` 的作用。

```dockerfile
# syntax=docker/dockerfile:1.7

FROM eclipse-temurin:25-jdk AS builder
WORKDIR /workspace

# 先只拷依赖定义 → 依赖下载层与源码变更分离
COPY gradlew settings.gradle build.gradle ./
COPY gradle ./gradle
RUN --mount=type=cache,target=/root/.gradle \
    ./gradlew dependencies --no-daemon

COPY src ./src
RUN --mount=type=cache,target=/root/.gradle \
    ./gradlew bootJar -x test --no-daemon
```

用 Maven 就是 `target=/root/.m2` 配 `./mvnw package -DskipTests`。需要安装系统包的镜像，`apt` 要加 `sharing=locked`。

```dockerfile
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends curl
```

`sharing=locked` 让多个并行构建排队使用同一缓存。`apt` 和 `dpkg` 要用锁文件，用默认的 `shared` 在并行构建里会坏。

两点要记住。

- **缓存挂载的内容不会进入镜像层。** 层体积不增加，构建结束挂载就消失。所以不能把构建产物写进挂载里，后面的 `COPY` 找不到它。
- **缓存挂载与构建缓存要分开清理。** `docker build --no-cache` 只忽略层缓存，挂载照旧使用。想验证真正干净的构建，还得看 `docker buildx prune`。

### 2.3 用 `ARG`、`ENV` 传密钥会留在镜像历史里

Docker 文档说得很直接。

> Build arguments and environment variables are inappropriate for passing secrets to your build, because they persist in the final image. (Docker Docs, *Build secrets*)

`ENV` 留在镜像配置里，`ARG` 留在构建历史里。需要私有 Maven 仓库或 GitHub Packages 认证时用密钥挂载。

```dockerfile
# docker build --secret id=gh_token,env=GH_TOKEN .
RUN --mount=type=secret,id=gh_token \
    GH_TOKEN=$(cat /run/secrets/gh_token) \
    ./gradlew bootJar --no-daemon \
      -PgithubPackagesToken="${GH_TOKEN}"
```

挂载只在那条 `RUN` 执行期间以 tmpfs 存在，既不进层也不进构建缓存。但陷阱是**它不参与缓存键**。

> The contents of build secrets are not part of the build cache. Changing the value of a secret doesn't result in cache invalidation. (Docker Docs, *Build cache invalidation*)

BuildKit 维护者解释过，这是有意为之：秘密值本身不能通过哈希泄露。可是令牌换了而这一步仍显示 `CACHED`，就会复用过期的令牌产出的结果。要强制重跑，得用一个**非密钥**的构建参数一起改。

```dockerfile
ARG CACHEBUST=0
RUN --mount=type=secret,id=gh_token ... 
```

```shell
$ docker build --secret id=gh_token,env=GH_TOKEN --build-arg CACHEBUST=$(date +%s) .
```

还有一点。Paketo 文档警告构建时的 `JAVA_TOOL_OPTIONS` 会**原样进入镜像**。不要把代理或信任库密码放进去；只在 AOT 缓存的训练运行里用的值，放到 `TRAINING_RUN_JAVA_TOOL_OPTIONS`。运行期密钥应该在运行期注入（[从 AWS Secrets Manager 不重启重读](/zh/posts/spring-aws-secrets-manager-reload/)）。

## 3. AOT 缓存：训练运行产出什么，以及五个条件

### 3.1 Java 24 的能力，Java 25 的便利

AOT 缓存来自 JEP 483（*Ahead-of-Time Class Loading & Linking*，JDK 24）。把应用跑一次，把加载、解析、链接过的类保存成文件，之后的运行直接读这个文件。JEP 里的数字很有说服力：Spring PetClinic 3.2.0 启动时加载并链接约 21,000 个类，JDK 23 用 4.486 秒，JDK 24 加 AOT 缓存用 2.604 秒，快了约 42%（缓存文件 130MB）。

JDK 24 需要两步：`-XX:AOTMode=record` 再 `-XX:AOTMode=create`。JDK 25 的 JEP 514 把它们压成一行。

```shell
# JDK 24：两步
$ java -XX:AOTMode=record -XX:AOTConfiguration=app.aotconf -Dspring.context.exit=onRefresh -jar app.jar
$ java -XX:AOTMode=create -XX:AOTConfiguration=app.aotconf -XX:AOTCache=app.aot

# JDK 25+：一步（AOTCacheOutput 代你完成 record 与 create）
$ java -XX:AOTCacheOutput=app.aot -Dspring.context.exit=onRefresh -jar app.jar
```

Spring Boot 的 Dockerfile 示例用的是一步写法。而且**Spring Boot 的基准是 Java 25 以上**（“Spring Boot supports the AOT cache for Java 25 and above”）。Spring Framework 文档以 Java 24+ 为基准，但 Boot 的打包文档和 Dockerfile 示例都以 25 为前提，所以**实战基准线按 25 更稳妥**。用 24 就得自己写两步命令，低于 24 则用 CDS。

### 3.2 `-Dspring.context.exit=onRefresh` 做了什么

训练运行必须让应用停在“启动到一半”的状态。`spring.context.exit=onRefresh`（Spring Framework 6.1+）就是干这个的。

> the process can exit automatically once the `ApplicationContext` has refreshed. In this mode, all non-lazy initialized singletons have been instantiated, and `InitializingBean#afterPropertiesSet` callbacks have been invoked; but the lifecycle has not started, and the `ContextRefreshedEvent` has not yet been published. (Spring Framework, *JVM AOT Cache*)

也就是说 Bean 创建和初始化回调都执行，而在 Web 服务器启动、调度器启动、`ContextRefreshedEvent` 处理之前退出。因此大多数应用都能无副作用地结束。

```dockerfile
FROM bellsoft/liberica-openjre-debian:25-cds AS builder
WORKDIR /builder
ARG JAR_FILE=target/*.jar
COPY ${JAR_FILE} application.jar
RUN java -Djarmode=tools -jar application.jar extract --layers --destination extracted

FROM bellsoft/liberica-openjre-debian:25-cds
WORKDIR /application
COPY --from=builder /builder/extracted/dependencies/ ./
COPY --from=builder /builder/extracted/spring-boot-loader/ ./
COPY --from=builder /builder/extracted/snapshot-dependencies/ ./
COPY --from=builder /builder/extracted/application/ ./

# 训练运行 —— 写出缓存文件
RUN java -XX:AOTCacheOutput=app.aot -Dspring.context.exit=onRefresh -jar application.jar

# 生产运行 —— 使用缓存
ENTRYPOINT ["java", "-XX:AOTCache=app.aot", "-jar", "application.jar"]
```

```mermaid
flowchart TB
  A["构建镜像"] --> B["extract --layers<br/>COPY 四个层"]
  B --> C["训练运行<br/>-XX:AOTCacheOutput=app.aot"]
  C --> D{"早期初始化会<br/>连外部服务吗"}
  D -->|"会：Flyway、DB"| E["用专用 profile 阻断<br/>flyway off、元数据 off"]
  D -->|"不会"| F["生成 app.aot"]
  E --> F
  F --> G["打进运行时镜像"]
  G --> H["生产运行<br/>-XX:AOTCache=app.aot"]
```

### 3.3 缓存失效的五个条件

AOT 缓存不是“做出来就自动变快”的文件。Spring Framework 文档列出的条件破一个，它就会**被静默忽略，退回冷启动**，日志也不明显。

- **必须是完全相同的 JVM。** 补丁版本不同都不行。
- **类路径必须是 jar 或 jar 列表。** 避免目录和 `*` 通配符。
- **jar 的时间戳要保留。**
- 使用缓存时，**类路径顺序要和创建时一致**。可以在末尾追加 jar，但那些 jar 不会被缓存。
- 嵌套 jar（原来的 Uber JAR 结构）不行。

`extract --layers` 布局默认满足这些条件，原因就在这里：runner jar 的清单 `Class-Path` 把 `lib/*.jar` **按单个 jar 列出**，而且 jar 之间的路径和时间戳在镜像里固定。Boot 文档也把这个布局称为“AOT cache (and CDS) friendly”。

文档还给了确认缓存是否真的被用到的方法。

```shell
$ java -XX:AOTCache=app.aot -Xlog:class+load:file=aot-cache.log -jar application.jar
$ grep -c "shared objects file" aot-cache.log
```

`source` 为 `shared objects file` 的类就是从缓存来的。这个数字偏少，说明上面某个条件破了。

### 3.4 训练运行想连数据库的时候

`onRefresh` 会执行到 Bean 初始化，而有些 Bean 在这一步就取连接：Flyway 迁移、`DataSource` 健康检查、连接池初始化、JPA 元数据查询都是典型。Spring Boot 文档也承认训练运行可能需要“防止连接远程服务”，并指出“早期的数据库交互”是典型情况。

解法是训练运行专用 profile。

```yaml
# src/main/resources/application-aotcache.yml
spring:
  flyway:
    enabled: false
  jpa:
    properties:
      hibernate:
        boot:
          allow_jdbc_metadata_access: false
  datasource:
    hikari:
      initialization-fail-timeout: -1
```

```dockerfile
RUN java -XX:AOTCacheOutput=app.aot \
    -Dspring.context.exit=onRefresh \
    -Dspring.profiles.active=aotcache \
    -jar application.jar
```

`initialization-fail-timeout: -1` 让连接池连不上数据库也不阻止启动。这个 profile **绝不能在线上生效**，所以名字用 `aotcache`，不要和运维 profile 混在一起。用 Paketo 构建时，把同样的值放进 `TRAINING_RUN_JAVA_TOOL_OPTIONS`。

### 3.5 缓存体积这张账单

缓存不免费。PetClinic 是 130MB，Paketo 博客的例子是 133MB。把基础镜像减掉 40MB 却加上 130MB 缓存，总体反而更大。

所以顺序很重要。

- **问题在部署时间**，AOT 缓存划算。镜像稍大，但节点启动更快，滚动更新更快结束。
- **问题在镜像体积**，分层和基础镜像选择要排在 AOT 缓存之前。
- 两个都需要，就把缓存只放进生产镜像，构建阶段的产物丢掉（多阶段本来就是这样）。

还有一个注意点。JDK 25+ 的 AOT 缓存连方法剖析信息一起存，所以 `onRefresh` 做出来的缓存只优化**启动**。JEP 514 的一步流程在创建缓存时会用与训练运行同样大的堆，因此需要**两倍堆内存**；小 CI runner 上 OOM，拆成两步即可。

### 3.6 Java 24 以下：CDS 路线

```dockerfile
# CDS 训练运行
RUN java -XX:ArchiveClassesAtExit=application.jsa -Dspring.context.exit=onRefresh -jar application.jar
# 运行
ENTRYPOINT ["java", "-XX:SharedArchiveFile=application.jsa", "-jar", "application.jar"]
```

Boot 文档建议 Java 24 以上用 AOT 缓存替代 CDS。CDS 需要 JDK 的基础归档，如果出现 `-XX:ArchiveClassesAtExit is unsupported when the base CDS archive is not loaded`，可能要先 `-Xshare:dump` 生成基础镜像。

### 3.7 Buildpacks：`BP_JVM_AOTCACHE_ENABLED`

不用写 Dockerfile、改用 `bootBuildImage` 的话，一个环境变量就够了。Spring Boot buildpack **从 5.35.0 起**支持 AOT 缓存。

```groovy
tasks.named("bootBuildImage") {
    environment = [
        "BP_JVM_VERSION"          : "25",
        "BP_JVM_AOTCACHE_ENABLED" : "true"
    ]
}
```

- Java 25 以下会**自动回退到 CDS**。
- 想放进事先做好的缓存，用 `BP_JVM_AOTCACHE_PATH` 指定路径。指定了路径却没有文件时，构建失败，不会回退。
- `BP_SPRING_AOT_ENABLED=true`（Spring AOT 处理）与 `TRAINING_RUN_JAVA_TOOL_OPTIONS` **同时**设置时，构建会以“invalid user configuration”失败。AOT 处理过的 Bean 条件分支已固定，训练运行必然尝试连外部服务。

Spring Boot 4.2 把默认 builder 换成 `paketobuildpacks/ubuntu-resolute-builder`（Ubuntu 26.04），并且**不再把 run image 固定到具体版本**。需要可复现的镜像，就同时指定 `builder` 和 `runImage`。同一份发布说明还提到 Spring Cloud Bindings 与 4.2 不兼容，需要 `BP_SPRING_CLOUD_BINDINGS_DISABLED=true`。

## 4. 基础镜像：合适的比最小的好

### 4.1 三个选项的实际差别

| 项目 | Alpine | Distroless | Chainguard (Wolfi) |
|---|---|---|---|
| libc | musl | glibc | glibc |
| shell / 包管理器 | 有（`sh`、`apk`） | 无 | 无（仅 `-dev` 标签） |
| 默认用户 | root | root（另有 `:nonroot` 标签） | nonroot（UID 65532） |
| 调试 | 直接进 shell | `:debug` 标签 | `-dev` 标签 |
| 补丁 | Alpine 发布周期 | Debian 安全补丁 | 每日重建、SBOM |
| 体积（参考） | 约 5MiB（alpine） | static 2MiB，`java25-debian13` 含 JRE | `jre:latest` 压缩 87MB |

只看体积，Alpine 完胜。问题在于 JVM 依赖 libc。

### 4.2 Alpine 的陷阱不是体积，是解析器

Alpine 用 musl libc。musl 的域名解析行为与 glibc 不同，这个差异碰上 Kubernetes 的默认配置就会出故障。Kubernetes 会往每个 Pod 的 `/etc/resolv.conf` 写 `ndots:5` 和搜索域。

```text
nameserver 10.96.0.10
search shop.svc.cluster.local svc.cluster.local cluster.local
options ndots:5
```

`ndots:5` 的意思是：点少于 5 个的名字，**先拼上搜索域**去查询。`api.stripe.com` 只有两个点，于是先试 `api.stripe.com.shop.svc.cluster.local`。再叠加 musl 的差异。

- **遇到非 NXDOMAIN 的失败就中止。** glibc 记下 `SERVFAIL` 或超时后换下一个候选，musl 直接把整次查询以 `EAI_AGAIN` 结束（musl wiki 的“与 glibc 的功能差异”写明了这一点）。
- **只读 `ndots`、`timeout`、`attempts`。** glibc 的 `single-request-reopen`、`rotate`、`use-vc` 在 Alpine 上毫无作用。conntrack 竞态丢掉一个 A/AAAA 查询时，没有绕开选项，只能等满超时。
- **DNS over TCP 回退从 musl 1.2.4（Alpine 3.18）开始。** 更早的镜像里，UDP 装不下的应答直接失败。

症状随运行时不同。JVM 是 `UnknownHostException`，Node 是 `getaddrinfo EAI_AGAIN`。流量低时绝不出现，高峰期 CoreDNS 忙的时候偶尔爆一次。

四种应对。

1. **降低 `ndots`。** 给外部调用多的 Pod 用 `dnsConfig` 设 `ndots: "2"`。
2. **用 FQDN。** 末尾加点（`api.stripe.com.`）会跳过搜索列表，但有些 HTTP 客户端会把点带进 `Host` 头，需要逐个验证。
3. **开 NodeLocal DNSCache**，从根上消掉 conntrack 竞态。
4. **换成 glibc 基础镜像。** 外部调用多的服务，100MB 镜像比 5 秒卡顿便宜。

Alpine 还会在 glibc 专用的 JNI 库上栽跟头。`gcompat` 能解决一部分，但使用原生库的服务（Netty 的部分传输实现、图像处理、加密模块）用 glibc 更稳。反过来说，只做集群内调用、DNS 查询很少的小服务，Alpine 依然合理。

### 4.3 Distroless：没有 shell 意味着什么

```dockerfile
FROM gcr.io/distroless/java25-debian13:nonroot
WORKDIR /app
COPY --from=builder --chown=nonroot:nonroot /builder/extracted/ ./
ENTRYPOINT ["java", "-jar", "application.jar"]
```

Distroless 只保留“应用和它的运行时依赖”。标签有 `latest`、`nonroot`、`debug`、`debug-nonroot`，基于 Debian 13 提供 `java17`、`java21`、`java25`。文档强调了一个限制。

> Note that distroless images by default do not contain a shell. That means the Dockerfile `ENTRYPOINT` command, when defined, must be specified in `vector` form, to avoid the container runtime prefixing with a shell. (distroless README)

没有 shell，`kubectl exec -it ... sh` 也用不了。故障时要进去看，就得另做一个 `:debug` 标签的镜像（带 shell 和 busybox），或者先把日志、指标、剖析这些可观测性准备好。把 `:debug` 当生产默认，Distroless 就失去意义了。

### 4.4 Chainguard：默认 nonroot，标签要订阅

```dockerfile
FROM cgr.dev/chainguard/jre:latest
WORKDIR /app
COPY --from=builder --chown=65532:65532 /builder/extracted/ ./
USER 65532
ENTRYPOINT ["java", "-jar", "application.jar"]
```

Chainguard 的 JRE 镜像基于 Wolfi 的 glibc，默认用户是 nonroot（UID 65532），`WORKDIR` 是 `/app`，`JAVA_HOME` 是 `/usr/lib/jvm/default-jvm`。写死 Temurin 路径的脚本在这里会坏。只有 `-dev` 标签带 shell 和包管理器。

实际会卡住的是许可。`latest` 免费，但**主次版本标签（如 `openjdk-25`）需要订阅**。如果“锁定 Java 25”是硬要求，免费额度下只能用 `latest`，可复现性就得靠 digest 固定。

### 4.5 选择顺序

```mermaid
flowchart TB
  Q["服务需求"] --> A{"glibc 专用 JNI<br/>或原生库"}
  A -->|"是"| B{"故障时要进<br/>shell 看吗"}
  A -->|"否"| C{"外部 DNS<br/>查询频繁吗"}
  C -->|"是"| B
  C -->|"否"| D["Alpine<br/>体积最小"]
  B -->|"否"| E["Distroless<br/>或 Chainguard jre"]
  B -->|"是"| F["Chainguard -dev<br/>或 Debian slim"]
```

| 情况 | 建议 | 理由 |
|---|---|---|
| 外部 API 调用多的常规服务 | Debian slim、Distroless、Chainguard | 避开 musl DNS 陷阱 |
| 只做内部调用的小边车 | Alpine | 体积收益大于风险 |
| 审计要求 SBOM 与补丁历史 | Chainguard | 每日重建、默认 SBOM |
| 无 shell 的最小攻击面 | Distroless `:nonroot` | 去掉包管理器与 shell |
| 体积压到极限 | `jlink` + distroless | 见 4.6 |

### 4.6 用 `jlink` 裁剪时容易漏掉的模块

`jlink` 只打包需要的模块。做得好能做出 40~60MB 的运行时。

```shell
$ jlink \
    --add-modules java.base,java.logging,java.xml,java.sql,java.naming,\
java.management,java.net.http,java.instrument,java.desktop,jdk.crypto.ec,jdk.unsupported \
    --strip-java-debug-attributes \
    --no-man-pages --no-header-files \
    --compress=zip-6 \
    --output /opt/jre
```

这些选项里容易错的地方。

- **`--compress` 从 JDK 21 起用 `zip-[0-9]`。** `zip-0` 不压缩，`zip-9` 压缩最好，而**默认值已经是 `zip-6`**。旧值 `0|1|2` 已弃用并会告警（`2` 等于 `zip-6`）。
- **`--strip-java-debug-attributes` 从 JDK 13 起存在，但手册里没写。** `--strip-debug` 会连原生符号一起剥，后者需要 `objcopy`（Alpine 基础镜像里没有）。只想剥 Java 属性就用 `--strip-java-debug-attributes`。
- **漏掉模块会在启动时炸。** Spring Boot 常见的遗漏是 `java.sql`（JDBC）、`java.naming`（JNDI、LDAP）、`java.management`（JMX、Actuator）、`java.net.http`（`HttpClient`）、`java.instrument`（APM 代理）、`jdk.crypto.ec`（TLS ECDHE）、`java.desktop`（部分 XML 与 bean 工具）、`jdk.unsupported`（使用 `Unsafe` 的库）。

模块清单不要猜，要查。

```shell
$ jdeps --ignore-missing-deps --print-module-deps \
    --multi-release 25 -cp 'lib/*' application.jar
```

不过 `jdeps` 追不全类路径（非模块）依赖。最可靠的做法是**用 jlink 运行时把应用真跑一遍，走到主要 API 和 Actuator 端点**。想用 `jcmd` 抓堆和线程转储，就把 `jdk.jcmd` 一起打进去。

`jlink` 与 AOT 缓存一起用时多一个条件：**训练运行和生产运行必须是同一个运行时镜像**。用 jlink 的 JRE 训练，就得用同一个 JRE 运行，否则缓存不会生效。

## 5. 运行时与 Kubernetes 协同检查

### 5.1 非 root 与只读文件系统

```dockerfile
FROM eclipse-temurin:25-jre
RUN groupadd -g 10001 app && useradd -u 10001 -g app -s /usr/sbin/nologin app
WORKDIR /application
COPY --from=builder --chown=10001:10001 /builder/extracted/ ./
USER 10001
ENTRYPOINT ["java", "-jar", "application.jar"]
```

打开只读根文件系统后，JVM 与 Tomcat 使用的临时路径会成为问题。

```yaml
securityContext:
  runAsNonRoot: true
  runAsUser: 10001
  readOnlyRootFilesystem: true
  allowPrivilegeEscalation: false
  capabilities:
    drop: ["ALL"]
volumeMounts:
  - name: tmp
    mountPath: /tmp
volumes:
  - name: tmp
    emptyDir: {}
```

Tomcat 默认把临时目录当作基础目录。从 Spring Boot 4.1 起，**上下文关闭时会清理这个目录**，所以需要长期保留的路径要用 `server.tomcat.basedir` 指到可写位置。

### 5.2 JVM 参数由部署决定，不由镜像决定

```yaml
env:
  - name: JAVA_TOOL_OPTIONS
    value: >-
      -XX:MaxRAMPercentage=75.0
      -XX:+ExitOnOutOfMemoryError
      -XX:+UseContainerSupport
```

`MaxRAMPercentage` 默认是 25。容器给了 2GiB 而堆只有 512MiB，原因就在这里。资源 limit 与堆的关系、OOMKilled 的识别方法，在 [Kubernetes Probe 与资源限制实战设计](/zh/posts/k8s-probes-and-resources-design/) 里讲过。开了虚拟线程的服务，还要一起看线程数与连接池（[Spring Boot 4 虚拟线程](/zh/posts/spring-boot-4-virtual-threads/)）。

### 5.3 用 digest 固定，而不是标签

```dockerfile
FROM eclipse-temurin:25-jre@sha256:6f2c0a... AS runtime
```

`latest` 和 `25-jre` 随时会变。要可复现的构建就固定 digest，用 Renovate 或 Dependabot 显式更新。用 Buildpacks 的话，4.2 起 run image 不再自动固定，要自己指定 `builder` 与 `runImage`。

### 5.4 发布前确认清单

- [ ] 是否还在用一行 `COPY app.jar` 把依赖和代码放在同一层。
- [ ] 有没有残留 `jarmode=layertools`（4.1 已删除）。
- [ ] `.dockerignore` 是否包含 `.git`、`build/`、`.env`。
- [ ] 依赖下载层是否与源码变更分离（先 COPY 构建文件、加缓存挂载）。
- [ ] 有没有用 `ARG`、`ENV` 传的密钥。用 `docker history` 查过了吗。
- [ ] `ENTRYPOINT` 是 exec form 吗。不加 `docker run --init` 也会立刻响应 SIGTERM 吗。
- [ ] 开了 AOT 缓存的话，`-Xlog:class+load` 里能看到 `shared objects file` 吗。
- [ ] 训练运行是否不连数据库、Flyway 和外部 API（专用 profile）。
- [ ] 镜像以 nonroot 运行吗。开 `readOnlyRootFilesystem` 能启动吗。
- [ ] 基础镜像用 digest 固定了吗。
- [ ] 是否每次发布都记录 `docker images` 体积、**推送时间**和 `Started ... in X seconds`。

## 写在最后

镜像优化不是“做小”，而是**把会变的和不会变的分开**。`jarmode=tools` 的四层、先拉依赖的缓存挂载、只把非密钥放进缓存键的习惯 — 这三件事就足以让一行修改的发布不再搬 1GB。在其上叠 AOT 缓存能压启动时间，叠 `jlink` 与 distroless 能压体积。但每一个都有条件，条件破了就什么也不会发生，而且很安静。

所以先测量。用 `docker history` 看层堆在哪里，在发布日志里数启动时间，用 `-Xlog:class+load` 确认缓存真的被用上。数字不动，问题在条件，不在配置。

相关阅读：[Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/)、[Kubernetes Probe 与资源限制](/zh/posts/k8s-probes-and-resources-design/)、[Spring Boot 4 虚拟线程](/zh/posts/spring-boot-4-virtual-threads/)、[超时与连接池](/zh/posts/timeout-and-connection-pool-design/)，能把容器里 JVM 的另一半补齐。
