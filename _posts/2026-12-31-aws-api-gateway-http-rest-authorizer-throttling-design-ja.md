---
layout: post
title: "AWS API Gateway実務設計：HTTPとREST比較、JWT・Lambda認可、VPC Link v2、スロットリングまで"
summary: "API GatewayのHTTPとRESTの選択と料金、JWT・Lambda認可とキャッシュの罠、VPC Link v2、スロットリング、29秒タイムアウト、レスポンスストリーミング、2025〜2026年の新機能まで公式ドキュメントでまとめた実務設計ガイドです。"
image: /img/og/aws-api-gateway-http-rest-authorizer-throttling-design-ja.png
image_alt: "AWS API Gateway実務設計：HTTPとREST比較、JWT・Lambda認可、VPC Link v2、スロットリングまで"
category: 開発
lang: ja
ref: aws-api-gateway-http-rest-authorizer-throttling-design
permalink: /ja/posts/aws-api-gateway-http-rest-authorizer-throttling-design/
---

<dl class="facts">
  <div><dt>HTTP API 100万件</dt><dd>$1.00</dd></div>
  <div><dt>REST API 100万件</dt><dd>$3.50</dd></div>
  <div><dt>REST統合タイムアウト</dt><dd>29<small>秒</small></dd></div>
  <div><dt>ストリーミング最大</dt><dd>15<small>分</small></dd></div>
</dl>

API Gatewayは、最初に接続するときは最も簡単で、本番運用に入ると最もよく足を取られるサービスです。`AWS_PROXY`でLambdaを1つつなぐだけなら5分で終わりますが、そのあとから質問が次々に出てきます。HTTP APIとREST APIのどちらを選ぶべきか。JWTをAPI Gateway自身で検証できるのか。VPC内のALBはどうつなぐのか。29秒のタイムアウトに掛かったリクエストを切らずに返すにはどうするのか。突然403を返すLambda authorizerのキャッシュはなぜそうなるのか。

2025年11月から2026年11月にかけて、このサービスの地形はかなり変わりました。2025年11月19日にREST APIの**レスポンスストリーミング**と強化TLSセキュリティポリシーが登場し、11月21日にはNLBなしでALBに直接つなぐ**VPC Link v2ベースのプライベート統合**がREST APIに開放されました。12月2日にはREST APIのステージをAmazon Bedrock AgentCore GatewayのMCPターゲットとして登録できるようになり、2026年11月17日にはHTTP API専用だった**JWT AuthorizerがREST APIにも**入りました。11月23日にはAPIを自動検出してセキュリティ態勢を点検する**API Portal**が追加されています。

この記事は2026年12月時点の公式ドキュメント（`docs.aws.amazon.com/apigateway/`、料金ページ、What's New）を確認し、実務で順番に出会う判断を整理します。ドル金額は特に断りがなければ米国東部（バージニア北部、`us-east-1`）の料金です。

1. API種別の選択と料金 — HTTPとREST、計量単位の罠、2025〜2026年のタイムライン
2. 認証・認可 — JWT Authorizer、Lambda Authorizer `REQUEST`/`TOKEN`、キャッシュによる403の罠
3. プライベート統合とVPC Link v2 — ALB直結、60日での`INACTIVE`、制約
4. スロットリング・クォータ・タイムアウト — トークンバケット、29秒の壁、レスポンスストリーミング
5. 運用・セキュリティ — ログ、キャッシュ、WAF、TLSポリシー、API Portal、MCPターゲット
6. トラブルシューティング表とチェックリスト12項目

## 1. API種別の選択と料金 — HTTPとREST、計量単位の罠、2025〜2026年のタイムライン

### 1.1 HTTP APIとREST APIは機能一覧が違う

どちらも「RESTful API製品」ですが、設計の思想は正反対です。HTTP APIは機能を最小限に削って価格を下げ、REST APIは長年積み上げた機能をほぼすべて持ち続けています。公式の比較表を実務基準で縮めると次のとおりです。

| 項目 | HTTP API | REST API |
|---|---|---|
| エンドポイント種別 | Regionalのみ | Edge-optimized・Regional・Private |
| エンドポイント料金 | 最初の3億件`$1.00`/100万件、以降`$0.90` | 最初の3.33億件`$3.50`/100万件、最安`$1.51` |
| 計量単位 | **512 KB単位** | リクエスト1件（レスポンスストリーミングは10 MB単位） |
| 認可 | IAM、JWT、Lambda、Cognito | IAM、JWT、Lambda、Cognito、**リソースポリシー** |
| APIキー・Usage Plan・クライアント別スロットル | なし | あり |
| AWS WAF | 直接は非対応 | ステージに直接関連付け |
| ステージキャッシュ | なし | あり（時間課金） |
| リクエスト検証・VTLマッピング変換 | なし | あり |
| デプロイ | 自動（`$default`ステージ） | 手動デプロイ、Canaryリリース |
| 実行ログ・X-Ray | なし | あり |
| プライベート統合 | ALB・NLB・**Cloud Map** | ALB・NLB（Cloud Mapなし） |
| レスポンスストリーミング | なし | あり（2025-11-19） |
| 統合タイムアウト | 30秒固定 | 50 ms〜29秒、Regional・Privateは増設可 |
| ペイロード上限 | 10 MB | 10 MB |
| CORS | 組み込み | 手動設定 |

選び方は単純です。**APIキーで顧客ごとの上限を分けたい、WAFをAPIの前に直接置きたい、プライベートエンドポイントやステージキャッシュが必要だという場合はREST API**です。それらが不要で公開HTTPS APIだけなら、HTTP APIは3分の1の価格です。WebSocket APIは対話的な双方向接続用に別にあり、メッセージ100万件あたり`$1.00`、接続分100万分あたり`$0.25`で課金され、32 KB単位で計量されます。

### 1.2 料金表と計量単位の罠

2026年12月の料金ページ時点の`us-east-1`単価です。

