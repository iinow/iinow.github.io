---
layout: post
title: "DynamoDBのシングルテーブル設計：パーティションキー・GSI・トランザクション・MRSC"
summary: "DynamoDBのシングルテーブル設計を、パーティションキーとホットパーティション、GSI・LSI、トランザクション、TTL・Streams、Global Tables MRSCまで公式ドキュメントで整理した実務ガイドです。"
image: /img/og/dynamodb-single-table-design-gsi-transactions-production-ja.png
image_alt: "DynamoDBのシングルテーブル設計：パーティションキー・GSI・トランザクション・MRSC"
category: 開発
lang: ja
ref: dynamodb-single-table-design-gsi-transactions-production
permalink: /ja/posts/dynamodb-single-table-design-gsi-transactions-production/
---

<dl class="facts">
  <div><dt>パーティション</dt><dd class="long">1,000<small>WCU</small></dd></div>
  <div><dt>GSI上限</dt><dd class="long">20<small>個</small></dd></div>
  <div><dt>トランザクション</dt><dd class="long">4<small>MB</small></dd></div>
  <div><dt>MRSCリージョン</dt><dd class="long">15<small>リージョン</small></dd></div>
</dl>

DynamoDBで性能が崩れる瞬間は、たいてい大容量のトラフィックではなく**テーブル設計で決めたキー1つ**から始まります。1つのパーティションキーに書き込みが集中すれば、テーブル全体に容量が余っていてもそのパーティションは1,000 WCUで詰まります。GSIのキーを何も考えずに付ければ、ベーステーブルの書き込みまでバックプレッシャーで止まります。逆に「DynamoDBは1つのテーブルに全部入れるべき」という言葉だけを信じてシングルテーブルを貫くと、バックアップ・暗号化・ライフサイクルの異なるデータまで一まとめになります。DynamoDBの設計はテーブル数を決める仕事ではなく、**アクセスパターンをキーとインデックスに翻訳する仕事**です。

ここ2年でDynamoDBの外側の条件もかなり変わりました。2024年11月14日にはオンデマンドスループットの価格を50%、Global Tablesの価格を最大67%引き下げ（11月1日適用）、2025年6月30日には**Multi-Region Strong Consistency（MRSC）**が一般提供になりました。2025年11月19日にはGSIに最大8属性の複合キーが追加され、2026年2月3日にはアカウントをまたいで複製する**multi-account global tables**が登場しました。本記事は2026年12月時点の公式ドキュメントをもとに、シングルテーブルのモデリングからパーティション・GSI・キャパシティモード・トランザクション・TTL・Streams・Global Tables・運用チェックリストまで実務の順番で整理します。

1. シングルテーブル vs マルチテーブル — モデリングの出発点
2. パーティションキーとホットパーティション — Adaptive Capacity、Split for Heat、Write Sharding
3. GSI・LSI・スパースインデックス・GSIオーバーローディング — 2つ目のキーの選び方
4. キャパシティモード・Warm Throughput・テーブルクラス — コストを決める3つのスイッチ
5. トランザクションと条件付き書き込み — ACIDが有効な境界
6. TTL・Streams・Global Tables・運用 — 自動削除、レプリケーション、モニタリング、チェックリスト12項目

## 1. シングルテーブル vs マルチテーブル — モデリングの出発点

### 1.1 サービスごとに1テーブルとアイテムコレクション

AWSの公式ドキュメントは、DynamoDBスキーマの出発点として**シングルテーブル設計（single table design）**と**マルチテーブル設計（multi table design）**の2つを挙げています。シングルテーブル設計は複数のエンティティタイプを1つのテーブルに保存しつつ、同じパーティションキーを持つアイテムの集まりである**アイテムコレクション**に関連データをまとめ、ソートキー（SK）で区別するパターンです。同じアイテムコレクションのアイテムは物理的に近くに保存されるため、注文ヘッダーと注文明細のように一緒に読むデータを**1回の`Query`**で取得できます。ドキュメントが挙げるこの利点は、JOINをアプリケーションではなくキー設計で先に済ませておく**マテリアライズドジョイン**です。

公式ドキュメントが挙げるシングルテーブルの長所と短所は次のとおりです。

| 区分 | 内容 |
|---|---|
| 長所 — データの局所性 | 複数エンティティを1回の呼び出しで読み、往復遅延を減らす。4KB以下の2アイテムを1回で読むと結果整合で0.5 RCU、2回なら1 RCU |
| 長所 — 運用の簡素化 | IAMポリシー・暗号化キー・CloudWatchアラーム・容量管理の対象が1テーブルに減る |
| 長所 — トラフィックの平準化 | 性格の異なる利用パターンが1テーブルに合わさり消費が均され、プロビジョニングモードの利用率が上がる |
| 短所 — 学習曲線 | リレーショナルモデルとは逆の発想で設計するため習得しにくい |
| 短所 — 制約の共有 | バックアップはall-or-nothing、暗号化はテーブル全体で共有、Streamsにはすべての変更が流れる。項目ごとの要件が違うと不利 |
| 短所 — クラスとツール | ホットとコールドが混在するとStandard-IAの節約が薄れ、GraphQLリゾルバやEnhanced Clientのようにエンティティをクラスへ対応させるツールは同じ応答に複数型が混ざると扱いにくい |

出発点は明確です。リレーショナルDBのように正規化モデルを先に作ってクエリを後から付けるのではなく、**「このテーブルに投げる質問の一覧（アクセスパターン）を先に書き、その質問ごとに1回の読み取りで答えられるキーを設計する」**必要があります。同じ考え方は、DynamoDBの`LastEvaluatedKey`をそのまま次のページのカーソルに使う[カーソルベースのページネーション](/ja/posts/cursor-pagination-design/)のようなパターンでも繰り返されます。

### 1.2 マルチテーブルが正解になるのはどんなときか

公式ドキュメントは、マルチテーブルのほうが良い場合も挙げています。**一緒に読むことがほとんどないエンティティ**なら、テーブルを分けたほうが単純で安全です。シングルテーブルは万能ではなく、アクセスパターンが強く絡み合う場合の最適化です。

| 状況 | 推奨 | 理由 |
|---|---|---|
| 複数エンティティを1回で読む（注文＋明細、ユーザー＋プロフィール） | シングルテーブル | アイテムコレクション内で1回の`Query`がJOINの役割を果たす |
| 分析・集計（OLAP） | マルチテーブルまたは別のストア | DynamoDBの`Scan`は分析向けではない。S3へのエクスポート、Redshift zero-ETL、OpenSearchへ送る |
| エンティティごとにライフサイクル・保持期間が違う | マルチテーブル | テーブル単位でStandard-IAを適用し、バックアップ・削除の範囲を分ける |
| チーム・セキュリティ境界、テナント別CMKが違う | マルチテーブル | テーブル単位のIAM・KMS・リソースポリシーの境界 |
| 単純なCRUDでアクセスパターンが少ない | マルチテーブル | エンティティごとに1テーブルが読みやすく保守しやすい。GraphQLリゾルバも1対1 |
| アクセスパターンがよく変わる | マルチテーブルを検討 | キー変更はデータの再投入、GSI追加はバックフィル。境界を狭く保つ |
| 1テーブルにホットとコールドが混在 | 分割を検討 | Standard-IAの節約をコールド側のテーブルにだけ適用できる |

```mermaid
flowchart TB
  A["アクセスパターン整理"] --> B{"複数エンティティを<br/>1回で読む?"}
  B -->|"はい"| C{"ライフサイクルと<br/>セキュリティ境界は同じ?"}
  B -->|"いいえ"| D["マルチテーブル設計"]
  C -->|"はい"| E["シングルテーブル<br/>+ GSIオーバーロード"]
  C -->|"いいえ"| D
  D --> F["エンティティ別テーブル<br/>+ 必要なGSIのみ"]
```

