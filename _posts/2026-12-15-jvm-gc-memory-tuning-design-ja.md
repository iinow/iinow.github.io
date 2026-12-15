---
layout: post
title: "JVMメモリとGCの実務チューニング：JDK25基準のG1GC対世代別ZGC、NMT、JFR解析まで"
summary: "ヒープ使用率は60%なのにPodがExit 137で落ちる。RSSを作るヒープ外メモリと4種のOOMの見分け、JDK 25のCompact Object Headers、G1GC・ZGCのチューニング、GCログ・NMT・JFRによる診断まで整理します。"
image: /img/og/jvm-gc-memory-tuning-design-ja.png
image_alt: "JVMメモリとGCの実務チューニング：JDK25基準のG1GC対世代別ZGC、NMT、JFR解析まで"
category: 開発
lang: ja
ref: jvm-gc-memory-tuning-design
permalink: /ja/posts/jvm-gc-memory-tuning-design/
---

<dl class="facts">
  <div><dt>JDK 25</dt><dd>LTS</dd></div>
  <div><dt>ヘッダ</dt><dd>64<small>ビット</small></dd></div>
  <div><dt>G1</dt><dd>200<small>ms</small></dd></div>
  <div><dt>ZGC</dt><dd>1<small>ms</small></dd></div>
</dl>

## 「ヒープは60%なのにPodが落ちました」

メモリlimitが2GiBのPodが、1日に2回`Exit 137`で落ちていました。奇妙だったのはヒープです。`jcmd GC.heap_info`で見たヒープ使用率は60%を超えたことがなく、GCログにも`Pause Full`の行は1つもありませんでした。ヒープは健全なのに、コンテナだけが死んでいました。

原因は3つでした。

1. **ヒープ外のメモリ** — 動的プロキシとCGLIBのクラスが増えて`Metaspace`が120MBまで育ち、コネクションプールとTomcatのスレッド300本がそれぞれ1MiBのスタックを予約し、画像処理用の`ByteBuffer.allocateDirect`キャッシュが`MaxDirectMemorySize`(未設定なので最大ヒープと同じ)まで自由に伸びていました。
2. **噛み合わないヒープ比率** — `-XX:MaxRAMPercentage=50`でヒープだけに1GiBを割り当て、残りの1GiBがヒープ外とページキャッシュまで受け持つ想定になっていました。
3. **読み違えた終了コード** — `Exit 137`を「ヒープのOOM」と解釈していました。実際はカーネルのcgroup OOM killerが送った`SIGKILL`で、JVMは`OutOfMemoryError`もヒープダンプも残せません。

JVMのメモリは「ヒープをいくつにするか」の話ではなく、**ヒープの外で何が育っているかを数える話**です。そのため、この記事はチューニングより診断を先に置きます。

1. **JDK 25でメモリ・GCの何が変わったか**（1章）
2. **JVMメモリの全体像 — RSSはヒープではない**（2章）
3. **G1GCの実務チューニング — 既定値と、触ってはいけない箇所**（3章）
4. **世代別ZGC — いつ乗り換え、ヒープをどれだけ与えるか**（4章）
5. **4種のOOMとExit 137の見分け方**（5章）
6. **診断3種：統合GCログ、NMT、JDK 25のJFR**（6章）
7. **運用チェックリスト**（7章）

## 1. JDK 25でメモリ・GCの何が変わったか

JDK 25は2025年9月16日に登場したLTSです。このバージョンには、メモリ運用に直接触れる変更が3つの束で入っています。

### 1.1 ZGCのモードは1つだけになった（JEP 490）

JDK 24でZGCの**非世代(non-generational)モードが削除**されました。もう`-XX:+UseZGC`だけで世代別ZGCが起動します。

| 起動オプション | 実際の動作 |
|---|---|
| `-XX:+UseZGC` | 世代別ZGC |
| `-XX:+UseZGC -XX:+ZGenerational` | 世代別ZGC + obsolete警告 |
| `-XX:+UseZGC -XX:-ZGenerational` | 世代別ZGC + obsolete警告 |

`ZGenerational`はobsoleteオプションで、警告を出すだけで無視されます。そして予告どおり、将来のリリースでは**認識すらされずJVMが起動しなく**なります。古いスクリプト・Helmチャート・Dockerfileにこのフラグが残っているなら、いま消してください。警告はログに埋もれ、期限が来た日に突然起動が失敗します。

### 1.2 Compact Object Headersが製品機能になった（JEP 519）

JDK 24では実験機能だった**Compact Object Headers**が、JDK 25で正式な製品オプションになりました。`-XX:+UnlockExperimentalVMOptions`なしで`-XX:+UseCompactObjectHeaders`を指定できます。既定値は依然としてオフです。

