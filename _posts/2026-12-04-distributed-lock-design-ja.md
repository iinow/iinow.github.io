---
layout: post
title: "分散ロックの実務設計 — Redis SET NX、Redisson Watchdog、Fencing Tokenまで"
summary: "分散ロックは万能ではありません。条件付きUPDATEや一意制約で済む処理はDBに任せ、本当にロックが必要な箇所だけを選ぶべきです。この記事では、PostgreSQLの悲観ロック・楽観ロックとアドバイザリロック、RedisのSET NX PXとトークン比較による解放(Redis 8.4のDELEX IFEQ、Lua)、30秒リースを10秒ごとに延長するRedisson Watchdogと@Transactionalの順序の罠、そしてRedlock論争とFencing Tokenまでを実務の順序で整理しました。"
image: /img/og/distributed-lock-design-ja.png
image_alt: "分散ロックの実務設計 — Redis SET NX、Redisson Watchdog、Fencing Tokenまで"
category: 開発
lang: ja
ref: distributed-lock-design
permalink: /ja/posts/distributed-lock-design/
---

<dl class="facts">
  <div><dt>比較する方式</dt><dd>6<small>種類</small></dd></div>
  <div><dt>Watchdog</dt><dd>30<small>秒 · 10秒延長</small></dd></div>
  <div><dt>取得コマンド</dt><dd>1<small>回 SET NX PX</small></dd></div>
  <div><dt>Fencing</dt><dd>単調<small>増加トークン</small></dd></div>
</dl>

## 「在庫1個なのに注文が2件」

深夜にアラートが鳴ります。在庫が1個だけの商品に決済が2件入りました。コードには確かにロックがありました。`synchronized`もあり、`@Transactional`も付いていました。サーバーは2台でした。

分散ロックの話はたいていここから始まりますが、実際の原因がロックでないことのほうが多いのです。ロックを**どこに**掛けたのか、ロックで**何を**保証しようとしたのかが定義されていなかったからです。

ロックを設計する前に決めるべきことは一つだけです。**このロックが失敗したとき、何を失うのか。**

- **効率のためのロック** — 同じ処理を2回やればコストが2倍になります。メールが2通届き、レポートバッチが2回走り、外部APIを2回呼びます。ロックがときどき失敗してもデータは壊れません。損害はコストとユーザー体験です。
- **正しさのためのロック** — ロックが失敗すれば残高が狂い、在庫がマイナスになり、データが消えます。ここでは「たいてい正しい」ロックに意味はありません。1回の失敗で終わりです。

この区別がこの記事の背骨です。目的が効率なら最も軽いロックを使い、失敗を受け入れます。目的が正しさなら、ロックだけでは足りません。**リースが切れたあとに遅れて届いたリクエストを拒否する仕組み**が要ります。それがFencing Tokenです。

## 1. まず問うこと — この処理にロックは必要か

分散ロックを入れる前に、そのクリティカルセクションを**DBの1文**にできないか確認してください。できるならロックは不要です。ロックより単純で、ロックより速く、ロックより正確です。

```sql
-- 在庫の減算: 条件をWHEREに入れれば、判断と書き込みが1つの原子操作になる
UPDATE product
   SET stock = stock - 1
 WHERE id = 42
   AND stock >= 1;
-- 影響行数が0なら「在庫なし」 — アプリがロックを持つ理由はない
```

```sql
-- 重複リクエストの遮断: 一意制約がそのままロックになる
INSERT INTO payment (idempotency_key, order_id, amount)
VALUES ('01J...', 1001, 29000)
ON CONFLICT (idempotency_key) DO NOTHING;
```

読み取り・判断・書き込みの3段階をアプリで行うと、その間に隙間ができます。その隙間をDBに塞いでもらうのが、条件付き`UPDATE`、`ON CONFLICT`、一意制約、シーケンス、`SELECT ... FOR UPDATE`です。

