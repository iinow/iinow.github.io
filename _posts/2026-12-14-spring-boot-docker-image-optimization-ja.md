---
layout: post
title: "Spring Boot Dockerイメージ最適化の実務：Layered JAR、BuildKitキャッシュ、AOTキャッシュ、Distrolessまで"
summary: "Uber JARをそのままCOPYすると、1行の修正でも依存レイヤー全体が作り直されます。jarmode=toolsの4レイヤー、BuildKitキャッシュ、Java 25のAOTキャッシュ、Distrolessとjlinkで、イメージとデプロイ時間を縮める順序を整理します。"
image: /img/og/spring-boot-docker-image-optimization-ja.png
image_alt: "Spring Boot Dockerイメージ最適化の実務：Layered JAR、BuildKitキャッシュ、AOTキャッシュ、Distrolessまで"
category: 開発
lang: ja
ref: spring-boot-docker-image-optimization
permalink: /ja/posts/spring-boot-docker-image-optimization/
---

<dl class="facts">
  <div><dt>抽出レイヤー</dt><dd>4つ</dd></div>
  <div><dt>AOTキャッシュ</dt><dd class="long">Java 25+</dd></div>
  <div><dt>ビルドキャッシュ</dt><dd class="long">BuildKit</dd></div>
  <div><dt>実行ユーザー</dt><dd class="long">nonroot</dd></div>
</dl>

## 「イメージは1.1GB、でも直したのは1行」

金曜の午後のデプロイでした。コントローラの `if` をひとつ直しただけで、コミットは1行です。CIは40秒でイメージを作りましたが、レジストリへのプッシュに2分、3台のノードが取得するのにさらに3分かかりました。デプロイ時間の8割が「変わっていないもの」を運び直すために使われていました。

```text
$ docker images app
REPOSITORY   TAG       SIZE
app          a1b2c3d   1.13GB

$ docker history app:a1b2c3d
IMAGE        CREATED BY                                      SIZE
...          CMD ["java" "-jar" "/app/app.jar"]              0B
...          COPY /app.jar /app/app.jar # buildkit           1.02GB   ← 全部ここ
...          ENV LANG=C.UTF-8                                0B
```

1.02GBのレイヤー1枚に、依存ライブラリと自分たちのコードが同居しています。1行直せばこのレイヤーのハッシュが変わり、Dockerは1.02GBを丸ごと新しいレイヤーとして作ります。レジストリはすでに持っている数百MBを受け直し、ノードはまたダウンロードします。イメージを小さくするより先に手を付けるべきは、**変わるものと変わらないものを分けること**です。

この記事では、実務で実際に詰まる6点を整理します。

1. **`COPY app.jar` の1行が、依存全体を自分たちのコードと同じレイヤーに縛っていました。** `jarmode=tools` で4つのレイヤーに分けます。
2. **`COPY . .` が `.git` と `.env` までビルドコンテキストに入れていました。** `.dockerignore` とBuildKitのキャッシュ・シークレットマウントで片づけます。
3. **プライベートリポジトリのパスワードを `ARG` で渡したら、イメージ履歴に残っていました。** シークレットマウントに変えます。
4. **Java 25に上げたのにAOTキャッシュを有効にしておらず、起動時間が変わりませんでした。** トレーニングランの条件5つを合わせます。
5. **Alpineに縮めたらピーク時に `EAI_AGAIN` が出ました。** muslリゾルバと `ndots:5` が重なる地点です。
6. **`jlink` で40MBのランタイムを作ったら `ClassNotFoundException` が出ました。** 忘れやすいモジュールの一覧があります。

## 1. レイヤーは「サイズ」ではなく「変更頻度」で分ける

### 1.1 公式ドキュメントが挙げる2つの損

Spring Bootのドキュメントは、Uber JARをそのままイメージに入れる問題を2文でまとめています。

> There's always a certain amount of overhead when running an uber jar without unpacking it, and in a containerized environment this can be noticeable. (Spring Boot, *Efficient Container Images*)

> putting your application's code and all its dependencies in one layer in the Docker image is not optimal (同じドキュメント)

1つ目は実行時のオーバーヘッドです。Uber JARは内側の `BOOT-INF/lib/*.jar` を読むため、クラスロードの経路が1段深くなります。2つ目のほうが深刻です。依存は数か月に1回しか変わらず、自分たちのコードは1日に何度も変わります。同じレイヤーに入れると、**頻繁に変わる側がいつも稀な側を引き連れていきます。** ドキュメントの言い方では「jarファイルをアプリケーションクラスより前のレイヤーに置けば、Dockerはたいてい一番下のレイヤーだけを変え、残りはキャッシュから取る」ということです。

### 1.2 `jarmode=tools`：Spring Boot 3.3以降の標準

Spring Bootはjarの中に `layers.idx` を入れておき、`tools` モードでそのレイヤーを物理的に展開します。

