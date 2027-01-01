---
layout: post
title: "AWS EKS实战设计：Auto Mode、Pod Identity、Access Entries与Capabilities"
summary: "以2026年末官方文档整理EKS Auto Mode与计算选型、Pod Identity与IRSA、Access Entries、Capabilities，以及Kubernetes版本与延长支持费用。"
image: /img/og/aws-eks-auto-mode-pod-identity-access-entries-design-zh.png
image_alt: "AWS EKS实战设计：Auto Mode、Pod Identity、Access Entries与Capabilities"
category: 开发
lang: zh
ref: aws-eks-auto-mode-pod-identity-access-entries-design
permalink: /zh/posts/aws-eks-auto-mode-pod-identity-access-entries-design/
---

<dl class="facts">
  <div><dt>标准支持期</dt><dd>14<small>个月</small></dd></div>
  <div><dt>延长支持每小时</dt><dd>$0.60</dd></div>
  <div><dt>Auto Mode节点寿命</dt><dd>21<small>天</small></dd></div>
  <div><dt>IRSA OIDC上限</dt><dd>100<small>个</small></dd></div>
</dl>

设计一个EKS集群时，要做的决定比想象中多。节点由谁打补丁，Pod用哪个IAM角色调用AWS，人员从哪里获得`kubectl`权限，GitOps控制器跑在哪些节点上，以及Kubernetes版本必须最晚什么时候升级。而从2025年末到2026年末，这五个领域全都发生了很大变化。Auto Mode改变了节点契约本身，Capabilities把Argo CD、ACK、kro搬到了集群之外，`aws-auth` ConfigMap被弃用，Extended Support则在悄悄按每小时$0.60计费。

本文依据2026年12月末的官方文档（`docs.aws.amazon.com/eks/latest/userguide/`、定价页面、What's New和Auto Mode发布说明），按实际遇到顺序梳理五个决定。除特别说明外，美元金额为美国东部（弗吉尼亚北部，`us-east-1`）的按需价格；Auto Mode示例直接沿用定价页面的示例。

1. 计算选型 — EKS Auto Mode vs 托管节点组/Karpenter vs Fargate，Auto Mode费用与2026年时间线
2. Pod Identity vs IRSA — 信任策略、会话标签ABAC、跨账户Target IAM Role
3. 集群访问控制 — Access Entries与`aws-auth` ConfigMap迁移、IAM Identity Center
4. EKS Capabilities — 托管Argo CD、ACK、kro与按小时计费
5. Kubernetes版本生命周期 — 标准14个月、延长12个月、$0.60/h的陷阱与回滚
6. 网络、安全、故障排查与12项检查清单

## 1. 计算选型 — Auto Mode、托管节点组 + Karpenter、Fargate

### 1.1 三种方案一览

EKS的计算不是只能选一种，可以在同一集群里混用。但总要有一个默认值，所以先用一张表理清管理范围、成本和放弃的自由。

| 项目 | EKS Auto Mode | 托管节点组 + Karpenter | Fargate |
|---|---|---|---|
| 节点管理 | AWS负责AMI、补丁、替换和扩缩容 | AMI和节点组由我负责，扩缩容交给MNG的ASG或自建Karpenter | 无节点，按Pod计费与隔离 |
| 额外费用 | EC2价格 + 按实例类型收取的管理费 | 无（仅EC2价格） | 按vCPU和内存按秒计费，最低1分钟 |
| OS与AMI | AWS固定AMI（Bottlerocket系），不能自定义 | 支持AL2023、Bottlerocket、自定义AMI | AWS托管的微型VM |
| 节点访问 | 不支持SSH和SSM，只读根文件系统，SELinux | 可以 | 无节点 |
| Windows | 不支持 | 支持 | 不支持 |
| GPU与EFA | 支持（NVIDIA、Trainium，DRA需1.36+） | 支持 | 不支持 |
| Spot与预留容量 | 内置池仅按需；自定义池可用Spot、ODCR、Capacity Blocks | 支持 | 通过Spot与Savings Plans打折 |
| DaemonSet | 可以（需验证对宿主机的前提假设） | 可以 | 不可以 |
| 硬性限制 | 不能访问节点、不能用自定义AMI、不能用特权宿主机工具；节点最长寿命21天 | 运维负担全在自己 | 不能使用DaemonSet、GPU、特权容器、`hostPath` |

一句话总结：Auto Mode是“把节点当作可信设备，同时把运维交出去”的选择。如果需要直接改节点OS、需要Windows或自定义AMI，或者宿主机级安全代理要求`hostPath`、内核模块，那么托管节点组或Karpenter才是答案。如果是常驻且不需要节点概念的小服务，Fargate最简单，但仅限于没有DaemonSet、GPU、特权容器的情况。扩缩容本身（Karpenter、HPA、KEDA）在[Kubernetes扩缩容设计](/zh/posts/k8s-autoscaling-hpa-keda-karpenter-design/)中有更深入的讨论。

### 1.2 Auto Mode实际管理什么 — 集群外与节点内

理解Auto Mode最关键的区别是“控制器跑在哪里”。Karpenter（计算扩缩容）、AWS Load Balancer Controller、EBS CSI驱动、EKS Pod Identity Agent、Node Monitoring Agent运行在EKS控制平面和AWS拥有的基础设施上。集群里`kubectl get pods`能看到的只有Metrics Server之类的Pod，这些控制器的日志看不到，出问题时只能提AWS Support工单。另一方面，VPC CNI、CoreDNS、kube-proxy、GPU驱动与插件则作为系统进程运行在每个节点上。

因此在Auto Mode集群里，VPC CNI、`kube-proxy`、CoreDNS、EBS CSI、Pod Identity Agent这些附加组件是多余的，不必安装。反过来，如果集群同时混用Auto Mode节点和托管节点组，为了其他计算类型这些附加组件仍然需要。AWS给附加组件加了反亲和，让它们的Pod只落在受支持的计算类型上，也可以用`DescribeAddonVersions`查看各附加组件及版本支持的计算类型。