```mermaid
flowchart TB
  A["クリティカルセクションを発見"] --> B{"DBの1文で<br/>表現できるか"}
  B -->|"はい"| C["条件付きUPDATE<br/>ON CONFLICT DO NOTHING<br/>一意制約"]
  C --> C1["ロック不要 - 最も単純で速い"]
  B -->|"いいえ"| D{"クリティカルセクションは<br/>1トランザクション内か"}
  D -->|"はい"| E["悲観ロック FOR UPDATE<br/>楽観ロック version<br/>PGアドバイザリロック"]
  D -->|"いいえ"| F{"外部呼び出し・バッチ・<br/>複数リソースにまたがる"}
  F -->|"はい"| G["分散ロックの候補<br/>単一Redisとトークン<br/>Redisson Watchdog"]
  G --> H{"失敗すると<br/>データが壊れるか"}
  H -->|"効率が目的"| I["ベストエフォートのロック<br/>失敗を記録して再試行"]
  H -->|"正しさが目的"| J["ロックとFencing Token<br/>ストレージがトークン検証"]
  E --> K["トランザクション境界と<br/>コネクションプールを確認"]
  I --> K
  J --> K
```

ロックが本当に必要なのは、おおむね次の3つです。

1. **DBトランザクションの外にあるクリティカルセクション** — 外部決済APIを1回だけ呼ぶ、メールを二重送信しない、バッチを2ノードで同時に走らせない。DBトランザクションはネットワーク越しのAPI呼び出しを包んでくれません。
2. **複数テーブル・複数リソースにまたがる直列化** — 注文・在庫・クーポンのテーブルを同時に扱いながら「この注文の処理」という論理単位をロックしたい場合。
3. **DB以外の資源の保護** — ファイル、オブジェクトストレージのパス、スケジューラのジョブ。

これに当てはまらないのにロックを入れると、ロックを管理するコストと、ロックが間違っていたときの障害だけが残ります。

## 2. DBの中で終わらせる — 悲観ロック、楽観ロック、アドバイザリロック

### 2.1 悲観ロック — `FOR UPDATE`

行を読んだ瞬間にロックします。同じ行を狙う別のトランザクションは待ちます。

```sql
BEGIN;
SELECT id, stock FROM product WHERE id = 42 FOR UPDATE;
UPDATE product SET stock = stock - 1 WHERE id = 42;
COMMIT;
```

待ちはそのまま障害の伝播です。プールが10本しかないのに10本すべてがロック待ちで埋まれば、その瞬間サービスは落ちたのと同じです。だから実務では3つを一緒に使います。

- **`NOWAIT`** — ロックされていれば即座に失敗します。ユーザーに「しばらくしてから」と返すか、別経路に逃がすとき。
- **`FOR UPDATE SKIP LOCKED`** — ロックされた行を飛ばして次の行を取ります。キュー・アウトボックス・バッチワーカーで複数のワーカーが同じテーブルを分け合うときの定番です。
- **`statement_timeout`** — 無限待ちを打ち切ります。`lock_timeout`を別に置けばロック待ちだけを短く切れます。

```sql
-- 複数のワーカーが同じキューを分け合うとき
SELECT id FROM outbox
 WHERE published_at IS NULL
 ORDER BY id
   FOR UPDATE SKIP LOCKED
 LIMIT 50;
```

### 2.2 楽観ロック — `version` カラム

待つ代わりに衝突を検知します。読んだときのバージョンと書くときのバージョンが一致したときだけ反映されます。

```sql
UPDATE product
   SET stock = stock - 1, version = version + 1
 WHERE id = 42 AND version = 7;
```

影響行数が0なら、その間に誰かが先に更新しています。衝突率が低く再試行が安い処理(設定の編集、プロフィール更新)では、これが最もコストの低い方法です。逆に衝突が多いカウンタでは再試行の嵐になります。

### 2.3 PostgreSQL アドバイザリロック

行ではなく**数値のキー**をロックします。テーブルに行を作る必要がなく、トランザクションと無関係なクリティカルセクションにも使えます。

```sql
-- トランザクション終了時に自動解放(推奨)
SELECT pg_try_advisory_xact_lock(842001337);

-- セッション終了まで保持(注意)
SELECT pg_try_advisory_lock(842001337);
```