```shell
$ java -Djarmode=tools -jar app.jar list-layers
$ java -Djarmode=tools -jar app.jar extract --layers --destination extracted
```

結果は4つのディレクトリで、**COPYの順序がそのままイメージのレイヤー順**になります。

```text
extracted/
├── dependencies/          # 通常のリリース依存（最も変わらない）
├── spring-boot-loader/    # org/springframework/boot/loader
├── snapshot-dependencies/ # -SNAPSHOT 依存
└── application/           # 自分たちのクラス + リソース + application.jar（ランナー）
```

ドキュメントの定義も同じ順序です — `dependencies` → `spring-boot-loader` → `snapshot-dependencies` → `application`。スナップショットが `application` より前なのは、リリースより頻繁に変わるが自分たちのコードよりは変わりにくいからです。

```dockerfile
FROM eclipse-temurin:25-jdk AS builder
WORKDIR /builder
ARG JAR_FILE=build/libs/app.jar
COPY ${JAR_FILE} application.jar
RUN java -Djarmode=tools -jar application.jar extract --layers --destination extracted

FROM eclipse-temurin:25-jre
WORKDIR /application
COPY --from=builder /builder/extracted/dependencies/ ./
COPY --from=builder /builder/extracted/spring-boot-loader/ ./
COPY --from=builder /builder/extracted/snapshot-dependencies/ ./
COPY --from=builder /builder/extracted/application/ ./
ENTRYPOINT ["java", "-jar", "application.jar"]
```

`application/` の中の `application.jar` はUber JARではありません。ドキュメントの表現どおり、**「アプリケーションコードだけを含み、展開されたjarファイルを参照する薄いランナー」** です。この構造が重要なのはサイズのためではなく、次の節のAOTキャッシュとCDSがこのレイアウトを前提にしているからです。

```mermaid
flowchart TB
  S["コード1行の修正"] --> B["builderステージ<br/>bootJar"]
  B --> J["application.jar<br/>(uber JAR)"]
  J --> X["jarmode=tools extract --layers"]
  X --> D1["dependencies/<br/>キャッシュ命中"]
  X --> D2["spring-boot-loader/<br/>キャッシュ命中"]
  X --> D3["snapshot-dependencies/<br/>キャッシュ命中"]
  X --> D4["application/<br/>新しいレイヤー"]
  D1 --> R["ランタイムイメージ"]
  D2 --> R
  D3 --> R
  D4 --> R
```

コードを直すと最後のレイヤーだけが作り直されます。レジストリに追加で上がるのは数MBで、ノードが取得するのもその分だけです。

### 1.3 `layertools` は Spring Boot 4.1 で消えた

古い記事やブログに残っている `-Djarmode=layertools` は、もう使えません。`tools` が3.3で代替として入り `layertools` は非推奨になり、Spring Boot 4.1のリリースノートにこう書かれました。

> The deprecated layertools jar mode has been removed in this release. If you were still using it, please move to `tools` that provides the same features (and more). (Spring Boot 4.1 Release Notes)

削除イシュー（spring-boot #48568）は4.1.0-M1のマイルストーンで閉じられ、担当者は「理想的には4.0で消すべきだったが機会を逃した」とコメントしています。つまり **4.0.xでは警告つきで動き、4.1からは失敗します。** アップグレード時にDockerfileも見るべき理由です。

### 1.4 `ENTRYPOINT` は必ずexec formで

```dockerfile
# PID 1がjavaになる。SIGTERMがJVMに直接届く。
ENTRYPOINT ["java", "-jar", "application.jar"]

# PID 1がshになる。SIGTERMはshで止まり、javaは待ち続ける。
ENTRYPOINT java -jar application.jar
```

shell formは `/bin/sh -c` で包むため、Kubernetesが送ったSIGTERMが子プロセスに届かないことがあります。すると猶予時間が切れるまで待ってSIGKILL（exit 137）で終わります。この順序は[Graceful Shutdownの実務設計](/ja/posts/graceful-shutdown-design/)で詳しく扱っています。

## 2. ビルドコンテキスト、キャッシュマウント、シークレット

### 2.1 `.dockerignore` がないとキャッシュが壊れ続ける

`COPY . .` でソースを入れるビルドステージには `.dockerignore` が必須です。Dockerは `COPY` 対象ファイルのメタデータからキャッシュチェックサムを作りますが、`.git` はコミットのたびにインデックスが変わり、`build/` はビルドのたびに変わります。

```text
# ビルドに不要
.git
.github
.idea
*.iml

# ビルド成果物とキャッシュ
build/
target/
out/
.gradle/
bin/

# 絶対にイメージへ入れてはいけないもの
.env
.env.*
*.pem
*.p12
application-local.yml
docker-compose*.yml
README.md
```

