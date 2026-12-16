---
layout: post
title: "Elasticsearch実務設計：Nori形態素解析とsearch_after+PIT、ゼロダウンタイムReindex、RRFまで"
summary: "「비급여」で検索したら「급여」だけが返ってきた。動的マッピングの256文字の罠、NoriのXPN既定値、search_after+PIT、ゼロダウンタイムReindex、RRFまでを実務目線で整理します。"
image: /img/og/elasticsearch-production-design-ja.png
image_alt: "Elasticsearch実務設計：Nori形態素解析とsearch_after+PIT、ゼロダウンタイムReindex、RRFまで"
category: 開発
lang: ja
ref: elasticsearch-production-design
permalink: /ja/posts/elasticsearch-production-design/
---

<dl class="facts">
  <div><dt>結果ウィンドウ</dt><dd>10,000</dd></div>
  <div><dt>nori 分解の既定</dt><dd>discard</dd></div>
  <div><dt>refresh 既定</dt><dd>1s</dd></div>
  <div><dt>RRF rank_constant</dt><dd>60</dd></div>
</dl>

## 「비급여 で検索したのに 급여 しか出てきません」

保険相談の検索で `비급여`（非給付）を入れたところ、`급여`（給付）の文書だけが返ってきました。インデックスもクエリも正しい。原因はアナライザーです。

韓国語の既定アナライザー `nori` は `비급여` を `비`（体言接頭辞、`XPN`）と `급여`（一般名詞）に分かち書きしたあと、既定の `nori_part_of_speech` が `XPN` を除去します。結果は `급여` だけ。意味が反転したままインデックスされ、検索されます。

これは私の推測ではなく、**公式ドキュメントに警告として載っている挙動**です（2026年6月に `elastic/elasticsearch#151157` で文書化、`#151094` で提起）。「既定の `stoptags` には `XPN`（接頭辞）が含まれており、`비급여` は `급여` として解析される」と明記されています。

韓国語の全文検索を本番に載せると、同種の事故が四か所で起きます。

1. **マッピング** — 動的マッピングは文字列を `text` + `.keyword(ignore_above: 256)` にします。256文字を超える値は完全一致・ソート・集計から静かに消えます。生のJSONイベントを流し込むと1000フィールドの上限でインデックスが拒否されることもあります。
2. **アナライザー** — 上記の `XPN` の罠、複合名詞の分解モード、ユーザー辞書。
3. **ページネーション** — 501ページ目から `Result window is too large`。`index.max_result_window` の既定が10,000です。
4. **切り替え** — マッピングは後から変えられないので再インデックスが必要で、その間検索を止められません。

さらに最近は**ハイブリッド検索**（BM25 + ベクトル）が載ります。本記事はこの五つを運用目線で整理します。バージョン基準は2026-12-16時点の最新である **Elasticsearch 9.6.0**（2026-12-07リリース）で、9.4 は同日にサポートが終了しました。

## 1. マッピング — 動的マッピングが黙って作るもの

### 1.1 文字列は `text` + `.keyword` になる

`dynamic` が既定（`true`）のとき、未知のフィールドは文書の形から型が決まります。

| JSON の値 | 動的マッピング（`dynamic: true`） | `dynamic: runtime` |
|---|---|---|
| `null` | フィールドを追加しない | フィールドを追加しない |
| `true` / `false` | `boolean` | `boolean` |
| 数値 | `long` / `float` | `long` / `double` |
| オブジェクト | `object` | フィールドを追加しない |
| 日付と判定された文字列 | `date` | `date` |
| 日付・数値の判定に掛からない文字列 | **`text` + `.keyword` サブフィールド** | `keyword` |

重要なのは最後の行です。全文検索用の `text` と完全一致用の `.keyword` が同時に作られ、その `.keyword` には**`ignore_above: 256` が自動で付きます**。ドキュメントの表現どおり「256文字を超える値は全文検索にだけ残り、`.keyword` サブフィールドには値が入らないため、`_search` で完全一致に使えない」ということです。

```json
PUT products/_doc/1
{ "sku": "A-1024", "memo": "お客様の要望で二重梱包に変更 ...(300文字)" }
```

