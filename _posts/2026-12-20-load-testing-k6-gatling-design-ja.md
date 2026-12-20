---
layout: post
title: "ロードテスト実践設計 — k6・Gatling 比較、Open/Closed モデル、Coordinated Omission まで"
summary: "k6 v2.4.0 と Gatling 3.17.0 を基準に、Open・Closed・Hybrid モデル、Coordinated Omission、SLO としきい値、ボトルネック診断、CI 自動化までロードテストの実践設計を整理します。"
image: /img/og/load-testing-k6-gatling-design-ja.png
image_alt: "ロードテスト実践設計 — k6・Gatling 比較、Open/Closed モデル、Coordinated Omission まで"
category: 開発
lang: ja
ref: load-testing-k6-gatling-design
permalink: /ja/posts/load-testing-k6-gatling-design/
---

<dl class="facts">
  <div><dt>k6</dt><dd>v2.4.0</dd></div>
  <div><dt>Gatling</dt><dd>3.17.0</dd></div>
  <div><dt>推奨モデル</dt><dd>Open</dd></div>
  <div><dt>SLO 基準</dt><dd>p95·p99</dd></div>
</dl>

## ロードテストが嘘をつく理由

よいロードテストの結果とは、「毎秒何件処理したか」ではなく、**どのような条件でどれだけの遅延が生まれ、それがユーザーの SLO に収まっているか**を語るものです。ところが多くのチームはツールから選び、スクリプトを走らせ、「p99 80ms、すばらしい」という要約を見てデプロイします。トラフィックが集中した日に、実際のユーザーの応答は 8 秒になっているにもかかわらず。こうした錯覚の多くはツールのバグではなく、**測定モデルの選択**から生まれます。

この記事は 2026 年 12 月時点の最新基準線である **Grafana k6 v2.4.0**（2026-11-12）と **Gatling 3.17.0**（2026-12-15）を軸に、ロードテストが嘘をつく構造から、スクリプト作成、観測、CI/CD 自動化までを 6 つの部分で整理します。

1. ロードテストが嘘をつく理由 — Coordinated Omission と Open・Closed・Hybrid モデル
2. テスト種別 6 種と SLO 設計
3. Grafana k6 v2.4.0 の実践スクリプト
4. Gatling 3.17・3.16 — Java SDK と k6 の比較
5. メトリクスの観測とボトルネック診断
6. CI/CD 自動化と本番直前チェックリスト

タイムアウトとコネクションプールのサイジングは「[タイムアウトとコネクションプールの実践設計](/ja/posts/timeout-and-connection-pool-design/)」、リトライの嵐と障害の伝播は「[サーキットブレーカーとリトライの実践設計](/ja/posts/circuit-breaker-and-retry-design/)」で扱った原則をそのまま当てはめます。

## 1. ロードテストが嘘をつく理由 — Coordinated Omission と Open・Closed・Hybrid

### 1.1 Closed モデルは遅い区間をまるごと消す

多くの入門的なロードテストは **Closed モデル**です。仮想ユーザー（VU）10 人がそれぞれリクエストを 1 本送り、**応答が返ってから**次を送ります。同時に送信中のリクエスト数は固定です。

このモデルでは、サーバーが止まると負荷生成側も**止まります**。100 RPS を狙うテストで応答時間が 100ms なら 10 人で足ります。ところがサーバーが 5 秒間完全に止まったらどうなるでしょうか。

- 10 人がそれぞれリクエストを送り、5 秒待ちます。記録されるサンプルは **5 秒の 10 件**だけです。
- 通常運用ならその 5 秒間に到着すべきだったリクエストは 500 件です。この 500 件はそもそも**送信されない**ため、測定から抜け落ちます。
- 60 秒のテスト（合計 6,000 件ほど）では 5 秒の停止の影響は約 0.16% にとどまり、p99 は 100ms 台に留まり、p99.9 でようやく 5 秒が現れます。

これが Gil Tene の名付けた **Coordinated Omission（協調的省略）**です。測定ツールがサーバーの遅延に合わせて到着率を落とすため、遅い区間が長いほどサンプルに占める割合が小さくなります。サーバーが 10 秒止まると、かえって p99 が良く見えるという逆説まで生まれます。

対策は二つです。一つ目は **Open モデル**で負荷を送り、到着時刻を応答から切り離すこと（1.2 節）。二つ目は収集済みのサンプルを補正する方法で、HdrHistogram は実際の所要時間 `endOfOperation - intendedStart` を `recordValue()` で記録し、省略されたリクエストを埋めるには `recordValueWithExpectedInterval(value, expectedInterval)` で想定到着間隔ぶんのサンプルを一緒に補います。k6 も Gatling も Open モデルの実行エンジンを備えているので、ツールの水準で省略そのものをなくせます。

