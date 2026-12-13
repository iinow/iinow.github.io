---
layout: post
title: "大容量ファイルアップロード・ダウンロード実務設計：S3PresignedURLとMultipartUpload、セキュリティ対策"
summary: "サーバーを経由しないS3直接アップロードから、Presigned PUTとPOST Policyの違い、100MB超のMultipart Upload、マジックバイト検証と隔離パイプライン、安全なダウンロードヘッダーまで、実務で踏む罠を整理しました。"
image: /img/og/presigned-url-file-upload-design-ja.png
image_alt: "大容量ファイルアップロード・ダウンロード実務設計：S3PresignedURLとMultipartUpload、セキュリティ対策"
category: 開発
lang: ja
ref: presigned-url-file-upload-design
permalink: /ja/posts/presigned-url-file-upload-design/
---

<dl class="facts">
  <div><dt>最大オブジェクト</dt><dd>48.8<small>TiB</small></dd></div>
  <div><dt>パートサイズ</dt><dd>5<small>GiB</small></dd></div>
  <div><dt>パート数</dt><dd>10,000</dd></div>
  <div><dt>URL期限</dt><dd>7<small>日</small></dd></div>
</dl>

## 「アップロードは通るのに、その先が壊れる」

ファイルアップロードを本番に載せると、たいてい次の五つのどれかが起きます。

1. **300MBの動画がゲートウェイで`413`になる。** アプリケーションログにはリクエストすら届いていません。
2. **Presigned URLで2GBを送ると`EntityTooLarge`になる。** URLの発行は成功していて、小さいファイルなら通ります。
3. **Multipartで分割して送ったのに`CompleteMultipartUpload`が`400`で落ちる。** サーバー上の`curl`では成功します。
4. **数か月後の請求に、消したはずのストレージが残っている。** オブジェクト一覧には出てきません。
5. **アップロードは成功するが、ダウンロードしたファイルを開くと自社ドメインでスクリプトが動く。**

どれも「アップロードをAPIリクエスト一つ」と見なした結果です。ファイルはボディが大きく、転送に時間がかかり、利用者が入れたバイトは信用できません。本稿はその順に、アップロード経路を変え（1〜2節）、大きいファイルを分割し（3節）、届いたバイトを検証し（4節）、安全に返す（5節）ところを整理します。

## 1. まずアップロード経路を変える

### 1.1 サーバー経由アップロードが壊れる場所

最初に思いつく実装は、コントローラで`MultipartFile`を受け取りS3へ`putObject`する形です。ファイルが小さく同時利用者が少なければ問題なく動きます。規模が大きくなると一気に破綻します。

- **スレッド占有** — リクエスト一つが転送完了までサーブレットスレッドを一本占有します。300MBを3Mbps回線で送る利用者は13分以上スレッドを握ります。プールが200本なら、遅いアップロード200件でAPI全体が止まります。
- **メモリとディスク** — `MultipartFile`はしきい値を超えると一時ファイルに落ち、S3クライアントがもう一度読み直します。ヒープに載せる設定なら、数百MBの配列が数個並んだだけでGCが崩れます。
- **ゲートウェイの上限** — Nginxの`client_max_body_size`の既定値は**1MB**です。知らずに置くと2MBのPDFで`413 Request Entity Too Large`になります。プロキシがボディをバッファするとディスクも使います。
- **転送の中断** — ボディの流れが止まると、ロードバランサーのアイドルタイムアウトで接続が切れます。利用者は最初からやり直しです。
- **再試行コスト** — 99%で失敗すれば99%を送り直します。レジュームを実装するなら、サーバーがどこまで受けたかを覚える必要があります。

### 1.2 サーバーは権限だけを出し、バイトは直接送る

Presigned URLはこの問題を構造的に消します。サーバーは資格情報の代わりに**短命の署名付きURL**を発行し、ブラウザがS3へ直接PUTします。アプリケーションサーバーはファイルのバイトを一度も見ません。

```mermaid
flowchart TB
  B["ブラウザ"] -->|"1. アップロードURL要求"| A["アプリケーションサーバー"]
  A -->|"2. Presigned URL とキー"| B
  B -->|"3. ファイルを直接PUT"| S["S3バケット"]
  B -->|"4. 完了通知（キー・ETag）"| A
  A -->|"5. HEADでサイズ・メタ確認"| S
  A -->|"6. 検証後にDBを有効化"| D["データベース"]
```

