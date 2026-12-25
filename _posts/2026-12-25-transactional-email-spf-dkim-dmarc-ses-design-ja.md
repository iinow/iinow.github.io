---
layout: post
title: "メール配信の実務設計 — SPF・DKIM・DMARC(RFC 9989)、RFC 8058、SESバウンス処理、Spring Mailまで"
summary: "RFC 9989で変わったDMARC、SPFの10ルックアップ制限とDKIMセレクターのローテーション、RFC 8058ワンクリック解除、SES v2のバウンス処理、Spring Boot 4のメールタイムアウトまで実務設計を整理します。"
image: /img/og/transactional-email-spf-dkim-dmarc-ses-design-ja.png
image_alt: "メール配信の実務設計 — SPF・DKIM・DMARC(RFC 9989)、RFC 8058、SESバウンス処理、Spring Mailまで"
category: 開発
lang: ja
ref: transactional-email-spf-dkim-dmarc-ses-design
permalink: /ja/posts/transactional-email-spf-dkim-dmarc-ses-design/
---

<dl class="facts">
  <div><dt>DMARC 規格</dt><dd>RFC 9989</dd></div>
  <div><dt>一括送信の基準</dt><dd>5,000<small>通/日</small></dd></div>
  <div><dt>スパム苦情率の上限</dt><dd class="long">&lt;0.3%</dd></div>
  <div><dt>ワンクリック解除</dt><dd>RFC 8058</dd></div>
</dl>

メールは、バックエンドが依存する外部要素のなかで最も遅れて問題が表に出るものです。認証メールが届かなくなって初めてDNSのTXTレコードを開くことになり、顧客がスパムフォルダへ移し始めた頃にはすでにドメインの評判は落ちています。コードは`MailException`を一つも出さずに200を返したのに、受信側はメールを捨てたか、そもそも送信していなかったのかもしれません。

2026年5月、IETFは11年ぶりにDMARCを新しい標準へ引き上げました。**RFC 9989**（DMARC、Standards Track）がRFC 7489とRFC 9091を置き換え、集計レポートはRFC 9990、失敗レポートはRFC 9991に分かれました。その間にGmail・Yahoo・Microsoftは1日5,000通以上を送るドメインにSPF・DKIM・DMARCとワンクリック配信解除を事実上義務づけ、Amazon SESはアカウントレベルの抑制リスト（suppression list）を既定で有効にしています。

この記事は**RFC 9989・RFC 7208・RFC 8058、Amazon SES v2、Spring Boot 4.2**を基準に、メール配信を本番に載せる前に決めておくべき設計を六つの切り口で整理します。

1. メール認証の三本柱 — SPF、DKIM、DMARC（RFC 9989）とセレクターのローテーション
2. 一括送信者の要件 — Gmail・Yahoo・Outlookの比較、苦情率、サブドメイン設計
3. RFC 8058ワンクリック配信解除 — ヘッダー、DKIM署名、サーバー側の規則とトークン設計
4. Amazon SES v2のバウンス・苦情パイプライン — 抑制リストと`OnAccountSuppressionList`の罠
5. Spring Boot 4 `JavaMailSender`の実務設計 — 無限タイムアウト、587/465、コネクションプール、トランザクション境界
6. 運用診断・障害対応・チェックリスト12項目

## 1. メール認証の三本柱 — SPF、DKIM、DMARC（RFC 9989）

### 1.1 三つの検査が見ているものが違う

SMTPでメールが流れるとき、ドメインは二か所に現れます。一つはエンベロープの`MAIL FROM`アドレス — 受信サーバーが`Return-Path`ヘッダーに記録する5321.MailFromです。もう一つは本文ヘッダーの`From:` — 利用者が見る5322.Fromです。三つの認証はそれぞれ別のものを見ています。

| 検査 | 見るドメイン | 検証内容 | 規格 |
|---|---|---|---|
| SPF | エンベロープ`MAIL FROM` | 送信IPがそのドメインの許可リストにあるか | RFC 7208 |
| DKIM | 署名の`d=` | ヘッダー・本文が署名したハッシュと一致し、`d=`ドメインの公開鍵で検証できるか | RFC 6376 |
| DMARC | ヘッダー`From:` | `From:`ドメインがSPFまたはDKIMの認証ドメインと**アライメント**しているか。失敗時は`p`ポリシー | RFC 9989 |

要は**DMARCのアライメント**です。SPFが通っても、エンベロープ送信者が`amazonses.com`で`From:`が`@mail.example.com`なら組織ドメインが異なり、アライメントは失敗します。DKIMも同じで、`d=amazonses.com`で署名すればアライメントしません。アライメントには二つの水準があります。

- **relaxed**（`r`、既定値）：組織ドメイン（organizational domain）が同じなら通過。`mail.example.com`と`example.com`は同じ組織ドメインです。
- **strict**（`s`）：サブドメインまで完全一致が必要。`From:`が`@mail.example.com`なら`d=mail.example.com`でなければなりません。

Gmail・Yahoo・Outlookはいずれも「SPF・DKIMのうち少なくとも一方の組織ドメインが`From:`とアライメントしていること」を要求し、両方のアライメントを推奨しています。SPFは転送で壊れやすく、DKIMは本文が変わると壊れるため、どちらかが死んでもDMARCが通るよう**両方を`From:`ドメインにアライメント**させるのが定石です。

### 1.2 SPF — 10ルックアップ制限と静かなpermerror

SPFレコードはドメインごとに`v=spf1`で始まるTXTレコード一つです。同じ名前で`v=spf1`のレコードが二つ以上あると、RFC 7208 §4.5は即座に`permerror`として扱います。SPFは`MAIL FROM`ドメインにだけ適用され、サブドメインは親のSPFを継承しないので、送信元アドレスのドメインごとにレコードが必要です。

実務で最もよく引っかかるのはRFC 7208 §4.6.4の評価制限です。

- **DNSルックアップ10回の上限**：`include`、`a`、`mx`、`ptr`、`exists`メカニズムと`redirect`修飾子が数えられます。`all`・`ip4`・`ip6`・`exp`は対象外です。入れ子の`include`内のルックアップも全体の合計に加算され、超えると`permerror`です。
- **void lookup 2回の推奨**：応答はあるがレコードがない、またはNXDOMAINの問い合わせが2回を超えると、推奨上は`permerror`です。`include`の打ち間違い一つが静かに回数を食います。
- **`mx`・`ptr`の追加上限**：`mx`一つはアドレスレコード最大10件、`ptr`はSHOULD NOT（使うべきでない）です。
- **10回超えが即DMARC失敗ではない**：SPFが`permerror`でも、DKIMが`From:`とアライメントして通っていればDMARCは通ります。だからSPFの誤りはDKIMが支えている間は静かに隠れ、DKIMの署名者が変わる日に一緒に表に出ます。

実務の対応は三つです。第一に、使わなくなったベンダーの`include`を外し、書けるなら`ip4`で直接書きます。第二に、固定IPではないサービスのためincludeをフラット化するなら、そのサービスがIPを変えたときに更新されるかを必ず確認します。第三に、トランザクションメールとマーケティングメールをサブドメインに分け、それぞれのSPFを短く保ちます。

