---
layout: post
title: "TLS 1.3・mTLS と cert-manager 実践設計 — 45日証明書、ARI 自動更新、Spring Boot ホットリロード、CoreDNS まで"
summary: "証明書の有効期間が 100 日・47 日へ短くなる時代の実践設計。ACME プロファイルと ARI 更新、cert-manager 1.22 の運用、TLS 1.3・mTLS の CA ローテーション、Spring Boot のリロード、CoreDNS・ECH の罠まで整理します。"
image: /img/og/tls-mtls-cert-manager-production-design-ja.png
image_alt: "TLS 1.3・mTLS と cert-manager 実践設計 — 45日証明書、ARI 自動更新、Spring Boot ホットリロード、CoreDNS まで"
category: 開発
lang: ja
ref: tls-mtls-cert-manager-production-design
permalink: /ja/posts/tls-mtls-cert-manager-production-design/
---

<dl class="facts">
  <div><dt>tlsserver</dt><dd>45<small>日</small></dd></div>
  <div><dt>shortlived</dt><dd>160<small>h</small></dd></div>
  <div><dt>cert-manager</dt><dd>v1.22.0</dd></div>
  <div><dt>CoreDNS</dt><dd>ndots:5</dd></div>
</dl>

TLS 証明書の運用は、この数年で最も大きく変わろうとしています。CA/Browser Forum の Baseline Requirements は公開信頼証明書の最大有効期間を段階的に短縮し、Let's Encrypt はデフォルトプロファイルを 90 日から 64 日（2027-02-10）、さらに 45 日（2028-02-16）へ移行します。すでに `tlsserver` プロファイルは 45 日証明書を、`shortlived` プロファイルは 160 時間（約 6.8 日）証明書を発行しています。「期限の 30 日前に cron で更新」というスクリプトはもう正しくありません。45 日証明書に 60 日周期を使えば、次の更新時にはすでに期限切れです。

有効期間が短くなると、証明書が通るすべての区間が変わる必要があります。ACME クライアントの更新タイミング、Kubernetes で発行・保存を担う cert-manager のバージョンとパッチ、サービス間通信を守る TLS 1.3 と mTLS の CA ローテーション、アプリケーションの無停止リロード、そしてその証明書を取りに行く DNS 参照までです。

この記事は 2026 年 12 月時点の **cert-manager v1.22.0**（2026-12-17）、**Let's Encrypt プロファイル文書**（2026-12-15 更新）、**Java 25・Spring Boot 4.2.1**（2026-12-18）を軸に、六つの部分で整理します。

1. 証明書の有効期間短縮 — BR のスケジュール、Let's Encrypt の 45 日・6 日プロファイル、運用への影響
2. ACME プロファイルと ARI 自動更新 — RFC 9773、cert-manager の更新時刻計算、IP・short-lived 証明書の設計
3. cert-manager v1.22・v1.21・v1.20 — アップグレード時の確認、セキュリティパッチ、リソースチェーンとオブザーバビリティ
4. TLS 1.3 と mTLS — NGINX・Envoy の設定、証明書の用途とアイデンティティ、ルート CA の 4 段階無停止ローテーション
5. Spring Boot `SslBundles` — `reload-on-update`、アウトバウンド接続プールの罠、Principal のマッピングと認可
6. CoreDNS・ECH — `ndots:5`、Negative Caching、TTL、Encrypted Client Hello の診断とチェックリスト

Kubernetes Gateway API のリスナーに TLS を付ける方法は [Kubernetes Gateway API 実践設計](/ja/posts/kubernetes-gateway-api-design/) で、証明書の差し替えや再デプロイ中に接続を切らない終了手順は [Graceful Shutdown 実践設計](/ja/posts/graceful-shutdown-design/) で続きます。mTLS 証明書で確認したアイデンティティを人の認証とつなぐ方法は [OAuth 2.0 と OIDC の実践設計](/ja/posts/oauth2-oidc-pkce-bff-design/) と併せて読むとよいでしょう。

## 1. 証明書の有効期間短縮 — 200 日から 100 日・47 日へ

### 1.1 CA/Browser Forum のスケジュールと Let's Encrypt のタイムライン

Baseline Requirements は公開証明書の最大有効期間をすでに 398 日から 200 日に引き下げ（2026-03-15 適用）、今後さらに二度引き下げます。Let's Encrypt のプロファイル文書によれば、最大有効期間は **2027-03-15 から 100 日**、**2029-03-15 から 47 日** です。ドメイン認証の再利用（Authorization Reuse）期間も 200 日 → 100 日（2027-03-15）→ 10 日（2029-03-15）と縮みます。

Let's Encrypt はこのスケジュールを自社のデフォルトプロファイルに少し先立って反映します。2025-12-02 と 2026-10-07 の告知によるタイムラインは次のとおりです。

| 時点 | BR の最大有効期間 | Let's Encrypt デフォルト（`classic`） | 備考 |
|---|---|---|---|
| 現在（2026-12） | 200 日 | 90 日、認証再利用 30 日 | オプトインの `tlsserver` は 2026-05-13 から 45 日 |
| 2027-02-10 | 200 日 | **64 日**、認証再利用 10 日 | 最後の 90 日証明書は 2027-05-11 に期限切れ |
| 2027-03-15 | **100 日** | 64 日 | BR の段階適用 |
| 2028-02-16 | 100 日 | **45 日**、認証再利用 7 時間 | `tlsserver` と同じ有効期間 |
| 2029-03-15 | **47 日** | 45 日 | BR の段階適用 |

- `shortlived` プロファイル（160 時間）は 2026-01-15 に GA となり、オプトインです。Let's Encrypt は当面デフォルトにする計画はないとしています。
- 更新は料金ではなくレート制限の問題ですが、2026-02-24 の告知は **既存証明書の更新が New Orders のレート制限から免除される**と明記しています。新しいドメイン名のための発行だけが New Orders per Account（3 時間あたり 300 件）に数えられます。有効期間が半分になっても、通常の更新が上限にぶつかるわけではありません。
- 90 日時代の「期限 30 日前に更新」や、60・80・83 日の固定周期はもう安全ではありません。Let's Encrypt は **有効期間のおよそ 2/3 の時点で更新**するか、ARI を使うことを勧めています。

### 1.2 Let's Encrypt プロファイルの比較

2026-12-15 更新のプロファイル文書と ACME ディレクトリ（`meta.profiles`）に基づきます。現在の本番ディレクトリは `classic`、`tlsserver`、`shortlived` の三つを広告しています。

| 属性 | `classic`（デフォルト） | `tlsserver` | `shortlived` |
|---|---|---|---|
| 有効期間 | 90 日（2027-02-10 から 64 日、2028-02-16 から 45 日） | **45 日** | **160 時間（約 6.8 日）** |
| Pending Authorization の寿命 | 7 日 | 1 時間 | 1 時間 |
| Authorization の再利用 | 30 日（2027 年に 10 日、2028 年に 7 時間へ） | 7 時間 | 7 時間 |
| Order の寿命 | 7 日 | 8 時間 | 8 時間 |
| Common Name | あり | なし | なし |
| Key Encipherment KU | RSA のみ | なし | なし |
| Subject Key ID | あり | なし | なし |
| 失効情報 | CRL | CRL | CRL（Short-Lived は BR 上失効情報不要。現在は URL を含む） |
| 最大名数 | 100 | 25 | 25 |
| 識別子 | DNS | DNS | DNS、**IP** |

読み方は三つです。

1. **`tlsserver` は「小さく自動化された」サーバー証明書**です。CN・Key Encipherment・SKI を省いて証明書を小さくし、47 日上限へ向かう業界の流れを先取りします。CAA の再確認を避けるため再利用を 7 時間に縮めたので、チャレンジを 1 時間以内に終える自動化が前提です。
2. **`shortlived` は自動化を完全に信頼できるときだけ**選びます。再利用 7 時間、Order 8 時間、有効期間 160 時間なので更新が 1 日に何度も走り、監視が壊れると数日で期限切れになります。その代わり失効リスト（CRL）に頼らずに済み、証明書も最小です。
3. `tlsclient` プロファイルは 2026-07-08 に終了しました。Let's Encrypt から公開信頼のクライアント証明書を得ていた構成は、別の CA かプライベート CA に移す必要があります。Kubernetes 内部の mTLS は公開 CA ではなく、cert-manager の CA Issuer・Vault・SPIFFE で署名します（4 章）。

