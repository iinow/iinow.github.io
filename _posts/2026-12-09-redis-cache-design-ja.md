---
layout: post
title: "Redisキャッシュ実務設計：Cache-Aside整合性とスタンピード、SpringDataRedis4の罠"
summary: "キャッシュは整合性の問題を消さず、先送りするだけです。Cache-Asideで値を更新せず削除する理由、DBとキャッシュの順序が決まっている理由、スタンピードをSingle-FlightとXFetchで防ぐ方法、そしてSpring Data Redis 4.0が既定で非同期書き込みを行いsync=trueを無視する理由をコードで整理します。"
image: /img/og/redis-cache-design-ja.png
image_alt: "Redisキャッシュ実務設計：Cache-Aside整合性とスタンピード、SpringDataRedis4の罠"
category: 開発
lang: ja
ref: redis-cache-design
permalink: /ja/posts/redis-cache-design/
---

<dl class="facts">
  <div><dt>put · evict</dt><dd>非同期<small>4.0 既定</small></dd></div>
  <div><dt>immediateWrites</dt><dd>false<small>既定値</small></dd></div>
  <div><dt>ロック待機</dt><dd>50<small>ms</small></dd></div>
  <div><dt>cache-null-values</dt><dd>true<small>Boot 既定</small></dd></div>
</dl>

## 「キャッシュを入れたら30秒間価格が間違っていた」

商品詳細APIが遅いので、TTL 30秒のキャッシュを入れました。応答時間は200msから8msになり、DBのCPUは半分になりました。一週間後、運用チームから質問が来ました。「価格を変えても30秒間反映されないという問い合わせがあるのですが、仕様ですか」。

仕様です。キャッシュを入れるというのは、**DBが持つ単一の真実を一定期間あきらめ、「何秒まで古くてよいか」を契約として決めること**です。その契約を決めずにTTLだけ決めると、キャッシュは性能の問題を解く代わりに整合性の問題を新しく作ります。

だからキャッシュ設計の最初の問いは「どれだけ速くなるか」ではなく、この二つです。

1. このデータが古くなると何が壊れるか（存在しない商品を出すことと、30秒前の価格を出すことは別の事故です）。
2. 古さの上限を何で保証するか（TTLか、無効化イベントか、その両方か）。

この記事はその二つの問いに沿って、実務で繰り返し出会うものを整理します。Cache-Asideの削除と順序の規則、Spring Data Redis 4.0で静かに変わった書き込み動作、そしてキャッシュ三大障害（穿透・スタンピード・雪崩）の防御パターンです。

過去の記事と続きます。階層ごとのタイムアウト予算は[タイムアウトとコネクションプールの実務設計](/ja/posts/timeout-and-connection-pool-design/)、キャッシュが落ちたときの遮断は[サーキットブレーカーとリトライの実務設計](/ja/posts/circuit-breaker-and-retry-design/)、コミットと無効化を結びつける方法は[Transactional Outboxパターン](/ja/posts/transactional-outbox-pattern/)で扱いました。

## 1. 四つの戦略 — キャッシュが何に責任を持つか

戦略を選ぶとは、「読み取りと書き込みを誰が調整するか」を選ぶことです。

| 戦略 | 読み取り経路 | 書き込み経路 | 整合性 | 向く場面 |
|---|---|---|---|---|
| **Cache-Aside**（Lazy Loading） | アプリがキャッシュ参照 → ミスならDB → キャッシュ保存 | DB更新 → キャッシュ**削除** | 結果整合。TTLが上限 | ほとんどの参照API |
| **Read-Through** | キャッシュ層がローダー経由でDB参照 | キャッシュが書き込みを受けDBに反映 | 結果整合 | キャッシュクライアントがローダーを持つ場合 |
| **Write-Through** | キャッシュから直接 | キャッシュとDBを同時（同期）に更新 | 強い。ただし部分失敗の扱いが必要 | 読み書きが多く最新性が要る小さいデータ |
| **Write-Behind**（Write-Back） | キャッシュから直接 | キャッシュに先書きし非同期でDB | 弱い。キャッシュ消失＝データ消失 | 書き込み性能が最優先の指標・ログ |