```dns
; トランザクション: Amazon SES（カスタムMAIL FROMドメイン）
mail.example.com.     TXT  "v=spf1 include:amazonses.com ~all"
; マーケティング: 別のESP
news.example.com.     TXT  "v=spf1 include:spf.example-esp.com ~all"
; 組織ドメイン自体から送らないなら、何も置かないほうがよい
```

`~all`（softfail）と`-all`（fail）はどちらもDMARCから見れば認証失敗です。新しいベンダーを追加している間は`~all`のままにし、送信経路が固まったら`-all`へ締めます。SESはカスタムMAIL FROMドメインを使わないとエンベロープ送信者が`amazonses.com`になりSPFはアライメントできないので、DMARCのアライメントはDKIMに依存します。

### 1.3 DKIM — セレクター、署名対象、そしてローテーション

DKIMは選択したヘッダーと本文のハッシュに署名して`DKIM-Signature`ヘッダーとして添え、受信側は`<selector>._domainkey.<domain>`のTXTから公開鍵を取得して検証します。

```
DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed;
        d=mail.example.com; s=ses2026a;
        h=from:to:subject:date:message-id:list-unsubscribe:list-unsubscribe-post;
        bh=...; b=...
```

```dns
ses2026a._domainkey.mail.example.com.  TXT  "v=DKIM1; k=rsa; p=MIIBIjANBg..."   ; 2048ビット
```

注意すべきは署名のタイミングです。署名後にヘッダーや本文を一文字でも変えると`bh=`/`b=`が壊れます。クリック計測のためにURLを包む、配信ゲートウェイが署名後に免責文を付ける、リレーが後から配信解除ヘッダーを足す — どれもDKIM失敗になります。**変えるものは全部変えてから、最後のホップで署名**します。

**セレクターのローテーション**は鍵を定期的に替える作業です。セレクター（`s=`）が違えば同じドメインに複数の公開鍵を置けるので、新しいセレクターを先に公開し、署名を新しいセレクターへ移し、古いセレクターを数日残してから消します。キューに残って遅延配信されるメールが古いセレクターで署名されているためです。

- **Microsoft 365**：`selector1._domainkey`と`selector2._domainkey`のCNAMEを両方公開する必要があり、同時に署名に使われるのは片方だけです。ローテーションを押しても新しい鍵が署名を始めるまで**96時間（4日）**かかり、その間は再度ローテーションできません。2025年5月以降に追加したドメインはCNAMEの参照先形式が変わったので、`Get-DkimSigningConfig`で実際の値を取得して公開します。
- **Google Workspace**：管理コンソールでドメインのDKIM認証を有効にし、2048ビットの鍵を公開します。Gmailは`s=google`などを使うため、Workspaceが管理する値をそのまま使います。
- **Amazon SES Easy DKIM**：三つのトークンに対するCNAMEを三つ公開すると、SESが**2048ビットの鍵で自動的に署名・ローテーション**します（既定。1024へ下げることはできますが24時間に一度だけ）。ホストゾーンはリージョンや認証情報ごとに異なるため、API応答の`SigningHostedZone`をそのまま使います。BYODKIMはTXT一つで自由にローテーションできますが、Easy DKIMへ切り替えている間はpending状態だと署名なしで送られることがあるので、サブドメイン経由かメンテナンス時間帯に切り替えます。

なお**DKIM2**はまだ標準ではありません。`draft-ietf-dkim-dkim2-spec-12`（2026-12-20）まで進んでいますが依然WG DocumentでWorking Group Last Callの前です。今はDKIM2用のDNSレコードを公開せず、既存のDKIM（RFC 6376）を健全に保つのが正解です。

### 1.4 DMARC — RFC 7489からRFC 9989へ

DMARCレコードは`_dmarc.<domain>`のTXTで、`From:`ドメインのポリシー（`p`）、サブドメインポリシー（`sp`）、レポート宛先（`rua`）を持ちます。

```dns
_dmarc.example.com.       TXT  "v=DMARC1; p=quarantine; sp=reject; np=reject; adkim=s; aspf=s; rua=mailto:dmarc-reports@example.com; fo=1"
_dmarc.mail.example.com.  TXT  "v=DMARC1; p=reject; rua=mailto:dmarc-reports@example.com"
```

2026年5月20日に公開されたRFC 9989の変更点は次のとおりです。

| 項目 | RFC 7489（2015） | RFC 9989（2026-05） |
|---|---|---|
| 文書の位置づけ | Informational | Standards Track、RFC 9091も廃止 |
| 組織ドメインの判定 | Public Suffix List（PSL）に依存 | **DNS Tree Walk**とPublic Suffix Domain（PSD） |
| 段階的適用 | `pct=0..100` | `pct`を廃止し**`t=y`/`t=n`**へ（一段階の緩和のみ） |
| レポートタグ | `rf`、`ri` | 廃止。集計はRFC 9990、失敗はRFC 9991に分離 |
| 存在しないサブドメイン | なし | **`np=`**（Non-existent subdomain Policy） |
| PSDの表示 | RFC 9091（実験） | **`psd=y`/`psd=n`**タグへ統合 |

**DNS Tree Walk**は`_dmarc.<Fromドメイン>`にレコードがなければ、ラベルを一つずつ外して`_dmarc.<親>`を問い合わせる方式です。`psd=n`/`psd=y`が書かれたレコードで止まり、問い合わせが過剰にならないよう**ラベル8個**を超えるドメインは左端のラベルを切って最大8回に抑えます。これにより大組織は`example.com`をそのままにしつつ`_dmarc.div.example.com`に別ポリシーを置け、部門ドメインは`np`で存在しないアドレス向けの方針を定められます。

**`t`タグと互換性の罠**：RFC 9989で`t=y`は「宣言したポリシーより一段階緩く適用してほしい」という意味です（`p=quarantine`なら`none`、`p=reject`なら`quarantine`）。ところが従来のRFC 7489準拠の受信者にとって`t=y`は未知のタグで無視され、`p`がそのまま適用されます。2026年12月時点でGmail・Yahoo・Outlookの送信者ガイドラインはまだ`pct`/`t=`への移行を義務づけていないので、**`t=y`を標準的な保証と思わず**、ポリシーは`p=none`→`quarantine`→`reject`の階段を実データで上がるのが安全です。`pct`を書いてもRFC 9989の受信者は無視します。

```mermaid
flowchart TB
  A["メール到着"] --> B["SPF検査 (MAIL FROM)"]
  A --> C["DKIM検証 (d=)"]
  B --> D["Fromドメインとの<br/>アライメント確認"]
  C --> E["Fromドメインとの<br/>アライメント確認"]
  D --> F{"SPFまたはDKIMが<br/>アライメント通過?"}
  E --> F
  F -- "はい" --> G["DMARC通過"]
  F -- "いいえ" --> H["ポリシー参照: p · sp · np"]
  H --> I{"t=y テストモード?"}
  I -- "はい" --> J["一段階緩めて適用"]
  I -- "いいえ" --> K["none · quarantine · reject"]
```