`memo.keyword` に `term` クエリを投げても、300文字の文書は**エラーも出さずに返りません**。集計からも外れ、ソートもできません。「短い値は効くのに長い値だけ拾えない」なら、まずこの256を疑ってください。

日付検出も静かです。`date_detection` は既定 `true` なので `"2026/12/16"` のような文字列は `date` になります。逆に `numeric_detection` は既定 `false` で、`"1"` は `text` のままです。外部JSONをそのまま受けるインデックスなら `date_detection: false` を明示したほうが予測できます。

### 1.2 `keyword` の本当の上限は Lucene の32766バイト

`keyword` は既定で無制限に見えますが、そうではありません。

| インデックス種別 | `ignore_above` の既定 | 効果 |
|---|---|---|
| 標準インデックス | `2147483647`（実質無制限） | Lucene の用語上限 **32766バイト**を超えると**文書全体が拒否される** |
| `logsdb` インデックス | `8191` | 8191文字を超える値はインデックスされず `_source` に残る |
| 動的マッピングの文字列 | `text` + `.keyword`（`ignore_above: 256`） | 256文字超の値は `.keyword` に存在しない |

`ignore_above` は**文字数**で数え、Lucene は**バイト数**で数えます。UTF-8では1文字が最大4バイトなので、安全な上限は `32766 / 4 = 8191` です。公式ドキュメントも「文書拒否のリスクをなくすには8191以下にする」と勧めています。韓国語や絵文字が混ざるフィールドに無制限の `keyword` を置くのは、バッチ一つでインデックスが止まりうる設定です。

`logsdb` インデックスモードはこの値をインデックスレベル（`index.mapping.ignore_above`）で8191にし、`ignore_malformed` も `true` にします。フィールド単位の `ignore_above` があればそちらが優先です。

### 1.3 マッピング爆発 — フィールド1000個

`index.mapping.total_fields.limit` の既定は **1000** です。フィールドとオブジェクトのマッピング、エイリアス、ランタイムフィールドがすべて数えられ、**サブフィールドも一つずつ**数えます。`host.os.name` は `host`、`host.os`、`host.os.name` の三つ、`text` + `.keyword` は二つです。

生のイベントJSONを流し込んで以下のエラーに会ったら、マッピングが破裂しています。

```text
Limit of total fields [1000] has been exceeded while adding new fields [3]
```

対応は三つです。

- `index.mapping.total_fields.ignore_dynamic_beyond_limit: true` — 上限を超える動的フィールドをマッピングに追加せず `_ignored` に送ります。インデックスは続きます。`logsdb`/`logsdb_columnar` では既定 `true`、それ以外は既定 `false` です。
- `flattened` 型 — キーが任意に増えるオブジェクトを一つのフィールドに格納します。
- `subobjects: false` — ドット記法の名前を中間オブジェクトなしで保存し、マッパー数を減らします（上の例は三つから一つに）。

### 1.4 本番は `dynamic: strict` とテンプレート

本番インデックスで動的マッピングを信じるのは、スキーマを文書を書く人に任せるのと同じです。インデックステンプレートで固定します。

```json
PUT _index_template/products
{
  "index_patterns": ["products-*"],
  "template": {
    "settings": { "number_of_shards": 3, "number_of_replicas": 1 },
    "mappings": {
      "dynamic": "strict",
      "properties": {
        "sku":        { "type": "keyword" },
        "name":       { "type": "text", "fields": { "keyword": { "type": "keyword", "ignore_above": 256 } } },
        "name_ko":    { "type": "text", "analyzer": "nori" },
        "memo":       { "type": "text", "analyzer": "nori" },
        "memo_raw":   { "type": "keyword", "ignore_above": 8191 },
        "price":      { "type": "long" },
        "updated_at": { "type": "date" }
      }
    }
  }
}
```

`dynamic: strict` はマッピングにないフィールドが来たら文書を**拒否**します（`strict_dynamic_mapping_exception`）。障害ではなく設計漏れを早く知らせる装置として使うのがよいと思います。`nori` を付ける話は2章で続けます。

