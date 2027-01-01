---
layout: post
title: "AWS EKS in Practice — Auto Mode, Pod Identity, Access Entries, Capabilities & Upgrades"
summary: "A practical EKS design guide: Auto Mode, node choices, Pod Identity vs IRSA, access entries, capabilities, and Kubernetes version and extended support billing."
image: /img/og/aws-eks-auto-mode-pod-identity-access-entries-design-en.png
image_alt: "AWS EKS in Practice — Auto Mode, Pod Identity, Access Entries, Capabilities & Upgrades"
category: Dev
lang: en
ref: aws-eks-auto-mode-pod-identity-access-entries-design
permalink: /en/posts/aws-eks-auto-mode-pod-identity-access-entries-design/
---

<dl class="facts">
  <div><dt>Standard support</dt><dd>14<small>months</small></dd></div>
  <div><dt>Extended per hour</dt><dd>$0.60</dd></div>
  <div><dt>Auto Mode node life</dt><dd>21<small>days</small></dd></div>
  <div><dt>IRSA OIDC limit</dt><dd>100<small>per account</small></dd></div>
</dl>

Designing an EKS cluster involves more decisions than it first seems. You have to decide who patches the nodes, which IAM role a Pod uses to call AWS, where people get their `kubectl` permissions, which nodes run the GitOps controller, and how long you can wait before upgrading the Kubernetes version. Between late 2025 and the end of 2026, all five areas changed significantly. Auto Mode changed the node contract itself, Capabilities moved Argo CD, ACK, and kro out of the cluster, the `aws-auth` ConfigMap became deprecated, and Extended Support quietly charges $0.60 per hour.

