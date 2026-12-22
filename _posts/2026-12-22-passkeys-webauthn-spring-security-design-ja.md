---
layout: post
title: "Passkeys・WebAuthn Level 3 実践設計 — Spring Security 7、Signals API、アカウント復旧まで"
summary: "WebAuthn Level 3 の Signals API・BE/BS・signCount 方針、Spring Security 7.2.1（spring-security-webauthn）実装の落とし穴、Conditional UI、安全なアカウント復旧まで整理します。"
image: /img/og/passkeys-webauthn-spring-security-design-ja.png
image_alt: "Passkeys・WebAuthn Level 3 実践設計 — Spring Security 7、Signals API、アカウント復旧まで"
category: 開発
lang: ja
ref: passkeys-webauthn-spring-security-design
permalink: /ja/posts/passkeys-webauthn-spring-security-design/
---

<dl class="facts">
  <div><dt>標準</dt><dd>Level 3</dd></div>
  <div><dt>Spring Security</dt><dd>7.2.1</dd></div>
  <div><dt>WebAuthn4J</dt><dd>0.31.11</dd></div>
  <div><dt>複製検知</dt><dd>BE/BS</dd></div>
</dl>

パスキー（Passkey）は、パスワードの代わりに使う **ディスカバラブル（検出可能）な WebAuthn 公開鍵資格情報**です。秘密鍵は認証器（プラットフォーム・セキュリティキー・パスワードマネージャー）の外に出ず、サーバー（RP、依拠当事者）は公開鍵だけを保存します。資格情報は RP ID というドメインに結び付き、署名にはその RP ID のハッシュが入るため、偽サイトに入力しても攻撃者は使い回せません。**2026 年 8 月 25 日**に WebAuthn Level 3 が W3C Recommendation となり、Signals API、`getClientCapabilities()`、Client Hints、Related Origin Requests、BE/BS のバックアップフラグが標準として確定しました。サーバー側も変わりました。Spring Security 7 は WebAuthn 対応を別アーティファクト `spring-security-webauthn` に分離し、7.2.1（2026-12-18）は Spring Boot 4.2.1 と WebAuthn4J 0.31.11.RELEASE を基準に動きます。

「パスキーボタンを付けた」と「本番でパスワードをパスキーに置き換えた」の間には、想像以上に多くの判断があります。同期パスキーとデバイス固定パスキーのどちらを許すか、`signCount` が減ったときにユーザーをロックするか、Spring Security の既定リポジトリがインメモリであることを知っているか、最後のパスキーを失ったユーザーをどの経路で復旧させるか。いずれも実際の障害やアカウント乗っ取りにつながります。この記事は Spring Boot 4.2.1・Spring Security 7.2.1・WebAuthn Level 3 を前提に、その判断をコードと方針として整理します。

1. なぜパスキーか — 同期パスキーとデバイス固定パスキー、脅威モデル、AAL 比較
2. WebAuthn Level 3（2026-08-25）— Signals API、`getClientCapabilities()`、Client Hints、Related Origin Requests
3. BE/BS フラグと `signCount` — 複製検知の方針をどう設計するか
4. Spring Security 7 `spring-security-webauthn` の実装と 3 つの落とし穴
5. Conditional UI、資格情報の管理、安全なアカウント復旧
6. 導入・移行の段階、運用の監査・ログ、デプロイ前チェックリスト

## 1. なぜパスキーか — 同期パスキーとデバイス固定パスキー

### 1.1 公開鍵認証がなくすもの、残すもの

パスワード・OTP・プッシュ承認は、いずれも **共有秘密（shared secret）** に頼ります。サーバーへ送るか、ユーザーが読んで入力するかの違いです。フィッシングサイトはその秘密を受け取って本物のサービスへ中継でき、OTP はリアルタイムの adversary-in-the-middle 中継に弱いです。NIST SP 800-63B-4 §3.2.5 は、認証器の出力をユーザーが手で入力する OTP・アウトオブバンド方式には **フィッシング耐性がない** と明記しています。

パスキーでは、署名対象が `authenticatorData`（RP ID のハッシュを含む）と `clientDataJSON` のハッシュ（origin と challenge を含む）の連結です。攻撃者は別ドメインで得た署名を使い回せません。サーバーは保存した公開鍵で署名を検証し、challenge がそのセッション用に発行した値か、origin が許可リストに載っているか、RP ID ハッシュが期待値かどうかを確かめます。この組み合わせが **フィッシング耐性・リプレイ耐性・検証者名のバインディング** を作ります。

ただし、パスキーがアカウントの安全性をすべて解決するわけではありません。OWASP の Passkey Security Cheat Sheet が最初に挙げる限界は次のとおりです。

- すでに奪われた **ログインセッション** に攻撃者が自分のパスキーを追加することは防げません。
- **復旧経路** が弱いと、パスキー認証を迂回されます。
- サーバーが資格情報レコードを別のアカウントに誤って結び付けると、そのままアカウント乗っ取りです。
- ログイン後の認可・セッション管理・アプリケーションの脆弱性は別問題です。

ですからログイン直後にセッションをローテーションし（短命のアクセストークンとローテーションするリフレッシュトークンの設計は [JWT 認証と Refresh Token Rotation の実践設計](/ja/posts/jwt-refresh-token-design/) を参照）、パスキーの追加・削除のような機微な変更は最近の再認証と権限設計（[権限設計（RBAC・ABAC・ReBAC）の実践](/ja/posts/authorization-rbac-abac-rebac-design/)）で縛ります。

### 1.2 同期パスキー（BE=1）とデバイス固定パスキー（BE=0）

WebAuthn は認証器がバックアップを許すかどうかで資格情報を分けます。認証器データの **BE（Backup Eligibility）** フラグが 1 なら、複数デバイスへ複製・同期できる **マルチデバイス資格情報**（iCloud キーチェーン、Google パスワードマネージャー、1Password などの同期パスキー）です。0 なら秘密鍵がその認証器から出ない **シングルデバイス資格情報**（YubiKey などのセキュリティキー、TPM やセキュアチップに結び付いた Windows Hello・Android の端末固定パスキー）です。

両者のセキュリティ特性は異なります。

| 項目 | 同期パスキー（BE=1） | デバイス固定パスキー（BE=0） |
|---|---|---|
| 秘密鍵の場所 | 資格情報プロバイダーの同期ストアと端末 | 認証器の内部（セキュアエレメント・セキュリティキー） |
| 利便性 | 端末を失っても別端末ですぐログイン | 認証器を失うとその資格情報は終わり。予備が必要 |
| 主な脅威 | プロバイダーのアカウント乗っ取り、端末ロック解除の回避、同期ストアの侵害 | 端末・キーの紛失、物理盗難後の PIN 総当たり |
| `signCount` | 0 または単調でないことがある | たいてい単調増加 |
| `backupState`（BS） | バックアップ設定により 0↔1 へ変化 | 常に 0 |
| NIST AAL3 | **使用不可**（エクスポートできない鍵が要件） | ハードウェア保護 + UV + フィッシング耐性なら可 |

公開向けサービスが同期パスキーを禁止する理由はほとんどありません。端末を失ったユーザーが別端末でログインできることは、**復旧経路を弱くしない** ための最善策です。一方、金融・公共・内部管理者のように高い保証水準（AAL3）が要る経路では、デバイス固定パスキー、ハードウェア attestation、UV 必須を求めるべきです。OWASP も、同期パスキーで満たせる保証水準には限りがあると明記しています。

