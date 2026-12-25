---
layout: post
title: "Transactional Email Design — SPF, DKIM, DMARC (RFC 9989), RFC 8058, SES Feedback & Spring Mail"
summary: "DMARC after RFC 9989, SPF's 10-lookup cap and DKIM selector rotation, RFC 8058 one-click unsubscribe, SES v2 bounce pipeline, and Spring Boot 4 mail timeouts."
image: /img/og/transactional-email-spf-dkim-dmarc-ses-design-en.png
image_alt: "Transactional Email Design — SPF, DKIM, DMARC (RFC 9989), RFC 8058, SES Feedback & Spring Mail"
category: Dev
lang: en
ref: transactional-email-spf-dkim-dmarc-ses-design
permalink: /en/posts/transactional-email-spf-dkim-dmarc-ses-design/
---

<dl class="facts">
  <div><dt>DMARC standard</dt><dd>RFC 9989</dd></div>
  <div><dt>Bulk threshold</dt><dd>5,000<small>/day</small></dd></div>
  <div><dt>Spam complaint limit</dt><dd class="long">&lt;0.3%</dd></div>
  <div><dt>One-click unsubscribe</dt><dd>RFC 8058</dd></div>
</dl>

Email is the backend dependency that shows its problems last. You only open the DNS TXT records the day verification mail stops arriving, and by the time customers start moving your mail to spam, the domain reputation is already gone. Your code returned 200 without a single `MailException`, yet the receiving side may have dropped the message or never sent it at all.

In May 2026, the IETF promoted DMARC to a new standard after eleven years. **RFC 9989** (DMARC, Standards Track) replaces RFC 7489 and RFC 9091; aggregate reporting moved to RFC 9990 and failure reporting to RFC 9991. In the meantime, Gmail, Yahoo, and Microsoft effectively require SPF, DKIM, DMARC, and one-click unsubscribe from domains sending 5,000 or more messages a day, and Amazon SES now enables its account-level suppression list by default.

This article uses **RFC 9989, RFC 7208, RFC 8058, Amazon SES v2, and Spring Boot 4.2** as the baseline and lays out the decisions to settle before putting email delivery into production, in six parts.

1. The three authentication pillars — SPF, DKIM, DMARC (RFC 9989), and selector rotation
2. Bulk sender requirements — Gmail, Yahoo, and Outlook compared, complaint rate, subdomain design
3. RFC 8058 one-click unsubscribe — headers, DKIM coverage, server rules, and token design
4. The Amazon SES v2 bounce and complaint pipeline — suppression lists and the `OnAccountSuppressionList` trap
5. Spring Boot 4 `JavaMailSender` in practice — infinite timeouts, 587 vs 465, connection pooling, transaction boundaries
6. Production diagnosis, incident response, and a 12-item checklist

## 1. The three authentication pillars — SPF, DKIM, DMARC (RFC 9989)

### 1.1 Each check looks at something different

When mail travels over SMTP, the domain appears in two places. One is the envelope `MAIL FROM` address — the 5321.MailFrom that the receiving server records as `Return-Path`. The other is the `From:` header in the body — the 5322.From that the user sees. The three authentication mechanisms look at different things.

| Check | Domain it looks at | What it verifies | Spec |
|---|---|---|---|
| SPF | envelope `MAIL FROM` | Is the sending IP on that domain's allowed list? | RFC 7208 |
| DKIM | the signature's `d=` | Do headers and body match the signed hash, verified with the `d=` domain's public key? | RFC 6376 |
| DMARC | header `From:` | Is the `From:` domain **aligned** with the SPF or DKIM authenticated domain? Apply `p` on failure | RFC 9989 |

The heart of it is **DMARC alignment**. Even if SPF passes, when the envelope sender is `amazonses.com` and `From:` is `@mail.example.com` the organizational domains differ, so alignment fails. DKIM is the same: signing with `d=amazonses.com` does not align. There are two levels.

- **relaxed** (`r`, the default): passes when the organizational domain matches. `mail.example.com` and `example.com` share an organizational domain.
- **strict** (`s`): the subdomain must match exactly. If `From:` is `@mail.example.com`, the signature must be `d=mail.example.com`.

Gmail, Yahoo, and Outlook all require at least one of SPF or DKIM to align with `From:` at the organizational-domain level, and recommend both. SPF breaks easily under forwarding, DKIM breaks when the body changes, so the standard approach is to make **both align with the `From:` domain** so DMARC still passes when one of them dies.

### 1.2 SPF — the 10-lookup limit and the quiet permerror

An SPF record is a single TXT record starting with `v=spf1` per domain. If a name has two or more `v=spf1` records, RFC 7208 §4.5 treats it immediately as `permerror`. SPF applies only to the `MAIL FROM` domain, and a subdomain does not inherit a parent's SPF, so every sending domain needs its own record.

The evaluation limits in RFC 7208 §4.6.4 are what bite most often in practice.

- **10 DNS lookup cap**: the `include`, `a`, `mx`, `ptr`, and `exists` mechanisms and the `redirect` modifier count. `all`, `ip4`, `ip6`, and `exp` do not. Lookups inside nested `include` terms add to the same global total, and exceeding the cap is `permerror`.
- **Two void lookups recommended**: when more than two lookups return no records or NXDOMAIN, the recommended limit produces `permerror`. A single typo in an `include` quietly eats into the budget.
- **Extra limits for `mx` and `ptr`**: one `mx` term may query up to 10 address records, and `ptr` SHOULD NOT be used.
- **Exceeding 10 is not automatically a DMARC failure**: SPF can return `permerror` and DMARC still passes if DKIM is aligned with `From:`. That is why SPF trouble hides while DKIM carries the message, and only surfaces the day the DKIM signer changes.

