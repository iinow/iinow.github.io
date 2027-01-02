---
layout: post
title: "AWS ALB & NLB in Production: Routing, Idle Timeout, Client IP Preservation, QUIC, mTLS & LCU Reservation"
summary: "From ALB, NLB, and GWLB selection to routing, ATW, idle timeouts and 502s, client IP preservation, PROXY protocol v2, QUIC, mTLS, and LCU reservations."
image: /img/og/aws-alb-nlb-elb-routing-tls-mtls-design-en.png
image_alt: "AWS ALB & NLB in Production: Routing, Idle Timeout, Client IP Preservation, QUIC, mTLS & LCU Reservation"
category: Dev
lang: en
ref: aws-alb-nlb-elb-routing-tls-mtls-design
permalink: /en/posts/aws-alb-nlb-elb-routing-tls-mtls-design/
---

<dl class="facts">
  <div><dt>ALB idle default</dt><dd>60<small>s</small></dd></div>
  <div><dt>NLB TCP idle</dt><dd>350<small>s</small></dd></div>
  <div><dt>ALB LCU rate</dt><dd class="long">$0.008</dd></div>
  <div><dt>NLB min reserve</dt><dd class="long">2,750<small>LCU/AZ</small></dd></div>
</dl>

Most load balancer failures do not start with "the load balancer died." They start with **defaults that disagree with each other**. Your application's keep-alive is 20 seconds while the ALB idle timeout is 60, a TCP target group was created with client IP preservation off because that is the default, and someone turned on Target Optimizer and then switched the group to weighted random. You can prevent all three by memorizing a few attribute names, but to design instead of patch you need to know **why the defaults are what they are**.

Between late 2025 and 2026, Elastic Load Balancing changed substantially. ALB gained **Target Optimizer** (Nov 20, 2025), **JWT access token validation** (Nov 2025, doc history Nov 21), **Transforms** (Oct 15, 2025), and **CNSA 2.0 policies** (doc history Nov 17, 2026). NLB gained **QUIC and TCP_QUIC passthrough** (Nov 13, 2025), **weighted target groups** (Nov 19, 2025), **source IP version listener rules** (Jul 10, 2026), **mTLS** (Nov 19, 2026), **service-managed EIP visibility** (Dec 8, 2026), and **QUIC connection ID encryption** (doc history Dec 10, 2026).

This guide follows the order of real design work, verified against the official documentation (`docs.aws.amazon.com/elasticloadbalancing/`), the pricing page, the AWS price list file from Dec 10, 2026, What's New, and the document histories, as of late December 2026 and early January 2027. Unless noted otherwise, dollar prices are the same in `us-east-1` and Seoul (`ap-northeast-2`), as confirmed in the price list.

1. Choosing ALB, NLB, or GWLB — layers, target types, health checks, fail-open
2. ALB routing algorithms — round robin, least outstanding, weighted random, ATW, Target Optimizer
3. Timeouts, keep-alive, draining — what causes intermittent 502s and how to line up the settings
4. NLB client IP preservation, PROXY protocol v2, cross-zone, idle timeouts
5. New in 2025–2026 and mTLS — ALB passthrough and verify, NLB verify with identity filters
6. Pricing, LCU reservations, troubleshooting, and a 12-item checklist

## 1. Choosing ALB, NLB, or GWLB — layers, target types, health checks

### 1.1 The fork between the three load balancers

The current generation of Elastic Load Balancing has three types — Application (ALB), Network (NLB), and Gateway (GWLB) — with Classic (CLB) as the previous generation. The decision is less about the layer and more about **what you branch on**. If you split on the path, host, header, or JWT inside an HTTP request, that is ALB. If you forward TCP, UDP, or QUIC connections untouched and need static IPs, that is NLB. If traffic has to go through a firewall or DPI appliance, that is GWLB.

| Criterion | ALB | NLB | GWLB |
|---|---|---|---|
| Layer | L7 | L4 | L3 gateway + L4 |
| Listener protocols | HTTP, HTTPS, gRPC | TCP, UDP, TLS, QUIC, TCP_QUIC | IP (GENEVE 6081) |
| Target types | instance, ip, lambda | instance, ip, alb | instance, ip |
| Reachable via | VIP | VIP (one IP per AZ) | route table entry |
| Health checks | HTTP, HTTPS, gRPC | TCP, HTTP, HTTPS | TCP, HTTP, HTTPS |
| Terminates flow / proxies | Yes | Yes (depends on listener) | No |
| PrivateLink | No | Yes (TCP, TLS) | Yes (GWLBE) |
| Target failure behavior | Unhealthy targets excluded; fail-open if all unhealthy | Same (empty target group also fails open) | Existing flows stay, new flows rerouted |

All three receive traffic on nodes placed in the Availability Zones of the load balancer, not on the target subnets. So "one AZ dies and we lose half our traffic" is not a load balancer feature problem; it is handled by **per-AZ capacity and the cross-zone setting** (section 4.3).

```mermaid
flowchart TB
  A["Client traffic"] --> B{"HTTP or gRPC routing?"}
  B -->|"Yes"| ALB["ALB — L7, VIP"]
  B -->|"No"| C{"Pass TCP, UDP, QUIC?"}
  C -->|"Yes"| NLB["NLB — L4, static IPs"]
  C -->|"No"| GW["GWLB — L3 gateway"]
  ALB --> D["Path, host, header, JWT"]
  NLB --> E["TLS offload, client IP, mTLS"]
```

### 1.2 Target types and protocol combinations

You choose a target type when you create a target group and **cannot change it afterwards**. ALB and NLB both offer `instance` and `ip`, ALB adds `lambda`, and NLB adds `alb`, each with its own constraints.