### 1.3 保証水準（AAL）の比較と選択基準

| 保証水準 | NIST SP 800-63B-4 の要件 | パスキーで満たす方法 |
|---|---|---|
| AAL1 | 単一要素 | パスキー単体（UP のみ）でも可。パスワードよりはましだが MFA ではない |
| AAL2 | 多要素。同期可能な認証器を許可 | パスキー + UV（生体認証・PIN）を要求し、複数の認証器と復旧コードを登録 |
| AAL3 | エクスポートできない鍵のハードウェア保護、フィッシング耐性、認証意図 | BE=0 のデバイス固定鍵 + UV 必須。同期パスキーは AAL3 不可 |

```mermaid
flowchart TD
  A["アカウントの保証水準と復旧方針を決める"] --> B{"AAL3 のような<br/>ハードウェア保証が必要か"}
  B -->|"はい"| C["デバイス固定パスキーのみ許可<br/>BE=0、UV 必須<br/>セキュリティキー・TPM"]
  B -->|"いいえ"| D["同期パスキーを許可<br/>BE=1、iCloud・Google パスワードマネージャー"]
  C --> E["予備キーを 2 本以上登録<br/>attestation と<br/>ベンダー方針を確認"]
  D --> F["複数端末・提供元を奨励<br/>復旧コードと<br/>複数パスキーを必須に"]
  E --> G["signCount・BS は参考シグナルのみ<br/>復旧もログインと同じ強度に"]
  F --> G
```

判断の軸は 3 つです。第 1 に、そのアカウントが奪われたときの被害の大きさ（AAL の要件）。第 2 に、ユーザーが何を失い得るか（端末の紛失・プロバイダーのアカウント乗っ取り）。第 3 に、失ったときどの経路で戻れるか（復旧）。第 1 だけを満たして残りを飛ばすと、強いパスキーを付けながら弱いメール復旧リンクでアカウントが奪われます。

### 1.4 導入前に決める RP ID と origin

パスキー設計で最初に決めるべき、最も戻しにくい判断が **RP ID** です。`example.com` で登録したパスキーは `app.example.com` のようなサブドメインでも使えますが、その逆はできません。OWASP は、意図しないサブドメインと資格情報を共有しないよう、**意図したアプリケーションをすべて覆う最も狭く安定したドメイン** を使うよう勧めています。RP ID の範囲内の一つの origin が侵害されると、その範囲全体が影響を受けるからです。

- サーバーは登録と認証で **同じ期待 RP ID** を使い、origin はスキーム・ホスト・ポートを含む **完全一致の文字列許可リスト** で検証します。リクエストヘッダー（`Host` や加工した `Origin`）から期待 origin を作ってはいけません。
- ネイティブアプリの origin はプラットフォームごとに異なります。Apple は `https://<RP ID>` の形、Android は `android:apk-key-hash:<ハッシュ>` の形で、どちらも `/.well-known/assetlinks.json`（Android）と `/.well-known/apple-app-site-association` の `webcredentials`（Apple）でアプリとドメインの関連を確認します。これらのファイルも origin 許可リストと同じ変更管理の対象にします。
- HTTPS は必須です（WebAuthn はセキュアコンテキストでのみ動きます）。証明書の更新・ドメインのローテーションは [TLS 1.3・mTLS と cert-manager の実践設計](/ja/posts/tls-mtls-cert-manager-production-design/) の自動化パターンに従います。

## 2. WebAuthn Level 3 — W3C Recommendation（2026-08-25）の主な変更

### 2.1 Level 2 から Level 3 へ

WebAuthn Level 3 は 2026 年 8 月 25 日に W3C Recommendation になり、2026 年 5 月 26 日の Candidate Recommendation Snapshot 以降に実質的な変更はありません。前の版は 2021 年 4 月 8 日 Recommendation の Level 2 です。Level 3 が加えた主な機能は次のとおりです。

- **JSON シリアライズメソッド**: `credential.toJSON()`、`PublicKeyCredential.parseCreationOptionsFromJSON()`、`parseRequestOptionsFromJSON()`。サーバーの JSON をほぼそのまま WebAuthn API に渡せるので、base64url 変換のコードが減ります。
- **条件付き仲介（conditional mediation）**: 認証（`get`）と登録（`create`）の両方で、ユーザー名入力欄のオートコンプリートにパスキーを出せます（5 章）。
- **`getClientCapabilities()`**: クライアントがどの機能に対応するかを RP が先に尋ねられます。
- **Signals API**: サーバーが認証器のローカル一覧から消えた資格情報や変わったユーザー名を合わせ込めます。
- **`PublicKeyCredentialHint`**: `security-key`、`client-device`、`hybrid` のヒント。
- **Related Origin Requests**: 1 つの RP ID に複数ドメインの origin を結び付ける `/.well-known/webauthn`。
- **BE/BS フラグ**: バックアップ可否と現在のバックアップ状態が仕様として確定しました（3 章）。
- **`topOrigin`**、`hybrid` トランスポート、Attestation Formats、PRF 拡張など。

注意すべきは Level 3 の非推奨化です。登録オプションの `publicKey.rp.name`、`publicKey.user.name`、`publicKey.user.displayName` は deprecated となり、`tokenBinding` は予約されました。`pubKeyCredParams` に `-9`（ESP256）、`-51`（ESP384）、`-52`（ESP512）、`-19`（Ed25519）を使わないよう勧める記述も加わりました。

### 2.2 Signals API — サーバーと認証器の資格情報状態を合わせる

ユーザーがサービス画面でパスキーを削除しても、認証器（ブラウザー・OS・パスワードマネージャー）のローカル一覧にはその資格情報が残ります。次のログインで削除したパスキーを選ぶとサーバーは未知の資格情報として拒否し、ユーザーは「なぜ通らないのか」を繰り返します。逆にメールアドレスを変えても、認証器のオートコンプリートには古い名前が出ます。Signals API は、このずれをサーバーが認証器へ伝える 3 つのメソッドです。

| メソッド | 呼ぶタイミング | 入力 | プライバシー |
|---|---|---|---|
| `signalUnknownCredential` | ログイン失敗: サーバーが資格情報を知らないとき | `{ rpId, credentialId }` | 未認証コンテキストから呼べる。一覧や user handle を渡さないのでアカウント列挙を招かない |
| `signalAllAcceptedCredentials` | 認証済みセッションで資格情報を削除・変更した後 | `{ rpId, userId, allAcceptedCredentialIds }` | 一覧全体を渡すので **認証済みの状態のみ**。仕様は認証済みならこのメソッドを `signalUnknownCredential` より優先せよと勧める |
| `signalCurrentUserDetails` | 認証済みセッションで名前・表示名を変えた後 | `{ rpId, userId, name, displayName }` | 認証済み専用。認証器の `otherUI` を更新 |

3 つとも `Promise<undefined>` を返します。認証器が実際に一覧を書き換えたかどうかは返さず、base64url デコード失敗や RP ID 検証失敗のような入力エラーだけが reject されます。つまり fire-and-forget で呼び、失敗してもユーザーの流れを止めません。何より **サーバー側の失効が先** です。Signals は認証器のローカル状態を合わせる補助で、サーバーの資格情報無効化の代わりにはなりません。

