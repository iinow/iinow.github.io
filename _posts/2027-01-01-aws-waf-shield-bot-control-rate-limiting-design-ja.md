---
layout: post
title: "AWS WAFとShieldの実務設計：2027年2月の料金改定、Rate-Basedルール、Bot・AIセキュリティ、Anti-DDoSまで"
summary: "2027年2月1日のAWS WAF料金改定と2,500 WCU、Rate-Basedルール、Bot・API・AI Security、Anti-DDoSルールグループ、Shield Advanced、ログのマスク設計を公式ドキュメントで整理します。"
image: /img/og/aws-waf-shield-bot-control-rate-limiting-design-ja.png
image_alt: "AWS WAFとShieldの実務設計：2027年2月の料金改定、Rate-Basedルール、Bot・AIセキュリティ、Anti-DDoSまで"
category: 開発
lang: ja
ref: aws-waf-shield-bot-control-rate-limiting-design
permalink: /ja/posts/aws-waf-shield-bot-control-rate-limiting-design/
---

<dl class="facts">
  <div><dt>リソース(月)</dt><dd>$7.30</dd></div>
  <div><dt>基本 100万</dt><dd>$0.60</dd></div>
  <div><dt>プレミアム 100万</dt><dd>$5.60</dd></div>
  <div><dt>含むWCU</dt><dd>2,500</dd></div>
</dl>

AWS WAFは名前だけ見るとファイアウォールですが、運用で実際に向き合うのはルール一覧ではなく、二つの問いです。このリクエストはどのルールで終わるのか、そしてそのリクエストにはいくらかかるのか。同じリクエストでも前段のルールで遮断されれば料金がゼロになったりプレミアム料金が付かなかったりし、プレミアムルールグループを後ろに置くか前に置くかで月額請求書が何倍にも変わります。

2026年11月23日、AWSは **AWS WAF simplified pricing** を発表しました。2027年2月1日の利用分から適用される新モデルは、web ACL・ルール・ルールグループ・キャパシティ・ボディ検査・CAPTCHA・Challengeの料金を廃止し、**保護リソース、基本リクエスト、プレミアムリクエスト** の三軸で課金します。同じ日に **API Security** と **AI Security** のマネージドルールグループ、そしてAPI Gatewayの **API Portal** が一般提供（GA）になりました。その前の2025年6月には **Anti-DDoSマネージドルールグループ（Anti-DDoS AMR）** が登場し、2026年6月15日にはAIボットに402を返す **AI traffic monetization** が加わりました。AWS Shield Advancedは2026年7月27日からAnti-DDoS AMRを自動適用してきており、従来のL7自動緩和は **2027年1月29日** に終了予定です。

この記事は、2026年12月下旬〜2027年1月初旬の公式ドキュメント（`docs.aws.amazon.com/waf/`、料金ページ、What's New、Security Blog）を確認し、実務設計の順に整理します。新料金は全リージョン共通で、旧料金とShield Advancedはリージョンごとに異なるため、ドル金額は断りがない限り米国東部（バージニア北部、`us-east-1`）基準です。

1. 2027年2月の料金改定 — 三軸課金、計算例、落とし穴
2. Protection pack（web ACL）とWCU — 評価順序、キャパシティ予算、ボディ検査の上限
3. Rate-Basedルール — 集計キー、評価ウィンドウ、Bot Controlとの違い
4. マネージドルール — Bot Control、Fraud Control、API Security、AI Security
5. AWS ShieldとAnti-DDoS AMR — 何を買い、何が無料か
6. ログ・データ保護・観測、トラブルシューティング、チェックリスト12項目

## 1. 2027年2月1日の料金改定 — 三軸課金と計算の落とし穴

### 1.1 三つの料金軸

2027年2月1日の利用分から、月額請求書は三項目の合計になります。2027年2月の請求書が新料金の最初の請求書で、お客様が切り替える設定はありません。

| 料金軸 | 単価と基準 |
|---|---|
| 保護リソース | リソースあたり1時間 `$0.01`（時間按分、730時間で月約 `$7.30`） |
| 基本リクエスト | AWS WAFが検査した100万リクエストあたり `$0.60`（遮断・許可・CAPTCHAなど結果を問わない） |
| プレミアムリクエスト | プレミアムルールグループが検査した100万リクエストあたり `$5.00`（基本料金に加算、合計 `$5.60`） |

**保護リソース** とは、web ACLに関連付けられたリソース一つひとつです。CloudFrontディストリビューション、Application Load Balancer、API Gateway REST APIステージ、AppSync GraphQL API、Cognitoユーザープール、App Runnerサービス、Verified Accessインスタンス、Amplifyアプリが該当し、CloudFront SaaS Managerのマルチテナントディストリビューションやテナント別のWebACLオーバーライドもそれぞれ別の保護リソースとして数えます。**web ACL一つにリソース10個を関連付ければ保護リソース10個** で、リソースがweb ACLに関連付いていた時間分だけ課金されます。

基本料金に含まれるものは次のとおりです。

- web ACL・ルール・ルールグループは無制限（カスタムルール、rate-basedルール、IP set、正規表現パターンsetを含む）
- プレミアムでないすべてのAWS Managed Rulesルールグループ — Core rule set、IP reputation、Known bad inputs、**Bot Control commonレベル**
- **Anti-DDoSマネージドルールグループ** によるL7 DDoS保護
- CAPTCHAとChallengeアクション
- 保護リソース種別がサポートする最大サイズまでのリクエストボディ検査
- web ACLあたり最大 **2,500 WCU**
- 100万リクエストあたりCloudWatch Logs（Standard・Infrequent Access表記）とVended Logsの取り込み500MB

プレミアムリクエスト料金が付くのは五つのルールグループだけです — **Bot Control targetedレベル、Fraud Control ATP、Fraud Control ACFP、API Security、AI Security**。サブスクリプション料金はなく、プレミアムルールグループの一つ以上がリクエストを検査すると `$5.00` が付きます。**複数のプレミアムルールグループが同じリクエストを検査しても、プレミアム料金はリクエストあたり1回** です。Bot Control targeted、API Security、AI Securityがすべて検査したリクエストも `$5.60` です。

逆に、前のルールが許可・遮断したリクエストや、scope-down文が除外したリクエストはプレミアムルールグループが検査しないので、プレミアム料金は付きません。たとえばカスタムルールが先に遮断したリクエストは `$0.60` だけです。そのためドキュメントは、プレミアムルールグループを他のルールの後ろに置き、ログイン・登録・`/api/*`・`/v1/chat/*` のようなパスに絞ることを勧めています。

もう一つの例外は **DDoS保護マネージドルールグループが遮断したリクエスト** です。このリクエストはAWS WAFリクエストとして課金されないため、Anti-DDoSルールグループはルール一覧の最上位に置くことを勧めています。ただしCountモードでは遮断しないので、この除外は適用されません。

### 1.2 2027年1月31日までの料金との比較

旧料金は2027年1月31日までの利用分に適用されます。新モデルでなくなる項目と比べると整理しやすいです。

| 項目 | 2027年1月31日まで（旧） |
|---|---|
| Web ACL | 月 `$5.00`（時間按分） |
| ルール・ルールグループ・マネージドルールグループ | 各月 `$1.00`（時間按分） |
| リクエスト | 100万件 `$0.60` + 基本1,500 WCUを超える500 WCUごとに `$0.20` + 基本ボディ上限を超える16KBごとに `$0.30` |
| CAPTCHA・Challenge | CAPTCHA 1,000回試行あたり `$0.40`、Challenge応答100万件あたり `$0.40` |
| Bot Control Common | web ACLあたり月 `$10.00` + 100万件あたり `$1.00`（最初の1,000万件無料） |
| Bot Control Targeted | web ACLあたり月 `$10.00` + 100万件あたり `$10.00`（最初の100万件無料、Common含む） |
| Fraud Control ATP・ACFP | ルールグループあたりweb ACLあたり月 `$10.00` + 最初の200万件 `$1,000`/100万 → 次の300万 `$700` → 次の1,000万 `$400` → 次の1,500万 `$200` → 次の1,000万 `$50` |
| API・AI Security | 100万件あたり `$5.00`（サブスクリプションなし、基本料金に加算） |
| Marketplaceのマネージドルールグループ | 販売者の別途料金 |