### 1.2 Open モデルは到着率を約束する

**Open モデル**はサーバーの状態に関係なく「毎秒 N 件」を到着させます。サーバーが遅くなると、リクエストが減る代わりに処理中のリクエストが積み上がり、遅延と失敗がそのまま記録されます。実際のユーザートラフィックに近い振る舞いです。

到着率と同時リクエスト数の関係はリトルの法則で計算します。

```
同時リクエスト数 = 到着率(RPS) × 平均応答時間(秒)
```

たとえば 300 RPS、p95 応答時間 800ms なら、定常状態の同時リクエストは 300 × 0.8 = 240 件です。サーバーが遅れて応答時間が 3 秒になると、同じ 300 RPS を保つには同時リクエスト 900 件が必要になります。Open モデルでは、増えた同時数を吸収できるよう VU プールをあらかじめ多めに確保します。プールが足りないとリクエストを送れず、**dropped iterations** が積み上がります（3.4 節）。

### 1.3 Hybrid モデル — ユーザー体験は応答後に次のステップへ

実際のユーザーはログイン → 商品閲覧 → カート → 決済のように、複数のリクエストを順番に送ります。到着（新しいユーザーのログイン）は Open であるべきですが、1 人のユーザーの次のステップは前の応答が終わってから進みます。この、**到着は Open、個々のユーザーのステップは応答後に進行**するのが Hybrid モデルです。

k6 では Open 実行エンジン（`ramping-arrival-rate`）の 1 イテレーションの中に複数の HTTP 呼び出しを順番に置けば、自然に Hybrid になります。Gatling では Open プロフィールのシナリオと Closed プロフィールのシナリオを**別々に**定義でき、二つの集団が ID などをやり取りする必要がある場合は 3.16 の shared queues がその橋渡しをします。

### 1.4 測定モデルの選択

```mermaid
flowchart TD
  A["トラフィックの到着パターンは分かっているか？"] -->|"はい、毎秒の到着率が分かる"| B["1 リクエストの遅延だけを測るのか？"]
  A -->|"いいえ、同時ユーザー数しか分からない"| C["同時ユーザー数が実際の制約か？（ワーカープール、コールセンター）"]
  B -->|"はい"| D["Open モデル（constant/ramping-arrival-rate）"]
  B -->|"いいえ、複数ステップのユーザー体験"| E["Hybrid モデル（Open 到着 + 応答後に次のステップ）"]
  C -->|"はい"| F["Closed モデル（constant/ramping-vus）"]
  C -->|"いいえ、主に公開 API"| D
```

| モデル | 制御するもの | サーバー停止時の記録 | 代表的な実行エンジン | 向くケース |
|---|---|---|---|---|
| Closed | 同時 VU 数 | 省略（遅延が小さく歪む） | k6 `constant-vus`・`ramping-vus`、Gatling `injectClosed` | 固定されたワーカープール、内部バッチ呼び出し |
| Open | 毎秒の到着数 | そのまま記録 | k6 `constant-arrival-rate`・`ramping-arrival-rate`、Gatling `injectOpen` | 公開 API、トラフィック予測があるサービス |
| Hybrid | 到着（Open）+ ステップ（順次） | 体験の遅延として記録 | k6 Open 実行エンジンの多段イテレーション、Gatling Open シナリオ + グループ | ログイン・注文などのマルチステップ体験 |

## 2. テスト種別 6 種と SLO 設計

### 2.1 テスト種別 6 種

| 種別 | 目的 | 負荷パターン | 終了・合格基準 | ツール対応の例 |
|---|---|---|---|---|
| Smoke | スクリプト・環境・認証が動くか確認 | 1〜5 VU、1〜2 分 | エラー 0、すべてのチェック合格 | k6 `constant-vus` 少量、Gatling `atOnceUsers(2)` |
| Load | 目標トラフィックで SLO を満たすか | 予想ピークの 100%、30〜60 分 | p95・p99、エラー率、スループット SLO 合格 | k6 `ramping-arrival-rate` + 維持区間 |
| Stress | 限界と劣化の様子を確認 | 目標の 150〜300% まで段階的に増加 | どの地点で SLO が崩れ、どう回復・崩壊するか | 段階的な arrival-rate、Gatling `incrementUsersPerSec` |
| Soak（Endurance） | 長時間運用でのリーク・資源枯渇の確認 | 目標の 70〜80%、2〜24 時間 | 遅延推移が平坦、メモリ・コネクション・GC が正常 | 低い arrival-rate を長時間 |
| Spike | 瞬間的な急増への対応 | 数秒で 3〜10 倍に急増し復帰 | 急増中の 5xx・タイムアウトの上限、復帰時間 | k6 `ramping-arrival-rate` の短い stage、Gatling `stressPeakUsers` |
| Breakpoint | 最大スループットの把握 | 中止基準まで緩やかに増加し続ける | スループットが伸びなくなる、またはエラーが急増する膝の点 | 長時間の ramp、`abortOnFail` で保護 |

