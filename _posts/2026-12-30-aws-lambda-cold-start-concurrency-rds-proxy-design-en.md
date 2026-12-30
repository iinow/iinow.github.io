---
layout: post
title: "AWS Lambda in Production: Cold Starts, SnapStart, Java 25, SQS Concurrency, RDS Proxy, and Managed Instances"
summary: "Lambda cold starts, concurrency, SQS event source mappings, and RDS Proxy pooling in production, plus Java 25 AOT cache, SnapStart, and Managed Instances."
image: /img/og/aws-lambda-cold-start-concurrency-rds-proxy-design-en.png
image_alt: "AWS Lambda in Production: Cold Starts, SnapStart, Java 25, SQS Concurrency, RDS Proxy, and Managed Instances"
category: Dev
lang: en
ref: aws-lambda-cold-start-concurrency-rds-proxy-design
permalink: /en/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/
---

<dl class="facts">
  <div><dt>Per vCPU</dt><dd class="long">1,769<small>MB</small></dd></div>
  <div><dt>SQS ESM cap</dt><dd class="long">1,250<small>max</small></dd></div>
  <div><dt>Proxy conn. life</dt><dd class="long">24<small>hours</small></dd></div>
  <div><dt>Mgmt fee (CPU)</dt><dd class="long">15<small>%</small></dd></div>
</dl>

A Lambda function creates an execution environment per invocation and runs just one handler inside it. That is why Lambda looks almost configuration-free at first. In production, though, most of the slow responses come from outside the handler code: a new execution environment boots the JVM, builds the Spring context, and opens a database connection. That is the **cold start**. The official docs say cold starts typically occur in under 1% of invocations and range from under 100 ms to over 1 second. The average is tiny, but the p99 that decides the experience during a traffic spike comes from the remaining 1%.

The ground around Lambda also shifted between late 2025 and 2026. On **November 14, 2025**, the **Java 25 managed runtime** became generally available, replacing CDS with Project Leyden's **AOT cache** and lifting the C1 stop of tiered compilation for SnapStart and Provisioned Concurrency. On November 30, 2025 (re:Invent 2025), **AWS Lambda Managed Instances** launched, letting functions run on EC2 instances inside your VPC with multi-concurrency. In October 2026, when Lambda Web Functions arrived, the classic Lambda began to be called an "Event Function" in the docs — "Lambda" in this post means that Event Function. SQS event source mappings gained **provisioned mode** (`ProvisionedPollerConfig`), while RDS Proxy still has fixed limits such as the 24-hour client connection lifetime and the liveness-check trap.

This post walks through the execution model, SQS concurrency, RDS Proxy connection pooling, and cost and operations, based on the official AWS documentation as of December 2026 (`docs.aws.amazon.com/lambda/`, the Lambda pricing page, and `docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-*`). Dollar prices are US East (N. Virginia, us-east-1) list prices unless noted otherwise.

1. Execution environment and cold starts — Init, Invoke, Shutdown, 1,769 MB = 1 vCPU, Arm64
2. Java 25 and SnapStart vs Provisioned Concurrency — AOT cache, uniqueness, pricing
3. AWS Lambda Managed Instances — multi-concurrency, EC2 pricing plus a management fee
4. Concurrency and SQS event source mappings — 1,250 default, 100,000 in provisioned mode, partial batch failures
5. VPC and RDS Proxy connection pool design — Hyperplane ENIs, pinning, the timeout envelope
6. Cost, monitoring, troubleshooting, and a 12-item checklist

## 1. Execution environment and cold starts — Init, Invoke, Shutdown, 1,769 MB = 1 vCPU, Arm64

### 1.1 The execution environment lifecycle and three time limits

Lambda runs each invocation in an isolated execution environment. Its lifecycle has three phases — **Init → Invoke → Shutdown** — and after an invocation the environment does not disappear; it is **frozen** and kept for the next call. Waking a frozen environment is a **warm start**.

| Phase | What it does | Time limit |
|---|---|---|
| Init | Initializes extensions, bootstraps the runtime, runs static code outside the handler | 10 s on demand; up to 15 min for Provisioned Concurrency, SnapStart, Managed Instances |
| Invoke | Runs the handler. The function timeout bounds the whole phase | Default 3 s, max 900 s (5,400 s for Managed Instances async/ESM) |
| Shutdown | Cleans up registered external extensions, then SIGKILL on timeout | 0 ms without extensions, 500 ms with internal extensions, 2,000 ms with external extensions |

If an on-demand Init exceeds 10 seconds, Lambda discards that initialization and retries at the time of the first invocation with the configured function timeout. The logs show a line like `INIT_REPORT Init Duration: ... Phase: init Status: timeout`. Provisioned Concurrency, SnapStart, and Managed Instances, by contrast, get up to 15 minutes for initialization — precisely, **the higher of 130 seconds or the configured function timeout capped at 900 seconds**. Java functions that boot a JVM and Spring Boot need that headroom.

Lambda forcibly retires execution environments every few hours to apply runtime patches, so never assume a warm environment lives forever. Global variables outside the handler are reused while the environment exists, but vanish with it. `/tmp` can be configured from 512 MB to 10,240 MB and survives between invocations of the same environment. Put constants, clients, and connection pools outside the handler; keep per-invocation state, including remaining time, inside it.

Cold start is the delay until code download, environment setup, and initialization code all finish, and that time is billed. Initialization code outside the handler counts toward `Duration`, and the Init Duration is logged separately in `INIT_REPORT`. So a function whose handler takes 20 ms but whose cold start takes 2 seconds is billed for more than 2 seconds on that invocation.

### 1.2 Memory-proportional CPU and Arm64 (Graviton) pricing

You do not pick CPU separately; Lambda allocates CPU **in proportion to memory**. Memory ranges from 128 MB to 10,240 MB in 1-MB increments, **1,769 MB gives the equivalent of one vCPU**, and the ceiling is about 6 vCPUs. For CPU-bound functions, raising memory to cut per-invocation work often ends up cheaper. For a function that needs memory but not CPU, giving it 1,769 MB just raises the bill.

Architecture is either **x86_64** or **arm64**. arm64 runs on AWS Graviton processors; request pricing is the same, but the per-GB-second duration price is **20% lower** than x86. At Graviton2's launch AWS quoted "up to 19% better performance at 20% lower cost, up to 34% better price-performance". The docs say Lambda does not guarantee a specific Graviton generation and may run on different generations depending on regional hardware availability — your code only has to be arm64 (AArch64) compatible. Dependencies, layers, extensions, and container images with native binaries must be rebuilt for arm64.

| Item (us-east-1, 2026-12) | x86_64 | arm64 (Graviton) | Notes |
|---|---|---|---|
| Requests | $0.20 / million | $0.20 / million | Async events beyond 256 KB add one request per 64 KB chunk |
| Duration (first tier) | $0.0000166667 / GB-s | $0.0000133334 / GB-s | arm64 is 20% lower |
| Provisioned Concurrency | $0.0000041667 / GB-s | $0.0000033334 / GB-s | Billed for the time it is configured |
| Duration while Provisioned Concurrency is enabled | $0.0000097222 / GB-s | $0.0000077778 / GB-s | Request charge applies separately |
| Ephemeral storage | First 512 MB free, then $0.0000000309 / GB-s | Same | 512 MB to 10,240 MB |
| Free tier | 1M requests + 400,000 GB-s per month | Same | Shared per architecture |