変わるのは価格表だけではありません。設計の習慣も変わります。以前はweb ACLを一つ増やせば月 `$5`、ルールを一つ増やせば月 `$1`、1,500 WCUを超えるとリクエスト単価の割増が付きました。今は **リソースの数が費用を左右** し、ルール・キャパシティ・ボディサイズはリクエスト単価に影響しません。代わりに、プレミアムルールに届くトラフィックの割合がそのまま費用になります。

### 1.3 計算例と落とし穴

公式料金ページの例と同じ計算です（月730時間）。

| シナリオ | 月額 |
|---|---|
| ALB 1台、月2,000万リクエスト、web ACL 1つ | `$7.30 + $12.00 = $19.30` |
| ALB 50台で共有するweb ACL 1つ、月200万リクエスト | `$7.30 × 50 + $1.20 = $366.20` |
| web ACL 3つ（各リソース1つ）3,500万リクエスト、Bot Control targetedが全件検査 | `$21.90 + $21.00 + $175.00 = $217.90` |
| 同じトラフィックで前段ルールが80%を処理しtargetedは20%だけ検査 | `$21.90 + $21.00 + $35.00 = $77.90` |
| 月4,000万リクエスト、ログイン（ATP）・登録（ACFP）ページの320万件だけプレミアム検査 | `$7.30 + $24.00 + $16.00 = $47.30` |
| 月5,000万リクエスト、基本料金のみ（プレミアムなし） | `$7.30 + $30.00 = $37.30` |

見積もりが外れるのは次のような点です。

- **リソース数を数えないと予想が外れます。** ALB 50台を1つのweb ACLにまとめても保護リソースは50個です。逆にCloudFrontを前に置き、オリジンのALBをCloudFrontからのみアクセスできるよう閉じていれば、web ACLをCloudFrontにだけ関連付けてリソース数を減らせます。Shield Advancedのドキュメントも、CloudFront背後のELBがCloudFrontのトラフィックだけを受けるならCloudFrontだけ守ればよいと案内しています。
- **プレミアム料金は検査されたリクエストにだけ付きます。** Bot Control targetedを全リクエストに掛けると全件が `$5.60` になります。前段で遮断・許可されるリクエストを除き、20%だけをtargetedに送れば `$77.90` 程度に下がります。
- **scope-downは費用と精度の両方を削ります。** API Securityはscope-downで除外したトラフィックをベースライン学習からも外すため、守るべきエンドポイントはサンプリングせず全体を狭く指定するようドキュメントは強調しています。
- **WCUとボディサイズはリクエスト単価に影響しません。** 2,500 WCUまでは含まれ、それ以上はService Quotasで増枠申請し、リクエスト単価は変わりません。ボディ検査上限を64KBに上げても追加のリクエスト料金はありません。
- **ログ500MBは「100万リクエストあたり」です。** それ以上にログを残せばCloudWatch Logs・S3・Firehoseの送り先料金が別に掛かります。2027年2月以前は、ログ料金はWAF料金と完全に別でした。
- **MarketplaceのマネージドルールグループとAI traffic monetizationは別枠です。** Marketplaceルールは販売者の料金が加算され、AI traffic monetizationは追加料金なしですがCloudFrontに関連付けたweb ACLでしか動きません。

### 1.4 Shield AdvancedとCloudFront定額プランはそのまま

料金改定の範囲を誤解しやすいのがShield AdvancedとCloudFrontです。

- **Shield Advancedの契約者は価格と権利が変わりません。** Shield Advancedの保護リソースについて、web ACLあたり最大1,500 WCUとDDoS保護マネージドルールグループ、月最大 **500億件**（支払者アカウント組織の合計）のAWS WAFリクエストが引き続き無料です。追加料金になるのはプレミアムリクエストだけで、Common Botはサブスクリプション料金と100万件あたり `$1.00`、Targeted Botはサブスクリプション料金と `$10.00`、AI・API Securityは `$5.00` です。
- **CloudFront定額プラン** はAWS WAFを固定月額に含みます。トラフィックの少ないCloudFrontディストリビューションを多数守るなら定額プランと比較するよう料金ページは案内しています。プランごとのWAFルール数やWeb ACLの制約はCloudFrontの実務設計の記事で整理しているので、そちらも参照してください。
- **AI traffic monetization** はAWS WAFのお客様に追加料金なしで提供されます。ただしCloudFrontに関連付けたweb ACLでのみ、Bot Control（CommonまたはTargeted）が有効な場合に動作します。

```mermaid
flowchart TB
  T["月3,500万リクエスト"] --> R{"プレミアム検査率"}
  R -->|"100%"| X["全件検査 $217.90"]
  R -->|"20%"| Y["20%検査 $77.90"]
  X --> Z["前段ルールで比率を削減"]
  Y --> Z
```

### 1.5 課金インベントリのコマンド

料金改定の前にやるべきことは、アカウントにweb ACLがいくつあり、リソースが何個付いていて、プレミアムルールがどこにあるかを数えることです。複数アカウントなら組織単位で回します。

```bash
# リージョン別のweb ACL一覧（CloudFront用global web ACLはus-east-1で照会）
aws wafv2 list-web-acls --scope REGIONAL --region ap-northeast-1 \
  --query 'WebACLs[].[Name,ARN]' --output table

# web ACLに関連付いたリソース数 → 保護リソース料金（1時間あたり $0.01）
aws wafv2 list-resources-for-web-acl \
  --web-acl-arn arn:aws:wafv2:ap-northeast-1:111122223333:regional/webacl/prod-edge/EXAMPLE1 \
  --query 'ResourceArns' --output json

# web ACL本体でWCUとルール構成を確認
aws wafv2 get-web-acl --name prod-edge --scope REGIONAL \
  --id EXAMPLE1 --region ap-northeast-1 \
  --query 'WebACL.{Capacity:Capacity, Rules:Rules[].{Name:Name,Priority:Priority,Statement:Statement.ManagedRuleGroupStatement.Name}}'
```

CloudFront用のglobal web ACLは `--scope CLOUDFRONT --region us-east-1` で照会します。Shield Advancedの月額 `$3,000`、データ転送アウト料金、1年契約、Business・Enterprise Supportの要件は5章で続けて整理します。

## 2. Protection pack（web ACL）とWCU — 評価順序、キャパシティ予算、ボディ検査

### 2.1 ルールは優先度順に動き、終了アクションで止まる

公式ドキュメントはweb ACLを **protection pack（web ACL）** と呼びます。名前だけでなく、「保護の束」という見方が新料金モデルに合っています。web ACL内のルールとルールグループは **優先度の数字が小さいものから** 評価されます。

- `Block`・`Allow`・`CAPTCHA`・`Challenge` などの終了アクションが出ると、そのリクエストの評価は終わります。`Count` は記録だけして次のルールへ進みます。
- マネージドルールグループ内の一つのルールが終了アクションを出すと、そのグループの残りのルールとweb ACLの後続ルールは評価されません。ルールグループでCountにオーバーライドしたルールは「一致したが通過」として記録され、評価は続きます。
- 前のルールが付けた **ラベル** は後ろのルールから一致させられます。Bot Controlが `awswaf:managed:aws:bot-control:bot:category:...` などのラベルを付けると、後続のラベル一致ルールやrate-basedルールの `LabelNamespace` キーがこれを使えます。
- どのルールにも一致しないリクエストは、web ACLの **デフォルトアクション**（AllowかBlock）を受けます。

運用で推奨する順序はこうです。① 必須のAllowルール（許可IP、ヘルスチェックパス）② **Anti-DDoSルールグループ** ③ カスタムのIP遮断・許可 ④ rate-basedルール ⑤ Core rule set・Known bad inputs・IP reputationなどの基本ルール ⑥ Bot Control・Fraud Control・API Security・AI Securityなどのプレミアムルール（パス別scope-down）の順です。Anti-DDoSを最上位に置くのはトラフィックのベースラインを最も多く観測させるためで、プレミアムルールを後ろに置くのは費用のためです。

```mermaid
flowchart TB
  REQ["クライアント要求"] --> ALLOW["許可IP・パスルール"]
  ALLOW -->|"Allow"| ORG["オリジンへ転送"]
  ALLOW --> ADD["Anti-DDoSルール群"]
  ADD -->|"Block"| B403["403 遮断"]
  ADD --> RB["Rate-Basedルール"]
  RB -->|"上限超過"| B429["429 遮断"]
  RB --> BASE["Core・IP評判ルール"]
  BASE --> PREM["Bot・API・AIルール"]
  PREM --> ORG
  PREM -->|"Block"| B403
```