ロードテストはふつう **Smoke → Load → Stress → Soak → Spike** の順に広げます。Breakpoint は容量計画（例: 「[Kubernetes オートスケーリングの実践設計](/ja/posts/k8s-autoscaling-hpa-keda-karpenter-design/)」の HPA 目標値）を決めるときに別途回します。

### 2.2 SLO をテストの合否基準に変える

SLO は文章ではなく、**数値と集計方法**で書かなければなりません。

- **遅延**: p95、p99 を主基準にし、平均は参考程度に見ます。ユーザー体験は裾で崩れるからです。p99.9 と最大値は、Open モデルで停止・再起動のようなまれな出来事を捉えます。
- **エラー率**: HTTP 5xx とネットワークエラーの割合。429（レート制限）が意図した動作なら別メトリクスに分けます（「[API Rate Limiting の実践設計](/ja/posts/api-rate-limiting-design/)」）。
- **スループット**: 目標 RPS を実際に達成したか（`http_reqs` の count/rate）と、**捨てたリクエスト数**（`dropped_iterations`）を併せて見ます。
- **耐久性**: Soak では最後の 10 分の p95 が最初の 10 分より有意に悪化していないか比べます。

SLO はテストの**合否を自動で判定するしきい値**につなげるべきです。k6 では `thresholds`、Gatling では 3.17 から `slos(...)` がその役割を担います。しきい値が失敗したときに CI が失敗してこそ、ロードテストは文書ではなく品質ゲートになります。

### 2.3 テストデータと環境

- **データ準備**: ログイン用アカウント、商品・在庫、冪等キーなど、テストが使うデータをあらかじめシードし、毎回同じ状態に戻します。キャッシュの状態もテスト条件の一部です（「[Redis キャッシュの実践設計](/ja/posts/redis-cache-design/)」）。
- **トラフィックモデル**: 本番メトリクスから URL・メソッドの比率、シンクタイム、セッション長の分布を抜き出してシナリオに反映します。
- **分離**: できれば本番と同じ性能のステージングで回します。共有環境しかない場合は負荷の時間帯を周知し、書き込みリクエストを隔離します。
- **ウォームアップ**: JIT コンパイル、コネクションプール、キャッシュが温まる前の区間は測定から外します。JVM サービスなら「[JVM メモリと GC チューニングの実践設計](/ja/posts/jvm-gc-memory-tuning-design/)」の指標も合わせて見ます。

### 2.4 ロードテストの実行フロー

```mermaid
sequenceDiagram
  participant CI as CI ランナー
  participant G as 負荷生成器
  participant S as 対象サービス
  participant M as メトリクス保存先
  CI->>G: Smoke を実行しスクリプトと認証を確認
  G->>S: 少量のリクエスト
  S-->>G: 正常な応答
  CI->>G: Load を実行し目標到着率まで上げて維持
  loop 測定区間
    G->>S: 毎秒 N 件を到着させる
    S-->>G: 応答と遅延を記録
    G->>M: k6 または OpenTelemetry のメトリクスを送信
  end
  Note over CI,G: しきい値が失敗したら終了コードで CI を失敗にする
  CI->>G: Stress と Spike で限界を確認
```

## 3. Grafana k6 v2.4.0 の実践スクリプト

### 3.1 k6 v2.4.0 の基準線

**Grafana k6 v2.4.0** は 2026-11-12 にリリースされ、v2.3.0（2026-09-21）以降の変更として次を含みます。

- **実行階層のトレーシング（実験的）**: `--features=native-tracing --traces-output=otel=http://localhost:4318` で `k6.run → scenario → vu → iteration` のスパンを OpenTelemetry に送ります。ブラウザのスパンも該当する iteration の子になります。
- **WebCrypto Ed25519・X25519**: 署名・検証と鍵交換を WebCrypto API で生成・インポート・エクスポート（JWK を含む）まで対応します。
- **デバッグログの認証ヘッダー伏せ字**: `--http-debug-redact`（または `K6_HTTP_DEBUG_REDACT`）で `Authorization`、`Cookie`、`X-API-Key` などのヘッダーと gRPC メタデータを隠します。既定は無効で、URL クエリや本文は隠しません。
- **構造化された gRPC エラー**: `grpc-status-details-bin` の詳細が `response.error.details` として公開され、フィールド検証エラーやリトライ情報をスクリプトで検査できます。
- **HTTP QUERY メソッド**: `http.query(url, body, params)` ヘルパーが追加されました。
- **出力の非推奨化**: 組み込みの `influxdb` と `experimental-prometheus-rw` 出力が **k6 v3 での削除に向けて deprecated** になり、実行時に警告を出します。公式の推奨は **`opentelemetry` メトリクス出力**への移行です。
- アップグレード時は `browser_data_received` が Chrome DevTools のエンコード後の転送サイズを使うようになり、圧縮応答で値が変わりうるのでしきい値を再確認します。

