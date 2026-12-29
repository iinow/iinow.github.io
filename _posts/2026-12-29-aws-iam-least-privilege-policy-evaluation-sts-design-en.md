---
layout: post
title: "AWS IAM Least Privilege and Cross-Account Security: Policy Evaluation, SCP/RCP, Permission Boundaries, STS, and Outbound Federation"
summary: "IAM least privilege is layers of policies, not one document: evaluation order, SCP and RCP, permission boundaries, STS AssumeRole, and Outbound Federation."
image: /img/og/aws-iam-least-privilege-policy-evaluation-sts-design-en.png
image_alt: "AWS IAM Least Privilege and Cross-Account Security: Policy Evaluation, SCP/RCP, Permission Boundaries, STS, and Outbound Federation"
category: Dev
lang: en
ref: aws-iam-least-privilege-policy-evaluation-sts-design
permalink: /en/posts/aws-iam-least-privilege-policy-evaluation-sts-design/
---

<dl class="facts">
  <div><dt>AssumeRole max</dt><dd class="long">12 h</dd></div>
  <div><dt>Role chaining</dt><dd class="long">1 h</dd></div>
  <div><dt>Outbound JWT</dt><dd class="long">300 s</dd></div>
  <div><dt>Checklist</dt><dd class="long">12 items</dd></div>
</dl>

`AccessDenied` shows up more often when you believe a policy is right than when you write it wrong. Attach `AdministratorAccess` to a role and nothing seems to break, until one access key or session for that role leaks and the whole account opens with it. Tighten least privilege too far and the deployment pipeline stops; within days someone puts `*` back. Least privilege is not "writing a short policy document" — it is **design work that understands how layers of policies combine and where a request is denied**.

The outer edge of AWS IAM has also moved a lot in the last year. On November 19, 2025 AWS launched **IAM outbound identity federation** (`sts:GetWebIdentityToken`) to authenticate to external services without long-lived access keys, and on November 9, 2026 it extended the same tokens across the commercial, China, GovCloud, and European Sovereign Cloud partitions. This post walks through IAM least privilege and cross-account security in practical order, based on the official documentation as of December 2026: policy evaluation order, SCP and RCP, permission boundaries and session policies, STS AssumeRole, Outbound Federation, and IAM Access Analyzer.

1. Policy evaluation logic — a stack of policies, not a single document
2. AWS Organizations SCP and RCP — ceilings on principals and on resources
3. Permission boundaries and session policies — ceilings that never grant
4. STS AssumeRole and cross-account security — expiry, chaining, and confused deputies
5. Outbound Identity Federation — removing long-lived access keys
6. IAM Access Analyzer, checks, troubleshooting, and a 12-item checklist

## 1. Policy evaluation logic — a stack of policies, not a single document

### 1.1 The seven steps of evaluation

When a request arrives, AWS lays out every policy that applies to the request context and checks them in a fixed order. The starting point is **implicit deny**: except for the account root user, a request with no `Allow` anywhere is denied by default. If **any** policy contains an applicable explicit `Deny`, the final decision is Deny right there. More important than memorizing the order is separating the layers that **grant** permissions from the layers that only set **ceilings**.

| Step | Policy checked | What it does | If it does not pass |
|---|---|---|---|
| 1 | Explicit deny | `Deny` statements in SCPs, RCPs, resource policies, identity policies, boundaries, and session policies | Deny |
| 2 | Organizations RCP | `Allow` in RCPs attached to the resource-owning account (default `RCPFullAWSAccess`) | Implicit deny |
| 3 | Organizations SCP | `Allow` in SCPs attached to the principal's account (default `FullAWSAccess`) | Implicit deny |
| 4 | Resource-based policy | `Allow` on the resource itself; in the same account it can grant alone for certain principal types | Continue |
| 5 | Identity-based policy | `Allow` in policies attached to the user, group, or role | Implicit deny |
| 6 | Permission boundary | `Allow` in the entity's boundary policy | Implicit deny |
| 7 | Session policy | `Allow` in a session policy passed to AssumeRole (allow if none) | Implicit deny |

```mermaid
flowchart TB
  A["Request"] --> B{"Explicit Deny?"}
  B -->|"Yes"| D["Deny"]
  B -->|"No"| C{"RCP and SCP allow?"}
  C -->|"No"| D
  C -->|"Yes"| E{"Resource policy names<br/>the session ARN?"}
  E -->|"Yes (same account)"| G["Allow"]
  E -->|"No"| F{"Identity, boundary and<br/>session policy allow?"}
  F -->|"Yes"| G
  F -->|"No"| D
```

SCPs and RCPs are **ceiling policies** that never grant permissions. When you enable them, `FullAWSAccess` and `RCPFullAWSAccess` are attached automatically to the root, every OU, and every account, so existing permissions pass through unchanged; behavior changes only when an administrator adds a `Deny` statement. Only identity-based and resource-based policies **actually grant** permissions. "Allow must pass every gate; deny wins from anywhere" is the whole table in one sentence. Application-level authorization is a separate layer — see [Authorization in Practice: RBAC, ABAC, ReBAC](/en/posts/authorization-rbac-abac-rebac-design/) — and the two should be designed together.

### 1.2 Same account is a union; cross-account needs both sides