この形でサーバーの仕事は三つになります。①誰がどこに書けるかを決めてURLを出す、②完了通知を受ける、③オブジェクトを自分で確認してから公開する。

代わりに新しい問題が生まれます。**サーバーが知らないうちにバケットへオブジェクトができる**ということです。URLさえあれば誰でもそのキーにバイトを書けるので、「完了しました」というクライアントの言葉を証拠にはできません。3〜4節の完了処理と検証パイプラインがその代償で、本稿の半分はその話です。

ブラウザからS3へクロスオリジンで呼ぶため、**CORS設定は必須**です。忘れるとPUT自体がプリフライトで止まり、半分だけ設定すると3.3節の罠——PUTは成功するのに`ETag`が読めずCompleteが落ちる——に当たります。

## 2. Presigned URLの二種類：PUTとPOST Policy

### 2.1 Presigned PUT：単純だが限界がはっきりしている

Presigned PUTは`PutObject`リクエスト一つを署名してURLにしたものです。クライアント側はこれだけです。

```js
await fetch(presignedUrl, {
  method: 'PUT',
  headers: { 'Content-Type': 'image/png' },
  body: file,
});
```

署名にはメソッド、バケット、キー、有効期限、そして署名対象に選んだヘッダーが入ります。URLの`X-Amz-SignedHeaders`にその一覧が出ます。ここから二つの帰結があります。

- **`Content-Type`を署名したなら、まったく同じ値を送る必要があります。** `image/png`で署名して`image/png; charset=binary`を送れば`SignatureDoesNotMatch`です。署名しなければ何でも保存されるので、後からその値を信用してはいけません。
- **単一PUTは最大5GB**です。S3が一度のPUTで受けるオブジェクトの上限で、100MBを超えるならMultipartが推奨されます（AWSのドキュメントもその基準です）。

さらに実務でよく踏む罠があります。**PUTではファイルサイズの範囲を強制できません。** `content-length-range`のような条件はPOST Policyにしかありません。`PutObjectRequest`に`contentLength`を入れて署名すると`Content-Length`が署名対象ヘッダーになりますが、ブラウザの`fetch`は`Content-Length`を**禁止ヘッダー**として扱い、設定できません。結果は`SignatureDoesNotMatch`です。

AWS SDK for Java v2の`S3Presigner`のJavadocも同じことを裏から説明しています。一部のリクエストフィールドは署名対象ヘッダーを増やし、ブラウザで実行できるURLではなくなるため、`PresignedRequest.isBrowserExecutable()`で確認せよ、と。チェックサム検証を有効にすると署名ヘッダーが増えてブラウザ互換性が壊れるのも同じ理由です。

つまりPresigned PUTが与えるのは**そのキーに書く権限**だけです。サイズ・型・プレフィックスをS3自身に拒否させるにはPOST Policyが必要です。

### 2.2 Presigned POST Policy：S3が条件を検査する

POST PolicyはURL一つではなく、**条件の並んだポリシードキュメント**に署名します。クライアントは`multipart/form-data`でフィールドとファイルを送り、S3は保存前にポリシーとフォームを突き合わせます。

```json
{
  "expiration": "2026-12-13T09:15:00Z",
  "conditions": [
    { "bucket": "user-uploads" },
    ["content-length-range", 1, 10485760],
    ["starts-with", "$key", "quarantine/user-42/"],
    ["starts-with", "$Content-Type", "image/"],
    { "x-amz-server-side-encryption": "AES256" }
  ]
}
```

- `["content-length-range", 1, 10485760]` — 10MBを超えると**保存される前に**`400 EntityTooLarge`で拒否されます。後から確認する方式とはコスト構造が違います。
- `["starts-with", "$key", "quarantine/user-42/"]` — 他人のプレフィックスには書けません。キーに`${filename}`を使う場合、ポリシーにはプレフィックスだけを書きます。条件は**変数展開後の値**に対して評価されるためです。
- `["starts-with", "$Content-Type", "image/"]` — Content-Typeがカンマ区切りのリストなら、すべての値が条件を満たす必要があります。

フォームには`key`、`policy`（ポリシーJSONのBase64）、`x-amz-algorithm`、`x-amz-credential`、`x-amz-date`、`x-amz-signature`が入り、**`file`フィールドは必ず最後**です。その後ろのフィールドは無視されます。また、送るフィールド（`policy`・`x-amz-signature`・`file`・`x-ignore-`接頭辞を除く）はすべて条件に含める必要があり、なければ署名が正しくても拒否されます。

