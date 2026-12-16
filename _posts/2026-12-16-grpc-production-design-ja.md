---
layout: post
title: "gRPC実務設計：Protobuf互換性、HTTP/2ロードバランシング、Deadline・KeepaliveとSpring gRPCまで"
summary: "10ポッドに増やしたのにCPUは1番だけ。keepaliveを10秒にするとtoo_many_pingsで切断。Protobuf互換性、HTTP/2分散、Deadline、Keepalive、Retry、エラー、Spring gRPC 1.0まで整理。"
image: /img/og/grpc-production-design-ja.png
image_alt: "gRPC実務設計：Protobuf互換性、HTTP/2ロードバランシング、Deadline・KeepaliveとSpring gRPCまで"
category: 開発
lang: ja
ref: grpc-production-design
permalink: /ja/posts/grpc-production-design/
---

<dl class="facts">
  <div><dt>Keepalive</dt><dd>5分</dd></div>
  <div><dt>Jitter</dt><dd>±20%</dd></div>
  <div><dt>Spring gRPC</dt><dd>1.0</dd></div>
  <div><dt>grpc-java</dt><dd>1.77</dd></div>
</dl>

## 「ポッドを10台に増やしたのに1番だけ働いている」

金曜日の朝、注文サービスのgRPCサーバーがCPU 90%に達したので、HPAがポッドを1台から10台に増やしました。10分後のダッシュボードは、1番ポッドだけ90%、残り9台は2〜3%でした。トラフィックは変わらず、ポッドはすべてReadyでした。

原因は**gRPCチャネル**です。gRPCはHTTP/2を使い、HTTP/2は1本のTCP接続の中に複数のRPCストリームを同時に流します。クライアントは長寿命の接続を1本だけ開き、すべてのリクエストをそこに載せます。Kubernetesの`Service`（ClusterIP）はL4で、**TCP接続が確立する瞬間にだけ**ポッドを選びます。1本の接続が1番ポッドに付くと、その後に続くストリームはすべて1番ポッドに向かいます。ポッドを増やしても新しい接続がほとんど張られないので、スケールアウトは無力化されます。

そこで「接続を定期的に切って張り直させよう」と、クライアントのkeepaliveを10秒に短縮しました。すると数分後から、次のエラーが大量に出ました。

```
UNAVAILABLE: HTTP/2 error code: ENHANCE_YOUR_CALM
  debug data: too_many_pings
```

サーバーは既定で、クライアントが**5分に1回より頻繁に**PINGを送ると接続を`GOAWAY`で切ります。障害を直そうとした設定が、新しい障害を生んだのです。

どちらの事故もビジネスコードではなく**接続レイヤー**で起きています。gRPCはHTTP/1.1のRESTと異なる既定値を持ち、それを知らないと本番で静かに痛い目に遭います。この記事は次の順番で実務の基準をまとめます。

1. **Protobufスキーマ進化と互換性**（1章）
2. **HTTP/2多重化とK8s L7ロードバランシング**（2章）
3. **Deadline伝播とサーバー側のキャンセル処理**（3章）
4. **HTTP/2 PING Keepaliveと`too_many_pings`**（4章）
5. **Transparent Retry、Retry Policy、Retry Throttling**（5章）
6. **標準エラーモデル vs Rich Error Model**（6章）
7. **Spring gRPC 1.0の実務構成**（7章）
8. **実務チェックリスト12項目**（8章）

## 1. Protobufスキーマ進化と互換性

gRPC APIの契約は`.proto`ファイルです。HTTP APIならフィールド名の変更はサーバーとクライアントを同時にデプロイすれば済みますが、Protobufでは**フィールド番号**がワイヤーフォーマット上の同一性なので話が違います。一度公開したフィールド番号は事実上永久です。

### 1.1 フィールド番号と`reserved`

フィールド番号は1〜536,870,911で、そのうち19,000〜19,999はProtobuf実装のために予約されています。番号は3ビットのwire typeとともにvarintタグとして符号化されます。

| フィールド番号 | タグのサイズ |
|---|---|
| 1〜15 | 1バイト |
| 16〜2047 | 2バイト |

そのため、よく使うフィールドは若い番号に、後から追加するフィールドは後ろの番号に置くのが慣例です。若い番号15個を使い切ると、新しいフィールドごとに1バイト増えます。

フィールドを削除するときは、番号と名前を`reserved`に残します。

```proto
message Order {
  reserved 7, 9 to 11;
  reserved "legacy_note";

  string id = 1;
  int64 amount = 2;
  Status status = 3;
}
```

番号を予約しないと、将来の誰かがその番号を新しいフィールドに再利用でき、古いシリアライズデータが新しい意味で誤って解釈されます。フィールド名を予約するのは、JSON・TextFormatエンコーディングがフィールド名をそのまま使うからです。名前と番号は同じ`reserved`文に混ぜられません。

フィールド番号を変えることは**フィールドを削除して新しいフィールドを追加することと同じ**です。「番号の並びをきれいに」するリファクタリングが、最もよくある事故の原因です。

### 1.2 Wire-safe・Wire-compatible・Wire-unsafe

`protobuf.dev`のproto3ガイドは、スキーマ変更を3段階に分けています。

