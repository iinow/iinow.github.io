---
layout: post
title: "KubernetesのProbeとリソース制限の実務設計：Liveness・Readiness・StartupからCPUスロットリング・OOMKilled・SpringBoot4まで"
summary: "Probeを空にすると起動直後にトラフィックが入り、DBの揺らぎで全Podが再起動します。CFSクォータの計算、137の見分け方、JVMヒープ予算、K8s 1.37 MemoryQoSまで実務順に整理しました。"
image: /img/og/k8s-probes-and-resources-design-ja.png
image_alt: "KubernetesのProbeとリソース制限の実務設計：Liveness・Readiness・StartupからCPUスロットリング・OOMKilled・SpringBoot4まで"
category: 開発
lang: ja
ref: k8s-probes-and-resources-design
permalink: /ja/posts/k8s-probes-and-resources-design/
---

<dl class="facts">
  <div><dt>Probe既定値</dt><dd>10<small>秒</small></dd></div>
  <div><dt>Livenessの役割</dt><dd>デッドロック復旧</dd></div>
  <div><dt>Readinessの役割</dt><dd>トラフィック制御</dd></div>
  <div><dt>CPU Limit</dt><dd>CFSクォータ</dd></div>
  <div><dt>OOMKilled</dt><dd>Exit 137</dd></div>
</dl>

## 「ロールアウトは成功したのに、90秒間502が出た」

金曜の午後のデプロイ。`successfully rolled out` と表示され、ロールアウト自体は完了しています。それでもダッシュボードには90秒ほど502が記録され、月曜の未明にはPodが1台 `RESTARTS 7` になっていました。アプリケーションコードは何も変わっていません。

こうしたケースの犯人はほとんどがDeploymentのYAMLです。Kubernetesの既定値は「コンテナのプロセスが生きている」ということしか教えてくれません。そのプロセスがリクエストを受けられる状態か、デッドロックしていないか、メモリ上限のどのあたりで動いているかは分かりません。既定値のままにすると、次の4つが同時に起きます。

1. **Probeを空にすると** コンテナが `Running` になった瞬間にエンドポイントへ登録されます。Springのコンテキストが起動中でもトラフィックが届きます。
2. **LivenessにDB確認を入れると** DBが30秒揺らいだ間に全Podが一斉に再起動を始めます。再起動が終わってもDBは回復しておらず、また再起動します。
3. **CPU limitを1コアにすると** カーネルは100msごとにクォータを補充し、瞬間的に集中したスレッドは残りの期間まるごと停止します。平均CPUは20%なのにp99は3倍になります。
4. **OOMKilledをアプリのリークと誤診すると** ヒープを増やしても同じ場所で死に続けます。Exit code 137はOOM以外でも出ます。

本記事はこの4つを順に扱います。3種類のProbeの役割分担、Spring Boot 4 ActuatorのAvailability状態との接続、CFSクォータの計算とスロットリングの観測、cgroupのメモリ上限内でJVMヒープを設計する方法、そしてK8s 1.37のMemoryQoSとIn-Place Pod Resizeまで、実務でそのまま使う値と落とし穴で整理します。

## 1. 3つのProbeは別々の問いに答える

| Probe | 投げる問い | 失敗したら | 動くタイミング |
|---|---|---|---|
| Startup | 「初期化は終わったか」 | コンテナを停止し再起動ポリシーを適用 | 起動時に1回、成功するまで |
| Liveness | 「再起動でしか解けない状態か」 | コンテナを再起動 | Startup成功後、継続的 |
| Readiness | 「いまトラフィックを受けてよいか」 | EndpointSliceからPod IPを削除 | Startup成功後、継続的 |

3つとも既定値は同じです。`initialDelaySeconds 0`、`periodSeconds 10`、`timeoutSeconds 1`、`successThreshold 1`、`failureThreshold 3`。HTTPプローブは200以上400未満を成功とみなします。これらの数値がどんな組み合わせになったときに事故るかが、この節の残りの内容です。

### 1.1 Startup Probe：起動時間を予算に変える

Startup Probeの存在理由は1つです。**遅い起動をLivenessの `initialDelaySeconds` で抱え込まないこと**です。

以前のやり方はLivenessに `initialDelaySeconds: 120` を置くものでした。これには2つの損失があります。

- 121秒かかる起動はやはり失敗します。値を上げれば、起動が速く終わった後の障害検知もその分遅れます。
- `initialDelaySeconds` は最初の検査までの待ちでしかないため、起動の後半でデッドロックしても残りの時間は誰も気づきません。

Startup Probeは起動区間を切り出します。`failureThreshold × periodSeconds` が起動予算になり、超えるとコンテナを停止して再起動ポリシーを適用します。`periodSeconds: 5`、`failureThreshold: 24` なら120秒（各検査の `timeoutSeconds` が加算され得ます）。予算が残っている間、LivenessとReadinessは**まったく実行されません**。公式ドキュメントが「Startup Probeが成功するまでLivenessとReadinessを実行しない」と明記しています。

実務的な注意が2つあります。

- **StartupとLivenessは同じエンドポイントを見ます。** Kubernetesのドキュメントもそう勧めています。起動判定と生存判定の基準が違うと、「Startupは通ったのにLivenessが失敗し続ける」区間が生まれます。
- **起動予算は実測の2倍**にします。デプロイログに `Started Application in 42.3 seconds` と出たら90〜120秒です。JVMのウォームアップ、スキーママイグレーション、キャッシュのロードが入ると裾が伸びます。実測に合わせると、デプロイが遅い日だけ再起動ループになります。

