---
layout: post
title: "대용량 파일 업로드·다운로드 실무 설계 — Presigned URL, Multipart Upload, 보안 검증까지"
summary: "서버를 거치지 않는 S3 직접 업로드에서 시작해 Presigned PUT과 POST Policy의 차이, 100 MB 넘는 파일의 Multipart Upload, 매직 바이트 검증과 격리 파이프라인, 안전한 다운로드 헤더까지 실무 함정을 정리했습니다."
image: /img/og/presigned-url-file-upload-design.png
image_alt: "대용량 파일 업로드·다운로드 실무 설계 — Presigned URL, Multipart Upload, 보안 검증까지"
category: 개발
lang: ko
ref: presigned-url-file-upload-design
---

<dl class="facts">
  <div><dt>최대 객체</dt><dd>48.8<small>TiB</small></dd></div>
  <div><dt>파트 크기</dt><dd>5<small>GiB</small></dd></div>
  <div><dt>파트 수</dt><dd>10,000</dd></div>
  <div><dt>URL 수명</dt><dd>7<small>일</small></dd></div>
</dl>

## "업로드는 되는데, 그다음이 문제다"

파일 업로드를 붙인 뒤 운영에서 만나는 증상은 대개 이 다섯 중 하나입니다.

1. **300 MB짜리 영상이 게이트웨이에서 `413`으로 막힙니다.** 애플리케이션 로그에는 요청이 닿지도 않았습니다.
2. **Presigned URL로 2 GB를 올리려는데 `EntityTooLarge`가 납니다.** URL은 정상 발급됐고, 작은 파일은 잘 올라갑니다.
3. **Multipart로 나눠 올렸는데 `CompleteMultipartUpload`가 `400`으로 실패합니다.** 서버에서 `curl`로 테스트하면 됩니다.
4. **몇 달 뒤 청구서에 지운 줄 알았던 스토리지가 찍혀 있습니다.** 객체 목록에는 없습니다.
5. **업로드는 잘 되는데, 다운로드한 파일을 열자 우리 도메인에서 스크립트가 실행됩니다.**

다섯 가지 모두 "업로드를 API 요청 하나"로 생각해서 생기는 문제입니다. 파일은 본문이 크고, 전송 시간이 길고, 사용자가 넣은 바이트는 절대 믿을 수 없습니다. 이 글은 그 순서대로 — 업로드 경로를 바꾸고(1~2절), 큰 파일을 나눠 올리고(3절), 올라온 바이트를 검증하고(4절), 안전하게 내려주는(5절) — 실제로 깨지는 지점과 설정을 정리합니다.

## 1. 업로드 경로부터 바꾼다

### 1.1 서버 경유 업로드가 무너지는 지점

가장 먼저 떠오르는 구현은 컨트롤러에서 `MultipartFile`을 받아 S3로 `putObject` 하는 것입니다. 파일이 작고 동시 사용자가 적으면 잘 동작합니다. 문제는 규모가 커질 때 한꺼번에 터진다는 것입니다.

- **스레드 점유** — 요청 하나가 전송이 끝날 때까지 서블릿 스레드 하나를 붙잡습니다. 300 MB를 3 Mbps 회선으로 올리는 사용자는 13분 넘게 스레드를 잡고 있습니다. 스레드 풀이 200개라면, 느린 업로드 200건으로 API 전체가 멈춥니다.
- **메모리와 디스크** — `MultipartFile`은 임계값을 넘으면 임시 파일로 내려가고, 다시 S3로 복사할 때 한 번 더 읽습니다. 힙에 담는 설정이면 수백 MB 배열이 동시에 몇 개만 생겨도 GC가 무너집니다.
- **게이트웨이 한도** — Nginx의 `client_max_body_size` 기본값은 **1 MB**입니다. 이 값을 모르고 두면 2 MB짜리 PDF부터 `413 Request Entity Too Large`가 납니다. 프록시가 본문을 버퍼링하면 디스크까지 씁니다.
- **전송 중단** — 본문 전송이 잠깐 멈추면 로드밸런서의 idle timeout에 걸려 연결이 끊깁니다. 실패하면 사용자는 처음부터 다시 올립니다.
- **재시도 비용** — 99%에서 실패하면 99%를 다시 받습니다. 이어 올리기(resume)를 만들려면 서버가 어디까지 받았는지 기억해야 합니다.

### 1.2 서버는 "권한"만 발급하고, 바이트는 직접 보낸다

S3의 Presigned URL은 이 문제를 구조적으로 없앱니다. 서버는 자격 증명 대신 **짧은 수명의 서명된 URL**을 만들어 주고, 브라우저가 S3로 직접 PUT 합니다. 애플리케이션 서버는 파일 바이트를 한 번도 보지 않습니다.

```mermaid
flowchart TB
  B["브라우저"] -->|"① 업로드 URL 요청"| A["애플리케이션 서버"]
  A -->|"② Presigned URL + 객체 키"| B
  B -->|"③ 파일 바이트 직접 PUT"| S["S3 버킷"]
  B -->|"④ 완료 통보 (키·ETag)"| A
  A -->|"⑤ HEAD로 크기·메타 확인"| S
  A -->|"⑥ 검증 통과 후 DB 활성"| D["데이터베이스"]
```