```mermaid
flowchart TD
  A["スキーマ変更"] --> B["Wire-safe<br/>フィールド追加・削除 + reserved<br/>enum値追加・新しいoneofへ移動"]
  A --> C["Wire-compatible<br/>int32 ↔ int64, string ↔ bytes<br/>値の範囲を管理するときだけ安全"]
  A --> D["Wire-unsafe<br/>フィールド番号の変更<br/>既存のoneofへフィールド移動"]
```

**Wire-safe** — データ損失やパース失敗のリスクなく安全な変更です。

- 新しいフィールドの追加
- フィールドの削除（番号を再利用しないよう`reserved`に残す）
- `enum`への値の追加（言語によっては網羅的switchがコンパイル時に壊れることはあります）
- 単独のexplicit presenceフィールドを新しい`oneof`のメンバーへ移動
- フィールドが1つだけの`oneof`をexplicit presenceフィールドへ変更

**Wire-compatible** — 同じバイト列を両側で読めますが、解釈が損なわれる可能性があるのでデプロイ順序を管理する必要があります。

| 変更 | 注意 |
|---|---|
| `int32`、`uint32`、`int64`、`uint64`、`bool`は相互互換 | 64ビット値を32ビットで読むと上位ビットが切り捨てられます |
| `sint32` ↔ `sint64` | ZigZagエンコーディング同士でのみ互換。他の整数型とは互換しません |
| `fixed32` ↔ `sfixed32`、`fixed64` ↔ `sfixed64` | 同じ幅の固定エンコーディング同士 |
| `string` ↔ `bytes` | 有効なUTF-8のときだけ。message ↔ `bytes`も可 |
| singular ↔ `repeated` | 数値型はpackedエンコーディングのため一般には安全ではありません |
| `enum` ↔ `int32`など | 未知のenum値の表現は言語ごとに異なります |

**Wire-unsafe** — 古いデータを新しいスキーマで、または新しいデータを古いスキーマで読むと壊れます。

- 既存フィールドの番号変更
- 既存の`oneof`へフィールドを移動（単独フィールドを**新しい**`oneof`へ移すのは安全です）

実務のルールは単純です。**外部に公開した`.proto`はwire-safeな変更だけ**にします。wire-compatibleな変更は「新しい値を書き込む前に、すべての参加者が新しいスキーマをデプロイした」と保証できるときだけ行います。

### 1.3 proto3のpresenceと`edition = "2024"`

proto3の既定のスカラーフィールドは**暗黙のpresence**を持ちます。値が既定値（0、false、空文字列）ならシリアライズされず、受け取る側は「明示的に0を送ったのか、そもそも送っていないのか」を区別できません。`optional`を付けると**explicit presence**になり、`hasXxx()`で設定の有無を見られます。

| 種類 | 既定値の送信 | 設定の判定 | 主な用途 |
|---|---|---|---|
| implicit（proto3既定） | しない | 不可 | ほとんどのスカラー |
| `optional`（explicit） | 設定時に送信 | `hasField()` | PATCH、nullableな値 |
| message型 | 未設定と区別 | `hasField()` | 常にpresenceあり |
| `oneof`・`repeated`・`map` | — | 有無で判定 | — |

proto3ガイドは`optional`を「proto2・Editionsとの互換性のために推奨」と書いています。「0と未設定を区別する必要があるフィールド」なら`optional`が正解です。

最新のProtobufは`syntax`の代わりに**`edition = "2024"`**（Protobuf Editions）を使います。2026年12月時点の最新リリースエディションは2024で、エディションはファイル・メッセージ・フィールド単位で`features.field_presence = EXPLICIT`のような機能の既定値を決めます。Editionsは既存のバイナリワイヤーフォーマットを変えません。新規の`.proto`なら`proto3`と`edition = "2024"`のどちらをチーム標準にするか決め、既存ファイルは`prototiller`などのツールで段階的に移行するのが安全です。

## 2. HTTP/2多重化とK8s L7ロードバランシング

### 2.1 L4の`Service`がスケールアウトを無力化する理由

HTTP/1.1では、通常はリクエスト1つが接続1本を使い（keep-aliveで再利用しても同時リクエストは接続ごと）、接続プールを作って複数の接続を同時に使います。プールに接続が複数あれば、L4ロードバランサーが接続ごとに別のポッドへ送るので、おおむね均等に分散します。

HTTP/2は違います。**1本のTCP接続の中に数十〜数百のストリームを同時に多重化**します。gRPCチャネルはこの接続を1本維持し、すべてのRPCをそこに載せます。Kubernetesの`Service`（ClusterIP）はkube-proxyが作るiptables・IPVS・nftablesのルールでDNATを1回行うL4の仕組みで、その選択は**TCP接続が確立するときに1回だけ**起きます。コネクショントラッキング（conntrack）がその接続をずっと同じポッドへ送り続けます。

```mermaid
sequenceDiagram
  participant C as gRPCクライアント
  participant S as Service (L4)
  participant P1 as ポッド1
  participant P2 as ポッド2
  C->>S: TCP接続を確立 (HTTP/2)
  S->>P1: 接続時にポッド1へDNAT
  C->>P1: ストリーム1..N すべてポッド1へ
  Note over P1: CPU 90%
  Note over P2: アイドル
  P1-->>C: GOAWAY (接続寿命の満了)
  C->>S: 新しいTCP接続
  S->>P2: 今度はポッド2へ
```