実務の既定がCache-Asideである理由は三つです。

- **キャッシュが死んでもサービスは死にません。** 参照経路に「ミス → DB」がすでにあるので、キャッシュ障害は性能劣化で済みます（サーキットブレーカーとフォールバックを入れればより明確です）。
- **読まれたものだけがキャッシュに入ります。** Write-Throughは二度と読まれない行までメモリに載せます。Cache-Asideではアクセス頻度がそのままヒット率になります。
- **キャッシュを消してもデータは残ります。** `FLUSHALL` しても、TTLを間違えても、DBが真実です。この性質が事故を「性能事故」に限定してくれます。

Write-Behindは逆の性質で魅力的です。キャッシュだけに書けばDB往復が消え、スループットが数倍になります。代わりにキャッシュノードが落ちた瞬間、まだ記録されていない書き込みも消えます。注文・決済・在庫のように消失がそのまま事故になるデータには使いません。書き込み性能がボトルネックで消失を許容できる場所（閲覧数、最近見た商品、ログ集計）だけで使います。

```java
public Product get(long id) {
    String key = "product:v1:" + id;
    Product cached = redis.opsForValue().get(key);
    if (cached != null) {
        return cached;
    }
    Product product = repository.findById(id).orElseThrow(() -> new NotFoundException(id));
    redis.opsForValue().set(key, product, ttlWithJitter(Duration.ofMinutes(10)));
    return product;
}
```

キーの `v1` は意図的です。値のスキーマや計算方法が変わったら `v2` に上げて新しいキー空間を使い、古いキーはTTLで消します。デプロイ時にキャッシュを消す手順を作る必要がなくなります。

## 2. Cache-Aside — 更新ではなく削除

最も多い間違いは「DBを直したのだからキャッシュも直す」です。正解は**キャッシュを削除する**ことで、しかも決まった順序で削除します。

### 2.1 値を上書きしない理由

**第一に、同時書き込みで順序が入れ替わります。** 二人の要求が同じキーを更新するとします。AがDBに `v2` を書き、Bが `v3` を書きます。キャッシュへの書き込み順が逆になれば、キャッシュには `v2` が残ります。DBは `v3`、キャッシュは `v2` のままTTLまで続きます。キャッシュ書き込みの順序をコミット順序に一致させる保証はないので、値の更新はどの順序でも安全ではありません。

**第二に、キャッシュ値の生成コストが高い。** 商品詳細が商品・在庫・クーポン・レビュー数の合成なら、書き込み経路でその合成をやり直す必要があります。その間に別のテーブルが変われば、キャッシュには中途半端な合成結果が入ります。削除は何も計算しません。次の読み取りが通常の経路で最新を作ります。

**第三に、失敗したときの結果が違う。** 更新が失敗すれば古い値がTTLまで残ります。成功しても競合に負けた値が残ることがあります。削除が失敗しても結果は「次の読み取りがDBをもう一度見る」だけです。**誤った値を残すより、もう一度読むほうがましです。**

### 2.2 DBを先に書き、キャッシュを後に削除する理由

順序を逆にすると窓が広がります。

- **キャッシュを先に削除** → その瞬間の読み取りがミス → DBから**まだコミット前の古い値**を読みキャッシュに保存 → 書き込みがコミット → キャッシュは古い値。競合の窓は「削除からコミットまで」、つまり**トランザクション全体**です。300msのトランザクションなら、その300msに入ったすべての読み取りが古い値を戻しかねません。
- **DBをコミットしてから削除** → 残る競合は「読み取りがコミット前に古い値を読み、キャッシュ保存は削除より後になる」場合です。窓は**読み取り一回の応答時間**（数十ms）まで縮みます。

どちらも100%ではありません。DB先書きが残す狭い窓を覆うのが次の節です。

```mermaid
sequenceDiagram
    participant R as 読み取り要求A
    participant C as Redis
    participant D as DB
    participant W as 書き込み要求B
    R->>C: GET product 100
    C-->>R: ミス
    R->>D: SELECT product 100 (価格1000円)
    W->>D: UPDATE product 100 (価格2000円)
    D-->>W: コミット
    W->>C: DEL product 100
    R->>C: SET product 100 (価格1000円)
    Note over C,D: 古い値がキャッシュに戻り、TTLまで残る
```

