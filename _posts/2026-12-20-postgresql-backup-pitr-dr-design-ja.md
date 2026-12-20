---
layout: post
title: "PostgreSQL バックアップ・PITR と DR の実践設計 — 論理・物理、増分、pgBackRest、リストア検証まで"
summary: "PostgreSQL 19 の WAL アーカイブと PITR、ネイティブ増分バックアップと pg_combinebackup、pgBackRest 2.60、CloudNativePG 1.31・Barman Cloud Plugin まで。RPO/RTO 設計からリストア訓練のチェックリストまで整理します。"
image: /img/og/postgresql-backup-pitr-dr-design-ja.png
image_alt: "PostgreSQL バックアップ・PITR と DR の実践設計 — 論理・物理、増分、pgBackRest、リストア検証まで"
category: 開発
lang: ja
ref: postgresql-backup-pitr-dr-design
permalink: /ja/posts/postgresql-backup-pitr-dr-design/
---

<dl class="facts">
  <div><dt>PostgreSQL</dt><dd>19</dd></div>
  <div><dt>pgBackRest</dt><dd>2.60.1</dd></div>
  <div><dt>CNPG</dt><dd>1.31.0</dd></div>
  <div><dt>Barman</dt><dd>0.16.0</dd></div>
</dl>

## バックアップがあることと、復旧できることは違う

PostgreSQL を長く運用していると、「バックアップは毎晩回っている」という状態と「昨日の 12 時 55 分の状態に戻してほしい」という要求の間には大きな隔たりがあると分かります。`pg_dump` で取ったダンプは 1 つのテーブルを戻すのには向いていますが、特定の時刻まで戻すことはできません。`pg_basebackup` の物理バックアップも、それだけではバックアップが終わった時点までしか復旧できません。両者をつなぐのが、完了した WAL セグメントを貯め続ける**継続的アーカイブ**であり、これが **PITR（Point-in-Time Recovery）** の土台です。PostgreSQL 19 のドキュメントはこの点をはっきり書いています。「`pg_dump` と `pg_dumpall` はファイルシステムレベルのバックアップを作らず、継続的アーカイブの一部にはできない。論理ダンプであり、WAL リプレイに使うには情報が足りない」。PostgreSQL 19 の REPACK や `pg_plan_advice` などの変化は [PostgreSQL 19 実践まとめ](/ja/posts/postgresql-19/) で扱いました。この記事ではその上で「何を、どこに、どれくらいの頻度で、そして本当に戻せるかをどう確かめるか」を扱います。

2026 年 12 月時点での最新の基準線は次のとおりです。

- **PostgreSQL 19** — `pg_basebackup --incremental`、WAL サマリ（`summarize_wal`）、`pg_combinebackup` へと続くネイティブの増分バックアップが定着しました。
- **pgBackRest v2.60.1**（2026-11-16）— v2.60.0（2026-10-18）で、ページチェックサムの誤りを既定でエラーにする `checksum-page-error` が入り、v2.59.3（2026-10-04）は弱い暗号化サブキーを生成するバグを緊急修正しました。
- **CloudNativePG 1.31.0**（2026-12-10）— PostgreSQL 19 と Kubernetes 1.37 をサポートします。インラインツリー（in-tree）の Barman Cloud バックアップをサポートする最後のマイナーリリースです（1.32.0 で削除予定）。
- **Barman Cloud Plugin v0.16.0**（2026-11-09）— CNPG でオブジェクトストレージバックアップを担う CNPG-I プラグインです。

この記事は 6 つの部分に分けて、運用ですぐ手を入れるところを整理します。

1. バックアップ戦略と RPO/RTO 設計 — 論理・物理・継続的アーカイブの比較、3-2-1-1-0
2. WAL アーカイブと PITR の仕組み — `archive_command` と `archive_library`、5 種類の復旧ターゲット、`recovery_target_action` の落とし穴
3. PostgreSQL ネイティブ増分バックアップと合成 — `pg_basebackup --incremental`、`pg_combinebackup`、`pg_verifybackup`
4. pgBackRest 2.60 の実践設定 — stanza、full/diff/incr、S3 リポジトリと保持、PITR 復旧
5. Kubernetes: CloudNativePG 1.31 + Barman Cloud Plugin 0.16 — インラインツリーからの移行、`ObjectStore`、`ScheduledBackup`、PITR
6. リストア訓練と障害診断のチェックリスト

## 1. バックアップ戦略と RPO/RTO 設計

### 1.1 論理・物理・継続的アーカイブの比較

PostgreSQL で選べるバックアップは大きく 3 層です。どれかが別のものを置き換えることはなく、3 層をそれぞれ別の目的で併用するのが普通です。

| 項目 | 論理バックアップ（`pg_dump`） | 物理バックアップ（`pg_basebackup`） | 物理 + WAL アーカイブ（PITR） |
|---|---|---|---|
| 範囲 | データベース・オブジェクトを選択可 | クラスタ全体 | クラスタ全体 |
| 形式 | SQL スクリプトまたはカスタム形式（`-Fc`・`-Fd`・`-Ft`） | データファイルのコピー + `backup_manifest` | ベースバックアップ + 完了した WAL セグメント |
| 復旧時点 | ダンプが見た一貫スナップショットの時点 | バックアップ終了時点（`-X stream` で含めた WAL まで） | アーカイブにある任意の時点 |
| PITR | 不可（公式ドキュメントが明記） | WAL アーカイブを併用すれば可 | 本来の目的 |
| 復旧速度 | 遅い（ロード・インデックス再作成） | 速い | ベース復元 + WAL リプレイ量に比例 |
| バージョン・アーキテクチャの可搬性 | 別のメジャーバージョン・アーキテクチャへ可 | 同じメジャーバージョン・アーキテクチャ | 同じメジャーバージョン・アーキテクチャ |
| 主な用途 | 部分復旧、アップグレード確認、監査スナップショット | 定期フルバックアップ、スタンバイのシード | 分単位以下の RPO を求める災害復旧 |

- **`pg_dump`** は MVCC スナップショットを読み、一貫した論理ダンプを作ります。`-Fd`（ディレクトリ形式）と `-j` を組み合わせるとテーブル単位で並列にダンプ・復元できます。しかしファイルシステムレベルのバックアップではなく WAL リプレイには使えず、復元時にインデックスを作り直すため、大容量では RTO が長くなります。
- **`pg_basebackup`** はレプリケーションプロトコルでクラスタ全体をファイルレベルでコピーします。バックアップ中は自動でバックアップモードに入り抜け、結果にはファイルチェックサムを収めた `backup_manifest` が付きます（既定のチェックサムアルゴリズムは `CRC32C`）。バックアップ自体はオンラインで取れますが、復元後に一貫した状態で開くにはバックアップ中・後の WAL が必要です（`-X stream` はその WAL をバックアップに同梱します）。
- **継続的アーカイブ（PITR）** は完了した WAL セグメント（既定 16MB）をアーカイブに貯め続け、ベースバックアップの時点から任意の時点までリプレイできるようにします。制約もはっきりしています。クラスタ全体しか復旧できず部分復旧はできません。ベースバックアップの開始時点までさかのぼる連続した WAL が必要です。アーカイブストレージは WAL 生成量だけ増え続けます。

### 1.2 RPO/RTO から選ぶ組み合わせ

RPO（Recovery Point Objective）は「どれだけのデータを失ってよいか」、RTO（Recovery Time Objective）は「どれだけ早くサービスに戻る必要があるか」です。ツールを先に選ぶのではなく、この 2 つの数字を先に決めてから組み合わせを選びます。