节点契约也与普通EC2不同。AMI被视为不可变，使用SELinux强制模式与只读根文件系统；禁止SSH和SSM连接，也不能修改实例IAM角色、更换根卷或挂载额外ENI。作为交换，Auto Mode会检测Spot中断通知、EC2状态检查失败和计划维护事件并自动替换节点（2026年6月9日起增加`DescribeInstanceStatus`轮询），节点最长寿命为**21天**。这21天既是补丁周期，也意味着“你不能在节点上留下任何手动改动”。

默认会创建两个NodePool（`general-purpose`、`system`），两者都把实例族限定为C、M、R，第5代及以上，且仅按需。但它们没有设置资源`limits`，所以突发较大的工作负载应创建带`limits`的自定义NodePool作为成本上限。另外，Auto Mode要求Access Entries且无法关闭。EKS为`AWSServiceRoleForAmazonEKS`自动创建的access entry带有`eks:managed`组（2026年8月17日文档化），如果托管控制器需要额外RBAC，可以在这个组上挂一个范围很窄的`RoleBinding`。

创建自定义`NodeClass`时，节点IAM角色也由自己指定。此时必须为该角色创建`EC2`类型的access entry并关联`AmazonEKSAutoNodePolicy`，节点才能加入集群。使用内置节点类和内置池时，这个access entry由EKS管理。

```yaml
apiVersion: eks.amazonaws.com/v1
kind: NodeClass
metadata:
  name: gpu-inference
spec:
  role: eks-node-gpu            # 该角色需要 EC2 类型的 access entry 与 AmazonEKSAutoNodePolicy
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

### 1.3 费用 — 叠加在EC2价格之上的管理费

Auto Mode费用分三层。第一层是与其他EKS集群相同的集群费用（标准支持版本每小时`$0.10`），第二层是EC2实例费用，第三层是Auto Mode管理费。管理费**按秒计费、最低1分钟**，并因实例类型而异。按需、1年或3年RI、Compute Savings Plans、Spot等EC2购买选项只作用于EC2部分，管理费与购买选项无关。如果组织整体计划超过150个节点，定价页面建议联系账户团队。

从美国西部（俄勒冈）定价示例看，管理费约为该实例按需价格的12%。

| 实例 | EC2 每小时 | Auto Mode 每小时 |
|---|---|---|
| c6a.2xlarge | $0.306 | $0.03672 |
| c6a.4xlarge | $0.612 | $0.07344 |
| m5a.2xlarge | $0.344 | $0.04128 |
| m5a.xlarge | $0.172 | $0.02064 |
| 合计 | $1.434 | $0.17208 |

自2026年7月1日起，GPU与加速实例的管理费下调：G系列降35%，P系列和AWS Trainium降60%，并自动适用于所有Auto Mode集群（What's New 2026-07-07）。如果在Auto Mode上跑GPU训练或推理，值得重新算账，降价后实际比例会低于示例中的12%。准确的分类单价请查阅定价页面和Price List API。

托管节点组和开源Karpenter没有管理费，需要把大约12%与自行运营控制器、打AMI补丁、替换节点的人力成本相比较。Fargate在`us-east-1`为每vCPU小时`$0.04048`、每GB小时`$0.004445`（其他区域单价不同），从镜像拉取开始计费，最低1分钟。无论选哪种，节点到控制平面的跨AZ流量、NAT网关、EBS、公有IPv4以及控制器创建的ALB/NLB费用都另行计算。

### 1.4 Auto Mode 2025—2026年变更时间线

| 日期 | 变更 |
|---|---|
| 2025-11-19 | G、P、Trn本地NVMe实例启用SOCI并行拉取与解压；静态容量Node Pool |
| 2025-12-19 | Secondary IP模式（`ipv4PrefixSize: "32"`）— 每个Pod 1个IP，代替每节点预留16个 |
| 2026-02-10 | 托管组件日志可投递到CloudWatch Logs、S3或Firehose |
| 2026-06-03 | 支持Interruptible Capacity Reservations（2分钟预警后腾空） |
| 2026-07-01 | GPU管理费下调 — G 35%，P与Trainium 60% |
| 2026-07-21 | NodeClass静态网络接口（EFA）配置 |
| 2026-10-01 | 新建1.37 NodePool默认`consolidationPolicy: Balanced` |
| 2026-10-12 | `advancedCompute` — kubelet设置、内核sysctl、大页 |
| 2026-10-26 | 支持Gateway API（`HTTPRoute`、`GRPCRoute`、`TCPRoute`、`UDPRoute`） |
| 2026-11-09 | NVIDIA GPU与EFA的DRA；Nitro Sandboxes（`isolated-sandbox`、`confidential-sandbox`） |
| 2026-11-11 | 按Pod分配安全组（`SecurityGroupPolicy`，`eks.amazonaws.com/v1`） |
| 2026-11-17 | Resource Optimization预览（`ClusterResourceOptimizationPolicy`） |
| 2026-11-23 | 支持EC2 G7（RTX PRO 4500 Blackwell） |
| 2026-12-14 | 可自定义Auto Mode节点的CoreDNS Corefile |

其中三项对实践最直接。第一，从1.37起新建NodePool默认使用`Balanced`整合策略。`WhenEmptyOrUnderutilized`只要每小时省1美分就会驱逐Pod，而`Balanced`会比较打断Pod的代价与每小时节省额，只有划算时才替换。如果GitOps清单里省略`consolidationPolicy`，集群对象会显示`Balanced`而Git里没有值，一旦删除重建或在1.37新集群上引导，就会悄悄变成`Balanced`。最好显式写明。两个内置NodePool由EKS每小时调和，无法就地覆盖该字段。

第二，Resource Optimization（预览）在Kubernetes 1.36+的Auto Mode集群上创建`ClusterResourceOptimizationPolicy`即可使用。默认的`Recommend`只生成建议，`Apply`会**原地**调整Pod大小，从不修改Deployment或StatefulSet模板，因此Argo CD和Flux检测不到漂移。它把CPU请求设为观测第95百分位约为请求的87%，内存约为70%，每个容器需要约12小时使用历史。支持包括首尔（`ap-northeast-2`）在内的7个区域，无额外费用，没有自动回滚，所以生产上先用`Recommend`，确认后再切到`Apply`。

第三，Security Groups for Pods（2026-11-11）通过`SecurityGroupPolicy`按Pod标签或服务账户分配安全组。需Kubernetes 1.36+，无额外费用，支持Auto Mode所有区域。但它的API组是`eks.amazonaws.com/v1`，与非Auto Mode集群的`vpcresources.k8s.aws/v1beta1`的`SecurityGroupPolicy`规范不兼容。

### 1.5 计算选型流程图

```mermaid
flowchart TB
  S["选择集群计算"] --> Q1{"需要Windows节点吗"}
  Q1 -->|"是"| M["托管节点组"]
  Q1 -->|"否"| Q2{"GPU或EFA训练推理"}
  Q2 -->|"是"| A1["Auto Mode自定义池"]
  Q2 -->|"否"| Q3{"需要主机级控制吗"}
  Q3 -->|"是"| K["MNG或自建Karpenter"]
  Q3 -->|"否"| Q4{"运维余量与突发预测"}
  Q4 -->|"有余量"| A2["Auto Mode默认池"]
  Q4 -->|"简单常驻服务"| F["考虑Fargate"]
