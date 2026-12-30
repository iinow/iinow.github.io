---
layout: post
title: "AWS Lambdaの実務設計：コールドスタート・SnapStart・Java25・SQS同時実行・RDS Proxy"
summary: "Lambdaのコールドスタートと同時実行、SQSイベントソースマッピング、RDS Proxyの接続プールを公式ドキュメントで整理。Java 25のAOT cache・SnapStart・Provisioned Concurrency・Managed Instancesまで比較します。"
image: /img/og/aws-lambda-cold-start-concurrency-rds-proxy-design-ja.png
image_alt: "AWS Lambdaの実務設計：コールドスタート・SnapStart・Java25・SQS同時実行・RDS Proxy"
category: 開発
lang: ja
ref: aws-lambda-cold-start-concurrency-rds-proxy-design
permalink: /ja/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/
---

<dl class="facts">
  <div><dt>vCPU 1個</dt><dd class="long">1,769<small>MB</small></dd></div>
  <div><dt>SQS既定上限</dt><dd class="long">1,250<small>同時</small></dd></div>
  <div><dt>Proxy接続寿命</dt><dd class="long">24<small>時間</small></dd></div>
  <div><dt>管理料(CPU)</dt><dd class="long">15<small>%</small></dd></div>
</dl>

Lambda関数は呼び出しごとに実行環境を1つ作り、その中でハンドラを1つだけ動かします。だから最初は設定がほとんど要らないように見えます。ところが本番に出ると、遅い応答の大半はハンドラコードの外から出てきます。新しい実行環境がJVMを起動し、Springコンテキストを組み立て、DB接続を張るまでの時間 — いわゆる**コールドスタート**です。公式ドキュメントは、コールドスタートは通常は呼び出し全体の1%未満で、100ms未満から1秒以上まで幅があると記しています。平均は小さくても、トラフィックが集中する瞬間に差がつくp99は、その残り1%が作ります。

2025年末から2026年にかけて、Lambdaの外側の条件も大きく変わりました。**2025年11月14日**に**Java 25のマネージドランタイム**が一般提供され、CDSがプロジェクトLeydenの**AOT cache**に置き換わり、SnapStartとProvisioned Concurrencyではtiered compilationのC1停止も解除されました。同じ年の11月30日（re:Invent 2025）には**AWS Lambda Managed Instances**が発表され、VPC内のEC2インスタンス上で多同時実行で関数を動かせるようになりました。2026年10月にLambda Web Functionsが登場すると、従来のLambdaはドキュメント上で「Event Function」と呼ばれ始めました — この記事の「Lambda」はそのEvent Functionです。SQSイベントソースマッピングには**プロビジョニングモード**（`ProvisionedPollerConfig`）が加わり、RDS Proxyには接続寿命24時間のような固定の上限とlivenessチェックの罠がそのまま残っています。

本記事は2026年12月時点の公式AWSドキュメント（`docs.aws.amazon.com/lambda/`、Lambda料金ページ、`docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-*`）をもとに、実行モデルからSQS同時実行、RDS Proxyの接続プール、コスト・運用チェックまで実務の順番で整理します。ドル建ての料金は特に断りがない限り米国東部（バージニア北部、us-east-1）ベースです。

1. 実行環境とコールドスタート — Init・Invoke・Shutdown、1,769MB = 1 vCPU、Arm64
2. Java 25とSnapStart vs Provisioned Concurrency — AOT cache、Uniqueness、料金
3. AWS Lambda Managed Instances — 多同時実行、EC2料金 + 管理手数料
4. 同時実行とSQSイベントソースマッピング — 既定1,250、プロビジョニングモード100,000、部分バッチ失敗
5. VPCとRDS Proxy接続プール設計 — Hyperplane ENI、Pinning、タイムアウトのエンベロープ
6. コスト・モニタリング・トラブルシューティング、チェックリスト12項目

## 1. 実行環境とコールドスタート — Init・Invoke・Shutdown、1,769MB = 1 vCPU、Arm64

### 1.1 実行環境のライフサイクルと3つの制限時間

Lambdaは呼び出しを実行環境（execution environment）という隔離された空間で処理します。実行環境のライフサイクルは**Init → Invoke → Shutdown**の3段階で、呼び出しが終わっても消えずに**凍結（freeze）**されたまま次の呼び出しを待ちます。凍結した環境を起こして再利用するのが**ウォームスタート**です。

| フェーズ | やること | 制限時間 |
|---|---|---|
| Init | 拡張の初期化、ランタイムのブートストラップ、ハンドラ外の静的コード実行 | オンデマンドは10秒。Provisioned Concurrency・SnapStart・Managed Instancesは最大15分 |
| Invoke | ハンドラ実行。関数タイムアウトがこの段階全体を制限 | 既定3秒、最大900秒（Managed Instancesの非同期・ESMは5,400秒） |
| Shutdown | 登録済み外部拡張の後片付け、タイムアウト時はSIGKILL | 拡張なし0ms、内部拡張500ms、外部拡張2,000ms |

オンデマンドのInitが10秒を超えると、Lambdaはその初期化を捨てて、最初の呼び出し時に関数タイムアウトだけ再試行します。ログには`INIT_REPORT Init Duration: ... Phase: init Status: timeout`のような行が残ります。逆にProvisioned Concurrency、SnapStart、Managed Instancesは初期化に最大15分使えます — 正確な式は**最大130秒、または設定した関数タイムアウト（長くても900秒が上限）の大きい方**です。JVMやSpring Bootを立ち上げるJava関数にはこの余裕が効きます。

呼び出しが終わった実行環境は、Lambdaが数時間ごとに強制的に回収してランタイムのパッチを当てます。ウォーム環境がずっと生きていると仮定してはいけません。ハンドラ外のグローバル変数は再利用されますが、環境が消えれば作り直されます。`/tmp`は512MBから10,240MBまで設定でき、同じ実行環境の次の呼び出しにも内容が残ります。定数・クライアント・接続プールはハンドラ外に、残り時間や呼び出しごとの状態はハンドラ内に置くのが基本形です。

コールドスタートは「コードのダウンロード・環境の準備・初期化コードの実行」がすべて終わるまでの遅延で、この時間も課金されます。初期化コードがハンドラ外にあるとその時間は`Duration`に計上され、Init Durationが`INIT_REPORT`に別途出力されます。ハンドラが20msしか使わない関数でも、コールドスタートが2秒ならその呼び出しは2秒を超えて請求されます。

### 1.2 メモリ比例のCPUとArm64（Graviton）の料金

LambdaのCPUは別に選ばず、**メモリに比例して**割り当てられます。メモリは128MBから10,240MBまで1MB刻みで決められ、**1,769MBでvCPU 1個**相当になり、最大で約6 vCPUまで大きくなります。CPUがボトルネックの関数なら、メモリを上げて1回の処理を短くした方が安く済むことが多いです。逆にメモリだけ使ってCPUは使わない関数に1,769MBを与えると、その分請求が増えます。

アーキテクチャは**x86_64**か**arm64**を選びます。arm64はAWS Gravitonプロセッサで動き、リクエスト料金は同じでもGB秒単価がx86より**20%安くなります**。AWSはGraviton2の公開時に「同じ処理を最大19%速く、20%安く、価格性能比で最大34%向上」と紹介しました。ドキュメントは、Lambdaが特定のGraviton世代を保証せず、リージョンのハードウェア事情によって複数の世代で動くことがあると記しています — コードはarm64（AArch64）互換性だけ守れば十分です。ネイティブバイナリを含む依存関係・レイヤー・拡張・コンテナイメージはarm64向けにビルドし直します。

| 項目（us-east-1、2026-12） | x86_64 | arm64（Graviton） | メモ |
|---|---|---|---|
| リクエスト | $0.20 / 100万 | $0.20 / 100万 | 非同期イベントは256KBを超えた分、64KBごとにリクエスト1件追加 |
| Duration（最初の段階） | $0.0000166667 / GB秒 | $0.0000133334 / GB秒 | arm64が20%安い |
| Provisioned Concurrency | $0.0000041667 / GB秒 | $0.0000033334 / GB秒 | 設定した時間だけ課金 |
| Provisioned Concurrency有効中のDuration | $0.0000097222 / GB秒 | $0.0000077778 / GB秒 | リクエスト料金は別途 |
| 一時ストレージ | 512MB無料、超過分 $0.0000000309 / GB秒 | 同じ | 512MB〜10,240MB |
| 無料枠 | 月100万リクエスト + 400,000 GB秒 | 同じ | リクエスト・GB秒とも合算 |

