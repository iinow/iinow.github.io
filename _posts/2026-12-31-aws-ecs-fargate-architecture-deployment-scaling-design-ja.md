---
layout: post
title: "AWS ECS Fargate実務設計：タスクサイジング、ネイティブBlue/Green、ALBドレイニング、Managed Instances"
summary: "ECS Fargateの実務設計を2026年12月のAWS公式ドキュメントで整理。Managed Instances・Express Mode、タスクサイジングと料金、ネイティブBlue/Green・Canary、ALBドレイニングとSIGTERM、オートスケーリングまで。"
image: /img/og/aws-ecs-fargate-architecture-deployment-scaling-design-ja.png
image_alt: "AWS ECS Fargate実務設計：タスクサイジング、ネイティブBlue/Green、ALBドレイニング、Managed Instances"
category: 開発
lang: ja
ref: aws-ecs-fargate-architecture-deployment-scaling-design
permalink: /ja/posts/aws-ecs-fargate-architecture-deployment-scaling-design/
---

<dl class="facts">
  <div><dt>タスクCPU</dt><dd class="long">0.25–32<small>vCPU</small></dd></div>
  <div><dt>既定の一時ストレージ</dt><dd class="long">20<small>GiB</small></dd></div>
  <div><dt>stopTimeout上限</dt><dd class="long">120<small>秒</small></dd></div>
  <div><dt>Spot最大割引</dt><dd class="long">70<small>%</small></dd></div>
</dl>

ECS Fargateは「サーバーを持たずにコンテナを動かす実行環境」です。インスタンスを選ばず、タスクにvCPUとメモリを書くだけでAWSが起動し、使った分だけ秒単位で課金されます。始めるのは簡単ですが、運用に入ると問題のほとんどは**設定の境界**から出てきます。タスクサイズをどう決めるか、デプロイ中に起きる502をどう消すか、Fargate Spotが2分前の警告を出したときアプリケーションは何をすべきか——どれもドキュメントのあちこちにある既定値と制限時間との戦いです。

2025年末から2026年にかけて、ECSの外側の条件はかなり変わりました。**2025年9月30日**にはEC2インスタンスの性能とFargateの運用の楽さを合わせた**Amazon ECS Managed Instances**が登場し、**2025年11月21日**にはイメージとロールを入れるだけでALBとHTTPS URLまで作ってくれる**Amazon ECS Express Mode**が出ました。デプロイ側では、2025年7月17日に**CodeDeployなしのネイティブBlue/Green**、10月30日に**CanaryとLinear**、2025年5月5日に**1クリックのロールバック（`StopServiceDeployment`）**、2026年7月1日には**閾値を変えられるDeployment Circuit Breaker**が加わっています。

この記事は2026年12月時点のAWS公式ドキュメント（`docs.aws.amazon.com/AmazonECS/latest/developerguide/`、APIリファレンス、Fargate・ECSの料金ページ）を基準に、コンピュート選択からタスクサイジングと料金、無停止デプロイ、ALBドレイニングとSIGTERM、オートスケーリング、観測性とトラブルシューティングまで実務の順に整理します。ドル価格は特に断りのない限り米国東部（バージニア北部、us-east-1）基準です。

1. コンピュート選択 — Fargate・ECS Managed Instances・EC2、そしてExpress Mode
2. Fargateのタスクサイジング・ストレージ・料金 — CPUとメモリの組み合わせ、20 GiB、Graviton、Savings Plans・Spot
3. 無停止デプロイ — ネイティブBlue/Green・Canary・Linear、ライフサイクルフック、Circuit Breaker
4. ALB Connection DrainingとGraceful Shutdown — 502をなくす停止順序
5. オートスケーリングとCapacity Provider Strategy — base・weight、Target Tracking
6. 観測性・デバッグ、症状別トラブルシューティング、チェックリスト12項目

## 1. コンピュート選択 — Fargate・ECS Managed Instances・EC2、そしてExpress Mode

### 1.1 三つのコンピュート選択肢と2025〜2026年の変化

ECSのコンピュートとは「コンテナが実際どこで動くか」です。選択肢は三つあります。**Fargate**はAWSが管理するサーバーレス環境で、タスク単位のvCPUとメモリだけを決めます。**ECS Managed Instances**は2025年9月30日に発表された選択肢で、顧客アカウントにEC2インスタンスを置きつつ、プロビジョニング・パッチ・スケーリングをAWSが担います。**EC2の自己管理**は、インスタンスタイプと台数を自分で選び、Auto Scalingグループとcapacity providerを運用する従来の方法です。

| 項目 | Fargate | ECS Managed Instances | EC2（自己管理） |
|---|---|---|---|
| 抽象化の単位 | タスク（vCPU・GiB） | タスク要件 → EC2インスタンス | EC2インスタンス |
| 課金 | vCPU・メモリ・追加ストレージ、秒単位（最低1分） | EC2料金＋インスタンスタイプ別の管理手数料 | EC2料金 |
| インスタンス選択 | なし | AWSがコスト最適なタイプを自動選択、タイプ・属性を指定可能 | 自分で選択 |
| パッチ | AWS | AWS、既定14日周期（ドレイニングで実際の寿命はもっと長い場合あり）、EC2イベントウィンドウで保守時刻を指定 | AMI・パッチの運用を自前 |
| GPU・ネットワーク最適化 | 非対応 | 対応 | 対応 |
| Spot | Fargate Spot（最大70%割引） | EC2 Spot（最大90%割引、`capacityOptionType`）＋管理手数料 | EC2 Spot |
| 割引の約束 | Compute Savings Plans（vCPU・メモリ） | EC2部分にRI・Savings Plansが自動適用、手数料は別 | RI・Savings Plans |
| 向いている用途 | シンプルなWebサービス、変動トラフィック、小規模チーム | GPU・特殊インスタンス・常時高負荷、EC2の割引を活かしつつ運用負担を減らす | 細かな制御、コスト最適化を自分で行う |

Managed Instancesは「管理されるが、EC2は自分のアカウントにある」選択肢です。インスタンスは自分のアカウントに見え、EC2の購入オプション（On-Demand、RI、Compute Savings Plans、Spot、Capacity Reservations）をそのまま使えます。代わりに**インスタンス単位の管理手数料**が付きます。ECSの料金ページのオレゴン（us-west-2）の例では、`c6a.2xlarge`の$0.306/hに手数料$0.037/h、`c6a.4xlarge`の$0.612/hに$0.073/hが乗るように、おおよそ**オンデマンドEC2料金の12%前後**です。手数料はEC2の購入オプションに関係なく発生するので、RIやSavings PlansでEC2費用を下げても手数料はそのままです。

Managed Instancesはローンチ時Spot非対応でしたが、**2025年12月18日**にEC2 Spot（最大90%割引）が追加されました。capacity providerを作るときに`capacityOptionType`を`ON_DEMAND`（既定）か`SPOT`にします。Spotでも管理手数料は同じだけかかり、既存capacity providerの購入モデルは変更できないので新しく作る必要があります。パッチは既定**14日周期**で始まり（インスタンスのコネクションドレイニングで実際の寿命はより長くなります）、EC2イベントウィンドウで保守時刻を指定できます。2026年11月には、複数の使われていないインスタンスのタスクをまとめ直す**cross-instance・Spot consolidation**が加わり、狭いインスタンスタイプの組み合わせでもコストを下げられるようになりました。