ポッドを増やしても、既存のクライアントは新しいポッドを知りません。新しい接続が張られるときだけ確率的に新しいポッドが選ばれ、しかもオートスケーラーが増やした原因が「既存ポッドが忙しい」ことなら、その時点ですでに手遅れです。

### 2.2 解決策① L7プロキシでストリーム単位に分散する

最も一般的なのは、gRPCの前にHTTP/2を理解するL7プロキシを置くことです。

- **Envoy** — HTTP/2ストリーム単位で上流クラスターへ分散します。Istioのサイドカーやゲートウェイ、Envoy Gatewayがこの経路です。
- **Istio** — サイドカーのEnvoyがアウトバウンドのgRPC接続を受け、エンドポイントごとにストリームを振り分けます。
- **Cilium** — eBPFベースのL7ポリシーとEnvoy連携で、クラスター内のgRPCトラフィックをサービス単位で扱います。

利点はクライアントのコードを変えなくて済むことです。クライアントは相変わらず`サービス:ポート`だけを見ます。

代償もはっきりしています。

- **ホップが1つ増えます。** 往復遅延がもう1回分増え、レイテンシの裾が長くなる可能性があります。
- **TLS終端のコスト**がプロキシへ移るか、end-to-end mTLSなら2回終端します。
- **プロキシがHTTP/2を正しく話せる必要があります。** HTTP/1.1へダウングレードすると多重化の利点が消え、keepaliveのPINGはプロキシまでしか届きません。
- 運用するものが1つ増えます（アップグレード、リソース、障害の分離）。

### 2.3 解決策② Headless Service + クライアントサイドロードバランシング

Kubernetesには`clusterIP: None`の**Headless Service**があります。このサービスのDNSは仮想IP1つではなく、**ReadyなポッドのIPの一覧**を返します。

```yaml
apiVersion: v1
kind: Service
metadata:
  name: order-service
spec:
  clusterIP: None
  selector:
    app: order-service
  ports:
    - name: grpc
      port: 9090
```

gRPCクライアントはこのDNSを定期的に再解決してアドレス一覧を更新し、リクエストを接続ではなく**RPC単位で**ポッドへ振り分けます。grpc-javaなら、チャネルのターゲットに`dns:///order-service.default.svc.cluster.local:9090`を指定し、ロードバランシングポリシーを`round_robin`にします。Spring gRPCはチャネルの`default-load-balancing-policy`の既定値が`round_robin`です。

さらに進んだ構成が**xDS**です。gRPCクライアントがxDSコントロールプレーンからエンドポイント・重み・サーキットブレーキングなどのポリシーを受け取り、自分でロードバランシングします。サービスメッシュなしでクライアントだけでL7レベルの制御を行う「proxyless gRPC」がこの形です。

2つの解決策を比べると次のとおりです。

| 観点 | L7プロキシ（Envoy・Istio・Cilium） | Headless + クライアントLB |
|---|---|---|
| クライアント変更 | なし | ターゲットアドレス・LBポリシー |
| 追加ホップ・遅延 | あり | なし |
| TLS | プロキシで終端・再終端 | end-to-endを維持 |
| 細かなポリシー | ルーティング・リトライ・サーキットブレーカーをプロキシで | xDSがなければクライアント設定のみ |
| 運用負担 | プロキシ・コントロールプレーン | DNS TTL・再解決の挙動の理解 |
| 向く場面 | 多言語クライアント、ポリシーの中央管理 | 同じスタック・言語、遅延に敏感 |

どちらでも**Service DNSのTTLとクライアントの再解決間隔**を確認してください。JVMのDNSキャッシュ（`networkaddress.cache.ttl`）とgRPCリゾルバーの再解決が噛み合わないと、ポッドが死んだ後もしばらく古いアドレスへ向かい続けます。ヘルスチェック・Readinessと合わせて見るなら[Kubernetes Probeとリソース制限の実務設計](/ja/posts/k8s-probes-and-resources-design/)を参照してください。

### 2.4 サーバー側の接続寿命管理：`MAX_CONNECTION_AGE`

クライアントサイドロードバランシングを使う場合も、L4をそのまま使う場合も、サーバー側で接続を定期的に回転させると役に立ちます。gRPCサーバーは2つのオプションで接続の寿命を決めます。

- `MAX_CONNECTION_AGE` — 接続が生きられる最大時間（既定は無限）
- `MAX_CONNECTION_AGE_GRACE` — 満了後に実行中のRPCを待つ猶予時間（既定は無限）

`MAX_CONNECTION_AGE`に達すると、サーバーはクライアントに`GOAWAY`を送り、「新しいストリームは送らないでください、実行中のものは猶予時間内に終わらせます」と伝えます。クライアントは新しい接続を張り、その接続はL4の`Service`を通って別のポッドに割り当てられることがあります。1つのポッドが異常に長く抱えている接続を切る安全弁としても使えます。

```java
NettyServerBuilder.forPort(9090)
    .maxConnectionAge(30, TimeUnit.MINUTES)
    .maxConnectionAgeGrace(5, TimeUnit.MINUTES);
```

Spring gRPCでは同じ値を`spring.grpc.server.keep-alive.max-age`、`max-age-grace`プロパティ（または`ServerBuilderCustomizer`）で設定します。Graceful shutdownと重なる部分は[Graceful Shutdownの実務設計](/ja/posts/graceful-shutdown-design/)へ続きます。

## 3. Deadline伝播とサーバー側のキャンセル処理