単価が低くても呼び出しが増えれば話は変わります。1,000万回の呼び出し、平均200ms、1GBで計算すると、x86は約$28.47、arm64は約$23.13です。arm64への移行はおおむね設定1行で済みますが、コンテナイメージやJNIを使うJava関数は依存関係の再ビルドが必要です。

### 1.3 コールドスタートを減らす3つの道

コールドスタートへの公式な対策は3つです。

```mermaid
flowchart TB
  A["Lambda コールドスタート対策"] --> B{"予測可能な<br/>常時高ボリュームか?"}
  B -->|"はい"| C["Lambda Managed Instances<br/>EC2料金 + 15%手数料"]
  B -->|"いいえ"| D{"p99レイテンシが<br/>厳格か?"}
  D -->|"はい"| E["Provisioned Concurrency<br/>GB秒課金 · 即時応答"]
  D -->|"いいえ"| F{"Java 11+ · Python 3.12+<br/>.NET 8+ か?"}
  F -->|"はい"| G["SnapStart<br/>Javaは追加費用なし"]
  F -->|"いいえ"| H["標準Lambda<br/>Init最適化 · arm64"]
```

- **Provisioned Concurrency**: 初期化済みの実行環境を常に待機させます。レイテンシが最も低く、その分GB秒課金が付きます。
- **SnapStart**: 関数バージョンを公開するときに初期化済み実行環境のメモリ・ディスクのスナップショットを取り、呼び出し時はスナップショットから復元します。Javaのマネージドランタイムは追加費用なしです。
- **Managed Instances**: VPC内のEC2インスタンスに実行環境を事前に用意し、複数の呼び出しを同時に処理します。コールドスタートがなく、予測可能な常時負荷でEC2の料金モデルを使えます。

その手前に基本の最適化があります。Spring Bootの遅延初期化、使うサービスだけのSDKクライアント読み込み、初期化コードからの不要なリモート呼び出しの除去を先にやります。以下の章で各手段の実際の条件と罠を見ていきます。

## 2. Java 25とSnapStart vs Provisioned Concurrency — AOT cache、Uniqueness、料金

### 2.1 Java 25マネージドランタイム — AOT cacheとtiered compilationの変化

Java 25ランタイム（`java25`）は2025年11月14日に一般提供されました。配布はマネージドランタイムとコンテナベースイメージの両方で可能で、ベースはAmazon Corretto（OpenJDK）です。この版の要点はコールドスタートを狙ったJVM既定値の変化3つです。

1. **CDS → AOT cache（プロジェクトLeyden）**: Java 21までは`-Xshare:on -XX:SharedArchiveFile=/var/lang/lib/server/runtime.jsa`でCDSアーカイブを使っていました。Java 25はランタイムインターフェースクライアント（RIC）向けのAOT cacheを`-XX:AOTCache=/var/lang/app.aot`で標準搭載し、AWSのベンチマークではCDSより速いコールドスタートを示したといいます。AOT cacheとCDSは併用できず、CDSを有効にするとAOT cacheは無効になります。
2. **マネージドランタイムでのカスタムAOT cacheは推奨されない**: AOT cacheはJVMビルドに依存します。Lambdaが定期パッチでランタイムを更新すると、自分で焼いたcacheは無効化されたり想定外の挙動をしたりするため、AWSは「マネージドランタイムでカスタムAOT cacheを使わないこと」を強く勧めています。コンテナイメージは不変なので、そこでは独自のAOT cacheを使えます — `JAVA_TOOL_OPTIONS`に`-XX:AOTCache=/path/to/app.aot`を渡します（CDSを使うなら`-Xshare:on -XX:SharedArchiveFile=...`）。
3. **tiered compilationのC1停止解除**: Java 17・21はJITをC1で止めるよう既定設定されていました。Java 25も既定は同じですが、**SnapStart・Provisioned Concurrency・Managed Instances**を使う関数ではC1停止を解除し、JVM既定のtiered compilationを使います。この3つではJITコンパイルが呼び出し経路の外（スナップショット前の初期化、または事前プロビジョニング時）で起きるので、コールドスタートのペナルティがありません。だからこの3つでは、初期化段階でよく使うコード経路を先に実行しておく**プライミング（priming）**が効きます。

Java 25マネージドランタイムの既定JVMオプションは表で整理されています。`JAVA_TOOL_OPTIONS`は既定値にオプションを足す方式で、Java 25だけで使える`AWS_LAMBDA_JAVA_TOOL_OPTIONS`はLambdaの既定値を**すべて置き換える**方式です。

| Java 25の既定オプション | 付く条件 | 飛ばすには`JAVA_TOOL_OPTIONS`に |
|---|---|---|
| `-XX:MaxHeapSize=計算値` | すべての関数（メモリから計算） | マネージドランタイムでは飛ばせない。Managed Instancesのみ`-Xmx`を許可 |
| `-XX:+UseSerialGC` | `JAVA_TOOL_OPTIONS`が別のGCを選ばないとき | `-XX:+UseParallelGC`、`-XX:+UseG1GC`など |
| `-XX:AOTCache=/var/lang/app.aot` | SnapStart・Provisioned Concurrency・Managed Instancesを**使わないとき** | `-XX:AOTCache=`、`-XX:AOTCacheOutput`、`-XX:SharedArchiveFile=`など |
| `-XX:+TieredCompilation -XX:TieredStopAtLevel=1` | 上記3つを**使わないとき** | `-XX:+TieredCompilation`または`-XX:-TieredCompilation` |

落とし穴が1つあります。`AWS_LAMBDA_JAVA_TOOL_OPTIONS`を設定すると、Lambdaが既定で入れていたRICのAOT cache（`-XX:AOTCache=/var/lang/app.aot`）とtiered compilationオプションも外れます。残したい既定値はこの変数の中に自分で書き直す必要があります。また、`-XX:TieredStopAtLevel`だけを書いても効力がなく、`-XX:+TieredCompilation`も一緒に書きます。Java 25ではLog4jのLog4Shellパッチエージェントも付かなくなります。

### 2.2 SnapStart — 公開時に初期化し、呼び出し時に復元

SnapStartは関数**バージョンを公開する時点**でInitフェーズを実行し、初期化済みの実行環境のメモリとディスク状態をFirecracker MicroVMのスナップショットに取って暗号化・キャッシュします。呼び出しが来ると、最初から初期化せずスナップショットから実行環境を復元（Restore）します。

```mermaid
flowchart TB
  A["関数バージョンを公開<br/>java25 + SnapStart"] --> B["Init 最大15分<br/>初期化コード<br/>+ beforeCheckpoint"]
  B --> C["MicroVMスナップショット<br/>暗号化 · キャッシュ"]
  C --> D["初回呼び出し・拡張時<br/>Restoreフェーズ"]
  D --> E["ランタイムロード<br/>+ afterRestore · 10秒"]
  E --> F["Invokeハンドラ<br/>ウォームと同じ経路"]
```

- SnapStartは**公開済みのバージョンと、そのバージョンを指すエイリアス**にだけ使います。未公開の`$LATEST`には付けられません。
- 復元（Restore）フェーズはランタイムのロードと`afterRestore`フックまでを**10秒**以内に終える必要があります。超えると`SnapStartTimeoutException`になり、この段階も課金されます。ログには`RESTORE_REPORT`が出ます。
- Initの制限（15分、130秒または関数タイムアウト上限900秒の大きい方）には`beforeCheckpoint`フックの実行時間も含まれます。
- スナップショットは複数コピーで保持され、Lambdaがランタイムのセキュリティパッチを自動適用します。パッチ適用のために初期化コードを再実行するときは、その時間が課金されます。
- SnapStartを有効にしたバージョンは公開時点のランタイム更新モードを引き継ぎ、公開済みバージョンでは変更できません。変えるには`$LATEST`を変え、コードや設定を直して新しいバージョンを公開します。

### 2.3 SnapStartが対応しないものと料金

| 区分 | 内容 |
|---|---|
| 対応ランタイム | Java 11+、Python 3.12+、.NET 8+、および対応するLambdaベースイメージ（ZIP・コンテナ両方） |
| 非対応ランタイム | Node.js、Ruby、OS専用ランタイム。.NET Annotationsを使うなら`Amazon.Lambda.Annotations` 1.6.0以上 |
| 併用できないもの | **Provisioned Concurrency、Amazon EFS、Amazon S3 Files、512MBを超える一時ストレージ** |
| リージョン | 商用リージョンのほぼすべて。アジアパシフィック（ニュージーランド）・アジアパシフィック（台北）は非対応 |
| 料金（Javaマネージドランタイム） | **追加費用なし**。リクエスト・Duration・メモリ料金はそのまま |
| 料金（Python・.NETなど） | バージョンが生きている間のスナップショットキャッシュをGB秒で課金（最低**3時間**、以降ms単位）+ 復元1回あたりGB単価 |

