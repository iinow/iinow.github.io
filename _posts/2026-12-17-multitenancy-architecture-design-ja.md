---
layout: post
title: "マルチテナンシー実務設計：分離モデルからPostgreSQL RLS、Hibernate 7、キャッシュ分離まで"
summary: "サイロ・ブリッジ・プールの3モデルを費用で比べ、PostgreSQL RLSのFORCE・NULLIF・SET LOCALの落とし穴、Hibernate 7 @TenantIdの限界、キャッシュ・ロック・S3キーの分離まで実務目線で整理します。"
image: /img/og/multitenancy-architecture-design-ja.png
image_alt: "マルチテナンシー実務設計：分離モデルからPostgreSQL RLS、Hibernate 7、キャッシュ分離まで"
category: 開発
lang: ja
ref: multitenancy-architecture-design
permalink: /ja/posts/multitenancy-architecture-design/
---

<dl class="facts">
  <div><dt>分離モデル</dt><dd>3モデル</dd></div>
  <div><dt>テナント設定</dt><dd>SET LOCAL</dd></div>
  <div><dt>プランナ</dt><dd>InitPlan</dd></div>
  <div><dt>防御層</dt><dd>2重</dd></div>
</dl>

## 「A社の管理画面にB社の請求書が出ていました」

SaaSを運用していると、一度は聞く報告です。すべてのテーブルに `tenant_id` があり、参照APIには条件が付いていました。ところが精算レポートを急いで `JdbcTemplate` で書き、`where tenant_id = ?` を落としました。1ページ目は自社の請求書が新しい順に並んでいたので誰も気づかず、2ページ目に他社の請求書番号が出てきました。

原因をたどると、漏れている箇所は一つではありませんでした。

1. **レポートのクエリ** — JPAが生成したSQLではなく手書きだったため、テナント条件がありませんでした。
2. **Redisのキャッシュキー** — `invoice:list:page:2` のようにテナントなしで作ったキーにA社の結果が入り、B社のリクエストがそのキーに当たりました。
3. **非同期のエクスポートジョブ** — `@Async` で渡されたスレッドには `ThreadLocal` のテナントがなく、リゾルバがnullを受け取って先頭のテナントへフォールバックしました。

マルチテナンシーは「テーブルに `tenant_id` 列を足した」では終わりません。**同じ事実（このリクエストはどのテナントか）を複数の層がそれぞれ別の方法で覚えており、層ごとに別の仕方で漏れます。** この記事では、3つのデータ分離モデルを実際の費用で比較し、PostgreSQL RLSを第2の防衛線として正しく張る方法、Hibernate 7とSpring Boot 4での実装、そしてDBの外（キャッシュ・ロック・レート制限・ファイル・ログ）の分離まで順に整理します。

インデックスの設計は[PostgreSQLインデックス実務設計](/ja/posts/postgresql-index-design/)、スキーマ変更は[無停止スキーママイグレーション](/ja/posts/zero-downtime-schema-migration/)、キャッシュは[Redisキャッシュ実務設計](/ja/posts/redis-cache-design/)、コネクションプールは[タイムアウトとコネクションプール実務設計](/ja/posts/timeout-and-connection-pool-design/)、エンティティの取得方法は[JPA N+1とフェッチ戦略実務設計](/ja/posts/jpa-n-plus-one-and-fetch-strategy/)と合わせて読むとつながります。

## 1. データ分離モデル — サイロ / ブリッジ / プール

### 1.1 3つのモデルと実際の費用

| モデル | データの置き場所 | 分離の強さ | 高くつくもの | 向く状況 |
|---|---|---|---|---|
| **サイロ**（database-per-tenant） | テナントごとにDBインスタンス | 物理的に完全分離 | テナント数に比例するプール・バックアップ・監視・マイグレーション | 規制や契約が物理分離を要求、大口顧客が少数 |
| **ブリッジ**（schema-per-tenant） | 1つのDB内にテナントごとのスキーマ | スキーマ単位で分離 | スキーマ数分のDDL・カタログ肥大・`search_path` の切り替え | テナントが数百〜数千、中程度の分離 |
| **プール**（共有テーブル＋識別子） | 1スキーマ・1テーブルに `tenant_id` | 行単位（アプリとDBポリシーに依存） | 条件漏れがそのまま漏洩、ノイジーネイバー | テナントが数万単位、セルフサービス登録 |