```

## 2. Pod Identity vs IRSA

### 2.1 有什么区别 — 先看表

给Pod授予AWS权限的两种方法在“谁信任这个角色”上分道扬镳。IRSA为每个集群创建OIDC提供者，并把该主体写进角色的信任策略。Pod Identity则由角色信任一个AWS服务主体`pods.eks.amazonaws.com`，由EKS的关联（association）决定哪个集群、命名空间、服务账户可以使用它。

| 项目 | EKS Pod Identity | IRSA |
|---|---|---|
| 信任策略主体 | `pods.eks.amazonaws.com`，`sts:AssumeRole`与`sts:TagSession` | 每个集群的OIDC提供者ARN |
| 集群扩展 | 不需要OIDC提供者，不受每账户100个OIDC的限制 | IAM默认每账户100个OIDC提供者 |
| 角色复用 | 信任策略设置一次，所有集群通用 | 每个集群都要往信任策略加OIDC主体 |
| 信任策略大小 | 不写按服务账户的条件 | 默认2048字符，通常约4条关系，提升后最多8条 |
| 凭证路径 | Pod Identity Agent → EKS Auth `AssumeRoleForPodIdentity` | Pod内SDK直接调用STS `AssumeRoleWithWebIdentity` |
| STS限流 | Pod不调用STS | 取决于SDK逻辑，调用会增多并可能被限流 |
| 会话标签与ABAC | 自动附加6种会话标签 | 不支持会话标签 |
| 适用环境 | 仅Amazon EKS | EKS、EKS Anywhere、ROSA、EC2上的自管K8s |

官方文档建议尽可能使用Pod Identity。只有在EKS之外的集群（本地、其他云、ROSA）共享凭证，或仍有尚不支持Pod Identity的SDK和代理时，才保留IRSA。

### 2.2 Pod Identity如何分发凭证

为服务账户创建关联后，EKS会自动把两个环境变量（`AWS_CONTAINER_CREDENTIALS_FULL_URI=http://169.254.170.23/v1/credentials`、`AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE`）和投影令牌卷注入Pod清单。投影令牌的audience为`pods.eks.amazonaws.com`，有效期为24小时（86400秒）。节点上的Pod Identity Agent DaemonSet拿到令牌后调用EKS Auth API的`AssumeRoleForPodIdentity`，EKS Auth代Pod向IAM STS代入角色，按节点缓存凭证再交给各Pod的SDK。与每个Pod都调用STS的IRSA相比，调用量降到每节点一次。

```mermaid
sequenceDiagram
  participant SDK as Pod中的AWS SDK
  participant Agent as Pod Identity Agent
  participant Auth as EKS Auth API
  participant STS as IAM STS
  SDK->>Agent: GET /v1/credentials 169.254.170.23
  Agent->>Auth: AssumeRoleForPodIdentity
  Auth->>STS: AssumeRole + TagSession
  STS-->>Auth: 临时凭证
  Auth-->>Agent: 凭证与过期时间
  Agent-->>SDK: AccessKey、Secret、Token
```

运维上需要记住几个限制。每个集群最多5,000个关联，每个服务账户只能关联一个**与集群同账户**的角色。关联是最终一致的（延迟数秒），不要放在关键启动路径上；使用代理的Pod必须把`169.254.170.23`（IPv6为`fd00:ec2::23`）加入`no_proxy`。Agent使用宿主机网络，占用80和2703端口；Auto Mode集群不需要单独安装Agent。在Nitro Sandboxes内部凭证端点同样有效。

### 2.3 ABAC的6种会话标签与`PackedPolicyTooLarge`

Pod Identity与IRSA差别最大的地方是会话标签。代入角色时会自动附加六个标签 — `eks-cluster-arn`、`eks-cluster-name`、`kubernetes-namespace`、`kubernetes-service-account`、`kubernetes-pod-name`、`kubernetes-pod-uid`。策略中用`${aws:PrincipalTag/kubernetes-namespace}`这样的写法引用。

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

这些标签具有传递性：当Pod调用`AssumeRole`切换到其他账户的角色时也会带上。因此一个角色可以服务多个服务账户，再靠标签条件区分权限。反过来，Pod Identity不能追加任意自定义会话标签；关联资源最多50个标签，STS每个会话最多50个会话标签。若会话标签与角色标签键相同，会话标签优先。

陷阱在大小限制。AWS STS把内联会话策略、托管策略ARN和会话标签一起压缩成一种二进制格式，另有大小上限；在较大的策略上再加六个会话标签就会报`PackedPolicyTooLarge`。解决办法是在关联上关闭会话标签（`disableSessionTags`，CLI为`--disable-session-tags`）。2026年3月新增的按关联会话策略（`policy`）不能与会话标签同时使用，同样是STS大小限制：一旦指定`policy`就必须带`--disable-session-tags`，漏掉它API调用会直接以`PackedPolicyTooLarge`失败。会话策略与角色权限取交集，适合在共用角色的同时进一步收紧单个服务的权限。

### 2.4 跨账户 — Target IAM Role与角色链

需要访问其他账户的S3、RDS时，Pod Identity支持**Target IAM Role**。关联里放两个角色：`roleArn`必须是集群所在账户的角色（IAM `PassRole`要求传递方与角色在同一账户），`targetRoleArn`可以在同一账户或其他账户。EKS会一次完成角色链：先代入`roleArn`，再用它的凭证代入`targetRoleArn`。