Spring Boot側の補足も1つ。Actuatorのドキュメントは「一般にStartup Probeは必須ではない」と書いています。初期化が終わるまでReadinessが失敗するため、トラフィックはそもそも入らないからです。必要になるのは**Livenessが起動中にアプリを止めてしまうほど起動が長い場合**です。

### 1.2 Liveness Probe：「再起動でしか解けない状態か」

Livenessが答える問いは1つだけです。**「このコンテナを再起動する以外にこの状態から抜ける方法はないか」** デッドロック、致命的な内部ロック、回復不能なスレッドプールの枯渇が該当します。

ここで最も多く、最も高くつく誤りが**外部依存のチェックをLivenessに入れること**です。次の設定は実際によく見ます。

```yaml
# やってはいけない：livenessがDBを見る
livenessProbe:
  httpGet:
    path: /actuator/health      # DB・Redis・Kafkaまで含む
    port: 8080
  periodSeconds: 10
  failureThreshold: 3
```

`/actuator/health` は既定ですべてのHealthIndicatorを集約します。DBが30秒落ちたら何が起きるでしょうか。

1. 30秒のうちに全PodのLivenessが3回連続で失敗します。
2. kubeletが全Podを同時に再起動します。
3. 新しいPodはDBなしでは起動できません。コンテキスト初期化でコネクション取得に失敗すればそのまま終了します。
4. 再起動が繰り返され、残るPodがなくなりサービス全体が落ちます。

DBが30秒揺らいだだけで、クラスタ全体が再起動の嵐に入るわけです。KubernetesのドキュメントがLivenessの脇に「誤った実装はカスケード障害を招く」と警告している理由であり、Spring Bootが「Livenessは外部システムのヘルスチェックに依存してはならない」と書いている理由でもあります。

Livenessに入れてよいのは、プロセス内部だけで判定できる状態です。

- プロセスが生きているか（HTTPサーバーが応答するか）
- 内部ワーカープールが完全に枯渇し、どのリクエストも進まないか
- デッドロック検出器が捉えた状態か

同じエンドポイントを見せたまま、`failureThreshold` をReadinessより大きく取るパターンもよく使います。Readinessが先に失敗してトラフィックが外れ、それでも回復しない場合にだけLivenessが再起動をかける構成です。

### 1.3 Readiness Probe：「いまトラフィックを受けてよいか」

Readinessが失敗すると、kubeletはPodの `Ready` 条件を `false` にし、EndpointSliceコントローラが該当Pod IPを、マッチするすべてのServiceのEndpointSliceから削除します。回復すれば戻ります。コンテナは停止しません。

正確に押さえておきたい挙動が3つあります。

- **最初の検査の前は失敗として扱われます。** 公式ドキュメントの表現では「Readinessの結果は初期遅延の前までFailureとみなす」です。`initialDelaySeconds` の内側にいるPodは準備未完了として扱われます。
- **準備できていない間は周期より頻繁に検査され得ます。** Podを早くReadyにするための挙動で、`periodSeconds` が10秒でも回復が常に10秒単位で反映されるわけではありません。
- **全PodがUnreadyだと503ではなく接続拒否になります。** ClusterIPやNodePortのServiceはエンドポイントが空になると接続を受け付けません。HTTPレスポンス自体がないため、クライアントには `Connection refused` が見えます。Spring Bootのドキュメントがこの点を明記しています。

したがって「ReadinessにDBを入れるか」は好みではなくトレードオフです。

| 選択 | 共有DBが落ちたとき | 得るもの／失うもの |
|---|---|---|
| DBチェックを含める | 全Pod Unready → エンドポイント0 → 接続拒否 | エラー応答を出さない／可用性がDBに縛られる |
| 含めない | トラフィックは流れ続け5xxかフォールバック | 部分機能の維持／エラー率上昇、上位のタイムアウトが必要 |
| 選択的に含める | 中核機能だけ遮断 | 複雑さの増加、グループ管理が必要 |

Spring Bootの既定は**Readinessグループに他のHealthIndicatorを入れないこと**です。`readinessState` だけを見ます。この既定は妥当です。共有DBが1つ落ちたときに全Podをトラフィックから外すと、利用者は5xxの代わりに何の応答も受け取れません。DBなしでも動く機能（静的コンテンツ、キャッシュヒット）まで一緒に失います。

Readinessが本当に効くのは別の場面です。

- **停止中のPodを外す** — ただしこれはコントロールプレーンのほうが速いです。graceful shutdownの記事で扱いました。
- **メンテナンスモード** — 運用者が特定のPodを `REFUSING_TRAFFIC` にしてローテーションから外します。
- **過負荷時に自分から外れる** — キュー長やスレッド飽和度を見てUnreadyになれば、トラフィックは他のPodへ分散します。ただし全Podが同時に飽和するとエンドポイントが0になるので、上限を設ける必要があります。

### 1.4 既定値から始め、実測で狭める

| フィールド | 既定値 | 増やすとき | 減らすとき | 注意 |
|---|---|---|---|---|
| `periodSeconds` | 10 | 検査コストが高い | 障害検知を速く | 短すぎるとkubeletとアプリに負荷 |
| `timeoutSeconds` | 1 | アプリが遅い | — | 既定1秒はGCポーズに負ける |
| `failureThreshold` | 3 | 一時的な遅延を許容 | 早く再起動 | 1だと1回の遅延が再起動になる |
| `successThreshold` | 1 | Readinessのフラッピング抑制 | — | LivenessとStartupは1固定 |
| `initialDelaySeconds` | 0 | Startupがない場合のみ | — | Startupがあれば無視される |