**サイロの本当の費用はストレージではなくコネクションです。** テナントごとにプールを持てば、コネクション数はテナント数に比例します。1,000テナントに各10本なら10,000本で、PostgreSQLの `max_connections` の既定値は100です（コネクションごとにプロセスを持つため、実際の上限は数百程度）。結局PgBouncerのようなプーラが前提になり、「テナントID → DataSource」のルーティング、バックアップ・復旧・アップグレードをN回繰り返す運用が付いてきます。その代わり、障害・バックアップ・復旧の範囲がテナント1つに切れ、テナントごとに異なるスキーマバージョンを許せます。

**ブリッジは切り替えで静かに漏れるモデルです。** 同じコネクションを複数テナントで共有するので、取り出すときに `SET search_path` または `Connection.setSchema(...)` で切り替え、**返すときに必ず戻す**必要があります。戻さなければ次のリクエストが他人のスキーマを見ます。スキーマが数千を超えると `pg_class` や `pg_attribute` といったカタログが大きくなり、同じDDLをスキーマごとに繰り返すFlywayやLiquibaseのマイグレーション時間が線形に積み上がります。`search_path` が変わると、そのセッションにキャッシュされた実行計画も無効になり、計画を作り直します（非修飾名が別のテーブルを指すようになるため）。さらにスキーマごとにシーケンスが別にできるので**IDはグローバル一意になりません** — キャッシュキー・ログ・キューメッセージにテナントIDを必ず付けるべき理由が、ここでもう一度出てきます。

**プールは最も安く、最も危険です。** スキーマ変更は1回、コネクションプールも1つ、テナント追加は `INSERT` 1行です。代わりに、条件を落としたその1行がそのまま漏洩になり、1テナントの大量書き込みが共有バッファ・ロック・コネクションを食いつぶす**ノイジーネイバー**問題が常に付きまといます。冒頭の事故はこのモデルの典型的な失敗です。

### 1.2 選び方

```mermaid
flowchart TD
  A["分離モデルの選択"] --> B{"規制や契約が<br/>物理分離を<br/>要求するか?"}
  B -->|"はい"| C["サイロ<br/>テナントごとにDB"]
  B -->|"いいえ"| D{"テナント数が<br/>数万以上か?"}
  D -->|"はい"| E["プール<br/>tenant_id + RLS"]
  D -->|"いいえ"| F{"テナントごとの<br/>スキーマ版・拡張が<br/>必要か?"}
  F -->|"はい"| G["ブリッジ<br/>schema-per-tenant"]
  F -->|"いいえ"| E
  C --> H["どのモデルでも<br/>第2の防衛線は必要"]
  G --> H
  E --> H
```

実務では一つだけを選ばないことも多いです。基本はプールに置き、契約上どうしても物理分離が要る大口顧客だけサイロに出すハイブリッドです。このとき**両方の経路が同じコードを通る**必要があり、「このリクエストはどちらのモデルか」はサービスメソッドではなくルーティング層で決めます。判断がサービスごとに散らばった瞬間が、漏洩箇所になります。

## 2. PostgreSQL RLS — 第2の防衛線を正しく張る

プールモデルでアプリ側の条件漏れを止める最後の層が**行レベルセキュリティ（RLS）**です。ただしRLSは「有効にすれば済む機能」ではなく、1か所を間違えると静かに0行になるか、そのテーブルの全クエリがエラーになる機能です。順に見ていきます。

### 2.1 有効にするだけでは足りない — ENABLE、FORCE、ロール

```sql
ALTER TABLE invoice ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice FORCE  ROW LEVEL SECURITY;   -- テーブル所有者にもポリシーを適用
```