This guide checks the official documentation as of late December 2026 (`docs.aws.amazon.com/eks/latest/userguide/`, the pricing page, What's New, and the Auto Mode release notes) and walks through the five decisions in the order you meet them in practice. Dollar amounts are On-Demand in US East (N. Virginia, `us-east-1`) unless stated otherwise; the Auto Mode example follows the pricing page example directly.

1. Compute choices — EKS Auto Mode vs Managed Node Group/Karpenter vs Fargate, Auto Mode costs, and the 2026 timeline
2. Pod Identity vs IRSA — trust policies, session tag ABAC, cross-account Target IAM Roles
3. Cluster access control — Access Entries and the `aws-auth` ConfigMap migration, IAM Identity Center
4. EKS Capabilities — managed Argo CD, ACK, and kro with hourly pricing
5. Kubernetes version lifecycle — 14 months standard, 12 months extended, the $0.60/h trap, and rollback
6. Networking, security, troubleshooting, and a 12-item checklist

## 1. Compute Choices — Auto Mode, Managed Node Group + Karpenter, Fargate

### 1.1 The three options side by side

You do not have to pick only one compute type; EKS clusters can mix them. But you need a default, so start with a table of management scope, cost, and the freedom you give up.

| Aspect | EKS Auto Mode | Managed Node Group + Karpenter | Fargate |
|---|---|---|---|
| Node management | AWS runs AMIs, patching, replacement, and scaling | I own AMIs, patching, and node groups; scaling is MNG ASG or self-run Karpenter | No nodes; per-Pod billing and isolation |
| Extra charge | EC2 price + a management fee per instance type | None (EC2 price only) | Per vCPU and memory per second, 1-minute minimum |
| OS / AMI | AWS-fixed AMI (Bottlerocket-based); no custom AMIs | AL2023, Bottlerocket, or custom AMIs | AWS-managed microVM |
| Node access | No SSH or SSM, read-only root, SELinux | Yes | No nodes |
| Windows | Not supported | Supported | Not supported |
| GPU / EFA | Supported (NVIDIA, Trainium; DRA on 1.36+) | Supported | Not supported |
| Spot and reserved capacity | Built-in pools are On-Demand; custom pools can use Spot, ODCR, Capacity Blocks | Supported | Discounted through Spot and Savings Plans |
| DaemonSets | Yes (verify host-level assumptions) | Yes | Not supported |
| Hard limits | No node access, no custom AMIs, no privileged host tooling; 21-day node lifetime | You carry the operational load | No DaemonSets, GPU, privileged containers, or `hostPath` |

In short, Auto Mode is the choice to "treat nodes as trusted appliances and hand over operations." If you need to touch the node OS, need Windows or custom AMIs, or run host-level security agents that require `hostPath` or kernel modules, Managed Node Groups or Karpenter are the answer. For a small always-on service with no node needs, Fargate is the simplest option, but only when you have no DaemonSets, GPUs, or privileged containers. Autoscaling itself (Karpenter, HPA, KEDA) is covered in more depth in [Kubernetes autoscaling design](/en/posts/k8s-autoscaling-hpa-keda-karpenter-design/).

### 1.2 What Auto Mode actually manages — off-cluster and on-node

The most important distinction in Auto Mode is where the controllers run. Karpenter (compute autoscaling), the AWS Load Balancer Controller, the EBS CSI driver, the EKS Pod Identity Agent, and the Node Monitoring Agent run in the EKS control plane and AWS-owned infrastructure. About the only Pod you will see in `kubectl get pods` is Metrics Server. You cannot read those controller logs, so when something misbehaves you open an AWS Support case. By contrast, the VPC CNI, CoreDNS, kube-proxy, and the GPU drivers and plugins run as system processes on each node.

That is why the VPC CNI, `kube-proxy`, CoreDNS, EBS CSI, and Pod Identity Agent add-ons are redundant on an Auto Mode cluster. If a cluster mixes Auto Mode nodes with Managed Node Groups, you still need those add-ons for the other compute. AWS added anti-affinity so add-on Pods land only on supported compute types, and `DescribeAddonVersions` tells you which compute types each add-on and version supports.

The node contract also differs from ordinary EC2. The AMI is treated as immutable and uses SELinux enforcing mode and a read-only root filesystem. SSH and SSM access are blocked, and you cannot change the instance IAM role, replace the root volume, or attach extra ENIs. In exchange, Auto Mode detects Spot interruption notices, EC2 status check failures, and scheduled maintenance events and replaces nodes automatically (it added `DescribeInstanceStatus` polling on June 9, 2026), and the maximum node lifetime is **21 days**. That 21-day limit is a patch cadence and also means "you cannot leave anything custom on a node."

Two NodePools are created by default (`general-purpose`, `system`); both restrict instances to the C, M, and R families, generation 5 or newer, and On-Demand only. They do not set resource `limits`, so if you have bursty workloads, create a custom NodePool with `limits` as a cost ceiling. Auto Mode also requires Access Entries and you cannot disable them. The install access entry EKS creates for `AWSServiceRoleForAmazonEKS` carries the `eks:managed` group (documented August 17, 2026), so if a managed controller needs extra RBAC you can bind that group narrowly with a `RoleBinding`.

With a custom `NodeClass`, you also supply the node IAM role. You must create an `EC2` type access entry for that role and associate `AmazonEKSAutoNodePolicy` before nodes can join. For the built-in node class and pools, EKS manages that access entry for you.

```yaml
apiVersion: eks.amazonaws.com/v1
kind: NodeClass
metadata:
  name: gpu-inference
spec:
  role: eks-node-gpu            # needs an EC2 type access entry + AmazonEKSAutoNodePolicy
  subnetSelectorTerms:
    - tags:
        kubernetes.io/role/internal-elb: "1"
  securityGroupSelectorTerms:
    - tags:
        aws:eks:cluster-name: prod-cluster
  kmsKeyID: arn:aws:kms:ap-northeast-2:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab
  advancedNetworking:
    associatePublicIPAddress: false
---
apiVersion: karpenter.sh/v1
kind: NodePool
metadata:
  name: gpu-inference
spec:
  template:
    spec:
      nodeClassRef:
        group: eks.amazonaws.com
        kind: NodeClass
        name: gpu-inference
      requirements:
        - key: eks.amazonaws.com/instance-category
          operator: In
          values: ["g"]
        - key: karpenter.sh/capacity-type
          operator: In
          values: ["on-demand", "spot"]
  disruption:
    consolidationPolicy: Balanced
  limits:
    cpu: "200"
    memory: 800Gi
```

### 1.3 Cost — a management fee on top of EC2

Auto Mode billing has three layers. First is the cluster fee that every EKS cluster pays ($0.10 per hour on a standard support version), second is the EC2 instance price, and third is the Auto Mode management fee. The management fee is **billed per second with a one-minute minimum** and varies by instance type. EC2 purchase options — On-Demand, 1- or 3-year Reserved Instances, Compute Savings Plans, Spot — apply to the EC2 portion only; the management fee is charged regardless of purchase option. If you plan to run more than 150 nodes across your organization, the page tells you to contact your account team.

In the US West (Oregon) pricing example, the management fee is about 12% of the instance's On-Demand price.

| Instance | EC2 per hour | Auto Mode per hour |
|---|---|---|
| c6a.2xlarge | $0.306 | $0.03672 |
| c6a.4xlarge | $0.612 | $0.07344 |
| m5a.2xlarge | $0.344 | $0.04128 |
| m5a.xlarge | $0.172 | $0.02064 |
| Total | $1.434 | $0.17208 |

On July 1, 2026, management fees for GPU and accelerated instances dropped: G-series by 35%, P-series and AWS Trainium by 60%, applied automatically to all Auto Mode clusters (What's New, July 7, 2026). If you run GPU training or inference on Auto Mode, it is worth recalculating; after the cut the effective share is lower than the 12% in the example. Check the exact per-type rate on the pricing page or through the Price List API.

Managed Node Groups and open-source Karpenter have no management fee. Compare that 12% with the cost of the people who would otherwise run the controller, patch AMIs, and replace nodes. Fargate costs $0.04048 per vCPU-hour plus $0.004445 per GB-hour in `us-east-1` (other Regions differ), billed from the start of the image pull with a one-minute minimum. On any option, node-to-control-plane cross-AZ traffic, NAT gateways, EBS, public IPv4, and the ALB/NLB the controller creates are billed separately.

### 1.4 Auto Mode timeline, 2025–2026

| Date | Change |
|---|---|
| 2025-11-19 | SOCI parallel pull and unpack on G, P, Trn local NVMe instances; static capacity Node Pools |
| 2025-12-19 | Secondary IP mode (`ipv4PrefixSize: "32"`) — 1 IP per Pod instead of 16 reserved per node |
| 2026-02-10 | Managed component logs delivered to CloudWatch Logs, S3, or Firehose |
| 2026-06-03 | Interruptible Capacity Reservations (2-minute warning, then drain) |
| 2026-07-01 | GPU management fee cut — G 35%, P and Trainium 60% |
| 2026-07-21 | Static network interface (EFA) configuration on NodeClass |
| 2026-10-01 | New 1.37 NodePools default to `consolidationPolicy: Balanced` |
| 2026-10-12 | `advancedCompute` — kubelet settings, kernel sysctls, hugepages |
| 2026-10-26 | Gateway API support (`HTTPRoute`, `GRPCRoute`, `TCPRoute`, `UDPRoute`) |
| 2026-11-09 | DRA for NVIDIA GPUs and EFA; Nitro Sandboxes (`isolated-sandbox`, `confidential-sandbox`) |
| 2026-11-11 | Per-Pod security groups (`SecurityGroupPolicy`, `eks.amazonaws.com/v1`) |
| 2026-11-17 | Resource Optimization preview (`ClusterResourceOptimizationPolicy`) |
| 2026-11-23 | EC2 G7 (RTX PRO 4500 Blackwell) support |
| 2026-12-14 | Customize the CoreDNS Corefile served by Auto Mode nodes |

Three items matter most in practice. First, from 1.37 new NodePools default to `Balanced` consolidation. `WhenEmptyOrUnderutilized` evicts Pods for as little as $0.01 per hour, whereas `Balanced` approves a disruption only when hourly savings outweigh the cost of disrupting the Pods. If your GitOps manifest omits `consolidationPolicy`, the live object shows `Balanced` while Git has no value; a delete and recreate or a fresh cluster silently flips to `Balanced`. Set the field explicitly. The two built-in NodePools are reconciled hourly by EKS and cannot be overridden in place.

Second, Resource Optimization (preview) works on Kubernetes 1.36+ Auto Mode clusters once you create a `ClusterResourceOptimizationPolicy`. The default `Recommend` mode only publishes recommendations; `Apply` resizes Pods **in place** and never edits the Deployment or StatefulSet template, so Argo CD and Flux see no drift. It sizes CPU so the 95th percentile of observed usage is about 87% of the request and memory about 70%, and it needs about 12 hours of usage history per container. It is available in seven Regions including Seoul (`ap-northeast-2`), at no extra charge, with no automatic rollback — so start with `Recommend` and move to `Apply` deliberately.

Third, Security Groups for Pods (November 11, 2026) uses `SecurityGroupPolicy` to attach security groups by Pod label or service account. Kubernetes 1.36+, no extra charge, all Auto Mode Regions. Note the API group is `eks.amazonaws.com/v1`, which is not compatible with the `vpcresources.k8s.aws/v1beta1` `SecurityGroupPolicy` on non-Auto Mode clusters.

### 1.5 Compute selection flowchart

```mermaid
flowchart TB
  S["Choose cluster compute"] --> Q1{"Need Windows nodes"}
  Q1 -->|"yes"| M["Managed Node Group"]
  Q1 -->|"no"| Q2{"GPU or EFA training"}
  Q2 -->|"yes"| A1["Auto Mode custom NodePool"]
  Q2 -->|"no"| Q3{"SSH, custom AMI, host control"}
  Q3 -->|"yes"| K["MNG or own Karpenter"]
  Q3 -->|"no"| Q4{"Ops capacity and bursts"}
  Q4 -->|"spare capacity"| A2["Auto Mode default pool"]
  Q4 -->|"simple always-on"| F["Consider Fargate"]
```

## 2. Pod Identity vs IRSA

### 2.1 How they differ — the table first

The two ways to give a Pod AWS permissions diverge on "who trusts the role." With IRSA you create an OIDC provider per cluster and put that principal in the role's trust policy. With Pod Identity the role trusts one AWS service principal, `pods.eks.amazonaws.com`, and EKS associations decide which cluster, namespace, and service account get to use it.

| Aspect | EKS Pod Identity | IRSA |
|---|---|---|
| Trust policy principal | `pods.eks.amazonaws.com`, `sts:AssumeRole` and `sts:TagSession` | Per-cluster OIDC provider ARN |
| Cluster scale | No OIDC provider; the 100-per-account OIDC limit does not apply | IAM allows 100 OIDC providers per account by default |
| Role reuse | Set the trust policy once, reuse in every cluster | Add the OIDC principal to the trust policy per cluster |
| Trust policy size | No per-service-account conditions | 2048 characters by default — about 4 relationships, up to 8 with an increase |
| Credential path | Pod Identity Agent calls EKS Auth `AssumeRoleForPodIdentity` | Pod SDK calls STS `AssumeRoleWithWebIdentity` directly |
| STS throttling | Pods never call STS | Calls scale with SDK logic and can throttle |
| Session tags / ABAC | Six session tags attached automatically | No session tags |
| Environments | Amazon EKS only | EKS, EKS Anywhere, ROSA, self-managed Kubernetes on EC2 |

The official docs recommend Pod Identity whenever possible. IRSA remains for clusters outside EKS (on-premises, other clouds, ROSA), for sharing credentials across those, or for SDKs and agents that do not yet support Pod Identity.

### 2.2 How Pod Identity hands out credentials

When you create an association on a service account, EKS injects two environment variables (`AWS_CONTAINER_CREDENTIALS_FULL_URI=http://169.254.170.23/v1/credentials`, `AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE`) and a projected token volume into the Pod manifest. The projected token has the audience `pods.eks.amazonaws.com` and an expiration of 24 hours (86400 seconds). The Pod Identity Agent DaemonSet on the node takes that token, calls the EKS Auth API action `AssumeRoleForPodIdentity`, and EKS Auth assumes the IAM role on the Pod's behalf and caches credentials per node for the SDKs to pick up. Unlike IRSA, where every Pod calls STS, call volume drops to once per node.

```mermaid
sequenceDiagram
  participant SDK as Pod AWS SDK
  participant Agent as Pod Identity Agent
  participant Auth as EKS Auth API
  participant STS as IAM STS
  SDK->>Agent: GET /v1/credentials 169.254.170.23
  Agent->>Auth: AssumeRoleForPodIdentity
  Auth->>STS: AssumeRole + TagSession
  STS-->>Auth: temporary credentials
  Auth-->>Agent: credentials and expiry
  Agent-->>SDK: AccessKey, Secret, Token
```

A few limits belong in your runbook. A cluster supports up to 5,000 Pod Identity associations, and each service account can be associated with one role **in the cluster's own account**. Associations are eventually consistent (delays of several seconds), so do not create them on a critical startup path. Pods behind a proxy must add `169.254.170.23` (IPv6 `fd00:ec2::23`) to `no_proxy`. The Agent runs on host networking with ports 80 and 2703, and on Auto Mode clusters you do not install the Agent at all. Credentials keep working the same way inside Nitro Sandboxes.

### 2.3 The six ABAC session tags and `PackedPolicyTooLarge`

Session tags are where Pod Identity diverges most from IRSA. Assuming the role attaches six tags automatically — `eks-cluster-arn`, `eks-cluster-name`, `kubernetes-namespace`, `kubernetes-service-account`, `kubernetes-pod-name`, `kubernetes-pod-uid` — and policies reference them as `${aws:PrincipalTag/kubernetes-namespace}`.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject"],
      "Resource": "arn:aws:s3:::team-data/*",
      "Condition": {
        "StringEquals": {
          "s3:ExistingObjectTag/kubernetes-namespace": "${aws:PrincipalTag/kubernetes-namespace}"
        }
      }
    }
  ]
}
```

These tags are transitive: when a Pod calls `AssumeRole` into another account's role, they pass through. That lets one role serve many service accounts with permissions split by tag condition. Conversely, Pod Identity cannot add arbitrary custom session tags; the association resource takes at most 50 tags, and STS allows at most 50 session tags per session. If a session tag and a role tag share a key, the session tag wins.

The trap is size. AWS STS accepts inline session policies, managed policy ARNs, and session tags in one packed binary format with its own limit; adding six session tags on top of a large policy produces `PackedPolicyTooLarge`. The fix is to turn session tags off on the association (`disableSessionTags`, or `--disable-session-tags` in the CLI). The per-association session policy added in March 2026 (`policy`) cannot be combined with session tags for the same STS size reason: the moment you specify `policy`, `--disable-session-tags` is mandatory, and omitting it fails the API call with `PackedPolicyTooLarge`. Session policies intersect with the role's permissions, which makes them useful for narrowing a shared role per service.

### 2.4 Cross-account — Target IAM Role and role chaining

When a Pod needs resources in another account, Pod Identity offers a **Target IAM Role**. An association carries two roles: `roleArn` must be in the cluster's account (IAM `PassRole` requires the passing identity and the role to be in the same account), and `targetRoleArn` can be in the same or another account. EKS performs the role chaining in one step — assume `roleArn`, then use those credentials to assume `targetRoleArn`.

The target account's trust policy trusts the source account root but adds conditions to `sts:AssumeRole` and `sts:TagSession`. With session tags enabled, condition on `aws:RequestTag/eks-cluster-arn`, `aws:RequestTag/kubernetes-namespace`, `aws:RequestTag/kubernetes-service-account`, and `aws:PrincipalARN`. With session tags disabled, EKS sets `sts:ExternalId` in the form `region/account/cluster/namespace/service-account` instead. The source role needs `sts:AssumeRole` and `sts:TagSession` permission on the target role ARN. If you also attach a session policy to the association, it restricts only the **target** role's permissions, not the source role's.

```bash
# Run in the source (cluster) account — one role-chained association for cross-account access
aws eks create-pod-identity-association \
  --cluster-name prod-cluster \
  --namespace payments \
  --service-account payments-api \
  --role-arn arn:aws:iam::111122223333:role/eks-pod-identity-primary \
  --target-role-arn arn:aws:iam::222233334444:role/eks-pod-identity-data \
  --region ap-northeast-2