### 1.2 ECS Express Mode — 三つの入力でHTTPSサービスまで

**Amazon ECS Express Mode**は2025年11月21日に発表されたECSの機能（別製品ではない）で、FargateベースのWebサービスに必要な周辺インフラをまとめて作ります。入力は三つです。

- コンテナイメージ
- タスク実行ロール（execution role：ECR pull、CloudWatch Logs、Secrets Managerの読み取り）
- インフラストラクチャロール（infrastructure role：ECSがALB・ターゲットグループ・セキュリティグループ・オートスケーリングを作る権限）

`create-express-gateway-service`を1回呼ぶと、defaultクラスター（なければ作成）、タスク定義、Fargateサービス、HTTPS（443）リスナーを持つALB、最小権限のセキュリティグループ、Application Auto Scalingのターゲット追跡ポリシー、そして`https://<サービス>.ecs.<region>.on.aws`形式のAWS提供URLが作られます。Express Mode自体の追加料金はなく、作られたリソース（Fargate、ALB、CloudWatch、データ転送）だけが課金されます。

| Express Modeの既定値 | 値 | 補足 |
|---|---|---|
| タスクサイズ | ドキュメントページは1 vCPU・2 GiB、APIリファレンスは256 CPU・512 MiB | 記述が食い違うので`--cpu`・`--memory`を明示するのが安全 |
| アーキテクチャ・OS | `X86_64`、Linux、`FARGATE` | `ARM64`を選べる |
| オートスケーリング | CPU 60%目標、最小1・最大20タスク | 指標は`AVERAGE_CPU`・`AVERAGE_MEMORY`・`REQUEST_COUNT_PER_TARGET` |
| ヘルスチェックパス | `/ping` | `--health-check-path`で変更 |
| ALB共有 | 最大25サービス | ホストヘッダー型リスナールールでALB費用を分担 |
| 更新デプロイ | Canary 5% → 3分ベイク → 100% | ALBの4xx＋5xx比率が3分間のうち2データポイントで1%を超えると自動ロールバック |

Express Modeのサービスは普通のECSサービスです。コンソールでタスク定義を開いてサイドカーを足したり、リソース上限を変えたり、`update-service`でcanary設定を変えたりできます。ただ、トラフィック分散・セキュリティグループ・オートスケーリングを自分で追い込むなら、最初から標準のECSサービスで作ったほうが追いやすいです。Express Modeはプロトタイプや社内ツール、「まずALBとHTTPSをすぐ付けたい」サービスに向いています。

```bash
aws ecs create-express-gateway-service \
  --service-name orders-web \
  --execution-role-arn arn:aws:iam::111122223333:role/ecsTaskExecutionRole \
  --infrastructure-role-arn arn:aws:iam::111122223333:role/ecsInfrastructureRole \
  --primary-container '{"image":"111122223333.dkr.ecr.ap-northeast-2.amazonaws.com/orders-web:1.0.0","containerPort":8080}' \
  --cpu 1024 --memory 2048 --cpu-architecture ARM64 \
  --health-check-path /actuator/health/readiness \
  --scaling-target '{"minTaskCount":2,"maxTaskCount":10,"autoScalingMetric":"AVERAGE_CPU","autoScalingTargetValue":60}'
```

自前のタスク定義を使う場合は、コンテナ名が`Main`でTCPポートマッピングが1つである必要があります。`taskDefinitionArn`を渡すときは`primaryContainer`・`cpu`・`memory`などを同時に指定できません。

### 1.3 どのコンピュートを選ぶか

```mermaid
flowchart TB
  A["ECSワークロード"] --> B{"GPU・特殊インスタンス<br/>または固定性能が必要か？"}
  B -->|"はい"| C["ECS Managed Instances<br/>EC2料金＋管理手数料"]
  B -->|"いいえ"| D{"常時高負荷で<br/>RI・Savings Plansがあるか？"}
  D -->|"はい"| E["Managed InstancesまたはEC2<br/>割引と運用負担を比較"]
  D -->|"いいえ"| F{"ALB・HTTPS・自動拡張を<br/>すぐ付けたいか？"}
  F -->|"はい"| G["Express Mode<br/>Fargate・追加料金なし"]
  F -->|"いいえ"| H["標準Fargateサービス<br/>サイズとデプロイ戦略を設計"]
```

判断は単純です。断続的で読みにくいトラフィック、小さいチーム、運用要員がいなければFargateです。24時間ほぼ一定で動き、RI・Savings Plansの割引があり、またはGPU・ネットワーク最適化インスタンスが必要なら、Managed InstancesがFargateの次の選択肢になります。インスタンス単位のチューニング（カーネルパラメータ、ホストボリューム、デーモン）が必要ならEC2を自分で管理します。ネットワーク経路（VPC・NAT・PrivateLink）はFargateもManaged Instancesも同じ`awsvpc`モデルなので、[VPC・NAT・PrivateLink設計](/ja/posts/aws-vpc-nat-gateway-privatelink-networking-design/)がそのまま当てはまります。タスクロールと実行ロールを分けるIAM設計は[IAM最小権限設計](/ja/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)を参照してください。

## 2. Fargateのタスクサイジング・ストレージ・料金 — CPUとメモリの組み合わせ、20 GiB、Graviton、Savings Plans・Spot

### 2.1 タスクのCPU・メモリの組み合わせとプラットフォームバージョン

Fargateはタスク定義の**タスクレベル**の`cpu`と`memory`でサイズを決めます。コンテナレベルの`cpu`はタスクCPUをコンテナ間で分ける値で、対応する組み合わせは決まっています。

| CPU | メモリ | OS |
|---|---|---|
| 256（0.25 vCPU） | 512 MiB、1 GB、2 GB | Linux |
| 512（0.5 vCPU） | 1〜4 GB、1 GB刻み | Linux |
| 1024（1 vCPU） | 2〜8 GB、1 GB刻み | Linux、Windows |
| 2048（2 vCPU） | 4〜16 GB、1 GB刻み | Linux、Windows |
| 4096（4 vCPU） | 8〜30 GB、1 GB刻み | Linux、Windows |
| 8192（8 vCPU） | 16〜60 GB、4 GB刻み | Linux、プラットフォーム1.4.0以降 |
| 16384（16 vCPU） | 32〜120 GB、8 GB刻み | Linux、プラットフォーム1.4.0以降 |
| 32768（32 vCPU） | 60 GB、120 GB、244 GB | Linux、プラットフォーム1.4.0以降 |

Linuxプラットフォームの`LATEST`は**1.4.0**で、1.3.0は2026年6月15日に非推奨（deprecation）になりました。8 vCPU以上、20 GiBを超える一時ストレージ、SOCIイメージの遅延読み込みはすべて1.4.0以降が必要です。Windowsコンテナは最小1 vCPUで最大4 vCPU（30 GB）です。Fargateで使えないタスク定義パラメータもはっきりしています——`privileged`、`gpu`、`ipcMode`、`links`、`extraHosts`、`dnsServers`、`dnsSearchDomains`、`dockerSecurityOptions`、`maxSwap`、`swappiness`、`placementConstraints`、`disableNetworking`は使えず、ネットワークモードは常に`awsvpc`です。`volumes`はbind mountのみで、`dockerVolumeConfiguration`は使えません。