`ENABLE` だけでは**テーブル所有者はポリシーを回避**します。運用ではアプリがテーブル所有者のアカウントで接続することが多いため、`ENABLE` だけで「RLSを有効にした」と信じている構成がよくあります。`FORCE` を付けると所有者もポリシーの対象になります。

より安全なのは**テーブル所有者ではない別の実行ロールで接続する**構成です。そのロールが `SUPERUSER` であったり `BYPASSRLS` 属性を持っていたりするとポリシーは丸ごと無視されるので、確認します。

```sql
SELECT rolname, rolsuper, rolbypassrls
FROM pg_roles
WHERE rolname = 'app_rw';    -- どちらも false であること
```

RLSの有効化とポリシー作成は**テーブル所有者だけ**ができます。そのためマイグレーション用ロール（所有者）と実行ロール（ポリシーの対象）を分ける構成が自然です。

### 2.2 USING と WITH CHECK、デフォルト拒否

ポリシーが一つもない状態でRLSを有効にすると**デフォルト拒否**です。行は見えず、変更もできません。障害に見えますが、最も安全な既定値です。

```sql
CREATE POLICY tenant_isolation ON invoice
  FOR ALL
  USING      (tenant_id = (SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid))
  WITH CHECK (tenant_id = (SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid));
```

- **`USING`** — 既存の行を読み取り・更新・削除の対象として選ぶときのフィルタです。
- **`WITH CHECK`** — `INSERT` や `UPDATE` で**新しく作られる行**の検証です。省略すると `USING` と同じ式が適用され、他人のテナントの行を自分のテナントに書き換えるUPDATEがここで止まります。
- 複数のポリシーは既定で**OR（permissive）**、`AS RESTRICTIVE` は**AND**で結合されます。
- **`TRUNCATE` と `REFERENCES`（外部キー）はRLSの対象外です。** 実行ロールに `TRUNCATE` 権限があれば、テナントを区別せずテーブルが空になります。権限自体を外します。
- ポリシー式は利用者のクエリ条件より**先に**評価されます。例外は `leakproof` とマークされた関数だけで、オプティマイザがその関数だけを先に評価できます。

### 2.3 current_setting と空文字の罠

テナントIDはセッション変数（カスタムGUC）で渡すのが標準的です。`current_setting('app.tenant_id', true)` の第2引数 `missing_ok = true` は「設定がなければエラーではなく `NULL` を返す」という意味です。これを外すと未設定時に `unrecognized configuration parameter` になります。

そして実務で最も多く引っかかる罠がここにあります。

> **あるセッションでその名前を一度でも `SET` したあとは、コミット・ロールバック・`RESET`・`DISCARD ALL` を経ても `current_setting('app.tenant_id', true)` は `NULL` ではなく空文字 `''` を返します。**

GUCはNULLを値として認めないためです。その結果、次の2つが静かに食い違います。

- `''::uuid` のキャストは `invalid input syntax for type uuid: ""` で失敗します。ポリシーに直接キャストを書くと、そのコネクションが一度でもテナントを運んだあとからは**テーブルのすべてのクエリが失敗**します。メッセージにテーブル名もポリシー名も出ないため、原因にたどり着きにくいエラーです。
- `current_setting(...) IS NULL` で「テナントなし」を判定したり、`COALESCE(current_setting(...), 'fallback')` で既定値を与えたりするコードは、**空文字を通してしまいます**。フォールバックは永久に効きません。

解決は一つです。**読むたびに `NULLIF(..., '')` で包み、「未設定」の2つの表記を1つにします。** コネクションプールは定義上「その名前を一度見たセッション」を返すので、開発環境の新しいセッションでは再現せず、本番だけで起きます。

もう一点、`current_setting` は `text` を返します。`uuid` 列と比べるにはキャストが必要で、忘れるとポリシー作成時に `operator does not exist: uuid = text` で拒否されます。

