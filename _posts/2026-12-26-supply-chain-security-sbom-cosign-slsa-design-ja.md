---
layout: post
title: "サプライチェーンセキュリティ実務設計：SBOM、Cosign v3、SLSA 1.2、Kyverno検証まで"
summary: "CycloneDX 1.7・SPDX 3.0.1 SBOMとクロススキャナーの死角、Cosign v3.1.7のバンドル署名、SLSA v1.2ソーストラック、GitHub Attestations、Kyverno 1.20の入場検証まで設計する。"
image: /img/og/supply-chain-security-sbom-cosign-slsa-design-ja.png
image_alt: "サプライチェーンセキュリティ実務設計：SBOM、Cosign v3、SLSA 1.2、Kyverno検証まで"
category: 開発
lang: ja
ref: supply-chain-security-sbom-cosign-slsa-design
permalink: /ja/posts/supply-chain-security-sbom-cosign-slsa-design/
---

<dl class="facts">
  <div><dt>cosign</dt><dd>3.1.7</dd></div>
  <div><dt>SBOM</dt><dd class="long">CycloneDX 1.7</dd></div>
  <div><dt>SLSA</dt><dd>v1.2</dd></div>
  <div><dt>ポリシー</dt><dd class="long">Kyverno 1.20</dd></div>
</dl>

サプライチェーンセキュリティは「イメージに署名する」一行では終わりません。イメージを作ったソースが正しいか、中にどんなパッケージが入っているか、そのパッケージに既知の脆弱性があるか、署名したワークフローが信頼するワークフローか、そしてクラスタが **本当に確認して通しているか** が一本につながっている必要があります。どこか一箇所が抜けると、残りは「確認したふり」になります。SBOMだけ作ってスキャナだけ差し替えるとOSの脆弱性の大半が静かに消え、署名だけ付けて検証ポリシーがなければ署名のないイメージもそのまま起動します。

本記事の基準バージョンは **CycloneDX 1.7**（2025-10-21、ECMA-424 第2版 2025-12-10）、**SPDX 3.0.1**、**Trivy 0.78.0**（2026-12-14）/ **Syft 1.58.0**（2026-12-16）/ **Grype 0.124.0**（2026-12-17）、**Cosign 3.1.7**（2026-12-17）、**SLSA v1.2**（2025-11-24 Approved）、GitHub **actions/attest@v4**、**Kyverno 1.20.0**（2026-11-11）、**Sigstore Policy Controller 0.15.1**（2026-03-26）です。直近1か月で変わったものが多く — TrivyのSPDX 3.0出力、Cosign検証フラグの意味変更、Kyverno 1.20でのlegacy `ClusterPolicy` 削除 — 2025年のチュートリアルをそのまま辿ると、コマンドが動かないか、間違った理由で通ってしまいます。

記事は6章構成です。1章で脅威モデルとパイプライン全体、2章でSBOM標準とクロススキャナーの死角、3章でSigstore・Cosign v3のバンドル署名、4章でSLSA v1.2とGitHub Artifact Attestations、5章でKubernetes入場検証（Kyverno・Policy Controller）の落とし穴、6章でエンドツーエンドのワークフローとチェックリストを扱います。CIワークフロー自体は [GitHub Actions CI/CD セキュリティ最適化](/ja/posts/github-actions-cicd-security-optimization/)、イメージのレイヤーは [Spring Boot Dockerイメージ最適化](/ja/posts/spring-boot-docker-image-optimization/)、デプロイは [GitOpsとArgo CD](/ja/posts/gitops-argocd-production-design/)、Podの隔離は [Ciliumネットワークポリシー](/ja/posts/kubernetes-networkpolicy-cilium-ebpf-design/)、署名の信頼の根であるTLSは [TLS 1.3・mTLSとcert-manager](/ja/posts/tls-mtls-cert-manager-production-design/) にまとめてあります。

1. 脅威モデルとパイプライン全体 — 5つの部品、基準バージョン、何を証明し何を証明しないか
2. SBOM標準とクロススキャナーの死角 — CycloneDX 1.7とSPDX 3.0.1、Trivy 0.77・0.78の変化、混在スキャンの実測、VEXによる誤検知の切り分け
3. SigstoreとCosign v3 — protobufバンドルの既定値、keylessとKMS、v3.1.7のしきい値フラグ、legacyバンドルの検証バイパス
4. SLSA v1.2とGitHub Artifact Attestations — Build Track L0〜L3、Source Track L1〜L4、`actions/attest@v4`、`gh attestation verify`
5. Kubernetes入場検証 — Kyverno 1.20 `ImageValidatingPolicy`、Policy Controller 0.15.1の静的鍵の限界、Referrers APIのないレジストリの罠
6. エンドツーエンドのパイプラインと運用 — ワークフロー全体、digest固定、段階導入、症状別対応、チェックリスト12項目

## 1. 脅威モデルとパイプライン全体

### 1.1 何を防ぐのか

サプライチェーン攻撃は「自分のコードではない場所」から入ってきます。実務でよく見る5類型に絞るとこうです。

- **依存関係・ベースイメージの改ざん**：タグは同じなのに中身が変わる。タグは可変なので、`nginx:1.25.0` がある日別のdigestを指すことがあります。
- **ビルド環境の汚染**：CIランナーで動くスクリプトやプラグインが成果物をこっそり変える。PRタイトルがシェルコマンドになるpwn requestもここです。
- **身元偽造**：別ワークフロー・別リポジトリ・攻撃者の鍵で署名したイメージを「自分たちのもの」として受け入れる。
- **見落とし**：スキャンは回ったが、ツールの組み合わせのせいで脆弱性の大半が落ちる。最も静かで最も多い問題です。
- **プッシュ後の改ざん**：digestではなくタグでデプロイし、検証したものとは別のイメージが起動する。

この5つに対応する手段がSBOM、脆弱性スキャンとVEX、ビルドの出所（provenance）、署名、入場ポリシーです。それぞれが証明するものは違います。

### 1.2 5つの部品 — 何を証明し、何を証明しないか

| 部品 | 代表ツール | 証明するもの | 証明 **しない** もの |
|---|---|---|---|
| SBOM | Syft 1.58.0、Trivy 0.78.0 | イメージに何が入っているか（コンポーネント・バージョン・ライセンス） | 脆弱かどうか、安全かどうか |
| 脆弱性スキャン + VEX | Grype 0.124.0、Trivy、OpenVEX | 既知CVEとの照合、影響なしの判断 | まだ知られていない脆弱性 |
| ビルドの出所 | SLSA v1.2、`actions/attest@v4` | どのリポジトリ・ワークフロー・コミットがどのプラットフォームでビルドしたか | コード品質、脆弱性がないこと |
| 署名 | Cosign 3.1.7、Sigstore | このdigestを誰が（どの身元が）署名したか | 署名者が善意かどうか |
| 入場ポリシー | Kyverno 1.20、Policy Controller 0.15.1 | 条件を満たさないイメージを **止める** こと | 全経路を覆っているか（それはネットワークポリシーなどの層） |