現実的な制約が一つあります。**AWS SDK for Java v2にはPOST Policy用のAPIがありません。** 2019年からの要望で、2026年7月時点でも未解決、`presignPost`を追加するPRも未マージです。boto3の`generate_presigned_post`、JavaScript SDKの`createPresignedPost`、Goの`PresignPostObject`はありますが、Javaにはありません。Javaサーバーなら①ポリシーとSigV4署名を自分で実装する、②Presigned PUT＋アップロード後のサイズ検証で妥協する、③そのエンドポイントだけ別ランタイムに置く、の三択です。サイズ上限がそのままコストとセキュリティの上限になるサービスなら①か③を勧めます。

| | Presigned PUT | Presigned POST |
|---|---|---|
| 署名対象 | リクエスト一つ（メソッド・キー・ヘッダー） | ポリシードキュメント（条件） |
| サイズ強制 | 不可 | `content-length-range` |
| 型強制 | 署名したヘッダーと完全一致 | `starts-with`で範囲指定 |
| プレフィックス強制 | キー固定のみ | `starts-with`で利用者ごとに分離 |
| ボディ形式 | 生のバイト | `multipart/form-data` |
| 単一上限 | 5GB | 5GB |
| Java SDK v2 | 対応 | **未対応** |

### 2.3 有効期限：URLはベアラートークンである

Presigned URLはそれ自体が権限です。持っている人が使えます。有効期限を延ばすのは「リンクが漏れてもよい時間」を延ばすことです。

- **IAMユーザーの資格情報（SigV4）**：最大**7日**。コンソールで作る場合は**1分〜12時間**しか選べません。
- **S3 Express One Zone（ディレクトリバケット）**：セッション資格情報の寿命が5分なので、URLも**最大5分**です（`S3Presigner`のJavadocに明記）。
- **一時資格情報（IAMロール・STS）**：URLは資格情報より長生きできません。ロールセッションが切れれば、URL側の期限が残っていても即座に無効です。ECSやEC2インスタンスプロファイルの資格情報は通常1〜6時間ごとにローテーションします。

期限の検査はHTTPリクエストの開始時です。期限直前に始まったダウンロードは期限を過ぎても続き、接続が切れて期限後に再試行すると失敗します。アップロードも同じで、遅い回線に15分のURLを渡すと途中で切れて再試行時に期限切れ、ということが起きます。

実務値は**アップロード10〜15分、ダウンロード5分**あたりです。さらに縮めるなら、バケットポリシーの`s3:signatureAge`条件（ミリ秒）で「10分を超えた署名を拒否」を強制できます。逆に7日のURLが必要なら、それが漏れたときに何ができるかを先に考えるべきです。

## 3. 大容量ファイル：Multipart Upload

### 3.1 S3が決めている数字

| 項目 | 値 |
|---|---|
| 最大オブジェクトサイズ | 48.8 TiB |
| パート番号 | 1〜10,000 |
| パートサイズ | 5 MiB〜5 GiB（最後のパートは5 MiB未満も可） |
| `ListParts`・`ListMultipartUploads`の1回 | 最大1,000件 |
| Multipartの推奨基準 | 100MB超 |

48.8 TiBは10,000×5 GiBの理論上の上限です。パートを細かくしすぎるとHTTPのオーバーヘッドと再試行の回数が増え、大きくしすぎると一つの失敗で送り直すバイトが増えます。100MB〜数GBなら**8〜16 MiB**、数十GB以上なら**64〜128 MiB**が扱いやすい目安です（経験値です。パート数が10,000を超えないかは必ず計算してください）。

### 3.2 三つの段階：開始、パート送信、完了

```mermaid
sequenceDiagram
  participant B as ブラウザ
  participant A as アプリケーション
  participant S as S3
  B->>A: アップロード開始（名前・サイズ・型）
  A->>S: CreateMultipartUpload
  S-->>A: uploadId
  A-->>B: uploadId とパート別URL
  par パートを並列送信
    B->>S: PUT part 1
    S-->>B: ETag
    B->>S: PUT part 2
    S-->>B: ETag
  end
  B->>A: 完了要求（partNumber, ETag）
  A->>S: CompleteMultipartUpload
  S-->>A: 最終ETag
  A->>S: HEADでオブジェクト確認
  A-->>B: アップロード確定
```

