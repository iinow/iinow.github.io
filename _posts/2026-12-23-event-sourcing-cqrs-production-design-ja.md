---
layout: post
title: "Event Sourcing と CQRS 実践設計 — イベントストア、ギャップ対策、プロジェクション、スキーマ移行"
summary: "KurrentDB 26.2・Axon 5.4・Marten 10 を基準に、PostgreSQL イベントストアと楽観的並行性、シーケンスギャップと High-Water Mark、プロジェクション再構築、アップキャストと GDPR 対応まで整理します。"
image: /img/og/event-sourcing-cqrs-production-design-ja.png
image_alt: "Event Sourcing と CQRS 実践設計 — イベントストア、ギャップ対策、プロジェクション、スキーマ移行"
category: 開発
lang: ja
ref: event-sourcing-cqrs-production-design
permalink: /ja/posts/event-sourcing-cqrs-production-design/
---

<dl class="facts">
  <div><dt>KurrentDB</dt><dd class="long">26.2.3</dd></div>
  <div><dt>Axon</dt><dd class="long">5.4.3</dd></div>
  <div><dt>同時性</dt><dd class="long">UNIQUE</dd></div>
  <div><dt>チェックポイント</dt><dd class="long">HWM</dd></div>
</dl>

Event Sourcing は現在の状態だけを保存せず、**状態を変えた事実（イベント）を順番どおりすべて保存**する設計です。状態は必要なときにイベントを最初から適用（fold）して作り直し、照会用のビューはプロジェクションという別の読み取りモデルが担当します。書き込みモデルと読み取りモデルを分けるこの構造が CQRS です。「何が、なぜそうなったか」をデータとして残せるのが最大の利点で、その分だけイベントストア、プロジェクション、スキーマ進化という運用コストが付いてきます。

2026 年 12 月時点のツールは三つの系統に分かれます。専用イベントストアの **KurrentDB**（旧 EventStoreDB）は `26.2.3`（2026-10-19）が最新で、`26.2`（2026-09-30）でライセンスモデルを変え、**単一ノードでは有償機能まで無料**になりました。Java 陣営の **Axon Framework** は `5.4.3`（2026-12-08）、.NET 陣営の **Marten** は PostgreSQL をイベントストアに使いつつ `10.6.0`（2026-12-22）まで来ています。PostgreSQL のテーブルの上に直接実装する選択肢も依然として最も一般的で、ギャップ問題のような罠を自分で扱うことになります。

この記事は、本番に載せる前に決めておくべき設計を六つの観点で扱います。

1. Event Sourcing と CQRS が向く場所・向かない場所、2026 年のツール生態系
2. PostgreSQL イベントストアのスキーマと楽観的並行性
3. シーケンスギャップ問題と High-Water Mark チェックポイント
4. スナップショット、プロジェクション、ブルーグリーン再構築
5. イベントスキーマの進化（Upcasting）と GDPR・個人情報対応
6. 実務導入チェックリストと関連記事

## 1. Event Sourcing と CQRS が向く場所・向かない場所

### 1.1 イベントが状態の源泉である

CRUD システムでは `orders` テーブルの一行が、この瞬間の注文状態です。Event Sourcing ではその行をやめ、`OrderPlaced`・`OrderLineAdded`・`OrderShipped` のようなイベントを append-only のログに積みます。注文の現在状態は、そのストリームのイベントを順に適用した結果であり、どこかに「正本」として別に保存されません。

書き込み要求は、集約（アグリゲート）がイベントから現在状態を復元し、新しいイベントを作ってストアに追加する形で処理されます。このとき「読んだバージョンがそのままのときだけ書け」という楽観的並行性の検査が同時に行われる必要があり、保存したイベントは更新も削除もしないのが原則です。誤った事実があれば、訂正イベントを新しく追加します。

読み取りはプロジェクションがイベントを消費し、必要な形のテーブル（一覧、集計、検索インデックス）へ書き込み直します。同じイベントログから複数の読み取りモデルを作れ、新しい要件が生まれたら最初から計算し直せます。書き込みモデルは一貫性を守ることだけに、読み取りモデルは照会性能だけに集中できるのが CQRS の分離効果です。

```mermaid
flowchart TB
  C["書き込み要求<br/>Command"] --> A["集約<br/>状態 = イベントの fold"]
  A --> V{"期待バージョン<br/>一致?"}
  V -->|"はい"| ES[("イベントストア<br/>append-only")]
  V -->|"いいえ"| R["409 Conflict<br/>再読込して再試行"]
  ES --> P["プロジェクション<br/>冪等消費 · チェックポイント"]
  ES --> S["スナップショット<br/>N 件ごとに保存"]
  S --> A
  P --> RM[("読み取りモデル<br/>照会用テーブル")]
  Q["読み取り要求<br/>Query"] --> RM
```

### 1.2 CRUD、Transactional Outbox、複式簿記台帳との比較

Event Sourcing を導入するか迷うなら、まず既存のパターンで足りるかを確認します。四つのアプローチは目的が重なりますが、何が正本かが違います。

| アプローチ | 保存するもの | 読み取り | 向く場所 | コスト・限界 |
|---|---|---|---|---|
| CRUD | 現在状態を一組 | ドメインテーブルを直接 | 単純なマスタデータ、強い即時一貫性 | 履歴・監査は別テーブル、変更理由は消える |
| Transactional Outbox | 現在状態 + 発行するメッセージ | ドメインテーブル | 既存システムから外部連携イベントを安全に発行 | 状態の正本は依然テーブル、過去状態の再構成は不可 |
| 複式簿記台帳 | 借方・貸方の仕訳（append） | 残高ビュー・台帳 | 金額の整合性と監査が核心の決済・精算 | 金額・勘定モデルに特化、全ドメインには過剰 |
| Event Sourcing + CQRS | すべての状態変化イベント | プロジェクションの読み取りモデル | 複雑なドメイン、完全な履歴、再処理・複数読み取りモデル | スキーマ進化、プロジェクション運用、再構築コスト |

