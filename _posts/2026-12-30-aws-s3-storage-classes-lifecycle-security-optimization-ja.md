---
layout: post
title: "AWS S3の実務設計とコスト最適化：ストレージクラス・Lifecycle・条件付き書き込み・S3 Tables"
summary: "ストレージクラスとLifecycle移行の罠（128KBルール・最低保管期間）、条件付き書き込み・削除、Bucket Keys、S3 Metadata・Tables V3・Vectorsまで公式ドキュメント基準で整理したS3実務ガイドです。"
image: /img/og/aws-s3-storage-classes-lifecycle-security-optimization-ja.png
image_alt: "AWS S3の実務設計とコスト最適化：ストレージクラス・Lifecycle・条件付き書き込み・S3 Tables"
category: 開発
lang: ja
ref: aws-s3-storage-classes-lifecycle-security-optimization
permalink: /ja/posts/aws-s3-storage-classes-lifecycle-security-optimization/
---

<dl class="facts">
  <div><dt>移行の下限</dt><dd class="long">128<small>KB</small></dd></div>
  <div><dt>Bucket Key 削減</dt><dd class="long">99<small>%</small></dd></div>
  <div><dt>インデックス当たり</dt><dd class="long">20<small>億</small></dd></div>
  <div><dt>Deep Archive 最低</dt><dd class="long">180<small>日</small></dd></div>
</dl>

S3は使い始めるのにほとんど設定がいりません。バケットを作り`aws s3 cp`でアップロードすれば、その瞬間から11個の9（99.999999999%）の耐久性とミリ秒単位のレイテンシが手に入ります。だから多くのチームは、ストレージクラスを「コンソールのドロップダウン1つ」だと考えます。けれどS3の請求書で想定外の数字が出る場所は、保存容量の行ではなく、その隣の行です。7日前に途切れたマルチパートアップロードのパートが何か月も保存料金を生み、100KBのログが何百万個も移行リクエスト料金と128KB未満の既定ルールに引っかかり、SSE-KMSのバケットではオブジェクトごとにKMS呼び出しが発生し、2つのワーカーが同じキーへ同時に書いて片方の結果が警告なしに上書きされます。

2024年から2026年にかけて、S3の外側の条件も大きく変わりました。2024年9月にStorage Classへの移行の既定値が変わり、**128KB未満のオブジェクトはどのクラスにも移行されなくなりました**。2024年11月には`If-Match`による条件付き書き込みとバケットポリシー用の条件キーが入りました。2025年9月16日には汎用バケットに**条件付き削除**が追加され、同年12月にはベクトルの保存・検索のための**S3 Vectors**が一般提供されました。2026年9月30日には**S3 TablesがApache Iceberg V3のデータ型すべて**に対応し、削除ベクトルと行リネージがS3の中に入りました。この記事は2026年12月時点の公式ドキュメントを基に、クラス選択、Lifecycle、条件付きリクエスト、暗号化とBucket Keys、データ・AI機能、運用チェックまで実務の順に整理します。

1. ストレージクラスの選択 — 8クラス、最低保管期間・最低課金サイズ、Intelligent-Tiering
2. Lifecycle移行の罠 — 128KBの既定ルール、最低保管期間、タグの再評価、ルールJSON
3. 条件付き書き込みと条件付き削除 — If-None-Match・If-Match、ステータスコード、バケットポリシーでの強制、Java SDK v2
4. セキュリティと暗号化 — Block Public Access、SSE-KMS Bucket Keys、キーポリシー・CloudTrailの変化
5. データ・AIプラットフォーム機能 — S3 Metadata、S3 Tables Iceberg V3、S3 Vectorsの上限
6. コストの落とし穴・監視・診断、チェックリスト12項目

## 1. ストレージクラスの選択 — 8クラス、最低保管期間・最低課金サイズ、Intelligent-Tiering

### 1.1 クラスごとの最低保管期間と最低課金サイズ

S3のストレージクラスは、よく読むデータ（Standard、Express One Zone）、アクセスパターンが分からないデータ（Intelligent-Tiering）、あまり読まないデータ（Standard-IA、One Zone-IA）、長期保管（Glacier Instant Retrieval、Glacier Flexible Retrieval、Glacier Deep Archive）に分かれます。単価だけで選べないのは、**最低保管期間、最低課金サイズ、メタデータのオーバーヘッド、取得料金**がクラスごとに違うためです。

| クラス | 最低保管 | 最低課金サイズ | 特徴 |
|---|---|---|---|
| Standard | なし | なし | 既定クラス。3AZ以上、可用性99.99%設計（SLA 99.9%） |
| Intelligent-Tiering | なし | 128 KB | 未アクセス30日・90日で自動移動。128 KB未満は監視対象外 |
| Express One Zone | 1時間 | なし | ディレクトリバケット、単一AZ、1桁ms、最大200万リクエスト/秒 |
| Standard-IA | 30日 | 128 KB | ミリ秒読み取り、GB単位の取得料金、3AZ以上 |
| One Zone-IA | 30日 | 128 KB | 単一AZ、Standard-IAより約20%安い。再作成可能なデータ |
| Glacier Instant Retrieval | 90日 | 128 KB | アーカイブだがミリ秒読み取り。取得料金あり |
| Glacier Flexible Retrieval | 90日 | メタデータ40 KB | 分〜時間で復元（1分〜12時間）、32 KBのインデックス追加 |
| Glacier Deep Archive | 180日 | メタデータ40 KB | 12時間以内に復元、最低の保存単価 |

この表の2列が実際の請求を作ります。**Standard-IA・One Zone-IA・Glacier Instant Retrievalは128KB未満のオブジェクトも128KBとして課金**され、最低保管期間の前に削除・上書き・別クラスへの移行をすると**残り期間の日割りで早期削除料金**がかかります。Glacier Flexible RetrievalとGlacier Deep Archiveはオブジェクトごとに**8KBはStandard料金、32KBはアーカイブ料金**でメタデータが追加課金されます。10KBのログを何百万個もDeep Archiveへ送ると、保存データよりメタデータの料金が大きくなることがあります。