### 3.1 絶対時刻のdeadline、ホップを越えるときはtimeoutに変換

gRPCのdeadlineは「この時刻を過ぎたらクライアントは応答を待たない」という**絶対時刻**です。サーバー間で時計がずれる可能性があるため、gRPCはホップを越えるときにdeadlineをそのまま渡さず、**残り時間（timeout）**に変換して伝播します。たとえばクライアントが2秒のdeadlineで送り、最初のサーバーが0.5秒使ってから次のサーバーを呼ぶと、次のサーバーには1.5秒のtimeoutで届きます。経過した時間が差し引かれるので、サーバー間のclock skewの影響を受けません。

```mermaid
sequenceDiagram
  participant C as クライアント
  participant A as 注文サーバー
  participant B as 決済サーバー
  C->>A: RPC (deadline 2秒)
  Note over A: 0.5秒経過後に決済サーバーを呼ぶ
  A->>B: RPC (timeout 1.5秒に変換して伝播)
  Note over B: 残り予算1.5秒
  C--xA: DEADLINE_EXCEEDED
  A--xB: CANCELLEDを伝播
```

この伝播はJava・Goでは既定で有効で、C++などの実装では明示的に有効にする必要があります。自分で実装するなら、`Context.current().getDeadline()`（grpc-java）から残り時間を取り出して次の呼び出しに掛けます。

### 3.2 既定値は無制限

deadlineを指定しなければ、gRPCには**既定のdeadlineがありません**。クライアントは応答が来るまで事実上永遠に待てますし、サーバーはクライアントがもう離れたリクエストを処理し続けます。公式ガイドは、ネットワーク遅延やサーバー処理時間の見積もりを負荷テストで検証したうえで、**クライアントで必ず明示的に設定**するよう求めています。

```java
OrderReply reply = stub.withDeadlineAfter(2, TimeUnit.SECONDS)
    .createOrder(request);
```

Spring gRPCのチャネル設定には`default-deadline`があり、チャネル単位で既定のdeadlineを掛けられます。ただし「すべてのRPCに同じdeadline」はたいてい間違いです。速い検索には2秒、時間のかかるバッチ的な呼び出しには30秒のように、**メソッド・用途ごとに違う予算**を置き、上位呼び出しの予算を超えないよう階層ごとに配ります（[タイムアウトとコネクションプールの実務設計](/ja/posts/timeout-and-connection-pool-design/)）。

満了すると、両側のステータスは異なります。

- クライアント：`DEADLINE_EXCEEDED`
- サーバー：呼び出しがキャンセルされ`CANCELLED`として扱われる

### 3.3 サーバーはキャンセルを「確認」して初めて止まる

重要な罠があります。サーバーはdeadlineが過ぎるとRPCを自動でキャンセルしますが、**アプリケーションが始めた処理を強制的に止めてくれるわけではありません。** ハンドラーの中で回っているループ・クエリ・外部呼び出しは、開発者がキャンセルを確認して抜けなければなりません。

```java
public void createOrder(OrderRequest req, StreamObserver<OrderReply> resp) {
    Context ctx = Context.current();
    for (OrderLine line : req.getLinesList()) {
        if (ctx.isCancelled()) {
            return;  // クライアントはもういない。これ以上処理しない
        }
        inventory.reserve(line);
    }
    ...
}
```

grpc-javaでは`Context.current().isCancelled()`を定期的に確認するか、`Context.current().addListener(...)`でキャンセルイベントを受け取ります。Goでは`ctx.Done()`と`ctx.Err()`を確認します。長いストリーミングRPCでは、deadlineが**ストリーム全体**に掛かることも覚えておいてください。30分のストリームをdeadlineなしで開くと接続が切れるまで生き続け、deadlineを掛ければその時刻にストリームごと切れます。ストリーミングにはheartbeatや再開（resume）の設計を併せて置くのがよいでしょう。長い接続のタイムアウトは[SSE vs WebSocketの実務設計](/ja/posts/sse-vs-websocket-realtime-design/)で扱ったプロキシのアイドルタイムアウトと同じ筋の問題です。

## 4. HTTP/2 PING Keepaliveと`too_many_pings`の防御

### 4.1 HTTP/2 PINGとgRPC keepaliveの既定値

HTTP/2には`PING`フレームがあり、データが流れていない接続も生きているか確認できます。gRPCのkeepaliveはこのPINGを定期的に送り、制限時間内にACKが返らなければ接続を切る仕組みです。プロキシやNATがアイドル接続を片付ける前に「死んだ接続」を検知するために使います。

公式ガイド（`grpc.io/docs/guides/keepalive/`）の既定値は次のとおりです。

| オプション | クライアント既定値 | サーバー既定値 |
|---|---|---|
| `KEEPALIVE_TIME` | `INT_MAX`（無効） | 7,200,000ms（2時間） |
| `KEEPALIVE_TIMEOUT` | 20,000ms（20秒） | 20,000ms（20秒） |
| `KEEPALIVE_WITHOUT_CALLS` | false | — |
| `PERMIT_KEEPALIVE_WITHOUT_CALLS` | — | false |
| `PERMIT_KEEPALIVE_TIME` | — | 300,000ms（5分） |
| `MAX_CONNECTION_IDLE` | — | `INT_MAX`（無限） |
| `MAX_CONNECTION_AGE` | — | `INT_MAX`（無限） |
| `MAX_CONNECTION_AGE_GRACE` | — | `INT_MAX`（無限） |