ここで実務の事故がよく起きます。

- **セッションレベルのロック漏れ** — `pg_try_advisory_lock`は`UNLOCK`かセッション終了まで保持されます。コネクションプール(HikariCP)に返却してもロックは残ります。次のリクエストは自分が取っていないロックを引き継ぎ、`unlock`を忘れた1本が永久ロックを作ります。**PgBouncerのtransaction pooling**ではセッションよりトランザクションが短いので、さらに危険です。トランザクション終了で自動解放される`pg_try_advisory_xact_lock`を既定にしてください。
- **共有メモリのプール** — アドバイザリロックは`max_locks_per_transaction`(既定64)で決まる共有ロックテーブルを使います。大量にロックを取るコードがあればこの値が足りず`out of shared memory`になります。ロックの数を数えるのではなく、ロックを長く持つトランザクションを減らすのが答えです。
- **64ビットキーの衝突** — `bigint`のハッシュ空間は広いですが無限ではありません。アプリが`hash(orderId)`を渡すと、別の注文が同じキーを受け取って互いを止めることがあります。衝突はデータの破壊ではなく**不要な待ち**です。重要なキーはテーブルIDとシーケンスから自分で組み立てるか、`int`を2つ受け取る形(`pg_try_advisory_xact_lock(classid, objid)`)で名前空間を分けてください。

## 3. Redis単一インスタンス — `SET NX PX`が済ませることと済ませないこと

DBの外のクリティカルセクションなら、Redisが最もよく選ばれます。定石は1コマンドです。

```bash
SET lock:order:123 <random-token> NX PX 30000
```

- **`NX`** — キーが存在しないときだけ書きます。あれば`nil`が返り、それが「取得失敗」です。
- **`PX 30000`** — 30秒後に自動解放。プロセスが死んでもロックが永久に残りません。
- **単一コマンド** — `SETNX`のあとに`EXPIRE`を別で打つと、その間に落ちたときTTLのないロックが残ります。`SET ... NX PX`はその2つを原子的にまとめます。

そして**`<random-token>`**が要点です。値がなぜ必要かは解放の段階で分かります。

### 3.1 解放の罠 — `DEL`はなぜ間違いか

```bash
DEL lock:order:123        # これは間違い
```

クライアントAがロックを取り、30秒を超えて作業しました。TTLが切れてロックが消え、クライアントBが同じキーを取りました。ここでAが作業を終えて`DEL`を呼びます。消えるのはBのロックです。Bがまだ作業中なのにCが入ってきます。

```mermaid
sequenceDiagram
  participant A as クライアントA
  participant R as Redis
  participant B as クライアントB
  participant C as クライアントC
  A->>R: SET lock:order:123 token-A NX PX 30000
  R-->>A: OK
  Note over A: 外部APIの応答が遅く30秒超過
  R-->>R: TTL切れ - キーを自動削除
  B->>R: SET lock:order:123 token-B NX PX 30000
  R-->>B: OK
  A->>R: DEL lock:order:123
  Note over R: AがBのロックを消した
  C->>R: SET lock:order:123 token-C NX PX 30000
  R-->>C: OK
  Note over B,C: BとCが同時にクリティカルセクションにいる
```

解決は「自分の値のときだけ消す」です。読み取りと削除が原子的でなければならないので、Luaでまとめます。

```lua
-- KEYS[1] = lock key, ARGV[1] = 自分のトークン
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
```

Redis 8.4(2025-11-18 GA)からは1コマンドでできます。

```bash
DELEX lock:order:123 IFEQ <random-token>
# 削除したら1、存在しないか値が違えば0
```

`DELEX`は`IFEQ`/`IFNE`(値の比較)と`IFDEQ`/`IFDNE`(XXH3ダイジェストの比較)を受け取り、`IFEQ`はO(1)です。8.4より前ならLuaが今も標準です。どちらでも本質は**比較と削除が一度に行われる**ことです。

### 3.2 残る限界 — レプリケーション遅延とフェイルオーバー

Redisロックの本当の弱点は解放ではなく**取得の直後**にあります。`SET NX PX`はマスターにだけ書き、レプリケーションは非同期です。

