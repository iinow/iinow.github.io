---
layout: post
title: "PostgreSQLインデックス設計：B-Tree・Covering・部分・GIN・BRINとHOTのトレードオフ"
summary: "インデックスは増やすほど速くなりません。複合インデックスの列順（ESR）と式インデックスの罠、INCLUDEがHOTを壊す理由、GINのpending listによる遅延の振れ、BRINの相関係数、EXPLAIN BUFFERSの読み方まで実務目線で整理します。"
image: /img/og/postgresql-index-design-ja.png
image_alt: "PostgreSQLインデックス設計：B-Tree・Covering・部分・GIN・BRINとHOTのトレードオフ"
category: 開発
lang: ja
ref: postgresql-index-design
permalink: /ja/posts/postgresql-index-design/
---

<dl class="facts">
  <div><dt>複合インデックス順序</dt><dd>ESR</dd></div>
  <div><dt>GIN ペンディングリスト</dt><dd>4<small>MB</small></dd></div>
  <div><dt>BRIN ページ範囲</dt><dd>128</dd></div>
  <div><dt>相関係数</dt><dd>0.9</dd></div>
</dl>

## 「インデックスを3つ足したら、バッチが3倍遅くなった」

注文参照APIが遅いという報告を受けて、インデックスを3つ追加しました。`CREATE INDEX CONCURRENTLY`で3分で終わり、参照は120msから8msに縮みました。翌朝、同じサービスの決済バッチが3倍遅くなっていました。

原因はインデックスの不足ではありませんでした。新しく作った3つが、それぞれ別の形で書き込み経路を邪魔していました。

1. `INCLUDE`にリクエストごとに変わる列を入れました。その瞬間から`orders`のすべての`UPDATE`がHOTアップデートではなくなり、更新のたびにインデックスエントリが増えました。
2. 部分インデックスは述語と実際のクエリ条件がずれていて、一度も選ばれていませんでした。サイズと書き込みコストだけが残りました。
3. 時刻列に張ったBRINは、バックフィルで物理順序が崩れた時点から`Rows Removed by Index Recheck`が爆発しました。

どれも「インデックスの種類を間違えた」というより、**インデックスを作ったあとに確認しなかった**という同じ失敗でした。

この記事は種類を並べる代わりに、実務で確かめる順番で整理します。どの列順で作るか（B-Tree）、ヒープを読まずに済ませるには何が必要か（Covering・Visibility Map・HOT）、一部の行だけをインデックスするか（部分）、転置インデックスを使うか（GIN）、物理順序に賭けるか（BRIN）、そして最後に、作ったインデックスが本当に使われているかをどう確認するか（EXPLAIN・統計ビュー）です。

キーセットページネーション用の複合インデックスは[カーソルベースのページネーション実務設計](/ja/posts/cursor-pagination-design/)で、無停止でインデックスを作成・削除する手順は[無停止スキーママイグレーション実務設計](/ja/posts/zero-downtime-schema-migration/)で詳しく扱っています。ここでは「どのインデックスを作るか」と「そのインデックスに仕事をさせるには何が必要か」に絞ります。

## 1. B-Tree — 列順が性能を決める

### 1.1 等価 → ソート → 範囲（ESR）

B-Treeは宣言した列順に並んだ構造です。したがって、クエリに役立つ形もその順序に縛られます。よくあるクエリから見ます。

```sql
-- 自分の注文、直近30日、新しい順に20件
SELECT id, total_amount, created_at
FROM orders
WHERE user_id = $1
  AND created_at >= now() - interval '30 days'
ORDER BY created_at DESC
LIMIT 20;
```

候補は2つです。

```sql
-- A: 等価条件を先、ソートと範囲を後
CREATE INDEX CONCURRENTLY orders_user_created_idx
  ON orders (user_id, created_at DESC);

-- B: ソート列を先、等価条件を後
CREATE INDEX CONCURRENTLY orders_created_user_idx
  ON orders (created_at DESC, user_id);
```

Aなら、インデックス内で`user_id = 42`の区間に入り、その中で既に`created_at`降順に並んだ先頭20件だけを読みます。ソートの工程はありません。

```
Index Scan using orders_user_created_idx on orders
  Index Cond: ((user_id = 42) AND (created_at >= (now() - '30 days'::interval)))
  Buffers: shared hit=6
```

Bだと、インデックスが保証する順序は`created_at`基準です。直近30日の区間をたどりながら毎回`user_id`を確認するので、そのユーザーの注文が少なければ読む量が桁違いになります。

```
Index Scan using orders_created_user_idx on orders
  Index Cond: (created_at >= (now() - '30 days'::interval))
  Filter: (user_id = 42)
  Rows Removed by Filter: 18342
```

