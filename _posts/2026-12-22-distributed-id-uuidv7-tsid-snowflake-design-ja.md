---
layout: post
title: "分散 ID 設計の実践 — UUID v4 の B-Tree 断片化から UUID v7、TSID、Snowflake、PostgreSQL 18 まで"
summary: "UUID v4 の B-Tree 断片化から RFC 9562 UUID v7 のビット構造と単調増加、TSID・Snowflake の時計とワーカー ID の落とし穴、PostgreSQL 18・19 の uuidv7() と MySQL BINARY(16)、Hibernate 7.4 の実践までまとめます。"
image: /img/og/distributed-id-uuidv7-tsid-snowflake-design-ja.png
image_alt: "分散 ID 設計の実践 — UUID v4 の B-Tree 断片化から UUID v7、TSID、Snowflake、PostgreSQL 18 まで"
category: 開発
lang: ja
ref: distributed-id-uuidv7-tsid-snowflake-design
permalink: /ja/posts/distributed-id-uuidv7-tsid-snowflake-design/
---

<dl class="facts">
  <div><dt>UUID v7</dt><dd>RFC 9562</dd></div>
  <div><dt>TSID</dt><dd>64<small>bit</small></dd></div>
  <div><dt>PostgreSQL</dt><dd>18+</dd></div>
  <div><dt>Hibernate</dt><dd>7.4</dd></div>
</dl>

テーブルの主キー（PK）を何にするかは、スキーマ設計の最初に一度決めて、その後ほとんど触らない判断です。ところがその判断は、書き込み性能、インデックスの大きさ、パーティショニング、外部 API の安全性、そしてサービス間のデータ統合まで、十年以上ついて回ります。単一のデータベースで `AUTO_INCREMENT` や `BIGSERIAL` だけを使っていた頃は、ほとんど問題ありませんでした。今は別々のサービスやリージョンで行を作り、イベントを Kafka や Webhook でやり取りし、Kubernetes で Pod が頻繁に入れ替わります。ID を「DB が付けてくれる番号」のままにすると、この環境ではボトルネックや衝突がすぐに表面化します。

2026 年 12 月時点では、選択肢はかなり整理されました。RFC 9562（2024 年 5 月）が UUID v7 を標準として定義し、PostgreSQL 18（2025-09-25）はネイティブの `uuidv7()` を導入し、19（2026-11-19）は `uuid` と `bytea` のキャスト、順序を保つ `base32hex` エンコードを加えました。Java では Hibernate ORM 7.4.18.Final（2026-12-07、Spring Boot 4.2.1 が管理）が `UuidGenerator.Style.VERSION_7` を提供し、64 ビット整数が必要なら TSID と Snowflake は今も有力な選択肢です。この記事では、その選択肢を **なぜ** 選び **どこで** 壊れるのか、実際の設定とコードを交えて六つの部分にまとめます。

1. DB の PK・ID 選択が性能と運用を左右する理由 — AUTO_INCREMENT の限界、UUID v4 の B-Tree 断片化、比較表
2. RFC 9562 UUID v7 — ビット構造と同一ミリ秒内の単調増加 3 手法、セキュリティとプライバシー
3. Snowflake と TSID — 64 ビット整数 ID の時計逆行・ワーカー ID の落とし穴、ULID との比較
4. PostgreSQL 18・19 の `uuidv7()` と MySQL 保存戦略 — `BINARY(16)`、`UUID_TO_BIN`、パーティショニング
5. Java・Spring Boot・Hibernate 7 の実践 — `VERSION_7`、uuid-creator、TSID、JSON シリアライズ、`Persistable` の落とし穴
6. 選択の意思決定ガイド、マイグレーション、運用チェックリスト

値を生成したり貼り付けて解析したりしたい場合は、サイトの [UUID v7 生成ツール](/ja/online/uuid-v7/) と [TSID 生成ツール](/ja/online/tsid/) を使えます。どちらも計算はブラウザ内だけで完結し、入力をサーバーには送りません。

## 1. DB の PK・ID 選択がなぜ性能・運用を左右するか

### 1.1 `AUTO_INCREMENT`・`BIGSERIAL` の限界

連番の整数 PK は、今も多くのワークロードで最良の選択です。8 バイトと小さく、値が単調増加するので B-Tree への挿入は右端だけで起こり、人間にも読みやすい。問題は、この値が **ひとつのデータベースのシーケンス**であるという前提にあります。

- **分散環境での単一ボトルネック**: シーケンスは 1 つの DB インスタンスが持ちます。複数のサービスが同じ番号体系を使うには、中央 DB や専用の ID サービスへ毎回問い合わせる必要があり、その往復が書き込み経路に入ります。シーケンスキャッシュ（`CACHE`）や Hi/Lo のブロック割り当てで往復は減らせますが、今度は「ブロックを持つ参加者の一覧」という運用状態が増え、再起動のたびに番号の穴ができます。
- **複数 DB・シャードの統合衝突**: 別々の DB がそれぞれ `BIGSERIAL` を使うと同じ番号が両方に生まれます。後でデータを統合したり分析ストアへ集めたりするとき、PK 衝突を避けるにはオフセットを手で分けたり（シャード ID を上位ビットに押し込んだり）、別のマッピングテーブルを持ったりする必要があります。
- **順番・規模の露出と IDOR**: URL に `/orders/1001` が見えると、システムの規模と生成順がわかり、次の値（`1002`）を推測してアクセスを試せます。**IDOR（不適切な直接オブジェクト参照）**はまさにこの点から始まります。認可チェックがなければ、番号を一つ変えるだけで他人の注文を開けてしまいます。PK を隠すことが認可の代わりにはなりませんが、連番は推測と一括列挙をあまりに容易にします。
- **トランザクションのロールバックやキャッシュによる穴**: シーケンスはトランザクションと無関係に消費されます。`CACHE 100` を使って再起動すれば 100 個がまとめて飛び、失敗した insert も番号を使います。「番号が件数」という前提が崩れます。

まとめると、単一 DB・単一サービス・外部に露出しない内部 ID なら、`BIGINT` シーケンスが最も単純で優れています。その前提が一つでも崩れるなら、他の候補を見るべきです。

### 1.2 ランダムな `UUID v4` の B-Tree 断片化

UUID v4 は 122 ビットがすべて乱数です。どのノードで作っても衝突は事実上なく、生成時刻や順序もわかりません。その代わり **整列性がまったくありません**。新しい行のキーがインデックス全体にランダムに散らばり、これが B-Tree に次のコストを生みます。

**MySQL InnoDB — クラスタードインデックスがテーブルそのもの**

InnoDB は PK の順に列を **クラスタードインデックス**（B+Tree）へ格納し、セカンダリインデックスのリーフには PK 値も一緒に保存します。ランダムな PK で挿入すると:

- 毎回インデックスの任意のリーフページに入り、ページが埋まると **ページ分割（page split）** が起きます。分割された 2 ページはおよそ半分ずつ埋まり、その空きはその後ほとんど埋まりません。同じ行数でもページ数が増えてテーブルファイルが大きくなり、バッファプールに載せるページが増えてキャッシュミスが増えます。
- 挿入のたびに任意のリーフページを読み書きするので **書き込み増幅** が大きくなり、セカンダリインデックスも同じ順序でランダムに挿入されます。セカンダリインデックスごとに 16 バイトの PK が複製されるので、PK が 8 バイト整数のときよりどのインデックスも大きくなります。
- 連番 PK なら挿入は右端のページだけで起き、ページ分割も右端だけで、ページの充填率はずっと高くなります。この差は大量 insert のベンチマークで、テーブルサイズがほぼ倍まで開く例としてよく見られます。

