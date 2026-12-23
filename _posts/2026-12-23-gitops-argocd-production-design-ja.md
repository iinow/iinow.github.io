---
layout: post
title: "GitOps・Argo CD 実践設計 — ApplicationSet、Sync Wave、シークレット管理とセキュリティ"
summary: "Argo CD 3.6.7 を基準に、リポジトリ分離、ApplicationSet、Sync Wave とフック、Server-Side Apply、シークレット管理、2026 年 12 月の CVSS 9.9 修正まで整理します。"
image: /img/og/gitops-argocd-production-design-ja.png
image_alt: "GitOps・Argo CD 実践設計 — ApplicationSet、Sync Wave、シークレット管理とセキュリティ"
category: 開発
lang: ja
ref: gitops-argocd-production-design
permalink: /ja/posts/gitops-argocd-production-design/
---

<dl class="facts">
  <div><dt>最新安定版</dt><dd class="long">3.6.7</dd></div>
  <div><dt>緊急修正</dt><dd class="long">CVSS 9.9</dd></div>
  <div><dt>同梱 Helm</dt><dd class="long">4.3.3</dd></div>
  <div><dt>シークレット</dt><dd class="long">ESO v1</dd></div>
</dl>

GitOps は、クラスターのあるべき状態を Git に置き、その状態と実際のクラスターを継続的に照合して合わせていく運用の形です。Argo CD はその照合ループを Kubernetes のコントローラーとして実装したツールで、Application というカスタムリソースにデプロイ対象を定義すると、`argocd-application-controller` が Git からレンダリングしたマニフェストとライブの状態を比較して同期します。クラスター内のコントローラーがリポジトリを取得しにいく pull モデルなので、CI パイプラインはクラスターの認証情報を持たず、イメージのビルドとマニフェストのコミットだけを担当します。

2026 年 12 月 15 日、Argo CD は `3.6.7`・`3.5.13`・`3.4.19` を公開し、repo-server での任意コード実行につながる 2 件（`GHSA-43vj-mr2c-f2gw`、`GHSA-32j2-vqvw-hj3m`、いずれも CVSS 9.9）を修正しました。どちらも、1 つの Application に対する `applications,get` 権限、または追跡リポジトリへのプッシュさえできれば成立する低い条件で、修正はこの 3 リリースにのみ入りました。その前の 12 月 10 日には `3.6.6` が同梱 Helm を 4.3.3 に上げ、`values.schema.json` の外部 `$ref` 問題（`GHSA-93vf-7wpc-3qjq`）を塞ぎ、12 月 16 日には `3.7.0-rc1` が公開されました。サポート方針では直近 3 つのマイナー（3.4・3.5・3.6）だけがパッチを受け取るため、3.3 は 3.6 の GA（2026 年 11 月 3 日）とともにサポート窓の外に出ており、2.x にパッチはありません。

この記事は **Argo CD 3.4.19 / 3.5.13 / 3.6.7 を基準**に、本番へ載せる前に決めておくべき設計を 6 つの切り口で整理します。

1. GitOps と Argo CD 3.x のアーキテクチャ — pull の照合ループ、3.x での既定値の変化、リポジトリの分離
2. App-of-Apps と ApplicationSet — ジェネレーター、実践的なフォルダー構成、テンプレート変更の注意
3. Sync Policy・Phase・Hook・Wave — 実行順序、プルーンの逆順、マイグレーション Job とスモークテスト
4. Diffing・ドリフト・Server-Side Apply — `ignoreDifferences` と `RespectIgnoreDifferences`、HPA との衝突
5. シークレット管理の戦略 — ESO `external-secrets.io/v1`、Sealed Secrets、CSI、レンダリング時注入の危険
6. RBAC・AppProject・2026 年 12 月のセキュリティ修正 — 2 件の CVSS 9.9、Helm の `$ref`、アップグレードチェックリスト

## 1. GitOps と Argo CD 3.x のアーキテクチャ

### 1.1 pull ベースの照合ループ

Argo CD の構成要素は役割がはっきりしています。`argocd-repo-server` は Application が指す Git リポジトリを取得し、Kustomize・Helm・構成管理プラグインでマニフェストをレンダリングして、その結果を Redis キャッシュに置きます。`argocd-application-controller` はレンダリング結果とクラスターのライブ状態を比較して `Synced`/`OutOfSync` を判定し、同期が必要なら Sync 操作（フェーズ・ウェーブ・フック）を実行します。`argocd-server` は UI・CLI・gRPC/REST API を提供し、SSO は Dex か OIDC プロバイダーに接続します。デプロイの権限が CI ではなくクラスター内のコントローラーにあるので、CI はレジストリへのプッシュとマニフェストのコミットまでで済みます。

照合のタイムアウトは既定で 120 秒に最大 60 秒のジッターを足した値（`timeout.reconciliation: 120s`、`timeout.reconciliation.jitter: 60s`）です。リポジトリへのプッシュ Webhook を受けると照合をすぐ起こせ、3.6 は Bitbucket Server・Harbor・DockerHub の Webhook にも対応しました。リポジトリが大きい場合は、`argocd.argoproj.io/manifest-generate-paths` アノテーションで該当パスを触ったコミットだけを照合の対象にします。

```mermaid
flowchart TD
  A["開発者 · CI<br/>イメージをビルドし<br/>マニフェストをコミット"] --> B["デプロイ用マニフェストの<br/>Git リポジトリ<br/>あるべき状態"]
  B --> C["argocd-repo-server<br/>Kustomize · Helm<br/>プラグインでレンダリング"]
  C --> D["argocd-application-controller<br/>ライブ状態と比較<br/>OutOfSync 判定"]
  E["対象クラスターの<br/>API サーバー<br/>ライブ状態"] --> D
  D -->|"同期が必要"| F["Sync 実行<br/>Phase → Wave<br/>Kind → Name の順"]
  F --> E
  C --> G["Redis キャッシュ<br/>レンダリング済みマニフェスト"]
  H["argocd-server<br/>UI · CLI · API"] --> D
```