`timeoutSeconds` の既定1秒はJVMサービスでよく問題になります。G1のFull GC1回、JITコンパイルのスパイク1回で1秒を超えることがあります。そこでLivenessが失敗すると、アプリは正常なのに再起動がかかります。2〜3秒に上げておくほうが安全です。

`successThreshold` が意味を持つのはReadinessだけです。失敗後に何回連続で成功すればReadyに戻すかを決めます。2にすると、ネットワークの瞬断によるエンドポイント登録・解除の往復を減らせます。

```mermaid
flowchart TB
  subgraph START[1 起動]
    S[コンテナ作成] --> SP{Startup Probe}
  end
  subgraph READY[2 トラフィック準備]
    RP{Readiness Probe}
    T[EndpointSliceにIP登録<br/>トラフィック流入]
    NT[EndpointSliceからIP削除<br/>トラフィック遮断]
  end
  subgraph LIVE[3 生存監視]
    LP{Liveness Probe}
    RS[コンテナ再起動]
  end
  SP -- 成功 --> RP
  SP -- 予算超過 --> RS
  RP -- 成功 --> T
  RP -- 失敗 --> NT
  NT -- 回復 --> RP
  T --> LP
  LP -- 失敗 --> RS
```

## 2. Spring Boot 4 ActuatorとAvailability状態

### 2.1 2つの状態機械

Spring Bootはアプリケーションの可用性を2つのenumで管理します。

| インターフェース | 状態 | 意味 |
|---|---|---|
| `ApplicationAvailability.LivenessState` | `CORRECT` / `BROKEN` | アプリ内部の状態が正常か |
| `ApplicationAvailability.ReadinessState` | `ACCEPTING_TRAFFIC` / `REFUSING_TRAFFIC` | トラフィックを受けられるか |

それぞれ `LivenessStateHealthIndicator` と `ReadinessStateHealthIndicator` を通じてHealthIndicatorとして公開されます。`/actuator/health` ではコンポーネントとして見え、独立したHealth Groupとしても公開されます。

```
GET /actuator/health/liveness   → {"status":"UP"}
GET /actuator/health/readiness  → {"status":"UP"}  または 503 {"status":"OUT_OF_SERVICE"}
```

これらのグループは**Kubernetes環境では自動的に有効化**されます。ローカルで同じパスを確認するには `management.endpoint.health.probes.enabled=true` を明示します。`readiness` が `REFUSING_TRAFFIC` のときのHTTPステータスは503です。Readiness Probeは200/503で判定され、Livenessは `BROKEN` のときだけ503になります。

### 2.2 管理ポートを分けたなら /livez・/readyz をメインポートに開く

`management.server.port` でActuatorを分離するとセキュリティ上は有利です。代わりに**プローブが嘘をつけます。** 管理ポートはメインアプリケーションと別のWeb基盤（ポート、コネクションプール、フレームワーク部品）を使うため、メインサーバーが新しい接続を受けられない状態でもプローブは200を返せます。Spring Bootのドキュメントがこの理由で追加パスの公開を勧めています。

```yaml
management:
  server:
    port: 9090
  endpoint:
    health:
      probes:
        enabled: true
        add-additional-paths: true   # メインポートに /livez, /readyz
```

これでkubeletはメインポート（8080）の `/livez` と `/readyz` を見るようになり、判定は実際にトラフィックを受けるサーバー基準になります。

ここに落とし穴が1つあります。グループ単位でパスを直接指定してはいけません。

```yaml
# 危険：その名前のグループを新規作成し、全HealthIndicatorを含めてしまう
management:
  endpoint:
    health:
      group:
        readiness:
          additional-path: server:/readyz
```

このように `additional-path` をグループへ直接書くと、Spring Bootはその名前のグループを**新しく作ります**。`include` が空だと「すべてのHealthIndicatorを含む」と解釈され、ReadinessにDB・Redis・ディスク検査がすべて入り込みます。グループの1つが失敗すれば `/readyz` が失敗し、Podはトラフィックから外れます。1.3節で避けたかった構成そのものです。`additional-path` を使うときは `include: readinessState` を必ず併記するか、上のように `probes.add-additional-paths` を使うのが安全です。

### 2.3 コードから状態を変える

`ApplicationAvailability` を注入すれば、アプリケーション自身が状態を変えられます。

```java
@Component
class MaintenanceMode {

    private final ApplicationAvailability availability;

    MaintenanceMode(ApplicationAvailability availability) {
        this.availability = availability;
    }

    void enter() {
        AvailabilityChangeEvent.publish(availability, ReadinessState.REFUSING_TRAFFIC);
    }

    void exit() {
        AvailabilityChangeEvent.publish(availability, ReadinessState.ACCEPTING_TRAFFIC);
    }
}
```

Livenessは慎重に扱います。`LivenessState.BROKEN` を発行するとK8sがコンテナを再起動します。内部状態が本当に回復不能なときだけ使います。たとえばワーカースレッドプールがデッドロックし、新しい作業を受けられず、自己復旧の道もないなら `BROKEN` が正解です。

