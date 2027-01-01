---
layout: post
title: "AWS CloudWatch実務設計：ログコスト・Essentials・フィールドインデックス、OTelメトリクス・アラーム、S3 Tables・Omniまで"
summary: "CloudWatchのログクラス(Standard・Essentials)とIntelligent Tiering、フィールドインデックス、OTelメトリクス・PromQL、アラーム、Transaction Search、S3 Tables、Omniを2026年末の公式ドキュメントで整理した実務設計ガイドです。"
image: /img/og/aws-cloudwatch-logs-metrics-alarms-omni-design-ja.png
image_alt: "AWS CloudWatch実務設計：ログコスト・Essentials・フィールドインデックス、OTelメトリクス・アラーム、S3 Tables・Omniまで"
category: 開発
lang: ja
ref: aws-cloudwatch-logs-metrics-alarms-omni-design
permalink: /ja/posts/aws-cloudwatch-logs-metrics-alarms-omni-design/
---

<dl class="facts">
  <div><dt>Standard 収集</dt><dd>$0.50</dd></div>
  <div><dt>Essentials 収集</dt><dd>$0.25</dd></div>
  <div><dt>Insights スキャン</dt><dd class="long">$0.005</dd></div>
  <div><dt>OTel メトリクス</dt><dd>$0.50</dd></div>
</dl>

CloudWatchの請求書で最も大きな行は、たいていログの取り込みです。ところが2025年末から2026年末にかけて、ログとメトリクスの扱い方はかなり変わりました。Infrequent Accessクラスは**Essentials**に改名され、2026年7月15日にはアクセスパターンに応じて保存単価を下げる**Intelligent Tiering**が登場しました。11月9日にはアカウント全体に保持期間を課す**アカウントレベルの保持ポリシー**が加わり、ログはデータソース・タイプ単位で管理する統合データ管理(2025年12月2日)と**S3 Tables**連携、**S3サーバーアクセスログ**のCloudWatch直接配信(2026年6月29日)で範囲が広がりました。

メトリクスではOpenTelemetry(OTLP)メトリクスとPromQLが新規ワークロードの推奨経路になり、アラームには**壁時計の評価ウィンドウ**(2026年7月)と**ウォームアップ期間**(2026年8月)が加わりました。9月23日にはAIエージェントの評価まで扱う**CloudWatch Omni**が一般提供となり、10月19日には8リージョンが追加されました。