オープンファイル数の上限は既定でsoft・hardともに**65535**、`ulimits`の`nofile`で最大**1048576**まで上げられます。HTTPサーバーの同時接続が多いなら、まずここを疑ってください。コンテナイメージは[Spring Boot Dockerイメージ最適化](/ja/posts/spring-boot-docker-image-optimization/)のようにレイヤーとサイズを削り、1.4.0では同じECRリポジトリにSOCIインデックスを置くと、Fargateがイメージ全体を待たずにコンテナを先に起動します（ECRプライベート、gzipまたは無圧縮のみ、zstd非対応、SOCI Index Manifest v2推奨）。

### 2.2 一時ストレージ20 GiBとその先

プラットフォーム1.4.0以降のLinux Fargateタスクは、既定で**20 GiB**の一時（bind mount）ストレージを持ちます。タスク定義の`ephemeralStorage.sizeInGiB`で**21〜200 GiB**まで増やせ、20 GiBを超えた分だけがGB時間で課金されます。

- **コンテナイメージも含まれます。** ダウンロードした圧縮イメージと展開後のイメージの両方がこの領域に載るので、実際に使える容量は割り当てからイメージサイズを引いた額です。
- 2020年5月28日以降に起動したタスク（1.4.0以降）は**AES-256**で暗号化され、AWS所有キーまたは顧客管理のKMSキーを使えます。
- 2022年11月18日以降のタスクは、使用量がTask Metadata Endpoint v4とContainer Insightsに`ephemeralStorage`指標として報告されます。
- Fargateが予約する領域は課金されず指標にも出ませんが、`df`には見えます。
- 永続ストレージが必要なら、同じECSの**EBSボリューム**（ブロック）か**EFS**（共有ファイルシステム）を付けます。一時ストレージはタスクが止まると消えます。

Windowsコンテナは一時ストレージの拡張に対応していません。

### 2.3 Fargateの料金構造 — 秒単位課金とGraviton 20%

Fargateの料金は**要求したvCPU、メモリ、OS、アーキテクチャ、追加ストレージ**の5軸で計算します。課金は**コンテナイメージのダウンロード開始からタスク終了まで**を秒単位で切り上げ、Linuxは最低1分、Windowsは最低5分です。アプリが起動する前のイメージpull時間も課金され、短いバッチでも1分は取られます。

| 項目（us-east-1、2026年12月） | Linux/X86 | Linux/ARM（Graviton） | 補足 |
|---|---|---|---|
| vCPU | $0.04048 / vCPU時間 | $0.03238 / vCPU時間 | ARMが約20%安い |
| メモリ | $0.004445 / GB時間 | $0.00356 / GB時間 | ARMが約20%安い |
| Windows CPU | $0.0915 / vCPU時間 | — | WindowsはX86のみ |
| Windows OSライセンス | $0.046 / vCPU時間 | — | CPUとは別軸 |
| Windowsメモリ | $0.01 / GB時間 | — | — |
| 追加一時ストレージ | $0.00011088 / GB時間 | 同じ | 20 GiB超過分のみ |

1 vCPU・2 GBのサービスを1か月（730時間）動かし続けると、Linux/X86は`(0.04048 + 2×0.004445) × 730 ≈ $36.04`、ARMは`(0.03238 + 2×0.00356) × 730 ≈ $28.84`です。4 vCPU・8 GBならX86が約$144.15、ARMが約$115.36まで差が広がります。ARMへの切り替えは同じタスク定義で`cpuArchitecture: ARM64`とarm64イメージを変えるだけです。ネイティブライブラリやJNIを持つJavaイメージは、依存関係をarm64向けにビルドし直す必要があります。

これとは別に、タスクに**パブリックIPv4アドレス**を付けると時間課金が加わり、CloudWatch Logs・データ転送・ALBなどの料金も乗ります。プライベートサブネット＋NATや、ECR・S3のInterface/Gatewayエンドポイントの組み合わせのほうがパブリックIPより安いことがよくあります。

### 2.4 Savings PlansとFargate Spot

Fargateのコストを下げる手段は二つあり、併用できます。

| 手段 | 割引 | 対象 | 注意点 |
|---|---|---|---|
| Compute Savings Plans（1年） | 約17〜26% | EC2・Lambda・FargateのvCPU・メモリ、リージョン・ファミリー不問 | 時間あたりのドル約束。使い切れない約束は損 |
| Compute Savings Plans（3年） | 最大約52% | 同上 | ECS料金ページは52%、Fargate料金ページは「最大50%」と表記 |
| Fargate Spot | 最大70% | Linux/X86・ARM、**Amazon ECS専用** | 2分前の終了警告、容量不足時はタスクが待機・再試行。Spot使用分にSavings Plansは適用外 |

Savings Plansは**FargateのvCPUとメモリ料金にだけ**適用され、WindowsのOSライセンス料金は割引されません。Fargate Spotの割引はタスク全体のコストに適用されます。そこで「基本容量はSavings Plans、混む時間に増える分はFargate Spot」のように重ねるのが一般的です。ただしSpot容量が足りないとき、Fargateはオンデマンドに切り替えません。サービスはSpot容量が空くまでタスクの起動を再試行し、タスクが1つだけのサービスはその間止まったままです。Spotを混ぜるときは余裕のあるオンデマンドの`base`を一緒に確保してください（5.1節）。

### 2.5 タスクサイズの決め方 — JVMとサイドカー

Fargateのサイジングの基準は「CPU使用率」ではなく**ピーク時のメモリとレイテンシ**です。メモリはハード上限で、超えるとOOM Killされてタスクは`STOPPED`（exit code 137）になります。CPUはタスク上限の中で、コンテナのリクエスト比率に応じて分け合います。

- Java 21以降はコンテナ認識（`UseContainerSupport`）が既定なので、`-XX:MaxRAMPercentage=70~75`程度でヒープを確保し、残りをメタスペース・スレッドスタック・ダイレクトバッファに回します。`-Xmx`を固定値で書くと、タスクサイズを変えるたびにイメージを作り直すことになります。
- サイドカー（ログルーター、Envoyプロキシ、OTelコレクター）のメモリとCPUも同じタスクから出ます。FireLensのFluent Bitサイドカーだけでも128〜256 MiBを見込むのが安全です。
- 0.25・0.5 vCPUのタスクはJVMを動かすには小さすぎます。Spring Bootサービスは最小1 vCPU・2 GiBから始め、Container Insightsの`MemoryUtilization`の最大値を見て減らします。
- Container Insights（6.2節）のタスク別`MemoryUtilization`・`CpuUtilization`を2週間ほど集め、p95をタスクサイズの70%以内に収めるのが実用的な目標です。

## 3. 無停止デプロイ — ネイティブBlue/Green・Canary・Linear、ライフサイクルフック、Circuit Breaker

### 3.1 四つのデプロイ戦略

ECSサービスのデプロイコントローラーは`ECS`（既定）と`EXTERNAL`（CodeDeploy）があります。2025〜2026年に追加されたネイティブ戦略は、すべて`ECS`コントローラーの`deploymentConfiguration.strategy`で選びます。