이 구조로 바뀌면 서버가 하는 일은 세 가지입니다. ① 누가 어디에 올릴 수 있는지 결정하고 URL을 발급한다. ② 업로드가 끝났다는 통보를 받는다. ③ 객체를 직접 확인한 뒤에만 서비스에 노출한다.

대신 새로운 문제가 생깁니다. **서버가 모르는 사이 버킷에 객체가 생긴다**는 점입니다. URL만 있으면 누구든 그 키에 바이트를 넣을 수 있으므로, "업로드 완료"를 클라이언트의 말로 믿으면 안 됩니다. 3~4절의 완료 처리와 검증 파이프라인이 그 대가이고, 이 글의 절반은 그 이야기입니다.

브라우저에서 S3로 직접 요청하므로 **CORS 설정이 필수**입니다. 빠뜨리면 PUT 자체가 preflight에서 막히고, `PUT`은 되는데 `ETag`를 못 읽어서 Complete가 실패하는 두 번째 함정이 3.3절에 있습니다.

## 2. Presigned URL 두 종류 — PUT과 POST Policy

### 2.1 Presigned PUT: 단순하지만 한계가 분명하다

Presigned PUT은 `PutObject` 요청 하나를 서명해 URL로 만든 것입니다. 클라이언트 코드는 이렇게 끝납니다.

```js
await fetch(presignedUrl, {
  method: 'PUT',
  headers: { 'Content-Type': 'image/png' },
  body: file,
});
```

서명에는 메서드, 버킷, 키, 만료 시각, 그리고 서명에 포함하기로 한 헤더가 들어갑니다. URL의 `X-Amz-SignedHeaders`에 그 헤더 목록이 보입니다. 그래서 두 가지가 따라옵니다.

- **`Content-Type`을 서명했다면 정확히 같은 값**을 보내야 합니다. `image/png`로 서명했는데 `image/png; charset=binary`를 보내면 `SignatureDoesNotMatch`입니다. 서명하지 않으면 무엇이든 저장되므로, 검증 없이 신뢰해서는 안 됩니다.
- **단일 PUT은 최대 5 GB**입니다. S3가 한 번의 PUT으로 받는 객체 크기 상한이고, 100 MB를 넘으면 Multipart를 권장합니다(AWS 문서도 그 기준을 씁니다).

여기에 실무에서 자주 걸리는 함정이 하나 더 있습니다. **PUT으로는 파일 크기 범위를 강제할 수 없습니다.** `content-length-range` 같은 조건은 POST Policy에만 있습니다. `PutObjectRequest`에 `contentLength`를 넣어 서명하면 서명에 `Content-Length` 헤더가 들어가는데, 브라우저 `fetch`는 `Content-Length`를 **금지 헤더(forbidden header)** 로 취급해 직접 설정할 수 없습니다. 결과는 `SignatureDoesNotMatch`입니다.

AWS SDK for Java v2의 `S3Presigner` 문서도 같은 취지를 적어 둡니다. 일부 요청 필드는 서명된 헤더를 추가해 "브라우저에서 실행 가능한 URL"이 아니게 만들며, `PresignedRequest.isBrowserExecutable()`로 확인하라고 안내합니다. 체크섬 검증을 켜면 서명된 헤더가 붙어 브라우저 호환성이 깨지는 것도 같은 이유입니다.

정리하면 Presigned PUT은 **"이 키에 올릴 수 있다"는 권한**만 줍니다. 크기·타입·접두사를 S3가 직접 거부하게 만들려면 POST Policy가 필요합니다.

### 2.2 Presigned POST Policy: S3가 조건을 검사한다

POST Policy는 URL 하나를 서명하는 대신, **조건 목록이 담긴 정책 문서**를 서명합니다. 클라이언트는 `multipart/form-data`로 필드와 파일을 함께 보내고, S3는 저장 전에 정책과 폼 필드를 대조합니다.

```json
{
  "expiration": "2026-12-13T09:15:00Z",
  "conditions": [
    { "bucket": "user-uploads" },
    ["content-length-range", 1, 10485760],
    ["starts-with", "$key", "quarantine/user-42/"],
    ["starts-with", "$Content-Type", "image/"],
    { "x-amz-server-side-encryption": "AES256" }
  ]
}
```

- `["content-length-range", 1, 10485760]` — 10 MB를 넘으면 S3가 **저장하기 전에** `400 EntityTooLarge`로 거절합니다. 서버가 나중에 확인하는 방식과 비용이 다릅니다.
- `["starts-with", "$key", "quarantine/user-42/"]` — 다른 사용자의 접두사로는 올릴 수 없습니다. 키에 `${filename}`을 쓰면 정책에는 접두사만 적습니다(정책 검사는 **변수가 확장된 뒤** 값으로 합니다).
- `["starts-with", "$Content-Type", "image/"]` — Content-Type이 쉼표로 구분된 목록이면 모든 값이 조건을 만족해야 통과합니다.