### 2.4 SET LOCAL と PgBouncer — セッションに残さない

テナントをセッションに載せる方法は2つあり、そのうち1つはプーリング環境で漏洩です。

```sql
SET app.tenant_id = '...';                        -- セッション単位: 危険
SET LOCAL app.tenant_id = '...';                  -- トランザクション単位: 安全
SELECT set_config('app.tenant_id', $1, true);      -- トランザクション単位 + パラメータバインド: 推奨
```

- `SET`/`RESET` は**セッション単位**です。コネクションがプールに戻り、別テナントのリクエストがそのコネクションを借りると、前のテナントのコンテキストがそのまま残ります。
- PgBouncerの**トランザクションプーリング**ではサーバコネクションがトランザクション単位で再割り当てされるため、公式の機能表で `SET`/`RESET` は**「Never」**と書かれています。値が残るのではなく、次のクライアントが他人の値を引き継ぐ形になります。
- 必ず**明示的なトランザクションの中で** `SET LOCAL` か `set_config(..., true)` を使います。`set_config` の第3引数が `true` ならトランザクションローカルで、値はパラメータとしてバインドされるので文字列連結も不要です。
- 自動コミット状態の `SET LOCAL` は、その1文だけのトランザクションで終わるため**何の効果もありません**。「設定したのに0行」のよくある原因です。

```mermaid
sequenceDiagram
    participant W as ウェブリクエスト
    participant S as サービス層
    participant J as Hibernate
    participant P as PgBouncer
    participant D as PostgreSQL
    W->>S: アクセストークンから tenantId を確定
    S->>J: トランザクション開始
    J->>P: コネクションを要求
    P->>D: サーバコネクションを1本割り当て
    J->>D: SELECT set_config('app.tenant_id', $1, true)
    Note over D: トランザクションローカルの値、コミットかロールバックで消える
    J->>D: select ... from invoice where ...
    D-->>J: 該当テナントの行だけを返す
    J->>P: COMMIT
    P->>D: コネクションを回収し、セッション値は既定に戻る
    Note over P,D: 同じコネクションが次のテナントに使われてもコンテキストはない
```

### 2.5 インデックスとプランナ — ポリシーが遅くなる箇所

RLSを有効にした直後に「急に遅くなった」と言われるときは、ポリシー式の形が原因であることがほとんどです。

- **スカラーサブクエリで包む。** `tenant_id = current_setting(...)::uuid` のように条件へ直接関数を書くと、行ごとに `SubPlan` として評価し直す計画になります。`(SELECT NULLIF(current_setting(...), '')::uuid)` と包むと、クエリごとに1回だけ評価する `InitPlan` へ引き上げられます。計画の形はバージョンや統計で変わるので、`EXPLAIN (ANALYZE, BUFFERS)` で確認してください。
- **`tenant_id` をインデックスの先頭に置く。** インデックスが `(created_at)` だけだと、テナントの条件がインデックス条件にならずヒープで捨てられます。小さなテナントの検索が大きなテナントの行まで走査するノイジーネイバーになります。`(tenant_id, created_at DESC)` の複合インデックスが基本で、一意制約も `UNIQUE (tenant_id, invoice_no)` にしてテナント内だけで一意にします。
- **ビューの後ろに隠さない。** PostgreSQLのビューは既定が `security_invoker = false` で、**ビュー所有者の権限とビュー所有者のRLS**で実行されます。PG 15以降では `WITH (security_invoker = true)` を指定して、呼び出し側のポリシーを効かせます。行を絞るビューなら `security_barrier` も検討します。
- 大きなテナントだけ `PARTITION BY LIST (tenant_id)` で切り出す構成も同じ問題を別の形で解きます。パーティションプルーニングとポリシー式が交わる点は必ず `EXPLAIN` で確認します。

## 3. Hibernate 7 と Spring Boot 4

### 3.1 2つのSPI

Hibernate 7（`7.4.x` 系）はマルチテナンシー用の契約を2つ提供し、どちらもテナント識別子の型がジェネリクスです。