リージョンごとに価格は違うので、ここではus-east-1の公開料金表（2026-12-14公開分、最初の50TBの帯）で目安を見ます。

| クラス | 保存（GB-月） | メモ |
|---|---|---|
| Standard | $0.023 | よく読むデータの基準線 |
| Intelligent-Tiering | Frequent $0.023 / IA $0.0125 / Archive Instant $0.004 | 1,000オブジェクト当たり月$0.0025の監視料金 |
| Standard-IA | $0.0125 | GB当たりの取得料金・最低30日 |
| One Zone-IA | $0.01 | 単一AZ |
| Glacier Instant Retrieval | $0.004 | 取得$0.03/GB |
| Glacier Flexible Retrieval | $0.0036 | 復元速度別の料金 |
| Glacier Deep Archive | $0.00099 | 最低180日 |

単価の差だけなら100倍を超えますが、請求書は`保存単価 × GB + リクエスト・移行・取得料金 + 最低保管・最低サイズの補正`の合計です。ですから「古いものは全部Glacierへ」ではなく、**オブジェクト数とサイズ分布を先に見て**クラスを選びます。

### 1.2 Intelligent-Tieringのアクセス層と128KBの境界

S3 Intelligent-Tieringはアクセスパターンが分からない、または変わるデータのためのクラスです。オブジェクトを層の間で自動的に移し、移動に追加料金も取得料金もかかりません。

| 層 | 移動条件 | 保存単価（us-east-1） | メモ |
|---|---|---|---|
| Frequent Access | アップロード・移行直後の既定層 | $0.023 | 128 KB未満は常にここ |
| Infrequent Access | 連続30日アクセスなし | $0.0125 | 約40%削減、読むとFrequentへ戻る |
| Archive Instant Access | 連続90日アクセスなし | $0.004 | 約68%削減、ミリ秒読み取りを維持 |
| Archive Access（任意） | 連続90日アクセスなし | $0.0036 | 非同期、`RestoreObject`による復元が必要 |
| Deep Archive Access（任意） | 連続180日アクセスなし | $0.00099 | 非同期、最大95%削減 |

`PutBucketIntelligentTieringConfiguration`でArchive AccessとDeep Archive Accessを有効にでき、この2層のオブジェクトにはGlacier Flexible Retrieval・Deep Archiveと同じ40KBのメタデータオーバーヘッドが付きます。**128KB未満のオブジェクトは監視対象ではなく自動階層化されず、Frequent Access料金でのみ課金**され、監視料金も付きません。小さなオブジェクトが大半のバケットでは、Intelligent-Tieringを有効にしても削減はほとんどありません。

### 1.3 どのクラスを選ぶか

```mermaid
flowchart TB
  A["オブジェクトのアクセス"] --> B{"1か月以内に<br/>また読む?"}
  B -->|"はい"| C["S3 Standard"]
  B -->|"いいえ"| D{"パターンを<br/>予測できる?"}
  D -->|"いいえ"| E["Intelligent-Tiering<br/>128KB以上のみ"]
  D -->|"はい"| F{"リアルタイムの<br/>読み取りが必要?"}
  F -->|"はい"| G["Standard-IA · One Zone-IA"]
  F -->|"いいえ"| H{"数時間以内に<br/>取り出せばよい?"}
  H -->|"はい"| I["Glacier Flexible<br/>Retrieval"]
  H -->|"いいえ"| J["Glacier Deep Archive"]
```

整理すると次のようになります。

- **1か月以内に何度も読む**：Standard。取得料金も最低保管期間もない基準線です。
- **読むかどうか分からず、オブジェクトが128KB以上**：Intelligent-Tiering。Lifecycleルールなしでも30日・90日で自動的に下がります。
- **30日以上保管してたまに読む**：Standard-IA。副本ならOne Zone-IAですが、**単一AZの損失に耐える必要があるデータはStandard-IA**です。
- **アーカイブだがたまにすぐ読みたい**：Glacier Instant Retrieval。取得料金があるので、四半期・年単位で読むデータに向きます。
- **復元に数時間かかってよい**：Glacier Flexible RetrievalかDeep Archive。小さいオブジェクトでは40KBのメタデータオーバーヘッドを先に計算します。
- **レイテンシに敏感なホットデータ**：Express One Zone（ディレクトリバケット）。汎用バケットと混在できず、Lifecycle移行も対応しません。

クラス選択とは別に、読んだデータを繰り返し使う経路ならキャッシュ層を前に置くほうが得です。CDNキャッシュの設計は[HTTPキャッシュ・CDNの実務設計](/ja/posts/http-caching-cdn-design/)、Presigned URLのアップロードは[Presigned URL大容量アップロード設計](/ja/posts/presigned-url-file-upload-design/)で扱っています。この記事ではアップロード・ダウンロードの基本仕組みではなく、その後に残る保存・コスト・安全の問題に集中します。

## 2. Lifecycle移行の罠 — 128KBの既定ルール、最低保管期間、タグの再評価、ルールJSON

### 2.1 2024年9月に変わった128KBの既定ルール

Lifecycleで最も多い失敗は、「30日後にGlacierへ」を付けたのに小さいファイルがそのまま残っていることです。2024年9月から、S3 Lifecycleの既定動作は**128KB未満のオブジェクトをどのストレージクラスにも移行しない**になりました。移行リクエストはオブジェクトごとに課金されるため、小さいオブジェクトでは移行コストが削減額を上回るからです。

| 区分 | 2024-09より前の動作 | 2024-09以降の既定 |
|---|---|---|
| 128KB未満 → Standard-IA・One Zone-IA・Glacier Instant | 移行しない | 移行しない |
| 128KB未満 → Glacier Flexible・Deep Archive | 移行を許可 | **移行しない** |

既に作ってある設定は、ルールを作成・編集・削除する前まで以前の動作を維持します。既存ルールに触れた瞬間に新しい既定へ変わります。以前のように小さいオブジェクトをGlacier Flexible Retrieval・Deep Archiveへ送りたいなら、`PutBucketLifecycleConfiguration`リクエストで`x-amz-transition-default-minimum-object-size`ヘッダーを使って既定を戻せます。逆に特定のサイズ以上だけ移行したいなら、ルールのフィルターに`ObjectSizeGreaterThan`（または`ObjectSizeLessThan`）を直接入れます。

