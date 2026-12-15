---
layout: post
title: "PostgreSQLのVACUUMとAutovacuum設計：Bloat対策、Wraparound、PG17〜19まで"
summary: "autovacuumは毎日動いているのにテーブルは大きくなる一方です。MVCCのdead tupleとVACUUMの段階、トリガー式(50+0.2×N)、ワーカー予算の罠、xmin horizonの4つ、XID wraparoundとeager freezing、PG17〜19の変化まで整理します。"
image: /img/og/postgresql-vacuum-autovacuum-tuning-ja.png
image_alt: "PostgreSQLのVACUUMとAutovacuum設計：Bloat対策、Wraparound、PG17〜19まで"
category: 開発
lang: ja
ref: postgresql-vacuum-autovacuum-tuning
permalink: /ja/posts/postgresql-vacuum-autovacuum-tuning/
---

<dl class="facts">
  <div><dt>既定スケール</dt><dd>20<small>%</small></dd></div>
  <div><dt>Freeze Max Age</dt><dd>2億</dd></div>
  <div><dt>PG18 上限</dt><dd>1億</dd></div>
  <div><dt>Failsafe</dt><dd>16億</dd></div>
</dl>

## 「autovacuumは毎日動いているのに、テーブルが4倍になった」

受注履歴テーブルのディスク使用量が3週間で4倍になりました。`pg_stat_all_tables` の `last_autovacuum` は毎日更新されていて、ログにもエラーはありません。そのため調査は「autovacuumは動いている。では何が問題か」で止まっていました。

実際には3つのことが同時に起きていました。

1. テーブルが2億行あったため、autovacuumは **dead tupleが4,000万件を超えるまで** 動き出しませんでした。式が `50 + 0.2 × reltuples` だからです。
2. その4,000万件を回収している間に、次の4,000万件が積まれました。発生速度が回収速度を上回る時間帯があったのです。
3. バッチが走る時間帯に開きっぱなしの `idle in transaction` セッションが **xmin horizon** を固定していて、スキャンしたページが回収されていませんでした。

どれも「autovacuumを有効にしたか」では説明できません。この記事では、その次の問いを順番に扱います。**いつ始まるのか(トリガー)、どれくらいの速さで動くのか(コスト)、何が止めているのか(xmin horizon)、そして何が最も危険なのか(wraparound)** です。

ヒープページとインデックスの構造、`Index Only Scan` が Visibility Map に依存する話は [PostgreSQLインデックス設計の実務](/ja/posts/postgresql-index-design/) にまとめました。ここでは、そのページが **どう回収されるのか** に集中します。

## 1. MVCCとdead tuple — VACUUMが実際にやっていること

### 1.1 UPDATEは消さずに印を付ける

PostgreSQLはMVCCで同時実行を処理します。`UPDATE` は既存の行を書き換えるのではなく、**新しいバージョンを別の場所に書き**、元のバージョンの `xmax` に現在のトランザクションIDを記録します。`DELETE` は新しいバージョンを書かず、`xmax` だけを立てます。

```sql
-- 1行を3回更新すると、ヒープには3つのバージョンが残る
UPDATE orders SET status = 'PAID'    WHERE id = 42;
UPDATE orders SET status = 'SHIPPED' WHERE id = 42;
UPDATE orders SET status = 'DONE'    WHERE id = 42;
```

3つのバージョンはそれぞれ違う `xmin`/`xmax` を持ちます。あるトランザクションは1つ目を、別のトランザクションは3つ目を見る必要があるかもしれないので、勝手に消せません。この構造のおかげで読み取りが書き込みを止めませんが、その代わりに **誰からも見えなくなったバージョン(dead tuple)** が積まれます。

dead tupleのコストは2つです。

- **ヒープ領域**: 回収されるまで他の行がその場所を使えません。テーブルファイルは縮まず、増える一方です。
- **インデックスエントリ**: インデックスは依然としてその位置を指しています。検索は死んだ位置をたどって確認し、捨てます。インデックスが大きいほど損害が増えます。

### 1.2 VACUUMの段階

`VACUUM` はテーブルを書き直しません。進行状況は `pg_stat_progress_vacuum.phase` にそのまま現れます。

```mermaid
flowchart TB
  A["VACUUM 開始"] --> B["scanning heap<br/>dead TID 収集・TidStore"]
  B --> C["vacuuming indexes<br/>死んだ索引エントリを削除"]
  C --> D["vacuuming heap<br/>line pointer 回収・VM 更新"]
  D --> E{"ヒープ走査は<br/>終わったか"}
  E -->|"いいえ(メモリ不足)"| B
  E -->|"はい"| F["cleaning up indexes"]
  F --> G{"末尾に空ページが<br/>あるか"}
  G -->|"ある"| H["truncating heap<br/>ACCESS EXCLUSIVE"]
  G -->|"ない"| I["final cleanup<br/>統計・relfrozenxid"]
  H --> I
```

