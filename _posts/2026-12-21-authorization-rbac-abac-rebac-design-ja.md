---
layout: post
title: "認可（Authorization）実践設計 — RBAC・ABAC・ReBAC から OpenFGA、OPA、Spring Security 7、RLS まで"
summary: "認証と認可の境界からRBAC・ABAC・ReBACの選び方、OpenFGA 1.23、OPA 1.23、Spring Security 7.2、PostgreSQL RLSの性能の落とし穴まで実務目線で整理します。"
image: /img/og/authorization-rbac-abac-rebac-design-ja.png
image_alt: "認可（Authorization）実践設計 — RBAC・ABAC・ReBAC から OpenFGA、OPA、Spring Security 7、RLS まで"
category: 開発
lang: ja
ref: authorization-rbac-abac-rebac-design
permalink: /ja/posts/authorization-rbac-abac-rebac-design/
---

<dl class="facts">
  <div><dt>OpenFGA</dt><dd>v1.23.1</dd></div>
  <div><dt>OPA</dt><dd>v1.23.3</dd></div>
  <div><dt>Security</dt><dd>7.2.1</dd></div>
  <div><dt>DB隔離</dt><dd>RLS</dd></div>
</dl>

認可の事故は、たいてい「トークンの検証を忘れた」ではなく、**認証は通ったのに認可がどこかで抜けている、あるいは間違った層でしか検査していない**という形で起きます。JWT の署名は正しいのに、別テナントの文書 ID を入れても 200 が返ってくる。管理者ロールの検査はあるのに、「自分が作った文書だけ」という条件がない。認可は認証のように単一のミドルウェアで終わらず、モデルの選択・ポリシーエンジン・フレームワーク統合・データベースの隔離を一本につなぐ設計の問題です。

この記事は 2026 年 12 月時点の基準線である **OpenFGA v1.23.1**（2026-12-10）、**OPA v1.23.3**（2026-12-16）、**Spring Security 7.2.1**（2026-12-18、Spring Boot 4.2.0 は 7.2.0）、**PostgreSQL 18** を軸に、認可設計を六つの部分に整理します。

1. 認証と認可の境界、そして RBAC・ABAC・ReBAC の選択基準
2. OpenFGA v1.23.1 — ReBAC モデリングとクエリ、一貫性
3. OPA v1.23.3 — Rego v1・v2、ポリシーバンドル、セキュリティ上の注意点
4. Spring Security 7.2 — メソッドセキュリティとカスタム `AuthorizationManager`
5. PostgreSQL RLS の性能の落とし穴とインデックス設計パターン
6. 層ごとの認可アーキテクチャ、運用と移行チェックリスト

認証（ログイン・トークン）側は [OAuth 2.0 と OIDC の実践設計](/ja/posts/oauth2-oidc-pkce-bff-design/)と [JWT 認証と Refresh Token Rotation の実践設計](/ja/posts/jwt-refresh-token-design/)で扱った内容を前提にしています。テナント隔離は [マルチテナンシーの実践設計](/ja/posts/multitenancy-architecture-design/)、インデックスは [PostgreSQL インデックスの実践設計](/ja/posts/postgresql-index-design/)と併せて読むと理解しやすいです。

## 1. 認証と認可の境界、そして RBAC・ABAC・ReBAC

### 1.1 認証が終わったところから認可が始まる

- **認証（Authentication）**：「あなたは誰か」。OIDC の `id_token`、JWT アクセストークン、セッションクッキーが答えます。
- **認可（Authorization）**：「あなたはこの行動をこのリソースに対して行えるか」。主体（subject）、行動（action）、リソース（resource）、そして時刻・IP・MFA の有無などのコンテキスト（context）が入力です。

HTTP ステータスコードも二つの失敗を区別します。RFC 9110 では `401 Unauthorized` は認証情報がないか無効という意味で、`WWW-Authenticate` ヘッダーを添える必要があります。`403 Forbidden` は認証は済んだが権限がないという意味です。リソースの存在自体を隠す必要があるときは、403 ではなく 404 を返すこともあります（例：別テナントの文書 ID）。

トークンは認可の入力であって決定ではありません。`sub`・`aud`・`scope`・`roles`・`tenant_id` といったクレームは**発行時点のスナップショット**なので、権限を剥奪してもトークンの有効期限まで有効です。リアルタイム性が要る決定は、トークンのクレームではなくポリシー決定ポイント（PDP）やデータベースから読み直す必要があります。トークンの保存場所と即時無効化は、[JWT 認証と Refresh Token Rotation の実践設計](/ja/posts/jwt-refresh-token-design/)で扱った `jti` ブロックリストや `token_version` で解決します。

### 1.2 RBAC — ロールと権限、そしてロール階層

**RBAC（Role-Based Access Control）**は、ユーザーにロール（role）を、ロールに権限（permission）を結びつける最も古いモデルです。NIST の RBAC モデル（1996、ANSI INCITS 359-2004）は、コア RBAC にロール階層と職務分離（Separation of Duty、静的・動的 SoD）を加えた形を定義しています。

- **向いている場面**：管理コンソールの機能ごとの権限、組織内の職務分離、API パス単位の粗い検査（`/api/admin/**` は `ROLE_ADMIN`）。
- **限界 1 — ロール爆発（role explosion）**：テナント × 組織 × プロジェクト × 例外の組み合わせが掛け合わされ、ロールが数百個に膨らみます。「このプロジェクトの承認者」のようにリソースに紐づくロールはユーザー・プロジェクトごとに付与するしかなく、静的ロールでは維持できません。
- **限界 2 — オブジェクト単位の所有権**：「自分が作った文書だけ」「自分に共有された文書だけ」は、ユーザーごとにロールを作らない限り表現できません。
- **限界 3 — コンテキストの不在**：「業務時間外は承認者 2 名」「1,000 万円超は財務部」「社内 IP からのみ」はロール定義だけでは自然に表せません。

### 1.3 ABAC — 属性と条件のポリシー

**ABAC（Attribute-Based Access Control）**は、主体（`user.department`、clearance、`mfa`、`tenant_id`）、リソース（`resource.classification`、owner、`tenant_id`）、行動、環境（`context.time`、IP、geo）の属性からポリシーを評価します。NIST SP 800-162（2014）がこのモデルの参照文書です。

- **長所**：条件とコンテキストを直接表現でき、ポリシーをコードから分離できる。テナント・組織・金額上限を一つのポリシー言語で書けます。
- **弱点**：属性の信頼性が人に依存します。`user.department` が昨日の組織改編で変わったのに、ポリシー入力が古ければ決定も古くなります。ポリシーが大きくなるとテスト・デバッグ・監査が難しくなり、決定ごとに属性取得が必要になります。
- **向いている場面**：時刻・ネットワーク・金額・リスクなどの環境条件、規制（WORM、同意ベースのアクセス）ポリシー、同じポリシーを複数サービスに配布したい組織。

### 1.4 ReBAC — 関係グラフから権限を導く

**ReBAC（Relationship-Based Access Control）**は、Google が公開した **Zanzibar**（USENIX ATC 2019）に由来するモデルです。権限をユーザーの属性やロールではなく、**オブジェクトとユーザーの間の関係**として表します。

- 関係タプルは `object#relation@user` の形です。例：`document:roadmap#viewer@user:anne`、`document:roadmap#viewer@group:eng#member`、`folder:docs#viewer@user:*`。
- 権限は関係の和集合・積集合・差集合と継承（`viewer from parent`）から導かれます。「フォルダーの閲覧者は文書の閲覧者」「グループのメンバーは編集者、編集者は閲覧者」。
- Check（「anne はこの文書を読めるか」）だけでなく **ListObjects**（「anne が読める文書は」）のような逆方向のクエリが一級市民です。共有機能のあるプロダクト（文書、ドライブ、プロジェクト管理、SaaS のメンバーシップ）に自然に合います。