何が変わるのか。64ビットJVMのオブジェクトヘッダは本来**mark word 8バイト + クラスポインタ4バイト = 96ビット(12バイト)** です。これを**64ビット(8バイト)** に縮めます。クラスポインタがmark wordの中に入り、mark wordはクラスポインタ22ビットとidentity hash 31ビットを同居させます。Project Valhalla用に4ビットを空けてあります。

JEP 519が引用する測定値は次のとおりです。

- SPECjbb2015で**ヒープ22%削減、CPU時間8%削減**
- 別設定のSPECjbb2015で**GC回数15%減**(G1・Parallelとも)
- 並列JSONパーサのベンチマークで**実行時間10%削減**

オブジェクトが小さくなればヒープが減り、ヒープが減ればGCも回数が減り、キャッシュの局所性も良くなります。ただし**すべてのオブジェクトが8バイトずつ縮むわけではありません。** オブジェクトは8バイト境界に整列されるので、もともと4バイトのパディングがあったオブジェクトだけが実測で8バイト縮み、`int`1つのオブジェクトは変わりません。`HashMap.Node`(32→24バイト)、`Long`(24→16バイト)、`byte[12]`(32→24バイト)のようなよくある形は恩恵を受けます。

有効にするときは3点を確認してください。

```bash
# 1) 本当に有効か
java -XX:+UseCompactObjectHeaders -XX:+PrintFlagsFinal -version | grep UseCompactObjectHeaders

# 2) CDSアーカイブが対応しているか（JDKイメージには classes_coh.jsa が入っています）
java -XX:+UseCompactObjectHeaders -Xlog:cds -version | grep -i coh
```

3. **`-XX:-UseCompressedClassPointers`と併用しないこと。** この機能はcompressed class pointersを前提にしています。両方指定すると、JVMは**警告を2行出すだけで機能を静かに無効化し、終了コード0で正常起動します。** (`UseCompressedClassPointers`自体もJDK 25ではdeprecated警告が付きます。) `-Xmx`を大きく取ってcompressed oopsが無効になるのは構いませんが、クラスポインタを切る組み合わせは別です。

`jlink`で作ったカスタムランタイムイメージを使うなら、CDSアーカイブを自分で作る必要があります。JDKイメージに入っている`classes_coh.jsa`は、カスタムイメージには存在しないからです。

```bash
jlink --add-modules java.base,java.logging --output /opt/jre
/opt/jre/bin/java -XX:+UseCompactObjectHeaders -Xshare:dump   # classes_coh.jsa を生成
```

以前扱ったAOTキャッシュ([Spring BootのDockerイメージ最適化](/ja/posts/spring-boot-docker-image-optimization/))も同種の罠を持っています。AOTキャッシュは、作成時のフラグの組み合わせ(圧縮oops・圧縮クラスポインタ・compact headers)が実行時と違うと拒否されます。イメージ内でトレーニング実行をしてキャッシュを作ったなら、その実行と本番起動のフラグを**1文字も違わないように**揃えてください。

さらに次の回が予約されています。**JEP 534(Compact Object Headers by Default)はJDK 27でこれを既定にします。** そのときは逆に`-XX:-UseCompactObjectHeaders`で切ることになります。JDKを上げるたびに`-XX:+PrintFlagsFinal`で「知っていた既定値がそのままか」を確かめる習慣が要る理由です。

### 1.3 JFRが3方向に良くなった（JEP 518・509・520）

JDK 25のJFRには、GCとメモリの診断にそのまま使える変更が3つあります。

- **JEP 518 — Cooperative Sampling。** 従来の実行サンプラは、safepointでない地点でスタックを非同期に読み取っていました。速い代わりにヒューリスティックが外れるとJVMが落ち得ました。いまはサンプラが対象スレッドのPCとSPだけを記録してキューに入れ、**次のsafepointに到達した時点**でスタックを復元します。safepoint biasは補正し、ネイティブコード実行中は従来方式を維持します。ZGCのように同時処理の多いヒープでも、プロファイリングが安全になったということです。
- **JEP 509 — CPU-Time Profiling(実験、Linux)。** カーネルのCPUタイマーを使い、**CPUサイクル基準**でサンプリングします。新しい`jdk.CPUTimeSample`イベントが生まれ、ネイティブコードで消費したCPUも呼び出したJavaメソッドに帰属します。`@Experimental`ですが、**他の実験機能と違い`-XX:+UnlockExperimentalVMOptions`は不要です。** 既定のthrottleは`500/s`、JDKの`profile.jfc`では`10ms`です。サンプルを取りこぼすと`jdk.CPUTimeSamplesLost`がその数を教えてくれます。
- **JEP 520 — Method Timing & Tracing。** `jdk.MethodTiming`・`jdk.MethodTrace`の2イベントで、**特定メソッドの呼び出し回数・平均時間・スタック**をバイトコード計測で測ります。ソース修正もエージェント導入も不要です。フィルタは`java.util.HashMap::resize`のように書き、`::<clinit>`(全クラスの静的初期化)、`com.example.OrderService`(クラス全体)、`@jakarta.ws.rs.GET`(アノテーション)も使えます。

