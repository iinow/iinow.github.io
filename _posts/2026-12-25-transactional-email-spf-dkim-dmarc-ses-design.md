---
layout: post
title: "이메일 발송 실무 설계 — SPF·DKIM·DMARC(RFC 9989), RFC 8058, SES 반송 파이프라인, Spring Mail까지"
summary: "RFC 9989로 바뀐 DMARC, SPF 10 lookup과 DKIM 셀렉터 회전, RFC 8058 원클릭 수신 거부, SES v2 반송·신고 파이프라인, Spring Boot 4 Mail 타임아웃까지 실무 설계를 정리합니다."
image: /img/og/transactional-email-spf-dkim-dmarc-ses-design.png
image_alt: "이메일 발송 실무 설계 — SPF·DKIM·DMARC(RFC 9989), RFC 8058, SES 반송 파이프라인, Spring Mail까지"
category: 개발
lang: ko
ref: transactional-email-spf-dkim-dmarc-ses-design
---

<dl class="facts">
  <div><dt>DMARC 표준</dt><dd>RFC 9989</dd></div>
  <div><dt>대량 발송 기준</dt><dd>5,000<small>건/일</small></dd></div>
  <div><dt>스팸 신고율 한도</dt><dd class="long">&lt;0.3%</dd></div>
  <div><dt>원클릭 수신 거부</dt><dd>RFC 8058</dd></div>
</dl>

이메일은 백엔드가 붙는 의존성 중 가장 늦게 문제가 드러나는 쪽입니다. 가입 인증 메일이 안 오기 시작하면 그때서야 DNS TXT 레코드를 열어 보게 되고, 고객이 스팸함으로 옮기기 시작하면 이미 도메인 평판은 깎인 뒤입니다. 코드는 `MailException` 하나 없이 200을 돌려줬는데, 받는 쪽은 메일을 버렸거나 아예 보내지 않았을 수 있습니다.

2026년 5월, IETF는 11년 만에 DMARC를 새 표준으로 올렸습니다. **RFC 9989**(DMARC, Standards Track)가 RFC 7489와 RFC 9091을 대체했고, 집계 리포트는 RFC 9990, 실패 리포트는 RFC 9991로 나뉘었습니다. 그 사이 Gmail·Yahoo·Microsoft는 5,000건 이상 보내는 도메인에 SPF·DKIM·DMARC와 원클릭 수신 거부를 사실상 강제했고, Amazon SES는 계정 수준 억제 목록(suppression list)을 기본으로 켜 두었습니다.

이 글은 **RFC 9989·RFC 7208·RFC 8058, Amazon SES v2, Spring Boot 4.2 기준**으로 이메일 발송을 프로덕션에 올리기 전에 정해야 할 설계를 여섯 갈래로 정리합니다.

1. 이메일 인증의 세 축 — SPF, DKIM, DMARC(RFC 9989)와 셀렉터 회전
2. 대량 발송자 요구사항 — Gmail·Yahoo·Outlook 비교, 신고율, 도메인 분리
3. RFC 8058 원클릭 수신 거부 — 헤더, DKIM 서명, 서버 처리 규칙과 토큰 설계
4. Amazon SES v2 반송·신고 파이프라인 — Suppression List와 `OnAccountSuppressionList` 함정
5. Spring Boot 4 `JavaMailSender` 실무 설계 — 무한 타임아웃, 587/465, 커넥션 풀, 트랜잭션 경계
6. 운영 진단·장애 대응·체크리스트 12항목

## 1. 이메일 인증의 세 축 — SPF, DKIM, DMARC(RFC 9989)

### 1.1 세 검사가 보는 것이 다르다

SMTP로 메일이 오가면 도메인이 두 군데에 적힙니다. 하나는 봉투(envelope)의 `MAIL FROM` 주소 — 받는 서버가 `Return-Path` 헤더에 적어 두는 5321.MailFrom 이고, 다른 하나는 본문 머리의 `From:` — 사용자가 보는 5322.From 입니다. 세 가지 인증은 각각 다른 것을 봅니다.

| 검사 | 보는 도메인 | 검증 내용 | 기준 |
|---|---|---|---|
| SPF | 봉투 `MAIL FROM` | 발신 IP가 그 도메인의 허용 목록에 있는가 | RFC 7208 |
| DKIM | 서명의 `d=` | 헤더·본문이 서명 대상과 일치하고 `d=` 도메인의 공개키로 검증되는가 | RFC 6376 |
| DMARC | 머리 `From:` | `From:` 도메인이 SPF 또는 DKIM의 인증 도메인과 **정렬(aligned)** 됐는가. 실패 시 `p` 정책 | RFC 9989 |

핵심은 **DMARC의 정렬**입니다. SPF가 통과해도 발신 도메인이 `amazonses.com` 이고 `From:` 이 `@mail.example.com` 이라면 조직 도메인이 달라 정렬은 실패입니다. DKIM도 마찬가지로 `d=amazonses.com` 으로 서명하면 정렬되지 않습니다. 정렬은 두 수준이 있습니다.

- **relaxed**(`r`, 기본값): 조직 도메인(organizational domain)만 같으면 통과. `mail.example.com` 과 `example.com` 은 같은 조직 도메인입니다.
- **strict**(`s`): 서브도메인까지 정확히 같아야 통과. `From:` 이 `@mail.example.com` 이면 `d=mail.example.com` 이어야 합니다.

Gmail·Yahoo·Outlook 모두 "SPF·DKIM 중 하나 이상의 조직 도메인이 `From:` 과 정렬"을 요구하고, 둘 다 정렬할 것을 권장합니다. SPF는 전달(forwarding)에서 깨지기 쉽고 DKIM은 본문이 바뀌면 깨지기 때문에, 둘 중 하나가 죽어도 DMARC가 통과하도록 **둘 다 `From:` 도메인에 정렬**해 두는 것이 정석입니다.

### 1.2 SPF — 10 lookup 제한과 조용한 permerror

SPF 레코드는 도메인당 `v=spf1` 로 시작하는 TXT 레코드 하나입니다. 같은 이름에 `v=spf1` 레코드가 둘 이상 있으면 RFC 7208 §4.5는 즉시 `permerror` 로 처리합니다. SPF는 `MAIL FROM` 도메인에만 적용되고, 서브도메인은 부모의 SPF를 상속하지 않으므로 보내는 주소의 도메인마다 레코드가 있어야 합니다.

RFC 7208 §4.6.4의 평가 제한이 실무에서 가장 자주 걸립니다.

- **DNS 조회 10회 제한**: `include`, `a`, `mx`, `ptr`, `exists` 메커니즘과 `redirect` 수정자가 카운트됩니다. `all`·`ip4`·`ip6`·`exp` 는 제외입니다. 중첩된 `include` 안의 조회도 전역 합계에 더해지고, 초과하면 `permerror` 입니다.
- **void lookup 2회 권고**: 응답은 왔는데 레코드가 없거나 NXDOMAIN인 조회가 2회를 넘으면 권고상 `permerror` 입니다. 오타 난 `include` 하나가 조용히 카운트를 먹습니다.
- **`mx`·`ptr` 부가 제한**: `mx` 하나는 주소 레코드 최대 10개, `ptr` 은 SHOULD NOT 사용입니다.
- **10회 초과가 곧 DMARC 실패는 아님**: SPF가 `permerror` 여도 DKIM이 `From:` 과 정렬돼 통과하면 DMARC는 통과합니다. 그래서 SPF 오류는 DKIM이 받쳐 주는 동안 조용히 묻혀 있다가, DKIM 서명자가 바뀌는 날 함께 터집니다.

