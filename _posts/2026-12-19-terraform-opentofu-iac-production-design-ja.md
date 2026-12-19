---
layout: post
title: "Terraform・OpenTofu IaC 実践設計 — S3 ネイティブ状態ロック、Ephemeral シークレット、状態暗号化、リファクタリングまで"
summary: "Terraform・OpenTofu の IaC 実践設計。S3 ネイティブ状態ロックと DynamoDB 移行、ephemeral・write-only シークレット、OpenTofu の状態暗号化と provider for_each、moved・import・removed のリファクタリングまで。"
image: /img/og/terraform-opentofu-iac-production-design-ja.png
image_alt: "Terraform・OpenTofu IaC 実践設計 — S3 ネイティブ状態ロック、Ephemeral シークレット、状態暗号化、リファクタリングまで"
category: 開発
lang: ja
ref: terraform-opentofu-iac-production-design
permalink: /ja/posts/terraform-opentofu-iac-production-design/
---

<dl class="facts">
  <div><dt>Terraform</dt><dd>1.17.3</dd></div>
  <div><dt>OpenTofu</dt><dd>1.13.12</dd></div>
  <div><dt>S3 ロック</dt><dd>GA</dd></div>
  <div><dt>暗号化</dt><dd>AES-GCM</dd></div>
</dl>

## IaC では、状態ファイルが二つ目のデータベースになる

Terraform や OpenTofu でインフラを管理すると、`terraform.tfstate` という JSON ファイルこそが本当の資産になります。どのリソースがどの ID で存在するか、どんな依存関係があるか、リソースに渡した属性値は何かが、すべてこのファイルに入っています。問題は、その属性値の中にデータベースのパスワード、API キー、秘密鍵が平文で混ざっていることです。状態ファイルを一つ読めるだけで、インフラの半分が読めるということです。

2026 年 12 月時点の最新版は Terraform **v1.17.3**(2026-12-02、1.17.0 は 2026-10-21)、OpenTofu **v1.13.12**(2026-12-17、1.13.0 は 2026-09-30)です。OpenTofu 1.13.x は 2027-08-01 まで、1.12.x は 2027-02-01 までサポートされ、1.11 は 2026-08-01 にサポートが終了しました。Terraform 1.17 ではポリシーエンジンが GA になり、`-minimal-refresh` と `required_providers` での変数・ローカル値の利用が加わりました。OpenTofu 1.13 は計画段階の unknown 値を減らす関数群と、リントの実験機能を出しています。

この記事はバージョン紹介ではなく、本番の IaC リポジトリですぐに手を入れる五つのテーマを扱います。

1. S3 ネイティブ状態ロック(`use_lockfile`)と DynamoDB からの無停止移行
2. `ephemeral` 値と write-only 属性(`*_wo`)でシークレットを state・plan の外へ出す方法
3. OpenTofu 固有の機能である状態・plan 暗号化(`encryption` ブロック)と provider `for_each`
4. `moved`・`import`・`removed` ブロックと `-refresh-only` による宣言的リファクタリング・drift 管理
5. state の境界設計、バージョン固定、ロール分離、CI/CD のチェックリスト

コンテナイメージのビルドと配信パイプラインは [Spring Boot Docker イメージ最適化の実践](/ja/posts/spring-boot-docker-image-optimization/)、デプロイ資格情報は [GitHub Actions CI/CD 実践設計](/ja/posts/github-actions-cicd-security-optimization/) に続きます。

## 1. S3 ネイティブ状態ロック — DynamoDB を外す

### 1.1 状態ファイルはロックなしで同時に書いてはいけない

`terraform plan` と `apply` は state を読み、メモリで計算し、書き戻します。二つの実行が同じ state を同時に読むと、後から書いた側が先に書いたリソース記録を上書きします。そのため Terraform はずっと、DynamoDB テーブルの `LockID`(パーティションキー、文字列)項目でロックをかけてきました。状態の保存先は S3、ロックの保存先は DynamoDB という、管理対象が二つに分かれた構成です。

Terraform **1.10**(2024-11-27)が S3 バックエンドに実験的な `use_lockfile` を追加し、**1.11.0**(2025-02-27)で GA に上がったことで `dynamodb_table` と `dynamodb_endpoint` が deprecated になりました。OpenTofu も **1.10** で `use_lockfile` を取り入れ、S3 の条件付き書き込み(`If-None-Match` ヘッダー)でロックオブジェクトを作ります。

仕組みは単純です。state オブジェクトと同じ場所の `<key>.tflock` に、条件付き PUT でロックオブジェクトを作ります。すでにロックオブジェクトがあれば S3 は `412 Precondition Failed` を返し、Terraform はロック情報を出力して止まります。処理が終わるとロックオブジェクトを DELETE します。DynamoDB テーブル、キャパシティモード、IAM 権限が一つにまとまるわけです。