**PostgreSQL — ヒープは無順だがインデックスには順序がある**

PostgreSQL はテーブル（ヒープ）に行を物理順なしで追記するので、テーブル自体のページ分割は InnoDB より小さな問題です。しかし PK 制約が作る一意な B-Tree インデックスのリーフにはランダムなキーが入るため、インデックスのページ分割とキャッシュミスは同様に起きます。さらに:

- ランダムな位置のインデックスページを更新すると **WAL の量** が増え、チェックポイント直後の初回更新にはページ全体を記録する **full page writes** が付いて WAL はさらに大きくなります。
- 頻繁なランダム更新とページ分割はインデックスの肥大化を生み、`REINDEX` や `VACUUM` で回収すべき領域を残します。
- `uuid` キーは 16 バイトで `bigint` の 8 バイトの 2 倍なので、すべての B-Tree インデックスエントリがその分大きくなり、範囲スキャンやページ分割の比較・整列コストも増えます。

裏を返せば、**PK での用途が常に 1 行の取得（`WHERE id = ?`）だけで、書き込み量が少なければ** UUID v4 でも十分です。問題は時間範囲の検索、新しい順の並び替え、大量書き込み、インデックスサイズの維持です。この記事の残りは、その問題を解くための方法です。

### 1.3 分散 ID に本当に必要なもの

候補を比べる前に、要件を整理しておきましょう。

| 要件 | 意味 | 壊れたとき |
|---|---|---|
| グローバル一意性 | 調停なしで複数ノード・リージョンで作った ID が重ならない | PK 衝突、データ損失 |
| 時間順序性（k-sorted） | 生成時刻の順と保存順がほぼ一致する | インデックス断片化、新しい順の並び替えコスト |
| 保存サイズ | 8〜16 バイト、インデックスに複製されても軽い | テーブル・インデックスの肥大化 |
| 推測困難性 | 外に見えても次の値や規模がわかりにくい | 列挙・IDOR の試行 |
| 運用可能性 | 時計がずれても重複・逆順なしで失敗する | データ整合性の崩壊 |

最後の行が最も忘れられがちです。UUID v7 も Snowflake も **時計に依存**するので、時計が戻ったときや同一ミリ秒に発行が集中したときの挙動を必ず設計しなければなりません。そして「すべてを満たす ID」は存在しないので、実際には **内部 PK と外部公開 ID を分ける** パターンがよく使われます。たとえば結合と外部キーには 8 バイトの `BIGINT`（または TSID）を使い、API のレスポンスと URL には推測できない公開 ID（`public_id uuid`）を別に持つのです。このパターンなら、内部の整列性・サイズと外部への非露出を別々に最適化できます。

### 1.4 候補の比較

| 候補 | サイズ | 時間順序 | 一意性の確保 | 主な落とし穴 |
|---|---|---|---|---|
| `BIGINT` IDENTITY / BIGSERIAL | 8 バイト | あり | DB シーケンス（中央） | 単一 DB のボトルネック、シャード・複数 DB の衝突、順番の露出 |
| UUID v4 | 16 バイト | なし | 乱数 122 ビット | B-Tree 断片化、インデックス肥大化、時間順に並べられない |
| UUID v7 | 16 バイト | あり（ms） | 乱数＋任意のカウンター | 時刻の露出、同一 ms の順序は実装次第 |
| ULID | 16 バイト（26 文字） | あり（ms） | 乱数 80 ビット | RFC 標準ではない、DB のネイティブ型・関数が弱い |
| TSID | 8 バイト（13 文字） | あり（ms） | ノード ID＋カウンター | 2020 年エポック、ノード ID の割り当て運用 |
| Snowflake | 8 バイト | あり（ms） | ワーカー ID＋シーケンス | 時計逆行、ワーカー ID の割り当て・オートスケールの罠 |
| DB Hi/Lo・シーケンスキャッシュ | 8 バイト | あり | DB ブロック・中央協調 | DB 依存、参加者管理、順番の露出 |

比較表はおおよその性格を示しますが、実際の選択は DB の種類、発行量、外部露出の有無で大きく変わります。6 章でフローチャートにまとめます。インデックス設計の一般論は [PostgreSQL インデックス設計の実践](/ja/posts/postgresql-index-design/)、整列キーをカーソルに使う方法は [カーソルベースページネーションの実践設計](/ja/posts/cursor-pagination-design/) でさらに扱っています。

## 2. RFC 9562 UUID v7 のビット構造と単調増加の設計

### 2.1 RFC 9562 — 2024 年の UUID 再整備

RFC 9562（2024 年 5 月、Standards Track）は RFC 4122 を置き換え、UUID v6・v7・v8 を新たに定義しました。v1・v6 はグレゴリオ暦 100 ナノ秒のタイムスタンプで扱いにくく、v4 は時間順に並びません。v7 は **Unix エポック基準のミリ秒タイムスタンプ 48 ビットを先頭**に置き、残りを乱数と任意のカウンターで埋めることで、バイト順の比較がそのまま時間順になるようにしました。

Java で一つ押さえておく点: JDK の `java.util.UUID` はバージョン 7 の生成器を提供しません。`randomUUID()`（v4）、`nameUUIDFromBytes()`（v3）、`fromString()` だけです。v7 が必要ならライブラリか DB 関数を使います（5 章）。

### 2.2 ビット構造

RFC 9562 §5.7 の UUIDv7 のフィールド配置は次のとおりです。

```mermaid
flowchart TD
  A["unix_ts_ms 48 ビット<br/>Unix エポックからのミリ秒"] --> B["ver 4 ビット<br/>0111 = 7"]
  B --> C["rand_a 12 ビット<br/>乱数・サブミリ秒・カウンター"]
  C --> D["var 2 ビット<br/>10 = RFC 9562 バリアント"]
  D --> E["rand_b 62 ビット<br/>乱数または単調カウンター"]
  E --> F["合計 128 ビット<br/>48 ビット ms は約 10889 年まで表現"]
```

文字列の UUID では、ハイフンを除いた 13 文字目の 16 進数がバージョン（`7`）、17 文字目がバリアント（`8`・`9`・`a`・`b`）です。たとえば PostgreSQL 文書の例 `019535d9-3df7-79fb-b466-fa907fa17f9e` は:

- 先頭 12 桁 `019535d93df7`（16 進）= `1740365184503` ms → **2025-02-24 02:46:24.503 UTC**
- 13 文字目 `7` = バージョン 7
- 17 文字目 `b` = バリアント `10xx`

48 ビットのミリ秒は `2^48` ms ≈ 8,919 年で、1970 年から約 10889 年まで表現できます。ただしこれはあくまで **タイムスタンプ** であり、ミリ秒精度だけでは同じミリ秒に作った UUID の順序を保証しません。1 ミリ秒に 1,000 個を超えて作ると、先頭 48 ビットがすべて同じになります。

### 2.3 同一ミリ秒内の単調増加 — RFC 9562 §6.2 の 3 手法

RFC 9562 は、バージョン・バリアントを除く 74 ビットを三つの方法で埋め、同じミリ秒内でも値が大きくなるようにできると説明しています。必要に応じて選び、組み合わせることもできます。

