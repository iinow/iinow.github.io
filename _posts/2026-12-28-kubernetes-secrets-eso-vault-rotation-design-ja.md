---
layout: post
title: "Kubernetesシークレット管理の実務設計：KMS v2・ESO v3・Vault/OpenBaoと自動ローテーション"
summary: "Kubernetes Secret の etcd 暗号化（KMS v2）から ESO v3.0 の v1beta1 削除と RBAC 変更、EKS Pod Identity と IRSA の境界、Vault・OpenBao の配信方式、Reloader による無停止ローテーションまで整理します。"
image: /img/og/kubernetes-secrets-eso-vault-rotation-design-ja.png
image_alt: "Kubernetesシークレット管理の実務設計：KMS v2・ESO v3・Vault/OpenBaoと自動ローテーション"
category: 開発
lang: ja
ref: kubernetes-secrets-eso-vault-rotation-design
permalink: /ja/posts/kubernetes-secrets-eso-vault-rotation-design/
---

<dl class="facts">
  <div><dt>Secret 暗号化</dt><dd class="long">KMS v2</dd></div>
  <div><dt>ESO</dt><dd class="long">v3.0</dd></div>
  <div><dt>Reloader</dt><dd class="long">v1.4.25</dd></div>
  <div><dt>チェックリスト</dt><dd class="long">12<small>項目</small></dd></div>
</dl>

Kubernetes の Secret は、既定の設定では etcd にほとんど手を加えずに保存されます。API サーバーが `--encryption-provider-config` なしで起動すると、プロバイダーは `identity` だけになり、`data` の値は Base64 の文字列のまま etcd に入ります。Base64 はエンコードであって暗号化ではなく、etcd に到達できる人や Secret を読む権限を持つ人には値がそのまま見えます。さらに、Secret を使う Pod を作れる人は、直接の読み取り権限がなくても値を取り出せます。

2026 年 12 月のリリースを見ると、この領域は動いています。Kubernetes 1.38 が 12 月 16 日に出て、External Secrets Operator（ESO）は 12 月 18 日の **v3.0.0** で `external-secrets.io/v1beta1` を完全に削除しました。Sealed Secrets の最新は 10 月 26 日の `v0.41.2`、HashiCorp Vault は 2.2.3（12 月 21 日）、OpenBao は 2.7.2（10 月 26 日）、Vault Secrets Operator（VSO）は 2.0.0（11 月 12 日）でサイドカーを外し、Stakater Reloader は安定版 `v1.4.25`（Helm チャート 2.2.21）と Operator SDK で書き直した v2 ベータが並行しています。

この記事は **Kubernetes 1.38・ESO v3.0.0・Vault 2.2.3 / OpenBao 2.7.2・Reloader v1.4.25 を基準**に、シークレットを保存し、届け、入れ替える仕事を 6 つの切り口で整理します。

1. 既定の Kubernetes Secret だけでは足りない理由 — etcd 保存と KMS v2 のエンベロープ暗号化
2. シークレット配信パターンの比較 — Sealed Secrets・SOPS・ESO・Vault Agent・CSI ドライバー・VSO
3. ESO v3 の実務設計 — `external-secrets.io/v1`、`v1beta1` 削除、ストア権限の境界
4. EKS Pod Identity と IRSA — 認証境界と ESO の落とし穴
5. 無停止ローテーションのパイプライン — Reloader、ファイルマウントと環境変数、アプリのリロード
6. セキュリティ・運用トラブルシューティング表と実務チェックリスト 12 項目

## 1. 既定の Kubernetes Secret だけでは足りない理由 — KMS v2 のエンベロープ暗号化

### 1.1 etcd に平文で置かれる Secret

Secret が危うくなる場所は 3 つあります。**保存**、**アクセス**、**配信とローテーション**です。まず保存から見ます。

- `identity` プロバイダーは Secret を変換せずに保存します。Kubernetes の公式ドキュメントは「既定では API サーバーはリソースの平文表現を etcd に保存する」と明記しています。
- `data` の Base64 は転送・表示用のエンコードです。ドキュメントも「Base64 エンコードは暗号化の方法ではなく、平文より機密性が増えることはない」と書いています。
- etcd のバックアップ、スナップショット、ノードのディスク、クラスターの外へコピーされた `kubectl get secret -o yaml` の出力が、すべて平文の漏えい経路になります。

アクセス制御にも公式の警告があります。Kubernetes の「Good practices for Kubernetes Secrets」は **「Secret を使う Pod を作れるユーザーは、その Secret の値も見られる」**と述べています。`get secret` 権限を与えていなくても、そのネームスペースで Pod を作れる人は Secret をマウントした Pod を起動して値を読める、という意味です。同じ文書は **`list` 権限が暗黙的に Secret の内容取得を許す**ことも記しています。ネームスペースの境界を分け、人間には最小限の `get`・`watch`・`list` だけを与え、etcd へのアクセスはクラスター管理者に限定する理由がここにあります。

### 1.2 EncryptionConfiguration — プロバイダーの選択

`EncryptionConfiguration` の `providers` は順序付きのリストです。最初のプロバイダーが新しい書き込みを暗号化し、読み取りはリストを順に試して復号します。Kubernetes 1.38 のドキュメントでの選択肢は次のとおりです。

| プロバイダー | 方式 | ローテーション・注意 | 状態 |
|---|---|---|---|
| `identity` | 変換なし（平文） | なし | 既定、機密性なし |
| `aescbc` | AES-CBC + PKCS#7 | パディングオラクルのため非推奨 | 鍵はコントロールプレーンのホスト上 |
| `aesgcm` | AES-GCM、ランダムノンス | **20 万回の書き込みごとにローテーション必須**、自動化なしなら非推奨 | 鍵はコントロールプレーンのホスト上 |
| `secretbox` | XSalsa20 + Poly1305 | 鍵はコントロールプレーンのホスト上 | 強度は高いが審査要件で不適になる場合あり |
| `kms` v1 | エンベロープ、リソースごとに DEK | 1.28 で非推奨、**1.29 から既定で無効**（`--feature-gates=KMSv1=true`） | 使用非推奨 |
| `kms` v2 | エンベロープ、API サーバーのシードから 1 回限りの DEK | シードは KEK のローテーションで一緒に回る、**1.29 で安定** | 本番の既定 |

ローカル鍵（`aescbc`・`aesgcm`・`secretbox`）は etcd の流出は防いでもホストが破られた場合は防げません。鍵が `EncryptionConfiguration` ファイルに同居するためです。リモート KMS に KEK を置く `kms` v2 が実務の基準になる理由です。アプリケーションレベルのエンベロープ暗号化との役割分担は [Argon2id と KMS エンベロープ暗号化](/ja/posts/data-encryption-argon2id-kms-envelope-design/)で続けて読めます。