読み取りAはコミット前に `1000` を読み、保存は削除の後に行いました。DB先書きでもこの窓は残ります。

### 2.3 残る競合を覆う四つ

**① 削除をコミット後まで遅らせる。** トランザクション内で削除すると、コミット前に別の読み取りが古い値をキャッシュへ入れることができます。`@TransactionalEventListener(phase = AFTER_COMMIT)` や `TransactionSynchronization.afterCommit()` でコミット後に削除します。ロールバックなら削除自体が不要です。

**② コミット後にもう一度削除する（遅延二重削除）。** 最初の削除直後の読み取りが古い値を戻すことがあるので、読み取り＋保存に要する時間（通常は数十〜数百ms）より少し長い遅延の後にもう一度削除します。コストは `DEL` 一回で、遅延キューやスケジューラで足ります。遅延より遅い読み取りはすり抜けるので、TTLと併用する補助手段です。

**③ 無効化をトランザクションに結びつける（Outbox/CDC）。** コミットと同じトランザクションに無効化イベントを書き、別のコンシューマが順番にキャッシュを削除します。消失がなく、再処理と監査ができます。無効化が業務要件であるデータ（権限、在庫、価格）ならこれが基準です。サービスが増えても「どのサービスがどのキャッシュを消すか」を一か所に集められる利点も大きいです。

**④ TTLは常に上限として残す。** 上の方法はすべて窓を狭めるだけです。バグ・障害・デプロイ漏れで無効化が一度抜ければ、最後の砦はTTLです。「無効化が完璧だからTTLは長く」は順序が逆です。**TTLを短くできるデータにだけキャッシュを付け、無効化はTTLを延ばすための手段にします。**

## 3. Spring Data Redis 4.0 — 既定の書き込みが非同期

ここからは Spring Boot 4.0 / Spring Data Redis 4.0（2025-11-14 GA）基準です。3.xから上げたアプリケーションが静かに違う動きをする点が二つあります。

一つ目は `RedisCacheWriter` の書き込み動作です。**`RedisConnectionFactory` が `ReactiveRedisConnectionFactory` を実装していると、既定の `RedisCacheWriter` は `put`・`evict`・`clear` を非同期（fire-and-forget）で実行します。** 既定ドライバの `LettuceConnectionFactory` がこれを実装し、Redissonのファクトリも実装します。`JedisConnectionFactory` は実装しません。つまり**リアクティブなコードを一行も書いていない普通のSpring Bootアプリでも、Boot 4に上げるとキャッシュ書き込みが非同期になります。**

```mermaid
sequenceDiagram
    participant S as サービススレッド
    participant W as RedisCacheWriter
    participant N as Lettuceイベントループ
    participant C as Redis
    S->>W: cache.put(key, value)
    W->>N: store(...) CompletableFutureを返す
    W-->>S: 即座に返る (Redisにはまだ無い)
    S->>C: 同じキーをもう一度読む
    C-->>S: null (ミス、DB再参照)
    N->>C: SET key value
```

コードでは `put` がこう分岐します。

```java
// DefaultRedisCacheWriter (4.0) 要約
if (writeAsynchronously()) {
    asyncCacheWriter.store(name, key, value, ttl).thenRun(() -> statistics.incPuts(name));
} else {
    execute(name, connection -> { doPut(connection, name, key, value, ttl); return "OK"; });
}
```

非同期経路には**エラー処理がありません。** `thenRun` で統計を増やすだけなので、Redisが拒否しても接続が切れても、呼び出し元に例外もログも届きません。

実務で問題になる場面は三つです。

- **キャッシュウォームアップのバッチ。** 短時間で走るバッチがキャッシュを埋めて終了すると、コンテキストの終了でLettuceのイベントループが止まり、送信前の書き込みが失われます。その後、本体アプリは全ミスで始まります。再現が不安定で原因を追いにくい形です（spring-data-redis #3348 がこの事例を扱っています）。
- **書き込み直後の同じキーの読み取り。** 無効化してすぐ埋め直すコードは `put` の直後に `get` するため、まだ届いていないキャッシュをミスとして読み、DBをもう一度叩きます。キャッシュで減らすはずだった負荷が逆に増えます。
- **削除直後の読み取り。** 無効化がまだ届かず、古い値が一瞬見えます。窓は短いですが「絶対に古い値を見せてはいけない」データには向きません。