なお k6 は 1.x の保守ライン（1.8.3、2026-11-13）と 2.x の最新ラインを並行して配布しています。新規プロジェクトの基準線は 2.4.0 です。

### 3.2 実行エンジンの二つの世界 — Open と Closed

| 区分 | 実行エンジン | 主なオプション | 特徴 |
|---|---|---|---|
| Open | `constant-arrival-rate` | `rate`、`timeUnit`、`duration`、`preAllocatedVUs`、`maxVUs` | 一定のイテレーション到着率 |
| Open | `ramping-arrival-rate` | `startRate`、`timeUnit`、`stages[{target,duration}]`、`preAllocatedVUs`、`maxVUs` | 到着率を段階的に変更 |
| Closed | `constant-vus` | `vus`、`duration` | 固定 VU 数 |
| Closed | `ramping-vus` | `stages[{target,duration}]`、`startVUs` | VU 数を段階的に変更 |
| Closed | `shared-iterations`、`per-vu-iterations` | `iterations`、`maxDuration` | 決めた回数だけ実行 |

- Open 実行エンジンでは、1 イテレーションに複数の HTTP リクエストを順番に含められます。到着は一定間隔、ステップは応答後に進むので、1.3 節の Hybrid をそのまま実装できます。
- v2.0 で `externally-controlled` 実行エンジンは削除されたので、外部から VU を調整していたスクリプトは移行が必要です。
- `preAllocatedVUs` は開始時に確保しておく VU、`maxVUs` は必要に応じて増やせる上限です。リトルの法則で `目標 RPS × p95 応答(秒)` を計算し、余裕を 1.5〜3 倍とります。

### 3.3 実践スクリプト — 注文 API

```javascript
import http from 'k6/http';
import { check } from 'k6';
import { Trend, Rate } from 'k6/metrics';

const loginDuration = new Trend('login_duration', true);
const orderCreated = new Rate('order_created');

export const options = {
  scenarios: {
    // Open モデル: 到着率を毎秒 20 -> 300 に上げて 10 分維持
    orders: {
      executor: 'ramping-arrival-rate',
      startRate: 20,
      timeUnit: '1s',
      preAllocatedVUs: 120,      // 300 RPS x 0.4 秒ほどの余裕
      maxVUs: 600,               // 遅延が伸びても約 2 倍の応答時間まで吸収
      stages: [
        { target: 100, duration: '2m' },
        { target: 300, duration: '3m' },
        { target: 300, duration: '10m' },
        { target: 0, duration: '1m' },
      ],
    },
  },
  thresholds: {
    // 同じメトリクスへの複数条件は必ず 1 つの配列にまとめる
    http_req_duration: [
      { threshold: 'p(95)<800', abortOnFail: true, delayAbortEval: '30s' },
      { threshold: 'p(99)<2000' },
    ],
    'http_req_duration{name:POST /orders}': ['p(95)<1200'],
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
    dropped_iterations: ['count<30'],
  },
};

export default function () {
  const base = __ENV.BASE_URL;
  const login = http.post(`${base}/auth/login`, JSON.stringify({
    email: __ENV.TEST_EMAIL, password: __ENV.TEST_PASSWORD,
  }), { headers: { 'Content-Type': 'application/json' }, tags: { name: 'POST /auth/login' } });
  loginDuration.add(login.timings.duration);
  check(login, { 'login 200': (r) => r.status === 200 });
  if (login.status !== 200) return;

  const token = login.json('accessToken');
  const res = http.post(`${base}/orders`, JSON.stringify({
    sku: 'SKU-1001', qty: 1, idempotencyKey: `${__VU}-${__ITER}`,
  }), {
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    tags: { name: 'POST /orders' },
  });
  const ok = check(res, { 'order 201': (r) => r.status === 201 });
  orderCreated.add(ok);
}
```