실무 대응은 세 가지입니다. 첫째, 쓰지 않는 벤더의 `include`를 걷어내고 `ip4` 로 직접 적을 수 있으면 적습니다. 둘째, 고정 IP가 아닌 서비스라서 include를 평탄화(flatten)해야 한다면 그 서비스가 IP를 바꿀 때 갱신되는지 반드시 확인합니다. 셋째, 트랜잭션 메일과 마케팅 메일을 서브도메인으로 나눠 각자의 SPF를 짧게 유지합니다.

```dns
; 트랜잭션: Amazon SES(커스텀 MAIL FROM 도메인)
mail.example.com.     TXT  "v=spf1 include:amazonses.com ~all"
; 마케팅: 별도 ESP
news.example.com.     TXT  "v=spf1 include:spf.example-esp.com ~all"
; 조직 도메인 자체에서 보내는 일이 없다면 아무것도 없는 것이 낫다
```

`~all`(softfail)과 `-all`(fail)은 모두 DMARC 관점에서는 인증 실패로 집계됩니다. 새 벤더를 붙이는 동안에는 `~all` 로 두고, 발신 경로가 고정되면 `-all` 로 조입니다. SES는 커스텀 MAIL FROM 도메인을 쓰지 않으면 봉투 발신자가 `amazonses.com` 이 되어 SPF 정렬이 불가능하므로, DMARC 정렬은 DKIM에 의존하게 됩니다.

### 1.3 DKIM — 셀렉터, 서명 대상, 그리고 회전

DKIM은 메시지의 일부 헤더와 본문 해시에 서명해 `DKIM-Signature` 헤더로 붙이고, 수신자는 `<selector>._domainkey.<domain>` TXT에서 공개키를 받아 검증합니다.

```
DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed;
        d=mail.example.com; s=ses2026a;
        h=from:to:subject:date:message-id:list-unsubscribe:list-unsubscribe-post;
        bh=...; b=...
```

```dns
ses2026a._domainkey.mail.example.com.  TXT  "v=DKIM1; k=rsa; p=MIIBIjANBg..."   ; 2048비트
```

주의할 점은 서명 시점입니다. 서명된 뒤에 헤더나 본문을 한 글자라도 바꾸면 `bh=`/`b=` 가 깨집니다. 링크 클릭 추적을 위해 URL을 감싸거나, 발송 게이트웨이가 서명 후에 서명 문구(disclaimer)를 붙이거나, 수신 거부 헤더를 릴레이가 나중에 추가하면 그 메시지는 DKIM 실패입니다. **바꿀 것은 전부 바꾼 뒤에 마지막 홉에서 서명**합니다.

**셀렉터 회전**은 키를 주기적으로 바꾸는 작업입니다. 셀렉터(`s=`)가 다르면 같은 도메인에 공개키를 여러 개 둘 수 있으므로, 새 셀렉터를 먼저 게시하고 → 서명을 새 셀렉터로 옮기고 → 이전 셀렉터를 며칠 유지한 뒤 지웁니다. 큐에 남아 지연 전달되는 메일이 이전 셀렉터로 서명돼 있기 때문입니다.

- **Microsoft 365**: `selector1._domainkey`·`selector2._domainkey` CNAME 두 개를 모두 게시해야 하고 한 번에 하나만 서명에 쓰입니다. 회전을 눌러도 새 키가 서명을 시작하기까지 **96시간(4일)** 이 걸리고, 진행 중에는 다시 회전할 수 없습니다. 2025년 5월 이후 추가한 도메인은 CNAME 대상 형식이 바뀌었으니 `Get-DkimSigningConfig` 로 실제 값을 받아 게시합니다.
- **Google Workspace**: 관리 콘솔에서 도메인 DKIM 인증을 켜고 2048비트 키를 게시합니다. Gmail은 `s=google` 등을 쓰므로 Workspace가 관리하는 값을 그대로 따릅니다.
- **Amazon SES Easy DKIM**: 토큰 3개짜리 CNAME 3개를 게시하면 SES가 **2048비트 키로 자동 서명·회전**합니다(기본값, 1024로 낮출 수는 있지만 24시간에 한 번만). 호스팅 영역은 리전·자격 증명마다 다르므로 응답의 `SigningHostedZone` 값을 그대로 씁니다. BYODKIM은 TXT 한 개로 직접 회전할 수 있지만, Easy DKIM으로 전환하는 동안 상태가 pending이면 서명 없이 발송될 수 있어 서브도메인을 경유하거나 점검 시간에 전환합니다.

참고로 **DKIM2**는 아직 표준이 아닙니다. `draft-ietf-dkim-dkim2-spec-12`(2026-12-20)까지 진행됐지만 여전히 WG Document이고 Working Group Last Call 전이므로, 지금은 DKIM2용 DNS 레코드를 게시하지 말고 기존 DKIM(RFC 6376)을 건강하게 유지하는 것이 맞습니다.

### 1.4 DMARC — RFC 7489에서 RFC 9989으로

DMARC 레코드는 `_dmarc.<domain>` TXT이며, `From:` 도메인의 정책(`p`), 서브도메인 정책(`sp`), 리포트 주소(`rua`)를 담습니다.

```dns
_dmarc.example.com.       TXT  "v=DMARC1; p=quarantine; sp=reject; np=reject; adkim=s; aspf=s; rua=mailto:dmarc-reports@example.com; fo=1"
_dmarc.mail.example.com.  TXT  "v=DMARC1; p=reject; rua=mailto:dmarc-reports@example.com"
```

2026년 5월 20일 공개된 RFC 9989가 바꾼 내용은 다음과 같습니다.

| 항목 | RFC 7489 (2015) | RFC 9989 (2026-05) |
|---|---|---|
| 문서 지위 | Informational | Standards Track, RFC 9091까지 대체 |
| 조직 도메인 판별 | Public Suffix List(PSL) 의존 | **DNS Tree Walk** + Public Suffix Domain(PSD) |
| 단계적 시행 | `pct=0..100` | `pct` 제거 → **`t=y`/`t=n`** (한 단계 완화 여부만) |
| 리포트 태그 | `rf`, `ri` | 제거. 집계 리포트 RFC 9990, 실패 리포트 RFC 9991로 분리 |
| 미존재 서브도메인 | 없음 | **`np=`** (Non-existent subdomain Policy) |
| PSD 표시 | RFC 9091(실험) | **`psd=y`/`psd=n`** 태그로 통합 |

**DNS Tree Walk**는 `_dmarc.<From 도메인>` 에 레코드가 없으면 부모 라벨을 하나씩 떼며 올라가며 `_dmarc.<부모>` 를 조회하는 방식입니다. `psd=n`/`psd=y` 가 적힌 레코드를 만나면 멈추고, 질의가 과도해지지 않도록 **라벨 8개**를 넘는 도메인은 상위 라벨부터 잘라 최대 8번 조회합니다. 이 덕분에 큰 조직이 `example.com` 은 그대로 두고 `_dmarc.div.example.com` 에 별도 정책을 둘 수 있고, 하위 부서 도메인은 `np` 로 미존재 주소 정책을 정할 수 있습니다.