| 契約 | パッケージ | 役割 | 使うモデル |
|---|---|---|---|
| `CurrentTenantIdentifierResolver<T>` | `org.hibernate.context.spi` | 現在のスレッドのテナントIDを決める | すべて |
| `MultiTenantConnectionProvider<T>` | `org.hibernate.engine.jdbc.connections.spi` | テナント別のコネクションを渡す | サイロ、ブリッジ |

リゾルバでは2つを決められます。

- `validateExistingCurrentSessions()` — `true` にすると、すでに開いているセッションのテナントと今回解決した値が違うときに `TenantIdentifierMismatchException` を投げます。「1リクエストの途中でテナントが変わる」事故を開発段階で捕まえられます。
- `isRoot(T)` — 既定は `false` です。すべてのパーティションにアクセスするルートテナントを表すときに使います。

7.xでは `MultiTenantConnectionProvider` に読み取りレプリカ用の `getReadOnlyConnection(T)`・`releaseReadOnlyConnection(T, Connection)`（7.2）と、スキーマや読み取り専用モードを自分で扱うかを伝える `handlesConnectionSchema()`・`handlesConnectionReadOnly()` が加わりました。コネクションを直接触るプロバイダなら、これらの値を正直に返してHibernateに同じ仕事を二度させないようにします。

### 3.2 Spring Boot 4 での登録

Spring Boot 4ではこのコールバックのパッケージが変わりました。**`org.springframework.boot.hibernate.autoconfigure.HibernatePropertiesCustomizer`** です（3.xの `org.springframework.boot.autoconfigure.orm.jpa` の下ではありません）。

```java
@Configuration
class MultiTenancyConfig implements HibernatePropertiesCustomizer {

    private final TenantIdentifierResolver resolver;               // CurrentTenantIdentifierResolver<String>
    private final MultiTenantConnectionProvider<String> provider;  // サイロ・ブリッジのみ

    MultiTenancyConfig(TenantIdentifierResolver resolver,
                       MultiTenantConnectionProvider<String> provider) {
        this.resolver = resolver;
        this.provider = provider;
    }

    @Override
    public void customize(Map<String, Object> hibernateProperties) {
        hibernateProperties.put(
                MultiTenancySettings.MULTI_TENANT_IDENTIFIER_RESOLVER, resolver);
        hibernateProperties.put(
                MultiTenancySettings.MULTI_TENANT_CONNECTION_PROVIDER, provider);
    }
}
```

`MultiTenancySettings` の値にはインスタンス、`Class`、クラス名の文字列をいずれも指定できます。またHibernateは起動時に `DatabaseMetaData` を読むため、テナントのないコネクションが必要です。それが `MultiTenantConnectionProvider.getAnyConnection()` の役割で、その段階で使うテナントは `TENANT_IDENTIFIER_TO_USE_FOR_ANY_KEY` で指定します。**`getAnyConnection()` はテナントと無関係な既定のコネクションを返す**必要があり、そこでテナントのスキーマに切り替えてはいけません。

リゾルバはこう書きます。要点は**フォールバックを置かないこと**です。

```java
@Component
class TenantIdentifierResolver implements CurrentTenantIdentifierResolver<String> {

    @Override
    public String resolveCurrentTenantIdentifier() {
        String tenantId = TenantContext.current();
        if (tenantId == null) {
            // "public" や先頭のテナントへフォールバックしない。fail-closed。
            throw new IllegalStateException("tenant context is missing");
        }
        return tenantId;
    }

    @Override
    public boolean validateExistingCurrentSessions() {
        return true;   // セッション途中でテナントが変われば TenantIdentifierMismatchException
    }
}
```

### 3.3 @TenantId — 便利だが3つの経路を覆わない

プールモデルでは `@TenantId`（`org.hibernate.annotations.TenantId`）が強力です。

```java
@Entity
class Invoice {
    @Id @GeneratedValue Long id;

    @TenantId
    String tenantId;        // アプリケーションから直接 set できない

    String invoiceNo;
    Instant createdAt;
}
```