# Narrow the target role with a session policy (session tags must be off)
aws eks update-pod-identity-association \
  --cluster-name prod-cluster \
  --association-id a1b2c3d4-0000-0000-0000-000000000000 \
  --policy '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"s3:GetObject","Resource":"arn:aws:s3:::partner-data/*"}]}' \
  --disable-session-tags \
  --region ap-northeast-2
```

### 2.5 Moving from IRSA to Pod Identity

If an existing credential earlier in the default credential chain (such as the node role) is still present, creating the Pod Identity association does not change behavior at first — the earlier credential keeps winning. That makes the safe migration order "create the association first, remove the old credential later."

1. Add the `pods.eks.amazonaws.com` principal with `sts:AssumeRole` and `sts:TagSession` to the role's trust policy (keep the existing OIDC principal for now).
2. Create the Pod Identity association with the same namespace and service account name.
3. Restart the Pod and confirm the `AWS_CONTAINER_CREDENTIALS_FULL_URI` environment variable is present and CloudTrail shows `AssumeRoleForPodIdentity`.
4. Remove the `eks.amazonaws.com/role-arn` annotation from the service account and delete the OIDC principal from the trust policy.
5. Once IRSA is gone from every cluster, clean up the IAM OIDC provider for that cluster (reclaiming the 100-per-account budget).

## 3. Cluster Access Control — Access Entries vs `aws-auth` ConfigMap

### 3.1 Authentication modes only move forward

A cluster has three authentication modes: `CONFIG_MAP` uses only the `aws-auth` ConfigMap, `API_AND_CONFIG_MAP` uses both, and `API` uses only Access Entries. ConfigMap-based access management is deprecated, and the EKS best practices guide says to replace it with the Cluster Access Management (CAM) API.

- Once Access Entries are enabled, they **cannot be disabled.** Switching to `API` is a one-way door — you cannot go back to `API_AND_CONFIG_MAP` or `CONFIG_MAP`.
- Conversely, the ConfigMap method can only be enabled at cluster creation; if you did not enable it then, you cannot enable it later.
- Auto Mode clusters require Access Entries and cannot disable them; the ConfigMap is optional.
- The access entries Auto Mode uses are managed by EKS and cannot be modified.

### 3.2 When the same principal exists in both, the Access Entry wins

In `API_AND_CONFIG_MAP` mode, if the same IAM principal (role) is mapped in both the `aws-auth` ConfigMap and an Access Entry, **the Access Entry mapping is used for authentication.** The two stores are separate: creating an Access Entry via CLI does not update the ConfigMap. During migration, make sure no IAM role carries two conflicting group lists, and before deleting entries EKS created in the ConfigMap for managed node groups or Fargate profiles, confirm the equivalent Access Entries exist. Delete the wrong one and the cluster breaks.

### 3.3 Access Entry structure and reserved prefixes

An Access Entry is one-to-one with an IAM principal. One principal cannot be in two Access Entries, and after creation neither the principal ARN nor the type can change. Type is not permission; it says what the principal is for.

| Type | Use | Generated username |
|---|---|---|
| `STANDARD` | General users and roles (default); cross-account ARNs allowed | For roles, `arn:aws:sts::…:assumed-role/role/session` |
| `EC2_LINUX` | Linux and Bottlerocket self-managed node roles | `system:node:` plus private DNS name |
| `EC2_WINDOWS` | Windows self-managed node roles | `system:node:` plus private DNS name |
| `EC2` | Auto Mode custom NodeClasses; self-managed nodes using the instance ID as node name | `system:node:` plus session name |
| `FARGATE_LINUX` | Fargate profiles | `system:node:` plus session name |
| `HYBRID_LINUX` | Hybrid nodes | `system:node:` plus session name |

You do not create Access Entries for managed node groups or Fargate profiles; EKS creates or updates them. Usernames and Kubernetes group names on Access Entries cannot start with `system:`, `eks:`, `aws:`, `amazon:`, or `iam:`. That is why the old `system:masters` group cannot be copied: administrators use a `STANDARD` entry with no groups plus `AmazonEKSClusterAdminPolicy`, and node roles use the `EC2_LINUX` or `EC2_WINDOWS` type (`EC2` for Auto Mode custom nodes). To include the `SessionName` placeholder in a custom username, put a colon before it. Access Entries cannot use service-linked roles (ARNs with `aws-service-role`) as principals, and if you delete an IAM principal and recreate it with the same ARN, the `roleID` changes and the old entry stops working — delete the entry with the principal.

### 3.4 Access Policies — six names and three traps

Access policies are not IAM policies; they are bundles of Kubernetes permissions. You cannot read their contents through the API, and you cannot modify or create them. The main ones:

| Policy | Scope of permissions | Typical scope |
|---|---|---|
| `AmazonEKSClusterAdminPolicy` | Cluster administrator (`*` resources and verbs) | Cluster |
| `AmazonEKSAdminPolicy` | Namespace administrator | Namespace |
| `AmazonEKSEditPolicy` | Edit resources (read and write) | Namespace |
| `AmazonEKSViewPolicy` | View most resources | Namespace |
| `AmazonEKSAdminViewPolicy` | View all resources — **including Secrets** | Namespace or cluster |
| `AmazonEKSAutoNodePolicy` | Auto Mode node components (kube-proxy, ipamd, CoreDNS, EBS CSI and so on) | Cluster |

Three traps. First, `kubectl auth can-i --list` does not show permissions granted by access policies — check `aws eks list-associated-access-policies` instead. Second, Kubernetes RBAC privilege-escalation prevention counts only RBAC-granted permissions, so a principal holding only an access policy cannot create a `Role`, `ClusterRole`, or binding that grants those permissions (`AmazonEKSClusterAdminPolicy` includes `escalate` and `bind` and is the exception). To let someone manage RBAC objects, give them RBAC through group names on the entry. Third, impersonating another user with `kubectl --as` evaluates RBAC only, so access policy permissions disappear.

An access policy scopes to the whole cluster or to a list of namespaces, and namespace names accept wildcards such as `dev-*`. When you narrow scope with the `eks:namespaces` IAM condition key, use an allowlist rather than a denylist — IAM compares the namespace literally, so a `Deny` on `kube-system` does not block `kube-*` or the cluster scope.

### 3.5 Migrating from the `aws-auth` ConfigMap

```mermaid
flowchart TB
  S["Using aws-auth ConfigMap"] --> E["List identity mappings"]
  E --> F["Run eksctl migration"]
  F --> T{"Target auth mode"}
  T -->|"API_AND_CONFIG_MAP"| P["Keep ConfigMap, run both"]
  T -->|"API"| D["Delete ConfigMap"]
  P --> N["Node roles: EC2_LINUX type"]
  D --> N
  N --> A["Admins: STANDARD + policy"]
  A --> V["Verify with kubectl"]