In the same account, with no SCP, RCP, boundary, or session policy in play, permissions are the **union of identity-based and resource-based policies**: an `Allow` in either one is enough. There are two exceptions worth remembering. **An IAM role trust policy and a KMS key policy** must explicitly allow the principal, and in most cases the caller's identity policy must also allow the API call. Some services differ, so check the service documentation when you design a resource-based policy.

A cross-account request is evaluated twice. The caller's account (the trusted account) checks the identity policy and its ceilings; the resource's account (the trusting account) checks the resource policy and RCPs. **Both evaluations must return Allow.** That is why "we added the bucket policy, why does the other account still get 403?" is so often answered by the caller's identity policy not allowing `s3:GetObject`.

| Case | Condition for Allow | Typical exception or trap |
|---|---|---|
| Same account | Either the identity policy or the resource policy allows | Role trust policy and KMS key policy require an explicit Allow |
| Same account, resource policy | If it names the session ARN or user ARN directly, an implicit deny in the identity policy, boundary, or session policy does not affect the result | If it names the role ARN or a wildcard `aws:PrincipalArn`, the boundary and session policy still limit it |
| Cross-account | Both the caller's account and the resource's account allow | Each account's SCP, RCP, boundary, and session policy apply separately |

The policy below allows reading the whole bucket with `AllowAllS3Read`, while the second statement explicitly denies reads of `contracts/*` without MFA. A single Deny wins over a broad Allow.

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
      "Condition": {
        "BoolIfExists": { "aws:MultiFactorAuthPresent": "false" }
      },
      "Resource": "arn:aws:s3:::example-data/contracts/*"
    }
  ]
}
```

### 1.3 One ARN difference in resource-based policies

Even inside one account, what you put in a resource policy's `Principal` decides whether a permission boundary and session policy get to limit it. The starting point is that when a role makes an API call, the requesting principal is not the role ARN (`arn:aws:iam::111122223333:role/AppReader`) but the **role session ARN** (`arn:aws:sts::111122223333:assumed-role/AppReader/release-1`).

- If a resource-based policy allows the **role ARN**, an implicit deny in a permission boundary or session policy still limits that grant. This holds whether the role ARN appears in `Principal` or through the `aws:PrincipalArn` condition key.
- If a resource-based policy allows the **role session ARN** directly, that grant is not limited by an implicit deny in the identity policy, boundary, or session policy and can reach a final Allow. The same rule applies to an AWS STS federated user session and to an IAM user ARN.
- If `Principal` is `*` and `aws:PrincipalArn` is matched with a **wildcard**, boundaries and session policies do not limit the grant. An explicit `Deny` in an identity policy still denies it.

This difference is a classic answer to the review question "we attached a boundary, why is it still allowed?". For resources a boundary must protect, keep the resource policy from naming a session ARN directly and narrow it to the role ARN plus condition keys rather than the whole account.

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

Change that `Principal` to `arn:aws:sts::111122223333:assumed-role/AppReader/release-1` and both the boundary and session policies become irrelevant, so watch this single line carefully on buckets shared across accounts.

### 1.4 Policy size and quotas worth knowing up front

Splitting policies finely runs into size limits. Some values are adjustable quotas and some are fixed character limits; keep them apart.

| Item | Default | Maximum |
|---|---|---|
| One customer managed policy | 6,144 characters | Fixed (whitespace not counted) |
| Inline policy total (role / user / group) | 10,240 / 2,048 / 5,120 characters | Fixed |
| Role trust policy length | 2,048 characters | 8,192 characters |
| Managed policies per role | 20 | 25 |
| Managed policies per user | 10 | 20 |
| Versions per managed policy | 5 | Fixed |
| Roles per account | 1,000 | 10,000 |

The 2,048-character default for a role trust policy in particular fills up fast once you list a few dozen account ARNs. That is why expressing the organization boundary with a condition key like `aws:PrincipalOrgID` beats a long list of account IDs.

### 1.5 Checking evaluation by hand

When `AccessDenied` happens, CloudTrail's `errorMessage` says in plain English which step blocked the request. "because no identity-based policy allows the iam:CreateRole action" means the identity policy lacks an Allow; "with an explicit deny in a service control policy" points at an SCP Deny; "explicit deny in a permissions boundary" and "explicit deny in a session policy" name the boundary and session policy. For cross-account calls, "because no resource-based policy allows the ..." is common too. Reading that one sentence already narrows the cause by half.

```bash
# Simulate whether a role can perform an action on a specific resource
aws iam simulate-principal-policy \
  --policy-source-arn arn:aws:iam::111122223333:role/AppReader \
  --action-names s3:GetObject \
  --resource-arns arn:aws:s3:::example-data/report.csv \
  --context-entries ContextKeyName=aws:MultiFactorAuthPresent,ContextKeyValues=true,ContextKeyType=boolean

