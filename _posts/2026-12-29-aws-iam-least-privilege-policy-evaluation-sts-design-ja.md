---
layout: post
title: "AWS IAMとクロスアカウント設計：ポリシー判定・SCP・RCP・Boundary・STS・Outbound Federationまで"
summary: "IAMの最小権限は1枚のポリシーではなく多層の評価で決まります。評価順序、SCP・RCP、Permission Boundary、STS AssumeRole、新設のOutbound Federationまでクロスアカウント設計を整理します。"
image: /img/og/aws-iam-least-privilege-policy-evaluation-sts-design-ja.png
image_alt: "AWS IAMとクロスアカウント設計：ポリシー判定・SCP・RCP・Boundary・STS・Outbound Federationまで"
category: 開発
lang: ja
ref: aws-iam-least-privilege-policy-evaluation-sts-design
permalink: /ja/posts/aws-iam-least-privilege-policy-evaluation-sts-design/
---

<dl class="facts">
  <div><dt>AssumeRole 最大</dt><dd class="long">12<small>時間</small></dd></div>
  <div><dt>ロールチェーン</dt><dd class="long">1<small>時間</small></dd></div>
  <div><dt>Outbound JWT</dt><dd class="long">300<small>秒</small></dd></div>
  <div><dt>チェックリスト</dt><dd class="long">12<small>項目</small></dd></div>
</dl>

`AccessDenied`は、ポリシーを書き間違えた瞬間よりも、書けたと信じた瞬間に多く現れます。あるロールに`AdministratorAccess`を付けておけば当面は何も起きませんが、そのロールのアクセスキーやセッションが1つ漏れた瞬間にアカウント全体が開きます。逆に最小権限を絞りすぎればデプロイパイプラインが止まり、数日以内に誰かが`*`を付け戻します。最小権限とは「短いポリシーを1枚書くこと」ではなく、**複数のポリシーがどう重なり、どこで拒否されるかを理解する設計作業**です。

直近1年でAWS IAMの外側の境界も大きく変わりました。2025年11月19日には、長期アクセスキーなしで外部サービスへ認証する**IAM outbound identity federation**（`sts:GetWebIdentityToken`）が登場し、2026年11月9日には同じトークンで商用・中国・GovCloud・欧州ソブリンクラウドのパーティション間を行き来するクロスパーティション連携が開かれました。本記事は2026年12月時点の公式ドキュメントをもとに、ポリシー評価順序からSCP・RCP、Permission Boundaryとセッションポリシー、STS AssumeRole、Outbound Federation、IAM Access Analyzerまで実務の順番で整理します。

1. ポリシー評価ロジック — 1枚のポリシーではなく層で決まる
2. AWS OrganizationsのSCPとRCP — プリンシパルの上限とリソースの上限
3. Permission BoundaryとSession Policy — 権限を与えない上限線
4. STS AssumeRoleとクロスアカウントセキュリティ — 有効期限・チェーン・confused deputy
5. Outbound Identity Federation — 長期アクセスキーをなくす新しい経路
6. IAM Access Analyzer、確認コマンド、トラブルシューティング、チェックリスト12項目

## 1. ポリシー評価ロジック — 1枚のポリシーではなく層で決まる

### 1.1 評価順序の7段階

リクエストが届くと、AWSはそのリクエストコンテキストに適用されるすべてのポリシーを一度に広げ、決められた順序で確認します。出発点は**暗黙的な拒否（implicit deny）**です。アカウントのルートユーザーを除き、どのポリシーにもAllowがなければ拒否が既定値であり、どのポリシーであっても**明示的な拒否（explicit deny）**が1つでも該当すれば、その場で最終決定は拒否になります。順序を暗記するより大切なのは、各段階が**権限を与えるのか、上限をかけるだけなのか**を区別することです。

| 順序 | 確認するポリシー | すること | 通らなければ |
|---|---|---|---|
| 1 | 明示的な拒否 | SCP・RCP・リソースポリシー・IDポリシー・Boundary・セッションポリシーのすべての`Deny`文 | 即座に拒否 |
| 2 | Organizations RCP | リソース所有アカウントに付いたRCPの`Allow`（既定は`RCPFullAWSAccess`） | 暗黙的な拒否 |
| 3 | Organizations SCP | プリンシパルのアカウントに付いたSCPの`Allow`（既定は`FullAWSAccess`） | 暗黙的な拒否 |
| 4 | リソースベースポリシー | 対象リソースに付いたポリシーの`Allow`。同一アカウントでは種類によって単独許可も可能 | 継続 |
| 5 | IDベースポリシー | ユーザー・グループ・ロールに付いたポリシーの`Allow` | 暗黙的な拒否 |
| 6 | Permission Boundary | エンティティに付いた上限ポリシーの`Allow` | 暗黙的な拒否 |
| 7 | Session Policy | AssumeRoleなどに渡したセッションポリシーの`Allow`（なければ許可） | 暗黙的な拒否 |

```mermaid
flowchart TB
  A["リクエスト"] --> B{"明示的な Deny?"}
  B -->|"あり"| D["拒否"]
  B -->|"なし"| C{"RCP・SCP が許可?"}
  C -->|"いいえ"| D
  C -->|"はい"| E{"リソースポリシーが<br/>セッションARNを直接許可?"}
  E -->|"はい (同一アカウント)"| G["許可"]
  E -->|"いいえ"| F{"ID・Boundary・<br/>セッション全て許可?"}
  F -->|"はい"| G
  F -->|"いいえ"| D
```

SCPとRCPは権限を与えない**上限ポリシー**です。そのためSCP・RCPを有効にすると`FullAWSAccess`と`RCPFullAWSAccess`がルート・OU・アカウントへ自動的に付き、既存の権限をそのまま通します。管理者が新しい`Deny`文を足したときにだけ動作が変わります。一方、実際に権限を**付与するのは**IDベースポリシーとリソースベースポリシーだけです。「許可はすべての関門を通らなければならず、拒否はどこか1か所でも勝つ」がこの表全体の要約です。IAMポリシーとは別に、アプリケーション内の認可モデルは[認可（Authorization）実践設計](/ja/posts/authorization-rbac-abac-rebac-design/)で扱っているので、2つの層を一緒に設計するときに参照してください。

### 1.2 同一アカウントは和集合、クロスアカウントは両側で許可

