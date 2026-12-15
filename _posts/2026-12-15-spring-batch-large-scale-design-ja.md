---
layout: post
title: "SpringBatch6大規模バッチ実務設計：Reader選定とRetry・Skipのトランザクション、ローカルチャンキングとパーティショニング"
summary: "1,200万件のリマインダ配信バッチが40分から6時間に伸びた原因は、Spring Boot 4への更新でした。Batch 6の新しいチャンクモデルで何が変わったのか、Reader選定、インプレース再試行が生むトランザクションの罠、ローカルチャンキングとパーティショニングまでを実務目線で整理します。"
image: /img/og/spring-batch-large-scale-design-ja.png
image_alt: "SpringBatch6大規模バッチ実務設計：Reader選定とRetry・Skipのトランザクション、ローカルチャンキングとパーティショニング"
category: 開発
lang: ja
ref: spring-batch-large-scale-design
permalink: /ja/posts/spring-batch-large-scale-design/
---

<dl class="facts">
  <div><dt>Batch 6.0</dt><dd>2025<small>.12</small></dd></div>
  <div><dt>retryLimit</dt><dd>再試行</dd></div>
  <div><dt>Reader</dt><dd>Keyset</dd></div>
  <div><dt>並列</dt><dd>分割</dd></div>
</dl>

## 「1,200万件なのに6時間かかりました」

決済リマインダメールを送るバッチでした。対象会員1,200万人、チャンクサイズ1,000、実行時間は6時間20分。前日は40分でした。変わったのは**Spring Boot 3.5から4.0へ上げたこと**だけです。

ログを見ると、チャンクが終わるたびに `select count(*)` が1回余分に打たれ、ページが進むほどチャンク処理時間が単調に伸びていました。3,000ページ目あたりでは1チャンクに4秒かかっていました。原因は三つです。

1. `RepositoryItemReader` と `Pageable` の組み合わせが**OFFSETページング**で、後ろほど遅くなっていました。
2. `JpaItemWriter` が**`merge()` のまま**で、新規INSERTなのに1件ごとにSELECTが出ていました。
3. `retryLimit(3)` は5.xでは「合計3回の試行」でしたが、6.xでは**「再試行3回（合計4回）」**になり、失敗したチャンクがもう一度走っていました。

Spring Batch 6は単なるバージョンアップではありません。ドメインモデルは不変になり、チャンク処理エンジンは新しく実装され、再試行は**同じトランザクションの中でインプレースに**回る方式へ変わりました。5.xの感覚で調整した値が6.xでは別の意味を持つ箇所がかなりあります。

この記事は、大規模バッチが実際に詰まる順番で整理します。

1. **Boot 4 / Batch 6で何が変わり、どのスタータを選ぶのか**（1章）
2. **Reader：Cursorはいつ使い、PagingはなぜKeysetでなければならないのか**（2章）
3. **Writer：`JdbcBatchItemWriter` と `JpaItemWriter` の実際の差**（3章）
4. **Retry・Skipがトランザクションと出会う地点 — 本記事の核心**（4章）
5. **Multi-threaded Step / ローカルチャンキング / パーティショニングの選択**（5章）
6. **運用チェックリスト**（6章）

## 1. Spring Boot 4 + Spring Batch 6の骨格

### 1.1 スタータが二つに分かれた

Spring Batch 6.0は2025年12月にGA、6.1は2026年11月19日に登場しました。最小Javaバージョンは17のままですが、依存するフレームワークが一世代上がります。Spring Framework 7、Spring Integration 7、Spring Data 4、Spring AMQP 4、Spring for Apache Kafka 4、Micrometer 1.16です。

最初にぶつかる変化は**スタータの分離**です。

```gradle
// インメモリ（リソースレス）バッチ — メタデータをどこにも残さない
implementation 'org.springframework.boot:spring-boot-starter-batch'

// JDBCメタデータ（BATCH_*テーブル）が必要ならこちら
implementation 'org.springframework.boot:spring-boot-starter-batch-jdbc'
```

Boot 4.0からは `spring-boot-starter-batch` だけ入れると**`ResourcelessJobRepository`** が既定になります（3.4 / Batch 5.2で導入されたものが6.0で既定へ昇格）。DataSourceビーンがあっても自動ではJDBCストアに変わりません。明示的に選ぶ必要があります。

これが運用で何を意味するかが重要です。