There are three practical responses. First, drop `include` terms for vendors you no longer use and write `ip4` directly where you can. Second, if you flatten an include because the service uses dynamic IPs, make sure the flattened list gets updated when that service changes its addresses. Third, split transactional and marketing mail into subdomains so each SPF record stays short.

```dns
; transactional: Amazon SES (custom MAIL FROM domain)
mail.example.com.     TXT  "v=spf1 include:amazonses.com ~all"
; marketing: a separate ESP
news.example.com.     TXT  "v=spf1 include:spf.example-esp.com ~all"
; if the organizational domain sends nothing itself, publishing nothing is better
```

`~all` (softfail) and `-all` (fail) both count as an authentication failure for DMARC. While onboarding a new vendor, leave `~all`; once the sending paths are fixed, tighten to `-all`. If SES has no custom MAIL FROM domain, the envelope sender is `amazonses.com` and SPF cannot align, so DMARC alignment depends entirely on DKIM.

### 1.3 DKIM — selectors, what gets signed, and rotation

DKIM signs a hash of selected headers and the body, attaches it as a `DKIM-Signature` header, and the receiver fetches the public key from a `<selector>._domainkey.<domain>` TXT record.

```
DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed;
        d=mail.example.com; s=ses2026a;
        h=from:to:subject:date:message-id:list-unsubscribe:list-unsubscribe-post;
        bh=...; b=...
```

```dns
ses2026a._domainkey.mail.example.com.  TXT  "v=DKIM1; k=rsa; p=MIIBIjANBg..."   ; 2048-bit
```

The timing is what matters. Change one character of a header or the body after signing and `bh=`/`b=` break. Wrapping URLs for click tracking, a gateway adding a disclaimer after signing, or a relay appending an unsubscribe header all cause a DKIM failure. **Make every change first, then sign at the last hop.**

**Selector rotation** changes keys periodically. Because the selector (`s=`) is part of the DNS name, a domain can publish several keys at once: publish the new selector first, move signing to it, then keep the old selector for a few days before removing it. Mail already in queues, delivered late, is still signed with the old selector.

- **Microsoft 365**: both `selector1._domainkey` and `selector2._domainkey` CNAMEs must exist, and only one is used for signing at a time. After you press rotate it takes **96 hours (four days)** before the new key signs, and no second rotation can start in the meantime. Domains added after May 2025 use a new CNAME target format, so publish the exact value from `Get-DkimSigningConfig`.
- **Google Workspace**: enable DKIM authentication for the domain in the admin console and publish a 2048-bit key. Gmail signs with `s=google` and similar, following the value Workspace manages.
- **Amazon SES Easy DKIM**: publish three CNAMEs for the three tokens and SES signs and rotates automatically with a **2048-bit key** (the default; you can drop to 1024, at most once per 24 hours). The hosted zone differs by region and credential, so use the `SigningHostedZone` value from the API response. BYODKIM uses one TXT record and lets you rotate freely, but while switching to Easy DKIM the identity may sit in a pending state and send without a signature, so migrate through a subdomain or during a maintenance window.

Note that **DKIM2** is not a standard yet. `draft-ietf-dkim-dkim2-spec-12` (2026-12-20) is still a WG Document before Working Group Last Call, so don't publish DKIM2 DNS records now; keep existing DKIM (RFC 6376) healthy.

### 1.4 DMARC — from RFC 7489 to RFC 9989

A DMARC record is a `_dmarc.<domain>` TXT holding the `From:` domain policy (`p`), the subdomain policy (`sp`), and report addresses (`rua`).

```dns
_dmarc.example.com.       TXT  "v=DMARC1; p=quarantine; sp=reject; np=reject; adkim=s; aspf=s; rua=mailto:dmarc-reports@example.com; fo=1"
_dmarc.mail.example.com.  TXT  "v=DMARC1; p=reject; rua=mailto:dmarc-reports@example.com"
```

RFC 9989, published on 20 May 2026, changed the following.

| Item | RFC 7489 (2015) | RFC 9989 (May 2026) |
|---|---|---|
| Status | Informational | Standards Track, also obsoletes RFC 9091 |
| Organizational domain | relies on the Public Suffix List | **DNS Tree Walk** plus Public Suffix Domains (PSD) |
| Gradual rollout | `pct=0..100` | `pct` removed, replaced by **`t=y`/`t=n`** (one-step relaxation only) |
| Report tags | `rf`, `ri` | removed; aggregate reports RFC 9990, failure reports RFC 9991 |
| Non-existent subdomain | none | **`np=`** (Non-existent subdomain Policy) |
| PSD marker | RFC 9091 (experimental) | **`psd=y`/`psd=n`** tag integrated |

**DNS Tree Walk** queries `_dmarc.<From domain>` first and, when there is no record, peels labels off one by one and queries `_dmarc.<parent>`. It stops at a record carrying `psd=n` or `psd=y`, and to avoid excessive queries a domain longer than **eight labels** gets its leftmost labels cut so at most eight lookups happen. This lets a large organization keep `example.com` as is while publishing a separate policy at `_dmarc.div.example.com`, and lets a department domain state a policy for non-existent addresses with `np`.