```

```bash
# 1) Inspect current mappings — node, admin, and user mappings all show up
eksctl get iamidentitymapping --cluster prod-cluster

# 2) Migrate in one step (eksctl 0.215.0+)
#    API deletes the ConfigMap; API_AND_CONFIG_MAP keeps it
eksctl utils migrate-to-access-entry \
  --cluster prod-cluster \
  --target-authentication-mode API_AND_CONFIG_MAP

# 3) Admin role: STANDARD plus the cluster admin policy
aws eks create-access-entry --cluster-name prod-cluster \
  --principal-arn arn:aws:iam::111122223333:role/EKS-prod-cluster-Admins \
  --type STANDARD

aws eks associate-access-policy --cluster-name prod-cluster \
  --principal-arn arn:aws:iam::111122223333:role/EKS-prod-cluster-Admins \
  --policy-arn arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy \
  --access-scope type=cluster

# 4) Auto Mode custom node role: EC2 type plus AmazonEKSAutoNodePolicy
aws eks create-access-entry --cluster-name prod-cluster \
  --principal-arn arn:aws:iam::111122223333:role/eks-node-custom --type EC2
aws eks associate-access-policy --cluster-name prod-cluster \
  --principal-arn arn:aws:iam::111122223333:role/eks-node-custom \
  --policy-arn arn:aws:eks::aws:cluster-access-policy/AmazonEKSAutoNodePolicy \
  --access-scope type=cluster