### 1.2 3.x で変わったこと

3.0 は「リスクの低いアップグレード」を掲げていましたが、運用者が日々感じる既定値はいくつか変わりました。3.5 の Helm 4 への移行と、3.6 で入った RBAC・アノテーション・テンプレート機能を合わせると次のとおりです。

| 変更 | バージョン | 運用への影響 |
|---|---|---|
| ログの RBAC が既定で強制 | 3.0 | `logs, get` 権限がないと Pod のログタブが表示されません。`server.rbac.log.enforce.enable` フラグは削除され、`policy.default: role:readonly`・`role:admin` の利用者は影響を受けません |
| Application の `update`/`delete` の細分化 | 3.0 | `update`・`delete` は Application 自身だけに適用され、配下のリソースへは波及しません。配下には `update/*`・`delete/*` パターンを別に付与する必要があり、`server.rbac.disableApplicationFineGrainedRBACInheritance: "false"` で 2.x の挙動に戻せます |
| 同梱 Helm 4 | 3.5（Helm 4.2.0） | 3.4 の Helm 3.19.4 とレンダリング結果が変わることがあります。とくにチャート既定値が `null` のキーの結合規則が変わり、一部のチャートはアップグレード直後に `OutOfSync` になります |
| リソース単位の `argocd.argoproj.io/ignore-differences` アノテーション | 3.6（#29616） | Application の `spec.ignoreDifferences` を触らずに、リソースのマニフェストへ JSON Pointer の無視ルールを宣言できます |
| ApplicationSet の `tpl` 関数 | 3.6（#16302） | ジェネレーターのパラメーター値を文字列の中で Go テンプレートとしてもう一度レンダリングします |
| `rollback` 権限の分離 | 3.6（#28924） | Application のロールバックを別の RBAC 権限として扱います |
| OCI ジェネレーター | 3.6（#26121） | OCI アーティファクトのディレクトリ・ファイル構成から Application を生成します |
| `SkipHealthCheck=true` 同期オプション | 3.7.0-rc1（#29623） | ウェーブがリソースの `Healthy` を待たずに次のウェーブへ進みます。3.6 ブランチが切られた後にマージされたため、3.6.7 にはありません |

サポートラインは次のとおりです。

| ライン | 最新パッチ | 基準 |
|---|---|---|
| 3.6 | `3.6.7`（2026-12-15） | 同梱 Helm 4.3.3、12 月のセキュリティ修正を含む |
| 3.5 | `3.5.13`（2026-12-15） | Helm 4.2 系、12 月のセキュリティ修正を含む |
| 3.4 | `3.4.19`（2026-12-15） | Helm 3.19.4、12 月のセキュリティ修正を含む |
| 3.3 | `3.3.19`（2026-11-02） | 3.6 の GA（2026-11-03）でサポート窓の外へ |
| 3.7 | `3.7.0-rc1`（2026-12-16） | プレリリース、GA 予定は 2027-02-02 |

Argo CD のセキュリティ方針は「直近 3 つのマイナーだけがセキュリティ・バグ修正を受け取る」と明記しています。3.6 が GA になった時点で 3.3 はパッチ対象から外れ、2.x に受けられるパッチはありません。12 月 15 日の修正も `3.4.19`・`3.5.13`・`3.6.7` の 3 リリースにしか入っていません。

### 1.3 アプリケーションリポジトリとデプロイ用マニフェストリポジトリ

本番で最初に決めるのはリポジトリの境界です。アプリケーションのコードがあるリポジトリと、クラスターへ適用するマニフェストのリポジトリを分け、Argo CD が見るのは後者だけにします。

| リポジトリ | 入れるもの | 書く主体 | Argo CD のアクセス |
|---|---|---|---|
| アプリのソース | アプリケーションコード、Dockerfile、単体テスト | 開発者とアプリ CI | 読まない |
| イメージレジストリ | ビルド済みイメージのタグ | アプリ CI | レンダリング対象ではない |
| デプロイ用マニフェスト | Kustomize・Helm の値、Application・ApplicationSet・AppProject | CI ボットとプラットフォームチーム | `sourceRepos` で許可したものだけ読む |
| シークレット | ExternalSecret・SealedSecret などの参照マニフェスト | プラットフォームチーム | 参照だけ読み、秘密の値は読まない |

理由は 5 つあります。

- **CI の無限ループ防止**: アプリのリポジトリの CI がマニフェストをコミットし、そのコミットがまた CI を起こすとループになります。デプロイ用リポジトリを分ければ、見るのは Argo CD だけで、CI は一方向に書くだけです。
- **権限の最小化**: アプリ CI にはレジストリへのプッシュとデプロイ用リポジトリへの書き込みだけを与え、Argo CD にはデプロイ用リポジトリの読み取りだけを与えます。開発者はクラスターの認証情報を持ちません。
- **監査とロールバック**: デプロイはデプロイ用リポジトリの 1 コミットであり、巻き戻しはコミットの revert です。誰が何をいつ変えたかが Git の履歴に残ります。
- **repo-server の影響範囲を狭める**: repo-server は追跡するすべてのリポジトリを同じユーザー権限で複製し、環境にはリポジトリの認証情報や Redis のパスワードが含まれます。12 月の脆弱性 2 件がどちらも「repo-server での任意コマンド実行」だったのもそのためです。Argo CD が届くリポジトリをデプロイ用に絞れば、事故のときに読まれる範囲も減ります。
- **repo-server の負荷**: レンダリングするマニフェストだけを受け取ればクローンが小さく、レンダリングも速くなります。大きなモノレポを使うなら、ApplicationSet の Git ディレクトリジェネレーターとパス単位の Webhook で範囲を分けるか、CI が最終マニフェストをレンダリングしてデプロイ用リポジトリへコミットする「Rendered Manifests」パターンも選択肢です。