つまり順序は**等価（Equality）→ ソート（Sort）→ 範囲（Range）**です。理由は単純で、インデックスは先頭列が等しい区間の中でだけ、後続列の順序を保証します。等価条件で区間を先に狭めればその中で整列が保たれ、ソートの次に範囲条件が来れば「整列済みの流れから範囲を切り出す」形になって`LIMIT`まで一度で終わります。逆に範囲条件をソートより前に置くと、その後ろの整列保証が失われます。

よくある誤解が2つあります。

- **「選択性の高い列を前に置く」** は等価条件どうしの比較でのみ正しい話です。等価列の間では順序はほとんど性能に影響しません（どちらでも1つの区間に絞れます）。一方、ソート列や範囲列を等価列より前に置くと上のBになります。
- **「先頭列に条件がないとインデックスは使えない」** はPostgreSQL 18で少し変わりました。PG 18の**skip scan**は、先頭列に条件がなくても、その列のdistinct値が少なければ値を1つずつ飛ばしながら後続列の条件でたどります。たとえば`(status, created_at)`のインデックスは、`WHERE created_at >= ...`だけのクエリでも`status`が3〜4種類なら使えます。ただしこれは**設計の代わりになる安全網ではありません。** 先頭列のdistinct値が増えればプランナはまた諦め、飛ばす回数だけコストも増えます。設計はESRで行ってください。

もう1つ。等価条件のある値がテーブルの大きな割合を占める場合（例：`status = 'DONE'`が95%）、プランナはインデックスを捨てて順次スキャンを選びます。これはバグではなく、ほぼ正解の判断です。そうしたクエリは通常のインデックスではなく、3節の部分インデックスで解きます。

### 1.2 関数で包んだ列はインデックスを使えない

インデックスがあるのに使われない代表例です。

```sql
SELECT count(*) FROM events
WHERE DATE(created_at) = DATE '2026-12-01';
```

`created_at`にインデックスがあっても、このクエリは使えません。プランナが必要とする値が「`created_at`の値」ではなく「`date(created_at)`の値」で、インデックスには元の値しか並んでいないため、すべての行に関数を適用して比べる以外に方法がありません。実行計画には`Seq Scan`と`Filter: (date(created_at) = '2026-12-01'::date)`が出ます。

解決は2つで、順番が重要です。

```sql
-- 1) クエリを範囲条件に変える。多くの場合はこれが正解
SELECT count(*) FROM events
WHERE created_at >= DATE '2026-12-01'
  AND created_at <  DATE '2026-12-02';
```

```sql
-- 2) クエリを変えられないときだけ式インデックス
CREATE INDEX CONCURRENTLY events_day_idx ON events ((created_at::date));
```

式インデックスは列の位置に式を置くもので、クエリの式と**完全に一致**している必要があります。`created_at::date`と`DATE(created_at)`は同じ式ですが、`date_trunc('day', created_at)`は別の式で、インデックスをもう1つ作らない限り代わりにはなりません。ORMやレガシークエリが生成するSQLに手を入れられないときの道具です。

大文字小文字を無視した検索も同じ系統です。

```sql
CREATE UNIQUE INDEX CONCURRENTLY users_email_lower_idx ON users (lower(email));

SELECT id FROM users WHERE lower(email) = lower($1);
```

ここでよく漏れる穴があります。`WHERE email = $1`の形で参照するコードが1箇所でも残っていれば、その経路はこのインデックスを使えません。そして、アプリが保存時にすでに小文字へ正規化しているなら、`lower(email)`のインデックスは不要です。列に普通のユニークインデックスを張れば足ります。**式インデックスは「式が必要な理由」が保存規則ではなく参照規則であるときだけ作ってください。**

式インデックスの代償は書き込み側にあります。マニュアルにあるとおり、式は行の挿入時とHOTでない更新のたびに再計算されます。参照が書き込みよりずっと多いときにだけ残すインデックスです。

前方一致検索にも罠があります。データベースがCロケールでない場合、既定の照合順序で作ったB-Treeインデックスは`LIKE 'kim%'`には使われません。

```sql
-- Cロケールでない場合の前方一致検索用
CREATE INDEX CONCURRENTLY users_email_pattern_idx ON users (email text_pattern_ops);
```

このインデックスは`LIKE`には使えますが、`<`や`>=`のような範囲比較には使えません。両方必要ならインデックスも2つ要ります（等価はどちらでも使えます）。Cロケールにする選択肢もありますが、並び順が変わる決定なのでテーブル単位で気軽に変える話ではありません。

### 1.3 インデックスがソートを代行する条件

`ORDER BY`がインデックスの順序と合えばソート工程が消え、`LIMIT`があれば先頭の数件を読んで終わります。「合う」の条件は2つです。

