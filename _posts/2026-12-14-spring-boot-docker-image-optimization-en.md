---
layout: post
title: "Spring Boot Docker Image Optimization: Layered JARs, BuildKit Cache, AOT Cache, and Distroless"
summary: "Copying the uber JAR rebuilds the whole dependency layer for a one-line fix. Use jarmode=tools layers, BuildKit cache, Java 25 AOT Cache, distroless, jlink."
image: /img/og/spring-boot-docker-image-optimization-en.png
image_alt: "Spring Boot Docker Image Optimization: Layered JARs, BuildKit Cache, AOT Cache, and Distroless"
category: Dev
lang: en
ref: spring-boot-docker-image-optimization
permalink: /en/posts/spring-boot-docker-image-optimization/
---

<dl class="facts">
  <div><dt>Layers</dt><dd>4</dd></div>
  <div><dt>AOT Cache</dt><dd class="long">Java 25+</dd></div>
  <div><dt>Build cache</dt><dd class="long">BuildKit</dd></div>
  <div><dt>Runtime user</dt><dd class="long">nonroot</dd></div>
</dl>

## "The image is 1.1GB, and I changed one line"

It was a Friday afternoon deploy. I changed one `if` in a controller; the commit was a single line. CI built the image in 40 seconds, then spent two minutes pushing it to the registry and three more minutes while three nodes pulled it. Eighty percent of the deploy time went into moving things that had not changed.

```text
$ docker images app
REPOSITORY   TAG       SIZE
app          a1b2c3d   1.13GB

$ docker history app:a1b2c3d
IMAGE        CREATED BY                                      SIZE
...          CMD ["java" "-jar" "/app/app.jar"]              0B
...          COPY /app.jar /app/app.jar # buildkit           1.02GB   ← all of it here
...          ENV LANG=C.UTF-8                                0B
```

One 1.02GB layer holds dependencies and our code together. Change a line and that layer's hash changes, so Docker writes the whole 1.02GB as a new layer. The registry re-receives hundreds of megabytes it already had; the nodes download them again. Before shrinking the image, the first job is **separating what changes from what does not.**

This post covers six things that actually bite in production.

1. **`COPY app.jar` bound the entire dependency set to our code in one layer.** Split it into four layers with `jarmode=tools`.
2. **`COPY . .` pushed `.git` and `.env` into the build context.** Fix it with `.dockerignore` and BuildKit cache and secret mounts.
3. **A private repository password passed as `ARG` stayed in the image history.** Move it to a secret mount.
4. **We upgraded to Java 25 but left AOT Cache off, so startup time did not move.** Satisfy the five conditions for the training run.
5. **We shrank to Alpine and got `EAI_AGAIN` at peak.** That is the musl resolver meeting `ndots:5`.
6. **A 40MB `jlink` runtime threw `ClassNotFoundException`.** There is a list of modules people forget.

## 1. Split layers by change frequency, not by size

### 1.1 Two costs the official docs name

The Spring Boot docs state the problem of shipping an uber JAR as-is in two sentences.

> There's always a certain amount of overhead when running an uber jar without unpacking it, and in a containerized environment this can be noticeable. (Spring Boot, *Efficient Container Images*)

> putting your application's code and all its dependencies in one layer in the Docker image is not optimal (same document)

The first is runtime overhead: an uber JAR has to read the nested `BOOT-INF/lib/*.jar`, adding a layer to the class loading path. The second matters more. Dependencies change a few times a year; our code changes several times a day. Put them in one layer and **the frequent side always drags the rare side along.** As the docs put it, if jar files sit in a layer before the application classes, "Docker often only needs to change the very bottom layer and can pick others up from its cache."

### 1.2 `jarmode=tools`: the standard since Spring Boot 3.3

Spring Boot embeds a `layers.idx` in the jar, and `tools` mode unpacks those layers physically.

```shell
$ java -Djarmode=tools -jar app.jar list-layers
$ java -Djarmode=tools -jar app.jar extract --layers --destination extracted
```

The result is four directories, and **the COPY order is the image layer order**.

```text
extracted/
├── dependencies/          # regular released dependencies (changes least)
├── spring-boot-loader/    # org/springframework/boot/loader
├── snapshot-dependencies/ # -SNAPSHOT dependencies
└── application/           # our classes + resources + application.jar (runner)
```