CI とリポジトリ権限の分け方は [GitHub Actions CI/CD のセキュリティと最適化](/ja/posts/github-actions-cicd-security-optimization/)、デプロイ用リポジトリを Terraform・OpenTofu などの IaC と一緒に管理する方法は [Terraform・OpenTofu の IaC 実践設計](/ja/posts/terraform-opentofu-iac-production-design/) で続けて読めます。

## 2. App-of-Apps と ApplicationSet

### 2.1 App-of-Apps の限界と使いどころ

App-of-Apps は、Application を定義したマニフェストのディレクトリを、もう 1 つの Application が指すパターンです。ルート Application がディレクトリ内の Application リソースを同期すると、子の Application がそれぞれの Git パスを同期します。ブートストラップには今でも有効です。AppProject と ApplicationSet コントローラーの設定を先にウェーブ 0 に置き、サービスの Application を後のウェーブに置くように依存順序を作れます。

ただし Application ごとに YAML が 1 枚必要で、クラスターや環境ごとに名前だけ違うマニフェストが複製されます。クラスターが 10 個を超えると、パラメーターを人が合わせて入れているうちに間違いが生まれ、新しいクラスターを足すたびに YAML を何枚も手で直すことになります。

### 2.2 ApplicationSet — ジェネレーターと Go テンプレート

ApplicationSet コントローラーは Argo CD 2.3 から同梱されています。ジェネレーターがパラメーターを作り、`template` がパラメーターを受け取って Application リソースをレンダリングし、コントローラーがその Application を作成・更新し、不要になったものを削除します。ジェネレーターは 10 種類ほどあります。

| ジェネレーター | パラメーターの出どころ | 典型的な用途 |
|---|---|---|
| List | リテラルの一覧 | 少数の固定ターゲット |
| Cluster | Argo CD に登録されたクラスター | ラベルで選んだ全クラスターへ同じアドオンを配る |
| Git（ディレクトリ・ファイル） | リポジトリのディレクトリ構成、または JSON/YAML の値 | モノレポのサービスごとの Application |
| Matrix | 2 つのジェネレーターのすべての組み合わせ | サービス × クラスター |
| Merge | 2 つのジェネレーターの値を結合 | 既定値に環境ごとの値を上書き |
| SCM Provider・Pull Request | GitHub・GitLab の API | 組織のリポジトリ全体、PR プレビュー環境 |
| Cluster Decision Resource | 外部のカスタムリソース | Open Cluster Management のような外部スケジューラーとの連携 |
| Plugin・OCI | HTTP RPC、OCI アーティファクト | 社内カタログ、バージョン固定のアーティファクト |

本番で最も使う組み合わせは、Git ディレクトリジェネレーターと Cluster ジェネレーターの Matrix です。`goTemplate: true` と `goTemplateOptions: ["missingkey=error"]` を併せて使うと、パラメーター名を打ち間違えたときに空文字ではなくエラーとして現れます。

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

`{% raw %}{{.path.basename}}{% endraw %}` はサービス名、`{% raw %}{{.name}}{% endraw %}` はクラスター名です。3.6 で追加された `tpl` 関数を使うとジェネレーターの値の中にあるテンプレートをレンダリングできますが、値がデータなのかテンプレートなのか混ざるので、本当に必要なときだけ使います。

```mermaid
flowchart TD
  A["Git ディレクトリ<br/>ジェネレーター<br/>workloads/*"] --> C["Matrix ジェネレーター<br/>すべての組み合わせを計算"]
  B["Cluster ジェネレーター<br/>environment ラベル"] --> C
  C --> D["パラメーターの組<br/>サービス × クラスター"]
  D --> E["テンプレートのレンダリング<br/>Application CR を作成 · 更新"]
  E --> F["staging の Application"]
  E --> G["production の Application"]
  F --> H["Application コントローラー<br/>Sync · Wave · Hook"]
  G --> H
```

### 2.3 実践的なフォルダー構成

デプロイ用リポジトリは次のように分けると、App-of-Apps と ApplicationSet を同じ原則の上に載せられます。

