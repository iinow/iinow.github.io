---
layout: post
title: "AWS API Gateway实战设计：HTTP与REST对比、JWT与Lambda认证、VPC Link v2与限流"
summary: "从HTTP与REST API的选型与计费，到JWT与Lambda认证及缓存陷阱、VPC Link v2、限流与29秒超时、响应流式传输和2025至2026年新功能，基于官方文档整理的Amazon API Gateway实战设计指南。"
image: /img/og/aws-api-gateway-http-rest-authorizer-throttling-design-zh.png
image_alt: "AWS API Gateway实战设计：HTTP与REST对比、JWT与Lambda认证、VPC Link v2与限流"
category: 开发
lang: zh
ref: aws-api-gateway-http-rest-authorizer-throttling-design
permalink: /zh/posts/aws-api-gateway-http-rest-authorizer-throttling-design/
---

<dl class="facts">
  <div><dt>HTTP API 每百万次</dt><dd>$1.00</dd></div>
  <div><dt>REST API 每百万次</dt><dd>$3.50</dd></div>
  <div><dt>REST集成超时</dt><dd>29<small>秒</small></dd></div>
  <div><dt>流式传输最长</dt><dd>15<small>分钟</small></dd></div>
</dl>

API Gateway初次接入时最容易，进入生产后却最常绊住人。用`AWS_PROXY`接一个Lambda五分钟就能完成，然后问题就接连而来。HTTP API和REST API该选哪个？JWT能不能直接在网关里验证？VPC内的ALB怎么接？被29秒超时掐断的请求怎么不断开地返回？突然返回403的Lambda authorizer缓存又是怎么回事？

2025年11月到2026年11月，这个服务的格局变化不小。2025年11月19日，REST API推出**响应流式传输**和增强型TLS安全策略；11月21日，无需NLB、直接连接ALB的**基于VPC Link v2的私有集成**向REST API开放；12月2日，可以把REST API阶段注册为Amazon Bedrock AgentCore Gateway的MCP目标；2026年11月17日，原本仅限HTTP API的**JWT Authorizer也进入了REST API**；11月23日，又新增了自动发现API并评估安全态势的**API Portal**。

本文依据2026年12月的官方文档（`docs.aws.amazon.com/apigateway/`、定价页面和What's New），按生产实践中依次遇到的决策来整理。除非特别说明，美元金额为美国东部（弗吉尼亚北部，`us-east-1`）价格。

1. API类型选择与计费 — HTTP与REST、计量单位陷阱、2025至2026年时间线
2. 认证与授权 — JWT Authorizer、Lambda Authorizer `REQUEST`/`TOKEN`、缓存导致的403陷阱
3. 私有集成与VPC Link v2 — 直连ALB、60天`INACTIVE`、各种限制
4. 限流、配额与超时 — 令牌桶、29秒上限、响应流式传输
5. 运维与安全 — 日志、缓存、WAF、TLS策略、API Portal、MCP目标
6. 故障排查表与12项检查清单

## 1. API类型选择与计费 — HTTP与REST、计量单位陷阱、2025至2026年时间线

### 1.1 HTTP API与REST API的功能清单不同

二者都是“RESTful API产品”，但设计思路相反。HTTP API把功能削减到最少以降低价格，REST API则几乎保留了多年积累的全部功能。把官方对比表按实践需要压缩如下。

| 项目 | HTTP API | REST API |
|---|---|---|
| 终端节点类型 | 仅Regional | Edge-optimized、Regional、Private |
| 终端节点价格 | 前3亿次`$1.00`/百万，之后`$0.90` | 前3.33亿次`$3.50`/百万，最低`$1.51` |
| 计量单位 | **512 KB为单位** | 每次请求计1次（响应流式传输按10 MB为单位） |
| 授权 | IAM、JWT、Lambda、Cognito | IAM、JWT、Lambda、Cognito、**资源策略** |
| API密钥、Usage Plan、按客户端限流 | 无 | 有 |
| AWS WAF | 不直接支持 | 可直接关联到阶段 |
| 阶段缓存 | 无 | 有（按小时计费） |
| 请求验证、VTL映射转换 | 无 | 有 |
| 部署 | 自动（`$default`阶段） | 手动部署、Canary发布 |
| 执行日志、X-Ray | 无 | 有 |
| 私有集成 | ALB、NLB、**Cloud Map** | ALB、NLB（不支持Cloud Map） |
| 响应流式传输 | 无 | 有（2025-11-19） |
| 集成超时 | 固定30秒 | 50 ms至29秒，Regional和Private可提升 |
| 负载上限 | 10 MB | 10 MB |
| CORS | 内置 | 需手动配置 |

选择标准很简单。**如果需要用API密钥划分客户额度、在API前面直接部署WAF、需要私有终端节点或阶段缓存，就选REST API。** 如果没有这些需求、只是公开HTTPS API，HTTP API的价格只有三分之一。WebSocket API是另一个面向长连接双向通信的产品，按每百万条消息`$1.00`、每百万连接分钟`$0.25`计费，以32 KB为单位计量。

### 1.2 价格表与计量单位陷阱

以下为2026年12月定价页面的`us-east-1`单价。