テーブルを分ける基準は「エンティティ数」ではなく、**一緒に読まれるか（access correlation）**と**運用要件が同じか**です。同じアカウントの複数テーブルに最小権限ポリシーを分けて付ける必要があるなら、[AWS IAMの最小権限とクロスアカウント設計](/ja/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)のリソース単位ポリシーのパターンがそのまま当てはまります。

### 1.3 ECとSaaSのPK/SKモデリング例

1つのシングルテーブルでテナント・ユーザー・注文・明細・商品・決済を持つ典型的なモデルを見ます。`PK`/`SK`が主キーで、`GSI1PK`/`GSI1SK`は複数エンティティが共有する**オーバーロードされたGSI**です。

| エンティティ | PK | SK | GSI1PK | GSI1SK | 代表クエリ |
|---|---|---|---|---|---|
| テナント | `TENANT#t1` | `META` | – | – | テナント設定 |
| ユーザー | `TENANT#t1` | `USER#u1` | `USER#u1` | `PROFILE` | テナントのユーザー一覧 |
| 注文 | `ORDER#o1` | `META` | `TENANT#t1` | `ORDER#2026-12-30#o1` | 注文ヘッダー＋明細 |
| 注文明細 | `ORDER#o1` | `ITEM#i1` | `PRODUCT#p1` | `ORDER#o1` | 商品別の注文履歴 |
| 商品 | `PRODUCT#p1` | `META` | `CATEGORY#books` | `PRODUCT#p1` | カテゴリ別の商品一覧 |
| 決済 | `ORDER#o1` | `PAYMENT#v1` | – | – | 注文の決済履歴 |

この設計でよく使うアクセスパターンは3つです。

- **注文ヘッダー＋明細**：`Query`で`PK = "ORDER#o1"`を1回指定すると、`META`と`ITEM#…`がソートキー順に返ります。
- **テナントの注文一覧**：`GSI1`で`GSI1PK = "TENANT#t1"`、`begins_with(GSI1SK, "ORDER#")`。日付範囲は`BETWEEN`で絞ります。
- **商品別の注文履歴**：同じ`GSI1`で`GSI1PK = "PRODUCT#p1"`。テナント・商品・カテゴリの3エンティティがインデックス1つを分担します。

SKは単なる接尾辞ではなく、**階層になる複合ソートキー**として設計します。`ORDER#2026-12-30#o1`のように上位の区分と日付を先頭に置けば、`begins_with`で「12月の注文」のような範囲を文字列ではなくキー順で読めます。以下は注文ヘッダーアイテムを`PutItem`で書くときのDynamoDB JSONです。

```json
{
  "TableName": "AppTable",
  "Item": {
    "PK": { "S": "ORDER#o1" },
    "SK": { "S": "META" },
    "GSI1PK": { "S": "TENANT#t1" },
    "GSI1SK": { "S": "ORDER#2026-12-30#o1" },
    "entity": { "S": "Order" },
    "status": { "S": "CREATED" },
    "total": { "N": "59000" },
    "version": { "N": "1" },
    "updatedAt": { "S": "2026-12-30T09:00:00Z" }
  },
  "ConditionExpression": "attribute_not_exists(PK)"
}
```

`entity`属性はEnhanced Clientや運用ツールがアイテムタイプを区別する補助フィールドです。1アイテムの最大サイズは**400 KB**（属性名を含む）、属性名は64 KBまで、ネストは32段までです。これを超える文書・画像・ログ本文はテーブルに入れず、S3に置いてキーだけを保存します。

## 2. パーティションキーとホットパーティション — Adaptive Capacity、Split for Heat、Write Sharding

### 2.1 パーティション1つの限界

DynamoDBはデータを**パーティション**に保存し、パーティションごとに読み取り・書き込み容量とサイズの上限があります。テーブルのプロビジョニング容量が十分でも、リクエストが1つのパーティションに集中すればそのパーティションは`KeyRangeThroughputExceeded`で制限されます。読み取りと書き込みはパーティションごとに独立して制限されるため、同じパーティションでも読み取りだけが詰まり書き込みは通る場合があります。

| 項目 | 上限 | 備考 |
|---|---|---|
| パーティションあたり読み取り | 3,000 RCU/秒 | 結果整合の読み取り2回は1 RCU、強い整合性1回は1 RCU（4KB基準） |
| パーティションあたり書き込み | 1,000 WCU/秒 | 1 WCU = 1KBの書き込み1回/秒。トランザクション書き込みは2倍 |
| パーティションサイズ | 約10 GB | 満杯になると自動分割 |
| アイテムサイズ | 400 KB | 属性名を含む |
| パーティションキー / ソートキー | 2,048 / 1,024バイト | 最小1バイト |
| `Query`の応答サイズ | 1 MB | 超えたら`LastEvaluatedKey`で続きを読む |
| アイテムコレクションサイズ | 10 GB | LSIがあるテーブルにのみ適用。LSIがなければ複数パーティションに分割 |
| テーブル数 | リージョンあたり2,500 | 申請で最大10,000、それ以上はアカウント分割 |

アイテムサイズは読み取り単位にそのまま掛かります。たとえば平均20KBのアイテムを強い整合性で読むと1回で**5 RCU**を消費するため、1パーティションで同時に処理できる読み取りは毎秒約600回です。400KBのアイテムをホットパーティションに置けば1回の読み取りに100 RCUが入り、毎秒30回で3,000 RCUの上限に届きます。「小さく、頻繁に」がDynamoDBの基本原則です。

### 2.2 Adaptive CapacityとSplit for Heat

パーティション間のトラフィックが偏ると、DynamoDBの**Adaptive Capacity**が自動で働きます。有効化の設定も費用もありません。Adaptive Capacityは2つのことをします。1つ目はホットパーティションへ一時的に多くの容量を配るバースト容量、2つ目は特定パーティションの負荷が続くと**Split for Heat**でそのパーティションを2つに分け、それぞれに容量を割り当てることです。分かれたパーティションにアイテムが再び集まることはなく、パーティションは**分割されるだけで統合されません**。高い容量でプロビジョニングしてから下げたテーブルは、分かれたパーティションをそのまま抱えます。

Split for Heatには重要な制約が2つあります。

- **LSIがあるとアイテムコレクションを分割できません。** LSIはベーステーブルと同じパーティションキーを共有するため、同じPKのアイテムは物理的に同じパーティションに留まる必要があります。AWSの公式ブログは、LSIの代わりに同じパーティションキーを持つGSIを使うよう勧めています。
- **単調増加するソートキーは分割が無意味です。** 1つのパーティションキーにタイムスタンプのように増え続けるSKで書き込むと、どこで切っても新しい書き込みは後ろのパーティションに集まります。Split for Heatはこのパターンを検知して分割しないため、そのパーティションキーの書き込みは永遠に**1,000 WCU**の上限に縛られます。GSIも同じで、カーディナリティの低いGSIパーティションキーに増加するSKを置くと、GSIの書き込み制限がベーステーブルの書き込みへ伝播します。

公式ブログの表現どおり、パーティションキーにランダムなソートキーを置けば、そのパーティションキーは事実上無制限のWCUを出せます。逆に時刻順のキーは分割の恩恵を受けません。

```mermaid
flowchart TB
  A["1パーティションに<br/>書き込み集中"] --> B{"Split for Heat<br/>分割は有効?"}
  B -->|"有効"| C["パーティション分割<br/>容量2倍"]
  B -->|"無効"| D["1,000 WCU上限のまま"]
  D --> E["Write Sharding<br/>接尾辞 #0〜#9"]
  E --> F["Scatter-Gather<br/>N回Queryして統合"]
```

### 2.3 Write Shardingパターン