1. **Initiate** — `CreateMultipartUpload`で`uploadId`を受け取ります。**メタデータ（Content-Type、ユーザーメタデータ、ストレージクラス）はこの段階で確定します。** Completeでは変えられないので、クライアントが送った型をそのまま入れず、サーバーが許可リストで決めた値を入れてください。
2. **UploadPart** — パート番号ごとにPresigned URLを出し、クライアントが並列にPUTします。パート番号は**連続している必要がなく**、同じ番号を再送すると前のパートを**上書き**します。再試行に都合のよい性質です。各応答の`ETag`を集めます。
3. **Complete** — `(partNumber, ETag)`の組を**昇順**で送るとS3が組み立てます。最終ETagは`"...-3"`のようにパート数が付いた別の値になります。組み立てが終わるまでオブジェクトは見えず、それまではパート分だけ課金されます。

完了要求は再試行され得ます。同じ`uploadId`で再度Completeすると、成功を返すか`NoSuchUpload`（組み立て済み）を返します。そこでサーバーはアップロードセッションを`PENDING → ACTIVE`で管理し、Completeを**冪等**にします。この構造は[API冪等キーの実務設計](/ja/posts/idempotency-key-design/)で扱った方式と同じです。

### 3.3 ブラウザCORSの罠：`ETag`が読めない

ここで多くの時間を溶かします。`curl`ではCompleteできるのにブラウザだけ`400`になるなら、十中八九`ETag`が`null`です。

ブラウザのJavaScriptは、**`Access-Control-Expose-Headers`に並んだ応答ヘッダーしか読めません**。S3のCORS設定に`ExposeHeaders`がないと、PUTは200でも`response.headers.get('ETag')`が`null`を返します。その状態でCompleteを呼ぶとETagが`undefined`として送られ、S3が拒否します。

```json
[
  {
    "AllowedOrigins": ["https://app.example.com"],
    "AllowedMethods": ["PUT", "GET"],
    "AllowedHeaders": ["content-type", "x-amz-*"],
    "ExposeHeaders": ["ETag", "x-amz-request-id"],
    "MaxAgeSeconds": 3000
  }
]
```

- `ExposeHeaders`に**`ETag`**を必ず入れます。大文字小文字は寛容ですが`ETag`と書くのが安全です。
- `AllowedHeaders`は署名対象のヘッダーをすべて覆う必要があります。`x-amz-*`のワイルドカードが楽です。
- `AllowedOrigins`に`*`を使わないでください。アップロードURLは権限なので、どのオリジンで使われるかを絞ることが防御の一部です。

もう一点。パートURLを一度に全部出すと、大きいファイルで期限切れが問題になります。パート送信の直前にURLを受け取る（往復が1回増える）か、期限を長めにして全体のアップロード時間を制限してください。

### 3.4 コストの漏れ：未完了アップロードは期限切れにならない

Multipartを開始してCompleteしないと、送ったパートは**オブジェクトではない状態で保存され課金**されます。通常の`Expiration`ルールはこれらに適用されず、`ListObjects`にも出ません。コンソールの一覧だけ見ると「存在しないデータ」です。

防ぐのはlifecycleルール一つです。

```json
{
  "Rules": [
    {
      "ID": "abort-incomplete-mpu",
      "Status": "Enabled",
      "Filter": { "Prefix": "quarantine/" },
      "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 3 }
    }
  ]
}
```

- `DaysAfterInitiation`は**整数の日**で、最小1です。時間単位の掃除はできません。
- 起点は`CreateMultipartUpload`で、**最後のパート送信時刻ではありません。** 遅いアップロードと放置されたアップロードを区別できないため、短くしすぎると正常な転送が切られます。3〜7日が無難です。
- このアクションは**タグフィルターを使えません**（`InvalidRequest`）。プレフィックスでしか絞れないので、アップロードのキーを`quarantine/`のような接頭辞に寄せる設計が効きます。

lifecycleを待たずに消すべき場合もあります。利用者が中止した、サーバーが重複セッションを検知した、というときは`AbortMultipartUpload`を呼びます。この権限（`s3:AbortMultipartUpload`、`s3:ListMultipartUploads`、`s3:ListParts`）はアプリケーションのロールだけに与え、ブラウザには渡しません。