Lower prices still add up as invocations grow. For 10 million invocations at an average 200 ms and 1 GB, x86 costs about $28.47 and arm64 about $23.13. Moving to arm64 is usually a one-line setting, but Java functions that use container images or JNI need their dependencies rebuilt.

### 1.3 Three ways to reduce cold starts

There are three official levers for cold starts.

```mermaid
flowchart TB
  A["Lambda cold start options"] --> B{"Steady, predictable<br/>high volume?"}
  B -->|"Yes"| C["Lambda Managed Instances<br/>EC2 price + 15% fee"]
  B -->|"No"| D{"Strict p99<br/>latency?"}
  D -->|"Yes"| E["Provisioned Concurrency<br/>GB-s billed · instant"]
  D -->|"No"| F{"Java 11+ · Python 3.12+<br/>.NET 8+?"}
  F -->|"Yes"| G["SnapStart<br/>free for Java managed"]
  F -->|"No"| H["Default Lambda<br/>init tuning · arm64"]
```

- **Provisioned Concurrency** keeps pre-initialized execution environments ready. It gives the lowest latency and carries a per-GB-second charge.
- **SnapStart** takes a snapshot of the initialized environment's memory and disk when you publish a version, then restores from it on invocation. For Java managed runtimes there is no extra cost.
- **Managed Instances** pre-provisions execution environments on EC2 instances inside your VPC and serves multiple invocations concurrently. There are no cold starts, and steady, predictable load can use EC2 pricing models.

Basic optimization comes before all of these: lazy initialization in Spring Boot, loading only the SDK service clients you use, and removing unnecessary remote calls from initialization code. The next chapters cover the real conditions and traps of each option.

## 2. Java 25 and SnapStart vs Provisioned Concurrency — AOT cache, uniqueness, pricing

### 2.1 The Java 25 managed runtime — AOT cache and tiered compilation changes

The Java 25 runtime (`java25`) became generally available on November 14, 2025. It ships as both a managed runtime and a container base image, built on Amazon Corretto (OpenJDK). The release brings three JVM default changes aimed at cold starts.

1. **CDS → AOT cache (Project Leyden)**: Up to Java 21, Lambda used a CDS archive via `-Xshare:on -XX:SharedArchiveFile=/var/lang/lib/server/runtime.jsa`. Java 25 ships an AOT cache for the runtime interface client (RIC) at `-XX:AOTCache=/var/lang/app.aot` by default, and AWS benchmarks show faster cold starts than CDS. AOT cache and CDS cannot be used together; enabling CDS disables the AOT cache.
2. **Custom AOT caches are not recommended on managed runtimes**: An AOT cache is tied to a JVM build. When Lambda updates the runtime through routine patching, your own cache can be invalidated or behave unexpectedly, so AWS strongly suggests you do not use custom AOT caches with managed runtimes. Container images are immutable, so there you can bring your own AOT cache — pass `-XX:AOTCache=/path/to/app.aot` in `JAVA_TOOL_OPTIONS` (for CDS, `-Xshare:on -XX:SharedArchiveFile=...`).
3. **Tiered compilation no longer stops at C1**: Java 17 and 21 configured the JIT to stop at C1. Java 25 keeps that default, except that **SnapStart, Provisioned Concurrency, and Managed Instances** functions use the JVM's default tiered compilation. In those cases JIT compilation happens outside the invoke path (during pre-snapshot initialization or pre-provisioning), so there is no cold start penalty. That is why **priming** — executing hot code paths during initialization — pays off for these three.

The default JVM options of the Java 25 managed runtime are documented in a table. `JAVA_TOOL_OPTIONS` adds to Lambda's defaults, while `AWS_LAMBDA_JAVA_TOOL_OPTIONS` (Java 25 only) **replaces all** of Lambda's default tuning options.

| Java 25 default option | When Lambda adds it | To skip it, include in `JAVA_TOOL_OPTIONS` |
|---|---|---|
| `-XX:MaxHeapSize=calculated` | All functions (calculated from memory) | Cannot be skipped on managed runtimes; only Managed Instances honors `-Xmx` |
| `-XX:+UseSerialGC` | Unless `JAVA_TOOL_OPTIONS` selects another GC | `-XX:+UseParallelGC`, `-XX:+UseG1GC`, etc. |
| `-XX:AOTCache=/var/lang/app.aot` | When the function does **not** use SnapStart, Provisioned Concurrency, or Managed Instances | `-XX:AOTCache=`, `-XX:AOTCacheOutput`, `-XX:SharedArchiveFile=`, etc. |
| `-XX:+TieredCompilation -XX:TieredStopAtLevel=1` | When it does **not** use those three | `-XX:+TieredCompilation` or `-XX:-TieredCompilation` |

There is a trap. Setting `AWS_LAMBDA_JAVA_TOOL_OPTIONS` also drops the default RIC AOT cache (`-XX:AOTCache=/var/lang/app.aot`) and the tiered compilation options, so re-list every default you want to keep. Also, `-XX:TieredStopAtLevel` alone has no effect; you must include `-XX:+TieredCompilation` together. Java 25 no longer attaches the Log4j Log4Shell patch agent.

### 2.2 SnapStart — initialize at publish time, restore on invoke

SnapStart runs the Init phase **when you publish a function version**, takes a Firecracker MicroVM snapshot of the initialized environment's memory and disk state, encrypts it, and caches it. On invocation, Lambda restores an environment from the snapshot instead of initializing from scratch.

```mermaid
flowchart TB
  A["Publish function version<br/>java25 + SnapStart"] --> B["Init up to 15 min<br/>init code<br/>+ beforeCheckpoint"]
  B --> C["MicroVM snapshot<br/>memory · disk encrypted"]
  C --> D["First invoke or scale-out<br/>Restore phase"]
  D --> E["Runtime load + afterRestore<br/>10 s limit · error if exceeded"]
  E --> F["Invoke handler<br/>same path as warm"]
```

- SnapStart applies only to **published versions and aliases that point to versions**. It cannot be enabled on the unpublished `$LATEST`.
- The Restore phase must finish runtime load and `afterRestore` hooks within **10 seconds**. Otherwise you get `SnapStartTimeoutException`. That phase is billed, and `RESTORE_REPORT` is logged.
- The Init limit (15 min: the higher of 130 s or the function timeout capped at 900 s) includes `beforeCheckpoint` hook execution.
- Lambda keeps several snapshot copies and automatically patches them with runtime and security updates. When it re-runs your initialization code to apply a patch, that time is billed.
- A version published with SnapStart inherits its runtime update mode at publish time and the published version cannot change it. To change it, change `$LATEST`, change the code or configuration, and publish a new version.

### 2.3 What SnapStart does not support, and its pricing