```mermaid
flowchart TD
  A["文書をインデックス"] --> B{"フィールドは既に<br/>マッピングにあるか"}
  B -->|"あり"| C["マッピングどおりに格納"]
  B -->|"なし"| D{"dynamic 設定"}
  D -->|"true · runtime"| E["マッピングを自動追加<br/>文字列は text + .keyword<br/>ignore_above 256"]
  D -->|"false"| F["フィールドを捨てて _ignored に記録"]
  D -->|"strict"| G["文書を拒否<br/>strict_dynamic_mapping_<br/>exception"]
  E --> H["256文字超は .keyword に無い<br/>完全一致 · ソート · 集計から外れる"]
```

## 2. Nori — 韓国語解析の既定値と罠

### 2.1 `nori` アナライザーは四つの部品でできている

- `nori_tokenizer` — mecab-ko-dic 辞書による形態素分割
- `nori_part_of_speech` — 品詞タグでトークンを除去（`stoptags`）
- `nori_readingform` — 漢字をハングルに変換
- `lowercase`

```json
PUT products/_settings
{
  "analysis": {
    "analyzer": {
      "nori": { "type": "nori", "decompound_mode": "mixed", "stoptags": ["IC","MAG","MAJ","MM","SP","SSC","SSO","SC","SE","XSA","XSN","XSV","UNA","NA","VSV"] }
    }
  }
}
```

インデックスする前に、必ず `_analyze` で実際のトークンを見てください。この一度の呼び出しが以下の罠のほとんどを先に捕まえます。

```json
GET products/_analyze
{ "analyzer": "nori", "text": "비급여 가곡역" }
```

### 2.2 `decompound_mode` — 複合名詞の扱い

| 値 | 動作 | `가곡역` |
|---|---|---|
| `none` | 分解しない | `가곡역` |
| `discard`（**既定**） | 分解し、原形は捨てる | `가곡`, `역` |
| `mixed` | 分解し、**原形も残す** | `가곡역`, `가곡`, `역` |

既定が `discard` である点が実務でよく引っかかります。「가곡역」で検索すれば当たりますが、インデックスに `가곡역` というトークン自体は存在しません。複合語そのものに完全一致させたいなら `.keyword` か別フィールドが要ります。

`mixed` では原形トークンが**二つの位置を占めます**（`positionLength: 2`）。フレーズ検索・ハイライト・位置ベースの集計で位置の数え方が変わるので、切り替える前に同じコーパスで結果を比べてください。

### 2.3 ユーザー辞書 — `user_dictionary` と `user_dictionary_rules`

ファイル形式は `<token> [<token 1> ... <token n>]` です。最初のトークンが登録語、後ろに望む分割結果を書きます。

```text
c++
C쁠쁠
세종
세종시 세종 시
```

こう登録すると `세종시` が `세종` + `시` に分かれ、分解結果の扱いは `decompound_mode` が決めます。インラインで書くなら `user_dictionary_rules` です。

```json
"tokenizer": {
  "type": "nori_tokenizer",
  "decompound_mode": "mixed",
  "user_dictionary_rules": ["세종", "세종시 세종 시"]
}
```

二つのオプションは**同時に使えません**（`It is not allowed to use [user_dictionary] in conjunction with [user_dictionary_rules]`）。ファイルは全ノードに配る必要があり、インラインはインデックス設定に残るので再現が容易です。辞書駆動のサービスならインラインのほうが運用しやすいと思います。

### 2.4 `XPN` の罠 — 既定 `stoptags` が接頭辞を食べる

`nori_part_of_speech` の既定 `stoptags` は次のとおりです。

```json
["IC", "MAG", "MAJ", "MM", "SP", "SSC", "SSO", "SC", "SE",
 "XPN", "XSA", "XSN", "XSV", "UNA", "NA", "VSV"]
```

`XPN` は体言接頭辞です。`비`、`부`、`무`、`미` のように**意味を反転させる**接頭辞がここに入ります。したがって：

```text
비급여 → 비(XPN) + 급여(NNG) → [급여]
```

保険・医療・法務の文書で `비급여` と `급여` は反対語ですが、インデックスの段階で同じトークンになります。検索は「似た文書」をよく返しますが、問いと逆の根拠を根拠のように見せてしまいます。検索品質ではなく**ドメインの正確性**の問題です。

解決は二つで、どちらもトレードオフがあります。

