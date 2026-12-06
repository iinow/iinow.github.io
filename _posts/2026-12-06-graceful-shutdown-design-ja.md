---
layout: post
title: "GracefulShutdownの実務設計：SpringBootとKubernetesで502を防ぐ終了順序"
summary: "server.shutdown=graceful を有効にしても、デプロイ時の502は消えません。PodがTerminatingになった瞬間、kubeletのSIGTERMとコントロールプレーンのエンドポイント削除は別々の速度で動き出します。preStopでそのずれを吸収し、terminationGracePeriodSecondsで終了予算を組み立て、SmartLifecycleのphase逆順と実行基盤の終了既定値までを実務の順序で整理しました。"
image: /img/og/graceful-shutdown-design-ja.png
image_alt: "GracefulShutdownの実務設計：SpringBootとKubernetesで502を防ぐ終了順序"
category: 開発
lang: ja
ref: graceful-shutdown-design
permalink: /ja/posts/graceful-shutdown-design/
---

<dl class="facts">
  <div><dt>終了予算</dt><dd>60<small>秒</small></dd></div>
  <div><dt>preStop待ち</dt><dd>10<small>秒</small></dd></div>
  <div><dt>Webサーバーdrain phase</dt><dd>MAX<small> − 1024</small></dd></div>
  <div><dt>既定のphaseタイムアウト</dt><dd>30<small>秒</small></dd></div>
</dl>

## 「デプロイのときだけ502が出ます」

月曜の朝、デプロイ通知が出ている3分間だけモニタリングに502が記録されます。それ以外は0件です。`server.shutdown=graceful` も有効にし、`preStop` も入れました。それでもPodを頻繁に入れ替えるほど、その502は残ります。

原因は一つではありません。**Podを削除する処理と、トラフィック経路からPodを外す処理は、別のシステムが別の速度で行います。** kubeletは通知を受けた瞬間にコンテナの終了を始め、コントロールプレーンはそれと同時にエンドポイント一覧を更新します。どちらも相手を待ちません。

まずエラーの名前を整理します。**502** はゲートウェイ（nginx、ALB）が上流に接続できなかった（connection refused）、または応答の途中で接続が切れた場合です。**504** は上流が時間内に応答しなかった場合です。終了順序を誤ると502が、タイムアウトを短く取りすぎると504が主に現れます。

本稿はこの順で進みます。K8sがPodを消す2本の経路、`preStop` が吸収するずれ、PID 1とシグナル、`terminationGracePeriodSeconds` の予算計算、Spring Boot内部のphase逆順、Webサーバーのdrainが届かない実行基盤とワーカー、最後にYAML一式と検証方法です。

| Spring Boot | `server.shutdown` の既定値 |
|---|---|
| 3.3以下 | `immediate` |
| 3.4〜4.2 | `graceful` |

3.4で組み込みWebサーバーのgraceful shutdownが既定になりました。つまり最近のバージョンでは「有効にしなくても有効」な状態で、その上で502は今も出ます。

## 1. Podの終了は2本の経路で同時に進む

`kubectl delete pod` でもローリングアップデートでも、1つのPodが消える間に2つの手続きが並行して走ります。

### 1.1 kubeletの経路 — 通知と同時に始まる

APIサーバーがPodに `deletionTimestamp` と `terminationGracePeriodSeconds` を記録すると、そのノードのkubeletはローカルの終了処理をすぐに始めます。**grace periodのカウントダウンもここで始まります。**

1. `preStop` フックがあればコンテナ内で実行し、**終わるまで待ちます。**
2. コンテナランタイムにTERMの送信を依頼します。イメージに別の `STOPSIGNAL` が定義されていれば、そのシグナルを送ります。
3. grace periodが尽きるまで待ち、残っているプロセスにSIGKILLを送ります。

押さえるべき点は2つです。第一に、**`preStop` はgrace periodとは別の時間ではなく、同じ予算を分け合います。** 第二に、`preStop` がgrace periodを超えると、kubeletは2秒だけの一度限りの延長を要求し、すぐSIGKILLに移ります。この2秒は設計に組み込む値ではなく、事故を少し遅らせる装置です。

### 1.2 コントロールプレーンの経路 — 非同期で追いかける

