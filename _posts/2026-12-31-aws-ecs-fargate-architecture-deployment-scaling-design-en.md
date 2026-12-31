---
layout: post
title: "AWS ECS Fargate in Production: Task Sizing, Native Blue/Green, ALB Draining & Managed Instances"
summary: "ECS Fargate in production: compute options, task sizing and pricing, native Blue/Green and Canary, ALB draining and SIGTERM, and autoscaling, from AWS docs of December 2026."
image: /img/og/aws-ecs-fargate-architecture-deployment-scaling-design-en.png
image_alt: "AWS ECS Fargate in Production: Task Sizing, Native Blue/Green, ALB Draining & Managed Instances"
category: Dev
lang: en
ref: aws-ecs-fargate-architecture-deployment-scaling-design
permalink: /en/posts/aws-ecs-fargate-architecture-deployment-scaling-design/
---

<dl class="facts">
  <div><dt>Task CPU</dt><dd class="long">0.25–32<small>vCPU</small></dd></div>
  <div><dt>Default ephemeral</dt><dd class="long">20<small>GiB</small></dd></div>
  <div><dt>stopTimeout max</dt><dd class="long">120<small>s</small></dd></div>
  <div><dt>Spot max discount</dt><dd class="long">70<small>%</small></dd></div>
</dl>

ECS Fargate is a way to run containers without managing servers. You write vCPU and memory on the task, AWS launches it, and you pay per second for what you use. Starting is simple; operating is where the trouble lives, and almost all of it comes from the **edges of the settings**. How big should a task be, how do you remove the 502s during a deployment, and what must the application do when Fargate Spot gives it two minutes' warning — every one of these is a fight with default values and timeouts buried across the documentation.

Between late 2025 and 2026 the ground around ECS shifted quite a bit. On **September 30, 2025** came **Amazon ECS Managed Instances**, combining EC2 instance capability with Fargate's operational simplicity. On **November 21, 2025** came **Amazon ECS Express Mode**, which turns a container image and a couple of roles into an ALB and an HTTPS URL. On the deployment side, **built-in Blue/Green without CodeDeploy** arrived on July 17, 2025, **Canary and Linear** on October 30, **one-click rollback (`StopServiceDeployment`)** on May 5, 2025, and a **Deployment Circuit Breaker with configurable thresholds** on July 1, 2026.

This post follows AWS documentation as of December 2026 (`docs.aws.amazon.com/AmazonECS/latest/developerguide/`, the API reference, and the Fargate and ECS pricing pages), in the order you meet these decisions in practice: choosing a compute option, sizing and pricing tasks, zero-downtime deployment, ALB draining and SIGTERM, autoscaling, and observability and troubleshooting. Dollar prices are US East (N. Virginia, us-east-1) unless noted.

1. Choosing compute — Fargate vs ECS Managed Instances vs EC2, and Express Mode
2. Fargate task sizing, storage and pricing — CPU and memory pairs, 20 GiB, Graviton, Savings Plans and Spot
3. Zero-downtime deployment — native Blue/Green, Canary and Linear, lifecycle hooks, the circuit breaker
4. ALB connection draining and graceful shutdown — the stop sequence that removes 502s
5. Autoscaling and capacity provider strategy — base and weight, target tracking
6. Observability, debugging, troubleshooting by symptom, and a 12-item checklist

## 1. Choosing compute — Fargate vs ECS Managed Instances vs EC2, and Express Mode

### 1.1 Three compute options, and what changed in 2025–2026

ECS compute is "where the container actually runs". There are three choices. **Fargate** is AWS-managed serverless compute: you pick only task-level vCPU and memory. **ECS Managed Instances**, announced September 30, 2025, puts EC2 instances in your own account while AWS handles provisioning, patching, and scaling. **Self-managed EC2** is the classic path: you choose instance types and counts, and run Auto Scaling groups and capacity providers yourself.

| Aspect | Fargate | ECS Managed Instances | EC2 (self-managed) |
|---|---|---|---|
| Unit of abstraction | Task (vCPU and GiB) | Task requirements → EC2 instances | EC2 instance |
| Billing | vCPU, memory, extra storage, per second (1-min minimum) | EC2 price + per-instance-type management fee | EC2 price |
| Instance choice | None | AWS picks cost-optimized types; you can specify types or attributes | You choose |
| Patching | AWS | AWS, 14-day patch cycle by default (instance lifetime can be longer due to draining); EC2 event windows for maintenance | Your AMI and patch pipeline |
| GPU and network-optimized | Not supported | Supported | Supported |
| Spot | Fargate Spot (up to 70% off) | EC2 Spot (up to 90% off, `capacityOptionType`) plus the management fee | EC2 Spot |
| Commit discounts | Compute Savings Plans (vCPU and memory) | RI and Savings Plans apply automatically to the EC2 part; fee is separate | RI and Savings Plans |
| A good fit for | Simple web services, variable traffic, small teams | GPU, special instances, steady high load, keeping EC2 discounts while shedding ops work | Fine control and hands-on cost optimization |

Managed Instances is "managed, but the EC2 is in your account". The instances are visible in your account and you keep your EC2 purchase options (On-Demand, RI, Compute Savings Plans, Spot, Capacity Reservations). In exchange there is a **per-instance management fee**. In the Oregon (us-west-2) example on the ECS pricing page, a `c6a.2xlarge` at $0.306/h carries a $0.037/h fee and a `c6a.4xlarge` at $0.612/h carries $0.073/h — roughly **12% of the On-Demand EC2 price**. The fee applies regardless of your EC2 purchase option, so RI and Savings Plans savings on EC2 do not shrink it.

Managed Instances did not support Spot at launch; **December 18, 2025** added EC2 Spot (up to 90% off). You set `capacityOptionType` to `ON_DEMAND` (default) or `SPOT` when creating the capacity provider, and the management fee applies on Spot too. You cannot change the purchase model of an existing capacity provider; create a new one. Patching starts on a **14-day cycle** (instance lifetime can be longer because of connection draining), and EC2 event windows let you schedule maintenance. In November 2026, **cross-instance and Spot consolidation** arrived, packing tasks from several underutilized instances onto fewer to cut cost even with a narrow set of instance types.

### 1.2 ECS Express Mode — an HTTPS service from three inputs