表の最後の2列が本記事の核心です。よくある誤解が「provenance（ビルドの領収書）があるから安全だ」ですが、GitHubのドキュメントも明記するとおり、provenanceは **出所の証明であって、コード品質や脆弱性ゼロの証明ではありません**。ビルドの出所は「このイメージが指定したワークフローから出たか」を確かめ、脆弱性は別途スキャンし、署名は「その成果物をどの身元が承認したか」を結び付けます。

### 1.3 基準バージョンと最近の変化

| 部品 | 基準バージョン | 日付 | 本記事で重要な変化 |
|---|---|---|---|
| CycloneDX | 1.7 / ECMA-424 第2版 | 2025-10-21 / 2025-12-10 | CBOM、citations、TLP、特許、外部コンポーネント |
| SPDX | 3.0.1 | 2024-12-17 | JSON-LD `@graph`、プロファイル、Security Profile |
| Trivy | 0.78.0 | 2026-12-14 | 0.71.0からCycloneDX 1.7、0.77.0で複数digest・暗号資産検査 |
| Syft / Grype | 1.58.0 / 0.124.0 | 2026-12-16 / 2026-12-17 | Grype 0.124.0でアーキテクチャ認識・検索ルール |
| Cosign | 3.1.7 | 2026-12-17 | P-384、`--rekor-threshold`・`--timestamp-threshold` |
| SLSA | v1.2 | 2025-11-24 | Source Track追加（L1〜L4） |
| actions/attest | v4 | — | 3モード（provenance・SBOM・custom） |
| Kyverno | 1.20.0 | 2026-11-11 | legacy `ClusterPolicy` 削除、CELポリシーのみ |
| Policy Controller | 0.15.1 | 2026-03-26 | cosign v3依存、静的鍵バンドルの限界は継続 |

Trivyの最新安定版は0.78.0で、2026-12-26時点で0.78.1や0.79.0はまだ出ていません。下で扱う `spdx3-json` 出力とSPDX 3.0への脆弱性記録はmainにマージされた段階で、次のリリースから入ります。

### 1.4 一本につながるパイプライン

```mermaid
flowchart TB
  A["GitHub Actions ワークフロー<br/>reusable workflow"] --> B["イメージビルド<br/>digest生成"]
  B --> C["SBOM生成<br/>Syft または Trivy"]
  C --> D["脆弱性スキャン + VEX<br/>同じ生態系の組で"]
  D --> E["provenance attest<br/>actions/attest@v4"]
  E --> F["Cosign 署名・attest<br/>protobuf bundle"]
  F --> G["OCIレジストリ<br/>digest固定・Referrers"]
  G --> H["Kyverno IVPol<br/>身元・attestation検証"]
  H --> I["Pod起動<br/>digestイメージ"]
```

左上から右下へ流れますが、失敗は2箇所に集まります。ひとつは3〜4工程の間 — SBOM生成器とスキャナが別の生態系だとOSの脆弱性が消えます。もうひとつは7〜8工程の間 — レジストリに署名が見えない、またはポリシーが静的鍵バンドルを理解できないと、署名は健全なのにadmissionが過剰に止めるか、ポリシーがすり抜けられます。

### 1.5 信頼の出発点はdigest

タグは人間用のあだ名で、digest（`sha256:...`）が中身の身元です。パイプラインの全工程 — attestのsubject、署名対象、Kyvernoの照合キー、デプロイマニフェスト — を **digest基準** でそろえます。Kyverno `ImageValidatingPolicy` の `validationConfigurations.mutateDigest: true`（既定）はタグ参照のPodをdigestに書き換えますが、それだけに頼らず、Helm valuesやKustomizeのimage digestもビルド成果のdigestに固定します。[Kubernetes Probeとリソース設計](/ja/posts/k8s-probes-and-resources-design/) のようにデプロイマニフェスト自体をコードとして扱う習慣がここで効きます。

## 2. SBOM標準とクロススキャナーの死角

### 2.1 CycloneDX 1.7とSPDX 3.0.1

どちらも「イメージの中のコンポーネント一覧」を書く形式ですが、設計思想が違います。CycloneDXはセキュリティ（BOM）を中心に速く進化し、SPDXはライセンス・コンプライアンスから出発して3.xでプロファイル構造に拡張しました。

| 項目 | CycloneDX 1.7 | SPDX 3.0.1 |
|---|---|---|
| 標準化 | OWASP → Ecma TC54、**ECMA-424 第2版**（2025-12-10） | Linux Foundation、ISO/OMGへ提出 |
| シリアライズ | JSON・XML・Protobuf | JSON-LD（`@context` + 平坦な `@graph`）、JSON、Turtle など |
| 構造 | `metadata`・`components`・`dependencies`・`vulnerabilities`・`compositions` | ノードと関係のグラフ（パッケージ・ファイル・関係・注釈がすべて `@graph` の要素） |
| セキュリティ表現 | `vulnerabilities`（VEX含む）、CBOM、ML BOM | **Security Profile**：`security_Vulnerability`、CVSS v2/v3/v4・EPSS・KEV・SSVC・VEX assessment 関係 |
| 最新の追加点 | citations、TLP、特許、外部コンポーネント、ライセンス詳細 | プロファイル（Core・Software・Security・Licensing・Build・AI・Dataset・Lite・Extension） |
| ツール生態系 | Syft・Trivy・Grype・Dependency-Track・Cosign attest（`cyclonedx`） | Trivy（`spdx`・`spdx-json`=2.3、`spdx3-json`=3.0実験的）、大企業・規制報告 |

実務の判断は単純です。**消費側が求める形式があればそれを出し、なければ生成器・スキャナ・attestが最も滑らかにつながるCycloneDX 1.7を既定に** します。Trivyは `--format spdx`・`spdx-json` を今もSPDX 2.3で出力し、SPDX 3.0は2026-12-21にマージされたPR `#11846` 以降の新しい実験的フォーマット `spdx3-json` でのみ出ます。SPDX 3.1は `3.1-rc1` タグの段階なので、基準は3.0.1です。

SPDX 3.0のSecurity ProfileはCVSS・EPSS・KEV・SSVC・VEXをそれぞれ関係クラスとして表現します。たとえばCVEは `security_Vulnerability` 要素になり、`security_CvssV3VulnAssessmentRelationship` がスコア・深刻度・ベクタを、`security_VexNotAffectedVulnAssessmentRelationship` が「影響なし」を `justificationType` や `impactStatement` で持ちます。数値フィールドはJSON文字列で直列化され（例：`"score": "9.8"`）、プロパティ名に `security_` 接頭辞が付く点が消費側実装でよく引っかかります。

### 2.2 Trivy 0.77.0・0.78.0で変わったこと

Trivy 0.71.0（2026-06-01）がCycloneDX 1.7の読み書きを入れ、0.77.0（2026-12-01）と0.78.0（2026-12-14）が次を加えました。