`README.md` を入れた理由はサイズではなく**キャッシュ無効化**です。ドキュメントを1行直しても、その下のレイヤーが全部作り直されます。`application-local.yml` はローカルDBのパスワードが入っているファイルで、`COPY . .` 1回でイメージに焼き付きます。

### 2.2 キャッシュマウント：レイヤーキャッシュとは別の保存領域

レイヤーキャッシュは「命令が同じで入力ファイルも同じなら」命中します。依存が1つ変わると `./gradlew bootJar` のレイヤーは再実行されますが、Gradleのキャッシュが残っていれば**ダウンロードだけは省略できます。** その役割が `--mount=type=cache` です。

```dockerfile
# syntax=docker/dockerfile:1.7

FROM eclipse-temurin:25-jdk AS builder
WORKDIR /workspace

# 依存定義だけ先にコピー → 依存ダウンロードのレイヤーをソース変更から分離
COPY gradlew settings.gradle build.gradle ./
COPY gradle ./gradle
RUN --mount=type=cache,target=/root/.gradle \
    ./gradlew dependencies --no-daemon

COPY src ./src
RUN --mount=type=cache,target=/root/.gradle \
    ./gradlew bootJar -x test --no-daemon
```

Mavenなら `target=/root/.m2` に `./mvnw package -DskipTests` を付けます。パッケージを入れるイメージでは `apt` に `sharing=locked` が必要です。

```dockerfile
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends curl
```

`sharing=locked` は同じキャッシュを複数のビルドが同時に使うとき、1つだけに使わせます。`apt` と `dpkg` はロックファイルを使うため、`shared`（既定値）だと並列ビルドで壊れます。

覚えておく点が2つあります。

- **キャッシュマウントの中身はイメージレイヤーに残りません。** レイヤーサイズは増えず、ビルドが終わればマウントは消えます。だからビルド成果物をマウントの中に書いてはいけません（次の `COPY` が見つけられません）。
- **キャッシュマウントはビルドキャッシュとは別に掃除が必要です。** `docker build --no-cache` はレイヤーキャッシュだけを無視し、マウントはそのまま使います。きれいなビルドを確認するなら `docker buildx prune` まで見る必要があります。

### 2.3 `ARG`・`ENV` でシークレットを渡すとイメージ履歴に残る

Dockerのドキュメントはこう断言しています。

> Build arguments and environment variables are inappropriate for passing secrets to your build, because they persist in the final image. (Docker Docs, *Build secrets*)

`ENV` はイメージ設定にそのまま残り、`ARG` もビルド履歴に残ります。プライベートMavenリポジトリやGitHub Packagesの認証が必要なら、シークレットマウントを使います。

```dockerfile
# docker build --secret id=gh_token,env=GH_TOKEN .
RUN --mount=type=secret,id=gh_token \
    GH_TOKEN=$(cat /run/secrets/gh_token) \
    ./gradlew bootJar --no-daemon \
      -PgithubPackagesToken="${GH_TOKEN}"
```

マウントはその `RUN` が実行されている間だけtmpfsとして付き、イメージレイヤーにもビルドキャッシュにも残りません。ただし**キャッシュキーに含まれない**という罠があります。

> The contents of build secrets are not part of the build cache. Changing the value of a secret doesn't result in cache invalidation. (Docker Docs, *Build cache invalidation*)

BuildKitのメンテナの説明どおり、これは意図した動作です（秘密の値そのものがハッシュとして漏れてはいけないからです）。トークンが変わったのにそのステップが `CACHED` で済むと、期限切れのトークンで作った成果物が再利用されます。強制的に再実行するには、**秘密ではない**ビルド引数も一緒に変えてキャッシュを壊します。

```dockerfile
ARG CACHEBUST=0
RUN --mount=type=secret,id=gh_token ... 
```

```shell
$ docker build --secret id=gh_token,env=GH_TOKEN --build-arg CACHEBUST=$(date +%s) .
```

もう1つ。Paketoのドキュメントは、ビルド時の `JAVA_TOOL_OPTIONS` が**イメージにそのまま入る**と警告しています。プロキシやトラストストアのパスワードをそこに入れず、AOTキャッシュのトレーニングランだけで使う値なら `TRAINING_RUN_JAVA_TOOL_OPTIONS` に分けます。実行時のシークレットはイメージではなく実行時に注入するのが安全です（[AWS Secrets Managerから再起動なしで読み直す](/ja/posts/spring-aws-secrets-manager-reload/)）。

## 3. AOTキャッシュ：トレーニングランが作るものと5つの条件

### 3.1 Java 24の機能、Java 25の便利な記法

AOTキャッシュはJEP 483（*Ahead-of-Time Class Loading & Linking*、JDK 24）で登場しました。アプリケーションを1回実行し、クラスを読み込み・解析し・リンクした結果をファイルに保存し、次の実行でそのファイルをそのまま読み込む機能です。JEPの例が印象的です。Spring PetClinic 3.2.0は起動時に約21,000クラスをロード・リンクし、JDK 23で4.486秒、JDK 24 + AOTキャッシュで2.604秒と約42%短縮されました（キャッシュファイルは130MB）。