### 1.3 KMS v2 — API サーバーのシードから 1 回限りの DEK

KMS v2 は、コントロールプレーンのホストの Unix ドメインソケットで動く gRPC プラグインを使い、`kube-apiserver` がそのプラグイン経由でリモート KMS の KEK によりデータ暗号化鍵（DEK）を包みます。v1 との最も大きな違いは DEK の作り方です。

- **v1** は書き込みごとに新しい DEK を作り、復号のたびに KMS で開けていました。そのため KMS 呼び出しが多く遅い仕組みでした。
- **v2** は API サーバーが持つシークレットシードと乱数から、鍵導出関数で **1 回限りの DEK を導出**します。シードは KEK のローテーションのたびに回ります。一度開いた DEK は API サーバーのメモリに平文でキャッシュされ、KMS を再び呼ばずに復号し続けられます。
- そのため v2 には `cachesize` が**ありません**。ドキュメントは「KMS v2 は `cachesize` 属性をサポートしない」と述べ、開いた DEK はメモリにキャッシュされ続けると説明しています。
- プラグイン応答の待ち時間 `timeout` の既定は **3 秒**です。

プラグインは `Status` 呼び出しで互換バージョンと `key_id`（現在の KEK 名）を返し、API サーバーは正常時に **約 1 分ごと**、異常時に **10 秒ごと**ポーリングします。`key_id` が変わると KEK がローテーションしたとみなし、既存データを stale にします。ポーリング間隔のため KEK のローテーションは即時には反映されず、API サーバーは最後の有効な状態で **約 3 分**持ちこたえます。プラグイン実装で守るべき点があります。

- `Status` の `key_id` と `EncryptRequest` 応答の `key_id` が違えば、その応答は捨てられプラグインは異常とみなされます。
- ローテーション中に `key_id` が往復してはいけず、以前の KEK に戻った場合も**一度使った `key_id` を再利用してはいけません**（`A_001` のような派生値か新しい値を使います）。
- 書き込み回数を Kubernetes は制御できないため、公式ドキュメントは **KEK を少なくとも 90 日ごとにローテーション**するよう勧めています。
- プラグインは `EncryptRequest` を 100ms 未満、`DecryptRequest` を 10ms 未満に収めるよう推奨されています。API サーバーは起動時に watch キャッシュを満たすため数千回の `DecryptRequest` を送ることがあります。1.38 では `v2beta1` API も引き続きサポートされますが、安定版は `v2` です。

etcd に入った Secret はプロバイダー名を含む接頭辞で始まります。KMS v2 なら `k8s:enc:kms:v2:` です。

```bash
# 実際にどのプロバイダーで暗号化されているか etcd で確認
etcdctl get /registry/secrets/default/my-secret | head -c 300
```

```mermaid
flowchart TB
  subgraph CP["コントロールプレーン"]
    A["kubectl apply<br/>Secret マニフェスト"] --> B["kube-apiserver<br/>EncryptionConfiguration<br/>先頭プロバイダー = kms v2"]
    B -->|"gRPC · Unix ソケット"| C["KMS プラグイン<br/>timeout 既定 3 秒"]
    C <-->|"Encrypt · Decrypt<br/>Status を毎分ポーリング"| D["リモート KMS<br/>KEK · key_id"]
    B -->|"シードと乱数から DEK を導出<br/>AES-GCM で暗号化"| E["etcd<br/>k8s:enc:kms:v2: 接頭辞"]
  end
  F["既定の identity<br/>Base64 は平文同然"] -.-> E
  G["automatic-reload<br/>設定ファイルを毎分確認"] -.-> B
```

### 1.4 鍵を変えるとき — 自動リロードと再暗号化

`kube-apiserver` は既定では `--encryption-provider-config` のファイルを起動時に一度だけ読みます。`--encryption-provider-config-automatic-reload=true` を付けると、ファイルの変更を **1 分ごとにポーリング**し、API サーバーを再起動せずに鍵を回せます。反映時刻は `apiserver_encryption_config_controller_automatic_reload_last_timestamp_seconds` メトリクスで確認します。

新しい鍵を追加し、既存の Secret を新しい鍵で書き直す順序は次のとおりです。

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

1. 新しい鍵を先頭プロバイダーとして `EncryptionConfiguration` に追加し、鍵の素材を安全にバックアップします。
2. すべての API サーバーに設定を反映します（再起動、または自動リロードを待つ）。
3. 既存の Secret を新しい鍵で書き直します。

```bash
# 全ネームスペースの Secret を現在の先頭プロバイダーで再保存
kubectl get secrets --all-namespaces -o json | kubectl replace -f -
```

4. `etcdctl` で接頭辞が新しいプロバイダー（`k8s:enc:kms:v2:`）になったのを確認してから、設定から `identity` を外します。先に `identity` を消すと、まだ平文の Secret を読めなくなります。
5. 鍵を失うと、その鍵で暗号化したリソースは API から読めなくなります。ドキュメントは唯一の復旧手段が etcd から該当項目を直接消すことだと警告しています。

### 1.5 アクセスの境界 — RBAC と etcd

保存の暗号化を有効にしても、アクセス制御が緩ければ意味がありません。運用で守る線は次のとおりです。

- 人間に Secret の `get`・`watch`・`list` を渡すのは例外だけにします。**`list` は内容の閲覧と同じです**。
- Secret を使う Pod を作れるユーザーは、実質的にその Secret を読めます。チームが Pod を作れるネームスペースでは、どの Secret を置くかがそのままセキュリティ境界になります。
- etcd へのアクセス（読み取り専用を含む）はクラスター管理者だけが持ちます。etcd のバックアップとスナップショットも同じ等級で扱います。
- 長命な `kubernetes.io/service-account-token` Secret の代わりに、1.22 以降で推奨される `TokenRequest` の短命トークン（投影ボリューム）を使います。
- 1 人の主体が短時間に複数の Secret を読むような漏えいの兆候を拾う監査（audit）ルールを置きます。

## 2. シークレット配信パターンの比較 — Sealed Secrets・SOPS・ESO・Vault Agent・CSI・VSO

シークレットの原本をどこに置き、Pod までどう届けるかで道具が分かれます。実務で出会う 6 つを並べると次のとおりです。

