---
layout: post
title: "AWS VPC网络与成本优化实战设计：Regional NAT Gateway、PrivateLink、Transit Gateway与EKS IP管理"
summary: "从一次10 TB S3读取被收取约550美元的实测案例出发，梳理Regional NAT Gateway、网关与接口终端节点、Transit Gateway与VPC Lattice选型，以及EKS IP枯竭的应对设计。"
image: /img/og/aws-vpc-nat-gateway-privatelink-networking-design-zh.png
image_alt: "AWS VPC网络与成本优化实战设计：Regional NAT Gateway、PrivateLink、Transit Gateway与EKS IP管理"
category: 开发
lang: zh
ref: aws-vpc-nat-gateway-privatelink-networking-design
permalink: /zh/posts/aws-vpc-nat-gateway-privatelink-networking-design/
---

<dl class="facts">
  <div><dt>实测账单</dt><dd>$550</dd></div>
  <div><dt>Gateway EP</dt><dd>$0</dd></div>
  <div><dt>RNAT 扩展</dt><dd class="long">60<small>分钟</small></dd></div>
  <div><dt>每 AZ IP</dt><dd class="long">32<small>个</small></dd></div>
</dl>

VPC网络成本看起来从来不像故障。请求全部成功，延迟正常，也没有告警。可是几天后，Cost Explorer里出现了一个平时没见过的使用类型。2026-12-22发布于AWS Public Sector Blog的一个案例很好地展示了这种典型情况。一个从本地迁移到AWS的大规模工作负载，**仅仅一次从S3读取10 TB的作业就支付了约550美元的网络费用**。应用代码没改，作业定义没改，只修复了**一条路由表关联和NAT Gateway所在的可用区**。

本文以这张账单为起点，按实际工作中的顺序梳理AWS VPC的成本路径与连接设计。内容依据2026年12月的官方文档、定价页面以及最新的Regional NAT Gateway文档。除特别说明外，价格均为美国东部（弗吉尼亚北部，us-east-1）区域，其他区域请查看对应区域的定价页面。

1. 一次10 TB S3读取花了550美元——到底为什么被收费，为什么没人发现
2. Regional NAT Gateway与Zonal NAT Gateway——自动扩展的条件与边界
3. Gateway终端节点与Interface终端节点——PrivateLink定价、配额与Private DNS分流模式
4. VPC互联选型——Peering、Transit Gateway、VPC Lattice、Cloud WAN
5. EKS子网设计与IP枯竭防护——Custom Networking、Prefix Delegation、IPv6
6. 成本与路由检查命令、按症状排查表、12项检查清单

## 1. 一次10 TB S3读取花了550美元——到底为什么被收费，为什么没人发现

### 1.1 把账单拆开就是两行

该案例的账单非常清楚。一个引入Amazon S3 Files（以NFS方式挂载S3数据的共享文件系统）的团队在单次作业中从S3读取了10 TB，这部分流量产生了两种费用。

| 使用类型 | 金额 | 数据量 | 原因 |
|---|---|---|---|
| `NatGateway-Bytes` | $450 | 10 TB | S3流量走了NAT Gateway而不是Gateway终端节点（$0.045/GB） |
| `DataTransfer-Regional-Bytes` | $100 | 10 TB | 流量经过了与计算资源不同AZ的NAT Gateway（$0.01/GB） |
| 合计 | 约$550 | 10 TB | 两个配置错误叠加在同一批10 TB流量上 |

算术很简单。10 TB等于10,240 GB，仅NAT处理费就是 `10,240 × $0.045 ≈ $460`，跨AZ传输费是 `10,240 × $0.01 ≈ $102`。修复两处配置后，同样的10 TB作业网络费用几乎降为零，只剩下标准的S3 GET请求费用。

关键在于**第二行叠加在第一行之上**。如果S3流量漏到了NAT Gateway（第一个错误），而这部分流量又跨到了另一个AZ的NAT（第二个错误），那么每GB会在$0.045之上再加$0.01。一处关联缺失被收了两次钱。

### 1.2 新子网不会继承Gateway终端节点的关联

原因更具体。团队原有私有子网的IP耗尽后，为VPC添加了一个**辅助CIDR（RFC 6598，`100.64.0.0/10`）**，创建了新子网并把工作负载迁了过去。一切正常运行，S3也照常可读。问题在于新子网的路由表中**没有指向S3 Gateway终端节点的前缀列表路由（`pl-xxxxxxxx`）**。

Gateway终端节点不是对整个VPC自动生效的功能。它只对**与终端节点建立了关联的路由表**所服务的子网起作用。新子网会得到新的路由表，或者被关联到某个已有路由表；如果那张表里没有前缀列表路由，发往S3的流量就会静默地走默认路由（`0.0.0.0/0`）流向NAT Gateway。