限界は時刻・属性の条件です。「付与から 24 時間だけ」は関係モデルだけでは表しにくく、**条件付き関係**（2.6 節）や ABAC エンジンを組み合わせます。グラフが深く広くなるとクエリコストが増え、元のドメインデータとタプルストアの整合性を Outbox のような仕組みで保つ必要があります（[Transactional Outbox パターンの実践設計](/ja/posts/transactional-outbox-pattern/)）。

### 1.5 三つを比べる・選ぶ

| モデル | 決定の入力 | 強み | 弱み | 代表的な用途 |
|---|---|---|---|---|
| RBAC | ユーザー→ロール→権限、ロール階層 | 単純・速い・理解しやすい | ロール爆発、オブジェクト所有権とコンテキストに弱い | 管理コンソール、パス単位のアクセス制御 |
| ABAC | 主体・リソース・行動・環境の属性 | 条件・コンテキスト・規制を表現 | 属性の信頼、ポリシー複雑化、取得コスト | 金額上限、業務時間、IP、リスクポリシー |
| ReBAC | オブジェクトとユーザーの関係タプル、継承 | 共有・所有権・逆方向クエリ | 条件表現が限定的、グラフコスト、同期 | 文書共有、組織・チーム・プロジェクトのメンバーシップ |

```mermaid
flowchart TD
  A["決定に必要な入力は何か?"] -->|"ロールと職務だけ"| B["RBAC: ロールと権限、ロール階層"]
  A -->|"時刻・IP・属性・金額などの条件"| C["ABAC: 属性ポリシー、OPA などのエンジン"]
  A -->|"オブジェクトごとの所有者・共有・継承"| D["ReBAC: 関係タプルとグラフ、OpenFGA"]
  C --> E["ABAC と ReBAC を一つの決定経路で組み合わせる"]
  D --> E
  B --> F["Spring Security のロール階層とメソッドセキュリティで足りるか検討"]
  E --> G["キャッシュ・一貫性・fail-closed・監査ログを併せて設計"]
  F --> G
```

実務では一つだけを選びません。**RBAC で粗い経路を守り、オブジェクト単位は ReBAC や PDP に任せ、時刻・属性の条件は OPA ポリシーや条件付き関係で重ねます。**

## 2. OpenFGA v1.23.1 — ReBAC モデリングとクエリ、一貫性

### 2.1 Zanzibar から OpenFGA まで

OpenFGA は Okta 出身のチームが作ったオープンソースの認可エンジンで、Zanzibar 論文のデータモデル（タプルストア＋ユーザーセット書き換え規則）を API として提供します。CNCF には 2022 年 9 月にサンドボックスとして参加し、2025 年 10 月 28 日にインキュベーティング段階へ進みました。Auth0 FGA の基盤でもあります。

中心となるオブジェクトは四つです。

- **Store**：テナント・環境単位の隔離空間。
- **Authorization model**：型・関係・条件を定義したバージョン管理された文書（`authorization_model_id`）。
- **Relationship tuple**：`object#relation@user` 形式の保存単位。
- **クエリ API**：Check、BatchCheck、ListObjects、ListUsers、Expand、Read、ReadChanges。

### 2.2 モデル DSL — 型、関係、継承

OpenFGA の DSL は Playground・CLI・IDE 拡張で使い、API には同じ内容が JSON で送られます。

```fga
model
  schema 1.1

type user

type group
  relations
    define member: [user, group#member]

type folder
  relations
    define parent: [folder]
    define owner: [user]
    define editor: [user, group#member] or owner
    define viewer: [user, group#member] or editor or viewer from parent

type document
  relations
    define parent_folder: [folder]
    define owner: [user]
    define editor: [user, group#member] or owner
    define viewer: [user, user:*, group#member] or editor or viewer from parent_folder
    define can_share: owner or editor
    define can_read: viewer
```

- `[user, group#member]` は**直接関係の型制限**です。括弧内の型のオブジェクトだけが、この関係のユーザーとしてタプルに書けます。`group#member` のように `#` が付くのは**ユーザーセット（userset）**で、そのグループのメンバー全員がユーザーになります。
- `user:*` は型に紐づくパブリックアクセス（type-bound public access）です。リンク共有の「全ユーザー」を表しますが、乱用するとテナント隔離が壊れるので、本当に公開のリソースだけに使います。
- `or`・`and`・`but not` で和集合・積集合・差集合を、`viewer from parent` で別オブジェクトの関係を参照します。
- **関係と権限を分けます。** `viewer` は付与する関係、`can_share`・`can_read` は関係から導かれる権限です。`can_share` には直接関係の型制限がないのでタプルには書けず、常に `owner`・`editor` から計算されます。
- モデルを書くと新しいバージョンとして保存され、リクエストに `authorization_model_id` を指定しなければ最新モデルが使われます。デプロイ中にモデルが変わる事故を防ぐには、アプリケーションのデプロイにモデル ID を固定するのが安全です。

### 2.3 関係タプルと Write API

タプルは `document:roadmap#owner@user:anne` のように書きます。上のモデルに合うタプルの例です。

```text
document:roadmap#owner@user:anne
document:roadmap#viewer@group:eng#member
group:eng#member@user:bob
folder:engineering#viewer@folder:engineering#editor
```

`POST /stores/{store_id}/write` の本文は `writes.tuple_keys` と `deletes.tuple_keys` からなります。実務でよく見落とすのは、**Write API がデフォルトでは冪等ではない**という点です。

- 既にあるタプルを再度書いたり、存在しないタプルを削除したりするとエラーになります。
- リトライや重複投入を許すには、`writes` に `"on_duplicate": "ignore"`、`deletes` に `"on_missing": "ignore"` を指定します。
- 一つのリクエストに ignore と error の操作が混ざると、より厳しい error が優先され、一つでも失敗すればトランザクション全体がロールバックされます。
- 一回の Write リクエストで扱えるタプルはデフォルトで **100 件**（`max-tuples-per-write`）です。大量のバックフィルは分割します。

### 2.4 Check、BatchCheck、ListObjects — どの質問にどの API か

| API | 問い | 実務ポイント |
|---|---|---|
| Check | 「user:X は object:Z に relation Y を持つか」 | 単件の決定。タプルの有無ではなくモデルの書き換え規則まで解いて計算 |
| BatchCheck | 「複数の (user, relation, object) を一度に」 | 1 リクエストあたりデフォルト **50 件**（`max-checks-per-batch-check`）。項目ごとに一意な `correlation_id`（最大 36 文字）。公式ドキュメントは 10 件未満なら並列 Check の方が速い場合があると案内 |
| ListObjects | 「user:X が relation Y を持つ type T のオブジェクトは」 | 逆方向クエリ。ページネーション（`page_size`、`continuation_token`） |
| ListUsers | 「object:Z の relation Y を持つユーザーは」 | ユーザー一覧が必要なとき |
| Expand | 「この関係はどの木構造で成立するか」 | デバッグ・説明用 |
| Read / ReadChanges | 保存済みタプルの照会 / 変更ログ | 同期・監査・再構築に使用 |

```json
{
  "tuple_key": {
    "user": "user:anne",
    "relation": "can_read",
    "object": "document:roadmap"
  },
  "contextual_tuples": [],
  "context": {},
  "consistency": "MINIMIZE_LATENCY"
}
```

- **検索と認可を混ぜる**のが最も多い落とし穴です。一覧画面で文書 N 件ごとに Check を呼ぶと N+1 になります。`ListObjects` で ID 一覧を受け取るか、DB で先にフィルター・ソートしてから `BatchCheck` で絞る「search with permissions」パターンを使います。
- **contextual tuples** はリクエスト中だけ有効な一時タプルです。Check・BatchCheck・ListObjects・ListUsers・Expand に添えて送れ、同じタプルが DB にある場合はリクエスト側が優先されます。まだ保存していない「下書き共有」のような関係を表すときに使い、公式ドキュメントでは 1 リクエストあたり **100 件**の上限があります。
- Check は「なぜ拒否されたか」を教えてくれません。ポリシーのデバッグには Expand やモデルテスト（`fga model test`）を使います。

### 2.5 一貫性 — Zookie はまだなく、consistency 選好を使う