- **履歴を残したいだけなら** Outbox か CDC で足ります。Outbox の安全な発行・ポーリング・掃除は [Transactional Outbox パターンの実務設計](/ja/posts/transactional-outbox-pattern/)で、データベースの変更そのものをイベントとして流す方法は [CDC・Debezium と PostgreSQL 論理レプリケーションの実務設計](/ja/posts/cdc-debezium-postgresql-production-design/)で扱っています。
- **お金の整合性だけが目的なら**複式簿記台帳のほうが直接的です。スキーマ・ロック順序・三者照合は [複式簿記台帳と決済精算の実務設計](/ja/posts/double-entry-ledger-payment-design/)にまとめました。
- **状態そのものをイベントから再構成し、過去時点で計算し直し、複数の読み取りモデルを派生させる必要があるなら** Event Sourcing が向いています。

### 1.3 向く場所と向かない場所

Event Sourcing がうまく機能する条件は次のとおりです。

- **監査と説明可能性が要件**：規制産業、精算、在庫、予約のように「誰が、いつ、なぜ」を事後に再現する必要があるドメイン
- **タイムトラベルと再処理**：バグのあるプロジェクションを直し、イベントを最初から適用し直す作業が実際に起きるドメイン
- **読み取りモデルが複数ある、または頻繁に変わる**：一覧・集計・検索・ダッシュボードを同じログから派生
- **外部システムへ事実を伝える**：コマンドの結果をイベントとして残し、他のサービスが消費

逆に、次の状況ではコストが利得を上回りやすくなります。

- **単純な CRUD のマスタデータ**：履歴要件がなく、テーブル一つで足りるところ
- **強い即時一貫性が本質**：書いた直後に同じトランザクションで読む複雑な照会（こうした要件は局所的にだけ認め、残りはプロジェクションで解くべきです）
- **運用の準備がないチーム**：ギャップ、プロジェクション遅延、再構築、スキーマ進化を扱う道具と人がいなければ CRUD + Outbox のほうが良いです
- **個人情報がイベントに自然に混ざるドメイン**で、削除要求が強い場合（5 章を参照）
- **イベント量と保存コストが大きく、保持期間が短い場合**：append-only ログは消しにくく、保持方針を先に設計する必要があります

### 1.4 2026 年 12 月の実装選択肢

| 選択肢 | ストア | 最新バージョン | この記事で重要な点 |
|---|---|---|---|
| 直接実装 | PostgreSQL | PG 18・19 | 制御は最大。ギャップ・チェックポイント・アップキャスト・再構築を自前で設計 |
| KurrentDB | 専用イベントストア | `26.2.3`（2026-10-19）、LTS `26.0` | 26.2 から単一ノードは有償機能まで無料、複数ノードは Enterprise |
| Axon Framework | JPA・JDBC・PostgreSQL・Axon Server | `5.4.3`（2026-12-08） | 5.4 で Saga・Deadline をレガシーモジュールとして復活、5.4.3 でスナップショット変換 |
| Marten | PostgreSQL | `10.6.0`（2026-12-22）、`9.64.2` 保守 | 非同期プロジェクションと High-Water Mark 検出をライブラリが提供 |

**KurrentDB 26.x**：`26.2`（2026-09-30）は短期サポート（STS）リリースで、ライセンスが単純になりました。単一ノードならコネクタ、Arrow Flight SQL、OAuth・LDAP、ポリシーベース認可、OpenTelemetry、自動スカベンジまでライセンスキーなしで使えます。一方で **複数ノードのデプロイ（クラスタ・読み取り専用レプリカ）、アーカイブ、保存時暗号化は Enterprise ライセンス**が必要です。新しく入った **Kontrol Plane** はリーダー選出を担う任意の Raft ベース層で、既定ではオフで、既存の選出方式がそのまま既定です。ユーザー定義インデックスが複数フィールドを持てるようになり、Web UI が一つに統合され、persistent subscription の parked メッセージを捨てる truncate API、トランスポート保護だけを切る `DisableTls` オプション、最大チャンク 60 万個（約 150TB）も加わりました。アップグレード時の注意は **transient projection が削除され、SQL ベースのインデックス照会に置き換わった**ことです。パッチでは `26.2.2`（2026-10-07）が gRPC ストリーミングのメモリリークを直し、購読が追いつけなくなったときの `FellBehind` 通知をオプトインで受け取れるようにし、`26.2.3`（2026-10-19）は購読終了ログを整理しました。`26.1`（2026-05-04）で入った実験的な **Projections V2** はパーティション並列処理と原子的チェックポイントを提供しますが、チェックポイント・状態形式が V1 と互換ではありません（4 章を参照）。

**Axon Framework 5.4**：`5.4.0`（2026-10-12）は 5.x で外した Saga と Deadline を Axoniq の `axoniq-legacy` モジュールとして復活させ、Spring Boot 互換性マトリクスも追加しました（5.0.3+ は Boot 3・4、4.13 は Boot 2・3・4 をサポート）。`5.4.2`（2026-11-16）では Spring Cloud Connector の Spring Boot 4 サンプルと、スナップショット後のソーシングで JPA イベントストレージエンジンの Consistency Marker 位置がずれる問題（`#5256`）の修正が入りました。`5.4.3`（2026-12-08）はスナップショットストアが例外を投げてもソーシングが失敗しないようにし（`#5363`）、名前と許容バージョンでスナップショットを探す修正を含みます。同じ日、Axoniq Framework 5.4.3 には既存スナップショットを新形式へ移す **Snapshot Transformation** が入りました。