| | `ResourcelessJobRepository`（既定） | JDBC `JobRepository` |
|---|---|---|
| 再起動（restart） | 不可 — ExecutionContextがない | 可能、失敗地点から |
| 完了ジョブの重複実行判定 | なし（毎回が新しい実行） | `JobInstanceAlreadyCompleteException` |
| 複数インスタンス（Pod） | インスタンスごとに別世界 | DBが単一の真実 |
| 実行履歴の照会 | なし | `BATCH_*` テーブル |
| テスト | `JobRepositoryTestUtils` が `UnsupportedOperationException` | 正常 |

`JobRepositoryTestUtils.removeJobExecutions()` は内部で `deleteJobExecution()` を呼びますが、リソースレス実装はこのメソッドをサポートしません。テストで初期化が必要なら `@DirtiesContext` でコンテキストを立ち上げ直すのが現実的です。Boot 4はテストスタータも `spring-boot-starter-batch-test` と `spring-boot-starter-batch-jdbc-test` に分けたので、本体のスタータと揃える必要があります。

**運用バッチなら `spring-boot-starter-batch-jdbc` です。** 明確な理由がない限り、再起動と重複実行判定を捨てる理由はありません。

```mermaid
flowchart TB
  A["spring-boot-starter-batch"] --> B{"メタデータをDBに残すか"}
  B -->|"いいえ — 単発・テスト"| C["ResourcelessJobRepository<br/>再起動・重複判定なし"]
  B -->|"はい — 運用"| D["spring-boot-starter-<br/>batch-jdbc"]
  D --> E{"自動構成か明示構成か"}
  E -->|"自動構成"| F["spring.batch.jdbc.* プロパティ<br/>BATCH_* テーブルを自動生成"]
  E -->|"明示構成"| G["@EnableBatchProcessing<br/>+ @EnableJdbcJobRepository"]
  G --> H["JdbcDefaultBatch<br/>Configuration 継承も可"]
```

### 1.2 設定：`@EnableBatchProcessing` は「共通」だけを担う

5.xでは `@EnableBatchProcessing` がJDBC基盤と結び付いていました。6.0では役割が分かれます。

```java
// v5
@EnableBatchProcessing(dataSourceRef = "batchDataSource", taskExecutorRef = "batchTaskExecutor")

// v6
@EnableBatchProcessing(taskExecutorRef = "batchTaskExecutor")
@EnableJdbcJobRepository(dataSourceRef = "batchDataSource")
```

`EnableJdbcJobRepository` / `EnableMongoJobRepository` がストア固有の設定を担い、`@EnableBatchProcessing` は共通属性だけを見ます。プログラム方式なら `DefaultBatchConfiguration` ではなく**`JdbcDefaultBatchConfiguration`** を継承します。

ここに罠が一つ。**Bootの自動構成を使いたいなら `@EnableBatchProcessing` を付けてはいけません。** `BatchJdbcAutoConfiguration` は `@ConditionalOnMissingBean(value = DefaultBatchConfiguration.class, annotation = EnableBatchProcessing.class)` で退くため、二つを混ぜるとスキーマ初期化（`spring.batch.jdbc.initialize-schema`）まで自分で負うことになります。

### 1.3 インターフェースが統合された

- `JobRepository extends JobExplorer` — `JobExplorer` ビーンは不要になり、非推奨です。
- `JobOperator extends JobLauncher` — `JobLauncher` ビーンも非推奨、実行は `JobOperator` で。
- `MapJobRegistry` は**任意**になりました。ビーン登録すればコンテキストのジョブを自ら埋めます（`JobRegistrySmartInitializingSingleton` は非推奨）。
- `JobOperatorFactoryBean` とtasklet・chunkステップの**トランザクションマネージャ設定が任意**になりました。
- `BatchConfigurer` はすでに削除済みです。

### 1.4 ドメインモデルが不変になった

- `JobParameter` が**record**になりました。名前がパラメータ自身に入ります（`JobParameters` は `Map` ではなく `Set`）。
- エンティティIDが `Long` から**`long`** へ。nullチェックで「保存前」を判定していたコードはコンパイルから止まります。
- **Reader/Writerを既定コンストラクタ+setterで作れません。** 必須依存はコンストラクタで受けます。`*Builder` は残っているので、カスタムアーティファクトだけ直せば済みます。
- 実行履歴を「浅く」照会できません。ジョブインスタンスを長く保持せず、1 JVM 1ジョブの習慣を守るのが安全です。