| 目標 | 必要なもの | 現実的な手段 |
|---|---|---|
| RPO 24 時間、RTO 数時間 | 1 日 1 回のフルバックアップ | `pg_dump` または `pg_basebackup` を毎日実行 |
| RPO 数分、RTO 数十分〜数時間 | 週 1〜日 1 回の物理フル + WAL アーカイブ | pgBackRest などの物理フル + `archive_timeout` 60 秒前後 |
| RPO 0（同期レプリケーション）、RTO 分 | 同期スタンバイ + 別建てのアーカイブバックアップ | `synchronous_commit`・同期スタンバイ + オブジェクトストレージバックアップ |
| リージョン消失への備え | オフサイトのオブジェクトストレージにベースと WAL | 別リージョンの S3 バケット、バージョニング・Object Lock |

RPO を実際に決めるのは `archive_timeout` だけではありません。`min(archive_timeout, WAL 生成ペース, アーカイブパイプラインの遅延)` のうち最も遅いものが RPO です。`archive_timeout` を 60 秒にしても、アーカイブコマンドが 10 分間失敗していれば、その瞬間の RPO は 10 分を超えます。RTO はベースバックアップのサイズ、復元帯域、リプレイする WAL の量、昇格とトラフィック切替の時間の合計です。週 1 回のフルと日 1 回のフルのどちらを選ぶかは、RPO よりむしろリプレイする WAL の量（つまり RTO）とアーカイブ保持コストで決めます。読み取り拡張とフェイルオーバーの設計は [DB の読み書き分離と PgBouncer 実践設計](/ja/posts/database-read-write-split-pgbouncer-design/) と合わせて見るとよいでしょう。

### 1.3 3-2-1-1-0 ルール

広く使われる **3-2-1-1-0** バックアップルールを PostgreSQL 運用にそのまま当てはめるとこうなります。

| 数字 | 意味 | PostgreSQL での実装 |
|---|---|---|
| 3 | データのコピーを 3 つ以上 | プライマリ + スタンバイ + 別ストレージのバックアップ |
| 2 | 異なるメディアを 2 種以上 | ローカルブロックストレージ（スタンバイ）+ オブジェクトストレージ |
| 1 | オフサイトのコピーを 1 つ以上 | 別リージョン・別アカウントのバケット |
| 1 | オフラインまたは不変（immutable）のコピーを 1 つ | S3 Object Lock・バージョニングのロック、または保管後に切り離したメディア |
| 0 | 復元検証でのエラー 0 件 | 定期的なリストア訓練で実際に復元・起動・整合性を確認 |

最後の 0 が要です。ランサムウェアや運用者のミスによる削除・上書きを防ぐには不変コピーが必要で、そのコピーが本当に復元できるか確かめなければ、ほかの数字は飾りにすぎません。オブジェクトストレージのライフサイクルやパーティション単位の削除ポリシーは [PostgreSQL パーティショニングと保持設計](/ja/posts/postgresql-partitioning-retention-design/) の保持の考え方と一緒に設計します。

### 1.4 バックアップ・復旧の全体フロー

```mermaid
flowchart TD
  A["プライマリ PostgreSQL"] -->|"ストリーミングレプリケーション"| B["スタンバイ (ホットスタンバイ)"]
  A -->|"pg_basebackup / pgBackRest full·diff·incr"| C["ベースバックアップ保管先"]
  A -->|"完了した WAL セグメント (既定 16MB)"| D["WAL アーカイブ (S3・オブジェクトストレージ)"]
  C --> E["復旧先 (隔離したインスタンス・名前空間)"]
  D --> E
  E --> F["pg_combinebackup・pg_verifybackup で検証"]
  F --> G{"復旧ターゲットに到達したか?"}
  G -->|"一時停止 (pause)"| H["SELECT で確認後 pg_wal_replay_resume()"]
  G -->|"昇格 (promote)"| I["新しいタイムラインでサービス復帰"]
  H --> I
```

- **左の枝（スタンバイ）** は可用性と短い RTO を担います。しかしスタンバイはプライマリのミスもそのまま複製します（誤って `DELETE` をコミットすればスタンバイにも反映されます）。バックアップの代わりにはなりません。
- **中央・下の枝（ベース + WAL）** が PITR の材料です。ベースバックアップはある時点の出発点、WAL アーカイブはその後の変更をすべてリプレイする材料です。
- **復旧先** は必ず本番と隔離した場所で先に検証します。`pause` で止めて読み取りクエリで望む時点かを確かめ、`pg_wal_replay_resume()` で終える流れが安全です。

## 2. WAL アーカイブと PITR の仕組み

### 2.1 WAL アーカイブの設定 — wal_level、archive_mode、archive_command と archive_library

WAL アーカイブは「完了した」セグメントに対してだけ動きます。セグメントが 16MB 埋まるか強制スイッチが起きて初めて、アーカイブコマンドが呼ばれます。関連設定は次のとおりです。

| 設定 | 値 | メモ |
|---|---|---|
| `wal_level` | `replica`（既定）以上、論理デコードを使うなら `logical` | `minimal` では `archive_mode` を有効にできない。サーバ起動時のみ変更可 |
| `archive_mode` | `off` / `on` / `always` | サーバ起動時のみ変更可。`always` は復旧・スタンバイ中もアーカイブ |
| `archive_command` | シェルコマンド。`%p`（パス）・`%f`（ファイル名）を置換 | 成功時のみ終了コード 0。設定再読み込みで変更可 |
| `archive_library` | C のアーカイブモジュール名 | `archive_command` と**両方**設定するとエラー |
| `archive_timeout` | 通常 60 秒前後 | 低トラフィック時に強制スイッチ。セグメントはそのまま 16MB |

- **`archive_mode = always`** は復旧中やスタンバイのサーバでもアーカイブを有効にします。スタンバイが受け取った WAL を再アーカイブする場合や、スタンバイでバックアップを取る構成で使います。`on` と `always` は通常運用では違いがありません。
- **`archive_command` と `archive_library`** は排他です。両方設定するとサーバがエラーを出します。`archive_mode` を `on` にして `archive_command` を空文字（`''`）にするとアーカイブは一時停止状態になり、WAL が `pg_wal/` に溜まり続けます（ディスクが満杯になると PostgreSQL は PANIC で停止します）。
- **`/bin/true` のような回避策は禁物**です。ドキュメントは「何もせず true を返すだけのコマンドは事実上アーカイブを無効にするが、アーカイブ復旧に必要な WAL ファイルの連続性（チェーン）も断ち切る」と警告しています。成功時のみ 0 を返し、既存ファイルを上書きしないよう `test ! -f` を前に置くのが基本です。
- アーカイブコマンドがシグナル（サーバ停止用の SIGTERM を除く）や 125 より大きい終了コード（コマンドが見つからないなど）で終わり、`ERROR`/`FATAL` を出した場合、アーカイバプロセスは中断され postmaster が再起動します。この場合は `pg_stat_archiver` に失敗として数えられないので、ログも併せて見ます。
- クラッシュ後、サーバが同じ WAL ファイルを再びアーカイブしようとすることがあります。既存のアーカイブと内容が同じで完全に永続化されていれば 0（または `true`）、内容が異なれば 0 以外を返す必要があります。