### 1.3 運用への影響

有効期間が 45 日になると、「証明書を更新する」作業は「証明書を回転し続ける」作業になります。すぐに点検すべき点は次のとおりです。

- **更新周期のハードコード除去**: cron・ラッパースクリプト・runbook から 83、80、60 のような数字を探し、ARI か有効期間の 2/3 更新に置き換えます。クライアントが ARI に対応していなければ、`renewBeforePercentage` のように **実際に発行された有効期間基準**で計算します（2.2 節）。
- **リロード・再起動の自動化**: 更新の成功は半分です。nginx・Envoy・Spring Boot が新しい証明書を実際に読み込む必要があります（4・5 章）。
- **アラート**: `status.notAfter` までの残りが有効期間の 1/3 未満のとき、更新時刻を過ぎても `Ready` でないときに通知します。手動点検の周期では 6 日証明書には追いつけません。
- **失効方式の見直し**: Let's Encrypt は 2025-05-07 に証明書から OCSP URL を外し、2025-08-06 に OCSP レスポンダを終了しました。`ssl_stapling` で OCSP を期待したり OCSP Must-Staple を要求したりする設定は失敗します。残るのは CRL と短い有効期間です。nginx は `ssl_crl` ファイルを **設定を読み直すときだけ**読み込むので、CRL・信頼バンドルの更新もリロード経路に入れます。

## 2. ACME プロファイルと ARI 自動更新、IP・Short-lived 証明書

### 2.1 プロファイル選択と ARI 更新フロー

ACME クライアントはディレクトリオブジェクトの `meta.profiles` を読んでサーバーが提供するプロファイルを確認し、Order に `profile` を載せて送ります（IETF の `draft-aaron-acme-profiles`）。執筆時点の Let's Encrypt ディレクトリは `classic`、`tlsserver`、`shortlived` を広告し、`renewalInfo` エンドポイントも公開しています。

指定方法はクライアントごとに異なります。

- **cert-manager（v1.18.0 以上）**: `Issuer`/`ClusterIssuer` の `spec.acme.profile` にプロファイル名を書きます（例: `profile: tlsserver`）。サーバーがプロファイルに対応していない、またはその名前を知らない場合、`CertificateRequest` にエラーが出ます。省略するとサーバーのデフォルト（`classic`）です。
- **certbot**: `--preferred-profile tlsserver` または `--preferred-profile shortlived`。
- プロファイルを指定しないとサーバーのデフォルトになるので、いまの `classic` 構成は 2027-02-10（64 日）と 2028-02-16（45 日）の変化を ARI または有効期間基準の更新計算で追う必要があります。

ARI（ACME Renewal Information）は RFC 9773（2025-06、Proposed Standard）で、CA が「いつ更新してほしいか」の窓（`suggestedWindow`）を返す拡張です。大量失効や鍵ローテーションのときに更新時刻を前倒ししてトラフィックを分散でき、クライアントが有効期間をハードコードしなくて済みます。

```mermaid
sequenceDiagram
  participant C as ACME client
  participant S as ACME server
  participant D as Deployment
  C->>S: newOrder (profile tlsserver)
  S-->>C: authorization + challenge
  C->>S: challenge response (http-01 or dns-01)
  S-->>C: authorization valid
  C->>S: finalize order (CSR)
  S-->>C: certificate (45 days)
  C->>S: GET renewalInfo/AKI.serial
  S-->>C: suggestedWindow + Retry-After
  Note over C: pick uniform random time in window
  C->>S: newOrder with replaces old cert
  S-->>C: renewed certificate
  C->>D: write PEM files or Secret
  D->>D: hot reload or rolling restart
```

ARI の細かい決まりは、トラブルを減らすうえでかなり重要です。

- `renewalInfo` の識別子は、証明書の **Authority Key Identifier（AKI）の base64url + `.` + Serial Number の DER の base64url** です（末尾の `=` は除去）。
- 応答の `suggestedWindow.start`/`end` の間で **一様ランダムな時刻**を選んで更新するのが推奨アルゴリズムです。すでに過去なら即座に試行し、そうでなければ `Retry-After` に従って再確認します。
- クライアントは発行直後に一度 ARI を取得し、証明書が期限切れになったり置き換わったりした後は取得してはいけません。新しい証明書の要求には `replaces` で置き換え対象の証明書を知らせます。
- `explanationURL` は失効理由や運用者向けの案内を指します。アラートに一緒に出すとよいでしょう。
- CA が ARI に対応していない、または応答がない場合は、従来の `renewBefore` 計算にフォールバックします。

### 2.2 cert-manager の更新時刻計算と ARI 対応

cert-manager は発行された証明書の **実際の有効期間** で更新時刻を計算します。`spec.duration` を 90 日（2160h）と要求しても、Let's Encrypt が 45 日証明書を返せば、実際の 45 日を基準に計算します。

- デフォルトは **有効期間の 2/3 の時点**（残り 1/3 の時点）で、`renewBefore` を空にすると有効期間の 1/3 前に更新します。
- `spec.renewBefore` は絶対時間（最小 5 分、`spec.duration` より短いこと）、`spec.renewBeforePercentage` は実際の有効期間に対する割合（1〜99）です。CA の有効期間が動く時期には **`renewBeforePercentage: 33`** のような相対値が安全です。有効期間より長い `renewBefore: 720h` のような値を置くと更新ループに陥ります。
- v1.21 で `spec.renewal.policy`（`RenewBefore` か `Disabled`）と `spec.renewal.windows`（5 フィールド cron、`timezone`、`windowDuration`）が追加されました。更新を業務時間・メンテナンス窓に寄せられますが、計算された更新時刻と期限の間に有効な窓がない場合は status にエラーを残し、`desiredRenewalTime` にそのまま更新します。
- v1.22 の webhook は `renewBeforePercentage` と実効 `renewBefore` を照合し、**実効 `renewBefore` が 5 分未満なら拒否**し、`windowDuration <= 0` も拒否します。

ARI 対応はまだアルファです。

- v1.21.0 から `ACMEUseARI` フィーチャーゲート（アルファ、デフォルト無効）の下に RFC 9773 対応が入りました。v1.22.0 のソースでも `ACMEUseARI: {Default: false, PreRelease: Alpha}` です。
- v1.22.0 は ACME Issuer に `renewalInformationSource` フィールドを追加しました。デフォルトは `ARI`、Issuer 単位で無効にするには `None` です（ゲートが無効なら ARI は取得しません）。
- `status.acme.ari` に `suggestedWindow`、`explanationURL`、`lastChecked`、`nextCheck`、`lastError`、`certID` が記録されます。`certID` は v1.22.0 で追加され、前の証明書の古い ARI 窓が再発行を繰り返してレート制限に達するループを防ぎます。
- ゲートを有効にすると ARI 窓が `renewBefore`/`renewBeforePercentage` より優先され、`renewal.windows` がその上に適用されます。v1.21.4・v1.22.0 には、Issuer を変えたときに前の Issuer の ARI 情報を使わない修正と、置き換え対象の証明書が別アカウント発行だとして `unauthorized` で拒否されたときに `replaces` なしで再試行する修正が入りました。
- ARI はアルファなので、本番ではゲートを有効にせず `renewBeforePercentage` で安全に進み、ステージングで先に検証するのがおすすめです。

### 2.3 IP 証明書と 6 日（160 時間）証明書の設計

Let's Encrypt は 2026-01-15 から短命証明書と **IP アドレス証明書** を GA で提供しています。ルールが通常の DNS 証明書と異なります。

- IP アドレス証明書は **必ず `shortlived` プロファイル（160 時間）** で、IPv4・IPv6 の両方に対応します。
- 検証は **`http-01` または `tls-alpn-01` のみ** です。IP アドレスには DNS-01 を使えません。つまり 80/443 ポートが外部からその IP に届く必要があり、リダイレクト・ファイアウォール・NAT を更新のたびに確認します。
- Certbot は 5.3.0 で `--ip-address`（standalone・manual）を、5.4.0 で webroot 対応を追加しました。nginx/apache のインストールプラグインはまだ IP 証明書に対応していないので、**`--deploy-hook` でサーバーにファイルを読み直させる** 必要があります。
- 10 日未満の証明書に対する Certbot の既定ルールは **残り有効期間が半分のときに更新** です。160 時間なら約 80 時間時点、年 45 回以上の更新になります。
- IP リテラルには SNI がありません（RFC 6066）。クライアントは SNI を送らないので、サーバーは **デフォルト（default）証明書** を返します。IP 証明書を複数入れるなら、どれがデフォルトか確認が必要です。
- IP が変われば証明書も変わります。動的 IP やオートスケーリング環境なら DNS 名の証明書が適しています。