| 課金項目 | HTTP API | REST API |
|---|---|---|
| リクエスト第1帯 | `$1.00`/100万件（月3億件まで） | `$3.50`/100万件（月3.33億件まで） |
| リクエスト以降の帯 | `$0.90`/100万件 | `$2.80`/100万件（10億件まで）、`$2.38`/100万件（200億件まで）、`$1.51`/100万件（超過） |
| 計量 | リクエストとレスポンスのサイズを`512 KB`単位で切り上げ | リクエスト1件＝1件（サイズ無関係） |
| レスポンスストリーミング | 対象外 | レスポンスサイズを`10 MB`単位で切り上げ |
| データ転送 | `$0.09`/GB（米国・カナダ・メキシコの例） | 同じ。Private APIは転送料なし、PrivateLinkは別課金 |
| ステージキャッシュ | なし | 時間課金（0.5 GB `$0.020`〜237 GB `$3.80`） |
| 無料枠 | 月100万件、新規アカウントの12か月間 | 月100万件、新規アカウントの12か月間 |

最もよく踏む罠はHTTP APIの**512 KB計量**です。AWS料金ページの例のとおり、4.5 MBの文書を1回アップロードすると`4.5 MB / 512 KB = 9件`として課金されます。逆にREST APIはリクエスト1件が10 MBまで同じ1件です。そのため4.5 MBのアップロードが月100万件なら、HTTP APIは900万件で`$9.00`、REST APIは100万件で`$3.50`となり、**REST APIのほうが安くなります**。「HTTP APIのほうが常に安い」は小さなJSONリクエストのときにだけ成り立ちます。

月1億件、レスポンス5 KBのAPIを比べるとこうなります。

| シナリオ | HTTP API | REST API |
|---|---|---|
| 月1億件（レスポンス5 KB）のリクエスト料 | `$100.00` | `$350.00` |
| データ転送 477 GB | 約`$42.9` | 約`$42.9` |
| 合計 | 約`$142.9` | 約`$392.9` |
| 4.5 MBアップロード月100万件 | `$9.00`（9件計量） | `$3.50`（1件計量） |
| 65 MBレスポンスのストリーミング月100万件 | 非対応 | 7件計量`$24.50`＋転送料 |

レスポンスストリーミングの10 MB計量も公式例で確認できます。5 KBのレスポンスは`5 KB / 10 MB = 0.00049`を切り上げて1件、65 MBのレスポンスは`6.5`を切り上げて7件で課金されます。ストリーミング自体に追加料金はありませんが、大きなレスポンスはリクエスト件数として掛け算されます。

キャッシュは時間単位の固定費なので、有効にしたステージはトラフィックがなくても課金され続けます。1.6 GBキャッシュが`$0.038`/時間なら1日`$0.912`、1か月（730時間）で約`$27.74`です。全体のサイズは0.5 GB `$0.020`、1.6 GB `$0.038`、6.1 GB `$0.200`、28.4 GB `$0.500`、58.2 GB `$1.000`、118 GB `$1.900`、237 GB `$3.800`/時間です。キャッシュは無料枠の対象外でもあります。

### 1.3 2025〜2026年に変わったこと

| 日付 | 変更 | 実務上の意味 |
|---|---|---|
| 2025-03-28 | REST・HTTP・WebSocket APIとカスタムドメインのデュアルスタック（IPv4・IPv6） | IPv6クライアントを受け付けられる |
| 2025-06-03 | REST APIカスタムドメインのルーティングルール | ヘッダーとベースパスでバージョン・A/Bルーティング |
| 2025-08-19 | REST APIのSigV4a対応 | マルチリージョン署名 |
| 2025-11-19 | REST APIのレスポンスストリーミング | 29秒・10 MBの壁を越え、SSEやLLM応答に有効 |
| 2025-11-19 | 強化TLSセキュリティポリシー、API Gateway Portals | TLS 1.3専用・FIPS・PFS・PQCを選択可能 |
| 2025-11-21 | REST APIのALBプライベート統合（VPC Link v2） | NLBなしで内部ALBに直結 |
| 2025-12-02 | REST APIをBedrock AgentCore GatewayのMCPターゲットに | 既存REST APIをエージェントのツールとして公開 |
| 2026-11-17 | REST APIのJWT Authorizer | OIDC・OAuth2トークンをゲートウェイで直接検証 |
| 2026-11-23 | API Portal | REST API・ALB・CloudFrontを検出し、セキュリティ態勢と文書ポータルを提供 |

```mermaid
flowchart TB
  A["Public HTTPS API"] --> B{"API keys, WAF,<br/>cache or private?"}
  B -->|"No"| C["HTTP API<br/>$1.00 per million"]
  B -->|"Yes"| D["REST API<br/>$3.50 per million"]
  D --> E{"Response over<br/>29 s or 10 MB?"}
  E -->|"Yes"| F["REST response streaming<br/>up to 15 min"]
  E -->|"No"| G["REST buffered<br/>29 s timeout"]
  C --> H{"Long-lived<br/>two-way socket?"}
  H -->|"Yes"| I["WebSocket API"]
```

## 2. 認証・認可 — JWT Authorizer、Lambda Authorizer、キャッシュによる403の罠

### 2.1 4つの認可方式

| 方式 | HTTP API | REST API | 使いどころ |
|---|---|---|---|
| JWT Authorizer | 対応 | 対応（2026-11-17〜） | OIDC・OAuth2トークンの署名・有効期限・クレームだけを検証 |
| Cognito user pool authorizer | JWTで代替可能 | 対応 | プールの全アプリクライアントをまとめて許可 |
| Lambda Authorizer | 対応 | 対応 | カスタムロジック、トークンintrospection、JWT以外の資格情報 |
| IAM認可 | 対応 | 対応 | AWSサービス間の呼び出し |
| リソースポリシー | なし | 対応 | VPC・IP・アカウント単位の制限 |