```conf
# postgresql.conf
wal_level = replica
archive_mode = on
archive_command = 'test ! -f /archive/wal/%f && cp %p /archive/wal/%f'
archive_timeout = 60
```

```sql
SELECT archived_count, failed_count,
       last_archived_wal, last_archived_time,
       last_failed_wal, last_failed_time
FROM pg_stat_archiver;
```

`failed_count` が増えたり `last_archived_time` が現在時刻から離れたりしたら即座に確認します。`pg_wal/` ディレクトリのサイズも一緒に監視すれば、アーカイバが止まったままディスクが満杯になるのを防げます。

### 2.2 archive_timeout とストレージコスト

`archive_timeout` はトラフィックの少ない時間帯に、まだ埋まっていないセグメントがアーカイブされず RPO が伸びるのを防ぎます。0 より大きいと、最後のセグメントスイッチからその時間が経ち、データベースの活動（チェックポイントを含む）があったときに新しいセグメントへ強制切替します。問題は**強制的に閉じられたセグメントも満杯のセグメントと同じ 16MB の大きさ**だという点です。アーカイブ容量は次のように計算します。

`1 日の最大セグメント数 = 86,400 ÷ archive_timeout（秒）`、`1 日の最大容量 = セグメント数 × 16MiB`

| `archive_timeout` | 1 日の最大セグメント数 | 1 日の最大容量（強制スイッチのみ） |
|---|---|---|
| 30 秒 | 2,880 | 約 45GiB |
| 60 秒 | 1,440 | 約 22.5GiB |
| 300 秒（5 分） | 288 | 約 4.5GiB |
| 900 秒（15 分） | 96 | 約 1.5GiB |

- 60 秒はドキュメントが言う「1 分程度が普通は妥当」な範囲で、低トラフィック時でも RPO を 1 分以内に抑える値です。ただし 7 日保持なら強制スイッチだけで約 157GiB 溜まります。実際の WAL 生成量の方が多ければ、そちらが上限になります。
- 容量が負担なら `archive_timeout` を伸ばす（代わりに低トラフィック時の RPO が伸びる）、オブジェクトストレージのライフサイクルで保持を管理する、pgBackRest などの圧縮を使う、といった選択になります。もっと短い RPO が本当に必要ならアーカイブではなくストリーミングレプリケーション（同期スタンバイ）を使います。
- コストを積算するときは、セグメントの元サイズ（非圧縮）と実際の保存量（圧縮・ライフサイクル・バージョニング）を分けて見ます。バージョニングや Object Lock が有効なら、削除したオブジェクトも課金されることがあります。

### 2.3 5 種類の復旧ターゲット

既定の動作は WAL の末尾まで復旧することです。もっと早い時点で止めるには、次のパラメータのうち**最大 1 つだけ**を指定します。2 つ以上を設定ファイルに書くとサーバがエラーを出します。いずれもサーバ起動時のみ設定できます。

| 設定 | 基準 | 用途 |
|---|---|---|
| `recovery_target = 'immediate'` | 一貫した状態に達した直後（オンラインバックアップならバックアップ終了時点） | バックアップ自体が開けるかの確認 |
| `recovery_target_name` | `pg_create_restore_point()` で作った名前付き復元ポイント | デプロイ・マイグレーション直前の時点をアプリが事前に付ける |
| `recovery_target_time` | タイムスタンプ。タイムゾーンオフセット（`+09`）または IANA 名（`Asia/Seoul`）、タイムゾーン略語は不可 | 誤操作が起きた時刻（例：`2026-12-20 12:55:00+09`） |
| `recovery_target_lsn` | `pg_lsn` 値（例：`0/16B3748`） | 正確な WAL 位置、CDC・レプリケーションの基準 |
| `recovery_target_xid` | 32 ビットまたは 64 ビットの XID（64 ビットは下位 32 ビットのみ使用、3 以上） | 特定のトランザクションの直前・直後 |

- **`recovery_target_inclusive`**（既定 `on`）は `time`・`lsn`・`xid` にちょうど一致するトランザクションを含めるかを決めます。`off` ならターゲットの直前で止まります。
- **`recovery_target_timeline`**（既定 `latest`）はどのタイムラインをたどるかを決めます。`current` はベースバックアップを取った時点のタイムライン、`0x11` のように `0x` を付けた 16 進数は特定のタイムライン ID です。
- 名前付き復元ポイントはデプロイパイプラインから事前に打っておくと便利です。たとえばスキーママイグレーションの前に `SELECT pg_create_restore_point('pre-migration-20261220');` を実行しておけば、誤ったデプロイを `recovery_target_name` で正確に戻せます。マイグレーション自体の安全な手順は [ゼロダウンタイムのスキーママイグレーション実践](/ja/posts/zero-downtime-schema-migration/) で扱っています。

### 2.4 recovery_target_action の落とし穴 — pause・promote・shutdown

復旧ターゲットに達したときサーバがどう振る舞うかは `recovery_target_action` で決めます。

| 値 | 動作 | 注意 |
|---|---|---|
| `pause`（既定） | リプレイを止めて読み取りクエリを許可。`pg_wal_replay_resume()` を呼ぶと復旧を終える | `hot_standby` が無効なら `shutdown` と同じ動作。昇格が進行中なら `promote` と同じ。望む時点でなければサーバを止め、ターゲットを遅らせて再起動 |
| `promote` | 復旧を終えて書き込みを許可し、新しいタイムラインへ移る | 自動復旧・訓練に適する |
| `shutdown` | ターゲットでサーバを停止 | **`recovery.signal` は自動で削除されません。** 設定を変えるかシグナルファイルを自分で消さずに再起動すると即座に停止します |

- 復旧モードはデータディレクトリのシグナルファイルで決まります。`recovery.signal` があれば指定ターゲットまでの復旧（ターゲットがなければアーカイブ末尾まで）、`standby.signal` があればスタンバイモードです。**両方ある場合は `standby.signal` が優先**されます。正常に復旧が終わるとサーバは `recovery.signal` を削除し、再び復旧モードに入らないようにします。
- ターゲットを指定したのにアーカイブがターゲットに届く前に終わると、サーバは FATAL エラーで停止します。「復旧できたように見えて実は望む時点より前」という状態は黙って通り過ぎません。
- `recovery_target_action` はターゲットがなければ効果がありません。
- `restore_command` はアーカイブから WAL セグメントを取ってくるコマンドで、アーカイブにないファイルを求められたら 0 以外を返さなければなりません。`%f`（ファイル名）、`%p`（宛先パス）、`%r`（最後の有効な再起動ポイントのファイル名）が置換されます。

```conf
# 復旧時点の postgresql.conf（復旧後は削除するか recovery 既定値に戻す）
restore_command = 'pgbackrest --stanza=app archive-get %f "%p"'
recovery_target_time = '2026-12-20 12:55:00+09'
recovery_target_inclusive = on
recovery_target_timeline = 'latest'
recovery_target_action = 'promote'
```

### 2.5 タイムラインの分岐

復旧したサーバが `promote` で書き込みを始めたりスタンバイが昇格したりすると、PostgreSQL はそれまでのタイムラインを引き継がず、**タイムライン ID（TLI）を 1 つ上げた新しいタイムライン**を始めます。このときアーカイブには `00000002.history` のようなヒストリファイルが残り、どの地点で以前のタイムラインと分かれたかが記録されます。同じ元から 2 回昇格すればタイムラインは 1 → 2 と 1 → 2′ のように分かれ、アーカイブには複数タイムラインの WAL が混ざります。