### 2.2 WCU予算 — 5,000は上限、2,500は含まれる容量

WCU（web ACL capacity units）は、ルールやルールグループが実行に使うリソースを計量した値です。アカウント・リージョンごとのデフォルトのquotaは、web ACL 100個、ルールグループ100個、IP set 100個、正規表現パターンset 10個で、web ACLあたり毎秒リクエスト数は100,000（CloudFrontはCloudFront側の上限）です。**web ACLとルールグループ一つのWCU上限は5,000で固定** であり、増やせません。

| ルール・ルールグループ | WCU |
|---|---|
| Core rule set（`AWSManagedRulesCommonRuleSet`） | 700 |
| Known bad inputs（`AWSManagedRulesKnownBadInputsRuleSet`） | 200 |
| Admin protection | 100 |
| Amazon IP reputation list | 25 |
| Anonymous IP list | 50 |
| Bot Control（`AWSManagedRulesBotControlRuleSet`） | 50 |
| Fraud Control ATP / ACFP | 各&nbsp;50 |
| Anti-DDoS（`AWSManagedRulesAntiDDoSRuleSet`） | 50 |
| API Security（`AWSManagedRulesAPISecurityRuleSet`） | 500 |
| AI Security（`AWSManagedRulesAISecurityRuleSet`） | 400 |
| Rate-Basedルール | 基本2+30/キー |

たとえばCore 700 + Known bad inputs 200 + IP reputation 25 + Anonymous IP 50 + Bot Control 50 + Anti-DDoS 50 + rate-based 2つ（カスタムキー2つずつ → 62 × 2）+ ATP 50 + API Security 500 + AI Security 400を一つのweb ACLに入れると約2,150 WCUです。2,500の内含容量に収まりますが、ここにカスタムルールや正規表現マッチングが加わるとすぐ2,500を超えます。新料金では2,500超もService Quotasの増枠で使え、リクエスト単価は上がりませんが、5,000の絶対上限はそのままです。

予算を組むときに覚えておきたい規則が二つあります。**ユーザー定義ルールグループのキャパシティは作成時に決まり、後から変更できません。** 後でルールを追加する予定なら余裕を持たせます。そしてルールグループがweb ACLで占めるWCUは、中のルールの合計ではなく **作成時に決めたキャパシティ設定値** です。ルール一覧のWCU合計は `CheckCapacity` APIで事前に計算できます。

```bash
aws wafv2 check-capacity --scope REGIONAL --region ap-northeast-1 \
  --rules file://waf-rules.json --cli-binary-format raw-in-base64-out
```

### 2.3 ボディ検査の上限 — デフォルト8KB・16KB、最大64KB

WAFはリクエスト全体を見ません。ホストサービスがWAFに渡す量には上限があります。

| リソース | デフォルト → 最大 |
|---|---|
| AppSync | 8&nbsp;KB（固定） |
| Application Load Balancer | 8&nbsp;→&nbsp;64&nbsp;KB |
| CloudFront、API Gateway REST、Cognito、App Runner、Verified Access、AgentCore Gateway、ELB for Envoy | 16&nbsp;→&nbsp;64&nbsp;KB |
| ヘッダー / Cookie | 8&nbsp;KB・200&nbsp;個 |

- **引き上げ単位**：ALBは8・16・32・48・64 KB、CloudFrontなどは16・32・48・64 KBです。ヘッダー・Cookieは8 KB・200個までで、単一ヘッダーを指定するとこの制限なしに全体の値を検査します。
- **gRPCトラフィックはボディ検査ルールを無視します。** CloudFrontやALBのweb ACLでボディ検査ルールを有効にしてもgRPCリクエストには適用されず、他のルールだけが適用されます。
- **オーバーサイズの扱い** はルール文ごとに `Continue`（上限内だけ見て続行）、`Match`（一致とみなす）、`No match`（不一致とみなす）から選びます。コンソールでは必ず選択が要り、API・CLIのデフォルトは `Continue` です。Blockルールに `Match` を使うと上限を超えたリクエストが遮断されます。
- ALBのHTTP/2ターゲットグループには **WAF HTTP/2検査タイミング** の設定があります。デフォルトは `Inspect immediately` で、応答を先に待つ双方向ストリーミングでなければ、標準的なリクエスト-応答アプリには `Inspect after sufficient data` が推奨されます。

```hcl
resource "aws_wafv2_web_acl" "edge" {
  name  = "prod-edge"
  scope = "CLOUDFRONT"

  default_action { allow {} }

  # ボディ検査上限を64KBに引き上げる（2027-02以降、追加のリクエスト料金なし）
  association_config {
    request_body {
      cloudfront {
        default_size_inspection_limit = "KB_64"
      }
      api_gateway {
        default_size_inspection_limit = "KB_64"
      }
      alb {
        default_size_inspection_limit = "KB_64"
      }
    }
  }

  rule {
    name     = "anti-ddos"
    priority = 10
    override_action { none {} }
    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesAntiDDoSRuleSet"
        vendor_name = "AWS"
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "anti-ddos"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "aws-core"
    priority = 50
    override_action { none {} }
    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesCommonRuleSet"
        vendor_name = "AWS"
        rule_action_override {
          name = "SizeRestrictions_BODY" # 8KB超のアップロードを許可
        }
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "aws-core"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "login-rate"
    priority = 100
    action {
      block {
        custom_response {
          response_code = 429
          custom_response_body_key = "too-many"
          response_header {
            name  = "Retry-After"
            value = "60"
          }
        }
      }
    }
    statement {
      rate_based_statement {
        limit              = 30
        evaluation_window_sec = 300
        aggregate_key_type = "CUSTOM_KEYS"
        custom_key {
          forwarded_ip { }
        }
        custom_key {
          uri_path { }
        }
        scope_down_statement {
          byte_match_statement {
            search_string         = "/api/login"
            positional_constraint = "EXACTLY"
            field_to_match { uri_path {} }
            text_transformation {
              priority = 0
              type     = "NONE"
            }
          }
        }
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "login-rate"
      sampled_requests_enabled   = true
    }
  }

  custom_response_body {
    key          = "too-many"
    content      = "{\"error\":\"too_many_requests\"}"
    content_type = "APPLICATION_JSON"
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "prod-edge"
    sampled_requests_enabled   = true
  }
}
```

`rule_action_override` に `action_to_use` を付けないとCountへのオーバーライドになります。上の例のようにCore rule setの `SizeRestrictions_BODY`（8KB超のボディを遮断）をCountに変えれば、ボディ上限を64KBに上げたうえで大きなJSONやファイルアップロードがそのまま通ります。

### 2.4 そのほか引っかかりやすいquota

- 文字列一致・正規表現パターンは200文字、ルール文あたりテキスト変換10個、IP setあたりCIDR 10,000個
- カスタム応答ボディ定義あたり4KB、web ACL・ルールグループあたりカスタム応答ボディ合計50KB、カスタムヘッダー10個
- web ACLあたりのリソース関連付けはリソース種別ごとに100個（ALB・API Gateway REST・Cognito・AppSync・App Runner・Verified Access・Amplify・AgentCore Gateway・ELB for Envoy）
- アカウント・リージョンあたりweb ACL 100個、ルールグループ100個。組織全体で `ListResourcesForWebACL` を頻繁に呼ぶと組織quota（リージョンごとに毎秒6〜12件）に当たります

## 3. Rate-Basedルール — 集計キー、評価ウィンドウ、Bot Controlとの違い

### 3.1 上限と動作

Rate-Basedルールは「同じ集計インスタンスのリクエストが上限より速く来ているか」を見ます。

| 項目 | 値 |
|---|---|
| web ACLあたり最大数 / ルールグループあたり最大数 | 10 / 4 |
| 最小上限値 | 10（最大20億） |
| ルールあたりレート制限できる一意なIP | 10,000 |
| 評価ウィンドウ（`EvaluationWindowSec`） | 60・120・300（デフォルト）・600秒 |
| 計算間隔 | 約10秒ごと |
| 集計種別（`AggregateKeyType`） | `IP`、`FORWARDED_IP`、`CONSTANT`、`CUSTOM_KEYS` |
| カスタム集計キー | 最大5個、キーごとに+30 WCU（基本2 WCU） |
| アクション | Block、Count、CAPTCHA、Challenge（Allow不可） |