原則は**トークン検証だけで足りるならJWT Authorizer、カスタム判断が入るならLambda Authorizer**です。JWT Authorizerはリクエスト経路でLambdaを呼ばずゲートウェイ内で検証するので、遅延・コスト・運用負担がすべて下がります。HTTP APIには2020年から、REST APIには2026年11月17日からRegional・edge-optimized・private REST APIのすべてで使えます。

### 2.2 JWT Authorizerの検証手順と制約

リクエストが来るとAPI Gatewayは次の順に検証し、最初の失敗で止まります。

1. 設定したリクエストヘッダー（identity source）からトークンを読む。REST APIでは`method.request.header.Authorization`のような**ヘッダー1つだけ**を指定でき、クエリ文字列は非対応で、既定値もない。
2. トークンの`iss`クレームと一致する発行者（issuer）設定を探す。未知の発行者はネットワーク呼び出しの前に拒否する。
3. 許可した署名アルゴリズムかを確認し、OIDC discoveryで見つけた公開鍵（JWKS）で署名を検証する。
4. `aud`クレームを設定したaudienceと比較する。**Amazon Cognitoのアクセストークンは`aud`ではなく`client_id`クレームで検証**する。続けて`exp`、`nbf`、`iat`を現在時刻と比較し、**60秒のクロックスキュー**を許容する。
5. 発行者に設定した追加クレームルールを評価する。
6. メソッドにスコープが付いていれば、トークンの`scope`または`scp`クレームにメソッドのスコープが**1つでも**あるかを確認する。
7. 通過すればクレームを統合バックエンドに渡す。失敗時は、トークンが欠落・不正・期限切れ・不信なら`401`、有効なトークンがスコープやクレームルールを満たさなければ`403`です。`WWW-Authenticate`ヘッダー（RFC 6750）に失敗理由が入ります。

設定上限と動作制約は表にまとめておく価値があります。

| 項目 | 値 |
|---|---|
| 発行者数 | Authorizerあたり1〜10（プロバイダー移行中の並行運用が可能） |
| 発行者ごとのaudience | 1〜100 |
| 発行者ごとの追加クレームルール | 最大10個、ルールごとに期待値1つ、完全一致・大文字小文字を区別 |
| Authorizer設定サイズ | 最大350 KB |
| APIあたりのAuthorizer数 | 10 |
| 署名アルゴリズム | `RS256`・`RS384`・`RS512`・`ES256`・`ES384`・`ES512` |
| 拒否するトークン | HMAC（`HS256`など）、`alg: none` |
| トークンヘッダー | `kid`必須（既定で省略するプロバイダーは別設定が必要） |
| JWKSキャッシュ | 最大1時間（ベストエフォート）。初見の`kid`で再取得 |
| トークン失効の確認 | なし。`exp`まで有効なので機密操作は短命トークンに |

最も引っかかりやすいのは、**発行者のOIDC discovery文書（`/.well-known/openid-configuration`）と鍵セットが、private APIであってもパブリックインターネットから到達可能でなければならない**点です。社内IdPで公開アクセスが塞がれていると、Authorizerの作成や更新そのものが失敗します。`issuer`の値はトークンの`iss`と末尾のスラッシュまで完全に一致させる必要があります。

CLIでの作成は次のとおりです。

```bash
cat > jwt-config.json <<'EOF'
{
  "issuers": [
    {
      "issuer": "https://id.example.com/",
      "audiences": ["orders-api"],
      "additionalClaims": [
        { "claimName": "department", "format": "SINGLE_STRING",
          "required": true, "expectedValues": ["eng"] }
      ]
    }
  ],
  "defaultAlgorithms": ["RS256", "ES256"]
}
EOF

AUTHORIZER_ID=$(aws apigateway create-authorizer \
  --rest-api-id a1b2c3d4e5 \
  --name orders-jwt \
  --type JWT \
  --identity-source method.request.header.Authorization \
  --jwt-configuration file://jwt-config.json \
  --query 'id' --output text)
```

検証済みクレームは`$context.authorizer.claims.sub`のようにマッピングテンプレートで読み、Lambdaプロキシ統合には`event.requestContext.authorizer.claims`として渡されます。ただし**HTTPプロキシ統合はクレームを自動では渡さない**ので、`integration.request.header.x-caller`を`context.authorizer.claims.sub`にマッピングするなど、必要なものだけをヘッダーに載せます。デプロイ前にコンソールのTest authorizerや`test-invoke-authorizer`で試せますが、このテストはメソッドスコープを飛ばすので、スコープまで確認するにはデプロイ済みメソッドを呼びます。

### 2.3 Lambda Authorizer — AWSがREQUESTを勧める理由

Lambda Authorizerには2種類あり、AWSは複数のidentity sourceとキャッシュキーの分離ができる**`REQUEST` Authorizerを推奨**しています。

| 項目 | `REQUEST` | `TOKEN` |
|---|---|---|
| 入力 | ヘッダー・クエリ・ステージ変数・`$context`の組み合わせ | ベアラートークン1つ |
| キャッシュキー | 指定したidentity sourceを順番に結合 | トークンヘッダーの値 |
| トークンの正規表現による事前検証 | なし | `IdentityValidationExpression`に対応 |
| identity source欠落時 | Lambdaを呼ばずに`401` | ヘッダーがなければ`401` |
| 主な用途 | パス・メソッドごとの細かいポリシー | 単純なトークン検証 |

キャッシュは既定**300秒**、最大**3600秒**（1時間）で、APIでは`authorizerResultTtlInSeconds`を`0`にすると無効になります（コンソールではトグルをオフにし、1〜3600の値を使います）。JWT Authorizerにはこの設定がありません。Lambda Authorizerは`principalId`、`policyDocument`（`execute-api:Invoke`のAllow/Deny）、任意で`context`を返す必要があります。

### 2.4 403「User is not authorized to access this resource」のキャッシュの罠