## 4. 届いたバイトを検証する

直接アップロードではサーバーがバイトを見ません。だから検証は**アップロード後、公開前**の独立した段階として設計します。

### 4.1 クライアントが渡した情報はすべて嘘になり得る

OWASP File Upload Cheat Sheetが最初に置く原則です。`Content-Type`はクライアントが決める値で、拡張子も同じです。

- `photo.jpg.php`、`photo.php%00.jpg`のような二重拡張子・ヌルバイト
- `.pHp`のような大文字小文字の変更
- `shell.asp:.jpg`のようなNTFS代替データストリーム
- アップロードディレクトリに`.htaccess`や`web.config`を置いて実行マッピングを変える攻撃

したがって順序は**許可リスト → サーバーが生成したファイル名 → 検証済みの型でのみ配信**です。元のファイル名は表示用にだけ保存し、オブジェクトキーはUUIDやULIDにします。この欠陥類型はCWE-434（Unrestricted Upload of File with Dangerous Type）です。

### 4.2 マジックバイト、その次が本当の検証

拡張子と`Content-Type`を信じないなら、次の信号はファイル先頭のシグネチャです。

| 形式 | シグネチャ（16進） | ASCII |
|---|---|---|
| PNG | `89 50 4E 47 0D 0A 1A 0A` | `‰PNG....` |
| JPEG | `FF D8 FF` | — |
| GIF | `47 49 46 38` | `GIF8` |
| PDF | `25 50 44 46` | `%PDF` |
| ZIP系 | `50 4B 03 04` | `PK..` |

ZIPのシグネチャはDOCX・XLSX・PPTX・JAR・APKが共有します。わかるのは「ZIPである」ことだけで、中身が何かは別問題です。

マジックバイトだけでは足りません。攻撃者は正しいシグネチャを先頭に付け、後ろに別の内容を置けます（ポリグロット）。OWASPも「シグネチャ検証は単独で使うべきではない。回避はよくあるし簡単だ」と書いています。本当の検証は**その形式のデコーダーで実際に解析する**ことです。

- **画像** — デコードし、許可した形式で再エンコードします。メタデータ（EXIF）も落ちます。ただし再エンコード自体が攻撃面です。ImageMagickを使うならpolicy.xmlでSVG・MVG・MSL・PSコーダーを無効にし、`width`・`height`・`area`・`memory`・`map`・`disk`の上限を設定します。2016年のImageTragick（CVE-2016-3714）がまさにこの経路でした。上限がないと、小さいファイルがデコード中に数GBを確保してOOMを起こします（画像爆弾）。
- **PDF** — 拡張子とシグネチャの検査では**能動的コンテンツを見つけられません。** PDFはJavaScriptアクション、起動（launch）アクション、埋め込みファイルを許します。他の利用者が開くファイルならCDR（Content Disarm & Reconstruct）で除去するか、添付としてのみ返してブラウザで開かせないようにします。
- **ZIP** — OWASPはZIPアップロードを勧めていません。何でも入れられ、攻撃面が広いからです。どうしても必要なら展開後の総量に上限を置き（zip bomb）、パス脱出（`../`）を防ぎます。
- **マルウェア** — 可能ならAVスキャンをパイプラインに入れます。スキャンが非同期なら、通るまでファイルを公開しないことが要点です。

### 4.3 SVGは画像ではなく文書である

SVGはXMLで、`<script>`を含められます。`<img src="...svg">`ではブラウザはスクリプトを実行しませんが、**そのURLを直接開くと**話が変わります。アップロードファイルをアプリと同じオリジンで配信すると、そのSVGは自社ドメインのCookieコンテキストでスクリプトを実行します。Stored XSSです。

対策は三層です。

1. **非実行ドメインから配信** — `user-content.example.com`のような別ホスト（できれば別の登録ドメイン）から返します。Cookieもセッションも同一オリジンの権限もありません。
2. **`Content-Security-Policy: default-src 'none'; sandbox`** — 文書として開かれてもスクリプトと外部読み込みを止めます。
3. **`Content-Disposition: attachment`** — レンダリングせずダウンロードさせます。サムネイルが必要ならサーバーでPNGにラスタライズして別に配ります。

SVGアップロード自体を禁止するのも十分合理的です。アイコンやロゴが必要なら管理者だけに限定してください。