同一アカウント内でSCP・RCP・Boundary・セッションポリシーがなければ、権限は**IDポリシーとリソースポリシーの和集合**です。どちらか一方にAllowがあれば許可されます。ただし例外が2つあります。**IAMロールの信頼ポリシーとKMSキーポリシー**はプリンシパルを明示的に許可する必要があり、通常は呼び出し側のIDポリシーにもAPI権限が必要です。サービスによって要件が少し異なるので、リソースポリシーを設計するときはそのサービスのドキュメントを確認します。

クロスアカウントのリクエストは評価が2回行われます。呼び出し側アカウント（信頼する側）ではIDポリシーとその上限ポリシーを、リソース側アカウント（信頼される側）ではリソースポリシーとRCPを見ます。**両方の評価がAllowを返したときだけ**最終的に許可されます。だから「バケットポリシーには確かに追加したのに相手が403になる」の半分は、呼び出し側アカウントのIDポリシーが`s3:GetObject`を許可していないことが原因です。

| 区分 | 許可の条件 | 代表的な例外・落とし穴 |
|---|---|---|
| 同一アカウント | IDポリシー ∪ リソースポリシーのどちらかが許可すれば可 | ロール信頼ポリシー・KMSキーポリシーは明示的なAllowが必要 |
| 同一アカウント＋リソースポリシー | セッションARN・ユーザーARNを直接許可すると、IDポリシー・Boundary・セッションポリシーの暗黙的な拒否は結果に影響しない | ロールARNやワイルドカードの`aws:PrincipalArn`許可はBoundary・セッションポリシーが制限する |
| クロスアカウント | 呼び出し側アカウントとリソース側アカウントの両方でAllow | 各アカウントのSCP・RCP・Boundary・セッションポリシーもそれぞれ適用 |

次のポリシーは`AllowAllS3Read`でバケット全体の読み取りを許可しつつ、2つ目の文でMFAのないリクエストによる`contracts/*`へのアクセスだけを明示的に拒否します。許可が広くても拒否が1つあればそちらが勝ちます。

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
      "Resource": "arn:aws:s3:::example-data/contracts/*",
      "Condition": {
        "BoolIfExists": { "aws:MultiFactorAuthPresent": "false" }
      }
    }
  ]
}
```

### 1.3 リソースベースポリシーのARN 1文字の違い

同一アカウント内でも、リソースポリシーの`Principal`に何を書くかでPermission Boundaryとセッションポリシーを通すかどうかが分かれます。出発点は、ロールを使ってAPIを呼ぶときのリクエストプリンシパルがロールARN（`arn:aws:iam::111122223333:role/AppReader`）ではなく、**ロールセッションARN**（`arn:aws:sts::111122223333:assumed-role/AppReader/release-1`）であるという点です。

- リソースポリシーが**ロールARN**を許可する場合、Permission Boundaryやセッションポリシーの暗黙的な拒否がその許可を引き続き制限します。`Principal`にロールARNを書いても、`aws:PrincipalArn`条件キーでロールARNを指しても同じです。
- リソースポリシーが**セッションARN**を直接許可する場合、その許可はIDポリシー・Boundary・セッションポリシーの暗黙的な拒否に影響されず、最終的な許可まで届きます。AWS STSのフェデレーテッドユーザーセッションやIAMユーザーARNも同じ規則です。
- ただし`Principal`を`*`にし、`aws:PrincipalArn`を**ワイルドカード**で照合すると、Boundary・セッションポリシーはその許可を制限しません。もっとも、IDポリシーに明示的な`Deny`があれば拒否されます。

この違いは「Boundaryを付けたのに、なぜそのままアクセスできるのか」というセキュリティレビューの定番の原因です。Boundaryで塞ぐべきリソースでは、リソースポリシーがセッションARNを直接指さないようにし、できればアカウント全体ではなくロールARNと条件キーで絞ります。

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

上のポリシーの`Principal`を`arn:aws:sts::111122223333:assumed-role/AppReader/release-1`に変えるとBoundaryとセッションポリシーが効かなくなるので、アカウントをまたいで共有するバケットほどこの1行に注意が必要です。

### 1.4 ポリシーのサイズとクォータ — 設計限界として先に知っておく値

ポリシーを細かく分ける設計はサイズ上限に突き当たります。下の値は引き上げ可能なクォータと不可能な固定上限が混ざっているので区別して覚えます。

| 項目 | 既定値 | 最大値 |
|---|---|---|
| カスタマー管理ポリシー1つのサイズ | 6,144文字 | 引き上げ不可（空白は数えない） |
| インラインポリシー合計（ロール / ユーザー / グループ） | 10,240 / 2,048 / 5,120文字 | 引き上げ不可 |
| ロール信頼ポリシーの長さ | 2,048文字 | 8,192文字 |
| ロールあたりの管理ポリシー数 | 20 | 25 |
| ユーザーあたりの管理ポリシー数 | 10 | 20 |
| 管理ポリシーのバージョン数 | 5 | 引き上げ不可 |
| アカウントあたりのロール数 | 1,000 | 10,000 |

特にロール信頼ポリシーの既定2,048文字は、アカウントARNを数十個並べるとすぐ埋まります。だからアカウント一覧を長く書くより、`aws:PrincipalOrgID`のような条件キーで組織単位を表すほうが安全です。

### 1.5 評価を自分で確かめる方法

`AccessDenied`が出たとき、CloudTrailの`errorMessage`にはどの段階で止まったかが英文で書かれています。たとえば「because no identity-based policy allows the iam:CreateRole action」はIDポリシーにAllowがないという意味で、「with an explicit deny in a service control policy」はSCPのDeny、「explicit deny in a permissions boundary」はBoundary、「explicit deny in a session policy」はセッションポリシーが原因です。クロスアカウントなら「because no resource-based policy allows the ...」もよく見ます。この一文を読むだけで原因の半分は絞れます。

```bash
# 特定のロールが特定のリソースに対してこの操作をできるかシミュレート
aws iam simulate-principal-policy \
  --policy-source-arn arn:aws:iam::111122223333:role/AppReader \
  --action-names s3:GetObject \
  --resource-arns arn:aws:s3:::example-data/report.csv \
  --context-entries ContextKeyName=aws:MultiFactorAuthPresent,ContextKeyValues=true,ContextKeyType=boolean