スキーマも一つ変わります。シーケンス `BATCH_JOB_SEQ` が**`BATCH_JOB_INSTANCE_SEQ`** に。6.0用のマイグレーションスクリプトは `spring-batch-core/src/main/resources/org/springframework/batch/core/migration/6.0` にあります。そして**5.xで失敗したジョブインスタンスは6.xで再起動できません**。ジョブパラメータの直列化形式が変わったためです。上げる前に失敗インスタンスを片付けるか成功させておく必要があります。

### 1.5 新しいチャンクモデル

```java
// レガシー（5.x実装） — v6全体で非推奨のまま維持
new StepBuilder("step", jobRepository).<Member, Mail>chunk(1000, transactionManager)

// 新しい実装
new StepBuilder("step", jobRepository)
    .<Member, Mail>chunk(1000)
    .transactionManager(transactionManager)
    .reader(reader)
    .processor(processor)
    .writer(writer)
    .build();
```

`chunk(int)` で始まる新モデルは**チャンク処理エンジンそのものが違います。** レガシーな `chunk(int, PlatformTransactionManager)` はv6の間ずっと非推奨で残り5.xの挙動を保ちますが、保守されないコードです。4章の再試行・リスナーの挙動差はすべて**新モデル基準**で、レガシーメソッドを使えば古い挙動が残ります。この事実がマイグレーション中の混乱の主因になります。

可観測性も変わりました。Micrometerのグローバル `MeterRegistry` を使わず、**`ObservationRegistry` ビーンを登録しないと**バッチ指標が集まりません。

## 2. Reader：Cursorはいつ、PagingはなぜKeysetか

### 2.1 `JdbcCursorItemReader` — 速いが条件がある

単一の `ResultSet` をストリーミングします。実装が単純で、カーソルを一度開けば済むので読み取り自体は最速です。代わりに三つの制約が付きます。

- **スレッドセーフではありません。** Multi-threaded Stepでそのまま使えず、パーティショニングでもパーティションごとに新しいインスタンスが必要です。
- **Stepが終わるまでコネクションを占有します。** 6時間のStepなら6時間、プールから1本が握られたままです。
- **JDBCドライバのフェッチ挙動を知る必要があります。**

ドライバごとに違います。

| DB / ドライバ | カーソルで読まれる条件 | 見落としやすい点 |
|---|---|---|
| MySQL（Connector/J） | `fetchSize = Integer.MIN_VALUE` + forward-only、read-only | 既定は結果全体をメモリに載せる |
| PostgreSQL（pgJDBC） | **`autoCommit = false`** かつ `fetchSize > 0` | autoCommitが有効だと `fetchSize` を渡しても全部読む |
| Oracle | `fetchSize` だけで動く | ドライバ既定がすでにカーソル |

Spring Batchの `JdbcCursorItemReader` は `fetchSize` を指定できますがautoCommitは触りません。通常はStepトランザクションが開くので問題になりませんが、**`autoCommit=true` で回るステップ**（トランザクションなしのtasklet経路など）で使うと、PostgreSQLでは黙って全体を読み込みます。

### 2.2 `JdbcPagingItemReader` — 実質Keysetページング

「ページング=OFFSET」と思われがちですが、Spring Batchの `JdbcPagingItemReader` は `sortKey` を渡すと**キーセット方式**でクエリを組み立てます。最初のページは `LIMIT n`、2ページ目以降は `WHERE sort_key > ?` が付きます。

```java
@Bean
public JdbcPagingItemReader<Member> reader(DataSource dataSource) throws Exception {
    Map<String, Object> params = Map.of("status", "ACTIVE");

    return new JdbcPagingItemReaderBuilder<Member>()
            .name("remindReader")
            .dataSource(dataSource)
            .queryProvider(queryProvider(dataSource))
            .parameterValues(params)
            .rowMapper((rs, n) -> new Member(rs.getLong("id"), rs.getString("email")))
            .pageSize(1000)
            .build();
}

@Bean
public SqlPagingQueryProviderFactoryBean queryProvider(DataSource dataSource) {
    SqlPagingQueryProviderFactoryBean provider = new SqlPagingQueryProviderFactoryBean();
    provider.setDataSource(dataSource);
    provider.setSelectClause("select id, email");
    provider.setFromClause("from member");
    provider.setWhereClause("where status = :status");
    provider.setSortKey("id");
    return provider;
}
```

公式ドキュメントがはっきり書いている条件が一つあります。

> It is important to have a unique key constraint on the `sortKey` to guarantee that no data is lost between executions.