- **ALB `ip` targets** must come from the target group VPC's subnets, `10.0.0.0/8`, `100.64.0.0/10`, `172.16.0.0/12`, or `192.168.0.0/16`; **publicly routable IPs are not allowed**. Peered VPCs (same or different Region) and on-premises resources over Direct Connect or Site-to-Site VPN can be registered by IP. You cannot register another ALB's IP in the same VPC (peered is fine), and you cannot register instances in a peered VPC by instance ID.
- **ALB protocol version** defaults to HTTP/1.1 and can be raised to HTTP/2 or gRPC. Both require an HTTPS listener and the `forward` action. gRPC health checks need a `/package.service/method` path (default `/AWS.ALB/healthcheck`) and default success code 12. HTTP/2 target connections allow at most 128 streams per client connection.
- **NLB `alb` targets** register a single ALB. This is the pattern where NLB provides static IPs and PrivateLink while ALB handles L7 routing. Target group attributes stay at their defaults for this type.
- **NLB listener–target group combinations** are fixed by table: TCP listener → TCP, TCP_UDP, or TCP_QUIC (instance/ip) or `alb`; TLS listener → TCP or TLS; UDP → UDP or TCP_UDP; QUIC → QUIC or TCP_QUIC; TCP_QUIC → TCP_QUIC. QUIC and TCP_QUIC target groups do not support IPv6 target groups.

### 1.3 Health check defaults and fail-open

For both ALB and NLB, a newly registered target passes **one** health check and becomes healthy regardless of the configured threshold, and is taken out of service after the configured consecutive failures. If targets fail in all enabled Availability Zones, the load balancer **fails open** and routes to all targets anyway. An NLB empty target group also fails open.

| Setting | ALB default | NLB default |
|---|---|---|
| Protocol | HTTP | TCP |
| Interval | 30 s (Lambda 35 s), range 5–300 s | 30 s, range 5–300 s |
| Timeout | 5 s (Lambda 30 s), range 2–120 s | HTTP 6 s, TCP and HTTPS 10 s |
| Healthy threshold | 5 (2–10) | 5 (2–10) |
| Unhealthy threshold | 2 (2–10) | 2 (2–10) |
| Success codes | 200 (gRPC 12), 200–499 | 200–399 |
| Path | `/` (gRPC `/AWS.ALB/healthcheck`) | `/` |

ALB health checks **do not support WebSockets**. NLB HTTPS health checks always use `ELBSecurityPolicy-TLS13-1-0-2021-06` regardless of the listener policy, and the Host header of HTTP/HTTPS health checks carries the load balancer node's IP and listener port, not the target's. ALB can write health check logs to S3, which is the fastest way to see the reason code behind intermittent unhealthy states.