JDK 24では `-XX:AOTMode=record` → `-XX:AOTMode=create` の2段階が必要でした。JDK 25のJEP 514がこれを1行にしました。

```shell
# JDK 24：2段階
$ java -XX:AOTMode=record -XX:AOTConfiguration=app.aotconf -Dspring.context.exit=onRefresh -jar app.jar
$ java -XX:AOTMode=create -XX:AOTConfiguration=app.aotconf -XX:AOTCache=app.aot

# JDK 25+：1段階（AOTCacheOutputがrecordとcreateを代行する）
$ java -XX:AOTCacheOutput=app.aot -Dspring.context.exit=onRefresh -jar app.jar
```

Spring BootのDockerfile例はJDK 25+の1段階の形を使います。そして**Spring Bootの基準ではAOTキャッシュはJava 25以上**です（「Spring Boot supports the AOT cache for Java 25 and above」）。Spring FrameworkのドキュメントはJava 24+を基準に案内していますが、Bootのパッケージング文書とDockerfile例が25を前提にしているため、**実務の基準線は25**と考えるのが安全です。24なら2段階のコマンドを自分で書き、24未満ならCDSを使います。

### 3.2 `-Dspring.context.exit=onRefresh` は何をするのか

トレーニングランは、アプリケーションを「起動しかけ」の状態で終わらせる必要があります。`spring.context.exit=onRefresh`（Spring Framework 6.1+）がその役割です。

> the process can exit automatically once the `ApplicationContext` has refreshed. In this mode, all non-lazy initialized singletons have been instantiated, and `InitializingBean#afterPropertiesSet` callbacks have been invoked; but the lifecycle has not started, and the `ContextRefreshedEvent` has not yet been published. (Spring Framework, *JVM AOT Cache*)

つまりBeanの生成と初期化コールバックまでは実行し、Webサーバの起動・スケジューラの開始・`ContextRefreshedEvent` の処理の前に終了します。そのため多くのアプリケーションで副作用なく終わります。

```dockerfile
FROM bellsoft/liberica-openjre-debian:25-cds AS builder
WORKDIR /builder
ARG JAR_FILE=target/*.jar
COPY ${JAR_FILE} application.jar
RUN java -Djarmode=tools -jar application.jar extract --layers --destination extracted

FROM bellsoft/liberica-openjre-debian:25-cds
WORKDIR /application
COPY --from=builder /builder/extracted/dependencies/ ./
COPY --from=builder /builder/extracted/spring-boot-loader/ ./
COPY --from=builder /builder/extracted/snapshot-dependencies/ ./
COPY --from=builder /builder/extracted/application/ ./

# トレーニングラン — キャッシュファイルを作る
RUN java -XX:AOTCacheOutput=app.aot -Dspring.context.exit=onRefresh -jar application.jar

# 本番ラン — キャッシュを使う
ENTRYPOINT ["java", "-XX:AOTCache=app.aot", "-jar", "application.jar"]
```

```mermaid
flowchart TB
  A["イメージビルド"] --> B["extract --layers<br/>4レイヤーをCOPY"]
  B --> C["トレーニングラン<br/>-XX:AOTCacheOutput=app.aot"]
  C --> D{"早期初期化が<br/>外部に接続するか"}
  D -->|"はい：Flyway・DB"| E["専用プロファイルで遮断<br/>flyway off、メタデータ off"]
  D -->|"いいえ"| F["app.aot 生成"]
  E --> F
  F --> G["ランタイムイメージに同梱"]
  G --> H["本番ラン<br/>-XX:AOTCache=app.aot"]
```

### 3.3 キャッシュが無効になる5つの条件

AOTキャッシュは「作っておけば勝手に速くなる」ファイルではありません。Spring Frameworkのドキュメントが挙げる条件を1つでも破ると、**静かに無視されコールドスタートに戻ります。** 警告ログも目立ちません。

- **まったく同じJVM**であること。パッチバージョンが違うだけでもだめです。
- **クラスパスはjar、またはjarのリスト**で指定すること。ディレクトリと `*` ワイルドカードは避けます。
- **jarのタイムスタンプが保たれている**こと。
- キャッシュを使うとき、**クラスパスが作成時と同じ順序**であること。末尾にjarを足すことはできますが、そのjarはキャッシュされません。
- 入れ子のjar（元のUber JAR構造）はだめです。

`extract --layers` のレイアウトが既定でこの条件を満たす理由がここにあります。ランナーjarのマニフェスト `Class-Path` が `lib/*.jar` を**個別のjarのリストとして**並べ、jar同士のパスとタイムスタンプがイメージ内で固定されるからです。Bootのドキュメントもこのレイアウトを「AOT cache (and CDS) friendly」と呼んでいます。