| パターン | Pod が受け取る形 | ローテーション | リポジトリ・運用コスト |
|---|---|---|---|
| Sealed Secrets | コントローラーが復号した Kubernetes Secret | sealing key は 30 日ごとに更新、実値のローテーションは別 | Git には SealedSecret の暗号文だけ |
| SOPS（age・KMS） | デプロイ時に復号した Secret | レンダリング時の復号のみ、自動ローテーションなし | 暗号化ファイルを Git に置くがレンダリング経路に平文が出る |
| ESO v3.0 | `ExternalSecret` が同期した Kubernetes Secret | `refreshInterval` ごとに外部ストアを再取得 | Git には参照マニフェストだけ、コントローラーの権限が広い |
| Vault Secrets Operator 2.0 | Vault・OpenBao から同期した Kubernetes Secret | CRD の `refreshAfter`・`rolloutRestartTargets` | Vault 専用、ネイティブ Secret で Reloader と相性がよい |
| Vault Agent Injector | サイドカーが描画したファイル `/vault/secrets`（tmpfs） | リースは 2/3 で更新、静的値は 5 分ごと | Pod ごとにサイドカー、Vault の可用性に依存 |
| Secrets Store CSI Driver v1.6.2 | tmpfs ボリュームのマウント（＋任意で Secret 同期） | 自動ローテーションは **alpha**、`RequiresRepublish` | デーモンセット（特権）、SecretProviderClass の管理 |

```mermaid
flowchart TB
  A["シークレットの原本は<br/>どこにある"] --> B{"Git リポジトリだけで<br/>管理するか"}
  B -->|"はい · オフライン kubeseal"| C["Sealed Secrets<br/>sealing key は 30 日で更新"]
  B -->|"はい · age · KMS"| D["SOPS + age · KMS<br/>Argo CD KSOPS · AVP"]
  B -->|"いいえ · 外部ストア"| E{"Pod に Kubernetes<br/>Secret として注入するか"}
  E -->|"はい"| F["ESO v3 · VSO 2.0<br/>ExternalSecret → Secret<br/>Reloader でロールアウト"]
  E -->|"いいえ · ファイルマウント"| G{"サイドカーを<br/>許容するか"}
  G -->|"はい"| H["Vault Agent Injector<br/>tmpfs /vault/secrets"]
  G -->|"いいえ"| I["Secrets Store CSI Driver<br/>SecretProviderClass<br/>ローテーションは alpha"]
```

### 2.1 Sealed Secrets v0.41.2 — sealing key の更新と CVE-2026-59341

Sealed Secrets は `kubeseal` で作った `SealedSecret` をクラスター内のコントローラーが復号し、Secret に戻します。公開リポジトリに暗号文をコミットできるのが利点ですが、その性質上 **一度コミットした暗号文は履歴から消せません**。sealing key が漏れたら、その鍵で暗号化したすべての SealedSecret が漏えたと考えるべきです。

10 月 23 日の `v0.41.0` と 10 月 26 日の最新 `v0.41.2` で、コントローラーの動きがいくつか変わりました。

- `--watch-for-secrets` を付けると、sealing key の Secret の追加・更新・削除を**再起動なしで**検知します（#2034）。
- 管理下の Secret のデータや型を人が手で直すと、コントローラーが検知して SealedSecret を正として**元に戻します**（#2073）。この修復は `--skip-recreate` で無効にでき、ラベル・アノテーションの変更では起きません。ただし既定モードでは、テンプレートにないラベル・アノテーションも一緒に整理されます。
- `--additional-namespaces` 利用時の起動クラッシュ（"concurrent map read and map write"）を修正しました（#2046）。

sealing key は既定で **30 日ごとに**新しく作られ（`--key-renew-period`、`0` で無効）、古い鍵は消されません。そのため古い SealedSecret も復号され続けます。ここでよくある誤解があります。**sealing key の更新は、実シークレット値のローテーションではありません。** README は「SealedSecret の鍵更新と再暗号化は、実シークレット値の定期的なローテーションの代わりにならない」と明記しています。sealing key が漏えた場合は、まず `--key-cutoff-time`（または `SEALED_SECRETS_KEY_CUTOFF_TIME`）で新しい鍵を作り、それから実際のパスワードを変えて再封印します。順序を逆にすると攻撃者に新しい値まで渡すことになります。

セキュリティ修正も確認が必要です。**CVE-2026-59341**（CVSS 4.2、Medium、`GHSA-qj4p-m373-p2wg`）は `v0.38.4` 以下に影響します。認証なしの `POST /v1/verify`・`/v1/rotate` ハンドラーが `Unseal()` で Secret を復号し、その値を文脈に `spec.template.data` の Go テンプレートを実行するのですが、テンプレートの失敗は HTTP 409、成功は HTTP 200 を返すため、**1 文字ずつ推測する復号オラクル**になります。AEAD のラベル束縛が `spec.template.data` を認証対象に含めていなかったことが原因です。`v0.39.0` が `/v1/verify` を、`v0.40.0` が `/v1/rotate` を修正し、現在は `v0.41.2` です。すぐに上げられない場合はコントローラーの 8080 番ポートへのイングレスを塞ぎますが、クラスター内のどの Pod からも到達でき `kubectl port-forward` でも迂回されるので、根本はアップグレードです。NetworkPolicy でコントローラーのネームスペース境界を狭める方法は [Kubernetes NetworkPolicy と Cilium の実務設計](/ja/posts/kubernetes-networkpolicy-cilium-ebpf-design/)で扱いました。

### 2.2 SOPS と age/KMS

SOPS は YAML・JSON の値単位で暗号化し、ファイルを Git にコミットします。Argo CD なら KSOPS や AVP（Argo Vault Plugin）のようなプラグインでレンダリング時に復号します。リポジトリに平文を置かない利点がある一方、レンダリング結果とキャッシュ（repo-server の Redis など）には平文の Secret が再び現れます。鍵は Git の作成者ではなくデプロイの仕組みに置くのがよく、自動ローテーションはないので値の差し替え・再暗号化・再コミットを人が行うか別パイプラインを足します。GitOps リポジトリの構成とレンダリング経路の危険は [GitOps と Argo CD の実務設計](/ja/posts/gitops-argocd-production-design/)の第 5 章にまとめました。

### 2.3 ESO v3 — ネイティブ Secret へ取り込む

External Secrets Operator は `ExternalSecret`（または `ClusterExternalSecret`）が `SecretStore`（または `ClusterSecretStore`）を通じて AWS Secrets Manager・Vault・OpenBao などから値を読み、**ネイティブな Kubernetes Secret** を作ります。Pod から見れば普通の Secret なので、既存のマウント・Reloader・GitOps がそのまま使えます。`refreshInterval` ごとに外部ストアを読み直して Secret を更新します。v3.0.0 の API・権限変更は第 3 章で扱います。

### 2.4 Vault Agent Injector — サイドカーと tmpfs

Vault Agent Injector は Pod の `CREATE`・`UPDATE` を横取りし、`vault.hashicorp.com/agent-inject: "true"` があれば Pod の spec を変えて **init コンテナとサイドカーコンテナ**を入れます。すべてのコンテナには共有メモリボリューム（tmpfs）が `/vault/secrets` にマウントされ、init コンテナが起動前に値を置き、サイドカーが認証と描画を続けます。