| 戦略 | トラフィック転換 | ロールバック | デプロイ中のリソース | 向いている場面 |
|---|---|---|---|---|
| `ROLLING`（既定） | 新タスクを起動し、旧タスクを1つずつ置き換え | 失敗タスクの再起動、または`ROLLBACK`要求 | 最大`maximumPercent`（既定200%）まで | ほとんどの一般サービス、シンプルさ |
| `BLUE_GREEN` | BlueとGreenを同時に起動して切り替え。テストリスナーで検証可能 | ベイク時間内ならBlueへ即時戻し | 2倍（瞬間最大200%） | 無停止と即時ロールバック、転換前のテストトラフィック検証 |
| `CANARY` | 一定割合（既定5%）だけGreenに流し、ベイク後に100% | アラーム・フック失敗で自動ロールバック | 2倍 | 少数のユーザーに先に見せてリスクを下げる |
| `LINEAR` | 同じ割合（既定10%）ずつ複数段階で100%まで | 各段階のベイク中の失敗でロールバック | 2倍 | 負荷が均一なサービスでゆっくり転換 |

ネイティブBlue/Greenは2025年7月17日に登場し、**CodeDeployなしで**ECSサービスの中で動き、追加料金はありません。ALB・NLB・ECS Service Connect・VPC Latticeを使うサービスで動きます。ローリングは`minHealthyPercent`（既定100%）と`maximumPercent`（既定200%）で置き換えの速さを制御します。既定の`minimumHealthyPercent=100`は「新タスクが健康になるまで旧タスクを止めない」という意味で無停止ですが、そのぶん一時的に200%の容量を使います。コストを惜しんで`maximumPercent=100`、`minimumHealthyPercent=50`にすると、デプロイ中に容量が半分に落ちる時間が生まれます。

### 3.2 ネイティブBlue/Green — 6フェーズとライフサイクルフック

Blue/Greenはサービスのリビジョンを不変に保ち、Greenリビジョンを別に起動します。トラフィックはALB（またはNLB・Service Connect・Lattice）が移し、ECSは次の6フェーズで進みます。

1. **Preparation** — Blueの隣にGreen環境を作り準備します。
2. **Deployment** — Greenリビジョンで新タスクを起動します（Blueは100%のトラフィックを維持）。
3. **Testing** — テストリスナーやテストトラフィックでGreenを検証します。
4. **Traffic shift** — Canary・Linear・All-at-onceでGreenへ本番トラフィックを移します。
5. **Monitoring（ベイク）** — ベイク時間のあいだBlueとGreenを併走させ、指標・アラーム・フックを確認します。問題があればBlueへロールバックします。
6. **Completion** — Blueタスクを片付けます。

```mermaid
flowchart TB
  A["PRE_SCALE_UP<br/>フック・検証"] --> B["SCALE_UP<br/>Greenタスク起動<br/>ヘルスチェック"]
  B --> C["POST_SCALE_UP<br/>フック"]
  C --> D["TEST_TRAFFIC_SHIFT<br/>テストリスナーで検証"]
  D --> E["PRE/PRODUCTION_TRAFFIC_SHIFT<br/>BlueからGreenへ"]
  E --> F["BAKE_TIME<br/>Blue・Green併走"]
  F -->|"アラーム・フック失敗"| G["ロールバック<br/>Blue維持"]
  F -->|"正常"| H["CLEAN_UP<br/>Blue停止"]
```

各フェーズには**ライフサイクルフック**を付けられます。フックは2種類です。**Lambdaフック**は指定したLambdaを呼び出してスモークテスト・メトリクス照会・承認呼び出しなどの検証コードを走らせ、失敗すればデプロイを失敗にしてロールバックします。**ポーズフック**はデプロイを止め、人が`ContinueServiceDeployment`を呼ぶまで待ちます。

| ライフサイクル段階 | 意味 | フック |
|---|---|---|
| `RECONCILE_SERVICE` | アクティブなリビジョンが2つ以上あるとき、新デプロイ前に整理 | 可 |
| `PRE_SCALE_UP` | Green起動前、Blueのみが100%トラフィック | 可 |
| `SCALE_UP` | Greenタスクの起動 | 不可 |
| `POST_SCALE_UP` | Green起動完了、トラフィックはまだBlue | 可 |
| `TEST_TRAFFIC_SHIFT` | テストトラフィックをGreenへ | Lambdaのみ |
| `POST_TEST_TRAFFIC_SHIFT` | テストトラフィック転換完了 | 可 |
| `PRE_PRODUCTION_TRAFFIC_SHIFT` | 各本番転換の直前（Canary・Linearでは各段階ごと） | 可 |
| `PRODUCTION_TRAFFIC_SHIFT` | 本番トラフィックの転換 | Lambdaのみ |
| `POST_PRODUCTION_TRAFFIC_SHIFT` | 本番転換完了 | 可 |
| `BAKE_TIME` | BlueとGreenの併走 | 不可 |
| `CLEAN_UP` | Blueの片付け完了 | 不可 |

時間制限も押さえてください。各段階は最大**24時間**、ポーズフックは最大**20,160分（14日）**、デプロイ全体は**30日**です。CloudFormationでデプロイすると全体に36時間の制限がさらに付きます。NLBを使うBlue/Greenは`TEST_TRAFFIC_SHIFT`と`PRODUCTION_TRAFFIC_SHIFT`にそれぞれ**10分**が加わります。Blue/Greenはデプロイ中に2つのリビジョンが同時に動くのでFargate費用が一時的に2倍になり、Blueリビジョンは`CLEAN_UP`まで残ります。

### 3.3 CanaryとLinear — 2025年10月30日追加

2025年10月30日にECSへ**Canary**と**Linear**が組み込まれ、CodeDeployが担っていたトラフィック分割をECSだけでできるようになりました。設定は`deploymentConfiguration`の`canaryConfiguration`・`linearConfiguration`に置きます。

| 項目 | Canary | Linear |
|---|---|---|
| 割合 | `canaryPercent`（0.1〜100、0.1刻み、既定**5.0**） | `stepPercent`（3.0〜100、0.1刻み、既定**10.0**） |
| 待ち時間 | `canaryBakeTimeInMinutes`（0〜1440分、既定**10分**） | `stepBakeTimeInMinutes`（0〜1440分、既定**6分**）、100%到達後は適用しない |
| 転換方式 | 割合ぶん流してから一度に100% | 同じ割合ずつ100%まで繰り返し |
| フック呼び出し | `PRODUCTION_TRAFFIC_SHIFT`・`PRE_PRODUCTION_TRAFFIC_SHIFT`が各転換段階ごとに発火 | 同じ |
| Express Modeの既定 | 5%、3分ベイク | — |

```bash
aws ecs update-service --cluster prod --service orders-api \
  --task-definition orders-api:42 \
  --deployment-configuration '{
    "strategy":"CANARY",
    "canaryConfiguration":{"canaryPercent":5.0,"canaryBakeTimeInMinutes":10},
    "alarms":{"alarmNames":["orders-api-5xx","orders-api-p99-latency"],"rollback":true}
  }'
```

Canaryは「5%にしばらく見せて問題なければ全員へ」なので、少数のユーザーに先に見せるリスクを減らします。Linearは「10% → 20% → … → 100%」のように負荷を均等に分けて移すので、ピークが大きくタスクごとの処理量が違うサービスに向いています。どちらも`deploymentController`が`ECS`である必要があり、ロールバックはアラーム・フック・`StopServiceDeployment`で行います。

### 3.4 Deployment Circuit Breaker — 2026年7月1日から閾値を変えられる