**Amazon ECS Express Mode** is a feature of ECS (not a separate product), announced November 21, 2025, that provisions the surrounding infrastructure a Fargate web service needs in one go. The inputs are three:

- a container image
- a task execution role (ECR pull, CloudWatch Logs, Secrets Manager)
- an infrastructure role (what ECS needs to create the ALB, target groups, security groups, and autoscaling)

One `create-express-gateway-service` call creates the `default` cluster (if missing), a task definition, the Fargate service, an ALB with an HTTPS (443) listener, least-privilege security groups, an Application Auto Scaling target tracking policy, and an AWS-provided URL of the form `https://<service>.ecs.<region>.on.aws`. There is no extra charge for Express Mode itself; you pay for the resources (Fargate, ALB, CloudWatch, data transfer).

| Express Mode default | Value | Note |
|---|---|---|
| Task size | Docs page: 1 vCPU and 2 GiB; API reference: 256 CPU and 512 MiB | The two docs disagree, so pass `--cpu` and `--memory` explicitly |
| Architecture and OS | `X86_64`, Linux, `FARGATE` | `ARM64` is selectable |
| Autoscaling | 60% CPU target, minimum 1 and maximum 20 tasks | Metrics: `AVERAGE_CPU`, `AVERAGE_MEMORY`, `REQUEST_COUNT_PER_TARGET` |
| Health check path | `/ping` | Change with `--health-check-path` |
| ALB sharing | Up to 25 services | Host-header listener rules share one ALB cost |
| Update deployment | Canary 5% → 3-minute bake → 100% | Rolls back automatically if ALB 4xx+5xx exceeds 1% on 2 datapoints within 3 minutes |

An Express Mode service is an ordinary ECS service. You can open its task definition in the console, add sidecars, raise resource limits, or change the canary settings with `update-service`. Still, if you will be tuning traffic distribution, security groups, and autoscaling yourself, building a standard ECS service from the start is easier to follow. Express Mode suits prototypes, internal tools, and services that need "an ALB and HTTPS right now".

```bash
aws ecs create-express-gateway-service \
  --service-name orders-web \
  --execution-role-arn arn:aws:iam::111122223333:role/ecsTaskExecutionRole \
  --infrastructure-role-arn arn:aws:iam::111122223333:role/ecsInfrastructureRole \
  --primary-container '{"image":"111122223333.dkr.ecr.ap-northeast-2.amazonaws.com/orders-web:1.0.0","containerPort":8080}' \
  --cpu 1024 --memory 2048 --cpu-architecture ARM64 \
  --health-check-path /actuator/health/readiness \
  --scaling-target '{"minTaskCount":2,"maxTaskCount":10,"autoScalingMetric":"AVERAGE_CPU","autoScalingTargetValue":60}'
```

To bring your own task definition, the container must be named `Main` with a single TCP port mapping, and when you pass `taskDefinitionArn` you cannot also pass `primaryContainer`, `cpu`, `memory`, and so on.

### 1.3 Which compute to pick

```mermaid
flowchart TB
  A["ECS workload"] --> B{"GPU, special instances<br/>or fixed performance?"}
  B -->|"Yes"| C["ECS Managed Instances<br/>EC2 price + management fee"]
  B -->|"No"| D{"Steady high load with<br/>RI or Savings Plans?"}
  D -->|"Yes"| E["Managed Instances or EC2<br/>compare discounts and ops effort"]
  D -->|"No"| F{"Need ALB, HTTPS and<br/>autoscaling quickly?"}
  F -->|"Yes"| G["Express Mode<br/>Fargate · no extra charge"]
  F -->|"No"| H["Standard Fargate service<br/>size and deploy it yourself"]
```

The test is simple. Intermittent or unpredictable traffic, a small team, no ops staff — Fargate. Running around the clock with existing RI or Savings Plans, or needing GPU or network-optimized instances — Managed Instances is the next step after Fargate. Needing instance-level tuning (kernel parameters, host volumes, daemons) — manage EC2 yourself. Both Fargate and Managed Instances use the same `awsvpc` networking model, so [VPC, NAT and PrivateLink design](/en/posts/aws-vpc-nat-gateway-privatelink-networking-design/) applies unchanged. For splitting task and execution roles, see [IAM least-privilege design](/en/posts/aws-iam-least-privilege-policy-evaluation-sts-design/).

## 2. Fargate task sizing, storage and pricing — CPU and memory pairs, 20 GiB, Graviton, Savings Plans and Spot

### 2.1 Task CPU and memory pairs, and platform versions

Fargate sizes a task with the **task-level** `cpu` and `memory` in the task definition. Container-level `cpu` divides the task CPU among containers, and the supported pairs are fixed.

| CPU | Memory | OS |
|---|---|---|
| 256 (0.25 vCPU) | 512 MiB, 1 GB, 2 GB | Linux |
| 512 (0.5 vCPU) | 1–4 GB in 1 GB steps | Linux |
| 1024 (1 vCPU) | 2–8 GB in 1 GB steps | Linux, Windows |
| 2048 (2 vCPU) | 4–16 GB in 1 GB steps | Linux, Windows |
| 4096 (4 vCPU) | 8–30 GB in 1 GB steps | Linux, Windows |
| 8192 (8 vCPU) | 16–60 GB in 4 GB steps | Linux, platform 1.4.0+ |
| 16384 (16 vCPU) | 32–120 GB in 8 GB steps | Linux, platform 1.4.0+ |
| 32768 (32 vCPU) | 60 GB, 120 GB, 244 GB | Linux, platform 1.4.0+ |

The Linux `LATEST` platform version is **1.4.0**, and 1.3.0 was deprecated on June 15, 2026. Eight vCPUs and above, more than 20 GiB of ephemeral storage, and SOCI lazy image loading all need 1.4.0 or later. Windows containers start at 1 vCPU and go up to 4 vCPU (30 GB). Fargate also rejects a clear list of task definition parameters — `privileged`, `gpu`, `ipcMode`, `links`, `extraHosts`, `dnsServers`, `dnsSearchDomains`, `dockerSecurityOptions`, `maxSwap`, `swappiness`, `placementConstraints`, and `disableNetworking` are not available — and the network mode is always `awsvpc`. `volumes` supports bind mounts only; `dockerVolumeConfiguration` does not work.