# STSが返したエンコード済みAuthorizationErrorメッセージを復号
aws sts decode-authorization-message --encoded-message "<EncodedMessage>"
```

ポリシーシミュレーターはIDポリシー、Boundary、セッションポリシー、渡したリソースポリシー、そして**SCP**まで評価します。ただし**RCPはまだ対応しておらず**、VPCエンドポイントポリシー・ロールチェーン・1つのリソースに付いた複数のリソースポリシーなどの高度な構成では実際の動作と異なることがあります。シミュレーターの結果と実環境がずれる代表例がRCPとロールチェーンです。

## 2. AWS OrganizationsのSCPとRCP — プリンシパルの上限とリソースの上限

### 2.1 SCPの基本動作

SCPはメンバーアカウントのIAMユーザーとロール、つまり**プリンシパル**に最大権限の上限をかけるOrganizationsポリシーです。SCP自体は権限を一切付与しません。押さえるべき規則は5つです。

- SCPを有効にすると`FullAWSAccess`管理ポリシーがルート・OU・アカウントへ自動的に付きます。許可にはルートからOUを経てアカウントまでの**すべての経路で明示的なAllow**が必要で、拒否は経路上の**どこか1つのレベルでDeny**があれば成立します。
- `FullAWSAccess`を別のポリシーに置き換えずに消すと、その下のアカウントのすべてのリクエストが失敗します。
- SCPは**管理アカウント**のユーザー・ロールには適用されません。委任管理者に指定されたメンバーアカウントには適用されるので、管理アカウントにワークロードのリソースを置かないことが重要な理由はここにあります。
- **サービスリンクロール**はSCPの影響を受けません。
- SCPはリソースベースポリシー自体を直接制限しません。組織外のアカウントのプリンシパルが自分のリソースへ入ってくる経路はSCPではなくRCPが扱います。

### 2.2 RCP — 2024年11月13日にGA、拒否専用

RCP（Resource Control Policy）は2024年11月13日に登場したOrganizationsポリシーで、メンバーアカウントの**リソース**に最大権限の上限をかけます。開始時の対応サービスはS3、STS、KMS、SQS、Secrets Managerの5つで、その後ECR・OpenSearch Serverless・CloudWatch Logs・Cognito、そして2026年2月12日に追加されたDynamoDBなどを含め、2026年12月のドキュメント一覧には80を超えるサービスのプレフィックスが載っています。Lambda・RDS・API GatewayなどまだRCPに対応していないサービスもあるので、データ境界を設計する前に必ず対応状況を確認します。

- RCPはリクエストのプリンシパルが組織の内外を問わず、ルートユーザーであっても**リソースを基準に**評価されます。サービスリンクロールの呼び出しと管理アカウントのリソースには適用されません。
- 自分で作るRCPの`Effect`は`Deny`のみ可能で、`Allow`が使えるのは自動で付いて外せない`RCPFullAWSAccess`だけです。
- RCPの`Principal`には`*`しか書けず、プリンシパルは条件キーで絞ります。
- クォータはRCP1つあたり5,120文字、ルート・OU・アカウントあたり最大5つ付与、組織あたり最大1,000個作成です。

| 項目 | SCP | RCP |
|---|---|---|
| 対象 | プリンシパル（IAMユーザー・ロール） | リソース |
| 付ける場所 | ルート・OU・アカウント | ルート・OU・アカウント |
| 既定ポリシー | `FullAWSAccess` | `RCPFullAWSAccess` |
| Allow文 | 許可リストパターンとして使える | `RCPFullAWSAccess`以外は不可（拒否専用） |
| 管理アカウント | プリンシパルに影響なし | 管理アカウントのリソースに影響なし |
| サービスリンクロール | 例外 | 例外 |
| サービス範囲 | すべてのAWSサービス | RCP対応サービスのみ |

### 2.3 データ境界を条件キーで作る

SCPとRCPの真価はグローバル条件キーと組み合わさったときに出ます。「組織外のプリンシパルは自分のリソースに入れない」（ID境界）、「自分のプリンシパルは組織外のリソースへ出られない」（リソース境界）、「想定したネットワークからしか行き来しない」（ネットワーク境界）を1〜2枚のポリシーで表現できます。

| 境界（ポリシー） | 目的 | 主に使う条件キー |
|---|---|---|
| ID境界・RCP | 組織外プリンシパルのリソースアクセスを遮断 | `aws:PrincipalOrgID`, `aws:PrincipalOrgPaths`, `aws:PrincipalAccount`, `aws:SourceAccount`, `aws:SourceOrgID` |
| リソース境界・SCP | 自分のプリンシパルの組織外リソースアクセスを遮断 | `aws:ResourceOrgID`, `aws:ResourceOrgPaths`, `aws:ResourceAccount` |
| ネットワーク境界・SCP・RCP | 想定したネットワークからのみ許可 | `aws:SourceIp`, `aws:SourceVpc`, `aws:SourceVpce`, `aws:ViaAWSService` |

次のRCPは組織IDを持たないプリンシパルのS3アクセスを拒否します。`aws:PrincipalIsAWSService`が`false`のときだけ拒否するようにして、AWSサービスプリンシパル（例：CloudTrailがバケットへログを書く呼び出し）は通します。この例外を忘れると、組織全体にRCPを付けた日にログ配信が静かに止まることがあります。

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

逆方向はSCPで塞ぎます。下の文は、プリンシパルが組織外アカウントのS3・DynamoDB・SQSリソースへアクセスすることを拒否します。`${aws:PrincipalOrgID}`のようにポリシー変数でリクエスト元の組織IDをそのまま比較すれば、組織IDの管理は1か所で済みます。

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
  A["リクエスト:<br/>アカウントA→B"] --> B{"明示的な Deny?"}
  B -->|"あり"| X["拒否"]
  B -->|"なし"| C{"BのRCPが許可?"}
  C -->|"いいえ"| X
  C -->|"はい"| D{"AのSCPが許可?"}
  D -->|"いいえ"| X
  D -->|"はい"| E{"Bのリソースポリシー<br/>許可?"}
  E -->|"いいえ"| X
  E -->|"はい"| F{"AのIDポリシー許可?"}
  F -->|"いいえ"| X
  F -->|"はい"| G["許可"]
```

### 2.4 RCP・SCPを安全に有効にする順序

1. Organizationsが「すべての機能」モードでなければSCP・RCPを有効にできません。
2. `RCPFullAWSAccess`と`FullAWSAccess`は残したまま、新しい`Deny`ポリシーを別途作って**テスト用のOUまたはテストアカウント**に先に付けます。
3. 組織全体に付ける前に、CloudTrailで拒否イベントと、サービス連携（CloudTrailのログ配信、EventBridge、Configなど）の失敗を確認します。
4. 許可リストを作りたい場合は、RCPでは`Deny`＋`StringNotLike`、SCPでは`FullAWSAccess`を許可リストポリシーに置き換える方法で表現します。
5. 管理アカウントとサービスが使う委任アカウントはSCP・RCPの外にあることを前提に、権限を別途点検します。