Deployment Circuit Breakerは、新しいタスクが健康な状態に届かないとデプロイを`FAILED`にし（ロールバックを有効にしていれば）最後に成功したデプロイへ戻します。判定は2段階です。**第1段階**は新タスクが`RUNNING`に遷移するか、**第2段階**は`RUNNING`のタスクがELBヘルスチェック・Cloud Mapサービスのヘルスチェック・コンテナヘルスチェックを通るかを見ます。

2026年7月1日から、失敗の数え方と閾値を指定できるようになりました。

| 設定 | 値 | 意味 |
|---|---|---|
| `resetOnHealthyTask` | `true`（既定） | consecutiveモデル。healthyになったタスクで失敗カウントを0に戻す |
| | `false` | cumulativeモデル。healthyなタスクが途中で立っても失敗を累積 |
| `thresholdConfiguration.type` | `BOUNDED_PERCENT`（既定） | `value% × desiredCount`、結果を**3〜200**に補正 |
| | `UNBOUNDED_PERCENT` | 上下限なしの割合（値1〜100）、大規模サービス向け |
| | `COUNT` | 希望タスク数に関係なく固定の失敗回数 |
| `value` | 既定50 | 割合タイプなら%、`COUNT`なら回数 |

つまり既定（`BOUNDED_PERCENT` 50、consecutive）は、desired countが1でも**3回失敗しないと**発動しません。開発・ステージングで素早く戻したいなら`COUNT` 2＋cumulativeに下げ、起動が不安定なアプリは既定値かそれ以上にしておきます。

```bash
aws ecs create-service --cluster prod --service-name orders-api --desired-count 4 \
  --deployment-configuration \
    "deploymentCircuitBreaker={enable=true,rollback=true,resetOnHealthyTask=false,thresholdConfiguration={type=COUNT,value=3}}" \
  --task-definition orders-api:42 --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[subnet-aaa,subnet-bbb],securityGroups=[sg-ccc],assignPublicIp=DISABLED}"
```

手動ロールバックは**2025年5月5日**に追加された`StopServiceDeployment`（`stop-service-deployment --stop-type ROLLBACK`）で行います。アラームもサーキットブレーカーも捉えなかった失敗（データだけ間違えるバグなど）を、コンソールの「Roll back」ボタン1回で最後のsteady stateリビジョンまで戻します。ロールバック設定を有効にしていないサービスでも動き、状態は`ROLLBACK_REQUESTED → ROLLBACK_IN_PROGRESS → ROLLBACK_SUCCESSFUL`と進みます。ヘルスチェックと起動遅延の基本は[Kubernetes Probe・リソース設計](/ja/posts/k8s-probes-and-resources-design/)と同じ考え方です。

## 4. ALB Connection DrainingとGraceful Shutdown — 502をなくす停止順序

### 4.1 タスクが止まる順序

Fargateタスクのライフサイクルは`RUNNING → DEACTIVATING → STOPPING → STOPPED`です。サービスがタスクを止めるとき、ECSはまず**DEACTIVATING**でALBターゲットグループからの解除（deregister）を行い、ターゲットが`draining → unused`になるまで待ちます。ドレイニングが終わると**STOPPING**に移り、コンテナに`STOPSIGNAL`（既定`SIGTERM`）を送り、`stopTimeout`のあいだ待って`SIGKILL`を送ります。

```mermaid
sequenceDiagram
  participant ECS as ECSサービス
  participant TG as ALBターゲットグループ
  participant App as コンテナ
  ECS->>TG: ターゲット解除を要求
  Note over TG: draining状態 · 新規リクエストは別タスクへ
  TG-->>App: 既存の接続と処理中リクエストは継続
  TG-->>ECS: unusedに到達（deregistration delay経過）
  ECS->>App: SIGTERMを送信
  App-->>App: グレースフル終了 · 最大stopTimeout
  ECS->>App: 終了しない場合はSIGKILL
  Note over ECS: STOPPED
```

大事なのは**ドレイニングがSIGTERMより先**だという点です。アプリがSIGTERMを受けたときには、ALBはもう新規リクエストを送っていません。それでもデプロイ中に502が出るなら、たいてい次の3つのどれかです——ターゲットが`unused`になる前にアプリが死んだ（ドレイニングが短すぎる）、タスクがSIGTERMを受けて処理中のリクエストを捨てて終了した、または新タスクがヘルスチェックを通っていない（通った直後に失敗した）状態でトラフィックを受けた。

### 4.2 二つのタイマー — deregistration delayとstopTimeout

| パラメータ | 場所 | 既定 | 範囲 | 補足 |
|---|---|---|---|---|
| `deregistration_delay.timeout_seconds` | ALBターゲットグループ | **300秒** | 0〜3600秒 | 処理中リクエストやアクティブ接続がなければ解除は即完了するが、状態表示はタイムアウトまで`draining`のまま |
| `stopTimeout` | コンテナ定義 | **30秒** | 2〜120秒（Fargate） | `SIGTERM`から`SIGKILL`まで。Linuxプラットフォーム1.3.0以降 |
| `healthCheckGracePeriodSeconds` | ECSサービス | 0 | — | 新タスクのヘルスチェック失敗を無視する起動猶予 |
| ヘルスチェックの間隔・タイムアウト・閾値 | ALBターゲットグループ | 30秒・5秒・5回（healthy）・2回（unhealthy） | ターゲットグループ設定 | JVMの初回応答が5秒を超えると失敗が重なる |
| `idle_timeout.timeout_seconds` | ALB | 60秒 | 1〜4000秒 | ALBがアイドルのkeep-alive接続を閉じる時間 |

二つのタイマーは順番に適用されます。最悪の場合、タスク停止にかかる時間は**ドレイニング（deregistration delay）＋stopTimeout**で、ドレイニングは処理中のリクエストが終わるまで待つので、ドレイニングが終わった時点でアプリに残っているリクエストはほぼありません。そのため`stopTimeout`は「ドレイニング後に残った後片付け（SIGTERM処理、コネクションプールを閉じる、ログのフラッシュ）」に使う時間として考えれば十分です。

実務の設定はサービスの性質で分かれます。

- **普通のAPI**（応答p99が1〜2秒）：ドレイニング30〜60秒、`stopTimeout`30秒、アプリのグレースフルタイムアウト20〜25秒。既定の300秒はデプロイを遅くするだけなので縮めます。
- **長いリクエスト・アップロード・ストリーミング**（数分〜数十分）：ドレイニングを最も長いリクエストより長く（例：600秒）。この場合はFargate Spotは使えません（4.3節）。
- **速い応答だけの内部API**：ドレイニングは短く（10〜30秒）。ただしAWSドキュメントが警告する5秒のような値は長いリクエストで5xxにつながるので注意します。

### 4.3 Fargate Spotの2分警告 — SIGTERMがそのままシャットダウン

Fargate Spotタスクが回収されるときは、**2分前の終了警告**がEventBridgeのタスク状態変更イベントとして届き、同時にタスクのコンテナへ`SIGTERM`が届きます。この`SIGTERM`は「ドレイニングが終わったあと」ではなく**警告と同時に**来ます。しかもFargate Spotタスクは、ターゲットグループからの解除が`STOPPED`まで保証されない場合があるという案内が残っています。オンデマンドと同じ順序を期待してはいけません。