DMARCは`From:`のなりすましを防ぐ仕組みで、失敗したメールをどう扱うかは受信者が決めます。`rua`の集計レポートには通常、受信IP・ヘッダーFrom・SPF/DKIMの結果が入るので、新しいベンダーを追加したら1〜2週間は必ずレポートを開き、アライメントしない送信経路を探します。`p=reject`は正当な送信経路がすべてアライメント済みと確認できてから上げます。

## 2. 一括送信者の要件とドメイン設計

### 2.1 Gmail・Yahoo・Outlookの比較

GmailとYahooは2024年2月から、Microsoft Outlook.comは2025年5月から一括送信者の認証を要求しています。三者の基準は似ていますが、数字・施行時期・エラーが異なります。

| 項目 | Gmail | Yahoo | Outlook.com |
|---|---|---|---|
| 一括の基準 | 個人Gmailへ24時間で**5,000通以上** — 同じ主ドメインで合算、一度達すると永久に分類 | 数値は非公開（「相当な量」）— 認証ドメイン・Fromドメイン単位で評価 | Microsoftのコンシューマーメールへ24時間で**5,000通以上**、同じ5322.Fromドメイン |
| 認証 | SPF・DKIMの**両方**通過 + DMARC 最低`p=none` | 同じ | 同じ |
| アライメント | SPF・DKIMの少なくとも一方が組織ドメインでアライメント（両方推奨） | 同じ（relaxed可） | 同じ（両方推奨） |
| ワンクリック解除 | マーケティング・購読メールに必須、**48時間以内**に処理 | プロモーション・マーケティングに必須（2024-06施行）、2日以内 | 一括認証要件には含まれない |
| スパム苦情率 | 0.3%未満（0.1%以下推奨）。0.3%以上はmitigation対象外、7日連続で下回れば回復 | 0.3%未満（受信箱に届いたメール基準） | 認証要件が中心 |
| 施行 | 2024-02から要件、**2025-11から非準拠トラフィックへの取締り強化**（一時・恒久拒否） | 2024-02から段階的施行 | **2025-05-05**から拒否、`550 5.7.515` |
| 共通 | PTR（正引き・逆引きDNS）、TLS転送、RFC 5322形式 | RFC 5321・5322準拠、PTR、TLS | PTR、RFC 2821・2822準拠、動的IP不可 |

Gmailでは一度でも5,000通を超えると**一括送信者の分類は永久**で、量を減らしても解除されません。個人Gmailアカウントだけが集計対象で、Workspace宛ては対象外です。Outlook.comは2025年4月の発表では最初はジャンクフォルダへ送るとしていましたが、5月5日からの拒否に変わっており、エラーは`550 5.7.515 Access denied, sending domain <domain> does not meet the required authentication level`です。このコードを受けたら、送信ドメインのSPF・DKIM・DMARCと`Return-Path`のアライメントから点検します。

### 2.2 スパム苦情率0.3%とGmailのFBL

Gmailのスパム率は**Postmaster ToolsのSpam Rate**です。DKIMで認証されたメールのうち、受信者が手動でスパム報告した割合で、送信量ではなく受信箱に届いた量が分母です。Gmailは0.1%以下を推奨し、0.3%以上でmitigationの対象から外れ、0.3%未満を7日連続で維持すると戻ります。データは日次更新で、低ボリュームのドメインは一部の日が空に見えることがあります。

重要な違いが一つあります。**Gmailは従来型のフィードバックループ（FBL）を送りません。** ユーザーのプライバシーを理由にスパム報告を受信者単位で返さないため、SESの`Complaint`イベントにもGmailで報告したユーザーは現れません。Amazon SESの`Complaint`イベントは主にYahooやOutlookなどARF（Abuse Reporting Format）を送るメールボックスから届きます。Gmailの比率が大きいなら、苦情率はPostmaster Toolsで別に見て、`Complaint`イベント数だけで「苦情がない」と判断してはいけません。YahooはDKIM署名ドメインごとにComplaint Feedback Loopの登録を求めているので、Yahooの比率があればCFLに登録してARFを受け取ります。

### 2.3 PTR、TLS、RFC 5322 — コードでは直せないもの

- **PTR（正引き確認付き逆引きDNS）**：送信IPの逆引きがホスト名になり、そのホスト名の正引きが同じIPを返す必要があります。SESの共有IPはAWS管理の`amazonses.com`系PTRがすでに正しい状態です。EC2で自前のSMTPリレーを回したり専用IPを使う場合は、IPの所有者（クラウドアカウント）でPTRを設定します。
- **TLS**：Gmailは転送区間のTLSを要求します。SMTPクライアントはSTARTTLSが受け入れられないと平文で送ってしまうことが多く、`starttls.required=true`にすると失敗が見えるようになります。
- **RFC 5322**：`Date`、`Message-ID`、`From`が欠けたり形式が崩れたりすると、認証が通ってもスパム判定に不利です。`MimeMessageHelper`が`Message-ID`を自動で入れない場合があるので、送信ドメインを使って自分で指定します。

### 2.4 サブドメイン分離とDNSレコード一式

トランザクションメールとマーケティングメールはライフサイクルが違います。パスワード再設定が配信解除で止まればアカウントを失い、ニュースレターへのスパム報告はドメインの評判を削ります。同じドメインから両方を送ると、マーケティングの苦情率がトランザクションメールの到達率を引き下げます。

```
example.com            組織ドメイン — DMARC: p=quarantine, sp=reject
├─ mail.example.com    トランザクション — From: no-reply@mail.example.com, SPF include:amazonses.com, DKIM d=mail.example.com
└─ news.example.com    マーケティング   — From: news@news.example.com, 別ESPのSPF, ワンクリック解除必須
```

```mermaid
flowchart TB
  A["組織ドメイン example.com<br/>DMARC p=quarantine · sp=reject"] --> B["トランザクション: mail.example.com"]
  A --> C["マーケティング: news.example.com"]
  B --> D["SPF include:amazonses.com<br/>DKIM d=mail.example.com"]
  B --> E["SPFとDKIMをFromに揃える<br/>通常は配信解除ヘッダーなし"]
  C --> F["別ESPのSPF<br/>DKIM d=news.example.com"]
  C --> G["RFC 8058ワンクリック解除<br/>本文に明瞭なリンク"]
```

サブドメインは親のDMARCポリシーを引き継ぎますが、`_dmarc.mail.example.com`にレコードを別途公開すればそちらが優先されます（RFC 9989のTree WalkはFromドメインから先に問い合わせる）。サブドメインごとにポリシーを変えたいなら明示的に公開し、そうでなければ組織ドメインのポリシーだけで管理します。いずれにせよ**送信する`From:`ドメインとDKIMの`d=`が同じになるようstrictアライメント**で設計しておけば、`adkim=s`を有効にしても問題になりません。

## 3. RFC 8058 ワンクリック配信解除

### 3.1 二つのヘッダーとDKIM署名