- 列順と方向が**先頭から**一致すること。`(created_at DESC, id DESC)`のインデックスは`ORDER BY created_at DESC, id DESC`を満たし、`ORDER BY created_at DESC`だけでも使えます（後続列は落とせます）。逆に`ORDER BY id DESC`だけでは使えません。
- **NULLの順序**まで合うこと。PostgreSQLの既定は`ASC`で`NULLS LAST`、`DESC`で`NULLS FIRST`です。したがって`ORDER BY created_at DESC`は`(created_at DESC)`と合いますが、`ORDER BY created_at DESC NULLS LAST`には`(created_at DESC NULLS LAST)`のインデックスが別に必要です。

列ごとに方向が混ざる場合（`created_at DESC, id ASC`）は、インデックスもその組み合わせどおりに作る必要があり、そのぶん他のクエリには使いにくくなります。カーソルページネーションではこの組み合わせが頻繁に問題になります。詳しい扱いは[カーソルベースのページネーション実務設計](/ja/posts/cursor-pagination-design/)にまとめました。

## 2. CoveringインデックスとHOT — INCLUDEの代償

### 2.1 INCLUDEでヒープアクセスを減らす

インデックスで行を見つけても、返す列がインデックスになければ行ごとにヒープを読みます。`INCLUDE`はその列をリーフエントリに一緒に格納します。

```sql
CREATE INDEX CONCURRENTLY orders_user_recent_idx
  ON orders (user_id, created_at DESC)
  INCLUDE (status, total_amount);
```

```sql
SELECT status, total_amount, created_at
FROM orders
WHERE user_id = 42
ORDER BY created_at DESC
LIMIT 20;
```

このクエリは`Index Only Scan`で終わります。重要な性質がいくつかあります。

- `INCLUDE`列は**検索キーではありません。** `WHERE status = 'PAID'`のような条件には使えず、並び順にも関与しません。検索は引き続き`(user_id, created_at)`が担います。
- リーフエントリにだけ格納され、木の走査に使う上位レベルからは切り落とされます。キーを太らせずに「荷物」だけを載せる構造です。
- `UNIQUE`制約にも使えます。一意性はキー列にだけ適用されます。

```sql
-- emailで引いてidだけ返す参照が多いとき
ALTER TABLE users
  ADD CONSTRAINT users_email_key UNIQUE (email) INCLUDE (id);
```

代償は容量です。リーフエントリが広がり、そのぶんキャッシュに載りにくくなります。列の選び方は「そのクエリがよく走るか、列数が少ないか、値が小さいか」です。大きな`text`や`jsonb`を丸ごと入れるのは大抵損です。

### 2.2 Index Only ScanでもHeap Fetchesが残る理由

`Index Only Scan`という名前は「ヒープを絶対に読まない」という意味ではありません。インデックスエントリにはMVCCの可視性情報がありません。インデックスで見つけた行が現在のトランザクションに見えるかを確認する必要があり、その確認をヒープで行えば結局ヒープを読むことになります。

これを避けるためにPostgreSQLが置いているのが**Visibility Map**です。ヒープページごとに2ビットを持ち、1つは`ALL_VISIBLE`（そのページの全タプルがすべてのトランザクションに見える）、もう1つは`ALL_FROZEN`を表します。読み取り時にこのビットが立っていればヒープを飛ばせます。

問題は、このビットを**VACUUMだけが立て、そのページを変更するあらゆる操作が消す**ことです。`INSERT`・`UPDATE`・`DELETE`が一度でも触れたページは、次にvacuumが走るまで`ALL_VISIBLE`ではありません。そのため、大量更新した直後のテーブルでは`Index Only Scan`は実質`Index Scan`と変わりません。

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT status, total_amount FROM orders
WHERE user_id = 42
ORDER BY created_at DESC
LIMIT 20;
```

```
Index Only Scan using orders_user_recent_idx on orders
  (cost=0.43..412.10 rows=18 width=24) (actual time=0.031..0.208 rows=20 loops=1)
  Index Cond: (user_id = 42)
  Heap Fetches: 412
  Buffers: shared hit=19
```

20件返すのにヒープを412回見ています。すべてインデックスに入っているのに、です。この数字が大きければ`Index Only Scan`は名前だけです。

確認と対処はこうします。

```sql
-- ページ単位のall-visible比率
SELECT * FROM pg_visibility_map_summary('orders');

-- このテーブルだけ頻繁にvacuumする
ALTER TABLE orders SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_vacuum_insert_scale_factor = 0.02
);