Zanzibar 論文には Write が返す一貫性トークン **Zookie** があります。しかし OpenFGA 公式ドキュメント（2026-09 更新）は「同様の機能を将来のリリースで検討中」と書いています。**現在の OpenFGA に Zookie はありません。** 代わりにリクエストごとに `consistency` 選好を渡します。

| 値 | 動作 |
|---|---|
| `MINIMIZE_LATENCY`（デフォルト） | キャッシュが有効ならキャッシュから応答 |
| `HIGHER_CONSISTENCY` | キャッシュを飛ばして DB（レプリカ構成ならプライマリ）を直接照会 |

- **キャッシュはデフォルトで無効です。** 無効なら `MINIMIZE_LATENCY` でも強い一貫性になります。問題は Check キャッシュ（`check-query-cache-enabled`、`check-iterator-cache-enabled`）を有効にしたときです。タプルを書いた直後に同じ関係を `MINIMIZE_LATENCY` で Check すると、キャッシュされた古い結果が返ることがあります。
- 実務パターンはドキュメントの勧めどおり、**リソースの更新時刻をもとに実行時に選ぶ**ことです。共有を変えたらドメインテーブルの `modified_at` を更新し、キャッシュ TTL 内に変わったリソースなら `HIGHER_CONSISTENCY` を使います。全リクエストに `HIGHER_CONSISTENCY` を付けると性能コストが大きくなります。
- **読み取りレプリカ**：v1.22.0 で MySQL の読み取りレプリカ（`--datastore-secondary-uri`）が追加され、PostgreSQL にも同じ構成があります。`HIGHER_CONSISTENCY` 以外の読み取りはレプリカへ向かい、`GetStore`・`ListStores`・`ReadAssertions`・`ReadAuthorizationModel(s)`・`FindLatestAuthorizationModel`・`ReadChanges` は**一貫性設定に関係なく常にレプリカ**へ向かいます。レプリケーション遅延があると、書き込み直後の読み取りが古い値を見ることがあります。
- 条件付き関係とキャッシュを併用するときは、セキュリティパッチの履歴を必ず確認します。1.13.1 で条件＋Check キャッシュ時に誤ったキャッシュ結果が返る問題（CVE-2026-33729）、1.14.0 で同一タプルに対する BatchCheck の重複項目の問題（CVE-2026-34972）が修正されました。v1.23.1 以降を使うのが安全です。

```mermaid
sequenceDiagram
  participant App as アプリケーション
  participant FGA as OpenFGA
  participant DB as PostgreSQL
  App->>FGA: Write タプル, document:roadmap viewer に group:eng member
  FGA->>DB: タプルをトランザクション保存
  DB-->>FGA: コミット
  FGA-->>App: 200 OK
  App->>FGA: Check user:anne, can_read, document:roadmap, HIGHER_CONSISTENCY
  FGA->>DB: キャッシュを飛ばして直接照会
  DB-->>FGA: 関係評価に必要な行
  FGA-->>App: allowed true
  Note over App,FGA: MINIMIZE_LATENCY はキャッシュ有効時、直前に書いたタプルを見落とすことがある
```

### 2.6 条件付き関係 — CEL で ABAC を重ねる

条件付き関係（conditional relationship tuples）は、関係に CEL 式を付けて「関係はあるが条件を満たすときだけ」を表します。Zanzibar 系エンジンに ABAC を折衷する最も実用的な方法です。

```fga
type document
  relations
    define viewer: [user with non_expired_grant]

condition non_expired_grant(current_time: timestamp, grant_time: timestamp, grant_duration: duration) {
  current_time < grant_time + grant_duration
}
```

タプルを書くときに条件名と保存するコンテキストを一緒に入れます。

```json
{
  "writes": {
    "tuple_keys": [
      {
        "user": "user:anne",
        "relation": "viewer",
        "object": "document:roadmap",
        "condition": {
          "name": "non_expired_grant",
          "context": {
            "grant_time": "2026-12-20T00:00:00Z",
            "grant_duration": "24h"
          }
        }
      }
    ]
  }
}
```

- Check・ListObjects・ListUsers などのクエリには、リクエストの `context` で `current_time` を送ります。タプルに保存したコンテキストとリクエストのコンテキストはマージされ、**同じキーはタプルに保存した値が優先**されます。
- 対応するパラメーター型は `int`・`uint`・`double`・`bool`・`bytes`・`string`・`duration`・`timestamp`・`any`・`list<T>`・`map<T>`・`ipaddress` です。IP 許可帯、時間窓、料金プラン上限などを条件に移せます。
- タプルに保存する条件コンテキストは 32KB 上限、サーバーのリクエスト上限は 512KB です。コンテキストパラメーターが欠けると条件評価が失敗し、1.22.1 で ListObjects がそのエラーではなく「Internal Server Error」を返していた問題が修正されました。
- **Dynamic Conditions** は v1.21.0 で実験機能として追加されました。実験フラグが必要なので、本番依存は慎重に決めます。

### 2.7 v1.23.1 までの変更点

| バージョン | 日付 | 実務上意味のある変更 |
|---|---|---|
| v1.23.1 | 2026-12-09/10 | PostgreSQL `pgx` v5.13.0：リクエストキャンセル時に正常なプール接続が閉じられる問題（#3339）、ローテートしたクライアント証明書が再起動まで反映されない問題（#3428）を修正 |
| v1.23.0 | 2026-11-20 | 型付きクエリ AST と `Querier` インターフェース（#3316 — カスタム `RelationshipTupleReader` を実装するライブラリ利用者には破壊的変更）、CEL 依存を `cel.dev/cel-go` v0.33.2 へ移行（#3391）、`FindLatestAuthorizationModel` が最新モデルの行だけを読むよう改善（#3377）、grpc-gateway v2.33.0 が `Grpc-Metadata-*` ヘッダーを転送せず不正なクエリパラメーターを拒否（#3363） |
| v1.22.0 | 2026-10-06 | MySQL 読み取りレプリカ対応（`--datastore-secondary-uri`、#3290）、Go 最小 1.26.0 |
| v1.21.0 | 2026-09-20 | Dynamic Conditions 実験機能（#3313） |
| v1.14.0 | 2026-04-03 | 内蔵 Playground をデフォルト無効・非推奨に、BatchCheck 重複タプル問題を修正（CVE-2026-34972） |
| v1.13.1 / v1.13.0 | 2026-03 | 条件＋キャッシュの Check 誤結果を修正（CVE-2026-33729）／AuthZEN 1.0 実験対応（#2875） |

### 2.8 モデリング・運用の落とし穴

- **権限をタプルとして書かない。** `can_read`・`can_share` のような派生権限はモデルでだけ計算し、タプルには `owner`・`editor`・`viewer` のような事実を書きます。
- **ドメイン DB とタプルの整合性**：ドメイントランザクションのコミットと OpenFGA への書き込みは一つのトランザクションにできません。コミット後に OpenFGA 書き込みが失敗すると権限が欠けたまま残るので、[Transactional Outbox パターンの実践設計](/ja/posts/transactional-outbox-pattern/)のアウトボックス＋リトライ＋冪等書き込み（`on_duplicate: "ignore"`）で揃えます。
- **孤立タプル**：文書を削除したら、その文書を指すタプルも消します。`Read` とドメインテーブルを定期的に突き合わせる再調整ジョブを置きます。
- **深い再帰**：フォルダーツリーや `group#member` の入れ子はグラフ探索コストを増やします。`but not`（ブロックリスト）は `group#member` と重なると予想外の除外が起こるので、テストを必ず残します。
- **モデルテスト**：OpenFGA CLI の `.fga.yaml` テストで、モデルバージョンごとの期待決定を CI で検証します。モデル変更は新しいバージョンの追加だけなので、ロールバックは前の `authorization_model_id` に戻すことです。

## 3. OPA v1.23.3 — Rego v1・v2、ポリシーバンドル、セキュリティ上の注意点

### 3.1 OPA は決定をデータにする

