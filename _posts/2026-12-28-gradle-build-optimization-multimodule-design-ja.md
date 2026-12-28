---
layout: post
title: "Gradle 9.9 ビルド最適化とマルチモジュール実務設計：Configuration Cache、Isolated Projects、build-logic と CI チューニング"
summary: "Gradle 9.9.4 を基準に、Configuration Cache と Build Cache の違い、Isolated Projects の制約と移行、Version Catalog・build-logic のマルチモジュール設計、CI の JVM チューニング、依存関係ロックと検証を整理します。"
image: /img/og/gradle-build-optimization-multimodule-design-ja.png
image_alt: "Gradle 9.9 ビルド最適化とマルチモジュール実務設計：Configuration Cache、Isolated Projects、build-logic と CI チューニング"
category: 開発
lang: ja
ref: gradle-build-optimization-multimodule-design
permalink: /ja/posts/gradle-build-optimization-multimodule-design/
---

<dl class="facts">
  <div><dt>Gradle</dt><dd>9.9.4</dd></div>
  <div><dt>Isolated Projects</dt><dd class="long">Incubating・9.7 以降</dd></div>
  <div><dt>Configuration Cache</dt><dd class="long">Gradle 10 で既定</dd></div>
  <div><dt>Foojay resolver</dt><dd class="long">1.0.0</dd></div>
</dl>

`./gradlew build` の一行が終わるまで、Gradle は三つのフェーズを通ります。初期化（settings・init スクリプトの評価）、構成（全プロジェクトのビルドスクリプト評価とタスクグラフの計算）、実行（タスクの実行）です。モジュールが三十を超え、ビルドスクリプトごとにプラグインと `subprojects {}` ブロックが絡み始めると、体感ビルド時間の大半は**構成フェーズ**と**キャッシュが効かないタスク**から生まれます。コードを一行も変えていないのに CI が 8 分かかるのも、たいていはこの二つが原因です。

2026 年下半期の Gradle 9.7〜9.9.4 リリースは、まさにこの問題に正面から取り組んでいます。**Isolated Projects** が 9.7.0（2026-08-06）で experimental を卒業して incubating になり、**Configuration Cache** は「Gradle 10 で既定有効」と予告された状態にあり、9.9.0（2026-11-06）では **Kotlin DSL スクリプトの増分コンパイル**が入り、`buildSrc` や included build のシグネチャ変更後のスクリプト再コンパイルが最大 65% 速くなりました。同時に 10 月 7 日〜12 月 10 日の間にセキュリティ勧告が 13 件（Critical 2・High 10・Medium 1）公開され、最新パッチへ上げること自体がビルドセキュリティの作業になっています。

基準バージョンは **Gradle 9.9.4**（2026-12-10、SHA-256 `b2e9488498a2495d12f499d55c9a16fc48b1961ef051d384e13276e333de9f9b`）です。8.x は **8.14.9**（2026-12-10）が Gradle 10 までメンテナンスのみの最後のマイナーです。1 章で 9.7〜9.9.4 の変更点とセキュリティパッチを、2 章で Configuration Cache と Build Cache を、3 章で Isolated Projects と移行手順を、4 章で Version Catalog・`build-logic`・included build のマルチモジュール設計を、5 章で JVM・デーモン・GitHub Actions のチューニングを、6 章で依存関係ロック・検証とチェックリスト 12 項目を扱います。関連記事として [Spring Boot Docker イメージ最適化](/ja/posts/spring-boot-docker-image-optimization/)、[Spring Boot テスト実務戦略](/ja/posts/spring-boot-testing-strategy/)、[GitHub Actions CI/CD セキュリティ・最適化](/ja/posts/github-actions-cicd-security-optimization/)、[JVM メモリと GC 実務チューニング](/ja/posts/jvm-gc-memory-tuning-design/)、[サプライチェーンセキュリティ（SBOM・Cosign・SLSA）](/ja/posts/supply-chain-security-sbom-cosign-slsa-design/)、[Spring Boot 4 OpenAPI Gradle プラグイン](/ja/posts/spring-boot-4-openapi-gradle/)、[Spring Modulith モジュラーモノリス設計](/ja/posts/spring-modulith-modular-monolith-design/) もまとめてあります。

## 1. Gradle 9.7〜9.9.4：2026 年下半期リリースとセキュリティパッチ

### 1.1 リリース年表と基準バージョン

ビルド最適化の記事で最初にリリース年表を見るのは、Configuration Cache・Isolated Projects 周りの既定値やプロパティ名が直近の数マイナーで変わり続けているからです。古いブログや Stack Overflow の例が 9.9.4 でそのまま動かないことは少なくありません。

| バージョン | 日付 | 主な変更 |
|---|---|---|
| 9.7.0 | 2026-08-06 | Isolated Projects が experimental → **incubating**。`org.gradle.isolated-projects`・`--isolated-projects` が正式名になり、`org.gradle.unsafe.isolated-projects.*` は deprecated（別名として動作）。最初の違反で即失敗が既定、diagnostics と dangerously-ignore-problems モードを追加。Isolated Projects でも `-x`/`--exclude-tasks` をサポート |
| 9.8.0 | 2026-09-24 | **Java 27** をデーモンとツールチェーンでサポート。Maven の mirror 設定を再利用（`org.gradle.mirror.maven.settings=true`）。Maven Publish プラグインが up-to-date チェックに参加（`GenerateMavenPom` の無駄な再生成を廃止）。`Copy`・`Sync` に遅延 `destinationDirectory` |
| 9.9.0 | 2026-11-06 | **Kotlin DSL スクリプトの増分コンパイル**（Kotlin Build Tools API ベース、`buildSrc`・included build 変更後の再コンパイルを最大 65% 短縮）。メソッドでない JUnit Platform テスト（ArchUnit `@ArchTest`・Spek）にも `--tests` フィルタを適用。`wrapper` タスクがカスタムプロパティを保持。Problems API に 11 個のルートグループ（`Compilation > Java` など）。Eclipse Buildship で Isolated Projects をサポート。User Manual の Markdown 版とビルドセキュリティ章を追加 |
| 9.9.1 | 2026-11-10 | セキュリティ 3 件：Version catalog のコードインジェクション（Critical 9.3、8.14.7 も同時修正）、デーモンレジストリの信頼（High 8.6）、古いレジストリ項目（ポート占有、High 7.0） |
| 9.9.2 | 2026-11-19 | セキュリティ 4 件：SFTP リポジトリのホスト鍵未検証（High 8.9）、transitive snapshot 依存の検証漏れ（High 8.8）、TestKit の一時ディレクトリが予測可能（High 7.0）、デーモンレジストリ生成の競合（High 7.0） |
| 9.9.3 | 2026-11-27 | `GRADLE_USER_HOME` が ImDisk RAM ディスク上にあると起動失敗する不具合を修正 |
| 9.9.4 | 2026-12-10 | セキュリティ 2 件：**Kotlin DSL プラグイン accessor のコードインジェクション（Critical 9.3）**、repository content filter `includeModule` の正規表現マッチ（High 8.9、8.1 からの挙動）。Commons Codec 1.23.0・Apache MINA SSHD 2.20.1・dd-plist 1.31 へ更新 |
| 8.14.9 | 2026-12-10 | Gradle 8 最後のマイナー（メンテナンスのみ）。9.9.4 と合わせて上記 13 件すべてを修正 |

互換範囲ははっきりさせておきます。9.9.4 は **Java 17〜27 で実行**され（JVM 28 以上は未サポート）、同梱 Kotlin は 2.4.21（9.9.0 時点）で、Kotlin 2.0.0〜2.5.0-Beta1 でテストされています。Android Gradle Plugin は 9.0〜9.5.0-alpha10 の範囲です。Java 25・26・27 はデーモンとツールチェーンの両方で 9.1.0・9.4.0・9.8.0 からサポートされるので、新しい JDK でビルドするなら 9.9.4 が最も安全な選択です。

### 1.2 9.9.1・9.9.2・9.9.4 のセキュリティパッチ

Gradle チームは 2026-12-11 のブログで、10 月 7 日〜12 月 10 日に公開した勧告 13 件をまとめました。9.9.4 と 8.14.9 が 13 件すべてを累積で修正したバージョンです。ビルドスクリプトを書く人に直接関係するものを抜き出すと次のとおりです。

| 勧告 | 深刻度（CVSS v4） | 影響を受ける条件 | 修正版 |
|---|---|---|---|
| Kotlin DSL プラグイン accessor のコードインジェクション | Critical 9.3 | `buildSrc` または `kotlin-dsl` を適用した included build の **precompiled script plugin**。コンパイルクラスパス上の任意の jar が `META-INF/gradle-plugins/*.properties` の `implementation-class` 経由でコード実行 | 8.14.9、9.9.4 |
| Version catalog accessor のコードインジェクション | Critical 9.3 | 公開された version catalog を import するビルド。バージョン・座標・プラグイン ID に含まれる `*/` や `\u` が生成 Java ソースの外へ抜け出す | 8.14.7、9.9.1 |
| `includeModule` の正規表現マッチ | High 8.9 | 信頼度の低いリポジトリを `includeModule` で絞るビルド。8.1 から引数を正規表現として扱い、`com.acme.foo` のドットが任意の文字にマッチ | 8.14.9、9.9.4 |
| SFTP リポジトリのホスト鍵未検証 | High 8.9 | `sftp://` リポジトリを宣言したビルド | 8.14.8、9.9.2 |
| transitive snapshot 依存の検証漏れ | High 8.8 | 依存関係検証を使い、snapshot を提供するリポジトリから解決 | 8.14.8、9.9.2 |
| デーモン関連 5 件（レジストリ信頼・ポート占有・レジストリ競合・認証前のメッセージ逆シリアライズなど） | High 8.6〜7.0 | 共用のマルチユーザービルドホスト、または信頼できないリポジトリをチェックアウトして IDE で開く／Gradle を実行 | 8.14.6〜8.14.8、9.8.1〜9.9.2 |