- **複数パッケージdigest**：1パッケージに複数のハッシュとその出所を記録します（`rpm-sigmd5`、`dpkg-available-sha256`、`file-content` など）。JSONレポートに `Digests` フィールドができ、旧 `Digest` は0.77.0では残るものの最短で2027-06-01以降に削除予定です。CycloneDXでは `aquasecurity:trivy:SourcedDigest` プロパティで出ます。Trivy JSONを読む側は `Digests` へ移行します。
- **暗号資産検査（実験的）**：SHA-1署名証明書（`CRYPTO-0001`）、2048ビット未満のRSA（`CRYPTO-0002`）、P-192などの弱い曲線（`CRYPTO-0003`）、期限切れ証明書（`CRYPTO-0004`）、推測可能な小さいEC秘密鍵（`CRYPTO-0005`）。CycloneDX出力ではCBOMとしてのみ入り、`.trivyignore.yaml` でルールIDを抑制します。
- **0.78.0**：Amazon Linux 2027の識別、ML-KEM・SLH-DSAの鍵・署名アルゴリズム記述、Terraformのルートモジュール基準パス解決、Python `uv` の複数バージョン解決など修正。
- **SPDX 3.0（実験的、次リリース予定）**：`#11846`（2026-12-21マージ）が `spdx3-json` 出力と `trivy sbom` のSPDX 3.0.0/3.0.1読み込みを追加し、`#11892`（2026-12-25マージ）が `--scanners vuln` 時にSecurity Profileで脆弱性（`security_Vulnerability`、CVSS assessment、affected/underInvestigation VEX）を記録します。`#11887` はSPDX 3.0 attestationの読み込み、`#11989` は再スキャン時の脆弱性–コンポーネント紐付け修正です。0.78.0（2026-12-14）にはまだ入らないので、`--format spdx3-json` はmainビルドか次リリースで動きます。

### 2.3 最も静かな罠 — SBOM生成器とスキャナを混ぜるとOS脆弱性が消える

SBOMをSyftで作って `trivy sbom` でスキャンする、またはTrivyで作ってGrypeでスキャンする組み合わせは、どちらも「CycloneDX 1.7 JSONを読めた」と成功を報告しながら **OSパッケージの脆弱性の大半を飛ばします**。2026-12-06に公開された実測が、`nginx:1.25.0`（Debian 11.7、linux/amd64）でこの差を数字で示しました（trivy 0.77.0、syft 1.57.2、grype 0.122.1基準）。

| スキャン経路 | 総検出 | 固有CVE | `libssl1.1` 検出 | 備考 |
|---|---:|---:|---:|---|
| `trivy image nginx:1.25.0`（直接） | 1,028 | 610 | 61 | 基準線 |
| `trivy sbom`（Trivyが作ったSBOM） | 1,028 | 610 | 61 | `aquasecurity:trivy:SrcName=openssl` を保持 |
| `trivy sbom`（Syftが作ったSBOM） | 255 | 255 | 0 | **75.2% 取りこぼし** |
| `grype sbom:`（Syftが作ったSBOM） | 659 | 413 | 32 | `upstream=openssl` PURL qualifier |
| `grype sbom:`（Trivyが作ったSBOM） | 140 | 140 | 0 | **78.8% 取りこぼし** |

原因は、Debian・Ubuntuのアドバイザリが **ソースパッケージ名**（`openssl`）で照合される点です。イメージに見えるのはバイナリパッケージ（`libssl1.1`）で、それをソースパッケージに結ぶメタデータの置き場所がツールごとに違います。

- TrivyはCycloneDXのコンポーネント `properties` に `aquasecurity:trivy:SrcName=openssl`・`SrcVersion` を書き、`trivy sbom` はこのプロパティだけをソースパッケージ名として読みます。
- SyftはPURL qualifier `upstream=openssl` と `syft:metadata:source` に書きます。
- つまり `trivy sbom` はSyft SBOMの `upstream=` をソースパッケージに写像できず `libssl1.1` を61件から0件に落とし、GrypeはTrivy SBOMに `upstream=` がないため32件を0件に落とします。

この問題は2024年からTrivyディスカッション `#7850` で知られており、Alpineだけの問題ではなくDebian系全般（公開22イメージ中14イメージで有意な損失）に及びます。ルールは一つです。**OSパッケージが対象に入るなら、SBOM生成器と脆弱性スキャナを同じ生態系で組にします。** Syft ↔ Grype、Trivy image ↔ `trivy sbom`。

```mermaid
flowchart TB
  S["イメージスキャン開始"] --> G{"SBOM生成器"}
  G -->|"Syft"| T1{"脆弱性スキャナ"}
  G -->|"Trivy"| T2{"脆弱性スキャナ"}
  T1 -->|"Grype"| OK1["正常に照合<br/>upstream= PURL qualifier"]
  T1 -->|"trivy sbom"| BAD1["OSソースパッケージ欠落<br/>nginx例 75.2%欠落"]
  T2 -->|"trivy sbom"| OK2["正常に照合<br/>SrcNameプロパティ保持"]
  T2 -->|"Grype"| BAD2["OSソースパッケージ欠落<br/>nginx例 78.8%欠落"]
```

言語パッケージ（npm・Maven・Go）だけのSBOMでは3つのスキャナはおおむね同じ結論を出します。問題はコンテナイメージのようにOSパッケージが混ざる対象です。だからコンテナのスキャンは一つの生態系で最後まで通し、言語依存関係はビルドプラグイン（GradleのCycloneDXプラグイン、`cyclonedx-npm` など）で別に作り、**統合する** か、少なくともどちらがどの範囲を担うかを記録します。

### 2.4 SPDXで作るとOSそのものが消える罠

CycloneDXの組み合わせも注意ですが、SPDXはさらに厄介です。Syftが作ったSPDX-JSONを `trivy sbom` でスキャンすると、TrivyはOSファミリを `none` と判定しOSパッケージ解析を丸ごと飛ばして **脆弱性0件** を報告します（Trivyディスカッション `#11140`、2026-08）。同じtarでSyft CycloneDXは137件、Syft SPDXは1パッケージだけ認識して0件でした。`debian:bookworm-slim` も89パッケージが0件になりました。

理由は、TrivyがSPDXでは `SPDXRef-OperatingSystem-` 接頭辞だけでOSを探すからです。Trivy自身が書いたSPDXにはその項目がありますが、SyftはOSをSPDXに書かないため、ディストリ情報はPURL qualifier（`distro=debian-12`）にしか残りません。CycloneDXには `"type": "operating-system"` コンポーネントがあり読めますが、SPDXにはありません。応急処置として `trivy sbom --distro debian/12` のようにディストリを手動指定すればOSパッケージは戻りますが、ソースパッケージの写像は依然として失うので、**TrivyでスキャンするSBOMはCycloneDXで** 作るのが定石です。

### 2.5 同じ生態系の組でコマンドを整理

```bash
# 組A — Syftで作りGrypeでスキャン（OS・言語とも）
syft scan "registry:ghcr.io/acme/orders@${DIGEST}" -o cyclonedx-json=sbom.cdx.json
grype "sbom:sbom.cdx.json" --fail-on high --only-fixed -o sarif=grype.sarif

# 組B — Trivyで作りTrivyでスキャン（直接スキャンと同じ結果）
trivy image --format cyclonedx --output sbom.cdx.json "ghcr.io/acme/orders@${DIGEST}"
trivy sbom --severity HIGH,CRITICAL --exit-code 1 sbom.cdx.json
```