us-east-1のPython・.NET向けSnapStart料金はキャッシュ$0.0000015046/GB秒、復元$0.0001397998/GBです。AWSの例（1GBの関数、1バージョンを1か月維持、呼び出しの1%が復元）ではキャッシュ$4.03、復元$10.40が付きました。使わないバージョンを消さなければキャッシュ料金が出続けるので、`ListVersionsByFunction`でバージョンを確認して整理します。Javaマネージドランタイムではこのキャッシュ・復元料金は一切かかりません。

SnapStartは実行環境を作る時間を減らす手段であり、呼び出し頻度が低い関数の初期化コストをなくす道具ではありません。ドキュメントも「SnapStartは規模をもって呼び出される関数と相性がよい」と記しています。呼び出しがまれなら1回のコールドスタートが占める割合が大きいので、むしろProvisioned Concurrencyや基本最適化が合うことがあります。

### 2.4 Uniqueness — スナップショットが複製するもの

SnapStartで最も危険なのは性能ではなく正しさです。1つのスナップショットから多くの実行環境を復元するので、**Init段階で作った一意の値がすべての実行環境で同じになります**。一意のID、乱数シード、キャッシュしたシークレットやトークン、初期化で開いたネットワーク接続が代表例です。

| Initに残すと危険なもの | 対応 |
|---|---|
| UUID・インスタンス識別子 | ハンドラ内で作るか、`afterRestore`で作り直す |
| 疑似乱数のシード | CSPRNGを使う。Javaは`new SecureRandom()`（NativePRNG）だけが保証される。`SecureRandom.getInstance("DRBG")`・`SHA1PRNG`は復元後の一意性を保証しない。Pythonは`random.SystemRandom`、.NETは`RandomNumberGenerator` |
| キャッシュしたシークレット・期限付きの一時認証情報・タイムスタンプ | ハンドラで使う直前に更新する |
| Initで開いたDB・TCP接続 | 復元後の状態は保証されない。フックで閉じて開き直すか、遅延接続する。AWS SDKの接続はほとんど自動で復旧する |

復元時、カーネルRNGは`/dev/random`・`/dev/urandom`から新しいエントロピーで再シードされます。問題はカーネルではなく、すでにメモリに載っているRNGオブジェクトの状態とバッファです。そこでJavaはCRaC（Coordinated Restore at Checkpoint）のフックを使います。`org.crac.Resource`を実装して`beforeCheckpoint()`（登録の逆順で実行）と`afterRestore()`（登録順で実行）を定義し、`Core.getGlobalContext().register(this)`で登録します。`Context`は**弱参照（WeakReference）**しか持たないので、オブジェクトがGCされるとフックは黙って実行されません — 強い参照を保つ必要があります。Java向けには、一意性の仮定を静的に見つけるオープンソースのSnapStartスキャナもあります。

```java
public class OrderHandler implements RequestHandler<SQSEvent, SQSBatchResponse>, Resource {
  private static HikariDataSource dataSource;          // static参照で保つとフックが確実に動く

  public OrderHandler() {
    dataSource = createPool();                         // Initフェーズ
    Core.getGlobalContext().register(this);            // CRaCのグローバルContextに登録
  }

  @Override
  public void beforeCheckpoint(org.crac.Context<? extends Resource> context) {
    dataSource.close();                                // スナップショットに開いた接続を残さない
    dataSource = null;
  }

  @Override
  public void afterRestore(org.crac.Context<? extends Resource> context) {
    dataSource = createPool();                         // Restoreの10秒制限内に終える
  }

  @Override
  public SQSBatchResponse handleRequest(SQSEvent event, Context ctx) {
    try (Connection c = dataSource.getConnection()) {
      return process(event, c);
    }
  }
}
```

運用のコツとして、afterRestoreで接続を開き直すより、最初のハンドラ呼び出しまで遅延（lazy）する方がいい場合があります。afterRestoreは復元の10秒予算に入り、その時間が課金されるので、プール生成だけして実際の接続は最初のクエリで張ることもできます。どちらでも規則は「スナップショット前に開いたソケットは信用しない」です。

### 2.5 Provisioned Concurrencyと選び方

Provisioned Concurrencyは実行環境を事前に初期化しておき、リクエストに2桁ミリ秒で応答します。値は**バージョンかエイリアス**にだけ付き、`$LATEST`には付きません。Application Auto Scalingで時間帯ごとのスケールを自動化できます。

- **上限**: アカウントの未予約同時実行（unreserved）− 100まで。アカウント上限が1,000で何も予約していなければ、1関数に最大900まで付けられます。100単位は予約を使わない関数の取り分として残す決まりです。
- **Reserved concurrencyとの関係**: 同じ関数に両方設定できますが、**Provisioned Concurrency ≤ Reserved concurrency**でなければなりません。バージョン別でも、関数の予約同時実行から他バージョンのプロビジョニング同時実行を引いた分だけ付けられます。
- **料金**: 設定したGB秒 × 有効時間。付け外しの時点まで**5分単位切り上げ**で、無料枠は適用されません。プロビジョニング同時実行が有効でその上で実行している間のDurationは、オンデマンドより低い単価（$0.0000097222 x86、$0.0000077778 arm）で請求されます。プロビジョニングを超えるトラフィックはオンデマンド料金で流れます。
- **超過の確認**: 実行環境の`AWS_LAMBDA_INITIALIZATION_TYPE`環境変数が`provisioned-concurrency`か`on-demand`かで区別します。環境が生きている間、値は変わりません。
- **サイジング**: 公式推奨は予想同時実行に**10%バッファ**を足すことです。例えばピークが200同時実行なら220にします。CloudWatch `ConcurrentExecutions`の最大値を基準にし、`ProvisionedConcurrencySpilloverInvocations`が0でなければプロビジョニング不足です。
- **罠**: プロビジョニング同時実行を付けた関数でも、イベントソースが別のバージョン・エイリアスを指していればその環境は使われません。コールドスタートが見え続けるなら、エイリアスとトリガーが一致しているかを先に確認します。

| 基準 | SnapStart | Provisioned Concurrency |
|---|---|---|
| 何を減らすか | Initから復元へ、起動遅延を短縮 | 初期化を呼び出し経路の外へ完全に移動 |
| レイテンシ | 数百ms以下（復元は10秒上限） | 2桁ミリ秒 |
| 料金 | Javaマネージドランタイム無料、Python・.NETはキャッシュ最低3時間 + 復元 | GB秒 × 時間、5分切り上げ、無料枠なし |
| 対応 | Java 11+、Python 3.12+、.NET 8+ | すべてのランタイム |
| 制約 | EFS・S3 Files・Provisioned Concurrency・512MB超`/tmp`不可、公開バージョンのみ | `$LATEST`不可、予約同時実行以下、アカウント上限 −100 |
| 合う負荷 | 初期化が重いサービス、スケールアウトが多い関数 | p99レイテンシが厳格な対話型API、時間帯に集中するトラフィック |

2つを比べると、サービスをJava 25に移したチームが最初に見る選択肢は「SnapStart + エイリアス」です。追加費用がなく、復元時間が数百msを下回るからです。対話型APIで2桁ミリ秒が契約条件ならProvisioned Concurrencyを付け、トラフィックパターンに合わせてスケジュールします。処理量が大きく予測可能な常時負荷なら、3章のManaged Instancesが候補になります。

## 3. AWS Lambda Managed Instances — 多同時実行、EC2料金 + 管理手数料

### 3.1 仕組み — capacity providerと多同時実行

**AWS Lambda Managed Instances**は2025年11月30日（現地時間、re:Invent 2025）にAWS What's Newに掲載された機能です。AWSがお客様アカウントのVPC内に**EC2インスタンスを直接立てて管理**し、その上でLambdaイベント関数を動かします。ランタイムに合わせて最新のCPU・GPU・ネットワーク最適化インスタンスを選べ、インスタンスのライフサイクル・OS・ランタイムパッチ・ルーティング・ロードバランシング・オートスケーリングはLambdaが担当します。

