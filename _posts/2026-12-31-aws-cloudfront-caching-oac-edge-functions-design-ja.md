---
layout: post
title: "AWS CloudFront実務設計：キャッシュキー・OAC・VPC Origins・Edge関数と定額プラン"
summary: "CloudFrontのキャッシュキーと最小TTLの罠、OAC・VPC Origins・mTLSによるオリジン保護、CloudFront Functionsのネットワーク呼び出し、無効化コスト、2025年に始まった定額プランまで、2026年12月の公式ドキュメントで整理します。"
image: /img/og/aws-cloudfront-caching-oac-edge-functions-design-ja.png
image_alt: "AWS CloudFront実務設計：キャッシュキー・OAC・VPC Origins・Edge関数と定額プラン"
category: 開発
lang: ja
ref: aws-cloudfront-caching-oac-edge-functions-design
permalink: /ja/posts/aws-cloudfront-caching-oac-edge-functions-design/
---

<dl class="facts">
  <div><dt>既定のキャッシュTTL</dt><dd class="long">86,400<small>秒</small></dd></div>
  <div><dt>関数100万回</dt><dd class="long">$0.10</dd></div>
  <div><dt>無料の無効化</dt><dd class="long">1,000<small>パス</small></dd></div>
  <div><dt>Proプラン</dt><dd class="long">$15<small>/月</small></dd></div>
</dl>

CloudFrontを前段に置くのは簡単です。バケットをオリジンに指定してディストリビューションを作れば、その瞬間から世界中のエッジロケーションでコンテンツが配信されます。問題はそのあとです。請求書に想定外の行が現れ、オリジンが`Cache-Control: no-store`を返しているのに同じレスポンスが一日中出続け、デプロイ直後には一部の利用者だけが古いページを見て、CloudFrontを通っていないリクエストがオリジンに紛れ込みます。そのほとんどは、既定値とドキュメントのあいだで決めなければならない値から生まれます。

**2025年11月18日**には、課金の形そのものが一つ増えました。CloudFront CDN、AWS WAF、DDoS対策、Route 53 DNS、CloudWatch Logsの取り込み、サーバーレスエッジコンピューティング、S3ストレージのクレジットを**月額定額**にまとめた**定額プラン（flat-rate pricing plans）**が、Free 0ドル／Pro 15ドル／Business 200ドル／Premium 1,000ドルの4段階で登場し、超過料金はありません。**2026年3月24日**にはLambda@Edge・CAPTCHA・mTLS・AIアクティビティダッシュボードが加わり、**5月12日**にはPremiumの利用枠を最大60億リクエスト・600 TBまで引き上げられ、**9月3日**にはAPI・CLI・CloudFormation・CDKから管理できるようになりました。オリジン側も、**2025年11月6日**にクロスアカウントのVPC Origins、**2026年5月1日**にVPC OriginsのWebSocket、**10月15日**にデュアルスタック、**11月23日**にオリジンへのHTTP/2、**12月10日**にTLSリスナー付きNLBの対応と、対応範囲が広がり続けています。

この記事は2026年12月時点の公式ドキュメント（`docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/`、`aws.amazon.com/cloudfront/pricing/`の料金ページ）を基準に、実務で出会う順に判断を整理します。ドル金額は特に断りのない限り、米国・カナダ・メキシコのエッジ基準です。

1. キャッシュキーの設計 — Cache PolicyとOrigin Request Policyの役割分担、マネージドポリシーのID
2. TTLと`Cache-Control` — 最小TTLの罠、`s-maxage`、stale指示子、エラーのキャッシュ
3. オリジンの保護 — S3 OAC、Lambda function URL OAC、VPC Origins、mTLS
4. エッジ関数 — CloudFront FunctionsとLambda@Edge、KeyValueStore、ネットワーク呼び出し
5. 無効化とデプロイ — ファイル名のバージョニング、タグ無効化、伝播
6. 定額プランとコスト設計 — プラン比較、超過時の挙動、未対応機能、チェックリスト12項目

## 1. キャッシュキーの設計 — Cache PolicyとOrigin Request Policyの役割分担、マネージドポリシーのID

### 1.1 キャッシュキーに入れるものと、オリジンにだけ送るもの

キャッシュヒット率は、結局のところ**キャッシュキーがどれだけ狭いか**で決まります。キーに値を一つ足すたびに同じコンテンツの写しが一つ増え、その写しをそれぞれ埋めなければなりません。逆に値を抜けばオリジンが受け取る情報が減り、キャッシュしてはいけないレスポンスを返すことがあります。この二つを一つの設定に混ぜないよう、CloudFrontは二つのポリシーに分けています。

| 区分 | Cache Policy | Origin Request Policy |
|---|---|---|
| 決めるもの | キャッシュキー（ヘッダー・Cookie・クエリ文字列）と最小・既定・最大TTL | キーには入れずオリジンにだけ渡す値 |
| キーに入れると | 値ごとに別のキャッシュ写し | 影響なし |
| 主な用途 | 静的アセット、HTML、APIレスポンス | CORS用の`Origin`、`Referer`、認証ヘッダー、`Host`の除外 |
| ない場合 | ビヘイビアへの指定が必須 | 最小限のヘッダーだけが転送される |

見落としやすい規則が一つあります。**キャッシュキーに入れた値は、オリジンリクエストにも自動で含まれます。** そのため、オリジンが`Origin`ヘッダーを見るCORSレスポンスでは二度判断が要ります。レスポンスが`Origin`で変わるならキーに入れ、オリジンがログに残したいだけならOrigin Request Policyで送るだけにします。

```mermaid
flowchart TB
  A["ビューアリクエスト"] --> B["キャッシュキーを計算<br/>Cookie・クエリを正規化"]
  B --> C{"同じキーが<br/>エッジにあるか"}
  C -->|"あり・新鮮"| D["エッジから即応答<br/>オリジンリクエスト0"]
  C -->|"なし・期限切れ"| E["Origin Request Policyで<br/>追加の値を渡す"]
  E --> F["オリジンリクエスト<br/>OAC署名・VPC Origin経由"]
  F --> G["TTLを計算<br/>最小と最大の間にクランプ"]
  G --> H["キャッシュに保存して応答"]
```

### 1.2 マネージドポリシーの実際の値

自分で作る前に、マネージドポリシーの中身を見るのが早道です。名前だけで選ぶと、このあと説明する罠に掛かります。

| マネージドCache Policy | TTL（秒）<br>最小・既定・最大 | キャッシュキー |
|---|---|---|
| `CachingOptimized` | `1`<br>`86,400`<br>`31,536,000` | クエリ・Cookieなし、正規化した`Accept-Encoding`のみ |
| `CachingOptimizedForUncompressedObjects` | `1`<br>`86,400`<br>`31,536,000` | 同じで圧縮キャッシュだけ無効 |
| `CachingDisabled` | `0`<br>`0`<br>`0` | なし。動的レスポンス用 |
| `UseOriginCacheControlHeaders` | `0`<br>`0`<br>`31,536,000` | `Host`・`Origin`・`X-HTTP-Method*`**とすべてのCookie** |
| `UseOriginCacheControlHeaders-QueryStrings` | `0`<br>`0`<br>`31,536,000` | 上に加えてすべてのクエリ文字列 |

