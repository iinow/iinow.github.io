---
layout: post
title: "DB Read/Write分離とPgBouncer実務設計 — LazyConnectionDataSourceProxyの注意点、レプリケーションラグ、Read-Your-Own-Writesまで"
summary: "DB Read/Write分離の実務設計。LazyConnectionDataSourceProxyの罠と伝播、PgBouncer 1.26.2のトランザクションプーリングとprepared statement、レプリケーション遅延、hot standby衝突、Read-Your-Own-Writesまで。"
image: /img/og/database-read-write-split-pgbouncer-design-ja.png
image_alt: "DB Read/Write分離とPgBouncer実務設計 — LazyConnectionDataSourceProxyの注意点、レプリケーションラグ、Read-Your-Own-Writesまで"
category: 開発
lang: ja
ref: database-read-write-split-pgbouncer-design
permalink: /ja/posts/database-read-write-split-pgbouncer-design/
---

<dl class="facts">
  <div><dt>PgBouncer</dt><dd>1.26.2</dd></div>
  <div><dt>prepared</dt><dd>200</dd></div>
  <div><dt>待機上限</dt><dd>30<small>秒</small></dd></div>
  <div><dt>RYOW</dt><dd>LSN</dd></div>
</dl>

## DBをもう1台足したのに、読み取りがそのままプライマリへ行く

トラフィックが増えると最初に思いつく処方が **Read/Write分離** です。書き込みはプライマリ、読み取りはストリーミングレプリカへ送り、アプリケーションの前にはPgBouncerを置いてコネクション数を減らします。構成も設定も難しくは見えません。ところが実際に動かしてみると、レプリカの読み取りトラフィックはほぼゼロで、プライマリのコネクション数も減りません。

原因はたいてい3つのうちのどれかです。ひとつはSpringのコネクション取得順により **読み取り専用トランザクションまでプライマリへ漏れる** 問題。ふたつ目は `REQUIRED` 伝播や1次キャッシュのように **トランザクションの意味がルーティング判断を上書きする** 問題。みっつ目はPgBouncerの **トランザクションプーリングとprepared statement** が噛み合って起きるエラーです。ルーティングを通り抜けると、今度は「保存したばかりなのに開き直すと無い」という **レプリケーション遅延** と **Read-Your-Own-Writes（RYOW）** の問題が待っています。

この記事は Spring Boot 4.2（Framework 7.1）・PostgreSQL・PgBouncer 1.26.2 の組み合わせを前提に、次を整理します。

1. `AbstractRoutingDataSource` と `LazyConnectionDataSourceProxy` がなぜ分かれるのか、6.1.2+で何が変わったか
2. トランザクション伝播（`REQUIRED`・`REQUIRES_NEW`・`SUPPORTS`）と readOnly が交わる点
3. PgBouncer 1.26.2 のセキュリティリリースと3つのプーリングモード、トランザクションプーリングで使えない機能と対処
4. LSNによるレプリケーション遅延の計測と `max_standby_streaming_delay`・`hot_standby_feedback` の衝突
5. TTLピン・LSNウォーターマーク・`synchronous_commit = remote_apply`・フォールバックのサーキットブレーカーでRYOWを守る設計

`@Transactional` 自体の罠は [Spring @Transactional実務設計](/ja/posts/spring-transactional-pitfalls/) で別に扱っているので、ここでは読み取り専用ルーティングの先の話に絞ります。

## 1. なぜRead/Write分離が思ったとおりに動かないのか — AbstractRoutingDataSourceの罠

### 1.1 よくあるルーティング構成

最も広く見かける例は、2つの `DataSource`（プライマリ・レプリカ）を作って `AbstractRoutingDataSource` で包み、`determineCurrentLookupKey()` が `TransactionSynchronizationManager.isCurrentTransactionReadOnly()` を見て行き先を選ぶコードです。

```java
public class ReadWriteRoutingDataSource extends AbstractRoutingDataSource {
    @Override
    protected Object determineCurrentLookupKey() {
        return TransactionSynchronizationManager.isCurrentTransactionReadOnly()
            ? "replica" : "primary";
    }
}
```

`@Transactional(readOnly = true)` の付いたサービスはレプリカへ、それ以外はプライマリへ、という発想自体は正しいです。問題は **その `determineCurrentLookupKey()` が呼ばれるタイミング** です。

### 1.2 問題はコネクション取得の順序

トランザクション開始を追うと、順序はこうなります。

1. `JpaTransactionManager.doBegin()` が `EntityManager` を作り、`HibernateJpaDialect.beginTransaction()` を通じてJDBC `Connection` を **先に** 取得します。分離レベル・読み取り専用フラグ・flush mode などの属性をそのコネクションに適用する必要があるからです。
2. この時点で `DataSource.getConnection()` が呼ばれ、`AbstractRoutingDataSource` はすぐに `determineCurrentLookupKey()` を実行します。
3. `TransactionSynchronizationManager.prepareSynchronization()` はその **後** に実行されます。`isCurrentTransactionReadOnly()` が `true` になるのは同期属性が入った後、つまり2番の後です。

```mermaid
sequenceDiagram
  participant C as 呼び出し元
  participant TM as JpaTransactionManager
  participant D as AbstractRoutingDataSource
  participant P as Primaryプール
  participant S as TransactionSynchronizationManager
  C->>TM: getTransaction(readOnly = true)
  TM->>D: doBegin · getConnection()
  D->>S: isCurrentTransactionReadOnly()
  S-->>D: false · まだ同期前
  D->>P: lookupKey = primary
  TM->>S: prepareSynchronization · readOnly = true
  Note over TM,S: コネクションはすでにプライマリにバインド済み
```

結果として読み取り専用トランザクションでも、キーを選ぶ瞬間にフラグが立っていないため `false` が返り、すべてのトランザクションがプライマリへ行きます。コードだけ見ると完璧なのに、ログにもダッシュボードにも痕跡すら残らないミスです。`DataSourceTransactionManager` も構造は同じで、コネクションを先に取得してから readOnly を適用します。Hibernateはさらに `FlushMode` の調整まで `beginTransaction()` の中で行うので、`doBegin()` 前半のコネクション取得は避けられません。

