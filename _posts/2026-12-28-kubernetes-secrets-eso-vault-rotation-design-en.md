---
layout: post
title: "Kubernetes Secrets in Production: KMS v2, ESO v3, Vault/OpenBao, and Zero-Downtime Rotation"
summary: "KMS v2 envelope encryption, ESO v3.0's v1beta1 removal and RBAC change, EKS Pod Identity vs IRSA, Vault/OpenBao delivery patterns, and zero-downtime rotation."
image: /img/og/kubernetes-secrets-eso-vault-rotation-design-en.png
image_alt: "Kubernetes Secrets in Production: KMS v2, ESO v3, Vault/OpenBao, and Zero-Downtime Rotation"
category: Dev
lang: en
ref: kubernetes-secrets-eso-vault-rotation-design
permalink: /en/posts/kubernetes-secrets-eso-vault-rotation-design/
---

<dl class="facts">
  <div><dt>Encryption</dt><dd class="long">KMS v2</dd></div>
  <div><dt>ESO</dt><dd class="long">v3.0</dd></div>
  <div><dt>Reloader</dt><dd class="long">v1.4.25</dd></div>
  <div><dt>Checklist</dt><dd class="long">12<small>items</small></dd></div>
</dl>

By default, Kubernetes stores a Secret in etcd and does very little to it. If the API server starts without `--encryption-provider-config`, the only provider is `identity`, and the `data` field lands in etcd as plain Base64 text. Base64 is an encoding, not encryption: anyone who can reach etcd or who holds read access to the Secret sees the value as-is. Worse, anyone allowed to create a Pod that uses a Secret can recover its value even without direct read permission.

The release calendar shows this area moving fast in December 2026. Kubernetes 1.38 shipped on December 16. External Secrets Operator (ESO) released **v3.0.0** on December 18 and removed `external-secrets.io/v1beta1` entirely. Sealed Secrets is at `v0.41.2` (October 26), HashiCorp Vault at 2.2.3 (December 21), OpenBao at 2.7.2 (October 26), Vault Secrets Operator (VSO) at 2.0.0 (November 12), and Stakater Reloader ships a stable `v1.4.25` (Helm chart 2.2.21) alongside a beta rewrite as v2.

This article uses **Kubernetes 1.38, ESO v3.0.0, Vault 2.2.3 / OpenBao 2.7.2, and Reloader v1.4.25** as its baseline and walks through storing, delivering, and rotating secrets in six parts.

1. Why a default Kubernetes Secret is not enough — etcd storage and KMS v2 envelope encryption
2. Delivery patterns compared — Sealed Secrets, SOPS, ESO, Vault Agent, CSI driver, VSO
3. ESO v3 in practice — `external-secrets.io/v1`, the `v1beta1` removal, and store permissions
4. EKS Pod Identity vs IRSA — trust boundaries and the ESO trap
5. Zero-downtime rotation — Reloader, file mounts vs environment variables, app reload
6. Troubleshooting table and a 12-item production checklist

## 1. Why a default Kubernetes Secret is not enough — KMS v2 envelope encryption

### 1.1 Secrets sit in etcd as plain text

There are three places a Secret goes wrong: **storage**, **access**, and **delivery and rotation**. Start with storage.

- The `identity` provider writes the object with no transformation. The official Kubernetes documentation states plainly that by default the API server stores plain-text representations of resources in etcd.
- The Base64 in `data` is an encoding for transport and display. The docs say it adds no confidentiality over plain text.
- etcd backups, snapshots, node disks, and any `kubectl get secret -o yaml` output copied out of the cluster are all plaintext leak paths.

Access control carries an equally important official warning. Kubernetes' "Good practices for Kubernetes Secrets" says **a user who can create a Pod that uses a Secret can also see the value of that Secret**. You may never grant `get secret`, yet anyone who can create Pods in that namespace can mount the Secret and read it. The same page notes that **granting `list` access implicitly lets the subject fetch the contents of the Secrets**. That is why you isolate namespaces, give people only the narrowest `get`/`watch`/`list` they need, and keep etcd access to cluster administrators.

### 1.2 EncryptionConfiguration — choosing a provider

The `providers` list in `EncryptionConfiguration` is ordered. The first provider encrypts new writes; reads try the providers in order until one can decrypt. Per the Kubernetes 1.38 docs, the choices look like this.

| Provider | Scheme | Rotation and caveats | Status |
|---|---|---|---|
| `identity` | none (plain text) | none | default, no confidentiality |
| `aescbc` | AES-CBC + PKCS#7 | not recommended (padding oracle) | key lives on the control-plane host |
| `aesgcm` | AES-GCM, random nonce | **must rotate every 200,000 writes**; avoid without automation | key on control-plane host |
| `secretbox` | XSalsa20 + Poly1305 | key on control-plane host | strong, but may fail review requirements |
| `kms` v1 | envelope, DEK per resource | deprecated in 1.28, **disabled by default since 1.29** (`--feature-gates=KMSv1=true`) | do not use |
| `kms` v2 | envelope, per-encryption DEK from API server seed | seed rotates with the KEK, **stable since 1.29** | the production default |

Local keys (`aescbc`, `aesgcm`, `secretbox`) protect against losing etcd, not against a compromised host, because the key sits in the same `EncryptionConfiguration` file. That is why `kms` v2 with a remote KEK is the practical baseline. For how application-level envelope encryption splits responsibility with it, see [Argon2id and KMS envelope encryption](/en/posts/data-encryption-argon2id-kms-envelope-design/).

### 1.3 KMS v2 — single-use DEKs derived from an API server seed

KMS v2 runs a gRPC plugin on a Unix domain socket on the control-plane host, and `kube-apiserver` calls it to wrap data encryption keys (DEKs) with a key encryption key (KEK) held in a remote KMS. The biggest change from v1 is how DEKs are created.

