---
layout: post
title: "MySQL 8.4・9.7 高可用性(HA)とレプリケーションの実務設計：GTID、Semi-Sync、InnoDB Cluster、Router・ProxySQL"
summary: "MySQL 8.4.13.1・9.7.4.1 LTS を基準に、GTID・Semi-Sync・Clone、InnoDB Cluster と Router・ProxySQL・Orchestrator の比較、フェイルオーバー 30 秒の内訳と Split-Brain 防御、運用チェックリスト 12 項目を整理します。"
image: /img/og/mysql-ha-replication-gtid-innodb-cluster-design-ja.png
image_alt: "MySQL 8.4・9.7 高可用性(HA)とレプリケーションの実務設計：GTID、Semi-Sync、InnoDB Cluster、Router・ProxySQL"
category: 開発
lang: ja
ref: mysql-ha-replication-gtid-innodb-cluster-design
permalink: /ja/posts/mysql-ha-replication-gtid-innodb-cluster-design/
---

<dl class="facts">
  <div><dt>MySQL 8.4 LTS</dt><dd class="long">8.4.13.1</dd></div>
  <div><dt>MySQL 9.7 LTS</dt><dd class="long">9.7.4.1</dd></div>
  <div><dt>expelTimeout 既定</dt><dd>5<small>秒</small></dd></div>
  <div><dt>実測フェイルオーバー</dt><dd class="long">24~31<small>秒</small></dd></div>
</dl>

レプリカを 1 台足せば高可用性が生まれると思うかもしれませんが、非同期レプリケーションはバイナリログを送って再生するだけです。ソースが止まった瞬間に誰が新しいソースになるのか、クライアントがそれをいつ知るのか、止まったソースが戻ってきたときに別のノードがすでにソースになっていたらその書き込みをどう止めるのか——これらはレプリケーションの外側の問題です。MySQL では、この判断を **Group Replication（合意）**、**MySQL Router・ProxySQL（ルーティング）**、そして **Orchestrator（トポロジー管理）** が分担します。

まず数字で感覚をつかみましょう。2026 年 12 月に公開された 3 ノード InnoDB Cluster の実測では、既定設定（MySQL 8.4.13、Router 8.4.10）で PRIMARY を凍結すると書き込みが **24〜31 秒**止まり、そのうち 9 件はグループがすでに新しい PRIMARY を選出したあとに失敗した書き込みでした。設定を 2 つ（`expelTimeout=0` と Router の `connect_timeout=1`）変えると、同じ条件で **約 7.5 秒**まで縮みます。ただしその設定には「6 秒のネットワーク瞬断でもメンバーが追放される」という代償があります。本稿では、その 30 秒がどこから来るのか、何を変えてよく、何を変えてはいけないのかを軸に MySQL の HA 設計を整理します。

基準バージョンは **MySQL 8.4.13.1 LTS**（2026-11-24）と **MySQL 9.7.4.1 LTS**（2026-11-24）、**MySQL Router 26.10.0**、**MySQL Shell 26.10.0.1**、**ProxySQL 3.0.13**（2026-11-28）、**Orchestrator 4.32.1**（2026-11-20）です。第 1 章で 2026 年末のバージョン体系と 11 月の緊急セキュリティパッチを、第 2 章で GTID・Semi-Sync・並列レプリケーション・Clone を、第 3 章で InnoDB Cluster と Group Replication の既定値を、第 4 章で Router・ProxySQL・Orchestrator を比較し、第 5 章でフェイルオーバー遅延・Split-Brain・トラブルシューティングを、第 6 章で InnoDB チューニングと運用チェックリスト 12 項目を扱います。

1. 2026 年末の MySQL バージョン地図と HA に影響する変更点 — 8.4・9.7 LTS、26.10 Innovation、11 月 CSPU、9.7 が Community Edition に下ろしたコンポーネント
2. GTID・Semi-Sync・並列レプリケーション・Clone — レプリケーション平面の設計と既定値
3. InnoDB Cluster と Group Replication の設計 — 一貫性レベル、フロー制御、分散リカバリ、制約
4. MySQL Router vs ProxySQL・Orchestrator — トラフィックのルーティングとフェイルオーバーの比較
5. フェイルオーバー遅延・Split-Brain・トラブルシューティング — 30 秒の内訳と ERROR 3100・1290
6. InnoDB チューニング・モニタリング・運用チェックリスト 12 項目

レプリケーション遅延と読み書き分離のアプリケーション側設計は [DB Read/Write 分離と PgBouncer の実務設計](/ja/posts/database-read-write-split-pgbouncer-design/)、別エンジンでの同じ問題は [PostgreSQL 高可用性と自動フェイルオーバー設計](/ja/posts/postgresql-ha-patroni-replication-failover-design/)、InnoDB のロックとデッドロックは [MySQL InnoDB のロックとデッドロック実務](/ja/posts/mysql-innodb-locks-and-deadlocks/)、分離レベルは [トランザクション分離と MVCC](/ja/posts/transaction-isolation-mvcc-design/)、無停止スキーマ変更は [無停止スキーママイグレーション](/ja/posts/zero-downtime-schema-migration/)、コネクションプールとタイムアウトは [タイムアウトとコネクションプールの実務設計](/ja/posts/timeout-and-connection-pool-design/)、終了順序は [Graceful Shutdown の実務設計](/ja/posts/graceful-shutdown-design/) に続けてあります。

## 1. 2026 年末の MySQL バージョン地図と HA に影響する変更点

### 1.1 いま動かしているバージョンはどこにあるか

2026 年 10 月 20 日のリリースと 11 月 24 日の緊急セキュリティパッチを基準にすると、サポート中のラインは 3 つです。LTS の **8.4** と **9.7**、そして Innovation ラインの **26.10** です。8.0 は 2026 年 4 月に Extended Support が終わり Oracle Sustaining Support だけが残り、Innovation ラインの 26.7 は 26.10 に置き換えられました。

| ライン | GA・最新パッチ（2026-12） | Premier / Extended | 備考 |
|---|---|---|---|
| MySQL 8.4 LTS | 2024-04-30・8.4.13.1 (2026-11-24) | 2029-04 / 2032-04 | `mysql_native_password` は既定で無効 |
| MySQL 9.7 LTS | 2026-04-21・9.7.4.1 (2026-11-24) | 2031-04 / 2034-04 | 9.7.0 で Enterprise 専用の複製コンポーネント 4 種を CE へ |
| MySQL 26.10 Innovation | 2026-10-20・26.10.0.1 (2026-11-24) | 次の Innovation まで | CalVer トラック、Health Monitor を CE に追加 |
| MySQL 8.0 | 2018-04・8.0.46 | 終了（Premier 2025-04） | Extended 2026-04 終了、Sustaining Support のみ |
| MySQL 26.7 Innovation | 2026-07-28・26.7.1 (2026-08-18) | 終了 | 26.10 に置き換え |

8.4 の Premier Support は 2029 年 4 月までなので焦りはありませんが、9.7 LTS が出た以上、新規クラスタは 9.7 へ進むのが自然です。9.7 は 8.4 よりサポート期間が 2 年長く、1.3 節で見るとおり HA 運用に必要だった可観測性コンポーネントが Community Edition に含まれます。逆に 8.4 で標準化済みの組織なら、9.7.4.1 まで上げてから 9.7 LTS へ移る経路が安全です。

### 1.2 2026 年 11 月の CSPU — サーバー外の脆弱性のほうが大きかった

Oracle は 2026-11-17 に 11 月の Critical Security Patch Update（CSPU）を発表し、MySQL のソースとバイナリは 2026-11-24 に公開されました。MySQL 関連の修正は 10 件で、そのうち 3 件はアカウントなしでネットワークから悪用できます。

| CVE | CVSS 3.1 | コンポーネント | プロトコル | 影響範囲 |
|---|---|---|---|---|
| CVE-2026-115557 | 9.8 | MySQL Shell Core Client（同梱 Python） | HTTP | MySQL Shell 26.10.0 |
| CVE-2026-114952 | 9.1 | MySQL Server クライアントプログラム | MySQL Protocol | 8.4.0〜8.4.13、9.7.0〜9.7.4、26.10 |
| CVE-2026-92392 | 8.1 | 同梱 curl | HTTP/2 | 8.4.0〜8.4.13、9.7.0〜9.7.4、26.10 |
| 残り 7 件 | 2.5〜7.2 | サーバー（Replication・Optimizer・Logging・GIS など） | MySQL Protocol | 認証済みアカウントが必要 |

よく引用される「最高 CVSS 9.1」は **サーバー側だけを見た値**です。CSPU 全体で最も高いのはサーバーではなく MySQL Shell に同梱された Python の 9.8（CVE-2026-115557）で、サーバーを上げるだけでは閉じません。MySQL Shell で AdminAPI を回しているなら Shell も 26.10.0.1 に上げる必要があります。同じ修正は Percona Server for MySQL（8.4.13-13、9.7.4-4）と Percona XtraDB Cluster にも 2026-12-23 までに反映されました。

MySQL 8.4 では `mysql_native_password` がすでに既定で無効で、9.0 で削除されました。既定の認証は 8.4 から `caching_sha2_password` です。HA 構成で追加する複製・Router・監視用アカウントも例外ではなく、昔の手順書にある `IDENTIFIED WITH mysql_native_password` は 9.7 ではそのまま失敗します。Router 26.10.0 は、`caching_sha2_password` の完全認証が必要な `COM_CHANGE_USER` で TLS の組み合わせによって 1045 が出ていたバグ（#40022146）を直したので、Shell と Router を最新パッチに揃えるのがよいでしょう。

### 1.3 MySQL 9.7 LTS が Community Edition に下ろした HA の道具