RFC 8058は、メールクライアントが1回のクリックで送るPOSTで配信解除を完了できるよう、二つのヘッダーを定義します。

```
List-Unsubscribe: <https://mail.example.com/unsubscribe/v1.eyJzdWIiOiIxMjM0In0.7f3a...>, <mailto:unsub@mail.example.com?subject=unsubscribe>
List-Unsubscribe-Post: List-Unsubscribe=One-Click
```

- `List-Unsubscribe`は**HTTPS URIを一つ必ず**含み、`mailto:`のような他のURIを併記できます。
- `List-Unsubscribe-Post`は値が正確に`List-Unsubscribe=One-Click`の一対だけです。
- RFC 8058 §4は、この二つのヘッダーが**有効なDKIM署名の`h=`タグに含まれる**ことを要求します。含まれないと受信者はワンクリック解除ボタンをそもそも表示しないことがあります（SHOULD NOT）。

署名のカバレッジが最もよく抜けます。

| ツール | 既定の動作 | 対応 |
|---|---|---|
| OpenDKIM | `SignHeaders`の既定一覧が2011年基準で`List-Unsubscribe-Post`がない | 二つのヘッダーを`SignHeaders`と`OversignHeaders`に追加 |
| Nodemailer | 既定の`headerFieldNames`が`List-Unsubscribe-Post`を欠き、同名の重複を一度しか署名しないためoversignできない | 一覧に二つを追加し、署名前にヘッダーをすべて設定 |
| JavaMailSender + 外部署名者 | コードで足したヘッダーを署名者がそのまま署名する必要がある | 署名者が二つを扱うか、署名後にヘッダーを足すホップがないか確認 |

RFC 6376 §5.4・§8.15は、ヘッダーの重複挿入攻撃を防ぐため、`h=`に名前を実際の出現数より一回多く書く**oversigning**を勧めています。`list-unsubscribe`と`list-unsubscribe-post`をそれぞれ二回書けば、途中で同じヘッダーを足された瞬間に署名が壊れます。最終確認は受信メール原文の`DKIM-Signature`の`h=`タグで行います。

トランザクションメールにはワンクリック解除を付けないのが基本です。YahooのFAQも、要件がプロモーション・マーケティング宛てだけで、注文確認やパスワード再設定のようなトランザクションメールには及ばないと書いています。トランザクションメールに`List-Unsubscribe`を付けると、利用者がアカウント通知を丸ごと止めかねません。通知設定は別の環境設定ページへ送ります。

### 3.2 サーバーが守るべき規則

RFC 8058のクライアント側は単純です。利用者が同意すると`List-Unsubscribe`のHTTPS URIへ**POST**し、本文に`List-Unsubscribe=One-Click`を送ります。Cookie・HTTP認証・セッション情報は付けません。サーバーはその要求を受けて直ちに購読状態を変える必要があり、守るべき規則があります。

1. **二つのエンコーディングを両方受ける**：本文は`application/x-www-form-urlencoded`または`multipart/form-data`で来ます。片方だけ受けるコントローラーは、もう片方のメールボックスで415になります。
2. **リダイレクト禁止**：RFC 8058はHTTPSリダイレクトを返すなと定めています（MUST NOT）。リダイレクトされたPOSTはGETに変わって失敗する事例が多いためです。要求を受けたサーバーが**2xxで直接応答**します。
3. **ログイン・Cookie・確認ページ禁止**：メールボックスがPOSTを送る時点で利用者はログインしていません。ログインページへ送ったりCSRFトークンを要求したりすると解除は失敗します。Spring Securityを使うなら、この経路を**CSRF例外かつ`permitAll`**にします。
4. **GETで解除しない**：セキュリティスキャナーやリンクプレビューがリンクを先にGETで取得します。GETは確認ページを描くだけで、状態変更はそのページのボタンが送るPOSTだけで行います。
5. **冪等**：同じトークンでPOSTが複数来ても200を返します。再送や二重クリックは珍しくありません。
6. **推測できないトークン**：URIに平文のメールアドレスを入れず、HMACで署名した不透明トークンを使います。クリック計測がリダイレクトで包むと2番の規則違反になるので、解除リンクは計測URLに書き換えません。
7. **48時間以内に処理**：Gmailは48時間、Yahooは2日以内を要求します。実際には要求時に即処理し、外部ESPのリストとの同期は非同期で追います。

### 3.3 トークン設計とSpring実装

トークンは`バージョン.ペイロード.署名`の不透明な文字列にします。ペイロードには購読者ID・リストID・有効期限を入れ、メールアドレスは入れません。

```java
@Component
public class UnsubscribeTokenService {

    private static final Base64.Encoder B64 = Base64.getUrlEncoder().withoutPadding();
    private final byte[] secret; // Secrets Managerなどから注入、コード・設定に置かない

    public UnsubscribeTokenService(UnsubscribeProperties props) {
        this.secret = props.hmacKey();
    }

    public String sign(long subscriberId, String listId) {
        long exp = Instant.now().plus(Duration.ofDays(365)).getEpochSecond();
        String payload = subscriberId + ":" + listId + ":" + exp;
        String body = B64.encodeToString(payload.getBytes(StandardCharsets.UTF_8));
        return "v1." + body + "." + B64.encodeToString(hmac(body));
    }

    public UnsubscribeToken verify(String token) {
        String[] parts = token.split("\\.");
        if (parts.length != 3 || !"v1".equals(parts[0])) {
            throw new InvalidTokenException();
        }
        byte[] expected = hmac(parts[1]);
        byte[] actual = Base64.getUrlDecoder().decode(parts[2]);
        if (!MessageDigest.isEqual(expected, actual)) {
            throw new InvalidTokenException();
        }
        String payload = new String(Base64.getUrlDecoder().decode(parts[1]), StandardCharsets.UTF_8);
        String[] fields = payload.split(":");
        long exp = Long.parseLong(fields[2]);
        if (Instant.now().getEpochSecond() > exp) {
            throw new InvalidTokenException();
        }
        return new UnsubscribeToken(Long.parseLong(fields[0]), fields[1]);
    }

    private byte[] hmac(String body) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(secret, "HmacSHA256"));
            return mac.doFinal(body.getBytes(StandardCharsets.UTF_8));
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException(e);
        }
    }
}
```

サーバー側はPOSTだけが状態を変えます。GETは確認用HTMLだけを返し、CSRFトークンのないメールボックスのPOSTを受けるため、セキュリティ設定でこの経路だけ例外にします。

```java
@RestController
public class UnsubscribeController {

    private final UnsubscribeTokenService tokens;
    private final SubscriptionService subscriptions;

    @PostMapping(path = "/unsubscribe/{token}", produces = MediaType.TEXT_HTML_VALUE,
            consumes = {MediaType.APPLICATION_FORM_URLENCODED_VALUE, MediaType.MULTIPART_FORM_DATA_VALUE})
    public ResponseEntity<String> oneClick(@PathVariable String token) {
        UnsubscribeToken parsed = tokens.verify(token); // 失敗時は400
        subscriptions.unsubscribe(parsed.subscriberId(), parsed.listId()); // 冪等upsert
        return ResponseEntity.ok("<p>配信解除が完了しました。</p>"); // リダイレクトなしで2xx
    }

    @GetMapping(path = "/unsubscribe/{token}", produces = MediaType.TEXT_HTML_VALUE)
    public ResponseEntity<String> confirmationPage(@PathVariable String token) {
        tokens.verify(token); // トークン検証のみ、状態は変えない
        return ResponseEntity.ok("""
                <form method="post">
                  <button type="submit">配信を解除する</button>
                </form>
                """);
    }
}
```