VACUUM (ANALYZE) orders;
```

```mermaid
flowchart TB
  Q["クエリが使う列"] --> A{"すべてインデックスにあるか<br/>キーまたはINCLUDE"}
  A -->|"いいえ"| N1["Index Scan<br/>行ごとにヒープから列を読む"]
  A -->|"はい"| B{"ヒープページが<br/>ALL_VISIBLE か"}
  B -->|"いいえ"| N2["Heap Fetches 増加<br/>結局ヒープを訪問"]
  B -->|"はい"| N3["Index Only Scan<br/>ヒープアクセスなし"]
```

見落としやすい原因が長く開いたトランザクションです。`idle in transaction`でスナップショットを握っているセッションがあると、vacuumはそのページを`ALL_VISIBLE`にできません。インデックスをどれだけ良く作っても`Heap Fetches`が減らないなら、インデックスではなくトランザクション境界を見てください。[無停止スキーママイグレーション実務設計](/ja/posts/zero-downtime-schema-migration/)のロック待ちの話と同じ根です。

### 2.3 INCLUDEがHOTを止める瞬間

MVCCでは`UPDATE`が新しい行バージョンを作ります。そのときインデックスエントリも新しく必要になるとコストが大きく、これを避ける最適化が**HOT（Heap-Only Tuples）**です。HOTが成立する条件は2つです。

- 変更された列を参照するインデックスがないこと。
- 新しいバージョンを置く空きが同じページにあること。

ここで重要なのは「参照するインデックス」の範囲です。マニュアルは「要約インデックス（summarizing index）を除き、テーブルのインデックスが参照する列を変更しないこと」と書き、実際の判定コードもそう動きます。**`INCLUDE`列と部分インデックスの`WHERE`述語に入った列も参照として数えます。** インデックスタプルに値が入っている以上、その値が変わればエントリも変わるのが当然です。

```sql
-- updated_at はほぼすべての UPDATE で変わる
CREATE INDEX CONCURRENTLY orders_user_notes_idx
  ON orders (user_id) INCLUDE (updated_at, memo);
```

このインデックスを作った瞬間から、`orders`で`updated_at`に触れるすべての`UPDATE`はHOTになれません。1行直すたびにリーフエントリが増え、それはvacuumが消すまで残ります。バッチが遅くなった原因は大抵ここです。

HOTがどれくらい効いているかは統計ビューで見えます。

```sql
SELECT relname, n_tup_upd, n_tup_hot_upd,
       round(100.0 * n_tup_hot_upd / greatest(n_tup_upd, 1), 1) AS hot_pct
FROM pg_stat_user_tables
WHERE relname = 'orders';
```

`hot_pct`が急に落ちたなら、その時点でインデックスを1つ足した可能性が高いです。原因のインデックスを探す実務的な手は、更新の多い列を`pg_index.indkey`、`pg_index.indnatts`（キーとINCLUDE）、`pg_index.indexprs`、`pg_index.indpred`から探すことです。

HOTの余地を増やすつまみが`fillfactor`です。ページを詰めずに余白を残すと、新しいバージョンが同じページに入る確率が上がります。

```sql
ALTER TABLE orders SET (fillfactor = 90);
```

注意が2つあります。`fillfactor`は新しく書くページにだけ効くので、既存ページは`VACUUM FULL`や`REPACK`で書き直して初めて効果が出ます。そしてページを空けると同じ行数でより多くのページを使い、順次スキャンとキャッシュ効率が悪くなります。更新の多いテーブル（ジョブ状態、作業キュー）にだけ狭く使ってください。

まとめると規則は1つです。**更新の多い列は`INCLUDE`に入れない。** 参照でその列がどうしても必要な場合、代替は3つです。(1) 外して`Heap Fetches`を受け入れる、(2) `fillfactor`を下げてHOTの余地を増やす、(3) 値を頻繁に変える列を別テーブルに分ける。

## 3. 部分インデックス — 条件が合うときだけ作る

部分インデックスはテーブルの一部の行だけをインデックスします。効果は3方向に出ます。インデックスが小さくなり、対象外の行の書き込み・vacuumコストが消え、同じサイズでより精密な検索ができます。

```sql
CREATE INDEX CONCURRENTLY jobs_pending_idx
  ON jobs (run_at)
  WHERE status IN ('PENDING', 'FAILED')
    AND deleted_at IS NULL;
```

典型的なジョブキューです。`jobs`全体は数千万件でも、ポーリングが実際に見るのはまだ終わっていない数千件です。全体インデックスはその数千件を探すために数千万件を抱える必要がありますが、このインデックスは必要な行だけを抱えます。

条件は1つ。**クエリの`WHERE`がインデックス述語を含意すること**がプランナの候補になる条件です。マニュアルの表現では「クエリのWHERE条件がインデックス述語を数学的に含意するとシステムが認識できる必要」があり、PostgreSQLは精巧な定理証明器を持っていません。述語を少し違う書き方にすると静かに無視されます。

```sql
-- インデックスを使う: status = 'PENDING' は status IN (...) を含意する
SELECT id FROM jobs
WHERE status = 'PENDING' AND deleted_at IS NULL
ORDER BY run_at
LIMIT 50;

