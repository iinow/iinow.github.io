---
layout: post
title: "カーソルベースページネーションの実務設計 — OFFSETの罠からKeysetインデックス、不透明カーソルまで"
summary: "OFFSETは「何件スキップするか」しか語りません。ページが深くなればO(N + K)で遅くなり、その間に1件登録されると境界がずれて重複や欠落が起きます。本記事では(created_at, id)のタイブレーカーを持つKeyset条件、PostgreSQLの行値比較とMySQL 8.0/8.4が正反対に動くオプティマイザの差、混合ソート方向とNULLの罠、limit + 1でCOUNT(*)を省く方法、Spring DataのWindow<T>とKeysetScrollPosition、HMACで署名した不透明カーソルAPIまでを実務の順序で整理します。"
image: /img/og/cursor-pagination-design-ja.png
image_alt: "カーソルベースページネーションの実務設計 — OFFSETの罠からKeysetインデックス、不透明カーソルまで"
category: 開発
lang: ja
ref: cursor-pagination-design
permalink: /ja/posts/cursor-pagination-design/
---

<dl class="facts">
  <div><dt>OFFSETのコスト</dt><dd>O(N<small> + K</small>)</dd></div>
  <div><dt>200万行地点</dt><dd>300<small>ms → 0.1ms</small></dd></div>
  <div><dt>次ページ判定</dt><dd>limit<small> + 1</small></dd></div>
  <div><dt>カーソル署名</dt><dd>HMAC<small>-SHA256</small></dd></div>
</dl>

## 「2ページ目の最初の記事が、1ページ目の最後の記事と同じです」

月曜の朝に問い合わせが来ます。「3ページ目で見た記事が4ページ目にありません」。再現は簡単です。一覧を見ている間に新しい記事が1件登録されると、それ以降の記事がすべて1つずつずれます。すでに読んだ記事はもう一度現れ、まだ読んでいない記事は1件だけ永久に飛ばされます。

原因は`OFFSET`が**位置**を指していることです。`OFFSET 20`は「21件目から」ではなく「先頭20件を飛ばす」という意味です。飛ばす20件が何かはリクエストの瞬間のデータで決まり、そのデータはレスポンスの瞬間にはすでに変わっているかもしれません。

カーソルベースページネーション(Keyset Pagination)は、位置ではなく**値**を覚えます。「この記事の次」ではなく「`created_at`がこの値で`id`がこの値の行の次」です。値は動かないので、新しい記事が入っても境界は揺れません。

本記事はこの順で進みます。OFFSETが壊れる2つの軸(コストと整合性)、KeysetのSQLとインデックス、PostgreSQLとMySQLが**正反対**に動く地点、ソート方向と`NULL`の罠、`limit + 1`で`COUNT(*)`を消す方法、Spring Dataの`Window<T>`と`KeysetScrollPosition`、そしてカーソルの値をそのまま露出しない不透明カーソルAPIの設計です。

## 1. OFFSETの2つの限界

### 1.1 読んで捨てるコスト — O(N + K)

```sql
SELECT id, title, created_at
  FROM post
 ORDER BY created_at DESC
 LIMIT 20 OFFSET 20000;
```

このクエリは20件を返すために**20,020件を読みます**。インデックスを使っても同じです。インデックススキャンは整列済みのリーフを先頭から20,020個たどり、先頭の20,000個を捨てます。ソートがメモリで起きればさらに悪化します — `EXPLAIN (ANALYZE)`に`Sort Method: external merge Disk:`が出る瞬間です。

コストはページ番号に比例します。1ページ目は21件、1,000ページ目は20,021件、100,000ページ目は2,000,021件です。200万行の地点では、同じ条件のOFFSETページは300msを超え、Keysetで同じ地点を引くと0.1ms程度です。絶対値はハードウェアと行幅で変わりますが、形は変わりません — **OFFSETは線形、Keysetは定数**です。

一覧画面が「全12万件、6,000ページ」を出す必要があるなら、話がもう1つ増えます。ページごとに`COUNT(*)`を回す必要があり、そのコストはページ数だけ繰り返されます。

```sql
-- ページをめくるたびに条件全体を数え直すクエリ
SELECT COUNT(*) FROM post WHERE board_id = 7 AND deleted_at IS NULL;
```

### 1.2 データのずれ — 重複表示と欠落

整合性の問題はもっと静かで、もっと厄介です。

