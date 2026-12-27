---
layout: post
title: "PostgreSQL高可用性(HA)設計：Patroni5.0、etcd、同期複製とフェイルオーバー"
summary: "PostgreSQLストリーミング複製の上にPatroni 5.0.0とetcd 3.7.5で自動フェイルオーバーを設計する。同期・クォーラム複製、pg_rewind、watchdog・failsafe_mode、HAProxyルーティング、5.0移行チェックリストまで。"
image: /img/og/postgresql-ha-patroni-replication-failover-design-ja.png
image_alt: "PostgreSQL高可用性(HA)設計：Patroni5.0、etcd、同期複製とフェイルオーバー"
category: 開発
lang: ja
ref: postgresql-ha-patroni-replication-failover-design
permalink: /ja/posts/postgresql-ha-patroni-replication-failover-design/
---

<dl class="facts">
  <div><dt>Patroni</dt><dd>5.0.0</dd></div>
  <div><dt>etcd</dt><dd>3.7.5</dd></div>
  <div><dt>既定TTL</dt><dd>30<small>s</small></dd></div>
  <div><dt>Watchdog</dt><dd class="long">softdog</dd></div>
</dl>

PostgreSQLを2台以上立てれば高可用性になるように見えますが、ストリーミング複製が行うのはデータの複製だけです。スタンバイが生きているか、どのノードが書き込みを受けるべきか、プライマリが落ちたときに誰を昇格するか、昇格したノードに残りがどう追随するか、そして旧プライマリが戻ったときに分岐したタイムラインをどう合わせるかは、複製の外で決める必要があります。それを**合意に基づくリーダーロック**の上で自動化し、クライアントのトラフィックを安全なノードへ流し、最悪の場合は書き込みを止めるところまでがHA設計です。

本記事の基準バージョンは**Patroni 5.0.0**（2026-12-16）、メンテナンスライン**4.1.6 / 4.0.12**（2026-12-14）、**etcd v3.7.5 / v3.6.18 / v3.5.37**（2026-12-15）、**PostgreSQL 19**（2026-11-19）/ 18 / 17です。Patroni 5.0.0は`synchronous_mode_strict`の`*`フォールバック削除、PG 17以降の論理スロット整理、`promoted`ロール表示、サイト認識クラスタ管理（`site`）、`manage_synchronized_standby_slots`など、運用の挙動を変える変更が複数入っているため、4.xのサンプルをそのまま使うと警告なしに違う動きになることがあります。同日リリースのetcd 3.7.5・3.6.18・3.5.37は、RBACの権限範囲バイパスとrafthttpタイムアウト未適用を修正したセキュリティ更新であり、Patroni専用のetcdでも上げる理由は十分です。

構成は6章です。1章で複製だけでは足りない理由と全体像、2章でストリーミング・同期・クォーラム複製の設計、3章でPatroni + etcdのリーダー選出と`pg_rewind`による再参加、4章でスプリットブレイン対策とwatchdog・`failsafe_mode`、5章でREST API・HAProxy・PgBouncer・Kubernetesプローブ、6章で5.0・etcd 3.7の移行チェックリストと障害対応チェックリストを扱います。バックアップとPITRは[PostgreSQLバックアップ・PITR・災害復旧](/ja/posts/postgresql-backup-pitr-dr-design/)、読み書き分離と複製遅延は[DB読み書き分離とPgBouncer](/ja/posts/database-read-write-split-pgbouncer-design/)、論理スロットとCDCは[CDC・DebeziumとPostgreSQL論理複製](/ja/posts/cdc-debezium-postgresql-production-design/)、フェイルオーバー中の分離は[トランザクション分離とMVCC](/ja/posts/transaction-isolation-mvcc-design/)、プールとタイムアウトは[タイムアウトとコネクションプール設計](/ja/posts/timeout-and-connection-pool-design/)に整理しています。

1. PostgreSQLの複製だけでは足りない理由 — HAスタックの4層、障害モード、基準バージョン
2. Streaming Replicationと同期・非同期・クォーラム複製 — `synchronous_commit`、`FIRST`と`ANY`、Patroni `synchronous_mode`、v5.0のセンチネル
3. Patroni + etcdの合意とリーダー選出・フェイルオーバー — タイミング既定値、DCSキー、タイムライン分岐と`pg_rewind`
4. スプリットブレイン対策 — watchdogの時間予算、フェンシング、`failsafe_mode`、5.0のサイト認識モード
5. トラフィックルーティングと運用設定 — REST APIエンドポイント、HAProxy、PgBouncer、Kubernetesプローブ
6. Patroni 5.0・etcd 3.7移行チェックリストと障害対応12項目

## 1. PostgreSQLの複製だけでは足りない理由

### 1.1 複製はデータプレーン、可用性は決定プレーン

PostgreSQLの物理ストリーミング複製は優れたデータプレーンです。プライマリがWALを送り、スタンバイが受け取って再生します。しかし複製そのものには「いま誰がプライマリか」を記録する台帳がありません。2台が生きているときどちらが書き込みを受けるか、プライマリが10秒応答しないとき待つのかすぐ昇格するのか、昇格したノードがすべてのコミットを持っているか — どれも複製の中では決まりません。

その判断を自動化するのがPatroniです。各PostgreSQLノードの隣でエージェントとして動き、**etcd**（またはZooKeeper・Consul・Kubernetes API）のリーダーロックを更新し、リーダーが消えたら最も進んだ候補を昇格させ、再参加が必要な旧リーダーは`pg_rewind`で共通点まで巻き戻してスタンバイに戻します。**リーダー選出・昇格・再参加**のすべてが合意ストア上のリースで行われるため、どの瞬間にもリーダーロックを持つノードは1つだけです。

```mermaid
flowchart TB
  APP["アプリケーション<br/>PgJDBC multi-host"] --> POOL["PgBouncer<br/>transaction pooling"]
  POOL --> HA["HAProxy<br/>primary / replica 分離"]
  HA -->|"書き込み · GET /primary"| P1["PostgreSQL primary<br/>ノードA"]
  HA -->|"読み取り · GET /replica?lag=1MB"| P2["PostgreSQL replica<br/>ノードB"]
  HA -->|"読み取り"| P3["PostgreSQL replica<br/>ノードC"]
  P1 -->|"WALストリーミング"| P2
  P1 -->|"WALストリーミング"| P3
  subgraph DCS["合意層 · etcd 3.7.5"]
    E1["etcd-1"]
    E2["etcd-2"]
    E3["etcd-3"]
  end
  PA1["Patroni 5.0.0<br/>ノードA"] -->|"リース更新 · CAS"| DCS
  PA2["Patroni 5.0.0<br/>ノードB"] --> DCS
  PA3["Patroni 5.0.0<br/>ノードC"] --> DCS
  PA1 -.->|"ローカル制御"| P1
  PA2 -.-> P2
  PA3 -.-> P3
  WD["Linux softdog<br/>/dev/watchdog"] -.->|"TTL満了前に強制リセット"| P1
```

### 1.2 HAスタックの4層

| 層 | 役割 | 代表コンポーネント | 欠けると起きること |
|---|---|---|---|
| データプレーン | WAL転送・再生、複製スロット、同期確認 | PostgreSQL 19ストリーミング複製、`synchronous_standby_names` | スタンバイはあっても最新データを保証できない |
| 合意プレーン | リーダーロック、クラスタ設定、同期候補リスト | etcd 3.7.5（またはZooKeeper・Consul・K8s API） | 2ノードが同時にリーダーを主張するスプリットブレイン |
| 決定プレーン | ヘルスチェック、選出、昇格、再参加、ルーティング状態の公開 | Patroni 5.0.0エージェント + `patronictl` + REST API | フェイルオーバーが手作業のまま残る |
| データパス | 書き込みはリーダーへ、読み取りはレプリカへ | HAProxy、PgBouncer 1.26.2、Kubernetes Service | 昇格したノードにトラフィックが行かず書き込み障害が長引く |
| カーネルフェンシング | リース満了前に旧リーダーを確実に止める | Linux watchdog（`softdog`）、電源フェンシング | Patroniが止まる・ホストが固まると旧リーダーが書き込みを続ける |

最後の行が抜けがちです。Patroniが正常なら、リーダーロック更新に失敗した時点でPostgreSQLをすぐ降格します。しかしPatroniプロセスがOOMで死んだ、VMがハイパーバイザに一時停止された、PostgreSQLの停止が`ttl`より長引いた、といった場合は降格が起きず、その間に別ノードがリーダーになって両方で書き込みを受け付けます。watchdogは「ソフトウェアが止められなかった場合」のための層です。

### 1.3 障害モードごとの防御