## 2. JVMメモリの全体像 — RSSはヒープではない

コンテナが見ている値は`container_memory_working_set_bytes`(または`memory.current`)で、これは**プロセスのRSS**に近いものです。JVMが実際に使うメモリは次のように分かれます。

| 領域 | 中身 | 既定値 / 制御 |
|---|---|---|
| Heap | オブジェクト | 物理メモリの1/4(`-XX:MaxRAMPercentage=25`)、`-Xmx` |
| Metaspace | クラスメタデータ | **上限なし**(`-XX:MaxMetaspaceSize`未設定時) |
| Compressed class space | クラスポインタが指す空間 | 1GiB予約(`-XX:CompressedClassSpaceSize`) |
| Code cache | JITコンパイル済みコード | 240MiB(`-XX:ReservedCodeCacheSize`) |
| Direct memory | `ByteBuffer.allocateDirect`、NIO | **最大ヒープと同じ**(`-XX:MaxDirectMemorySize`未設定時) |
| Thread stack | スレッドごとのスタック | 1MiB(`-Xss`、Linux/x64)、**AArch64は2MiB** |
| GC構造 | remembered set、marking bitmapなど | ヒープサイズに比例 |
| JVM内部 | malloc/arena、シンボル、attach listener | `-XX:NativeMemoryTracking`で確認 |

```mermaid
flowchart LR
  A["コンテナlimit<br/>memory.max"] --> B["プロセスRSS<br/>working set"]
  B --> C["Heap<br/>-Xmx"]
  B --> D["Metaspace<br/>既定は無制限"]
  B --> E["Code cache<br/>240MiB"]
  B --> F["Direct<br/>既定は-Xmxと同じ"]
  B --> G["Thread stack<br/>1MiB x N"]
  B --> H["GC構造 +<br/>JVM内部"]
  C --> I["8バイト整列<br/>ヘッダ12→8"]
  D --> J["クラスローダ漏れ<br/>動的プロキシ"]
  G --> K["AArch64は2MiB<br/>300スレッド=600MiB"]
```

実務で覚えておくべきことは3つです。

1つ目、**ヒープの外にも数百MBが住んでいます。** Spring BootのサービスでMetaspaceが100〜150MB、code cacheが50〜100MB、スレッドスタック(200本×1MiB=200MB)、direct buffer、GC構造を足すと300〜500MBは普通に出ます。2GiB limitに`MaxRAMPercentage=50`なら、ヒープ1GiB+ヒープ外400MBで既に1.4GiB、そこに瞬間的な割り当てとページキャッシュが重なれば137です。

2つ目、**Metaspaceは既定で無制限**です。クラスローダを作り続けるコード(リクエストごとのプロキシ生成、リロード、スクリプトエンジン)があると、ヒープは健全なままRSSだけが右上がりになります。`-XX:MaxMetaspaceSize`を設定すれば、問題がOOMとして表面化し、原因を追いやすくなります。

3つ目、**ARMではスレッドスタックが2倍**です。GravitonやAmpereのようなAArch64ノードでは`-Xss`の既定が2MiBです。同じスレッド数でもスタックだけで2倍確保します。仮想スレッドを使えばこの項目は大きく減ります([Spring Boot 4の仮想スレッド](/ja/posts/spring-boot-4-virtual-threads/))。

## 3. G1GCの実務チューニング

G1はJDK 9から既定のコレクタです。サーバクラスのマシン(プロセッサ2つ以上、物理メモリ1792MB以上)なら、設定なしでG1が起動します。

### 3.1 まず既定値を覚える

JDK 25のドキュメントにあるG1のチューニング既定値です。チューニングとは、この値から「何をなぜ変えるか」を決める作業です。