폼에는 `key`, `policy`(정책 JSON의 Base64), `x-amz-algorithm`, `x-amz-credential`, `x-amz-date`, `x-amz-signature`가 들어가고, **파일 필드 `file`은 반드시 맨 마지막**이어야 합니다. 그 뒤에 있는 필드는 무시됩니다. 또 폼에 넣은 필드(단, `policy`·`x-amz-signature`·`file`·`x-ignore-` 접두사는 제외)는 모두 정책 조건에 있어야 하며, 없으면 서명이 맞아도 거절됩니다.

한 가지 현실적인 제약이 있습니다. **AWS SDK for Java v2에는 POST Policy용 API가 아직 없습니다.** 2019년부터 요청이 있었고 2026년 7월 기준으로도 열린 이슈이며, PR이 올라와 있지만 병합되지 않았습니다. boto3의 `generate_presigned_post`, JavaScript의 `createPresignedPost`, Go의 `PresignPostObject`는 있지만 Java는 없습니다. 그래서 Java 서버라면 ① 정책과 SigV4 서명을 직접 구현하거나, ② Presigned PUT + 업로드 후 크기 검증으로 타협하거나, ③ 해당 엔드포인트만 다른 런타임에 두는 선택이 됩니다. 크기 상한이 곧 비용·보안 상한인 서비스라면 ①이나 ③을 권합니다.

| | Presigned PUT | Presigned POST |
|---|---|---|
| 서명 대상 | 요청 하나(메서드·키·헤더) | 정책 문서(조건 목록) |
| 크기 강제 | 불가 | `content-length-range` |
| 타입 강제 | 서명한 헤더 값과 정확히 일치해야 | `starts-with`로 범위 지정 |
| 접두사 강제 | 키 고정만 가능 | `starts-with`로 사용자별 분리 |
| 본문 형식 | 원본 바이트 그대로 | `multipart/form-data` |
| 단일 최대 | 5 GB | 5 GB |
| Java SDK v2 | 지원 | **미지원** |

### 2.3 만료 시간 — URL은 베어러 토큰이다

Presigned URL은 그 자체로 권한입니다. 가진 사람은 누구나 씁니다. 그래서 만료를 길게 잡는 것은 "링크를 아무에게나 보내도 되는 시간"을 늘리는 일입니다.

- **IAM 사용자 자격 증명(SigV4)**: 최대 **7일**. 콘솔에서 만들면 **1분~12시간**만 고를 수 있습니다.
- **S3 Express One Zone(디렉터리 버킷)**: 세션 자격 증명 수명이 5분이라 URL도 **최대 5분**입니다(`S3Presigner` 문서가 명시).
- **임시 자격 증명(IAM Role·STS)**: URL이 자격 증명보다 오래 살 수 없습니다. 역할 세션이 끝나면 지정한 만료가 남아 있어도 즉시 죽습니다. ECS·EC2 인스턴스 프로파일 자격 증명은 보통 1~6시간마다 회전합니다.

만료 검사 시점도 알아 둘 만합니다. S3는 **HTTP 요청이 시작될 때** 만료를 확인합니다. 다운로드가 만료 직전에 시작됐다면 도중에 만료 시각이 지나도 계속 진행되고, 연결이 끊겨 만료 후 재시도하면 실패합니다. 업로드도 같습니다. 그래서 큰 파일에 15분짜리 URL을 주면, 느린 회선에서 중간에 끊기고 재시도할 때 URL이 죽어 있을 수 있습니다.

실무 값은 **업로드 10~15분, 다운로드 5분** 정도입니다. 더 줄이고 싶으면 버킷 정책의 `s3:signatureAge` 조건(밀리초)으로 "10분 넘은 서명 거부"를 강제할 수 있습니다. 반대로 7일짜리 URL을 발급해야 한다면, 그 URL이 유출됐을 때 무엇이 가능한지 먼저 생각해야 합니다.

## 3. 대용량 파일 — Multipart Upload

### 3.1 S3가 정한 숫자

| 항목 | 값 |
|---|---|
| 최대 객체 크기 | 48.8 TiB |
| 파트 수 | 1 ~ 10,000 |
| 파트 크기 | 5 MiB ~ 5 GiB (마지막 파트는 5 MiB 미만 허용) |
| `ListParts`·`ListMultipartUploads` 1회 | 최대 1,000건 |
| Multipart 권장 기준 | 100 MB 이상 |

48.8 TiB는 10,000 × 5 GiB에서 나오는 이론적 상한입니다. 파트를 너무 잘게 나누면 HTTP 요청 오버헤드와 재시도 비용이 커지고, 너무 크게 나누면 한 파트 실패 시 다시 보내는 바이트가 커집니다. 100 MB~수 GB 파일이면 **8~16 MiB**, 수십 GB 이상이면 **64~128 MiB**가 무난합니다(경험값입니다. 파트 수가 10,000을 넘지 않는지 항상 계산하세요).

### 3.2 3단계 — 시작, 파트 전송, 완료