- **`user_dictionary_rules` に `비급여` を登録** — `비급여` が一つの名詞トークンになります。ドメイン用語を狙って捕まえられ、接頭辞ノイズも出ません。代わりに例外語を管理し続ける必要があります。
- **カスタム `stoptags` から `XPN` を外す** — すべての接頭辞が残ります。`부가세`、`무상`、`미납` までまとめて解決しますが、`비`、`부` のような断片トークンが増えて recall と precision が一緒に揺れます。

本番コーパスで両案を測って選ぶのが安全です。少なくとも**フィルタ・集計用の `keyword` フィールドはアナライザーを通らないので原文がそのまま残ります** — 完全一致は `.keyword`、意味検索は `nori` と分けておけば、この罠の影響範囲は小さくなります。

```mermaid
flowchart TD
  T["入力テキスト"] --> A["nori_tokenizer<br/>mecab-ko-dic · decompound_mode"]
  A --> B["nori_part_of_speech<br/>stoptags で助詞と接頭辞を除去"]
  B --> C["nori_readingform<br/>漢字をハングルへ"]
  C --> D["lowercase"]
  D --> E["インデックストークン"]
  B -->|"XPN は既定で除去"| F["비급여 が 급여 になり<br/>意味が反転したまま格納"]
```

### 2.5 9.0 で辞書が変わった — 再インデックス推奨

Elasticsearch 9.0 は Lucene 10 を積み、Lucene 10 には**更新された韓国語辞書（mecab-ko-dic-2.1.1-20180720）**が入ります。9.0 のリリースノートはこれを破壊的変更として挙げ、「既存の全文検索インデックスは再インデックスを勧める」と明記しています。同じ理由で Snowball ステマーも更新されました。

解析結果が少し変わると、既存の投稿リストと新しいクエリのトークンがずれます。9.x へ上げる予定なら、4章のゼロダウンタイム再インデックスの手順をそのまま使えます。なお 9.6 の columnar インデックスモードは `ignore_above` の扱いが異なり（値を捨てず `_source` から再構成）、モードを混在させるクラスタでは 9.6 以前に作ったインデックスと挙動が変わりえます。

## 3. 深いページネーション — `from`/`size` から `search_after` + PIT へ

### 3.1 `from` + `size` の限界は 10,000

検索は複数シャードに散るため、**シャードごとに要求ページとそれ以前のページのヒットを全部メモリに載せます**。500ページ目を見るには500ページ分を積むことになります。安全弁が `index.max_result_window: 10000` です。

```text
Result window is too large, from + size must be less than or equal to: [10000]
```

この値を上げるのは解決策ではありません。メモリと CPU がページの深さに比例して増え、ノードが落ちます。

### 3.2 `search_after` — ソート値で続きを取る

`search_after` は前ページ最後のヒットの `sort` 値をそのまま次のリクエストに入れます。同じ `query` と `sort` を保つ必要があり、**ソートに一意なタイブレーカーが必須**です。公式ドキュメントも「タイブレーカーフィールドを入れないと、ページでヒットが抜けたり重複したりしうる」と警告しています。同じソート値を持つ文書の内部 doc ID はレプリカごとに違いうるからです。

```json
GET products/_search
{
  "size": 200,
  "sort": [ { "updated_at": "desc" }, { "sku": "asc" } ],
  "track_total_hits": false
}
```

### 3.3 PIT — ページの間でインデックスが変わってもぶれないように

`search_after` だけだと、リクエストの間に refresh が起きて順序が変わり、ページがずれたり重複したりします。そこで **point in time（PIT）** を開きます。

```json
POST /products/_pit?keep_alive=2m
```

以後の検索は `pit.id` を使い、**パスにインデックス名を入れません**（インデックス・routing・preference は PIT からコピーされます）。

```json
GET /_search
{
  "size": 200,
  "pit": { "id": "46ToAw...", "keep_alive": "2m" },
  "sort": [ { "updated_at": "desc" }, { "sku": "asc" } ],
  "search_after": [ "2026-12-16T03:11:02.114Z", "A-1024" ],
  "track_total_hits": false
}
```

PIT を使うと **`_shard_doc` という暗黙のタイブレーカーが自動で付きます**。PIT 内で文書ごとに一意で値も変わらないため、自分で用意しなくても安定します。順序を自分で決めたいときは `_shard_doc` を明示的にソートに入れられます。