- **capacity provider**が実行の土台です。VPC・サブネット・セキュリティグループ、任意のインスタンス要件、スケーリング設定をまとめます。関数をcapacity providerに付けて**バージョンを公開**すると、そのバージョンが`ACTIVE`になります。
- 公開時、AZ冗長性のために**既定で3インスタンス**を立ち上げ、先に実行環境3つを準備します。既に他の関数が動いているcapacity providerに付ければ、余った容量を再利用できます。
- 隔離はFirecracker MicroVMではなく、**EC2 Nitroインスタンス上のコンテナ**です。セキュリティ境界はcapacity providerで、インスタンスはLambdaが管理するためコンソール・APIの既定の一覧から隠れ、直接終了できません（`aws:lambda:capacity-provider`タグ、`DescribeInstances`の`Operator`フィールドで確認）。消すにはcapacity providerを削除します。
- **多同時実行（multiconcurrency）**: 実行環境1つが複数の呼び出しを同時に処理します。標準Lambdaの「実行環境1つ = 同時呼び出し1つ」との最大の違いです。I/Oの多いWebサービスやバッチに向きますが、コードはスレッドセーフでなければなりません。共有の可変オブジェクトを避け、呼び出しごとのデータはスレッドローカルやメソッドのローカル変数に置き、`/tmp`のファイル名は呼び出しごとに重ならないようにします。
- **ライフサイクル**: 実行環境は呼び出しの間で凍結されず、常に有効なままです。複数のランタイムワーカーが呼び出しを分担し、1つの呼び出しがタイムアウトしても環境全体は死にません。ただしタイムアウトしたコードは裏で動き続けることがあるので、`Context`の残り時間を見て自分で止める処理が必要です。
- **スケーリング**: 呼び出し経路で環境を作る代わりに、CPU使用率と同時実行の飽和を見て非同期に拡張します。コールドスタートがなく、トラフィックがなくても0にはなりません（設定した最小実行環境まで）。ドキュメントは、既定でトラフィックの倍増を**5分以内**に追えると記しています。公開ブログは、既定設定で最大50%のスパイクまで拡張なしに吸収し、最大容量に達すると429で調整すると説明しています。CloudWatchには`CPUThrottles`・`MemoryThrottles`・`DiskThrottles`・`ConcurrencyThrottles`のうちどの資源がボトルネックかを示す補助指標も出ます。
- **制限**: 現時点ではLambda**イベント関数のみ**対応です。非同期呼び出しとイベントソースマッピング呼び出し（Amazon MQ・DocumentDBを除く）は、関数タイムアウトを最大**5,400秒（90分）**まで延ばせます。ファイルディスクリプタ上限は4,096で、標準Lambda（1,024）より高いです。公開リージョンは米国東部（バージニア北部・オハイオ）、米国西部（オレゴン）、アジアパシフィック（東京）、欧州（アイルランド）です。

### 3.2 料金 — リクエスト + EC2 + 管理手数料

Managed Instancesの料金は3つです。

1. **リクエスト料金**: 100万リクエストあたり**$0.20**。標準Lambdaと同じです。
2. **EC2インスタンス料金**: capacity providerが立てたインスタンスに通常のEC2料金が付きます。Compute Savings Plans・EC2 Instance Savings Plans・Reserved Instancesの割引をそのまま使えます。
3. **管理手数料**: EC2オンデマンド価格に対して**CPUインスタンスは15%**、**GPU Gシリーズは9.75%**を加えます。割引はEC2コンピュートにだけ適用され、管理手数料には適用されない点に注意します。

標準Lambdaと違い**リクエストごとのDuration課金はありません**。ただしEC2の割引はコンピュート料金にだけ効き、管理手数料はオンデマンド価格が基準なので、Savings Planの割引率が大きくても管理手数料は同じだけは減りません。プロビジョニングイベントポーラー（EPU）を使うKafka・SQSイベントソースは、EPU料金が別途かかります。

AWSの例で規模感を見ます。月1億リクエスト、平均200msのAPIサービスを`m7g.xlarge`（4 vCPU、16GB、Graviton3）で動かし、3年Compute Savings Plan（72%割引）を使うとします。

| 項目 | 計算 | 月額 |
|---|---|---|
| リクエスト | 100M ÷ 1M × $0.20 | $20.00 |
| EC2インスタンス | 約2,000時間 × $0.0457（割引後） | $91.40 |
| 管理手数料 | 2,000時間 × ($0.1632 × 15% = $0.02448) | $48.96 |
| 合計 | | **$160.36** |

同じ負荷を標準Lambdaで動かすのと単純比較するのは難しいです。標準Lambdaのオンデマンド単価（1GB基準で200ms × 1億回 = 20,000,000 GB秒 × $0.0000166667 ≈ $333）と比べるとManaged Instancesがずっと安く見えますが、多同時実行がインスタンスをどれだけ埋めるかでインスタンス時間が変わります。計算はAWS料金計算ツールの「Lambda Managed Instances vs Lambda vs EC2」比較で行い、まず一定の常時負荷があるかを確認します。

### 3.3 標準Lambda vs Managed Instances vs ECS/EKS

| 基準 | Lambda（標準） | Lambda Managed Instances | ECS/EKS（Fargate・EC2） |
|---|---|---|---|
| 隔離単位 | Firecracker MicroVM、マルチテナント共有ファーム | お客様アカウントのEC2 Nitro上のコンテナ | コンテナ（タスク・Pod） |
| 同時実行モデル | 実行環境1つ = 呼び出し1つ | 実行環境1つ = 複数呼び出し同時 | コンテナ内のスレッド・プロセス |
| コールドスタート | あり（Init + Invoke） | なし（事前プロビジョニング） | タスク・Podの起動時間 |
| 0へのスケール | あり | なし（最小実行環境を維持） | 設定による |
| 料金 | リクエスト + GB秒 | リクエスト + EC2 + 管理手数料 | vCPU・メモリ秒、またはEC2 |
| ハードウェア選択 | x86_64/arm64、メモリ | 最新のEC2インスタンスタイプ・GPU | EC2タイプ・GPU・Fargate |
| 運用負荷 | 最小 | インスタンス管理なし、capacity providerのみ | オーケストレーション・デプロイ・パッチを自前 |
| 合う負荷 | 断続的・バースト、0まで縮むワークロード | 予測可能な常時高ボリューム、EC2割引・特殊ハードウェア | 長時間プロセス、サイドカー、細かいネットワーク |

選択基準は3行にまとまります。トラフィックが上下して0まで縮む必要があれば標準Lambda。常時高ボリュームでEC2の約束割引を得たい、または特別なハードウェア・ネットワークが必要ならManaged Instances。コンテナオーケストレーション・サイドカー・長時間接続など関数モデルの外の要件ならECS/EKSです。

## 4. 同時実行とSQSイベントソースマッピング — 既定1,250、プロビジョニングモード100,000、部分バッチ失敗

### 4.1 アカウント上限1,000と4つの同時実行制御

Lambda同時実行の出発点は**リージョンあたりアカウント既定1,000**です。新規アカウントはもっと低く始まり、使用量に応じて自動で上がります。同時実行は`平均1秒あたりリクエスト数 × 平均リクエスト時間（秒）`で計算し、同時実行1で同期呼び出しは1秒に最大10件まで処理します。関数ごとの拡張速度上限は10秒ごとに実行環境1,000個です。

紛らわしい制御が4つあります。別々の層だという点が核心です。

| 制御 | 何を決めるか | 範囲・既定 | 料金 | 罠 |
|---|---|---|---|---|
| Reserved concurrency | 関数が使える同時実行の**上限かつ下限** | アカウント未予約 − 100まで。0にすると関数停止 | 無料 | 他関数の分を食う。SQS最大同時実行の合計より小さければスロットル |
| Provisioned Concurrency | 事前初期化して待機させる実行環境数 | 未予約 − 100、予約同時実行以下 | GB秒 | `$LATEST`不可。トリガーが別バージョンを向くと無意味 |
| SQS `MaximumConcurrency` | このイベントソースが呼び出せる最大同時実行 | 2〜1,000、イベントソースごと | 無料 | プロビジョニングモードと**併用不可**。予約同時実行を超えてはいけない |
| SQSプロビジョニングモードのポーラー | 専用ポーラーの最小・最大数 | 最小2〜200、最大2〜10,000 | 有料（EPU） | `MaximumConcurrency`と排他。ポーラー数が同時実行そのもの |

SQSイベントソースの`MaximumConcurrency`は関数の予約同時実行と**独立**です。だからドキュメントはこう警告します — 複数のSQSイベントソースが1つの関数を指すとき、各ソースの最大同時実行の合計 ≤ 関数の予約同時実行でなければならず、そうでないとLambdaがメッセージをスロットルします。逆に最大同時実行だけ設定して予約同時実行を大きく取らないと、他のソースや関数とアカウント枠を奪い合います。

