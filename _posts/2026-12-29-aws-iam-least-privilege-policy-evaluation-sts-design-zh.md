---
layout: post
title: "AWS IAM安全实战设计：策略顺序、SCP/RCP、Boundary与STS、Outbound Federation"
summary: "AWS IAM最小权限不是一份策略，而是一叠策略的评估结果。本文按官方文档梳理评估顺序、SCP/RCP、Permission Boundary、STS AssumeRole与新的Outbound Federation。"
image: /img/og/aws-iam-least-privilege-policy-evaluation-sts-design-zh.png
image_alt: "AWS IAM安全实战设计：策略顺序、SCP/RCP、Boundary与STS、Outbound Federation"
category: 开发
lang: zh
ref: aws-iam-least-privilege-policy-evaluation-sts-design
permalink: /zh/posts/aws-iam-least-privilege-policy-evaluation-sts-design/
---

<dl class="facts">
  <div><dt>AssumeRole 上限</dt><dd class="long">12<small>小时</small></dd></div>
  <div><dt>角色链</dt><dd class="long">1<small>小时</small></dd></div>
  <div><dt>出站 JWT</dt><dd class="long">300<small>秒</small></dd></div>
  <div><dt>检查清单</dt><dd class="long">12<small>项</small></dd></div>
</dl>

`AccessDenied`往往不是出现在写错策略的时候，而是出现在你相信策略写对了的时候。给一个角色挂上`AdministratorAccess`，当下一切正常；可一旦这个角色的访问密钥或会话泄露，整个账户就一起打开。反过来，把最小权限收得太紧，部署流水线会停下来，几天之内又会有人把`*`加回去。最小权限不是“写一份短策略”，而是**理解多层策略如何叠加、在哪里被拒绝的设计工作**。

过去一年，AWS IAM的外围边界也变化不小。2025年11月19日，AWS发布了**IAM outbound identity federation**（`sts:GetWebIdentityToken`），让工作负载无需长期访问密钥即可向外部服务认证；2026年11月9日，同一套令牌又被扩展到商用、中国、GovCloud与欧洲主权云分区的跨分区互通。本文依据2026年12月的官方文档，按实际工作的顺序梳理策略评估顺序、SCP与RCP、Permission Boundary与Session Policy、STS AssumeRole、Outbound Federation，以及IAM Access Analyzer。

1. 策略评估逻辑——不是一份策略，而是多层叠加
2. AWS Organizations的SCP与RCP——主体上限与资源上限
3. Permission Boundary与Session Policy——只设上限、不授予权限
4. STS AssumeRole与跨账户安全——有效期、角色链与confused deputy
5. Outbound Identity Federation——摆脱长期访问密钥的新路径
6. IAM Access Analyzer、检查命令、故障排查与12项检查清单

## 1. 策略评估逻辑——不是一份策略，而是多层叠加

### 1.1 评估顺序的七个步骤

请求到达后，AWS会把适用于该请求上下文的全部策略一次性展开，并按固定顺序检查。起点是**隐式拒绝（implicit deny）**：除账户根用户外，没有任何策略给出Allow时默认拒绝；只要任一策略命中**显式拒绝（explicit deny）**，最终决定当场就是拒绝。比起背顺序，更重要的是分清每一层是**授予权限**还是**只设上限**。

| 顺序 | 检查的策略 | 作用 | 未通过时 |
|---|---|---|---|
| 1 | 显式拒绝 | SCP、RCP、资源策略、身份策略、Boundary、Session Policy中所有`Deny`语句 | 立即拒绝 |
| 2 | Organizations RCP | 资源所在账户所挂RCP的`Allow`（默认`RCPFullAWSAccess`） | 隐式拒绝 |
| 3 | Organizations SCP | 主体账户所挂SCP的`Allow`（默认`FullAWSAccess`） | 隐式拒绝 |
| 4 | 资源策略 | 资源自身策略的`Allow`；同账户下按主体类型可能单独放行 | 继续 |
| 5 | 身份策略 | 用户、组、角色所挂策略的`Allow` | 隐式拒绝 |
| 6 | Permission Boundary | 实体所挂边界策略的`Allow` | 隐式拒绝 |
| 7 | Session Policy | AssumeRole等传入的会话策略的`Allow`（未传则放行） | 隐式拒绝 |

```mermaid
flowchart TB
  A["请求"] --> B{"存在显式 Deny？"}
  B -->|"是"| D["拒绝"]
  B -->|"否"| C{"RCP、SCP 允许？"}
  C -->|"否"| D
  C -->|"是"| E{"资源策略直接允许<br/>会话 ARN？"}
  E -->|"是（同账户）"| G["允许"]
  E -->|"否"| F{"身份策略、Boundary、<br/>会话策略都允许？"}
  F -->|"是"| G
  F -->|"否"| D
```

SCP和RCP是**上限策略**，本身不授予任何权限。所以启用时，`FullAWSAccess`和`RCPFullAWSAccess`会自动挂到根、每个OU和每个账户，让既有权限原样通过；只有管理员再加`Deny`语句时行为才会变化。真正**授予权限**的只有身份策略和资源策略。“允许必须通过每一道关口，拒绝在任何一处都赢”，就是整张表的概括。IAM策略之外的应用内授权模型见[Authorization 实战设计](/zh/posts/authorization-rbac-abac-rebac-design/)，两层一起设计时可以对照阅读。

### 1.2 同账户是并集，跨账户要两边都允许

在同一账户内，如果没有SCP、RCP、Boundary和Session Policy，权限就是**身份策略与资源策略的并集**：任意一边有Allow即可。但有两个例外要记住：**IAM角色的信任策略和KMS密钥策略**必须显式允许主体，而且通常调用方的身份策略也要允许对应API。不同服务的要求略有差异，设计资源策略时先看该服务的文档。

跨账户请求会评估两次。调用方账户（信任方）检查身份策略及其上限策略；资源账户（被信任方）检查资源策略与RCP。**两边都返回Allow**才最终放行。所以“桶策略明明加了，对方怎么还是403”有一半是因为调用方账户的身份策略没有允许`s3:GetObject`。