```js
async function hasCapability(key) {
  if (typeof PublicKeyCredential.getClientCapabilities !== "function") return false;
  const caps = await PublicKeyCredential.getClientCapabilities();
  return caps[key] === true;
}

// ログインが拒否された直後: サーバーが知らない資格情報だと伝える
async function signalUnknownCredential(credentialId) {
  if (!(await hasCapability("signalUnknownCredential"))) return;
  await PublicKeyCredential.signalUnknownCredential({
    rpId: "example.com",
    credentialId, // base64url
  });
}

// 認証済みの資格情報管理画面でパスキーを削除した後: 残りの一覧全体を送る
async function syncAcceptedCredentials(userId, remainingCredentialIds) {
  if (!(await hasCapability("signalAllAcceptedCredentials"))) return;
  await PublicKeyCredential.signalAllAcceptedCredentials({
    rpId: "example.com",
    userId, // base64url user handle
    allAcceptedCredentialIds: remainingCredentialIds,
  });
}

// 名前変更の後
async function syncUserDetails(userId, name, displayName) {
  if (!(await hasCapability("signalCurrentUserDetails"))) return;
  await PublicKeyCredential.signalCurrentUserDetails({
    rpId: "example.com",
    userId,
    name,
    displayName,
  });
}
```

```mermaid
sequenceDiagram
  participant B as ブラウザー
  participant RP as 依拠当事者サーバー
  participant A as 認証器
  B->>RP: パスキーでログインを試す
  RP-->>B: 未知の credentialId として拒否
  Note over B,RP: 未認証でも signalUnknownCredential を呼べる
  B->>A: signalUnknownCredential rpId credentialId
  A-->>A: ローカル一覧からそのパスキーを隠す
  Note over B,A: 処理できたかどうかは返らない
  B->>RP: ログイン後の資格情報管理画面で削除
  RP-->>B: 残りの資格情報一覧全体
  B->>A: signalAllAcceptedCredentials rpId userId 一覧
  A-->>A: 一覧にない資格情報を削除
  B->>A: signalCurrentUserDetails で名前変更を反映
```

### 2.3 `getClientCapabilities()` — 機能検出と段階的な強化

`PublicKeyCredential.getClientCapabilities()` は引数なしで呼び、機能キーを真偽値にしたレコードを返します。キーは辞書順に並び、**キー自体がなければ「不明」** を意味します（false とは違います）。クライアントは 9 つの `ClientCapability` 値に加えて、実装している拡張ごとに `extension:<拡張 ID>` キーを `true` で入れることが推奨されます。

| 機能キー | true の意味 | UI での使い方 |
|---|---|---|
| `conditionalGet` | 認証の条件付き仲介（オートコンプリートログイン） | `autocomplete="username webauthn"` の欄にパスキーを表示 |
| `conditionalCreate` | 登録の条件付き仲介 | パスワードログイン後にパスキーへの昇格を案内 |
| `hybridTransport` | 携帯電話を使うハイブリッドトランスポート | デスクトップで「携帯電話でログイン」と案内 |
| `passkeyPlatformAuthenticator` | プラットフォーム認証器のパスキー（ローカル・ハイブリッド） | 既定のパスキーログインボタンを出す |
| `userVerifyingPlatformAuthenticator` | UV 可能なプラットフォーム認証器 | 生体認証・PIN のパスキーへ案内 |
| `relatedOrigins` | Related Origin Requests 対応 | マルチドメインの流れを有効化 |
| `signalAllAcceptedCredentials` | Signals API 対応 | 削除後の同期呼び出し |
| `signalCurrentUserDetails` | Signals API 対応 | 名前変更の同期呼び出し |
| `signalUnknownCredential` | Signals API 対応 | ログイン失敗後の整理 |

```js
const caps = (await PublicKeyCredential.getClientCapabilities?.()) ?? {};
if (caps.conditionalGet) {
  startConditionalPasskeyLogin(); // 5.1 節: オートコンプリートにパスキーを出す
} else {
  showPasskeyButton();             // 通常のパスキーログインボタンへフォールバック
}
```

機能検出は「あれば嬉しいもの」を有効にするために使います。パスキーログイン自体の検証は、クライアントが何を報告したかにかかわらずサーバーで同じにします。

### 2.4 Client Hints — `security-key`、`client-device`、`hybrid`

Level 3 は RP がユーザーエージェントに「どの方法で認証するのが自然か」を伝える `hints` 配列を追加しました。値は `security-key`（物理セキュリティキー）、`client-device`（この端末のプラットフォーム認証器）、`hybrid`（携帯電話を使うハイブリッド）の 3 つです。

- ヒントは **要件ではなく**、ユーザーエージェントを縛りません。好ましい順に送り、矛盾する場合は **先頭が勝ちます**。より具体的なヒントを、より一般的なものより前に置きます。
- ヒントは `transports`・`authenticatorAttachment` と矛盾することがあり、矛盾した場合は **ヒントが優先** されます。ディスカバラブル資格情報では `transports` が空になることがあり、ヒントが唯一の表現手段になる場合もあります。
- ヒントを知らない古いブラウザーはこのフィールドを無視します。古いブラウザーでも意図が伝わるよう、`authenticatorSelection.authenticatorAttachment`（`platform`/`cross-platform`）を併記すると安全です。

```js
const publicKey = {
  ...optionsFromServer,
  hints: ["client-device", "hybrid"], // 内蔵認証器 → 携帯電話の順
};
await navigator.credentials.get({ publicKey });
```

基準版の Spring Security 7.2.1 のオプションビルダーには `hints` フィールドがありません。ヒントを使うには、フロントエンドでサーバーが返したオプションオブジェクトに `hints` を足すか、独自のオプションエンドポイントを用意します。

### 2.5 Related Origin Requests — 複数ドメインで同じパスキーを使う

WebAuthn は既定で呼び出し元 origin の effective domain を RP ID にします。`www.example.com` と `login.example.com` で同じパスキーを使うには、以前は親ドメイン（`example.com`）を RP ID にして全サブドメインで共有するしかありませんでした。Level 3 の **Related Origin Requests** は、代わりに RP ID のドメインへ小さな JSON ファイルを置き、他の origin を明示的に並べる手段を用意します。

`https://example.com/.well-known/webauthn`:

```json
{
  "origins": [
    "https://app.example.com",
    "https://login.example.com"
  ]
}
```

- クライアントは `https://<rpId>/.well-known/webauthn` を **資格情報もリファラーも付けず HTTPS で** 取得する必要があり、リダイレクト後のステータスが 200、`Content-Type` が `application/json`、本文が `origins` の文字列配列を持つ JSON オブジェクトでなければなりません。違えば `SecurityError` です。
- クライアントの方針により、登録可能ドメインラベルの数（`maxLabels`）に上限があります。Related Origin Requests に対応しないクライアントでは、呼び出し元 origin と異なる RP ID を指定したリクエストが `SecurityError` で拒否されます。
- サーバー側では `origin` が依然として **完全一致の許可リスト** に必要です。Spring Security では `webAuthn((webAuthn) -> webAuthn.allowedOrigins("https://app.example.com", "https://login.example.com"))` のようにその origin を入れます。`/.well-known/webauthn` が悪用されないよう、ファイル自体を変更管理の対象にし、必要以上に広げません。

## 3. BE/BS フラグと `signCount` — 複製検知の方針設計

### 3.1 authenticator data の構造とフラグのビット

アサーション応答の `authenticatorData` は 37 バイト以上のバイナリ構造です。

| フィールド | 長さ | 内容 |
|---|---|---|
| `rpIdHash` | 32 バイト | 資格情報が結び付く RP ID の SHA-256 |
| `flags` | 1 バイト | 下のビット表 |
| `signCount` | 4 バイト | 署名カウンター（32 ビット符号なしビッグエンディアン） |
| `attestedCredentialData` | 可変 | 登録時のみ、`AT`（bit 6）が 1 のとき |
| `extensions` | 可変 | `ED`（bit 7）が 1 のときのみ |