要点は二つです。第一に、**version catalog とプラグインディスクリプタはデータなのに、コードのように扱われていた穴**でした。9.9.1・8.14.7 はカタログ項目に `*/` や `\u` があれば読み込み時にビルドを失敗させ、9.9.4・8.14.9 は不正なプラグインディスクリプタをスキップして警告を残します。

```text
In version catalog libs, on alias 'example' version '…' contains '*/', which is not allowed
Ignoring 1 plugin descriptor(s) with an invalid plugin id or implementation class in '<path to the jar>'.
```

第二に、**依存関係検証（dependency verification）はこの攻撃を防ぎません。** 検証は「記録した jar を受け取ったか」を見る仕組みで、「その jar が無害か」を見る仕組みではありません。プラグイン accessor のインジェクションは `compileOnly` や transitive 依存、クラスを一つも含まない jar でも可能でした。疑わしいリポジトリを使っていた場合は、勧告に載っているフォレンジック手順で生成ソースを確認できます。

```bash
grep -rnE 'plugin implemented by \[.*\*/' --include=PluginSpecBuilders.kt .
```

このファイルは precompiled script plugin のあるプロジェクトの `build/generated-sources/kotlin-dsl-external-plugin-spec-builders/PluginSpecBuilders.kt` にあります。ただし痕跡がないことは攻撃がなかった証拠にはならない、と勧告は明記しています。

### 1.3 ビルドの三フェーズと最適化の作用点

Configuration Cache・Build Cache・Isolated Projects がそれぞれどのフェーズに触るのかを一枚にすると迷いません。**初期化は常に実行**、Configuration Cache は**構成フェーズを丸ごとスキップ**、Isolated Projects はその構成フェーズを**プロジェクト単位で並列化**、Build Cache は**実行フェーズのタスク出力を再利用**します。

```mermaid
flowchart TD
  START["gradlew build"] --> INIT["初期化<br/>init・settings スクリプト評価"]
  INIT --> HIT{"Configuration Cache<br/>エントリと入力が一致？"}
  HIT -->|"ヒット"| LOAD["直列化されたタスクグラフをロード"]
  HIT -->|"ミス"| CONF["構成<br/>Isolated Projects ならプロジェクト並列評価"]
  CONF --> STORE["グラフを直列化してから再ロード<br/>ミスでもロード経路で実行"]
  STORE --> LOAD
  LOAD --> EXEC["実行<br/>タスクを実行"]
  EXEC --> BCHIT{"Build Cache<br/>タスク入力が一致？"}
  BCHIT -->|"ヒット"| FROM["FROM-CACHE<br/>以前の出力を再利用"]
  BCHIT -->|"ミス"| RUN["タスクを直接実行"]
```

見落としやすい重要挙動がひとつあります。Configuration Cache がミスしても、たった今書き込んだキャッシュを読み直して実行します。ヒットとミスが同じ実行経路を通るようにして、直列化の問題を後のヒットではなく**最初のビルドで**表面化させる設計です。おかげでミスでもタスク並列実行の利点はそのまま得られます。

### 1.4 9.9.4 へ上げる順序

アップグレードは wrapper から変えるのが安全です。9.9.0 から `wrapper` タスクは既存の `gradle-wrapper.properties` のカスタムプロパティ（配布タイプ `bin`/`all`、ネットワークタイムアウト・リトライ、パスなど）を保持するので、`gradlew wrapper --gradle-version 9.9.4` で上げても手で入れた設定が消えません。ただし `distributionUrl` は再生成されるため、社内ミラーホストを使っていた場合は手動で戻します。

```bash
# 信頼できる Gradle から、配布物チェックサム付きで wrapper を生成
gradle wrapper --gradle-version 9.9.4 \
  --distribution-type bin \
  --gradle-distribution-sha256-sum=b2e9488498a2495d12f499d55c9a16fc48b1961ef051d384e13276e333de9f9b

./gradlew --version
```

`gradle/wrapper/gradle-wrapper.properties` に `distributionSha256Sum` を入れておくと、wrapper がダウンロードする配布物のチェックサムを検証します。公式セキュリティ文書は、この値を `gradle.org/release-checksums` から取るよう強く求めています（落としたファイルから計算すると改ざんを捕まえられません）。wrapper JAR はリリースごとに変わり得るので、CI で wrapper 検証も有効にします。`gradle/actions/setup-gradle` は v4 から wrapper 検証を既定で実行します（現行最新は v6）。

アップグレード直後に壊れ得るのは勧告記事に挙がった二点です。SFTP リポジトリを使っている場合、ホストが OpenSSH の known hosts に登録されるまでビルドが失敗します（その失敗が修正が効いている証拠です）。依存関係検証と snapshot を併用している場合、`verification-metadata.xml` が snapshot をカバーするまで検証失敗が出ます。

## 2. Configuration Cache と Build Cache：何をいつ省くか

### 2.1 二つのキャッシュの違い

名前が似ていて混同されがちですが、触るフェーズとデータが違います。

| 項目 | Build Cache | Configuration Cache |
|---|---|---|
| 保存対象 | タスク出力と artifact transform 出力 | 構成フェーズの結果 — タスクグラフ、各タスクの構成状態、依存関係情報 |
| キャッシュキー | 各タスクが宣言した入力（ソース、クラスパス、アクション実装） | ビルドロジックと環境（ビルドスクリプト、init スクリプト、構成時に読んだ環境変数・プロパティなど） |
| 省くフェーズ | タスク実行（以前の出力を再利用） | 構成フェーズ全体（ヒット時はスクリプト・プラグインを再評価しない） |
| 並列性との関係 | 直交。`--parallel` と組み合わせてクロスプロジェクト並列実行 | 同一プロジェクト内のタスクまで含めて並列実行を可能にする |
| 保存場所 | `GRADLE_USER_HOME` 配下の build-cache ディレクトリ、設定時はリモートキャッシュ | ビルドルートの `.gradle/configuration-cache/` |
| 9.9.4 の既定値 | 無効（`org.gradle.caching=true` で有効） | 無効（`org.gradle.configuration-cache=true` で有効）。Gradle 10 で既定有効化を予告 |

Configuration Cache は Gradle 9.0.0 から「推奨される実行モード（preferred mode of execution）」と説明されていますが、まだ制限があります。一部コアプラグインのサポートは部分的で、ビルドとプラグインが要件を満たす必要があり、**IDE の import・sync はまだ Configuration Cache を使いません**（この領域を Isolated Projects が埋めます）。CI サポートも進化中です。

### 2.2 有効化と主なオプション

| オプション | コマンドライン | `gradle.properties` | メモ |
|---|---|---|---|
| 有効化 | `--configuration-cache` | `org.gradle.configuration-cache=true` | `--no-configuration-cache` で一時的に無効化 |
| 問題を警告にする | `--configuration-cache-problems=warn` | `org.gradle.configuration-cache.problems=warn` | 移行・一時診断向け。警告モードは問題があってもエントリを保存するため、ヒット時に**静かに誤った結果**が出ることがある。推奨は問題タスクに `notCompatibleWithConfigurationCache()` を付けて既定の `fail` を維持 |
| 問題数の上限 | `-Dorg.gradle.configuration-cache.max-problems=5` | `org.gradle.configuration-cache.max-problems=5` | 既定 512。`problems=fail` なら最初の問題で停止 |
| 並列保存 | `-Dorg.gradle.configuration-cache.parallel=true` | `org.gradle.configuration-cache.parallel=true` | incubating。読み込みは元々並列、保存は既定で逐次。`--parallel` と併用しないと効果が小さい。`ConcurrentModificationException` が非互換のよくある症状 |
| 読み取り専用 | `-Dorg.gradle.configuration-cache.read-only=true` | `org.gradle.configuration-cache.read-only=true` | incubating。ディスクが残らない一時的 CI 向け。ミス時は直列化を省くため、実行時の違反を検出できない |
| 整合性チェック | `-Dorg.gradle.configuration-cache.integrity-check=true` | `org.gradle.configuration-cache.integrity-check=true` | 8.14+。トラブルシューティング専用。エントリが大きくなり遅くなる |

警告モードの危険性は文書が特に強く警告しています。問題があってもキャッシュエントリを保存し、ヒット時に不完全または誤った状態を逆シリアル化して実行するので、静かに誤った結果や分かりにくいエラーが生じ得る、というものです。`STABLE_CONFIGURATION_CACHE` フィーチャープレビュー（`enableFeaturePreview("STABLE_CONFIGURATION_CACHE")`）を早めに有効にすると、ビルドリスナー登録など将来既定になる厳格な検証を、Configuration Cache を有効にしていない状態でも警告として先に確認できます。