```mermaid
sequenceDiagram
  participant B as 브라우저
  participant A as 애플리케이션
  participant S as S3
  B->>A: 업로드 시작 (파일명·크기·타입)
  A->>S: CreateMultipartUpload
  S-->>A: uploadId
  A-->>B: uploadId + 파트별 URL
  par 파트 병렬 전송
    B->>S: PUT part 1
    S-->>B: ETag
    B->>S: PUT part 2
    S-->>B: ETag
  end
  B->>A: 완료 요청 (partNumber, ETag)
  A->>S: CompleteMultipartUpload
  S-->>A: 최종 ETag
  A->>S: HEAD 객체 확인
  A-->>B: 업로드 확정
```

1. **Initiate** — `CreateMultipartUpload`로 `uploadId`를 받습니다. **메타데이터(Content-Type, 사용자 메타데이터, 스토리지 클래스)는 이 단계에서 정해집니다.** Complete 단계에서는 바꿀 수 없으니, 클라이언트가 보낸 타입을 그대로 넣지 말고 서버가 허용 목록으로 결정한 값을 넣으세요.
2. **UploadPart** — 파트 번호마다 Presigned URL을 발급하고 클라이언트가 병렬로 PUT 합니다. 파트 번호는 **연속일 필요가 없고**, 같은 번호를 다시 올리면 이전 파트를 **덮어씁니다**. 재시도에 유리한 성질입니다. 각 응답의 `ETag`를 모아야 합니다.
3. **Complete** — `(partNumber, ETag)` 목록을 **오름차순**으로 보내면 S3가 조립합니다. 최종 ETag는 `"...-3"`처럼 파트 수가 붙은 다른 값이 됩니다. 조립이 끝나야 객체가 보이고, 그 전까지는 파트만 과금됩니다.

완료 요청은 재시도될 수 있습니다. 같은 `uploadId`로 다시 Complete 하면 S3는 성공을 돌려주거나 `NoSuchUpload`를 줍니다(이미 조립됨). 그래서 서버는 업로드 세션을 `PENDING → ACTIVE`로 관리하고, Complete는 **멱등**하게 만듭니다. 이 구조는 [API 멱등성 키 실무 설계](/posts/idempotency-key-design/)의 방식과 같습니다.

### 3.3 브라우저 CORS 함정 — `ETag`를 읽지 못한다

여기서 정말 많이 막힙니다. `curl`로는 Complete가 되는데 브라우저에서만 `400`이 나면, 십중팔구 `ETag`가 `null`입니다.

브라우저 JavaScript는 **CORS 응답 헤더 중 `Access-Control-Expose-Headers`에 나열된 것만** 읽을 수 있습니다. S3 CORS 설정에 `ExposeHeaders`가 없으면, PUT 응답은 200인데 `response.headers.get('ETag')`가 `null`을 돌려줍니다. 그 상태로 Complete를 호출하면 ETag가 `undefined`로 직렬화되어 S3가 거절합니다.

```json
[
  {
    "AllowedOrigins": ["https://app.example.com"],
    "AllowedMethods": ["PUT", "GET"],
    "AllowedHeaders": ["content-type", "x-amz-*"],
    "ExposeHeaders": ["ETag", "x-amz-request-id"],
    "MaxAgeSeconds": 3000
  }
]
```

- `ExposeHeaders`에 **`ETag`** 를 반드시 넣습니다. 대소문자는 관대하지만 `ETag`로 적는 편이 안전합니다.
- `AllowedHeaders`는 서명에 포함된 헤더를 모두 덮어야 합니다. `x-amz-*` 와일드카드가 편합니다.
- `AllowedOrigins`에 `*`를 쓰지 마세요. 업로드 URL은 권한이므로, 어느 출처에서 쓰이는지 좁히는 것이 방어의 일부입니다.

또 하나: 파트 URL을 한 번에 다 발급하면 큰 파일에서 만료가 문제됩니다. 클라이언트가 파트를 올리기 직전에 URL을 받아 가거나(서버 왕복 1회 추가), 만료를 넉넉히 잡되 전체 업로드 시간을 제한하세요.

### 3.4 비용 누수 — 미완료 업로드는 만료되지 않는다

Multipart 업로드를 시작하고 Complete 하지 않으면, 업로드된 파트는 **객체가 아닌 상태로 계속 저장되고 과금**됩니다. 그리고 일반 객체 만료 규칙(`Expiration`)은 이 파트들에 적용되지 않습니다. `ListObjects`에도 보이지 않아서, 콘솔의 객체 목록만 보면 "없는 데이터"입니다.

방어는 lifecycle 규칙 하나입니다.

```json
{
  "Rules": [
    {
      "ID": "abort-incomplete-mpu",
      "Status": "Enabled",
      "Filter": { "Prefix": "quarantine/" },
      "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 3 }
    }
  ]
}
```

- `DaysAfterInitiation`은 **정수 일**이고 최소 1입니다. 시간 단위로 정리할 수는 없습니다.
- 기준은 `CreateMultipartUpload` 시점이고, **마지막 파트 전송 시각이 아닙니다.** 느린 업로드와 버려진 업로드를 구분하지 못하니, 너무 짧게 잡으면 정상 업로드가 잘립니다. 3~7일이 무난합니다.
- 이 규칙에는 **태그 필터를 쓸 수 없습니다**(`InvalidRequest`). 접두사로만 범위를 좁힐 수 있어서, 업로드 키를 `quarantine/` 같은 접두사로 모아 두는 설계가 도움이 됩니다.