つまり既定では、**クライアントはPINGを送らず、サーバーは2時間ごとにPINGを送り、クライアントが5分より頻繁にPINGを送ると遮断します。**

### 4.2 `too_many_pings`はサーバーの防衛線

サーバーは来るPINGを何でも受け付けるわけではありません。gRPCサーバーは、データやヘッダーフレームを送っていない状態でクライアントが`PERMIT_KEEPALIVE_TIME`（既定5分）より短い間隔でPINGを送るか、アクティブなストリームがないのにPINGを送ると（`PERMIT_KEEPALIVE_WITHOUT_CALLS=false`）、その接続を切ります。切るときのフレームが`GOAWAY`、HTTP/2のエラーコードが`ENHANCE_YOUR_CALM`、デバッグデータが`too_many_pings`です。

```mermaid
sequenceDiagram
  participant C as クライアント
  participant S as サーバー
  C->>S: PING (呼び出しなし、10秒間隔)
  Note over S: PERMIT_KEEPALIVE_TIME 既定5分
  S--xC: GOAWAY ENHANCE_YOUR_CALM too_many_pings
  Note over C: UNAVAILABLEとして表面化
```

クライアント側ではこう見えます。

```
UNAVAILABLE: HTTP/2 error code: ENHANCE_YOUR_CALM
  debug data: too_many_pings
```

この悪名高いエラーは「サーバーがおかしい」というより、**クライアント設定がサーバーの許容値を超えた**という意味です。公式ガイドはDDoSを避けるため、「呼び出しのないkeepaliveを有効にせず、クライアントのkeepaliveを1分よりずっと短くしない」よう警告しています。[SSE vs WebSocketの実務設計](/ja/posts/sse-vs-websocket-realtime-design/)で見た「プロキシのアイドルタイムアウトより短くheartbeatを送る」という助言と重なりますが、gRPCでは**サーバーが許した間隔**を先に見る必要があります。

### 4.3 現実的なkeepalive設定

| 状況 | クライアント | サーバー |
|---|---|---|
| 既定のまま | keepalive無効 | そのまま |
| アイドルタイムアウトが60秒のLB・NATの後ろ | `keepAliveTime` 30〜60秒、`keepAliveTimeout` 10〜20秒 | `permitTime`をそれより短く下げるか、`permitWithoutCalls`を明示的に許可 |
| 長時間ストリーミング | ストリームがあればkeepaliveが効きやすい | サーバーの`time`（2時間）を短くして定期回転 |
| 不要な接続維持を避ける | `keepAliveWithoutCalls=false`を維持 | `maxIdle`でアイドル接続を整理 |

```yaml
spring:
  grpc:
    server:
      keep-alive:
        time: 2h          # サーバーのPING間隔（既定2時間）
        timeout: 20s
        permit-time: 30s  # このサーバーが許すクライアントの最小PING間隔
        permit-without-calls: true
        max-age: 30m
        max-age-grace: 5m
    client:
      channels:
        order-service:
          address: dns:///order-service.default.svc.cluster.local:9090
          enable-keep-alive: true
          keep-alive-time: 30s
          keep-alive-timeout: 10s
          keep-alive-without-calls: true
```

ここでは2つの値を**ペアで**合わせるのが要点です。クライアントの`keep-alive-time`を30秒に下げたら、サーバーの`permit-time`も30秒以下に下げる必要があります。サーバーが既定の5分のままクライアントだけ30秒にすると、4.2節の`too_many_pings`がそのまま再現されます。逆にサーバーの`permit-time`だけ下げて文書化しないと、別のクライアントチームが後で同じ罠にはまります。

grpc-javaのコードでは次のようになります。

```java
ManagedChannelBuilder.forTarget("dns:///order-service:9090")
    .keepAliveTime(30, TimeUnit.SECONDS)
    .keepAliveTimeout(10, TimeUnit.SECONDS)
    .keepAliveWithoutCalls(true)
    .build();

NettyServerBuilder.forPort(9090)
    .permitKeepAliveTime(30, TimeUnit.SECONDS)
    .permitKeepAliveWithoutCalls(true);
```

## 5. Transparent Retry、Retry Policy、Retry Throttling

### 5.1 Transparent Retryはポリシーなしでも有効

gRPCのリトライは既定で有効ですが、**既定のリトライポリシーはありません。** ポリシーがなくても、低レベルのレースに対しては透過リトライ（Transparent Retry）を行います。公式ガイド（`grpc.io/docs/guides/retry/`）によれば2つあります。

- RPCがクライアントを離れなかった場合、**無制限**の透過リトライ
- RPCがサーバーのgRPCライブラリまで届いたがアプリケーションロジックが見なかった場合、**1回**の透過リトライ

2つ目はネットワーク負荷を増やすので知っておくようガイドも明記しています。この透過リトライは「サーバーが処理していないとgRPCが確信できるとき」だけ起きます。逆に、サーバーアプリケーションが処理した可能性が少しでもある失敗は、ポリシーを設定しない限りリトライしません。

### 5.2 Retry Policy — レスポンスヘッダーを受け取るまで

リトライポリシーはサービス設定（service config）にJSONで書きます。メソッド単位で指定できます。

