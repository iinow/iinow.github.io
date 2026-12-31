---
layout: post
title: "AWS API Gateway in Practice: HTTP vs REST, JWT & Lambda Authorizers, VPC Link v2, Throttling, and Streaming"
summary: "AWS API Gateway in practice (2026): HTTP vs REST pricing, JWT and Lambda authorizers, cache 403 trap, VPC Link v2, throttling, 29 s timeouts, streaming."
image: /img/og/aws-api-gateway-http-rest-authorizer-throttling-design-en.png
image_alt: "AWS API Gateway in Practice: HTTP vs REST, JWT & Lambda Authorizers, VPC Link v2, Throttling, and Streaming"
category: Dev
lang: en
ref: aws-api-gateway-http-rest-authorizer-throttling-design
permalink: /en/posts/aws-api-gateway-http-rest-authorizer-throttling-design/
---

<dl class="facts">
  <div><dt>HTTP API per million</dt><dd>$1.00</dd></div>
  <div><dt>REST API per million</dt><dd>$3.50</dd></div>
  <div><dt>REST integration timeout</dt><dd>29<small>s</small></dd></div>
  <div><dt>Max streaming duration</dt><dd>15<small>min</small></dd></div>
</dl>

API Gateway is the easiest service to attach and the one that trips you up most often once you are in production. Wiring one Lambda behind `AWS_PROXY` takes five minutes, and then the questions start. Should this be an HTTP API or a REST API? Can API Gateway validate JWTs itself now? How do I reach an ALB inside my VPC? How do I stop a request from dying at the 29-second timeout? And why does my Lambda authorizer return 403 out of nowhere?

The landscape changed quite a bit between November 2025 and November 2026. On November 19, 2025, REST APIs gained **response streaming** and enhanced TLS security policies. On November 21, 2025, **private integrations with Application Load Balancers over VPC Link v2** arrived for REST APIs, removing the NLB from the path. On December 2, 2025, a REST API stage could be registered as an MCP target for Amazon Bedrock AgentCore Gateway. On November 17, 2026, the **JWT authorizer, previously HTTP API only, shipped for REST APIs**. On November 23, 2026, **API Portal** arrived to discover APIs and review their security posture.