**`sortKey` に一意制約とインデックスがないと、ページ境界で行が欠落したり重複したりします。** たとえば `created_at` だけで並べると、同じ秒に作られた行がページ境界にまたがったとき `> ?` の比較で切り落とされます。実務では `(created_at, id)` のような一意な複合キーにするか、いっそPKをソートキーにします。再起動時は最後に読んだ `sortKey` の値から最初のページを探すため、その値が一意でないと再開位置もずれます。

### 2.3 `JpaPagingItemReader` / `RepositoryItemReader` — OFFSETの罠

JPA系のページングReaderは内部で `setFirstResult` / `setMaxResults`、つまり**OFFSET / FETCH**を使います。三つのコストが付きます。

1. **後ろのページほど `O(N)`。** `OFFSET 1,199,000` は手前の120万行を数えて捨ててから1,000行を返します。インデックスがあってもスキャン費用は減りません。
2. **ページごとに永続化コンテキストを空にします。** `JpaPagingItemReader` は `EntityManager.clear()` を呼びます。メモリは守られますが、同じトランザクションで前のアイテムを参照するロジックは壊れます。
3. **`RepositoryItemReader` は `Page` を返すとページごとに `count` クエリも出ます。** チャンク1,000件なら1,000件ごとに1回。

1,200万件規模なら、最初のページと最後のページで処理時間が10倍以上開きます。選択肢は三つです。

- **`JdbcPagingItemReader` に替える。** エンティティが不要なら最も簡単で効果が大きい。
- **`AbstractPaginatedDataItemReader` を継承してカスタムKeyset Readerを作る。** `doPageRead()` の中で `WHERE (created_at, id) > (?, ?)` を直接書きます（[カーソルページネーション実務設計](/ja/posts/cursor-pagination-design/)で整理した方式そのままです）。
- **ソートキーをPKに固定して範囲を分ける。** 5章のパーティショニングへ自然につながります。

### 2.4 `pageSize` と `chunkSize` は揃える

`JdbcPagingItemReader` のドキュメントが勧めるのは**大きめの `pageSize` と同じサイズのコミット間隔**です。`pageSize=1000`、`chunk=1000` ならクエリ1回がチャンク1個に正確に対応します。`pageSize=100`、`chunk=1000` ならチャンク1個にクエリ10回、`pageSize=1000`、`chunk=100` ならページを使い切らず捨てる行が出ます。両者を別にする理由はほとんどありません。

## 3. Writer：`JdbcBatchItemWriter` と `JpaItemWriter`

### 3.1 `JdbcBatchItemWriter`

`NamedParameterJdbcTemplate` でバッチ実行します。本当の性能は**ドライバのバッチ書き換え**を有効にしたときに出ます。

```properties
# MySQL Connector/J — 複数INSERTを一つのマルチバリューINSERTへ書き換え
spring.datasource.url=jdbc:mysql://db:3306/app?rewriteBatchedStatements=true

# PostgreSQL pgJDBC — バッチINSERTをマルチバリューへまとめる
spring.datasource.url=jdbc:postgresql://db:5432/app?reWriteBatchedInserts=true
```

このオプションが切れていると、JDBCの `addBatch()` は**1件ずつ送るのとほぼ同じ**です。往復回数が減らないので、「バッチで入れたのに遅い」の大半はここにあります。

```java
@Bean
public JdbcBatchItemWriter<Mail> writer(DataSource dataSource) {
    return new JdbcBatchItemWriterBuilder<Mail>()
            .dataSource(dataSource)
            .sql("insert into mail_queue (member_id, subject, created_at) values (:memberId, :subject, :createdAt)")
            .beanMapped()
            .build();
}
```

`beanMapped()` はプロパティ名でパラメータを埋めます。プロパティ名がSQLパラメータと違うなら `itemSqlParameterSourceProvider` で明示します。

### 3.2 `JpaItemWriter`

既定の動作は `EntityManager.merge()` です。**mergeは「あれば更新、なければ挿入」なので、エンティティが永続化コンテキストになければSELECTが先行します。** 新規INSERTだけのバッチでは、このSELECTは純粋な無駄です。

```java
@Bean
public JpaItemWriter<Mail> writer(EntityManagerFactory emf) {
    JpaItemWriter<Mail> writer = new JpaItemWriter<>(emf);
    writer.setUsePersist(true);   // mergeではなくpersist — SELECTを省く
    return writer;
}
```

`setClearPersistenceContext(true)` が既定（5.1以降）で、チャンクごとにコンテキストを空にします。メモリは安全ですが、同じトランザクションで前のアイテムを参照すると追加SELECTが出ます。