**The `t` tag and the compatibility trap**: in RFC 9989, `t=y` asks the receiver to apply the policy one level looser (`p=quarantine` becomes `none`, `p=reject` becomes `quarantine`). To an older RFC 7489 receiver, `t=y` is an unknown tag that gets ignored and `p` is applied in full. As of December 2026 the Gmail, Yahoo, and Outlook sender guidelines do not yet require a move away from `pct`/`t=`, so **do not treat `t=y` as a standard guarantee**; climb the ladder `p=none` → `quarantine` → `reject` on real data. If you publish `pct`, RFC 9989 receivers ignore it.

```mermaid
flowchart TB
  A["Message arrives"] --> B["SPF check (MAIL FROM)"]
  A --> C["DKIM verify (d=)"]
  B --> D["Check alignment with From"]
  C --> E["Check alignment with From"]
  D --> F{"SPF or DKIM aligned?"}
  E --> F
  F -- "yes" --> G["DMARC pass"]
  F -- "no" --> H["Policy lookup: p · sp · np"]
  H --> I{"t=y test mode?"}
  I -- "yes" --> J["Apply one level looser"]
  I -- "no" --> K["none · quarantine · reject"]
```

DMARC stops `From:` spoofing; how a failing message is handled is up to the receiver. Aggregate `rua` reports normally carry the receiver IP, header From, and SPF/DKIM results, so for a week or two after adding a vendor, open the reports and find senders that are not aligned. Raise `p=reject` only after every legitimate sending path is confirmed aligned.

## 2. Bulk sender requirements and domain design

### 2.1 Gmail, Yahoo, and Outlook compared

Gmail and Yahoo have required bulk sender authentication since February 2024, and Microsoft Outlook.com since May 2025. The three are similar, but their thresholds, timelines, and errors differ.

| Item | Gmail | Yahoo | Outlook.com |
|---|---|---|---|
| Bulk threshold | **5,000+ messages per 24 hours** to personal Gmail — summed across the same primary domain; once reached, the status is permanent | publishes no number ("significant volume") — evaluated per authenticated domain and From domain | **5,000+ per 24 hours** to Microsoft consumer mail, same 5322.From domain |
| Authentication | both SPF and DKIM pass, plus DMARC of at least `p=none` | same | same |
| Alignment | at least one of SPF or DKIM aligned at org domain (both recommended) | same (relaxed accepted) | same (both recommended) |
| One-click unsubscribe | required for marketing and subscribed mail, honored within **48 hours** | required for promotional/marketing mail (enforced since June 2024), honored within 2 days | not part of the bulk authentication requirement |
| Spam complaint rate | under 0.3% (0.1% recommended); at 0.3% or above no mitigation; recovers after 7 straight days below 0.3% | under 0.3% (of mail delivered to the inbox) | focused on authentication |
| Enforcement | required since Feb 2024; **from November 2025 non-compliant traffic faces temporary and permanent rejections** | phased in since Feb 2024 | rejected from **2025-05-05**, `550 5.7.515` |
| Common | PTR (forward and reverse DNS), TLS transport, RFC 5322 format | RFC 5321/5322, PTR, TLS | PTR, RFC 2821/2822, no dynamic IPs |

At Gmail, once you cross 5,000 in a day, **the bulk classification is permanent**; reducing volume does not remove it. Only personal Gmail accounts count, not mail to Workspace. Outlook.com's April 2025 announcement first said non-compliant mail would go to Junk and was updated to rejection from 5 May 2025, with the error `550 5.7.515 Access denied, sending domain <domain> does not meet the required authentication level`. On that code, check the sending domain's SPF, DKIM, DMARC, and the `Return-Path` alignment first.

### 2.2 The 0.3% complaint rate and Gmail's FBL

Gmail's spam rate is the **Spam Rate** in Postmaster Tools: the share of DKIM-authenticated messages that recipients manually mark as spam, with mail delivered to the inbox as the denominator, not everything sent. Gmail recommends keeping it at or below 0.1%, and at 0.3% or higher a bulk sender becomes ineligible for mitigation until the rate stays below 0.3% for seven consecutive days. Data updates daily, and some days may be blank for low-volume domains.

One difference matters. **Gmail does not send a traditional feedback loop.** For user privacy it does not return individual spam reports, so SES `Complaint` events do not show Gmail users who marked a message as spam. Amazon SES `Complaint` events mostly come from mailboxes that send ARF (Abuse Reporting Format) reports, such as Yahoo and Outlook. If a large share of your list is Gmail, watch the spam rate in Postmaster Tools separately and never conclude "no complaints" from the `Complaint` event count alone. Yahoo requires every DKIM signing domain to enroll in its Complaint Feedback Loop, so enroll in CFL to receive Yahoo's ARF reports.

### 2.3 PTR, TLS, RFC 5322 — what code cannot fix

- **PTR (forward-confirmed reverse DNS)**: reverse lookup of the sending IP gives a hostname, and forward lookup of that hostname gives back the same IP. SES shared IPs already carry AWS-managed `amazonses.com` PTRs. If you run an SMTP relay on EC2 or use a dedicated IP, the IP owner (your cloud account) has to set the PTR.
- **TLS**: Gmail requires TLS in transit. An SMTP client often sends plaintext when STARTTLS is not accepted; setting `starttls.required=true` turns that into a visible failure.
- **RFC 5322**: missing or malformed `Date`, `Message-ID`, or `From` hurts deliverability even when authentication passes. `MimeMessageHelper` does not always generate a `Message-ID`, so set it yourself using the sending domain.