- **v1** generated a new DEK for every encryption and called the KMS to unwrap it on every decryption. That meant frequent, slow KMS calls.
- **v2** derives **single-use DEKs** from a secret seed held by the API server combined with random data via a key derivation function. The seed is rotated whenever the KEK is rotated. Once a DEK has been unwrapped, it stays cached in the clear in API server memory and can decrypt indefinitely without another KMS call.
- Consequently, v2 has **no `cachesize` setting**. The docs say KMS v2 does not support `cachesize` and that all unwrapped DEKs are cached in memory.
- The plugin response `timeout` defaults to **3 seconds**.

The plugin reports its compatible version and a `key_id` (the current KEK name) through the `Status` call. The API server polls it about **once a minute when healthy** and **every 10 seconds when unhealthy**. A changed `key_id` means the KEK rotated, and the API server marks old data stale. Because of the poll interval, KEK rotation is not instant, and the API server coasts on the last valid state for about **three minutes**. Plugin implementations must follow a few rules.

- If the `key_id` from `EncryptRequest` differs from `Status`, the response is discarded and the plugin is treated as unhealthy.
- The `key_id` must not flip-flop during a rotation, and a previously used `key_id` must never be reused even if the old KEK comes back (report a derivative such as `A_001` or a new value).
- Kubernetes cannot control how many writes happen, so the docs recommend rotating the KEK **at least every 90 days**.
- Plugins should keep `EncryptRequest` under 100 ms and `DecryptRequest` under 10 ms. On startup the API server may issue thousands of `DecryptRequest` calls to fill its watch cache. Kubernetes 1.38 still supports the `v2beta1` KMS API, but `v2` is the stable target.

A Secret stored in etcd begins with a provider-specific prefix. For KMS v2 it is `k8s:enc:kms:v2:`.

```bash
# Inspect which provider actually encrypted the stored Secret
etcdctl get /registry/secrets/default/my-secret | head -c 300
```

```mermaid
flowchart TB
  subgraph CP["Control plane"]
    A["kubectl apply<br/>Secret manifest"] --> B["kube-apiserver<br/>EncryptionConfiguration<br/>first provider = kms v2"]
    B -->|"gRPC · Unix socket"| C["KMS plugin<br/>timeout default 3s"]
    C <-->|"Encrypt · Decrypt<br/>Status poll every 1 min"| D["Remote KMS<br/>KEK · key_id"]
    B -->|"derive single-use DEK<br/>encrypt with AES-GCM"| E["etcd<br/>k8s:enc:kms:v2: prefix"]
  end
  F["Default identity<br/>Base64 is plain text"] -.-> E
  G["automatic-reload<br/>polls config file every 1 min"] -.-> B
```

### 1.4 Changing keys — automatic reload and re-encryption

`kube-apiserver` reads the `--encryption-provider-config` file once at startup. With `--encryption-provider-config-automatic-reload=true`, it polls the file **every minute**, so you can rotate keys without restarting the API server. The metric `apiserver_encryption_config_controller_automatic_reload_last_timestamp_seconds` shows when the new config took effect.

The order for adding a key and rewriting existing Secrets is:

```yaml
apiVersion: apiserver.config.k8s.io/v1
kind: EncryptionConfiguration
resources:
  - resources:
      - secrets
    providers:
      - kms:
          apiVersion: v2
          name: my-kms-provider
          endpoint: unix:///var/run/kms-plugin/kms.sock
          timeout: 3s
      - identity: {}
```

1. Add the new key as the first provider in `EncryptionConfiguration` and back the key material up securely.
2. Roll the config out to every API server (restart, or wait for automatic reload).
3. Rewrite existing Secrets under the new key.

```bash
# Re-save every Secret in every namespace with the current first provider
kubectl get secrets --all-namespaces -o json | kubectl replace -f -
```

4. Confirm with `etcdctl` that stored values carry the new prefix (`k8s:enc:kms:v2:`) before removing `identity` from the config. Removing `identity` too early makes any still-plaintext Secret unreadable.
5. If you lose a key, resources encrypted with it become unreadable through the API. The docs warn the only recourse is deleting the entry directly in etcd.

### 1.5 Access boundaries — RBAC and etcd

Storage encryption does not help if access control is loose. Keep these lines in place.

- Give humans `get`, `watch`, and `list` on Secrets only as exceptions. **`list` equals reading contents.**
- Anyone who can create a Pod that uses a Secret can effectively read it. In a namespace where a team can create Pods, which Secrets get created there is itself a security boundary.
- etcd access, including read-only, belongs to cluster administrators. Treat etcd backups and snapshots at the same level.
- Instead of long-lived `kubernetes.io/service-account-token` Secrets, use the short-lived `TokenRequest` tokens (projected volumes) recommended since 1.22.
- Add audit rules that catch signs of exfiltration, such as one subject reading many Secrets in quick succession.

## 2. Delivery patterns compared — Sealed Secrets, SOPS, ESO, Vault Agent, CSI, VSO

The tools differ along two axes: where the source of truth lives, and how the value reaches the Pod. Six patterns cover most production setups.

| Pattern | What the Pod receives | Rotation | Repository and operational cost |
|---|---|---|---|
| Sealed Secrets | Kubernetes Secret decrypted by the controller | sealing key renews every 30 days; rotating actual values is separate | only SealedSecret ciphertext in Git |
| SOPS (age, KMS) | Secret decrypted at deploy time | decryption at render only, no auto rotation | encrypted files in Git, plaintext appears in the render path |
| ESO v3.0 | Kubernetes Secret synced by `ExternalSecret` | re-reads the external store every `refreshInterval` | only reference manifests in Git; controller holds broad rights |
| Vault Secrets Operator 2.0 | Kubernetes Secret synced from Vault/OpenBao | CRD `refreshAfter`, `rolloutRestartTargets` | Vault-only; native Secret works with Reloader |
| Vault Agent Injector | files under `/vault/secrets` rendered by a sidecar (tmpfs) | lease renewal at 2/3, static values every 5 min | sidecar per Pod; depends on Vault availability |
| Secrets Store CSI Driver v1.6.2 | tmpfs volume mount (+ optional Secret sync) | auto rotation is **alpha**, `RequiresRepublish` | DaemonSet (privileged), SecretProviderClass management |