書き込みのホットキーを分散する定番が**Write Sharding**です。パーティションキー（またはGSIパーティションキー）の後ろに0からN-1までのシャード接尾辞を付け、1つの論理キーをN個の物理パーティションに分けます。

- **シャード番号**：`hash(対象ID) % N`またはランダム。同じユーザーのイベント一覧のように後でまとめて見るデータはハッシュ、単純なカウンターはランダムで十分です。
- **書き込み**：各リクエストは1つのシャード（`SHARD#3`など）に入るため、パーティションあたりの書き込み量がN分の1になります。
- **読み取り（Scatter-Gather）**：N個のシャードをそれぞれ`Query`し、アプリケーションで統合します。N回のクエリがそれぞれRCUを消費し、プロビジョニングモードでは瞬間的な並列読み取りを受ける容量が必要です。ドキュメントは並列実行時のプロビジョニング容量とコストへの影響を確認するよう勧めています。
- **トレードオフ**：シャードを増やすと書き込み上限は上がりますが、読み取り呼び出しとコストも一緒に増えます。まず10個程度から始め、書き込みメトリクスを見て調整します。

```json
{
  "TableName": "AppTable",
  "Item": {
    "PK": { "S": "USER#u1" },
    "SK": { "S": "EVENT#2026-12-30T09:00:00Z#e-8f21" },
    "GSI1PK": { "S": "EVENT_SHARD#3" },
    "GSI1SK": { "S": "2026-12-30T09:00:00Z#e-8f21" },
    "type": { "S": "ORDER_PAID" },
    "shard": { "N": "3" }
  }
}
```

この例は`GSI1PK = hash(userId) % 10`で決めたシャードにイベントを積み、「直近1時間のイベント」を読むときは10個のシャードを`GSI1PK = EVENT_SHARD#n AND GSI1SK BETWEEN :from AND :to`で並列に問い合わせて結合します。人気商品の在庫や閲覧数のカウンターのように1アイテムへ書き込みが集中する場合も同じ方法を使います。カウンターアイテム10個に分散して加算し、正確な合計は定期的に計算するかStreamsで集計します。

### 2.4 ホットパーティションのシグナルと対応

CloudWatchで`WriteKeyRangeThroughputThrottleEvents`（または`ReadKeyRangeThroughputThrottleEvents`）が上がり、`ThrottledRequests`の`ThrottlingReason`が`KeyRangeThroughputExceeded`ならパーティション単位の制限です。テーブル全体の`ConsumedWriteCapacityUnits`が上限に達していないのに書き込みが弾かれる場合、まずこのシグナルを見ます。Split for Heatが数分で自動解決する場合もあるため、一時的なスロットリングがすぐ収まるかを先に確認し、続くなら次のいずれかを選びます。

| 原因 | 症状 | 対応 |
|---|---|---|
| 時刻順・自動採番キーに書き込み集中 | 1パーティションが1,000 WCUの上限に固定 | Write Sharding、ランダム接尾辞 |
| カーディナリティの低いパーティションキー（`STATUS#OPEN`など） | GSI書き込みスロットル、ベースまでバックプレッシャー | 日付・シャード・テナントの組み合わせをキーに含める |
| 人気アイテム1つにトラフィック集中 | 特定のPKだけスロットル | シャードカウンター、アイテム分割 |
| LSIのあるテーブル | アイテムコレクションを分割できず10GB制限 | LSIをGSIに置き換え |
| 大きなアイテム（数十〜数百KB） | 少ないリクエストでRCU/WCUを消費 | 属性を分割、S3へ退避、圧縮 |
| 過剰プロビジョニング後の縮小 | パーティション数が減らない | 最初から想定値に合わせてプロビジョニング |

## 3. GSI・LSI・スパースインデックス・GSIオーバーローディング — 2つ目のキーの選び方

### 3.1 GSI vs LSI

セカンダリインデックスは主キー以外の属性でクエリするための構造です。**GSI（グローバルセカンダリインデックス）**はベーステーブルと違うパーティションキー・ソートキーを持て、**LSI（ローカルセカンダリインデックス）**はベーステーブルと同じパーティションキーに別のソートキー1つを付けます。実務ではLSIを避けてGSIを使うのがほぼ常に正解です。

| 項目 | GSI | LSI |
|---|---|---|
| 個数の既定クォータ | テーブルあたり20（申請で調整） | テーブルあたり5（調整不可） |
| 作成時点 | テーブル作成後にオンライン追加可能 | テーブル作成時のみ |
| キー構成 | パーティションキー＋任意のソートキー（自由） | ベースと同じパーティションキー＋別のソートキー1つ |
| 読み取り整合性 | 結果整合のみ | 強い整合性をサポート |
| プロジェクション外の属性 | GSIからベーステーブルを参照不可 | ベーステーブルから自動取得（遅延・コスト増） |
| 容量 | インデックスごとに別のRCU/WCU、書き込みバックプレッシャーあり | ベーステーブルと容量を共有 |
| アイテムコレクション上限 | なし | PKあたり10 GB |
| Split for Heat | 対応 | アイテムコレクションの分割を妨げる |
| MRSC Global Tables | 対応（GSI読み取りは結果整合） | 未対応 |
| 保存コスト | インデックスアイテムを別途課金 | ベースと合わせて課金 |

GSIの同期は**非同期・結果整合**です。ベーステーブルへの書き込みは通常1秒未満で反映されますが、障害時は遅れることがあるため、GSIの読み取り結果は最新でない可能性があると前提します。GSIでは`Query`と`Scan`だけが使え、`GetItem`・`BatchGetItem`は使えません。インデックスキー属性はトップレベルの`String`/`Number`/`Binary`のみで、ベーステーブルに書くときインデックスキー属性の型がスキーマと違えば`ValidationException`になります。

プロジェクションは`KEYS_ONLY`・`INCLUDE`・`ALL`から選びます。主キーとインデックスキーは常に含まれ、`INCLUDE`で指定する非キー属性は全セカンダリインデックスの合計**100個**を超えられません（同じ名前を2つのインデックスに入れると2個と数えます）。`ALL`は保存・書き込みコストが最も大きい選択です。

### 3.2 スパースインデックスとGSIオーバーローディング

**スパースインデックス**はGSIの基本動作をそのまま使うパターンです。アイテムにインデックスキー属性がなければ、そのアイテムはインデックスに記録されません。そこでインデックスキー属性を**条件を満たすアイテムにだけ**付けておけば、インデックスのサイズと書き込み・読み取りコストを大きく下げられます。公式ドキュメントの例は「未出荷の注文」です。注文に`isOpen`属性を置き、出荷時に削除すれば、`isOpen`をキーにするインデックスには開いている注文だけが残ります。

**GSIオーバーローディング**は、1つのインデックスに別のエンティティのキー値を混ぜるパターンです。1.3節の`GSI1PK`/`GSI1SK`がそのままオーバーロードです。`TENANT#t1`は注文一覧を、`PRODUCT#p1`は商品別の注文履歴を、`CATEGORY#books`はカテゴリの商品を返します。エンティティタイプごとにGSIを別に作らなくてよいので、インデックス数と書き込みコストを節約できます。

```json
{
  "TableName": "AppTable",
  "Item": {
    "PK": { "S": "ORDER#o1" },
    "SK": { "S": "META" },
    "GSI1PK": { "S": "OPEN#TENANT#t1" },
    "GSI1SK": { "S": "2026-12-30T09:00:00Z#o1" },
    "status": { "S": "OPEN" }
  }
}
```

`status`が`SHIPPED`に変わるとき、`UpdateExpression`で`REMOVE GSI1PK, GSI1SK`を実行すると、この注文は「開いている注文」インデックスから消えます。`GSI1PK = "OPEN#TENANT#t1"`のクエリは開いている注文だけを新しい順に返します。インデックスが小さくなる分だけ、インデックスの書き込みWCUとクエリRCUも下がります。

