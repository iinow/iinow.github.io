---
layout: post
title: "パスワードハッシュとデータ暗号化の実務設計 — Argon2id、Envelope Encryption、KMSキーローテーション、Blind Index"
summary: "OWASPの最小値とRFC 9106、Spring Security 7のArgon2既定値の罠、AES-256-GCMのエンベロープ暗号化、KMSキーローテーションの誤解、Blind Indexまで整理します。"
image: /img/og/data-encryption-argon2id-kms-envelope-design-ja.png
image_alt: "パスワードハッシュとデータ暗号化の実務設計 — Argon2id、Envelope Encryption、KMSキーローテーション、Blind Index"
category: 開発
lang: ja
ref: data-encryption-argon2id-kms-envelope-design
permalink: /ja/posts/data-encryption-argon2id-kms-envelope-design/
---

<dl class="facts">
  <div><dt>OWASP 最小</dt><dd class="long">19 MiB</dd></div>
  <div><dt>Spring 既定</dt><dd class="long">16 MiB</dd></div>
  <div><dt>KMS ローテーション</dt><dd class="long">365日</dd></div>
  <div><dt>AES-GCM</dt><dd class="long">96-bit</dd></div>
</dl>

パスワードと個人情報を守る作業はどちらも「暗号化」と呼ばれますが、**アルゴリズムも、鍵管理も、失敗の仕方もまったく違います**。パスワードは一度ハッシュすれば元に戻す必要がないため、Argon2id のようなメモリハードな一方向関数で保存します。氏名・電話番号・住所のように再び表示する必要のある個人情報は、鍵がなければ復号できない対称暗号で保存します。この二つを混ぜると、パスワードを復号可能な形で保存したり、検索が必要な個人情報をハッシュにしてしまったりする典型的な事故が起きます。

2026 年 12 月時点の基準文書ははっきりしています。パスワードハッシュは **OWASP Password Storage Cheat Sheet** と **RFC 9106（Argon2）**、対称暗号は **NIST SP 800-38D（AES-GCM）**、鍵管理は **AWS KMS のキーローテーション文書**が事実上の基準です。ただ、その数値をフレームワークの既定値に任せると罠があります。Spring Security 7 の `Argon2PasswordEncoder.defaultsForSpringSecurity_v5_8()` はメモリ 16 MiB で、OWASP の最小値である 19 MiB より**小さい**のです。AWS KMS の自動ローテーションは鍵素材を替えるだけで、**既存の DEK もデータも再暗号化しません**。

この記事では、本番に載せる前に決めておくべき設計を六つの柱で扱います。

1. パスワードハッシュとデータ暗号化の違い、脅威モデル
2. Argon2id のパラメータと Spring Security 7 の `PasswordEncoder` 設計
3. AES-256-GCM のエンベロープ暗号化、AAD バインディング、PostgreSQL スキーマ
4. AWS KMS キーローテーションの実際と、再ラップ・全体再暗号化
5. Blind Index で完全一致検索する設計、正規化・切り詰め・鍵ローテーション
6. 運用・障害対応・チェックリストと関連記事

## 1. パスワードハッシュとデータ暗号化は別の問題である

### 1.1 ハッシュは戻せず、暗号化は鍵があれば戻せる

パスワード保存の目的は、元のパスワードを知らないまま「入力されたパスワードと同じか」を確かめることです。検証では、入力パスワードを同じ方式でハッシュし、保存値と比べます。元の値を取り出せてはいけませんし、取り出せること自体が脆弱性です。OWASP はパスワードに関しては復号可能な暗号を使わないと明言し、どうしても平文が必要な例外的なケース（外部システムへパスワードをそのまま渡す必要がある場合など）に限って暗号化を認めています。

一方、個人情報の暗号化の目的は「権限のあるアプリケーションは再び読めるが、DB ダンプやバックアップを手に入れた攻撃者は読めない」ようにすることです。ここでは復号が正常な動作なので、鍵をどこに置き、どうローテーションし、アプリケーションが侵害されたときにどこまで露出するかを設計します。

| 項目 | パスワードハッシュ | 個人情報の暗号化 |
|---|---|---|
| 目的 | 原文なしで一致だけを確認 | 原文を再び読む |
| アルゴリズム | Argon2id、scrypt、bcrypt、PBKDF2 | AES-256-GCM（AEAD） |
| 鍵・ソルト | ユーザーごとにランダムソルト、ハッシュにパラメータを含む | KMS の KEK ＋ 行・主体ごとの DEK |
| 漏えい時 | オフラインクラッキングのコストで時間を稼ぐ | 鍵がなければ復号不能 |
| ローテーション | 次のログイン時に再ハッシュ | KEK の再ラップ、必要なら全体再暗号化 |
| 検索 | 原理上不可能 | Blind Index で完全一致のみ可能 |

### 1.2 脅威モデルから決める

暗号化は「何から守るのか」で設計が変わります。同じ AES-256-GCM でも、鍵をどこに置くかで防げる攻撃が違います。

- **DB ダンプ・バックアップの漏えい**：SQL インジェクション、スナップショットの共有事故、バックアップテープの紛失。ハッシュとエンベロープ暗号化が直接防ぐ対象です。
- **アプリケーションサーバーの侵害**：環境変数・メモリ・設定ファイルが読まれます。KMS を使えば KEK は外へ出ませんが、**動いているアプリケーションには復号権限がある**ため、その瞬間はデータを読めます。テナント別・主体別の鍵で被害範囲を狭め、KMS の権限と CloudTrail 監査を一緒に設計します。
- **内部者（DBA・運用者）**：DB だけに触れて KMS 権限がなければ暗号文だけを見ます。逆に `kms:Decrypt` 権限が広ければ内部者も復号できます。
- **物理ディスク・ストレージの持ち出し**：TDE やディスク暗号化は防ぎますが、アプリケーション層への侵害や SQL インジェクションは防げません。DB 暗号化だけで個人情報保護が終わったと考えてはいけません。

### 1.3 どの保護を使うか決める流れ