強い整合性が要るキャッシュはwriterを自分で作って渡します。

```java
@Bean
RedisCacheManagerBuilderCustomizer immediateCacheWrites(RedisConnectionFactory connectionFactory) {
    return builder -> builder.cacheWriter(
            RedisCacheWriter.create(connectionFactory,
                    configurer -> configurer.immediateWrites()));
}
```

`evictIfPresent` と `invalidate` は設定にかかわらず**同期**です。無効化だけ即時なら、キャッシュAPIのこの二つを使うほうが素直です。`Cache.evictIfPresent(key)` は「いま消えた」ことを保証し、`Cache.invalidate()` は全体を同期で空にします。

注意点が一つあります。リファレンスは**リアクティブドライバでは `immediateWrites()` がブロッキングを生む**と明記しています。リアクティブなパイプライン内でキャッシュを使うなら、即時書き込みがイベントループを塞ぐ可能性があるため、リアクティブ経路とブロッキング経路のキャッシュマネージャを分けるのが安全です。

Bootの既定シリアライザも一度は確認すべきです。自動構成される `RedisCacheConfiguration` は値を `JdkSerializationRedisSerializer` で直列化します。クラスが `Serializable` である必要があり、ペイロードが大きく、Javaのバージョンやクラス変更に弱いです。4.0ではJackson 3ベースの `GenericJacksonJsonRedisSerializer` が入り、従来の `GenericJackson2JsonRedisSerializer`・`Jackson2JsonRedisSerializer` は4.0で非推奨（forRemoval）になりました。キャッシュ値はJSONのほうが観測にも移行にも有利です。

## 4. `@Cacheable(sync = true)` が何もしない理由

二つ目の罠です。`sync = true` は「同じキーの同時ミスを一つのロードにまとめる」という約束です。問題は**その約束をキャッシュ実装が守る必要がある**ことです。

Springは `sync = true` のとき `Cache.get(key, Callable)` でロードを渡します。Redis側は `RedisCacheWriter.get(name, key, valueLoader, ttl, ...)` ですが、このメソッドがロックを取る条件は一つだけです。**writerがロックモードのとき。**

Bootが自動構成するキャッシュマネージャは `RedisCacheManager.builder(connectionFactory)` で作られ、このビルダーは `RedisCacheWriter.nonLockingRedisCacheWriter(connectionFactory)` を使います。つまり**既定の設定では `sync = true` はRedisにとって何の意味もありません。** 同じキーで同時に100件ミスすればDBへ100回行きます。`sync = true` を付けたから大丈夫と信じたコードが、まさにスタンピードに露出します。

ロックを有効にするとどうなるかのほうが重要です。

```java
RedisCacheWriter writer = RedisCacheWriter.create(connectionFactory,
        configurer -> configurer.enableLocking(lock -> lock.sleepTime(Duration.ofMillis(10))));
```

ロックキーは `createCacheLockKey(name)` が作り、値は **`キャッシュ名 + "~lock"`** です。キー単位ではなく**キャッシュ名単位**です。ここに三つが重なります。

- **既定のポーリングは50msです。** ロックを取れなかったスレッドは50msごとに存在を確認します（`sleepTime` を指定しなければ `enable` が50msで埋めます）。
- **ロックTTLの既定は `TtlFunction.persistent()`、つまり期限なしです。** ロックを持ったプロセスが死ぬと、そのキャッシュのロックは永久に残ります。
- **ロックがある間はそのキャッシュのすべての操作が待ちます。** `execute()` が操作ごとに `checkAndPotentiallyWaitUntilUnlocked(name)` を呼ぶため、一つのキーを再計算している間、同じキャッシュ名の**ほかのキーの読み書きまで**待ちます。

商品キャッシュに100万件あり、そのうち人気商品が一つ期限切れになったら、再計算が終わるまで他の商品参照も同じロックを待ちます。並行性がキャッシュ名一つで直列化されるわけです。