`flags` のビット（bit 0 が最下位）:

| ビット | 名前 | 意味 |
|---|---|---|
| 0 | UP | ユーザーが存在する（タッチ・生体確認など）。認証に必須 |
| 1 | RFU1 | 予約 |
| 2 | UV | 認証器がユーザーをローカルで確認した（生体認証・PIN） |
| 3 | BE | **Backup Eligibility** — この資格情報がバックアップ・同期可能か |
| 4 | BS | **Backup State** — いま実際にバックアップされているか |
| 5 | RFU2 | 予約 |
| 6 | AT | attested credential data を含む（登録） |
| 7 | ED | extension data を含む |

UP と UV は別物です。UP は「人が認証器に触れた」、UV は「認証器が PIN・生体認証でユーザーを確認した」を意味します。OWASP が強調するように、UV を要求せず UV ビットも検証しなければ、パスキーは所有者単一要因（UP のみ）でしかありません。WebAuthn Level 3 は認証器データのバイナリ配置を保ったまま、BE・BS ビットを標準フィールドとして確定しました。

### 3.2 BE/BS の組み合わせと遷移 — 不変フラグと可変状態

仕様が許す組み合わせは 4 つのうち 3 つだけです。

| BE | BS | 意味 | RP の対応 |
|---|---|---|---|
| 0 | 0 | シングルデバイス資格情報（端末固定） | 端末を失えば資格情報も失う。追加の認証器登録と復旧経路を案内 |
| 0 | 1 | **許可されない** | 改ざん・バグの兆候。認証失敗にする |
| 1 | 0 | マルチデバイス（バックアップ可能）だが現在は未バックアップ | 情報として扱う |
| 1 | 1 | マルチデバイスで現在バックアップ済み | 可用性・復旧の面で有利。パスワード削除への昇格を検討できる |

重要な規則は **BE は資格情報の作成時に決まり、変わらない（MUST NOT change）** ことです。一方 BS は、ユーザーがバックアップを切り替えたり、バックアップサービスに障害が出たりすると正常に変わります。

- **BE 0→1 の遷移**: 不変のはずの値が変わったので、強い改ざん・複製シグナルです。その資格情報を信頼できないものとして扱い、調査や再登録を求めます。
- **BS 0→1**: 「この資格情報が端末紛失に耐えられるようになった」という合図です。仕様は RP がアカウントセキュリティの昇格（例: パスワード削除）を案内してもよいとしています。
- **BS 1→0**: バックアップが切られた、またはバックアップサービスに問題が起きた合図です。仕様は、RP が他の認証要素を確認し、なければ追加の認証器登録を案内することを勧めています。

WebAuthn4J は、認証時に保存済みの BE 値と提示された BE 値が異なると `BadBackupEligibleFlagException` を投げ、登録・認証で `BE=0, BS=1` の組み合わせを `IllegalBackupStateException` で拒否します。この検証は既定で有効です。

### 3.3 `signCount` — 同期パスキーで無条件に拒否してはいけない

`signCount` はもともと複製された認証器を見つけるための補助シグナルです。仕様の規則は次のとおりです。

- カウンターを実装しない認証器は `signCount` を常に 0 で送ります。
- RP は最後に検証した値を保存し、**どちらかが 0 でなく、新しい値が保存値以下なら**、複製・誤動作・処理順序の逆転の可能性を示すシグナルと見なします。
- 仕様は「複製検知は証拠ではなくシグナル」と明記します。この場合にカウンターを更新するか、認証を失敗させるかは **RP の方針** です。
- 同期パスキーは複数の認証器インスタンスで使われるので、カウンターが厳密に単調でないことがあります。OWASP は、カウンターの異常だけで全ユーザーを自動ロックせず、他のリスクシグナルと合わせて評価するよう勧めています。

ですから実務の方針は BE で分けます。

| 保存カウンター | 新カウンター | BE | 解釈 | 方針 |
|---|---|---|---|---|
| 0 | 0 | 任意 | カウンターなしの認証器、同期パスキーの 0/0 | 正常。カウンター検証を省略 |
| S | > S | 任意 | 正常な増加 | 正常。保存値を新しい値に更新 |
| S（>0） | ≤ S または 0 | 1 | 同期・復元・複数端末で単調でないことがある | **拒否しない。** 情報イベントとしてログし、リスクスコアだけに反映 |
| S（>0） | ≤ S（0 ではない） | 0 | 複製・誤動作・応答順序の逆転の可能性 | リスクイベントを記録。方針により再認証要求・通知・一時制限 |
| 0 | 0 | 0 | カウンターを実装しないセキュリティキー | 正常 |
| — | BE 0→1 の遷移 | — | 不変フラグの改ざん | 強い複製シグナル。資格情報の信頼を停止して調査 |

```java
enum CounterDecision { OK, UPDATE, ANOMALY }

CounterDecision checkCounter(long stored, long presented, boolean backupEligible) {
    if (presented == 0 && stored == 0) {
        return CounterDecision.OK; // カウンターなしの認証器、同期パスキーの 0/0
    }
    if (presented > stored) {
        return CounterDecision.UPDATE;
    }
    if (backupEligible) {
        // BE=1: 同期・バックアップ復元・複数端末で単調でないことは正常になり得る
        return CounterDecision.OK; // 拒否せず、シグナルとして記録だけする
    }
    // BE=0 で保存カウンターがあり、新しい値が減ったか同じ: 複製・誤動作・順序逆転の可能性
    return CounterDecision.ANOMALY;
}
```

順序の逆転もよくある原因です。同じ資格情報で 2 つのリクエストがほぼ同時に届き、遅く届いた方が先に処理されるとカウンターが小さく見えます。資格情報単位で処理を直列化するか、異常を検知してもロックせず最近の認証履歴と合わせて判断します。

### 3.4 Spring Security 7.2.1・WebAuthn4J の既定動作と調整ポイント

基準版の挙動を正確に知っておくと、方針をどこで変えるかが見えます。

- Spring Security の `Webauthn4JRelyingPartyOperations` は既定で `WebAuthnManager.createNonStrictWebAuthnManager()` を使います。ここでの「non-strict」は **attestation 検証を緩くする** という意味で、カウンター検証は厳格です。
- WebAuthn4J の `AuthenticationDataVerifier` は `presentedSignCount > 0 || storedSignCount > 0` で、新しい値が保存値以下のとき、既定ハンドラー（`DefaultCoreMaliciousCounterValueHandler`）が `MaliciousCounterValueException` を投げて **認証を失敗** させます。つまり既定では上の表の「BE=1、単調でない」行も拒否します。ただし同期パスキーが常に 0 を送る 0/0 はこの条件に当たらず通過します。
- 緩和方針を使うには `WebAuthnManager` の検証器を差し替えます。`manager.getAuthenticationDataVerifier().setMaliciousCounterValueHandler(...)` に投げないハンドラーを入れ、そのマネージャーを `Webauthn4JRelyingPartyOperations#setWebAuthnManager(...)` に渡します。
- もう 1 点、7.2.1 の `authenticate()` は認証成功後にリポジトリへ **`lastUsed` と `signatureCount` だけ** を更新します。WebAuthn4J の内部では BS や UV 初期化値も更新されますが、Spring Security がそれを保存し直すことはありません。BS の遷移（1→0、0→1）を方針に使うなら、`WebAuthnRelyingPartyOperations` を包むデコレーターで `request.getResponse().getAuthenticatorData()` の 33 バイト目（`flags`）を読み、BE・BS ビットを自分で保存・比較します。