**Marten**：PostgreSQL ベースの .NET イベントストアで、非同期プロジェクションデーモンと High-Water Mark 検出をライブラリが管理します。`10.6.0`（2026-12-22）が最新、`9.64.2` が 9.x 保守ラインです。この記事の 3 章は、2026 年 7 月に Marten が公開した High-Water Mark 検出のハードニング（V9.16.1、PR #4977）の内容を、PostgreSQL の直接実装に応用できるよう解説します。

## 2. PostgreSQL イベントストアのスキーマと楽観的並行性

### 2.1 最小スキーマ — streams と events

イベントストアの要は二つのテーブルです。`streams` はストリーム単位の現在バージョンと種類を、`events` は実際のイベントを持ちます。

```sql
CREATE TABLE streams (
  stream_id   uuid PRIMARY KEY,
  stream_type text   NOT NULL,
  version     bigint NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE events (
  global_position bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  stream_id       uuid   NOT NULL REFERENCES streams(stream_id),
  sequence_number bigint NOT NULL,                 -- ストリーム内の 1 始まりの番号
  event_type      text   NOT NULL,                 -- 'OrderPlaced' のような過去形の名前
  schema_version  integer NOT NULL DEFAULT 1,      -- アップキャストの基準バージョン
  payload         jsonb  NOT NULL,
  metadata        jsonb  NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key text,                            -- 任意: 重複コマンドの防御
  txid            xid8   NOT NULL DEFAULT pg_current_xact_id(),
  recorded_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT events_stream_seq_unique UNIQUE (stream_id, sequence_number)
);

CREATE UNIQUE INDEX events_idempotency_unique
  ON events (stream_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX events_type_position_idx ON events (event_type, global_position);
```

設計のポイントは次のとおりです。

- **`(stream_id, sequence_number)` の UNIQUE 制約**が、楽観的並行性をデータベースが強制する最後の防波堤です。同じストリームに同じ番号を二度入れられません。
- **`global_position` は便宜上の全体順序**です。`IDENTITY` でも `BIGSERIAL` でもシーケンスから番号を受け取るので、トランザクションがコミットする前に番号が確定し、コミット順とずれることがあります。3 章のギャップ問題はここから生まれます。
- **`payload` は JSONB** にしますが、イベント名と `schema_version` は列として外に出します。インデックスとアップキャスト連鎖がこの二つの値で動くからです。
- **`txid`（xid8）**は、後で「このイベントを書いたトランザクションはもう終わったか」を MVCC 情報から判定するのに使います。
- **`metadata`** には相関 ID、ユーザー ID、トレース ID など、イベント本文と別の文脈を入れます。個人情報は入れません。

### 2.2 append SQL と楽観的並行性

ストリームのバージョン検査とイベント挿入は一文で処理できます。期待バージョンが一致したときだけ `streams.version` を上げ、そのバージョンをそのまま `sequence_number` に使います。

```sql
-- $1 stream_id, $2 stream_type, $3 expected_version, $4 event_type,
-- $5 schema_version, $6 payload, $7 metadata, $8 idempotency_key
WITH appended AS (
  INSERT INTO streams (stream_id, stream_type, version)
  VALUES ($1, $2, 1)
  ON CONFLICT (stream_id) DO UPDATE
    SET version = streams.version + 1
    WHERE streams.version = $3
  RETURNING version
)
INSERT INTO events (stream_id, sequence_number, event_type, schema_version,
                    payload, metadata, idempotency_key)
SELECT $1, version, $4, $5, $6::jsonb, $7::jsonb, $8
FROM appended;
```

新しいストリームなら `expected_version = 0` で送ります。別の書き手が先に同じストリームへコミットしていれば、`ON CONFLICT ... WHERE streams.version = $3` はどの行も更新できず、CTE `appended` が空になってイベントも 0 件しか入りません。アプリケーションは 0 rows affected を見て `409 Conflict` を返すか、ストリームを読み直してコマンドを再適用します。

**全体の advisory lock で append を直列化しないでください。** ストリームごとに独立して書けば、別のストリームへの append は競合なく並行に進みます。Marten の High-Water Mark の記事も、全体 advisory lock 方式がアプリケーションの性能を台無しにすると指摘しています。

```mermaid
sequenceDiagram
  participant W1 as 書き手 A
  participant W2 as 書き手 B
  participant DB as PostgreSQL
  W1->>DB: ストリーム読込 · version 7
  W2->>DB: ストリーム読込 · version 7
  W1->>DB: UPDATE streams SET version = 8 WHERE version = 7
  DB-->>W1: 1 行更新 · INSERT seq 8
  W1->>DB: COMMIT
  W2->>DB: UPDATE streams SET version = 8 WHERE version = 7
  DB-->>W2: 0 行更新 · 期待バージョン不一致
  W2->>DB: ROLLBACK 後に再読込 · 再試行
```

複数イベントを一度に append するときは、期待バージョンと件数から番号を先に計算し、`UNIQUE (stream_id, sequence_number)` に重複を拒否させます。トランザクションの外へ出る副作用（メール、メッセージ発行）は、[Transactional Outbox パターンの実務設計](/ja/posts/transactional-outbox-pattern/)のように同じトランザクションで outbox 行を残して処理します。

### 2.3 冪等キー — 再試行がイベントを二重に作らないように

ネットワークタイムアウトでクライアントが同じコマンドを送り直すことはよくあります。そのときイベントを二度 append すると、ストリームに重複した事実が生まれます。`idempotency_key` に部分ユニークインデックスを置けば、データベースが一度だけ受け付けます。

```sql
-- 同じキーで来たイベントが既にあれば何もしない
INSERT INTO events (stream_id, sequence_number, event_type, schema_version,
                    payload, metadata, idempotency_key)
VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)
ON CONFLICT (stream_id, idempotency_key) WHERE idempotency_key IS NOT NULL
DO NOTHING
RETURNING global_position;
```