なので実務ではこう分けます。

- **キャッシュ名を遅延特性と更新周期で分けます。** `product:detail` と `product:stock` は別の名前にします。名前を共有した瞬間、ロックも共有されます。
- **ロックを使うならTTLを必ず付けます。** `lockTimeout` で再計算の最大時間より少し長いTTLを設定します（例：p99再計算3秒 → ロックTTL 10秒）。プロセスクラッシュがそのキャッシュの永久停止に広がらないようにするためです。
- **ホットキー保護を `sync = true` に任せません。** キー単位でまとめる問題は、アプリケーション層のSingle-Flight（6節）やキー単位の分散ロックで解きます。`sync = true` はキャッシュ名単位のロックなので、ホットキー一つを守ろうとしてキャッシュ全体を止めやすいです。

## 5. キャッシュ三大障害 — 穿透・スタンピード・雪崩

名前が似ていて混同されがちですが、原因も防御も違います。

| 障害 | いつ | 症状 | 第一の防御 |
|---|---|---|---|
| **穿透**（Penetration） | **存在しない**キーの繰り返し参照 | 毎回DB。キャッシュがある意味がない | 入力検証、短いTTLのnullキャッシュ、大量ならBloom Filter |
| **スタンピード**（Breakdown） | **ホットキー**の期限切れ直後の同時ミス | DBの瞬間的な集中、タイムアウトの連鎖 | Single-Flight、ロック取得後の再確認、XFetchの早期再計算 |
| **雪崩**（Avalanche） | **大量のキー**が同時に期限切れ / Redis自体の障害 | キャッシュ全体が無効、DB過負荷 | TTLジッター、L1＋L2の二段キャッシュ、サーキットブレーカーとフォールバック |

以下は参照経路にすべてを入れた形です。上ほど安く速い防御で、下ほど高価な処理です。

```mermaid
flowchart TB
  R["リクエスト"] --> L1{"L1 Caffeine ヒット?"}
  L1 -->|ヒット| RET["値を返す"]
  L1 -->|ミス| SF{"同じキーをロード中?"}
  SF -->|あり| WAIT["進行中のFutureを待つ"]
  WAIT --> RET
  SF -->|なし| LEAD["putIfAbsentでリーダー登録"]
  LEAD --> L2{"L2 Redis ヒット?"}
  L2 -->|ヒット| FILL["L1を埋めて返す"]
  FILL --> RET
  L2 -->|ミス| XF{"XFetchの早期再計算<br/>または分散ロック取得?"}
  XF -->|取得| DB["DB参照"]
  XF -->|失敗| FB["直前の値または短い待機"]
  FB --> RET
  DB --> PUT["TTLジッター付きでL2保存、その後L1へ"]
  PUT --> RET
```

### 5.1 穿透 — 存在しない値を聞き続けるとき

存在しないIDの要求は必ずミスになり、そのミスはそのままDBへ行きます。悪意があれば毎秒数千件になります。防御は三段階です。

- **入力検証。** IDの形式・範囲を先に弾きます。`long` であるべきIDに文字列が来たり、0や負数が来る要求はDBまで行く理由がありません。
- **nullも短くキャッシュ。** 「無し」を30〜60秒キャッシュすれば、同じ要求1万件がDBを1回叩くだけになります。存在しうるデータならTTLは短くします。Spring Bootは `spring.cache.redis.cache-null-values` の既定が `true` なのでnullはそのままキャッシュされます。機能は有効で、TTLを決めるのが仕事です。
- **大量ならBloom Filter。** 存在しうるキーをメモリに置き、「確実に無い」要求をDBの手前で切ります。偽陽性（あるのに無いと言う）は許容できますが、偽陰性は許されません。削除が難しいので再構築の周期を決め、キー空間が数百万以上の場合だけ使います。

### 5.2 スタンピード — ホットキー一つが期限切れになった瞬間

トラフィックの集中するキーが期限切れになると、その瞬間のすべての要求が同時にミスになり、同じクエリを同時に投げます。1000 QPSのキーなら再計算1秒の間に1000本の同じクエリが出ます。DBが遅くなり、遅くなった分ミスが長引き、長引いた分クエリが積み上がります。