手動での無効化は `.gradle/configuration-cache` ディレクトリを消します。Gradle は最大 24 時間に一度、未使用のエントリを点検し、**7 日以上使われなかったエントリを自動削除**します。

### 2.3 ヒットとミスの判定

呼び出しのたびに、Gradle は要求されたタスク・引数・環境情報からキャッシュキーを作り、同じキーのエントリがあれば現在の構成入力と、エントリに記録された**フィンガープリント**（エントリ準備時に発見した入力とその値）を比較します。記録された入力がすべて一致すればヒット、一つでも変わったかエントリがなければミスです。判定入力には `GRADLE_USER_HOME`、Gradle バージョン、ビルド・init スクリプトの内容、構成時に読んだ環境変数・システムプロパティ・Gradle プロパティ、`buildSrc` と included build のビルドロジック、ファイルシステムから読んだ値などが含まれます。

ヒット時は構成フェーズ全体 — init スクリプト実行、settings スクリプト、`buildSrc` のビルド、ビルドスクリプトとプラグインの適用、タスクグラフ計算 — が省かれます。そのため**構成時のコールバックはヒットで再実行されません**。`BuildListener`、`Gradle.beforeProject`、`Gradle.afterProject`、`Gradle.taskGraph.whenReady` が該当します。タスク実行に反応するロジックは `OperationCompletionListener` として登録した Build Service に移します。

### 2.4 実行時に `Project` を参照してはいけない理由

Configuration Cache はタスクのフィールドとタスクアクション（`@TaskAction`、`doFirst {}`、`doLast {}`）を直列化してキャッシュに入れます。直列化できない型があると「Configuration Cache の問題」としてビルドが失敗します。よく引っかかるのは三系統です。

- **生きた JVM 状態**: `ClassLoader`、`Thread`、`OutputStream`、`Socket`、そして `java.util.concurrent`・`java.util.concurrent.locks` の同期プリミティブ（`Lock`、`Semaphore`、`CountDownLatch`、`CyclicBarrier` など）。`synchronized` ブロックもタスク間の同期には使えません（この場合は Gradle が自動検出できません）。タスク間の状態共有は共有 Build Service で行います。
- **Gradle モデル型**: `Gradle`、`Settings`、`Project`、`SourceSet`、`Configuration` など。実行時に `project.version` を読む代わりに、値を `Property<String>` 入力として宣言します。
- **依存関係管理型**: `Configuration` の代わりに `FileCollection`、`SourceDirectorySet` の代わりに `FileTree`。解決結果（`ResolvedArtifact` など）を直接参照せず、`ResolutionResult.getRootComponent()` の `Provider` や `ArtifactCollection.getResolvedArtifacts()` を使います。

典型的な悪いパターンと修正版です。

```kotlin
// 悪い例: doLast が実行時に Project モデルを参照する
tasks.register("writeVersionStamp") {
    val output = layout.buildDirectory.file("version.txt")
    outputs.file(output)
    doLast {
        output.get().asFile.writeText(project.version.toString())
    }
}

// 良い例 1: providers.provider {} で値を遅延キャプチャする
tasks.register("writeVersionStamp") {
    val versionProvider = providers.provider { project.version.toString() }
    val output = layout.buildDirectory.file("version.txt")
    outputs.file(output)
    doLast {
        output.get().asFile.writeText(versionProvider.get())
    }
}

// 良い例 2: 入力を型で宣言したタスククラス — up-to-date チェックも自動で得られる
abstract class WriteVersionStampTask : DefaultTask() {
    @get:Input
    abstract val version: Property<String>

    @get:OutputFile
    abstract val output: RegularFileProperty

    @TaskAction
    fun run() {
        output.get().asFile.writeText(version.get())
    }
}
```

実行時に `project.copy {}` を使うタスクはサービスを注入して置き換えます。代表的なのは `FileSystemOperations`、`ExecOperations`、`ArchiveOperations`、`ObjectFactory`、`ProjectLayout`、`ProviderFactory` です。よく使う置換は `project.logger` → `task.logger`、`project.file(path)` → `layout.projectDirectory.file(path)`（ローカル変数にキャプチャ）、`project.exec {}` → `ExecOperations.exec {}`、`project.files()` → `ObjectFactory.fileCollection()` です。

9.9.4 時点での注意点として、**カスタムコレクション・マップのサブタイプ**（例：`class MyList : ArrayList<String>()`）をタスクフィールドで参照することは deprecated で、Gradle 10 でエラーになります。標準のコレクション型に変え、追加データは別フィールドに分けます。

### 2.5 Kotlin DSL のスクリプト変数キャプチャの罠

Kotlin DSL ではスクリプト最上位の `val`・`var` がビルドスクリプトクラスのプロパティにコンパイルされます。そのため `doLast {}` の中で最上位変数を参照すると、ラムダが直列化不可能な**ビルドスクリプトオブジェクト**を丸ごとキャプチャします。Groovy DSL より Kotlin DSL で特に引っかかりやすい罠です。

```kotlin
val outputFile = layout.buildDirectory.file("output.txt")

tasks.register("produce") {
    outputs.file(outputFile)
    doLast {
        outputFile.get().asFile.writeText("Hello")   // ビルドスクリプトオブジェクトをキャプチャ
    }
}

// 修正: タスク構成ブロックの中でローカル変数にシャドーイングする
tasks.register("produce") {
    val reportFile = layout.buildDirectory.file("report.txt")
    outputs.file(reportFile)
    doLast {
        reportFile.get().asFile.writeText("Hello")
    }
}
```

Groovy DSL で `version` のようなプロジェクトプロパティを `doLast` からそのまま参照すると、プロジェクトスコープ全体をキャプチャします。タスク構成ブロックの中で `val projectVersion = version` のように先にローカル変数へ入れる必要があります。型の拡大（type widening）でインターフェース型の変数が直列化できないオブジェクトを参照する場合も原因は同じです。

### 2.6 Build Service、ValueSource、秘密値

Configuration Cache に優しいコードの原則は「構成時に外の世界を読まず、値とサービスを宣言的に配線する」ことです。

- 環境変数・システムプロパティ・Gradle プロパティは `providers.environmentVariable()`、`providers.systemProperty()`、`providers.gradleProperty()` で読みます。`Project.findProperty()` のような動的参照は Isolated Projects でも違反になります。
- Gradle が追跡できない入力（外部ファイル、コマンド、ネットワーク）は `ValueSource` で包み、フィンガープリントに含めます。
- 認証情報は `providers.credentials(…)` や環境変数プロバイダで**実行時に**解決します。構成時に解決してタスク入力に入れると、キャッシュファイルに値が直列化されます。文書はディスク上の Configuration Cache が暗号化されるとしつつ「機密値だけを選択的に除外する機能はまだない」として、キャッシュディレクトリを共有ネットワークマウントに置かず、バージョン管理にもコミットしないよう案内しています。`GRADLE_ENCRYPTION_KEY` 環境変数で暗号化キーを供給できます。
- タスクグラフ完了後の処理は `taskGraph.afterTask`・`buildFinished` ではなく Build Service（`OperationCompletionListener`）や Dataflow Action へ移します。

## 3. Isolated Projects：構成フェーズを並列化する

### 3.1 9.7 で incubating に

Isolated Projects は「構成済みのプロジェクト同士が互いの可変状態に触れないように」制限し、そのおかげでプロジェクト構成を並列に回す性能機能です。9.7.0 で experimental から incubating に昇格し、次のルールになりました。

- 有効化：`org.gradle.isolated-projects=true`（`gradle.properties`）または `--isolated-projects`。IDE sync に使うには `gradle.properties` に書く必要があります。
- 旧名 `org.gradle.unsafe.isolated-projects*` は別名として動作しますが deprecated です。どちらかが明示的に `false` なら機能は無効になります。
- 既定は**最初の違反で即失敗**。一度にできるだけ多くの違反を集めるには `org.gradle.isolated-projects.diagnostics=true`（diagnostics モード）を併用します。
- 違反を直す前に性能効果を測りたいときは `org.gradle.isolated-projects.dangerously-ignore-problems=true` を使います。名前のとおり**危険な**モードで、出力が誤る可能性があるため成果物の生成には使いません。開始・終了時にバナーで有効であることを知らせます。
- Configuration Cache 互換が前提条件で、Isolated Projects を有効にすると Configuration Cache も有効になったものとして扱われます。

### 3.2 初期化は逐次、プロジェクト構成は並列

| フェーズ | Isolated Projects の効果 |
|---|---|
| 初期化（init スクリプト、settings 評価） | そのまま逐次。元々比較的速いフェーズ |
| 構成（プロジェクトごとのスクリプトのコンパイル・評価） | **並列**。兄弟プロジェクトが同時に構成され、スクリプトも並列コンパイル。並列度は `org.gradle.workers.max`（既定：CPU コア数）が制限 |
| タスクグラフ探索 | 逐次。`./gradlew check` のように全プロジェクトにまたがるタスクはここがボトルネックになり得る |
| グラフの保存・ロード | 保存（Configuration Cache）が並列になる。ロードは元々並列 |
| 実行 | 影響なし |