ほぼ同じ時刻に、コントロールプレーンはこのPodをエンドポイント一覧でどう扱うかを判断します。終了中のPodは一覧からすぐ消えるのではなく、`terminating: true`、`serving: false` として印を付けられます。その印が各ノードのkube-proxy（iptables/IPVSの規則）へ伝わり、さらにIngressコントローラーとロードバランサーのAPIを経てデータプレーンに届いて初めて、実際に新しいリクエストが止まります。

各区間にポーリング周期と伝播時間があります。AWS Load Balancer Controller側が公開した計測では、ALBのAPI伝播が60秒以内、kube-proxyのiptables規則の更新が10〜30秒でした。クラスタの規模・モード・コントローラーのバージョンで変わるので、この数字をそのまま使わず自分の環境で測ってください。覚えておくべきことは1つです — **この経路は0秒ではありません。**

### 1.3 2本の経路のずれが502を作る

```mermaid
sequenceDiagram
  participant API as kube-apiserver
  participant LB as kube-proxy / Ingress / ALB
  participant KL as kubelet
  participant APP as Spring Bootアプリ
  API->>API: PodにdeletionTimestampを記録
  par kubeletの経路
    KL->>APP: preStop sleep 10秒を実行
    Note over KL,APP: この10秒間アプリは生きており<br/>届いたリクエストをそのまま処理する
    KL->>APP: SIGTERMを送信
    APP->>APP: 新規接続を拒否し処理中を完了
  and コントロールプレーンの経路
    API->>LB: EndpointSliceを更新 serving false terminating true
    LB->>LB: iptables・IPVSの規則を更新
    LB->>LB: Ingress・LBターゲット削除を伝播
  end
  Note over LB,APP: 伝播が遅れると閉じたソケットにリクエストが届く<br/>502 Bad Gateway または connection reset
```

まとめるとこうです。

- `server.shutdown=graceful` が働くのは**SIGTERMを受け取った後**です。新規接続を断り、処理中のリクエストを完了させます。
- ルーティングテーブルに残っていたリクエストをアプリが蘇らせることはできません。そのリクエストはソケットの閉じたPodに届き、502になります。
- 「gracefulを有効にしたのに502が出る」は矛盾ではありません。アプリの終了はトラフィック経路の整理より**先に**始まり得るのであり、その順序を変えるのが `preStop` です。

## 2. preStopはそのずれを買い取る装置

`preStop` が動いている間、アプリケーションは**まだSIGTERMを受け取っていません。** だから生きており、届いたリクエストを正常に処理します。その間にコントロールプレーンの経路がPodをトラフィック経路から外します。

`preStop` の仕事は「アプリを止めること」ではなく、**「アプリが止まる前にルーティングが片付く時間を稼ぐこと」** です。

```yaml
lifecycle:
  preStop:
    exec:
      command: ["/bin/sh", "-c", "sleep 10"]
```

- `sleep` の実行ファイルがないdistrolessイメージは珍しくありません。`["/bin/sh", "-c", "sleep 10"]` の形が無難です。このコマンドはkubeletがコンテナ内でexecとして実行するので、3節のPID 1の問題とは関係ありません。
- `preStop` が失敗するとkubeletはコンテナを落とします。`sleep` はほとんど失敗しませんが、別のスクリプトを入れたなら終了コードを確認してください。
- すべてのコンテナに同じフックが必要なわけではありません。サイドカーのない通常の構成なら、メインコンテナ1つで足ります。

### 2.1 どれだけ待つか

答えはトラフィックが通る経路で変わります。出発点として使える値は次のとおりです。

| 経路 | preStopの開始値 | 理由 |
|---|---|---|
| Serviceのみ（ClusterIP・NodePort） | 5〜10秒 | kube-proxyの規則更新 |
| Ingressコントローラー経由（nginxなど） | 10〜20秒 | コントローラーがエンドポイント変更を反映 |
| ALB/NLB（AWS Load Balancer Controller） | 30〜60秒 | コントローラー処理とELB APIの伝播 |

ALBを使うなら、ターゲットグループのドレイン待ち（`deregistration_delay.timeout_seconds`）も一緒に見ます。既定値は**300秒**で、これをそのままにして `preStop` を300秒にすると、ローリングデプロイ1回に5分以上かかります。そのため通常はドレイン待ちを30〜60秒に下げ、`preStop` をその長さに合わせます。