CLIやCloudFormationに書くポリシーIDは次のとおりです。

```
CachingOptimized                          658327ea-f89d-4fab-a63d-7e88639e58f6
CachingOptimizedForUncompressedObjects    b2884449-e4de-46a7-ac36-70bc7f1ddd6d
CachingDisabled                           4135ea2d-6df8-44a3-9df3-4b5a84be39ad
UseOriginCacheControlHeaders              83da9c7e-98b4-4e11-a168-04f0df8e2c65
UseOriginCacheControlHeaders-QueryStrings 4cc15a8a-d715-48a4-82b8-cc0b614638fe
```

`UseOriginCacheControlHeaders`は名前と違い、**すべてのCookieをキャッシュキーに入れます**。セッションCookieが付くHTMLにこのポリシーを使うと、利用者ごとに写しが一つできてヒット率は事実上ゼロになります。オリジンの`Cache-Control`に任せたいなら、最小TTL 0・既定TTL 0の**カスタムポリシー**を作り、必要な値だけをキーに入れるほうが安全です。

逆に`CachingOptimized`はクエリ文字列をキーから外します。`?page=2`や`?v=3`で内容が変わるパスでは、1ページ目の内容が2ページ目のリクエストに返りかねません。ハッシュ付きの静的ファイルには最適で、クエリで内容が分かれるパスには向きません。

### 1.3 アセットの種類ごとにビヘイビアを分ける

実務では一つのディストリビューションに複数のキャッシュビヘイビアを置き、パスで分けます。よくある四つです。

| パスの例 | キャッシュポリシーとTTL（秒） | キャッシュキーと転送 |
|---|---|---|
| `/assets/app.3f9a1c.js` | カスタム（ハッシュ）<br>`0` / `31,536,000` / `31,536,000` | キーなし · 追加転送なし |
| `/`、`/posts/*`のHTML | カスタム（HTML）<br>`0` / `60` / `300` | キーなし（または言語ヘッダー） · `Host`以外すべて |
| `/api/v1/*` | `CachingDisabled`<br>`0` / `0` / `0` | キーなし · `Authorization`、`Origin` |
| `/api/v1/products` | カスタム（API）<br>`0` / `30` / `120` | 指定したクエリのみ · `Authorization` |

ハッシュ付きアセットは最小TTLを上げる必要がありません。オリジンが`max-age=31536000, immutable`を返すので、最小0でも一年キャッシュされます。最小TTLを上げた瞬間に、オリジンの`no-store`が無視されます。

```hcl
resource "aws_cloudfront_cache_policy" "html" {
  name        = "html-short-ttl"
  min_ttl     = 0
  default_ttl = 60
  max_ttl     = 300

  parameters_in_cache_key_and_forwarded_to_origin {
    enable_accept_encoding_brotli = true
    enable_accept_encoding_gzip   = true
    cookies_config { cookie_behavior = "none" }
    headers_config { header_behavior = "none" }
    query_strings_config { query_string_behavior = "none" }
  }
}

resource "aws_cloudfront_origin_request_policy" "all_but_host" {
  name = "all-viewer-except-host"
  cookies_config { cookie_behavior = "all" }
  headers_config {
    header_behavior = "allViewerExceptHostHeader"
  }
  query_strings_config { query_string_behavior = "all" }
}

resource "aws_cloudfront_distribution" "site" {
  enabled = true

  origin {
    domain_name              = aws_s3_bucket.site.bucket_regional_domain_name
    origin_id                = "s3-site"
    origin_access_control_id = aws_cloudfront_origin_access_control.site.id
  }

  default_cache_behavior {
    target_origin_id       = "s3-site"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    cache_policy_id            = aws_cloudfront_cache_policy.html.id
    origin_request_policy_id   = aws_cloudfront_origin_request_policy.all_but_host.id
    response_headers_policy_id = "67f8449f-13c1-4d29-9b0c-6b0dbb0e1e6b"
  }

  ordered_cache_behavior {
    path_pattern           = "/assets/*"
    target_origin_id       = "s3-site"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    cache_policy_id = "658327ea-f89d-4fab-a63d-7e88639e58f6"
  }

  restrictions {
    geo_restriction { restriction_type = "none" }
  }
  viewer_certificate {
    cloudfront_default_certificate = true
  }
}
```

### 1.4 ヒット率の確認方法

キーを変えた結果はCloudWatchのメトリクスとログで確認します。ディストリビューション単位の`CacheHitRate`はリクエスト数に対するヒットの割合で、`Requests`・`BytesDownloaded`・`BytesUploaded`・`4xxErrorRate`・`5xxErrorRate`・`TotalErrorRate`が一緒に出ます。レスポンスヘッダー`x-cache`は`Hit from cloudfront`、`Miss from cloudfront`、`RefreshHit from cloudfront`、`Error from cloudfront`などの値を返し、標準アクセスログには`x-edge-result-type`（Hit、Miss、RefreshHit、Error、LimitExceededなど）と`x-edge-response-result-type`が残ります。標準ログはリクエスト1件につき1行なので、ヒット率を自分で計算できます。

```bash
# ディストリビューション単位のヒット率（直近1時間、5分間隔）
aws cloudwatch get-metric-statistics \
  --namespace AWS/CloudFront \
  --metric-name CacheHitRate \
  --dimensions Name=DistributionId,Value=E1PDK09ESKHJWT \
             Name=Region,Value=Global \
  --start-time "$(date -u -d '1 hour ago' +%Y-%m-%dT%H:%M:%SZ)" \
  --end-time "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --period 300 --statistics Average
```

数字が低いときは順に見ていきます。クエリ文字列やCookieが不要にキーへ入っていないか、TTLが短すぎないか、`Vary`ヘッダーがレスポンスごとに変わっていないか、署名付きURLのようにアドレスが毎回変わるパスでないか。署名付きURLと署名付きCookieはアドレスやCookieが毎回変わるためキーが一致しません。キャッシュ対象でないなら`CachingDisabled`で分けるほうが適切です。署名付きURLの設計は[Presigned URLによる大容量アップロード設計](/ja/posts/presigned-url-file-upload-design/)で扱っています。

## 2. TTLとCache-Control — オリジンのヘッダーが勝つ場所と負ける場所

### 2.1 計算規則：ヘッダーは最小と最大の間にクランプされる

CloudFrontのTTLは、`オリジンヘッダーが望む値`を`ポリシーの最小・最大TTL`の間に閉じ込める方式です。ヘッダーがなければ既定TTLが使われます。

| オリジンヘッダー | 最小TTL = 0 | 最小TTL > 0 |
|---|---|---|
| `Cache-Control: max-age=N` | Nと最大TTLの小さいほう | Nを最小と最大の間にクランプ |
| `Cache-Control: s-maxage=N` | Nと最大TTLの小さいほう | Nを最小と最大の間にクランプ |
| `Cache-Control`なし | 既定TTL | 最小TTLと既定TTLの大きいほう |
| `Expires: 日時` | 日時と最大TTLの早いほう | 日時を最小と最大の間にクランプ |
| `no-cache`・`no-store`・`private` | 尊重（キャッシュしない） | **無視して最小TTLのあいだキャッシュ** |