起動段階でReadinessを使うパターンもあります。キャッシュのウォームアップや大きな設定のロードが終わるまで `REFUSING_TRAFFIC` を維持すれば、Startup Probeなしでもトラフィックの流入時点を制御できます。このときLivenessは `CORRECT` のままにします。ウォームアップ中だからという理由でアプリを止めては困ります。

### 2.4 Graceful Shutdownと交わる場所

SIGTERMを受けるとSpring Bootは新規リクエストを止め、処理中のリクエストを完了させます。その過程でReadinessは `REFUSING_TRAFFIC` になり、`/actuator/health/readiness` は503を返します。`server.shutdown` はSpring Boot 3.4から既定が `graceful` です。

ただしこの切り替えは**遅い時点**で起きます。kubeletがSIGTERMを送った瞬間、コントロールプレーンはすでにPodをterminatingとしてマークしエンドポイントを外しており、サーバーソケットも閉じ始めています。トラフィックを外す装置としては、Readinessはコントロールプレーンより遅いのです。その差を `preStop` で吸収する方法と、`terminationGracePeriodSeconds` での終了予算の設計は [Graceful Shutdownの実務設計](/ja/posts/graceful-shutdown-design/) にまとめてあります。

## 3. CPU limitは上限ではなく、100msごとに切れるクォータ

### 3.1 cpu.maxが実際に持つ値

cgroup v2でCPU帯域制限は `cpu.max` という1つのファイルです。形式は `$MAX $PERIOD`、単位はマイクロ秒です。既定は `max 100000`、つまり「制限なし、周期100ms」です。

- `limits.cpu: 1` → `100000 100000`
- `limits.cpu: 1.5` → `150000 100000`
- `limits.cpu: 500m` → `50000 100000`
- `limits.cpu: 250m` → `25000 100000`

ここで最も重要な性質があります。**`$MAX` は壁時計の時間ではなく、その周期の間にこのcgroupの全スレッドが全CPUで使ったCPU時間の合計**です。クォータはスレッドが実行可能になるたびにCPUごとのランキューへ断片として配られ、使い切るとそのスレッドは次の周期まで実行できません。これがスロットリングです。

kubelet側の設定も確認しておきます。`cpuCFSQuota`（既定 `true`）がこの執行自体を有効にし、`cpuCFSQuotaPeriod` の既定は `100ms` です。周期を変えるには `CustomCPUCFSQuotaPeriod` ゲートが必要で、値は1msから1sの間でなければなりません。

### 3.2 マルチスレッドアプリでp99が壊れる理由

計算してみます。`limits.cpu: 1`（`100000 100000`）、Tomcatスレッド200、1リクエストがCPUを50ms使うサービスです。

毎秒10件程度ならクォータには触れません。トラフィックが集中し8スレッドが同時に処理すると、このスレッドたちはクォータを分け合います。8つが同時に走れば100msのクォータは**約12.5msで尽きます**。すると残り87.5msの間、8スレッドすべてが停止します。各リクエストはCPU50msを使うのに、壁時計では自分の50msに待ち時間が加算され、130msを超えることがあります。

そのときに観測される指標はこうです。

- 平均CPU使用率：20〜30%（余裕があるように見える）
- `container_cpu_cfs_throttled_periods_total` の比率：60%以上
- p50：60ms、**p99：400ms以上**

「CPUは余っているのになぜ遅いのか」の答えがここにあります。平均は周期全体の余りを見せ、遅延は**クォータが尽きた瞬間**に生まれます。JVMはスレッドが多い分だけ不利です。GCスレッド、JITコンパイラスレッド、プール管理スレッドがリクエスト処理スレッドと同じクォータを分け合います。

GoやNode.jsも同じです。コア数が多く、瞬間的なバーストが大きいワークロードほどクォータの消費が速くなります。100msという周期は人が体感できる停止より長いため、周期境界の停止がそのまま利用者のレイテンシになります。

### 3.3 CPU limitを置かない戦略

そこで多くのチームがCPU limitを外します。**requestだけ置き、limitは空ける**方式です。

| | requestのみ（limitなし） | request = limit（Guaranteed） |
|---|---|---|
| スケジューリング | requestで保証 | requestで保証 |
| 瞬間バースト | ノードの余りを使える | limitで切られる |
| スロットリング | なし | 周期ごとに発生し得る |
| 隣への影響 | バーストが隣の遅延を揺らす | 分離される |
| HPA | requestに対する使用率で拡張 | 同じ |
| リスク | 過密ノードで他を飢えさせる | p99の歪み、不要な再起動 |

requestのみの代償は「隣を揺らし得る」ことです。そのため次の条件と一緒に使います。

- ノードに余裕があり、`kubeReserved`・`systemReserved` でシステム分を確保してある。
- HPAがrequestに対する使用率で拡張するので、requestは実測p95に合わせる。
- バッチや夜間処理などバーストの大きいワークロードは別のノードプールに置く。

limitを残さなければならない場合（マルチテナンシー、課金、分離要件）は、**requestの4〜8倍**が妥当です。1コアrequestに1コアlimitでは常時スロットリングになり、1コアrequestに4コアlimitなら瞬間バーストは通しつつ暴走だけを止められます。

### 3.4 スロットリングの観測

Podの中から直接読めます。

```bash
kubectl exec deploy/order-api -- cat /sys/fs/cgroup/cpu.max
# 100000 100000

kubectl exec deploy/order-api -- cat /sys/fs/cgroup/cpu.stat
# nr_periods 148212
# nr_throttled 92041
# throttled_usec 812344512
```