0 件が返ったら、同じキーの既存イベントを読んでその結果を返します。`ON CONFLICT DO NOTHING` はユニーク違反を例外にしないのでトランザクションを続けられますが、前の CTE で `streams.version` をすでに上げているなら、その更新も一緒にロールバックする必要があります。ですから実際の実装では、2.2 の append 文全体をセーブポイントや別トランザクションに置き、ユニーク違反（SQLSTATE `23505`）を捕まえて既存イベントを照会するほうが単純です。キーの範囲・保持期間・指紋比較といった一般原則は [API 冪等キーの実務設計](/ja/posts/idempotency-key-design/)と同じです。

### 2.4 インデックスとパーティショニング

- **ストリーム読み取り**は `UNIQUE (stream_id, sequence_number)` がそのままカバーします。`WHERE stream_id = $1 ORDER BY sequence_number` がインデックス順で返ります。
- **種別ごとの購読**が必要なら `(event_type, global_position)` インデックスを置きます。すべてのイベントを順に読むプロジェクションは PK（`global_position`）をたどります。
- **インデックスは最小限**にします。append-only テーブルでも、すべてのインデックスが INSERT コストと VACUUM 負担を増やします。インデックス設計の原則は [PostgreSQL インデックス設計の実務](/ja/posts/postgresql-index-design/)、VACUUM・Bloat は [PostgreSQL の VACUUM と Autovacuum 設計](/ja/posts/postgresql-vacuum-autovacuum-tuning/)でさらに扱います。
- **保持期間のあるイベント**は `recorded_at` 基準の RANGE パーティショニングを検討します。ただしイベントログを本当に消してよいかは 5 章の GDPR・保持方針と合わせて決めます。パーティション運用は [PostgreSQL パーティショニングとデータ保持の実務設計](/ja/posts/postgresql-partitioning-retention-design/)を参照してください。
- **イベント ID は自然キーではなく代理キー**を使います。外部に出す識別子が必要なら、[分散 ID 生成の実務設計](/ja/posts/distributed-id-uuidv7-tsid-snowflake-design/)の UUID v7・TSID のように時間順に並ぶ値を使います。

## 3. シーケンスギャップ問題と High-Water Mark チェックポイント

### 3.1 なぜギャップが生じるのか

シーケンス（`IDENTITY`、`BIGSERIAL`）は**トランザクションとは無関係に**番号を配ります。そのため全体順序番号の `global_position` には穴ができます。

1. **コミット順の逆転**：トランザクション A が 1000 を受け取ってまだコミットしておらず、トランザクション B が 1001 を受け取って先にコミットします。この瞬間、コミット済みイベントは `…999, 1001, 1002` で、1000 は空に見えます。
2. **ロールバック**：1000 を受け取ったトランザクションがロールバックすると、1000 は永久に空きます。
3. **長いトランザクション**：コミットに数秒かかるトランザクションが遅いコミットを生みます。

ストリーム内の `sequence_number` は `streams.version` から出るので、こうしたギャップはありません。ギャップは**複数ストリームを全体順で読むプロジェクション・購読者**にだけ問題になります。

### 3.2 High-Water Mark を越えて飛ばす事故

プロジェクションは `checkpoints(projection_name, last_position)` にどこまで処理したかを保存します。プロジェクターが `last_position = 999` から次のイベントを読むとき 1001、1002 だけが見えたら、二つの選択があります。

- 1000 がまだコミットされていないので **999 で待つ**（正しい動作）。
- 「1000 はロールバックされただろう」と **1001、1002 を処理してチェックポイントを 1002 に上げる**（事故）。

二つ目を選ぶと、後で 1000 がコミットされてもチェックポイントの下へ落ちていて永遠にプロジェクションされません。イベントはイベントストアに確かにあるのに読み取りモデルにだけ欠ける、静かなデータ消失です。**High-Water Mark（HWM）**は「コミット済みで穴のない連続区間の最後の位置」で、プロジェクションは HWM までしか進んではいけません。

実際の事例があります。Marten は 2026 年 7 月の記事「Never Skip an Event」で、自社の High-Water Mark 検出器が **READ COMMITTED では文ごとにスナップショットが変わるため**、コミット中のトランザクションの番号を飛ばしていた問題を公開しました。先頭ギャップ確認、内部ギャップ確認、`max()` フォールバックを一度に実行したところ、途中でコミットが割り込み、三つの文が別々の時点を見て判断した結果です。修正は検出器を**一文 = 一スナップショット**にすること（V9.16.1、PR #4977）で、飛ばす判断も壁時計の推測ではなくトランザクションの生存証拠を見る `GapLivenessProbe` に置き換わりました。

```mermaid
sequenceDiagram
  participant TA as トランザクション A
  participant TB as トランザクション B
  participant DB as events
  participant P as プロジェクター
  TA->>DB: INSERT 1000 · 未コミット
  TB->>DB: INSERT 1001 · 1002
  TB-->>DB: COMMIT
  P->>DB: High-Water Mark を計算
  DB-->>P: 確定地点 999 · 1000 は未確定
  Note over P: 1000 がコミットするまで 999 で待機
  TA-->>DB: COMMIT
  P->>DB: 再計算
  DB-->>P: 確定地点 1002
  P->>DB: 1000 から 1002 まで順に処理
```

### 3.3 ギャップ戦略の比較

| 戦略 | 動作 | 利点 | リスク |
|---|---|---|---|
| 壁時計タイムアウト飛ばし | ギャップが N 秒空いたら飛ばす | 実装が簡単 | 遅いコミットをロールバックと誤認してイベントを失う。閾値が短いほど頻発 |
| settle-then-process / txid low-watermark | `txid < xmin` の行の最大位置まで進む | 推測なし。終了したトランザクションのロールバック穴は安全に通れる | 長く開いたトランザクション（読み取り含む）が xmin を掴んで停滞 |
| トランザクション生存証拠（Marten GapLivenessProbe） | `pg_locks`・`pg_stat_activity`・`pg_snapshot_xip` でギャップを埋め得るトランザクションが生きているか確認し、死んだギャップだけ飛ばす | 安全で、ロールバック穴からも解放される | 実装の複雑さ、観測・ログが必要 |
| 全体 advisory lock で直列 append | ギャップ自体が生じない | 単純 | 書き込みが直列化され、拡張できない |
| ストリーム単位の順序だけ保証 | ストリームごとのバージョンでプロジェクション | 全体順が不要なら最も単純 | ストリーム間の順序が要るプロジェクションには不向き |