1. マスターがロックを受け取り、クライアントAにOKを返します。
2. Aが作業を始めます。
3. マスターが落ちます。レプリカにはそのロックがまだ届いていません。
4. レプリカが昇格し、クライアントBが同じキーを取ります。

この瞬間、AとBが同時に作業します。Redisのドキュメントもこの点を明記し、Kleppmannも同じ箇所を指摘します。**単一Redisのロックは効率の目的には十分で、正しさの目的には不十分です。** 正しさが必要なら、最後の節のFencing Tokenが要ります。

## 4. Redisson — 待ちキューとWatchdog、そして`@Transactional`の順序の罠

`SET NX`だけでは待ち・再試行・延長を自分で書くことになります。Redissonはその部分を`RLock`で包みます。最新版は4.8.0(Maven Central、2026年10月)です。

```java
RLock lock = redisson.getLock("lock:order:" + orderId);
boolean acquired = lock.tryLock(3, TimeUnit.SECONDS);   // 最大3秒待ち、leaseTimeなし
if (!acquired) {
    throw new IllegalStateException("この注文は処理中です。しばらくしてからお試しください。");
}
try {
    processOrder(orderId);
} finally {
    lock.unlock();      // 必ずfinally、取得したスレッドだけが解放できる
}
```

### 4.1 待ち方 — スピンロックではなくPub/Sub

自分で実装すると、たいてい`while`ループで`SET NX`を再試行します。待ちが100人いれば毎秒何百回もの無駄なコマンドがRedisに飛びます。Redissonの`RLock`はロックが解放されるとチャネルで通知し、待ち手はその通知で目を覚まします。再試行間隔を調整する代わりに、**待ち時間の上限**を決めるのが正しい形です。

### 4.2 Watchdog — 引数ひとつで点き、消える

`RLock`で最も間違えやすいところです。

```java
lock.tryLock(3, TimeUnit.SECONDS);            // leaseTimeなし → Watchdog ON
lock.tryLock(3, 10, TimeUnit.SECONDS);        // leaseTime 10秒を明示 → Watchdog OFF
lock.lock(10, TimeUnit.SECONDS);              // これもWatchdog OFF
```

- **leaseTimeを渡さなければ**Watchdogは生きています。既定の`lockWatchdogTimeout`は30秒で、その3分の1の**10秒ごと**に失効を延長します。作業が5分かかってもロックは保たれます。代わりにクライアントが死ぬと最大30秒ロックが残ります。
- **leaseTimeを明示すると**Watchdogは止まります。10秒のロックは作業が11秒かかればそのまま失効し、別のノードが入ってきます。「10秒で終わるはず」はほぼ常に間違いです。外部APIのタイムアウト、GC、プール待ちが重なれば10秒は一瞬です。

したがって既定は**leaseTimeを渡さないこと**です。短いリースが本当に必要な場合(障害復旧までの時間を縮めたい場合)は、作業の上限をコードで強制し、正しさが重要ならFencing Tokenを併用してください。

Watchdogも万能ではありません。2024年のRedissonのissue #5698では、延長がときどき抜けてロックが早期解放される事例が報告され、後に修正されました。**延長に依存するロックは、延長が失敗しうる前提で設計**してください。

### 4.3 `@Transactional`の内側でロックが解ける

Springで最も静かで最も致命的な罠です。

```java
@DistributedLock(key = "'order:' + #orderId")   // AOP
@Transactional
public void process(Long orderId) { ... }
```

AOPが2つ重なると、実行順は**プロキシチェーンでどちらが外側か**で決まります。ロックAOPがトランザクションの内側にあると、こうなります。

```text
ロック取得 → トランザクション開始 → 業務ロジック → ロック解放 → コミット
                                            ↑
                              ここで別スレッドが入ってくる
```

ロックが外れた時点ではまだコミット前です。次のスレッドはロックを取り、**コミットされていない状態を読みます**。在庫を再び1と見て、また減らします。更新の喪失がロックをすり抜けます。

