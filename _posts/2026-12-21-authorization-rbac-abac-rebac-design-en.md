---
layout: post
title: "Authorization in Practice: RBAC, ABAC, ReBAC, OpenFGA, OPA, Spring Security 7 & RLS"
summary: "From authentication vs authorization to RBAC, ABAC, and ReBAC choices, OpenFGA 1.23, OPA 1.23, Spring Security 7.2, and PostgreSQL RLS performance traps."
image: /img/og/authorization-rbac-abac-rebac-design-en.png
image_alt: "Authorization in Practice: RBAC, ABAC, ReBAC, OpenFGA, OPA, Spring Security 7 & RLS"
category: Dev
lang: en
ref: authorization-rbac-abac-rebac-design
permalink: /en/posts/authorization-rbac-abac-rebac-design/
---

<dl class="facts">
  <div><dt>OpenFGA</dt><dd>v1.23.1</dd></div>
  <div><dt>OPA</dt><dd>v1.23.3</dd></div>
  <div><dt>Security</dt><dd>7.2.1</dd></div>
  <div><dt>DB isolation</dt><dd>RLS</dd></div>
</dl>

Authorization incidents rarely start with "we forgot to verify the token." They look like **authentication passed, but authorization was missing somewhere, or only checked in the wrong layer**. The JWT signature is valid, yet another tenant's document ID still returns 200. The admin role check exists, but nothing enforces "only documents I created." Authorization does not end at a single middleware like authentication does: it is a design problem that threads together model choice, a policy engine, framework integration, and database isolation.

This article uses the baselines of December 2026 — **OpenFGA v1.23.1** (2026-12-10), **OPA v1.23.3** (2026-12-16), **Spring Security 7.2.1** (2026-12-18; Spring Boot 4.2.0 ships 7.2.0), and **PostgreSQL 18** — and lays out authorization design in six parts.

1. Authentication vs authorization, and how to choose RBAC, ABAC, or ReBAC
2. OpenFGA v1.23.1 — ReBAC modeling, queries, and consistency
3. OPA v1.23.3 — Rego v1 and v2, policy bundles, and security notes
4. Spring Security 7.2 — method security and a custom `AuthorizationManager`
5. PostgreSQL RLS performance traps and indexing patterns
6. A layered authorization architecture, operations, and a migration checklist

For the authentication side (login and tokens), I assume the ground covered in [OAuth 2.0 and OIDC in Practice](/en/posts/oauth2-oidc-pkce-bff-design/) and [JWT Authentication and Refresh Token Rotation in Practice](/en/posts/jwt-refresh-token-design/). Tenant isolation is covered in [Multitenancy in Practice](/en/posts/multitenancy-architecture-design/), and indexing in [PostgreSQL Index Design in Practice](/en/posts/postgresql-index-design/).

## 1. Where Authentication Ends and Authorization Begins: RBAC, ABAC, ReBAC

### 1.1 Authorization starts where authentication ends

- **Authentication**: "Who are you?" Answered by an OIDC `id_token`, a JWT access token, or a session cookie.
- **Authorization**: "May you perform this action on this resource?" The inputs are the subject, the action, the resource, and context such as time, IP, or MFA state.