```mermaid
sequenceDiagram
  participant U as ユーザー
  participant API as APIサーバー
  participant DB as PostgreSQL
  U->>API: 1ページ目 offset 0 limit 3
  API->>DB: ORDER BY created_at DESC LIMIT 3 OFFSET 0
  DB-->>API: A, B, C
  Note over U,DB: その間に新しい記事Nが先頭に登録
  U->>API: 2ページ目 offset 3 limit 3
  API->>DB: ORDER BY created_at DESC LIMIT 3 OFFSET 3
  DB-->>API: C, D, E
  Note over U: Cを2回見て Nは見られない
```

逆方向も同じです。1ページ目を見たあと先頭の記事が1件削除されると、2ページ目は1つ手前にずれてDではなくEから始まり、Dはどのページにも現れません。ユーザーは「記事が消えた」と感じ、運用側には再現しないバグ報告が届きます。

これをデータのずれ(Data Drift)と呼びます。ソート基準が`updated_at`のように**変わる値**なら、挿入も削除もなくても同じことが起きます。1件を編集して先頭に上がれば、下にあった記事が1つずつずれます。

## 2. Keyset — 「ここから」を条件に移す

Keysetは最後に見た行のソート値をそのまま`WHERE`に入れます。

```sql
-- 1ページ目: 条件なし、ソートのみ
SELECT id, title, created_at
  FROM post
 WHERE board_id = 7
 ORDER BY created_at DESC, id DESC
 LIMIT 21;

-- 次のページ: 最後の行の(created_at, id)を条件に
SELECT id, title, created_at
  FROM post
 WHERE board_id = 7
   AND (created_at, id) < ('2026-12-05 09:00:00+09', 1042)
 ORDER BY created_at DESC, id DESC
 LIMIT 21;
```

`LIMIT 21`は書き間違いではありません。20件だけ返し、残り1件は「次があるか」の判定にだけ使います(6節)。

### 2.1 タイブレーカーがないと行が消える

最も多い実装ミスは`created_at`だけで条件を書くことです。

```sql
-- 同じ時刻の行が一部、永久に欠落します
WHERE created_at < '2026-12-05 09:00:00+09'
ORDER BY created_at DESC
LIMIT 20;
```

`created_at`が同じ行が5件あり、そのうち3件を見たとします。次のページは`created_at < ...`なので、**残り2件を飛ばします**。同じ時刻に5件入ることはよくあります。バッチが一括で入れる、マイクロ秒以下を切り捨てて保存する、時計の分解能が低い — どれでも起きます。

ソートキーは必ず**全順序(total order)** を作らなければなりません。そのために一意な`id`を付けます。

```sql
ORDER BY created_at DESC, id DESC          -- ソート
WHERE (created_at, id) < ($1, $2)          -- カーソル
```

ソートとカーソルの列順・方向は**完全に一致**している必要があります。`ORDER BY created_at DESC, id DESC`なのにカーソルを`(created_at, id) > (...)`にすると方向が逆転し、1ページ目を返し続けます。このミスはビルドもテストも通り、無限スクロールの「もっと見る」が先頭に戻ったときにだけ現れます。

PKにUUIDを使うなら、ソート可能なUUIDv7がタイブレーカーに向いています。ランダムなUUIDv4はソートキーに不適切です — インデックスの断片化とともに、ページ境界が毎回散らばります。

### 2.2 インデックスがそのままクエリ

Keysetの性能はすべてインデックスから出ます。ソートと同じ順序・方向の複合インデックスがなければ、DBは条件を満たす行を探すために結局広く走査します。

```sql
CREATE INDEX idx_post_board_created_id
    ON post (board_id, created_at DESC, id DESC);
```

- **フィルタ列を先頭に置きます。** `board_id = 7`が常に付くなら`(board_id, created_at DESC, id DESC)`が正解です。`(created_at, id)`だけだと、インデックスは使うものの掲示板の条件を後から適用します。
- **方向をインデックスに書きます。** PostgreSQLは逆向きスキャンもできるので昇順の`(created_at, id)`でも`DESC`ソートを賄えますが、混合方向(4節)では話が変わります。
- **ソートキーは`NOT NULL`でなければなりません。** 4節の`NULL`問題に直結します。

## 3. PostgreSQL — 行値比較がインデックスに降りる