**OPA（Open Policy Agent）**は、ポリシー決定ポイントをアプリケーションから切り離す CNCF 卒業プロジェクトです。アプリケーションは実施点（PEP）で入力を組み立て、OPA の Decision API（`POST /v1/data/authz/allow`）に送ります。OPA は Rego ポリシーとデータバンドルを合わせて決定を返します。

- **入力**：`{"input": {"user": {...}, "action": "...", "resource": {...}, "context": {...}}}`
- **ポリシー**：`package authz` 単位の Rego モジュール、`data` 文書（ロールマトリックス、拒否リストなど）
- **ツール**：`opa eval`、`opa test`、`opa check`、`opa fmt`、`opa build`、Regal リンター
- **埋め込み**：Wasm・IR にコンパイルして Envoy・ゲートウェイ・サービスに内蔵でき、Kubernetes では Gatekeeper が admission ポリシーを評価します。

OpenFGA が「関係」に特化したストアなら、OPA は任意の属性・ポリシーを評価する汎用エンジンです。OPA で ReBAC を真似ることもできますが、グラフデータの投入・再調整・逆方向クエリを自分で作ることになります。

### 3.2 Rego v1 の基準線 — OPA 1.0.0（2024-12-20）以降

OPA 1.0 は、それまで `import rego.v1` が必要だった文法をデフォルトにしました。

- ルール本体には **`if`** が必須、多値ルール（集合・オブジェクト）には **`contains`** が必須です。
- `every`・`in` などのキーワードを import なしで使えます。
- 以前は `opa check --strict` でしか検出しなかった重複 import や互いを隠す import が、デフォルトのエラーになりました。
- `default allow := false` でデフォルト拒否を置き、`deny contains msg if { ... }` で拒否理由の集合を作るのが標準パターンです。

```rego
package authz

default allow := false

allow if {
    input.action == "document.read"
    some role in input.user.roles
    role in data.role_permissions[input.resource.type].read
    not deny
}

deny contains msg if {
    not input.user.mfa
    input.action == "document.download"
    glob.match("*.secret", ["."], input.resource.name)
    msg := sprintf("MFA is required to download %s", [input.resource.name])
}
```

- `some role in input.user.roles` や `role in data...` のように `in` はメンバーシップ検査と走査を兼ねます。以前の `some role; input.user.roles[_] == role` が一行に縮みます。
- ルールは「真になる束縛が一つでもあれば」成立します。`not deny` は `deny` 集合が空のときだけ真です。
- 拒否理由を文字列メッセージで返せば、API 層がそのままログやレスポンスに使えます。

関係グラフを OPA データとして受け取り、ReBAC のように評価することもできます。`graph.reachable(graph, initial)` は開始ノードから到達可能なノード集合を返す組み込み関数です。

```rego
is_related(user_id, object_id) if {
    reachable := graph.reachable(data.folder_edges, {object_id})
    some node in reachable
    user_id in data.viewers[node]
}
```

### 3.3 Rego v2 — `import rego.v2`（OPA v1.22.0、2026-10-29）

v1.22.0 は **`import rego.v2`** を追加しました。一つの import で `and`・`or` キーワードと改善された `not` 意味論を同時に有効にします。従来の `future.keywords.and`・`future.keywords.or`・`future.keywords.not` を置き換え、v0 モジュールでは `rego.v1` も含意します。`rego_v2_import` capability 機能でゲートされます。

```rego
package example

import rego.v2

allow if input.user.admin or not (input.user.suspended or input.user.locked)
```

- バンドルの manifest で `rego_version` を `2` と宣言するか、ファイルごとの `file_rego_versions` でモジュールを v2 にできます。Go API は `ast.RegoV2` を受け付けます。この方法でロードしたモジュールでは `import rego.v2` は重複ですが無害な no-op です。
- v2 はまだ任意です。ポリシーが大きくないなら v1 で十分で、`or`・`and` が増えてきた時点で v2 に移るのが安全です。

### 3.4 バンドルと配布 — v1.23.0 の破壊的変更

ポリシーバンドルは `policy.rego`・`data.json`・`.manifest` を含むディレクトリか `.tar.gz` アーカイブです。OPA サーバーはバンドルプラグインで定期的に取得します。

**v1.23.0（2026-11-26）はバンドルのルートを `.manifest` があるディレクトリに固定しました。** 以前はバンドルを読み込んだパスによってルートが変わっていました。

- ディレクトリバンドル（`opa build -b`、`opa run -b` など）は `.manifest` を含むディレクトリがルートになり、その上のファイルはバンドルに含まれません。`opa build`・`opa sign` は除外ファイルを警告しますが、他のコマンドは警告しないので、テスト用の `.manifest` が入ったディレクトリをバンドルとして読み込まないよう注意します。
- ディスクから読む tarball バンドルはルートに `.manifest` が必要です。HTTP・OCI 経由のバンドルは従来どおりロードされますが警告が出て、**将来のリリースでロードが拒否**されます。`opa build` で作り直します。
- 署名（`.signatures.json`）のファイル名はバンドルルート基準の `/` 区切りに変わりました。旧バージョンで署名したバンドルは再署名が必要です。

```yaml
services:
  bundle_server:
    url: https://bundles.example.com

bundles:
  authz:
    service: bundle_server
    resource: authz/bundle.tar.gz
    polling:
      min_delay_seconds: 10
      max_delay_seconds: 60
```

- OPA に検証鍵を設定すると、署名が合わないバンドルは拒否されます。バンドル配布は「サービスをデプロイせずにポリシーを変える通路」なので、署名・アクセス制御・監査を一緒に備えます。
- v1.23.0 のその他の変更：Compile API への Lucene（Solr）ターゲット追加、MySQL Compile ターゲットの強化（`startswith`・`endswith`・`contains` を拒否）、ルールインデクサーの性能改善、`json.pointer_escape` 組み込み関数の追加。

```mermaid
flowchart TD
  A["API リクエスト"] --> B["PEP: input を組み立てる (subject, action, resource, context)"]
  B --> C["OPA Decision API に問い合わせ"]
  C --> D{"ポリシー評価の結果"}
  D -->|"allow true, deny が空"| E["リクエストを許可"]
  D -->|"それ以外"| F["403 Forbidden と理由を記録"]
  G["バンドルサーバー"] -->|"定期ポーリング、署名検証"| H["OPA バンドルローダー"]
  H --> D
  D --> I["決定ログ、PII をマスクして送信"]
```

### 3.5 v1.23.3 のセキュリティ修正 7 件 — 何を防いだか

**v1.23.3（2026-12-16）**はセキュリティ修正 7 件を含むパッチリリースです。1.23.2（2026-12-09）の修正を含めると、この月だけで 8 件です。よく引用される 5 件に加えて、Policy API 保護と最適化ビルドに関する 2 件も押さえる必要があります。