2つの値の目的は違います。**ドレイン待ちは、すでに始まったリクエストが終わる時間**であり、**`preStop` はルーティングが片付く時間**です。ドレイン待ちを削りすぎると、長いリクエストが5xxで切れます。

## 3. PID 1がSIGTERMを受け取ること

Dockerfileの `ENTRYPOINT` がshell formだと、シグナルはJVMに届きません。

```dockerfile
# shell form: /bin/sh -c "java -jar app.jar" がPID 1になる
ENTRYPOINT java -jar app.jar

# exec form: java がPID 1
ENTRYPOINT ["java", "-jar", "app.jar"]
```

shell formでは `/bin/sh` がPID 1になり、shは子プロセスにSIGTERMを転送しません。JVMはTERMを受け取れずdrainを始められないまま、grace periodが尽きてSIGKILLされます。終了コードは**137**（128 + 9）です。SIGTERMで正常終了すれば**143**（128 + 15）です。

確認はこうします。

```bash
kubectl exec deploy/order-api -- cat /proc/1/cmdline | tr '\0' ' '
# java -jar app.jar  → 正常
# /bin/sh -c java ...  → shell form、シグナルが届かない
```

起動スクリプトを使うなら `exec` を付けてください。`exec` はシェルをJVMに置き換え、PID 1を引き渡します。

```sh
#!/bin/sh
exec java $JAVA_OPTS -jar /app/app.jar
```

## 4. 終了時間の予算 — terminationGracePeriodSeconds

### 4.1 式

`terminationGracePeriodSeconds` は **preStop + すべてのphaseのdrain + 余裕** を覆う必要があります。

```text
terminationGracePeriodSeconds ≥ preStop + Σ(phaseタイムアウト) + 余裕
```

preStop 10秒、Webサーバーのdrain 20秒、ワーカーのdrain 20秒、余裕10秒なら**60秒**です。数字は逆順に決めるほうがうまくいきます。まず「最も長いリクエストは何秒か」でdrainタイムアウトを決め、次に経路に合わせて `preStop` を決め、最後にすべてを足してgrace periodを取ります。

```text
0s        10s            30s              50s       60s
| preStop |─ Web drain ──|─ ワーカーdrain ─|─ 余裕 ─|
          ↑ SIGTERM      ↑ 最後のリクエスト  ↑ コールバック
```

余裕が必要な理由は1つではありません。タイムアウトは**上限**であり、実際のdrainはリクエストが終わった瞬間に終わるので、通常の終了はこれよりずっと速くなります。余裕はその上に乗るBean破棄、JVM終了（スレッド整理、シャットダウンフック）、kubeletの観測遅れを覆います。

### 4.2 超えたら何が起きるか

- **preStopがgrace periodを超える** → 2秒の延長の後SIGKILL。コンテナはdrainを始めることすらできません。
- **SIGTERM後に残った時間がdrainより短い** → リクエスト処理中にSIGKILL。利用者には502/504が見えます。
- 症状は `kubectl describe pod` の `Last State: Terminated, Reason: Error, Exit Code: 137` として現れます。ただし137はOOMKilledでも同じなので、`Reason` も必ず見てください。OOMKilledならメモリの問題で、終了予算とは無関係です。

### 4.3 phaseタイムアウトは合算される

`spring.lifecycle.timeout-per-shutdown-phase` は全体の終了時間ではなく、**phase 1つ**のタイムアウトです。既定値は30秒です。Beanを複数のphaseに分けると、最悪の場合はphaseの数だけ積み上がります。20秒のphaseを2つ置き、`preStop` と余裕を足すと、Podの予算は60秒程度になります。

```yaml
spring:
  lifecycle:
    timeout-per-shutdown-phase: 20s
```

## 5. Spring Boot内部の終了順序

### 5.1 phaseは逆順に下りていく

`SmartLifecycle` は起動時に低いphaseから高いphaseへ、終了時はその逆に進みます。**phaseの値が大きいほど先に止まります。** 同じ値の場合は順序が保証されません。