目标账户的Target Role信任策略信任源账户根，但对`sts:AssumeRole`和`sts:TagSession`加条件。会话标签开启时，用`aws:RequestTag/eks-cluster-arn`、`aws:RequestTag/kubernetes-namespace`、`aws:RequestTag/kubernetes-service-account`和`aws:PrincipalARN`收窄；关闭会话标签时，EKS改为设置`sts:ExternalId`，格式为`区域/账户/集群/命名空间/服务账户`。源角色需要对目标角色ARN拥有`sts:AssumeRole`和`sts:TagSession`权限。如果关联还带了会话策略，该策略只作用于**目标角色**的权限，而不是源角色。

```bash
# 在源（集群）账户执行 — 一个角色链关联打通跨账户访问
aws eks create-pod-identity-association \
  --cluster-name prod-cluster \
  --namespace payments \
  --service-account payments-api \
  --role-arn arn:aws:iam::111122223333:role/eks-pod-identity-primary \
  --target-role-arn arn:aws:iam::222233334444:role/eks-pod-identity-data \
  --region ap-northeast-2

# 用会话策略收窄目标角色权限（必须关闭会话标签）
aws eks update-pod-identity-association \
  --cluster-name prod-cluster \
  --association-id a1b2c3d4-0000-0000-0000-000000000000 \
  --policy '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"s3:GetObject","Resource":"arn:aws:s3:::partner-data/*"}]}' \
  --disable-session-tags \
  --region ap-northeast-2
```

### 2.5 从IRSA迁移到Pod Identity的顺序

如果默认凭证链中更靠前的位置还有旧凭证（例如节点角色），创建Pod Identity关联后短期内仍会使用旧凭证。因此安全的迁移顺序是“先建关联，后撤旧凭证”。

1. 在角色信任策略中加入`pods.eks.amazonaws.com`主体以及`sts:AssumeRole`、`sts:TagSession`（先保留原有OIDC主体）。
2. 用相同的命名空间和服务账户名创建Pod Identity关联。
3. 重启Pod，确认出现`AWS_CONTAINER_CREDENTIALS_FULL_URI`环境变量，并在CloudTrail中看到`AssumeRoleForPodIdentity`。
4. 去掉服务账户上的`eks.amazonaws.com/role-arn`注解，并从信任策略中删除OIDC主体。
5. 所有集群都不再使用IRSA后，清理该集群的IAM OIDC提供者（回收每账户100个的配额）。

## 3. 集群访问控制 — Access Entries vs `aws-auth` ConfigMap

### 3.1 认证模式只能向前走

集群有三种认证模式：`CONFIG_MAP`只用`aws-auth` ConfigMap，`API_AND_CONFIG_MAP`两者都用，`API`只用Access Entries。基于`aws-auth` ConfigMap的访问管理已被弃用，EKS最佳实践文档也建议改用CAM（Cluster Access Management）API。

- 一旦启用Access Entries就**无法关闭。**切到`API`后不能退回`API_AND_CONFIG_MAP`或`CONFIG_MAP`。
- 反过来，ConfigMap方式只能在创建集群时启用，创建时没开就无法再开。
- Auto Mode集群必须使用Access Entries且无法关闭，ConfigMap可以选择开启。
- Auto Mode使用的access entry由EKS自动配置，用户无法修改。

### 3.2 同一主体同时存在时，Access Entry优先

在`API_AND_CONFIG_MAP`模式下，如果同一IAM主体（角色）的映射同时存在于`aws-auth` ConfigMap和Access Entry，**认证会使用Access Entry的映射。**两个存储彼此独立，用CLI创建Access Entry不会更新ConfigMap。因此迁移期间要确认同一IAM角色没有挂着两套不同组，并且在删除EKS为托管节点组或Fargate配置文件自动写入ConfigMap的条目之前，确认已有对等的Access Entry。没确认就删会让集群出故障。

### 3.3 Access Entry的结构与保留前缀

Access Entry与IAM主体一一对应。一个IAM主体不能出现在两个Access Entry里，创建后主体（ARN）和类型都不能改。类型不是权限，而是表示这个主体用来做什么。

| 类型 | 用途 | 自动生成用户名 |
|---|---|---|
| `STANDARD` | 普通用户与角色（默认），允许其他账户ARN | 角色则为`arn:aws:sts::…:assumed-role/角色/会话名` |
| `EC2_LINUX` | Linux、Bottlerocket自管节点角色 | `system:node:` + 私有DNS名 |
| `EC2_WINDOWS` | Windows自管节点角色 | `system:node:` + 私有DNS名 |
| `EC2` | Auto Mode自定义NodeClass；以实例ID作为节点名的自管节点 | `system:node:` + 会话名 |
| `FARGATE_LINUX` | Fargate配置文件 | `system:node:` + 会话名 |
| `HYBRID_LINUX` | 混合节点 | `system:node:` + 会话名 |

托管节点组和Fargate配置文件不需要手动创建Access Entry，EKS会自动创建或更新。Access Entry的用户名和Kubernetes组名不能以`system:`、`eks:`、`aws:`、`amazon:`、`iam:`开头。这正是旧的`system:masters`组不能原样搬过来的原因：管理员使用`STANDARD`类型且不带组，再关联`AmazonEKSClusterAdminPolicy`；节点角色使用`EC2_LINUX`、`EC2_WINDOWS`类型（Auto Mode自定义节点用`EC2`）。在自定义用户名里放`SessionName`占位符时，前面必须有冒号。Access Entry不能以服务关联角色（ARN含`aws-service-role`）为主体；删除IAM主体后用同一ARN重建，`roleID`会变化，旧条目会失效，因此应与主体一起删除。

### 3.4 Access Policy — 六个名字与三个陷阱

Access Policy不是IAM策略，而是Kubernetes权限的打包。无法通过API查看内容，也不能修改或新建。主要的有这些。