- `tags: { name: ... }` でリクエスト名を固定すると、`http_req_duration{name:POST /orders}` のようにエンドポイント別のしきい値を掛けられます。パスパラメータを含む URL は必ずタグ名を固定してください。ラベルのカーディナリティが爆発します。
- `abortOnFail: true` だけだと最初の数サンプルでテストがすぐ中断され得ます。`delayAbortEval: '30s'` のように序盤のデータがたまる時間を与えます。Grafana Cloud k6 ではしきい値が 60 秒ごとに評価されるため、中断が最大 60 秒遅れることがあります。
- `http_req_failed` は既定で 200〜399 以外の応答とネットワークエラーを失敗として数えます。409 のような正常な業務応答を除外したい場合は、`responseCallback` で判定するか別の Rate メトリクスを作ります。
- 同じメトリクスキーをオブジェクトに二度書くと、JavaScript オブジェクトの性質上 **後ろのものだけが残り、前のものは黙って無視**されます。上の例のように配列にまとめる必要があります。

### 3.4 dropped_iterations と abort

`dropped_iterations` は、Open 実行エンジンが「今送るべきイテレーション」を送る空き VU がなくて捨てた回数です。k6 公式ドキュメントによると原因は二つです。

1. **設定不足**: テスト開始直後から出るなら `preAllocatedVUs`・`maxVUs` が小さい。
2. **SUT の劣化**: 中盤から増えるなら応答が遅くなり VU がつかまっている状態です。つまり**障害を知らせてくれる指標**です。

しきい値で上限を決めます（`dropped_iterations: ['count<30']`）。ただし Prometheus remote write では drop が 0 件のとき `k6_dropped_iterations_total` の時系列が一切送信されない既知の問題（grafana/k6#5455、2026-08 時点でオープン）があるため、ダッシュボードでは「値なし」を 0 として扱うか、`absence()` や default 0 の処理を入れておきます。

```mermaid
flowchart TD
  A["ramping-arrival-rate スケジューラ"] -->|"stage の目標到着率を計算"| B["到着時刻にイテレーション開始を要求"]
  B --> C{"空き VU はあるか？"}
  C -->|"はい"| D["イテレーション実行: 複数 HTTP リクエストを順番に"]
  D -->|"応答完了"| E["VU を返却し遅延とチェックを記録"]
  E --> B
  C -->|"いいえ、maxVUs も枯渇"| F["dropped_iterations が増加"]
  F --> G{"テスト序盤からか？"}
  G -->|"はい"| H["preAllocatedVUs と maxVUs を増やす"]
  G -->|"いいえ、中盤から増加"| I["SUT のボトルネックを調査: プール枯渇、GC、CPU スロットリング"]
```

## 4. Gatling 3.17・3.16 — Java SDK と k6 の比較

### 4.1 3.16.0 から 3.17.0 まで

- **Gatling 3.16.0**（2026-09-29）は仮想ユーザー間のやり取りのための **shared queues**（`sharedQueue("name").put/take/poll/size`、`take` には `timeout` 指定可）、JVM 向けの **GraphQL SDK**（クエリ・ミューテーション、`data`/`errors`/`extensions` のチェック、エラーポリシー、APQ、WebSocket サブスクリプション）、単一の PKCS#12 から VU ごとのクライアント証明書を使う **mTLS の改善**、`setInSession`、循環カウンター、`postCheck`、`randomString`・`randomOneOf` EL 関数を追加しました。3.16.1 パッチは 2026-11-16 です。
- **Gatling 3.17.0**（2026-12-15）では **SLO が assertion を置き換え**ます。`setUp(...).slos(...)` で遅延・エラー率・スループットの目標を宣言し、未達なら実行が失敗します。従来の `assertions` は deprecated 扱いで引き続き動作しますが、同等の SLO として評価され、置き換えコードをログに知らせます。ほかに VU ごとのシーケンスを隔離する `perUser` フィーダー、ブラウザの `fetch` のように振る舞う CORS 対応（`enableCors`）、RFC 9535 に従う JsonPath、`#{foo.default(bar)}` EL 関数が入りました。
- **対応環境**: JVM SDK は Java・Kotlin・Scala、64 ビット OpenJDK LTS 11〜25、Maven 3.6.3+ または Gradle 7.6+。JavaScript/TypeScript SDK は Node.js 24+ LTS と npm 11+、プロトコルは HTTP のみ（GraphQL SDK も JVM 専用）です。
- **ライセンス**: コアは Apache 2.0 ですが、既定の HTML レポートモジュールは非オープンソースの Highcharts ベース（`gatling-highcharts`）です。k6 は AGPL-3.0 です。社内配布・組み込みの方針があるなら両方確認してください。

### 4.2 注入プロフィール — Open と Closed をコードで分ける

Gatling はモデルの選択を API 名に表します。