ここで `xmin` はスナップショットの `pg_snapshot_xmin(pg_current_snapshot())` の値です。式全体とクエリは 3.4 節にあります。

### 3.4 PostgreSQL で HWM を計算する

最も単純な HWM は「`last_position + 1` からコミット済みイベントが連続して続く最後の位置」です。`lag` ウィンドウ関数で最初のギャップを一文の中で見つければ、単一スナップショットで一貫した判断ができます。

```sql
WITH cp AS (
  SELECT last_position FROM projection_checkpoints WHERE projection_name = $1
),
batch AS (
  SELECT e.global_position,
         lag(e.global_position, 1, (SELECT last_position FROM cp))
           OVER (ORDER BY e.global_position) AS prev_position
  FROM events e
  WHERE e.global_position > (SELECT last_position FROM cp)
  ORDER BY e.global_position
  LIMIT 1000
)
SELECT COALESCE(
  (SELECT prev_position FROM batch
    WHERE global_position > prev_position + 1
    LIMIT 1),
  (SELECT max(global_position) FROM batch),
  (SELECT last_position FROM cp)
) AS high_water_mark;
```

最初のギャップに当たると、その直前の確定位置（`prev_position`）で止まり、ギャップがなければ今回読んだ範囲の末尾まで進みます。この計算は次のポーリングでもやり直すので、遅いトランザクションがコミットすれば HWM は自然に上がっていきます。

**ロールバックでできた永久の穴**は、この計算だけでは通れません。そこで `txid` ベースの low-watermark が役立ちます。

```sql
-- xmin より小さい txid の行は、コミット済みかロールバックで消えたトランザクションのもの
SELECT COALESCE(max(global_position), 0) AS settled_position
FROM events
WHERE txid < pg_snapshot_xmin(pg_current_snapshot());
```

`pg_snapshot_xmin` はまだ進行中のトランザクションのうち最小の xid です。それより小さい `txid` を持つ行はすでに結末のついたトランザクションのものなので、コミット済みの行は可視で、ロールバックされた番号は永久に空いています。だからこの値までは安全に進めます。代わりに `idle_in_transaction_session_timeout` を短く掛け、**書き込みをしない長く開いたトランザクション**が xmin を掴まないようにします（例：30 秒〜1 分、バッチ・レポート用セッションは分離）。

Marten の `GapLivenessProbe` はもう一段進みます。ギャップを最初に見た時点を基準に、`pg_locks`（イベントテーブル系列に取られた RowExclusiveLock）、`pg_stat_activity`（観測時点より前に始まった開いたトランザクション）、`pg_snapshot_xip`（観測時点のスナップショット xmax 未満の進行中の書き込み xid）を確認し、**生きている可能性の証拠が一つでもあれば待ち、死んでいると証明されたギャップだけ**を飛ばします。飛ばす範囲もギャップを初めて見た時点の予約上限（reserved ceiling）を越えないようにし、すべての飛ばしを `Warning` ログに残します。既定は `ProjectionOptions.UseTransactionEvidenceForGapSkipping = true`、`SkipStaleGapsDespiteLiveTransactionsAfter` は既定 `null`（生きた書き手と知りながら飛ばさない）です。自分で実装するなら、この三つの信号と「初回観測からの経過時間」をそのまま真似るのが安全です。

### 3.5 運用での観測ポイント

- **HWM とチェックポイントの差**（lag）、**最も古いギャップの経過時間**、**飛ばした区間の数**をメトリクスに出します。飛ばした区間はアラート対象です。
- ギャップが長く留まるなら、`pg_stat_activity` で `idle in transaction` セッションと長時間トランザクションを先に探します。停滞のほとんどはここから出ます。
- プロジェクターが複数なら `FOR UPDATE SKIP LOCKED` や advisory lock で、**あるプロジェクションのバッチを一つのワーカーだけ**が取るようにしますが、append 側の全体ロックと混同しないでください。
- 飛ばした区間は `skipped_ranges(projection_name, from_position, to_position, reason, skipped_at)` のような表に残し、後に「ここがなぜ空いているのか」へ答えられるようにします。

## 4. スナップショット、プロジェクション、再構築の運用

### 4.1 スナップショット — 読み取りコストを下げる使い捨てのキャッシュ

ストリームのイベントが数千を超えると、毎回最初から fold するコストが大きくなります。**スナップショット**は N イベント（通常 100〜500）ごとに集約の現在状態を直列化して保存し、復元時にスナップショットを読んで、その後のイベントだけを適用する仕組みです。

- スナップショットには**ストリームバージョン、スキーマバージョン、直列化形式バージョン**を一緒に保存します。イベントスキーマを変えた、アップキャスターを直したなら、既存スナップショットは無効として削除します。
- **スナップショットはいつでも捨てられる状態**にします。壊れていたり無ければ、全イベントからの再生にフォールバックします。Axon 5.4.3 が「スナップショットストアが例外を投げてもソーシングが失敗しないようにした」（`#5363`）のも、この原則の表れです。
- スナップショットをわざわざ変換する理由は、イベント数が非常に多いエンティティの再構成コストです。Axoniq Framework 5.4.3 は既存スナップショットを新形式へ移す **Snapshot Transformation** を加えました。ただし一般には、変換コードを維持するよりスナップショットを新しく作れるようにしておくほうが単純です。

### 4.2 プロジェクションのチェックポイントと冪等適用