```mermaid
flowchart TB
  subgraph W["誤った順序 - ロックAOPがトランザクションの内側"]
    direction LR
    W1["トランザクション開始"] --> W2["ロック取得"]
    W2 --> W3["業務ロジック"]
    W3 --> W4["ロック解放"]
    W4 --> W5["コミット"]
    W4 -.->|"コミット前に別スレッドが入る"| W5
  end
  subgraph R["正しい順序 - ロックがトランザクションの外側"]
    direction LR
    R1["ロック取得"] --> R2["トランザクション開始"]
    R2 --> R3["業務ロジック"]
    R3 --> R4["コミット"]
    R4 --> R5["ロック解放"]
  end
  W5 --> R1
```

解決は2つです。

**1つ目、ロックAOPの順序をトランザクションより外側に上げます。** Springのトランザクションアドバイザは既定で`Ordered.LOWEST_PRECEDENCE`です。値が**小さいほど外側**なので、ロックAOPにより小さい`@Order`を与えれば、ロックが先に掛かり後に解けます。

```java
@Aspect
@Order(Ordered.HIGHEST_PRECEDENCE)   // トランザクションアドバイザより外側
@Component
public class DistributedLockAspect {

    private final RedissonClient redisson;

    public DistributedLockAspect(RedissonClient redisson) {
        this.redisson = redisson;
    }

    @Around("@annotation(distributedLock)")
    public Object lock(ProceedingJoinPoint pjp, DistributedLock distributedLock) throws Throwable {
        String key = SpelKey.evaluate(pjp, distributedLock.key());
        RLock lock = redisson.getLock(key);
        if (!lock.tryLock(distributedLock.waitSeconds(), distributedLock.unit())) {
            throw new IllegalStateException("すでに処理中です: " + key);
        }
        try {
            return pjp.proceed();
        } finally {
            if (lock.isHeldByCurrentThread()) {
                lock.unlock();
            }
        }
    }
}
```

**2つ目、トランザクション境界をロックの内側で自分で開きます。** AOPの順序に頼らないので、意図がコードにそのまま残ります。

```java
@Service
public class OrderService {

    private final RedissonClient redisson;
    private final TransactionTemplate tx;
    private final OrderRepository orders;

    public OrderService(RedissonClient redisson,
                        PlatformTransactionManager txManager,
                        OrderRepository orders) {
        this.redisson = redisson;
        this.tx = new TransactionTemplate(txManager);
        this.orders = orders;
    }

    public void process(Long orderId) {
        RLock lock = redisson.getLock("lock:order:" + orderId);
        if (!lock.tryLock(3, TimeUnit.SECONDS)) {
            throw new IllegalStateException("すでに処理中です: " + orderId);
        }
        try {
            tx.executeWithoutResult(status -> {
                Order order = orders.findForUpdate(orderId);
                order.confirm();
            });                       // ここでコミット
        } finally {
            lock.unlock();            // コミットのあとに解放
        }
    }
}
```

注意が1つ。`@Order(HIGHEST_PRECEDENCE)`は**セキュリティやトランザクションより前**に立ちます。ロック取得前に認証が失敗する経路なら、そもそもロックを取る必要はありません。その場合は`@Order(Ordered.HIGHEST_PRECEDENCE + 100)`のように認証AOPとトランザクションの間の値を選んでください。値を決めたらテストで順序を固定しましょう。この順序はコードレビューでは見えません。

## 5. RedlockとFencing Token — ロックが保証しないもの

### 5.1 Redlockが埋めようとした穴

単一Redisのフェイルオーバーの穴を塞ぐために出てきたのがRedlockです。

1. 独立したRedisマスターを**5台**用意します。
2. 各ノードに同じキーで`SET NX PX`を試します。
3. **過半数(3台以上)** で成功し、所要時間がTTLより短ければ取得成功です。
4. 有効時間は`TTL - 経過時間 - クロックドリフト`に縮めて見積もります。

複数のノードが同時に落ちない限り、1台が落ちても過半数が残ってロックは維持されます。問題は**停止**です。

### 5.2 Kleppmannの反論 — 時間を仮定するロック