1. **ドレイニングを120秒より短く** — ターゲットグループの`deregistration_delay.timeout_seconds`を60〜90秒にします。2分以内に解除と終了の両方が終わる必要があります。
2. **SIGTERMハンドラーで解除を保証** — アプリのSIGTERMハンドラーが`DeregisterTargets`を1回呼ぶ、またはEventBridgeのタスク状態変更イベント（`StopCode=TerminationNotice`）でLambdaを動かして解除します。その後ドレイニング時間だけ待ってからサーバーを閉じます。
3. **`stopTimeout`は120秒以下** — Fargateの上限が120秒なので、警告時刻から数えて全体2分以内に収まります。
4. **`base`にオンデマンドの最小数を置く** — Spotだけで動かすと、容量不足時にタスクが1つも立たないことがあります（5.1節）。

### 4.4 Spring Boot 4とコンテナ — SIGTERMをアプリまで届ける

EC2でも同じですが、コンテナではまず**SIGTERMがJavaプロセスまで届くか**が問題です。

- **exec形式のENTRYPOINT**：`ENTRYPOINT ["java","-jar","/app/app.jar"]`のようにJSON配列で書きます。シェル形式（`ENTRYPOINT java -jar ...`）は`/bin/sh -c`がPID 1になり、SIGTERMを子プロセスへ転送しないことがあります。`STOPSIGNAL SIGTERM`（既定値）はそのままで構いません。
- **Spring Bootの設定**：`server.shutdown: graceful`と`spring.lifecycle.timeout-per-shutdown-phase: 25s`を有効にします。この値は`stopTimeout`（例：30秒）より短くないとSIGKILLで切られます。
- **Tomcatのkeep-aliveとALBのidle timeout**：Tomcatのkeep-aliveがALBの`idle_timeout`（既定60秒）より短いと、ALBが再利用しようとした接続をTomcatが先に閉じていて、断続的な502になります。`server.tomcat.keep-alive-timeout: 65s`のようにALBより長くするか、ALBのidle timeoutを短くします。
- **起動猶予**：JVMの起動に30〜60秒かかるなら`healthCheckGracePeriodSeconds`をそれより長くし、ヘルスチェックはreadinessパス（`/actuator/health/readiness`）にします。ALBヘルスチェックは`healthyThreshold`回連続で成功しないと正常にならないので、猶予は「起動＋ヘルスチェック成功」までを覆う必要があります。

```yaml
server:
  shutdown: graceful
  tomcat:
    keep-alive-timeout: 65s
spring:
  lifecycle:
    timeout-per-shutdown-phase: 25s
management:
  endpoint:
    health:
      probes:
        enabled: true
  endpoints:
    web:
      exposure:
        include: health,info,prometheus
```

| 502が出る瞬間 | 確認すること | 対処 |
|---|---|---|
| デプロイ中の旧タスクだけ | ドレイニングがリクエストより短い、SIGTERM処理なし | ドレイニングを延ばす、graceful shutdownを有効にする |
| 新タスクが立った直後 | ヘルスチェックパス・猶予・安定閾値 | `healthCheckGracePeriodSeconds`、`healthyThreshold`を調整 |
| 平常時に断続的 | keep-aliveタイムアウトの不一致、処理中に接続を閉じる | Tomcat keep-alive > ALB idle timeout |
| 特定のターゲットだけ失敗 | `127.0.0.1`だけでlisten、ポートマッピング誤り | `0.0.0.0`にバインド、ターゲットグループのポートを確認 |
| デプロイ中に一部だけ | `maximumPercent`・`minimumHealthyPercent`で容量不足 | `minHealthyPercent`100を維持、`maximumPercent`200 |

## 5. オートスケーリングとCapacity Provider Strategy — base・weight、Target Tracking

### 5.1 Capacity Provider Strategy — baseとweight

Fargateクラスターには既定で`FARGATE`と`FARGATE_SPOT`のcapacity providerがあります。サービスに付ける**capacity provider strategy**は、各providerに`base`と`weight`を与えます。

| フィールド | 意味 | 既定値 |
|---|---|---|
| `capacityProvider` | `FARGATE`、`FARGATE_SPOT`、またはManaged Instancesのcapacity provider ARN | — |
| `base` | このproviderに**最低でも**常に置くタスク数。先に埋まる | 0 |
| `weight` | `base`を埋めた残りのタスクをprovider間で分ける重み | 0 |

たとえば`desiredCount=10`で`FARGATE base=2 weight=1`、`FARGATE_SPOT weight=3`なら、2タスクは必ずオンデマンド、残り8タスクは1:3に分かれてオンデマンド2・Spot6になります。`base`を持つproviderは常にその数だけ確保されるので、Spotが空でも基幹容量は生きています。

```json
[
  { "capacityProvider": "FARGATE", "base": 2, "weight": 1 },
  { "capacityProvider": "FARGATE_SPOT", "weight": 3 }
]
```

```bash
aws ecs create-service --cluster prod --service-name orders-api \
  --task-definition orders-api:42 --desired-count 10 \
  --capacity-provider-strategy \
    capacityProvider=FARGATE,base=2,weight=1 capacityProvider=FARGATE_SPOT,weight=3 \
  --network-configuration "awsvpcConfiguration={subnets=[subnet-aaa,subnet-bbb],securityGroups=[sg-ccc]}"
```

Terraformでは`aws_ecs_service`の`capacity_provider_strategy`ブロックを繰り返します。

```hcl
resource "aws_ecs_service" "orders" {
  name            = "orders-api"
  cluster         = aws_ecs_cluster.prod.id
  task_definition = aws_ecs_task_definition.orders.arn
  desired_count   = 10

  capacity_provider_strategy {
    capacity_provider = "FARGATE"
    base              = 2
    weight            = 1
  }
  capacity_provider_strategy {
    capacity_provider = "FARGATE_SPOT"
    weight            = 3
  }
}
```

注意点は3つです。① `launchType`と`capacityProviderStrategy`は**同時に**指定できません。② `base`は`weight`より優先され、`base`だけあって`weight=0`のproviderは超過タスクを受け取りません。③ クラスターレベルの既定戦略（`defaultCapacityProviderStrategy`）を置けばサービスごとに繰り返さずに済み、Managed Instancesを混ぜるときはcapacity providerをクラスターへ関連付けてから戦略に入れます。

### 5.2 Service Auto Scaling — Target Tracking

ECSサービスのオートスケーリングは**Application Auto Scaling**が行います。スケール対象は`ecs:service:DesiredCount`で、最小・最大タスク数を登録してからターゲット追跡ポリシーを付けます。

| 指標 | PredefinedMetricType | 向いている場面 | 注意点 |
|---|---|---|---|
| サービスの平均CPU | `ECSServiceAverageCPUUtilization` | CPUがボトルネックの一般サービス | メモリのボトルネックは見えない |
| サービスの平均メモリ | `ECSServiceAverageMemoryUtilization` | GCやキャッシュでメモリ使用率が高いJVM | 負荷が下がってもなかなか減らない |
| ターゲットあたりのリクエスト数 | `ALBRequestCountPerTarget` | IO待ち中心でCPUが低いサービス | `ResourceLabel`を`app/<ALB>/<ターゲットグループ>`形式で正確に指定 |