### 2.2 最低保管期間と単一ルールの制約

2つ目の罠は最低保管期間です。クラスごとに最低保管期間があり、その期間の前に削除・上書き・別クラスへの移行をすると、**残り期間の日割り料金**が請求されます。「削除すれば料金が止まる」という直感と食い違うので、Lifecycleのスケジュール自体を最低保管期間に合わせる必要があります。

もう1つ、**1つのLifecycleルールの中で最低保管期間より短い間隔で次のクラスへ移行することはできません**。公式ドキュメントの例が分かりやすいです。Glacier Instant Retrieval（最低90日）へ4日で移行し、20日後にGlacier Deep Archiveへ移行するルールは作れません。この場合、Deep Archiveへの移行は少なくとも94日（90日+4日）後でなければなりません。ルールを2つに分ければ作れますが、最低保管期間の日割り料金はそのままかかります。

```mermaid
flowchart TB
  A["Lifecycleルール評価<br/>タグフィルターは1日1回"] --> B{"オブジェクトサイズ<br/>128KB以上?"}
  B -->|"いいえ"| X["既定では移行しない<br/>ObjectSizeGreaterThanが必要"]
  B -->|"はい"| C{"最低保管期間を<br/>過ぎた?"}
  C -->|"いいえ"| Y["日割りの早期削除料金<br/>+ ルール違反"]
  C -->|"はい"| D["非同期で移行を実行"]
  D --> E["実行時にタグを再評価<br/>タグがなければ中止"]
```

### 2.3 対応する移行経路

S3 Lifecycleの移行は滝のように一方向に流れます。

| 移行元 | 移行できる先 |
|---|---|
| Standard | Standard-IA、Intelligent-Tiering、One Zone-IA、Glacier Instant、Glacier Flexible、Glacier Deep Archive |
| Standard-IA | Intelligent-Tiering、One Zone-IA、Glacier Instant、Glacier Flexible、Glacier Deep Archive |
| Intelligent-Tiering | Frequent・Infrequent → One Zone-IA、Glacier Instant、Glacier Flexible、Deep Archive。Archive Instant → Glacier Instant・Flexible・Deep Archive。Archive Access → Glacier Flexible・Deep Archive。Deep Archive Access → Glacier Deep Archive |
| One Zone-IA | Glacier Flexible、Glacier Deep Archive |
| Glacier Instant Retrieval | Glacier Flexible、Glacier Deep Archive |
| Glacier Flexible Retrieval | Glacier Deep Archiveのみ |
| Glacier Deep Archive | なし（復元してコピーするしかない） |

One Zone-IAからGlacier Instant Retrievalへは移行できず、Glacier Flexible Retrievalから別のクラスへ出るには、復元した一時コピーをコピーして上書きする必要があります。バージョニング有効のバケットでは、レプリケーション状態が`Pending`または`Failed`のオブジェクトを移行できません。

### 2.4 タグフィルターは実行時に再評価される

タグベースの移行フィルターは**1日1回**評価され、一致したオブジェクトは非同期の処理待ちに入ります。実行時にS3は**オブジェクトの現在のタグを再確認**し、トリガーになったタグがその時点でなければ移行を進めません。評価と実行の間隔が一定ではないので、**タグを外しても即座にキャンセルされる保証はありません**。移行を止めたいなら、ルールを無効化するよりタグを外すほうが速いです（ルールポリシーの変更は伝播まで最大15分かかります）。移行が実際に終わってから安全にタグを外すには、Lifecycleイベント通知で完了を確認してから外します。

### 2.5 実務向けLifecycleルールJSON

よく使う3つのルールを1つの設定にまとめました。未完了のマルチパートアップロードの整理、128KB以上のログの段階移行と期限切れ、非現行バージョンの整理です。移行スケジュールは、Glacier Instant Retrievalへ90日で入った後、さらに90日以上経ってからDeep Archiveへ移行するというルールを守るように組んであります。

```json
{
  "Rules": [
    {
      "ID": "abort-incomplete-multipart-uploads",
      "Status": "Enabled",
      "Filter": { "Prefix": "" },
      "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 7 }
    },
    {
      "ID": "logs-tiering-and-expiration",
      "Status": "Enabled",
      "Filter": {
        "And": {
          "Prefix": "logs/",
          "ObjectSizeGreaterThan": 131072
        }
      },
      "Transitions": [
        { "Days": 30, "StorageClass": "STANDARD_IA" },
        { "Days": 90, "StorageClass": "GLACIER_IR" },
        { "Days": 180, "StorageClass": "DEEP_ARCHIVE" }
      ],
      "Expiration": { "Days": 365 }
    },
    {
      "ID": "expire-old-noncurrent-versions",
      "Status": "Enabled",
      "Filter": { "Prefix": "uploads/" },
      "NoncurrentVersionExpiration": {
        "NoncurrentDays": 30,
        "NewerNoncurrentVersions": 3
      }
    }
  ]
}
```

`ObjectSizeGreaterThan`はバイト単位なので、128KBは131072です。バケットへの適用コマンドは次のとおりです。

```bash
aws s3api put-bucket-lifecycle-configuration \
  --bucket demo-bucket \
  --lifecycle-configuration file://lifecycle.json

# 設定したルールの確認
aws s3api get-bucket-lifecycle-configuration --bucket demo-bucket
```

期限切れ（`Expiration`）はDeep Archiveへ180日で入ってから365日に削除するので、Deep Archiveの最低180日を超えます。バージョニング有効のバケットで`NoncurrentVersionExpiration`を使うと、最新3バージョンは残し、古い非現行バージョンだけを30日後に整理します。バージョニングを有効にしてこのルールを入れ忘れると、削除のたびにdelete markerが増えるだけで保存量は変わりません。

## 3. 条件付き書き込みと条件付き削除 — If-None-Match・If-Match、ステータスコード、バケットポリシーでの強制、Java SDK v2