| オプション | 既定値 | 意味 |
|---|---|---|
| `-XX:MaxGCPauseMillis` | 200 | 目標とする最大停止時間 |
| `-XX:+G1UseAdaptiveIHOP` | on | 観測からIHOPを自動調整 |
| `-XX:InitiatingHeapOccupancyPercent` | 45 | 観測が貯まる前のmark開始しきい値 |
| `-XX:G1HeapRegionSize` | ergonomic | 約2048リージョン、最大32MB、指定は1〜512MB(2の累乗) |
| `-XX:G1NewSizePercent` / `-XX:G1MaxNewSizePercent` | 5 / 60 | Youngサイズの範囲(現在のヒープ比) |
| `-XX:G1HeapWastePercent` | 5 | 回収を打ち切るまでに許容する未回収領域 |
| `-XX:G1MixedGCCountTarget` | 8 | Space-Reclamation段階を何回のGCに分けるか |
| `-XX:G1MixedGCLiveThresholdPercent` | 85 | これよりliveが多いOldリージョンはMixed対象外 |
| `-XX:GCTimeRatio` | 12 | GC時間の目標 1/(1+12) ≈ 8% |

`GCTimeRatio=12`は「GCに8%まで使う」という意味で、この目標を守れないとG1はヒープを増やします。OpenJDKではG1のヒープリサイズ方針の修正とともに、この既定値を24へ上げる変更(JDK-8247843)が統合されています。新しいJDKへ上げるときは`-XX:+PrintFlagsFinal`で確認してください。知らないうちに変わり得る既定値が1つ増えました。

### 3.2 `MaxGCPauseMillis`は無料ではない

200msを50msに下げるとp99は良く見えますが、G1は目標に合わせてYoungを小さく取り、その分**GCを頻繁に**行います。スループットが落ち、CPU使用率が上がります。実務の順序はこうです。

1. まず**p99レイテンシとGCログの実際のpause**を見る。目標200msで実測pauseが15〜30msなら、すでに十分です。
2. pauseが目標を超えるなら、目標を下げる前に**ヒープが足りていないか**(`Pause Full`、`Evacuation Failure`)を見る。
3. 本当にtail latencyが問題のサービスなら、G1のpauseを削るのではなく**ZGCへの移行**を検討する(4章)。

### 3.3 Youngサイズを固定するとpause制御が切れる

最もよくある間違いです。JDK 25のドキュメントはこう明記しています。

> `-XX:NewSize`と`-XX:MaxNewSize`の**片方だけを指定しても**Youngサイズはその値に固定され、**これがpause time制御を無効にする。**

`-Xmn`(=`-XX:NewSize`)や`-XX:NewRatio`でYoungを固定すると、G1は目標pauseを守る手段を失います。「Youngが増えたり減ったりするので固定した」という理由で`-Xmn`を入れる例が多いのですが、その瞬間G1は固定サイズで回るコレクタになります。Youngサイズは`G1NewSizePercent`/`G1MaxNewSizePercent`の**範囲**でのみ扱ってください。

### 3.4 リージョンサイズとHumongousオブジェクト

G1はヒープを同じサイズのリージョンに分割します。既定ではヒープを約2048個に割る大きさで、上限は32MBです。ここで重要な規則が1つ。

**リージョンサイズの半分以上のオブジェクトはHumongousとしてOldへ直接確保され、原則として移動されません。**

ヒープ8GiBならリージョンは4MiB、つまり**2MiB以上の配列はすべてHumongous**です。3MBの`byte[]`を毎秒何百個も作るサービスなら、OldにHumongousリージョンが溜まり続け、G1はそれらを移動せずlivenessだけを確認します。断片化が進み、Full GCの確率が上がります。

対処は2つです。

- **オブジェクトを小さくする** — 大きなレスポンスはストリーミングする、チャンクに分ける、`ArrayList`の再割り当てを避けてサイズを先に確保する。
- **リージョンを大きくする** — `-XX:G1HeapRegionSize=16m`ならHumongousのしきい値が8MiBに上がり、3MBの配列は通常オブジェクトになります。代わりにリージョン数が減って並列収集の単位が粗くなり、リージョン内の無駄(断片)が増えることがあります。

### 3.5 Mixed GCが回らないとOldが溜まる

G1はYoung-Only段階とSpace-Reclamation段階を交互に進めます。Oldの占有がIHOPを超えるとconcurrent markingが始まり、その結果のMixed GCがOldリージョンも回収します。ここで回収されないリージョンが積み上がれば、最後はFull GCです。

- `G1MixedGCLiveThresholdPercent=85` — liveが85%を超えるOldリージョンは候補から外れます。キャッシュのように「ほぼ全部生きている」Oldが多いなら、この値を少し上げて回収範囲を広げられますが、pauseは長くなります。
- `G1HeapWastePercent=5` — 回収しても5%未満しか得られないなら、G1はSpace-Reclamationを早めに切り上げます。
- `G1MixedGCCountTarget=8` — 候補リージョンを8回のGCに分けて処理します。値を増やすと1回のpauseは短く、段階は長くなります。