# Decode the encoded AuthorizationError message returned by STS
aws sts decode-authorization-message --encoded-message "<EncodedMessage>"
```

The policy simulator evaluates identity policies, boundaries, session policies, a resource policy you supply, and **SCPs**. It does **not support RCPs** yet, and results can differ from live behavior for advanced configurations such as VPC endpoint policies, role chaining, or multiple resource policies on one resource. RCPs and role chaining are the typical places where a simulator result diverges from production.

## 2. AWS Organizations SCP and RCP — ceilings on principals and on resources

### 2.1 How SCPs behave

An SCP sets a maximum permission ceiling on the **principals** in member accounts: IAM users and roles. An SCP never grants any permissions itself. Five rules cover most of it.

- When SCPs are enabled, the `FullAWSAccess` managed policy is attached automatically to the root, OUs, and accounts. An allow requires an explicit Allow at **every level** from the root through the OU to the account; a deny at **any one level** in the path is enough.
- Remove `FullAWSAccess` without replacing it and every request in the accounts beneath fails.
- SCPs do not affect users or roles in the **management account**. They do apply to member accounts designated as delegated administrators, which is a big reason not to run workloads in the management account.
- **Service-linked roles** are not restricted by SCPs.
- SCPs do not limit resource-based policies directly. A principal outside the organization reaching resources inside is handled by RCPs, not SCPs.

### 2.2 RCP — generally available November 13, 2024, deny-only

A resource control policy (RCP), launched on November 13, 2024, sets a maximum permission ceiling on the **resources** in member accounts. It launched with five services — S3, STS, KMS, SQS, and Secrets Manager — and has expanded through ECR, OpenSearch Serverless, CloudWatch Logs, and Cognito to DynamoDB on February 12, 2026, with more than 80 service prefixes in the documentation list as of December 2026. Services such as Lambda, RDS, and API Gateway still have no RCP support, so check support before designing a data perimeter.

- RCPs are evaluated on the **resource**, regardless of whether the requester is inside the organization, outside it, or the root user. Calls made by service-linked roles and resources in the management account are not affected.
- In an RCP you create, `Effect` can only be `Deny`. The only policy where `Allow` is permitted is `RCPFullAWSAccess`, which is attached automatically and cannot be detached.
- `Principal` in an RCP can only be `*`; narrow the requester with condition keys.
- Quotas: 5,120 characters per RCP, up to 5 attached per root, OU, or account, and up to 1,000 created per organization.

| Item | SCP | RCP |
|---|---|---|
| Target | Principals (IAM users and roles) | Resources |
| Attached to | Root, OU, account | Root, OU, account |
| Default policy | `FullAWSAccess` | `RCPFullAWSAccess` |
| Allow statements | Possible (allow-list pattern) | Only in `RCPFullAWSAccess` (deny-only otherwise) |
| Management account | No effect on principals | No effect on resources |
| Service-linked roles | Exempt | Exempt |
| Service coverage | All AWS services | RCP-supported services only |

### 2.3 Building a data perimeter with condition keys

SCPs and RCPs pay off most when paired with global condition keys. A statement or two can express "principals outside the organization cannot enter my resources" (identity perimeter), "my principals cannot leave to resources outside the organization" (resource perimeter), and "traffic only from expected networks" (network perimeter).

| Perimeter (policy) | Goal | Main condition keys |
|---|---|---|
| Identity · RCP | Block outsiders from my resources | `aws:PrincipalOrgID`, `aws:PrincipalOrgPaths`, `aws:PrincipalAccount`, `aws:SourceAccount`, `aws:SourceOrgID` |
| Resource · SCP | Block my principals from outside resources | `aws:ResourceOrgID`, `aws:ResourceOrgPaths`, `aws:ResourceAccount` |
| Network · SCP, RCP | Allow only expected networks | `aws:SourceIp`, `aws:SourceVpc`, `aws:SourceVpce`, `aws:ViaAWSService` |

The RCP below denies S3 access to principals without the organization ID. It denies only when `aws:PrincipalIsAWSService` is `false`, so AWS service principals — for example CloudTrail writing logs to a bucket — pass through. Forget that exception and log delivery can quietly stop the day you attach the RCP across the organization.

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

The opposite direction is blocked with an SCP. The statement below denies a principal access to S3, DynamoDB, and SQS resources in accounts outside the organization. Comparing with a policy variable such as `${aws:PrincipalOrgID}` uses the requester's organization ID directly, so the organization ID lives in one place.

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
  A["Request: account A<br/>to account B"] --> B{"Explicit Deny?"}
  B -->|"Yes"| X["Deny"]
  B -->|"No"| C{"RCP in B allows?"}
  C -->|"No"| X
  C -->|"Yes"| D{"SCP in A allows?"}
  D -->|"No"| X
  D -->|"Yes"| E{"B resource policy<br/>allows?"}
  E -->|"No"| X
  E -->|"Yes"| F{"A identity policy<br/>allows?"}
  F -->|"No"| X
  F -->|"Yes"| G["Allow"]
```

### 2.4 Order for enabling RCPs and SCPs safely

1. The organization must have all features enabled to turn on SCPs and RCPs.
2. Keep `RCPFullAWSAccess` and `FullAWSAccess` in place, create a separate `Deny` policy, and attach it to a **test OU or test account** first.
3. Before applying it organization-wide, check CloudTrail for denied events and for failures in service integrations (CloudTrail log delivery, EventBridge, Config, and so on).
4. To build an allow-list, express it with `Deny` + `StringNotLike` in an RCP, or by replacing `FullAWSAccess` with an allow-list policy in an SCP.
5. Remember that the management account and delegated accounts used by services sit outside SCP/RCP coverage, and review their permissions separately.

## 3. Permission boundaries and session policies — ceilings that never grant

### 3.1 Permission boundary