- `vault.hashicorp.com/agent-inject-secret-<name>: <パス>` で秘密を指定し、`agent-inject-template-<name>` で Consul Template 構文の描画形式を決めます。
- リース付きの値は **リース期限の 2/3** で更新します。リースのない静的値（KV v2）は既定で **5 分ごと**に再取得し（`static_secret_render_interval`）、リースはあるが更新不可の動的な値は **TTL の 90%** で再取得します（`lease_renewal_threshold`、既定 0.9）。`rotation_period` を持つ DB の static role は Vault の値が変わると追従します。
- ファイルとして届くのでアプリはファイルの変化を監視する必要があります。Kubernetes Secret は作らないので Reloader の対象にはなりません。
- init コンテナが Vault の応答を待ってから起動するため、**Pod の起動とオートスケーリングが Vault の可用性に直接依存**します。Vault が遅い・止まると新規 Pod が起きず、Pod ごとにサイドカーの資源もかかります。

### 2.5 Secrets Store CSI Driver v1.6.2

Secrets Store CSI ドライバーは、各ノードの kubelet が呼ぶデーモンセットです。`SecretProviderClass` にどのプロバイダー（Vault・AWS・Azure など）から何を取り込むかを書き、Pod のボリュームとしてマウントすると、ドライバーが gRPC でプロバイダーとやり取りして値を取得し、**tmpfs ボリューム**（Linux）に書きます。ノード内ではマウント操作に hostPath を使い、ドライバーとプロバイダーのソケットも hostPath に置きます。ドライバーのデーモンセットは `privileged` で動き、Windows ノードでは値がノードのファイルシステムに書かれます。

- `syncSecret.enabled=true` で同じ値を Kubernetes Secret に同期できます。このときだけ Reloader のようなネイティブな道具の対象になります。
- **自動ローテーションは今も alpha**（`enableSecretRotation`）です。`v1.6.0` で専用のローテーションコントローラーを削除し、CSI の `RequiresRepublish` 方式に変えました。kubelet が定期的に `NodePublishVolume` を呼び、そのときにドライバーが再取得します。`--rotation-poll-interval`（既定 2 分）は正確な周期ではなく**最小キャッシュ時間**で、ローテーションの状態は `SecretProviderClassPodStatus` で確認します。`v1.6.2`（11 月 5 日）は同期 Secret の復旧とマウント処理の不具合を直しました。
- マウントされた値はファイルとして届くので、アプリはファイルの変化を監視する必要があり、環境変数で使うアプリは再起動が要ります。

### 2.6 Vault Secrets Operator 2.0.0

VSO は Vault 用の Kubernetes オペレーターで、`VaultStaticSecret`・`VaultDynamicSecret`・`VaultPKISecret`・`VaultAuth`・`VaultConnection` などの CRD で Vault の秘密を Kubernetes Secret に同期します。ESO と同じ「ネイティブ Secret」の陣営で、Reloader・GitOps と相性がよいです。

- `v2.0.0`（2026-11-12）は Deployment から `kube-rbac-proxy` サイドカーを外しました。オペレーター自身が `/metrics` を HTTPS 8443 で出し、`TokenReview`・`SubjectAccessReview` で認証・認可します。Prometheus のラベルは `container="manager"` に変わり、不正なトークンには 500 を返すなど、ダッシュボードとアラートの調整が要ります。
- `v1.6.0` で Vault イベント起点の即時更新（`spec.syncConfig.instantUpdates`）が入り、HCP Vault Secrets のサポートが削除されました。
- `rolloutRestartTargets` は Secret のデータが実際に変わったときだけロールアウトを再起動します（v2.0.0 で spec だけ変わった場合の不要な再起動を修正）。cert-manager の `Certificate` が作る Secret のようにファイル・Secret を書き換える道具は [TLS 1.3・mTLS と cert-manager の実務設計](/ja/posts/tls-mtls-cert-manager-production-design/)も参考にしてください。

## 3. ESO v3 の実務設計 — v1 API、v1beta1 削除、SecretStore の境界

### 3.1 v3.0.0 リリース — `v1beta1` を完全削除

2026 年 12 月 18 日公開の ESO `v3.0.0` で最大の変更は `#7395`、**`external-secrets.io/v1beta1` を CRD・Go パッケージ・コードから丸ごと削除したこと**です。対象は `ExternalSecret`・`ClusterExternalSecret`・`SecretStore`・`ClusterSecretStore` の 4 種類で、残る API バージョンは `v1` だけです。Helm の値 `crds.unsafeServeV1Beta1` もなくなり、この値が `true` のまま 3.0 に上げるとチャートのインストールが失敗します。

バージョンごとの経緯はこうです。

| リリース | `v1beta1` の扱い |
|---|---|
| v0.16.0 | `v1` を導入、新規・更新オブジェクトは etcd に `v1` で保存 |
| v0.17.0 | `v1beta1` を非推奨とし、served されなくなる |
| v1.3.0 | `crds.unsafeServeV1Beta1` で `v1beta1` を一時的に再提供 |
| **3.0** | `v1beta1` と `crds.unsafeServeV1Beta1` を削除 |

アップグレード前にクラスターごとに 2 点を確認します。第一に、まだ `v1beta1` を提供しているか（チャートに `crds.unsafeServeV1Beta1: true` を入れたか）。第二に、etcd に `v1beta1` で保存されたオブジェクトが残っているか（`status.storedVersions` に残っているか）。どちらも現在の 2.x の上で解消してから 3.0 に上げます。

```bash
# 4 つの CRD の served/storage バージョンと storedVersions を確認
for crd in externalsecrets clusterexternalsecrets secretstores clustersecretstores; do
  kubectl get crd "${crd}.external-secrets.io" \
    -o jsonpath='{.metadata.name}{"\n"}{range .spec.versions[*]}  {.name}{" served="}{.served}{" storage="}{.storage}{"\n"}{end}  storedVersions={.status.storedVersions}{"\n"}'
done
```

`v1beta1` を提供していたなら、マニフェスト・Helm リリース・実トラフィックをすべて `v1` に移し、`crds.unsafeServeV1Beta1` を外してから 3.0 に上げます。`v1beta1` のフィールドは（alibaba・device42 プロバイダーを除き）すべて `v1` にあるので、`apiVersion` の差し替えと `kubectl apply --dry-run=server` での検証で足ります。ただし前回の Helm リリースのマニフェストに `v1beta1` オブジェクトが残っていると、3.0 チャートでのアップグレード・削除が失敗し得るため、2.x の上で `v1` で一度 `helm upgrade` しておく必要があります。

`storedVersions` に `v1beta1` が残っていると、3.0 の CRD の適用自体が拒否されます。

```
The CustomResourceDefinition "externalsecrets.external-secrets.io" is invalid:
status.storedVersions[0]: Invalid value: "v1beta1": missing from spec.versions ...
```

