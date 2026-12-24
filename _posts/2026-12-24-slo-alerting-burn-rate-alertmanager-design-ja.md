---
layout: post
title: "SLOとアラート実務設計 — Error Budget、Multi-Burn-Rate、Prometheus 3.17、Alertmanager"
summary: "Google SRE WorkbookのMulti-Window Multi-Burn-Rateを軸に、Error Budgetの計算、Prometheus 3.17の記録・アラートルール、Sloth v0.16.0によるSLOのコード化、Alertmanager 0.35.1のルーティングと抑制をまとめます。"
image: /img/og/slo-alerting-burn-rate-alertmanager-design-ja.png
image_alt: "SLOとアラート実務設計 — Error Budget、Multi-Burn-Rate、Prometheus 3.17、Alertmanager"
category: 開発
lang: ja
ref: slo-alerting-burn-rate-alertmanager-design
permalink: /ja/posts/slo-alerting-burn-rate-alertmanager-design/
---

<dl class="facts">
  <div><dt>Prometheus</dt><dd>3.17.0</dd></div>
  <div><dt>Alertmanager</dt><dd>0.35.1</dd></div>
  <div><dt>Page 高速</dt><dd>14.4<small>×</small></dd></div>
  <div><dt>Sloth</dt><dd>v0.16.0</dd></div>
</dl>

アラートは「マシンが忙しい」ではなく「利用者が実際に困っている」ことを知らせるべきです。それなのに多くのチームがCPU 80%のような原因指標にページを設定し、障害時には無関係な通知を何十件も追いながら原因を探します。SLOベースのアラートは、利用者体験を比率として測ったSLIに目標（SLO）を置き、許容された失敗量であるError Budgetが普段より速く減っている瞬間にだけ人を呼びます。アラートの基準が「リソースがどれだけ埋まったか」から「この速度で約束した可用性を守れるか」に変わります。

2026年12月第4週時点のバージョンは次のとおりです。Prometheusは`3.17.0`（2026-12-10）が最新安定版で、1年間サポートのLTSライン3.13は`3.13.7`（2026-12-09）です。Alertmanagerは`0.35.1`（2026-11-24）、SLOルール生成ツールのSlothは`v0.16.0`（2026-04-04）が最新です。Prometheus 3.17.0はアラートラベルと`ALERTS`系から予約スキーマラベル`__type__`・`__unit__`を取り除き（#20407）、記録ルールに`metadata`ブロック（#20243）を追加しました。Alertmanager 0.35.1はHTTPサーバーのidle timeoutを90秒から6分に延ばし、Prometheusの5分クライアントidle timeoutより長く保ちます（#5744）。0.35.0は`--auto-gomemlimit`を独立したフラグに昇格させました（#5464）。

本記事は**Prometheus 3.17.0 / LTS 3.13.7、Alertmanager 0.35.1、Sloth v0.16.0**を基準に、本番導入前に決めておく設計を六つの観点で整理します。

1. なぜ症状ベースのアラートとSLOが必要か — 原因指標とアラート疲れ、SLI・SLO・Error Budgetの定義
2. Multi-Window Multi-Burn-Rate — バーンレートの式、4つのウィンドウ、99.9%・99.95%・99.99%の予算計算、低トラフィックの罠
3. Prometheus 3.17の記録・アラートルール — `level:metric:operations`、ラベル不一致・分母0、3.17のラベル整理
4. Sloth v0.16.0とOpenSLO — スペックからのルール生成、生成されるルールの構造、K8s transformer plugin
5. Alertmanager 0.35.1 — ルーティングツリー、グループ化の時間、抑制と`equal`の罠、無音区間、0.35.xの変更
6. オンコール運用とチェックリスト — Watchdog、ランブック・ダッシュボードの注釈、アラート疲れの見直し、12項目のチェックリスト

## 1. なぜ症状ベース（symptom-based）のアラートとSLOが必要か

### 1.1 原因ベースのアラートの罠

「ノードのCPU使用率が80%を超えたらページ」というルールは作りやすく、見た目も説得力がありますが、両方向に間違っています。CPUが80%でもリクエストは遅延なく処理できているかもしれませんし（ただトラフィックが多いだけ）、逆に応答遅延が普段の10倍になっていてもCPUは40%かもしれません（DBのロック、外部依存の遅延、スレッドプールの枯渇）。原因指標は「システムが忙しい」とは言いますが、「利用者が苦しんでいる」とは直接言いません。

もっと大きなコストはアラート疲れです。対応するものが何もないページが繰り返されると、オンコール担当者はページを無視したり音を消したりするようになり、深夜に本当の障害が起きたときの反応が遅れます。ページは緊急で、対応可能で、実際に利用者へ影響が出ているときだけ鳴るべきです。原因指標をなくすのではなく、役割を分けます。**症状はアラートへ、原因はダッシュボード・ログ・トレースへ**です。指標構造とログ設計は[構造化ログとメトリクスの実務設計](/ja/posts/structured-logging-and-metrics-design/)、リクエスト単位の原因追跡は[OpenTelemetry分散トレーシング設計](/ja/posts/opentelemetry-distributed-tracing-design/)で続けて読めます。

### 1.2 SLI、SLO、Error Budget、SLA

| 用語 | 意味 | 例 |
|---|---|---|
| SLI | 利用者体験の品質を比率で測った値 | 直近5分のHTTPリクエストのうち5xx以外の応答の割合 |
| SLO | SLIに対する目標と測定期間 | 30日ローリングで99.9% |
| Error Budget | 1 − SLO。その期間に許容される失敗量 | 0.1% = 30日のうち43分12秒 |
| SLA | 対外契約と補償条件 | 月間可用性99.5%、未達ならクレジット |

SLAは顧客との約束で、SLOは社内の運用目標です。ふつうSLOはSLAより厳しく設定します。SLAが99.5%でSLOも99.5%なら、予算を使い切った時点が契約違反の時点になり、対応の余地がありません。SLOを99.9%にしておけば、99.5%に届く前に予算が底をつきかけたことを知らせてくれます。

Error Budgetは「失敗してよい量」というより、**変更と実験に使える予算**です。予算が残っていればデプロイと機能開発を続け、尽きたら信頼性作業に集中します。この運用ルール（Error Budgetポリシー）がなければ、SLOはダッシュボード上の数字で終わってしまいます。

### 1.3 良いSLIと悪いSLI

SLIは必ず**比率**で書きます。分子は利用者にとって良かったイベント（または悪かったイベント）、分母はその時間帯の有効イベント数です。