| 障害モード | 検知 | 防御 | 残るリスク |
|---|---|---|---|
| プライマリプロセスのクラッシュ | Patroni HAループ、etcdリーダーリースの満了 | `ttl`経過後に自動フェイルオーバー | 非同期複製なら直近のコミットを失う |
| プライマリホストの電源断 | リース満了 | 同上 | 同上 |
| ネットワーク分断でプライマリがetcd・レプリカから孤立 | リーダーロック更新失敗（`retry_timeout`超過） | リーダーが自ら降格・再起動し、新リーダーを選出 | `failsafe_mode`有効時は全メンバーのREST確認に成功した場合のみ維持 |
| ホストは生きているがPatroniが停止・遅延 | 誰も検知できない | watchdogタイムアウトでホストを強制リセット | watchdog未設定ならスプリットブレイン |
| プライマリが遅く、クエリには応答するがetcdに届かない | リース更新失敗 | `failsafe_mode`で全メンバーをREST確認し、失敗なら降格 | DCS全体の障害と本当の分断を区別できない |
| スタンバイの遅延が大きい | `pg_stat_replication`のラグ、Patroniの`maximum_lag_on_failover` | 同期モードで昇格候補を制限 | 非同期では遅れた候補が昇格しないよう設定が必要 |
| 昇格したノードが失敗 | 新リースの満了 | 次の候補を昇格 | 同期モードで候補がなければ書き込み停止 |
| etcdのクォーラム喪失 | PatroniのDCSエラー | 新リーダー選出不可、現リーダーもリース更新不可 | `failsafe_mode`なしなら書き込み停止 |
| 旧プライマリの復帰 | タイムライン分岐 | `pg_rewind`または`pg_basebackup`で再構築 | `pg_rewind`不可の設定（チェックサム・`wal_log_hints`）なら全再構築 |

### 1.4 基準バージョン表

| コンポーネント | 基準バージョン | 日付 | この記事で重要な点 |
|---|---|---|---|
| Patroni | **5.0.0** | 2026-12-16 | strict同期センチネル、PG 17+スロット整理、`promoted`、`site`、`manage_synchronized_standby_slots` |
| Patroniメンテナンス | 4.1.6 / 4.0.12 | 2026-12-14 | PostgreSQL 19完全互換、`pg_hosts.conf`、設定ファイルの原子的書き込み、`pg_stat_get_recovery()`によるタイムライン検知 |
| etcd | **v3.7.5** / v3.6.18 / v3.5.37 | 2026-12-15 | RBAC範囲バイパス修正、rafthttp読み書きタイムアウト、リースkeepalive遅延の短縮、bbolt・Go 1.26.12 |
| PostgreSQL | **19**（18、17） | 2026-11-19 | ストリーミング・同期複製、`pg_rewind`、PG 18から`initdb`のデータチェックサムが既定で有効 |
| PgBouncer | 1.26.2 | 2026-12-15 | トランザクションプーリングの制約とセキュリティ修正は[読み書き分離の記事](/ja/posts/database-read-write-split-pgbouncer-design/)を参照 |
| HAProxy | 2.8+ / 3.x | — | `option httpchk` + Patroni REST 8008、`on-marked-down shutdown-sessions` |

## 2. Streaming Replicationと同期・非同期・クォーラム複製の設計

### 2.1 ストリーミング複製の最低条件

物理ストリーミング複製は、プライマリが`wal_level = replica`（既定）以上で`max_wal_senders`（既定10）を開け、スタンバイが`standby.signal`と`primary_conninfo`でプライマリの`replication`擬似データベースに接続する構成です。スタンバイはホットスタンバイとして読み取りクエリを受けられます。Patroniはこの配線を管理します。`postgresql.pg_hba`に複製接続行を入れ、`use_slots: true`（PG 9.4以降で既定）でノードごとの物理複製スロットを作り、`primary_conninfo`の`application_name`をノード名に合わせます。同期複製の`synchronous_standby_names`が指す名前は、この`application_name`です。

複製スロットはWALの保持を保証しますが、代償があります。スタンバイが長く切断されると、その分だけプライマリの`pg_wal`が増えます。PostgreSQL 13以降の`max_slot_wal_keep_size`（既定`-1`、無制限）はスロットが保持できるWALの上限を決め、超えるとスロットを無効化してプライマリを守ります。PostgreSQL 18の`idle_replication_slot_timeout`（秒、既定0=無効）は、非アクティブなスロットをチェックポイント時に無効化します。Patroniはノードが落ちても`member_slots_ttl`（既定30分）の間はスロットを残し、その後片付けます。論理複製スロットのWAL肥大と`idle_replication_slot_timeout`は[CDCの記事](/ja/posts/cdc-debezium-postgresql-production-design/)で詳しく扱いました。

### 2.2 `synchronous_commit`の5段階

同期複製では「コミットがどこまで進んだら成功を返すか」を`synchronous_commit`が決めます。既定は`on`です。

| 値 | 成功応答の時点 | 失われる可能性 | 遅延 |
|---|---|---|---|
| `remote_apply` | 同期スタンバイがコミットレコードを**受信・ディスク書き込み・再生**し、クエリから見えるようになったとき | プライマリと同期スタンバイの同時喪失以外はなし | 最大（再生時間を含む） |
| `on`（既定） | 同期スタンバイがコミットレコードを**受信してflushed**まで終えたとき | プライマリと同期スタンバイのストレージが同時に壊れた場合 | 中 |
| `remote_write` | 同期スタンバイが**受信しファイルシステムにwrite**したとき | スタンバイOSのクラッシュ時に喪失 | `on`より小さい |
| `local` | プライマリのローカルflushのみ | スタンバイが受け取っていなければ喪失 | 低い |
| `off` | 応答後に非同期flush | クラッシュ時に最大`3 × wal_writer_delay`区間を喪失 | 最小 |

この値はトランザクションごとに変えられます。`SET LOCAL synchronous_commit TO OFF`で特定のトランザクションだけ非同期にコミットでき、逆に既定を`on`のまま「書いた直後にすぐ読みたい」核心経路だけを`remote_apply`に上げることもできます。レプリカから直前の書き込みを読む必要は、[読み書き分離の記事](/ja/posts/database-read-write-split-pgbouncer-design/)のLSNウォーターマーク・`remote_apply`・プライマリへのフォールバックと一緒に設計します。

### 2.3 `synchronous_standby_names`：`FIRST`と`ANY`

PostgreSQL 19ドキュメントの構文は3種類です。

```ini
-- 優先度ベース：先頭2名が最優先の同期スタンバイ（FIRSTは省略可）
synchronous_standby_names = 'FIRST 2 (s1, s2, s3)'
-- クォーラムベース：列挙されたうち任意の2台が確認すればコミット成功
synchronous_standby_names = 'ANY 2 (s1, s2, s3)'
-- 9.6以前の構文、FIRST 1 (s1, s2)と同じ
synchronous_standby_names = 's1, s2'
```

- **`FIRST n`**：先頭n台が同期スタンバイで、先頭が切れると次の優先度が即座に代わります。AZごとに優先度を付けて「同一AZ → 隣接AZ → 遠隔AZ」と使うならこの形です。遠隔AZのスタンバイは同期確認に一切参加しないので、そのAZが落ちても書き込み遅延は変わりません。
- **`ANY n`**：列挙された候補のうちn台以上が確認すればコミットが成功します。遅い1台による遅延の跳ねを他のスタンバイが吸収します。代わりに昇格時「誰が最新コミットを持っているか」を別途確認する必要があり、Patroniが`synchronous_mode: quorum`でこれを自動化します。
- `*`は任意のスタンバイ名に一致します。ドキュメント上は有効ですが、Patroniの`synchronous_mode_strict`では**5.0.0からこの`*`フォールバックがなくなりました**（2.5節）。

### 2.4 Patroni `synchronous_mode`の3値と`/sync`キー

Patroniでは`synchronous_standby_names`を人が書くのではなく、リーダーPatroniが動的に書きます。設定はDCSの`/config`にある動的設定（`synchronous_mode`、`synchronous_node_count`、`synchronous_mode_strict`）です。

| `synchronous_mode` | PG設定 | 同期候補 | スタンバイが0台のとき | コミット喪失 |
|---|---|---|---|---|
| `off`（既定） | 触らない（非同期） | なし | 書き込み継続 | `maximum_lag_on_failover` + 直近`ttl`秒区間 |
| `on` | `FIRST n (候補...)` | `synchronous_node_count`台（既定1） | 同期を切り、書き込み継続 | 同期スタンバイが受けたコミットは昇格前に確認 |
| `quorum` | `ANY n (候補...)` | 同期候補全員が投票権、`quorum`個のLSN一致で昇格可 | 同期を切り、書き込み継続 | 票が割れても昇格時に最新コミットの持ち主を確認 |

Patroniは同期状態をDCSの`/sync`キーに置きます。`synchronous_mode: quorum`、`synchronous_node_count: 2`、スタンバイ3台なら`/sync`はこうなります。

```json
{
  "leader": "node0",
  "sync_standby": "node1,node2,node3",
  "quorum": 1
}
```

PostgreSQLには`ANY 2 (node1,node2,node3)`が入ります。node0が落ちると、node1、node2、node3のうち2台が最新コミットを受けていますが、どの2台かは分かりません。node1が最新かを確かめるには、node2、node3の**少なくとも1台**（`quorum: 1`）とnode1のLSNを比べます。node1がいずれかより遅れていなければ、ユーザーに見えるデータ損失なしに昇格できます。

```mermaid
flowchart TB
  S["コミットを1つも失わない · RPO 0"] --> Q{"Patroni synchronous_mode"}
  Q -->|"on"| F["FIRST N 優先度同期複製<br/>synchronous_standby_names"]
  Q -->|"quorum"| A["ANY N クォーラム同期複製<br/>/syncにquorumを記録"]
  F --> FS{"スタンバイが全滅?"}
  A --> FS
  FS -->|"strict false"| ASYNC["非同期へ降格<br/>書き込みは継続"]
  FS -->|"strict true"| BLK["最後の/syncノードまたは<br/>placeholderでコミットを遮断"]
  T["多少の喪失は許容"] --> AS2["非同期複製<br/>maximum_lag_on_failoverで候補を制限"]
```