### 3.3 GSIの書き込みコストとオンラインインデックス作成

GSIは読み取りコストだけでなく、**ベーステーブルの書き込み経路に直接乗ります**。ベーステーブルにアイテムを書けば該当GSIにも書かれ、GSIの書き込み容量が足りないとそのバックプレッシャーがベーステーブルの書き込みをスロットルします。公式ドキュメントは、プロビジョニングモードではGSIの書き込み容量をベーステーブルの書き込み容量と**同等以上**に設定するよう勧めています。

| 書き込み操作 | GSIの書き込み回数 |
|---|---|
| 新しいアイテムにインデックスキー属性がある | 1回追加 |
| インデックスキーの値がAからBに変わる | 2回（削除＋追加） |
| インデックスキー属性を削除 | 1回（削除） |
| インデックスキーは同じでプロジェクション属性だけ変わる | 1回（更新） |
| インデックスキーでもプロジェクション属性でもない | 0回 |
| インデックスにないアイテムにキーが再び付いた | 1回追加 |

インデックスアイテムの保存サイズは、ベースの主キー＋インデックスキー＋プロジェクション属性＋**1アイテムあたり100バイトのオーバーヘッド**です。インデックスアイテムが1KBを超えれば書き込みWCUも比例して大きくなります。変わりやすい属性をキーにすると、同じ更新がGSIに2回の書き込みとして課金される点も覚えておきます。

既存テーブルにGSIを追加すると、DynamoDBはベーステーブルを読みながらバックフィルを行います。オンラインで進むためテーブルは止まりませんが、バックフィル中は書き込み容量を消費しスロットルされることがあります。コンソールやCloudWatchの`OnlineIndexPercentageProgress`、`OnlineIndexConsumedWriteCapacity`、`OnlineIndexThrottleEvents`で進捗と影響を見ます。既定のクォータではベーステーブルが**50 TB**を超えると、allowlistなしではGSIを作成できません。テーブルの書き込み量が多い、またはホットパーティションがある場合は、バックフィル前にGSIの書き込み容量を先に上げておきます。

```mermaid
flowchart TB
  A["PutItem / UpdateItem"] --> B["ベーステーブル書き込み"]
  B --> C{"GSIキー属性が<br/>存在?"}
  C -->|"いいえ"| D["GSI書き込みなし<br/>スパースインデックス"]
  C -->|"はい"| E["GSIへ非同期書き込み<br/>キー変更は2回"]
  E --> F{"GSIの書き込み容量<br/>十分?"}
  F -->|"はい"| G["完了・数百ms内に反映"]
  F -->|"いいえ"| H["ベース書き込みにも<br/>バックプレッシャー"]
```

### 3.4 マルチ属性GSIキーと最近の変化

2025年11月19日から、GSIはパーティションキーとソートキーにそれぞれ最大4属性、合計最大**8属性**の複合キーを使えます。たとえばパーティションキーを`(tenantId, region)`、ソートキーを`(round, bracket, matchId)`と定義すれば、`TOURNAMENT#WINTER#SEASON#NA`のような合成文字列を自分で作らなくて済みます。クエリではパーティションキー属性をすべて等価で指定し、ソートキー属性は定義順に先頭から飛ばさずに使います。既存の属性からインデックスを作れるためバックフィル用の値生成が減り、追加料金もありません。

ほかの最近のDynamoDBの変化も設計の選択に影響します。

| 時期 | 変化 | 設計への影響 |
|---|---|---|
| 2024-11-14 | オンデマンド50%・Global Tables最大67%値下げ（11-01適用） | 多くのワークロードでオンデマンドが既定の選択に |
| 2025-06-30 | Global Tables MRSCが一般提供 | リージョン間の強い整合性が必要なテーブルの選択肢 |
| 2025-11-19 | GSIマルチ属性複合キー（最大8属性） | 合成キーやバックフィルなしで自然な属性をインデックスに |
| 2026-02-03 | multi-account global tables（MRECのみ） | アカウント分離・DRの境界で複製 |
| 2026-08-05 | ベクトル検索が一般提供（`SearchVectors`、ベクトルインデックス） | 埋め込みを同じテーブルに置いて類似度検索 |
| 2026-11-05 | Bulk Put Items（S3から既存テーブルへ） | 大量投入をアプリケーション書き込みと分離 |

ベクトルインデックスはテーブルあたり既定5個（申請で最大20個）で、GSIのクォータも共有します。次元は最大4,096、`SearchVectors`の`TopK`は最大100です。既存のDynamoDBアプリケーションに埋め込み列を1つ足す程度なら、別のベクトルストアを用意しなくても済みます。

## 4. キャパシティモード・Warm Throughput・テーブルクラス — コストを決める3つのスイッチ

### 4.1 オンデマンド vs プロビジョニング

DynamoDBの課金と拡張は**キャパシティモード**から始まります。公式ドキュメントはオンデマンドを既定であり、ほとんどのワークロードに推奨される選択肢として説明しています。

| 項目 | オンデマンド | プロビジョニング |
|---|---|---|
| 課金 | リクエスト単位：RRU（4KB読み取り）、WRU（1KB書き込み） | プロビジョニングしたRCU・WCUの時間課金 |
| 既定のテーブルクォータ | 40,000 RRU＋40,000 WRU | 40,000 RCU＋40,000 WCU |
| 既定のアカウントクォータ | なし | 80,000 RCU＋80,000 WCU |
| 新規テーブルの初期性能 | 毎秒12,000読み取り、4,000書き込み | プロビジョニング値に依存 |
| 拡張特性 | 直前のピークの2倍まで即時受付。30分以内に2倍を超えるとスロットルの可能性 | Auto Scaling。増加は速く、減少は1時間あたり制限 |
| 上限設定 | `OnDemandMaxReadRequestUnits`・`WriteRequestUnits`でテーブル別に指定可能 | プロビジョニング値そのもの |
| 切替 | プロビジョニング→オンデマンドは24時間のローリング窓で4回まで | オンデマンド→プロビジョニングはいつでも |
| 最小単位 | – | テーブル・GSIあたり1 RCU / 1 WCU |

容量単位の計算は両モードで同じです。

- **読み取り**：1 RCU（またはRRU）= 4KB以下のアイテムを毎秒1回の強い整合性読み取り、または毎秒2回の結果整合読み取り。4KBを超える分は切り上げ倍。
- **書き込み**：1 WCU（またはWRU）= 1KB以下のアイテムを毎秒1回書き込み。1KBを超える分は切り上げ倍。
- **トランザクション**：読み取り・書き込みとも**2倍**を消費します。条件失敗でキャンセルされたトランザクションも試行したアイテム分を消費します。
- **GSI読み取り**：結果整合のみなので4KBあたり0.5 RCU。

新しいオンデマンドテーブルは毎秒12,000読み取り・4,000書き込みから始まり、トラフィックが増えると直前ピークの2倍まで即座に受け付けます。たとえばピークが毎秒50,000の強い整合性読み取りだったテーブルは、次は100,000までそのまま処理します。ただしピークを超える増加が**30分以内**に起きるとスロットルされる可能性があるため、予定された大規模イベントはWarm Throughputで事前に温めるか、増加を30分以上かけて行います。

プロビジョニングモードの減少は1日単位で制限されます。1日（UTC基準）は4回の減少から始まり、毎時1回ずつ追加されて最大4回まで保持できます。つまり丸1日で最大27回まで減少でき、テーブルとGSIの減少上限は別々ですが、1回のリクエストで両方を減らしてどちらかが上限を超えるとリクエスト全体が拒否されます。

### 4.2 Warm Throughput