```java
@Configuration
public class SecurityConfig {
    @Bean
    SecurityFilterChain chain(HttpSecurity http) throws Exception {
        http.authorizeHttpRequests(a -> a
                .requestMatchers(HttpMethod.POST, "/unsubscribe/**").permitAll()
                .anyRequest().authenticated());
        http.csrf(c -> c.ignoringRequestMatchers("/unsubscribe/**"));
        return http.build();
    }
}
```

```mermaid
sequenceDiagram
    participant U as 利用者
    participant M as メールクライアント
    participant S as 配信解除サーバー
    participant D as データベース
    U->>M: ワンクリック解除をクリック
    M->>S: HTTPS POST /unsubscribe/:token
    Note over M,S: 本文 List-Unsubscribe=One-Click (Cookieなし)
    S->>S: HMAC検証 (定数時間比較)
    S->>D: 購読状態を冪等に更新
    D-->>S: 完了
    S-->>M: 200 OK (リダイレクトなし)
    Note over S,D: GET要求は状態を変えない
```

配信解除が来たらそのリストだけを解除し、トランザクションメールの宛先には触れません。解除の履歴は`unsubscribed_at`と出所（`one-click`・`link`・`api`）を残しておくと、後から「なぜこのメールが届かなかったか」に答えられます。

## 4. Amazon SES v2 のバウンス・苦情パイプライン

### 4.1 Configuration Set → SNS → SQS → Worker

SESで送るだけでは終わりません。ハードバウンス（宛先なし）とスパム苦情を受け取り、**二度と送らない宛先リスト**を保ってこそドメインの評判と送信枠を守れます。SES v2の標準構成は次のとおりです。

```mermaid
flowchart TB
  A["Spring Boot 送信要求<br/>ConfigurationSetName=trans"] --> B["Amazon SES v2"]
  B --> C["Configuration Set: trans"]
  C --> D["Event destination<br/>BOUNCE · COMPLAINT · DELIVERY"]
  D --> E["SNS topic: ses-feedback"]
  E --> F["SQS queue: ses-feedback<br/>RawMessageDelivery=true"]
  F --> G["Worker (冪等消費)"]
  G --> H[("email_suppressions · email_events")]
  F -- "受信失敗5回" --> I["DLQ: ses-feedback-dlq"]
  G --> J["送信前の抑制確認 · 指標集計"]
```

```bash
# 1) アカウントレベルの抑制: ハードバウンスと苦情を自動追加
aws sesv2 put-account-suppression-attributes --suppressed-reasons BOUNCE COMPLAINT

# 2) 設定セット
aws sesv2 create-configuration-set --configuration-set-name trans

# 3) イベント宛先 — BOUNCE・COMPLAINTを中心に購読
aws sesv2 create-configuration-set-event-destination \
  --configuration-set-name trans \
  --event-destination-name sns-feedback \
  --event-destination '{"Enabled":true,"MatchingEventTypes":["BOUNCE","COMPLAINT","DELIVERY"],"SnsDestination":{"TopicArn":"arn:aws:sns:ap-northeast-2:123456789012:ses-feedback"}}'
```

SQSの購読は`RawMessageDelivery=true`を勧めます。既定ではSNSのエンベロープ（`{"Type":"Notification","Message":"{\"eventType\":...}"}`）で届き、JSONを二回パースし`MessageAttributes`からメタデータを取り出す必要があります。Rawなら本文がSESイベントのJSONそのままです。標準キューは**at-least-once**なので同じイベントが複数届きます。`feedbackId`の一意キーか`email`主キーのupsertで冪等に処理します。

### 4.2 Suppression Listの三層 — アカウント・設定セット・テナント

SESの抑制リストはリージョンごとのアカウントレベルが基本で、設定セットで上書きできます。2019年11月25日以降に作ったアカウントはアカウントレベルのリストが既定で有効になり、バウンス・苦情のアドレスが自動で追加されます。

| レベル | すること | 注意点 |
|---|---|---|
| アカウント | `BOUNCE`・`COMPLAINT`を指定するとハードバウンス・苦情のアドレスを自動追加 | アドレスは**大文字小文字を区別して受信時のまま保存** — APIで消すときも同じ表記が必要 |
| 設定セット | ①上書きしない（アカウント設定を使用）②**抑制自体を使わない**③指定した理由だけ抑制、の三択 | ②は危険。アカウント設定を上書きして理由なしにするとアカウントリストは無視され、グローバルリストだけが残る |
| テナント | マルチテナントで`SuppressionScope=TENANT`を使いテナント別リストを使う | 有効にするとテナント名のない要求は拒否される |

抑制が実際に効くのは「アドレスがリストにあり、**抑制理由が設定と一致する**」ときだけです。アカウント設定がバウンスのみで、苦情で載ったアドレスならSESは送信を試みます。追加されるのはハードバウンスだけで、メールボックス満杯などのソフトバウンスは入りません。送信が一時停止されたアカウントは90日後にアカウントレベルのリストが自動削除されるので、再開後もリストが残っているとは考えないようにします。

### 4.3 静かな失敗 — `OnAccountSuppressionList`

最も見落とされやすい挙動です。抑制リストにあるアドレスへ送ると、**`SendEmail` APIは正常に`MessageId`を返します。** エラーも例外もありません。しかしSESは実際には送信せず、`Bounce`イベントを`Permanent` / `OnAccountSuppressionList`としてイベント宛先へ出します。このイベントはバウンス率には含まれず、送信枠には計上されます。つまりフィードバックを消費しないと、利用者には届かないのにログには「送信成功」だけが残ります。

| bounceType | bounceSubType | 意味 | アプリの扱い |
|---|---|---|---|
| `Permanent` | `General`, `NoEmail` | ハードバウンス — 宛先・ドメインなし | **抑制** |
| `Permanent` | `Suppressed` | SESグローバルリスト（最近のハードバウンス履歴） | 抑制 |
| `Permanent` | `OnAccountSuppressionList` | アカウント抑制リスト — APIは成功応答 | すでに抑制済み。イベント記録 |
| `Permanent` | `EmailValidationSuppressed` | メール検証の失敗 | 抑制 |
| `Transient` | `MailboxFull`, `General`, `ContentRejected` | 一時的 — SESが再試行を諦めたもの | 抑制しない |
| `Transient` | `AutoReply` | 自動応答（不在）— メールは到達した | **抑制禁止** |

`Transient`/`AutoReply`は2026-12-17に追加されたサブタイプです。以前は不在応答も`General`の一時バウンスと区別できませんでしたが、今は到達のシグナルとして使えます。逆にこれをハードバウンスのようにリストへ入れると、不在だった正常なアドレスを永久に捨ててしまいます。