`synchronous_mode: on`は「成功を返したトランザクションを昇格ノードが必ず持つ」ことを保証しますが、スタンバイが全くないときは同期を切ってプライマリが書き込みを受け続けます。その状態でプライマリが落ちると同期スタンバイがないので誰も昇格できず、残ったスタンバイが待って旧プライマリが戻ってから復旧します。「書き込みは可能だが1台損失時のデータ喪失は許容する」というのがこのモードの意味で、2ノード構成でも使える設計になっています。

すべての書き込みを無条件に2台以上へ残す必要があるなら、`synchronous_mode_strict: true`を併用します。ただし、このとき有効なスタンバイが1台もいない場合、リーダーは`synchronous_standby_names`に何を書くべきでしょうか。

### 2.5 Patroni 5.0.0のstrict同期センチネル — `*`が消えた

4.xまでは、strictモードで有効な同期スタンバイがないとき`synchronous_standby_names = '*'`へフォールバックすることがありました。`*`は「名前を問わず任意のスタンバイ」という意味なので、資格のないノード（`nosync`タグ、遅延したレプリカ、`pg_receivewal --synchronous`のような外部レシーバー）が同期要件を満たせてしまいました。5.0.0はこのフォールバックをなくし、優先順位を次のように決めます。

1. `/sync`に最後に知られた同期ノードがあれば、その名前を保ちます。例えば`/sync`が`leader=node1, sync_standby=node2,node3`、`synchronous_node_count: 2`で両スタンバイが切れても、`synchronous_standby_names = '2 (node2,node3)'`を維持し、片方が再接続したらそのノードだけに絞ります。クォーラムモードでは`ANY N (node2,node3)`の形で、Nは`/sync`の`sync_standby`数から`quorum`を引いた値です。
2. `/sync`が空のとき（strictを有効にした直後、スタンバイのない新規ブートストラップ直後など）は、内蔵センチネル**`__patroni_strict_sync_replica_placeholder__`**を入れます。どの実ノード名とも一致しないので、すべての書き込みが遮断されます。
3. この値はPatroniの予約語です。`patroni.yaml`の`name`にこの文字列を使うと、Patroniは起動を拒否します。

strictモードが有効な間、Patroniは`"No active replication connections from Patroni members and synchronous_mode_strict is requested. Commits will be delayed."`という警告を有効化ごとに1回出します。このメッセージが見えるなら、アプリケーションの書き込みが`INSERT`/`UPDATE`で止まっており、原因はスタンバイ切断・同期候補の資格喪失・`synchronous_cross_site`のフィルタのいずれかです。

もう一つ実務で見落としやすい制約があります。PostgreSQLの同期複製では、同期確認を待っているバックエンドがクライアントタイムアウトやバックエンド障害でキャンセルされると、そのトランザクションの変更が**他のバックエンドからは見えるのに複製はされていない**状態になり得ます。PostgreSQLとPatroniのドキュメントはどちらも、strictモードでもトランザクションが失われる可能性があると明記しています。本当にRPO 0が必要なら、コミット後の複製確認（LSNウォーターマーク）や専用装置・同期待ちの設計を追加します。

### 2.6 実務設定：3ノード + `ANY`クォーラムが定番になる理由

最も一般的な本番構成は、異なるAZ（またはデータセンター）にPostgreSQL 3台、Patroni 3個、etcd 3台（または5台）を置く形です。3台なら`synchronous_node_count: 2` + `synchronous_mode: quorum`で、1台が落ちても書き込みが生き、どのノードが昇格してもクォーラム確認で最新コミットを保証できます。

```yaml
# patroni.yml — 3ノードのnode0例（bootstrap.dcsは初回ブートストラップ時のみ適用）
scope: pg-prod
namespace: /pg
name: pg-node-0
site: az-a                    # Patroni 5.0.0 サイト認識モード、全ノードに同じ値を設定

restapi:
  listen: 0.0.0.0:8008
  connect_address: 10.0.1.10:8008
  # authentication: {username: patroni, password: ...}

etcd3:
  hosts: 10.0.3.11:2379,10.0.3.12:2379,10.0.3.13:2379
  ttl: 30

bootstrap:
  initdb:
    - encoding: UTF8
    - data-checksums        # pg_rewindに必須
  dcs:
    ttl: 30
    loop_wait: 10
    retry_timeout: 10
    synchronous_mode: quorum
    synchronous_node_count: 2
    synchronous_mode_strict: false   # trueならスタンバイ0台で書き込みを遮断
    maximum_lag_on_failover: 1048576
    failsafe_mode: true
    manage_synchronized_standby_slots: true   # PG 17+、論理スロットを同期スタンバイへ連動
    postgresql:
      use_pg_rewind: true
      use_slots: true
      parameters:
        wal_level: replica
        hot_standby: "on"
        max_wal_senders: 10
        max_replication_slots: 10
        hot_standby_feedback: "on"
  pg_hba:
    - host replication replicator 10.0.0.0/16 scram-sha-256
    - host all all 10.0.0.0/16 scram-sha-256

postgresql:
  listen: 0.0.0.0:5432
  connect_address: 10.0.1.10:5432
  data_dir: /var/lib/postgresql/19/data
  authentication:
    replication: {username: replicator, password: ...}
    superuser: {username: postgres, password: ...}
    rewind: {username: rewind_user, password: ...}
  parameters:
    unix_socket_directories: /var/run/postgresql

watchdog:
  mode: required
  device: /dev/watchdog
  safety_margin: 5

tags:
  nofailover: false
  clonefrom: true
  nostream: false
```

`site`は5.0.0の新機能なので、5.0.0未満のノードが混ざっている間は設定してはいけません（6.1節）。`manage_synchronized_standby_slots: true`はPG 17以降でのみ意味があり、同じ論理スロットを同期スタンバイにも同期させたいCDC・論理サブスクライバ向けの仕組みです。クォーラムモードでは同期候補**全員**を`synchronized_standby_slots`に入れるため、1台が恒久的に遅れると論理スロットの進行まで止まり得る、とPostgreSQL・Patroni双方のドキュメントが警告しています。同じクラスタでCDCを動かすなら、[CDCの記事](/ja/posts/cdc-debezium-postgresql-production-design/)のスロットフェイルオーバーと合わせて検討してください。

`maximum_lag_on_syncnode`（既定`-1`、無効）は、同期スタンバイが遅れ始めたときに健全な非同期スタンバイへ入れ替えるしきい値です。0以下では入れ替えず、トラフィックが多いときに頻繁な入れ替えが起きないよう十分大きな値にします。

## 3. Patroni + etcdの合意とリーダー選出・フェイルオーバー

### 3.1 HAループのタイミング既定値

Patroniの動作はすべて1つのHAループから出てきます。既定値・最小値・守るべき不等式は次のとおりです。

| パラメータ | 既定値 | 最小値 | 意味 |
|---|---|---|---|
| `loop_wait` | 10秒 | 1秒 | HAループ1周のあとの休み時間 |
| `ttl` | 30秒 | 20秒 | リーダーロック（etcdリース）の寿命。フェイルオーバー開始までの上限 |
| `retry_timeout` | 10秒 | 3秒 | DCS・PostgreSQL操作の再試行タイムアウト。これより短い障害では降格しない |
| `primary_start_timeout` | 300秒 | — | プライマリ障害で自動フェイルオーバーまで許す復旧時間。0で即時 |
| `maximum_lag_on_failover` | 例 1MiB | — | これ以上遅れたスタンバイは自動昇格候補から除外 |
| `maximum_lag_on_syncnode` | -1 | — | 同期スタンバイ入れ替えのしきい値、-1で入れ替えない |
| `primary_race_backoff` | 0（5.0.0新規） | — | リーダーキーが消えてもWALストリームが進んでいる間はリーダー競争を先延ばしする時間 |
| `member_slots_ttl` | 30分 | — | 落ちたメンバーの物理スロットを保持する時間 |
| `synchronous_node_count` | 1 | — | 同期スタンバイ数。候補が足りなければ自動縮小 |
| `failsafe_mode` | false | — | DCS障害時、全メンバーのREST確認でリーダーを維持 |

不等式は**`loop_wait + 2 × retry_timeout ≤ ttl`**です。既定なら10 + 20 = 30 ≤ 30です。これを破ると「再試行中なのにリーダーロックが先に満了」したり、昇格ノードが確定する前に別ノードが競争したりします。`ttl`を下げてフェイルオーバーを速くしたいなら`loop_wait`と`retry_timeout`も同時に下げる必要があり、その分ネットワークの揺らぎに敏感になります。

### 3.2 DCSに残るキー

Patroniが使うのはetcdの`/<namespace>/<scope>/`以下のわずかなキーです。

| キー | 書く人 | 内容 |
|---|---|---|
| `/leader` | リーダーのみ | 任期、リーダー名、リーダーの最終WAL位置（`last_leader_operation`など）。TTL `ttl`のetcdリースに紐づく |
| `/status` | リーダー | クラスタ状態、タイムライン、リーダーサイト（`current_site`、5.0）など |
| `/config` | `patronictl edit-config`など | 動的設定（`ttl`、`synchronous_mode`、`failsafe_mode`、`slots`など） |
| `/sync` | リーダー | 同期モードでの最新リーダー・`sync_standby`・`quorum` |
| `/history` | 昇格したノード | タイムライン履歴。`max_timelines_history: 0`で全保持 |
| `/failsafe` | リーダー | failsafeモードの全メンバーリスト |
| `/members/<name>` | 各ノード | REST APIアドレス・ロール・状態。ノードごとのリース |
| `/initialize` | ブートストラップしたノード | クラスタ初期化完了の印 |