| 计费项 | HTTP API | REST API |
|---|---|---|
| 请求第一档 | `$1.00`/百万（每月3亿次以内） | `$3.50`/百万（每月3.33亿次以内） |
| 后续请求档 | `$0.90`/百万 | `$2.80`/百万（到10亿）、`$2.38`/百万（到200亿）、`$1.51`/百万（以上） |
| 计量 | 请求与响应大小按`512 KB`向上取整 | 一次请求计一次（与大小无关） |
| 响应流式传输 | 不适用 | 响应大小按`10 MB`向上取整 |
| 数据传输 | `$0.09`/GB（美国、加拿大、墨西哥示例） | 相同。Private API无传输费，PrivateLink另行计费 |
| 阶段缓存 | 无 | 按小时（0.5 GB `$0.020`至237 GB `$3.80`） |
| 免费额度 | 每月100万次，新账户12个月 | 每月100万次，新账户12个月 |

最常踩的坑是HTTP API的**512 KB计量**。按AWS定价页面的例子，上传一个4.5 MB文档会按`4.5 MB / 512 KB = 9次`计费；而REST API的一次请求在10 MB以内都只算一次。因此每月100万次4.5 MB上传时，HTTP API计900万次`$9.00`，REST API计100万次`$3.50`——**REST API反而更便宜**。“HTTP API总是更便宜”只在小JSON请求上成立。

每月1亿次、响应5 KB的API对比如下。

| 场景 | HTTP API | REST API |
|---|---|---|
| 每月1亿次（响应5 KB）请求费 | `$100.00` | `$350.00` |
| 数据传输477 GB | 约`$42.9` | 约`$42.9` |
| 合计 | 约`$142.9` | 约`$392.9` |
| 每月100万次4.5 MB上传 | `$9.00`（每次计9次） | `$3.50`（每次计1次） |
| 每月100万次65 MB响应流式传输 | 不支持 | 每次计7次`$24.50`加传输费 |

响应流式传输的10 MB计量在官方示例中也能确认：5 KB响应的`5 KB / 10 MB = 0.00049`向上取整为1次，65 MB响应的`6.5`向上取整为7次。流式传输本身没有额外费用，但大响应会被放大成请求次数。

缓存是按小时收费的固定成本，即使没有流量也一直计费。1.6 GB缓存每小时`$0.038`，一天`$0.912`，一个月（730小时）约`$27.74`。全部规格为0.5 GB `$0.020`、1.6 GB `$0.038`、6.1 GB `$0.200`、28.4 GB `$0.500`、58.2 GB `$1.000`、118 GB `$1.900`、237 GB `$3.800`每小时。缓存也不在免费额度范围内。

### 1.3 2025至2026年的变化

| 日期 | 变更 | 实践意义 |
|---|---|---|
| 2025-03-28 | REST、HTTP、WebSocket API与自定义域名的双栈（IPv4和IPv6） | 接收IPv6客户端 |
| 2025-06-03 | REST API自定义域名的路由规则 | 按请求头和基础路径做版本或A/B路由 |
| 2025-08-19 | REST API支持SigV4a | 多区域签名 |
| 2025-11-19 | REST API响应流式传输 | 绕过29秒和10 MB限制，适合SSE与LLM响应 |
| 2025-11-19 | 增强型TLS安全策略、API Gateway Portals | 可选TLS 1.3专用、FIPS、PFS、PQC |
| 2025-11-21 | REST API的ALB私有集成（VPC Link v2） | 无需NLB直连内部ALB |
| 2025-12-02 | 将REST API作为Bedrock AgentCore Gateway的MCP目标 | 把现有REST API暴露为智能体工具 |
| 2026-11-17 | REST API的JWT Authorizer | 在网关内直接验证OIDC与OAuth 2.0令牌 |
| 2026-11-23 | API Portal | 发现REST API、ALB、CloudFront，评估安全态势并提供文档门户 |

```mermaid
flowchart TB
  A["Public HTTPS API"] --> B{"API keys, WAF,<br/>cache or private?"}
  B -->|"No"| C["HTTP API<br/>$1.00 per million"]
  B -->|"Yes"| D["REST API<br/>$3.50 per million"]
  D --> E{"Response over<br/>29 s or 10 MB?"}
  E -->|"Yes"| F["REST response streaming<br/>up to 15 min"]
  E -->|"No"| G["REST buffered<br/>29 s timeout"]
  C --> H{"Long-lived<br/>two-way socket?"}
  H -->|"Yes"| I["WebSocket API"]
```

## 2. 认证与授权 — JWT Authorizer、Lambda Authorizer、缓存导致的403陷阱

### 2.1 四种授权方式

| 方式 | HTTP API | REST API | 适用场景 |
|---|---|---|---|
| JWT Authorizer | 支持 | 支持（2026-11-17起） | 只验证OIDC或OAuth 2.0令牌的签名、有效期和声明 |
| Cognito user pool authorizer | 可由JWT替代 | 支持 | 统一放行用户池内的所有应用客户端 |
| Lambda Authorizer | 支持 | 支持 | 自定义逻辑、令牌自省、非JWT凭证 |
| IAM授权 | 支持 | 支持 | AWS服务之间调用 |
| 资源策略 | 无 | 支持 | 按VPC、IP、账户限制 |