```

`eksctl utils migrate-to-access-entry --target-authentication-mode API` refuses to switch the mode to `API` if the ConfigMap has any of these: an account-level identity mapping (mapping all node roles at once), a principal mapped to a group starting with `system:` other than `system:masters`, `system:bootstrappers`, or `system:nodes`, or a service-linked role mapping. Clean those up first, or stay in `API_AND_CONFIG_MAP` and move them one at a time.

### 3.6 IAM Identity Center integration

The modern default for human access is IAM Identity Center (formerly AWS SSO) permission set roles. Identity Center maps users and groups to permission sets, and users assume the resulting role through an AWS CLI profile. In EKS you put that role's ARN into the Access Entry. The key detail is to **strip the path from the role ARN**: if it is `arn:aws:iam::111122223333:role/aws-reserved/sso.amazonaws.com/ap-northeast-2/AWSReservedSSO_PlatformAdmin_0a1b...`, use `arn:aws:iam::111122223333:role/AWSReservedSSO_PlatformAdmin_0a1b...`. Access Entries accept an ARN with a path, but the tools of an Identity Center user present the pathless form, and if the two disagree the mapping fails.

```bash
# Create kubeconfig from the Identity Center profile, then check the auth mode
aws eks update-kubeconfig --name prod-cluster --profile platform-admin
aws eks describe-cluster --name prod-cluster \
  --query 'cluster.accessConfig.authenticationMode' --output text