Lambda Authorizerでキャッシュを有効にし、`{proxy+}`のようなパスや複数メソッドを同じAuthorizerにまとめると、次のことが起きます。最初のリクエスト`GET /prod/users`が成功し、Authorizerは`arn:aws:execute-api:...:api-id/prod/GET/users`のように**そのリクエストのメソッドとパスが入ったIAMポリシー**を返します。このポリシーがTTLの間キャッシュされ、同じトークンで`GET /prod/orders`や`POST /prod/users`を呼ぶと、キャッシュされたポリシーのResourceとARNが一致せず、ゲートウェイは**Lambdaを呼び直すこともなく`403 User is not authorized to access this resource`**を返します。CloudWatchログにも別の手がかりは残りません。

解決策は3つです。

1. Authorizerが`event.methodArn`からAPI IDだけを取り出し、**ワイルドカード`arn:aws:execute-api:region:account:api-id/*/*`**を返すようにする。キャッシュを有効にするなら公式ドキュメントが求める方式です。
2. キャッシュを無効にするかTTLを短くし、細かいポリシーが必要なら`REQUEST` Authorizerのidentity sourceにパスとメソッドを入れて**キャッシュキーを分離**する。
3. すでにキャッシュが汚れていたら`flush-stage-authorizers-cache`で消す（反映に数秒）。

```javascript
// キャッシュ有効時は、初回リクエストのARNではなくワイルドカードでポリシーを作る
const apiId = event.methodArn.split(":")[5].split("/")[0];
const resource = event.methodArn.split(":").slice(0, 5).join(":") + ":" + apiId + "/*/*";

return {
  principalId: claims.sub,
  policyDocument: {
    Version: "2012-10-17",
    Statement: [{ Action: "execute-api:Invoke", Effect: "Allow", Resource: resource }],
  },
  context: { tenant: claims.tenant, role: claims.role },
};
```

```mermaid
sequenceDiagram
  participant C as Client
  participant G as API Gateway
  participant I as IdP JWKS
  participant B as Integration
  C->>G: Bearer token and request
  G->>G: Match iss, alg and kid
  alt Key not cached
    G->>I: Fetch discovery and JWKS
    I-->>G: Public signing keys
  end
  G->>G: Verify signature, aud, exp
  alt Bad or missing token
    G-->>C: 401 Unauthorized
  else Scope or claim mismatch
    G-->>C: 403 Forbidden
  else Valid
    G->>B: Forward with claims
    B-->>G: Response
    G-->>C: 200 OK
  end
```

## 3. プライベート統合とVPC Link v2 — ALB直結、60日のINACTIVE

### 3.1 VPC Link v1とv2

VPC内のALB・NLBをAPI Gatewayにつなぐ仕組みがVPC Linkです。v1とv2の違いは一言で**NLBを経由する必要があるかどうか**です。

| 項目 | VPC Link v1 | VPC Link v2 |
|---|---|---|
| 状態 | レガシー（対応するが新規作成は非推奨） | 現在の標準 |
| 対象 | Network Load Balancerのみ | ALB・NLBに直接、HTTP APIはCloud Mapも |
| API種別 | REST | REST・HTTP APIの両方 |
| 使用API | `apigateway`（v1） | `apigatewayv2` |
| サブネット・セキュリティグループの変更 | — | **作成後は変更不可（immutable）** |
| アカウント制約 | — | ロードバランサー・VPC Link・APIが**同じAWSアカウント** |

VPC Link v2はECS・EKSサービスの前段にある内部ALBにそのままつなげるので、NLBを前に置いていた構成から一段を丸ごと取り除けます。2025年11月21日から**REST APIもVPC Link v2のプライベート統合**に対応しました。HTTP APIは以前からVPC Link v2を使っており、ALB・NLB・Cloud Mapのすべてに対応します（Cloud MapはREST APIでは非対応）。

### 3.2 運用制約 — 60日の無トラフィックが生む障害

公式ドキュメントで特に目を留めたい文はこれです。

- VPC Linkを作ると、API Gatewayはアカウント内に**ENIを作成して管理**します。`PENDING`から`AVAILABLE`まで**数分**かかります。
- **60日間トラフィックがないと`INACTIVE`**になり、このとき**ENIをすべて削除**します。この状態ではVPC Linkに依存するリクエストが**失敗**します。トラフィックが戻るとENIを再作成して再有効化しますが、**数分**かかります。
- サブネットとセキュリティグループは作成後に変えられないので、サブネットを移すには新しいVPC Linkを作り、統合のconnection IDを差し替えます。
- クォータはREST APIがアカウント・リージョンあたりVPC Link **20個**、HTTP APIが**10個**、サブネットはVPC Linkあたり10個（HTTP API）です。いずれも増設可能です。
- VPC Link v2はリージョンごとに対応AZが決まっています。ソウル（`ap-northeast-2`）は`apne2-az1`・`az2`・`az3`です。

`INACTIVE`は開発・ステージングで特に起きやすい問題です。数週間休んでから最初のリクエストが503・504で失敗し、数分後の再試行では正常になります。CloudWatchアラームで`VpcLink`の状態を監視するか、リリース間隔が長いならヘルストラフィックを流し続けるのが安全です。

### 3.3 REST APIとHTTP APIで設定が違う

同じALBにつなぐのでも、CLI引数は異なります。REST APIは**ロードバランサーARN全体**を`integration-target`に入れ、`uri`はHostヘッダーとHTTPS証明書のSNI検証に使います。HTTP APIは**リスナーARN**を`integration-uri`に入れます。

```bash
# 1) VPC Link v2を作成（REST・HTTP共通、apigatewayv2 API）
LINK_ID=$(aws apigatewayv2 create-vpc-link \
  --name orders-vpclink \
  --subnet-ids subnet-aaaa subnet-bbbb \
  --security-group-ids sg-12345678 \
  --query 'VpcLinkId' --output text)

# 2) REST API: ALB ARNをintegration-targetに、uriはHost・SNI用
aws apigateway put-integration \
  --rest-api-id a1b2c3d4e5 \
  --resource-id aaa000 \
  --http-method GET \
  --type HTTP_PROXY \
  --integration-http-method GET \
  --connection-type VPC_LINK \
  --connection-id "$LINK_ID" \
  --integration-target 'arn:aws:elasticloadbalancing:ap-northeast-2:111122223333:loadbalancer/app/orders/1234567891011' \
  --uri 'https://orders.internal.example.com:443'

# 3) HTTP API: ALBリスナーARNをintegration-uriに
aws apigatewayv2 create-integration \
  --api-id abcdef \
  --integration-type HTTP_PROXY \
  --integration-method GET \
  --connection-type VPC_LINK \
  --connection-id "$LINK_ID" \
  --payload-format-version 1.0 \
  --integration-uri 'arn:aws:elasticloadbalancing:ap-northeast-2:111122223333:listener/app/orders/1234567891011/0467ef3c8400ae65'
```