| SLIの種類 | 良いイベント | 有効イベント |
|---|---|---|
| 可用性 | `status`が5xxでないHTTP応答 | ポリシーで除外していないすべてのHTTP応答 |
| 遅延 | 300ms以内に完了したHTTP応答 | すべてのHTTP応答 |
| 鮮度 | 最終同期から5分以内のサンプル | 1分ごとに収集したスナップショットのサンプル |

遅延を「平均応答時間250ms」のように平均で測ってはいけません。平均は裾の遅いリクエストを隠してしまうので、「300ms以内に終わったリクエストの割合」のように利用者が良いと感じるしきい値を基準に比率を作ります。4xxをエラーに数えるか、429（レート制限）をエラーに数えるかもポリシーで決めます。たとえばSlothのドキュメントの例では5xxと429を合わせてエラーとしています。クライアントの誤りによるリクエストを除外するような規則を決めるときは、分子と分母に同じ基準を適用しないと比率が歪みます。

測定ポイントも決めます。ロードバランサーやAPIゲートウェイで測れば顧客が実際に体験している値になり、アプリケーション内部で測ればデバッグに有利です。両者の数字が違う場合は、顧客視点（SLO）と内部原因（SLI）を両方ダッシュボードに置き、**アラートは顧客視点**に付けます。SLIは最初からたくさん作る必要はありません。可用性と遅延の二つで始め、サービスの特性に合わせて一つずつ増やすほうがアラートを解釈しやすくなります。

### 1.4 症状ベースのアラートの構造

SLOアラートはふつう三つの層に分けます。

- **Page**：Error Budgetが数時間で尽きる速度で減っている、いま人が起きて対応すべきアラート。
- **Ticket**：予算が何日かにかけてじわじわ減っているアラート。次の営業日に処理でき、ページは鳴らしません。
- **Watchdog**：アラートのパイプライン自体が生きているという合図。この合図が止まったらPrometheusやAlertmanagerが壊れたと判断します。

```mermaid
flowchart TB
  A["利用者リクエスト<br/>5xx · 遅延"] --> B["SLIの元指標<br/>http_requests_total"]
  B --> C["Recording Rule<br/>slo:sli_error:ratio_rate5m"]
  C --> D["バーンレートのアラートルール<br/>Prometheus 3.17"]
  D -->|"ALERTS 時系列"| E["Alertmanager 0.35.1<br/>ルーティング · グループ化 · 抑制 · 無音"]
  E -->|"page"| F["オンコールへのページ<br/>PagerDuty · 電話"]
  E -->|"ticket"| G["Slack · 課題トラッカー<br/>次の営業日"]
  E -->|"Watchdog"| H["外部のDead Man's Switch"]
  I["原因指標<br/>CPU · メモリ · キュー深さ"] -.-> J["ダッシュボード · トレース<br/>原因の診断用"]
  B -.-> J
```

この構造では、PrometheusはSLI比率を記録し、バーンレートが基準を超えたかだけを判定します。「誰に、まとめて、いつ、どのアラートを抑制して」送るかはAlertmanagerが担当します。役割を分けておけば、SLOの基準を変えてもAlertmanagerのルーティングに触れる必要はありません。

## 2. Multi-Window Multi-Burn-Rate（MWMBR）

### 2.1 単一ウィンドウと`for`の罠

Google SRE Workbookの「Alerting on SLOs」は、アラートルールを何度も書き直しながら、単一ウィンドウの限界を示します。

1. **短いウィンドウのエラー率しきい値**（10分ウィンドウでSLO基準の0.1%超）：検知は0.6秒（100%障害時）と速いものの、10分間0.1%のエラーでもアラートが鳴ります。消費したError Budgetは月間予算の0.02%にすぎません。このアラートが1日に144回鳴ってもSLOは守れるので、精度が低いのです。
2. **ウィンドウを広げる**（30日予算の5%を36時間ウィンドウで）：精度は上がりますが、解除（reset）時間が36時間です。100%障害なら2分で鳴り、問題が終わっても36時間鳴り続けます。長いウィンドウはメモリやI/Oのコストも大きくなります。
3. **`for`で継続時間を付ける**（1分ウィンドウ + `for: 1h`）：100%障害も1時間後にしか鳴らず、0.2%障害と同じ検知時間になります。その1時間で30日予算の140%を消費します。指標が一瞬でもSLO内に戻るとタイマーがリセットされるため、10分ごとに5分間100%エラーが続くサービス（予算の35%を消費）は一度も鳴りません。WorkbookはSLOアラートの条件に`for`（duration）を使わないよう勧めています。
4. **バーンレート（burn rate）**：エラーがSLOに対してどれだけ速く予算を燃やしているかで表せば、ウィンドウを短く保ちながら「どれだけ大きな予算を使ったか」を基準にできます。

### 2.2 バーンレートの式

バーンレートは、観測されたエラー率を許容エラー率で割った値です。

- `バーンレート = 観測エラー率 ÷ (1 − SLO)`
- 99.9% SLO（許容エラー率0.1%）でエラー率が0.1%のままならバーンレートは1で、30日ウィンドウの終わりに予算をちょうど使い切ります。
- バーンレートがNなら、予算は`30日 ÷ N`で底をつきます。
- アラートが鳴るまでに消費した予算の割合は`バーンレート × ウィンドウ長 ÷ SLO期間`です。つまりウィンドウ長を決めれば、「予算の何%を許容するか」からバーンレートのしきい値がそのまま出ます。

| バーンレート | 99.9% SLOでのエラー率 | 予算尽きるまで | 用途 |
|---|---|---|---|
| 1× | 0.1% | 30日 | 30日ウィンドウをちょうど使い切る速度 |
| 3× | 0.3% | 10日 | Ticket高速の基準 |
| 6× | 0.6% | 5日 | Page低速の基準 |
| 14.4× | 1.44% | 約50時間 | Page高速の基準 |
| 100× | 10% | 7.2時間 | |
| 1000× | 100% | 約43分 | 完全障害 |

たとえば14.4×が1時間続くと30日期間の2%（14.4時間 ÷ 720時間）を使います。6×が6時間続けば5%、1×が3日続けば10%です。この三つが「短いウィンドウで速く鳴らすか、長いウィンドウで遅く鳴らすか」を分ける根拠になります。

### 2.3 99.9%、99.95%、99.99%のError Budget

30日（43,200分）基準で計算すると次のとおりです。