このとき **CRD を削除してはいけません。** CRD を消すとその種類の全オブジェクトと所有する Secret が一緒にガベージコレクションされます。オブジェクトを `v1` で書き直し、`storedVersions` を整理します。

```bash
# すべてのオブジェクトを現在の保存バージョン（v1）で書き直す
for kind in externalsecrets clusterexternalsecrets secretstores clustersecretstores; do
  kubectl get "${kind}.external-secrets.io" --all-namespaces -o json | kubectl replace -f -
done

# v1 だけが残ったと API サーバーに伝える
for crd in externalsecrets clusterexternalsecrets secretstores clustersecretstores; do
  kubectl patch crd "${crd}.external-secrets.io" --subresource=status --type=merge \
    -p '{"status":{"storedVersions":["v1"]}}'
done
```

### 3.2 サポート方針 — 最新マイナーだけ

ESO は **最新のマイナーバージョン 1 つだけ**をサポートします。新しいマイナーが出た瞬間に前のマイナーは終わりです。2.x 時代は 2〜4 週間ごとのリリースだったため、表の EOL も密です。

| ESO | Kubernetes | リリース | EOL |
|---|---|---|---|
| **3.0** | 1.37 | 2026-12-18 | 次のリリースまで |
| 2.15 | 1.37 | 2026-11-10 | 2026-12-18 |
| 2.14 | 1.37 | 2026-10-16 | 2026-11-10 |
| 2.13 | 1.36 | 2026-10-16 | 2026-10-23 |

3.0 の公開日に 2.15 がそのまま EOL になり、3.0 が挙げている Kubernetes バージョンは **1.37** です（クラスターの最新は 1.38 ですが、ESO が表に載せたテスト対象は 1.37）。アップグレードは 1 マイナーずつ順に上げるのが公式の推奨です。Helm チャートも 3.0.0 にあがり、`kubeVersion` の要件は `>= 1.30.0-0` です。

### 3.3 チャート RBAC の破壊的変更 — ストアはクラスター管理者の資源

v3.0.0 はチャートの既定 RBAC も変えました（`#7463`）。以前はネームスペースの `edit` 役割に `SecretStore`・`ClusterSecretStore`・ジェネレーターの書き込み権限が集約されていましたが、ESO の脅威モデルでは **SecretStore とジェネレーターはクラスター管理者の資源**なので、その権限を `platform-admin` 役割に分けました。通常の編集者は `ExternalSecret`（設定により `PushSecret`）だけを扱います。

- アップグレード後、edit 権限で `SecretStore` を作っていたチームは `external-secrets-platform-admin` 系の役割を別途バインドします。
- 既存の ClusterRole 集約ラベル（`rbac.authorization.k8s.io/aggregate-to-edit` など）が新しい権限を意図せず引き継いでいないか確認します。
- 同じリリースで TLS 1.0・1.1 のサポート削除（#7427）、kubeconfig のローカル資格情報フィールド拒否（#7410）、Go 1.27.4 への更新（CVE-2026-97054、#7337）も入りました。

この境界の設計は [認可（Authorization）の実務設計](/ja/posts/authorization-rbac-abac-rebac-design/)の役割分離と同じ原則です。コントローラーが強い権限を持つ分、誰がどのストアを作れるかが、そのクラスターで読める外部シークレットの範囲を決めます。

### 3.4 SecretStore と ClusterSecretStore

| 項目 | `SecretStore` | `ClusterSecretStore` |
|---|---|---|
| 範囲 | 1 つのネームスペース | クラスター全体 |
| 参照できる ExternalSecret | 同じネームスペースのみ | `spec.conditions` で許可したネームスペース |
| `serviceAccountRef` | 名前だけ | **`namespace` が必須** |
| リスク | ネームスペースの編集者が作るとコントローラーの資格情報を使える | 全ネームスペースに開くとテナント境界が崩れる |

`ClusterSecretStore` の `spec.conditions` には `namespaceSelector`（ラベルセレクター）、`namespaces`（名前のリスト）、`namespaceRegexes`（正規表現）が使えます。マルチテナントのクラスターなら、この条件でストアごとに使えるネームスペースを狭め、`SecretStore` の作成権限はプラットフォームチームだけに持たせるのが安全です。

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

### 3.5 ExternalSecret の契約 — 既定値とジェネレーター

`ExternalSecret` の `target` の既定は `creationPolicy: Owner`、`deletionPolicy: Retain` です。

- `creationPolicy` は `Owner`（ExternalSecret が Secret を所有）、`Orphan`、`Merge`、`None`、v3 で追加された `CreateOrMerge` を受けます。
- `deletionPolicy` は `Delete`（外部の値が消えたら Secret を削除）、`Merge`（キーだけ削除）、`Retain`（Secret を残す）です。
- `refreshInterval: 0` なら定期同期をしません。短いと外部 API 呼び出しと etcd 書き込みが増え、長いとローテーションの反映が遅れます。
- `spec.dataFrom[].sourceRef.generatorRef` で使う**ジェネレーターは呼び出すたびに新しい値を作ります**。`refreshInterval` が短いと値が毎回変わり Secret が更新され続け、Reloader が付いているとロールアウトが繰り返されます。
- `PushSecret`・`ClusterPushSecret` は逆に Kubernetes Secret を外部ストアへ押し込むリソースで `v1alpha1` にあります。`generators.external-secrets.io/v1alpha1` グループには 19 個の CRD があります — `ECRAuthorizationToken`・`Password`・`VaultDynamicSecret`・`STSSessionToken` など 17 種のジェネレーター、`ClusterGenerator`、そして v3 で管理者リソースとして文書化された `GeneratorState` です。
- v3 は `generatorStatePolicy` で文字列以外のユーザー名を拒否する検証（#7464）を加えました。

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

## 4. EKS Pod Identity と IRSA — 認証境界と落とし穴

ESO が AWS Secrets Manager・Parameter Store を読むには AWS の資格情報が必要です。SecretStore に静的キーを入れる方法もありますが、EKS では IRSA か EKS Pod Identity を使います。両者は資格情報の渡し方が違い、**ESO で Pod Identity を使うときには 1 つ落とし穴**があります。

### 4.1 IRSA — OIDC フェデレーションと ServiceAccount アノテーション

IRSA（IAM Roles for Service Accounts）はクラスターの OIDC プロバイダーを IAM の ID プロバイダーとして登録し、ServiceAccount に `eks.amazonaws.com/role-arn` アノテーションを付けて、その SA の投影トークンを AWS に提示して役割を引き受けます。AWS SDK は `AssumeRoleWithWebIdentity` で資格情報を交換します。

ESO では `SecretStore` の `spec.provider.aws.auth.jwt.serviceAccountRef` でこの経路を使います。`ClusterSecretStore` なら `serviceAccountRef.namespace` を必ず書きます（ストアだけではどのネームスペースの SA か分からないため）。役割の信頼ポリシーは OIDC の `sub` を `system:serviceaccount:<namespace>:<sa>` に絞り、`aud` を `sts.amazonaws.com` に制限します。