etcdを使う理由は、これらのキーに線形化可能な条件付き書き込みを提供するからです。リーダーロックはリースとcompare-and-swap（`compare` + `create`トランザクション）でのみ取得します。etcd v3はリースが満了するとそのリースに紐づくキーを自動削除するので、プライマリが落ちれば`/leader`キー自体が消え、そこから他のノードがCASで取ります。「誰がリーダーか」の source of truth が単一ノードの記憶ではなく、複製ストアのクォーラムである点が核心です。

### 3.3 自動フェイルオーバーの順序

```mermaid
sequenceDiagram
  participant P as primary ノードA
  participant R as replica ノードB
  participant R2 as replica ノードC
  participant D as etcd 3台
  participant L as HAProxy
  P->>D: leaderリース TTL 30s を loop_wait 10s ごとに更新
  R->>D: /members /sync /config を監視
  Note over P: プロセス停止またはホストダウン
  D-->>D: リース満了で /leader キー削除
  L->>P: GET /primary が 503
  L->>R: GET /primary が 200 で切替
  R->>D: /leader の CAS 取得を試行
  R2->>D: /leader の CAS 取得を試行
  D-->>R: 最も進んだWALのノードが取得
  R->>R: pg_ctl promote で昇格
  R->>D: /status に promoted を記録
  R->>R2: POST /wakeup で新リーダーへ追随
  Note over P: 復帰後、タイムライン分岐を検知
  P->>R: pg_rewind で共通点まで巻き戻し
```

順番にほどくとこうです。

1. リーダーPatroniは`loop_wait`ごとに`/leader`リースを更新します。更新が`retry_timeout`以内に成功しなければ、リーダーは即座にPostgreSQLを降格します。この「ロックを失ったら先に降格」が正常経路のスプリットブレインを防ぎます。
2. リーダーが落ちてリースが満了すると`/leader`が消えます。スタンバイPatroniは次のHAループでそれを見てリーダー競争に参加します。
3. 競争前に候補資格を確認します。`nofailover`・`nostream`タグ、`maximum_lag_on_failover`、`pg_isready`、watchdogを有効化できるか（`mode: required`なら必須）です。同期モードなら「最後のリーダーまたは`/sync`にいる同期スタンバイ」だけが参加できます。
4. 候補は互いのREST API（`GET /patroni`）でWAL位置を比べます。最も進んだ候補が`/leader`をCASで取得し、`pg_ctl promote`で昇格します。
5. 5.0.0から、昇格が完了しPostgreSQLが読み書き可能で起動するまで、`/cluster`と`patronictl list`はこのノードを`leader`ではなく**`promoted`**と表示します。この短い間、`patronictl --role primary`はこのノードに一致しません。監視・自動化がロール文字列を読むなら`promoted`を考慮する必要があります。
6. 新リーダーは直接ストリーミングできるメンバーに`POST /wakeup`を送り、より早く追随させます（5.0.0）。`primary_race_backoff`（5.0.0、既定0）を有効にすると、スタンバイはリーダーキーが消えてから最初の`loop_wait`秒は競争を飛ばし、WALストリームが進んでいる間は最大その秒数まで先延ばしします。一瞬止まったPatroniによる不要なフェイルオーバーを減らす仕組みです。
7. 旧リーダーが戻ると、データディレクトリは新しいタイムラインと分岐しています。Patroniはスタンバイとして再参加させるため`pg_rewind`を試し、できなければ`pg_basebackup`で取り直します。

自動フェイルオーバーの最悪待ち時間はドキュメント基準で`loop_wait + primary_start_timeout + loop_wait`、`primary_start_timeout`が0なら`loop_wait`です。既定300秒は「プライマリが一瞬遅くなっただけで切り替えない」という意味なので、RTOを1分以内にしたければ下げつつ、非同期複製で失われ得るコミットとの交換を考えます。

### 3.4 タイムライン分岐と`pg_rewind`

PostgreSQLは昇格のたびにタイムライン番号を上げます（1 → 2）。旧リーダーがタイムライン1で作り続けたWALと新リーダーのタイムライン2は分岐し、旧リーダーがそのまま追随しようとすると`requested timeline 2 is not in the WAL archive`などのエラーになります。`pg_rewind`は2つのクラスタのタイムライン履歴を比べて分岐点（最後の共通チェックポイント）を見つけ、その時点以降**ターゲットで変更されたデータブロックだけ**をソース（新リーダー）からコピーし直します。全体を`pg_basebackup`で取り直すよりずっと速く、WAL再生も少なくて済みます。

`pg_rewind`が動く条件は次のとおりです。

- ターゲットクラスタが`initdb`時に**データチェックサム**を有効にしたか、`wal_log_hints = on`である必要があります。PostgreSQL 18から`initdb`のデータチェックサムが既定で有効（`--no-data-checksums`で無効化）なので、新規クラスタは追加設定なしで使えます。ただしPG 17以前から持ち上がった、またはチェックサムなしで作ったクラスタは`wal_log_hints = on`が必要で、この値は再起動が必要、かつ有効化前に書かれたWALにはヒントビットがありません。
- `full_page_writes`が`on`（既定`on`）であること。
- ターゲットの`pg_wal`に分岐点までのWALが残っていること。分岐から長く経ってWALが消えていれば、アーカイブから戻すか、`-c`/`--restore-target-wal`でアーカイブを検索します。
- Patroniでは`postgresql.use_pg_rewind: true`が必要で、コピーするブロックを決めるためにターゲットの`pg_wal`をスキャンします。5.0.0は`postgresql.rewind`で`pg_rewind`の追加オプションを渡せ、`postgresql.rewind.progress: true`・`postgresql.basebackup.progress: true`で実行ログを出せます。5.0.0は`pg_rewind`を使えない理由（チェックサムも`wal_log_hints`もない等）を`DEBUG`ログで説明します。

可能なら`use_pg_rewind: true`を有効にし、条件を前もって整えておきます。条件がないとPatroniは旧リーダーを`pg_basebackup`で完全に取り直し、データがTB単位なら再参加に時間がかかり、その間クラスタの冗長性は1台分減ったままになります。

### 3.5 etcd 3.7.5とPatroniのetcd3連携

Patroniはetcd v3 APIを`etcd3`セクションで設定します。ドキュメントによると、etcdのgRPC-gateway（プロキシ）を経由してV3 APIと通信するため、TLSクライアント証明書のCNをユーザー名に使う認証方式は使えません。

```yaml
etcd3:
  hosts: 10.0.3.11:2379,10.0.3.12:2379,10.0.3.13:2379
  # ttl: 30            # 省略すると動的ttlを使用
  # username: patroni
  # password: ...
  # protocol: https
  # cafile / certfile / keyfile
  # verify: true       # 5.0.0新規: チェーン検証
  # verify_hostname: true  # 5.0.0新規: ホスト名検証
```

5.0.0でetcd/etcd3バックエンドに`verify`・`verify_hostname`・`hostname_checks_common_name`が追加されました。`verify: false`はチェーン検証とホスト名検証の**両方**を無効化する（`verify_hostname: true`でも無視）ので、隔離したテスト網以外では使わない方がよいです。

etcd 3.7.5 / 3.6.18 / 3.5.37（2026-12-15）は同じ修正を3ラインに入れたセキュリティリリースです。PatroniのDCSを狙う観点から見るべき項目は次のとおりです。

- **RBAC権限範囲バイパスの修正**：特定の1キーにだけ権限を持つユーザーが、nullでない長さ0の`range_end`（`\x00`など）を送ると「終端が開いた範囲」と扱われ、そのキー以降のすべてのキーを読めてしまう問題でした（v3.7.5 PR #23024、v3.6.18 PR #22867、v3.5.37 PR #23026）。Patroniがetcd認証（`username`/`password`）で`/<namespace>/...`キーだけの最小権限アカウントを使っているなら、この境界は実際のセキュリティ境界でした。
- **rafthttp読み書きタイムアウトの適用**：ピア間接続に読み書きタイムアウトが適用されていなかった問題（PR #23079、#23080、#23081）。遅いピア1台がetcdメンバーを引きずる場面が減ります。
- **リースkeepalive遅延の短縮**：Raftがリーダー喪失を検知したらread-index待ちを飛ばし、lease keepaliveの遅れを減らします（PR #23099、#23100、#23101）。Patroniのリーダーリース更新が遅れて不要な降格になる場面と直接関係します。
- **依存関係**：Go 1.26.12でビルド、bbolt 1.5.1（3.6.18は1.4.4、3.5.37は1.3.13）、`golang.org/x/net` 0.64.0、OpenTelemetry 1.47.0などCVE対応。
- **etcd 3.7の破壊的変更**：v2 API（`client/v2`・v2discovery・`apply_v2.go`）が削除されました。Patroniは`etcd3`セクションで済みますが、同じetcdを旧ツールが`etcdctl v2`コマンドで読んでいるなら、3.7へ上げる前に片付けます。