| SLO | 許容エラー率 | 30日のError Budget | 100万リクエストあたりの許容失敗 | 1×バーンレートのエラー率 |
|---|---|---|---|---|
| 99.9% | 0.1% | 43分12秒 | 1,000件 | 0.1% |
| 99.95% | 0.05% | 21分36秒 | 500件 | 0.05% |
| 99.99% | 0.01% | 4分19秒 | 100件 | 0.01% |

9が一つ増えるたびに予算は10分の1になります。99.99%（four nines）は月に4分ほどしかないので、デプロイ時の再起動一回で予算を大きく削ります。バーンレートのしきい値も許容エラー率に比例するため、同じ14.4×でも99.9%なら1.44%、99.99%なら0.144%のエラー率で鳴ります。ルールの`14.4 * 0.001`にある`0.001`は、必ずそのSLOの`1 − SLO`に置き換えます。

### 2.4 4つのウィンドウ — 長いウィンドウと短いウィンドウ

SRE WorkbookのTable 5-8が推奨する開始値は三行（Page高速 1h/5m/14.4×/2%、Page低速 6h/30m/6×/5%、Ticket低速 3d/6h/1×/10%）で、同じ節の例示式とSlothの標準30日ウィンドウにはTicket高速（1d/2h/3×/10%）も入っています。実務では次の四つを標準にして、サービス特性に合わせて調整します。

| 等級 | 長いウィンドウ | 短いウィンドウ | バーンレート | 発火時の予算消費 | 99.9%のしきい値エラー率 |
|---|---|---|---|---|---|
| Page — 高速 | 1h | 5m | 14.4× | 2% | 1.44% |
| Page — 低速 | 6h | 30m | 6× | 5% | 0.6% |
| Ticket — 高速 | 1d | 2h | 3× | 10% | 0.3% |
| Ticket — 低速 | 3d | 6h | 1× | 10% | 0.1% |

短いウィンドウは長いウィンドウの1/12にするのがWorkbookの指針です（5m/1h、30m/6h、2h/1d、6h/3d）。条件は**長いウィンドウでも基準を超え、短いウィンドウでもいま基準を超えていること**です。長いウィンドウは「どれだけ大きな予算が危険か」を見て、短いウィンドウは「いまも燃え続けているか」を見ます。そのためエラーが止まると短いウィンドウが先に基準を下回り、アラートが素早く解除されます。Workbookの例（15%のエラーが10分間、99.9% SLO）では、マルチウィンドウのアラートは5分で発火し、エラー停止の5分後（15分時点）に解除されますが、1時間の単一ウィンドウは同じ5分に発火してから停止の60分後（70分時点）まで鳴り続けます。

```mermaid
flowchart TB
  subgraph S1["単一ウィンドウ · 1hエラー率が14.4×基準"]
    direction TB
    A0["0分 · 15%エラー開始"] --> A1["5分 · 1h平均が基準超え → 発火"]
    A1 --> A2["10分 · エラー停止"]
    A2 --> A3["70分 · 1h平均が下がる → 解除"]
  end
  subgraph S2["マルチウィンドウ · 1h長期 + 5m短期"]
    direction TB
    B0["0分 · 15%エラー開始"] --> B1["5分 · 1hと5mの両方が基準超え → 発火"]
    B1 --> B2["10分 · エラー停止"]
    B2 --> B3["15分 · 5m平均が下がる → 解除"]
  end
```

もう一つ覚えておく点は、予算10%の消費は5%と2%の条件も同時に満たすことです。Workbookはこのときアラートが複数鳴る可能性を警告しています。同じ等級の高速・低速条件は一つのルールの`or`でまとめ（3.3節の例）、等級間の重複はAlertmanagerのグループ化や抑制で扱います。

### 2.5 低トラフィックサービスの罠

比率SLIは分母が小さいと一件の失敗が巨大になります。Workbookの例のように1時間あたり10件しかリクエストがないサービスでは、1件失敗すると1時間のエラー率が10%になります。99.9% SLOではこの1件が30日予算の13.9%を食い、そのままPageの条件を超えます。このサービスは月に7件の失敗しか許されません。一時的で対応する価値の低い失敗一件のために深夜に起きることになります。

低トラフィックのサービスでは次を組み合わせます。

- **最低トラフィックのガード**：アラート式に`and sum(rate(http_requests_total{service="..."}[5m])) > 1`のような分母の下限を置き、トラフィックがほぼないときはページしません。代わりに下限を下回る間の障害はWatchdogや合成モニタリングが拾う必要があります。
- **合算とウィンドウ調整**：エンドポイントやインスタンスを合算して分母を大きくするか、ウィンドウを長くします。ただし解除時間は長くなります。
- **等級を下げる**：1件の失敗が予算を大きく食うなら、PageではなくTicketやメールにし、合成プローブ（定期的な外部呼び出し）で別の可用性SLIを置きます。
- **データなしの扱い**：リクエストが0なら`rate()`は空の結果を返し、`0/0`はNaNなのでアラートは鳴りません。「アラートがない」は「正常」を意味しません。データなしはWatchdogや`absent_over_time()`のような別ルールで扱います。

低トラフィックでも基準をうまく選ぶには、負荷試験でSLIのしきい値と遅延分布を先に確認しておくとよいでしょう。[k6・Gatlingによる負荷テスト設計](/ja/posts/load-testing-k6-gatling-design/)では、SLOを試験の基準にする方法を続けて扱っています。

## 3. Prometheus 3.17の記録ルールとアラートルール

### 3.1 Recording Ruleの名前と比率の集計

Prometheus公式のベストプラクティスは、記録ルールの名前を`level:metric:operations`にします。`level`は集計レベル（結果に残るラベル）、`metric`は元の指標名（カウンターに`rate()`・`irate()`を使うときは`_total`を取る）、`operations`は新しい演算から書きます。比率は`_per_`で分子と分母をつなぎ、演算名を`ratio`にします。たとえば`job:request_failures_per_requests:ratio_rate5m`のように書きます。

重要な規則は三つです。

- **分子と分母を別々に集計してから割ります。**比率の平均や平均の平均を取ってはいけません。
- **分子と分母に同じ`by (...)`ラベルを使います。**そうしないと除算がマッチしません。
- **`without (...)`で集計から外すラベルを明示します。**`job`のような有用なラベルを残し、不要な`instance`や`path`を外します。

以下は`payments-api`の可用性SLIを8つのウィンドウで記録する例のうち、2つだけを示したものです。同じ指標名をウィンドウごとに違う`window`ラベルで区別します（実際のスペックでは5m、30m、1h、2h、6h、1d、3d、30dのすべてを作ります）。