- insert時に現在のテナントで**自動的に埋められます**。
- JPQL/HQLと `findById` に `tenant_id = ?` が**自動で付きます**。別テナントのIDで `findById` を呼ぶと、例外ではなく `Optional.empty()` が返ります。

ところが、この自動フィルタが効かない経路が残ります。

1. **ネイティブSQLと `JdbcTemplate`。** Hibernate 7のガイドも「Native SQL queries are not automatically filtered by tenant id; you'll have to do that part yourself」と明記しています。`@Query(nativeQuery = true)`、レポート、マイグレーション用スクリプトがここに当たります。
2. **`@Async` とスレッドプールの境界。** テナントのコンテキストを `ThreadLocal` に置く以上、別スレッドに移れば消えます。冒頭の3つ目の漏洩がまさにこれです。`TaskDecorator` でコンテキストをコピーして渡し、コピーできない経路はリゾルバが**例外を投げて fail-closed** にします。
3. **バッチ・レポート・レプリカ読み取り。** Hibernateを通らない、または別のDataSourceを使う経路です。

だから結論は「Hibernateの自動フィルタ + DBポリシー」の二重構成になります。

```java
@Bean
TaskDecorator tenantAwareTaskDecorator() {
    return task -> {
        String tenantId = TenantContext.current();     // 投入したスレッドの値
        return () -> {
            TenantContext.set(tenantId);
            try {
                task.run();
            } finally {
                TenantContext.clear();
            }
        };
    };
}
```

```mermaid
flowchart TD
  R["リクエスト"] --> A["認証フィルタ<br/>トークンから tenantId を確定"]
  A --> T["TenantContext<br/>ThreadLocal"]
  T --> H["1次 · Hibernate @TenantId<br/>生成SQLに tenant_id"]
  H --> P["2次 · PostgreSQL RLS<br/>ポリシーが最終的に強制"]
  P --> K["3次 · キャッシュ・ロック・ファイルキー<br/>tenant プレフィックス"]
  T --> N["ネイティブSQL・JdbcTemplate"]
  N --> P
  T --> X["@Async・バッチ"]
  X --> D["TaskDecorator でコンテキストを伝播"]
  D --> P
```

### 3.4 スキーマ・パー・テナントの実装

Hibernate 7.1からは `TenantSchemaMapper` を登録すると、新しく取得したコネクションに `Connection.setSchema(...)` を呼んでくれます。プロバイダを自分で実装する場合は、取得と返却を一組で扱います。

```java
class SchemaPerTenantProvider extends AbstractMultiTenantConnectionProvider<String> {

    private final DataSource dataSource;

    SchemaPerTenantProvider(DataSource dataSource) {
        this.dataSource = dataSource;
    }

    @Override
    protected Connection getConnection(String tenantId) throws SQLException {
        Connection connection = dataSource.getConnection();
        try {
            connection.setSchema(schemaOf(tenantId));      // search_path の切り替え
            return connection;
        } catch (SQLException e) {
            connection.close();
            throw e;
        }
    }

    @Override
    protected void releaseConnection(String tenantId, Connection connection) throws SQLException {
        try {
            connection.setSchema("public");                // 返す前に元へ戻す
        } finally {
            connection.close();
        }
    }

    @Override public Connection getAnyConnection() throws SQLException {
        return dataSource.getConnection();                 // テナントなし
    }

    @Override public void releaseAnyConnection(Connection connection) throws SQLException {
        connection.close();
    }

    @Override public boolean supportsAggressiveRelease() {
        return false;
    }

    @Override protected DataSource getDataSource() {
        return dataSource;
    }
}
```

`releaseConnection` の復元がこの実装のほぼすべてと言ってもいいくらいです。落とすと、プールからそのコネクションを借りた次のテナントが前のテナントのスキーマを見ます。またこのモデルは**IDがグローバル一意でない**ことをアプリ全体が受け入れる必要があります。ここではネイティブSQLもスキーマのおかげで自然に分離されますが、キャッシュキー・ログ・キューメッセージ・外部APIにはテナントIDを付けます。IDをグローバル一意にしたいなら、TSIDやUUIDv7のようにテナントに依存しない生成器を使います。