因为它不是“中断”而是**带着价签的路径降级**，所以发现得很晚。与安全组配错不同，连接并没有被阻断，它成功了，只是走了一条贵路。必须在创建子网和路由表的基础设施代码中强制加上终端节点关联来防范（与[Terraform与OpenTofu的IaC实战设计](/zh/posts/terraform-opentofu-iac-production-design/)中模块边界的思路相同）。

截至2026年，免费的Gateway终端节点共有三种。三者的工作方式相同，但每个服务都要单独创建，并分别关联到路由表。

| 服务 | 终端节点服务名 | 用途 |
|---|---|---|
| Amazon S3 | `com.amazonaws.<region>.s3` | 将S3 API（GET、PUT、LIST）流量走私网路径 |
| Amazon DynamoDB | `com.amazonaws.<region>.dynamodb` | 转发DynamoDB API流量 |
| Amazon S3 Express One Zone | `com.amazonaws.<region>.s3express` | 转发到S3 Express One Zone目录桶的流量 |

```mermaid
flowchart TB
  A["私有子网中的计算资源"] --> B{"目标是S3或<br/>DynamoDB系列？"}
  B -->|"否"| C["经NAT Gateway<br/>处理费 $0.045/GB"]
  B -->|"是"| D{"子网路由表关联了<br/>Gateway终端节点？"}
  D -->|"没有"| C
  D -->|"有"| E["经Gateway终端节点<br/>附加费用 $0"]
  C --> F{"NAT Gateway在<br/>同一个AZ？"}
  F -->|"其他AZ"| G["DataTransfer-Regional<br/>+$0.01/GB"]
  F -->|"同一AZ"| H["互联网出站<br/>$0.09/GB"]
  G --> H
  E --> I["仅S3 GET请求费用"]
```

### 1.3 用AZ ID而不是AZ名称确认是否同处一地

第二个错误是NAT Gateway所在的AZ错位。AWS对**跨AZ边界的数据传输按每个方向$0.01/GB**收费。同一AZ内的两个子网即使CIDR或路由表不同，也不会产生跨AZ费用。产生费用的是跨越AZ边界，而不是跨越子网。有一个例外：**到Interface终端节点的跨AZ传输，AWS不收费。** 不过为了避免依赖单个AZ，通常还是会在工作负载运行的每个AZ都部署终端节点。

这里有一个常见陷阱。像`us-east-1a`这样的**AZ名称在不同账号中可能映射到不同的物理位置。** 同一个物理AZ在一个账号里叫`us-east-1a`，在另一个账号里可能显示为`us-east-1c`。要在IaC中强制“同一AZ”，必须比较**AZ ID（如`use1-az1`）**，而不是AZ名称。

| 资源 | 每个AZ要部署的 | 该AZ缺失时 |
|---|---|---|
| NAT Gateway | 每个AZ一个，各子网路由到本AZ的NAT | 互联网流量跨AZ（$0.01/GB）再加上NAT处理费（$0.045/GB） |
| 文件系统挂载目标（S3 Files、EFS、FSx） | 计算资源挂载所在AZ各一个 | NFS流量跨AZ（每个方向$0.01/GB） |

### 1.4 查看流量实际走哪条路径的命令

```bash
# 子网路由表中是否有S3前缀列表路由
aws ec2 describe-route-tables \
  --filters Name=association.subnet-id,Values=subnet-0abc1234 \
  --query 'RouteTables[].Routes[].{prefix:DestinationPrefixListId, gw:GatewayId, nat:NatGatewayId}'

# VPC中Gateway终端节点关联的路由表列表
aws ec2 describe-vpc-endpoints \
  --filters Name=vpc-id,Values=vpc-0abc1234 Name=vpc-endpoint-type,Values=Gateway \
  --query 'VpcEndpoints[].{svc:ServiceName, rts:RouteTableIds}'

# 成本检查——在Cost Explorer中按使用类型拆分
#   NatGateway-Bytes / DataTransfer-Regional-Bytes / DataTransfer-Out-Bytes
```

在Cost Explorer中按使用类型拆分是最快的检查方式。如果`NatGateway-Bytes`与S3使用量以相同斜率增长，说明S3流量正在走NAT。

## 2. Regional NAT Gateway与Zonal NAT Gateway

### 2.1 自动扩展带来了什么变化

2025-11-19发布的**Regional NAT Gateway**消除了“每个AZ建一个NAT、编辑路由、管理公有子网”这类重复劳动。只需创建一个VPC级资源，它就会检测有工作负载ENI的AZ并自动扩展到那里，也会从没有活跃工作负载的AZ收缩。像1.1节那样“流量掉到别的AZ的NAT”的错误，在结构上就不容易再发生。