**`t` 태그와 호환성 함정**: RFC 9989에서 `t=y` 는 "선언한 정책보다 한 단계 완화해 적용해 달라"는 뜻입니다(`p=quarantine` → `none`, `p=reject` → `quarantine`). 그런데 기존 RFC 7489 기반 수신자에게 `t=y` 는 모르는 태그라 그냥 무시되고 `p` 가 그대로 적용됩니다. 2026년 12월 현재 Gmail·Yahoo·Outlook의 발신자 가이드라인은 아직 `pct`/`t=` 전환을 강제하지 않으므로, **`t=y` 를 표준처럼 기대하지 말고** 정책은 `p=none` → `quarantine` → `reject` 사다리를 실제 데이터로 올리는 편이 안전합니다. `pct` 를 쓴다면 RFC 9989 수신자는 무시합니다.

```mermaid
flowchart TB
  A["메일 도착"] --> B["SPF 검사 (MAIL FROM)"]
  A --> C["DKIM 검증 (d=)"]
  B --> D["From 도메인과 정렬 확인"]
  C --> E["From 도메인과 정렬 확인"]
  D --> F{"SPF 또는 DKIM 정렬 통과?"}
  E --> F
  F -- "예" --> G["DMARC 통과"]
  F -- "아니오" --> H["정책 조회: p · sp · np"]
  H --> I{"t=y 테스트 모드?"}
  I -- "예" --> J["한 단계 완화해 적용"]
  I -- "아니오" --> K["none · quarantine · reject"]
```

DMARC는 `From:` 위조를 막는 장치이고, 실패한 메시지를 어떻게 할지는 수신자가 정합니다. `rua` 집계 리포트에는 대개 수신자 IP·헤더 From·SPF/DKIM 결과가 담겨 오므로, 새 벤더를 붙인 뒤 1~2주는 반드시 리포트를 열어 정렬되지 않는 발신 경로를 찾습니다. `p=reject` 는 인증이 정렬된 발신 경로가 전부 확인된 뒤에야 올립니다.

## 2. 대량 발송자 요구사항과 도메인 설계

### 2.1 Gmail·Yahoo·Outlook 비교

2024년 2월부터 Gmail과 Yahoo가, 2025년 5월부터 Microsoft Outlook.com이 대량 발신자 인증을 요구합니다. 세 곳의 기준은 비슷하지만 숫자와 시행 시점, 에러가 다릅니다.

| 항목 | Gmail | Yahoo | Outlook.com |
|---|---|---|---|
| 대량 기준 | 개인 Gmail에 24시간 **5,000건 이상** — 같은 주 도메인 합산, 한 번 도달하면 영구 분류 | 수치를 공개하지 않음("상당한 물량") — 인증 도메인·From 도메인 단위로 평가 | Microsoft 소비자 메일에 24시간 **5,000건 이상**, 같은 5322.From 도메인 |
| 인증 | SPF·DKIM **둘 다** 통과 + DMARC 최소 `p=none` | 동일 | 동일 |
| 정렬 | SPF·DKIM 중 하나 이상 조직 도메인 정렬 (둘 다 권장) | 동일 (relaxed 허용) | 동일 (둘 다 권장) |
| 원클릭 수신 거부 | 마케팅·구독 메일 필수, **48시간 내** 처리 | 프로모션·마케팅 메일 필수(2024-06 집행), 2일 내 처리 | 대량 인증 요건에 포함하지 않음 |
| 스팸 신고율 | 0.3% 미만(0.1% 이하 권장). 0.3% 이상은 mitigation 불가, 7일 연속 미만이면 회복 | 0.3% 미만 (수신함 도달 메일 기준) | 인증 요건 중심 |
| 집행 | 2024-02 요구, **2025-11부터 비준수 트래픽 집행 강화**(임시·영구 거부) | 2024-02부터 단계적 집행 | **2025-05-05**부터 거부, `550 5.7.515` |
| 공통 | PTR(정·역방향 DNS), TLS 전송, RFC 5322 형식 | RFC 5321·5322 준수, PTR, TLS | PTR, RFC 2821·2822 준수, 동적 IP 불가 |

Gmail에서 한 번이라도 5,000건을 넘기면 **대량 발신자 분류는 영구**이고, 볼륨을 줄여도 해제되지 않습니다. 개인 Gmail 계정만 집계하며 Workspace로 오는 메일은 대상이 아닙니다. Outlook.com은 2025년 4월 발표에서 처음에는 정크 폴더로 보낸다고 했다가 5월 5일부터 거부하는 것으로 바뀌었고, 거부 메시지는 `550 5.7.515 Access denied, sending domain <domain> does not meet the required authentication level` 입니다. 이 코드를 받으면 발신 도메인의 SPF·DKIM·DMARC와 `Return-Path` 정렬을 먼저 점검합니다.

### 2.2 스팸 신고율 0.3%와 Gmail FBL

Gmail의 스팸 신고율은 **Postmaster Tools의 Spam Rate** 입니다. DKIM으로 인증된 메일 중 수신자가 수동으로 스팸 신고한 비율이고, 보낸양이 아니라 수신함에 도달한 양을 분모로 삼습니다. Gmail은 0.1% 이하를 유지하라고 권고하며, 0.3% 이상이면 mitigation 대상에서 빠지고 0.3% 미만으로 7일 연속 내려와야 다시 대상이 됩니다. 데이터는 일별로 갱신되고 저볼륨 도메인은 일부 날짜가 비어 보일 수 있습니다.

중요한 차이가 하나 있습니다. **Gmail은 전통적인 피드백 루프(FBL)를 보내지 않습니다.** 사용자 프라이버시를 이유로 스팸 신고를 개별 수신자 단위로 돌려주지 않으므로 SES의 `Complaint` 이벤트에도 Gmail에서 신고한 사용자는 나타나지 않습니다. Amazon SES의 `Complaint` 이벤트는 Yahoo·Outlook 등 ARF(Abuse Reporting Format)를 보내는 사서함에서 주로 옵니다. 그래서 Gmail 비중이 큰 서비스라면 신고율은 Postmaster Tools에서 따로 보고, `Complaint` 이벤트 수치만으로 "신고가 없다"고 판단하면 안 됩니다. Yahoo는 DKIM 서명 도메인마다 Complaint Feedback Loop 등록을 요구하므로 Yahoo 비중이 있으면 CFL에 등록해 ARF를 받습니다.

### 2.3 PTR, TLS, RFC 5322 — 코드로 못 고치는 것들

- **PTR(정·역방향 DNS)**: 보내는 IP의 역방향 조회 결과가 호스트 이름이 되고, 그 호스트 이름을 정방향 조회하면 같은 IP가 나와야 합니다. SES의 공유 IP는 AWS가 관리하는 `amazonses.com` 기반 PTR이 이미 정상입니다. EC2에서 직접 SMTP 릴레이를 돌리거나 전용 IP를 쓰면 IP 소유자(클라우드 계정)에서 PTR을 설정해야 합니다.
- **TLS**: Gmail은 전송 구간 TLS를 요구합니다. SMTP 클라이언트가 STARTTLS를 시도하고 수락하지 않으면 평문으로 보내는 경우가 많은데, `starttls.required=true` 로 강제하면 전송 실패를 알림으로 받을 수 있습니다.
- **RFC 5322**: `Date`, `Message-ID`, `From` 이 빠지거나 잘못된 형식이면 인증이 통과해도 스팸 판정에 불리합니다. `MimeMessageHelper` 가 `Message-ID` 를 자동으로 넣어 주지 않는 경우가 있으니 발신 도메인 기준으로 직접 지정합니다.