`nr_periods` は経過した執行周期の数、`nr_throttled` はそのうちスロットリングされた周期の数、`throttled_usec` はスロットリングされた合計時間です。cgroup v2ではすべてマイクロ秒です。v1の `throttled_time` はナノ秒なので単位が違います。

`cpu.stat` のこの5つの帯域フィールドは、**このcgroup自身の上限によるスロットリングだけ**を数えます。親cgroupの上限で止まった時間は含まれません。そこまで見るには `cpu.stat.local` の `throttled_usec` を読みます（カーネルによってはファイルが存在しません）。

PrometheusではcAdvisorの指標で比率を作ります。

```promql
sum by (pod) (rate(container_cpu_cfs_throttled_periods_total[5m]))
  / sum by (pod) (rate(container_cpu_cfs_periods_total[5m]))
```

cAdvisorの性質を1つ。`container_cpu_cfs_*` 系の指標は**CPUクォータが0でないときだけ公開**されます。limitを外したPodではこの指標が消えます。ダッシュボードが空なのを「スロットリングなし」と読まず、「上限そのものがない」と読む必要があります。limitを置かない方針のクラスタでは、ノード単位の指標（`node_cpu_seconds_total`、ノードのload、隣接Podの遅延）で代わりに見ます。

## 4. メモリは圧縮できない

CPUはクォータで「あまり使わせない」ことができますが、確保済みのメモリは取り戻せません。上限を超えればカーネルがプロセスを停止します。Kubernetesのドキュメントもこの違いを明確に書いています。CPU limitはスロットリングで即座に執行され、**メモリlimitはOOM killで反応的に執行**されます。上限を超えても即死せず、カーネルがメモリ圧迫を検知したときに停止します。

### 4.1 OOMKilledとExit 137

cgroupの `memory.max` を超えると、カーネルのOOM Killerがそのcgroup内のプロセスを停止します。kubeletは終了理由を `OOMKilled` として記録し、コンテナは再起動ポリシーに従って再び起動します。

```bash
kubectl describe pod order-api-7d9c9f8b6-2xk4p -n prod
```

```
    Last State:     Terminated
      Reason:       OOMKilled
      Exit Code:    137
      Started:      Fri, 12 Dec 2026 03:11:42 +0900
      Finished:     Fri, 12 Dec 2026 03:41:07 +0900
    Restart Count:  7
```

**Exit code 137はOOM専用ではありません。** 137 = 128 + 9（SIGKILL）です。同じ137が次の場合にも出ます。

| コード | シグナル | よくある原因 |
|---|---|---|
| 137 | SIGKILL | cgroup OOM、`terminationGracePeriodSeconds` 超過によるkubeletの強制終了、`-XX:+ExitOnOutOfMemoryError` |
| 143 | SIGTERM | 正常な終了シグナルで停止（graceful shutdown成功） |
| 139 | SIGSEGV | ネイティブライブラリのクラッシュ |
| 1 | — | アプリケーションが例外で終了 |

見分けるのは `Reason` フィールドです。`OOMKilled` ならcgroup上限超過、`Error` で137なら別の原因（終了猶予の超過、外部からのSIGKILL）です。`reason: Error` に137が付く典型は、`preStop` やドレイン中に終了予算を超えた状況です。これをメモリリークと誤診すると、ヒープを増やしながら同じ地点に戻ってきます。

もう1つ。Podのイベントに `OOMKilled` がないのに再起動が繰り返されるなら、cgroupではなく**ノードレベルのOOM**やランタイムの問題を見ます。`kubectl get events` とノードの `dmesg` を一緒に確認します。

### 4.2 JVMヒープの予算

JVMはコンテナを認識します（JDK 10以降、8u191にバックポート）。`UseContainerSupport` が既定で有効になり、`-Xmx` を指定しなければcgroup上限の一定割合が最大ヒープになります。

| フラグ | 既定値 | 意味 |
|---|---|---|
| `-XX:MaxRAMPercentage` | 25 | 利用可能メモリに対する最大ヒープの割合 |
| `-XX:InitialRAMPercentage` | 1.5625 | 初期ヒープの割合 |
| `-XX:MinRAMPercentage` | 50 | ごく小さいメモリ（約256MB以下）で代わりに使う割合 |

既定の25%は保守的です。1GiB上限ならヒープは256MiBで、768MiBが遊びます。一方、よく推奨される70〜75%をそのまま当てると、次の項目が残りの25〜30%に収まらなければなりません。

| 項目 | 目安 | 備考 |
|---|---|---|
| Metaspace | 80〜150MiB | クラス数に比例、既定の上限なし |
| スレッドスタック | 1MiB × スレッド数 | 200スレッドで200MiBを予約 |
| Direct ByteBuffer | 最大ヒープまで | `MaxDirectMemorySize` の既定は最大ヒープ |
| Code Cache | 50〜250MiB | JITコンパイル結果 |
| GC構造 | ヒープの数% | G1のカードテーブル・リメンバードセット |
| JVM C++ヒープ・malloc | 数十MiB | Native Memory Trackingで確認 |
| Page Cache | 可変 | ファイル読み取り、コンテナcgroupに計上 |

1GiB上限で `MaxRAMPercentage=70` ならヒープは716MiB、残りは308MiBです。ここにスレッドスタック200MiBが入ると、ほかの項目に残るのは100MiBほどです。負荷が集まってスタックの常駐が増え、Directバッファが膨らむと上限を超え、コンテナはOOMKilledになります。ヒープにOutOfMemoryErrorが出ずにコンテナだけが死ぬなら、まずこの構造を疑います。