### 3.1 If-None-Match: * — 同じキーがなければ書く

条件付き書き込みの1つ目の形はHTTP `If-None-Match`ヘッダーです。値は`*`一つで、**同じキーの現行バージョンが存在しないときだけ**書き込みが成功します。`PutObject`、`CompleteMultipartUpload`、`CopyObject`で対応し、`s3:PutObject`権限が必要です。SigV4署名が必須です。

- キーがなければ`200 OK`、あれば`412 Precondition Failed`です。
- バージョニング有効のバケットでは、現行バージョンがない、または現行バージョンがdelete markerなら成功します。
- 同じキーへ複数の条件付き書き込みが同時に来た場合は、**先に終わった書き込みが成功**し、残りは`412`になります。
- 書き込み中に別のリクエストがそのオブジェクトを削除すると`409 Conflict`を受け取ることがあります。`PutObject`は`409`で再試行できますが、`CompleteMultipartUpload`は`409`なら`CreateMultipartUpload`から**マルチパートアップロードを新しく始める**必要があります。

### 3.2 If-Match: ETag — 読んだ内容がそのままのときだけ書く

2つ目の形は楽観的並行制御に使う`If-Match`ヘッダーです。オブジェクトの現在のETagを比較し、**一致するときだけ**書き込みます。`s3:PutObject`に加えて`s3:GetObject`権限が必要です。

- ETagが一致すれば`200 OK`、違えば`412 Precondition Failed`です。
- その間に別のリクエストがオブジェクトを削除してキーがなくなっていれば`404 Not Found`です。再アップロードが必要です。
- 同時リクエストの競合では`409 Conflict`も起こります。
- **進行中のマルチパートアップロードは条件付き書き込みの比較対象になりません。** クライアントAがマルチパートでアップロード中に、クライアントBが同じキーへの条件付き書き込みを成功させられ、後でAの`CompleteMultipartUpload`が`412`で失敗します。

### 3.3 条件付き削除 — 2025年9月16日に追加

2025年9月16日から、汎用バケットで**条件付き削除**が使えます。`DeleteObject`と`DeleteObjects`に`If-Match`ヘッダーを付けて、オブジェクトがそのままのときだけ（または存在するときだけ）消します。追加料金はなく、全リージョンで利用できます。

| 条件 | ヘッダー値 | 必要な権限 | 成功 | 不一致 |
|---|---|---|---|---|
| 内容が変わっていないときだけ削除 | `If-Match: <ETag>` | `s3:DeleteObject` + `s3:GetObject` | `204 No Content` | `412 Precondition Failed` |
| 存在するときだけ削除 | `If-Match: *` | `s3:DeleteObject` | `204 No Content` | `412`（delete markerか存在しない） |

`DeleteObjects`（バッチ）ではXML本文の各オブジェクトの`ETag`要素に値を入れ、応答は`200 OK`とともにオブジェクトごとの結果を`<Deleted>`・`<Error>`で返します。条件付き削除も**現行バージョンのみを評価**し、削除や書き込みが先に終わる競合では`409 Conflict`や`404 Not Found`が返ることがあります。

```mermaid
flowchart TB
  A["条件付き書き込み・削除"] --> B{"どのヘッダー?"}
  B -->|"If-None-Match: *"| C{"同じキーの<br/>現行バージョンあり?"}
  C -->|"いいえ"| OK1["200 · 新規オブジェクト"]
  C -->|"はい"| E1["412 Precondition Failed"]
  B -->|"If-Match: ETag"| D{"ETagが一致?"}
  D -->|"はい"| OK2["200 · 置換または204 削除"]
  D -->|"いいえ"| E2["412 · 読み直して再試行"]
  D -->|"同時削除が先行"| E3["404 Not Found"]
  B -->|"競合中に削除完了"| E4["409 Conflict"]
```

### 3.4 バケットポリシーで条件付きリクエストを強制する

アプリケーションコードが条件付きヘッダーを忘れないように、バケットポリシーで強制できます。S3は`s3:if-none-match`と`s3:if-match`条件キーを提供しています。ヘッダーの有無を見る`Null`条件と組み合わせると「ヘッダーがなければ拒否」になります。

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowConditionalPut",
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::111122223333:role/app-writer" },
      "Action": "s3:PutObject",
      "Resource": "arn:aws:s3:::demo-bucket/*",
      "Condition": { "Null": { "s3:if-none-match": "false" } }
    },
    {
      "Sid": "AllowMultipartObjectCreation",
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::111122223333:role/app-writer" },
      "Action": "s3:PutObject",
      "Resource": "arn:aws:s3:::demo-bucket/*",
      "Condition": { "Bool": { "s3:ObjectCreationOperation": "false" } }
    }
  ]
}
```

ここでは2つ目の文がポイントです。`CreateMultipartUpload`、`UploadPart`、`UploadPartCopy`は条件付きヘッダーを受け付けないので、`s3:ObjectCreationOperation`を`false`にする条件でマルチパート作成の段階を例外扱いします。条件付き削除も同じ方法で強制します。下のポリシーは`s3:if-match`ヘッダーのない削除を拒否し、ETag値を指定する条件付き削除が動くよう`s3:GetObject`も与えます。

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowConditionalDeletes",
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::111122223333:role/app-writer" },
      "Action": "s3:DeleteObject",
      "Resource": "arn:aws:s3:::demo-bucket/*",
      "Condition": { "Null": { "s3:if-match": "false" } }
    },
    {
      "Sid": "AllowGetObjectForIfMatchEtag",
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::111122223333:role/app-writer" },
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::demo-bucket/*"
    }
  ]
}
```

条件付き書き込みをバケットポリシーで強制すると副作用が1つあります。ポリシーがかかったバケット・プレフィックスでは、**ヘッダーなしの`CopyObject`は`403 Access Denied`、ヘッダー付きの`CopyObject`は`501 Not Implemented`**で失敗します。コピーのワークフローがあるバケットなら、適用前にテストします。

### 3.5 Java SDK v2で条件付き書き込み・削除を実装する