**Warm Throughput**はテーブルとGSIが「いま即座に」受けられる読み取り・書き込み量です。すべてのテーブルとGSIに既定で用意され、過去の使用量に応じてDynamoDBが自動で調整するため、参照と自動増加に費用はかかりません。新しいオンデマンドテーブルの初期値は毎秒4,000 WCU・12,000 RCU程度で、プロビジョニングテーブルはプロビジョニング値に従います。手動で引き上げることを**事前ウォーム（pre-warming）**と呼びます。

| 項目 | 内容 |
|---|---|
| 課金タイミング | 既定値は無料。手動で上げたときだけ現在値との差に対して1回限りの料金 |
| レート（us-east-1の例） | 読み取り1単位あたり$0.00013（RCUレート）、書き込み1単位あたり$0.00065（WCUレート） |
| 計算例 | 12,000→100,000読み取り単位に上げると88,000×$0.00013 = **$11.44** |
| 戻す | 一度上げたWarm Throughputは下げられない |
| Global Tables | 設定がすべてのレプリカに同期され、**各リージョンでそれぞれ課金** |
| Witnessリージョン | rWCU・保存・レプリケーション転送の料金なし |
| テーブルクラス | StandardとStandard-IAで同じ |

たとえば12,000 RCU・4,000 WCUのテーブルを100,000 RCU・40,000 WCUへウォームすると、増分の88,000 RCUと36,000 WCUに対してus-east-1基準で約$11.44＋$23.40 = $34.84の1回限りの料金が付きます（リージョンのレートと実際の差分で変わります）。ローンチやセールのように数倍〜数十倍の瞬間トラフィックが予告されている場合だけ使い、普段のトラフィックはオンデマンドの自動拡張に任せるほうが安上がりです。Global Tableでは1リージョンでウォームしても全レプリカが同じ値になり各リージョンで課金されるので、リージョン数を掛けて計算します。

### 4.3 テーブルクラス — Standard vs Standard-IA

**テーブルクラス**は保存コストとスループットコストの比率を変えるスイッチです。新規テーブルの既定は**DynamoDB Standard**です。

| 項目 | DynamoDB Standard | DynamoDB Standard-IA |
|---|---|---|
| 保存コスト | 基準 | 約**60%低い** |
| 読み取り・書き込みコスト | 基準（IAより約20%低い） | 約**25%高い** |
| 性能・耐久性 | 同じ | 同じ |
| 切替 | 30日あたり2回 | 30日あたり2回 |
| 予約キャパシティ | 対応 | 非対応 |
| リージョン | すべてのリージョン | 中国リージョン・GovCloudを除く |
| 適したケース | 保存コストが月額コストの約50%以下 | 保存コストが約50%以上、更新・参照より保管が中心 |

判断基準は単純です。月額コストで保存が半分を超え、更新・参照の頻度が低ければStandard-IAが勝ちます。アプリケーションログ、古い注文履歴、過去シーズンのデータが典型です。更新の多い運用テーブルにIAを適用すると、スループットコスト25%増が保存の節約を打ち消します。1つのシングルテーブルにホットとコールドを混在させるとIAの利点を生かしにくいという点も、公式ドキュメントが挙げるシングルテーブルの短所です。コスト最適化全体は、[AWS VPCネットワーキングとコスト最適化](/ja/posts/aws-vpc-nat-gateway-privatelink-networking-design/)のようにサービスごとのトラフィック経路と併せて見るのがよいです。

## 5. トランザクションと条件付き書き込み — ACIDが有効な境界

### 5.1 条件付き書き込みの基本

条件付き書き込みは、DynamoDBで整合性を守る最も安価な道具です。`PutItem`・`UpdateItem`・`DeleteItem`に`ConditionExpression`を付けると条件が真のときだけ書き込みが実行され、偽なら`ConditionalCheckFailedException`（HTTP 400）になります。この失敗は`ConditionalCheckFailedRequests`指標に計上されますが、`UserErrors`には含まれません。

- **挿入専用（insert-only）**：`attribute_not_exists(PK)`で同じキーを2回作れないようにします。決済リクエストやWebhook処理の最初の防御線です。
- **楽観的ロック**：アイテムに`version`属性を置き、`SET version = version + :one ... ConditionExpression: version = :expected`で更新します。同じアイテムを同時に更新した2つのリクエストのうち遅いほうが失敗して再試行します。読み取り・修正・書き込みの競合には、DynamoDBでは分散ロック（[分散ロック設計](/ja/posts/distributed-lock-design/)）よりこのパターンのほうがコストも遅延も有利です。
- **条件失敗の理由確認**：トランザクションでは`CancellationReasons`にアイテムごとの理由が返り、通常の`ConditionalCheckFailedException`で失敗したアイテムの直前の値を見るには`ReturnValuesOnConditionCheckFailure = ALL_OLD`を指定します。

以下は注文作成時に同じ注文IDを2度作れないようにする`PutItem`リクエストです。

```json
{
  "TableName": "AppTable",
  "Item": {
    "PK": { "S": "ORDER#o1" },
    "SK": { "S": "META" },
    "entity": { "S": "Order" },
    "status": { "S": "CREATED" },
    "version": { "N": "1" },
    "total": { "N": "59000" }
  },
  "ConditionExpression": "attribute_not_exists(PK)",
  "ReturnValuesOnConditionCheckFailure": "ALL_OLD"
}
```

### 5.2 TransactWriteItems・TransactGetItemsのルール

DynamoDBのトランザクションは`TransactWriteItems`（最大100個の`Put`・`Update`・`Delete`・`ConditionCheck`）と`TransactGetItems`（最大100個の`Get`）で構成されます。公式ドキュメントの制約は次のとおりです。

| 項目 | ルール |
|---|---|
| アイテム数 | トランザクションあたり最大**100個**の異なるアイテム |
| リクエストサイズ | 最大**4 MB**。条件失敗時に失敗したアイテムの保存サイズ合計も4MBを超えると、`TransactionCanceledException`ではなく`ValidationException` |
| 同じアイテムの重複 | 同じトランザクションで同じアイテムに2つのアクションは不可（`ConditionCheck`＋`Update`不可） |
| 範囲 | 同じAWSアカウント・同じリージョンのテーブルのみ。リージョンをまたぐトランザクション不可 |
| インデックス | トランザクションでインデックスを対象にできない |
| 分離レベル | トランザクション間、およびトランザクションと単一の`PutItem`・`UpdateItem`・`DeleteItem`・`GetItem`の間は直列化可能（serializable）。`BatchGetItem`・`Query`・`Scan`とはread-committed |
| 競合 | 他のトランザクションと競合すると`TransactionCanceledException`＋`CancellationReasons`。通常の書き込みが進行中のトランザクションと競合すると`TransactionConflictException`。`TransactionConflict`指標が増加 |
| 再試行 | SDKは`TransactionCanceledException`を自動再試行しない。`TransactionInProgressException`は既定で再試行 |
| 容量 | 各アイテムに準備・コミットの2回の読み書き → **2倍消費**。条件失敗でキャンセルされたトランザクションも試行分を消費 |
| 冪等性 | `ClientRequestToken`はリクエスト完了後**10分**まで有効。10分後は同じトークンも新しいリクエストとして扱う。窓の中で別パラメータで同じトークンを使うと`IdempotentParameterMismatch` |
| Streams | 同じトランザクションのレコードが別々の時刻に届き、他のトランザクションと混ざることがある。消費者が原子性を仮定してはいけない |
| バックアップ・エクスポート | 伝播中に取得するとトランザクションの一部しか含まれないことがある |
| DAX | 対応。`TransactWriteItems`はDAXを通り、応答後にキャッシュを埋める`TransactGetItems`が追加のRCUを消費 |