防御は「同じキーの再計算をいくつに制限するか」に尽きます。JVM内なら6節のSingle-Flight、インスタンスが複数なら7節のXFetchか分散ロックです。

### 5.3 雪崩 — 一斉に期限が切れるとき

同じ時刻にキャッシュを埋めたキーは同じ時刻に期限切れになります。デプロイ後にウォームアップを回せば数十万キーが同じ秒に消えます。Redisノードが落ちる場合も結果は同じです。キャッシュが丸ごと空になれば、すべての要求がDBへ行きます。

TTLを散らし、キャッシュが無いときにDBを守ります。

```java
Duration ttlWithJitter(Duration base) {
    long baseMillis = base.toMillis();
    long jitter = (long) (baseMillis * 0.1 * ThreadLocalRandom.current().nextDouble());
    return Duration.ofMillis(baseMillis + jitter);   // 10%の範囲で散らす
}
```

ジッターだけではRedis障害を防げないので、二段キャッシュとフォールバックを併せます。

- **L1（Caffeine）＋L2（Redis）。** L1は各インスタンスのヒープにあり数十µsで返します。Redisが落ちてもL1は生きています。無効化はRedis Pub/Subで各インスタンスのL1を消します。
- **Pub/Subは消失しえます。** 購読が切れている間のメッセージは消えます。L1にも短いTTL（例：1〜5秒）を置き、Pub/Subは遅延を縮める手段としてのみ使います。
- **フォールバックに同時実行制限を掛けます。** Redisが落ちたとき全要求がDBへ行けば二次障害です。キャッシュ呼び出しにサーキットブレーカーを置き、フォールバック経路にもbulkhead（同時呼び出し制限）と短いタイムアウトを掛けます。フォールバックは「直前の値」「空の値」のように安く終わるものがよいです。

### 5.4 ロックとセッションはキャッシュインスタンスから分ける

`maxmemory-policy` が `allkeys-lru` のインスタンスにロックキーやセッションを置くと、メモリが満ちた瞬間に**ロックが消えて相互排除が壊れ、セッションがログアウト**します。キャッシュには捨ててよいデータだけを置き、ロック・セッション・キューは `noeviction` のインスタンスか別インスタンスに分けます。Redis Clusterではデータベース番号を選べないので、論理DBの分離も効きません。インスタンスを分ける必要があります。

## 6. スタンピード防御1 — JVM内でまとめる（Single-Flight）

一つのインスタンス内で同じキーの再計算を一つにまとめる最も安い方法は `ConcurrentHashMap` です。ライブラリもロックサーバーも要りません。

```java
@Component
public class SingleFlight {

    private final ConcurrentHashMap<String, CompletableFuture<Object>> inFlight = new ConcurrentHashMap<>();

    @SuppressWarnings("unchecked")
    public <T> T get(String key, Supplier<T> loader) {
        CompletableFuture<Object> mine = new CompletableFuture<>();
        CompletableFuture<Object> running = inFlight.putIfAbsent(key, mine);

        if (running != null) {
            return (T) running.join();          // リーダーの値を一緒に受け取る
        }
        try {
            T value = loader.get();
            mine.complete(value);
            return value;
        } catch (RuntimeException e) {
            mine.completeExceptionally(e);       // 待機者にも失敗を伝える
            throw e;
        } finally {
            inFlight.remove(key, mine);          // 自分の項目のときだけ消す
        }
    }
}
```

注意点が四つあります。

- **`putIfAbsent` の戻り値でリーダーを決めます。** リーダーだけがローダーを呼び、残りはFutureを待ちます。`computeIfAbsent` はローダーがマップのロック内で走り、他のキーまで塞ぐので使いません。
- **`remove` は必ず2引数で。** `remove(key)` は自分以外のスレッドが新しく登録した項目を消すことがあります。`remove(key, mine)` は値が自分のときだけ消します。
- **失敗も伝えます。** `completeExceptionally` が無いと待機者が永遠に待ちます。`join()` が投げる `CompletionException` は原因例外にほどいて投げます。
- **待機に上限を置きます。** `join()` ではなく `get(timeout)` を使い、タイムアウトならDBへ直接行くかフォールバックを返します。リーダーが遅いDBに掴まると待機者も道連れになるためです。