```

## 4. EKS Capabilities — Managed Argo CD, ACK, and kro

### 4.1 Platform features that run outside the cluster

EKS Capabilities became generally available on November 30, 2025. It runs Argo CD (continuous delivery), ACK (AWS resource management), and kro (Kube Resource Orchestrator) in AWS-owned infrastructure outside your cluster nodes. Think of it as moving controllers off the cluster: AWS handles scaling, patching, and upgrades and installs the needed CRDs automatically. It does not consume worker node CPU, memory, or IPs, so it drops out of capacity planning.

- You can have **one of each type per cluster** (one Argo CD, one ACK, one kro). The three are independent and opt-in.
- It is available in every commercial Region where EKS is available, including Seoul; GovCloud and China Regions are excluded.
- Each capability has an IAM Capability Role (trust principal `capabilities.eks.amazonaws.com`, actions `sts:AssumeRole` and `sts:TagSession`), while in-cluster permissions come from Kubernetes RBAC and EKS access policies — IAM and RBAC each hold half.
- Creation requires `--delete-propagation-policy RETAIN`: deleting the capability leaves Applications and deployed workloads in the cluster.

### 4.2 Comparing the three capabilities

| Aspect | Argo CD | ACK | kro |
|---|---|---|---|
| What it does | Syncs Applications from Git and corrects drift; multi-cluster | Manages 50+ AWS services (200+ CRDs) as Kubernetes resources | Creates a custom API by composing resources in a `ResourceGraphDefinition` |
| Auth and permissions | IAM Identity Center required; global roles ADMIN, EDITOR, VIEWER plus project roles | Capability IAM Role plus Kubernetes RBAC | Capability IAM Role is trust-only; resource permissions via access entries |
| Key limits | 3,000 Applications, 100 remote clusters, 150 resources per Application, 1,000 Identity Center identities per capability | Billed per managed resource; CRDs per service | 64 resources per RGD |
| Notes | Local cluster must be registered too; UI, CLI, and API provided | Cross-account and cross-Region; read-only resources and read-only adoption | CEL expressions, conditional resources, automatic DAG dependency inference |

Argo CD only authenticates through Identity Center; local users are not supported. The global roles (ADMIN, EDITOR, VIEWER) govern Argo CD itself, so EDITOR and VIEWER users cannot even see Applications unless a project role is mapped. To deploy to multiple clusters from one Argo CD instance, register a cluster secret for each target cluster and create an access entry for the Argo CD role in that cluster. Remote cluster access entries are manual, not automatic.

As of November 2026, kro uses a single primary resource, the `ResourceGraphDefinition` (RGD) at `kro.run/v1alpha1`. When you create an RGD, kro validates CEL syntax, type-checks against schemas, verifies field existence, and detects circular dependencies at creation time; it infers the dependency DAG from field references, creates in topological order, and deletes in reverse. `includeWhen` enables conditional resources but can only reference `schema.spec` fields. kro is not recommended for imperative runtime logic, or for single, independent resources with no dependencies. RGDs have no built-in versioning: make a breaking change by creating a new RGD under a different name and migrating instances. There is a ceiling of 64 resources per RGD. Creating the capability automatically adds an access entry with `AmazonEKSKROPolicy`, but the permission to create the underlying Deployments, Services, or ACK resources must be granted separately under least privilege (associating `AmazonEKSClusterAdminPolicy` is fine for a proof of concept, not production).

### 4.3 Capabilities pricing — a base hourly rate plus resource hours

Capabilities pricing has two components: a base hourly rate for each running capability and a usage charge proportional to the number of resources it manages. Both are billed hourly with no minimum commitment or upfront fee. The pricing page example (`us-east-1`, 730 hours per month) gives these rates.

| Capability | Base per hour | Usage per hour | Monthly example (730h) |
|---|---|---|---|
| Argo CD | $0.03 | $0.0015 per Application | 100 apps: $21.90 + $109.50 = $131.40 |
| ACK | $0.005 | $0.00005 per AWS resource | 1,000 resources: $3.65 + $36.50 = $40.15 |
| kro | $0.005 | $0.00005 per RGD instance | 1,000 RGDs: $3.65 + $36.50 = $40.15 |

With all three enabled at that scale the total is $211.70 per month. An Argo CD Application counts **once per target cluster deployment**: one Application deployed to five clusters is billed five times, and Applications generated by ApplicationSets count individually. Resource count is cost, so compare against the node and staffing cost of self-managed controllers, and remember that managed capabilities get more expensive as the number of managed objects grows. You can track capability cost separately from the cluster fee with tags in Cost Explorer and CUR.

### 4.4 Examples — an Argo CD capability and a kro RGD

```bash
# 1) Capability role trust policy, then create the role
cat > argocd-trust-policy.json <<'EOF'
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Service": "capabilities.eks.amazonaws.com" },
    "Action": ["sts:AssumeRole", "sts:TagSession"]
  }]
}
EOF
aws iam create-role --role-name ArgoCDCapabilityRole \
  --assume-role-policy-document file://argocd-trust-policy.json

# 2) Create the Argo CD capability — Identity Center instance and RBAC mapping required
aws eks create-capability \
  --cluster-name prod-cluster \
  --capability-name prod-argocd \
  --type ARGOCD \
  --role-arn arn:aws:iam::111122223333:role/ArgoCDCapabilityRole \
  --delete-propagation-policy RETAIN \
  --configuration '{
    "argoCd": {
      "namespace": "argocd",
      "awsIdc": {
        "idcInstanceArn": "arn:aws:sso:::instance/ssoins-0123456789abcdef0",
        "idcRegion": "ap-northeast-2"
      },
      "rbacRoleMappings": [{
        "role": "ADMIN",
        "identities": [{ "id": "a1b2c3d4-5678-90ab-cdef-0123456789ab", "type": "SSO_GROUP" }]
      }]
    }
  }'

# 3) Confirm the status is ACTIVE
aws eks describe-capability --cluster-name prod-cluster \
  --capability-name prod-argocd --query 'capability.status' --output text
```

```yaml
apiVersion: kro.run/v1alpha1
kind: ResourceGraphDefinition
metadata:
  name: webapplication
spec:
  schema:
    apiVersion: v1alpha1
    kind: WebApplication
    group: kro.run
    spec:
      name: string | required=true
      image: string | default="nginx:latest"
      replicas: integer | default=3
  resources:
    - id: deployment
      template:
        apiVersion: apps/v1
        kind: Deployment
        metadata:
          name: ${schema.spec.name}
        spec:
          replicas: ${schema.spec.replicas}
          selector:
            matchLabels:
              app: ${schema.spec.name}
          template:
            metadata:
              labels:
                app: ${schema.spec.name}
            spec:
              containers:
                - name: app
                  image: ${schema.spec.image}
                  ports:
                    - containerPort: 80
    - id: service
      template:
        apiVersion: v1
        kind: Service
        metadata:
          name: ${schema.spec.name}
        spec:
          selector:
            app: ${schema.spec.name}
          ports:
            - port: 80
              targetPort: 80
```

## 5. Kubernetes Version Lifecycle and the Extended Support Cost Trap

### 5.1 14 months standard, 12 months extended — and $0.60/h

Every EKS minor version gets **14 months of standard support** after its release and then **12 months of extended support**. Standard support costs $0.10 per cluster-hour; extended support costs $0.60 per hour ($0.10 standard plus $0.50 extended). Stay on one version for 26 months as in the pricing example and you pay $0.10 for the first 14 and $0.60 for the remaining 12, averaging $0.33 per hour. If you have not upgraded before extended support ends, the cluster is **automatically upgraded to the oldest currently supported extended version**.

Extended support is not cheap. A single cluster at 730 hours per month costs $438 (0.60 × 730) versus $73 on standard — six times as much. With several clusters the difference multiplies.

### 5.2 The official release calendar as of January 1, 2027

The official table (UTC+0) with each version's status on January 1, 2027:

| Version | EKS release | End of standard | End of extended | Status 2027-01-01 |
|---|---|---|---|---|
| `1.37` | 2026-10-01 | 2027-12-01 | 2028-12-01 | Standard |
| `1.36` | 2026-06-02 | 2027-08-02 | 2028-08-02 | Standard |
| `1.35` | 2026-01-27 | 2027-03-27 | 2028-03-27 | Standard (3 months left) |
| `1.34` | 2025-10-02 | 2026-12-02 | 2027-12-02 | **Extended — billing now** |
| `1.33` | 2025-05-29 | 2026-07-29 | 2027-07-29 | Extended |
| `1.32` | 2025-01-23 | 2026-03-23 | 2027-03-23 | Extended — **ends March 23** |

As of January 1, 2027, any `1.34` cluster has been in extended support billing since December 2. `1.32` leaves extended support on March 23, 2027, so without an upgrade it auto-upgrades to the oldest supported extended version. `1.35` also ends standard support on March 27.

### 5.3 The most common trap — the default `supportType` depends on how you created the cluster

The upgrade policy default for a new cluster depends on how it was created. The console defaults to `STANDARD` (extended support disabled), while **creating through the API, CLI, or CloudFormation without specifying a policy defaults to `EXTENDED`**. Clusters built by IaC therefore slip into $0.60 per hour the moment standard support ends, with nobody noticing.

```bash
# Check the current upgrade policy
aws eks describe-cluster --name prod-cluster \
  --query 'cluster.upgradePolicy.supportType' --output text