原则是**只需验证令牌就用JWT Authorizer，需要自定义判断才用Lambda Authorizer**。JWT Authorizer在网关内部验证，不在请求路径上调用Lambda，延迟、成本和运维负担都更低。它从2020年起支持HTTP API，从2026年11月17日起支持REST API的Regional、edge-optimized和private类型。

### 2.2 JWT Authorizer的验证流程与限制

每个请求，API Gateway按以下顺序验证，在第一次失败处停止。

1. 从配置的请求头（identity source）读取令牌。REST API只能指定**一个请求头**，如`method.request.header.Authorization`，不支持查询字符串，也没有默认值。
2. 查找`issuer`与令牌`iss`声明匹配的颁发者配置。未知颁发者在任何网络调用之前就被拒绝。
3. 检查签名算法是否在允许列表中，并用通过OIDC discovery找到的公钥（JWKS）验证签名。
4. 将`aud`声明与配置的audience比较。**Amazon Cognito访问令牌改用`client_id`声明而非`aud`验证。** 然后用当前时间比较`exp`、`nbf`、`iat`，允许**60秒时钟偏差**。
5. 评估该颁发者配置的附加声明规则。
6. 如果方法要求作用域，检查令牌的`scope`或`scp`声明中**至少包含一个**方法作用域。
7. 通过后把声明传给集成后端。失败时，令牌缺失、格式错误、过期或不受信任返回`401`；有效令牌但缺少作用域或声明规则不符返回`403`。`WWW-Authenticate`响应头（RFC 6750）会给出失败原因。

配置上限与约束值得列成表。

| 项目 | 值 |
|---|---|
| 每个Authorizer的颁发者 | 1至10个（迁移期间可并行使用两个提供商） |
| 每个颁发者的audience | 1至100个 |
| 每个颁发者的附加声明规则 | 最多10条，每条只有1个期望值，精确匹配且区分大小写 |
| Authorizer配置大小 | 最大350 KB |
| 每个API的Authorizer数 | 10个 |
| 签名算法 | `RS256`、`RS384`、`RS512`、`ES256`、`ES384`、`ES512` |
| 拒绝的令牌 | HMAC（`HS256`等）、`alg: none` |
| 令牌头 | `kid`必需（有些提供商默认省略） |
| JWKS缓存 | 最长1小时（尽力而为）。遇到没见过的`kid`会重新获取 |
| 吊销检查 | 不做。令牌在`exp`前一直有效，敏感操作使用短生命周期令牌 |

最容易踩的点是：**颁发者的OIDC discovery文档（`/.well-known/openid-configuration`）和密钥集必须能从公网访问，即使是private API也一样**。如果内部IdP阻止了公网访问，Authorizer的创建或更新本身就会失败。`issuer`值必须与令牌`iss`完全一致，包括末尾的斜杠。

用CLI创建如下。

```bash
cat > jwt-config.json <<'EOF'
{
  "issuers": [
    {
      "issuer": "https://id.example.com/",
      "audiences": ["orders-api"],
      "additionalClaims": [
        { "claimName": "department", "format": "SINGLE_STRING",
          "required": true, "expectedValues": ["eng"] }
      ]
    }
  ],
  "defaultAlgorithms": ["RS256", "ES256"]
}
EOF

AUTHORIZER_ID=$(aws apigateway create-authorizer \
  --rest-api-id a1b2c3d4e5 \
  --name orders-jwt \
  --type JWT \
  --identity-source method.request.header.Authorization \
  --jwt-configuration file://jwt-config.json \
  --query 'id' --output text)
```

已验证的声明在映射模板中用`$context.authorizer.claims.sub`读取，Lambda代理集成在`event.requestContext.authorizer.claims`中接收。但**HTTP代理集成不会自动转发声明**，需要把所需内容映射到请求头，例如把`integration.request.header.x-caller`映射到`context.authorizer.claims.sub`。部署前可以用控制台的Test authorizer或`test-invoke-authorizer`测试，但该测试会跳过方法作用域，要验证作用域必须调用已部署的方法。

### 2.3 Lambda Authorizer — 为什么AWS推荐REQUEST

Lambda Authorizer分两种，AWS推荐**`REQUEST` Authorizer**，因为它支持多个identity source并可分离缓存键。

| 项目 | `REQUEST` | `TOKEN` |
|---|---|---|
| 输入 | 请求头、查询、阶段变量、`$context`的组合 | 单个Bearer令牌 |
| 缓存键 | 按顺序组合指定的identity source | 令牌头的值 |
| 令牌正则预校验 | 无 | 支持`IdentityValidationExpression` |
| identity source缺失时 | 不调用Lambda直接返回`401` | 没有该请求头时返回`401` |
| 主要用途 | 按路径和方法细粒度授权 | 简单令牌验证 |

缓存默认**300秒**、最长**3600秒**（1小时），在API中把`authorizerResultTtlInSeconds`设为`0`即关闭（控制台中关闭开关并使用1至3600的值）。JWT Authorizer没有这个设置。Lambda Authorizer必须返回`principalId`、`policyDocument`（`execute-api:Invoke`的Allow或Deny）以及可选的`context`。

### 2.4 403“User is not authorized to access this resource”的缓存陷阱