リクエストビルダーに`ifNoneMatch`・`ifMatch`があります。アプリケーションでは事前条件の失敗を例外で区別します。

```java
S3Client s3 = S3Client.builder()
        .region(Region.AP_NORTHEAST_2)
        .build();

String bucket = "demo-bucket";
String key = "orders/2026/12/30/order-1001.json";

// 1) 同じキーがなければ作成 (If-None-Match: *)
try {
    s3.putObject(PutObjectRequest.builder()
                    .bucket(bucket)
                    .key(key)
                    .contentType("application/json")
                    .ifNoneMatch("*")
                    .build(),
            RequestBody.fromString(payload));
} catch (S3Exception e) {
    if (e.statusCode() == 412) {
        // 既に存在するキー: 上書きせず存在を処理
    } else if (e.statusCode() == 409) {
        // 同時削除の競合: PutObjectは再試行可能
    } else {
        throw e;
    }
}

// 2) 読んだETagがそのままなら置換 (If-Match)
HeadObjectResponse head = s3.headObject(b -> b.bucket(bucket).key(key));
String etag = head.eTag();

try {
    s3.putObject(PutObjectRequest.builder()
                    .bucket(bucket)
                    .key(key)
                    .ifMatch(etag)
                    .build(),
            RequestBody.fromString(updated));
} catch (S3Exception e) {
    if (e.statusCode() == 412) {
        // 別の書き込みが先に反映: 読み直してマージし再試行
    } else if (e.statusCode() == 404) {
        // その間に削除された: 新規にアップロード
    } else {
        throw e;
    }
}

// 3) 読んだETagがそのままなら削除 (条件付き削除)
s3.deleteObject(DeleteObjectRequest.builder()
        .bucket(bucket)
        .key(key)
        .ifMatch(etag)
        .build());
```

`PutObject`の`409`は再試行できますが、`CompleteMultipartUpload`の`409`はアップロードを新しく始める必要がある、という違いを覚えておきます。同じ考え方は[DynamoDBの条件付き書き込み](/ja/posts/dynamodb-single-table-design-gsi-transactions-production/)の`ConditionExpression`にも通じます。ストレージが違っても「事前条件の不一致を例外で受け取り、読み直して判断する」流れは同じです。

## 4. セキュリティと暗号化 — Block Public Access、SSE-KMS Bucket Keys、キーポリシー・CloudTrailの変化

### 4.1 バケットの基本的なセキュリティ姿勢

S3バケットは2023年以降、既定値だけでも十分安全です。新しいバケットはACLを無効にした**Bucket owner enforced**の所有権モデルを使い、既定暗号化はSSE-S3で有効になり、Block Public Accessがアカウント・バケット単位でパブリックアクセスを止めます。実務では次の5つを追加で確認します。

- **Block Public Access**：本当に公開すべきバケットでなければ、アカウントとバケットの両方で有効にします。静的ウェブホスティングやCloudFront OACを使う場合も、バケット自体は非公開にできます。
- **TLS強制**：`aws:SecureTransport`が`false`のリクエストを拒否する文をバケットポリシーに置きます。
- **バージョニングとObject Lock**：誤った上書き・削除を防ぎ、規制対象ならWORM保管（`Object Lock`）を検討します。
- **最小権限IAM**：バケット・プレフィックス・アクション単位で絞ります。ポリシー評価の順序と境界は[AWS IAMの最小権限とクロスアカウントセキュリティ](/ja/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)で扱いました。
- **VPCエンドポイント経由の強制**：S3へはプライベート経路だけで届くべきなら、Gateway Endpoint経由をポリシー条件にできます。ルートテーブルの関連付け漏れがコストにつながる事例は[AWS VPCネットワークの実務設計](/ja/posts/aws-vpc-nat-gateway-privatelink-networking-design/)にあります。

### 4.2 サーバー側暗号化オプションの比較

| オプション | キー管理 | Bucket Key | 特徴 |
|---|---|---|---|
| SSE-S3 | S3管理キー（AES-256） | – | 既定暗号化。キーポリシー・リクエスト料金なし |
| SSE-KMS | KMSのカスタマー管理キーまたはAWS管理キー | 対応 | CloudTrail監査、キーポリシー・権限による統制。KMSリクエスト料金 |
| DSSE-KMS | KMSキーによる二重層暗号化 | **非対応** | 規制・コンプライアンス向けの二重層 |
| SSE-C | 顧客が送るキー | – | HTTPS必須、キーは顧客が管理 |

SSE-KMSを使うとオブジェクトごとにAWS KMSの呼び出しが発生します。オブジェクトを何百万個も読み書きするワークロードでは、**S3の保存料金よりKMSのリクエスト料金が大きくなる**ことがあります。そこで有効にするのがS3 Bucket Keysです。

### 4.3 S3 Bucket Keysが変える3つのこと

Bucket Keyを有効にすると、S3はKMSから**バケット単位の短期キー**を受け取ってしばらく保持し、新しいオブジェクトのデータキーをそのキーから作ります。S3からKMSへのリクエストが大きく減り、**SSE-KMSのリクエストコストを最大99%**削減します。DSSE-KMSには対応しません。有効にする前に、公式ドキュメントが挙げる変化は3つです。

| 変化 | 内容 | 対応 |
|---|---|---|
| 暗号化コンテキスト | オブジェクトARN → **バケットARN**に変わる | `kms:EncryptionContext`にオブジェクトARNを条件として使っていたIAM・キーポリシーをバケットARNに修正 |
| キーポリシーの再評価 | キャッシュされたBucket Keyを使うとき、S3はKMSを呼ばず**KMSのキーポリシーも確認しない** | セッションタグ・ソースID・ネットワーク・時刻の条件は**S3バケットポリシー**で強制 |
| CloudTrail | KMSイベントにオブジェクトARNではなく**バケットARN**が記録され、イベント数も減る | オブジェクトARN基準の検知ルール・監査クエリを調整 |