| 策略 | 权限范围 | 典型范围 |
|---|---|---|
| `AmazonEKSClusterAdminPolicy` | 集群管理员（`*`资源与`*`动作） | 集群 |
| `AmazonEKSAdminPolicy` | 指定命名空间管理员 | 命名空间 |
| `AmazonEKSEditPolicy` | 编辑资源（读写） | 命名空间 |
| `AmazonEKSViewPolicy` | 查看大部分资源 | 命名空间 |
| `AmazonEKSAdminViewPolicy` | 查看所有资源 — **含Secret** | 命名空间或集群 |
| `AmazonEKSAutoNodePolicy` | Auto Mode节点组件（kube-proxy、ipamd、CoreDNS、EBS CSI等） | 集群 |

三个陷阱。第一，`kubectl auth can-i --list`不会显示通过Access Policy获得的权限，要用`aws eks list-associated-access-policies`确认。第二，Kubernetes的RBAC提权防护只统计通过RBAC获得的权限，因此仅持有Access Policy的主体无法创建授予这些权限的`Role`、`ClusterRole`或绑定（`AmazonEKSClusterAdminPolicy`包含`escalate`、`bind`，是例外）。要让人管理RBAC对象，应在Access Entry上指定组名并通过RBAC授权。第三，用`kubectl --as`模拟其他用户时只评估RBAC，Access Policy权限会消失。

策略范围要么是整个集群，要么是命名空间列表，命名空间名称支持`dev-*`这样的通配符。用IAM条件键`eks:namespaces`收窄范围时应使用允许列表而非拒绝列表，因为IAM按字面比较值，`kube-system`的拒绝挡不住`kube-*`或集群范围。

### 3.5 从`aws-auth` ConfigMap迁移的步骤

```mermaid
flowchart TB
  S["正在使用aws-auth ConfigMap"] --> E["查看身份映射"]
  E --> F["用eksctl执行迁移"]
  F --> T{"目标认证模式"}
  T -->|"API_AND_CONFIG_MAP"| P["保留ConfigMap、两者并行"]
  T -->|"API"| D["删除ConfigMap"]
  P --> N["节点角色: EC2_LINUX"]
  D --> N
  N --> A["管理员: STANDARD"]
  A --> V["用kubectl验证"]
```

```bash
# 1) 查看当前映射 — system:node、管理员、用户映射都会列出
eksctl get iamidentitymapping --cluster prod-cluster

# 2) 一步迁移（eksctl 0.215.0+）
#    目标为 API 时删除ConfigMap，目标为 API_AND_CONFIG_MAP 时保留
eksctl utils migrate-to-access-entry \
  --cluster prod-cluster \
  --target-authentication-mode API_AND_CONFIG_MAP

# 3) 管理员角色：STANDARD + 集群管理员策略
aws eks create-access-entry --cluster-name prod-cluster \
  --principal-arn arn:aws:iam::111122223333:role/EKS-prod-cluster-Admins \
  --type STANDARD

aws eks associate-access-policy --cluster-name prod-cluster \
  --principal-arn arn:aws:iam::111122223333:role/EKS-prod-cluster-Admins \
  --policy-arn arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy \
  --access-scope type=cluster

# 4) Auto Mode自定义节点角色：EC2类型 + AmazonEKSAutoNodePolicy
aws eks create-access-entry --cluster-name prod-cluster \
  --principal-arn arn:aws:iam::111122223333:role/eks-node-custom --type EC2
aws eks associate-access-policy --cluster-name prod-cluster \
  --principal-arn arn:aws:iam::111122223333:role/eks-node-custom \
  --policy-arn arn:aws:eks::aws:cluster-access-policy/AmazonEKSAutoNodePolicy \
  --access-scope type=cluster
```

`eksctl utils migrate-to-access-entry --target-authentication-mode API`在ConfigMap存在以下任一情况时不会把模式切换到`API`：账户级身份映射（一次性映射全部节点角色）、映射到以`system:`开头分组（`system:masters`、`system:bootstrappers`、`system:nodes`除外）的主体、服务关联角色映射。遇到这些应先清理，或者保持在`API_AND_CONFIG_MAP`下逐个迁移。

### 3.6 与IAM Identity Center集成

如今人员访问的标准做法是统一使用IAM Identity Center（原AWS SSO）的权限集角色。Identity Center把用户和组映射到权限集，用户通过AWS CLI配置文件Assume该角色登录。在EKS里，把这个角色的ARN填入Access Entry即可。关键在于**去掉角色ARN中的路径**：如果是`arn:aws:iam::111122223333:role/aws-reserved/sso.amazonaws.com/ap-northeast-2/AWSReservedSSO_PlatformAdmin_0a1b...`，就写`arn:aws:iam::111122223333:role/AWSReservedSSO_PlatformAdmin_0a1b...`。Access Entry本身接受带路径的ARN，但Identity Center用户工具带来的ARN不带路径，两者对不上映射就不生效。

```bash
# 用Identity Center配置文件生成kubeconfig，然后确认认证模式
aws eks update-kubeconfig --name prod-cluster --profile platform-admin
aws eks describe-cluster --name prod-cluster \
  --query 'cluster.accessConfig.authenticationMode' --output text
```

## 4. EKS Capabilities — 托管Argo CD、ACK、kro

### 4.1 在集群之外运行的平台能力

EKS Capabilities于2025年11月30日正式可用（GA），它把Argo CD（持续部署）、ACK（AWS资源管理）和kro（Kube Resource Orchestrator）运行在集群节点之外的AWS自有基础设施中。常被描述为“把控制器搬出集群”：AWS负责扩缩容、打补丁和升级，并自动在集群中安装所需的CRD。它不占用工作节点的CPU、内存和IP，因此不进入容量规划。

- 每个集群**每种类型只能有一个**（一个Argo CD、一个ACK、一个kro）。三者相互独立，按需启用。
- EKS可用的所有商业区域均支持（含首尔），GovCloud和中国区域除外。
- 每个capability拥有IAM Capability Role（信任主体`capabilities.eks.amazonaws.com`，动作`sts:AssumeRole`与`sts:TagSession`），集群内权限由Kubernetes RBAC与EKS access policy承担——IAM与RBAC各管一半。
- 创建时必须带`--delete-propagation-policy RETAIN`：删除capability后，集群中的Application和已部署工作负载会保留。

### 4.2 三项能力对比