```mermaid
flowchart TB
  D["保存する値"] --> Q1{"元に戻して<br/>読む必要がある?"}
  Q1 -->|"いいえ · パスワード"| H["Argon2id<br/>一方向ハッシュ"]
  Q1 -->|"はい · 個人情報"| E["AES-256-GCM<br/>エンベロープ暗号化"]
  E --> Q2{"完全一致で<br/>検索する?"}
  Q2 -->|"はい"| B["Blind Index<br/>HMAC-SHA-256 · 別の鍵"]
  Q2 -->|"いいえ"| N["暗号文だけ保存<br/>復号してから処理"]
  B --> R["復号後に正規化して<br/>再検証"]
```

## 2. パスワードハッシュ — Argon2id と Spring Security 7

### 2.1 Argon2id のパラメータと OWASP・RFC 9106 の基準

Argon2 は 2015 年の Password Hashing Competition の優勝アルゴリズムで、そのうち Argon2id がサイドチャネル攻撃と GPU 攻撃のバランスを取った変種です。パラメータは三つ。メモリ `m`（KiB）、反復回数 `t`、並列度 `p` です。`p` を増やしてもメモリが掛け算になったり、反復回数と同じようにコストが増えたりはしません。サーバーが実際に負担できるメモリと時間をベンチマークして決めます。OWASP はハッシュ計算 1 回が 1 秒未満に収まるよう調整することを勧めています。

OWASP Password Storage Cheat Sheet が示す Argon2id の最小構成は次のとおりです。五つの構成は防御強度が同じで、CPU と RAM の使い方だけが違います。

| メモリ m | 反復 t | 並列 p | 備考 |
|---|---|---|---|
| 47,104 KiB（46 MiB） | 1 | 1 | Argon2i には使わない |
| 19,456 KiB（19 MiB） | 2 | 1 | Argon2i には使わない · 既定の推奨 |
| 12,288 KiB（12 MiB） | 3 | 1 | CPU 寄り |
| 9,216 KiB（9 MiB） | 4 | 1 | |
| 7,168 KiB（7 MiB） | 5 | 1 | メモリが最も少ない |

RFC 9106 §4 の推奨はもっと重く、第 1 推奨が `m=2^21`（2 GiB）、`t=1`、`p=4`、128 ビットソルト、256 ビットタグ、第 2 推奨が `m=2^16`（64 MiB）、`t=3`、`p=4` です。これは汎用的な推奨で、Web サーバーでリクエストごとに 2 GiB を使うのは現実的ではありません。実務では OWASP の最小値を**下限**に置き、19〜64 MiB の間でログイン遅延とサーバーメモリを測って上げていくのが現実的です。

他のアルゴリズムと比べると選択基準がはっきりします。

| アルゴリズム | OWASP 最小構成 | 強み | 注意点 |
|---|---|---|---|
| Argon2id | 19 MiB, t=2, p=1（または上記の五つ） | メモリハード、最新の推奨 | 実装・チューニングが必要、大きなメモリ |
| scrypt | N=2^17, r=8, p=1（128 MiB） | Argon2id が使えないときの次善 | メモリ要求が大きい |
| bcrypt | cost ≥ 10 | 古いシステムとの互換 | **入力 72 バイト上限**、レガシー |
| PBKDF2-HMAC-SHA-256 | 600,000 回 | FIPS-140 要件を満たす | GPU 攻撃に相対的に弱い |

- **bcrypt の 72 バイト上限**は、長いパスフレーズやマルチバイト文字を切り捨てます。OWASP は bcrypt をレガシー扱いにし、72 バイト上限を明記しています。
- **PBKDF2** は FIPS-140 規制があるときの選択肢で、OWASP の基準は 600,000 回です。Spring Security の `Pbkdf2PasswordEncoder.defaultsForSpringSecurity_v5_8()` の既定値は SHA-256 で 310,000 回と、OWASP を下回ります。
- **Pepper** はソルトの上にアプリケーションの秘密で HMAC をもう一度かける多層防御です。DB と分離した KMS・Secrets Manager に置かなければ意味がなく、単独で安全性を保証するものでもありません。入れ替えるにはユーザーのパスワードが必要なので、実質的には全員のパスワード再設定になります。

### 2.2 同時ログインのメモリ計算とログインエンドポイントの保護

Argon2id のコストは CPU だけでなく**メモリ帯域**です。検証が同時に押し寄せるとサーバーのメモリを使い切ります。

- 19 MiB 設定で同時検証 50 件なら約 **950 MiB**
- 64 MiB 設定で同時検証 50 件なら約 **3.1 GiB**
- パラメータを上げるほど、同じ攻撃面がログイン DoS に変わります

そこでログインエンドポイントには必ず同時検証の上限とレート制限を置きます。Spring では `Semaphore` や Resilience4j Bulkhead でインスタンスあたりの同時検証数を制限し、待ち時間が長くなるなら早めに拒否します。仮想スレッドを有効にしていても、Argon2 の検証はメモリ集約的なので、無制限のリクエストには実行しません。IP・アカウント単位のレート制限、失敗時の遅延、アカウントロックの設計は [API Rate Limiting の実務設計](/ja/posts/api-rate-limiting-design/) のパターンをそのまま使えます。

### 2.3 Spring Security 7 — `Argon2PasswordEncoder` 既定値の罠

Spring Security 7 の `Argon2PasswordEncoder` の Javadoc を見ると、すぐに確認すべき点が二つあります。

一つ目、`defaultsForSpringSecurity_v5_8()` は**ソルト 16 バイト、ハッシュ 32 バイト、並列度 1、メモリ `1 << 14`（16,384 KiB = 16 MiB）、反復 2 回**です。OWASP の最小値 19 MiB（19,456 KiB）より小さいのです。コンストラクタ `(saltLength, hashLength, parallelism, memory, iterations)` の四番目の引数が **KiB 単位**である点も覚えておきます。

