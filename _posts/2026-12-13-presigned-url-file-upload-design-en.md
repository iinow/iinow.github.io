---
layout: post
title: "Large File Upload & Download in Practice: S3 Presigned URLs, Multipart Upload, and Security"
summary: "Direct-to-S3 uploads, Presigned PUT versus POST Policy, multipart upload, magic-byte validation, and safe download headers — the traps that bite in production."
image: /img/og/presigned-url-file-upload-design-en.png
image_alt: "Large File Upload & Download in Practice: S3 Presigned URLs, Multipart Upload, and Security"
category: Dev
lang: en
ref: presigned-url-file-upload-design
permalink: /en/posts/presigned-url-file-upload-design/
---

<dl class="facts">
  <div><dt>Max object</dt><dd>48.8<small>TiB</small></dd></div>
  <div><dt>Part size</dt><dd>5<small>GiB</small></dd></div>
  <div><dt>Parts</dt><dd>10,000</dd></div>
  <div><dt>URL lifetime</dt><dd>7<small>days</small></dd></div>
</dl>

## "The upload works. Everything after it doesn't."

Sooner or later, a file upload feature produces one of these five.

1. **A 300 MB video dies with `413` at the gateway.** The application log never saw the request.
2. **A 2 GB upload through a presigned URL returns `EntityTooLarge`.** The URL was issued fine, and small files still work.
3. **Multipart upload finishes, but `CompleteMultipartUpload` returns `400`.** The same flow works from `curl` on the server.
4. **Months later the bill still shows storage you thought you deleted.** The object listing is empty.
5. **The upload is fine, but opening the downloaded file executes a script on your own domain.**

All five come from treating an upload as "just another API request." A file has a large body, takes a long time to transfer, and contains bytes you must never trust. This article follows that order: move the upload path (sections 1–2), split large files (section 3), validate what arrived (section 4), and serve it safely (section 5).

## 1. Move the upload path first

### 1.1 Where server-side uploads break

The obvious implementation takes a `MultipartFile` in a controller and calls `putObject`. It works fine for small files and light traffic. It fails all at once when either grows.

- **Thread occupancy** — one servlet thread is held for the entire transfer. A user pushing 300 MB over 3 Mbps holds a thread for over 13 minutes. With a pool of 200, two hundred slow uploads stop the whole API.
- **Memory and disk** — `MultipartFile` spills to a temp file past a threshold, then the S3 client reads it again. If you keep it on the heap, a handful of concurrent 300 MB arrays will wreck GC.
- **Gateway limits** — Nginx's `client_max_body_size` defaults to **1 MB**. Leave it alone and a 2 MB PDF returns `413 Request Entity Too Large`. A proxy that buffers the body also writes it to disk.
- **Stalled transfers** — if the body stops flowing, the load balancer's idle timeout closes the connection. The user starts over from byte zero.
- **Retry cost** — a failure at 99% re-sends 99%. Resumable upload requires the server to remember how far each upload got.

### 1.2 The server issues permission; the bytes go direct

A presigned URL removes the problem structurally. The server mints a **short-lived signed URL** instead of handling credentials, and the browser PUTs straight to S3. The application server never sees a byte of the file.

```mermaid
flowchart TB
  B["Browser"] -->|"1. request upload URL"| A["Application server"]
  A -->|"2. presigned URL + object key"| B
  B -->|"3. PUT file bytes directly"| S["S3 bucket"]
  B -->|"4. report completion (key, ETag)"| A
  A -->|"5. HEAD to verify size and metadata"| S
  A -->|"6. activate in DB after validation"| D["Database"]
```

Now the server does three things: ① decide who may write where and issue the URL, ② receive the completion notice, ③ verify the object before exposing it.

The trade-off is real: **objects appear in the bucket without the server knowing.** Anyone holding the URL can write those bytes, so "the client said it finished" is not evidence. Sections 3 and 4 are the price of this architecture, and they are half of this article.