给Lambda Authorizer开启缓存，并把它挂到`{proxy+}`路径或多个方法上，就会出现这种情况。第一次请求`GET /prod/users`成功，Authorizer返回一个**固化了该请求方法和路径的IAM策略**，例如`arn:aws:execute-api:...:api-id/prod/GET/users`。该策略在TTL内被缓存；用同一令牌调用`GET /prod/orders`或`POST /prod/users`时，缓存策略中的Resource与实际ARN不匹配，网关**不再调用Lambda，直接返回`403 User is not authorized to access this resource`**。CloudWatch日志也不会留下额外线索。

解决办法有三种。

1. 让Authorizer只从`event.methodArn`中取出API ID，返回**通配符`arn:aws:execute-api:region:account:api-id/*/*`**。如果开启缓存，这是官方文档要求的方式。
2. 关闭缓存或缩短TTL；若需要细粒度策略，把路径和方法加入`REQUEST` Authorizer的identity source，**分离缓存键**。
3. 缓存已被污染时，用`flush-stage-authorizers-cache`清除（传播需要几秒）。

```javascript
// 开启缓存时，用通配符构造策略，而不是第一次请求的ARN
const apiId = event.methodArn.split(":")[5].split("/")[0];
const resource = event.methodArn.split(":").slice(0, 5).join(":") + ":" + apiId + "/*/*";

return {
  principalId: claims.sub,
  policyDocument: {
    Version: "2012-10-17",
    Statement: [{ Action: "execute-api:Invoke", Effect: "Allow", Resource: resource }],
  },
  context: { tenant: claims.tenant, role: claims.role },
};
```

```mermaid
sequenceDiagram
  participant C as Client
  participant G as API Gateway
  participant I as IdP JWKS
  participant B as Integration
  C->>G: Bearer token and request
  G->>G: Match iss, alg and kid
  alt Key not cached
    G->>I: Fetch discovery and JWKS
    I-->>G: Public signing keys
  end
  G->>G: Verify signature, aud, exp
  alt Bad or missing token
    G-->>C: 401 Unauthorized
  else Scope or claim mismatch
    G-->>C: 403 Forbidden
  else Valid
    G->>B: Forward with claims
    B-->>G: Response
    G-->>C: 200 OK
  end
```

## 3. 私有集成与VPC Link v2 — 直连ALB、60天的INACTIVE

### 3.1 VPC Link v1与v2

把VPC内的ALB或NLB接入API Gateway的机制就是VPC Link。v1与v2的区别用一句话概括：**是否还必须经过NLB**。

| 项目 | VPC Link v1 | VPC Link v2 |
|---|---|---|
| 状态 | 旧版（仍支持，但不建议新建） | 当前标准 |
| 目标 | 仅Network Load Balancer | 直接连接ALB、NLB；HTTP API还支持Cloud Map |
| API类型 | REST | REST和HTTP API均可 |
| 使用的API | `apigateway`（v1） | `apigatewayv2` |
| 子网与安全组修改 | — | **创建后不可修改（immutable）** |
| 账户约束 | — | 负载均衡器、VPC Link与API必须在**同一个AWS账户** |

VPC Link v2可以直接连到ECS或EKS服务前面的内部ALB，把原先必须放在前面的NLB整层去掉。从2025年11月21日起，**REST API也支持VPC Link v2的私有集成**。HTTP API更早就使用VPC Link v2，支持ALB、NLB和Cloud Map（REST API不支持Cloud Map）。

### 3.2 运维约束 — 60天无流量带来的故障

官方文档中有几点值得反复看。

- 创建VPC Link时，API Gateway会在账户中**创建并管理ENI**。从`PENDING`到`AVAILABLE`需要**几分钟**。
- **60天没有流量会变为`INACTIVE`，此时会删除全部ENI。** 该状态下依赖该VPC Link的请求会**失败**。流量恢复后API Gateway会重新创建ENI，需要**几分钟**。
- 子网和安全组创建后不能修改，要更换子网只能新建VPC Link并替换集成的connection ID。
- 配额方面，REST API每账户每区域VPC Link **20个**，HTTP API **10个**，每个VPC Link的子网为10个（HTTP API）。均可提升。
- VPC Link v2在各区域支持特定的可用区。首尔（`ap-northeast-2`）为`apne2-az1`、`az2`、`az3`。

`INACTIVE`在开发与预发环境最容易遇到：几周没访问后第一次请求以503或504失败，几分钟后重试又正常。建议用CloudWatch告警监控`VpcLink`状态，或在发布间隔较长时保持健康检查流量。

### 3.3 REST API与HTTP API的配置差异

即使连接同一个ALB，CLI参数也不同。REST API把**完整的负载均衡器ARN**放入`integration-target`，`uri`用于Host请求头和HTTPS证书的SNI校验；HTTP API把**监听器ARN**放入`integration-uri`。