二つ目、既定の `PasswordEncoderFactories.createDelegatingPasswordEncoder()` のマッピングでは、`argon2` は古い `defaultsForSpringSecurity_v5_2()`（メモリ `1 << 12` = 4 MiB、3 回）に対応します。`argon2@SpringSecurity_v5_8` が 16 MiB で、エンコードの既定値は依然として `bcrypt` です。ファクトリをそのまま使うと、Argon2 を使っているつもりが実際には 4 MiB の Argon2 だったり、bcrypt でエンコードされていたりする事故が起きます。

さらに Javadoc が警告しているように、Spring Security の Argon2 実装は **Bouncy Castle** ベースで、攻撃者が使う並列化・SIMD 最適化を同じようには活かせません。防御側と攻撃側に非対称が生じるので、ローカルでベンチマークしてパラメータを決める必要があります。

```java
@Bean
PasswordEncoder passwordEncoder() {
    // OWASP 最小構成: 19 MiB, t=2, p=1
    // コンストラクタ順: saltLength, hashLength, parallelism, memory(KiB), iterations
    PasswordEncoder argon2 = new Argon2PasswordEncoder(16, 32, 1, 19_456, 2);

    Map<String, PasswordEncoder> encoders = Map.of(
        "argon2", argon2,
        "bcrypt", new BCryptPasswordEncoder(12),
        "pbkdf2@SpringSecurity_v5_8", new Pbkdf2PasswordEncoder(
            "", 16, 600_000,
            Pbkdf2PasswordEncoder.SecretKeyFactoryAlgorithm.PBKDF2WithHmacSHA256)
    );
    // 新規ハッシュは argon2、既存の {bcrypt}・{pbkdf2@...} はそれぞれのエンコーダで検証
    return new DelegatingPasswordEncoder("argon2", encoders);
}
```

`DelegatingPasswordEncoder` はハッシュの先頭に `{argon2}` や `{bcrypt}` のような `{id}` を付けてアルゴリズムを選びます。保存されたハッシュにはパラメータ（`$argon2id$v=19$m=19456,t=2,p=1$...`）も入っているので、後からパラメータを上げても既存ハッシュを検証できます。`{id}` のないレガシーなハッシュはマッピングが見つからず `IllegalArgumentException` になるため、デプロイ前に SQL で接頭辞を付けるか、`setDefaultPasswordEncoderForMatches()` で既定のマッチャーを指定します。

```sql
-- 接頭辞のない古い bcrypt ハッシュに {bcrypt} を付け、DelegatingPasswordEncoder で読めるようにする
UPDATE users
SET password_hash = '{bcrypt}' || password_hash
WHERE left(password_hash, 1) <> '{';
```

パラメータを上げた後は、ログイン成功時に自動で再ハッシュします。`upgradeEncoding()` は保存済みハッシュが現在のエンコーダ設定より弱ければ `true` を返します。

```java
public boolean login(String rawPassword, User user) {
    if (!passwordEncoder.matches(rawPassword, user.passwordHash())) {
        return false;
    }
    if (passwordEncoder.upgradeEncoding(user.passwordHash())) {
        userRepository.updatePasswordHash(user.id(), passwordEncoder.encode(rawPassword));
    }
    return true;
}
```

```mermaid
sequenceDiagram
  participant C as クライアント
  participant A as ログイン API
  participant S as 同時検証の制限
  participant P as PasswordEncoder
  participant DB as users
  C->>A: メールとパスワード
  A->>S: セマフォ acquire
  S->>P: matches(raw, stored)
  P-->>S: 一致結果
  S-->>A: release
  A->>P: upgradeEncoding(stored)
  P-->>A: true または false
  alt パラメータが低い
    A->>P: encode(raw)
    A->>DB: 新しいハッシュを保存
  end
  A-->>C: セッションクッキーを発行
```

### 2.4 Pepper とパスワードレス認証への移行

Pepper を使うなら**後処理（post-hashing）**が単純です。Argon2id で作ったハッシュ文字列を、KMS HMAC キーや Secrets Manager の秘密で HMAC-SHA-256 してもう一度包んで保存し、検証時に同じ計算を繰り返します。パスワードの原文は必要なく、DB には HMAC の結果だけが残ります。ただし pepper が漏えいすれば全員のパスワード再設定が必要で、DB と同じ場所に置けば意味がありません。再起動なしで秘密を読み直す方法は [Spring AWS Secrets Manager を再起動なしで再読み込みする](/ja/posts/spring-aws-secrets-manager-reload/) を参照してください。

長期的には、パスワード自体をなくす [Passkeys と WebAuthn の実務設計](/ja/posts/passkeys-webauthn-spring-security-design/) へ移るのが最も強い解です。ただし移行期間はパスワードハッシュの設計がそのまま必要で、[OAuth 2.0・OIDC・PKCE・BFF の実務設計](/ja/posts/oauth2-oidc-pkce-bff-design/) や [JWT と Refresh Token Rotation の実務設計](/ja/posts/jwt-refresh-token-design/) と認証全体のトークン・セッション設計も揃える必要があります。

## 3. Envelope Encryption — AES-256-GCM と KMS

### 3.1 鍵の二層：DEK と KEK

Envelope Encryption は、データを直接暗号化する **DEK（Data Encryption Key）**と、DEK を包む **KEK（Key Encryption Key）**を分けます。

- **KEK**：AWS KMS のカスタマー管理キー（対称暗号）。鍵素材は FIPS 140-3 Level 3 の HSM の中にあり、暗号化されないまま KMS の外へ出ません。
- **DEK**：256 ビットのランダム鍵。行ごと（またはテナント・主体ごと）に新しく作り、ローカルの `SecureRandom` で生成するか KMS `GenerateDataKey` で受け取ります。データは DEK で AES-256-GCM 暗号化し、DEK は KMS `Encrypt` で包んで（`wrapped DEK`）データと一緒に保存します。
- **なぜ二層か**：KMS `Encrypt` が受け取れる平文は 4 KB までで、行ごとに KMS を呼ぶとコストとクォータを消費します。DEK を使えば KMS 呼び出しはラップ・アンラップだけで済み、データはローカルで速く暗号化できます。KMS キーが漏えいしない限り、DB には `wrapped DEK` と暗号文しか残りません。