가끔은 lifecycle을 기다리지 말고 직접 정리해야 합니다. 사용자가 취소했거나, 서버가 중복 세션을 감지했을 때 `AbortMultipartUpload`를 호출합니다. 이 권한(`s3:AbortMultipartUpload`, `s3:ListMultipartUploads`, `s3:ListParts`)은 애플리케이션 역할에만 주고, 브라우저에는 주지 않습니다.

## 4. 올라온 바이트를 검증한다

업로드를 직접 받으면 서버가 바이트를 보지 못합니다. 그래서 검증은 **업로드 후, 서비스 노출 전**에 별도 단계로 설계합니다.

### 4.1 클라이언트가 준 정보는 전부 거짓일 수 있다

OWASP File Upload Cheat Sheet가 첫 줄에 두는 원칙입니다. `Content-Type`은 클라이언트가 정하는 값이고, 확장자도 마찬가지입니다.

- `photo.jpg.php`, `photo.php%00.jpg` 같은 이중 확장자·널 바이트
- `.pHp` 같은 대소문자 변형
- `shell.asp:.jpg` 같은 NTFS 대체 데이터 스트림
- 업로드 디렉터리에 `.htaccess`·`web.config`를 올려 실행 매핑을 바꾸는 공격

그래서 순서는 **허용 목록(allowlist) → 서버가 생성한 파일명 → 검증된 타입으로만 서빙**입니다. 원본 파일명은 표시용으로만 저장하고, 객체 키는 UUID나 ULID로 만듭니다. 이 결함 유형은 CWE-434(Unrestricted Upload of File with Dangerous Type)입니다.

### 4.2 매직 바이트, 그다음이 진짜 검증

확장자와 `Content-Type`을 믿지 않는다면 다음은 파일 앞부분의 시그니처입니다.

| 형식 | 시그니처(16진) | ASCII |
|---|---|---|
| PNG | `89 50 4E 47 0D 0A 1A 0A` | `‰PNG....` |
| JPEG | `FF D8 FF` | — |
| GIF | `47 49 46 38` | `GIF8` |
| PDF | `25 50 44 46` | `%PDF` |
| ZIP 계열 | `50 4B 03 04` | `PK..` |

ZIP 시그니처는 DOCX·XLSX·PPTX·JAR·APK가 모두 공유합니다. 그래서 "ZIP이다"까지만 알 수 있고, 그 안이 무엇인지는 별개입니다.

매직 바이트만으로는 부족합니다. 공격자는 시그니처를 앞에 붙이고 뒤에 다른 내용을 넣을 수 있습니다(폴리글랏). OWASP도 "시그니처 검사는 그 자체로 쓰지 말 것, 우회가 흔하고 쉽다"고 적습니다. 진짜 검증은 **그 형식의 디코더로 실제로 파싱해 보는 것**입니다.

- **이미지** — 디코드한 뒤 허용한 형식으로 다시 인코딩합니다. 메타데이터(EXIF)도 함께 제거됩니다. 단, 재인코딩 자체가 공격면입니다. ImageMagick을 쓴다면 policy.xml에서 SVG·MVG·MSL·PS 코더를 끄고, `width`·`height`·`area`·`memory`·`map`·`disk` 상한을 겁니다. 2016년 ImageTragick(CVE-2016-3714)이 정확히 이 경로였습니다. 상한이 없으면 작은 파일이 디코드 과정에서 수 GB를 잡아 OOM을 냅니다(이미지 폭탄).
- **PDF** — 확장자와 시그니처 검사로는 **능동 콘텐츠를 찾지 못합니다.** PDF는 JavaScript 액션, 실행(launch) 액션, 임베디드 파일을 허용합니다. 다른 사용자가 열 파일이라면 CDR(Content Disarm & Reconstruct)로 제거하거나, 아예 첨부로만 내려주고 브라우저에서 열지 않게 합니다.
- **ZIP** — OWASP는 ZIP 업로드를 권하지 않습니다. 안에 무엇이든 들어갈 수 있고 공격면이 넓습니다. 꼭 필요하면 압축 해제 총량 상한을 두고(zip bomb), 경로 탈출(`../`)을 막습니다.
- **악성코드** — 가능하면 AV 스캔을 파이프라인에 넣습니다. 스캔 결과가 늦게 나오는 구조라면, 그 전까지 파일을 노출하지 않는 것이 핵심입니다.

### 4.3 SVG는 이미지가 아니라 문서다

SVG는 XML이고 `<script>`를 담을 수 있습니다. `<img src="...svg">`로 넣으면 브라우저가 스크립트를 실행하지 않지만, **그 URL을 직접 열면** 이야기가 달라집니다. 업로드 파일을 서비스와 같은 오리진에서 서빙하면, 그 SVG는 우리 도메인의 쿠키 컨텍스트에서 스크립트를 실행합니다. Stored XSS입니다.