```mermaid
flowchart TD
  A["UUID v7 生成リクエスト"] --> B{"前回の UUID と同じミリ秒か"}
  B -->|"いいえ"| C["新しいタイムスタンプと新しいシードで初期化"]
  B -->|"はい"| D["同一 ms 内の単調増加を保証"]
  D --> E["Method 1: rand_a 12 ビット<br/>固定カウンター<br/>最上位 0 はラップ防止"]
  D --> F["Method 2: rand_b 62 ビット<br/>ランダムシードカウンター<br/>乱数整数ずつ加算"]
  D --> G["Method 3: rand_a 12 ビットに<br/>1/4096 ms の時刻分数を保存"]
  E --> H{"カウンターのロールオーバー"}
  F --> H
  H -->|"はい"| I["次の ms まで待つか<br/>タイムスタンプを進めて<br/>再初期化"]
```

**Method 1 — 固定ビット長の専用カウンター（Fixed Bit-Length Dedicated Counter）**

`rand_a` の 12 ビット（必要なら `rand_b` の左側まで拡張）をカウンターにします。タイムスタンプが同じならカウンターを 1 ずつ増やし、新しいミリ秒になったら乱数で再シードします。このとき **最上位ビットを 0 にしてロールオーバーガード** にするのが一般的です。実質 11 ビットのカウンターとなり、同じミリ秒で 2,048 個まで順序を保証し、それ以上必要なら `rand_b` の先頭ビットをカウンターに足します。RFC はカウンター長をふつう 12 ビット以上 42 ビット以下と勧めています。カウンターがあふれたら、RFC は **カウンターを凍結して次のタイムスタンプを待つ** か、タイムスタンプを 1ms 以上進めてカウンターを再初期化するよう求めています。重複と知りながら巻き戻してはいけません。

**Method 2 — 単調ランダム（Monotonic Random）**

`rand_b` の 62 ビット全体を「ランダムシードカウンター」と見なします。新しいミリ秒ごとに 62 ビットの乱数で再シードし、同じミリ秒が繰り返されたら **0 より大きい整数だけ加えます**。1 ずつだと推測しやすいので、推測困難性が重要なシステムでは乱数増分を勧めます（例: 1〜2^32）。ロールオーバーガードは同じ原理で、左端のビットを残すか、増分の最大値を乱数領域より小さくします。

**Method 3 — 精度を上げた時計（Increased Clock Precision）**

`rand_a` の 12 ビットに、ミリ秒 **未満** の時刻を分数で入れます。現在のタイムスタンプのミリ秒未満の部分（0〜1）に 4096 を掛けて切り捨てます。RFC の例のように `.4567` ms なら `0.4567 × 4096 = 1870` → `0x74E` が `rand_a` に入ります。ナノ秒・マイクロ秒時計のあるプラットフォームでは、別のカウンターなしでも同じミリ秒内の値が時刻順に大きくなります。この方法は Method 1・2 と組み合わせることができ、その場合は時刻分数の後にカウンターが続きます。

三手法に共通して **単調エラーチェック（Monotonic Error Checking）** が重要です。今作った UUID が直前の UUID より大きいか確認し、そうでなければ時計逆行・カウンターのロールオーバー・うるう秒処理の問題として例外を出すか、少なくとも次の値が大きくなるよう直すよう RFC は勧めています。このチェックを省くと、時計が一度戻った瞬間から並び順が壊れたまま静かに動き続けます。

| 方法 | 使うビット | 利点 | 限界 |
|---|---|---|---|
| Method 1 | `rand_a` 12 ビット（+ `rand_b` 先頭） | 実装が単純、同一 ms の順序を保証 | カウンター長とロールオーバー設計、ms あたりの上限 |
| Method 2 | `rand_b` 62 ビット | カウンターが長く上限が高い | 乱数増分の検証と再シードが必要 |
| Method 3 | `rand_a` 12 ビット | 時計精度をそのまま使う、カウンター不要 | 時計分解能に依存、毎秒約 409.6 万個の上限 |

### 2.4 セキュリティとプライバシー — 時刻の露出をどう見るか

UUID v7 は先頭 48 ビットに生成時刻を持ちます。これは機能であり危険でもあります。ID を受け取った人は `uuid_extract_timestamp()` や単純なパースで **生成時刻をミリ秒まで** 知ることができ、同じ ms に複数の値があれば乱数部分の分布から発行量も推測できます。

- **タイムスタンプ自体が機微な場合**（登録時刻、決済時刻、内部イベントの発生時刻を隠したい場合）は、UUID v7 をそのまま外に出しません。公開 ID は別の乱数値（`public_id`）にするか、時刻を混ぜた値にし、内部 PK にだけ v7/TSID を使います。
- UUID v7 を **秘密トークン** として使いません。セッショントークンやパスワードリセットのリンクのように推測困難性が安全の前提となる値には 128 ビット以上の CSPRNG 乱数が必要で、v7 の先頭 48 ビットは固定された時刻なので実質的なエントロピーが減ります。
- **カウンターの増分を 1 にすると**、連続する ID の乱数部分がほとんど同じに見え、順番や発行量が露出します。外部に見える ID なら Method 2 の乱数増分か、`rand_b` 62 ビットの乱数そのものを使うほうが有利です。
- 逆に、もともと公開されている生成時刻（記事の公開時刻など）なら、時刻の露出は負担になりません。

### 2.5 Java での UUID v7 — ライブラリの選択

JDK にないのでライブラリを使います。代表的な `com.github.f4b6a3:uuid-creator` は RFC 9562 に従い、三手法をそれぞれ提供します（API とバージョンは 5.3 節）。Hibernate 7 の `@UuidGenerator(style = VERSION_7)` も Method 3 ベースの生成器を内蔵しています（5.2 節）。どちらを使うにせよ、**プロセス内の単調性** と **複数インスタンス間の一意性** を区別して理解する必要があります。UUID v7 は乱数部分が広いのでノード間の一意性は安全ですが、複数インスタンスの ID を集めて時刻順に正確に並べられるのは各インスタンス内だけです。

## 3. Snowflake と TSID — 64 ビット整数 ID の設計と運用の落とし穴

### 3.1 Snowflake の伝統的なレイアウト

Twitter が公開した Snowflake は、64 ビット符号付き整数をこう分けます。

| フィールド | ビット | 内容 |
|---|---|---|
| 符号 | 1 | 常に 0（負にならないように） |
| タイムスタンプ | 41 | カスタムエポック基準のミリ秒。Twitter のエポックは `1288834974657`（2010-11-04 01:42:54.657 UTC） |
| マシン ID | 10 | データセンター 5 ビット＋ワーカー 5 ビット、最大 1,024 台 |
| シーケンス | 12 | 同じミリ秒にノードあたり最大 4,096 個 |

41 ビットのミリ秒は `2^41` ms ≈ **69.7 年** です。ノード 1 台の理論上の上限は毎 ms 4,096 個、毎秒約 409.6 万個です。64 ビット符号付き整数はそのまま `BIGINT` に入り、8 バイトなのでインデックスへの負担が軽い。エポックをいつにするかで寿命が決まるので、サービスの寿命より余裕をもって選びます。

Snowflake の本当の難しさはビット配置ではなく **時計とワーカー ID** にあります。

### 3.2 時計逆行（Clock Skew / Rollback）