```hcl
terraform {
  backend "s3" {
    bucket       = "acme-tfstate-prod"
    key          = "app/terraform.tfstate"
    region       = "ap-northeast-2"
    use_lockfile = true
    encrypt      = true
    kms_key_id   = "arn:aws:kms:ap-northeast-2:111122223333:key/00000000-0000-0000-0000-000000000000"
  }
}
```

- **バケットのバージョニングは有効にしておきます。** state オブジェクトを誤って上書き・削除したときに、前のバージョンに戻す最後の手段になります。
- **SSE-KMS も併用します。** `encrypt = true` と `kms_key_id` を指定すると保存時に暗号化されます。ただしこれは保存されたバイト列に対する暗号化で、読む権限を持つ人には state がそのまま見えます。この限界は 3 節の OpenTofu 状態暗号化と、2 節の ephemeral 値で扱います。
- **`-lock-timeout=5m`** のように待ち時間を付けると、同時実行が来ても即座に失敗せず、ロックが解放されるのを待ちます。CI で plan と apply が重なりうるパイプラインに有効です。
- **ロックが残っているとき**は、エラーメッセージに出た Lock ID を確認し、実行中の処理がないことを確かめてから `terraform force-unlock <LOCK_ID>` で解除します。他人のロックを強制的に外すのは最後の手段です。
- **バージョニングが有効なバケット**では、ロックオブジェクトの作成・削除のたびに新しいバージョンが積み上がります。OpenTofu のドキュメントは、ロックオブジェクトの古いバージョンを整理する S3 ライフサイクルルールを勧めています。

### 1.2 ロックファイルと state ファイルの IAM 権限を分ける

`use_lockfile = true` で必要な権限はオブジェクトごとに異なります。state ファイル自体は消さないので `s3:DeleteObject` は不要ですが、ロックファイルは処理の終わりに消すので `s3:DeleteObject` が必要です。