SESがイベントを出すのは**ハードバウンスと、再試行しなくなったソフトバウンスだけ**です。1〜2回の一時失敗ではイベントが出ないので、イベントからリストを作れば過剰に抑制する心配はありません。ただし`Complaint`イベントの`complainedRecipients`には注意が必要です。多くのISPが報告者のアドレスを伏せるため、SESが「その苦情ドメインの受信者全員」を入れて送ることがあります。そのまま全員を抑制すると無関係な利用者まで止めてしまいます。`complainedRecipients`が一人のときだけ個別に抑制し、複数ならドメイン単位で苦情率を見て送信を止める形で扱います。`complaintFeedbackType`が`not-spam`なら苦情ではないので無視します。

### 4.4 イベントJSONと冪等な消費

```json
{
  "eventType": "Bounce",
  "mail": {
    "messageId": "0100018a-7c1e-4e8a-9b7b-3f2c6a0d1e2f-000000",
    "source": "no-reply@mail.example.com",
    "destination": ["user@example.org"],
    "tags": { "ses:configuration-set": ["trans"] }
  },
  "bounce": {
    "bounceType": "Permanent",
    "bounceSubType": "NoEmail",
    "feedbackId": "0100018a-7c1e-...-000000",
    "timestamp": "2026-12-25T03:11:08.000Z",
    "bouncedRecipients": [{ "emailAddress": "user@example.org", "diagnosticCode": "smtp; 550 5.1.1" }]
  }
}
```

保存するスキーマは、生イベントと抑制リストを分けます。

```sql
CREATE EXTENSION IF NOT EXISTS citext;

CREATE TABLE email_events (
  event_id     text PRIMARY KEY,          -- bounce/complaint feedbackId
  event_type   text NOT NULL,             -- Bounce · Complaint · Delivery
  message_id   text NOT NULL,
  email        citext NOT NULL,
  payload      jsonb NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE email_suppressions (
  email             citext PRIMARY KEY,
  reason            text NOT NULL CHECK (reason IN ('bounce', 'complaint', 'manual')),
  bounce_type       text,
  bounce_subtype    text,
  source_message_id text,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX email_suppressions_reason_idx ON email_suppressions (reason, created_at DESC);
```

消費側の核心は、順序に依存せず、同じイベントを二度処理しても結果が同じになるupsertです。

```java
public void handle(SesEvent event) {
    if (!"Bounce".equals(event.eventType()) && !"Complaint".equals(event.eventType())) {
        return;
    }
    eventRepo.insertIfAbsent(event.eventId(), event.eventType(), event.messageId(), event.payload()); // ON CONFLICT DO NOTHING
    if (event.eventType().equals("Bounce")) {
        String type = event.bounceType();
        String sub = event.bounceSubType();
        if ("Permanent".equals(type) && !"EmailValidationSuppressed".equals(sub)) {
            for (String email : event.bouncedRecipients()) {
                suppressionRepo.upsert(email, "bounce", type, sub, event.messageId()); // ON CONFLICT (email) DO UPDATE
            }
        }
        // Transient（AutoReply・MailboxFullを含む）は抑制しない
    } else {
        List<String> complained = event.complainedRecipients();
        if (!"not-spam".equals(event.complaintFeedbackType())) {
            if (complained.size() == 1) {
                suppressionRepo.upsert(complained.get(0), "complaint", null, null, event.messageId());
            } else {
                metrics.complaintDomainBatch(event.messageId(), complained.size()); // ドメイン単位の警告
            }
        }
    }
}
```

権限は最小限にします。SNSトピックポリシーは`ses.amazonaws.com`からの発行だけを許し、条件に`AWS:SourceAccount`と`AWS:SourceArn`を付けて他アカウントのSESが割り込めないようにします。SQSキューポリシーはそのSNSトピックの`sns:Subscribe`だけを許し、ワーカーのIAMには`sqs:ReceiveMessage`・`sqs:DeleteMessage`・`sqs:GetQueueAttributes`とDLQへの`sqs:SendMessage`だけを与えます。DLQには`maxReceiveCount`（例：5）を置き、超えたメッセージは14日保持して確認・再処理します。

送信前には必ず自前のDBの抑制リストを先に見ます。

```sql
SELECT 1 FROM email_suppressions WHERE email = lower($1);
```

この照会があれば`OnAccountSuppressionList`で静かに捨てられるメールが減り、「メールが届かない」という問い合わせにすぐ理由を答えられます。

## 5. Spring Boot 4 `JavaMailSender`の実務設計

### 5.1 Boot 4のメール自動設定と無限タイムアウト

Spring Boot 4でメール自動設定は`org.springframework.boot.mail.autoconfigure`パッケージへ移りました（`MailProperties`、`MailSenderAutoConfiguration`、`MailHealthContributorAutoConfiguration`）。依存関係は`spring-boot-starter-mail`で、`spring.mail.host`があると`JavaMailSender`が自動で作られます。

最も危険な既定値は**タイムアウトが無限**であることです。Spring Bootのリファレンスも「一部の既定タイムアウトは無限なので、応答しないメールサーバーでスレッドが塞がれないよう変更すべき」と書いています。`mail.smtp.connectiontimeout`、`mail.smtp.timeout`（読み取り）、`mail.smtp.writetimeout`はいずれも既定が0（無限）です。Actuatorがあると`MailHealthIndicator`が`testConnection()`でSMTPへ接続しますが、この一回の要求が接続段階で無限待機すると`/actuator/health`自体が応答を止めます。spring-bootのissue #42152がこの状況をそのまま再現し、メンテナーは「基盤ライブラリの既定値に合わせる」として既定値の変更を拒否しました（status: declined）。自分で設定するしかありません。

- 三つのタイムアウトを必ず設定します（例：接続5秒、読み取り10秒、書き込み5秒）。
- メールサーバーの障害でサービス全体がunhealthyになるべきでなければ、`management.health.mail.enabled=false`でヘルスチェックから外すか、ヘルスグループから分けます。
- スレッドプール（仮想スレッドを含む）でも、タイムアウトのない同期送信はスレッドを永久待機させるので、送信は専用の実行器と組み合わせます。

Boot 4ではマップキーにドットを含むプロパティは、YAMLで**角括弧表記**にします。ドットのままだと入れ子構造として解釈されることがあります。

```yaml
spring:
  mail:
    host: email-smtp.ap-northeast-2.amazonaws.com
    port: 587
    username: ${MAIL_SMTP_USERNAME}
    password: ${MAIL_SMTP_PASSWORD}
    default-encoding: UTF-8
    properties:
      "[mail.smtp.auth]": true
      "[mail.smtp.starttls.enable]": true
      "[mail.smtp.starttls.required]": true
      "[mail.smtp.connectiontimeout]": 5000
      "[mail.smtp.timeout]": 10000
      "[mail.smtp.writetimeout]": 5000
```

### 5.2 ポート587と465を混同しない