| Item | Detail |
|---|---|
| Supported runtimes | Java 11+, Python 3.12+, .NET 8+, and the matching Lambda base images (ZIP and container images) |
| Unsupported runtimes | Node.js, Ruby, OS-only runtimes. With .NET Annotations, use `Amazon.Lambda.Annotations` 1.6.0 or later |
| Cannot combine with | **Provisioned Concurrency, Amazon EFS, Amazon S3 Files, ephemeral storage over 512 MB** |
| Regions | Most commercial Regions; not Asia Pacific (New Zealand) or Asia Pacific (Taipei) |
| Pricing (Java managed runtimes) | **No additional cost** — requests, Duration, and memory charges as usual |
| Pricing (Python, .NET, etc.) | Cache charged per GB-second while the version is active (minimum **3 hours**, then per ms) + a per-GB charge per restore |

In us-east-1, the Python/.NET SnapStart price is $0.0000015046 per GB-s for the cache and $0.0001397998 per GB for restores. In AWS's example (a 1 GB function with one version active for a month, 1% of requests restoring), cache was $4.03 and restores $10.40. Unused versions keep accruing cache charges, so list versions with `ListVersionsByFunction` and delete unused ones. On Java managed runtimes these cache and restore charges do not apply at all.

SnapStart reduces the time to create an execution environment; it does not remove the cost of initialization for rarely invoked functions. The docs note that SnapStart works best with functions invoked at scale. If a function is called rarely, one cold start is a large share of its calls, and Provisioned Concurrency or basic optimization may fit better.

### 2.4 Uniqueness — what the snapshot duplicates

The riskiest part of SnapStart is not performance but correctness. One snapshot restores many execution environments, so **any unique content generated during Init is the same in every environment**. Unique IDs, random seeds, cached secrets or tokens, and network connections opened during initialization are the classic cases.

| Risky if left in Init | Remedy |
|---|---|
| UUIDs, instance identifiers | Create them in the handler, or recreate in `afterRestore` |
| Pseudo-random seeds | Use a CSPRNG. In Java, only `new SecureRandom()` (NativePRNG) is guaranteed; `SecureRandom.getInstance("DRBG")` and `SHA1PRNG` do not guarantee unique values after restore. Python: `random.SystemRandom`. .NET: `RandomNumberGenerator` |
| Cached secrets, expiring temporary credentials, timestamps | Refresh in the handler right before use |
| DB or TCP connections opened in Init | Their state is not guaranteed after restore. Close and reopen in hooks, or connect lazily. Most AWS SDK connections resume automatically |

On restore, the kernel RNG is reseeded with fresh entropy from `/dev/random` and `/dev/urandom`. The problem is not the kernel but the state and buffers of RNG objects already in memory. Java uses CRaC (Coordinated Restore at Checkpoint) hooks: implement `org.crac.Resource` with `beforeCheckpoint()` (executed in reverse registration order) and `afterRestore()` (executed in registration order), and register with `Core.getGlobalContext().register(this)`. `Context` holds only a **WeakReference**, so if the object is garbage collected the hooks silently do not run — keep a strong reference. For Java there is also an open-source SnapStart scanning tool that statically finds code assuming uniqueness.

```java
public class OrderHandler implements RequestHandler<SQSEvent, SQSBatchResponse>, Resource {
  private static HikariDataSource dataSource;          // static reference keeps hooks alive

  public OrderHandler() {
    dataSource = createPool();                         // Init phase
    Core.getGlobalContext().register(this);            // register with the CRaC global context
  }

  @Override
  public void beforeCheckpoint(org.crac.Context<? extends Resource> context) {
    dataSource.close();                                // leave no open connection in the snapshot
    dataSource = null;
  }

  @Override
  public void afterRestore(org.crac.Context<? extends Resource> context) {
    dataSource = createPool();                         // must finish within the 10 s restore limit
  }

  @Override
  public SQSBatchResponse handleRequest(SQSEvent event, Context ctx) {
    try (Connection c = dataSource.getConnection()) {
      return process(event, c);
    }
  }
}
```

One operational tip: rather than opening connections in afterRestore, it can be better to initialize the pool lazily on the first handler call. afterRestore must fit in the 10-second restore budget and that time is billed, so you can create the pool but let the first query actually connect. Either way, the rule is "never trust a socket opened before the snapshot".

### 2.5 Provisioned Concurrency and how to choose

Provisioned Concurrency keeps execution environments pre-initialized so requests respond in double-digit milliseconds. It attaches only to **versions or aliases**, not `$LATEST`, and Application Auto Scaling can schedule it by time of day.

- **Ceiling**: up to the account's unreserved concurrency minus 100. With a 1,000 account limit and nothing reserved, one function can get at most 900. The 100 units are kept for functions without reserved concurrency.
- **Relationship with Reserved concurrency**: both can be set on the same function, but **Provisioned Concurrency ≤ Reserved concurrency**. Per version, the maximum is the function's reserved concurrency minus provisioned concurrency on other versions.
- **Pricing**: GB-seconds configured × time enabled, rounded **up to the nearest 5 minutes**; the free tier does not apply. While provisioned concurrency is enabled and executing, Duration is billed at a lower rate ($0.0000097222 x86, $0.0000077778 arm). Traffic beyond provisioned concurrency spills to on-demand pricing.
- **Checking spillover**: the `AWS_LAMBDA_INITIALIZATION_TYPE` environment variable is `provisioned-concurrency` or `on-demand` and is immutable for the environment's lifetime.
- **Sizing**: the official recommendation is a **10% buffer** over expected concurrency — a peak of 200 concurrent invocations means 220. Base it on the maximum of CloudWatch `ConcurrentExecutions`; a non-zero `ProvisionedConcurrencySpilloverInvocations` means you are short.
- **Trap**: if the event source points at a different version or alias, the function will not use the provisioned environments. If you still see cold starts, check that the alias and the trigger match first.

| Criterion | SnapStart | Provisioned Concurrency |
|---|---|---|
| What it reduces | Startup latency from Init to restore | Initialization moved entirely off the invoke path |
| Latency | Sub-second (restore limit 10 s) | Double-digit milliseconds |
| Pricing | Free for Java managed runtimes; Python/.NET pay cache (min 3 h) + restore | GB-s × time, 5-minute rounding, no free tier |
| Supported runtimes | Java 11+, Python 3.12+, .NET 8+ | All runtimes |
| Constraints | No EFS, S3 Files, Provisioned Concurrency, or `/tmp` over 512 MB; published versions only | No `$LATEST`; ≤ reserved concurrency; account limit − 100 |
| Best fit | Services with heavy init, frequent scale-out | Interactive APIs with strict p99, traffic concentrated in time windows |

For a team moving a service to Java 25, the first option to look at is SnapStart on an alias: no extra cost, and restore lands below a few hundred milliseconds. If an interactive API contractually needs double-digit milliseconds, layer Provisioned Concurrency on and schedule it. For high-volume, predictable steady load, Managed Instances in chapter 3 becomes the candidate.

## 3. AWS Lambda Managed Instances — multi-concurrency, EC2 pricing plus a management fee

### 3.1 How it works — capacity providers and multi-concurrency

**AWS Lambda Managed Instances** was announced on November 30, 2025 (US time, at re:Invent 2025) on AWS What's New. AWS provisions and manages **EC2 instances inside your account's VPC** and runs Lambda event functions on them. You can choose current-generation CPU, GPU, network-optimized, and other specialized instances, while Lambda handles instance lifecycle, OS and runtime patching, routing, load balancing, and autoscaling.