### 1.3 LazyConnectionDataSourceProxyで物理コネクション取得を遅らせる

解決策は、物理コネクションを **最初の `Statement` が作られる瞬間まで** 取得しないことです。それが `LazyConnectionDataSourceProxy` の役割です。トランザクション開始時には `ConnectionProxy` ハンドルだけを返し、実際のJDBCコネクションは最初のSQLを送るときに取得します。その時点ではすでに `prepareSynchronization()` が終わり、`isCurrentTransactionReadOnly()` は正しい値を返します。Javadocにも「最初のStatement作成前はコネクションを取得しない」と明記され、`commit()`／`rollback()` はStatementが一度もなければコネクションなしで終わります。

つまり既存のルーティングコードを捨てなくても、ルーティング用 `DataSource` を `LazyConnectionDataSourceProxy` で一重包むだけで済みます。

```java
AbstractRoutingDataSource routing = new ReadWriteRoutingDataSource();
routing.setTargetDataSources(targets);          // "primary", "replica"
routing.setDefaultTargetDataSource(primary);
routing.afterPropertiesSet();

return new LazyConnectionDataSourceProxy(routing);
```

### 1.4 Spring Framework 6.1.2+ — setReadOnlyDataSource だけで済む

Spring Framework **6.1.2** から `LazyConnectionDataSourceProxy.setReadOnlyDataSource(replicaDataSource)` が追加されました（issue #31785）。`AbstractRoutingDataSource` と `determineCurrentLookupKey()` を自分で書く必要はありません。読み取り専用トランザクションでは `readOnlyDataSource` から、それ以外は既定のターゲット `DataSource` からコネクションを遅延取得します。Boot 3.2+はもちろん、Boot 4.2 / Framework 7.1 でもそのまま使えます。

Javadocが示す細部は誤解しやすいので、あわせて書いておきます。

- このときSpringは `Connection.setReadOnly(boolean)` には触りません。レプリカの `DataSource` がすでに読み取り専用に設定されている前提だからです（PostgreSQLのhot standbyはそもそも読み取り専用で、またはレプリカ側で `default_transaction_read_only = on`）。プライマリと auto-commit・分離レベルの既定値が一致している必要があります。
- 読み取り専用の判断は **Springが管理するトランザクションの中** でのみ働きます。トランザクション外や `NOT_SUPPORTED`・`SUPPORTS` のようにトランザクションがない経路は、既定ターゲット（プライマリ）へ行きます。
- `TransactionAwareDataSourceProxy` と併用するなら、そちらが **最も外側** に来なければなりません。
- 6.1.2からは既定の接続属性を最初のコネクションアクセス時に初期化するので、起動時に確認したいなら `checkDefaultConnectionProperties()` を呼びます。

### 1.5 設定コードと確認ポイント

```java
@Configuration
public class DataSourceConfig {

    @Bean
    @ConfigurationProperties("spring.datasource.primary.hikari")
    public HikariDataSource primaryDataSource() {
        return new HikariDataSource();
    }

    @Bean
    @ConfigurationProperties("spring.datasource.replica.hikari")
    public HikariDataSource replicaDataSource() {
        return new HikariDataSource();
    }

    @Bean
    @Primary
    public DataSource dataSource(HikariDataSource primaryDataSource,
                                 HikariDataSource replicaDataSource) {
        LazyConnectionDataSourceProxy proxy =
            new LazyConnectionDataSourceProxy(primaryDataSource);
        proxy.setReadOnlyDataSource(replicaDataSource);   // 6.1.2+
        return proxy;
    }
}
```

```yaml
spring:
  datasource:
    primary:
      hikari:
        jdbc-url: jdbc:postgresql://pgbouncer-primary:6432/app
        maximum-pool-size: 10
        connection-timeout: 3000
    replica:
      hikari:
        jdbc-url: jdbc:postgresql://pgbouncer-replica:6432/app
        maximum-pool-size: 10
        connection-timeout: 3000
```

確認するのは3点です。`@Primary` の付いた `DataSource` ビーンが `JpaTransactionManager` に注入されているか、`open-in-view` が切られているか（2.4節）、そして実際にレプリカのコネクションが取られているか（レプリカ側の `pg_stat_activity` の `application_name` やPgBouncerの `SHOW POOLS` で確認）です。このプロキシがないときに起きる罠は [Spring @Transactional実務設計](/ja/posts/spring-transactional-pitfalls/) の読み取り専用ルーティングの節と同じ話です。

## 2. トランザクション伝播がルーティングをひっくり返す瞬間

ルーティング自体を直しても、**トランザクション境界がどこに立っているか** によって読み取りがプライマリへ行ったり、書き込みがレプリカへ行って失敗したりします。ルーティングの判断規則は「いま有効なSpringトランザクションが `readOnly = true` か」の1つだけなので、伝播ごとに結果が変わります。

### 2.1 REQUIREDはreadOnlyもまとめてしまう

既定の伝播 `REQUIRED` は、すでに進行中のトランザクションがあれば **合流** します。トランザクション定義は外側が勝ちます。

| 外側トランザクション | 内側の呼び出し | 実際の結果 |
|---|---|---|
| `readOnly = false` | `@Transactional(readOnly = true)`（REQUIRED） | 合流 — readOnly無視、プライマリへ |
| `readOnly = true` | `@Transactional`（REQUIRED、書き込み） | 合流 — レプリカへ行き `cannot execute ... in a read-only transaction` で失敗 |
| `readOnly = true` | `@Transactional(readOnly = true)` | 合流 — レプリカ |
| `readOnly = true` | `@Transactional(propagation = REQUIRES_NEW)` | 新トランザクション — 新しい同期・新しいコネクション |

よくあるバグは2行目です。注文照会APIが `@Transactional(readOnly = true)` で始まり、同じ伝播のサービスクラスから照会ログ保存や閲覧数の更新を書き込もうとすると、その書き込みはレプリカへルーティングされます。H2や単一DBのユニットテストは通ってしまい、本番でレプリカを付けた瞬間に壊れます。対処は2つです — 書き込みメソッドを `REQUIRES_NEW` で分けるか、外側トランザクションからreadOnlyを外して読み取りメソッド単位でルーティングを宣言します。