```yaml
groups:
  - name: slo-payments-api
    interval: 30s
    rules:
      - record: slo:sli_error:ratio_rate5m
        expr: |
          sum by (service) (rate(http_requests_total{service="payments-api", status=~"5.."}[5m]))
          /
          sum by (service) (rate(http_requests_total{service="payments-api"}[5m]))
        labels:
          window: 5m
      - record: slo:sli_error:ratio_rate1h
        expr: |
          sum by (service) (rate(http_requests_total{service="payments-api", status=~"5.."}[1h]))
          /
          sum by (service) (rate(http_requests_total{service="payments-api"}[1h]))
        labels:
          window: 1h
```

### 3.2 よくある罠

- **`sum by`のラベル不一致**：分子を`sum by (service, status)`、分母を`sum without (instance)`で集計するとラベル集合が違い、除算結果が空ベクターになります。アラートが静かに鳴らなくなるので最も危険な間違いです。両側に同じ`by (service)`を使うか、`ignoring`/`on`で合わせるラベルを明示し、`promtool test rules`で結果ベクターが空でないことを確認します。
- **分母0**：`0/0`はNaNなので`> 0.0144`の比較が偽になりアラートは鳴りません。逆に分子だけあって分母が0なら`+Inf`になり鳴ります。トラフィックのない時間帯と、スクレイプ直後に`rate()`の標本が2個未満になる空の区間を分けて扱います。
- **ウィンドウとスクレイプ間隔**：15秒スクレイプで`[5m]`なら標本20個、60秒スクレイプなら5個です。最低2個が必要で、スクレイプ間隔がウィンドウより長いと`rate()`は空になります。ウィンドウはスクレイプ間隔の最低4倍以上が安全です。
- **ウィンドウラベルと`and`マッチング**：ウィンドウごとに`window`ラベルを付けたなら、短期と長期のウィンドウを`and`で結ぶとき、`window`の値が違うためマッチに失敗します。アラート式で`max(...) without (window)`のようにそのラベルを外す必要があります。Slothはこの目的で`sloth_window`ラベルを使います。
- **ルール評価のスキップ**：ルールグループの評価が次の評価時刻までに終わらないと、次の評価をスキップし`rule_group_iterations_missed_total`が増えます。長いウィンドウのルールを一つのグループに詰め込まず、グループごとに間隔とルール数を分けます。

### 3.3 アラートルールのYAML

2.4節の4つのウィンドウをそのまま式にすると次のとおりです。Pageルールは高速（1h/5m、14.4×）と低速（6h/30m、6×）を一つのルールに`or`でまとめ、サービスごとにPageアラートが一つだけ出るようにしています。`0.001`は99.9% SLOの許容エラー率です。

```yaml
groups:
  - name: slo-payments-api-alerts
    rules:
      - alert: PaymentsApiErrorBudgetBurnPage
        expr: |
          (
            max(slo:sli_error:ratio_rate1h{service="payments-api"} > (14.4 * 0.001)) without (window)
            and
            max(slo:sli_error:ratio_rate5m{service="payments-api"} > (14.4 * 0.001)) without (window)
          )
          or
          (
            max(slo:sli_error:ratio_rate6h{service="payments-api"} > (6 * 0.001)) without (window)
            and
            max(slo:sli_error:ratio_rate30m{service="payments-api"} > (6 * 0.001)) without (window)
          )
        labels:
          severity: page
          service: payments-api
          slo: payments-api-availability
        annotations:
          summary: "payments-api availability is burning its error budget fast"
          runbook_url: "https://runbooks.example.com/slo/payments-api"
          dashboard_url: "https://grafana.example.com/d/slo/payments-api"
      - alert: PaymentsApiErrorBudgetBurnTicket
        expr: |
          (
            max(slo:sli_error:ratio_rate3d{service="payments-api"} > (1 * 0.001)) without (window)
            and
            max(slo:sli_error:ratio_rate6h{service="payments-api"} > (1 * 0.001)) without (window)
          )
          or
          (
            max(slo:sli_error:ratio_rate1d{service="payments-api"} > (3 * 0.001)) without (window)
            and
            max(slo:sli_error:ratio_rate2h{service="payments-api"} > (3 * 0.001)) without (window)
          )
        labels:
          severity: ticket
          service: payments-api
          slo: payments-api-availability
        annotations:
          summary: "payments-api availability is slowly burning its error budget"
          runbook_url: "https://runbooks.example.com/slo/payments-api"
          dashboard_url: "https://grafana.example.com/d/slo/payments-api"
```

ルールファイルは`promtool check rules rules.yml`で構文を確認し、`promtool test rules test.yml`で入力時系列に対する発火・非発火をテストします。「短く一瞬だけエラーが跳ねて消える時系列では鳴らない」といった回帰テストをCIに入れておけば、ウィンドウやしきい値を変えるときも安全です。

### 3.4 `for`、`keep_firing_for`、グループ`limit`、`query_offset`

- **`for`**：バーンレートのアラートはすでに長期・短期ウィンドウと`and`条件で継続性を表しているので、通常は`for`を付けません。2.1節で見たとおり、`for`は障害の深刻さに関係なく検知を遅らせます。
- **`keep_firing_for`**：条件が消えた後も指定時間だけ発火状態を保ちます。フラッピングやデータ欠損による偽の解除を防ぐのに便利ですが、解除を遅らせるので、短期ウィンドウがすでに素早い解除をしてくれるバーンレートのアラートでは本当に必要なときだけ使います。
- **グループ`limit`**：ルールグループが作れるアラート・系列数の上限です（0なら無制限）。超えると、そのルールが作った系列とアラートがすべて捨てられ、評価エラーとして記録されます。ラベル基数の大きい式に付けるとアラートが丸ごと消えることがあるので慎重に使います。
- **`query_offset`**：ルールの評価時刻を指定分だけ過去にずらします。リモートライトを受けるPrometheusのように、指標の到着が評価時刻より遅れる環境で空の結果を減らします。

### 3.5 Prometheus 3.17.0とLTS 3.13.7で変わったこと