Snowflake 系の生成器は「現在時刻が直前の時刻以上である」という仮定に依存しています。ところがシステム時計は戻ることがあります。NTP がオフセットを大きいと判断して時計を一度に前後に **ステップ（step）** 調整するとき、VM をライブマイグレーションしたりスリープから復帰したりするとき、うるう秒を処理するときです。時計が 5ms 戻ると、その 5ms 区間のタイムスタンプはすでに使っているので、普通のロジックなら同じ（タイムスタンプ、ワーカー、シーケンス）の組み合わせが再び生まれ **ID の重複** になります。

```mermaid
sequenceDiagram
  participant G as ID 生成器
  participant C as システム時計 chrony
  participant M as 監視とアラート
  G->>C: 現在時刻を読む
  C-->>G: now が lastTimestamp より小さい（逆行を検知）
  alt 逆行幅が小さい（例 10ms 以下）
    G->>G: 次のミリ秒まで待って再試行
    G-->>G: 単調増加を維持
  else 逆行幅が大きい
    G->>M: ClockMovedBackwards 例外とアラート
    G-->>G: 発行を拒否（重複と逆順を防ぐ）
  end
  Note over G,C: タイムスタンプを未来に先取りしたり現在時刻に固定したりしない
```

実務での対応原則は三つです。

1. **幅が小さければ待つ。** たとえば 10ms 以下の逆行は、直前のタイムスタンプの時刻になるまで眠って再試行する方式がよく使われます。論文 *Stateless Snowflake*（arXiv:2512.11643、2025-12-12）も 10ms 以下の逆行は待機し、大きな逆行は `ClockMovedBackwardsException` で素早く失敗するよう設計しています。無制限に待つとリクエストが詰まるので、上限を設けてそれを超えたら失敗とアラートが安全です。
2. **タイムスタンプを未来に先取りしたり過去に固定したりしない。** 「一度使ったら次は必ず +1ms」と時計を進めると、再起動後や別ノードと混ざったときに現在時刻との差が開き、時計が追いつくまで発行が止まります。現在時刻にクランプすると過去のタイムスタンプが再び現れて重複します。RFC 9562 がカウンターのロールオーバーで「タイムスタンプを少し進めて再初期化」を許すのと同じ考えですが、その幅は 1ms 程度に抑えるべきです。
3. **時計同期は `chrony` にスルー（slew）させる。** NTP デーモンが大きな誤差をステップしないよう、`makestep` は起動直後だけ許可し、普段は少しずつ合わせる（`maxslewrate`）ようにします。VM ライブマイグレーション後の時間ジャンプやうるう秒スミアも点検項目です。時計逆行の回数とオフセットをメトリクスに出してアラートを掛けます。

### 3.3 ワーカー ID 割り当ての運用の落とし穴

Snowflake/TSID のノード（ワーカー）ID が重なると、2 つのノードが同じミリ秒に同じシーケンスを使い **衝突** し得ます。コンテナ時代のこの割り当ては意外と厄介です。

- **Kubernetes の Deployment・オートスケール**: Pod がいくつ立つか事前にわからず、新しい Pod にはランダムな名前が付きます。ワーカー ID を `random(0, 1023)` で選ぶと、Pod が増えるほど誕生日問題で衝突確率が上がります。たとえば 100 ノードなら、あるペアが重なる確率はおよそ 99% に近づきます。重なっても同じ ms に衝突しなければ生き残りますが、それは安全な設計ではありません。
- **StatefulSet の ordinal の限界**: `pod-0`、`pod-1` の順番をワーカー ID にすれば Deployment よりましですが、スケーリング上限が ordinal の範囲に縛られ、任意の ordinal を前提とするオートスケーラとは噛み合いません。ローリングアップデートや再起動時に ordinal が重ならないかの確認も要ります。
- **リース（lease）方式 — DB / Redis / etcd**: ノードは起動時に `worker_id` を一つ取り、**TTL 付きのリース** を更新します。期限切れの ID だけを新しいノードに割り当て、リースに **fencing トークン（単調増加バージョン）** を付けて「古い所有者がまだ生きていても新しい所有者の書き込みだけが有効」にします。DB では `INSERT ... ON CONFLICT` や条件付き `UPDATE ... WHERE expires_at < now()` で原子的に取り、ハートビートで延長します。Redis なら TTL キー＋Lua CAS、etcd ならリースです。この方式の罠は **GC の一時停止やネットワーク分断でリースを更新できず ID が回収されるとき** です。古いノードが止まっていたあと復帰し、同じワーカー ID で発行すれば重なります。だからリースを失ったら即座に発行を止め（fail-closed）、新しい所有者は前の所有者が使ったシーケンス・タイムスタンプの次から始めるよう fencing で確認します。
- **ネットワーク由来（Stateless Snowflake）**: Pod にすでに一意に割り当てられた **プライベート IPv4 の下位 16 ビット** をワーカー ID に使う論文（arXiv:2512.11643）は、リースサービスを不要にします。ビット配置は 1-41-16-6 で、ワーカー 16 ビット・シーケンス 6 ビット（毎 ms 64 個）です。同じサブネット内で IP が一意で、同時に同じ IP を 2 つの Pod に割り当てなければ衝突確率は 0 という主張です。ただし (1) /16 以上のサブネットが前提、(2) 毎 ms 64 個と上限が低い、(3) **マルチ NIC・IPv6・異なる CNI/IP 帯の分割** をネットワーク担当と確認する必要、(4) IP が再利用されたあと時計が前の利用者より確実に進んでいるという保証が必要、という条件があります。ワークロードが単純で Pod IP が安定しているときだけの選択肢です。

結局、ワーカー ID は「重ならないように割り当てる問題」ではなく「重なっても重複 ID を出さない問題」として考えるべきです。シーケンスはノード内でしか増えないので、ノード間の順序はタイムスタンプが担うことを覚えておきましょう。

### 3.4 TSID — Time-Sorted Unique Identifier

TSID は Twitter Snowflake と ULID のアイデアを合わせ、2010 年代後半に提案された 64 ビット ID 形式です。既定の配置は次のとおりです。

| フィールド | ビット | 内容 |
|---|---|---|
| タイムスタンプ | 42 | **2020-01-01 00:00:00 UTC** 基準のミリ秒 |
| ノード | 10 | 既定。0〜20 ビットで調整可能 |
| カウンター | 12 | 既定。ノードビットを増やすと減る（ノード＋カウンター＝22 ビット） |

- 42 ビットのミリ秒は unsigned で約 **139 年**、符号付き 64 ビット（`BIGINT`）では最上位 1 ビットを符号に使うので約 **69 年** です。2020 年エポックなら signed `BIGINT` でも 2089 年まで使えます。
- 既定はノード 10 ビット（1,024 台）・カウンター 12 ビット（毎 ms 4,096 個）で、ノードビットを 0〜20 の間で調整するとカウンタービットが増減します。カウンターはミリ秒ごとに新しい乱数で初期化されます。
- ノードはライブラリの環境変数（`TSID_NODE`・`TSID_NODE_COUNT` など）やシステムプロパティで与え、指定しなければ **ランダム** に選ばれます。Snowflake と同じく、ノード ID の一意性が動作の前提です。
- 文字列表現は **Crockford Base32 の 13 文字** です。URL 安全、大文字小文字を区別せず、ハイフンなしで、UUID（36 文字）や ULID（26 文字）より短い。例: `01226N0640J7Q`。JavaScript のように 2^53 を超える整数を正確に扱えない環境ではこの文字列を使います。
- `f4b6a3/tsid-creator` はメンテナンスモード（新機能は足さず維持のみ）で、Vlad Mihalcea の `io.hypersistence:hypersistence-tsid` が Hibernate 統合のためにフォークしたライブラリです（2.1.4、2025-02-13）。どちらを使うのかを明確にしてバージョンを固定しましょう。