```mermaid
flowchart TB
  A["K8s: SIGTERMが届く"] --> B["phase 2147483647<br/>通常のSmartLifecycle Beanが最初に停止"]
  B --> C["phase 2147482623<br/>Webサーバーが新規を断り処理中を流す"]
  C --> D["phase 2147481599<br/>Webサーバーのコネクタを実際に停止"]
  D --> E["phase 1073741823<br/>ThreadPoolTaskExecutor · Scheduler 停止"]
  E --> F["phase 0<br/>通常のLifecycleコンポーネント"]
  F --> G["destroy段階: @PreDestroy、DataSource終了"]
  G --> H["コンテキスト終了、プロセス終了"]
```

| phase | 何があるか | 出典 |
|---|---|---|
| `Integer.MAX_VALUE` (2147483647) | 通常の `SmartLifecycle` の既定値 | `SmartLifecycle.DEFAULT_PHASE` |
| `Integer.MAX_VALUE - 1024` (2147482623) | Webサーバーのgraceful drain | `WebServerApplicationContext.GRACEFUL_SHUTDOWN_PHASE` |
| `Integer.MAX_VALUE - 2048` (2147481599) | Webサーバーのコネクタ起動・停止 | `WebServerApplicationContext.START_STOP_LIFECYCLE_PHASE` |
| `Integer.MAX_VALUE / 2` (1073741823) | `ThreadPoolTaskExecutor` · `ThreadPoolTaskScheduler` | `ExecutorConfigurationSupport.DEFAULT_PHASE`（Framework 6.2以降） |
| `0` | `SmartLifecycle` でない通常の `Lifecycle` | — |
| 負の値 | 自分で指定した最後の片付け | — |

この表からすぐ使える結論は3つです。

- **既定のphaseのBeanはWebサーバーより先に止まります。** HTTPリクエストがそのBeanに依存していると、リクエストが終わる前にBeanが消えます。`SmartLifecycle` を実装しただけでphaseを指定していないワーカーがこれに当たります。
- **Webサーバーのdrainは `MAX - 1024` で起きます。** Boot 3.xでは `WebServerGracefulShutdownLifecycle.SMART_LIFECYCLE_PHASE` で、Boot 4.0で `WebServerApplicationContext.GRACEFUL_SHUTDOWN_PHASE` に名前が移りました。値は同じです。
- **実行基盤はWebサーバーの後です。** Framework 6.2で実行基盤の既定phaseが `MAX / 2` に下がり、Boot 3.4以降がそのバージョンです。だからWebサーバーがリクエストを流している間、実行基盤はまだ生きています。この順序は意図された設計です。

ワーカーを「Webサーバーのdrainが終わった後、実行基盤が閉じる前」に置きたいなら、phaseを `Integer.MAX_VALUE - 4096` のように取ります。`MAX - 2048` はWebサーバーのコネクタが実際に止まる位置なので避けてください。

### 5.2 Webサーバーはどうやって新規リクエストを断るか

Tomcat、Jetty、Reactor Nettyはdrainを始めるとき、**ネットワーク層で**リスニングソケットを閉じます。その後に来る新規接続は拒否されます。処理中のリクエストは最後まで処理され、遊んでいるkeep-alive接続は閉じられます。同じkeep-alive接続でその後に届いたリクエストは処理されないことがあります。

つまりdrainの間、アプリは「生きているが新規接続は受けない」状態です。その状態を保つ時間が `timeout-per-shutdown-phase` です。

### 5.3 readinessではなぜ502を防げないのか

終了が始まると `/actuator/health/readiness` は `REFUSING_TRAFFIC` になり503を返します。しかしその時点で2つのことは済んでいます。コントロールプレーンはPodをterminatingに印付けし、サーバーソケットは閉じています。プローブは接続拒否を受けるか、意味を失った503を受けるだけです。

整理すると、**readiness probeは新しいPodがトラフィックを受ける準備ができたかを判断する装置**であり、**終了中のPodをトラフィックから外すのはコントロールプレーン**です。プローブでその仕事を代行しようとすると遅すぎます。

逆にlivenessは注意が必要です。livenessグループにDBのような共有依存を入れると、デプロイ中にDBが少し揺らいだだけでkubeletがコンテナを再起動します。drain中だったリクエストはそのまま切れます。

## 6. Webサーバーのdrainが届かないもの

`server.shutdown=graceful` が待つのは**HTTPリクエスト**だけです。プロセス内で動く他の仕事は対象外です。