プライベート統合の既定プロトコルはHTTPです。HTTPSにするには、REST APIは`uri`に`https://...`のセキュアなサーバー名を入れ、HTTP APIは適切なTLS設定を指定します。HTTP APIのプライベート統合はバックエンドへのパスの先頭に**ステージ名が付いて**届きます（`test/route-path`）。バックエンドがステージ名を受け取らないなら、パラメータマッピングでリクエストパスを`$request.path`に上書きします。REST APIでVPC Link v1を使っていたなら、コンソールか`update-integration`で同じVPC Linkをv2 IDに変えて再デプロイします。

```mermaid
flowchart TB
  A["Client outside VPC"] --> B["REST or HTTP API"]
  B --> C["Private integration<br/>HTTP_PROXY + VPC_LINK"]
  C --> D["VPC Link v2<br/>ENIs in chosen subnets"]
  D --> E["Internal ALB<br/>ECS or EKS service"]
  D --> F["Network Load Balancer"]
  D --> G["Cloud Map service<br/>HTTP API only"]
  B -.->|"60 days no traffic"| H["INACTIVE<br/>ENIs deleted"]
  H -.->|"minutes to reprovision"| D
```

## 4. スロットリング・クォータ・タイムアウト — トークンバケット、29秒、レスポンスストリーミング

### 4.1 スロットリングは4層で適用される

API Gatewayはトークンバケット方式でリクエストを制限し、超えると`429 Too Many Requests`を返します。公式ドキュメントは、スロットルとクォータが**ベストエフォートの目標値**であり保証された上限ではないとはっきり書いています。適用順は狭い範囲から広い範囲へ下ります。

1. Usage Planに設定したクライアント別・メソッド別スロットル（APIキー基準）
2. ステージに設定したメソッド別スロットル
3. アカウント・リージョン単位のスロットル
4. AWSリージョン単位の上限（お客様は変更不可）

| 層 | 既定値 | 調整 |
|---|---|---|
| アカウント・リージョン（HTTP・REST・WebSocket・コールバック合算） | **10,000 RPS**、トークンバケット最大**5,000** | Service Quotasで増設依頼可 |
| バースト容量 | 5,000（RPSクォータに応じてAWSが決定） | **お客様からの変更依頼は不可** |
| 小規模リージョン13か所 | 2,500 RPS、バースト1,250 | 増設依頼可 |
| ステージ・メソッド | 設定値（アカウント上限以下） | 可 |
| Usage Planのクライアント別 | 設定値（アカウント上限以下） | 可 |

2,500 RPS・バースト1,250が既定のリージョンはケープタウン、ミラノ、ジャカルタ、UAE、ハイデラバード、メルボルン、スペイン、チューリッヒ、テルアビブ、カルガリー、マレーシア、タイ、メキシコ中部です。統合タイムアウトを29秒より上げたAPIは、短いタイムアウトと小さなペイロードのAPIよりアカウントスロットルの増設幅が小さくなる場合がある、とドキュメントにあります。

### 4.2 Usage PlanとAPIキー — REST APIの武器

HTTP APIにはない機能です。Usage PlanはAPIキーごとに**スロットル（rate・burst）**と**クォータ（日・週・月）**を別々に掛けられるので、顧客ランクごとに上限を分けるときに使います。関連クォータはAPIキーがアカウント・リージョンあたり10,000個、Usage Planがアカウント・リージョンあたり300個、キーあたりUsage Plan 10個、ステージあたりメソッド別スロットル設定20個です。

```bash
aws apigateway create-usage-plan --name partner-gold \
  --throttle burstLimit=200,rateLimit=100 \
  --quota limit=500000,period=MONTH --api-stages apiId=a1b2c3d4e5,stage=prod

aws apigateway create-api-key --name partner-a --enabled
aws apigateway create-usage-plan-key --usage-plan-id <plan-id> \
  --key-id <key-id> --key-type API_KEY
```

キーが漏れたら無効化するかプランを変えれば済みますが、キーは認証手段ではなく**上限の識別子**です。認証はJWTかLambda Authorizerで別に掛けます。

### 4.3 タイムアウトとペイロードの限界

| 項目 | REST API | HTTP API |
|---|---|---|
| ペイロード上限 | 10 MB（調整不可） | 10 MB（調整不可） |
| 統合タイムアウト | 50 ms〜**29秒**（既定29秒） | **30秒固定** |
| タイムアウト増設 | Regional・Privateは可、Edgeは不可 | 不可 |
| ヘッダーサイズ | 合計20,480バイト（private API 8,000） | リクエスト行＋ヘッダー10,240バイト |
| アイドル接続タイムアウト | 310秒 | — |
| キャッシュ可能レスポンスサイズ | 1 MB（圧縮後） | — |

Regional・Private REST APIの統合タイムアウトはService Quotasで上げられますが、**リージョンのスロットルクォータを下げる必要**が生じることがあります。Edge-optimized REST APIは29秒で切れます。Lambdaプロキシ統合でLambdaが30秒動いても、ゲートウェイが29秒で先に諦めればクライアントは504を見ます。

### 4.4 レスポンスストリーミング — 29秒と10 MBを回避する方法

2025年11月19日に入ったレスポンスストリーミングは、統合の応答転送モードを`STREAM`にすると有効になります（既定は`BUFFERED`）。