```mermaid
sequenceDiagram
  participant P as 元のプライマリ
  participant A as WAL アーカイブ
  participant R as 復旧サーバ
  P->>A: タイムライン 1 の WAL 00000001000000000000000A
  Note over P: 12:00 に障害で昇格が発生
  P->>A: 00000002.history を書いてタイムライン 2 を開始
  P->>A: タイムライン 2 の WAL 00000002000000000000000B
  R->>A: recovery_target_time 11:55 を要求 (タイムライン 1)
  A-->>R: タイムライン 1 の WAL を再生して停止
  Note over R: 昇格で新しいタイムライン 3 へ分岐
```

- `recovery_target_timeline = 'latest'`（既定）はアーカイブで見つけた最も新しいタイムラインをたどります。スタンバイが昇格に追従するには良いのですが、障害より前の時点を確認したい復旧では意図しないタイムラインを選ぶことがあります。
- 障害前のタイムラインで止めたいときは `current` または 16 進 ID（`0x11`）を明示します。CNPG では同じ役割を `recoveryTarget.targetTLI` が担います。
- タイムラインが分かれた後、アーカイブだけではどちらが本番の正しい歴史か分かりません。復旧したサーバのタイムライン番号、ヒストリファイル、`pg_controldata` の最新チェックポイントのタイムラインを併せて記録しておきます。

## 3. PostgreSQL ネイティブ増分バックアップと合成

### 3.1 WAL サマリ（summarize_wal）

PostgreSQL のネイティブ増分バックアップは、「前回のバックアップ以降どのブロックが変わったか」をサーバが WAL サマリファイルから計算してくれる仕組みです。サマリファイルは `pg_wal/summaries` ディレクトリに溜まり、増分バックアップには**前回バックアップの開始 LSN から今回バックアップの開始 LSN まで**を覆うサマリファイルがすべて必要です。

```conf
# postgresql.conf — summarize_wal はサーバ再起動が必要
wal_level = replica
summarize_wal = on
wal_summary_keep_time = '30d'
```

- `summarize_wal` の既定値は `off` です。プライマリでもスタンバイでも有効にできますが、`wal_level = minimal` のサーバでは `summarize_wal = on` で起動できません（起動後に切り替えるとサマライザは動きますが、`minimal` の WAL に対するサマリは作りません）。
- `wal_summary_keep_time` の既定値は 10 日（分単位の設定）です。増分バックアップを取る間隔より余裕をもって大きく取ります。必要なサマリが削除されていたり、サマライザが追いつけなかったりすると増分バックアップは失敗します。サーバは今回の開始 LSN を決めた直後に必要なサマリを探すので、まだディスクにない分は現れるまで待ちますが、すでに削除されていれば待っても意味がありません。
- 必要なサマリの LSN 範囲は連続している必要があるため、増分の元になるバックアップを途中で飛ばしたり、別サーバのマニフェストを混ぜたりしてはいけません。

### 3.2 `pg_basebackup --incremental`

増分バックアップは、前回バックアップのマニフェスト（`backup_manifest`）をサーバに渡して取得します。マニフェストはバックアップディレクトリのルートにあります。

```bash
# 1) 基準となるフルバックアップ
pg_basebackup -h pg-primary -U repl -D /backup/base/20261220-full \
  -F plain -X stream -c fast -l "full-20261220" -P

# 2) 最初の増分: 前回（フル）バックアップの backup_manifest を渡す
pg_basebackup -h pg-primary -U repl -D /backup/base/20261220-incr1 \
  -F plain -X stream -c fast -l "incr1-20261220" -P \
  --incremental=/backup/base/20261220-full/backup_manifest

# 3) 次の増分: 直前の増分のマニフェストを渡す（チェーン）
pg_basebackup -h pg-primary -U repl -D /backup/base/20261220-incr2 \
  -F plain -X stream -c fast -l "incr2-20261220" -P \
  --incremental=/backup/base/20261220-incr1/backup_manifest
```

- 結果のバックアップでは、リレーション（テーブル・インデックス）以外のファイルはすべてコピーされ、一部のリレーションファイルは前回バックアップ以降に変わったブロックとメタデータだけを収めた増分ファイルに置き換わります。
- 前回バックアップはサーバのより早いタイムラインにあっても構いませんが、サーバがそのタイムラインから離れた時点より後の WAL を必要としてはなりません。そうでなければ別の前回バックアップを選ぶか、新しいフルバックアップを取ります。
- **チェックポイントの制約**：増分バックアップは、前回バックアップより遅いチェックポイントからリプレイを開始できるときだけ可能です。プライマリでは各バックアップが新しいチェックポイントを起こすので常に満たされます。スタンバイでは最も新しいリスタートポイントからリプレイを始めるので、前回バックアップ以降の活動が少なく新しいリスタートポイントが作られないと増分バックアップが失敗することがあります。スタンバイで増分を取るなら、その間にリスタートポイントができるよう活動やチェックポイント間隔を確認します。
- `-c fast` はバックアップ開始時に高速チェックポイントを要求します。既定は次の予定チェックポイントを待つ `spread` です。

### 3.3 pg_combinebackup と pg_verifybackup

増分バックアップは**直接起動できません。** フルバックアップから最新の増分まで依存チェーン全体を集め、合成フルバックアップ（synthetic full）を作ってからでないとサーバを起動できません。

```bash
# 古い順に並べる
pg_combinebackup -o /restore/20261220-synthetic \
  /backup/base/20261220-full \
  /backup/base/20261220-incr1 \
  /backup/base/20261220-incr2

# 合成結果をマニフェスト基準で検証
pg_verifybackup /restore/20261220-synthetic
```

- 引数は**最も古いフルバックアップから最新の増分の順**です。出力ディレクトリは `-o` で必ず指定します。合成結果は再び増分の基準に使えるので、古いチェーンを合成物に畳んで（または新しいフルのように扱って）チェーンを短く保てます。
- `pg_combinebackup` は入力が正しいチェーンを成しているかだけを検証します。個々のバックアップが無傷かは確認しないので、ファイルの整合性は `pg_verifybackup` で別に確かめます。
- コピーを速くするには `-k`（ハードリンク）、`--clone`（Btrfs・XFS・APFS の reflink）、`--copy-file-range`（Linux・FreeBSD）を使います。`-k` は入力と出力が同じファイルシステムにある必要があり、出力ディレクトリを変更すると（サーバを起動するなど）入力バックアップにも影響するので、元を片付けるときだけに使います。テーブルスペースの位置は `-T old=new` で移します。
- **チェックサムの注意**：`pg_combinebackup` はページチェックサムを再計算しません。チェックサムを無効にしたクラスタで取ったバックアップと有効なバックアップを混ぜると、結果に不正なチェックサムのページが残ることがあります。`pg_checksums` でチェックサム状態を変えたなら、新しいフルバックアップを取るのが安全です。

### 3.4 制約と保持チェーンの管理