| 区分 | ポート587（Submission） | ポート465（SMTPS） |
|---|---|---|
| 暗号化 | 平文で接続し**STARTTLS**でアップグレード | 最初から**暗黙的TLS** |
| 設定 | `mail.smtp.starttls.enable=true`（+ `starttls.required=true`） | `mail.smtp.ssl.enable=true` |
| よくある誤り | `ssl.enable`を有効にしてハンドシェイク失敗 | `starttls.enable`を有効にしてタイムアウト |
| 備考 | SES SMTPエンドポイントが対応、クラウドでは25番が塞がれていることが多い | SES SMTPも465に対応 |

SES SMTPの認証情報はIAMアクセスキーとは別です。`ses:SendRawEmail`/`ses:SendEmail`権限のIAMユーザーを作り、そのユーザーからSMTPユーザー名・パスワードを発行してSecrets Managerや環境変数で注入します。`mail.smtp.ssl.enable`と`starttls.enable`を両方有効にした設定は、どちらかの側で必ず失敗します。

### 5.3 コネクション再利用 — プールがなければ毎回新規接続

`JavaMailSender`は標準ライブラリに接続プールを持ちません。送るたびにSMTP接続・認証・QUITを繰り返し、毎秒の送信量が増えるとTCP接続とTLSハンドシェイクがボトルネックになります。選択肢は二つです。

- **SMTPコネクションプール**：`org.simplejavamail:smtp-connection-pool` `5.2.0`（2026-12-24）がJakarta Mailの`Transport`を開いておき、一度に一人の呼び出し元へ貸し出します。既定はlazy、Sessionあたり最大4接続、10秒のアイドル失効で、失敗した貸出は`invalidate()`で切ります。
- **SES v2 APIの直接呼び出し**：`SesV2Client.sendEmail`はHTTPSなのでSMTPのタイムアウト問題がなく、応答の`MessageId`をそのまま`email_events`へ結び付けられます。代わりにSDKのAPIタイムアウト・再試行を自分で扱う必要があり、`SendEmail`のシンプルコンテンツではカスタムヘッダーを付けられないので、`List-Unsubscribe`が必要ならraw MIMEで送ります。

```java
@Component
public class PooledMailSender {
    private final SmtpConnectionPool pool;
    private final Session session;

    public PooledMailSender(Session session) {
        this.session = session;
        this.pool = new SmtpConnectionPool(new SmtpClusterConfig<>());
    }

    public void send(MimeMessage message) throws MessagingException {
        try (SmtpTransportLease lease = pool.claimTransport(session)) {
            try {
                lease.getTransport().sendMessage(message, message.getAllRecipients());
            } catch (MessagingException | RuntimeException e) {
                lease.invalidate(); // 接続状態が不確かなら再利用しない
                throw e;
            }
        }
    }

    @PreDestroy
    void shutdown() throws InterruptedException {
        pool.shutDown();
    }
}
```

プールを使っても`spring.mail.properties`のタイムアウトはそのまま設定します。プールの待機は別のタイムアウトで制限します。

### 5.4 トランザクション境界 — コミット後に送る

最も多いアンチパターンは`@Transactional`メソッドの中で`mailSender.send()`を呼ぶことです。

- SMTPが遅いと、DBコネクションと行ロックを握ったまま数十秒待ちます。タイムアウトが無限ならトランザクションも無限です。
- メールを送った後にDBがロールバックすると、利用者はメールを受け取ったのにアカウントがない状態になります。
- 逆にDBがコミットしたのにメールが失敗すると、再試行の経路がありません。

正しい形は**DBコミット後に**送ることです。重要度で二つのパターンから選びます。

| パターン | 使う場面 | 性質 |
|---|---|---|
| `@TransactionalEventListener(AFTER_COMMIT)` + 非同期実行器 | 認証コードや通知のように多少の欠落が許容できるメール | 単純、再試行なし、アプリが落ちれば欠落 |
| Transactional Outbox + ポーラー/リレー | 登録歓迎・領収書のように欠落してはならないメール | at-least-once、冪等キーが必要、わずかな遅延 |

```java
@Component
public class SignupMailListener {
    private final MailDispatcher dispatcher;

    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)
    public void on(UserRegistered event) {
        dispatcher.dispatch(event.userId()); // 別の実行器でSMTP I/O
    }
}
```

```java
@Service
public class NewsletterMailService {

    private final JavaMailSender sender;
    private final UnsubscribeTokenService tokens;

    public void sendNewsletter(String to, long subscriberId, String html) throws MessagingException {
        MimeMessage mime = sender.createMimeMessage();
        MimeMessageHelper helper = new MimeMessageHelper(mime, false, "UTF-8");
        helper.setFrom("Example News", "no-reply@news.example.com");
        helper.setTo(to);
        helper.setSubject("今週のお知らせ");
        helper.setHeader("Message-ID", "<" + UUID.randomUUID() + "@mail.example.com>");
        helper.setHeader("List-Unsubscribe",
                "<https://mail.example.com/unsubscribe/" + tokens.sign(subscriberId, "news") + ">");
        helper.setHeader("List-Unsubscribe-Post", "List-Unsubscribe=One-Click");
        helper.setText(html, true);
        sender.send(mime);
    }
}
```

`helper.setHeader(...)`で入れたヘッダーが署名時に一緒に署名されるかがRFC 8058の前提です。SESで送るときはシンプルコンテンツではなく**raw MIME**で送らないと任意のヘッダーが残りません。SES v2 `SendEmail`の`Content.Raw`に`MimeMessage`をバイト配列で入れる場合がそれで、`SendRawEmail`も同様です。

再試行は例外の種類で分けます。`MailSendException`の中のSMTP応答コードが`4xx`なら一時的な誤りなので指数バックオフで2〜3回、`5xx`（認証失敗・宛先拒否）なら再試行しません。いずれにしても**同じメッセージを二度送らないよう**アプリケーションレベルのメッセージIDを残し、送信失敗を送信済みとして扱わないようにします。

関連設計として、タイムアウト予算とコネクションプールのサイジングは[タイムアウトとコネクションプールの実務設計](/ja/posts/timeout-and-connection-pool-design/)、コミット後の発行は[Transactional Outboxパターン](/ja/posts/transactional-outbox-pattern/)、再試行と冪等性は[API冪等キーの実務設計](/ja/posts/idempotency-key-design/)を参照してください。

## 6. 運用診断・障害対応・チェックリスト

### 6.1 受信メールのヘッダーとDNSコマンドで先に見る

問題が起きたら、送るコードではなく**受信したメール原文**を見ます。Gmailはヘッダーに`Authentication-Results`を書いてくれます。

```
Authentication-Results: mx.google.com;
       dkim=pass header.i=@mail.example.com header.s=ses2026a header.b="...";
       spf=pass (google.com: domain of ... designates ... as permitted sender) smtp.mailfrom=...;
       dmarc=pass (p=QUARANTINE sp=REJECT) header.from=mail.example.com
```