各段階の内容はこうです。

1. **ヒープ走査** — Visibility Map を見て、すでに all-frozen のページは飛ばします。残りから dead tuple を探してTIDを集め、可能なら同じページ内で整理(prune)します。集めたTIDはPG 17以降 **TidStore**(radix tree)に置かれます。
2. **インデックス整理** — 集めたTIDでインデックスから死んだエントリを削除します。インデックスごとに1回、並列ワーカーも使えます。
3. **ヒープ回収** — 死んだline pointerを使い回せる状態にし、そのページの Visibility Map ビットを更新します。free space map も一緒に更新されます。
4. **末尾ページのtruncate** — テーブル末尾に完全に空のページがあり、`ACCESS EXCLUSIVE` ロックが取れればファイルを縮めます。OSに領域が返るのはこのときだけです。
5. **final cleanup** — `pg_class` の統計と `relfrozenxid`、累積統計を更新します。

見落としやすいのは、2〜3段階が **複数回繰り返されることがある** 点です。dead tupleのTIDを持つメモリ(`maintenance_work_mem`、autovacuumなら `autovacuum_work_mem`)が足りないと、VACUUMはヒープ走査を終えないままインデックス整理に移り、また戻ってきます。その回数が `index_vacuum_count` です。

```sql
SELECT pid, relid::regclass AS table,
       phase, heap_blks_scanned, heap_blks_total,
       index_vacuum_count, dead_tuple_bytes
FROM pg_stat_progress_vacuum;
```

`index_vacuum_count` が1を超えていればメモリ不足で、そのテーブルはインデックス数だけ走査を繰り返しています。インデックスが5本あるテーブルでこの値が4なら、インデックスを20回なぞった計算です。PG 17でこの構造が変わった話は6節にまとめました。

### 1.3 HOTとfillfactor

`UPDATE` がインデックス対象の列に触れず、同じページに新しいバージョンを置く余地があれば、PostgreSQLは **HOT(Heap-Only Tuple)** 更新を行います。このとき起きることは2つです。

- 新しいインデックスエントリを作りません。インデックスは元の位置を指したままで、その位置が新しいバージョンを指す表示に変わります。
- 何度も更新された行では、**最も古いバージョンと最新バージョンの間のバージョンが、`SELECT` の実行中にも整理** されます。vacuumを待ちません。

そのためHOT率の高いテーブルはbloatがずっとゆっくり積まれます。率は統計ビューで見えます。

```sql
SELECT relname,
       n_tup_upd, n_tup_hot_upd, n_tup_newpage_upd,
       round(100.0 * n_tup_hot_upd / greatest(n_tup_upd, 1), 1) AS hot_pct
FROM pg_stat_all_tables
WHERE relname = 'orders';
```

`n_tup_upd` にはHOTと非HOTの両方が入り、`n_tup_newpage_upd` はHOTの条件を満たしたもののページに空きがなく新しいページへ移った更新です。つまり **`hot_pct` が低く `n_tup_newpage_upd` が高い** なら、問題はインデックスではなくページの空き容量です。

対策は `fillfactor` を下げることです。

```sql
ALTER TABLE orders SET (fillfactor = 85);
-- 反映には一度書き直しが必要
VACUUM FULL orders;   -- または REPACK (PG 19+)
```

既定値100は「ページを詰める」という意味で、その状態では更新のたびに新しいページへ行くしかありません。85〜90に下げるとページごとに10〜15%の余裕ができ、HOTが成立する確率が上がります。代わりに同じ行数でページが増え、テーブルは少し大きくなります。**更新が多く参照も多いテーブル** では支払う価値のある取引です。

`fillfactor` はこれから書かれるページにだけ効き、既存のページは書き直すまでそのままです。値を変えたら一度リライトしないと効果は出ません。

## 2. Autovacuumトリガー — 式と大規模テーブルの罠

### 2.1 式

autovacuumは3つの条件のどれかでテーブルを取り上げます。

- **更新・削除トリガー**: `dead tuple 数 ≥ autovacuum_vacuum_threshold + autovacuum_vacuum_scale_factor × reltuples`
- **挿入トリガー**: `挿入数 ≥ autovacuum_vacuum_insert_threshold + autovacuum_vacuum_insert_scale_factor × reltuples × (未凍結の割合)`
- **freezeトリガー**: `age(relfrozenxid) ≥ autovacuum_freeze_max_age`

PG 18から1つ目の式に上限が付きました。