| オブジェクト | 必要な S3 アクション |
|---|---|
| バケット(`s3:prefix` 条件) | `s3:ListBucket` |
| state `<key>` | `s3:GetObject`、`s3:PutObject` |
| ロック `<key>.tflock` | `s3:GetObject`、`s3:PutObject`、`s3:DeleteObject` |

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::acme-tfstate-prod",
      "Condition": { "StringEquals": { "s3:prefix": "app/" } }
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject"],
      "Resource": "arn:aws:s3:::acme-tfstate-prod/app/terraform.tfstate"
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::acme-tfstate-prod/app/terraform.tfstate.tflock"
    }
  ]
}
```

ポイントは、state のパスとロックのパスを別々の Statement に分けることです。state のパスにまで `s3:DeleteObject` を許可すると、うっかりミスやスクリプトのバグ一つで状態ファイルを消せてしまいます。ワークスペースを使うと state のパスは `env:/<workspace>/<key>` の形で増えるので、`env:/*/app/terraform.tfstate` と `.tflock` のパスも合わせて入れます。

### 1.3 DynamoDB からの無停止移行

すでに DynamoDB ロックを使っているリポジトリなら、一気に切り替えず、二つのロックを同時に有効にする期間を置きます。Terraform 1.11 も OpenTofu 1.10 も、`use_lockfile = true` と `dynamodb_table` を同時に指定する移行経路を用意しています。バックエンド設定を変えたら `terraform init -reconfigure`(または `tofu init -reconfigure`)でバックエンドを初期化し直します。

```hcl
terraform {
  backend "s3" {
    bucket         = "acme-tfstate-prod"
    key            = "app/terraform.tfstate"
    region         = "ap-northeast-2"
    use_lockfile   = true
    dynamodb_table = "acme-tfstate-lock" # 移行期間だけ残す
  }
}
```

```mermaid
sequenceDiagram
  participant CI as CI runner
  participant TF as Terraform or OpenTofu
  participant S3 as S3 backend
  CI->>TF: terraform plan
  TF->>S3: PUT app/terraform.tfstate.tflock
  alt ロックファイルなし
    S3-->>TF: 200 Created
    TF->>TF: 計画を計算
    TF->>S3: PUT app/terraform.tfstate
    TF->>S3: DELETE app/terraform.tfstate.tflock
  else ロックファイルあり
    S3-->>TF: 412 Precondition Failed
    TF->>TF: lock-timeout まで待機し Lock Info を出力
  end
```

- **移行期間**は、二つのロックのどちらか一方でも取られていればロックを取得できません。OpenTofu のドキュメントは、S3 ロックを先に試し、続けて DynamoDB ロックを取得し、両方成功して初めてロック取得とみなすと説明しています。古いランナーが DynamoDB だけを見ていても同時実行が防がれる理由です。
- **外す時期**は、すべてのランナーとブランチ環境が 1.11(Terraform)または 1.10(OpenTofu)以上に上がった後です。`dynamodb_table` を消して再度 `init -reconfigure` し、数日問題がなければそのとき DynamoDB テーブルを削除します。
- **一度に切り替えるのは危険です。** `dynamodb_table` を外して `use_lockfile` だけにすると、まだ古い設定を使う CI ジョブや同僚のローカルが DynamoDB でロックを取る間に、新しい設定が S3 でロックを取り、同じ state への同時アクセスが生まれます。

## 2. シークレットを state から外す — ephemeral 値と write-only 属性

### 2.1 `sensitive = true` は伏せるだけで消さない

変数や出力に `sensitive = true` を付けると、CLI の出力では値が `(sensitive value)` に伏せられます。しかし Terraform のドキュメントが直接述べているとおり、機密変数の値は依然として state に保存されます。state を開けば `password` がそのまま入っており、plan ファイルにも残ります。state バケットを読める人、plan を CI ログに流すスクリプト、ローカルの `terraform.tfstate.backup` が、どれも露出経路です。

シークレットを state に届かせない手段は、あと二つあります。

| 手段 | state・plan への保存 | CLI 出力 | 使える場所 |
|---|---|---|---|
| `sensitive = true` | 平文で保存 | 伏せる | どこでも |
| `ephemeral` | 保存しない | 伏せる・参照制限 | ephemeral リソース・変数・出力、local、provider、provisioner、connection、write-only 属性 |
| write-only `*_wo` | 保存しない(バージョンのみ) | 伏せる | `*_wo` を宣言したリソース属性 |

### 2.2 Ephemeral 値 — Terraform 1.10

Terraform **1.10**(2024-11-27)は `ephemeral` という概念を導入しました。データソースに似ているがフェーズごとに読み直され state に保存されない ephemeral リソースと、ephemeral な入力変数・出力です。ephemeral 値はメモリにだけ存在し、plan ファイルにも state ファイルにも記録されません。

ephemeral 値はどこにでも置けるわけではありません。Terraform のドキュメントが挙げる文脈は、ephemeral リソースの引数、ephemeral 変数・出力、`locals`、provider 設定、provisioner、リソースの `connection` ブロック、そして write-only 属性です。通常のリソースの通常の属性に置くと plan でエラーになります。通常の値が必要な場面(たとえば `count` の条件)では、ephemeral 値を `null` に置き換える `ephemeralasnull()` 関数を使います。

```hcl
variable "db_password" {
  type      = string
  ephemeral = true
}

ephemeral "aws_secretsmanager_secret_version" "db" {
  secret_id = aws_secretsmanager_secret.db.id
}

resource "aws_db_instance" "main" {
  identifier          = "app-prod"
  engine              = "postgres"
  instance_class      = "db.r7g.large"
  username            = "app"
  password_wo         = ephemeral.aws_secretsmanager_secret_version.db.secret_string
  password_wo_version = 1
  skip_final_snapshot = true
}
```

### 2.3 Write-only 属性 — Terraform 1.11

Terraform **1.11**(2025-02-27)は、管理リソースに write-only 属性(`*_wo`)を追加しました。provider がリソースを作成・更新するときに値を受け取って使い、Terraform はその値を plan・state に保存せずに捨てます。write-only 属性は ephemeral 値も通常の値も受け取れます。

ここに落とし穴があります。state に値を保存しないので、Terraform は write-only 属性が変わったことを知れず、plan に差分も作れません。そこで provider は対になるバージョン引数(`*_wo_version`)を用意し、ユーザーは値を変えるときにその数字を上げてローテーションを伝えます。

```hcl
ephemeral "random_password" "db_password" {
  length = 24
}

resource "aws_secretsmanager_secret_version" "db_password" {
  secret_id                = aws_secretsmanager_secret.db.id
  secret_string_wo         = ephemeral.random_password.db_password.result
  secret_string_wo_version = 1 # パスワードを変えるときは 2、3 に上げる
}
```

- AWS provider **5.88.0** から `aws_db_instance.password_wo`、`aws_secretsmanager_secret_version.secret_string_wo`、`aws_rds_cluster.master_password_wo`、`aws_ssm_parameter.value_wo` などがサポートされています。どの属性が write-only かは Terraform Registry のリソースページで確認します。
- 値が state にないので、provider は毎回の処理で write-only 値を受け取ります。バージョン引数を上げなければローテーションは起きず、上げれば実際にパスワードが変わります。
- すでに平文の `password` 属性が state に残っている場合は、`password_wo` に移したうえで、古い値が残っている state バックアップとバケットのバージョンを整理します。属性名を変えるだけでは、すでに記録された値は消えません。

```mermaid
sequenceDiagram
  participant CI as CI runner with OIDC
  participant TF as Terraform
  participant SM as Secrets Manager
  participant AWS as AWS API
  CI->>TF: terraform apply
  TF->>SM: ephemeral リソースでシークレットを読む
  SM-->>TF: 平文値はメモリにのみ保持
  TF->>AWS: password_wo を渡す
  AWS-->>TF: リソース作成完了
  TF->>TF: state と plan には *_wo_version だけ記録
  Note over TF,AWS: シークレットは state、plan、CLI 出力に残らない
```

### 2.4 OpenTofu 1.11 の ephemeral・write-only

OpenTofu は **1.11.0**(2025-12-09)で ephemeral リソースと write-only 属性を取り入れました。属性名は provider によって少し異なります。たとえば Kubernetes provider の Secret リソースは `data_wo` と `data_wo_revision` を使います。同じリリースで、`lifecycle` ブロックに `enabled = false` を書いてリソースを条件付きで止める `enabled` メタ引数も追加されました。

OpenTofu 1.11 でもう一つ変わった点があります。ephemeral 変数の値は plan ファイルに保存できないため、保存済み plan ファイルを `tofu apply planfile` で実行するときに `-var` と `-var-file` で ephemeral 変数の値を再度渡せるようになりました。このとき通常の変数に plan 時点と違う値を渡すとエラーになるので、CI では plan と apply の間で `TF_VAR_` 環境変数が一致しているか確かめます。

- provider が ephemeral リソースと write-only 属性を実際に宣言しているか、リリースノートと registry のドキュメントで確認します。provider を上げないと属性自体がありません。
- OpenTofu 1.11 は `terraform` ではなく `tofu` コマンドを使いますが、HCL と `.tf` ファイルはそのまま読みます。二つのツールを混ぜて使うチームは、lock ファイル(`.terraform.lock.hcl`)と provider registry の既定ホストがツールごとに違う点を覚えておきます。

## 3. OpenTofu 固有の機能 — 状態暗号化と provider for_each

### 3.1 状態・plan 暗号化 — `encryption` ブロック

Terraform には state ファイルの中身をクライアント側で暗号化する機能がありません。S3 の SSE-KMS はストレージレベルの暗号化なので、state バケットを読める主体には平文で見え、ローカルの plan ファイルやバックアップはそもそも平文です。OpenTofu は **1.7** から `encryption` ブロック(または `TF_ENCRYPTION` 環境変数)で state と plan をクライアント側で暗号化します。

構造は key provider と method の二段階です。key provider がデータ暗号化鍵を作り(または KMS 鍵で包み)、`method "aes_gcm"` がその鍵で state と plan を暗号化します。`state`、`plan`、`remote_state_data_sources` ブロックがそれぞれどの method を使うかを決めます。環境変数とコードの両方がある場合は環境変数が優先され、マージされます。

```hcl
terraform {
  encryption {
    key_provider "aws_kms" "state" {
      kms_key_id               = "arn:aws:kms:ap-northeast-2:111122223333:key/11111111-1111-1111-1111-111111111111"
      region                   = "ap-northeast-2"
      key_spec                 = "AES_256"
      encrypted_metadata_alias = "app-prod-state"
      encryption_context = {
        Environment = "prod"
        Application = "app"
      }
    }

    method "aes_gcm" "state" {
      keys = key_provider.aws_kms.state
    }

    state {
      method   = method.aes_gcm.state
      enforced = true
    }

    plan {
      method   = method.aes_gcm.state
      enforced = true
    }

    remote_state_data_sources {
      default {
        method = method.aes_gcm.state
      }
    }
  }
}
```

- **key provider の種類** — `pbkdf2`(パスフレーズ 16 文字以上、反復 200,000 以上で既定 600,000、鍵長は既定 32 バイト)、`aws_kms`、`gcp_kms`、`azure_vault`、`openbao`(Vault 1.14 互換の transit)、`external`(自作プログラム)があります。
- **KMS 系は state・plan ごとに新しいデータ鍵を作る。** OpenTofu のドキュメントは state ファイルごとに別の KMS 鍵を使うことを勧めています。state 同士が暗号学的に分離され、KMS のアクセス制御でファイル単位の権限をかけられます。
- **aes_gcm の鍵長は 16・24・32 バイト**です。AES-GCM は同じ鍵で暗号化したデータ量が上限(「鍵の飽和」)に近づくと安全性が落ちるので、KMS 鍵の自動ローテーションを有効にするか、`pbkdf2`・KMS の構成に `fallback` ロールオーバーを用意します。
- **`enforced = true`** は、`TF_ENCRYPTION` がなくコード設定も外れているときに平文で書かれるのを防ぐ安全装置です。CI だけが環境変数で鍵を渡す構成なら必ず付けます。
- **`remote_state_data_sources`** は、他のプロジェクトの state を `terraform_remote_state` データソースで読むときの復号方法を決めます。`default` またはデータソース名ごとに method を指定できます。
- **暗号化が防げないもの** — データの消失、古い state・plan を再び持ち込むリプレイ攻撃、そして `tofu` コマンドを実行する人のアクセスです。多くの人が state に触れる必要があるなら、OpenTofu のドキュメントも勧めるとおり本番の plan・apply を CI で実行します。

#### 鍵の名前を変える、鍵をローテーションするとき

暗号化された state にはデータと一緒にメタデータが保存され、その中に key provider と method の名前が入ります。暗号化を有効にした後に key provider の名前を変えると復号に失敗します。二つの方法で避けます。

1. **`encrypted_metadata_alias`**(OpenTofu 1.9+) — key provider に固定の別名を付け、設定名とは別に保存します。上の例の `"app-prod-state"` がその役割です。二つのプロジェクトが同じ state を読むとき、key provider の名前が違ってもこの別名が同じなら復号できます。
2. **`fallback` ブロック** — 新しい method を主に置き、古い method を `fallback` に書きます。OpenTofu は新しい method で読めなければ fallback で読み直し、保存時は常に新しい method を使います。

```hcl
state {
  method = method.aes_gcm.new_method
  fallback {
    method = method.aes_gcm.old_method
  }
}
```

#### 平文 state から暗号化へ移行する

平文 state があるリポジトリで `encryption` ブロックだけを有効にすると、OpenTofu は平文 state を読むのを拒否します。改ざんされた平文を読まないための保護です。移行の手順は次のとおりです。

1. state ファイルと鍵を先にバックアップし、復旧手順を確認します。
2. `method "unencrypted" "migrate" {}` を追加し、`state` ブロックの method を新しい `aes_gcm` method にしつつ `fallback { method = method.unencrypted.migrate }` を入れます。
3. `tofu apply` を実行すると state が暗号化されて書き直されます。OpenTofu 1.9 からはリソースの変更がなくても暗号化設定の変更が自動適用されます。
4. `fallback` ブロックを外し、`enforced = true` を付けます。`plan` ブロックも同じ順序で移します。

戻すときは逆に、元の method を `fallback` に置き、主 method を `method.unencrypted.migrate` にして `tofu apply` します。移行が終わる前は元の method 設定を消してはいけません。

```mermaid
flowchart TD
  A["tofu plan / apply"] --> M["method aes_gcm"]
  K1["key_provider aws_kms"] --> M
  K2["key_provider pbkdf2"] --> M
  K3["key_provider openbao"] --> M
  M --> ST["state ファイルを暗号化"]
  M --> PL["plan ファイルを暗号化"]
  M --> RS["remote_state_data_sources"]
  ST --> F{"新しい method で復号できるか"}
  F -->|"はい"| OK["読み取り成功、保存は新しい method"]
  F -->|"いいえ"| FB["fallback method で再試行"]
  FB --> OK
```

### 3.2 Provider `for_each` — OpenTofu 1.9+、Terraform にはない

リージョンごとに同じインフラを配るには、以前は `provider "aws"` ブロックをリージョンの数だけ alias で複製するか、ルートモジュールをリージョン別に分ける必要がありました。OpenTofu **1.9.0**(2025-01-09)は alias 付き provider 設定に `for_each` を許し、この重複をなくしました。Terraform には 2026 年 12 月時点で同等の機能がありません。Terraform 1.17 が `required_providers` の中で `const = true` の変数とローカル値を使えるようにしたこと(#39153)は provider のバージョンや source の話で、provider インスタンスの反復ではありません。

```hcl
variable "regions" {
  type    = set(string)
  default = ["ap-northeast-2", "us-east-1"]
}

variable "disabled_regions" {
  type    = set(string)
  default = []
}

provider "aws" {
  alias    = "by_region"
  for_each = var.regions
  region   = each.value
}

module "deploy" {
  source    = "./deploy"
  for_each  = setsubtract(var.regions, var.disabled_regions)
  providers = { aws = aws.by_region[each.key] }
}
```

- **alias 必須** — 既定の provider 設定はちょうど一つでなければならないので、`for_each` は alias 付き設定にしか付けられません。
- **静的な値のみ** — `for_each` には変数やローカル値のように静的に分かる値だけが来ます。データソースやリソース属性に依存する式はまだ使えません。
- **provider 参照は静的、インスタンスキーだけ動的** — リソースでは `provider = aws.by_region[each.key]` のように書きます。同じ provider 設定ブロックの下でインスタンスごとに別のリソースインスタンスを紐づけられます。
- **`disabled_regions` で解除する** — provider インスタンスはリソースを destroy するときにも必要です。リソースの `for_each` と provider の `for_each` が同じ集合だと、リージョンを外した瞬間に provider も消え、destroy ができなくなります。そこでリソース側の `for_each` は `setsubtract(var.regions, var.disabled_regions)` のように provider より一段遅れて縮めます。リージョンをやめるときは、先に `disabled_regions` に追加してリソースを消し、次のラウンドで `regions` から外します。OpenTofu はリソースの `for_each` が provider の `for_each` と完全に一致すると警告します。
- **モジュールには個別の provider だけ** — provider 集合をまとめてモジュールに渡す機能はまだありません。`providers` マップでインスタンスを一つずつ渡します。

## 4. 宣言的リファクタリングと drift — moved、import、removed、refresh-only

### 4.1 `moved` — 名前を変えても destroy しない

リソース名を変えたりモジュールの中へ移したりすると、Terraform は既存のリソースを消して新しく作ろうとします。`moved` ブロック(Terraform **1.1**+)は、古いアドレスから新しいアドレスへ state を移せと宣言します。plan には `has moved to` だけが出て、destroy が 0 件なら正常です。

```hcl
moved {
  from = aws_s3_bucket.bucket
  to   = aws_s3_bucket.exports
}

moved {
  from = aws_instance.web[0]
  to   = aws_instance.web["api"]
}

moved {
  from = module.db
  to   = module.orders_db
}
```

- モジュールの抽出(`aws_db_instance.orders` → `module.db.aws_db_instance.orders`)、モジュール呼び出しの名前変更、`count` から `for_each` への切り替えまで、同じブロックで扱えます。
- `moved` ブロックは連鎖します。`a → b`、`b → c` があれば、state の `a` は `c` として解釈されます。
- **共有モジュールでは長く残します。** 他のチームが使うモジュールで `moved` を先に消すと、まだ適用していない利用者はアップグレードした瞬間に destroy と recreate を迎えます。ルートモジュールでは全環境に適用してから消してもかまいません。
- `from` がまだ設定に残っているとエラーになります。リソースタイプ自体を変える移動は provider が許す組み合わせだけなので、ふつうは `removed` と `import` の組み合わせになります。

### 4.2 `import` — 既存リソースを宣言的に取り込む

コンソールで作ったバケットや別のツールが作ったリソースを state に取り込む手段は、長らく `terraform import` だけでした。**1.5** で追加された `import` ブロックは、それを設定ファイルに移し、plan・apply と同じレビューの流れに載せます。すでに state にあるリソースはスキップされるので、何度実行しても結果は同じです。

```hcl
import {
  to = aws_s3_bucket.exports
  id = "orders-exports-prod"
}

resource "aws_s3_bucket" "exports" {
  bucket = "orders-exports-prod"
}
```

- `terraform plan -generate-config-out=generated.tf` で import 対象の `resource` ブロックの下書きを得られます。生成されたファイルには provider が返した既定値や計算値まで入っているので、リテラルを参照に変え、不要な属性を削り、plan が import だけを見せて変更 0 件になるまで合わせ込みます。
- **1.7** から `import` ブロックに `for_each` が使えるので、似たリソースを複数まとめて取り込めます。
- `import` ブロックはルートモジュールにだけ置けます。
- plan に replacement が見えるなら、設定がまだ実際のリソースを正確に表せていません。そのまま apply してはいけません。

### 4.3 `removed` — 破壊せず管理だけを外す

S3 バケットを別チームに引き渡すときや、リソースを Terraform の外に出すとき、以前は `terraform state rm` を使いました。このコマンドはレビューなしで state をすぐ書き換えます。**1.7** の `removed` ブロックは同じことを設定として宣言し、plan で先に見せます。

```hcl
removed {
  from = aws_s3_bucket.legacy_reports

  lifecycle {
    destroy = false
  }
}
```

- `lifecycle.destroy` を省くか `true` にすると、state から外すと同時に実際のリソースも破壊します。リソースブロックを消すのと同じですが、意図が明示されます。管理だけを外すなら `destroy = false` です。
- `from` にはインスタンスキー(`[0]` のようなもの)を使えません。`for_each` インスタンスの一つだけを外す用途には使えず、リソース全体に適用されます。
- リソースブロックからそのリソースを指す参照を消す必要があります。`terraform validate` で残った参照を見つけられます。
- state を二つに分けるときはこの順序を守ります。新しい設定に `import` を入れて plan で確認だけし、古い設定に `removed`(`destroy = false`)を入れて先に apply します。次に新しい設定を apply して取り込みます。二つの state が同じリソースを同時に管理する区間を作らないのが肝心です。

### 4.4 drift は `plan -refresh-only` で確認する

コンソールで誰かがセキュリティグループを変えたりタグを外したりすると、state と実際のインフラがずれます。`terraform refresh` はこの差分をレビューなしで state に上書きします。代わりに `terraform plan -refresh-only` で実際のインフラを基準にした変更を先に見て、意図した変更なら `terraform apply -refresh-only` で受け入れます。

- **`plan -refresh-only`** は state を実際の値に合わせたときに何が変わるかを plan で見せます。plan に出た値がコンソールでの変更なら、コードに反映するか元に戻すかを決めます。
- **Terraform 1.17 の `-minimal-refresh`** は変更が予定されているリソースだけを refresh します。大きな state で plan を速くしたいときに使います。全体の drift を見る `-refresh-only` とは目的が違います。
- **drift 検出の自動化** — CI で定期的に `plan -refresh-only -detailed-exitcode` を回すと、差分があるとき終了コード 2 で知らせてくれます。コンソールで誰が何を変えたかをコードレビューで捕まえる用途です。

```mermaid
flowchart TD
  A["state の変更が必要"] --> B{"何をしたいか"}
  B -->|"名前・モジュールパス変更"| C["moved ブロック"]
  B -->|"既存リソースの取り込み"| D["import ブロック"]
  B -->|"管理だけ外す"| E["removed + destroy = false"]
  B -->|"実際に廃棄"| F["リソースブロック削除または removed"]
  B -->|"実際の値と比較"| G["plan -refresh-only"]
  C --> H["plan で has moved、destroy 0 を確認"]
  D --> I["plan で import、変更 0 を確認"]
  E --> J["plan で will not be destroyed を確認"]
```

## 5. モジュール・state の境界、CI/CD、チェックリスト

### 5.1 state を分ける基準

すべてのリソースを一つの state に入れると、あらゆる変更が同じロックを取り、同じ blast radius の計画になります。実務では環境とレイヤーで分けます。

| レイヤー | リソース例 | 変更頻度 | アクセス |
|---|---|---|---|
| bootstrap | state バケット、KMS 鍵、OIDC 信頼 | ほぼなし | プラットフォーム |
| network | VPC、サブネット、ルート、ファイアウォール | 低 | ネットワーク |
| data | RDS、ElastiCache、S3 | 低 | DBA・セキュリティ |
| app | ECS・EKS、ALB、IAM ロール | 高 | アプリチーム |

- **環境ごとに別の state**(dev、staging、prod)を置き、アカウントやバケットを分けます。prod の state バケットには prod のデプロイロールだけがアクセスします。
- **レイヤー間の値は `terraform_remote_state` か SSM Parameter・Secrets Manager で渡します。** 他のレイヤーの state を直接編集しません。
- **小さいレイヤーほど変わりやすいリソースを置きます。** plan 時間とロック待ちが減り、アプリのデプロイ中にネットワーク state をロックする事故がなくなります。

### 5.2 バージョン固定とロール分離

```hcl
terraform {
  required_version = ">= 1.11.0, < 2.0.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}
```

- **`required_version` でツールのバージョンを固定します。** `use_lockfile`(Terraform 1.11 GA、OpenTofu 1.10)や write-only 属性(Terraform 1.11、OpenTofu 1.11)を使うには、そのバージョン以上が前提です。OpenTofu に移るチームは `required_version` の制約が Terraform のバージョン制約と衝突しないか確認します。
- **provider のバージョンは `~>` でマイナー範囲を固定**し、lock ファイルをコミットします。`init -upgrade` は意図した PR でだけ回します。
- **state バケットのロールとデプロイのロールを分けます。** バックエンドの `assume_role` は state バケットの読み書き・ロック権限だけを持ち、provider の `assume_role` は実際のワークロードをデプロイするロールです。

```hcl
terraform {
  backend "s3" {
    bucket       = "acme-tfstate-prod"
    key          = "app/prod/terraform.tfstate"
    region       = "ap-northeast-2"
    use_lockfile = true
    assume_role {
      role_arn = "arn:aws:iam::111122223333:role/tfstate-access"
    }
  }
}

provider "aws" {
  region = "ap-northeast-2"
  assume_role {
    role_arn = "arn:aws:iam::111122223333:role/app-prod-deploy"
  }
}
```

### 5.3 CI/CD につなぐ

- **PR では plan まで、apply は main でだけ。** plan の結果を人が確認した後、main の apply が保存済みの plan を実行します。保存された plan にはシークレットが含まれうるので(ephemeral・write-only でない値)、アーティファクトのアクセスを絞るか OpenTofu の plan 暗号化を併用します。
- **OIDC で短期資格情報を受け取ります。** 長期の AWS アクセスキーをリポジトリのシークレットに置きません。GitHub Actions で OIDC の信頼ポリシーと不変 subject クレームを扱う方法は [GitHub Actions CI/CD 実践設計](/ja/posts/github-actions-cicd-security-optimization/) にまとめました。
- **同時実行を直列化します。** CI の並行性グループで同じ環境の apply を一つだけ回し、`-lock-timeout=5m` でロック待ちを設けます。ロックファイルは CI でなく人がローカルで実行するときも守ってくれます。
- **検証の順序を固定します。** `terraform fmt -check -recursive`、`terraform validate`、`terraform plan` の順に回せば、フォーマット・構文・計画の誤りを PR で止められます。`tofu` もコマンド名が違うだけで同じです。
- **シークレットのライフサイクルを分けます。** Terraform はリソースを作るときに必要な初期パスワードを write-only 属性で渡し、アプリが実行時にシークレットを読み直す側は [Spring AWS Secrets Manager を再起動なしで再読み込み](/ja/posts/spring-aws-secrets-manager-reload/) で扱っています。
- **インフラ変更とデプロイを分けます。** インフラを先に立ち上げ、アプリの配信は [フィーチャーフラグと段階的デプロイ実践設計](/ja/posts/feature-flags-progressive-delivery-design/) のカナリア・ブルーグリーンで制御すれば、IaC の plan のリスクとリリースのリスクを別に見られます。
- **ゲートウェイ・ルーティング**は [Kubernetes Gateway API 実践設計](/ja/posts/kubernetes-gateway-api-design/)、**テナントごとのインフラ分離**は [マルチテナンシー実践設計](/ja/posts/multitenancy-architecture-design/)、**DB スキーマ変更**は [無停止スキーママイグレーションの実践](/ja/posts/zero-downtime-schema-migration/)、**リソース入れ替え時の無停止終了**は [Graceful Shutdown 実践設計](/ja/posts/graceful-shutdown-design/) につながります。

### 5.4 導入前チェックリスト

- **S3 ロックを有効にする** — `use_lockfile = true`、バケットのバージョニング、SSE-KMS(`encrypt = true` + `kms_key_id`)、`s3:DeleteObject` は `.tflock` のパスにだけ。DynamoDB は二つのロックを同時に有効にする移行期間を経て、全ランナーが 1.11(Terraform)・1.10(OpenTofu)以上になってから外します。
- **IAM をオブジェクトごとに分ける** — バケット `s3:ListBucket`(prefix 条件)、state `GetObject`・`PutObject`、`.tflock` `GetObject`・`PutObject`・`DeleteObject`。state に `DeleteObject` は与えません。
- **シークレットを state の外へ出す** — `sensitive = true` は伏せるだけと理解し、provider が対応するなら `ephemeral` 値と `*_wo` 属性に移します。`*_wo_version` を上げないとローテーションが起きないことを手順書に書きます。
- **OpenTofu なら状態暗号化を有効にする** — `key_provider`(できれば state ごとに別の KMS 鍵)+ `method "aes_gcm"`、`state`・`plan` に `enforced = true`、名前変更に備えて `encrypted_metadata_alias`。平文からの移行では `unencrypted` メソッドを fallback に置き、先にバックアップを取ります。
- **リファクタリングは plan で確認する** — `moved` は destroy 0 件、`import` は変更 0 件、`removed`(`destroy = false`)は「will not be destroyed」を plan で確かめます。`state mv`・`state rm`・`terraform refresh` は緊急時以外使いません。
- **state の境界を決める** — 環境 × レイヤー(bootstrap・network・data・app)に分け、レイヤー間の参照は `terraform_remote_state` かパラメータストアだけで行います。
- **バージョンとロールを固定する** — `required_version`、provider の `~>` 制約、lock ファイルのコミット、バックエンドの `assume_role` と provider の `assume_role` の分離。
- **CI で自動チェックする** — PR で `fmt -check`・`validate`・`plan`、main で apply、並行性グループと `-lock-timeout`、定期的な `plan -refresh-only` による drift 検知。

IaC の事故は、plan の緑の行からではなく **state に何が残っているか** から始まることがほとんどです。ロックは同時実行を防ぎ、ephemeral・write-only はシークレットを state の外へ出し、OpenTofu の暗号化は残った state をもう一重包みます。リファクタリングは `moved`・`import`・`removed` で plan の中で確認し、drift は `-refresh-only` で目に見える形にしてからだけ反映する — この五つがそろえば、state は運用を支える管理ポインタとして残ります。

あわせて読みたい記事: [GitHub Actions CI/CD 実践設計](/ja/posts/github-actions-cicd-security-optimization/)、[Spring AWS Secrets Manager を再起動なしで再読み込み](/ja/posts/spring-aws-secrets-manager-reload/)、[無停止スキーママイグレーションの実践](/ja/posts/zero-downtime-schema-migration/)、[Kubernetes Gateway API 実践設計](/ja/posts/kubernetes-gateway-api-design/)、[フィーチャーフラグと段階的デプロイ実践設計](/ja/posts/feature-flags-progressive-delivery-design/)、[マルチテナンシー実践設計](/ja/posts/multitenancy-architecture-design/)、[Graceful Shutdown 実践設計](/ja/posts/graceful-shutdown-design/)。