| 项目 | Argo CD | ACK | kro |
|---|---|---|---|
| 作用 | 以Git仓库为源头同步Application并纠正漂移，支持多集群 | 把50多个AWS服务（200多个CRD）作为Kubernetes CR管理 | 用`ResourceGraphDefinition`把多个资源组合成自定义API |
| 认证与权限 | 必须用IAM Identity Center；全局角色ADMIN、EDITOR、VIEWER加项目角色 | Capability IAM Role加Kubernetes RBAC | Capability IAM Role只用于信任；资源权限由access entry策略决定 |
| 主要上限 | 每个capability 3,000个Application、100个远程集群、每个Application 150个资源、1,000个Identity Center身份 | 按管理的资源数量计费，按服务提供CRD | 每个RGD 64个资源 |
| 特点 | 本地集群也需注册；提供UI、CLI与API | 跨账户、跨区域；支持只读资源与read-only adoption | CEL表达式、条件资源、自动推断DAG依赖 |

Argo CD只能通过Identity Center登录，不支持本地用户。全局角色（ADMIN、EDITOR、VIEWER）管理的是Argo CD本身，EDITOR和VIEWER如果不另外映射项目角色，连Application都看不到。要从一个Argo CD实例部署到多个集群，需要为每个目标集群注册集群Secret，并在该集群为Argo CD角色创建access entry授权。远程集群的access entry需要手动创建，不会自动生成。

截至2026年11月，kro以`kro.run/v1alpha1`的`ResourceGraphDefinition`（RGD）作为唯一主要资源。创建RGD时，kro会在创建阶段校验CEL语法、对模式做类型检查、验证字段存在并检测循环依赖；它根据字段引用自动推断依赖DAG，按拓扑顺序创建、逆序删除。`includeWhen`可启用条件资源，但只能引用`schema.spec`字段。kro不建议用于需要非声明式运行时逻辑的场景，也不适合单个、无依赖的独立资源。RGD没有内置版本管理，破坏性变更要换名字新建RGD并迁移实例；每个RGD最多64个资源。创建capability后EKS会自动添加带`AmazonEKSKROPolicy`的access entry，但让RGD实际创建Deployment、Service或ACK资源的权限需按最小权限另行授予（用`AmazonEKSClusterAdminPolicy`图方便只适合开发验证，不能用于生产）。

### 4.3 Capabilities费用 — 基础小时费加上资源小时费

Capabilities计费由两部分组成：每个运行中的capability的基础小时费，以及与其管理资源数量成比例的使用费。两者都按小时计费，无最低承诺或预付费。定价页面示例（`us-east-1`，每月730小时）的单价如下。

| Capability | 基础每小时 | 使用每小时 | 月示例（730h） |
|---|---|---|---|
| Argo CD | $0.03 | 每个Application $0.0015 | 100个：$21.90 + $109.50 = $131.40 |
| ACK | $0.005 | 每个AWS资源 $0.00005 | 1,000个：$3.65 + $36.50 = $40.15 |
| kro | $0.005 | 每个RGD实例 $0.00005 | 1,000个：$3.65 + $36.50 = $40.15 |

三项全开且按上述规模使用时每月为`$211.70`。Argo CD的Application按**每个目标集群部署**各计一次：一个Application部署到5个集群就计5个，ApplicationSet生成的Application也分别计数。资源数量就是成本，所以既要与自建控制器的节点和人力成本比较，也要记住“被管理的对象越多，托管方案越贵”。在Cost Explorer和CUR中可以用标签把Capabilities费用与集群费用分开追踪。

### 4.4 示例 — Argo CD capability与kro RGD

```bash
# 1) capability角色信任策略 → 创建角色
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

# 2) 创建Argo CD capability — 必须提供Identity Center实例与RBAC映射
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

# 3) 确认状态为ACTIVE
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

## 5. Kubernetes版本生命周期与Extended Support费用陷阱

### 5.1 标准14个月，延长12个月 — 以及$0.60/h

EKS为每个次版本提供发布后**14个月标准支持**，随后是**12个月延长支持**。标准支持每集群每小时`$0.10`，延长支持每小时`$0.60`（标准`$0.10` + 延长`$0.50`）。像定价示例那样在一个版本上停留26个月，前14个月付$0.10，后12个月付$0.60，平均每小时`$0.33`。如果在延长支持结束前没有升级，集群会**自动升级到当前受支持的最旧延长版本**。

延长支持并不便宜。单个集群按每月730小时计算就要`$438`（0.60 × 730），是标准`$73`的6倍。集群多了差额直接翻倍。

### 5.2 截至2027年1月1日的官方发布日历

把官方表格（UTC+0）与2027年1月1日时点的状态整理如下。

| 版本 | EKS发布 | 标准支持结束 | 延长支持结束 | 2027-01-01状态 |
|---|---|---|---|---|
| `1.37` | 2026-10-01 | 2027-12-01 | 2028-12-01 | 标准 |
| `1.36` | 2026-06-02 | 2027-08-02 | 2028-08-02 | 标准 |
| `1.35` | 2026-01-27 | 2027-03-27 | 2028-03-27 | 标准（剩3个月） |
| `1.34` | 2025-10-02 | 2026-12-02 | 2027-12-02 | **延长 — 计费中** |
| `1.33` | 2025-05-29 | 2026-07-29 | 2027-07-29 | 延长 |
| `1.32` | 2025-01-23 | 2026-03-23 | 2027-03-23 | 延长 — **3月23日到期** |

截至2027年1月1日，`1.34`集群如果还没升级，已经自12月2日起进入延长支持计费。`1.32`的延长支持在2027年3月23日结束，不升级就会被自动升级到最旧的受支持延长版本。`1.35`也将在3月27日结束标准支持。

### 5.3 最常见的陷阱 — 创建方式不同导致默认`supportType`不同

新集群的升级策略默认值取决于创建方式。控制台创建默认`STANDARD`（关闭延长支持）；而**通过API、CLI或CloudFormation创建且未指定策略时默认为`EXTENDED`**。也就是说，用IaC创建的集群会在标准支持结束那一刻起，在无人察觉的情况下按每小时$0.60计费。

```bash
# 查看当前升级策略
aws eks describe-cluster --name prod-cluster \
  --query 'cluster.upgradePolicy.supportType' --output text