### 4.2 SQS標準モードのスケーリング上限

SQS標準キューのイベントソースマッピングの既定（標準）モードでは、Lambdaがメッセージ量を見てポーラーを増やします。拡張ルールは次のとおりです。

- メッセージがあると**同時呼び出し5個**から始まり、1分あたり最大**300個**ずつ増えて**最大1,250個**まで行きます。
- トラフィックが減れば5個まで下がり、最大同時実行を設定していなければ**2個**まで最適化してSQS呼び出しコストを下げます。
- アカウント上限を10,000に上げても、このソース1つが同時に処理できるのは1,250個です。それ以上はプロビジョニングモードです。
- FIFOキューは同じメッセージグループIDの中で順序を守るので、関数がエラーを出すと同じグループの再試行を終えてから次のメッセージを受け取ります。同時に立てられる数は`メッセージグループ数`と`MaximumConcurrency`の小さい方です。

バッチ設定も拡張上限と一緒に見ます。標準キューのバッチサイズは**最大10,000レコード**、バッチウィンドウは**0〜300秒**です。バッチサイズを10より大きくするなら、ウィンドウを最低1秒にします。FIFOキューのバッチサイズは既定10で、**10,000とバッチウィンドウはプロビジョニングモードでのみ**使えます。1バッチの総量は同期呼び出しのペイロード上限（6MB）を超えられず、SQSのメタデータもこの中に入ります。

可視性タイムアウトは最も間違えやすい値です。ドキュメントは元のキューの可視性タイムアウトを**関数タイムアウトの最低6倍**にせよと書いています。バッチウィンドウが0より大きければ**6 × 関数タイムアウト + `MaximumBatchingWindowInSeconds`**にします。Lambdaはイベントソースマッピングを作成・変更するときだけ関数タイムアウト ≤ 可視性タイムアウトを検査するので、後から関数タイムアウトだけ上げると警告なしに同じメッセージが2回処理され得ます。再試行上限は元のキューのリドライブポリシー`maxReceiveCount`を最低5にするのが推奨です。

### 4.3 プロビジョニングモード — ProvisionedPollerConfig

プロビジョニングモードはイベントソースマッピングに**専用のイベントポーラー**を割り当てます。`UpdateEventSourceMapping`の`ProvisionedPollerConfig`で最小・最大ポーラー数を決めます。

```bash
aws lambda update-event-source-mapping \
  --uuid "a1b2c3d4-5678-90ab-cdef-EXAMPLE11111" \
  --provisioned-poller-config '{"MinimumPollers": 10, "MaximumPollers": 200}' \
  --function-response-types "ReportBatchItemFailures"
```

| 項目 | 値 | メモ |
|---|---|---|
| `MinimumPollers` | 2〜200、既定2 | 常時維持する専用ポーラー |
| `MaximumPollers` | 2〜10,000、既定200 | `MaximumPollers` ≥ `MinimumPollers` |
| ポーラー1個の処理量 | 最大1MB/秒、同時呼び出し10個、SQSポーリングAPI毎秒10回 | ロングポーリングなのでポーラーごとにSQS API料金が付く |
| 拡張 | 1分あたり最大同時呼び出し1,000個を追加 | ドキュメントの表現では標準モードより3倍速い拡張 |
| 最大同時呼び出し | 最大100,000個 | 標準モード上限1,250の80倍 |
| FIFO | バッチ10,000個、ウィンドウ300秒 | プロビジョニングモードでのみ許可 |
| `MaximumConcurrency` | **併用不可** | 同時実行は最大ポーラー数で制御 |

ポーラー数は次の式で見積もります。

```
ポーラーあたりのEPS = min(
  ceil(1024 / 平均イベントサイズKB),
  ceil(10 / 平均関数実行時間（秒）) × バッチサイズ,
  min(100, 10 × バッチサイズ)
)
必要な最小ポーラー数 = ピークのイベント毎秒 ÷ ポーラーあたりのEPS
```

ドキュメントの例では、バッチ10、平均3KB、100msの関数でポーラー1個が毎秒約100件を処理し、毎秒1,000件をさばくには最小ポーラー10個です。同じキューでも関数が1秒かかればポーラー1個は毎秒10件に減り、最小100個が必要になります。バッチサイズを10以上に保つとポーラー効率がいいです。FIFOキューでプロビジョニングモードを外すには、`MaximumBatchingWindowInSeconds`を0、`BatchSize`を10以下にする指示を同じリクエストに入れます。

コストがかかるので、「遅いキューだから」と無条件に有効にしてはいけません。SQSがたまる原因が同時実行不足ではなく下流（例えばRDS）の飽和なら、ポーラーを増やすほどスロットルと費用が増えます。まず`ConcurrentExecutions`・`Throttles`・関数の`Duration`を見て、アカウント枠・予約同時実行・下流のどれがボトルネックかを確かめます。

### 4.4 部分バッチ失敗応答 ReportBatchItemFailures

既定の動作は、バッチの中で1件だけ失敗しても**成功したメッセージまで全部**可視性タイムアウトの後に再び見えることです。部分バッチ応答を有効にすると、失敗したメッセージだけを再表示します。イベントソースマッピングに`FunctionResponseTypes: ["ReportBatchItemFailures"]`を指定し、関数は失敗したメッセージIDを`batchItemFailures`の`itemIdentifier`として返します。

```json
{
  "batchItemFailures": [
    { "itemIdentifier": "id2" },
    { "itemIdentifier": "id4" }
  ]
}
```

5件のメッセージ（id1〜id5）のうちid1・id3・id5を処理したなら、上のとおりid2・id4だけを返します。Lambdaはこの2件を可視性タイムアウト後に再び見えるようにします。見落としやすいルールです。

- 関数が`batchItemFailures`を**返す**と、Lambdaはバックオフを適用しません。失敗が一定量あっても処理速度を落とさないので、失敗を返すか例外を投げるかを方針として選びます。例外を投げるかタイムアウトすれば**バッチ全体が失敗**として扱われ、バックオフと同時実行の縮小が起きます。
- **FIFOキュー**では最初の失敗以降の処理を止め、失敗したメッセージと未処理のメッセージを**すべて**`batchItemFailures`に入れて順序を守ります。
- 部分応答を有効にしていない、または応答に失敗がなければ、Lambdaはバッチ全体を成功と見なして削除します。ハンドラが例外を飲み込んで空リストを返すと、メッセージが静かに消えます。
- バッチ全体の失敗を減らすには、レコードごとに`try/catch`を置き、バッチを1つのトランザクションにまとめません。Powertools for AWS LambdaのBatch Processorがこのロジックを代行します。

```java
// 依存関係: com.amazonaws:aws-lambda-java-events, com.amazonaws:aws-lambda-java-core
public class OrderBatchHandler implements RequestHandler<SQSEvent, SQSBatchResponse> {

  @Override
  public SQSBatchResponse handleRequest(SQSEvent event, Context context) {
    List<SQSBatchResponse.BatchItemFailure> failures = new ArrayList<>();
    List<SQSEvent.SQSMessage> records = event.getRecords();
    for (int i = 0; i < records.size(); i++) {
      SQSEvent.SQSMessage message = records.get(i);
      try {
        process(message, context);            // 冪等に処理する
      } catch (Exception e) {
        failures.add(new SQSBatchResponse.BatchItemFailure(message.getMessageId()));
        // FIFOなら残りのメッセージもすべてfailuresに入れてbreak
      }
    }
    return new SQSBatchResponse(failures);
  }
}
```

```mermaid
flowchart TB
  A["SQSバッチ受信<br/>Standard 最大10,000件"] --> B["Lambda呼び出し"]
  B --> C{"バッチの処理結果"}
  C -->|"すべて成功 · 失敗リストが空"| D["バッチを削除"]
  C -->|"ReportBatchItemFailures<br/>失敗itemIdentifierのみ返す"| E["失敗メッセージだけ再表示<br/>バックオフなし"]
  C -->|"例外 · タイムアウト"| F["バッチ全体失敗 + バックオフ<br/>同時実行縮小"]
  E --> G{"maxReceiveCount超過?"}
  F --> G
  G -->|"はい"| H["DLQ · OnFailure送信先"]
  G -->|"いいえ"| A
```

### 4.5 非同期呼び出し — 再試行2回とOnFailure送信先

S3・SNS・EventBridge・Step FunctionsなどがLambdaを呼ぶとき、またはSDKの`InvocationType=Event`で呼ぶときは**非同期呼び出し**です。Lambdaはイベントを内部キューに入れて`202`を返します。処理に失敗したときの既定ポリシーは次のとおりです。