- **依存関係を PostgreSQL は追跡しません。** 公式ドキュメントは「PostgreSQL には、後の増分バックアップを復元するのにどのバックアップが必要かを自分で突き止める仕組みがない。フルバックアップと増分バックアップの関係を自分で記録し、後の増分の復元に必要になりうる以前のバックアップを消さないようにしなければならない」と明記しています。ネイティブ増分を使う瞬間に、バックアップカタログ（フル → 増分 1 → 増分 2、作成時刻、マニフェストのパス、失効予定日）を自分で管理することになります。
- **増分は大きなデータベースで意味を持ちます。** ドキュメントは「大部分のデータが変わらない、またはゆっくりしか変わらない比較的大きなデータベース」に向き、小さな DB ならフルバックアップの方が管理が単純で、全体が頻繁に変わる大きな DB では増分はフルより少し小さい程度だと説明しています。
- **保持のルール**：フルバックアップを消す前に、そのフルに依存する増分を先に整理します。チェーンを合成物に畳んだなら、新しい基準としてマニフェストを記録し直します。失効ポリシーがバックアップチェーンと WAL アーカイブの保持（ベースバックアップ開始時点から）の両方を覆っているか確認します。
- **バックアップ履歴ファイル**：ベースバックアップを取ると、アーカイブに `0000000100001234000055CD.007C9330.backup` のような履歴ファイルが残ります。そのファイルが必要とする WAL セグメントより前のセグメントは、そのベースバックアップの復元にはもう要りません。ただし複数のバックアップセットを保つときは、最も古いバックアップを基準にだけ整理します。

diff/incr チェーンと失効をツールが管理する pgBackRest と比べるとこうなります。

| 項目 | PostgreSQL ネイティブ増分 | pgBackRest 2.60 |
|---|---|---|
| チェーン・失効管理 | 手動（依存関係は未追跡） | ツールが full/diff/incr の依存を保って expire |
| 保存先 | ファイルシステム中心 | S3・GCS・Azure・SFTP・ローカル、バンドル・ブロック増分 |
| 暗号化・圧縮 | バックアップ手段次第 | `repo1-cipher-type`、`zstd` などを内蔵 |
| 並列処理 | `-j`（圧縮・転送） | `process-max`、`repo1-block` |
| 向くケース | 標準ツールだけで増分が必要、外部依存を最小にしたい | 運用バックアップ全般（保持・検証・オブジェクトストレージ） |

## 4. pgBackRest 2.60 の実践設定

### 4.1 stanza-create とバックアップの種類

pgBackRest で stanza はクラスタ 1 つ分のバックアップ設定単位です。まず PostgreSQL が pgBackRest のアーカイブコマンドを使うよう設定します。

```conf
# postgresql.conf
wal_level = replica
archive_mode = on
archive_command = 'pgbackrest --stanza=app archive-push %p'
```

```bash
# stanza の作成と接続確認
pgbackrest --stanza=app stanza-create
pgbackrest --stanza=app check

# フル / 差分（diff: 最後のフル以降）/ 増分（incr: 最後の任意のバックアップ以降）
pgbackrest --stanza=app --type=full backup
pgbackrest --stanza=app --type=diff backup
pgbackrest --stanza=app --type=incr backup

# リポジトリの状況（JSON 出力はダッシュボード・アラートに便利）
pgbackrest --stanza=app info --output=json
```

- **full** は全体のバックアップ、**diff** は最後のフル以降の差分、**incr** は最後のバックアップ（full・diff・incr を問わず）以降の差分です。incr はチェーンが長くなるほど復元時に読むバックアップが増えるので、週末フル + 平日 incr、月 1 回 diff のような組み合わせがよく使われます。
- `repo1-block=y`（ブロック増分）は大きなファイルの変わったブロックだけを保存し、`repo1-bundle=y` は小さなファイルをまとめてオブジェクトストレージのリクエスト数を減らします。どちらもオブジェクトストレージで効果が大きい設定です。
- `pgbackrest check` はアーカイブコマンドが実際に動くか、リポジトリに届くか、WAL アーカイブに穴がないかを確認します。スケジューラで定期的に回します。

### 4.2 pgbackrest.conf — S3 リポジトリ・保持ポリシー・並列処理

```ini
[global]
repo1-type=s3
repo1-path=/pg-backup
repo1-s3-bucket=acme-pg-backups
repo1-s3-region=ap-northeast-2
repo1-s3-endpoint=s3.ap-northeast-2.amazonaws.com
repo1-s3-uri-style=auto
repo1-storage-verify-tls=y

# 保存方式: 小さなファイルはバンドル、大きなファイルはブロック増分
repo1-bundle=y
repo1-block=y
repo1-block-size=4

# 暗号化: パスワードは設定ファイルに平文で置かず、
# PGBACKREST_REPO1_CIPHER_PASS 環境変数（シークレットマネージャから注入）で渡す
repo1-cipher-type=aes-256-cbc

# 保持: フル 4 個（個数基準）、diff 2 個、アーカイブはフル基準で失効
repo1-retention-full=4
repo1-retention-full-type=count
repo1-retention-diff=2
repo1-retention-archive=4

# 圧縮・並列・アーカイブ
compress-type=zst
compress-level=3
process-max=4
start-fast=y
archive-async=y
archive-push-queue-max=8GiB
spool-path=/var/spool/pgbackrest

[global:archive-push]
process-max=2

[app]
pg1-path=/var/lib/postgresql/19/main
pg1-port=5432
pg1-user=postgres
```

- **保持**：`repo1-retention-full=4` はフルバックアップを 4 個まで残します（`repo1-retention-full-type=count`、期間基準なら指定した期間）。`repo1-retention-diff=2` は diff を 2 個まで、`repo1-retention-archive` はアーカイブをどのフルバックアップ基準まで残すかを決めます。既定はフルの保持設定に従い、それより短くすると最も古いフルバックアップへの復元ができなくなります。
- **並列処理**：`process-max` はバックアップ・復元時にファイルを並列処理するプロセス数です。`[global:archive-push]` で別に低くしておくと、バックアップが忙しいときに WAL アーカイブが資源競合で遅れにくくなります。
- **`start-fast=y`** はバックアップ開始時に高速チェックポイントを強制し、予定チェックポイントを待たないようにします。`archive-async=y` はアーカイブプッシュを非同期にして PostgreSQL の `archive_command` 呼び出しを早く返します。このときスプールパス（`spool-path`）の容量も一緒に見ます。
- **`archive-push-queue-max`** は最も危険で、必ず知っておくべきオプションです。キューが上限を超えると pgBackRest は PostgreSQL に「アーカイブ成功」と伝えて WAL を**捨てます。** その瞬間からアーカイブログのストリームが途切れ、それ以降の時点への PITR は不可能になり、新しいバックアップが必要です。上限は大きめに取りつつ `pg_wal` の入るディスク余裕と併せて見積もり、この警告がログに出たら即対応します。
- `repo1-cipher-pass` は例のように設定ファイルに書かず、環境変数や権限を絞ったファイルで注入します。S3 へのアクセスは長期キーより IRSA・ロールベースの資格情報が安全です。

### 4.3 2.60 リリースの注意点

| バージョン | 日付 | 主な変更 |
|---|---|---|
| v2.60.1 | 2026-11-16 | 既定でないリポジトリのバックアップを `annotate` すると既定リポジトリの `backup.info` を上書きし、暗号化キーを失ってバックアップを復元できなくなるバグを修正。SFTP でのブロック増分復元の失敗（ファイルハンドルのリーク）、再接続後の use-after-free、メモリの過剰使用、OpenSSL の最低 TLS バージョン・エラー報告を修正 |
| v2.60.0 | 2026-10-18 | `checksum-page-error` オプション追加、GCS Workload Identity Federation（`repo-gcs-key-type=web-id`）、オブジェクトストレージの multi-file/range prefetch（`repo-storage-prefetch` 既定 3、`repo-storage-read-over` 既定 64KiB） |
| v2.59.3 | 2026-10-04 | OpenSSL がシステム乱数の取得に失敗しても無視して弱い暗号化サブキー・ソルトを作っていたバグを緊急修正（現在はエラーとして報告） |
| v2.59.2 | 2026-09-27 | PostgreSQL 19beta4/rc1/rc2 対応 |