「コアが N 個なら N 倍速い」という期待は捨てます。文書は構成フェーズがビルド全体の 40% なら削減できる上限も 40% だ、と直接例を挙げています。大規模ビルドでは数パーセントでも分単位に意味がありますが、まず `--profile` や Build Scan で構成フェーズの比率を測ります。

現在の実装の制限：

- 全プロジェクトが常に構成され、Configuration on Demand は無視されます。
- サブプロジェクトは親プロジェクトの構成が終わってから開始するため並列度が制限されます。
- 並列でより多くの作業をするので、構成フェーズのメモリがより必要になることがあります。
- **included build の変更は無関係なキャッシュ結果まで無効化**します。
- Tooling model キャッシュはローカルのみで、ユーザーホーム間・リモート共有はありません。
- Isolated Projects の違反は Configuration Cache の問題として報告されます。
- IDE の並列モデルビルドは IntelliJ IDEA 2026.1.1+、Android Studio Electric Eel（2022.1.1）+ で自動。9.9.0 から Eclipse Buildship でも Isolated Projects 有効なビルドを sync できます。

### 3.3 許可されるもの・禁止されるもの

制約は四つのカテゴリです。違反は**実行時**に検出され、一つでもあればビルドが失敗します。

| 制約 | 方向 | 代表例 | 禁止される可変状態 |
|---|---|---|---|
| Cross-project access | プロジェクト → 別プロジェクト | `rootProject.version`、`project(":other").tasks` | `description`、`group`、`version`、`status`、`buildDir`、`tasks`、`dependencies`、`configurations`、`artifacts`、`repositories`、`components`、`plugins`、`extensions`、`ext`、`layout`、`providers`、`objects`、`dependencyFactory` |
| Project-to-build access | プロジェクト → ビルド | プロジェクトスクリプトから `gradle.extensions` 参照、`apply(plugin = ...)` | `addListener`、`beforeProject`/`afterProject`/`lifecycle`、`apply`/`plugins`/`pluginManager`、`extensions`、`sharedServices.registrations` の `findByName` 以外のメソッド |
| Cross-build access | ビルド → 別ビルド | `gradle.parent` | まだ完全には強制されていない |
| Build-to-project access | ビルド → プロジェクト | コールバックがビルドスコープの可変状態をキャプチャ | まだ完全には強制されていない |

逆に**許可されるもの**も把握しておくと、不要なリファクタリングを減らせます。

- 他プロジェクトの**不変**情報：`name`、`displayName`、`path`、`buildTreePath`、`depth`、`projectDir`、`buildFile`、`rootDir`。ただし `group`・`version` は可変なので禁止、`buildDir`・`layout` も可変なので禁止です。
- プロジェクト階層の探索そのもの：`rootProject`、`parent`、`project(...)`、`childProjects`、`subprojects()`/`allprojects()` のオーバーロード、`isolated: IsolatedProject`。
- ビルドの不変情報：`gradleVersion`、`gradleUserHomeDir`、`gradleHomeDir`、`buildPath`、`includedBuilds`、`includedBuild(name)`、`providers`、`startParameter`。
- Build Service は `gradle.sharedServices.registerIfAbsent(...) { parameters { ... } }` での登録は安全です。ただし登録後に外からパラメータを変更すると共有可変状態になるので避けます。

9.6.0 で親プロジェクトのプロパティ・メソッドの暗黙参照が deprecated になり、Isolated Projects ではそもそも起きません。`Project.findProperty()` は寛容に参照するので、エラーにならず**別の値**を返すことがあり、より危険です。`enableFeaturePreview("NO_IMPLICIT_LOOKUP_IN_PARENT_PROJECTS")` を有効にすると両モードの挙動を先に揃えられます。

### 3.4 移行手順

文書が勧める順序は「diagnostics モードで集める → 違反をパターンごとにリファクタリング → IDE sync → 残りのワークフロー」です。推奨する手段の順は **convention plugin → 状態を隔離するライフサイクルコールバック → `IsolatedProject` →（最後の手段）ガード**です。

```mermaid
flowchart TD
  A["先に Configuration Cache 互換を確認"] --> B["help タスクを diagnostics モードで実行<br/>違反を収集"]
  B --> C{"違反パターン"}
  C -->|"allprojects・subprojects<br/>他プロジェクトを構成"| D["convention plugin へ転換<br/>各プロジェクトが自分で適用"]
  C -->|"rootProject の値を読む"| E["gradle.lifecycle.beforeProject<br/>または isolated.rootProject"]
  C -->|"他プロジェクトの状態を参照"| F["IsolatedProject API を使用<br/>isolatedProject()"]
  D --> G["diagnostics を切り<br/>org.gradle.isolated-projects=true"]
  E --> G
  F --> G
  G --> H["並列構成を有効化<br/>プロファイルで効果を測定"]
```

diagnostics モードはプロジェクト構成を逐次で回し、Configuration Cache の保存も逐次、プロジェクト別モデルの再利用を切り、Configuration on Demand を無視して、**一度にできるだけ多くの違反**を見せます。遅いのでバージョン管理にはコミットせず、移行中だけ使います。diagnostics モードでクリーンでも完全な互換が保証されるわけではありません。遅延構成（lazy configuration）の奥に隠れた違反は、別のタスクを実行したときに現れます。

### 3.5 Convention plugin → ライフサイクルコールバック → IsolatedProject

最も多い違反は `allprojects {}`・`subprojects {}` で他プロジェクトを構成することです。正解は各プロジェクトが自分自身に convention plugin を適用すること。制約に違反せず同じことができます。

```kotlin
// settings.gradle.kts — ビルド全体で一度
pluginManagement {
    includeBuild("build-logic")
}
```

それでも「一か所で全プロジェクトに共通設定」が必要なときは、`gradle.lifecycle.beforeProject`・`afterProject` を **settings スクリプトか settings convention plugin から**登録します。各プロジェクトの専用隔離コンテキストで実行されます。

```kotlin
// settings.gradle.kts
include("sub1")
include("sub2")

gradle.lifecycle.beforeProject {
    apply(plugin = "base")
    repositories {
        mavenCentral()
    }
    group = "org.example.app"
    version = providers.fileContents(
        isolated.rootProject.projectDirectory.file("version.txt")
    ).asText.get()
}
```

ここで `isolated.rootProject` が `IsolatedProject` で、他プロジェクトの安全な情報だけを公開します。他プロジェクトの値を読む必要があるときは `isolatedProject()` で受け取った `IsolatedProject` を使うほうが `Project` を直接触るより安全です。

現在の制限が一つ効きます。`gradle.lifecycle.beforeProject` コールバックは**すでにプロジェクトのプラグインクラスパスに載っているプラグインしか適用**できません。`pluginManagement.includeBuild("build-logic")` の convention plugin やリポジトリのサードパーティプラグインのように遅延解決されるプラグインをコールバックから `apply(plugin = "...")` すると `Plugin with id '...' not found` で失敗します。回避策は二つです。

1. **settings convention plugin から `beforeProject` を登録**（推奨）：`build-logic` にプロジェクト用 convention plugin と settings 用 convention plugin の両方を置き、settings 側で `gradle.lifecycle.beforeProject { it.apply(plugin = "my.convention") }` を登録して、`settings.gradle.kts` の `plugins {}` でその settings プラグインを適用します。
2. **settings の `plugins {}` で `apply false` として事前解決**：`id("my.convention") apply false` を宣言してクラスパスを全プロジェクトにエクスポートし、`beforeProject` から適用します。

`buildSrc` の convention plugin は eager にビルドされ全プロジェクトのクラスパスに公開されるので、この制限は当てはまりません。ただしこの制限を避けるためにビルドロジックを `buildSrc` へ移すのは推奨されません。Gradle のベストプラクティスは `buildSrc` より `build-logic` composite build を好みます。

### 3.6 なくすべきパターン

| 現状のコード | 問題 | 置き換え先 |
|---|---|---|
| ルートの `subprojects { apply(plugin = "x") }` | 他プロジェクトを構成 → 即違反 | `x-conventions` プラグインを各モジュールの `plugins {}` で適用 |
| モジュールが `rootProject.version` を読む | クロスプロジェクトの可変状態 | version catalog、または `gradle.lifecycle.beforeProject` で設定 |
| `project(":other").tasks.getByName(...)` | 他プロジェクトの可変状態 | プロジェクト依存（`implementation(project(":other"))`）や outgoing variant |
| `allprojects { repositories { ... } }` | クロスプロジェクト構成とリポジトリの分散 | `dependencyResolutionManagement { repositoriesMode = RepositoriesMode.FAIL_ON_PROJECT_REPOS }` |
| モジュールスクリプトから `gradle.extensions`・`apply(plugin)` | project-to-build 違反 | settings の `gradle.lifecycle.beforeProject` か settings プラグイン |
| 親プロジェクトの extra プロパティの暗黙参照 | 9.6 で deprecated、Isolated Projects では別の値 | 現在のプロジェクトに宣言、または `providers.gradleProperty()` |

## 4. マルチモジュール構造設計：Version Catalog、build-logic、Included Builds

### 4.1 Version Catalog — `gradle/libs.versions.toml`