-- 使わない: deleted_at 条件が抜けている
SELECT id FROM jobs
WHERE status = 'PENDING'
ORDER BY run_at
LIMIT 50;
```

実務でもう1つ引っかかる罠があります。**パラメータで渡した値は述語を含意できません。**

```sql
-- prepared statement、status = $1
-- $1 が何であっても status IN ('PENDING','FAILED') を含意するとは見なせない
```

JDBCなどのドライバはサーバー側prepared statementを数回実行したあと汎用計画（generic plan）に切り替えます。最初は定数に置き換えた計画で部分インデックスを使っていたのに、汎用計画に変わった時点で使わなくなることがあります。遅延がある時点から階段状に上がるならこの経路を疑ってください。対処はクエリに定数を書くこと、どうしても必要ならそのセッションで`plan_cache_mode = force_custom_plan`を使うことです。

部分インデックスのもう1つの用途は**ソフト削除と一意性**です。削除済みの行を一意性検査から外したいときに使います。

```sql
CREATE UNIQUE INDEX CONCURRENTLY users_active_email_key
  ON users (lower(email))
  WHERE deleted_at IS NULL;
```

退会した利用者のメールは再利用でき、生きている利用者どうしは重複が防げます。

代償は述語列の更新です。述語に入った列が変わると行がインデックスに入るか抜けるかし、その更新はHOTになれません（2.3節）。`status`が`PENDING → RUNNING → DONE`と流れるジョブキューは1行あたり数回なので問題ありませんが、毎秒数千回更新される列を述語にすると、インデックスがボトルネックになります。

## 4. GIN — 転置インデックスの書き込みコストとfastupdate

GINは1つの値から多数のキーを取り出して転置リストを作るインデックスです。`jsonb`、配列、全文検索のように「1つの値の中に複数の項目」がある型に使います。B-Treeが「値の順序」を扱うのに対し、GINは「項目の存在」を扱います。

### 4.1 jsonb_opsとjsonb_path_ops

`jsonb`にはGINの演算子クラスが2つあり、既定は`jsonb_ops`です。

| | `jsonb_ops`（既定） | `jsonb_path_ops` |
|---|---|---|
| 対応演算子 | `?`, `?|`, `?&`, `@>`, `@?`, `@@` | `@>`, `@?`, `@@` |
| インデックス項目 | キーと値それぞれ | キー経路＋値のハッシュ |
| インデックスサイズ | 大 | 小 |
| キー存在確認 | 可能 | 不可 |
| 空構造 `{"a": {}}` | 項目を作る | 項目を作らない |

`jsonb_path_ops`が小さく速い理由は明確です。`{"foo": {"bar": "baz"}}`をインデックスするとき、`jsonb_ops`は`foo`、`bar`、`baz`の3項目を作り、`jsonb_path_ops`は3つをまとめたハッシュ1項目を作ります。包含関係（`@>`）の検索が格段に精密になります。

```sql
CREATE INDEX CONCURRENTLY events_payload_idx
  ON events USING GIN (payload jsonb_path_ops);

SELECT id, created_at FROM events
WHERE payload @> '{"type": "order.created", "channel": "web"}';
```

代わりに失うものがあります。キーの存在だけを確認する`?`演算子と、値を持たない空構造の検索です。後者はインデックス項目自体が存在しないため、インデックス全体のスキャンになります。アプリがそうした参照をするなら`jsonb_ops`を使うか、キーの有無を別列に取り出してB-Treeインデックスを張ってください。

### 4.2 pending listが作る遅延の振れ

GINの本当のコストは書き込みにあります。1行入れるとキーが複数抽出され、キーごとにインデックス項目ができます。そこでPostgreSQLは既定で**`fastupdate = on`**を使い、新しい項目をメイン構造に直接入れず、整列されていない一時リスト（**pending list**）に溜めます。

```mermaid
flowchart TB
  I["INSERT / UPDATE"] --> P["pending list に追加<br/>整列されていない一時リスト"]
  P --> T{"4 MB 超過、または<br/>vacuum・autoanalyze・gin_clean_pending_list"}
  T -->|"いいえ"| R["参照は pending list も走査する<br/>少し遅いが予測可能"]
  T -->|"はい"| M["メイン構造へ一括マージ<br/>その作業を1つのクエリが負う"]