| 项目 | Zonal NAT Gateway | Regional NAT Gateway |
|---|---|---|
| 位置与前提 | 单一AZ，托管在公有子网 | VPC级，无需公有子网 |
| AZ扩展 | 每个AZ单独创建并编辑子网与公有路由 | 检测到ENI后自动扩展与收缩（自动模式） |
| 路由表 | 用户自行管理 | 自动创建专用路由表（包含IGW路由） |
| 每AZ的IP | 8 | 32 |
| 覆盖新AZ的时间 | 创建时立即生效 | 平均15~20分钟，最长60分钟 |
| Private NAT | 支持 | 不支持（需用Zonal） |
| 价格 | 按小时 + $0.045/GB | 按活跃AZ数小时计费 + $0.045/GB |

AZ扩展并不是免费的。**每个活跃AZ都按小时计费，数据处理$0.045/GB和互联网出站$0.09/GB保持不变。** 也就是说，Regional NAT Gateway不是降低稳态单价的手段，而是减少遗漏AZ、遗漏路由这类操作失误的手段。在三个AZ上运行一小时，就是 `$0.045 × 3 = $0.135` 每小时。不足一小时按整小时计费；工作负载离开后网关停止支持该AZ，该AZ的计费也会自动停止。

### 2.2 自动模式与手动模式，以及60分钟的空窗

Regional NAT Gateway有两种运行模式。

- **Automatic模式（推荐）**——IP地址和AZ扩展都由AWS管理。检测到ENI后自动扩展到该AZ，并自动分配和关联EIP。如果要使用自有地址，可通过Amazon VPC IPAM策略定义公有IPv4分配策略。
- **Manual模式**——每个AZ的EIP分配与关联、AZ的扩展与收缩都由用户管理。EIP关联只能在手动模式下进行。在这种模式下，如果某个AZ有工作负载但未启用NAT，互联网流量会被**随机路由到已启用的某个AZ**，从而产生跨AZ费用。

自动模式下也存在空窗。新AZ出现ENI后，包括检测在内需要**平均15~20分钟、最长60分钟**才能完成扩展。扩展完成之前，该资源的互联网流量会由已有AZ的Regional NAT Gateway跨区处理。用自动伸缩一次性在新AZ启动大量节点的工作负载，可能会在这段时间里短暂产生跨AZ费用。如果部署很急，也可以用手动模式提前启用目标AZ。

```mermaid
flowchart TB
  A["以自动模式创建<br/>Regional NAT"] --> B["自动创建专用路由表<br/>包含IGW路由"]
  B --> C["私有子网路由<br/>0.0.0.0/0 → RNAT ID"]
  C --> D["在新AZ创建ENI"]
  D --> E["检测到ENI后自动扩展<br/>平均15~20分·最长60分"]
  E --> F["完成前由已有AZ<br/>跨区处理"]
  E --> G["每AZ最多32个IP<br/>每个IP 55,000并发连接"]
  G --> H{"到同一目标的连接<br/>超过4万？"}
  H -->|"是"| I["约5分钟内添加IP"]
  H -->|"否"| J["低于2万持续1小时<br/>则减少IP"]
  J --> K["没有ENI的AZ收缩<br/>计费停止"]
```

端口耗尽防护也变了。每个IP支持到**同一目标（目标IP、端口、协议组合）的55,000个并发连接**，每个AZ最多扩展到32个IP。到同一目标的并发连接超过约**40,000**时，大约**5分钟**内会增加一个IP；降到**20,000**以下持续约**1小时**后，会减少一个IP。与Zonal NAT Gateway每AZ 8个IP相比，默认上限是它的4倍。

### 2.3 创建——CLI与Terraform

```bash
# 自动模式的Regional NAT Gateway（公网）
aws ec2 create-nat-gateway \
  --vpc-id vpc-0abc1234 \
  --availability-mode regional \
  --connectivity-type public \
  --tag-specifications 'ResourceType=natgateway,Tags=[{Key=Name,Value=rnat-prod}]'

# 查看状态与自动创建的路由表
aws ec2 describe-nat-gateways --nat-gateway-ids nat-0abc1234 \
  --query 'NatGateways[0].{state:State, mode:AvailabilityMode, routeTable:RouteTableId}'
```

Terraform AWS Provider（2026-12-03为6.75.0）支持`availability_mode`和`availability_zone_address`块。**省略`availability_zone_address`就是自动模式**；指定它就是需要按AZ提供EIP的手动模式。

```hcl
# 自动模式：省略availability_zone_address，由AWS管理AZ和EIP
resource "aws_nat_gateway" "regional" {
  vpc_id            = aws_vpc.main.id
  availability_mode = "regional"
  connectivity_type = "public"
}

# 私有子网的路由无论哪个AZ都指向同一个RNAT ID
resource "aws_route" "private_default" {
  route_table_id         = aws_route_table.private.id
  destination_cidr_block = "0.0.0.0/0"
  nat_gateway_id         = aws_nat_gateway.regional.id
}
```