```java
WebAuthnManager manager = WebAuthnManager.createNonStrictWebAuthnManager();
manager.getAuthenticationDataVerifier().setMaliciousCounterValueHandler((authenticationObject) -> {
    long stored = authenticationObject.getAuthenticator().getCounter();
    long presented = authenticationObject.getAuthenticatorData().getSignCount();
    // BE/BS も見て方針を適用する。ここでは記録だけして通す。
    log.warn("non-increasing signCount stored={} presented={}", stored, presented);
});

Webauthn4JRelyingPartyOperations operations = new Webauthn4JRelyingPartyOperations(
        userEntities, userCredentials, rpEntity, allowedOrigins);
operations.setWebAuthnManager(manager);
```

## 4. Spring Security 7 `spring-security-webauthn` の実装と 3 つの落とし穴

### 4.1 バージョンの基準線と依存関係

2026 年 12 月 22 日時点で確認したバージョンは次のとおりです。

| コンポーネント | バージョン | 日付 | メモ |
|---|---|---|---|
| WebAuthn | Level 3（W3C Recommendation） | 2026-08-25 | 2026-05-26 CR 以降に実質変更なし |
| Spring Boot | `4.2.1` | 2026-12-18 | Spring Security 7.2.1・Framework 7.1.1 を管理 |
| Spring Security | `7.2.1` | 2026-12-18 | `spring-security-webauthn` アーティファクト |
| WebAuthn4J | `0.31.11.RELEASE` | 2026-10-02 | Spring Security 7.2.1 が管理する版 |
| WebAuthn4J 最新 | `0.32.1.RELEASE` | 2026-11-30 | 必要なら明示的に上げて検証 |

Spring Security 7.0 から WebAuthn クラスは `spring-security-web` から別モジュール `spring-security-webauthn` に分かれました（パッケージ名は `org.springframework.security.web.webauthn.*` のまま）。依存関係を追加します。

```xml
<dependency>
  <groupId>org.springframework.security</groupId>
  <artifactId>spring-security-webauthn</artifactId>
</dependency>
```

Spring Boot には WebAuthn 用の自動構成プロパティ（`spring.security.webauthn.*`）が **ありません**。Boot 4.2.1 の自動構成メタデータを見ても webauthn 関連のキーは 1 つもありません。Java DSL と Bean だけで設定し、`UserDetailsService` Bean が必須です（なければ `Missing UserDetailsService Bean` 例外で起動に失敗します）。

### 4.2 最小構成 — Java DSL と 6 つの既定エンドポイント

```java
@Bean
SecurityFilterChain filterChain(HttpSecurity http) {
    http
        .authorizeHttpRequests((authorize) -> authorize
            .requestMatchers("/login", "/webauthn/authenticate/options", "/login/webauthn").permitAll()
            .requestMatchers("/webauthn/register/**").authenticated()
            .anyRequest().authenticated())
        .formLogin(withDefaults())
        .webAuthn((webAuthn) -> webAuthn
            .rpId("example.com")
            .rpName("Example")
            .allowedOrigins("https://example.com", "https://app.example.com"));
    return http.build();
}

@Bean
UserDetailsService userDetailsService(UserRepository users) {
    return (username) -> users.findByEmail(username)
        .map((user) -> User.withUsername(user.getEmail())
            .password(user.getPasswordHash())
            .roles("USER")
            .build())
        .orElseThrow(() -> new UsernameNotFoundException(username));
}
```

`webAuthn(...)` DSL が登録する既定エンドポイントは 6 つです。

| メソッド・パス | フィルター | 内容 |
|---|---|---|
| `POST /webauthn/register/options` | `PublicKeyCredentialCreationOptionsFilter` | ログイン中ユーザーの登録オプションを生成。challenge は既定で `HttpSession` に保存 |
| `POST /webauthn/register` | `WebAuthnRegistrationFilter` | attestation を検証して資格情報を保存 |
| `DELETE /webauthn/register/{id}` | `WebAuthnRegistrationFilter` | 所有者確認（`CredentialRecordOwnerAuthorizationManager`）のうえ削除 |
| `POST /webauthn/authenticate/options` | `PublicKeyCredentialRequestOptionsFilter` | 認証オプション（challenge・`allowCredentials`）を生成 |
| `POST /login/webauthn` | `WebAuthnAuthenticationFilter` | アサーションを検証。成功時は `{"authenticated": true, "redirectUrl": "/"}` |
| `GET /webauthn/register` | `DefaultWebAuthnRegistrationPageGeneratingFilter` | 既定の登録管理ページ。`disableDefaultRegistrationPage(true)` で無効化 |

既定の生成オプションは `userVerification: preferred`、`residentKey: required`（ディスカバラブル資格情報）、`attestation: none`、`pubKeyCredParams` は EdDSA（`-8`）・ES256（`-7`）・RS256（`-257`）、`timeout` 5 分、`extensions.credProps: true` です。登録と認証は次の順に流れます。

```mermaid
sequenceDiagram
  participant B as ブラウザー
  participant S as Spring Security フィルター
  participant W as WebAuthn4J
  participant DB as JDBC リポジトリ
  B->>S: POST /webauthn/register/options
  S->>W: 登録オプションを生成
  W-->>B: challenge rpId pubKeyCredParams
  B->>S: POST /webauthn/register attestationObject
  S->>W: challenge origin rpIdHash UP UV を検証
  W->>DB: user_entities user_credentials を保存
  B->>S: POST /webauthn/authenticate/options
  S-->>B: challenge allowCredentials
  B->>S: POST /login/webauthn assertion
  S->>W: 署名 signCount BE BS を検証
  W->>DB: signature_count last_used を更新
  S-->>B: 200 authenticated true と FACTOR_WEBAUTHN
```

認証に成功すると、`WebAuthnAuthenticationProvider` が `UserDetails` の権限に `FactorGrantedAuthority.WEBAUTHN_AUTHORITY`（`FACTOR_WEBAUTHN`）を加えます。パスキーだけで入れる経路や step-up をこの権限で守れます。

```java
.authorizeHttpRequests((authorize) -> authorize
    .requestMatchers("/admin/security/**")
        .hasAuthority(FactorGrantedAuthority.WEBAUTHN_AUTHORITY)
    .anyRequest().authenticated())
```

`WebAuthnConfigurer` は、`FACTOR_WEBAUTHN` を持たない認証に対して 403 ではなく `/login` へ送る既定エントリポイントを配線します（パスワードでログインしたユーザーをパスキー認証へ誘導します）。

### 4.3 落とし穴 1: 既定リポジトリはインメモリ — 再起動で資格情報が消える

`webAuthn(...)` だけを設定すると、Spring Security は `MapPublicKeyCredentialUserEntityRepository` と `MapUserCredentialRepository` を作ります。起動は正常で警告ログも出ませんが、**再起動のたびに登録済みの資格情報がすべて消えます**。デプロイのたびにユーザーが再登録を強いられ、この落とし穴はテストでは見えにくいため本番の初回デプロイで表面化します。

JDBC リポジトリの Bean を 2 つ登録します。

```java
@Bean
PublicKeyCredentialUserEntityRepository userEntities(JdbcOperations jdbc) {
    return new JdbcPublicKeyCredentialUserEntityRepository(jdbc);
}

@Bean
UserCredentialRepository userCredentials(JdbcOperations jdbc) {
    return new JdbcUserCredentialRepository(jdbc);
}
```