The open-file limit defaults to **65535** soft and hard, and `ulimits` `nofile` can raise it to **1048576**. If an HTTP server handles many concurrent connections, check this first. Trim image size and layers as in [Spring Boot Docker image optimization](/en/posts/spring-boot-docker-image-optimization/), and on 1.4.0 upload a SOCI index to the same ECR repository so Fargate can start the container before the whole image arrives (ECR private, gzip or uncompressed images only, no zstd, SOCI Index Manifest v2 recommended).

### 2.2 The 20 GiB of ephemeral storage and beyond

Linux Fargate tasks on platform 1.4.0 or later get **20 GiB** of ephemeral (bind mount) storage by default. Set `ephemeralStorage.sizeInGiB` in the task definition to raise it to **21–200 GiB**; only the amount above 20 GiB is billed per GB-hour.

- **The container image counts against it.** Both the pulled compressed image and the uncompressed image sit on this storage, so usable space is the allocation minus the image.
- Tasks started on or after May 28, 2020 (1.4.0+) are encrypted with **AES-256**, using an AWS-owned key or a customer managed KMS key.
- Since November 18, 2022, usage is reported through the Task Metadata Endpoint v4 and to Container Insights as `ephemeralStorage` metrics.
- Space Fargate reserves is not billed and does not show in the metrics, but it is visible in `df`.
- For persistent storage, attach **EBS volumes** (block) or **EFS** (shared file system) to the same ECS task. Ephemeral storage disappears when the task stops.

Windows containers do not support expanding ephemeral storage.

### 2.3 How Fargate pricing works — per second, and a 20% Graviton edge

Fargate pricing has five independent dimensions: **requested vCPU, memory, OS, architecture, and extra storage**. Billing runs per second, rounded up, **from the start of the container image pull until the task terminates** — with a one-minute minimum on Linux and a five-minute minimum on Windows. Image pull time before your app starts is billed, and a short batch job still pays for a minute.

| Item (us-east-1, Dec 2026) | Linux/X86 | Linux/ARM (Graviton) | Note |
|---|---|---|---|
| vCPU | $0.04048 / vCPU-hour | $0.03238 / vCPU-hour | ARM about 20% cheaper |
| Memory | $0.004445 / GB-hour | $0.00356 / GB-hour | ARM about 20% cheaper |
| Windows CPU | $0.0915 / vCPU-hour | — | Windows is X86 only |
| Windows OS license | $0.046 / vCPU-hour | — | A separate dimension from CPU |
| Windows memory | $0.01 / GB-hour | — | — |
| Extra ephemeral storage | $0.00011088 / GB-hour | Same | Above 20 GiB only |

For one 1 vCPU, 2 GB service running all month (730 hours), Linux/X86 costs `(0.04048 + 2×0.004445) × 730 ≈ $36.04` and ARM costs `(0.03238 + 2×0.00356) × 730 ≈ $28.84`. At 4 vCPU and 8 GB the gap widens to about $144.15 versus $115.36. Switching to ARM is `cpuArchitecture: ARM64` plus an arm64 image (or multi-arch build); Java images with native libraries or JNI need their dependencies rebuilt for arm64.

Attaching a **public IPv4 address** to tasks adds an hourly charge, on top of CloudWatch Logs, data transfer, and the ALB. Private subnets with NAT, or with ECR and S3 interface and gateway endpoints, are often cheaper than public IPs.

### 2.4 Savings Plans and Fargate Spot

There are two ways to cut Fargate cost, and they combine.

| Option | Discount | Applies to | Watch out |
|---|---|---|---|
| Compute Savings Plans (1 year) | About 17–26% | vCPU and memory on EC2, Lambda, and Fargate, any Region or family | An hourly dollar commitment; unused commitment is money lost |
| Compute Savings Plans (3 years) | Up to about 52% | Same | The ECS pricing page says 52%, the Fargate pricing page says "up to 50%" |
| Fargate Spot | Up to 70% | Linux/X86 and ARM, **Amazon ECS only** | Two-minute termination warning; tasks wait or retry when capacity is short. Savings Plans do not apply to Spot usage |

Savings Plans discount **only Fargate vCPU and memory**; the Windows OS license fee is not discounted. The Fargate Spot discount applies to the whole task cost. So the usual pattern is Savings Plans for the baseline and Fargate Spot for the burst. Note that Fargate does not fall back to On-Demand when Spot capacity is short: the service retries launching tasks until Spot capacity appears, and a service with a single task stays down meanwhile. When mixing Spot, keep an On-Demand `base` with headroom (Section 5.1).

### 2.5 Picking a task size — JVMs and sidecars

Fargate sizing is not about "CPU utilization" but about **peak memory and latency**. Memory is a hard limit: exceed it and the task is OOM-killed and ends up `STOPPED` (exit code 137). CPU is shared across containers in proportion to their requests within the task limit.

- Java 21+ is container-aware (`UseContainerSupport`) by default, so set the heap with `-XX:MaxRAMPercentage=70~75` and leave the rest for metaspace, thread stacks, and direct buffers. Hard-coding `-Xmx` means rebuilding the image every time you change the task size.
- Sidecars (a log router, Envoy proxy, OTel collector) draw memory and CPU from the same task. A FireLens Fluent Bit sidecar alone should be given 128–256 MiB.
- 0.25 and 0.5 vCPU tasks are too small for a JVM. Start Spring Boot services at 1 vCPU and 2 GiB, then trim based on the peak `MemoryUtilization` in Container Insights.
- Collect per-task `MemoryUtilization` and `CpuUtilization` from Container Insights (Section 6.2) for about two weeks and keep the p95 within 70% of the task size.

## 3. Zero-downtime deployment — native Blue/Green, Canary and Linear, lifecycle hooks, the circuit breaker

### 3.1 Four deployment strategies

An ECS service has a deployment controller of `ECS` (default) or `EXTERNAL` (CodeDeploy). The built-in strategies added in 2025–2026 all run under the `ECS` controller and are chosen with `deploymentConfiguration.strategy`.