```mermaid
flowchart TB
  L[memory.max<br/>コンテナのメモリ上限] --> H[Heap<br/>MaxRAMPercentage]
  L --> NH[Non-Heap]
  L --> PC[Page Cache]
  NH --> M[Metaspace]
  NH --> TS[スレッドスタック<br/>1MiB x スレッド数]
  NH --> D[Direct ByteBuffer]
  NH --> CC[Code Cache・GC構造]
  NH --> N[JVM C++ヒープ・malloc]
  H --> SUM[常駐の合計]
  NH --> SUM
  PC --> SUM
  SUM -- 上限超過 --> K[カーネルOOM Killer]
  K --> E[Exit 137・OOMKilled]
```

そのため実務では上限に応じてヒープ比率を変えます。

- 512MiB〜1GiB：`MaxRAMPercentage=60〜65`、スレッドも削る（Tomcatの `threads.max` を50以下、または仮想スレッド）
- 2GiB：`MaxRAMPercentage=70`
- 4GiB以上：`MaxRAMPercentage=70〜75`、`-XX:MaxMetaspaceSize` も併記

スレッドを多く使うサービスなら、仮想スレッドがスタック予算を大きく減らします。Spring Boot 4で1行で有効にする方法とpinningの注意点は [Spring Boot 4の仮想スレッド](/ja/posts/spring-boot-4-virtual-threads/) にまとめています。

### 4.3 診断の順序

OOMKilledに出会ったとき、順序を決めておくと時間が縮みます。

1. **終了理由を先に見る。** `kubectl describe` の `Last State.Reason` が `OOMKilled` か確認します。137という数字だけで判断しません。
2. **何が上限を超えたか見る。** `memory.current` と `memory.max` を比べ、`memory.stat` で `anon` と `file` を分けます。`anon` が上限に近く `file` が小さければ実使用、`file` が大きければページキャッシュが原因かもしれません。
3. **ワーキングセットで見る。** cAdvisorの `container_memory_working_set_bytes` は `usage - inactive_file` です。上限との比較はこの値で行います。
4. **JVMの内側を見る。** `jcmd <pid> GC.heap_info` でヒープ使用量、`jcmd <pid> VM.native_memory summary`（NMT有効時）でネイティブ分を確認します。distrolessのJREイメージには `jcmd` がないため、診断用イメージか一時コンテナを付けます。
5. **傾向を見る。** 再起動前数時間のヒープとワーキングセットのグラフを見ます。のこぎり型ならGCは正常で上限が小さい、右肩上がりならリークです。

```promql
container_memory_working_set_bytes{container="app"}
  / on(pod) kube_pod_container_resource_limits{resource="memory"}
```

この比率が0.9を超えるPodがあれば、次のデプロイ前に上限を上げるかヒープ比率を下げます。

### 4.4 K8s 1.37のMemoryQoS

Kubernetes 1.37（2026-08-26リリース）でMemoryQoSがBetaに昇格し、**既定で有効**になりました。ただしアップグレードが既存ワークロードの挙動を変えないように設計されています。

- `MemoryQoS` ゲートは有効ですが、`memoryThrottlingFactor` の既定が `nil` のため `memory.high` は書き込まれません。ドキュメントの表現では「ゲートを有効にするだけではノードに何の変化も起きない」です。
- `memoryReservationPolicy` の既定は `None` で、`memory.min`・`memory.low` も書き込まれません。

明示的に有効にすると次のようになります。

| 設定 | 対象 | 効果 |
|---|---|---|
| `memoryThrottlingFactor: 0.9` | Burstable・BestEffort | `memory.high` で上限前に割り当てを遅らせる |
| `memoryReservationPolicy: TieredReservation` | Guaranteed | `memory.min` = request、カーネルは回収不可 |
| `memoryReservationPolicy: TieredReservation` | Burstable | `memory.low` = request、優先的に保持 |
| — | BestEffort | 保護なし |

`memory.high` は次の式で計算されます。

```
memory.high = requests + memoryThrottlingFactor × (limits - requests)
```

256MiB request、1GiB limit、factor 0.9なら約947MiBです。上限に達する前にカーネルが割り当てを遅くし、OOM killを先送りします。GuaranteedのPodはrequestとlimitが等しいため `memory.high` は設定されません。

注意点が3つあります。

- **`TieredReservation` はノード全体のポリシーです。** GuaranteedのPodはすべて `memory.min`、BurstableのPodはすべて `memory.low` を受け取り、Pod単位で切り替えられません。さらに `memory.min` はページキャッシュも含めて計算されるため、大きなファイルを読むPodが、隣が回収できたはずのメモリを保持します。
- **Guaranteedに `TieredReservation` を使うと `memory.min` が `memory.max` と等しくなります。** ページキャッシュを回収できなければ上限に先に達してOOMになります。ページキャッシュの余裕を上限に含めて設計します。
- カーネル5.9以上を推奨します。それより古いカーネルでは `memory.high` スロットリングにlivelockのバグがあり、kubeletが警告を出します。

既定が `nil`・`None` である点は運用上重要です。1.37に上げただけでメモリスロットリングがかかることはなく、逆に有効化していた場合は、アップグレード後も維持されるよう `memoryThrottlingFactor` を明示しているか確認します。

### 4.5 In-Place Pod Resize