- **Open** `injectOpen(...)`: `nothingFor`、`atOnceUsers`、`rampUsers(...).during(...)`、`constantUsersPerSec(r).during(d)`（`.randomized()` で間隔を無作為化）、`rampUsersPerSec(r1).to(r2).during(d)`、階段状の `incrementUsersPerSec(...)`、`stressPeakUsers(n).during(d)`。
- **Closed** `injectClosed(...)`: `constantConcurrentUsers(n).during(d)`、`rampConcurrentUsers(n1).to(n2).during(d)`、`incrementConcurrentUsers(...)`。

1 つのシナリオの注入プロフィールに Open のステップと Closed のステップを混ぜることはできず、混ぜると例外になります。ユーザー体験の集団は `injectOpen` シナリオに、固定ワーカーの集団は `injectClosed` シナリオに分けて `setUp` に並べて登録します。二つの集団が ID などを渡す必要があるなら、3.16 の shared queue がその橋渡しになります。

```java
import io.gatling.javaapi.core.*;
import io.gatling.javaapi.http.*;

import static io.gatling.javaapi.core.CoreDsl.*;
import static io.gatling.javaapi.http.HttpDsl.*;

public class OrderSimulation extends Simulation {
  HttpProtocolBuilder httpProtocol = http.baseUrl("https://staging.example.com");

  ScenarioBuilder shoppers = scenario("shoppers")
      .exec(http("Login").post("/auth/login").body(StringBody("...")).asJson()
          .check(jmesPath("accessToken").saveAs("token")))
      .pause(1, 3)
      .exec(http("Create order").post("/orders").asJson()
          .body(StringBody("{\"sku\":\"SKU-1001\",\"qty\":1}"))
          .header("Authorization", session -> "Bearer " + session.getString("token"))
          .check(status().is(201)));

  {
    setUp(
        shoppers.injectOpen(
            rampUsersPerSec(20).to(300).during(180),
            constantUsersPerSec(300).during(600))
            .protocols(httpProtocol)
    ).slos(
        slo.requests().responseTime().percentile(95.0).lt(800.0),
        slo.requests().responseTime().percentile(99.0).lt(2000.0),
        slo.requests().errorRatio().lt(1.0)
    );
  }
}
```

- `slo.requests()` は全リクエスト、`slo.forEachRequest()` はリクエストごと、`slo.group("Checkout")` はグループ単位です。測定値は `responseTime()`、`errorRatio()`、`throughput()` などで、条件は `lt`/`lte`/`between` で閉じます。応答時間の統計は `percentile(95.0)`、`mean()`、`max()` から選びます。
- 3.17 以前のプロジェクトでは `.assertions(global().responseTime().percentile(95.0).lt(800.0), ...)` を使っていたでしょう。動作は維持されますが、新しいテストは SLO で書き、CI の失敗条件は同じく実行終了コード 1 です。

### 4.3 k6 と Gatling の選択比較

| 項目 | Grafana k6 v2.4.0 | Gatling 3.17.0 |
|---|---|---|
| スクリプト言語 | JavaScript（Go エンジン内の Sobek） | Java・Kotlin・Scala の JVM SDK、JS/TS SDK（Node 24+、HTTP 専用）、GraphQL SDK（JVM） |
| Open 実行エンジン | `constant-arrival-rate`、`ramping-arrival-rate` | `injectOpen` |
| Closed 実行エンジン | `constant-vus`、`ramping-vus`、iteration 実行エンジン | `injectClosed` |
| 合否判定 | `thresholds`（長形式で `abortOnFail`） | `slos(...)`（3.17、assertion は deprecated） |
| レポート | テキスト要約、`handleSummary()`、Grafana・OTel へ送信 | HTML レポート（Highcharts モジュール）、Graphite・InfluxDB・OTel |
| 拡張 | xk6 拡張、ブラウザモジュール、クラウド | Enterprise（分散実行）、Recorder、詳細なシナリオ DSL |
| ライセンス | AGPL-3.0 | コアは Apache 2.0、既定の HTML レポートモジュールは別個の非 OSS |
| 向くチーム | JS/TS に親和し、CI に軽く載せて Grafana スタックを使う | JVM チーム、複雑なユーザー体験と HTML レポートを好む |

どちらも Open・Closed を明確に提供しているので、ツールの違いより**シナリオとしきい値の品質**が結果を左右します。負荷生成側のボトルネックは両ツールとも同じように現れます。

## 5. メトリクスの観測とボトルネック診断

### 5.1 Prometheus remote write と Native Histograms

k6 の結果を長期保存やダッシュボードへ送る伝統的な方法は `experimental-prometheus-rw` 出力です。v2.4.0 で deprecate され v3 で削除予定なので、新規構築は `opentelemetry` 出力を推奨します。既存のパイプラインを維持するなら、次の環境変数を正確に押さえておきます。