### 4.4 隔離 → 検証 → 昇格のパイプライン

リクエスト内で検証すると、またサーバー経由のアップロードに戻ります。そこでアップロードは**隔離プレフィックス**に受け、非同期で検証してから昇格します。

```mermaid
flowchart TB
  U["ブラウザから直接アップロード"] --> Q["quarantine/ プレフィックス"]
  Q --> E["S3 Event 通知"]
  E --> QS["SQS キュー"]
  QS --> W["検証ワーカー"]
  W --> M{"マジックバイトとデコード通過?"}
  M -->|"いいえ"| R["rejected/ へ移動し利用者に通知"]
  M -->|"はい"| V{"AVスキャン通過?"}
  V -->|"いいえ"| R
  V -->|"はい"| C["clean/ へコピー"]
  C --> DB["DB状態 ACTIVE"]
  C --> DEL["quarantine の原本を削除"]
```

- `quarantine/`には**公開読み取りポリシーを置きません。** アップロードURLは書き込みだけを許し、読み取りURLは検証後の`clean/`からのみ発行します。
- S3 Event → SQSは**少なくとも1回**届きます。同じイベントが二度来ても結果が同じになるよう、ワーカーを冪等にします。再試行とDLQの設計は[Webhookの実務設計](/ja/posts/webhook-design/)で扱った受信パイプラインと同じ形です。
- 検証中の状態をDBに残します（`PENDING → SCANNING → ACTIVE/REJECTED`）。UIは`PENDING`の間「処理中」を出し、`ACTIVE`になるまでダウンロードURLを発行しません。
- 昇格は`CopyObject`で`clean/`に複製してから原本を消すのが一般的です。同一バケット内のコピーはサーバーを通りません。

## 5. 安全に返す

### 5.1 ダウンロード応答ヘッダー四つ

アップロードよりダウンロードのほうが危険なことが多いです。利用者が上げたファイルを自社オリジンでそのまま開かせると、そのファイルが自社サイトを攻撃する道具になります。

| ヘッダー | 値 | 防ぐもの |
|---|---|---|
| `Content-Disposition` | `attachment; filename="fallback.pdf"; filename*=UTF-8''...` | インライン描画・HTML/SVGの実行 |
| `X-Content-Type-Options` | `nosniff` | ブラウザの型推測 |
| `Content-Type` | 検証済みの型または`application/octet-stream` | 誤ったレンダラーの選択 |
| `Content-Security-Policy` | `default-src 'none'; sandbox` | 文書として開かれたときのスクリプト・外部読み込み |

日本語ファイル名が壊れる問題は古くからの罠です。RFC 6266は二つの値を併記するよう定めます。`filename`はASCIIの代替値、`filename*`はRFC 5987の符号化（`UTF-8''`＋パーセントエンコード）です。

```text
Content-Disposition: attachment; filename="report.pdf"; filename*=UTF-8''%E5%A0%B1%E5%91%8A%E6%9B%B8.pdf
```

古いブラウザは`filename`を、現行ブラウザは`filename*`を使います。`filename`に生のUTF-8を入れるとヘッダーが壊れるか、ブラウザごとに解釈が変わります。

### 5.2 Presigned GETにもヘッダーを載せられる

S3から直接ダウンロードさせるならPresigned GETを使います。このとき`response-content-disposition`や`response-content-type`のような**応答オーバーライドパラメーター**を署名に含められます。S3がその値を応答ヘッダーとして返すので、オブジェクトに保存されたContent-Typeが何であっても安全な値を返せます。

```java
GetObjectRequest request = GetObjectRequest.builder()
        .bucket(bucket)
        .key(key)
        .responseContentDisposition("attachment; filename=\"report.pdf\"; filename*=UTF-8''" + encodedName)
        .responseContentType("application/octet-stream")
        .build();

PresignedGetObjectRequest presigned = presigner.presignGetObject(b -> b
        .signatureDuration(Duration.ofMinutes(5))
        .getObjectRequest(request));
```

注意点が二つあります。オーバーライドは**署名対象**なので、クライアントがURLを書き換えると署名が壊れます（それが目的です）。そして`Content-Security-Policy`や`nosniff`はS3が付けてくれません。必要ならCloudFrontのレスポンスヘッダーポリシーかリバースプロキシで付与します。

### 5.3 複数ファイルをZIPでストリーミングする