- **`checksum-page-error` の挙動変化は運用に直結します。** v2.60.0 から `backup` はファイルごとに警告し末尾に警告総数を出す（既定は警告）のに対し、`restore` と `expire` は既定が**エラー**です。復元中に不正なページチェックサムのファイルに当たると復旧が中断され、クラスタは未完成のまま起動できません。`expire` は最も古い保持バックアップにチェックサム誤りがあると失効を拒否し、そのリポジトリのアーカイブ失効も一緒に止まります。
- この変化は「壊れたデータを黙って復元する」動きを止める意図的な設計ですが、壊れたページが 1 つあるだけで保持ポリシーが止まり、ストレージが増え続けます。チェックサム警告が出たら、まずどのファイル・ブロックかを確認し、原因（ディスク・メモリ・コピー経路）を調べます。警告だけで失効を進める必要があるなら `checksum-page-error=n` を使い、破損の可能性が残るなら新しいフルバックアップを取ってチェーンを新しく始めます。
- **v2.59.3 より古いバージョンを暗号化リポジトリで使っているなら即座に上げるべきです。** システム乱数の取得に失敗したとき、そのエラーを無視してメモリの非乱数値からサブキーとソルトを作り得たバグです。
- v2.60.1 は暗号化リポジトリで `annotate` 1 回により既定リポジトリの復旧キーを失い得るバグを修正したので、できるだけ 2.60.1 以上を使います。

### 4.4 PITR 復旧手順

```bash
# 1) 空の宛先ディレクトリに指定時刻で復元する
pgbackrest --stanza=app restore \
  --type=time --target="2026-12-20 12:55:00+09" \
  --target-action=promote \
  --destination=/restore/pgdata \
  --delta

# 2) 宛先ディレクトリの所有者・権限を確認して起動
pg_ctl -D /restore/pgdata -l /restore/postgres.log start

# 3) 復旧結果を確認
psql -h /restore -c "SELECT pg_is_in_recovery(), pg_last_xact_replay_timestamp();"
```

- `--type` は `default`（アーカイブ末尾まで）、`immediate`、`time`、`lsn`、`xid`、`name`、`standby` から選びます。`--target` に時刻を書くときはタイムゾーンオフセットを付けます。`--target-action` は `pause`（既定）、`promote`、`shutdown` で、`--target-exclusive` ならターゲットの直前で止まります。
- `--set` で特定のバックアップセットを選ばなければ、ターゲットに最も合うバックアップセット（フル + 依存する diff・incr）をツールが選びます。`--delta` は宛先に既にあるファイルと違うものだけを復元します。
- `--type=immediate` や特定時刻はバックアップセットが決まれば速く、`--type=name`・`xid` はアーカイブ全体を走査することがあり遅くなります。訓練でこの差を実測しておきます。

```mermaid
flowchart TD
  A["復旧要求 (時刻・LSN・名前)"] --> B["pgbackrest restore --type=time"]
  B --> C["ターゲットに合うフル + diff·incr チェーンを復元"]
  C --> D["restore_command で WAL アーカイブをリプレイ"]
  D --> E{"復旧ターゲットに到達したか?"}
  E -->|"いいえ — セグメント欠落"| F["欠落セグメント・タイムラインを確認して中断"]
  E -->|"はい"| G{"target-action"}
  G -->|"pause"| H["検証クエリの後 pg_wal_replay_resume()"]
  G -->|"promote"| I["新しいタイムラインへ昇格しサービス投入"]
  G -->|"shutdown"| J["正確な時点で停止、recovery.signal を確認"]
  H --> I
```

## 5. Kubernetes 環境: CloudNativePG 1.31 + Barman Cloud Plugin 0.16

### 5.1 インラインツリーからプラグインへ

CloudNativePG は 1.26 からインラインツリーの Barman Cloud バックアップ（`spec.backup.barmanObjectStore`）を段階的に廃止してきており、**1.31 がそれをサポートする最後のマイナーリリース**です。1.32.0 からネイティブ対応が削除されるので、執筆時点（1.31.0、2026-12-10）で 1.32 に上げる予定があるなら先にプラグインへ移します。

| 項目 | インラインツリー `spec.backup.barmanObjectStore` | Barman Cloud Plugin |
|---|---|---|
| 状態 | 1.26 から deprecated、1.31 が最後、1.32.0 で削除 | 推奨。CNPG 1.30+ と cert-manager・mTLS 証明書が必要、operator と同じ名前空間にインストール |
| 設定場所 | `Cluster.spec.backup` | `ObjectStore` CR（`barmancloud.cnpg.io/v1`）+ `Cluster.spec.plugins` |
| 保持ポリシー | `Cluster.spec.backup.retentionPolicy` | `ObjectStore.spec.retentionPolicy` |
| バックアップ実行 | `Backup`・`ScheduledBackup` の `method: barmanObjectStore` | `method: plugin` + `pluginConfiguration.name: barman-cloud.cloudnative-pg.io` |
| 外部クラスタ | `externalClusters[].barmanObjectStore` | `externalClusters[].plugin` |
| メトリクス | `cnpg_collector_last_failed_backup_timestamp` など | `barman_cloud_cloudnative_pg_io_last_failed_backup_timestamp` などへ名称変更 |
| 既存バックアップとの互換 | — | インラインツリーのバックアップと互換で、無損失に移行可能 |

- 移行の順序はこうです。① プラグインをインストール → ② 既存の `barmanObjectStore` の内容をそのまま移した `ObjectStore` を作成（保持ポリシーは `Cluster` から `ObjectStore.spec.retentionPolicy` へ移動）→ ③ `Cluster` から `spec.backup` を外し `plugins` に `barman-cloud.cloudnative-pg.io`（`isWALArchiver: true`）を加える**1 回の原子的な変更**（このときローリング更新が発生）→ ④ `ScheduledBackup` を `method: plugin` に変更 → ⑤ `externalClusters` の `barmanObjectStore` を `plugin` に変更 → ⑥ メトリクス名を差し替え。
- `ObjectStore` の `serverName` はインラインツリー API との互換のために残っているフィールドで、**空のままにします。** サーバ名が必要なら `Cluster` のプラグインパラメータ（`parameters.serverName`）で渡します。
- **CNPG 1.31.0** は PostgreSQL 19 をサポートし、新規クラスタの既定イメージは `19.0-system-trixie` です。Kubernetes 1.37 対応、CNCF Incubating 昇格後初のマイナーリリースで、`GHSA-725c-v6f3-3fwv`（initdb import の `monolith` 方式で `roles` が空でないと元のロールのパスワード検証子をログに書いていた問題）を修正しました。1.29.x・1.30.3 にもバックポートされています。
- アップグレード時は全クラスタで 1 回のローリング更新が起こり、インスタンス Pod の `automountServiceAccountToken` が無効になり、ブートストラップが Job から init コンテナに変わります。オンラインのボリュームスナップショットバックアップは専用 WAL ボリュームを含まなくなるので、スナップショットからの復旧にも WAL アーカイブが必要です。新規クラスタの証明書は ECDSA P-384 になり、operator が作るデータベースでは `PUBLIC` の `CONNECT` が取り上げられます。
- **Barman Cloud Plugin v0.16.0**（2026-11-09）はインスタンス Pod の隣にサイドカーとして付き、WAL アーカイブ・ベースバックアップ・復旧を行います。土台の `barman-cloud` v0.7.0 でベースバックアップの `zstd` 圧縮・`s3AddressingStyle`・SSE-C（顧客提供キー）が、v0.13.0 で `lz4` 圧縮が入りました。CNPG のドキュメントが言うとおり、**オブジェクトストレージのバックアップは増分・差分コピーをサポートしません。** 増分が必要なら物理バックアップを自分で運用するか、ボリュームスナップショット（ストレージクラスの対応次第）も併せて検討します。WAL アーカイブを構成すると CNPG は既定で RPO 5 分以内を保証すると案内しています。