Because the browser calls S3 cross-origin, **CORS is mandatory.** Skip it and the PUT itself fails at preflight. Configure it halfway and you get the second trap in section 3.3: the PUT succeeds, but JavaScript cannot read the `ETag`, so Complete fails.

## 2. Two kinds of presigned URL: PUT and POST Policy

### 2.1 Presigned PUT: simple, with hard limits

A presigned PUT is a single `PutObject` request turned into a URL. The client code is trivial.

```js
await fetch(presignedUrl, {
  method: 'PUT',
  headers: { 'Content-Type': 'image/png' },
  body: file,
});
```

The signature covers the method, bucket, key, expiry, and whichever headers you chose to sign — the URL's `X-Amz-SignedHeaders` lists them. That leads to two consequences.

- **If you signed `Content-Type`, the client must send exactly that value.** Sign `image/png` and send `image/png; charset=binary`, and you get `SignatureDoesNotMatch`. Do not sign it, and anything gets stored — never trust that value later.
- **A single PUT tops out at 5 GB.** That is S3's per-PUT object limit, and AWS recommends multipart above 100 MB.

There is a subtler trap. **A PUT cannot enforce a size range.** Conditions like `content-length-range` exist only in a POST Policy. If you put `contentLength` on `PutObjectRequest` and presign it, `Content-Length` becomes a signed header — but browsers treat `Content-Length` as a **forbidden header** and `fetch` will not let you set it. The result is `SignatureDoesNotMatch`.

The AWS SDK for Java v2 Javadoc says the same thing from the other direction: some request fields add signed headers and make a URL no longer "browser executable," so check `PresignedRequest.isBrowserExecutable()`. Enabling checksum validation adds a signed header and breaks browser compatibility for the same reason.

So a presigned PUT grants **permission to write that key** — nothing more. To make S3 itself reject oversize, wrong-type, or wrong-prefix uploads, you need a POST Policy.

### 2.2 Presigned POST Policy: S3 enforces the conditions

A POST Policy signs a **policy document full of conditions** instead of a single URL. The client submits `multipart/form-data` with fields and the file, and S3 checks the policy before storing anything.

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

- `["content-length-range", 1, 10485760]` — anything over 10 MB is rejected with `400 EntityTooLarge` **before it is stored**. That is a different cost profile from checking afterwards.
- `["starts-with", "$key", "quarantine/user-42/"]` — a user cannot write under someone else's prefix. With `${filename}` in the key, put only the prefix in the policy, because conditions are evaluated after variables are expanded.
- `["starts-with", "$Content-Type", "image/"]` — for a comma-separated `Content-Type` list, every value must satisfy the condition.

The form carries `key`, `policy` (Base64 of the policy JSON), `x-amz-algorithm`, `x-amz-credential`, `x-amz-date`, and `x-amz-signature`. **The `file` field must be last**; fields below it are ignored. Every form field you submit (except `policy`, `x-amz-signature`, `file`, and `x-ignore-` prefixed names) must appear in the conditions, or the request is rejected even with a valid signature.

One practical constraint: **AWS SDK for Java v2 still has no POST Policy API.** The feature request dates to 2019, was still open in July 2026, and the pull request adding `presignPost` has not merged. boto3 has `generate_presigned_post`, the JavaScript SDK has `createPresignedPost`, and Go has `PresignPostObject`. In Java your options are ① implement the policy and SigV4 signature yourself, ② use presigned PUT and validate size after the fact, or ③ put that one endpoint on another runtime. If the size cap is also your cost and security cap, choose ① or ③.

| | Presigned PUT | Presigned POST |
|---|---|---|
| What is signed | one request (method, key, headers) | a policy document (conditions) |
| Size enforcement | none | `content-length-range` |
| Type enforcement | must match a signed header exactly | scoped with `starts-with` |
| Prefix enforcement | fixed key only | per-user prefix via `starts-with` |
| Body format | raw bytes | `multipart/form-data` |
| Single-object max | 5 GB | 5 GB |
| Java SDK v2 | supported | **not supported** |