PIT で守るべきこと：

- 応答の `pit_id` は送った値と**違うことがあります**。常に**最後に受け取った `pit_id`** で次を投げます（同時リクエストなら返ってきた値のどれか、できれば最新）。
- `from` を使うなら **`0`（既定）か `-1`** のみ許されます。PIT + `from`/`size` でも最初の10,000件までです。それ以上は `search_after` だけです。
- `keep_alive` は開くときと**毎回の検索**で送って延長します。全データを処理できる長さは不要で、次のリクエストまで持てば十分です。
- 終わったら**明示的に閉じます**。

```json
DELETE /_pit
{ "id": "46ToAw..." }
```

閉じない PIT は**古いセグメントの削除を妨げます**。マージは続きますが使用中のセグメントは残り、ディスクとファイルハンドルが増えます。削除・更新が多いインデックスでは「その時点で生きていた文書か」を追跡するぶんヒープも使います。開いているコンテキスト数はノード統計で確認します。

```text
GET _nodes/stats/indices/search
```

なお PIT は**インデックスの削除を妨げません**。古い PIT が残っていてもインデックスは消せます。PIT の寿命はアプリケーションのカーソルの寿命と一緒に管理してください。

```mermaid
sequenceDiagram
  participant C as クライアント
  participant E as Elasticsearch
  C->>E: POST /products/_pit?keep_alive=2m
  E-->>C: pit_id
  C->>E: 検索 pit_id size 200 sort updated_at desc, sku asc
  E-->>C: 200件と最後のヒットの sort 値
  C->>E: 検索 search_after=最後の sort 値 keep_alive 2m
  E-->>C: 次の200件と更新された pit_id
  Note over C: カーソルに pit_id と最後の sort 値を一緒に保存
  C->>E: DELETE /_pit
  E-->>C: 解放完了
```

### 3.4 アプリケーション側の実装

公式 Java API Client 9.x ではこうなります（ビルダー名はクライアントの版で少し違うので、上の REST 例と突き合わせてください）。

```java
SearchResponse<Product> page = client.search(s -> s
        .pit(p -> p.id(pitId).keepAlive(Time.of(t -> t.time("2m"))))
        .size(200)
        .sort(so -> so.field(f -> f.field("updated_at").order(SortOrder.Desc)))
        .sort(so -> so.field(f -> f.field("sku").order(SortOrder.Asc)))
        .trackTotalHits(t -> t.enabled(false))
        .searchAfter(lastSortValues),
    Product.class);

List<FieldValue> next = page.hits().hits().stream()
        .reduce((a, b) -> b)                 // 最後のヒット
        .map(Hit::sort)
        .orElse(List.of());

String nextPitId = page.pitId();             // 応答の pit_id で更新
```

カーソルをクライアントに返すときは `pit_id` と最後の `sort` 値を一緒に、**署名して**載せます。署名がないと、ユーザーが `pit_id` を差し替えて別条件の結果を継ぎ足せます。期限切れの PIT は検索が失敗するので 4xx に写像し、最初からやり直すよう案内します。カーソルページネーションの一般論は[カーソルベースのページネーション実務設計](/ja/posts/cursor-pagination-design/)にまとめています。

検索結果やオートコンプリートをキャッシュで覆うときの整合性は[Redisキャッシュ実務設計](/ja/posts/redis-cache-design/)につながります。PIT は「その瞬間のスナップショット」、キャッシュは「そのキーの最後の値」なので、無効化の規則は一か所にまとめておくのが安全です。

## 4. ゼロダウンタイム再インデックスとエイリアス切り替え

### 4.1 `_reindex` がやってくれないこと

`POST /_reindex` は元から読んで先へ書きます。公式ドキュメントが明記する制約から：

- **元で `_source` が有効である必要があります。**
- **設定とマッピングはコピーされません。** シャード数・レプリカ・マッピングは先に作っておく必要があり、テンプレートも自動では適用されません。
- `conflicts` の既定は `abort` です。バージョン衝突で止めないなら `proceed` を指定します。
- 長い処理は `wait_for_completion=false` で投げ、`_tasks` で見ます。

```json
POST /_reindex?wait_for_completion=false
{
  "source": { "index": "products-v1" },
  "dest":   { "index": "products-v2" },
  "conflicts": "proceed"
}
```