# 降为标准支持（只能在进入延长支持之前）
aws eks update-cluster-config --name prod-cluster \
  --upgrade-policy supportType=STANDARD

# 按版本查看标准与延长支持结束日期
aws eks describe-cluster-versions --query \
  'clusterVersions[].[clusterVersion,status,endOfStandardSupportDate,endOfExtendedSupportDate]' \
  --output table
```

有一个重要限制：**一旦进入延长支持就无法关闭延长支持。**关闭只对仍在标准支持期的集群有效。另外，原地升级后7天内可以回滚到上一个次版本；如果回滚目标是延长支持版本，必须先把升级策略改为`EXTENDED`，从那一刻起计费恢复。因延长支持结束而被自动升级的集群无法回滚。

### 5.4 升级顺序与Auto Mode回滚

版本升级先升控制平面，再让节点和附加组件跟上，因为控制平面API允许领先节点，不允许落后。Auto Mode中节点的补丁与替换由AWS负责，因此提高控制平面版本后节点会自动跟随。回滚Auto Mode集群时，AWS会**先回滚工作节点，再回退控制平面**，并遵守你设置的PDB和NodePool disruption budget。如果PDB强制零中断，节点替换可能停滞，所以升级前要确认哪些PDB在阻挡。调度与PDB设计在[Kubernetes调度与PDB](/zh/posts/kubernetes-scheduling-affinity-pdb-descheduler-design/)中继续。

```mermaid
flowchart TB
  V["当前Kubernetes版本"] --> S{"处于标准支持期吗"}
  S -->|"是"| A["14个月内升级"]
  S -->|"否"| E["延长支持 $0.60/h"]
  E --> C{"集群创建方式"}
  C -->|"控制台"| C1["控制台默认STANDARD"]
  C -->|"API、CLI、CFN"| C2["API、CLI默认EXTENDED"]
  E --> N{"26个月内吗"}
  N -->|"是"| R["7天回滚、计费恢复"]
  N -->|"否"| U["自动升级"]
```

## 6. 网络、安全、故障排查与检查清单

### 6.1 Auto Mode的Pod IP耗尽 — 前缀还是单IP

Auto Mode的VPC CNI默认使用**前缀委派（`/28`）**。每个节点预先保留一个`/28`（16个IP），Pod超过16个时再追加一个`/28`。对于Pod稀疏的工作负载（GPU、ML、强反亲和），每节点至少预留16个IP，按每AZ数百节点规模计算，`/20`子网很快会被占满。此时用`advancedNetworking.ipv4PrefixSize: "32"`开启**Secondary IP模式**，每个Pod只用1个IP（上限是该实例类型的ENI IP上限）。内置的`general-purpose`和`system`池使用自动创建的`default` NodeClass，要修改这项设置需要自定义NodeClass与NodePool。

要把Pod的子网和安全组与节点分开，需要**同时**指定`podSubnetSelectorTerms`和`podSecurityGroupSelectorTerms`。节点的主ENI只放节点IP，Pod从Pod子网的辅助ENI获得`/28`（没有连续块时回退到`/32`）。Pod子网的安全组只作用于VPC内部流量；流量离开VPC时按默认`snatPolicy: Random` SNAT为节点ENI IP，因此适用节点的安全组。IPv6集群每节点获得一个`/80`前缀，所有实例类型的Pod上限都设为110（自2026年12月7日起；若NodeClass的`maxPods`更小则取该值）。用`associatePublicIPAddress`阻止节点分配公网IP，用`kmsKeyID`指定根卷与数据卷的加密密钥。VPC规划（NAT、端点、CIDR）请与[AWS VPC网络设计](/zh/posts/aws-vpc-nat-gateway-privatelink-networking-design/)一起看。

### 6.2 Auto Mode安全组的三种形态与DRA

同名的“SecurityGroupPolicy”有三种，很容易混淆。

| 方式 | API组 | 行为 |
|---|---|---|
| NodeClass的`podSecurityGroupSelectorTerms` | `eks.amazonaws.com/v1` | 同一NodeClass上的所有Pod使用同一组安全组 |
| `SecurityGroupPolicy`（Auto Mode，1.36+） | `eks.amazonaws.com/v1` | 按Pod标签或服务账户分配不同安全组 |
| `SecurityGroupPolicy`（VPC CNI，非Auto Mode） | `vpcresources.k8s.aws/v1beta1` | 非Auto Mode集群的按Pod安全组；规范不兼容 |

Auto Mode的`SecurityGroupPolicy`会为每个策略在每个节点上创建一条干线ENI下的分支ENI，Pod流量经它转发。同一节点上同一策略的Pod之间的流量也会被安全组检查，因此没有自引用入站规则时，同策略Pod之间也无法互通。到IMDS、Pod Identity Agent、kubelet探针和CoreDNS的节点本地流量是例外，不检查。Pod同时匹配两个策略会在Admission阶段被拒绝，为调度器性能考虑每节点建议不超过5个策略。无额外费用，需要K8s 1.36+。

自2026年11月9日起，Auto Mode支持GPU和EFA的DRA（Dynamic Resource Allocation）。NVIDIA DRA驱动和EFA DRA驱动（DRANET）内置于节点运行时，无需安装和升级；可以按型号、架构、同一PCIe根等属性选择设备，扩缩容会据此挑选实例。使用DRA的Pod与使用设备插件的Pod不会在同一节点上混用同类型设备。但**Auto Mode不支持通过DRA共享GPU（time-slicing、MIG）。**

### 6.3 诊断命令

```bash
# 一次查看集群、认证模式与升级策略
aws eks describe-cluster --name prod-cluster --query \
  'cluster.{version:version,auth:accessConfig.authenticationMode,support:upgradePolicy.supportType}' \
  --output json

# 人员主体的Access Entries与关联策略
aws eks list-access-entries --cluster-name prod-cluster --output table
aws eks list-associated-access-policies --cluster-name prod-cluster \
  --principal-arn arn:aws:iam::111122223333:role/EKS-prod-cluster-Admins --output table

# Pod Identity关联与会话标签设置
aws eks list-pod-identity-associations --cluster-name prod-cluster --output table
aws eks describe-pod-identity-association --cluster-name prod-cluster \
  --association-id a1b2c3d4-0000-0000-0000-000000000000