### 5.2 ObjectStore

```yaml
apiVersion: barmancloud.cnpg.io/v1
kind: ObjectStore
metadata:
  name: pg-prod-s3
  namespace: db
spec:
  configuration:
    destinationPath: s3://acme-pg-backups/prod
    endpointURL: https://s3.ap-northeast-2.amazonaws.com
    s3Credentials:
      accessKeyId:
        name: pg-prod-s3-creds
        key: ACCESS_KEY_ID
      secretAccessKey:
        name: pg-prod-s3-creds
        key: SECRET_ACCESS_KEY
    wal:
      compression: zstd
      maxParallel: 8
    data:
      compression: zstd
  retentionPolicy: "30d"
  instanceSidecarConfiguration:
    retentionPolicyIntervalSeconds: 1800
```

- `.spec.configuration` はインラインツリーの `barmanObjectStore` と同じ形式です。`wal.maxParallel` は復旧時に WAL を並列ダウンロードして復旧時間を縮めます。
- `spec.retentionPolicy: "30d"` はインラインツリーで `Cluster` に置いていたものを移した場所です。バックアップ保持と WAL 保持をまとめて扱うので、PITR できうる期間をこれより長くしたいなら値を増やします。
- 本番では静的なアクセスキーシークレットより、インスタンスのサービスアカウントと IRSA・Workload Identity で資格情報を注入する方が安全です。
- `instanceSidecarConfiguration` はそのオブジェクトストアを使うすべてのインスタンスのサイドカーに適用され、変更すると次の調整時にクラスタのロールアウトが起きることがあります。

### 5.3 Cluster と ScheduledBackup

```yaml
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata:
  name: pg-prod
  namespace: db
spec:
  instances: 3
  imageName: ghcr.io/cloudnative-pg/postgresql:19.0-system-trixie
  storage:
    size: 100Gi
  walStorage:
    size: 10Gi
  plugins:
    - name: barman-cloud.cloudnative-pg.io
      isWALArchiver: true
      parameters:
        barmanObjectName: pg-prod-s3
```

```yaml
apiVersion: postgresql.cnpg.io/v1
kind: ScheduledBackup
metadata:
  name: pg-prod-nightly
  namespace: db
spec:
  # 6 フィールド cron（先頭が秒）。operator Pod のタイムゾーン（通常 UTC）で解釈されるので
  # UTC 17:30 = KST 02:30 と書く
  schedule: "0 30 17 * * *"
  backupOwnerReference: self
  cluster:
    name: pg-prod
  method: plugin
  pluginConfiguration:
    name: barman-cloud.cloudnative-pg.io
```

- `spec.plugins` の `isWALArchiver: true` が WAL アーカイブを有効にし、`parameters.barmanObjectName` がアーカイブ先の `ObjectStore` を指します。この 1 か所だけでベースバックアップも同じストアを使います。
- `ScheduledBackup.schedule` は**秒を含む 6 フィールド cron**（Go の `cron` パッケージ形式）で、Kubernetes CronJob の 5 フィールドとは違います。`spec.cluster` は作成後に変更できません。`backupOwnerReference: self` なら `ScheduledBackup` が `Backup` オブジェクトの所有者になり整理しやすくなります。`suspend: true` で予約だけ止められ、`immediate: true` なら作成直後に 1 回実行します。
- CNPG のドキュメントは「WAL アーカイブを構成すると、リージョンをまたいでも既定で RPO 5 分以内を提供する」と案内しています。この 5 分はアーカイブパイプラインが正常なときの値で、実際の RPO は `archive_timeout`（CNPG の既定値）とオブジェクトストレージの遅延によります。アーカイブの遅延・失敗はメトリクスで監視します。
- CNPG のリソースを GitOps で管理するなら、[Terraform・OpenTofu による IaC 実践設計](/ja/posts/terraform-opentofu-iac-production-design/) のシークレット・状態分離の原則を併せて当てはめます。復旧したクラスタが正常に起動するかの確認は [Kubernetes Probe とリソース制限の実践設計](/ja/posts/k8s-probes-and-resources-design/) の Probe 設計につながります。

### 5.4 PITR 復旧 — bootstrap.recovery

CNPG での復旧は既存クラスタをその場で戻すのではなく、**ベースバックアップから新しいクラスタをブートストラップ**する方式です。

```yaml
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata:
  name: pg-prod-restore
  namespace: db
spec:
  instances: 3
  storage:
    size: 100Gi
  bootstrap:
    recovery:
      source: pg-prod-origin
      recoveryTarget:
        targetTime: "2026-12-20T03:55:00Z"   # 12:55 KST
        exclusive: false
  externalClusters:
    - name: pg-prod-origin
      plugin:
        name: barman-cloud.cloudnative-pg.io
        parameters:
          barmanObjectName: pg-prod-s3
          serverName: pg-prod
  plugins:
    - name: barman-cloud.cloudnative-pg.io
      isWALArchiver: true
      parameters:
        barmanObjectName: pg-prod-s3
```

- `bootstrap.recovery.source` は `externalClusters` の項目名につながり、その項目の `plugin.parameters.serverName` が元クラスタのバックアップ接頭辞を指します。
- `recoveryTarget` には `targetTime`・`targetXID`・`targetName`・`targetLSN`・`targetImmediate` のうち 1 つだけを書きます。`targetTime` は RFC 3339 で、タイムゾーンのないタイムスタンプは UTC として解釈されるので `Z` や `+09:00` を明示します。`exclusive: true` ならターゲットの直前で止まり、`targetTLI` でタイムラインを固定できます。
- `targetTime`・`targetLSN` を指定すると operator がターゲットより前に完了した最も近いベースを自動で選びます。`targetName`・`targetXID`・`targetImmediate` は自動選択ができないので、`backupID`（Barman のバックアップ ID、例：`20261219T173000`）を併せて指定する必要があります。
- `recoveryTarget` を省略すると既定タイムライン（`latest`）の最新 WAL まで復旧します。復旧が終わって昇格するまではカタログ変更・ロールの上書きが許されず、復旧完了後に初めて `.spec.database`・`owner`・`secret` の設定が適用されます。
- 復旧したクラスタで再び WAL アーカイブを有効にするには `spec.plugins` を併せて置き、読み取り専用の元ストアと書き込み用ストアを分けることもできます。結果は `kubectl cnpg status`・`kubectl get backups` で確認します。

## 6. リストア訓練（Restore Drill）と障害診断チェックリスト

### 6.1 復旧可能性を確かめる自動化ルーチン

バックアップを検証する方法は 1 つだけです。実際に復旧してサービスとして開いてみることです。訓練は次の順序を固定してスケジュールで回します。