### 2.4 Subdomain separation and the DNS record set

Transactional and marketing mail have different lifecycles. A password reset blocked by an unsubscribe loses an account; a newsletter spam report damages domain reputation. Sending both from the same domain lets marketing complaint rates drag down transactional delivery.

```
example.com            organizational domain — DMARC: p=quarantine, sp=reject
├─ mail.example.com    transactional — From: no-reply@mail.example.com, SPF include:amazonses.com, DKIM d=mail.example.com
└─ news.example.com    marketing     — From: news@news.example.com, separate ESP SPF, one-click unsubscribe required
```

```mermaid
flowchart TB
  A["Org domain example.com<br/>DMARC p=quarantine · sp=reject"] --> B["Transactional: mail.example.com"]
  A --> C["Marketing: news.example.com"]
  B --> D["SPF include:amazonses.com<br/>DKIM d=mail.example.com"]
  B --> E["SPF and DKIM align with From<br/>no unsubscribe header by default"]
  C --> F["SPF for separate ESP<br/>DKIM d=news.example.com"]
  C --> G["RFC 8058 one-click unsubscribe<br/>plus a clear body link"]
```

A subdomain inherits the parent's DMARC policy, but if you publish a record at `_dmarc.mail.example.com` that record takes priority (RFC 9989's Tree Walk starts at the From domain). If you want a different policy per subdomain, publish it explicitly; otherwise manage it with the organizational policy alone. Either way, designing the **sending `From:` domain to equal the DKIM `d=`** under strict alignment means turning on `adkim=s` creates no problems.

## 3. RFC 8058 one-click unsubscribe

### 3.1 Two headers and the DKIM signature

RFC 8058 defines two headers that let a mail client finish an unsubscribe with a single POST.

```
List-Unsubscribe: <https://mail.example.com/unsubscribe/v1.eyJzdWIiOiIxMjM0In0.7f3a...>, <mailto:unsub@mail.example.com?subject=unsubscribe>
List-Unsubscribe-Post: List-Unsubscribe=One-Click
```

- `List-Unsubscribe` **must contain one HTTPS URI**, and may include other URIs such as `mailto:`.
- `List-Unsubscribe-Post` has exactly one key/value pair, `List-Unsubscribe=One-Click`.
- RFC 8058 §4 requires both headers to be **covered by a valid DKIM signature's `h=` tag**. Without that, the receiver may not show the one-click button at all (SHOULD NOT).

Signature coverage is where it most often breaks.

| Tool | Default behaviour | What to do |
|---|---|---|
| OpenDKIM | the default `SignHeaders` list dates from 2011 and lacks `List-Unsubscribe-Post` | add both headers to `SignHeaders` and to `OversignHeaders` |
| Nodemailer | default `headerFieldNames` omits `List-Unsubscribe-Post` and signs a repeated name only once, so it cannot oversign | add both headers to the list and set headers before signing |
| JavaMailSender + external signer | headers set in code must be signed by the signer as-is | verify the signer covers both headers and no hop adds headers after signing |

RFC 6376 §5.4 and §8.15 recommend **oversigning** — listing a header name one more time in `h=` than it occurs — to stop header injection attacks. Listing `list-unsubscribe` and `list-unsubscribe-post` twice each means any added copy breaks the signature. Confirm finally from the `h=` tag of a received message's `DKIM-Signature`.

By default, do not put one-click unsubscribe on transactional mail. Yahoo's FAQ says the requirement applies only to promotional and marketing messages, not order confirmations or password resets. Attaching `List-Unsubscribe` to transactional mail lets users cut off account notifications entirely; send notification settings to a separate preferences page instead.

### 3.2 Rules the server must follow

The client side of RFC 8058 is simple. Once the user consents, it sends an HTTPS **POST** to the URI in `List-Unsubscribe` with `List-Unsubscribe=One-Click` as the body, without cookies, HTTP authorization, or session context. The server must change the subscription state immediately, and there are rules.

1. **Accept both encodings**: the body arrives as `application/x-www-form-urlencoded` or `multipart/form-data`. A controller accepting only one returns 415 for the other mailbox.
2. **No redirect**: RFC 8058 forbids returning an HTTPS redirect (MUST NOT). Redirected POSTs have historically turned into GETs and failed. The server that receives the request **answers 2xx directly**.
3. **No login, cookies, or confirmation page**: no user is logged in when the mailbox sends the POST. Sending it to a login page or requiring a CSRF token makes the unsubscribe fail. With Spring Security, **exempt the path from CSRF and make it `permitAll`**.
4. **Never unsubscribe on GET**: security scanners and link previews prefetch links with GET. GET should only render a confirmation page; the state change happens only on the POST from that page's button.
5. **Idempotent**: repeated POSTs with the same token return 200. Retries and double clicks are common.
6. **Unforgeable token**: put no plaintext email in the URI; use an opaque HMAC-signed token. A click tracker wrapping the link in a redirect violates rule 2, so the unsubscribe link is never rewritten into a tracking URL.
7. **Honor within 48 hours**: Gmail requires 48 hours, Yahoo two days. In practice process immediately and sync to the external ESP asynchronously.