```
vacuum threshold = Minimum(autovacuum_vacuum_max_threshold,
                           autovacuum_vacuum_threshold
                         + autovacuum_vacuum_scale_factor × reltuples)
```

既定値は次のとおりです。

| パラメータ | 既定値 | 意味 |
|---|---|---|
| `autovacuum_vacuum_threshold` | `50` | 固定の下限 |
| `autovacuum_vacuum_scale_factor` | `0.2` | テーブルサイズの20% |
| `autovacuum_vacuum_max_threshold` | `100,000,000` (PG 18〜) | 上限。`-1` で無効 |
| `autovacuum_vacuum_insert_threshold` | `1000` | 挿入トリガーの下限。`-1` で挿入では起動しない |
| `autovacuum_vacuum_insert_scale_factor` | `0.2` | 未凍結ページの20% |
| `autovacuum_analyze_threshold` / `_scale_factor` | `50` / `0.1` | ANALYZE側 |

見落としやすいのが `reltuples` の性格です。この値は最後の `VACUUM`・`ANALYZE` が残した **推定値** です。統計が古ければトリガーも古い数字で計算されます。統計の更新が遅れているテーブルは、autovacuumの判断材料も一緒に遅れています。

### 2.2 20%は大きなテーブルでは大きすぎる

`0.2` が何を意味するかを表で見ます。

| 行数 | トリガーしきい値(dead tuple) | 1行100バイトなら回収対象 |
|---|---|---|
| 100万 | 20万 | 約20 MB |
| 1,000万 | 200万 | 約200 MB |
| 1億 | 2,000万 | 約2 GB |
| 3億 | 6,000万 | 約6 GB |
| 5億以上 | 1億(PG 18の上限) | 約10 GB |

1億行のテーブルでは、dead tupleが2,000万件になるまでautovacuumは **動き出しません**。その間テーブルは20%まで膨らみ、検索は膨らんだ分だけ余計なページを読みます。

ここで PG 18 の `autovacuum_vacuum_max_threshold` を誤解しがちです。この上限が効くのは `0.2 × reltuples` が1億を超える場合、つまり **行数が5億を超えるテーブルだけ** です。3億行のテーブルのしきい値は依然6,000万です。上限は「無期限に先送りしない」ための安全装置であって、大きなテーブルの20%問題を直す値ではありません。

### 2.3 テーブルごとに決める

大きなテーブルはグローバル設定を待たず、テーブル単位で決めます。

```sql
-- 1億行: 1%、または10万件の大きいほうから開始
ALTER TABLE orders SET (
  autovacuum_vacuum_scale_factor = 0.01,
  autovacuum_vacuum_threshold = 100000
);

-- 比率を切り、固定値だけで運用するほうが予測しやすい
ALTER TABLE orders SET (
  autovacuum_vacuum_scale_factor = 0,
  autovacuum_vacuum_threshold = 200000
);
```

`scale_factor` を0にするとトリガーがテーブルサイズと無関係になります。行数が増え続けるテーブルではこちらのほうがはるかに予測可能です。「dead tuple 20万件ごとに1回」という規則が生まれるからです。

注意点が3つあります。

- **テーブル単位で `autovacuum_vacuum_cost_delay`・`autovacuum_vacuum_cost_limit` を設定すると、コスト配分の計算から外れます。** 公式ドキュメントが明記している動作で、そのワーカーは他のワーカーの予算を分け合わず自分の値を使います。コスト設定をテーブルに埋め込むときは全体の予算を自分で計算する必要があります。
- **パーティションの親テーブルはautovacuumが処理しません。** 各パーティションは処理されますが、親の統計は自動では更新されません。親を参照するクエリの計画が悪化するなら、親に `ANALYZE` を直接かける必要があります。
- **一時テーブルも対象外です。** セッションから直接 `VACUUM` します。

## 3. コストベース遅延とワーカー予算

VACUUMはI/Oを独占しないよう自分で速度を制限します。ページを読む・汚すたびにコストを付け、累積が上限に達すると少し休みます。

| 設定 | 既定値 |
|---|---|
| `vacuum_cost_page_hit` | `1`(shared buffer にあるページ) |
| `vacuum_cost_page_miss` | `2`(ディスクから読むページ) |
| `vacuum_cost_page_dirty` | `20`(VACUUMが汚したページ) |
| `autovacuum_vacuum_cost_delay` | `2ms` |
| `autovacuum_vacuum_cost_limit` | `-1` → `vacuum_cost_limit`(`200`)を使う |

`autovacuum_vacuum_cost_limit` が `-1` というのは「autovacuum専用の上限がない」という意味ではなく、**通常の `vacuum_cost_limit` の値200を使う** という意味です。そしてこの200は **実行中のワーカーで分け合います**。