`gradle/libs.versions.toml` は自動 import される既定カタログ（`libs`）です。`[versions]`、`[libraries]`、`[bundles]`、`[plugins]` の四セクションで書き、別名の `-`・`_` は型安全 accessor でドットに変わります（`ktor-client-core` → `libs.ktor.client.core`）。Spring Boot 4.2.1（2026-12-17）・Gradle 9.9.4 基準の例です。

```toml
[versions]
springBoot = "4.2.1"
springDependencyManagement = "1.1.7"
junit = "6.1.3"
archunit = "1.5.1"

[libraries]
spring-boot-starter-web = { module = "org.springframework.boot:spring-boot-starter-web" }
spring-boot-starter-test = { module = "org.springframework.boot:spring-boot-starter-test" }
junit-jupiter = { module = "org.junit.jupiter:junit-jupiter", version.ref = "junit" }
archunit-junit5 = { module = "com.tngtech.archunit:archunit-junit5", version.ref = "archunit" }

[bundles]
test-core = ["spring-boot-starter-test", "junit-jupiter", "archunit-junit5"]

[plugins]
spring-boot = { id = "org.springframework.boot", version.ref = "springBoot" }
spring-dependency-management = { id = "io.spring.dependency-management", version.ref = "springDependencyManagement" }
```

実務で誤解しやすいカタログの性質です。

- **要求（requested）バージョンであって強制ではありません。** 衝突解決・プラットフォーム・制約で別バージョンが選ばれ得ます。強制は constraints や platform で行います。
- **座標だけを載せます。** classifier、artifact type（`@aar`・`@zip`）、exclude、capability は TOML に書けません。classifier が必要なら使う側で `variantOf(libs.my.lib) { classifier("linux-x86_64") }` と包みます。
- Spring Boot のように BOM でバージョンを揃える場合は `[libraries]` のバージョンを空け、プラットフォームに任せます。プラグインバージョンは `[plugins]` に置き、`alias(libs.plugins.spring.boot) apply false` のように使います。
- 9.9.1・8.14.7 から、カタログ値に `*/` や `\u` があるとビルドが失敗します（1.2 節）。
- version catalog は定義したビルドのものなので、**`build-logic` のような included build のビルド時にはどのカタログが適用されるか分からず**、型安全 accessor `libs` は自動生成されません。4.3 節で扱います。

### 4.2 build-logic convention plugin

`build-logic` は `settings.gradle.kts` の `pluginManagement { includeBuild("build-logic") }` で取り込む別の Gradle ビルドです。構成は次のとおりです。

```text
.
├── build-logic/
│   ├── settings.gradle.kts
│   ├── build.gradle.kts
│   └── src/main/kotlin/
│       └── my.spring-boot-conventions.gradle.kts
├── gradle/libs.versions.toml
├── settings.gradle.kts
├── api/build.gradle.kts
└── worker/build.gradle.kts
```

ルートの `settings.gradle.kts` でリポジトリを中央集権化し、プロジェクトごとのリポジトリ宣言を禁止します。

```kotlin
pluginManagement {
    includeBuild("build-logic")
    repositories {
        gradlePluginPortal()
        mavenCentral()
    }
}

dependencyResolutionManagement {
    repositoriesMode = RepositoriesMode.FAIL_ON_PROJECT_REPOS
    repositories {
        mavenCentral()
    }
}

rootProject.name = "my-platform"
include("api", "worker")
```

`build-logic` は自分のビルドなので自分の settings が必要です。ルートのカタログを使い回すにはファイルを指します。

```kotlin
// build-logic/settings.gradle.kts
rootProject.name = "build-logic"

dependencyResolutionManagement {
    repositories {
        gradlePluginPortal()
        mavenCentral()
    }
    versionCatalogs {
        create("libs") {
            from(files("../gradle/libs.versions.toml"))
        }
    }
}
```

```kotlin
// build-logic/build.gradle.kts
plugins {
    `kotlin-dsl`
}

dependencies {
    // ここ（build-logic のビルドスクリプト）では libs accessor が動く
    implementation(libs.spring.boot.gradle.plugin)
}
```

convention plugin を `src/main/kotlin/<plugin-id>.gradle.kts` に置くと、ファイル名がそのままプラグイン ID になります（`my.spring-boot-conventions.gradle.kts` → `my.spring-boot-conventions`）。

```kotlin
// build-logic/src/main/kotlin/my.spring-boot-conventions.gradle.kts
plugins {
    java
    id("org.springframework.boot")
}

java {
    toolchain {
        languageVersion = JavaLanguageVersion.of(25)
    }
}

tasks.named<Test>("test") {
    useJUnitPlatform()
    maxParallelForks = (Runtime.getRuntime().availableProcessors() / 2).coerceAtLeast(1)
}

tasks.named<JavaCompile>("compileJava") {
    options.release = 25
    options.compilerArgs.addAll(listOf("-Xlint:all", "-Werror"))
}
```

モジュールは短くなります。

```kotlin
// api/build.gradle.kts
plugins {
    id("my.spring-boot-conventions")
}

dependencies {
    implementation(libs.spring.boot.starter.web)
    testImplementation(libs.bundles.test.core)
}
```

### 4.3 build-logic の中で `libs` を使う問題 — #15383 はまだ開いている

上の例には落とし穴が一つあります。`build-logic/build.gradle.kts` では `libs` が動きますが、**precompiled script plugin の中**（`my.spring-boot-conventions.gradle.kts` の本文）で `libs.spring.boot.starter.web` と書くと `Unresolved reference: libs` になります。カタログはプラグインを**適用する**ビルドに定義されるので、プラグインを**ビルドする** `build-logic` からはどのカタログが存在するか分からないためです。

この要望（イシュー gradle/gradle#15383「Make generated type-safe version catalogs accessors accessible from precompiled script plugins」）は 2020-12-01 に開かれ、2026 年 6 月時点でコメント 171 件のまま**今も open** です。9.9.4 でも標準では提供されず、公式の手段と広く使われる回避策の二つがあります。

1. **公式の方法 — 文字列 API**：`versionCatalogs.named("libs").findLibrary("commons-text").orElseThrow()` のように `VersionCatalogsExtension` で探します。型安全は失いますが正規の API です。
2. **広く使われる回避策 — accessor をプラグインのクラスパスに載せる**：`build-logic/build.gradle.kts` に次の依存を足し、プラグインで `val libs = the<LibrariesForLibs>()` と受け取ります。

```kotlin
// build-logic/build.gradle.kts
dependencies {
    implementation(files(libs.javaClass.superclass.protectionDomain.codeSource.location))
}
```

```kotlin
// build-logic/src/main/kotlin/my.spring-boot-conventions.gradle.kts
import org.gradle.accessors.dm.LibrariesForLibs

val libs = the<LibrariesForLibs>()

dependencies {
    implementation(libs.spring.boot.starter.web)
}
```

回避策は動きますが Gradle の内部実装（`libs.javaClass.superclass`）に依存し、マイナーアップグレードで壊れ得ます。個人的には、convention plugin ではライブラリバージョンを直接扱わず、モジュールスクリプトに `libs.*` を使わせるほうが保守しやすいと考えています。convention plugin が依存バージョンを強制する必要がある場合（プラットフォーム・BOM・制約）にだけ公式の文字列 API か回避策を使い、イシュー #15383 を購読しておくのがおすすめです。

### 4.4 buildSrc vs build-logic vs includeBuild

| 項目 | `buildSrc` | `build-logic`（included build） | 一般的な `includeBuild` |
|---|---|---|---|
| 認識方法 | ルートにあれば Gradle が自動で含める | `pluginManagement { includeBuild(...) }` で明示 | `includeBuild(...)` で明示 |
| ビルド時期 | すべてのビルドスクリプト評価前に **eager** コンパイル | 必要なときにコンパイルし結果をキャッシュ | 独立ビルドとして必要なときにコンパイル |
| クラスパス公開 | 全プロジェクトへ自動公開 | `plugins {}` で適用したプロジェクトのみ | 依存を宣言した箇所のみ |
| 変更の影響 | 構成フェーズを無効化し**全タスクを再実行** | そのプラグインを使うプロジェクト | その出力に依存するプロジェクト |
| 個数制限 | ルートに一つだけ | 複数可 | 複数可 |
| 向く用途 | ごく小さな共通ロジック、テスト | 組織の convention plugins | 大きなモノレポの独立サービス・ライブラリ、スタックの共存 |

文書は `buildSrc` より `build-logic` composite build をベストプラクティスとして勧めます。included build は設定が `settings.gradle.kts` に現れ、プラグインが依存のようにバージョン管理され、信頼境界がより明確だからです。一方 `buildSrc` は自動でコンパイル・適用されるので変更が全プロジェクトに即座に広がり、セキュリティレビューの対象から漏れやすいという欠点があります。

### 4.5 build-logic を使うべきでないとき

convention plugin は無料ではありません。ビルドロジックもコードで、Kotlin DSL のコンパイル・テスト・保守のコストがかかります。次に当てはまるなら使わないほうがよいです。