The default "one healthy target is enough" behavior can be changed with **target group health** settings. When healthy targets fall below a count or percentage threshold, you can choose DNS failover (remove that AZ's load balancer IPs from DNS) and routing failover (send traffic to all targets in the AZ, including unhealthy ones). If you set both a count and a percentage for the same action, either breach triggers it; the DNS failover threshold must be greater than or equal to the routing failover threshold. DNS failover affects every target group behind the load balancer, and client DNS caches with the 60-second TTL may keep sending traffic to the removed IP for a while.

## 2. ALB routing algorithms — round robin, ATW, Target Optimizer

### 2.1 Three algorithms and their constraints

An ALB target group has exactly one active routing algorithm at a time, and you can change it whenever you like. The choice comes down to whether request cost is uniform, whether targets are uniform, and whether you want anomalous targets to shed traffic automatically.

| Algorithm | Behavior | Good fit | Incompatible with |
|---|---|---|---|
| `round_robin` (default) | Even, sequential distribution over healthy targets | Similar request complexity and target capacity | Once Target Optimizer is on, this is the only one |
| `least_outstanding_requests` | Picks the target with the fewest in-progress requests | Varying request cost or target capacity | slow start |
| `weighted_random` | Weighted, random distribution | When you want ATW anomaly mitigation | slow start, sticky sessions |

A few rules bite in practice:

- With **sticky sessions** enabled, the algorithm picks the target only for the first request; later requests from the same client go to the same target.
- **Least outstanding requests** counts an HTTP/2 request that the ALB converts to HTTP/1.1 for the target as multiple requests. For WebSockets, the target is chosen with this algorithm and then all messages ride that one connection.
- **ATW anomaly mitigation is only available with weighted random**, and weighted random cannot be combined with sticky sessions or slow start.
- **With Target Optimizer enabled**, only round robin is allowed.

```bash
aws elbv2 modify-target-group-attributes \
  --target-group-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:targetgroup/api/73e2d6bc24d8a067 \
  --attributes "Key=load_balancing.algorithm.type,Value=weighted_random" \
               "Key=load_balancing.algorithm.anomaly_mitigation,Value=on"
```

### 2.2 Automatic Target Weights (ATW) — detection and mitigation

ATW has two halves: **anomaly detection** and **anomaly mitigation**.

- **Detection is always on and cannot be turned off.** It watches HTTP 5xx responses from targets and connection failures, compares each target's error percentage with its peers in the group, and marks the outliers `anomalous`.
- **Detection needs at least three healthy targets** in the target group and is not supported when Lambda is the target.
- **Detection is independent of health checks.** A target can pass all health checks and still be marked anomalous; that does not change its health status.
- **Mitigation requires `weighted_random`.** When enabled, ATW reduces traffic to anomalous targets to the minimum needed **every five seconds**, and gradually restores targets that return to normal until they reach parity with their peers.
- The API attribute `load_balancing.algorithm.anomaly_mitigation` defaults to `off`. The console docs note that when weighted random is first selected, anomaly mitigation is presented as on, so always set the value explicitly in IaC.

You can read the state with `describe-target-health --include AnomalyDetection` or in the console's Targets tab.

### 2.3 Target Optimizer — a pull model for a hard concurrency ceiling

Launched on November 20, 2025, Target Optimizer flips ALB from **push to pull**: the target asks for work instead of the load balancer guessing. It enforces an exact maximum number of concurrent requests per target, which matters most for **low-concurrency, high-cost** targets such as LLM inference or GPU workloads that can only process one or two requests at a time.

The flow has three steps. An agent runs on the target as an inline proxy between ALB and the application, tracks in-flight requests, and when the count drops below the configured maximum, signals an ALB node that the target is ready for another request. ALB only sends requests to a target that has signalled readiness, which removes the hot spots and over-allocation that independent ALB nodes used to cause.

| Item | Detail |
|---|---|
| When it can be enabled | **Only at target group creation**. The target control port cannot change later |
| Target types | instance and ip (including pod sidecars). Not Lambda |
| Routing algorithm | **Round robin only** |
| Agent image | `public.ecr.aws/aws-elb/target-optimizer/target-control-agent:latest` |
| Concurrency cap | `TARGET_CONTROL_MAX_CONCURRENCY` 0–1,000, default **1** |
| Health check | Set the health check port equal to the `TARGET_CONTROL_DATA_ADDRESS` port so the target fails health checks if the agent fails |
| Cost | Traffic to Target Optimizer target groups uses **more LCUs** than regular groups |

```bash
# 1) Run the agent on the target (app on 8080, ALB traffic on 80)
docker run -d --name target-optimizer-agent --restart unless-stopped --network host \
  -e TARGET_CONTROL_DATA_ADDRESS=0.0.0.0:80 \
  -e TARGET_CONTROL_CONTROL_ADDRESS=0.0.0.0:3000 \
  -e TARGET_CONTROL_DESTINATION_ADDRESS=127.0.0.1:8080 \
  -e TARGET_CONTROL_MAX_CONCURRENCY=2 \
  public.ecr.aws/aws-elb/target-optimizer/target-control-agent:latest

# 2) Create the target group with a target control port (fixed afterwards)
aws elbv2 create-target-group \
  --name llm-inference-tg --protocol HTTP --port 80 \
  --target-type ip --vpc-id vpc-1234567890abcdef0 \
  --health-check-port 80 --target-control-port 3000
```

The agent is written in Rust and publishes metrics such as `TargetControlRequestCount`, `TargetControlRequestRejectCount`, `TargetControlActiveChannelCount`, `TargetControlChannelErrorCount`, and `TargetControlWorkQueueLength`. Changing an environment variable requires restarting the agent.

```mermaid
flowchart TB
  R["Request arrives"] --> ALG{"Target group algorithm"}
  ALG -->|"round_robin"| RR["Even sequential spread"]
  ALG -->|"least_outstanding_requests"| LOR["Fewest in-flight requests"]
  ALG -->|"weighted_random"| WR["Weighted random"]
  WR --> ATW{"Anomaly mitigation"}
  ATW -->|"on"| MIT["Throttle anomalous targets"]
  ATW -->|"off"| PLAIN["Weights only"]
  RR --> TO["Target Optimizer: pull"]
```

## 3. Timeouts, keep-alive, draining — what causes intermittent 502s

### 3.1 ALB idle timeout and the HTTP/2 PING trap

`idle_timeout.timeout_seconds` is how long the ALB keeps an idle client or target connection open with no data in either direction. The default is **60 seconds** and the range is **1–4,000 seconds**. For long operations such as uploads, send at least one byte before each idle period elapses or raise the timeout.

A frequently missed trap: **ALB does not support HTTP/2 PING frames**. Ping traffic does not reset the idle timer. A gRPC or HTTP/2 client that keeps a long-running stream alive with PINGs can have its connection closed by the ALB after 60 seconds.

### 3.2 Backend keep-alive shorter than the ALB idle timeout means 502

The documentation recommends an application idle timeout **larger than** the load balancer's. If the application closes a TCP connection ungracefully, the ALB may send a request on that connection before it sees the close, and the client receives **HTTP 502 Bad Gateway**. Intermittent 502s, especially the first request after a quiet period, should make you suspect this race first.

For Tomcat-based Spring Boot, `server.tomcat.keep-alive-timeout` is unset by default (Tomcat uses `connectionTimeout`) and `server.tomcat.max-keep-alive-requests` defaults to **100**. With a 60-second ALB idle timeout, keep the app's keep-alive longer than that and raise the request cap to unlimited (-1) or a large number.

| Component | Default | Suggested with a 60 s ALB idle timeout |
|---|---|---|
| ALB `idle_timeout.timeout_seconds` | 60 s | Keep, or raise to 120 s |
| Tomcat `server.tomcat.keep-alive-timeout` | `connectionTimeout` (20 s) | `75s` (above the ALB idle timeout) |
| Tomcat `server.tomcat.max-keep-alive-requests` | 100 | `-1` or 1,000 |
| Nginx `keepalive_timeout` | 75 s | Keep; tune with upstream `keepalive` |

```yaml
# application.yml — longer than the ALB idle timeout of 60 s
server:
  tomcat:
    keep-alive-timeout: 75s
    max-keep-alive-requests: -1
  shutdown: graceful
spring:
  lifecycle:
    timeout-per-shutdown-phase: 25s
```

```mermaid
sequenceDiagram
  participant C as Client
  participant A as ALB
  participant T as Backend
  C->>A: Request (keep-alive)
  A->>T: HTTP/1.1 request
  Note over A: idle timer counts to 60 s
  Note over T: keep-alive 20 s, connection closed
  A->>T: Next request sent
  T-->>A: RST or FIN
  A-->>C: 502 Bad Gateway
```

### 3.3 Client keep-alive — `client_keep_alive.seconds`

The maximum lifetime of a persistent **client** connection is set by `client_keep_alive.seconds`. The default is **3,600 seconds (1 hour)** and the range is **60–604,800 seconds (7 days)**; it cannot be disabled. After the period elapses, the ALB accepts one more request and then closes the connection gracefully with a `Connection: close` header on HTTP/1.x or a `GOAWAY` frame on HTTP/2.

Crucially, the timer **starts when the connection is first established and does not reset while the connection is busy or idle**. So after an hour, clients reconnect on their next request, and changing the value affects only new connections. When zonal shift or zonal autoshift moves traffic away from an impaired AZ, clients with existing connections may keep requesting the impaired location until they reconnect; **lowering this duration** limits that window and speeds recovery. The same advice appears for switching the load balancer to `dualstack-without-public-ipv4`, where the ALB waits for active connections to finish.

### 3.4 Deregistration delay and draining

`deregistration_delay.timeout_seconds` is how long a deregistered target stays in `draining`. The default is **300 seconds** and the range is **0–3,600 seconds**; after that the target becomes `unused`.

- If the deregistering target has no in-flight requests and no active connections, the ALB completes deregistration **immediately**, but the console still shows `draining` until the timeout expires.
- If the target closes connections before the delay elapses, clients receive a **500-level error**. Line up Spring Boot's `server.shutdown=graceful` and its shutdown timeout so they finish inside the draining window.
- **`deregistration_delay.connection_termination.enabled` is NLB-only**. New UDP and TCP_UDP target groups default to `true`; other NLB target groups default to `false`. ALB does not have this attribute.

```bash
# ALB idle timeout and client keepalive
aws elbv2 modify-load-balancer-attributes \
  --load-balancer-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:loadbalancer/app/api/50dc6c495c0c9188 \
  --attributes "Key=idle_timeout.timeout_seconds,Value=120" \
               "Key=client_keep_alive.seconds,Value=300"

# Shorten target group draining (for example 60 s)
aws elbv2 modify-target-group-attributes \
  --target-group-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:targetgroup/api/73e2d6bc24d8a067 \
  --attributes "Key=deregistration_delay.timeout_seconds,Value=60"
```

## 4. NLB — client IP preservation, PROXY protocol v2, cross-zone, idle timeouts

### 4.1 Client IP preservation depends on the protocol

Whether a target behind an NLB sees the client IP or the NLB node's private IP is controlled by `preserve_client_ip.enabled`, and **the default differs by target type and protocol**. Getting this table wrong is how "the client IP disappears behind the NLB" happens.

| Target group type | Client IP preservation default and change |
|---|---|
| `instance` (any protocol) | Enabled · Can only disable |
| `ip` + UDP, TCP_UDP, QUIC, TCP_QUIC | Enabled · Cannot disable |
| `ip` + TCP or TLS | **Disabled** · Can enable |

When preservation is on, what a target receives depends on the target's IP family. IPv4 instances and IPv4 IP targets receive the client IPv4 for IPv4 requests, but the load balancer's IPv4 for IPv6 requests. IPv6 IP targets receive the client IPv6 for IPv6 requests and the load balancer's IPv6 for IPv4 requests.

Preservation is not available in these cases:

- Targets reached through a **Transit Gateway**.
- Traffic inspected through a **Gateway Load Balancer endpoint**.
- Inbound **AWS PrivateLink** traffic (the source is always the NLB private IP).
- Traffic **converted from IPv6 to IPv4**.
- A target group that contains the network interface of **another NLB** (a PrivateLink ENI); communication breaks.
- Older instance types C1, CC1, CC2, CG1, CG2, CR1, G1, G2, HI1, HS1, M1, M2, M3, and T1 (register them by IP with preservation off).
- **NAT loopback (hairpinning)** does not work with preservation enabled on an internal NLB. Disable preservation or read the client IP from PROXY protocol v2 instead.
- Changes take effect only for **new TCP connections**, and enabling it requires targets in the same VPC as the NLB or a peered VPC in the same Region.
- With preservation disabled, the NLB supports about **55,000 simultaneous connections (or per minute)** per unique client IP and target (IP:port). Beyond that, port allocation errors appear.

```bash
# Enable client IP preservation on an IP target group with TCP
aws elbv2 modify-target-group-attributes \
  --target-group-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:targetgroup/tcp-ip-tg/9f1c0b2e8a7d6543 \
  --attributes "Key=preserve_client_ip.enabled,Value=true"
```

### 4.2 PROXY protocol v2 — health checks get the header too

When the same-VPC or peering conditions do not hold, or you must avoid NAT loopback, pass client information with **PROXY protocol v2** (`proxy_protocol_v2.enabled`). Version 2 is a binary encoding. With TCP listeners the load balancer **prepends** the header to the TCP data; it does not discard or overwrite existing data, including PROXY headers already added by the client or an upstream proxy, so multiple headers can appear.

- **TLS listeners** do not support inbound connections that carry PROXY protocol headers from clients or other proxies.
- **QUIC traffic** does not support PROXY protocol v2.
- **Health check connections also carry the header**, without client connection information. Targets that cannot parse it can fail health checks with `HTTP 400 Bad request`, so separate the health check port or make the target parser accept it.
- For PrivateLink consumers, the source appears as the NLB private IP; enable PROXY protocol v2 to read the consumer IP. The header carries the endpoint ID as a TLV (`PP2_TYPE_AWS` 0xEA, subtype `PP2_SUBTYPE_AWS_VPCE_ID` 0x01).

```bash
aws elbv2 modify-target-group-attributes \
  --target-group-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:targetgroup/tcp-ip-tg/9f1c0b2e8a7d6543 \
  --attributes "Key=proxy_protocol_v2.enabled,Value=true"
```

### 4.3 Cross-zone load balancing — off by default on NLB

ALB cross-zone is **always on at the load balancer level and cannot be turned off** (you can override it off per target group). NLB is the opposite: **off by default**. Turning it on on an NLB incurs **EC2 data transfer charges between Availability Zones**.

| Item | ALB | NLB |
|---|---|---|
| Load balancer level default | Always on (cannot disable) | Off (can enable) |
| Target group level | Defaults to the LB setting, can disable | Defaults to the LB setting; instance/ip groups can override |
| `alb` target group | — | Always inherits the LB setting (no override) |
| When off | Empty AZ causes 503; no stickiness or Lambda targets | Empty AZ is unhealthy; you must size each AZ |

If you run NLB with cross-zone off, **provision the same capacity in every AZ yourself**. An empty AZ is treated as unhealthy and removed from DNS. Turning it on lets the remaining AZs absorb a zonal failure, at the cost of cross-AZ transfer charges and cross-AZ load.

NLB adds **Availability Zone DNS affinity** on top: `dns_record.client_routing_policy` can be `availability_zone_affinity` (100%), `partial_availability_zone_affinity` (85%), or `any_availability_zone` (0%, default), and it applies only to clients resolving the NLB name through Route 53 Resolver. With AZ affinity, clients stick to the NLB IP in their zone, which pairs naturally with cross-zone off — and requires you to **scale each AZ independently**, since load will be unbalanced. If the imbalance is too large, turning affinity off rebalances connections across AZs within the DNS TTL of 60 seconds.

### 4.4 NLB idle timeouts — TCP 350 s, TLS fixed at 350 s, UDP fixed at 120 s

NLB also tracks idle connections, with different values than ALB.

| Scope | Default · adjustable range |
|---|---|
| TCP listener | **350 s** · 60–6,000 s (`tcp.idle_timeout.seconds`) |
| TLS listener | 350 s · **Not adjustable** |
| UDP flow | 120 s · **Not adjustable** |
| QUIC | — · No separate published value |

- After the TCP idle timeout, the client receives a **TCP RST** on the next data. TCP keepalive packets from either side restart the timer.
- If you raise it **above 350 seconds**, your targets' ENI connection tracking timeout (`TcpEstablishedTimeout`) must be at least the NLB idle timeout. On Nitro V6 and later instances the default ENI tracking timeout is 350 seconds; raise it with `ModifyNetworkInterfaceAttribute` or the target interface will silently drop the flow state while the NLB still thinks it is active.
- On TLS listeners, a keepalive from either side makes the NLB generate keepalives to both sides **every 20 seconds** (not adjustable).
- UDP keeps flow state even though it is connectionless; after 120 seconds the same packets are treated as a new flow and may go to a different target.
- EC2 instances must respond within **30 seconds** to establish a return path.
- When port allocation errors appear and you cannot add targets, add **secondary IPv4 addresses**. `secondary_ips.auto_assigned.per_subnet` is 0–7, **cannot be decreased**, and secondary IPs cannot be removed until the NLB is deleted. Subnets need free IPv4 space.

## 5. New in 2025–2026 and mTLS

### 5.1 Timeline

Verified against doc histories and What's New. Dates follow the doc history; where the What's New post differs by a few days, it is noted in parentheses.

| Date · service | Feature and practical meaning |
|---|---|
| 2025-02-13 · NLB | Disable an Availability Zone on an existing load balancer |
| 2025-02-28 · ALB | HTTP header modification extended to **all response codes** (was 2xx and 3xx) |
| 2025-07-29 · NLB | Secondary IPv4 addresses on the ENI to relieve port allocation errors |
| 2025-10-15 · ALB | **Transforms** — `host-header-rewrite` and `url-rewrite` regex rewrites |
| 2025-11-13 · NLB | **QUIC and TCP_QUIC passthrough** (RFC 9000, QUIC v1 only, metered as UDP LCU) |
| 2025-11-19 · NLB | **Weighted target groups** — up to 5 per default action, weights 0–999 |
| 2025-11-20 · ALB | **Target Optimizer** — agent pull model enforces concurrency |
| 2025-11-21 · ALB | **JWT access token validation** action (What's New Nov 12, RS256 only) |
| 2026-07-10 · NLB | **Listener rules** — branch on source IP version on dual-stack NLBs |
| 2026-08-04 · ALB, NLB | RFC 9151 (CNSA 1.0) compliant TLS policies |
| 2026-09-24 · NLB | Zonal shift extended to cross-zone with unhealthy connection termination, UDP, and ALB targets |
| 2026-11-17 · ALB | **CNSA 2.0 policies** (ML-KEM-1024, What's New Nov 20) |
| 2026-11-19 · NLB | **mTLS** on TLS listeners with client certificate identity filters |
| 2026-11-19 · ALB | `x-amzn-tls-kx` header exposes the client key exchange group |
| 2026-12-08 · NLB | Service-managed EIPs visible in the account (`ServiceManaged=nlb`) |
| 2026-12-10 · NLB | **QUIC connection ID encryption** (Secrets Manager, What's New Dec 11) |

The details that matter day to day:

- **ALB Transforms**: one `host-header-rewrite` and one `url-rewrite` per rule, not allowed on the default rule. No match leaves the request unchanged; a match that fails the transform returns **HTTP 500**. The regex does not support lookahead, lookbehind, backreferences, or Unicode character classes. URL rewrites change path and query only, never protocol or port.
- **ALB JWT validation**: an HTTPS listener pre-routing action (`jwt-validation`) validates against a JWKS endpoint, an issuer, and up to 10 additional claims. **RS256 only**, JWKS response at most 150 KB and 10 keys, `iss` and `exp` required, `nbf` and `iat` validated when present.
- **NLB QUIC**: `QUIC` or `TCP_QUIC` listeners in passthrough. No version negotiation, so **QUIC v1 only**; connection ID stickiness follows clients across network changes. Metered inside the existing UDP LCU entitlement.
- **NLB QUIC connection ID encryption**: targets encrypt the server ID and nonce in the connection ID with AES-128-ECB so outsiders cannot map backend infrastructure. Enabled only at target group creation (`--quic-cid-encryption-enabled`, IPv4 only). ELB creates a Secrets Manager secret in your account and rotates the key every 7 days; up to 6 key slots are active, and after six rotations (about six weeks) old slots are retired and connections using them are dropped. The secret holds `slotIndex`, `keyMaterial` (base64 of 16 bytes), and `versionId`; targets should read `AWSCURRENT`. Standard Secrets Manager charges apply.
- **NLB weighted target groups**: up to 5 target groups per default action with weights 0–999. Applies to new connections only; enable listener target group stickiness if you need it (not supported on TLS listeners).
- **NLB listener rules**: dual-stack NLBs only, with one condition type, `source-ip` with an `IpAddressType` of ipv4 or ipv6 (unlike ALB's CIDR `source-ip`). 100 rules per NLB and 5 target groups per action.
- **Service-managed EIPs**: if you do not specify an EIP for an internet-facing NLB, ELB allocates one with `ServiceManaged` set to `nlb`. You cannot modify or release it and it does not count against your EIP quota. Existing NLBs do not show their IPs in the account until you add a subnet.
- **CNSA 2.0**: `ELBSecurityPolicy-TLS13-1-3-CNSA2-INTEROP1-FIPS-PQ-2026-07` (TLS 1.3 only) and `...-1-2-CNSA2-INTEROP2-...` (TLS 1.3 and 1.2). Pure **ML-KEM-1024 with secp384r1 fallback**, no hybrid groups; selecting one also applies a CNSA 2.0 backend-only policy to target connections. Move to an RFC 9151 interop policy first to validate clients.

### 5.2 ALB mTLS — passthrough and verify

ALB offers two modes. **Passthrough** forwards the client certificate chain to the target without validating it. **Verify** validates the X.509v3 certificate at the load balancer and forwards only requests that pass.

| Mode | What the ALB does · headers the target receives |
|---|---|
| `passthrough` | No validation; forwards the chain · `X-Amzn-Mtls-Clientcert` — URL-encoded PEM chain, leaf to root |
| `verify` | Trust store chain and CRL checks · `X-Amzn-Mtls-Clientcert-Serial-Number`, `-Issuer`, `-Subject`, `-Validity`, `-Leaf` |

A verify trust store is built from a CA bundle in S3 (uploaded as a batch of PEM certificates) plus optional CRLs. CRLs must be **PEM**, and a trust store holds exactly one CA bundle. Neither mode supports **session resumption**. Enabling "Advertise CA subject names" adds the trusted CA distinguished names to the TLS `CertificateRequest` so clients can pick the right certificate.

The most important trap is that **a CRL is a snapshot**. When you add a CRL to a trust store, the ALB reads that S3 object version and does not reload it when the file changes. A revoked certificate keeps authenticating **until you call `add-trust-store-revocations` again with the new list**. AWS Private CA can take up to 30 minutes to write a CRL to S3 after revocation, and the file is DER, so it must be converted to PEM. Every added CRL gets a new revocation ID that is never reused. Plan for **an automated CRL refresh pipeline, or short-lived client certificates** where the certificate expiry replaces revocation.

Other limits and quotas:

- Certificates with a negative serial number cannot be revoked through a CRL.
- 20 trust stores per account, 25 CA certificates per trust store, chain depth 4, 500,000 revocation entries per trust store, 30 CRLs per trust store (50 MB each), CA certificate size 16 KB.
- **Only 2 mTLS verify listeners per load balancer** (not adjustable).
- A trust store costs `$0.005` per hour per associated load balancer. With mTLS, the LCU active-connection dimension drops from **3,000 to 1,500**, and certificate keys larger than RSA 2K or ECDSA 256 change the new-connection LCU math.
- Connection logs record client certificate details and TLS results.

```bash
# Create a trust store and attach it to a listener in verify mode
aws elbv2 create-trust-store --name partner-ca \
  --ca-certificates-bundle-s3-bucket my-trust-bucket \
  --ca-certificates-bundle-s3-key ca/bundle.pem

aws elbv2 add-trust-store-revocations \
  --trust-store-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:truststore/partner-ca/0f1e2d3c4b5a \
  --revocation-contents "RevocationType=CRL,S3Bucket=my-trust-bucket,S3Key=crl/revoked.pem"

aws elbv2 modify-listener \
  --listener-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:listener/app/api/50dc6c495c0c9188/8a7b6c5d4e3f2a1b \
  --mutual-authentication Mode=verify,TrustStoreArn=arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:truststore/partner-ca/0f1e2d3c4b5a
```

### 5.3 NLB mTLS — verify only, with identity filters

Released on November 19, 2026, NLB mTLS supports **verify mode only** on TLS listeners. There is no passthrough, and targets do not receive client certificate data; if you need certificate-based authorization, do it at the NLB with **client certificate identity filters**.

The admission order is fixed: (1) the client certificate chains to a CA in the trust store and every certificate in the chain is within its validity period, (2) if filters are configured, at least one matches, (3) revocation checks against any CRL. Only then does traffic reach the target.

| Filter item | Detail |
|---|---|
| Fields | `subject-cn`, `subject-ou`, `san-dns`, `san-uri` (including SPIFFE IDs) |
| Match | `exact` or `prefix`, value of 1–256 printable ASCII characters |
| Combination | OR — one match admits, none rejects (fail-closed when filters exist) |
| Count | Up to 100 per listener; with no filters, every trusted certificate passes |
| Case | CN, OU, and SAN.DNS are case-insensitive; SAN.URI ignores case in scheme and host only |
| Failure log | `tls_verify_status` in access logs records `CertificateFilterNoMatch` |

Extended Key Usage is enforced by default. If the certificate has an EKU extension, it must contain `clientAuth` (OID 1.3.6.1.5.5.7.3.2); if it has a Key Usage extension, it must assert `digitalSignature` or `keyAgreement`. Absent extensions impose no restriction. Chain depth is 4, chain size 16 KB, leaf subject DN 1,024 bytes, and session resumption is not supported.

Two optional settings: `IgnoreClientCertificateExpiry` (default `false`) accepts expired certificates that still chain to a trusted CA, and `AdvertiseTrustStoreCaNames` (default off) tells clients which CAs are trusted. Identity filters cost nothing extra on top of NLB mTLS, which is priced through NLCU dimensions (TLS 50 new/s and 3,000 active becomes mTLS 25 new/s and 3,000 active).

```bash
# Apply mTLS to an NLB TLS listener
aws elbv2 modify-listener \
  --listener-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:listener/net/edge/1a2b3c4d5e6f7a8b/9b8c7d6e5f4a3b2c \
  --mutual-authentication Mode=verify,TrustStoreArn=arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:truststore/partner-ca/0f1e2d3c4b5a \
  --ssl-policy ELBSecurityPolicy-TLS13-1-2-2021-06
```

```mermaid
flowchart TB
  C["Client certificate"] --> V{"Chain validation"}
  V -->|"Fail"| X["TLS handshake ends"]
  V -->|"Pass"| F{"Identity filter or headers"}
  F -->|"No match"| X
  F -->|"Match"| R{"CRL check"}
  R -->|"Revoked"| X
  R -->|"No"| OK["Forwarded to target"]
```

### 5.4 Choosing ALB or NLB for mTLS

- If authorization depends on the HTTP request or the application needs Subject and Issuer headers, use **ALB verify**. If you only need chain validation, ALB verify is the simplest option.
- If you need to **keep L4 TLS** (the target terminates TLS again or takes raw TCP) while authenticating clients at the front, use **NLB mTLS**.
- If clients are spread across several CAs and you need identity-level policy such as "only this OU or SPIFFE ID", NLB identity filters keep that logic out of the target. ALB verify has no equivalent filter, so the application has to read the `X-Amzn-Mtls-*` headers.
- If immediate revocation is a security requirement, build an automated CRL refresh pipeline first, or remove the need for revocation with short-lived certificates. This applies to both ALB and NLB.

## 6. Pricing, LCU reservations, troubleshooting, and a checklist

### 6.1 LCU and NLCU — four dimensions and three

ALB bills the **largest** of four LCU dimensions (new connections, active connections, processed bytes, rule evaluations). NLB bills the largest of three NLCU dimensions (new connections or flows, active connections or flows, processed bytes).

| Dimension | Per ALB LCU | Per NLCU |
|---|---|---|
| New connections / flows | 25 per second | TCP 800, UDP 400, TLS 50, mTLS 25 per second |
| Active connections / flows | 3,000 per minute (1,500 with mTLS) | TCP 100,000, UDP 50,000, TLS and mTLS 3,000 per minute |
| Processed bytes | 1 GB per hour (Lambda targets 0.4 GB) | 1 GB per hour |
| Rule evaluations | 1,000 per second (first 10 rules free) | — |

- ALB rule evaluations are `request rate × (rules processed − 10)`; with 10 or fewer rules the dimension is ignored.
- NLB QUIC traffic is metered inside the existing **UDP LCU** entitlement.
- ALB mTLS cuts the active-connection dimension to 1,500 and counts certificate metadata headers in processed bytes.
- Target Optimizer target groups consume more LCU than regular target groups.

### 6.2 Rates and a worked example

Rates from the December 10, 2026 price list for `us-east-1` and `ap-northeast-2` (identical in both).

| Item | Per hour | Capacity unit |
|---|---|---|
| ALB | `$0.0225` | LCU-h `$0.008` |
| NLB | `$0.0225` | NLCU-h `$0.006` |
| GWLB | `$0.0125` | GLCU-h `$0.004` |
| CLB | `$0.025` | `$0.008` per GB processed |
| Trust store (mTLS) | `$0.005` | per associated load balancer |

With LCU reservation you pay the same rate for reserved LCU-hours (ALB `$0.008`, NLB `$0.006`) and only the usage above the reservation separately. New accounts get 750 hours per month shared between CLB and ALB plus 15 ALB LCUs, and accounts created after July 15, 2025 receive up to `$200` in credits instead.

A feel for the numbers from the documentation: an ALB with 1 new connection per second lasting two minutes, 5 requests per second, 300 KB per second, and 60 rules is dominated by processed bytes at 1.08 LCU, so `1.08 × $0.008 = $0.00864/hour`, plus `$0.0225` gives `$0.03114/hour`, or **`$22.42/month`** over 30 days. An NLB taking 50 new TLS connections per second is exactly 1 NLCU on the new-connection dimension, so `$0.0285/hour`, or **`$20.52/month`**.

### 6.3 LCU reservation — what to measure and what to do first

LCU reservation holds a minimum capacity that the load balancer will not scale below. It fits one-off traffic spikes, migrations that need capacity from the first second, and recurring peaks.

| Item | ALB | NLB |
|---|---|---|
| Metric to size from | `PeakLCUs` (per-minute Sum) | `Max(ProcessedBytes)` → 2.2 Mbps = 1 LCU |
| Minimum reservation | 100 LCU | **2,750 LCU per Availability Zone** |
| Default quota | 15,000 LCU per load balancer | 45,000 LCU per load balancer per AZ |
| Regional reservation quota default | **0** | **0** |
| Regions | All Regions | 9 Regions (Seoul not included) |

- **The regional reserved-LCU quota defaults to 0**, so the first reservation needs a Service Quotas increase for the Region before it will succeed. Skipping this leaves requests failing or stuck in `pending`.
- ALB reservations are made at the Region level and **distributed evenly across AZs**, so verify you have evenly distributed targets first. Requests are fulfilled first come, first served and usually take minutes, sometimes hours. You can update only after the previous request is `provisioned` or `failed`, can **increase at any time, and decrease only twice per day**.
- You keep paying for reserved or provisioned capacity **until you cancel or terminate it**. Size from `PeakLCUs`, not the billing metric `ConsumedLCUs`, and watch `ReservedLCUs` and `CapacityUtilization`. Reservation states are `pending`, `provisioned`, `failed`, and `rebalancing`.
- NLB reservations are limited to nine Regions: US East (N. Virginia and Ohio), US West (Oregon), Hong Kong, Singapore, Sydney, Tokyo, Frankfurt, Ireland, and Stockholm. **Seoul is not one of them yet.**

```bash
# Reserve 100 LCUs on an ALB
aws elbv2 modify-capacity-reservation \
  --load-balancer-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:loadbalancer/app/api/50dc6c495c0c9188 \
  --minimum-load-balancer-capacity CapacityUnits=100
```

### 6.4 Troubleshooting by symptom

| Symptom | Cause and fix |
|---|---|
| Intermittent 502 on the first request after idle | Backend keep-alive is shorter than the 60 s ALB idle timeout and closes first. Raise Tomcat `keep-alive-timeout` (for example 75 s) and check `max-keep-alive-requests`. HTTP/2 PING does not reset the timer |
| 5xx during deploys or scale-in | Target closes connections inside the 300 s draining window. Align graceful shutdown, readiness, and deregistration delay |
| NLB connection drops after about five idle minutes | 350 s TCP idle timeout. Use TCP keepalive or set `tcp.idle_timeout.seconds` (60–6,000 s); above 350 s, raise Nitro V6 ENI `TcpEstablishedTimeout` too |
| NLB targets see only private IPs | `ip` + TCP/TLS default to preservation off. Enable `preserve_client_ip.enabled` when in the same or a peered VPC; use PROXY protocol v2 behind TGW or GWLB |
| PROXY protocol v2 causes health check 400 | Health checks also carry the header. Make the parser handle v2 or separate the health check port |
| Only some clients rejected by NLB mTLS | Check access log `tls_verify_status`. `CertificateFilterNoMatch` means the filters (OR logic) and EKU `clientAuth` need review; a certificate matching no filter is rejected |
| Revoked certificate still works on ALB mTLS | A CRL is a snapshot; changing S3 does nothing. Call `add-trust-store-revocations` again. Private CA CRL generation takes up to 30 minutes and DER must be converted to PEM |
| JWT validation rejects everything | RS256 only, JWKS at most 150 KB and 10 keys, HTTPS listener only. `iss` and `exp` required; check claim format (single string, array, space-separated) |
| 503 after enabling Target Optimizer | Agent not answering on the control port. Set the health check port equal to `TARGET_CONTROL_DATA_ADDRESS` and confirm the algorithm is round robin |
| One AZ returns 503 on ALB | Cross-zone was disabled and that AZ is empty. Put every target group in the same set of AZs |
| NLB port allocation errors | Check `PortAllocationErrors`. Add targets or secondary IPv4s (`secondary_ips.auto_assigned.per_subnet` 0–7, cannot be reduced) |
| LCU reservation fails or stays `pending` | Regional reserved-LCU quota is 0 by default. Raise it in Service Quotas, then request again with evenly spread targets |
| NLB reservation refused | Region outside the nine supported (including Seoul), or below 2,750 LCU per AZ |
| Anomalous target keeps getting traffic | Anomaly mitigation works only with `weighted_random` and the API default is `off`. At least three healthy targets are required |
| Bill higher than expected | NLB cross-zone inter-AZ transfer, mTLS (1,500 active connections per LCU), Target Optimizer extra LCUs, and more than 10 rules |

### 6.5 A 12-item checklist

1. Did you pick ALB, NLB, or GWLB by L7 vs L4 and the need for static IPs or PrivateLink? The target type cannot change after creation.
2. Is the **application keep-alive longer than the ALB idle timeout** (60 s by default)? Did you set Tomcat `keep-alive-timeout` and `max-keep-alive-requests`? Did you account for HTTP/2 PING not resetting the idle timer in streaming designs?
3. Did you look at client keepalive (3,600 s default) together with zonal shift? Lower it if you want fast zonal recovery.
4. Do draining and graceful shutdown timeouts line up? Do you know that `deregistration_delay.connection_termination.enabled` exists only on NLB?
5. Did you tune health check defaults (30 s interval, 5 s timeout, 5 healthy, 2 unhealthy) for the service, and does monitoring reflect that everything fails open when all targets are unhealthy?
6. Did you pick the routing algorithm from request behavior? Least outstanding counts converted HTTP/2 requests separately and cannot use slow start.
7. For ATW anomaly mitigation, are you on `weighted_random` with at least three healthy targets?
8. Is Target Optimizer enabled only for low-concurrency workloads, and only on **new** target groups? Such groups are round robin only and use more LCU.
9. Did you check NLB client IP preservation defaults (`ip` + TCP/TLS is off)? If preservation is unsupported (TGW, GWLB, PrivateLink, IPv6-to-IPv4), did you use PROXY protocol v2, and does the target handle the header on health checks?
10. Do you know NLB cross-zone is off by default, what inter-AZ transfer costs when enabled, and that disabled means equal capacity per AZ? Do you know the 350 s TCP idle timeout (and ENI `TcpEstablishedTimeout` above it) and the fixed 120 s UDP flow timeout?
11. Did you choose ALB verify or NLB verify, and design a CRL snapshot refresh pipeline (or short-lived certificates)? Limits: 2 verify listeners per load balancer, 20 trust stores, no revocation for negative serials.
12. For LCU reservation, did you raise the regional quota (default 0) first and size from `PeakLCUs` (or `Max(ProcessedBytes)` on NLB)? Do you know NLB reservation is unavailable in Seoul and needs at least 2,750 LCU per AZ?

### 6.6 Wrap-up

Load balancer design comes down to **knowing the defaults**. ALB means 60 s idle, 300 s draining, and 30 s health check intervals. NLB means 350 s TCP idle, cross-zone off, and client IP preservation off for `ip` TCP and TLS target groups. Target Optimizer, JWT validation, Transforms, and NLB mTLS, QUIC, and weighted target groups added in 2025–2026 let you decide what to finish at the front door, but each choice carries incompatible combinations and extra charges.

If you first identify who closed the connection — the ALB or the backend — 502, 504, and RST diagnoses get much faster. Checking whether NLB targets see the client IP, whether cross-zone is on, and which Regions support reserved LCU stabilizes both outages and invoices. For the next steps, see [Graceful Shutdown in Production](/en/posts/graceful-shutdown-design/), [AWS VPC Networking](/en/posts/aws-vpc-nat-gateway-privatelink-networking-design/), [ECS Fargate in Production](/en/posts/aws-ecs-fargate-architecture-deployment-scaling-design/), [AWS WAF and Shield](/en/posts/aws-waf-shield-bot-control-rate-limiting-design/), [Route 53 in Production](/en/posts/aws-route53-dns-routing-health-checks-resolver-design/), [API Gateway in Production](/en/posts/aws-api-gateway-http-rest-authorizer-throttling-design/), and [SSE vs WebSocket](/en/posts/sse-vs-websocket-realtime-design/).