etcd自体の運用基準は変わりません。3台または5台の奇数メンバー、各メンバーは別の障害ドメイン（AZ）、過半が生きていないと書き込み不可、DCS専用の十分なディスクIOPS、定期的なスナップショットです。etcdの遅延がPatroniの`retry_timeout`を超え始めると、PostgreSQLが健全でもリーダーは降格します。etcdとPostgreSQLのワークロードを同じディスクに置かない理由です。Patroniとetcdの間のネットワークは[Ciliumネットワークポリシー](/ja/posts/kubernetes-networkpolicy-cilium-ebpf-design/)のように最小許可に絞りつつ、2379/2380とPatroni REST 8008は相互に開けておきます。

## 4. スプリットブレイン対策 — watchdog、フェンシング、`failsafe_mode`

### 4.1 スプリットブレインはどんな形で来るか

スプリットブレインは2台のPostgreSQLが同時にプライマリとして書き込みを受ける状態です。被害は「一時的に2か所に書いた」程度ではなく、2ノードが別々のタイムラインを持つ別世界になり、どちらを残しても他方のコミットが失われる点です。現実にこれを起こすのはたいていネットワークではなく**止まったプロセス**です。

- Patroniがバグ・OOM・誤操作で死んだのにPostgreSQLは動き続けた。
- VMがハイパーバイザに数十秒止められ（GC停止・ライブマイグレーション・ストレージ遅延）、その後目覚めた。
- `ttl`が過ぎる間、PostgreSQLの停止が遅れてバックエンドがコミットを受け続けた。
- ネットワークが分断され、旧リーダーはetcdを見られず、新リーダー側が過半を取って昇格した。旧リーダーが自分を降格できなければ2リーダーになります。

Patroniの基本防御は「リーダーロック更新に失敗したら`retry_timeout`以内に降格」です。これはソフトウェアが正常に動いているときだけ有効なので、防御を重ねます。

### 4.2 4層の防御

1. **リースと降格**：etcdリーダーリース（TTL `ttl`）とPatroniの`retry_timeout`降格。ネットワーク分断の正常経路をふさぎます。
2. **watchdog（カーネルフェンシング）**：リーダーPatroniが昇格前に`/dev/watchdog`を有効にし、HAループからkeepaliveを送ります。Patroniが止まる・ホストが固まると、カーネルが`ttl`より前にシステムをリセットします。
3. **外部フェンシング**：クラウドAPIでのインスタンス停止、PDU/IPMIの電源遮断、SAN・スイッチポートの遮断。watchdogを使えない仮想化環境ではIPベースのSTONITHを置けます。ただし、誰をフェンシングするかは合意で決まる必要があるので、1番と組み合わせて初めて機能します。
4. **`failsafe_mode`とサイト認識**：DCS自体の障害時は「分断かDCS全体の障害か」を1ノードでは区別できないため、全メンバーのREST確認で書き込み継続の可否を決めます。複数サイトにまたがるクラスタでは5.0の`site`が「旧リーダーのサイトを優先して昇格」させ、サイト間分断の被害を抑えます。

### 4.3 watchdogの時間予算

Patroniのwatchdogドキュメントは既定値でどの予算を取るかを明確に書いています。`ttl=30`、`loop_wait=10`、`retry_timeout=10`、`safety_margin=5`（既定）のときです。

```mermaid
flowchart TB
  T0["t = 0s<br/>最後のリーダーロック更新 · watchdog keepalive"] --> T1["t = 10s<br/>loop_wait 後に次のHAループ"]
  T1 --> T2["t = 20s<br/>retry_timeout 終了<br/>DCS障害を確定"]
  T2 --> T3["t = 25s<br/>watchdogタイムアウト<br/>ttl 30 - safety_margin 5"]
  T3 --> T4["t = 30s<br/>leaderキー満了<br/>新リーダー選出可能"]
  T2 -.-> T5["それまでにprimaryを降格<br/>残り5sでクライアント接続を切断"]
```

- watchdogの発火は`ttl - safety_margin` = 25秒で、`ttl`満了（30秒）より5秒早く、旧リーダーがリースを超えて生き残る窓をなくします。
- HAループが作業を終えられる予算は`ttl - safety_margin - loop_wait` = 15秒です。
- DCSがタイムアウトで失敗した後、クライアント接続を閉じる時間は`ttl - safety_margin - loop_wait - retry_timeout` = 5秒です。
- `safety_margin`を`-1`にするとwatchdogの発火は`ttl // 2` = 15秒になります。「リーダーロック更新の確認直後、keepaliveを送る直前にプロセスが固まると`safety_margin`分だけwatchdogが遅れ得る」というドキュメントの警告を消すにはこの設定を使います。代わりにHAループ予算が`ttl - ttl//2 - loop_wait` = 5秒に縮むので、`ttl`を増やすか`loop_wait`・`retry_timeout`を減らします。

watchdogは`watchdog.mode`で有効にします。`off`（無効）、`automatic`（あれば使い、なければ無視）、`required`（有効化できなければリーダーにならない）のいずれかです。本番では`required`を勧めます。`automatic`はデバイスが消えたホストで黙って無防備にリーダーになれます。

```yaml
watchdog:
  mode: required
  device: /dev/watchdog
  safety_margin: 5
```

Linuxのソフトウェアwatchdogはカーネルモジュール`softdog`で有効にします。Patroni公式ドキュメントの手順です。

```bash
modprobe softdog
chown postgres /dev/watchdog      # Patroni実行ユーザー
# テスト時は再起動せずカーネルログだけ残す
modprobe softdog soft_noboot=1    # dmesgにのみ記録
```

Patroniは昇格前にwatchdogを有効化し、有効化に失敗すると`mode: required`ではリーダーになりません。手動フェイルオーバーなどで降格するとwatchdogを再び無効にします。リーダーロックを失ったが昇格前（`pre_promote`スクリプト失敗など）でも無効にし、pause状態でも無効にします。降格中はPostgreSQLの停止が始まりユーザーバックエンドがすべて抜けた時点で、残りの停止処理を待たずにwatchdogを無効にできます。

watchdogが一度発火するとホストは再起動されます。そのためこの機能は「たまに再起動しても困らない」ステートレスなノードで効きが大きく、再起動時間・PostgreSQL起動・複製再参加を可用性予算に含める必要があります。ストレージフェンシングやインスタンス終了で同じ保証が静かに得られるなら、そちらを優先します。

### 4.4 `failsafe_mode` — DCSが落ちたとき書き込みを保つか

etcdが全体障害になると、生きているリーダーもリーダーロックを更新できません。Patroniは既定で「ネットワーク分断を仮定」してリーダーを降格します。するとPostgreSQLは元気なのに書き込みだけが止まります。`failsafe_mode`（既定`false`）はそのための選択肢です。

仕組みはこうです。

- DCSに永続キー`/failsafe`ができ、現在のリーダーが全メンバーのリストを保ちます。
- リーダーロック更新が**バージョン・値・インデックス不一致以外の理由**（DCS接続不可など）で失敗すると、リーダーは`/failsafe`の全メンバーのREST APIに`POST /failsafe`を送ります。
- **全員**が応答すればリーダーはPostgreSQLをprimaryのまま維持します。1台でも応答しなければ降格します。
- レプリカは届いた`POST /failsafe`を「リーダーは生きている」という合図として受け取り、`ttl`秒間キャッシュします。
- リーダー競争に参加するには`/failsafe`に自分がいる必要があり、`/failsafe`にいない新規メンバーはDCSがないときに昇格できません。

なぜ過半ではなく**全員**なのか。ドキュメントの説明が正確です。etcdメンバーはAZに均等配置されますが、Patroniノードにその強制はありません。分断されたネットワークの「負けた側」にPatroniの過半（リーダー含む）が、「勝った側」に少数がいる場合があり得ます。過半だけ確認するとリーダーは自分側の過半を見て書き込みを続けると決めますが、実際には少数側に新リーダーが立てるケースがあります。全員確認はこのケースまでふるい落とします。

`failsafe_mode`にはトレードオフがあります。

- **有効にする**：etcd障害中もリーダーが生きており全ノードのネットワークがつながっていれば書き込みが続きます。ただしDCSが落ちている間はフェイルオーバーも不可能で、1メンバーでも応答しなければ（ノード終了を含む）リーダーはDCS復旧まで降格されたままです。有効化の前に全メンバーを最新Patroniに上げる必要があります（ドキュメントの要件）。
- **無効にする**：DCS障害はそのまま書き込み停止です。etcdをPatroni専用に3台以上で置けば確率はほぼゼロだとPatroniドキュメントは言いますが、「DCSが死ねばDBも止まる」という依存を受け入れることになります。

5.0.0はetcd3認証エラー（パスワード期限切れ・証明書問題など）をDCS障害として扱い`failsafe_mode`が働くようにし、`patroni_failsafe_mode_enabled`・`patroni_failsafe_member`のPrometheusメトリクスを追加しました。`failsafe_mode`が有効で、この指標が0から1に変わったなら、いまDCS障害を回避している最中です。

### 4.5 Patroni 5.0.0のサイト認識モード（`site`）

複数サイト（AZ・リージョン）にまたがるクラスタで「自動フェイルオーバーは必要だが、できれば元のサイトに留めたい」ときに5.0.0のサイト認識モードを使います。全メンバーに`site`（または環境変数`PATRONI_SITE`）を同じ値で設定すると、Patroniはサイトを昇格・複製ソース選択・同期候補選択に反映します。