```mermaid
flowchart TB
  A["CloudWatchを1分ごとに収集<br/>CPU・メモリ・リクエスト"] --> B{"目標値を超えた？"}
  B -->|"はい"| C["スケールアウト<br/>タスク追加・冷却なし"]
  B -->|"いいえ"| D{"目標より10%以上低い？"}
  D -->|"はい・冷却経過"| E["スケールイン<br/>既定クールダウン300秒"]
  D -->|"いいえ"| F["維持"]
```

Target Trackingは増やすときは積極的、減らすときは保守的です。指標が目標を超えれば必要なだけすぐ増やしますが、減らすときは「1タスク減らすとまた目標を超えそう」なら減らさず、指標が目標より**10%以上低い**状態が続いてから減らします。クールダウンの既定値はECSサービスで**スケールアウト・スケールインとも300秒**、ポリシーを複数付けると**1つでもアウト条件ならアウト、すべてがイン条件ならイン**です。

```bash
aws application-autoscaling register-scalable-target \
  --service-namespace ecs --resource-id service/prod/orders-api \
  --scalable-dimension ecs:service:DesiredCount \
  --min-capacity 4 --max-capacity 40

aws application-autoscaling put-scaling-policy \
  --policy-name orders-api-cpu --policy-type TargetTrackingScaling \
  --service-namespace ecs --resource-id service/prod/orders-api \
  --scalable-dimension ecs:service:DesiredCount \
  --target-tracking-scaling-policy-configuration '{
    "TargetValue": 60.0,
    "PredefinedMetricSpecification": {
      "PredefinedMetricType": "ECSServiceAverageCPUUtilization"
    },
    "ScaleOutCooldown": 60,
    "ScaleInCooldown": 300
  }'

aws application-autoscaling put-scaling-policy \
  --policy-name orders-api-alb --policy-type TargetTrackingScaling \
  --service-namespace ecs --resource-id service/prod/orders-api \
  --scalable-dimension ecs:service:DesiredCount \
  --target-tracking-scaling-policy-configuration '{
    "TargetValue": 800.0,
    "PredefinedMetricSpecification": {
      "PredefinedMetricType": "ALBRequestCountPerTarget",
      "ResourceLabel": "app/orders-alb/1234567890abcdef/targetgroup/orders-tg/abcdef1234567890"
    },
    "ScaleOutCooldown": 60,
    "ScaleInCooldown": 300
  }'
```

実務のコツです。

- ECSは1分ごとに指標を出し、新タスクの起動（Fargate起動＋JVM＋ヘルスチェック）には30〜90秒かかります。トラフィックが急に集まるとターゲット追跡の反応が遅れることがあります。ピーク時刻が決まっているなら**Scheduled Scaling**で先に増やしておきます。
- CPU目標は50〜60%が無難です。タスクを大きくしてCPU使用率が低く出るなら、`ALBRequestCountPerTarget`で遅延やリクエスト量を基準にしたほうが正確です。
- スケールイン直後のタスクを守りたい、長い処理が走っているタスクを残したいときは`UpdateTaskProtection`（タスクのスケールイン保護）を使います。`expiresInMinutes`で延長でき、終わったら`ProtectionEnabled=false`で解除します。
- `MinimumHealthyPercent`の既定100%を保つと、デプロイ中のスケールインと重なっても旧タスクを残します。

### 5.3 スケーリングとデプロイ・Spotの相互作用

スケーリングはデプロイと同じ`desiredCount`を使うので互いに影響します。`BOUNDED_PERCENT`のサーキットブレーカーは**デプロイ中の最新desiredCount**で閾値を計算し直し（スケールアウト中は許容失敗数が大きくなる）、`maximumPercent`は実行中・待機中のタスク数の上限です。Fargate Spotの比率が大きいサービスはスケールアウトするほどSpot容量を多く要求するので、`base`にオンデマンドの余裕を残し、`maxCapacity`はSpot容量の限界より少し高めにします。容量が足りないときはECSがタスクを`PENDING`のまま再試行し、その間CloudWatchの`CPUUtilization`は低く見えることがあります。

## 6. 観測性・デバッグ、症状別トラブルシューティング、チェックリスト12項目

### 6.1 ログ — awslogsとFireLens

Fargateが対応するログドライバーは`awslogs`、`splunk`、`awsfirelens`の3つです。一番簡単なのは`awslogs`（CloudWatch Logs）で、命名規則・フィールド加工・複数宛先へのルーティングが必要なら**FireLens**（Fluent Bitサイドカー）を使います。

```json
{
  "containerDefinitions": [
    {
      "name": "app",
      "image": "111122223333.dkr.ecr.ap-northeast-2.amazonaws.com/orders-api:42",
      "essential": true,
      "portMappings": [{ "containerPort": 8080 }],
      "stopTimeout": 30,
      "logConfiguration": {
        "logDriver": "awsfirelens",
        "options": {
          "Name": "cloudwatch",
          "region": "ap-northeast-2",
          "log_group_name": "/ecs/orders-api",
          "log_stream_prefix": "app/",
          "auto_create_group": "true"
        }
      }
    },
    {
      "name": "log_router",
      "image": "public.ecr.aws/aws-observability/aws-for-fluent-bit:stable",
      "essential": true,
      "firelensConfiguration": { "type": "fluentbit" },
      "memoryReservation": 128
    }
  ]
}
```

`awslogs`を使うときは`awslogs-group`、`awslogs-region`、`awslogs-stream-prefix`を必ず指定し、タスク実行ロールに`logs:CreateLogStream`・`logs:PutLogEvents`があるか確認します。ログが見えないときは実行ロールの権限かロググループのリージョンを先に見ます。

### 6.2 Container Insightsとサービス指標

**CloudWatch Container Insights**を有効にすると、クラスター・サービス・タスク単位のCPU・メモリ・ネットワーク・ストレージ指標とログがダッシュボードに集まります。Fargateはタスク別の`CpuUtilization`、`MemoryUtilization`、`NetworkRxBytes`、`NetworkTxBytes`、`StorageReadBytes`、`StorageWriteBytes`を出し、2022年11月18日以降のタスクは一時ストレージの予約量と使用量も報告します。コンテナ単位の細かい指標が必要なら、enhanced observabilityオプション（追加費用）を検討します。

オートスケーリングに使うECSサービス指標（`CPUUtilization`、`MemoryUtilization`）は1分間隔で別に発行されます。Container Insightsを有効にしなくても出るので、オートスケーリングだけが必要ならContainer Insights全体を有効にする必要はありません。

### 6.3 ECS Exec — SSHなしでコンテナに入る

**ECS Exec**はAWS Systems Manager（SSM）セッション経由で、実行中のコンテナにシェルを付けます。タスクにSSHや踏み台ホストを開かずに済み、セッションの入出力をS3やCloudWatch Logsに残せます。条件は3つです。

1. サービスまたはタスクで`enableExecuteCommand`を有効にします（`aws ecs update-service --enable-execute-command`）。すでに動いているタスクには反映されないので、`--force-new-deployment`で新しいタスクを起動します。
2. タスクロールに`ssmmessages:CreateControlChannel`、`ssmmessages:CreateDataChannel`、`ssmmessages:OpenControlChannel`、`ssmmessages:OpenDataChannel`を付けます。
3. ローカルにSession Managerプラグインをインストールします。

```bash
aws ecs execute-command --cluster prod --task 0a1b2c3d4e5f \
  --container app --interactive --command "/bin/sh"
```

ECS Execは主にFargateのLinuxタスクで使い、本番では誰がいつ接続したかをCloudTrailとセッションログに残しておくのがよいです。