設計の判断はこうです。

- **公開 DNS 名があるなら `tlsserver`（45 日）が基本の選択** です。2027 年の 64 日、2028 年の 45 日への移行を先に経験するのと同じです。
- **`shortlived` は監視と再試行が強いときだけ**。6 日証明書は更新処理が静かに止まると一週間以内に障害になります。更新失敗のアラート、`notAfter` のダッシュボード、デプロイフックの成功確認を先に用意します。
- **IP 証明書は DNS 名を使えない公開エンドポイント**（リゾルバ、キャプティブポータル、anycast VIP など）だけに。内部の IP 間通信はプライベート CA で署名した短命証明書のほうが柔軟です。

## 3. cert-manager v1.22・v1.21・v1.20 の運用とセキュリティパッチ

### 3.1 リリース状況

2026-12-17 時点の最新は `v1.22.0` と `v1.21.4`、1.20 系は `v1.20.5` です。GitHub のリリース日と主な変更をまとめます。

| バージョン | 公開日 | 主な内容 |
|---|---|---|
| `v1.22.0` | 2026-12-17 | ECDSA の既定曲線を P-384、ECDSA/Ed25519 から `key encipherment` を削除、ML-DSA アルファ、ARI `renewalInformationSource`・`certID`、検証強化 |
| `v1.21.4` | 2026-12-17 | v1.22 からのロールバック時 P-384 鍵を受け入れ、ARI バグ修正、`net/http` CVE-2026-97054 |
| `v1.21.3` | 2026-10-23 | 侵害された eMudhra CA への信頼を削除 |
| `v1.21.0` | 2026-07-08 | ARI アルファ（`ACMEUseARI`）、更新ポリシーと窓、Helm の RBAC・メトリクス値変更 |
| `v1.20.5` | 2026-10-28 | eMudhra 削除（Debian 13 ベース）、Go 1.26.10、HTTP/2 5 件 |
| `v1.20.3` | 2026-06-25 | `GHSA-8rvj-mm4h-c258`（HIGH）修正 |
| `v1.20.0` | 2026-03-10 | Gateway API `ListenerSet` アルファ（`XListenerSets`）、Azure Private DNS、NetworkPolicy の Helm フラグ |

### 3.2 v1.22.0 にアップグレードする前に確認すること

v1.22.0 は機能よりも **既定値と検証の強化** で既存構成を壊しうるリリースです。リリースノートの「Major Themes」がそのままチェックリストになります。

- **ECDSA の既定曲線が P-256 から P-384 に** 変わりました（#9685）。`spec.privateKey.algorithm: ECDSA` だけで `size` を空にした Certificate が対象です。保存済みの P-256 鍵は `size` がなくても `Ready` のまま **再発行されず**、次の発行から P-384 になります。P-256 を維持するには `size: 256` を明記します。v1.22 からロールバックするには **v1.21.4 以上** が必要で、P-384 鍵を受け入れます。
- **ECDSA・Ed25519 証明書は `key encipherment` を要求しなくなりました**（#9599）。`spec.usages` を空にすると `digital signature` だけを要求します。RFC 8813（RSA 以外の鍵の KU）と RFC 8410（Ed25519）に沿う修正ですが、CSR の鍵用途を検査する外部 Issuer（cert-manager ライブラリの `CertificateTemplate()` を使う issuer-lib 系 Issuer など、cert-manager/issuer-lib#572）は更新されるまでこの要求を拒否します。それまでは `spec.usages` を明示します。Ingress・Gateway shim が作った証明書は shim が `spec.usages` を入れるので影響を受けません。既存の証明書には次回更新から新しい既定値が適用されます。
- **検証がより厳格になりました**: 重複した `dnsNames`・`ipAddresses` の拒否（#9322）、実効 `renewBefore` 5 分未満の拒否（#9129）、`nameConstraints` の不正な CIDR・`windowDuration <= 0` の拒否（#9184、#9109）、`acmeDNS` と別の DNS-01 プロバイダの同時指定の拒否（#9623）、PEM ブロックのラベルが間違っていれば内容が正しくても拒否（#9156）、`spec.literalSubject` が RFC 4514 をより厳密に解釈（go-ldap 更新、#9127）。最後の項目は **既存の証明書も更新に失敗** しうるので、アップグレード前に `literalSubject` を使う Certificate を確認します。
- **ML-DSA（耐量子）秘密鍵アルファ**: `MLDSAPrivateKeys` ゲート（既定無効）の下で SelfSigned・CA Issuer のみ対応します（#9469）。
- **ACME ARI**: `renewalInformationSource` の既定は `ARI`、`None` で Issuer ごとに無効化、`status.acme.ari.certID` を追加。`ACMEUseARI` は今もアルファ・既定無効です。
- **DNS-01 solver ごとの `nameservers` フィールド**: グローバルの `--dns01-recursive-nameservers` を上書きでき、通常の DNS（`<ip>:<port>`）と DoH（`https://...`）を受け付けます（#8766）。スプリットホライズン DNS で便利です。
- **ワイルドカード CNAME**: `cnameStrategy: Follow` は `*.example.com` のようなワイルドカードレコードが合成した CNAME を追わなくなりました（#8639）。ワイルドカードで委任している場合は `_acme-challenge.<domain>` に別の CNAME を作ります。
- **HTTP-01 solver のログ形式**: コントローラが JSON などの非既定のログ形式だと solver Pod にも `--logging-format` を渡すため、`--acme-http01-solver-image` を v1.22 未満のイメージに固定していると **crash-loop** します（#9428）。
- Finalize 応答に `Location` がない ACME サーバー（Pebble v2.9.0 以上）への対応（#9430、#9463）、実験的な外部 Vault Issuer の Helm オプション `externalIssuers.vault`（既定 false、本番未対応）、ServerSideApply 関連の修正（#8793、#9268）、`kubectl get certificate -o wide` の EXPIRATION 列（#9080）、`certmanager_build_info` メトリクス（#9552）。

### 3.3 v1.21・v1.20 の機能と Helm の変更

**v1.21.0** には Helm チャートの破壊的変更が三つあります。

- 既定の `tokenrequest` Role/RoleBinding を削除: `serviceAccountRef.name` でコントローラの ServiceAccount を指していた構成は、自前の Role を作るか専用 ServiceAccount に移します。
- メトリクス関連の Helm 値（`prometheus.servicemonitor.targetPort`、`prometheus.servicemonitor.path`、`prometheus.podmonitor.path`）を削除し、コントローラのメトリクスポート名を変更（`tcp-prometheus-servicemonitor` → `http-metrics`）。スキーマが `additionalProperties: false` なので残っているとアップグレードが失敗します。
- `cert-manager-edit` 集約 ClusterRole の Challenge/Order 権限を縮小（3.4 節）。

v1.21.0 には既知の不具合があるため **v1.21.1 以上** を使います。`spec.renewal.policy: Disabled` でのコントローラパニック（#9031）、ACME DNS-01 solver Secret を Issuer より後に作ると `InvalidSolver` で固まる問題（#9036）、cert-manager ラベルのない Secret イベントごとにログがあふれる問題（#8994）が v1.21.1 で直りました。

**v1.20.0** の実務的な機能は次のとおりです。

- Gateway API **`ListenerSet` アルファ** 対応（`XListenerSets` ゲート、#8394）。Gateway の TLS リスナーとは別にリスナーを追加する新しいリソースです。
- **Azure Private DNS** 対応: `spec.acme.dns01.azureDNS.zoneType: AzurePrivateZone`（既定 `AzurePublicZone`、実験的、#8494）。
- すべてのコンテナに **NetworkPolicy** を有効にする Helm フラグ（#8370）、任意のサイドカーを入れる `extraContainers`（#8355）、`startupapicheck` の `imagePullSecrets`（#8186）。
- Gateway API と ACME で `parentRefs` が必須でなくなり、`OtherNames` がベータへ昇格、PEM デコードのサイズ制限設定（#7642）、HTTP-01 の IPv6 Host ヘッダ修正（#8424）、DNS 応答の順序キャッシュによるコントローラパニック（MODERATE）の修正（#8469）。