### 4.2 EKS Pod Identity — ノードエージェントが資格情報を渡す

EKS Pod Identity は各ノードで動くエージェント（Amazon EKS Pod Identity Agent）が EKS Auth API の `AssumeRoleForPodIdentity` で一時資格情報を受け取り、Pod に渡します。Pod にはリンクローカルアドレス `http://169.254.170.23/v1/credentials` とトークンファイル（`/var/run/secrets/pods.eks.amazonaws.com/serviceaccount/eks-pod-identity-token`、audience `pods.eks.amazonaws.com`、有効期限 86400 秒）が注入され、SDK のコンテナ資格情報プロバイダーが使います。OIDC プロバイダーの登録は不要です。

役割の信頼ポリシーの主体は `pods.eks.amazonaws.com` で、`sts:AssumeRole` と `sts:TagSession` を許可します。関連付けは EKS API で作ります。

```bash
aws eks create-pod-identity-association \
  --cluster-name my-cluster \
  --namespace external-secrets \
  --service-account external-secrets \
  --role-arn arn:aws:iam::111122223333:role/eso-secrets-reader
```

### 4.3 ESO の落とし穴 — `serviceAccountRef` は Pod Identity と併用できない

EKS Pod Identity は、Pod が**自分の SA に結び付いた役割**でのみ資格情報を受け取ります。ESO のコントローラーは別の SA になりすまして Pod Identity の資格情報を取れないので、Pod Identity を使うストアに `serviceAccountRef` を入れると `unable to create session: an IAM role must be associated with service account ...` エラーになります。この場合ストアには `auth` 節を書かず、ESO の ServiceAccount（`external-secrets`）への関連付け 1 本でコントローラーが資格情報を得ます。

ところが 1 つのコントローラーが全ネームスペースの秘密を読むと、ネームスペース境界が消えます。そこで使うのが**役割の連鎖**です。

1. コントローラーの役割（例: `eso-secrets-reader`）がチームごとの子役割を `sts:AssumeRole` できるよう信頼ポリシーを開けます。
2. 各ストアの `spec.provider.aws.role` にそのチームの子役割を書きます。
3. `spec.provider.aws.sessionTagsPolicy: Simple` を付けると、ESO がセッションタグ `esoNamespace`（ExternalSecret のネームスペース）、`esoStoreName`、`esoStoreKind` を自動で付けます。
4. 子役割の信頼ポリシーは `aws:PrincipalTag/esoNamespace` などの条件で「このネームスペースの ExternalSecret だけがこの役割を使える」を強制します。`sts:TagSession` が必要です。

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

ストアを作れる人は誰でも、コントローラーが引き受けられる役割の名前を書けてしまう点も覚えておきます。`SecretStore` の作成権限をプラットフォームチームに絞るか、3.4 節のように `ClusterSecretStore` を `conditions` で制限し、セッションタグの条件も併用します。`sessionTagsPolicy: Custom` で `customSessionTags` を足せ、`sessionTags`・`transitiveTagKeys` で役割の連鎖を越えて保持するタグも指定できます。

### 4.4 IRSA と Pod Identity の比較

| 項目 | IRSA | EKS Pod Identity |
|---|---|---|
| 信頼主体 | クラスターの OIDC プロバイダー | `pods.eks.amazonaws.com` |
| 設定単位 | ServiceAccount アノテーション + IAM 信頼ポリシー | Pod Identity 関連付け（ネームスペース・SA・役割） |
| 資格情報の経路 | `AssumeRoleWithWebIdentity` | ノードエージェント → `AssumeRoleForPodIdentity` |
| Pod の要件 | SA トークンの投影（OIDC） | Pod Identity エージェント（ノード） |
| ESO 設定 | `auth.jwt.serviceAccountRef`（ClusterSecretStore は `namespace`） | `auth` なし、必要なら `role` + `sessionTagsPolicy` |
| ネームスペース別の役割 | SA ごとに別の役割を IRSA で直接紐付け可 | コントローラーは SA になりすませない → 子役割の連鎖 + セッションタグ条件 |
| ノード外・別クラスター | OIDC がある場所なら動く | EKS Pod Identity エージェントのあるノードのみ |

EKS で新規に設計するなら Pod Identity は設定が少なく、ノード単位のエージェントで動きます。ただし「ストアが任意の SA を指定する」ESO のパターンとは合わないので、チームごとの分離は 4.3 節の役割の連鎖で解きます。

## 5. 無停止ローテーションのパイプライン — Reloader、ファイルマウント、アプリのリロード

シークレットを正しく保存し正しく取り込んでも、**値が変わった瞬間に Pod がその値を使うこと**が最後の関門です。

### 5.1 環境変数とファイルマウント

Secret を Pod に入れる方法は 2 つあり、更新の挙動が違います。

| 注入方式 | Secret を変えたとき | アプリが新しい値を使う方法 |
|---|---|---|
| 環境変数（`env`、`envFrom`） | 実行中の Pod には**反映されない** | Pod を作り直す（ロールアウト） |
| ボリュームマウント | kubelet が追跡してボリュームを更新（結果整合） | アプリがファイルを読み直すか再起動 |
| `subPath` マウント | **自動更新されない** | ロールアウト |
| Vault Agent・CSI のサイドカー／ボリューム | ファイルが定期・イベントで更新 | アプリがファイルを監視 |

ボリュームマウントも即時ではありません。公式ドキュメントは、Secret の更新から Pod に新しいキーが投影されるまでの遅延が **kubelet の同期周期 + キャッシュ伝播の遅延**（キャッシュ方式に応じて watch 伝播、キャッシュ TTL、直接ポーリングは 0）になり得ると説明しています。kubelet の同期周期の既定は 1 分です。`subPath` でマウントすると自動更新の対象外になるため、更新が必要な Secret は `subPath` なしでディレクトリごとマウントし、アプリが `..data` シンボリックリンクの差し替えを追って読むようにします。

### 5.2 Reloader — 安定版は v1.4.25、v2 はベータ

Stakater Reloader は参照された Secret・ConfigMap が変わると、ワークロードの Pod テンプレートをパッチしてローリング再起動をかけます。2026 年 12 月時点の安定版は **`v1.4.25`**（11 月 20 日）、Helm チャートは **`2.2.21`**（11 月 23 日）です。リポジトリは v1 の `master` を機能凍結してセキュリティと重大なバグだけを直し、Operator SDK で書き直した **v2 はまだプレリリース**（`v2.0.0-beta.3`、11 月 20 日、チャート `3.0.0-beta.6`）です。本番に新しく入れるなら `v1.4.25` を固定し、v2 への移行は別に計画するのが安全です。チャート `2.2.21` には Pod テンプレートの除外アノテーションを尊重する修正（#1274）、モニターの `namespaceSelector` 修正（#1275）、`scoped` モードの `reloadOnCreate` 初期リスト処理（#1283）が入っています。