```bash
# 1) 创建VPC Link v2（REST与HTTP共用，apigatewayv2 API）
LINK_ID=$(aws apigatewayv2 create-vpc-link \
  --name orders-vpclink \
  --subnet-ids subnet-aaaa subnet-bbbb \
  --security-group-ids sg-12345678 \
  --query 'VpcLinkId' --output text)

# 2) REST API：ALB ARN放入integration-target，uri用于Host和SNI
aws apigateway put-integration \
  --rest-api-id a1b2c3d4e5 \
  --resource-id aaa000 \
  --http-method GET \
  --type HTTP_PROXY \
  --integration-http-method GET \
  --connection-type VPC_LINK \
  --connection-id "$LINK_ID" \
  --integration-target 'arn:aws:elasticloadbalancing:ap-northeast-2:111122223333:loadbalancer/app/orders/1234567891011' \
  --uri 'https://orders.internal.example.com:443'

# 3) HTTP API：ALB监听器ARN放入integration-uri
aws apigatewayv2 create-integration \
  --api-id abcdef \
  --integration-type HTTP_PROXY \
  --integration-method GET \
  --connection-type VPC_LINK \
  --connection-id "$LINK_ID" \
  --payload-format-version 1.0 \
  --integration-uri 'arn:aws:elasticloadbalancing:ap-northeast-2:111122223333:listener/app/orders/1234567891011/0467ef3c8400ae65'
```

私有集成默认使用HTTP协议。要使用HTTPS，REST API在`uri`中放入安全服务器名（`https://...`），HTTP API则指定相应的TLS配置。HTTP API的私有集成会在发往后端的路径前**加上阶段名**（如`test/route-path`）。如果后端不接受阶段名，就用参数映射把请求路径覆盖为`$request.path`。REST API如果还在用VPC Link v1，可以在控制台或用`update-integration`把connection ID换成v2 ID，然后重新部署。

```mermaid
flowchart TB
  A["Client outside VPC"] --> B["REST or HTTP API"]
  B --> C["Private integration<br/>HTTP_PROXY + VPC_LINK"]
  C --> D["VPC Link v2<br/>ENIs in chosen subnets"]
  D --> E["Internal ALB<br/>ECS or EKS service"]
  D --> F["Network Load Balancer"]
  D --> G["Cloud Map service<br/>HTTP API only"]
  B -.->|"60 days no traffic"| H["INACTIVE<br/>ENIs deleted"]
  H -.->|"minutes to reprovision"| D
```

## 4. 限流、配额与超时 — 令牌桶、29秒、响应流式传输

### 4.1 限流分四层生效

API Gateway用令牌桶算法限制请求，超出时返回`429 Too Many Requests`。官方文档明确指出，限流和配额是**尽力而为的目标值**，并非有保证的上限。生效顺序从最细范围到最宽范围。

1. Usage Plan中配置的按客户端、按方法限流（以API密钥为标识）
2. 阶段上配置的按方法限流
3. 账户级、区域级限流
4. AWS区域级上限（客户不可更改）

| 层级 | 默认值 | 可调整 |
|---|---|---|
| 账户每区域（HTTP、REST、WebSocket、回调合计） | **10,000 RPS**，令牌桶最大**5,000** | 可通过Service Quotas申请提升 |
| 突发容量 | 5,000（AWS按RPS配额设定） | **客户不能申请调整** |
| 13个较小区域 | 2,500 RPS，突发1,250 | 可申请提升 |
| 阶段与方法 | 配置值（不超过账户上限） | 可 |
| Usage Plan按客户端 | 配置值（不超过账户上限） | 可 |

默认2,500 RPS、突发1,250的区域为开普敦、米兰、雅加达、UAE、海得拉巴、墨尔本、西班牙、苏黎世、特拉维夫、卡尔加里、马来西亚、泰国和墨西哥中部。文档还提到，集成超时提升到29秒以上的API，其账户级限流可提升幅度可能小于超时短、负载小的API。

### 4.2 Usage Plan与API密钥 — REST API的差异化能力

HTTP API没有这些功能。Usage Plan可以按API密钥分别设置**限流（rate与burst）**和**配额（日、周、月）**，用于给不同等级客户划分额度。相关配额为：每账户每区域API密钥10,000个、Usage Plan 300个、每个密钥可关联10个Usage Plan、每阶段的方法级限流设置20个。

```bash
aws apigateway create-usage-plan --name partner-gold \
  --throttle burstLimit=200,rateLimit=100 \
  --quota limit=500000,period=MONTH --api-stages apiId=a1b2c3d4e5,stage=prod

aws apigateway create-api-key --name partner-a --enabled
aws apigateway create-usage-plan-key --usage-plan-id <plan-id> \
  --key-id <key-id> --key-type API_KEY
```

密钥泄露后可以禁用或调整套餐，但密钥只是**额度标识，不是认证手段**。认证要另用JWT或Lambda Authorizer。

### 4.3 超时与负载限制

| 项目 | REST API | HTTP API |
|---|---|---|
| 负载上限 | 10 MB（不可调整） | 10 MB（不可调整） |
| 集成超时 | 50 ms至**29秒**（默认29秒） | **固定30秒** |
| 超时提升 | Regional与Private可，Edge不可 | 不可 |
| 请求头大小 | 合计20,480字节（private API为8,000） | 请求行加请求头10,240字节 |
| 空闲连接超时 | 310秒 | — |
| 可缓存响应大小 | 1 MB（压缩后） | — |

Regional和Private REST API的集成超时可以通过Service Quotas提高，但**可能需要降低区域级限流配额**。Edge-optimized REST API在29秒断开。Lambda代理集成中，即使Lambda运行了30秒，网关在29秒先放弃时客户端看到的仍是504。

### 4.4 响应流式传输 — 绕过29秒与10 MB的方法