| 状況 | 判断 | 代替 |
|---|---|---|
| モジュールが 1〜2 個 | オーバーヘッドが利得を上回る | ルートの `build.gradle.kts` 一つ、または単純なコピー |
| 共通化したいのが依存バージョンだけ | カタログで十分 | `gradle/libs.versions.toml` + `BOM`（platform） |
| 共有ライブラリが実際に公開・配布される | ビルドロジックではなく製品コード | 別のライブラリモジュール／リポジトリとして publish |
| 一度きりの特殊設定 | 再利用の利得なし | そのモジュールのスクリプトに直接 |
| チームに Kotlin DSL ビルドロジックを維持する余力がない | convention がブラックボックスになる | 公開プラグイン（Plugin Portal）をそのまま使う |
| プロジェクトごとに要求が大きく異なる | 条件分岐だらけの convention になる | 機能単位のプラグインに細分化する |

個人的な基準は「同じ設定が 3 モジュール以上で繰り返され、変わったときに一か所だけ直したいとき」です。それまではカタログと BOM で十分持ちこたえられます。

### 4.6 モノレポを includeBuild で段階的に移行する

リポジトリが数十〜数百のサービスに膨らみ、Gradle・Spring Boot・Kotlin のバージョンが分かれ始めると、単一のマルチプロジェクトビルドを一気に上げるのは困難です。このとき composite build（`includeBuild`）で**スタックの異なるビルドを共存**させられます。各 included build は自分の `settings.gradle.kts`、自分のバージョン、自分の CI を持てて、ルートは必要なものだけを合成します。

```kotlin
// ルート settings.gradle.kts — 共通ビルドロジックと一部のサービスのみ
pluginManagement {
    includeBuild("platform/build-logic")
    repositories { gradlePluginPortal(); mavenCentral() }
}

includeBuild("services/orders")     // 独自の Gradle 9.9.4・Boot 4.2
includeBuild("services/billing")    // まだ Gradle 8.14.9・Boot 3.5、段階的に移行中
```

実務上の注意：

- included build は独立ビルドなので**検証メタデータは共有されません**。ルートの `gradle/verification-metadata.xml` が基準で、included build のファイルは無視されます（6.2 節）。新しいビルドを含めたら、その成果物のチェックサムをルートのメタデータに足す必要があります。
- Isolated Projects では **included build の変更がすべてのキャッシュ結果を無効化**します。頻繁に変わるビルドをルートに include するとキャッシュ効率が落ちます。
- included build のプラグインはバージョン管理された依存のように扱われるので、移行中は古いビルドと新しいビルドが同じ convention plugin の別バージョンを使えます。
- `buildSrc` から `build-logic` への移行中は二つが一時的に共存できます。一モジュールずつ `plugins { id(...) }` に変え、最後に `buildSrc` を消します。

## 5. JVM・デーモン・CI チューニング — GitHub Actions 16GB 基準

### 5.1 JVM は四つ以上立ち上がる

「Gradle ビルド」を一つの JVM と見ると OOM の原因を取り違えます。実際には次が別々に立ち上がります。

| プロセス | 役割 | メモリ設定 | 既定値（9.9.4 時点） |
|---|---|---|---|
| Gradle client VM | コマンドライン入出力、デーモンへの接続 | `GRADLE_OPTS` | 軽量。通常は触らない |
| Gradle Daemon | 構成・実行の調整、ほとんどのビルドロジック | `org.gradle.jvmargs`（gradle.properties） | `-Xmx512m -XX:MaxMetaspaceSize=384m`。3 時間アイドルで終了（`org.gradle.daemon.idletimeout=10800000`） |
| Kotlin Daemon | Kotlin コンパイル | `kotlin.daemon.jvmargs`、`kotlin { kotlinDaemonJvmArgs }` | Gradle デーモンの `-Xmx`・`-XX:MaxMetaspaceSize`・`-XX:ReservedCodeCacheSize` を継承（コードキャッシュ未指定時は 320m）。Gradle デーモンと同じ JDK を使用。Kotlin コンパイルがなければ 2 時間アイドルで終了 |
| Forked Test Worker | `Test` タスクのテスト JVM | `test { maxHeapSize; maxParallelForks; forkEvery }` | `maxHeapSize` は null（JVM 既定ヒープ）、`maxParallelForks` 1、`forkEvery` 0（上限なし） |
| ビルドワーカー・TestKit など | ワーカープロセス | `org.gradle.workers.max`・`--max-workers` | CPU プロセッサ数 |

`maxParallelForks` は `max-workers` を超えられず、全 `Test` タスクを合わせたテストプロセス数も制限されます。`org.gradle.parallel` は既定 `false` で、有効にすると最大 `org.gradle.workers.max` 個のプロジェクトを並列実行します。`forkEvery` は 0 でない低い値にするとテスト性能を大きく損ねるので、通常は触りません。

### 5.2 GitHub Actions ランナー仕様 — public と private で違う

ランナー仕様で最も見落とされる事実は、**同じ `ubuntu-latest` ラベルがリポジトリの公開状況で半分の大きさになる**ことです。

| ランナーラベル | public リポジトリ | private リポジトリ | SSD |
|---|---|---|---|
| `ubuntu-latest`、`ubuntu-24.04`、`ubuntu-26.04`、`ubuntu-22.04` | 4 vCPU、16 GB | **2 vCPU、8 GB** | 14 GB |
| `ubuntu-24.04-arm` などの arm64 | 4 vCPU、16 GB | 2 vCPU、8 GB | 14 GB |
| `ubuntu-slim` | 1 vCPU、5 GB | 1 vCPU、5 GB | 14 GB |

public リポジトリは無料・無制限で 16GB ですが、private に切り替えるか最初から private なら 8GB（2 コア）です。公開プロジェクトで通っていた JVM 設定が private リポジトリで突然 OOM で落ちる主な理由です。`-latest` は GitHub 管理の別名で OS マイナー版が変わり得るので、再現性が大事なら `ubuntu-24.04` のように版を固定します。

### 5.3 16GB ランナーのメモリ予算 — デーモンヒープ 4GB vs 3GB vs 2.5GB

16GB・4 vCPU（public ランナー）では、ビルドに使うメモリはデーモンヒープだけではありません。デーモンのメタスペース・コードキャッシュ・ダイレクトバッファ・スレッドスタック、Kotlin デーモン、テストワーカー群、OS とページキャッシュがすべて 16GB に収まる必要があります。下の表は「固定の正解」ではなく、プロジェクト規模に応じて選ぶ**開始値のトレードオフ**です。実測は `--profile`、`jcmd GC.heap_info`、`VM.native_memory summary`（NMT）で行います。

| Gradle デーモン `-Xmx` | 長所 | 短所・リスク | 向くビルド |
|---|---|---|---|
| 4GB（`-XX:MaxMetaspaceSize=768m`） | 大きなタスクグラフ・多プロジェクトで GC 頻度が低い。humongous 割当に余裕 | Kotlin デーモン（2GB）・テストワーカー（2×1GB）まで合わさると 10GB 前後。8GB の private ランナーでは使えない | 100 モジュール以上、Kotlin/Android 混在、大きなヒープダンプ |
| 3GB（`-XX:MaxMetaspaceSize=512m`） | 大半のサーバー系マルチモジュールでバランス良好。テストワーカー・Kotlin デーモンに余裕 | 非常に大きな構成グラフでは GC 時間が伸びうる | 一般的な Spring Boot マルチモジュール 30〜80 モジュール |
| 2.5GB（`-XX:MaxMetaspaceSize=512m`） | 8GB private ランナー・2 vCPU にも収まる | 大きなビルドで humongous による Full GC リスク。Kotlin デーモンも一緒に下げる必要 | 8GB ランナー、10〜30 モジュール |
| 既定 512m | 何もしない | 小規模以上でメタスペース・ヒープ OOM が頻発 | ごく小さなプロジェクトのみ |

16GB ランナーの予算例（30〜60 モジュール、Kotlin+Java、テスト 2 フォーク）はこうです。OS・ページキャッシュ 約 3GB、Gradle デーモン ヒープ 3GB + メタスペース 512m + コードキャッシュ 240m + ダイレクトバッファ 512m ≈ 4.3GB、Kotlin デーモン `-Xmx1536m` + コードキャッシュ 320m ≈ 2GB、テストワーカー 2×768m ≈ 1.5GB、残り約 5GB はページキャッシュとスパイク用の余裕。合計が 16GB を超えないようにします。

```properties
# gradle.properties（CI とローカル共通、16GB public ランナー向けの例）
org.gradle.jvmargs=-Xms512m -Xmx3g -XX:MaxMetaspaceSize=512m -XX:+UseG1GC -Dfile.encoding=UTF-8
kotlin.daemon.jvmargs=-Xmx1536m -XX:ReservedCodeCacheSize=320m
org.gradle.parallel=true
org.gradle.caching=true
org.gradle.configuration-cache=true
org.gradle.workers.max=4
```

G1 の話をもう少し。G1 はヒープを約 2048 個のリージョンに分け（リージョンサイズ 1〜32MB）、**オブジェクトや配列がリージョンサイズの半分以上**なら humongous オブジェクトとして Old 領域に直接割り当てます。ヒープ 2GB ならリージョンは 1MB なので、512KB を超える `byte[]` や文字列バッファが humongous になりやすく、humongous 割当が続くと Old が埋まって Full GC が増えます。デーモンヒープをむやみに下げるとリージョンも小さくなって humongous が増える逆効果があり得ます。詳しい GC・メモリ診断は [JVM メモリと GC 実務チューニング](/ja/posts/jvm-gc-memory-tuning-design/) にまとめてあります。