- A **capacity provider** is the foundation: VPC, subnets, security groups, optional instance requirements, and scaling configuration. Attach a function to a capacity provider and **publish a version**, and that version becomes `ACTIVE`.
- On publish, Lambda launches **three instances by default** for AZ resiliency and starts three execution environments before marking the version active. Attaching to a capacity provider that already runs other functions may reuse spare capacity.
- Isolation is not Firecracker MicroVMs but **containers on EC2 Nitro instances**. The capacity provider is the security boundary; instances are managed by Lambda, hidden from EC2 console and API list operations by default, and cannot be terminated directly (identify them by the `aws:lambda:capacity-provider` tag and the `Operator` field in `DescribeInstances`). Delete the capacity provider to destroy them.
- **Multi-concurrency**: one execution environment serves multiple invocations at the same time, unlike default Lambda where one environment handles one invoke at a time. It suits I/O-heavy web services and batch jobs, but your code must be thread-safe: avoid shared mutable objects, keep per-invocation data in thread-local or local variables, and use unique file names per request in `/tmp`.
- **Lifecycle**: environments stay continuously active instead of freezing between calls. Multiple runtime workers share invocations, and a timed-out invocation does not kill the environment. The timed-out code may keep running, though, so use the `Context` remaining time to stop work yourself.
- **Scaling**: instead of creating environments on the invoke path, Lambda scales asynchronously based on CPU utilization and concurrency saturation. There are no cold starts, and with no traffic it does not scale to zero (it holds your configured minimum execution environments). The docs say it scales to handle traffic doubling within five minutes by default. The launch blog adds that the default absorbs spikes of up to 50% without scaling and throttles with 429 when the maximum provisioned capacity is reached. CloudWatch also emits sub-metrics — `CPUThrottles`, `MemoryThrottles`, `DiskThrottles`, `ConcurrencyThrottles` — naming the bottleneck resource.
- **Limits**: currently only Lambda **event functions** are supported. Async and event source mapping invocations (except Amazon MQ and DocumentDB) can use function timeouts up to **5,400 seconds (90 minutes)**. The file descriptor limit is 4,096 versus 1,024 on default Lambda. Launch Regions: US East (N. Virginia, Ohio), US West (Oregon), Asia Pacific (Tokyo), Europe (Ireland).

### 3.2 Pricing — requests + EC2 + management fee

Lambda Managed Instances pricing has three components.

1. **Request charges**: **$0.20 per million requests**, same as default Lambda.
2. **EC2 instance charges**: standard EC2 pricing for the instances the capacity provider launches, with Compute Savings Plans, EC2 Instance Savings Plans, and Reserved Instances discounts.
3. **Management fee**: **15%** on EC2 On-Demand price for CPU instance types, **9.75%** for GPU G-series. Note that discounts apply only to the underlying EC2 compute, not to the management fee.

Unlike default Lambda, there is **no separate per-request duration charge**. However, EC2 discounts apply to compute charges only and the management fee stays based on the On-Demand price, so a bigger Savings Plan discount does not shrink the fee. Workloads using provisioned event pollers (EPUs) for Kafka or SQS pay standard EPU pricing separately.

AWS's example puts the scale in perspective. Take an API service with 100 million requests a month and 200 ms average duration on `m7g.xlarge` (4 vCPU, 16 GB, Graviton3) with a 3-year Compute Savings Plan (72% off).

| Component | Calculation | Monthly |
|---|---|---|
| Requests | 100M ÷ 1M × $0.20 | $20.00 |
| EC2 instances | ~2,000 hours × $0.0457 (discounted) | $91.40 |
| Management fee | 2,000 hours × ($0.1632 × 15% = $0.02448) | $48.96 |
| Total | | **$160.36** |

Comparing directly with default Lambda is not straightforward: default Lambda at on-demand rates for the same workload (200 ms × 100M × 1 GB = 20,000,000 GB-s × $0.0000166667 ≈ $333) looks much pricier, but Managed Instances instance-hours depend on how well multi-concurrency fills the instances. Use the AWS Pricing Calculator comparison of Lambda Managed Instances vs Lambda vs EC2, and first confirm you have steady baseline load.

### 3.3 Default Lambda vs Managed Instances vs ECS/EKS

| Criterion | Lambda (default) | Lambda Managed Instances | ECS/EKS (Fargate or EC2) |
|---|---|---|---|
| Isolation | Firecracker MicroVM, shared multi-tenant fleet | Containers on EC2 Nitro in your account | Containers (tasks, Pods) |
| Concurrency model | One invoke per execution environment | Multiple concurrent invokes per environment | Threads and processes in your container |
| Cold start | Yes (Init + Invoke) | None (pre-provisioned) | Task or Pod startup |
| Scale to zero | Yes | No (minimum environments kept) | Configurable |
| Pricing | Requests + GB-s | Requests + EC2 + management fee | vCPU/memory-seconds or EC2 |
| Hardware choice | x86_64/arm64, memory | Latest EC2 instance types, GPUs | EC2 types, GPUs, Fargate |
| Operational load | Minimal | No instance management, just capacity providers | You own orchestration, deploys, patching |
| Best fit | Bursty, intermittent, scale-to-zero workloads | Predictable, high steady volume; EC2 discounts or special hardware | Long-running processes, sidecars, fine-grained networking |

The choice reduces to three lines. Traffic that fluctuates and must scale to zero: default Lambda. Steady high volume where you want EC2 commitment discounts or special hardware or networking: Managed Instances. Needs outside the function model — container orchestration, sidecars, long-lived connections: ECS/EKS.

## 4. Concurrency and SQS event source mappings — 1,250 default, 100,000 in provisioned mode, partial batch failures

### 4.1 The 1,000 account quota and four concurrency controls

The starting point is **1,000 concurrent executions per Region per account** by default. New accounts start lower and are raised automatically with usage. Concurrency is `average requests per second × average request duration in seconds`; at concurrency 1, a synchronous invocation can serve up to 10 requests per second. Per-function scaling is limited to 1,000 execution environments every 10 seconds.

Four controls are easy to confuse; the key is that they sit at different layers.

| Control | What it sets | Range / default | Cost | Trap |
|---|---|---|---|---|
| Reserved concurrency | **Both an upper and lower bound** for the function | Up to unreserved account concurrency − 100. 0 stops the function | Free | Takes from other functions. Must cover the sum of SQS maximum concurrency or you get throttles |
| Provisioned Concurrency | Pre-initialized environments | Unreserved − 100, and ≤ reserved concurrency | GB-s | Not for `$LATEST`; useless if the trigger points at another version |
| SQS `MaximumConcurrency` | Max concurrency this event source may invoke | 2–1,000, per event source | Free | **Cannot be used with provisioned mode**. Must not exceed reserved concurrency |
| SQS provisioned-mode pollers | Min/max dedicated pollers | Min 2–200, max 2–10,000 | Paid (EPU) | Mutually exclusive with `MaximumConcurrency`; poller count sets concurrency |

`MaximumConcurrency` on an SQS event source is **independent** of the function's reserved concurrency, so the docs warn: with multiple SQS event sources on one function, the sum of their maximum concurrency must be ≤ the function's reserved concurrency. Otherwise Lambda throttles messages. And if you set only the maximum concurrency without generous reserved concurrency, the sources compete for the account quota.