鍵の分離も守ります。KEK・DEK・Blind Index 用の HMAC キーはそれぞれ別の鍵にします。一つの鍵が露出しても、ほかの保護が崩れないようにするためです。

### 3.2 AES-256-GCM：nonce、タグ、AAD

AES-256-GCM は機密性と完全性を同時に提供する AEAD モードです。実装で守るべき規則は三つです。

- **96 ビット（12 バイト）のランダム nonce**：NIST SP 800-38D は 96 ビット IV を推奨します。同じ鍵で同じ nonce を二度使うと、機密性も認証も壊れ得ます。ランダムな 96 ビット nonce を使う場合、NIST SP 800-38D §8.3 は鍵あたりの総呼び出し回数を **2^32 回以下**に制限します。行ごとに DEK を新しく作れば、一つの鍵が暗号化する回数は数回程度なので余裕は大きいです。決定的な構成（固定フィールド＋カウンタ）ならこの上限自体が消えます。
- **128 ビット認証タグ**：Java では `GCMParameterSpec(128, nonce)` で指定します。タグが合わなければ `AEADBadTagException` が投げられ、復号結果を返してはいけません。
- **AAD（Associated Data）**：暗号化はされませんが、認証タグの計算に含まれます。`table + column + row_id + tenant_id` を束ねれば、攻撃者が別の行の暗号文をコピーして入れてもタグが合わず復号に失敗します。

KMS 側にも別のバインディングがあります。KMS `Encrypt`・`Decrypt` の **EncryptionContext** は KMS が完全性を検査するキー・値の組で、暗号文を作ったときと復号するときに同じ値でなければなりません。秘密ではなく CloudTrail のログに残るので、テナント ID や用途（`purpose=profile-dek`）のように監査に役立つ値を入れます。AES-GCM の AAD が行・カラム単位を、KMS EncryptionContext がテナント・用途単位を束ねる二重防御です。

### 3.3 PostgreSQL スキーマ

カラムごとに暗号文と nonce を置き、行ごとに DEK を一つラップして保存する最小スキーマです。

```sql
CREATE TABLE customer_profiles (
  id                uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id         uuid NOT NULL,

  -- 完全一致検索用の Blind Index（正規化後の HMAC-SHA-256、16 バイトに切り詰め）
  email_bidx        bytea NOT NULL,
  phone_bidx        bytea,

  -- カラムごとの AES-256-GCM 暗号文 + 96 ビット nonce
  name_ct           bytea NOT NULL,
  name_nonce        bytea NOT NULL CHECK (octet_length(name_nonce) = 12),
  phone_ct          bytea,
  phone_nonce       bytea CHECK (phone_nonce IS NULL OR octet_length(phone_nonce) = 12),

  -- 行 DEK を KEK で包んだ値と鍵の識別子
  wrapped_dek       bytea NOT NULL,
  kek_key_id        text NOT NULL,
  key_version       smallint NOT NULL DEFAULT 1,
  blind_key_version smallint NOT NULL DEFAULT 1,

  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX customer_profiles_email_bidx_idx
  ON customer_profiles (tenant_id, email_bidx);

CREATE INDEX customer_profiles_phone_bidx_idx
  ON customer_profiles (tenant_id, phone_bidx)
  WHERE phone_bidx IS NOT NULL;
```

- `uuidv7()` は PostgreSQL 18 の組み込み関数です。古いバージョンやアプリケーション側で ID を作る場合は [分散 ID 生成の実務設計](/ja/posts/distributed-id-uuidv7-tsid-snowflake-design/) の UUIDv7 実装を使います。**行 ID は AAD に入るので、暗号化の前に ID を確定する必要があります。**
- `kek_key_id` と `key_version` は、後の再ラップ・再暗号化バッチがどこまで進んだかを判断する基準になります。
- `email_bidx` にユニークインデックスは貼りません。切り詰めた Blind Index は衝突し得て、衝突した二人のユーザーが別々の正常な値を持つ可能性があるからです。検索後に復号・再検証で絞り込みます。
- テーブルが大きくなる場合は [PostgreSQL パーティショニングとデータ保持の実務設計](/ja/posts/postgresql-partitioning-retention-design/) のように保持期間ごとのパーティションと一緒に設計し、カラムの追加・切り替えは [無停止スキーママイグレーションの実務設計](/ja/posts/zero-downtime-schema-migration/) の Expand-Contract 手順に従います。

### 3.4 Java 実装 — AES-GCM 暗号化と KMS ラップ

```java
public final class ProfileCrypto {
    private static final int NONCE_BYTES = 12;
    private static final int TAG_BITS = 128;

    private final SecureRandom random = new SecureRandom();
    private final KmsClient kms;
    private final String kekId;

    public record Sealed(byte[] ciphertext, byte[] nonce, byte[] wrappedDek) {}

    public Sealed seal(String table, String column, UUID rowId, UUID tenantId, byte[] plaintext) {
        byte[] dek = new byte[32];
        random.nextBytes(dek);
        try {
            byte[] nonce = new byte[NONCE_BYTES];
            random.nextBytes(nonce);

            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(dek, "AES"),
                        new GCMParameterSpec(TAG_BITS, nonce));
            cipher.updateAAD(aad(table, column, rowId, tenantId));
            byte[] ct = cipher.doFinal(plaintext);

            EncryptRequest wrap = EncryptRequest.builder()
                .keyId(kekId)
                .plaintext(SdkBytes.fromByteArray(dek))
                .encryptionContext(Map.of(
                    "purpose", "profile-dek",
                    "tenant", tenantId.toString()))
                .build();
            byte[] wrapped = kms.encrypt(wrap).ciphertextBlob().asByteArray();
            return new Sealed(ct, nonce, wrapped);
        } finally {
            Arrays.fill(dek, (byte) 0);
        }
    }

    public byte[] open(String table, String column, UUID rowId, UUID tenantId,
                       byte[] ciphertext, byte[] nonce, byte[] wrappedDek)
            throws GeneralSecurityException {
        DecryptRequest unwrap = DecryptRequest.builder()
            .ciphertextBlob(SdkBytes.fromByteArray(wrappedDek))
            .encryptionContext(Map.of(
                "purpose", "profile-dek",
                "tenant", tenantId.toString()))
            .build();
        byte[] dek = kms.decrypt(unwrap).plaintext().asByteArray();
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(dek, "AES"),
                        new GCMParameterSpec(TAG_BITS, nonce));
            cipher.updateAAD(aad(table, column, rowId, tenantId));
            return cipher.doFinal(ciphertext);
        } finally {
            Arrays.fill(dek, (byte) 0);
        }
    }

    private static byte[] aad(String table, String column, UUID rowId, UUID tenantId) {
        return ("v1|" + table + "|" + column + "|" + rowId + "|" + tenantId)
                .getBytes(StandardCharsets.UTF_8);
    }
}
```