Syftの `registry:`・`sbom:` 接頭辞とTrivyの `--exit-code 1` はCIのゲートにするためです。Grypeは `--fail-on` に引っかかると終了コード2で終わります。SBOMファイルは同じrunの成果物として残し、`actions/attest`（4章）や `cosign attest`（3章）でイメージdigestに結び付けます。

### 2.6 誤検知は抑制リストではなくVEXで切り分ける

スキャン結果が0件になることはありません。ベースイメージ由来のCVEが数百件あり、その多くは「コード経路に届かない」「該当コンポーネントがイメージにない」といった誤検知です。`.trivyignore` でCVE番号だけ消すと **なぜ** 消したかが失われ、次の人がまた開きます。VEX（Vulnerability Exploitability eXchange）は脆弱性ごとの判断を文書として残す形式です。

OpenVEXの最小例です。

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
      "impact_statement": "libxml2の該当関数はXML解析経路から呼ばれない"
    }
  ]
}
```

- **status**：`not_affected`、`affected`、`fixed`、`under_investigation` の4つ。
- **justification**：`component_not_present`、`vulnerable_code_not_present`、`vulnerable_code_not_in_execute_path`、`vulnerable_code_cannot_be_controlled_by_adversary`、`inline_mitigations_already_exist`。`not_affected` には justification か impact statement のどちらかが必須です。
- **ツール**：`vexctl create` で生成します。Trivyは `--vex vex/`（ファイル・ディレクトリ）でOpenVEX・CSAF・CycloneDX VEXを読み、`not_affected` をレポートと `--exit-code` の計算から外し、何が落ちたかを `--show-suppressed` で示します。
- **OCI添付（実験的）**：`cosign attest --predicate vex.json --type openvex <IMAGE>` でイメージにVEX attestationを付け、`trivy image --vex oci` が自動で見つけます。ただしTrivyの公式ドキュメントは `--vex oci` がattestationの署名を **検証しない** ため、リポジトリにプッシュできる人が抑制VEXを付けられる点を警告しています。信頼するレジストリでのみ使い、プロダクトのpurlがTrivyの生成するpurlと完全に一致している必要があります。

VEXはSBOMの代替ではなく、SBOMに対する判断の記録です。根拠をチケット番号とともに残し、定期的に見直します。

## 3. SigstoreとCosign v3 — バンドル形式へ移った署名

### 3.1 Keylessと鍵ベース署名

| 方式 | 署名材料 | 身元確認 | 利点 | 欠点 |
|---|---|---|---|---|
| Keyless | OIDCトークン → Fulcioの短期証明書（約10分） | 証明書SANと `--certificate-identity`・`--certificate-oidc-issuer` | ローテーション・保管する秘密鍵がない、ワークフロー身元に結ばれる | Fulcio・Rekor依存、身元文字列を正確に固定する必要 |
| KMS | AWS・GCP・Azure KMS、HashiCorp Vault Transit | 公開鍵（またはKMS URI） | オフラインで検証可能、自社で統制 | 鍵のローテーション・権限・監査を別途管理 |
| 静的PEM鍵 | ファイル・シークレット | 公開鍵 | 最も単純 | 漏えい時に致命的、身元・ワークフローを区別できない |

GitHub Actionsでkeyless署名すると、証明書のsubjectは **署名ステップを実際に実行したワークフロー**（`job_workflow_ref`）になります。呼び出しワークフローではなく再利用ワークフローのパスで身元が決まるので、後のKyvernoポリシー設計（4.6節）に噛み合います。

### 3.2 Cosign v3の3つの既定値

Cosign v3.0.0はv2.6の新機能を **既定で** 有効にしました。本記事時点の最新はv3.1.7です。

1. **protobufバンドル形式が既定**：署名・証明書・透明性ログ項目・タイムスタンプを1つのオブジェクトに包む標準Sigstoreバンドル（`application/vnd.dev.sigstore.bundle.v0.3+json`、v0.3）が既定の出力・入力です。`--new-bundle-format` は非推奨ですがまだ無効にできます。
2. **TUF署名設定が既定**：署名時にサービスURL（Fulcio・Rekor・TSA）をTUFのpublic-good signing configから取得します。検証は `--trusted-root`（または自動TUF）で信頼ルートを取ります。
3. **OCI 1.1 Referrers保存が既定**：コンテナ署名・attestationは `.sig`・`.att` タグではなく **referring artifact** として保存されます。`cosign tree` で見るとsubject digestの下にreferrerとして並びます。

v3.1.7（2026-12-17）の変化は3つです。Sigstore公開インスタンスがECDSA P-384へ移る準備として **P-384鍵対応**（sigstore-go 1.4.2、`#5323`・`#5324`・`#5327`）を入れ、Azure credential helperの修正をバックポートし、`#5230` で検証フラグ **`--rekor-threshold`・`--timestamp-threshold`** を追加しました。どちらも既定値は1です。

- `--rekor-threshold=N`：検証済みの透明性ログ項目が最低N件必要。`0` ならログ検証を飛ばします。
- `--timestamp-threshold=N`：検証済みのRFC 3161タイムスタンプが最低N件必要。明示しない場合、Rekor v2項目のみでv1がないバンドルにだけタイムスタンプを要求します。
- 旧 `--insecure-ignore-tlog=true` → `--rekor-threshold=0`、`--use-signed-timestamps=true` → `--timestamp-threshold=1` に名前が変わりましたが **意味は厳しくなりました**。旧フラグは「あれば検証」、新しきい値は「最低1件必須」です。案内文どおりに置き換えると、前日まで通っていた非バンドル（legacy）署名が `signed timestamp threshold not met: 0 < 1` で落ちることがあります。非バンドル署名はログ項目・タイムスタンプをそれぞれ1つしか持てないので、`--rekor-threshold=2` のような値も拒否されます。

セキュリティ修正も多めでした。v3.1.5（2026-11-24）・v3.1.6（2026-11-25）・v2.6.6（2026-12-03）が11〜12月の勧告（GHSA-2x42-5f92-cm4x、GHSA-vv3j-mww7-7h5p、GHSA-m887-h3mp-ww97、GHSA-8984-84r5-8mvx）を修正したので、**3.1.7以上** を使い、CIではインストーラの固定と `cosign version` の出力をログに残します。v4はまだ正式リリースがなく（Goモジュールにv4の開発ビルドがあるだけ）、v3.1.2のリリースノートは「v4で非推奨機能を削除する」と予告しました。

### 3.3 v4に備えて片付ける非推奨フラグ

v4準備イシュー `#4696` と削除PR `#4959` がまとめた一覧です。v3.xでは警告付きで動きますが、これに依存したパイプラインはv4で壊れます。