대응은 세 겹입니다.

1. **비실행 도메인에서 서빙** — `user-content.example.com` 같은 별도 호스트(가능하면 별도 도메인)에서 내려줍니다. 쿠키도, 세션도, 같은 오리진 권한도 없습니다.
2. **`Content-Security-Policy: default-src 'none'; sandbox`** — SVG를 문서로 열어도 스크립트·외부 로드가 막힙니다.
3. **`Content-Disposition: attachment`** — 브라우저가 렌더하지 않고 내려받게 합니다. 미리보기가 필요하면 서버에서 래스터(PNG)로 변환해 별도로 제공합니다.

SVG 업로드 자체를 막는 선택도 충분히 합리적입니다. 아이콘·로고가 필요하면 관리자만 올리게 분리하세요.

### 4.4 격리 → 검증 → 승격 파이프라인

검증을 요청 안에서 하면 다시 서버 경유 업로드가 됩니다. 그래서 업로드는 **격리 접두사**로 받고, 비동기로 검증한 뒤 승격합니다.

```mermaid
flowchart TB
  U["브라우저 직접 업로드"] --> Q["quarantine/ 접두사"]
  Q --> E["S3 Event 알림"]
  E --> QS["SQS 큐"]
  QS --> W["검증 워커"]
  W --> M{"매직 바이트·디코딩 통과?"}
  M -->|"아니오"| R["rejected/ 이동 + 사용자 알림"]
  M -->|"예"| V{"AV 스캔 통과?"}
  V -->|"아니오"| R
  V -->|"예"| C["clean/ 으로 복사"]
  C --> DB["DB 상태 ACTIVE"]
  C --> DEL["quarantine 원본 삭제"]
```

- `quarantine/`에는 **공개 읽기 정책을 두지 않습니다.** 업로드 URL은 쓰기만 가능하게 하고, 읽기는 검증 후 `clean/`에서만 발급합니다.
- S3 Event → SQS는 **적어도 한 번** 전달됩니다. 같은 이벤트가 두 번 와도 결과가 같도록 워커를 멱등하게 만드세요. 이벤트 처리의 재시도·DLQ 설계는 [웹훅 실무 설계](/posts/webhook-design/)에서 다룬 수신 파이프라인과 같은 모양입니다.
- 검증 중 상태를 DB에 남깁니다(`PENDING → SCANNING → ACTIVE/REJECTED`). UI는 `PENDING`일 때 "처리 중"을 보여 주고, `ACTIVE`가 되기 전에는 다운로드 URL을 발급하지 않습니다.
- 승격은 `CopyObject`로 `clean/`에 복사한 뒤 원본을 지우는 방식이 흔합니다. 같은 버킷 안 복사는 서버를 거치지 않아 빠릅니다.

## 5. 안전하게 내려주기

### 5.1 다운로드 응답 헤더 네 가지

업로드보다 다운로드가 더 위험할 때가 많습니다. 사용자가 올린 파일을 우리 도메인에서 그대로 열어 주면, 그 파일이 우리 사이트를 공격하는 도구가 됩니다.

| 헤더 | 값 | 막는 것 |
|---|---|---|
| `Content-Disposition` | `attachment; filename="fallback.pdf"; filename*=UTF-8''...` | 브라우저 인라인 렌더·HTML/SVG 실행 |
| `X-Content-Type-Options` | `nosniff` | 브라우저의 타입 추측 |
| `Content-Type` | 검증된 타입 또는 `application/octet-stream` | 잘못된 렌더러 선택 |
| `Content-Security-Policy` | `default-src 'none'; sandbox` | 문서로 열렸을 때 스크립트·외부 로드 |

`Content-Disposition`에서 한글 파일명이 깨지는 문제는 오래된 함정입니다. RFC 6266은 두 값을 함께 쓰도록 합니다. `filename`은 ASCII 대체값, `filename*`은 RFC 5987 인코딩(`UTF-8''` + 퍼센트 인코딩)입니다.

```text
Content-Disposition: attachment; filename="report.pdf"; filename*=UTF-8''%EB%B3%B4%EA%B3%A0%EC%84%9C.pdf
```

옛 브라우저는 `filename`을, 최신 브라우저는 `filename*`을 씁니다. `filename`에 한글을 그대로 넣으면 헤더가 깨지거나 브라우저마다 다르게 해석합니다.

### 5.2 Presigned GET에도 헤더를 실을 수 있다

다운로드를 S3에서 직접 받게 하려면 Presigned GET을 씁니다. 이때 `response-content-disposition`·`response-content-type` 같은 **응답 오버라이드 파라미터**를 서명에 넣을 수 있습니다. S3가 그 값을 응답 헤더로 돌려주므로, 버킷에 저장된 Content-Type이 무엇이든 안전한 값으로 내려줄 수 있습니다.