### 6.1 実行基盤の既定値は待たない

`ThreadPoolTaskExecutor` は `waitForTasksToCompleteOnShutdown` の既定値が `false`、`awaitTerminationSeconds` の既定値が `0` です。終了時に**実行中のタスクを中断し、キューを捨てます。** `@Async`、`@Scheduled`、自作のポーラー、バッチがここに当たります。

| 設定 | 終了時の動き | 向いている仕事 |
|---|---|---|
| 既定（wait=false, await=0） | 実行中を中断、キューを破棄 | 失ってよい仕事 |
| wait=true, await=0 | キューに残った分まで全部実行 | キューが短く、失えない仕事 |
| wait=true, await=20s | 全部実行し、最大20秒待つ | 短いキュー＋確実な完了 |
| wait=false, await=20s | 新規を拒否、実行中だけ最大20秒 | キューが長く、実行中だけ守れればよい |

JDBC呼び出しは中断にあまり反応しません。`awaitTerminationSeconds` を渡すだけでも「終わらないまま死ぬ」ケースはかなり減ります。ただし結局は上限なので、1つのバッチがその時間を超えないように割っておくのが根本的な解決です。

### 6.2 ワーカーのdrainパターン

ポーラーやコンシューマーのように自前のループを回すワーカーは `SmartLifecycle` でdrainします。要点は3つです。新しい仕事を始めない、実行中の仕事が終わったら `callback.run()` を呼ぶ、そのコールバックをphaseタイムアウトの中で呼ぶ。

```java
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.SmartLifecycle;
import org.springframework.stereotype.Component;

@Component
public class OutboxPoller implements SmartLifecycle {

    /** Webサーバー停止(MAX - 2048)より低く、実行基盤(MAX / 2)より高いphase */
    static final int PHASE = SmartLifecycle.DEFAULT_PHASE - 4096;

    private static final Logger log = LoggerFactory.getLogger(OutboxPoller.class);

    private final AtomicBoolean running = new AtomicBoolean();
    private final AtomicBoolean draining = new AtomicBoolean();
    private final ScheduledExecutorService poller =
            Executors.newSingleThreadScheduledExecutor(r -> new Thread(r, "outbox-poller"));

    @Override
    public int getPhase() {
        return PHASE;
    }

    @Override
    public boolean isAutoStartup() {
        return true;
    }

    @Override
    public boolean isRunning() {
        return running.get();
    }

    @Override
    public void start() {
        running.set(true);
        poller.scheduleWithFixedDelay(this::pollOnce, 0, 500, TimeUnit.MILLISECONDS);
    }

    private void pollOnce() {
        if (draining.get()) {
            return; // 新しいバッチは始めない
        }
        try {
            drainBatch(); // 1回最大100件、長くても数秒
        } catch (Exception e) {
            log.warn("outbox poll failed", e);
        }
    }

    @Override
    public void stop(Runnable callback) {
        draining.set(true);
        poller.shutdown(); // 実行中のタスクは最後まで走る
        new Thread(() -> {
            try {
                if (!poller.awaitTermination(20, TimeUnit.SECONDS)) {
                    log.warn("outbox poller did not finish within 20s");
                    poller.shutdownNow();
                }
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            } finally {
                running.set(false);
                callback.run(); // これを呼ばないと次のphaseに進まない
            }
        }, "outbox-poller-stop").start();
    }

    @Override
    public void stop() {
        stop(() -> { });
    }
}
```

`callback.run()` を呼ばないと、Springはphaseタイムアウトまで待って警告を残し、次のphaseに進みます。終了が毎回タイムアウト分だけ長くなり、後ろのBeanの終了も押し出されます。

### 6.3 DataSourceとの順序

`stop()` は `destroyBeans()` より先に実行されます。したがって**drainの間、コネクションプールはまだ生きています。** ワーカーの `stop()` でプールを閉じないでください。`HikariDataSource` はその後のdestroy段階で閉じられます。

`@PreDestroy` はすべてのlifecycle stopが終わった後のdestroy段階で動きます。単純な片付けには十分ですが、Webサーバーのdrainとの順序を合わせたいなら `SmartLifecycle` を使うほうが確実です。

## 7. 一式で組み立てる