### 3.4 必ず適用するセキュリティパッチ

| パッチ | 影響バージョン | 修正バージョン | 内容 |
|---|---|---|---|
| [`GHSA-8rvj-mm4h-c258`](https://github.com/cert-manager/cert-manager/security/advisories/GHSA-8rvj-mm4h-c258)（HIGH） | v1.20.3・v1.21.0 より前 | **v1.20.3**、v1.19.6、v1.21.0 | `cert-manager-edit` 集約 ClusterRole が ACME `Challenge` の作成と `Order` の作成・patch・update を許可していました。ネームスペースのユーザーが `ClusterIssuer` を指す `Challenge` を直接作ると、攻撃者が選んだ solver 設定で cert-manager が `ClusterIssuer` ネームスペースの資格情報を読み込み、`dnsZones`・`dnsNames`・`matchLabels` のセレクタを回避できました。`acme-dns` では DNS 資格情報が攻撃者のエンドポイントへ漏れる可能性がありました。Challenge の `patch`・`update` は詰まった finalizer の削除用に残り、Challenge/Order を直接作るツールがある場合は権限を明示的に付与する必要があります。 |
| eMudhra CA の侵害（CVE-2026-111943） | v1.20.5・v1.21.3 より前 | **v1.20.5**、**v1.21.3** | 侵害された中間 CA の下の **「emSign ECC Root CA - G3」** を信頼していました。v1.20.5・v1.21.3 は Debian 13 ベースイメージへ移り G3 と「AAA Certificate Services」を外し、Go 1.26.10 の `crypto/x509` で侵害中間 CA を経由するチェーンを拒否します。trust-manager **v0.26.0**（既定 CA バンドルを差し替え。旧チャートは `defaultPackageImage.tag` を `20250419-deb13u1.0` 以上に）、approver-policy v0.29.0、istio-csr v0.19.1、csi-driver v0.16.1、csi-driver-spiffe v0.15.1、google-cas-issuer v0.14.0、openshift-routes v0.12.0、cmctl v2.6.2 も同時に出ています。`useDefaultCAs: true` の `Bundle` がある場合は trust-manager と既定 CA パッケージを一緒に上げます。 |
| HTTP/2・依存関係の CVE 多数 | v1.20.4 以下 | **v1.20.5** | `golang.org/x/net` v0.60.0（CVE-2026-78669・78659・78660・78663・97032、HTTP/2 5 件）、`x/crypto` v0.57.0（CVE-2026-56855・78662）、`go-jose` v4.1.6（CVE-2026-116587）、OTel exporter 1.45.0 |
| `net/http` CVE-2026-97054 | v1.21.3 以下 | **v1.21.4** | Go 標準ライブラリ `net/http`（GO-2026-6859）。cert-manager v1.21 を Go モジュールとして import するプロジェクトは Go 1.27 が必要です。 |

### 3.5 cert-manager → Secret → ワークロードのチェーン

cert-manager が作るのは結局 `kubernetes.io/tls` Secret 一つです。その Secret を誰がどう取り込むかが、無停止ローテーションの半分です。

```mermaid
flowchart TD
  ISS["Issuer / ClusterIssuer<br/>ACME · CA · Vault"] --> CR["CertificateRequest"]
  CR --> ORD["Order"]
  ORD --> CH["Challenge<br/>HTTP-01 / DNS-01"]
  CH --> SOL["solver Pod または DNS レコード"]
  CR --> ARI["renewalInfo (RFC 9773)<br/>ACMEUseARI アルファ"]
  CR --> SEC["Secret<br/>tls.crt · tls.key · ca.crt"]
  SEC --> SHIM["Ingress / Gateway / ListenerSet shim"]
  SEC --> SB["Spring Boot PEM バンドル<br/>reload-on-update"]
  SEC --> ENV["Envoy SDS または watched_directory"]
  SEC --> NGN["NGINX + リローダー"]
  CA["trust-manager Bundle"] --> TM["ConfigMap / Secret<br/>ca.crt"]
  TM --> SB
  TM --> ENV
```

- **Ingress・Gateway・ListenerSet shim** は TLS Secret を参照するリソースから Certificate を作り、ingress-nginx などのコントローラが Secret の変更を監視してリロードします。
- **ファイルとしてマウントするアプリケーション**（Spring Boot、Envoy、NGINX）は、Secret が更新されても自分で読み直す必要があります。5 章で扱います。
- **信頼バンドル（CA 証明書）** は同じ Secret ではなく trust-manager の `Bundle` で配布します。`Bundle` はクラスタスコープで、ソースは trust-manager ネームスペースの Secret/ConfigMap・`inLine`・`useDefaultCAs`、ターゲットは全ネームスペースの ConfigMap（既定）またはオプトインした Secret です。

### 3.6 オブザーバビリティとアラート

- v1.19 で追加された `certmanager_certificate_challenge_status` で Challenge の段階を確認できます（#7736）。
- v1.19 で ACME クライアントメトリクスの `path` ラベルが削除され、**`action`** ラベルが入りました（#8109）。対象は `certmanager_http_acme_client_request_count` と `certmanager_http_acme_client_request_duration_seconds` です。`path` を使っていたダッシュボード・アラートは空になるので、アップグレード前に `action` へ変えます。値がないリクエストは `unnamed_action` です。
- v1.19 で `CAInjectorMerging` フィーチャーがベータに上がり既定で有効です（#8017）。`ca-injector` は既存の `ca.crt` を上書きせずマージします。
- v1.19.0 はアップグレード直後に不要な再発行が起きる不具合があるため **v1.19.1 以上** を使います（#8158）。
- v1.22 の `certmanager_build_info`（#9552）でコントローラ・webhook・cainjector のバージョンを一目で確認できます。

アラートは三つを見ます。① `Certificate` の `Ready` が `True` でない時間、② `status.renewalTime` を過ぎても `status.notAfter` が更新されない場合、③ `status.notAfter` までの残りが有効期間の 1/3 未満の場合。ARI ゲートを有効にしたなら `status.acme.ari.lastError` も見ます。

## 4. TLS 1.3・mTLS と無停止 CA ローテーションのランブック

### 4.1 TLS 1.3 の実務設定

TLS 1.3 はハンドシェイクを 1-RTT に縮め、AEAD 暗号スイートを三つだけ使います。`TLS_AES_128_GCM_SHA256`、`TLS_AES_256_GCM_SHA384`、`TLS_CHACHA20_POLY1305_SHA256` で、制約環境向けに `TLS_AES_128_CCM_SHA256` があります。鍵交換は X25519・P-256・P-384 などで、最新のブラウザと OpenSSL 3.5 以上はハイブリッド耐量子鍵交換（X25519MLKEM768）を提示しますが、これも TLS 1.3 でのみ交渉されます。

注意すべきは、**NGINX の `ssl_ciphers` や Envoy の `cipher_suites` は TLS 1.3 には適用されない** ことです。どちらも TLS 1.2 以下用です。

- **NGINX**: `ssl_protocols TLSv1.2 TLSv1.3;`（1.23.4 から TLSv1.3 が既定で含まれます）。TLS 1.3 のスイートを明示するには、OpenSSL コマンドを渡す `ssl_conf_command Ciphersuites TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256;` を使います。TLS 1.2 用の `ssl_ciphers` は ECDHE と AEAD だけに絞ります。
- **セッション再開**: TLS 1.3 の再開はセッションチケット（PSK）の上にあります。`ssl_session_tickets off` はチケットを切って再開を防ぎます（遅延は増えますがチケット鍵管理の負担が消えます）。有効にしておくなら `ssl_session_ticket_key` で鍵をローテーションし、`ssl_session_cache shared:SSL:10m` を使います。
- **0-RTT アーリーデータ**: `ssl_early_data on` はリプレイ攻撃にさらされます。有効にするなら `$ssl_early_data` を見て、非冪等リクエストに `425 Too Early` を返します。
- **OCSP stapling の代わりに CRL・短命証明書**: 1.3 節のとおり Let's Encrypt 証明書には OCSP URL がありません。`ssl_stapling` は他の CA の証明書にだけ意味があります。クライアント証明書の失効には `ssl_crl` を使いますが、nginx は **設定を読むときだけ** そのファイルを読み込みます。
- **Envoy**: `tls_params.tls_minimum_protocol_version: TLSv1_3` で下限を上げます。`alpn_protocols: ["h2", "http/1.1"]` を忘れると HTTP/2 が交渉されません。証明書は SDS（`tls_certificate_sds_secret_configs`）で受け取ればハンドシェイクを切らずに差し替わり、ファイルなら `DataSource` の `watched_directory` で変更を検知させます。

### 4.2 mTLS の導入: 証明書の用途とアイデンティティ・認可

mTLS はサーバー証明書に加えて **クライアント証明書** で接続相手のアイデンティティを確認します。導入前に三つを決めます。

1. **誰が署名するか**: Kubernetes 内部通信は公開 CA ではなくプライベート CA です。cert-manager の `ClusterIssuer` の CA タイプ（`spec.ca.secretName` にルート/中間 CA の `tls.crt`・`tls.key`）で中間 CA を作り、ワークロードの `Certificate` をそれで署名します。サービスメッシュ（Istio）を使うなら、コントロールプレーンがワークロード証明書を自動で発行・ローテーションします（既定 TTL 24 時間、`proxyMetadata.SECRET_TTL` で調整、最大 90 日）。SPIFFE/SPIRE も同じ役割です。
2. **用途（Extended Key Usage・Key Usage）**: サーバー証明書は `server auth`、クライアント証明書は `client auth` と `digital signature` です。cert-manager v1.22 から ECDSA・Ed25519 では `spec.usages` を空にしても `key encipherment` を入れないので、RFC 8813・8410 に沿っています。RSA クライアント証明書に `key encipherment` が要るのは、TLS 1.2 の RSA 鍵交換を使う相手があるときだけです。
3. **アイデンティティをどこから読むか**: CN はレガシーです。**SAN URI**（例: `spiffe://prod.example.com/ns/payments/sa/ledger`）や SAN DNS 名をアイデンティティにし、アプリケーションはチェーン検証に加えて **許可した SAN URI・EKU** を確認します。NGINX は `$ssl_client_s_dn`・`$ssl_client_verify`、Envoy は検証結果と `match_typed_subject_alt_names` で SAN を固定できます。

**認証 ≠ 認可** です。mTLS で「この接続は payments/ledger だ」と分かるだけであり、そのサービスが何をしてよいかは別のポリシーです。Spring Security の `hasAuthority`・OPA・RBAC でリソース・メソッド単位の権限を決めます（5.4 節）。

段階的な移行は「要求するが強制しない」から始めます。

- NGINX: `ssl_verify_client optional;` と `ssl_client_certificate` でクライアント証明書を要求・検証し、アプリケーションや location で `$ssl_client_verify != SUCCESS` を拒否します。そのうえで `ssl_verify_client on;` に上げます。
- Istio: `PeerAuthentication` を `PERMISSIVE`（既定）に置き、ワークロード・ネームスペース単位で `STRICT` へ昇格します（`portLevelMtls` で特定ポートだけ例外に）。出力側は既定の Auto mTLS があり、明示するなら `DestinationRule` の `trafficPolicy.tls.mode: ISTIO_MUTUAL` です。
- `STRICT` にすると非 mesh クライアントや証明書のない cron ジョブがすぐ切れます。先にメトリクス・ログで非 mTLS リクエストを 0 にしてから上げます。

### 4.3 NGINX・Envoy の設定例

**NGINX** — TLS 1.3、mTLS（移行期間は `optional`）、上流の TLS 検証をまとめた例です。

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name api.example.com;

    ssl_certificate     /etc/tls/server/tls.crt;
    ssl_certificate_key /etc/tls/server/tls.key;

    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_ciphers ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-RSA-CHACHA20-POLY1305;
    ssl_conf_command Ciphersuites TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256;
    ssl_prefer_server_ciphers off;
    ssl_session_tickets off;
    ssl_session_cache shared:SSL:10m;

    # 移行期間: 要求するがなくても通す。後で on に切り替える
    ssl_client_certificate /etc/tls/clients/ca-bundle.crt;
    ssl_verify_client optional;
    ssl_verify_depth 3;
    ssl_crl /etc/tls/clients/ca.crl;

    location /internal/ {
        if ($ssl_client_verify != SUCCESS) { return 401; }
        proxy_pass https://ledger:8443;
        proxy_ssl_verify on;
        proxy_ssl_trusted_certificate /etc/tls/upstream/ca.crt;
        proxy_ssl_name ledger.internal;
        proxy_ssl_server_name on;
    }
}
```

`ssl_certificate`・`ssl_crl`・`ssl_client_certificate` のファイルを **nginx が自動で読み直すことはありません**。cert-manager の Secret をボリュームとしてマウントしたなら、ファイルが変わった後に `nginx -s reload` が必要です。ingress-nginx などのコントローラは Secret の監視でリロードしてくれますが、自分で起動した nginx にはリローダー（stakater/reloader のようなエージェント・サイドカーなど）か独自の監視スクリプトが要ります。

**Envoy** — 下流（Downstream）は TLS 1.3 でクライアント証明書必須、上流（Upstream）は SDS でワークロード証明書を受け取る例です。

```yaml
static_resources:
  listeners:
  - name: ingress
    filter_chains:
    - transport_socket:
        name: envoy.transport_sockets.tls
        typed_config:
          "@type": type.googleapis.com/envoy.extensions.transport_sockets.tls.v3.DownstreamTlsContext
          require_client_certificate: true
          common_tls_context:
            tls_params:
              tls_minimum_protocol_version: TLSv1_3
              tls_maximum_protocol_version: TLSv1_3
            alpn_protocols: ["h2", "http/1.1"]
            tls_certificate_sds_secret_configs:
            - name: server-cert
              sds_config:
                resource_api_version: V3
                api_config_source:
                  api_type: GRPC
                  transport_api_version: V3
                  grpc_services:
                  - envoy_grpc:
                      cluster_name: sds_server
            validation_context:
              trusted_ca:
                filename: /etc/tls/clients/ca.crt
                watched_directory:
                  path: /etc/tls/clients
              match_typed_subject_alt_names:
              - san_type: URI
                matcher:
                  exact: "spiffe://prod.example.com/ns/payments/sa/ledger"
  clusters:
  - name: ledger
    transport_socket:
      name: envoy.transport_sockets.tls
      typed_config:
        "@type": type.googleapis.com/envoy.extensions.transport_sockets.tls.v3.UpstreamTlsContext
        common_tls_context:
          tls_params:
            tls_minimum_protocol_version: TLSv1_3
          alpn_protocols: ["h2"]
          tls_certificate_sds_secret_configs:
          - name: client-cert
            sds_config:
              path: /etc/envoy/sds.yaml
          validation_context:
            trusted_ca:
              filename: /etc/tls/upstream/ca.crt
            watched_directory:
              path: /etc/tls/upstream