| 変更 | PR | 運用への影響 |
|---|---|---|
| 予約ラベル`__type__`・`__unit__`を`Alert.Labels`、`ALERTS`、`ALERTS_FOR_STATE`から除去 | #20407 | アラートルールやグループ`labels`に明示しても取り除かれます。このラベルでルーティングやテンプレートを作っていたなら別のラベルに変えます |
| 記録ルールに`metadata`ブロック（`help`・`type`・`unit`）を追加 | #20243 | 記録系列にメタデータを付けます。`--enable-feature=auto-recording-metadata`（#20274）と併用すると型・単位を自動推論し、`metadata-wal-records`または`type-and-unit-labels`が必要です |
| `metadata-default-time-range`フラグ | #20308 | series・label・search APIで開始・終了時刻を省略すると既定の範囲を適用し、警告を返します |
| OTLPの`otlp-deltatocumulative`を非推奨化し`otlp-native-delta-ingestion`へ | #19950 | OTLPのデルタ収集設定を使っているならフラグ名を変えます |
| `__meta_kubernetes_service_loadbalancer_ip`を非推奨化し`__meta_kubernetes_service_loadbalancer_ips`へ | #20411 | 3.17.0では`spec.loadBalancerIP`基準に戻り、4.0で削除予定です |
| `metadata-relabeling`フラグで`__type__`・`__unit__`・`__help__`のリラベルを許可 | #20101 | `metric_relabel_configs`でこれらの名前を一時ラベルとして既に使っていると挙動が変わります。`__type__`の静的`replacement`値は既知のOpenMetrics型だけが許可されます |
| セキュリティ：Go 1.26.10（CVE-2026-111943）、`golang.org/x/net` v0.62.0、`/graph`リダイレクトのオープンリダイレクト修正 | #20156 #20211 #20055 | 3.17.0に上げるか、LTS 3.13.7でパッチを受けます |

LTSポリシーは次のとおりです。Prometheus 3.13は2026-07-01に出たLTSで2027-07-31までサポートされ、CVSS 7.0以上の高重大度の修正やツールチェーンの更新など、選ばれたパッチだけを受けます。3.13.7（2026-12-09）はコンテナイメージのアーキテクチャ別ビルドに`--platform`を付ける修正（#19437）が入ったリリースです。最新機能（3.17の`metadata`ブロックやラベル整理）が必要なら3.17.0を、変更を最小にしたいなら3.13.7を選びますが、新機能は3.17系にしか入らないことを覚えておきます。Pod再起動中の指標の空白とアラート解除が重なる問題は[Kubernetes Probeとリソース設計](/ja/posts/k8s-probes-and-resources-design/)、[Graceful Shutdown設計](/ja/posts/graceful-shutdown-design/)で続けて読めます。

## 4. Sloth v0.16.0とOpenSLO — SLOをコードにする

### 4.1 手書きルールの保守コスト

SLO一つに8つのウィンドウの記録ルール、7つのメタ記録ルール、Page・Ticketのアラートルール2つが必要です。サービスが10個ならルールは170個ほどになります。ウィンドウを一つ忘れる、あるサービスの`0.001`だけ`0.0001`のまま残す、`sloth_window`を付け忘れる、といった間違いが人の手から生まれます。SlothはSLOをYAMLスペックとして書けば、このルール群を決定的に作り直してくれる生成ツールです。Google SRE方式のMulti-Window Multi-Burn-Rateを標準で踏襲し、SLIプラグイン・SLOプラグインで計算式を再利用できます。

### 4.2 Slothスペックと生成結果

`prometheus/v1`スペックの最小例は次のとおりです。実際のスペックでは、`error_query`と`total_query`のウィンドウ長の部分にSlothがウィンドウごとに置換するテンプレート変数を置きます。そうすると5m・30m・1h・2h・6h・1d・3d・30dの8つのウィンドウの記録ルールが一度に作られます。下の例では読みやすさのため`[5m]`と書いています。

```yaml
version: "prometheus/v1"
service: "payments-api"
labels:
  team: "payments"
slos:
  - name: "availability"
    objective: 99.9
    description: "Successful HTTP responses for payments-api."
    sli:
      events:
        error_query: sum(rate(http_requests_total{service="payments-api", status=~"5.."}[5m]))
        total_query: sum(rate(http_requests_total{service="payments-api"}[5m]))
    alerting:
      name: PaymentsApiAvailabilityBurn
      page_alert:
        labels:
          severity: page
      ticket_alert:
        labels:
          severity: ticket
```

```bash
sloth generate -i payments-slo.yml -o payments-slo-rules.yml
sloth validate --input ./slos
```

生成結果は`sloth-slo-sli-recordings-<service>-<slo>`、`sloth-slo-meta-recordings-...`、`sloth-slo-alerts-...`のルールグループです。

- **SLI記録ルール**：`slo:sli_error:ratio_rate5m`から`slo:sli_error:ratio_rate30d`（28日なら`4w`）まで。ラベルは`sloth_id`、`sloth_service`、`sloth_slo`、`sloth_window`です。
- **メタ記録ルール**：`slo:objective:ratio`、`slo:error_budget:ratio`、`slo:current_burn_rate:ratio`、`slo:period_burn_rate:ratio`、`slo:period_error_budget_remaining:ratio`、`sloth_slo_info`など7つ。
- **アラートルール**：`alerting.name`で指定した名前でPageとTicketの2ルールが作られます。両方とも同じ`alertname`を使い、`sloth_severity`（`page`または`ticket`）で区別されます。Pageルールは高速（短期+長期）と低速（短期+長期）の2組を`or`でつなぎ、各組は`max(...) without (sloth_window)`で両方のウィンドウを`and`マッチさせます。

標準ウィンドウは30日SLO基準でPage高速2%・5m・1h、Page低速5%・30m・6h、Ticket高速10%・2h・1d、Ticket低速10%・6h・3dで、28日SLO用のウィンドウも組み込まれています。同じ予算割合でも期間が短くなるとバーンレート係数が変わります。たとえば28日では`0.02 × 28日 ÷ 1h = 13.44`、`0.10 × 28日 ÷ 1d = 2.8`のように、30日の14.4・6・3・1が13.44・5.6・2.8・0.93に下がります。SLO期間を変えてもウィンドウと係数を手で直さなくてよいのが生成ツールの利点です。

### 4.3 KubernetesモードとK8s transformer plugin

Kubernetesでは`apiVersion: sloth.slok.dev/v1`、`kind: PrometheusServiceLevel`のカスタムリソースとして同じスペックを書き、SlothコントローラーがPrometheus Operatorの`PrometheusRule`に変換します。v0.16.0はここに**K8s transformer plugin**を追加しました。標準プラグイン`sloth.dev/k8stransform/prom-operator-prometheus-rule/v1`がPrometheusRuleを作り、`--k8s-transform-plugin-id`と`--plugins-path`で別の出力を選べば、ConfigMap、VictoriaMetricsの`VMRule`、Google Managed Prometheusのルール、あるいは複数のカスタムリソースも作れます。