Martin Kleppmannは2016年の記事で、Redlockの安全性が**同期システムモデル**を仮定していると指摘しました。ネットワーク遅延に上限があり、プロセスの停止時間に上限があり、クロック誤差に上限があるという仮定です。この仮定が崩れると、ロックは静かに壊れます。

最も現実的なシナリオはGCです。

1. クライアント1がロックを取り、トークン33を受け取ります。
2. Stop-the-world GCが40秒止めます。
3. その間にリースが切れ、クライアント2がトークン34でロックを取ります。
4. クライアント2がストレージに書きます。
5. GCから戻ったクライアント1が、まだロックを持っていると信じてストレージに書きます。

最後の書き込みが他人の結果を上書きします。リクエストが「遅れて届く」ことはネットワークでも同じように起こります。ロックサービスがどれほど正確でも、**クライアントがロックを失ったことに気づかない時間**が存在します。

antirezの反論もあります。値の比較(`SET IFEQ`)とストレージの線形性に頼れば多くの場合は足りるという主張です。この論争の実務的な結論は単純です。**ロックだけで正しさを保証しようとせず、ストレージに最終判断をさせよ。**

### 5.3 Fencing Token — ストレージが順序を覚える

Fencing Tokenはロックサービスが発行する**単調増加の数**です。取得のたびに33、34、35と上がります。すべての書き込みにこのトークンを載せ、ストレージは**自分が見た最大のトークンより小さいリクエストを拒否**します。

```mermaid
sequenceDiagram
  participant C1 as クライアント1
  participant L as ロックサービス
  participant C2 as クライアント2
  participant S as ストレージ
  C1->>L: ロック取得要求
  L-->>C1: 許可 - トークン33
  Note over C1: Stop-the-world GCが40秒
  Note over L: リース失効
  C2->>L: ロック取得要求
  L-->>C2: 許可 - トークン34
  C2->>S: 書き込み - fencing_token 34
  S-->>C2: 反映 - 最終トークン34
  C1->>S: 書き込み - fencing_token 33
  S-->>C1: 拒否 - トークンが戻った
```

ストレージ側の実装は1文です。

```sql
UPDATE account
   SET balance = balance - 1000,
       last_fencing_token = 34
 WHERE id = 7
   AND last_fencing_token < 34;
-- 影響行数が0なら、遅れて届いた旧オーナーのリクエスト
```

ストレージがRedisなら、`SET`の`IFEQ`やLuaの比較で同じ原理を実装できます。ZooKeeperなら`zxid`やznodeのバージョンが、etcdなら`revision`がそのままフェンシングトークンになります。**ロックサービスがトークンを発行できなければ、そのロックは正しさのためには使えません。** KleppmannがRedlockを批判した核心もここです。Redlockは乱数を使いますが、乱数に順序はありません。

役割を整理するとこうなります。

| 仕組み | 防ぐもの | 防げないもの |
|---|---|---|
| 単一Redisのロック | 同時実行による重複作業 | レプリケーション遅延・フェイルオーバー、リース失効後の遅い書き込み |
| Redlock | Redis 1台障害時の重複実行 | プロセス停止・クロックジャンプ・ネットワーク遅延 |
| Fencing Token | 失効後に遅れて届いた書き込み | トークンを検証しないストレージ |
| DBの条件付きUPDATE | 同じ行への競合そのもの | 複数行・外部呼び出しにまたがるクリティカルセクション |

## 6. 実務の選択ガイド