Regional NAT Gateway的路由表也支持把**AWS Transit Gateway作为有效路由**。但**不支持Private NAT**，所以需要用私有NAT连接CIDR重叠网络的场景请使用Zonal NAT Gateway。受限可用区同样不支持。

### 2.4 需要保留Zonal的场景

- 需要Private NAT时——例如把CIDR重叠的VPC或本地网络经私有NAT接入Transit Gateway。
- 需要固定合作伙伴防火墙白名单时——自动模式在连接增长时会追加EIP，最多32个，白名单就会变动。此时用手动模式固定EIP，或使用Zonal NAT。
- 需要按AZ直接控制EIP，或在受限可用区运行时。

## 3. Gateway终端节点与Interface终端节点——PrivateLink

### 3.1 两种方式的区别

| 项目 | Gateway终端节点 | Interface终端节点（AWS PrivateLink） |
|---|---|---|
| 对象 | S3、DynamoDB、S3 Express One Zone | 大多数AWS服务以及自有或合作伙伴服务 |
| 成本 | 无附加费用 $0 | 按AZ小时计费 + 数据处理费 |
| 工作方式 | 路由表中的前缀列表路由 | 在指定子网创建终端节点ENI，通过DNS访问 |
| 扩展到VPC外 | 不可以——VPN、Direct Connect、Peering、Transit Gateway均不可用 | 可以——本地、其他VPC与区域、对外发布服务 |
| DNS | 不需要（由路由处理） | Private DNS把公有终端节点域名解析为私有IP |
| 带宽与MTU | 遵循VPC路由 | 每个AZ每终端节点10 Gbps起，自动扩展到100 Gbps；MTU 8,500字节 |

Interface终端节点会在**指定的每个子网中各创建一个ENI，并消耗一个子网IP**。在IP紧张的EKS环境中，要把“终端节点数 × AZ数”先算进子网容量。

### 3.2 PrivateLink数据处理定价

Interface终端节点另有按AZ的小时费用，数据处理费则按**同一区域内全部Interface终端节点的月合计处理量**分档。

| 每区域每月处理量 | 每GB数据处理费 |
|---|---|
| 前1 PB | $0.01 |
| 接下来4 PB | $0.006 |
| 超过5 PB | $0.004 |

这档价格自2021年7月起适用，面向通过Interface终端节点读取S3、Kinesis等高吞吐服务的负载。但这并不意味着通过Interface终端节点读S3比Gateway终端节点更便宜。Gateway终端节点无论流量多少都是$0，因此**VPC内部访问S3始终是Gateway终端节点最便宜**。

### 3.3 S3：Gateway与Interface并用，分流Private DNS

如果本地也需要私网访问S3，就需要Interface终端节点。但一旦在Interface终端节点上启用Private DNS，**VPC内的S3流量也会全部走向收费的Interface终端节点**，免费Gateway路径就失去了。AWS文档给出的方案是两者并用。

- VPC内的应用走**Gateway终端节点**（免费）访问S3。
- 本地应用走**Interface终端节点**（经Resolver入站终端节点）。

开启这一行为的设置就是**“Private DNS only for inbound Resolver endpoint”**（`PrivateDnsOnlyForInboundResolverEndpoint`）。在Interface终端节点的Private DNS选项中启用它后，VPC内流量继续走Gateway终端节点，只有本地流量走Interface终端节点。

有两点需要注意。

1. 该选项只能用于**同时提供Gateway和Interface的服务，也就是S3 Interface终端节点**。
2. **VPC中必须先有同一服务的Gateway终端节点。** 否则创建会失败并报 `InvalidParameter: To set PrivateDnsOnlyForInboundResolverEndpoint to true, the VPC ... must have a Gateway endpoint for the service.`

Terraform AWS Provider有一个相关问题。省略`dns_options`块时，Provider会把这个值**默认填为true**，所以在没有Gateway终端节点时创建Interface终端节点会失败（#46404，2026-02提交，截至2026-03更新仍为open）。在Terraform中显式写值更安全。

```hcl
# 1) 免费的Gateway终端节点——用于VPC内部的S3流量
resource "aws_vpc_endpoint" "s3_gateway" {
  vpc_id            = aws_vpc.main.id
  service_name      = "com.amazonaws.ap-northeast-2.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [aws_route_table.private.id]
}

# 2) 面向本地的S3 Interface终端节点——VPC内部仍走Gateway
resource "aws_vpc_endpoint" "s3_interface" {
  vpc_id              = aws_vpc.main.id
  service_name        = "com.amazonaws.ap-northeast-2.s3"
  vpc_endpoint_type   = "Interface"
  subnet_ids          = aws_subnet.private[*].id
  security_group_ids  = [aws_security_group.endpoint.id]
  private_dns_enabled = true

  dns_options {
    private_dns_only_for_inbound_resolver_endpoint = true
  }
}
```