### 2.3 Expiry: a URL is a bearer token

A presigned URL *is* the permission. Whoever holds it can use it. Extending its lifetime extends the window in which a leaked link is an incident.

- **IAM user credentials (SigV4)**: up to **7 days**. The S3 console only allows **1 minute to 12 hours**.
- **S3 Express One Zone (directory buckets)**: session credentials live 5 minutes, so the URL is limited to **5 minutes** (stated in the `S3Presigner` Javadoc).
- **Temporary credentials (IAM role, STS)**: the URL cannot outlive the credentials. When the role session ends, the URL dies immediately even if its own expiry is later. ECS and EC2 instance-profile credentials typically rotate every 1–6 hours.

Expiry is checked when the HTTP request starts. A download that begins just before expiry keeps running past it; a retry after expiry fails. Uploads behave the same way, which is why a 15-minute URL on a slow link can strand a large upload.

In practice: **10–15 minutes for uploads, 5 minutes for downloads.** To tighten further, a bucket policy with the `s3:signatureAge` condition (in milliseconds) can reject signatures older than, say, ten minutes. If you genuinely need a 7-day URL, decide first what an attacker could do with it.

## 3. Large files: Multipart Upload

### 3.1 The numbers S3 fixes

| Item | Value |
|---|---|
| Maximum object size | 48.8 TiB |
| Part numbers | 1 to 10,000 |
| Part size | 5 MiB to 5 GiB (last part may be smaller) |
| `ListParts` / `ListMultipartUploads` per call | 1,000 |
| Multipart recommendation | above 100 MB |

48.8 TiB is the theoretical ceiling of 10,000 × 5 GiB. Too many small parts add HTTP overhead and retry chatter; too few large parts make each failure expensive. For 100 MB to a few GB, **8–16 MiB** is comfortable; for tens of GB, **64–128 MiB**. Always check that the part count stays under 10,000.

### 3.2 Three phases: initiate, upload parts, complete

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as Application
  participant S as S3
  B->>A: start upload (name, size, type)
  A->>S: CreateMultipartUpload
  S-->>A: uploadId
  A-->>B: uploadId + per-part URLs
  par parallel part upload
    B->>S: PUT part 1
    S-->>B: ETag
    B->>S: PUT part 2
    S-->>B: ETag
  end
  B->>A: completion (partNumber, ETag)
  A->>S: CompleteMultipartUpload
  S-->>A: final ETag
  A->>S: HEAD object
  A-->>B: upload confirmed