```

SDS（Secret Discovery Service）で配布すれば、証明書が変わっても Envoy はハンドシェイクを切らずに新しい秘密を受け取ります。ファイルの場合は `watched_directory` がないと **設定を読み直すまで古い証明書を使い続けます**。`validation_context` と `validation_context_sds_secret_config` は同時に指定できず、組み合わせるには `combined_validation_context` を使います（動的な値が単一フィールドを上書きし、繰り返しフィールドは連結、真偽値は OR）。

### 4.4 ルート CA の 4 段階無停止ローテーション

内部 PKI は通常三層です。**ワークロード（leaf）証明書**（時間〜日、Istio は 24 時間、公開証明書は 45 日）、**中間 CA**（数か月〜数年）、**ルート CA**（数年〜10 年）。leaf と中間 CA のローテーションは、サーバーがチェーンに中間 CA を一緒に送ればおおむね透過的です。クライアントはルートだけ信頼すればよいからです。難しいのは **ルート CA** です。すべてのクライアントの信頼ストアにルートが入っているので、ルートを替えるには「まず全員に新しいルートを信頼させてから」でないと「古いルートを外せない」のです。

```mermaid
flowchart TD
  S1["1. 二重信頼バンドルを配布<br/>旧ルート + 新ルート"] --> G1{"すべての信頼ストアに<br/>新ルートがあるか?"}
  G1 -- "いいえ" --> S1
  G1 -- "はい" --> S2["2. 新ルートで署名した中間 CA に切替<br/>新しい leaf を発行開始"]
  S2 --> G2{"旧ルートのチェーンが<br/>0 になったか?"}
  G2 -- "いいえ: leaf 最大期間以上待つ" --> S2
  G2 -- "はい" --> S3["3. 旧ルートを外したバンドルを配布"]
  S3 --> G3{"ハンドシェイクエラー 0、<br/>猶予期間が過ぎたか?"}
  G3 -- "いいえ" --> S3
  G3 -- "はい" --> S4["4. 旧ルート鍵を破棄<br/>ロールバックバンドルを削除"]