Gateway终端节点的路由关联**每次新增子网时都要重新检查**。让创建私有路由表的模块自动把路由表加入`route_table_ids`，并定期用`describe-vpc-endpoints`核对关联列表，会比较稳妥。

### 3.4 终端节点配额与带宽

| 配额 | 默认值 |
|---|---|
| 每个VPC的Interface + Gateway Load Balancer终端节点 | 50（可调整） |
| 每区域Gateway终端节点 | 20（可调整），每VPC最多255 |
| 每个VPC的Resource终端节点 | 200（可调整） |
| 每个VPC的Service Network终端节点 | 50（可调整） |
| 终端节点策略长度 | 20,480字符（不可调整） |
| 终端节点带宽 | 每AZ默认10 Gbps，自动扩展到100 Gbps |
| MTU | 8,500字节 |

终端节点会**丢弃超过8,500字节的包，并且不支持Path MTU Discovery**（不生成ICMP Fragmentation Needed）。它会做MSS钳制，所以TCP一般没问题，但使用大包的UDP协议需要自行调整MTU。另外，在大多数区域，VPC Lattice的Resource与Service Network终端节点每AZ可提供**500 Gbps**带宽。

## 4. VPC互联选型——Peering、Transit Gateway、VPC Lattice、Cloud WAN

### 4.1 一览对比

| 项目 | VPC Peering | Transit Gateway | VPC Lattice | AWS Cloud WAN |
|---|---|---|---|---|
| 形态 | VPC之间1:1 | 区域枢纽 | L7服务网络 | 多区域全球骨干网 |
| 扩展单位 | 每一对 | 每个TGW 5,000个挂载 | 按服务或资源 | 策略与分段 |
| CIDR重叠 | 不允许 | 通过路由隔离 | 无关 | 无关 |
| 特点 | 非传递，同AZ免费 | 路由表隔离、PBR | IAM认证、加权路由 | 声明式策略、自动接受 |
| 带宽 | 按对 | 每VPC挂载每AZ最高100 Gbps | Lattice终端节点每AZ 500 Gbps | 全球 |

### 4.2 VPC Peering——最便宜，也最快变复杂

Peering是1:1且**非传递**的。A与B互联、B与C互联，A仍然不能访问C。CIDR重叠就无法建立。连接数随VPC数量平方增长，`n × (n − 1) / 2`，所以**10个VPC全互联需要45条**对等连接。作为回报，同AZ内的对等流量免费，延迟也最低。对于**需要大量数据传输的单一对**（例如数据湖VPC与分析VPC）仍然是好选择。

### 4.3 Transit Gateway——区域枢纽的标配

Transit Gateway（TGW）把每个VPC只挂载到枢纽一次，再用路由表控制隔离与转发。截至2026年12月文档的主要数值如下。

- 每个TGW **5,000个挂载**（可调整）；每账号每区域5个TGW；每个VPC 5个TGW
- 每个TGW 20张路由表（可调整），**20张策略表（不可调整）**，单个TGW上客户管理的策略条目合计200条
- 单个TGW所有路由表合计10,000条路由
- 每个VPC挂载**每AZ每个方向最高100 Gbps**（入100 + 出100），每AZ每秒750万个包

路由默认基于目标，但**Policy-Based Routing（PBR）**可以按**源与目标CIDR、端口、协议**对流量分类并发送到不同路由表。策略表用首条匹配规则选择路由表，不额外收费。TGW通过AWS RAM共享给其他账号和组织。Regional NAT Gateway的路由表也可以把TGW作为路由目标。

### 4.4 VPC Lattice——L7服务网络与TCP资源

VPC Lattice不是网络层，而是**服务连接**层。

- **Lattice服务**：HTTP、HTTPS、gRPC服务网络。服务间调用可以加上**IAM认证**、加权路由和监听器规则，CIDR重叠不受影响。每个服务每AZ默认带宽为10 Gbps。
- **VPC Resources**：把数据库、本地终端节点、IP、DNS名、ARN、CIDR范围暴露出来。**只支持TCP，并且是消费方→资源的单向**。资源网关是提供方VPC的入口，CIDR类型通过隧道终端节点（GENEVE封装）访问。Resource Configuration与服务网络通过RAM共享，并允许CIDR重叠。

### 4.5 AWS Cloud WAN

Cloud WAN用一套**声明式网络策略**（核心网络、分段、挂载策略）把多个区域的VPC、VPN、Direct Connect捆成一个全球骨干网。每个挂载的成本比TGW高，但不需要在每个区域重复同样的配置。