| | `JdbcBatchItemWriter` | `JpaItemWriter` |
|---|---|---|
| SQL制御 | 自分で書く（調整自由度最大） | JPAが生成 |
| 新規INSERT | バッチ書き換えで非常に速い | `usePersist(true)` が必要 |
| UPDATE | `CASE WHEN` や一時テーブルが必要 | `merge` が自然 |
| エンティティライフサイクル | なし（監査・イベント不動作） | `@PrePersist`・`@LastModifiedDate` が動く |
| 大量性能 | 最良 | 中程度（永続化コンテキストのコスト） |

**大量INSERTは `JdbcBatchItemWriter`、エンティティイベントや監査が必要なら `JpaItemWriter`** というのが実務の線引きです。混ぜるときは `JpaItemWriter` でflushしてから `JdbcBatchItemWriter` へ渡す順序を守ります（同じトランザクションなのでflushの地点がずれると壊れます）。

## 4. Retry・Skipがトランザクションと出会う地点（核心）

ここが6.0で最も大きく変わり、最も誤解されている部分です。

### 4.1 再試行がチャンクトランザクションの「中」で回る

5.xの再試行は**stateful retry**でした。Spring Retryベースで、チャンク書き込みが失敗すると**トランザクションをロールバックし、新しいトランザクションでチャンクを再生**しました。6.0の新チャンクモデルはSpring Framework 7のstateless retryを使い、**同じチャンクトランザクションの中でプロセッサやライタを再度呼び出します**。ロールバックなしのインプレース再試行です。

```mermaid
sequenceDiagram
  participant S as チャンクStep
  participant T as トランザクション
  participant D as DB
  S->>T: 1,000件のチャンク開始
  T->>D: BEGIN
  S->>D: INSERT 1,000件（1回目）
  D-->>S: 制約違反の例外
  Note over S,D: 5.xはロールバック後に新トランザクションで再生
  Note over S,D: 6.xは同じトランザクションでインプレース再試行
  S->>D: INSERTを再試行（2回目）
  D-->>S: PostgreSQLはすでにaborted状態
  S->>T: コミットを試行
  T-->>S: 失敗しチャンクをロールバック
```

なぜ問題か。**トランザクションを使用不能にする例外は再試行で復旧できません。**

- **PostgreSQLはクエリ1本が失敗するとトランザクション全体がaborted状態**になります。以後そのトランザクションで何を送っても `current transaction is aborted, commands ignored until end of transaction block` しか返りません。インプレース再試行はこの状態で再びINSERTを試すので、100%失敗します。
- **JPAのflush失敗**も同じです。`EntityManager` が壊れた状態では同じトランザクションで再度flushできません。
- **失敗した試行の副作用は巻き戻りません。** インプレース再試行にロールバックはないので、1回目で半分書いていれば2回目はその上にまた書きます。

だからルールがこう変わります。

> **再試行は「副作用がない、または冪等な」例外だけに。トランザクションを壊す例外は `skip` へ。**

`skip` は違います。Skipが起きると**チャンクをロールバックし、アイテム単位で舐め直します（chunk scanning）。** アイテム1件がトランザクション1つで処理されるので、PostgreSQLのabortedトランザクションもここで切れます。

```java
new StepBuilder("remindStep", jobRepository)
    .<Member, Mail>chunk(1000)
    .transactionManager(transactionManager)
    .reader(reader)
    .processor(processor)
    .writer(writer)
    .faultTolerant()
    .skip(DataIntegrityViolationException.class)   // トランザクションを壊す例外
    .skip(FlatFileParseException.class)
    .skipLimit(500)
    .retry(TransientDataAccessException.class)     // 副作用のない一時的エラー
    .retryLimit(2)                                 // 再試行2回 = 最大3回試行
    .build();
```

### 4.2 `retryLimit(n)` の意味が変わった

最も静かな罠です。コンパイルも通り、警告も出ません。

| 設定 | 5.x（合計試行回数） | 6.x 新モデル（再試行回数） |
|---|---|---|
| `retryLimit(1)` | 1回（再試行なし） | 2回（再試行1回） |
| `retryLimit(3)` | 3回（再試行2回） | 4回（再試行3回） |
| `retryLimit(0)` | 試行不可 | 1回（再試行なし） |

内部的には `RetryPolicy.Builder#maxRetries(n)` に渡されます。5.xと同じ試行回数にするには**1を引きます**。

もう一つ。**書き込みの再試行はチャンク全体が対象です。** チャンク内の1,000件が一つの再試行予算を分け合い、読み取りと処理はアイテム単位で予算が取られます。「1,000件のうち3件失敗 → それぞれ3回」ではなく「チャンク全体が3回」という意味です。