9.7.0（2026-04-21）の最大の変化は、Enterprise Edition 専用だった複製コンポーネント 4 種と Telemetry が Community Edition に入ったことです。HA 運用での意味ははっきりしています。「レプリケーションがなぜ遅いのか、グループがなぜ絞っているのか、誰が PRIMARY になるのか」を SQL で見られるようになります。

| コンポーネント | URN | 提供するもの |
|---|---|---|
| Replication Applier Metrics | `file://component_replication_applier_metrics` | `performance_schema.replication_applier_metrics`、`replication_applier_progress_by_worker` テーブル。待機回数・時間、コミット・イベント・バイト数、ワーカーごとの進捗 |
| Group Replication Flow Control Statistics | `file://component_group_replication_flow_control_stats` | `Gr_flow_control_throttle_count`、`Gr_flow_control_throttle_active_count`、`Gr_flow_control_throttle_time_sum`、`Gr_flow_control_throttle_last_throttle_timestamp` の状態変数 |
| Group Replication Resource Manager | プラグインコンポーネント | メンバーごとの applier・recovery チャネルの遅延とメモリ使用を監視し、過度なメンバーを追放して条件が戻れば再参加させる |
| Group Replication Primary Election | `file://component_group_replication_elect_prefers_most_updated` | フェイルオーバー時にバックログが最も少ない（最新の）セカンダリを PRIMARY として優先 |
| Telemetry | — | OpenTelemetry・Prometheus へのメトリクス送信（WL #17224） |

導入と利用は簡単です。Applier Metrics は `INSTALL COMPONENT 'file://component_replication_applier_metrics';` で入れられ、`replica_parallel_workers` が 0 だと動かないので並列レプリケーションが有効である必要があります。Primary Election は全メンバーにコンポーネントを入れ、各メンバーで `group_replication_elect_prefers_most_updated.enabled=ON` を設定します。全メンバーで揃えないと従来の重み・UUID 順の選択に戻ります。監視用の状態変数は `Gr_latest_primary_election_by_most_uptodate_members_trx_delta`（新しい PRIMARY と最も進んだセカンダリのトランザクション差）と `Gr_latest_primary_election_by_most_uptodate_member_timestamp` です。

9.7 では複製のバージョンポリシーも変わりました。**`replica_allow_higher_version_source`**（9.7.0、WL #17202）は既定値 `ON` で、`OFF` にするとレプリカがより新しいバージョンのソースへの接続を拒否します。ただし同一 LTS シリーズ内のパッチ差（例：ソース 9.7.5、レプリカ 9.7.1）は許可されます。無停止アップグレード中に「新しいソースが古いレプリカに付く」事故を防ぎたいときのスイッチです。

一方 9.7.2 では `group_replication_communication_stack` と `group_replication_ip_allowlist` が deprecated になりました（WL #17300）。前者は XCom スタックと MySQL 通信スタックのどちらを使うかを選ぶ変数で、InnoDB Cluster では既定値がすでに `MYSQL` です。独立した Group Replication を XCom で運用している環境は、9.7 でこの 2 変数が消える予定なので、MySQL 通信スタック（認証・ネットワーク名前空間をサポート）への移行を計画する必要があります。

### 1.4 Router・ProxySQL・Orchestrator・Shell — ツールのトラック

サーバーと違い、ルーティングと管理の道具はリリースモデルが異なります。MySQL Shell と MySQL Router は 26.7（2026-07-28）から **単一バージョンリリースモデル**に変わり、8.4・9.7 シリーズは終了、最新リリースが 8.4・9.7・26.10 サーバーをすべてサポートします。サーバーのバージョン番号に合わせて Router のバージョンを選ぶ習慣は捨てるべきです。

| ツール | 最新バージョン（日付） | HA に関わる変更 |
|---|---|---|
| MySQL Router | 26.10.0 (2026-10-20)、26.10.0.1 (2026-11-24) | TLS 証明書・鍵・CA・CRL を再起動なしで非同期リロード（`--reload-tls`、SIGHUP）。DHE 系の既定暗号スイートを削除。一時的な障害で隔離（quarantine）されたルートのせいで 6446 が再び開かないバグ（#38256424）、再起動直後に 6446 RW リスナーが閉じるバグ（#39215253）を修正 |
| MySQL Router 26.7 | 26.7.0 (2026-07-28) | `[http_server]` に `max_http_connections` 1024、`max_request_body_size`・`max_response_body_size` 16MiB の上限を新設（以前は無制限） |
| MySQL Shell | 26.10.0.1 (2026-11-24) | AdminAPI（`dba.createCluster`、`cluster.setOption`）を提供。26.10.0.1 は同梱 Python の脆弱性を修正 |
| ProxySQL | 3.0.13 Stable (2026-11-28) | REST API・Prometheus `/metrics` の HTTPS（`admin-restapi_use_ssl`）、MySQL のみ／PostgreSQL のみでの起動、MySQL パケット処理のメモリ破壊（GHSA-w9p8-gf9c-hffr）修正、`transaction_persistent` で失敗文のあとの SELECT がルーティングを外れるバグ（#6618）修正。3.1.13 Innovative と 4.0.13 Plugin Chassis はプレリリース |
| Orchestrator | 4.32.1 (2026-11-20) | 2026-04（`4.30.0`）から ProxySQL が維持。再起動時の Raft 状態復元前のキャッシュ初期化バグ、カスケード複製での誤った errant GTID 判定を修正。ProxySQL ホストグループ自動更新フックを内蔵 |

ProxySQL 3.0.13 は Stable ラインのセキュリティ・バグ修正リリースですが、現場でより多い誤りは `mysql-monitor_read_only_interval` などの監視周期をドキュメントと違って覚えていることです。ProxySQL にはバイナリ内蔵の既定値（read_only 確認 1000ms）と、パッケージ `/etc/proxysql.cnf` が最初に入れる値（1500ms）の違いがあります。第 4 章で整理します。

### 1.5 典型的な InnoDB Cluster スタック

本稿の基準構成は、3 ノードの InnoDB Cluster（Group Replication single-primary）の前に MySQL Router を置く形です。アプリケーションは Router の書き込みポート（6446）、読み取りポート（6447）、または読み書き自動分離ポート（6450）へ接続し、Router はメタデータキャッシュ（既定 ttl 0.5 秒）で現在の PRIMARY を追いかけます。

```mermaid
flowchart TB
  APP["アプリケーション · HikariCP<br/>2013 · 2003 · 1290 を再試行"] --> RT["MySQL Router 26.10<br/>メタデータ ttl 0.5秒"]
  RT -->|"6446 · 6450 書き込み"| P["PRIMARY<br/>MySQL 8.4.13.1"]
  RT -->|"6447 読み取り"| S1["SECONDARY 1<br/>MySQL 8.4.13.1"]
  RT -->|"6447 読み取り"| S2["SECONDARY 2<br/>MySQL 8.4.13.1"]
  P -->|"合意 · 認証"| S1
  P -->|"合意 · 認証"| S2
  S1 -->|"合意 · 認証"| S2
  DBA["DBA · MySQL Shell 26.10<br/>AdminAPI"] -.->|"状態 · 切替"| P
```

この構造ではデータ平面が Group Replication、判断平面が Group Replication の合意（誰が PRIMARY か）と Router のキャッシュ（どこへ送るか）に分かれます。その間に入る時間、つまり **疑い → 追放 → 選出 → Router 反映** が第 5 章で扱う 30 秒の正体です。逆に非同期レプリケーション（ソース + レプリカ 2 台）に Orchestrator と ProxySQL を載せる伝統的な構成も有効で、第 4 章で同じ基準で比較します。

## 2. GTID・Semi-Sync・並列レプリケーション・Clone — レプリケーション平面の設計

### 2.1 GTID ベースのレプリケーションを有効にする順序

MySQL 8.4 の既定値は `gtid_mode=OFF`、`enforce_gtid_consistency=OFF` です。GTID を使うならオンライン移行が必要で、一度に 1 段階しか進めません。`gtid_mode=ON` の前に `enforce_gtid_consistency=ON` が必要だという点を順序から落としがちです。

```sql
-- 1) すべてのサーバー: GTID 安全な文だけを許可
SET PERSIST enforce_gtid_consistency = ON;
-- 2) すべてのサーバー: 新規トランザクションは anonymous のまま、複製だけ GTID 許可
SET PERSIST gtid_mode = OFF_PERMISSIVE;
-- 3) すべてのサーバー: 新規トランザクションに GTID を付与
SET PERSIST gtid_mode = ON_PERMISSIVE;
-- 4) anonymous トランザクションが消えたか確認（0 であること）
SELECT @@GLOBAL.gtid_executed;
SHOW STATUS LIKE 'Ongoing_anonymous_transaction_count';
-- 5) すべてのサーバー
SET PERSIST gtid_mode = ON;
```

| `gtid_mode` | 新規トランザクション | 複製されたトランザクション | 使う場面 |
|---|---|---|---|
| `OFF` | anonymous | anonymous のみ | 既定値、GTID 未使用 |
| `OFF_PERMISSIVE` | anonymous | anonymous または GTID | 移行 1 段階目。GTID 複製を受け入れ始める |
| `ON_PERMISSIVE` | GTID | anonymous または GTID | 移行 2 段階目。旧バージョンソースの anonymous を消化 |
| `ON` | GTID のみ | GTID のみ | 目標状態。`SOURCE_AUTO_POSITION=1` が使える |

移行が終われば、レプリカは `CHANGE REPLICATION SOURCE TO ... SOURCE_AUTO_POSITION=1` でファイル・位置ではなく GTID 集合を基準に接続します。GTID ならフェイルオーバーで「どのバイナリログの何バイト目から」を人が計算する必要がありません。`gtid_purged` がレプリカの持つ集合を追い越せば `ERROR 1236`（必要な GTID がソースのバイナリログから purge 済み）としてすぐ表れます。Group Replication は GTID ベース複製の上に立つので、InnoDB Cluster を使うなら GTID は選択肢ではありません。