Adaptive IHOPを切り、`InitiatingHeapOccupancyPercent`を固定するのは**割り当て率が大きく変動するワークロード**での選択です。観測が追いつかずmarkingが遅れて始まると、その間にOldが埋まって`Evacuation Failure`が起きます。

### 3.6 ログにこの行が出たら別の問題です

```
[9.740s][info][gc] GC(26) Pause Young (Normal) (G1 Evacuation Pause)
  (Evacuation Failure: Allocation/Pinned) 2159M->402M(3000M) 6.108ms
```

`Evacuation Failure`は**生きているオブジェクトを移す先がなかった**という意味です。後ろに付く原因は2つ。

- `Allocation` — 移動先の空間不足。ヒープが小さいか、割り当てが回収を上回っています。
- `Pinned` — `GetPrimitiveArrayCritical`のようなJNI呼び出しでオブジェクトが固定され、移動できませんでした(JEP 423のリージョン固定)。圧縮・画像・暗号化のようなJNIライブラリがあると出ます。

Evacuation Failureが続くと、G1はやがてFull GC(全体の圧縮)を予約します。数秒かかることがあり、その間サービスは止まります。応急処置はヒープの拡大と、断片化の原因(Humongous・Pinned)の除去です。

## 4. 世代別ZGC — いつ乗り換え、ヒープをどれだけ与えるか

### 4.1 何を保証するか

ZGCは**アプリケーションスレッドを1ミリ秒を超えて停止しません。** 停止時間はヒープサイズと無関係で、数百MBから16TBまで同じ特性を保ちます。JDK 24からは世代別のみになり、YoungとOldを分けて扱うため、以前の非世代ZGCよりスループットが良くなりました。

### 4.2 最も重要なノブは`-Xmx`だけ

ZGCは**同時収集**です。GCが動いている間もアプリケーションはオブジェクトを作り続けます。したがってヒープには2つが同時に入る必要があります。

- **live set** — 回収されずに生き残るオブジェクト
- **割り当てのヘッドルーム** — GCが動く間に新しく作られるオブジェクト

この余裕がないと、アプリケーションスレッドはメモリが空くまで待ちます。これが**Allocation Stall**で、ZGCで唯一「長い停止」に見える現象です。ドキュメントの言い方も「与えられるだけ与えた方が良い、ただし浪費は避けたい」です。経験則としては**live setの2〜3倍**を`-Xmx`に取り、stallが見えたら増やします。

### 4.3 普段のメモリは`SoftMaxHeapSize`で下げる

ヒープを潤沢に与えると、暇な時間はメモリを遊ばせることになります。そこで使うのがsoft limitです。

```bash
# 普段は4GiBまで、stallの危険があれば5GiBまで使う
java -XX:+UseZGC -Xmx5g -XX:SoftMaxHeapSize=4g -jar app.jar
```

ZGCは4GiBを目標にヒープを増やそうとしませんが、4GiBに収めるとアプリケーションが止まりそうなら5GiBまで使います。つまり**上限は安全装置として残し、普段のfootprintだけを下げる**方式です。

### 4.4 Uncommitとレイテンシ

ZGCは既定で**使わないメモリをOSに返します**(`-XX:+ZUncommit`)。返すまでの待ち時間`-XX:ZUncommitDelay`の既定は**300秒**です。

注意点が2つ。

- `-Xms`と`-Xmx`を同じにすると、uncommitは**暗黙に無効**になります(最小ヒープ以下には縮められないため)。
- commit/uncommitのたびにレイテンシが生じることがあります。**極低レイテンシが目的なら**`-Xms=-Xmx`に`-XX:+AlwaysPreTouch`を付け、起動時に全部ページインしてuncommitを諦める方が有利です。

JITのコードキャッシュと同じで、ZGCの「メモリを返す機能」もfootprintとレイテンシの取引です。

### 4.5 G1とZGC、どちらを選ぶか

| 状況 | G1GC | 世代別ZGC |
|---|---|---|
| p99・p999のtail latency | pauseが10〜200msで変動 | **1ms未満、ヒープサイズ無関係** |
| スループット(同じCPU) | **やや高い** | 同時収集スレッドがCPUを分け合う |
| メモリ効率 | **小さいヒープに有利** | live set+ヘッドルームが必要 |
| ヒープサイズ | 数十GBまで無難 | 数百MB〜16TB |
| 高い割り当て率(毎秒GB) | Full GCの危険 | ヘッドルームがあれば耐える |
| チューニング難度 | オプションが多く絡み合う | **`-Xmx`でほぼ解決** |
| 代表的な選択 | バッチ、中小規模API、メモリの厳しいPod | 決済・検索・ゲームサーバ、大規模ヒープ |