The docs define the same order: `dependencies` → `spring-boot-loader` → `snapshot-dependencies` → `application`. Snapshots precede `application` because they change more often than releases but less often than our code.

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

`application.jar` inside `application/` is not an uber JAR. In the docs' words, it **"only contains application code and references to the extracted jar files."** That structure matters not because of size but because the AOT Cache and CDS in the next section build on this layout.

```mermaid
flowchart TB
  S["one-line code change"] --> B["builder stage<br/>bootJar"]
  B --> J["application.jar<br/>(uber JAR)"]
  J --> X["jarmode=tools extract --layers"]
  X --> D1["dependencies/<br/>cache hit"]
  X --> D2["spring-boot-loader/<br/>cache hit"]
  X --> D3["snapshot-dependencies/<br/>cache hit"]
  X --> D4["application/<br/>new layer"]
  D1 --> R["runtime image"]
  D2 --> R
  D3 --> R
  D4 --> R
```

Change code and only the last layer is rebuilt. What the registry receives is a few megabytes, and the nodes pull that much.

### 1.3 `layertools` is gone in Spring Boot 4.1

The `-Djarmode=layertools` you will find in older posts and blog entries is no longer usable. `tools` replaced it in 3.3, `layertools` was deprecated, and the Spring Boot 4.1 release notes say:

> The deprecated layertools jar mode has been removed in this release. If you were still using it, please move to `tools` that provides the same features (and more). (Spring Boot 4.1 Release Notes)