2025年11月19日推出的响应流式传输，只要把集成的响应传输模式改为`STREAM`就会启用（默认是`BUFFERED`）。

| 项目 | `BUFFERED`（默认） | `STREAM` |
|---|---|---|
| 支持的API | 所有API | **仅REST API** |
| 集成类型 | 全部 | `HTTP_PROXY`、`AWS_PROXY`（含Lambda代理、私有HTTP代理） |
| 最长持续时间 | 29秒 | **最长15分钟** |
| 空闲超时 | — | Regional与Private **5分钟**，Edge **30秒** |
| 响应大小 | 10 MB | 可超过10 MB，但**超过前10 MB后限速2 MB/s** |
| 阶段缓存 | 支持 | **不支持** |
| 内容编码、VTL响应转换 | 支持 | **不支持**（在集成中自行压缩） |
| 请求流式传输 | — | 不支持 |
| 二进制响应 | 需配置binaryMediaTypes | 无需配置 |
| 计费 | 每次请求 | 响应大小**按10 MB向上取整** |

适合三种场景：生成式AI聊天机器人的令牌流式输出（改善TTFB）、通过SSE报告进度的长时间任务，以及不使用S3预签名URL直接下发大图片、视频或音频。注意Edge-optimized端点的空闲超时为30秒，流安静30秒就会被切断；这时应改用Regional REST API，或在Regional API前放CloudFront并延长源站响应超时。

改为`STREAM`后，原先自定义的集成超时值会被移除，默认按最长5分钟流式传输。要更长就用`timeoutInMillis`重新设置，最大900000（15分钟）。响应流式传输不能与需要缓冲整个响应的功能同时使用（终端节点缓存、内容编码、VTL响应转换）。另外要记住：客户端或Lambda连接因超时关闭后，**Lambda函数可能仍在运行**；HTTP代理集成在收全后端响应头之前不会发送状态码和响应头。

```bash
# 将响应传输模式切换为STREAM（需要重新部署）
aws apigateway update-integration \
  --rest-api-id a1b2c3d4e5 \
  --resource-id aaa111 \
  --http-method GET \
  --patch-operations "op='replace',path='/responseTransferMode',value=STREAM"

# Lambda代理还需把URI改为流式调用路径
# arn:aws:apigateway:ap-northeast-2:lambda:path/2021-11-15/functions/<function-arn>/response-streaming-invocations
```

```mermaid
flowchart TB
  A["Request arrives"] --> B["1. Usage plan throttle<br/>per client and method"]
  B --> C["2. Stage method throttle"]
  C --> D["3. Account bucket<br/>10,000 RPS, burst 5,000"]
  D -->|"No token"| E["429 Too Many Requests"]
  D -->|"Token granted"| F{"Over 29 s<br/>or over 10 MB?"}
  F -->|"No"| G["BUFFERED<br/>29 s timeout, 10 MB"]
  F -->|"Yes"| H["STREAM mode<br/>up to 15 min"]
```

## 5. 运维与安全 — 日志、缓存、WAF、TLS策略、API Portal、MCP

### 5.1 日志与指标

REST API支持访问日志（CloudWatch Logs与Firehose）、执行日志和X-Ray追踪；HTTP API只支持访问日志（CloudWatch Logs）和指标。开启执行日志后，JWT Authorizer会为每个请求记录**不含原始令牌的声明摘要**。数据跟踪日志会遮蔽`Authorization`请求头，但**不会遮蔽自定义请求头**，所以如果API从`X-Token`之类的请求头读取令牌，最好关闭数据跟踪。

| 指标 | REST API | HTTP API | 含义 |
|---|---|---|---|
| `Count` | 支持 | 支持 | 请求数 |
| `4XXError`、`5XXError` | 支持 | `4xx`、`5xx` | 网关与集成错误 |
| `Latency`、`IntegrationLatency` | 支持 | 支持 | 端到端延迟与后端延迟 |
| `CacheHitCount`、`CacheMissCount` | 支持 | 无 | 阶段缓存命中 |

详细指标（`DetailedMetricsEnabled`）会产生额外费用，建议先用阶段级指标，只对需要的阶段开启。

### 5.2 REST API缓存 — 默认TTL 300秒、1 MB上限

缓存按阶段配置。默认TTL为**300秒**，最大3600秒，`0`表示关闭。开启后**默认只缓存GET方法**，其他方法需要通过方法覆盖单独开启。可缓存的响应为**压缩后1 MB**以内；创建或删除缓存约需4分钟，修改缓存规格会清空全部缓存数据。命中情况用`CacheHitCount`、`CacheMissCount`确认，不能依据CloudFront的`X-Cache`响应头。缓存键可包含请求头、查询字符串和路径参数；如果不把`Authorization`纳入键，不同用户的响应可能混在一起。

### 5.3 WAF、资源策略、双向TLS

- **AWS WAF**直接关联到REST API阶段。HTTP API不直接支持WAF，需要在前方放CloudFront并在那里应用WAF。
- **资源策略**仅REST API可用，可按VPC终端节点、源IP或账户限制调用。
- **双向TLS（mTLS）**REST与HTTP API都支持，信任库最多放1,000张证书（合计1 MB）。

### 5.4 自定义域名、路由规则、TLS策略