```mermaid
flowchart TB
  S["VPC之间或本地的连接需求"] --> Q1{"只涉及<br/>AWS服务？"}
  Q1 -->|"是"| Q2{"S3或DynamoDB<br/>系列？"}
  Q2 -->|"是"| G["Gateway终端节点<br/>附加费用 $0"]
  Q2 -->|"否"| I["Interface终端节点<br/>每AZ小时费 + 每GB"]
  Q1 -->|"否"| Q3{"L7 HTTP或gRPC<br/>服务调用？"}
  Q3 -->|"是"| L["VPC Lattice<br/>IAM认证·加权路由"]
  Q3 -->|"否"| Q4{"只有2~3个VPC？"}
  Q4 -->|"是"| P["VPC Peering<br/>1:1·非传递"]
  Q4 -->|"否"| Q5{"多区域策略的<br/>全球骨干网？"}
  Q5 -->|"是"| CW["AWS Cloud WAN"]
  Q5 -->|"否"| T["Transit Gateway<br/>区域枢纽·路由隔离"]
```

### 4.6 按顺序选择

1. 如果流量**只去AWS服务**，先看终端节点。S3、DynamoDB用免费的Gateway终端节点，其他用Interface终端节点。
2. 如果是**L7服务间调用**（HTTP、gRPC），看看VPC Lattice。如果不需要IAM认证和加权路由，PrivateLink的Interface终端节点就够了。
3. **只有两三个VPC**时，Peering在成本和延迟上都更有利，前提是CIDR不重叠。
4. **VPC数量增多且需要网络隔离**时，用Transit Gateway。CIDR重叠的环境用私有NAT（Zonal）加TGW绕行。
5. **多个区域要用同一套策略**时，用Cloud WAN。

## 5. EKS子网设计与IP枯竭防护

### 5.1 子网大小——/19与控制面的X-ENI

在EKS中，IP枯竭先发生在**子网的地址空间**，而不是节点上。eksctl创建的默认子网是`/19`，提供8,192个地址。AWS在每个子网保留5个（网络地址、VPC路由器、DNS、保留、广播），所以实际可用数量是**8,187个**。

控制面也占用地址。EKS在创建集群时会在指定的子网中创建**2~4个跨账号ENI（X-ENI）**，集群升级时会先创建新的X-ENI再删除旧的。文档要求每个集群子网至少有6个IP，并**建议至少使用`/28`（16个地址）**。因此把集群子网与工作节点分开、单独用`/28`以上是比较安全的做法。EKS 1.38的Pod资源与Probe设计见[Kubernetes Probe与资源限制实战设计](/zh/posts/k8s-probes-and-resources-design/)，DNS见[Kubernetes DNS与CoreDNS实战设计](/zh/posts/kubernetes-dns-coredns-nodelocal-design/)。

### 5.2 VPC CNI获取IP的四种方式

默认的VPC CNI从节点主ENI所在子网**逐个获取辅助IP**分配给Pod。每个节点能挂多少ENI、每个ENI有多少IP由实例规格决定，所以大规格实例的Pod密度也常常比预期低。防止枯竭有四个手段。

- **Prefix Delegation**——`ENABLE_PREFIX_DELEGATION=true`。IPv4集群需要VPC CNI **1.9.0及以上**，IPv6集群需要1.10.1及以上，并且必须是**基于AWS Nitro的实例**。它不再分配单个辅助IP，而是往ENI上挂一个**`/28`前缀（16个IP）**，Pod从中取`/32`。IPv6集群使用`/80`前缀并默认开启。Pod运行期间也可以开关，但kubelet的`maxPods`需要节点重启或重建才会更新。
- **Enhanced Subnet Discovery**——`ENABLE_SUBNET_DISCOVERY`（VPC CNI 1.18.0+，**默认true**）。从节点所在子网和带有`kubernetes.io/role/cni`标签的子网中，选空闲IP最多的子网创建辅助ENI。设为`false`或没有`DescribeSubnets`权限时，只使用节点所在子网。
- **Custom Networking**——把Pod放在与节点不同的子网。建议使用**RFC 6598 `100.64.0.0/10`**作为辅助VPC CIDR，用`ENIConfig`自定义资源指定Pod子网与安全组。主ENI仍负责主机网络Pod和SNAT，所以不搭配前缀委派时每节点Pod数会减少。已有节点需要排空并替换才能应用新的ENIConfig。
- **IPv6 / Dual-stack**——根本解法。IPv6集群默认使用`/80`前缀委派，IPv4地址枯竭问题本身就不存在了。

前缀委派最典型的失败是**子网碎片化**。零散的辅助IP使子网里没有连续的`/28`块时，ENI无法挂上前缀，VPC CNI日志会留下下面这条错误。

```text
InsufficientCidrBlocks: The specified subnet does not have enough free cidr blocks to satisfy the request
```

解决方法是使用**Subnet CIDR Reservation**为前缀预留空间，或新建专用于前缀的子网并迁移节点。预留类型是`prefix`，预留空间在IP释放后不会被重新分配给其他用途，因此连续块得以保持。