A permissions boundary is a customer managed policy that you can attach **only one of** to an IAM user or role. It works as an **intersection** with the identity policy and does not grant anything; it only says "no further than here". Because the boundary is itself a managed policy, it must fit within 6,144 characters. Its relationship with resource-based policies is exactly what section 1.3 describes: a resource policy that allows the role ARN is limited by the boundary, and one that names a session ARN directly is not. An explicit `Deny` in a boundary applies in either case.

### 3.2 Delegated self-service role creation with `iam:PermissionsBoundary`

When you give a team or a CI pipeline permission to create roles, someone will eventually attach `AdministratorAccess` to one of them. The `iam:PermissionsBoundary` condition key lets you allow only requests that carry a specific boundary, so you can hand over creation rights while fixing the maximum permissions. Put role names under a dedicated path such as `/app/`, and add a Deny for `DeleteRolePermissionsBoundary` and `PutRolePermissionsBoundary` that do not match the boundary. For `iam:PassRole`, restrict `iam:PassedToService` to the AWS services a role may be passed to.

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

The strength of this pattern is that the people who manage the boundary policy, not the people who create roles, hold the maximum permission. Attach a broad policy to a new role and actions outside the boundary end as `AccessDenied`.

### 3.3 Session policies

A session policy is passed to credential-vending APIs such as `AssumeRole` through `Policy` (inline JSON) or `PolicyArns` (up to 10 managed policy ARNs). The resulting session's permissions are the **intersection** of the role's identity policy and the session policies; a session policy cannot add permissions. The plaintext of inline and managed session policies combined cannot exceed 2,048 characters, and if you pass none, a default "allow all" session policy is used and the role's identity policies apply as-is.

Session policies are useful for narrowing an operation on a long-lived shared role. For example, a deployment role can stay broad day to day, while a specific release runs with a 30-minute session that allows only `s3:PutObject`.

```bash
aws sts assume-role \
  --role-arn arn:aws:iam::111122223333:role/DeployRole \
  --role-session-name release-20261229 \
  --duration-seconds 1800 \
  --policy '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["s3:PutObject"],"Resource":"arn:aws:s3:::artifacts/releases/*"}]}'
```

### 3.4 Comparing the three ceilings

| Item | Permission boundary | Session policy | SCP |
|---|---|---|---|
| Attached to | IAM user or role (one per entity) | A session issued by AssumeRole and friends | Organizations root, OU, account |
| Set by | Account administrator or IAM delegate | The principal requesting the credentials | Organizations administrator |
| Size and count | Managed policy, 6,144 characters | Inline + managed total 2,048 characters, up to 10 managed | 5,120 characters per policy, up to 5 per level |
| Grants permission | No (ceiling only) | No (ceiling only) | No (ceiling only) |
| Direct resource-policy allow | Session or user ARN allows are not limited; role ARN allows are limited | Same | Does not limit resource policies directly |

## 4. STS AssumeRole and cross-account security

### 4.1 Credential-vending APIs and expiry limits

STS has seven credential-vending APIs with different purposes. For least privilege design, start with who calls each one and how long its credentials can live.