- **関数エラー**（コード例外、タイムアウト）: 既定で**2回再試行**。最初の2回の間は**1分**、2回目と3回目の間は**2分**です。`MaximumRetryAttempts` 0〜2で減らせます。
- **スロットル（429）・システムエラー（500番台）**: イベントをキューに戻し、**最大6時間**まで指数バックオフ（1秒から最大5分）で再試行します。
- イベントの保持上限は`MaximumEventAgeInSeconds` 60〜21,600秒（6時間）です。
- 再試行を使い切るか古くなったイベントは捨てられます。捨てる前に残すには**OnFailure送信先**かDLQを付けます。送信先はLambda関数、標準SQSキュー、標準SNSトピック、EventBridgeバス、そしてOnFailureに限りS3バケットです（SQS FIFO・SNS FIFOは送信先に使えません）。失敗イベントをためるS3バケットのライフサイクルと暗号化は[AWS S3ストレージクラス・Lifecycle設計](/ja/posts/aws-s3-storage-classes-lifecycle-security-optimization/)で扱いました。

```mermaid
flowchart TB
  A["非同期呼び出し Event"] --> B["Lambda内部イベントキュー"]
  B --> C["Invoke 1回目"]
  C -->|"成功"| D["OnSuccess送信先"]
  C -->|"関数エラー"| E["再試行1 · 1分後"]
  E --> F["再試行2 · 2分後"]
  F -->|"失敗"| G["OnFailure送信先 · DLQ"]
  C -.->|"スロットル429 · 500系エラー"| H["最大6時間の指数バックオフ<br/>1秒から5分"]
  H --> C
```

```bash
# 再試行2回を保ちつつ、失敗イベントをSQSのDLQへ送る
aws lambda update-function-event-invoke-config \
  --function-name orders-async \
  --maximum-retry-attempts 2 \
  --maximum-event-age-in-seconds 3600 \
  --destination-config '{"OnFailure":{"Destination":"arn:aws:sqs:ap-northeast-2:123456789012:orders-dlq"}}'
```

非同期呼び出しは内部キューが最終整合的なので、成功した呼び出しも同じイベントを2回受け取ることがあります。またキューが長いとイベントが古くなって捨てられます。だから非同期関数もSQSソースマッピング関数も**冪等性**が前提です。`FunctionResponseTypes`で失敗を絞っても、下流の書き込みが重複すれば部分バッチ応答の意味がありません。冪等性キーの設計は[API冪等性キーの実務設計](/ja/posts/idempotency-key-design/)で扱い、条件付き書き込みでの実装は[DynamoDBシングルテーブル設計](/ja/posts/dynamodb-single-table-design-gsi-transactions-production/)にあります。非同期イベントの同時実行・古さは`AsyncEventAge`・`AsyncEventsDropped`・`DestinationDeliveryFailures`で見ます。

## 5. VPCとRDS Proxy接続プール設計 — Hyperplane ENI、Pinning、タイムアウトのエンベロープ

### 5.1 Hyperplane ENIとVPC接続の遅延ポイント

Lambda関数がVPC内のRDSに付くにはVPC設定が要ります。このときLambdaはENIを直接作らず、**Hyperplane ENI**というマネージド型のネットワークインターフェースを使います。同じサブネット・セキュリティグループの組み合わせを使う関数はENI1つを共有し、ENI1つが**最大65,000接続（ポート）**を処理します。上限を超えるとLambdaがトラフィックと同時実行に合わせてENIを増やします。

VPCで運用上引っかかるのは「コールドスタート」よりENIのライフサイクルです。

- 新しい関数のENIを作っている間、関数は`Pending`のままで呼び出せません。ドキュメントは数分かかることがあると記しています。関数が`Active`になってから呼び出せます。
- 14日間呼び出しがない関数はLambdaがHyperplane ENIを回収し、関数を`Inactive`にします。次の呼び出しは失敗し、ENIを作り直す間`Pending`に留まります。VPC設定を外すとENIの削除に最大20分かかります。
- 実行ロールには`ec2:CreateNetworkInterface`・`DescribeNetworkInterfaces`・`DescribeSubnets`・`DeleteNetworkInterface`・`AssignPrivateIpAddresses`・`UnassignPrivateIpAddresses`が必要です（マネージドポリシー`AWSLambdaVPCAccessExecutionRole`）。この権限は関数コードにもそのまま渡るので、最小権限を守るには`lambda:SourceFunctionArn`条件で関数コードのEC2呼び出しを拒否するポリシーを付けます。最小権限ポリシーの評価は[AWS IAM最小権限の設計](/ja/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)で扱いました。
- VPCに付いた関数は既定でインターネットに出られません。プライベートサブネットでNAT Gatewayを通るか、S3・DynamoDBはGateway Endpoint、それ以外のAWS APIはInterface Endpoint（PrivateLink）を使います。NAT経由のGB単価とS3 Gateway Endpoint無料の差は[AWS VPCネットワーキング設計](/ja/posts/aws-vpc-nat-gateway-privatelink-networking-design/)にまとめました。
- VPC内でLambdaが同時に1,000個に増えると、ENIあたりのポートとサブネットのIPも一緒に使います。RDS Proxyを前段に置く理由の半分はこの同時接続数です。

### 5.2 RDS Proxyの主要パラメータ

Lambdaは実行環境1つが同時に呼び出し1つだけを処理します。同時呼び出しが500個なら最大500個の実行環境ができ、それぞれがDB接続を1つずつ開けばDBの`max_connections`をすぐ超えます。**Amazon RDS Proxy**はその間に入り、クライアント接続を受けて少数のバックエンドDB接続に多重化（multiplexing）するプールです。認証情報はSecrets Managerから読み、TLSとIAM認証に対応し、フェイルオーバー時もアプリケーションの接続を保ちます。Lambdaがプロキシに付くには、関数がプロキシと同じVPCにいる必要があります。

| パラメータ | 既定値 | 範囲 | 実務メモ |
|---|---|---|---|
| `IdleClientTimeout` | 1,800秒（30分） | **1分〜8時間**（1〜28,800秒） | クライアント接続が本当にアイドルのときだけ閉じる |
| `MaxConnectionsPercent` | 100 | 1（MaxIdleConnectionsPercentと1の小さい方）〜100 | DB `max_connections`に対する上限。ピーク使用量の30%の余裕を残す |
| `MaxIdleConnectionsPercent` | `MaxConnectionsPercent`の50%（SQL Serverは5%） | 0〜`MaxConnectionsPercent` | バックエンド接続が5分無活動ならアイドル扱い |
| `ConnectionBorrowTimeout` | 120秒（2分） | 0〜5分 | プールが最大のとき、フェイルオーバー中の待ち時間。**0は非推奨** |
| クライアント接続の最大寿命 | **24時間** | 変更不可 | アプリのプールのmax lifetimeは24時間より短く |
| 初期化クエリ | なし | 複数のSQL文 | 新しいバックエンド接続ごとに実行。セッション設定をここへ移すとピニングが減る |

- **24時間の最大寿命**は変更できない固定上限です。プロキシは30分のアイドルタイムアウトより先に24時間で接続を切ることがあるので、アプリケーション接続プールの最大寿命は24時間より短くします。プロキシは使われていないバックエンド接続も24時間を過ぎてしばらくすると閉じます。
- **`MaxConnectionsPercent`の30%の余裕**は推奨にとどまらず、運用でよくぶつかる要求です。プロキシが複数ノードに接続クォータを配分し内部容量が変わるとき、余裕がないと`DatabaseConnectionsBorrowLatency`が跳ねてクエリ遅延が増えます。複数のプロキシが同じDBを見るときは合計が100%を超えてはいけません。
- **`ConnectionBorrowTimeout`が0**だと、プールに空いている接続がないときすぐエラーを返します。最大容量未満で新しく開ける場合でもそうです。プールが育つ機会を自分で潰すので、0以外の値を使います。
- **事前ウォーミング**: プールは最大まで大きくなっているわけではありません。急増への備えが大事なら`MaxIdleConnectionsPercent`を上げてアイドル接続を残します。
- RDS Proxyはバックエンド接続に定期的にpingを送るので、DB側のアイドルタイマーはプロキシの見方とずれます。DBの`idle_in_transaction_session_timeout`などはプロキシのアイドル処理とは別に見ます。

### 5.3 Pinning — 接続再利用を妨げるもの

RDS Proxyの多重化は、トランザクションが終わるとバックエンド接続を他のクライアントに返す仕組みです。ところがセッション状態を変える構文に出会うと、プロキシはそのクライアント接続を特定のバックエンド接続に**固定（pinning）**します。固定されたセッションは終わるまで同じDB接続を使い、他のセッションはその接続を再利用できません。ほとんどすべての接続が固定されると、プロキシはプールの費用に見合う働きをしません。