ただしコントローラーのreconcileは**加算式（additive）**です。毎回作成・更新しますが、以前に作ったオブジェクトは削除しません。プラグイン出力の名前や個数が変わると孤立したオブジェクトが残ることがあります。Argo CDやFluxのようなGitOpsツールにpruningまで任せる環境なら、SlothをCLI生成モードで使い、生成されたYAMLをGitOpsが所有するほうがすっきりします。

### 4.4 OpenSLO v1alpha、検証、UI

SlothはOpenSLO `v1alpha`スペックも読みます。制限は明確です。SLO期間は30日のみ、目標はratioメトリクスのみ、クエリはPrometheus/PromQLのみで、Sloth固有の機能（カスタムラベル、詳細なアラート設定、SLIプラグイン、Kubernetesモード）はOpenSLOスペックでは使えません。OpenSLOに統一する予定がなければ、標準の`prometheus/v1`かKubernetesスペックのほうが機能は揃っています。

`sloth validate`は入力ディレクトリを再帰的に探し、生成と同じ処理をして結果は捨てます。v0.16.0から重複SLOも検査します（`--ignore-slo-duplicates`で無効化）。CIでの素早いフィードバックに使えます。v0.16.0では`sloth server`コマンドで開くWeb UIも追加されました。サービス・SLOの検索、SLOごとのアラート状態・SLIチャート・期間予算消費チャートを表示します。ただしSlothはルールを生成するだけで、**Alertmanagerのルーティング・抑制・ランブック・オンコールローテーションは作りません。**その部分は5章で自分で設計します。

## 5. Alertmanager 0.35.1のルーティング・グループ化・抑制・無音

### 5.1 役割と高可用性

AlertmanagerはPrometheusが送ったアラートの重複排除、グループ化、ルーティング、無音（silence）、抑制（inhibition）を担当し、設定された受信先（PagerDuty、Slack、メール、Webhookなど）へ送ります。高可用性構成ではすべてのインスタンスがアラートを独立に受け取り、gossipで**silenceと通知（notification）状態だけを複製**します。アクティブなアラート自体は複製されないので、Prometheusの`alerting.alertmanagers`にAlertmanagerインスタンスをすべて並べ、各インスタンスが同じアラートを受け取るようにします。同じアラートが重複しても、クラスターが一つの通知だけを送るように調整します。

### 5.2 ルーティングツリーと継承

ルーティングはツリーです。最上位の`root`ルートはmatcherを持ってはいけません（すべてのアラートを受け取ります）。子ルートを順に検査し、最初に一致したところで止まります。`continue: true`なら一致した後も兄弟ルートを続けて検査します。matcherは旧来の`match`/`match_re`ではなく`matchers`リスト（`=`、`!=`、`=~`、`!~`）を使います。

| 設定 | 子ルートへの継承 |
|---|---|
| `receiver`、`group_by`、`group_wait`、`group_interval`、`repeat_interval` | 継承（子で設定すれば上書き） |
| `labels` | 親から子へ**マージ**（キー単位で上書き） |
| `mute_time_intervals`、`active_time_intervals` | **継承されない**。子に書かなければ時間制限なしとして動く |
| `matchers` | ノードごとに検査。rootは空にする |

`mute_time_intervals`が継承されない点は実務でよく引っかかります。親ルートに夜間の無音を付けて、子ルートも静かになるはずだと思うと、子は夜間もそのまま鳴ります。無音区間は通知を送らない**末端ルート**にそれぞれ書き、rootには`mute_time_intervals`や`active_time_intervals`を置けないという制約も覚えておきます。

```yaml
route:
  receiver: slack-triage
  group_by: [alertname, service, cluster]
  group_wait: 30s
  group_interval: 5m
  repeat_interval: 4h
  routes:
    - matchers:
        - severity="page"
      receiver: pagerduty-pages
      group_wait: 10s
      group_interval: 2m
      repeat_interval: 1h
    - matchers:
        - severity="ticket"
      receiver: slack-tickets
      group_by: [service, slo]
      group_interval: 30m
      repeat_interval: 12h
      routes:
        - matchers:
            - service="payments-api"
          receiver: jira-payments
          mute_time_intervals: [off-hours]
    - matchers:
        - alertname="Watchdog"
      receiver: deadmans-switch
      group_wait: 10s
      group_interval: 1m
      repeat_interval: 5m

time_intervals:
  - name: off-hours
    time_intervals:
      - times:
          - start_time: "20:00"
            end_time: "08:00"
        weekdays: ["monday:sunday"]
        location: Asia/Seoul
```

`group_by`に`'...'`を一つだけ置くとグループ化を完全にやめ、アラートを一つずつ送ります。アラート量が非常に少ないときや、上位システムが自分でグループ化するときだけ使います。`time_intervals`は`location`を省略すると**UTC**として解釈されるので、韓国時間の夜間無音にしたい場合は`location: Asia/Seoul`を必ず書きます。時間範囲は開始を含み終了を含まず、曜日範囲は両端を含みます。0.35.0からは`friday:monday`のように週をまたいで回り込む曜日範囲も使えます。

```mermaid
flowchart TD
  R["root route<br/>group_by: alertname, service, cluster<br/>group_wait 30s · group_interval 5m · repeat_interval 4h"]
  R -->|"severity=page"| P["pagerduty-pages 受信先<br/>group_wait 10s<br/>repeat_interval 1h"]
  R -->|"severity=ticket"| T["slack-tickets 受信先<br/>group_by: service, slo<br/>repeat_interval 12h"]
  T -->|"service=payments-api"| TJ["jira-payments 受信先<br/>mute_time_intervals<br/>off-hours"]
  R -->|"alertname=Watchdog"| W["deadmans-switch 受信先<br/>group_interval 1m · repeat_interval 5m"]
  R -->|"その他"| D["slack-triage 既定の受信先"]
```

### 5.3 グループ化の時間：`group_wait`、`group_interval`、`repeat_interval`

既定値は`group_wait: 30s`、`group_interval: 5m`、`repeat_interval: 4h`です。