```

この構造の代償は2つです。

- pending listに項目がある間は、**参照クエリもこのリストを走査します。** インデックスが大きいほど損です。
- リストが`gin_pending_list_limit`（既定**4 MB**）を超えるとマージが起きますが、これがバックグラウンドではなく**挿入していたフォアグラウンドのクエリ**で走ることがあります。その瞬間だけ数十〜数百ms跳ねます。

結果として遅延が2つの峰に分かれます（bimodal）。普段は速く、しきい値を越えるたびに遅くなる。書き込みが集中する時間帯にp99だけ跳ねるならこれを疑ってください。

```sql
-- 遅延に敏感なテーブル: pending list を使わない
ALTER INDEX events_payload_idx SET (fastupdate = off);
SELECT gin_clean_pending_list('events_payload_idx');   -- 残りを片付ける

-- またはしきい値を上げてフォアグラウンドマージの頻度を下げる
ALTER INDEX events_payload_idx SET (gin_pending_list_limit = '16MB');
```

注意があります。`fastupdate`を切っても**以後の挿入**がpending listを通らなくなるだけで、すでに溜まった項目は残ります。切ったあとに`VACUUM`か`gin_clean_pending_list()`で一度空にする必要があります。そして切った瞬間、1件あたりの挿入コストは上がります。書き込みが非常に多いテーブルでは「切る」より「autovacuumを積極的に回してマージをバックグラウンドへ送る」ほうが良い選択です。

PostgreSQL 18ではGINインデックスを並列で作成できます。大きなJSONB列に初めて張るときの時間が問題だったなら、このバージョンから体感が変わります。

### 4.3 GINを選ぶべきでないとき

- **書き込みが支配的なワークロード。** 毎秒数千件挿入されるイベントテーブルにGINを張ると、維持コストが検索の利得を上回ります。そうしたテーブルは最近のデータだけをインデックスし（部分インデックス）、古いデータはパーティションで切り離すほうが良いです。
- **並び順が必要なとき。** GINは順序を提供しません。`ORDER BY`が必要なら別のB-Treeかソートが付きます。
- **選択性が低いとき。** ほぼすべての行が同じキーを持つなら、GINは何も減らせません。
- **`LIKE '%単語%'`検索。** これはGINではなく`pg_trgm`の`gin_trgm_ops`の組み合わせです。

## 5. BRIN — 物理順序への賭け

BRIN（Block Range Index）は行を指すインデックスではありません。テーブルを数ページずつまとめた**ブロック範囲**ごとに「この範囲に入る値の最小・最大」だけを要約して持ちます。テーブルに対してインデックスが極端に小さくなる代わりに、精度は物理配置に依存します。

```sql
CREATE INDEX CONCURRENTLY events_created_brin
  ON events USING BRIN (created_at)
  WITH (pages_per_range = 32, autosummarize = on);
```

`pages_per_range`の既定は**128**です。小さくすると要約が細かくなり飛ばせる範囲が増えますがインデックスは大きくなり、大きくするとインデックスは小さいが範囲が広がって飛ばす効率が落ちます。8KBページで128ページなら約1MB単位で要約する計算です。

`autosummarize`は既定で**off**です。新しいページ範囲はvacuumが走るまで要約がなく、要約のない範囲は検索で十分に絞れません。自動要約を有効にするか、定期的に自分で要約します。

```sql
SELECT brin_summarize_new_values('events_created_brin');
```

### 5.1 要約インデックスの代償: lossy recheck

BRINは**lossy**です。要約から分かるのは「この範囲に値がありうる」ところまでで、正確な行は再確認が必要です。そのため実行計画に`Recheck Cond`、`Rows Removed by Index Recheck`、`Heap Blocks: lossy=...`が現れます。

```
Bitmap Heap Scan on events
  Recheck Cond: ((created_at >= '2026-12-01'::date) AND (created_at < '2026-12-02'::date))
  Rows Removed by Index Recheck: 2431
  Heap Blocks: lossy=38
  Buffers: shared hit=41 read=312
```

`Rows Removed by Index Recheck`は損ではなく正常な動きです。BRINはもともとそう使うインデックスです。問題はこの数字が**数十万**に膨らむときです。そのときインデックスは仕事をしておらず、実質的に順次スキャンより遅くなります。

### 5.2 相関係数が崩れたとき

BRINが前提とするのは1つです。値の順序と物理的な位置の順序が近いこと。この相関は統計ビューで数値として見えます。

```sql
SELECT attname, correlation
FROM pg_stats
WHERE schemaname = 'public' AND tablename = 'events' AND attname = 'created_at';
```

`correlation`は-1から1で、1に近ければ値が物理順に積まれたという意味です。実務の目安として**絶対値が0.9以上**ならBRINはよく合い、0.5を下回るとほぼ無意味です。

```mermaid
flowchart TB
  B["BRIN インデックス"] --> C{"pg_stats.correlation<br/>絶対値 0.9 以上か"}
  C -->|"はい"| D["範囲要約が正確<br/>少ないブロックで済む"]
  C -->|"いいえ"| E["要約が重なる<br/>lossy recheck が爆発"]
  E --> F["対処<br/>CLUSTER・REPACK か別のインデックスへ"]