```text
deploy-config/
  apps/
    root.yaml                # App-of-Apps のルート Application（projects → applicationsets の順）
  projects/
    platform.yaml            # AppProject
  applicationsets/
    services.yaml            # Git Directory × Cluster の Matrix
    addons.yaml              # Cluster ジェネレーター専用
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

ルート Application は `projects/` と `applicationsets/` を先に同期し、ApplicationSet が作った子の Application がそれぞれ `workloads/` の下のパスを同期します。規模が小さければ App-of-Apps 1 つで足り、クラスターやサービスが増えてきたら、ルートの App-of-Apps が ApplicationSet をインストールする混成型が安定します。

### 2.4 テンプレート変更と削除の扱い

ApplicationSet の `template` を変えると、その変更は生成済みのすべての Application へ伝わります。`automated` が有効なら全サービスがいっせいに同期されます。ここで使える安全装置は 3 つあります。

- **`spec.syncPolicy.applicationsSync`**: `sync`（既定）は作成・更新・削除をすべて許可します。`create-only` は作成だけ、`create-update` は更新まで、`create-delete` は削除まで許可します。テンプレートを試すときは `create-only` や `create-update` が役立ちます。
- **`preserveResourcesOnDeletion: true`**: ApplicationSet を消しても、Application が配備したクラスターのリソースは残します。既定は `false` なので、ApplicationSet を消すと Application に付いた `resources-finalizer.argocd.argoproj.io` も働き、配備済みのリソースまで消えます。`kubectl delete --cascade=orphan` で ApplicationSet だけを消しても Application の finalizer は残るため、リソースは結局消えます。
- **段階的な同期**: `strategy.type: RollingSync` と `matchExpressions` で、ラベルの付いた Application をまとめ、グループごとに `maxUpdate` だけ更新します。カナリアやブルー/グリーン、フラグによる配信と組み合わせるパターンは [Feature Flag と段階的デリバリーの実践設計](/ja/posts/feature-flags-progressive-delivery-design/) で続けて読めます。

## 3. Sync Policy・Phase・Hook・Wave

### 3.1 自動同期ポリシー

`spec.syncPolicy.automated` は 3 つのフィールドを取ります。`prune` は Git から消えたリソースを自動で削除し、`selfHeal` はクラスター上で誰かが変えたリソースを Git の状態へ戻し、`allowEmpty` はレンダリング結果が空のときにもプルーンを許します。いずれも既定値は `false` です。`automated.enabled` を明示して切り替えることもでき、`enabled` が `null` なら `automated: {}` と同じ意味です。

| フィールド | 既定値 | 有効にしたときの動作 | 運用メモ |
|---|---|---|---|
| `prune` | `false` | Git から消えたリソースを削除する | 本番では `Prune=confirm`・`PruneLast=true` と併用する |
| `selfHeal` | `false` | ライブのドリフトを戻す | HPA やオペレーターが書くフィールドは先に `ignoreDifferences` で整理する |
| `allowEmpty` | `false` | レンダリング結果が空でもプルーンする | パスの打ち間違い 1 回で全体が消えないよう慎重に有効にする |
| `retry.limit`・`backoff` | なし | 失敗した Sync を指数バックオフで再試行する | `limit: -1` は無限再試行なので本番では危険 |

自動プルーンを有効にしたシステムでは、Namespace のような重要なリソースに `argocd.argoproj.io/sync-options: Prune=confirm` を付けておくとよいです。削除の前に UI・CLI、または `argocd.argoproj.io/deletion-approved` アノテーションで確認を求めます。`PruneLast=true` はプルーンを最後の暗黙のウェーブへ先送りし、`PrunePropagationPolicy` は `foreground`（既定）・`background`・`orphan` から伝播ポリシーを選びます。

### 3.2 フェーズ、フック、ウェーブ

Sync は粗い順序を **フェーズ（phase）** で、同じフェーズ内の細かい順序を **ウェーブ（wave）** で決めます。フックは `argocd.argoproj.io/hook` アノテーションで指定します。

| フック | 実行タイミング | 用途 |
|---|---|---|
| `PreSync` | マニフェスト適用の前 | DB マイグレーション、事前チェック |
| `Sync` | すべての `PreSync` 成功後、マニフェストと同時 | 初期化処理 |
| `PostSync` | すべての `Sync` が成功し、リソースが `Healthy` になった後 | スモークテスト、通知 |
| `SyncFail` | Sync 失敗時 | 後片付け、失敗通知 |
| `PreDelete` | Application が削除される前 | バックアップ、外部リソースの整理（通常の Sync・プルーンでは実行されない） |
| `PostDelete` | Application のリソースがすべて削除された後 | 残ったリソースの整理（v2.10+） |
| `Skip` | 適用しない | 条件付きで外したいマニフェスト |

フックは選択的同期（selective sync）では実行されません。フックの後片付けは `argocd.argoproj.io/hook-delete-policy` で決め、`HookSucceeded`、`HookFailed`、`BeforeHookCreation`（未指定なら既定）があります。フック Job に `ttlSecondsAfterFinished` は使わないほうが安全です。Argo CD は Job を読んで成否を判断するので、Kubernetes が先に消してしまうと、存在しないフックを待って Sync が止まることがあります。

ウェーブは `argocd.argoproj.io/sync-wave` アノテーションに整数を書きます。既定は 0 で、負の数も使えます。Argo CD は **フェーズ → ウェーブ → 種類（Kind）→ 名前** の順で並べます。ウェーブの間には既定で 2 秒の遅延があり、`ARGOCD_SYNC_WAVE_DELAY` 環境変数で変えられます。各ウェーブはリソースが `Healthy` にならないと次へ進まず、永遠に健全にならないリソースがあると後ろのウェーブがすべて止まります。3.7.0-rc1 の `SkipHealthCheck=true` はこの待機を飛ばすオプションで、3.6.7 にはありません。`argocd.argoproj.io/ignore-healthcheck` は Application の健康状態の集計から外れるだけで、ウェーブの待機には影響しません。

プルーンは作成順の逆順です。高いウェーブのリソースから消し、あるウェーブで失敗するとそれより低いウェーブは処理しません。

### 3.3 DB マイグレーション Job とスモークテスト

最もよくある組み合わせは、`PreSync` ウェーブ -1 のマイグレーション Job と `PostSync` のスモークテスト Job です。マイグレーションはアプリが新しいスキーマを期待する前に終わっている必要があり、スモークテストはすべてのウェーブが健全になった後に実行する必要があります。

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

ここで押さえておきたい点があります。Argo CD はフック Job が **0 で終わったか** だけを見ます。マイグレーションが 0 で終わったのに DB の状態がアプリの期待と違えば、Argo CD はそのまま次のウェーブへ進みます。マイグレーション自体の冪等性や事前チェック、ロールバックの可能性はツール（Flyway・Liquibase・goose など）に任せ、スキーマ変更は拡張と縮小（expand-contract）の順に分けます。ヘルスチェックの種類とリソース要求・上限は [Kubernetes の Probe とリソース設計](/ja/posts/k8s-probes-and-resources-design/)、Pod 終了中に接続を整理する順序は [Graceful Shutdown の実践設計](/ja/posts/graceful-shutdown-design/) でまとめました。

```mermaid
sequenceDiagram
  participant C as Argo CD コントローラー
  participant K as 対象クラスター
  participant J as PreSync マイグレーション Job
  participant S as PostSync スモークテスト Job
  C->>J: PreSync · ウェーブ -1 を適用
  J-->>C: Job 完了 exit 0
  C->>K: Sync ウェーブ 0 Namespace · ConfigMap
  K-->>C: Healthy を確認し次のウェーブへ
  C->>K: Sync ウェーブ 1 Deployment · Service
  K-->>C: Healthy を確認
  C->>S: PostSync スモークテストを適用
  S-->>C: Job 完了 exit 0
  Note over C: 失敗時は SyncFail フック · プルーンはウェーブの逆順