| GHSA | 問題 | 影響範囲 | 実務対応 |
|---|---|---|---|
| GHSA-5g9p-48c5-fv9h | 定数 `glob.match` パターンに対する値にバックスラッシュがあると、ルールインデックスがその規則を飛ばし deny を回避 | 0.13.0〜1.23.2（Wasm・`--disable-indexing` は対象外） | 1.23.3 に上げるまで、マッチ値のバックスラッシュを拒否 |
| GHSA-7f3v-xhx9-r8wj | Wasm で `json.is_valid("true")` が interned ブール値を解放しモジュールのメモリを破壊、以後の無関係なリクエストが誤った結果に | 0.37.0〜1.23.2 でコンパイルした Wasm | 1.23.3 で**再コンパイル**。直接評価・IR は対象外 |
| GHSA-3vxw-p2w9-mgrj | オブジェクト内包表記でハッシュが衝突するキー（`["db","delete"]` と `["delete","db"]`）を上書きすると同じバケットの他のキーが消え、`deny` の参照が fail-open | 1.8.0〜1.23.2、配列・集合・オブジェクトをキーにする内包表記 | 1.23.3。文字列キー・部分ルールは対象外 |
| GHSA-j899-53v3-qr3r | `object.subset` で `super` が配列、`sub` が集合のとき、重複要素が欠けた要素の代わりになって true | 0.43.0〜1.23.2 | 承認リストを `object.subset(input.approvals, set)` で検証しているなら即時更新 |
| GHSA-23v7-jj5x-3vqm | `opa build -O` と複数 entrypoint の組み合わせで、最適化が否定を誤評価 | `-O` ビルド＋entrypoint 複数 | `-O` なしでビルドするか entrypoint ごとにバンドル、更新後に再ビルド |
| GHSA-vr2q-gvqr-8546 | Policy API が `system` パッケージをデフォルト拒否（以前は PUT 権限があれば `system.authz` を定義して認可を乗っ取れた） | 全サーバー | `/v1/policies/<id>` で `system.*` を管理していたなら `server.apis.policy.protected_packages`・`allowed_packages`（起動時に読み込み）を設定 |
| GHSA-9fg8-2894-vcxm | 部分評価・最適化ビルドで `not` にしか使わない変数の defined-check が抜け、書いたポリシーは拒否する入力を最適化ポリシーが許可 | `opa build -O 2` など最適化＋未定義になりうる値 | 最適化なしの評価は対象外。最適化バンドルは更新後に再ビルド |
| （1.23.2）GHSA-3286-9922-cjp3 | 集合値を返す単一値ルールと同じ参照の `contains` ルールが共有 interned 空集合を変異させ、プロセス全体の決定を汚染 | 0.56.0〜1.23.1（interned 経路は 1.5.0〜） | 1.23.2 以上。同じ参照に二つの規則形を置かない |

- 1.23.3 はほかに `golang.org/x/net` v0.64.0 への更新と、オブジェクトキー衝突の修正（`#9742`）を含みます。1.23.1 は OPA バイナリを Go 1.27.5 でビルドし、`klauspost/compress` を 1.20.5 に上げました。
- **セキュリティ修正はエンジンバイナリだけでなくビルド成果物にも及びます。** Wasm バンドルと `-O` 最適化バンドルは旧バージョンで作った成果物自体が脆弱なので、OPA を上げたら同じバージョンで再ビルドします。

### 3.6 OPA・OpenFGA・アプリケーションコードの比較

| 方式 | データ | クエリ | 向いている場合 | 運用負担 |
|---|---|---|---|---|
| Spring Security メソッドセキュリティ | アノテーション、権限文字列 | 単件 | 少数のロール・所有権検査、変更が少ない | ポリシー変更がデプロイと一緒 |
| OPA | バンドル（Rego＋JSON データ） | 属性・コンテキスト評価、任意ロジック | 時刻・金額・IP・規制、複数サービス共通のポリシー | バンドル配布・バージョン・決定ログ |
| OpenFGA | 関係タプル（ストア） | 関係グラフ評価、逆方向クエリ | 共有・継承・メンバーシップが中心 | タプル同期・モデルバージョン・一貫性 |
| 組み合わせ | OpenFGA の関係＋OPA の条件 | 二段階または条件付き関係 | 複雑なエンタープライズ | 両方のコスト |

実務では、**OpenFGA の Check 結果を OPA の `input` に入れて条件を重ねる**か、OpenFGA の条件付き関係で表現できる条件（時刻・IP）だけを関係に付け、組織・金額のようなドメイン属性ポリシーは OPA に置く分割がきれいです。

## 4. Spring Security 7.2 — メソッドセキュリティとカスタム AuthorizationManager

### 4.1 基準線

- 最新パッチは **7.2.1**（2026-12-18）、7.2.0 は 2026-11-20 リリース。Spring Boot 4.2.0（2026-11-20）は Spring Security 7.2.0 と Spring Framework 7.1.0 を管理します。
- 7.1.4・7.0.10 も 2026-12-17 にパッチ更新されました。7.0 ラインは Boot 4.0 と歩むラインです。
- 7.0 は Java 17 以上のベースラインと JSpecify の nullability を導入しました。

### 4.2 リクエスト単位の認可 — SecurityFilterChain

```java
@Bean
SecurityFilterChain apiSecurity(HttpSecurity http) throws Exception {
    http.authorizeHttpRequests(auth -> auth
            .requestMatchers("/actuator/health/**").permitAll()
            .requestMatchers(HttpMethod.GET, "/api/documents/**").hasAuthority("document:read")
            .requestMatchers("/api/admin/**").hasRole("ADMIN")
            .anyRequest().authenticated());
    return http.build();
}
```

- `hasRole("ADMIN")` はデフォルト接頭辞 `ROLE_` を付けて `ROLE_ADMIN` 権限を要求します。`hasAuthority` は文字列をそのまま比較します。
- `AuthorizationManager<RequestAuthorizationContext>` をビーンにして `.access(projectAuthorizationManager)` で付ければ、リクエストパス・パラメーター・ヘッダーを見る認可を入れられます。
- **7.x のロール階層**：`RoleHierarchy` ビーンと `GrantedAuthorityDefaults`（接頭辞変更）ビーンがあれば、`AuthorizeHttpRequestsConfigurer` がその値で `DefaultAuthorizationManagerFactory` を作って使います。メソッドセキュリティ側も `PrePostMethodSecurityConfiguration` が `RoleHierarchy` ビーンを自動注入します（7.2.1 のソースで確認）。特別な理由がなければ、**`RoleHierarchy` ビーンを一つ登録するだけ**で足ります。

### 4.3 メソッドセキュリティ — インターセプター順とアノテーション

`@EnableMethodSecurity` はデフォルトで `@PreAuthorize`・`@PostAuthorize`・`@PreFilter`・`@PostFilter` を有効にし、`@Secured` は `securedEnabled = true`、JSR-250（`@RolesAllowed`）は `jsr250Enabled = true` が必要です。Spring Boot のセキュリティスターターはメソッドセキュリティをデフォルトで有効にしません。

| アノテーション | 実行時点 | 内容 |
|---|---|---|
| `@PreFilter` | メソッド前 | コレクション引数を認可式で絞る |
| `@PreAuthorize` | メソッド前 | 引数と `authentication` で呼び出し可否を決定 |
| `@Secured` / `@RolesAllowed` | メソッド前 | ロール検査（それぞれオプション有効化が必要） |
| `@PostAuthorize` | メソッド後 | `returnObject` で結果オブジェクトの所有権・属性を検査（IDOR 対策） |
| `@PostFilter` | メソッド後 | 返却コレクションを絞る |

- インターセプター順は `AuthorizationInterceptorsOrder` が決めます：`PRE_FILTER` 100 → `PRE_AUTHORIZE` 200 → `SECURED` 300 → `JSR250` 400 → `SECURE_RESULT` 450 → `POST_AUTHORIZE` 500 → `POST_FILTER` 600。この低い順序のため、認可は `@Transactional`（デフォルト `LOWEST_PRECEDENCE`）より先に実行されます。`@EnableMethodSecurity(offset = ...)` で優先度を調整できます。
- 一つのメソッドに複数のアノテーションが付くと、**直列にすべて評価**され AND のように働きます。
- `@PostAuthorize("returnObject.owner == authentication.name")` は取得後のオブジェクトを見て判断するので、結果がないとき（`returnObject == null`）に式がどう評価されるかまでテストします。ふつうは式が失敗して 403 になるのが期待動作です。
- **拒否を例外ではなく値で扱う**：`@HandleAuthorizationDenied(handlerClass = NullMethodAuthorizationDeniedHandler.class)` を付け、`MethodAuthorizationDeniedHandler` をビーン登録すると、拒否された項目に `null` やマスクした値を返せます（6.3+、`@PreAuthorize`・`@PostAuthorize` とメソッドが投げた `AuthorizationDeniedException` の両方に有効）。デフォルトは `AuthorizationDeniedException`（`AccessDeniedException` のサブクラス）を投げることです。

### 4.4 カスタム AuthorizationManager — 6.5 と 7 はソース互換ではない

Spring Security 6.4 で `AuthorizationManager` に `AuthorizationResult` を返す `authorize()` が追加され、`check()` は非推奨になりました。**7.0 で `check()` が削除**されました。6.x で `check(Supplier<Authentication>, T)` を実装したカスタムマネージャーは 7 ではコンパイルできません。