```java
GetObjectRequest request = GetObjectRequest.builder()
        .bucket(bucket)
        .key(key)
        .responseContentDisposition("attachment; filename=\"report.pdf\"; filename*=UTF-8''" + encodedName)
        .responseContentType("application/octet-stream")
        .build();

PresignedGetObjectRequest presigned = presigner.presignGetObject(b -> b
        .signatureDuration(Duration.ofMinutes(5))
        .getObjectRequest(request));
```

주의할 점 두 가지입니다. 오버라이드 파라미터는 **서명 대상**이므로 클라이언트가 URL을 고쳐 쓰면 서명이 깨집니다(그게 목적입니다). 그리고 `Content-Security-Policy`·`nosniff`는 S3가 붙여 주지 않습니다. 그 헤더가 꼭 필요하면 CloudFront 응답 헤더 정책이나 리버스 프록시로 붙여야 합니다.

### 5.3 여러 파일을 ZIP으로 스트리밍하기

"선택한 파일 20개를 ZIP으로 받기"는 의외로 자주 요구됩니다. `ByteArrayOutputStream`에 모으면 20 GB가 힙에 생깁니다. `StreamingResponseBody`로 흘려보내면 메모리는 버퍼 크기만 씁니다.

```java
@GetMapping("/downloads/{batchId}")
public ResponseEntity<StreamingResponseBody> download(@PathVariable String batchId) {
    List<FileRef> files = batchService.files(batchId);

    StreamingResponseBody body = out -> {
        try (ZipOutputStream zip = new ZipOutputStream(out, StandardCharsets.UTF_8)) {
            for (FileRef file : files) {
                ZipEntry entry = new ZipEntry(file.displayName());
                zip.putNextEntry(entry);
                try (ResponseInputStream<GetObjectResponse> in = s3.getObject(b -> b
                        .bucket(bucket).key(file.key()))) {
                    in.transferTo(zip);
                }
                zip.closeEntry();
            }
        }
    };

    return ResponseEntity.ok()
            .header(HttpHeaders.CONTENT_DISPOSITION,
                    "attachment; filename=\"files.zip\"; filename*=UTF-8''files.zip")
            .contentType(MediaType.parseMediaType("application/zip"))
            .body(body);
}
```

- **스트리밍은 실패를 되돌릴 수 없습니다.** 헤더를 보낸 뒤 예외가 나면 클라이언트는 잘린 ZIP을 받습니다. 시작 전에 파일 존재·권한·총 크기를 확인하고, 도중 실패는 로그·지표로 남기세요.
- **비동기 타임아웃**을 봐야 합니다. `StreamingResponseBody`는 서블릿 비동기로 실행되므로 `spring.mvc.async.request-timeout`(또는 컨테이너 `asyncTimeout`)이 전체 전송 시간보다 길어야 합니다. 기본값이 짧으면 큰 ZIP이 중간에 끊깁니다.
- **ZIP 엔트리 이름**은 UTF-8 플래그를 켜야(`new ZipOutputStream(out, StandardCharsets.UTF_8)`) 윈도우에서 한글이 깨지지 않습니다. 같은 이름이 두 번 들어가면 일부 도구가 거부하니, 중복 이름에는 접미사를 붙여 유일하게 만드세요.
- **단일 대용량 파일**은 ZIP보다 Range 요청이 낫습니다. Presigned GET은 `Range` 헤더를 지원하므로, 동영상 탐색·이어받기가 그대로 동작합니다.

전체 시간이 긴 작업은 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)에서 다룬 계층별 예산을 그대로 적용해야 합니다. 게이트웨이 타임아웃이 애플리케이션 타임아웃보다 짧으면, 서버는 계속 쓰는데 클라이언트는 이미 끊긴 상태가 됩니다.

## 6. 실무 설정과 코드

### 6.1 SDK for Java v2 — 발급은 서버에서 한 번만 설정

```java
@Configuration
class StorageConfig {
    @Bean
    S3Presigner s3Presigner(@Value("${aws.region}") String region) {
        return S3Presigner.builder()
                .region(Region.of(region))
                .credentialsProvider(DefaultCredentialsProvider.create())
                .build();
    }
}

@Service
class UploadService {
    private final S3Presigner presigner;
    private final S3Client s3;
    private final String bucket;

    PresignedUpload presignPut(String key, String contentType) {
        PutObjectRequest request = PutObjectRequest.builder()
                .bucket(bucket)
                .key(key)
                .contentType(contentType)
                .build();

        PresignedPutObjectRequest presigned = presigner.presignPutObject(b -> b
                .signatureDuration(Duration.ofMinutes(10))
                .putObjectRequest(request));

        return new PresignedUpload(presigned.url().toString(), Map.of("Content-Type", contentType));
    }

    PartUrls presignParts(String key, String uploadId, int partCount) {
        List<PartUrl> parts = IntStream.rangeClosed(1, partCount)
                .mapToObj(n -> {
                    UploadPartRequest part = UploadPartRequest.builder()
                            .bucket(bucket)
                            .key(key)
                            .uploadId(uploadId)
                            .partNumber(n)
                            .build();
                    String url = presigner.presignUploadPart(b -> b
                            .signatureDuration(Duration.ofMinutes(15))
                            .uploadPartRequest(part)).url().toString();
                    return new PartUrl(n, url);
                })
                .toList();
        return new PartUrls(uploadId, parts);
    }
}
```