```ini
# /etc/my.cnf - 共通（source / replica）
[mysqld]
server-id                = 1
log_bin                  = mysql-bin
binlog_format            = ROW
gtid_mode                = ON
enforce_gtid_consistency = ON
log_replica_updates      = ON
binlog_expire_logs_seconds = 604800   # 既定 2592000（30 日）→ 7 日に短縮
sync_binlog              = 1
innodb_flush_log_at_trx_commit = 1
```

`log_bin` は MySQL 8.4 では既定で ON です（`--initialize` による手動初期化のときだけ OFF）。`binlog_expire_logs_seconds` の既定値は 2592000 秒（30 日）、`binlog_expire_logs_auto_purge` は既定 `ON` です。Clone や新規レプリカのプロビジョニングをよく行う環境では、バイナリログの保持期間がそのまま「どれだけ古いレプリカまで増分で追いつけるか」なので、30 日をそのままにしてディスクを圧迫するより、保持期間とディスクを併せて計算します。

### 2.2 Semi-Sync — コミット経路と AFTER_SYNC vs AFTER_COMMIT

Semi-Sync は **非同期レプリケーションのトポロジー**で「ソースがレプリカ 1 台以上の ACK を受けてからクライアントにコミット成功を返す」モードです。Group Replication は自前の合意（過半数認証）で同じ問題を解くので、InnoDB Cluster で Semi-Sync プラグインを別に使う必要はありません。

```sql
-- ソース
INSTALL PLUGIN rpl_semi_sync_source SONAME 'semisync_source.so';
-- レプリカ
INSTALL PLUGIN rpl_semi_sync_replica SONAME 'semisync_replica.so';
-- 双方の my.cnf または SET GLOBAL
-- rpl_semi_sync_source_enabled = ON
-- rpl_semi_sync_replica_enabled = ON
```

| 変数 | 既定値 | 意味 |
|---|---|---|
| `rpl_semi_sync_source_enabled` | `OFF` | ソースで Semi-Sync を有効化 |
| `rpl_semi_sync_replica_enabled` | `OFF` | レプリカが ACK を返すようにする |
| `rpl_semi_sync_source_timeout` | `10000`ms | ACK 待ちの上限。超えると非同期へ降格 |
| `rpl_semi_sync_source_wait_for_replica_count` | `1` | トランザクションあたりに必要な ACK 数 |
| `rpl_semi_sync_source_wait_no_replica` | `ON` | 待機中にレプリカ数が減ってもタイムアウトまで待つ |
| `rpl_semi_sync_source_wait_point` | `AFTER_SYNC` | ACK を待つ時点 |

```mermaid
sequenceDiagram
  participant A as アプリケーション
  participant S as SOURCE
  participant B as バイナリログ
  participant R as REPLICA
  A->>S: COMMIT
  S->>B: トランザクションを書いて fsync
  S->>R: イベントを送信
  R->>R: リレーログへ書いて ACK
  R-->>S: ACK を受信
  S->>S: InnoDB へコミットし OK を返す
  Note over S,R: 既定は AFTER_SYNC、ACK まで他のクライアントには見えない
```

| 項目 | `AFTER_SYNC`（既定） | `AFTER_COMMIT` |
|---|---|---|
| ACK 待ちの時点 | バイナリログ fsync 後、InnoDB コミット前 | InnoDB コミット後、クライアント応答前 |
| 他クライアントへの可視性 | ACK 後にコミット公開 → 全クライアントが同時に見る | コミット直後、ACK 前に他クライアントが見える |
| ソース障害時の損失 | ACK 済みはレプリカのリレーログにある → 無損失 | ACK 前のコミットは他クライアントが見ても損失の可能性（ファントム読み取り） |
| 障害後のソース再利用 | 未コミットのバイナリログがあり衝突の恐れ → ソースは破棄 | — |
| 遅延 | ACK 待ちの分だけコミット遅延が増す | 同じ |

運用で最も見落とすのは **タイムアウト降格**です。レプリカが遅い、あるいは切れるとソースは 10 秒待って非同期に戻り、その後のコミットは損失の可能性を持ちます。`Rpl_semi_sync_source_status` が 1 なら応答のあるレプリカを待っている状態、0 なら無効または降格です。`Rpl_semi_sync_source_no_tx` は Semi-Sync でコミットできなかったトランザクション数、`Rpl_semi_sync_source_yes_tx` は ACK を受けた数です。これら 3 つを監視しないと、「Semi-Sync を有効にした」という言葉と実際の保証がずれる瞬間を見逃します。

### 2.3 並列レプリケーション — 8.4 の既定値はすでにマルチスレッド

MySQL 8.4 のレプリカ既定値は `replica_parallel_workers=4`、`replica_preserve_commit_order=ON`、`replica_parallel_type=LOGICAL_CLOCK` です。つまり何も有効にしなくてもマルチスレッドで適用します。`replica_parallel_workers=0` は deprecated で警告が出るので、単一スレッドにしたいなら 1 を指定します。`replica_preserve_commit_order=ON` はワーカーがリレーログ順にコミットするよう制御し、「最後に実行されたトランザクションより前はすべて実行済み」という前提を守ります。OFF だとコミット順が入れ替わり、ログやリカバリで実行済み集合にギャップが生じることがあります。

| 変数 | MySQL 8.4 既定値 | 補足 |
|---|---|---|
| `replica_parallel_workers` | `4` | `0` は deprecated。1 はコーディネータ + ワーカー 1 で順序保証が自動 |
| `replica_preserve_commit_order` | `ON` | `LOGICAL_CLOCK` のときだけ有効化できる |
| `replica_parallel_type` | `LOGICAL_CLOCK` | deprecated。`DATABASE` 並列化は削除予定 |
| `binlog_transaction_dependency_tracking` | なし | 8.4.0 で削除。サーバーは常に WRITESET 方式で依存関係を記録 |
| `replica_allow_higher_version_source` | `ON`（9.7.0+） | `OFF` で上位バージョンのソースを拒否（同一 LTS のパッチは許可） |

`binlog_transaction_dependency_tracking` が 8.4.0 で削除されたことは、古い my.cnf をそのまま使うとサーバーが起動しないことを意味します（削除された変数を設定するとエラー）。いまやサーバーは常に WRITESET 方式でトランザクションの依存情報をバイナリログに書き、レプリカはそれを根拠に並列化します。9.7 では Applier Metrics コンポーネントにより、「ワーカーが空かず待った時間（WAITS_FOR_AVAILABLE_WORKER）」と「依存トランザクションのコミットを待った時間（WAITS_COMMIT_SCHEDULE_DEPENDENCY）」を分けて見られます。レプリケーション遅延がソース過負荷なのかレプリカのディスクなのかを判断する材料になります。

### 2.4 Semi-Sync と並列化、そして耐久性の既定値

レプリケーション遅延を減らす最も確実な方法は、レプリカが同じ瞬間に適用できるトランザクションを増やすことです。InnoDB ではトランザクションのコミット時点で依存情報が決まるので、短いトランザクションを頻繁にコミットするアプリケーションほど並列化に有利です。逆に 1 トランザクションが数十万行を変更すると、レプリカはその 1 つが単一ワーカーで終わるまで何もできません。これは 3.6 節の Group Replication のトランザクションサイズ制限と同じ根です。

耐久性の既定値は `innodb_flush_log_at_trx_commit=1`、`sync_binlog=1` です。これを下げる（例：`2` と `0`）とコミットあたりの fsync が減ってスループットは上がりますが、OS が落ちると 1 秒分のコミットが消える可能性があり、Semi-Sync の「無損失」も崩れます。`AFTER_SYNC` はバイナリログ fsync のあとに ACK を待つので、「レプリカに写しがある」ことと「ソースの InnoDB に反映された」ことは別です。障害後に旧ソースを再利用しないという前提がこのモードの核心です。

### 2.5 Clone Plugin — 新しいレプリカとグループメンバーのプロビジョニング

新しいレプリカや Group Replication メンバーを空のデータディレクトリで始めると、数億件のトランザクションを再生し直すことになります。Clone プラグインはドナーの物理データを一貫したスナップショットで丸ごとコピーし、複製座標も一緒に移すので、「この時点から追いかければよい」という出発点を作ります。

```sql
-- ドナーと受信側の両方
INSTALL PLUGIN clone SONAME 'mysql_clone.so';
-- ドナーに許可リストを設定（受信側ホストを含む）
SET GLOBAL clone_valid_donor_list = 'db1.internal:3306';
-- 受信側で実行（データディレクトリは消され、再起動される）
CLONE INSTANCE FROM 'clone_user'@'db2.internal':3306
  IDENTIFIED BY '***'
  DATA DIRECTORY = '/var/lib/mysql';
-- 進捗確認
SELECT STATE, ERROR_NO, BINLOG_FILE, BINLOG_POSITION, GTID_EXECUTED
FROM performance_schema.clone_status;
```

| 項目 | 内容 |
|---|---|
| 転送されるもの | InnoDB データ・システムテーブル、複製メタデータ（`mysql.slave_master_info` など）、バイナリログ位置（`BINLOG_FILE`、`BINLOG_POSITION`）、`gtid_executed` 集合 |
| 転送されないもの | バイナリログファイルとリレーログファイル自体 |
| そのために必要なこと | ドナーのバイナリログが purge される前にレプリカを付ける。そうでなければハンドシェイクエラー。「コピー直後にすぐ参加」が原則 |
| 受信側の注意 | データディレクトリを消して上書きする。バックアップ必須。`RESTART` 段階がありサーバーが再起動する |
| 進捗段階 | `DROP DATA` → `FILE COPY` → `PAGE COPY` → `REDO COPY` → `FILE SYNC` → `RESTART` → `RECOVERY`（`performance_schema.clone_progress`） |