```mermaid
flowchart TB
  A["Pod创建请求"] --> B{"IPv6或Dual-stack<br/>集群？"}
  B -->|"是"| C["/80 IPv6前缀<br/>基本不会枯竭"]
  B -->|"否"| D{"已启用<br/>前缀委派？"}
  D -->|"否"| E["逐个分配辅助IP<br/>受ENI槽位上限限制"]
  D -->|"是"| F["Nitro ENI挂载/28<br/>每单位16个IP"]
  F --> G{"子网中有连续的<br/>/28空闲块？"}
  G -->|"否"| H["InsufficientCidrBlocks<br/>Subnet CIDR Reservation"]
  G -->|"是"| I["从前缀取/32<br/>分配给Pod"]
  E --> J["子网枯竭时用<br/>Custom Networking<br/>100.64.0.0/10辅助CIDR"]
  H --> J
  J --> K["节点与Pod子网分离<br/>通过ENIConfig指定"]
```

### 5.3 配置示例

```bash
# 1) 子网CIDR预留——为前缀委派保留连续空间
aws ec2 create-subnet-cidr-reservation \
  --subnet-id subnet-0abc1234 \
  --reservation-type prefix \
  --cidr 10.0.16.0/24

# 2) 前缀委派 + 预热池——用MINIMUM预置，WARM保持较小
kubectl set env daemonset aws-node -n kube-system \
  ENABLE_PREFIX_DELEGATION=true \
  MINIMUM_IP_TARGET=30 \
  WARM_IP_TARGET=2

# 3) 查看Enhanced Subnet Discovery状态（1.18.0+默认true）
kubectl describe ds aws-node -n kube-system | grep ENABLE_SUBNET_DISCOVERY
```

预热池变量是在成本和EC2 API调用之间做取舍。默认`WARM_ENI_TARGET=1`，即**预热一整张ENI及其全部IP**。设置`WARM_IP_TARGET`后`WARM_ENI_TARGET`会被忽略。文档推荐的组合是**用`MINIMUM_IP_TARGET`按预期Pod数预置，把`WARM_IP_TARGET`设小**。例如每节点30个Pod，`WARM_IP_TARGET=30`会用30+30=60个IP，而`MINIMUM_IP_TARGET=30`加`WARM_IP_TARGET=2`只用32个，差不多减半。`WARM_IP_TARGET`设得太低会增加EC2 API调用并引发限流，大集群中要与`MINIMUM_IP_TARGET`配合使用。

Custom Networking用`ENIConfig`指定子网和安全组。

```yaml
apiVersion: crd.k8s.amazonaws.com/v1alpha1
kind: ENIConfig
metadata:
  name: pods-a
spec:
  subnet: subnet-0podsubnet
  securityGroups:
    - sg-0podsg
```

```bash
kubectl set env daemonset aws-node -n kube-system \
  AWS_VPC_K8S_CNI_CUSTOM_NETWORK_CFG=true
# 之后创建新节点，并对已有节点排空、替换
```

如果需要连接CIDR重叠的本地网络与EKS，可以在Transit Gateway侧评估私有NAT（Zonal）的做法。这类基础设施用[Terraform与OpenTofu的IaC实战设计](/zh/posts/terraform-opentofu-iac-production-design/)管理。Pod之间的访问控制见[Kubernetes NetworkPolicy与Cilium](/zh/posts/kubernetes-networkpolicy-cilium-ebpf-design/)。

## 6. 检查命令、故障排查与检查清单

### 6.1 日常检查命令

```bash
# 1) NAT Gateway模式、状态与VPC
aws ec2 describe-nat-gateways \
  --query 'NatGateways[].{id:NatGatewayId, mode:AvailabilityMode, state:State, vpc:VpcId}' \
  --output table

# 2) 各子网剩余IP——监控EKS子网枯竭
aws ec2 describe-subnets --filters Name=vpc-id,Values=vpc-0abc1234 \
  --query 'Subnets[].{id:SubnetId, az:AvailabilityZone, cidr:CidrBlock, free:AvailableIpAddressCount}' \
  --output table

# 3) VPC CNI前缀与IP分配错误
kubectl logs -n kube-system -l k8s-app=aws-node --tail=200 \
  | grep -iE 'InsufficientCidrBlocks|failed to allocate|ENI'

# 4) Interface终端节点的Private DNS选项
aws ec2 describe-vpc-endpoints \
  --filters Name=vpc-endpoint-type,Values=Interface \
  --query 'VpcEndpoints[].{svc:ServiceName, dns:DnsOptions.PrivateDnsOnlyForInboundResolverEndpoint, pdns:PrivateDnsEnabled}'
```

要确认路径本身是否符合预期，可以用VPC Reachability Analyzer从源ENI到目标（终端节点ENI或S3前缀列表）做路径分析，也可以在VPC Flow Logs中查看流向NAT Gateway ENI的流量。看起来像性能问题时，配合[Linux TCP与内核网络调优](/zh/posts/linux-tcp-kernel-tuning-production-design/)和[超时与连接池](/zh/posts/timeout-and-connection-pool-design/)一起检查。