プロジェクションは**イベント適用とチェックポイント更新を一つのトランザクション**にまとめます。そうしないと読み取りモデルだけが先行したり、チェックポイントだけが進んだりします。

```sql
BEGIN;

-- 読み取りモデルの更新はイベント位置で冪等に
INSERT INTO order_summary (order_id, status, total_minor, last_position)
VALUES ($1, $2, $3, $4)
ON CONFLICT (order_id) DO UPDATE
  SET status = EXCLUDED.status,
      total_minor = EXCLUDED.total_minor,
      last_position = EXCLUDED.last_position
  WHERE order_summary.last_position < EXCLUDED.last_position;

-- チェックポイントは遅いワーカーが戻せないように CAS で
UPDATE projection_checkpoints
   SET last_position = $4, updated_at = now()
 WHERE projection_name = 'order_summary'
   AND last_position < $4;

COMMIT;
```

読み取りモデルで `last_position` を比較して更新するか、`processed_events(projection_name, global_position)` のユニークで弾けば、少なくとも一度（at-least-once）の配信でも結果は一度だけ適用したのと同じになります。ハンドラの中で外部 API を呼ぶ、メールを送るなどの副作用はプロジェクションのトランザクションの外に出し、outbox を使うのが安全です。

### 4.3 ブルーグリーン再構築

読み取りモデルの形を変えるときや、バグのあったプロジェクションを直すときは、**今使っているテーブルを消さず**新しいテーブルに作り直します。

1. 新しい読み取りモデルテーブル（`order_summary_v2`）と新しいプロジェクション名（`order_summary_v2`）を作ります。
2. `global_position = 0` からバッチ単位でイベントを再生します。イベントが多ければ数時間かかるので、バッチサイズと sleep で DB 負荷を調整します。
3. チェックポイントが最新の HWM に追いついたら、二つのテーブルの行数・合計・サンプル行を突き合わせます。
4. 照会コード・ビューを `v2` に切り替えます。問題があれば `v1` に戻せるよう、しばらく `v1` を残します。
5. 安定したら `v1` のプロジェクションとテーブルを片付けます。

```mermaid
flowchart TB
  ES[("イベントストア")] --> P1["プロジェクション v1<br/>読み取りモデル A"]
  ES --> P2["プロジェクション v2<br/>読み取りモデル B（新規）"]
  P2 --> CMP{"チェックポイントが<br/>HWM に追いついた?"}
  CMP -->|"いいえ"| W["行数・合計・サンプルの比較"]
  W --> CMP
  CMP -->|"はい"| SW["照会コード・ビューを切替<br/>読み取りモデル B"]
  SW --> DROP["読み取りモデル A<br/>v1 プロジェクションを削除"]
```

再構築できる構造かどうかが、Event Sourcing を選ぶ大きな理由です。逆に言えば、**再構築時間を定期的に測っておかないと**、障害時に復旧時間の見当がつきません。プロジェクションのテーブル定義自体を変えるときは、[ゼロダウンタイムのスキーママイグレーション実務設計](/ja/posts/zero-downtime-schema-migration/)の Expand-Contract の順に従うのが安全です。

### 4.4 結果整合性と UX

プロジェクションは非同期なので、「注文したのに一覧に出ない」という窓が生まれます。ユーザーが今した操作の結果をすぐ見せる必要がある画面では、**読み取りモデルにバージョンを要求**します。

- 書き込み応答に処理したストリームバージョンや `global_position` を返します。
- 照会時に「そのバージョン以上にプロジェクションされたか」を確認し、そうでなければ短くポーリングするか少し待ちます（例：300ms 間隔で最大 2 秒）。
- 待っても出ないなら、一覧の代わりに書き込み応答の値でその項目を先に表示し、「反映中」と示します。
- 長く開くリアルタイム画面なら、プロジェクション完了イベントを SSE/WebSocket で知らせられます。ブラウザ接続の維持コストは [SSE と WebSocket の実務設計](/ja/posts/sse-vs-websocket-realtime-design/)を参照してください。

### 4.5 KurrentDB の Projections V2 と直接ポーリング

KurrentDB を使うなら、プロジェクションは二つの方法で作れます。

| 方法 | 動作 | 利点 | 注意点 |
|---|---|---|---|
| サーバー内蔵プロジェクション（JS） | KurrentDB の中で JS ハンドラがイベントを処理 | 別プロセスなしでストリーム変換・派生ストリーム生成 | V2 は実験的で、`outputState()` 結果ストリーム・`trackEmittedStreams`・bi-state 非対応 |
| $all 購読 + 自前チェックポイント | クライアントが `$all` を読み、読み取りモデル DB に書く | 読み取りモデル・トランザクション・再構築を PostgreSQL で統制 | ギャップ・チェックポイント・重複処理は自前 |

- **Projections V2**（26.1、実験的）：`engineversion=2` で**作成時にだけ**選びます。パーティションを並列処理（既定 4 スロット）し、チェックポイントを単一マルチストリーム書き込みで原子的に記録します。ただしチェックポイントイベント形式（`$ProjectionCheckpoint.V2`）と状態形式が V1 と非互換で、自動移行はありません。V1 プロジェクションを停止→削除→V2 で再作成して最初から再処理する手順が要ります。既存の `outputState()` 結果ストリーム・`trackEmittedStreams`・bi-state（`$initShared`）は V2 でサポートされません。V1 が既定で、V2 はプロジェクションごとのオプトインです。
- **26.2 の変更**：transient projection が削除され、SQL 照会とセカンダリ・ユーザー定義インデックスに置き換わりました。Arrow Flight SQL（26.1）と SQL インデックスは 26.2 から単一ノードで無料で、複数フィールドをインデックスするユーザー定義インデックスも 26.2 で入りました。
- **直接ポーリング**は、読み取りモデルがすでに PostgreSQL にあり、トランザクション・再構築・デプロイを同じ道具で管理したいときに今も現実的です。KurrentDB の persistent subscription はサーバーが消費者位置を管理するので `$all` よりチェックポイントの負担は減りますが、読み取りモデル DB のトランザクションとは別なので冪等性は依然として必要です。