Group Replication にはこの Clone が分散リカバリに組み込まれています。参加するメンバーとドナーのトランザクション差が `group_replication_clone_threshold` を超えるか、必要なバイナリログが purge 済みで増分状態転送が不可能なとき、自動的にリモート Clone を行います。ただし **既定値は `9223372036854775807`（最大値）** なので、既定ではほぼ常にバイナリログ増分を試み、Clone は増分が不可能なときだけ発動します。`group_replication_start_on_boot=ON` であれば Clone 後の再起動までグループが自動処理します。しきい値を下げると、Clone 中に新しいトランザクションがしきい値を超えて無限に Clone し直す罠がある（ドキュメントの警告）ので、運用では既定値を保ち、バイナリログ保持期間で増分の可能性を確保するほうが安全です。

| 方式 | 速度 | 一貫性の出発点 | ドナー負荷 | 向く状況 |
|---|---|---|---|---|
| Clone | 物理コピーで最速 | バイナリログ位置 + GTID | ドナーのディスク読み | 新規レプリカ、古いメンバーの再参加、大きな遅延からの復旧 |
| `mysqldump --single-transaction` / `mysqlpump` | データ量に比例 | 一貫スナップショット + 座標 | ドナーの CPU・IO | 小規模、フィルタ、論理移行 |
| 空インスタンスで複製再生 | 最も遅い | GTID 自動位置 | ドナーのバイナリログ読み | ギャップが小さく履歴が短いとき |

## 3. InnoDB Cluster と Group Replication の設計

### 3.1 3 ノードクラスタの作成とポート

InnoDB Cluster は Group Replication、MySQL Shell AdminAPI、メタデータスキーマ（`mysql_innodb_cluster_metadata`）の組み合わせです。ノードごとにインスタンスを準備し、クラスタを作ってセカンダリを追加します。既定ポートは MySQL 3306、X Protocol 33060、グループ通信用（`group_replication_local_address`）33061 です。グループ通信ポートはホスト間で開けておく必要があり、1 つのグループは最大 9 メンバーです。

```javascript
// MySQL Shell (JavaScript) - ノードの準備
dba.configureInstance('admin@db1:3306', {
  clusterAdmin: 'clusteradmin',
  restart: true
});

// クラスタ作成（8.4 既定の consistency = BEFORE_ON_PRIMARY_FAILOVER）
var cluster = dba.createCluster('shop', {
  localAddress: 'db1:33061',
  expelTimeout: 5
});

// セカンダリ追加 - 自動リカバリ方式を選択
cluster.addInstance('admin@db2:3306', { recoveryMethod: 'clone' });
cluster.addInstance('admin@db3:3306', { recoveryMethod: 'clone' });

cluster.status({ extended: 2 });
```

`cluster.addInstance()` の `recoveryMethod` は `auto`、`clone`、`incremental` のいずれかです。`auto` はギャップを見て決め、Clone が必要なら受信側インスタンスを再起動します。3 ノード以上ならセカンダリの 1 台が Clone ドナーになるので、そのディスクとバイナリログ負荷も考えます。

### 3.2 Group Replication の既定値 — 8.4 が変えたもの

MySQL 8.4 は Group Replication の 2 つの既定値を変えました。`group_replication_consistency` が `EVENTUAL` から **`BEFORE_ON_PRIMARY_FAILOVER`** へ、`group_replication_exit_state_action` が `READ_ONLY` から **`OFFLINE_MODE`** へです。どちらも「フェイルオーバー直後の妙な読み書き」を既定で止める方向の変更です。

| 変数 | 8.4 既定値 | 意味 |
|---|---|---|
| `group_replication_single_primary_mode` | `ON` | 書き込みを受ける PRIMARY が 1 台、残りは SECONDARY |
| `group_replication_consistency` | `BEFORE_ON_PRIMARY_FAILOVER` | 新しい PRIMARY のバックログ適用が終わるまで新規トランザクションを待たせる |
| `group_replication_exit_state_action` | `OFFLINE_MODE` | 意図せずグループを離れると `offline_mode=ON` と `super_read_only=ON` |
| `group_replication_member_expel_timeout` | `5` 秒 | 疑い生成から追放までの追加待ち（初回検知 5 秒は別） |
| `group_replication_autorejoin_tries` | `3` | 追放後の自動再参加を 3 回、5 分間隔 |
| `group_replication_unreachable_majority_timeout` | `0` | 過半数に届かない少数パーティションは無期限に待つ |
| `group_replication_transaction_size_limit` | `150000000` バイト（約 143MiB） | 超えたトランザクションはロールバックされグループに流れない |
| `group_replication_message_cache_size` | `1073741824`（1GiB） | 追放待ちのメンバーが再参加するときの取りこぼしメッセージを保持 |
| `group_replication_flow_control_certifier_threshold` | `25000` | 認証待ちトランザクションがしきい値を超えるとフロー制御 |
| `group_replication_flow_control_applier_threshold` | `25000` | 適用待ちトランザクションのしきい値 |
| `group_replication_communication_stack` | `XCOM`（GR 単体）／`MYSQL`（InnoDB Cluster） | 9.7.2 で deprecated |
| `group_replication_auto_increment_increment` | `7` | マルチプライマリの自動増分間隔（最大 9 メンバーを考慮） |

`group_replication_member_expel_timeout` を読むときは「初回検知 5 秒」が前に付くことに注意します。ドキュメントの言い方では、既定値 5 は **「5 秒の検知のあとに疑いが生まれ、さらに 5 秒待ってから追放」** という意味です。実際の追放と選出には実装上の追加時間も乗ります。第 5 章の実測で `expelTimeout=1` と `5` が同じく 21 秒台の選出になった理由でもあります。

### 3.3 トランザクション一貫性レベル — 何を保証し何を払うか

Group Replication は非同期レプリケーションと違い、書き込み自体をグループの過半数認証（certification）を通して確定します。ただし「PRIMARY がコミットしたトランザクションが SECONDARY にいつ見えるか」は `group_replication_consistency` が決めます。8.4 の既定値は `BEFORE_ON_PRIMARY_FAILOVER` です。

| レベル | 書き込み遅延 | 読み取り遅延 | 保証 |
|---|---|---|---|
| `EVENTUAL` | なし | なし | 最終的に一致。フェイルオーバー直後に古い値を読む可能性 |
| `BEFORE_ON_PRIMARY_FAILOVER`（既定） | なし | フェイルオーバー時のみ | 新しい PRIMARY がバックログを適用するまで新規トランザクションを待たせる。通常の読み取りは速いまま |
| `BEFORE` | 先行トランザクションの完了待ち | 先行トランザクションの完了待ち | どのメンバーで読んでも先行コミットが反映済み |
| `AFTER` | 他メンバーの適用待ち | なし | このトランザクションが終われば全メンバーが変更を見る。読み取り中心のグループ向き |
| `BEFORE_AND_AFTER` | 両方待つ | 先行完了待ち | 最も強い保証、最も高いコスト |

実務では既定の `BEFORE_ON_PRIMARY_FAILOVER` のままにし、「今書いたものをすぐ読みたい」特定のリクエストだけセッション単位で `SET SESSION group_replication_consistency = 'BEFORE';` と上げるのが費用対効果に優れます。`AFTER` は読み取り中心のグループに限って推奨され、書き込み比率の高い OLTP ではコミット遅延が大きく増えます。

### 3.4 フロー制御と 9.7 の可観測性

グループ内の遅いメンバーは全体を引きずります。あるメンバーの適用キュー（または認証キュー）がしきい値 25000 を超えると、Group Replication は速いメンバーの書き込みを絞って遅いメンバーが追いつく時間を与えます。これがフロー制御で、「なぜ急に書き込み遅延が増えたのか」と感じる瞬間の多くがここです。

MySQL 9.7 Community Edition ではこのフロー制御を状態変数で直接見られます。

```sql
INSTALL COMPONENT 'file://component_group_replication_flow_control_stats';
SELECT VARIABLE_NAME, VARIABLE_VALUE
FROM performance_schema.global_status
WHERE VARIABLE_NAME LIKE 'Gr_flow_control%';
-- Gr_flow_control_throttle_active_count  現在絞っているトランザクション数
-- Gr_flow_control_throttle_count         累計の絞り込み回数
-- Gr_flow_control_throttle_time_sum      累計の絞り込み時間（マイクロ秒）
-- Gr_flow_control_throttle_last_throttle_timestamp  最後に絞った時刻
```

これらの変数はメンバースコープで、サーバー再起動、グループのブートストラップ、新しいメンバーの参加で初期化されます。つまり「最近メンバーが参加してからどれだけ絞ったか」を見る指標です。`throttle_time_sum` が増え続けるなら遅いメンバーのディスク・CPU、またはネットワークをまず疑います。同時に、9.7 で CE に下りた Resource Manager が過度に遅延したメンバーを追放・再参加させる動作も理解しておきます。Resource Manager がメンバーを追放するとそのメンバーは `ERROR` 状態になり、再参加の過程で Clone かバイナリログ状態転送が起きます。

### 3.5 Clone ベースの分散リカバリと再参加

メンバーが追放されたり長時間停止したあとに戻ると、グループは分散リカバリを始めます。まず `group_replication_recovery` チャネルでドナーのバイナリログを追い（増分）、不可能か、ギャップが `group_replication_clone_threshold` を超える場合は Clone を行います。Clone が起きるとそのメンバーの既存のデータ辞書と errant トランザクションは消え、ドナーのスナップショットに置き換わります。だから「復旧後にデータは合っているか」を心配する前に「Clone が起きたか」を確かめるのがよい習慣です。