### 4.2 大量インデックスの前に宛先を緩める

再インデックスは結局のところ大量インデックスです。宛先を一時的に緩めるとかなり速くなります。

```json
PUT /products-v2/_settings
{
  "index": {
    "refresh_interval": "-1",
    "number_of_replicas": 0
  }
}
```

- `refresh_interval` の既定は `1s` です。`-1` で定期 refresh を止めます。なお**明示しない場合**、`index.search.idle.after`（既定 `30s`）の間検索のないシャードはバックグラウンド refresh を行いません。既定に頼らず明示してください。
- `number_of_replicas: 0` はレプリケーションのコストを消します。完了後に必ず元へ戻します。
- `refresh_interval: -1` の間は新しい文書が**検索に見えません**。検証では `_refresh` を一度呼ぶか、値を戻してから確認します。

並列化は `slices` です。`auto` は上限の範囲でシャードごとに一つ選びます。`requests_per_second`（既定 `-1`、無制限）でインデックス速度を抑え、検索ノードの負荷を守れます。

```json
POST /_reindex?slices=auto&requests_per_second=2000&wait_for_completion=false
{ "source": { "index": "products-v1" }, "dest": { "index": "products-v2" } }
```

### 4.3 切り替え直前の差分が本当の問題

再インデックスは開始時点のスナップショットを読みます。**その間に元へ入った変更は宛先にありません。** ゼロダウンタイム切り替えの難しさはここにあります。選択肢は三つです。

| 方式 | 方法 | 代償 |
|---|---|---|
| 短い書き込み停止 | `index.blocks.write: true` で元を読み取り専用にし、最後の差分を再インデックスしてから切り替え | その間の書き込みは失敗する（アプリ側でキュー・リトライが必要）。停止は秒単位まで縮められる |
| 二重書き込み | 移行期間中、アプリが両方のインデックスへ書く | アプリの変更、二か所の部分失敗処理 |
| 差分再インデックス | `updated_at > 再インデックス開始時刻` で一度だけ追加実行 | 時計のずれと遅れてコミットされたトランザクションを許容する必要 |

最も変更が小さいのは**短い書き込み停止**です。読み取りは生きているので利用者には見えず、書き込みはアプリのリトライやキューが吸収します。ドメインの正確性が金額に直結するなら、二重書き込みか差分再インデックスを明示的に設計してください。スキーマに対する同じ問題の一般論は[ゼロダウンタイム・スキーママイグレーション実務](/ja/posts/zero-downtime-schema-migration/)にあります。

### 4.4 エイリアスの切り替えは一回の原子的なリクエストで

アプリケーションはインデックス名ではなく**エイリアス**だけを見ます。切り替えはエイリアスを動かすことになります。

```json
POST /_aliases
{
  "actions": [
    { "remove": { "index": "products-v1", "alias": "products", "must_exist": true } },
    { "add":    { "index": "products-v2", "alias": "products", "is_write_index": true } }
  ]
}
```

- `remove` に `must_exist: true` を付けると、エイリアスがないとき黙って進まず失敗します。意図した状態でのみ切り替える安全装置です。
- `add` に `is_write_index: true` を付けるとインデックス先が新しい側へ向きます。一つのエイリアスに複数インデックスが付く状態で書き込み先を明示する方法です。
- 一回のリクエスト内のアクションはまとめて適用されます。エイリアスが一瞬消える瞬間がありません。

切り替え直後にやること：

1. `_refresh` と `number_of_replicas` の復元、`refresh_interval` を `1s` に戻す
2. `GET /products/_count` とサンプルクエリで v1・v2 の結果を比較
3. `GET /products/_alias` で書き込み先を確認
4. v1 は**すぐ消しません**。ロールバックはエイリアスを戻す一回のリクエストで済み、消したインデックスは戻せません。

```mermaid
sequenceDiagram
  participant O as 運用者
  participant E as Elasticsearch
  participant A as アプリケーション
  O->>E: 宛先インデックスを作成 新しいマッピングとシャード数
  O->>E: refresh_interval -1 replicas 0
  O->>E: POST /_reindex wait_for_completion=false
  E-->>O: task id
  O->>E: GET /_tasks/task_id で進捗を確認
  E-->>O: 完了 created と updated の件数
  O->>E: refresh と replicas と refresh_interval を復元
  O->>E: POST /_aliases で remove と add を一度に
  E-->>O: acknowledged true
  A->>E: エイリアス名で検索とインデックスを継続
```