| 項目 | `BUFFERED`（既定） | `STREAM` |
|---|---|---|
| 対応API | すべて | **REST APIのみ** |
| 統合種別 | すべて | `HTTP_PROXY`、`AWS_PROXY`（Lambdaプロキシ、プライベートHTTPプロキシを含む） |
| 最大継続時間 | 29秒 | **最大15分** |
| アイドルタイムアウト | — | Regional・Private **5分**、Edge **30秒** |
| レスポンスサイズ | 10 MB | 10 MB超も可。ただし**最初の10 MB以降は2 MB/sに制限** |
| ステージキャッシュ | 対応 | **不可** |
| コンテンツエンコーディング・VTL応答変換 | 対応 | **不可**（統合側で圧縮） |
| リクエストストリーミング | — | 非対応 |
| バイナリ応答 | binaryMediaTypesの設定が必要 | 設定なしで可 |
| 課金 | リクエスト1件 | レスポンスを**10 MB単位で切り上げ** |

向く用途は3つです。生成AIチャットボットのトークンストリーミング（TTFB改善）、SSEで進捗を送る長時間処理、S3のpresigned URLなしで大きな画像・映像・音声を返すケースです。ただしEdge-optimizedエンドポイントはアイドルタイムアウトが30秒なので、30秒静かになったストリームは切れます。その場合はRegional REST APIを使うか、Regional APIの前にCloudFrontを置いてオリジン応答タイムアウトを延ばします。

`STREAM`に変えると、指定していた統合タイムアウト値は取り除かれ、既定の5分ストリーミングで動きます。長くするには`timeoutInMillis`を最大900000（15分）まで再指定します。レスポンスストリーミングは応答バッファリングを前提とする機能（エンドポイントキャッシュ、コンテンツエンコーディング、VTL応答変換）と併用できません。クライアントやLambdaの接続がタイムアウトで閉じても**Lambda関数が動き続けることがある**こと、HTTPプロキシ統合はバックエンドのヘッダーをすべて受け取るまでステータスコードとヘッダーを送らないことも覚えておくとよいでしょう。

```bash
# 応答転送モードをSTREAMへ切り替え（再デプロイが必要）
aws apigateway update-integration \
  --rest-api-id a1b2c3d4e5 \
  --resource-id aaa111 \
  --http-method GET \
  --patch-operations "op='replace',path='/responseTransferMode',value=STREAM"

# LambdaプロキシならURIもストリーミング呼び出しパスに変える
# arn:aws:apigateway:ap-northeast-2:lambda:path/2021-11-15/functions/<function-arn>/response-streaming-invocations
```

```mermaid
flowchart TB
  A["Request arrives"] --> B["1. Usage plan throttle<br/>per client and method"]
  B --> C["2. Stage method throttle"]
  C --> D["3. Account bucket<br/>10,000 RPS, burst 5,000"]
  D -->|"No token"| E["429 Too Many Requests"]
  D -->|"Token granted"| F{"Over 29 s<br/>or over 10 MB?"}
  F -->|"No"| G["BUFFERED<br/>29 s timeout, 10 MB"]
  F -->|"Yes"| H["STREAM mode<br/>up to 15 min"]
```

## 5. 運用・セキュリティ — ログ、キャッシュ、WAF、TLSポリシー、API Portal、MCP

### 5.1 ログとメトリクス

REST APIはアクセスログ（CloudWatch Logs・Firehose）、実行ログ、X-Rayトレースに対応し、HTTP APIはアクセスログ（CloudWatch Logs）とメトリクスだけに対応します。実行ログを有効にすると、JWT Authorizerはリクエストごとに**トークン原文なしのクレーム要約**を残します。データトレースログは`Authorization`ヘッダーをマスクしますが**カスタムヘッダーは隠さない**ので、トークンを`X-Token`のようなヘッダーで受けるAPIではデータトレースを切るほうが安全です。

| メトリクス | REST API | HTTP API | 意味 |
|---|---|---|---|
| `Count` | 対応 | 対応 | リクエスト数 |
| `4XXError`・`5XXError` | 対応 | `4xx`・`5xx` | ゲートウェイ・統合のエラー |
| `Latency`・`IntegrationLatency` | 対応 | 対応 | 全体遅延とバックエンド遅延 |
| `CacheHitCount`・`CacheMissCount` | 対応 | なし | ステージキャッシュのヒット |

詳細メトリクス（`DetailedMetricsEnabled`）は追加料金がかかるので、まずはステージ単位のメトリクスで始め、必要なステージだけ有効にするのがよいでしょう。

### 5.2 REST APIキャッシュ — 既定TTL 300秒、1 MBの限界

キャッシュはステージ単位でプロビジョニングします。既定TTLは**300秒**、最大3600秒、`0`で無効です。有効にすると**GETメソッドだけが既定でキャッシュ**され、他のメソッドはメソッドオーバーライドで個別に有効にします。キャッシュできるレスポンスは**圧縮後1 MB**までで、キャッシュの作成・削除は約4分、サイズを変えると既存のキャッシュデータはすべて削除されます。ヒットは`CacheHitCount`・`CacheMissCount`で確認し、CloudFrontの`X-Cache`ヘッダーで判断してはいけません。キャッシュキーにはヘッダー・クエリ文字列・パスパラメーターを指定でき、`Authorization`ヘッダーをキーに入れないとユーザーごとのレスポンスが混ざることがあります。

### 5.3 WAF、リソースポリシー、相互TLS

- **AWS WAF**はREST APIのステージに直接関連付けます。HTTP APIはWAFに直接対応しないので、前にCloudFrontを置いてそこでWAFを適用します。
- **リソースポリシー**はREST API専用で、VPCエンドポイント・送信元IP・アカウント単位で呼び出しを制限します。
- **相互TLS（mTLS）**はREST・HTTP APIの両方に対応し、トラストストアに最大1,000個（合計1 MB）の証明書を置けます。

### 5.4 カスタムドメイン、ルーティングルール、TLSポリシー