### 2.4 도메인 분리와 DNS 레코드 세트

트랜잭션 메일과 마케팅 메일은 수명주기가 다릅니다. 비밀번호 재설정이 수신 거부로 막히면 계정을 잃고, 뉴스레터 신고는 도메인 평판을 깎습니다. 같은 도메인에서 둘을 보내면 마케팅의 신고율이 트랜잭션 메일의 도달률을 끌어내립니다.

```
example.com            조직 도메인 — DMARC: p=quarantine, sp=reject
├─ mail.example.com    트랜잭션 — From: no-reply@mail.example.com, SPF include:amazonses.com, DKIM d=mail.example.com
└─ news.example.com    마케팅   — From: news@news.example.com, SPF 별도 ESP, 원클릭 수신 거부 필수
```

```mermaid
flowchart TB
  A["조직 도메인 example.com<br/>DMARC p=quarantine · sp=reject"] --> B["트랜잭션: mail.example.com"]
  A --> C["마케팅: news.example.com"]
  B --> D["SPF include:amazonses.com<br/>DKIM d=mail.example.com"]
  B --> E["DKIM·SPF 모두 From과 정렬<br/>일반적으로 수신 거부 헤더 없음"]
  C --> F["SPF 별도 ESP<br/>DKIM d=news.example.com"]
  C --> G["RFC 8058 원클릭 수신 거부<br/>명확한 본문 링크"]
```

서브도메인은 부모의 DMARC 정책을 받지만 `_dmarc.mail.example.com` 에 레코드를 따로 게시하면 그 정책이 우선합니다(RFC 9989의 Tree Walk는 From 도메인부터 먼저 조회). 정책을 서브도메인마다 다르게 가져갈 것이라면 명시적으로 게시하고, 아니라면 조직 도메인 정책만으로 관리합니다. 어느 쪽이든 **보내는 `From:` 도메인과 DKIM의 `d=`가 같도록 strict 정렬**을 기준으로 설계하면 `adkim=s` 을 켜도 문제가 없습니다.

## 3. RFC 8058 원클릭 수신 거부

### 3.1 헤더 두 개와 DKIM 서명

RFC 8058은 메일 클라이언트가 클릭 한 번으로 POST 요청을 보내 수신 거부를 끝낼 수 있게 하는 헤더 두 개를 정의합니다.

```
List-Unsubscribe: <https://mail.example.com/unsubscribe/v1.eyJzdWIiOiIxMjM0In0.7f3a...>, <mailto:unsub@mail.example.com?subject=unsubscribe>
List-Unsubscribe-Post: List-Unsubscribe=One-Click
```

- `List-Unsubscribe` 는 **HTTPS URI 하나를 반드시** 포함하고, `mailto:` 같은 다른 URI를 같이 쓸 수 있습니다.
- `List-Unsubscribe-Post` 는 값이 정확히 `List-Unsubscribe=One-Click` 한 쌍뿐입니다.
- RFC 8058 §4는 이 두 헤더가 **유효한 DKIM 서명의 `h=` 태그에 포함**되도록 요구합니다. 포함되지 않으면 수신자는 원클릭 수신 거부 버튼을 아예 보여 주지 않을 수 있습니다(SHOULD NOT).

서명 커버리지가 가장 자주 빠지는 부분입니다.

| 도구 | 기본 동작 | 조치 |
|---|---|---|
| OpenDKIM | `SignHeaders` 기본 목록이 2011년 기준이라 `List-Unsubscribe-Post` 가 없음 | `SignHeaders` 에 두 헤더 추가, `OversignHeaders` 에도 추가 |
| Nodemailer | 기본 `headerFieldNames` 에 `List-Unsubscribe-Post` 누락, 같은 이름 반복을 한 번만 서명해 oversign 불가 | 기본 목록에 두 헤더 추가, 서명 전 헤더를 모두 세팅 |
| JavaMailSender + 외부 서명자 | 코드에서 헤더를 추가한 뒤 서명자가 그대로 서명해야 함 | 서명자가 두 헤더를 다루는지, 발송 경로에 헤더를 추가하는 홉이 없는지 확인 |

RFC 6376 §5.4·§8.15는 헤더 중복 삽입 공격을 막으려면 `h=` 에 이름을 실제 개수보다 한 번 더 적는 **oversigning** 을 권장합니다. 예를 들어 `list-unsubscribe` 와 `list-unsubscribe-post` 를 두 번씩 적으면, 중간에 누군가 같은 헤더를 덧붙이는 순간 서명이 깨져 검증을 막을 수 있습니다. 최종 확인은 받은 메일 원문의 `DKIM-Signature` `h=` 태그로 합니다.

트랜잭션 메일에는 원클릭 수신 거부를 달지 않는 것이 기본입니다. Yahoo FAQ도 원클릭 요구가 프로모션·마케팅 메일에만 적용되고 주문 확인·비밀번호 재설정 같은 트랜잭션 메일에는 해당하지 않는다고 적고 있습니다. 트랜잭션 메일에 `List-Unsubscribe` 를 붙이면 사용자가 계정 알림을 통째로 끊을 수 있으니, 알림 설정은 별도 환경설정 페이지로 보냅니다.

### 3.2 서버가 지켜야 할 규칙

RFC 8058의 클라이언트 동작은 단순합니다. 사용자가 동의하면 `List-Unsubscribe` 의 HTTPS URI로 **POST** 하고, 본문에 `List-Unsubscribe=One-Click` 을 보냅니다. 쿠키·HTTP 인증·세션 정보는 붙이지 않습니다. 서버는 이 요청을 받아 즉시 수신 거부 상태를 바꿔야 하며, 지켜야 할 규칙이 있습니다.

1. **두 인코딩을 모두 받는다**: 본문은 `application/x-www-form-urlencoded` 또는 `multipart/form-data` 로 옵니다. 컨트롤러가 한쪽만 받으면 다른 사서함에서 415가 납니다.
2. **리디렉션 금지**: RFC 8058은 HTTPS 리디렉션을 돌려주지 말라고 규정합니다(MUST NOT). 리디렉션된 POST가 GET으로 바뀌며 실패하는 사례가 많기 때문입니다. 요청을 받은 서버가 **2xx로 직접 응답**합니다.
3. **로그인·쿠키·확인 페이지 금지**: 사서함이 POST를 보내는 시점에 사용자는 로그인돼 있지 않습니다. 로그인 페이지로 보내거나 CSRF 토큰을 요구하면 수신 거부가 실패합니다. Spring Security를 쓴다면 이 경로를 **CSRF 예외 + `permitAll`** 로 열어야 합니다.
4. **GET으로 구독을 해지하지 않는다**: 보안 스캐너와 링크 미리보기가 링크를 미리 GET으로 가져갑니다. GET은 확인 페이지만 그리고, 상태 변경은 그 페이지의 버튼이 보내는 POST에서만 합니다.
5. **멱등**: 같은 토큰으로 POST가 여러 번 와도 200을 돌려줍니다. 재전송·중복 클릭이 흔합니다.
6. **추측 불가능한 토큰**: URI에 평문 이메일을 넣지 않고 HMAC으로 서명한 불투명 토큰을 씁니다. 링크 클릭 추적기가 리디렉션으로 감싸면 2번 규칙 위반이므로 수신 거부 링크는 추적 URL로 바꾸지 않습니다.
7. **48시간 이내 처리**: Gmail은 48시간, Yahoo는 2일 내 처리를 요구합니다. 실제로는 요청 즉시 처리하고, 외부 ESP 목록과 동기화는 비동기로 따라갑니다.