```mermaid
flowchart TB
  T1["dead ≥ 50 + 0.2 × reltuples"] --> L["autovacuum launcher<br/>naptime 1分"]
  T2["挿入 ≥ 1000 + 0.2 × 未凍結率"] --> L
  T3["age(relfrozenxid) ≥ 2億"] --> L
  L --> W["worker<br/>max_workers 3・worker_slots 16"]
  W --> K["コスト累積<br/>hit 1・miss 2・dirty 20"]
  K --> P["cost_limit 200 ÷ 稼働ワーカー数<br/>使い切ると cost_delay 2ms 待機"]
  P --> R["ヒープページ回収"]
  X["xmin horizon 固定<br/>長期トランザクション・スロット・2PC・feedback"] -.->|"回収を遮断"| R
```

### 3.1 処理量の上限を計算する

コスト200を使い切って2ms休むなら、1秒あたりのコスト予算はおよそ `200 / 0.002 = 100,000` です。ページ単価で割れば上限が出ます。

- ページヒット: 100,000 ÷ 1 = **10万ページ/s**(8KBで約780MB/s)
- ページミス: ÷ 2 = **5万ページ/s**
- ページdirty: ÷ 20 = **5,000ページ/s**(約40MB/s)

つまりVACUUMが汚すページが多いほど、速度はdirtyの単価に縛られます。実際には読み取り自体の時間が大きいのでこの値には届かないことがほとんどですが、**「なぜこんなに遅いのか」を考えるときの基準** になります。

### 3.2 ワーカーを増やすと遅くなる罠

ここがこの記事で最も引用したい部分です。

`autovacuum_max_workers` を3から6に増やしたとします。コスト上限は200のままです。するとワーカーあたりの予算は 200/6 ≈ 33 になります。各ワーカーは以前(200/3 ≈ 67)より **2倍頻繁に眠ります**。全体の処理量は変わらないのに、1つのテーブルを終えるまでの時間は2倍です。大きなテーブルを長く抱えるワーカーが増え、待たされるテーブルが出て、「ワーカーを増やしたらbloatが悪化した」という結果になります。

ワーカーを増やすときは上限も一緒に上げます。

```sql
-- ワーカー6個、1個あたり100程度
ALTER SYSTEM SET autovacuum_max_workers = 6;
ALTER SYSTEM SET autovacuum_vacuum_cost_limit = 600;
SELECT pg_reload_conf();
```

PG 18からは `autovacuum_worker_slots`(既定16)がバックエンドスロットを先に確保し、`autovacuum_max_workers` をその上限まで **再起動なしで** 調整できます。逆に言えば `worker_slots` を超える `max_workers` は効果がありません。`worker_slots` 自体はサーバー起動時にしか変わりません。

### 3.3 ロックに押し戻されることもある

autovacuumは `SHARE UPDATE EXCLUSIVE` ロックを取ります。これと衝突する処理が続くと、autovacuumは押し戻されます。

- `ANALYZE` を短い周期で回し続けるスクリプト
- `CREATE INDEX CONCURRENTLY` の一部の段階
- `ALTER TABLE` 系

公式ドキュメントは「`SHARE UPDATE EXCLUSIVE` と衝突するコマンドを定期的に実行すると、autovacuumが永久に完了できなくなる可能性がある」と警告しています。ただし例外が重要です。**wraparound防止のためのautovacuum(`pg_stat_activity` のクエリが `(to prevent wraparound)` で終わるもの)は自動では中断されません。** 危険な側なので意図的にそう動きます。

## 4. dead tupleが回収されない4つの理由

VACUUMが熱心に動いてもページが回収されないことがあります。原因はほぼ常に **xmin horizon** です。VACUUMは「あるトランザクションが見るかもしれないバージョン」を消せないので、最も古いスナップショットが進まない限り回収も止まります。

### 4.1 長期トランザクションと idle in transaction

```sql
SELECT pid, state, xact_start,
       now() - xact_start AS duration,
       age(backend_xmin) AS xmin_age,
       left(query, 60) AS query
FROM pg_stat_activity
WHERE backend_xmin IS NOT NULL
ORDER BY age(backend_xmin) DESC
LIMIT 10;
```

`state = 'idle in transaction'` で `xact_start` が数時間前の行があれば、それがhorizonです。コネクションプールが `BEGIN` だけして遊んでいる、ORMがトランザクションを開いたまま外部APIを呼んでいる、というのが典型的です。

対応は2つです。コードでトランザクション境界を狭め、安全装置としてサーバー側のタイムアウトをかけます。

```sql
-- 5分を超えたアイドルトランザクションを終了
ALTER SYSTEM SET idle_in_transaction_session_timeout = '5min';
```