```sql
-- メンバー状態とチャネル状態
SELECT MEMBER_HOST, MEMBER_PORT, MEMBER_STATE, MEMBER_ROLE, MEMBER_VERSION
FROM performance_schema.replication_group_members;

SELECT CHANNEL_NAME, SERVICE_STATE, LAST_ERROR_MESSAGE
FROM performance_schema.replication_connection_status;

SELECT CHANNEL_NAME, WORKER_ID, APPLYING_TRANSACTION, LAST_APPLIED_TRANSACTION, APPLYING_TRANSACTION_ORIGINAL_COMMIT_TIMESTAMP
FROM performance_schema.replication_applier_status_by_worker
WHERE CHANNEL_NAME = 'group_replication_applier';
```

### 3.6 Group Replication の制約と回避策

Group Replication は万能ではありません。ドキュメントに明記された制約を設計に反映しないと、フェイルオーバーの瞬間や一括処理でそのまま問題になります。

| 制約 | 内容 | 対応 |
|---|---|---|
| ストレージエンジン | InnoDB のみ。一時テーブルを含め MEMORY などはエラーの可能性 | `disabled_storage_engines="MyISAM,BLACKHOLE,FEDERATED,ARCHIVE,MEMORY"` |
| 主キー | 全テーブルに PK または non-null のユニークキーが必要 | 移行時に PK 漏れのテーブルを整理。`sql_require_primary_key=ON` を検討 |
| トランザクションサイズ | 既定 150,000,000 バイト（約 143MiB）超はロールバック。`ERROR 3100` として見えることもある | バッチを分割。一時的な上限引き上げは可能だがメモリ・帯域の負担 |
| メンバー数 | 最大 9 | 3・5・7 の奇数。5 台以上は WAN 遅延を考慮 |
| マルチプライマリ | `SERIALIZABLE` は拒否、`CASCADE` 外部キーは拒否（`enforce_update_everywhere_checks=ON` 時）、`SELECT ... FOR UPDATE` はデッドロック、ギャップロックは認証に反映されない | 単一 PRIMARY が基本。マルチプライマリは `READ COMMITTED` と制約を承知で限定的に |
| DDL | マルチプライマリでは別メンバーの同時 DDL が検知されない | DDL は PRIMARY のみ、デプロイ窓口を一本化 |
| 重い DDL・ロック | DDL もグループ認証を通る。長い DDL はフロー制御・タイムアウトを誘発 | [無停止スキーママイグレーション](/ja/posts/zero-downtime-schema-migration/) の expand-contract パターン |

## 4. MySQL Router vs ProxySQL・Orchestrator — トラフィックのルーティングとフェイルオーバーの比較

### 4.1 MySQL Router 26.10 — ポート、メタデータキャッシュ、設定

Router は InnoDB Cluster のメタデータを読んで PRIMARY と SECONDARY を区別し、接続を適切なノードへ渡します。`--bootstrap` で設定を作ると、次のポートが既定でできます。

| ポート | プロトコル · 対象 | 備考 |
|---|---|---|
| 6446 | Classic · PRIMARY | 読み書き兼用、`first-available` |
| 6447 | Classic · SECONDARY | 読み取り専用、`round-robin-with-fallback` |
| 6448 | X Protocol · PRIMARY | ドキュメントストア・X DevAPI |
| 6449 | X Protocol · SECONDARY | |
| 6450 | Classic · PRIMARY + SECONDARY | 読み書き分離ルート（`[routing:read_write_split]`、`access_mode=auto`、`connection_sharing=1`） |

6450 ポートは bootstrap 時に既定で作られ、`--disable-rw-split` で切れます。セッション単位で `ROUTER SET access_mode='read_write'` または `query_attribute router.access_mode read_write` を投げて動作を変えられ、`wait_for_my_writes=1` なら読み取りクエリが「このセッションが最後に書いたトランザクション」の反映を待ちます（上限 `wait_for_my_writes_timeout` 既定 1 秒、超えると PRIMARY へフォールバック）。ただし「読んでから書く」トランザクションの更新損失までは防がないので、読み取り後書き込みが同じトランザクションで起きる経路は 6446 か 6450 のどちらかに明示するのが無難です。

```ini
# /etc/mysqlrouter/mysqlrouter.conf - bootstrap 後に見直すところ
[DEFAULT]
connect_timeout=5          # bootstrap が書く値。同一 DC なら 1〜2 を検討
max_idle_server_connections=64

[metadata_cache:shop]
cluster_type=gr
router_id=1
user=mysql_router1_xxxx
metadata_cluster=shop
ttl=0.5                    # 既定 0.5 秒。--conf-use-gr-notifications なら ttl=60
auth_cache_ttl=-1
auth_cache_refresh_interval=2
use_gr_notifications=0

[routing:shop_rw]
bind_address=0.0.0.0
bind_port=6446
destinations=metadata-cache://shop/?role=PRIMARY
routing_strategy=first-available
protocol=classic

[routing:shop_ro]
bind_address=0.0.0.0
bind_port=6447
destinations=metadata-cache://shop/?role=SECONDARY
routing_strategy=round-robin-with-fallback
protocol=classic

[routing:read_write_split]
bind_port=6450
destinations=metadata-cache://shop/?role=PRIMARY_AND_SECONDARY
routing_strategy=round-robin
access_mode=auto
protocol=classic
connection_sharing=1
```

`use_gr_notifications=1`（bootstrap で `--conf-use-gr-notifications`）を使うと、メンバーが X Protocol ポートでメンバーシップ変更を押し出すので `ttl` を 60 のように大きくできます。逆に既定（`use_gr_notifications=0`、`ttl=0.5`）では Router は 0.5 秒ごとにメタデータを確認し、障害時には PRIMARY が応答しないたびに `connect_timeout`（既定 5 秒）を待ちます。第 5 章の 30 秒は、この 2 つの時間が重なって生まれた結果です。

Router 26.10.0 の実務上の変更で覚えておきたいのは 2 つです。1 つは TLS 証明書・CA・CRL を再起動なしで `mysqlrouter --reload-tls` または `systemctl reload mysqlrouter.service` で読み直すこと（ファイルパス・TLS モード・暗号リストは変わらない）。もう 1 つは、一時的なネットワーク障害ですべての宛先が隔離（quarantine）され、6446 リスナーが閉じたままバックエンドが戻っても開かないバグ（#38256424）が直ったことです。このバグに当たると「ノードは全部生きているのに Router が何も流さない」状態になるので、26.10 以下を使っているならアップグレードする理由になります。

### 4.2 ProxySQL 3.0.13 — ホストグループモデルと監視の既定値

ProxySQL は Router と違い、ホストグループ（writer 10、reader 20、offline 30 など）というルールベースでトラフィックを分けます。Group Replication 用のテーブル `mysql_group_replication_hostgroups` と、非同期レプリケーション用の `mysql_replication_hostgroups` が別にあります。GR メンバーシップの監視は ProxySQL 3.0.2（2025-08-06）から MySQL 8.4・9.x をサポートするので、8.4/9.7 サーバーと組むなら 3.0.13 以上が安全です。

```sql
-- ProxySQL Admin (admin:6032)
INSERT INTO mysql_group_replication_hostgroups
  (writer_hostgroup, backup_writer_hostgroup, reader_hostgroup, offline_hostgroup,
   active, max_writers, writer_is_also_reader, max_transactions_behind, comment)
VALUES (10, 40, 20, 50, 1, 1, 0, 100, 'innodb cluster shop');

INSERT INTO mysql_servers (hostgroup_id, hostname, port) VALUES
  (10, 'db1.internal', 3306),
  (20, 'db2.internal', 3306),
  (20, 'db3.internal', 3306);

INSERT INTO mysql_users (username, password, default_hostgroup, transaction_persistent)
VALUES ('app', '***', 10, 1);

INSERT INTO mysql_query_rules (rule_id, active, match_digest, destination_hostgroup, apply) VALUES
  (1, 1, '^SELECT.*FOR UPDATE', 10, 1),
  (2, 1, '^SELECT', 20, 1);

LOAD MYSQL SERVERS TO RUNTIME;
LOAD MYSQL USERS TO RUNTIME;
LOAD MYSQL QUERY RULES TO RUNTIME;
SAVE MYSQL SERVERS TO DISK;
SAVE MYSQL USERS TO DISK;
SAVE MYSQL QUERY RULES TO DISK;
```

以下の変数はすべて `mysql-monitor_` 接頭辞が付きます。既定値欄は「内蔵既定値 / パッケージ proxysql.cnf」の順です。

| 変数（`mysql-monitor_` 接頭辞） | 内蔵既定値 / パッケージ | 意味 |
|---|---|---|
| `read_only_interval` | 1000ms / 1500ms | `read_only` 確認周期 |
| `read_only_timeout` | 800ms / 500ms | 1 回の確認タイムアウト |
| `ping_interval` | 8000ms / 10000ms | ping 周期 |
| `ping_timeout` | 1000ms / 500ms | ping タイムアウト |
| `ping_max_failures` | 3 / 3 | 連続失敗でノード削除・接続切断 |
| `groupreplication_healthcheck_interval` | 5000ms / 5000ms | GR 状態確認周期 |
| `groupreplication_max_transactions_behind_count` | 3 / 3 | `max_transactions_behind` 超過が何回連続で SHUNNED にするか |

ここでよく誤解されるのが「ProxySQL の既定ポーリングは 1500ms」です。バイナリ自体の既定値は 1000ms で、1500ms はパッケージの設定ファイルが初回起動時に書き込む値です（パッケージの `/etc/proxysql.cnf` は ping 10000ms、read_only timeout 500ms なども一緒に変えます）。運用ドキュメントにはどちらが有効か `SELECT * FROM runtime_global_variables WHERE variable_name LIKE 'mysql-monitor_read_only%';` で確認して書いておくのが正確です。