| 変数 | 意味 | 注意点 |
|---|---|---|
| `K6_PROMETHEUS_RW_SERVER_URL` | remote write のエンドポイント | Prometheus 2.x は `--web.enable-remote-write-receiver` が必要 |
| `K6_PROMETHEUS_RW_TREND_STATS` | Trend を変換する統計（`p(95),p(99),min,max,avg,med`） | Native Histogram と併用すると衝突 |
| `K6_PROMETHEUS_RW_TREND_AS_NATIVE_HISTOGRAM` | Trend を Native Histogram として送信 | `true` なら百分位は保存先で計算 |
| `K6_PROMETHEUS_RW_PUSH_INTERVAL` | 送信間隔、既定 **5 秒** | 短いテストでは最後のサンプル欠落を確認 |
| `K6_PROMETHEUS_RW_STALE_MARKERS` | 時系列の stale マーカーを送信 | テスト終了後のグラフの切れを整理 |
| `K6_PROMETHEUS_RW_SIGV4_TOKEN` | AWS セッション認証情報の署名（v2.4.0 追加） | リージョン・アクセスキーと併用 |

Trend を Native Histogram で送ると、平均や百分位をあらかじめ固定せず Prometheus で `histogram_quantile` を使って任意の p95・p99 を計算できるため、Open モデルの裾の分布を見るのに向いています。指標名は `k6_http_req_duration_seconds` のように `k6_` 接頭辞と単位接尾辞が付きます。

### 5.2 負荷生成器のボトルネックチェックリスト

ロードテストが失敗したとき、最初に確かめるのは **「遅いのはサービスか、負荷をかける側か」**です。

- **エフェメラルポートの枯渇**: Linux の既定 `ip_local_port_range`（32768〜60999）は約 2.8 万個です。1 つの宛先に毎秒数千の接続を作ると `TIME_WAIT` が積もり `cannot assign requested address` が出ます。keep-alive の再利用を切る `--no-connection-reuse`・`--no-vu-connection-reuse` はポートをより早く使い切ります。
- **ファイルディスクリプターの上限**: `ulimit -n` が低いとソケットを開けません。VU 数 × 同時接続数より大きく取ります。
- **CPU・メモリ**: k6 は VU ごとに JS ランタイムを回すので、TLS や JSON パースが多いスクリプトでは生成器の CPU が先に飽和します。サーバーの遅延は平坦なのに `dropped_iterations` が増える、または生成器の CPU が 100% に近いなら生成器側です。
- **DNS・NAT・帯域**: リクエストごとの名前解決、クラウド NAT ゲートウェイの接続数・帯域の上限、TLS ハンドシェイクのコストは、サーバーに触れる前にテストを壊します。生成器を複数台に分け、宛先アプリとは別のサブネット・ネットワークインターフェースから送るのが安全です。
- **確認方法**: 生成器で `ss -s` や `netstat` により `TIME_WAIT`・`ESTABLISHED` の数を確認し、別のソケットから直接少量のリクエストを送って正常か比べます。k6 の `vus`・`dropped_iterations` と生成器の CPU を同じ時刻のグラフに載せます。

### 5.3 SUT 側のボトルネックチェックリスト

- **CPU スロットリング**: コンテナの CPU 上限に達すると、CPU 使用率が高く見えなくても `cpu.stat` の `nr_throttled`・`throttled_usec` が急増します。
- **コネクションプールの枯渇**: HikariCP の `pending`・`active` が飽和し `connectionTimeout`（既定 30 秒）が発生すると、アプリケーションスレッドは生きていてもスループットが崩れます（「[タイムアウトとコネクションプールの実践設計](/ja/posts/timeout-and-connection-pool-design/)」）。
- **DB ロック・接続上限**: 同じ行を更新するシナリオでロック待ちや `max_connections` 超過が起きていないか見ます。リトライが重なる場合は「[サーキットブレーカーとリトライの実践設計](/ja/posts/circuit-breaker-and-retry-design/)」のバックオフが減らしているか確認します。
- **GC 停止**: Open モデルで p99 だけ跳ねて p95 が平気なら、GC ポーズやセーフポイント停止を疑います。GC ログと JFR で相関を取ります（「[JVM メモリと GC チューニングの実践設計](/ja/posts/jvm-gc-memory-tuning-design/)」）。
- **オートスケーリングの遅延**: HPA・KEDA・Karpenter が新しいインスタンスを立ち上げる数十秒〜数分の間、トラフィックに耐える余裕があるか見ます（「[Kubernetes オートスケーリングの実践設計](/ja/posts/k8s-autoscaling-hpa-keda-karpenter-design/)」）。
- **デプロイ・終了の境界**: 負荷中にデプロイするとドレイン中の 502 が混ざります。「[グレースフルシャットダウンの実践設計](/ja/posts/graceful-shutdown-design/)」の終了予算の中でリクエストが消えないか試します。
- **トレースの接続**: サービス間のボトルネックは「[OpenTelemetry 分散トレーシングの実践設計](/ja/posts/opentelemetry-distributed-tracing-design/)」のトレースで見て、k6 v2.4.0 の `native-tracing` でイテレーションとサーバーのスパンをつなぎます。