「選んだ20ファイルをZIPで落とす」は思ったより頻繁に要求されます。`ByteArrayOutputStream`に集めると20GBがヒープに載ります。`StreamingResponseBody`で流せばメモリはバッファ分だけです。

```java
@GetMapping("/downloads/{batchId}")
public ResponseEntity<StreamingResponseBody> download(@PathVariable String batchId) {
    List<FileRef> files = batchService.files(batchId);

    StreamingResponseBody body = out -> {
        try (ZipOutputStream zip = new ZipOutputStream(out, StandardCharsets.UTF_8)) {
            for (FileRef file : files) {
                ZipEntry entry = new ZipEntry(file.displayName());
                zip.putNextEntry(entry);
                try (ResponseInputStream<GetObjectResponse> in = s3.getObject(b -> b
                        .bucket(bucket).key(file.key()))) {
                    in.transferTo(zip);
                }
                zip.closeEntry();
            }
        }
    };

    return ResponseEntity.ok()
            .header(HttpHeaders.CONTENT_DISPOSITION,
                    "attachment; filename=\"files.zip\"; filename*=UTF-8''files.zip")
            .contentType(MediaType.parseMediaType("application/zip"))
            .body(body);
}
```

- **ストリーミングは失敗を巻き戻せません。** ヘッダーを送った後に例外が出ると、クライアントは途中で切れたZIPを受け取ります。開始前に存在・権限・総量を確認し、途中の失敗はログとメトリクスに残します。
- **非同期タイムアウト**を見ます。`StreamingResponseBody`はサーブレットの非同期で動くので、`spring.mvc.async.request-timeout`（またはコンテナの`asyncTimeout`）が転送全体より長い必要があります。既定値が短いと大きいZIPが途中で切れます。
- **ZIPエントリ名**はUTF-8フラグを立てないと（`new ZipOutputStream(out, StandardCharsets.UTF_8)`）Windowsで日本語が壊れます。同名が二度入ると一部のツールが拒否するので、重複には接尾辞を付けて一意にします。
- **単一の大容量ファイル**はZIPよりRangeリクエストが適しています。Presigned GETは`Range`に対応するので、動画のシークやレジュームがそのまま動きます。

長時間の転送には[タイムアウトとコネクションプールの実務設計](/ja/posts/timeout-and-connection-pool-design/)で扱った階層別の予算をそのまま適用します。ゲートウェイのタイムアウトがアプリより短いと、サーバーは書き続けているのにクライアントは既に切れています。

## 6. 実務の設定とコード

### 6.1 SDK for Java v2：発行はサーバーで一度だけ設定する

```java
@Configuration
class StorageConfig {
    @Bean
    S3Presigner s3Presigner(@Value("${aws.region}") String region) {
        return S3Presigner.builder()
                .region(Region.of(region))
                .credentialsProvider(DefaultCredentialsProvider.create())
                .build();
    }
}

@Service
class UploadService {
    private final S3Presigner presigner;
    private final S3Client s3;
    private final String bucket;

    PresignedUpload presignPut(String key, String contentType) {
        PutObjectRequest request = PutObjectRequest.builder()
                .bucket(bucket)
                .key(key)
                .contentType(contentType)
                .build();

        PresignedPutObjectRequest presigned = presigner.presignPutObject(b -> b
                .signatureDuration(Duration.ofMinutes(10))
                .putObjectRequest(request));

        return new PresignedUpload(presigned.url().toString(), Map.of("Content-Type", contentType));
    }

    PartUrls presignParts(String key, String uploadId, int partCount) {
        List<PartUrl> parts = IntStream.rangeClosed(1, partCount)
                .mapToObj(n -> {
                    UploadPartRequest part = UploadPartRequest.builder()
                            .bucket(bucket)
                            .key(key)
                            .uploadId(uploadId)
                            .partNumber(n)
                            .build();
                    String url = presigner.presignUploadPart(b -> b
                            .signatureDuration(Duration.ofMinutes(15))
                            .uploadPartRequest(part)).url().toString();
                    return new PartUrl(n, url);
                })
                .toList();
        return new PartUrls(uploadId, parts);
    }
}
```

発行時に渡した`contentType`は**署名対象**です。クライアントが別の値を送ると`SignatureDoesNotMatch`になるので、応答に「このヘッダーをそのまま送ること」を添えて返します。