見落としやすい動作は次のとおりです。

- **ルールをネストできません。** Rate-Based文はweb ACLまたはルールグループに直接入れ、`NotStatement`・`OrStatement` の中には入れられません。
- **集計キーの構成要素が欠けたリクエストは評価から外れます。** たとえばヘッダーキーを使うのにそのヘッダーがないリクエスト、Forwarded IPを使うのに指定ヘッダーがないリクエストは数えられず、ルールも適用されません。`ForwardedIPConfig` の `FallbackBehavior`（`MATCH`/`NO_MATCH`）は「ヘッダーはあるがIPとして読めないとき」の扱いを決めます。ヘッダー自体がなければルールは適用されません。
- **設定を変えるとカウントが初期化されます。** 使用中のルールの上限・集計キー・評価ウィンドウを変えると、最大1分ほどレート制限が止まることがあります。デプロイの時間帯を考えるときに折り込みます。
- **反応まで通常30〜50秒、長ければ数分** かかります。ドキュメントの比較表の値で、CloudFront・ALBの前段で体感する遮断は計算間隔（約10秒）と合わせてこれより短いことがあります。
- **CAPTCHA・Challengeは有効なトークンがあれば通します。** 上限超過中でも有効なトークンが付いたリクエストはCountのように次のルールへ進みます。ブラウザ利用者は使い続け、ボットだけを止めるのに使えます。
- **IP・Forwarded IPだけで集計する場合**、現在レート制限中のIP一覧を `GetRateBasedStatementManagedKeys` で取得できます。カスタムキーの組み合わせではこのAPIは使えません。

### 3.2 集計キーの種類

`CUSTOM_KEYS` で選べるキーは次のとおりです。IP・Forwarded IPをカスタムキーにする場合は、他のキーを一つ以上併記する必要があります（IP単独なら `IP`・`FORWARDED_IP` の集計種別）。

| キー | 集計単位 |
|---|---|
| `IP` / `ForwardedIP` | 送信元IP / 指定ヘッダーの先頭IP |
| `Header` / `Cookie` | 指定ヘッダー・Cookieの値 |
| `QueryArgument` / `QueryString` | 指定クエリ引数の値 / クエリ文字列全体 |
| `UriPath` / `HTTPMethod` | URIパス / HTTPメソッド |
| `JA3Fingerprint`、`JA4Fingerprint` | TLSフィンガープリント |
| `LabelNamespace` | 前のルールが付けたラベルの名前（名前空間別） |
| `ASN` | 送信元・転送IPの自律システム番号 |
| `CONSTANT`（集計種別） | scope-downに一致する全リクエストを一つに集計 |

`JA3Fingerprint`・`JA4Fingerprint` は送信元IPを変えながら来る分散ボットをまとめるのに、`ASN` はクラウド事業者の帯域全体をまとめるのに使います。`LabelNamespace` はBot Controlのラベルと組み合わせられ、「unverifiedボットのラベルが付いたリクエストだけをセッションごとに制限する」といったルールが作れます。

### 3.3 CUSTOM_KEYSの例 — ログインパスをIP+パスで制限する

```json
{
  "Name": "login-rate",
  "Priority": 100,
  "Action": { "Block": {} },
  "Statement": {
    "RateBasedStatement": {
      "Limit": 30,
      "EvaluationWindowSec": 300,
      "AggregateKeyType": "CUSTOM_KEYS",
      "CustomKeys": [
        { "ForwardedIP": {} },
        { "UriPath": {} }
      ],
      "ForwardedIPConfig": {
        "HeaderName": "X-Forwarded-For",
        "FallbackBehavior": "NO_MATCH"
      },
      "ScopeDownStatement": {
        "ByteMatchStatement": {
          "SearchString": "/api/login",
          "FieldToMatch": { "UriPath": {} },
          "TextTransformations": [{ "Priority": 0, "Type": "NONE" }],
          "PositionalConstraint": "EXACTLY"
        }
      }
    }
  }
}
```

`ForwardedIPConfig` はALB・CloudFrontの背後で、前段プロキシが付ける `X-Forwarded-For` から本当のクライアントIPで集計するために使います。その際、プロキシがヘッダーを上書きするか（上書きしないとクライアントが値を偽装できる）を必ず確認します。CloudFrontはクライアントIPを `CloudFront-Viewer-Address` ヘッダーで提供します。

### 3.4 実務パターン

- **ログイン・登録はIP+パスで狭く。** IPあたり5分に30回程度にし、超過時は `429` と `Retry-After` を返します。IPを変えるアカウント狙いの攻撃はFraud Control ATPが担います。
- **検索・一覧APIはAPIキーやパス引数で。** `Header`（`x-api-key`）+ `UriPath` の組み合わせなら、同じIPを共有する社内NATの背後にいる複数クライアントを分けられます。
- **まずCount、ラベルとログで確認。** 正常トラフィックのP99から上限を決め、Countでラベルを付けてCloudWatch指標を見てからBlockへ上げます。
- **分散攻撃はIPルール一つで止まりません。** IPあたりの制限は10,000 IPまでなので、ボットネットはBot Control targetedのトークンベース制限かAnti-DDoS AMRに任せます。

### 3.5 Rate-BasedとBot Control targetedの比較

ドキュメントの比較表を実務向けにまとめると次のとおりです。

| 項目 | Rate-Basedルール · Bot Control targeted |
|---|---|
| ベースライン | Rate-Basedは過去のベースラインなし。Bot Controlは直近5分の動的しきい値 |
| 緩和までの遅れ | Rate-Basedは通常30〜50秒（長ければ数分）。Bot Controlは通常10秒未満 |
| 対象 | Rate-BasedはIP・ヘッダー・パスなど設定可。Bot ControlはIPとクライアントセッション |
| 低トラフィック検知 | Rate-Basedは最小10件から。Bot Controlは遅いスクレーパーなどのパターン検知に適する |
| しきい値の調整 | Rate-Basedは可。Bot Controlは不可 |
| デフォルトアクション | Rate-Basedはコンソール既定Block（APIは必須指定）。Bot ControlはトークンなしChallenge、セッション高負荷CAPTCHA |
| 分散攻撃への耐性 | Rate-BasedはIP 10,000個が上限。Bot ControlはIP・トークン合計50,000個 |
| 料金 | Rate-Basedは基本リクエスト料金に含む。Bot Control targetedはプレミアムリクエスト料金 |

## 4. マネージドルール — Bot Control、Fraud Control、API Security、AI Security

### 4.1 ルールグループの選択表

| ルールグループ | WCU・料金 |
|---|---|
| Core rule set、Known bad inputs、Admin protection | 700・200・100、基本に含む |
| Amazon IP reputation、Anonymous IP list | 25・50、基本に含む |
| Bot Control Common | 50、基本に含む |
| Bot Control Targeted | 50、プレミアムリクエスト `$5.00`/100万 |
| Fraud Control ATP、ACFP | 各50、プレミアムリクエスト `$5.00`/100万 |
| Anti-DDoS | 50、基本に含む（ただし遮断したリクエストはリクエスト料金から除外） |
| API Security | 500、プレミアムリクエスト `$5.00`/100万 |
| AI Security | 400、プレミアムリクエスト `$5.00`/100万 + Bedrock Guardrails呼び出し料金 |

### 4.2 Bot Control — CommonとTargeted

Bot Controlには二つのレベルがあります。**Common** はスクレイピングフレームワーク・検索エンジン・自動化ブラウザのように名乗るボットを静的なリクエスト分析で検知してラベルを付け、検証できないボットを遮断します。**Targeted** はCommonを含み、`TGT_` 接頭辞のルールでブラウザ尋問、フィンガープリント、行動ヒューリスティック、機械学習（`TGT_ML_`）を加えます。