# Lower to standard support (only possible before entering extended support)
aws eks update-cluster-config --name prod-cluster \
  --upgrade-policy supportType=STANDARD

# Per-version end dates for standard and extended support
aws eks describe-cluster-versions --query \
  'clusterVersions[].[clusterVersion,status,endOfStandardSupportDate,endOfExtendedSupportDate]' \
  --output table
```

There is an important limit: **once a cluster has entered extended support, you cannot disable extended support.** Disabling works only on clusters still in standard support. Also, you can roll back to the previous minor version within 7 days of an in-place upgrade; if the target is on extended support you must first set the upgrade policy to `EXTENDED`, and billing resumes from that moment. Clusters auto-upgraded at the end of extended support cannot be rolled back.

### 5.4 Upgrade order and Auto Mode rollback

Upgrade the control plane first and bring nodes and add-ons along afterward: the control plane API tolerates being ahead of nodes, not behind. In Auto Mode, AWS patches and replaces nodes, so nodes follow as you raise the control plane version. When you roll back an Auto Mode cluster, AWS **rolls back the worker nodes before reverting the control plane**, honoring your PDBs and NodePool disruption budgets. A PDB that forces zero disruption can stall node replacement, so before upgrading, check which PDBs block progress. Scheduling and PDB design continues in [Kubernetes scheduling and PDB](/en/posts/kubernetes-scheduling-affinity-pdb-descheduler-design/).

```mermaid
flowchart TB
  V["Current Kubernetes version"] --> S{"In standard support"}
  S -->|"yes"| A["Upgrade before 14 months"]
  S -->|"no"| E["Extended support $0.60/h"]
  E --> C{"How created"}
  C -->|"Console"| C1["Console: STANDARD"]
  C -->|"API or CLI"| C2["API or CLI: EXTENDED"]
  E --> N{"Before 26 months"}
  N -->|"yes"| R["Rollback 7d, billing resumes"]
  N -->|"no"| U["Auto-upgrade"]
```

## 6. Networking, Security, Troubleshooting, and Checklist

### 6.1 Pod IP exhaustion in Auto Mode — prefixes versus single IPs

The Auto Mode VPC CNI uses **prefix delegation (`/28`)** by default. Each node reserves one `/28` (16 IPs) up front and adds another `/28` when Pods exceed the current block. For Pod-sparse workloads (GPU, ML, strong anti-affinity), reserving at least 16 IPs per node fills a `/20` subnet quickly at hundreds of nodes per Availability Zone. In that case set `advancedNetworking.ipv4PrefixSize: "32"` for **secondary IP mode**, which allocates one IP per Pod (capped by the instance type's ENI IP limit). The built-in `general-purpose` and `system` pools use the auto-created `default` NodeClass, so changing this requires a custom NodeClass and NodePool.

To separate Pod subnets and security groups from nodes, specify `podSubnetSelectorTerms` and `podSecurityGroupSelectorTerms` **together**. The node's primary ENI holds only the node IP, while Pods get IPs from secondary ENIs in the Pod subnets using `/28` (falling back to `/32` when no contiguous block is free). The Pod subnet's security groups apply to traffic inside the VPC; traffic leaving the VPC is SNATed to the node's primary ENI IP under the default `snatPolicy: Random`, so the node's security groups apply there. IPv6 clusters get one `/80` prefix per node and set max Pods to 110 on every instance type (since December 7, 2026, or the NodeClass `maxPods` value if lower). Use `associatePublicIPAddress` to prevent public IPs on nodes and `kmsKeyID` for root and data volume encryption. Pair this with [AWS VPC networking design](/en/posts/aws-vpc-nat-gateway-privatelink-networking-design/) for NAT, endpoints, and CIDR planning.

### 6.2 The three flavors of security groups and DRA

Three different things are called "SecurityGroupPolicy," so keep them straight.

| Mechanism | API group | Behavior |
|---|---|---|
| NodeClass `podSecurityGroupSelectorTerms` | `eks.amazonaws.com/v1` | Same security groups for every Pod on nodes of that NodeClass |
| `SecurityGroupPolicy` (Auto Mode, 1.36+) | `eks.amazonaws.com/v1` | Different security groups per Pod label or service account |
| `SecurityGroupPolicy` (VPC CNI, non-Auto Mode) | `vpcresources.k8s.aws/v1beta1` | Per-Pod security groups on non-Auto Mode clusters; spec incompatible |

The Auto Mode `SecurityGroupPolicy` attaches one branch ENI per policy on each node (behind the trunk ENI) and sends matched Pod traffic through it. Traffic between two Pods under the same policy on the same node is also evaluated, so without a self-referencing inbound rule those Pods cannot reach each other. Node-local traffic to IMDS, the Pod Identity Agent, kubelet probes, and CoreDNS is exempt. A Pod matching two policies is rejected at admission, and no more than five policies per node is recommended for scheduler performance. It costs nothing extra and needs Kubernetes 1.36+.

Since November 9, 2026, Auto Mode supports DRA (Dynamic Resource Allocation) for NVIDIA GPUs and EFA. The NVIDIA DRA driver and the EFA DRA driver (DRANET) are built into the node runtime, so you do not install or upgrade them; you select devices by attributes such as model, architecture, or sharing a PCIe root, and autoscaling picks instances to match. Workloads using DRA and workloads using device plugins never share a node for the same device type. Note that **GPU sharing through DRA, including time-slicing and MIG, is not available in Auto Mode.**

### 6.3 Diagnostic commands

```bash
# Cluster, auth mode, and upgrade policy in one shot
aws eks describe-cluster --name prod-cluster --query \
  'cluster.{version:version,auth:accessConfig.authenticationMode,support:upgradePolicy.supportType}' \
  --output json