### 6.2 フロントエンド：並列アップロードとETag収集

```js
const PART_SIZE = 16 * 1024 * 1024;
const CONCURRENCY = 4;

async function uploadMultipart(file) {
  const { uploadId, parts } = await postJson('/uploads/multipart', {
    filename: file.name,
    size: file.size,
    contentType: file.type,
  });

  const done = [];
  let cursor = 0;

  async function worker() {
    while (cursor < parts.length) {
      const part = parts[cursor++];
      const start = (part.partNumber - 1) * PART_SIZE;
      const blob = file.slice(start, Math.min(start + PART_SIZE, file.size));

      for (let attempt = 0; ; attempt++) {
        try {
          const res = await fetch(part.url, { method: 'PUT', body: blob });
          if (!res.ok) throw new Error(`part ${part.partNumber}: ${res.status}`);
          const etag = res.headers.get('ETag');
          if (!etag) throw new Error('ETagなし — CORS ExposeHeaders を確認');
          done.push({ partNumber: part.partNumber, etag });
          break;
        } catch (err) {
          if (attempt >= 3) throw err;
          await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
        }
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  return postJson('/uploads/multipart/complete', {
    uploadId,
    parts: done.sort((a, b) => a.partNumber - b.partNumber),
  });
}
```

- **同時実行数を制限します。** 100パートを一斉に送るとブラウザの接続上限に当たり、失敗時の再試行が嵐になります。4〜6が無難です。
- **パートサイズはサーバーとクライアントで同じ**にします。サーバーが署名したパート番号とクライアントのオフセットがずれると、組み立て結果が壊れます。パートサイズも応答に含めて返すのが安全です。
- **失敗したパートだけ再試行**します。全体を送り直しません。
- **中止**には`AbortMultipartUpload`を呼びます。タブが閉じられただけならlifecycleルールが回収します。

### 6.3 チェックリスト

**アップロード**

- [ ] サーバーはバイトを受け取らず、URLだけを発行しているか
- [ ] サイズ上限をS3が強制しているか（POST Policy、またはアップロード後の検証）
- [ ] オブジェクトキーをサーバーが生成し、利用者ごとの接頭辞で隔離しているか
- [ ] URLの期限が10〜15分で、一時資格情報の失効を考慮しているか
- [ ] CORSの`ExposeHeaders`に`ETag`があるか
- [ ] 未完了のmultipartを`AbortIncompleteMultipartUpload`で掃除しているか
- [ ] Completeが冪等で、DB状態が`PENDING → ACTIVE`に遷移するか
- [ ] 検証前のファイルを絶対に配信していないか

**セキュリティとダウンロード**

- [ ] `Content-Type`と拡張子を信じず、許可リストで検査しているか
- [ ] マジックバイトに加えて実際のデコード（再エンコード）をしているか
- [ ] 画像デコーダーにコーダーとリソースの上限を設定したか
- [ ] PDF・ZIPの能動的コンテンツを扱う方針があるか
- [ ] SVGを非実行ドメインか添付でのみ返しているか
- [ ] ダウンロードに`attachment`・`nosniff`・検証済み`Content-Type`・CSPを付けているか
- [ ] 日本語ファイル名に`filename*`を使っているか
- [ ] ZIPストリーミングに非同期タイムアウトと失敗ログがあるか

## おわりに

大容量ファイルの扱いは「アップロードAPI一つ」ではなく、**権限を発行し、バイトを直接受け、後から検証し、安全に返す四段階**です。サーバー経由から直接アップロードに変えた瞬間、スレッド・メモリ・ゲートウェイ上限の問題は消え、その場所に期限・CORS・コスト・検証の問題が入ってきます。そのうちコストが静かに漏れるのが未完了multipartで、セキュリティが静かに破れるのがアップロードファイルを同一オリジンでそのまま開かせるダウンロードです。

この構造をそのまま使うと、アップロード経路は[タイムアウトとコネクションプールの実務設計](/ja/posts/timeout-and-connection-pool-design/)の階層別予算の上に載り、完了処理は[API冪等キーの実務設計](/ja/posts/idempotency-key-design/)の冪等規則に従い、検証パイプラインは[Webhookの実務設計](/ja/posts/webhook-design/)で扱ったat-least-onceの受信処理と同じ形になります。三つの規則を一度ずつ当てておけば、ファイル機能は想定した場所でだけ壊れます。