- **`group_wait`（30s）**：新しいグループの最初の通知を送る前に、他のルールグループ・他のPrometheus・抑制するsourceアラートが届く時間を与えます。待っている間にアラートが解消すれば、そのアラートは送られません。短くすれば最初の通知は速くなりますが、抑制されるはずのアラートが先に出ることがあります。Pageルートでは10秒前後に縮めることが多いです。
- **`group_interval`（5m）**：`group_wait`が終わってから始まる繰り返しタイマーです。各周期で新たに発火したアラートや解消したアラートがあれば通知を送り、なければ`repeat_interval`が過ぎたかを見ます。この値は**通知パイプラインのcontext timeout**も兼ねます。送信が`group_interval`より長くかかると通知はキャンセルされます。短すぎると、遅い受信先（応答の遅いWebhookなど）への通知が失敗します。
- **`repeat_interval`（4h）**：同じ内容を再送する間隔です。`group_interval`ごとに確認するので`group_interval`の倍数にします。倍数でなければ次の倍数に切り上げられます。`--data.retention`より長い場合は、データ保持期間の終わりに再送されます。

Pageルートは`repeat_interval`を1時間前後と短く、Ticketルートは12〜24時間と長くするように分けます。`group_by`はアラートの爆発を防ぐ要です。たとえばクラスター障害のとき、インスタンスごとに鳴るアラートを`[alertname, service, cluster]`でまとめれば、影響インスタンスの一覧を含む一通の通知になります。

### 5.4 抑制（Inhibition）と`equal`ラベルの罠

抑制は、あるアラート（source）がすでに発火している間、それと関連する別のアラート（target）の通知を送らない規則です。たとえば`ClusterDown`が鳴っている間は、同じクラスターの他のpage・ticketアラートを送りません。

```yaml
inhibit_rules:
  - name: cluster-down
    source_matchers:
      - alertname="ClusterDown"
    target_matchers:
      - severity=~"page|ticket"
    equal: [cluster]
  - name: node-down
    source_matchers:
      - alertname="NodeDown"
    target_matchers:
      - alertname=~"Pod.*"
    equal: [cluster, node]
```

```mermaid
flowchart TB
  S1["source · ClusterDown<br/>cluster=prod-a"] -->|"equal: cluster"| T1["target · 同じクラスターの<br/>page · ticket アラート"]
  S2["source · NodeDown<br/>cluster=prod-a<br/>node=ip-10-0-1-7"] -->|"equal: cluster, node"| T2["target · そのノード上の<br/>Podアラート"]
```

`equal`の正確な意味を知らないと、意図しない抑制が起きます。

- **存在しないラベルと空文字列は同じです。**`equal`に書いた`node`ラベルがsourceとtargetの両方にまったく存在しない場合、「両方とも無い」という理由で規則が適用されます。`equal`に書いたラベルがすべて両側に無ければ、事実上すべてのtargetが抑制されます。`equal`には両側に実際に付くラベルだけを書きます。逆に片方にだけ値があれば等しくないので抑制されません。
- **両側に一致するアラートは自分自身を抑制しません。**sourceとtargetのmatcherを両方満たすアラートは、同じ条件の他のアラート（自分自身を含む）に抑制されません。それでもsourceとtargetが重ならないように設計するほうが推論しやすいです。
- **規則に名前を付けると指標が出ます。**重複した名前も許されますが、名前ごとの抑制指標が混ざるので規則ごとに一意の`name`を付けます。
- **抑制はアラートを消さず通知だけを止めます。**sourceが解消すると、抑制されていたアラートは次のグループ周期に合わせて送られます。

### 5.5 Silenceとmute/active time interval

SilenceはUI・API・`amtool silence add`で作る一時的な無音で、必ず有効期限があります。mute_time_intervalsは設定に書く定期無音です。どちらも通知送信を止めますが、muteされたルートもルーティングの検査自体は通常どおり行う点に注意します。つまりmuteされたルートが`continue: false`でマッチを終えると、後ろの別ルートへアラートは流れません。無音は末端ルートに置くか、`continue`を設計に反映します。

点検やデプロイのような予定作業には、コメントと有効期限を付けたsilenceを使い、作業が終わったら消します。「毎週日曜の未明」のような繰り返しの無音は、`mute_time_intervals`と`time_intervals`で設定に残すほうが追跡しやすいです。

### 5.6 Alertmanager 0.35.xと0.34.2で変わったこと

| バージョン | 日付 | 変更 | 運用への影響 |
|---|---|---|---|
| 0.35.1 | 2026-11-24 | HTTPサーバーのidle timeoutを90秒から6分へ（#5744） | Prometheusが使う5分のクライアントidle timeoutより先にサーバーがkeep-alive接続を閉じ、アラートPOSTが失敗する問題を防ぎます |
| 0.35.0 | 2026-11-09 | `auto-gomemlimit`フィーチャーフラグを`--auto-gomemlimit`フラグへ昇格（#5464） | `--enable-feature=auto-gomemlimit`が削除される破壊的変更です。既定はオフで、コンテナのメモリlimit環境で`--auto-gomemlimit`を有効にするとGOMEMLIMITを自動調整します。`--auto-gomemlimit.ratio`、`--auto-gomemlimit.refresh-interval`（0なら起動時に一度だけ検出。VPAのようにlimitが変わる環境で有用）もあります |
| 0.35.0 | 2026-11-09 | その他の機能 | distrolessイメージ、実験的なConnectRPC API（`/api/`）、`/ui/`の新しいMantine UI、テンプレートの`addDuration`関数、Telegramの`timeout`、Slackスレッド返信（`post_updates_to_thread`）、回り込む曜日範囲（`friday:monday`） |
| 0.34.2 | 2026-10-29 | 既定のCORSヘッダーを削除（#5664） | `api/v2`へのクロスオリジン要求が拒否されます。ブラウザーからAlertmanager APIを呼ぶ社内ツールがあれば、`--web.cors.origin`に完全なoriginと一致する正規表現を指定します |

設定を変えた後は`amtool check-config alertmanager.yml`で構文を確認し、`amtool config routes test --config.file=alertmanager.yml --tree service=payments-api severity=page`でどのルートに行くかを事前に見ます。ルーティングと抑制は目で読みにくい設定なので、この2つのコマンドをCIや変更手順に入れるのがよいです。

## 6. オンコール運用と実務チェックリスト

### 6.1 Watchdog — アラートパイプラインのDead Man's Switch

SLOルールをどれだけうまく作っても、Prometheusが落ちたりルール評価が止まったりAlertmanagerのルーティングが壊れたりすれば、アラートは静かになります。「アラートがない」と「正常だ」を区別するために、常に発火するWatchdogアラートを置きます。