さらにXML（`retry-limit`）とレガシーな `chunk(int, PlatformTransactionManager)` は**5.xの意味を保ちます**。同じプロジェクトで二つのモデルが混ざると、ステップごとに再試行回数が変わります。

### 4.3 リスナーの例外は「致命的」になった

5.xでは `ItemReadListener` / `ItemProcessListener` / `ItemWriteListener` で例外が出ると `StepListenerFailedException` で包み、**アイテム失敗として扱って**いました。だから再試行の対象になり、skipポリシーが許せばそのアイテムはskipされ、ステップは成功しました。

6.xはこれをフレームワークの不具合として扱います。リスナーはread/process/write段階の一部ではなくその周辺の拡張点で、メソッドシグネチャにも例外宣言がありません。したがって**リスナーの例外は再試行・skipの対象ではなく `FatalStepExecutionException` でステップ即失敗**です（`StepListenerFailedException` は削除予定で非推奨）。

- リスナーの中で例外を捕まえてログに残し、握りつぶしてください。
- skip/retryしたいエラーは、リスナーではなく**Reader / Processor / Writer** から投げてください。

### 4.4 `ChunkListener` のコールバックが全部チャンクトランザクションの中へ

5.xは三つのコールバックが別々のトランザクション文脈で動きました。`beforeChunk` はトランザクション内、`afterChunk` は**コミットが終わった後**、`afterChunkError` はロールバック後の `afterCompletion` から。6.xは三つともチャンクトランザクションの**中**で呼ばれます。

| コールバック | 6.x の呼び出し時点 |
|---|---|
| `beforeChunk` | チャンクを読み終え、処理する前 |
| `afterChunk` | チャンクを書き終え、**コミットする前** |
| `onChunkError` | 処理・書き込み失敗時、**ロールバックする前** |

この変化が生む二つの誤り。

1. **`afterChunk` に「コミット後の外部通知」を置いてはいけません。** `afterChunk` が終わった後でもコミットは失敗しえます。外部システムに送ったのにチャンクがロールバックされると、データと通知が食い違います。コミット後の処理は**`TransactionExecutionListener`** へ移すか、トランザクションマネージャをデコレートします。
2. **`onChunkError` 内のDB操作は、これからロールバックされるトランザクションに参加します。** 失敗ログをDBに残すなら **`PROPAGATION_REQUIRES_NEW`** が必要です。

## 5. 並列・拡張：Multi-threaded Step / ローカルチャンキング / パーティショニング

### 5.1 Multi-threaded Step — 6.0では「処理だけ」が並列

5.xで `taskExecutor` を付けるとチャンク全体（読み・処理・書き）がワーカースレッドで動きました。6.0の並行モデルはproducer-consumerで組み直され、結果が変わりました。

- **`ItemProcessor` だけが複数スレッドから呼ばれます。** 処理ロジックはスレッドセーフでなければなりません。
- **読み取りと書き込みはメインスレッドで直列**に行われます。Reader/Writerの同期が不要になった代わりに、**読み書きの速度が全体スループットの上限**になります。
- ワーカースレッドのトランザクションはチャンクトランザクションに伝播しません。トランザクションが必要な処理は `PROPAGATION_REQUIRED` で自ら開きます。
- プールサイズは同時スレッド数以上に。`DataSource` プールが足りないと、ステップではなくプールで待ちます。

**つまり5.xで「書き込みの並列化」を期待して `taskExecutor` を付けたなら、6.xではその効果が消えます。** 更新後に「バッチが遅くなった」と感じる大きな部分がここです。

### 5.2 ローカルチャンキング（6.0で新規）

`ChunkTaskExecutorItemWriter` はチャンクをローカルスレッドプールへ委譲します。リモートチャンキングをローカルスレッドで行う形です。

```java
@Bean
public ChunkTaskExecutorItemWriter<Mail> chunkWriter(ChunkProcessor<Mail> chunkProcessor) {
    ThreadPoolTaskExecutor executor = new ThreadPoolTaskExecutor();
    executor.setCorePoolSize(4);
    executor.setThreadNamePrefix("chunk-worker-");
    executor.setWaitForTasksToCompleteOnShutdown(true);
    executor.afterPropertiesSet();
    return new ChunkTaskExecutorItemWriter<>(chunkProcessor, executor);
}
```

