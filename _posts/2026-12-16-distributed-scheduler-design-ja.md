---
layout: post
title: "分散スケジューラ実務設計：@Scheduledの注意点からShedLock、Quartz、K8s CronJobまで"
summary: "3ポッドで深夜の精算バッチが3回動いた——原因は@Scheduledの既定値。単一スレッド・fixedRateのバースト・仮想スレッドの罠からShedLock 7、Quartzクラスタ、K8s CronJob、冪等性設計まで整理します。"
image: /img/og/distributed-scheduler-design-ja.png
image_alt: "分散スケジューラ実務設計：@Scheduledの注意点からShedLock、Quartz、K8s CronJobまで"
category: 開発
lang: ja
ref: distributed-scheduler-design
permalink: /ja/posts/distributed-scheduler-design/
---

<dl class="facts">
  <div><dt>スレッド数</dt><dd>1</dd></div>
  <div><dt>ロック最大保持</dt><dd>10m</dd></div>
  <div><dt>misfire閾値</dt><dd>60秒</dd></div>
  <div><dt>同時実行</dt><dd class="long">Forbid</dd></div>
</dl>

## 「3ポッドで精算バッチが3回動いた」

月曜の深夜3時、精算メールは1通のはずが3通届きました。ポッドを3台に増やした直後で、コードには何の変更もありませんでした。各ポッドが同じ `@Scheduled(cron = "0 0 3 * * *")` をそのまま持っていたからです。

`@Scheduled` はアプリケーションインスタンスの内部でしか時刻を守りません。インスタンスが1台なら問題ありませんが、Kubernetesで2台以上に増やした瞬間、同じジョブがインスタンス数だけ動きます。逆にポッドは元気なのにバッチが一度も動いていないなら、既定のスケジューラスレッド1本を遅い処理が塞いで他の処理が飢えているか、例外がログだけ残して握りつぶされている可能性があります。

この記事は次の順で整理します。

1. **`@Scheduled` の実行セマンティクスと注意点**（1章）
2. **ShedLock 7で重複実行を防ぐ**（2章）
3. **Quartz JDBCクラスタリングと動的スケジュール**（3章）
4. **Kubernetes CronJob**（4章）
5. **選択基準の比較表とアーキテクチャパターン**（5章）
6. **実務チェックリスト**（6章）

## 1. `@Scheduled` の実行セマンティクスと注意点

`@Scheduled` は簡単そうに見えますが、既定値がそのまま本番障害になります。分散環境に移る前に、インスタンス1台でも表れる注意点を4つ整理します。

### 1.1 既定のスレッドは1本

Spring Bootは `@EnableScheduling` があると `ThreadPoolTaskScheduler` を自動構成します。`spring.task.scheduling.pool.size` の既定値は **1** です。スケジュールされたすべての処理が **1本のスレッド** を分け合います。

```properties
spring.task.scheduling.pool.size=4
```

1番の処理が10分かかれば、その10分間2番・3番の処理は順番待ちです。cronメソッドを1つのクラスにまとめたプロジェクトで「ある処理が昨日から動かない」という原因のほとんどがこれです。

`fixedRate` と `fixedDelay` の違いもここで表れます。

| 方式 | 基準時刻 | 実行が遅れたとき |
|---|---|---|
| `fixedRate` | 前回実行の **開始** 時刻 + 周期 | 遅れたtickを飛ばさず、前の実行が終わるたびに **連続バースト（back-to-back）** で実行 |
| `fixedDelay` | 前回実行の **終了** 時刻 + 待ち時間 | 終了後に待ってから次を実行。遅れは積み上がらない |
| `cron` | カレンダー時刻（秒・分・時…） | 時刻を過ぎたら次のtickを待つ |

`fixedRate` のバーストはよく踏む罠です。1分周期の `fixedRate = 60000` なのに処理が5分かかるとします。

```java
@Scheduled(fixedRate = 60_000)  // 1分ごと
void syncOrders() {
    // 実際には5分かかる処理
}
```