从2025年6月3日起，REST API自定义域名支持**路由规则**：按请求头（`version: v1`）与基础路径（`/users`）组合把请求送到指定阶段，无需API映射即可做版本切换和A/B测试。路由规则先于API映射评估，每个域名可设50条（可提升）。HTTP与WebSocket API不能作为路由规则的目标，同时混有REST和HTTP API映射的域名不能使用路由规则。双栈（IPv4与IPv6）从2025年3月28日起同时支持API与自定义域名。

TLS要先看默认策略。新建REST API的默认安全策略，Regional与Edge仍是**`TLS_1_0`**，Private API为`TLS_1_2`，自定义域名为`TLS_1_2`。2025年11月19日新增的增强策略名称以`SecurityPolicy_`开头。

| 策略示例 | 最低TLS | 特点 |
|---|---|---|
| `SecurityPolicy_TLS13_1_3_2025_09` | TLS 1.3 | 拒绝TLS 1.2与1.0，仅TLS 1.3 |
| `SecurityPolicy_TLS13_1_3_FIPS_2025_09` | TLS 1.3 | FIPS 140验证模块 |
| `SecurityPolicy_TLS13_1_2_PFS_PQ_2025_09` | TLS 1.2 | 完全前向保密（PFS）加抗量子混合密钥交换 |
| `SecurityPolicy_TLS13_1_2_FIPS_PFS_PQ_2025_09` | TLS 1.2 | FIPS、PFS与PQ |
| `SecurityPolicy_TLS13_1_2_2021_06` | TLS 1.2 | 较早的增强策略 |

使用`SecurityPolicy_`策略时必须同时指定**终端节点访问模式**。`STRICT`会检查请求是否来自同一终端节点类型（Regional与Private校验SNI主机匹配，Edge遵循CloudFront的域名前置防护）。策略变更约需15分钟，且不能从`TLS_1_0`直接改为`TLS_1_2`。HTTP与WebSocket API只支持`TLS_1_2`，API Gateway的出站连接也只支持TLS 1.2。

### 5.5 API Portal与API Gateway Portals — 名称相近的两个产品

| 项目 | API Gateway Portals（2025-11-19） | API Portal（2026-11-23） |
|---|---|---|
| 目的 | 把自己的API发布为客户开发者门户 | 自动发现、评估并文档化账户或组织内的API |
| 对象 | 在API Gateway上构建的产品 | REST API、ALB、CloudFront |
| 发现 | 无（手工组装） | 基于配置与流量日志，从shadow API提升为managed |
| 安全态势 | 无 | 认证、请求验证、限流、TLS、WAF检查发现 |
| AI端点识别 | 无 | 识别MCP、A2A、LLM后端端点 |
| 不包含 | — | HTTP与WebSocket API不会被发现 |
| 价格 | 每月`$125`（含10个PortalProduct，每个40个端点），追加产品`$12.50` | 发现每月`$40`（含400个）加每个`$0.10`；文档门户每月`$125`（含400个）加每个`$0.30` |

API Portal在包括首尔在内的30多个区域可用。首次启用后最多需24小时才会填满清单，已删除或停用的API约30天后从列表移除。`ANY`方法和`{proxy+}`路径不会仅凭配置被发现，只有出现真实流量后才能看到具体方法和路径。两个产品相互独立：在既有API Gateway Portal中发布的API不会自动成为API Portal的managed API。

### 5.6 把REST API变成MCP工具 — Bedrock AgentCore Gateway目标

从2025年12月2日起，可以把REST API的阶段注册为Amazon Bedrock AgentCore Gateway的目标。AgentCore Gateway把MCP请求翻译成HTTP请求，智能体用`tools/list`获取文档，用`tools/call`调用实际API。限制如下。

- **只支持公有REST API**，且不能禁用默认终端节点。
- 每个方法都需要有`operationName`，或在注册目标时创建名称覆盖（该名称即工具名）。
- 出站认证只能是`API_KEY`、`NO_AUTH`或`GATEWAY_IAM_ROLE`。
- **由Cognito用户池或Lambda Authorizer保护的API，MCP客户端无法访问。**
- API与AgentCore Gateway必须在同一账户和同一区域。

## 6. 故障排查表与检查清单

### 6.1 诊断命令

```bash
# 测试Authorizer（会跳过方法作用域）
aws apigateway test-invoke-authorizer --rest-api-id a1b2c3d4e5 \
  --authorizer-id <authorizer-id> --headers Authorization="Bearer <token>"

# 清空Lambda Authorizer缓存
aws apigateway flush-stage-authorizers-cache --rest-api-id a1b2c3d4e5 --stage-name prod

# 查看VPC Link状态（INACTIVE或AVAILABLE）
aws apigatewayv2 get-vpc-link --vpc-link-id <vpc-link-id> --query 'VpcLinkStatus'

# 查看账户限流设置
aws apigateway get-account --query 'throttleSettings'

# 查询4XX与集成延迟指标
aws cloudwatch get-metric-statistics --namespace AWS/ApiGateway \
  --metric-name IntegrationLatency --dimensions Name=ApiName,Value=orders \
  --start-time 2026-12-31T00:00:00Z --end-time 2026-12-31T01:00:00Z \
  --period 60 --statistics p95
```

### 6.2 按症状排查