### 3.3 토큰 설계와 Spring 구현

토큰은 `버전.페이로드.서명` 형태의 불투명 문자열로 만듭니다. 페이로드에는 구독자 ID와 목록 ID, 만료 시각을 넣고, 이메일 주소는 넣지 않습니다.

```java
@Component
public class UnsubscribeTokenService {

    private static final Base64.Encoder B64 = Base64.getUrlEncoder().withoutPadding();
    private final byte[] secret; // Secrets Manager 등에서 주입, 코드·설정에 두지 않음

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

서버 쪽은 POST만 상태를 바꿉니다. GET은 확인용 HTML만 반환하고, CSRF 토큰이 없는 사서함 POST를 받기 위해 보안 설정에서 이 경로만 예외로 둡니다.

```java
@RestController
public class UnsubscribeController {

    private final UnsubscribeTokenService tokens;
    private final SubscriptionService subscriptions;

    @PostMapping(path = "/unsubscribe/{token}", produces = MediaType.TEXT_HTML_VALUE,
            consumes = {MediaType.APPLICATION_FORM_URLENCODED_VALUE, MediaType.MULTIPART_FORM_DATA_VALUE})
    public ResponseEntity<String> oneClick(@PathVariable String token) {
        UnsubscribeToken parsed = tokens.verify(token); // 실패 시 400
        subscriptions.unsubscribe(parsed.subscriberId(), parsed.listId()); // 멱등 upsert
        return ResponseEntity.ok("<p>수신 거부가 완료되었습니다.</p>"); // 리디렉션 없이 2xx
    }