## 3. Permission BoundaryとSession Policy — 権限を与えない上限線

### 3.1 Permission Boundary

Permission Boundaryは、IAMユーザーまたはロール**1つに1つだけ**付けられるカスタマー管理ポリシーです。IDポリシーとの**積集合**として動作し、権限を足すのではなく「ここまで」だけを決めます。Boundary自体も管理ポリシーなので6,144文字の上限に収める必要があります。リソースベースポリシーとの関係は1.3節のとおりです。ロールARNを許可したリソースポリシーはBoundaryが制限し、セッションARNを直接許可したリソースポリシーはBoundaryが制限できません。どちらの場合もBoundaryの明示的な`Deny`は有効です。

### 3.2 委任セルフサービスのロール作成 — `iam:PermissionsBoundary`

開発チームやCIパイプラインにロール作成権限を渡すと、彼らが作ったロールに`AdministratorAccess`を付ける事態が必ず起きます。そこで`iam:PermissionsBoundary`条件キーで「このBoundaryを付けたリクエストだけ許可」にすれば、作成権限を渡しながら最大権限を固定できます。ロール名を`/app/`のような専用パスにまとめ、Boundaryを外す`DeleteRolePermissionsBoundary`・`PutRolePermissionsBoundary`は条件に合わない場合に拒否する文も一緒に置きます。`iam:PassRole`には`iam:PassedToService`でロールを渡せるAWSサービスを制限します。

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

このパターンの利点は、ロールを作る人ではなく**Boundaryポリシーを管理する人**が最大権限を握れる点です。新しいロールに広いポリシーを付けても、Boundaryの外の操作は`AccessDenied`で止まります。

### 3.3 Session Policy

セッションポリシーは、`AssumeRole`のような認証情報発行APIを呼ぶときに`Policy`（インラインJSON）または`PolicyArns`（管理ポリシーのARN、最大10個）で渡すポリシーです。結果のセッションの権限はロールのIDポリシーとセッションポリシーの**積集合**で、セッションポリシーで権限を足すことはできません。インラインと管理ポリシーを合わせた平文が2,048文字を超えられず、セッションポリシーを渡さなければ「すべて許可」の既定セッションポリシーが適用され、ロールのIDポリシーがそのまま効きます。

セッションポリシーは、長期間使う共用ロールの権限を操作単位で絞りたいときに便利です。たとえばデプロイロールを普段は広く保ちつつ、特定のリリース作業だけは30分のセッションに`s3:PutObject`1操作だけを許可するセッションポリシーを渡して実行します。

```bash
aws sts assume-role \
  --role-arn arn:aws:iam::111122223333:role/DeployRole \
  --role-session-name release-20261229 \
  --duration-seconds 1800 \
  --policy '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["s3:PutObject"],"Resource":"arn:aws:s3:::artifacts/releases/*"}]}'
```

### 3.4 3つの上限の比較

| 項目 | Permission Boundary | Session Policy | SCP |
|---|---|---|---|
| 付ける先 | IAMユーザー・ロール（エンティティあたり1つ） | AssumeRoleなどで発行したセッション | Organizationsのルート・OU・アカウント |
| 誰が決めるか | アカウント管理者・IAM委任者 | 認証情報を要求するプリンシパル | Organizations管理者 |
| サイズ・個数 | 管理ポリシー6,144文字 | インライン＋管理合計2,048文字、管理最大10個 | 1ポリシー5,120文字、レベルごと最大5個 |
| 権限付与 | 不可（上限のみ） | 不可（上限のみ） | 不可（上限のみ） |
| リソースポリシー直接許可 | セッション・ユーザーARNの直接許可は制限不可、ロールARN許可は制限可 | 同じ | リソースポリシーを直接制限しない |

## 4. STS AssumeRoleとクロスアカウントセキュリティ

### 4.1 認証情報発行APIと有効期限の上限

STSには目的の異なる認証情報発行APIが7つあります。最小権限を設計するときは、まず「誰が呼び、最大でどれだけ生きられるか」を見ます。

| API | 呼び出し元 | DurationSecondsの範囲（既定値） |
|---|---|---|
| `AssumeRole` | IAMユーザー・ロール・フェデレーションセッション | 900–43,200秒（ロールの`MaxSessionDuration`以下）、既定3,600秒 |
| `AssumeRoleWithSAML` | SAML IDプロバイダー | 900–43,200秒、既定3,600秒 |
| `AssumeRoleWithWebIdentity` | OIDC IDプロバイダー | 900–43,200秒、既定3,600秒 |
| `GetFederationToken` | IAMユーザー（長期キー） | 900–129,600秒（ルートは最大3,600秒）、既定43,200秒 |
| `GetSessionToken` | IAMユーザー（長期キー） | 900–129,600秒（ルートは最大3,600秒）、既定43,200秒 |
| `CreateSession`（IAM Roles Anywhere） | X.509証明書のワークロード | 900–43,200秒、既定3,600秒 |
| `GetWebIdentityToken`（Outbound） | IAMプリンシパル | 60–3,600秒、既定300秒 |

ロールの`MaxSessionDuration`は1時間から12時間まで設定でき、既定は1時間です。要求した`DurationSeconds`がこの値より大きいと`AssumeRole`は失敗します。

### 4.2 ロールチェーンの1時間の壁

すでにロールAで得たセッション認証情報でロールBをさらに`AssumeRole`するのが**ロールチェーン**です。ドキュメントとAPIのどこにでも`DurationSeconds`の最大は43,200秒と書かれていますが、チェーンでは**要求値が3,600秒を超えると失敗**します。ロールの`MaxSessionDuration`を12時間に上げていても、チェーンのセッションは最大1時間です。マルチアカウント構成でロールを2〜3段つないだ設計が1時間後に静かに切れる、典型的な理由です。

対処は3つです。アカウント間の信頼を1回だけにしてチェーンの深さを減らすか、チェーンの途中でセッションを更新するロジックを入れるか、AWS外のワークロードならIAM Roles Anywhereのようにチェーン以外の信頼経路を使います。チェーンを越えてセッションタグを伝播させるには`transitive`タグである必要があり、`aws:SourceIdentity`はチェーンを越えて伝播するのでCloudTrailで元の要求者を追跡できます。