キャッシュが実際に使われたかを確認する方法もドキュメントにあります。

```shell
$ java -XX:AOTCache=app.aot -Xlog:class+load:file=aot-cache.log -jar application.jar
$ grep -c "shared objects file" aot-cache.log
```

`source` が `shared objects file` のクラスがキャッシュから来たものです。この数が少なければ、上の条件のどれかが破れています。

### 3.4 トレーニングランがDBに接続しようとするとき

`onRefresh` はBeanの初期化までを実行します。その段階ですでにコネクションを取るBeanがあります。Flywayのマイグレーション、`DataSource` のヘルスチェック、コネクションプールの初期化、JPAのメタデータ取得が代表例です。Spring Bootのドキュメントも「トレーニングランでリモートサービスへの接続が必要になることがある」と認め、「早期のDB相互作用が典型的」と書いています。

解決策はトレーニングラン専用のプロファイルです。

```yaml
# src/main/resources/application-aotcache.yml
spring:
  flyway:
    enabled: false
  jpa:
    properties:
      hibernate:
        boot:
          allow_jdbc_metadata_access: false
  datasource:
    hikari:
      initialization-fail-timeout: -1
```

```dockerfile
RUN java -XX:AOTCacheOutput=app.aot \
    -Dspring.context.exit=onRefresh \
    -Dspring.profiles.active=aotcache \
    -jar application.jar
```

`initialization-fail-timeout: -1` はプールがDBに繋がらなくても起動を止めないようにします。このプロファイルは**本番で絶対に有効になってはいけない**ので、名前を `aotcache` にして運用プロファイルと混ぜないのがよいです。Paketoでビルドするなら同じ値を `TRAINING_RUN_JAVA_TOOL_OPTIONS` に入れます。

### 3.5 キャッシュサイズという請求書

キャッシュは無料ではありません。PetClinicで130MB、Paketoのブログの例でも133MBでした。ベースイメージを40MB削ってキャッシュで130MB増やせば、全体は大きくなります。

だから順序が大事です。

- **デプロイ時間が問題なら** AOTキャッシュは効きます。イメージが少し大きくても、ノードで立ち上がる時間が縮み、ローリングアップデートが早く終わります。
- **イメージサイズが問題なら** AOTキャッシュよりレイヤー分割とベースイメージの選択が先です。
- 両方必要なら、キャッシュは本番イメージだけに入れ、ビルドステージの成果物は捨てます（マルチステージがすでにそうしています）。

注意点が1つ。JDK 25+のAOTキャッシュはメソッドのプロファイリング情報まで含みます。そのため `onRefresh` で作ったキャッシュは**起動時間だけ**を最適化します。JEP 514の1段階ワークフローは、トレーニングランのヒープと同じ大きさのヒープをキャッシュ生成側でも使うため、**ヒープの2倍**を要求する点も覚えておきましょう。小さなCIランナーでOOMになるなら2段階に分ければ済みます。

### 3.6 Java 24未満：CDSの経路

```dockerfile
# CDSトレーニングラン
RUN java -XX:ArchiveClassesAtExit=application.jsa -Dspring.context.exit=onRefresh -jar application.jar
# 実行
ENTRYPOINT ["java", "-XX:SharedArchiveFile=application.jsa", "-jar", "application.jar"]
```

Bootのドキュメントは「Java 24以上ならCDSの代わりにAOTキャッシュを使う」と案内しています。CDSはJDKの基本アーカイブが必要で、`-XX:ArchiveClassesAtExit is unsupported when the base CDS archive is not loaded` の警告が出る場合は `-Xshare:dump` でベースイメージを先に作る必要があります。

### 3.7 Buildpacks：`BP_JVM_AOTCACHE_ENABLED`

Dockerfileを書かず `bootBuildImage` を使うなら、環境変数1つで済みます。Spring Boot buildpackは**5.35.0から**AOTキャッシュをサポートしています。

```groovy
tasks.named("bootBuildImage") {
    environment = [
        "BP_JVM_VERSION"          : "25",
        "BP_JVM_AOTCACHE_ENABLED" : "true"
    ]
}
```

- Java 25未満なら**自動的にCDSへフォールバック**します。
- あらかじめ作ったキャッシュを入れたいときは `BP_JVM_AOTCACHE_PATH` を指定します。パスを指定したのにファイルがない場合は、フォールバックせずビルドが失敗します。
- `BP_SPRING_AOT_ENABLED=true`（Spring AOT処理）と `TRAINING_RUN_JAVA_TOOL_OPTIONS` を**同時に**指定すると、ビルドは「invalid user configuration」で失敗します。AOT処理されたBeanは条件分岐が固定されているため、トレーニングランが必ず外部接続を試すからです。