| エンジン | ピニングを起こすもの | ピニングしないもの |
|---|---|---|
| **全エンジン** | **16KBを超える文のテキスト** | 16KB以下の文 |
| PostgreSQL | `SET`（明示的トランザクションブロック内の`SET LOCAL`は例外、`set_config(name, value, true)`はピニング）、`PREPARE`・`DEALLOCATE`・`EXECUTE`・`DISCARD`、一時テーブル・シーケンス・ビュー、カーソル宣言、`LISTEN`、モジュールロード、`nextval`・`setval`などのシーケンス関数操作、`pg_advisory_lock`・`pg_try_advisory_lock`、リセットクエリに`DISCARD ALL`を使う接続プール | トランザクションレベルのアドバイザリロック（`pg_advisory_xact_lock`系） |
| MySQL・MariaDB | 一時テーブル、プリペアドステートメント（SQLテキストでもバイナリプロトコルでも）、ユーザー・システム変数の変更（`EXCLUDE_VARIABLE_SETS`ピニングフィルタで一部除外、このフィルタはMySQLのみ）、`GET_LOCK`、`LOCK TABLES`、`ROW_COUNT`・`FOUND_ROWS`（ときどき）、`/*! ... */`実行コメント | `SET LOCAL`、ストアドプロシージャ呼び出し（ただし内部のセッション変更はプロキシから見えない） |
| SQL Server | MARS、分散トランザクション（DTC）、一時テーブル・カーソル・プリペアドステートメント、一部の`SET`文 | 追跡対象の`SET`文（ANSI_NULLSなど） |

運用で最も引っかかるのは3つです。

1. **pgJDBCのサーバー側プリペアドステートメント**: pgJDBCは既定の`prepareThreshold=5`で、同じ文を5回実行するとサーバー側プリペアドステートメントを作ります。PostgreSQLのプロキシは`PREPARE`・`EXECUTE`をピニングとして扱うため、JDBC URLに`prepareThreshold=0`を付けるか`preferQueryMode=simple`に変えるのが定番です。SpringのJPAも同じプールを使うので、この設定1つでピニング率が大きく変わります。
2. **16KBを超える文**: 大量の`INSERT ... VALUES`の束、巨大な`IN`リスト、JSONを含む1文が16KBを超えると、そのセッションが固定されます。バッチインサートは16KB未満に分けます。`reWriteBatchedInserts=true`でも、プロキシが見る文のサイズを確認します。
3. **`DISCARD ALL`リセットクエリ**: PgBouncer流に接続返却時に`DISCARD ALL`を送る接続プールは、PostgreSQLでは解放時点でピニングを起こします。HikariCPは既定で`DISCARD ALL`を送りません。

長時間のセッション状態が本当に必要なら、プロキシのターゲットグループの**初期化クエリ**に`SET`文を入れて、新しいバックエンド接続ごとに1回だけ実行させます。ピニングの頻度はCloudWatchの`DatabaseConnectionsCurrentlySessionPinned`指標で確認します。

### 5.4 livenessチェックとタイムアウトのエンベロープ

`IdleClientTimeout`にはよく誤解があります。公式ドキュメントは、**接続が本当にアイドルでなければ**このタイマーは働かず、`SELECT 1`のような簡単なヘルスチェックやMySQLの`COM_PING`のようなプロトコルpingを送るだけでもアイドルではないと明言しています。アプリケーションの接続プールが自前で行うlivenessチェックはこのタイムアウトを起こして、プロキシが閉じるべき接続を抱え続けさせます。固定されたアイドル接続がDB接続を占有すると、他のクライアントが使えません。

- HikariCPの`keepaliveTime`は一定間隔で接続にpingを送る機能です。RDS Proxyの前では`0`（無効）にするか、プロキシの`IdleClientTimeout`よりずっと短いプールの`idleTimeout`に任せます。
- アプリプールの`idleTimeout`はプロキシの`IdleClientTimeout`より**短く**します。アプリが先に閉じ、プロキシのタイムアウトはバックストップです。
- アプリプールの`maxLifetime`は24時間より短くします。HikariCPは寿命が近い接続は使わない方針があるので、24時間に近づけず20分〜55分くらいにします。
- `ConnectionBorrowTimeout`はアプリが接続を待つ時間より長くします。HikariCPの`connectionTimeout`既定30秒 < プロキシの`ConnectionBorrowTimeout`120秒がこの関係です。アプリが先にタイムアウトして障害を早く知らせ、プロキシはフェイルオーバーのような一時停止を耐えます。

全体の原則は、階層ごとのタイムアウトを**エンベロープ（envelope）**のように揃えることです — 上位（クライアント）設定 ≤ 下位（プロキシ）設定 ≤ その下（DB）設定で、境界ごとに数秒の余裕を置きます。ドキュメントの表現では`client timeout < proxy timeout < database timeout`です。階層ごとのタイムアウトとHikariCP・pgJDBCの詳細は[タイムアウトと接続プールの実務設計](/ja/posts/timeout-and-connection-pool-design/)で扱いました。

| 階層 | 設定 | 例の値 | 関係 |
|---|---|---|---|
| アプリプール借り出し | Hikari `connectionTimeout` | 15秒 | < `ConnectionBorrowTimeout` |
| プロキシ借り出し | `ConnectionBorrowTimeout` | 120秒 | 既定値 |
| アプリプールのアイドル終了 | Hikari `idleTimeout` | 5分 | < `IdleClientTimeout` |
| プロキシのアイドル終了 | `IdleClientTimeout` | 30分 | 既定値、1分〜8時間 |
| アプリプールの最大寿命 | Hikari `maxLifetime` | 20〜55分 | < 24時間 |
| プロキシの最大寿命 | 固定 | 24時間 | 変更不可 |
| Lambda関数タイムアウト | ハンドラ全体 | クエリ予算より大きい | 可視性タイムアウト ≥ 6倍 |

### 5.5 Java 25・Springの構成例

Lambda内でRDS Proxyを使うJava設定の要点は3つです。エンドポイントはRDSインスタンスではなく**プロキシのエンドポイント**を使います。プールサイズは実行環境1つが同時呼び出し1つという前提で**小さく**（2〜4）します — 接続総数は実行環境数 × プールサイズですが、プロキシが多重化するので借り出しがボトルネックでない限りプールを大きくする必要はありません。そしてプリペアドステートメントのピニングを避けるJDBCオプション（`prepareThreshold=0`）を入れます。

```java
@Configuration
class RdsProxyDataSourceConfig {

  @Bean
  DataSource dataSource() {
    HikariConfig config = new HikariConfig();
    // RDSインスタンスではなくRDS Proxyのエンドポイント
    config.setJdbcUrl("jdbc:postgresql://orders-proxy.proxy-abcd1234.ap-northeast-2.rds.amazonaws.com:5432/orders"
        + "?prepareThreshold=0");            // サーバー側プリペアドステートメントを作らない（ピニング防止）
    config.setUsername("lambda_orders");      // 認証情報はSecrets Manager・IAM認証と併せて運用
    config.setMaximumPoolSize(2);            // 実行環境1つ = 同時呼び出し1つ
    config.setConnectionTimeout(15_000);     // ConnectionBorrowTimeout（120秒）より短く
    config.setIdleTimeout(300_000);          // IdleClientTimeout（30分）より短く
    config.setMaxLifetime(1_200_000);        // プロキシの強制終了24時間よりずっと短く
    config.setKeepaliveTime(0);              // SELECT 1のlivenessがアイドルタイマーを起こさないように
    return new HikariDataSource(config);
  }
}
```

IAM認証を使う場合は接続のたびに15分で期限切れになるIAM認証トークンを生成します。トークンが切れた後も、既存の接続が固定（pinned）されていなければ再認証は正常に動きます。静的パスワードが負担なら、RDS ProxyのIAM認証と`DefaultAuthScheme=IAM_AUTH`（プロキシからDBまでIAM認証）の組み合わせを検討します。

## 6. コスト・モニタリング・トラブルシューティング、チェックリスト12項目

### 6.1 料金の比較