`dkim=`と`spf=`のドメインが`header.from`とアライメントしているか、`header.s=`が今署名しているセレクターかを確認します。`dkim=fail (body hash did not verify)`なら署名後に本文が変わったということ、`dkim=none`なら署名自体がないかセレクターのDNSがないということです。

```bash
dig +short TXT example.com                 # SPF
dig +short TXT _dmarc.example.com          # DMARC
dig +short TXT ses2026a._domainkey.mail.example.com   # DKIM公開鍵
dig +short CNAME ses2026a._domainkey.mail.example.com # Easy DKIMのCNAMEなら
```

SPFは`include`を手で追って問い合わせ回数を数えると、10回を超えているケースがすぐ見つかります。自動で数える`checkdmarc`のようなツールをCIや定期点検に入れておくと、レコードが静かに増えるのを防げます。

### 6.2 よくある障害と対応

| 症状 | 原因 | 対応 |
|---|---|---|
| Outlookで`550 5.7.515` | 一括送信ドメインの認証不足 | SPF・DKIMの両方通過、DMARC `p=none`以上、Fromとアライメントを確認 |
| Gmailでスパムフォルダ・拒否 | アライメント失敗、ワンクリックの欠落、苦情率の上昇 | `Authentication-Results`確認、Postmaster Toolsの苦情率・Compliance状態を確認 |
| SPF `permerror` | DNSルックアップ10回超、void 2回超、`v=spf1` TXTの重複 | ベンダー整理、`ip4`直接記述、サブドメイン分離 |
| DKIM `body hash did not verify` | 署名後の本文・ヘッダー改変（計測リンク、免責文、リレーのヘッダー追加） | 最後のホップで署名し、署名後の改変を禁止 |
| Gmailにワンクリックボタンが出ない | DKIM `h=`に二つのヘッダーが欠落、有効なDKIM署名なし | oversigning込みで二つを署名し、受信メールで確認 |
| `SendEmail`成功なのに届かない | アカウント抑制リスト（`OnAccountSuppressionList`） | 送信前のリスト照会、イベント消費、リストからアドレス確認後に解除 |
| `/actuator/health`が止まる | SMTP無限タイムアウト + `MailHealthIndicator` | 三つのタイムアウト設定、`management.health.mail.enabled=false` |
| 465で接続タイムアウト | `starttls.enable`設定 | `mail.smtp.ssl.enable=true` |
| 不在のアドレスが遮断される | `Transient`/`AutoReply`を抑制 | `Permanent`のみ抑制 |
| 無関係な利用者まで遮断される | `Complaint`の`complainedRecipients`を一括抑制（ISPが報告者を伏せる） | 単一アドレスのときだけ個別抑制、複数ならドメイン単位で警告 |

### 6.3 指標とアラート

メールは「送った」「届いた」「読まれた」がすべて別です。少なくとも次の指標を日単位で見ます。

- 送信数・`Delivery`イベント数・到達率
- ハードバウンス率（`Permanent General/NoEmail` ÷ 送信）— 2%を超えるとSESアカウントが審査対象
- 苦情率 — `Complaint` ÷ 到達、GmailはPostmaster Tools基準。0.1%で警告、0.3%でページ
- 抑制リストの増加速度（`reason`・`bounce_subtype`別）
- SQS `ApproximateNumberOfMessagesVisible`・DLQ `ApproximateNumberOfMessages`
- SMTP送信失敗率と`MailSendException`の分類（4xx/5xx）

指標収集と構造化ログは[構造化ログとメトリクスの実務設計](/ja/posts/structured-logging-and-metrics-design/)、SQS消費とDLQ運用は[メッセージキューの実務設計](/ja/posts/message-queue-kafka-rabbitmq-sqs-design/)で詳しく扱っています。

### 6.4 実務チェックリスト12項目

1. 送信ドメインごとにSPF TXTが**一つ**で、DNSルックアップが10回以下か
2. トランザクション・マーケティングのサブドメインが分かれ、それぞれDKIM `d=`と`From:`がアライメントしているか
3. DKIM鍵が2048ビットで、セレクターのローテーション時に古いセレクターを数日残すか
4. DMARC `rua`を受信して定期的に開き、`p=reject`はアライメント確認後に段階的に上げたか
5. RFC 9989の変更（`t`、`np`、`psd`）を従来の受信者との互換性まで考えて適用したか
6. マーケティングメールに`List-Unsubscribe`と`List-Unsubscribe-Post`があり、DKIM `h=`に両方（oversign込み）が入るか
7. 解除POSTがリダイレクトなしで2xxに終わり、CSRF・ログインの例外で、GETは状態を変えないか
8. 解除トークンがHMAC署名・有効期限・定数時間比較を備え、平文のメールアドレスを晒さないか
9. SES Configuration Setのイベント宛先がBOUNCE・COMPLAINTをSNS→SQS（+DLQ、Raw）で送り、ワーカーが冪等か
10. アカウント抑制リストの理由（`BOUNCE`・`COMPLAINT`）と設定セットの上書きを意図どおり組み合わせ、送信前に抑制を照会するか
11. `mail.smtp.connectiontimeout`・`timeout`・`writetimeout`が設定され、587/465のどちらか一方を正しく使っているか
12. SMTP送信が`@Transactional`の外（コミット後またはOutbox）で実行され、4xx/5xxを分けて再試行するか

### 6.5 関連記事

- [Transactional Outboxパターンの実務設計 — 二重書き込みからSKIP LOCKEDポーリング、Debezium CDC、パーティション整理まで](/ja/posts/transactional-outbox-pattern/)
- [API冪等キーの実務設計 — Idempotency-Key標準ドラフト、PostgreSQLロック、再試行ポリシー](/ja/posts/idempotency-key-design/)
- [タイムアウトとコネクションプールの実務設計 — 連鎖障害を防ぐ層ごとのタイムアウトとHikariCPサイジング](/ja/posts/timeout-and-connection-pool-design/)
- [メッセージキューの実務設計 — Kafka・RabbitMQ・SQSの比較とDLQ運用](/ja/posts/message-queue-kafka-rabbitmq-sqs-design/)
- [Webhookの実務設計 — HMAC署名検証、Raw Bodyの罠、再送とSSRF防御まで](/ja/posts/webhook-design/)
- [データ暗号化の実務設計 — Argon2id、AES-256-GCM、AWS KMS Envelope Encryptionまで](/ja/posts/data-encryption-argon2id-kms-envelope-design/)
- [構造化ログとメトリクスの実務設計 — JSONログ、PIIマスキング、AsyncAppender、High Cardinalityまで](/ja/posts/structured-logging-and-metrics-design/)

---

メール配信が難しいのはコードのせいではなく、**外の世界との契約**が多いからです。受信サーバーはSPF・DKIM・DMARCで私たちのメールを検査し、利用者はワンクリック解除でリストを去り、SESは抑制リストのアドレスを静かに飛ばします。この三つを標準と公式ドキュメントに合わせておけば、受信箱に届かなかったメールについて「なぜか」と答えられるシステムになります。認証レコードは一度設定して終わりではなく、セレクターのローテーション・ポリシーの引き上げ・抑制リストの整理まで運用の一部に置くことが要点です。