PostgreSQLでは2節の`(created_at, id) < ($1, $2)`がそのままインデックス条件になります。

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, title, created_at
  FROM post
 WHERE board_id = 7
   AND (created_at, id) < ('2026-12-05 09:00:00+09', 1042)
 ORDER BY created_at DESC, id DESC
 LIMIT 21;
```

```text
Limit  (cost=0.43..86.90 rows=21 width=64) (actual time=0.031..0.148 rows=21 loops=1)
  ->  Index Scan using idx_post_board_created_id on post
        (cost=0.43..41325.10 rows=10000 width=64) (actual time=0.029..0.144 rows=21 loops=1)
        Index Cond: (ROW(created_at, id) < ROW('2026-12-05 09:00:00+09'::timestamptz, 1042))
        Buffers: shared hit=4
Execution Time: 0.181 ms
```

読んだバッファは4つです。ページがどれだけ深くても4つ前後です。これがKeysetのすべてです。

### 3.1 同じ意味のOR展開式はFilterに落ちる

「読みやすく」条件を展開して書くことがよくあります。

```sql
WHERE created_at < '2026-12-05 09:00:00+09'
   OR (created_at = '2026-12-05 09:00:00+09' AND id < 1042)
```

意味は同じですがプランが変わります。

```text
Limit  (cost=0.43..4127.00 rows=21 width=64) (actual time=0.041..6.902 rows=21 loops=1)
  ->  Index Scan using idx_post_board_created_id on post
        Filter: ((created_at < '...'::timestamptz) OR ((created_at = '...'::timestamptz) AND (id < 1042)))
        Rows Removed by Filter: 118420
Execution Time: 7.024 ms
```

`Index Cond`ではなく`Filter`です。インデックスは`board_id = 7`の区間を走査し、その上で行ごとに条件を評価します。`Rows Removed by Filter: 118420`は**11万8千件のインデックス項目を読んで捨てた**という意味です。ページ境界がたまたま21件を早く満たせば速く見え、条件の薄いページではOFFSETと変わりません。

まとめると、PostgreSQLでは**行値比較が正解でOR展開式が罠**です。プランナのバージョン・統計・選択度によってはOR形も`BitmapOr`など別の形に解けるので、結論は常に`EXPLAIN (ANALYZE, BUFFERS)`で確認してください。判断は3行です — `Index Scan`か、`Index Cond`に`ROW(...)`があるか、`Rows Removed by Filter`が小さいか。

## 4. MySQL 8.0/8.4 — まったく逆

ここが本記事で最も実務的な罠です。**MySQLでは同じ行値比較がインデックスレンジに最適化されません。**

MySQL 8.0/8.4のマニュアル10.2.1.22「Row Constructor Expression Optimization」は、`PRIMARY KEY(c1, c2, c3)`のテーブルで次の例を示します。

```sql
-- (1) 行コンストラクタ: インデックスの前方部分しか使わない
SELECT * FROM t1 WHERE c1 = 1 AND (c2, c3) > (1, 1);
-- type: ref, key_len: 4  <- c1 のみ、c2・c3 は行ごとに比較

-- (2) 展開式: インデックス全体をレンジとして使う
SELECT * FROM t1 WHERE c1 = 1 AND (c2 > 1 OR ((c2 = 1) AND (c3 > 1)));
-- type: range, key_len: 12 <- c1・c2・c3 すべて使用
```

`key_len`が4から12に増えたことが要点です。(1)は`c1`の区間を走査しながら`(c2, c3)`を**行ごとに**比較し、(2)はインデックス上で開始位置を探してそこから読みます。マニュアルは続けて「行コンストラクタを`AND`/`OR`式と混ぜず、どちらか一方だけを使うように」と結んでいます。

したがってMySQLではこう書きます。

```sql
SELECT id, title, created_at
  FROM post
 WHERE board_id = ?
   AND (created_at < ?
        OR (created_at = ? AND id < ?))
 ORDER BY created_at DESC, id DESC
 LIMIT ?;