```json
{
  "TransactItems": [
    {
      "Update": {
        "TableName": "AppTable",
        "Key": {
          "PK": { "S": "ORDER#o1" },
          "SK": { "S": "META" }
        },
        "UpdateExpression": "SET #s = :paid, version = version + :one",
        "ConditionExpression": "version = :expected AND #s = :created",
        "ExpressionAttributeNames": { "#s": "status" },
        "ExpressionAttributeValues": {
          ":paid": { "S": "PAID" },
          ":created": { "S": "CREATED" },
          ":one": { "N": "1" },
          ":expected": { "N": "1" }
        }
      }
    },
    {
      "Put": {
        "TableName": "AppTable",
        "Item": {
          "PK": { "S": "ORDER#o1" },
          "SK": { "S": "PAYMENT#v1" },
          "status": { "S": "APPROVED" },
          "amount": { "N": "59000" }
        },
        "ConditionExpression": "attribute_not_exists(SK)"
      }
    },
    {
      "ConditionCheck": {
        "TableName": "AppTable",
        "Key": {
          "PK": { "S": "ORDER#o1" },
          "SK": { "S": "STOCK#p1" }
        },
        "ConditionExpression": "available >= :qty",
        "ExpressionAttributeValues": { ":qty": { "N": "1" } }
      }
    }
  ],
  "ClientRequestToken": "pay-order-o1-20261230"
}
```

同じ処理をAWS SDK for Java 2.xで書くと次のようになります。`ClientRequestToken`を渡し、`TransactionCanceledException`で`CancellationReasons`を自分で分岐する部分が要点です。

```java
import java.util.List;
import java.util.Map;
import software.amazon.awssdk.services.dynamodb.DynamoDbClient;
import software.amazon.awssdk.services.dynamodb.model.AttributeValue;
import software.amazon.awssdk.services.dynamodb.model.Put;
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem;
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest;
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException;
import software.amazon.awssdk.services.dynamodb.model.Update;

public class OrderPayment {
  private final DynamoDbClient ddb = DynamoDbClient.create();

  public void markPaid(String orderId, int expectedVersion) {
    var orderKey = Map.of(
        "PK", AttributeValue.fromS("ORDER#" + orderId),
        "SK", AttributeValue.fromS("META"));

    var updateOrder = TransactWriteItem.builder().update(Update.builder()
        .tableName("AppTable")
        .key(orderKey)
        .updateExpression("SET #s = :paid, version = version + :one")
        .conditionExpression("version = :expected AND #s = :created")
        .expressionAttributeNames(Map.of("#s", "status"))
        .expressionAttributeValues(Map.of(
            ":paid", AttributeValue.fromS("PAID"),
            ":created", AttributeValue.fromS("CREATED"),
            ":one", AttributeValue.fromN("1"),
            ":expected", AttributeValue.fromN(Integer.toString(expectedVersion))))
        .build()).build();

    var putPayment = TransactWriteItem.builder().put(Put.builder()
        .tableName("AppTable")
        .item(Map.of(
            "PK", AttributeValue.fromS("ORDER#" + orderId),
            "SK", AttributeValue.fromS("PAYMENT#v" + expectedVersion),
            "status", AttributeValue.fromS("APPROVED")))
        .conditionExpression("attribute_not_exists(SK)")
        .build()).build();

    try {
      ddb.transactWriteItems(TransactWriteItemsRequest.builder()
          .clientRequestToken("pay-" + orderId + "-" + expectedVersion)
          .transactItems(List.of(updateOrder, putPayment))
          .build());
    } catch (TransactionCanceledException e) {
      // SDKはこれを再試行しない。CancellationReasonsを確認して分岐する。
      throw new IllegalStateException("cancelled: " + e.cancellationReasons(), e);
    }
  }
}
```

### 5.3 BatchWriteItem vs TransactWriteItems

名前は似ていますが動作はまったく違います。`BatchWriteItem`は大量投入用で、`TransactWriteItems`は業務の整合性用です。

| 項目 | BatchWriteItem | TransactWriteItems |
|---|---|---|
| 原子性 | なし。一部だけ成功し、失敗分は`UnprocessedItems`で返る | all-or-nothing |
| 許可する操作 | `Put`・`Delete`のみ。`UpdateItem`不可 | `Put`・`Update`・`Delete`・`ConditionCheck` |
| 条件式 | 非対応 | アイテムごとの条件式 |
| 上限 | 25リクエスト、16 MB | 100アイテム、4 MB |
| 容量 | 通常の書き込みと同じ | 2倍 |
| 失敗処理 | `UnprocessedItems`を指数バックオフで再試行 | `TransactionCanceledException`は再試行禁止、理由を見て分岐 |
| 用途 | 大量投入、バッチのバックオフ | 注文・決済・在庫のように一緒にコミットすべき業務 |

### 5.4 Global Tablesとトランザクションの境界

トランザクションのACID保証は**書き込みを呼び出したリージョンの中でのみ**有効です。公式ドキュメントはGlobal Tablesでリージョン間のトランザクションをサポートしないと明記しています。たとえばus-east-2とus-west-2にレプリカがあるGlobal Tableでus-east-1から`TransactWriteItems`を実行すると、変更はソースリージョンでコミットされてから複製されるため、他のリージョンでは**一部だけ反映された中間状態**が見えることがあります。複数アイテムの一貫したスナップショットが必要なら`TransactGetItems`でまとめて読みます。

特にMRSC Global Tablesは**トランザクション自体をサポートしません**。`TransactWriteItems`・`TransactGetItems`を呼べず、TTLとLSIもサポートしません。MRSCを選ぶ前にこの制約を機能要件と突き合わせます。

トランザクションの外の整合性も設計に含めます。リクエスト再試行の冪等性は`ClientRequestToken`が10分しか有効でないため、それより長い窓が必要なら冪等性レコードをテーブルに残します（[冪等キー設計](/ja/posts/idempotency-key-design/)）。トランザクションのコミット後に外部システムへの通知・配信・インデックス処理が必要なら、Streamsをイベントソースにして[Transactional Outboxパターン](/ja/posts/transactional-outbox-pattern/)でまとめます。

## 6. TTL・Streams・Global Tables・運用 — 自動削除、レプリケーション、モニタリング、チェックリスト12項目

### 6.1 TTLのルールと落とし穴

**TTL（Time to Live）**はアイテムに失効時刻を置き、寿命が過ぎたデータを自動で削除する機能です。

- 失効時刻の属性は**Number型のUnix epoch秒**である必要があります。文字列や他の型ならTTLはそのアイテムを無視します。
- 失効したアイテムは通常**数日以内**（APIリファレンスは通常2日以内）に非同期で削除され、この削除は**WCUを消費しません**。ただし即時に消えるわけではありません。
- 失効時刻を過ぎてもまだ削除されていないアイテムは、`GetItem`・`Query`・`Scan`に**そのまま返ります**。結果から除くには`FilterExpression`で`ttl > now`を付けます。`FilterExpression`は読み取り後に適用されるため、RCUは絞り込む前の量で課金されます。
- 削除待ちの失効アイテムも更新できます。TTL属性を未来に変えるか削除すれば、そのアイテムはもう失効対象ではありません。
- TTLを有効・無効にする`UpdateTimeToLive`は**テーブルあたり1時間に1回**です。有効化が完全に反映されるまで約1時間かかり、その間に同じテーブルへ再度呼び出すか、TTLがすでに有効なテーブルへ別の属性名で有効化しようとしても`ValidationException`になります。「すでに有効」というエラーは設定済みの確認として扱います。
- TTLを無効にすると約30分間は削除が続くことがあり、バックアップから復元したテーブルはTTLを設定し直す必要があります。属性名は大文字小文字を区別します。
- **MRSC Global TablesはTTLをサポートしません。** MREC Global TableでTTL削除が起きると、元リージョンの削除はWCUを使いませんが、複製された削除は他のレプリカリージョンでrWCU（プロビジョニング）またはrWRU（オンデマンド）として課金されます。