Spring Boot 4.2で既定のビルダーが `paketobuildpacks/ubuntu-resolute-builder`（Ubuntu 26.04）に変わり、**実行イメージを特定バージョンに固定しなくなりました。** 再現可能なイメージが必要なら `builder` と `runImage` の両方を明示します。同じリリースノートに、Spring Cloud Bindingsが4.2と互換でなく `BP_SPRING_CLOUD_BINDINGS_DISABLED=true` が必要という項目もあります。

## 4. ベースイメージ：小さいものより合うもの

### 4.1 3つの選択肢の実際の違い

| 項目 | Alpine | Distroless | Chainguard (Wolfi) |
|---|---|---|---|
| libc | musl | glibc | glibc |
| シェル・パッケージ管理 | あり（`sh`、`apk`） | なし | なし（`-dev` タグのみ） |
| 既定ユーザー | root | root（`:nonroot` タグが別） | nonroot（UID 65532） |
| デバッグ | シェルがそのまま | `:debug` タグ | `-dev` タグ |
| パッチ | Alpineのリリース周期 | Debianのセキュリティパッチ | 毎日リビルド・SBOM |
| サイズ（参考） | 約5MiB（alpine） | static 2MiB、`java25-debian13` はJRE込み | `jre:latest` 圧縮87MB |

サイズだけ見ればAlpineが圧勝です。問題はJVMがlibcに依存していることです。

### 4.2 Alpineの罠はサイズではなくリゾルバ

Alpineはmusl libcを使います。muslはglibcと名前解決の挙動が異なり、その違いがKubernetesの既定設定と重なると障害になります。Kubernetesはパッドの `/etc/resolv.conf` に `ndots:5` と検索ドメインを書きます。

```text
nameserver 10.96.0.10
search shop.svc.cluster.local svc.cluster.local cluster.local
options ndots:5
```

`ndots:5` は、ドットが5個未満の名前を**まず検索ドメインを付けて**問い合わせるという意味です。`api.stripe.com` はドットが2個なので、`api.stripe.com.shop.svc.cluster.local` から試します。ここにmuslの違いが重なります。

- **NXDOMAIN以外の失敗で止まります。** glibcは `SERVFAIL` やタイムアウトを記録して次の候補に進みますが、muslはその照会を `EAI_AGAIN` で終わらせます（muslウィキの「glibcとの機能差」に明記された挙動です）。
- **読むのは `ndots`・`timeout`・`attempts` だけです。** glibcの `single-request-reopen`、`rotate`、`use-vc` はAlpineでは何の効果もありません。conntrackの競合でA/AAAAクエリの片方が落ちると、迂回オプションなしでタイムアウトをそのまま待ちます。
- **DNS over TCPのフォールバックはmusl 1.2.4（Alpine 3.18）から**です。それ以前のイメージでは、UDPに収まらない応答は単純に失敗します。

症状はランタイムごとに見え方が違います。JVMなら `UnknownHostException`、Nodeなら `getaddrinfo EAI_AGAIN` です。トラフィックが少ないときは決して出ず、ピークにCoreDNSが混んでいるときに時々起きます。

対応は4つです。

1. **`ndots` を下げる。** 外部APIを多く呼ぶパッドに `dnsConfig` で `ndots: "2"` を与えます。
2. **FQDNで書く。** 末尾にドットを付けると（`api.stripe.com.`）検索リストを飛ばします。ただし一部のHTTPクライアントがドットを `Host` ヘッダーに入れて問題になるので、クライアントごとに確認が要ります。
3. **NodeLocal DNSCache** を有効にしてconntrackの競合自体をなくします。
4. **glibcベースのイメージへ移す。** 外部呼び出しの多いサービスなら、5秒のストールよりイメージ100MBのほうが安いです。

Alpineはglibc専用のJNIライブラリでも詰まります。`gcompat` で一部は動きますが、ネイティブライブラリを使うサービス（Nettyの一部トランスポート、画像処理、暗号モジュール）はglibcのほうが安全です。逆にDNS照会が少なく内部呼び出しだけの小さなサービスなら、Alpineは今でも妥当です。

### 4.3 Distroless：シェルがないということの意味

```dockerfile
FROM gcr.io/distroless/java25-debian13:nonroot
WORKDIR /app
COPY --from=builder --chown=nonroot:nonroot /builder/extracted/ ./
ENTRYPOINT ["java", "-jar", "application.jar"]
```

Distrolessは「アプリケーションとランタイム依存だけ」を残したイメージです。タグは `latest`、`nonroot`、`debug`、`debug-nonroot` があり、Debian 13ベースで `java17`・`java21`・`java25` が公開されています。ドキュメントが強調する制約が1つあります。

> Note that distroless images by default do not contain a shell. That means the Dockerfile `ENTRYPOINT` command, when defined, must be specified in `vector` form, to avoid the container runtime prefixing with a shell. (distroless README)