リソースを変えるためにPodを消して作り直す時代は終わりました。In-Place Pod Resizeは1.27でアルファ、1.33でベータを経て**1.35でGA**になりました。

```bash
kubectl patch pod order-api-7d9c9f8b6-2xk4p -n prod \
  --subresource resize \
  --type merge \
  -p '{"spec":{"containers":[{"name":"app","resources":{"requests":{"memory":"1536Mi"},"limits":{"memory":"1536Mi"}}}]}}'
```

- `spec.containers[].resources` が「望む値」、`status.containerStatuses[].resources` が「実際に適用された値」です。
- コンテナの `resizePolicy.restartPolicy` が `NotRequired` なら再起動せずcgroupだけ更新します。`RestartContainer` なら再起動します。
- 1.35で**メモリlimitの減額が可能**になりました。kubeletは現在の使用量が新しい上限を下回るときだけ適用しますが、この検査はbest-effortです。
- 余裕がなく先送りされたresizeは `PodResizePending`（`Infeasible`・`Deferred`）として状態を残し、PriorityClass、QoSクラス、先送りされた時間の順に再試行されます。
- **QoSクラスが変わるresizeはadmissionで拒否**されます。requestとlimitの関係を変えるパッチは通りません。

Pod単位リソース（`spec.resources`）は1.34でベータ、Pod単位のin-place resizeは1.36でベータです。サイドカーが多いPodで、コンテナごとの値を個別に計算せずに済みます。

運用の自動化も追いつきました。VPAの `InPlaceOrRecreate` モードはVPA 1.6.0でGAになり、in-placeが不可能なときだけPod再作成にフォールバックします。ただしメモリlimitの減額は `PreferNoRestart` ポリシーでは未対応のため再作成に落ち、QoSクラスが変わる更新は失敗します。

## 5. デプロイと障害でトラフィックが動く順序

Probe設定が正しいかを確認する最良の方法は、**トラフィックがいつ入り、いつ外れるかを図にすること**です。

```mermaid
sequenceDiagram
  participant D as Deployment
  participant KL as kubelet
  participant APP as Spring Boot Pod
  participant ES as EndpointSlice
  participant ING as Ingress / Service
  D->>KL: 新しいPodをスケジュールしコンテナ作成
  KL->>APP: プロセス開始
  Note over KL,APP: Startup成功までLivenessとReadinessは動かない
  KL->>APP: Startup Probe GET /livez
  APP-->>KL: 200 OK
  KL->>APP: Readiness Probe GET /readyz
  APP-->>KL: 200 OK ACCEPTING_TRAFFIC
  KL->>ES: Ready条件 true
  ES->>ING: エンドポイント一覧にIPを追加
  ING->>APP: トラフィック流入
  Note over APP: DB遅延でスレッドが飽和
  KL->>APP: Readiness Probe
  APP-->>KL: 503 REFUSING_TRAFFIC
  KL->>ES: Ready条件 false
  ES->>ING: エンドポイントからIPを削除
  ING->>APP: 新規トラフィック停止
  KL->>APP: Liveness Probe
  APP-->>KL: 200 OK 再起動なし
  Note over ES,APP: DB回復後に200で自動復帰
```

読み取る点は4つです。

- Startupが終わるまでLivenessも動きません。そのため遅い起動が再起動につながりません。
- Readinessが失敗してもPodは生きています。トラフィックだけが外れ、Livenessは200を返し続けます。この分離が「DB障害が再起動の嵐になる」ことを防ぎます。
- エンドポイント削除は非同期です。Readinessが503を返した後も数秒は遅れて届くリクエストがあります。この残りはアプリが処理するか、上位のリトライが吸収します。リトライ設計は [サーキットブレーカーとリトライの実務設計](/ja/posts/circuit-breaker-and-retry-design/)、階層ごとのタイムアウト予算は [タイムアウトとコネクションプールの実務設計](/ja/posts/timeout-and-connection-pool-design/) にまとめています。
- Livenessが200を返している間は何も起きません。これが正常です。再起動は最後の手段であるべきです。

## 6. そのまま使う本番マニフェスト

### 6.1 Deployment

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: order-api
  namespace: prod