さらにBucket Keyは**新しいオブジェクトにだけ**適用されます。既にバケットにあるオブジェクトは自動では変わらず、オブジェクトごとに`CopyObject`で書き直して初めてBucket Keyを使います。リクエスト元の単位では、異なるロール・アカウント・セッションポリシーごとに最低1回キーを取りに行くので、同じロールでセッション名だけ違う場合はキャッシュされたキーを再利用します。したがって**リクエスト元が少なく、同じキーで多くのオブジェクトをよく読むほど削減が大きくなります**。

### 4.4 Bucket Keyの設定 — CLIとJava SDK v2

CLIでバケットの既定暗号化をSSE-KMS + Bucket Keyに設定します。

```bash
aws s3api put-bucket-encryption \
  --bucket demo-bucket \
  --server-side-encryption-configuration '{
    "Rules": [{
      "ApplyServerSideEncryptionByDefault": {
        "SSEAlgorithm": "aws:kms",
        "KMSMasterKeyID": "arn:aws:kms:ap-northeast-2:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab"
      },
      "BucketKeyEnabled": true
    }]
  }'
```

同じ設定をJava SDK v2で書くと次のようになります。個別のオブジェクトで`bucketKeyEnabled`を`true`/`false`に上書きすることもできます。

```java
s3.putBucketEncryption(PutBucketEncryptionRequest.builder()
        .bucket("demo-bucket")
        .serverSideEncryptionConfiguration(ServerSideEncryptionConfiguration.builder()
                .rules(ServerSideEncryptionRule.builder()
                        .applyServerSideEncryptionByDefault(ServerSideEncryptionByDefault.builder()
                                .sseAlgorithm(ServerSideEncryption.AWS_KMS)
                                .kmsMasterKeyID(kmsKeyArn)
                                .build())
                        .bucketKeyEnabled(true)
                        .build())
                .build())
        .build());

s3.putObject(PutObjectRequest.builder()
        .bucket("demo-bucket")
        .key("orders/2026/12/30/order-1001.json")
        .serverSideEncryption(ServerSideEncryption.AWS_KMS)
        .ssekmsKeyId(kmsKeyArn)
        .bucketKeyEnabled(true)
        .ifNoneMatch("*")
        .build(),
        RequestBody.fromString(payload));
```

KMSキーポリシーやIAMポリシーに暗号化コンテキストの条件がある場合、Bucket Keyを有効にした後に予期しない`AccessDenied`が出ることがあるので、4.3節の3点を先に確認します。エンベロープ暗号化とキー管理全般は[Argon2id・KMSエンベロープ暗号化の実務設計](/ja/posts/data-encryption-argon2id-kms-envelope-design/)でさらに扱っています。

## 5. データ・AIプラットフォーム機能 — S3 Metadata、S3 Tables Iceberg V3、S3 Vectorsの上限

### 5.1 S3 Metadata — オブジェクト一覧と変更履歴をSQLで

S3 Metadataは、汎用バケットのオブジェクトメタデータを**読み取り専用のApache Icebergテーブル**として自動で維持する機能です。バケットごとにメタデータテーブル設定を1つ作り、その中に最大3つのテーブルを置きます。

| テーブル | 必須 | 内容 | 更新 |
|---|---|---|---|
| journal table | 必須 | 設定作成後のオブジェクト変更イベント（アップロード・削除・メタデータ更新・Lifecycle移行など、`PUT`・`DELETE`ベース） | ほぼリアルタイム |
| live inventory table | 任意 | バケット内の全オブジェクトとバージョンの現在の状態 | 初回バックフィル最短15分〜数時間、その後約1時間以内に反映 |
| annotation table | 任意 | オブジェクトバージョンごとの最新注釈 | 設定で有効化 |

メタデータテーブルは、アカウント・リージョンごとに1つのAWS管理テーブルバケット`arn:aws:s3tables:region:account_id:bucket/aws-s3`の`b_general-purpose-bucket-name`ネームスペースに保存されます。既定の暗号化はSSE-S3で、最初の設定後にSSE-KMSへ変えられます。Glue Data Catalog（Amazon SageMaker Lakehouse）と統合すればAthena・EMR・Redshift・Quickから直接照会でき、Iceberg RESTエンドポイント経由でSpark・Trinoからも読めます。

live inventory tableは**バックフィルに料金がかかり**完了に時間もかかるので、「バケットに各クラスのオブジェクトがどれだけあり、SSE-KMSで暗号化されていないものは何か」をSQLで探す用途に向きます。journal tableは設定後の変更だけを持つので、過去の履歴はバックフィルされない点を覚えておきます。

### 5.2 S3 Tables — 自動メンテナンスとIceberg V3

S3 Tablesは**テーブルバケット**にApache Icebergテーブルを保存する別のバケットタイプです。汎用バケットより高いTPSとクエリ性能を出すよう設計され、S3が**コンパクション、スナップショット管理、参照されないファイルの削除**を自動で行います。メンテナンス設定はテーブル・テーブルバケットごとに変えられます。アクセス制御は`s3tables`サービス名前空間でIAM・SCPを別に使い、テーブルバケットのBlock Public Accessは**常に有効で無効にできません**。Glue Data Catalogと統合するとAthena・Redshift・Sparkがテーブルを直接読みます。

2026年9月30日、S3 TablesはApache Iceberg V3仕様のデータ型すべてに対応しました。V3の機能は2025年11月から削除ベクトル・行リネージなどが先に入り、今回geometry・geography・unknown・ナノ秒タイムスタンプとカラムの既定値が加わりました。

| V3機能 | 内容 | 実務のポイント |
|---|---|---|
| 削除ベクトル | V2の位置ベースの削除ファイルをPuffinベースのバイナリ形式に置き換え | `write.delete.mode`・`write.update.mode`・`write.merge.mode`を`merge-on-read`に設定すると書き込みで使われる |
| 行リネージ | 各行に`_row_id`・`_last_updated_sequence_number`を自動付与 | `_last_updated_sequence_number > :seq`で増分CDCパイプライン |
| 新しいデータ型 | variant、ナノ秒タイムスタンプ（tzあり・なし）、geometry、geography、unknown | Spark 4.0以上（Glue 6.0以上・EMR 8.1以上）、**Parquetテーブルのみ** |
| カラムの既定値 | 既存行にバックフィルなしで新しいカラムを埋める | スキーマ進化に便利 |