```

確認は`EXPLAIN`の3つの欄です。

```text
type: range
key: idx_post_board_created_id
rows: 21  (走査予定行数がページサイズに近い)
```

注意点がいくつかあります。

- **MySQL 8.0から`DESC`インデックスが実際に効きます。** 5.7では`DESC`キーワードが無視され、昇順で保存されていました。`ORDER BY created_at DESC, id DESC`に合うインデックスを使うには8.0以降が必要です。
- **`OR`条件はインデックスレンジを2つの区間に分けます。** `created_at < ?`の区間と`created_at = ? AND id < ?`の区間です。オプティマイザが統合して読むか`EXPLAIN`で確認してください。`type`が`ALL`ならインデックスがないか、条件が関数で包まれています。
- **`ORDER BY`と`LIMIT`が残るとソートのコストが乗ります。** `Extra`に`Using filesort`が出れば、インデックスが整列まで賄えていません。

**結論: 同じSQLを2つのDBで共有しないでください。** PostgreSQLは`(a, b) < ($1, $2)`、MySQLは`a < ? OR (a = ? AND b < ?)`です。マイグレーションのとき、Keysetクエリは必ず`EXPLAIN`を見直すリストに入れてください。

```mermaid
flowchart TB
  subgraph PG["PostgreSQL"]
    P1["(created_at, id) < ($1, $2)"] --> P2["Index Cond<br/>idx_post_board_created_id"]
    P3["created_at < $1<br/>OR (created_at = $1 AND id < $2)"] --> P4["Filter<br/>Rows Removed by Filter"]
    P2 --> P5["バッファ4つ · 0.18ms"]
    P4 --> P6["インデックス11万件を読んで捨てる · 7ms"]
  end
  subgraph MY["MySQL 8.0 / 8.4"]
    M1["(created_at, id) < (?, ?)"] --> M2["type: ref<br/>key_len が前方列まで"]
    M3["created_at < ?<br/>OR (created_at = ? AND id < ?)"] --> M4["type: range<br/>key_len 全体"]
  end
  P5 --> X["EXPLAIN で確認<br/>Index Cond · type · rows"]
  P6 --> X
  M2 --> X
  M4 --> X
```

## 5. ソート方向とNULL

### 5.1 方向を混ぜると行値比較がずれる

`ORDER BY created_at DESC, id ASC`のように方向を混ぜたい要件があります。「新しい順、同時刻なら古いIDが先」という方針です。このとき`(created_at, id) < ($1, $2)`は辞書式比較なので、その整列順と合いません。

- 1ページ目は`DESC, ASC`で並ぶのに、カーソルは`DESC, DESC`基準で切ります。2ページ目で同じ時刻の行が再び現れるか、飛ばされます。
- プランナもこの条件をインデックス条件にしにくくなります。`(created_at DESC, id ASC)`のインデックスを作っても、`ROW(...)`比較は列順の辞書式なので、2番目のキーの方向が逆だと前方部分だけがインデックス条件になります。

解決は2つです。**ソート方向を統一**する(`DESC, DESC`または`ASC, ASC`)か、本当に混ぜるなら**`UNION ALL`で2つの枝に分けます**。

```sql
-- created_at DESC, id ASC を守る場合: 同時刻の区間と、それより古い区間を分けて引く
(SELECT id, created_at FROM post
  WHERE created_at = $1 AND id > $2
  ORDER BY id ASC
  LIMIT 21)
UNION ALL
(SELECT id, created_at FROM post
  WHERE created_at < $1
  ORDER BY created_at DESC, id ASC
  LIMIT 21)
ORDER BY created_at DESC, id ASC
LIMIT 21;
```

```mermaid
flowchart TB
  A["ソートキー2つ"] --> B{"方向は同じか"}
  B -->|"同じ - DESC, DESC"| C["行値比較1回<br/>インデックス (a DESC, b DESC)"]
  B -->|"混在 - DESC, ASC"| D{"必ず混ぜるか"}
  D -->|"いいえ"| E["同じ方向に統一"]
  D -->|"はい"| F["UNION ALL 2分岐<br/>各分岐は単一方向"]
  C --> G{"ソート列に NULL があるか"}
  E --> G
  F --> G
  G -->|"ない - NOT NULL"| H["そのまま進む"]
  G -->|"ある"| I["NOT NULL にするか<br/>COALESCE + 式インデックス"]
  I --> H