spec:
  replicas: 4
  minReadySeconds: 10
  strategy:
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0
  selector:
    matchLabels:
      app: order-api
  template:
    metadata:
      labels:
        app: order-api
    spec:
      terminationGracePeriodSeconds: 60
      securityContext:
        runAsNonRoot: true
        runAsUser: 10001
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: app
          image: registry.example.com/order-api:1.9.0
          ports:
            - name: http
              containerPort: 8080
          env:
            - name: JAVA_TOOL_OPTIONS
              value: >-
                -XX:MaxRAMPercentage=70
                -XX:InitialRAMPercentage=70
                -XX:+ExitOnOutOfMemoryError
                -XX:NativeMemoryTracking=summary
                -XX:+HeapDumpOnOutOfMemoryError
                -XX:HeapDumpPath=/tmp
          resources:
            requests:
              cpu: 500m
              memory: 1Gi
            limits:
              memory: 1Gi          # CPU limitは置かない
          startupProbe:
            httpGet:
              path: /livez
              port: http
            periodSeconds: 5
            failureThreshold: 24   # 起動予算は最大120秒
            timeoutSeconds: 2
          livenessProbe:
            httpGet:
              path: /livez
              port: http
            periodSeconds: 10
            timeoutSeconds: 2
            failureThreshold: 3
          readinessProbe:
            httpGet:
              path: /readyz
              port: http
            periodSeconds: 5
            timeoutSeconds: 2
            failureThreshold: 2
          lifecycle:
            preStop:
              exec:
                command: ["/bin/sh", "-c", "sleep 5"]
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
```

このマニフェストで意図的に選んだ値です。

- **メモリrequest = limit。** メモリだけは予測可能な境界が必要です。OOMの地点がノード状況で揺れると診断できません。
- **CPU limitなし。** 3.3節の理由です。request 500mがスケジューリングとHPAの基準です。
- **StartupとLivenessが同じ `/livez`。** 判定基準を1つに保ちます。
- **Readinessは `failureThreshold: 2`、`periodSeconds: 5`。** 約10秒でトラフィックが外れます。3回・10秒周期なら30秒かかります。
- **`minReadySeconds: 10`。** Ready直後に落ちるPodがロールアウトを通り抜けないようにします。
- **`preStop sleep 5`。** エンドポイント削除の伝播を吸収します。経路がALBならより長く取ります。
- **`-XX:+ExitOnOutOfMemoryError`。** ヒープが壊れたとき半死の状態でトラフィックを受けず即座に終了し、Kubernetesが早く入れ替えます。

### 6.2 application.yaml

```yaml
server:
  shutdown: graceful              # Boot 3.4以降の既定
  tomcat:
    threads:
      max: 50                     # 1GiB上限でスタック予算を確保
spring:
  lifecycle:
    timeout-per-shutdown-phase: 25s
management:
  endpoint:
    health:
      probes:
        enabled: true
        add-additional-paths: true   # メインポートに /livez, /readyz
      group:
        readiness:
          include: readinessState    # DB・Redisは入れない
  endpoints:
    web:
      exposure:
        include: health
```

`threads.max: 50` は好みではなく予算です。200スレッドならスタックだけで200MiBを予約します。1GiB上限でヒープ700MiBを使うなら、スレッドを削るか仮想スレッドへ移す必要があります。

### 6.3 QoS 3クラスの比較

| | Guaranteed | Burstable | BestEffort |
|---|---|---|---|
| 条件 | 全コンテナのcpu・memory request = limit | Guaranteedでなく、1つ以上のrequestかlimitがある | cpu・memoryのrequest・limitがすべてない |
| 追い出し順 | 最後 | 2番目 | 最初 |
| 利点 | 予測可能、分離、static CPUポリシー利用可 | 柔軟、ノードの余力を活用 | 設定が簡単 |
| 欠点 | バースト不可、常時スロットリング、メモリ余裕なし | 隣に影響し得る | 圧迫時に最初に落ちる |
| 向くワークロード | DBプロキシ、決済、遅延に敏感なサービス | 一般的なWeb API（推奨：memory request = limit、CPU limitなし） | バッチ実験、本番は非推奨 |

実務で最もバランスが良いのは **Burstable + memory request = limit + CPU limitなし** です。メモリは予測可能に、CPUはバーストを許し、追い出し順ではGuaranteedの次になります。

もう1つ。QoSクラスはPod作成時に決まり、寿命の間変わりません。そのためrequestとlimitの関係を変えるin-place resizeはadmissionで拒否されます。意図したクラスになるかは次で確認します。

```bash
kubectl get pod -n prod -l app=order-api \
  -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.status.qosClass}{"\n"}{end}'
```

## 7. デプロイ前のチェックリスト

- [ ] Startup Probeがあり、起動予算（`failureThreshold × periodSeconds`）が実測の2倍か
- [ ] LivenessとStartupが同じエンドポイントを見ているか
- [ ] LivenessにDB・Redis・外部APIの検査が入っていないか（`/actuator/health` 全体を使っていないか）
- [ ] Readinessグループに `readinessState` だけが入っているか（`additional-path` をグループへ直接書いていないか）
- [ ] 管理ポートを分離したなら `/livez`・`/readyz` がメインポートに開いているか
- [ ] `timeoutSeconds` が既定の1秒のままでなく、JVMのGCポーズに耐えるか
- [ ] CPU limitを置いたならrequestの4倍以上か、スロットリング比率をダッシュボードで見ているか
- [ ] メモリrequest = limitか、`MaxRAMPercentage` とスレッド数・Directバッファが上限に収まるか
- [ ] OOMKilledと「137だがOOMではない」終了を区別して見ているか
- [ ] `terminationGracePeriodSeconds` がpreStop + ドレイン + ワーカー終了より大きいか
- [ ] HPAを使うならrequestが実測p95に合っているか

このチェックリストの半分はProbe、半分はリソースです。どちらも数行のYAMLですが、間違った値はデプロイのたびに502と未明の再起動として戻ってきます。Probeは**トラフィックをいつ入れていつ外すか**を決める装置であり、リソースは**そのトラフィックを処理する余裕**を決める値です。2つの軸を別々に設計し、指標で確認し、必要ならin-place resizeで調整する順序が、実務で最も痛みの少ない進め方です。

あわせて読みたい記事です。終了順序と502は [Graceful Shutdownの実務設計](/ja/posts/graceful-shutdown-design/)、階層ごとのタイムアウトとプールサイジングは [タイムアウトとコネクションプールの実務設計](/ja/posts/timeout-and-connection-pool-design/)、障害伝播を断つ仕組みは [サーキットブレーカーとリトライの実務設計](/ja/posts/circuit-breaker-and-retry-design/) で続きます。