`statement_timeout`・`lock_timeout` と階層でかける方法は [無停止スキーママイグレーションの実務](/ja/posts/zero-downtime-schema-migration/) にまとめました。

### 4.2 非アクティブなレプリケーションスロット

論理レプリケーションスロットはコンシューマがどこまで読んだかを覚えています。コンシューマが消えたのにスロットが残ると、そのスロットの `xmin` がhorizonになり、**それ以降のdead tupleがすべて回収できなくなります**。

```sql
SELECT slot_name, slot_type, active,
       age(xmin) AS xmin_age,
       age(catalog_xmin) AS catalog_age,
       wal_status
FROM pg_replication_slots
ORDER BY age(xmin) DESC NULLS LAST;
```

`active = false` で `xmin_age` が大きいスロットは消す必要があります。消すとそのレプリカの再構築が必要になることがあるので、生きているコンシューマか先に確認します。

### 4.3 未解決の2相コミット

`PREPARE TRANSACTION` で残ったトランザクションは、コミットもロールバックもされないままスナップショットを保持します。

```sql
SELECT gid, prepared, age(transaction) AS xid_age
FROM pg_prepared_xacts
ORDER BY age(transaction) DESC;
```

分散トランザクションのコーディネータが消えると残りがちです。残った `gid` はコーディネータ側の記録を確認し、`COMMIT PREPARED` か `ROLLBACK PREPARED` で片付けます。

### 4.4 hot_standby_feedbackとスタンバイの長いクエリ

`hot_standby_feedback = on` だと、スタンバイは自分のクエリに必要なhorizonをプライマリに伝え続けます。レプリケーション遅延中のクエリキャンセルを防ぐ代わりに、**プライマリのvacuumがその分だけ遅れます**。公式ドキュメントにも「プライマリにbloatを生じさせることがある」と書かれています。

プライマリからすぐ確認できます。

```sql
SELECT pid, application_name, state,
       age(backend_xmin) AS standby_xmin_age, backend_xmin
FROM pg_stat_replication
ORDER BY age(backend_xmin) DESC;
```

`backend_xmin` は「このスタンバイが報告したhorizon」です。値が大きければ、スタンバイで長く動くクエリを見つけて制限するか、遅延を許容できる別の経路に移します。

4つを1行にまとめるとこうです。**回収されないdead tupleに出会ったら、`pg_stat_activity`・`pg_replication_slots`・`pg_prepared_xacts`・`pg_stat_replication` の4か所で最も古いhorizonを探す。** その4か所で全部です。

## 5. Transaction ID wraparoundとfreezing

### 5.1 42億と21億

トランザクションIDは32ビットです。約42億個使うと0に戻ります(wraparound)。比較は2³²の剰余で行うため、どのXIDも「過去」に見える範囲は **約21億トランザクション** です。それより古い行は突然未来にあるように見え、その瞬間データは見えなくなります。

そこでPostgreSQLは古い行に **frozen** の印を付けます。9.4以降は `xmin` を書き換えず、フラグビットを立てるだけです。frozen行はどのトランザクションにも常に過去に見えるので、XID空間が一周しても安全です。

結論は1つです。**すべてのデータベースのすべてのテーブルが、20億トランザクションごとに最低1回vacuumされる必要があります。**

### 5.2 4つのしきい値

```mermaid
flowchart TB
  A["age(relfrozenxid) 上昇"] --> B["通常 VACUUM<br/>all-frozen ページのみスキップ"]
  B --> C["Eager Freeze (PG18)<br/>失敗率3%まで先に凍結"]
  C --> D["Aggressive 走査<br/>vacuum_freeze_table_age 1.5億"]
  D --> E["Anti-Wraparound<br/>autovacuum_freeze_max_age 2億"]
  E --> F["Failsafe<br/>vacuum_failsafe_age 16億"]
  F --> G["残り300万 → 書き込み拒否"]
```

| パラメータ | 既定値 | 何が起きるか |
|---|---|---|
| `vacuum_freeze_min_age` | 5,000万 | これより古いXIDの行がfreeze候補になる |
| `vacuum_freeze_table_age` | 1億5,000万 | 超えるとaggressive走査。未凍結ページまで全部なぞる |
| `autovacuum_freeze_max_age` | 2億 | 超えると **`autovacuum = off` でも** 強制autovacuumが起きる |
| `vacuum_failsafe_age` | 16億 | 最終手段。以下で説明 |

`vacuum_freeze_table_age` は `autovacuum_freeze_max_age` の95%に静かに制限されます。強制autovacuumが起きる前に通常のVACUUMが手を打てるよう残した余白です。

**failsafe** は最後の安全装置です。16億を超えるとVACUUMは3つのことをします。