```

### 5.2 NULLは比較をUNKNOWNにする

`created_at`や`updated_at`に`NULL`が入り得るなら、Keysetは静かに壊れます。

```sql
SELECT (NULL::timestamptz, 5) < ('2026-12-05'::timestamptz, 10);
-- 結果: NULL (UNKNOWN)
```

`WHERE`は`UNKNOWN`を`FALSE`と同じに扱うので、その行は結果から落ちます。`updated_at IS NULL`の行が1件あれば、その行はどのカーソルからも到達できません。さらに`NULL`の整列位置はDBと方向ごとの既定値に従います(PostgreSQLは`DESC`で既定が`NULLS FIRST`)。ページ境界は1ページ目か2ページ目のどこかですれます。

Spring Dataのドキュメントも同じ理由で、**Keyset-Filteringはソート属性が`NOT NULL`でなければならない**と明記しています。ストアごとの`NULL`比較の挙動とインデックス利用条件のためです。

選択肢は3つです。

1. **列を`NOT NULL`にします。** 最善です。既定値(`DEFAULT now()`)とバックフィルで解決します。
2. **`COALESCE`で整列し、式インデックスを作ります。** `ORDER BY COALESCE(updated_at, 'epoch') DESC, id DESC`と`CREATE INDEX ... ON post ((COALESCE(updated_at, 'epoch')) DESC, id DESC)`。インデックス定義とクエリの式が**文字単位で同じ**でなければプランナは一致させません。
3. **カーソルに`NULL`かどうかを含めます。** `(is_null, created_at, id)`の3列比較です。動きますがカーソルが大きくなり、すべてのクエリに同じ規則を強制することになります。

## 6. hasNextはlimit + 1、COUNT(*)は忘れる

総件数を画面に必ず出す必要がなければ、ページごとに`COUNT(*)`を回す理由はありません。Keysetでは「次があるか」だけ分かれば十分です。

```java
int size = 20;
List<PostRow> rows = query.fetch(cursor, size + 1);   // 1件多く読む

boolean hasNext = rows.size() > size;
if (hasNext) {
    rows = rows.subList(0, size);                     // レスポンスからは切り落とす
}
ScrollCursor next = hasNext ? ScrollCursor.of(rows.get(size - 1)) : null;
```

`COUNT(*)`が高い理由は明確です。条件に合う**全体**のインデックス区間を数えるので、ページの深さに関係なく毎回同じコストがかかります。1,200万件の掲示板で6,000ページをめくる画面があれば、その画面は一覧を描く時間より総件数を数える時間のほうが長くなります。

総件数が本当に必要なら、こう分けます。

- **概算で足りるなら**統計から取ります。PostgreSQLは`pg_class.reltuples`(VACUUM/ANALYZE後に更新)や`EXPLAIN`の`rows`推定値、MySQLは`information_schema.TABLES.TABLE_ROWS`(InnoDBの推定値)を使います。
- **正確な値が必要なら**キャッシュします。掲示板ごとのカウンタテーブルを置き、投稿・削除のトランザクションで増減させるか、Redisのカウンタを定期的に再計算します。トランザクション内で更新すれば一覧と総件数が一瞬ずれ、外で更新すれば一覧が先に見えます。どちらでも画面には「約12万件」と書くほうが正直です。
- **正確な値が1ページ目だけ必要なら**最初のリクエストでだけ`COUNT(*)`を回し、その数をカーソルに載せます。

## 7. Spring Data JPA — Window&lt;T&gt;とKeysetScrollPosition

Spring Data 3.1から`Window<T>`と`KeysetScrollPosition`があり、Keyset条件を自分で組み立てなくても済みます。

```java
public interface PostRepository extends Repository<Post, Long> {

    // ソートはメソッド名に、カーソルは ScrollPosition で
    Window<Post> findFirst20ByBoardIdOrderByCreatedAtDescIdDesc(Long boardId,
                                                                KeysetScrollPosition position);
}
```

```java
@Service
public class PostFeedService {

    private final PostRepository posts;

    public PostFeedService(PostRepository posts) {
        this.posts = posts;
    }