| 現在のflag | 代替 |
|---|---|
| `--new-bundle-format` | 常にバンドル。無効にしない |
| `--output-signature`・`--output`・`--output-certificate`・`--output-payload`・`--b64`・`--signature` | バンドルに含まれる。ファイルに分けるなら `--bundle` |
| `--rekor-url` | バンドル内の透明性ログ項目、署名は `--signing-config` |
| `--attachment`・`--attachment-tag-prefix`・`--replace`・`--experimental-oci11` | OCI 1.1 Referrers（常に有効） |
| `--ca-roots`・`--ca-intermediates`・`--certificate`・`--certificate-chain`・`--timestamp-certificate-chain` | `--trusted-root` |
| `--sct`・`--record-creation-timestamp`・`--rfc3161-timestamp` | バンドルに含まれる |
| `--signature-digest-algorithm`・`--sign-container-identity` | バンドル・Referrersに移行（前者はバンドルに含まれる、後者はReferrersに情報がない） |
| `--private-infrastructure` | `--insecure-ignore-tlog` |
| `--fulcio-url`・`--oidc-issuer`・`--timestamp-server-url` | `--signing-config`（TUFまたはファイル） |

実務の目標は、`cosign sign --yes <image>@<digest>` と `cosign verify <image>@<digest> --certificate-identity ... --certificate-oidc-issuer ...` の2行のほかに何も付けない状態です。

### 3.4 legacyバンドルの検証バイパス — GHSA-fx35-mq7g-6g98

2026-08-06公開のHigh（7.4、CWE-295・347）勧告です。`cosign verify-blob` または `cosign verify-blob-attestation` に **legacy JSONバンドル**（`cert` フィールドを持つ `LocalSignedPayload`）を渡すと、`cert` がX.509証明書として解析できないときCosignが黙って **生の公開鍵** としてフォールバックし `co.SigVerifier` を埋めます。`SigVerifier` が設定されると証明書チェーンの検証と `CheckCertificatePolicy` が飛ばされ、`--certificate-identity`・`--certificate-oidc-issuer` が無視され、署名が暗号学的に有効であるだけで終了コード0の `Verified OK` が返ります。`--key` で信頼鍵を渡していても、バンドル内の公開鍵がそれを上書きする問題もありました。

- **影響**：`cosign verify-blob`・`cosign verify-blob-attestation` + legacyバンドル。最大v3.1.2、v2.6.4。
- **非影響**：`cosign verify`・`cosign verify-attestation`（OCIイメージ）、新しいprotobufバンドル。
- **修正**：v3.1.3、v2.6.5。
- **確認と移行**：バンドルの `mediaType` で形式を確認し（`application/vnd.dev.sigstore.bundle+json` なら新形式）、legacyは `cosign bundle create` で新バンドルに変えます。パイプラインに「誤った身元では必ず失敗する」ネガティブテストを入れると、この種のバイパスが再発したときテストが先に赤くなります。

```bash
# リポジトリ・スクリプトでblob検証の使用箇所を探す
grep -rEn "verify-blob(-attestation)?" .github scripts Makefile 2>/dev/null

# バンドル形式の確認
jq -r '.mediaType // "no mediaType (legacy)"' artifact.bundle.json

# legacyバンドルを新バンドルへ変換（フラグは導入バージョンの --help で確認）
cosign bundle create --bundle old.bundle.json --artifact release.tar.gz --out release.sigstore.json
```

### 3.5 実際の署名・検証コマンド

```bash
# GitHub Actions内のkeyless署名（ワークフローに id-token: write、packages: write）
cosign sign --yes ghcr.io/acme/orders@sha256:1111...

# 検証 — 身元と発行者を両方固定
cosign verify ghcr.io/acme/orders@sha256:1111... \
  --certificate-identity "https://github.com/acme/orders/.github/workflows/release.yml@refs/heads/main" \
  --certificate-oidc-issuer "https://token.actions.githubusercontent.com"

# KMS鍵で署名・検証
cosign sign --key awskms:///alias/cosign-orders ghcr.io/acme/orders@sha256:1111...
cosign verify --key awskms:///alias/cosign-orders ghcr.io/acme/orders@sha256:1111...

# SBOM・provenance attestationを付けで確認
cosign attest --yes --predicate sbom.cdx.json --type cyclonedx ghcr.io/acme/orders@sha256:1111...
cosign attest --yes --predicate provenance.json --type slsaprovenance1 ghcr.io/acme/orders@sha256:1111...
cosign verify-attestation --type cyclonedx \
  --certificate-identity "https://github.com/acme/orders/.github/workflows/release.yml@refs/heads/main" \
  --certificate-oidc-issuer "https://token.actions.githubusercontent.com" \
  ghcr.io/acme/orders@sha256:1111...

# イメージに付いた署名・attestation・SBOMを一覧
cosign tree ghcr.io/acme/orders@sha256:1111...
```

GitHub Actionsの署名ステップの最小構成です。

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

`cosign-installer@v4` は2026-11末時点でcosign 3.1.5を同梱していましたがリリースごとに変わるので、ログに `cosign version` を残します。検証側は `--certificate-identity-regexp` より **正確な `--certificate-identity`** を使い、`--insecure-ignore-tlog` 系のフラグはレイテンシ対策ではなく信頼を捨てる選択だとはっきりさせます。

### 3.6 keyless署名・検証の流れ

```mermaid
sequenceDiagram
  participant CI as GitHub Actions
  participant OIDC as GitHub OIDC
  participant F as Fulcio
  participant R as Rekor
  participant REG as OCIレジストリ
  participant K as Kyverno
  CI->>OIDC: id-tokenを要求（ワークフロー身元）
  OIDC-->>CI: OIDC JWT
  CI->>F: JWTで短期証明書を発行要求
  F-->>CI: 10分間の証明書
  CI->>REG: イメージをプッシュしdigest確定
  CI->>R: 署名項目を記録
  R-->>CI: 透明性ログ項目入りバンドル
  CI->>REG: 署名バンドルをreferrerとしてアップロード
  K->>REG: referrer取得（Referrers APIまたはフォールバックタグ）
  K->>R: ログ項目と信頼ルートを確認
  K-->>K: 身元・発行者が一致すれば承認
```

証明書は10分で失効しますが、検証時に証明書が生きている必要はありません。Rekor項目（またはRFC 3161タイムスタンプ）が「署名時に証明書が有効だった」という時刻の証拠を提供するからです。だからkeylessで `--rekor-threshold=0` とログを切ると、失効した証明書を検証する根拠も一緒に消えます。`--timestamp-threshold` を有効にするなら、先にRekor v2・TSAの構成を確認します。

## 4. SLSA v1.2とGitHub Artifact Attestations

### 4.1 SLSA v1.2 — Build TrackとSource Track

SLSA v1.2は2025-11-24にApprovedとなり、v1.1と後方互換です。最大の追加は **Source Track** で、Build Environment TrackとDependency Trackはまだ開発中です。

**Build Track**（L0〜L3）：

| レベル | 要件 | 焦点 |
|---|---|---|
| L0 | なし | なし |
| L1 | ビルド方法を記したprovenanceの存在 | ミスの防止、文書化 |
| L2 | ホスト型ビルドプラットフォームがprovenanceを生成・署名 | ビルド後の改ざん防止 |
| L3 | 強化されたビルドプラットフォーム（実行間の隔離、署名材料がユーザーのビルドステップに見えない） | ビルド中の改ざん防止 |

**Source Track**（L1〜L4）：