### 3.5 ULID と UUID v7・TSID の比較

ULID は 128 ビット（48 ビット ms＋80 ビット乱数）を Crockford Base32 の 26 文字で表します。バージョン・バリアントビットがなく、同じミリ秒内では通常は乱数部分が単調増加するよう実装されます。UUID v7 と配置は似ていますが違いがあります。

| 項目 | ULID | UUID v7 | TSID |
|---|---|---|---|
| サイズ | 128 ビット（16B） | 128 ビット（16B） | 64 ビット（8B） |
| 文字列 | Crockford Base32 26 文字 | 36 文字（ハイフン付き）/ 32 文字（ハイフンなし） | Crockford Base32 13 文字 |
| タイムスタンプ | 48 ビット ms | 48 ビット ms | 42 ビット ms（2020 エポック） |
| 残り | 乱数 80 ビット | `rand_a` 12＋`rand_b` 62 ビット | ノード＋カウンター 22 ビット |
| 標準 | コミュニティ仕様 | **RFC 9562 標準** | コミュニティライブラリ（事実上の標準） |
| DB サポート | ネイティブ型・関数はほぼなし | PostgreSQL 18+ の `uuid`、`uuidv7()` | `BIGINT` として保存 |
| ノード概念 | なし（ノード間の単調性なし） | なし（同一 ms の順序は実装次第） | あり（ノード ID が必要） |
| 向く用途 | 128 ビットの乱数・文字列 ID | 標準 UUID 型を使う DB・API | 8 バイト PK・整列・Hibernate |

ULID は 80 ビットの乱数がすべて無作為でノード ID がないため、同じミリ秒に複数サーバーが作った値の順序は保証されません。UUID v7 は標準で PostgreSQL がネイティブに支援し、TSID は 8 バイトでインデックスに最も軽い。いずれも **時間順序は同じノード内でだけ** 保証されるという共通点があります。

## 4. PostgreSQL 18・19 の `uuidv7()` と MySQL の保存戦略

### 4.1 PostgreSQL 18 のネイティブ `uuidv7()`

PostgreSQL 18（2025-09-25）は `uuidv7()` と `uuidv4()` を追加しました。

| 関数 | 説明 |
|---|---|
| `uuidv7()` | RFC 9562 の UUID v7 を生成 |
| `uuidv7(shift interval)` | 現在時刻を `shift` だけ移動したタイムスタンプで v7 を生成（バックフィル用）。無限大や範囲外の移動は 18.6 からエラー |
| `uuidv4()` | `gen_random_uuid()` の別名 |
| `uuid_extract_timestamp(uuid)` | v1・v7 のタイムスタンプを抽出。v7 対応は 18 から（関数自体は 17 に v1 用として登場） |
| `uuid_extract_version(uuid)` | RFC 9562 バリアントのバージョンを抽出（17 から） |

実装は **RFC 9562 Method 3** です。`rand_a` の 12 ビットに 1/4096ms 分解能のサブミリ秒分数を入れ、バックエンド（セッション）内で `get_real_time_ns_ascending()` が直前のタイムスタンプより少なくとも 1 ステップ（`SUBMS_MINIMAL_STEP_NS`）大きい時刻を返すようにして、**同じバックエンド内では時計が戻っても発行が集中しても単調増加** を保証します。理論上の上限は毎秒約 409.6 万個です。

プラットフォーム差もあります。macOS と MSVC ビルドのリアルタイム時計はマイクロ秒分解能で、サブミリ秒情報は 10 ビット（1/1024ms）しかありません。PostgreSQL はこの場合も 12 ビットのフィールドを使いますが、**下位 2 ビットを CSPRNG の乱数と混ぜます**（`uuid->data[7] ^= uuid->data[8] >> 6`）。単調性を保ちながら乱数を足す方式です。

```sql
-- PostgreSQL 18+
CREATE TABLE orders (
    id          uuid PRIMARY KEY DEFAULT uuidv7(),
    customer_id uuid NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);

SELECT uuid_extract_version(id)   AS version,      -- 7
       uuid_extract_timestamp(id) AS generated_at
FROM orders
ORDER BY id DESC
LIMIT 10;
```

**注意点が二つ。** 一つ目は、単調性は **同じバックエンドプロセス内でだけ** 保証されることです。複数のコネクションやインスタンス（PgBouncer のトランザクションプーリング、読み書き分離、レプリカ）で作った UUID を合わせると、同じミリ秒内の順序は入れ替わり得ます。グローバルな順序が必要ならアプリケーションでシーケンスを強制するか、`created_at` も見て並べ替えます（[DB の読み書き分離と PgBouncer 設計](/ja/posts/database-read-write-split-pgbouncer-design/) 参照）。二つ目は、`uuidv7(interval)` はバックフィルに便利ですが **interval の day 単位の計算がセッションのタイムゾーンに従い**、異なる shift を混ぜると順序が壊れることです。18.6 より前のマイナーバージョンは範囲外の shift を黙って巻き戻して壊れた UUID を作っていたので、バックフィルの前にマイナーバージョンを確認し、`SET TimeZone = 'UTC'` で固定すると安全です。

### 4.2 PostgreSQL 19 の変化

PostgreSQL 19（2026-11-19）の UUID 関数自体は 18 と同じです。代わりに **保存・転送形式** が使いやすくなりました。

- `uuid` ↔ `bytea` のキャストが追加されました。以前は `uuid::text` を経由する必要がありました。
- `encode()`・`decode()` が **`base32hex`** と `base64url` に対応しました。UUID v7 の 16 バイトを `base32hex` にすると 26 文字（`=` パディング込みで 32 文字、`rtrim` で除去）になり、**`C` コレーションで順序をそのまま保ちます**。UUID 文字列 36 文字より短く、ログや外部キーに向いています。

```sql
-- PostgreSQL 19+
SELECT encode(uuidv7()::bytea, 'base32hex');                      -- 26 文字＋'=' パディング
SELECT rtrim(encode(uuidv7()::bytea, 'base32hex'), '=');           -- パディング除去
SELECT decode(rtrim(encode(uuidv7()::bytea, 'base32hex'), '='), 'base32hex');
```

ただしこの文字列は **UUID 型ではなくテキスト** で、比較はコレーション次第です。並び順を保つなら比較時に `COLLATE "C"` を固定し、保存はあくまで `uuid` 列にします。

### 4.3 インデックス・パーティショニング・検索パターン

UUID v7 PK の利点は **挿入が右端だけで起きる** ことです。`ORDER BY id` がそのまま生成時刻順なので、カーソルページネーションの並び替えキーにも使えます。ただし時間範囲の検索には落とし穴があります。