```json
{
  "methodConfig": [{
    "name": [{ "service": "order.OrderService" }],
    "retryPolicy": {
      "maxAttempts": 4,
      "initialBackoff": "0.1s",
      "maxBackoff": "1s",
      "backoffMultiplier": 2,
      "retryableStatusCodes": ["UNAVAILABLE"]
    }
  }]
}
```

- `maxAttempts`は**初回を含む総試行回数**です。4ならリトライは3回です。
- バックオフには±20%のジッターが自動で付きます。`initialBackoff`が100msなら、最初の待ち時間は80〜120msのランダム値です。
- **レスポンスヘッダーを受け取った瞬間にRPCはコミット**され、それ以上リトライしません。サーバーがどんなヘッダーを返しても、その時点で「処理済み」と見なします。
- `retryableStatusCodes`には**冪等にリトライして安全なコードだけ**を入れます。`UNAVAILABLE`が代表で、`RESOURCE_EXHAUSTED`は`RetryInfo`やバックオフ方針があるときだけ慎重に入れます。`INVALID_ARGUMENT`や`PERMISSION_DENIED`のようにリトライしても結果が同じコードは入れません。

リトライは元のdeadline予算の中で動きます。初回が1.9秒使ってdeadlineが2秒なら、2回目は0.1秒も使えずに終わります。リトライポリシーを入れるときは**全体の遅延予算と試行回数を一緒に**計算してください。サーキットブレーカーとの組み合わせは[サーキットブレーカーとリトライの実務設計](/ja/posts/circuit-breaker-and-retry-design/)で扱っています。

### 5.3 Retry Throttling — リトライの暴走を防ぐ

リトライはサーバーが過負荷のときに最も危険です。gRPCクライアントはサーバーごとにトークンを数えてリトライを制限できます。

```json
"retryThrottling": {
  "maxTokens": 10,
  "tokenRatio": 0.1
}
```

- `token_count`はサーバーごとに`maxTokens`から開始
- 失敗したRPCはトークンを1減らす
- 成功したRPCは`tokenRatio`だけ増やす
- `token_count`が`maxTokens`の半分を下回ると、回復するまでリトライを止める

`maxTokens: 10`、`tokenRatio: 0.1`なら、失敗10回でリトライが止まり、成功50回分で回復します。この数値はサーバーのエラー率とトラフィックの傾向から決めます。小さい値ほど保守的です。

## 6. 標準エラーモデル vs Rich Error Model

### 6.1 標準17個のステータスコードとネットワーク障害

gRPCの標準エラーはステータスコード1つと任意のメッセージです。すべての言語ライブラリが対応し、データ形式（Protobufかどうか）にも依存しません。ステータスコードは`OK`を含めて17個です。

| コード | 意味 |
|---|---|
| `OK` (0) | 成功 |
| `CANCELLED` | クライアントがキャンセル |
| `UNKNOWN` | 不明なエラー（サーバー例外など） |
| `INVALID_ARGUMENT` | 不正なリクエスト値 |
| `DEADLINE_EXCEEDED` | deadline満了 |
| `NOT_FOUND` | 対象なし |
| `ALREADY_EXISTS` | すでに存在 |
| `PERMISSION_DENIED` | 権限なし |
| `RESOURCE_EXHAUSTED` | クォータ・フロー制御の上限 |
| `FAILED_PRECONDITION` | 現在の状態では実行不可 |
| `ABORTED` | 競合・トランザクション中断 |
| `OUT_OF_RANGE` | 範囲外 |
| `UNIMPLEMENTED` | サーバーに未実装 |
| `INTERNAL` | サーバー内部エラー |
| `UNAVAILABLE` | 一時的に利用不可・シャットダウン |
| `DATA_LOSS` | データ損失・復旧不可 |
| `UNAUTHENTICATED` | 認証失敗 |

ネットワーク障害はガイドの基準では2つに分かれます。

- deadlineが切れる前に何も送られていない、または一部は送られたがdeadlineまでに**他の失敗が検知されなかった**なら`DEADLINE_EXCEEDED`
- リクエストメタデータのような**一部のデータが送られた後に接続が切れた**なら`UNAVAILABLE`

同じ「応答なし」でも、どこまで届いたかでコードが変わるので、リトライ判断ではこの2つを区別する必要があります。`DEADLINE_EXCEEDED`はすでに時間を使い切っている状態なので、リトライしても予算が残っていないことがほとんどです。

### 6.2 Rich Error Model — `google.rpc.Status`

ステータスコードとメッセージだけでは「どのフィールドがなぜ悪いか」を伝えるのが難しいです。Protobufを使うならGoogleのRich Error Modelを使えます。`google.rpc.Status`の`details`に`Any`でメッセージを詰め、**トレーラーメタデータ（`grpc-status-details-bin`）** として送ります。

| メッセージ | 用途 |
|---|---|
| `BadRequest` | フィールドごとの違反（`fieldViolations`） |
| `ErrorInfo` | 機械が読む理由（`reason`）、`domain`、`metadata` |
| `RetryInfo` | リトライまで待つ時間（`retryDelay`） |
| `QuotaFailure` | クォータ違反の詳細 |
| `DebugInfo` | デバッグ用の詳細・スタック |
| `LocalizedMessage` | ロケール別のメッセージ |
| `Help` | ヘルプリンク |