- **自動フェイルオーバー**：標準の健全性チェック（WAL位置、`nofailover`、`maximum_lag_on_failover`、watchdogなど）を通った候補のうち、最も進んだグループに**旧リーダーのサイト**のメンバーがいれば、他サイトのメンバーは競争を辞退しサイト内でフェイルオーバーします。いなければサイト間フェイルオーバーとして進みます。サイト優先は**WAL位置に勝てません**。別サイトのノードがより多くのWALを受けたなら、データ損失を減らすためそのノードが昇格します。サイトフィルタ後の同率候補では`failover_priority`を比べます。
- **複製ソース選択**：ブートストラップ・`patronictl reinit`のとき、同じサイトの`clonefrom`メンバーを優先し、なければ同じサイトのリーダー、それもなければクラスタ全体に広げます。
- **手動スイッチオーバー**：`patronictl switchover --site dc2`または`POST /switchover`の`"site"`フィールドで、指定サイトの任意の健全メンバーへ移せます。`--candidate`と`--site`は同時に使えず、リクエスト本文に`candidate`があれば`site`は無視されます。`patronictl failover --site`は対話プロンプトの候補を絞るだけで、failoverには依然として明示的な候補が必要です。同期モードでは同期スタンバイしか昇格できないので、指定サイトに同期スタンバイが必要です。
- **サイト間同期複製**：動的設定`synchronous_cross_site`で`any`（既定）/`local_only`/`remote_only`/`prefer_local`/`prefer_remote`/`balanced`を選びます。`local_only`は同一サイトのレプリカだけを同期確認に参加させるため、同一サイトにスタンバイがいなければ非同期に落ち、`synchronous_mode_strict`なら書き込みが止まります。`balanced`はサイトをラウンドロビンで選びますが、クォーラムモードで「確認が異なるサイトから来る」ことまでは保証しません。

ドキュメントには注意が明記されています。`site`は**全メンバーに設定するか、まったく設定しないか**のどちらかです。一部だけ設定すると、そのノードは他のメンバーの「同一サイト」と見なされず、昇格・複製ソース・同期候補から予測しにくい形で外れ、リーダーに`site`がなければ`synchronous_cross_site`は無視されます。また、5.0.0未満のノードが混ざっている間は`site`を使ってはいけず（5.0.0移行の警告）、`site`の変更にはPatroniの再起動が必要です。

### 4.6 スプリットブレインを疑ったら確認すること

| 確認 | 正常 | スプリットブレインの疑い |
|---|---|---|
| `patronictl list` | ちょうど1台が`Leader`（昇格中は`promoted`） | 2台がそれぞれリーダーだと思っている、または誰もリーダーでない |
| 各ノードの`SELECT pg_is_in_recovery()` | リーダーだけが`false` | 2台とも`false` |
| `etcdctl get --prefix /pg/pg-prod/leader` | キーが1つ、値は1ノード | キーがないのに2台が書き込みを受けている（リースなしで書き込み中） |
| 各ノードの`pg_stat_replication` | リーダーに送信者が見え、スタンバイにWAL受信あり | 2台のタイムライン番号が違う |
| watchdog有効化ログ | リーダーで有効化成功ログ | `mode: required`なのに有効化失敗ログ |
| `dmesg` | — | softdogによるリセット記録 |

疑わしいときの最初の一手は**2台のうち1台を書き込み経路から外すこと**です。HAProxyのバックエンドから外すか5432を遮断し、etcdでどちらがリーダーロックを持っているかを確認してから、もう片方を`pg_rewind`または再構築で戻します。

## 5. トラフィックルーティングと運用設定 — Patroni REST API、HAProxy、PgBouncer、Kubernetesプローブ

### 5.1 Patroni REST APIのヘルスチェックエンドポイント

Patroniは各ノードの8008ポート（設定値）でREST APIを開きます。HAProxy・Kubernetes・監視が「このノードは今どの役割を安全に受けられるか」を尋ねる窓口です。5.0.0ドキュメント基準で整理します。

| エンドポイント | 200を返す条件 | 用途 |
|---|---|---|
| `/`、`/primary`、`/read-write` | リーダーロックを持つprimaryとして稼働中 | 書き込みバックエンドのヘルスチェック |
| `/leader` | リーダーロックを持つ（primaryかstandby_leaderかは問わない） | ロック保有の確認 |
| `/standby-leader` | スタンバイクラスタのリーダー | 災害復旧サイト |
| `/replica` | 状態`running`、ロールreplica、`noloadbalance`タグなし | 読み取りバックエンドの基本チェック |
| `/replica?lag=1MB` | 上記 + リーダーとのラグが指定値未満 | 読み取りバックエンドのラグ制限 |
| `/read-only` | replicaまたはprimary | 読み取り専用トラフィック（昇格中も可） |
| `/sync`（`/synchronous`） | 同期スタンバイとして稼働中 | 同期スタンバイのみへルーティング |
| `/async`（`/asynchronous`） | 非同期スタンバイとして稼働中、`?lag=`対応 | 非同期読み取りバックエンド |
| `/quorum` | リーダーの`synchronous_standby_names`にクォーラムノードとして記載 | クォーラム同期候補 |
| `/readiness?lag=&mode=apply\|write` | リーダー、またはPGが稼働し複製中でラグが許容内 | Kubernetes `readinessProbe` |
| `/liveness` | HAループが正常（最終実行がprimaryは`ttl`、replicaは`2×ttl`以内） | Kubernetes `livenessProbe` |
| `/health` | PostgreSQLが稼働しているだけで200 | **ルーティング・livenessに使わない** |
| `/patroni` | ノード状態JSON（リーダー競争と同じ文書） | 監視・デバッグ |
| `/metrics` | Prometheus形式 | `patroni_failover_priority`（5.0）、`patroni_failsafe_*`、REST証明書の期限など |

ここで間違えやすい点が2つあります。

- **`/health`をHAProxyルーティングに使わない**：`/health`はPostgreSQLが動いているかだけを見ます。スタンバイも200、昇格直後でまだ復旧中のノードも、リーダーロックを持たないノードも200です。これを書き込みバックエンドに付けているとトラフィックがレプリカへ行き、書き込みはすべて`cannot execute INSERT in a read-only transaction`で失敗します。`/primary`（書き込み）と`/replica`（読み取り）を使います。
- **`/liveness`をルーティングに使わない、`/readiness`をlivenessに使わない**：`/liveness`はPatroniループが回っているかだけを見ます。PostgreSQLが止まっていてもループが回れば200のことがあります（その場合Patroniが再起動を試みます）。逆に`/readiness`はラグが大きいと503になり、これをlivenessにすると遅れたレプリカを再起動して悪化させます。

5.0.0は`/replica`・`/read-only`・`/sync`・`/async`・`/quorum`に`replication_state=<状態>`フィルタを追加しました。例えば`GET /replica?replication_state=streaming`は、ストリーミングが切れてアーカイブ復旧中（`in archive recovery`）のスタンバイをバックエンドから外します。`/readiness`の`lag`既定値は`maximum_lag_on_failover`、`mode`は`apply`（再生完了基準）で、`mode=write`はWALを受信しただけで200を返します。読み取りが書き込み直後の値を読む必要を満たすには`apply`のままが安全です。

### 5.2 HAProxy設定 — primaryとreplicaのバックエンド分離

Patroni公式の`haproxy.cfg`は`option httpchk`、`http-check expect status 200`、`default-server inter 3s fall 3 rise 2 on-marked-down shutdown-sessions`、`server ... check port 8008`を使います。そこにprimary/replica分離を加えた実務向けの例です。

```haproxy
global
    maxconn 1000

defaults
    log global
    mode tcp
    retries 2
    timeout client 30m
    timeout connect 4s
    timeout server 30m
    timeout check 5s

listen stats
    mode http
    bind *:7000
    stats enable
    stats uri /

# 書き込み：Patroni REST /primaryが200のノードのみ
listen postgres-primary
    bind *:5000
    option httpchk
    http-check send meth GET uri /primary ver HTTP/1.1 hdr Host localhost
    http-check expect status 200
    default-server inter 3s fall 3 rise 2 on-marked-down shutdown-sessions
    server pg-node-0 10.0.1.10:5432 maxconn 100 check port 8008
    server pg-node-1 10.0.1.11:5432 maxconn 100 check port 8008
    server pg-node-2 10.0.1.12:5432 maxconn 100 check port 8008

# 読み取り：/replica?lag=1MB、ストリーミング中のレプリカのみ
listen postgres-read
    bind *:5001
    option httpchk
    http-check send meth GET uri "/replica?lag=1MB&replication_state=streaming" ver HTTP/1.1 hdr Host localhost
    http-check expect status 200
    default-server inter 3s fall 3 rise 2 on-marked-down shutdown-sessions
    server pg-node-0 10.0.1.10:5432 maxconn 100 check port 8008
    server pg-node-1 10.0.1.11:5432 maxconn 100 check port 8008
    server pg-node-2 10.0.1.12:5432 maxconn 100 check port 8008
```

ポイントは次のとおりです。