### 5.4 OOM メッセージと終了コードで原因を切り分ける

CI ログに `OutOfMemoryError` が一つ出たからとデーモンヒープだけ増やすと、見当違いの場所を直すことになります。まずメッセージと終了コードで原因を分けます。

| 症状 | 原因領域 | 対応 |
|---|---|---|
| `java.lang.OutOfMemoryError: Java heap space` | デーモン（またはテストワーカー）のヒープ不足 | `-Xmx` 増設か workers 削減。`jcmd GC.class_histogram` で大きなオブジェクトを確認 |
| `... Metaspace` / `... Compressed class space` | クラスメタデータ・プラグイン読み込み | `-XX:MaxMetaspaceSize` を上げる（デーモン・Kotlin デーモンそれぞれ） |
| `... Direct buffer memory` | NIO・Netty・ファイルマップなどのオフヒープ | `-XX:MaxDirectMemorySize` を設定（既定は最大ヒープと同じ）。スレッド単位のバッファ漏れを確認 |
| `... unable to create native thread` | スレッドスタック・プロセス数上限 | `--max-workers`・テストフォーク数を減らす。コンテナの `pids`・`ulimit -u` を確認 |
| ログなしで **exit 137** | cgroup OOM killer（SIGKILL = 128+9） | コンテナ／ランナーの上限に対してデーモン＋ワーカー＋テストの合計を減らす。JVM の OOM メッセージが残らないのが特徴 |
| `GC overhead limit exceeded` | ヒープがほぼ満杯で GC に時間を費やしている | ヒープ増設かビルド分割。ヒープを減らすと悪化 |

### 5.5 CI ワークフロー例

以下は PR ビルドはキャッシュを**読むだけ**、`main` マージビルドだけがキャッシュに**書く** GitHub Actions の例です。`gradle/actions/setup-gradle` v6 が Gradle ユーザーホームのキャッシュと wrapper 検証（既定で有効）を担います。アクション自身の既定も `main` 以外のブランチでは `cache-read-only: true` ですが、意図を明示するため条件を直接書きました。

{% raw %}
```yaml
name: build

on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read

jobs:
  build:
    runs-on: ubuntu-24.04
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-java@v4
        with:
          distribution: temurin
          java-version: "25"
      - uses: gradle/actions/setup-gradle@v6
        with:
          # PR・フォークのビルド状態は復元だけして保存しない
          cache-read-only: ${{ github.ref != 'refs/heads/main' }}
          # wrapper JAR のチェックサム検証（v4 から既定 true）
          validate-wrappers: true
      - name: Build
        env:
          # Configuration Cache ファイルの暗号化キー（なくても動くが置くほうが安全）
          GRADLE_ENCRYPTION_KEY: ${{ secrets.GRADLE_ENCRYPTION_KEY }}
        run: |
          ./gradlew build --configuration-cache --parallel --max-workers=4
      - name: Upload test reports
        if: failure()
        uses: actions/upload-artifact@v4
        with:
          name: test-reports
          path: "**/build/reports/tests/**"
```
{% endraw %}

テストレポートは失敗時だけアップロードすると artifact 容量とディスク使用を抑えられます。ランナーの SSD は 14GB で、ジョブ終了時に VM は破棄されます。

### 5.6 リモート Build Cache のセキュリティ

Gradle 9.9.0 User Manual で新設された「Securing the Build Tool」章は、リモートキャッシュをこう定義します。**リモートキャッシュはタスク入力をキーに出力を保存するので、書き込み権限を持つ攻撃者はコンパイル・パッケージ・テストタスクの「出力」に任意のバイトを注入できます。** リモートキャッシュへの書き込み権限はコード実行権限そのものです。Gradle の Build Cache はキャッシュエントリに署名も検証もせず、信頼は全面的に**書き込み側の ACL** に依存します。

```mermaid
flowchart TD
  PR["PR・フォークビルド<br/>信頼できないコード"] -->|"読み取りのみ"| CACHE[("リモート Build Cache")]
  MAIN["main マージ・リリースビルド<br/>信頼された作成者"] -->|"読み取り・書き込み"| CACHE
  DEV["開発者ローカルビルド"] -->|"読み取りのみ"| CACHE
  CACHE --> RULE["書き込み権限 = コード実行権限<br/>HTTPS・認証・名前空間の分離"]
```

ガイドライン四つ：

1. **書き込みは信頼されたビルドだけ**：通常は `main`・リリース CI のみ push。開発者ビルドと PR CI は pull のみ。`isPush = System.getenv().containsKey("CI")` のような雑な条件は PR CI まで writer にしてしまいます。
2. **認証を必須に**：`HttpBuildCache` は HTTP Basic 認証情報に対応します。匿名の読み書きを開けたままにしません。
3. **HTTPS のみ**：HTTP はダウングレードです。
4. **名前空間を分離**：本番ビルドと信頼できないブランチのビルドが同じキャッシュ名前空間を共有しないようにします。フォーク PR がキャッシュに書き、リリースビルドがそれを読む経路が典型的なキャッシュポイズニングです。

Develocity を使うなら 2026.4 文書の **Trusted Artifact Isolation** がこの経路を塞ぎます。キャッシュキーを trusted/untrusted の二項目に分け、信頼されたワークロードだけが trusted に書き、リリースビルドは trusted だけを読む機能です（既定は無効、OIDC ワークロード ID 資格情報のみ対象）。Configuration Cache についてはディスク上で暗号化されますが機密値の選択的除外はまだないので、認証情報は構成時に捕まえず `providers.credentials(…)` で実行時に解決します。デーモンは JVM 引数・Java バージョン・Gradle バージョンでキーが決まるので、信頼できないプロジェクトをビルドした後は `./gradlew --stop` でデーモンを止めるか、CI では `--no-daemon` を使うか、ジョブごとに別の `GRADLE_USER_HOME` を与えます。

### 5.7 Toolchain、Foojay、Daemon JVM criteria

ビルドが使う JDK を固定する方法は三層あります。

- **プロジェクトツールチェーン**：`java { toolchain { languageVersion = JavaLanguageVersion.of(25) } }`。コンパイル・テスト JDK を固定します。Gradle は既定でシステム JDK を自動検出（`org.gradle.java.installations.auto-detect=true`）し、なければ自動ダウンロード（`auto-download=true`）しますが、ダウンロードリポジトリがないと警告が出ます。公式の **Foojay resolver convention** プラグインの最新版は **1.0.0**（2025-05、Java 17+・Gradle 7.6+）です。

```kotlin
// settings.gradle.kts
plugins {
    id("org.gradle.toolchains.foojay-resolver-convention") version "1.0.0"
}
```

- **Daemon JVM criteria**：`./gradlew updateDaemonJvm --jvm-version=25` が `gradle/gradle-daemon-jvm.properties` を作ります。wrapper と同様にデーモン JVM を固定し、`JAVA_HOME`・`org.gradle.java.home` より優先されます。この手順にはツールチェーンのダウンロードリポジトリ（Foojay など）の設定が必要です。
- **Wrapper**：1.4 節の 9.9.4 + `distributionSha256Sum`。

9.8.0 から Java 27 がデーモン・ツールチェーンの両方でサポートされるので、新しい JDK でコンパイルしつつ Gradle 自体は Java 25 LTS で動かす組み合わせも可能です。ツールチェーンの言語バージョンと Gradle 実行 JVM を分けておくと、JDK のアップグレードが Gradle のアップグレードと絡まなくなります。

## 6. 依存関係ロック・検証と再現可能なビルド

### 6.1 Dependency locking

動的バージョン（`1.+`、`[1.0,2.0)`）はビルドする時点によって解決結果が変わります。依存関係ロックは解決されたバージョンを `gradle.lockfile` に記録し、次のビルドで同じ結果を強制します。

```kotlin
// ルート build.gradle.kts（または convention plugin）
dependencyLocking {
    lockAllConfigurations()
    // lockMode = LockMode.STRICT  // 任意
}
```

```bash
./gradlew dependencies --write-locks                 # ロック状態の生成・更新
./gradlew dependencies --update-locks org.apache.commons:commons-lang3,org.slf4j:slf4j-api
```

- ロックファイルは各プロジェクトルートの `gradle.lockfile`（ビルドスクリプト用は `buildscript-gradle.lockfile`）で、バージョン管理にコミットします。`lockAllConfigurations()` はプロジェクト構成をロックしますが buildscript クラスパスはロックしないので、プラグインバージョンまでロックするには `buildscript { configurations.classpath { resolutionStrategy.activateDependencyLocking() } }` を追加します。
- ロックは解決時に自動で `strictly` 制約を注入します。直接宣言したバージョンがロックより**高い**と衝突でビルドが失敗します（ロック以下の require はロックのバージョンに解決）。「ロックファイルが古くてビルドが壊れる」ときはこの挙動を疑います。
- `LockMode`：**既定**はロックとの不一致・欠落・余分なモジュールをすべてエラーにします。**`STRICT`** はさらに、ロックされた構成にロック状態自体がなければ失敗します。**`LENIENT`** は動的バージョンだけを固定し、依存の追加・削除や推移的バージョンの移動をエラーにしません。夜間・snapshot ビルドの実験に使います。
- **`-SNAPSHOT` のような changing version にロックは無意味です。** 座標は同じで中身が変わるためロックファイルは防げず、Gradle はロック状態を保存するときに警告を出します。特に 9.9.2 以前は transitive snapshot 依存が依存関係検証から漏れる High の不具合がありました（1.2 節）。
- ロックなしで再現性を強制するには、各構成に `resolutionStrategy.failOnNonReproducibleResolution()`（6.1+）を掛けます。`failOnDynamicVersions()` と `failOnChangingVersions()` を合わせたものと同等です。ロックと併用すると「新しい動的バージョンがこっそり入る」のを早期に捕まえます。
- 特定のグループだけロックから外すには `dependencyLocking { ignoredDependencies.add("com.example:*") }`（`*:*` は不可）。ロックは source dependency には適用されません。