### 4.2 SQS standard-mode scaling limits

In the default (standard) mode of an SQS standard queue event source mapping, Lambda scales pollers with message volume.

- With messages waiting, Lambda starts with **5 concurrent invocations**, adds up to **300 per minute**, and reaches at most **1,250** concurrent invocations.
- When traffic drops it returns to 5 and, if maximum concurrency is not set, can optimize down to **2** to cut SQS API costs.
- Even if you raise the account quota to 10,000, one such source still tops out at 1,250. To go higher you need provisioned mode.
- FIFO queues preserve order within a message group, so after an error Lambda finishes retries on that group before receiving more. Achievable concurrency is the lower of the number of message group IDs and `MaximumConcurrency`.

Batch settings go with the scaling limits. A standard queue batch is **up to 10,000 records**, with a batch window of **0–300 seconds**; a batch size over 10 requires a window of at least 1 second. A FIFO queue's batch size defaults to 10, and **10,000 records and the batch window are available only in provisioned mode**. A batch cannot exceed the 6 MB synchronous payload quota, including SQS metadata.

Visibility timeout is the most frequently misconfigured value. The docs say to set the source queue's visibility timeout to **at least 6 times the function timeout** — or **6 × function timeout + `MaximumBatchingWindowInSeconds`** when the batch window is greater than zero. Lambda validates function timeout ≤ visibility timeout only when you create or update the event source mapping; raising the function timeout later can cause the same message to be processed twice with no warning. Set the queue's redrive policy `maxReceiveCount` to at least 5.

### 4.3 Provisioned mode — ProvisionedPollerConfig

Provisioned mode allocates **dedicated event pollers** to an event source mapping. Set minimum and maximum poller counts with `ProvisionedPollerConfig` in `UpdateEventSourceMapping`.

```bash
aws lambda update-event-source-mapping \
  --uuid "a1b2c3d4-5678-90ab-cdef-EXAMPLE11111" \
  --provisioned-poller-config '{"MinimumPollers": 10, "MaximumPollers": 200}' \
  --function-response-types "ReportBatchItemFailures"
```

| Item | Value | Notes |
|---|---|---|
| `MinimumPollers` | 2–200, default 2 | Dedicated pollers kept at all times |
| `MaximumPollers` | 2–10,000, default 200 | Must be ≥ `MinimumPollers` |
| Throughput per poller | Up to 1 MB/s, 10 concurrent invokes, 10 SQS polling API calls per second | Long polling, so each poller adds SQS API charges |
| Scaling | Up to 1,000 additional concurrent invocations per minute | The docs call this 3× faster scaling than standard mode |
| Maximum concurrency | Up to 100,000 concurrent invocations | 80× the standard-mode cap of 1,250 |
| FIFO | Batch size 10,000, window 300 s | Only in provisioned mode |
| `MaximumConcurrency` | **Cannot be combined** | Control concurrency through the maximum poller count |

Estimate poller count as follows.

```
EPS per poller = min(
  ceil(1024 / average event size in KB),
  ceil(10 / average function duration in seconds) × batch size,
  min(100, 10 × batch size)
)
Required minimum pollers = peak events per second ÷ EPS per poller
```

In the docs' example, batch size 10, average 3 KB, and a 100 ms function give about 100 events per second per poller — 10 minimum pollers for 1,000 events per second. If the same function takes 1 second, one poller handles 10 per second and you need 100 minimum pollers. Keep the batch size at 10 or higher for poller efficiency. To remove provisioned mode from a FIFO queue's mapping, set `MaximumBatchingWindowInSeconds` to 0 and `BatchSize` to 10 or less, in the same request.

Because it costs money, do not enable provisioned mode for any "slow queue". If the backlog is caused by a saturated downstream (say RDS) rather than lack of concurrency, more pollers just add throttles and cost. Start with `ConcurrentExecutions`, `Throttles`, and `Duration` to find whether the account quota, reserved concurrency, or the downstream is the bottleneck.

### 4.4 Partial batch responses with ReportBatchItemFailures

By default, if one message in a batch fails, **all messages including the successful ones** reappear after the visibility timeout. Partial batch responses return only the failed messages. Set `FunctionResponseTypes: ["ReportBatchItemFailures"]` on the event source mapping, and have the function return failed message IDs as `itemIdentifier` entries in `batchItemFailures`.

```json
{
  "batchItemFailures": [
    { "itemIdentifier": "id2" },
    { "itemIdentifier": "id4" }
  ]
}
```

With five messages (id1 to id5) and successful processing of id1, id3, id5, return only id2 and id4 as above; Lambda makes those two visible again after the visibility timeout. The rules people miss:

- When the function **returns** `batchItemFailures`, Lambda applies no backoff. Failures will not slow the processing rate, so choose deliberately between returning failures and throwing an exception. If the function throws or times out, the **whole batch fails** and Lambda backs off and reduces concurrency.
- On a **FIFO queue**, stop processing after the first failure and put the failed message and all unprocessed messages into `batchItemFailures` to keep ordering.
- If partial responses are off, or the response lists no failures, Lambda treats the whole batch as successful and deletes the messages. Swallowing exceptions and returning an empty list silently drops messages.
- To avoid whole-batch failures, wrap each record in `try/catch` and do not put a batch in one transaction. The Powertools for AWS Lambda Batch Processor implements this logic for you.

```java
// dependencies: com.amazonaws:aws-lambda-java-events, com.amazonaws:aws-lambda-java-core
public class OrderBatchHandler implements RequestHandler<SQSEvent, SQSBatchResponse> {

  @Override
  public SQSBatchResponse handleRequest(SQSEvent event, Context context) {
    List<SQSBatchResponse.BatchItemFailure> failures = new ArrayList<>();
    List<SQSEvent.SQSMessage> records = event.getRecords();
    for (int i = 0; i < records.size(); i++) {
      SQSEvent.SQSMessage message = records.get(i);
      try {
        process(message, context);            // make processing idempotent
      } catch (Exception e) {
        failures.add(new SQSBatchResponse.BatchItemFailure(message.getMessageId()));
        // For FIFO, add all remaining messages to failures here and break
      }
    }
    return new SQSBatchResponse(failures);
  }
}
```

```mermaid
flowchart TB
  A["SQS batch received<br/>Standard up to 10,000 records"] --> B["Lambda invoke"]
  B --> C{"Batch outcome"}
  C -->|"All succeeded · empty failure list"| D["Batch messages deleted"]
  C -->|"ReportBatchItemFailures<br/>only failed itemIdentifiers"| E["Only failed messages reappear<br/>no backoff"]
  C -->|"Exception · timeout"| F["Whole batch fails + backoff<br/>concurrency reduced"]
  E --> G{"maxReceiveCount exceeded?"}
  F --> G
  G -->|"Yes"| H["DLQ · OnFailure destination"]
  G -->|"No"| A
```

### 4.5 Asynchronous invocations — 2 retries and OnFailure destinations

When a service such as S3, SNS, EventBridge, or Step Functions invokes Lambda, or when the SDK uses `InvocationType=Event`, that is an **asynchronous invocation**. Lambda queues the event internally and returns `202`. The default failure policy:

- **Function errors** (code exceptions, timeouts): **2 retries** by default — **1 minute** between the first two attempts and **2 minutes** between the second and third. Reduce with `MaximumRetryAttempts` (0–2).
- **Throttles (429) and system errors (500-series)**: the event returns to the queue and is retried for up to **6 hours** with exponential backoff from 1 second up to 5 minutes.
- Event retention cap: `MaximumEventAgeInSeconds`, 60 to 21,600 seconds (6 hours).
- Events that exhaust retries or age out are discarded. To retain them, attach an **OnFailure destination** or a DLQ. Destinations are Lambda functions, standard SQS queues, standard SNS topics, EventBridge buses, and — for OnFailure only — S3 buckets (SQS FIFO and SNS FIFO are not valid destinations). Lifecycle and encryption for the S3 bucket that collects failed events is covered in [AWS S3 storage classes and lifecycle design](/en/posts/aws-s3-storage-classes-lifecycle-security-optimization/).

```mermaid
flowchart TB
  A["Async invoke Event"] --> B["Lambda internal event queue"]
  B --> C["Invoke attempt 1"]
  C -->|"Success"| D["OnSuccess destination"]
  C -->|"Function error"| E["Retry 1 · after 1 min"]
  E --> F["Retry 2 · after 2 min"]
  F -->|"Failed"| G["OnFailure destination · DLQ"]
  C -.->|"Throttle 429 · system error 500"| H["Up to 6 h exponential backoff<br/>1 s to 5 min"]
  H --> C
```

```bash
# Keep 2 retries and send failed events to an SQS DLQ
aws lambda update-function-event-invoke-config \
  --function-name orders-async \
  --maximum-retry-attempts 2 \
  --maximum-event-age-in-seconds 3600 \
  --destination-config '{"OnFailure":{"Destination":"arn:aws:sqs:ap-northeast-2:123456789012:orders-dlq"}}'
```

The internal async queue is eventually consistent, so even successful invocations can receive the same event twice. When the queue is long, events can age out before processing. That makes **idempotency** a precondition for both async functions and SQS source mappings: narrowing failures with `FunctionResponseTypes` is meaningless if the downstream write is duplicated. Idempotency key design is covered in [Idempotency key design](/en/posts/idempotency-key-design/), conditional-write implementations in [DynamoDB single-table design](/en/posts/dynamodb-single-table-design-gsi-transactions-production/), and you watch async concurrency and age with `AsyncEventAge`, `AsyncEventsDropped`, and `DestinationDeliveryFailures`.

## 5. VPC and RDS Proxy connection pool design — Hyperplane ENIs, pinning, the timeout envelope

### 5.1 Hyperplane ENIs and the latency points of a VPC-attached function

To reach RDS inside a VPC, a Lambda function gets a VPC configuration. Lambda does not create ENIs directly; it uses managed network interfaces called **Hyperplane ENIs**. Functions sharing the same subnet and security group combination share one ENI, and each ENI supports up to **65,000 connections/ports**. Beyond that, Lambda adds ENIs based on traffic and concurrency.

What bites in operations is not "cold start" but the ENI lifecycle.

- While Lambda creates an ENI for a new function, the function stays `Pending` and cannot be invoked; the docs say this can take several minutes. Invocation works once the function is `Active`.
- If a function has no invocations for 14 days, Lambda reclaims its Hyperplane ENI and sets the function to `Inactive`. The next invocation fails, and the function re-enters `Pending` while the ENI is recreated. Removing the VPC configuration can take up to 20 minutes to delete the ENI.
- The execution role needs `ec2:CreateNetworkInterface`, `DescribeNetworkInterfaces`, `DescribeSubnets`, `DeleteNetworkInterface`, `AssignPrivateIpAddresses`, and `UnassignPrivateIpAddresses` (managed policy `AWSLambdaVPCAccessExecutionRole`). These permissions are also implicitly granted to your function code; to keep least privilege, attach a deny policy conditioned on `lambda:SourceFunctionArn` for function-code EC2 calls. Least-privilege policy evaluation is covered in [AWS IAM least-privilege design](/en/posts/aws-iam-least-privilege-policy-evaluation-sts-design/).
- A VPC-attached function has no internet by default. Private subnets need a NAT Gateway, S3 and DynamoDB can use Gateway Endpoints, and other AWS APIs use Interface Endpoints (PrivateLink). Per-GB NAT charges versus the free S3 Gateway Endpoint are compared in [AWS VPC networking design](/en/posts/aws-vpc-nat-gateway-privatelink-networking-design/).
- With 1,000 concurrent Lambda environments in a VPC, you also consume ENI ports and subnet IPs. Half the reason for putting RDS Proxy in front is this connection count.

### 5.2 The key RDS Proxy parameters

A Lambda execution environment handles one invocation at a time. At 500 concurrent invocations there can be up to 500 environments, each opening one DB connection, straight past the database's `max_connections`. **Amazon RDS Proxy** sits in between, accepting client connections and multiplexing them onto a small pool of backend database connections. It reads credentials from Secrets Manager, supports TLS and IAM authentication, and preserves application connections across failovers. For Lambda to connect, the function must be in the same VPC as the proxy.

| Parameter | Default | Range | Practice note |
|---|---|---|---|
| `IdleClientTimeout` | 1,800 s (30 min) | **1 min to 8 h** (1–28,800 s) | Closes a client connection only when it is truly idle |
| `MaxConnectionsPercent` | 100 | 1 (lesser of `MaxIdleConnectionsPercent` and 1) to 100 | Cap as % of DB `max_connections`. Keep 30% headroom above peak usage |
| `MaxIdleConnectionsPercent` | 50% of `MaxConnectionsPercent` (5% for SQL Server) | 0 to `MaxConnectionsPercent` | A backend connection with no activity for 5 minutes counts as idle |
| `ConnectionBorrowTimeout` | 120 s (2 min) | 0 to 5 min | Waits when the pool is maxed or during failover. **0 is not recommended** |
| Client connection max life | **24 hours** | Not configurable | Keep the app pool's max lifetime under 24 hours |
| Initialization query | None | One or more SQL statements | Run on each new backend connection; moves session settings here to cut pinning |

- **The 24-hour maximum life** is a fixed, non-configurable limit. The proxy may drop a connection at 24 hours before an idle timeout would, so set your application pool's maximum lifetime below 24 hours. The proxy also closes unused backend connections some time after 24 hours.
- **The 30% headroom on `MaxConnectionsPercent`** matters in practice: the proxy redistributes connection quotas across internal nodes, and without headroom borrow latency spikes and query latency grows. When several proxies target the same database, their combined percentages must not exceed 100.
- **`ConnectionBorrowTimeout` of 0** returns an error whenever the pool has no immediately available connection, even if the pool is below capacity and could open one. It prevents the pool from growing, so use a non-zero value.
- **Warm the pool**: The pool does not grow to its maximum in advance. Raise `MaxIdleConnectionsPercent` if you want idle connections ready for surges.
- RDS Proxy pings backend connections occasionally, so database-side idle timers differ from the proxy's view. Treat database settings like `idle_in_transaction_session_timeout` separately from proxy idle handling.

### 5.3 Pinning — what blocks connection reuse