## 5. イベントスキーマの進化（Upcasting）と GDPR・個人情報対応

### 5.1 不変ログとスキーマ変更

イベントストアのイベントはすでに起きた事実なので、消したり直したりしません。ところが時間が経つと `OrderPlaced` に `currency` を入れなければならず、`shippingAddress` を分ける必要が出て、名前を変えたくなります。保存済みの過去イベントは古い形のままで、新しいコードは新しい形を期待します。この隙間を埋める方法は四つあります。

### 5.2 四つの戦略の比較

| 戦略 | 方法 | 書き換え | 利点 | 欠点 |
|---|---|---|---|---|
| Weak schema | 逆直列化を寛容に（無いフィールドは既定値、知らないフィールドは無視） | なし | 実装・デプロイが最も簡単 | 意味の変化を表しにくく、既定値が違うと静かに壊れる |
| Upcasting | 読むときにバージョン別変換チェーンで最新の形へ変換 | なし | 保存データは不変のまま、変換履歴がコードに残る | 変換器を消せない（過去イベントが残る）、読み取りコスト |
| 新イベント型 | `OrderShippedV2` を新しく定義し、新しいイベントから使う | なし | 意味の変化が型に表れる、版が明確 | 購読者・ハンドラが両方の型を処理する必要 |
| Copy-and-transform | イベントを新しいストリーム・型へ積み直す | あり | 大規模な整理、Breaking change の解決 | コスト大、移行期間の二重記録・二重購読の管理 |

実務ではふつう、**追加や既定値の変更は Weak schema、意味のある変換は Upcasting、本当に別の出来事なら新イベント型**を組み合わせます。Copy-and-transform は本当に必要なときだけ使い、その前に新イベント型やアップキャストで解けないかを確認します。

### 5.3 単一ステップのアップキャスター連鎖

アップキャスターは「v1 → v2」「v2 → v3」のように**一ステップずつ**変換し、読むときに複数ステップを最新バージョンまでつなげます。保存済みイベントには触りません。

```java
public interface EventUpcaster {
    String eventType();
    int fromVersion();                 // このバージョンの payload を受け取り
    JsonNode upcast(JsonNode payload); // fromVersion + 1 の形で返す
}

public final class UpcasterChain {
    private final Map<String, Map<Integer, EventUpcaster>> steps;

    public UpcasterChain(List<EventUpcaster> upcasters) {
        this.steps = upcasters.stream().collect(
            Collectors.groupingBy(EventUpcaster::eventType,
                Collectors.toMap(EventUpcaster::fromVersion, Function.identity())));
    }

    public StoredEvent upcast(StoredEvent event) {
        JsonNode payload = event.payload();
        int version = event.schemaVersion();
        while (true) {
            EventUpcaster step = steps
                .getOrDefault(event.eventType(), Map.of())
                .get(version);
            if (step == null) break;
            payload = step.upcast(payload);
            version++;
        }
        return new StoredEvent(event.eventType(), version, payload, event.metadata());
    }
}

// OrderPlaced v1 -> v2: currency を追加（既定 KRW）
// OrderPlaced v2 -> v3: shippingAddress を street · city · zipCode に分割
```

- **`schema_version` はイベントごとに保存**し、新しく書くイベントは常に最新バージョンにします。読むときに連鎖を回し切れば最新の形になります。
- アップキャスターは**純粋関数**にし、過去の payload サンプルで単体テストを置きます。外部 API や現在時刻に依存すると、同じイベントが違う状態を生みます。
- アップキャスターを追加するデプロイは**読み取り先、書き込み後**です。新しいバージョンを書くコードが先にデプロイされると、新バージョンを知らない購読者がイベントの意味を失います。
- プロジェクション再構築もアップキャスターを通るので、アップキャスターを直したらそのハンドラのプロジェクションは再構築対象だと印を付けます。
- スナップショットはアップキャスターの変更で無効化します（4.1 節）。

### 5.4 GDPR と個人情報 — まずイベントに入れないこと

イベントログは消しにくく長く残ります。**最善の対策はイベント payload に直接の識別情報を入れないこと**です。

- イベントには `customer_id` のような**参照 ID** だけを入れ、名前・メール・電話番号・住所・カード情報は別のテーブル（または別の暗号化ストア）に置きます。
- 個人情報ストアは**主体（ユーザー）ごとのキー**でフィールドを暗号化しておきます。
- 削除要求が来たら**そのユーザーのキーを破棄**（crypto-shredding）して、イベント内の個人情報を読めなくします。イベントストリーム自体は無傷のまま残ります。

| 対応 | やること | 強み | 注意点 |
|---|---|---|---|
| PII 分離 | イベントは参照 ID だけ、PII は別ストア | ログはそのまま、削除・訂正が容易 | イベント解釈に結合が必要、ストアのアクセス制御が必須 |
| Crypto-shredding | 主体ごとのキーを破棄して暗号文を復号不可に | イベントの不変性を維持、ストリーム削除なし | **暗号化された個人情報も再識別の可能性が残れば個人情報と見なされ得る** — 法務・DPA の検討が必要。キーがバックアップ・KMS に残らないように |
| ストリーム削除・切り詰め | 該当ストリームを削除・スカベンジ・truncate | 物理的に除去 | 他のイベント・プロジェクションの整合性、バックアップ・PITR 複製と WAL に残る問題 |
| Copy-and-transform での訂正 | PII を含むイベントを除いた新ストリームへ書き直す | 段階的な整理が可能 | 書き直し期間・コスト、元ストリームの保持方針 |