ProxySQL を Group Replication の前に置くときの中心的な遅延は **read_only 確認周期**です。新しく昇格した PRIMARY は `read_only=0` になり、旧 PRIMARY は `super_read_only=1` になります。ProxySQL は昇格を次の read_only ポーリングでようやく知り、writer ホストグループへ移します。その間（既定 1000〜1500ms + タイムアウト）に旧 writer へ届いた書き込みは **`ERROR 1290`**（super-read-only）で拒否されます。アプリケーションが 1290 を短いバックオフで再試行するようにしておけば、この窓はほとんど吸収できます。`transaction_persistent=1` はトランザクション内の SELECT が reader へ漏れるのを防ぎますが、3.0.13 で「失敗した INSERT のあとの SELECT が writer に留まらない」バグ（#6618）が直ったので、この設定を使うならアップグレードが必要です。

### 4.3 Orchestrator 4.32.1 — 非同期トポロジーの自動フェイルオーバー

InnoDB Cluster がない伝統的な構成（ソース 1 台 + レプリカ N 台）では Orchestrator が同じ役割を担います。トポロジーを定期的に探索して状態を保存し、Raft 合意（3 ノード推奨）でリーダーを選んで自動復旧を行います。2026 年 4 月から ProxySQL が維持を引き継ぎ、ProxySQL のホストグループを直接更新するフックを内蔵しました（Pre-failover：旧 master を ProxySQL で `OFFLINE_SOFT` にして退避、Post-failover：writer/reader ホストグループを再配置）。

| 項目 | Orchestrator + ProxySQL | InnoDB Cluster + Router |
|---|---|---|
| 複製方式 | 非同期（または Semi-Sync）ソース・レプリカ | Group Replication 合意 |
| データ損失 | 非同期なら可能性。Semi-Sync で緩和 | 過半数認証で実質無損失（ただし少数パーティションは書き込み拒否） |
| フェイルオーバー判断 | Orchestrator（Raft リーダー） | グループメンバー自身 |
| Split-Brain 防御 | `super_read_only`、フェンシングフック、errant GTID 検査 | 過半数がなければ `ERROR 3100`・OFFLINE_MODE |
| トラフィックのルーティング | ProxySQL（別途導入） | MySQL Router（公式、クラスタメタデータキャッシュ） |
| 運用負荷 | コンポーネント 2 種 + Raft | コンポーネント 1 種（GR 内蔵）+ Router |
| 向く状況 | 既存の非同期トポロジー、読み取り拡張中心、PostgreSQL も同じ道具で | 新規サービス、強い一貫性と自動フェイルオーバー優先 |

Orchestrator の `PreFailoverProcesses` フックは、フェイルオーバー直前に旧 master をフェンシングする場所です。ここで `SET GLOBAL super_read_only=ON` や ProxySQL の `OFFLINE_SOFT` 切り替えを掛けておかないと、旧 master が生きているのに新しい master が昇格する瞬間に二重書き込みが可能になります。4.32.1 はカスケード複製で中間サーバーの `Master_UUID` を ancestry に含めず正常なトランザクションを errant GTID と誤判定していた問題を直しました。Raft メンバーが再起動時に状態復元前のキャッシュを初期化せず落ちる問題も直したので、4.32.x 未満ならアップグレードが勧められます。

### 4.4 Router vs ProxySQL — どの基準で選ぶか

| 基準 | MySQL Router 26.10 | ProxySQL 3.0.13 |
|---|---|---|
| 導入・設定 | `--bootstrap` 一度でクラスタメタデータに接続 | Admin テーブルにサーバー・ホストグループ・クエリルールを入力 |
| クラスタ認識 | InnoDB Cluster メタデータを直接読む | GR をポーリング（read_only・メンバー状態・遅延）してホストグループを再配置 |
| 読み書き分離 | 6447（読み取り専用）、6450（自動分離） | クエリルール（`^SELECT`）でルーティング |
| フェイルオーバー反映 | metadata ttl 0.5 秒 + connect_timeout | read_only ポーリング周期（1〜1.5 秒） |
| クエリキャッシュ・多重化・ファイアウォール | なし | クエリキャッシュ、接続多重化、クエリファイアウォール、ミラーリング |
| プロトコル | Classic、X Protocol | MySQL、PostgreSQL（3.x） |
| 運用観測 | ログ + Router REST API（8443） | Admin 統計テーブル、Prometheus（3.0.13 は HTTPS） |
| 代表的な失敗モード | メタデータ更新中の `connect_timeout` 待ち | 昇格反映前の `ERROR 1290` |
| ライセンス | GPL（Oracle 公式） | GPLv3 + オープンソース |

まとめると、**InnoDB Cluster を使うなら Router が既定**です。別途導入なしでクラスタメタデータをそのまま追い、6450 ポートの読み書き分離と `wait_for_my_writes` まで提供します。ProxySQL は非同期トポロジーのとき、あるいはクエリキャッシュ・ルーティングルール・多重化といった ProxySQL 固有の機能が必要なときに選びます。両方を使う必要はなく、むしろ 2 層のキャッシュとポーリングがフェイルオーバー遅延を二重に増やします。Orchestrator は Router・ProxySQL と競合するものではなく、非同期トポロジーで「誰を昇格させるか」を決めるフェイルオーバーコントローラーです。

### 4.5 ルーティング設計でやりがちな誤り

1. **6446 と 6447 を別々のプールとして使いながら読み取り後の書き込みを期待する。** 6447 で読んだ値は最新でないことがあり、トランザクション内で読んで書く経路では遅延が絡みます。
2. **6450 の `wait_for_my_writes` を万能と見なす。** 自セッションの最後の書き込みだけを待ち、同時更新の損失は防ぎません。更新損失が絡む経路は 6446 へ送ります。
3. **ProxySQL で `writer_is_also_reader` の意味を知らない。** 既定の 0 では PRIMARY が reader ホストグループに入らないので、1 台障害時の読み取り容量が想定より大きく減ります。読み取り容量が必要なら `1`（writer も reader）か `2`（backup writer のみ reader）を検討します。
4. **アプリケーションが障害中のエラーを再試行しない。** Router のフェイルオーバー中は `ERROR 2013`（接続喪失）、`ERROR 2003`（接続拒否）、ProxySQL の前では `ERROR 1290` が起きます。短いバックオフでこの 3 つを再試行するようプールやラッパーを設定しないと、HA があっても障害はそのままエラー応答になります。

## 5. フェイルオーバー遅延・Split-Brain・トラブルシューティング

### 5.1 30 秒の内訳 — 実測タイムライン

2026 年 12 月 1 日に公開された 3 ノード InnoDB Cluster の実測（MySQL 8.4.13、Router 8.4.10）は、「既定値のままだとフェイルオーバーは遅い」という言葉を数字で示しています。PRIMARY（db1）を凍結し、0.2 秒ごとに注文を書き込むクライアントで計測した結果です。

| 時刻 | 出来事 | 備考 |
|---|---|---|
| 0 秒 | PRIMARY が凍結 | TCP は受け付けるが MySQL の挨拶が来ない frozen 状態 |
| 5 秒 | 他メンバーが疑いを生成 | 初回検知期間 5 秒 |
| 15.7 秒 | Router が db1 への新規接続を止める | Router が metadata を読み直すとき db1 を先に踏み、`connect_timeout` 5 秒を待つ。6446 リスナーが閉じ、クライアントは `ERROR 2003` |
| 21.6 秒 | 追放完了・新しい PRIMARY（db2）選出 | `member_expel_timeout=5` なのに 21 秒台。再確認周期によるものとみられ、ドキュメント化されていない |
| 30.8 秒 | Router の 6446 再開、最初の書き込み成功 | Router が新しい PRIMARY に追いつくまでさらに 8〜9 秒 |

既定値での書き込み停止は 24〜31 秒でした（db1 凍結で 30.8 秒・30.4 秒、db2 凍結で 24.2 秒 —— Router が db1 から先に応答を得るため）。グループがすでに新しい PRIMARY を選出したあとに失敗した書き込みも 9 件ありました。原因は Router が 6446 リスナーを閉じていたことです。

ここで縮められるのは 2 つです。実験で `cluster.setOption('expelTimeout', 0)` は選出時刻を 6.3 秒に前倒しし（`1` は `5` と同じ 21.4 秒）、Router の `[DEFAULT]` にある `connect_timeout=1` は Router が db1 へ送り続ける時間を 15.7 秒から 7.6 秒に前倒ししました。両方を適用した db2 凍結シナリオでは **7.5 秒**で書き込みが再開し、6446 ポートは閉じませんでした。

```mermaid
flowchart TB
  T0["0 秒<br/>PRIMARY が停止<br/>TCP は応答"] --> T1["5 秒<br/>他メンバーが疑いを検知"]
  T1 --> T2["15.7 秒<br/>Router メタデータ更新に失敗<br/>6446 を閉じて接続を切断"]
  T2 --> T3["21.6 秒<br/>追放完了<br/>新しい PRIMARY を選出"]
  T3 --> T4["30.8 秒<br/>Router 6446 再開<br/>最初の書き込み成功"]
  T1 -.-> T5["expelTimeout 0<br/>選出は 6.3 秒"]
  T5 -.-> T6["connect_timeout 1 と併用<br/>書き込み再開 約 7.5 秒"]
```

| 設定 | 既定値 | チューニング | 縮む区間 | 代償 |
|---|---|---|---|---|
| `expelTimeout` | 5 秒 | 0 秒 | 疑いから追放・選出まで 21 秒台 → 6.3 秒 | 6 秒のネットワーク瞬断でもメンバーが追放される。8.0.21 以前の既定値は 0 だった |
| Router `connect_timeout` | 5 秒 | 1 秒 | 死んだ PRIMARY を待つ時間 15.7 → 7.6 秒 | 同一 IDC なら余裕があるがリージョン間では短すぎる |
| `autorejoin_tries` | 3 | 0〜1 | （復旧時間ではない）誤追放後の再参加待ち 5 分×3 を短縮 | 再参加の自動化を諦める |
| Router `ttl` / notifications | 0.5 秒 / off | 60 秒 / on | メタデータポーリング負荷を減らす | 通知遅延・X Protocol ポート依存 |