### 4.3 信頼ポリシーとconfused deputy対策

ロールの信頼ポリシーは「誰がこのロールを引き受けられるか」を決めるリソースベースポリシーです。クロスアカウントのロールを作るときは、次の防御を組み合わせます。

- **サードパーティSaaS（クロスアカウント）には`sts:ExternalId`**：サードパーティが顧客ごとに一意なExternalIdを発行し、信頼ポリシーは`StringEquals`でその値を要求します。AWSはExternalIdを秘密として扱わないと明記しているので、アカウントIDと一緒に条件で使い、ExternalIdなしで`AssumeRole`できるかを先に検証します。
- **AWSサービスプリンシパルには`aws:SourceAccount`と`aws:SourceArn`**：サービスが多くの顧客の代わりに自分のリソースへアクセスするとき、対象アカウントとリソースARNを条件で固定します。組織単位なら`aws:SourceOrgID`、`aws:SourceOrgPaths`も使えます。
- **組織内のクロスアカウントには`aws:PrincipalOrgID`・`aws:PrincipalAccount`**：アカウントIDを長く並べる代わりに組織の境界で絞ります。
- **`Principal`にアカウントルート（`arn:aws:iam::222233334444:root`）を書いても、そのアカウントの全プリンシパルが自動で引き受けられるわけではありません。** クロスアカウントでは呼び出し側アカウントのIDポリシーが`sts:AssumeRole`を許可する必要があります。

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
  participant W as ワークロード アカウントA
  participant STS as AWS STS
  participant B as ロール アカウントB
  W->>STS: AssumeRole(RoleArn, ExternalId, 3600)
  STS->>STS: 信頼ポリシーとExternalIdを確認
  STS-->>W: 一時認証情報
  W->>B: リソースAPIを呼び出し
  B-->>W: クロスアカウント評価後の応答
  W->>STS: チェーンAssumeRoleで7200を要求
  STS-->>W: 拒否 — チェーンは最大3600秒
```

### 4.4 IAM Roles Anywhere — 外部ワークロードにX.509で一時認証情報を

オンプレミスのサーバー、他のクラウド、自前のCIランナーなどAWSの外で動くワークロードは、IAMユーザーのアクセスキーを置きたくなる場所です。IAM Roles Anywhereは、こうしたワークロードが**X.509証明書**で`CreateSession`を呼び出し、STSの一時認証情報を受け取れるようにします。トラストアンカー（AWS Private CAまたは外部CA）、ロールとセッションポリシーをまとめるプロファイル、証明書失効リスト（CRL）で構成し、ロールの信頼ポリシーの`Principal`には`rolesanywhere.amazonaws.com`サービスプリンシパルを置き、`aws:SourceArn`・`aws:SourceAccount`で特定のトラストアンカーやプロファイルだけが引き受けられるよう絞ります。

```bash
aws rolesanywhere create-session \
  --profile-arn arn:aws:rolesanywhere:ap-northeast-2:111122223333:profile/1b2c3d4e-5f60-7a8b-9c0d-1e2f3a4b5c6d \
  --role-arn arn:aws:iam::111122223333:role/OnPremWorkerReadOnly \
  --trust-anchor-arn arn:aws:rolesanywhere:ap-northeast-2:111122223333:trust-anchor/1b2c3d4e-5f60-7a8b-9c0d-1e2f3a4b5c6d \
  --role-session-name onprem-batch-01 \
  --duration-seconds 7200
```

セッションの寿命は、`CreateSession`の`durationSeconds`とプロファイルの`profileDurationSeconds`のうち**小さい値**（`min(profileDurationSeconds, createSessionDurationSeconds)`）で決まり、リクエストに`durationSeconds`を省くとプロファイルの値がそのまま使われます。範囲は900–43,200秒（2024年3月25日から最大12時間）で既定は3,600秒、計算された値がロールの`MaxSessionDuration`を超えるとエラーになります。実務ではオンプレミスのサーバーやコンテナにRoles Anywhereのcredential helperやAWS SDKのプラグインを付けて使います。

### 4.5 クロスアカウントアクセスの4つの落とし穴

- **KMSキーポリシーは例外です。** 同一アカウントならキーポリシーかIDポリシーのどちらかに`kms:*`があれば通ることがありますが、クロスアカウントではキーポリシーが相手アカウントのプリンシパルを明示的に許可する必要があり、呼び出し側アカウントのIDポリシーにも`kms:Decrypt`などの該当操作が必要です。エンベロープ暗号化とキーポリシーの設計は[パスワードハッシュとデータ暗号化の実務設計](/ja/posts/data-encryption-argon2id-kms-envelope-design/)で詳しく扱っています。
- **エンドポイントポリシーが途中にあります。** S3・DynamoDB・KMSなどへVPCエンドポイント経由でアクセスするなら、エンドポイントポリシーも許可する必要があります。エンドポイント経路とコスト設計は[AWS VPCネットワークとコスト最適化の実務設計](/ja/posts/aws-vpc-nat-gateway-privatelink-networking-design/)を参照してください。
- **STSエンドポイントのリージョン**：AWSアカウントは既定では一部リージョンのSTSエンドポイントだけが有効です。別リージョンのSTSエンドポイントを使うにはアカウント設定で有効化が必要で、`GetWebIdentityToken`はそもそもグローバルSTSエンドポイントから呼び出せません。
- **CIでOIDCを使ってロールを引き受ける場合**：GitHub ActionsのようにOIDCプロバイダーを使うワークロードは、`AssumeRoleWithWebIdentity`の信頼ポリシーに`aud`・`sub`条件を付けるのが基本です。[GitHub Actions CI/CD 実践設計](/ja/posts/github-actions-cicd-security-optimization/)と[OAuth 2.0とOIDCの実務設計](/ja/posts/oauth2-oidc-pkce-bff-design/)で信頼条件の設計を続けて読めます。

## 5. Outbound Identity Federation — 長期アクセスキーをなくす新しい経路

### 5.1 `sts:GetWebIdentityToken` 1回で外部SaaSへ認証

これまで外部SaaS（オブザーバビリティ基盤、他クラウドのストレージなど）へAWSワークロードの身元を伝えるには、APIキーや長期アクセスキーをアプリケーションの環境変数に入れる必要がありました。2025年11月19日に登場した**IAM outbound identity federation**は、AWS STSが署名した短期JWTを発行してこの問題をなくします。Lambda関数やECSタスクは自分のロールの認証情報で`sts:GetWebIdentityToken`を呼び、外部サービスはトークンの`iss`（アカウント固有のissuer URL、例：`https://abc123-def456.tokens.sts.global.api.aws`）の下にある`/.well-known/openid-configuration`と`/.well-known/jwks.json`から公開鍵を取得して署名を検証します。