### 2.2 REQUIRES_NEW・SUPPORTSとコネクションプール

- `REQUIRES_NEW` は外側トランザクションを一時停止し、**2つ目のコネクション** を掴みます。読み取りトランザクション（レプリカ）の中で書き込みトランザクション（プライマリ）を開くと、2つのプールからそれぞれ1本ずつ保持する形になります。同時リクエストが増えるとHikariCPのプールサイズを超え、デッドロックに近い待ちが発生します。プールの内側から同じプールを待つ `REQUIRES_NEW` の罠は [タイムアウトとコネクションプール実務設計](/ja/posts/timeout-and-connection-pool-design/) で詳しく扱いました。
- `PROPAGATION_SUPPORTS` は既存トランザクションがあれば合流し、なければトランザクションなしで実行します。トランザクションがなければ `TransactionSynchronizationManager` にreadOnlyフラグもないので、ルーティングはプライマリへ行きます。`NOT_SUPPORTED` も同じ結果です。読み取りメソッドに `SUPPORTS` を付けて「トランザクションなしでもレプリカを使うはず」と期待すると裏切られます。
- コントローラから同じビーンのメソッドを `this.readMethod()` で直接呼ぶ **自己呼び出し** はプロキシを通らないので、`@Transactional(readOnly = true)` は適用されません。すでに開いている書き込みトランザクションの中ならプライマリで読みます。

### 2.3 1次キャッシュ・FlushModeとreadOnlyの実際の意味

`@Transactional(readOnly = true)` はルーティングのスイッチであると同時にHibernateへのヒントです。Springの `HibernateJpaDialect` は読み取り専用トランザクションで `FlushMode.MANUAL` に切り替え、dirty checkingと自動flushを止めます。そのためreadOnlyトランザクション内で管理エンティティのフィールドを変えても、**UPDATEは出ず黙って無視** されます。書き込みメソッドに誤ってreadOnlyを付けると、エラーすら出ないという意味です。

また1次キャッシュ（永続化コンテキスト）はreadOnlyと関係なくトランザクションの間生きています。同じreadOnlyトランザクションで同じエンティティを2回取得すると2回目はDBへ行かないので、別トランザクションの変更は見えません。逆に、書き込みトランザクションのコミット直後に同じリクエスト内の別のreadOnlyメソッドが新トランザクションを開くと、1次キャッシュは空で、見ているのはレプリカです。ここでレプリケーション遅延が表に出ます（5章）。

まとめると `readOnly = true` は「このトランザクションは書かない」という **契約** です。書き込みをDB側で強制して失敗させたいなら、レプリカが実際に読み取り専用である必要があり（PostgreSQLのhot standbyは既定でそうです）、プライマリ側の `default_transaction_read_only` には触らないのが一般的です。

### 2.4 OSIVが有効なとき

Spring Boot 4.0.xの `spring.jpa.open-in-view` の既定値は `true` です。OSIVが有効だとリクエスト到着時に `EntityManager` がバインドされ、ビューレンダリング中の遅延ロードもトランザクション外でコネクションを掴みます。この経路にはreadOnlyフラグがなくプライマリへ行きます。ルーティングが動いていても、ビューで走るN+1クエリがすべてプライマリに集まる理由です。実務では `spring.jpa.open-in-view=false` で切って必要なロードをサービス内で終える方が、ルーティングと予測可能性の両方に効きます。このテーマは [JPA N+1問題とフェッチ戦略の実務設計](/ja/posts/jpa-n-plus-one-and-fetch-strategy/) で扱いました。

## 3. PgBouncer 1.26.2とトランザクションプーリングの実務

### 3.1 2026-12-15 セキュリティリリース 1.26.2

PgBouncerの最新版は **1.26.2**（2026-12-15、コードネーム「Ten for the price of one」）です。今回のリリースは **CVE-2026-145678 から CVE-2026-145687 までの10件のセキュリティ脆弱性** を修正するため、すべてのPgBouncer利用者にアップグレードが勧告されています。プーリング・認証に直結する項目だけ挙げると次のとおりです。

- **CVE-2026-145681** — `Parse` メッセージ処理中のOOMにより、prepared statementのデータが二重解放される可能性があります。`max_prepared_statements` が有効なとき 1.21.0〜1.26.1 が影響を受け、この状況でprepared statement状態が食い違ったサーバーコネクションが閉じられずプールへ返されることがあります。**この記事の3.4節のテーマと直結します。**
- **CVE-2026-145683** — トランザクション・ステートメントプーリングで、クライアントがパケット（例: 大きな `CopyData`）を送っている途中にサーバーコネクションがプールへ返り、残りのパケットが同じスロットを次に使う **別ユーザー・別DBのサーバーコネクション** へ行く可能性がありました。既定のセッションプーリングは影響を受けません。
- **CVE-2026-145678** — `auth_query` がNULLパスワードを返すと、PgBouncerは文字列 `md5` をそのユーザーのパスワードとして保存し、そのユーザーに対してパスワード `md5` を受け付けてしまいました。パスワード期限切れ（`VALID UNTIL`）のロールやパスワードのないロールが対象です。
- **CVE-2026-145682** — `auth_query` 使用時、`auth_user` のサーバーコネクションから切り離す前にクライアントのログインを再開し、`auth_user` の権限でクエリを実行できる可能性がありました。
- **CVE-2026-145680** — `auth_type = scram-sha-256` で、保存パスワードが空文字列のユーザーが空のパスワードでログインできました。

直前のリリースの流れも見ると判断しやすいです。1.26.1（2026-10-14）はSCRAMユーザー認証バイパス（CVE-2026-107350）と無限ループDoS 2件を修正し、1.26.0（2026-09-23）は `search_path` と `default_transaction_read_only` を既定の追跡対象に加え、`pool_idle_timeout` とユーザー・DB別の `query_wait_timeout` を追加し、廃止予定だったonline restart（`-R`）を削除しました。**1.26.2未満はセキュリティパッチの空白が大きいので、この記事を書く時点での下限は1.26.2です。**