### 3.5 RLSのコンテキストはトランザクションの最初の文で

プールモデルでRLSを使うには、「コネクションを取得した直後、トランザクションが生きている間」に `set_config` を実行する必要があります。コネクション取得のフックに入れたくなりますが、その時点ではまだトランザクションがなく `SET LOCAL` は効果を失います。トランザクションの中で `JdbcTemplate` から実行すれば、そのコネクションにそのまま適用されます。

```java
@Component
class TenantTransaction {

    private final TransactionTemplate tx;
    private final JdbcTemplate jdbc;

    TenantTransaction(PlatformTransactionManager txManager, JdbcTemplate jdbc) {
        this.tx = new TransactionTemplate(txManager);
        this.jdbc = jdbc;
    }

    <T> T execute(Supplier<T> work) {
        String tenantId = TenantContext.require();
        return tx.execute(status -> {
            jdbc.queryForObject(
                    "select set_config('app.tenant_id', ?, true)", String.class, tenantId);
            return work.get();
        });
    }
}
```

JPAを併用する場合、この最初の一文がコネクションを先に取得し、以降のEntityManagerは同じトランザクションの同じコネクションを使います。`@Transactional` と順序を合わせるのが難しいなら、トランザクション開始直後に走るインターセプタを一つ置き、**すべてのサービストランザクションがその経路を通る**ようにするほうが安全です。テナントが不要なトランザクション（スキーママイグレーション、テナント作成）は別経路に分け、RLSの対象外のロールで実行します。

## 4. DBの外の分離 — キャッシュ・ロック・レート制限・ファイル・ログ

DBを完全に分離しても、**テナントの抜けたキャッシュキーが1つ**あれば冒頭の2つ目の漏洩がそのまま再現します。分離すべき箇所を一覧にし、キーを作るコードを1か所にまとめます。

### 4.1 キャッシュキー

```text
誤ったキー:  invoice:list:page:2
正しいキー:  tenant:{tenantId}:invoice:list:page:2
```

Redis Clusterを使うなら、テナント単位の操作（マルチキー、Lua）が同じスロットに集まるようハッシュタグを使います — `{tenant:T1}:invoice:…`。無効化もテナント単位でできる必要があります（テナント削除・データ移行のとき）。L1キャッシュ（Caffeineなど）を併用するなら、そのキーにも同じプレフィックスが要ります。戦略の詳細は[Redisキャッシュ実務設計](/ja/posts/redis-cache-design/)にまとめてあります。

### 4.2 分散ロックとレート制限

- **分散ロックのキー**にテナントを入れます。`lock:invoice:1042` はテナントが違えば別のリソースなのに、IDだけで書くとテナント同士が無駄に競合します。`lock:{tenantId}:invoice:1042` が正解です。ロック自体は[分散ロック実務設計](/ja/posts/distributed-lock-design/)を参照してください。
- **レート制限は2段**で掛けます。テナントバケット（契約上の上限）とユーザーバケット（個別の濫用）です。テナントバケットがないと、1テナントのバッチが全体の枠を食べ、他のテナントが429を受けます — プールモデルのノイジーネイバーをアプリ層で再現する形です。アルゴリズムとLua実装は[API Rate Limiting実務設計](/ja/posts/api-rate-limiting-design/)にあります。

### 4.3 ファイルとオブジェクトストレージ

- オブジェクトキーにテナントを入れます — `tenants/{tenantId}/invoices/2026/1042.pdf`。
- Presigned URLを発行するときに、**その利用者がそのテナントのそのオブジェクトにアクセスしてよいか**を先に検証します。URLさえあれば誰でも開ける構造なので、発行時が唯一の統制点です。
- CDNを前に置くなら、署名URLやキャッシュキーがテナント境界を越えないようにします。アップロード検証やマルチパート構成は[大容量ファイルアップロード・ダウンロード実務設計](/ja/posts/presigned-url-file-upload-design/)に整理しました。