1. **隔離復元** — 本番とネットワーク・資格情報を分けた名前空間やホストに、最新のバックアップチェーン（フル + 依存する diff・incr）を復元します。本番 DB に接続できる権限は与えません。
2. **整合性検証** — `pg_verifybackup`（ネイティブ）または pgBackRest の復旧ログ・`pgbackrest info` でチェーンとチェックサムを確認します。起動後に `pg_is_in_recovery()`、`pg_last_xact_replay_timestamp()`、タイムラインを確認し、行数・最新の注文時刻・シーケンス値のようなアプリケーションの不変条件をクエリで検査します。インデックスの整合性が気になるなら `amcheck` の `bt_index_check()` を使います。関連する考え方は [PostgreSQL インデックス実践設計](/ja/posts/postgresql-index-design/) にあります。
3. **RTO・RPO の実測** — 復元開始からクエリを受け付けるまでの時間（RTO）と、最後にリプレイした WAL の時刻・LSN と障害想定時刻の差（RPO）を記録します。目標 RTO を超えたら、バックアップサイズ・ネットワーク・WAL リプレイ量・`process-max` から原因を探します。
4. **再バックアップの往復確認** — 復旧したクラスタでバックアップをもう 1 度取り、同じ手順でもう一度復旧できるか確かめます。復旧後にバックアップが壊れるケースを見つけられます。
5. **記録・片付け** — 使ったチェーン、所要時間、RPO・RTO、失敗点を文書化し、隔離した資源を片付けます。月 1 回以上のフル復元、週 1 回以上の増分チェーン復元を基本の周期とします。

### 6.2 よくある失敗 5 つ

| 症状 | 原因 | 確認 | 対応 |
|---|---|---|---|
| アーカイブ遅延 | `archive_command` の失敗・遅さ、スプール・ディスク不足、`archive-push-queue-max` 超過 | `pg_stat_archiver.failed_count`・`last_failed_wal`、`pg_wal` のサイズ、pgBackRest `archive-push` ログ | 失敗原因（権限・ネットワーク・容量）を解消。キュー超過で WAL が捨てられたならそれ以降の PITR は不可なので新しいフルバックアップ |
| WAL チェーンの断絶 | `/bin/true` による回避、既存アーカイブの上書き、手動削除、短い保持で必要な WAL を失効 | 復旧ログの `could not find file`、`pgbackrest info` の WAL 範囲、欠落セグメント名 | アーカイブを上書きしない（`test ! -f`）、保持期間をバックアップチェーンと遅延の余裕より長く、`pgbackrest check` を定期実行 |
| タイムラインの不一致 | 昇格によるタイムライン分岐、アーカイブに複数タイムライン、`recovery_target_timeline=latest` が意図しないタイムラインを選択 | `.history` ファイル、WAL ファイル名先頭 8 桁（タイムライン ID）、`pg_controldata` の最新チェックポイントタイムライン | 復旧時に `current` または `0x..` を明示。CNPG は `recoveryTarget.targetTLI` |
| 増分のベース削除 | ネイティブ増分で以前のフル・増分を先に失効、依存関係を無視した手動削除、`pg_combinebackup` チェーンの欠落 | バックアップチェーン・マニフェスト一覧、復旧ログの missing required backup | チェーンの依存関係表を管理。pgBackRest は依存関係を守って expire するので手動削除しない。ネイティブはフルを消す前に依存する増分から整理 |
| チェックサム誤り | ディスク・転送の破損、`pg_checksums` の状態変更後に混ざったチェーン、pgBackRest 2.60.0 以降の restore・expire 既定エラー | バックアップ・復旧ログのチェックサム警告、`pg_verifybackup` | 破損原因を調べて新しいフルバックアップ。`checksum-page-error=n` は警告だけにする一時しのぎで、失効拒否は古いバックアップの誤りを解消するまで続く |

### 6.3 診断の流れ

```mermaid
flowchart TD
  A["バックアップ・復旧の異常"] --> B{"復旧に失敗したか?"}
  B -->|"はい"| C{"エラーに could not find file・missing WAL があるか?"}
  C -->|"はい"| D["WAL アーカイブの欠落・チェーン断絶を確認"]
  C -->|"いいえ"| E{"タイムラインのエラーか?"}
  E -->|"はい"| F["ヒストリファイル・タイムライン ID を確認して明示"]
  E -->|"いいえ"| G{"チェックサム誤りか?"}
  G -->|"はい"| H["破損ブロックを調査して新しいフルバックアップ"]
  G -->|"いいえ"| I["pg_combinebackup チェーン・増分ベースの存在を確認"]
  B -->|"いいえ — アーカイブの遅延だけ"| J{"pg_stat_archiver の失敗・遅延か?"}
  J -->|"はい"| K["アーカイブコマンド・資格情報・容量・スプールを確認"]
  J -->|"いいえ"| L["pg_wal のサイズと archive-push-queue-max を確認"]
```

### 6.4 運用チェックリスト

**バックアップ設定**

- `wal_level = replica` 以上、`archive_mode = on`（スタンバイのバックアップ・再アーカイブなら `always`）、`archive_command` は成功時のみ 0 を返し既存ファイルを上書きしないか
- `archive_timeout` を 60 秒前後に置き、強制スイッチが生む容量（60 秒なら 1 日約 22.5GiB）を含めて保持期間とストレージ費用を見積もったか
- 保持ポリシー（フルの個数・期間）がバックアップチェーンと WAL アーカイブの両方を覆っているか（最も古いフルバックアップの開始時点まで WAL が残るか）
- ネイティブ増分を使うなら `summarize_wal = on`（再起動が必要）で `wal_summary_keep_time` が増分間隔より十分大きいか、チェーンの依存関係表を管理しているか
- pgBackRest 2.60.1 以上か、暗号化リポジトリなら 2.59.3 以上か、`archive-push-queue-max` と `pg_wal` のディスク余裕を併せて見積もったか
- CNPG 1.31 で Barman Cloud Plugin への移行を終えたか（1.32 でインラインツリー削除）、`ObjectStore.serverName` を空にしたか、`retentionPolicy` を `ObjectStore` に移したか

**監視・アラート**

- `pg_stat_archiver.failed_count` の増加、`last_archived_time` の遅れ、`pg_wal` サイズの増加にアラートがあるか
- pgBackRest `info` 基準で最新のフル・diff・incr の経過時間とバックアップ失敗のアラートがあるか
- CNPG で `barman_cloud_cloudnative_pg_io_last_failed_backup_timestamp`・`..._last_available_backup_timestamp`・`..._first_recoverability_point` をダッシュボードに載せているか
- チェックサム警告と失効拒否を見逃していないか

**リストア訓練**

- 月 1 回以上フル + 最新の増分チェーンで隔離環境への復元を実際に行ったか
- RTO・RPO を実測し、目標未達なら原因を記録したか
- 復元後に行数・最新時刻・シーケンス・インデックスなどの整合性を確認したか
- 訓練の結果とランブックを最新の状態に保っているか

バックアップは「回っている」という状態ではなく、「戻せる」という事実でだけ証明されます。`pg_stat_archiver` とバックアップリポジトリの状態、そして定期リストア訓練の記録を同じダッシュボードに置き、この 3 つがそろって青いときにだけバックアップが生きていると見るのが安全です。これらの指標を 1 か所で見る方法は [構造化ログとメトリクスの実践設計](/ja/posts/structured-logging-and-metrics-design/) で続けて読めます。