`ALTER TABLE ... SET TBLPROPERTIES ('format-version' = '3')`でデータを書き直さず原子的にアップグレードできますが、**元に戻せません**。アップグレード前に全エンジンがV3を読めるか確認する必要があり、とくに**AthenaはV3テーブルを読めません**。行リネージのフィールドはアップグレード後の最初のデータ変更で初期化され、過去の履歴はバックフィルしません。variant・geometry・geography・ナノ秒タイムスタンプのカラムはコンパクションのソート順に入れられませんが、他の型のカラムでソートするソート・Z-order戦略はそのまま動きます。V3対応自体に追加料金はなく、S3 Tablesの標準料金だけが適用されます。

### 5.3 S3 Vectors — インデックス当たり20億ベクトル

Amazon S3 Vectorsは2025年12月2日に一般提供された、**ベクトルの保存・検索をネイティブに備えたオブジェクトストレージ**です。ベクトルバケットとベクトルインデックスに埋め込みを保存し、類似検索を実行します。インフラのプロビジョニングは不要で、強い一貫性を提供します。アップロード・保存・クエリのコストを最大90%削減し、ウォーム状態のクエリレイテンシは約100ms、サブ秒の応答を目指します。Amazon Bedrock Knowledge Bases（RAG）とOpenSearch Service（階層型戦略）がネイティブに連携します。

| 項目 | 上限 |
|---|---|
| インデックス当たりのベクトル数 | 最大20億 |
| バケット当たりのインデックス・ベクトル | インデックス10,000個、最大20兆ベクトル |
| リージョン当たりのベクトルバケット | 10,000個 |
| ベクトルの次元 | 1〜4,096 |
| PutVectors・DeleteVectors | インデックス当たり合計1,000リクエスト/秒、秒間2,500ベクトル、最大140MBps |
| 呼び出し当たりのベクトル数 | PutVectors・DeleteVectors 500個、GetVectors 100個 |
| QueryVectorsのTop-K | 最大10,000、ページ当たり結果100件 |
| ベクトル当たりのメタデータ | ENHANCED 100KB / CLASSIC 40KB、キー50個 |
| フィルタ・全文検索メタデータ | フィルタ ENHANCED 40KB / CLASSIC 2KB、全文検索キー10個 |

`PutVectors`のリクエスト本文は20MiBが上限で、`QueryVectors`のフィルタ条件はENHANCEDインデックスで最大100個、全文検索フィールドは10個、クエリテキストは項目当たり1,024文字です。**Top-Kの上限は10,000ですが、1応答ページは100件**なので、結果が多いときはページネーションが必要です。

S3 Vectorsは高QPS・低レイテンシを必要としない大規模で長期的なベクトルデータに向きます。リアルタイムの高性能が必要なベクトルはOpenSearch Serviceに置き、あまり照会しない大量のベクトルはS3 Vectorsに置く階層型構成が、公式ドキュメントが提案する形です。

```mermaid
flowchart TB
  A["S3に貯まるデータ"] --> B{"何を<br/>したい?"}
  B -->|"オブジェクトと変更履歴<br/>をSQLで照会"| C["S3 Metadata<br/>journal · inventory"]
  B -->|"大規模な分析<br/>テーブル"| D["S3 Tables<br/>Iceberg V3"]
  B -->|"埋め込み検索<br/>RAG"| E["S3 Vectors<br/>インデックス当たり20億"]
```

| 機能 | 管理単位 | 使いどころ |
|---|---|---|
| S3 Metadata | 汎用バケット | バケットのオブジェクト一覧・変更履歴の監査、タグ・暗号化状態の照会 |
| S3 Tables | テーブルバケット | データレイクの分析テーブル。コンパクション・スナップショットを自動管理 |
| S3 Vectors | ベクトルバケット・インデックス | RAG、エージェントのメモリ、大規模な意味検索 |

## 6. コストの落とし穴・監視・診断、チェックリスト12項目

### 6.1 請求書を作るコストの落とし穴

| 落とし穴 | 高くつく理由 | 対応 |
|---|---|---|
| 未完了のマルチパートアップロード | 完了までアップロード済みパートが保存料金を生み続ける | `AbortIncompleteMultipartUpload`を7日で設定、`list-multipart-uploads`を定期確認 |
| 128KB未満のオブジェクトを移行 | 移行リクエストがオブジェクトごとに課金され削減がほぼない | `ObjectSizeGreaterThan`フィルタ、128KBの既定を維持 |
| 最低保管期間前の削除・上書き・移行 | 残り期間の日割り早期削除料金 | 最低保管期間（30・90・180日）とルールの日程を揃える |
| バージョニングだけ有効で非現行を放置 | 削除のたびにdelete markerが増え保存量はそのまま | `NoncurrentVersionExpiration` + `NewerNoncurrentVersions` |
| SSE-KMSでオブジェクトごとにKMS呼び出し | KMSリクエスト料金が保存料金を超えることがある | Bucket Key、リクエスト元の数と読み取りパターンを確認 |
| IA・Glacierの取得料金 | よく読むと保存の削減が取得料金で相殺される | Storage Class Analysisでアクセス頻度を確認、ホットなデータはStandard |
| 移行・取得リクエスト料金 | オブジェクト数が多いほどリクエスト料金が増える | 大きなオブジェクトにまとめる、移行をバッチ化、Lifecycle前に料金を計算 |
| リージョン間の複製・転送 | CRRはリクエスト・転送料金が別 | 複製範囲をプレフィックス・タグで絞る、複製の必要性を見直す |
| S3 Tablesの監視料金 | テーブルバケットのオブジェクト当たり監視料金（us-east-1で1,000オブジェクト当たり$0.025） | コンパクションで小さなファイルをまとめオブジェクト数を減らす |

### 6.2 監視ツールとメトリクス