```java
com.google.rpc.Status status = com.google.rpc.Status.newBuilder()
    .setCode(io.grpc.Status.Code.INVALID_ARGUMENT.value())
    .setMessage("order amount is invalid")
    .addDetails(Any.pack(BadRequest.newBuilder()
        .addFieldViolations(BadRequest.FieldViolation.newBuilder()
            .setField("amount")
            .setDescription("must be greater than zero")
            .build())
        .build()))
    .build();

responseObserver.onError(StatusProto.toStatusRuntimeException(status));
```

クライアントは`StatusProto.fromThrowable(t)`で`com.google.rpc.Status`を取り出し、`details`を`is(BadRequest.class)`のようにアンパックします。

### 6.3 Rich Error Modelのトレードオフ

公式ガイドは拡張エラーモデルを使うとき、次を警告しています。

- **言語ごとの対応の差** — C++、Go、Java、Python、Rubyは対応しますが、Node.jsやgrpc-webはIssue段階で、grpc-core（C）は対応する予定すらないとされています。「詳細はあるが読めないクライアント」が生まれます。
- **プロキシ・ロガーからの見えにくさ** — 既存のHTTPプロキシ、ロガー、標準的なHTTPリクエスト処理器はトレーラーの詳細を見られません。「このエラーが何件か」を監視するにはステータスコードに頼る必要があります。
- **HTTP/2ヘッダー圧縮の効率低下** — トレーラーに毎回違う詳細が載るとHPACKのキャッシュミスが増え、ヘッダーブロッキング（head-of-line blocking）に影響します。
- **ヘッダーサイズ上限** — 詳細が大きくなるとmax headers sizeの上限を超え、**元のステータスコードまで失うことがあります。**

実務の基準はこうです。**制御フローとリトライ判断は標準ステータスコードで**行い、詳細は**人が読むときやクライアントがフィールド単位でフォームのエラーを表示するときだけ**小さく付けます。Spring MVCの[RFC 9457 Problem Details](/ja/posts/spring-boot-error-handling-problem-details/)と似た役割ですが、gRPCの詳細はトレーラーに載るバイナリメタデータなので、ヘッダー上限と可視性という制約が増えます。

## 7. Spring gRPC 1.0の実務構成

### 7.1 バージョンと依存関係

Spring gRPC `1.0.0`は2025年12月4日にGAになりました。Spring Boot 4 / Spring Framework 7に対応し、Java 25（LTS）を受け入れつつJava 17のベースラインを維持し、JSpecifyによるnull安全性を導入しました。このBOMが管理するバージョンは`io.grpc:grpc-bom` 1.77.0、`protobuf-java` 4.33.1です。

```groovy
dependencies {
    implementation platform("org.springframework.grpc:spring-grpc-dependencies:1.0.0")
    implementation "org.springframework.grpc:spring-grpc-spring-boot-starter"
}
```

注意点が1つあります。`org.springframework.grpc:spring-grpc-spring-boot-starter`は**1.0のリリースと同時にdeprecatedになりました。** 自動設定はもともとSpring Boot 4.0に入る予定でしたが遅れ、Spring gRPC側に残っていたものです。1.1.0（Spring Boot 4.1）でSpring Bootへ移る予定だと告知されました。実際、2026年12月時点の最新は`1.1.2`で、1.1系からはこのスターターの座標は配布されていません。1.0を使うプロジェクトにとってdeprecatedは「まもなく移る」という予告にすぎず、今すぐ困ることはありませんが、アップグレード計画には入れておきましょう。

### 7.2 サーバー

サーバーは`BindableService`ビーンを1つ以上登録すれば動きます。生成された`ImplBase`を継承したクラスに`@Service`を付けるのが最も簡単です。

```java
@Service
class OrderGrpcService extends OrderServiceGrpc.OrderServiceImplBase {
    @Override
    public void createOrder(OrderRequest request, StreamObserver<OrderReply> responseObserver) {
        ...
    }
}
```

既定のポートは**9090**です。`io.grpc:grpc-services`をクラスパスに追加すると、gRPC Healthサービス（とReflection）が自動設定されます。`BindableService`が1つ以上あればサーバー側のgRPC Healthは既定で有効になり、なければ`spring.grpc.server.health.enabled=true`を明示します。ヘルス状態の更新は`HealthStatusManager`ビーンで行います。

サーバーの調整は`ServerBuilderCustomizer`かSpring gRPCのプロパティで行います。`spring.grpc.server.port`、`keep-alive.time`、`permit-time`、`max-age`、`shutdown-grace-period`（既定30秒）などがあります。例外は`GrpcExceptionHandler`ビーンで一貫して扱えます。

### 7.3 クライアント

クライアントは`GrpcChannelFactory`でチャネルを作るか、`@ImportGrpcClients`でスタブビーンを自動生成します。Spring Bootアプリケーションでは既定のスキャンがすでに同じなので、属性を変えないならアノテーションを付けなくても構いません。

チャネルは名前で設定します。

```yaml
spring:
  grpc:
    client:
      channels:
        order-service:
          address: dns:///order-service.default.svc.cluster.local:9090
          default-load-balancing-policy: round_robin
          default-deadline: 2s
          enable-keep-alive: true
          keep-alive-time: 30s
          keep-alive-timeout: 10s
      default-channel:
        address: localhost:9090
```

`spring.grpc.client.channels.<name>.address`がアドレスで、名前を指定しないときの既定チャネルは`spring.grpc.client.default-channel.*`です。リトライやサービス設定のようにプロパティで表しにくいものは`GrpcChannelBuilderCustomizer`で設定します。