| Strategy | Traffic shift | Rollback | Resources during deploy | Good for |
|---|---|---|---|---|
| `ROLLING` (default) | Start new tasks, replace old ones one at a time | Re-launch failed tasks or request `ROLLBACK` | Up to `maximumPercent` (default 200%) | Most services; simplicity |
| `BLUE_GREEN` | Run Blue and Green together, then switch. Can validate with a test listener | Instant return to Blue within the bake time | Double (up to 200%) | Zero downtime, instant rollback, pre-shift test traffic |
| `CANARY` | Send a small share (default 5%) to Green, then 100% after the bake | Automatic on alarm or hook failure | Double | Exposing a few users first to reduce risk |
| `LINEAR` | Shift in equal steps (default 10%) up to 100% | Rollback on failure during any step bake | Double | Smooth, gradual shifts for evenly loaded services |

Built-in Blue/Green launched July 17, 2025, runs **inside the ECS service without CodeDeploy** at no extra charge. It works for services behind an ALB, NLB, ECS Service Connect, or VPC Lattice. Rolling updates are paced by `minHealthyPercent` (default 100%) and `maximumPercent` (default 200%). The default `minimumHealthyPercent=100` means "do not stop old tasks until new tasks are healthy" — zero downtime, at the cost of briefly running at 200% capacity. Setting `maximumPercent=100` and `minimumHealthyPercent=50` to save cost leaves a window where capacity is cut in half.

### 3.2 Native Blue/Green — six phases and lifecycle hooks

Blue/Green keeps service revisions immutable and launches a Green revision alongside Blue. The load balancer (ALB, NLB, Service Connect, or Lattice) moves traffic, and ECS walks through six phases.

1. **Preparation** — create and prepare the Green environment next to Blue.
2. **Deployment** — launch new tasks on the Green revision (Blue keeps 100% of traffic).
3. **Testing** — validate Green with a test listener or test traffic.
4. **Traffic shift** — move production traffic to Green, all at once, canary, or linear.
5. **Monitoring (bake)** — keep Blue and Green running during the bake time while watching metrics, alarms, and hooks. Roll back to Blue on problems.
6. **Completion** — clean up the Blue tasks.

```mermaid
flowchart TB
  A["PRE_SCALE_UP<br/>hook · validate"] --> B["SCALE_UP<br/>launch Green tasks<br/>health checks"]
  B --> C["POST_SCALE_UP<br/>hook"]
  C --> D["TEST_TRAFFIC_SHIFT<br/>validate via test listener"]
  D --> E["PRE/PRODUCTION_TRAFFIC_SHIFT<br/>Blue to Green"]
  E --> F["BAKE_TIME<br/>Blue and Green together"]
  F -->|"alarm or hook fails"| G["Rollback to Blue"]
  F -->|"healthy"| H["CLEAN_UP<br/>stop Blue"]
```

Every phase accepts **lifecycle hooks**. There are two kinds. A **Lambda hook** invokes a Lambda for smoke tests, metric queries, or approval calls, and fails the deployment (triggering rollback) if it fails. A **pause hook** halts the deployment until a person calls `ContinueServiceDeployment`.

| Lifecycle stage | Meaning | Hook |
|---|---|---|
| `RECONCILE_SERVICE` | Reconcile before a new deployment when more than one revision is active | Yes |
| `PRE_SCALE_UP` | Before Green starts; Blue serves 100% | Yes |
| `SCALE_UP` | Green tasks are launched | No |
| `POST_SCALE_UP` | Green started; traffic still on Blue | Yes |
| `TEST_TRAFFIC_SHIFT` | Shift test traffic to Green | Lambda only |
| `POST_TEST_TRAFFIC_SHIFT` | Test traffic shift complete | Yes |
| `PRE_PRODUCTION_TRAFFIC_SHIFT` | Before each production traffic shift (every step for Canary and Linear) | Yes |
| `PRODUCTION_TRAFFIC_SHIFT` | Production traffic shift | Lambda only |
| `POST_PRODUCTION_TRAFFIC_SHIFT` | Production shift complete | Yes |
| `BAKE_TIME` | Blue and Green run together | No |
| `CLEAN_UP` | Blue cleaned up | No |

Know the clocks. Each stage can last up to **24 hours**, pause hooks up to **20,160 minutes (14 days)**, and the whole deployment up to **30 days**. CloudFormation adds an overall 36-hour limit. Blue/Green with an NLB adds **10 minutes** to both `TEST_TRAFFIC_SHIFT` and `PRODUCTION_TRAFFIC_SHIFT`. Blue/Green runs both revisions at once, so Fargate cost briefly doubles, and the Blue revision is not cleaned up until `CLEAN_UP`.

### 3.3 Canary and Linear — added October 30, 2025

With **Canary** and **Linear** built into ECS on October 30, 2025, traffic splitting that once needed CodeDeploy can be done in ECS alone. The settings go in `canaryConfiguration` and `linearConfiguration` of `deploymentConfiguration`.

| Setting | Canary | Linear |
|---|---|---|
| Percentage | `canaryPercent` (0.1–100 in 0.1 steps, default **5.0**) | `stepPercent` (3.0–100 in 0.1 steps, default **10.0**) |
| Wait | `canaryBakeTimeInMinutes` (0–1440 min, default **10**) | `stepBakeTimeInMinutes` (0–1440 min, default **6**), not applied after 100% |
| Shift pattern | Send the canary share, then all 100% at once | Repeat equal steps until 100% |
| Hook calls | `PRODUCTION_TRAFFIC_SHIFT` and `PRE_PRODUCTION_TRAFFIC_SHIFT` fire at every shift step | Same |
| Express Mode default | 5%, 3-minute bake | — |

```bash
aws ecs update-service --cluster prod --service orders-api \
  --task-definition orders-api:42 \
  --deployment-configuration '{
    "strategy":"CANARY",
    "canaryConfiguration":{"canaryPercent":5.0,"canaryBakeTimeInMinutes":10},
    "alarms":{"alarmNames":["orders-api-5xx","orders-api-p99-latency"],"rollback":true}
  }'
```

Canary shows the new revision to a small share for a while and then moves everyone, cutting the risk of exposing users first. Linear moves traffic in even steps, which suits high peak traffic and services where throughput differs per task. Both need a `deploymentController` of `ECS`, and rollback comes from alarms, hooks, or `StopServiceDeployment`.

### 3.4 The Deployment Circuit Breaker — configurable since July 1, 2026

The Deployment Circuit Breaker marks a deployment `FAILED` when new tasks cannot reach a healthy state (and, with rollback enabled, returns to the last successful deployment). It decides in two stages. **Stage 1** watches whether new tasks transition to `RUNNING`. **Stage 2** watches whether `RUNNING` tasks pass ELB health checks, Cloud Map service health checks, and container health checks.