表の `expelTimeout` は AdminAPI オプション `group_replication_member_expel_timeout`、`autorejoin_tries` は `group_replication_autorejoin_tries` の略記です。

注意すべきは、この数値が 1 つの実験環境（同一ネットワーク、Linux、8.4.13）の値であることです。とくに `expelTimeout=1` と `5` が同じく 21 秒台だったという結果は「expel timeout を少し減らしても効果がない」という意味なので、時間を縮めたいなら 0 か、十分に大きい値（例：10〜30 秒、瞬断の耐性が目的）のどちらかを意識して選ぶほうがよいでしょう。ネットワークが不安定な環境で誤追放を避けたいなら 0 は避け、逆に「30 秒以内に引き渡す」という RTO 目標があるなら `expelTimeout=0` と Router `connect_timeout` のチューニングを併せて進め、誤追放後の Clone・再参加コストを引き受けます。

### 5.2 Router の設定で縮める方法

Router 側で触れる値は 3 つです。

- `[DEFAULT] connect_timeout`：bootstrap は 5 を書きます。同一ネットワークなら 1〜2 秒に下げて死んだノードへの待ちを減らします。
- `[metadata_cache] ttl`：既定 0.5 秒。メンバーが X Protocol で変更を押し出す `--conf-use-gr-notifications`（`use_gr_notifications=1`）を使えば ttl を 60 に上げてポーリング負荷を減らせます。ただし通知が来ない状態（例：X Protocol ポートが遮断）では ttl の間だけ古い情報を使います。
- `[routing:*] routing_strategy`：読み取りルートは `round-robin-with-fallback` なので、SECONDARY が全部落ちると PRIMARY へフォールバックします。読み取り負荷が PRIMARY に集中するのを避けたいなら、フォールバックを前提に容量を設計します。

アプリケーション側では、コネクションプール（HikariCP など）の `connectionTimeout` が Router のフェイルオーバーより短いと、プール取得が先に失敗します。プール取得タイムアウトは予想フェイルオーバー時間より長く（例：30 秒以上）取るか、`2013`・`2003`・`1290` を短いバックオフで再試行するラッパーを用意します。プールとタイムアウトの予算は [タイムアウトとコネクションプールの実務設計](/ja/posts/timeout-and-connection-pool-design/) の階層別予算をそのまま当てはめます。

### 5.3 Split-Brain 防御 — ERROR 3100 と 1290

Split-Brain は「ネットワークが分かれて両側がそれぞれ PRIMARY だと信じる」状態です。Group Replication は合意クォーラム（過半数）でこれを防ぎます。3 ノードで 1 台が孤立すると、そのノードは過半数を持てずどのトランザクションも認証されません。

```mermaid
flowchart TB
  W["旧 PRIMARY に書き込み到着<br/>read_only OFF"] --> Q{"過半数に届くか"}
  Q -->|"はい"| OK["認証通過<br/>正常にコミット"]
  Q -->|"いいえ"| E3100["before_commit 監視失敗<br/>ERROR 3100 でロールバック"]
  E3100 --> EXIT["追放後 OFFLINE_MODE<br/>接続終了<br/>super_read_only ON"]
  EXIT --> E1290["以後の書き込みは<br/>ERROR 1290<br/>または接続拒否"]
  E1290 --> RETRY["クライアント再試行<br/>Router が新 PRIMARY へ転送"]
  RETRY --> NEW["新 PRIMARY<br/>既定の一貫性を維持<br/>バックログ適用後に再開"]
```

- **`ERROR 3100 (HY000): Error on observer while running replication hook 'before_commit'.`** 過半数を失ったメンバーがコミット直前のオブザーバフックで失敗したものです。8.4 既定の `exit_state_action=OFFLINE_MODE` が効くと `offline_mode=ON` と `super_read_only=ON` が同時に掛かり、一般クライアント接続は次のリクエストで切られ、新規接続は拒否されます。`CONNECTION_ADMIN` 権限のアカウントだけが入れます。
- **`ERROR 1290 (HY000): The MySQL server is running with the --super-read-only option so it cannot execute this statement`** SECONDARY や追放されたメンバーへ、フェイルオーバー前にルーティングされた接続で書き込みが届いたときに出ます。Router の ttl 0.5 秒や ProxySQL のポーリング周期（1〜1.5 秒）の間に旧 PRIMARY へ届いた書き込みがこのエラーで拒否されるのは、正常な防御です。
- **`group_replication_unreachable_majority_timeout`** 既定値 0 は「少数パーティションは永遠に待つ」という意味です。この状態で少数パーティションのメンバーは状態を保ち書き込みだけ拒否します。運用者が `cluster.forceQuorumUsingPartitionOf(...)` でクォーラムを強制できますが、反対側のパーティションをグループから押し出す危険な操作です。強制クォーラムの前に残ったパーティションが自ら退くよう、過半数のノードに `group_replication_unreachable_majority_timeout`（例：30 秒）と `exit_state_action=ABORT_SERVER` をあらかじめ掛けておくパターンが勧められます。
- **起動時の `super_read_only=ON`** ドキュメントが勧める防御です。Group Replication が PRIMARY として正常に起動したあとで OFF にします。`group_replication_start_on_boot=ON` なのにグループ参加に失敗したノードが書き込みを受ける事故を防ぎます。
- **errant GTID** 復旧した旧 PRIMARY にグループにないトランザクションが残っていれば、再参加が拒否されるか Clone で上書きされます。再参加前に `SELECT @@GLOBAL.gtid_executed` と `performance_schema.replication_group_members` を比べて errant の有無を確認します。

### 5.4 症状別トラブルシューティング

| 症状 | 最も多い原因 | 確認 | 対応 |
|---|---|---|---|
| 書き込みが `ERROR 3100` | 過半数喪失、`before_commit` オブザーバ失敗 | `performance_schema.replication_group_members` の ONLINE 数 | 過半数回復後に再参加。トランザクションサイズ超過（150MB）も同じエラーに見えることがある |
| 書き込みが `ERROR 1290` | SECONDARY へルーティング、旧 PRIMARY が read_only | `@@read_only`、`@@super_read_only`、Router/ProxySQL のログ | Router ttl・ProxySQL ポーリング確認、クライアントで 1290 再試行 |
| Router 6446 接続拒否（`2003`） | Router がメタデータ更新中、リスナー閉鎖 | Router ログの `metadata_cache`、`routing` | `connect_timeout` を下げる、26.10 以上（quarantine バグ修正） |
| 実行中クエリが `2013` | フェイルオーバーで Router が接続を整理 | Router ログの `got request to disconnect` | プールで接続を再作成、2013 を再試行 |
| `UNREACHABLE` が繰り返す | ネットワーク瞬断、`expelTimeout` 0 の誤追放 | `replication_group_members`、ネットワーク遅延 | `expelTimeout` を上げる、`message_cache_size` 確認 |
| メンバーが `ERROR`・`OFFLINE` | 追放・自動再参加失敗、applier エラー | `SHOW REPLICA STATUS FOR CHANNEL 'group_replication_applier'` | `cluster.rejoinInstance()`。applier エラーは Clone で復旧 |
| 複製遅延と書き込み遅延が同時に上昇 | フロー制御による絞り込み | `Gr_flow_control_throttle_count`、`replication_group_member_stats` | 遅いメンバーのディスク・CPU 点検、大型トランザクション分割 |
| `ERROR 1236` GTID required | 必要なバイナリログが purge 済み | `SHOW REPLICA STATUS` の `Last_Error` | Clone で再プロビジョニング。`binlog_expire_logs_seconds` を見直す |
| Clone 失敗 | ドナーの許可リスト漏れ、ディスク不足 | `performance_schema.clone_status` の `ERROR_NO`/`ERROR_MESSAGE` | `clone_valid_donor_list`、受信側のディスク確保 |
| Router で `caching_sha2_password` 認証失敗 | 26.10 以前の `COM_CHANGE_USER` バグ | Router ログ、クライアントのエラー 1045 | Router 26.10.0 以上、TLS の一貫性確認 |

### 5.5 フェイルオーバー運用手順

```javascript
// 1) 状態確認（MySQL Shell）
var cluster = dba.getCluster();
cluster.status({ extended: 2 });

// 2) 計画的なスイッチオーバー
cluster.setPrimaryInstance('db2:3306');

// 3) 追放されたメンバーの再参加 - ギャップが大きければ Clone
cluster.rejoinInstance('db1:3306');

// 4) 特定ノードが再びグループへ入れるか点検
cluster.checkInstanceState('db1:3306');
```

フェイルオーバー後は、新しい PRIMARY の `group_replication_consistency` が `BEFORE_ON_PRIMARY_FAILOVER` のままか、旧 PRIMARY が `OFFLINE_MODE` で退いたか、Router の 6446 が再び開いたか、アプリケーションのプールが新しい接続を作ったかを順に確認します。計画的なスイッチオーバー（`setPrimaryInstance`）も一貫性と Router ttl のため一瞬の書き込み拒否があり得るので、デプロイの窓口で一緒に実行するのがよいでしょう。

## 6. InnoDB チューニング・モニタリング・運用チェックリスト 12 項目

### 6.1 メモリ

InnoDB のメモリ予算の大半はバッファプールです。専用ホスト（MySQL だけが動くサーバー）では物理 RAM の **60〜70%** を `innodb_buffer_pool_size` に割り当て、残りを OS のページキャッシュ・接続バッファ・メタデータ・Clone/バックアップの余裕に残します。コンテナ・Kubernetes では cgroup のメモリ上限の 50〜60% で保守的に取り、`innodb_buffer_pool_size` の変更には再起動が伴う（動的変更はチャンク単位）ことをデプロイ計画に入れます。

