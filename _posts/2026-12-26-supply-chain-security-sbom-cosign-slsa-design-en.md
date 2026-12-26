---
layout: post
title: "Supply Chain Security in Practice: SBOM, Cosign v3, SLSA 1.2, and Kyverno"
summary: "CycloneDX 1.7 and SPDX 3.0.1 SBOMs, cross-scanner blind spots, Cosign v3.1.7 bundle signing, SLSA v1.2 Source Track, GitHub Attestations, Kyverno 1.20 policy."
image: /img/og/supply-chain-security-sbom-cosign-slsa-design-en.png
image_alt: "Supply Chain Security in Practice: SBOM, Cosign v3, SLSA 1.2, and Kyverno"
category: Dev
lang: en
ref: supply-chain-security-sbom-cosign-slsa-design
permalink: /en/posts/supply-chain-security-sbom-cosign-slsa-design/
---

<dl class="facts">
  <div><dt>cosign</dt><dd>3.1.7</dd></div>
  <div><dt>SBOM</dt><dd class="long">CycloneDX 1.7</dd></div>
  <div><dt>SLSA</dt><dd>v1.2</dd></div>
  <div><dt>Policy engine</dt><dd class="long">Kyverno 1.20</dd></div>
</dl>

Supply chain security is not a single "sign the image" line. The source that built the image has to be the right source, the packages inside have to be listed, known vulnerabilities in those packages have to be scanned, the workflow that signed has to be a workflow you trust, and the cluster has to **actually verify all of it before admitting the pod**. If any link is missing, the rest only pretend to verify. Generate an SBOM and swap in a different scanner, and most OS vulnerabilities quietly disappear. Sign the image with no admission policy, and unsigned images run just the same.

The baselines here are **CycloneDX 1.7** (2025-10-21, ECMA-424 2nd edition 2025-12-10), **SPDX 3.0.1**, **Trivy 0.78.0** (2026-12-14) / **Syft 1.58.0** (2026-12-16) / **Grype 0.124.0** (2026-12-17), **Cosign 3.1.7** (2026-12-17), **SLSA v1.2** (Approved 2025-11-24), GitHub **actions/attest@v4**, **Kyverno 1.20.0** (2026-11-11), and **Sigstore Policy Controller 0.15.1** (2026-03-26). A lot of these moved in the past month — Trivy's SPDX 3.0 output, Cosign's changed verification flag semantics, and Kyverno 1.20 removing legacy `ClusterPolicy` — so a 2025 tutorial either fails to run or passes for the wrong reason.

The article runs in six parts: chapter 1 maps the threat model and the pipeline; chapter 2 covers SBOM standards and the cross-scanner blind spot; chapter 3 Sigstore and Cosign v3 bundle signing; chapter 4 SLSA v1.2 and GitHub Artifact Attestations; chapter 5 Kubernetes admission verification with Kyverno and Policy Controller; chapter 6 the end-to-end workflow and checklist. For the CI workflow itself see [GitHub Actions CI/CD security](/en/posts/github-actions-cicd-security-optimization/), for image layers see [Spring Boot Docker image optimization](/en/posts/spring-boot-docker-image-optimization/), for deployment see [GitOps and Argo CD](/en/posts/gitops-argocd-production-design/), for pod isolation see [Cilium network policy](/en/posts/kubernetes-networkpolicy-cilium-ebpf-design/), and for the trust root underneath signing see [TLS 1.3, mTLS, and cert-manager](/en/posts/tls-mtls-cert-manager-production-design/).

1. Threat model and the pipeline — five pieces, baseline versions, what each proves and what it does not
2. SBOM standards and the cross-scanner blind spot — CycloneDX 1.7 vs SPDX 3.0.1, Trivy 0.77/0.78 changes, measured mixed-scanner loss, VEX for false positives
3. Sigstore and Cosign v3 — the protobuf bundle default, keyless vs KMS, v3.1.7 threshold flags, the legacy bundle verification bypass
4. SLSA v1.2 and GitHub Artifact Attestations — Build Track L0–L3, Source Track L1–L4, `actions/attest@v4`, `gh attestation verify`
5. Kubernetes admission verification — Kyverno 1.20 `ImageValidatingPolicy`, Policy Controller 0.15.1's static-key limit, registries without the Referrers API
6. End-to-end pipeline and operations — the full workflow, digest pinning, staged rollout, symptom table, a 12-item checklist

## 1. Threat model and the pipeline

### 1.1 What we are defending against

Supply chain attacks come in from places that are not your code. Five patterns cover most of what teams hit in practice.

- **Tampered dependencies or base images**: a tag stays the same while its content changes. Tags are mutable, so `nginx:1.25.0` can point at a different digest one day.
- **Polluted build environments**: a script or plugin on the CI runner quietly alters the build output. A PR title that becomes a shell command (pwn request) belongs here too.
- **Forged identity**: accepting an image signed by another workflow, another repository, or an attacker's key as "ours".
- **Silent omission**: the scan ran, but the tool combination dropped most vulnerabilities. This is the quietest and the most common.
- **Post-push tampering**: deploying by tag instead of digest and running a different image than the one you verified.

The countermeasures are SBOM, vulnerability scanning with VEX, build provenance, signatures, and admission policy. Each proves something different.

### 1.2 The five pieces — what each proves and does not