### 6.2 依存関係検証 — `gradle/verification-metadata.xml`

`gradle/verification-metadata.xml` ファイルがあると、Gradle は毎ビルドごとにすべてのダウンロード成果物（アーティファクト・POM／Gradle モジュールメタデータ・プラグイン）のチェックサムと、任意で PGP 署名を検証します。

```bash
# 初回: 現在のリポジトリを信頼する前提でベースラインを作る
./gradlew --write-verification-metadata sha256,pgp
```

| 項目 | 内容 |
|---|---|
| チェックサム | `MD5`・`SHA1`・`SHA-256`・`SHA-512` に対応。現代では **SHA-256・SHA-512 のみ**安全。SHA-1 は衝突が知られ、MD5 は使わない |
| 署名 | ASCII-armored PGP（`.asc`）のみ。`pgp` 値と信頼キーは **40 文字のフルフィンガープリント**が必要（短い ID は衝突しやすい） |
| 範囲 | **グローバル**。ルート・全サブプロジェクト・`buildSrc` に同じファイルが適用されます。included build が独自の `verification-metadata.xml` を持っていても**無視**され、外側のビルドのファイルが基準です。新しい included build を入れたら外側のメタデータを更新します |
| モード | `strict`（既定）、`lenient`、`off`。`--dependency-verification lenient` または `-Dorg.gradle.dependency.verification=lenient`。ローカルは lenient、CI は strict のような運用が可能 |
| ブートストラップの注意 | `--write-verification-metadata` は現在のリポジトリをそのまま信頼して記録します。すでに汚染された依存があればそのチェックサムが記録されるので**生成ファイルをレビュー**します |
| sources/javadoc | IDE が自動取得する `-sources.jar`・`-javadoc.jar` は `<trusted-artifacts>` の正規表現で信頼できます（改ざん検知はできなくなります） |
| 失敗時の報告 | 既定は要約＋HTML レポート。CI では `org.gradle.dependency.verification.console=verbose` でコンソールに詳しく出力 |
| 今回のパッチの性質 | 9.9.2 で transitive snapshot 検証漏れが修正。9.9.4 のプラグイン accessor インジェクションは検証では防げません（記録した jar が無害かは保証しない） |

まとめると、**ロックは「バージョン」を、検証は「受け取ったファイルの完全性・出所」を、wrapper チェックサムは「Gradle 自体」を守ります。** 三つは代替ではなく補完関係です。

### 6.3 症状別トラブルシューティング

| 症状 | 原因 | 解決 |
|---|---|---|
| `Configuration cache problems found ... cannot serialize object of type 'org.gradle.api.Project'` | タスクのフィールド・アクションが `Project` を参照 | 値を型付き `Property`/`RegularFileProperty` にキャプチャ、サービス注入（`FileSystemOperations` など）。最後の手段は `notCompatibleWithConfigurationCache()` |
| `Index 4 out of bounds for length 3` のような原因不明のエラー | キャッシュ直列化の破損だが最小限の整合性チェックしかしていない | `-Dorg.gradle.configuration-cache.integrity-check=true` で問題のタスク・フィールドを特定 |
| `Project ':app' cannot access 'Project.version' functionality on another project ':'` | Isolated Projects のクロスプロジェクト可変状態 | ルートの値を読むのをやめ、version catalog・convention plugin・`gradle.lifecycle.beforeProject` へ |
| beforeProject コールバックで `Plugin with id 'my.conventions' not found` | 遅延解決プラグインはコールバックから適用できない | settings convention plugin で `beforeProject` を登録、または settings の `plugins {}` に `apply false` で事前解決 |
| `Unresolved reference: libs`（precompiled script plugin） | version catalog の accessor が included build のプラグインに自動生成されない（#15383、まだ open） | `VersionCatalogsExtension` の公式 API、または `files(libs.javaClass.superclass.protectionDomain.codeSource.location)` の回避策 |
| `No matching toolchains found for requested specification: {languageVersion=25}` | JDK なし＋ダウンロードリポジトリ未設定 | Foojay resolver 1.0.0 を適用、または `org.gradle.java.installations.paths` |
| `OutOfMemoryError: Metaspace` / `Compressed class space` | デーモンまたは Kotlin デーモンのメタスペース不足 | それぞれ `-XX:MaxMetaspaceSize`・`-XX:CompressedClassSpaceSize` を上げる |
| `OutOfMemoryError: Direct buffer memory` | オフヒープのダイレクトバッファ超過 | `-XX:MaxDirectMemorySize` を設定、バッファ漏れを確認 |
| `java.lang.OutOfMemoryError: unable to create native thread` | スレッド・プロセス数の上限 | `--max-workers`・`maxParallelForks` を減らす。`ulimit -u`・コンテナ pids を確認 |
| ログなしで `exit 137` | cgroup OOM killer | コンテナ・ランナーの上限に対して総メモリを減らす。JVM の OOM メッセージが残らないのが手がかり |
| `... which is not part of the dependency lock state`／ロック不一致 | 意図した変更後に `--write-locks` を忘れた、または直接バージョンがロックより高い | 意図を確認して `--write-locks` または `--update-locks` |
| `Dependency verification failed for ...` チェックサム不一致 | 新バージョン・別の出所、または snapshot の再公開 | バージョン・出所を確認してメタデータを更新。snapshot は署名検証か trusted artifact |
| 構成中の `ConcurrentModificationException` | `configuration-cache.parallel=true` との非互換 | 並列保存を切る。互換ビルド（デカップルドなマルチプロジェクトなど）でのみ有効化 |

### 6.4 実務導入チェックリスト 12 項目

1. Wrapper を **9.9.4** に上げ、`distributionSha256Sum` を入れる。CI で wrapper 検証を有効にする。
2. `org.gradle.configuration-cache=true` を有効にし、`problems=fail` を維持する。問題タスクは `notCompatibleWithConfigurationCache()` で印を付け、警告モードに頼らない。
3. `org.gradle.caching=true` とリモートキャッシュを有効にする。**push は main・リリース CI のみ**、PR・ローカルは read-only。信頼境界ごとに名前空間を分離する。
4. `org.gradle.parallel=true`、`org.gradle.workers.max` をランナーのコア数に合わせる。
5. Isolated Projects を diagnostics モードで回して違反を 0 にし、`org.gradle.isolated-projects=true` を有効にする。
6. `libs.versions.toml` 一つでバージョン・ライブラリ・バンドル・プラグインを管理する。強制が必要なバージョンは constraints・platform で。
7. `build-logic` の convention plugin に共通ロジックを集め、`subprojects {}`・`allprojects {}` をなくす。`repositoriesMode = RepositoriesMode.FAIL_ON_PROJECT_REPOS`。
8. `build-logic` 内の `libs` 参照は公式の `VersionCatalogsExtension` か合意した回避策を使い、イシュー #15383 を追う。
9. プロジェクトツールチェーン + Foojay resolver **1.0.0** + `updateDaemonJvm` でビルド・デーモン JDK を固定する。
10. デーモン・Kotlin デーモン・テストワーカーのメモリをランナー仕様（public 16GB vs private 8GB）に合わせて合計で管理する。CI は `--no-daemon` かジョブごとの `GRADLE_USER_HOME`。
11. `dependencyLocking { lockAllConfigurations() }` + `failOnNonReproducibleResolution()` + `gradle/verification-metadata.xml`（sha256,pgp）をコミットし、更新手順を決める。
12. 構成時に秘密値・環境を読まない（`providers.credentials`・`environmentVariable`）。`.gradle/configuration-cache` はコミットしない。

## まとめ

Gradle 9.9.4 でビルド時間を縮める順序は驚くほど単純です。**Configuration Cache** で構成フェーズを省き、**Isolated Projects** で構成フェーズを並列化し、**Build Cache** でタスク出力を再利用する。その上で `build-logic` convention plugin と Version Catalog がマルチモジュールの構造を形作り、JVM・デーモンのメモリ予算とリモートキャッシュの権限が CI の安定を支えます。最後に依存関係ロック・検証と、パッチ済み 9.9.4 へのアップグレードが 2026 年下半期のセキュリティ勧告 13 件を一度に閉じる道です。

変える順序は、人が感じる不便が大きいものからではなく、互換性の土台から積むのが安全です。Configuration Cache 互換 → Isolated Projects の診断・解消 → 構造（カタログ・build-logic）の整理 → JVM・CI チューニング → ロック・検証。この五段階を経ると、`./gradlew build` は「何を再計算するか考える時間」ではなく「変わったものだけ計算する時間」に変わります。