| 変数 | MySQL 8.4 既定値 | 推奨・読み方 |
|---|---|---|
| `innodb_buffer_pool_size` | 128MiB | 専用ホストで RAM の 60〜70% |
| `temptable_max_ram` | 全メモリの 3%（1〜4GiB の範囲） | 8.4 で 1GiB 固定から比率ベースへ。3% が 1GiB を下回れば 1GiB。ディスクの一時テーブル（`temptable_max_mmap` 既定 0）に落ちると IO が急増 |
| `innodb_log_buffer_size` | 64MiB | 大型トランザクションや LOB が多いなら増やす |
| `innodb_io_capacity` | 10000 | 8.4 で SSD/NVMe 向けに引き上げ。HDD なら下げる |
| `innodb_adaptive_hash_index` | OFF | 8.4 で既定 OFF。競合が少ない固定パターンのときだけ有効化 |
| `innodb_flush_method` | Linux は `O_DIRECT`（対応時）、それ以外は `fsync` | 8.4 で既定が O_DIRECT に。ファイルシステムが対応しなければ自動で fsync |
| `innodb_use_fdatasync` | ON | fsync 系呼び出しを fdatasync で代替 |

8.4 の既定値変更はそのままにするのがよいです。`innodb_flush_method=O_DIRECT` が既定になったことでファイルシステムキャッシュとバッファプールの二重キャッシュが減り、`temptable_max_ram` が比率ベースになって内部一時テーブルが RAM で処理される余地も広がりました。8.0 時代の my.cnf をそのまま移して `innodb_io_capacity=200` のような値を残すと、NVMe では不要に遅くなるだけです。

### 6.2 IO と耐久性

`innodb_flush_log_at_trx_commit=1` と `sync_binlog=1` は Semi-Sync・Group Replication の保証と一緒に動きます。この 2 つを 2 と 0 に下げるとコミットごとの fsync が消えてスループットは上がりますが、電源喪失時に最大 1 秒分のコミットが消える可能性があります。「フェイルオーバーでデータを失わない」目標があるならこの 2 つはそのままにし、ディスクの fsync がボトルネックなら NVMe・バッテリー付きキャッシュ・redo 容量（`innodb_redo_log_capacity`）で解決します。耐久性を下げる選択をするときは、アプリケーションの再処理（冪等キー）と RPO を必ず一緒に文書化します。

### 6.3 モニタリング — 何をどう見るか

```sql
-- 1) クラスタメンバー状態（ONLINE が 3 名なら正常）
SELECT CHANNEL_NAME, MEMBER_HOST, MEMBER_PORT, MEMBER_STATE, MEMBER_ROLE, MEMBER_VERSION
FROM performance_schema.replication_group_members;

-- 2) グループトランザクション統計
SELECT MEMBER_HOST, COUNT_TRANSACTIONS_IN_QUEUE, COUNT_TRANSACTIONS_CHECKED,
       COUNT_CONFLICTS_DETECTED, COUNT_TRANSACTIONS_REMOTE_IN_APPLIER_QUEUE,
       COUNT_TRANSACTIONS_REMOTE_APPLIED
FROM performance_schema.replication_group_member_stats;

-- 3) 複製チャネルと遅延
SHOW REPLICA STATUS\G
SELECT CHANNEL_NAME, WORKER_ID, STATE, LAST_ERROR_MESSAGE
FROM performance_schema.replication_applier_status_by_worker
WHERE CHANNEL_NAME LIKE 'group_replication%';

-- 4) Semi-Sync 降格の検知（非同期トポロジー）
SHOW STATUS LIKE 'Rpl_semi_sync_source_status';
SHOW STATUS LIKE 'Rpl_semi_sync_source_no_tx';
SHOW STATUS LIKE 'Rpl_semi_sync_source_yes_tx';

-- 5) 9.7 Applier Metrics（コンポーネント導入後）
SELECT CHANNEL_NAME, TRANSACTIONS_PENDING_COUNT, TRANSACTIONS_COMMITTED_COUNT,
       WAITS_FOR_AVAILABLE_WORKER_COUNT, WAITS_COMMIT_SCHEDULE_DEPENDENCY_COUNT
FROM performance_schema.replication_applier_metrics;

-- 6) Clone の進行と結果
SELECT STATE, ERROR_NO, BINLOG_FILE, BINLOG_POSITION, GTID_EXECUTED
FROM performance_schema.clone_status;
```

| 指標 | しきい値の例 | 意味・対応 |
|---|---|---|
| `replication_group_members.MEMBER_STATE` | `ONLINE` でないメンバー | `UNREACHABLE` は一時的、`ERROR` は人の介入が必要 |
| `COUNT_CONFLICTS_DETECTED` | 増え続ける | マルチプライマリの衝突。単一 PRIMARY でも異常な書き込みを確認 |
| `COUNT_TRANSACTIONS_REMOTE_IN_APPLIER_QUEUE` | 数千以上が持続 | SECONDARY の適用遅延 → 読み取りから外す検討 |
| `Gr_flow_control_throttle_count` | 増加傾向 | 遅いメンバーの原因を調査 |
| `Rpl_semi_sync_source_status` | 0 に落ちる | Semi-Sync 降格 → 損失の可能性がある状態 |
| `Seconds_Behind_Source` | 5 秒超過（SLA 次第） | レプリカ遅延のアラート |
| Router 6446 ポートのヘルス | 接続拒否 | フェイルオーバー中か Router の異常 |

アラートは「ノードが死んだとき」より「保証が壊れたとき」に鳴るように設計します。たとえば Semi-Sync が有効なのに `Rpl_semi_sync_source_status=0` だったり、3 ノードクラスタで `ONLINE` が 2 名の状態が 1 分以上続いたりしたら通知します。逆にフェイルオーバー中の 1 分以内の `UNREACHABLE` はノイズになり得るので、継続時間で判断します。

### 6.4 9.7 へ上げたあとに見ること

9.7 へ上げると、初めて `Gr_flow_control_*` 状態変数と `replication_applier_metrics` が見えるようになります。アップグレード直後は 1〜2 週間ベースラインを集め、9.7 CE コンポーネント（Flow Control Statistics・Applier Metrics・Primary Election）を有効にしても遅延や絞り込みが増えないことを確認します。`group_replication_communication_stack` を `XCOM` にしていた独立 GR 環境は 9.7.2 で deprecated になったので `MYSQL` への移行を早めに計画します。`replica_allow_higher_version_source=OFF` は無停止アップグレード中の事故防止に有用ですが、アップグレード順（レプリカ先、ソース後）を決めてから有効にします。

### 6.5 運用チェックリスト 12 項目

1. **バージョン固定**：サーバー 8.4.13.1 または 9.7.4.1、Router 26.10.0 以上、Shell 26.10.0.1、ProxySQL 3.0.13 —— 2026-11 CSPU の CVE-2026-114952（サーバー）と CVE-2026-115557（Shell）をどちらも閉じたか。
2. **認証の整理**：`mysql_native_password` のアカウント 0 件、複製・Router・監視アカウントはすべて `caching_sha2_password` + TLS か。
3. **GTID**：全ノード `gtid_mode=ON`、`enforce_gtid_consistency=ON`、`SOURCE_AUTO_POSITION=1`、`Ongoing_anonymous_transaction_count=0`。
4. **バイナリログ保持**：`binlog_expire_logs_seconds` とディスクが Clone・再参加の時間を支えるか。auto purge を切っていないか。
5. **Semi-Sync（非同期トポロジー）**：`rpl_semi_sync_source_enabled=ON`、タイムアウト 10000ms の降格を監視しているか。GR では Semi-Sync を有効にしていないか。
6. **並列レプリケーション**：`replica_parallel_workers`（既定 4）と `replica_preserve_commit_order=ON` を確認。0 にしていないか。
7. **GR 既定値の確認**：`consistency=BEFORE_ON_PRIMARY_FAILOVER`、`exit_state_action=OFFLINE_MODE`、`member_expel_timeout` を意識して選んだか（既定 5 か 0 か）。
8. **Split-Brain 防御**：起動時 `super_read_only=ON`、過半数喪失時の動作（`unreachable_majority_timeout`）と強制クォーラム手順を文書化したか。
9. **Router 設定**：`connect_timeout`、`ttl`（または `use_gr_notifications`）、6450 の使用有無、26.10 以上か。
10. **クライアント再試行**：`2013`・`2003`・`1290`（ProxySQL）への短いバックオフ再試行と、コネクションプールのタイムアウト予算があるか。
11. **Clone・復旧訓練**：Clone と `cluster.rejoinInstance()` を実際に一度実施したか。`clone_valid_donor_list` と受信側のディスク余裕を確認したか。
12. **観測・アラート**：`replication_group_members`、`replication_group_member_stats`、`Gr_flow_control_*`（9.7）、`Rpl_semi_sync_source_status`（非同期）のダッシュボードとアラートがあるか。

### 6.6 まとめ

MySQL の HA は「レプリカを立てること」ではなく「判断の時間を設計すること」です。GTID で複製座標をなくし、Semi-Sync や Group Replication の合意で何を失わないかを決め、Router・ProxySQL でトラフィックが追いつく時間を計算し、Split-Brain で書き込みを拒否する既定値を信頼しつつ強制クォーラムのような例外手順を文書化する——この 4 つが 30 秒と 7.5 秒を分ける分岐点です。2026 年末時点では 9.7 LTS が HA の可観測性を Community Edition に下ろしたので、新規クラスタは 9.7.4.1 を基準に始めるのがよいでしょう。

点検の観点は 6.5 節の 12 項目をフェイルオーバー訓練のたびにそのまま使い、関連記事のロック・分離レベル・スキーマ変更・タイムアウト・終了順序と併せて読めば HA 構成を一巡点検できます。
