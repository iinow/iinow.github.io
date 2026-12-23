---
layout: post
title: "GitOps & Argo CD in Production — ApplicationSets, Sync Waves, Secrets, and Security Hardening"
summary: "Argo CD 3.6.7 in production: repo layout, ApplicationSets, sync waves and hooks, server-side apply, secret delivery, and the December 2026 CVSS 9.9 fixes."
image: /img/og/gitops-argocd-production-design-en.png
image_alt: "GitOps & Argo CD in Production — ApplicationSets, Sync Waves, Secrets, and Security Hardening"
category: Dev
lang: en
ref: gitops-argocd-production-design
permalink: /en/posts/gitops-argocd-production-design/
---

<dl class="facts">
  <div><dt>Latest stable</dt><dd class="long">3.6.7</dd></div>
  <div><dt>Critical fixes</dt><dd class="long">CVSS 9.9</dd></div>
  <div><dt>Bundled Helm</dt><dd class="long">4.3.3</dd></div>
  <div><dt>Secrets</dt><dd class="long">ESO v1</dd></div>
</dl>

GitOps keeps the desired state of a cluster in Git and continuously reconciles the live cluster against it. Argo CD implements that loop as a Kubernetes controller: you declare a deployment target as an Application custom resource, and `argocd-application-controller` compares the manifests rendered from Git with the live state and syncs them. Because the controller inside the cluster pulls the repository instead of CI pushing into the cluster, your CI pipeline only builds images and commits manifests, with no cluster credentials in sight.

On 15 December 2026, Argo CD released `3.6.7`, `3.5.13`, and `3.4.19` to fix two remote code execution flaws in repo-server (`GHSA-43vj-mr2c-f2gw`, `GHSA-32j2-vqvw-hj3m`, both CVSS 9.9). Both were reachable with nothing more than `applications,get` on a single Application or push access to a tracked repository, and the fixes landed only in those three releases. Earlier, on 10 December, `3.6.6` bumped bundled Helm to 4.3.3 to close `GHSA-93vf-7wpc-3qjq`, the external `$ref` problem in `values.schema.json`; `3.7.0-rc1` followed on 16 December. Under the project's support policy only the last three minors (3.4, 3.5, 3.6) receive patches, so 3.3 fell out of support when 3.6 went GA on 3 November 2026, and 2.x gets no patches at all.

This article is written against **Argo CD 3.4.19 / 3.5.13 / 3.6.7** and lays out the design decisions to settle before going to production, in six parts.

1. GitOps and the Argo CD 3.x architecture — the pull reconciliation loop, changed defaults in 3.x, repository separation
2. App-of-Apps vs ApplicationSet — generators, a practical folder layout, template changes
3. Sync Policy, Phases, Hooks, and Waves — ordering, reverse pruning, migration Jobs and smoke tests
4. Diffing, Drift, and Server-Side Apply — `ignoreDifferences` and `RespectIgnoreDifferences`, HPA conflicts
5. Secret management strategies — ESO `external-secrets.io/v1`, Sealed Secrets, CSI, and the risk of render-time injection
6. RBAC, AppProjects, and the December 2026 security patches — two CVSS 9.9 issues, the Helm `$ref` fix, an upgrade checklist

## 1. GitOps and the Argo CD 3.x Architecture

### 1.1 The pull-based reconciliation loop

Each Argo CD component has a clear job. `argocd-repo-server` fetches the Git repository an Application points at, renders manifests with Kustomize, Helm, or a config management plugin, and caches the result in Redis. `argocd-application-controller` compares that rendered output with the live cluster state, decides `Synced` or `OutOfSync`, and runs a Sync operation (phases, waves, hooks) when needed. `argocd-server` serves the UI, CLI, and gRPC/REST API, with SSO through Dex or an OIDC provider. Deployment authority lives in the in-cluster controller rather than in CI, so CI only pushes images and commits manifests.

The default reconciliation timeout is 120 seconds plus up to 60 seconds of jitter (`timeout.reconciliation: 120s`, `timeout.reconciliation.jitter: 60s`). A push webhook wakes reconciliation immediately, and 3.6 adds webhook support for Bitbucket Server, Harbor, and DockerHub. For large repositories, the `argocd.argoproj.io/manifest-generate-paths` annotation limits reconciliation to commits that touch the paths an Application cares about.

```mermaid
flowchart TD
  A["Developer · CI<br/>build image<br/>commit manifests"] --> B["Deploy manifest Git repo<br/>desired state"]
  B --> C["argocd-repo-server<br/>render manifests<br/>Kustomize · Helm · plugin"]
  C --> D["argocd-application-controller<br/>diff against live<br/>OutOfSync check"]
  E["Target cluster API server<br/>live state"] --> D
  D -->|"sync needed"| F["Sync run<br/>Phase → Wave<br/>Kind → Name"]
  F --> E
  C --> G["Redis cache<br/>rendered manifests"]
  H["argocd-server<br/>UI · CLI · API"] --> D
```

### 1.2 What changed across 3.x

Argo CD billed 3.0 as a low-risk upgrade with minor breaking changes, yet a few defaults an operator feels day to day moved. Combine those with the Helm 4 switch in 3.5 and the RBAC, annotation, and templating features added in 3.6, and the picture looks like this.