```

1. **Initiate** — `CreateMultipartUpload` returns an `uploadId`. **Metadata (Content-Type, user metadata, storage class) is fixed here.** Complete cannot change it, so do not copy the client's type — set a value your allowlist chose.
2. **UploadPart** — presign each part number and let the client PUT them in parallel. Part numbers **need not be sequential**, and re-uploading a number **overwrites** the previous part — exactly what retries need. Collect the `ETag` from each response.
3. **Complete** — send `(partNumber, ETag)` pairs in ascending order and S3 assembles the object. The final ETag differs, with a part count suffix like `"...-3"`. The object is invisible until assembly finishes; until then you are billed for parts.

Completion may be retried. Calling Complete again with the same `uploadId` either succeeds or returns `NoSuchUpload` (already assembled). Keep the upload session in the database as `PENDING → ACTIVE` and make Complete **idempotent** — the same discipline described in [Idempotency Keys in Practice](/en/posts/idempotency-key-design/).

### 3.3 The browser CORS trap: you cannot read the ETag

This one costs hours. Complete works from `curl` but returns `400` in the browser, and the reason is usually a `null` ETag.

Browser JavaScript can read only the response headers listed in **`Access-Control-Expose-Headers`**. Without `ExposeHeaders` in the S3 CORS config, the PUT returns 200 but `response.headers.get('ETag')` returns `null`. Complete then serializes `undefined` and S3 rejects it.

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

- Put **`ETag`** in `ExposeHeaders`. Casing is forgiving, but `ETag` is safest.
- `AllowedHeaders` must cover every signed header; the `x-amz-*` wildcard keeps this manageable.
- Do not use `*` for `AllowedOrigins`. The upload URL is authority, so scoping the origin is part of the defense.

Also consider part-URL lifetime. Presigning every part up front can expire mid-upload on a big file. Either issue URLs per part just before use (one extra round trip) or set a generous expiry and cap total upload time.

### 3.4 The cost leak: incomplete uploads never expire

Start a multipart upload and never complete it, and the parts are **stored and billed as non-object data**. Normal `Expiration` rules do not touch them, and `ListObjects` does not show them. The console's object list looks clean.

The fix is one lifecycle rule.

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

- `DaysAfterInitiation` is an **integer number of days**, minimum 1. There is no sub-day cleanup.
- The clock starts at `CreateMultipartUpload`, **not at the last part**. S3 cannot tell a slow upload from an abandoned one, so a short value kills legitimate transfers. Three to seven days is reasonable.
- This action **cannot use a tag filter** (`InvalidRequest`). Scope by prefix only, which is another reason to park uploads under something like `quarantine/`.

Sometimes you should not wait for lifecycle. If the user cancels or the server detects a duplicate session, call `AbortMultipartUpload`. Grant `s3:AbortMultipartUpload`, `s3:ListMultipartUploads`, and `s3:ListParts` to the application role only — never to the browser.

## 4. Validate the bytes that arrived

With direct uploads the server never sees the bytes, so validation becomes an explicit **post-upload, pre-exposure** stage.

### 4.1 Everything the client told you may be false

This is the first principle in the OWASP File Upload Cheat Sheet. `Content-Type` is client-supplied, and so is the extension.

- Double extensions and null bytes: `photo.jpg.php`, `photo.php%00.jpg`
- Case games: `.pHp`
- NTFS alternate data streams: `shell.asp:.jpg`
- Uploading `.htaccess` or `web.config` to change how a directory executes files

So the order is: **allowlist → server-generated filename → serve only with a validated type.** Keep the original name for display, and build the object key from a UUID or ULID. The weakness class is CWE-434, Unrestricted Upload of File with Dangerous Type.

### 4.2 Magic bytes, and then the real check

If extension and `Content-Type` are untrustworthy, the next signal is the file header.

| Format | Signature (hex) | ASCII |
|---|---|---|
| PNG | `89 50 4E 47 0D 0A 1A 0A` | `‰PNG....` |
| JPEG | `FF D8 FF` | — |
| GIF | `47 49 46 38` | `GIF8` |
| PDF | `25 50 44 46` | `%PDF` |
| ZIP family | `50 4B 03 04` | `PK..` |

The ZIP signature is shared by DOCX, XLSX, PPTX, JAR, and APK. It tells you "this is a ZIP" and nothing about what is inside.

Magic bytes alone are not enough. An attacker can prepend a valid signature to other content — a polyglot. OWASP warns that signature validation "should not be used on its own, as bypassing it is pretty common and easy." The real check is **actually parsing with that format's decoder**.

- **Images** — decode, then re-encode into an allowed format, which strips metadata too. Re-encoding is itself an attack surface: with ImageMagick, disable the SVG, MVG, MSL, and PS coders in policy.xml and set `width`, `height`, `area`, `memory`, `map`, and `disk` limits. ImageTragick (CVE-2016-3714) was exactly this path. Without limits, a tiny file can allocate gigabytes while decoding — an image bomb.
- **PDF** — extension and signature checks do **not** find active content. PDF allows JavaScript actions, launch actions, and embedded files. If another user will open it, run CDR (Content Disarm & Reconstruct), or serve it only as an attachment.
- **ZIP** — OWASP does not recommend allowing ZIP uploads. Anything can be inside and the attack surface is broad. If you must, cap the total uncompressed size (zip bomb) and block path traversal (`../`).
- **Malware** — add an AV scan to the pipeline when you can. If scanning is asynchronous, the critical rule is that the file is not exposed until it passes.

### 4.3 SVG is a document, not an image

SVG is XML and can contain `<script>`. Inside `<img src="...svg">` browsers do not run scripts. **Open that URL directly and the story changes.** Serve an uploaded SVG from the same origin as your app and it executes script with your domain's cookie context — stored XSS.

Three layers of defense:

1. **Serve from a non-executing domain** — `user-content.example.com`, ideally a separate registrable domain. No cookies, no session, no same-origin authority.
2. **`Content-Security-Policy: default-src 'none'; sandbox`** — even opened as a document, scripts and external loads are blocked.
3. **`Content-Disposition: attachment`** — the browser downloads instead of rendering. If you need thumbnails, rasterize to PNG server-side and serve that.

Blocking SVG uploads entirely is also a perfectly good decision. If you need icons and logos, restrict them to admins.

### 4.4 Quarantine, validate, promote

Validating inside the request turns this back into a server-side upload. Instead, accept uploads into a **quarantine prefix** and promote asynchronously.

```mermaid
flowchart TB
  U["browser direct upload"] --> Q["quarantine/ prefix"]
  Q --> E["S3 Event notification"]
  E --> QS["SQS queue"]
  QS --> W["validation worker"]
  W --> M{"magic bytes and decode?"}
  M -->|"no"| R["move to rejected/ and notify"]
  M -->|"yes"| V{"AV scan clean?"}
  V -->|"no"| R
  V -->|"yes"| C["copy to clean/"]
  C --> DB["DB state ACTIVE"]
  C --> DEL["delete quarantine original"]