- **`created_at` を併せて持ち、時間条件はそちらに掛ける。** `uuid_extract_timestamp(id)` は関数なのでインデックスを使いにくい（関数インデックスは作れますが `created_at` 列のほうが単純です）。
- **UUID の境界で範囲を取るときは、それがミリ秒境界だと意識する。** `WHERE id >= uuidv7(INTERVAL '-1 day')` は 1 日前の同じミリ秒の乱数 UUID を境界にするので、**その 1ms の中の値は一部が抜けたり入ったりし得ます。** おおまかなフィルターとしては使えますが、正確な境界は `created_at` で切ります。
- **パーティショニングは `created_at` 基準の RANGE が無難。** UUID v7 のハッシュパーティションは時間順の利点を捨て、`id` 基準の RANGE は新しいパーティションの境界を `uuidv7(...)` で取ることになり、人間に読みにくくバックフィルで境界が揺れます。`created_at` 基準で月次・日次パーティションを置き、古いパーティションを `DROP` すれば保持期間の管理が単純になります（[PostgreSQL パーティショニングと保持設計](/ja/posts/postgresql-partitioning-retention-design/) 参照）。

```sql
CREATE TABLE events (
    id         uuid        NOT NULL DEFAULT uuidv7(),
    created_at timestamptz NOT NULL DEFAULT now(),
    payload    jsonb       NOT NULL,
    PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);

-- 古いパーティションを丸ごと外す保持戦略
-- ALTER TABLE events DETACH PARTITION events_2026_11;
-- DROP TABLE events_2026_11;
```

PK を `(id, created_at)` の複合キーにしたのは PostgreSQL のパーティション制約のためです。パーティションキー（`created_at`）が PK に含まれないと PK を作れません。このとき `id` 単独の一意制約はパーティションを越えたグローバル一意を保証しないので、`id` はパーティション内でのみ一意で、グローバルな重複は UUID v7 の乱数性に頼ることになります。厳密なグローバル一意が PK の水準で必要な場合は、`(id, created_at)` の組で検索・参照する規約を決めます。

### 4.4 MySQL 8.4 — `BINARY(16)` と `UUID_TO_BIN`

MySQL 8.4 には UUID v7 の生成関数がありません（組み込みの `UUID()` は v1、MariaDB 11.7 は `UUID_v7()` を追加）。だから v7 は **アプリケーションで作って** 入れます。

```sql
CREATE TABLE orders (
    id          BINARY(16) NOT NULL PRIMARY KEY,
    created_at  DATETIME(3) NOT NULL,
    total_cents BIGINT NOT NULL
) ENGINE = InnoDB;

-- アプリで作った UUID v7: スワップなし（0）で 16 バイトそのまま保存
INSERT INTO orders (id, created_at, total_cents)
VALUES (UUID_TO_BIN('019535d9-3df7-79fb-b466-fa907fa17f9e', 0), NOW(3), 4200);

SELECT BIN_TO_UUID(id, 0) AS id, created_at
FROM orders
WHERE id >= UUID_TO_BIN('019535d9-3df7-79fb-b466-fa907fa17f9e', 0)
ORDER BY id DESC
LIMIT 10;
```

- **`BINARY(16)` を使う。** `CHAR(36)` は utf8mb4 で最大 144 バイトを消費し、比較は文字列コレーションで遅く、セカンダリインデックスごとに複製されます。
- **v7 には `UUID_TO_BIN(uuid, 0)`。** 2 番目の引数 `1`（スワップ）は **v1** の `time_low` と `time_high` を入れ替えて時刻を前に集めるためのものです。v7 に `1` を渡すと `019535d9-3df7-...` が `79fb019535d9...` のように逆転し、**時間順序が壊れます。** 読むときも同じフラグを使います。
- `BINARY(16)` のバイト順は UUID のバイト順と同じなので、v7 はそのまま整列します。MySQL の `BINARY` 比較はバイト単位でコレーションを経由しません。
- InnoDB のクラスタードインデックスで PK が v7 なら、挿入は右端だけで起きて v4 のページ分割・書き込み増幅が消えます。PK とセカンダリインデックスの関係は [MySQL InnoDB のロックとデッドロック](/ja/posts/mysql-innodb-locks-and-deadlocks/) に続きます。
- 時間ベースの検索とパーティショニングは `created_at DATETIME(3)` を基準にすると、人間に読みやすくインデックスにも有利です。

## 5. Java・Spring Boot・Hibernate 7 の実践

### 5.1 基準バージョン

2026 年 12 月時点で確認したバージョンです。

| 構成要素 | バージョン | 備考 |
|---|---|---|
| Spring Boot | 4.2.1（2026-12-18） | Jackson 3 が既定 |
| Hibernate ORM | 7.4.18.Final（2026-12-07） | Boot 4.2.1 が管理。8.0.0.CR3（2026-12-11）は開発中 |
| uuid-creator | 6.1.1（2025-04-13） | `com.github.f4b6a3:uuid-creator` |
| hypersistence-tsid | 2.1.4（2025-02-13） | `io.hypersistence:hypersistence-tsid` |
| hypersistence-utils | 3.16.1（2026-12-14） | Hibernate 7.4・7.3 は `hypersistence-utils-hibernate-73` |
| PostgreSQL JDBC | 42.7.15 | Boot 4.2.1 が管理 |

### 5.2 Hibernate の `@UuidGenerator(style = VERSION_7)` — 7.0 から、まだ `@Incubating`

Hibernate 7.0 で `UuidGenerator.Style` に `VERSION_6` と `VERSION_7` が追加されました（6.5・6.6 にはなし）。使い方は一行です。

```java
import jakarta.persistence.*;
import org.hibernate.annotations.UuidGenerator;

@Entity
@Table(name = "orders")
public class Order {

    @Id
    @UuidGenerator(style = UuidGenerator.Style.VERSION_7) // @Incubating (Hibernate 7.0+)
    private UUID id;

    @Column(nullable = false)
    private UUID customerId;

    @Column(nullable = false)
    private Instant createdAt;
}
```

実装クラス `UuidVersion7Strategy` は **Method 3**（`rand_a` 12 ビットに 1/4096ms のサブミリ秒）と **62 ビットの疑似乱数シーケンス** を組み合わせます。同じミリ秒で乱数シーケンスが直前の値より大きければそのまま使い、小さければ **タイムスタンプを 245 ナノ秒進めます**（1/4096ms を確実に超える最小のナノ秒）。そのため同じ戦略インスタンス内では単調増加が保たれます。ただしこのクラスは Javadoc に `@Incubating` とあり、上記の挙動は 7.4 のソース基準なので、**バージョンを上げるたびにテストを再実行** すべきです。RFC Method 1・2 の明示的なカウンターが欲しい場合や DB（PostgreSQL 18+）で生成する場合と比べて決めます。

なお、`@UuidGenerator` の既定（`AUTO`→`RANDOM`）と `@GeneratedValue(strategy = GenerationType.UUID)` は v4 です。`@UuidGenerator(style = TIME)` は v1 系（IP ベースのノード）で v7 とは別物です。

### 5.3 uuid-creator 6.1.1

RFC 9562 を完全に実装したライブラリで、v7 の三つの変種をそれぞれ提供します。

```java
import com.github.f4b6a3.uuid.UuidCreator;

UUID a = UuidCreator.getTimeOrderedEpoch();       // Method 1: 48b 時刻 + 26b カウンター(+1) + 48b 乱数
UUID b = UuidCreator.getTimeOrderedEpochPlus1();  // Method 2: 74b 単調乱数、+1 ずつ
UUID c = UuidCreator.getTimeOrderedEpochPlusN();  // Method 2: 74b 単調乱数、1〜2^32 の乱数増分
UUID d = UuidCreator.getTimeOrderedEpochFast();   // ThreadLocalRandom（ログなど非セキュリティ用途）
UUID e = UuidCreator.getTimeOrderedEpoch(Instant.parse("2026-01-01T00:00:00Z")); // 特定の時刻
```