```

1. **二重信頼バンドルの配布**: 新しいルート証明書を既存のルートと一緒にすべての信頼ストアへ入れます。trust-manager `Bundle` の `sources` に旧・新ルートの Secret を両方入れ、`target` で ConfigMap/Secret を全ネームスペースへ同期します。取り込み経路は消費者ごとに違います。Spring Boot は `reload-on-update` で静かに読み直し、Envoy は SDS か `watched_directory`、NGINX はリローダー、外部パートナーは変更通知と確認が必要です。**すべての消費者が新しいルートの指紋を持っているか** を `openssl` の指紋比較やファイルハッシュで確認してから次へ進みます。
2. **中間 CA の切り替え**: 新しいルートで署名した新しい中間 CA を作り、その中間 CA で leaf を発行し始めます。既存の leaf は旧ルートのチェーンで引き続き有効です（1 段目でクライアントが旧・新ルートの両方を信頼しているため）。古い証明書を失効させる必要はありません。
3. **待機と確認**: **leaf の最大有効期間 + 余裕** だけ待って、旧ルートのチェーンの leaf が自然に期限切れになるようにします。公開証明書なら 47 日以上、Istio のワークロードなら 24 時間以上です。ハンドシェイク失敗率、証明書検証エラー、`openssl s_client` のサンプリングやメトリクスで旧ルートチェーンの使用量が 0 か確認します。残っていれば、長時間の接続・手動設定のサーバー・cron ジョブを探します。
4. **旧ルートの除去と破棄**: 旧ルートを外したバンドルを配布し、猶予期間エラーを見守ります。その後、旧ルートの秘密鍵とロールバック用バンドルを削除します。削除前のバンドルは、戻す必要が出たときのために別に保管しておきます。

- `Bundle` の例です。
  ```yaml
  apiVersion: trust.cert-manager.io/v1alpha1
  kind: Bundle
  metadata:
    name: internal-root-ca
  spec:
    sources:
    - secret:
        name: root-ca-old
        key: tls.crt
    - secret:
        name: root-ca-new
        key: tls.crt
    target:
      configMap:
        key: ca.crt
      additionalFormats:
        pkcs12:
          key: ca.p12
  ```
- `useDefaultCAs: true` を使うバンドルは公開ルートも一緒に配布します。eMudhra のように公開ルートが変わるときは既定 CA パッケージのイメージも上げます（3.4 節）。
- 中間 CA のローテーションはルートがそのままなので、チェーンに中間 CA を一緒に送れば足ります。新旧の中間 CA を重ねて署名する期間を置き、短く終わらせます。ワークロード leaf のローテーションは、SDS・`reload-on-update` のような自動経路があるかどうかに尽きます。

## 5. Spring Boot SslBundles のホットリロードとアウトバウンドプールの罠

### 5.1 SslBundles でサーバー mTLS を構成する

Spring Boot は `spring.ssl.bundle.*` で PEM・JKS バンドルを定義し、組み込みサーバー（Tomcat・Netty）・`RestClient`・Kafka・Redis などに名前で付けます。

```yaml
server:
  port: 8443
  ssl:
    bundle: web
    client-auth: need   # none | want | need
  http2:
    enabled: true

spring:
  ssl:
    bundle:
      pem:
        web:
          reload-on-update: true
          keystore:
            certificate: "file:/etc/tls/server/tls.crt"
            private-key: "file:/etc/tls/server/tls.key"
          truststore:
            certificate: "file:/etc/tls/clients/ca.crt"
        upstream:
          reload-on-update: true
          truststore:
            certificate: "file:/etc/tls/upstream/ca.crt"
```

- `keystore` はサーバーが提示する証明書と鍵、`truststore` はクライアント証明書を検証する CA です。`server.ssl.client-auth: need` はクライアント証明書を要求し、`want` はあれば受け取ります。
- 値はファイルパス（`file:` で始まる）、`classpath:`、`base64:`、または `BEGIN`/`END` を含む PEM 文字列そのものです。Kubernetes の Secret をマウントしたなら `file:/etc/tls/...` を使います。jar 内の `classpath:` はローテーションされません。
- 環境変数でバンドル名を渡すと、名前は小文字に変換されます。
- `server.ssl.client-auth` の既定は `none` で、`need` のときに truststore がないと起動時に検証が失敗します。

### 5.2 reload-on-update とファイル監視

- `spring.ssl.bundle.pem.<name>.reload-on-update: true` を有効にすると、ファイル監視がそのバンドルのファイルを見て、変われば読み直します。**静穏期間（quiet period）** は `spring.ssl.bundle.watch.file.quiet-period` で、既定は `10s` です。cert-manager や kubelet がファイルを書きかけの瞬間に読み直さないようにします。
- ドキュメント上、**リロード対応コンポーネントは Tomcat と Netty の組み込みウェブサーバーの二つ** です。すでに開いている接続は古い証明書を使い続け、**新しい接続から** 新しい証明書を使います。
- ファイル監視は symlink を追います。certbot の `/etc/letsencrypt/live/...` も、Kubernetes Secret の projected ボリュームの `..data` symlink 差し替えも検知されます。ただし kubelet が Secret をディスクへ反映する周期だけ遅れます。
- リロードが文書化されているのは **組み込みウェブサーバーだけ** です。アウトバウンドクライアント・Kafka・DB 接続プールは自動では作り直されません（5.3 節）。

### 5.3 アウトバウンド接続の罠

`SslBundles.getBundle("upstream")` はその時点のバンドルを返し、`createSslContext()` はその瞬間の鍵・信頼ストアで `SSLContext` を作ります。そこから次のような罠が生まれます。

- **`SSLContext` をフィールドにキャッシュ**: 起動時に一度だけ作って持っておくと、バンドルがリロードされてもアウトバウンドは古い信頼ストアと古いクライアント証明書を使い続けます。
- **コネクションプールの長時間接続**: JDK `HttpClient`・Apache HttpClient・Reactor Netty・HikariCP・Kafka クライアント・AWS SDK は接続を保ちます。交渉済みの TLS セッションは接続が閉じるまでそのままです。サーバー証明書のローテーションなら既存接続は期限まで有効ですが、**CA（信頼ストア）のローテーション** では新しい接続が新しい `SSLContext` を使うよう、クライアントを作り直すかプールを空けます。この問題は [タイムアウトとコネクションプール実践設計](/ja/posts/timeout-and-connection-pool-design/) で扱ったプール寿命・アイドル整理と同じです。
- **Spring が作ってくれるクライアント**: `RestClientSsl.fromBundle("upstream")` や `HttpClientSettings.ofSslBundle(sslBundles.getBundle("upstream"))` はビルド時点のバンドルで `ClientHttpRequestFactory` を作ります。バンドルが後で変わってもそのファクトリは作り直されないので、信頼ストアのローテーションは再起動・ロールアウトかクライアント再生成で反映します。例は次のとおりです。

  ```java
  @Service
  public class LedgerClient {
      private final RestClient restClient;

      public LedgerClient(RestClient.Builder builder, SslBundles sslBundles) {
          HttpClientSettings settings = HttpClientSettings
              .ofSslBundle(sslBundles.getBundle("upstream"))
              .withReadTimeout(Duration.ofSeconds(2));
          ClientHttpRequestFactory factory =
              ClientHttpRequestFactoryBuilder.detect().build(settings);
          this.restClient = builder.baseUrl("https://ledger.internal:8443")
              .requestFactory(factory).build();
      }
  }
  ```

- **Kafka・Redis**: `spring.kafka.ssl.bundle`（Spring Boot 3.2 以上）と `spring.data.redis.ssl.bundle` はクライアント生成時にバンドルを適用します。既存のプロデューサー・コンシューマー・コネクションは `SSLContext` を作り直さないので、CA ローテーションはローリング再起動で反映します。[Graceful Shutdown 実践設計](/ja/posts/graceful-shutdown-design/) の終了手順と [Spring Boot Docker イメージ最適化](/ja/posts/spring-boot-docker-image-optimization/) のステートレスなロールアウトが安全網です。
- **検証**: サーバーは `openssl s_client -connect host:8443 -showcerts -tls1_3 </dev/null` で実際に提示される証明書と TLS バージョンを確認し、クライアントは `curl --cert client.crt --key client.key --cacert ca.crt https://host:8443/` や JVM の `-Djavax.net.debug=ssl:handshake` でどのバンドルが使われているかを見ます。