- **動的レート制限。** トークンを使うtargetedルールは直近5分のベースラインからしきい値を決め、通常10秒未満で反応します。トークンがなければ `Challenge`、ひとつのセッションで高負荷なら `CAPTCHA` が既定です。
- **ラベル。** ボット名（`bot:name:googlebot`）、カテゴリ（`bot:category:search_engine`）、運営者（`bot:organization:openai`、`bot:vendor:openai`）、検証状態（`bot:verified`、`bot:unverified`）、Web Bot Authの結果（`web_bot_auth:verified|failed|expired|unknown_bot`）、AIボットの意図（`bot:intent:train_ai|search|ai_assistant|content_optimization`、バージョン4.1以降）、トークン出所の不一致（`token_provenance:ip_category_mismatch:...`）などです。
- **AIエージェントの区別。** `bot:intent:train_ai`（学習収集）、`bot:intent:search`（検索インデックス）、`bot:intent:ai_assistant`（ユーザーの代わりに取得するアシスタント・ブラウザエージェント）、`bot:intent:content_optimization` をラベルで分けられ、検索ボットは許可して学習ボットだけ課金・遮断するルールを作れます。
- **AI traffic monetization** はこのラベルの上に乗ります。Bot Controlが有効なCloudFront関連web ACLで `MONETIZE` アクションを使うと、支払い認可のないAIエージェントにHTTP `402 Payment Required` とx402形式の価格表（USDC、Base・Solanaなど）を返します。人のブラウザはこの402を処理できないため、必ずボットラベルと組み合わせて使います。

Targetedは料金が掛かるぶん、名乗らないボットや遅いスクレーパーを捕まえ、Commonは基本料金に含まれます。新料金ではCommonから始めてログを見て、パスごとにTargetedを絞るのが合っています。

### 4.3 Fraud Control ATP・ACFP — ログインと登録

- **ATP（Account Takeover Prevention）** はログインエンドポイントのパスとユーザー名・パスワードのフィールド位置を設定してログイン要求を検査します。流出した資格情報データベースと照合し、IP・セッション単位で不審なログインをまとめます。CloudFrontディストリビューションでは応答検査も行い（非同期なので遅延は増えず、HTTP/3は対象外）、ログイン失敗率でセッションやIPを一時遮断できます。**Cognitoユーザープールには使えません。**
- **ACFP（Account Creation Fraud Prevention）** は登録・アカウント作成エンドポイントを対象に、トークンで集めたブラウザ・操作情報、IP・セッション・電話番号・住所の集計、流出資格情報の照合で不正登録を防ぎます。
- どちらもWCU 50でscope-downに対応します。プレミアムリクエスト料金 `$5.00`/100万が付くので、ログイン・登録パスに必ず絞ります。

### 4.4 API Security — JWT構造と行動ベースライン

2026年11月23日に一般提供になった `AWSManagedRulesAPISecurityRuleSet`（WCU 500）は、正常に見えるAPI呼び出しに紛れる攻撃 — **BOLA（オブジェクトレベル認可の回避）、資格情報スタッフィングやトークン改ざん、API偵察・列挙** — を捕まえます。

- **決定論的ルール（単一リクエスト、学習なし）** は `Authorization` ヘッダーのJWT構造から `alg: none`、空のシグネチャ、トークンに埋め込まれた鍵・証明書チェーン、リモート鍵URL（`jku`）、`kid` インジェクションなどの攻撃構成を見ます。**シグネチャ自体は検証しません** — 検証はアプリの仕事です。トークンは `Authorization` ヘッダーからのみ読み、Cookie・ボディ・暗号化されたトークンは見ません。
- **行動検知** はクライアントの活動を保護リソースごとに学習したベースラインと比べ、BOLA、列挙、`Authorization` ヘッダー由来の資格情報スタッフィング、パス・パラメータのファジングを見つけます。ベースラインには通常1日ほどの正常トラフィックが必要で、1〜2週間かけて精度が上がります。ベースラインは12時間ごと（高トラフィックではより頻繁）に更新され、約2週間より古いトラフィックは外れます。
- **信頼度。** 行動検知は複数の独立した証拠が一致しないと出ません。Highは既定でBlock、Medium・Lowは既定でCountです。**HighはIP以外でもクライアントを識別できる必要があります**（AWS WAFは送信元IPと `Authorization` ヘッダーのハッシュでクライアントを識別）。認証しないクライアントはIPだけで識別されるため、どれだけ疑わしくてもMedium止まりで遮断されません。
- **行為者ラベル。** あるエンドポイントで検知に当たると、`awswaf:managed:aws:api-security:<stage>:actor_identity:<tier>` ラベルが約5分のスライディングウィンドウでそのクライアントの後続リクエストに付きます。`APISecurityActorIdentityHigh` ルールがHighの行為者ラベルを持つリクエストをweb ACL全体で遮断します。
- **ラベル形式。** 行動検知は `awswaf:managed:aws:api-security:<stage>:<finding>:<confidence>`、決定論的ルールは `<stage>:<check>[:<location>]` です。stageは `attack`・`recon`・`warning` で、`attack:alg_none:jwt_header` のような単一リクエスト検知にはconfidenceがありません。
- **対応リソース。** CloudFront、ALB、API Gateway REST APIのみ。RESTのみでWebSocket・ストリーミングは非対応です。**Firewall ManagerのAWS WAFポリシーでは非対応です。**
- **API Portal。** API Gatewayの新機能（2026年11月23日GA、32リージョン）で、CloudFront・ALB・API Gateway背後のAPIをトラフィックログと設定から自動で見つけて分類し、ゾンビ・シャドウAPIやAIエンドポイント（LLM・MCP・A2A）を識別します。WAFの検知イベントも各APIの詳細ページに集約されます。

運用の順序はこうです。行動検知をCountにしておいてベースラインを育て（約1日）、検知結果を見てからHighだけBlockに上げます。scope-downで範囲を絞るときは、守るエンドポイント全体を指定し、サンプリングしません。

### 4.5 AI Security — LLM・MCP・A2AとBedrock Guardrails

`AWSManagedRulesAISecurityRuleSet`（WCU 400、バージョン1.0）はLLM推論、MCP、A2Aのトラフィックを認識してプロトコル違反を遮断し、設定を有効にすると内容をAmazon Bedrock Guardrailsで検査します。

**第1段 — トラフィック認識。** リクエストを `traffic:recognized_llm`、`traffic:recognized_mcp`、`traffic:recognized_a2a`、`traffic:not_recognized` にラベルします。LLMはOpenAI（`chat_completions`、`responses`、`completions`、`images_edits`、`images_generations`、`audio_speech` など）、Anthropic（`messages`、`complete`）、Google Gemini、Ollamaの推論呼び出しを認識します。埋め込み・画像バリエーション・音声文字起こしなどは認識のみで検査しません。**Amazon Bedrock自身のランタイムAPI（`Converse`、`InvokeModel`）は認識しません。** これらはBedrock Guardrailsが本来守るので、ガードレールを直接付けます。

**第2段 — プロトコル検査。** MCPは `2025-06-18`、`2025-11-25`、`2026-07-28` を認識し（2024-11-05・2025-03-26は非認識）、A2Aはバージョン1.0のみ認識します。検査は二水準です。

| 水準 | 既定の動作と例 |
|---|---|
| Baseline | **Block**。MCPのルートがJSONオブジェクトでない、`Mcp-Method` ヘッダーと本文の `method` が不一致、プロトコルバージョン不一致、A2Aの `role` 値の誤りなど |
| Strict | **Count**。`jsonrpc` が `2.0` でない、`method`・`Mcp-Method`・`Mcp-Name` の欠落、`tools/call` に名前なし、A2Aの必須フィールド・task id欠落など |

**第3段 — 内容検査（任意）。** ルールグループの構成 `ManagedRuleGroupConfigs` に `AWSManagedRulesAISecurityRuleSet.BedrockGuardrails` を入れます。三つのメンバーのうちちょうど一つを選びます — `Disable`（内容検査オフ、プロトコル検査は継続）、`ProtectRequestOnly`（リクエストのみ）、`ProtectRequestAndResponse`（リクエストと応答）。IAMロールを渡すと、AWS WAFがそのロールでBedrockの `InvokeGuardrailChecks` APIを呼びます。別のguardrailリソースは作らず、検査項目とカテゴリは変更できません。