2025年6月3日からREST APIのカスタムドメインに**ルーティングルール**を使えます。リクエストヘッダー（`version: v1`）とベースパス（`/users`）を組み合わせて特定のステージに送る仕組みで、APIマッピングなしにバージョン切替やA/Bテストを作れます。ルールはAPIマッピングより先に評価され、ドメインあたり50個（増設可）です。HTTP・WebSocket APIはルーティングルールの対象外で、RESTとHTTP APIのマッピングが混在するドメインではルーティングルールを使えません。デュアルスタック（IPv4・IPv6）は2025年3月28日からAPIとカスタムドメインの両方に対応しています。

TLSは既定ポリシーから確認します。新しく作ったREST APIの既定セキュリティポリシーはRegional・Edgeが今も**`TLS_1_0`**、Private APIが`TLS_1_2`、カスタムドメインが`TLS_1_2`です。2025年11月19日に追加された強化ポリシーは名前が`SecurityPolicy_`で始まります。

| ポリシー例 | 最低TLS | 特徴 |
|---|---|---|
| `SecurityPolicy_TLS13_1_3_2025_09` | TLS 1.3 | TLS 1.2・1.0を拒否、TLS 1.3専用 |
| `SecurityPolicy_TLS13_1_3_FIPS_2025_09` | TLS 1.3 | FIPS 140検証モジュール |
| `SecurityPolicy_TLS13_1_2_PFS_PQ_2025_09` | TLS 1.2 | 完全前方秘匿（PFS）＋量子耐性ハイブリッド鍵交換 |
| `SecurityPolicy_TLS13_1_2_FIPS_PFS_PQ_2025_09` | TLS 1.2 | FIPS＋PFS＋PQ |
| `SecurityPolicy_TLS13_1_2_2021_06` | TLS 1.2 | 従来の強化ポリシー |

`SecurityPolicy_`ポリシーを使うには**エンドポイントアクセスモード**も指定する必要があり、`STRICT`はリクエストが同じエンドポイント種別から来たか（Regional・PrivateはSNIホスト一致、EdgeはCloudFrontのドメインフロンティング保護）を検査します。ポリシー変更は約15分かかり、`TLS_1_0`から`TLS_1_2`へは直接変更できません。HTTP・WebSocket APIは`TLS_1_2`のみ対応し、API Gatewayからの外向き（egress）接続もTLS 1.2のみです。

### 5.5 API PortalとAPI Gateway Portals — 名前が似た2つの製品

| 項目 | API Gateway Portals（2025-11-19） | API Portal（2026-11-23） |
|---|---|---|
| 目的 | 自分のAPIを顧客向け開発者ポータルとして公開 | アカウント・組織のAPIを自動検出・評価・文書化 |
| 対象 | API Gatewayに載せた製品 | REST API、ALB、CloudFront |
| 検出 | なし（手動構成） | 設定・トラフィックログベース、shadow APIからmanagedへ |
| セキュリティ態勢 | なし | 認証・リクエスト検証・スロットル・TLS・WAFを点検 |
| AIエンドポイント識別 | なし | MCP・A2A・LLMベースのエンドポイントを識別 |
| 対象外 | — | HTTP・WebSocket APIは検出されない |
| 料金 | 月`$125`（PortalProduct 10個、各40エンドポイント込み）、追加製品`$12.50` | 検出月`$40`（400個込み）＋追加`$0.10`、文書ポータル月`$125`（400個込み）＋追加`$0.30` |

API Portalはソウルを含む30以上のリージョンで使えます。初回有効化からインベントリが整うまで最大24時間かかり、削除・停止したAPIは約30日後に一覧から消えます。`ANY`メソッドや`{proxy+}`パスは設定だけでは検出されず、実際のトラフィックがあって初めて見えます。2つの製品は別物なので、既存のAPI Gateway Portalに公開したAPIが自動でAPI Portalのmanaged APIになるわけではありません。

### 5.6 REST APIをMCPツールに — Bedrock AgentCore Gatewayターゲット

2025年12月2日から、REST APIのステージをAmazon Bedrock AgentCore Gatewayのターゲットとして登録できます。AgentCore GatewayがMCPリクエストをHTTPリクエストに翻訳するので、エージェントは`tools/list`で文書を、`tools/call`で実際のAPIを呼び出します。制約は次のとおりです。

- **パブリックREST APIのみ**対応し、既定エンドポイントを無効化してはいけません。
- すべてのメソッドに`operationName`があるか、ターゲット登録時に名前オーバーライドを作る必要があります（その名前がツール名になる）。
- アウトバウンド認証は`API_KEY`、`NO_AUTH`、`GATEWAY_IAM_ROLE`のみ可能です。
- **CognitoユーザープールやLambda Authorizerで保護したAPIにはMCPクライアントからアクセスできません。**
- APIとAgentCore Gatewayが同じアカウント・同じリージョンにある必要があります。

## 6. トラブルシューティング表とチェックリスト

### 6.1 診断コマンド

```bash
# Authorizerをテスト（メソッドスコープは飛ばす）
aws apigateway test-invoke-authorizer --rest-api-id a1b2c3d4e5 \
  --authorizer-id <authorizer-id> --headers Authorization="Bearer <token>"

# Lambda Authorizerのキャッシュを消す
aws apigateway flush-stage-authorizers-cache --rest-api-id a1b2c3d4e5 --stage-name prod

# VPC Linkの状態を確認（INACTIVE・AVAILABLE）
aws apigatewayv2 get-vpc-link --vpc-link-id <vpc-link-id> --query 'VpcLinkStatus'

# アカウントのスロットル設定を確認
aws apigateway get-account --query 'throttleSettings'

# 4XX・統合遅延のメトリクスを取得
aws cloudwatch get-metric-statistics --namespace AWS/ApiGateway \
  --metric-name IntegrationLatency --dimensions Name=ApiName,Value=orders \
  --start-time 2026-12-31T00:00:00Z --end-time 2026-12-31T01:00:00Z \
  --period 60 --statistics p95
```

### 6.2 症状別トラブルシューティング