7.2.1 のインターフェースは次の形です。

```java
public interface AuthorizationManager<T> {

    default void verify(Supplier<? extends @Nullable Authentication> authentication, T object) {
        AuthorizationResult result = authorize(authentication, object);
        if (result != null && !result.isGranted()) {
            throw new AuthorizationDeniedException("Access Denied", result);
        }
    }

    @Nullable
    AuthorizationResult authorize(Supplier<? extends @Nullable Authentication> authentication, T object);
}
```

- 実装するメソッドは `authorize()` の一つです。戻り値は `AuthorizationDecision`（true/false）か `ExpressionAuthorizationDecision`（式と詳細）です。`verify()` はデフォルトメソッドで、拒否時に `AuthorizationDeniedException` を投げます。
- 6.5 で `verify()` が `AuthorizationDecision check(...)` を呼んでいたコードを 7 に移すと、`authorize()` が `AuthorizationResult` を返す形になります。`AuthorizationDecision` は `AuthorizationResult` の実装なので true/false の判定ロジックはほとんどそのまま動きますが、`check()` のオーバーライドはシグネチャーが消えるため、ソース非互換です。

**リクエスト単位のカスタムマネージャー**の例です。

```java
public final class ProjectAuthorizationManager
        implements AuthorizationManager<RequestAuthorizationContext> {

    private final ProjectPermissionPolicy policy;

    public ProjectAuthorizationManager(ProjectPermissionPolicy policy) {
        this.policy = policy;
    }

    @Override
    public AuthorizationResult authorize(Supplier<? extends @Nullable Authentication> authentication,
                                         RequestAuthorizationContext context) {
        Authentication user = authentication.get();
        String projectId = context.getRequest().getParameter("projectId");
        if (user == null || !user.isAuthenticated() || projectId == null) {
            return new AuthorizationDecision(false);
        }
        return new AuthorizationDecision(policy.canManage(user, projectId));
    }
}
```

```java
http.authorizeHttpRequests(auth -> auth
    .requestMatchers("/api/projects/**").access(projectAuthorizationManager)
    .anyRequest().authenticated());
```

**メソッド単位**は SpEL からビーンを呼ぶのが簡潔です。

```java
@Component("docPerm")
public class DocumentPermission {

    private final OpenFgaClient fga;

    public DocumentPermission(OpenFgaClient fga) {
        this.fga = fga;
    }

    public boolean canRead(Authentication auth, String documentId) {
        if (auth == null || !auth.isAuthenticated()) {
            return false;
        }
        return fga.check(new ClientCheckRequest()
                .user("user:" + auth.getName())
                .relation("can_read")
                ._object("document:" + documentId)
                .consistency(ConsistencyPreference.HigherConsistency))
            .get()
            .getAllowed();
    }
}
```

```java
@PreAuthorize("@docPerm.canRead(authentication, #documentId)")
public DocumentResponse read(String documentId) { ... }
```

- SpEL の `authentication` は現在の認証オブジェクトです。`@PostAuthorize("@docPerm.canRead(authentication, returnObject.id)")` のように戻り値と組み合わせれば、取得後の所有権検査になります。
- 外部 PDP 呼び出しには必ずタイムアウトを置き、失敗時は **fail-closed**（拒否）にします。例外を「許可」と解釈するヘルパーを作りません。
- 方法は二つです。① 上の SpEL ビーン呼び出し、② `AuthorizationManagerFactory<MethodInvocation>` を実装して `hasRole`・`authenticated` などの標準マネージャーまでカスタマイズする。`DefaultAuthorizationManagerFactory<MethodInvocation>` に委譲し、`AuthorizationManagers.anyOf(...)` で組み合わせるのが公式ドキュメントの「Customizing Authorization Managers」パターンです。

### 4.5 RoleHierarchy と rolePrefix — 7.0 で非推奨

`AbstractSecurityExpressionHandler.setRoleHierarchy()` は **7.0 で非推奨**（`@Deprecated(since = "7.0")`）になりました。7.1 ではありません。代替は `DefaultAuthorizationManagerFactory` にロール階層と接頭辞を載せることです。

```java
@Bean
RoleHierarchy roleHierarchy() {
    return RoleHierarchyImpl.withRolePrefix("ROLE_")
            .role("ADMIN").implies("EDITOR")
            .role("EDITOR").implies("VIEWER")
            .build();
}

@Bean
DefaultAuthorizationManagerFactory<MethodInvocation> methodSecurityAuthorizationManagerFactory(
        RoleHierarchy roleHierarchy) {
    var factory = new DefaultAuthorizationManagerFactory<MethodInvocation>();
    factory.setRoleHierarchy(roleHierarchy);
    factory.setRolePrefix("ROLE_");
    return factory;
}
```

- `RoleHierarchy` ビーンを登録するだけで、Web（`AuthorizeHttpRequestsConfigurer`）とメソッドセキュリティ（`PrePostMethodSecurityConfiguration`）の両方が自動で利用します。上の二つ目のビーンは `rolePrefix` の変更や `additionalAuthorization`（例：MFA 必須）のような追加設定が必要なときだけ置きます。
- `RoleHierarchyImpl.fromHierarchy("ROLE_ADMIN > ROLE_EDITOR\nROLE_EDITOR > ROLE_VIEWER")` のように文字列でも作れます。階層が深いほど `hasRole` の権限解決が広がるので、テストで固定します。
- HTTP 側を完全に制御したい場合は `AuthorizationManagerFactory<RequestAuthorizationContext>` ビーンを登録します。`AuthorizeHttpRequestsConfigurer` はこの型のビーンがないときだけ `RoleHierarchy`・`GrantedAuthorityDefaults` からデフォルトファクトリーを作ります。

### 4.6 プロキシの落とし穴と 403 の扱い

- **self-invocation**：同じクラスの別メソッドから `this.read(id)` と呼ぶとプロキシを通らず、`@PreAuthorize` が実行されません。コントローラー・サービスの境界を越えるか、別ビーンに分けます。
- **private・final・static メソッドと final クラス**：AOP プロキシがオーバーライドできないため、アノテーションが無視されることがあります。public のインスタンスメソッドに付けます。
- **インターフェースか実装クラスか**：メソッドセキュリティのアノテーションは実装クラスのメソッドに付けるのが安全です。JDK 動的プロキシと CGLIB の設定で探索経路が変わり、インターフェースには `-parameters` がないため引数名 SpEL（`#id`）が失敗することがあります。`@EnableMethodSecurity(mode = AdviceMode.ASPECTJ)` でコンパイル時ウィービングを使えば self-invocation も捕まえられますが、ビルド設定が複雑になります。
- **`@Transactional` との順序**：デフォルトの順序のおかげで認可がトランザクションより先に開きます。逆にトランザクションを先に開くと、拒否されたリクエストもコネクションとトランザクションを握ってロールバックする必要があり、おすすめしません。
- **403 レスポンスの形**：メソッドセキュリティが投げた `AuthorizationDeniedException` は `AccessDeniedException` のサブクラスなので、サーブレットでは `ExceptionTranslationFilter` が `AccessDeniedHandler` に渡します。403 を RFC 9457 Problem Details にするには、`AccessDeniedHandler` から `handlerExceptionResolver` に委譲します（[Spring Boot の例外処理と Problem Details の実践設計](/ja/posts/spring-boot-error-handling-problem-details/)）。
- **非同期・リアクティブ**：`@Async` に渡したスレッドには `SecurityContext` が伝播しないので、`DelegatingSecurityContextExecutor` やコンテキスト伝播設定が必要です。WebFlux では `@EnableReactiveMethodSecurity` と `ReactiveAuthorizationManager` を使い、リアクティブチェーンの中で `block()` を呼びません。