- コストベース遅延を切ります。I/Oを惜しみません。
- インデックスvacuumを飛ばします。ヒープ回収よりfreezeが急ぐためです。
- Buffer Access Strategy を解除し、shared buffers 全体を使います。

この状態になるとシステムはすでに危険域です。ログの警告が合図になります。PG 18まではwraparoundまで4,000万件残った時点で、PG 19からは **1億件残った時点で** 警告を出します。それを無視して300万件まで進むと、新しいXIDを割り当てず書き込みを拒否します。

```sql
-- データベース単位で危険な順に見る
SELECT datname, age(datfrozenxid) AS xid_age,
       round(100.0 * age(datfrozenxid) / 2000000000, 2) AS pct_to_wraparound
FROM pg_database
ORDER BY age(datfrozenxid) DESC;
```

もう1点。`autovacuum_freeze_max_age` を上げると強制vacuumの周期は遅くなりますが、無料ではありません。`pg_xact` と `pg_commit_ts` がその分大きくなります。ドキュメント基準で既定値2億なら `pg_xact` 約50MB・`pg_commit_ts` 約2GB、最大20億ならそれぞれ約0.5GB・20GBです。

### 5.3 PG 18のeager freezing

PG 18より前のvacuumはall-visibleページに触れませんでした。そのため「all-visibleだがall-frozenではない」ページが積み上がり、aggressive vacuumになったときに一度に全部をなぞる必要がありました。大きなテーブルではその1回が数時間になります。

PG 18は通常のvacuumもこれらのページを **少しずつ先にfreeze** します。調整値は `vacuum_max_eager_freeze_failure_rate`(既定 `0.03`)です。

- リレーションのページの3%までは「走査したがfreezeできなかったページ」を許します。その割合を超えるとeager走査を止めます。
- 成功したfreezeには別の上限があります。**all-visibleだがall-frozenではないページの20%** を超えません。

この上限が重要なのは無駄を防ぐためです。すぐまた更新されるページを先にfreezeすると、その作業はそのまま捨てられます。20%の上限は無駄を許容範囲に抑えながら、次のaggressive vacuumがなぞるページを着実に減らします。

`0` にするとeager走査を切り、ストレージパラメータでテーブル単位にも設定できます。

### 5.4 MultiXactは別に数える

行ロックが複数のトランザクションにまたがるとmultixact IDが生まれます。これも32ビットで別管理です。既定値は `autovacuum_multixact_freeze_max_age` 4億、`vacuum_multixact_freeze_table_age` 1億5,000万です。multixactの保存領域が約10GBを超えると、すべてのテーブルでaggressive走査がより頻繁に走ります。`SELECT FOR UPDATE` を多用するワークロードならこちらも見る必要があります。

## 6. PG 17〜19で変わったこと

### 6.1 PG 17 — TidStore

PG 16までのvacuumはdead tupleの位置を **1つの配列** に持っていました。この構造には3つの問題がありました。

- 単一アロケーションなので1GBが上限。
- テーブルサイズに合わせて悲観的に大きく確保。
- 二分探索なのでCPUキャッシュに不利。

PG 17はこの配列をTidStoreに置き換えました。**radix tree(ART)** ベースで、ブロック番号がキー、オフセットのビットマップが値です。コミットメッセージがまとめた効果は次のとおりです。

- 1GBの上限が消えました。
- 使用メモリはしばしば **桁で小さく** なります。ブロックとオフセットの分布に依存し、ベンチマークでは最大20倍という報告もあります。
- インデックス整理中のTID参照が数倍速くなります。

実務で体感するのは `index_vacuum_count` の変化です。`maintenance_work_mem` 不足でヒープを何度も走査する事態が大きく減りました。進行情報も変わりました。

- `max_dead_tuples` → `max_dead_tuple_bytes`
- `num_dead_tuples` → `num_dead_item_ids`
- `dead_tuple_bytes` 追加

進行状況が「何件」ではなく「何バイト」で表示されます。TidStoreでは件数とメモリ使用量の関係が予測できないためです。

### 6.2 PG 18 — 安全装置と観測

| 変更 | 内容 |
|---|---|
| `autovacuum_vacuum_max_threshold` | トリガーしきい値の上限(既定1億、`-1` で解除) |
| `autovacuum_worker_slots` | ワーカースロット予約(既定16)。`max_workers` を再起動なしで調整 |
| `vacuum_max_eager_freeze_failure_rate` | eager freezingの割合(既定0.03) |
| `vacuum_truncate` | サーバー変数に昇格(既定 `true`) |
| `io_method`・`pg_aios` | 非同期I/O。vacuumの順次読み取りも対象 |
| `pg_stat_all_tables` の時間列 | `total_vacuum_time`・`total_autovacuum_time`・`total_analyze_time`・`total_autoanalyze_time` |
| `track_cost_delay_timing` | 有効にすると `pg_stat_progress_vacuum.delay_time` が埋まる |