最後の行がこの記事で最も重要な一マスです。`CachingOptimized`の最小TTLは1秒なので大きな問題になりませんが、Amplifyのマネージドポリシーは最小2秒・最大600秒です。また、セッション付きのレスポンスをキャッシュするディストリビューションで最小TTLを3,600秒に上げておくと、オリジンが`private`を返しても一時間同じレスポンスが出ます。個人化された内容が混ざりうるパスは**最小TTL 0**を守り、オリジンのヘッダーだけで制御するのが正解です。

もう一つ、**すでにキャッシュされたオブジェクトはTTL設定を変えても残り時間を維持します。** ポリシーを直して伝播が終わっても古い写しが生きているので、急ぐときは無効化も一緒に入れます。

### 2.2 s-maxageでCDNとブラウザを分ける

`max-age`はブラウザとCloudFrontの両方が読み、`s-maxage`は共有キャッシュであるCloudFrontが優先して読みます。そこで「エッジは5分、ブラウザは0秒」という、通常とは逆向きの設定ができます。

```http
Cache-Control: public, max-age=0, s-maxage=300, stale-while-revalidate=600, stale-if-error=86400
```

このレスポンスはブラウザが毎回確認を要求しますが、CloudFrontは5分間自分のキャッシュで応答します。`stale-while-revalidate`は5分を過ぎても古い応答を先に返して裏で更新し、`stale-if-error`はオリジンが5xxを返すか到達できないときに古い応答を使い続けます。どちらも**最大TTLを超えられません**。最大TTLが300秒なら、`stale-if-error=86400`と書いても300秒までです。

`stale-if-error=0`は逆の用途です。オリジンが落ちたときに古い応答を見せてはいけないパス（在庫や決済の状態など）では、この値でエラーをそのまま返します。

### 2.3 エラー応答は既定で10秒キャッシュされる

オリジンが4xx・5xxを返すと、CloudFrontはそのエラーを**既定で10秒**キャッシュします（Error Caching Minimum TTL）。デプロイ直後に設定ミスで403が出ると、直したあとも最大10秒は同じエラーが続きます。オリジンが`Cache-Control: max-age`や`s-maxage`も返す場合は**大きいほうの値**でキャッシュされ、404・410・414・501に`no-store`を付けるとキャッシュしません。S3オリジンではこの値を0にしても1秒として動作します。

CloudFrontがキャッシュするエラーコードは404・414・500・501・502・503・504で、400・403・405・412・415はオリジンが`max-age`か`s-maxage`を返したときだけキャッシュします。障害中に503をキャッシュすると復旧後もしばらくエラーが続くので、ヘルスチェックやAPIのパスはエラーキャッシュTTLを短くします。

### 2.4 レスポンスヘッダーポリシーのCache-Controlはビューアにだけ届く

レスポンスヘッダーポリシーで`Cache-Control`を追加できますが、そのヘッダーは**ビューアへの応答にだけ付き、CloudFrontのキャッシュ判断には影響しません。**「ヘッダーポリシーで`no-store`を入れたからAPIはキャッシュされない」は成り立ちません。キャッシュの可否はキャッシュポリシーが決め、ヘッダーポリシーはブラウザ側の動きだけを変えます。逆向きの罠もあります。**ビューアが送るリクエストの`Cache-Control`・`Pragma`はCloudFrontが無視します。** ブラウザの再読み込みでエッジキャッシュは消せず、そのときは無効化を使います。

### 2.5 ヘッダーの決め方

| 対象 | ヘッダーと理由 |
|---|---|
| `app.3f9a1c.js`、`style.8b2d.css` | `public`, `max-age=31536000`, `immutable`<br>ファイル名のハッシュで版が変わるため無効化は不要 |
| HTML文書 | `public`, `max-age=0`, `s-maxage=60`, `stale-while-revalidate=600`<br>デプロイ後1分で新しい文書、負荷はエッジが吸収する |
| 公開GET API | `public`, `max-age=0`, `s-maxage=30`, `stale-if-error=0`<br>短くキャッシュし、エラーは隠さない |
| ログイン後の応答 | `private`, `no-store`<br>最小TTL 0のパスでのみ意味がある |
| ダウンロードファイル | `public`, `max-age=86400`<br>差し替えが稀 |

```nginx
# nginx: ハッシュ資産とHTMLを分ける
location ~* \.(js|css|woff2|png|svg)$ {
    add_header Cache-Control "public, max-age=31536000, immutable" always;
}

location / {
    add_header Cache-Control "public, max-age=0, s-maxage=60, stale-while-revalidate=600" always;
}

location /api/ {
    add_header Cache-Control "private, no-store" always;
    add_header CDN-Cache-Control "no-store" always;   # 他のCDN向け。CloudFrontは読まない
}
```

ここで`CDN-Cache-Control`に注意が必要です。RFC 9213の標的ヘッダーとして広く使われていますが、**CloudFrontの公式ドキュメントが定めているのは`Cache-Control`と`Expires`だけで、`CDN-Cache-Control`は扱っていません。** CloudFrontでエッジとブラウザを分けるには`s-maxage`とキャッシュポリシーを使います。標的ヘッダーだけに頼ると、既定TTLに静かに落ちることがあります。

Spring Bootなら静的リソースとAPIに別々の値を明示します。

```java
@Configuration
public class CacheHeaderConfig implements WebMvcConfigurer {

    @Override
    public void addResourceHandlers(ResourceHandlerRegistry registry) {
        registry.addResourceHandler("/assets/**")
                .addResourceLocations("classpath:/static/assets/")
                .setCacheControl(CacheControl.maxAge(Duration.ofDays(365)).immutable());
    }

    @Bean
    public Filter cacheControlForApi() {
        return (request, response, chain) -> {
            response.setHeader("Cache-Control", "private, no-store");
            chain.doFilter(request, response);
        };
    }
}
```

## 3. オリジンの保護 — S3 OAC、Lambda function URL OAC、VPC Origins、mTLS

### 3.1 三つの方法と三つのオリジン

オリジンにCloudFrontからだけ到達できるようにする方法は、オリジンの種類で変わります。三つは代替関係ではなく、それぞれ別のオリジンを覆います。

| 方法 | オリジンとプラン | 遮断の仕組み |
|---|---|---|
| S3 OAC | S3バケット · Free | SigV4署名とバケットポリシーの`AWS:SourceArn`条件 |
| Lambda function URL OAC | Lambda function URL · Free | SigV4署名と関数ポリシーの二つの権限 |
| VPC Origins | プライベートサブネットのALB・NLB・EC2 · Business | 専用ENI経由のみ。パブリックアドレスなし |
| Origin mTLS | カスタムオリジン · Business | クライアント証明書の検証 |
| Viewer mTLS | ビューアからCloudFront · Premium | ビューア証明書の検証 |