6.0では `spring-batch-integration` の依存が必要でしたが、**6.1からクラスが `org.springframework.batch.core.step.item` に移り**、統合モジュールなしで使えます（旧パッケージは非推奨のサブクラスとして残っています）。チャンク処理を担う `ChunkProcessor` には6.1の `DefaultChunkProcessor` が便利です。

重要なのは**責任の移動**です。ドキュメントが明記しています。

> transaction management of the chunk as well as fault tolerance features (like retry, skip, chunk scanning, etc) are not handled by the `ChunkTaskExecutorItemWriter` nor the driving step, and are the responsibility of the delegate chunk processor.

つまりトランザクション境界、Skip/Retry、チャンクスキャニングを**`ChunkProcessor` の中で自分で**処理します。6.0.2まではここにカウント集計や例外伝播の不具合があり、6.0.3で整理されました。ステップにskipポリシーを掛けるとアイテム単位ではなく**チャンク全体がskip**される挙動もここから来ています。

### 5.3 パーティショニング — 大規模の標準

データをキー範囲で分け、**パーティションごとに独立した `StepExecution`・`ExecutionContext`・トランザクション**を持たせます。この独立性のおかげで三つが同時に成り立ちます。

- **スレッドセーフ**：パーティションごとにReader/Writerが分かれます（Stepスコープ）。
- **再起動可能**：`saveState=true` でパーティション別の進捗が残ります。
- **障害隔離**：一つのパーティションが失敗しても他は完了します。

```java
@Bean
public Partitioner rangePartitioner() {
    return gridSize -> {
        Map<String, ExecutionContext> result = new HashMap<>();
        long size = 1_000_000L;
        for (int i = 0; i < gridSize; i++) {
            ExecutionContext ctx = new ExecutionContext();
            ctx.putLong("from", i * size);
            ctx.putLong("to", (i + 1) * size);
            result.put("partition-" + i, ctx);
        }
        return result;
    };
}

@Bean
public TaskExecutorPartitionHandler partitionHandler(Step workerStep, TaskExecutor taskExecutor) {
    TaskExecutorPartitionHandler handler = new TaskExecutorPartitionHandler();
    handler.setStep(workerStep);
    handler.setTaskExecutor(taskExecutor);
    handler.setGridSize(8);
    return handler;
}
```

ワーカーStepのReaderは `@StepScope` にして `#{stepExecutionContext['from']}` を受け、`WHERE id >= :from AND id < :to` で範囲を絞ります。パーティショニングの唯一の必須条件は**範囲が重ならず、隙間もないこと**です。境界計算が1ずれると静かに重複送信になります。`from <= id < to` のように半開区間へ統一しておいてください。

`DataSource` プールは**同時パーティション数以上**に。パーティション8個+メインスレッド+コネクションを握る他の処理まで考えると `maximumPoolSize` は10〜12必要です。プールが枯れるとバッチは「遅くなる」のではなく、デッドロックに似た待ち状態で止まります（[タイムアウトとコネクションプール実務設計](/ja/posts/timeout-and-connection-pool-design/)）。

```mermaid
flowchart TB
  A["大規模Step"] --> B{"処理（加工）がボトルネックか"}
  B -->|"はい"| C["taskExecutor<br/>6.0から処理だけ並列"]
  B -->|"いいえ"| D{"書き込みがボトルネックか"}
  D -->|"はい"| E["ローカルチャンキング<br/>ChunkTaskExecutor<br/>ItemWriter"]
  D -->|"読み書き両方、再起動が必要"| F["パーティショニング<br/>TaskExecutorPartition<br/>Handler"]
  C --> G["Reader・Writerはメインスレッド<br/>saveState維持"]
  E --> H["トランザクション・Skipは<br/>ChunkProcessorの責任"]
  F --> I["パーティション別<br/>StepExecution<br/>saveState=trueで再起動可"]
```

### 5.4 どれを選ぶか

| 状況 | 選択 | 理由 |
|---|---|---|
| CPU中心の加工（暗号化・変換） | Multi-threaded Step | 処理だけ並列で十分 |
| 書き込みがボトルネック、再起動はそれほど重要でない | ローカルチャンキング | チャンク単位の並列書き込み |
| 数百万件以上、再起動必須 | パーティショニング | 独立StepExecution + saveState |
| 外部API呼び出しが遅い | パーティショニング + バックオフ | パーティション隔離 + [サーキットブレーカーと再試行](/ja/posts/circuit-breaker-and-retry-design/) |

## 6. 運用チェックリスト

### 6.1 `JobRepository` の分離レベル