### 3.3 Token design and Spring implementation

Make the token an opaque `version.payload.signature` string. The payload holds the subscriber ID, list ID, and expiry; not the email address.

```java
@Component
public class UnsubscribeTokenService {

    private static final Base64.Encoder B64 = Base64.getUrlEncoder().withoutPadding();
    private final byte[] secret; // injected from Secrets Manager, never in code or config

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

Only POST changes state. GET returns a confirmation page, and the security config exempts this path from CSRF so the mailbox POST without a token is accepted.

```java
@RestController
public class UnsubscribeController {

    private final UnsubscribeTokenService tokens;
    private final SubscriptionService subscriptions;

    @PostMapping(path = "/unsubscribe/{token}", produces = MediaType.TEXT_HTML_VALUE,
            consumes = {MediaType.APPLICATION_FORM_URLENCODED_VALUE, MediaType.MULTIPART_FORM_DATA_VALUE})
    public ResponseEntity<String> oneClick(@PathVariable String token) {
        UnsubscribeToken parsed = tokens.verify(token); // 400 on failure
        subscriptions.unsubscribe(parsed.subscriberId(), parsed.listId()); // idempotent upsert
        return ResponseEntity.ok("<p>You have been unsubscribed.</p>"); // 2xx, no redirect
    }

    @GetMapping(path = "/unsubscribe/{token}", produces = MediaType.TEXT_HTML_VALUE)
    public ResponseEntity<String> confirmationPage(@PathVariable String token) {
        tokens.verify(token); // verify only, no state change
        return ResponseEntity.ok("""
                <form method="post">
                  <button type="submit">Unsubscribe</button>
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
    participant U as User
    participant M as Mail client
    participant S as Unsubscribe server
    participant D as Database
    U->>M: Click one-click unsubscribe
    M->>S: HTTPS POST /unsubscribe/:token
    Note over M,S: Body List-Unsubscribe=One-Click (no cookies)
    S->>S: HMAC verify (constant-time compare)
    S->>D: Idempotent subscription update
    D-->>S: Done
    S-->>M: 200 OK (no redirect)
    Note over S,D: GET never changes state
```

An unsubscribe ends only that list and never touches transactional recipients. Record `unsubscribed_at` and the source (`one-click`, `link`, `api`) so later you can answer "why did this mail not arrive".

## 4. The Amazon SES v2 bounce and complaint pipeline

### 4.1 Configuration Set → SNS → SQS → worker

Sending through SES is not the end of the job. Hard bounces (no such address) and spam complaints have to feed a **do-not-send list** so domain reputation and sending quotas stay healthy. The standard SES v2 architecture looks like this.

```mermaid
flowchart TB
  A["Spring Boot send request<br/>ConfigurationSetName=trans"] --> B["Amazon SES v2"]
  B --> C["Configuration Set: trans"]
  C --> D["Event destination<br/>BOUNCE · COMPLAINT · DELIVERY"]
  D --> E["SNS topic: ses-feedback"]
  E --> F["SQS queue: ses-feedback<br/>RawMessageDelivery=true"]
  F --> G["Worker (idempotent consumer)"]
  G --> H[("email_suppressions · email_events")]
  F -- "5 receive failures" --> I["DLQ: ses-feedback-dlq"]
  G --> J["Pre-send suppression check · metrics"]
```

```bash
# 1) account-level suppression: auto-add hard bounces and complaints
aws sesv2 put-account-suppression-attributes --suppressed-reasons BOUNCE COMPLAINT

# 2) configuration set
aws sesv2 create-configuration-set --configuration-set-name trans

# 3) event destination — subscribe to BOUNCE and COMPLAINT (and optionally DELIVERY)
aws sesv2 create-configuration-set-event-destination \
  --configuration-set-name trans \
  --event-destination-name sns-feedback \
  --event-destination '{"Enabled":true,"MatchingEventTypes":["BOUNCE","COMPLAINT","DELIVERY"],"SnsDestination":{"TopicArn":"arn:aws:sns:ap-northeast-2:123456789012:ses-feedback"}}'
```

Prefer `RawMessageDelivery=true` on the SQS subscription. By default the body is an SNS envelope (`{"Type":"Notification","Message":"{\"eventType\":...}"}`), so you parse JSON twice and pull metadata from `MessageAttributes`. With raw delivery the body is the SES event JSON itself. A standard queue is **at-least-once**, so the same event arrives more than once; make handling idempotent with a unique key on `feedbackId` or an upsert keyed on `email`.

### 4.2 Three layers of suppression — account, configuration set, tenant

SES suppression is account-level per region by default, and a configuration set can override it. Accounts created after 25 November 2019 have the account-level list enabled by default, adding bounced and complaining addresses automatically.

| Level | What it does | Caveat |
|---|---|---|
| Account | when `BOUNCE`·`COMPLAINT` are set, hard bounces and complaints are added automatically | addresses are **stored exactly as received, case-sensitive** — API removal needs the exact spelling |
| Configuration set | ① no override (use account settings) ② **override with no suppression at all** ③ override with chosen reasons only | ② is dangerous: it ignores the account list and only the global list remains |
| Tenant | multi-tenancy with `SuppressionScope=TENANT` uses the tenant list | once set, requests without a tenant name are rejected |

Suppression applies only when the address is on the list **and its suppression reason matches the configured reasons**. If the account is set to bounces only and the address is there because of a complaint, SES still attempts delivery. Only hard bounces are added; soft bounces such as mailbox full are not. When an account's sending is paused, SES deletes the account-level list after 90 days, so don't assume the list survives a pause.

### 4.3 The silent failure — `OnAccountSuppressionList`

This is the behaviour most teams miss. Send to an address on the suppression list and the **`SendEmail` API returns a normal `MessageId`**, with no error or exception. SES does not attempt delivery; instead it publishes a `Bounce` event with `Permanent` / `OnAccountSuppressionList` to the event destination. That event is not counted in the bounce rate but is counted against the sending quota. In other words, if you do not consume feedback, the user never gets the mail while your logs say "sent".

| bounceType | bounceSubType | Meaning | App action |
|---|---|---|---|
| `Permanent` | `General`, `NoEmail` | hard bounce — no such address or domain | **suppress** |
| `Permanent` | `Suppressed` | SES global list (recent hard-bounce history) | suppress |
| `Permanent` | `OnAccountSuppressionList` | account suppression list — API succeeded | already suppressed; record event |
| `Permanent` | `EmailValidationSuppressed` | failed email validation | suppress |
| `Transient` | `MailboxFull`, `General`, `ContentRejected` | transient — SES gave up retrying | do not suppress |
| `Transient` | `AutoReply` | auto-reply (out of office) — message reached the mailbox | **never suppress** |

`Transient`/`AutoReply` was added on 2026-12-17. Before that, out-of-office replies were indistinguishable from `General` transient bounces; now they are a delivery signal. Conversely, putting them into the suppression list like a hard bounce throws away working addresses.

SES publishes **only hard bounces and the soft bounces it no longer retries**. One or two transient failures produce no event, so building the list from events does not over-suppress. Do be careful with `complainedRecipients` in a `Complaint` event. Most ISPs redact the complainer's address, so SES may list every recipient on the complaining domain. Suppressing that list wholesale blocks unrelated users. Suppress individually only when `complainedRecipients` has a single address; when it has several, monitor complaint rate per domain and pause sending. Ignore complaints whose `complaintFeedbackType` is `not-spam`.

### 4.4 Event JSON and idempotent consumption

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

Keep the raw events separate from the suppression list.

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

The consumer's core rule: do not depend on order, and make processing the same event twice produce the same result — an upsert.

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
        // Transient (including AutoReply and MailboxFull) is not suppressed
    } else {
        List<String> complained = event.complainedRecipients();
        if (!"not-spam".equals(event.complaintFeedbackType())) {
            if (complained.size() == 1) {
                suppressionRepo.upsert(complained.get(0), "complaint", null, null, event.messageId());
            } else {
                metrics.complaintDomainBatch(event.messageId(), complained.size()); // domain-level alert
            }
        }
    }
}
```

Keep permissions minimal. The SNS topic policy allows publishing only from `ses.amazonaws.com`, with conditions on `AWS:SourceAccount` and `AWS:SourceArn` so another account's SES cannot publish. The SQS queue policy allows `sns:Subscribe` only from that topic, and the worker IAM has only `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `sqs:GetQueueAttributes`, plus `sqs:SendMessage` on the DLQ. Set a DLQ `maxReceiveCount` (say 5); messages that exceed it are kept for 14 days for review and replay.

Check our own suppression table before every send.

```sql
SELECT 1 FROM email_suppressions WHERE email = lower($1);
```

That lookup cuts down on mail silently dropped as `OnAccountSuppressionList`, and lets you answer immediately when a customer asks why a message never arrived.

## 5. Spring Boot 4 `JavaMailSender` in practice

### 5.1 Boot 4 mail auto-configuration and the infinite timeout

In Spring Boot 4, mail auto-configuration moved to `org.springframework.boot.mail.autoconfigure` (`MailProperties`, `MailSenderAutoConfiguration`, `MailHealthContributorAutoConfiguration`). The dependency is `spring-boot-starter-mail`, and a `JavaMailSender` is created automatically when `spring.mail.host` is set.

The most dangerous default is that **timeouts are infinite**. The Spring Boot reference itself notes that certain default timeouts are infinite and should be changed so a thread is not blocked by an unresponsive mail server. `mail.smtp.connectiontimeout`, `mail.smtp.timeout` (read), and `mail.smtp.writetimeout` all default to 0 (infinite). With Actuator present, `MailHealthIndicator` calls `testConnection()`; if that one request hangs in connect, `/actuator/health` itself stops responding. spring-boot issue #42152 reproduced exactly this and the maintainer declined (status: declined) to change the default, saying it aligns with the underlying library. You have to set it yourself.

- Set all three timeouts (for example connect 5s, read 10s, write 5s).
- If a mail server outage should not make the whole service unhealthy, exclude it with `management.health.mail.enabled=false` or move it out of the critical health group.
- Even on a thread pool (virtual threads included), synchronous sends without a timeout park the thread forever, so pair sending with a dedicated executor.

In Boot 4, properties whose map keys contain dots use **bracket notation** in YAML; leaving dots bare can be read as nested structure.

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

### 5.2 Do not mix up ports 587 and 465

| | Port 587 (Submission) | Port 465 (SMTPS) |
|---|---|---|
| Encryption | connect plain, then upgrade with **STARTTLS** | **implicit TLS** from the first byte |
| Setting | `mail.smtp.starttls.enable=true` (+ `starttls.required=true`) | `mail.smtp.ssl.enable=true` |
| Common mistake | turning on `ssl.enable` and failing the handshake | turning on `starttls.enable` and timing out |
| Notes | supported by the SES SMTP endpoint; much of the cloud blocks port 25 | SES SMTP supports 465 too |

SES SMTP credentials are not IAM access keys. Create an IAM user with `ses:SendRawEmail`/`ses:SendEmail`, derive the SMTP username and password for that user, and inject them from Secrets Manager or environment variables. Setting `mail.smtp.ssl.enable` and `starttls.enable` together fails on one side every time.

### 5.3 Connection reuse — no pool means a new connection each time

`JavaMailSender` has no connection pool in the standard library. Each send repeats the SMTP connect, authentication, and QUIT; as rate grows, TCP connections and TLS handshakes become the bottleneck. There are two alternatives.

- **SMTP connection pool**: `org.simplejavamail:smtp-connection-pool` `5.2.0` (2026-12-24) keeps Jakarta Mail `Transport` connections open and leases each exclusively to one caller. Defaults are lazy, up to 4 connections per Session, with a 10-second idle expiry; a failed lease should be cut with `invalidate()`.
- **Call the SES v2 API directly**: `SesV2Client.sendEmail` is HTTPS, so there is no SMTP timeout problem, and its `MessageId` maps straight into `email_events`. In exchange you manage the SDK's API timeouts and retries yourself, and `SendEmail`'s simple content cannot carry custom headers — if you need `List-Unsubscribe`, send raw MIME.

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
                lease.invalidate(); // connection state uncertain — do not reuse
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

Even with a pool, keep the `spring.mail.properties` timeouts. Bound waiting for a pool lease with its own timeout.

### 5.4 Transaction boundaries — send after commit

The most common anti-pattern is calling `mailSender.send()` inside a `@Transactional` method.

- When SMTP is slow, the DB connection and row locks are held for tens of seconds. With an infinite timeout, the transaction is infinite too.
- If the mail goes out and the DB rolls back, the user got a message about an account that does not exist.
- Conversely, if the DB commits and the mail fails, there is no retry path.

The right shape is to send **after the DB commits**. Choose by criticality.

| Pattern | Where it fits | Properties |
|---|---|---|
| `@TransactionalEventListener(AFTER_COMMIT)` + async executor | verification codes and notifications where some loss is tolerable | simple, no retry, lost if the app dies |
| Transactional outbox + poller/relay | welcome mail and receipts that must not be lost | at-least-once, needs an idempotency key, slightly delayed |

```java
@Component
public class SignupMailListener {
    private final MailDispatcher dispatcher;

    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)
    public void on(UserRegistered event) {
        dispatcher.dispatch(event.userId()); // SMTP I/O on a separate executor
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
        helper.setSubject("This week's news");
        helper.setHeader("Message-ID", "<" + UUID.randomUUID() + "@mail.example.com>");
        helper.setHeader("List-Unsubscribe",
                "<https://mail.example.com/unsubscribe/" + tokens.sign(subscriberId, "news") + ">");
        helper.setHeader("List-Unsubscribe-Post", "List-Unsubscribe=One-Click");
        helper.setText(html, true);
        sender.send(mime);
    }
}
```

Whether headers set with `helper.setHeader(...)` are signed is the premise of RFC 8058. Through SES the message must go as **raw MIME**, not simple content, so arbitrary headers survive — that is `SendEmail` with `Content.Raw` holding the `MimeMessage` bytes, or `SendRawEmail`.

Classify retries by exception. If the SMTP reply inside `MailSendException` is `4xx`, it is transient: retry two or three times with exponential backoff. If it is `5xx` (authentication failure, rejected address), do not retry. Either way, keep an application-level message ID so **the same message is never sent twice**, and never mark a failed send as sent.

For related designs, see [Timeouts and Connection Pools in Practice](/en/posts/timeout-and-connection-pool-design/) for timeout budgets and pool sizing, [Transactional Outbox Pattern](/en/posts/transactional-outbox-pattern/) for post-commit publishing, and [Idempotency Keys in Practice](/en/posts/idempotency-key-design/) for retries and idempotency.

## 6. Production diagnosis, incident response, and checklist

### 6.1 Start with the received headers and DNS commands

When something breaks, look at the **received message source**, not the code. Gmail writes `Authentication-Results` in the headers.

```
Authentication-Results: mx.google.com;
       dkim=pass header.i=@mail.example.com header.s=ses2026a header.b="...";
       spf=pass (google.com: domain of ... designates ... as permitted sender) smtp.mailfrom=...;
       dmarc=pass (p=QUARANTINE sp=REJECT) header.from=mail.example.com
```

Check whether the domains in `dkim=` and `spf=` align with `header.from`, and whether `header.s=` is the selector currently signing. `dkim=fail (body hash did not verify)` means the body changed after signing; `dkim=none` means no signature or a missing selector DNS record.

```bash
dig +short TXT example.com                 # SPF
dig +short TXT _dmarc.example.com          # DMARC
dig +short TXT ses2026a._domainkey.mail.example.com   # DKIM public key
dig +short CNAME ses2026a._domainkey.mail.example.com # when using Easy DKIM CNAMEs
```

Following `include` terms by hand to count SPF lookups quickly shows when you pass 10. Running a tool such as `checkdmarc` in CI or a periodic check stops the count from creeping up unnoticed.

### 6.2 Common failures and responses

| Symptom | Cause | Response |
|---|---|---|
| `550 5.7.515` from Outlook | bulk sender authentication missing | both SPF and DKIM pass, DMARC `p=none` or stricter, From aligned |
| Gmail spam folder or rejection | alignment failure, missing one-click, rising complaint rate | check `Authentication-Results`, Postmaster Tools spam rate and compliance status |
| SPF `permerror` | over 10 lookups, over 2 void lookups, duplicate `v=spf1` TXT | clean vendors, write `ip4` directly, split subdomains |
| DKIM `body hash did not verify` | body or headers modified after signing (tracking links, disclaimer, relay headers) | sign at the last hop, never modify after signing |
| No one-click button in Gmail | both headers missing from DKIM `h=`, or no valid DKIM signature | sign both headers including oversigning, verify on a received message |
| `SendEmail` succeeds, mail never arrives | account suppression list (`OnAccountSuppressionList`) | check the list before sending, consume events, review and remove the address |
| `/actuator/health` hangs | infinite SMTP timeout plus `MailHealthIndicator` | set all three timeouts, `management.health.mail.enabled=false` |
| Connect timeout on 465 | `starttls.enable` set | `mail.smtp.ssl.enable=true` |
| Out-of-office address blocked | suppressing `Transient`/`AutoReply` | suppress `Permanent` only |
| Unrelated users blocked | bulk-suppressing `complainedRecipients` (ISP redaction) | suppress individually only for a single address, alert per domain otherwise |

### 6.3 Metrics and alerts

For email, "sent", "delivered", and "read" are all different. Track at least these daily.

- sends, `Delivery` events, delivery rate
- hard bounce rate (`Permanent General/NoEmail` ÷ sends) — above 2% puts the SES account under review
- complaint rate — `Complaint` ÷ delivered, Gmail via Postmaster Tools. Warn at 0.1%, page at 0.3%
- suppression list growth, by `reason` and `bounce_subtype`
- SQS `ApproximateNumberOfMessagesVisible` and DLQ `ApproximateNumberOfMessages`
- SMTP failure rate, with `MailSendException` classified 4xx vs 5xx

For metrics collection and structured logging see [Structured Logging and Metrics in Practice](/en/posts/structured-logging-and-metrics-design/); for SQS consumption and DLQ operations see [Message Queues in Practice](/en/posts/message-queue-kafka-rabbitmq-sqs-design/).

### 6.4 A practical 12-item checklist

1. Does each sending domain have **one** SPF TXT with 10 or fewer DNS lookups?
2. Are transactional and marketing subdomains separate, and does each DKIM `d=` align with its `From:`?
3. Are DKIM keys 2048-bit, and do you keep the old selector for a few days during rotation?
4. Do you receive DMARC `rua` reports and read them, and did you raise `p=reject` step by step after confirming alignment?
5. Did you apply the RFC 9989 changes (`t`, `np`, `psd`) with older receivers' compatibility in mind?
6. Do marketing messages carry `List-Unsubscribe` and `List-Unsubscribe-Post`, both inside the DKIM `h=` (with oversigning)?
7. Does the unsubscribe POST finish with 2xx and no redirect, exempt from CSRF and login, with GET changing no state?
8. Does the unsubscribe token use HMAC signing, expiry, and constant-time comparison, without exposing plaintext email?
9. Does the SES configuration set event destination deliver BOUNCE and COMPLAINT via SNS → SQS (with DLQ, raw), and is the worker idempotent?
10. Are the account suppression reasons (`BOUNCE`, `COMPLAINT`) and configuration set overrides combined as intended, with a pre-send suppression check?
11. Are `mail.smtp.connectiontimeout`, `timeout`, and `writetimeout` set, with only the correct one of 587/465 configured?
12. Does SMTP sending run outside `@Transactional` (after commit or via outbox), retrying 4xx and not 5xx?

### 6.5 Related posts

- [Transactional Outbox Pattern in Practice — from dual writes to SKIP LOCKED polling, Debezium CDC, and partition cleanup](/en/posts/transactional-outbox-pattern/)
- [Idempotency Keys in Practice — the Idempotency-Key draft, PostgreSQL locking, retry policy](/en/posts/idempotency-key-design/)
- [Timeouts and Connection Pools in Practice — layered timeout budgets and HikariCP sizing](/en/posts/timeout-and-connection-pool-design/)
- [Message Queues in Practice — Kafka, RabbitMQ, SQS compared and DLQ operations](/en/posts/message-queue-kafka-rabbitmq-sqs-design/)
- [Webhook Design in Practice — HMAC verification, raw body traps, retries, and SSRF defense](/en/posts/webhook-design/)
- [Data Encryption in Practice — Argon2id, AES-256-GCM, and AWS KMS envelope encryption](/en/posts/data-encryption-argon2id-kms-envelope-design/)
- [Structured Logging and Metrics in Practice — JSON logs, PII masking, AsyncAppender, high cardinality](/en/posts/structured-logging-and-metrics-design/)

---

Email delivery is hard not because of the code but because of the **contracts with the outside world**. Receiving servers check our mail with SPF, DKIM, and DMARC; users leave the list with one-click unsubscribe; SES silently skips addresses on its suppression list. Match those three to the standards and official documentation, and you get a system that can answer "why" when a message never reached the inbox. Authentication records are not a one-time setup; keeping selector rotation, policy escalation, and suppression cleanup part of operations is the point.