- AAD の先頭の `v1|` は AAD スキーマのバージョンです。後で束ねる項目を変えるときはバージョンを上げ、既存行と新しい行を区別します。
- `finally` で DEK のバイト配列を 0 で埋めます。JVM 内のコピーまで消せるわけではありませんが、参照を長く持たないための基本の作法です。
- KMS `Encrypt` の代わりに `GenerateDataKey` で DEK の平文と暗号文を一度に受け取る選択肢もあります。どちらでも `EncryptionContext` はラップとアンラップで同じ値を渡します。

```mermaid
flowchart TB
  K["KMS KEK<br/>HSM の外へ出ない"] --> W["KMS Encrypt<br/>EncryptionContext で束縛"]
  P["平文<br/>氏名 · 電話番号"] --> G["AES-256-GCM<br/>DEK · 96 ビット nonce · AAD"]
  DEK["DEK 生成<br/>256 ビット · 行ごと"] --> G
  DEK --> W
  G --> CT["暗号文 + 128 ビットタグ"]
  W --> WDEK["wrapped DEK"]
  CT --> DB[("customer_profiles<br/>暗号文 · nonce<br/>wrapped DEK")]
  WDEK --> DB
  DB --> U["KMS Decrypt<br/>同じ EncryptionContext"]
  K --> U
  U --> D2["DEK を取り出す"]
  D2 --> O["AES-GCM 復号<br/>AAD 不一致なら失敗"]
  O --> P2["平文"]
```

### 3.5 暗号文の入れ替え（ciphertext swapping）と AAD

AAD がなければ、DB への書き込み権限を持つ攻撃者（あるいはバグのあるバッチ処理）が、**別の行の暗号文と nonce をそのまま持ってくる**ことができます。攻撃者アカウントの行に被害者の `phone_ct` と `phone_nonce` をコピーすれば、サーバーは正常に復号し、被害者の電話番号を表示してしまいます。暗号化自体は正しかったのに、アクセス制御が崩れたのです。

AAD に `table|column|row_id|tenant_id` を束ねれば、そのコピーは認証タグが合わず `AEADBadTagException` で拒否されます。`wrapped_dek` まで一緒にコピーしても、KMS EncryptionContext の `tenant` が違えば KMS `Decrypt` が失敗します。「暗号文は本物だが別の場所に置かれた」場合を止めるには、両方の層が必要です。

また、`encryptionContext` や AAD に平文の個人情報を入れません。EncryptionContext は CloudTrail にそのまま記録されます。ログや例外メッセージにも復号値や DEK を残しません。

## 4. KMS キーローテーション — 自動ローテーションは再暗号化ではない

### 4.1 AWS KMS 自動ローテーションの実際

AWS KMS の文書は自動ローテーションの範囲を明確に定めています。

- **既定の期間は 365 日**で、カスタマー管理キーでは `RotationPeriodInDays` に **90〜2,560 日**を指定できます。条件キー `kms:RotationPeriodInDays` で許容範囲を制限できます。
- 自動ローテーションは**対称暗号のカスタマー管理キーのうち、鍵素材を AWS KMS が生成したもの（`AWS_KMS` origin）**にだけ対応します。非対称キー、HMAC キー、インポートした鍵素材（`EXTERNAL` origin）、カスタムキーストアのキーは対象外で、新しいキーを作る手動ローテーションになります。オンデマンドローテーションは `AWS_KMS` に加えて `EXTERNAL` origin の対称キーにも対応します。
- ローテーションしてもキー ID・ARN・ポリシー・権限は変わりません。KMS は以前の鍵素材を保持し、復号時には**暗号文を作った素材を自動的に選んで**復号します。アプリケーションのコードを変える必要はありません。
- しかし文書の核心はこの一文です。**"Key rotation has no effect on the data that the KMS key protects. It does not rotate the data keys that the KMS key generated or re-encrypt any data protected by the KMS key."** 自動ローテーションは KMS キーが生成した DEK も、その DEK で暗号化したデータも触らず、**漏えいしたデータキーの被害を減らすこともありません**。

| 作業 | 変わるもの | KMS 呼び出し | コスト | いつ |
|---|---|---|---|---|
| 同じ KMS キーの自動ローテーション | KEK の鍵素材だけ（キー ID はそのまま） | なし | ローテーション月額（1〜2 回目まで課金） | 定例の規程・ベストプラクティス |
| 新しい KEK キーへ再ラップ | `wrapped_dek`、`kek_key_id` | 行ごとに `ReEncrypt` | O(行数) | キー交換・漏えい疑い・リージョン/アカウント移行 |
| 全体再暗号化 | DEK、nonce、暗号文、バージョン | 行ごとにラップ | O(行数)、バッチ負荷 | DEK 露出の疑い・ポリシー変更・crypto-shredding |

### 4.2 二つのローテーション作業を分ける