발급할 때 넣은 `contentType`은 **서명 대상**입니다. 클라이언트가 다른 값을 보내면 `SignatureDoesNotMatch`가 나므로, 응답에 "이 헤더를 그대로 보내라"를 함께 내려주세요.

### 6.2 프론트엔드 — 병렬 업로드와 ETag 수집

```js
const PART_SIZE = 16 * 1024 * 1024;
const CONCURRENCY = 4;

async function uploadMultipart(file) {
  const { uploadId, parts } = await postJson('/uploads/multipart', {
    filename: file.name,
    size: file.size,
    contentType: file.type,
  });

  const done = [];
  let cursor = 0;

  async function worker() {
    while (cursor < parts.length) {
      const part = parts[cursor++];
      const start = (part.partNumber - 1) * PART_SIZE;
      const blob = file.slice(start, Math.min(start + PART_SIZE, file.size));

      for (let attempt = 0; ; attempt++) {
        try {
          const res = await fetch(part.url, { method: 'PUT', body: blob });
          if (!res.ok) throw new Error(`part ${part.partNumber}: ${res.status}`);
          const etag = res.headers.get('ETag');
          if (!etag) throw new Error('ETag 없음 — CORS ExposeHeaders 확인');
          done.push({ partNumber: part.partNumber, etag });
          break;
        } catch (err) {
          if (attempt >= 3) throw err;
          await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
        }
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  return postJson('/uploads/multipart/complete', {
    uploadId,
    parts: done.sort((a, b) => a.partNumber - b.partNumber),
  });
}
```

- **동시성을 제한합니다.** 파트 100개를 한꺼번에 보내면 브라우저 연결 한도에 걸리고, 실패했을 때 재시도 폭주가 됩니다. 4~6이 무난합니다.
- **파트 크기는 서버와 클라이언트가 같아야 합니다.** 서버가 presign한 파트 번호와 클라이언트가 자른 오프셋이 어긋나면 조립 결과가 깨집니다. 파트 크기를 응답에 함께 내려주는 편이 안전합니다.
- **실패한 파트만 재시도**합니다. 전체를 다시 올리지 않습니다.
- **취소**에는 `AbortMultipartUpload`를 호출합니다. 탭을 닫았다면 lifecycle 규칙이 회수합니다.

### 6.3 체크리스트

**업로드**

- [ ] 서버는 바이트를 받지 않고 URL만 발급하는가
- [ ] 크기 상한을 S3가 강제하는가(POST Policy 또는 업로드 후 검증)
- [ ] 객체 키를 서버가 만들고, 사용자별 접두사로 격리했는가
- [ ] URL 수명이 10~15분이고, 임시 자격 증명 만료를 고려했는가
- [ ] CORS `ExposeHeaders`에 `ETag`가 있는가
- [ ] 미완료 multipart를 `AbortIncompleteMultipartUpload`로 정리하는가
- [ ] Complete가 멱등하고, DB 상태 전이가 `PENDING → ACTIVE`인가
- [ ] 검증 전 파일은 절대 서빙하지 않는가

**보안·다운로드**

- [ ] `Content-Type`·확장자를 신뢰하지 않고 허용 목록으로 검사하는가
- [ ] 매직 바이트 + 실제 디코딩(재인코딩)까지 하는가
- [ ] 이미지 디코더에 코더·자원 상한을 걸었는가
- [ ] PDF·ZIP의 능동 콘텐츠를 다루는 정책이 있는가
- [ ] SVG를 비실행 도메인이나 첨부로만 내려주는가
- [ ] 다운로드에 `attachment`·`nosniff`·검증된 `Content-Type`·CSP를 붙였는가
- [ ] 한글 파일명에 `filename*`를 쓰는가
- [ ] ZIP 스트리밍에 비동기 타임아웃과 실패 로깅이 있는가

## 마무리

대용량 파일 처리는 "업로드 API 하나"가 아니라 **권한을 발급하고, 바이트를 직접 받고, 나중에 검증하고, 안전하게 내려주는 네 단계**입니다. 서버 경유 업로드에서 직접 업로드로 바꾸는 순간 스레드·메모리·게이트웨이 한도 문제가 사라지고, 그 자리에 만료·CORS·비용·검증 문제가 들어옵니다. 그중 비용이 조용히 새는 곳은 미완료 multipart이고, 보안이 조용히 뚫리는 곳은 업로드 파일을 같은 오리진에서 그대로 열어 주는 다운로드입니다.

이 글의 구조를 그대로 쓰면, 업로드 경로는 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)의 계층별 예산 위에 놓이고, 완료 처리는 [API 멱등성 키 실무 설계](/posts/idempotency-key-design/)의 멱등성 규칙을 따르며, 검증 파이프라인은 [웹훅 실무 설계](/posts/webhook-design/)에서 다룬 at-least-once 수신 처리와 같은 모양이 됩니다. 세 글의 규칙을 한 번씩 적용해 두면, 파일 기능은 예상한 곳에서만 실패합니다.