### 5.4 ボトルネック診断の流れ

```mermaid
flowchart TD
  A["ロードテストで遅延または失敗が急増"] --> B{"生成器の CPU、dropped_iterations、TIME_WAIT は？"}
  B -->|"高い"| C["負荷生成器のボトルネック: VU 増設か生成器の分散、ポートと上限を確認"]
  B -->|"正常"| D{"p50 も上がったか？"}
  D -->|"はい、全体が遅い"| E["CPU スロットリング、DB ロック、プール待ち、外部依存を確認"]
  D -->|"いいえ、p99 だけ跳ねる"| F["GC ポーズ、遅いクエリ、低レベルのリトライ、特定インスタンスを確認"]
  E --> G["メトリクスとトレースの時刻をそろえる"]
  F --> G
  G --> H["修正後、同じプロフィールで再実行して回帰比較"]
```

## 6. CI/CD 自動化と本番直前チェックリスト

### 6.1 パイプラインへの配置

- **PR・マージ前**: Smoke と短い Load（2〜5 分）だけを回し、しきい値違反とスクリプトの誤りを捕まえます。実行コストが小さいので頻繁に回せます。
- **夜間・リリース候補**: Load 全体、Stress、週 1 回の Soak、リリース前の Spike をステージングで回します。
- **失敗の伝播**: k6 はしきい値が失敗すると終了コード **99** で終わるのでシェルが失敗を検知します。Gatling は SLO（または assertion）未達で実行が失敗し、終了コード **1** で終わります。`|| true` で飲み込まないでください。
- **結果の保存**: k6 は `handleSummary()` や `--summary-export` で JSON・HTML の要約をファイルに残して CI のアーティファクトにし、時系列は Prometheus/OTel へ送ります。Gatling は HTML レポートをアーティファクトにします。
- **推移の比較**: 絶対値より**直前の基準線との回帰**を見ます。同じプロフィール・同じデータ・同じ環境で比べる必要があります。

{% raw %}
```yaml
name: load-test
on:
  workflow_dispatch:
  schedule:
    - cron: '0 18 * * *'

jobs:
  k6-load:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Run k6 load test
        run: |
          K6_PROMETHEUS_RW_SERVER_URL="${{ secrets.PROM_RW_URL }}" \
          K6_PROMETHEUS_RW_TREND_STATS="p(95),p(99),min,max,avg,med" \
          k6 run -o experimental-prometheus-rw --summary-export=summary.json tests/load.js
        env:
          BASE_URL: ${{ vars.STAGING_BASE_URL }}
          TEST_EMAIL: ${{ secrets.TEST_EMAIL }}
          TEST_PASSWORD: ${{ secrets.TEST_PASSWORD }}
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: k6-summary
          path: summary.json
```
{% endraw %}

> このワークフローの GitHub Actions 式は、Jekyll の Liquid が先に解釈しないよう Markdown の原文で raw ブロックに囲んでいます。画面には元の式がそのまま表示されます。

### 6.2 本番直前チェックリスト

- [ ] シナリオのリクエスト比率・シンクタイム・セッションが、本番メトリクスから導いたトラフィックモデルと一致している
- [ ] 測定モデルが Open・Closed・Hybrid のどれか、そしてその理由を説明できる
- [ ] SLO が p95・p99・エラー率・スループット・`dropped_iterations` の上限まで数値で書かれている
- [ ] しきい値・SLO の失敗が CI の終了コードに伝わり、基準線との回帰を比較している
- [ ] 負荷生成器の CPU・ポート・ファイルディスクリプター・ネットワークの上限を事前に計算してある
- [ ] ステージングが本番と同じ性能・設定で、テストデータを毎回同じ状態に戻している
- [ ] 負荷中のサービス指標（CPU スロットリング、コネクションプール、GC、DB ロック、オートスケーリング、トレース）を同じ時刻で見られる
- [ ] テスト終了後に一時データ・スケールアウトしたインスタンス・アラートを片付ける手順がある
- [ ] 本番へ直接負荷をかけない。必要ならミラーリング・シャドウトラフィック・機能フラグで隔離する

ロードテストの目的は「合格の印」ではなく、**ある負荷の下でシステムがどう壊れるかを前もって知ること**です。測定モデルを Open に置き、SLO をしきい値に写し、生成器とサービスのどちらが先に限界に達するかを見分けられれば、テスト結果は初めて信頼できる数字になります。