```mermaid
flowchart TB
  A["Where does the<br/>secret originate"] --> B{"Manage with<br/>Git only"}
  B -->|"yes · offline kubeseal"| C["Sealed Secrets<br/>sealing key: 30 days"]
  B -->|"yes · age · KMS"| D["SOPS + age · KMS<br/>Argo CD KSOPS · AVP"]
  B -->|"no · external store"| E{"Inject as a<br/>Kubernetes Secret"}
  E -->|"yes"| F["ESO v3 · VSO 2.0<br/>ExternalSecret → Secret<br/>roll out with Reloader"]
  E -->|"no · file mount"| G{"Sidecar<br/>acceptable"}
  G -->|"yes"| H["Vault Agent Injector<br/>tmpfs /vault/secrets"]
  G -->|"no"| I["Secrets Store CSI Driver<br/>SecretProviderClass<br/>rotation is alpha"]
```

### 2.1 Sealed Secrets v0.41.2 — sealing key renewal and CVE-2026-59341

Sealed Secrets turns a `SealedSecret` produced by `kubeseal` back into a Secret through an in-cluster controller. Committing ciphertext to a public repository is the selling point, but the same property means **anything committed stays in history and cannot be erased**. Treat a leaked sealing key as a compromise of every SealedSecret ever committed with it.

`v0.41.0` (October 23) and the current `v0.41.2` (October 26) changed controller behavior in a few ways.