- 既定の `getTimeOrderedEpoch()` は **Method 1** で、タイムスタンプが同じならカウンターを 1 ずつ増やし、新しいミリ秒では乱数で再シードします。ランダム性が必要な外部露出の ID なら `PlusN`（乱数増分）のほうが推測されにくくなります。
- `getTimeOrderedEpochFast()` は `ThreadLocalRandom` で暗号学的に安全ではありません。文書にもログなどに使うよう書かれています。
- ライブラリは 2025-04 以降のリリースがなく、README にも「どの組織の支援・維持を受けているわけではない」とあります。バージョンを固定し、内部ラッパーで包んで差し替え点を残すと安全です。
- PostgreSQL 18+ には DB の `uuidv7()` もあるので、同じバックエンドで単調増加が保証されれば十分かは 4.1 節を参照して決めます。

### 5.4 TSID — `hypersistence-tsid` と Hibernate 統合

64 ビットの `BIGINT` PK が必要なら TSID が良い選択です。ライブラリは二層に分かれます。

- `io.hypersistence:hypersistence-tsid:2.1.4` — TSID 生成コア（`TSID.Factory`、`TSID`）。
- `io.hypersistence:hypersistence-utils-hibernate-73:3.16.1` — Hibernate 7.4・7.3 用の `@Tsid` アノテーションと `TsidGenerator`（Hibernate 8 は `hypersistence-utils-hibernate-80`）。

```java
import io.hypersistence.utils.hibernate.id.Tsid;
import jakarta.persistence.*;

@Entity
@Table(name = "orders")
public class Order {

    @Id
    @Tsid
    private Long id;          // Long、String、TSID 型のどれにも対応

    @Column(nullable = false)
    private String status;
}
```

ノードを明示するには `Supplier<TSID.Factory>` を作って `@Tsid(CustomTsidSupplier.class)` で渡すか、生成器を直接登録します。

```java
import io.hypersistence.tsid.TSID;

// ノード ID は環境変数やシステムプロパティで注入し、なければ黙って既定値にせず明示的に失敗させる
int node = Integer.parseInt(System.getenv().getOrDefault("TSID_NODE", "0"));
TSID.Factory factory = TSID.Factory.builder()
        .withNode(node)
        .build();

long id    = factory.generate().toLong();     // BIGINT PK
String ext = factory.generate().toString();   // Crockford Base32 13 文字（例 0J3T8RZ2K9Q5A）
```

- 既定はノード 10 ビット・カウンター 12 ビット（毎 ms 4,096 個）です。ノードが 1,024 を超える場合や Pod IP をワーカーに使う場合は `withNodeBits(...)` でビットを調整し、その分カウンターが減る代償を計算します。
- ノードを指定しないとライブラリが **ランダム** に選びます。本番では `TSID_NODE` を必ず注入し、Pod ごとに一意になるよう 3.3 節のリース方式を添えます。
- `TsidGenerator` が `id` を persist 時に埋めるので、アプリケーションが先に ID を作ることはありません。そのおかげで `save()` が `persist()` 経路を通ります（5.6 節）。

### 5.5 64 ビット ID の JSON シリアライズ — JavaScript の `Number.MAX_SAFE_INTEGER`

Snowflake・TSID の値は 64 ビット整数全体を使います。2026 年の TSID でもすでに約 `9.2 × 10^17` で、JavaScript の `Number` が正確に表せる最大の整数 **`Number.MAX_SAFE_INTEGER = 2^53 − 1 = 9,007,199,254,740,991`** を軽く超えています。JSON は整数をそのまま数値で送り、`JSON.parse()` は黙って丸めます。

```javascript
JSON.parse('{"id":923001893683204096}').id
// 923001893683204100  ← 末尾の桁がすでに違う
```

同じ ID で検索したのに別の値になり、キャッシュ・キー衝突や 404 が再現しにくい形で出ます。**64 ビット ID はレスポンスで文字列にシリアライズ** するのが正解です。

```java
import com.fasterxml.jackson.annotation.JsonFormat;

public record OrderResponse(
        @JsonFormat(shape = JsonFormat.Shape.STRING) Long id,  // "923001893683204096"
        String status
) {}
```

- `@JsonFormat` は Jackson 2・3 で同じパッケージ（`com.fasterxml.jackson.annotation`）です。Spring Boot 4 の既定は Jackson 3 で、`ToStringSerializer` は `tools.jackson.databind.ser.std.ToStringSerializer` にあります。
- **全体で** 漏れを防ぐには Boot 4 の `JsonMapperBuilderCustomizer` で `Long`/`long` に文字列シリアライザを登録します。ただ既存クライアントの契約を変える変更なので、公開 ID フィールドから始めるか API バージョンを分けて配ります。
- OpenAPI の文書にも `type: string` を明記しないと、クライアント生成器が `number` にします。
- もっと簡単なのは **最初から文字列 ID を使う** ことです。TSID の Crockford Base32 13 文字や UUID v7 文字列をフィールド型にすれば、この問題はそもそも起きません。

### 5.6 JPA の `Persistable<ID>` の罠 — アプリが ID を先に埋めると `merge()` が SELECT を呼ぶ

Spring Data JPA の `save()` は引数が新しいエンティティか判定し、新しければ `persist()`、そうでなければ `merge()` を呼びます。既定の判定は「id が null なら新しい」。ところが UUID v7 や TSID を **コンストラクタやファクトリで先に埋めると**、id がすでにあるので、エンティティに `@Version` がない限り新しい行でも `merge()` に行き、Hibernate は行の存在を確認するために **`SELECT ... WHERE id = ?` を一度実行** してから INSERT します。実測ベンチマークでは `saveAll()` 100 件で SELECT が 100 回出た例がそのまま示されています（[JPA N+1 とフェッチ戦略](/ja/posts/jpa-n-plus-one-and-fetch-strategy/) の遅延ロードの SELECT と症状は似ていますが原因は別です）。

解決策は三つです。

1. **ID 生成を Hibernate に任せる。** `@UuidGenerator(style = VERSION_7)` や `@Tsid` なら persist まで id が null なので `persist()` に行き、SELECT は 0 回です。
2. **`Persistable<ID>` を実装する。** ID をどうしても先に作るなら、エンティティ自身が新しいかどうかを答えさせます。

```java
import jakarta.persistence.*;
import org.springframework.data.domain.Persistable;

@Entity
public class Order implements Persistable<UUID> {

    @Id
    private UUID id;               // 生成時に UUID v7 で埋める

    @Transient
    private boolean isNew = true;

    @Override
    public UUID getId() { return id; }

    @Override
    public boolean isNew() { return isNew; }

    @PostLoad
    @PostPersist
    void markNotNew() { this.isNew = false; }
}
```

3. **ボクシングの `@Version Long version;` フィールドを置く。** 新しいエンティティは `version == null` なので Spring Data が新しいと判定します。その代わり楽観ロック用の列が増えます。

コンストラクタで ID を埋めるコード（例: `new Order(UuidCreator.getTimeOrderedEpoch(), ...)`）はテストでは便利ですが、このコストを知らずに使うとすべての insert に SELECT が付きます。SQL ログで `select ... where id=?` の直後に `insert ...` が並ぶか一度確認しましょう。

### 5.7 生成器の検証 — 単調性と一意性のテスト

どの生成器を使うにせよ、次の二つは単体テストで固定しておくとよいです。