### 5.4 mTLS Principal のマッピングと認可

Tomcat がクライアント証明書を検証すると、チェーンは `javax.servlet.request.X509Certificate` のリクエスト属性（Jakarta）で取得でき、Spring Security は `http.x509(...)` で `X509Authentication` に変換します。

```java
@Bean
SecurityFilterChain security(HttpSecurity http) throws Exception {
    return http
        .authorizeHttpRequests(auth -> auth
            .requestMatchers("/internal/ledger/**").hasAuthority("SCOPE_ledger.write")
            .anyRequest().denyAll())
        .x509(x -> x
            .subjectPrincipalRegex("^$") // CN ではなく下の抽出器を使う
            .x509PrincipalExtractor(new SanUriPrincipalExtractor()))
        .build();
}
```

- `subjectPrincipalRegex` の既定は CN を読みます。CN はレガシーで重複しうるので、**SAN URI をそのまま principal 名** として返す `X509PrincipalExtractor` を置きます。
- 検証済みの証明書でも権限ではありません。SAN のサービス名をスコープ・ロールにマッピングする表を用意し、`hasAuthority` や OPA で検査します。人の認証は [OAuth 2.0 と OIDC の実践設計](/ja/posts/oauth2-oidc-pkce-bff-design/) の方式と混ぜません。
- 証明書のローテーション中は旧・新のクライアント証明書が両方有効である必要があります。信頼ストアが二重バンドルでサーバーが `client-auth: want` の期間（4.4 節の 1〜2 段目）は両方が通ります。

## 6. CoreDNS・ECH のトラブルシューティングとチェックリスト

### 6.1 ndots:5 — 外部ドメインの照会が 8 回出る理由

Kubernetes は Pod の `/etc/resolv.conf` を次のように書きます。

```text
nameserver 10.96.0.10
search <namespace>.svc.cluster.local svc.cluster.local cluster.local
options ndots:5
```

`ndots:5` は「ドットが 5 個未満なら、絶対名（FQDN）より先に検索ドメインを付けて試す」という意味です。外部 API の `api.stripe.com` はドットが 2 個しかないので、リゾルバはこの順に試します。

1. `api.stripe.com.<namespace>.svc.cluster.local`
2. `api.stripe.com.svc.cluster.local`
3. `api.stripe.com.cluster.local`
4. `api.stripe.com.`

各名で A と AAAA を照会すると **最大 8 個の UDP パケット** が出て、前の三つは当然 NXDOMAIN です。glibc 既定の `timeout:5 attempts:2` なら、応答が遅いとき遅延が秒単位に膨らみます。この無駄な照会は CoreDNS とノードの conntrack・UDP ポートも消費します。

解決策は三つです。

- **`dnsConfig` で `ndots` を下げる**: `options: [{name: ndots, value: "2"}]`。`api.stripe.com`（ドット 2 個）はすぐ FQDN として照会され 2 パケットで済み、`payments.svc`（ドット 1 個）のような内部サービス名は検索ドメインを先に付けて引き続き引けます。`ndots: 1` まで下げると `payments.svc` が FQDN として先に照会されて内部名が解決できなくなるので、アプリが使う名前のドット数を見て 2 か 3 を選びます。
- **エンドポイントを FQDN に**: HTTP クライアントのベース URL を `https://api.stripe.com./` のように末尾ドット付きにすると検索拡張を飛ばせます。ただし Host/SNI にもドットが付き、証明書や仮想ホストが拒否するサーバーがあるので試してから使います。
- **NodeLocal DNSCache**: 各ノードの `169.254.20.10`（リンクローカル、既定値）でキャッシュエージェントを動かし、Pod がノードのキャッシュへ直接行くようにします。ClusterIP の DNAT・conntrack を減らし、導入チャートはたいてい `ndots: 3` を注入します。

### 6.2 Negative Caching と TTL の不一致

RFC 2308 に従い、NXDOMAIN・NODATA のような否定応答もキャッシュされます。CoreDNS の `cache` プラグインの既定は **正常応答が最大 3600 秒、否定応答（denial）が最大 1800 秒、最小 5 秒** です。

```corefile
. {
    cache 300 {
        denial 9984 60 5     # 否定応答は最大 60 秒にする
        serve_stale 1h
        servfail 5s
    }
    forward . /etc/resolv.conf
}
```

- `cache 300` は上限であり下限ではありません。**TTL を延ばしません**。上流が 30 秒 TTL で返したレコードは `cache 600` でも 30 秒しかキャッシュされません。逆に `MINTTL`（既定 5）は短い TTL を最低 5 秒まで延ばします。
- `servfail` は既定 5 秒キャッシュされ（最大 5 分、0 で無効）、`serve_stale` は上流障害時に期限切れエントリを既定 1 時間まで返します。障害には強い一方、フェイルオーバー中に古いアドレスを返し続ける原因になります。
- `keepttl` は残り TTL を減らさず元の TTL をそのまま返すオプションですが、CoreDNS が権威サーバーでないキャッシュ用途では文書が勧めていません。下流のキャッシュが古い回答を長く持ち続けます。

よくある誤解を整理します。**CoreDNS のキャッシュ上限が上位権威サーバーの TTL より大きくても、CoreDNS が TTL を延ばしてキャッシュすることはありません**。レコード TTL が 60 秒なら 60 秒のキャッシュです。フェイルオーバーやブルーグリーン切替の後に古いアドレスが残る本当の原因は別にあります。

1. `keepttl`・`serve_stale` のような CoreDNS のオプション。
2. **クライアント側のキャッシュ**: JVM の `InetAddress` キャッシュは既定で成功 30 秒、失敗 10 秒です。`networkaddress.cache.ttl` を `-1` にしたイメージもあります。コネクションプールの接続が長く生きていると、DNS の TTL と無関係に古い IP へ繋ぎ続けます。
3. マネージド DNS・プロキシ・CDN のキャッシュと、レコード自体に設定した TTL。

ですから権威レコードの TTL は望むフェイルオーバー時間（例: 30〜60 秒）にし、クライアントが引き直すよう `networkaddress.cache.ttl` とプールのアイドル時間を合わせます。[Kubernetes Probe とリソース制限の実践設計](/ja/posts/k8s-probes-and-resources-design/) の `startupProbe`・`readinessProbe` の失敗メッセージに `no such host` が見えたら、まず DNS を疑います。

**新規レコードと NXDOMAIN キャッシュ** も同じ根です。ワイルドカード `*.apps.example.com` の DNS を作る前に新しい Pod が上がり、startup probe が `no such host` を受けると、CoreDNS はその NXDOMAIN を最大 1800 秒キャッシュしました。DNS レコードを作った後も、新しい Pod は正常なのに、既存の Pod やノードのキャッシュがその NXDOMAIN を持っていて失敗することがあります。

- レコードを **先に** 作り、その後にワークロードを上げます。GitOps なら DNS リソースを Pod より前の sync wave に置きます。
- 変わりやすいゾーンは `denial` TTL を 60 秒以下に下げるか、`disable denial <zone>` で否定キャッシュを切ります。
- ブルーグリーンやカナリアのようにリビジョンごとに名前が変わるデプロイは、新しい名前を作って NXDOMAIN キャッシュと衝突しないようにします（[Kubernetes HPA・KEDA・Karpenter](/ja/posts/k8s-autoscaling-hpa-keda-karpenter-design/) で増える Pod も同様です）。
- probe の `failureThreshold`・`periodSeconds` が DNS 伝播の遅れを吸収するようにし、DNS の失敗を「サービス異常」と区別して通知します。

### 6.3 ECH（Encrypted Client Hello）の罠

TLS 1.3 はハンドシェイクの大半を暗号化しますが、**SNI は平文** です。ECH は RFC 9849（TLS Encrypted Client Hello）として、SNI や ALPN などの機微なフィールドを暗号化する拡張です。