- **検査項目と既定動作。** プロンプト攻撃（ジェイルブレイク・プロンプトインジェクション・システムプロンプト漏えい）はHighが **Block**、コンテンツフィルター（暴力・憎悪・性的・不正行為・侮辱）はリクエストのLLM・A2Aのみ、機密情報（パスワード・AWSキー・メール・カード番号など9種）は応答のみに適用され、既定はCountです。
- **スコア帯。** BedrockのスコアをHigh（0.8以上）、Medium（0.6以上）、Low（0より大）、所見なし（0）に分けます。応答の機密情報は最大1,000エンティティまで返し、超えると `response:guardrails:sensitive_information:truncated` ラベルが付きます。
- **応答検査の注意。** `ProtectRequestAndResponse` で応答検査経路に内部エラーが起きると、クライアントはアプリの応答ではなくエラーを受け取ります。ルールオーバーライドで通すことはできません。応答段階のBlockは403でカスタム応答を無視し、応答段階のラベルはCloudWatch指標にだけ現れ、自前のルールやログには出ません。
- **リージョン。** バージニア北部、オハイオ、オレゴン、ロンドン、ストックホルム、東京、シドニー、およびCloudFrontでのみ利用できます（Bedrockが `InvokeGuardrailChecks` を提供するリージョン）。CloudFront関連のweb ACLは最も近い対応リージョンに内容を送り、どのリージョンに行くかは選べません。ソウルリージョンのweb ACLには入れられません。
- **料金と失敗。** プレミアムリクエスト料金 `$5.00`/100万に加え、AWS WAFが渡したロールで呼ぶAmazon Bedrockの料金とquotaがアカウントに掛かります。失敗すると `guardrails:call_failed`（`access_denied`、`throttling`、`service_unavailable`）、検査する内容がなければ `guardrails:not_assessed` が付き、既定はCount（通過）です。遮断するには `Guardrails_CallFailed` をBlockにオーバーライドします。
- **ロールのポリシー。** `bedrock:InvokeGuardrailChecks`（Resource `*`）を許可し、信頼ポリシーは `wafv2.amazonaws.com` に `aws:SourceAccount`・`aws:SourceArn` 条件を付けます。呼び出し元には `iam:PassRole` が必要で、別アカウントのロールは `Cross-account pass role is not allowed` で拒否されます。
- **対応リソースと上限。** CloudFront、ALB、API Gateway RESTのみ。ボディ検査上限内の内容だけを検査します（ALB既定8KB、CloudFront・API Gateway既定16KB、最大64KB）。Firewall Managerでは非対応です。

```json
{
  "Name": "AI-Security",
  "Priority": 200,
  "Statement": {
    "ManagedRuleGroupStatement": {
      "VendorName": "AWS",
      "Name": "AWSManagedRulesAISecurityRuleSet",
      "ManagedRuleGroupConfigs": [
        {
          "AWSManagedRulesAISecurityRuleSet": {
            "BedrockGuardrails": {
              "ProtectRequestAndResponse": {
                "RoleArn": "arn:aws:iam::111122223333:role/AWSWAFAISecurityRole"
              }
            }
          }
        }
      ],
      "ScopeDownStatement": {
        "ByteMatchStatement": {
          "SearchString": "/v1/chat/",
          "FieldToMatch": { "UriPath": {} },
          "TextTransformations": [{ "Priority": 0, "Type": "NONE" }],
          "PositionalConstraint": "STARTS_WITH"
        }
      }
    }
  },
  "OverrideAction": { "None": {} }
}
```

```mermaid
sequenceDiagram
  participant C as クライアント
  participant W as AWS WAF
  participant B as Bedrock Guardrails
  participant O as LLM・MCPオリジン
  C->>W: POST /v1/chat/completions
  W->>W: トラフィック認識とプロトコル検査
  W->>B: InvokeGuardrailChecks 呼び出し
  B-->>W: スコア返却 (0〜1)
  W-->>C: 403 遮断または通過
  W->>O: 通過した要求のみ転送
  O-->>W: 応答
  W->>B: 応答検査 (オプション)
```

### 4.6 マネージドルールはCountから始め、バージョンを固定する

ドキュメントが繰り返す手順は「テスト・チューニングしてから本番」です。

- まずルールグループ全体をCountにするか、ルールアクションのオーバーライドでCountにして、ログ・指標・サンプリングリクエストを見ます。
- 誤検知のあるルールだけをオーバーライドし、scope-downでパスを絞ります。
- マネージドルールグループは **バージョンを固定**（static version）できます。AWSが新しいルールを出しても、バージョンを上げるまで動作は変わらないので、ルール変更をリリース日程に合わせて検証できます。ただし新しいCVEやボットへの対応は遅れるので、検証の周期を決めます。
- プレミアムルール（API Security・AI Security・Bot Control targeted）はバージョン1.0の出たばかりで、行動検知や誤検知の傾向が変わり得ます。Count期間を長めに取ります。

## 5. AWS ShieldとAnti-DDoS AMR — 何を買い、何が無料か

### 5.1 Shield StandardとShield Advanced

| 項目 | Shield Standard · Shield Advanced |
|---|---|
| 料金 | Standard 無料（自動適用） · Advanced 支払者アカウントあたり月 `$3,000` + データ転送アウト使用料 |
| 契約・サポート | Standard なし · Advanced 1年契約、Business・Enterprise Supportが必要 |
| 保護層 | Standard L3/L4ネットワーク・トランスポートDDoS · Advanced L3/L4/L7、自動緩和、詳細なイベント可視性 |
| 保護リソース | Standard すべてのAWSリソース · Advanced EC2、ELB、CloudFront、Global Accelerator、Route 53ホストゾーン |
| 対応チーム | Standard なし · Advanced Shield Response Team（SRT）24時間365日 |
| コスト保護 | Standard なし · Advanced DDoSコスト保護 |
| WAFの内含 | Standard なし · Advanced 保護リソースのweb ACLあたり1,500 WCU、Anti-DDoS MRG、月500億件までのWAFリクエスト |

Shield Advancedは支払者アカウント単位で月 `$3,000` が1回請求され、別にデータ転送アウト使用料が付きます（リージョン間 `$0.050`/GB、CloudFront `$0.025`/GB）。購読は毎年自動更新で、更新日の30日前から5日前の間に解約の意思を伝えられます。Shield AdvancedにはAWS Shield network security directorは含まれません。

### 5.2 Shield Advancedに含まれるWAF使用量

- 内含枠は **組織全体の支払者IDで月500億リクエスト** で、それを超えると100万件あたり `$0.15` です。Shield AdvancedがDDoSと検知したリクエストは500億件に数えません。
- 含まれるのはweb ACLあたり1,500 WCUまでのweb ACL・ルール・リクエスト料金です。1,500 WCUを超えると、超過500 WCUごとに100万件あたり `$0.20` などの旧来の割増が付きます（例：600億件・2,000 WCUなら `$3,000 + $12,000 = $15,000`）。
- プレミアムルールは含まれません。Common Botはサブスクリプション料金と100万件あたり `$1.00`、Targeted Botはサブスクリプション料金と `$10.00`、AI・API Securityは `$5.00` が追加されます。

### 5.3 Anti-DDoSマネージドルールグループ

2025年6月に登場した `AWSManagedRulesAntiDDoSRuleSet`（WCU 50）は、L7 DDoS緩和をマネージドルールに移したものです。Shield Advancedの従来のアプリケーション層自動緩和が使っていた150 WCUから50 WCUに減りました。

- **ソフト緩和 — Challenge。** 攻撃中は `ChallengeAllDuringEvent`（既定Challenge）と `ChallengeDDoSRequests` がサイレントなブラウザチャレンジを送ります。`ChallengeDDoSRequests` は前のルール `ChallengeAllDuringEvent` をCountにオーバーライドしたときだけ評価されます。
- **ハード緩和 — Block。** `DDoSRequests` が設定したBlock感度以上のリクエストを遮断します。感度はLow（High疑惑ラベルのみ）、Medium（Medium+High）、High（三つすべて）です。BlockとChallengeの感度は別々に決めます。
- **Challenge除外URI。** ChallengeはHTMLを想定するクライアントしか処理できません。正規表現は **ホスト+正規化パス**（スキーム・クエリを除く）に一致するので、`^/api/` のようにパス先頭に固定したパターンは一致しません。Challengeラベルは `GET` リクエストにのみ付きます。
- **scope-downは使いません。** 範囲を絞るとトラフィックのベースラインが不正確になり、イベント検知が弱まります。ドキュメントは許可ルール（Allow）の後、他のすべてのルールの前に置くことを勧めています。
- **ラベル。** イベント中はすべてのリクエストに `awswaf:managed:aws:anti-ddos:event-detected`、攻撃への関与が疑われると `ddos-request` と `low-suspicion-ddos-request`・`medium-suspicion-ddos-request`・`high-suspicion-ddos-request` が付きます。ラベル一致ルールで独自処理もできます。
- **料金。** Shield Advancedの契約者は組織合計で月500億件まで含まれます。**遮断したDDoSリクエストはBlockまたはChallengeモードのときだけ**、AWS WAFリクエスト料金・Anti-DDoSリクエスト料金・Shield Advancedリクエスト料金の計算から外れます。Countで置くと保護も料金の緩和もありません。
- **2027年2月以降** は、DDoS保護マネージドルールグループが遮断したリクエストはAWS WAFリクエストとしてそもそも課金されません。