| アノテーション | 付ける場所 | 動作 |
|---|---|---|
| `reloader.stakater.com/auto: "true"` | ワークロード | 参照するすべての ConfigMap・Secret の変更で再起動 |
| `secret.reloader.stakater.com/auto: "true"` | ワークロード | 参照する Secret の変更だけに反応 |
| `secret.reloader.stakater.com/reload: "my-secret"` | ワークロード | 参照しなくても指定した Secret を監視 |
| `reloader.stakater.com/search: "true"` + `reloader.stakater.com/match: "true"` | ワークロード + Secret/ConfigMap | 両方付いたものだけ再起動（共有 Secret の誤発火を防ぐ） |
| `reloader.stakater.com/ignore: "true"` | Secret/ConfigMap | このリソースはどのワークロードも起こさない |
| `secretproviderclass.reloader.stakater.com/auto: "true"` | ワークロード | CSI の SecretProviderClass の変更で再起動 |
| `reloader.stakater.com/rollout-strategy: "restart"` | Argo Rollouts | テンプレートをパッチせず Pod 削除で再起動（ドリフト回避） |

Helm チャートで **`reloader.enableCSIIntegration: true`**（既定 `false`）を有効にすると、CSI マウントの Secret 変更も検知します。`auto` と `search` は併用できず `auto` が優先されます。`auto: "false"` はワークロード単位で再起動を止めます。

注意点もあります。Reloader は **Secret が変わるたびに**ロールアウトします。呼ぶたびに新しい値を作るジェネレーター（3.5 節）や、数分で変わる短命トークンの Secret に `auto: "true"` を付けるとロールアウトが暴走します。そうした Secret には `match: "true"` + `search: "true"`、`reload` の指定、`ignore` で範囲を狭め、`refreshInterval` 自体を伸ばすのがよいです。Argo CD と併用すると、Reloader が変えた Pod テンプレートが `OutOfSync` に見えることがあるので、`ignoreDifferences` でそのフィールドを無視するか、Argo Rollouts なら `rollout-strategy: "restart"` を検討します（[GitOps と Argo CD の実務設計](/ja/posts/gitops-argocd-production-design/)の第 4 章）。

### 5.3 アプリのリロード — Spring Boot 4 の場合

Pod が新しい Secret を受け取っても、アプリが起動時に読んだ値を使い続ければ意味がありません。Spring Boot 4 は環境変数も起動時に読み、ファイルで注入した値もアプリが読み直さなければそのままです。

- **Spring Cloud AWS の Secrets Manager リロード**を使うと、アプリが定期的に Secrets Manager を読み直し、値が変わったときだけ Bean を差し替えます（既定の確認周期は 1 分）。Spring Boot 4.x + Spring Cloud AWS 4.2.2 での 3 行の設定と 2 つの戦略の違いは [Spring で AWS Secrets Manager のシークレットを再起動なしで読み直す](/ja/posts/spring-aws-secrets-manager-reload/)にまとめました。
- DB のパスワードのようにコネクションプールが抱える値なら、Bean を差し替えても既存の接続は古いパスワードのままです。Pod のロールアウトで新しいプールを作るか、`maxLifetime` の間に新しい資格情報で接続し直すようにします。
- ロールアウト中の無停止を保つ条件は 3 つです。Readiness Probe が通るまでトラフィックを受けない、SIGTERM 後に処理中のリクエストを終えてから終了する、`maxUnavailable` と PDB で同時に落ちる Pod の数を制限する。Probe の既定値と失敗のしきい値は [Kubernetes Probe とリソース制限](/ja/posts/k8s-probes-and-resources-design/)、終了の順序と予算は [Graceful Shutdown の実務設計](/ja/posts/graceful-shutdown-design/)で確認できます。

### 5.4 ローテーションの順序 — 2 つの資格情報を重ねる

無停止ローテーションの核心は **新しい値が有効になってから古い値を破棄すること**です。DB ユーザー・パスワードや API キーのように、差し替えた瞬間に古い値が無効になる資格情報では、ストアで「新規発行（旧値は維持）→ 配信・ロールアウト → 旧値を使う人がいないことを確認 → 旧値を失効」という順序を作ります。

```mermaid
stateDiagram-v2
    state "Active 有効" as Active
    state "Grace 併存" as Grace
    state "Retired 失効" as Retired
    [*] --> Active: 新しい資格情報を発行
    Active --> Grace: ローテーション時期
    Grace --> Grace: 新 Pod Ready · 新値を使用
    Grace --> Retired: 旧値の Pod が 0
    Retired --> [*]: 旧資格情報を削除
```

ESO の `refreshInterval`、VSO の再調整、Vault Agent のリース更新が新しい値を作り、Reloader（またはファイルを監視するアプリ）が Pod を新しい値へ移します。流れをシーケンスで描くとこうです。

```mermaid
sequenceDiagram
  participant V as Vault · AWS Secrets Manager
  participant E as External Secrets Operator
  participant A as API サーバー · etcd
  participant R as Reloader
  participant P as Pod
  E->>V: refreshInterval ごとに読み取り
  V-->>E: 新しいシークレット値
  E->>A: Secret を更新
  A-->>R: watch イベント
  R->>A: Pod テンプレートに再起動時刻を記録
  A-->>P: RollingUpdate · 新 Pod 起動
  P->>P: Readiness 通過後にトラフィック
  Note over P: 環境変数でなくファイルマウントなら<br/>kubelet がボリュームを更新
```

古い値を失効させる時期は、最も長く残る消費者が決めます。ロールアウトが終わる前に起動した Pod、コネクションプールの `maxLifetime`、バッチ Job、キャッシュしたトークンの期限をすべて過ぎている必要があります。この待ち時間を「猶予ウィンドウ」として文書化し、その前に古い値を消しません。ロールアウトとローテーションの時間をメトリクス（ExternalSecret の `Ready` 状態、Reloader の再起動回数、401 と認証エラー率など）にすれば、猶予ウィンドウが足りているかをデータで判断できます。

## 6. セキュリティ・運用トラブルシューティング表とチェックリスト

### 6.1 よくある症状