**① KEK ローテーションと DEK の再ラップ**。同じ KMS キーの自動ローテーションは KMS が透過的に処理するので、再ラップするものはありません。一方、新しい KMS キーへ移るとき（手動のキー交換、アカウント・リージョン移行、キー漏えいの疑い）や EncryptionContext を変えるときは、保存済みの `wrapped_dek` を新しい KEK で包み直す必要があります。データを復号して再暗号化する必要はありません。KMS `ReEncrypt` がソースキーでの復号と移行先キーでの暗号化を KMS の中で一度に処理するので、**平文の DEK がアプリケーションに出てきません**。`kms:ReEncryptFrom` と `kms:ReEncryptTo` の権限が必要で、移行先の EncryptionContext を新しく指定できます。

**② 全体再暗号化（full re-encryption）**。KEK ではなく **DEK 自体が露出した可能性**があるとき、DEK の寿命をポリシー上短く保つとき、AAD スキーマやテナントのキー構造を変えるときは、データを新しい DEK と nonce で暗号化し直す必要があります。行ごとに暗号文を作り直すバッチで、冪等かつ再開可能に実装します。

読むたびに再暗号化する**遅延（読み取り時）移行**は魅力的ですが注意が必要です。リードレプリカで実行されるとほかのレプリカに反映されず、一度も読まれないコールドデータは永遠に移行されず、読み取り経路に書き込み負荷とロック競合が乗ります。移行は別のバッチジョブで回し、進捗と検証クエリで確認するのが安全です。[Event Sourcing と CQRS の実務設計](/ja/posts/event-sourcing-cqrs-production-design/) で crypto-shredding と主体ごとの鍵を扱ったように、削除要求への対応が目的なら、主体ごとの DEK を置いてラップ済み DEK を破棄する方法のほうが再暗号化より単純なことが多いです。

### 4.3 再ラップ・再暗号化の手順と SQL

再ラップはキーセット（カーソル）のページに分けて処理し、各行を **CAS（compare-and-swap）**で更新します。途中で落ちたり二重に走ったりしても、同じ行を二度更新しません。

```sql
-- まだ新しい KEK へ移していない行をキーセット順に読む
SELECT id, tenant_id, wrapped_dek, kek_key_id
FROM customer_profiles
WHERE kek_key_id = :old_kek_id
  AND id > :last_id
ORDER BY id
LIMIT 500;

-- ReEncrypt の結果を条件付きで反映する
UPDATE customer_profiles
SET wrapped_dek = :new_wrapped_dek,
    kek_key_id  = :new_kek_id,
    updated_at  = now()
WHERE id = :id
  AND kek_key_id = :old_kek_id;
```

```java
ReEncryptResponse res = kms.reEncrypt(ReEncryptRequest.builder()
    .ciphertextBlob(SdkBytes.fromByteArray(wrappedDek))
    .sourceKeyId(oldKekArn)
    .sourceEncryptionContext(Map.of("purpose", "profile-dek", "tenant", tenantId.toString()))
    .destinationKeyId(newKekArn)
    .destinationEncryptionContext(Map.of("purpose", "profile-dek", "tenant", tenantId.toString()))
    .build());
byte[] newWrappedDek = res.ciphertextBlob().asByteArray();
```

全体再暗号化では、`WHERE key_version < :target_version` の行を同じキーセット方式で読み、古い DEK で復号し、新しい DEK と nonce で暗号化し、`WHERE id = :id AND key_version = :old_version` の条件で更新します。最後に処理した `id` をチェックポイントとして残し、変換済み行数・失敗数・残り行数をメトリクスで見ます。新しい AAD バージョンへ移す場合は、一行のすべての暗号化カラムを同じバージョンでまとめて移します。

古いキーの廃棄は急ぎません。古い `wrapped_dek` がすべて消えたか、バックアップ・スナップショット・PITR の保持期間が過ぎたかを確認してから KMS キーの削除を予約します。KMS キーの削除待機期間は 7〜30 日（既定 30 日）で、削除するとそのキーで包んだ DEK は二度と復号できません。

### 4.4 データキーキャッシュ — AWS Encryption SDK Caching CMM

行ごとに KMS を呼ぶと、コストと 1 秒あたりのリクエスト上限が負担になります。AWS Encryption SDK の **Caching CMM** はデータキーをローカルキャッシュに置いて再利用しますが、しきい値を必ず設定します。

- **最大経過時間（maxAge）**：必須入力で既定値はありません。短くしてキーローテーションやポリシー変更を反映します。
- **最大メッセージ数（maxMessages）**：1〜2^32、既定値 2^32。
- **最大バイト数（maxBytes）**：0〜2^63−1、既定値 2^63−1。

キャッシュしたキーは呼び出しごとにしきい値を検査し、一つでも超えたらその項目を捨てて新しいキーを受け取ります。文書は「コスト・性能目標を満たす最小限だけキャッシュせよ」と勧めています。サイズの分からないストリームデータはキャッシュしないほうが安全で、Java SDK 3.x の Caching CMM はレガシーなマスターキープロバイダー・インターフェースでしか動きません。最新のキーリングを使うなら **AWS KMS Hierarchical keyring** などの代替を検討します。

```mermaid
flowchart TB
  R["ローテーションが必要"] --> Q{"どのローテーション?"}
  Q -->|"同じ KMS キー<br/>自動ローテーション"| A1["KMS が鍵素材だけ交換<br/>既存 wrapped DEK はそのまま<br/>追加作業なし"]
  Q -->|"新しい KEK キーへ移行"| A2["ReEncrypt で<br/>wrapped DEK を包み直す<br/>O(行数)"]
  A2 --> Q2{"データも<br/>再暗号化する?"}
  Q2 -->|"いいえ"| DONE["完了<br/>古いキーは保管"]
  Q2 -->|"はい · DEK 露出の疑い"| A3["新しい DEK でバッチ再暗号化<br/>キーセット · CAS · 再開可能"]
  A3 --> DONE2["検証後に古いキーを廃棄<br/>バックアップ保持期間を確認"]
```

## 5. Blind Index — 暗号化した値で完全一致検索する

### 5.1 単純なハッシュをインデックスにしてはいけない理由