最初の実行が5分後に終わると、遅れた4回分のtickが **飛ばされずに立て続けに** 実行されます。翌朝まで解消しないバーストが続くこともあります。周期より長くなる可能性がある処理には、`fixedDelay`（終了後待ち）か `cron` を使うほうが安全です。

### 1.2 仮想スレッドを有効にするとスケジューラが変わる

`spring.threads.virtual.enabled=true`（Java 21+）にすると、Bootは `@Scheduled` 用のスケジューラとして `SimpleAsyncTaskScheduler` を自動構成します。このとき `spring.task.scheduling.pool.size` のような **プール関連のプロパティは無視** されます。

Frameworkのドキュメントはこのスケジューラを「**スケジューラスレッドを1本使うが、スケジュールされた処理の実行ごとに新しいスレッドを立ち上げる**」方式と説明しています。そのため:

- `cron`・`fixedRate` の処理は実行ごとに新しい仮想スレッドを立ち上げます。遅い処理のtickが重なると **同じ処理の実行が重なります**（前の実行が終わる前に次が始まる）。
- **`fixedDelay` の処理は単一のスケジューラスレッドで実行** されます。別々の `fixedDelay` 処理が2つあっても **並列には動かず順番に** 実行されます。

この挙動は Spring Framework の issue [#31900](https://github.com/spring-projects/spring-framework/issues/31900)（6.1.2 / Boot 3.2.1）で文書化され、公式ドキュメントも仮想スレッド環境では `fixedRate`・`cron` を推奨しています。仮想スレッドのサービスで `fixedDelay` を複数置いたら「なぜ処理が一列に並ぶのか」と思ったら、この既定値を思い出してください。（仮想スレッド自体の設定は [Spring Boot 4 仮想スレッド](/ja/posts/spring-boot-4-virtual-threads/) で扱っています。）

```mermaid
flowchart TD
  A["@Scheduled を登録"] --> B{"実行方式"}
  B -->|"cron · fixedRate"| C["スケジューラスレッドが実行を委譲<br/>仮想スレッドなら実行ごとに新しいスレッド"]
  B -->|"fixedDelay"| D["前回終了後 delay だけ待つ<br/>同じスケジューラスレッドで次を実行"]
  C --> E["pool.size が1なら遅い処理ひとつで<br/>他の処理が飢える · fixedRateは遅れたtickをバースト実行"]
  D --> F["仮想スレッドでも単一スケジューラスレッドを共有<br/>別々のfixedDelay処理も直列実行 (#31900)"]
```

### 1.3 例外はログに出して握りつぶされる

`@Scheduled` メソッドが投げた例外は、Springが `TaskUtils.LOG_AND_SUPPRESS_ERROR_HANDLER` で包み、**ログに記録して握りつぶします**。`ScheduledExecutorService` に直接処理を渡していたなら最初の例外でその処理のスケジュールは止まりますが、`@Scheduled` は **スケジュールが生きているまま静かに失敗し続けます**。

3日前から毎時 `NullPointerException` をログに吐きながら誰も気づかない、という状況になります。だから `@Scheduled` には **成功・失敗・所要時間のメトリクスと失敗アラート** がオプションではなく基本です。失敗を外に出したいなら、処理の中で例外を捕まえてメトリクスを記録して再スローするか、実行結果を別テーブルやカウンタに残してください。

### 1.4 cronの書式とタイムゾーン

Springのcronは **6フィールド**（秒 分 時 日 月 曜日）です。UNIX crontabの5フィールドと違うので混同しないでください。日・曜日には `?` が使え、範囲・リスト・ステップ（`0 0 9-18 * * MON-FRI`）をサポートします。

```java
@Scheduled(cron = "0 0 3 * * *", zone = "Asia/Seoul")  // 毎日 03:00 KST
```

`zone` を省略すると **JVM（サーバー）の既定タイムゾーン** で解釈されます。コンテナイメージはふつうUTCで動くので、KSTで書いた03:00が実際には **昼の12時** に動くことが起きます。現場では `zone = "Asia/Seoul"` を明示するか、スケジュールはUTCにして処理の中でビジネスタイムゾーンを扱うのがおすすめです。設定ファイルの `spring.jackson.time-zone` はJacksonのシリアライズにしか使われず、スケジューラのタイムゾーンは変えません。

夏時間（DST）のある地域のタイムゾーンを使うと、切り替え時刻にスケジュールが **飛ばされたり同じ時刻が2回** 実行されたりすることがあります。韓国（`Asia/Seoul`）にDSTはありませんが、グローバルサービスならUTC基準でスケジュールし、ビジネス日付の境界で変換するほうが予測しやすいです。

## 2. ShedLock — 分散ロックで重複実行を防ぐ

インスタンスが複数あるとき、最小の変更で重複実行を防ぐ方法が **ShedLock** です。2026年12月時点の最新は **7.12.0**（2026-11-27、Maven Central）で、Java 17以上で Spring Boot 4.x/3.5、Framework 7.0/6.2 とテストされています。

### 2.1 ShedLockは分散スケジューラではない

READMEの最初の一文が要点です。

> 「if one task is already being executed on one node, execution on other nodes does not wait, it is simply skipped.」
> 「ShedLock is not and will never be full-fledged scheduler, it's just a lock.」

他のノードの処理は **待たずにスキップします（skip）**。つまり:

- 同じ処理が同時に2回動くのは防いでくれます。
- ただし **スケジュールそのものを調停はしません。** 実行中に来た回はそのまま消え、補償実行もありません。
- **何度実行しても安全（冪等）な処理** に向きます。実行中のクラッシュでロックが外れて別ノードが再実行しても、結果が同じでなければなりません。
- ロックは時間ベースなので **ノード間の時計が同期** していることを前提にします。

ShedLockは実行を調停するスケジューラではなく、重なりを防ぐ安全網です。厳密に1回の実行保証、リトライ、実行履歴が必要なら、3章のQuartzや db-scheduler・JobRunr のような分散スケジューラを見るべきです。

```mermaid
sequenceDiagram
  participant P1 as ポッド1
  participant P2 as ポッド2
  participant DB as shedlock テーブル
  P1->>DB: UPDATE shedlock SET lock_until = ... WHERE name = ... AND lock_until <= now
  DB-->>P1: 1 row updated
  P2->>DB: 同じ UPDATE を試す
  DB-->>P2: 0 rows updated
  Note over P2: ロックが取れなければ待たずにスキップ
  P1->>P1: 処理を実行してからロックを解放
```

### 2.2 依存関係と基本設定

```xml
<dependency>
    <groupId>net.javacrumbs.shedlock</groupId>
    <artifactId>shedlock-spring</artifactId>
    <version>7.12.0</version>
</dependency>
<dependency>
    <groupId>net.javacrumbs.shedlock</groupId>
    <artifactId>shedlock-provider-jdbc-template</artifactId>
    <version>7.12.0</version>
</dependency>
```

```java
@Configuration
@EnableScheduling
@EnableSchedulerLock(defaultLockAtMostFor = "PT10M")
class SchedulingConfig {

    @Bean
    LockProvider lockProvider(DataSource dataSource) {
        return new JdbcTemplateLockProvider(
            JdbcTemplateLockProvider.Configuration.builder()
                .withJdbcTemplate(new JdbcTemplate(dataSource))
                .usingDbTime()   // DBサーバーの時計（UTC）を使う
                .build()
        );
    }
}
```

```java
@Component
class SettlementJob {

    @Scheduled(cron = "0 0 3 * * *", zone = "Asia/Seoul")
    @SchedulerLock(name = "settlementJob",
                   lockAtMostFor = "PT10M",
                   lockAtLeastFor = "PT30S")
    void settle() {
        LockAssert.assertLocked();   // ロックなしで実行されたら即失敗
        // ...
    }
}
```

`@EnableScheduling` だけで **`@EnableSchedulerLock` を忘れると**、`@SchedulerLock` は静かに何もしません。設定が抜けるとメソッドはそのまま実行されます。メソッドの先頭に `LockAssert.assertLocked()` を置けば、このミスを起動時に捕まえられます（テストでは `LockAssert.TestHelper.makeAllAssertsPass(true)` で無効化できます）。

### 2.3 PROXY_METHODモードと final・public の罠

ShedLock 4.0.0 から、Spring統合の既定モードは **`PROXY_METHOD`** です。スケジュールされたメソッドをAOPプロキシで包んでロックを取ります。OpenTelemetry など他のフレームワークの `TaskScheduler` 計装と衝突せず、**スケジューラを通さずメソッドを直接呼んでもロックがかかる** のが利点です。

代わりに **`final` メソッドと `public` でないメソッドはプロキシされず、ロックがかかりません。** スケジュールメソッドは `public` かつ非 `final` にしてください。Kotlinなら `open` クラスか、Springコンパイラプラグインのopen処理（`@Component` 付きクラス）が必要です。`TaskScheduler` プロキシモード（`PROXY_SCHEDULER`）に切り替えられますが deprecated で、計装ライブラリとも相性がよくありません。

### 2.4 lockAtMostForとlockAtLeastFor

似た名前ですが役割は正反対です。

| パラメータ | 意味 | 誤ると |
|---|---|---|
| `lockAtMostFor` | ロックを **最大** これだけ保持。ノードが落ちたとき解放される安全網 | 実行時間より短いと処理が終わる前にロックが外れ、**2ノードが同時に実行** |
| `lockAtLeastFor` | ロックを **最小** これだけ保持 | 処理が短くノード間の時計誤差が大きいと **重複実行** の可能性 |

READMEの表現どおり `lockAtMostFor` は「**ノードが落ちた場合のための安全網**」なので、通常の最大実行時間より **ずっと大きく** 取ります。15分周期の処理なら `lockAtMostFor = "14m"` と `lockAtLeastFor = "14m"` を組にして「15分に最大1回」を保証する例が公式ドキュメントにあります。

実行が `lockAtMostFor` より長くなるとロックが外れ、別ノードが同じ処理を再開できます。**ロック時間を伸ばして解決せず**、処理を分割するか、長い処理は別のバッチ（例: [Spring Batch 6](/ja/posts/spring-batch-large-scale-design/)）に移してください。

### 2.5 テーブル、usingDbTime、スキーマ

JDBCロックプロバイダは `shedlock` テーブル1つを使います。`name` が **主キー** でなければなりません。

```sql
-- PostgreSQL
CREATE TABLE shedlock(
  name       VARCHAR(64)  NOT NULL,
  lock_until TIMESTAMP    NOT NULL,
  locked_at  TIMESTAMP    NOT NULL,
  locked_by  VARCHAR(255) NOT NULL,
  PRIMARY KEY (name)
);
```

- `usingDbTime()` はDBサーバーの時計をUTCで使い、**ノード間のクロックスキューを避けます**。READMEは「強く推奨」とし、DBエンジン固有のSQLでINSERT衝突まで防ぐと説明しています。このオプションを外すとアプリケーションサーバーの時計を使います。
- カスタムスキーマはテーブル名にドット表記で渡します: `new JdbcTemplateLockProvider(dataSource, "my_schema.shedlock")`。`search_path` に頼った非修飾名は環境によって別のスキーマを見てしまいます。
- **ロック行を手でDELETEしないでください。** ShedLockは既存のロック行をメモリにキャッシュするので、行を消すとアプリ再起動まで作り直されません。
- JDBCプロバイダは既定でロック操作を新しいトランザクションで実行します。標準でないトランザクションマネージャを使うなら `withTransactionManager(...)` で明示します。
- 監視は `shedlock-micrometer` と `MicrometerLockingTaskExecutorListener` ビーンで付けます。`shedlock.lock.attempts`・`acquired`・`not.acquired`・`execution.duration`・`execution.active`（タグ `lock.name`）が出ます。他のノードが持っていてスキップされた回数が `not.acquired` です。

## 3. Quartz JDBCクラスタ — 動的スケジュールと障害復旧

Quartzが必要になる場面ははっきりしています。スケジュールを **コード投入なしでDBから変え**、一時停止・再開・即時実行のような管理機能が必要なとき、あるいはノードが落ちたら実行中だった処理を別ノードが引き継ぐべきときです。2026年12月時点の最新は **2.5.2**（Maven Central）で、Spring Boot 4 は `spring-boot-starter-quartz` で統合します。

### 3.1 クラスタ設定

```properties
spring.quartz.job-store-type=jdbc
spring.quartz.jdbc.initialize-schema=never   # 本番はFlyway/Liquibaseで管理
spring.quartz.properties.org.quartz.scheduler.instanceId=AUTO
spring.quartz.properties.org.quartz.jobStore.class=org.quartz.impl.jdbcjobstore.JobStoreTX
spring.quartz.properties.org.quartz.jobStore.driverDelegateClass=org.quartz.impl.jdbcjobstore.PostgreSQLDelegate
spring.quartz.properties.org.quartz.jobStore.isClustered=true
spring.quartz.properties.org.quartz.jobStore.clusterCheckinInterval=15000
spring.quartz.properties.org.quartz.jobStore.misfireThreshold=60000
```

- `org.quartz.jobStore.isClustered=true` と `org.quartz.scheduler.instanceId=AUTO` でノードごとに固有のインスタンスIDを自動付与します。クラスタの全ノードは同じ `quartz.properties` を使う必要があります（許される違いはスレッドプールサイズとinstanceIdだけ）。
- **非クラスタインスタンスを同じテーブルに接続してはいけません。** ドキュメントは「深刻なデータ破損」と異常動作を警告しています。
- **ノード間の時計は1秒以内に同期（NTP）** されている必要があります。Quartzドキュメントの明示要件です。
- 本番スキーマは `spring.quartz.jdbc.initialize-schema=never` にしてマイグレーションツールで管理します。Bootの既定は組み込みDBでのみスキーマを初期化します。

### 3.2 ロックとスループット — 3〜4台を超えたら

Quartzクラスタは **QRTZ_LOCKSテーブルの行ロック** でトリガー実行を調停します。既定のSQLは `SELECT * FROM QRTZ_LOCKS WHERE SCHED_NAME = ? AND LOCK_NAME = ? FOR UPDATE` で、トリガーを取得するときに `TRIGGER_ACCESS` 行にロックをかけます。トリガー時刻になると **最初にロックを取ったノード1台だけ** が実行します。

この構造のため **クラスタ全体が1つのロックに直列化** されます。公式ドキュメントは、クラスタ全体のロックを使うためノードが **3台を超えたあたりから** DB性能に応じてスループットが落ちると書いています。短い処理が数千個あるなら、ノードを増やすよりスケジューラを複数に **パーティション分割** することを勧めています。

主な既定値は次のとおりです。

| 設定 | 既定値 | 意味 |
|---|---|---|
| `misfireThreshold` | `60000` ms | 実行時刻を60秒以上過ぎて初めてmisfireとみなす |
| `maxMisfiresToHandleAtATime` | `20` | 1パスで処理するmisfireの上限。多いと他のトリガー実行が止まる |
| `clusterCheckinInterval` | **`7500` ms**（ソース） | 他ノードへのチェックイン周期。落ちたノードの検出速度に影響 |

`clusterCheckinInterval` は 2.5.x ドキュメントの設定表に **15000ms** と書かれていますが、2.5.2 の `JobStoreSupport` ソースのフィールド既定値は **7500ms** です。設定ファイルに値を明示して意図を見えるようにしておくのが安全です。

### 3.3 障害復旧と同時実行

Quartzの強みは障害復旧です。`JobDetail` に **`requestsRecovery`（requests recovery）** を立てておくと、実行中だったノードが落ちたとき、残ったノードがその処理を引き継いで再実行します。復旧が不要な処理は次のトリガー時刻まで解放されるだけです。

同じJobが重ならないようにするには、Jobクラスに **`@DisallowConcurrentExecution`** を付けます。これがないとトリガーが重なったとき、Quartzが同じJobを同時に実行することがあります。

Spring Boot では `JobDetail` ビーンと `Trigger` ビーン（`JobBuilder`・`TriggerBuilder`・`CronScheduleBuilder`）でジョブを登録します。既定のテーブル接頭辞は `QRTZ_` で、`spring.quartz.overwrite-existing-jobs`・`spring.quartz.wait-for-jobs-to-complete-on-shutdown` などのオプションがあります。終了時に実行中のJobを待つ予算は [Graceful Shutdown 実務設計](/ja/posts/graceful-shutdown-design/) につながります。

## 4. Kubernetes CronJob — アプリの外でスケジュールする

アプリケーションとスケジュールを分ける方法もあります。CronJob は `batch/v1`（1.21からStable）で、決まった時刻に **Jobオブジェクトを作成し**、そのJobがさらに **Podを作成します**。

```yaml
apiVersion: batch/v1
kind: CronJob
metadata:
  name: settlement-job
spec:
  schedule: "0 3 * * *"          # K8sのcronは5フィールド — 秒がない
  timeZone: "Asia/Seoul"          # 1.27からStable。省略時はコントローラーノードのローカルTZ
  concurrencyPolicy: Forbid       # 前回のJobが終わっていなければ新しい実行をスキップ
  startingDeadlineSeconds: 300
  successfulJobsHistoryLimit: 3
  failedJobsHistoryLimit: 1
  jobTemplate:
    spec:
      backoffLimit: 2
      activeDeadlineSeconds: 3600
      template:
        spec:
          restartPolicy: Never
          terminationGracePeriodSeconds: 60
          containers:
            - name: settlement
              image: registry.example.com/settlement:1.0.0
```

### 4.1 concurrencyPolicy

| 値 | 動き |
|---|---|
| `Allow`（既定） | 前のJobが終わっていなくても新しいJobを作る |
| `Forbid` | 前のJobがまだ実行中なら新しい実行を **スキップ** |
| `Replace` | 前のJobを **置き換えて** 新しく始める |

このポリシーは **同じCronJobが作ったJobにだけ** 適用されます。別のCronJobの間には制約がありません。`Forbid` では前の実行が終わった後も `startingDeadlineSeconds` が有効なので、遅く終わるとその回が実行され得ることに注意してください。

### 4.2 startingDeadlineSecondsと見逃した実行

`startingDeadlineSeconds` はスケジュール時刻を見逃したとき、**どこまで遅れて開始してよいか** を決めます。省略すると期限はありません。

- この値が **10秒未満だとスケジュールされないことがあります。** CronJobコントローラーが **10秒ごと** に確認するためです。
- 値が設定されていると、コントローラーは `startingDeadlineSeconds` の期間内で見逃した回数だけを数えます。
- 最後の確認から **100回を超えて** 見逃すと `TooManyMissedTimes` 警告イベントを残し、**最も新しい見逃し1回だけ** を実行します。それ以前は再実行されません。

```text
too many missed start times. Set or decrease .spec.startingDeadlineSeconds or check clock skew
```

### 4.3 at-least-onceと冪等性

Kubernetesドキュメントは、CronJobは「スケジュール時刻ごとにおよそ1回」Jobを作ると説明します。**2つ作られたり、まったく作られなかったりする場合** があり、ドキュメントは「Jobs that you define should be idempotent」と直接書いています。

- `startingDeadlineSeconds` が大きいか未設定で `concurrencyPolicy: Allow` なら **少なくとも1回（at least once）** 実行されます。
- v1.32から、作成されたJobに **`batch.kubernetes.io/cronjob-scheduled-timestamp`** アノテーションが付きます（RFC3339）。本来スケジュールされた時刻が分かり、監査やログに使えます。
- リトライはJobの `backoffLimit`（既定6）と `activeDeadlineSeconds` で制限します。
- `suspend: true` は以降の実行を止めます。停止中のスケジュールは見逃しとして数えられ、`startingDeadlineSeconds` がなければ解除直後に直近の1回が即時実行されます。
- `successfulJobsHistoryLimit` の既定は3、`failedJobsHistoryLimit` の既定は1です。

### 4.4 Pod起動オーバーヘッドと終了予算

CronJobは毎回Podを最初から立ち上げます。JVMとSpringコンテキストの起動だけで数秒〜数十秒かかり、5秒の処理を1分ごとに回すならオーバーヘッドが作業時間を上回ります。

- **頻繁（1分以下）で短い処理** はアプリ内蔵スケジューラ（`@Scheduled` + ShedLock）が向いています。
- **頻度が低く（時・日単位）重い処理、独立した隔離が必要な処理** はCronJobが向いています。
- 終了時は `terminationGracePeriodSeconds`（Pod既定30秒）の中で強制終了（SIGKILL）が来る前に処理を片付ける必要があります。`terminationGracePeriodSeconds: 60` のように伸ばし、アプリの graceful shutdown 予算と合わせてください（[Graceful Shutdown 実務設計](/ja/posts/graceful-shutdown-design/)）。
- リソースの request・limit と `/actuator/health` プローブは [Kubernetes Probeとリソース制限の実務設計](/ja/posts/k8s-probes-and-resources-design/) を基準に決めます。
- 数十万件をチャンクで処理する大規模バッチは、CronJobが **Spring Batch 6** アプリケーションを起こす形に分けます（[Spring Batch 6 大規模バッチ実務設計](/ja/posts/spring-batch-large-scale-design/)）。

## 5. 選択基準 — 比較表とアーキテクチャパターン

### 5.1 ひと目で比較

| 方式 | 重複実行の防止 | スケジュール変更 | 障害復旧 | 向くケース |
|---|---|---|---|---|
| `@Scheduled`（単一インスタンス） | なし | コード投入 | なし | ローカル・開発、1台だけのサービス |
| `@Scheduled` + ShedLock | 分散ロック、他ノードは **skip** | コード投入 | 次のtick（見逃しの補償なし） | 冪等で頻度が低い処理、アプリ内に置きたい |
| Quartz JDBCクラスタ | DB行ロック、1ノードだけ実行 | **DBから動的に変更** | misfire処理、`requestsRecovery` | 動的スケジュール・管理UI・障害復旧、ノード3〜4台以下 |
| db-scheduler · JobRunr | DBロック・キュー基盤 | DB・コード | リトライ・復旧を内蔵 | 軽量な分散スケジューラが必要なとき |
| K8s CronJob | コントローラーがJobを1つ作成（まれに重複 → 冪等性必須） | マニフェスト・`kubectl` | Jobの `backoffLimit`・リトライ | 隔離されたバッチ、重い・頻度が低い処理 |
| CronJob + Spring Batch 6 | 上記 + チャンク再起動 | マニフェスト | Job再起動・Step再起動 | 大容量データ処理 |

```mermaid
flowchart TD
  Q1["スケジュールをDBから動的に<br/>変える必要がある?"] -->|"はい"| QZ["Quartz JDBCクラスタ<br/>または db-scheduler · JobRunr"]
  Q1 -->|"いいえ"| Q2["処理が重い、または<br/>独立したPodで隔離したい?"]
  Q2 -->|"はい"| CJ["K8s CronJob<br/>+ 冪等性の保証"]
  Q2 -->|"いいえ"| Q3["複数インスタンスで<br/>重複実行を防ぐ必要がある?"]
  Q3 -->|"はい"| SL["@Scheduled + ShedLock"]
  Q3 -->|"いいえ"| SC["@Scheduled 単一インスタンス"]
```

### 5.2 スケジューラは起こすだけ、実際の仕事は冪等に

どの道具を選んでも安全な構造は同じです。**トリガーは何度も届く（at-least-once）** と仮定し、実行そのものを冪等にします。

```mermaid
flowchart TD
  T["トリガー<br/>@Scheduled + ShedLock または CronJob"] --> R["実行記録<br/>job_run(job_name, scheduled_for) UNIQUE"]
  R -->|"INSERT 成功"| B["実際の処理<br/>Spring Batch 6 · 冪等処理"]
  R -->|"すでに存在"| S["スキップ · 記録だけ残す"]
  B --> M["成功 · 失敗 · 所要時間メトリクス"]
  B --> H["成功時に Heartbeat を送信"]
  H --> D["Dead Man's Switch<br/>ハートビートがなければアラート"]
```

- **冪等キー** はスケジュール時刻や業務日付のような自然キーで作ります（例: `settlement-2026-12-16`）。実行記録テーブルに `UNIQUE(job_name, scheduled_for)` を張り、すでにあればスキップします。
- **スケジューラは起こすだけ** にして実際の処理はキュー・ワーカー・バッチに任せると、スケジューラノードの障害と処理負荷を切り離せます。
- **成功・失敗・実行時間・スキップ** をメトリクスに残します。`@Scheduled` は例外を握りつぶすので（1.3節）、失敗がログだけに残る状態にしないこと。
- **Dead Man's Switch / Heartbeat**: 成功するたびに外部モニタ（または中央のヘルスサーバー）へ信号を送り、決められた時間に信号がなければアラートを受けます。「実行されなかった」という **不在の信号** はサーバー内部のメトリクスだけでは検知しにくいです。
- ロックを使うなら **ロック取得失敗（skip）の回数** もメトリクスで見ます。ShedLockでは `shedlock.lock.not.acquired` がその役目です。

## 6. 実務チェックリスト

- [ ] `spring.task.scheduling.pool.size` の既定値が1だと知っているか。遅い処理ひとつが他の処理を飢えさせていないか。
- [ ] `fixedRate` の処理が周期より長くなり得るか。ならば `fixedDelay` か `cron` に変えたか。
- [ ] 仮想スレッドを有効にしたなら、`fixedDelay` 処理が単一スケジューラスレッドで直列化されると把握しているか。
- [ ] `@Scheduled` の例外がログのあと握りつぶされることを、メトリクスとアラートで補っているか。
- [ ] cronに `zone = "Asia/Seoul"` を明示したか。コンテナがUTCで動くことを忘れていないか。
- [ ] インスタンスが2台以上のサービスで、`@Scheduled` 処理にShedLock（または他の調停手段）がかかっているか。
- [ ] `@EnableSchedulerLock` を忘れていないか。`LockAssert.assertLocked()` で確認しているか。
- [ ] `lockAtMostFor` が最大実行時間より十分に長いか。短い処理に `lockAtLeastFor` を設定したか。
- [ ] `usingDbTime()` を有効にしたか。`shedlock` テーブルの `name` が主キーか。
- [ ] Quartzを使うなら `isClustered=true`・`instanceId=AUTO` で、ノード間の時計が1秒以内か。
- [ ] CronJobに `concurrencyPolicy`・`startingDeadlineSeconds`・`timeZone` を明示したか。`startingDeadlineSeconds` は10秒以上か。
- [ ] トリガーが重複しても安全なように、冪等キーと実行記録テーブルを置いたか。
- [ ] 実行時間・成功/失敗・skip回数のメトリクスと、Dead Man's Switch（ハートビート）のアラートがあるか。

## まとめ

最初の精算メール3通は、`@Scheduled` がインスタンス単位だという一行から始まりました。その一行を直す方法は4つあり、選択基準は要件の側にあります。

1. **インスタンス1台でも罠がある。** スレッド既定値1、`fixedRate` のバースト、仮想スレッドの `fixedDelay` 直列化、握りつぶされる例外、UTCタイムゾーン。
2. **重複さえ防げばよく処理が冪等なら `@Scheduled` + ShedLock。** 最小の変更で、他のノードはskip。
3. **スケジュールをDBで変え、障害復旧が要るなら Quartz JDBCクラスタ。** ノード3〜4台以上ならロック競合を疑う。
4. **アプリの外で隔離して動かす、または大容量なら K8s CronJob（+ Spring Batch 6）。** at-least-onceを前提に冪等に。

どのスケジューラに替えても、最後の安全線は **冪等キーと実行記録、そしてハートビートのアラート** です。

あわせて読みたい記事: [分散ロック実務設計](/ja/posts/distributed-lock-design/)、[Spring Batch 6 大規模バッチ実務設計](/ja/posts/spring-batch-large-scale-design/)、[Graceful Shutdown 実務設計](/ja/posts/graceful-shutdown-design/)、[Kubernetes Probeとリソース制限の実務設計](/ja/posts/k8s-probes-and-resources-design/)、[Spring Boot 4 仮想スレッド](/ja/posts/spring-boot-4-virtual-threads/)。