### 7.1 Deployment

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: order-api
spec:
  replicas: 4
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0
  minReadySeconds: 5
  template:
    metadata:
      labels:
        app: order-api
    spec:
      terminationGracePeriodSeconds: 60   # preStop 10 + Web drain 20 + ワーカー 20 + 余裕 10
      containers:
        - name: app
          image: registry.example.com/order-api:1.8.3
          ports:
            - containerPort: 8080
          lifecycle:
            preStop:
              exec:
                command: ["/bin/sh", "-c", "sleep 10"]
          readinessProbe:
            httpGet:
              path: /actuator/health/readiness
              port: 8080
            periodSeconds: 5
            failureThreshold: 2
          livenessProbe:
            httpGet:
              path: /actuator/health/liveness
              port: 8080
            periodSeconds: 10
            failureThreshold: 3
```

`maxUnavailable: 0` と `maxSurge: 1` は、新しいPodが準備できてから古いPodを消します。`minReadySeconds` は新しいPodがトラフィックを受け始めてから安定しているかをもう少し見る値です。この2つは502と直接の関係はありませんが、新しいPodが準備できていないのに古いPodを消す事故を防ぎます。

### 7.2 application.yaml

```yaml
server:
  shutdown: graceful        # Boot 3.4以降の既定値。3.3以下なら必ず明示する

spring:
  lifecycle:
    timeout-per-shutdown-phase: 20s

management:
  endpoints:
    web:
      exposure:
        include: health
  endpoint:
    health:
      probes:
        enabled: true
      group:
        readiness:
          include: readinessState
```

`probes.enabled` はKubernetes環境では自動で有効になりますが、ローカルでも同じパスで確認したいなら明示しておくとよいです。readinessグループにDB確認を入れないのが既定で、その既定を保つほうが安全です。

### 7.3 実行基盤

```java
@Configuration
public class AsyncConfig {

    @Bean
    ThreadPoolTaskExecutor settlementExecutor() {
        ThreadPoolTaskExecutor executor = new ThreadPoolTaskExecutor();
        executor.setCorePoolSize(8);
        executor.setMaxPoolSize(8);
        executor.setQueueCapacity(50);
        executor.setThreadNamePrefix("settlement-");
        executor.setWaitForTasksToCompleteOnShutdown(false); // 新規は拒否
        executor.setAwaitTerminationSeconds(15);             // 実行中だけ待つ
        return executor;
    }
}
```

キューを50と短くし、「実行中だけ待つ」組み合わせです。キューを大きくして `wait=true` にすると、終了時に残りを全部処理しようとしてgrace periodを超えやすくなります。

## 8. 検証 — 本当に0件かを確かめる

設定は読んだだけでは正しさが分かりません。デプロイ中に負荷をかけ、数える必要があります。

```bash
# 1) 負荷をかけながら
hey -z 5m -c 100 https://api.example.com/actuator/health/liveness > /tmp/hey.txt &

# 2) ローリングアップデート
kubectl rollout restart deploy/order-api
kubectl rollout status deploy/order-api

# 3) ステータスコードの分布を見る
grep -A6 'Status code distribution' /tmp/hey.txt
```

見るべきは4つです。

- **分布に502/504が0か。** 断続的なので、同時接続100で5分は回す必要があります。
- **終了ログにdrainの区間が出ているか。** `Commencing graceful shutdown` と `Graceful shutdown complete` の時間差が実際のdrain時間です。
- **終了コードが143か、137か。** 137なら予算かPID 1を見直します。
- **処理中だった遅いリクエストが200で終わるか。** これが最も確実な検証です。

```bash
# 終了中のPodのログ
kubectl logs -l app=order-api --timestamps --since=10m \
  | grep -E 'Commencing graceful shutdown|Graceful shutdown complete'

# 終了コード
kubectl get pod <terminated-pod> -o jsonpath='{.status.containerStatuses[0].lastState.terminated.exitCode}{"\n"}'
```

遅いリクエストの検証はこうします。3秒かかるエンドポイントを1つ用意し、リクエストを送った直後にPodを消します。そのリクエストが200で終わればdrainは動いています。

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://api.example.com/slow &
sleep 1
kubectl delete pod -l app=order-api --wait=false
wait
```