ブリーフの記述からひとつ訂正: `max_prepared_statements` の既定値 `200` は1.26.2で変わったのではなく、**1.24.0（2025-01-10）** からのものです。1.26.2はその機能が有効な環境のCVE-2026-145681を修正しました。

### 3.2 3つのプーリングモード

| 項目 | Session pooling | Transaction pooling | Statement pooling |
|---|---|---|---|
| サーバーコネクション返却のタイミング | クライアント切断時 | トランザクション終了時 | 文（クエリ）終了時 |
| 複数文トランザクション | 可 | 可 | 不可（実質autocommit強制） |
| 互換性 | すべてのPostgreSQL機能 | セッション機能の一部制限 | トランザクションの制限に加え複数文トランザクション不可 |
| 向いている用途 | セッション状態・`SET`・`LISTEN`・一時テーブルを使うアプリ、管理ツール | 一般的なWeb・APIアプリ（ORM、HikariCP） | 単純クエリ中心、PL/Proxyのような特殊環境 |
| 多重化効果 | 低い（クライアントがアイドルでもサーバーコネクションを保持） | 高い | 高い |

実務ではほとんど **Transaction pooling** を使います。Spring Boot + HikariCP + JPA はトランザクション単位でしかセッション状態を使わないので概ね合います。ただし次節の機能は壊れる、と知っておく必要があります。

### 3.3 トランザクションプーリングで使えない機能

PgBouncer公式の機能表が「Never」と明記している項目です。実務で引っかかりやすい対処を並べました。

| 機能 | Transaction pooling | 対処 |
|---|---|---|
| `SET` / `RESET` | Never（起動パラメータ6種を除く） | 起動パラメータ（`application_name`, `client_encoding`, `DateStyle`, `IntervalStyle`, `TimeZone`, `standard_conforming_strings`）で渡すか `track_extra_parameters` に追加。PgBouncer 1.26.0 は `search_path`・`default_transaction_read_only` も既定で追跡 |
| `LISTEN` | Never | 専用DB・ユーザー項目をsession poolingで分離するか、PgBouncerを経由せず直接接続 |
| `WITH HOLD` カーソル | Never | `WITHOUT HOLD` カーソルをトランザクション内で消費 |
| `PRESERVE ROWS` / `DELETE ROWS` 一時テーブル | Never | `ON COMMIT DROP` 一時テーブルを1トランザクション内だけで使う |
| セッション単位のadvisory lock | Never | `pg_advisory_xact_lock()` 系でトランザクション単位に |
| SQLレベルの `PREPARE` / `EXECUTE` / `DEALLOCATE` | Never | ドライバのプロトコルレベルprepared statementを使う（3.4節） |
| `LOAD` 文 | Never | 未対応。必要なら直接接続 |
| `NOTIFY` | 可 | — |
| `ON COMMIT DROP` 一時テーブル | 可 | — |
| プロトコルレベルprepared plan | 可 | `max_prepared_statements > 0` が必要 |

とくに `SET` と一時テーブルはHibernateやSpringが気づかないうちに使っていることがあります。たとえば `@Transactional` の外で `SET LOCAL statement_timeout` や `SET search_path` を実行し、同じリクエストの次のクエリで効果を期待すると、その間にサーバーコネクションが別クライアントへ移り、効果が消えたり別クライアントへ漏れたりします。`SET LOCAL` はトランザクション内でのみ有効なのでtransaction poolingと相性が良く、セッションの `SET` は起動パラメータ・`track_extra_parameters`・`server_reset_query_always` などで扱います。

### 3.4 プロトコルレベルprepared statementとPGBOUNCER_{id}

PostgreSQL JDBCドライバ（pgjdbc）は既定で `prepareThreshold=5` なので、同じクエリを5回実行するとサーバー側prepared statementへ昇格します。トランザクションプーリングでは次のトランザクションが別のサーバーコネクションを受けることがあるため、これに対処しないとドライバが `prepared statement "S_1" does not exist` のようなエラーを出します。PgBouncerは `max_prepared_statements`（既定値 **200**、1.24.0から）が0でなければこれをプロトコルレベルで吸収します。

- PgBouncerはクライアントが送ったprepared statementの一意なクエリ文字列ごとに内部名 `PGBOUNCER_{unique_id}` を付け、クライアントが言った名前をこの内部名に書き換えて転送します。割り当てられたサーバーコネクションにまだその文がなければ、透過的に先にprepareします。
- `max_prepared_statements` の値は、サーバーコネクション1本あたりに保持するLRUキャッシュのサイズです。0にするとトランザクション・ステートメントプーリングのprepared statement支援が切れます。アプリが普段使う文の数より大きめに取り、値が大きいほどPostgreSQL・PgBouncer双方のメモリ使用量が増えます（公式ドキュメントの例: クライアント1,000・一意クエリ200・平均5kBで約17MB）。
- SQLレベルの `PREPARE`/`EXECUTE`/`DEALLOCATE` はこの追跡・書き換えの対象ではなく、PostgreSQLへそのまま転送されます。例外として `DEALLOCATE ALL` と `DISCARD ALL` はPgBouncerが追跡したprepared statementをクライアント単位でクリアします。

ここで運用がよくぶつかるエラーがあります。

```
ERROR: cached plan must not change result type
```

同じクエリ文字列に複数クライアントが異なる引数・結果型を期待するとき、または **DDLマイグレーションでカラムを追加したり型を変えたりしたとき** に、PostgreSQLが既存のprepared statementの結果型が変わったと判断して出すエラーです。一番よくある引き金は「カラム追加」です。PgBouncer公式ドキュメントの解決策は、マイグレーション後にadminコンソールで `RECONNECT` を実行し、サーバーコネクションのprepared statementを再prepareさせることです。無停止マイグレーションと組み合わせるなら、[無停止スキーママイグレーション実務設計](/ja/posts/zero-downtime-schema-migration/) のExpand-Contract手順の最後に `RECONNECT`（または当該プールの排水）を入れておきます。