`create*` 操作の既定分離レベルは**`ISOLATION_SERIALIZABLE`** です。実行履歴は正確になりますが、複数ジョブが同時に走ると競合とロック待ちが生じます。同時実行が多いなら `READ_COMMITTED` や `REPEATABLE_READ` を検討します。

```properties
spring.batch.jdbc.isolation-level-for-create=READ_COMMITTED
```

`@EnableJdbcJobRepository` で明示構成する場合はアノテーション属性で指定します。

### 6.2 `BATCH_*` テーブルは必ず整理する

`BATCH_STEP_EXECUTION`、`BATCH_JOB_EXECUTION`、`BATCH_STEP_EXECUTION_CONTEXT` は実行のたびに増えます。1日4回×365日×ステップ10個なら年間1万4千行を超え、`ExecutionContext` はJSONなので1行数十KBになることもあります。保存期間を決めてアーカイブや削除を行うジョブを別に用意してください。

`ExecutionContext` 自体が大きくなるのも防ぎます。直列化カラム `maxVarCharLength` の既定は**2,500文字**で、超えると `JobExecution` が失敗します。チャンクごとにカウンタを `ExecutionContext` へ積むコードがあれば、まず2,500文字の上限を疑ってください。

### 6.3 再起動シナリオを実際に回す

`saveState=true` のReader/Writerだけが再起動できます。次を実際に確認してください。

- 途中で落としたとき、処理済みの行を二度処理しないか（冪等か）。
- `JdbcPagingItemReader` の最後の `sortKey` から再開位置が正確に復元されるか。
- `JpaPagingItemReader` は**ページ単位で戻ります** — チャンク単位の保存より後ろに巻き戻ることがあります。冪等性がないと二重処理になります。
- カーソル系Readerは `saveState` を有効にすると復元がずれやすい。再起動が不要なら `saveState=false` と明示してください。

### 6.4 デプロイ前チェックリスト

- [ ] 運用バッチなのに `spring-boot-starter-batch`（リソースレス）だけを入れていないか。
- [ ] Boot自動構成と `@EnableBatchProcessing` を混ぜてスキーマ初期化の責任が消えていないか。
- [ ] `JdbcPagingItemReader` の `sortKey` に一意制約とインデックスがあるか。
- [ ] `pageSize` と `chunkSize` が同じか。
- [ ] 大量INSERTの経路で `rewriteBatchedStatements` / `reWriteBatchedInserts` が有効か。
- [ ] 新規INSERTに `JpaItemWriter.merge()` の既定をそのまま使っていないか。
- [ ] `retryLimit` の値を5.xからそのままコピーしていないか（1大きい）。
- [ ] トランザクションをabortedにする例外を `retry` に入れ、`skip` に入れていないか。
- [ ] リスナーが例外を外へ投げていないか（いまはステップ即死）。
- [ ] `afterChunk` にコミット後の外部通知を置いていないか。
- [ ] Multi-threaded Stepに5.x流の書き込み並列化を期待していないか。
- [ ] パーティション範囲が重ならず隙間もないか（半開区間へ統一）。
- [ ] `DataSource` プールサイズが同時スレッド数以上か。
- [ ] `BATCH_*` の整理ジョブと `ExecutionContext` のサイズ上限を把握しているか。

## おわりに

大規模バッチは「速く作る技術」よりも、**間違ったときにどうなるかを知る技術**に近いものです。6.0で再試行がインプレースへ移ったのは性能最適化ではなくトランザクションの意味を単純にする変更で、その代償として「再試行で復旧するエラー」と「skipでしか復旧しないエラー」がはっきり分かれました。この境界が分かれば、Reader/Writerの選択もずっと単純になります。読みはKeysetで一定に、書きはバッチ書き換えで一度に、失敗はskipでアイテム単位まで狭める。もっと並列が必要ならパーティショニングでデータを分けます。

あわせて読みたい記事：[カーソルページネーション実務設計](/ja/posts/cursor-pagination-design/)、[Spring @Transactionalの実務的な罠](/ja/posts/spring-transactional-pitfalls/)、[JPAのN+1とフェッチ戦略](/ja/posts/jpa-n-plus-one-and-fetch-strategy/)、[タイムアウトとコネクションプール実務設計](/ja/posts/timeout-and-connection-pool-design/)、[サーキットブレーカーと再試行実務設計](/ja/posts/circuit-breaker-and-retry-design/)、[Spring Boot 4の仮想スレッド](/ja/posts/spring-boot-4-virtual-threads/)。