スキーマ DDL は `spring-security-web` アーティファクトにファイルとして入っています。PostgreSQL 用は `org/springframework/security/user-credentials-schema-postgres.sql`、共通版は `user-credentials-schema.sql`、ユーザーエンティティ用は `user-entities-schema.sql` です。テーブルは `user_entities` と `user_credentials` の 2 つで、PostgreSQL 向け DDL は次のとおりです。

```sql
create table user_entities (
    id           varchar(1000) not null,
    name         varchar(100)  not null,
    display_name varchar(200),
    primary key (id)
);

create table user_credentials (
    credential_id                varchar(1000) not null,
    user_entity_user_id          varchar(1000) not null,
    public_key                   bytea         not null,
    signature_count              bigint,
    uv_initialized               boolean,
    backup_eligible              boolean       not null,
    backup_state                 boolean       not null,
    authenticator_transports     varchar(1000),
    public_key_credential_type   varchar(100),
    attestation_object           bytea,
    attestation_client_data_json bytea,
    created                      timestamp,
    last_used                    timestamp,
    label                        varchar(1000) not null,
    primary key (credential_id)
);

-- findByUserId は user_entity_user_id で検索するが、既定 DDL にインデックスはない
create index idx_user_credentials_user on user_credentials (user_entity_user_id);
```

実務メモをいくつか。`JdbcUserCredentialRepository.save()` はまず `UPDATE` を試し、0 件なら `INSERT` します（原子的な upsert ではないので、まれな同時登録は PK 制約で失敗することがあります）。既定 DDL には `user_entity_user_id` のインデックスがなく、アカウントごとの資格情報検索が全走査になるので上のインデックスを足します。`credential_id` が `varchar(1000)` の主キーなので、DB によってはインデックスキー長の上限に当たります。本番 DB で既定 DDL をそのまま流す前に制約を確認し、独自実装（`UserCredentialRepository` Bean）でハッシュキーや `BYTEA` 主キーを使うのも検討します。

### 4.4 落とし穴 2: `WebAuthnRelyingPartyOperations` Bean を定義すると DSL の rpId・rpName・allowedOrigins が無視される

`WebAuthnConfigurer` は `WebAuthnRelyingPartyOperations` 型の Bean を先に探し、あれば **その Bean をそのまま使い**、DSL に書いた `rpId`・`rpName`・`allowedOrigins` から新しいインスタンスを作りません。カスタマイズ（例: UV 必須、カウンター方針）のためにこの Bean を定義したなら、同じ設定を Bean 側にも直接渡す必要があります。

```java
@Bean
WebAuthnRelyingPartyOperations relyingPartyOperations(
        PublicKeyCredentialUserEntityRepository userEntities,
        UserCredentialRepository userCredentials) {
    // 注意: この Bean があると webAuthn((w) -> w.rpId(...).allowedOrigins(...)) は使われない
    PublicKeyCredentialRpEntity rp = PublicKeyCredentialRpEntity.builder()
            .id("example.com")
            .name("Example")
            .build();
    return new Webauthn4JRelyingPartyOperations(
            userEntities, userCredentials, rp,
            Set.of("https://example.com", "https://app.example.com"));
}
```

Bean を定義せず DSL だけなら既定値がそのまま効き、Bean を定義した瞬間に上の 3 つの値が静かに外れます。デプロイ前に、実際の応答の `rp.id` と origin 検証を確かめるテストを置くのが安全です。

### 4.5 落とし穴 3: 既定値が作るセキュリティの差 — UV preferred、residentKey required、attestation none

既定値は「デモがすぐ動く」ように調整されています。本番方針と違うのは次の点です。

- **`userVerification: preferred`**: RP は UV を好むが失敗にはしません。サーバーは認証器確認で UV ビットを **検証しない** ので、パスキーは所有者単一要因になります。MFA や AAL2 以上が必要なら `required` に変え、UV ビットを検証します。
- **`residentKey: required`**: ディスカバラブル資格情報を要求し、ユーザー名なしのログイン（usernameless）と Conditional UI が動きます。望まなければ `discouraged`・`preferred` に変えられますが、その場合は `allowCredentials` を埋める流れが必要です。
- **`attestation: none`**: ほとんどの公開サービスには適切です（OWASP も、明確な規制・企業要件がないなら attestation を最小化するよう勧めています）。企業・管理者向けの経路で認証器の機種を制限する必要があるなら、別方針として扱います。
- **`pubKeyCredParams`**: 既定は EdDSA・ES256・RS256 です。OWASP の Passkey Security Cheat Sheet（2026 年 12 月）は、資格情報ごとに署名アルゴリズムを記録し、登録アルゴリズム一覧（`pubKeyCredParams`）を設定可能にして好み順に並べ、クライアント・認証器・検証器が対応するなら ML-DSA（COSE `-48`、`-49`、`-50`）を優先し、古典暗号では ES384（`-35`）を好み、EdDSA（`-8`）は退役手順を進めるよう勧めています。アルゴリズム方針は新規登録にしか効かないので、資格情報ごとに保存したアルゴリズムを記録して置き換えを判断します。

DSL には `userVerification` を変えるメソッドがありません。推奨するのは `Webauthn4JRelyingPartyOperations` のオプションカスタマイザーです。

```java
Webauthn4JRelyingPartyOperations operations = new Webauthn4JRelyingPartyOperations(
        userEntities, userCredentials, rp, allowedOrigins);

operations.setCustomizeCreationOptions((options) -> options
        .authenticatorSelection(AuthenticatorSelectionCriteria.builder()
                .residentKey(ResidentKeyRequirement.REQUIRED)
                .userVerification(UserVerificationRequirement.REQUIRED)
                .build())
        .attestation(AttestationConveyancePreference.NONE));

operations.setCustomizeRequestOptions((options) -> options
        .userVerification(UserVerificationRequirement.REQUIRED));
```

このインスタンスを `WebAuthnRelyingPartyOperations` Bean として登録すると、4.4 の落とし穴も一緒に当てはまります。rp と origin を Bean に直接渡し、DSL の `rpId`・`allowedOrigins` に頼らないでください。

もう 1 点、パスワードログイン直後にパスキーを条件付き作成で昇格させる流れ（Conditional Create）では、仕様上 `mediation: "conditional"` のとき `requireUserPresence`・`requireUserVerification` を **どちらも false** にできます。ところが Spring Security 7.2.1 の `Webauthn4JRelyingPartyOperations` は登録検証で `userPresenceRequired = true` を固定で渡します。条件付き作成を実装するには、`RegistrationParameters` のこのフラグを自分で扱うカスタム `WebAuthnRelyingPartyOperations` が必要です。

### 4.6 Jackson 3・Safari セキュリティキーの落とし穴と 7.0.4 の修正

Spring Boot 4 は Jackson 3 を既定にします。Spring Security 7.0.0〜7.0.3 では、Safari が FIDO2 セキュリティキーでパスキー認証すると失敗する不具合がありました（#18643、2026-02-05 報告、2026-03-16 終了）。Safari はセキュリティキー認証のとき、要求していない `appid` 拡張の結果を `getClientExtensionResults()` に入れて送ります。Jackson 3 の `DeserializationFeature.FAIL_ON_TRAILING_TOKENS` が有効な状態で、当時の `AuthenticationExtensionsClientOutputsDeserializer` が未知の拡張を読み飛ばした後に残ったトークンを処理できず、デシリアライズが失敗していました。