| 情形 | 允许条件 | 典型例外与陷阱 |
|---|---|---|
| 同账户 | 身份策略 ∪ 资源策略，任一边允许即可 | 角色信任策略、KMS密钥策略需要显式Allow |
| 同账户 + 资源策略 | 直接点名会话ARN或用户ARN时，身份策略、Boundary、Session Policy的隐式拒绝不影响结果 | 点名角色ARN或以通配符匹配`aws:PrincipalArn`时，仍受Boundary与Session Policy限制 |
| 跨账户 | 调用方账户与资源账户各自都Allow | 各账户的SCP、RCP、Boundary、Session Policy分别生效 |

下面的策略用`AllowAllS3Read`允许读取整个桶，同时第二条语句显式拒绝对`contracts/*`的非MFA访问。Allow再宽，一条Deny也会压过它。

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowAllS3Read",
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:ListBucket"],
      "Resource": ["arn:aws:s3:::example-data", "arn:aws:s3:::example-data/*"]
    },
    {
      "Sid": "DenyContractsWithoutMfa",
      "Effect": "Deny",
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::example-data/contracts/*",
      "Condition": {
        "BoolIfExists": { "aws:MultiFactorAuthPresent": "false" }
      }
    }
  ]
}
```

### 1.3 资源策略里一个ARN的差别

即使在同一账户内，资源策略的`Principal`写什么，也决定了Permission Boundary和Session Policy能否限制它。出发点是：用角色调用API时，请求主体不是角色ARN（`arn:aws:iam::111122223333:role/AppReader`），而是**角色会话ARN**（`arn:aws:sts::111122223333:assumed-role/AppReader/release-1`）。

- 资源策略允许**角色ARN**时，Boundary或Session Policy的隐式拒绝仍然限制该授权。无论把角色ARN写在`Principal`里，还是用`aws:PrincipalArn`条件键指出，规则相同。
- 资源策略直接允许**会话ARN**时，该授权不受身份策略、Boundary、Session Policy隐式拒绝的影响，可以直接走到最终允许。AWS STS联合用户会话和IAM用户ARN遵循同样的规则。
- 若`Principal`为`*`并用**通配符**匹配`aws:PrincipalArn`，Boundary和Session Policy不会限制该授权。不过身份策略里若有显式`Deny`，仍然拒绝。

这个差别正是安全评审里“明明挂了Boundary，为什么还能访问”的常见原因。需要用Boundary挡住的资源，别让资源策略直接点名会话ARN，尽量用角色ARN加条件键收窄，而不是整账户。

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowRoleArnBoundaryStillApplies",
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::111122223333:role/AppReader" },
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::example-data/*"
    }
  ]
}
```

如果把上面`Principal`改成`arn:aws:sts::111122223333:assumed-role/AppReader/release-1`，Boundary和Session Policy就失效了，所以跨账户共享的桶更要盯紧这一行。

### 1.4 策略大小与配额——先知道的设计边界

把策略切细的设计会撞上大小上限。下面既有可申请提升的配额，也有不可调整的固定字符上限，要分开记。

| 项目 | 默认值 | 最大值 |
|---|---|---|
| 单个客户托管策略 | 6,144字符 | 不可提升（不计空白） |
| 内联策略合计（角色 / 用户 / 组） | 10,240 / 2,048 / 5,120字符 | 不可提升 |
| 角色信任策略长度 | 2,048字符 | 8,192字符 |
| 每个角色的托管策略数 | 20 | 25 |
| 每个用户的托管策略数 | 10 | 20 |
| 每个托管策略的版本数 | 5 | 不可提升 |
| 每账户角色数 | 1,000 | 10,000 |

特别是角色信任策略默认的2,048字符，列上几十个账户ARN很快就会占满。所以用`aws:PrincipalOrgID`这类条件键表达组织边界，比罗列账户ID更稳。

### 1.5 手动验证评估结果

出现`AccessDenied`时，CloudTrail的`errorMessage`会用一句话说明卡在哪一步。比如“because no identity-based policy allows the iam:CreateRole action”表示身份策略没有Allow；“with an explicit deny in a service control policy”指向SCP的Deny；“explicit deny in a permissions boundary”和“explicit deny in a session policy”分别点出Boundary和Session Policy。跨账户时“because no resource-based policy allows the ...”也很常见。读懂这一句，原因就缩小了一半。

```bash
# 模拟某角色能否对指定资源执行该操作
aws iam simulate-principal-policy \
  --policy-source-arn arn:aws:iam::111122223333:role/AppReader \
  --action-names s3:GetObject \
  --resource-arns arn:aws:s3:::example-data/report.csv \
  --context-entries ContextKeyName=aws:MultiFactorAuthPresent,ContextKeyValues=true,ContextKeyType=boolean

# 解码STS返回的编码AuthorizationError消息
aws sts decode-authorization-message --encoded-message "<EncodedMessage>"
```

策略模拟器会评估身份策略、Boundary、Session Policy、你传入的资源策略以及**SCP**。但它**尚不支持RCP**，并且在VPC终端节点策略、角色链、同一资源挂多个资源策略等高级配置下，结果可能与实际不同。模拟器与线上不一致的典型场景就是RCP和角色链。

## 2. AWS Organizations的SCP与RCP——主体上限与资源上限

### 2.1 SCP的基本行为

SCP是对成员账户内IAM用户和角色，也就是**主体**施加最大权限上限的Organizations策略。SCP本身不授予任何权限。要记住五条规则。

- 启用SCP后，`FullAWSAccess`托管策略会自动挂到根、OU和账户。允许需要从根经OU到账户的**每一层都有显式Allow**，拒绝只需要路径上**任意一层有Deny**。
- 移除`FullAWSAccess`又不换成别的策略，下面账户的所有请求都会失败。
- SCP不影响**管理账户**的用户和角色。它对被指定为委派管理员的成员账户生效，这也是不要把工作负载资源放在管理账户的重要原因。
- **服务关联角色**不受SCP约束。
- SCP不直接限制资源策略本身。组织外账户主体进入我方资源的路径，由RCP而不是SCP来管。

### 2.2 RCP——2024年11月13日GA，仅限拒绝

RCP（Resource Control Policy）于2024年11月13日推出，对成员账户的**资源**施加最大权限上限。发布时支持S3、STS、KMS、SQS、Secrets Manager五种服务，此后陆续加入ECR、OpenSearch Serverless、CloudWatch Logs、Cognito，以及2026年2月12日新增的DynamoDB等；2026年12月的文档列表已包含80多个服务前缀。Lambda、RDS、API Gateway等服务暂不支持RCP，设计数据边界前要先确认支持情况。

- RCP以**资源为基准**评估，不论请求主体在组织内外，哪怕是根用户。服务关联角色的调用和管理账户中的资源不受影响。
- 自建RCP的`Effect`只能是`Deny`；唯一允许`Allow`的是自动挂载且无法分离的`RCPFullAWSAccess`。
- RCP的`Principal`只能写`*`，主体通过条件键收窄。
- 配额：单个RCP 5,120字符，根、OU、账户最多挂5个，整个组织最多创建1,000个。

| 项目 | SCP | RCP |
|---|---|---|
| 对象 | 主体（IAM用户、角色） | 资源 |
| 挂载位置 | 根、OU、账户 | 根、OU、账户 |
| 默认策略 | `FullAWSAccess` | `RCPFullAWSAccess` |
| Allow语句 | 可用作允许列表 | 除`RCPFullAWSAccess`外不可用（仅拒绝） |
| 管理账户 | 对主体无影响 | 对管理账户的资源无影响 |
| 服务关联角色 | 例外 | 例外 |
| 服务范围 | 全部AWS服务 | 仅RCP支持的服务 |

### 2.3 用条件键构建数据边界

SCP与RCP的价值在与全局条件键结合时最明显。“组织外主体进不来我的资源”（身份边界）、“我的主体出不去组织外资源”（资源边界）、“只在预期网络之间往来”（网络边界），用一两份策略就能表达。

| 边界（策略） | 目标 | 主要条件键 |
|---|---|---|
| 身份边界 · RCP | 阻断组织外主体访问我的资源 | `aws:PrincipalOrgID`, `aws:PrincipalOrgPaths`, `aws:PrincipalAccount`, `aws:SourceAccount`, `aws:SourceOrgID` |
| 资源边界 · SCP | 阻断我的主体访问组织外资源 | `aws:ResourceOrgID`, `aws:ResourceOrgPaths`, `aws:ResourceAccount` |
| 网络边界 · SCP、RCP | 只允许预期网络访问 | `aws:SourceIp`, `aws:SourceVpc`, `aws:SourceVpce`, `aws:ViaAWSService` |

下面的RCP拒绝没有组织ID的主体访问S3，并且只在`aws:PrincipalIsAWSService`为`false`时拒绝，从而放行AWS服务主体（例如CloudTrail向桶写日志的调用）。漏掉这个例外，挂上组织级RCP的那天日志投递可能悄悄停掉。

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "DenyNonOrgPrincipalsToS3",
      "Effect": "Deny",
      "Principal": "*",
      "Action": "s3:*",
      "Resource": "*",
      "Condition": {
        "StringNotEquals": { "aws:PrincipalOrgID": "o-abc1234567" },
        "Bool": { "aws:PrincipalIsAWSService": "false" }
      }
    }
  ]
}
```

反方向用SCP来挡。下面语句拒绝主体访问组织外账户的S3、DynamoDB、SQS资源。用`${aws:PrincipalOrgID}`这样的策略变量直接比较请求主体的组织ID，组织ID只需在一处维护。

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "DenyResourcesOutsideOrg",
      "Effect": "Deny",
      "Action": ["s3:*", "dynamodb:*", "sqs:*"],
      "Resource": "*",
      "Condition": {
        "StringNotEquals": { "aws:ResourceOrgID": "${aws:PrincipalOrgID}" }
      }
    }
  ]
}
```

```mermaid
flowchart TB
  A["请求：账户A<br/>到账户B"] --> B{"存在显式 Deny？"}
  B -->|"是"| X["拒绝"]
  B -->|"否"| C{"B 的 RCP 允许？"}
  C -->|"否"| X
  C -->|"是"| D{"A 的 SCP 允许？"}
  D -->|"否"| X
  D -->|"是"| E{"B 的资源策略允许？"}
  E -->|"否"| X
  E -->|"是"| F{"A 的身份策略允许？"}
  F -->|"否"| X
  F -->|"是"| G["允许"]
```

### 2.4 安全启用RCP与SCP的顺序

1. Organizations必须处于“全部功能”模式，才能启用SCP与RCP。
2. 保留`RCPFullAWSAccess`和`FullAWSAccess`，另建一份`Deny`策略，先挂到**测试OU或测试账户**。
3. 全组织生效前，先用CloudTrail确认拒绝事件，以及服务集成（CloudTrail日志投递、EventBridge、Config等）是否失败。
4. 要做允许列表，RCP用`Deny`加`StringNotLike`表达；SCP则把`FullAWSAccess`换成允许列表策略。
5. 管理账户和服务使用的委派账户不在SCP与RCP覆盖范围内，要单独检查它们的权限。

## 3. Permission Boundary与Session Policy——只设上限、不授予权限

### 3.1 Permission Boundary

Permission Boundary是只能挂给一个IAM用户或角色**一个**的客户托管策略。它与身份策略按**交集**工作，不增加权限，只划定“到此为止”。Boundary本身也是托管策略，必须控制在6,144字符以内。它与资源策略的关系正是1.3节所说的：点名角色ARN的资源策略会被Boundary限制，点名会话ARN的直接授权则不受限制。无论哪种情形，Boundary中的显式`Deny`都有效。

### 3.2 委派式自助创建角色——`iam:PermissionsBoundary`

把创建角色的权限交给团队或CI流水线，总有一天他们会给新建角色挂上`AdministratorAccess`。用`iam:PermissionsBoundary`条件键只放行带指定Boundary的请求，就能在转交创建权限的同时固定最大权限。把角色名收进`/app/`这样的专用路径，并加上一条Deny，拒绝条件不匹配的`DeleteRolePermissionsBoundary`和`PutRolePermissionsBoundary`。`iam:PassRole`则用`iam:PassedToService`限制能接收该角色的AWS服务。

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "CreateRoleOnlyWithBoundary",
      "Effect": "Allow",
      "Action": [
        "iam:CreateRole",
        "iam:AttachRolePolicy",
        "iam:DetachRolePolicy",
        "iam:PutRolePolicy",
        "iam:DeleteRolePolicy"
      ],
      "Resource": "arn:aws:iam::111122223333:role/app/*",
      "Condition": {
        "StringEquals": {
          "iam:PermissionsBoundary": "arn:aws:iam::111122223333:policy/AppDeveloperBoundary"
        }
      }
    },
    {
      "Sid": "DenyBoundaryChange",
      "Effect": "Deny",
      "Action": [
        "iam:DeleteRolePermissionsBoundary",
        "iam:PutRolePermissionsBoundary"
      ],
      "Resource": "arn:aws:iam::111122223333:role/app/*",
      "Condition": {
        "StringNotEquals": {
          "iam:PermissionsBoundary": "arn:aws:iam::111122223333:policy/AppDeveloperBoundary"
        }
      }
    },
    {
      "Sid": "PassRoleOnlyToApprovedServices",
      "Effect": "Allow",
      "Action": "iam:PassRole",
      "Resource": "arn:aws:iam::111122223333:role/app/*",
      "Condition": {
        "StringEquals": {
          "iam:PassedToService": [
            "lambda.amazonaws.com",
            "ecs-tasks.amazonaws.com"
          ]
        }
      }
    }
  ]
}
```

```bash
aws iam create-role \
  --role-name app-payment-worker \
  --path /app/ \
  --assume-role-policy-document file://trust-lambda.json \
  --permissions-boundary arn:aws:iam::111122223333:policy/AppDeveloperBoundary
```

这个模式的好处是：握有最大权限的是**管理Boundary策略的人**，而不是建角色的人。给新角色挂再宽的策略，超出Boundary的操作都会以`AccessDenied`收场。

### 3.3 Session Policy

会话策略是在调用`AssumeRole`等凭据发放API时，通过`Policy`（内联JSON）或`PolicyArns`（托管策略ARN，最多10个）传入的策略。最终会话的权限是角色身份策略与会话策略的**交集**，会话策略无法增加权限。内联与托管策略的明文合计不能超过2,048字符；不传会话策略时使用“全部允许”的默认会话策略，角色的身份策略原样生效。

会话策略适合在长期共用的角色上按任务收窄权限。例如部署角色平时保持较宽，但某次发布使用30分钟的会话，只允许`s3:PutObject`一个操作。

```bash
aws sts assume-role \
  --role-arn arn:aws:iam::111122223333:role/DeployRole \
  --role-session-name release-20261229 \
  --duration-seconds 1800 \
  --policy '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["s3:PutObject"],"Resource":"arn:aws:s3:::artifacts/releases/*"}]}'
```

### 3.4 三种上限的对比

| 项目 | Permission Boundary | Session Policy | SCP |
|---|---|---|---|
| 挂载位置 | IAM用户、角色（每实体1个） | AssumeRole等发放的会话 | Organizations根、OU、账户 |
| 由谁设定 | 账户管理员或IAM委派人 | 申请凭据的主体 | Organizations管理员 |
| 大小与数量 | 托管策略6,144字符 | 内联与托管合计2,048字符，托管最多10个 | 单策略5,120字符，每层最多5个 |
| 授予权限 | 不可（仅上限） | 不可（仅上限） | 不可（仅上限） |
| 资源策略直接允许 | 会话、用户ARN直接允许不受限；角色ARN允许受限 | 相同 | 不直接限制资源策略 |

## 4. STS AssumeRole与跨账户安全

### 4.1 凭据发放API与有效期上限

STS有七种用途不同的凭据发放API。设计最小权限时，先看“谁调用、最长能活多久”。

| API | 调用方 | DurationSeconds范围（默认值） |
|---|---|---|
| `AssumeRole` | IAM用户、角色或联合会话 | 900–43,200秒（不超过角色的`MaxSessionDuration`），默认3,600秒 |
| `AssumeRoleWithSAML` | SAML身份提供方 | 900–43,200秒，默认3,600秒 |
| `AssumeRoleWithWebIdentity` | OIDC身份提供方 | 900–43,200秒，默认3,600秒 |
| `GetFederationToken` | IAM用户（长期密钥） | 900–129,600秒（根用户最多3,600秒），默认43,200秒 |
| `GetSessionToken` | IAM用户（长期密钥） | 900–129,600秒（根用户最多3,600秒），默认43,200秒 |
| `CreateSession`（IAM Roles Anywhere） | 持X.509证书的工作负载 | 900–43,200秒，默认3,600秒 |
| `GetWebIdentityToken`（出站） | IAM主体 | 60–3,600秒，默认300秒 |

角色的`MaxSessionDuration`可设为1到12小时，默认为1小时。请求的`DurationSeconds`超过该值，`AssumeRole`就会失败。

### 4.2 角色链（Role Chaining）的一小时上限

用角色A得到的会话凭据再去`AssumeRole`角色B，就是**角色链**。文档和API里都写着`DurationSeconds`最大43,200秒，但在角色链中**请求值超过3,600秒就会失败**。就算角色的`MaxSessionDuration`设为12小时，链上的会话最多也只有1小时。多账户架构里把角色串成两三级，一小时后悄然断掉，典型原因就在这里。

解法有三种：把跨账户信任做成只信一次，减少链的深度；在链中间加入刷新会话的逻辑；如果是AWS之外的工作负载，就用IAM Roles Anywhere这类不靠角色链的信任路径。会话标签要跨链传递必须标记为`transitive`，而`aws:SourceIdentity`会跨链传递，可在CloudTrail里追踪最初的请求者。

### 4.3 信任策略与confused deputy防护

角色信任策略是决定“谁能担任这个角色”的资源策略。建跨账户角色时，组合以下防护。

- **第三方SaaS（跨账户）用`sts:ExternalId`**：第三方为每个客户发放唯一的ExternalId，信任策略用`StringEquals`要求该值。AWS明确说明不把外部ID当作秘密，所以要和账户ID一起作为条件使用，并先验证不带ExternalId是否能`AssumeRole`。
- **AWS服务主体用`aws:SourceAccount`和`aws:SourceArn`**：当服务代表众多客户访问你的资源时，用条件固定目标账户与资源ARN。在组织内还可以用`aws:SourceOrgID`、`aws:SourceOrgPaths`。
- **组织内跨账户用`aws:PrincipalOrgID`、`aws:PrincipalAccount`**：用组织边界收窄，而不是罗列一长串账户ID。
- **在`Principal`里写账户根（`arn:aws:iam::222233334444:root`）并不代表该账户的所有主体都能自动担任此角色。** 跨账户时，调用方账户的身份策略必须允许`sts:AssumeRole`。

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ThirdPartyWithExternalId",
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::222233334444:root" },
      "Action": "sts:AssumeRole",
      "Condition": {
        "StringEquals": { "sts:ExternalId": "a1b2c3d4-5e6f-7a8b-9c0d-1e2f3a4b5c6d" }
      }
    },
    {
      "Sid": "ServicePrincipalScopedToAccount",
      "Effect": "Allow",
      "Principal": { "Service": "lambda.amazonaws.com" },
      "Action": "sts:AssumeRole",
      "Condition": {
        "StringEquals": { "aws:SourceAccount": "111122223333" },
        "ArnLike": { "aws:SourceArn": "arn:aws:lambda:ap-northeast-2:111122223333:function:reports-*" }
      }
    }
  ]
}
```

```mermaid
sequenceDiagram
  participant W as 工作负载 账户A
  participant STS as AWS STS
  participant B as 角色 账户B
  W->>STS: AssumeRole(RoleArn, ExternalId, 3600)
  STS->>STS: 校验信任策略与ExternalId
  STS-->>W: 临时凭据
  W->>B: 调用资源API
  B-->>W: 跨账户评估后响应
  W->>STS: 链式AssumeRole请求7200
  STS-->>W: 拒绝 — 链上最多3600秒
```

### 4.4 IAM Roles Anywhere——用X.509给外部工作负载发临时凭据

本地服务器、其他云上的工作负载、自建CI Runner，都是很容易放IAM用户访问密钥的地方。IAM Roles Anywhere让这些工作负载用**X.509证书**调用`CreateSession`，换取STS临时凭据。它由信任锚（AWS Private CA或外部CA）、把角色与会话策略绑在一起的配置文件，以及证书吊销列表（CRL）组成；角色信任策略的`Principal`写`rolesanywhere.amazonaws.com`服务主体，并用`aws:SourceArn`、`aws:SourceAccount`限定只有特定信任锚和配置文件能担任。

```bash
aws rolesanywhere create-session \
  --profile-arn arn:aws:rolesanywhere:ap-northeast-2:111122223333:profile/1b2c3d4e-5f60-7a8b-9c0d-1e2f3a4b5c6d \
  --role-arn arn:aws:iam::111122223333:role/OnPremWorkerReadOnly \
  --trust-anchor-arn arn:aws:rolesanywhere:ap-northeast-2:111122223333:trust-anchor/1b2c3d4e-5f60-7a8b-9c0d-1e2f3a4b5c6d \
  --role-session-name onprem-batch-01 \
  --duration-seconds 7200
```

会话时长取`CreateSession`的`durationSeconds`与配置文件的`profileDurationSeconds`中的**较小值**（`min(profileDurationSeconds, createSessionDurationSeconds)`）；请求里省略`durationSeconds`时直接用配置文件的值。范围是900–43,200秒（2024年3月25日起最长12小时），默认3,600秒；算出的值超过角色的`MaxSessionDuration`会报错。实践中通常在本地服务器或容器上挂Roles Anywhere credential helper或AWS SDK插件来使用。

### 4.5 跨账户访问的四个陷阱

- **KMS密钥策略是例外。** 同账户下密钥策略或身份策略任一边有`kms:*`就可能放行，但跨账户要求密钥策略显式允许对方账户的主体，同时调用方账户的身份策略也要允许`kms:Decrypt`等操作。信封加密与密钥策略设计见[密码散列与数据加密实战设计](/zh/posts/data-encryption-argon2id-kms-envelope-design/)。
- **终端节点策略在路径中间。** 如果S3、DynamoDB、KMS通过VPC终端节点访问，终端节点策略也必须允许。终端节点路径与成本设计见[AWS VPC网络与成本优化实战设计](/zh/posts/aws-vpc-nat-gateway-privatelink-networking-design/)。
- **STS终端节点的区域**：AWS账户默认只启用部分区域的STS终端节点。要用其他区域的STS终端节点需在账户设置里启用；`GetWebIdentityToken`则完全不能在STS全球终端节点调用。
- **CI通过OIDC担任角色**：GitHub Actions这类使用OIDC提供方的工作负载，基线做法是在`AssumeRoleWithWebIdentity`信任策略里加`aud`、`sub`条件。信任条件设计可延伸阅读[GitHub Actions CI/CD 实战设计](/zh/posts/github-actions-cicd-security-optimization/)与[OAuth 2.0与OIDC实战设计](/zh/posts/oauth2-oidc-pkce-bff-design/)。

## 5. Outbound Identity Federation——摆脱长期访问密钥的新路径

### 5.1 一次`sts:GetWebIdentityToken`调用完成外部SaaS认证

过去要让外部SaaS（可观测性平台、其他云的存储等）知道AWS工作负载的身份，往往得把API密钥或长期访问密钥放进应用的环境变量。2025年11月19日推出的**IAM outbound identity federation**让AWS STS签发短期JWT来解决这个问题。Lambda函数或ECS任务用自己的角色凭据调用`sts:GetWebIdentityToken`；外部服务从令牌`iss`（账户专属issuer URL，例如`https://abc123-def456.tokens.sts.global.api.aws`）下的`/.well-known/openid-configuration`与`/.well-known/jwks.json`取公钥验签。

功能要按账户先启用：在IAM控制台的账户设置里操作，或用`aws iam enable-outbound-web-identity-federation`；用`aws iam get-outbound-web-identity-federation-info`查看issuer URL和启用状态。主要请求参数和限制如下。

| 项目 | 说明 |
|---|---|
| `Audience`（必填） | 接收方标识，1–10个，写入令牌`aud`声明 |
| `SigningAlgorithm`（必填） | `ES384`（推荐）或`RS256` |
| `DurationSeconds` | 60–3,600秒，默认300秒；不能超过调用会话的剩余有效期 |
| `Tags`（可选） | 最多50个，写入`request_tags`自定义声明 |
| `SubjectMode` | 默认`AWSIdentity`（sub为调用主体ARN）；`OriginIdentity`仅限带TIP上下文的会话 |
| `Scope` | 仅在`OriginIdentity`且audience恰好一个时可用 |
| `TokenType` | 默认`AWSIdentity`；`JWT_SVID`为代理与工作负载身份的预览功能 |

```bash
TOKEN=$(aws sts get-web-identity-token \
  --region us-east-1 \
  --endpoint-url https://sts.us-east-1.amazonaws.com \
  --audience "https://api.example.com" \
  --signing-algorithm ES384 \
  --duration-seconds 300 \
  --tags Key=team,Value=platform Key=environment,Value=prod \
  --query WebIdentityToken --output text)
```

令牌包含标准OIDC声明（`iss`、`aud`、`sub`、`iat`、`exp`、`jti`），以及`https://sts.amazonaws.com/`命名空间下的`aws_account`、`source_region`、`org_id`、`ou_path`、`principal_tags`、`request_tags`、`principal_id`等。外部服务可根据`sub`是否为预期的角色ARN、`aud`是否指向自己、`org_id`是否与组织一致来决定授权。

权限用IAM策略固定。为防止漏写audience的请求，官方文档推荐把`ForAllValues:StringEquals`与`Null: false`搭配。使用`Scope`时除了`sts:GetWebIdentityToken`还需要`sts:SetWebIdentityTokenScope`；带标签时还需要`sts:TagGetWebIdentityToken`。

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowScopedOutboundJwt",
      "Effect": "Allow",
      "Action": ["sts:GetWebIdentityToken", "sts:TagGetWebIdentityToken"],
      "Resource": "*",
      "Condition": {
        "ForAllValues:StringEquals": {
          "sts:IdentityTokenAudience": ["https://api.example.com"]
        },
        "Null": { "sts:IdentityTokenAudience": "false" },
        "NumericLessThanEquals": { "sts:DurationSeconds": 300 },
        "StringEquals": { "sts:SigningAlgorithm": "ES384" }
      }
    }
  ]
}
```

| 条件键与操作 | 用途 |
|---|---|
| `sts:IdentityTokenAudience` | 限定允许的audience列表 |
| `sts:DurationSeconds` | 限制令牌最长有效期（`NumericLessThanEquals`） |
| `sts:SigningAlgorithm` | 固定`ES384`或`RS256` |
| `sts:SubjectMode`、`sts:TokenType` | 限制可选的主体模式或令牌类型 |
| `sts:IdentityTokenScope` | 限制Scope值（多值，`ForAllValues:StringEquals`） |
| `sts:TagGetWebIdentityToken`、`sts:SetWebIdentityTokenScope` | 带标签或Scope请求所需的附加权限 |

运营中常见的坑也列一下。功能未启用会返回`OutboundWebIdentityFederationDisabled`（403）；令牌有效期超过剩余会话会返回`SessionDurationEscalationException`（403）；标签过多导致载荷过大则返回`JWTPayloadSizeExceeded`（400）。签名密钥按账户独立并自动轮换：新密钥的公钥先发布到JWKS再用于签名，旧密钥保留到已签令牌过期。因此外部服务遇到未知`kid`时应立即刷新JWKS。禁用后再启用会给账户分配新密钥，外部服务缓存过期前可能有几小时验签失败。

### 5.2 跨分区互通——2026年11月9日扩展

AWS分区（商用`aws`、中国`aws-cn`、GovCloud`aws-us-gov`、欧洲主权云`aws-eusc`）连IAM实例都是分开的边界，原本无法用`AssumeRole`担任其他分区的角色，也无法在资源策略里写其他分区的主体。从2026年11月9日起，可以用outbound federation令牌跨越这道边界：在源分区用`GetWebIdentityToken`取得JWT，再到目标分区的STS用`AssumeRoleWithWebIdentity`换取临时凭据。

- 目标角色必须在**不同分区**；同分区用原有`AssumeRole`。令牌的audience必须**恰好一个**。
- 目标账户要用源账户的issuer URL创建OIDC身份提供方，并把该audience放进提供方的client ID列表。
- 信任策略在`Principal.Federated`写提供方ARN（`arn:aws-cn:iam::111122223333:oidc-provider/<issuer-host>`），用`issuer-host:sub`、`issuer-host:aud`、`issuer-host:source_region`、`issuer-host:org_id`条件收窄；要限定到EC2实例或Lambda，可用`issuer-host:ec2_source_instance_arn`、`issuer-host:lambda_source_function_arn`。
- 控制键是`aws:FederatedProvider`（提供方或分区）和`aws:CrossPartitionSourceRegion`（签发令牌的源区域）。在RCP、SCP里用显式`Deny`表达允许列表；策略传播后，已签发会话的下一次API调用也会被拦截。
- `aws:CrossPartitionSourceRegion`不会随角色链传递，也不在信任策略评估时出现，因此信任策略用`issuer-host:source_region`条件。

| 分区 | issuer host后缀 |
|---|---|
| `aws` | `tokens.sts.global.api.aws` |
| `aws-us-gov` | `tokens.sts.us-gov.api.aws` |
| `aws-cn` | `tokens.sts.global.api.amazonwebservices.com.cn` |
| `aws-eusc` | `tokens.sts.global.api.amazonwebservices.eu` |

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws-cn:iam::111122223333:oidc-provider/a1d2b0fd-1177-4468-9351-2fEXAMPLE723.tokens.sts.global.api.aws"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "a1d2b0fd-1177-4468-9351-2fEXAMPLE723.tokens.sts.global.api.aws:sub": "arn:aws:iam::123456789012:role/SourceWorkloadRole",
          "a1d2b0fd-1177-4468-9351-2fEXAMPLE723.tokens.sts.global.api.aws:aud": "your-audience",
          "a1d2b0fd-1177-4468-9351-2fEXAMPLE723.tokens.sts.global.api.aws:source_region": "us-east-1"
        }
      }
    }
  ]
}
```

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "EnforceSourcePartitionAllowlist",
      "Effect": "Deny",
      "Principal": "*",
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Resource": "*",
      "Condition": {
        "StringLike": {
          "aws:FederatedProvider": "arn:*:iam::*:oidc-provider/*.tokens.sts.*"
        },
        "StringNotLike": {
          "aws:FederatedProvider": "arn:*:iam::*:oidc-provider/*.tokens.sts.global.api.aws"
        }
      }
    }
  ]
}
```

```bash
# 在源分区（aws）签发令牌
TOKEN=$(aws sts get-web-identity-token --region us-east-1 \
  --endpoint-url https://sts.us-east-1.amazonaws.com \
  --audience "your-audience" --signing-algorithm ES384 --duration-seconds 300 \
  --query WebIdentityToken --output text)

# 在目标分区（aws-cn）换取临时凭据
aws sts assume-role-with-web-identity --region cn-north-1 --no-sign-request \
  --role-arn arn:aws-cn:iam::111122223333:role/DestinationWorkloadRole \
  --role-session-name cross-partition-session \
  --web-identity-token "$TOKEN"
```

```mermaid
sequenceDiagram
  participant W as 工作负载 aws 分区
  participant S1 as STS 源分区
  participant S2 as STS 目标分区
  participant R as 资源 aws-cn 账户
  W->>S1: GetWebIdentityToken(aud, ES384, 300秒)
  S1-->>W: 已签名JWT
  W->>S2: AssumeRoleWithWebIdentity(JWT, RoleArn)
  S2->>S2: 拉取JWKS、验签并评估信任策略
  S2-->>W: 临时凭据
  W->>R: 调用目标分区API
  R-->>W: 响应
```

### 5.3 什么场景用什么

下表的方式都只用临时凭据，不用长期访问密钥；例外是`GetFederationToken`，必须用IAM用户的长期密钥调用。

| 场景 | 方式 | 最长有效期 |
|---|---|---|
| 同分区跨账户 | `AssumeRole`（加ExternalId与条件键） | 按角色设置最长12小时（链上1小时） |
| AWS之外的工作负载（本地、其他云） | IAM Roles Anywhere（X.509） | 12小时 |
| GitHub Actions、EKS等OIDC提供方 | `AssumeRoleWithWebIdentity` | 12小时 |
| 外部SaaS或第三方认证 | Outbound Federation（`GetWebIdentityToken`） | 1小时（默认5分钟） |
| 其他AWS分区 | Outbound Federation加`AssumeRoleWithWebIdentity` | 目标角色的`MaxSessionDuration` |
| 内网代理代为签发 | `GetFederationToken`（需要IAM用户密钥） | 36小时 |

### 5.4 运营中常见的坑

- 外部服务要校验`iss`与账户专属issuer URL**完全一致**、`aud`指向自己、`exp`未过期。JWKS缓存在遇到未知`kid`时应立即刷新。
- `SubjectMode`设为`OriginIdentity`时，会话必须带有TIP（可信身份传播）上下文的`aws:OriginIdentity/Subject`。`sub`不能以`arn:`开头，也不能有首尾空格或控制字符。
- `Scope`只在`OriginIdentity`且audience为一个时才能指定。`scope`声明由AWS STS原样复制，不作解释，它代表什么权限由外部服务定义。
- `TokenType`的`JWT_SVID`是代理与工作负载身份的预览功能，是否在生产依赖要谨慎决定。

## 6. IAM Access Analyzer、检查命令、故障排查与检查清单

### 6.1 用自动推理验证访问路径

策略叠到多层后，靠脑子评估越来越难。IAM Access Analyzer用机器把每一层走一遍。**外部访问分析**报告S3桶、角色、KMS密钥等是否对账户或组织外开放，不额外收费。2025年6月17日re:Inforce发布的**内部访问分析器（internal access analyzer）**用自动推理（automated reasoning）把身份策略、资源策略、SCP、RCP一起评估，每天找出**组织内哪些用户和角色能访问你的S3桶、DynamoDB表、RDS资源**。选择信任区域（组织或账户）；结果会给出允许的操作与条件，以及适用SCP、RCP的影响，并可通过EventBridge通知新发现以便整改。计费按监控的资源数量计算。

**未使用访问分析器（unused access analyzer）**找出一定期间（默认90天）未使用的权限、角色和凭据，作为收紧最小权限的输入。在CI里更适合接策略检查API：`validate-policy`检查语法与最佳实践，`check-no-new-access`比较修改后的策略相对原策略是否产生新访问，`check-access-not-granted`验证是否放行了本不该允许的操作。也可以用基于CloudTrail的策略生成（`start-policy-generation`）起草最小权限策略。

```bash
# 1) 校验策略语法与最佳实践
aws accessanalyzer validate-policy \
  --policy-document file://policy.json --policy-type IDENTITY_POLICY

# 2) 修改是否带来新访问
aws accessanalyzer check-no-new-access \
  --existing-policy-document file://old.json \
  --new-policy-document file://new.json --policy-type IDENTITY_POLICY

# 3) 是否放行了不该允许的操作
aws accessanalyzer check-access-not-granted \
  --policy-document file://policy.json --policy-type IDENTITY_POLICY \
  --access actions="s3:DeleteBucket","s3:PutBucketPolicy"
```

### 6.2 运维检查命令

```bash
# 调用方与账户
aws sts get-caller-identity

# 每个角色的最长会话时间（角色链与长会话设计）
aws iam list-roles \
  --query 'Roles[].{name:RoleName, max:MaxSessionDuration}' --output table

# 凭据报告与访问密钥最后使用时间
aws iam generate-credential-report
aws iam get-credential-report --query Content --output text | base64 -d | head -2
aws iam get-access-key-last-used --access-key-id AKIAIOSFODNN7EXAMPLE

# 根用户MFA与根访问密钥是否存在
aws iam get-account-summary \
  --query 'SummaryMap.{RootMFA:AccountMFAEnabled, RootKeys:AccountAccessKeysPresent}'

# 组织中的SCP与RCP
aws organizations list-policies --filter SERVICE_CONTROL_POLICY \
  --query 'Policies[].{name:Name, id:Id, arn:Arn}' --output table
aws organizations list-policies --filter RESOURCE_CONTROL_POLICY \
  --query 'Policies[].{name:Name, id:Id, arn:Arn}' --output table

# Access Analyzer分析器与发现结果
aws accessanalyzer list-analyzers \
  --query 'analyzers[].{name:name, type:type, status:status}' --output table
aws accessanalyzer list-findings --analyzer-arn <analyzer-arn> \
  --query 'findings[].{id:id, resource:resource, status:status}' --output table

# 按组织SCP允许服务生成的服务最后访问报告
aws iam generate-organizations-access-report \
  --entity-path o-abc1234567/r-ab12/ou-ab12-11111111/123456789012
```

如果工作负载跑在Kubernetes上，Pod挂载的角色与Secret轮换需要一起看。Secret进入Kubernetes的路径见[Kubernetes Secret管理实战设计](/zh/posts/kubernetes-secrets-eso-vault-rotation-design/)。

### 6.3 按症状排查

| 症状 | 原因 | 检查 | 解决 |
|---|---|---|---|
| 身份策略有Allow却被拒绝 | SCP、RCP、Boundary或Session Policy的隐式拒绝 | CloudTrail `errorMessage`、模拟器 | 找到挡住的上限策略并调整 |
| 加了资源策略跨账户仍403 | 调用方账户身份策略没有Allow | 两边账户的CloudTrail | 在调用方身份策略加资源ARN的Allow |
| 挂了Boundary桶仍可访问 | 桶策略直接允许会话ARN | `Principal`、`aws:PrincipalArn` | 改为角色ARN并以Boundary封顶 |
| 只有KMS返回`AccessDenied` | 密钥策略未允许跨账户主体 | `aws kms get-key-policy` | 密钥策略加Principal与操作，并补调用方身份策略 |
| `DurationSeconds exceeds the MaxSessionDuration` | 请求时长超过角色设置 | `list-roles`的`MaxSessionDuration` | 降低请求值或调高角色设置（最多12小时） |
| 只有链式`AssumeRole`失败 | 角色链1小时上限 | 请求的`DurationSeconds` | 降到3,600秒以内并减少链的深度 |
| `CreateRole`被拒 | `iam:PermissionsBoundary`条件不匹配 | 策略条件与请求参数 | 带上指定Boundary ARN请求 |
| `OutboundWebIdentityFederationDisabled` | 账户未启用功能 | `get-outbound-web-identity-federation-info` | 控制台或`enable-outbound-web-identity-federation` |
| `GetWebIdentityToken`调用失败 | 使用了STS全球终端节点 | 调用的endpoint | 改用区域STS终端节点 |
| `SessionDurationEscalationException` | 令牌有效期超过会话剩余时间 | 当前会话过期时刻 | 把`DurationSeconds`控制在会话剩余时间内 |
| `OriginIdentity`、`Scope`报`ValidationException` | 无TIP上下文，或audience多于一个 | 请求参数 | 用TIP会话，audience保持一个 |
| 跨分区`AssumeRoleWithWebIdentity`失败 | audience两个、同分区、OIDC提供方client ID缺失 | 目标信任策略与提供方 | audience一个、注册提供方、检查`issuer-host`条件 |
| 挂RCP后组织内服务调用被拒 | 服务主体调用没有`aws:PrincipalOrgID` | CloudTrail与RCP条件 | 显式加`aws:PrincipalIsAWSService`例外 |
| `JWTPayloadSizeExceeded` | 令牌标签过多 | 请求标签数 | 减少标签（最多50个） |

### 6.4 12项检查清单

1. 人员、CI与工作负载中是否还留有长期访问密钥？（`get-credential-report`、`get-access-key-last-used`）
2. 是否保留`FullAWSAccess`与`RCPFullAWSAccess`，并把需要的拒绝单独写成策略？
3. 是否避免把工作负载资源放进管理账户？（SCP、RCP不作用于管理账户）
4. 是否确认RCP支持的服务范围，并用资源策略与SCP补足不支持的服务？
5. 身份边界（`aws:PrincipalOrgID`）与资源边界（`aws:ResourceOrgID`）是否都已应用？
6. 服务主体调用是否带上`aws:SourceArn`、`aws:SourceAccount`（组织内再加`aws:SourceOrgID`）？
7. 第三方角色是否要求唯一的`sts:ExternalId`，并验证过不带ExternalId无法`AssumeRole`？
8. 委派创建角色是否同时带上`iam:PermissionsBoundary`条件与禁止修改Boundary的Deny？
9. 角色的`MaxSessionDuration`与角色链1小时限制是否匹配工作负载寿命？
10. 使用Outbound Federation时，是否在策略条件里固定audience、有效期（≤300秒）与算法（ES384），并确认外部服务会刷新JWKS缓存？
11. 跨分区互通是否用RCP、SCP把允许的提供方、分区与`aws:CrossPartitionSourceRegion`收窄？
12. 是否开启Access Analyzer内部与外部访问分析，并把`validate-policy`、`check-no-new-access`放进CI？

### 6.5 结语

本文有三条结论。

第一，**评估是分层进行的**。拒绝在任何策略中都赢，允许必须通过身份策略、资源策略、Boundary、Session Policy、SCP与RCP。遇到`AccessDenied`，先用CloudTrail的句子判断卡在哪一步；除RCP与角色链外，可用模拟器确认。

第二，**上限策略不授予权限**。SCP、RCP、Permission Boundary与Session Policy都只定最大值。权限只存在于身份策略和资源策略中，而直接允许会话ARN的资源策略会绕过Boundary与Session Policy。委派创建角色时，把`iam:PermissionsBoundary`条件与禁止修改Boundary的Deny放在一起。

第三，**摆脱长期密钥的路径变多了**。AWS之外的工作负载可用Roles Anywhere，外部SaaS可用Outbound Federation，其他AWS分区可用Outbound Federation加`AssumeRoleWithWebIdentity`，都只用临时凭据。跨账户`AssumeRole`仍是核心，设计要以`sts:ExternalId`、`aws:SourceAccount`、`aws:SourceArn`和角色链1小时限制为前提。