| 症状 | 原因 | 対処 |
|---|---|---|
| 別のパスを呼ぶとだけ403「not authorized to access this resource」 | Lambda Authorizerのキャッシュに初回リクエストのARNだけのポリシー | ワイルドカード`*/*`ポリシー、キャッシュキー分離、または`flush-stage-authorizers-cache` |
| Authorizerの作成・更新が失敗する | issuerのdiscovery文書に公開アクセスできない | `/.well-known/openid-configuration`とJWKSをパブリックHTTPSで公開 |
| すべてのトークンが401 | `issuer`設定と`iss`の末尾スラッシュの不一致 | トークンをデコードし`iss`をそのままコピー |
| 新しく発行したトークンが断続的に401 | クライアントとゲートウェイの時計差が60秒超 | NTPで同期 |
| 鍵ローテーション後に401 | `kid`なし、`defaultAlgorithms`にアルゴリズム漏れ、旧鍵を即削除 | `kid`を付与、アルゴリズム追加、旧鍵はトークン期限まで維持 |
| 有効なトークンなのに403 | `scope`/`scp`にメソッドスコープなし、追加クレームの不一致（大文字小文字） | トークンをデコードして確認、`roles`クレームは別処理 |
| 失効させたトークンが通る | JWT Authorizerは失効を確認しない | アクセストークンを短命に、必要ならLambda Authorizer |
| 断続的な429 | アカウントの10,000 RPS・バースト5,000超過、ステージ・Usage Planの上限 | 指数バックオフ＋ジッター、Service Quotas増設、クライアント別上限の分離 |
| 約29秒で504 | 統合が29秒超 | Regional・Privateのタイムアウト増設、または非同期・レスポンスストリーミング |
| 413または応答の切れ | 10 MBペイロード上限 | S3 presigned URL、またはRESTレスポンスストリーミング |
| ストリームが30秒で切れる | Edge-optimizedのアイドルタイムアウト30秒 | Regional REST API、またはCloudFrontの応答タイムアウト延長 |
| 久しぶりにプライベート統合が503・504 | VPC Linkが`INACTIVE`でENIが削除された | 数分待って再プロビジョニング、状態アラームを設定 |
| プライベート統合の503が続く | 別アカウントのリソース、セキュリティグループ・NACLで不通、対応AZ外のサブネット | 同一アカウント確認、SGインバウンドとサブネットAZを点検 |
| HTTP APIのプライベート統合パスにステージ名が付く | HTTP APIはステージ接頭辞を含めて転送 | パラメータマッピングでリクエストパスを`$request.path`に上書き |
| キャッシュを有効にしたがヒットが0 | GETでない、TTL 0、キーパラメーター・認証ヘッダー、1 MB超 | メソッドオーバーライド確認、TTL・キャッシュキーを再設計 |
| HTTP APIにWAFルールを付けられない | HTTP APIはWAF非対応 | CloudFrontを前に置き、CloudFrontにWAFを関連付ける |

### 6.3 実務チェックリスト12項目

1. **要件でAPI種別を決めたか** — APIキー・WAF・キャッシュ・プライベートエンドポイントが必要ならREST、不要ならHTTP API。
2. **計量単位を計算したか** — HTTP APIは512 KB、RESTレスポンスストリーミングは10 MB単位の切り上げ。
3. **トークン検証だけで足りるならJWT Authorizerを使ったか** — カスタムロジックがあるときだけLambda Authorizer。
4. **JWT設定値を確認したか** — issuer・audience・許可アルゴリズム・`kid`・60秒スキュー・JWKSキャッシュ1時間。
5. **private APIでもOIDC discoveryに公開アクセスできるか。**
6. **Lambda Authorizerのキャッシュを有効にしたなら、ポリシーは`*/*`ワイルドカードか。**
7. **VPC Link v2のサブネット・セキュリティグループを先に確定したか** — 作成後は変更不可。
8. **VPC Linkの`INACTIVE`（60日無トラフィック）をアラームで監視しているか。**
9. **29秒・10 MBを超える経路にレスポンスストリーミングか非同期パターンを設計したか。**
10. **スロットルをアカウント上限とクライアント別上限に分けたか** — バーストは増設依頼不可。
11. **REST APIの既定TLSポリシー（`TLS_1_0`）を強化ポリシーに変えたか** — エンドポイントアクセスモードも含めて。
12. **ログ・メトリクス・アラーム（4XX・5XX・IntegrationLatency・VpcLink状態）を付けたか。**

### 6.4 まとめ

API Gatewayの判断は、ほとんどが「機能があるか」より「どのAPI種別でその機能が動くか」で分かれます。JWT AuthorizerはREST APIでも使えるようになり、ALBプライベート統合はVPC Link v2でNLBを外し、レスポンスストリーミングは29秒と10 MBの壁を開きました。ただしその機能はそれぞれ、料金・制約・キャッシュの罠を1つずつ連れてきました。RDS ProxyとLambdaのコールドスタート設計は[Lambdaコールドスタート・同時実行・RDS Proxy設計](/ja/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/)で、CloudFrontのキャッシュキーとOACは[CloudFront実務設計](/ja/posts/aws-cloudfront-caching-oac-edge-functions-design/)で、VPC内外のネットワーク費用は[VPC・NAT Gateway・PrivateLink設計](/ja/posts/aws-vpc-nat-gateway-privatelink-networking-design/)で、認可ポリシーの段階評価は[IAM最小権限・STS設計](/ja/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)で、トークン更新設計は[JWTリフレッシュトークン設計](/ja/posts/jwt-refresh-token-design/)でより深く扱っています。APIの前段の負荷分散は[ECS Fargateアーキテクチャ設計](/ja/posts/aws-ecs-fargate-architecture-deployment-scaling-design/)、レート制限の設計は[APIレート制限設計](/ja/posts/api-rate-limiting-design/)、ストリーミング接続の選択は[SSE vs WebSocket](/ja/posts/sse-vs-websocket-realtime-design/)と続けて読むとよいでしょう。