### 6.2 按症状排查

| 症状 | 原因 | 检查 | 解决 |
|---|---|---|---|
| 只有S3费用飙升、没有报错 | 新子网路由缺少S3前缀列表路由 | `describe-route-tables` | 给所有私有路由表关联Gateway终端节点 |
| 互联网延迟 + `DataTransfer-Regional-Bytes` | NAT Gateway在另一个AZ | 比较AZ ID | 每AZ一个Zonal NAT，或Regional NAT自动模式 |
| 新AZ部署后立刻出现跨AZ费用 | Regional NAT正在扩展（最长60分钟） | `describe-nat-gateways`的AZ列表 | 等待扩展，紧急时用手动模式预先开启 |
| Regional NAT没有覆盖新AZ | 手动模式或受限可用区 | `AvailabilityMode` | 切换自动模式，或在该AZ用Zonal |
| 需要Private NAT | Regional NAT不支持 | — | 使用Zonal NAT Gateway的私有连接 |
| S3流量按Interface终端节点计费 | Private DNS设成了全局 | `DnsOptions` | Gateway终端节点 + only inbound Resolver |
| 创建Interface终端节点报`InvalidParameter` | 缺少同一服务的Gateway终端节点 | 错误信息 | 先创建Gateway终端节点 |
| 本地无法访问Gateway终端节点 | Gateway仅限VPC内 | — | Interface终端节点 + Resolver入站/DX |
| Pod因`InsufficientCidrBlocks`失败 | 子网碎片化 | aws-node日志 | Subnet CIDR Reservation或专用子网 |
| 新Pod无法调度到节点 | 子网可用IP不足 | `AvailableIpAddressCount` | Enhanced Subnet Discovery、Custom Networking |
| Pod数量比实例规格少 | ENI槽位上限、未开启前缀委派 | `maxPods` | Prefix Delegation并更新kubelet `maxPods` |
| 扩容时EC2 API限流 | `WARM_IP_TARGET`过低 | CNI日志 | 与`MINIMUM_IP_TARGET`配合使用 |
| `kubectl exec`或日志流失败 | 集群子网IP不足（X-ENI） | 集群子网剩余IP | 把集群子网拆成`/28`以上专用 |

### 6.3 12项检查清单

1. 所有私有路由表（包括辅助CIDR新建的子网）是否都关联了S3与DynamoDB的Gateway终端节点？是否用IaC强制？
2. 工作负载、挂载目标和NAT Gateway是否**按AZ ID**位于同一个AZ？
3. 是每个AZ一个NAT Gateway，还是使用Regional NAT Gateway的自动模式？
4. 部署计划是否考虑了Regional NAT的AZ扩展延迟（平均15~20分钟，最长60分钟）？
5. 手动模式下，是否知道未启用NAT的AZ的流量会被随机路由到已启用的AZ？
6. 哪些地方因为Private NAT或固定EIP白名单需要保留Zonal NAT？
7. S3 Interface终端节点是否开启了“Private DNS only for inbound Resolver endpoint”，并且先创建了同服务的Gateway终端节点？
8. Interface终端节点是否部署在两个以上AZ，子网IP、安全组和终端节点策略是否检查过？
9. 是否在管理终端节点配额（每VPC 50个Interface、每区域20个Gateway）和20,480字符的策略上限？
10. VPC互联的选择（Peering、TGW、Lattice、Cloud WAN）是否按VPC数量、CIDR重叠、L7需求记录成文档？
11. EKS子网是否为`/19`以上，集群子网是否为X-ENI单独保留`/28`以上？
12. 是否应用了Prefix Delegation、Enhanced Subnet Discovery、Custom Networking和预热池调优，并有IPv6迁移计划？

### 6.4 结语

本文有三个结论。

第一，**S3与DynamoDB的流量由路由表决定。** 关键不是有没有创建Gateway终端节点，而是流量离开的子网路由表中是否有前缀列表路由。每次新增子网都要重新检查。

第二，**成本从同一个AZ之内开始。** 跨AZ费用从越过AZ边界那一刻算起，所以把NAT、挂载目标和终端节点放在与工作负载相同的AZ，并用AZ ID而不是AZ名称去验证。Regional NAT Gateway从结构上减少了这类错误，但AZ扩展最长需要60分钟，且不支持Private NAT。

第三，**VPC互联和EKS的IP问题，先把选项缩小就有答案。** 只访问AWS服务就选终端节点，L7服务调用选VPC Lattice，只有两三个VPC选Peering，VPC多了选Transit Gateway，多区域统一策略选Cloud WAN。EKS则是`/19`子网加集群子网`/28`分离、Prefix Delegation配合Subnet CIDR Reservation、Custom Networking，最后再叠加IPv6，这是比较现实的组合。