```

## 4. Diffing・ドリフト・Server-Side Apply

### 4.1 同期直後にまた `OutOfSync` になる理由

Sync したばかりなのに `OutOfSync` と出るのは、たいていバグではなく、Argo CD が知らない意図した動作です。マニフェストに仕様にないフィールドがあって Kubernetes が捨てる場合、Mutating Webhook やコントローラーがフィールドを変える場合、Helm の `randAlphaNum` のようにレンダリングごとに値が変わる場合、HPA が `spec.metrics` の順序を並べ替える場合（kubernetes#74099）などです。こうしたフィールドは `ignoreDifferences` で比較から外すか、HPA のように持ち主がはっきりしているフィールドはマネージャー単位で無視します。

### 4.2 `ignoreDifferences` と `RespectIgnoreDifferences`

`spec.ignoreDifferences` は `jsonPointers`（RFC 6902 JSON Pointer）、`jqPathExpressions`（JQ）、`managedFieldsManagers` を受け取ります。パスに `/` がある場合は `~1` に置き換えます。たとえば `node-role.kubernetes.io/worker` ラベルは `/metadata/labels/node-role.kubernetes.io~1worker` です。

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

既定では `ignoreDifferences` は **Diff の計算にだけ** 使われます。Sync の段階で Argo CD はあるべき状態をそのまま適用し、パッチはライブ状態・あるべき状態・`last-applied-configuration` の 3 方向マージで計算されます。そのため、Git に書いた `spec.replicas: 3` が、HPA が 5 に増やした値を再び 3 に上書きすることがあります。`RespectIgnoreDifferences=true` を有効にすると、無視するフィールドを適用前に取り除いてから当てます。ただし、このオプションはリソースがすでにクラスターにあるときだけ効きます。新しく作るリソースはあるべき状態のまま適用されます。

3.6 では、リソースのマニフェストに直接 `argocd.argoproj.io/ignore-differences` アノテーションを付けられるようになりました。このアノテーションは `jsonPointers` だけに対応し、同じリソース・種類に掛かった `spec.ignoreDifferences` の項目とマージされ、重なった場合はより広いルールが勝ちます。ApplicationSet が作った Application の一部にだけルールを掛けたいときに便利です。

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

### 4.3 HPA との衝突を避ける

HPA は `Deployment`・`StatefulSet` の `spec.replicas` を直接書きます。Argo CD がこのフィールドを Git の値と比べ続けると、アプリは永遠に `OutOfSync` に見え、`selfHeal` が有効なら HPA が増やしたレプリカを Git の値へ戻して両者が戦います。定番の対策は 2 つを併せることです。

- `ignoreDifferences` に `Deployment` と `StatefulSet` の `/spec.replicas` を入れる。
- `RespectIgnoreDifferences=true` で Sync のときもそのフィールドを上書きしないようにする。

`managedFieldsManagers: [kube-controller-manager]` で HPA が持つフィールドをまとめて無視する方法もありますが、同じマネージャーが書くほかのフィールドまで外れるので範囲が広くなります。`spec.replicas` を明示するほうが読みやすいです。HPA・KEDA・Karpenter の動きと `spec.metrics` の並び問題は [Kubernetes オートスケーリングの実践設計](/ja/posts/k8s-autoscaling-hpa-keda-karpenter-design/) で扱いました。

### 4.4 Server-Side Apply、Replace、Force

適用の仕方も本番でよくぶつかる選択です。

| オプション | 実行されるコマンド | 使う場面 | 注意 |
|---|---|---|---|
| 既定 | `kubectl apply`（クライアントサイド） | 一般的なリソース | `last-applied-configuration` アノテーションが 262144 バイトを超えると失敗する |
| `ServerSideApply=true` | `kubectl apply --server-side --force-conflicts` | 大きな CRD・CR、ほかのツールとフィールドの所有権を分けて管理するとき | フィールドの持ち主は `argocd-controller` になる。部分的なマニフェストには `Validate=false` が必要 |
| `Replace=true` | `kubectl replace` または `kubectl create` | アノテーションの上限を超える大きなリソースの代替 | リソースが再作成されて障害になりうる。**`ServerSideApply=true` より優先される** |
| `Force=true` | `kubectl delete` の後 `create` | Job のように毎回作り直したいとき | `Replace=true` との併用かクライアントサイド適用でのみ有効。`ServerSideApply` では無視され `--force-conflicts` だけが効く |

Server-Side Apply は `kubectl.kubernetes.io/last-applied-configuration` アノテーションを使わないので、262144 バイトの上限が消えます。Gateway API のような大きな CRD や大きな CR を扱うときは事実上必須で、クライアントサイド適用から移るときは `ClientSideApplyMigration`（既定で有効）が既存マネージャーのフィールド所有権を `argocd-controller` へ移します。ただし `ServerSideApply` は `--force-conflicts` で適用するため、ほかのコントローラーと同じフィールドを取り合うと黙って奪うことがあります。HPA の `spec.replicas` のように持ち主が違うフィールドは、4.3 節のように先に `ignoreDifferences` で整理しなければなりません。大きな CRD を扱う例は [Kubernetes Gateway API の実践設計](/ja/posts/kubernetes-gateway-api-design/) で確認できます。

```yaml
spec:
  syncPolicy:
    syncOptions:
      - ServerSideApply=true
      - RespectIgnoreDifferences=true
      - PruneLast=true