7.0.4 でこのデシリアライザーに `parser.skipChildren()` が追加され解決し（7.0.3 にはない）、7.2.1 にも入っています。同じ 7.0.4 には `WebAuthnAuthentication` 用の Jackson Mixin（#18878）も加わりました。Spring Authorization Server と `JdbcOAuth2AuthorizationService` を併用する構成でパスキー認証オブジェクトをシリアライズするのに必要だった修正です。パスキーを出すサービスなら 7.0.4 以降（基準線 7.2.1）を使い、Safari + YubiKey のような実構成での認証テストを残してください。

## 5. Conditional UI、資格情報の管理、安全なアカウント復旧

### 5.1 Conditional UI — オートコンプリートからパスキーでログイン

Conditional UI は、ユーザー名入力欄にフォーカスが移ったとき、ブラウザーのオートコンプリート一覧にパスキーを出す機能です。「パスキーでログイン」ボタンを押さなくてもよく、パスワード入力欄とも共存します。サーバーの検証方針は同じ認証手順のままです。

```html
<form method="post" action="/login">
  <label for="username">メールアドレス</label>
  <input id="username" name="username" type="text"
         autocomplete="username webauthn" autofocus>
  <button type="submit">ログイン</button>
</form>
```

```js
async function startConditionalPasskeyLogin() {
  const caps = (await PublicKeyCredential.getClientCapabilities?.()) ?? {};
  if (!caps.conditionalGet) return; // 未対応: 通常のパスキーボタンだけ表示

  const options = await fetch("/webauthn/authenticate/options", {
    method: "POST",
    headers: { "X-CSRF-TOKEN": csrfToken },
  }).then((res) => res.json());

  const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options);
  const controller = new AbortController();

  try {
    const credential = await navigator.credentials.get({
      publicKey,
      mediation: "conditional",
      signal: controller.signal,
    });
    await fetch("/login/webauthn", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-TOKEN": csrfToken },
      body: JSON.stringify(credential.toJSON()),
    });
  } catch (err) {
    if (err.name !== "AbortError") console.error(err);
  }
}
```

- `parseRequestOptionsFromJSON`・`parseCreationOptionsFromJSON`・`toJSON` は Level 3 の JSON メソッドです。対応しないブラウザーでは `challenge`・`allowCredentials[].id`・`user.id` を手動で base64url デコードし、応答も base64url でエンコードします。
- ログインページを離れる、または別の流れに移るときは `AbortController#abort()` で条件付きリクエストを終えます。
- 検出可能な資格情報（`residentKey: required`、`allowCredentials` は空）でなければユーザー名なしでは動きません。ユーザー名を先に受け取る流れでは `allowCredentials` にそのアカウントの資格情報 ID だけを入れ、アカウントの存在を漏らさないよう一般的な応答と一貫したタイミングを保ちます。
- Conditional UI 自体は文言どおり「同じ認証手順の別の始め方」です。別の検証方針を付けてはいけません。

### 5.2 資格情報の管理画面 — 追加・削除・名前変更

パスキーの登録は機微なアカウント変更です。OWASP は、資格情報の管理も認証と同等の水準で設計するよう述べています。

| 操作 | 統制 |
|---|---|
| 一覧表示 | ユーザーが付けたラベル、作成日、最終使用日、トランスポート（internal・hybrid・usb・nfc）、BE/BS、アルゴリズムを表示します。**生の credential ID と user handle は画面・URL・ログに出しません** |
| 追加 | 最近の再認証（再ログイン、または直前にパスキーで認証）を要求します。長命のセッションクッキーだけでは足りません。CSRF トークンを検証し、新しい資格情報は **サーバーセッションのアカウント** にだけ結び付けます（クライアントが送ったアカウント識別子を信頼しない） |
| 削除 | 所有者確認と最近の再認証を要求し、サーバーで即時に失効します。**最後の手段** である場合は警告し、復旧コードの発行や別認証器の追加を先に案内します |
| 名前変更 | 所有者確認と監査記録 |
| 通知 | 追加・削除・名前変更・復旧を、既存の信頼できる経路（アプリ内通知、メール、プッシュ）でユーザーに知らせます。外部 Webhook で通知するなら [Webhook の実践設計](/ja/posts/webhook-design/) の署名・SSRF・再送の規則に従います |
| Signals 連携 | 削除後に `signalAllAcceptedCredentials`、ログイン失敗後に `signalUnknownCredential`、名前変更後に `signalCurrentUserDetails` |

`excludeCredentials` にアカウントの既存資格情報 ID を入れると、同じ認証器での重複登録を減らせますが、サーバーは資格情報 ID の一意性を別途強制します。同じ資格情報 ID が別アカウントに現れたら、エラーとして調査します。

### 5.3 安全なアカウント復旧 — 最も弱い経路が全体の強度を決める

パスキーを完備しても、忘れたパスワードをメールリンクで復活させる経路が残っていれば、攻撃者はそこから入ります。OWASP と NIST SP 800-63B-4 は、復旧を次の原則で設計するよう求めています。

- **別の登録済みパスキー** があればそれで復旧します（最も強い経路）。
- 別に安全に保管した **使い捨ての復旧コード** を発行します。ハッシュで保存し、1 回だけ使い、ユーザーが再発行できるようにします。
- 残るものがなければ、リスクに応じた高保証の **人が確認する本人確認** を行います。遅延・追加確認・信頼できる経路での通知を付けます。
- **パスキーの失敗で SMS/OTP へ黙ってフォールバックしません。** NIST SP 800-63B-4 §3.2.5 は、ユーザーが手入力する OTP・アウトオブバンドコードにフィッシング耐性はないと見なします。フォールバックがどうしても必要なら、既定のエラー処理に隠さず **明示的・記録済み・文書化された経路** とし、高リスクのアカウントでは塞ぎます（MFA ダウングレード攻撃）。
- 復旧後はセッションをローテーションし、疑わしければ既存資格情報を見直し・失効し、ユーザーに通知します。復旧直後は影響の大きい操作に遅延や追加確認を求めることもできます。
- 復旧の試行にレート制限・リスクスコア・追加審査を適用します（[API Rate Limiting の実践設計](/ja/posts/api-rate-limiting-design/) の階層キーとバケット設計がそのまま役に立ちます）。

```mermaid
flowchart TD
  A["パスキーログインが失敗"] --> B{"他に登録済みの<br/>パスキーがあるか"}
  B -->|"はい"| C["別のパスキーで再試行<br/>セッション交代と通知"]
  B -->|"いいえ"| D{"使い捨て復旧コードが<br/>あるか"}
  D -->|"はい"| E["復旧コードを検証・1 回消費<br/>残りの資格情報を見直し"]
  D -->|"いいえ"| F["人が確認する本人確認<br/>遅延と信頼経路の通知"]
  F --> G["ログイン後は新パスキー登録<br/>必須・既存セッションと<br/>資格情報をローテーション"]
  C --> H["SMS・OTP<br/>への自動フォールバック禁止<br/>フォールバックは明示して記録"]
  E --> H
  G --> H
```

復旧コードは 80 ビット以上の乱数から作り、遅いハッシュで保存し、検証と消費を 1 つのトランザクションで処理します。