| Change | Version | Operational impact |
|---|---|---|
| Logs RBAC enforced by default | 3.0 | Without `logs, get` the pod logs tab is hidden. The `server.rbac.log.enforce.enable` flag is removed; users on `policy.default: role:readonly` or `role:admin` are unaffected |
| Fine-grained `update`/`delete` RBAC on Applications | 3.0 | `update` and `delete` apply only to the Application itself and no longer cascade to its sub-resources. Grant `update/*` or `delete/*` separately; `server.rbac.disableApplicationFineGrainedRBACInheritance: "false"` restores the 2.x behavior |
| Bundled Helm 4 | 3.5 (Helm 4.2.0) | Rendering can differ from Helm 3.19.4 in 3.4. Null coalescing changed, so some charts turn `OutOfSync` right after the upgrade |
| Per-resource `argocd.argoproj.io/ignore-differences` annotation | 3.6 (#29616) | Declare JSON Pointer ignore rules on the manifest itself without editing the Application spec |
| ApplicationSet `tpl` function | 3.6 (#16302) | Renders a generator parameter value as a Go template a second time |
| Separate `rollback` permission | 3.6 (#28924) | Application rollback is its own RBAC permission |
| OCI generator | 3.6 (#26121) | Generates Applications from directories or files in an OCI artifact |
| `SkipHealthCheck=true` sync option | 3.7.0-rc1 (#29623) | Lets a wave proceed without waiting for `Healthy`. Merged after the 3.6 branch was cut, so it is not in 3.6.7 |

The supported release lines look like this.

| Line | Latest patch | Notes |
|---|---|---|
| 3.6 | `3.6.7` (15 Dec 2026) | Bundled Helm 4.3.3, includes the December security fixes |
| 3.5 | `3.5.13` (15 Dec 2026) | Helm 4.2 line, includes the December security fixes |
| 3.4 | `3.4.19` (15 Dec 2026) | Helm 3.19.4, includes the December security fixes |
| 3.3 | `3.3.19` (2 Nov 2026) | Out of the support window when 3.6 went GA on 3 Nov 2026 |
| 3.7 | `3.7.0-rc1` (16 Dec 2026) | Pre-release, GA planned for 2 Feb 2027 |

The Argo CD security policy is explicit: only the three most recent minor versions receive security and bug patches. The moment 3.6 went GA, 3.3 was out, and 2.x has no patch path. The 15 December fixes likewise shipped only in `3.4.19`, `3.5.13`, and `3.6.7`.

### 1.3 Application source repos and deploy manifest repos

The first production decision is the repository boundary. Keep application code in one repository and the manifests applied to clusters in another, and point Argo CD only at the latter.

| Repository | Holds | Written by | Argo CD access |
|---|---|---|---|
| App source repo | Application code, Dockerfile, unit tests | Developers and app CI | None |
| Image registry | Built image tags | App CI | Not a render target |
| Deploy manifest repo | Kustomize and Helm values, Application, ApplicationSet, AppProject | CI bot and platform team | Read only what `sourceRepos` allows |
| Secrets | Reference manifests such as ExternalSecret and SealedSecret | Platform team | The reference only, never the secret value |

There are five reasons for the split.

- **No CI loop**: if CI on the app repo commits manifests and that commit wakes CI again, you have a loop. With a separate deploy repo, only Argo CD watches it and CI writes in one direction.
- **Least privilege**: app CI gets registry push and write access to the deploy repo; Argo CD gets read access to the deploy repo only. Developers never hold cluster credentials.
- **Audit and rollback**: a deploy is a commit in the deploy repo, and a rollback is a revert. Who changed what and when stays in Git history.
- **Smaller blast radius for repo-server**: repo-server clones every tracked repository as the same user, and its environment carries repository credentials and the Redis password. That is also why both December flaws were "arbitrary command execution in repo-server". Narrowing the repositories Argo CD can reach narrows what an attacker can read.
- **Less repo-server load**: receiving only manifests keeps clones small and renders fast. If you run a big monorepo, split scope with the ApplicationSet Git directory generator and path-based webhooks, or have CI render the final manifests into a deploy repo (the "Rendered Manifests" pattern).

For how to split CI and repository permissions see [GitHub Actions CI/CD security and optimization](/en/posts/github-actions-cicd-security-optimization/), and for managing the deploy repo alongside infrastructure-as-code see [Terraform and OpenTofu in production](/en/posts/terraform-opentofu-iac-production-design/).

## 2. App-of-Apps vs ApplicationSet

### 2.1 Where App-of-Apps still fits

App-of-Apps is the pattern where one Application points at a directory of Application manifests. When the root Application syncs the Applications in that directory, each child Application syncs its own Git path. It is still useful for bootstrapping: put AppProjects and ApplicationSet wiring in wave 0 and service Applications in later waves to express dependency order.

The downside is that every Application needs its own YAML file, and manifests that differ only by name get duplicated per cluster and environment. Past ten clusters, people hand-edit parameters and make mistakes, and adding a cluster means editing several YAML files by hand.

### 2.2 ApplicationSet — generators and Go templates

The ApplicationSet controller has been bundled with Argo CD since 2.3. A generator produces parameters, the `template` renders Applications from those parameters, and the controller creates, updates, and deletes the generated Applications. There are around ten generators.

| Generator | Parameter source | Typical use |
|---|---|---|
| List | Literal list | A few fixed targets |
| Cluster | Clusters registered in Argo CD | Deploy an add-on to every cluster matching a label |
| Git (directories or files) | Repository directory structure or JSON/YAML values | Per-service Applications in a monorepo |
| Matrix | Every combination of two generators | Service × cluster |
| Merge | Merges values from two generators | Environment overrides on top of defaults |
| SCM Provider, Pull Request | GitHub or GitLab API | Whole org repositories, PR preview environments |
| Cluster Decision Resource | External custom resource | Interop with external schedulers such as Open Cluster Management |
| Plugin, OCI | HTTP RPC, OCI artifact | Internal catalog, pinned version artifacts |

The most common production combination is the Matrix of a Git directory generator and a Cluster generator. Pair `goTemplate: true` with `goTemplateOptions: ["missingkey=error"]` so a misspelled parameter fails with an error instead of rendering an empty string.

{% raw %}
```yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: services
  namespace: argocd
spec:
  goTemplate: true
  goTemplateOptions: ["missingkey=error"]
  generators:
    - matrix:
        generators:
          - git:
              repoURL: https://github.com/iinow/deploy-config.git
              revision: HEAD
              directories:
                - path: workloads/*
          - clusters:
              selector:
                matchLabels:
                  argocd.argoproj.io/secret-type: cluster
  template:
    metadata:
      name: '{{.path.basename}}-{{.name}}'
    spec:
      project: '{{index .metadata.labels "environment"}}'
      source:
        repoURL: https://github.com/iinow/deploy-config.git
        targetRevision: HEAD
        path: '{{.path.path}}'
      destination:
        server: '{{.server}}'
        namespace: '{{.path.basename}}'
      syncPolicy:
        syncOptions:
          - CreateNamespace=true
        automated:
          selfHeal: true
```
{% endraw %}

`{% raw %}{{.path.basename}}{% endraw %}` is the service name and `{% raw %}{{.name}}{% endraw %}` is the cluster name. The `tpl` function added in 3.6 renders templates embedded in generator values, but it blurs the line between data and template, so use it only when you need it.

```mermaid
flowchart TD
  A["Git directory generator<br/>workloads/*"] --> C["Matrix generator<br/>all combinations"]
  B["Cluster generator<br/>environment label"] --> C
  C --> D["Parameter set<br/>service × cluster"]
  D --> E["Template render<br/>create · update<br/>Application CR"]
  E --> F["staging Application"]
  E --> G["production Application"]
  F --> H["Application controller<br/>Sync · Wave · Hook"]
  G --> H
```

### 2.3 A practical folder layout

Split the deploy repo so App-of-Apps and ApplicationSet sit on the same principle.

```text
deploy-config/
  apps/
    root.yaml                # App-of-Apps root Application (projects → applicationsets)
  projects/
    platform.yaml            # AppProject
  applicationsets/
    services.yaml            # Git Directory × Cluster Matrix
    addons.yaml              # Cluster generator only
  workloads/
    service-a/
      base/
      overlays/staging/
      overlays/production/
  clusters/
    staging/values.yaml
    production/values.yaml
  secrets/
    service-a/externalsecret.yaml
```

The root Application syncs `projects/` and `applicationsets/` first, and the child Applications the ApplicationSet creates each sync their path under `workloads/`. For a small setup, a single App-of-Apps is enough; as clusters and services grow, a hybrid where the root App-of-Apps installs ApplicationSets is the stable shape.

### 2.4 Handling template changes and deletion

Change an ApplicationSet's `template` and the change propagates to every Application it generated. If `automated` is on, every service syncs at once. Three safeguards help.

- **`spec.syncPolicy.applicationsSync`**: `sync` (the default) allows create, update, and delete. `create-only` creates only, `create-update` also updates, and `create-delete` also deletes. `create-only` or `create-update` is useful while experimenting with a template.
- **`preserveResourcesOnDeletion: true`**: keeps the cluster resources deployed by the Applications even when the ApplicationSet is deleted. The default is `false`, so deleting an ApplicationSet lets the `resources-finalizer.argocd.argoproj.io` finalizer on each Application delete the deployed resources too. Even `kubectl delete --cascade=orphan` leaves the finalizer on the Application, so the resources still go away.
- **Progressive sync**: `strategy.type: RollingSync` with `matchExpressions` groups Applications by label and updates only `maxUpdate` of a group at a time. For canary, blue/green, and flag-driven delivery, see [Feature flags and progressive delivery](/en/posts/feature-flags-progressive-delivery-design/).

## 3. Sync Policy, Phases, Hooks, and Waves

### 3.1 Automated sync policy

`spec.syncPolicy.automated` takes three fields. `prune` deletes resources that disappeared from Git, `selfHeal` reverts live drift to the Git state, and `allowEmpty` permits pruning when the render result is empty. All three default to `false`. You can also toggle sync explicitly with `automated.enabled`; when `enabled` is null, it means the same as `automated: {}`.

| Field | Default | Behavior when enabled | Production note |
|---|---|---|---|
| `prune` | `false` | Deletes resources gone from Git | Combine with `Prune=confirm` and `PruneLast=true` in production |
| `selfHeal` | `false` | Reverts live drift | Clear fields owned by HPA or operators with `ignoreDifferences` first |
| `allowEmpty` | `false` | Prunes even when the render is empty | Enable carefully so one path typo cannot delete everything |
| `retry.limit`, `backoff` | none | Retries a failed sync with exponential backoff | `limit: -1` retries forever and is risky in production |

In systems with auto-prune, protect critical resources such as namespaces with `argocd.argoproj.io/sync-options: Prune=confirm`. Deletion waits for confirmation in the UI or CLI, or through the `argocd.argoproj.io/deletion-approved` annotation. `PruneLast=true` defers pruning to a final implicit wave, and `PrunePropagationPolicy` chooses `foreground` (default), `background`, or `orphan`.

### 3.2 Phases, hooks, and waves

A Sync uses **phases** for coarse ordering and **waves** for ordering within a phase. Hooks are marked with the `argocd.argoproj.io/hook` annotation.

| Hook | When it runs | Use |
|---|---|---|
| `PreSync` | Before manifests are applied | DB migration, pre-checks |
| `Sync` | After all `PreSync` hooks succeed, alongside manifests | Initialization work |
| `PostSync` | After all `Sync` resources succeed and are `Healthy` | Smoke tests, notifications |
| `SyncFail` | When the Sync fails | Cleanup, failure alerts |
| `PreDelete` | Before an Application is deleted | Backup, external cleanup (does not run on normal sync or prune) |
| `PostDelete` | After all Application resources are deleted | Cleanup of leftovers (v2.10+) |
| `Skip` | Not applied | Manifests to leave out conditionally |

Hooks do not run during a selective sync. Hook cleanup is set by `argocd.argoproj.io/hook-delete-policy`: `HookSucceeded`, `HookFailed`, or `BeforeHookCreation` (the default when unspecified). Avoid `ttlSecondsAfterFinished` on hook Jobs: Argo CD reads the Job to learn whether it succeeded, and if Kubernetes deletes it first, the sync can wait forever for a hook that is no longer there.

Wave is an integer on `argocd.argoproj.io/sync-wave`. The default is 0 and negative numbers are allowed. Argo CD orders by **phase → wave → kind → name**. There is a delay between waves, 2 seconds by default and configurable through `ARGOCD_SYNC_WAVE_DELAY`. Each wave must reach `Healthy` before the next is applied, so a resource that never becomes healthy blocks every later wave. `SkipHealthCheck=true` in 3.7.0-rc1 skips that wait and is not in 3.6.7. `argocd.argoproj.io/ignore-healthcheck` removes a resource from Application health aggregation only and does not affect wave gating.

Pruning runs in reverse wave order: higher waves are pruned first, and if a wave fails to prune, lower waves are left untouched.

### 3.3 A DB migration Job and a smoke test

The most common pairing is a `PreSync` migration Job in wave -1 and a `PostSync` smoke test Job. The migration must finish before the app expects the new schema, and the smoke test must run after every wave is healthy.

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: db-migrate
  namespace: payment
  annotations:
    argocd.argoproj.io/hook: PreSync
    argocd.argoproj.io/hook-delete-policy: HookSucceeded
    argocd.argoproj.io/sync-wave: "-1"
spec:
  backoffLimit: 1
  activeDeadlineSeconds: 600
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: migrate
          image: ghcr.io/iinow/payment-migrator:1.42.0
          args: ["migrate", "--to", "latest"]
---
apiVersion: batch/v1
kind: Job
metadata:
  name: smoke-test
  namespace: payment
  annotations:
    argocd.argoproj.io/hook: PostSync
    argocd.argoproj.io/hook-delete-policy: HookSucceeded
    argocd.argoproj.io/sync-wave: "5"
spec:
  backoffLimit: 0
  activeDeadlineSeconds: 300
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: smoke
          image: ghcr.io/iinow/payment-smoke:1.42.0
          args: ["--base-url", "http://payment-api.payment.svc.cluster.local"]
```

One thing to keep in mind: Argo CD only checks that the hook Job **exited 0**. If the migration exits 0 but the database is not what the app expects, Argo CD just moves on to the next wave. Leave idempotency, pre-checks, and rollback to the tool (Flyway, Liquibase, goose, and so on), and split schema changes along an expand-contract sequence. Health check types and resource requests and limits are covered in [Kubernetes probes and resources](/en/posts/k8s-probes-and-resources-design/), and the connection drain order while a Pod terminates in [Graceful shutdown](/en/posts/graceful-shutdown-design/).

```mermaid
sequenceDiagram
  participant C as Argo CD controller
  participant K as Target cluster
  participant J as PreSync migration Job
  participant S as PostSync smoke test Job
  C->>J: PreSync · apply wave -1
  J-->>C: Job complete exit 0
  C->>K: Sync wave 0 Namespace · ConfigMap
  K-->>C: Healthy confirmed, next wave
  C->>K: Sync wave 1 Deployment · Service
  K-->>C: Healthy confirmed
  C->>S: PostSync smoke test applied
  S-->>C: Job complete exit 0
  Note over C: SyncFail hook on failure · prune runs in reverse wave order
```

## 4. Diffing, Drift, and Server-Side Apply

### 4.1 Why an app is `OutOfSync` right after a sync

A freshly synced app showing `OutOfSync` is usually not a bug but the system doing something Argo CD does not know about: extra fields Kubernetes drops from the manifest, a mutating webhook or controller changing fields, a Helm function such as `randAlphaNum` rendering differently each time, or HPA reordering `spec.metrics` (kubernetes#74099). Take those fields out of comparison with `ignoreDifferences`, or, for fields with a clear owner like HPA's, ignore them by manager in `managedFields`.

### 4.2 `ignoreDifferences` and `RespectIgnoreDifferences`

`spec.ignoreDifferences` accepts `jsonPointers` (RFC 6902 JSON Pointer), `jqPathExpressions` (JQ), and `managedFieldsManagers`. A `/` in a path becomes `~1`; the `node-role.kubernetes.io/worker` label is `/metadata/labels/node-role.kubernetes.io~1worker`.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: payment-api
  namespace: argocd
spec:
  ignoreDifferences:
    - group: apps
      kind: Deployment
      jsonPointers:
        - /spec/replicas
    - group: '*'
      kind: '*'
      managedFieldsManagers:
        - kube-controller-manager
  syncPolicy:
    syncOptions:
      - RespectIgnoreDifferences=true
```

By default `ignoreDifferences` is used **only to compute the diff**. During sync Argo CD applies the desired state as-is, with the patch computed by a three-way merge of live state, desired state, and `last-applied-configuration`. So `spec.replicas: 3` in Git can overwrite the 5 that HPA scaled to. `RespectIgnoreDifferences=true` pre-patches the desired state to drop the ignored fields before applying. It only takes effect when the resource already exists in the cluster; on creation the desired state is applied as-is.

Since 3.6 you can also put an `argocd.argoproj.io/ignore-differences` annotation on the resource manifest itself. The annotation supports `jsonPointers` only, merges with matching `spec.ignoreDifferences` entries for the same resource and kind, and the superset wins on overlap. That is handy when only some Applications generated by an ApplicationSet need the rule.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: payment-api
  annotations:
    argocd.argoproj.io/ignore-differences: |
      jsonPointers:
      - /spec/replicas
```

### 4.3 Avoiding HPA conflicts

HPA writes `spec.replicas` on a `Deployment` or `StatefulSet` directly. If Argo CD keeps comparing that field with Git, the app looks `OutOfSync` forever, and with `selfHeal` on, Argo CD pulls HPA's replicas back to the Git value and the two fight. The standard answer combines two things.

- Put `/spec/replicas` of `Deployment` and `StatefulSet` in `ignoreDifferences`.
- Set `RespectIgnoreDifferences=true` so sync does not overwrite the field either.

Ignoring everything owned by `managedFieldsManagers: [kube-controller-manager]` also works, but the scope is wider because other fields the same manager writes get ignored too. Naming `spec.replicas` explicitly is easier to read. HPA, KEDA, and Karpenter behavior and the `spec.metrics` ordering issue are covered in [Kubernetes autoscaling in production](/en/posts/k8s-autoscaling-hpa-keda-karpenter-design/).

### 4.4 Server-Side Apply, Replace, Force

How Argo CD applies manifests is another choice that comes up in production.

| Option | Command it runs | When to use | Watch out |
|---|---|---|---|
| Default | `kubectl apply` (client-side) | Ordinary resources | Fails when `last-applied-configuration` exceeds 262144 bytes |
| `ServerSideApply=true` | `kubectl apply --server-side --force-conflicts` | Large CRDs and CRs, or sharing field ownership with other tools | Field owner becomes `argocd-controller`. Partial manifests need `Validate=false` |
| `Replace=true` | `kubectl replace` or `kubectl create` | Alternative for resources too big for the annotation | Resources can be recreated and cause an outage. **Takes precedence over `ServerSideApply=true`** |
| `Force=true` | `kubectl delete` then `create` | Jobs that must be recreated each time | Only effective with `Replace=true` or client-side apply. Ignored with `ServerSideApply`, which uses `--force-conflicts` |

Server-Side Apply does not use the `kubectl.kubernetes.io/last-applied-configuration` annotation, so the 262144-byte limit disappears. It is effectively required for large CRDs such as Gateway API and big CRs, and when migrating from client-side apply, `ClientSideApplyMigration` (on by default) transfers ownership of existing fields to `argocd-controller`. Because SSA applies with `--force-conflicts`, though, it can quietly take a field another controller also writes. Fields with a different owner, like HPA's `spec.replicas`, must be settled with `ignoreDifferences` first as in section 4.3. For large CRDs in practice see [Kubernetes Gateway API in production](/en/posts/kubernetes-gateway-api-design/).

```yaml
spec:
  syncPolicy:
    syncOptions:
      - ServerSideApply=true
      - RespectIgnoreDifferences=true
      - PruneLast=true
```

## 5. Secret Management Strategies

### 5.1 The official recommendation — inject on the destination cluster

Argo CD's documentation splits secret delivery into two styles and **strongly recommends the destination-cluster style**. External Secrets Operator, Sealed Secrets, the Secrets Store CSI Driver, and Vault Secrets Operator belong there. It cautions against manifest-generation plugins such as argocd-vault-plugin (AVP) or KSOPS, where Argo CD injects the secret during rendering. The reasons are security and usability.

1. **Security**: with destination injection Argo CD never needs access to the secret. With render-time injection Argo CD handles the secret, and Argo CD **stores rendered manifests in plaintext in its Redis cache**, exposed through the repo-server's gRPC API as well. Anyone who can reach Redis or repo-server can read the secret.
2. **Usability**: with destination injection secret updates are decoupled from app sync. With render-time injection every secret change changes the manifest, so a Secret change can ride along in an unrelated release.

If render-time injection cannot be avoided, the documentation advises network policies blocking direct access to Redis and repo-server, and running Argo CD on a dedicated cluster with no other applications. It is also incompatible with the "Rendered Manifests" pattern.

```mermaid
flowchart TD
  A["Where to inject<br/>secrets"] --> B{"Is there an external<br/>secret store"}
  B -->|"yes"| C["External Secrets Operator<br/>external-secrets.io/v1"]
  B -->|"no"| D{"Keep ciphertext in Git and<br/>decrypt inside the cluster"}
  D -->|"yes"| E["Sealed Secrets<br/>or Secrets Store CSI Driver"]
  D -->|"no"| F{"Is render-time injection<br/>truly required"}
  F -->|"yes"| G["AVP · KSOPS<br/>plaintext Redis cache<br/>NetworkPolicy required"]
  F -->|"no"| H["Secrets stay outside Git<br/>manifests only<br/>reference them"]
```

### 5.2 External Secrets Operator — `external-secrets.io/v1`

ESO syncs values from external stores such as Vault, AWS Secrets Manager, or GCP Secret Manager into Kubernetes `Secret` objects in the cluster. `v1.0.0` went GA on 7 November 2025, and `v3.0.0` on 18 December 2026 removed `v1beta1` entirely. Manifests must now use `external-secrets.io/v1` only. Argo CD manages just the `ExternalSecret` reference manifest; the `Secret` holding the value is created by ESO on the destination cluster.

```yaml
apiVersion: external-secrets.io/v1
kind: ClusterSecretStore
metadata:
  name: vault-backend
spec:
  provider:
    vault:
      server: https://vault.internal
      path: kv
      version: v2
      auth:
        kubernetes:
          mountPath: kubernetes
          role: external-secrets
          serviceAccountRef:
            name: external-secrets
            namespace: external-secrets
---
apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata:
  name: payment-db
  namespace: payment
spec:
  refreshInterval: 1h
  secretStoreRef:
    name: vault-backend
    kind: ClusterSecretStore
  target:
    name: payment-db-credentials
    creationPolicy: Owner
  data:
    - secretKey: password
      remoteRef:
        key: payment/db
        property: password
```

Every `refreshInterval`, ESO re-reads the external store and updates the `Secret`. `target.creationPolicy: Owner` makes the ExternalSecret own the generated `Secret` so deleting the ExternalSecret cleans it up. From the Application's point of view only the ExternalSecret manifest is synced, and unlike render-time injection no secret value lands in Argo CD's cache. Align sync order with a PreSync hook or wave, but remember that the time ESO takes to create the `Secret` is separate from Argo CD's hook completion check.

### 5.3 Sealed Secrets and the Secrets Store CSI Driver

**Sealed Secrets** encrypts a value with the controller's public key into a `SealedSecret` resource committed to Git, and the in-cluster controller decrypts it into a `Secret`. It needs no external store and leaves reviewable ciphertext in Git. On the other hand, losing the controller's private key means losing the ability to decrypt, rotating the key requires re-encrypting existing `SealedSecret` objects, and scopes (strict, namespace-wide, cluster-wide) should be kept narrow so a sealed secret cannot be reused in another namespace. The latest release is `v0.41.2` (26 October 2026).

**The Secrets Store CSI Driver** mounts secrets from external stores as Pod volumes. By default it creates no Kubernetes `Secret`; it creates one only when `syncSecret.enabled=true`. It polls for rotation with `rotationPollInterval`, and a node plugin on each node talks to the store. It fits values read as files, like TLS certificates or credential files; apps that read environment variables need `syncSecret`. For certificate rotation and mTLS see [TLS, mTLS, and cert-manager in production](/en/posts/tls-mtls-cert-manager-production-design/).

### 5.4 Render-time injection plugins and the SOPS trade-off

AVP (argocd-vault-plugin) reads annotations on the Application and substitutes Vault values at render time. KSOPS decrypts SOPS-encrypted files at render time. Both are convenient, but the rendered plaintext manifest is still cached in Redis and exposed through the repo-server API. If you keep this style, at minimum do the following.

- Block direct access to Redis and repo-server (and commit-server if you use the Source Hydrator) with NetworkPolicy.
- Run Argo CD on a dedicated cluster with no other workloads.
- Keep secret values out of manifests and logs, and rotate the store tokens the plugin uses regularly.

Encrypting Git files with SOPS (age or KMS) is similar to Sealed Secrets in that the secret is in Git only as ciphertext. The moment Argo CD decrypts it, though, the plaintext manifest enters Redis. Reviewing an encrypted diff in Git is also hard, and you still have to decide which clusters and teams get the age key or KMS permission. When ESO on the destination cluster reads from KMS or Vault directly, Argo CD never touches even the ciphertext. Secret rotation usually triggers a Pod restart or rolling update: values injected as environment variables do not change until restart, so plan the zero-downtime swap with [Graceful shutdown](/en/posts/graceful-shutdown-design/) as the baseline.

| Approach | Where the value lives | Does Argo CD see plaintext | Refresh | Fits |
|---|---|---|---|---|
| ESO (`external-secrets.io/v1`) | Vault or cloud secret store | No | `refreshInterval` | The standard setup when an external store exists |
| Sealed Secrets | `SealedSecret` in Git | No | Commit a new `SealedSecret` | Git-only setups with no external store |
| Secrets Store CSI Driver | External store (volume mount) | No | `rotationPollInterval` | Certificates and credentials read as files |
| AVP, KSOPS | Vault or SOPS files in Git | Yes (Redis cache) | On manifest change | A stopgap while migrating away |

## 6. RBAC, AppProjects, and the December 2026 Security Patches

### 6.1 Drawing boundaries with AppProjects

Every Application belongs to one AppProject. If unset, it is the `default` project, which starts out allowing `sourceRepos: ['*']`, every cluster and namespace, and every kind of resource. You can modify `default` but not delete it, so in production create an AppProject per team or service and empty or minimize the permissions of `default`.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: payments
  namespace: argocd
spec:
  sourceRepos:
    - https://github.com/iinow/deploy-config.git
  destinations:
    - server: https://kubernetes.default.svc
      namespace: payments-*
  clusterResourceWhitelist: []
  namespaceResourceBlacklist:
    - group: rbac.authorization.k8s.io
      kind: RoleBinding
  roles:
    - name: deployer
      policies:
        - p, proj:payments:deployer, applications, get, payments/*, allow
        - p, proj:payments:deployer, applications, sync, payments/*, allow
```

`sourceRepos` supports glob patterns, `*` for one path segment and `**` for everything below, and `!` for exclusions. Avoid `*` that allows every repository and name the repository URL and path as specifically as possible. With `clusterResourceWhitelist` empty, cluster-scoped resources (ClusterRole, CRD, Namespace, and so on) cannot be created at all. `namespaceResourceBlacklist` blocks kinds that can escalate privileges, such as RoleBinding and ServiceAccount. The AppProject `roles` define RBAC roles valid only inside that project.

### 6.2 `argocd-rbac-cm` and validation commands

`policy.default` sets what authenticated users get by default. **`policy.default: role:readonly`** is the safer default: permissions granted by the default policy cannot be blocked by a `deny` rule, so a wide default is hard to narrow later. Write permissions in `policy.csv` as `p, <subject>, <resource>, <action>, <object>, <effect>`. A `deny` wins even when another rule allows the same action.

Reflecting the post-3.0 changes in RBAC syntax:

- `update` and `delete` on `applications` apply to the Application itself only. Grant changes or deletes of its managed resources separately with patterns such as `update/*/Deployment/payments/payment-api`, in the form `<action>/<group>/<kind>/<namespace>/<name>`.
- `logs, get` is enforced by default since 3.0. Grant `logs, get` explicitly on roles that should read Pod logs.
- 3.6 separated rollback into its own permission, which you can use to keep `sync` from implying rollback.

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-rbac-cm
  namespace: argocd
data:
  policy.default: role:readonly
  policy.csv: |
    g, iinow:platform, role:platform-admin
    p, role:platform-admin, applications, get, */*, allow
    p, role:platform-admin, applications, sync, */*, allow
    p, role:platform-admin, applications, create, payments/*, allow
    p, role:platform-admin, applications, update, payments/*, allow
    p, role:platform-admin, applications, update/*, payments/*, allow
    p, role:platform-admin, logs, get, payments/*, allow
    p, role:payments-deployer, applications, get, payments/*, allow
    p, role:payments-deployer, applications, sync, payments/*, allow
```

Before applying a policy, check syntax with `argocd admin settings rbac validate` and check a subject's access with `argocd admin settings rbac can`. The command reads a local file or the cluster's `argocd-rbac-cm`, so a CI job can verify permission changes too.

```bash
argocd admin settings rbac validate \
  --policy-file argocd-rbac-cm.yaml

argocd admin settings rbac can iinow:platform sync applications 'payments/payment-api' \
  --namespace argocd

argocd admin settings rbac can iinow:platform delete applications 'payments/payment-api' \
  --namespace argocd
```

### 6.3 The two December 2026 patches and the Helm `$ref` fix

Both vulnerabilities published on 15 December 2026 gave a path to arbitrary command execution in repo-server (and commit-server when the Source Hydrator is enabled). Their common trait: reachable by someone who can put a file in a repository or read an Application.

| | `GHSA-43vj-mr2c-f2gw` | `GHSA-32j2-vqvw-hj3m` |
|---|---|---|
| Severity | Critical, CVSS 9.9 | Critical, CVSS 9.9 |
| What breaks | A Kustomize `helmCharts` `releaseName` of `--post-renderer=/bin/sh` is parsed by `helm template` as a flag. Helm 3 runs the shell as a post-renderer and pipes the rendered chart to stdin, where a command substitution from the attacker's chart executes | Commit a symlink pointing into the clone's `.git`. When repo-server writes `kustomization.yaml` or the Helm dependency marker back, or commit-server writes hydration files, the link redirects the write into `.git` and overwrites `HEAD` or `config`. Git then treats the clone as a bare repository and runs a command from committed configuration on the next fetch |
| Conditions | `--enable-helm` in `kustomize.buildOptions`, a Helm 3 renderer, and `applications,get` on one Application (for example `role:readonly`). Runs during manifest generation from files uploaded through `GetManifestsWithFiles`; no sync needed | From 1.8.0. Kustomize route (view an Application plus push any branch to its repo), Helm route (push to a repo tracked by two Helm Applications, relies on a race), Source Hydrator route (push to the hydrated branch; beta and off by default) |
| Affected | From v2.1.0 (no 2.x patch), 3.0.0–3.4.18 / 3.5.0–3.5.12 / 3.6.0–3.6.6 | From v1.8.0 (v1.7.14 and earlier unaffected), 3.0.0–3.4.18 / 3.5.0–3.5.12 / 3.6.0–3.6.6 |
| Patch | 3.4.19, 3.5.13, 3.6.7 — the helm wrapper for kustomize refuses `--post-renderer` and `--post-renderer-args` and validates the release name | 3.4.19, 3.5.13, 3.6.7 — Git is configured to accept a bare repository only when named explicitly, including in the image's system gitconfig |
| Workaround | Drop `--enable-helm` or replace Kustomize with 5.8.2 or later. Helm 4 accepts only post-renderer plugin names, not executables, so the default 3.5+ setup does not meet this path; 3.4 ships Helm 3.19.4 | Mount a custom `/etc/gitconfig` with `[safe] bareRepository = explicit` on repo-server and commit-server, keeping existing Git LFS filter settings if used |

Without the patch, both are reachable with a single push or a read-only account. Flipping that around, narrowing who can push to tracked repositories and who can read Applications also reduces the impact. Still, narrowing is not a fix: 3.4.19, 3.5.13, and 3.6.7 are the releases that close both issues.

The third patch is in Helm itself. `GHSA-93vf-7wpc-3qjq` (Medium) covers memory exhaustion and limited blind SSRF while resolving external `$ref` values (`http://`, `https://`, `file://`) in `values.schema.json`. Helm v4 through 4.3.2 and v3 through 3.22.1 are affected; Helm 4.3.3 and 3.22.2 refuse external `$ref` outright. Argo CD `3.6.6` on 10 December bumped bundled Helm from 4.3.2 to 4.3.3. If a chart's schema referenced an external URL, manifest generation can now fail with `external schema $ref resolution is not supported: <url>`. The right fix is to inline the definitions in the chart; only when you cannot change the chart, set `spec.source.helm.skipSchemaValidation: true`, which turns off all schema validation of the chart's values, not just the external references.

### 6.4 Upgrade and operations checklist

- [ ] Check server and CLI versions and the bundled Helm and Kustomize with `argocd version`. If you are not on 3.6.7, 3.5.13, or 3.4.19, upgrade now.
- [ ] Upgrade by applying the whole manifest set with `kubectl apply -n argocd --server-side --force-conflicts -f ...`; the Argo CD CRDs exceed the client-side apply limit.
- [ ] If you cannot upgrade immediately, mitigate: remove `--enable-helm` from `kustomize.buildOptions`, mount a `safe.bareRepository = explicit` gitconfig on repo-server and commit-server, and narrow accounts that can push to tracked repos and those holding `applications,get`.
- [ ] Check for custom-built Helm or Kustomize binaries and `kustomize.path.<version>` entries. Move them to patched versions (Helm 4.3.3 or 3.22.2, Kustomize 5.8.2 or later).
- [ ] Before upgrading to 3.6.6 or later, render charts whose `values.schema.json` uses external `$ref` with `helm template` to see what breaks.
- [ ] Empty the permissions of the `default` AppProject and state `sourceRepos`, `destinations`, and `clusterResourceWhitelist` explicitly in per-team or per-service AppProjects.
- [ ] Set `policy.default: role:readonly` in `argocd-rbac-cm`, grant `update`, `delete`, `logs`, and `rollback` separately to the roles that need them, and verify with `argocd admin settings rbac can`.
- [ ] Put NetworkPolicy in front of repo-server and Redis and, if possible, separate Argo CD into a dedicated management cluster.
- [ ] Move secrets to destination-cluster injection (ESO `external-secrets.io/v1`, Sealed Secrets, CSI). If you keep AVP or KSOPS, apply the mitigations in section 5.4.
- [ ] Protect fields such as HPA's `spec.replicas` through sync with `ignoreDifferences` and `RespectIgnoreDifferences=true`.
- [ ] Apply large CRDs and CRs with `ServerSideApply=true`, and tell the team that `Replace=true` takes precedence over `ServerSideApply`.
- [ ] Put DB migrations in a `PreSync` Job and smoke tests in a `PostSync` Job, and do not use `ttlSecondsAfterFinished` on hook Jobs.
- [ ] With ApplicationSets, set `goTemplateOptions: ["missingkey=error"]` plus the `applicationsSync` and `preserveResourcesOnDeletion` policies, knowing a template change propagates to every service.

---

The value of GitOps is that "what is deployed in the cluster" is explainable from Git history. To keep that promise, draw the repository and permission boundaries first, declare deployment order with ApplicationSets and waves, and tame drift with `ignoreDifferences` and Server-Side Apply. And because a low-bar repo-server flaw like December's two can have working exploits within days of disclosure, upgrading to `3.6.7`, `3.5.13`, or `3.4.19` should come before everything else. Pulling secrets out of Argo CD's render path to the destination cluster is the next biggest risk reduction.