    public FeedResponse page(Long boardId, ScrollPosition position) {
        // position がなければ最初のウィンドウ。ScrollPosition.keyset() が「先頭」を意味する
        KeysetScrollPosition start = position instanceof KeysetScrollPosition k
                ? k
                : ScrollPosition.keyset();

        Window<Post> window = posts.findFirst20ByBoardIdOrderByCreatedAtDescIdDesc(boardId, start);

        List<Post> items = window.getContent();                 // 最大20件
        boolean hasNext = window.hasNext();                     // 次のウィンドウがあるか
        ScrollPosition next = hasNext
                ? window.positionAt(items.size() - 1)           // 最後に返した行の位置
                : null;

        return new FeedResponse(items, next, hasNext);
    }
}
```

`window.getContent()`が20件より少なければ、それが最後のウィンドウです。`window.isLast()`でも同じ判断ができます。受け取った`ScrollPosition`をそのまま次のリクエストに渡せば、位置は排他的なので「その行の次」から始まります。

### 7.1 ドキュメントが明記している制約

- **ソート属性は`NOT NULL`でなければなりません。** 5.2節の`NULL`問題そのものです。nullableな列でKeysetを回すと「予期しない結果」になると警告しています。
- **ソートに使った属性はクエリ結果に必ず含めなければなりません。** エンティティをそのまま使えば問題ありませんが、インターフェースやDTOのプロジェクションでは`created_at`と`id`を落としがちです。落とすとカーソル抽出の段階で失敗します。
- **ソートにPKが自動で付きます。** ドキュメントによれば、Keysetの仕組みがソート順に主キー(複合キーなら残りの部分も)を加えて結果を一意にします。2.1節のタイブレーカーをフレームワークが代わりに入れてくれるわけです。それでも**インデックスは自分で作る必要があります**。自動で付くのは整列条件であってインデックスではありません。
- **`Sort`を動的に渡すときは注意します。** リクエストごとにソートを変えると、インデックスもその組み合わせを賄う必要があり、ソートキーの集合が変われば以前のカーソルは意味を失います。カーソルにソート仕様のハッシュを入れる(8節)ほうが安全です。

### 7.2 生のSQLのほうが良い場合

`Window`は派生クエリとよく合います。次の場合は8節のカーソルを自分で作るほうが適しています。

- 結合・`GROUP BY`・ウィンドウ関数が混ざり、ソートキーを射影に自然に入れにくい
- 検索条件を動的に組み立てる(QueryDSL、Criteria)
- 複数のDBを同時にサポートする必要がある(3・4節の文法差を自分で扱う)
- カーソルを外部に露出する(不透明カーソル、署名、有効期限)

## 8. 不透明カーソル — 値を隠し、署名で固定する

`nextCursor`に`"2026-12-05T09:00:00Z|1042"`をそのまま入れれば楽です。代わりに3つを失います。

1. **改ざん可能性** — クライアントが任意の値を入れ、任意の地点から取得します。認可がカーソルの値に依存しているなら、そのまま穴になります。
2. **フィルタ変更の検知不能** — `board_id=7`で受け取ったカーソルを`board_id=8`のリクエストにそのまま使うと、別の掲示板の途中から取得します。ユーザーには「掲示板を変えたら記事が半分しか出ない」と見えます。
3. **内部スキーマの露出** — 列名・型・整列方法がAPIの契約になってしまいます。ソートキーを変えた瞬間に後方互換が壊れます。

解決は**Base64URLエンコード + HMAC-SHA256署名**です。

```json
{
  "items": [
    { "id": 1042, "title": "カーソルベースページネーションの実務設計", "createdAt": "2026-12-05T09:00:00Z" }
  ],
  "nextCursor": "djF8MjAyNi0xMi0wNVQwOTowMDowMFp8MTA0MnxzaGEyNTY6OWYzYzFkfDdmYTNmYzJh",
  "hasNext": true
}
```

カーソルの内側は、URL-safe Base64で包む前はこうなっています。

```text
v1|2026-12-05T09:00:00Z|1042|sha256:9f3c1d...|1764973200|9c1f4a...
   ↑ バージョン ↑ ソートキー値   ↑ id ↑ フィルタハッシュ ↑ 期限(epoch) ↑ HMAC
```

```java
public final class CursorCodec {

    private static final String VERSION = "v1";
    private static final char SEP = '|';

    private final Mac mac;          // HmacSHA256、鍵はKMS/環境変数から
    private final Clock clock;

    public String encode(Instant createdAt, long id, String filterHash) {
        long exp = clock.instant().plus(Duration.ofHours(24)).getEpochSecond();
        String payload = String.join(String.valueOf(SEP),
                VERSION, createdAt.toString(), Long.toString(id), filterHash, Long.toString(exp));

        byte[] sig = mac.doFinal(payload.getBytes(StandardCharsets.UTF_8));
        String signed = payload + SEP + HexFormat.of().formatHex(sig);

        return Base64.getUrlEncoder().withoutPadding()
                .encodeToString(signed.getBytes(StandardCharsets.UTF_8));
    }