インスタンスが複数あるとこの構造はインスタンスごとに働きます。10インスタンスならDBクエリは最大10本まで同時に出ます。それ以上減らすにはインスタンス間の調整が要ります。

```java
String lockKey = "lock:product:" + id;
String token = UUID.randomUUID().toString();

if (redis.opsForValue().setIfAbsent(lockKey, token, Duration.ofSeconds(10))) {  // SET NX PX
    try {
        Product cached = readCache(key);
        if (cached != null) {
            return cached;                       // ロック取得後にもう一度確認する
        }
        Product product = repository.findById(id).orElseThrow(() -> new NotFoundException(id));
        writeCache(key, product);
        return product;
    } finally {
        redis.execute(deleteIfValueMatches, List.of(lockKey), token);  // 自分のトークンのときだけDEL
    }
}
return readCacheOrFallback(key);
```

二点が核心です。**ロック取得後にキャッシュを再確認**すること（待つ間に別のインスタンスが埋めている可能性があります）。そして**解放は値の比較後の削除**であること。自分のロックがTTLで切れた後に別のインスタンスが取ったロックを消すと相互排除が壊れます。比較後削除はもともとLuaスクリプトで書きましたが、Redis 8.4からは `DELEX key IFEQ token` の一行で済みます（8節）。

さらに、ロックを取れなかった要求が全部待つとそれ自体が負荷です。取得タイムアウトを短く（数十ms）し、失敗時は直前の値（古さを許容できるなら）や短い待機を返すほうがよいです。

## 7. スタンピード防御2 — 確率的な早期期限切れ（XFetch）

分散ロックは正確ですが高価です。取得と解放で往復が二回増え、取った一つが遅いと残りが待ちます。もう一つの方法は、**期限が切れる前に、確率的に先に埋め直す**ことです。

XFetchはVattaniらがVLDB 2015で整理した方法です。値とともに「再計算にかかった時間（δ）」と「期限時刻」を保存し、読み取りのたびに次を評価します。

```
now − δ × β × ln(rand()) ≥ expiry
```

`rand()` は (0, 1) の乱数なので `ln(rand())` は負、`−δ × β × ln(rand())` は常に正の「余裕時間」です。期限が近いほど条件が真になる確率が上がり、再計算が長いキーほど早く埋め直します。βは既定1で、大きくするとより早く再計算します。

```java
private static final double BETA = 1.0;

record Entry<T>(T value, long computeMillis, long expiresAtMillis) {}

public <T> T get(String key, Duration ttl, Supplier<T> loader) {
    Entry<T> entry = read(key);                       // 値・δ・期限をまとめて読む
    if (entry != null) {
        double lead = -entry.computeMillis() * BETA * Math.log(ThreadLocalRandom.current().nextDouble());
        if (System.currentTimeMillis() + lead < entry.expiresAtMillis()) {
            return entry.value();
        }
    }
    long start = System.nanoTime();
    T fresh = loader.get();
    long took = (System.nanoTime() - start) / 1_000_000;
    write(key, new Entry<>(fresh, took, System.currentTimeMillis() + ttl.toMillis()), ttl);
    return fresh;
}
```

論文の結果が面白いところです。指数分布を使うと、再計算1回の時間を単位として、**再計算に参加するプロセス数を定数レベル（λ=1で約2.4）まで減らし**、早期期限切れの幅は `log n` に収まると証明しています。一様分布（Perl CHIの方式）はスタンピードを√nに減らすのに√n早く期限切れさせる必要があり、一日一回再計算するキーには使えません。

実務の注意点は三つです。

- **δを保存します。** 再計算時間が分からないと固定値になり、実測より小さいと早期再計算がほとんど起きません。値と一緒にδを入れ、変動が大きければ直近n回の平均を使います。
- **早期再計算は「同時に一つ」を保証しません。** 確率的に減らすだけです。整合性が重要なデータにはロックと併用します。
- **βを上げると鮮度が落ちます。** 期限より早く値を入れ替えるのでトラフィックは減りますが、TTLより前の値を見せることになります。TTLを契約にするデータならβは1の近くに置きます。