| レベル | 要件 | 焦点 |
|---|---|---|
| L1 | バージョン管理システムを使う | 正確なソースリビジョンの消費 |
| L2 | 変更履歴の保持 + Source Provenanceの生成（連続・不変の履歴、各リビジョンのattestation） | 強制された統制と証拠による信頼できる履歴 |
| L3 | 組織の技術的統制を特定のNamed Referenceに継続的に強制 | 消費側が保証された統制を知れる |
| L4 | 保護ブランチのすべての変更に2者レビュー | 内部者脅威・単独変更への耐性 |

実務では「われわれはSLSA L2だ」と言うとき、**どのトラックの何レベルか** を付ける必要があります。GitHubのArtifact AttestationsはBuild Trackで、既定の構成がBuild L2、再利用ワークフローに移すとBuild L3を狙えます。Source Trackはリポジトリのruleset・ブランチ保護・必須レビューで別途上げます。

### 4.2 provenanceは出所の証明であり、安全の証明ではない

GitHubのドキュメントの一文をそのまま引くとこうです — 「artifact attestationは成果物が安全である保証ではありません。成果物を生んだソースコードとビルド手順に結び付けるだけです」。provenanceが確かめるのは「このdigestが指定したリポジトリ・ブランチ・ワークフロー・ランナーから出た」という事実です。依存関係の脆弱性、ビルドスクリプト内の悪意あるコード、ワークフローの過剰な権限はprovenanceでは捕まりません。だから2章のスキャンとVEX、5章の入場ポリシーが別に必要です。

### 4.3 actions/attest@v4 — 3つのモードと権限

| モード | 使用条件 | 作るもの |
|---|---|---|
| Provenance | `sbom-path`・predicate入力なし | 既定の **SLSA build provenance**（`https://slsa.dev/provenance/v1`） |
| SBOM | `sbom-path` を指定 | CycloneDX・SPDX SBOM attestation |
| Custom | `predicate-type`・`predicate`・`predicate-path` を指定 | 任意のpredicate |

必要な権限は `id-token: write`（OIDCトークン → Sigstore署名証明書）、`attestations: write`（attestation保存）、`artifact-metadata: write`（アーティファクト保存記録の作成）で、チェックアウトとパッケージプッシュのために `contents: read`・`packages: write` を加えます。公開リポジトリはSigstore公開インスタンス、非公開・内部リポジトリは **GitHubの非公開Sigstoreインスタンス** を使います。GitHubドキュメント基準で、Artifact AttestationsはFree・Pro・Teamでは公開リポジトリのみ利用可能で、非公開リポジトリにはGitHub Enterprise Cloudが必要です。

### 4.4 ビルド・SBOM・署名を1つのワークフローに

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

このワークフローは1つのjobでビルド・attest・署名を行うので **Build L2** です。`push-to-registry: true` ならattestationがOCIレジストリにも保存され、Kyvernoがレジストリから直接読めます。SBOMは `syft scan` で作ったので、スキャンも同じ生態系のGrypeにする必要があります（2.3節）。

### 4.5 Build L3 — 再利用ワークフローで署名の境界を分ける

Build L3の要件は「ビルド実行同士が影響し合わず、provenanceの署名材料がユーザーのビルドステップに露出しない」ことです。GitHubではビルド処理を **再利用ワークフロー**（`workflow_call`）に移して呼び出し元と分け、呼び出し・再利用の両方に同じ権限を与え、署名は再利用ワークフローの `attest` ステップで行います。証明書のsubjectは再利用ワークフローのパスに固定されます。

```yaml
# .github/workflows/reusable-build.yml — 組織共用ビルド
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
# 呼び出しワークフロー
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

検証は `gh attestation verify` です。`--repo` または `--owner` はattestationの取得先と署名ワークフローの所属を伝え、`--signer-workflow` は署名ワークフローのファイルを正確に固定します。

```bash
# コンテナイメージのprovenance検証
gh attestation verify "oci://ghcr.io/acme/orders@${DIGEST}" \
  --repo acme/orders \
  --signer-workflow acme/platform/.github/workflows/reusable-build.yml \
  --predicate-type https://slsa.dev/provenance/v1

# バイナリ成果物
gh attestation verify ./dist/orders.jar --owner acme \
  --signer-workflow acme/platform/.github/workflows/reusable-build.yml
```

別リポジトリの再利用ワークフローなら `--signer-repo` も付けます。証明書のsubjectは **署名ステップを実行したワークフロー** を指すので、呼び出しリポジトリ名ではなく再利用ワークフローのパスで固定します。

### 4.6 身元は1つに集める

KyvernoのSigstoreバンドル検証経路は **attestorごとに身元を1つだけ** 受け付けます（複数のidentityを入れると `unsupported: multiple identities are not supported at this time`）。だから組織全体が1つの再利用ワークフローを共用すると、全リポジトリのattestationが同じ身元になり、単一ポリシーで受けられます。ただしその身元はそのワークフローを呼べる誰もが共有するので、ポリシーは「どのワークフローが署名したか」に加えて **provenance内の呼び出しリポジトリ・オーナー・ランナー環境** まで確認する必要があります。公開リポジトリの再利用ワークフローは誰でも呼べるため、なおさらです。

## 5. Kubernetes入場検証 — Kyverno 1.20とPolicy Controller

### 5.1 Kyvernoの世代交代：1.17 → 1.20

| Kyverno | 日付 | イメージ検証での変化 |
|---|---|---|
| 1.17 | — | Cosign v3対応は `ClusterPolicy` ではなく `ImageValidatingPolicy`（CEL）で開始（`#15327`） |
| 1.18 | — | `ImageValidatingPolicy`・`NamespacedImageValidatingPolicy` が安定化 |
| 1.19 | — | `ClusterPolicy`・`Policy`・legacy `PolicyException` を非推奨化、CELポリシーが同等機能に |
| 1.20.0 | 2026-11-11 | legacyエンジン削除。`ClusterPolicy`・`verifyImages` は実行されない |
| 1.20.1-rc.2 / 1.19.3-rc.2 | 2026-12-23 | RCのみ。2026-12-26時点の安定版は1.20.0 |

1.20.0は `ImageValidatingPolicy` に多くを加えました。非公開Sigstoreデプロイ（独自のFulcio・Rekor）と **GitHub artifact attestations** の検証、Fulcio証明書の `additionalExtensions` 照合、cosign v2・v3注釈の同時処理と最新attestationの評価、未検証referrerの拒否（フェイルクローズ）、検証した内容とattestorに紐付けたキャッシュ、ネームスペースポリシーのレジストリ認証情報の隔離です。1.19から移行していない場合は、アップグレード前にCELポリシーへ移す必要があります。Helmチャートはlegacyポリシーが残っているとアップグレードを止めるゲートを既定で有効にします。

### 5.2 ImageValidatingPolicyで署名とSBOM attestationを同時に要求する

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
      message: "信頼するリリースワークフローの署名が必要です。"
    - expression: >-
        images.containers.map(image,
          verifyAttestationSignatures(image, attestations.sbom, [attestors.release])).all(e, e > 0)
      message: "CycloneDX SBOM attestationが必要です。"
  validationConfigurations:
    mutateDigest: true
    verifyDigest: true
    required: true