HTTP status codes separate the two failures. Under RFC 9110, `401 Unauthorized` means credentials are missing or invalid and must come with a `WWW-Authenticate` header. `403 Forbidden` means you are authenticated but not allowed. When the existence of a resource must stay hidden, teams answer 404 instead of 403 (for example, another tenant's document ID).

A token is an input to authorization, not a decision. Claims such as `sub`, `aud`, `scope`, `roles`, and `tenant_id` are **a snapshot at issuance**, so a revoked permission stays valid until the token expires. Decisions that need freshness must come from a policy decision point (PDP) or the database, not from token claims. Where to store tokens and how to invalidate them immediately is covered in [JWT Authentication and Refresh Token Rotation in Practice](/en/posts/jwt-refresh-token-design/) through mechanisms like `jti` deny lists and `token_version`.

### 1.2 RBAC: roles, permissions, and hierarchies

**RBAC (Role-Based Access Control)** attaches permissions to roles and roles to users. The NIST RBAC model (1996; ANSI INCITS 359-2004) defines core RBAC plus role hierarchies and separation of duty (static and dynamic SoD).

- **Where it fits**: feature permissions in an admin console, job-based separation inside an organization, coarse route guards (`/api/admin/**` requires `ROLE_ADMIN`).
- **Limit 1 — role explosion**: tenant × organization × project × exception combinations multiply into hundreds of roles. A role tied to a single resource, like "approver on this project," must be granted per user and project, which static roles cannot sustain.
- **Limit 2 — per-object ownership**: conditions like "only documents I created" or "only documents shared with me" cannot be expressed without a role per user.
- **Limit 3 — no context**: "two approvers outside business hours," "amounts above 10 million KRW need finance," or "only from the corporate IP range" are not natural in role definitions alone.

### 1.3 ABAC: policies over attributes and conditions

**ABAC (Attribute-Based Access Control)** evaluates policies from attributes of the subject (`user.department`, clearance, `mfa`, `tenant_id`), the resource (`resource.classification`, owner, `tenant_id`), the action, and the environment (`context.time`, IP, geo). NIST SP 800-162 (2014) is the reference document.

- **Strength**: it expresses conditions and context directly and separates policy from code. Tenant, organization, and amount limits can live in one policy language.
- **Weakness**: the trustworthiness of attributes is a human problem. If `user.department` changed in yesterday's reorg and the policy input is stale, the decision is stale too. Policies that grow large become hard to test, debug, and audit, and every decision needs attribute lookups.
- **Where it fits**: environmental conditions such as time, network, amount, or risk; regulatory policies (WORM, consent-based access); organizations that must ship the same policy across many services.

### 1.4 ReBAC: deriving permissions from a relationship graph

**ReBAC (Relationship-Based Access Control)** comes from Google's **Zanzibar** (USENIX ATC 2019). It does not express permission as a user's attribute or role but as **relationships between objects and users**.

- Relationship tuples look like `object#relation@user`, for example `document:roadmap#viewer@user:anne`, `document:roadmap#viewer@group:eng#member`, or `folder:docs#viewer@user:*`.
- Permissions are derived through union, intersection, and exclusion of relations, plus inheritance (`viewer from parent`): "a folder viewer is a document viewer," "group members are editors, editors are viewers."
- **ListObjects** ("which documents can anne see?") is a first-class query alongside Check ("can anne see this document?"). This is natural for products with sharing: documents, drives, project management, SaaS memberships.

The limitation is time and attribute conditions. "Only for 24 hours after the grant" is awkward in a pure relationship model, so you combine **conditional relationships** (section 2.6) or an ABAC engine. As the graph deepens or widens, query cost grows, and the consistency between domain data and the tuple store must be maintained with something like an outbox ([Transactional Outbox Pattern in Practice](/en/posts/transactional-outbox-pattern/)).

### 1.5 Comparing the three models and choosing

| Model | Decision inputs | Strengths | Weaknesses | Typical use |
|---|---|---|---|---|
| RBAC | user → role → permission, role hierarchy | Simple, fast, easy to reason about | Role explosion; weak on object ownership and context | Admin consoles, route-level access control |
| ABAC | subject, resource, action, environment attributes | Conditions, context, regulatory policies | Attribute trust, policy complexity, lookup cost | Amount limits, business hours, IP, risk policies |
| ReBAC | object-user relationship tuples, inheritance | Sharing, ownership, reverse queries | Limited condition expressiveness, graph cost, sync | Document sharing, org/team/project membership |

```mermaid
flowchart TD
  A["What input does the decision need?"] -->|"Roles and job duties only"| B["RBAC: roles and permissions, role hierarchy"]
  A -->|"Time, IP, attributes, amounts"| C["ABAC: attribute policy, a PDP such as OPA"]
  A -->|"Per-object owner, sharing, inheritance"| D["ReBAC: relationship tuples and graph, OpenFGA"]
  C --> E["Combine ABAC and ReBAC in one decision path"]
  D --> E
  B --> F["Check whether Spring Security role hierarchy and method security suffice"]
  E --> G["Design caching, consistency, fail-closed, and audit logs together"]
  F --> G
```

In practice you rarely pick one. **RBAC blocks coarse routes, ReBAC or a PDP handles per-object decisions, and OPA policies or conditional relationships add time and attribute conditions.**

## 2. OpenFGA v1.23.1: ReBAC Modeling, Queries, and Consistency

### 2.1 From Zanzibar to OpenFGA

OpenFGA is an open-source authorization engine built by a team with Okta roots, exposing Zanzibar's data model (a tuple store plus userset rewrite rules) as an API. It joined CNCF as a sandbox project in September 2022 and moved to incubating on October 28, 2025. It also underpins Auth0 FGA.

There are four core objects.

- **Store**: an isolation boundary for a tenant or environment.
- **Authorization model**: a versioned document defining types, relations, and conditions (`authorization_model_id`).
- **Relationship tuple**: the stored unit, `object#relation@user`.
- **Query APIs**: Check, BatchCheck, ListObjects, ListUsers, Expand, Read, ReadChanges.

### 2.2 Model DSL: types, relations, and inheritance

The OpenFGA DSL is used in the Playground, CLI, and IDE extensions; the API receives the same content as JSON.

```fga
model
  schema 1.1

type user

type group
  relations
    define member: [user, group#member]

type folder
  relations
    define parent: [folder]
    define owner: [user]
    define editor: [user, group#member] or owner
    define viewer: [user, group#member] or editor or viewer from parent

type document
  relations
    define parent_folder: [folder]
    define owner: [user]
    define editor: [user, group#member] or owner
    define viewer: [user, user:*, group#member] or editor or viewer from parent_folder
    define can_share: owner or editor
    define can_read: viewer
```

- `[user, group#member]` is the **direct relationship type restriction**. Only objects of those types can be written as the user of this relation. A `#` form like `group#member` is a **userset**: everyone who is a member of that group.
- `user:*` is type-bound public access. It expresses "all users" for link sharing, but overuse breaks tenant isolation, so reserve it for genuinely public resources.
- `or`, `and`, and `but not` combine relations; `viewer from parent` references a relation on another object.
- **Separate relations from permissions.** `viewer` is a relation you grant; `can_share` and `can_read` are permissions derived from relations. Because `can_share` has no direct type restriction, it cannot be written as a tuple and is always computed from `owner` and `editor`.
- Writing a model stores a new version. If a request omits `authorization_model_id`, the latest model is used. Pinning the model ID to an application deployment prevents surprises while a model changes mid-rollout.

### 2.3 Relationship tuples and the Write API

A tuple looks like `document:roadmap#owner@user:anne`. A few tuples for the model above:

```text
document:roadmap#owner@user:anne
document:roadmap#viewer@group:eng#member
group:eng#member@user:bob
folder:engineering#viewer@folder:engineering#editor
```

The body of `POST /stores/{store_id}/write` has `writes.tuple_keys` and `deletes.tuple_keys`. What teams often miss is that **the Write API is not idempotent by default**.

- Writing a tuple that already exists, or deleting one that does not, returns an error.
- To allow retries and repeated backfills, set `"on_duplicate": "ignore"` on `writes` and `"on_missing": "ignore"` on `deletes`.
- If one request mixes ignore and error operations, the stricter error behavior wins, and any failed item rolls back the whole transaction.
- A single Write request is capped at **100 tuples** by default (`max-tuples-per-write`). Split large backfills.

### 2.4 Check, BatchCheck, ListObjects: which API answers which question

| API | Question | Practical notes |
|---|---|---|
| Check | "Does user:X have relation Y on object:Z?" | Single decision; resolves the model's rewrite rules, not just tuple existence |
| BatchCheck | "Many (user, relation, object) checks at once" | Default **50** per request (`max-checks-per-batch-check`); every item needs a unique `correlation_id` (up to 36 chars). The docs note that below 10 checks, parallel Check calls may be faster |
| ListObjects | "Which objects of type T does user:X have relation Y with?" | Reverse query; paginated (`page_size`, `continuation_token`) |
| ListUsers | "Who has relation Y on object:Z?" | When you need the user list |
| Expand | "Which tree makes this relation true?" | Debugging and explanation |
| Read / ReadChanges | Stored tuples / change log | Sync, audit, rebuild |

```json
{
  "tuple_key": {
    "user": "user:anne",
    "relation": "can_read",
    "object": "document:roadmap"
  },
  "contextual_tuples": [],
  "context": {},
  "consistency": "MINIMIZE_LATENCY"
}
```

- **Mixing search and authorization** is the most common trap. Calling Check for each of N documents on a list screen creates N+1 calls. Use `ListObjects` for IDs, or filter and sort in the database first and then use `BatchCheck` — the "search with permissions" pattern.
- **Contextual tuples** are temporary tuples valid for one request. They can be attached to Check, BatchCheck, ListObjects, ListUsers, and Expand; when the same tuple exists in the database, the request's tuple takes precedence. Use them for unsaved relationships like a draft share. The docs state a limit of **100 contextual tuples** per request.
- Check does not tell you "why it was denied." Use Expand or model tests (`fga model test`) to debug policies.

### 2.5 Consistency: no Zookie yet, use the consistency preference

Zanzibar's paper has **Zookies**, consistency tokens returned by Write. But OpenFGA's official documentation (updated 2026-09) says "OpenFGA is considering a similar feature in future releases." **OpenFGA has no Zookie today.** Instead, every request takes a `consistency` preference.

| Value | Behavior |
|---|---|
| `MINIMIZE_LATENCY` (default) | Serve from the cache when the cache is enabled |
| `HIGHER_CONSISTENCY` | Skip the cache and query the database (the primary, if a replica is configured) |

- **Caching is off by default.** With caching off, even `MINIMIZE_LATENCY` is strongly consistent. The trouble starts when the Check caches (`check-query-cache-enabled`, `check-iterator-cache-enabled`) are turned on: right after a tuple write, a `MINIMIZE_LATENCY` Check on the affected relation may return a cached, stale answer.
- The practical pattern follows the docs: **decide at runtime from the resource's modified time.** When sharing changes, update the domain row's `modified_at`; if the resource changed within the cache TTL, use `HIGHER_CONSISTENCY`. Attaching `HIGHER_CONSISTENCY` to every request is expensive.
- **Read replicas**: v1.22.0 added MySQL read replicas (`--datastore-secondary-uri`), and PostgreSQL has the same setup. Non-`HIGHER_CONSISTENCY` reads go to the replica, and `GetStore`, `ListStores`, `ReadAssertions`, `ReadAuthorizationModel(s)`, `FindLatestAuthorizationModel`, and `ReadChanges` **always hit the replica regardless of consistency**. With replication lag, a read right after a write can see old data.
- When using conditional relationships with caching, check the security history. 1.13.1 fixed wrong cached results for Check with conditions and caching enabled (CVE-2026-33729); 1.14.0 fixed BatchCheck items duplicated on the same tuple (CVE-2026-34972). Stay on v1.23.1 or later.

```mermaid
sequenceDiagram
  participant App as Application
  participant FGA as OpenFGA
  participant DB as PostgreSQL
  App->>FGA: Write tuple, document:roadmap viewer to group:eng member
  FGA->>DB: Persist tuple transaction
  DB-->>FGA: Commit
  FGA-->>App: 200 OK
  App->>FGA: Check user:anne, can_read, document:roadmap, HIGHER_CONSISTENCY
  FGA->>DB: Read directly, skip cache
  DB-->>FGA: Rows for relationship evaluation
  FGA-->>App: allowed true
  Note over App,FGA: MINIMIZE_LATENCY can miss a just-written tuple when the cache is enabled
```

### 2.6 Conditional relationships: adding ABAC through CEL

Conditional relationship tuples attach a CEL expression to a relation, expressing "the relationship exists, but only while the condition holds." This is the most practical way to blend ABAC into a Zanzibar-style engine.

```fga
type document
  relations
    define viewer: [user with non_expired_grant]

condition non_expired_grant(current_time: timestamp, grant_time: timestamp, grant_duration: duration) {
  current_time < grant_time + grant_duration
}
```

When writing the tuple, include the condition name and the stored context.

```json
{
  "writes": {
    "tuple_keys": [
      {
        "user": "user:anne",
        "relation": "viewer",
        "object": "document:roadmap",
        "condition": {
          "name": "non_expired_grant",
          "context": {
            "grant_time": "2026-12-20T00:00:00Z",
            "grant_duration": "24h"
          }
        }
      }
    ]
  }
}
```

- Queries such as Check, ListObjects, and ListUsers send `current_time` in the request `context`. The tuple's stored context and the request context are merged, and **when a key exists in both, the stored context wins**.
- Supported parameter types are `int`, `uint`, `double`, `bool`, `bytes`, `string`, `duration`, `timestamp`, `any`, `list<T>`, `map<T>`, and `ipaddress`. IP allow ranges, time windows, and seat limits can all become conditions.
- Condition context stored on a tuple is capped at 32KB, and the server request limit is 512KB. A missing context parameter fails condition evaluation; 1.22.1 fixed ListObjects returning "Internal Server Error" instead of the condition error.
- **Dynamic Conditions** arrived as an experimental feature in v1.21.0. It needs the experimental flag, so depend on it in production carefully.

### 2.7 Changes through v1.23.1

| Version | Date | Changes that matter in practice |
|---|---|---|
| v1.23.1 | 2026-12-09/10 | PostgreSQL `pgx` v5.13.0: healthy pooled connections closed on request cancellation (#3339), rotated client certificates not applied until restart (#3428) |
| v1.23.0 | 2026-11-20 | Typed query AST and `Querier` interface (#3316 — breaking for library users implementing a custom `RelationshipTupleReader`), CEL dependency moved to `cel.dev/cel-go` v0.33.2 (#3391), `FindLatestAuthorizationModel` reads only the latest model's rows (#3377), grpc-gateway v2.33.0 stops forwarding `Grpc-Metadata-*` and rejects malformed query parameters (#3363) |
| v1.22.0 | 2026-10-06 | MySQL read replicas (`--datastore-secondary-uri`, #3290); minimum Go 1.26.0 |
| v1.21.0 | 2026-09-20 | Dynamic Conditions experimental feature (#3313) |
| v1.14.0 | 2026-04-03 | Built-in Playground off by default and deprecated; BatchCheck duplicate-tuple fix (CVE-2026-34972) |
| v1.13.1 / v1.13.0 | 2026-03 | Wrong cached Check with conditions fixed (CVE-2026-33729) / AuthZEN 1.0 experimental (#2875) |

### 2.8 Modeling and operational traps

- **Do not write permissions as tuples.** Derived permissions like `can_read` and `can_share` are computed by the model; tuples hold facts like `owner`, `editor`, and `viewer`.
- **Domain DB vs tuple consistency**: a domain transaction commit and an OpenFGA write are not one transaction. If the OpenFGA write fails after commit, access stays missing. Pair an outbox with retries and idempotent writes (`on_duplicate: "ignore"`) as in [Transactional Outbox Pattern in Practice](/en/posts/transactional-outbox-pattern/).
- **Orphan tuples**: deleting a document must delete tuples that reference it. Add a periodic reconciliation job that compares `Read` results with domain tables.
- **Deep recursion**: folder trees and nested `group#member` relations grow graph traversal cost. `but not` (blocklists) can exclude more than expected when combined with `group#member`, so keep tests for those cases.
- **Model tests**: use the OpenFGA CLI's `.fga.yaml` tests to run expected decisions per model version in CI. Model changes only add new versions; rollback means pointing back to the previous `authorization_model_id`.

## 3. OPA v1.23.3: Rego v1 and v2, Bundles, and Security Notes

### 3.1 OPA turns decisions into data

**OPA (Open Policy Agent)** is a CNCF graduated project that separates the policy decision point from the application. The application enforces at a policy enforcement point (PEP), assembles input, and sends it to OPA's Decision API (`POST /v1/data/authz/allow`); OPA combines Rego policies with data bundles and returns a decision.

- **Input**: `{"input": {"user": {...}, "action": "...", "resource": {...}, "context": {...}}}`
- **Policy**: Rego modules under `package authz`, plus `data` documents (role matrices, deny lists)
- **Tooling**: `opa eval`, `opa test`, `opa check`, `opa fmt`, `opa build`, the Regal linter
- **Embedding**: compile to Wasm or IR and embed in Envoy, gateways, or services; on Kubernetes, Gatekeeper evaluates admission policies.

If OpenFGA is a store specialized for relationships, OPA is a general engine for arbitrary attributes and policies. You can imitate ReBAC in OPA, but then you own graph data loading, reconciliation, and reverse queries.

### 3.2 Rego v1 baseline: since OPA 1.0.0 (2024-12-20)

OPA 1.0 made the syntax that previously required `import rego.v1` the default.

- **`if`** is mandatory for rule bodies, and **`contains`** for multi-value rules (sets and objects).
- Keywords such as `every` and `in` work without imports.
- Duplicate imports and imports that shadow each other, previously caught only by `opa check --strict`, are errors by default.
- The standard pattern is `default allow := false` for deny-by-default, plus `deny contains msg if { ... }` to build a set of denial reasons.

```rego
package authz

default allow := false

allow if {
    input.action == "document.read"
    some role in input.user.roles
    role in data.role_permissions[input.resource.type].read
    not deny
}

deny contains msg if {
    not input.user.mfa
    input.action == "document.download"
    glob.match("*.secret", ["."], input.resource.name)
    msg := sprintf("MFA is required to download %s", [input.resource.name])
}
```

- `some role in input.user.roles` and `role in data...` use `in` for both membership tests and iteration. The old `some role; input.user.roles[_] == role` collapses to one line.
- A rule holds if at least one binding makes it true. `not deny` is true only when the `deny` set is empty.
- Returning denial reasons as strings lets the API layer reuse them directly in logs and responses.

You can also evaluate a relationship graph as OPA data. `graph.reachable(graph, initial)` is a built-in that returns the set of nodes reachable from the initial nodes.

```rego
is_related(user_id, object_id) if {
    reachable := graph.reachable(data.folder_edges, {object_id})
    some node in reachable
    user_id in data.viewers[node]
}
```

### 3.3 Rego v2: `import rego.v2` (OPA v1.22.0, 2026-10-29)

v1.22.0 added **`import rego.v2`**. One import turns on the `and` and `or` keywords together with the improved `not` semantics. It replaces `future.keywords.and`, `future.keywords.or`, and `future.keywords.not`, and in a v0 module also implies `rego.v1`. It is gated by the `rego_v2_import` capability feature.

```rego
package example

import rego.v2

allow if input.user.admin or not (input.user.suspended or input.user.locked)
```

- A bundle can declare `rego_version: 2` in its manifest or mark modules with `file_rego_versions`; the Go API accepts `ast.RegoV2`. For modules loaded that way, `import rego.v2` is a redundant no-op.
- v2 is optional. A modest policy set is fine on v1; move when `or` and `and` become common.

### 3.4 Bundles and deployment: the v1.23.0 breaking change

A policy bundle is a directory or `.tar.gz` archive containing `policy.rego`, `data.json`, and a `.manifest` file. OPA servers pull it periodically with the bundle plugin.

**v1.23.0 (2026-11-26) fixed the bundle root to the directory containing `.manifest`.** Previously the root depended on the path the bundle was loaded from.

- Directory bundles (`opa build -b`, `opa run -b`, and so on) are rooted at the directory containing `.manifest`, even when nested; files above it are not part of the bundle. `opa build` and `opa sign` warn about excluded files, but other commands do not, so keep test fixtures containing other `.manifest` files out of directories loaded as bundles.
- Tarball bundles loaded from disk must have `.manifest` at the root. Bundles fetched over HTTP or OCI still load, but log a warning and **will fail to load in a future release**. Rebuild them with `opa build`.
- Signature file names in `.signatures.json` are now relative to the bundle root with `/` separators. Bundles signed by older versions must be re-signed.

```yaml
services:
  bundle_server:
    url: https://bundles.example.com

bundles:
  authz:
    service: bundle_server
    resource: authz/bundle.tar.gz
    polling:
      min_delay_seconds: 10
      max_delay_seconds: 60
```

- Configure verification keys and OPA rejects bundles whose signature does not verify. Bundle delivery is how you change policy without deploying a service, so it needs signing, access control, and audit together.
- Other v1.23.0 changes: a Lucene (Solr) target for the Compile API, MySQL Compile target hardening (rejecting `startswith`, `endswith`, and `contains`), rule indexer improvements, and the new `json.pointer_escape` built-in.

```mermaid
flowchart TD
  A["API request"] --> B["PEP: assemble input (subject, action, resource, context)"]
  B --> C["Query the OPA Decision API"]
  C --> D{"Policy evaluation result"}
  D -->|"allow true, deny empty"| E["Allow request"]
  D -->|"otherwise"| F["403 Forbidden and record reason"]
  G["Bundle server"] -->|"Periodic polling, verify signature"| H["OPA bundle loader"]
  H --> D
  D --> I["Decision logs, PII masked before shipping"]
```

### 3.5 Seven security fixes in v1.23.3: what they block

**v1.23.3 (2026-12-16)** is a patch release with seven security fixes. Counting the 1.23.2 (2026-12-09) fix, December alone brought eight. Beyond the five often quoted, two more — Policy API protection and optimized builds — matter just as much.

| GHSA | Problem | Affected | What to do |
|---|---|---|---|
| GHSA-5g9p-48c5-fv9h | A backslash in a value matched against a constant `glob.match` pattern makes the rule index skip the rule, bypassing deny | 0.13.0–1.23.2 (not Wasm, not `--disable-indexing`) | Reject backslashes in matched values until on 1.23.3 |
| GHSA-7f3v-xhx9-r8wj | In Wasm, `json.is_valid("true")` frees an interned boolean, corrupting module memory so later unrelated requests get wrong results | Wasm compiled by 0.37.0–1.23.2 | **Recompile** Wasm with 1.23.3. Direct Rego evaluation and IR are unaffected |
| GHSA-3vxw-p2w9-mgrj | Overwriting a hash-colliding key in an object comprehension (`["db","delete"]` vs `["delete","db"]`) drops other keys in the bucket, so a `deny` lookup fails open | 1.8.0–1.23.2, array/set/object keys | Upgrade. String keys and partial rules are unaffected |
| GHSA-j899-53v3-qr3r | `object.subset` returns true when `super` is an array and `sub` a set, if a repeated element stands in for a missing one | 0.43.0–1.23.2 | Upgrade immediately if you validate approvals with `object.subset(input.approvals, set)` |
| GHSA-23v7-jj5x-3vqm | With `opa build -O` and multiple entrypoints, optimization can mis-evaluate negation | `-O` builds with more than one entrypoint | Build without `-O` or one bundle per entrypoint; rebuild after upgrading |
| GHSA-vr2q-gvqr-8546 | The Policy API now rejects `system` packages by default (previously PUT access let a client define `system.authz` and take over authorization) | All servers | If you manage `system.*` via `/v1/policies/<id>`, configure `server.apis.policy.protected_packages` and `allowed_packages` (read at startup) |
| GHSA-9fg8-2894-vcxm | Partial evaluation and optimized builds drop the defined-check for a variable used only in `not`, so an optimized policy allows input the authored policy rejected | `opa build -O 2` etc. with possibly undefined values | Unoptimized evaluation is unaffected; rebuild optimized bundles after upgrading |
| (1.23.2) GHSA-3286-9922-cjp3 | A set-valued single-value rule and a `contains` rule at the same reference mutate the shared interned empty set, poisoning decisions process-wide | 0.56.0–1.23.1 (interned path since 1.5.0) | Use 1.23.2+; avoid two rule shapes at the same reference |

- Besides these, 1.23.3 updates `golang.org/x/net` to v0.64.0 and fixes a colliding-key issue in object replacement (#9742). 1.23.1 built the OPA binary with Go 1.27.5 and bumped `klauspost/compress` to 1.20.5.
- **Security patches cover build outputs too, not just the engine binary.** Wasm bundles and `-O` optimized bundles built by older versions are themselves vulnerable; after upgrading OPA, rebuild them with the new version.

### 3.6 OPA vs OpenFGA vs application code

| Approach | Data | Query | Fits when | Operational cost |
|---|---|---|---|---|
| Spring Security method security | Annotations, authority strings | Single check | A few role/ownership checks, infrequent change | Policy changes ship with the app |
| OPA | Bundles (Rego + JSON data) | Attribute and context evaluation, arbitrary logic | Time, amount, IP, regulation, shared cross-service policy | Bundle delivery, versions, decision logs |
| OpenFGA | Relationship tuples (store) | Relationship graph, reverse queries | Sharing, inheritance, and membership are the core | Tuple sync, model versions, consistency |
| Combined | OpenFGA relations + OPA conditions | Two-stage or conditional relations | Complex enterprise needs | The cost of both |

A clean split in practice: **feed the OpenFGA Check result into OPA `input` for attribute conditions**, or attach only conditions that fit a relationship (time, IP) as conditional relationships, and leave domain-attribute policies such as organization and amount in OPA.

## 4. Spring Security 7.2: Method Security and a Custom AuthorizationManager

### 4.1 Baselines

- **7.2.1** (2026-12-18) is the latest patch; 7.2.0 was released on 2026-11-20. Spring Boot 4.2.0 (2026-11-20) manages Spring Security 7.2.0 and Spring Framework 7.1.0.
- 7.1.4 and 7.0.10 were patched on 2026-12-17; the 7.0 line goes with Boot 4.0.
- 7.0 introduced a Java 17+ baseline and JSpecify nullability.

### 4.2 Request-level authorization: SecurityFilterChain

```java
@Bean
SecurityFilterChain apiSecurity(HttpSecurity http) throws Exception {
    http.authorizeHttpRequests(auth -> auth
            .requestMatchers("/actuator/health/**").permitAll()
            .requestMatchers(HttpMethod.GET, "/api/documents/**").hasAuthority("document:read")
            .requestMatchers("/api/admin/**").hasRole("ADMIN")
            .anyRequest().authenticated());
    return http.build();
}
```

- `hasRole("ADMIN")` prefixes `ROLE_` by default and requires `ROLE_ADMIN`; `hasAuthority` compares the string as is.
- Register an `AuthorizationManager<RequestAuthorizationContext>` bean and attach it with `.access(projectAuthorizationManager)` to authorize on request paths, parameters, and headers.
- **Role hierarchy in 7.x**: when a `RoleHierarchy` bean and a `GrantedAuthorityDefaults` bean (custom prefix) exist, `AuthorizeHttpRequestsConfigurer` builds its `DefaultAuthorizationManagerFactory` from them. On the method side, `PrePostMethodSecurityConfiguration` also receives the `RoleHierarchy` bean automatically (verified in 7.2.1 source). Unless you have a reason otherwise, **registering one `RoleHierarchy` bean is enough.**

### 4.3 Method security: interceptor order and annotations

`@EnableMethodSecurity` enables `@PreAuthorize`, `@PostAuthorize`, `@PreFilter`, and `@PostFilter` by default; `@Secured` needs `securedEnabled = true` and JSR-250 (`@RolesAllowed`) needs `jsr250Enabled = true`. Spring Boot's security starter does not enable method security by default.

| Annotation | When | What it does |
|---|---|---|
| `@PreFilter` | Before | Filters a collection argument by an authorization expression |
| `@PreAuthorize` | Before | Decides from arguments and `authentication` whether the call is allowed |
| `@Secured` / `@RolesAllowed` | Before | Role checks (each needs its option enabled) |
| `@PostAuthorize` | After | Checks the returned object's ownership and attributes via `returnObject` (IDOR defense) |
| `@PostFilter` | After | Filters the returned collection |

- `AuthorizationInterceptorsOrder` sets the order: `PRE_FILTER` 100 → `PRE_AUTHORIZE` 200 → `SECURED` 300 → `JSR250` 400 → `SECURE_RESULT` 450 → `POST_AUTHORIZE` 500 → `POST_FILTER` 600. These low orders mean authorization runs before `@Transactional` (default `LOWEST_PRECEDENCE`). `@EnableMethodSecurity(offset = ...)` shifts precedence.
- Multiple annotations on one method are **evaluated in series**, acting like AND.
- `@PostAuthorize("returnObject.owner == authentication.name")` decides after the object is loaded, so test what happens when the result is absent (`returnObject == null`). The expression fails and yields 403, which is usually the intent.
- **Denied as a value, not an exception**: annotate with `@HandleAuthorizationDenied(handlerClass = NullMethodAuthorizationDeniedHandler.class)` and register a `MethodAuthorizationDeniedHandler` bean to return `null` or a masked value for a denied field (6.3+; works for `@PreAuthorize`, `@PostAuthorize`, and an `AuthorizationDeniedException` thrown by the method). The default is to throw `AuthorizationDeniedException` (a subclass of `AccessDeniedException`).

### 4.4 A custom AuthorizationManager: 6.5 and 7 are not source compatible

Spring Security 6.4 added `authorize()` returning `AuthorizationResult` to `AuthorizationManager` and deprecated `check()`. **7.0 removed `check()`.** A custom manager that implemented `check(Supplier<Authentication>, T)` on 6.x will not compile on 7.

The 7.2.1 interface looks like this.

```java
public interface AuthorizationManager<T> {

    default void verify(Supplier<? extends @Nullable Authentication> authentication, T object) {
        AuthorizationResult result = authorize(authentication, object);
        if (result != null && !result.isGranted()) {
            throw new AuthorizationDeniedException("Access Denied", result);
        }
    }

    @Nullable
    AuthorizationResult authorize(Supplier<? extends @Nullable Authentication> authentication, T object);
}
```

- You implement one method, `authorize()`. It returns `AuthorizationDecision` (true/false) or `ExpressionAuthorizationDecision` (expression and details). `verify()` is a default method that throws `AuthorizationDeniedException` when denied.
- Migrating 6.5 code where `verify()` called `AuthorizationDecision check(...)` means implementing `authorize()` with `AuthorizationResult`. `AuthorizationDecision` implements `AuthorizationResult`, so most true/false logic still works, but overriding `check()` no longer compiles — that is the source incompatibility.

A **request-level custom manager**:

```java
public final class ProjectAuthorizationManager
        implements AuthorizationManager<RequestAuthorizationContext> {

    private final ProjectPermissionPolicy policy;

    public ProjectAuthorizationManager(ProjectPermissionPolicy policy) {
        this.policy = policy;
    }

    @Override
    public AuthorizationResult authorize(Supplier<? extends @Nullable Authentication> authentication,
                                         RequestAuthorizationContext context) {
        Authentication user = authentication.get();
        String projectId = context.getRequest().getParameter("projectId");
        if (user == null || !user.isAuthenticated() || projectId == null) {
            return new AuthorizationDecision(false);
        }
        return new AuthorizationDecision(policy.canManage(user, projectId));
    }
}
```

```java
http.authorizeHttpRequests(auth -> auth
    .requestMatchers("/api/projects/**").access(projectAuthorizationManager)
    .anyRequest().authenticated());
```

For **method-level** checks, calling a bean from SpEL is concise.

```java
@Component("docPerm")
public class DocumentPermission {

    private final OpenFgaClient fga;

    public DocumentPermission(OpenFgaClient fga) {
        this.fga = fga;
    }

    public boolean canRead(Authentication auth, String documentId) {
        if (auth == null || !auth.isAuthenticated()) {
            return false;
        }
        return fga.check(new ClientCheckRequest()
                .user("user:" + auth.getName())
                .relation("can_read")
                ._object("document:" + documentId)
                .consistency(ConsistencyPreference.HigherConsistency))
            .get()
            .getAllowed();
    }
}
```

```java
@PreAuthorize("@docPerm.canRead(authentication, #documentId)")
public DocumentResponse read(String documentId) { ... }
```

- `authentication` in SpEL is the current authentication. Combined with a return value, `@PostAuthorize("@docPerm.canRead(authentication, returnObject.id)")` checks ownership after the load.
- Always give external PDP calls a timeout and **fail closed** on failure. Never build a helper that reads an exception as "allow."
- There are two approaches: the SpEL bean above, or implementing `AuthorizationManagerFactory<MethodInvocation>` to customize even standard managers such as `hasRole` and `authenticated`. Delegating to a `DefaultAuthorizationManagerFactory<MethodInvocation>` and composing with `AuthorizationManagers.anyOf(...)` is the official "Customizing Authorization Managers" pattern.

### 4.5 RoleHierarchy and rolePrefix: deprecated in 7.0

`AbstractSecurityExpressionHandler.setRoleHierarchy()` was **deprecated in 7.0** (`@Deprecated(since = "7.0")`), not 7.1. The replacement is to put the role hierarchy and prefix on `DefaultAuthorizationManagerFactory`.

```java
@Bean
RoleHierarchy roleHierarchy() {
    return RoleHierarchyImpl.withRolePrefix("ROLE_")
            .role("ADMIN").implies("EDITOR")
            .role("EDITOR").implies("VIEWER")
            .build();
}

@Bean
DefaultAuthorizationManagerFactory<MethodInvocation> methodSecurityAuthorizationManagerFactory(
        RoleHierarchy roleHierarchy) {
    var factory = new DefaultAuthorizationManagerFactory<MethodInvocation>();
    factory.setRoleHierarchy(roleHierarchy);
    factory.setRolePrefix("ROLE_");
    return factory;
}
```

- Registering just the `RoleHierarchy` bean lets both web (`AuthorizeHttpRequestsConfigurer`) and method security (`PrePostMethodSecurityConfiguration`) pick it up. The second bean above is only for extra settings such as a custom `rolePrefix` or `additionalAuthorization` (for example, requiring MFA).
- You can also build it from a string: `RoleHierarchyImpl.fromHierarchy("ROLE_ADMIN > ROLE_EDITOR\nROLE_EDITOR > ROLE_VIEWER")`. Deeper hierarchies broaden `hasRole` resolution, so pin that with tests.
- To fully control the HTTP side, register an `AuthorizationManagerFactory<RequestAuthorizationContext>` bean. `AuthorizeHttpRequestsConfigurer` falls back to the `RoleHierarchy` and `GrantedAuthorityDefaults` defaults only when no bean of that type exists.

### 4.6 Proxy pitfalls and handling 403

- **Self-invocation**: calling `this.read(id)` from another method of the same class bypasses the proxy, so `@PreAuthorize` never runs. Cross a controller/service boundary or split into another bean.
- **Private, final, and static methods, and final classes**: the AOP proxy cannot override them, so annotations may be ignored. Put annotations on public instance methods.
- **Interface vs implementation class**: place method security annotations on the implementation class. The lookup path differs between JDK dynamic proxies and CGLIB, and interfaces lack `-parameters`, so parameter-name SpEL (`#id`) can fail. `@EnableMethodSecurity(mode = AdviceMode.ASPECTJ)` catches self-invocation through compile-time weaving at the cost of a more complex build.
- **Order with `@Transactional`**: the default order opens authorization before the transaction. Opening the transaction first makes denied requests hold a connection and require rollback, which is not recommended.
- **403 response shape**: `AuthorizationDeniedException` thrown by method security extends `AccessDeniedException`, so in the servlet filter chain `ExceptionTranslationFilter` hands it to the `AccessDeniedHandler`. To render 403 as RFC 9457 Problem Details, delegate from the `AccessDeniedHandler` to `handlerExceptionResolver` (see [Spring Boot Error Handling and Problem Details in Practice](/en/posts/spring-boot-error-handling-problem-details/)).
- **Async and reactive**: `SecurityContext` does not propagate to `@Async` threads, so use a `DelegatingSecurityContextExecutor` or context-propagation settings. On WebFlux, use `@EnableReactiveMethodSecurity` and `ReactiveAuthorizationManager`, and never call `block()` inside the reactive chain.

```mermaid
sequenceDiagram
  participant C as Controller
  participant P as Spring AOP proxy
  participant I as BeforeMethodInterceptor
  participant M as Custom AuthorizationManager
  participant FGA as OpenFGA
  C->>P: documentService.read(id)
  P->>I: PreAuthorize interception
  I->>M: authorize(authentication, methodInvocation)
  M->>FGA: Check user:sub, can_read, document:id
  FGA-->>M: allowed
  alt Allowed
    M-->>I: AuthorizationDecision true
    I-->>P: Proceed with method
    P-->>C: Return value
  else Denied
    M-->>I: AuthorizationDecision false
    I-->>P: AuthorizationDeniedException
    P-->>C: ExceptionTranslationFilter handles 403
  end
```

## 5. PostgreSQL RLS Performance Traps and Indexing Patterns

### 5.1 Basics in the earlier article; this chapter is about performance

[Multitenancy in Practice](/en/posts/multitenancy-architecture-design/) covered the basics of RLS: `ENABLE` plus `FORCE`, a runtime role that is not the table owner, `SET LOCAL` or `set_config(..., true)`, `NULLIF(current_setting('app.tenant_id', true), '')::uuid`, and wrapping the policy expression in a scalar subquery `(SELECT ...)` so it becomes an `InitPlan`. This chapter goes further with **five traps where the policy expression is evaluated per row or prevents index use**, along with measurements.

### 5.2 Trap 1: PL/pgSQL functions default to VOLATILE

```sql
CREATE OR REPLACE FUNCTION app.current_tenant() RETURNS uuid
LANGUAGE plpgsql AS $$
BEGIN
  RETURN NULLIF(current_setting('app.tenant_id', true), '')::uuid;
END $$;

CREATE POLICY tenant_isolation ON documents
  USING (tenant_id = app.current_tenant());
```

In PostgreSQL a function's default volatility is `VOLATILE`. The optimizer assumes a `VOLATILE` function can return a different value per row and evaluates the policy expression **for every row**. On a large table this shape took **1,877 ms**; declaring the same function `STABLE`, or inlining it as the scalar subquery `(SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid)`, brought it down to **14.5 ms**.

- `STABLE` promises "same result within one statement." `current_setting('app.tenant_id')`, set at transaction start, does not change within a statement, so `STABLE` is accurate. Never mark a function that changes per call (a sequence, external state) as `STABLE`.
- PL/pgSQL also adds call overhead. Prefer a plain SQL expression in the policy, and when you need a function consider `STABLE` and the `SQL` language. Check `EXPLAIN (ANALYZE, BUFFERS)` for an `InitPlan`.

### 5.3 Trap 2: a membership subquery vs a single value set at request start

```sql
-- Shape to avoid: the policy re-checks membership for every request
CREATE POLICY tenant_member ON documents
  USING (
    tenant_id IN (
      SELECT m.tenant_id FROM memberships m
      WHERE m.user_id = current_setting('app.user_id', true)::uuid
    )
  );
```

This shape took **80 ms**. If instead the application (or the session setup step) verifies once at request start that the user belongs to the active tenant, sets `app.tenant_id` to **one uuid**, and the policy only compares `tenant_id = (SELECT ...::uuid)`, it takes **0.30 ms**.

- When the policy becomes a simple equality against a single value, it serves as the Index Cond on a `(tenant_id, ...)` leading index. A membership `IN` subquery remains a per-row SubPlan or semi-join and blocks the index path.
- When a user belongs to several tenants, put only the tenant selected for this request into `app.tenant_id`, and verify membership during request authentication. A request that switches tenants sets it again in a new transaction.
- That membership check is also the **API-layer tenant boundary check**, separate from RLS. Never trust the token's `tenant_id` blindly; verify active-tenant membership.

### 5.4 Trap 3: LEAKPROOF and non-leakproof conditions

The PostgreSQL documentation says this about RLS policies: "This expression will be evaluated for each row prior to any conditions or functions coming from the user's query. (The only exceptions to this rule are leakproof functions, which are guaranteed to not leak information; the optimizer may choose to apply such functions ahead of the row-security check.)"

- `lower()` and `LIKE` (`~~`), used in a user query like `WHERE lower(customer_email) = ...` or `WHERE customer_email LIKE 'kim%'`, are **not leakproof**. The optimizer cannot pull them ahead of the policy check, so it cannot narrow by the email index first. It scans through the policy's tenant index and applies a `Filter` for the email, which took **34–45 ms** on a large tenant.
- Fix 1 — **generated column plus equality**: add a generated column `customer_email_lower` that applies `lower()` at write time, index it, and query `customer_email_lower = $1` (with an already-lowercased parameter). The equality operator is leakproof, so it can sit ahead of the policy as an index condition — **0.25 ms**.
- Fix 2 — **`text_pattern_ops` and range operators**: create a `customer_email text_pattern_ops` index and express prefix search as `customer_email ~>=~ 'kim' AND customer_email ~<~ 'kim' || chr(127)`. `~>=~` and `~<~` are leakproof, so the index can be used ahead of the policy — **0.30 ms**.
- **Marking your own function `LEAKPROOF` is close to forbidden.** The mark promises that no information leaks through error messages or timing; get it wrong and you open a policy bypass. Only superusers can set it anyway, so an application role cannot.

### 5.5 Trap 4: an admin bypass CASE falls back to a Filter

```sql
-- Shape to avoid: the CASE makes the policy a non-indexable condition
CREATE POLICY tenant_or_admin ON documents
  USING (
    CASE WHEN current_setting('app.is_admin', true) = 'true' THEN true
         ELSE tenant_id = (SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    END
  );
```

- A `CASE WHEN` is a conditional expression, not a simple inequality like `tenant_id = ...`, so the optimizer cannot use it as an index condition and evaluates it as a **post-scan Filter**. Admin requests read the whole table, and ordinary requests lose the index benefit if the policy was their only tenant predicate.
- The fix has two layers. ① Application queries always include an explicit `WHERE tenant_id = ?` (Hibernate `@TenantId` or a repository condition). ② The admin cross-tenant path is a **separate role and policy**, not a `CASE`. Policies can be attached to roles with `CREATE POLICY ... TO app_role`, so the app role and the admin role receive different policies.
- Log the admin path for audit, and use only `SET LOCAL` or `set_config(..., true)` so session variables do not leak between requests sharing a connection pool.

### 5.6 Trap 5: session contamination and fail-closed

- `SET` (session level) is forbidden with PgBouncer transaction pooling: it survives commit and rollback and the next request inherits it. Inside a transaction, use `SET LOCAL` or `set_config('app.tenant_id', ?, true)` (section 2.4 of [Multitenancy in Practice](/en/posts/multitenancy-architecture-design/)).
- On a session where `app.tenant_id` was set even once, `current_setting('app.tenant_id', true)` returns `''` rather than `NULL` even after `RESET` and `DISCARD ALL`. Every policy needs `NULLIF(..., '')`. Miss it and you get `invalid input syntax for type uuid: ""`; add `COALESCE` with a default and the empty string passes.
- **Fail-closed** is the behavior where the policy evaluates to `tenant_id = NULL` and returns zero rows. Do not add a `COALESCE(..., 'default')` fallback to policies. Declare `WITH CHECK` so INSERT and UPDATE cannot target another tenant.
- RLS is a table-level line of defense. **Trying to express per-object sharing (ReBAC) in RLS** forces an ACL join per row and collapses performance. Keep tenant boundaries in RLS and object-level relations in OpenFGA or OPA.

### 5.7 Indexing patterns at a glance

| Policy/condition | Index | What to check in the plan |
|---|---|---|
| `tenant_id = (SELECT ...::uuid)` | Leading column of a `(tenant_id, ...)` composite | `tenant_id` in Index Cond, InitPlan present |
| Case-insensitive equality `lower(email) = ?` | Generated `customer_email_lower` column + B-Tree | Generated column in Index Cond, fewer `Rows Removed by Filter` |
| Prefix search `email LIKE 'kim%'` | `email text_pattern_ops` + `~>=~`/`~<~` | Range Index Cond, no non-leakproof function |
| Unique constraints | `UNIQUE (tenant_id, invoice_no)` including the tenant key | Per-tenant uniqueness, no global collision |
| Partial lookups | `(tenant_id, created_at DESC) WHERE deleted_at IS NULL` | Partial index predicate matches the query |

- Wrapping the column in a function inside the policy, like `tenant_id::text = ...`, defeats the index. Compare with the column type as is.
- Confirm every plan with `EXPLAIN (ANALYZE, BUFFERS)`: is `tenant_id` in Index Cond, is `Rows Removed by Filter` large, is there an `InitPlan`, do `loops` run per row? For general index design, see [PostgreSQL Index Design in Practice](/en/posts/postgresql-index-design/).
- Every index adds write cost and reduces HOT updates. Start by minimizing the number of composite indexes that include the tenant key.

## 6. A Layered Authorization Architecture, Operations, and a Migration Checklist

### 6.1 Defense in depth by layer

| Layer | What it does | What it must not do |
|---|---|---|
| Gateway / edge | Authentication presence, route access, rate limits, token signature checks | Per-object ownership decisions |
| HTTP security (`SecurityFilterChain`) | Route and method authorities, CSRF, CORS | Complex relation evaluation that needs DB lookups |
| Method security | Action and object authorization (PDP calls) | Being the only tenant boundary |
| Data (RLS, query filters) | Tenant boundary, enforced `tenant_id` | Computing object-sharing relations |

Each layer **verifies the same fact in a different way**. The token has `tenant_id`; the service verifies active-tenant membership; SQL carries an explicit `WHERE tenant_id = ?`; RLS blocks last. If one layer fails, the next holds, and the audit log records which one blocked.

### 6.2 Caching and consistency

- **Per-request cache**: memoize (user, relation, object) Checks within a request so you do not call twice.
- **Shared cache**: when caching decisions in Redis, include the tenant and policy version (OpenFGA `authorization_model_id`, OPA bundle revision) in the key. Follow the invalidation patterns in [Redis Cache Design in Practice](/en/posts/redis-cache-design/).
- **Negative (deny) cache especially short.** A stale deny right after a grant stops the user from using new access; a stale allow right after revocation is dangerous. Invalidate on grant and revocation events.
- **Right after a source write**, choose explicitly: OpenFGA `HIGHER_CONSISTENCY`, a confirmed OPA bundle revision, or invalidate-then-read.

### 6.3 Audit and observability

- For every decision record **who, what, on which resource, allow/deny, reason, policy version, correlation ID**. OpenFGA's Expand and Check results do not fully explain "why," so keep decision logs alongside model tests. OPA decision logs can include the entire `input`, so define a **PII masking rule** (`mask_rule`) first.
- Emit metrics for deny rate, PDP latency, timeouts, and fail-closed counts, and trace PDP calls as spans ([OpenTelemetry Distributed Tracing in Practice](/en/posts/opentelemetry-distributed-tracing-design/)).
- Keep audit logs in append-only storage that operators cannot edit or delete.

### 6.4 Migration: from RBAC to a hybrid

1. **Inventory decision points**: collect scattered checks (`hasRole`, `isOwner`, `if (userId.equals(...))`) and document the role-permission matrix and ownership model.
2. **Shadow the new PDP**: let existing code make the real decision while also calling the new OpenFGA/OPA decision and logging only differences. Review divergence and reasons before switching.
3. **Backfill and dual-write**: build tuples from existing `owner_id` and `project_members`, and wrap domain writes and tuple writes in an outbox. Put idempotent writes (`on_duplicate: "ignore"`) and reconciliation in place first.
4. **Switch per endpoint**: use a feature flag to turn the PDP decision on for one route at a time, with a way back to the old path on failure.
5. **Manage model versions**: OpenFGA models are only appended; pin `authorization_model_id` to the application deployment. Keep signed OPA bundle revisions and the previous bundle for rollback.

### 6.5 Checklist

- [ ] Responses distinguish authentication (401) from authorization (403/404); resources to hide answer 404
- [ ] You documented whether roles, relations, or conditions drive each decision, and why you chose the model
- [ ] You decided where per-object access (IDOR) is blocked: `@PostAuthorize`, a PDP, or query filters
- [ ] PDP calls have timeouts and fail closed on failure
- [ ] Token claims are not mistaken for live permissions, and revocation/change paths exist
- [ ] Tenant boundaries are checked twice: RLS, explicit WHERE, and session context
- [ ] RLS policy functions are `STABLE` or scalar subqueries that become `InitPlan`, verified with `EXPLAIN (ANALYZE, BUFFERS)`
- [ ] Non-leakproof conditions (`lower()`, `LIKE`) do not get pushed behind the policy; generated columns or operator patterns are in place
- [ ] OpenFGA, OPA, and Spring Security are on the latest patches; Wasm and `-O` bundles were rebuilt
- [ ] Decision logs carry policy/model version and correlation ID, with PII masking applied

Authorization is not a one-line check for "does the role exist." It is **deciding which fact you verify, in which layer, with which model.** Keep coarse doors with RBAC, solve per-object access with ReBAC, add conditions with OPA or conditional relationships, and let RLS block at the data layer — and the question stops being which engine to pick and becomes how consistently you can explain and audit each decision.