```mermaid
flowchart LR
  A["サービスの特性"] --> B{"p99目標は<br/>10ms未満か"}
  B -->|"いいえ"| C["G1GCのまま<br/>pause 200ms既定"]
  B -->|"はい"| D{"ヒープは<br/>4GiB以上か"}
  D -->|"いいえ"| E["まずG1を調整<br/>50〜100msを試す"]
  D -->|"はい"| F["世代別ZGC<br/>-XX:+UseZGC"]
  F --> G["-Xmx = live set x 2〜3<br/>SoftMaxHeapSizeで普段を節約"]
  G --> H{"Allocation Stall<br/>がログに出るか"}
  H -->|"はい"| I["-Xmxを拡大<br/>ZUncommitDelayを調整"]
  H -->|"いいえ"| J["Xms=Xmx +<br/>AlwaysPreTouchを検討"]
```

移行は一度に済ませないでください。同じトラフィックを両方のGCで30分ずつ流し、**p99・p999・スループット・RSS・CPU**を比べるのが最も確実です。ZGCはCPUを多く使うので、CPU limitの厳しいPodではスループットが落ちることがあります。ヒープを増やせるか、CPUに余裕があるかが実際の決め手です。

## 5. 4種のOOMとExit 137の見分け方

`OutOfMemoryError`は1つではありません。メッセージが原因を教え、対処はまったく違います。

| メッセージ | 何が枯渇したか | 確認 | 対処 |
|---|---|---|---|
| `Java heap space` | ヒープ | `GC.heap_info`、ヒープダンプ、GCログ | ヒープ拡大・リーク除去・`MaxRAMPercentage`見直し |
| `Metaspace` | クラスメタデータ | NMT `Class`、ロード済みクラス数の推移 | クラスローダ漏れの修正、`MaxMetaspaceSize`設定 |
| `Compressed class space` | クラスポインタ空間(1GiB予約) | NMT `Class`のclass space | `CompressedClassSpaceSize`調整、クラス爆発の原因除去 |
| `Direct buffer memory` | NIO direct buffer | `BufferPoolMXBean`(`java.nio:type=BufferPool,name=direct`) | `MaxDirectMemorySize`を明示、バッファ再利用 |
| `unable to create native thread` | スレッド/プロセス上限 | スレッドダンプ、`pids.max`、`ulimit -u` | プールの上限、プール共有、スタック縮小 |
| (メッセージなし) `Exit 137` | **cgroupメモリ** | `memory.events`、`dmesg`、working set | ヒープ外を含めた予算の再計算、ヒープ比率の引き下げ |

`Exit 137`は**128 + 9(SIGKILL)** です。コンテナのメモリ上限を超え、カーネルがプロセスを即殺した場合で、JVMは何も残せません。ヒープダンプも`OutOfMemoryError`のスタックもありません。だから「ヒープは一杯になっていないのに落ちる」という観測と正確に一致します([KubernetesのProbeとリソース制限の実務設計](/ja/posts/k8s-probes-and-resources-design/))。

JVMが残す終了コードも見分けに使えます。

- `-XX:+ExitOnOutOfMemoryError` → `OutOfMemoryError`の直後に**終了コード3**で即終了(`os::_exit(3)`)
- `-XX:+CrashOnOutOfMemoryError` → abort、`SIGABRT`系のコード(134)
- どちらも無ければ、OOMは**投げられるだけ**でスレッドが死にます。ワーカースレッドが死んでもプロセスは生きているので、「ときどきリクエストが失敗する」という症状になります。

スレッド生成失敗の正確なメッセージは、JDK 11以降`unable to create native thread: possibly out of memory or process/resource limits reached`です(JDK 8は`unable to create new native thread`)。原因はヒープではなく**プロセス・スレッドの上限**です。`pids.max`、`ulimit -u`、`kernel.threads-max`、`vm.max_map_count`、あるいはスタック用メモリの不足です。`-Xmx`を増やすと、このエラーはむしろ早く出ます。

## 6. 診断3種：統合GCログ、NMT、JDK 25のJFR

### 6.1 統合GCログ — 常に有効にしておくもの

JDK 9でGCログは統合ログ(`-Xlog`)に変わりました。`-Xloggc:`や`-XX:+PrintGCDetails`はもう使いません。運用の標準はこの程度です。

```bash
-Xlog:gc*,gc+phases=debug:file=/var/log/app/gc.log:time,uptime,level,tags:filecount=5,filesize=20m
```