### 4.4 ログ・トレース・キュー

| 箇所 | 入れるもの | 落とすと |
|---|---|---|
| ログ | MDC `tenantId` | どの顧客で起きたか追えない |
| トレース | span属性 `tenant.id` | 遅いリクエストの持ち主が分からない |
| キューメッセージ | ヘッダ `tenantId` | コンシューマがコンテキストなしで動く |
| Outbox | `tenant_id` 列 | 再発行でテナントが失われる |
| バッチ | テナントのループ + 繰り返しごとに新しいトランザクション | 1テナントの失敗で全部ロールバック |

コンシューマ側ではメッセージヘッダからコンテキストを復元し、ヘッダがないときは処理しない（fail-closed）ほうが安全です。カスタマーサポートや内部運用ツールの横断参照は**別ロールと監査ログ**に分けます。「管理者は全部見る」をアプリのロールに与えると、RLSは無意味になります。

## 5. オンボーディング・マイグレーション・削除

- **テナント追加** — プールは1行、ブリッジはスキーマ作成とDDL 1回、サイロはDBのプロビジョニングです。ブリッジとサイロではオンボーディングが「デプロイ作業」になるので、自動化しないと新規契約が開発チームの待ち行列に並びます。
- **スキーマ変更** — プールは1回、ブリッジはスキーマ数分、サイロはDB数分です。ブリッジでスキーマが数千あればマイグレーション時間がその分伸び、途中で失敗したスキーマを見つける手順も要ります。無停止のルール（ロック待ち行列、`lock_timeout`、Expand-Contract）は[無停止スキーママイグレーション実務](/ja/posts/zero-downtime-schema-migration/)と同じです。
- **テナント削除** — 1つのトランザクションでは終わりません。DBの行・キャッシュ・検索インデックス・オブジェクト・バックアップ・ログがそれぞれ別の寿命を持ちます。削除依頼には「何をいつ消したか」の監査記録を残し、バックアップ保持期間との関係を契約に合わせて決めます。
- **モデルの移行** — プールからサイロへ大口顧客を移すとき、IDをそのままにすると他テナントと衝突し得ます。移行計画にIDの再マッピングと、キャッシュ・キューの既存キーの整理を一緒に入れます。

## 6. まとめ — 層ごとのチェックリスト

- **モデル** — 規制が物理分離を要求するならサイロ、テナント数が多ければプール、その間はブリッジ。ハイブリッドならルーティングを1層に集める。
- **RLS** — `ENABLE` + `FORCE`、所有者ではない実行ロール、`SUPERUSER`・`BYPASSRLS` 禁止、`TRUNCATE` 権限の削除、`WITH CHECK` の明示。
- **テナントの注入** — `SET` は使わない。トランザクション内で `set_config(..., true)` か `SET LOCAL`。読み取りは常に `NULLIF(current_setting(...), '')`。
- **性能** — ポリシー式は `(SELECT …)` で包んで `InitPlan`、インデックスは `(tenant_id, …)` を先頭に、一意制約も `(tenant_id, …)`、ビューは `security_invoker = true`。
- **Hibernate** — リゾルバはフォールバックなしの fail-closed、`validateExistingCurrentSessions()` を有効に、ネイティブSQLと `@Async` は自動フィルタの外だと前提にしてRLSを第2の防衛線に。
- **DBの外** — キャッシュ・ロック・レート制限・オブジェクトキーにテナントのプレフィックス、ログ・トレース・キューにテナントのフィールド、運用ツールは別ロールと監査。

テナント分離は一行のコードでは完成しません。ただ**どの層で何が漏れるか**を知っていれば、機能を足すたびに「この経路はどの防衛線が止めるか」を一度問えます。その問いが習慣になれば、冒頭の事故はたいていリリース前に見つかります。