```java
String issueRecoveryCode(Long accountId) {
    byte[] raw = new byte[10];                 // 80 ビット
    secureRandom.nextBytes(raw);
    String code = Base64.getUrlEncoder().withoutPadding().encodeToString(raw);
    String hash = passwordEncoder.encode(code); // Argon2id などの遅いハッシュ
    recoveryCodeRepository.save(new RecoveryCode(accountId, hash, Instant.now(), null));
    return code; // 応答で 1 回だけ見せ、DB・ログに平文を残さない
}

boolean consumeRecoveryCode(Long accountId, String code) {
    // SELECT ... FOR UPDATE でロックし、used_at が NULL のときだけ検証・更新する
    List<RecoveryCode> codes = recoveryCodeRepository.findUnusedForUpdate(accountId);
    for (RecoveryCode candidate : codes) {
        if (passwordEncoder.matches(code, candidate.hash())) {
            recoveryCodeRepository.markUsed(candidate.id(), Instant.now());
            return true; // 再発行時は残りのコードをすべて失効させる
        }
    }
    return false;
}
```

## 6. 導入・移行の段階、運用の監査・ログ、チェックリスト

### 6.1 段階的な導入

一度にパスワードをなくすのではなく、ユーザーと運用の両方が慣れるよう段階を分けます。

1. **第 0 段階 — 設計**: RP ID（最も狭く安定したドメイン）、完全一致の origin 許可リスト、HTTPS・HSTS、ネイティブアプリの関連ファイル（`assetlinks.json`、`apple-app-site-association`）、必要なら `/.well-known/webauthn` を決め、変更管理に載せます。
2. **第 1 段階 — パスワード + パスキー登録**: ログイン済みのユーザーが資格情報管理画面からパスキーを追加します（UV 必須、最近の再認証）。最初のパスキー登録直後に 2 本目の登録を誘導し、`BS` が 0→1 になったらパスワード削除への昇格を案内できます。
3. **第 2 段階 — パスキーログイン**: Conditional UI とパスキーボタンを併設します。管理者・決済のような機微な経路は `FACTOR_WEBAUTHN` 権限で守り、パスキーでの step-up を求めます。パスワードログインは残します。
4. **第 3 段階 — パスワード削除（任意）**: 復旧コードと複数のパスキーを用意したユーザーからパスワードを切ります。メール・SMS のフォールバックを残すと第 3 段階の意味がなくなるので、一緒に片付けます。

### 6.2 運用の監査・ログ — 残すものと残さないもの

認証失敗や復旧の試行を調査できるだけ残し、秘密は記録しません。

| 記録するイベント | フィールド例 |
|---|---|
| 登録・削除・名前変更 | 時刻、アカウント ID、資格情報ラベル、トランスポート、BE/BS、アルゴリズム、リクエスト元（方針に応じて IP・UA） |
| 認証成功・失敗 | 結果、一般化した理由コード、検証済みのアカウント ID、資格情報ラベル |
| カウンター・BE の異常 | 保存・提示された `signCount`、BE/BS、取った対応 |
| Signals 呼び出し | 呼んだメソッドと結果（クライアントログ） |
| 復旧 | 試行・成功・失敗、使った経路、通知の送信有無 |

**記録しないもの**: challenge の値、`attestationObject`・`clientDataJSON`・`signature`・`authenticatorData` の生データ、セッション ID、必要以上の生の credential ID・user handle、復旧コード・パスワードの平文。

### 6.3 デプロイ前チェックリスト

- [ ] RP ID を 1 つに決め、登録と認証で同じ値を使う。origin は完全一致の許可リストで検証し、リクエストヘッダーから作らない。
- [ ] HTTPS と HSTS を有効にし、ネイティブアプリの関連ファイルを origin 許可リストと同じ変更管理で扱う。
- [ ] challenge を CSPRNG で 16 バイト以上作り、1 回だけ使い、期限・ceremony 種別・セッション/アカウント・RP ID・UV 方針に結び付ける。
- [ ] サーバーで `webauthn.create`/`webauthn.get` の種別、challenge、origin、RP ID ハッシュ、UP、（必要な場合は）UV、user handle の一致、署名、許可アルゴリズムを検証する。
- [ ] 資格情報はすべての検証が終わってから保存し、サーバーセッションのアカウントに結び付ける。credential ID の一意性を強制する。
- [ ] JDBC リポジトリ 2 つを Bean として登録し（インメモリ既定値から抜ける）、DDL と `user_entity_user_id` インデックスをマイグレーションに入れる。
- [ ] `WebAuthnRelyingPartyOperations` Bean を直接定義するなら、rpId・rpName・allowedOrigins を Bean に直接渡す（DSL の値は無視される）。
- [ ] AAL2 以上の経路は `userVerification: required` と UV ビット検証を有効にする。`FACTOR_WEBAUTHN` 権限で機微な経路を守る。
- [ ] `signCount` 方針: BE=1 の非単調を拒否しない。BE=0・保存値>0 でカウンターが減ったら記録・再認証など方針で処理する。BE 0→1 は改ざんとして扱う。
- [ ] Spring Security は 7.0.4 以降（基準線 7.2.1）を使う。Safari + FIDO2 セキュリティキーの認証をテストに含める。
- [ ] 複数パスキーの登録を誘導し、最後の資格情報の削除を止めるか、先に復旧コードを発行する。
- [ ] パスキー失敗時の SMS/OTP 自動フォールバックを置かない。復旧は別パスキー → 使い捨て復旧コード → 確認済み本人確認の順。
- [ ] 資格情報の追加・削除・復旧に、最近の再認証、信頼できる経路の通知、構造化された監査ログを付ける。
- [ ] 資格情報一覧で生の credential ID を隠し、challenge・署名・セッション ID をログに出さない。
- [ ] 失敗応答はアカウント・資格情報の存在を区別しないよう一般化し、レート制限を適用する（エラー形式は [RFC 9457 Problem Details の設計](/ja/posts/spring-boot-error-handling-problem-details/) でそろえられます）。
- [ ] ブラウザー・プラットフォームの組み合わせ（iCloud キーチェーンの Safari、Chrome・Android の Google パスワードマネージャー、Windows Hello、YubiKey、ハイブリッド携帯電話）で登録・認証・削除・復旧をテストする（[Spring Boot テスト戦略](/ja/posts/spring-boot-testing-strategy/) の Testcontainers・MockMvc パターンを活用）。
- [ ] Signals API は機能検出してから呼び、サーバー側の資格情報失効が先に起きるようにする。

---

パスキーはパスワードより強い認証手段ですが、本番で安全に回すかどうかを決めるのはプロトコルの外側の判断です。同期パスキーとデバイス固定パスキーをどの経路で許すか、`signCount`・BE/BS をシグナルとしてだけ使うか方針として使うか、Spring Security のインメモリ既定値と静かに無視される DSL 設定を避けたか、そして復旧経路をログインと同じ強度にしたか。WebAuthn Level 3 の Signals API と `getClientCapabilities()` は認証器とサーバーの状態を合わせる道具をくれ、Spring Security 7.2.1 は JDBC リポジトリと `FACTOR_WEBAUTHN` まで既定で備えています。残るのは、既定値を自分たちの方針に置き換え、ユーザーがパスキーを失っても安全に戻れる道を作っておくことです。ログイン後のセッションと権限の管理は [OAuth 2.0 と OIDC の実践設計](/ja/posts/oauth2-oidc-pkce-bff-design/)、[JWT 認証と Refresh Token Rotation の実践設計](/ja/posts/jwt-refresh-token-design/)、[権限設計（RBAC・ABAC・ReBAC）の実践](/ja/posts/authorization-rbac-abac-rebac-design/) で続けて読めます。