従量課金ではVPC OriginsもOACも追加費用はありません。定額プランではVPC OriginsとOrigin mTLSがBusiness以上、Viewer mTLSがPremiumで開きます。

```mermaid
flowchart TB
  A["オリジンをインターネットから<br/>隠したい"] --> B{"オリジンは何か"}
  B -->|"S3バケット"| C["S3 OAC<br/>バケットは非公開のまま"]
  B -->|"Lambda function URL"| D["Lambda OAC<br/>AuthType AWS_IAM"]
  B -->|"プライベートサブネットの<br/>ALB・NLB・EC2"| E["VPC Origins<br/>専用ENIで接続"]
  B -->|"パブリックアドレスのある<br/>カスタムオリジン"| F["Origin mTLS<br/>または共有シークレット"]
  C --> G["バケットポリシーに<br/>SourceArn条件"]
  D --> H["InvokeFunctionUrlと<br/>InvokeFunctionの二権限"]
  E --> I["セキュリティグループで<br/>プレフィックスリストを許可"]
```

### 3.2 S3 OAC — 署名とバケットポリシーを揃える

OACは以前のOAIを置き換えます。OAIと違い、すべてのリージョンのバケット、SSE-KMS、`PUT`・`DELETE`のような動的リクエストに対応します。オリジンのドメインはウェブサイトエンドポイントではなく`<bucket-name>.s3.<region>.amazonaws.com`形式である必要があり、バケットの所有権は`Bucket owner enforced`でなければなりません。

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowCloudFrontServicePrincipalReadOnly",
      "Effect": "Allow",
      "Principal": { "Service": "cloudfront.amazonaws.com" },
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::demo-site-bucket/*",
      "Condition": {
        "StringEquals": {
          "AWS:SourceArn": "arn:aws:cloudfront::111122223333:distribution/E1PDK09ESKHJWT"
        }
      }
    }
  ]
}
```

署名の動作（`SigningBehavior`）は`always`（コンソールのSign requests）が基本の推奨です。この設定だけが、CloudFrontとS3のあいだを常にHTTPSで署名します。`never`や`no-override`を選ぶと接続プロトコルがビューアプロトコルポリシーに従い、`Authorization`ヘッダーを上書きしないため、アプリケーションが付けた認証ヘッダーがそのままS3へ届くことがあります。

### 3.3 Lambda function URL OAC — 二つの権限と本文ハッシュ

Lambda function URLをオリジンにするときは、関数URLの`AuthType`を`AWS_IAM`にし、CloudFrontのサービスプリンシパルに権限を与えます。ここで、**2025年10月以降に作成した関数URLは`lambda:InvokeFunctionUrl`と`lambda:InvokeFunction`の両方**が必要です。片方だけだと`403 AccessDeniedException`になります。古いIaCの例をそのまま流用したときによく出るエラーです。

```bash
aws lambda add-permission \
  --function-name demo-api \
  --statement-id AllowCloudFrontServicePrincipal \
  --action lambda:InvokeFunctionUrl \
  --principal cloudfront.amazonaws.com \
  --source-arn arn:aws:cloudfront::111122223333:distribution/E1PDK09ESKHJWT

aws lambda add-permission \
  --function-name demo-api \
  --statement-id AllowCloudFrontServicePrincipalInvokeFunction \
  --action lambda:InvokeFunction \
  --principal cloudfront.amazonaws.com \
  --source-arn arn:aws:cloudfront::111122223333:distribution/E1PDK09ESKHJWT
```

二つ目の罠は本文です。Lambdaは署名のないペイロードを受け付けないため、`PUT`・`POST`ではクライアントが**本文のSHA-256を`x-amz-content-sha256`ヘッダーに入れて**送る必要があります。このヘッダーがないと`InvalidSignatureException`になります。ブラウザはこのヘッダーを送らないので、ブラウザから直接アップロードするパスなら、関数URLではなくAPI Gatewayか署名付きURLを検討します。さらに、ビューアの`Host`ヘッダーをそのまま送るとLambdaが動かないため、オリジンリクエストポリシーは`AllViewerExceptHostHeader`（`b689b0a8-53d0-40ab-baf2-68738e2966ac`）を使います。

### 3.4 VPC Origins — プライベートサブネットをそのままオリジンに

VPC OriginsはプライベートサブネットのALB・NLB・EC2をオリジンにします。CloudFrontがサービス管理のENIをそのサブネットに作るため、オリジンにパブリックアドレスは不要です。

| 項目 | 内容 |
|---|---|
| 対応オリジン | ALB、NLB、EC2。Gateway Load Balancerは不可 |
| VPCの要件 | インターネットゲートウェイが必要（ルーティングには使わない）。プライベートサブネットに空きIPv4アドレスが1つ以上（デュアルスタックならIPv6も1つ） |
| セキュリティグループ | オリジンリソースに必須。NLBも例外ではない |
| 許可の方法 | CloudFrontの管理プレフィックスリスト（`com.amazonaws.global.cloudfront.origin-facing`）またはサービス管理SG（`CloudFront-VPCOrigins-Service-SG`） |
| 追加費用 | なし |
| 制約 | Lambda@Edgeのorigin request・origin responseトリガーは不可。インバウンドNACLは評価されず、アウトバウンドはephemeralポートの許可が必要 |
| クロスアカウント | AWS RAMで共有。消費側アカウントは`us-east-1`で承認し、再共有は不可 |

この一年で機能が増えました。設計書が古い場合は次の表を先に確認します。

| 日付 | 追加されたもの | 実務での意味 |
|---|---|---|
| 2025-11-06 | クロスアカウントVPC Origins（AWS RAM） | ネットワークアカウントとサービスアカウントを分離できる |
| 2026-05-01 | VPC OriginsのWebSocket | プライベートサブネットのリアルタイムサービスも単一の入口に |
| 2026-10-15 | デュアルスタックVPC Origins | プライベートオリジンまでIPv6でエンドツーエンド |
| 2026-11-23 | カスタム・VPCオリジンへのHTTP/2 | 接続数が減り、APIやエージェントの処理に有利 |
| 2026-12-10 | TLSリスナー付きNLB | TLS終端をNLBに置いてもプライベートを維持 |

```bash
# VPCオリジンを作成し、ディストリビューションに接続する（NLBの内部DNS名を使う）
aws cloudfront create-vpc-origin \
  --vpc-origin-endpoint-config \
    EndpointArn=arn:aws:elasticloadbalancing:ap-northeast-2:111122223333:loadbalancer/net/demo/1a2b3c4d5e6f7a8b
```

VPC Originsを使えば、セキュリティグループをCloudFrontのプレフィックスリストに絞れるため、「CloudFrontを通らずにオリジンへ直接届くリクエスト」を構造的に防げます。このときオリジンが見るクライアントIPはビューアのIPではなくCloudFrontのエッジIPです。実際のビューアIPが必要なら、`CloudFront-Viewer-Address`ヘッダーをオリジンリクエストポリシーで転送します。

### 3.5 オリジン保護でよく出る症状

| 症状 | 原因 | 対応 |
|---|---|---|
| CloudFrontでもS3直接でも403 | バケットポリシーの`SourceArn`が別のディストリビューション | ディストリビューションIDを確認して修正 |
| `AccessDeniedException`で403 | 関数URLの権限が`InvokeFunctionUrl`だけ | `lambda:InvokeFunction`を追加 |
| POSTだけ`InvalidSignatureException` | 本文のSHA-256ヘッダーがない | `x-amz-content-sha256`を計算して送る |
| Lambdaオリジンで502 | ビューアの`Host`ヘッダーが転送されている | `AllViewerExceptHostHeader`に変更 |
| VPCオリジンの作成に失敗 | サブネットに空きIPv4がない、SG未装着 | サブネットとセキュリティグループを確認 |
| VPCオリジン接続後にタイムアウト | インバウンドSGでプレフィックスリスト未許可 | `origin-facing`を許可 |
| ログのクライアントIPがAWSの帯域ばかり | プロキシ構成 | `CloudFront-Viewer-Address`を使う |

## 4. エッジ関数 — CloudFront FunctionsとLambda@Edge、KeyValueStore、ネットワーク呼び出し

### 4.1 二つの実行環境の境界

| 項目 | CloudFront Functions | Lambda@Edge |
|---|---|---|
| 言語 | JavaScript（ECMAScript 5.1準拠、ランタイム2.0でasyncとKVS） | Node.js、Python |
| イベント | ビューアリクエスト、ビューアレスポンス | ビューアリクエスト・レスポンス、オリジンリクエスト・レスポンス |
| 実行時間 | 1ミリ秒未満 | 最大30秒 |
| メモリとコード | 2 MB、10 KB | ビューア128 MB、オリジン最大10,240 MB。圧縮50 MB |
| スケール | 毎秒数百万リクエスト | リージョンあたり毎秒10,000リクエスト |
| 本文アクセス | 不可 | 可能 |
| ネットワーク | 同じディストリビューションのオリジンへ**1回** | 任意の宛先が可能 |
| デプロイ | グローバル | `us-east-1`に配置して伝播。番号付きバージョンが必須 |
| 料金 | 100万回あたり0.10ドル（月200万回まで無料） | 100万回あたり0.60ドル＋GB-秒あたり0.00005001ドル、無料枠なし |

選び方は単純です。URLやヘッダーの文字列処理、JWT検証、簡単なリダイレクトはCloudFront Functionsで足り、はるかに安くなります。リクエスト本文を読む、ライブラリが必要、ネットワーク呼び出しが二回以上、オリジンリクエスト・レスポンスの段階で手を入れる、のいずれかならLambda@Edgeです。

```mermaid
flowchart TB
  A["エッジで処理したいロジック"] --> B{"リクエスト本文を<br/>読む必要があるか"}
  B -->|"はい"| C["Lambda@Edge<br/>オリジンイベント"]
  B -->|"いいえ"| D{"ネットワーク呼び出しが<br/>二回以上か"}
  D -->|"はい"| C
  D -->|"いいえ"| E{"ライブラリや長い<br/>実行時間が必要か"}
  E -->|"はい"| C
  E -->|"いいえ"| F["CloudFront Functions<br/>ビューアイベント"]
  F --> G{"値はよく変わるか"}
  G -->|"いいえ"| H["KeyValueStoreを参照"]
  G -->|"はい"| I["cf.fetchを1回<br/>Proプラン以上"]
```

### 4.2 KeyValueStoreでリダイレクト表をコードの外に

KVSは最大5 MB、キー512バイト、値1 KBまで保存できます。リダイレクト表やフィーチャーフラグのように、一日に数回しか変わらないデータに向きます。ランタイム2.0でのみ使え、関数一つにKVS一つ、一つのKVSを最大100個の関数が共有します。

```javascript
import cf from 'cloudfront';

const kvsHandle = cf.kvs();

async function handler(event) {
  const request = event.request;
  const segments = request.uri.split('/');
  const key = segments[1];

  try {
    const target = await kvsHandle.get(key);
    segments[1] = target;
    request.uri = segments.join('/');
  } catch (err) {
    // キーがなければパスをそのままにする
    console.log('kvs miss: ' + key);
  }
  return request;
}
```

注意すべきは`Promise.all`のような組み合わせです。KVSの読み取りを複数まとめて`Promise.all`にすると関数メモリ（2 MB）を大きく消費し、性能の利点もありません。`await`を順に書くのが推奨です。またKVSの参照はCloudTrailのデータイベントに残らないため、「誰がいつどのリダイレクトを変えたか」はデプロイ履歴で管理します。

### 4.3 ネットワーク呼び出し — 2026年11月に増えた選択肢

**2026年11月18日**から、CloudFront Functionsがリクエスト処理中に**同じディストリビューションに設定したオリジンへ1回だけ呼び出せる**ようになりました（`cf.fetch()`、`cf.beacon()`）。以前はこの種のロジックをLambda@Edgeへ移すか、オリジンで処理する必要がありました。

| 項目 | 値 |
|---|---|
| 呼び出し回数 | 呼び出しあたり1回（`fetch`と`beacon`の合計） |
| タイムアウト | 1秒（接続から最後のバイトまで） |
| リクエスト・レスポンス本文 | それぞれ10 KB |
| ヘッダー合計 | 10 KB、名前256バイト・値1,783バイト |
| パスとクエリ | 8 KB |
| 料金 | 100万回あたり0.10ドル（関数呼び出し料金は別）。定額プランはPro以上に含まれる |

便利な反面、境界ははっきりしています。オリジンIDとパスだけを渡し、ホスト名は使えません。OAC署名、VPC Origins、接続の再利用、オリジンのカスタムヘッダー、オリジンmTLSはCloudFrontが代行しますが、**オリジンのレスポンスタイムアウトは1秒で固定**です。遠いオリジンやプライベートIPへのTLS失敗は`TimeoutError`として現れます。さらに次の場合は動作しません。

- Freeプランのディストリビューション、マルチテナント、継続的デプロイ（ステージング）を使うディストリビューション
- `TestFunction` APIやコンソールのテストタブ（このとき`TypeError`になるため、`try`/`catch`で囲まないとテストが失敗します）
- AWS WAFはこの呼び出しを検査せず、CloudFrontは呼び出しの応答をキャッシュしません
- `POST`・`PUT`でLambda function URLを呼ぶときは、本文のSHA-256ヘッダーを関数側で付ける必要があります

```javascript
import cf from 'cloudfront';

async function handler(event) {
  const request = event.request;
  const auth = request.headers['authorization'];

  if (!auth) {
    return { statusCode: 401, statusDescription: 'Unauthorized' };
  }

  try {
    const response = await cf.fetch('/v1/authorize', {
      originId: 'auth-service',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: auth.value, uri: request.uri }),
      includeBody: true,
    });

    if (!response.ok) {
      return { statusCode: 403, statusDescription: 'Forbidden' };
    }

    const result = await response.json();
    request.headers['x-user-id'] = { value: result.userId };
    return request;
  } catch (e) {
    // fail closed: 認証サービスに届かないなら通さない
    console.log('authorize failed: ' + e.name + ': ' + e.message);
    return { statusCode: 503, statusDescription: 'Service Unavailable' };
  }
}
```

ここで設計判断が一つ分かれます。**fail open（失敗しても通す）**か**fail closed（失敗したら遮断する）**かです。設定データを読む呼び出しなら通すほうがよく、認証や決済の判断なら遮断します。どちらでも`try`/`catch`は必須です。捕まえなかったエラーは関数の失敗になり、CloudFrontがビューアに503を返します。

KVSとネットワーク呼び出しの使い分けも明確です。めったに変わらない表（リダイレクト、フラグ）はKVS、リクエストごとに変わる値（トークンの失効、セグメントの割り当て）はネットワーク呼び出しです。一回のリクエストで複数の参照が必要ならKVSです。ネットワーク呼び出しは1回だけで、`Promise.all`で二度呼ぶことはできません。

### 4.4 費用はイベントの位置で決まる

同じ関数でも、どこに付けるかで呼び出し回数が変わります。

- **ビューアリクエスト・レスポンス**のイベントは、**キャッシュヒットを含むすべてのリクエスト**で実行されます。
- **オリジンリクエスト・レスポンス**のイベントは、**キャッシュミスでオリジンへ行くときだけ**実行されます。

月1億リクエスト、ヒット率98%のサイトなら、ビューアリクエストに付けたCloudFront Functionsは1億回実行されて10ドルです。同じロジックをオリジンリクエストのLambda@Edgeに移すと200万回×0.60ドル/100万＝1.20ドルに実行時間の料金が加わりますが、ビューア段階で止められたはずのリクエストがオリジンまで届きます。どちらが安いかは「呼び出し回数」と「オリジン負荷」の合計で見ます。定額プランのPro以上ではCloudFront FunctionsとKVSが含まれるため、ビューア段階で処理できるロジックは定額プランのほうが有利なことが多いです。

Lambda@Edgeの制約も先に知っておきます。関数は`us-east-1`に置き、`$LATEST`やエイリアスではなく**番号付きバージョン**を関連付けます。実行ロールは`lambda.amazonaws.com`と`edgelambda.amazonaws.com`の両方が引き受けられる必要があります。環境変数、VPC接続、レイヤー、X-Ray、プロビジョニング済み同時実行、arm64、コンテナイメージは非対応で、ビューアレスポンスのイベントではステータスコードを変えられません。

## 5. 無効化とデプロイ — ファイル名のバージョニング、タグ無効化、伝播

### 5.1 無効化の上限と費用

| 項目 | 値 |
|---|---|
| 無料のパス | アカウント全体で月1,000パス |
| 超過料金 | 1パスあたり0.005ドル |
| ワイルドカード | `/images/*`も1パスとして計算 |
| タグ無効化 | タグ1つが1パスとして計算され、同じ1,000パスに含まれる |
| 伝播 | 通常は数秒から数十秒 |

無効化はキャッシュを「消す」機能で、「作る」機能ではありません。無効化したパスの次のリクエストは必ずオリジンまで行きます。大量の無効化はオリジンへの負荷集中になり、ドキュメントも`/*`のような全体無効化を常時のデプロイ手順に置かないよう勧めています。

### 5.2 バージョニングと無効化のどちらを使うか

| 方法 | 費用 | 遅延 | 向く対象 |
|---|---|---|---|
| ファイル名のハッシュ | 0 | デプロイ直後 | JS・CSS・画像 |
| パス単位の無効化 | 1,000パスまで無料 | 数秒から数十秒 | HTML、設定ファイル |
| タグ無効化 | 多数のオブジェクトを1パスで | 数秒から数十秒 | 商品一覧のように複数パスが同時に変わる場合 |
| TTLの満了待ち | 0 | TTLの分だけ | めったに変わらない文書 |

静的アセットはハッシュのバージョニング、HTMLは短いTTLと無効化、残りはTTLという組み合わせが一般的です。タグ無効化は2026年12月時点で定額プランのPro以上で提供されます。

```bash
# パスの無効化（1リクエストで最大3,000パスまで）
aws cloudfront create-invalidation \
  --distribution-id E1PDK09ESKHJWT \
  --paths "/index.html" "/posts/aws-cloudfront-caching-oac-edge-functions-design/"

# タグの無効化
aws cloudfront create-invalidation \
  --distribution-id E1PDK09ESKHJWT \
  --invalidation-batch '{
    "Paths": { "Quantity": 0, "Items": [] },
    "CallerReference": "release-2026-12-31"
  }' \
  --paths "#release-2026-12-31"
```

### 5.3 伝播と継続的デプロイ

ディストリビューションの設定を変えると、状態が`InProgress`から`Deployed`に変わるまで通常は数分かかります。そのあいだエッジごとに違う設定で動くことがあり、キャッシュポリシーやTTLを変えた場合は**すでにキャッシュされたオブジェクトが古いTTLを維持**します。設定変更と無効化を一緒に入れるのはこのためです。

無停止で設定を検証したいときは**継続的デプロイ**でステージングディストリビューションを作り、トラフィックの一部を流せます。ただしこの機能はマルチテナント、Anycast IPリスト、リアルタイムログと同様に定額プランでは未対応なので、定額プランのディストリビューションでは小さなパスから段階的に適用する方法で代替します。

## 6. 定額プランとコスト設計 — プラン比較、超過時の挙動、未対応機能、チェックリスト12項目

### 6.1 四つのプラン

定額プランはディストリビューション一つに一つを付け、CDN・WAF・DDoS・DNS・ログ取り込み・エッジコンピューティング・S3クレジットをまとめて覆います。

| 項目 | Free | Pro | Business | Premium |
|---|---|---|---|---|
| 月額 | `0ドル` | `15ドル` | `200ドル` | `1,000ドル` |
| リクエスト枠 | `100万` | `1千万` | `1.25億` | `5億`（最大60億に調整可） |
| 転送枠 | `100 GB` | `50 TB` | `50 TB` | `50 TB`（最大600 TBに調整可） |
| S3クレジット | `5 GB` | `50 GB` | `1 TB` | `5 TB` |
| Route 53レコード | `50` | `100` | `1,000` | `5,000` |
| WAFルール | `5` | `25` | `50` | `75` |
| キャッシュビヘイビア | `5` | `10` | `50` | `100` |
| キャッシュポリシーの自作 | 不可 | 不可 | 可能 | 可能 |
| KeyValueStore・ネットワーク呼び出し | 不可 | 可能 | 可能 | 可能 |
| アクセスログ | 不可 | 可能 | 可能 | 可能 |
| タグ無効化 | 不可 | 可能 | 可能 | 可能 |
| VPC Origins・Origin mTLS | 不可 | 不可 | 可能 | 可能 |
| Viewer mTLS | 不可 | 不可 | 不可 | 可能 |
| Origin Shield・オリジンフェイルオーバー | 不可 | 不可 | 不可 | 可能 |

アカウント単位の上限もあります。プラン100個、**Freeプラン3個**、プランあたりapexドメイン1個です。AWS無料利用枠のアカウントは対象外で、AWS Shield AdvancedやFirewall Managerで管理されるディストリビューションも付けられません。

プランを選ぶときに最初に見るのは「キャッシュポリシーを自分で書く必要があるか」です。Business未満ではキャッシュポリシーやオリジンリクエストポリシーを作れず、既定のルールだけになります。この記事の1〜2章のような設計にはBusiness以上が要ります。個人ブログや小規模サイトならFreeやProで足り、ProでKVS・ネットワーク呼び出し・アクセスログが開きます。

### 6.2 枠を超えたときに実際に起きること

「超過料金なし」は「無制限の性能」とは違います。公式ドキュメントが説明する挙動は次のとおりです。

1. 枠の**3倍までの最初のスパイク**はその月のまま受け入れます。
2. 超過分はすぐではなく、**2〜3か月以上の傾向**で評価します。
3. 枠の50%・80%・100%で通知が届きます。
4. 大幅に長く超えると、**トラフィックの配信方法が調整**されることがあります（より少ないエッジ、より遠いエッジ）。
5. 調整は程度に比例し、上位プランに上げれば元の性能に戻ります。

そして、DDoS対策やAWS WAFが遮断したリクエストは**利用枠に数えられません。** 攻撃を防ぐほど枠が減る、という設計になっていない部分です。

### 6.3 定額プランで使えない機能

プランを付ける前に切っておくべき機能が決まっています。この一年で一部（Lambda@Edge、CAPTCHA、mTLS）は対応しましたが、リアルタイムログ、継続的デプロイ、OAI、レガシーのキャッシュ設定、専用IP、フィールドレベル暗号化、ルールグループは一覧に残っています。既存のディストリビューションを移すときは、まずこの表と突き合わせます。

| 未対応の機能 | 代替 |
|---|---|
| マルチテナントのディストリビューションとテナント | 標準ディストリビューションまたは従量課金 |
| 継続的デプロイ・ステージングディストリビューション | 従量課金 |
| Anycast IPリスト | 従量課金 |
| リアルタイムアクセスログ | 標準アクセスログまたは従量課金 |
| WAFルールグループ | ルールを個別に作成 |
| Targeted Bots、Partner Managed Rules、アカウント作成・乗っ取り対策 | 従量課金 |
| OAI（レガシー） | OAC |
| レガシーのキャッシュ設定、`ForwardedValues` | キャッシュポリシーとオリジンリクエストポリシー |
| 専用IP・SSL、フィールドレベル暗号化、IAMサーバー証明書 | 従量課金、またはACM証明書 |

リソース共有にも制約があります。定額プランのディストリビューションに付けたCloudFront Function、そのKVS、WAF Web ACLは他のディストリビューションと共有できません。プランにはWAF Web ACLが必須で、外すには従量課金に戻す必要があります。複数のディストリビューションが一つの関数やWeb ACLを共有している構成だと、移行のコストがプランの節約を上回ることがあります。

### 6.4 APIで管理するときの安全装置

**2026年9月3日**から`pricingplanmanager`コマンドでプランを作成・変更できます。エンドポイントは`us-east-1`で、有料プランは**二段階承認**を使えます。`create-subscription`の既定は`MANUAL`で、サブスクリプションは`PENDING_APPROVAL`に留まり、`approve-paid-subscription`を別に呼ぶまで課金が始まりません。自動化パイプラインには`CreateSubscription`だけを与え、承認権限は人が使うロールに残すのが推奨です。有効な有料サブスクリプションは**その月の途中で解約・返金できません。**

```bash
# 1段階目: サブスクリプション作成（承認待ち）
aws pricing-plan-manager create-subscription \
  --plan-family CloudFront \
  --plan-tier PRO \
  --resource-arns \
    arn:aws:cloudfront::111122223333:distribution/E1PDK09ESKHJWT \
    arn:aws:wafv2:us-east-1:111122223333:global/webacl/demo-web-acl/a1b2c3d4-5678-90ab-cdef-EXAMPLE22222 \
  --approval-mode MANUAL \
  --region us-east-1

# 2段階目: 人が承認（eTagは1段階目の応答の値）
aws pricing-plan-manager approve-paid-subscription \
  --arn arn:aws:pricingplanmanager:us-east-1:111122223333:subscription/a1b2c3d4-5678-90ab-cdef-EXAMPLE11111 \
  --if-match v1aXample1234 \
  --region us-east-1

# 確認
aws pricing-plan-manager get-subscription \
  --arn arn:aws:pricingplanmanager:us-east-1:111122223333:subscription/a1b2c3d4-5678-90ab-cdef-EXAMPLE11111 \
  --region us-east-1
```

CloudFormationの`AWS::PricingPlanManager::Subscription`は有料サブスクリプションを自動承認しません。スタックを削除すると、解約は**現在の請求期間の末日**に予約されます。

### 6.5 従量課金の単価と比較

定額プランが常に安いわけではありません。トラフィックが少なく機能も限られるなら、従量課金の常時無料枠のほうが有利です。米国・カナダ・メキシコのエッジの主な単価は次のとおりです。

| 項目 | 単価 | 無料枠 |
|---|---|---|
| データ転送 | 最初の10 TBまで0.085ドル/GB、以降は段階的に低下 | 月1 TB |
| HTTPSリクエスト | 10,000件あたり0.0100ドル | 月1,000万件 |
| HTTPリクエスト | 10,000件あたり0.0075ドル | 上と合算 |
| 無効化 | 1パスあたり0.005ドル | 月1,000パス |
| CloudFront Functions | 100万回あたり0.10ドル | 月200万回 |
| KVSの読み取り | 100万件あたり0.03ドル | 月200万件 |
| Lambda@Edge | 100万回あたり0.60ドル＋GB-秒あたり0.00005001ドル | なし |
| Origin Shield | 10,000リクエストあたり0.0075ドル（米国）、0.009ドル（欧州・アジア） | なし |
| リアルタイムログ | 100万行あたり0.01ドル（Kinesisは別） | なし |
| AWSオリジンからCloudFrontへの転送 | 無料 | – |

リージョンごとの転送単価の差は大きいです。日本は次の9 TBまで0.114ドル/GB、アジアパシフィックは0.120ドル/GBで、米国・欧州の0.085ドルより30〜40%高くなります。**Price Class**でエッジを制限すると（Class 100は米国・カナダ・欧州、Class 200はそれにアジア・中東・南部アフリカ、Allは南米・オーストラリアも含む）、トラフィックが一地域に集中しているときに費用を抑えられますが、その外のビューアはより遠いエッジで応答されます。

簡単に比較します。月5,000万リクエスト、8 TB転送、WAFルール10個、アクセスログあり、韓国の利用者が中心のサイトなら、従量課金はおおよそ転送7 TB×0.120ドル≒840ドル、リクエスト4,000万件×0.0120ドル/10,000≒48ドル（アジアパシフィックのリクエスト単価は米国より高い）にWAFとログの費用が加わります。Business 200ドルはこの利用量（1億2,500万リクエスト、50 TB）をすべて覆い、WAFルール50個とログ取り込みも含みます。逆に月300万リクエスト・50 GBなら従量課金は無料枠内で0ドル、定額プランのFreeも0ドルですが、キャッシュポリシーの自作やログが使えない制約が付きます。この計算で分かれるのは**転送量と地域**です。

```mermaid
flowchart TB
  A["月の利用量を<br/>把握しているか"] -->|"いいえ"| B["Cost Explorerで<br/>転送GBとリクエスト数を確認"]
  A -->|"はい"| C{"月の転送が<br/>1 TB以下か"}
  C -->|"はい"| D["従量課金<br/>無料枠を優先"]
  C -->|"いいえ"| E{"キャッシュポリシーの自作や<br/>VPC Originsが必要か"}
  E -->|"はい"| F["Business以上の定額プラン<br/>または従量課金の継続"]
  E -->|"いいえ"| G{"50 TB以下で<br/>WAFとログを使うか"}
  G -->|"はい"| H["Proプランを検討<br/>超過料金なし"]
  G -->|"いいえ"| I["Business・Premium<br/>または従量課金"]
  B --> C
```

定額プランは他の割引やプロモーションと**併用できません。** Savings Plansや個別の価格契約があるアカウントなら、二つのモデルを同じ基準で比べる必要があります。もう一点、定額プランのリクエスト枠に**WAFが遮断したリクエストは含まれませんが、キャッシュから返したレスポンスは含まれます。** ヒット率を上げることは定額プランでもそのままコスト管理です。

### 6.6 症状別のトラブルシューティング

| 症状 | 原因 | 対応 |
|---|---|---|
| オリジンが`no-store`を返すのにキャッシュされる | キャッシュポリシーの最小TTLが0より大きい | 最小TTL 0のポリシーに変更 |
| デプロイ後も古いページが続く | HTMLのTTLが24時間、既存のキャッシュが残る | HTMLは短いTTLと無効化、長いTTLはハッシュ資産だけ |
| ヒット率が20%を下回る | Cookieやクエリ文字列がキーに入っている、署名付きURL | キーを整理し、キャッシュ対象外のパスを分ける |
| `?v=2`を付けても新しいファイルが出ない | `CachingOptimized`がクエリをキーから外す | クエリをキーに入れるポリシー、またはファイル名のハッシュ |
| デプロイ直後に403が続く | エラー応答を10秒キャッシュ | エラーキャッシュTTLを調整し、パスを無効化 |
| 再読み込みしてもエッジキャッシュが消えない | ビューアの`Cache-Control`は無視される | 無効化を使う |
| ヘッダーポリシーに`no-store`を入れたのにキャッシュされる | ヘッダーポリシーはビューア応答にだけ適用 | キャッシュポリシーで制御 |
| ヒット率は高いのに利用者ごとの内容が混ざる | キーに利用者の区別がない | 利用者ごとのパスは`CachingDisabled` |
| Lambda function URLのオリジンで403 | `InvokeFunction`権限がない | 権限を追加 |
| 定額プランに移行できない | リアルタイムログ・継続的デプロイ・OAIなどが有効 | 機能を無効化して再試行 |
| リクエスト枠にすぐ届く | ヒット率の低下でオリジンリクエストが増加 | キャッシュキーとTTLを再設計 |
| プラン変更後も請求が変わらない | ダウングレードと解約は期間末に適用 | 次の請求サイクルまで待つ |

### 6.7 実務チェックリスト12項目

| # | 確認項目 |
|---|---|
| 1 | パスごとにキャッシュポリシーを分け、必要な箇所で最小TTLが0になっているか |
| 2 | キャッシュキーにCookieとクエリ文字列を必要な分だけ入れているか（`UseOriginCacheControlHeaders`の全Cookieの罠を含む） |
| 3 | HTML・API・ハッシュ資産で異なる`Cache-Control`を返しているか |
| 4 | `stale-while-revalidate`と`stale-if-error`が最大TTLより短いか |
| 5 | エラーキャッシュTTLとカスタムエラーページが復旧時間に合っているか |
| 6 | S3はOACと`SourceArn`条件、バケットは非公開、署名は`always`か |
| 7 | Lambda function URLは二つの権限と本文ハッシュの扱いができているか |
| 8 | プライベートオリジンはVPC Originsとセキュリティグループ（プレフィックスリスト）でCloudFrontだけを通しているか |
| 9 | ビューアイベントに付けた関数がキャッシュヒットでも実行される費用を計算したか |
| 10 | デプロイ手順にファイル名ハッシュのバージョニングと必要な無効化が含まれているか |
| 11 | 定額プランなら未対応機能（リアルタイムログ・継続的デプロイ・OAI・レガシーキャッシュ設定）をすべて外したか |
| 12 | 定額プランのリクエスト・転送枠と3倍スパイクの方針を把握し、50%・80%・100%の通知を受け取れるか |

### 6.8 まとめ

CloudFrontの事故は、ほとんどが「既定値がこう動くとは知らなかった」から始まります。最小TTLが0より大きければ`no-store`もキャッシュされ、キーに値が一つ増えればヒット率は半分になり、ヘッダーポリシーの`Cache-Control`はエッジではなくブラウザにだけ届きます。オリジン保護はOAC・VPC Origins・mTLSがそれぞれ別のオリジンを覆うので、「何を隠したいか」から方法を選びます。エッジ関数は2026年11月のネットワーク呼び出しでできることが広がりましたが、1回・1秒・10 KBという境界は変わっていません。

料金は二つの形になりました。トラフィックが小さければ従量課金の常時無料枠が有利で、転送量が多く変動が大きければ定額プランが予測しやすくなります。ただし定額プランにはキャッシュポリシーの自作（Business）、VPC Origins（Business）、リアルタイムログ（未対応）といった制約が付くため、機能要件と枠を並べて選ぶ必要があります。

今日確認することは三つに絞れます。ディストリビューションごとにキャッシュポリシーの最小TTLが0かを見て、HTMLとハッシュ資産の`Cache-Control`が分かれているかを確かめ、オリジンがCloudFront以外の経路でも届かないかを点検することです。この三つだけで請求書と障害の問い合わせは目に見えて減ります。キャッシュ層をHTTPの水準でさらに扱うなら[HTTPキャッシュとCDN実務設計](/ja/posts/http-caching-cdn-design/)、オリジンのストレージ費用は[AWS S3の実務設計とコスト最適化](/ja/posts/aws-s3-storage-classes-lifecycle-security-optimization/)、オリジンのコンピュートは[AWS Lambdaのコールドスタート・同時実行・RDS Proxy設計](/ja/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/)と[AWS ECS Fargate実務設計](/ja/posts/aws-ecs-fargate-architecture-deployment-scaling-design/)、ネットワーク経路は[AWS VPCネットワーク実務設計](/ja/posts/aws-vpc-nat-gateway-privatelink-networking-design/)、権限は[AWS IAM最小権限とクロスアカウント設計](/ja/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)、データベースは[Amazon Aurora PostgreSQL実務設計](/ja/posts/aws-aurora-postgresql-architecture-failover-scaling-design/)で続きます。