- 構造: クライアントは実ホスト名の入った `ClientHelloInner` を HPKE で暗号化し、`ClientHelloOuter` の中に入れます。`ClientHelloOuter` の SNI は公開名（`publicName`）で、拡張タイプ **`0xfe0d`**（`encrypted_client_hello`）が平文で見えます。
- 設定配布: サーバーは `HTTPS` DNS レコード（RFC 9460、タイプ 65）の `ech` SvcParameter で ECHConfigList を広告します。クライアントは HTTPS レコードと DoH/DoT/DoQ のような暗号化 DNS で設定を受け取ります。DNS を平文で引くと観測者にはホスト名が見えてしまうので、ECH は暗号化 DNS と一緒に使って初めて意味があります。
- 拒否の扱い: サーバーが ECH を復号できないと `ClientHelloOuter` でハンドシェイクを完了します（ECH 拒否）。クライアントは更新された設定で再試行します。
- 匿名性の集合: ECH は同じ `publicName`・同じ IP・同じ TLS 設定を共有するサーバーの間で対象を隠します。宛先 IP は隠せません。

実務でぶつかるのは「機能が有効にならない」よりも **中間機器が ECH を見て接続を切る** ことです。TCP/443 の DPI ミドルボックスが ClientHello に `0xfe0d` 拡張が見える、または outer SNI がポリシー外だと、TCP RST を注入したり TLS 警告を返したりする事例があります。QUIC/HTTP3 は ClientHello が QUIC Initial パケットのなかに入り UDP/443 で行くため、こうしたミドルボックスを迂回できることが多いです（QUIC Initial は接続 ID から鍵を導けるので DPI も解析できますが、TCP 用の DPI はふつう UDP を見ません）。

診断の順序は次のとおりです。

1. `HTTPS` レコードと `ech=` 値があるか確認します。なければサーバーが ECH を広告していません。
2. クライアントが暗号化 DNS（DoH など）を使い、TLS 1.3 を交渉しているか確認します。ECH は TLS 1.3 専用です。
3. TCP/443 では **ClientHello の直後に接続がリセット** されるのに UDP/443（HTTP/3）では動くか比較します。そうなら経路の DPI・ファイアウォールが ECH を止めています。
4. 遮断環境でのポリシーを決めます。ECH をあきらめて SNI を見せるか、HTTP/3 を優先するか、利用者にネットワーク変更を案内するかはサービスの判断です。クライアントは ECH 拒否時は ECH なしで再試行しますが、そもそも RST が返ると再試行もできません。
5. サーバー側では `publicName` の証明書が有効か、ECHConfig の `config_id`・鍵ローテーション周期と HTTPS レコードの TTL が合っているか確認します。鍵を替えているのに DNS TTL が長いと、クライアントが古い設定で失敗します。

### 6.4 診断フロー

```mermaid
flowchart TD
  START["サービス呼び出しの失敗"] --> Q1{"DNS 参照の失敗?<br/>no such host"}
  Q1 -- "はい" --> Q2{"外部ドメインで<br/>検索拡張の照会が見えるか?"}
  Q2 -- "はい" --> R1["dnsConfig ndots:2<br/>または FQDN の末尾ドット"]
  Q2 -- "いいえ" --> Q3{"新規レコードなのに<br/>NXDOMAIN がキャッシュされたか?"}
  Q3 -- "はい" --> R2["denial TTL を縮小<br/>レコード先作成・probe に余裕"]
  Q3 -- "いいえ" --> R3["CoreDNS forward・プラグイン<br/>servfail 5 秒キャッシュを確認"]
  Q1 -- "いいえ" --> Q4{"TCP 443 が<br/>ClientHello 直後にリセット?"}
  Q4 -- "はい" --> Q5{"ClientHello に<br/>ECH 0xfe0d 拡張があるか?"}
  Q5 -- "はい" --> R4["ECH ミドルボックス遮断<br/>HTTP/3 UDP 443 と比較"]
  Q5 -- "いいえ" --> R5["SNI・証明書<br/>ファイアウォールポリシーを確認"]
  Q4 -- "いいえ" --> R6["TLS ハンドシェイクログ<br/>チェーン・アラート・信頼バンドルを確認"]
```

### 6.5 導入・運用チェックリスト

**証明書の有効期間・ACME**

- [ ] 更新周期から 60・80・83 日のハードコードをなくし、ARI または有効期間の約 2/3（`renewBeforePercentage: 33`）で更新する。
- [ ] `spec.acme.profile` で `tlsserver`・`shortlived` のどちらを使うか決め、Let's Encrypt ディレクトリの `meta.profiles` と照合した。
- [ ] 2027-02-10（64 日）・2027-03-15（100 日）・2028-02-16（45 日）の移行を監視・runbook のカレンダーに入れた。
- [ ] OCSP stapling・OCSP Must-Staple に頼る設定を整理し、CRL・短命証明書の体系に移した。
- [ ] `notAfter`・更新時刻基準のアラートと更新失敗のアラートがある。6 日証明書なら更新失敗はそのまま障害だ。

**cert-manager**

- [ ] v1.20.5・v1.21.4・v1.22.0 のいずれかで、1.21.0・1.19.0 のような `.0` バージョンをそのまま使っていない。
- [ ] `cert-manager-edit` を使うネームスペースユーザーと Challenge/Order を直接作るツールを点検した（`GHSA-8rvj-mm4h-c258`）。
- [ ] trust-manager と `useDefaultCAs` バンドルが eMudhra パッチ（v0.26.0 以上）を反映している。
- [ ] v1.22 へのアップグレード前に ECDSA の `size`・`spec.usages`・`literalSubject`・固定 solver イメージ・削除された Helm 値を点検した。
- [ ] `path` → `action` のメトリクスラベル変更をダッシュボード・アラートに反映した。
- [ ] `Ready`・`renewalTime`・`notAfter`・`status.acme.ari.lastError` を見ている。

**TLS 1.3・mTLS・CA ローテーション**

- [ ] TLS 1.3 の下限と ALPN（`h2`）を設定し、TLS 1.2 用の `ssl_ciphers` を分けた。
- [ ] サーバー証明書は `server auth`、クライアント証明書は `client auth`・`digital signature`、SAN URI をアイデンティティにした。
- [ ] `optional`/`PERMISSIVE` → `on`/`STRICT` の前に非 mTLS の呼び出しを 0 にした。
- [ ] ルート CA の 4 段階（二重バンドル → 中間 CA 切替 → leaf 最大期間の待機・旧チェーン 0 の確認 → 旧ルート除去）とロールバックバンドルを用意した。
- [ ] NGINX・Envoy・Spring Boot が新しい証明書・CRL を実際に読む経路（リローダー・SDS・`watched_directory`・`reload-on-update`）を確認した。

**Spring Boot・DNS・ECH**

- [ ] `spring.ssl.bundle.pem.<name>.reload-on-update=true` と `quiet-period` を設定し、Tomcat/Netty が新しい証明書を使うことを `openssl s_client` で確認した。
- [ ] アウトバウンドの `SSLContext` キャッシュ・長時間コネクションプール・Kafka/Redis クライアントが CA ローテーションを反映するよう、ロールアウト・再生成の手順がある。
- [ ] 外部呼び出しの多い Pod に `dnsConfig ndots` 調整または FQDN・NodeLocal DNSCache を適用した。
- [ ] CoreDNS の `denial` TTL・`serve_stale`・`keepttl` と JVM の DNS キャッシュ（30 秒/10 秒）を確認した。
- [ ] ECH を使うなら、HTTPS レコード・暗号化 DNS・TLS 1.3・`publicName`・鍵ローテーションとミドルボックス遮断時のポリシーを決めた。

TLS 運用の方向ははっきりしています。証明書は短くなり、人の手が入る作業は減り、自動化が止まってから障害までの時間も縮みます。cert-manager と Let's Encrypt のプロファイルで **発行と更新** を自動化し、TLS 1.3・SAN URI・段階的な mTLS で **アイデンティティと認可** を分け、`reload-on-update`・SDS・リローダーで **配布** を途切れさせず、DNS（`ndots:5`・negative caching）と ECH の経路まで点検すれば、45 日から 47 日へ向かう時期を大きな変更なしに乗り越えられます。