This guide is based on the official documentation (`docs.aws.amazon.com/apigateway/`, the pricing page, and What's New) as of December 2026, and walks through the decisions you meet in production in order. Dollar amounts are US East (N. Virginia, `us-east-1`) list prices unless stated otherwise.

1. Choosing the API type and pricing — HTTP vs REST, the metering trap, 2025–2026 timeline
2. Authentication and authorization — JWT authorizer, Lambda authorizer `REQUEST`/`TOKEN`, the cache 403 trap
3. Private integrations and VPC Link v2 — direct ALB, the 60-day `INACTIVE` state, constraints
4. Throttling, quotas, and timeouts — token bucket, the 29-second wall, response streaming
5. Operations and security — logs, cache, WAF, TLS policies, API Portal, MCP targets
6. Troubleshooting table and a 12-item checklist

## 1. Choosing the API type and pricing — HTTP vs REST, the metering trap, 2025–2026 timeline

### 1.1 HTTP API and REST API differ feature by feature

Both are "RESTful API products", but their design philosophies are opposite. HTTP API strips features down to the minimum to lower the price, while REST API keeps almost everything it has accumulated. Reduced to what matters in practice, the official comparison looks like this.

| Item | HTTP API | REST API |
|---|---|---|
| Endpoint types | Regional only | Edge-optimized, Regional, Private |
| Endpoint price | `$1.00` per million for the first 300M, then `$0.90` | `$3.50` per million for the first 333M, down to `$1.51` |
| Metering unit | **512 KB increments** | Per request (10 MB increments for response streaming) |
| Authorization | IAM, JWT, Lambda, Cognito | IAM, JWT, Lambda, Cognito, **resource policies** |
| API keys, usage plans, per-client throttling | No | Yes |
| AWS WAF | Not supported directly | Attach directly to a stage |
| Stage cache | No | Yes (billed hourly) |
| Request validation, VTL mapping templates | No | Yes |
| Deployment | Automatic (`$default` stage) | Manual deployments, canary releases |
| Execution logs, X-Ray | No | Yes |
| Private integrations | ALB, NLB, **Cloud Map** | ALB, NLB (no Cloud Map) |
| Response streaming | No | Yes (2025-11-19) |
| Integration timeout | Fixed at 30 s | 50 ms–29 s, raisable for Regional and Private |
| Payload limit | 10 MB | 10 MB |
| CORS | Built in | Manual configuration |

The rule is simple. **Pick REST API if you need API keys with per-customer limits, WAF directly in front of the API, private endpoints, or stage caching.** If none of that is needed and the API is public HTTPS, HTTP API costs a third as much. WebSocket API is a separate product for long-lived two-way connections, billed at `$1.00` per million messages and `$0.25` per million connection minutes, metered in 32 KB increments.

### 1.2 Price table and the metering trap

List prices for `us-east-1` from the December 2026 pricing page:

| Charge | HTTP API | REST API |
|---|---|---|
| First request tier | `$1.00`/million (up to 300M per month) | `$3.50`/million (up to 333M per month) |
| Next request tiers | `$0.90`/million | `$2.80`/million (to 1B), `$2.38`/million (to 20B), `$1.51`/million (above) |
| Metering | Request plus response size rounded up to `512 KB` | One request counts as one (any size) |
| Response streaming | Not available | Response size rounded up to `10 MB` |
| Data transfer | `$0.09`/GB (US, Canada, Mexico example) | Same. Private APIs have no data transfer charge, but PrivateLink is billed separately |
| Stage cache | None | Hourly (0.5 GB `$0.020` up to 237 GB `$3.80`) |
| Free tier | 1M calls per month, 12 months for new accounts | 1M calls per month, 12 months for new accounts |

The trap people step in most is HTTP API's **512 KB metering**. In the pricing page's own example, uploading one 4.5 MB document is billed as `4.5 MB / 512 KB = 9 requests`. A REST API request is one request up to 10 MB. So for a million 4.5 MB uploads a month, HTTP API bills 9 million requests at `$9.00` while REST API bills 1 million at `$3.50` — **REST API is cheaper**. "HTTP API is always cheaper" is only true for small JSON requests.

Compare an API at 100 million requests a month with 5 KB responses:

| Scenario | HTTP API | REST API |
|---|---|---|
| 100M requests (5 KB response) request charge | `$100.00` | `$350.00` |
| Data transfer, 477 GB | about `$42.9` | about `$42.9` |
| Total | about `$142.9` | about `$392.9` |
| 1M uploads of 4.5 MB per month | `$9.00` (9 requests each) | `$3.50` (1 request each) |
| 1M streamed 65 MB responses per month | Not available | 7 requests each: `$24.50` plus transfer |

Response streaming's 10 MB metering is confirmed in the official example too. A 5 KB response turns `5 KB / 10 MB = 0.00049` into 1 billable request, and a 65 MB response turns `6.5` into 7. Streaming carries no extra fee of its own, but large responses multiply into request counts.

Caches are billed per hour whether or not traffic arrives. A 1.6 GB cache at `$0.038`/hour costs `$0.912` a day, about `$27.74` a month (730 hours). Full sizes are 0.5 GB `$0.020`, 1.6 GB `$0.038`, 6.1 GB `$0.200`, 28.4 GB `$0.500`, 58.2 GB `$1.000`, 118 GB `$1.900`, and 237 GB `$3.800` per hour. Caching is not eligible for the free tier.

### 1.3 What changed in 2025–2026

| Date | Change | What it means in practice |
|---|---|---|
| 2025-03-28 | Dual-stack (IPv4 and IPv6) endpoints and custom domains for REST, HTTP, and WebSocket APIs | Accept IPv6 clients |
| 2025-06-03 | Routing rules for REST API custom domains | Route by header and base path for versions or A/B tests |
| 2025-08-19 | SigV4a for REST APIs | Multi-Region signing |
| 2025-11-19 | Response streaming for REST APIs | Get past 29 s and 10 MB for SSE and LLM responses |
| 2025-11-19 | Enhanced TLS security policies, API Gateway Portals | Choose TLS 1.3-only, FIPS, PFS, and PQC |
| 2025-11-21 | Private integration with ALB for REST APIs (VPC Link v2) | Reach an internal ALB without an NLB |
| 2025-12-02 | REST API as a Bedrock AgentCore Gateway MCP target | Expose existing REST APIs as agent tools |
| 2026-11-17 | JWT authorizers for REST APIs | Validate OIDC and OAuth 2.0 tokens in the gateway |
| 2026-11-23 | API Portal | Discover REST APIs, ALBs, and CloudFront; posture and docs portals |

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

## 2. Authentication and authorization — JWT authorizer, Lambda authorizer, the cache 403 trap

### 2.1 Four ways to authorize

| Method | HTTP API | REST API | When to use |
|---|---|---|---|
| JWT authorizer | Yes | Yes (since 2026-11-17) | Only signature, expiry, and claim checks on OIDC or OAuth 2.0 tokens |
| Cognito user pool authorizer | Replaceable by a JWT authorizer | Yes | Accept every app client in the pool without listing them |
| Lambda authorizer | Yes | Yes | Custom logic, token introspection, credentials that are not JWTs |
| IAM authorization | Yes | Yes | Service-to-service calls inside AWS |
| Resource policy | No | Yes | Restrict by VPC, IP, or account |

The principle: **if you only need token validation, use a JWT authorizer; if a custom decision is involved, use a Lambda authorizer.** A JWT authorizer validates inside the gateway without invoking Lambda on the request path, cutting latency, cost, and operational load. It has been available for HTTP APIs since 2020, and for REST APIs (Regional, edge-optimized, and private) since November 17, 2026.

### 2.2 How a JWT authorizer validates, and its limits

For each request, API Gateway runs these steps and stops at the first failure.

1. Read the token from the configured request header (the identity source). On REST APIs you can name **one header only**, such as `method.request.header.Authorization`; query strings are not supported, and there is no default.
2. Find the issuer configuration whose `issuer` matches the token's `iss` claim. Unknown issuers are rejected before any network call.
3. Check that the signing algorithm is one you allowed, and verify the signature with the public keys (JWKS) located through the issuer's OIDC discovery document.
4. Compare the `aud` claim with the configured audiences. **For Amazon Cognito access tokens, API Gateway checks the `client_id` claim instead of `aud`.** Then it compares `exp`, `nbf`, and `iat` with the current time, allowing **60 seconds of clock skew**.
5. Evaluate any additional claim rules on the issuer.
6. If the method requires scopes, check that the token's `scope` or `scp` claim carries **at least one** of them.
7. On success, pass the claims to the integration. Missing, malformed, expired, or untrusted tokens get `401`; a valid token that misses a required scope or claim rule gets `403`. The `WWW-Authenticate` header (RFC 6750) carries the reason.

The limits and constraints are worth a table.

| Item | Value |
|---|---|
| Issuers per authorizer | 1–10 (you can run two providers during a migration) |
| Audiences per issuer | 1–100 |
| Additional claim rules per issuer | Up to 10, one expected value per rule, exact and case-sensitive |
| Authorizer configuration size | Up to 350 KB |
| Authorizers per API | 10 |
| Signing algorithms | `RS256`, `RS384`, `RS512`, `ES256`, `ES384`, `ES512` |
| Rejected tokens | HMAC (`HS256` etc.) and `alg: none` |
| Token header | `kid` is required (some providers omit it by default) |
| JWKS cache | Up to 1 hour, best effort; an unseen `kid` triggers a refetch |
| Revocation check | None. A token is valid until `exp`, so keep lifetimes short for sensitive work |

The point that catches people most is that **the issuer's OIDC discovery document (`/.well-known/openid-configuration`) and key set must be reachable from the public internet, even for private APIs**. If an internal IdP is blocked from public access, creating or updating the authorizer itself fails. The `issuer` value must match the token's `iss` exactly, including a trailing slash.

Create one with the CLI like this.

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

Validated claims are read in mapping templates as `$context.authorizer.claims.sub`, and Lambda proxy integrations receive them in `event.requestContext.authorizer.claims`. **HTTP proxy integrations do not forward claims automatically**, so map what you need into headers, for example `integration.request.header.x-caller` to `context.authorizer.claims.sub`. You can try an authorizer before deploying with Test authorizer in the console or `test-invoke-authorizer`, but that test skips method scopes, so to check scopes you have to call the deployed method.

### 2.3 Lambda authorizers — why AWS recommends REQUEST

There are two kinds, and AWS recommends the **`REQUEST` authorizer** because it supports multiple identity sources and separate cache keys.

| Item | `REQUEST` | `TOKEN` |
|---|---|---|
| Input | Combination of headers, query strings, stage variables, and `$context` | A single bearer token |
| Cache key | The identity sources you specify, in order | The token header value |
| Regex pre-validation of the token | No | `IdentityValidationExpression` supported |
| When an identity source is missing | `401` without calling Lambda | `401` when the header is absent |
| Main use | Fine-grained policies per path and method | Simple token validation |

Caching defaults to **300 seconds**, up to **3600 seconds** (1 hour); the API disables caching with `authorizerResultTtlInSeconds` set to `0` (in the console you turn caching off and use a value from 1 to 3600). JWT authorizers do not have this setting at all. A Lambda authorizer must return `principalId`, a `policyDocument` (`execute-api:Invoke` Allow or Deny), and optionally `context`.

### 2.4 The 403 "User is not authorized to access this resource" cache trap

Turn on caching for a Lambda authorizer and attach it to a `{proxy+}` path or several methods, and this happens. The first request, `GET /prod/users`, succeeds and the authorizer returns an IAM policy with **that request's method and path baked in**, such as `arn:aws:execute-api:...:api-id/prod/GET/users`. That policy is cached for the TTL. When the same token calls `GET /prod/orders` or `POST /prod/users`, the cached policy's Resource does not match the request ARN, and the gateway returns **`403 User is not authorized to access this resource` without calling Lambda again**. CloudWatch logs carry no separate clue.

There are three fixes.

1. Have the authorizer take only the API ID from `event.methodArn` and return the **wildcard `arn:aws:execute-api:region:account:api-id/*/*`**. If you enable caching, this is what the documentation requires.
2. Disable caching or keep the TTL short; if you need fine-grained policies, put the path and method into a `REQUEST` authorizer's identity sources to **separate the cache keys**.
3. If the cache is already poisoned, clear it with `flush-stage-authorizers-cache` (propagation takes a few seconds).

```javascript
// With caching on, build the policy from a wildcard, not the first request ARN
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

## 3. Private integrations and VPC Link v2 — direct ALB, the 60-day INACTIVE state

### 3.1 VPC Link v1 and v2

VPC Link is how you attach an ALB or NLB inside a VPC to API Gateway. The difference between v1 and v2 is one sentence: **whether you still have to go through an NLB**.

| Item | VPC Link v1 | VPC Link v2 |
|---|---|---|
| Status | Legacy (supported, but do not create new ones) | Current standard |
| Target | Network Load Balancers only | ALB and NLB directly; Cloud Map for HTTP APIs |
| API types | REST | Both REST and HTTP APIs |
| API used | `apigateway` (v1) | `apigatewayv2` |
| Subnet and security group changes | — | **Cannot change after creation (immutable)** |
| Account constraint | — | Load balancer, VPC Link, and API must be in the **same AWS account** |

VPC Link v2 connects straight to the internal ALB in front of an ECS or EKS service, removing a whole NLB tier from designs that needed one. Since November 21, 2025, **REST APIs also support private integrations over VPC Link v2**. HTTP APIs have used VPC Link v2 for longer and support ALB, NLB, and Cloud Map (REST APIs do not support Cloud Map).

### 3.2 Operational constraints — outages caused by 60 days of no traffic

These lines in the documentation deserve a second read.

- When you create a VPC Link, API Gateway **creates and manages ENIs** in your account. It takes **a few minutes** to go from `PENDING` to `AVAILABLE`.
- **After 60 days with no traffic it becomes `INACTIVE`, and API Gateway deletes all of its ENIs.** In that state, requests depending on the VPC Link **fail**. When traffic returns, API Gateway reprovisions the ENIs, which takes **a few minutes**.
- Subnets and security groups cannot be changed after creation, so moving subnets means creating a new VPC Link and switching the integration's connection ID.
- Quotas are **20 VPC Links** per account per Region for REST APIs and **10** for HTTP APIs, with 10 subnets per VPC Link (HTTP API). All can be increased.
- VPC Link v2 supports specific Availability Zones per Region. Seoul (`ap-northeast-2`) supports `apne2-az1`, `az2`, and `az3`.

`INACTIVE` bites in development and staging most often. After a few quiet weeks the first request fails with 503 or 504, and a few minutes later it works fine. Monitor the `VpcLink` status with a CloudWatch alarm, or keep synthetic health traffic flowing, when release intervals are long.

### 3.3 REST API and HTTP API configure the same ALB differently

Even for the same ALB, the CLI arguments differ. REST API puts the **full load balancer ARN** in `integration-target` and uses `uri` for the Host header and HTTPS SNI verification. HTTP API puts the **listener ARN** in `integration-uri`.

```bash
# 1) Create a VPC Link v2 (same apigatewayv2 API for REST and HTTP)
LINK_ID=$(aws apigatewayv2 create-vpc-link \
  --name orders-vpclink \
  --subnet-ids subnet-aaaa subnet-bbbb \
  --security-group-ids sg-12345678 \
  --query 'VpcLinkId' --output text)

# 2) REST API: ALB ARN in integration-target, uri for Host and SNI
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

# 3) HTTP API: ALB listener ARN in integration-uri
aws apigatewayv2 create-integration \
  --api-id abcdef \
  --integration-type HTTP_PROXY \
  --integration-method GET \
  --connection-type VPC_LINK \
  --connection-id "$LINK_ID" \
  --payload-format-version 1.0 \
  --integration-uri 'arn:aws:elasticloadbalancing:ap-northeast-2:111122223333:listener/app/orders/1234567891011/0467ef3c8400ae65'
```

Private integration traffic uses HTTP by default. For HTTPS, REST APIs put a secure server name into the `uri` (`https://...`), and HTTP APIs use the TLS configuration. HTTP API private integrations include the **stage name** at the front of the path sent to the backend (`test/route-path`). If the backend does not expect it, overwrite the request path with `$request.path` in parameter mapping. If a REST API still uses a VPC Link v1, switch the connection to the v2 ID in the console or with `update-integration`, then redeploy.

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

## 4. Throttling, quotas, and timeouts — token bucket, 29 seconds, response streaming

### 4.1 Throttling applies in four layers

API Gateway uses a token bucket algorithm and returns `429 Too Many Requests` when requests exceed the limit. The documentation states plainly that throttles and quotas are **best-effort targets**, not guaranteed ceilings. Settings apply from the narrowest scope to the widest.

1. Per-client and per-method throttles in a usage plan (keyed by API key)
2. Per-method throttles on the stage
3. Account-level throttle per Region
4. The AWS Regional throttle limit (not customer-changeable)

| Layer | Default | Adjustable |
|---|---|---|
| Account per Region (HTTP, REST, WebSocket, callbacks combined) | **10,000 RPS**, token bucket up to **5,000** | Increase via Service Quotas |
| Burst capacity | 5,000 (set by AWS for the RPS quota) | **Customers cannot request a change** |
| 13 smaller Regions | 2,500 RPS, burst 1,250 | Increase on request |
| Stage and method | Configured value (at or below account) | Yes |
| Per client in a usage plan | Configured value (at or below account) | Yes |

The 2,500 RPS / 1,250 burst Regions are Cape Town, Milan, Jakarta, UAE, Hyderabad, Melbourne, Spain, Zurich, Tel Aviv, Calgary, Malaysia, Thailand, and Mexico Central. The docs also note that APIs whose integration timeout was raised above 29 seconds may see a smaller account-level throttle increase than APIs with short timeouts and small payloads.

### 4.2 Usage plans and API keys — the REST API advantage

None of this exists on HTTP APIs. A usage plan sets **throttle (rate and burst)** and **quota (day, week, month)** per API key, which is how you give customer tiers different limits. Related quotas are 10,000 API keys per account per Region, 300 usage plans per account per Region, 10 usage plans per API key, and 20 method-level throttle settings per stage.

```bash
aws apigateway create-usage-plan --name partner-gold \
  --throttle burstLimit=200,rateLimit=100 \
  --quota limit=500000,period=MONTH --api-stages apiId=a1b2c3d4e5,stage=prod

aws apigateway create-api-key --name partner-a --enabled
aws apigateway create-usage-plan-key --usage-plan-id <plan-id> \
  --key-id <key-id> --key-type API_KEY
```

If a key leaks you can disable it or change the plan, but a key is a **limit identifier, not an authentication mechanism**. Put JWT or a Lambda authorizer in front for authentication.

### 4.3 Timeout and payload limits

| Item | REST API | HTTP API |
|---|---|---|
| Payload limit | 10 MB (not adjustable) | 10 MB (not adjustable) |
| Integration timeout | 50 ms–**29 s** (default 29 s) | **Fixed at 30 s** |
| Timeout increase | Regional and Private yes, Edge no | No |
| Header size | 20,480 bytes combined (private API 8,000) | 10,240 bytes for request line and headers |
| Idle connection timeout | 310 seconds | — |
| Cacheable response size | 1 MB (after compression) | — |

You can raise the integration timeout of Regional and Private REST APIs with Service Quotas, but it **may require reducing your Region-level throttle quota**. Edge-optimized REST APIs cut off at 29 seconds. If a Lambda proxy function runs for 30 seconds and the gateway gives up at 29, the client sees a 504.

### 4.4 Response streaming — getting around 29 seconds and 10 MB

Response streaming arrived on November 19, 2025, and turns on when you set the integration's response transfer mode to `STREAM` (the default is `BUFFERED`).

| Item | `BUFFERED` (default) | `STREAM` |
|---|---|---|
| Supported APIs | All APIs | **REST APIs only** |
| Integration types | All | `HTTP_PROXY`, `AWS_PROXY` (Lambda proxy, private HTTP proxy included) |
| Maximum duration | 29 seconds | **Up to 15 minutes** |
| Idle timeout | — | **5 minutes** for Regional and Private, **30 seconds** for Edge |
| Response size | 10 MB | Can exceed 10 MB, but **beyond the first 10 MB it is limited to 2 MB/s** |
| Stage cache | Supported | **Not supported** |
| Content encoding, VTL response transformation | Supported | **Not supported** (compress in the integration) |
| Request streaming | — | Not supported |
| Binary responses | Requires binaryMediaTypes | Works without configuration |
| Billing | One request | Response size **rounded up to 10 MB** |

Three good uses: streaming tokens from a generative AI chatbot (better time to first byte), long-running jobs that report progress over SSE, and large images, video, or audio without an S3 presigned URL. Watch out that edge-optimized endpoints have a 30-second idle timeout, so a stream that goes quiet for 30 seconds is cut. Use a Regional REST API instead, or put CloudFront in front of the Regional API and raise the origin response timeout.

When you switch to `STREAM`, any custom integration timeout is removed and API Gateway streams for up to 5 minutes by default. Set `timeoutInMillis` again, up to 900000 (15 minutes), to go longer. Response streaming cannot be combined with features that buffer the whole response (endpoint caching, content encoding, VTL response transformation). Also note that when the client or Lambda connection closes on timeout, **the Lambda function may keep running**, and an HTTP proxy integration does not send the status code or headers until it has received all headers from the backend.

```bash
# Switch the response transfer mode to STREAM (redeploy required)
aws apigateway update-integration \
  --rest-api-id a1b2c3d4e5 \
  --resource-id aaa111 \
  --http-method GET \
  --patch-operations "op='replace',path='/responseTransferMode',value=STREAM"

# For a Lambda proxy, also change the URI to the streaming invocation path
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

## 5. Operations and security — logs, cache, WAF, TLS policies, API Portal, MCP

### 5.1 Logs and metrics

REST APIs support access logs (CloudWatch Logs and Firehose), execution logs, and X-Ray tracing, while HTTP APIs support access logs (CloudWatch Logs) and metrics only. With execution logging on, a JWT authorizer logs a **claims summary without the raw token**. Data trace logging masks the `Authorization` header but **not custom headers**, so if your API reads the token from a header such as `X-Token`, leave data trace logging off.

| Metric | Support | Meaning |
|---|---|---|
| `Count` | Both | Number of requests |
| `4XXError`, `5XXError` | Both (`4xx`, `5xx` on HTTP API) | Gateway and integration errors |
| `Latency`, `IntegrationLatency` | Both | End-to-end and backend latency |
| `CacheHitCount`, `CacheMissCount` | REST API only | Stage cache hits and misses |

Detailed metrics (`DetailedMetricsEnabled`) cost extra, so start with stage-level metrics and enable detail only on the stages that need it.

### 5.2 REST API cache — default TTL 300 seconds, 1 MB limit

Caching is provisioned per stage. The default TTL is **300 seconds**, maximum 3600 seconds, and `0` disables it. When caching is on, **only GET methods are cached by default**; other methods need a method override. The cacheable response is **1 MB after compression**. Creating or deleting a cache takes about 4 minutes, and changing the cache capacity deletes all cached data. Check hits with `CacheHitCount` and `CacheMissCount`, never with CloudFront's `X-Cache` header. The cache key can include headers, query strings, and path parameters; leave `Authorization` out of the key and responses can mix across users.

### 5.3 WAF, resource policies, mutual TLS

- **AWS WAF** attaches directly to a REST API stage. HTTP APIs do not support WAF directly, so put CloudFront in front and apply WAF there.
- **Resource policies** exist only on REST APIs and restrict callers by VPC endpoint, source IP, or account.
- **Mutual TLS (mTLS)** works on both REST and HTTP APIs, with up to 1,000 certificates (1 MB total) in the truststore.

### 5.4 Custom domains, routing rules, TLS policies

Since June 3, 2025, REST API custom domains support **routing rules**: a combination of a request header (`version: v1`) and a base path (`/users`) sends traffic to a specific stage, giving you version switches and A/B tests without API mappings. Routing rules are evaluated before API mappings, and a domain allows 50 rules (adjustable). HTTP and WebSocket APIs cannot be routing rule targets, and a domain that mixes REST and HTTP API mappings cannot use routing rules. Dual-stack (IPv4 and IPv6) has been available for APIs and custom domains since March 28, 2025.

Start with the default TLS policy. A newly created REST API still defaults to **`TLS_1_0`** for Regional and Edge and `TLS_1_2` for Private APIs; custom domains default to `TLS_1_2`. The enhanced policies added on November 19, 2025 all start with `SecurityPolicy_`.

Every policy name carries the `SecurityPolicy_` prefix (for example `SecurityPolicy_TLS13_1_3_2025_09`); the table drops the prefix.

| Policy name (without `SecurityPolicy_`) | Minimum TLS and feature |
|---|---|
| `TLS13_1_3_2025_09` | TLS 1.3 only (rejects TLS 1.2 and 1.0) |
| `TLS13_1_3_FIPS_2025_09` | TLS 1.3, FIPS 140 validated module |
| `TLS13_1_2_PFS_PQ_2025_09` | TLS 1.2, perfect forward secrecy plus hybrid post-quantum key exchange |
| `TLS13_1_2_FIPS_PFS_PQ_2025_09` | TLS 1.2, FIPS, PFS, and PQ |
| `TLS13_1_2_2021_06` | TLS 1.2, earlier enhanced policy |

To use a `SecurityPolicy_` policy you must also set the **endpoint access mode**. `STRICT` checks that the request came from the same endpoint type (SNI host match for Regional and Private, CloudFront domain fronting protection for Edge). A policy change takes about 15 minutes, and you cannot move directly from `TLS_1_0` to `TLS_1_2`. HTTP and WebSocket APIs support only `TLS_1_2`, and API Gateway egress supports only TLS 1.2.

### 5.5 API Portal and API Gateway Portals — two similarly named products

| Item | API Gateway Portals (2025-11-19) | API Portal (2026-11-23) |
|---|---|---|
| Purpose | Publish your APIs as a developer portal for customers | Discover, assess, and document APIs across an account or organization |
| Sources | Products you build on API Gateway | REST APIs, ALB, CloudFront |
| Discovery | None (you assemble it) | Configuration and traffic logs; shadow APIs to managed |
| Security posture | None | Authentication, request validation, throttling, TLS, WAF findings |
| AI endpoint identification | None | MCP, A2A, and LLM-backed endpoints |
| Not included | — | HTTP and WebSocket APIs are not discovered |
| Pricing | `$125`/month (10 PortalProducts, 40 endpoints each), extra product `$12.50` | Discovery `$40`/month (400 APIs included) plus `$0.10` each; documentation portal `$125`/month (400 included) plus `$0.30` each |

API Portal is available in 30-plus Regions including Seoul. Initial discovery can take up to 24 hours to fill the inventory, and deleted or idle APIs stay for about 30 days. `ANY` methods and `{proxy+}` paths are not discovered from configuration until real traffic reveals the concrete method and path. The two products are separate: APIs published in an existing API Gateway Portal do not automatically become managed APIs in API Portal.

### 5.6 Exposing REST APIs as MCP tools — Bedrock AgentCore Gateway targets

Since December 2, 2025, you can register a stage of a REST API as a target of Amazon Bedrock AgentCore Gateway. AgentCore Gateway translates MCP requests into HTTP requests, so agents list documentation with `tools/list` and call the API with `tools/call`. The constraints:

- **Public REST APIs only**, and the default endpoint cannot be disabled.
- Every method needs an `operationName`, or a name override when you add the target (that name becomes the tool name).
- Outbound auth can be `API_KEY`, `NO_AUTH`, or `GATEWAY_IAM_ROLE` only.
- **APIs protected by a Cognito user pool or Lambda authorizer cannot be reached by MCP clients.**
- The API and the AgentCore Gateway must be in the same account and Region.

## 6. Troubleshooting table and checklist

### 6.1 Diagnostic commands

```bash
# Test an authorizer (skips method scopes)
aws apigateway test-invoke-authorizer --rest-api-id a1b2c3d4e5 \
  --authorizer-id <authorizer-id> --headers Authorization="Bearer <token>"

# Clear Lambda authorizer cache
aws apigateway flush-stage-authorizers-cache --rest-api-id a1b2c3d4e5 --stage-name prod

# Check VPC Link state (INACTIVE or AVAILABLE)
aws apigatewayv2 get-vpc-link --vpc-link-id <vpc-link-id> --query 'VpcLinkStatus'

# Check account throttle settings
aws apigateway get-account --query 'throttleSettings'

# Read 4XX and integration latency metrics
aws cloudwatch get-metric-statistics --namespace AWS/ApiGateway \
  --metric-name IntegrationLatency --dimensions Name=ApiName,Value=orders \
  --start-time 2026-12-31T00:00:00Z --end-time 2026-12-31T01:00:00Z \
  --period 60 --statistics p95
```

### 6.2 Troubleshooting by symptom

| Symptom | Cause | Fix |
|---|---|---|
| 403 "not authorized to access this resource" only on other paths | Lambda authorizer cache holds a policy for the first request ARN | Return a wildcard `*/*` policy, separate cache keys, or `flush-stage-authorizers-cache` |
| Authorizer create or update fails | Issuer discovery document is not publicly reachable | Expose `/.well-known/openid-configuration` and JWKS over public HTTPS |
| Every token gets 401 | `issuer` setting and the token's `iss` differ by a trailing slash | Decode a token and copy `iss` exactly |
| Newly issued tokens intermittently 401 | Clock difference over 60 seconds | Sync clocks with NTP |
| 401 after a key rotation | No `kid`, algorithm missing from `defaultAlgorithms`, old key deleted too early | Include `kid`, add the algorithm, keep the old key until tokens expire |
| Valid token gets 403 | `scope` or `scp` lacks the method scope, additional claim mismatch (case) | Decode the token and check scopes and claims; handle `roles` separately |
| Revoked token still works | JWT authorizers do not check revocation | Short access token lifetimes, or a Lambda authorizer |
| Intermittent 429 | Account 10,000 RPS or 5,000 burst exceeded, or stage or usage plan limit | Exponential backoff with jitter, Service Quotas increase, split per-client limits |
| 504 at about 29 seconds | Integration slower than 29 seconds | Raise the timeout for Regional or Private, or use async or response streaming |
| 413 or a truncated response | 10 MB payload limit | S3 presigned URL, or REST response streaming |
| Stream cut at 30 seconds | Edge-optimized idle timeout is 30 seconds | Use a Regional REST API or raise the CloudFront response timeout |
| Private integration 503 or 504 after a long idle | VPC Link went `INACTIVE` and its ENIs were deleted | Wait a few minutes for reprovisioning; alarm on status |
| Private integration keeps returning 503 | Cross-account resource, security group or NACL blocking, subnet outside supported AZs | Same account, check SG inbound rules and subnet AZs |
| HTTP API private integration path includes the stage name | HTTP API sends the stage prefix to the backend | Overwrite the request path with `$request.path` in parameter mapping |
| Cache enabled but hit count is 0 | Not a GET, TTL 0, key parameters or auth header, response over 1 MB | Check method override, redesign TTL and cache key |
| Cannot attach a WAF rule to an HTTP API | HTTP API does not support WAF | Put CloudFront in front and attach WAF to CloudFront |

### 6.3 A 12-item production checklist

1. **Did the requirements pick the API type?** REST if you need API keys, WAF, cache, or private endpoints; otherwise HTTP API.
2. **Did you do the metering math?** HTTP API 512 KB increments; REST response streaming rounds up to 10 MB.
3. **If you only need token validation, did you use a JWT authorizer?** Lambda authorizer only when custom logic is needed.
4. **Did you check the JWT settings?** Issuer, audience, allowed algorithms, `kid`, 60-second skew, 1-hour JWKS cache.
5. **Is the OIDC discovery document publicly reachable even for private APIs?**
6. **If Lambda authorizer caching is on, does the policy use the `*/*` wildcard?**
7. **Did you fix the VPC Link v2 subnets and security groups up front?** They cannot change after creation.
8. **Are you alarming on VPC Link `INACTIVE` (60 days without traffic)?**
9. **For paths beyond 29 seconds or 10 MB, did you design response streaming or an async pattern?**
10. **Did you split throttling between the account limit and per-client limits?** The burst quota cannot be raised on request.
11. **Did you replace the REST API default TLS policy (`TLS_1_0`) with an enhanced one?** Include the endpoint access mode.
12. **Did you add logs, metrics, and alarms (4XX, 5XX, IntegrationLatency, VpcLink status)?**

### 6.4 Closing

Most API Gateway decisions turn on which API type supports a feature, not on whether the feature exists. JWT authorizers now work on REST APIs, ALB private integrations removed the NLB through VPC Link v2, and response streaming opened the 29-second and 10 MB walls. Each of those features arrived with its own price, constraint, and cache trap. For Lambda cold starts and RDS Proxy, see [Lambda cold starts, concurrency, and RDS Proxy](/en/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/); for CloudFront cache keys and OAC, see [CloudFront in practice](/en/posts/aws-cloudfront-caching-oac-edge-functions-design/); for network costs inside and outside a VPC, see [VPC, NAT Gateway, and PrivateLink](/en/posts/aws-vpc-nat-gateway-privatelink-networking-design/); for staged policy evaluation, see [IAM least privilege and STS](/en/posts/aws-iam-least-privilege-policy-evaluation-sts-design/); and for token refresh design, see [JWT refresh token design](/en/posts/jwt-refresh-token-design/). For the compute tier behind the API, read [ECS Fargate architecture](/en/posts/aws-ecs-fargate-architecture-deployment-scaling-design/); for rate limit design, [API rate limiting](/en/posts/api-rate-limiting-design/); and for streaming connection choices, [SSE vs WebSocket](/en/posts/sse-vs-websocket-realtime-design/).