```

相関を壊す代表的な作業がバックフィルです。古い行を`UPDATE`するとMVCCは新しいバージョンをヒープの末尾に書き、インデックスの値は古い位置に残ります。数回の一括バックフィルのあとには、時刻列の値がテーブル全体に散らばり、すべての範囲の最小・最大が重なります。

そのときにできることは3つです。

- **物理順序を整え直す。** `CLUSTER`はテーブルを書き直しながら整列し、PostgreSQL 19からは`REPACK (CONCURRENTLY)`で読み書きを止めずに同じことができます。手順は[PostgreSQL 19 — REPACKからpg_plan_adviceまで](/ja/posts/postgresql-19/)にまとめました。
- **要約を捨てて作り直す。** 値が大きく変わった範囲は`brin_desummarize_range()`で要約を消し、再度要約させられます。
- **BRINを諦める。** 更新の多いテーブルならB-Treeが正解です。

BRINの利点の1つは、**HOTを止めない**ことです。要約インデックスはHOT判定で例外として扱われ、値を変えてもHOTのままです（2.3節）。書き込みの多いappend-onlyテーブルにBRINが合う理由はここにもあります。

合うテーブルは明確です。行がほとんど削除されず時系列で積み上がるログ・イベント・メトリクスのテーブル、数億件規模、参照は常に時間範囲で切る場合。逆にランダムUUIDをPKにするテーブル（相関≈0）や更新の多いテーブルには張らないでください。UUIDv7のように時系列で並ぶキーは相関が良く、BRINとよく合います。

### 5.3 一目でわかる選択基準

| 目的 | インデックス | 確認すること |
|---|---|---|
| 等価・範囲・ソート・一意性 | B-Tree | 列順（ESR）、式がそのまま使われるか |
| 列をいくつか多く返す | B-Tree + `INCLUDE` | その列が頻繁に更新されないか（HOT） |
| 一部の行だけ速く | 部分インデックス | クエリが述語を含意するか、パラメータ化されていないか |
| JSONB・配列・全文検索 | GIN | 書き込み量、pending list、整列不可 |
| 大規模append-only時系列 | BRIN | `pg_stats.correlation` |

## 6. EXPLAIN (ANALYZE, BUFFERS) の読み方

### 6.1 何を先に見るか

ここまでの判断はすべて実行計画で検証します。まずバージョン差を知っておくと楽です。

- PostgreSQL **18から`EXPLAIN ANALYZE`に`BUFFERS`が自動で含まれます。** 13〜17では`EXPLAIN (ANALYZE, BUFFERS)`と明示が必要です。
- PostgreSQL **19**は`IO`オプションを追加しました。`EXPLAIN (ANALYZE, IO)`でプリフェッチキュー（平均・最大距離、キュー容量）と発行したI/O要求（総数、平均サイズ、待機回数、同時要求数）が見られます。`ANALYZE`と一緒にのみ使え、既定は無効です。

計画を読む順番はこうすると速いです。

1. **実行時間が最も大きいノード**を探します。木の上ではなく、`actual time`の合計が大きいノードです。
2. **推定行数と実際の行数**を比べます。`rows=18`に対して`actual rows=20000`なら、プランナがデータを誤解しており、そのせいで結合方式やスキャン方式が間違っている可能性があります。
3. **`Rows Removed by Filter`**を見ます。インデックスで見つけたあとに捨てた行が多いということは、条件がインデックスにない合図です。
4. **`Heap Fetches`**、**`Rows Removed by Index Recheck`**、**`Heap Blocks: lossy`**を見ます。それぞれ2.2節、5.1節の問題です。
5. **`Buffers`の`shared hit + shared read`の合計**を見ます。時間（ms）よりこの数字が安定します。コールドキャッシュとウォームキャッシュで時間は数倍変わりますが、ブロック数は変わらないからです。
6. **`temp read` / `temp written`**が0でなければ、ソートやハッシュがメモリを超えてディスクに落ちています。`work_mem`を見ます。

`UPDATE`・`DELETE`・`INSERT`の計画も同じように読みます。データを実際に変えずに測るにはトランザクションで包みます。

```sql
BEGIN;
EXPLAIN (ANALYZE, BUFFERS)
UPDATE orders SET status = 'PAID' WHERE id = 42;
ROLLBACK;
```

本番では`auto_explain`で遅いクエリの計画をログに残すほうが有効です。再現しにくい問題ほど、そのときの計画が唯一の手がかりになります。

### 6.2 使われないインデックスとブロートの整理

インデックスは無料ではありません。すべての`INSERT`とHOTでない`UPDATE`が維持コストを払います。だから作ったインデックスが実際に使われているかを定期的に確認します。

```sql
SELECT schemaname, relname, indexrelname, idx_scan,
       pg_size_pretty(pg_relation_size(indexrelid)) AS size