- `gc*` — `gc`で始まるすべてのタグ(基本情報・ヒープ・pause・metaspaceなど)
- `gc+phases=debug` — Evacuationの`Ext Root Scanning`、`Object Copy`などの下位段階まで
- `filecount=5,filesize=20m` — ローテーション。これが無いと先にディスクが死にます。
- コンテナでstdoutに集めるなら`-Xlog:gc*:stdout:time,uptime,level,tags`

読み方はこうです。

1. `Pause Full`があるか → あればヒープ不足・断片化・Evacuation Failureを先に見る。
2. `Pause Young`の`aM->bM(cM)`で**b(回収後の生存)** が増え続けるか → リークを疑う。
3. pause時間の分布 — 平均ではなく**最大値**を見る。
4. ZGCなら`Allocation Stall`をgrepする。

### 6.2 NMT — ヒープ外を領域別に数える唯一の方法

```bash
# 起動時（summaryは5〜10%の性能低下、detailはさらに重い）
java -XX:NativeMemoryTracking=summary -jar app.jar

# ウォームアップ後に基準点を取り
jcmd <pid> VM.native_memory baseline

# 30分後に差分だけを見る
jcmd <pid> VM.native_memory summary.diff
jcmd <pid> VM.native_memory detail.diff
```

`summary.diff`は領域ごとの増減を示します。ドキュメントの例を抜粋するとこうです。

```
Total: reserved=33485260KB +28KB, committed=497784KB +96KB
-      Java Heap (reserved=30916608KB, committed=393216KB)
-          Class (reserved=1048702KB,  committed=254KB)
-         Thread (reserved=35984KB,    committed=1432KB +68KB)
-           Code (reserved=247729KB,   committed=7593KB)
-             GC (reserved=1209971KB,  committed=77267KB)
```

ここで必ず知っておく区別が**reservedとcommitted**です。`-Xms100m -Xmx1000m`なら、JVMは1000MBを**予約(reserved)** しますが、実際に**コミット(committed)** するのは100MBです。64ビットでは予約はアドレス空間にすぎず、問題はcommittedが増えるときに起きます。コンテナのOOMはcommittedで判定されます。

NMTが**見えないもの**も知っておく必要があります。NMTはJVM内部の割り当てだけを追跡します。JNIライブラリやサードパーティのネイティブコードの`malloc`、JDKクラスライブラリの一部は対象外です。したがって「NMTの合計は変わらないのにRSSは増える」は起こり得ます。そのときは`pmap`/`smaps_rollup`でanon領域を見て、疑わしいJNIライブラリを1つずつ外すしかありません。NMTは割り当てごとに2マシンワードのヘッダを付けるので、NMT自身の使用量もNMTに現れます。

### 6.3 JDK 25のJFR — 常時有効にできるプロファイラ

JFRはオーバーヘッド1%未満を目標に設計されています。運用では60〜120秒だけ記録する方式が現実的です。

```bash
# 稼働中のJVMにアタッチして2分記録
jcmd <pid> JFR.start name=heapcheck settings=profile duration=120s filename=/tmp/app.jfr

# ファイルへダンプ / 停止
jcmd <pid> JFR.dump name=heapcheck filename=/tmp/app.jfr
jcmd <pid> JFR.stop name=heapcheck

# ヒープ状態だけ素早く
jcmd <pid> GC.heap_info
jcmd <pid> GC.class_histogram
```

JDK 25で追加された機能は原因追跡に直接使えます。

**CPUを使う場所を探す(JEP 509)。** LinuxでCPU時間基準のプロファイルを取るには、設定ファイルを作って記録します。

```bash
jfr configure --input "$JAVA_HOME/lib/jfr/profile.jfc" --output /tmp/cpu_profile.jfc \
  jdk.CPUTimeSample#enabled=true jdk.CPUTimeSample#throttle=20ms
jcmd <pid> JFR.start settings=/tmp/cpu_profile.jfc duration=4m filename=/tmp/cpu.jfr
jfr view cpu-time-hot-methods /tmp/cpu.jfr
```

**特定メソッドの時間を測る(JEP 520)。** 「このメソッドは遅いのか」をサンプリングではなく**全呼び出しの計測**で確かめます。

```bash
# 起動時から計測
java -XX:StartFlightRecording:method-timing=com.example.OrderService::<init>,filename=/tmp/init.jfr -jar app.jar

# 稼働中のJVMで
jcmd <pid> JFR.start method-timing=com.example.OrderService::placeOrder duration=60s filename=/tmp/m.jfr
jfr view method-timing /tmp/m.jfr
```