```mermaid
sequenceDiagram
  participant C as コントローラー
  participant P as Spring AOP プロキシ
  participant I as BeforeMethodInterceptor
  participant M as カスタム AuthorizationManager
  participant FGA as OpenFGA
  C->>P: documentService.read(id)
  P->>I: PreAuthorize インターセプト
  I->>M: authorize(authentication, methodInvocation)
  M->>FGA: Check user:sub, can_read, document:id
  FGA-->>M: allowed
  alt 許可
    M-->>I: AuthorizationDecision true
    I-->>P: メソッド実行へ進む
    P-->>C: 戻り値
  else 拒否
    M-->>I: AuthorizationDecision false
    I-->>P: AuthorizationDeniedException
    P-->>C: ExceptionTranslationFilter が 403 を処理
  end
```

## 5. PostgreSQL RLS の性能の落とし穴とインデックス設計パターン

### 5.1 基本は前の記事に、この章は性能

[マルチテナンシーの実践設計](/ja/posts/multitenancy-architecture-design/)で RLS の基本を扱いました。`ENABLE`＋`FORCE`、テーブル所有者ではない実行時ロール、`SET LOCAL` または `set_config(..., true)`、`NULLIF(current_setting('app.tenant_id', true), '')::uuid`、ポリシー式をスカラーサブクエリ `(SELECT ...)` で包んで `InitPlan` にする、までです。この章はその上で、**ポリシー式が行ごとに評価される、あるいはインデックスを使えなくなる五つの落とし穴**を実測値とともに整理します。

### 5.2 落とし穴 1 — PL/pgSQL 関数のデフォルト VOLATILE

```sql
CREATE OR REPLACE FUNCTION app.current_tenant() RETURNS uuid
LANGUAGE plpgsql AS $$
BEGIN
  RETURN NULLIF(current_setting('app.tenant_id', true), '')::uuid;
END $$;

CREATE POLICY tenant_isolation ON documents
  USING (tenant_id = app.current_tenant());
```

PostgreSQL で関数のデフォルトの揮発性は `VOLATILE` です。オプティマイザーは `VOLATILE` 関数が行ごとに違う値を返しうるとみなし、ポリシー式を**行ごとに**呼び出します。大きなテーブルでこの形は **1,877 ms** かかりました。同じ関数を `STABLE` と宣言するか、`(SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid)` のスカラーサブクエリにインライン化すると **14.5 ms** に縮まりました。

- `STABLE` は「一つの文の中では同じ結果」という約束です。トランザクション開始時に決めた `current_setting('app.tenant_id')` は文の中で変わらないので、`STABLE` は正確です。逆に呼び出しごとに変わる関数（シーケンス、外部状態）に `STABLE` を付けると誤った表示になります。
- PL/pgSQL 自体の呼び出しオーバーヘッドもあるので、可能ならポリシー式に SQL 式を直接書き、関数を使うなら `STABLE`・`SQL` 言語を検討します。`EXPLAIN (ANALYZE, BUFFERS)` で `InitPlan` が見えるか確認します。

### 5.3 落とし穴 2 — メンバーシップサブクエリより、リクエスト開始時の単一値

```sql
-- 避けたい形: ポリシーがリクエストごとにメンバーシップを再確認する
CREATE POLICY tenant_member ON documents
  USING (
    tenant_id IN (
      SELECT m.tenant_id FROM memberships m
      WHERE m.user_id = current_setting('app.user_id', true)::uuid
    )
  );
```

この形は **80 ms** かかりました。一方、リクエスト開始時にユーザーがアクティブテナントのメンバーかをアプリケーション（またはセッション設定段階）で一度検証し、`app.tenant_id` に**単一の uuid** を入れて、ポリシーが `tenant_id = (SELECT ...::uuid)` だけを比較すれば **0.30 ms** です。

- ポリシーが「単一値との等値比較」になると、`(tenant_id, ...)` 先頭インデックスの Index Cond として使われます。メンバーシップの `IN` サブクエリは行ごとの SubPlan やセミジョインとして残り、インデックス経路を妨げます。
- ユーザーが複数テナントに属する場合は、そのリクエストで選んだテナント一つだけを `app.tenant_id` に入れ、メンバーシップはリクエスト認証の段階で検証します。テナントを切り替えるリクエストは新しいトランザクションで入れ直します。
- このメンバーシップ検証は RLS とは別に、**API 層のテナント境界検査**でもあります。トークンの `tenant_id` をそのまま信じず、アクティブテナントへの所属を確認します。

### 5.4 落とし穴 3 — LEAKPROOF と非 leakproof な条件

PostgreSQL ドキュメントは RLS ポリシーについてこう書いています。「この式は、ユーザーのクエリから来るあらゆる条件や関数より**行ごとに先に**評価される。（この規則の唯一の例外は leakproof 関数で、情報を漏らさないことが保証されており、オプティマイザーが行セキュリティ検査より先に適用することはできる。）」

- ユーザーのクエリの `WHERE lower(customer_email) = ...` や `WHERE customer_email LIKE 'kim%'` に使う `lower()` と `LIKE`（`~~`）は **leakproof ではありません**。そのためオプティマイザーはこの条件をポリシー検査より前に引き上げられず、email インデックスで先に絞れません。ポリシーのテナントインデックスで走査した後に `Filter` で email を絞ることになり、大きなテナントで **34〜45 ms** かかりました。
- 解決 1 — **生成カラム＋等値比較**：`lower()` を書き込み時に移した `customer_email_lower` 生成カラムにインデックスを作り、クエリも `customer_email_lower = $1`（パラメーターはすでに小文字）にします。等値演算子は leakproof なのでインデックス条件としてポリシーの前に置け、**0.25 ms** に縮まりました。
- 解決 2 — **`text_pattern_ops` と範囲演算子**：`customer_email text_pattern_ops` インデックスを作り、接頭辞検索を `customer_email ~>=~ 'kim' AND customer_email ~<~ 'kim' || chr(127)` のような範囲演算子で書きます。`~>=~`・`~<~` は leakproof なのでポリシーの前でインデックスを使え、**0.30 ms** でした。
- **自作関数を `LEAKPROOF` と表示するのは禁止に近いです。** leakproof はエラーメッセージやタイミングで他の行の情報が漏れないという約束で、誤るとポリシー回避につながります。スーパーユーザーしか設定できないので、一般のアプリロールには与えられません。

### 5.5 落とし穴 4 — 管理者バイパスの CASE は Filter に落ちる

```sql
-- 避けたい形: CASE WHEN がポリシーをインデックス不可能な条件にする
CREATE POLICY tenant_or_admin ON documents
  USING (
    CASE WHEN current_setting('app.is_admin', true) = 'true' THEN true
         ELSE tenant_id = (SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    END
  );
```

- `CASE WHEN` は `tenant_id = ...` のような単純な不等式ではなく条件式なので、オプティマイザーはインデックス条件として使えず、**スキャン後の Filter** として評価します。管理者リクエストはテーブル全体を読むことになり、一般リクエストもポリシーが唯一のテナント条件ならインデックスの利点を失います。
- 解決は二層です。① アプリケーションのクエリは常に明示的な `WHERE tenant_id = ?` を付けます（Hibernate `@TenantId` やリポジトリ条件）。② 管理者のクロステナント経路は `CASE` ではなく**別ロールと別ポリシー**に分けます。`CREATE POLICY ... TO app_role` のようにポリシーをロールに紐づければ、一般ロールと管理者ロールは別のポリシーを受け取ります。
- 管理者経路は監査ログを残し、一般リクエストと同じコネクションプールを共有するときはセッション変数が混ざらないよう `SET LOCAL`・`set_config(..., true)` だけを使います。

### 5.6 落とし穴 5 — セッション汚染と fail-closed