代替としてJDBC URLに `prepareThreshold=0` を付けてサーバー側prepared statementを一切使わない方法もあります。型変更エラーと `PGBOUNCER_{id}` キャッシュ問題からは自由になりますが、実行のたびにパース・計画のコストが残り、PgBouncerのprepared statementの利点（同じクエリを複数クライアントが共有して1回だけパース）も失います。まず既定値（threshold 5、`max_prepared_statements = 200`）で置き、型変更の多いスキーマや動的クエリが多いアプリだけ `prepareThreshold=0` を検討する順が良いです。

### 3.5 HikariCP + PgBouncer のプールサイジング

どちらもコネクションプールを持つので、役割を分けます。**HikariCPはアプリケーションインスタンスごとに小さく、PgBouncerの `default_pool_size`（既定20）でPostgreSQLの手前を集約** します。

```ini
; pgbouncer.ini (プライマリの手前)
[databases]
app = host=primary.db.internal port=5432 dbname=app pool_size=80

[pgbouncer]
listen_port = 6432
pool_mode = transaction
default_pool_size = 80
max_client_conn = 2000
max_prepared_statements = 200
```

- 例えばアプリ20台 × Hikari `maximum-pool-size: 10` ならクライアント接続は最大200です。PgBouncer `pool_size = 80` ならPostgreSQLに実際に開くサーバーコネクションは80本以下に収まります。`max_connections`（通常は数百）とメモリ（コネクションごとの `work_mem` など）を基準に `default_pool_size` を決めます。
- PgBouncerは `default_pool_size` を **ユーザー・データベースの組ごと** に適用し、`[databases]` の `pool_size` で上書きできます。プライマリとレプリカには別々のPgBouncer（または `host=` の異なる別の `[databases]` 項目）を置くのが一般的です。PgBouncerは読み書きを自分で判断してルーティングしないので、どちらのノードへ送るかはアプリケーションが決めます。
- アイドル接続の整理に `pool_idle_timeout`（1.26.0で追加）、待ち上限に `query_wait_timeout` を使います。瞬間的な負荷を吸収するかは `reserve_pool_size`（既定0）で決めます。
- 負荷が集中したときPgBouncerの待ち行列とHikariCPの `connectionTimeout`（既定30秒）が食い違うと、原因の分からないタイムアウトが起きます。`connection-timeout` と `query_wait_timeout` を一緒に見て、プールサイズとタイムアウトの階層は [タイムアウトとコネクションプール実務設計](/ja/posts/timeout-and-connection-pool-design/) の基準で決めます。仮想スレッドを有効にすると同時リクエストが増えてプール競合が大きくなるので、[Spring Boot 4 の仮想スレッド](/ja/posts/spring-boot-4-virtual-threads/) のサイジング節もあわせて見てください。

```mermaid
flowchart TD
  APP["Spring Boot 4.2 アプリ<br/>HikariCP small pool"] --> PROXY["LazyConnectionDataSourceProxy<br/>setReadOnlyDataSource"]
  PROXY -->|"書き込みトランザクション"| HP["Primary Hikari<br/>maximum-pool-size 10"]
  PROXY -->|"readOnlyトランザクション"| HR["Replica Hikari<br/>maximum-pool-size 10"]
  HP --> PB1["PgBouncer Primary<br/>pool_mode transaction<br/>pool_size 80"]
  HR --> PB2["PgBouncer Replica<br/>pool_mode transaction<br/>pool_size 80"]
  PB1 --> PG1["PostgreSQL Primary"]
  PG1 -->|"ストリーミングレプリケーション"| PG2["PostgreSQL Replica<br/>hot standby"]
  PB2 --> PG2
```

## 4. レプリケーション遅延（Replication Lag）の計測とhot standbyの衝突

### 4.1 LSNで遅延を計る

PostgreSQLのストリーミングレプリケーションはWAL（Write-Ahead Log）の位置をLSN（Log Sequence Number）で表します。プライマリの現在位置とレプリカがリプレイ（再生）した位置の差が、そのままレプリケーション遅延です。

- プライマリ: `pg_current_wal_lsn()` — 現在のWAL書き込み位置
- レプリカ: `pg_last_wal_replay_lsn()` — 最後にリプレイした位置、`pg_last_wal_receive_lsn()` — ストリームで最後に受け取った位置
- `pg_wal_lsn_diff(lsn_a, lsn_b)` — 2つのLSNの差をバイト数で返す

プライマリの `pg_stat_replication` ビューにはレプリカごとの進み具合が段階別に見えます。

```sql
-- プライマリで実行
SELECT application_name,
       client_addr,
       state,
       sent_lsn, write_lsn, flush_lsn, replay_lsn,
       pg_wal_lsn_diff(sent_lsn, replay_lsn) AS replay_bytes_behind,
       replay_lag
FROM pg_stat_replication;
```

| カラム | 意味 |
|---|---|
| `sent_lsn` | プライマリがレプリカへ送った位置 |
| `write_lsn` | レプリカがOSへ書いた位置 |
| `flush_lsn` | レプリカがディスクへ落とした（durableな）位置 |
| `replay_lsn` | レプリカが実際にリプレイし、クエリから見える位置 |
| `replay_lag` | 最後のトランザクションコミットとレプリカ反映の時間間隔（interval） |

読み取り一貫性の観点で大事なのは **`replay_lsn`** です。`flush_lsn` まで来ていてもリプレイされていなければ、そのデータはまだ読めません。監視指標としては `pg_wal_lsn_diff(sent_lsn, replay_lsn)`（バイト）と `replay_lag`（時間）を併用し、閾値超過でアラートを上げます。レプリカ側では `SELECT pg_last_wal_replay_lsn(), pg_is_in_recovery();` で自分の状態を確認します。

### 4.2 now() - pg_last_xact_replay_timestamp() の罠

遅延を測る古いクエリに `SELECT now() - pg_last_xact_replay_timestamp()` があります。この関数はレプリカが最後にリプレイした **トランザクションのコミットタイムスタンプ** を返すので、トランザクションが流れ続けるプライマリでは遅延をよく反映します。ところが **暇なプライマリ** では新しいコミットがないため、この値はどんどん大きくなります。夜間にトラフィックが途切れるシステムで「レプリケーション遅延 3時間」アラートが鳴る、典型的な誤検知です。