フィルタの文法は単純です。`クラス`(そのクラスの全メソッド)、`クラス::メソッド`、`::メソッド`(全クラス)、`@アノテーション`(`@jakarta.ws.rs.GET`)。複数はセミコロンでつなぎます。`java.io.FileDescriptor::<init>;java.io.FileDescriptor::close`のように書けば、**ファイルディスクリプタの漏れ**を生成と解放の対で見つけられます。この記事の冒頭の場面(ヒープは健全なのにRSSだけ増えるサービス)で最初に回すべき道具です。

注意が1つ。Method Timing/Tracingはバイトコード計測なので、JFRの「1%未満」の約束の外です。**少数のメソッドに**、短時間だけ使ってください。多くのメソッドをまとめて測りたいなら、それはサンプリングプロファイラの仕事です。

### 6.4 どの順番で見るか

```mermaid
flowchart LR
  A["Podが落ちる<br/>RSSが高い"] --> B{"終了コードが<br/>137か"}
  B -->|"はい"| C["cgroup OOM<br/>ヒープ外込みで予算計算"]
  B -->|"いいえ"| D{"OOMメッセージが<br/>あるか"}
  D -->|"あり"| E["5章の表で領域を特定<br/>ヒープ・Metaspace・Direct・Thread"]
  D -->|"なし"| F["GCログ"]
  F --> G{"Pause Full<br/>Evacuation Failure"}
  G -->|"あり"| H["ヒープ不足・断片化<br/>Humongous/Pinnedを確認"]
  G -->|"なし"| I["NMT baseline後diff<br/>領域別の増加を確認"]
  I --> J["JFRでCPU・メソッド<br/>・割り当てを追跡"]
```

## 7. 運用チェックリスト

- [ ] コンテナlimitに対するヒープ比率(`MaxRAMPercentage`)を決め、**ヒープ外300〜500MB**を予算に入れたか。
- [ ] `Metaspace`に上限を設定したか(`MaxMetaspaceSize`)。無制限だと原因特定が遅れる。
- [ ] `-Xmn`・`-XX:NewRatio`でYoungを固定していないか(G1のpause制御が切れる)。
- [ ] GCログが有効で、**ローテーション(filecount/filesize)** が設定されているか。
- [ ] `Exit 137`と`OutOfMemoryError`を区別して監視しているか。
- [ ] `-XX:+HeapDumpOnOutOfMemoryError`と`-XX:HeapDumpPath`が**書き込み可能なボリューム**を指すか(コンテナの一時ディレクトリは再起動で消える)。
- [ ] `ExitOnOutOfMemoryError`/`CrashOnOutOfMemoryError`のどちらを使うか決めたか(exit 3 と abort)。
- [ ] ZGCに移るならlive setの2〜3倍を`-Xmx`に取り、`Allocation Stall`をログで監視するか。
- [ ] `-XX:-ZGenerational`のようなobsoleteフラグが残っていないか。
- [ ] Compact Object Headersを有効にしたなら、CDSアーカイブ(`-Xlog:cds`)とAOTキャッシュのフラグ一致を確認したか。
- [ ] NMT `detail`を常時有効にしていないか(5〜10%のコスト)。
- [ ] JFRの常時収集を使うなら`settings`を下げ、ファイルローテーションを設定したか。

## おわりに

JVMメモリのチューニングは「GCオプションをいくつか入れる作業」ではなく、**どこに何があるかを数える作業**です。ヒープ使用率60%が安心の根拠にならないのは、コンテナが殺す基準がヒープではなくRSSだからです。逆にZGCへ移ってpauseを1ms未満に抑えても、ヒープ外でMetaspaceが育っていれば同じように137で落ちます。

順序をまとめるとこうです。**ログを点け(GCログ)、領域を数え(NMT)、原因を絞る(JFR)。** その後に初めてG1のpause目標に触れるか、ZGCへ移るかを決めます。JDK 25はこの順序に道具を3つ足してくれました — ヘッダ8バイトの削減、安全になったJFRサンプリング、コード修正なしのメソッド計測。道具が良くなるほど、「何を測るか」を先に決めた人が強くなります。

あわせて読みたい記事：[KubernetesのProbeとリソース制限](/ja/posts/k8s-probes-and-resources-design/)、[Spring BootのDockerイメージ最適化](/ja/posts/spring-boot-docker-image-optimization/)、[Spring Boot 4の仮想スレッド](/ja/posts/spring-boot-4-virtual-threads/)、[タイムアウトとコネクションプール](/ja/posts/timeout-and-connection-pool-design/)、[無停止スキーママイグレーション](/ja/posts/zero-downtime-schema-migration/)。