TTL削除をStreamsで受け取ってアーカイブや精算に使うパターンも一般的です。TTL削除のレコードはユーザー削除と区別できるよう、`userIdentity.type = "Service"`、`userIdentity.principalId = "dynamodb.amazonaws.com"`が設定されます。ただしGlobal TableではTTLが実行されたリージョンのレコードにだけ`userIdentity`が付き、複製された他のリージョンではこのフィールドで識別できません。Lambdaのイベントソースマッピングに付けるフィルターは次のとおりです。

```json
{
  "Filters": [
    {
      "Pattern": "{\"userIdentity\":{\"type\":[\"Service\"],\"principalId\":[\"dynamodb.amazonaws.com\"]}}"
    }
  ]
}
```

Streams自体の保持期間は**24時間**で、レコードはアイテム単位で順序が保証されます。Lambdaは既定で開いているシャードごとに1つの関数インスタンスが順番に処理し、`ParallelizationFactor`（最大10）で並列度を上げても同じアイテムの順序は保たれます。公式ドキュメントは、Global Tableではシャードあたり同時に読むリーダーを1つに制限するよう勧めています。

### 6.2 Global Tables — MREC vs MRSC

Global Tablesの現在のバージョンは`2019.11.21 (Current)`で、99.999%の可用性SLAを提供するマルチリージョンのアクティブ-アクティブ複製です。整合性モードは**MREC（マルチリージョン結果整合）**と**MRSC（マルチリージョン強い整合性）**の2つで、既定はMRECです。1つのGlobal Tableに異なるモードのレプリカを混ぜることはできず、モードをその場で変えることもできません。別のモードへ移るにはレプリカを単一リージョンテーブルへ戻してから新しく作ります。

| 項目 | MREC | MRSC |
|---|---|---|
| 複製方式 | 非同期、バックグラウンド | 各アイテムの変更を**他の1リージョンへ同期複製**してから書き込み成功を返す |
| 競合解決 | last-writer-wins | 同じアイテムを同時更新すると`ReplicatedWriteConflictException`、再試行 |
| 読み取り整合性 | 他のリージョンの読み取りは結果整合 | 既定は結果整合、`ConsistentRead=true`で強い整合性。条件式も最新バージョンで評価 |
| RPO | 0より大きい | 承認済み書き込みで**RPO 0** |
| 参加リージョン | 2つ以上、リージョン制約なし | **ちょうど3つ**（レプリカ3つ、またはレプリカ2つ＋Witness）。2026年9月時点で15リージョンから選択 |
| 遅延 | 書き込み・強い読み取りの遅延が低い | リージョン間通信の分だけ書き込み・強い読み取りの遅延が増える |
| TTL | 対応（複製削除はrWCU/rWRU課金） | **非対応** |
| トランザクション | リージョン内のみ、リージョン間は不可 | **非対応** |
| LSI | 対応（複製書き込み単位を消費） | 非対応 |
| GSI | 対応 | 対応（読み取りは結果整合） |
| Streams | 複製に使用 | 複製に使用しない。有効にすると同じアイテムの更新順序はレプリカ間で一致 |
| `ReplicationLatency`指標 | 発行 | 発行しない |
| 可用性の挙動 | 複製遅延分の鮮度差 | 他の参加リージョン（レプリカまたはWitness）1つと通信できる間だけ書き込み・強い読み取りが可能。それ以外は結果整合読み取りのみ |
| アカウント | 同一アカウント / マルチアカウント（MREC） | 同一アカウントのみ |
| Witnessのコスト | – | WitnessはrWCU・保存・複製転送の料金なし |

MRSCの対応リージョンは2026年9月23日に15へ拡大しました：us-east-1、us-east-2、us-west-2、ca-central-1、eu-west-1、eu-west-2、eu-west-3、eu-central-1、eu-north-1、eu-south-2、ap-northeast-1（東京）、ap-northeast-2（ソウル）、ap-northeast-3（大阪）、ap-south-1（ムンバイ）、ap-southeast-1（シンガポール）。このうち**任意の3つ**を選べ、大陸をまたぐ組み合わせも可能です。Witnessリージョンはアカウントにテーブルとして現れず、`DescribeTable`の`GlobalTableWitnesses`・`ReplicaStatus`で状態を確認します。

レプリカ3つでも2つ＋Witnessでも、MRSCの可用性の単位は**過半数ではなく「他の参加リージョン1つ」**です。アクティブなレプリカは他の参加リージョン（レプリカまたはWitness）1つへ通信できれば書き込みと強い読み取りを続け、孤立すると結果整合読み取りだけを提供します。障害リージョンが戻ると自動で追いつき、追いつきが終わるまでそのレプリカへの書き込み・強い読み取りは再試行可能なサーバーエラーで失敗し、結果整合読み取りだけがデータを返します。リージョン分離障害を事前に試すにはAWS Fault Injection ServiceのDynamoDB Global Tablesアクションを使います。この実験中は結果整合読み取りは使えますが、課金モードやスループット変更などのテーブル設定更新はブロックされます。

単一リージョンテーブルをMRSCへ変換するのはデータがあっても可能です。元のリージョンで`UpdateTable`に`MultiRegionConsistency=STRONG`と新しいレプリカ2つ（またはレプリカ1つ＋Witness）を指定すると、DynamoDBが元のテーブルを保ったままレプリカを作りデータをコピーします。リクエストから数分で元のテーブルはMRSC水準の書き込み・強い読み取り遅延を持ち、変換完了後もその遅延が続きます。データのコピーはサイズにより数時間かかることがあり、その間も元のテーブルは非トランザクションの読み書きを続けます。新しいレプリカが`ACTIVE`になるまでフェイルオーバー先に使ってはいけません。進行中の変換は新しいレプリカが`CREATING`の間だけ中止でき、完了したMRSCにはレプリカを追加したり1つだけ削除したりできません。

価格面では、2024年11月1日からマルチリージョンの複製書き込みの料金が単一リージョンの書き込みと同じになりました。複製書き込み単位の**rWCU/rWRUは単一リージョンのWCU/WRUと同じ料金**で、Global Tableのレプリカ間を複製するためのリージョン間データ転送料金は別途かかりません。rWCU/rWRUの料金はレプリカがある**各リージョンにそれぞれ**課金されます。MRSCとMRECは複製書き込み単位の課金構造が同じで、Witnessリージョンだけが免除されます。2026年2月3日に登場した**multi-account global tables**は各レプリカを別々のアカウントとリージョンに置くモデルで、MRECのみ対応します。レプリカごとに`GlobalTableSettingsReplication`を`ENABLED`にし、リソースベースポリシーで他のアカウントの参加を許可します。`ReplicationLatency`指標も発行します。

```mermaid
flowchart TB
  A["マルチリージョン必要"] --> B{"RPO 0と<br/>強い読み取り?"}
  B -->|"いいえ"| C["MREC<br/>非同期・LWW"]
  B -->|"はい"| D{"TTL・トランザクション<br/>を使う?"}
  D -->|"はい"| E["MRSC不可<br/>単一リージョン維持"]
  D -->|"いいえ"| F["MRSC<br/>ちょうど3リージョン"]
  F --> G["レプリカ3つ、または<br/>レプリカ2つ + Witness"]
```

### 6.3 モニタリング指標と診断

DynamoDBはテーブル・GSI・Global Tableの指標をCloudWatchへ送ります。次の指標は1分単位で集計されます：`ConditionalCheckFailedRequests`、`ConsumedReadCapacityUnits`、`ConsumedWriteCapacityUnits`、`ReadThrottleEvents`、`WriteThrottleEvents`、`ThrottledRequests`、`TransactionConflict`、`SystemErrors`、`UserErrors`、`SuccessfulRequestLatency`、`TimeToLiveDeletedItemCount`など。