機能はアカウント単位で先に有効にします。コンソールのIAM → アカウント設定、または`aws iam enable-outbound-web-identity-federation`を使い、`aws iam get-outbound-web-identity-federation-info`でissuer URLと有効状態を確認します。主なリクエストパラメータと制約は次のとおりです。

| 項目 | 内容 |
|---|---|
| `Audience`（必須） | 受信サービスの識別子、1〜10個。トークンの`aud`クレームに入る |
| `SigningAlgorithm`（必須） | `ES384`（推奨）または`RS256` |
| `DurationSeconds` | 60〜3,600秒、既定300秒。呼び出しセッションの残り寿命を超えられない |
| `Tags`（任意） | 最大50個。`request_tags`カスタムクレームに入る |
| `SubjectMode` | 既定は`AWSIdentity`（subは呼び出しプリンシパルARN）、`OriginIdentity`はTIPコンテキストのあるセッションのみ |
| `Scope` | `OriginIdentity`かつaudienceが正確に1つのときのみ可能 |
| `TokenType` | 既定は`AWSIdentity`、`JWT_SVID`はエージェント・ワークロードIDのプレビュー機能 |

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

トークンには標準OIDCクレーム（`iss`、`aud`、`sub`、`iat`、`exp`、`jti`）と、`https://sts.amazonaws.com/`ネームスペース配下の`aws_account`、`source_region`、`org_id`、`ou_path`、`principal_tags`、`request_tags`、`principal_id`などが入ります。外部サービスは、`sub`が期待するロールARNか、`aud`が自分宛か、`org_id`が組織と一致するかで権限を決められます。

権限はIAMポリシーで固定します。audienceのないリクエストを防ぐには、`ForAllValues:StringEquals`に`Null: false`を組み合わせるのが公式ドキュメントの推奨パターンです。`Scope`を使うと`sts:GetWebIdentityToken`とは別に`sts:SetWebIdentityTokenScope`が追加で必要になり、タグを含めると`sts:TagGetWebIdentityToken`が追加で必要になります。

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

| 条件キー・アクション | 用途 |
|---|---|
| `sts:IdentityTokenAudience` | 許可するaudienceの一覧を制限 |
| `sts:DurationSeconds` | トークンの最長寿命を制限（`NumericLessThanEquals`） |
| `sts:SigningAlgorithm` | `ES384`・`RS256`のどちらかを固定 |
| `sts:SubjectMode`・`sts:TokenType` | `AWSIdentity`・`OriginIdentity`・`JWT_SVID`の選択を制限 |
| `sts:IdentityTokenScope` | Scope値の制限（複数値、`ForAllValues:StringEquals`） |
| `sts:TagGetWebIdentityToken`・`sts:SetWebIdentityTokenScope` | タグ・Scopeを含むリクエストに必要な追加権限 |

運用でよく当たる点もまとめておきます。機能が無効なら`OutboundWebIdentityFederationDisabled`（403）、トークンの寿命が残りのセッションを超えるなら`SessionDurationEscalationException`（403）、タグが多くペイロードが大きくなると`JWTPayloadSizeExceeded`（400）になります。署名鍵はアカウントごとに異なり、自動でローテーションされます。新しい鍵の公開鍵が先にJWKSへ公開されてから署名に使われ、以前の鍵も既存トークンの有効期限まで残るので、外部サービスは知らない`kid`のトークンを見たらJWKSを取り直します。機能を無効にして再度有効にするとアカウントに新しい鍵が発行され、外部サービスのキャッシュが切れるまで数時間検証が失敗することがあります。

### 5.2 クロスパーティション連携 — 2026年11月9日の拡張

AWSのパーティション（商用`aws`、中国`aws-cn`、GovCloud`aws-us-gov`、欧州ソブリン`aws-eusc`）はIAMインスタンスまで分かれた境界で、別パーティションのロールを`AssumeRole`で引き受けたり、リソースポリシーに別パーティションのプリンシパルを書いたりすることは元々できませんでした。2026年11月9日からはoutbound federationのトークンでこの壁を越えます。元のパーティションで`GetWebIdentityToken`によりJWTを受け取り、対象パーティションのSTSへ`AssumeRoleWithWebIdentity`で渡して一時認証情報を受け取ります。

- 対象ロールは**必ず別パーティション**にある必要があります。同じパーティションなら従来の`AssumeRole`を使います。トークンのaudienceは**正確に1つ**です。
- 対象アカウントでは、元のアカウントのissuer URLでOIDC IDプロバイダーを作り、プロバイダーのクライアントIDリストにそのaudienceを含めます。
- 信頼ポリシーは`Principal.Federated`にプロバイダーARN（`arn:aws-cn:iam::111122223333:oidc-provider/<issuer-host>`）を置き、`issuer-host:sub`、`issuer-host:aud`、`issuer-host:source_region`、`issuer-host:org_id`条件で絞ります。EC2インスタンスやLambdaに絞るなら`issuer-host:ec2_source_instance_arn`、`issuer-host:lambda_source_function_arn`を使います。
- 制御キーは`aws:FederatedProvider`（プロバイダー・パーティション）と`aws:CrossPartitionSourceRegion`（トークンを発行した元リージョン）です。RCP・SCPの明示的な`Deny`で許可リストを表現し、ポリシーが伝播すると既存セッションの次のAPI呼び出しから止まります。
- `aws:CrossPartitionSourceRegion`はチェーンセッションに伝播せず、信頼ポリシーの評価時には存在しないので、信頼ポリシーでは`issuer-host:source_region`条件を使います。

| パーティション | issuer hostの接尾辞 |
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
# 元パーティション（aws）でトークンを発行
TOKEN=$(aws sts get-web-identity-token --region us-east-1 \
  --endpoint-url https://sts.us-east-1.amazonaws.com \
  --audience "your-audience" --signing-algorithm ES384 --duration-seconds 300 \
  --query WebIdentityToken --output text)

# 対象パーティション（aws-cn）で一時認証情報に交換
aws sts assume-role-with-web-identity --region cn-north-1 --no-sign-request \
  --role-arn arn:aws-cn:iam::111122223333:role/DestinationWorkloadRole \
  --role-session-name cross-partition-session \
  --web-identity-token "$TOKEN"