ですから遅延の判断はLSNの差を基準にし、`pg_last_xact_replay_timestamp()` は「最近トランザクションがあったなら」程度の参考指標に留めます。レプリカが停止状態（`pg_is_in_recovery() = false` や接続断）でないかも合わせて見ます。

### 4.3 max_standby_streaming_delay と hot_standby_feedback

レプリカで読み取りクエリが走る間にWALをリプレイすると衝突が起きます。例えば照会が長く掴んでいる行をプライマリのVACUUMが片付けようとしたり、`DROP TABLE` のようなDDLがリプレイされたりする状況です。PostgreSQLはリプレイを少し遅らせてクエリを待ちますが、上限があります。

- **`max_standby_streaming_delay`** — ストリーミングレプリケーションでリプレイを遅らせられる最大時間。既定値 **30秒**、`-1` で無制限待ち。超えるとレプリカはリプレイを強行するため、衝突したクエリをキャンセルします。

  ```
  ERROR: canceling statement due to conflict with recovery
  ```

  （SQLSTATE `40001`、`serialization_failure` として上がります。）
- **`max_standby_archive_delay`** — WALアーカイブ復旧経路の同じ上限（既定30秒）。
- **`hot_standby_feedback = on`** — レプリカがWAL受信者の返すフィードバックメッセージに自分の最も古い `xmin`（および catalog xmin）を載せてプライマリへ知らせます。プライマリのVACUUMはそのxminより古い行を片付けないので、レプリカのクエリと衝突しません。送信間隔は **`wal_receiver_status_interval`**（既定 **10秒**）です。

トレードオフは明確です。`hot_standby_feedback` を有効にするとレプリカのクエリはキャンセルされない代わりに、長くかかる読み取りクエリがプライマリのdead tupleの片付けを止め、**bloat** を膨らませます。VACUUMが古い行を消せずテーブル・インデックスが膨れ、その膨れがさらにスキャン性能を落とす悪循環です。Bloat管理とautovacuumチューニングは [PostgreSQLのVACUUMとAutovacuum設計](/ja/posts/postgresql-vacuum-autovacuum-tuning/) に、インデックス・テーブルの整理と保持期間は [PostgreSQL パーティショニングとデータ保持の実務設計](/ja/posts/postgresql-partitioning-retention-design/) にまとめてあります。

実務の選択は3つです。

1. **既定（ストリーミング遅延30秒、feedback off）** — 短いオンラインクエリだけをレプリカへ送るなら衝突はまれです。最も単純です。
2. **分析・レポートのような長いクエリは専用レプリカで** — そのレプリカにだけ `max_standby_streaming_delay = -1` と `hot_standby_feedback = on` を設定し、プライマリのbloatを監視します。長時間クエリは `statement_timeout` で上限を付けます。
3. **衝突時にアプリケーションがリトライ** — `40001` エラーを受けたら短いバックオフでプライマリまたは別のレプリカへリトライします。リトライ方針は [サーキットブレーカーとリトライの実務設計](/ja/posts/circuit-breaker-and-retry-design/) に従います。

## 5. Read-Your-Own-Writes（RYOW）と安全なフォールバック設計

### 5.1 書いた直後に読み取りから消えるデータ

Read/Write分離を有効にすると、最初にユーザーの不満が出るのが **書き込み直後の読み取り** です。ユーザーがプロフィールを編集して保存したのに、リダイレクト先のページがレプリカから読まれて古い値を表示します。決済を終えたのに注文詳細が「注文なし」と出ます。書き込みがプライマリでコミットされてからWALがレプリカへ届きリプレイされるまでの短い窓（通常は数ms〜数百ms、負荷・GC・ネットワーク状態によっては数秒）に起きます。これを防ぐ性質が **Read-Your-Own-Writes（RYOW）** です。「自分が書いたものは、自分が読み戻すとき必ず見える」。

解決は1つの仕組みではなく層を重ねます。書き込み直後に **どこから読ませるか** を決めるルーティング制御（ピン固定・LSNウォーターマーク）、書き込みと読み取りの間の遅延をなくす複製オプション（`synchronous_commit = remote_apply`）、そしてレプリカがおかしいときに安全に戻すフォールバックです。

### 5.2 方法1 — 短いTTLピン

最も単純なのは「書いたばかりのユーザーはしばらくプライマリから読む」です。書き込みがコミットされたらRedis・セッション・クッキーに短いTTLのピンを残し、ルーティング判断時にピンがあればレプリカではなくプライマリを選びます。

```java
// 書き込みコミット直後
redis.opsForValue().set("rw:pin:" + userId, "1", Duration.ofSeconds(5));

// 読み取りルーティング
boolean pinned = redis.hasKey("rw:pin:" + userId);
if (pinned) {
    return TransactionDefinition.PROPAGATION_REQUIRES_NEW;  // プライマリへ送る readOnly=false トランザクション
}
```

- **TTLはレプリケーション遅延の上限より長く** 取る必要があります。平常時100msなら5秒で十分ですが、遅延が一時的に3秒まで跳ねればTTLの中でも古い値を読みます。だからピンは概ねの安全網で、正確な保証はLSNウォーターマークか `remote_apply` が担います。
- ピンの単位をユーザー・セッション・リクエストのどれにするか決めます。ユーザー単位なら全タブ・全端末の読み取りがプライマリへ行き効果は広く、リクエスト単位（クッキー）なら範囲は狭くなります。
- 読み取りメソッドがすでに `@Transactional(readOnly = true)` で開いている場合、ピンを見てもレプリカへ行きます。ピンがあるときはreadOnlyを切るか、外側のルーティングをプライマリへ強制する構造が必要です。

### 5.3 方法2 — LSNウォーターマークルーティング

「自分の書き込みがレプリカに反映されたか」を推測せず、**WAL位置で正確に確かめる** 方法です。書き込みトランザクションのコミット直後、その時点のプライマリのWAL位置をウォーターマークとして保存します。読み取り時にレプリカのリプレイ位置（`pg_last_wal_replay_lsn()`）がウォーターマーク以上なら、レプリカは書き込みを反映済みなのでレプリカで読めます。まだならプライマリへ行くか、少し待ちます。