## 9. 症状別トラブルシューティング

| 症状 | よくある原因 | 確認方法 | 対処 |
|---|---|---|---|
| デプロイ中に断続的な502 | preStopがない、または短すぎる | デプロイ中の同時接続負荷テスト | preStop 10〜60秒、grace period確保 |
| 一定の割合で502が続く | ENTRYPOINTがshell form | `/proc/1/cmdline` | exec form、またはスクリプトに `exec` |
| 終了がいつも137 | grace period < preStop + drain | `describe` の `Last State` | 予算の再計算 |
| 終了が毎回最大時間を使い切る | callback未呼び出し・非デーモンスレッド残留 | `Graceful shutdown complete` の有無 | phaseタイムアウト・スレッド整理 |
| バッチが途中で切れる | 実行基盤の既定が中断 | ログの割り込み痕跡 | wait・await・phaseの調整 |
| 終了中にコネクションプールのエラー | ワーカーがプールを先に閉じた | 終了順序のログ | ワーカーの `stop()` で閉じない |
| readinessが503なのにトラフィックが続く | エンドポイント削除はコントロールプレーンの仕事 | EndpointSliceの状態 | preStopで時間を稼ぐ |
| keep-aliveのクライアントが切れる | LB idle timeout > サーバーのkeep-alive | nginx・ALBのログ | 2つの値を揃える |
| ローリングが異常に遅い | ドレイン待ち300秒＋長いpreStop | デプロイ所要時間 | ドレイン待ちを30〜60秒に |

## 10. チェックリスト

- [ ] `server.shutdown=graceful` が有効か（3.3以下なら明示したか）
- [ ] `spring.lifecycle.timeout-per-shutdown-phase` が最も長いリクエストより長いか
- [ ] `terminationGracePeriodSeconds` ≥ preStop + phaseタイムアウト + 余裕か
- [ ] `lifecycle.preStop` があり、経路に合った長さか
- [ ] ENTRYPOINTがexec formか（`/proc/1/cmdline` で確認）
- [ ] readinessとlivenessのグループが分かれ、livenessに共有依存がないか
- [ ] 実行基盤の `waitForTasksToCompleteOnShutdown`・`awaitTerminationSeconds` が意図どおりか
- [ ] ポーラー・コンシューマーが `SmartLifecycle` でdrainされ、phaseがWebサーバーより低いか
- [ ] ワーカーがDataSourceを自分で閉じていないか
- [ ] デプロイ中の負荷テストで502が0件だったか
- [ ] 終了コードが143か（137なら予算・PID 1を再点検）
- [ ] 遅いリクエストが終了中でも200で終わるか

## まとめ

- **Podの終了は2本の経路です。** kubeletはすぐSIGTERMを準備し、コントロールプレーンは非同期でエンドポイントを外します。`server.shutdown=graceful` は後者を待ってくれません。
- **preStopがそのずれを吸収します。** アプリを止める装置ではなく、ルーティングが先に片付く時間を稼ぐ装置です。
- **PID 1がSIGTERMを受け取る必要があります。** shell formのENTRYPOINTは137で終わり、drainを始めることすらできません。
- **予算はpreStop + drain + 余裕です。** grace periodは両方を足した値より大きく、phaseタイムアウトはphaseごとに付きます。
- **Springの終了はphaseの逆順です。** 既定phaseのBeanはWebサーバーより先に死に、実行基盤はWebサーバーの後に死にます。ワーカーはその間に置きます。
- **実行基盤とポーラーは既定では待ちません。** `waitForTasksToCompleteOnShutdown`・`awaitTerminationSeconds`・`SmartLifecycle` で自分でdrainします。

ゼロダウンタイムデプロイは「設定1つ」では終わりません。2つのシステムの時計を合わせ、その間に置く時間を明示的に予約する仕事です。一度60秒の予算を決めておけば、その後はデプロイのたびに502を数えなくて済みます。

---

あわせて読みたい記事：[API冪等キーの実務設計](/ja/posts/idempotency-key-design/)、[Transactional Outboxパターンの実務設計](/ja/posts/transactional-outbox-pattern/)、[分散ロックの実務設計](/ja/posts/distributed-lock-design/)、[API Rate Limitingの実務設計](/ja/posts/api-rate-limiting-design/)。