```yaml
groups:
  - name: deadman
    rules:
      - alert: Watchdog
        expr: vector(1)
        labels:
          severity: none
        annotations:
          summary: "Alert pipeline heartbeat"
```

Watchdogは`severity: none`にして、Alertmanagerから外部のdead man's switch（ハートビートが届かないと人を呼ぶサービス。例：PagerDutyのハートビート、Healthchecksのような監視サービス）へ送ります。`group_wait: 10s`、`group_interval: 1m`、`repeat_interval: 5m`のように短く繰り返し、決まった時間内にハートビートが来なければ外部サービスがページします。抑制ルールの`target_matchers`が`severity=~"page|ticket"`のようにWatchdogを除外していることを確認し、Watchdogのルートには`mute_time_intervals`を付けません。

一緒に置くとよい補助ルールが二つあります。

- **ルール評価の失敗**：`rate(prometheus_rule_group_iterations_missed_total[10m]) > 0`のようなルールで評価のスキップを監視します。
- **データ欠損の監視**：重要な指標が消えたときは`absent_over_time(up{job="payments-api"}[10m])`のようなルールや外部の合成プローブで拾います。

### 6.2 アラート文面、ランブック、ダッシュボード

良いアラートは、受け取った人が最初の30秒で何をすべきか分かる必要があります。その情報はlabelとannotationsに載せます。

- **label**：ルーティングに使う`severity`、`team`、`service`、`slo`、`cluster`のように値の集合が小さく安定したラベルだけを置きます。リクエストIDや利用者IDのようにカーディナリティの大きい値は載せません。
- **annotations**：`summary`（一行要約）、`description`（影響と対象）、`runbook_url`、`dashboard_url`を入れます。Prometheusのアラートテンプレートでは`$labels`と`$value`、設定の外部ラベルを入れた`$externalLabels`を参照できるので、同じ文面をサービスごとに埋められます。
- **ランブック**：「何を確認するか → 何を戻すか → 誰に知らせるか」の順に書きます。たとえば直近デプロイのロールバック、レート制限の緩和、依存先の状態確認の順です。遅延SLIが鳴ったときはタイムアウトやコネクションプールの設定も見ます（[タイムアウトとコネクションプール設計](/ja/posts/timeout-and-connection-pool-design/)）。依存先の障害が波及するときはサーキットブレーカーの動作がアラート解除に影響するので、[Circuit BreakerとRetry設計](/ja/posts/circuit-breaker-and-retry-design/)の設定をランブックにリンクしておきます。
- **ダッシュボード**：SLO達成率、残りのError Budget、現在・期間のバーンレート、ウィンドウ別エラー率を一画面に置きます。Slothのメタ指標（`slo:current_burn_rate:ratio`、`slo:period_error_budget_remaining:ratio`）をそのままパネルに使えます。

### 6.3 オンコール運用とアラート疲れの見直し

アラートの仕組みは一度作って終わりではなく、減らし続ける必要があります。月に一度（またはスプリントごとに）次を見ます。

- **当番中のページ数**と**対応可能だった割合**。ページを受けて何もしなかった、あるいは同じ内容を確認しただけなら、そのアラートはPageではないか削除対象です。
- **通知を最も多く送ったルール上位10件**。とくに`for`なしで原因指標で鳴るルールを見つけ、症状指標に変えます。
- **一度も鳴らなかったルール**。しきい値が緩すぎるか、式が間違って空ベクターしか返していないことが多いです。`ALERTS`の履歴とルール評価エラーを合わせて見ます。
- **抑制・グループ化の品質**。大きな障害のとき通知が何通にまとまったか、抑制が必要でないアラートを隠していないかを確認します。

Error Budgetポリシーも共有します。予算を使い切ったサービスは新機能のリリースを止め、信頼性作業（安定性の修正、テストの追加、ランブックの改善）に集中します。ポストモーテムの後続作業はアラート・ランブック・SLOの改訂につなげ、誰がいつ何を変えたかを残します。

### 6.4 導入前チェックリスト

- [ ] SLIを「良いイベント ÷ 有効イベント」の比率で定義し、遅延は平均ではなくしきい値以内の比率にした。
- [ ] SLOの目標・期間（28日または30日ローリング）・Error Budgetを計算して文書化し、SLOはSLAより厳しくした。
- [ ] Page高速・低速、Ticket高速・低速の4つのウィンドウをチームのページ負担に合わせて決め、短期ウィンドウは長期ウィンドウの1/12にした。
- [ ] 8つのウィンドウの記録ルールを`level:metric:operations`の名前と同じ`by (...)`集計で作り、分母0・低トラフィック（最低トラフィックのガード）に対処した。
- [ ] アラート式で`window`ラベルを`without (window)`で外して`and`マッチが働くようにし、`14.4 * 0.001`の許容エラー率はSLOごとに正しい値を使った。
- [ ] `promtool check rules`・`promtool test rules`をCIに入れ、発火・非発火・空ベクターをテストした。
- [ ] Prometheusは3.17.0またはLTS 3.13.7で、予約ラベル`__type__`・`__unit__`を使っていたルール・テンプレートを見直した。
- [ ] Sloth v0.16.0のスペックでSLOをコード化し、`sloth validate`をCIに入れた。K8sコントローラーモードなら孤立オブジェクトの整理（GitOps）を決めた。
- [ ] AlertmanagerのルートをPage・Ticket・Watchdog・既定の受信先に分け、Pageは`group_wait`を短く、Ticketは`repeat_interval`を長くした。
- [ ] `mute_time_intervals`が継承されないことを確認して末端ルートにそれぞれ書き、`time_intervals`に`location: Asia/Seoul`を明記した。
- [ ] 抑制ルールの`equal`ラベルがsource・targetの両側に存在し、両側のmatcherが重ならず、Watchdogは抑制・無音の対象外になっている。
- [ ] Watchdogを外部のdead man's switchへ送り、`amtool check-config`・`amtool config routes test`・月次のアラート疲れ見直しを運用手順に入れた。

---

SLOアラートの核心は、「いつ鳴らすか」を勘ではなく予算の消費速度で決めることです。Google SRE Workbookの4つのウィンドウを標準に置き、Prometheus 3.17の記録・アラートルールでバーンレートを計算し、Sloth v0.16.0でSLOスペックをコードとして保ち、Alertmanager 0.35.1のルーティング・グループ化・抑制で人に必要な通知だけを届けます。そしてWatchdog一つでアラートパイプラインが静かに死ぬ場合まで監視して初めて、「アラートがない」を正常と信じられます。