- `on-marked-down shutdown-sessions`がないと、ヘルスチェックから外れたノードの**既存コネクションが生き残り**、降格したノードへクエリが続きます。Patroni公式例もこのオプションを必ず入れています。降格時にセッションを切って新リーダーへ再接続させます。
- ヘルスチェックは`check port 8008`で、PostgreSQLではなくPatroni RESTポートを見ます。HAProxyの`option pgsql-check`で5432を直接見ると「PostgreSQLが生きているか」しか分からず、「リーダーか」は分かりません。
- `timeout client`/`server` 30mはアイドルコネクション維持用です。トランザクションを開いたまま長時間置くワークロードなら長めに、そうでなければ`idle_client_timeout`とサーバ側の`statement_timeout`・`idle_in_transaction_session_timeout`で短くします（[タイムアウトの記事](/ja/posts/timeout-and-connection-pool-design/)）。
- チェック間隔`inter 3s fall 3 rise 2`は「約9秒連続失敗で外し、6秒成功で戻す」です。`ttl` 30秒・フェイルオーバー10〜20秒より短くなければ新リーダーへの切替が遅れます。
- 読み取りバックエンドにprimaryも含めたいなら`/read-only?lag=...`を使います。primaryでは`/read-only`はラグ0として計算されます。

### 5.3 PgBouncerと一緒に置くとき

経路はアプリ → PgBouncer → HAProxy → PostgreSQLでも、アプリ → HAProxy → ノードごとのPgBouncer → PostgreSQLでも構いません。大事なのは**ヘルスチェックがPgBouncerを通らない**ことです。HAProxyの`check port 8008`はPostgreSQLホストのPatroni RESTへ直接行くので、PgBouncerを前に置いてもルーティング判断は影響を受けません。PgBouncerをHAProxyの後ろに置くなら書き込み・読み取りプールを分け、`pool_mode = transaction`の制約（SET・セッションadvisory lock・`LISTEN`・PREPAREなど）を守ります。PgBouncer 1.26.2のCVE 10件と`max_prepared_statements`・`RECONNECT`・prepared statementの落とし穴は[読み書き分離の記事](/ja/posts/database-read-write-split-pgbouncer-design/)に整理してあります。

アプリ側では、PgJDBCのmulti-host URLの`targetServerType=primary`（書き込み）/`targetServerType=secondary`（読み取り）/`loadBalanceHosts=true`でHAProxyやDNSの障害を回避できます。ただしPgJDBC自身のホスト選択とHAProxyルーティングが重なると、フェイルオーバー中に古いコネクションを長く掴むことがあります。「入口はHAProxy1つ、アプリはHAProxyだけを見る」を基本にし、multi-hostはHAProxy自体が冗長なときだけ使います。

### 5.4 Kubernetesプローブ

Patroniドキュメントの既定例は8008ポートの`/readiness`と`/liveness`です。

```yaml
readinessProbe:
  httpGet:
    scheme: HTTP
    path: /readiness
    port: 8008
  initialDelaySeconds: 3
  periodSeconds: 10
  timeoutSeconds: 5
  successThreshold: 1
  failureThreshold: 3
livenessProbe:
  httpGet:
    scheme: HTTP
    path: /liveness
    port: 8008
  initialDelaySeconds: 3
  periodSeconds: 10
  timeoutSeconds: 5
  successThreshold: 1
  failureThreshold: 3
```

- `/readiness`は「リーダー、またはPGが稼働し複製中で`maximum_lag_on_failover`以内」のときだけ200です。新しいPodはリーダーに追いついて初めてReadyになり、PodDisruptionBudgetと組み合わせるとローリング再起動でリーダーを早く落とし過ぎません。遅れたレプリカが読み取りトラフィックを受けないようにもします。
- `/liveness`は`initialDelaySeconds: 3`・`periodSeconds: 10`・`failureThreshold: 3`なら約30秒で失敗し始め、`ttl` 30秒でリーダーキーが満了する時点と噛み合って、Patroniが死んだPodをkubeletが再起動します。
- プローブがPod内のPostgreSQLを再起動することと、Patroniの昇格・降格は別の動作です。liveness失敗でコンテナが再起動されると、`/dev/watchdog`（コンテナでは通常使えない）の代わりにKubernetesがフェンシングの役を担います。
- プローブ設定そのものやOOM・CPUスロットリング・PDBは[Kubernetesプローブとリソース制限](/ja/posts/k8s-probes-and-resources-design/)に整理しました。Patroniを直接運用せずCloudNativePGのようなオペレータを使う場合も、その中にPatroniが入っているので、この記事のタイミング・同期モード・failsafe・watchdogの考え方はそのまま当てはまります。バックアップ・PITRとCloudNativePG 1.31.0の変更は[PostgreSQLバックアップの記事](/ja/posts/postgresql-backup-pitr-dr-design/)にあります。

### 5.5 何を監視するか

| シグナル | どこで | なぜ |
|---|---|---|
| `patronictl list`のRole・State・Lag in MB | 1分周期のスクリプトまたはexporter | `promoted`に長く留まるノード、リーダー不在、ラグ急増 |
| `/primary`・`/replica`の応答コード | HAProxy stats、Blackbox exporter | ルーティング可能なノード数が想定と違う |
| `patronictl failover`イベント | Patroniログ、メトリクス | 頻繁なフェイルオーバー（ネットワーク・etcd遅延・watchdog） |
| etcd `etcd_server_leader_changes_seen_total`、`etcd_disk_wal_fsync_duration_seconds`、DBサイズ | etcd `/metrics` | etcdのリーダー変更・ディスク遅延がPatroni降格につながる |
| `patroni_failsafe_mode_enabled`、`patroni_failsafe_member`（5.0） | Patroni `/metrics` | DCS障害を回避中か |
| `patroni_restapi_certificate_expiry`（5.0） | Patroni `/metrics` | REST API TLS証明書の期限 |
| `pg_stat_replication`の`write_lag`・`flush_lag`・`replay_lag` | PostgreSQL | 同期モードのコミット遅延の原因 |
| `pg_replication_slots.wal_status`・`safe_wal_size` | PostgreSQL | スロットのWAL肥大でプライマリのディスクが埋まるか |
| watchdog有効化・リセットログ | `dmesg`、Patroniログ | watchdogが実際に有効か |

ラグと可用性目標は[SLO・アラート設計](/ja/posts/slo-alerting-burn-rate-alertmanager-design/)のバーンレートアラートにつなぎ、フェイルオーバー1回は記録しつつアラートは「5分以内に2回以上」のようにエラーバジェットの消費率で上げるのが良いです。フェイルオーバー中も読み取りの一貫性が保たれるかは、[負荷テスト設計](/ja/posts/load-testing-k6-gatling-design/)のようなシナリオで障害中にトラフィックを流して確認できます。

## 6. Patroni 5.0・etcd 3.7移行チェックリスト & 障害対応チェックリスト12項目

### 6.1 Patroni 4.x → 5.0.0の移行順序

リリースノートの警告がそのまま手順です。

1. **まず全メンバーを5.0.0へ上げる**。それまで`site`を設定せず、Citusを使うなら`citus.database`を`citus.databases`に置き換えない。旧バージョンのメンバーは`database`のないCitusセクションを拒否し、黙ってCitusを無効化してDCSキーまで変えます。
2. **ZooKeeperのX.509 ACLプリンシパルにコロンがあれば`x509:`を付ける**。付けないと最初のコロンより前がスキームとして解釈され、ZooKeeperがACLを拒否してznode作成が止まります。
3. **strict同期の動作確認**：`synchronous_mode_strict`から`*`フォールバックがなくなりました。スタンバイがすべて切れたときにコミットが遮断されるのは意図した動作です。`nosync`スタンバイや`pg_receivewal --synchronous`に頼って同期を満たしていた構成は、もう満たしません。`name: __patroni_strict_sync_replica_placeholder__`を使うノードは起動を拒否されます。
4. **PG 17+の論理スロット整理に注意**：移行後の最初のHAサイクルで、スタンバイの非アクティブ・非一時の論理スロットのうち`failover=true`・`synced=false`のものが自動削除されることがあります。アクティブなスロットは消しませんが、`ignore_slots`とpauseモードも無視します。CDC・論理複製スロットをスタンバイで直接管理していたなら移行前に確認します（[CDCの記事](/ja/posts/cdc-debezium-postgresql-production-design/)）。
5. **`promoted`表示**：昇格直後、`/cluster`と`patronictl list`は`leader`ではなく`promoted`を返します。ダッシュボードや自動化がRole文字列を解析しているなら、この値を追加します。
6. **`site`設定は再起動が必要**：移行完了後、全メンバーに`site`を入れてPatroniを再起動します。動的設定ではなくローカルYAML/環境変数なのでreloadでは反映されません。
7. **新しい動的設定の検討**：`primary_race_backoff`（既定0）、`synchronous_cross_site`（既定`any`）、`manage_synchronized_standby_slots`（既定false、`synchronous_mode` + `use_slots`が必要）、`postgresql.rewind`・`postgresql.basebackup`の`progress`オプション。
8. **ロール別設定**：`parameters_primary`・`pg_hba_replica`・`pg_hosts_standby_leader`のように`_primary`/`_replica`/`_standby_leader`接尾辞でロール別に上書きできます。`parameters`は項目ごとの上書き、`pg_hba`/`pg_ident`/`pg_hosts`は**全体置換**です。他の設定に付けた接尾辞は無視されます。
9. **failsafeメトリクス**：`patroni_failsafe_mode_enabled`・`patroni_failsafe_member`が追加されたので、アラートルールにつなぎます。
10. **Patroni 4.1.6/4.0.12（2026-12-14）のPG 19互換**：PG 19へ上げるなら最低このバージョンが必要です。`pg_hosts.conf`を`postgresql.pg_hosts`で管理し、PG 19の`CHECKPOINT (FLUSH_UNLOGGED)`・補助バックエンド処理・`pg_waldump`のLSN解析・`pg_stat_get_recovery()`によるスタンバイタイムライン検知が入っています。