切り替え中の遅延とエラーを見たいなら、[OpenTelemetry分散トレーシング実務設計](/ja/posts/opentelemetry-distributed-tracing-design/)のようにクライアント span にエイリアスとインデックスの版をタグとして残してください。「いつから遅くなったか」をデプロイ時刻と突き合わせるのに決定的です。

## 5. ハイブリッド検索 — RRF retriever

### 5.1 なぜスコアを足さず順位を統合するのか

BM25 のスコアは文書とクエリで尺度がばらばらで、ベクトル類似度は0〜1付近に固まります。そのまま足すと片方が他方を飲み込みます。重みを手で合わせる代わりに**順位だけ**を使うのが reciprocal rank fusion（RRF）です。

```text
score(d) = Σ over each result set q: 1 / (k + rank(q, d))
```

`rank` は1から始まり、`k` が大きいほど下位の文書の影響が増します。調整するものがほぼ無いのが RRF の利点です。

### 5.2 リクエストの形

```json
GET products/_search
{
  "retriever": {
    "rrf": {
      "retrievers": [
        { "standard": { "query": { "match": { "name_ko": "무선 이어폰" } } } },
        { "knn": { "field": "embedding", "query_vector": [0.12, -0.03, 0.88], "k": 50, "num_candidates": 200 } }
      ],
      "rank_window_size": 50,
      "rank_constant": 60
    }
  }
}
```

子リトリーバーは**二つ以上**必要です。`standard` は BM25（または ELSER などの疎ベクトル）、`knn` は密ベクトル側です。

| パラメーター | 既定 | 意味 |
|---|---|---|
| `rank_constant` | `60` | 大きいほど下位順位の影響が増す。1以上 |
| `rank_window_size` | `size`（既定10） | 子ごとに取る結果集合の大きさ。`size` 以上、1以上 |
| `weight` | `1.0` | ラップ形式（`{"retriever": {...}, "weight": 2.0}`）で子ごとに重み付け。負値不可 |
| `filter` | なし | すべての子に共通で適用されるブールフィルター |

重みはスコアに掛かります：`Σ weight_i × rrf_i`。「韓国語の形態素一致をもう少し信頼する」といった判断を一つの数値で表せます。

### 5.3 RRF でできないこと

`rrf` はリクエスト全体を包む構造なので、慣れたオプションの多くが使えません。

- 最上位の `query`・`knn` と**併用できません**（`query` か `retrievers` のどちらか）。
- **`sort`・`rescore`・`scroll` は非対応**。使えるのは集計、`from`、suggester、ハイライト、collapse、profiling です。
- `search_after` は `sort` 値が前提なので実質使えません。ページネーションは `from` で行い、上限は依然 `max_result_window`（10,000）です。
- **PIT を自分で渡さないでください。** RRF が内部で一つ作って子で共有します。外から渡すと整合性を損ないえます。

ページネーションでもう一点：`rank_window_size` の既定は `size` に結び付いているので、ページごとに `size` が変わると子の結果集合が変わり**スコアがぶれます**。ハイブリッド検索に `from` ページネーションを付けるときは `rank_window_size` を明示して固定してください。

`knn` 側の既定も知っておくと役に立ちます。`k` は既定で `size` と同じ、`num_candidates` は `1.5 × k`（最大10,000）です。`k` が `rank_window_size` より大きいと `rank_window_size` に切り詰められます。

### 5.4 運用での判断

- **ハイブリッドは無料ではありません。** 密ベクトルフィールドはインデックス時間・ディスク・メモリを一緒に増やします。部分文字列・コード・数値の照会が多いなら、そこは `standard` リトリーバーのままにしてください。
- **評価セットなしで RRF をオンにしないでください。** `rank_window_size` と `weight` は「感覚」ではなく、固定したクエリ集合と正解文書で比べるべき値です。
- **フィルターは `filter` に。** 子ごとに同じフィルターを写すと、片方だけ落としやすいです。
- **RRF のスコアは絶対値ではありません。** BM25 のように `min_score` で切ってはいけません。順位だけが意味を持ちます。