Since July 1, 2026 you can choose how failures are counted and what the threshold is.

| Setting | Value | Meaning |
|---|---|---|
| `resetOnHealthyTask` | `true` (default) | Consecutive model: a healthy task resets the failure count to 0 |
| | `false` | Cumulative model: failures accumulate even when healthy tasks start |
| `thresholdConfiguration.type` | `BOUNDED_PERCENT` (default) | `value% × desiredCount`, clamped between **3 and 200** |
| | `UNBOUNDED_PERCENT` | Uncapped percentage (value 1–100), for large services |
| | `COUNT` | Fixed number of failures regardless of desired count |
| `value` | Default 50 | Percent for the percentage types, a count for `COUNT` |

So the default (`BOUNDED_PERCENT` 50, consecutive) needs **three failures** even when desired count is 1. In development or staging, lower it to `COUNT` 2 with cumulative for faster rollback; for apps with unstable startups, keep the default or go higher.

```bash
aws ecs create-service --cluster prod --service-name orders-api --desired-count 4 \
  --deployment-configuration \
    "deploymentCircuitBreaker={enable=true,rollback=true,resetOnHealthyTask=false,thresholdConfiguration={type=COUNT,value=3}}" \
  --task-definition orders-api:42 --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[subnet-aaa,subnet-bbb],securityGroups=[sg-ccc],assignPublicIp=DISABLED}"
```

Manual rollback uses `StopServiceDeployment` (`stop-service-deployment --stop-type ROLLBACK`), added May 5, 2025. When neither alarms nor the circuit breaker catch a failure (a bug that returns wrong data), one click in the console or one API call returns the service to the last revision that reached steady state. It works even if rollback was not configured, and the states flow `ROLLBACK_REQUESTED → ROLLBACK_IN_PROGRESS → ROLLBACK_SUCCESSFUL`. The health-check foundations are the same as in [Kubernetes probes and resources](/en/posts/k8s-probes-and-resources-design/).

## 4. ALB connection draining and graceful shutdown — the stop sequence that removes 502s

### 4.1 The order a task stops in

A Fargate task moves `RUNNING → DEACTIVATING → STOPPING → STOPPED`. When a service stops a task, ECS first **DEACTIVATING**: it deregisters the task from the load balancer target group and waits for the target to go from `draining` to `unused`. Then **STOPPING**: it sends the container `STOPSIGNAL` (default `SIGTERM`), waits `stopTimeout`, and sends `SIGKILL`.

```mermaid
sequenceDiagram
  participant ECS as ECS service
  participant TG as ALB target group
  participant App as Container
  ECS->>TG: Deregister target
  Note over TG: draining · new requests go elsewhere
  TG-->>App: Existing connections keep serving
  TG-->>ECS: unused reached (deregistration delay)
  ECS->>App: Send SIGTERM
  App-->>App: Graceful shutdown up to stopTimeout
  ECS->>App: Send SIGKILL if still alive
  Note over ECS: STOPPED
```

The important part is that **draining happens before SIGTERM**. By the time the app receives SIGTERM, the ALB is no longer sending it new requests. If you still see 502s during a deployment, it is usually one of three things: the app died before its target became `unused` (draining too short), the task received SIGTERM and exited without finishing in-flight requests, or a new task took traffic without passing (or after failing just after passing) its health check.

### 4.2 Two timers — deregistration delay and stopTimeout

| Parameter | Where | Default | Range | Note |
|---|---|---|---|---|
| `deregistration_delay.timeout_seconds` | ALB target group | **300 s** | 0–3600 s | With no in-flight requests or active connections deregistration completes immediately, but the status still shows `draining` until the timeout |
| `stopTimeout` | Container definition | **30 s** | 2–120 s (Fargate) | From `SIGTERM` to `SIGKILL`. Linux platform 1.3.0+ |
| `healthCheckGracePeriodSeconds` | ECS service | 0 | — | Startup grace during which health check failures are ignored for new tasks |
| Health check interval, timeout, thresholds | ALB target group | 30 s, 5 s, 5 healthy, 2 unhealthy | Target group settings | A JVM taking over 5 s to answer accumulates failures |
| `idle_timeout.timeout_seconds` | ALB | 60 s | 1–4000 s | When the ALB closes idle keep-alive connections |

The timers apply in order. Worst case, stopping a task takes **draining (deregistration delay) + stopTimeout**, and draining already waits for in-flight requests, so almost nothing is left when SIGTERM arrives. Treat `stopTimeout` as the time for what remains after draining: handling SIGTERM, closing pools, flushing logs.

In practice the settings split by service shape:

- **Ordinary APIs** (p99 of 1–2 s): draining 30–60 s, `stopTimeout` 30 s, app graceful timeout 20–25 s. The 300 s default only slows deployments; shorten it.
- **Long requests, uploads, streams** (minutes to tens of minutes): draining longer than the longest request (for example 600 s). Fargate Spot is not an option here (Section 4.3).
- **Internal APIs with only fast responses**: keep draining short (10–30 s); avoid values like 5 s that AWS docs warn about, since long requests will turn into 5xx.

### 4.3 Fargate Spot's two-minute warning — SIGTERM is the shutdown signal

When a Fargate Spot task is reclaimed, a **two-minute termination warning** arrives as an EventBridge task state change event, and `SIGTERM` goes to the containers at the same time. That `SIGTERM` does not wait for draining; it comes **with the warning**. On top of that, the docs still note that Fargate Spot tasks may not be deregistered from the target group until the task reaches `STOPPED`. Do not expect the on-demand ordering.

1. **Keep draining under 120 seconds** — set `deregistration_delay.timeout_seconds` to 60–90 s. Both deregistration and termination must finish within two minutes.
2. **Guarantee deregistration in the SIGTERM handler** — have the app's SIGTERM handler call `DeregisterTargets` once, or run a Lambda on the EventBridge task state change (`StopCode=TerminationNotice`) to deregister. Then wait out the draining period before closing the server.
3. **`stopTimeout` at or below 120 seconds** — the Fargate maximum, which also fits the two minutes from the warning.
4. **Keep an On-Demand minimum in `base`** — a service on Spot alone can end up with no tasks at all when capacity is short (Section 5.1).