    public Cursor decode(String raw, String expectedFilterHash) {
        String signed = new String(
                Base64.getUrlDecoder().decode(raw), StandardCharsets.UTF_8);

        int cut = signed.lastIndexOf(SEP);
        if (cut < 0) throw CursorException.invalid();

        String payload = signed.substring(0, cut);
        byte[] given = HexFormat.of().parseHex(signed.substring(cut + 1));
        byte[] expected = mac.doFinal(payload.getBytes(StandardCharsets.UTF_8));

        // 長さでタイミングが漏れないよう定数時間比較
        if (!MessageDigest.isEqual(given, expected)) throw CursorException.invalid();

        String[] parts = payload.split("\\" + SEP, -1);
        if (parts.length != 5) throw CursorException.invalid();
        if (!VERSION.equals(parts[0])) throw CursorException.stale();
        if (clock.instant().getEpochSecond() > Long.parseLong(parts[4])) throw CursorException.expired();
        if (!parts[3].equals(expectedFilterHash)) throw CursorException.filterMismatch();

        return new Cursor(Instant.parse(parts[1]), Long.parseLong(parts[2]));
    }
}
```

設計で決めることです。

- **フィルタハッシュを署名対象に入れます。** `board_id`、`q`、`tag`のような条件を正規化(整列・小文字化)してSHA-256した値をカーソルに入れ、リクエストごとに再計算して比較します。変わっていれば`400 invalid_cursor`とともに1ページ目から読み直させます。
- **バージョンを入れます。** `v1`がないと、後でソートキーを変えたときに古いカーソルを区別できません。
- **有効期限を入れます。** カーソルは読み取り専用でサーバー状態を持たないため長生きしても危険は小さいですが、データ保持方針(例: 90日)より長いカーソルは意味がありません。期限切れは`410 gone`で返し、最初から読み直させます。
- **署名鍵をローテーションします。** 鍵IDをカーソルに入れないと、鍵を変えた瞬間にすべてのカーソルが無効になります。それがデプロイと同義なら構いませんが、通常は`v1|kid|...`のように鍵IDも一緒に署名します。
- **`500`で返しません。** 不正なカーソルはクライアントエラーです。`400`に`{"code":"invalid_cursor","message":"一覧を最初から読み直してください"}`のように復旧方法を入れます。

```mermaid
flowchart TB
  A["GET /posts?boardId=7&cursor=..."] --> B["Base64URL デコード"]
  B --> C{"HMAC-SHA256<br/>署名一致"}
  C -->|"不一致"| E["400 invalid_cursor<br/>1ページ目から"]
  C -->|"一致"| D{"フィルタハッシュ一致<br/>board_id・q・tag"}
  D -->|"不一致"| E
  D -->|"一致"| V{"期限切れ"}
  V -->|"はい"| G["410 gone<br/>最初から読み直し"]
  V -->|"いいえ"| F["Keyset 条件を組み立て<br/>created_at, id"]
  F --> H["LIMIT size + 1"]
  H --> I{"行数 > size"}
  I -->|"いいえ"| J["hasNext false<br/>nextCursor null"]
  I -->|"はい"| K["最後の行を切り落とす<br/>nextCursor 発行"]
  J --> L["応答 items · nextCursor · hasNext"]
  K --> L