- **S3 Storage Lens**：組織全体とアカウント・バケット単位の保存量・リクエスト・暗号化・Lifecycleメトリクスを一望します。無料メトリクスと高度なメトリクスがあります。
- **S3 Inventory**：日次または週次でオブジェクト一覧（サイズ、ストレージクラス、暗号化状態、複製状態）をParquet・CSV・ORCで作ります。128KB未満の比率、バージョンの積み上がり、Bucket Key未適用のオブジェクトをSQLで見つけるのに使います。
- **Storage Class Analysis**：StandardとStandard-IAの間の移行効果を測定します。観察期間が必要なので早めに有効にします。
- **CloudWatchメトリクス**：`BucketSizeBytes`、`NumberOfObjects`は1日1回更新され、`StorageType`ディメンションでクラスを分けます。リクエストメトリクスはバケットごとに有効にすると1分単位で出ます。
- **Cost Explorer**：`TimedStorage-INT-AIA-ByteHrs`や`EarlyDelete-SIA`のような使用タイプで、どのルールが早期削除料金を作ったかを逆にたどります。

### 6.3 診断コマンド

```bash
# 1) 未完了のマルチパートアップロードを確認
aws s3api list-multipart-uploads --bucket demo-bucket \
  --query 'Uploads[].[Key,Initiated]' --output table

# 2) 非現行バージョンの積み上がりを確認
aws s3api list-object-versions --bucket demo-bucket --prefix uploads/ \
  --query 'Versions[?IsLatest==`false`].[Key,Size,LastModified]' --output table

# 3) Lifecycle・暗号化・バージョニング・パブリックアクセス遮断の状態
aws s3api get-bucket-lifecycle-configuration --bucket demo-bucket
aws s3api get-bucket-encryption --bucket demo-bucket
aws s3api get-bucket-versioning --bucket demo-bucket
aws s3api get-public-access-block --bucket demo-bucket
```

### 6.4 症状別トラブルシューティング

| 症状 | 原因 | 対応 |
|---|---|---|
| Lifecycleルールを付けたのに小さいファイルが残る | 2024年9月以降、128KB未満は既定で移行しない | `ObjectSizeGreaterThan`フィルタ、または`x-amz-transition-default-minimum-object-size`ヘッダー |
| 移行後に請求が増えた | 最低保管期間前の移行・早期削除、移行リクエスト料金 | ルールの日程を再計算、`EarlyDelete-*`使用タイプを確認 |
| 削除したのに保存量が減らない | バージョニングの非現行バージョン・delete marker | `NoncurrentVersionExpiration`、`list-object-versions`で確認 |
| 同時アップロードで`412` | 別の書き込みが先に成功 | 最新のオブジェクトを読んでマージし`If-Match`で再試行 |
| アップロード中に`409` | 同時削除が先に完了 | `PutObject`は再試行、`CompleteMultipartUpload`は新規に開始 |
| Bucket Keyを有効にして`AccessDenied` | 暗号化コンテキストがバケットARNに変化 | KMSキーポリシー・IAM条件をバケットARNに修正 |
| CloudTrailのKMSログからオブジェクトARNが消えた | Bucket Keyのキャッシュ利用でバケットARNのみ記録 | バケットポリシーでセッション条件を強制、監査クエリを調整 |
| S3 TablesをV3にしてAthenaで失敗 | AthenaはV3非対応 | Spark 4.0以上・Glue 6.0以上・EMR 8.1以上のエンジンで照会 |
| S3 Vectorsの結果が100件で止まる | ページ当たり結果100件 | ページネーション、またはTop-K・フィルタの調整 |

### 6.5 実務チェックリスト12項目

| # | 確認項目 |
|---|---|
| 1 | オブジェクトのサイズ分布とアクセス頻度を測ってからクラスを選んだか |
| 2 | 128KB未満のLifecycle既定と`ObjectSizeGreaterThan`フィルタを反映したか |
| 3 | クラスごとの最低保管期間（30・90・180日）と移行日程が1つのルール内でも矛盾しないか |
| 4 | 未完了マルチパートアップロードの7日中断ルールと定期点検があるか |
| 5 | バージョニング有効のバケットに`NoncurrentVersionExpiration`と`NewerNoncurrentVersions`を設定したか |
| 6 | One Zone-IAは副本だけに使い、単一AZの損失に耐える必要があるデータには使っていないか |
| 7 | 条件付き書き込み（`If-None-Match: *`）と条件付き削除（`If-Match`）をアプリに入れ、`412`・`409`・`404`を処理しているか |
| 8 | バケットポリシーで条件付きリクエストを強制するとき、`s3:ObjectCreationOperation`の例外と`CopyObject`の501制約をテストしたか |
| 9 | SSE-KMSバケットでBucket Keyを有効にし、暗号化コンテキスト・キーポリシー・CloudTrailルールの変化を反映したか |
| 10 | 既存オブジェクトへBucket Keyを適用する範囲（`CopyObject`による書き直し）と費用を見積もったか |
| 11 | Block Public Access、TLS強制、Object Lock・バージョニング、最小権限IAMを確認したか |
| 12 | Storage Lens・S3 Inventory・Cost Explorerの使用タイプで毎月の保存・リクエスト・移行・早期削除料金を追っているか |

### 6.6 まとめ

S3のコスト最適化は、単価表で一番安いクラスを選ぶことではありません。**オブジェクト数とサイズ分布、アクセス頻度、最低保管期間、移行・取得・KMSリクエスト料金**を一緒に置いて計算する必要があります。2024年9月の128KB既定ルール、2025年9月の条件付き削除、Bucket Keys、そしてS3 Metadata・Tables V3・Vectorsは、それぞれコスト・安全・ガバナンス・AIデータという別の問題を解きますが、共通するのは**既定値をそのまま信じず、バケット単位のポリシーで明示的に決めるほうが安く安全**だということです。

今日やることは3つに絞れます。バケットごとに`AbortIncompleteMultipartUpload`ルールがあるか確認し、SSE-KMSバケットでBucket Keyを有効にしてキーポリシーを見直し、同じキーへ同時に書く経路に`If-None-Match`・`If-Match`を入れることです。