    @GetMapping(path = "/unsubscribe/{token}", produces = MediaType.TEXT_HTML_VALUE)
    public ResponseEntity<String> confirmationPage(@PathVariable String token) {
        tokens.verify(token); // 토큰만 검증, 상태는 바꾸지 않음
        return ResponseEntity.ok("""
                <form method="post">
                  <button type="submit">수신 거부하기</button>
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
    participant U as 사용자
    participant M as 메일 클라이언트
    participant S as 수신 거부 서버
    participant D as 데이터베이스
    U->>M: 원클릭 수신 거부 클릭
    M->>S: HTTPS POST /unsubscribe/:token
    Note over M,S: 본문 List-Unsubscribe=One-Click (쿠키 없음)
    S->>S: HMAC 검증 (상수 시간 비교)
    S->>D: 구독 상태 멱등 업데이트
    D-->>S: 완료
    S-->>M: 200 OK (리디렉션 없음)
    Note over S,D: GET 요청은 상태를 바꾸지 않음
```

수신 거부가 들어오면 그 목록만 해지하고, 트랜잭션 메일 발송 대상은 건드리지 않습니다. 해지 이력은 `unsubscribed_at` 과 출처(`one-click`·`link`·`api`)를 남겨 두면 나중에 "왜 이 메일이 안 왔는가"를 답할 수 있습니다.

## 4. Amazon SES v2 반송·신고 파이프라인

### 4.1 Configuration Set → SNS → SQS → Worker

SES로 메일을 보내는 것만으로는 끝나지 않습니다. 하드 바운스(수신 주소 없음)와 스팸 신고를 받아서 **다시는 보내지 않을 주소 목록**을 유지해야 도메인 평판과 발송 한도를 지킬 수 있습니다. SES v2의 표준 구성은 이렇습니다.

```mermaid
flowchart TB
  A["Spring Boot 발송 요청<br/>ConfigurationSetName=trans"] --> B["Amazon SES v2"]
  B --> C["Configuration Set: trans"]
  C --> D["Event destination<br/>BOUNCE · COMPLAINT · DELIVERY"]
  D --> E["SNS topic: ses-feedback"]
  E --> F["SQS queue: ses-feedback<br/>RawMessageDelivery=true"]
  F --> G["Worker (멱등 소비)"]
  G --> H[("email_suppressions · email_events")]
  F -- "수신 실패 5회" --> I["DLQ: ses-feedback-dlq"]
  G --> J["발송 전 억제 조회 · 지표 집계"]
```

```bash
# 1) 계정 수준 억제 목록: 하드 바운스와 신고를 모두 자동 추가
aws sesv2 put-account-suppression-attributes --suppressed-reasons BOUNCE COMPLAINT

# 2) 설정 세트
aws sesv2 create-configuration-set --configuration-set-name trans

# 3) 이벤트 목적지 — BOUNCE, COMPLAINT 위주로 구독
aws sesv2 create-configuration-set-event-destination \
  --configuration-set-name trans \
  --event-destination-name sns-feedback \
  --event-destination '{"Enabled":true,"MatchingEventTypes":["BOUNCE","COMPLAINT","DELIVERY"],"SnsDestination":{"TopicArn":"arn:aws:sns:ap-northeast-2:123456789012:ses-feedback"}}'
```

SQS 구독은 `RawMessageDelivery=true` 로 두는 편을 권합니다. 기본값이면 SNS 봉투(`{"Type":"Notification","Message":"{\"eventType\":...}"}`)로 와서 JSON을 두 번 파싱해야 하고, `MessageAttributes` 에서 메타데이터를 꺼내야 합니다. Raw로 받으면 본문이 SES 이벤트 JSON 그대로입니다. 표준 큐는 **at-least-once** 이므로 같은 이벤트가 두 번 이상 옵니다. `feedbackId` 기준 유니크 키나 `email` 기본키 upsert로 멱등하게 처리합니다.

### 4.2 Suppression List 세 겹 — 계정·설정 세트·테넌트

SES의 억제 목록은 리전별 계정 수준이 기본이고, 설정 세트에서 이를 덮어쓸 수 있습니다. 2019년 11월 25일 이후 만든 계정은 계정 수준 목록이 기본으로 켜져 바운스·신고 주소가 자동으로 추가됩니다.

| 수준 | 하는 일 | 주의점 |
|---|---|---|
| 계정 수준 | `BOUNCE`·`COMPLAINT` 를 지정하면 하드 바운스·신고 주소를 자동 추가 | 주소는 **대소문자를 구분해 받은 그대로 저장** — API로 지울 때도 정확히 같은 표기를 써야 함 |
| 설정 세트 수준 | ① 덮어쓰지 않음(계정 설정 사용) ② **억제 자체를 사용 안 함** ③ 지정한 사유만 억제 — 셋 중 선택 | ②는 위험. "계정 설정 덮어쓰기 + 사유 없음"이면 계정 목록이 무시되고 전역 목록만 남음 |
| 테넌트 수준 | 멀티테넌시에서 `SuppressionScope=TENANT` 로 테넌트별 목록 사용 | 이 설정을 켜면 테넌트 이름 없는 요청은 거부됨 |

억제가 실제로 적용되는 조건은 "주소가 목록에 있고 **억제 사유가 설정과 일치**"할 때입니다. 계정 설정이 바운스만인데 신고로 올라간 주소라면 SES는 그대로 발송을 시도합니다. 하드 바운스만 목록에 들어가고 소프트 바운스(사서함 가득 참 등)는 들어가지 않습니다. 발송이 일시 정지된 계정은 90일 뒤 계정 수준 목록이 자동 삭제되므로, 정지 해제 후에는 목록이 그대로 있을 거라 기대하면 안 됩니다.

### 4.3 조용한 실패 — `OnAccountSuppressionList`

SES에서 가장 많이 놓치는 동작입니다. 억제 목록에 있는 주소로 보내면 **`SendEmail` API는 정상적으로 `MessageId` 를 돌려줍니다.** 오류도, 예외도 없습니다. 하지만 SES는 실제로 발송하지 않고 `Bounce` 이벤트를 `Permanent` / `OnAccountSuppressionList` 로 만들어 이벤트 목적지에 보냅니다. 이 이벤트는 바운스율 지표에 포함되지 않고 발송 한도에는 포함됩니다. 즉 피드백을 소비하지 않으면 사용자는 메일을 못 받는데 우리 로그에는 "발송 성공"만 남습니다.

| bounceType | bounceSubType | 의미 | 앱 처리 |
|---|---|---|---|
| `Permanent` | `General`, `NoEmail` | 하드 바운스 — 주소 없음·도메인 없음 | **억제** |
| `Permanent` | `Suppressed` | SES 전역 목록(최근 하드 바운스 이력) | 억제 |
| `Permanent` | `OnAccountSuppressionList` | 계정 억제 목록 — API는 성공 응답 | 이미 억제됨. 이벤트 기록 |
| `Permanent` | `EmailValidationSuppressed` | 이메일 검증 실패 | 억제 |
| `Transient` | `MailboxFull`, `General`, `ContentRejected` | 일시적 — SES가 재시도를 포기한 것 | 억제하지 않음 |
| `Transient` | `AutoReply` | 자동 응답(부재중) — 메일은 도달함 | **억제 금지** |

`Transient`/`AutoReply` 는 2026-12-17에 추가된 하위 유형입니다. 이전에는 부재중 응답도 `General` 일시 바운스와 구분되지 않았는데, 이제는 도달 신호로 쓸 수 있습니다. 반대로 이걸 하드 바운스처럼 목록에 넣으면 부재중이던 정상 주소를 영영 버리게 됩니다.

SES는 **하드 바운스와 더 이상 재시도하지 않는 소프트 바운스만** 이벤트로 게시합니다. 1~2회 일시 실패는 이벤트가 오지 않으므로, 이벤트 기준으로 억제 목록을 만들면 일시 실패를 과하게 억제할 위험이 없습니다. 다만 `Complaint` 이벤트의 `complainedRecipients` 는 조심해야 합니다. 대부분의 ISP가 신고자 주소를 가리기 때문에 SES가 "그 신고 도메인의 수신자 전원"을 목록에 담아 보낼 수 있습니다. 이 목록을 그대로 전원 억제하면 무관한 사용자까지 차단됩니다. `complainedRecipients` 가 한 명일 때만 개별 억제하고, 여러 명이면 도메인 단위로 신고율을 모니터링하며 발송을 멈추는 식으로 다룹니다. `complaintFeedbackType` 이 `not-spam` 이면 신고가 아니므로 무시합니다.

### 4.4 이벤트 JSON과 멱등 소비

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

이벤트를 저장할 스키마는 이벤트 원본과 억제 목록을 나눕니다.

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

소비자 쪽 핵심은 순서에 의존하지 않고 **같은 이벤트를 두 번 처리해도 결과가 같은** upsert입니다.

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
        // Transient(AutoReply·MailboxFull 포함)는 억제하지 않음
    } else {
        List<String> complained = event.complainedRecipients();
        if (!"not-spam".equals(event.complaintFeedbackType())) {
            if (complained.size() == 1) {
                suppressionRepo.upsert(complained.get(0), "complaint", null, null, event.messageId());
            } else {
                metrics.complaintDomainBatch(event.messageId(), complained.size()); // 도메인 단위 경보
            }
        }
    }
}
```

권한은 최소로 둡니다. SNS 토픽 정책은 `ses.amazonaws.com` 에만 발행을 허용하고 조건으로 `AWS:SourceAccount` 와 `AWS:SourceArn` 을 걸어 다른 계정의 SES가 끼어들지 못하게 합니다. SQS 큐 정책은 그 SNS 토픽의 `sns:Subscribe` 만 허용하고, 워커 IAM에는 `sqs:ReceiveMessage`·`sqs:DeleteMessage`·`sqs:GetQueueAttributes` 와 DLQ `sqs:SendMessage` 만 줍니다. DLQ에는 `maxReceiveCount`(예: 5)를 두고 `maxReceiveCount` 초과 메시지는 14일 보존 뒤 검토·재처리합니다.

발송 전에는 항상 우리 DB의 억제 목록을 먼저 봅니다.

```sql
SELECT 1 FROM email_suppressions WHERE email = lower($1);
```

이 조회가 있으면 `OnAccountSuppressionList` 로 조용히 버려지는 메일이 줄고, 고객에게 "메일이 안 와요" 문의가 왔을 때 즉시 이유를 답할 수 있습니다.

## 5. Spring Boot 4 `JavaMailSender` 실무 설계

### 5.1 Boot 4의 Mail 자동 설정과 무한 타임아웃

Spring Boot 4에서 메일 자동 설정은 `org.springframework.boot.mail.autoconfigure` 패키지로 옮겨졌습니다(`MailProperties`, `MailSenderAutoConfiguration`, `MailHealthContributorAutoConfiguration`). 의존성은 `spring-boot-starter-mail` 이고, `spring.mail.host` 가 있으면 `JavaMailSender` 가 자동으로 만들어집니다.

가장 위험한 기본값은 **타임아웃이 무한대**라는 점입니다. Spring Boot 참고 문서도 "특정 기본 타임아웃 값은 무한이므로 응답 없는 메일 서버에 스레드가 막히지 않도록 바꾸라"고 적고 있습니다. `mail.smtp.connectiontimeout`, `mail.smtp.timeout`(읽기), `mail.smtp.writetimeout` 모두 0(무한)이 기본입니다. Actuator가 있으면 `MailHealthIndicator` 가 `testConnection()` 으로 SMTP에 접속하는데, 이 요청 하나가 연결 단계에서 무한 대기하면 `/actuator/health` 자체가 응답을 멈춥니다. spring-boot 이슈 #42152가 이 상황을 그대로 재현했고, 유지보수자는 "기반 라이브러리 기본값에 맞춘다"며 기본값 변경을 거절(status: declined)했습니다. 해결책은 개발자가 직접 하는 수밖에 없습니다.

- 세 타임아웃을 반드시 설정합니다(예: 연결 5초, 읽기 10초, 쓰기 5초).
- 메일 서버 장애가 서비스 전체 unhealthy가 되면 안 되면 `management.health.mail.enabled=false` 로 헬스 체크에서 빼거나, 헬스 그룹에서 분리합니다.
- 스레드 풀(가상 스레드 포함)에서 동기 발송을 하더라도 타임아웃이 없으면 스레드가 영구 대기하므로, 발송은 전용 실행기와 함께 씁니다.

Boot 4에서 map 키에 점이 있는 속성은 YAML에서 **대괄호 표기**로 감쌉니다. 점을 그대로 두면 중첩 구조로 해석될 수 있습니다.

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

### 5.2 포트 587과 465를 섞지 않는다

| 구분 | 포트 587 (Submission) | 포트 465 (SMTPS) |
|---|---|---|
| 암호화 | 평문 연결 후 **STARTTLS** 로 업그레이드 | 처음부터 **암시적 TLS** |
| 설정 | `mail.smtp.starttls.enable=true` (+ `starttls.required=true`) | `mail.smtp.ssl.enable=true` |
| 흔한 실수 | `ssl.enable` 을 켜서 핸드셰이크 실패 | `starttls.enable` 을 켜서 타임아웃 |
| 비고 | SES SMTP 엔드포인트가 지원, 클라우드에서 25번 포트는 막힌 경우가 많음 | SES SMTP도 465 지원 |

SES SMTP 자격 증명은 IAM Access Key와 다릅니다. IAM 사용자를 만들어 `ses:SendRawEmail`/`ses:SendEmail` 권한을 주고, 그 사용자로 SMTP 사용자 이름·비밀번호를 발급받아 Secrets Manager나 환경 변수로 주입합니다. `mail.smtp.ssl.enable` 과 `starttls.enable` 을 동시에 켜는 설정은 어느 한쪽에서 반드시 실패합니다.

### 5.3 커넥션 재사용 — 풀이 없으면 매번 새 연결

`JavaMailSender` 는 표준 라이브러리에 연결 풀이 없습니다. 보낼 때마다 SMTP 연결·인증·QUIT를 반복하고, 초당 발송량이 늘면 TCP 연결과 TLS 핸드셰이크가 병목이 됩니다. 대안은 두 가지입니다.

- **SMTP 커넥션 풀**: `org.simplejavamail:smtp-connection-pool` `5.2.0`(2026-12-24)이 Jakarta Mail `Transport` 를 열어 두고 한 번에 한 호출자에게만 임대합니다. 기본값은 lazy, Session당 최대 4연결, 10초 유휴 만료이며, 실패한 임대는 `invalidate()` 로 끊어야 합니다.
- **SES v2 API 직접 호출**: `SesV2Client.sendEmail` 은 HTTPS라 SMTP 타임아웃 문제가 없고, 응답의 `MessageId` 를 바로 받아 `email_events` 와 연결하기 쉽습니다. 대신 SDK의 API 호출 타임아웃·재시도 설정을 직접 다뤄야 하고, `SendEmail` 의 단순 콘텐츠로는 커스텀 헤더를 못 넣으므로 `List-Unsubscribe` 가 필요하면 raw MIME으로 보냅니다.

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
                lease.invalidate(); // 연결 상태가 불확실하면 재사용하지 않음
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

풀을 쓰더라도 `spring.mail.properties` 의 타임아웃은 그대로 두어야 합니다. 풀 대기는 별도 타임아웃으로 제한합니다.

### 5.4 트랜잭션 경계 — 커밋 후에 보낸다

가장 흔한 안티패턴은 `@Transactional` 메서드 안에서 `mailSender.send()` 를 부르는 것입니다.

- SMTP가 느리면 DB 커넥션과 행 잠금을 쥔 채 수십 초를 기다립니다. 타임아웃이 무한이면 트랜잭션도 무한입니다.
- 메일을 보낸 뒤 DB가 롤백되면 사용자는 메일을 받았는데 계정은 없는 상태가 됩니다.
- 반대로 DB가 커밋됐는데 메일이 실패하면 재시도 경로가 없습니다.

정석은 **DB 커밋 후**에 보내는 것입니다. 중요도에 따라 두 패턴 중 고릅니다.

| 패턴 | 쓰는 곳 | 특성 |
|---|---|---|
| `@TransactionalEventListener(AFTER_COMMIT)` + 비동기 실행기 | 인증 코드·알림처럼 유실 허용 범위가 있는 메일 | 단순, 재시도 없음, 앱이 죽으면 유실 |
| Transactional Outbox + 폴러/릴레이 | 가입 환영·영수증처럼 유실되면 안 되는 메일 | at-least-once, 멱등 키 필요, 지연 약간 |

```java
@Component
public class SignupMailListener {
    private final MailDispatcher dispatcher;

    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)
    public void on(UserRegistered event) {
        dispatcher.dispatch(event.userId()); // 별도 실행기에서 SMTP I/O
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
        helper.setSubject("이번 주 소식");
        helper.setHeader("Message-ID", "<" + UUID.randomUUID() + "@mail.example.com>");
        helper.setHeader("List-Unsubscribe",
                "<https://mail.example.com/unsubscribe/" + tokens.sign(subscriberId, "news") + ">");
        helper.setHeader("List-Unsubscribe-Post", "List-Unsubscribe=One-Click");
        helper.setText(html, true);
        sender.send(mime);
    }
}
```

`helper.setHeader(...)` 로 넣은 헤더가 서명 시점에 함께 서명되는지가 RFC 8058의 전제입니다. SES로 보낼 때 단순 콘텐츠가 아닌 **raw MIME** 으로 보내야 임의 헤더가 유지됩니다. SES v2 `SendEmail` 의 `Content.Raw` 에 `MimeMessage` 를 바이트 배열로 넣는 경우가 그렇고, `SendRawEmail` 도 마찬가지입니다.

재시도는 예외 유형으로 나눕니다. `MailSendException` 안에 들어 있는 SMTP 응답 코드가 `4xx` 면 일시 오류이므로 지수 백오프로 2~3회, `5xx`(예: 인증 실패·주소 거부)면 재시도하지 않습니다. 어느 쪽이든 **같은 메시지를 두 번 보내지 않도록** 애플리케이션 수준 메시지 ID를 남기고, 발송 실패는 보낸 것으로 처리하지 않습니다.

관련 설계로 타임아웃 예산과 연결 풀 사이징은 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/), 커밋 후 발행은 [Transactional Outbox 패턴](/posts/transactional-outbox-pattern/), 재시도와 멱등성은 [API 멱등성 키 실무 설계](/posts/idempotency-key-design/)를 참고합니다.

## 6. 운영 진단·장애 대응·체크리스트

### 6.1 받은 메일 헤더와 DNS 명령으로 먼저 본다

문제가 생기면 보낸 코드가 아니라 **받은 메일 원문**을 봅니다. Gmail은 헤더에 `Authentication-Results` 를 적어 줍니다.

```
Authentication-Results: mx.google.com;
       dkim=pass header.i=@mail.example.com header.s=ses2026a header.b="...";
       spf=pass (google.com: domain of ... designates ... as permitted sender) smtp.mailfrom=...;
       dmarc=pass (p=QUARANTINE sp=REJECT) header.from=mail.example.com
```

`dkim=` 과 `spf=` 의 도메인이 `header.from` 과 정렬되는지, `header.s=` 가 지금 서명 중인 셀렉터인지 확인합니다. `dkim=fail (body hash did not verify)` 면 서명 후 본문이 바뀐 것이고, `dkim=none` 이면 서명 자체가 없거나 셀렉터 DNS가 없습니다.

```bash
dig +short TXT example.com                 # SPF
dig +short TXT _dmarc.example.com          # DMARC
dig +short TXT ses2026a._domainkey.mail.example.com   # DKIM 공개키
dig +short CNAME ses2026a._domainkey.mail.example.com # Easy DKIM CNAME이면
```

SPF는 `include` 를 손으로 따라가며 조회 횟수를 세다 보면 10회를 넘기는 경우가 금방 나옵니다. 10회를 넘는지 자동으로 세어 주는 `checkdmarc` 같은 도구를 CI나 정기 점검에 넣어 두면 레코드가 조용히 늘어나는 것을 막을 수 있습니다.

### 6.2 자주 겪는 장애와 대응

| 증상 | 원인 | 대응 |
|---|---|---|
| Outlook에서 `550 5.7.515` | 대량 발신 도메인 인증 미달 | SPF·DKIM 모두 통과, DMARC `p=none` 이상, From과 정렬 확인 |
| Gmail에서 스팸함·거부 | 정렬 실패, 원클릭 누락, 신고율 상승 | `Authentication-Results` 확인, Postmaster Tools 신고율·Compliance 상태 확인 |
| SPF `permerror` | DNS 조회 10회 초과, void 2회 초과, `v=spf1` TXT 중복 | 벤더 정리, `ip4` 직접 기재, 서브도메인 분리 |
| DKIM `body hash did not verify` | 서명 후 본문·헤더 변조(추적 링크, 서명 문구, 릴레이 헤더 추가) | 서명을 마지막 홉에서, 서명 후 변형 금지 |
| Gmail에 원클릭 버튼이 안 보임 | DKIM `h=` 에 두 헤더 누락, 유효한 DKIM 서명 없음 | oversigning 포함해 두 헤더 서명, 받은 메일로 확인 |
| `SendEmail` 성공인데 메일이 안 옴 | 계정 억제 목록(`OnAccountSuppressionList`) | 발송 전 목록 조회, 이벤트 소비, 목록에서 주소 확인 후 해제 |
| `/actuator/health` 가 멈춤 | SMTP 무한 타임아웃 + `MailHealthIndicator` | 세 타임아웃 설정, `management.health.mail.enabled=false` |
| 465에서 연결 타임아웃 | `starttls.enable` 설정 | `mail.smtp.ssl.enable=true` |
| 부재중 주소가 차단됨 | `Transient`/`AutoReply` 를 억제 | `Permanent` 만 억제 |
| 무관한 사용자까지 차단됨 | `Complaint` 의 `complainedRecipients` 일괄 억제(ISP가 신고자 가림) | 단일 주소일 때만 개별 억제, 다수면 도메인 단위 경보 |

### 6.3 지표와 알림

메일은 "보냈다"와 "도달했다"와 "읽혔다"가 전부 다릅니다. 최소한 아래 지표를 일 단위로 봅니다.

- 발송 수 · `Delivery` 이벤트 수 · 도달률
- 하드 바운스율(=`Permanent General/NoEmail` ÷ 발송) — 2%를 넘으면 SES 계정 검토 대상
- 신고율 — `Complaint` ÷ 도달, Gmail은 Postmaster Tools 기준. 0.1%에서 경고, 0.3%에서 페이지
- 억제 목록 증가 속도(`reason`, `bounce_subtype` 별)
- SQS `ApproximateNumberOfMessagesVisible`·DLQ `ApproximateNumberOfMessages`
- SMTP 발송 실패율과 `MailSendException` 분류(4xx/5xx)

지표 수집·구조화 로깅은 [구조화 로깅과 메트릭 실무 설계](/posts/structured-logging-and-metrics-design/), SQS 소비·DLQ 운영은 [메시지 큐 실무 설계](/posts/message-queue-kafka-rabbitmq-sqs-design/)에서 더 다룹니다.

### 6.4 실무 체크리스트 12항목

1. 보내는 도메인마다 SPF TXT가 **하나**이고 DNS 조회가 10회 이하인가
2. 트랜잭션·마케팅 서브도메인이 분리돼 있고, 각각 DKIM `d=` 와 `From:` 이 정렬되는가
3. DKIM 키가 2048비트이고 셀렉터 회전 시 이전 셀렉터를 며칠 유지하는가
4. DMARC `rua` 를 수신하고 정기적으로 열어 보는가, `p=reject` 는 정렬 확인 후 단계적으로 올렸는가
5. RFC 9989 전환(`t`, `np`, `psd`)을 과거 수신자와의 호환성까지 고려해 적용했는가
6. 마케팅 메일에 `List-Unsubscribe` 와 `List-Unsubscribe-Post` 가 있고, DKIM `h=` 에 둘 다(oversign 포함) 들어가는가
7. 수신 거부 POST가 리디렉션 없이 2xx로 끝나고, CSRF·로그인 예외이며, GET은 상태를 바꾸지 않는가
8. 수신 거부 토큰이 HMAC 서명·만료·상수 시간 비교를 갖추고 평문 이메일을 노출하지 않는가
9. SES Configuration Set 이벤트 목적지가 BOUNCE·COMPLAINT 를 SNS→SQS(+DLQ, Raw)로 보내고 워커가 멱등인가
10. 계정 억제 목록 사유(`BOUNCE`·`COMPLAINT`)와 설정 세트 오버라이드를 의도대로 조합했는가, 발송 전 억제 조회를 하는가
11. `mail.smtp.connectiontimeout`·`timeout`·`writetimeout` 이 설정돼 있고 587/465 중 하나만 맞게 쓰는가
12. SMTP 발송이 `@Transactional` 밖(커밋 후 또는 Outbox)에서 실행되고, 4xx/5xx 를 구분해 재시도하는가

### 6.5 관련 글

- [Transactional Outbox 패턴 실무 설계 — 이중 쓰기부터 SKIP LOCKED 폴링, Debezium CDC, 파티션 정리까지](/posts/transactional-outbox-pattern/)
- [API 멱등성 키 실무 설계 — Idempotency-Key 표준 초안, PostgreSQL 잠금, 재시도 정책](/posts/idempotency-key-design/)
- [타임아웃과 커넥션 풀 실무 설계 — 연쇄 장애를 막는 계층별 타임아웃과 HikariCP 사이징](/posts/timeout-and-connection-pool-design/)
- [메시지 큐 실무 설계 — Kafka·RabbitMQ·SQS 비교와 DLQ 운영](/posts/message-queue-kafka-rabbitmq-sqs-design/)
- [웹훅(Webhook) 실무 설계 — HMAC 서명 검증, Raw Body 함정, 재전송과 SSRF 방어까지](/posts/webhook-design/)
- [데이터 암호화 실무 설계 — Argon2id, AES-256-GCM, AWS KMS Envelope Encryption까지](/posts/data-encryption-argon2id-kms-envelope-design/)
- [구조화 로깅과 메트릭 실무 설계 — JSON 로그, PII 마스킹, AsyncAppender, High Cardinality까지](/posts/structured-logging-and-metrics-design/)

---

이메일 발송이 어려운 이유는 코드가 아니라 **바깥 세계와의 계약**이 많기 때문입니다. 받는 서버는 우리 메일을 SPF·DKIM·DMARC로 검사하고, 사용자는 원클릭 수신 거부로 목록을 떠나며, SES는 억제 목록에 있는 주소를 조용히 건너뜁니다. 이 세 가지를 각각 표준과 공식 문서로 맞춰 두면, 메일함에 들어가지 못한 메일을 "왜"라고 답할 수 있는 시스템이 됩니다. 인증 레코드는 한 번 세팅하고 끝내는 것이 아니라 셀렉터 회전·정책 상향·억제 목록 정리까지 운영의 일부로 두는 것이 핵심입니다.