RDS Proxy multiplexing returns a backend connection to the pool when a transaction ends. But when it sees a statement that changes session state, the proxy **pins** that client connection to a specific backend connection. A pinned session keeps the same DB connection until the session ends, and no other session can reuse it. If almost all connections pin, the proxy pool stops paying for itself.

| Engine | Causes pinning | Does not pin |
|---|---|---|
| **All engines** | **Any statement with text larger than 16 KB** | Statements up to 16 KB |
| PostgreSQL | `SET` (except `SET LOCAL` inside an explicit transaction block; `set_config(name, value, true)` still pins), `PREPARE`, `DEALLOCATE`, `EXECUTE`, `DISCARD`, temporary tables/sequences/views, cursors, `LISTEN`, loading modules, sequence functions like `nextval`/`setval`, `pg_advisory_lock`/`pg_try_advisory_lock`, and connection pools that reset with `DISCARD ALL` | Transaction-level advisory locks (`pg_advisory_xact_lock` family) |
| MySQL / MariaDB | Temporary tables, prepared statements (SQL text or binary protocol), user/system variable changes (the `EXCLUDE_VARIABLE_SETS` pinning filter exempts some, MySQL only), `GET_LOCK`, `LOCK TABLES`, `ROW_COUNT`/`FOUND_ROWS` (sometimes), executable comments `/*! ... */` | `SET LOCAL`; stored procedures (but the proxy cannot see session changes inside them) |
| SQL Server | MARS, distributed transactions (DTC), temp tables, cursors, prepared statements, some `SET` statements | Tracked `SET` statements such as `SET ANSI_NULLS` |

Three cases hit production most often.

1. **pgJDBC server-side prepared statements**: pgJDBC defaults to `prepareThreshold=5`, creating a server-side prepared statement after five executions of the same statement. PostgreSQL proxies treat `PREPARE`/`EXECUTE` as pinning, so appending `prepareThreshold=0` to the JDBC URL (or switching to `preferQueryMode=simple`) is the usual fix. Spring and JPA share the same pool, so this one setting changes the pinning rate significantly.
2. **Statements over 16 KB**: bulk `INSERT ... VALUES` lists, huge `IN` lists, or a JSON-laden statement over 16 KB pins the session. Split batches below 16 KB, and even with `reWriteBatchedInserts=true`, check the statement size the proxy sees.
3. **`DISCARD ALL` reset queries**: connection pools that send `DISCARD ALL` on release, PgBouncer style, cause pinning at release on PostgreSQL. HikariCP does not send `DISCARD ALL` by default.

If session state really is needed, put the `SET` statements in the target group's **initialization query** so they run once on each new backend connection. Watch the pinning rate with the CloudWatch metric `DatabaseConnectionsCurrentlySessionPinned`.

### 5.4 The liveness-check trap and the timeout envelope

`IdleClientTimeout` is often misunderstood. The docs state plainly that **the client connection must be truly idle without any queries — even a simple health check such as `SELECT 1;` — or protocol pings such as MySQL `COM_PING`**. Liveness checks run by an application-level connection pool wake the timer and keep the proxy from closing connections it should close. Pinned idle connections then hold database connections other clients could use.

- HikariCP's `keepaliveTime` pings connections at an interval. In front of RDS Proxy, set it to `0` (disabled) or rely on the pool's `idleTimeout`, which must be much shorter than the proxy's `IdleClientTimeout`.
- Set the app pool's `idleTimeout` **shorter** than the proxy's `IdleClientTimeout`. The app closes first; the proxy timeout is a backstop.
- Keep the app pool's `maxLifetime` under 24 hours. HikariCP refuses to use connections that are close to their lifetime limit, so don't push it to 24 hours; 20 to 55 minutes is common.
- Keep `ConnectionBorrowTimeout` longer than the time the app waits for a connection. HikariCP's default `connectionTimeout` of 30 s is under the proxy's 120 s. The app times out first to fail fast, and the proxy rides out transient pauses such as failover.

The overall principle is to align timeouts as nested **envelopes**: a higher-layer (client) setting ≤ the lower-layer (proxy) setting ≤ the database below, with a few seconds of padding at each boundary. In the docs' words, `client timeout < proxy timeout < database timeout`. Layered timeouts and HikariCP/pgJDBC details are in [Timeout and connection pool design](/en/posts/timeout-and-connection-pool-design/).

| Layer | Setting | Example | Relationship |
|---|---|---|---|
| App pool acquire | Hikari `connectionTimeout` | 15 s | < `ConnectionBorrowTimeout` |
| Proxy borrow | `ConnectionBorrowTimeout` | 120 s | Default |
| App pool idle close | Hikari `idleTimeout` | 5 min | < `IdleClientTimeout` |
| Proxy idle close | `IdleClientTimeout` | 30 min | Default, 1 min–8 h |
| App pool max life | Hikari `maxLifetime` | 20–55 min | < 24 hours |
| Proxy max life | Fixed | 24 hours | Not configurable |
| Lambda function timeout | Whole handler | Larger than the query budget | Visibility timeout ≥ 6× |

### 5.5 A Java 25 and Spring example

Three things matter when using RDS Proxy from Java inside Lambda. The endpoint is the **proxy endpoint**, not the RDS instance. Pool size is **small** (2–4) because one execution environment handles one invocation at a time — total connections are environments × pool size, and the proxy multiplexes, so there is no reason to grow the pool unless borrowing is the bottleneck. And the JDBC option to avoid prepared-statement pinning (`prepareThreshold=0`) is in place.

```java
@Configuration
class RdsProxyDataSourceConfig {

  @Bean
  DataSource dataSource() {
    HikariConfig config = new HikariConfig();
    // The RDS Proxy endpoint, not the RDS instance
    config.setJdbcUrl("jdbc:postgresql://orders-proxy.proxy-abcd1234.ap-northeast-2.rds.amazonaws.com:5432/orders"
        + "?prepareThreshold=0");            // no server-side prepared statements (avoids pinning)
    config.setUsername("lambda_orders");      // credentials come from Secrets Manager or IAM auth
    config.setMaximumPoolSize(2);            // one environment = one invoke at a time
    config.setConnectionTimeout(15_000);     // shorter than ConnectionBorrowTimeout (120 s)
    config.setIdleTimeout(300_000);          // shorter than IdleClientTimeout (30 min)
    config.setMaxLifetime(1_200_000);        // far shorter than the proxy's forced 24 h
    config.setKeepaliveTime(0);              // no SELECT 1 that would reset the idle timer
    return new HikariDataSource(config);
  }
}
```

With IAM authentication you generate a 15-minute IAM auth token each time you connect; after the token expires, reauthentication works as long as the existing connection is not pinned. If static passwords are a burden, consider RDS Proxy IAM authentication together with `DefaultAuthScheme=IAM_AUTH`, which uses IAM authentication from the proxy to the database as well.

## 6. Cost, monitoring, troubleshooting, and a 12-item checklist

### 6.1 Pricing comparison