```

ポイントは3つです。第一に、`matchImageReferences` は自社イメージのglobだけを拾い、それ以外は通します。クラスタ全体のイメージに同じポリシーをかけるとノードやシステムPodが止まるので範囲を狭めます。第二に、`identity` は4.5節の再利用ワークフローのパスを正確に書きます。第三に、`mutateDigest: true` でタグ参照をdigestに書き換え、admissionと実行が同じdigestを見るようにします。`verifyDigest: true` はイメージ名がタグではなくdigestであることを確認し、`required: true` はレジストリ応答が不確実なときに通さず待機・失敗させます。

### 5.3 ポリシーはまずAuditで有効にする

新しいポリシーをいきなり `Deny` で有効にすると、既存Podの入れ替えや再スケジュールが止まります。`validationActions: [Audit]` で先に回し、PolicyReportでどのイメージがなぜ拒否されたかを集めてから `Deny` に上げます。`failurePolicy: Fail` はwebhookが応答しないときに通す（fail-open）のではなく止める（fail-closed）という意味なので、Kyvernoの可用性（最低3レプリカ・PDB）とwebhookタイムアウトを先に点検します。[Kubernetes Probeとリソース設計](/ja/posts/k8s-probes-and-resources-design/) のreadiness probeがここでもKyverno Podがwebhookトラフィックを受ける準備の指標になります。サービスがTLS終端点なしで直接通信するなら、[TLS 1.3・mTLSとcert-manager](/ja/posts/tls-mtls-cert-manager-production-design/) のように信頼ルートの配布も別計画になります。

### 5.4 Sigstore Policy Controller 0.15.1の静的鍵の限界

SigstoreのPolicy Controllerは0.15.0（2026-03-26）でcosign v2をv3に上げ、0.15.1が最新です。ここでよく引っかかるのがイシュー `#1958`（2026-04-02公開、2026-12-04更新時点でもopen）です。`ClusterImagePolicy` のauthorityに静的公開鍵（Vault Transit・KMS含む）やPEM鍵を使い `signatureFormat: bundle` を指定すると、Cosign v3で署名したイメージを **拒否** します。

```
creating CheckOpts: when using the new bundle format, the authority must be keyless
```

`pkg/webhook/validator.go` が「新しいバンドル形式はkeyless authorityのみ対応」と止めるためです。`signatureFormat` を空にすると既定は `legacy` で、Cosign v3既定のバンドル署名を見つけられず `no signatures found` になります。つまりPolicy Controller 0.15.1では **静的鍵authority + Cosign v3既定バンドル** の組み合わせ自体が合いません。PR `#1968` は新バンドル形式のkeylessとRFC 3161タイムスタンプauthorityを追加する作業ですが、静的鍵authorityは許しません。

| 状況 | Policy Controller 0.15.1 | Kyverno 1.20 IVPol |
|---|---|---|
| keyless（Cosign v3バンドル既定形式） | 可 | 可 |
| 静的鍵・KMS + バンドル形式 | **不可**（`must be keyless`） | 可（1.20基準） |
| 静的鍵 + legacy形式（`--new-bundle-format=false`） | 可 | 可 |
| 非公開Sigstore trusted root | 別設定 | `keyless.trustedRoot`（CEL） |

選択肢は3つです。クラスタの入場検証をKyvernoへ移す、keyless署名に切り替える、当面はlegacy形式で署名する。3つ目はv4でlegacyが消える予定なので一時措置にとどめます。

### 5.5 Referrers APIをサポートしないレジストリの罠

Cosign v3は署名をOCI 1.1 **Referrers** として保存します。レジストリが `/v2/<repo>/referrers/<digest>` を実装していれば単純ですが、していなければクライアントは **フォールバックタグ** `sha256-<digest>` にインデックスを作り、そこにreferrerを並べます。問題は、そのインデックスのメンバーdescriptorの `artifactType` が `application/vnd.oci.empty.v1+json` で空のことがある点です。本当のartifact typeは参照されるマニフェスト側にしかありません。

Kyvernoイシュー `#16664`（2026-07-19）がこの事例です。レジストリがReferrers APIに404を返すと `go-containerregistry` がフォールバックタグを読みますが、Kyverno 1.18.2の `fetchBundles` はdescriptorの `artifactType` が `application/vnd.dev.sigstore.bundle` で始まるかだけを見てフィルタし、全部捨てました。結果は `no signatures found` で、同じイメージを `cosign verify` で直接検証すると成功します。後のコメントによるとcosign v3.1.4はフォールバックインデックスの項目に `application/vnd.dev.sigstore.bundle.v0.3+json` を埋めるのでこの問題は再現せず、PR `#16754` が `oci.empty` の項目だけマニフェストをもう一度読むよう直します。ただ、Kyverno 1.19.0の `ImageValidatingPolicy` で `dhi.io`（Referrers API 404）を検証すると今も失敗するという `#17343` が残っています。

| レジストリ | Referrers API | 確認ポイント |
|---|---|---|
| ACR | 実装済み（イシュー `#17363` 本文） | 追加対応なし |
| GHCR | `#16664` 時点は404 | フォールバックタグとKyvernoバージョンを確認 |
| `dhi.io` | `#17343` 基準で404 | Kyverno IVPolの失敗報告あり |
| 一般的な `registry:2` | なし（フォールバックタグ） | cosign 3.1.4+・Kyverno 1.19.2で通過報告 |

デプロイ前に自分で確認するのが早いです。

```bash
curl -sI -H "Accept: application/vnd.oci.image.index.v1+json" \
  "https://ghcr.io/v2/acme/orders/referrers/sha256:1111..."
# 200 → Referrers APIあり
# 404 → フォールバックタグを確認
curl -s -H "Accept: application/vnd.oci.image.index.v1+json" \
  "https://ghcr.io/v2/acme/orders/manifests/sha256-1111..." | jq '.manifests[].artifactType'
```

`artifactType` が `application/vnd.oci.empty.v1+json` ならKyvernoポリシーが署名を見つけられない可能性があります。レジストリの更新、cosign 3.1.4以上の再署名、Kyvernoパッチ版の適用のどれかで解消します。

### 5.6 admission判定の流れ

```mermaid
flowchart TB
  P["Pod作成リクエスト"] --> M{"matchImageReferencesに一致"}
  M -->|"いいえ"| A["ポリシー通過"]
  M -->|"はい"| R["レジストリから署名バンドル取得"]
  R --> F{"Referrers APIの応答"}
  F -->|"404"| T["フォールバックタグ sha256-digest を参照"]
  F -->|"200"| V["バンドル解析・署名検証"]
  T --> V
  V --> S{"身元・発行者が一致"}
  S -->|"いいえ"| D["拒否（Deny）"]
  S -->|"はい"| AT{"attestation条件を通過"}
  AT -->|"いいえ"| D
  AT -->|"はい"| OK["承認・digest固定"]
```

この流れで失敗はおおむね3箇所に集まります — レジストリでバンドルが見つからない（5.5節）、バンドルはあるが身元がずれる（4.6節）、attestationのpredicate typeが違う。拒否メッセージをこの3系統に分けておくと、運用中の原因究明が速くなります。