電話番号・メールアドレス・住民登録番号のように値の空間が狭い項目は、**鍵なしハッシュ（SHA-256 など）でインデックスを作ると数分で総当たりから原文が分かります**。韓国の携帯番号は 010 の後ろが 8 桁程度で、よくあるメールドメインを知っていれば探索空間はさらに狭まります。ソルトを付けると同じ値でも別のハッシュになり、検索インデックスには使えません。

答えは**別の鍵で計算する決定的な HMAC-SHA-256** です。鍵がなければ攻撃者は候補を計算できず、同じ入力には常に同じ出力が出るので等値比較（`=`、`IN`）の検索に使えます。

- **鍵は分離します。** Blind Index 用に KMS HMAC キー（`GenerateMac`・`VerifyMac` 専用）を別に作るか、Secrets Manager に置いたアプリケーション秘密を使います。KMS HMAC キーは鍵素材が KMS の外に出ず、メッセージは最大 4,096 バイトで、**自動ローテーションには対応しません**（オンデマンドもなし）。アプリケーション側の鍵は KMS 呼び出しが不要な代わりに露出範囲が広がります。
- **DEK・KEK とは別の鍵を使います。** 一つの鍵が漏えいしても、暗号文とインデックスが同時に崩れないようにします。
- **テナント別の鍵**を使えば、テナントをまたいで同じ値のインデックスを比較できなくなり、相関攻撃を減らせます。

### 5.2 まず正規化する

Blind Index は**正規化した値**に対して計算します。「山田 太郎 」と「山田 太郎」、「010-1234-5678」と「+82 10 1234 5678」、「User@Example.com」と「user@example.com」が別々のインデックスになると検索が失敗します。書き込みと検索が同じ正規化関数を通る必要があり、規則を変えるとインデックス全体を作り直すことになるので、`norm_version` も一緒に保存します。

```java
public static String normalizeEmail(String raw) {
    return Normalizer.normalize(raw.trim(), Normalizer.Form.NFKC)
                     .toLowerCase(Locale.ROOT);
}

public byte[] blindIndex(String hmacKeyId, String normalized) {
    GenerateMacRequest req = GenerateMacRequest.builder()
        .keyId(hmacKeyId)
        .macAlgorithm(MacAlgorithmSpec.HMAC_SHA_256)
        .message(SdkBytes.fromByteArray(normalized.getBytes(StandardCharsets.UTF_8)))
        .build();
    byte[] full = kms.generateMac(req).mac().asByteArray(); // 32 バイト
    return Arrays.copyOf(full, 16);                         // 128 ビットに切り詰め
}
```

- 電話番号はライブラリ（libphonenumber など）で **E.164 形式**に変換してから HMAC します。数字だけ残す自作の正規表現は、国番号や先頭 0 の処理で間違えやすいです。
- 氏名のように表記の揺れが多い値は正規化規則がずれやすいので、Blind Index を貼らず、メールや会員番号など別のキーで探すほうが安全です。

検索はインデックスで候補を絞り、**復号した原文を正規化してもう一度比べます**。

```sql
SELECT id, email_ct, email_nonce, wrapped_dek, kek_key_id, tenant_id
FROM customer_profiles
WHERE tenant_id = :tenant_id
  AND email_bidx = :bidx;
```

### 5.3 切り詰めと頻度分析 — 切り詰めは万能ではない

Blind Index を 16 バイト（128 ビット）に切り詰めると、保存容量とインデックスサイズが減り、偶然の衝突が少し増えて頻度分布がわずかにぼやけます。しかし**切り詰めは頻度分析の根本的な対策ではありません**。DB を丸ごと持つ攻撃者は、インデックス値の出現頻度そのものを見て「一番多いのは 010-0000-0000 だろう」と推測できます。衝突を無理に増やせばノイズは増えますが、精度が落ちて復号・再検証のコストが増える代償があります。

頻度分析を減らす実質的な方法は次のとおりです。

- **テナント別の HMAC キー**：テナントをまたいで同じ値の分布を集められなくします。
- **インデックス対象を最小化**：本当に完全一致でよく引く項目だけを Blind Index にします。
- **暗号文とインデックスのアクセス分離**：インデックスのテーブルと暗号文を分け、権限を分けて、片方だけが漏えいしてもすぐには結び付かないようにします。
- **分布が偏った項目**：電話番号のように分布が固まった項目は、値そのものを保存しないか、トークン化するほうが安全です。

| Blind Index でできること | できないこと |
|---|---|
| `=`・`IN` の完全一致検索 | 範囲（`BETWEEN`）、大小比較、並び替え |
| テナントや複合条件との組み合わせ | `LIKE '010%'` のような前方一致・部分一致 |
| 切り詰めで候補を絞り、復号して再検証 | グループ別の集計・統計の秘匿 |

### 5.4 Blind Index の鍵ローテーションと再構築

Blind Index の鍵を替えると、インデックス全体を計算し直す必要があります。古いインデックスから新しいインデックスは導けず、**復号して正規化した原文から HMAC を計算し直す**必要があります。HMAC キーも KMS の外へ出ません。そこで再暗号化作業と一緒に計画するのがよいです。

1. 新しい HMAC KMS キーを作り、`blind_key_version` を上げます。
2. 新しいカラム（`email_bidx_v2`）を追加し、書き込み経路で両方のカラムに**二重書き込み**します。
3. 既存行をキーセットバッチで読み、復号 → 正規化 → 新しい HMAC → 更新します。
4. 読み取りを新しいカラムに切り替えて検証し、古いカラムと古いキーを整理します。

KMS HMAC キーにも自動ローテーションはないので、この手順を文書化して定期的に回します。平文の復号が必要なので、作業ジョブにだけ復号権限を与え、ログに原文を残さないようにします。

## 6. 運用・障害対応・チェックリスト

### 6.1 権限と可観測性