| Item (us-east-1, 2026-12) | Price | Notes |
|---|---|---|
| Requests | $0.20 / million | Same for x86 and Arm. Throttled requests are not billed |
| Duration x86 | $0.0000166667 / GB-s | First tier, up to 6B GB-s/month |
| Duration arm64 | $0.0000133334 / GB-s | 20% lower than x86 |
| Provisioned Concurrency | $0.0000041667 / GB-s (x86) · $0.0000033334 (Arm) | 5-minute rounding while enabled, no free tier |
| Execution while PC enabled | $0.0000097222 / GB-s (x86) · $0.0000077778 (Arm) | Request charge separate |
| SnapStart cache (Python/.NET) | $0.0000015046 / GB-s | Minimum 3 hours. **Free for Java managed runtimes** |
| SnapStart restore (Python/.NET) | $0.0001397998 / GB | Per restore |
| Managed Instances | Requests $0.20/M + EC2 charges + 15% management fee (GPU 9.75%) | No per-request duration charge |
| Ephemeral storage | First 512 MB free, then $0.0000000309 / GB-s | 512 MB to 10,240 MB |
| SQS provisioned mode | EPU (event poller) pricing separately | Each poller also adds SQS polling API charges |

Five traps inflate the bill. First, **Init time is billed as Duration** — a Java cold start on a large-memory function can be hundreds of milliseconds to seconds per call. Second, **Provisioned Concurrency bills every hour it is enabled**; without a schedule it runs all night. Third, **undelivered Python/.NET SnapStart versions** keep accruing cache charges. Fourth, **raising memory as a CPU substitute** loses money on I/O-bound functions. Fifth, VPC traffic through NAT Gateways and CloudWatch Logs storage grow outside the Lambda price sheet.

### 6.2 Metrics to watch

| Area | Metrics | How to read |
|---|---|---|
| Cold starts | Init Duration in `INIT_REPORT`, `RESTORE_REPORT` | `Duration` excludes cold start time; read Init Duration from logs next to `Duration` p99 |
| Concurrency | `ConcurrentExecutions`, `Throttles`, `UnreservedConcurrentExecutions`, `ClaimedAccountConcurrency` | Non-zero `Throttles`: check reserved concurrency, account quota, downstream |
| Provisioning | `ProvisionedConcurrentExecutions`, `ProvisionedConcurrencyUtilization`, `ProvisionedConcurrencySpilloverInvocations` | Low utilization means over-provisioned; spillover means short |
| Async | `AsyncEventsReceived`, `AsyncEventAge`, `AsyncEventsDropped`, `DestinationDeliveryFailures` | Rising event age points to retries or throttles |
| SQS ESM | `ProvisionedPollers`, approximate visible messages on the queue, `Errors` | Pollers pinned at maximum in provisioned mode means you hit the scaling limit |
| Managed Instances | `Throttles` plus `CPUThrottles`, `MemoryThrottles`, `DiskThrottles`, `ConcurrencyThrottles` | Sub-metrics identify the resource causing throttles |
| RDS Proxy | `DatabaseConnections`, `MaxDatabaseConnectionsAllowed`, `DatabaseConnectionsBorrowLatency`, `DatabaseConnectionsCurrentlySessionPinned`, `ClientConnections` | Pinned connections close to total connections: check section 5.3 |

### 6.3 Troubleshooting by symptom

| Symptom | Usual cause | Check and action |
|---|---|---|
| Intermittent p99 spikes | Cold starts (Init, JVM, Spring) | Check Init Duration in `INIT_REPORT`; consider Java 25 + SnapStart, or PC / Managed Instances |
| Synchronous calls keep getting 429 | Account concurrency of 1,000 exhausted, or reserved concurrency too low | Check `Throttles` and `ClaimedAccountConcurrency`; raise the quota or rebalance reserved concurrency |
| SQS backlog but concurrency won't grow | Standard-mode cap of 1,250, or `MaximumConcurrency` | Check maximum and reserved concurrency; consider provisioned mode |
| Same message processed repeatedly | Visibility timeout < 6× function timeout; partial batch response off; async retries | Check visibility timeout, `ReportBatchItemFailures`, and idempotency |
| Database connections exhausted | Environments × app pool size > `max_connections` | Put RDS Proxy in front; check the 30% headroom in `MaxConnectionsPercent` |
| Rising proxy borrow latency | Pinning, low `MaxIdleConnectionsPercent`, `ConnectionBorrowTimeout` of 0 | Check `DatabaseConnectionsCurrentlySessionPinned` and `DatabaseConnectionsBorrowLatency` |
| Idle connections never close | `SELECT 1`, keepalive, `COM_PING` reset the timer | Disable pool keepalive; app `idleTimeout` < `IdleClientTimeout` |
| First call of a VPC function fails | ENI `Pending`, or `Inactive` after 14 idle days | Check function state; invoke to wake it and retry |
| `SnapStartTimeoutException` | Restore exceeds 10 seconds | Keep `afterRestore` light; initialize connections lazily |
| Duplicate unique values after SnapStart | UUID, random seed, secret, or connection created in Init | CSPRNG, recreate in `afterRestore`, run the scanner |
| Management fee larger than expected | EC2 discounts apply to compute only | The management fee is 15% of the On-Demand price |
| Async events lost | Retries or age exhausted with no destination | OnFailure destination / DLQ; alarm on `AsyncEventsDropped` |

### 6.4 A 12-item production checklist

1. You know the memory-to-vCPU relationship (1,769 MB = 1 vCPU) and have sized memory for CPU or I/O bottlenecks.
2. You have checked arm64 compatibility and use arm64 where possible for the 20% lower Duration rate.
3. You measure cold-start p99 from `INIT_REPORT` Init Duration and picked SnapStart, Provisioned Concurrency, or Managed Instances to fit the load pattern.
4. On the Java 25 managed runtime you do not use custom AOT caches, and if you set `AWS_LAMBDA_JAVA_TOOL_OPTIONS` you re-list the defaults you keep.
5. If SnapStart is on, it is on a published version and alias, never mixed with `$LATEST` or Provisioned Concurrency.
6. SnapStart uniqueness (randomness, UUIDs, secrets, DB connections) is addressed and hooks are registered with strong references.
7. You have computed reserved concurrency, account quota, and SQS `MaximumConcurrency` (sum ≤ reserved concurrency).
8. SQS visibility timeout ≥ 6 × function timeout (+ batch window), and `maxReceiveCount` ≥ 5.
9. `ReportBatchItemFailures` is on, only failed items are returned, and FIFO handlers return from the first failure through the remaining records.
10. Async invocations have an OnFailure destination or DLQ and idempotent processing; retry counts and retention match the business SLA.
11. In front of RDS Proxy you reduce pinning with `prepareThreshold=0`, statements under 16 KB, and initialization queries; app pool `maxLifetime` < 24 hours and keepalive off.
12. Timeouts are nested envelopes — Hikari connectionTimeout < ConnectionBorrowTimeout, Hikari idleTimeout < IdleClientTimeout, client < proxy < database.

### 6.5 Closing

Most Lambda production issues come from outside the function code. Once you know how execution environments are created, frozen, and destroyed; how many of them can exist and how many database connections they open; and when the proxy pins those connections, most traps become predictable numbers. Java 25's AOT cache and SnapStart, SQS provisioned mode, and Managed Instances are all ways to trade money for cold-start and concurrency limits, and RDS Proxy is the valve that holds that concurrency down to what the database can carry. Start with three things today: Init Duration in `INIT_REPORT`, `Throttles` and `ConcurrentExecutions`, and `DatabaseConnectionsCurrentlySessionPinned`.