# Access Policy列表与Capability状态
aws eks list-access-policies --output table
aws eks describe-capability --cluster-name prod-cluster --capability-name prod-argocd \
  --query 'capability.status' --output text

# 检查Pod内能否看到Pod Identity端点（用于代理no_proxy）
kubectl exec deploy/payments-api -- env | grep -E 'AWS_CONTAINER|NO_PROXY'
```

### 6.4 按症状排查

| 症状 | 常见原因 | 处理 |
|---|---|---|
| Pod Identity调用报`PackedPolicyTooLarge` | 6个会话标签加上大策略或会话策略 | 在关联上关闭会话标签（`--disable-session-tags`）；使用会话策略时尤其必须 |
| 添加会话策略后API拒绝 | 会话标签仍处于开启状态 | 会话标签与会话策略不能共用；关闭标签后重新update |
| 从`aws-auth`迁来的主体报`AccessDenied` | Access Entry覆盖了同一主体的ConfigMap映射，或节点角色被建成`STANDARD` | 确认Access Entry优先；节点角色改用`EC2_LINUX`、`EC2_WINDOWS`（Auto Mode为`EC2`）重建 |
| 切到`API`后无法回到ConfigMap | 启用Access Entries不可逆 | 不要回退，改用Access Entry与Access Policy管理；切换前先在`API_AND_CONFIG_MAP`验证 |
| 账单出现每小时`$0.60` | API、CLI或CloudFormation创建的集群默认`EXTENDED`，或回滚到延长版本 | 用`describe-cluster`查`supportType`；仍在标准期则设为`supportType=STANDARD`后升级 |
| 关闭延长支持被拒绝 | 已进入延长支持 | 不能关闭，只能升级到更新版本 |
| Auto Mode节点加不进集群 | 自定义`NodeClass`的节点角色没有access entry | 创建`EC2`类型access entry并关联`AmazonEKSAutoNodePolicy` |
| Pod一直`Pending`且不扩容节点 | NodePool的`limits`到顶，或PDB、`do-not-disrupt`阻挡整合 | 查看`kubectl describe pod`事件，提高NodePool的`limits`，去掉不必要的`do-not-disrupt` |
| Pod一直`Pending`且IP不足 | `/28`前缀每节点保留16个IP导致子网耗尽 | 用`ipv4PrefixSize: "32"`的自定义NodeClass，或用`podSubnetSelectorTerms`增加Pod子网 |
| `SecurityGroupPolicy`的Pod被拒 | 同时匹配两个策略，或同策略Pod无法互通 | 去掉重复标签或服务账户；添加自引用入站规则 |
| 重启后Pod回到旧的requests | Resource Optimization `Apply`留下的值在删除策略后仍保留 | 把策略降到`Recommend`或退出选择，然后`kubectl rollout restart` |
| Argo CD capability看不到Application | 只映射了全局角色（EDITOR、VIEWER需要项目角色），或缺少远程集群access entry | 映射项目角色；注册远程集群并创建access entry |
| 重建Access Entry后认证仍失败 | 删除并重建IAM主体导致`roleID`变化 | 连Access Entry一起删除后重建 |

### 6.5 生产检查清单12项

1. 是否先按工作负载约束（Windows、自定义AMI、特权宿主机工具、GPU）确定计算方案，并记录了Auto Mode、MNG/Karpenter、Fargate混用的位置？
2. 如果使用Auto Mode，每个自定义NodePool是否设置了`limits`成本上限和明确的`consolidationPolicy`（`Balanced`或`WhenEmptyOrUnderutilized`）？
3. 是否针对21天节点寿命和禁止SSH/SSM调整了故障处理流程（ephemeral debug容器、Support工单）？
4. 是否以Pod Identity为默认，并理解6种会话标签、`PackedPolicyTooLarge`和会话策略的限制？
5. 跨账户是否用`targetRoleArn`角色链设计，并在Target Role信任策略上加了`aws:RequestTag`或`ExternalId`条件？
6. 成本估算是否包含每小时`$0.10`的集群费、管理费、控制平面跨AZ流量、负载均衡器和NAT？
7. 启用Access Entries前是否先在`API_AND_CONFIG_MAP`下验证，并告知团队该变更不可逆？
8. 在`aws-auth`迁移中，节点角色是否改为`EC2_LINUX`、`EC2_WINDOWS`或`EC2`，管理员是否改为`STANDARD`加`AmazonEKSClusterAdminPolicy`？
9. 是否知道仅持有Access Policy的主体无法创建RBAC对象，并只在需要的地方授予组RBAC？
10. 人员访问是否统一为IAM Identity Center权限集加Access Entry（使用不带路径的角色ARN）？
11. 是否知道非控制台创建的集群的`supportType`可能是`EXTENDED`，并把`describe-cluster-versions`给出的下一个升级时间写进日历？
12. 如果启用了Capabilities，是否把Application、ACK资源和RGD数量作为成本指标监控，并把认证收紧到最小权限（RBAC、会话策略）？

### 6.6 结语

EKS设计难的不是功能列表，而是默认值 — Auto Mode的21天节点寿命与集群外控制器，Pod Identity的会话标签与`PackedPolicyTooLarge`，Access Entry覆盖ConfigMap的优先级和不可回退的认证模式，Capabilities按资源数量叠加的小时费，以及随创建方式不同而变化的`EXTENDED`默认值与每小时`$0.60`。理解了这五点，2026年新增的Resource Optimization、Security Groups for Pods、DRA、`Balanced`整合等能力各自嵌在哪里就会自然清晰。

把权限收紧到最小的IAM策略评估与STS见[AWS IAM最小权限设计](/zh/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)，集群DNS与CoreDNS见[Kubernetes DNS与CoreDNS](/zh/posts/kubernetes-dns-coredns-nodelocal-design/)，Pod网络策略见[Kubernetes NetworkPolicy](/zh/posts/kubernetes-networkpolicy-cilium-ebpf-design/)，Secret轮换见[Kubernetes Secret与外部Secret](/zh/posts/kubernetes-secrets-eso-vault-rotation-design/)。ECS侧的对应设计可与[AWS ECS Fargate实战设计](/zh/posts/aws-ecs-fargate-architecture-deployment-scaling-design/)对照阅读。