Shield Advancedの移行日程は2026年9月14日の告知で調整されました。

| 日付 | 内容 |
|---|---|
| 2025年6月 | Anti-DDoSマネージドルールグループ登場 |
| 2026年6月15日 | AI traffic monetization登場（CloudFront・Bot Control必須） |
| 2026年7月27日〜8月7日 | Shield Advanced対象web ACLにCountモードでロールアウト、無料の指標・ラベル |
| 2026年7月27日〜10月24日 | 無料評価期間（自動登録web ACLは料金免除） |
| 2026年10月25日 | 自動アップグレード開始（当初10月1日から延期）。感度Low、Challenge無効で移行 |
| 2026年7月27日〜2027年1月28日 | ガイド付き移行期間 |
| 2027年1月29日 | Shield AdvancedのL7自動緩和終了（当初2026年12月31日から延期） |
| 2026年11月23日 | WAF料金改定発表、API Security・AI Security・API Portal GA |
| 2027年2月1日 | 新WAF料金適用 |

```mermaid
flowchart TB
  A["公開L7ワークロード"] --> B{"Shield Advanced契約"}
  B -->|"いいえ"| C["Shield Standard 無料"]
  C --> D["Anti-DDoSを手動追加"]
  B -->|"はい"| E["Anti-DDoSが自動含む"]
  E --> F["感度・Challenge設定を確認"]
  D --> F
  F --> G["Countで観察後Blockへ"]
```

### 5.4 どう選ぶか

- L3/L4攻撃がたまにあり、コスト保護や専任チームが要らない → **Shield Standard + WAFのAnti-DDoS AMR**。
- トラフィックが大きく月のWAFリクエスト料金が `$3,000` に迫る、またはDDoSコスト保護・SRT・イベント可視性が要る → **Shield Advanced**。月500億件までWAFリクエストが含まれるので、WAFリクエスト料金だけで月 `$3,000`（50億件 × `$0.60`）を超える規模なら費用面で有利になり得ます。ただし1年契約とSupport料金も合わせて計算します。
- Shield Advancedを使っても、プレミアムルール（Bot Control targeted、Fraud Control、API Security、AI Security）は別課金なのでscope-downはそのまま適用します。

## 6. ログ・データ保護・観測、トラブルシューティング、チェックリスト

### 6.1 ログの送り先と設定

web ACLのログはCloudWatch Logsロググループ、S3バケット、Firehose配信ストリームのいずれかに送ります。送り先の名前は必ず **`aws-waf-logs-`** で始まり、web ACLあたり一つしか関連付けられません。

- **リージョン。** ロググループはweb ACLと同じアカウント・リージョンにある必要があります。CloudFront用のglobal web ACLは **`us-east-1`** に作ります。ログストリーム名は `リージョン_web-acl名_番号` の形式です。
- **権限。** ログを有効にすると、AWS WAFがCloudWatch Logsのリソースポリシー、S3バケットポリシー、Firehose用のサービスリンクロールを作ります。
- **料金。** 送り先サービスの料金（CloudWatch Vended Logs配信、S3、Firehose）が付きます。2027年2月1日からは100万リクエストあたり500MBまでのログ取り込みがWAF料金に含まれます。
- **可視性。** CloudWatch指標（`AllowedRequests`、`BlockedRequests`、`CountedRequests`、CAPTCHA・Challenge関連指標）とラベル指標が提供され、コンソールのサンプリングリクエストとLogging insightsタブで直近のリクエストを見られます。Shield Advancedは `DDoSAttackRequests` 指標とトラフィック概要ダッシュボードを加えます。

### 6.2 フィールドマスク、ログフィルター、データ保護

パスワード・APIキー・トークンをWAFログに残さない方法は三つあり、範囲が違います。

| 手段 | 範囲と限界 |
|---|---|
| フィールドマスク（`RedactedFields`） | `UriPath`、`QueryString`、`SingleHeader`、`Method` のみ。値が `REDACTED` になり、ルール一致詳細やrate-basedカスタムキーの値もマスク。**リクエストボディはマスク不可**、リクエストサンプリング・Security Lakeには影響なし |
| ログフィルター（`LoggingFilter`） | ラベルとルールアクション（`ALLOW`・`BLOCK`・`COUNT`・`CAPTCHA`・`CHALLENGE`・`MONETIZE`・`EXCLUDED_AS_COUNT`）でログを残すか捨てる。フィルターは上から順に評価し、既定動作はKEEPかDROP |
| データ保護（`DataProtectionConfig`） | web ACLレベルならログ・サンプリング・Security Lake・ダッシュボードなどすべての出力に適用、ログ専用にも設定可。`SUBSTITUTION`（`REDACTED`）または `HASH`（アカウント番号+内容の先頭64バイトのSHA-256→Base64）。ヘッダー・Cookie・クエリ引数・ボディなど指定フィールドに適用 |

データ保護のハッシュは同じアカウント内で同じ値なら出所（ヘッダー・Cookie・クエリ）が違っても同じハッシュになり追跡には役立ちますが、暗号化・トークン化の代わりにはしないようドキュメントは案内しています。ログフィルターで `BLOCK` だけ残せばログ費用を大きく減らせ、検証済みボットのようにラベルが付いたリクエストだけ残すこともできます。

```bash
aws wafv2 put-logging-configuration --logging-configuration '{
  "ResourceArn": "arn:aws:wafv2:ap-northeast-1:111122223333:regional/webacl/prod-edge/EXAMPLE1",
  "LogDestinationConfigs": [
    "arn:aws:logs:ap-northeast-1:111122223333:log-group:aws-waf-logs-prod-edge"
  ],
  "RedactedFields": [
    { "SingleHeader": { "Name": "cookie" } },
    { "SingleHeader": { "Name": "authorization" } },
    { "QueryString": {} }
  ],
  "LoggingFilter": {
    "Filters": [
      {
        "Behavior": "KEEP",
        "Requirement": "MEETS_ANY",
        "Conditions": [
          { "ActionCondition": { "Action": "BLOCK" } },
          { "ActionCondition": { "Action": "CAPTCHA" } },
          { "ActionCondition": { "Action": "CHALLENGE" } }
        ]
      }
    ],
    "DefaultBehavior": "DROP"
  }
}'
```

`DefaultBehavior` を `DROP` にして遮断・チャレンジのリクエストだけ残す構成です。全リクエストを分析するなら `KEEP` にするかフィルターを外します。データ保護はweb ACL本体の `DataProtectionConfig` に `Field`・`Action`（`SUBSTITUTION` または `HASH`）・`ExcludeRuleMatchDetails`・`ExcludeRateBasedDetails` で入れます。

### 6.3 Logs Insightsで見る

WAFログはフィールドが多いので、Logs Insightsで数えるのが速いです。よく使うクエリは三つです。

```sql
-- 1) 直近1時間の遮断上位ルール
fields @timestamp, terminatingRuleId, httpRequest.clientIp, httpRequest.uri, labels
| filter action = "BLOCK"
| stats count() as blocked by terminatingRuleId
| sort blocked desc
| limit 20

-- 2) マネージド・プレミアムルールがラベルを付けたリクエストの割合（誤検知の確認）
fields @timestamp, terminatingRuleId, action, labels
| filter array_length(labels) > 0
| stats count() as hits by terminatingRuleId, action
| sort hits desc

-- 3) rate-basedルールに掛かったクライアントIP
fields @timestamp, terminatingRuleId, rateBasedRuleList, httpRequest.clientIp, httpRequest.uri
| filter terminatingRuleId = "login-rate"
| stats count() as hits by httpRequest.clientIp
| sort hits desc
| limit 50
```