| 症状 | 原因 | 处理 |
|---|---|---|
| 只有调用其他路径时返回403“not authorized to access this resource” | Lambda Authorizer缓存中只有首次请求ARN的策略 | 返回通配符`*/*`策略、分离缓存键，或执行`flush-stage-authorizers-cache` |
| Authorizer创建或更新失败 | 颁发者的discovery文档公网不可达 | 通过公网HTTPS暴露`/.well-known/openid-configuration`和JWKS |
| 所有令牌都返回401 | `issuer`设置与`iss`末尾斜杠不一致 | 解码令牌并原样复制`iss` |
| 新签发的令牌间歇性401 | 客户端与网关时钟差超过60秒 | 用NTP同步时钟 |
| 密钥轮换后401 | 缺少`kid`、`defaultAlgorithms`缺算法、旧密钥删除过早 | 带上`kid`、补充算法、旧密钥保留到令牌过期 |
| 有效令牌却返回403 | `scope`或`scp`缺少方法作用域、附加声明不匹配（大小写） | 解码令牌检查作用域与声明；`roles`声明另行处理 |
| 已吊销的令牌仍能通过 | JWT Authorizer不做吊销检查 | 缩短访问令牌寿命，必要时改用Lambda Authorizer |
| 间歇性429 | 超过账户10,000 RPS或5,000突发，或阶段、Usage Plan上限 | 指数退避加抖动、Service Quotas提升、拆分按客户端限额 |
| 约29秒时504 | 集成超过29秒 | 提升Regional或Private超时，或改用异步、响应流式传输 |
| 413或响应被截断 | 10 MB负载上限 | 使用S3预签名URL，或REST响应流式传输 |
| 流在30秒被切断 | Edge-optimized空闲超时为30秒 | 改用Regional REST API，或延长CloudFront响应超时 |
| 长时间空闲后私有集成503、504 | VPC Link变为`INACTIVE`且ENI被删除 | 等几分钟重新调配，并设置状态告警 |
| 私有集成持续503 | 跨账户资源、安全组或NACL阻断、子网不在支持的可用区 | 确认同账户，检查安全组入站与子网可用区 |
| HTTP API私有集成路径多了阶段名 | HTTP API会携带阶段前缀转发 | 在参数映射中把请求路径覆盖为`$request.path` |
| 开启缓存但命中为0 | 不是GET、TTL为0、键参数或认证头、响应超过1 MB | 检查方法覆盖，重新设计TTL与缓存键 |
| 无法给HTTP API关联WAF规则 | HTTP API不支持WAF | 在前方放CloudFront，把WAF关联到CloudFront |

### 6.3 12项实践检查清单

1. **是否根据需求决定了API类型** — 需要API密钥、WAF、缓存或私有终端节点就选REST，否则选HTTP API。
2. **是否计算了计量单位** — HTTP API按512 KB，REST响应流式传输按10 MB向上取整。
3. **只需验证令牌时是否用了JWT Authorizer** — 只有需要自定义逻辑时才用Lambda Authorizer。
4. **是否确认了JWT设置** — issuer、audience、允许算法、`kid`、60秒时钟偏差、JWKS缓存1小时。
5. **即使是private API，OIDC discovery能否从公网访问。**
6. **开启Lambda Authorizer缓存时，策略是否为`*/*`通配符。**
7. **是否事先确定了VPC Link v2的子网与安全组** — 创建后不可修改。
8. **是否为VPC Link的`INACTIVE`（60天无流量）设置告警。**
9. **对超过29秒或10 MB的路径，是否设计了响应流式传输或异步模式。**
10. **是否把限流拆成账户上限与按客户端上限** — 突发容量不能申请提升。
11. **是否把REST API的默认TLS策略（`TLS_1_0`）改成增强策略** — 同时设置终端节点访问模式。
12. **是否配置了日志、指标与告警（4XX、5XX、IntegrationLatency、VpcLink状态）。**

### 6.4 结语

API Gateway的多数决策，关键不在“有没有这个功能”，而在“哪个API类型支持这个功能”。JWT Authorizer现在也能用于REST API，ALB私有集成借助VPC Link v2去掉了NLB，响应流式传输打开了29秒与10 MB的墙壁。但这些功能各自都带来了一项价格、限制和缓存陷阱。Lambda冷启动与RDS Proxy设计可参阅[Lambda冷启动、并发与RDS Proxy设计](/zh/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/)，CloudFront缓存键与OAC可参阅[CloudFront实战设计](/zh/posts/aws-cloudfront-caching-oac-edge-functions-design/)，VPC内外的网络费用可参阅[VPC、NAT Gateway与PrivateLink设计](/zh/posts/aws-vpc-nat-gateway-privatelink-networking-design/)，授权策略的分层评估可参阅[IAM最小权限与STS设计](/zh/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)，令牌刷新设计可参阅[JWT刷新令牌设计](/zh/posts/jwt-refresh-token-design/)。API前端的计算层与[ECS Fargate架构设计](/zh/posts/aws-ecs-fargate-architecture-deployment-scaling-design/)、限流设计看[API限流设计](/zh/posts/api-rate-limiting-design/)、流式连接选择看[SSE与WebSocket对比](/zh/posts/sse-vs-websocket-realtime-design/)会更连贯。