- **Crypto-shredding の法的解釈**：GDPR Recital 26 は匿名情報には規則を適用しないとしつつ、追加情報で再識別できるなら個人情報と見なすとしています。暗号化された値はキーが残る限り仮名化情報に近いものです。キーが本当に破棄されたか、バックアップ・KMS・キーローテーション履歴に残っていないか、集計・派生の読み取りモデルにも原文が残っていないかまで確認します。
- **プロジェクション側も一緒に消します。**イベントが crypto-shredded でも、読み取りモデルに復号済みの名前が残っていれば意味がありません。削除要求のときは読み取りモデル・検索インデックス・キャッシュ・バックアップ方針をすべて点検します。
- **破壊的な編集ではなく訂正イベント**で直します。`AddressChanged`・`OrderCorrected` ような補完イベントで事実を修正し、誤って記録した PII だけを上記の方法で除きます。
- **保持期間とパーティショニング**：保持期間が切れたらパーティションを DROP するか記録を破棄します。バックアップ・PITR の保持期間も同じ方針に従うよう、[PostgreSQL バックアップ・PITR と災害復旧の実務設計](/ja/posts/postgresql-backup-pitr-dr-design/)と合わせて設計します。

## 6. 実務導入チェックリストと関連記事

### 6.1 導入前の質問

- [ ] このシステムの状態を**イベントから再構成**する必要があるか？ 履歴・監査だけなら Outbox・CDC・台帳で足りないか？
- [ ] 読み取りモデルが一つを超える、または頻繁に変わるか？ プロジェクションを複数運用する人がいるか？
- [ ] ストリーム ID は何で、一つのストリームの一貫性境界はどこまでか？ 二つのストリームを同時に変えるトランザクションがあるか？
- [ ] イベントに PII が入るか？ 入るならキー管理・削除手順を設計したか？
- [ ] イベント量（日数、保持期間、DB サイズ）とインデックス・VACUUM・パーティショニング計画があるか？
- [ ] スキーマバージョン・アップキャスター規則とデプロイ順（読み取り先、書き込み後）が文書化されているか？
- [ ] 再構築にかかる時間と再構築中の DB 負荷を測ったか？
- [ ] KurrentDB・Axon・Marten のようなフレームワークを使うなら、バージョンとライセンス（例：KurrentDB 26.2 は複数ノードにライセンス）を確認したか？

### 6.2 障害対応のポイント

| 症状 | まず見るもの | 対応 |
|---|---|---|
| プロジェクション遅延（lag）の増加 | チェックポイントと HWM の差、ワーカー数・バッチサイズ | 並列化、バッチ調整、ハンドラの外部呼び出し除去 |
| チェックポイントが一か所で止まる | ギャップ経過時間、`pg_stat_activity` の `idle in transaction` | 長時間トランザクションの終了・`idle_in_transaction_session_timeout`、生存証拠を確認してから飛ばす |
| 読み取りモデルから特定イベントが欠ける | 飛ばした区間ログ・`skipped_ranges`、イベントストアに原本があるか | HWM を安全な地点へ戻す、または該当ストリームだけ再適用・再構築 |
| ハンドラ例外でバッチが繰り返し失敗 | 毒イベント、deserialization エラー | 隔離テーブル・DLQ へ退避、アップキャスター修正後に再適用 |
| スナップショットとイベントが食い違う | スナップショットのスキーマ・バージョン、最近のアップキャスター変更 | スナップショット無効化後、全イベントへフォールバック |
| append の 409 が急増 | 同じストリームへの競合、再試行方針 | ストリーム設計の見直し（境界が細すぎないか）、有界な再試行とジッター |
| プロジェクション再構築が長すぎる | イベント数、バッチサイズ、インデックス・負荷 | ブルーグリーン再構築の並列化、再構築専用ワーカー、時間測定の定期訓練 |

### 6.3 合わせて読みたい記事

- イベント発行の安全なパターン：[Transactional Outbox パターンの実務設計](/ja/posts/transactional-outbox-pattern/)
- Saga・補償トランザクション：[Saga パターン分散トランザクション実践設計](/ja/posts/saga-pattern-distributed-transaction-design/)
- 金額の整合性と台帳：[複式簿記台帳と決済精算の実務設計](/ja/posts/double-entry-ledger-payment-design/)
- DB の変更をイベントに：[CDC・Debezium と PostgreSQL 論理レプリケーションの実務設計](/ja/posts/cdc-debezium-postgresql-production-design/)
- 長時間実行のオーケストレーション：[Temporal と Durable Execution 実践設計](/ja/posts/temporal-durable-execution-spring-boot-design/)
- 再試行と重複防御：[API 冪等キーの実務設計](/ja/posts/idempotency-key-design/)
- インデックス・VACUUM・パーティショニング：[PostgreSQL インデックス設計の実務](/ja/posts/postgresql-index-design/) · [PostgreSQL の VACUUM と Autovacuum 設計](/ja/posts/postgresql-vacuum-autovacuum-tuning/) · [PostgreSQL パーティショニングとデータ保持の実務設計](/ja/posts/postgresql-partitioning-retention-design/)
- イベント ID と整列可能な識別子：[分散 ID 生成の実務設計](/ja/posts/distributed-id-uuidv7-tsid-snowflake-design/)
- プロジェクション結果をブラウザへ：[SSE と WebSocket の実務設計](/ja/posts/sse-vs-websocket-realtime-design/)
- ゼロダウンタイムのスキーマ変更：[ゼロダウンタイムのスキーママイグレーション実務設計](/ja/posts/zero-downtime-schema-migration/)

Event Sourcing は「イベントを保存する」という発想より、**そのイベントを安全に読み、計算し直し、進化させる運用ルール**が成否を分けます。楽観的並行性をデータベース制約に任せ、High-Water Mark を越えてギャップを飛ばないようにし、プロジェクションをいつでも作り直せる状態に保ち、イベントスキーマと個人情報の方針を最初から設計すれば、Event Sourcing の利点を長く維持できます。