## 6. 実務チェックリスト

- [ ] 動的マッピングのままのインデックスはないか。`.keyword` が `ignore_above: 256` であることを知っているか。
- [ ] 完全一致・ソート・集計に使う文字列が256文字を超えうるか。超えるならフィールドを明示したか。
- [ ] `keyword` の `ignore_above` を8191以下にしたか。無制限の `keyword` に長い値が入らないか。
- [ ] `index.mapping.total_fields.limit`（既定1000）に届くほどフィールドが増えるインデックスか。`flattened`・`subobjects: false`・`ignore_dynamic_beyond_limit` を検討したか。
- [ ] 本番インデックスに `dynamic: strict` とテンプレートがあるか。
- [ ] `nori` でインデックスするフィールドの実際のトークンを `_analyze` で確認したか。
- [ ] `decompound_mode` の既定が `discard`（原形を捨てる）だと知っているか。
- [ ] 既定 `stoptags` から `XPN` を外していないか。`비급여`・`무상`・`미납` のような反転接頭辞がドメインにあるか。
- [ ] ユーザー辞書はファイル配布かインラインか。全ノードで同じ辞書か。
- [ ] 9.x へ上げるとき、Nori 辞書変更に対する再インデックス計画があるか。
- [ ] `from`/`size` で10,000件を超えうる画面があるか。`max_result_window` を上げる代わりに `search_after` へ移ったか。
- [ ] `search_after` のソートに一意なタイブレーカーがあるか。PIT なら `_shard_doc` に任せているか。
- [ ] 応答の `pit_id` で更新しているか。カーソル期限切れを4xxで扱うか。`DELETE /_pit` を呼んでいるか。
- [ ] 開いている PIT の数を測る指標があるか（`_nodes/stats/indices/search`）。
- [ ] 再インデックスの宛先を先に作り、マッピングとシャード数を合わせたか。元に `_source` があるか。
- [ ] 大量インデックス中に `refresh_interval: -1`・`number_of_replicas: 0` を使い、完了後に復元しているか。
- [ ] 切り替え直前の差分をどう追いつくか（書き込み停止・二重書き込み・差分再インデックス）が文書化されているか。
- [ ] エイリアス切り替えが `remove(must_exist: true)` + `add(is_write_index: true)` の一回か。ロールバック手順があるか。
- [ ] ハイブリッド検索で `rank_window_size` を固定したか。`sort`・`scroll`・`min_score` を使っていないか。
- [ ] RRF の重みを評価セットで決めたか。

## まとめ

最初の「비급여 が 급여 で検索される」問題は、設定一行の誤りではなく**既定値を読まずに本番へ載せた結果**でした。本記事の四か所はどれも同じ形をしています。

1. **マッピング** — `text` + `.keyword(256)`、Lucene の32766バイト、フィールド1000個。既定値が静かにデータを削ります。本番は `dynamic: strict` とテンプレートで固定します。
2. **アナライザー** — `decompound_mode` の既定は `discard`、既定 `stoptags` は `XPN` を消します。`_analyze` 一度でほとんどが見えます。
3. **ページネーション** — `from`/`size` は10,000件で止まります。`search_after` + PIT + `_shard_doc`、そして閉じ忘れた PIT のコストまでが一組です。
4. **切り替え** — 再インデックスはマッピングも差分もコピーしません。エイリアスは原子的に切り替え、元はロールバック用に残します。
5. **ハイブリッド** — RRF はスコアではなく順位を統合します。`sort`・`scroll` は無く、ページネーションは `from` と固定した `rank_window_size` で行います。

検索は「結果が出ていれば十分」に見える機能ですが、実際は**既定値を理解している人だけが静かに運用できる**領域です。

あわせて読みたい：[カーソルベースのページネーション実務設計](/ja/posts/cursor-pagination-design/)、[ゼロダウンタイム・スキーママイグレーション実務](/ja/posts/zero-downtime-schema-migration/)、[Redisキャッシュ実務設計](/ja/posts/redis-cache-design/)、[OpenTelemetry分散トレーシング実務設計](/ja/posts/opentelemetry-distributed-tracing-design/)。