| シナリオ | 推奨 | 理由 |
|---|---|---|
| 在庫1個の減算、いいね数 | DBの条件付き`UPDATE`と影響行数の確認 | 判断と書き込みが1文、ロック管理のコストが0 |
| 重複リクエストの遮断 | 一意制約 / `ON CONFLICT DO NOTHING` | 制約がそのままロックで、永久に維持される |
| 設定・プロフィールの編集 | 楽観ロック(`version`)と短い再試行 | 衝突が少なく再試行が安い |
| キュー・アウトボックスのワーカー | `FOR UPDATE SKIP LOCKED` | 待たずに複数ワーカーが分け合える |
| 1トランザクション内の複数テーブルの直列化 | `pg_try_advisory_xact_lock` | トランザクション終了で自動解放、プールに安全 |
| 外部APIの1回呼び出し、バッチの1回実行 | 単一Redisの`SET NX PX`とトークン比較解放 | クリティカルセクションが短く、失敗してもデータは壊れない |
| 同じ処理が長く走り重複コストが大きい | Redisson `RLock`とWatchdog(leaseTimeなし) | 待ちキュー・自動延長・再入を提供 |
| 決済・精算・残高など誤ってはいけない処理 | ZooKeeper/etcdのロック、またはDBロックと**Fencing Token** | ストレージが最終的な順序を判定 |
| リージョンをまたぐ調整 | 合意ベースのシステム、または単一リージョンへの書き込み固定 | Redisロックはリージョン間の遅延に耐えない |

## 7. よく踏む罠

- **`SETNX`と`EXPIRE`を別々に** — その間にプロセスが落ちるとTTLのないロックが永久に残ります。`SET ... NX PX`を使ってください。
- **`DEL`で解放** — TTL失効後に他人のロックを消します。トークン比較(Luaまたは`DELEX ... IFEQ`)を使ってください。
- **習慣でleaseTimeを指定** — Watchdogが止まり、作業が長引くとロックが先に失効します。
- **ロックの内側でトランザクションを開き、コミット前にロック解放** — `@Order`か`TransactionTemplate`で境界を明示してください。
- **ロックキーが広すぎる** — `lock:order`1つで全注文をロックするとスループットが1になります。`lock:order:{id}`のようにリソース単位で切ります。
- **クラスタのハッシュタグ漏れ** — Luaで複数キーを扱うと`CROSSSLOT`エラーになります。`lock:{order:123}:saga`のように中括弧で同じスロットにまとめてください。
- **`finally`のない`unlock`** — 例外1回でロックがリース失効まで残ります。`isHeldByCurrentThread()`の確認も入れてください。
- **待ち時間が無限** — `tryLock`に上限を置き、失敗したらすぐユーザーに伝えてください。無限待ちはスレッドプールの枯渇につながります。
- **ロックを持ったまま外部APIを呼ぶ** — 外部のタイムアウトがリースより長ければロックが先に失効します。外部呼び出しはロックの外に出すか、結果を冪等にしてください。
- **フェンシングなしの再試行** — 「リースが切れたからやり直せばいい」は正しさが目的のときには誤りです。ストレージがトークンで拒否しなければなりません。
- **ロック取得失敗を500で返す** — ロック競合は障害ではありません。`409`や`423`、または`429`で返し、再試行の時点を伝えてください。

## まとめ

- ロックを入れる前に**DBの1文に置き換えられないか**を見てください。条件付き`UPDATE`と一意制約はロックより単純で正確です。
- ロックが必要なら**目的を先に決めます**。効率が目的なら単一Redisの`SET NX PX`で足り、正しさが目的ならストレージが最終判断を下す必要があります。
- Redisの解放は**比較と削除を一度に**。Redis 8.4以降なら`DELEX key IFEQ token`、それ以前はLuaです。
- Redissonは待ちキューと延長を代わりにやってくれますが、**leaseTimeを渡すとWatchdogが止まる**こと、**`@Transactional`の内側でロックが解けうる**ことを先に覚えてください。
- ロックは「同時にやらない」を保証しますが、**「遅れて届かない」は保証しません。** 正しさが必要な箇所にはFencing Tokenを置き、ストレージが`WHERE last_token < :token`で判定するようにしてください。

ロックは同時実行を消す装置ではなく、**同時実行を扱える一点に集める装置**です。どこに集めるかを決めるのが設計で、その点を守るのが実装です。

---

あわせて読みたい: [API冪等キーの実務設計](/ja/posts/idempotency-key-design/)、[Transactional Outboxパターンの実務設計](/ja/posts/transactional-outbox-pattern/)、[API Rate Limitingの実務設計](/ja/posts/api-rate-limiting-design/)。