| API | Caller | DurationSeconds range (default) |
|---|---|---|
| `AssumeRole` | IAM user, role, or federated session | 900–43,200 s (up to the role's `MaxSessionDuration`), default 3,600 s |
| `AssumeRoleWithSAML` | SAML identity provider | 900–43,200 s, default 3,600 s |
| `AssumeRoleWithWebIdentity` | OIDC identity provider | 900–43,200 s, default 3,600 s |
| `GetFederationToken` | IAM user (long-term key) | 900–129,600 s (root max 3,600 s), default 43,200 s |
| `GetSessionToken` | IAM user (long-term key) | 900–129,600 s (root max 3,600 s), default 43,200 s |
| `CreateSession` (IAM Roles Anywhere) | Workload with an X.509 certificate | 900–43,200 s, default 3,600 s |
| `GetWebIdentityToken` (outbound) | IAM principal | 60–3,600 s, default 300 s |

A role's `MaxSessionDuration` can be set from 1 to 12 hours and defaults to 1 hour. If the requested `DurationSeconds` exceeds it, `AssumeRole` fails.

### 4.2 The one-hour wall of role chaining

If you use session credentials from role A to call `AssumeRole` for role B, that is **role chaining**. The maximum `DurationSeconds` in the docs and API is 43,200 seconds, but in a chained call **any value above 3,600 seconds fails**. Even if the role's `MaxSessionDuration` is 12 hours, a chained session is capped at one hour. This is the classic reason a multi-account design that chains two or three roles quietly dies after an hour.

There are three ways around it: reduce chain depth by establishing trust directly between accounts, refresh the session in the middle of the chain, or, for workloads outside AWS, use a different trust path such as IAM Roles Anywhere instead of chaining. Session tags propagate across chains only when marked `transitive`, and `aws:SourceIdentity` does propagate, so CloudTrail can still show the original requester.

### 4.3 Trust policies and confused-deputy defenses

A role trust policy is the resource-based policy that decides who may assume the role. For cross-account roles, combine these defenses.

- **`sts:ExternalId` for third-party SaaS (cross-account):** the third party issues a unique ExternalId per customer, and the trust policy requires that value with `StringEquals`. AWS states explicitly that it does not treat the external ID as a secret, so pair it with the account ID and conditions, and verify first whether `AssumeRole` works without the ExternalId.
- **`aws:SourceAccount` and `aws:SourceArn` for AWS service principals:** when a service accesses your resources on behalf of many customers, pin the target account and resource ARN in a condition. Inside an organization you can also use `aws:SourceOrgID` and `aws:SourceOrgPaths`.
- **`aws:PrincipalOrgID` and `aws:PrincipalAccount` inside an organization:** narrow the trust by organization boundary instead of a long list of account IDs.
- **Writing an account root (`arn:aws:iam::222233334444:root`) in `Principal` does not let every principal in that account assume the role automatically.** In a cross-account setup the caller's own identity policy must allow `sts:AssumeRole`.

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
  participant W as Workload account A
  participant STS as AWS STS
  participant B as Role account B
  W->>STS: AssumeRole(RoleArn, ExternalId, 3600)
  STS->>STS: Check trust policy and ExternalId
  STS-->>W: Temporary credentials
  W->>B: Resource API call
  B-->>W: Response after cross-account evaluation
  W->>STS: Chained AssumeRole asking 7200
  STS-->>W: Denied — chained max is 3600 s
```

### 4.4 IAM Roles Anywhere — temporary credentials for outside workloads with X.509

On-premises servers, workloads in other clouds, and self-hosted CI runners are easy places to leave an IAM user access key. IAM Roles Anywhere lets those workloads call `CreateSession` with an **X.509 certificate** and receive temporary STS credentials. You configure a trust anchor (AWS Private CA or an external CA), a profile that ties a role and session policy together, and a certificate revocation list (CRL), and the role's trust policy names the `rolesanywhere.amazonaws.com` service principal with `aws:SourceArn` and `aws:SourceAccount` conditions so only your trust anchors and profiles can assume it.

```bash
aws rolesanywhere create-session \
  --profile-arn arn:aws:rolesanywhere:ap-northeast-2:111122223333:profile/1b2c3d4e-5f60-7a8b-9c0d-1e2f3a4b5c6d \
  --role-arn arn:aws:iam::111122223333:role/OnPremWorkerReadOnly \
  --trust-anchor-arn arn:aws:rolesanywhere:ap-northeast-2:111122223333:trust-anchor/1b2c3d4e-5f60-7a8b-9c0d-1e2f3a4b5c6d \
  --role-session-name onprem-batch-01 \
  --duration-seconds 7200
```

The session lifetime is the **smaller** of the `durationSeconds` passed to `CreateSession` and the profile's `profileDurationSeconds` (`min(profileDurationSeconds, createSessionDurationSeconds)`); if you omit `durationSeconds`, the profile value is used as-is. The range is 900–43,200 seconds (up to 12 hours since March 25, 2024), the default is 3,600 seconds, and if the computed value exceeds the role's `MaxSessionDuration` the API returns an error. In practice you attach the Roles Anywhere credential helper or an AWS SDK plugin to on-premises servers or containers.

### 4.5 Four traps in cross-account access

- **KMS key policies are an exception.** Inside one account, a key policy or an identity policy can be enough, but cross-account access requires the key policy to explicitly allow the principal from the other account, and the caller's identity policy must also allow the KMS action such as `kms:Decrypt`. Envelope encryption and key policy design are covered in [Password Hashing and Data Encryption in Practice](/en/posts/data-encryption-argon2id-kms-envelope-design/).
- **Endpoint policies sit in the path.** If S3, DynamoDB, or KMS is reached through a VPC endpoint, the endpoint policy must allow the request too. Endpoint paths and cost design are in [AWS VPC Networking and Cost Optimization in Practice](/en/posts/aws-vpc-nat-gateway-privatelink-networking-design/).
- **STS endpoints and Regions.** By default an account has only some regional STS endpoints enabled. To use a regional STS endpoint in another Region, enable it in account settings; `GetWebIdentityToken` is not available on the STS global endpoint at all.
- **Assuming a role from CI with OIDC.** Workloads that use an OIDC provider, such as GitHub Actions, put `aud` and `sub` conditions into the `AssumeRoleWithWebIdentity` trust policy as a baseline. See [GitHub Actions CI/CD in Practice](/en/posts/github-actions-cicd-security-optimization/) and [OAuth 2.0 and OIDC in Production](/en/posts/oauth2-oidc-pkce-bff-design/) for trust-condition design.

## 5. Outbound Identity Federation — removing long-lived access keys

### 5.1 Authenticating to external SaaS with `sts:GetWebIdentityToken`

Until now, telling an external SaaS (an observability platform, storage in another cloud, and so on) the identity of an AWS workload usually meant putting an API key or a long-lived access key into application environment variables. **IAM outbound identity federation**, launched on November 19, 2025, issues a short-lived JWT signed by AWS STS instead. A Lambda function or ECS task calls `sts:GetWebIdentityToken` with its own role credentials, and the external service fetches public keys from `/.well-known/openid-configuration` and `/.well-known/jwks.json` under the token's `iss` — the account-specific issuer URL, for example `https://abc123-def456.tokens.sts.global.api.aws` — and verifies the signature.

Enable the feature per account, in the IAM console under account settings or with `aws iam enable-outbound-web-identity-federation`; `aws iam get-outbound-web-identity-federation-info` returns the issuer URL and enabled status. The main request parameters and limits are below.

| Item | Detail |
|---|---|
| `Audience` (required) | Recipient identifier, 1–10 values. Placed in the `aud` claim |
| `SigningAlgorithm` (required) | `ES384` (recommended) or `RS256` |
| `DurationSeconds` | 60–3,600 s, default 300 s. Cannot outlive the calling session |
| `Tags` (optional) | Up to 50. Placed in the `request_tags` custom claim |
| `SubjectMode` | Default `AWSIdentity` (sub is the calling principal ARN); `OriginIdentity` only from a session with TIP context |
| `Scope` | Only with `OriginIdentity` and exactly one audience |
| `TokenType` | Default `AWSIdentity`; `JWT_SVID` is a preview feature for agent and workload identity |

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

The token carries standard OIDC claims (`iss`, `aud`, `sub`, `iat`, `exp`, `jti`) plus claims under the `https://sts.amazonaws.com/` namespace such as `aws_account`, `source_region`, `org_id`, `ou_path`, `principal_tags`, `request_tags`, and `principal_id`. The external service can decide access from whether `sub` is the expected role ARN, whether `aud` is its own, and whether `org_id` matches the organization.

Pin the permissions with an IAM policy. To prevent requests without an audience, the documented pattern pairs `ForAllValues:StringEquals` with `Null: false`. Using `Scope` requires `sts:SetWebIdentityTokenScope` in addition to `sts:GetWebIdentityToken`, and including tags requires `sts:TagGetWebIdentityToken`.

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

| Condition key or action | Purpose |
|---|---|
| `sts:IdentityTokenAudience` | Restrict the allowed audiences |
| `sts:DurationSeconds` | Cap token lifetime (`NumericLessThanEquals`) |
| `sts:SigningAlgorithm` | Pin the allowed algorithm to `ES384` or `RS256` |
| `sts:SubjectMode`, `sts:TokenType` | Restrict the subject mode or token type a principal can pick |
| `sts:IdentityTokenScope` | Restrict Scope values (multivalued, `ForAllValues:StringEquals`) |
| `sts:TagGetWebIdentityToken`, `sts:SetWebIdentityTokenScope` | Additional permissions required when tags or Scope are present |

A few operational details come up often. If the feature is disabled you get `OutboundWebIdentityFederationDisabled` (403); if the requested lifetime is longer than the remaining session you get `SessionDurationEscalationException` (403); and if tags make the payload too large you get `JWTPayloadSizeExceeded` (400). Signing keys are per account and rotate automatically: the public key for a new key is published to the JWKS before it signs anything, and the old key stays until tokens signed with it expire, so an external service that sees an unknown `kid` should refresh the JWKS. If you disable and re-enable the feature, the account gets new keys and verification can fail for up to a few hours while external caches expire.

### 5.2 Cross-partition federation — extended November 9, 2026

AWS partitions — commercial `aws`, China `aws-cn`, GovCloud `aws-us-gov`, and European Sovereign Cloud `aws-eusc` — are isolated down to separate IAM instances, so assuming a role in another partition with `AssumeRole` or naming a principal from another partition in a resource policy was previously impossible. Since November 9, 2026, outbound federation tokens cross that boundary: get a JWT with `GetWebIdentityToken` in the source partition and exchange it for temporary credentials at the destination partition's STS with `AssumeRoleWithWebIdentity`.

- The destination role must be in a **different partition**. For the same partition, use `AssumeRole`. The token must have **exactly one** audience.
- In the destination account, create an OIDC identity provider from the source account's issuer URL, and include the audience in the provider's client ID list.
- The trust policy names the provider ARN (`arn:aws-cn:iam::111122223333:oidc-provider/<issuer-host>`) in `Principal.Federated` and narrows with `issuer-host:sub`, `issuer-host:aud`, `issuer-host:source_region`, and `issuer-host:org_id`. For an EC2 instance or Lambda, use `issuer-host:ec2_source_instance_arn` or `issuer-host:lambda_source_function_arn`.
- The control keys are `aws:FederatedProvider` (provider or partition) and `aws:CrossPartitionSourceRegion` (the Region that issued the token). Express allow-lists with explicit `Deny` in RCPs and SCPs; once a policy change propagates, it blocks the next API call from existing sessions too.
- `aws:CrossPartitionSourceRegion` is not transitive across role chaining and is not present when the trust policy is evaluated, so trust policies use the `issuer-host:source_region` condition.

| Partition | Issuer host suffix |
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
# Issue the token in the source partition (aws)
TOKEN=$(aws sts get-web-identity-token --region us-east-1 \
  --endpoint-url https://sts.us-east-1.amazonaws.com \
  --audience "your-audience" --signing-algorithm ES384 --duration-seconds 300 \
  --query WebIdentityToken --output text)

# Exchange it for temporary credentials in the destination partition (aws-cn)
aws sts assume-role-with-web-identity --region cn-north-1 --no-sign-request \
  --role-arn arn:aws-cn:iam::111122223333:role/DestinationWorkloadRole \
  --role-session-name cross-partition-session \
  --web-identity-token "$TOKEN"
```

```mermaid
sequenceDiagram
  participant W as Workload in aws partition
  participant S1 as STS source partition
  participant S2 as STS destination partition
  participant R as Resource in aws-cn account
  W->>S1: GetWebIdentityToken(aud, ES384, 300 s)
  S1-->>W: Signed JWT
  W->>S2: AssumeRoleWithWebIdentity(JWT, RoleArn)
  S2->>S2: Fetch JWKS, verify, evaluate trust policy
  S2-->>W: Temporary credentials
  W->>R: Call destination partition API
  R-->>W: Response
```

### 5.3 Which mechanism, when

Every mechanism in the table below uses only temporary credentials, with no long-lived access key. The exception is `GetFederationToken`, which must be called with an IAM user's long-term key.

| Situation | Mechanism | Maximum lifetime |
|---|---|---|
| Cross-account in the same partition | `AssumeRole` (+ ExternalId, conditions) | Up to 12 h by role setting (1 h chained) |
| Workload outside AWS (on-premises, another cloud) | IAM Roles Anywhere (X.509) | 12 h |
| GitHub Actions, EKS, and other OIDC IdPs | `AssumeRoleWithWebIdentity` | 12 h |
| External SaaS or third-party authentication | Outbound Federation (`GetWebIdentityToken`) | 1 h (default 5 min) |
| Another AWS partition | Outbound Federation + `AssumeRoleWithWebIdentity` | Destination role `MaxSessionDuration` |
| On-premises proxy vending for users | `GetFederationToken` (needs an IAM user key) | 36 h |

### 5.4 Operational gotchas

- The external service should check that `iss` matches the account's issuer URL **exactly**, that `aud` is its own, and that `exp` has not passed. Refresh the JWKS cache immediately on an unknown `kid`.
- `SubjectMode` `OriginIdentity` requires the TIP (trusted identity propagation) context key `aws:OriginIdentity/Subject` in the session. The `sub` cannot begin with `arn:`, start or end with a space, or contain control characters.
- `Scope` is accepted only with `OriginIdentity` and a single audience. The `scope` claim is copied by AWS STS without interpretation; what it means is defined by the external service.
- `TokenType` `JWT_SVID` is a preview feature for agent and workload identity, so be careful about depending on it in production.

## 6. IAM Access Analyzer, checks, troubleshooting, and a 12-item checklist

### 6.1 Verifying access paths with automated reasoning

Once policies are layered, evaluating them in your head gets hard. IAM Access Analyzer reasons through the layers mechanically. The **external access analyzer** reports whether S3 buckets, roles, KMS keys, and other resources are open outside the account or organization, at no additional charge. The **internal access analyzer**, announced at re:Inforce on June 17, 2025, uses automated reasoning to evaluate identity policies, resource policies, SCPs, and RCPs together and finds **which users and roles inside your organization can access your S3 buckets, DynamoDB tables, and RDS resources**, once a day. You pick a zone of trust (organization or account); findings show the allowed actions and conditions, including the effect of applicable SCPs and RCPs, and EventBridge can notify you of new findings for remediation. Pricing is based on the number of resources monitored.

The **unused access analyzer** finds permissions, roles, and credentials unused for a period (90 days by default) as input for tightening least privilege. In CI, policy check APIs are more deterministic: `validate-policy` checks syntax and best practices, `check-no-new-access` compares a modified policy against the existing one, and `check-access-not-granted` verifies that a specific action/resource is not allowed. You can also draft a least-privilege policy from CloudTrail with policy generation (`start-policy-generation`).

```bash
# 1) Validate syntax and best practices
aws accessanalyzer validate-policy \
  --policy-document file://policy.json --policy-type IDENTITY_POLICY

# 2) Does the change grant new access?
aws accessanalyzer check-no-new-access \
  --existing-policy-document file://old.json \
  --new-policy-document file://new.json --policy-type IDENTITY_POLICY

# 3) Is access that must not be granted present?
aws accessanalyzer check-access-not-granted \
  --policy-document file://policy.json --policy-type IDENTITY_POLICY \
  --access actions="s3:DeleteBucket","s3:PutBucketPolicy"
```

### 6.2 Operational check commands

```bash
# Caller and account
aws sts get-caller-identity

# Max session duration per role (chain and long-session design)
aws iam list-roles \
  --query 'Roles[].{name:RoleName, max:MaxSessionDuration}' --output table

# Credential report and last-used time for access keys
aws iam generate-credential-report
aws iam get-credential-report --query Content --output text | base64 -d | head -2
aws iam get-access-key-last-used --access-key-id AKIAIOSFODNN7EXAMPLE

# Root MFA and root access key presence
aws iam get-account-summary \
  --query 'SummaryMap.{RootMFA:AccountMFAEnabled, RootKeys:AccountAccessKeysPresent}'

# SCPs and RCPs in the organization
aws organizations list-policies --filter SERVICE_CONTROL_POLICY \
  --query 'Policies[].{name:Name, id:Id, arn:Arn}' --output table
aws organizations list-policies --filter RESOURCE_CONTROL_POLICY \
  --query 'Policies[].{name:Name, id:Id, arn:Arn}' --output table

# Access Analyzer analyzers and findings
aws accessanalyzer list-analyzers \
  --query 'analyzers[].{name:name, type:type, status:status}' --output table
aws accessanalyzer list-findings --analyzer-arn <analyzer-arn> \
  --query 'findings[].{id:id, resource:resource, status:status}' --output table

# Organization service last accessed report for services SCPs allow
aws iam generate-organizations-access-report \
  --entity-path o-abc1234567/r-ab12/ou-ab12-11111111/123456789012
```

For workloads on Kubernetes, role credentials attached to pods and secret rotation need to be designed together; how secrets get into Kubernetes is covered in [Kubernetes Secrets in Production](/en/posts/kubernetes-secrets-eso-vault-rotation-design/).

### 6.3 Troubleshooting by symptom

| Symptom | Cause | Check | Fix |
|---|---|---|---|
| Denied even though the identity policy allows | Implicit deny in SCP, RCP, boundary, or session policy | CloudTrail `errorMessage`, simulator | Find the ceiling policy blocking it and adjust |
| 403 cross-account after adding a resource policy | No Allow in the caller's identity policy | CloudTrail in both accounts | Add a resource ARN Allow to the caller's identity policy |
| Bucket still reachable after attaching a boundary | Bucket policy names the session ARN directly | `Principal`, `aws:PrincipalArn` | Switch to the role ARN and cap with the boundary |
| Only KMS returns `AccessDenied` | Key policy does not allow the cross-account principal | `aws kms get-key-policy` | Add the principal and action to the key policy, plus the caller's identity policy |
| `DurationSeconds exceeds the MaxSessionDuration` | Requested lifetime is above the role setting | `MaxSessionDuration` from `list-roles` | Lower the request or raise the role setting (up to 12 h) |
| Only chained `AssumeRole` fails | One-hour role chaining cap | Requested `DurationSeconds` | Keep it at or below 3,600 s and shorten the chain |
| `CreateRole` is denied | `iam:PermissionsBoundary` condition mismatch | Policy condition and request parameters | Pass the required boundary ARN |
| `OutboundWebIdentityFederationDisabled` | Feature not enabled on the account | `get-outbound-web-identity-federation-info` | Enable via console or `enable-outbound-web-identity-federation` |
| `GetWebIdentityToken` fails | Called the global STS endpoint | Endpoint used | Call the regional STS endpoint |
| `SessionDurationEscalationException` | Token lifetime longer than the remaining session | Current session expiry | Keep `DurationSeconds` within the session |
| `ValidationException` for `OriginIdentity` or `Scope` | No TIP context, or more than one audience | Request parameters | Use a TIP session and a single audience |
| Cross-partition `AssumeRoleWithWebIdentity` fails | Two audiences, same partition, missing OIDC client ID | Destination trust policy and provider | One audience, register the provider, check `issuer-host` conditions |
| Service calls inside the organization denied after RCP | Service principal call has no `aws:PrincipalOrgID` | CloudTrail and RCP conditions | Add the `aws:PrincipalIsAWSService` exception |
| `JWTPayloadSizeExceeded` | Too many token tags | Tag count | Reduce tags (max 50) |

### 6.4 A 12-item checklist

1. Are long-lived access keys gone from people, CI, and workloads? (`get-credential-report`, `get-access-key-last-used`)
2. Did you keep `FullAWSAccess` and `RCPFullAWSAccess` and add the needed denials as separate policies?
3. Are workloads kept out of the management account, where SCP and RCP do not apply?
4. Did you check RCP service coverage and compensate for unsupported services with resource policies and SCPs?
5. Are both the identity perimeter (`aws:PrincipalOrgID`) and resource perimeter (`aws:ResourceOrgID`) in place?
6. Do calls by service principals carry `aws:SourceArn` and `aws:SourceAccount` (plus `aws:SourceOrgID` in an organization)?
7. Do third-party roles require a unique `sts:ExternalId`, and did you verify `AssumeRole` fails without it?
8. Does delegated role creation require the `iam:PermissionsBoundary` condition and block boundary changes?
9. Do role `MaxSessionDuration` and the one-hour role chaining limit fit the workload lifetime?
10. If using Outbound Federation, are audience, lifetime (≤300 s), and algorithm (ES384) pinned in policy conditions, and does the external service refresh its JWKS cache?
11. Is cross-partition federation narrowed with allowed providers/partitions and `aws:CrossPartitionSourceRegion` in RCPs and SCPs?
12. Are Access Analyzer internal and external access enabled, and are `validate-policy` and `check-no-new-access` in CI?

### 6.5 Closing

There are three conclusions in this post.

First, **evaluation is layered.** Deny wins from any policy, and Allow must pass the identity policy, resource policy, boundary, session policy, SCP, and RCP. When `AccessDenied` appears, read CloudTrail first to see which step blocked it; apart from RCPs and role chaining, the simulator can confirm it.

Second, **ceiling policies never grant.** SCPs, RCPs, permission boundaries, and session policies only set a maximum. Permissions live in identity and resource policies only, and a resource policy that names a session ARN directly slips past boundaries and session policies. For delegated role creation, pair the `iam:PermissionsBoundary` condition with a Deny on boundary changes.

Third, **the routes away from long-lived keys have widened.** Workloads outside AWS can use Roles Anywhere, external SaaS can use Outbound Federation, and other AWS partitions can use Outbound Federation with `AssumeRoleWithWebIdentity`, all with temporary credentials only. Cross-account `AssumeRole` remains the core, designed around `sts:ExternalId`, `aws:SourceAccount`, `aws:SourceArn`, and the one-hour role chaining limit.