### 6.2 etcd 3.7.5移行チェックリスト

1. 3ライン（3.7.5・3.6.18・3.5.37）すべてがRBAC `range_end`バイパスとrafthttpタイムアウトを修正しているので、使っているラインのリリースへローリング再起動で上げます。
2. etcd 3.7へ上げるなら**v2 API削除**を確認します。`etcdctl v2`コマンド、v2 discovery、v2クライアントを使うスクリプトがないか見ます。Patroniは`etcd3`セクションで済みます。
3. Patroniがetcdの専用アカウントを`username`/`password`で使っているなら、RBACパッチ前はそのアカウントのキー範囲が実質的なセキュリティ境界ではなかった可能性があるので、etcdの監査ログとアクセス範囲を点検します。
4. メンバーごとに`etcdctl endpoint health`・`endpoint status`を確認し、`etcd_server_leader_changes_seen_total`・WAL fsync遅延を移行前後で比べます。
5. etcdデータディレクトリのスナップショットを先に取ります（`etcdctl snapshot save`）。Patroniクラスタはスナップショットなしでも作り直せますが、移行失敗時の復旧が遅くなります。
6. Patroniのetcd3 TLS設定をカスタマイズしているなら、5.0.0の`verify`・`verify_hostname`が従来の動作（クライアント既定値）を保つか確認し、必要なら明示的に設定します。
7. etcdメンバーを移したり再構築したりするときは、etcdクォーラムを一気に崩さずリースを保ち、Patroniが降格しないようにします。

### 6.3 PostgreSQL 19へ上げるときに合わせて見ること

- **データチェックサム**：PostgreSQL 18から`initdb`の既定はチェックサムONです。`pg_upgrade`はクラスタ間のチェックサム設定が一致している必要があるので、17以前でチェックサムなしで作ったクラスタを18/19へ上げるときは、`pg_upgrade`前に`pg_checksums --enable`（オフライン）するか、`--no-data-checksums`で新クラスタを作る選択が必要です。チェックサムがあれば`pg_rewind`が使え、HAの再参加にも有利です。
- **Patroni 4.1.6以上**：PG 19のGUC検証、`pg_hosts.conf`管理、`pg_stat_get_recovery()`タイムライン検知が入ったバージョンでなければPG 19で安全に動きません。
- **移行前のバックアップ**：論理スロット・物理スロット・復旧地点は[PostgreSQLバックアップ・PITRの記事](/ja/posts/postgresql-backup-pitr-dr-design/)の手順で事前に検証し、`pg_upgrade`はスタンバイと一緒に上げる順序を文書化します。
- **スキーマ変更のロック**：移行とは別に、HA中でも`ALTER TABLE`は[無停止スキーマ移行](/ja/posts/zero-downtime-schema-migration/)のルールを守り、リーダー交代と重なってもロック待ちが長引かないようにします。

### 6.4 症状別の障害対応

| 症状 | 原因の候補 | 対応 |
|---|---|---|
| 書き込みが急に止まり`INSERT`が待つ | `synchronous_mode_strict`で同期スタンバイなし、`synchronous_cross_site`フィルタ、スタンバイの`nosync` | `patronictl list`・`/sync`確認、`synchronous_standby_names`がplaceholderか、スタンバイのストリーミング・タグ確認 |
| `patronictl list`にリーダーがいない | etcdクォーラム喪失、`failsafe_mode`でリーダーが降格、リース更新失敗 | etcd `endpoint health`、リーダーログのretry・failsafeメッセージ、ネットワーク確認 |
| 昇格直後、Roleが`promoted`のまま | PostgreSQLの昇格失敗・復旧遅延、`restore_command`待ち | 新リーダーのPostgreSQLログ、`pg_is_in_recovery()`、同期スタンバイ不足 |
| 旧リーダーが復帰できない | `pg_rewind`条件未達（チェックサム・`wal_log_hints`なし）、必要なWALなし | Patroni `DEBUG`ログのrewind不可理由、`pg_rewind -c`または`pg_basebackup`再構築 |
| `requested timeline ... is not in the WAL archive` | ターゲットのタイムライン履歴が途切れている | アーカイブからWAL復元、または再構築 |
| レプリカの遅延が続く | ネットワーク・ディスク・`max_wal_senders`飽和、`hot_standby_feedback`による肥大 | `pg_stat_replication`のlag、`pg_stat_activity`のrecovery conflict、[VACUUMの記事](/ja/posts/postgresql-vacuum-autovacuum-tuning/) |
| フェイルオーバーが繰り返される | etcd遅延、watchdog誤動作、`loop_wait`・`ttl`の不均衡、ネットワーク揺らぎ | etcd指標、Patroniログ、`loop_wait + 2 × retry_timeout ≤ ttl`再確認 |
| 書き込みルーティングがレプリカへ行く | HAProxyが`/health`を使用、`check port`未設定 | `/primary`に変更、`check port 8008`、`on-marked-down shutdown-sessions`確認 |
| failsafeがずっと有効 | etcd障害、または1メンバーのREST断絶 | etcd復旧、8008のファイアウォール・REST `connect_address`確認 |
| watchdogリセットが多い | `safety_margin: -1`・短い`ttl`・長い`loop_wait`、ホスト過負荷 | 時間予算を再計算、`soft_noboot=1`でテスト後に調整 |

### 6.5 実務チェックリスト12項目

1. PostgreSQLは最低3台、Patroni 3個、etcdは3台以上の奇数を別々の障害ドメインに配置した。
2. `ttl`・`loop_wait`・`retry_timeout`が`loop_wait + 2 × retry_timeout ≤ ttl`を満たす（既定10 + 20 ≤ 30）。
3. RPO要件に合わせて`synchronous_mode`（`on`/`quorum`）と`synchronous_node_count`を決め、「スタンバイ0台で書き込みを止めるか」（`synchronous_mode_strict`）を明示的に決めた。
4. Patroni 5.0.0でstrictモードのセンチネル`__patroni_strict_sync_replica_placeholder__`をノード名に使っておらず、`nosync`・外部レシーバーに頼る同期構成がないことを確認した。
5. `use_pg_rewind: true`で、全クラスタがデータチェックサム（PG 18+ `initdb`既定）または`wal_log_hints = on`を持つ。
6. watchdogを`mode: required`・`/dev/watchdog`・`safety_margin`で有効にし、`softdog`の有効化と`ttl`予算（`ttl - safety_margin - loop_wait`）を検証した。
7. `failsafe_mode`を有効にするか決め、有効なら全メンバーのPatroniを5.0へ上げ、`/failsafe`・`patroni_failsafe_*`メトリクスを監視している。
8. サイト認識の`site`は全メンバーに同じ値で設定した（または一切設定していない）。`synchronous_cross_site`のフォールバック・strict動作を理解している。
9. HAProxyは`/primary`（書き込み）と`/replica?lag=...&replication_state=streaming`（読み取り）を使い、`check port 8008`・`on-marked-down shutdown-sessions`を入れている。`/health`はルーティングに使わない。
10. Kubernetes環境なら`/readiness`・`/liveness`プローブとPDBを設定し、`promoted`ロールと`ttl`に対する`failureThreshold`を検討した。
11. etcdは3.7.5/3.6.18/3.5.37以上へ上げてRBAC `range_end`バイパスとrafthttpタイムアウト修正を反映し、v2 API削除を確認した。
12. `patronictl list`・`/metrics`・etcd指標・watchdogログをつなぐ監視と、症状別対応表（6.4節）をオンコール文書に入れた。

### 6.6 まとめ

PostgreSQL HAは「レプリカを2台立てる」ことではなく、**合意された1つのリーダー、それが落ちたときの昇格順序、そして旧リーダーが書き続けないための時間予算**を設計することです。Patroni 5.0.0はstrict同期の`*`フォールバックをセンチネルに置き換え、サイト認識の昇格と`manage_synchronized_standby_slots`を加え、マルチサイト・CDCが混在するクラスタを扱いやすくしました。etcd 3.7.5はPatroni DCSを狙い得るRBAC範囲バイパスを閉じました。だから順序はいつも同じです — **タイミングの不等式 → 複製・同期モード → etcdとリーダーロック → watchdog・failsafe → ルーティング・プローブ → 移行・障害対応表**。

[PostgreSQL 19](/ja/posts/postgresql-19/)の新機能、[バックアップ・PITR](/ja/posts/postgresql-backup-pitr-dr-design/)の復旧訓練、[読み書き分離とPgBouncer](/ja/posts/database-read-write-split-pgbouncer-design/)の複製遅延処理、[CDC・Debezium](/ja/posts/cdc-debezium-postgresql-production-design/)のスロットフェイルオーバー、[分散ロック](/ja/posts/distributed-lock-design/)のetcd revision・フェンシングの考え方と合わせれば、障害時にも「どのノードが本当のリーダーだったか」をデータで説明できるクラスタになります。