CloudWatchアラームは `BlockedRequests` の急増、特定ルールの `CountedRequests` の急増、`DDoSAttackRequests`（Shield Advanced）、`guardrails:call_failed` のようなラベル指標に掛けます。

### 6.4 症状別トラブルシューティング

| 症状 | 原因と対処 |
|---|---|
| 正常なリクエストが403で遮断 | サンプリングリクエストの `terminatingRuleId`・`ruleMatchDetails` を確認。マネージドルールならCountにオーバーライドし、scope-downやラベル一致で例外処理 |
| ルールに一致するはずが何も起きない | ルール優先度・web ACLのデフォルトアクション・マネージドルールのバージョン固定を確認。前のAllowルールが先に終了アクションを出していないかも確認 |
| Rate-Basedルールが掛からない | 集計キーが欠けたリクエストは評価から外れる（ヘッダー・Cookie・クエリ引数の欠落）。プロキシ背後では `FORWARDED_IP` とヘッダーを確認。設定変更直後は最大1分カウント初期化、反応は30〜50秒 |
| 分散ボットがIPの上限を逃れる | IPあたり制限は10,000 IPまで。`JA4Fingerprint`・`ASN` キーかBot Control targetedのトークンベース制限へ切り替え |
| 大きなJSON・ファイルアップロードが413・403 | Core rule setの `SizeRestrictions_BODY`（8KB超を遮断）とボディ上限（ALB 8KB・CloudFront 16KB既定）を確認。`association_config` で64KBに上げ、そのルールだけオーバーライド |
| ボディ内の攻撃文字列が通過する | ボディ上限を超えた分は検査されない。AppSyncは8KB固定、gRPCはボディ検査自体が無視される。オーバーサイズ処理 `Continue`/`No match` を確認 |
| APIクライアントがCAPTCHA・Challengeで止まる | Challengeはブラウザ用で、JSON APIは403になる。APIはRate-BasedとAPI Securityで止め、Challenge・CAPTCHAはHTMLパスにだけ使う |
| Bot Controlを有効にしたら決済・Webhook・パートナー連携が壊れた | 非ブラウザクライアントや検証済みボットがtargetedルールに掛かる。`bot:verified`・`bot:category` ラベルとWBAの結果を見て、例外パスをscope-downで分ける |
| ATPがログイン攻撃を止めない | ログインパス・ユーザー名・パスワードのフィールド位置の設定漏れ、Cognitoユーザープールは非対応、応答検査はCloudFrontのみ。Countログで `awswaf:managed:aws:atp:` ラベルを確認 |
| API Securityの行動検知が出ない | ベースライン学習に約1日必要、IPだけで識別されるクライアントはHighにならない、トークンは `Authorization` ヘッダーのみ検査。scope-downを狭めすぎていないか、Countモードかを確認 |
| AI Securityがリクエストを捕まえない | 非認識トラフィック（Bedrock `Converse`・`InvokeModel`、MCP 2024-11-05・2025-03-26、A2A 0.3）でないか `traffic:` ラベルを確認。内容検査には `ManagedRuleGroupConfigs` とIAMロールが必要で、ソウルなど未対応リージョンやFirewall Managerでは使えない |
| AI Securityが検査するが通してしまう | 既定はHighのプロンプト攻撃だけBlockで、ほかはCount。`guardrails:call_failed` ならロールの `bedrock:InvokeGuardrailChecks`・信頼ポリシー・Bedrock quotaを確認、`guardrails:not_assessed` ならボディがテキストとして読めるか・ボディ上限を確認 |
| Shield Advanced移行後に遮断が緩くなった | 2026年10月25日の自動アップグレードは感度Low・Challenge無効で移行する。Block・Challengeの感度と除外URI正規表現をアプリに合わせて調整し、Countのままにしない |
| ログが出ない | 送り先名の `aws-waf-logs-` 接頭辞、web ACLと同じリージョン（CloudFrontは `us-east-1`）、リソースポリシー・サービスリンクロール、`LoggingFilter` の `DefaultBehavior` を確認 |
| WCU上限超過エラー | web ACL・ルールグループの上限は5,000。ルールグループのキャパシティは作成後不変、`CheckCapacity` で事前計算。2,500超はService Quotasで増枠 |
| 料金が予想より高い | 保護リソース数（関連付けごとに `$7.30`）、プレミアムルールが検査するトラフィックの割合、Anti-DDoSのCountモードを先に確認 |

### 6.5 実務チェックリスト12項目

1. 保護リソースを数えたか — 関連付けごとに月 `$7.30`、不要な関連付け（CloudFront背後のオリジンなど）は減らしたか。
2. プレミアムルール（Bot targeted、ATP、ACFP、API Security、AI Security）を他のルールの **後ろ** に置き、パス別scope-downを付けたか。
3. Anti-DDoSルールグループをAllowルールの直後・他のルールの前に置き、CountではなくBlock・Challengeで運用しているか。
4. web ACLのWCU予算を計算したか（2,500内含、5,000上限）、ルールグループのキャパシティは余裕を持たせたか。
5. ボディ検査上限（ALB 8KB、CloudFront・API Gateway 16KB、最大64KB）をアップロード・JSONの大きさに合わせて上げたか。gRPC・AppSyncの上限も確認したか。
6. Rate-Basedルールの上限と評価ウィンドウを正常トラフィックのP99基準で決め、プロキシ背後では `FORWARDED_IP`・`FallbackBehavior` を合わせたか。
7. IP上限（10,000）を超える分散攻撃はBot Control targeted・Anti-DDoS・JA4フィンガープリントで止まる設計か。
8. すべてのマネージドルールをCountで検証してから必要なルールだけBlockに上げたか。バージョン固定と検証周期を決めたか。
9. API Securityはベースライン学習（約1日）とHigh信頼度の条件（IP+`Authorization` ハッシュ）を理解し、`Authorization` ヘッダーのみ検査する点を文書化したか。
10. AI Securityは対応リージョン・リソース・ボディ上限を確認し、IAMロール（`bedrock:InvokeGuardrailChecks`、`wafv2.amazonaws.com` の信頼、`aws:SourceArn`）、`Disable`/`ProtectRequestOnly`/`ProtectRequestAndResponse` の選択、Bedrockの料金とquotaを計算したか。
11. ログの送り先（`aws-waf-logs-`）、リージョン、フィールドマスク・データ保護（ボディはマスク不可）、ログフィルター、CloudWatchアラーム（`BlockedRequests`、`DDoSAttackRequests`、`guardrails:call_failed`）を揃えたか。
12. Shield StandardとAdvancedを費用・契約・Supportまで比べて選んだか。Shield Advancedを使うなら1月29日のL7自動緩和終了と、月500億件・1,500 WCUの内含枠を確認したか。

### 6.6 おわりに

AWS WAFを難しくするのはルールの文法ではなく、**「どこで終わるか」と「いくら掛かるか」が同じ順序で決まる** という点です。2027年2月の料金改定はこの関係をむしろ単純にします — ルール・WCU・ボディサイズはリクエスト単価から外れ、保護リソースの数とプレミアムルールに届くトラフィックの割合だけが残ります。だから設計の中心も「ルールをいくつ有効にするか」から「リクエストをどのルールに通すか」へ移ります。

前段のCDN・オリジン保護は [CloudFrontの実務設計](/ja/posts/aws-cloudfront-caching-oac-edge-functions-design/)、API Gatewayの認可・スロットリングは [API Gatewayの実務設計](/ja/posts/aws-api-gateway-http-rest-authorizer-throttling-design/)、リクエスト上限のアプリ実装は [API Rate Limitingの実務設計](/ja/posts/api-rate-limiting-design/)、JWT検証は [JWT認証とRefresh Token Rotation](/ja/posts/jwt-refresh-token-design/)、DNS段階のDDoS・ヘルスチェックは [Route 53の実務設計](/ja/posts/aws-route53-dns-routing-health-checks-resolver-design/)、ログ・指標・アラームは [CloudWatchの実務設計](/ja/posts/aws-cloudwatch-logs-metrics-alarms-omni-design/)、オリジンVPCの隔離は [AWS VPCネットワーキング](/ja/posts/aws-vpc-nat-gateway-privatelink-networking-design/)、AI Securityロールの最小権限は [AWS IAM最小権限設計](/ja/posts/aws-iam-least-privilege-policy-evaluation-sts-design/) で続きます。