## 8. Redis 8.4 — キャッシュ運用にすぐ効く変化

Redis 8.4は2025-11-18 GAです。キャッシュを運用する立場で使えるものが四つ入りました。

**`MSETEX` — 複数キーとTTLを一度に。** `MSETEX numkeys key value [key value ...] [NX | XX] [EX | PX | EXAT | PXAT | KEEPTTL]`。従来は `MSET` + `EXPIRE` をパイプラインで送るかLuaを書きました。今は一命令でアトミックに書けます。一覧画面の複数キャッシュを同じTTLで埋めるとき、部分成功でTTLがずれる状態をなくせます。`NX`/`XX` を付ければ「一つでもあれば全部書かない」といった規則もサーバー側で処理できます。

**`SET` のCAS拡張と `DELEX`。** `SET key value IFEQ old` は値が `old` のときだけ書きます。`IFNE`、値ではなくハッシュで比較する `IFDEQ`/`IFDNE` もあります。`DELEX key IFEQ token` は値が一致するときだけ削除します。6節のロック解放Luaスクリプトが一行になり、楽観的同時実行制御（読む → 直す → 変わっていなければ書く）をスクリプトなしで実装できます。ハッシュは `XXH3` で、`DIGEST key` によりサーバー側の値を計算できるので、クライアントが大きな値を持たなくても済みます。

**I/Oスレッディングのスループット改善。** リリースノートによれば、キャッシュワークロード（10% `SET`、90% `GET`、4コア）で30%以上のスループット向上です。命令実行自体は依然シングルスレッドなので、Big Keyや `KEYS`・`SMEMBERS` のようなO(N)命令のコストは変わりません。恩恵を受けるには命令一つあたりのサイズを減らすのが先です。

運用チェックリストにまとめるとこうなります。

- **キー命名規則を決めます。** `{サービス}:{エンティティ}:{バージョン}:{id}` の形に固定し、バージョンを入れてデプロイ時にキャッシュ世代を変えられるようにします。
- **Big Keyを作りません。** 値が100KBを超える、コレクション要素が数万個になると、直列化・ネットワーク・削除の遅延がすべて膨らみます。大きなリストは分割するかキャッシュしません。
- **`maxmemory-policy` をデータの性質に合わせます。** キャッシュは `allkeys-lru`（または `allkeys-lfu`）、ロック・セッション・キューは `noeviction` のインスタンスに置きます。
- **ヒット率とミスのコストを一緒に見ます。** ヒット率90%でも、残り10%がすべて高価なクエリならDBは落ちます。キャッシュ名ごとのヒット率（`RedisCacheStatistics`）とDB遅延を並べて見ます。
- **無効化の失敗を指標にします。** 3節の非同期書き込みは失敗を静かに飲み込むので、削除要求数と実際のキー減少を比べるか、`evictIfPresent` の戻り値を集めます。

## 9. まとめ — 順番に決める

キャッシュ設計はコードを書く前に五つ決めます。

1. **古くてよい時間**を先に決めます。それがTTLで、TTLを延ばすために無効化を精緻にします（逆ではありません）。
2. **書き込み経路**はDBコミット後のキャッシュ削除に統一し、削除はコミット後に行います。さらに狭めるなら遅延再削除やOutboxを足します。
3. **読み取り経路**に防御を層で積みます。入力検証 → nullキャッシュ → Single-Flight →（必要なら）分散ロック・XFetch → DB。
4. **Spring Data Redis 4.0の既定値**を確認します。非同期書き込みが問題になるキャッシュは `immediateWrites()`、`sync = true` は既定設定では無効という前提で設計します。
5. **キャッシュが死ぬ日**を設計します。TTLジッター、L1キャッシュ、サーキットブレーカーとフォールバック、そしてロック・セッションのインスタンス分離まで。

キャッシュは性能の道具であると同時に、**「いつまで間違えてよいか」をシステムに刻む文書**です。TTLと無効化の規則をコードだけでなく設計文書に書いておけば、半年後にそのデータを初めて触る人も何を信じてよいか分かります。