- With `--watch-for-secrets`, the controller detects added, updated, and deleted sealing key Secrets **without a restart** (#2034).
- If someone edits the data or type of a managed Secret by hand, the controller detects it and **heals it back** from the SealedSecret (#2073). Healing is disabled by `--skip-recreate`; label and annotation changes do not trigger it, though in default mode a heal also strips labels and annotations absent from the template.
- A startup crash ("concurrent map read and map write") with `--additional-namespaces` was fixed (#2046).

Sealing keys are renewed every **30 days** by default (`--key-renew-period`, `0` disables it), and old keys are not deleted, so old SealedSecrets still decrypt. That creates a common misconception: **sealing key renewal is not rotation of the secret values themselves.** The README states that key renewal and re-encryption are not a substitute for periodically rotating real secrets. If a sealing key leaks, create a new key first with `--key-cutoff-time` (or `SEALED_SECRETS_KEY_CUTOFF_TIME`), then change the real passwords and re-seal; doing it the other way hands attackers the new values too.

Also check the patch level. **CVE-2026-59341** (CVSS 4.2, Medium, `GHSA-qj4p-m373-p2wg`) affects `v0.38.4` and earlier. The unauthenticated `POST /v1/verify` and `/v1/rotate` handlers decrypt a target Secret via `Unseal()` and then render Go templates from `spec.template.data` with the decrypted payload as context. Template failures returned HTTP 409 and successes HTTP 200, which turned the handler into a **character-by-character decryption oracle**. The root cause is that the AEAD label binding omitted `spec.template.data`, so an attacker could keep valid ciphertext and metadata while swapping in arbitrary template logic. `v0.39.0` fixed `/v1/verify`, `v0.40.0` fixed `/v1/rotate`, and `v0.41.2` is current. If you cannot upgrade immediately, block ingress to controller port 8080, but remember every Pod in the cluster can reach it and `kubectl port-forward` bypasses network policy; the real fix is upgrading. For narrowing controller namespace boundaries with NetworkPolicy, see [Kubernetes NetworkPolicy and Cilium in practice](/en/posts/kubernetes-networkpolicy-cilium-ebpf-design/).

### 2.2 SOPS with age or KMS

SOPS encrypts values inside YAML or JSON files that you commit to Git. On Argo CD you decrypt at render time with a plugin such as KSOPS or AVP. Keeping plaintext out of the repository is the benefit, but the rendered result and caches (such as the repo-server Redis cache) hold plaintext Secrets again. Keep the decryption key in the deployment system rather than with the Git author. There is no automatic rotation, so value changes, re-encryption, and re-commits are manual or need a separate pipeline. Chapter 5 of [GitOps and Argo CD in production](/en/posts/gitops-argocd-production-design/) covers repository layout and the risks of the render path.

### 2.3 ESO v3 — pulling into a native Secret

External Secrets Operator uses an `ExternalSecret` (or `ClusterExternalSecret`) and a `SecretStore` (or `ClusterSecretStore`) to read values from AWS Secrets Manager, Vault, OpenBao, and others, and turns them into a **native Kubernetes Secret**. To a Pod it is an ordinary Secret, so mounts, Reloader, and GitOps keep working. ESO re-reads the external store every `refreshInterval` and updates the Secret. The v3.0.0 API and permission changes get their own section below.

### 2.4 Vault Agent Injector — a sidecar and tmpfs

The Vault Agent Injector is a mutating webhook over Pod `CREATE` and `UPDATE`. When `vault.hashicorp.com/agent-inject: "true"` is present, it injects an **init container and a sidecar container** into the Pod. Every container gets a shared memory volume (tmpfs) mounted at `/vault/secrets`; the init container populates it before the app starts and the sidecar keeps authenticating and rendering.

- `vault.hashicorp.com/agent-inject-secret-<name>: <path>` selects the secret, and `agent-inject-template-<name>` defines the Consul Template rendering.
- Leased secrets renew at **two thirds of their lease**. Non-leased static values (KV v2) are re-fetched every **five minutes** by default (`static_secret_render_interval`). Non-renewable leased secrets are re-fetched at **90% of TTL** (`lease_renewal_threshold`, default 0.9). Database static roles with a `rotation_period` follow Vault when the value changes.
- Values arrive as files, so the app must watch the file. No Kubernetes Secret is created, so Reloader is not in the picture.
- The init container waits on Vault, so **Pod startup and autoscaling depend on Vault availability**. If Vault is slow or unreachable, new Pods do not start, and every Pod pays for a sidecar.

### 2.5 Secrets Store CSI Driver v1.6.2

The Secrets Store CSI Driver is a DaemonSet that kubelet on each node calls. A `SecretProviderClass` declares which provider (Vault, AWS, Azure, and others) and keys to fetch; mounting it as a Pod volume makes the driver fetch values over gRPC from the provider and write them to a **tmpfs volume** on Linux. Inside the node it uses hostPath for mount operations, and the driver and provider sockets also live on hostPath. The driver DaemonSet runs `privileged`, and on Windows nodes values are written to the node filesystem.

- With `syncSecret.enabled=true` you can also mirror values into a Kubernetes Secret; only then do native tools such as Reloader apply.
- **Auto rotation is still alpha** (`enableSecretRotation`). `v1.6.0` removed the dedicated rotation controller and moved to the CSI `RequiresRepublish` mechanism: kubelet periodically calls `NodePublishVolume`, and the driver re-fetches then. `--rotation-poll-interval` (default 2 minutes) is a **minimum cache duration**, not an exact schedule; check rotation in `SecretProviderClassPodStatus`. `v1.6.2` (November 5) fixed synced Secret recovery and mount handling.
- Apps reading the mounted files must watch for changes; apps consuming environment variables still need a restart.

### 2.6 Vault Secrets Operator 2.0.0

VSO is a Kubernetes operator for Vault that syncs Vault secrets into Kubernetes Secrets through CRDs such as `VaultStaticSecret`, `VaultDynamicSecret`, `VaultPKISecret`, `VaultAuth`, and `VaultConnection`. It sits in the same "native Secret" camp as ESO and fits Reloader and GitOps well.

- `v2.0.0` (November 12) removed the `kube-rbac-proxy` sidecar. The operator now serves `/metrics` over HTTPS on 8443 and runs `TokenReview` and `SubjectAccessReview` itself. The Prometheus label changes to `container="manager"`, invalid bearer tokens now get HTTP 500 instead of 401, and dashboards and alerts need adjusting.
- `v1.6.0` added event-driven immediate updates (`spec.syncConfig.instantUpdates`) and removed HCP Vault Secrets support.
- `rolloutRestartTargets` now restarts a rollout only when the Secret data actually changes (v2.0.0 fixed restarts on spec-only changes). For tools that rewrite Secrets, such as a cert-manager `Certificate`, see [TLS 1.3, mTLS, and cert-manager in production](/en/posts/tls-mtls-cert-manager-production-design/).

## 3. ESO v3 in practice — v1 API, v1beta1 removal, store boundaries

### 3.1 Release v3.0.0 — `v1beta1` is gone

The headline change in ESO `v3.0.0`, released December 18, 2026, is `#7395`: **`external-secrets.io/v1beta1` was removed from the CRDs, the Go packages, and the code**. The affected kinds are `ExternalSecret`, `ClusterExternalSecret`, `SecretStore`, and `ClusterSecretStore`; `v1` is the only version left. The Helm value `crds.unsafeServeV1Beta1` is gone too, and upgrading to 3.0 with that value set to `true` fails the chart install.

The version history runs like this.

| Release | Change for `v1beta1` |
|---|---|
| v0.16.0 | `v1` introduced; new and updated objects persist as `v1` |
| v0.17.0 | `v1beta1` deprecated and no longer served |
| v1.3.0 | `crds.unsafeServeV1Beta1` serves `v1beta1` again temporarily |
| **3.0** | `v1beta1` and `crds.unsafeServeV1Beta1` removed |

Before upgrading, check two things on every cluster: whether `v1beta1` is still being served (was the chart installed with `crds.unsafeServeV1Beta1: true`), and whether etcd still stores objects as `v1beta1` (`status.storedVersions`). Fix both while still on 2.x, then upgrade to 3.0.

```bash
# Check served/storage versions and storedVersions on the four CRDs
for crd in externalsecrets clusterexternalsecrets secretstores clustersecretstores; do
  kubectl get crd "${crd}.external-secrets.io" \
    -o jsonpath='{.metadata.name}{"\n"}{range .spec.versions[*]}  {.name}{" served="}{.served}{" storage="}{.storage}{"\n"}{end}  storedVersions={.status.storedVersions}{"\n"}'
done
```

If you still served `v1beta1`, move manifests, Helm releases, and live traffic to `v1`, remove `crds.unsafeServeV1Beta1`, and then upgrade to 3.0. Every `v1beta1` field exists in `v1` (except the alibaba and device42 providers), so switching `apiVersion` and checking with `kubectl apply --dry-run=server` is enough. Note that a Helm release whose previous manifest contains a `v1beta1` object can fail to upgrade or uninstall under the 3.0 chart, so do one `helm upgrade` on 2.x with `v1` objects first.

If `storedVersions` still lists `v1beta1`, the 3.0 CRD itself is rejected.

```
The CustomResourceDefinition "externalsecrets.external-secrets.io" is invalid:
status.storedVersions[0]: Invalid value: "v1beta1": missing from spec.versions ...
```

**Never delete the CRD to get past this.** Deleting it garbage-collects every object of that kind and the Secrets they own. Rewrite objects as `v1` and clean `storedVersions` instead.

```bash
# Rewrite every object in the current storage version (v1)
for kind in externalsecrets clusterexternalsecrets secretstores clustersecretstores; do
  kubectl get "${kind}.external-secrets.io" --all-namespaces -o json | kubectl replace -f -
done

# Tell the API server only v1 remains
for crd in externalsecrets clusterexternalsecrets secretstores clustersecretstores; do
  kubectl patch crd "${crd}.external-secrets.io" --subresource=status --type=merge \
    -p '{"status":{"storedVersions":["v1"]}}'
done
```

### 3.2 Support policy — latest minor only

ESO supports **only the newest minor version**. The moment a new minor ships, the previous one is done. Releases during the 2.x era came every two to four weeks, which makes the EOL dates in the table dense.

| ESO | Kubernetes | Released | EOL |
|---|---|---|---|
| **3.0** | 1.37 | 2026-12-18 | until the next release |
| 2.15 | 1.37 | 2026-11-10 | 2026-12-18 |
| 2.14 | 1.37 | 2026-10-16 | 2026-11-10 |
| 2.13 | 1.36 | 2026-10-16 | 2026-10-23 |

2.15 went EOL the day 3.0 shipped, and the Kubernetes version 3.0 lists is **1.37** (clusters are on 1.38, but the version ESO lists as its test target is 1.37). Upgrades should move one minor at a time. The Helm chart is now 3.0.0 with `kubeVersion` `>= 1.30.0-0`.

### 3.3 A breaking chart RBAC change — stores belong to cluster admins

v3.0.0 also changed the chart's default RBAC (`#7463`). Previously the namespace `edit` role aggregated write access to `SecretStore`, `ClusterSecretStore`, and generators. Under ESO's threat model **SecretStores and generators are cluster administrator resources**, so those rights moved to a `platform-admin` role. Ordinary editors now only manage `ExternalSecret` (and `PushSecret` when enabled).

- Teams that created `SecretStore` objects with edit rights need to bind an `external-secrets-platform-admin` style role.
- Check whether existing ClusterRole aggregation labels still pass the new permissions to subjects you did not intend.
- The same release dropped TLS 1.0 and 1.1 (#7427), rejects local credential fields in kubeconfig (#7410), and bumps Go to 1.27.4 for CVE-2026-97054 (#7337).

Designing this boundary follows the same role-separation principle as [authorization with RBAC, ABAC, and ReBAC](/en/posts/authorization-rbac-abac-rebac-design/). Because the controller holds strong rights, who can create which store defines what external secrets are readable in that cluster.

### 3.4 SecretStore vs ClusterSecretStore

| Aspect | `SecretStore` | `ClusterSecretStore` |
|---|---|---|
| Scope | one namespace | cluster-wide |
| Referenced by | ExternalSecrets in the same namespace | ExternalSecrets in namespaces allowed by `spec.conditions` |
| `serviceAccountRef` | name only | **`namespace` required** |
| Risk | any namespace editor can create one and borrow controller identity | open to all namespaces, tenant boundary collapses |

`ClusterSecretStore`'s `spec.conditions` accepts `namespaceSelector` (a label selector), `namespaces` (a name list), and `namespaceRegexes`. In a multi-tenant cluster, narrow each store with these conditions and restrict `SecretStore` creation to the platform team.

{% raw %}
```yaml
apiVersion: external-secrets.io/v1
kind: ClusterSecretStore
metadata:
  name: vault-kv
spec:
  conditions:
    - namespaceSelector:
        matchLabels:
          secrets.example.io/team: payments
  provider:
    vault:
      server: "https://vault.example.internal:8200"
      path: "kv"
      version: "v2"
      auth:
        kubernetes:
          mountPath: "kubernetes"
          role: "eso-payments"
          serviceAccountRef:
            name: "eso-payments"
            namespace: "payments"
```
{% endraw %}

### 3.5 The ExternalSecret contract — defaults and generators

An `ExternalSecret` `target` defaults to `creationPolicy: Owner` and `deletionPolicy: Retain`.

- `creationPolicy` accepts `Owner` (the ExternalSecret owns the Secret), `Orphan`, `Merge`, `None`, and `CreateOrMerge` added in v3.
- `deletionPolicy` accepts `Delete` (remove the Secret when the external value disappears), `Merge` (remove keys only), and `Retain` (keep the Secret).
- `refreshInterval: 0` disables periodic sync. Short intervals mean more provider calls and etcd writes; long intervals delay rotation.
- **Generators** referenced via `spec.dataFrom[].sourceRef.generatorRef` produce new values on every invocation. A short `refreshInterval` with a generator changes the Secret constantly, and with Reloader attached that means rollout after rollout.
- `PushSecret` and `ClusterPushSecret` do the opposite — push a Kubernetes Secret to an external store — and remain in `v1alpha1`. The `generators.external-secrets.io/v1alpha1` group contains 19 CRDs: 17 generator kinds (`ECRAuthorizationToken`, `Password`, `VaultDynamicSecret`, `STSSessionToken`, and others), `ClusterGenerator`, and `GeneratorState`, documented in v3 as an admin resource.
- v3 added validation that rejects non-string usernames in `generatorStatePolicy` (#7464).

{% raw %}
```yaml
apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata:
  name: payment-db
  namespace: payments
spec:
  refreshInterval: 1h
  secretStoreRef:
    kind: ClusterSecretStore
    name: vault-kv
  target:
    name: payment-db
    creationPolicy: Owner
    deletionPolicy: Retain
  data:
    - secretKey: password
      remoteRef:
        key: payments/database
        property: password
    - secretKey: jdbc-url
      remoteRef:
        key: payments/database
        property: url
```
{% endraw %}

## 4. EKS Pod Identity vs IRSA — trust boundaries and the ESO trap

For ESO to read AWS Secrets Manager or Parameter Store it needs AWS credentials. You can put static keys in a SecretStore, but on EKS the choices are IRSA or EKS Pod Identity. They hand out credentials differently, and **ESO has a trap when using Pod Identity**.

### 4.1 IRSA — OIDC federation and a ServiceAccount annotation

IRSA (IAM Roles for Service Accounts) registers the cluster's OIDC provider as an IAM identity provider and annotates a ServiceAccount with `eks.amazonaws.com/role-arn`. The projected ServiceAccount token is exchanged with AWS via `AssumeRoleWithWebIdentity`.

In ESO you take this path with `spec.provider.aws.auth.jwt.serviceAccountRef` on the SecretStore. On a `ClusterSecretStore` you must set `serviceAccountRef.namespace`, because the store alone does not know which namespace's ServiceAccount to use. The role trust policy pins the OIDC `sub` to `system:serviceaccount:<namespace>:<sa>` and the `aud` to `sts.amazonaws.com`.

### 4.2 EKS Pod Identity — a node agent hands out credentials

With EKS Pod Identity, an agent on each node (the Amazon EKS Pod Identity Agent) calls `AssumeRoleForPodIdentity` on the EKS Auth API and passes temporary credentials to the Pod. The cluster injects the link-local endpoint `http://169.254.170.23/v1/credentials` and a token file (`/var/run/secrets/pods.eks.amazonaws.com/serviceaccount/eks-pod-identity-token`, audience `pods.eks.amazonaws.com`, 86400-second expiry), which the SDK's container credential provider uses. No OIDC provider registration is needed.

The role's trust policy has principal `pods.eks.amazonaws.com` and must allow `sts:AssumeRole` and `sts:TagSession`. Create the association with the EKS API.

```bash
aws eks create-pod-identity-association \
  --cluster-name my-cluster \
  --namespace external-secrets \
  --service-account external-secrets \
  --role-arn arn:aws:iam::111122223333:role/eso-secrets-reader
```

### 4.3 The ESO trap — `serviceAccountRef` cannot be combined with Pod Identity

With Pod Identity a Pod only receives credentials for **the role bound to its own ServiceAccount**. The ESO controller cannot impersonate another ServiceAccount to get Pod Identity credentials, so a Store that uses Pod Identity with `serviceAccountRef` fails with `unable to create session: an IAM role must be associated with service account ...`. Leave the `auth` section out of the Store entirely; the controller obtains credentials from the single association on its `external-secrets` ServiceAccount.

One controller reading every namespace's secrets erases namespace boundaries, though. The pattern that restores them is a **role chain**.

1. Give the controller role (for example `eso-secrets-reader`) a trust policy that lets it `sts:AssumeRole` into per-team child roles.
2. Set `spec.provider.aws.role` on each Store to that team's child role.
3. Turn on `spec.provider.aws.sessionTagsPolicy: Simple` so ESO automatically attaches the session tags `esoNamespace` (the ExternalSecret's namespace), `esoStoreName`, and `esoStoreKind`.
4. Make the child role's trust policy require a condition such as `aws:PrincipalTag/esoNamespace`, so only ExternalSecrets in that namespace can use the role. The role needs `sts:TagSession`.

{% raw %}
```yaml
apiVersion: external-secrets.io/v1
kind: SecretStore
metadata:
  name: aws-payments
  namespace: payments
spec:
  provider:
    aws:
      service: SecretsManager
      region: ap-northeast-2
      role: arn:aws:iam::111122223333:role/payments-secrets-reader
      sessionTagsPolicy: Simple
```
{% endraw %}

Remember that anyone who can create a store can name any role the controller is allowed to assume. Restrict store creation to the platform team, or constrain `ClusterSecretStore` with `conditions` (section 3.4) and pair it with the session-tag condition. `sessionTagsPolicy: Custom` adds `customSessionTags`, and `sessionTags` with `transitiveTagKeys` carry fixed tags across a chain of assumed roles.

### 4.4 IRSA vs Pod Identity at a glance

| Aspect | IRSA | EKS Pod Identity |
|---|---|---|
| Trust principal | cluster OIDC provider | `pods.eks.amazonaws.com` |
| Unit of configuration | ServiceAccount annotation + IAM trust policy | Pod Identity association (namespace, SA, role) |
| Credential flow | `AssumeRoleWithWebIdentity` | node agent → `AssumeRoleForPodIdentity` |
| Pod requirement | projected SA token (OIDC) | Pod Identity agent on the node |
| ESO setup | `auth.jwt.serviceAccountRef` (`namespace` on ClusterSecretStore) | no `auth`; optional `role` + `sessionTagsPolicy` |
| Per-namespace roles | different role per SA via IRSA | controller cannot impersonate SA → child role chain + session tag condition |
| Outside the node or cluster | works anywhere with OIDC | only on nodes running the Pod Identity agent |

For a new EKS design, Pod Identity needs less setup and works through a per-node agent. It just does not fit the ESO pattern where a Store names an arbitrary ServiceAccount, so per-team separation goes through the role chain in section 4.3.

## 5. Zero-downtime rotation — Reloader, file mounts, app reload

Storing and fetching secrets well still leaves one gate: **making the running Pod use a new value the moment it changes**.

### 5.1 Environment variables vs file mounts

There are two ways to put a Secret into a Pod, and they refresh differently.

| Injection | When the Secret changes | What makes the app use the new value |
|---|---|---|
| Environment variables (`env`, `envFrom`) | **not updated** in a running Pod | recreate the Pod (rollout) |
| Volume mount | kubelet tracks and updates the volume (eventually consistent) | app re-reads the file, or restarts |
| `subPath` mount | **not updated automatically** | rollout |
| Vault Agent / CSI sidecar or volume | file refreshed periodically or on events | app watches the file |

Even a volume mount is not instant. The official docs say the delay from Secret update to projected keys can be as long as **the kubelet sync period plus cache propagation delay** (watch propagation, configured cache TTL, or zero for direct polling). The default kubelet sync period is one minute. Mounting with `subPath` opts out of updates altogether, so Secrets that need rotation should be mounted as a directory without `subPath`, letting the app follow the `..data` symlink swap.

### 5.2 Reloader — v1.4.25 is stable, v2 is beta

Stakater Reloader watches referenced Secrets and ConfigMaps and patches the workload's pod template to trigger a rolling restart. As of December 2026 the stable line is **`v1.4.25`** (November 20) with Helm chart **`2.2.21`** (November 23). The repository has feature-frozen v1 `master` (security and critical fixes only) and a **v2 rewrite on the Operator SDK that is still a prerelease** (`v2.0.0-beta.3`, November 20; chart `3.0.0-beta.6`). For new production installs, pin `v1.4.25` and plan the v2 move separately. Chart `2.2.21` honors exclude annotations on the pod template (#1274), fixes the monitor `namespaceSelector` (#1275), and skips initial-list adds for `reloadOnCreate` in scoped mode (#1283).

| Annotation | Where | Effect |
|---|---|---|
| `reloader.stakater.com/auto: "true"` | workload | restart when any referenced ConfigMap or Secret changes |
| `secret.reloader.stakater.com/auto: "true"` | workload | react only to referenced Secrets |
| `secret.reloader.stakater.com/reload: "my-secret"` | workload | watch a named Secret even if not referenced |
| `reloader.stakater.com/search: "true"` + `reloader.stakater.com/match: "true"` | workload + Secret/ConfigMap | restart only when both are set (prevents false triggers from shared Secrets) |
| `reloader.stakater.com/ignore: "true"` | Secret/ConfigMap | this resource triggers no reload on any workload |
| `secretproviderclass.reloader.stakater.com/auto: "true"` | workload | restart when a CSI SecretProviderClass changes |
| `reloader.stakater.com/rollout-strategy: "restart"` | Argo Rollouts | delete Pods instead of patching the template (avoids drift) |

Setting **`reloader.enableCSIIntegration: true`** (default `false`) in the Helm chart also detects CSI-mounted secret changes. `auto` and `search` cannot be combined; `auto` wins. `auto: "false"` disables reload for that workload.

One caution: Reloader rolls out **every time** a Secret changes. If a generator (section 3.5) produces new values on each call, or a short-lived token Secret changes every few minutes, `auto: "true"` causes a rollout storm. Narrow those with `match: "true"` plus `search: "true"`, an explicit `reload`, or `ignore`, and lengthen `refreshInterval` itself. Alongside Argo CD, a Reloader-patched pod template can show as `OutOfSync`; ignore that field with `ignoreDifferences`, or use `rollout-strategy: "restart"` for Argo Rollouts (chapter 4 of [GitOps and Argo CD in production](/en/posts/gitops-argocd-production-design/)).

### 5.3 Application reload — the Spring Boot 4 case

A Pod can receive a new Secret while the application keeps using the value it read at startup. Spring Boot 4 reads environment variables and file-injected values at startup; unless the app re-reads them, the old value stays.

- **Spring Cloud AWS Secrets Manager reload** lets the app re-read Secrets Manager periodically and swap beans only when a value changed (default check interval one minute). The three settings and the two strategies, on Spring Boot 4.x with Spring Cloud AWS 4.2.2, are in [Re-reading AWS Secrets Manager secrets in Spring without a restart](/en/posts/spring-aws-secrets-manager-reload/).
- For values held by a connection pool, such as a database password, swapping the bean can leave existing connections on the old password. Roll out new Pods to create a new pool, or let connections re-establish inside `maxLifetime` with the new credential.
- Three conditions keep rollouts seamless: a Readiness Probe gates traffic, SIGTERM drains in-flight requests before exit, and `maxUnavailable` and a PDB limit how many Pods go down at once. Probe defaults and failure thresholds are in [Kubernetes probes and resource limits](/en/posts/k8s-probes-and-resources-design/), and shutdown ordering and budgets in [Graceful shutdown in practice](/en/posts/graceful-shutdown-design/).

### 5.4 Rotation order — overlap two credentials

The heart of zero-downtime rotation is **retiring the old value only after the new one is valid**. For database users and passwords or API keys where the old value stops working the instant you replace it, the order in the secret store is "issue new (keep old valid) → propagate and roll out → confirm no consumer uses the old value → revoke the old value".

```mermaid
stateDiagram-v2
    state "Active" as Active
    state "Grace" as Grace
    state "Retired" as Retired
    [*] --> Active: issue new credential
    Active --> Grace: rotation due
    Grace --> Grace: new Pod Ready · new value
    Grace --> Retired: zero Pods on old value
    Retired --> [*]: delete old credential
```

ESO's `refreshInterval`, VSO's reconciliation, or Vault Agent lease renewal produces the new value; Reloader (or a file-watching app) moves Pods onto it. As a sequence:

```mermaid
sequenceDiagram
  participant V as Vault · AWS Secrets Manager
  participant E as External Secrets Operator
  participant A as API server · etcd
  participant R as Reloader
  participant P as Pod
  E->>V: read every refreshInterval
  V-->>E: new secret value
  E->>A: update Secret
  A-->>R: watch event
  R->>A: record restart time on pod template
  A-->>P: RollingUpdate · new Pod starts
  P->>P: receive traffic after readiness
  Note over P: with a file mount instead of env vars<br/>kubelet updates the volume
```

The slowest consumer sets when the old value can be revoked: Pods created before the rollout finished, the connection pool's `maxLifetime`, batch Jobs, and cached token expiry must all have passed. Document that wait as a grace window and do not delete the old value before it. Recording rollout and rotation durations as metrics (for example ExternalSecret `Ready` state, Reloader restart counts, 401 and auth error rates) lets you justify the grace window with data.

## 6. Troubleshooting and the 12-item production checklist

### 6.1 Common symptoms

| Symptom | Cause | Fix |
|---|---|---|
| Stored Secrets have no `k8s:enc:` prefix | no `--encryption-provider-config`, or `identity` is the first provider | make KMS v2 the first provider and rewrite every Secret |
| KMS v2 config rejected for `cachesize` | v2 does not support `cachesize` | remove it and rely on the in-memory DEK cache |
| New writes still use the old KEK after rotation | `Status` polls every minute plus up to 3 minutes of coasting | wait 3+N+M minutes, or rewrite all Secrets |
| `no matches for kind "ExternalSecret" in version "external-secrets.io/v1beta1"` | manifests or GitOps sync still on `v1beta1` | switch `apiVersion` to `external-secrets.io/v1` and validate with `--dry-run=server` |
| Helm upgrade fails: `crds.unsafeServeV1Beta1 was removed in 3.0` | chart value still set | move clients to `v1`, then drop the value |
| CRD rejected: `status.storedVersions[0] ... "v1beta1"` | etcd still stores `v1beta1` objects | `replace` every object as `v1`, then patch `storedVersions`. Do not delete the CRD |
| Helm release cannot upgrade or uninstall | previous revision manifest contains `v1beta1` objects | do one upgrade on 2.x with `v1`, or fix the release manifest per Helm docs |
| Editors cannot create `SecretStore` after upgrade | chart 3.0 RBAC change (#7463) | bind a `platform-admin` role and check aggregation labels |
| `unable to create session: an IAM role must be associated with service account` | EKS Pod Identity with `serviceAccountRef` | drop `auth` from the store; use the controller SA association plus a `role` chain |
| `AccessDenied` on `AssumeRole` with session tags | trust policy lacks `sts:TagSession` or the `PrincipalTag` condition | add `sts:TagSession` and the `aws:PrincipalTag/esoNamespace` condition |
| Pod still uses the old value after rotation | env vars, `subPath` mount, kubelet sync delay, or app cached at startup | mount a volume without `subPath`, roll out with Reloader, watch the file in the app |
| Rollout storm whenever a Secret changes | generator or short-TTL Secret with `auto: "true"` | `search` + `match`, explicit `reload`, `ignore`, tune `refreshInterval` |
| CSI-mounted values do not rotate | `enableSecretRotation` off (alpha), cache window not elapsed, provider lacks gRPC | enable rotation, check `rotationPollInterval` and `SecretProviderClassPodStatus` |
| Sealed Secrets reverts a hand-edited Secret | v0.41 auto-heal (#2073) | use `--skip-recreate` if unwanted; label and annotation edits are not healed |

### 6.2 The 12-item production checklist

- [ ] On every cluster, confirm `--encryption-provider-config` and that the first provider is `kms` v2. If `identity` is first, switch to KMS v2, rewrite all Secrets, and then remove `identity`.
- [ ] Rotate the KMS KEK at least every 90 days. Check `--encryption-provider-config-automatic-reload=true`, plugin HA, `Status` and `key_id` stability, and the 3-second `timeout` together.
- [ ] After rewriting, verify the `k8s:enc:kms:v2:` prefix with `etcdctl`, and document key backup plus the impact of losing a key (affected resources become unreadable).
- [ ] Minimize Secret RBAC. Give humans `get`/`watch`/`list` only by exception, and share that **`list` equals reading contents and Pod-create rights equal secret-read rights in that namespace**. Define etcd access, backup, and audit rules at the same time.
- [ ] Choose and document a delivery pattern per service (Sealed Secrets, SOPS, ESO, VSO, CSI, Vault Agent). Put only references and ciphertext in the GitOps repository.
- [ ] Upgrade ESO to v3.0.0. Confirm zero `external-secrets.io/v1beta1` strings in manifests and charts, `storedVersions` contains only `v1`, and the Helm value `crds.unsafeServeV1Beta1` is gone.
- [ ] Apply the ESO chart 3.0 RBAC change: separate `SecretStore`, `ClusterSecretStore`, and generator management into a `platform-admin` role, and verify existing ClusterRole aggregation labels do not pass on the new permissions.
- [ ] Narrow `ClusterSecretStore` with `spec.conditions` (`namespaceSelector`, `namespaces`, `namespaceRegexes`) and restrict store creation to the platform team.
- [ ] Decide the EKS auth boundary. With Pod Identity: controller SA association + `spec.provider.aws.role` + `sessionTagsPolicy: Simple` + `sts:TagSession` and `PrincipalTag` trust conditions. With IRSA: per-SA roles and `serviceAccountRef.namespace` on `ClusterSecretStore`.
- [ ] Review `ExternalSecret` `refreshInterval` (0 means no periodic sync), the defaults `creationPolicy: Owner` and `deletionPolicy: Retain`, and the fact that generators produce new values on every call.
- [ ] Build zero-downtime rotation: mount values that rotate as volumes without `subPath`, scope Reloader with `auto` or `search` + `match`, keep rollouts safe with readiness, preStop, and a PDB, and follow issue-new → propagate and roll out → grace window → revoke-old.
- [ ] Move Sealed Secrets to `v0.41.2` or later to cover CVE-2026-59341, and operate **both** sealing key renewal (30 days) and real value rotation. Pin versions of Vault, OpenBao, VSO, the CSI driver, and Reloader, and review releases and CVEs regularly.

---

Secret management is not a matter of picking one tool; it is about stacking boundaries. Encrypt etcd storage with KMS v2, bound access with RBAC and namespaces, deliver through native Secrets such as ESO v3 or VSO, get changes into Pods with Reloader and application reload, and overlap two credentials when replacing them. And the December 2026 changes — ESO v3.0.0's `v1beta1` removal and RBAC change, and Sealed Secrets' CVE-2026-59341 — are reasons to check versions right now. For verifying controller images with signatures and SBOMs, continue with [Supply chain security: SBOM, cosign, and SLSA in practice](/en/posts/supply-chain-security-sbom-cosign-slsa-design/).