- **最小権限**：アプリケーションのロールには KEK の `kms:Encrypt`・`kms:Decrypt` と Blind Index キーの `kms:GenerateMac` だけを与えます。`kms:ReEncryptFrom`・`kms:ReEncryptTo` はローテーションジョブのロールだけに与え、`kms:ScheduleKeyDeletion` やポリシー変更は運用者に残します。KMS 条件キー（`kms:EncryptionContext:tenant` など）でテナント単位に制限できます。
- **監査**：CloudTrail の KMS イベント（`Decrypt`・`Encrypt`・`GenerateMac`・`ReEncrypt`）で、誰がいつどのキーに触れたかを追います。EncryptionContext はログに残りますが、平文データや DEK は残しません。
- **可用性**：KMS が応答しないとき、**平文にフォールバックしません**。復号失敗は失敗として返し、DEK をキャッシュするなら寿命を区切ります。KMS のスロットリングはジッター付きリトライとバッチで吸収します。
- **削除と crypto-shredding**：KMS キーの削除は 7〜30 日の待機後に完全削除です。個人情報の削除要求には、ラップ済み DEK を破棄してデータを読めなくする方法がありますが、**バックアップ・スナップショット・PITR に残る `wrapped_dek` と KMS キーの履歴まで**整理する必要があります。[PostgreSQL バックアップ・PITR と災害復旧の実務設計](/ja/posts/postgresql-backup-pitr-dr-design/) と保持方針を合わせます。

### 6.2 障害対応表

| 症状 | まず見るもの | 対応 |
|---|---|---|
| ログイン遅延・CPU 急上昇 | Argon2 の同時検証数、メモリ帯域、レート制限 | セマフォ・制限の強化、パラメータの再ベンチマーク |
| `AEADBadTagException` | AAD の変更（行移動・スキーマ変更）、nonce、キーバージョン | AAD 構成と移行を確認し、復旧手順を点検 |
| KMS `ThrottlingException` | 行ごとのラップ呼び出し、キャッシュやバッチの有無 | Caching CMM・バッチ化、クォータ引き上げ、ジッター再試行 |
| KMS `DisabledException`・`KMSInvalidStateException` | キーの無効化・削除予約 | キーの再有効化・削除キャンセル、バックアップ復旧経路を確認 |
| Blind Index の検索漏れ | 正規化バージョン、キーバージョン、切り詰め衝突 | `norm_version`・`blind_key_version` を確認し、再構築 |
| 古いアカウントでログイン失敗 | `{id}` の接頭辞がない、マッピング漏れ | 接頭辞の移行、`setDefaultPasswordEncoderForMatches()` |
| 再暗号化バッチが停止 | チェックポイント、CAS 衝突、KMS クォータ | 最後の `id` から再開し、残り行数をメトリクスで確認 |

### 6.3 チェックリスト 12 項目

- [ ] パスワードは Argon2id（または scrypt・bcrypt・PBKDF2）だけで保存し、復号可能な暗号化は使わない。
- [ ] Argon2id のパラメータを OWASP の最小値（19 MiB、t=2、p=1 以上）で明示し、Spring Security の既定値（16 MiB）に頼らない。
- [ ] ログインエンドポイントに同時検証の上限（セマフォ・レート制限）、失敗遅延、ロックポリシーがある。
- [ ] `DelegatingPasswordEncoder` のエンコード既定値を把握し、`{id}` のないレガシーハッシュの移行手順がある。
- [ ] `upgradeEncoding()` でログイン成功時に新しいパラメータへ自動で再ハッシュする。
- [ ] 個人情報は AES-256-GCM のエンベロープ暗号化で保存し、nonce は 96 ビットのランダムで、鍵・nonce を再利用しない。
- [ ] AAD に table・column・row_id・tenant_id を束ねて暗号文の入れ替えを防ぎ、KMS EncryptionContext も用途・テナントで束ねる。
- [ ] KEK・DEK・Blind Index 用の HMAC キーをそれぞれ別の鍵に分けた。
- [ ] KMS の自動ローテーションが既存の DEK・データを再暗号化しないことを理解し、KEK の再ラップと全体再暗号化の手順を別々に設計した。
- [ ] ローテーション作業は冪等・再開可能なキーセットバッチと CAS 更新で実装し、進捗と検証クエリを持っている。
- [ ] Blind Index は正規化後に HMAC-SHA-256 で作り、検索結果を復号して再検証し、範囲・並び替え・LIKE 検索には使わない。
- [ ] KMS キーの無効化・削除・権限縮小・バックアップ保持と crypto-shredding が文書化され、復号失敗時に平文へフォールバックしない。

### 6.4 関連記事

- パスワードレス認証への移行：[Passkeys と WebAuthn の実務設計](/ja/posts/passkeys-webauthn-spring-security-design/)
- ログイン・トークン認証の全体設計：[OAuth 2.0・OIDC・PKCE・BFF の実務設計](/ja/posts/oauth2-oidc-pkce-bff-design/) · [JWT と Refresh Token Rotation の実務設計](/ja/posts/jwt-refresh-token-design/)
- 削除要求と crypto-shredding：[Event Sourcing と CQRS の実務設計](/ja/posts/event-sourcing-cqrs-production-design/)
- Pepper・秘密の再読み込み：[Spring AWS Secrets Manager を再起動なしで再読み込みする](/ja/posts/spring-aws-secrets-manager-reload/)
- 識別子・UUIDv7 主キー：[分散 ID 生成の実務設計](/ja/posts/distributed-id-uuidv7-tsid-snowflake-design/)
- スキーマ移行とバックアップ：[無停止スキーママイグレーションの実務設計](/ja/posts/zero-downtime-schema-migration/) · [PostgreSQL バックアップ・PITR と災害復旧の実務設計](/ja/posts/postgresql-backup-pitr-dr-design/)
- ログインのレート制限：[API Rate Limiting の実務設計](/ja/posts/api-rate-limiting-design/)

パスワードハッシュとデータ暗号化は、アルゴリズムではなく**運用ルール**が成否を分けます。OWASP の最小値と RFC 9106 の間のどこに立つかを決め、フレームワークの既定値がその基準より低いことを確認し、AAD で暗号文の居場所を束ね、KMS の自動ローテーションとデータの再暗号化を別の作業として扱い、Blind Index は完全一致専用に使う — そうすれば、DB が漏えいしてもパスワードと個人情報を守れる設計になります。