```java
// 1) 書き込みコミット直後にウォーターマークを記録
String watermark = jdbcTemplate.queryForObject(
    "SELECT pg_current_wal_lsn()::text", String.class);
redis.opsForValue().set("ryow:lsn:" + userId, watermark, Duration.ofSeconds(30));

// 2) レプリカコネクションでリプレイ位置を比較
Boolean caughtUp = replicaJdbcTemplate.queryForObject(
    "SELECT pg_last_wal_replay_lsn() >= ?::pg_lsn", Boolean.class, watermark);

if (!Boolean.TRUE.equals(caughtUp)) {
    // プライマリへフォールバック、または少し待って再確認
}
```

設計時に覚えておく細部があります。

- **LSN比較は同じPostgreSQLクラスタ内でのみ意味があります。** 別クラスタ・別インスタンスのLSNは比べられません。逆に同一クラスタならLSNはクラスタ全体で共通なので、レプリカがウォーターマーク以上までリプレイしたなら、それより前のすべてのWAL（自分のコミットを含む）が反映済みです。
- **`pg_current_wal_lsn()` はWAL書き込み位置** です。`COMMIT` が返った時点が既定の `synchronous_commit = on` なら、コミットWALはプライマリのディスクへflush済みです。`synchronous_commit = off` ではコミットが非同期に書かれるため、「コミット返却時点のLSN」と実際のコミットレコードのLSNがずれることがあります — `synchronous_commit = off` を使いながらRYOWを正確に保証するのは難しいです。
- **比較するリプレイ位置と実際のクエリが同じレプリカで実行される必要があります。** レプリカが複数あり、手前にロードバランサーやPgBouncerプールがあると、LSNを確認したレプリカとデータを読むレプリカが別になり得ます。レプリカを1本に固定する（1プールに1レプリカ）か、アプリケーションでレプリカ別に位置を管理して比較します。
- プライマリの `pg_stat_replication` で見る `replay_lsn` を基準に使うこともできますが、レプリカ自身が `pg_last_wal_replay_lsn()` を返す方が新しく正確です。
- ウォーターマークが一定時間内に追いつかない（複製停滞）なら、無限に待たずプライマリフォールバックへ移します（5.5節）。

```mermaid
sequenceDiagram
  participant C as クライアント
  participant A as アプリケーション
  participant P as Primary
  participant R as Replica
  C->>A: プロフィール保存
  A->>P: UPDATE コミット
  P-->>A: OK
  A->>P: pg_current_wal_lsn()
  P-->>A: 0/1A2B3C0 · ウォーターマーク保存
  C->>A: プロフィール再取得
  A->>R: pg_last_wal_replay_lsn() >= ウォーターマーク?
  R-->>A: まだ不足
  A->>P: プライマリで読んで応答
  Note over A,R: 次の読み取りでレプリカが追いつけばレプリカを使う
```

### 5.4 方法3 — synchronous_commit = remote_apply

レプリケーション遅延の窓自体をなくす方法もあります。PostgreSQLの `synchronous_commit` はトランザクションコミットがどこまで待つかを決めます。

| 設定 | コミットが待つ場所 | RYOW保証 |
|---|---|---|
| `off` | ローカルWAL書き込みのみ（非同期flush） | なし |
| `local` | プライマリのディスクflush | なし（レプリカ遅延の分だけ古い） |
| `on`（既定） | 同期レプリカの **flush**（ディスク書き込み） | flushまでは反映済みだがリプレイ前の可能性 |
| `remote_write` | 同期レプリカのOS write | リプレイ前の可能性 |
| `remote_apply` | 同期レプリカの **replay（リプレイ）** | このコミット以降の読み取りで確実に見える |

`synchronous_commit = remote_apply` にすると、コミットは同期レプリカへ **適用（リプレイ）されるまで** 待つので、コミットが返った後にそのレプリカを読めば書き込んだ値が必ず見えます。代わりに代償があります。

- **レイテンシ** — コミットごとにネットワーク往復とレプリカのリプレイ時間が乗ります。ローカルコミットが1〜2msなら `remote_apply` は数ms〜数十msになり得て、書き込みスループットに直接効きます。
- **可用性** — `synchronous_standby_names` で指定した同期レプリカがないとコミットがそのまま待ちます。レプリカ障害がそのまま書き込み停止につながらないよう、同期対象を非同期へ切り替える運用方針（`synchronous_standby_names` の変更・再読み込み）を決めておきます。
- **対象の限定** — 同期レプリカは通常1本だけです。2本目のレプリカは非同期のままなので、やはり遅れます。

ですから全体を `synchronous_commit = remote_apply` にするより、失ってはいけない少数のトランザクションにだけセッション単位で `SET LOCAL synchronous_commit = remote_apply` を付ける方が現実的です。例えば決済完了のように「コミット直後にすぐ見えなければならない」書き込みだけに使います。

### 5.5 レプリカ障害・遅延時のフォールバック

レプリカが落ちた、または遅延が閾値を超えたときに読み取りをレプリカへ送り続けると、エラーが出たり古い値が積み上がったりします。逆にすべての読み取りをすぐプライマリへ送ると、プライマリが書き込みと読み取りを同時に背負い、**書き込みまで遅くなる連鎖障害** になります。閉ループで設計します。

```mermaid
flowchart TD
  Q["読み取りリクエスト"] --> RO{"Spring readOnly トランザクションか?"}
  RO -->|"いいえ"| P1["Primary"]
  RO -->|"はい"| PIN{"書き込み直後のピンがあるか?"}
  PIN -->|"はい"| P2["Primary"]
  PIN -->|"いいえ"| CB{"レプリカのサーキットが閉じているか?<br/>lagは閾値以下か?"}
  CB -->|"いいえ · 障害・遅延"| P3["Primaryフォールバック<br/>+ 状態を記録"]
  CB -->|"はい"| WM{"レプリカはLSNウォーターマークに<br/>追いついたか?"}
  WM -->|"はい · ウォーターマークなし"| R1["Replica"]
  WM -->|"いいえ"| W{"短い待ち時間内に<br/>追いつくか?"}
  W -->|"はい"| R1
  W -->|"いいえ"| P4["Primaryフォールバック"]
```