# Access Entries and associated policies for human principals
aws eks list-access-entries --cluster-name prod-cluster --output table
aws eks list-associated-access-policies --cluster-name prod-cluster \
  --principal-arn arn:aws:iam::111122223333:role/EKS-prod-cluster-Admins --output table

# Pod Identity associations and session tag setting
aws eks list-pod-identity-associations --cluster-name prod-cluster --output table
aws eks describe-pod-identity-association --cluster-name prod-cluster \
  --association-id a1b2c3d4-0000-0000-0000-000000000000

# Access policy list and capability status
aws eks list-access-policies --output table
aws eks describe-capability --cluster-name prod-cluster --capability-name prod-argocd \
  --query 'capability.status' --output text

# Confirm the Pod Identity endpoint is visible inside a Pod (for proxy no_proxy checks)
kubectl exec deploy/payments-api -- env | grep -E 'AWS_CONTAINER|NO_PROXY'
```

### 6.4 Troubleshooting by symptom

| Symptom | Likely cause | Fix |
|---|---|---|
| Pod Identity call fails with `PackedPolicyTooLarge` | Six session tags plus a large policy or a session policy | Disable session tags on the association (`--disable-session-tags`); required when using a session policy |
| Adding a session policy is rejected by the API | Session tags are enabled | Session tags and session policies cannot combine; disable tags and update again |
| A principal migrated from `aws-auth` gets `AccessDenied` | The Access Entry overrides the ConfigMap mapping, or the node role was made `STANDARD` | Remember Access Entry precedence; recreate node roles as `EC2_LINUX`, `EC2_WINDOWS`, or `EC2` |
| After switching to `API`, ConfigMap access is gone | Enabling Access Entries is irreversible | Do not try to go back; manage with Access Entries and policies. Validate in `API_AND_CONFIG_MAP` first |
| The bill shows $0.60 per hour | API, CLI, or CloudFormation cluster defaulted to `EXTENDED`, or a rollback to an extended version | Check `supportType` with `describe-cluster`; while in standard support set `supportType=STANDARD` and upgrade |
| Disabling extended support is refused | The cluster already entered extended support | It cannot be disabled; upgrade to a newer version |
| Auto Mode nodes do not join | The custom `NodeClass` node role has no access entry | Create an `EC2` type access entry and associate `AmazonEKSAutoNodePolicy` |
| Pods stay `Pending` and no nodes launch | NodePool `limits` reached, or a PDB or `do-not-disrupt` blocks consolidation | Check `kubectl describe pod` events, raise NodePool `limits`, remove unnecessary `do-not-disrupt` |
| Pods stay `Pending` and IPs are exhausted | `/28` prefixes reserve 16 IPs per node and fill the subnet | Use a custom NodeClass with `ipv4PrefixSize: "32"` or add Pod subnets via `podSubnetSelectorTerms` |
| A `SecurityGroupPolicy` Pod is rejected | It matches two policies, or same-policy Pods cannot talk | Remove duplicate labels or service accounts; add a self-referencing inbound rule |
| After a restart Pods revert to old requests | Resource Optimization `Apply` values persist after the policy is removed | Switch the policy to `Recommend` or opt out, then `kubectl rollout restart` |
| Argo CD capability cannot see Applications | Only global roles mapped (EDITOR and VIEWER need project roles), or missing remote cluster access entry | Map project roles; register remote clusters and create access entries |
| Recreated IAM principal fails to authenticate | Deleting and recreating the principal changed its `roleID` | Delete and recreate the Access Entry too |

### 6.5 A 12-item production checklist

1. Did you pick compute from workload constraints (Windows, custom AMIs, privileged host tools, GPU) first, and document where you will mix Auto Mode, MNG/Karpenter, and Fargate?
2. If you use Auto Mode, does every custom NodePool set a `limits` cost ceiling and an explicit `consolidationPolicy` (`Balanced` or `WhenEmptyOrUnderutilized`)?
3. Have you updated incident procedures for the 21-day node lifetime and no SSH/SSM (ephemeral debug containers, Support cases)?
4. Is Pod Identity the default, and do you know the six session tags, `PackedPolicyTooLarge`, and the session policy constraint?
5. Is cross-account access designed with `targetRoleArn` role chaining, and does the target trust policy condition on `aws:RequestTag` or `ExternalId`?
6. Did you include the $0.10 hourly cluster fee, management fee, control-plane cross-AZ traffic, load balancers, and NAT in the cost estimate?
7. Before enabling Access Entries, did you validate in `API_AND_CONFIG_MAP` and tell the team the change is irreversible?
8. In the `aws-auth` migration, did node roles move to `EC2_LINUX`, `EC2_WINDOWS`, or `EC2`, and admins to `STANDARD` plus `AmazonEKSClusterAdminPolicy`?
9. Do you know that a principal holding only access policies cannot create RBAC objects, and have you granted group RBAC only where needed?
10. Is human access unified on IAM Identity Center permission sets plus Access Entries using the pathless role ARN?
11. Do you know a cluster created outside the console may have `supportType` set to `EXTENDED`, and did you put the next upgrade date from `describe-cluster-versions` on the calendar?
12. If you enabled Capabilities, do you monitor Applications, ACK resources, and RGDs as a cost metric and keep authentication least-privilege (RBAC, session policies)?

### 6.6 Wrapping up

The hard part of EKS design is not the feature list but the defaults — Auto Mode's 21-day node lifetime and off-cluster controllers, Pod Identity's session tags and `PackedPolicyTooLarge`, Access Entries overriding the ConfigMap and the irreversible authentication mode, Capabilities' hourly resource-based billing, and the `EXTENDED` default that depends on how the cluster was created along with $0.60 per hour. Once those five are clear, the 2026 additions — Resource Optimization, Security Groups for Pods, DRA, `Balanced` consolidation — slot naturally into place.

Least-privilege IAM evaluation and STS continue in [AWS IAM least-privilege design](/en/posts/aws-iam-least-privilege-policy-evaluation-sts-design/), cluster DNS and CoreDNS in [Kubernetes DNS and CoreDNS](/en/posts/kubernetes-dns-coredns-nodelocal-design/), Pod network policy in [Kubernetes NetworkPolicy](/en/posts/kubernetes-networkpolicy-cilium-ebpf-design/), and secret rotation in [Kubernetes secrets and external secrets](/en/posts/kubernetes-secrets-eso-vault-rotation-design/). For the ECS counterpart, compare with [AWS ECS Fargate in practice](/en/posts/aws-ecs-fargate-architecture-deployment-scaling-design/).