シェルがないので `kubectl exec -it ... sh` もできません。障害時に中に入って見る必要があるなら、同じイメージの `:debug` タグ（シェルとbusybox入り）を別に作るか、ログ・メトリクス・プロファイリングで観測性を先に確保します。`:debug` を本番の既定にするなら、Distrolessを使う意味はありません。

### 4.4 Chainguard：既定がnonroot、タグは有料

```dockerfile
FROM cgr.dev/chainguard/jre:latest
WORKDIR /app
COPY --from=builder --chown=65532:65532 /builder/extracted/ ./
USER 65532
ENTRYPOINT ["java", "-jar", "application.jar"]
```

ChainguardのJREイメージはWolfiベースのglibcで、既定ユーザーはnonroot（UID 65532）、`WORKDIR` は `/app`、`JAVA_HOME` は `/usr/lib/jvm/default-jvm` です。Temurinのパスをハードコードしたスクリプトはここで壊れます。シェルとパッケージ管理は `-dev` タグにだけ入っています。

実務で引っかかるのはライセンスです。`latest` は無料ですが、**メジャー・マイナーのバージョンタグ（`openjdk-25` など）はサブスクリプションが必要**です。「Java 25に固定」が要件なら、無料枠では `latest` しか使えないので、再現性はdigestで取ることになります。

### 4.5 まとめ：どの順序で選ぶか

```mermaid
flowchart TB
  Q["サービスの要件"] --> A{"glibc専用のJNI・<br/>ネイティブライブラリ"}
  A -->|"はい"| B{"障害時にシェルで<br/>中に入る必要"}
  A -->|"いいえ"| C{"外部DNS照会が<br/>多いか"}
  C -->|"はい"| B
  C -->|"いいえ"| D["Alpine<br/>最小サイズ"]
  B -->|"いいえ"| E["Distroless<br/>またはChainguard jre"]
  B -->|"はい"| F["Chainguard -dev<br/>またはDebian slim"]
```

| 状況 | 推奨 | 理由 |
|---|---|---|
| 外部API呼び出しの多い一般サービス | Debian slim・Distroless・Chainguard | musl DNSの罠を回避 |
| 内部呼び出しのみ、小さなサイドカー | Alpine | サイズ利得がリスクを上回る |
| 監査でSBOM・パッチ履歴が必要 | Chainguard | 毎日リビルド・SBOM標準 |
| シェルなしで最小の攻撃面 | Distroless `:nonroot` | パッケージ管理とシェルを排除 |
| サイズを極限まで | `jlink` + distroless | 4.6節 |

### 4.6 `jlink` でランタイムを削るときに忘れるモジュール

`jlink` は必要なモジュールだけを含むJREを作ります。うまく作れば40〜60MBのランタイムになります。

```shell
$ jlink \
    --add-modules java.base,java.logging,java.xml,java.sql,java.naming,\
java.management,java.net.http,java.instrument,java.desktop,jdk.crypto.ec,jdk.unsupported \
    --strip-java-debug-attributes \
    --no-man-pages --no-header-files \
    --compress=zip-6 \
    --output /opt/jre
```

オプションで間違えやすいところ。

- **`--compress` はJDK 21以降 `zip-[0-9]` です。** `zip-0` が無圧縮、`zip-9` が最高圧縮で、**既定値はすでに `zip-6`** です。旧値 `0|1|2` は非推奨で警告が出ます（`2` は `zip-6` と同じ）。
- **`--strip-java-debug-attributes` はJDK 13+にありますが、マニュアルに載っていません。** `--strip-debug` はJavaデバッグ属性とネイティブシンボルを両方削ろうとし、後者には `objcopy` が必要です（Alpineの基本イメージにはありません）。Java属性だけ削るなら `--strip-java-debug-attributes` を使います。
- **モジュールを忘れると起動中に落ちます。** Spring Bootで忘れがちなのは `java.sql`（JDBC）、`java.naming`（JNDI・LDAP）、`java.management`（JMX・Actuator）、`java.net.http`（`HttpClient`）、`java.instrument`（APMエージェント）、`jdk.crypto.ec`（TLS ECDHE）、`java.desktop`（一部のXML・beanユーティリティ）、`jdk.unsupported`（`Unsafe` を使うライブラリ）です。

モジュール一覧は推測せず確認します。

```shell
$ jdeps --ignore-missing-deps --print-module-deps \
    --multi-release 25 -cp 'lib/*' application.jar
```

ただし `jdeps` はクラスパス（非モジュール）の依存を完全には追えません。最も確実なのは**jlinkランタイムで実際に起動し、主要APIとActuatorエンドポイントまで一度動かすこと**です。`jdk.jcmd` を入れておけば `jcmd` でヒープ・スレッドダンプも取れます。

`jlink` とAOTキャッシュを併用するときは条件が1つ増えます。**トレーニングランと本番ランが同じランタイムイメージ**であることです。jlinkで作ったJREでトレーニングし、同じJREで実行しなければキャッシュは効きません。

## 5. ランタイムとKubernetesの連携チェック