### 4.4 Spring Boot 4 and containers — making sure SIGTERM reaches the app

As on EC2, but in a container the first question is whether **SIGTERM reaches the Java process**.

- **Exec form ENTRYPOINT**: write `ENTRYPOINT ["java","-jar","/app/app.jar"]` as a JSON array. Shell form (`ENTRYPOINT java -jar ...`) makes `/bin/sh -c` PID 1 and it may not forward SIGTERM to the child. Leave `STOPSIGNAL SIGTERM` (the default) as is.
- **Spring Boot settings**: enable `server.shutdown: graceful` and `spring.lifecycle.timeout-per-shutdown-phase: 25s`. That value must be shorter than `stopTimeout` (say 30 s) so SIGKILL never cuts it off.
- **Tomcat keep-alive vs ALB idle timeout**: if Tomcat's keep-alive is shorter than the ALB `idle_timeout` (default 60 s), the ALB tries to reuse a connection Tomcat has already closed, producing intermittent 502s. Set `server.tomcat.keep-alive-timeout: 65s` (longer than the ALB) or shorten the ALB idle timeout.
- **Startup grace**: if the JVM takes 30–60 s to boot, set `healthCheckGracePeriodSeconds` longer than that, and expose health on a readiness path (`/actuator/health/readiness`). ALB health checks need `healthyThreshold` consecutive successes, so the grace period must cover "boot plus a passing health check".

```yaml
server:
  shutdown: graceful
  tomcat:
    keep-alive-timeout: 65s
spring:
  lifecycle:
    timeout-per-shutdown-phase: 25s
management:
  endpoint:
    health:
      probes:
        enabled: true
  endpoints:
    web:
      exposure:
        include: health,info,prometheus
```

| When the 502 happens | What to check | Fix |
|---|---|---|
| Only on old tasks during a deploy | Draining shorter than requests, no SIGTERM handling | Increase draining, enable graceful shutdown |
| Right after a new task starts | Health check path, grace period, healthy threshold | Tune `healthCheckGracePeriodSeconds`, `healthyThreshold` |
| Intermittent in normal traffic | keep-alive timeout mismatch, app closing mid-request | Tomcat keep-alive > ALB idle timeout |
| One target keeps failing | Container listening on `127.0.0.1` only, port mapping wrong | Bind `0.0.0.0`, check target group port |
| Only part of the fleet during a deploy | Capacity short via `maximumPercent` or `minimumHealthyPercent` | Keep `minHealthyPercent` 100, `maximumPercent` 200 |

## 5. Autoscaling and capacity provider strategy — base and weight, target tracking

### 5.1 Capacity provider strategy — base and weight

A Fargate cluster has the `FARGATE` and `FARGATE_SPOT` capacity providers by default. The **capacity provider strategy** on a service gives each provider a `base` and a `weight`.

| Field | Meaning | Default |
|---|---|---|
| `capacityProvider` | `FARGATE`, `FARGATE_SPOT`, or a Managed Instances capacity provider ARN | — |
| `base` | Minimum number of tasks always kept on this provider; filled first | 0 |
| `weight` | Relative share of the tasks left after `base` is filled | 0 |

For example, with `desiredCount=10`, `FARGATE base=2 weight=1`, and `FARGATE_SPOT weight=3`, two tasks are always On-Demand and the other eight split 1:3 — two On-Demand and six Spot. A provider with a `base` always keeps that many, so core capacity survives even when Spot is empty.

```json
[
  { "capacityProvider": "FARGATE", "base": 2, "weight": 1 },
  { "capacityProvider": "FARGATE_SPOT", "weight": 3 }
]
```

```bash
aws ecs create-service --cluster prod --service-name orders-api \
  --task-definition orders-api:42 --desired-count 10 \
  --capacity-provider-strategy \
    capacityProvider=FARGATE,base=2,weight=1 capacityProvider=FARGATE_SPOT,weight=3 \
  --network-configuration "awsvpcConfiguration={subnets=[subnet-aaa,subnet-bbb],securityGroups=[sg-ccc]}"
```

In Terraform, repeat the `capacity_provider_strategy` block on `aws_ecs_service`.

```hcl
resource "aws_ecs_service" "orders" {
  name            = "orders-api"
  cluster         = aws_ecs_cluster.prod.id
  task_definition = aws_ecs_task_definition.orders.arn
  desired_count   = 10

  capacity_provider_strategy {
    capacity_provider = "FARGATE"
    base              = 2
    weight            = 1
  }
  capacity_provider_strategy {
    capacity_provider = "FARGATE_SPOT"
    weight            = 3
  }
}
```

Three cautions. ① You cannot pass `launchType` and `capacityProviderStrategy` **together**. ② `base` outranks `weight`, and a provider with a `base` and `weight=0` gets no excess tasks. ③ A cluster-level default (`defaultCapacityProviderStrategy`) saves repeating this per service; for Managed Instances, attach the capacity provider to the cluster before adding it to the strategy.

### 5.2 Service Auto Scaling — target tracking

ECS service autoscaling is done by **Application Auto Scaling**. The scalable target is `ecs:service:DesiredCount`; register minimum and maximum tasks, then attach a target tracking policy.

| Metric | PredefinedMetricType | Good for | Watch out |
|---|---|---|---|
| Average service CPU | `ECSServiceAverageCPUUtilization` | Ordinary CPU-bound services | Blind to memory bottlenecks |
| Average service memory | `ECSServiceAverageMemoryUtilization` | JVMs with high GC or cache memory | Memory can stay high after load drops |
| Requests per target | `ALBRequestCountPerTarget` | I/O-bound services with low CPU | Set `ResourceLabel` exactly as `app/<ALB>/<target group>` |

```mermaid
flowchart TB
  A["CloudWatch metrics per minute<br/>CPU · memory · requests"] --> B{"Above target?"}
  B -->|"Yes"| C["Scale out<br/>add tasks · no cooldown"]
  B -->|"No"| D{"10% or more below target?"}
  D -->|"Yes · scale-in cooldown elapsed"| E["Scale in<br/>default cooldown 300 s"]
  D -->|"No"| F["Hold"]
```