### 6.4 Task Metadata Endpoint v4 — コンテナが自分の情報を読む

Fargateタスクの中には`ECS_CONTAINER_METADATA_URI_V4`環境変数があり、このアドレス（`http://169.254.170.2/v4/...`）でタスク・コンテナの情報を読みます。タスクIDをログの相関IDに使ったり、一時ストレージの使用量やリソース上限をアプリ自身が確認したりするときに使います。

```bash
curl -s "$ECS_CONTAINER_METADATA_URI_V4/task" | jq '{TaskARN, Family, Revision, AvailabilityZone, Limits, containers: [.Containers[] | {Name, Limits, Health}]}'
curl -s "$ECS_CONTAINER_METADATA_URI_V4/task/stats" | jq '.ephemeralStorage'
```

応答には`TaskARN`、`Family`、`Revision`、`DesiredStatus`、`Limits`（CPU・メモリ）、`Containers`（名前・イメージ・ヘルス・上限）、`AvailabilityZone`などが入ります。このエンドポイントはタスク内部からしかアクセスできず、リクエストが集中すると`429`を返すので、リクエストごとに呼ばず、一度読んでキャッシュしてください。

### 6.5 診断コマンド

```bash
aws ecs describe-services --cluster prod --services orders-api \
  --query 'services[0].{desired:desiredCount,running:runningCount,pending:pendingCount,deployments:deployments[].{status:status,rollout:rolloutState,reason:rolloutStateReason}}'

aws ecs describe-tasks --cluster prod --tasks <task-arn> \
  --query 'tasks[0].{last:lastStatus,stop:stopCode,reason:stoppedReason,containers:containers[].{name:name,exit:exitCode,reason:reason,health:healthStatus}}'

aws elbv2 describe-target-health --target-group-arn <target-group-arn>
aws ecs list-service-deployments --cluster prod --service orders-api
aws logs tail /ecs/orders-api --follow --since 15m
```

### 6.6 症状別トラブルシューティング

| 症状 | 主な原因 | 確認・対処 |
|---|---|---|
| タスク`STOPPED`、exit code 137 | メモリOOM Kill、または`stopTimeout`後のSIGKILL | `MemoryUtilization`最大値、`MaxRAMPercentage`調整、タスク拡大 |
| タスク`STOPPED`、exit code 143 | SIGTERMで正常終了 | デプロイ・スケールイン・Spot回収の時刻と一致するか確認 |
| タスク`STOPPED`、exit code 1 | アプリの起動失敗（設定・DB・環境変数） | CloudWatch Logsで最初の例外、`stoppedReason` |
| `ResourceInitializationError: unable to pull secrets or registry auth` | 実行ロール不足、プライベートサブネットでECR・Secrets Manager・SSMエンドポイントやNATがない | 実行ロールのポリシーとVPCエンドポイントを確認 |
| タスクが`PENDING`のまま | Fargate Spot容量不足、サブネットIP枯渇、ENI上限 | サービスイベント、オンデマンドの`base`追加、サブネットCIDR確認 |
| デプロイ中だけ502 | ドレイニング・SIGTERM・ヘルスチェック猶予 | 4.2〜4.4節のタイマーとgraceful shutdownを調整 |
| 平常時に断続的な502 | keep-aliveタイムアウトの不一致、アプリが先に接続を閉じる | Tomcat keep-alive > ALB idle timeout |
| 新タスクがALBでunhealthy | ヘルスチェックパス・ポートの不一致、5秒タイムアウト超過 | `/actuator/health/readiness`、`healthCheckGracePeriodSeconds`、タイムアウト調整 |
| デプロイがすぐ`FAILED` | サーキットブレーカー閾値が低い、タスク起動失敗 | `rolloutStateReason`、`thresholdConfiguration`調整 |
| スケールアウトしない | 指標がまだない、300秒クールダウン、`ResourceLabel`誤り、`maxCapacity`到達 | CloudWatch指標と`describe-scalable-targets`、ポリシー確認 |
| `No space left on device` | イメージ＋ログ＋`/tmp`が20 GiB超過 | `ephemeralStorage`増設（最大200 GiB）、ログローテーション、EFS |
| ECS Exec`TargetNotConnected` | 実行コマンドがタスクに反映されていない、タスクロール権限不足 | `--force-new-deployment`後に再試行、`ssmmessages`権限確認 |
| ログが空 | ログドライバー設定の欠落、実行ロール権限 | `awslogs-group`・リージョン・ストリーム接頭辞、`logs:PutLogEvents` |

### 6.7 実務チェックリスト12項目

1. **タスクサイズ**：ピークメモリp95が70%以内に収まるvCPU・メモリを選び、JVMは`MaxRAMPercentage`を使う。
2. **アーキテクチャ**：arm64（Graviton）イメージがあるならARMへ切り替え、vCPU・メモリ料金を約20%下げる。
3. **プラットフォームバージョン**：Linux `1.4.0`以降を使い、1.3.0が残っていないか確認する。
4. **一時ストレージ**：イメージとログを含めて20 GiBで足りるか見て、必要なら`ephemeralStorage`を200 GiB以内で増やす。
5. **デプロイ戦略**：無停止・即時ロールバックが必要なら`BLUE_GREEN`、少数先行なら`CANARY`、段階転換なら`LINEAR`を使う。
6. **サーキットブレーカー**：`enable=true`・`rollback=true`を有効にし、サービスに合わせて`thresholdConfiguration`を決める。
7. **アラームロールバック**：デプロイ設定の`alarms`に5xx・レイテンシーのアラームを付け、失敗や劣化を自動で戻す。
8. **ドレイニング**：`deregistration_delay.timeout_seconds`をリクエスト時間に合わせて（一般APIは30〜60秒）調整する。
9. **SIGTERM**：コンテナの`ENTRYPOINT`をexec形式にし、`stopTimeout`30秒・Springのgracefulタイムアウト25秒のように終了時間を合わせる。
10. **ヘルスチェック**：readinessパス、`healthCheckGracePeriodSeconds`、`healthyThreshold`を起動時間に合わせる。
11. **容量戦略**：`FARGATE`の`base`2＋`FARGATE_SPOT`のweightでオンデマンドの最小数を確保する。
12. **観測性**：Container Insights、ログドライバー、オートスケーリング指標（CPU・リクエスト数）と5xxアラームを付け、必要ならECS ExecとTask Metadata v4でデバッグする。

Fargateの運用でインシデントはたいてい「遅いデプロイ」と「デプロイ中の502」に絞られます。タスクサイズと料金（2〜3章）は一度決まるとめったに変わらず、デプロイ戦略と停止タイマー（3〜4章）はサービスが変わるたびに見直すべきものです。ネイティブのBlue/GreenとCanaryができた今、新規サービスは`BLUE_GREEN`か`CANARY`を既定にして、`stopTimeout`・ドレイニング・ヘルスチェックの3つを先に合わせるのが最も安全な出発点です。関連する記事として[Graceful Shutdown設計](/ja/posts/graceful-shutdown-design/)、[LambdaとRDS Proxyの接続設計](/ja/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/)、[Kubernetesオートスケーリング](/ja/posts/k8s-autoscaling-hpa-keda-karpenter-design/)、[Terraform・OpenTofu IaC](/ja/posts/terraform-opentofu-iac-production-design/)が続きます。