本稿は2026年12月末から2027年1月初旬の公式ドキュメント(CloudWatchユーザーガイド・CloudWatch Logsユーザーガイド・料金ページ・Price List API・What's New)を突き合わせ、実務で順番に出会う6つの判断を整理します。ドル金額とクォータは特に断らない限り米国東部(バージニア北部、`us-east-1`)基準で、リージョンごとに単価が異なる点を先に断っておきます。

1. ログクラス — Standard・Essentials・Delivery、Intelligent Tiering、アカウントレベルの保持ポリシー
2. ログの検索とコスト — 統合データ管理、S3 Tables、フィールドインデックス、Logs Insightsのスキャン料金
3. メトリクス — Classic vs OTel(OTLP) vs Metric Streams、EMFと高カーディナリティ
4. アラーム — M-of-N、欠損データ、壁時計ウィンドウ・ウォームアップ、複合アラーム、異常検出
5. アプリケーション観測 — Transaction Search、Application Signals、CloudWatch Omni
6. アンチパターン・診断コマンド・トラブルシューティング13行・チェックリスト12項目

## 1. ログクラス — Standard・Essentials・Deliveryと2026年のコスト構造

### 1.1 3つのクラスと名前の変更

ロググループ作成時に選ぶ`logGroupClass`は3つです。この値は**作成後に変更できません**。クラスを先に決め、後で機能が必要になれば新しいロググループを作ってプロデューサーを移すことになります。

| クラス | 用途と特徴 |
|---|---|
| Standard | 既定値。リアルタイム監視と頻繁な検索向け。メトリクスフィルター・購読フィルター・フィールドインデックス・Live Tail・EMF・異常検出をすべてサポート |
| Essentials(旧 Infrequent Access) | コスト効率のよい統合保管。取り込み単価は半分。検索はLogs Insights・PPL・SQL中心で、リアルタイム系の機能は省かれる |
| Delivery | LambdaログをS3やAmazon Data Firehoseへ送るときだけ使う。保持は短く固定で、Logs Insightsなどの機能はない |

改名で実務に引っかかる点があります。公式ドキュメントは**Infrequent AccessクラスをEssentialsに改名**したと述べ、作成APIでは`INFREQUENT_ACCESS`と`ESSENTIALS`の両方を受け付け、今後も両方をサポートするとしています。ただし**2026年12月から`DescribeLogGroups`・`ListLogGroups`などの読み取りAPIは`logGroupClass`に`ESSENTIALS`を返します**。機能と料金の変更はありません。既存コードが文字列`INFREQUENT_ACCESS`を厳密比較したり、IaCがその値だけを許可したりしていると、改名だけで検証が壊れます。両方を受け付けるようにしておくのが安全です。

ドキュメントの食い違いも1つ挙げておきます。Deliveryクラスのログ保持期間は、ログクラスのページが**2日固定**、`CreateLogGroup` APIリファレンスが**1日**と書いています。どちらも変更できない点は同じなので、このクラスを使うときはコンソールで実際の保持を確認するのがよいでしょう。

### 1.2 機能差 — Essentialsで何が省かれるか

Essentialsは「取り込みだけ安く、ほかは同じ」ではありません。アラームを作るための材料がほとんど省かれます。公式の機能表を実務の観点でまとめると次のとおりです。

| 機能 | Standard・Essentials |
|---|---|
| Logs Insights QLコマンド | ほぼ対応 · `pattern`・`diff`・`filterIndex`・`unmask`は除外 |
| PPL・SQL、スケジュールクエリ、S3エクスポート、S3 Tables、Pipelines、データ保護マスキング | 両方対応 |
| Facets、自然言語クエリ支援、前期間との比較 | Standardのみ |
| ログ異常検出、Live Tail、フィールドインデックス | Standardのみ |
| メトリクスフィルター、購読フィルター、Container Insights・Lambda Insightsの取り込み、EMF | Standardのみ |
| `GetLogEvents`・`FilterLogEvents` | Standardのみ。EssentialsはLogs Insightsで参照 |

要するにEssentialsは事後調査用の倉庫です。リアルタイムのアラーム、ダッシュボード用のメトリクス抽出、外部へのストリーミング、Live Tailが必要なログは必ずStandardで作り、クラスは戻せないので一度の判断を間違えると新しいロググループへ引っ越すことになります。Lambdaログなら[AWS Lambda実務設計](/ja/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/)で扱った配信先(Deliveryクラス・S3・Firehose)も併せて比べてください。

### 1.3 料金 — 取り込み・保存・検索の3段構成

CloudWatch Logsの料金は取り込み(Ingest)・保存(Store)・検索(Query)に分かれます。StandardとEssentialsの差は**取り込み単価だけ**で、保存とLogs Insightsのスキャン単価は同じです。

| 項目 | 単価(us-east-1) |
|---|---|
| 標準ログ取り込み(Standard) | `$0.50`/GB |
| Essentialsログ取り込み | `$0.25`/GB |
| 保存(Standardティア) | `$0.03`/GB-月、圧縮バイト基準 |
| 保存(Intelligent Tiering、30日未アクセス) | `$0.018`/GB-月 |
| 保存(Intelligent Tiering、90日未アクセス) | `$0.006`/GB-月 |
| Logs Insightsスキャン | `$0.005`/GB |
| Live Tail | `$0.01`/分、月1,800分まで無料 |
| データ保護(機密情報のスキャン・マスキング) | `$0.12`/GBスキャン |
| 中央集約の追加コピー(アカウント間・リージョン間) | `$0.05`/GB、最初のコピーは無料 |

圧縮率はAWSの料金例でよく**0.15**(30 GBが6 GB)を仮定し、Omniの料金例も4,000 GB × 0.15 × `$0.03`で計算します。無料枠はログ5 GB(取り込み・保存・Insightsスキャンを合算)とLive Tail月1,800分です。

AWSサービスが代わりに配信する**ベンデッドログ(Vended Logs)**はボリューム段階料金です。2025年5月1日からLambdaログもベンデッドログに含まれ、段階はサービス別ではなく**支払者アカウント・リージョン・月単位で合算**され、毎月初にリセットされます。

| 月間取り込み量の段階 | Standard | Essentials |
|---|---|---|
| 最初の10 TB | `$0.50`/GB | `$0.25`/GB |
| 次の20 TB | `$0.25`/GB | `$0.15`/GB |
| 次の20 TB | `$0.10`/GB | `$0.075`/GB |
| 50 TB超 | `$0.05`/GB | `$0.05`/GB |

VPC Flow LogsやRoute 53 Resolverクエリログ([AWS Route 53実務設計](/ja/posts/aws-route53-dns-routing-health-checks-resolver-design/))のようにベンデッドログを複数使っても、合算量で段階が下がります。72 TBのベンデッドログをStandardで受けるAWSの例は`$13,414.40`(取り込み)+`$921.60`(30 TB圧縮保存)=`$14,336`です。

### 1.4 保存コスト — Intelligent Tiering(2026年7月15日)

ログクラスがロググループ単位の**取り込み**の判断なら、保存ティアはアカウント・リージョン単位の**保存**最適化です。2026年7月15日に登場したIntelligent Tieringはアクセスパターンを見て、データを3つのティア間で自動的に移します。

| 保存ティア | 単価 | 条件 |
|---|---|---|
| Standard(既定) | `$0.030`/GB-月 | 新規取り込み、または直近30日以内にアクセス |
| Infrequent Access | `$0.018`/GB-月 | 30日間アクセスがないデータ(31〜90日) |
| Archive Instant Access | `$0.006`/GB-月 | 90日間アクセスがないデータ(91日以上) |

どのティアでもクエリの遅延は同じです。次の操作がデータを読むと、そのデータはStandardティアへ戻り**30日**とどまります。タイマーはアクセスのたびにリセットされます。

- `StartQuery`・`CreateScheduledQuery`によるLogs Insights検索やログアラーム設定
- `FilterLogEvents`・`GetLogEvents`によるログ読み取り
- `CreateExportTask`によるS3エクスポート

ここで大事な区別があります。**Infrequent Access保存ティアとInfrequent Access(=Essentials)ログクラスは別物**です。クラスは作成時に決めて取り込み単価に影響し、保存ティアはアカウント全体に自動適用され、クラスとは無関係です。有効化はリージョンごとのアカウントポリシー1行で、有効化・移行の料金はありません。中東(バーレーン)と中東(UAE)は対象外です。監視用には`AWS/Logs`の`StoredBytes`指標が`StorageType`次元(`Standard`, `Infrequent_Access`, `Archival_Instant_Access`)付きで1日1回発行されます。

```bash
aws logs put-storage-tier-policy --storage-tier INTELLIGENT_TIERING
aws logs get-storage-tier-policy
aws logs put-storage-tier-policy --storage-tier STANDARD   # 元に戻す
```

### 1.5 保持 — 既定は無期限、アカウントポリシーで防ぐ

新しいロググループの保持は既定で**Never Expire(無期限)**です。これがCloudWatchの請求が静かに膨らむ最もよくある原因です。ロググループ単位では`put-retention-policy`で1日から10年(3,653日)の値を設定します。値は1・3・5・7・14・30・60・90・120・150・180・365・400・545・731・1096・1827・2192・2557・2922・3288・3653日です。

2026年11月9日には**アカウントレベルの保持ポリシー**(`PutAccountPolicy`の`RETENTION_POLICY`)が追加されました。アカウント全体またはロググループ名の接頭辞で範囲を決め、既存グループにも遡及(`RETROACTIVE`)、または新規グループのみ(`NEW_ONLY`)に適用できます。実務で注意する規則は次のとおりです。

- アカウント・リージョンあたり最大20ポリシー。ほかのアカウントポリシーと違い選択条件が**重複できます**。重なった場合は**最も長い保持**が勝ち、`NEVER_EXPIRE`が最長です。
- 最小は**30日**です。値は30・60・90・120・150・180・365・400・545・731・1096・1827・2192・2557・2922・3288・3653日、または`NEVER_EXPIRE`です。
- アカウントポリシーはロググループに直接設定した値より優先されます。10年にしていたグループに90日ポリシーをかけると、90日を超えたデータは**削除されます**。
- 反映には**24時間**かかり、作成前に`dryRun`で影響するロググループ数を確認できます。追加料金はありません。

ですから実務では、①ロググループを作るコード・モジュールで保持も決め、②アカウントポリシーで漏れを防ぎ(長い例外は接頭辞ポリシーで)、③AWS Configルール`cw-loggroup-retention-period-check`で戻ったグループを捕まえるか、[EventBridge](/ja/posts/aws-eventbridge-step-functions-orchestration-design/)で`CreateLogGroup`イベントを受けてLambdaが保持を埋める組み合わせを使います。

```bash
# Essentialsロググループ作成 + 直ちに保持を設定
aws logs create-log-group --log-group-name /app/orders --log-group-class ESSENTIALS
aws logs put-retention-policy --log-group-name /app/orders --retention-in-days 30

# アカウント全体の既定90日、既存グループにも遡及
aws logs put-account-policy --policy-name baseline-90d --policy-type RETENTION_POLICY \
  --policy-document '{"retentionInDays":90,"enforcementMode":"RETROACTIVE"}'

# 監査用は長く(重なると長い方が勝つ)
aws logs put-account-policy --policy-name audit-1y --policy-type RETENTION_POLICY \
  --selection-criteria 'LogGroupNamePrefix=/security' \
  --policy-document '{"retentionInDays":365,"enforcementMode":"RETROACTIVE"}'
```

### 1.6 クラス選択のフローチャート

```mermaid
flowchart TB
  S["リアルタイム監視が必要か"] -->|"はい"| ST["Standard"]
  S -->|"いいえ"| D{"S3・Firehose への転送だけか"}
  D -->|"はい"| DL["Delivery"]
  D -->|"いいえ"| E["Essentials"]
```

## 2. ログの検索とコスト — 統合データ管理、S3 Tables、フィールドインデックス

### 2.1 データソース単位の管理 — Unified Data Management(2025年12月2日)

2025年12月2日に公開された統合データ管理は、ログを**ロググループ名**ではなく**データソース名・タイプ**単位で扱います。コンソールのLog Management画面でAWSサービスログ(CloudTrail、VPC Flow、WAF、Route 53 Resolverなど)とサードパーティ(Okta、CrowdStrike、O365、GitHubなど)が自動分類され、フィールドインデックスポリシー・パイプライン・S3 Tables連携をデータソース単位で掛けます。クエリ言語も1つに絞りません。Logs Insights QLのほかにOpenSearchの**PPL**と**SQL**を同じ画面で使い、Facetsパネルでソース・アカウント・リージョン・ログタイプを押して絞り込みます(自然言語クエリ支援はStandardクラスのみ)。

このうちコストに直結するのが**CloudWatch Pipelines**です。完全マネージドの収集・変換パイプラインで、OCSFのような標準形式へ正規化し、Grokでパースし、フィールドを消したり名前を変えたりします。

- パイプラインはソース1つ、順に適用するプロセッサ、シンクで構成されます。ログパイプラインはプロセッサを**最大100個**(ローンチ時の発表資料は19個、現在のドキュメントは100個)、条件ルーティング用の`cloudwatch_logs`シンクを最大10個まで使えます。メトリクスパイプラインはプロセッサ20個・シンク1個で、OTLP経路のみ受け付けます。
- アカウントあたりログパイプライン330本(CloudWatch Logsソース300 + その他ソース30)、メトリクスパイプライン300本です。変換後にイベントが512 KBを超えると変換せず原文のまま流します。
- **パイプライン処理の料金はありません**。標準の取り込み・保存料金だけです。課金時点はソース次第です。AWSサービスソースと既にCloudWatch Logsにあるログはパイプライン前の元ボリュームで、サードパーティソースは処理後のボリュームをベンデッド単価で、S3カスタムソースは処理後のボリュームをカスタム単価で課金します。シンクが複数のロググループでも取り込み課金は1回です。
- プロセッサがイベントを書き換えるので**元のログは残りません**。パイプライン定義にはパスワードやAPIキーのような機密情報を入れないようドキュメントが警告しています。ソウルを含むリージョンで利用できます。

### 2.2 S3 Tables連携とS3サーバーアクセスログ(2026年6月29日)

**S3 Tables連携**は、CloudWatch Logsのログを管理型テーブルバケット`aws-cloudwatch`へ**Apache Iceberg**形式で自動配信します。Athena、Redshift、SageMaker Unified Studio、Spark、TrinoなどのIceberg対応ツールでSQLを回し、CloudWatch外のデータと結合できます。

- アカウントにテーブルバケットが1つでき、**データソース名・タイプ**を連携に関連付けると、そのソースの新しいイベントだけが配信されます。**過去のデータは埋めません(forward-only)**。
- **追加の保存・テーブル保守料金はありません**。ログの取り込み・保存料金だけを払い、クエリはS3 Tables・Athenaの料金です。テーブルの圧縮などの保守もAWSが行います。
- 保持はロググループのポリシーにそのまま従います。ロググループを消すとIcebergデータも消えます。つまりS3 Tablesのコピーは**独立したアーカイブではありません**。
- 読み取り権限は別に与えます。S3コンソールでテーブルバケットの分析連携を有効にし、Lake Formationで読み取るIAMプリンシパルに`SELECT`・`DESCRIBE`を付与して初めてAthenaなどで見えます。
- カスタマー管理KMSキーでログを暗号化する場合は、キーポリシーで`systemtables.cloudwatch.amazonaws.com`と`maintenance.s3tables.amazonaws.com`の利用を許可する必要があります。サービスロールには`logs:integrateWithS3Table`権限が要ります。

**S3サーバーアクセスログ**は2026年6月29日からCloudWatch Logsのベンデッドログソースとして直接配信できます。従来の「S3バケットへ空白区切りテキストを無料配信」は残り、その隣に選択肢が増えた形です。CloudWatch Logsで受け取ると構造化JSONとしてパースされ、数秒でLogs Insightsから検索でき、KMS暗号化・アカウント間・リージョン間集約・メトリクスフィルターとアラームが付きます。組織全体にテレメトリ有効化ルールを掛けて一括で有効にもできます。ただしサーバーアクセスログ自体は**ベストエフォート**で、配信に数時間かかることがある点は従来どおりです。S3側の料金・ライフサイクルは[AWS S3実務設計](/ja/posts/aws-s3-storage-classes-lifecycle-security-optimization/)で詳しく扱いました。

### 2.3 フィールドインデックス — 大文字小文字を守る20個

フィールドインデックスは`=`や`IN`のような**等値比較**にだけ効く索引です。クエリがインデックスされたフィールドを使うと、CloudWatch Logsはその値を持ち得ないイベントを飛ばしてスキャン量を減らします。対象は**JSONとサービスログの構造化形式**だけで、**大文字小文字を区別**します(`requestId`の索引は`RequestId`に一致しません)。ポリシーを作った**後に取り込まれたイベントだけ**が索引され、各イベントは取り込み時刻から**30日**索引されます。消えると再索引されないので、古いデータだけを追う事後調査では効果がありません。

- ポリシー1つにフィールドを**最大20個**。フィールド名は100文字までです。`@`で始まるカスタムフィールドを索引するには`@@userId`のように`@`をもう1つ付けます。
- アカウントレベルのポリシーは最大**40個**(ロググループ名接頭辞基準20 + データソース名・タイプ基準20)で、接頭辞は重ねられません。ロググループ単位のポリシー(`PutIndexPolicy`)を作ると、そのグループはアカウントのグループ基準ポリシーを無視します。
- **既定の索引**はStandardクラスの全ロググループに無料で付き、20個の枠に含まれません。`@logStream`、`@aws.region`、`@aws.account`、`@source.log`、`@data_source_name`、`@data_source_type`、`@data_format`、`traceId`、`severityText`、`attributes.session.id`です。加えてVPC Flow(`action`, `logStatus`, `region`, `flowDirection`, `type`)、Route 53 Resolver(`query_type`, `transport`, `rcode`)、WAF(`action`, `httpRequest.country`)、CloudTrail(`eventSource`, `eventName`, `awsRegion`, `userAgent`, `errorCode`など)の既定索引がデータソースごとに付きます。
- 2026年9月29日から**自動インデックス**が加わりました。クエリで`=`・`IN`に頻繁に使うフィールドをCloudWatch Logsが自ら索引し、20個の枠に含まれず30日間保たれます。永続化するにはポリシーへ昇格させます。
- **`filterIndex`**コマンドは索引のあるロググループだけを選んでスキャンします。商用リージョンで1クエリあたり**最大15,000ロググループ**までで、名前接頭辞5個またはロググループ名50個で選びます。15,000を超える場合は失敗せず、**先に見つかった15,000個だけ**をクエリするので、`ListLogGroupsForQuery`で実際に含まれたグループを確認します。Essentialsにはフィールドインデックス自体がありません。
- `FieldsV2`でフィールドを**FACET**にすると、コンソールでクエリなしに値の分布を見られます(FacetsはStandardのみ)。

```bash
aws logs put-index-policy --log-group-identifier /app/orders \
  --policy-document '{"Fields":["requestId","tenantId"],"FieldsV2":{"statusCode":{"type":"FACET"},"route":{"type":"FACET"}}}'
```

```sql
-- 索引のあるロググループだけをスキャン
fields @timestamp, @message
| filterIndex requestId = "req-7f3c2a"
| filter severityText = "ERROR"
| sort @timestamp desc
| limit 50
```

### 2.4 Logs Insightsの料金と上限 — スキャンしたGBで払う

Logs Insightsの料金は結果行数ではなく**スキャンしたデータ量**です。`$0.005`/GBで、StandardとEssentialsは同じです。Essentialsで取り込み費を半分にしても、検索が多いと料金は変わりません。上限は次のとおりです。

| 項目 | 値 |
|---|---|
| スキャン単価 | `$0.005`/GB(両クラス同額) |
| 既定の返却行数 | 10,000行、`limit`で最大100,000行(QLのみ) |
| `limit any N` | N件見つけた時点でスキャンを止めスキャン量を減らす |
| クエリ制限時間 | 60分 |
| 同時クエリ | QL 100本、PPL・SQLは各15本 |
| 結果の保持 | 7日 |
| 1クエリのロググループ | 商用リージョンで最大15,000個、名前50個または接頭辞5個 |
| クエリ文字列 | 最大10,000文字、データソース最大10個 |

スキャン量がそのまま費用なので、順番を決めておくとよいでしょう。①時間範囲を先に狭め、②`filterIndex`と既定索引(`traceId`, `severityText`, `@logStream`)で絞り、③`fields`で必要なフィールドだけを出し、④並べ替え・集計の前に行を減らし、⑤標本でよければ`limit any`を使います。2026年7月22日にはクエリを実行せず**スキャン予定バイト数だけを返す`estimate`コマンド**が加わり、課金されません。前期間との比較や`pattern`・`diff`はStandard専用で、それ自体がスキャン料金を生みます。1 TBをスキャンするクエリは`1,024 × $0.005 = $5.12`、1日1回30日で`$153.60`です。数十TBのログで繰り返すなら、S3 Tables連携のうえAthenaへ移した方が安くなります。

```sql
-- ルート別5xx件数とp99遅延(集計前に時間・状態で絞る)
fields @timestamp, route, statusCode, durationMs
| filter statusCode >= 500
| stats count() as errors, pct(durationMs, 99) as p99 by route
| sort errors desc
| limit 20
```

## 3. メトリクス — Classic vs OTel(OTLP) vs Metric Streams

### 3.1 2つのメトリクスモデル — OTelが推奨経路に

CloudWatchは今も2つのモデルを両方サポートしますが、公式ドキュメントは**新規ワークロードにOpenTelemetry(OTLP)メトリクス**を勧めています。名前・ラベル・検索言語がすべてオープン標準である点と、課金単位が「シリーズ数」ではなく「取り込んだGB」である点が最大の違いです。

| 項目 | OTelメトリクス(推奨) | Classicメトリクス |
|---|---|---|
| 識別 | 指標名 + ラベル最大150個 | 名前空間 + 指標名 + 次元最大30個 |
| 型 | Gauge・Sum・Histogram・Exponential Histogram | 単一値、統計セット |
| 取り込み | OTLPエンドポイント(SDK・Collector) | `PutMetricData`・EMF |
| 検索 | PromQL API | `GetMetricData`・Metrics Insights |
| アラーム | PromQLベースのアラーム | 標準アラーム |
| 料金 | 取り込みGBあたり`$0.50` | 指標あたり月`$0.30`から |
| 保存 | 15か月込み | 最大15か月(自動ロールアップ) |

重要な制約が1つあります。`GetMetricData`、`GetMetricStatistics`、`ListMetrics`、Metrics Insightsは**Classicメトリクスにのみ**動き、OTelメトリクスはPromQL APIとQuery Studioでしか見られません。既存のダッシュボード・アラーム・連携がClassic APIに紐づいているならそのまま残し、新サービスからOTelへ移すのが現実的です。

### 3.2 Classicの料金 — 指標数とAPIリクエストを別に払う

Classicのカスタムメトリクスは**指標あたり月課金**で、CloudWatchは名前が同じでも**次元の組み合わせが違えば別々の指標**と数えます。料金は時間単位の按分で、その時間に指標が発行された場合だけ発生します。無料枠はカスタム・詳細監視の指標10個とAPIリクエスト100万件です。

| 月間段階 | 指標あたり |
|---|---|
| 最初の10,000個 | `$0.30` |
| 次の240,000個 | `$0.10` |
| 次の750,000個 | `$0.05` |
| 100万個超 | `$0.02` |

これに`PutMetricData`のリクエスト料金が別にかかります。ここで**公式ドキュメントが違う数字を書いている点**を挙げておきます。料金ページ本文は「`PutMetricData` ... `$0.01/M requests`」と書きますが、同じページの計算例(Example 6)は`439,640,000/1,000 × $0.01 = $4,396.40`と**1,000件あたり`$0.01`**で計算し、Price List APIの`CW:Requests`項目も`$0.01 per 1,000 requests`です。本文の`/M`は誤記と見て、予算は**1,000件あたり`$0.01`**で組むのが安全です。AWSの例では51,000台が5分ごとに5指標を発行すると、指標255,000個の`$27,250`にリクエスト`$4,396.40`が加わり月`$31,646.40`になります。

高カーディナリティの罠は計算すると明らかです。指標1つにポッド100 × ルート3 × テナント20を次元で付けるとシリーズは6,000個、最初の段階の単価で月**`$1,800`**です。同じデータをOTelで送ればラベル付きデータポイントのバイト数の合計で課金されるので、ポッド名のようなラベルを増やしても費用は緩やかに増え、シリーズ数できざみよく跳ねません。構造化ログとメトリクスの設計は[構造化ログとメトリクス実務設計](/ja/posts/structured-logging-and-metrics-design/)に続きます。

**EMF(Embedded Metric Format)**はログイベントに`_aws`ブロックを入れて送るとCloudWatchがメトリクスを取り出す仕組みです。`logs:PutLogEvents`権限だけでよく、`cloudwatch:PutMetricData`は不要です。非同期・少なくとも1回の配信なので重複値がまれに出ることがあり、1イベントで定義できる指標は100個まで、タイムスタンプは過去14日・未来2時間以内である必要があります。料金は**ログの取り込み・保存と次元の組み合わせごとのカスタムメトリクス**(Cost Explorerの`MetricStorage:AWS/Logs-EMF`)が両方掛かります。EssentialsではEMFは非対応です。メトリクスフィルター(`MetricStorage:AWS/CloudWatchLogs`)も同じ構造で、ロググループあたり100個までです。

```json
{
  "_aws": {
    "Timestamp": 1798765200000,
    "CloudWatchMetrics": [
      {
        "Namespace": "OrdersApi",
        "Dimensions": [["Service", "Env", "Route"]],
        "Metrics": [{ "Name": "RequestLatency", "Unit": "Milliseconds", "StorageResolution": 60 }]
      }
    ]
  },
  "Service": "orders-api",
  "Env": "prod",
  "Route": "POST /orders",
  "RequestLatency": 142
}
```

上の例で`requestId`や`userId`を次元に入れていないのが要点です。入れた瞬間に次元の組み合わせがリクエスト数だけ増えます。EMFで抽出に失敗したイベントは`AWS/Logs`名前空間の指標で確認します。

### 3.3 OTelメトリクス — GB課金、シリーズ数無関係、15か月保存

OTelメトリクスは**非圧縮のOTLPペイロードの大きさ**で`$0.50`/GBを課金し、**15か月保存**が含まれ、シリーズ数・API呼び出し・別の保存料金はありません。ラベルはデータポイントあたり最大150個まで付きます。属性が10〜15個の一般的なデータポイント1つは**300〜600バイト**なので、100万データポイントがおよそ0.3〜0.6 GBです。同じ量ならClassicのカスタムメトリクスより大抵安いのですが、**送信間隔を半分にすると量はほぼ2倍**になるので60秒が基準です。

- エンドポイント: `https://monitoring.{region}.amazonaws.com/v1/metrics`(例: ソウル `monitoring.ap-northeast-2.amazonaws.com`)
- 認証: AWS SigV4(サービス名`monitoring`、`cloudwatch:PutMetricData`権限)またはベアラートークン。インターネットのないVPCはインターフェースVPCエンドポイント`com.amazonaws.{region}.monitoring`を使います。
- 最初のデータは通常1〜2分でQuery Studioに現れます。ヒストグラムはネイティブに保存され、`_bucket`・`le`ラベルなしで指標名に直接`histogram_quantile`を使います。
- 検索: コンソール(Query Studio・ダッシュボード)のPromQLは無料、**PromQL APIはスキャンしたサンプル100万個あたり`$0.01`**です。サンプルはある時刻の1シリーズの値1つです。**PromQLアラームは基本のアラーム料金に、評価ごとのスキャンサンプル料金が加わります。**
- **ベンデッド指標の拡充**: EC2・RDS・ELBのようなAWS指標をOTel形式に変換し、リソースタグとアカウントメタデータを付けてPromQLで一緒に検索する機能も`$0.50`/GBです。タグが多いほどバイト数が増えます。
- EKS向けContainer InsightsのOTel収集は30秒粒度・ラベル150個までで`$0.08`/GB、API・保存・シリーズ料金はありません。EKS側は[AWS EKS実務設計](/ja/posts/aws-eks-auto-mode-pod-identity-access-entries-design/)と併せてどうぞ。

```yaml
receivers:
  otlp:
    protocols:
      grpc:
        endpoint: 0.0.0.0:4317
      http:
        endpoint: 0.0.0.0:4318
processors:
  batch:
    send_batch_size: 200
    timeout: 10s
exporters:
  otlphttp:
    metrics_endpoint: https://monitoring.ap-northeast-2.amazonaws.com/v1/metrics
    auth:
      authenticator: sigv4auth
extensions:
  sigv4auth:
    service: monitoring
    region: ap-northeast-2
service:
  extensions: [sigv4auth]
  pipelines:
    metrics:
      receivers: [otlp]
      processors: [batch]
      exporters: [otlphttp]
```

`sigv4auth`認証子はOpenTelemetry CollectorのAWS認証コンポーネント(`awsauth`)が提供します。Spring Boot・Micrometerから送るならOTLPレジストリを登録し、`management.otlp.metrics.export.url`を同じエンドポイントに指定します。認証は既定のAWS認証情報チェーンに従います。トレース側は[OpenTelemetry分散トレーシング実務設計](/ja/posts/opentelemetry-distributed-tracing-design/)で扱いました。

```promql
# ルート別の毎秒リクエスト数
sum by (route) (rate(http_server_request_duration_seconds_count[5m]))

# p95遅延 — ネイティブヒストグラムなので _bucket・le なしで計算
histogram_quantile(0.95, sum by (service) (rate(http_server_request_duration_seconds[5m])))

# 5xx比率
sum(rate(http_server_request_duration_seconds_count{http_response_status_code=~"5.."}[5m]))
  / sum(rate(http_server_request_duration_seconds_count[5m]))
```

### 3.4 Metric Streams — 外へ押し出すメトリクス

CloudWatchの外(データレイク・観測ツール)へ指標をリアルタイム配信する機能です。Firehose配信ストリームへ流し、形式は**JSON・OpenTelemetry 1.0.0・OpenTelemetry 0.7.0**から選びます。0.7.0と1.0.0は属性のエンコーディング(`StringKeyValue` vs `KeyValue`)が違うので、パーサーを作り直す必要があります。

- ストリームごとにフィルターを**最大1,000個**まで入れられ、`Include`と`Exclude`を混ぜられません。作成後に条件へ合う新しい指標ができると自動で含まれます。ストリーム数・更新数の制限はありません。
- 常に`Minimum`・`Maximum`・`SampleCount`・`Sum`の4統計を送ります。追加統計はストリームあたり最大100指標に各20個まで設定でき、統計5個ごとにメトリクス更新1件として追加課金されます。OTel形式では`p90`・`p99`のようなパーセンタイルだけ追加できます。
- 料金は**1,000メトリクス更新あたり`$0.003`**にFirehoseの料金(取り込み、必要ならParquet変換・クロスリージョン転送)が加わります。10,000更新/分なら月4億3,200万件で`$1,296`です。
- もっとも、PromQL系の検索・アラームはCloudWatch内のOTelメトリクスで行うのが本筋で、Metric Streamsは外部ストアへのリアルタイム複製と捉えるのがよいでしょう。

```bash
aws cloudwatch put-metric-stream \
  --name prod-ec2-metrics \
  --firehose-arn arn:aws:firehose:ap-northeast-2:111122223333:deliverystream/obs-metrics \
  --role-arn arn:aws:iam::111122223333:role/CWStreamRole \
  --output-format opentelemetry1.0 \
  --include-filters Namespace=AWS/EC2
```

### 3.5 メトリクス経路の選択フローチャート

```mermaid
flowchart TB
  Q{"新規で PromQL を使うか"} -->|"はい"| O["OTel メトリクス (OTLP)"]
  Q -->|"いいえ"| Q2{"AWS 指標を外部へ送るか"}
  Q2 -->|"はい"| MS["Metric Streams + Firehose"]
  Q2 -->|"いいえ"| Q3{"ログから指標を取るか"}
  Q3 -->|"はい"| EMF["EMF (Standard)"]
  Q3 -->|"いいえ"| CL["Classic PutMetricData"]
```

## 4. アラーム — M-of-N、欠損データ、壁時計ウィンドウ・ウォームアップ、複合、異常検出

### 4.1 評価設定 — Period、Evaluation Periods、Datapoints to Alarm

アラームは`Period`ごとにデータポイントを1つ作り、直近**Evaluation Periods(N)**個のうち**Datapoints to Alarm(M)**個がしきい値を超えると`ALARM`になります。MとNが違えば**M-of-N**アラームで、超えたデータポイントは連続でなくても構いません。`Period`1分、N 5、M 3なら、5分の評価区間で3分超えれば発報します。

| 設定 | 意味 |
|---|---|
| Period | データポイント1つの長さ。高解像度は10・20・30秒、標準は60秒から |
| Evaluation Periods(N) | 評価する直近のデータポイント数 |
| Datapoints to Alarm(M) | そのうちしきい値を超える必要がある数。連続不要 |
| 評価区間 | Period × N |
| 高解像度の料金 | Periodが60秒未満ならアラーム指標あたり`$0.30`(標準は`$0.10`) |

M-of-Nは瞬間的なスパイクと一時的な欠損を最も安く濾す方法です。5分のうち3回中2回超えたときだけ発報させれば、デプロイ直後の1回の跳ねや1回の収集失敗でオンコールが起きません。解像度を10秒に下げると検知は速くなりますが料金は3倍になり、高解像度アラームは壁時計ウィンドウを使えません。

### 4.2 欠損データ — 既定の`missing`が生む静かな失敗

監視が止まったり指標がもともと間欠的だったりすると、アラームは4通りのうちどれかで欠損を解釈します。既定は`missing`です。

| 設定 | 欠損の扱い | 向く指標 |
|---|---|---|
| `missing`(既定) | 評価範囲がすべて欠損なら`INSUFFICIENT_DATA` | 状態を見るアラーム。EC2指標アラームに推奨 |
| `notBreaching` | 正常(しきい値内)とみなす | エラー時だけ出る指標(例: DynamoDB `ThrottledRequests`) |
| `breaching` | しきい値超えとみなす | 報告が続くべき指標。ロールバックアラームのように沈黙が障害のとき |
| `ignore` | 現在のアラーム状態を維持 | `AWS/DynamoDB`名前空間アラームの既定値 |

仕組みを知ると罠が見えます。既定のスライディングウィンドウはN個より**広い評価範囲**からデータを取得して欠損を後ろの実データで埋めます。範囲内の実データがN個以上なら欠損設定は使われず、足りない分だけ最小限に埋めます。また最も古い超過データポイントがM個分古く、その後がすべて超過または欠損なら、実データがM個未満でも`ALARM`へ進みます。指標が止まった直後は最後の区間を繰り返し評価して再発報しうるので、Periodを短くする方が安全です。EC2のように稀に欠損する指標は、AWSも`missing`で`ALARM`時にだけ動くよう勧めています。

2026年8〜9月には**ウォームアップ期間**(`WarmUpConfiguration`)が加わりました。新サービスとアラームをCI/CDで同時に作ると、指標がまだ届かない間の欠損設定がすぐ評価されて通知が飛びます。これを防ぎます。1〜2,880分(2日)を指定すると、その間アラームは`INSUFFICIENT_DATA`、評価状態は`IN_WARM_UP`のままでアクションを実行しません。既定では評価ウィンドウがデータで満たされた時点でウォームアップを終え、`OnlyStartEvaluatingAfterWarmUpPeriodEnds`を`true`にすると満了まで待ちます。メトリクスアラームとログアラームの両方で使え、追加料金はありません。

```bash
aws cloudwatch put-metric-alarm \
  --alarm-name orders-5xx-high \
  --namespace OrdersApi --metric-name Http5xx --statistic Sum \
  --period 60 --evaluation-periods 5 --datapoints-to-alarm 3 \
  --threshold 10 --comparison-operator GreaterThanThreshold \
  --treat-missing-data breaching \
  --warm-up-configuration '{"WarmUpPeriodDurationInMinutes":60,"OnlyStartEvaluatingAfterWarmUpPeriodEnds":false}' \
  --alarm-actions arn:aws:sns:ap-northeast-2:111122223333:ops-alerts
```

### 4.3 スライディング vs 壁時計ウィンドウ(2026年7〜8月)

`PutMetricAlarm`の`EvaluationWindow`で評価ウィンドウの境界を選びます。既定は`SlidingWindow`で、2026年7月(What's Newは8月7日)に`WallClockWindow`が加わりました。壁時計ウィンドウは毎時ちょうど、深夜0時、週の始まり(月曜00:00)のように**暦の境界に合わせて**切ります。タイムゾーンはIANA識別子(`Asia/Seoul`, `America/New_York`)かUTCオフセット(5分の倍数)で指定し、省略時はUTC、IANAは夏時間を自動処理します。

| 項目 | SlidingWindow(既定) | WallClockWindow |
|---|---|---|
| ウィンドウの境界 | 評価のたびに転がる | 1分・5分・1時間・1日・1週間の境界に整列 |
| 粒度の制限 | なし | 1分・5分・1時間・1日・1週間のみ。高解像度・複合・PromQLアラームは不可 |
| 検知の時期 | 超えたらすぐ | その期間が**終わってから**反映 |
| 向く用途 | レイテンシ・性能・自動スケーリング | 日次バックアップ・バッチ・週次レポート・コンプライアンス |

たとえば毎晩のバックアップアラームをスライディングにすると、バックアップが30分ずつ遅れた瞬間に24時間の窓が空になり`ALARM`が鳴ります。壁時計は1日ずつ独立に評価するのでその誤報が消えます。ただし期間が終わらないと値が出ないので、**自動スケーリングのアラームには使わないよう**ドキュメントは勧めています。評価頻度自体は同じです(1時間の窓でも毎分評価し、直近に終わった正時を見る)。Metrics Insightsアラームは3時間上限で1周期を余分に取るため、壁時計にすると評価周期が1つ減ります。

### 4.4 複合アラーム — AND・OR・NOT・AT_LEAST

複合アラームは他のアラームの状態を真偽式でまとめ、サービス単位の健全性を作ります。式には`ALARM()`・`OK()`・`INSUFFICIENT_DATA()`・`TRUE`・`FALSE`、演算子`AND`・`OR`・`NOT`、そして2025年11月11日に追加された**`AT_LEAST`**関数を使います。`AT_LEAST(M, STATE_CONDITION, (alarm1, alarm2, ...))`で、Mは個数か百分率(`50%`)、状態は`ALARM`・`OK`・`INSUFFICIENT_DATA`または`NOT ...`です。

- 複合アラーム1つに子アラーム**最大100個**、1つのアラームを参照できる複合アラームは**最大150個**です。式の要素は500個、長さは10,240文字までです。
- 子アラームは同じアカウント・同じリージョンである必要があります。アカウント間観測の監視アカウントの複合アラームだけが例外です。
- 複合アラームが取れるアクションは**SNS通知、Lambda呼び出し、Systems Manager OpsCenterのOpsItem、Incident Managerのインシデント**の4つだけです。EC2停止や自動スケーリングは付けられません。
- ノイズを減らす定石は、**子アラームにアクションを付けず**、複合アラームにだけオンコールのアクションを付けることです。料金は複合アラーム1つにつき月`$0.50`で、子アラームはそれぞれ課金されます。AWSの例では標準アラーム4個+複合1個で`$0.40 + $0.50 = $0.90`です。

```bash
aws cloudwatch put-composite-alarm \
  --alarm-name orders-service-down \
  --alarm-rule 'AT_LEAST(2, ALARM, (orders-az1-5xx, orders-az2-5xx, orders-az3-5xx)) AND NOT ALARM(deploy-in-progress)' \
  --alarm-actions arn:aws:sns:ap-northeast-2:111122223333:oncall-pager
```

上の式は3つのアベイラビリティーゾーンのうち2つ以上で5xxアラームが鳴り、デプロイ中でないときだけサービス障害と判定します。チーム単位の集約やSLOベースの多重ウィンドウ・多重バーンレート通知は[SLOとアラート実務設計](/ja/posts/slo-alerting-burn-rate-alertmanager-design/)で詳しく扱いました。

### 4.5 異常検出 — 2週間の学習とバンド幅

静的しきい値を決めにくい指標には**異常検出**を使います。CloudWatchが過去データから時間帯・曜日ごとのパターンを学び「正常範囲」のバンドを作り、アラームは値がバンドの上・下・外側へ出たときに発報します。

- 学習には直近**2週間**のデータを使いますが、2週間未満でも有効にできます。既存モデルのバンドは最大15分、新規モデルは最大**3時間**で描かれ、学習が進むほど精度が上がります。
- バンド幅は`ANOMALY_DETECTION_BAND(m1, 2)`の第2引数(標準偏差の倍数)で、既定は2、小数も可です。モデルは指標と統計(`Average`など)ごとに別に作られます。
- 異常検出アラームのPeriodは**1分以上**が必要です。デプロイ・障害・休日のような期間は学習から除外でき、夏時間のある時間帯はモデルのタイムゾーンを指定します。
- 水準が急に変わるとモデルが適応するまで数時間かかり、その間は誤報が出えます。バンドを広げるか、事後の期間を除外するとよいでしょう。
- 課金は指標1つ+上下バンド2つ、つまり標準アラーム**3個分`$0.30`**です。

```bash
aws cloudwatch put-anomaly-detector --single-metric-anomaly-detector \
  '{"Namespace":"OrdersApi","MetricName":"RequestLatency","Stat":"p95"}'

aws cloudwatch put-metric-alarm --alarm-name orders-latency-anomaly \
  --comparison-operator LessThanLowerOrGreaterThanUpperThreshold \
  --evaluation-periods 2 --datapoints-to-alarm 2 --threshold-metric-id ad1 \
  --metrics '[
    {"Id":"m1","MetricStat":{"Metric":{"Namespace":"OrdersApi","MetricName":"RequestLatency"},"Period":300,"Stat":"p95"},"ReturnData":true},
    {"Id":"ad1","Expression":"ANOMALY_DETECTION_BAND(m1, 3)","ReturnData":true}
  ]' \
  --alarm-actions arn:aws:sns:ap-northeast-2:111122223333:ops-alerts
```

### 4.6 アラーム料金と設計フローチャート

| アラーム種別 | 料金(us-east-1、月) |
|---|---|
| 標準解像度メトリクスアラーム | アラーム指標あたり`$0.10` |
| 高解像度(60秒未満) | アラーム指標あたり`$0.30` |
| 複合アラーム | 1つあたり`$0.50` |
| 異常検出アラーム | 指標3個分(標準`$0.30`) |
| ログクエリアラーム | 基本アラーム + スキャン`$0.005`/GB |
| PromQLアラーム | 基本アラーム + スキャンサンプル100万個あたり`$0.01` |
| Metrics Insightsアラーム | 基本アラーム + 分析された指標数分 |
| 無料枠 | 標準アラーム指標10個(指標を直接並べるアラームのみ) |

```mermaid
flowchart TB
  A["指標がある"] --> B{"既知のしきい値か"}
  B -->|"はい"| C{"暦の境界が重要か"}
  C -->|"はい"| D["WallClockWindow + 欠損設定"]
  C -->|"いいえ"| E["M-of-N + TreatMissingData"]
  B -->|"いいえ"| F["異常検出バンド"]
  E --> G{"複合アラームにまとめるか"}
  F --> G
  D --> G
  G -->|"はい"| H["複合アラーム (AT_LEAST)"]
  G -->|"いいえ"| I["個別アラーム → SNS"]
  H --> J["SNS → オンコール"]
```

## 5. アプリケーション観測 — Transaction Search、Application Signals、CloudWatch Omni

### 5.1 Transaction Search — すべてのスパンをログとして

Transaction SearchはX-Rayへ届いた**すべてのスパン**を`aws/spans`ロググループへ構造化ログ(OTelセマンティック規約、W3CトレースID)として保存します。ヘッドサンプリングを100%にすれば全リクエストのスパンが残り、ログなのでスパン属性・イベントまでLogs Insightsで検索・集計できます。1つのトレースは**最大10,000スパン**まで可視化できます。

- インデックス: 取り込んだスパンの**1%が無料**でX-Rayトレースサマリーとして索引され、それを超えると索引スパン100万個あたり`$0.75`です。割合は`aws xray update-indexing-rule --name "Default" --rule '{"Probabilistic": {"DesiredSamplingPercentage": 5}}'`(アカウント全体のルール)で上げます。
- 取り込み料金: スパンデータ`$0.35`/GB(最初の10 TB)、次の20 TB `$0.20`/GB、30 TB超`$0.15`/GB。スパンとして届いたログには別のログ取り込み料金は掛かりません。無料体験はアカウントあたり3か月または100 GB・索引スパン100万個の早い方までです。
- OTLPトレースエンドポイントは`https://xray.{region}.amazonaws.com/v1/traces`です。1リクエスト10,000スパン、リクエストサイズ非圧縮20 MB(一部リージョン5 MB)、スパン時刻は未来2時間・過去14日以内である必要があります。
- `aws/spans`ではメトリクスフィルター、購読、ログ異常検出、Contributor Insightsが使えますが、`PutLogEvents`でスパンを直接入れず、スパンデータの加工・拡充もできません。
- Transaction Searchを有効にすると、スパンが検索に見えるまで**約10分**かかります。`aws/spans`は既定で暗号化され、カスタマー管理KMSキーはグループがまだないときだけ自動適用されるので、既にあれば有効化後にロググループへキーを関連付けます。

### 5.2 Application Signals — ゴールデンシグナルとSLO

Application SignalsはCloudWatch Agent・ADOTの自動計装で、サービスのゴールデンシグナル(遅延・エラー・スループット・飽和)、依存関係マップ、SLOを作ります。スパンベースのモードとシグナル(リクエスト・SLO)ベースのモードで課金が異なります。

| 項目 | 料金(us-east-1) |
|---|---|
| Application Signals(ゴールデンシグナル・SLO) | シグナル100万個あたり最初の1億個`$1.50`、次の9億個`$0.75`、10億超`$0.30` |
| Transaction Search込みモード(全スパン) | スパン`$0.35`/GBから(段階制) |
| SLOシグナル | SLOごとにSLI期間あたり2シグナル(1分SLOなら毎分2個) |
| 既定のX-Rayサンプリング | Application Signals有効時に5% |
| 無料体験 | 3か月または100 GB・シグナル1億個 |

SLOの料金を見積もるとき、1つのSLOではなく**SLI期間ごとに2個**が付くのを忘れがちです。1分SLIのSLOが10個なら月`10 × 2 × 43,800分 / 1分 = 876,000`シグナルがSLOだけで生まれます。AWSの例(毎分25,000件のインバウンド + アウトバウンド依存2件 = 月32億8,500万シグナル)はシグナル料金だけで`$1,510.84`です。

### 5.3 CloudWatch Omni — コンソールの外のAI観測環境(2026年9月23日一般提供)

**CloudWatch Omni**はCloudWatchの進化形で、アプリケーションとAIエージェントを一緒に観測するAIベースの環境です。OpenTelemetryを土台にし、2つの面で提供されます。

- **独立したWeb UI**: 組織専用のURLで開き、SSOでサインインします。AWS Management Consoleの外で動き、コンソールは不要です。
- **IDE拡張**: VS Code、Cursor、Kiro向けの無料拡張です。エージェントをローカルで計装・デバッグ・評価でき、**ローカルモードはAWSアカウント不要**です(モデルの認証情報は別)。クラウドにつなぐとローカルのトレースと本番のトレースを並べて見られます。

機能面では、①スペースを作って複数のAWSアカウント・リージョンと他のクラウド(Azure、GCP)のテレメトリを1か所で見て(データは選んだリージョンに保存)、②サービスの依存トポロジーとゴールデン指標(RED)を自動発見し、③チャット・自然言語・クリック・Agent Toolkit for AWSのどれでも検索でき、④根本原因の調査は**AWS DevOps Agent**が助けます。⑤エージェント観測は評価駆動(eval-driven)のワークフローを持ち、LangGraph、CrewAI、OpenAI Agents SDK、Vercel AI SDK、Strandsに対応し、正確性・一貫性・検索品質・ツール選択などの**17個の組み込み評価子**で採点し、プロンプト版の比較・本番トレースからのデータセット作成・実験・回帰検知を行います。

リージョンは当初us-east-1・us-west-2・eu-west-1の3つで、**2026年10月19日に8リージョンが追加**されて現在12リージョンです(オハイオ、カナダ中部、サンパウロ、ムンバイ、シンガポール、シドニー、東京、フランクフルト、ロンドンを含む)。**ソウルリージョンはまだありません。** 他のリージョンのテレメトリは対応リージョンのスペースへ中央集約できます。Observationsはプレビューで、上の12リージョンで提供されます。

料金は取り込み・保存が既存のCloudWatch料金のままで、分析でだけ追加料金が発生します。

| 次元 | 料金 |
|---|---|
| 取り込み | 既存のCloudWatch料金(アプリログ`$0.50`/GB、OTelメトリクス`$0.50`/GB、スパン`$0.35`/GBから、ベンデッドログ段階) |
| 保存 | 圧縮バイト基準、Intelligent Tieringで`$0.030`・`$0.018`・`$0.006`/GB-月 |
| ログ・トレース検索 | `$0.005`/GBスキャン。月間の**ログ+スパン取り込み量の5倍**まで無料 |
| PromQL | Omni UIは無料、APIはサンプル100万個あたり`$0.01` |
| ダッシュボード・アラート・調査エージェント | クォータ内で込み |
| エージェント評価 | Amazon Bedrock AgentCore Evaluations料金 |
| 無料体験 | `$1,000`クレジットを30日、OTLP(OTel)取り込みのみ、組織あたり最大10アカウント |

検索の無料枠は**支払者アカウント傘下の全アカウントのログ・スパン取り込み量を合算**して5倍で計算し、メトリクスと中央集約コピーは含みません。10 TBのログ+2 TBのスパンなら月60 TBまで検索が無料です。AWSの例(アプリログ3 TB + OTelメトリクス1 TB + スパン1 TB、1か月保存)は`$1,500 + $500 + $350 + $18 + $25 = $2,393`です。

### 5.4 何をいつ使うか

| 必要なこと | ツール |
|---|---|
| すべてのスパンをログのように検索し1万スパンのトレースを見る | Transaction Search(`aws/spans`) |
| サービスのゴールデンシグナル・SLO・依存マップを自動で | Application Signals |
| アプリとエージェントをトポロジー・チャット・評価で一緒に観測 | CloudWatch Omni |
| エージェント応答の品質を点数で比較し回帰を検知 | Omni評価子(+ AgentCore Evaluations課金) |

```mermaid
sequenceDiagram
  participant App as OTel SDK・Collector
  participant CW as CloudWatch
  participant TS as Transaction Search・Signals
  participant OM as CloudWatch Omni
  App->>CW: OTLP metrics /v1/metrics
  App->>CW: OTLP logs
  App->>TS: OTLP traces (X-Ray エンドポイント)
  TS->>CW: aws/spans ロググループへ格納
  CW->>OM: 同じテレメトリ (コピーなし)
  OM->>OM: トポロジー・ゴールデン指標・評価
  OM-->>App: 調査結果・評価スコア
```

## 6. アンチパターン・診断コマンド・トラブルシューティング・チェックリスト

### 6.1 2026年によく見るアンチパターン

- **Essentialsを業務ログ全体に一括適用**: メトリクスフィルター・購読フィルター・フィールドインデックス・Live Tail・EMFがなくなりアラームを作れず、クラスは戻せません。事後調査用・デバッグ用ログにだけ使います。
- **保持ポリシーのないロググループ**: 既定はNever Expireです。作成コードに保持を入れ、アカウントポリシーで漏れを防ぎます。
- **索引なしで数十TBを`filter`でなめる**: 等値比較フィールド20個を索引にし`filterIndex`で引きます。`filter`は索引のないグループも全部スキャンします。
- **過去ログも索引されるという期待**: ポリシー作成後に取り込まれた分だけ、30日間だけ索引されます。
- **大文字小文字が違うフィールド名の索引**: `requestId`を索引したのにログが`RequestId`なら効果ゼロです。
- **Classic指標の次元にリクエストID・ユーザーIDを入れる**: 次元の組み合わせごとに月`$0.30`が付き費用が爆発します。OTelでもラベルのカーディナリティは抑えます。
- **`PutMetricData`単価を`$0.01/M`の文言だけで信じる**: Price List APIと計算例は1,000件あたり`$0.01`です。料金ページ本文が食い違うのでPrice Listを見ます。
- **EssentialsにEMF・メトリクスフィルターを期待**: 非対応です。EMFはログの取り込み・保存と次元組み合わせごとのカスタムメトリクスを両方課金します。
- **欠損の既定(`missing`)でエラー性指標のアラーム**: データがないと`INSUFFICIENT_DATA`のままで通知が来ません。イベント性指標は`notBreaching`が正解です。
- **ウォームアップなしの新規サービスアラーム**: デプロイ直後の欠損で通知が飛びます。`WarmUpConfiguration`をCI/CDテンプレートへ入れます。
- **PromQLアラームもコンソールのように無料と期待**: 評価のたびにスキャンサンプル料金が付きます。無料はコンソール・ダッシュボード検索だけです。
- **Transaction Searchを有効にして索引率を放置**: 1%超の索引は100万スパンあたり`$0.75`、取り込みは`$0.35`/GBからです。ヘッドサンプリング100%と合わせて費用を計算します。

### 6.2 診断コマンド

```bash
# ログクラス・保持・保存量を一望
aws logs describe-log-groups \
  --query 'logGroups[].[logGroupName,logGroupClass,retentionInDays,storedBytes]' --output table

# アカウントポリシーと保存ティア
aws logs describe-account-policies --policy-type RETENTION_POLICY
aws logs describe-index-policies --log-group-identifiers /app/orders
aws logs get-storage-tier-policy

# アラームの状態・履歴
aws cloudwatch describe-alarms --state-value ALARM \
  --query 'MetricAlarms[].[AlarmName,StateReason]' --output table
aws cloudwatch describe-alarm-history --alarm-name orders-5xx-high \
  --history-item-type StateUpdate --max-items 10

# Transaction Searchの索引ルール
aws xray get-indexing-rules

# 直近のLogs Insightsクエリが実際に含めたロググループ
aws logs list-log-groups-for-query --query-id "$QUERY_ID"
```

### 6.3 症状別トラブルシューティング

| 症状 | 原因 | 対処 |
|---|---|---|
| Essentialsグループで`GetLogEvents`が失敗 | クラス非対応のAPI | Logs Insights QL・PPL・SQLで検索 |
| Essentialsでメトリクスフィルターを作れない | 非対応機能 | Standardの新グループへ移すか、アプリからOTel・EMFで直接発行 |
| 索引を作ったのに`filterIndex`が空 | ポリシー前のデータ、大文字小文字不一致、Essentials | ポリシー後の取り込み分のみ索引。フィールド名を正確に、クラス確認 |
| `filterIndex`が一部のロググループを取りこぼす | 1クエリ15,000個の上限 | 接頭辞5個に絞るかクエリ分割、`ListLogGroupsForQuery`で確認 |
| 保持がアカウントポリシーと違う | アカウントポリシーがグループ設定を上書き、反映24時間 | `dryRun`で事前確認、`retentionPolicyName`を確認 |
| 保存費が想定より高い | Intelligent Tiering未設定、検索でStandardへ昇格を繰り返す | `put-storage-tier-policy`、`StoredBytes`の`StorageType`確認 |
| アラームが`INSUFFICIENT_DATA`のまま | 欠損+既定`missing`、ウォームアップ中 | `TreatMissingData`調整、評価状態`IN_WARM_UP`確認 |
| アラームが遅れて鳴る | `WallClockWindow`は期間終了後に反映 | リアルタイム検知と自動スケーリングはスライディング |
| 複合アラームが鳴らない | 別リージョン・別アカウント、子アラーム状態、`AT_LEAST`書式 | 同一アカウント・リージョン、`AT_LEAST(M, ALARM, (...))`確認 |
| 異常検出アラームが急増後も鳴り続ける | モデル適応に数時間、新バンド最大3時間 | 除外期間を設定、バンド幅を調整 |
| カスタムメトリクス料金が高い | 次元の組み合わせ爆発 | 次元を削るかOTelへ移行、Cost Explorerの`MetricMonitorUsage`確認 |
| EMF指標が見えない | Essentials、1イベント100個超、時刻範囲外 | Standard確認、ペイロード確認、`AWS/Logs`の失敗指標確認 |
| Transaction Searchにスパンが出ない | 有効化直後10分待ち、索引率0 | 10分後に再確認、`aws/spans`と索引ルール確認 |

### 6.4 実務チェックリスト12項目

- [ ] 全ロググループでクラス(Standard・Essentials・Delivery)を根拠付きで決め、IaCに固定したか
- [ ] 作成時に保持を設定し、アカウントレベルの保持ポリシーを`dryRun`で確認して適用したか
- [ ] リージョンごとにIntelligent Tieringを有効にし、30日・90日未アクセスの保存単価を下げたか
- [ ] よく絞るフィールドを20個以内の索引ポリシー(またはアカウントポリシー)にしたか
- [ ] クエリに`filterIndex`・時間範囲の縮小・`limit any`を使い、`estimate`でスキャン量を確認しているか
- [ ] S3 Tables連携が必要ならデータソース関連付け、Lake Formationの`SELECT`、KMSキーポリシーを確認したか
- [ ] 新規ワークロードはOTel(OTLP・PromQL)へ進み、既存Classicの指標数・リクエスト数を予算に入れたか
- [ ] EMF・メトリクスフィルターを使うロググループがStandardクラスか
- [ ] アラームごとに`TreatMissingData`、`WarmUpConfiguration`、M-of-Nを明記したか
- [ ] 日次・週次のバッチアラームは`WallClockWindow`とタイムゾーンを指定したか
- [ ] 複合アラーム(`AT_LEAST`・`NOT`)でオンコール通知をサービス単位にまとめ、子アラームにアクションを付けていないか
- [ ] Transaction Searchの索引率・サンプリング、Application Signals・Omniの導入を費用見積もりで確認したか

### 6.5 まとめ

2026年のCloudWatchは「ログを集めてメトリクスでアラームを鳴らす」から「データソース単位でログを管理し、オープン標準のメトリクス・スパンの上にアラームとAI調査を載せる」へ進みました。変わったことは多そうに見えますが、実務の順番は単純です。まずロググループのクラスと保持をIaCで固定し、索引とスキャン範囲で検索費を抑え、新しいメトリクスはOTelで送り、アラームには欠損・ウォームアップ・複合ルールを付けます。その上でTransaction SearchやOmniは費用を計算できたところで足せばよいのです。