```

- Give `quarantine/` **no public read policy.** Upload URLs grant write only; read URLs are issued only for `clean/`.
- S3 Event → SQS delivers **at least once**. Make the worker idempotent so a duplicate event produces the same result. The retry and DLQ design is the same shape as the receiving pipeline in [Webhooks in Practice](/en/posts/webhook-design/).
- Track state in the database (`PENDING → SCANNING → ACTIVE/REJECTED`). The UI shows "processing" while `PENDING`, and no download URL is issued before `ACTIVE`.
- Promotion is usually `CopyObject` into `clean/` followed by deleting the original. A copy within the same bucket never passes through your server.

## 5. Serving files safely

### 5.1 Four download headers

Downloads are often riskier than uploads. Open a user-uploaded file on your own origin and that file becomes a tool for attacking your site.

| Header | Value | What it stops |
|---|---|---|
| `Content-Disposition` | `attachment; filename="fallback.pdf"; filename*=UTF-8''...` | inline rendering, HTML/SVG execution |
| `X-Content-Type-Options` | `nosniff` | browser type sniffing |
| `Content-Type` | validated type or `application/octet-stream` | wrong renderer |
| `Content-Security-Policy` | `default-src 'none'; sandbox` | scripts and external loads if opened as a document |

Non-ASCII filenames are an old trap. RFC 6266 says to send both forms: `filename` as an ASCII fallback and `filename*` as RFC 5987 (`UTF-8''` plus percent-encoding).

```text
Content-Disposition: attachment; filename="report.pdf"; filename*=UTF-8''%EB%B3%B4%EA%B3%A0%EC%84%9C.pdf
```

Old browsers use `filename`, current ones prefer `filename*`. Raw UTF-8 in `filename` either corrupts the header or gets interpreted differently per browser.

### 5.2 Response overrides on a presigned GET

To download straight from S3, use a presigned GET. It can carry **response override parameters** such as `response-content-disposition` and `response-content-type` inside the signature. S3 echoes them as response headers, so you can return a safe value regardless of what Content-Type is stored on the object.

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

Two caveats. The overrides are **part of the signature**, so a client that edits the URL breaks it — that is the point. And S3 does not add `Content-Security-Policy` or `nosniff`; if you need those, attach them with a CloudFront response-headers policy or a reverse proxy.

### 5.3 Streaming a ZIP of many files

"Download these 20 files as a ZIP" shows up more often than you expect. Collecting them in a `ByteArrayOutputStream` puts 20 GB on the heap. `StreamingResponseBody` keeps memory at buffer size.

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

- **Streaming cannot be undone.** Once headers are sent, an exception leaves the client with a truncated ZIP. Check existence, permission, and total size first, and log failures.
- **Async timeout matters.** `StreamingResponseBody` runs on servlet async, so `spring.mvc.async.request-timeout` (or the container's `asyncTimeout`) must exceed the whole transfer. A short default cuts large ZIPs in half.
- **ZIP entry names** need the UTF-8 flag (`new ZipOutputStream(out, StandardCharsets.UTF_8)`) or non-ASCII names break on Windows. Duplicate names are rejected by some tools, so de-duplicate with suffixes.
- **A single large file** is better served with Range requests. A presigned GET supports `Range`, so video seeking and resume work as expected.

Long transfers must follow the layered timeout budget in [Timeouts and Connection Pools in Practice](/en/posts/timeout-and-connection-pool-design/). If the gateway times out before the application, the server keeps writing to a client that has already gone.

## 6. Configuration and code

### 6.1 SDK for Java v2: configure the presigner once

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

The `contentType` you pass is **signed**. If the client sends a different value you get `SignatureDoesNotMatch`, so return "send this header verbatim" alongside the URL.

### 6.2 Frontend: parallel parts and ETag collection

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
          if (!etag) throw new Error('no ETag — check CORS ExposeHeaders');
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

- **Limit concurrency.** A hundred simultaneous parts hit the browser's connection limit and turn retries into a storm. Four to six is a good range.
- **Part size must match on both sides.** If the server's presigned numbering and the client's offsets disagree, the assembled object is corrupt. Return the part size with the URLs.
- **Retry only the failed part.** Never restart the whole file.
- **On cancel**, call `AbortMultipartUpload`. If the tab just disappears, the lifecycle rule picks it up.

### 6.3 Checklist

**Upload**

- [ ] The server issues URLs and never receives bytes
- [ ] S3 enforces a size cap (POST Policy or post-upload validation)
- [ ] Object keys are server-generated and isolated per user prefix
- [ ] URL lifetime is 10–15 minutes, accounting for temporary credential expiry
- [ ] CORS `ExposeHeaders` includes `ETag`
- [ ] Incomplete multipart uploads are cleaned up by `AbortIncompleteMultipartUpload`
- [ ] Complete is idempotent and DB state moves `PENDING → ACTIVE`
- [ ] Unvalidated files are never served

**Security and download**

- [ ] `Content-Type` and extension are checked against an allowlist, not trusted
- [ ] Magic bytes **and** real decoding/re-encoding are checked
- [ ] The image decoder has coder and resource limits
- [ ] There is a policy for PDF and ZIP active content
- [ ] SVG is served only from a non-executing domain or as an attachment
- [ ] Downloads set `attachment`, `nosniff`, a validated `Content-Type`, and CSP
- [ ] Non-ASCII filenames use `filename*`
- [ ] ZIP streaming has an async timeout and failure logging

## Wrapping up

Large file handling is not "an upload endpoint." It is four stages: issue permission, receive bytes directly, validate later, and serve safely. Moving from server-side to direct upload removes thread, memory, and gateway limits, and replaces them with expiry, CORS, cost, and validation problems. The cost leak that stays quiet is incomplete multipart upload; the security hole that stays quiet is a download that opens uploaded content on your own origin.

Applied in order, this design sits on the layered timeout budget from [Timeouts and Connection Pools in Practice](/en/posts/timeout-and-connection-pool-design/), follows the idempotency rules in [Idempotency Keys in Practice](/en/posts/idempotency-key-design/), and reuses the at-least-once receiving pattern from [Webhooks in Practice](/en/posts/webhook-design/). Apply those three once and the file feature fails only where you expect it to.