| Piece | Tools | Proves | Does **not** prove |
|---|---|---|---|
| SBOM | Syft 1.58.0, Trivy 0.78.0 | What is inside the image (components, versions, licenses) | Whether anything is vulnerable or safe |
| Scan + VEX | Grype 0.124.0, Trivy, OpenVEX | Matching against known CVEs and "not affected" decisions | Unknown vulnerabilities |
| Build provenance | SLSA v1.2, `actions/attest@v4` | Which repo, workflow, and commit built it on which platform | Code quality or absence of vulnerabilities |
| Signature | Cosign 3.1.7, Sigstore | Who (which identity) signed this digest | Whether the signer is benevolent |
| Admission policy | Kyverno 1.20, Policy Controller 0.15.1 | That non-conforming images are **blocked** | That every path is covered (that is network policy's job) |

The last two columns are the core of this article. A common mistake is "there is provenance, so it is safe." As GitHub's documentation states, provenance is an **origin proof, not a guarantee of quality or security**. Build provenance tells you the image came from the workflow you designated; vulnerabilities are a separate scan; the signature binds that output to the identity that approved it.

### 1.3 Baseline versions and recent changes

| Component | Baseline | Date | Change that matters here |
|---|---|---|---|
| CycloneDX | 1.7 / ECMA-424 2nd ed. | 2025-10-21 / 2025-12-10 | CBOM, citations, TLP, patents, external components |
| SPDX | 3.0.1 | 2024-12-17 | JSON-LD `@graph`, profiles, Security Profile |
| Trivy | 0.78.0 | 2026-12-14 | CycloneDX 1.7 since 0.71.0; 0.77.0 multi-digests and crypto checks |
| Syft / Grype | 1.58.0 / 0.124.0 | 2026-12-16 / 2026-12-17 | Grype 0.124.0 architecture awareness and search rules |
| Cosign | 3.1.7 | 2026-12-17 | P-384, `--rekor-threshold` and `--timestamp-threshold` |
| SLSA | v1.2 | 2025-11-24 | Source Track added (L1–L4) |
| actions/attest | v4 | — | Three modes (provenance, SBOM, custom) |
| Kyverno | 1.20.0 | 2026-11-11 | legacy `ClusterPolicy` removed, CEL only |
| Policy Controller | 0.15.1 | 2026-03-26 | cosign v3 dependency, static-key bundle limit remains |

Trivy 0.78.0 is the latest stable; as of 2026-12-26 there is no 0.78.1 or 0.79.0 yet. The `spdx3-json` output and SPDX 3.0 vulnerability records discussed below were merged to main and land in the next release.

### 1.4 The pipeline as one chain

```mermaid
flowchart TB
  A["GitHub Actions workflow<br/>reusable workflow"] --> B["Build image<br/>produce digest"]
  B --> C["Generate SBOM<br/>Syft or Trivy"]
  C --> D["Scan + VEX<br/>same ecosystem pair"]
  D --> E["Provenance attest<br/>actions/attest@v4"]
  E --> F["Cosign sign and attest<br/>protobuf bundle"]
  F --> G["OCI registry<br/>digest pin and Referrers"]
  G --> H["Kyverno IVPol<br/>identity and attestation"]
  H --> I["Pod runs<br/>by digest"]
```

It flows top-left to bottom-right, but failures cluster in two gaps. One is between steps 3 and 4: if the SBOM generator and the scanner belong to different ecosystems, OS vulnerabilities vanish. The other is between steps 7 and 8: if the registry does not surface the signature or the policy does not understand key-based bundles, the signature is fine while admission either over-blocks or under-blocks.

### 1.5 Trust starts from the digest

A tag is a human-readable nickname; the digest (`sha256:...`) is the content's identity. Every step — the attestation subject, the signing target, Kyverno's match key, the deployment manifest — should line up on **digests**. Kyverno's `validationConfigurations.mutateDigest: true` (the default) rewrites tag references to digests, but do not rely on that alone: pin Helm values and Kustomize image digests to the built digest. Treating deployment manifests as code, as in [Kubernetes probes and resources](/en/posts/k8s-probes-and-resources-design/), pays off right here.

## 2. SBOM standards and the cross-scanner blind spot

### 2.1 CycloneDX 1.7 and SPDX 3.0.1

Both standards list what is inside an image, but they come from different philosophies. CycloneDX evolved quickly around security (BOM); SPDX started from licensing and compliance and expanded into a profile model in 3.x.

| Aspect | CycloneDX 1.7 | SPDX 3.0.1 |
|---|---|---|
| Standardization | OWASP → Ecma TC54, **ECMA-424 2nd edition** (2025-12-10) | Linux Foundation, submitted to ISO/OMG |
| Serialization | JSON, XML, Protobuf | JSON-LD (`@context` plus a flat `@graph`), JSON, Turtle and more |
| Structure | `metadata`, `components`, `dependencies`, `vulnerabilities`, `compositions` | Node and relationship graph (packages, files, relationships, annotations all elements in `@graph`) |
| Security model | `vulnerabilities` (including VEX), CBOM, ML BOM | **Security Profile**: `security_Vulnerability`, CVSS v2/v3/v4, EPSS, KEV, SSVC, VEX assessment relationships |
| New in the latest | citations, TLP, patents, external components, license details | Profiles: Core, Software, Security, Licensing, Build, AI, Dataset, Lite, Extension |
| Tooling | Syft, Trivy, Grype, Dependency-Track, Cosign attest (`cyclonedx`) | Trivy (`spdx`/`spdx-json` = 2.3, `spdx3-json` = 3.0 experimental), enterprise and regulatory reporting |

The practical rule is simple. **If the consumer demands a format, emit that format; otherwise default to CycloneDX 1.7**, which connects generator, scanner, and attest most smoothly. Trivy still writes SPDX 2.3 for `--format spdx` and `spdx-json`; SPDX 3.0 only appears as the new experimental `spdx3-json` format from PR `#11846`, merged 2026-12-21. SPDX 3.1 is at the `3.1-rc1` tag, so 3.0.1 is the baseline.

SPDX 3.0's Security Profile expresses CVSS, EPSS, KEV, SSVC, and VEX as relationship classes. A CVE becomes a `security_Vulnerability` element; `security_CvssV3VulnAssessmentRelationship` carries score, severity, and vector; `security_VexNotAffectedVulnAssessmentRelationship` records "not affected" via `justificationType` or `impactStatement`. Consumers trip over two serialization details: numeric fields are JSON strings (for example `"score": "9.8"`) and property names carry a `security_` prefix.

### 2.2 What changed in Trivy 0.77.0 and 0.78.0

Trivy 0.71.0 (2026-06-01) added CycloneDX 1.7 read/write. 0.77.0 (2026-12-01) and 0.78.0 (2026-12-14) add:

- **Multiple package digests**: a package can carry several hashes with their sources (`rpm-sigmd5`, `dpkg-available-sha256`, `file-content`, and so on). The JSON report gained a `Digests` field; the old `Digest` stays in 0.77.0 but is slated for removal no earlier than 2027-06-01. In CycloneDX they appear as the `aquasecurity:trivy:SourcedDigest` property. Consumers parsing Trivy JSON should move to `Digests`.
- **Cryptographic asset checks (experimental)**: SHA-1-signed certificates (`CRYPTO-0001`), RSA under 2048 bits (`CRYPTO-0002`), weak curves such as P-192 (`CRYPTO-0003`), expired certificates (`CRYPTO-0004`), and guessably small EC private keys (`CRYPTO-0005`). CycloneDX output carries them only as a CBOM; rules are suppressed by ID in `.trivyignore.yaml`.
- **0.78.0**: Amazon Linux 2027 detection, ML-KEM and SLH-DSA key and signature descriptions, Terraform paths resolved from the root module directory, Python `uv` multi-version lock resolution, and other fixes.
- **SPDX 3.0 (experimental, next release)**: `#11846` (merged 2026-12-21) added `spdx3-json` output and reading SPDX 3.0.0/3.0.1 in `trivy sbom`; `#11892` (merged 2026-12-25) writes vulnerabilities into the Security Profile when `--scanners vuln` is enabled (`security_Vulnerability`, CVSS assessments, affected/underInvestigation VEX); `#11887` reads SPDX 3.0 attestations and `#11989` fixes vulnerability-to-component association on rescan. None of this is in 0.78.0 (2026-12-14), so `--format spdx3-json` works on a main build or from the next release.

### 2.3 The quietest trap — mixing the SBOM generator and the scanner drops OS vulnerabilities

Generating the SBOM with Syft and scanning with `trivy sbom`, or generating with Trivy and scanning with Grype, both report success ("read CycloneDX 1.7 JSON") while **skipping most OS package vulnerabilities**. A public measurement from 2026-12-06 showed the gap on `nginx:1.25.0` (Debian 11.7, linux/amd64) with trivy 0.77.0, syft 1.57.2, and grype 0.122.1.

| Scan path | Total findings | Unique CVEs | `libssl1.1` findings | Note |
|---|---:|---:|---:|---|
| `trivy image nginx:1.25.0` (direct) | 1,028 | 610 | 61 | Baseline |
| `trivy sbom` (Trivy-generated SBOM) | 1,028 | 610 | 61 | keeps `aquasecurity:trivy:SrcName=openssl` |
| `trivy sbom` (Syft-generated SBOM) | 255 | 255 | 0 | **75.2% missed** |
| `grype sbom:` (Syft-generated SBOM) | 659 | 413 | 32 | via the `upstream=openssl` PURL qualifier |
| `grype sbom:` (Trivy-generated SBOM) | 140 | 140 | 0 | **78.8% missed** |

The cause is that Debian and Ubuntu advisories are matched by **source package name** (`openssl`), while the image contains binary packages (`libssl1.1`). Each tool records that mapping in a different place.

- Trivy writes `aquasecurity:trivy:SrcName=openssl` and `SrcVersion` into CycloneDX component `properties`, and `trivy sbom` reads only those as the source package name.
- Syft writes the PURL qualifier `upstream=openssl` and `syft:metadata:source`.
- So `trivy sbom` does not map Syft's `upstream=` to a source package and drops `libssl1.1` from 61 findings to 0; Grype finds no `upstream=` in a Trivy SBOM and drops 32 findings to 0.

The problem has been known in Trivy discussion `#7850` since 2024 and is not Alpine-only: it affects Debian-family images broadly (material loss in 14 of 22 public images tested). The rule is one line: **when OS packages are in scope, pair the SBOM generator and the vulnerability scanner within the same ecosystem.** Syft with Grype, or `trivy image` with `trivy sbom`.

```mermaid
flowchart TB
  S["Start image scan"] --> G{"SBOM generator"}
  G -->|"Syft"| T1{"Vulnerability scanner"}
  G -->|"Trivy"| T2{"Vulnerability scanner"}
  T1 -->|"Grype"| OK1["Correct matching<br/>upstream= PURL qualifier"]
  T1 -->|"trivy sbom"| BAD1["OS source packages lost<br/>nginx example 75.2% missed"]
  T2 -->|"trivy sbom"| OK2["Correct matching<br/>SrcName property kept"]
  T2 -->|"Grype"| BAD2["OS source packages lost<br/>nginx example 78.8% missed"]
```

On language-only SBOMs (npm, Maven, Go) the three scanners mostly agree. The problem is targets like container images where OS packages are mixed in. So take container scanning all the way through one ecosystem, and generate language dependencies separately through build plugins (a Gradle CycloneDX plugin, `cyclonedx-npm`) to **merge**, or at least record which range each side covers.

### 2.4 Generate SPDX and the OS itself disappears

Watch CycloneDX combinations, but SPDX is worse. Scanning a Syft-generated SPDX-JSON with `trivy sbom` makes Trivy classify the OS family as `none` and skip OS package analysis entirely, reporting **zero vulnerabilities** (Trivy discussion `#11140`, 2026-08). On the same tar, Syft CycloneDX yielded 137 vulnerabilities while Syft SPDX retained one package and zero findings. `debian:bookworm-slim` likewise went from 89 packages to zero findings.

The reason is that Trivy locates the OS in SPDX only through the `SPDXRef-OperatingSystem-` prefix. Trivy's own SPDX includes that entry, but Syft does not describe the operating system in SPDX, leaving the distro only in the PURL qualifier (`distro=debian-12`). CycloneDX has a `"type": "operating-system"` component that Trivy reads; SPDX has nothing equivalent. An emergency workaround is `trivy sbom --distro debian/12`, which brings the OS packages back but still loses source package mapping. For Trivy scanning, **generate the SBOM as CycloneDX**.

### 2.5 Commands, without mixing the pairs

```bash
# Pair A — generate with Syft, scan with Grype (OS and language)
syft scan "registry:ghcr.io/acme/orders@${DIGEST}" -o cyclonedx-json=sbom.cdx.json
grype "sbom:sbom.cdx.json" --fail-on high --only-fixed -o sarif=grype.sarif

# Pair B — generate and scan with Trivy (matches a direct scan)
trivy image --format cyclonedx --output sbom.cdx.json "ghcr.io/acme/orders@${DIGEST}"
trivy sbom --severity HIGH,CRITICAL --exit-code 1 sbom.cdx.json
```

Syft's `registry:` and `sbom:` prefixes and Trivy's `--exit-code 1` turn the scan into a CI gate. Grype exits with code 2 when `--fail-on` is tripped. Keep the SBOM file as an artifact of the same run and bind it to the image digest with `actions/attest` (chapter 4) or `cosign attest` (chapter 3).

### 2.6 Separate false positives with VEX, not an ignore list

Scans never reach zero. A base image brings hundreds of CVEs, many of them false positives such as "code path unreachable" or "component not present." Deleting CVE IDs in `.trivyignore` erases the **why** and invites the next person to re-open them. VEX (Vulnerability Exploitability eXchange) records the judgement per vulnerability as a document.

A minimal OpenVEX document looks like this.

```json
{
  "@context": "https://openvex.dev/ns/v0.2.0",
  "author": "security@acme.example",
  "timestamp": "2026-12-26T09:00:00Z",
  "version": 1,
  "statements": [
    {
      "vulnerability": { "name": "CVE-2025-00000" },
      "products": [
        {
          "@id": "pkg:oci/orders@sha256:1111...?repository_url=ghcr.io/acme/orders",
          "subcomponents": [{ "@id": "pkg:deb/debian/libxml2" }]
        }
      ],
      "status": "not_affected",
      "justification": "vulnerable_code_not_in_execute_path",
      "impact_statement": "The affected libxml2 function is never called on our XML path"
    }
  ]
}
```

- **status**: `not_affected`, `affected`, `fixed`, `under_investigation`.
- **justification**: `component_not_present`, `vulnerable_code_not_present`, `vulnerable_code_not_in_execute_path`, `vulnerable_code_cannot_be_controlled_by_adversary`, `inline_mitigations_already_exist`. A `not_affected` statement needs a justification or an impact statement.
- **Tooling**: generate with `vexctl create`. Trivy reads OpenVEX, CSAF, and CycloneDX VEX through `--vex vex/` (file or directory), removes `not_affected` from the report and from the `--exit-code` count, and lists what was dropped with `--show-suppressed`.
- **OCI attestation (experimental)**: `cosign attest --predicate vex.json --type openvex <IMAGE>` attaches the VEX to the image so `trivy image --vex oci` finds it. But Trivy's documentation warns that `--vex oci` does **not verify the attestation signature**, so anyone with push access to the repository could attach a suppressing VEX. Use it only with registries you trust, and make sure the product purl matches the purl Trivy generates exactly.

VEX is not a replacement for the SBOM; it is the disposition record next to it. Keep the evidence linked to a ticket and review it periodically.

## 3. Sigstore and Cosign v3 — signing on the bundle format

### 3.1 Keyless and key-based signing

| Mode | Signing material | Identity check | Pros | Cons |
|---|---|---|---|---|
| Keyless | OIDC token → Fulcio short-lived cert (about 10 min) | Certificate SAN against `--certificate-identity` and `--certificate-oidc-issuer` | No private key to rotate or store, bound to the workflow identity | Depends on Fulcio and Rekor; pin identity strings exactly |
| KMS | AWS, GCP, Azure KMS, HashiCorp Vault Transit | Public key (or KMS URI) | Verifiable offline, you control it | Rotate keys, manage permissions and audit yourself |
| Static PEM | File or secret | Public key | Simplest | Fatal if leaked; no distinction between identities or workflows |

When you sign keyless from GitHub Actions, the certificate subject is the workflow that actually ran the signing step (`job_workflow_ref`). So the identity is the **reusable workflow path**, not the calling workflow — which matters for Kyverno policy design in 4.6.

### 3.2 Three defaults in Cosign v3

Cosign v3.0.0 turned v2.6's new capabilities **on by default**. The latest as of this article is v3.1.7.

1. **Protobuf bundle format by default**: signature, certificate, transparency log entry, and timestamp are packed into one standard Sigstore bundle (`application/vnd.dev.sigstore.bundle.v0.3+json`, v0.3) for both output and input. `--new-bundle-format` is deprecated but still lets you disable it.
2. **TUF signing config by default**: signing fetches service URLs (Fulcio, Rekor, TSA) from the public-good signing config in TUF; verification gets its trusted root via `--trusted-root` or TUF automatically.
3. **OCI 1.1 Referrers storage by default**: container signatures and attestations are stored as referring artifacts, not `.sig`/`.att` tags. `cosign tree` shows them as referrers under the subject digest.

v3.1.7 (2026-12-17) brings three changes. Ahead of Sigstore public-good infrastructure moving to ECDSA P-384, it adds **P-384 key support** (sigstore-go 1.4.2, `#5323`, `#5324`, `#5327`), backports an Azure credential helper fix, and adds the verification flags **`--rekor-threshold` and `--timestamp-threshold`** (`#5230`). Both default to 1.

- `--rekor-threshold=N`: require at least N verified transparency log entries; `0` skips log verification.
- `--timestamp-threshold=N`: require at least N verified RFC 3161 timestamps. If not set explicitly, signed timestamps are required only for bundles with Rekor v2 entries and no Rekor v1 entries.
- The old `--insecure-ignore-tlog=true` maps to `--rekor-threshold=0` and `--use-signed-timestamps=true` to `--timestamp-threshold=1`, but **the meaning got stricter**. The old flag meant "verify a timestamp if present"; the new threshold means "at least one is required." Following the migration hint verbatim can make a legacy (non-bundle) signature that passed yesterday fail today with `signed timestamp threshold not met: 0 < 1`. Non-bundle signatures hold at most one log entry and one timestamp, so thresholds above 1 are rejected for them too.

Security fixes were frequent too. v3.1.5 (2026-11-24), v3.1.6 (2026-11-25), and v2.6.6 (2026-12-03) address November–December advisories (GHSA-2x42-5f92-cm4x, GHSA-vv3j-mww7-7h5p, GHSA-m887-h3mp-ww97, GHSA-8984-84r5-8mvx), so use **3.1.7 or later** and log both the installer pin and `cosign version` output in CI. v4 has no stable release yet (only dev builds of the v4 Go module exist); the v3.1.2 release notes announced that deprecated functionality will be removed in v4.

### 3.3 Deprecated flags to clear before v4

The v4 preparation issue `#4696` and removal PR `#4959` collected this list. In v3.x they still work with warnings, but a pipeline that depends on them breaks in v4.

| Flag today | Replacement |
|---|---|
| `--new-bundle-format` | Always bundle; do not turn off |
| `--output-signature`, `--output`, `--output-certificate`, `--output-payload`, `--b64`, `--signature` | Included in the bundle; use `--bundle` to store as a file |
| `--rekor-url` | Transparency log entry inside the bundle; signing uses `--signing-config` |
| `--attachment`, `--attachment-tag-prefix`, `--replace`, `--experimental-oci11` | OCI 1.1 Referrers (always on) |
| `--ca-roots`, `--ca-intermediates`, `--certificate`, `--certificate-chain`, `--timestamp-certificate-chain` | `--trusted-root` |
| `--sct`, `--record-creation-timestamp`, `--rfc3161-timestamp` | Included in the bundle |
| `--signature-digest-algorithm`, `--sign-container-identity` | Bundle and Referrers (the former is in the bundle; the latter is not carried by Referrers) |
| `--private-infrastructure` | `--insecure-ignore-tlog` |
| `--fulcio-url`, `--oidc-issuer`, `--timestamp-server-url` | `--signing-config` (TUF or file) |

The goal in practice is that nothing beyond `cosign sign --yes <image>@<digest>` and `cosign verify <image>@<digest> --certificate-identity ... --certificate-oidc-issuer ...` is needed.

### 3.4 Legacy bundle verification bypass — GHSA-fx35-mq7g-6g98

Published on 2026-08-06, High (7.4, CWE-295 and CWE-347). When `cosign verify-blob` or `cosign verify-blob-attestation` receives a **legacy JSON bundle** (`LocalSignedPayload` with a `cert` field), and the `cert` content fails to parse as an X.509 certificate, Cosign silently falls back to loading it as a **raw public key** and populates `co.SigVerifier`. Whenever `SigVerifier` is set, certificate chain validation and `CheckCertificatePolicy` are skipped, so `--certificate-identity` and `--certificate-oidc-issuer` are ignored and any cryptographically valid signature exits 0 with `Verified OK`. A bundle key could also override an explicitly trusted `--key`.

- **Affected**: `cosign verify-blob` and `cosign verify-blob-attestation` with legacy bundles; up to v3.1.2 and v2.6.4.
- **Not affected**: `cosign verify` and `cosign verify-attestation` (OCI images), and the new protobuf bundle.
- **Patched**: v3.1.3, v2.6.5.
- **Check and migrate**: inspect the bundle's `mediaType` (`application/vnd.dev.sigstore.bundle+json` means the new format) and convert legacy bundles with `cosign bundle create`. Add a negative test to CI — verifying with the wrong identity must fail — so a future bypass turns the test red first.

```bash
# Find blob verification in repos and scripts
grep -rEn "verify-blob(-attestation)?" .github scripts Makefile 2>/dev/null

# Check the bundle format
jq -r '.mediaType // "no mediaType (legacy)"' artifact.bundle.json

# Convert a legacy bundle to the new bundle (confirm flags with --help on your version)
cosign bundle create --bundle old.bundle.json --artifact release.tar.gz --out release.sigstore.json
```

### 3.5 Real signing and verification commands

```bash
# Keyless sign inside GitHub Actions (workflow needs id-token: write, packages: write)
cosign sign --yes ghcr.io/acme/orders@sha256:1111...

# Verify — pin both identity and issuer
cosign verify ghcr.io/acme/orders@sha256:1111... \
  --certificate-identity "https://github.com/acme/orders/.github/workflows/release.yml@refs/heads/main" \
  --certificate-oidc-issuer "https://token.actions.githubusercontent.com"

# Sign and verify with a KMS key
cosign sign --key awskms:///alias/cosign-orders ghcr.io/acme/orders@sha256:1111...
cosign verify --key awskms:///alias/cosign-orders ghcr.io/acme/orders@sha256:1111...

# Attach and verify SBOM and provenance attestations
cosign attest --yes --predicate sbom.cdx.json --type cyclonedx ghcr.io/acme/orders@sha256:1111...
cosign attest --yes --predicate provenance.json --type slsaprovenance1 ghcr.io/acme/orders@sha256:1111...
cosign verify-attestation --type cyclonedx \
  --certificate-identity "https://github.com/acme/orders/.github/workflows/release.yml@refs/heads/main" \
  --certificate-oidc-issuer "https://token.actions.githubusercontent.com" \
  ghcr.io/acme/orders@sha256:1111...

# List signatures, attestations, and SBOMs attached to the image
cosign tree ghcr.io/acme/orders@sha256:1111...
```

The minimum signing step in GitHub Actions:

```yaml
permissions:
  contents: read
  id-token: write
  packages: write
steps:
  - uses: sigstore/cosign-installer@v4
  - run: cosign version
  - run: cosign sign --yes ghcr.io/acme/orders@{% raw %}${{ steps.build.outputs.digest }}{% endraw %}
```

`cosign-installer@v4` bundled cosign 3.1.5 as of late November 2026 but that changes per release, so print `cosign version` into the log. On the verifying side, prefer an **exact `--certificate-identity`** over `--certificate-identity-regexp`, and be clear that flags like `--insecure-ignore-tlog` trade trust away rather than fix latency.

### 3.6 The keyless sign-and-verify flow

```mermaid
sequenceDiagram
  participant CI as GitHub Actions
  participant OIDC as GitHub OIDC
  participant F as Fulcio
  participant R as Rekor
  participant REG as OCI Registry
  participant K as Kyverno
  CI->>OIDC: request id-token with workflow identity
  OIDC-->>CI: OIDC JWT
  CI->>F: request short-lived certificate with JWT
  F-->>CI: 10 minute certificate
  CI->>REG: push image and fix the digest
  CI->>R: record signature entry
  R-->>CI: bundle with transparency log entry
  CI->>REG: upload signature bundle as referrer
  K->>REG: fetch referrers or fallback tag
  K->>R: check log entry and trusted root
  K-->>K: approve when identity and issuer match
```

The certificate expires after ten minutes, but verification does not need it to be live: the Rekor entry (or an RFC 3161 timestamp) supplies the time evidence that the certificate was valid at signing. That is why turning the log off with `--rekor-threshold=0` in keyless mode also removes the evidence needed to verify an expired certificate. If you turn on `--timestamp-threshold`, check the Rekor v2 and TSA setup first.

## 4. SLSA v1.2 and GitHub Artifact Attestations

### 4.1 SLSA v1.2 — Build Track and Source Track

SLSA v1.2 was approved on 2025-11-24 and is backwards compatible with v1.1. The big addition is the **Source Track**; the Build Environment Track and Dependency Track are still under development.

**Build Track** (L0–L3):

| Level | Requirement | Focus |
|---|---|---|
| L0 | None | None |
| L1 | Provenance exists describing how it was built | Mistakes, documentation |
| L2 | Hosted build platform generates and signs provenance | Tampering after the build |
| L3 | Hardened build platform (runs isolated; signing material not accessible to user build steps) | Tampering during the build |

**Source Track** (L1–L4):

| Level | Requirement | Focus |
|---|---|---|
| L1 | Use a version control system | Discrete source revisions for precise consumption |
| L2 | Preserve change history and generate Source Provenance (continuous, immutable history, attestation per revision) | Reliable history through enforced controls and evidence |
| L3 | Enforce organizational technical controls on specific Named References | Consumers know which controls were enforced |
| L4 | Two-party review for all changes to protected branches | Resistance to insider threats and unilateral changes |

In practice, "we are SLSA L2" must name the **track and level**. GitHub Artifact Attestations targets Build Track: the default setup gives Build L2, and moving the build into a reusable workflow targets Build L3. The Source Track is raised separately through repository rulesets, branch protection, and required reviews.

### 4.2 Provenance is an origin proof, not a safety proof

GitHub's documentation says it plainly: "artifact attestations are not a guarantee that an artifact is secure. Instead, artifact attestations link you to the source code and the build instructions that produced them." Provenance confirms that the digest came from the repository, branch, workflow, and runner you designated. It does not catch dependency vulnerabilities, malicious code in build scripts, or over-privileged workflows. That is why the scan and VEX in chapter 2 and the admission policy in chapter 5 are still required.

### 4.3 actions/attest@v4 — three modes and permissions

| Mode | When used | What it produces |
|---|---|---|
| Provenance | No `sbom-path` or predicate inputs | Default **SLSA build provenance** (`https://slsa.dev/provenance/v1`) |
| SBOM | `sbom-path` provided | CycloneDX or SPDX SBOM attestation |
| Custom | `predicate-type`, `predicate`, or `predicate-path` provided | User-supplied predicate |

Required permissions are `id-token: write` (OIDC token for the Sigstore signing certificate), `attestations: write` (store the attestation), and `artifact-metadata: write` (create the artifact storage record), plus `contents: read` and `packages: write` for checkout and pushes. Public repositories use the Sigstore public-good instance; private/internal repositories use **GitHub's private Sigstore instance**. Per GitHub docs, Artifact Attestations on Free, Pro, and Team are available only for public repositories; private repositories need GitHub Enterprise Cloud.

### 4.4 Build, SBOM, and signing in one workflow

```yaml
name: release
on:
  push:
    tags: ["v*"]

permissions:
  contents: read
  id-token: write
  attestations: write
  artifact-metadata: write
  packages: write

jobs:
  release:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: docker/setup-buildx-action@v4
      - id: build
        uses: docker/build-push-action@v7
        with:
          push: true
          tags: ghcr.io/acme/orders:release
      - name: Install scanners
        run: |
          curl -sSfL https://raw.githubusercontent.com/anchore/syft/main/install.sh | sh -s -- -b /usr/local/bin v1.58.0
          curl -sSfL https://raw.githubusercontent.com/anchore/grype/main/install.sh | sh -s -- -b /usr/local/bin v0.124.0
      - name: SBOM and scan
        run: |
          DIGEST="{% raw %}${{ steps.build.outputs.digest }}{% endraw %}"
          syft scan "registry:ghcr.io/acme/orders@${DIGEST}" -o cyclonedx-json=sbom.cdx.json
          grype "sbom:sbom.cdx.json" --fail-on high --only-fixed
      - name: Attest provenance
        uses: actions/attest@v4
        with:
          subject-name: ghcr.io/acme/orders
          subject-digest: "{% raw %}${{ steps.build.outputs.digest }}{% endraw %}"
          push-to-registry: true
      - name: Attest SBOM
        uses: actions/attest@v4
        with:
          subject-name: ghcr.io/acme/orders
          subject-digest: "{% raw %}${{ steps.build.outputs.digest }}{% endraw %}"
          predicate-type: https://cyclonedx.org/bom
          predicate-path: sbom.cdx.json
          push-to-registry: true
      - uses: sigstore/cosign-installer@v4
      - run: cosign sign --yes "ghcr.io/acme/orders@{% raw %}${{ steps.build.outputs.digest }}{% endraw %}"
```

Because build, attest, and sign happen in one job, this is **Build L2**. With `push-to-registry: true` the attestation is also stored in the OCI registry so Kyverno can read it directly; otherwise it exists only in the GitHub attestations API. The SBOM comes from `syft scan`, so the scan uses the same ecosystem's Grype (section 2.3) and keeps OS vulnerabilities.

### 4.5 Build L3 — separate the signing boundary with a reusable workflow

Build L3 requires that build runs cannot influence each other and that provenance signing material is not accessible to user build steps. On GitHub, move the build logic into a **reusable workflow** (`workflow_call`), give both the caller and the reusable workflow the same permissions, and let the `attest` step in the reusable workflow sign. The certificate subject is then fixed to the reusable workflow path.

```yaml
# .github/workflows/reusable-build.yml — shared org build
on:
  workflow_call:
    inputs:
      image:
        required: true
        type: string

permissions:
  contents: read
  id-token: write
  attestations: write
  artifact-metadata: write
  packages: write

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: docker/setup-buildx-action@v4
      - id: build
        uses: docker/build-push-action@v7
        with:
          push: true
          tags: "{% raw %}${{ inputs.image }}{% endraw %}:release"
      - uses: actions/attest@v4
        with:
          subject-name: "{% raw %}${{ inputs.image }}{% endraw %}"
          subject-digest: "{% raw %}${{ steps.build.outputs.digest }}{% endraw %}"
          push-to-registry: true
```

```yaml
# calling workflow
jobs:
  release:
    uses: acme/platform/.github/workflows/reusable-build.yml@main
    with:
      image: ghcr.io/acme/orders
    permissions:
      contents: read
      id-token: write
      attestations: write
      artifact-metadata: write
      packages: write
```

Verify with `gh attestation verify`. `--repo` or `--owner` tells it where to fetch attestations and where the signing workflow lives; `--signer-workflow` pins the exact signing workflow file.

```bash
# Verify provenance for a container image
gh attestation verify "oci://ghcr.io/acme/orders@${DIGEST}" \
  --repo acme/orders \
  --signer-workflow acme/platform/.github/workflows/reusable-build.yml \
  --predicate-type https://slsa.dev/provenance/v1

# Verify a binary artifact
gh attestation verify ./dist/orders.jar --owner acme \
  --signer-workflow acme/platform/.github/workflows/reusable-build.yml
```

If the reusable workflow lives in another repository, add `--signer-repo`. The certificate subject points at the workflow that ran the signing step, so pin the reusable workflow path, not the calling repo name.

### 4.6 Consolidate to one identity

Kyverno's Sigstore bundle verification path accepts **exactly one identity per attestor** (a second entry fails with `unsupported: multiple identities are not supported at this time`). That is why a single organization-wide reusable workflow is attractive: every repository's attestations share one identity and one policy admits them all. But that identity is shared by anyone who can call the workflow, so the policy must also check the **calling repository, owner, and runner environment** inside the provenance. A reusable workflow in a public repository can be called by anyone on GitHub, which makes this check essential.

## 5. Kubernetes admission verification — Kyverno 1.20 and Policy Controller

### 5.1 Kyverno's generational change: 1.17 to 1.20

| Kyverno | Date | What changed for image verification |
|---|---|---|
| 1.17 | — | Cosign v3 support lives in `ImageValidatingPolicy` (CEL), not `ClusterPolicy` (`#15327`) |
| 1.18 | — | `ImageValidatingPolicy` and `NamespacedImageValidatingPolicy` stabilized |
| 1.19 | — | `ClusterPolicy`, `Policy`, and legacy `PolicyException` deprecated; CEL policies reach feature parity |
| 1.20.0 | 2026-11-11 | legacy engine removed; `ClusterPolicy` and `verifyImages` no longer execute |
| 1.20.1-rc.2 / 1.19.3-rc.2 | 2026-12-23 | release candidates only; stable is 1.20.0 as of 2026-12-26 |

1.20.0 added several things to `ImageValidatingPolicy`: verification against private Sigstore deployments (your own Fulcio and Rekor) and **GitHub artifact attestations**, `additionalExtensions` matching on Fulcio certificates, correct handling of cosign v2 and v3 annotations and multiple attestation versions with the newest evaluated, rejection of unverified referrers (fail closed), cache entries bound to verified content and attestors, and namespace-scoped registry credentials. If you did not migrate from 1.19, convert to CEL policies before upgrading — the Helm chart gates upgrades by default while legacy policies remain.

### 5.2 Requiring a signature and an SBOM attestation with ImageValidatingPolicy

```yaml
apiVersion: policies.kyverno.io/v1
kind: ImageValidatingPolicy
metadata:
  name: verify-orders
spec:
  validationActions: [Deny]
  failurePolicy: Fail
  matchConstraints:
    resourceRules:
      - apiGroups: [""]
        apiVersions: [v1]
        operations: [CREATE, UPDATE]
        resources: [pods]
  matchImageReferences:
    - glob: "ghcr.io/acme/orders*"
  attestors:
    - name: release
      cosign:
        keyless:
          identities:
            - subject: "https://github.com/acme/platform/.github/workflows/reusable-build.yml@refs/heads/main"
              issuer: "https://token.actions.githubusercontent.com"
          ctlog:
            url: "https://rekor.sigstore.dev"
  attestations:
    - name: sbom
      intoto:
        type: "https://cyclonedx.org/bom"
  validations:
    - expression: >-
        images.containers.map(image,
          verifyImageSignatures(image, [attestors.release])).all(e, e > 0)
      message: "Requires a signature from the trusted release workflow."
    - expression: >-
        images.containers.map(image,
          verifyAttestationSignatures(image, attestations.sbom, [attestors.release])).all(e, e > 0)
      message: "Requires a CycloneDX SBOM attestation."
  validationConfigurations:
    mutateDigest: true
    verifyDigest: true
    required: true
```

Three points. First, `matchImageReferences` selects only your image glob and lets everything else through; applying the same policy to every image in the cluster will block node and system pods, so narrow the scope. Second, `identity` must be the reusable workflow path from 4.5. Third, `mutateDigest: true` rewrites tag references to digests so admission and runtime see the same digest. `verifyDigest: true` checks the image name is a digest rather than a tag, and `required: true` makes an uncertain registry response wait or fail instead of passing.

### 5.3 Turn policies on in Audit first

Switching a new policy to `Deny` immediately blocks replacement and rescheduling of existing pods. Run `validationActions: [Audit]` first, collect which images are rejected and why from PolicyReport, then move to `Deny`. `failurePolicy: Fail` means a silent webhook blocks instead of passes (fail closed), so check Kyverno availability (at least three replicas plus a PDB) and webhook timeout first. The readiness probes from [Kubernetes probes and resources](/en/posts/k8s-probes-and-resources-design/) are the same signal that Kyverno pods are ready to take webhook traffic. If services talk directly without a TLS termination point, trust root distribution is its own plan, as in [TLS 1.3, mTLS, and cert-manager](/en/posts/tls-mtls-cert-manager-production-design/).

### 5.4 Sigstore Policy Controller 0.15.1 and static keys

Policy Controller moved from cosign v2 to v3 in 0.15.0 (2026-03-26); 0.15.1 is the latest. The common blocker is issue `#1958` (opened 2026-04-02, still open as of 2026-12-04). With a static public key (including Vault Transit or KMS) or PEM key in a `ClusterImagePolicy` authority and `signatureFormat: bundle`, images signed by Cosign v3 are **rejected**:

```
creating CheckOpts: when using the new bundle format, the authority must be keyless
```

`pkg/webhook/validator.go` stops because the new bundle format is only supported for keyless authorities. Leave `signatureFormat` unset and the default is `legacy`, which cannot find Cosign v3's default bundle signature and returns `no signatures found`. In Policy Controller 0.15.1, **static-key authority plus a Cosign v3 default bundle simply does not fit**. PR `#1968` adds keyless and RFC 3161 timestamp authorities for the new bundle format; it does not allow static-key authorities.

| Scenario | Policy Controller 0.15.1 | Kyverno 1.20 IVPol |
|---|---|---|
| Keyless (Cosign v3 default bundle format) | Yes | Yes |
| Static key or KMS with bundle format | **No** (`must be keyless`) | Yes as of 1.20 |
| Static key with legacy format (`--new-bundle-format=false`) | Yes | Yes |
| Private Sigstore trusted root | Separate setup | `keyless.trustedRoot` via CEL |

Three choices: move admission verification to Kyverno, switch to keyless signing, or sign in legacy format for now. The third is temporary because legacy disappears in v4.

### 5.5 The registry trap when the Referrers API is missing

Cosign v3 stores signatures as OCI 1.1 **Referrers**. If the registry implements `/v2/<repo>/referrers/<digest>` this is simple; if not, the client builds a **fallback tag** `sha256-<digest>` with an index listing the referrers. The trouble is that a member descriptor in that index can have its `artifactType` set to `application/vnd.oci.empty.v1+json`, with the real artifact type only on the referenced manifest.

Kyverno issue `#16664` (2026-07-19) is exactly this. When the registry returned 404 for the Referrers API, `go-containerregistry` read the fallback tag, and Kyverno 1.18.2's `fetchBundles` filtered descriptors purely on whether `artifactType` starts with `application/vnd.dev.sigstore.bundle`, discarding all of them. The result was `no signatures found` while `cosign verify` on the same image succeeded. A later comment reported that cosign v3.1.4 fills `application/vnd.dev.sigstore.bundle.v0.3+json` into the fallback index entry, so the problem did not reproduce there, and PR `#16754` reads the manifest once more for `oci.empty` entries. Still, issue `#17343` reports Kyverno 1.19.0 `ImageValidatingPolicy` failing against `dhi.io` (Referrers API 404).

| Registry | Referrers API | What to check |
|---|---|---|
| ACR | Implemented (per issue `#17363`) | No extra step |
| GHCR | 404 at the time of `#16664` | Check fallback tag and Kyverno version |
| `dhi.io` | 404 per `#17343` | Kyverno IVPol failure reported |
| Plain `registry:2` | None (fallback tag) | Passes reported with cosign 3.1.4+ and Kyverno 1.19.2 |

Check before deploying.

```bash
curl -sI -H "Accept: application/vnd.oci.image.index.v1+json" \
  "https://ghcr.io/v2/acme/orders/referrers/sha256:1111..."
# 200 → Referrers API present
# 404 → check the fallback tag
curl -s -H "Accept: application/vnd.oci.image.index.v1+json" \
  "https://ghcr.io/v2/acme/orders/manifests/sha256-1111..." | jq '.manifests[].artifactType'
```

If `artifactType` shows `application/vnd.oci.empty.v1+json`, the Kyverno policy may not see the signature. Fix it with a registry upgrade, re-signing with cosign 3.1.4 or later, or a patched Kyverno release.

### 5.6 The admission decision flow

```mermaid
flowchart TB
  P["Pod create request"] --> M{"Matches matchImageReferences"}
  M -->|"No"| A["Allow"]
  M -->|"Yes"| R["Fetch signature bundle from registry"]
  R --> F{"Referrers API response"}
  F -->|"404"| T["Read fallback tag sha256-digest"]
  F -->|"200"| V["Parse bundle and verify signature"]
  T --> V
  V --> S{"Identity and issuer match"}
  S -->|"No"| D["Deny"]
  S -->|"Yes"| AT{"Attestation checks pass"}
  AT -->|"No"| D
  AT -->|"Yes"| OK["Allow and pin digest"]
```

Most failures land in one of three places — the bundle is not found in the registry (5.5), the identity does not match (4.6), or the attestation predicate type is different. Splitting denial messages along those three lines makes production debugging much faster.

## 6. End-to-end pipeline and operations

### 6.1 Repository layout

```text
.github/workflows/
  release.yml          # called on tag push
  reusable-build.yml   # build, scan, attest, sign (Build L3 boundary)
deploy/
  kyverno/
    verify-orders.yaml # ImageValidatingPolicy (Audit → Deny)
policy/
  vex/
    orders.openvex.json
```

Keep build logic in one reusable workflow; each repository workflow only calls it. Policies and VEX live in a platform repository rather than the app repository, so onboarding a new service means widening a glob, not copying a policy.

### 6.2 Roll out in four stages

1. **Observe**: add SBOM generation (Syft or Trivy) and a same-ecosystem scan to CI and store the results. Do not gate yet, or only warn on `HIGH`. In this stage compare against a direct scan to catch the "we switched tools and CVEs dropped 75%" illusion.
2. **Provenance and signature**: enable `actions/attest@v4` (provenance and SBOM) and `cosign sign`. Move the build to a reusable workflow for Build L3 and add `gh attestation verify` and `cosign verify` to CI and the release checklist. If any script runs `cosign verify-blob`, check the bundle format and 3.1.7 or later first (3.4).
3. **Admission policy in audit**: enable Kyverno 1.20 `ImageValidatingPolicy` with `Audit` and classify denial reasons from PolicyReport. Fix Referrers support, identity strings, and predicate types here. If you run Policy Controller, check whether static key plus bundle is rejected (5.4).
4. **Block and prevent regressions**: switch to `Deny` plus `failurePolicy: Fail` and pin policy, workflow, and scanner versions with tests (wrong identity must fail, old digests must be rejected, CVEs without VEX must block). Upgrade scanners, cosign, and Kyverno only when those tests pass.

### 6.3 Symptom table

| Symptom | Cause | Response |
|---|---|---|
| Kyverno `no signatures found` | No Referrers API and fallback tag descriptors are `oci.empty` | Re-sign with cosign 3.1.4+, apply a patched Kyverno release (confirm in 1.20), upgrade the registry |
| Policy Controller `authority must be keyless` | Static key or KMS authority with `signatureFormat: bundle` | Move to Kyverno IVPol, switch to keyless, or sign in legacy format |
| SBOM scan finds far fewer than a direct scan | Generator and scanner mixed (Trivy vs Syft) | Syft with Grype, or Trivy with `trivy sbom` |
| `trivy sbom` returns zero on SPDX | Syft SPDX has no OS entry | Export CycloneDX, or pass `--distro` |
| Non-bundle signatures fail after `--timestamp-threshold=1` | Flag meaning changed from "verify if present" to "required" | Move to bundle format, or keep `--use-signed-timestamps` |
| `cosign verify-blob` passes with the wrong identity | Legacy bundle bypass in 3.1.2 and earlier (GHSA-fx35-mq7g-6g98) | Upgrade to 3.1.7+, migrate bundles, add a negative test |
| Attestation verification always empty | Predicate type mismatch (SBOM `https://cyclonedx.org/bom` vs GitHub attest default provenance) | Inspect actual types with `cosign tree` and `gh attestation verify --predicate-type` |
| Pods hang under `failurePolicy: Fail` | Kyverno webhook timeout or availability | Check Kyverno replicas, PDB, and timeout; narrow the policy scope |

### 6.4 A 12-item checklist

1. Paired the SBOM generator and vulnerability scanner within **one ecosystem** (`trivy sbom` for Trivy, Grype for Syft) and compared against a direct scan.
2. If using Trivy, emit CycloneDX 1.7 and consume the `Digests` field (the old `Digest` is slated for removal).
3. Separated false positives with VEX, with a justification or impact statement on every `not_affected`; `--vex oci` only on trusted registries.
4. Cosign is **3.1.7 or later** and CI logs the actual version. No legacy bundles remain on `verify-blob` paths.
5. Signing and verification target digests, with exact `--certificate-identity` and `--certificate-oidc-issuer` pins.
6. Planned for the bundle format default and removal of deprecated flags (`--output-signature`, `--rekor-url`, `--attachment`, and others).
7. Tested that changing `--rekor-threshold` or `--timestamp-threshold` does not break non-bundle signatures.
8. `actions/attest@v4` gets only the needed permissions (`id-token`, `attestations`, `artifact-metadata`), and private repositories have Enterprise Cloud.
9. Moved the build into a reusable workflow for Build L3 and verify with `gh attestation verify --signer-workflow`; raise the Source Track separately with branch protection and required reviews.
10. Treat provenance as an origin proof and keep vulnerability scanning, VEX, and service isolation separate.
11. Migrated to Kyverno 1.20 `ImageValidatingPolicy` (legacy `ClusterPolicy` does not execute in 1.20) and rolled out `Audit` before `Deny`.
12. Checked the target registry's Referrers API response and have denial messages that separate fallback-tag descriptors, static-key authorities, and identity mismatches.

### 6.5 Closing

Supply chain security ties five pieces to **one digest**. The SBOM lists what is inside, VEX says which of it actually matters, provenance says where it was built, the signature says who approved it, and the admission policy blocks images that break the promise. Each piece changed defaults in the past year — protobuf bundles, SPDX 3.0, the SLSA Source Track, Kyverno CEL — so old examples silently weaken a pipeline. The order stays the same: **pair the ecosystems, pin digests, add provenance and signatures, audit, enforce, prevent regressions**. Put it next to the token-permission and pwn-request defenses in [GitHub Actions CI/CD security](/en/posts/github-actions-cicd-security-optimization/), the deployment sync in [GitOps and Argo CD](/en/posts/gitops-argocd-production-design/), runtime isolation in [Cilium network policy](/en/posts/kubernetes-networkpolicy-cilium-ebpf-design/), and ingress control in [Kubernetes Gateway API](/en/posts/kubernetes-gateway-api-design/), and the line runs from build to runtime.