```

## 5. シークレット管理の戦略

### 5.1 Argo CD 公式の推奨 — 宛先クラスターで注入する

Argo CD のドキュメントはシークレットの入れ方を 2 つに分け、**宛先クラスターで注入するやり方を強く推奨**しています。External Secrets Operator、Sealed Secrets、Secrets Store CSI Driver、Vault Secrets Operator がここに入ります。反対に、argocd-vault-plugin（AVP）や KSOPS のようにマニフェストのレンダリング時に Argo CD が秘密の値を差し込むやり方は勧めていません。理由はセキュリティと使い勝手の 2 つです。

1. **セキュリティ**: 宛先での注入なら Argo CD は秘密の値に触れる必要がありません。レンダリング時注入では Argo CD が秘密の値を扱ううえ、Argo CD は **レンダリングしたマニフェストを Redis キャッシュに平文で保存**し、その結果は repo-server の gRPC API にも露出します。Redis や repo-server に届く人は秘密の値も読めます。
2. **使い勝手**: 宛先での注入は秘密の更新がアプリの Sync と切り離されます。レンダリング時注入はシークレットが変わるたびにマニフェストが変わるので、関係のないリリースに Secret の変更が混ざって適用されうるのです。

レンダリング時注入を避けられない場合、Argo CD のドキュメントは Redis と repo-server への直接アクセスを NetworkPolicy で止め、Argo CD をほかのアプリのない専用クラスターに置くことを勧めています。「Rendered Manifests」パターンとも相容れない点も覚えておきます。

```mermaid
flowchart TD
  A["シークレットの注入先"] --> B{"クラスターの外に<br/>シークレットストアがあるか"}
  B -->|"はい"| C["External Secrets Operator<br/>external-secrets.io/v1"]
  B -->|"いいえ"| D{"暗号文を Git に置き<br/>クラスター内で復号するか"}
  D -->|"はい"| E["Sealed Secrets<br/>または Secrets Store<br/>CSI Driver"]
  D -->|"いいえ"| F{"レンダリング時の注入が<br/>本当に必要か"}
  F -->|"はい"| G["AVP · KSOPS を使う<br/>Redis の平文キャッシュ<br/>NetworkPolicy 必須"]
  F -->|"いいえ"| H["秘密の値は Git の外で管理<br/>マニフェストは参照だけ"]