```java
@Test
void tsidIsUniqueAndIncreasing() {
    TSID.Factory factory = TSID.Factory.builder().withNode(7).build();
    long prev = Long.MIN_VALUE;
    Set<Long> seen = new HashSet<>();
    for (int i = 0; i < 100_000; i++) {
        long id = factory.generate().toLong();
        assertTrue(id > prev, "not monotonic: " + id + " <= " + prev);
        assertTrue(seen.add(id), "duplicate: " + id);
        prev = id;
    }
}
```

UUID v7 なら、同じミリ秒に値が集中したときの順序（単調性）と、複数スレッドが同時に作ったときの一意性を併せて見ます。生成器を差し替えるときは、単体テストではなく **実際の生成器設定**（ノード ID、タイムゾーン、Hibernate のバージョン）で回し直します。

## 6. 選択の意思決定ガイド、マイグレーション、チェックリスト

### 6.1 ワークロード別の選択フローチャート

```mermaid
flowchart TD
  A["新しいテーブルの PK・ID 設計"] --> B{"外部の URL・API に ID が出るか"}
  B -->|"はい"| C["公開 ID は推測不能に<br/>内部 PK は BIGINT・TSID・UUID v7 に分ける"]
  B -->|"いいえ"| D{"PostgreSQL 18+ か"}
  D -->|"はい"| E["uuidv7() を既定に<br/>毎秒数百万の発行なら TSID・アプリ生成を検討"]
  D -->|"いいえ"| F{"64 ビット整数 ID が必要か"}
  F -->|"はい"| G["TSID（ノード 10 ビット・カウンター 12 ビット）<br/>大規模ワーカー・カスタムエポックは Snowflake＋lease"]
  F -->|"いいえ"| H["アプリで UUID v7 を生成<br/>Hibernate VERSION_7 または uuid-creator"]
```

- **外に露出する ID があるなら**、まず公開 ID と内部 PK を分けるかを決めます。この決断ひとつで、セキュリティ・整列・サイズの問題の大半が片付きます。
- **PostgreSQL 18+ の単一サービス** なら、`uuid DEFAULT uuidv7()` が最小のコードで標準 UUID と時間順序性を得る方法です。
- **8 バイト PK、あるいは 64 ビット整数を文字列にして外へ出すのを避けたいなら** TSID が自然です。Hibernate 統合も成熟しています。
- **毎秒数百万の発行・複数データセンター・カスタムエポック** なら Snowflake 系が必要ですが、本当の仕事はワーカー ID のリースと時計同期の運用です。

### 6.2 マイグレーション — UUID v4 → v7、BIGSERIAL → TSID/UUID v7

PK の付け替えは「列の型変更」ではなく **新しい識別子体系への移行** です。ホットなテーブルの PK をその場で変えると、ロックと FK の連鎖で無停止が崩れます。安全な順序は [無停止スキーママイグレーションの実践](/ja/posts/zero-downtime-schema-migration/) の Expand-Contract パターンに従います。

1. **新しい行から新しい ID を使う。** 既存の `BIGSERIAL` はそのまま残し、`id_v7 uuid`（または `tsid bigint`）列を nullable で追加して新しい行から埋め、dual write やトリガーで両方を保ちます。
2. **バックフィルはバッチで、時刻を入れて。** PostgreSQL 18.6+ なら `uuidv7(created_at - clock_timestamp())` で行の元の時刻を UUID v7 に刻めます。`SET TimeZone = 'UTC'`、バッチサイズ制限、中断・再開できるカーソルを用意し、バックフィル中も新しい行が入り続けるので境界を記録します。古い ID を付け替えると外部リンクが壊れるので、**外にすでに出た ID は変えません**。
3. **検索経路を切り替えてからスワップ。** FK と一意インデックスを新しい列に移し、API レスポンスが新しい ID 形式を出す期間を設けます。外部クライアントが数値としてパースしないよう、ID は最初から文字列で出します。
4. **古い UUID v4 と v7 の並びは混ざらないと受け入れる。** v4 にはタイムスタンプがないので、v7 と同じ時間軸に並びません。時間順の検索・範囲検索は `created_at` を基準にし、`id` の並びは新しい行の区間でのみ意味があります。
5. **BIGSERIAL → TSID** は値の帯がまったく変わります（正で大きな値）。外に `BIGINT` を出していたなら必ず文字列に変え、JavaScript クライアントから配ります。

### 6.3 運用チェックリスト

- **時計同期**: `chrony`/NTP が普段はスルーするか、`makestep` が起動直後に限られるか確認します。VM ライブマイグレーション・スナップショット復元・スリープ後の時計を点検し、ノードごとのオフセットをメトリクスで見ます。
- **時計逆行の処理**: 小さな逆行は待機、大きな逆行は例外・アラートで失敗するかテストします。タイムスタンプを安易に未来に先取りしません。
- **ワーカー・ノード ID**: リース（TTL＋fencing）、再起動・オートスケール時の ID 再利用、ノード数の上限（TSID 10 ビット＝1,024）を確認します。重複 ID が疑わしければ同じ ms・同じノードの組を先に見ます。
- **カウンターの上限**: 同じミリ秒の発行量がシーケンス（ノードあたり毎 ms 4,096 個）や UUID v7 のカウンター上限を超えないか、超えたとき待機・失敗するか確認します。
- **JSON シリアライズ**: 64 ビット ID がレスポンスで文字列か、OpenAPI・クライアント生成器も文字列に合うか見ます。ログやトレースの属性でも ID を数値として扱いません。
- **`Persistable`・`save()` の SELECT**: SQL ログで insert の前に `select ... where id = ?` が付かないか確認します。
- **インデックスサイズ・肥大化**: UUID v4→v7 の移行後、`pg_stat_user_indexes`・`pgstatindex`・InnoDB のページ充填率でインデックスサイズと分割が減ったか測ります。時間範囲の検索は `created_at` インデックスを使います。
- **パーティショニング・保持**: `created_at` の RANGE パーティションと古いパーティションの DROP で保持期間を管理します。
- **プライバシー**: UUID v7・TSID の時刻露出が機微なデータか検討し、機微なら公開 ID を乱数に分けます。UUID v7 を秘密トークンにしません。
- **イベント・アウトボックス**: イベント ID や冪等キーも同じ原則に従います。[Transactional Outbox パターン](/ja/posts/transactional-outbox-pattern/) と [Idempotency-Key の設計](/ja/posts/idempotency-key-design/) で、ID 生成戦略がメッセージの重複・順序とどう絡むかを扱っています。

---

分散 ID は「衝突しない値を作る」問題から始まりますが、実際に運用を左右するのは **整列性（インデックス）**、**時計とワーカー（一意性）**、**露出（セキュリティ）** の三本の軸です。PostgreSQL 18+ の `uuidv7()` と Hibernate 7.4 の `VERSION_7` のおかげで、標準の UUID 型のまま時間順序性を得られるようになり、8 バイトが必要なら TSID が良い代替です。どちらを選んでも、同じミリ秒・時計逆行・ノード ID・JSON の数値範囲で生じる落とし穴は同じように確認すべきです。実際に生成してみたい場合は [UUID v7 生成ツール](/ja/online/uuid-v7/) と [TSID 生成ツール](/ja/online/tsid/) を、PostgreSQL 19 の他の変化は [PostgreSQL 19](/ja/posts/postgresql-19/) を参照してください。