```

```mermaid
sequenceDiagram
  participant W as ワークロード aws パーティション
  participant S1 as STS 元パーティション
  participant S2 as STS 対象パーティション
  participant R as リソース aws-cn アカウント
  W->>S1: GetWebIdentityToken(aud, ES384, 300秒)
  S1-->>W: 署名済みJWT
  W->>S2: AssumeRoleWithWebIdentity(JWT, RoleArn)
  S2->>S2: JWKS取得・署名検証・信頼ポリシー評価
  S2-->>W: 一時認証情報
  W->>R: 対象パーティションのAPI呼び出し
  R-->>W: 応答
```

### 5.3 どれをいつ使うか

次の表の方式はすべて長期アクセスキーなしで短期認証情報のみを使います。例外は`GetFederationToken`で、IAMユーザーの長期キーで呼び出す必要があります。

| 状況 | 方法 | 最長寿命 |
|---|---|---|
| 同一パーティションのクロスアカウント | `AssumeRole`（＋ExternalId・条件キー） | ロール設定により最大12時間（チェーンは1時間） |
| AWS外のワークロード（オンプレミス・他クラウド） | IAM Roles Anywhere（X.509） | 12時間 |
| GitHub Actions・EKSなどのOIDC IdP | `AssumeRoleWithWebIdentity` | 12時間 |
| 外部SaaS・サードパーティ認証 | Outbound Federation（`GetWebIdentityToken`） | 1時間（既定5分） |
| 別のAWSパーティション | Outbound Federation＋`AssumeRoleWithWebIdentity` | 対象ロールの`MaxSessionDuration` |
| 社内プロキシが代わりに発行 | `GetFederationToken`（IAMユーザーキーが必要） | 36時間 |

### 5.4 運用でよく当たる点

- 外部サービスは`iss`がアカウント固有のissuer URLと**正確に**一致するか、`aud`が自分宛か、`exp`が過ぎていないかを検証します。JWKSキャッシュは知らない`kid`のトークンが来たらすぐ更新します。
- `SubjectMode`を`OriginIdentity`にするには、セッションにTIP（信頼されたID伝播）コンテキストの`aws:OriginIdentity/Subject`が必要です。`sub`は`arn:`で始められず、前後の空白や制御文字も使えません。
- `Scope`は`OriginIdentity`かつaudienceが1つのときだけ指定できます。`scope`クレームはAWS STSが解釈せずそのままコピーする値で、どの権限を意味するかは外部サービスが定義します。
- `TokenType`の`JWT_SVID`はエージェント・ワークロードIDのプレビュー機能なので、本番で依存するかは慎重に決めます。

## 6. IAM Access Analyzer、確認コマンド、トラブルシューティング、チェックリスト

### 6.1 自動推論でアクセス経路を検証する

ポリシーが多層になると、頭の中で評価するのは難しくなります。IAM Access Analyzerはその層を機械的に辿ります。**外部アクセス分析**はS3バケット・ロール・KMSキーなどがアカウントや組織の外へ開いていないかを報告し、追加料金はありません。2025年6月17日のre:Inforceで発表された**内部アクセス分析（internal access analyzer）**は、自動推論（automated reasoning）でIDポリシー・リソースポリシー・SCP・RCPを一緒に評価し、**組織内のどのユーザー・ロールが自分のS3バケット、DynamoDBテーブル、RDSリソースにアクセスできるか**を毎日見つけます。信頼ゾーン（組織またはアカウント）を選び、検出結果は許可された操作と条件、適用されたSCP・RCPの影響まで示し、EventBridgeで新しい検出結果を通知して是正できます。料金は監視するリソース数に基づきます。

**未使用アクセス分析（unused access analyzer）**は一定期間（既定90日）使われていない権限・ロール・認証情報を見つけ、最小権限へ絞る材料をくれます。CIではポリシー検査APIを組み込んで変更前に検証するのが確実です。`validate-policy`は構文とベストプラクティスを、`check-no-new-access`は既存ポリシーと比べて新しいアクセスが生じるかを、`check-access-not-granted`は許可されてはいけない操作が含まれていないかを確認します。CloudTrailをもとにしたポリシー生成（`start-policy-generation`）で最小権限の草案を作ることもできます。

```bash
# 1) ポリシーの構文・ベストプラクティスを検証
aws accessanalyzer validate-policy \
  --policy-document file://policy.json --policy-type IDENTITY_POLICY

# 2) 変更が新しいアクセスを生むか
aws accessanalyzer check-no-new-access \
  --existing-policy-document file://old.json \
  --new-policy-document file://new.json --policy-type IDENTITY_POLICY

# 3) 許可されてはいけない操作が含まれていないか
aws accessanalyzer check-access-not-granted \
  --policy-document file://policy.json --policy-type IDENTITY_POLICY \
  --access actions="s3:DeleteBucket","s3:PutBucketPolicy"
```

### 6.2 運用チェックコマンド

```bash
# 呼び出し元とアカウント
aws sts get-caller-identity

# ロールごとの最大セッション時間（チェーン・長時間セッション設計）
aws iam list-roles \
  --query 'Roles[].{name:RoleName, max:MaxSessionDuration}' --output table

# 資格情報レポートとアクセスキーの最終使用時刻
aws iam generate-credential-report
aws iam get-credential-report --query Content --output text | base64 -d | head -2
aws iam get-access-key-last-used --access-key-id AKIAIOSFODNN7EXAMPLE

# ルートMFA・ルートアクセスキーの有無
aws iam get-account-summary \
  --query 'SummaryMap.{RootMFA:AccountMFAEnabled, RootKeys:AccountAccessKeysPresent}'

# 組織のSCP・RCP一覧
aws organizations list-policies --filter SERVICE_CONTROL_POLICY \
  --query 'Policies[].{name:Name, id:Id, arn:Arn}' --output table
aws organizations list-policies --filter RESOURCE_CONTROL_POLICY \
  --query 'Policies[].{name:Name, id:Id, arn:Arn}' --output table

# Access Analyzerのアナライザーと検出結果
aws accessanalyzer list-analyzers \
  --query 'analyzers[].{name:name, type:type, status:status}' --output table
aws accessanalyzer list-findings --analyzer-arn <analyzer-arn> \
  --query 'findings[].{id:id, resource:resource, status:status}' --output table