| 症状 | 原因 | 対処 |
|---|---|---|
| etcd の Secret に `k8s:enc:` の接頭辞がない | `--encryption-provider-config` なし、または `identity` が先頭 | KMS v2 を先頭プロバイダーにして全 Secret を再保存 |
| KMS v2 の設定に `cachesize` を書いてエラー | v2 は `cachesize` 非対応 | 項目を消してメモリキャッシュに任せる |
| KEK を変えたのに古い鍵で書き続ける | `Status` ポーリング 1 分 + 最大 3 分の coast | 3+N+M 分待つ、または全 Secret を再保存 |
| `no matches for kind "ExternalSecret" in version "external-secrets.io/v1beta1"` | マニフェスト・GitOps 同期がまだ `v1beta1` | `apiVersion` を `external-secrets.io/v1` に変え `--dry-run=server` で検証 |
| Helm アップグレード失敗: `crds.unsafeServeV1Beta1 was removed in 3.0` | チャート値が残っている | クライアントを `v1` に移してから値を削除 |
| CRD 適用拒否: `status.storedVersions[0] ... "v1beta1"` | etcd に `v1beta1` 保存のオブジェクトが残る | 全オブジェクトを `v1` で `replace`、その後 `storedVersions` をパッチ。CRD 削除は禁止 |
| Helm リリースのアップグレード・削除ができない | 前回リビジョンのマニフェストに `v1beta1` オブジェクト | 2.x で `v1` に一度アップグレード、または Helm の手順でリリースマニフェストを更新 |
| アップグレード後に編集者が `SecretStore` を作れない | チャート 3.0 の RBAC 変更（#7463） | `platform-admin` 系の役割をバインドし、集約ラベルを確認 |
| `unable to create session: an IAM role must be associated with service account` | EKS Pod Identity と `serviceAccountRef` の組み合わせ | ストアから `auth` を外し、コントローラー SA の関連付け + `role` 連鎖を使う |
| セッションタグ付きの `AssumeRole` で `AccessDenied` | 信頼ポリシーに `sts:TagSession` または `PrincipalTag` 条件がない | 信頼ポリシーに `sts:TagSession` と `aws:PrincipalTag/esoNamespace` 条件を追加 |
| ローテーション後も Pod が古い値を使う | 環境変数注入、`subPath` マウント、kubelet の更新遅延、アプリが起動時の値を固定 | 環境変数でなくボリュームマウント、Reloader のロールアウト、アプリのファイル監視 |
| Secret が変わるたびにロールアウトが暴走 | ジェネレーター・短命 TTL の Secret + `auto: "true"` | `search` + `match`、`reload` 指定、`ignore`、`refreshInterval` の調整 |
| CSI マウントの値がローテーションされない | `enableSecretRotation` が無効（alpha）、キャッシュ時間未経過、プロバイダーが gRPC 非対応 | ローテーション有効化、`rotationPollInterval` と `SecretProviderClassPodStatus` を確認 |
| Sealed Secrets が手で直した Secret を戻す | v0.41 の自動修復（#2073） | 意図しなければ `--skip-recreate` を検討、ラベル・アノテーションの変更は対象外 |

### 6.2 実務チェックリスト 12 項目

- [ ] すべてのクラスターで `--encryption-provider-config` を確認し、先頭プロバイダーが `kms` v2 かを見る。`identity` が先頭なら KMS v2 に変え、全 Secret を再保存してから外す。
- [ ] KMS の KEK を少なくとも 90 日ごとにローテーションする。`--encryption-provider-config-automatic-reload=true`、プラグインの HA、`Status`・`key_id` の安定性、`timeout` 3 秒をまとめて点検する。
- [ ] 再保存後に `etcdctl` で接頭辞 `k8s:enc:kms:v2:` を確認し、鍵のバックアップと紛失時の影響（対象リソースが読めなくなる）を文書化する。
- [ ] Secret の RBAC を最小化する。人間への `get`・`watch`・`list` は例外だけ、**`list` は内容閲覧と同じで Pod 作成権限はそのネームスペースの Secret 読み取りと同じ**だとチームに共有する。etcd アクセス・バックアップ・監査（audit）ルールも同時に決める。
- [ ] シークレット配信パターンをサービスごとに決めて文書化する（Sealed Secrets・SOPS・ESO・VSO・CSI・Vault Agent）。GitOps リポジトリには参照と暗号文だけを置く。
- [ ] ESO を v3.0.0 に上げる。マニフェストとチャートに `external-secrets.io/v1beta1` の文字列が 0 件か、`storedVersions` が `v1` だけか、Helm 値 `crds.unsafeServeV1Beta1` がないかを確認する。
- [ ] ESO チャート 3.0 の RBAC 変更を反映する。`SecretStore`・`ClusterSecretStore`・ジェネレーターの管理を `platform-admin` 系の役割に分け、既存の ClusterRole 集約ラベルが新しい権限を引き継いでいないか確認する。
- [ ] `ClusterSecretStore` は `spec.conditions`（`namespaceSelector`・`namespaces`・`namespaceRegexes`）で許可ネームスペースを狭め、ストアの作成権限はプラットフォームチームだけに持たせる。
- [ ] EKS の認証境界を決める。Pod Identity ならコントローラー SA の関連付け + `spec.provider.aws.role` + `sessionTagsPolicy: Simple` + `sts:TagSession`・`PrincipalTag` の信頼条件、IRSA なら SA ごとの役割と `ClusterSecretStore` の `serviceAccountRef.namespace` を確認する。
- [ ] `ExternalSecret` の `refreshInterval`（0 なら定期同期なし）、既定の `creationPolicy: Owner`・`deletionPolicy: Retain`、ジェネレーターが呼ぶたびに新しい値を作る点を検討して値を決める。
- [ ] 無停止ローテーションを整える。更新が必要な値は環境変数・`subPath` でなくボリュームマウントで渡し、Reloader は `auto` または `search` + `match` で範囲を狭め、Readiness・preStop・PDB でロールアウト中の離脱を防ぎ、新規資格情報の発行 → 配信・ロールアウト → 猶予ウィンドウ → 旧値の失効の順を守る。
- [ ] Sealed Secrets は `v0.41.2` 以上に上げて CVE-2026-59341 が解決したか確認し、sealing key の更新（30 日）と実値のローテーションを**両方**運用する。Vault・OpenBao・VSO・CSI ドライバー・Reloader はバージョンを固定し、リリースと CVE を定期的に確認する。

---

シークレット管理は道具を 1 つ選ぶ問題ではなく、境界を層ごとに積む問題です。etcd の保存は KMS v2 で、アクセスは RBAC とネームスペースで、配信は ESO v3 や VSO のようなネイティブ Secret で、Pod への反映は Reloader とアプリのリロードで、入れ替えの順序は 2 つの資格情報の併存で解きます。そして 2026 年 12 月の変化 — ESO v3.0.0 の `v1beta1` 削除と RBAC 変更、Sealed Secrets の CVE-2026-59341 — が、いまバージョンを確認すべき理由です。コントローラーのイメージを署名と SBOM で検証する方法は [サプライチェーンセキュリティ：SBOM・cosign・SLSA の実務設計](/ja/posts/supply-chain-security-sbom-cosign-slsa-design/)に続きます。