### 5.1 非root・読み取り専用ファイルシステム

```dockerfile
FROM eclipse-temurin:25-jre
RUN groupadd -g 10001 app && useradd -u 10001 -g app -s /usr/sbin/nologin app
WORKDIR /application
COPY --from=builder --chown=10001:10001 /builder/extracted/ ./
USER 10001
ENTRYPOINT ["java", "-jar", "application.jar"]
```

読み取り専用のルートファイルシステムを有効にすると、JVMとTomcatが使う一時パスが問題になります。

```yaml
securityContext:
  runAsNonRoot: true
  runAsUser: 10001
  readOnlyRootFilesystem: true
  allowPrivilegeEscalation: false
  capabilities:
    drop: ["ALL"]
volumeMounts:
  - name: tmp
    mountPath: /tmp
volumes:
  - name: tmp
    emptyDir: {}
```

Tomcatは既定で一時ディレクトリをベースディレクトリとして使います。Spring Boot 4.1から**コンテキストが閉じるときにこのディレクトリを片づける**ため、長く生きている必要があるパスなら `server.tomcat.basedir` を書き込み可能な場所に指定します。

### 5.2 JVMフラグはイメージではなくデプロイが決める

```yaml
env:
  - name: JAVA_TOOL_OPTIONS
    value: >-
      -XX:MaxRAMPercentage=75.0
      -XX:+ExitOnOutOfMemoryError
      -XX:+UseContainerSupport
```

`MaxRAMPercentage` の既定値は25です。コンテナに2GiB与えたのにヒープが512MiBになるのはこれが理由です。リソースlimitとヒープの関係、OOMKilledの見分け方は[Kubernetes Probeとリソース制限の実務設計](/ja/posts/k8s-probes-and-resources-design/)で扱っています。仮想スレッドを有効にしたサービスなら、スレッド数とコネクションプールの関係も一緒に見る必要があります（[Spring Boot 4の仮想スレッド](/ja/posts/spring-boot-4-virtual-threads/)）。

### 5.3 タグではなくdigestで固定する

```dockerfile
FROM eclipse-temurin:25-jre@sha256:6f2c0a... AS runtime
```

`latest` や `25-jre` はいつでも変わります。再現可能なビルドにはdigestを固定し、更新はRenovateやDependabotで明示的に行います。Buildpacksを使うなら4.2から実行イメージが自動固定されないので、`builder` と `runImage` を自分で指定します。

### 5.4 デプロイ前に確認すること

- [ ] `COPY app.jar` の1行で依存とコードを同じレイヤーに入れていないか。
- [ ] `jarmode=layertools` が残っていないか（4.1で削除）。
- [ ] `.dockerignore` に `.git`、`build/`、`.env` があるか。
- [ ] 依存ダウンロードのレイヤーがソース変更と分かれているか（ビルドファイルを先にCOPY、キャッシュマウント）。
- [ ] `ARG`・`ENV` で渡した秘密の値がないか。`docker history` で確認したか。
- [ ] `ENTRYPOINT` がexec formか。`docker run --init` なしでSIGTERMにすぐ反応するか。
- [ ] AOTキャッシュを有効にしたなら、`-Xlog:class+load` に `shared objects file` が出るか。
- [ ] トレーニングランがDB・Flyway・外部APIに接続していないか（専用プロファイル）。
- [ ] イメージがnonrootで動くか。`readOnlyRootFilesystem` で起動するか。
- [ ] ベースイメージをdigestで固定したか。
- [ ] `docker images` のサイズと**プッシュ時間**、`Started ... in X seconds` をデプロイごとに記録しているか。

## まとめ

イメージ最適化は「小さく作る」ことではなく、**変わるものと変わらないものを分ける**ことです。`jarmode=tools` の4レイヤー、依存だけ先に取るキャッシュマウント、秘密でないものだけをキャッシュキーに入れる習慣 — この3つだけでも、1行修正のデプロイが1GBを運び直さなくなります。その上にAOTキャッシュを載せれば起動時間が、`jlink` とdistrolessを載せればサイズが減ります。ただしそれぞれに条件があり、条件を破れば静かに何も起きません。

だから測ることが先です。`docker history` でレイヤーがどこに偏っているかを見て、デプロイログで起動時間を数え、`-Xlog:class+load` でキャッシュが本当に使われたか確認してください。数字が動かないなら、設定ではなく条件が違います。

関連して[Graceful Shutdownの実務設計](/ja/posts/graceful-shutdown-design/)、[Kubernetes Probeとリソース制限](/ja/posts/k8s-probes-and-resources-design/)、[Spring Boot 4の仮想スレッド](/ja/posts/spring-boot-4-virtual-threads/)、[タイムアウトとコネクションプール](/ja/posts/timeout-and-connection-pool-design/)を合わせて読むと、コンテナ上で動くJVMの残り半分が整理できます。