The removal issue (spring-boot #48568) closed against milestone 4.1.0-M1, and the maintainer commented, "Ideally we would have removed `layertools` in 4.0 but missed the opportunity to do so." So **4.0.x still works with a warning, and 4.1 fails.** That is one more reason to look at the Dockerfile during an upgrade.

### 1.4 Always use the exec form of `ENTRYPOINT`

```dockerfile
# PID 1 is java. SIGTERM reaches the JVM directly.
ENTRYPOINT ["java", "-jar", "application.jar"]

# PID 1 is sh. SIGTERM stops at sh and java keeps waiting.
ENTRYPOINT java -jar application.jar
```

The shell form wraps the command in `/bin/sh -c`, so a SIGTERM from Kubernetes may never reach the child. The container then waits out the grace period and dies with SIGKILL (exit 137). [Graceful Shutdown in practice](/en/posts/graceful-shutdown-design/) walks through the full sequence.

## 2. Build context, cache mounts, and secrets

### 2.1 Without `.dockerignore`, the cache keeps breaking

A build stage that copies sources with `COPY . .` needs a `.dockerignore`. Docker computes the cache checksum from the metadata of the copied files, and `.git` changes its index on every commit while `build/` changes on every build.

```text
# not needed for the build
.git
.github
.idea
*.iml

# build output and caches
build/
target/
out/
.gradle/
bin/

# must never end up in the image
.env
.env.*
*.pem
*.p12
application-local.yml
docker-compose*.yml
README.md
```

`README.md` is there for **cache invalidation**, not size. One line of documentation edited rebuilds every layer below it. `application-local.yml` holds local database passwords, and a single `COPY . .` bakes them into the image.

### 2.2 Cache mounts: storage separate from the layer cache

The layer cache hits when "the instruction is identical and the input files are identical." Change one dependency and the `./gradlew bootJar` layer runs again — but with the Gradle cache still present, **the download is skipped.** That is what `--mount=type=cache` does.

```dockerfile
# syntax=docker/dockerfile:1.7

FROM eclipse-temurin:25-jdk AS builder
WORKDIR /workspace

# copy only the dependency definition first → separate dependency download from source changes
COPY gradlew settings.gradle build.gradle ./
COPY gradle ./gradle
RUN --mount=type=cache,target=/root/.gradle \
    ./gradlew dependencies --no-daemon

COPY src ./src
RUN --mount=type=cache,target=/root/.gradle \
    ./gradlew bootJar -x test --no-daemon
```

With Maven, target `/root/.m2` and run `./mvnw package -DskipTests`. For images that install packages, `apt` needs `sharing=locked`.

```dockerfile
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends curl
```

`sharing=locked` lets only one build use the cache at a time. `apt` and `dpkg` take lock files, so with `shared` (the default) parallel builds break.

Two things to remember.

- **Cache mount contents never enter an image layer.** Layer size does not grow, and the mount disappears when the build ends. So never write build artifacts into a mount — the next `COPY` will not find them.
- **Cache mounts are pruned separately from the build cache.** `docker build --no-cache` ignores layers but still uses the mounts. To verify a truly clean build, look at `docker buildx prune` too.

### 2.3 Secrets passed as `ARG` or `ENV` stay in the image history

The Docker docs are blunt about this.

> Build arguments and environment variables are inappropriate for passing secrets to your build, because they persist in the final image. (Docker Docs, *Build secrets*)

`ENV` stays in the image config, and `ARG` stays in the build history. If you need a private Maven repository or GitHub Packages authentication, use a secret mount.

```dockerfile
# docker build --secret id=gh_token,env=GH_TOKEN .
RUN --mount=type=secret,id=gh_token \
    GH_TOKEN=$(cat /run/secrets/gh_token) \
    ./gradlew bootJar --no-daemon \
      -PgithubPackagesToken="${GH_TOKEN}"
```

The mount is attached as tmpfs only while that `RUN` executes, and it lands in neither the image layer nor the build cache. The trap is that **it is not part of the cache key.**

> The contents of build secrets are not part of the build cache. Changing the value of a secret doesn't result in cache invalidation. (Docker Docs, *Build cache invalidation*)

As the BuildKit maintainers explain, this is intentional — a secret value must not leak through a hash. But if a token rotates and the step still shows `CACHED`, an artifact built with the expired token is reused. To force it to run, break the cache with a **non-secret** build argument.

```dockerfile
ARG CACHEBUST=0
RUN --mount=type=secret,id=gh_token ... 
```

```shell
$ docker build --secret id=gh_token,env=GH_TOKEN --build-arg CACHEBUST=$(date +%s) .
```

One more. The Paketo docs warn that a build-time `JAVA_TOOL_OPTIONS` **ends up in the image**. Do not put proxy or truststore passwords there; if a value is only for the AOT Cache training run, put it in `TRAINING_RUN_JAVA_TOOL_OPTIONS`. Runtime secrets belong at run time, not in the image ([reloading secrets from AWS Secrets Manager without a restart](/en/posts/spring-aws-secrets-manager-reload/)).

## 3. AOT Cache: what the training run produces, and its five conditions

### 3.1 A Java 24 feature, a Java 25 convenience

AOT Cache arrived with JEP 483 (*Ahead-of-Time Class Loading & Linking*, JDK 24). Run the application once, save the loaded, parsed and linked classes to a file, and load that file on subsequent runs. The JEP's numbers are striking: Spring PetClinic 3.2.0 loads and links about 21,000 classes at startup, taking 4.486 seconds on JDK 23 and 2.604 seconds on JDK 24 with an AOT cache — about 42% faster, with a 130MB cache file.

JDK 24 required two steps, `-XX:AOTMode=record` then `-XX:AOTMode=create`. JDK 25's JEP 514 collapsed them into one line.

```shell
# JDK 24: two steps
$ java -XX:AOTMode=record -XX:AOTConfiguration=app.aotconf -Dspring.context.exit=onRefresh -jar app.jar
$ java -XX:AOTMode=create -XX:AOTConfiguration=app.aotconf -XX:AOTCache=app.aot

# JDK 25+: one step (AOTCacheOutput does record and create for you)
$ java -XX:AOTCacheOutput=app.aot -Dspring.context.exit=onRefresh -jar app.jar
```

The Spring Boot Dockerfile examples use the one-step form. And **Spring Boot's baseline for AOT Cache is Java 25** ("Spring Boot supports the AOT cache for Java 25 and above"). Spring Framework documents it from Java 24+, but since Boot's packaging docs and Dockerfile examples assume 25, **treat 25 as the practical baseline.** On 24 you must write the two-step commands yourself; below 24 you use CDS.

### 3.2 What `-Dspring.context.exit=onRefresh` does

A training run must stop an application that is only half started. `spring.context.exit=onRefresh` (Spring Framework 6.1+) does that.

> the process can exit automatically once the `ApplicationContext` has refreshed. In this mode, all non-lazy initialized singletons have been instantiated, and `InitializingBean#afterPropertiesSet` callbacks have been invoked; but the lifecycle has not started, and the `ContextRefreshedEvent` has not yet been published. (Spring Framework, *JVM AOT Cache*)

Bean creation and initialization callbacks run; web server startup, scheduler start and `ContextRefreshedEvent` handling do not. For most applications it ends without side effects.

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

# training run — writes the cache file
RUN java -XX:AOTCacheOutput=app.aot -Dspring.context.exit=onRefresh -jar application.jar

# production run — uses the cache
ENTRYPOINT ["java", "-XX:AOTCache=app.aot", "-jar", "application.jar"]
```

```mermaid
flowchart TB
  A["image build"] --> B["extract --layers<br/>COPY four layers"]
  B --> C["training run<br/>-XX:AOTCacheOutput=app.aot"]
  C --> D{"does early init<br/>reach outside"}
  D -->|"yes: Flyway, DB"| E["block with a profile<br/>flyway off, metadata off"]
  D -->|"no"| F["app.aot written"]
  E --> F
  F --> G["baked into runtime image"]
  G --> H["production run<br/>-XX:AOTCache=app.aot"]
```

### 3.3 Five ways the cache silently stops working

An AOT cache is not a file that makes things faster by existing. Break any condition the Spring Framework docs list and it is **silently ignored, falling back to a cold start**, with no obvious warning.

- **The very same JVM.** Even a patch release difference is enough.
- **The classpath must be a JAR or a list of JARs.** Avoid directories and `*` wildcards.
- **JAR timestamps must be preserved.**
- **The classpath order must match** the one used to create the cache. Extra JARs may be appended at the end, but they are not cached.
- **Nested JARs (the original uber JAR layout) do not work.**

That is exactly why the `extract --layers` layout satisfies the conditions. The runner JAR's manifest `Class-Path` lists `lib/*.jar` **as individual JARs**, and paths and timestamps are fixed inside the image. Boot calls this layout "AOT cache (and CDS) friendly."

The docs also show how to check whether the cache was actually used.

```shell
$ java -XX:AOTCache=app.aot -Xlog:class+load:file=aot-cache.log -jar application.jar
$ grep -c "shared objects file" aot-cache.log
```

Classes whose `source` is `shared objects file` came from the cache. If that count is low, one of the conditions above is broken.

### 3.4 When the training run tries to reach the database

`onRefresh` runs bean initialization, and some beans grab a connection right there: Flyway migrations, `DataSource` health checks, connection pool initialization, JPA metadata lookups. Spring Boot acknowledges that a training run "may be needed to customize the Spring Boot application configuration to prevent connections to remote services," and calls "early database interactions" the typical case.

The answer is a training-run-only profile.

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

`initialization-fail-timeout: -1` lets the pool start even when the database is unreachable. This profile **must never be active in production**, so keep the name distinct from operational profiles. With Paketo, put the same values into `TRAINING_RUN_JAVA_TOOL_OPTIONS`.

### 3.5 The bill: cache size

The cache is not free. It was 130MB for PetClinic and 133MB in the Paketo example. Shave 40MB off the base image and add 130MB of cache, and the image gets bigger.

So the order matters.

- **If deploy time is the problem**, AOT Cache pays off. A slightly larger image starts faster on nodes and rolling updates finish sooner.
- **If image size is the problem**, layer separation and base image choice come before AOT Cache.
- If you need both, keep the cache in the production image only and throw the build artifacts away (multi-stage already does).

One caution. On JDK 25+ the AOT cache stores method profiling information, so a cache built with `onRefresh` optimizes **startup only**. JEP 514's one-step workflow also runs the cache creation sub-invocation with a heap the same size as the training run, so it needs **double the heap** — if a small CI runner runs out of memory, split it into two steps.

### 3.6 Below Java 24: the CDS path

```dockerfile
# CDS training run
RUN java -XX:ArchiveClassesAtExit=application.jsa -Dspring.context.exit=onRefresh -jar application.jar
# run
ENTRYPOINT ["java", "-XX:SharedArchiveFile=application.jsa", "-jar", "application.jar"]
```

Boot advises using AOT Cache instead of CDS on Java 24 and above. CDS needs the JDK's base archive; if you see `-XX:ArchiveClassesAtExit is unsupported when the base CDS archive is not loaded`, you may need `-Xshare:dump` first.

### 3.7 Buildpacks: `BP_JVM_AOTCACHE_ENABLED`

If you use `bootBuildImage` instead of a Dockerfile, one environment variable does it. The Spring Boot buildpack has **supported AOT Cache since 5.35.0**.

```groovy
tasks.named("bootBuildImage") {
    environment = [
        "BP_JVM_VERSION"          : "25",
        "BP_JVM_AOTCACHE_ENABLED" : "true"
    ]
}
```

- Below Java 25 it **automatically falls back to CDS**.
- To ship a pre-recorded cache, set `BP_JVM_AOTCACHE_PATH`. If a path is set and no cache exists there, the build fails rather than falling back.
- Setting `BP_SPRING_AOT_ENABLED=true` (Spring AOT processing) together with `TRAINING_RUN_JAVA_TOOL_OPTIONS` fails the build with "invalid user configuration". AOT-processed beans have their conditions baked in, so the training run will always try to reach external services.

Spring Boot 4.2 changed the default builder to `paketobuildpacks/ubuntu-resolute-builder` (Ubuntu 26.04) and **no longer pins the run image to a specific version.** For reproducible images, set both `builder` and `runImage`. The same release notes say Spring Cloud Bindings is incompatible with 4.2, so set `BP_SPRING_CLOUD_BINDINGS_DISABLED=true`.

## 4. Base images: the right one, not the smallest one

### 4.1 How the three options actually differ

| | Alpine | Distroless | Chainguard (Wolfi) |
|---|---|---|---|
| libc | musl | glibc | glibc |
| shell / package manager | yes (`sh`, `apk`) | no | no (only in `-dev`) |
| default user | root | root (`:nonroot` tag separate) | nonroot (UID 65532) |
| debugging | shell included | `:debug` tag | `-dev` tag |
| patching | Alpine release cycle | Debian security patches | daily rebuilds, SBOM |
| size (reference) | ~5MiB (alpine) | static 2MiB; `java25-debian13` includes a JRE | `jre:latest` 87MB compressed |

On size alone, Alpine wins outright. The catch is that a JVM depends on libc.

### 4.2 Alpine's trap is the resolver, not the size

Alpine uses musl libc, whose name resolution differs from glibc's — and that difference collides with Kubernetes defaults. Kubernetes writes `ndots:5` and search domains into every pod's `/etc/resolv.conf`.

```text
nameserver 10.96.0.10
search shop.svc.cluster.local svc.cluster.local cluster.local
options ndots:5
```

`ndots:5` means any name with fewer than five dots is queried **with the search domains appended first.** `api.stripe.com` has two dots, so the resolver tries `api.stripe.com.shop.svc.cluster.local` first. On top of that, musl behaves differently.

- **It stops on failures that are not NXDOMAIN.** glibc notes a `SERVFAIL` or timeout and moves to the next candidate; musl ends the whole lookup with `EAI_AGAIN` (documented in the musl wiki's "functional differences from glibc").
- **It honors only `ndots`, `timeout`, `attempts`.** glibc's `single-request-reopen`, `rotate`, `use-vc` do nothing on Alpine. So when conntrack drops one of the A/AAAA queries, the pod waits out the full timeout with no workaround option.
- **DNS over TCP fallback arrived in musl 1.2.4 (Alpine 3.18).** On older images, an answer too big for UDP simply fails.

The symptom differs by runtime: `UnknownHostException` on the JVM, `getaddrinfo EAI_AGAIN` on Node. It never happens at low traffic, and it hits once an hour at peak when CoreDNS is busy.

Four responses.

1. **Lower `ndots`.** Give pods that call external APIs `ndots: "2"` via `dnsConfig`.
2. **Use FQDNs.** A trailing dot (`api.stripe.com.`) skips the search list, though some HTTP clients put the dot into the `Host` header — verify per client.
3. **Turn on NodeLocal DNSCache** to remove the conntrack race entirely.
4. **Move to a glibc base image.** For a service making many external calls, 100MB of image is cheaper than five-second stalls.

Alpine also trips on glibc-only JNI libraries. `gcompat` covers some, but services using native libraries (some Netty transports, image processing, crypto modules) are safer on glibc. Conversely, a small service that only calls inside the cluster and does little DNS is still a reasonable Alpine candidate.

### 4.3 Distroless: what a missing shell means

```dockerfile
FROM gcr.io/distroless/java25-debian13:nonroot
WORKDIR /app
COPY --from=builder --chown=nonroot:nonroot /builder/extracted/ ./
ENTRYPOINT ["java", "-jar", "application.jar"]
```

Distroless keeps "only your application and its runtime dependencies." Tags are `latest`, `nonroot`, `debug`, `debug-nonroot`, and there are `java17`, `java21`, `java25` variants on Debian 13. The docs stress one constraint.

> Note that distroless images by default do not contain a shell. That means the Dockerfile `ENTRYPOINT` command, when defined, must be specified in `vector` form, to avoid the container runtime prefixing with a shell. (distroless README)

No shell means `kubectl exec -it ... sh` fails too. If you need to get in during an incident, build a `:debug` variant of the same image (shell and busybox) or secure observability through logs, metrics and profiling first. Using `:debug` as the production default defeats the point of Distroless.

### 4.4 Chainguard: nonroot by default, tags by subscription

```dockerfile
FROM cgr.dev/chainguard/jre:latest
WORKDIR /app
COPY --from=builder --chown=65532:65532 /builder/extracted/ ./
USER 65532
ENTRYPOINT ["java", "-jar", "application.jar"]
```

Chainguard's JRE image is Wolfi-based glibc, runs as nonroot (UID 65532), uses `/app` as `WORKDIR` and `/usr/lib/jvm/default-jvm` as `JAVA_HOME`. Scripts that hardcode a Temurin path break here. Only the `-dev` tag includes a shell and package manager.

The practical catch is licensing. `latest` is free, but **major and minor version tags (such as `openjdk-25`) require a subscription.** If "pin Java 25" is a requirement, on the free tier you only have `latest`, so pin by digest instead.

### 4.5 Choosing in order

```mermaid
flowchart TB
  Q["service requirements"] --> A{"glibc-only JNI or<br/>native library"}
  A -->|"yes"| B{"need a shell<br/>during incidents"}
  A -->|"no"| C{"frequent external<br/>DNS lookups"}
  C -->|"yes"| B
  C -->|"no"| D["Alpine<br/>smallest image"]
  B -->|"no"| E["Distroless<br/>or Chainguard jre"]
  B -->|"yes"| F["Chainguard -dev<br/>or Debian slim"]
```

| Situation | Recommendation | Why |
|---|---|---|
| Typical service calling external APIs | Debian slim, Distroless, Chainguard | avoids the musl DNS trap |
| Internal-only, small sidecar | Alpine | size gain outweighs the risk |
| SBOM and patch history required by audit | Chainguard | daily rebuilds, SBOM by default |
| Minimal attack surface, no shell | Distroless `:nonroot` | no package manager or shell |
| Extreme size reduction | `jlink` + distroless | see 4.6 |

### 4.6 Modules people forget when trimming with `jlink`

`jlink` builds a JRE with only the modules you need. Done well, you get a runtime in the 40-60MB range.

```shell
$ jlink \
    --add-modules java.base,java.logging,java.xml,java.sql,java.naming,\
java.management,java.net.http,java.instrument,java.desktop,jdk.crypto.ec,jdk.unsupported \
    --strip-java-debug-attributes \
    --no-man-pages --no-header-files \
    --compress=zip-6 \
    --output /opt/jre
```

Easy mistakes in those options.

- **`--compress` takes `zip-[0-9]` from JDK 21 on.** `zip-0` is no compression, `zip-9` is best, and **the default is already `zip-6`.** The old `0|1|2` values are deprecated and warn (`2` equals `zip-6`).
- **`--strip-java-debug-attributes` exists since JDK 13 but is missing from the man page.** `--strip-debug` also strips native symbols, which needs `objcopy` (absent from Alpine base images). To strip only Java attributes, use `--strip-java-debug-attributes`.
- **A forgotten module fails at startup.** The usual suspects in Spring Boot: `java.sql` (JDBC), `java.naming` (JNDI, LDAP), `java.management` (JMX, Actuator), `java.net.http` (`HttpClient`), `java.instrument` (APM agents), `jdk.crypto.ec` (TLS ECDHE), `java.desktop` (some XML and bean utilities), `jdk.unsupported` (libraries using `Unsafe`).

Do not guess the module list — check it.

```shell
$ jdeps --ignore-missing-deps --print-module-deps \
    --multi-release 25 -cp 'lib/*' application.jar
```

`jdeps` cannot fully trace classpath (non-modular) dependencies, though. The reliable check is **booting the app on the jlink runtime and exercising the main APIs and Actuator endpoints**. Include `jdk.jcmd` if you want `jcmd` for heap and thread dumps.

Combining `jlink` with AOT Cache adds one condition: **the training run and the production run must use the same runtime image.** Train on the jlink JRE and run on the same one, or the cache will not load.

## 5. Runtime and Kubernetes checks

### 5.1 Non-root and a read-only filesystem

```dockerfile
FROM eclipse-temurin:25-jre
RUN groupadd -g 10001 app && useradd -u 10001 -g app -s /usr/sbin/nologin app
WORKDIR /application
COPY --from=builder --chown=10001:10001 /builder/extracted/ ./
USER 10001
ENTRYPOINT ["java", "-jar", "application.jar"]
```

Turn on a read-only root filesystem and the temporary paths used by the JVM and Tomcat become a problem.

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

Tomcat uses a temporary directory as its base directory. Starting with Spring Boot 4.1, **that directory is cleaned up when the context closes**, so if it must outlive the context, point `server.tomcat.basedir` at a writable path.

### 5.2 JVM flags belong to the deployment, not the image

```yaml
env:
  - name: JAVA_TOOL_OPTIONS
    value: >-
      -XX:MaxRAMPercentage=75.0
      -XX:+ExitOnOutOfMemoryError
      -XX:+UseContainerSupport
```

`MaxRAMPercentage` defaults to 25. That is why a 2GiB container gets a 512MiB heap. The relationship between limits and heap, and how to tell OOMKilled apart from other exits, is covered in [Kubernetes probes and resource limits](/en/posts/k8s-probes-and-resources-design/). If you enable virtual threads, look at threads and pool sizing together ([Spring Boot 4 virtual threads](/en/posts/spring-boot-4-virtual-threads/)).

### 5.3 Pin digests, not tags

```dockerfile
FROM eclipse-temurin:25-jre@sha256:6f2c0a... AS runtime
```

`latest` and `25-jre` change without notice. For reproducible builds, pin the digest and update explicitly with Renovate or Dependabot. With Buildpacks, 4.2 no longer pins the run image, so set `builder` and `runImage` yourself.

### 5.4 Before you deploy

- [ ] Are dependencies and code still in one layer via `COPY app.jar`?
- [ ] Any `jarmode=layertools` left (removed in 4.1)?
- [ ] Does `.dockerignore` exclude `.git`, `build/`, `.env`?
- [ ] Is the dependency download layer separate from source changes (build files copied first, cache mount)?
- [ ] Any secret passed via `ARG` or `ENV`? Checked with `docker history`?
- [ ] Is `ENTRYPOINT` in exec form, reacting to SIGTERM without `--init`?
- [ ] With AOT Cache on, does `-Xlog:class+load` show `shared objects file`?
- [ ] Does the training run avoid the database, Flyway and external APIs (dedicated profile)?
- [ ] Does the image run as nonroot and boot with `readOnlyRootFilesystem`?
- [ ] Is the base image pinned by digest?
- [ ] Do you record image size, **push time** and `Started ... in X seconds` for every deploy?

## Closing

Image optimization is not about making things small. It is about **separating what changes from what does not.** Four layers from `jarmode=tools`, a cache mount that downloads dependencies separately, and the habit of putting only non-secrets into the cache key — those three alone stop a one-line fix from moving a gigabyte. Layer AOT Cache on top and startup time drops; layer `jlink` and distroless on top and size drops. Each has conditions, though, and breaking them means nothing happens, quietly.

So measure first. Look at `docker history` to see where the layers pile up, count startup time in the deploy log, and use `-Xlog:class+load` to confirm the cache is actually used. If the number does not move, the conditions are wrong, not the settings.

Related reading: [Graceful Shutdown in practice](/en/posts/graceful-shutdown-design/), [Kubernetes probes and resource limits](/en/posts/k8s-probes-and-resources-design/), [Spring Boot 4 virtual threads](/en/posts/spring-boot-4-virtual-threads/), and [Timeouts and connection pools](/en/posts/timeout-and-connection-pool-design/) cover the other half of running a JVM in containers.