`vacuum_truncate` はストレージパラメータとして存在していたものがサーバー変数になったものです。既定が `true` なので、末尾ページを切るために `ACCESS EXCLUSIVE` ロックを **待つ** ことがあります。ロック待ちが困る大規模テーブルではテーブル単位で切ります。

```sql
ALTER TABLE orders SET (vacuum_truncate = false);
```

非同期I/Oはvacuumにも効きます。`io_method` の既定は `worker` で、`io_uring` はliburing付きビルドが必要です。`pg_aios` ビューで、いまどのファイルハンドルが非同期キューにあるかを見られます。

### 6.3 PG 19 — REPACK、並列、優先度

PG 19(2026-11-19)の最大の変更は **`REPACK`** です。`VACUUM FULL` と `CLUSTER` を置き換えるコマンドで、テーブルを新しいファイルに書き直します。

```sql
-- 読み書きを止めずに物理bloatを除去
REPACK (CONCURRENTLY) orders;

-- インデックス順に並べ替え+統計まで
REPACK (CONCURRENTLY, ANALYZE) orders USING INDEX orders_created_idx;
```

`CONCURRENTLY` の動きはこうです。

- 本体は `SHARE UPDATE EXCLUSIVE` で動き、**最後のファイル入れ替えの瞬間だけ** `ACCESS EXCLUSIVE` を取ります。
- 入れ替え中に発生した変更は **論理デコーディング** で捕捉し、入れ替え直前に反映します。
- `REPACK (CONCURRENTLY)` はMVCC安全ではありません。コミット直後、操作開始前のスナップショットを持つトランザクションにはテーブルが空に見えます。

制約もはっきりしています。

- テーブルとインデックスの合計分の空き領域が必要です。
- `PRIMARY KEY` とインデックスベースのreplica identityがないと `CONCURRENTLY` は使えません。
- `UNLOGGED`・パーティションテーブル・マテリアライズドビュー・システムカタログには使えません。
- 実行中に同時更新・削除された行が約1億400万件を超えると失敗します。
- 論理デコーディング用のスロットが必要で、`max_repack_replication_slots` が許す必要があります。
- 無効(INVALID)なインデックスがあると拒否されます。先に削除か `REINDEX` が必要です。

進行状況は `pg_stat_progress_repack` で見ます。`CLUSTER`・`VACUUM FULL` も同じビューを使います。

Bloat回収の手段をまとめると次のとおりです。

| 手段 | ロック | 領域返却 | 備考 |
|---|---|---|---|
| `VACUUM` | `SHARE UPDATE EXCLUSIVE` | 末尾ページのみ | 再利用はできるがファイルは縮まない |
| `VACUUM FULL` | `ACCESS EXCLUSIVE` | 全体 | 書き直し。サービス停止 |
| `CLUSTER` | `ACCESS EXCLUSIVE` | 全体 | 並べ替えも。サービス停止 |
| `REPACK`(PG 19) | `ACCESS EXCLUSIVE` | 全体 | 書き直し+任意の並べ替え |
| `REPACK (CONCURRENTLY)`(PG 19) | 短い `ACCESS EXCLUSIVE` | 全体 | ほぼ無停止 |

PG 19にはvacuum自体の変更もあります。

- **並列autovacuum**: `autovacuum_max_parallel_workers` とテーブル単位の `autovacuum_parallel_workers` でインデックス処理を並列化します。
- **優先度スコア**: `autovacuum_*_score_weight` でどのテーブルを先に処理するかを決めます。結果は `pg_stat_autovacuum_scores` で見られます。
- **コスト上限の共有**: 並列vacuumのリーダーとワーカーがコスト上限を分け合います。以前はワーカーごとに自分のコストだけを数えていたため、予算の数倍を使うことがありました。
- **進行ビューの拡張**: `pg_stat_progress_vacuum` に `started_by`(誰が開始したか)と `mode`(aggressiveかどうか)が付きました。
- **参照もall-visibleを立てる**: 順次走査がall-visibleページを印付けできるようになり、vacuumなしでも Index Only Scan の `Heap Fetches` が減ることがあります。

## 7. 監視クエリ2本

### 7.1 どのテーブルが問題か