# 組織SCPが許可するサービス基準のサービス最終アクセスレポート
aws iam generate-organizations-access-report \
  --entity-path o-abc1234567/r-ab12/ou-ab12-11111111/123456789012
```

Kubernetes上で動くワークロードなら、Podに付くロールとシークレットのローテーションを一緒に見る必要があります。シークレットがKubernetesへ入る経路は[Kubernetesシークレット管理の実務設計](/ja/posts/kubernetes-secrets-eso-vault-rotation-design/)で扱っています。

### 6.3 症状別トラブルシューティング

| 症状 | 原因 | 確認 | 対処 |
|---|---|---|---|
| IDポリシーにAllowがあるのに拒否 | SCP・RCP・Boundary・セッションポリシーの暗黙的な拒否 | CloudTrail `errorMessage`、シミュレーター | 止めている上限ポリシーを見つけて調整 |
| リソースポリシーを足したのにクロスアカウントで403 | 呼び出し側アカウントのIDポリシーにAllowがない | 両アカウントのCloudTrail | 呼び出し側IDポリシーにリソースARNのAllowを追加 |
| Boundaryを付けてもバケットに届く | バケットポリシーがセッションARNを直接許可 | `Principal`・`aws:PrincipalArn` | ロールARN基準に変えBoundaryで上限をかける |
| KMSだけ`AccessDenied` | キーポリシーがクロスアカウントのプリンシパルを許可しない | `aws kms get-key-policy` | キーポリシーにPrincipalと操作を追加＋呼び出し側IDポリシー |
| `DurationSeconds exceeds the MaxSessionDuration` | 要求寿命がロール設定より長い | `list-roles`の`MaxSessionDuration` | 要求値を下げるかロール設定を変更（最大12時間） |
| チェーンの`AssumeRole`だけ失敗 | ロールチェーンの1時間制限 | 要求した`DurationSeconds` | 3,600秒以下にし、チェーンの深さを削減 |
| `CreateRole`が拒否される | `iam:PermissionsBoundary`条件の不一致 | ポリシー条件とリクエストパラメータ | 指定BoundaryのARNを付けて要求 |
| `OutboundWebIdentityFederationDisabled` | アカウントで機能が無効 | `get-outbound-web-identity-federation-info` | コンソールまたは`enable-outbound-web-identity-federation` |
| `GetWebIdentityToken`の呼び出しが失敗 | グローバルSTSエンドポイントを使用 | 呼び出したendpoint | リージョンSTSエンドポイントで呼び出す |
| `SessionDurationEscalationException` | トークン寿命が残りセッションより長い | 現在のセッション失効時刻 | `DurationSeconds`を残りセッション内に |
| `OriginIdentity`・`Scope`で`ValidationException` | TIPコンテキストがない、audienceが2つ以上 | リクエストパラメータ | TIPセッションを使い、audienceを1つに |
| クロスパーティションの`AssumeRoleWithWebIdentity`が失敗 | audienceが2つ、同一パーティション、OIDCプロバイダーのclient ID欠落 | 対象の信頼ポリシー・プロバイダー | audienceを1つにし、プロバイダー登録と`issuer-host`条件を確認 |
| RCP適用後に組織内のサービス呼び出しが拒否 | `aws:PrincipalOrgID`がないサービスプリンシパルの呼び出し | CloudTrailとRCP条件 | `aws:PrincipalIsAWSService`の例外を明示 |
| `JWTPayloadSizeExceeded` | トークンのタグが多すぎる | 要求タグ数 | タグを減らす（最大50個） |

### 6.4 チェックリスト12項目

1. 人・CI・ワークロードに長期アクセスキーが残っていないか？（`get-credential-report`、`get-access-key-last-used`）
2. 組織の`FullAWSAccess`と`RCPFullAWSAccess`を残し、必要な拒否を別のポリシーで足しているか？
3. 管理アカウントにワークロードのリソースを置いていないか？（SCP・RCPは管理アカウントに適用されない）
4. RCPの対応サービス範囲を確認し、未対応サービスはリソースポリシー・SCPで補っているか？
5. ID境界（`aws:PrincipalOrgID`）とリソース境界（`aws:ResourceOrgID`）の両方を適用しているか？
6. サービスプリンシパルの呼び出しに`aws:SourceArn`・`aws:SourceAccount`（組織なら`aws:SourceOrgID`）を付けているか？
7. サードパーティのロールに一意な`sts:ExternalId`を要求し、ExternalIdなしで`AssumeRole`できるかを検証したか？
8. 委任されたロール作成に`iam:PermissionsBoundary`条件とBoundary変更の拒否を一緒に付けているか？
9. ロールの`MaxSessionDuration`とロールチェーンの1時間制限をワークロードの寿命に合わせているか？
10. Outbound Federationを使うなら、audience・寿命（300秒以下）・アルゴリズム（ES384）をポリシー条件で固定し、外部サービスのJWKSキャッシュ更新を確認したか？
11. クロスパーティション連携は許可するプロバイダー・パーティションと`aws:CrossPartitionSourceRegion`をRCP・SCPで絞っているか？
12. Access Analyzerの内部・外部アクセス分析を有効にし、`validate-policy`・`check-no-new-access`をCIに入れているか？

### 6.5 まとめ

この記事の結論は3つです。

第一に、**評価は層で行われる**。拒否はどのポリシーでも勝ち、許可はIDポリシー・リソースポリシー・Boundary・セッションポリシー・SCP・RCPをすべて通らなければなりません。`AccessDenied`に会ったら、まずCloudTrailの文でどの段階が止めたかを読み、RCPとロールチェーンを除いてシミュレーターで確認します。

第二に、**上限ポリシーは権限を与えない**。SCP・RCP・Permission Boundary・セッションポリシーはどれも最大値だけを決めます。権限はIDポリシーとリソースポリシーにしかなく、セッションARNを直接許可したリソースポリシーはBoundaryとセッションポリシーをすり抜ける点を覚えておきます。委任されたロール作成には`iam:PermissionsBoundary`条件とBoundary変更の拒否を一緒に付けます。

第三に、**長期キーをなくす経路が広がった**。AWS外のワークロードはRoles Anywhere、外部SaaSはOutbound Federation、別のAWSパーティションはOutbound Federationと`AssumeRoleWithWebIdentity`の組み合わせで、短期認証情報だけを使えます。クロスアカウントの`AssumeRole`は依然として中心で、`sts:ExternalId`・`aws:SourceAccount`・`aws:SourceArn`とロールチェーンの1時間制限を前提に設計します。