```

### 8.1 カーソルが壊れる瞬間

- **ソートキーを変えました。** `created_at`基準のカーソルを`like_count`の整列に使うと、署名は合っていても意味が違います。ソート仕様も署名対象に入れてください。
- **カーソルをキャッシュしました。** CDNやプロキシが`cursor`ごとに応答をキャッシュすると、同じカーソルに別の一覧が返ります。`Cache-Control: private, no-store`にするか、カーソルをリクエスト本文に移してください。
- **カーソルをログに残しました。** カーソル自体は秘密ではない設計が正しいです(署名が改ざんを防ぎます)。ただしフィルタハッシュがユーザーの条件を明かすので、検索語が機微なら本文に置きます。
- **ソート値が変わる列です。** `updated_at`で整列すると1.2節のずれがKeysetでも再現されます。カーソルが指す値が変われば、その行は別の位置に移動します。不変の列(`created_at`、`id`)で整列するか、変更で順序が変わってもよいと製品が認める必要があります。

## 9. 実務チェックリスト

| 項目 | 確認方法 |
|---|---|
| 条件がインデックスに降りるか | PostgreSQL `EXPLAIN (ANALYZE, BUFFERS)`の`Index Cond`、MySQL `EXPLAIN`の`type: range` |
| ソートキーが一意か | `ORDER BY`にPKまたは一意列を含む |
| ソートキーが`NOT NULL`か | `information_schema.columns.is_nullable`、マイグレーションで`SET NOT NULL` |
| 方向が統一されているか | `ORDER BY a DESC, b DESC`、または`UNION ALL`分岐 |
| 総件数を毎回数えていないか | クエリログから`COUNT(*)`を除去 |
| ページサイズに上限があるか | `size`最大100、超過は`400`またはクランプ |
| カーソルが署名されているか | 署名のないBase64を改ざんして`400`を確認 |
| フィルタ変更を検知するか | 別の`board_id`で同じカーソルを送って`400`を確認 |
| 深いページの悪用を防ぐか | カーソルを使えないクライアントの`OFFSET`上限、[Rate Limiting](/ja/posts/api-rate-limiting-design/) |

深いページはそれ自体が攻撃面です。`OFFSET 1000000`を繰り返せば、サーバーは毎回100万件を読みます。キャッシュのないOFFSET一覧は[API Rate Limitingの実務設計](/ja/posts/api-rate-limiting-design/)の保護対象です。

## 10. よく踏む罠

- **`created_at`だけでカーソルを作る** — 同じ時刻の行が永久に欠落します。`id`をタイブレーカーに入れてください。
- **ソートとカーソルの方向が違う** — 1ページ目を無限に繰り返すか、2ページ目で同じ行が再び出ます。
- **インデックスの列順がフィルタと逆** — `(created_at, id)`しかなくフィルタが`board_id`なら、インデックスは使うものの条件が広く残ります。
- **PostgreSQLにOR展開式を使う** — `Filter`に落ちて`Rows Removed by Filter`が膨らみます。
- **MySQLに行値比較を使う** — `type: ref`となり前方列までしかインデックスを使いません。
- **`NULL`許容列で整列する** — カーソルが`UNKNOWN`になり行が消えます。
- **毎ページ`COUNT(*)`** — 最も遅いクエリが一覧のたびに付いてきます。
- **`limit + 1`なしで`hasNext`を推測する** — 最後のページで「もっと見る」がもう一度出て空の一覧が返ります。
- **カーソルをそのまま露出する** — 改ざん・フィルタ不一致・スキーマ結合が一度に来ます。
- **カーソルの期限・バージョンがない** — ソートを変えるデプロイのたびに古いカーソルが静かに誤った結果を返します。
- **`size`の上限がない** — `size=100000`の1回でDBが止まります。
- **ソート値が変わる列を使う** — `updated_at`のKeysetはOFFSETと同じずれを再現します。

## まとめ

- `OFFSET`は位置を、カーソルは値を指します。位置は動き、値は動きません。ページが深くなるほどOFFSETは`O(N + K)`、Keysetは定数です。
- カーソルは**一意キーを含む全順序**でなければなりません。`ORDER BY created_at DESC, id DESC`と`(created_at, id) < ($1, $2)`を1組で使ってください。
- **PostgreSQLは行値比較、MySQLはOR展開式**です。正反対なので同じSQLを共有せず、マイグレーションのたびに`EXPLAIN`を見直してください。
- **方向は統一し、`NULL`はなくしてください。** 混ぜるなら`UNION ALL`、`NULL`があるなら`NOT NULL`強制か`COALESCE` + 式インデックスです。
- **`hasNext`は`limit + 1`、総件数はキャッシュか推定で。** 一覧画面で最も高いクエリが`COUNT(*)`であることはよくあります。
- **カーソルは署名して外に出してください。** バージョン・フィルタハッシュ・期限を署名対象に入れれば、改ざんと条件変更とデプロイ衝突を一度に防げます。

ページネーションは一覧APIで最初にボトルネックになる場所であり、同時に最後まで直されない場所でもあります。最初に30分かけてインデックスとカーソルの形を決めておけば、3年後にページの深さで起きる障害を先に買うことになります。

---

あわせて読みたい: [PostgreSQL 19 — REPACKからpg_plan_adviceまで](/ja/posts/postgresql-19/)、[API冪等キーの実務設計](/ja/posts/idempotency-key-design/)、[API Rate Limitingの実務設計](/ja/posts/api-rate-limiting-design/)。