```sql
SELECT c.relname,
       pg_size_pretty(pg_table_size(c.oid))                    AS table_size,
       s.n_live_tup,
       s.n_dead_tup,
       round(100.0 * s.n_dead_tup
             / greatest(s.n_live_tup + s.n_dead_tup, 1), 1)    AS dead_pct,
       s.last_autovacuum,
       s.autovacuum_count,
       round((s.total_autovacuum_time / 1000.0)::numeric, 1)   AS autovacuum_sec,
       age(c.relfrozenxid)                                     AS xid_age
FROM pg_class c
JOIN pg_stat_all_tables s ON s.relid = c.oid
WHERE c.relkind = 'r'
  AND s.n_dead_tup > 10000
ORDER BY s.n_dead_tup DESC
LIMIT 20;
```

読み方はこうです。

- **`dead_pct` が高く `last_autovacuum` が最近**: vacuumは動いているのに回収できていません。4節へ。
- **`last_autovacuum` が古く `n_dead_tup` がしきい値未満**: トリガーが高すぎます。2.3節へ。
- **`autovacuum_sec` が長く `autovacuum_count` が多い**: コストベース遅延で遅くなっています。3節へ。
- **`xid_age` が10億を超える**: そのテーブルがwraparoundリスクの中心です。順番を入れ替えて先に処理します。

`n_dead_tup` は推定値です。順位付けに使い、絶対値として信じません。

### 7.2 いま何が止めているか

```sql
-- 実行中のvacuum
SELECT pid, relid::regclass AS table, phase,
       heap_blks_scanned, heap_blks_total,
       index_vacuum_count, dead_tuple_bytes, delay_time
FROM pg_stat_progress_vacuum
ORDER BY dead_tuple_bytes DESC;

-- 最も古いスナップショットを保持するセッション
SELECT pid, state, now() - xact_start AS duration,
       age(backend_xmin) AS xmin_age, left(query, 60) AS query
FROM pg_stat_activity
WHERE backend_xmin IS NOT NULL
ORDER BY age(backend_xmin) DESC
LIMIT 5;

-- horizonを固定しているスロットとpreparedトランザクション
SELECT slot_name, active, age(xmin) AS xmin_age, age(catalog_xmin) AS catalog_age
FROM pg_replication_slots
WHERE xmin IS NOT NULL OR catalog_xmin IS NOT NULL
ORDER BY age(xmin) DESC NULLS LAST;

SELECT gid, prepared, age(transaction) AS xid_age
FROM pg_prepared_xacts
ORDER BY age(transaction) DESC;
```

`delay_time` はPG 18の `track_cost_delay_timing` を有効にしたときだけ埋まります。これが全体時間の大きな割合を占めるなら、ボトルネックはI/Oではなく **コスト遅延の設定** です。

## 8. まとめ — 5つだけ順番に

1. **トリガーをテーブルサイズに合わせる。** 既定の20%は1億行のテーブルで2,000万件です。大きなテーブルは `scale_factor` を0.01以下に下げるか、0にして固定しきい値を使います。PG 18の `max_threshold` は5億行以上でしか効きません。
2. **ワーカーを増やすなら予算も増やす。** `autovacuum_vacuum_cost_limit` を上げずに `max_workers` だけ増やすと、ワーカーあたりの予算が割れて全体の速度はそのまま、個々の処理は遅くなります。PG 18の `worker_slots` が上限です。
3. **回収できないときは4か所を見る。** `pg_stat_activity`(長期・アイドルトランザクション)、`pg_replication_slots`(非アクティブスロット)、`pg_prepared_xacts`(2PC)、`pg_stat_replication`(`hot_standby_feedback` のhorizon)。この4か所で全部です。
4. **wraparoundを監視する。** `age(relfrozenxid)` をダッシュボードに載せます。1.5億(aggressive)、2億(強制)、16億(failsafe)が段階で、PG 19は1億件残りで警告します。PG 18のeager freezingはaggressive vacuumの負担を前もって分ける装置です。
5. **bloat回収は無停止で行う。** PG 19なら `REPACK (CONCURRENTLY)` が `VACUUM FULL` の代わりになります。replica identityと空き領域を先に確認し、`pg_stat_progress_repack` で見守ります。

最後に、これらすべての調整の出発点は **何が回収されていないかを知ること** です。dead tuple比率、最後のvacuum時刻、XID ageという3つの数字をテーブルごとに見られれば、ほとんどの問題は「autovacuumを有効にすべき」ではなく「しきい値が高すぎる」か「誰かがhorizonを握っている」に絞られます。その2つを区別するために、この記事の半分を使いました。

REPACKや `pg_plan_advice` などPG 19の他の変更は [PostgreSQL 19 — REPACKからpg_plan_adviceまで](/ja/posts/postgresql-19/) に、HOT判定とVisibility Mapの細かい動作は [PostgreSQLインデックス設計の実務](/ja/posts/postgresql-index-design/) にあります。