```java
@Bean
@Order(100)
<T extends ManagedChannelBuilder<T>> GrpcChannelBuilderCustomizer<T> retryAndKeepalive() {
    return (name, builder) -> builder
        .enableRetry()
        .keepAliveTime(30, TimeUnit.SECONDS)
        .keepAliveTimeout(10, TimeUnit.SECONDS)
        .keepAliveWithoutCalls(true);
}
```

**罠が1つあります。** 公式リファレンスは、カスタマイザーの中で`builder.build()`を呼ばないよう警告しています。チャネルの生成と`build()`はチャネルファクトリーの仕事なので、自分で呼ぶと孤立したチャネルができます。同じ理由で`builder.intercept(...)`もカスタマイザーよりインターセプタービーン（`@GlobalClientInterceptor`）や`ChannelBuilderOptions`を使うよう案内されています。

### 7.4 テスト — `spring-grpc-test`とin-processサーバー

gRPCサーバーのテストは、ネットワークポートを開かずにアプリケーション内でサーバーとクライアントをやり取りできます。`spring-grpc-test`を追加すると、`@SpringBootTest`でgRPCサーバーがin-processで立ち上がり、`GrpcChannelFactory`で作ったクライアントがそこへ接続します。

```java
@SpringBootTest
@AutoConfigureInProcessTransport
class OrderGrpcTest {
    @Autowired
    OrderServiceGrpc.OrderServiceBlockingStub stub;
    ...
}
```

チャネルのターゲットが`in-process:<name>`なら`InProcessGrpcServerFactory`（とin-processチャネルファクトリー）を使います。`io.grpc:grpc-inprocess`の依存が必要で、Spring gRPCは通常のNettyサーバーファクトリーと並べてin-processファクトリーを自動設定します。テスト以外に「同じJVM内のモジュール間通信」にも使えます。

## 8. 実務チェックリスト

- [ ] `.proto`でフィールドを削除したとき、番号と名前を`reserved`に残したか。番号を再利用したことはないか。
- [ ] 外部に公開した`.proto`はwire-safeな変更だけか。`int32`→`int64`のような互換変更はデプロイ順序を管理しているか。
- [ ] 「0と未設定を区別する必要があるフィールド」に`optional`を付けたか。JSONに露出するフィールド名をうかつに変えていないか。
- [ ] K8sでgRPCの`Service`がL4のClusterIPだけになっていないか。L7プロキシかHeadless Service + クライアントLBを使っているか。
- [ ] サーバーの`keep-alive.max-age`・`max-age-grace`で接続を定期回転させているか。
- [ ] クライアントのすべてのRPCにdeadlineがあるか。上位のdeadlineを超えないよう伝播されているか。
- [ ] サーバーのハンドラーが`Context.current().isCancelled()`（または`ctx.Done()`）を確認し、キャンセル時に処理を止めるか。
- [ ] クライアントのkeepalive間隔がサーバーの`permitTime`（既定5分）以上か、サーバーの`permitTime`を下げてペアで合わせたか。
- [ ] `keepAliveWithoutCalls`を有効にしたなら、サーバーの`permitWithoutCalls`も許可したか。
- [ ] リトライポリシーに冪等に安全なステータスコードだけを入れたか。`retryThrottling`で暴走を防いでいるか。
- [ ] エラーの詳細は小さく保ち、リトライ・監視の判断は標準ステータスコードで行っているか。
- [ ] Spring gRPCのスターターのバージョンを確認し、`GrpcChannelBuilderCustomizer`の中で`.build()`を呼んでいないか。

## まとめ

最初の障害は2つの既定値から始まりました。**HTTP/2は1本の接続にすべてのRPCを載せ、K8sのL4 Serviceは接続を1回しか選びません。** そしてサーバーは**5分より頻繁なPINGを接続を切って**遮断します。どちらもビジネスロジックとは無関係ですが、知らないと障害対応がかえって障害を大きくします。

gRPCの実務設計を1行に縮めるとこうなります。

1. **スキーマは契約。** フィールド番号は再利用せず、削除は`reserved`で封じます。
2. **接続ではなくストリームを分散する。** L7プロキシ、またはHeadless + クライアントLB、そして`MAX_CONNECTION_AGE`。
3. **Deadlineはクライアントごとに、ホップごとに残り時間で。** サーバーはキャンセルを確認して初めて止まります。
4. **Keepaliveはサーバーとペアで。** `too_many_pings`はクライアント設定の誤りの名前です。
5. **リトライはポリシー・ジッター・スロットリングと一緒に。** そしてSpring gRPC 1.0では、これらすべてをプロパティとチャネルカスタマイザーで重ねて設定します。

あわせて読みたい記事：[タイムアウトとコネクションプールの実務設計](/ja/posts/timeout-and-connection-pool-design/)、[サーキットブレーカーとリトライの実務設計](/ja/posts/circuit-breaker-and-retry-design/)、[Kubernetes Probeとリソース制限の実務設計](/ja/posts/k8s-probes-and-resources-design/)、[SSE vs WebSocketの実務設計](/ja/posts/sse-vs-websocket-realtime-design/)、[Spring Bootの例外処理とRFC 9457 Problem Details](/ja/posts/spring-boot-error-handling-problem-details/)。