Target tracking is aggressive scaling out and conservative scaling in. When the metric passes the target it adds capacity right away; when it drops it will not remove a task if doing so would push the metric back over the target, and only scales in when the metric stays **more than 10% below** the target. The default cooldown for ECS services is **300 seconds** for both scale-out and scale-in, and with several policies it scales out if **any** wants out and in only if **all** are ready to scale in.

```bash
aws application-autoscaling register-scalable-target \
  --service-namespace ecs --resource-id service/prod/orders-api \
  --scalable-dimension ecs:service:DesiredCount \
  --min-capacity 4 --max-capacity 40

aws application-autoscaling put-scaling-policy \
  --policy-name orders-api-cpu --policy-type TargetTrackingScaling \
  --service-namespace ecs --resource-id service/prod/orders-api \
  --scalable-dimension ecs:service:DesiredCount \
  --target-tracking-scaling-policy-configuration '{
    "TargetValue": 60.0,
    "PredefinedMetricSpecification": {
      "PredefinedMetricType": "ECSServiceAverageCPUUtilization"
    },
    "ScaleOutCooldown": 60,
    "ScaleInCooldown": 300
  }'

aws application-autoscaling put-scaling-policy \
  --policy-name orders-api-alb --policy-type TargetTrackingScaling \
  --service-namespace ecs --resource-id service/prod/orders-api \
  --scalable-dimension ecs:service:DesiredCount \
  --target-tracking-scaling-policy-configuration '{
    "TargetValue": 800.0,
    "PredefinedMetricSpecification": {
      "PredefinedMetricType": "ALBRequestCountPerTarget",
      "ResourceLabel": "app/orders-alb/1234567890abcdef/targetgroup/orders-tg/abcdef1234567890"
    },
    "ScaleOutCooldown": 60,
    "ScaleInCooldown": 300
  }'
```

Field notes:

- ECS publishes metrics every minute, and a new task takes about 30–90 s to start (Fargate launch, JVM, health check). A sudden surge can outrun target tracking. If peaks happen at known times, pre-scale with **scheduled scaling**.
- A CPU target of 50–60% is reasonable. If you use larger tasks and CPU utilization reads low, `ALBRequestCountPerTarget` gives a more accurate basis.
- If a task must not be scaled in while it finishes long work, use `UpdateTaskProtection` (task scale-in protection). Extend it with `expiresInMinutes` and clear it with `ProtectionEnabled=false` when the work is done.
- Keeping `minimumHealthyPercent` at its default 100% preserves old tasks even when scale-in overlaps a deployment.

### 5.3 How scaling, deployment, and Spot interact

Scaling and deployment share the same `desiredCount`. The `BOUNDED_PERCENT` circuit breaker recomputes its threshold from the **latest desired count** during a deployment (so scaling out raises the tolerated failures), while `maximumPercent` caps running plus pending tasks. A service with a large Fargate Spot share asks for more Spot capacity as it scales out, so leave On-Demand headroom in `base` and set `maxCapacity` a bit above the Spot capacity you can reasonably expect. When capacity is short, ECS leaves tasks `PENDING` and retries, and `CPUUtilization` can look low during that time.

## 6. Observability, debugging, troubleshooting by symptom, and a 12-item checklist

### 6.1 Logs — awslogs and FireLens

Fargate supports three log drivers: `awslogs`, `splunk`, and `awsfirelens`. `awslogs` (CloudWatch Logs) is the simplest; when you need naming rules, field processing, or routing to several destinations, use **FireLens** (a Fluent Bit sidecar).

```json
{
  "containerDefinitions": [
    {
      "name": "app",
      "image": "111122223333.dkr.ecr.ap-northeast-2.amazonaws.com/orders-api:42",
      "essential": true,
      "portMappings": [{ "containerPort": 8080 }],
      "stopTimeout": 30,
      "logConfiguration": {
        "logDriver": "awsfirelens",
        "options": {
          "Name": "cloudwatch",
          "region": "ap-northeast-2",
          "log_group_name": "/ecs/orders-api",
          "log_stream_prefix": "app/",
          "auto_create_group": "true"
        }
      }
    },
    {
      "name": "log_router",
      "image": "public.ecr.aws/aws-observability/aws-for-fluent-bit:stable",
      "essential": true,
      "firelensConfiguration": { "type": "fluentbit" },
      "memoryReservation": 128
    }
  ]
}
```

With `awslogs`, always set `awslogs-group`, `awslogs-region`, and `awslogs-stream-prefix`, and confirm the task execution role has `logs:CreateLogStream` and `logs:PutLogEvents`. When logs are missing, check execution role permissions and the log group Region first.

### 6.2 Container Insights and service metrics

Turning on **CloudWatch Container Insights** gathers cluster, service, and task level CPU, memory, network, and storage metrics and logs into dashboards. Fargate emits per-task `CpuUtilization`, `MemoryUtilization`, `NetworkRxBytes`, `NetworkTxBytes`, `StorageReadBytes`, and `StorageWriteBytes`, and since November 18, 2022 it also reports ephemeral storage reserved and used. For finer container-level metrics, consider the enhanced observability option (extra cost).

The ECS service metrics used for autoscaling (`CPUUtilization`, `MemoryUtilization`) are published separately every minute. They appear even without Container Insights, so if autoscaling is all you need, you do not have to enable the full Container Insights experience.

### 6.3 ECS Exec — a shell without SSH

**ECS Exec** attaches a shell to a running container through an AWS Systems Manager (SSM) session. You do not open SSH or a bastion host, and session input and output can be logged to S3 or CloudWatch Logs. Three requirements:

1. Enable `enableExecuteCommand` on the service or task (`aws ecs update-service --enable-execute-command`). It does not apply to tasks already running, so start new tasks with `--force-new-deployment`.
2. Give the task role `ssmmessages:CreateControlChannel`, `ssmmessages:CreateDataChannel`, `ssmmessages:OpenControlChannel`, and `ssmmessages:OpenDataChannel`.
3. Install the Session Manager plugin locally.

```bash
aws ecs execute-command --cluster prod --task 0a1b2c3d4e5f \
  --container app --interactive --command "/bin/sh"
```

Use ECS Exec mainly on Fargate Linux tasks, and in production keep an audit trail of who connected and when via CloudTrail and session logs.

### 6.4 Task Metadata Endpoint v4 — how a container reads its own details