| 指標 | 意味と注意点 |
|---|---|
| 消費容量 | `ConsumedReadCapacityUnits`・`ConsumedWriteCapacityUnits`は実際に消費した容量。`TableName`ディメンションにGSIは含まれないので、GSIは`GlobalSecondaryIndexName`で別に見る。書き込みの`Source`で`Customer`と`GlobalTable`（複製書き込み）を区別する |
| スロットルされたリクエスト | `ThrottledRequests`はスロットルされたリクエスト数。`ThrottlingReason`で`KeyRangeThroughputExceeded`（パーティション）、プロビジョニング上限、オンデマンド上限を区別する |
| 上限イベント | `ReadThrottleEvents`・`WriteThrottleEvents`は容量上限に当たったイベント。パーティション単位は`ReadKeyRangeThroughputThrottleEvents`・`WriteKeyRangeThroughputThrottleEvents`、オンデマンド上限は`ReadMaxOnDemandThroughputThrottleEvents`、アカウント上限は`ReadAccountLimitThrottleEvents` |
| 条件失敗 | `ConditionalCheckFailedRequests`は条件式が偽だった書き込み数。HTTP 400だが`UserErrors`には入らないので、正常な流れ（重複リクエストの遮断）かエラーかを区別する |
| トランザクション競合 | `TransactionConflict`はトランザクション競合で失敗したアイテム単位のリクエスト数。増えるなら同じアイテムを同時に触るホットキーやトランザクションの範囲を絞る |
| 複製遅延 | `ReplicationLatency`は他のリージョンのレプリカへ届くまでの遅延。MREC・multi-accountで発行され、**MRSCは発行しない** |
| オンラインインデックス | `OnlineIndexPercentageProgress`・`OnlineIndexThrottleEvents`はGSI作成バックフィルの進捗とスロットル。既存テーブルにインデックスを追加したときのみ出る |
| TTL削除 | `TimeToLiveDeletedItemCount`はTTLで削除されたアイテム数。TTLが実際に動いているかの確認に使う |
| KDS複製 | `AgeOfOldestUnreplicatedRecord`・`FailedToReplicateRecordCount`はKinesis Data Streams複製の遅延と失敗。KDSストリーミングを使うときに見る |
| 障害注入 | `FaultInjectionServiceInducedErrors`はAWS FIS実験で誘発されたエラー。障害試験中の正常なエラーと区別する |

診断は「どの上限に当たったか」を絞る順番が速いです。（1）`ThrottledRequests`と`ThrottlingReason`で種類を確認し、（2）パーティション単位なら2章のホットパーティション対策、プロビジョニング上限なら容量増設・Auto Scaling、オンデマンド上限なら`OnDemandMaxReadRequestUnits`・`WriteRequestUnits`の設定を見ます。（3）条件失敗やトランザクション競合はエラー率ではなく正常な流れのこともあるので、呼び出し側の再試行方針と一緒に見ます。（4）Global Tableは`ReplicationLatency`と`PendingReplicationCount`で複製状態を見ます（MRSCは`ReplicationLatency`がないため、リクエスト遅延と`FaultInjectionServiceInducedErrors`を併せて見ます）。

### 6.4 アンチパターンと代替策

| アンチパターン | 症状 | 代替策 |
|---|---|---|
| 一覧取得に`Scan`＋`FilterExpression` | テーブル全体を読んで絞るためRCUが急増 | アクセスパターンに合うGSI・複合キーで`Query` |
| 時刻順・単調増加SKに書き込み集中 | 1,000 WCUのパーティション上限、Split for Heatも無力 | Write Sharding、ランダム接尾辞、シャードカウンター |
| エンティティごとにGSIを作る | 20個のクォータを圧迫し書き込みコストが倍増 | スパースインデックス＋GSIオーバーローディング |
| LSIの使用 | 10GBのアイテムコレクション制限、分割阻害、MRSC非対応 | 同じパーティションキーのGSIへ置き換え |
| `ALL`プロジェクションの乱用 | インデックスの保存・書き込みコストが大きい | `KEYS_ONLY`/`INCLUDE`で必要な属性だけ |
| トランザクションを大きくまとめる | 2倍の容量・競合・4MB超過 | 一緒にコミットすべきアイテムだけにし、他は分ける |
| `BatchWriteItem`で整合性を期待 | 部分成功・条件式なし | 業務整合性は`TransactWriteItems`、大量は`BatchWriteItem`＋`UnprocessedItems`再試行 |
| TTLを即時削除と仮定 | 失効アイテムが読み取りに残る | `FilterExpression`で`ttl > now`、数日の遅延を許容 |
| 400KBに近いアイテム | 1回の読み取りで数十RCU | 大きな属性を分割、S3へ退避 |
| プロビジョニングを大きく上げて下げる | パーティションが統合されず非効率が残る | 想定値から適正に開始しAuto Scaling |
| MRECにトランザクション整合性を期待 | 他のリージョンで部分反映を観測 | リージョン間トランザクション不可を前提に、`TransactGetItems`でスナップショット |
| MRSCをTTL・トランザクションと一緒に設計 | 未対応機能で作り直し | 6.2の比較表で事前確認 |

### 6.5 実務チェックリスト12項目

| # | 確認項目 |
|---|---|
| 1 | アクセスパターンを先に書き、その質問ごとに1回の読み取りで答えられるPK・SKを決めたか |
| 2 | パーティションキーのカーディナリティと、最大のパーティション書き込み（1,000 WCU/秒）を計算したか |
| 3 | 単調増加するソートキーに書き込みが集中していないか。集中するならWrite Shardingを適用したか |
| 4 | LSIを使わず、アイテムコレクション10GBの制限とSplit for Heatの阻害を避けたか |
| 5 | GSIはオーバーローディングとスパースインデックスで最小化し、既定クォータ20個以内か |
| 6 | GSIの書き込み容量がベーステーブル以上で、GSI書き込みスロットルのベースへのバックプレッシャーを監視しているか |
| 7 | プロジェクションを`KEYS_ONLY`/`INCLUDE`に絞り、非キー属性の合計100個の上限を守ったか |
| 8 | キャパシティモード（オンデマンド既定、プロビジョニングの要否）と切替上限（24時間4回）を考慮したか |
| 9 | ピークイベントはWarm Throughputでウォームし、1回限りのコスト（リージョン別・レプリカ別）を見積もったか |
| 10 | コールドデータの分離とStandard-IA適用（30日2回の切替、予約容量非対応）を検討したか |
| 11 | トランザクションの100アイテム・4MB・2倍消費・同じアイテムの重複不可を守り、`ClientRequestToken`と`CancellationReasons`の分岐を入れたか |
| 12 | TTL失効のフィルター、TTL削除の識別（`userIdentity`）、Streamsの24時間保持、監視指標とアラームを用意したか |

### 6.6 まとめ

DynamoDBのシングルテーブル設計の要点は「テーブル1つ」ではなく、**アクセスパターン → キー → パーティション分散 → インデックス → コスト**の順番を守ることです。パーティションあたり1,000 WCUとSplit for Heatの限界を知ってキーを選べば、ホットパーティションは設計段階でほとんど除けます。GSIはオーバーローディングとスパースインデックスで減らし、キャパシティモードはオンデマンドを既定に、ウォームとテーブルクラスでコストを整えます。整合性が必要な場所には条件付き書き込みとトランザクションを使い、2倍容量・4MB・リージョン境界を前提にします。マルチリージョンが必要なら、MRECとMRSCの機能差（MRSCはTTL・トランザクション・LSI非対応、ちょうど3リージョン）をまず表で確認します。この順番を守れば、DynamoDBは「速いキーバリューストア」ではなく、コストと遅延を予測できる運用データベースとして使えます。