## 6. エンドツーエンドのパイプラインと運用

### 6.1 リポジトリ構成

```text
.github/workflows/
  release.yml          # タグプッシュ時に呼び出し
  reusable-build.yml   # ビルド・スキャン・attest・署名（Build L3境界）
deploy/
  kyverno/
    verify-orders.yaml # ImageValidatingPolicy（Audit → Deny）
policy/
  vex/
    orders.openvex.json
```

ビルド処理は再利用ワークフロー1つに集め、各リポジトリのワークフローは呼び出すだけにします。ポリシーとVEXはアプリのリポジトリではなくプラットフォームのリポジトリで管理し、新サービス追加時の作業をglobを広げるだけにします。

### 6.2 導入は4段階に分ける

1. **観測**：SBOM生成（SyftまたはTrivy）と同じ生態系のスキャンをCIに入れ、結果を保存します。まだゲートは掛けないか `HIGH` 以上だけ警告にします。この段階で「ツールを替えたらCVEが75%減った」という錯覚がないか、直接スキャンと突き合わせます。
2. **出所と署名**：`actions/attest@v4`（provenance・SBOM）と `cosign sign` を有効にします。再利用ワークフローへ移してBuild L3を作り、`gh attestation verify`・`cosign verify` をCIとリリースチェックリストに入れます。`cosign verify-blob` を使うスクリプトがあれば、先にバンドル形式と3.1.7以上を点検します（3.4節）。
3. **監査モードの入場ポリシー**：Kyverno 1.20 `ImageValidatingPolicy` を `Audit` で有効にし、PolicyReportで拒否理由を分類します。Referrers APIの有無、身元文字列、predicate typeをこの段階で整理します。Policy Controllerを使っているなら、静的鍵 + バンドルが拒否されないか（5.4節）確認します。
4. **遮断と回帰防止**：`Deny` + `failurePolicy: Fail` に上げ、ポリシー・ワークフロー・スキャナのバージョンをテストで固定します（誤った身元は必ず失敗、古いdigestは拒否、VEXのないCVEは遮断）。スキャナ・cosign・Kyvernoのアップグレードはこのテストが通ったときだけマージします。

### 6.3 症状別の対応

| 症状 | 原因 | 対応 |
|---|---|---|
| Kyverno `no signatures found` | Referrers APIなし + フォールバックタグdescriptorが `oci.empty` | cosign 3.1.4+で再署名、Kyvernoパッチ（1.20で反映確認）、レジストリ更新 |
| Policy Controller `authority must be keyless` | 静的鍵・KMS authority + `signatureFormat: bundle` | Kyverno IVPolへ移行、keylessへ切り替え、またはlegacy形式で署名 |
| SBOMスキャンが直接スキャンよりはるかに少ない | 生成器とスキャナの生態系混在（Trivy↔Syft） | Syft↔Grype、またはTrivy↔`trivy sbom` |
| `trivy sbom` がSPDXで0件 | Syft SPDXにOS項目がない | CycloneDXで出力、または `--distro` を手動指定 |
| `--timestamp-threshold=1` 後に非バンドル署名が失敗 | フラグの意味が「あれば検証」から「必須」へ厳格化 | バンドル形式へ移行、または `--use-signed-timestamps` を維持 |
| `cosign verify-blob` が誤った身元でも通る | 3.1.2以下のlegacyバンドルバイパス（GHSA-fx35-mq7g-6g98） | 3.1.7以上、新バンドルへ移行、ネガティブテスト追加 |
| attestation検証がいつも空 | predicate typeの不一致（SBOM `https://cyclonedx.org/bom` とGitHub attest既定のprovenance） | `cosign tree`・`gh attestation verify --predicate-type` で実際の型を確認 |
| `failurePolicy: Fail` でPodが待機 | Kyverno webhookのタイムアウト・可用性 | Kyvernoレプリカ・PDB・タイムアウトを点検、ポリシー範囲を縮小 |

### 6.4 チェックリスト12項目

1. SBOM生成器と脆弱性スキャナを **同じ生態系** で組にし（Trivyなら `trivy sbom`、SyftならGrype）、直接スキャンと突き合わせた。
2. Trivyを使うならCycloneDX 1.7出力と `Digests` フィールド（旧 `Digest` は削除予定）に対応した。
3. VEXで誤検知を切り分け、`not_affected` にjustificationかimpact statementを残した。`--vex oci` は信頼するレジストリでのみ使う。
4. Cosignは **3.1.7以上** で、CIログに実際のバージョンを残す。`verify-blob` にlegacyバンドルが残っていないか確認した。
5. 署名・検証ともdigestを対象にし、`--certificate-identity` と `--certificate-oidc-issuer` を正確に固定した。
6. バンドル形式の既定値と非推奨フラグ（`--output-signature`・`--rekor-url`・`--attachment` など）の削除計画を立てた。
7. しきい値フラグ（`--rekor-threshold`・`--timestamp-threshold`）を変えるとき、非バンドル署名が壊れないかテストした。
8. `actions/attest@v4` に必要な権限（`id-token`・`attestations`・`artifact-metadata`）だけを与え、非公開リポジトリならEnterprise Cloudの料金プランを確認した。
9. ビルドを再利用ワークフローへ移してBuild L3を作り、`gh attestation verify --signer-workflow` で検証した。Source Trackはブランチ保護・必須レビューで別途上げる。
10. provenanceを「出所の証明」としてのみ解釈し、脆弱性スキャン・VEX・サービス隔離を別に維持する。
11. Kyvernoは1.20 `ImageValidatingPolicy` へ移行し（legacy `ClusterPolicy` は1.20で実行されない）、`Audit` → `Deny` の順で有効にした。
12. 対象レジストリのReferrers API応答を確認し、フォールバックタグdescriptor・静的鍵authority・身元不一致を症状別に分類する拒否メッセージを用意した。

### 6.5 まとめ

サプライチェーンセキュリティは5つの部品を **同じdigest** でつなぐ作業です。SBOMは何が入っているか、VEXはそのうち何が本当に問題か、provenanceはどこで作られたか、署名は誰が承認したかを語り、admissionポリシーが約束を破るイメージを止めます。各部品はここ1年で既定の形式と既定値が変わり — protobufバンドル、SPDX 3.0、SLSA Source Track、Kyverno CEL — 古い例をそのまま使うと静かに弱くなります。だから順序はいつも同じです — **生態系をそろえる → digest固定 → 出所・署名 → 監査モード → 遮断 → 回帰テスト**。[GitHub Actions CI/CDセキュリティ最適化](/ja/posts/github-actions-cicd-security-optimization/) のトークン権限・pwn request防御、[GitOpsとArgo CD](/ja/posts/gitops-argocd-production-design/) のデプロイ同期、[Ciliumネットワークポリシー](/ja/posts/kubernetes-networkpolicy-cilium-ebpf-design/) の実行時隔離、[Kubernetes Gateway API](/ja/posts/kubernetes-gateway-api-design/) の外部入口統制と並べれば、ビルドから実行までが一本につながります。