| 項目（us-east-1、2026-12） | 単価 | メモ |
|---|---|---|
| リクエスト | $0.20 / 100万 | x86・Armとも同じ。スロットルされたリクエストは課金されない |
| Duration x86 | $0.0000166667 / GB秒 | 月600億GB秒までの最初の段階 |
| Duration arm64 | $0.0000133334 / GB秒 | x86より20%安い |
| Provisioned Concurrency | $0.0000041667 / GB秒（x86）· $0.0000033334（Arm） | 有効時間ぶん、5分切り上げ、無料枠なし |
| PC有効中の実行 | $0.0000097222 / GB秒（x86）· $0.0000077778（Arm） | リクエスト料金は別 |
| SnapStartキャッシュ（Python・.NET） | $0.0000015046 / GB秒 | 最低3時間。**Javaマネージドランタイムは無料** |
| SnapStart復元（Python・.NET） | $0.0001397998 / GB | 復元1回あたり |
| Managed Instances | リクエスト $0.20/100万 + EC2料金 + 管理手数料15%（GPU 9.75%） | リクエストごとのDuration課金なし |
| 一時ストレージ | 512MB無料、超過分 $0.0000000309/GB秒 | 512MB〜10,240MB |
| SQSプロビジョニングモード | EPU（イベントポーラー）料金が別途 | ポーラーごとにSQSポーリングAPI料金も |

請求を膨らませる罠は5つです。1つ目、**Init時間もDurationとして課金**されます — メモリを増やしたJava関数のコールドスタートは1回あたり数百ms〜数秒がそのまま請求されます。2つ目、**Provisioned Concurrencyは有効な時間すべて**を課金するので、スケジュールを止めなければ夜間も費用が出ます。3つ目、Python・.NETの**SnapStartバージョンを消さないと**キャッシュ料金が出続けます。4つ目、**メモリをCPU代わりに上げる**だけではI/O待ちの関数は損です。5つ目、VPC内のNAT経由トラフィックとCloudWatch Logsの保存料金はLambdaの料金表の外で積み上がります。

### 6.2 監視する指標

| 領域 | 指標 | 見方 |
|---|---|---|
| コールドスタート | `INIT_REPORT`のInit Duration、`RESTORE_REPORT` | `Duration`にコールドスタート時間は含まれないので、ログのInit Durationと`Duration` p99を合わせて見る |
| 同時実行 | `ConcurrentExecutions`、`Throttles`、`UnreservedConcurrentExecutions`、`ClaimedAccountConcurrency` | `Throttles`が0でなければ予約同時実行・アカウント枠・下流のどれが原因か確認 |
| プロビジョニング | `ProvisionedConcurrentExecutions`、`ProvisionedConcurrencyUtilization`、`ProvisionedConcurrencySpilloverInvocations` | 利用率が低ければ過剰、スピルオーバーがあれば不足 |
| 非同期 | `AsyncEventsReceived`、`AsyncEventAge`、`AsyncEventsDropped`、`DestinationDeliveryFailures` | イベントの古さが積み上がれば再試行・スロットルを確認 |
| SQS ESM | `ProvisionedPollers`、キューのおおよその可視メッセージ数、`Errors` | プロビジョニングモードでポーラーが最大に張り付いていれば拡張上限 |
| Managed Instances | `Throttles`と`CPUThrottles`・`MemoryThrottles`・`DiskThrottles`・`ConcurrencyThrottles` | スロットルの原因がどの資源かを補助指標で切り分ける |
| RDS Proxy | `DatabaseConnections`、`MaxDatabaseConnectionsAllowed`、`DatabaseConnectionsBorrowLatency`、`DatabaseConnectionsCurrentlySessionPinned`、`ClientConnections` | ピニング数が`DatabaseConnections`に近ければ5.3節の原因を確認 |

### 6.3 症状別トラブルシューティング

| 症状 | よくある原因 | 確認・対処 |
|---|---|---|
| 断続的なp99の急上昇 | コールドスタート（Init・JVM・Spring） | ログの`INIT_REPORT`のInit Durationを確認。Java 25 + SnapStart、またはPC・Managed Instancesを検討 |
| 同期呼び出しが429続き | アカウントの同時実行1,000の枯渇、予約同時実行不足 | `Throttles`・`ClaimedAccountConcurrency`を確認。上限増加か予約同時実行の再配分 |
| SQSがたまっても同時実行が増えない | 標準モード上限1,250、`MaximumConcurrency`上限 | 最大同時実行・予約同時実行を確認、必要ならプロビジョニングモード |
| 同じメッセージが繰り返し処理される | 可視性タイムアウト < 6×関数タイムアウト、部分バッチ未設定、非同期再試行 | 可視性タイムアウト・`ReportBatchItemFailures`・冪等性を確認 |
| DB接続が足りない | 実行環境数 × アプリプールサイズ > `max_connections` | RDS Proxyを前段に置き、`MaxConnectionsPercent`の30%余裕を確認 |
| プロキシの借り出し遅延が増加 | ピニング、`MaxIdleConnectionsPercent`が低い、`ConnectionBorrowTimeout`が0 | `DatabaseConnectionsCurrentlySessionPinned`・`DatabaseConnectionsBorrowLatency`を確認 |
| アイドル接続が切れない | `SELECT 1`・keepalive・`COM_PING`がタイマーを起こす | プールのkeepaliveを切る、アプリ`idleTimeout` < `IdleClientTimeout` |
| VPC関数の初回呼び出しが失敗 | ENIの`Pending`・14日アイドルで`Inactive` | 関数の状態を確認し、呼び出しで起こして再試行 |
| `SnapStartTimeoutException` | Restoreの10秒超過 | `afterRestore`フックを軽く、接続は遅延初期化 |
| SnapStart後に一意の値が重複 | Initで作ったUUID・乱数シード・シークレット・接続 | CSPRNG・`afterRestore`で再生成・スキャナ |
| 管理手数料だけ予想より高い | EC2割引はコンピュートにだけ適用 | 管理手数料はオンデマンド価格の15%で計算 |
| 非同期イベントが消える | 再試行・年齢の超過後に送信先なし | OnFailure送信先・DLQ、`AsyncEventsDropped`のアラーム |

### 6.4 実務チェックリスト12項目

1. 関数のメモリとvCPUの関係（1,769MB = 1 vCPU）を把握し、CPU・I/Oのボトルネックに合わせてメモリを決めた。
2. arm64互換性を確認し、可能な関数はarm64で20%安いDuration単価を使う。
3. コールドスタートp99を`INIT_REPORT`・Init Durationで測り、SnapStart・Provisioned Concurrency・Managed Instancesのどれかを負荷特性に合わせて選んだ。
4. Java 25マネージドランタイムではカスタムAOT cacheを使わず、`AWS_LAMBDA_JAVA_TOOL_OPTIONS`を使うなら既定オプションを自分で書き直す。
5. SnapStartを有効にしたなら公開バージョン・エイリアスに付け、`$LATEST`やProvisioned Concurrencyと混ぜていない。
6. SnapStartのUniqueness（乱数・UUID・シークレット・DB接続）を点検し、`beforeCheckpoint`・`afterRestore`に強い参照で登録した。
7. Reserved concurrencyとアカウント枠、SQS `MaximumConcurrency`の合計関係を計算した（合計 ≤ 予約同時実行）。
8. SQSの可視性タイムアウト ≥ 6 × 関数タイムアウト（+ バッチウィンドウ）、`maxReceiveCount` ≥ 5にした。
9. `ReportBatchItemFailures`を有効にし、失敗項目だけを返し、FIFOは最初の失敗から残り項目まで返す。
10. 非同期呼び出しにOnFailure送信先・DLQと冪等性処理を付け、再試行回数・保持時間を業務SLAに合わせた。
11. RDS Proxyの前では`prepareThreshold=0`、16KB未満の文、初期化クエリでピニングを減らし、アプリプールのmaxLifetime < 24時間・keepalive無効に合わせた。
12. タイムアウトをエンベロープのように揃えた — Hikari connectionTimeout < ConnectionBorrowTimeout、Hikari idleTimeout < IdleClientTimeout、クライアント < プロキシ < DB。

### 6.5 まとめ

Lambdaの運用問題はほとんどが「関数コードの外」で起きます。実行環境がどう作られ、凍って消えるのか、その環境がいくつまで増えてDBに接続をいくつ開くのか、そしてその接続がプロキシでいつ固定されるのかを押さえれば、ほとんどの罠は予測できる数字になります。Java 25のAOT cacheとSnapStart、SQSプロビジョニングモード、Managed Instancesはどれも「コールドスタートと同時実行の上限をお金に変える」選択肢で、RDS Proxyはその同時実行をDBが背負える分に押さえる装置です。今日すぐ見るものは3つです — `INIT_REPORT`のInit Duration、`Throttles`と`ConcurrentExecutions`、そして`DatabaseConnectionsCurrentlySessionPinned`です。