```

### 5.2 External Secrets Operator — `external-secrets.io/v1`

ESO は Vault・AWS Secrets Manager・GCP Secret Manager などの外部ストアの値を、クラスター内の `Secret` へ同期するオペレーターです。`v1.0.0` が 2025-11-07 に GA になり、2026-12-18 の `v3.0.0` で `v1beta1` を完全に削除しました。マニフェストはもう `external-secrets.io/v1` だけを使う必要があります。Argo CD は `ExternalSecret` という参照マニフェストだけを管理し、秘密の値が入った `Secret` は宛先クラスターの ESO が作ります。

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

`refreshInterval` ごとに ESO が外部ストアを読み直し、`Secret` を更新します。`target.creationPolicy: Owner` は ESO が作った `Secret` を ExternalSecret の所有にし、ExternalSecret を消したら `Secret` も片付くようにします。Application 側では ExternalSecret のマニフェストを Sync するだけで、レンダリング時注入と違って Argo CD のキャッシュに秘密の値は残りません。Sync の順序は PreSync フックやウェーブで合わせますが、ESO が `Secret` を作る時間は Argo CD のフック完了判定とは別物だという点は覚えておきます。

### 5.3 Sealed Secrets と Secrets Store CSI Driver

**Sealed Secrets** はコントローラーの公開鍵で値を暗号化して `SealedSecret` リソースとして Git にコミットし、クラスター内のコントローラーが秘密鍵で解いて `Secret` を作ります。外部ストアがなくてもよく、Git にコミットできる暗号文が残るのが利点です。反面、コントローラーの秘密鍵を失うと復号できなくなり、鍵を替えれば既存の `SealedSecret` を再暗号化する必要があり、スコープ（strict・namespace-wide・cluster-wide）は狭く取って別のネームスペースへ持ち出せないようにします。最新リリースは `v0.41.2`（2026-10-26）です。

**Secrets Store CSI Driver** は外部ストアの値を Pod のボリュームとしてマウントします。既定では Kubernetes の `Secret` オブジェクトを作らず、`syncSecret.enabled=true` のときだけ `Secret` も作ります。`rotationPollInterval` で更新をポーリングし、各ノードの node plugin がストアへアクセスします。TLS 証明書や認証情報ファイルのように、ファイルとして読む値によく合います。環境変数で受け取るアプリなら `syncSecret` を有効にします。証明書のローテーションと mTLS は [TLS・mTLS・cert-manager の実践設計](/ja/posts/tls-mtls-cert-manager-production-design/) で続けて読めます。

### 5.4 レンダリング時注入プラグインと SOPS のトレードオフ

AVP（argocd-vault-plugin）は Application に付いたアノテーションを見て、プラグインがレンダリング時に Vault の値を置き換えます。KSOPS は SOPS で暗号化したファイルをプラグインがレンダリング時に復号します。どちらも便利ですが、結果が平文のマニフェストとして Redis にキャッシュされ repo-server API に露出するという構造的な危険は残ります。この方式を続けるなら、少なくとも次を守ります。

- Redis と repo-server（Source Hydrator を使うなら commit-server も）への直接アクセスを NetworkPolicy で止める。
- Argo CD をほかのワークロードのない専用クラスターに置く。
- マニフェストやログに秘密の値が残らないようにし、プラグインが使うストアのトークンを定期的にローテーションする。

SOPS（age・KMS）で Git ファイル自体を暗号化するやり方は、「秘密の値は Git にあるが暗号文」という点で Sealed Secrets に似ています。しかし Argo CD で復号した瞬間、平文のマニフェストが Redis に入ります。Git の diff では値が暗号文なのでレビューが難しく、age 鍵や KMS の権限をどのクラスター・チームに渡すかも決めなければなりません。逆に、宛先クラスターの ESO が KMS や Vault から直接読むなら、Argo CD は暗号文すら扱いません。シークレットの更新はたいてい Pod の再起動やローリングアップデートを呼びます。環境変数で受け取る値は再起動まで変わらないので、無停止の入れ替え手順は [Graceful Shutdown の実践設計](/ja/posts/graceful-shutdown-design/) を基準に組みます。

| 方式 | 秘密の値の置き場所 | Argo CD が平文を見るか | 更新 | 向いているケース |
|---|---|---|---|---|
| ESO（`external-secrets.io/v1`） | Vault・クラウドのストア | いいえ | `refreshInterval` | 外部ストアがある標準構成 |
| Sealed Secrets | Git の `SealedSecret` | いいえ | 新しい `SealedSecret` をコミット | 外部ストアなしで Git だけで回すとき |
| Secrets Store CSI Driver | 外部ストア（ボリュームマウント） | いいえ | `rotationPollInterval` | ファイルで読む証明書・認証情報 |
| AVP・KSOPS | Vault または Git の SOPS ファイル | はい（Redis キャッシュ） | マニフェスト変更時 | 移行が終わるまでの暫定策 |

## 6. RBAC・AppProject・2026 年 12 月のセキュリティ修正

### 6.1 AppProject で境界を作る

すべての Application は 1 つの AppProject に属します。指定しなければ `default` プロジェクトで、このプロジェクトは作成時に `sourceRepos: ['*']`、すべてのクラスターとネームスペース、すべての種類のリソースを許可しています。`default` は変更できますが削除はできないので、本番ではチームやサービスごとの AppProject を作り、`default` の権限を空にするか最小にします。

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

`sourceRepos` は `*`（1 つのパスセグメント）と `**`（下層すべて）のグロブに対応し、`!` で除外できます。すべてのリポジトリを許す `*` は避け、リポジトリの URL とパスをできるだけ具体的に書きます。`clusterResourceWhitelist` を空にすると、クラスタースコープのリソース（ClusterRole・CRD・Namespace など）はそもそも作れません。`namespaceResourceBlacklist` で RoleBinding・ServiceAccount のように権限昇格に使われうる種類を止めます。AppProject の `roles` はそのプロジェクトの中でだけ有効な RBAC ロールを作ります。

### 6.2 `argocd-rbac-cm` と検証コマンド

認証済みユーザーに既定で与える権限は `policy.default` で決めます。**`policy.default: role:readonly`** を既定にするほうが安全です。既定ポリシーで与えられた権限は `deny` ルールで止められないため、広く開いてしまうと後から狭めるのが難しくなります。権限は `policy.csv` に `p, <主体>, <リソース>, <アクション>, <オブジェクト>, <効果>` の形で書きます。`deny` は同じ対象を許可するルールがあっても優先します。

3.0 以降の変化を RBAC の文法に反映すると次のとおりです。

- `applications` の `update`・`delete` は Application 自身にだけ適用されます。その Application が作った配下リソースの変更・削除は、`update/*/Deployment/payments/payment-api` のように `<アクション>/<グループ>/<種類>/<ネームスペース>/<名前>` のパターンで別に付与します。
- `logs, get` は 3.0 から既定で強制されます。Pod のログを見せるならロールに `logs, get` を明記します。
- 3.6 はロールバックを別の権限に分けました。`sync` 権限だけではロールバックできないようにしたいときに使えます。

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

ポリシーを適用する前に `argocd admin settings rbac validate` で文法を検査し、`argocd admin settings rbac can` で特定の主体の権限を確認します。このコマンドはローカルファイルやクラスターの `argocd-rbac-cm` をそのまま読めるので、権限変更を CI で検証するのにも使えます。

```bash
argocd admin settings rbac validate \
  --policy-file argocd-rbac-cm.yaml

argocd admin settings rbac can iinow:platform sync applications 'payments/payment-api' \
  --namespace argocd

argocd admin settings rbac can iinow:platform delete applications 'payments/payment-api' \
  --namespace argocd
```

### 6.3 2026 年 12 月の修正 2 件と Helm の `$ref`

2026 年 12 月 15 日に公開された 2 件の脆弱性は、どちらも repo-server（Source Hydrator を使うなら commit-server まで）で任意のコマンドを実行できる経路でした。共通点は「リポジトリにファイルを置ける、または Application を読めるなら試せる」ことです。

| 項目 | `GHSA-43vj-mr2c-f2gw` | `GHSA-32j2-vqvw-hj3m` |
|---|---|---|
| 深刻度 | Critical、CVSS 9.9 | Critical、CVSS 9.9 |
| 何が突破されるか | Kustomize の `helmCharts` の `releaseName` を `--post-renderer=/bin/sh` として `helm template` の引数に注入します。Helm 3 がシェルをポストレンダラーとして実行し、レンダリング済みのチャートを標準入力へ流すと、チャートのテンプレートにあるコマンド置換が実行されます | リポジトリ内の `.git` を指すシンボリックリンクをコミットします。repo-server が `kustomization.yaml` や Helm 依存関係のマーカーを書き戻すとき、または commit-server がハイドレーション用ファイルを書くときに、リンクをたどって `.git` の `HEAD`・`config` を上書きします。すると Git がクローンを bare リポジトリと誤認し、コミットされた設定のコマンドを次の fetch で実行します |
| 条件 | `kustomize.buildOptions` の `--enable-helm`、レンダラーが Helm 3、1 つの Application に対する `applications,get` 権限（例: `role:readonly`）。`GetManifestsWithFiles` でアップロードしたファイルからマニフェストを生成する間に実行され、Sync は不要です | 1.8.0 以上。Kustomize 経路（Application の閲覧 + 追跡リポジトリの任意ブランチへのプッシュ）、Helm 経路（Helm ソースの Application 2 つが同じリポジトリを追跡するときの競合）、Source Hydrator 経路（ハイドレーションブランチへプッシュ。ベータ機能で既定は無効） |
| 影響範囲 | v2.1.0 以上（2.x はパッチなし）、3.0.0〜3.4.18 / 3.5.0〜3.5.12 / 3.6.0〜3.6.6 | v1.8.0 以上（v1.7.14 以下は影響なし）、3.0.0〜3.4.18 / 3.5.0〜3.5.12 / 3.6.0〜3.6.6 |
| 修正 | 3.4.19、3.5.13、3.6.7 — kustomize 用の helm ラッパーが `--post-renderer`・`--post-renderer-args` を拒否し、リリース名を検証します | 3.4.19、3.5.13、3.6.7 — Git が明示的に指定された bare リポジトリだけを使うよう設定し、イメージのシステム gitconfig にも反映します |
| 回避策 | `--enable-helm` を外すか、Kustomize 5.8.2 以上へ差し替える。Helm 4 は実行ファイルをポストレンダラーとして受け付けずプラグイン名だけを受けるので、3.5+ の既定構成ではこの経路は成立しません。3.4 は Helm 3.19.4 を同梱しています | repo-server と commit-server の `/etc/gitconfig` に `[safe] bareRepository = explicit` の設定をマウントします。Git LFS のフィルター設定がある場合は既存設定を保ちます |

どちらも修正を当てなければ「1 回のプッシュ」や「読み取り専用アカウント」で成立します。裏を返せば、追跡リポジトリへプッシュできる人と Application を閲覧できる人の範囲を絞るだけでも影響は小さくなります。ただ根本的な解決はパッチで、3.4.19・3.5.13・3.6.7 が 2 件とも塞ぐリリースです。

3 件目の修正は Helm 自体の問題でした。`GHSA-93vf-7wpc-3qjq`（Medium）は、`values.schema.json` の外部 `$ref`（`http://`、`https://`、`file://`）を解決するときにメモリー枯渇や限定的なブラインド SSRF が起こりうる問題です。Helm v4 の 4.3.2 以下と v3 の 3.22.1 以下が影響を受け、Helm 4.3.3・3.22.2 で外部 `$ref` そのものを拒否するようになりました。Argo CD は 12 月 10 日の `3.6.6` で同梱 Helm を 4.3.2 から 4.3.3 に上げてこの修正を取り込みました。そのため、チャートのスキーマが外部 URL を参照していた場合、マニフェスト生成が `external schema $ref resolution is not supported: <url>` で失敗することがあります。正しい直し方はチャートに定義を同梱することですが、チャートを変えられないときだけ `spec.source.helm.skipSchemaValidation: true` を使います。これは外部参照だけでなくチャート値のスキーマ検証全体を切ります。

### 6.4 アップグレード・運用チェックリスト

- [ ] `argocd version` でサーバー・CLI のバージョンと同梱の Helm・Kustomize のバージョンを確認する。3.6.7・3.5.13・3.4.19 のどれでもなければ今上げる。
- [ ] アップグレードはマニフェスト一式を `kubectl apply -n argocd --server-side --force-conflicts -f ...` で適用する。Argo CD の CRD が大きく、クライアントサイド適用の上限を超えるためです。
- [ ] すぐ上げられないなら一時措置を取る。`kustomize.buildOptions` から `--enable-helm` を外し、repo-server と commit-server に `safe.bareRepository = explicit` の gitconfig をマウントし、追跡リポジトリへプッシュできるアカウントと `applications,get` 権限を絞る。
- [ ] 自前でビルドした Helm・Kustomize バイナリや `kustomize.path.<version>` の設定がないか確認する。あればパッチ済みバージョン（Helm 4.3.3・3.22.2、Kustomize 5.8.2 以上）に替える。
- [ ] `values.schema.json` に外部 `$ref` を使うチャートは、3.6.6 以上へ上げる前に `helm template` で先に検証する。
- [ ] `default` AppProject の権限を空にし、チーム・サービスごとの AppProject に `sourceRepos`・`destinations`・`clusterResourceWhitelist` を明記する。
- [ ] `argocd-rbac-cm` に `policy.default: role:readonly` を置き、`update`・`delete`・`logs`・`rollback` を必要なロールにだけ別に付与し、`argocd admin settings rbac can` で確認する。
- [ ] repo-server と Redis に NetworkPolicy をかけ、可能なら Argo CD 専用の管理クラスターを分ける。
- [ ] シークレットは宛先クラスターでの注入（ESO `external-secrets.io/v1`、Sealed Secrets、CSI）へ移す。AVP・KSOPS を続けるなら 5.4 節の緩和策を適用する。
- [ ] HPA が使う `spec.replicas` などは `ignoreDifferences` と `RespectIgnoreDifferences=true` で Sync の段階まで守る。
- [ ] 大きな CRD・CR は `ServerSideApply=true` で適用し、`Replace=true` が `ServerSideApply` より優先されることをチームで共有する。
- [ ] デプロイ前には DB マイグレーションを `PreSync` Job、スモークテストを `PostSync` Job に置き、フック Job に `ttlSecondsAfterFinished` を使わない。
- [ ] ApplicationSet を使うときは `goTemplateOptions: ["missingkey=error"]` と `applicationsSync`・`preserveResourcesOnDeletion` の方針を決め、テンプレート変更が全サービスに波及することを知っておく。

---

GitOps の価値は「クラスターに何が適用されたかが Git の履歴で説明できる」ことにあります。その約束を守るには、リポジトリと権限の境界を先に引き、ApplicationSet とウェーブでデプロイ順を宣言し、ドリフトは `ignoreDifferences` と Server-Side Apply で抑える必要があります。そして、2026 年 12 月の 2 件のように条件の低い repo-server の脆弱性は、修正が公開されて数日で攻撃コードが出うるので、`3.6.7`・`3.5.13`・`3.4.19` へ上げる作業を何より先に終わらせてください。シークレットを Argo CD のレンダリング経路から外して宛先クラスターへ移すのが、その次に大きなリスク低減です。