Inside a Fargate task there is an `ECS_CONTAINER_METADATA_URI_V4` environment variable pointing at a link-local address (`http://169.254.170.2/v4/...`) for task and container details. Use it to put the task ID into log correlation fields, or for the app to check ephemeral storage usage and resource limits.

```bash
curl -s "$ECS_CONTAINER_METADATA_URI_V4/task" | jq '{TaskARN, Family, Revision, AvailabilityZone, Limits, containers: [.Containers[] | {Name, Limits, Health}]}'
curl -s "$ECS_CONTAINER_METADATA_URI_V4/task/stats" | jq '.ephemeralStorage'
```

The response includes `TaskARN`, `Family`, `Revision`, `DesiredStatus`, `Limits` (CPU and memory), `Containers` (name, image, health, limits), and `AvailabilityZone`. The endpoint is reachable only from inside the task and returns `429` when requests pile up, so read it once and cache rather than calling it per request.

### 6.5 Diagnostic commands

```bash
aws ecs describe-services --cluster prod --services orders-api \
  --query 'services[0].{desired:desiredCount,running:runningCount,pending:pendingCount,deployments:deployments[].{status:status,rollout:rolloutState,reason:rolloutStateReason}}'

aws ecs describe-tasks --cluster prod --tasks <task-arn> \
  --query 'tasks[0].{last:lastStatus,stop:stopCode,reason:stoppedReason,containers:containers[].{name:name,exit:exitCode,reason:reason,health:healthStatus}}'

aws elbv2 describe-target-health --target-group-arn <target-group-arn>
aws ecs list-service-deployments --cluster prod --service orders-api
aws logs tail /ecs/orders-api --follow --since 15m
```

### 6.6 Troubleshooting by symptom

| Symptom | Likely cause | Check and fix |
|---|---|---|
| Task `STOPPED`, exit code 137 | OOM kill, or SIGKILL after `stopTimeout` | Peak `MemoryUtilization`, `MaxRAMPercentage`, larger task |
| Task `STOPPED`, exit code 143 | Exited on SIGTERM | Align with deploy, scale-in, or Spot reclaim timing |
| Task `STOPPED`, exit code 1 | App failed to start (config, DB, env) | First exception in CloudWatch Logs, `stoppedReason` |
| `ResourceInitializationError: unable to pull secrets or registry auth` | Execution role short, or no ECR, Secrets Manager, SSM endpoint or NAT in the private subnet | Execution role policies and VPC endpoints |
| Tasks stay `PENDING` | Fargate Spot capacity short, subnet IPs exhausted, ENI limits | Service events, add On-Demand `base`, check subnet CIDR |
| 502 only during deployments | Draining, SIGTERM, or health check grace | Tune the timers in Sections 4.2–4.4 and graceful shutdown |
| Intermittent 502 in normal traffic | keep-alive mismatch, app closing connections first | Tomcat keep-alive > ALB idle timeout |
| New task unhealthy at the ALB | Health check path or port mismatch, 5 s timeout exceeded | `/actuator/health/readiness`, `healthCheckGracePeriodSeconds`, timeout |
| Deployment goes `FAILED` fast | Circuit breaker threshold too low, tasks failing to start | `rolloutStateReason`, adjust `thresholdConfiguration` |
| No scale-out | No metrics yet, 300 s cooldown, wrong `ResourceLabel`, `maxCapacity` reached | CloudWatch metrics, `describe-scalable-targets`, policy |
| `No space left on device` | Image plus logs plus `/tmp` over 20 GiB | Raise `ephemeralStorage` (max 200 GiB), log rotation, EFS |
| ECS Exec `TargetNotConnected` | Exec not enabled on the running task, task role missing permissions | `--force-new-deployment`, check `ssmmessages` permissions |
| Logs are empty | Missing log driver options, execution role permissions | `awslogs-group`, Region, stream prefix, `logs:PutLogEvents` |

### 6.7 A 12-item production checklist

1. **Task size**: set vCPU and memory so peak memory p95 sits within 70%, and use `MaxRAMPercentage` for JVMs.
2. **Architecture**: switch to arm64 (Graviton) when you have an arm64 image, cutting vCPU and memory cost by about 20%.
3. **Platform version**: use Linux `1.4.0` or later and confirm no 1.3.0 remains.
4. **Ephemeral storage**: check that 20 GiB covers the image and logs; raise `ephemeralStorage` within the 200 GiB cap if not.
5. **Deployment strategy**: `BLUE_GREEN` for zero downtime and instant rollback, `CANARY` for a small first exposure, `LINEAR` for gradual shifts.
6. **Circuit breaker**: enable `enable=true` and `rollback=true`, and pick `thresholdConfiguration` to match the service.
7. **Alarm rollback**: add 5xx and latency alarms to `alarms` in the deployment configuration so failures and regressions roll back automatically.
8. **Draining**: tune `deregistration_delay.timeout_seconds` to request duration (30–60 s for ordinary APIs).
9. **SIGTERM**: use exec form `ENTRYPOINT`, and match app shutdown to `stopTimeout` 30 s and Spring graceful timeout 25 s.
10. **Health checks**: align the readiness path, `healthCheckGracePeriodSeconds`, and `healthyThreshold` with startup time.
11. **Capacity strategy**: keep `FARGATE` `base` 2 plus a `FARGATE_SPOT` weight so a minimum stays On-Demand.
12. **Observability**: wire Container Insights, a log driver, autoscaling metrics (CPU or request count) and 5xx alarms, and use ECS Exec and Task Metadata v4 for debugging.

In Fargate operations, incidents mostly narrow down to "slow deployments" and "502s during deployments". Task size and pricing (Sections 2–3) settle once and rarely change; deployment strategy and the stop timers (Sections 3–4) need another look whenever the service changes. Now that built-in Blue/Green and Canary exist, a new service can keep validation, gradual shifting, and rollback inside ECS without CodeDeploy — the safest start is `BLUE_GREEN` or `CANARY` as the default, with `stopTimeout`, draining, and health check tuned first. Related reads: [Graceful shutdown design](/en/posts/graceful-shutdown-design/), [Lambda and RDS Proxy connection design](/en/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/), [Kubernetes autoscaling](/en/posts/k8s-autoscaling-hpa-keda-karpenter-design/), and [Terraform and OpenTofu IaC](/en/posts/terraform-opentofu-iac-production-design/).