FROM pg_stat_user_indexes
WHERE idx_scan = 0
ORDER BY pg_relation_size(indexrelid) DESC;
```

`idx_scan = 0`だけで即削除してはいけません。3つを先に確認します。

- **統計がいつリセットされたか。** `pg_stat_database.stats_reset`を見ます。リセット直後なら観測期間が短すぎます。
- **制約を支えるインデックスか。** `UNIQUE`・`PRIMARY KEY`のインデックスはスキャン0でも一意性を守っています。削除してはいけません。
- **月次バッチのように稀に走るクエリが使っていないか。** 月1回なら観測期間を最低1か月取ります。

重複インデックスもよく発生します。同じ列の組み合わせで順序だけ違うもの、先頭列が同じインデックスが複数ある場合です。

```sql
SELECT indexrelid::regclass AS index,
       indkey::int2[] AS columns,
       indnkeyatts AS key_columns
FROM pg_index
WHERE indrelid = 'orders'::regclass
ORDER BY indkey::int2[];
```

先頭列が重なるインデックスは、後ろを吸収できる場合が多いです。`(user_id)`と`(user_id, created_at DESC)`が両方あるなら、前者は後者で代替できます。

ブロートしたインデックスは大きくなるだけでスキャンも遅くなります。再作成は無停止で行います。

```sql
REINDEX INDEX CONCURRENTLY orders_user_created_idx;
```

`REINDEX INDEX CONCURRENTLY`はPostgreSQL 12からあります。PostgreSQL 19なら`REPACK (CONCURRENTLY)`でテーブルとインデックスをまとめて整理できます。削除は`DROP INDEX CONCURRENTLY`を使いますが、`UNIQUE`・`PRIMARY KEY`制約を支えるインデックスは`ALTER TABLE ... DROP CONSTRAINT`で消す必要があり、パーティションテーブルのインデックスには使えません。詳しい手順は[無停止スキーママイグレーション実務設計](/ja/posts/zero-downtime-schema-migration/)にあります。

## 7. まとめ — インデックスは選択肢を作る仕事

1. **列順はESRで決めます。** 等価 → ソート → 範囲。等価列どうしの順序は性能にほとんど影響せず、ソート・範囲列を前に置くと後ろの条件が`Filter`に落ちます。PG 18のskip scanは安全網であって設計原則ではありません。
2. **関数で包んだ列はまずクエリを直します。** 範囲条件にできるならインデックスを作る理由がありません。式インデックスは式が完全一致するときだけ効き、書き込みのたびに式を再計算します。
3. **`INCLUDE`は参照のための道具で、更新列を入れるとHOTが壊れます。** `INCLUDE`列も部分インデックスの述語列もHOT判定に入ります。`n_tup_hot_upd`を見て、必要なら`fillfactor`で余地を作ります。
4. **`Index Only Scan`は`Heap Fetches`が0に近いときだけ得です。** Visibility Mapはvacuumだけが立て、ページを変更するあらゆる操作が消します。長く開いたトランザクションがあれば、インデックスをどれだけ良く作っても無駄です。
5. **部分インデックスは述語がクエリにそのままある必要があります。** パラメータで渡した値は述語を含意できません。汎用計画に切り替わる時点でインデックスを失うことがあります。
6. **GINは書き込みコストを先に計算します。** `fastupdate`のpending listが参照と遅延の両方に効き、`gin_pending_list_limit`（4 MB）を越えるとフォアグラウンドのマージが割り込みます。遅延が重要なテーブルは切り、書き込みが多いテーブルはバックグラウンドのマージを増やします。
7. **BRINは相関係数への賭けです。** `pg_stats.correlation`の絶対値が0.9付近のときだけ有効で、バックフィルで順序が崩れると`Rows Removed by Index Recheck`が爆発します。HOTを止めないという利点があります。
8. **作ったインデックスはEXPLAINと統計ビューで検証します。** ブロック数で比較し、`idx_scan`と重複インデックスを定期的に見て、ブロートは`REINDEX ... CONCURRENTLY`で整えます。

インデックスはクエリを速くする品物ではなく、プランナに**選択肢**を与える品物です。選択肢が良くてもプランナがそれを選ばなければ何も起きず、選んでも書き込み側で代償を払います。だからインデックスを作ったあとにやることは1つに集約されます。**EXPLAINでその選択肢が実際に使われているかを見て、書き込みコストが許容範囲かを統計で確かめること。** この2つをやれば、インデックスは増やした分ではなく、必要な分だけの性能になります。