- **ヘルスチェックと閾値** — レプリカごとに `pg_is_in_recovery()`・接続状態、`replay_lag` または `pg_wal_lsn_diff` のバイト数を定期確認します。閾値（例: `replay_lag > 2秒`、または連続N回エラー）を超えたらサーキットを開きます。
- **サーキットブレーカー** — レプリカ呼び出しを [サーキットブレーカーとリトライの実務設計](/ja/posts/circuit-breaker-and-retry-design/) の状態遷移（half-openで断続確認）で包みます。開いている間はプライマリへフォールバックします。
- **フォールバックでプライマリを殺さない** — フォールバックが全読み取りへ一斉に流れてはいけません。プライマリの余力とフォールバック割合の上限を決め、フォールバック時はキャッシュや静的応答で負担を減らし、失敗した照会をリトライで増幅させません。サーキットが再び閉じるときは徐々にレプリカへ戻します（hysteresis）。
- **読み取りの優先度** — 在庫確認のように正確さが大事な読み取りは最初からプライマリへ、一覧・検索のように遅延に寛容な読み取りだけレプリカへ、という規則を置くとフォールバック構成が単純になります。マルチテナントなら、テナント別の分離モデルとルーティングを一緒に設計します（[マルチテナンシー実務設計](/ja/posts/multitenancy-architecture-design/)）。
- **観測** — ルーティング結果（Primary/Replicaの選択比率）、フォールバック回数、ウォーターマーク未達による待機・フォールバック時間、衝突キャンセル（`40001`）件数を指標として残します。インデックスやクエリプランが悪いとレプリカクエリが長くなり、hot standby衝突とbloatが一緒に育つので、[PostgreSQLインデックス設計](/ja/posts/postgresql-index-design/) の基準で先にクエリを整えます。

## 6. まとめ — 導入前チェックリスト

- **ルーティングは本当に動いているか** — `AbstractRoutingDataSource` だけなら `doBegin` が先にコネクションを掴み、すべてプライマリへ行きます。`LazyConnectionDataSourceProxy` で包むか、6.1.2+なら `setReadOnlyDataSource(replica)` を使い、レプリカの `pg_stat_activity` で確認します。
- **トランザクション境界を点検する** — `readOnly` の外側トランザクション内の `REQUIRED` 書き込みはレプリカへ行って失敗します。`REQUIRES_NEW` はプールを2倍使うのでプールサイズと一緒に見ます。自己呼び出し・`SUPPORTS`・OSIV（`open-in-view=false`）も確認します。
- **readOnlyは契約** — FlushModeが `MANUAL` になり、UPDATEは黙って無視されます。レプリカは実際に読み取り専用（hot standby）にします。
- **PgBouncerは1.26.2以上** — 2026-12-15のリリースは10件のCVE（うちprepared statementの二重解放 CVE-2026-145681、トランザクションプーリングのパケット混線 CVE-2026-145683）を修正しました。`max_prepared_statements` の既定値200は1.24.0からです。
- **トランザクションプーリングのNever機能を避ける** — セッション `SET`、`LISTEN`、`WITH HOLD` カーソル、`PRESERVE ROWS` 一時テーブル、セッションadvisory lock、SQLレベル `PREPARE`。それぞれ起動パラメータ・`SET LOCAL`・`pg_advisory_xact_lock()`・`ON COMMIT DROP` に置き換えます。DDL後に `cached plan must not change result type` が出たら `RECONNECT` を検討します。
- **プールは2層に分ける** — HikariCPはインスタンスごとに小さく（例: 10）、PgBouncer `default_pool_size` でPostgreSQLの手前を集約。プライマリ用・レプリカ用のPgBouncerを別々に置きます。
- **遅延はLSNで計る** — `pg_wal_lsn_diff(sent_lsn, replay_lsn)` と `replay_lag`。`now() - pg_last_xact_replay_timestamp()` は暇なプライマリで誤って大きくなります。
- **hot standby衝突を設計する** — `max_standby_streaming_delay` の既定は30秒、超えると `40001` でキャンセル。`hot_standby_feedback = on` はキャンセルを減らす代わりにプライマリのbloatを膨らませます（`wal_receiver_status_interval` 既定10秒）。
- **RYOWは層で保証する** — 短いTTLピン → LSNウォーターマーク比較 → 必要なら `synchronous_commit = remote_apply`（遅延・可用性のトレードオフ）→ レプリカ障害時はサーキットブレーカーでプライマリへフォールバック（過負荷防止込み）。

Read/Write分離はDBをもう1台足すことではなく、**トランザクションの境界、セッションの限界、複製の時間差** をコードと設定で扱うことです。ルーティングが動くことだけ確かめて先へ進むと、5章のRYOW問題が本番で噴き出し、PgBouncerを既定値のまま使うとprepared statementとセッション機能でつまずきます。4つの点 — コネクション取得のタイミング、伝播、PgBouncerのプーリング、レプリケーション遅延 — を順に押さえれば、分離構成はずっと静かになります。

あわせて読みたい: [Spring @Transactional実務設計](/ja/posts/spring-transactional-pitfalls/)、[タイムアウトとコネクションプール実務設計](/ja/posts/timeout-and-connection-pool-design/)、[Spring Boot 4 の仮想スレッド](/ja/posts/spring-boot-4-virtual-threads/)、[マルチテナンシー実務設計](/ja/posts/multitenancy-architecture-design/)、[PostgreSQLインデックス設計](/ja/posts/postgresql-index-design/)、[PostgreSQLのVACUUMとAutovacuum設計](/ja/posts/postgresql-vacuum-autovacuum-tuning/)、[PostgreSQL パーティショニングとデータ保持の実務設計](/ja/posts/postgresql-partitioning-retention-design/)、[分散ロックの実務設計](/ja/posts/distributed-lock-design/)、[無停止スキーママイグレーション実務設計](/ja/posts/zero-downtime-schema-migration/)、[サーキットブレーカーとリトライの実務設計](/ja/posts/circuit-breaker-and-retry-design/)。