- `SET`（セッション）は PgBouncer の transaction pooling では禁止です。コミット・ロールバック後もセッションに残り、次のリクエストが引き継ぎます。トランザクションの中で `SET LOCAL` または `set_config('app.tenant_id', ?, true)` を使います（[マルチテナンシーの実践設計](/ja/posts/multitenancy-architecture-design/)の 2.4 節）。
- 一度でも `SET` したセッションでは、`current_setting('app.tenant_id', true)` は `RESET`・`DISCARD ALL` の後でも `NULL` ではなく `''` を返します。そのためポリシーごとに `NULLIF(..., '')` が必要です。抜けると `invalid input syntax for type uuid: ""` になり、`COALESCE` で既定値を与えると空文字列が通ってしまいます。
- **fail-closed** は、ポリシーが `tenant_id = NULL` と評価されて 0 行になる動作です。ポリシーに `COALESCE(..., 'default')` のようなフォールバックを入れません。`WITH CHECK` を明示して、別テナントへの INSERT・UPDATE も止めます。
- RLS はテーブル単位の防御線です。**オブジェクト単位の共有（ReBAC）を RLS で表そうとすると**、行ごとに ACL 結合が必要になり性能が崩れます。テナント境界は RLS、オブジェクト・関係単位は OpenFGA や OPA に分けるのが正解です。

### 5.7 インデックスパターンの整理

| ポリシー／条件 | インデックス | プランで確認する点 |
|---|---|---|
| `tenant_id = (SELECT ...::uuid)` | `(tenant_id, ...)` 複合インデックスの先頭 | Index Cond に `tenant_id`、InitPlan がある |
| 大文字小文字を無視した等値 `lower(email) = ?` | `customer_email_lower` 生成カラム＋B-Tree | Index Cond に生成カラム、`Rows Removed by Filter` が減る |
| 接頭辞検索 `email LIKE 'kim%'` | `email text_pattern_ops`＋`~>=~`・`~<~` | 範囲の Index Cond、非 leakproof 関数なし |
| ユニーク制約 | `UNIQUE (tenant_id, invoice_no)` のようにテナントキーを含む | テナントごとの一意で全体衝突なし |
| 部分取得 | `(tenant_id, created_at DESC) WHERE deleted_at IS NULL` | 部分インデックスの述語がクエリと一致 |

- ポリシーの中で `tenant_id::text = ...` のようにカラムを関数で包むとインデックスを使えません。カラムの型のまま比較します。
- すべてのプラン確認は `EXPLAIN (ANALYZE, BUFFERS)` で行います。`Index Cond` にテナントがあるか、`Rows Removed by Filter` が大きくないか、`InitPlan` があるか、ループ（`loops`）が行ごとに回っていないかを見ます。インデックス設計一般は [PostgreSQL インデックスの実践設計](/ja/posts/postgresql-index-design/)を参照してください。
- インデックスを増やすと書き込みコストが増え、HOT 更新が減ります。テナントキーを含む複合インデックスは数から最小限にします。

## 6. 層ごとの認可アーキテクチャ、運用と移行チェックリスト

### 6.1 層ごとの防御線

| 層 | やること | やってはいけないこと |
|---|---|---|
| ゲートウェイ・エッジ | 認証の有無、パスアクセス、レート制限、トークン署名検証 | オブジェクト単位の所有権判断 |
| HTTP セキュリティ（`SecurityFilterChain`） | パス・メソッド単位の権限、CSRF・CORS | DB 照会なしに複雑な関係評価 |
| メソッドセキュリティ | 行動・オブジェクト単位の認可（PDP 呼び出し） | テナント隔離の唯一の防御線になること |
| データ（RLS・クエリフィルター） | テナント境界、`tenant_id` の強制 | オブジェクト共有関係の計算 |

防御線は**層ごとに同じ事実を違う方法で確認**します。トークンには `tenant_id` があり、サービスはアクティブテナントへの所属を検証し、SQL は明示的な `WHERE tenant_id = ?` を付け、RLS が最後に止めます。一層が破られても次が止め、どの層が止めたかを監査ログに残します。

### 6.2 キャッシュと一貫性

- **リクエスト内キャッシュ**：同じリクエストで同じ (user, relation, object) の Check を何度も呼ばないよう、リクエストスコープのメモを持ちます。
- **共有キャッシュ**：Redis に決定をキャッシュするときは、キーにテナントとポリシーバージョン（OpenFGA `authorization_model_id`、OPA バンドル revision）を含めます。キー設計は [Redis キャッシュの実践設計](/ja/posts/redis-cache-design/)の無効化パターンに従います。
- **否定（拒否）キャッシュはとくに短く**します。付与直後に「拒否」キャッシュが残ると、新しく得た権限を使えません。逆に「許可」キャッシュは剥奪直後に危険なので、書き込み・剥奪イベントで無効化します。
- **元データの書き込み直後**は、OpenFGA `HIGHER_CONSISTENCY`、OPA 最新バンドル revision の確認、キャッシュ無効化後の再取得のどれかを明示的に選びます。

### 6.3 監査と観測

- 決定ごとに**誰が・何を・どのリソースに・許可/拒否・理由・ポリシーバージョン・相関 ID** を残します。OpenFGA は Expand と Check の結果だけでは「なぜ」が足りないので、モデルテストと併せて決定ログを残します。OPA の決定ログ（decision logs）は `input` が丸ごと入りうるので、先に **PII マスク規則**（`mask_rule`）を決めます。
- 拒否率・PDP 遅延・タイムアウト・fail-closed 回数をメトリクスにし、PDP 呼び出しをトレーススパンにします（[OpenTelemetry 分散トレーシングの実践設計](/ja/posts/opentelemetry-distributed-tracing-design/)）。
- 監査ログは append-only ストレージに置き、運用者が削除・修正できないようにします。

### 6.4 移行 — RBAC からハイブリッドへ

1. **決定ポイントの棚卸し**：コードに散らばった `hasRole`・`isOwner`・`if (userId.equals(...))` を集め、ロール・権限マトリックスとオブジェクト所有権を文書化します。
2. **新 PDP をシャドーモードで**：実際の決定は既存コードが下し、新しい OpenFGA/OPA の決定も呼んで差分だけログで比べます。不一致率と理由を見てから切り替えます。
3. **データのバックフィル＋二重書き込み**：既存の `owner_id`・`project_members` からタプルを作り、ドメイン書き込みとタプル書き込みをアウトボックスで結びます。冪等書き込み（`on_duplicate: "ignore"`）と再調整ジョブを先に用意します。
4. **エンドポイント単位の切り替え**：フィーチャーフラグで一経路ずつ PDP 決定を有効にします。失敗時は前の経路に戻せる必要があります。
5. **モデルバージョン管理**：OpenFGA モデルは新バージョンの追加だけで、アプリケーションのデプロイに `authorization_model_id` を固定します。OPA バンドルは署名済み revision とロールバック用の前バンドルを一緒に保管します。

### 6.5 チェックリスト

- [ ] 認証（401）と認可（403/404）をレスポンスで区別し、隠すべきリソースは 404 で返す
- [ ] ロール・関係・条件のどれが決定を左右するか文書化し、モデル選択の根拠がある
- [ ] オブジェクト単位のアクセス（IDOR）を `@PostAuthorize`・PDP・クエリフィルターのどこで止めるか決めた
- [ ] PDP 呼び出しにタイムアウトがあり、失敗時は fail-closed である
- [ ] トークンのクレームをリアルタイム権限と誤解せず、剥奪・変更の経路がある
- [ ] テナント境界を RLS・明示的 WHERE・セッションコンテキストで二重に確認する
- [ ] RLS ポリシー関数は `STABLE` かスカラーサブクエリで `InitPlan` になり、`EXPLAIN (ANALYZE, BUFFERS)` で確認した
- [ ] 非 leakproof の条件（`lower()`、`LIKE`）がポリシーの後ろに押されないよう、生成カラムや演算子パターンを使った
- [ ] OpenFGA・OPA・Spring Security を最新パッチに上げ、Wasm・`-O` バンドルは再ビルドした
- [ ] 決定ログにポリシー・モデルバージョンと相関 ID が残り、PII マスクが適用される

認可は「ロールがあるか」を問う一行の検査ではなく、**どの事実を、どの層で、どのモデルで確認するかを決める仕事**です。RBAC で粗い扉を守り、オブジェクト単位は ReBAC で解き、条件は OPA や条件付き関係で重ね、最後は RLS がデータで止める——そうすると争点はエンジンの選択ではなく、その決定をどれだけ一貫して説明し監査できるかに移ります。
