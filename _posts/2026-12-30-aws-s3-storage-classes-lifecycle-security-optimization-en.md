---
layout: post
title: "AWS S3 in Production: Storage Classes, Lifecycle, Conditional Writes, S3 Tables & Vectors"
summary: "Storage classes, Lifecycle traps (128 KB rule, minimum durations), conditional writes and deletes, Bucket Keys, plus S3 Metadata, Tables V3, and Vectors."
image: /img/og/aws-s3-storage-classes-lifecycle-security-optimization-en.png
image_alt: "AWS S3 in Production: Storage Classes, Lifecycle, Conditional Writes, S3 Tables & Vectors"
category: Dev
lang: en
ref: aws-s3-storage-classes-lifecycle-security-optimization
permalink: /en/posts/aws-s3-storage-classes-lifecycle-security-optimization/
---

<dl class="facts">
  <div><dt>Transition floor</dt><dd class="long">128<small>KB</small></dd></div>
  <div><dt>Bucket Key savings</dt><dd class="long">99<small>%</small></dd></div>
  <div><dt>Vectors per index</dt><dd class="long">2<small>B</small></dd></div>
  <div><dt>Deep Archive min</dt><dd class="long">180<small>d</small></dd></div>
</dl>

S3 needs almost no setup to start. Create a bucket, run `aws s3 cp`, and from that moment you get eleven nines of durability (99.999999999%) and millisecond latency. That is why most teams treat the storage class as "one dropdown in the console." But the line that surprises people on an S3 bill is rarely storage capacity — it is the lines next to it. Parts of a multipart upload that failed seven days ago keep billing for months, millions of 100 KB log objects trip transition request charges and the 128 KB default rule, every object in an SSE-KMS bucket triggers a KMS call, and two workers writing the same key at once silently overwrite each other.

The ground around S3 has also shifted between 2024 and 2026. The default for Lifecycle transitions changed in September 2024 so that **objects smaller than 128 KB are not transitioned to any storage class**. In November 2024 `If-Match` conditional writes and bucket-policy condition keys arrived. On September 16, 2025, **conditional deletes** came to general purpose buckets, and that December **S3 Vectors** reached general availability for storing and querying embeddings. On September 30, 2026, **S3 Tables added all Apache Iceberg V3 data types**, bringing deletion vectors and row lineage into S3 itself. This guide, based on the official AWS documentation as of December 2026, works through class selection, Lifecycle, conditional requests, encryption and Bucket Keys, the data and AI features, and the operations checklist in practical order.

1. Choosing a storage class — eight classes, minimum durations and billable size, Intelligent-Tiering
2. Lifecycle transition traps — the 128 KB default, minimum storage duration, tag re-evaluation, rule JSON
3. Conditional writes and conditional deletes — If-None-Match and If-Match, status codes, bucket policy enforcement, Java SDK v2
4. Security and encryption — Block Public Access, SSE-KMS Bucket Keys, key policy and CloudTrail changes
5. Data and AI features — S3 Metadata, S3 Tables Iceberg V3, S3 Vectors limits
6. Cost traps, monitoring, troubleshooting, and a 12-item checklist

## 1. Choosing a storage class — eight classes, minimum durations and billable size, Intelligent-Tiering

### 1.1 Minimum storage duration and minimum billable size by class

S3 storage classes fall into frequently accessed data (Standard, Express One Zone), unknown access patterns (Intelligent-Tiering), infrequently accessed data (Standard-IA, One Zone-IA), and long-term archives (Glacier Instant Retrieval, Glacier Flexible Retrieval, Glacier Deep Archive). You cannot pick on unit price alone, because **minimum storage duration, minimum billable object size, metadata overhead, and retrieval fees** differ by class.

| Class | Min duration | Min billable size | Notes |
|---|---|---|---|
| Standard | None | None | Default. 3+ AZs, 99.99% availability design (99.9% SLA) |
| Intelligent-Tiering | None | 128 KB | Automatic moves at 30 and 90 days. Objects under 128 KB are not monitored |
| Express One Zone | 1 hour | None | Directory bucket, single AZ, single-digit ms, up to 2M requests/s |
| Standard-IA | 30 days | 128 KB | Millisecond reads, per-GB retrieval fee, 3+ AZs |
| One Zone-IA | 30 days | 128 KB | Single AZ, about 20% cheaper than Standard-IA. Re-creatable data |
| Glacier Instant Retrieval | 90 days | 128 KB | Archive with millisecond reads. Retrieval fee applies |
| Glacier Flexible Retrieval | 90 days | 40 KB metadata | Minutes-to-hours restore (1 minute to 12 hours), 32 KB index added |
| Glacier Deep Archive | 180 days | 40 KB metadata | Restore within 12 hours, lowest storage price |

Two columns in that table produce real charges. **Standard-IA, One Zone-IA, and Glacier Instant Retrieval bill objects smaller than 128 KB as 128 KB**, and if you delete, overwrite, or transition an object before its minimum duration ends, you pay a **pro-rated early delete charge for the remaining days**. Glacier Flexible Retrieval and Glacier Deep Archive add metadata per object: **8 KB billed at Standard rates and 32 KB at the archive rate**. Millions of 10 KB log objects moved to Deep Archive can cost more in metadata than in stored data.

Prices differ by Region, so here is a rough view from the us-east-1 public price list (published December 14, 2026, first 50 TB tier).

| Class | Storage (per GB-month) | Note |
|---|---|---|
| Standard | $0.023 | The baseline for frequently accessed data |
| Intelligent-Tiering | Frequent $0.023 / IA $0.0125 / Archive Instant $0.004 | $0.0025 per 1,000 objects per month monitoring |
| Standard-IA | $0.0125 | Per-GB retrieval fee, 30-day minimum |
| One Zone-IA | $0.01 | Single AZ |
| Glacier Instant Retrieval | $0.004 | Retrieval $0.03/GB |
| Glacier Flexible Retrieval | $0.0036 | Retrieval priced by restore speed |
| Glacier Deep Archive | $0.00099 | 180-day minimum |

The unit price gap is over 100x, but the bill is `storage rate × GB + request, transition, and retrieval fees + minimum duration and size adjustments`. So do not start from "send everything old to Glacier" — **look at the object count and size distribution first**.

### 1.2 Intelligent-Tiering access tiers and the 128 KB boundary

S3 Intelligent-Tiering is for data whose access pattern is unknown or changing. It moves objects automatically between tiers with no additional tiering charge and no retrieval fee.

| Tier | Move condition | Storage rate (us-east-1) | Note |
|---|---|---|---|
| Frequent Access | Default tier on upload or transition | $0.023 | Objects under 128 KB always stay here |
| Infrequent Access | 30 consecutive days without access | $0.0125 | About 40% savings; an access moves it back to Frequent |
| Archive Instant Access | 90 consecutive days without access | $0.004 | About 68% savings, still millisecond reads |
| Archive Access (optional) | 90 consecutive days without access | $0.0036 | Asynchronous, requires `RestoreObject` |
| Deep Archive Access (optional) | 180 consecutive days without access | $0.00099 | Asynchronous, up to 95% savings |

You enable Archive Access and Deep Archive Access with `PutBucketIntelligentTieringConfiguration`, and objects in those two tiers carry the same 40 KB metadata overhead as Glacier Flexible Retrieval and Deep Archive. **Objects smaller than 128 KB are not monitored and are not auto-tiered; they are billed at Frequent Access rates**, with no monitoring charge. If a bucket is mostly small objects, Intelligent-Tiering saves almost nothing.

### 1.3 Which class to pick

```mermaid
flowchart TB
  A["Object access pattern"] --> B{"Read again<br/>within a month?"}
  B -->|"Yes"| C["S3 Standard"]
  B -->|"No"| D{"Can you predict<br/>the pattern?"}
  D -->|"No"| E["Intelligent-Tiering<br/>128KB and up only"]
  D -->|"Yes"| F{"Need real-time<br/>reads?"}
  F -->|"Yes"| G["Standard-IA · One Zone-IA"]
  F -->|"No"| H{"Need it back<br/>within hours?"}
  H -->|"Yes"| I["Glacier Flexible<br/>Retrieval"]
  H -->|"No"| J["Glacier Deep Archive"]
```

Summed up:

- **Read several times within a month**: Standard — the baseline with no retrieval fee and no minimum duration.
- **Unknown access, objects at least 128 KB**: Intelligent-Tiering. It tiers down at 30 and 90 days without any Lifecycle rule.
- **Kept 30+ days and read occasionally**: Standard-IA. For a secondary copy, One Zone-IA — but **data that must survive the loss of a single AZ belongs in Standard-IA**.
- **Archived but occasionally needed instantly**: Glacier Instant Retrieval. It has a retrieval fee, so it fits data read quarterly or yearly.
- **A restore of a few hours is acceptable**: Glacier Flexible Retrieval or Deep Archive. For small objects, calculate the 40 KB metadata overhead first.
- **Latency-sensitive hot data**: Express One Zone (directory bucket). It cannot be mixed with a general purpose bucket, and Lifecycle transitions are not supported.

Separately from class selection, read-heavy paths benefit from a cache layer in front. CDN cache design is covered in [HTTP caching and CDN design](/en/posts/http-caching-cdn-design/), and presigned uploads in [presigned URL upload design](/en/posts/presigned-url-file-upload-design/). This article focuses not on upload and download mechanics but on what remains afterward: storage, cost, and safety.

## 2. Lifecycle transition traps — the 128 KB default, minimum storage duration, tag re-evaluation, rule JSON

### 2.1 The 128 KB default that changed in September 2024

The most common Lifecycle mistake is adding "send to Glacier after 30 days" and finding small files still sitting in Standard. Starting September 2024, the S3 Lifecycle default behavior is that **objects smaller than 128 KB are not transitioned to any storage class**. Transition requests are billed per object, so for small objects transition cost outweighs storage savings.

| Case | Before September 2024 | Default since September 2024 |
|---|---|---|
| Under 128 KB to Standard-IA, One Zone-IA, Glacier Instant | Not transitioned | Not transitioned |
| Under 128 KB to Glacier Flexible or Deep Archive | Allowed | **Not transitioned** |

Configurations created before September 2024 keep the old behavior until you create, edit, or delete a rule. The moment you touch an existing rule, the new default applies. To send small objects to Glacier Flexible Retrieval or Deep Archive again, you can restore the previous behavior with the `x-amz-transition-default-minimum-object-size` header on `PutBucketLifecycleConfiguration`. Conversely, if you only want to transition objects above a size, add `ObjectSizeGreaterThan` (or `ObjectSizeLessThan`) to the rule filter directly.

### 2.2 Minimum storage duration and the single-rule constraint

The second trap is minimum storage duration. Each class has a minimum duration, and deleting, overwriting, or transitioning before it ends incurs a **pro-rated charge for the remaining days**. That contradicts the intuition that "deleting stops the charge," so the Lifecycle schedule itself must line up with minimum durations.

Also, **a single Lifecycle rule cannot transition to the next class sooner than the minimum storage duration allows**. The official example is clear: you cannot write one rule that transitions to Glacier Instant Retrieval (90-day minimum) at day 4 and then to Glacier Deep Archive at day 20. The Deep Archive transition must happen at least at day 94 (90 + 4). Splitting it into two rules makes it possible to create, but you still pay the pro-rated minimum duration charges.

```mermaid
flowchart TB
  A["Lifecycle rule evaluation<br/>tag filters evaluated daily"] --> B{"Object size<br/>128KB or more?"}
  B -->|"No"| X["Not transitioned by default<br/>Needs ObjectSizeGreaterThan"]
  B -->|"Yes"| C{"Minimum storage<br/>duration passed?"}
  C -->|"No"| Y["Pro-rated early delete charge<br/>and rule violation"]
  C -->|"Yes"| D["Asynchronous transition executes"]
  D --> E["Tags re-evaluated at execution<br/>cancelled if the tag is gone"]
```

### 2.3 Supported transition paths

S3 Lifecycle transitions flow in one direction, like a waterfall.

| From | Allowed destinations |
|---|---|
| Standard | Standard-IA, Intelligent-Tiering, One Zone-IA, Glacier Instant, Glacier Flexible, Glacier Deep Archive |
| Standard-IA | Intelligent-Tiering, One Zone-IA, Glacier Instant, Glacier Flexible, Glacier Deep Archive |
| Intelligent-Tiering | Frequent or Infrequent → One Zone-IA, Glacier Instant, Glacier Flexible, Deep Archive. Archive Instant → Glacier Instant, Flexible, Deep Archive. Archive Access → Glacier Flexible, Deep Archive. Deep Archive Access → Glacier Deep Archive |
| One Zone-IA | Glacier Flexible, Glacier Deep Archive |
| Glacier Instant Retrieval | Glacier Flexible, Glacier Deep Archive |
| Glacier Flexible Retrieval | Glacier Deep Archive only |
| Glacier Deep Archive | None (only restore and copy to change) |

One Zone-IA cannot go to Glacier Instant Retrieval, and moving out of Glacier Flexible Retrieval to another class requires restoring a temporary copy and copying it over the object. In versioned buckets, objects whose replication status is `Pending` or `Failed` cannot be transitioned.

### 2.4 Tag filters are re-evaluated at execution time

Tag-based transition filters are evaluated **once a day**, and matching objects are queued for asynchronous processing. At execution time, S3 **re-checks the object's current tags**, and if the triggering tag is gone, the transition does not proceed. Because the gap between evaluation and execution is not fixed, **removing a tag does not guarantee an immediate cancellation**. If you need to stop a transition quickly, removing the tag is faster than disabling the rule (rule policy updates can take up to 15 minutes to propagate). To remove the tag safely after the transition actually finishes, wait for a Lifecycle event notification confirming completion.

### 2.5 A practical Lifecycle rule JSON

Three rules that come up often, in one configuration: clean up incomplete multipart uploads, tier and expire logs of 128 KB or more, and clean up noncurrent versions. The transition schedule respects the rule that after entering Glacier Instant Retrieval at day 90, at least 90 more days must pass before Deep Archive.

```json
{
  "Rules": [
    {
      "ID": "abort-incomplete-multipart-uploads",
      "Status": "Enabled",
      "Filter": { "Prefix": "" },
      "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 7 }
    },
    {
      "ID": "logs-tiering-and-expiration",
      "Status": "Enabled",
      "Filter": {
        "And": {
          "Prefix": "logs/",
          "ObjectSizeGreaterThan": 131072
        }
      },
      "Transitions": [
        { "Days": 30, "StorageClass": "STANDARD_IA" },
        { "Days": 90, "StorageClass": "GLACIER_IR" },
        { "Days": 180, "StorageClass": "DEEP_ARCHIVE" }
      ],
      "Expiration": { "Days": 365 }
    },
    {
      "ID": "expire-old-noncurrent-versions",
      "Status": "Enabled",
      "Filter": { "Prefix": "uploads/" },
      "NoncurrentVersionExpiration": {
        "NoncurrentDays": 30,
        "NewerNoncurrentVersions": 3
      }
    }
  ]
}
```

`ObjectSizeGreaterThan` is in bytes, so 128 KB is 131072. Apply it with:

```bash
aws s3api put-bucket-lifecycle-configuration \
  --bucket demo-bucket \
  --lifecycle-configuration file://lifecycle.json

# Check the rules
aws s3api get-bucket-lifecycle-configuration --bucket demo-bucket
```

With expiration at day 365 after Deep Archive entry at day 180, the object stays 185 days in Deep Archive, past its 180-day minimum. In a versioned bucket, `NoncurrentVersionExpiration` keeps the three newest versions and cleans up older noncurrent versions after 30 days. Turn on versioning without this rule and every delete just adds a delete marker while storage stays the same.

## 3. Conditional writes and conditional deletes — If-None-Match and If-Match, status codes, bucket policy enforcement, Java SDK v2

### 3.1 If-None-Match: * — write only if the key does not exist

The first form of conditional write is the HTTP `If-None-Match` header. Its value is a single `*`, and the write succeeds **only when no current version of the same key exists**. It is supported on `PutObject`, `CompleteMultipartUpload`, and `CopyObject`, and requires `s3:PutObject`. Requests must be signed with SigV4.

- No object with that key: `200 OK`; it exists: `412 Precondition Failed`.
- In a versioned bucket, the write succeeds if there is no current version or the current version is a delete marker.
- When several conditional writes race on the same key, **the first to finish wins** and the rest get `412`.
- If another request deletes the object while the write is in flight, you can receive `409 Conflict`. `PutObject` may be retried after a `409`, but `CompleteMultipartUpload` requires **re-initiating the multipart upload** from `CreateMultipartUpload`.

### 3.2 If-Match: ETag — write only if the object is unchanged

The second form is `If-Match`, used for optimistic concurrency control. S3 compares the object's current ETag and performs the write **only if it matches**. It requires `s3:GetObject` along with `s3:PutObject`.

- ETag matches: `200 OK`; it differs: `412 Precondition Failed`.
- If another request deleted the object in the meantime, the key no longer exists and you receive `404 Not Found`. Re-upload.
- Concurrent requests can also produce `409 Conflict`.
- **In-progress multipart uploads are not considered by conditional writes.** While client A is uploading parts, client B can succeed with a conditional write to the same key; A's later `CompleteMultipartUpload` fails with `412`.

### 3.3 Conditional deletes — added September 16, 2025

Since September 16, 2025, **conditional deletes** are available in general purpose buckets. Add an `If-Match` header to `DeleteObject` or `DeleteObjects` to delete only if the object is unchanged (or exists). There is no extra charge and it is available in all Regions.

| Condition | Header | Required permissions | Success | Mismatch |
|---|---|---|---|---|
| Delete only if unchanged | `If-Match: <ETag>` | `s3:DeleteObject` + `s3:GetObject` | `204 No Content` | `412 Precondition Failed` |
| Delete only if it exists | `If-Match: *` | `s3:DeleteObject` | `204 No Content` | `412` (delete marker or missing) |

With `DeleteObjects` (batch), put the value in each object's `ETag` element in the XML body; the response is `200 OK` with per-object results in `<Deleted>` and `<Error>`. Conditional deletes also **evaluate only the current version**, and races where a delete or put finishes first can yield `409 Conflict` or `404 Not Found`.

```mermaid
flowchart TB
  A["Conditional write or delete"] --> B{"Which header?"}
  B -->|"If-None-Match: *"| C{"Current version of<br/>the key exists?"}
  C -->|"No"| OK1["200 · new object"]
  C -->|"Yes"| E1["412 Precondition Failed"]
  B -->|"If-Match: ETag"| D{"ETag matches?"}
  D -->|"Yes"| OK2["200 · replace or 204 delete"]
  D -->|"No"| E2["412 · re-read and retry"]
  D -->|"Concurrent delete wins"| E3["404 Not Found"]
  B -->|"Delete finishes mid-race"| E4["409 Conflict"]
```

### 3.4 Enforce conditional requests with a bucket policy

To keep application code from forgetting the headers, you can enforce them with a bucket policy. S3 provides the `s3:if-none-match` and `s3:if-match` condition keys. Combined with a `Null` check, this becomes "deny if the header is absent."

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowConditionalPut",
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::111122223333:role/app-writer" },
      "Action": "s3:PutObject",
      "Resource": "arn:aws:s3:::demo-bucket/*",
      "Condition": { "Null": { "s3:if-none-match": "false" } }
    },
    {
      "Sid": "AllowMultipartObjectCreation",
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::111122223333:role/app-writer" },
      "Action": "s3:PutObject",
      "Resource": "arn:aws:s3:::demo-bucket/*",
      "Condition": { "Bool": { "s3:ObjectCreationOperation": "false" } }
    }
  ]
}
```

The second statement matters: `CreateMultipartUpload`, `UploadPart`, and `UploadPartCopy` do not accept conditional headers, so the `s3:ObjectCreationOperation` = `false` condition exempts the multipart creation steps. Conditional deletes are enforced the same way. The policy below denies deletes without an `s3:if-match` header and also grants `s3:GetObject` so conditional deletes with an ETag value work.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowConditionalDeletes",
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::111122223333:role/app-writer" },
      "Action": "s3:DeleteObject",
      "Resource": "arn:aws:s3:::demo-bucket/*",
      "Condition": { "Null": { "s3:if-match": "false" } }
    },
    {
      "Sid": "AllowGetObjectForIfMatchEtag",
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::111122223333:role/app-writer" },
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::demo-bucket/*"
    }
  ]
}
```

Enforcing conditional writes with a bucket policy has a side effect: in the bucket or prefix the policy covers, **a `CopyObject` without the header fails with `403 Access Denied`, and a `CopyObject` with the header fails with `501 Not Implemented`**. If a copy workflow touches the bucket, test before enforcing.

### 3.5 Conditional writes and deletes with the Java SDK v2

The request builders expose `ifNoneMatch` and `ifMatch`. In the application, distinguish precondition failures by exception.

```java
S3Client s3 = S3Client.builder()
        .region(Region.AP_NORTHEAST_2)
        .build();

String bucket = "demo-bucket";
String key = "orders/2026/12/30/order-1001.json";

// 1) Create only if the key is absent (If-None-Match: *)
try {
    s3.putObject(PutObjectRequest.builder()
                    .bucket(bucket)
                    .key(key)
                    .contentType("application/json")
                    .ifNoneMatch("*")
                    .build(),
            RequestBody.fromString(payload));
} catch (S3Exception e) {
    if (e.statusCode() == 412) {
        // Key already exists: do not overwrite, handle the existence
    } else if (e.statusCode() == 409) {
        // Concurrent delete race: PutObject may be retried
    } else {
        throw e;
    }
}

// 2) Replace only if the ETag we read is still current (If-Match)
HeadObjectResponse head = s3.headObject(b -> b.bucket(bucket).key(key));
String etag = head.eTag();

try {
    s3.putObject(PutObjectRequest.builder()
                    .bucket(bucket)
                    .key(key)
                    .ifMatch(etag)
                    .build(),
            RequestBody.fromString(updated));
} catch (S3Exception e) {
    if (e.statusCode() == 412) {
        // Another writer got there first: re-read, merge, retry
    } else if (e.statusCode() == 404) {
        // Deleted in the meantime: upload fresh
    } else {
        throw e;
    }
}

// 3) Delete only if the ETag we read is still current (conditional delete)
s3.deleteObject(DeleteObjectRequest.builder()
        .bucket(bucket)
        .key(key)
        .ifMatch(etag)
        .build());
```

Remember the difference: a `409` on `PutObject` is retryable, but a `409` on `CompleteMultipartUpload` means starting the upload over. The same principle underlies [DynamoDB conditional writes](/en/posts/dynamodb-single-table-design-gsi-transactions-production/) with `ConditionExpression`. Different store, same flow: turn a precondition mismatch into an exception, re-read, and decide.

## 4. Security and encryption — Block Public Access, SSE-KMS Bucket Keys, key policy and CloudTrail changes

### 4.1 A sane default security posture

Default S3 buckets have been reasonably safe since 2023. New buckets use the **Bucket owner enforced** ownership model with ACLs disabled, default encryption with SSE-S3 is on, and Block Public Access blocks public access at the account and bucket level. In practice, check five more things.

- **Block Public Access**: turn it on at both account and bucket level unless the bucket truly must be public. Even with static hosting or CloudFront OAC, the bucket itself can stay private.
- **TLS enforcement**: add a bucket policy statement that denies requests where `aws:SecureTransport` is `false`.
- **Versioning and Object Lock**: versioning protects against accidental overwrite or delete; for regulated data, consider WORM retention with `Object Lock`.
- **Least-privilege IAM**: scope by bucket, prefix, and action. Policy evaluation order and boundaries are covered in [AWS IAM least privilege and cross-account security](/en/posts/aws-iam-least-privilege-policy-evaluation-sts-design/).
- **Force access through a VPC endpoint**: if S3 must only be reached privately, require a Gateway Endpoint with a policy condition. A missing route table association turning into cost is described in [AWS VPC networking design](/en/posts/aws-vpc-nat-gateway-privatelink-networking-design/).

### 4.2 Server-side encryption options

| Option | Key management | Bucket Key | Notes |
|---|---|---|---|
| SSE-S3 | S3-managed key (AES-256) | – | Default encryption. No key policy, no request fee |
| SSE-KMS | Customer-managed or AWS-managed KMS key | Supported | CloudTrail auditing, key policy and permission control. KMS request fees |
| DSSE-KMS | Two-layer encryption with a KMS key | **Not supported** | Two layers for regulatory and compliance needs |
| SSE-C | Key sent by the customer | – | HTTPS required; customer manages the key |

With SSE-KMS, every object produces AWS KMS calls. In workloads that read and write millions of objects, **KMS request charges can exceed S3 storage charges**. That is when you turn on S3 Bucket Keys.

### 4.3 Three things S3 Bucket Keys change

With a Bucket Key, S3 fetches a **short-lived bucket-level key** from KMS and keeps it for a while; new object data keys are derived from it. Requests from S3 to KMS drop sharply, cutting **SSE-KMS request costs by up to 99%**. DSSE-KMS is not supported. Before enabling it, note three changes the documentation highlights.

| Change | What happens | What to do |
|---|---|---|
| Encryption context | Changes from the object ARN to the **bucket ARN** | Update IAM and key policies that use `kms:EncryptionContext` with the object ARN to use the bucket ARN |
| Key policy evaluation | With a cached Bucket Key, S3 does not call KMS and **KMS does not evaluate its key policy** | Enforce session tag, source identity, network, and time conditions in the **S3 bucket policy** |
| CloudTrail | KMS events record the **bucket ARN** instead of the object ARN, and there are fewer events | Adjust detection rules and audit queries keyed on object ARN |

Also, a Bucket Key applies **only to new objects**. Objects already in the bucket do not change automatically; rewrite them with `CopyObject` to use a Bucket Key. On the requester side, S3 fetches a unique bucket key at least once per requester — different roles, accounts, or session policies count as different requesters, while sessions of the same role with the same session policies share a cached key. So **savings grow when fewer requesters read many objects under the same key**.

### 4.4 Configuring Bucket Keys — CLI and Java SDK v2

Set the bucket default encryption to SSE-KMS with a Bucket Key via the CLI:

```bash
aws s3api put-bucket-encryption \
  --bucket demo-bucket \
  --server-side-encryption-configuration '{
    "Rules": [{
      "ApplyServerSideEncryptionByDefault": {
        "SSEAlgorithm": "aws:kms",
        "KMSMasterKeyID": "arn:aws:kms:ap-northeast-2:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab"
      },
      "BucketKeyEnabled": true
    }]
  }'
```

The same setting with the Java SDK v2. You can also override `bucketKeyEnabled` to `true` or `false` per object.

```java
s3.putBucketEncryption(PutBucketEncryptionRequest.builder()
        .bucket("demo-bucket")
        .serverSideEncryptionConfiguration(ServerSideEncryptionConfiguration.builder()
                .rules(ServerSideEncryptionRule.builder()
                        .applyServerSideEncryptionByDefault(ServerSideEncryptionByDefault.builder()
                                .sseAlgorithm(ServerSideEncryption.AWS_KMS)
                                .kmsMasterKeyID(kmsKeyArn)
                                .build())
                        .bucketKeyEnabled(true)
                        .build())
                .build())
        .build());

s3.putObject(PutObjectRequest.builder()
        .bucket("demo-bucket")
        .key("orders/2026/12/30/order-1001.json")
        .serverSideEncryption(ServerSideEncryption.AWS_KMS)
        .ssekmsKeyId(kmsKeyArn)
        .bucketKeyEnabled(true)
        .ifNoneMatch("*")
        .build(),
        RequestBody.fromString(payload));
```

If your KMS key policy or IAM policy carries encryption context conditions, unexpected `AccessDenied` errors can appear after enabling a Bucket Key, so check the three items in section 4.3 first. Envelope encryption and key management are covered further in [Argon2id and KMS envelope encryption design](/en/posts/data-encryption-argon2id-kms-envelope-design/).

## 5. Data and AI features — S3 Metadata, S3 Tables Iceberg V3, S3 Vectors limits

### 5.1 S3 Metadata — object inventory and change history in SQL

S3 Metadata automatically maintains a **read-only Apache Iceberg table** of object metadata for a general purpose bucket. You create one metadata table configuration per bucket, containing up to three tables.

| Table | Required | Contents | Refresh |
|---|---|---|---|
| Journal table | Required | Object change events after configuration (uploads, deletes, metadata updates, Lifecycle transitions, based on `PUT` and `DELETE`) | Near real time |
| Live inventory table | Optional | Current state of all objects and versions in the bucket | Initial backfill at least 15 minutes to hours; updates reflected within about 1 hour |
| Annotation table | Optional | Latest annotation per object version | Enabled in the configuration |

Metadata tables live in an AWS-managed table bucket, one per account and Region, `arn:aws:s3tables:region:account_id:bucket/aws-s3`, under the `b_general-purpose-bucket-name` namespace. Encryption is SSE-S3 by default and can be switched to SSE-KMS after the first configuration. Integrated with the Glue Data Catalog (Amazon SageMaker Lakehouse), you can query them from Athena, EMR, Redshift, and Quick, or read them from Spark and Trino through the Iceberg REST endpoint.

The live inventory table **charges for backfill** and takes time to complete, so it fits questions like "how many objects of each class are in this bucket, and which are not encrypted with SSE-KMS," answered in SQL. The journal table only holds changes after configuration and does not backfill history.

### 5.2 S3 Tables — automated maintenance and Iceberg V3

S3 Tables is a separate bucket type, a **table bucket**, that stores Apache Iceberg tables. It is designed for higher TPS and query throughput than general purpose buckets, and S3 automatically performs **compaction, snapshot management, and removal of unreferenced files**. Maintenance settings are adjustable per table and per table bucket. Access control uses the separate `s3tables` service namespace for IAM and SCPs, and **all Block Public Access settings are always enabled and cannot be disabled** on table buckets. Glue Data Catalog integration lets Athena, Redshift, and Spark read the tables directly.

On September 30, 2026, S3 Tables gained support for all data types in the Apache Iceberg V3 specification. Deletion vectors and row lineage arrived earlier, in November 2025, and this release added geometry, geography, unknown, nanosecond timestamps, and column default values.

| V3 feature | What it is | Practical point |
|---|---|---|
| Deletion vectors | Replace V2 positional delete files with a Puffin-based binary format | Set `write.delete.mode`, `write.update.mode`, and `write.merge.mode` to `merge-on-read` for writes to use them |
| Row lineage | Adds `_row_id` and `_last_updated_sequence_number` to every row | Incremental CDC with `_last_updated_sequence_number > :seq` |
| New data types | Variant, nanosecond timestamp (with or without tz), geometry, geography, unknown | Spark 4.0+ (Glue 6.0+, EMR 8.1+), **Parquet tables only** |
| Column default values | Fill a newly added column for existing rows without backfill | Useful during schema evolution |

Upgrading with `ALTER TABLE ... SET TBLPROPERTIES ('format-version' = '3')` is atomic and rewrites no data, but it is **one-way**. Before upgrading, verify every engine reading the table supports V3 — notably **Athena cannot read V3 tables**. Row lineage fields initialize on the first modification after the upgrade and do not backfill history. Variant, geometry, geography, and nanosecond timestamp columns cannot be part of a compaction sort order; tables containing them still compact under sort and Z-order strategies on other columns. V3 support carries no additional charge; standard S3 Tables pricing applies.

### 5.3 S3 Vectors — 2 billion vectors per index

Amazon S3 Vectors reached general availability on December 2, 2025 as **object storage with native vector storage and query**. You store embeddings in vector buckets and indexes, run similarity queries, provision no infrastructure, and get strong consistency. It reduces upload, storage, and query costs by up to 90%, with warm query latency around 100 ms and sub-second responses. It integrates natively with Amazon Bedrock Knowledge Bases for RAG and with Amazon OpenSearch Service for a tiered strategy.

| Limit | Value |
|---|---|
| Vectors per index | Up to 2 billion |
| Indexes and vectors per bucket | 10,000 indexes, up to 20 trillion vectors |
| Vector buckets per Region | 10,000 |
| Vector dimensions | 1 to 4,096 |
| PutVectors and DeleteVectors | 1,000 requests/s combined per index, 2,500 vectors/s, up to 140 MBps |
| Vectors per call | PutVectors and DeleteVectors 500, GetVectors 100 |
| QueryVectors Top-K | Up to 10,000, with 100 results per page |
| Metadata per vector | 100 KB on ENHANCED, 40 KB on CLASSIC; up to 50 keys |
| Filterable and full-text metadata | Filterable 40 KB ENHANCED / 2 KB CLASSIC; up to 10 full-text keys |

The `PutVectors` request payload caps at 20 MiB, filter constraints in `QueryVectors` are up to 100 on an ENHANCED index, full-text fields up to 10, and query text up to 1,024 characters per entry. **Top-K reaches 10,000, but a response page holds 100 results**, so paginate when there are more.

S3 Vectors fits large, long-lived vector data that does not need high QPS or low latency. Keep real-time, high-performance vectors in OpenSearch Service and put infrequently queried vectors in S3 Vectors — the tiered pattern the documentation recommends.

```mermaid
flowchart TB
  A["Data piling up in S3"] --> B{"What do you<br/>want to do?"}
  B -->|"SQL over objects<br/>and change history"| C["S3 Metadata<br/>journal · inventory"]
  B -->|"Large analytics<br/>tables"| D["S3 Tables<br/>Iceberg V3"]
  B -->|"Embedding search<br/>RAG"| E["S3 Vectors<br/>2B vectors per index"]
```

| Feature | Unit | When to use |
|---|---|---|
| S3 Metadata | General purpose bucket | Audit object inventory and changes, query tags and encryption state |
| S3 Tables | Table bucket | Analytics tables in a data lake; automated compaction and snapshots |
| S3 Vectors | Vector bucket and index | RAG, agent memory, large-scale semantic search |

## 6. Cost traps, monitoring, troubleshooting, and a 12-item checklist

### 6.1 Cost traps that show up on the bill

| Trap | Why it costs | Response |
|---|---|---|
| Incomplete multipart uploads | Uploaded parts bill for storage until completed | `AbortIncompleteMultipartUpload` at 7 days, periodic `list-multipart-uploads` |
| Transitioning objects under 128 KB | Transition requests bill per object with little savings | `ObjectSizeGreaterThan` filter; keep the 128 KB default |
| Deleting, overwriting, or transitioning before the minimum duration | Pro-rated early delete charge for remaining days | Align rule schedules with 30, 90, and 180-day minimums |
| Versioning on with no noncurrent cleanup | Every delete only adds a delete marker; storage stays | `NoncurrentVersionExpiration` plus `NewerNoncurrentVersions` |
| A KMS call per SSE-KMS object | KMS request fees can exceed storage fees | Bucket Key; check requester count and read pattern |
| IA and Glacier retrieval fees | Frequent reads cancel out storage savings | Use Storage Class Analysis; keep hot data in Standard |
| Transition and retrieval requests | Request fees grow with object count | Combine into larger objects, batch transitions, calculate before setting Lifecycle |
| Cross-Region replication and transfer | CRR adds request and transfer fees | Narrow replication by prefix or tag; revisit whether it is needed |
| S3 Tables monitoring fees | Per-object monitoring in table buckets ($0.025 per 1,000 objects in us-east-1) | Compaction merges small files and reduces object count |

### 6.2 Monitoring tools and metrics

- **S3 Storage Lens**: storage, request, encryption, and lifecycle metrics across the organization and per account or bucket. Free and advanced tiers.
- **S3 Inventory**: daily or weekly object listings (size, storage class, encryption status, replication status) in Parquet, CSV, or ORC. Use it in SQL to find the share of objects under 128 KB, piled-up versions, or objects without a Bucket Key.
- **Storage Class Analysis**: measures the benefit of moving between Standard and Standard-IA. It needs an observation period, so turn it on early.
- **CloudWatch metrics**: `BucketSizeBytes` and `NumberOfObjects` refresh once a day and break out classes by the `StorageType` dimension. Request metrics must be enabled per bucket for one-minute granularity.
- **Cost Explorer**: trace which rule caused early delete charges through usage types such as `TimedStorage-INT-AIA-ByteHrs` and `EarlyDelete-SIA`.

### 6.3 Diagnostic commands

```bash
# 1) Check incomplete multipart uploads
aws s3api list-multipart-uploads --bucket demo-bucket \
  --query 'Uploads[].[Key,Initiated]' --output table

# 2) Check piled-up noncurrent versions
aws s3api list-object-versions --bucket demo-bucket --prefix uploads/ \
  --query 'Versions[?IsLatest==`false`].[Key,Size,LastModified]' --output table

# 3) Lifecycle, encryption, versioning, and public access status
aws s3api get-bucket-lifecycle-configuration --bucket demo-bucket
aws s3api get-bucket-encryption --bucket demo-bucket
aws s3api get-bucket-versioning --bucket demo-bucket
aws s3api get-public-access-block --bucket demo-bucket
```

### 6.4 Troubleshooting by symptom

| Symptom | Cause | Response |
|---|---|---|
| Lifecycle rule is on but small files stay put | Default since September 2024 skips objects under 128 KB | `ObjectSizeGreaterThan` filter or the `x-amz-transition-default-minimum-object-size` header |
| The bill grows after a transition | Transition before the minimum duration, early delete, transition request fees | Recalculate the schedule; check `EarlyDelete-*` usage types |
| Deleted objects but storage did not drop | Noncurrent versions and delete markers from versioning | `NoncurrentVersionExpiration`, check `list-object-versions` |
| `412` on concurrent uploads | Another write finished first | Read the latest object, merge, and retry with `If-Match` |
| `409` during an upload | A concurrent delete finished first | Retry `PutObject`; restart `CompleteMultipartUpload` from scratch |
| `AccessDenied` after enabling Bucket Keys | Encryption context changed to the bucket ARN | Update KMS key policy and IAM conditions to the bucket ARN |
| Object ARN missing from CloudTrail KMS logs | Cached Bucket Key logs the bucket ARN | Enforce session conditions in the bucket policy; adjust audit queries |
| Athena fails after upgrading S3 Tables to V3 | Athena does not read V3 | Query from Spark 4.0+, Glue 6.0+, or EMR 8.1+ engines |
| S3 Vectors query stops at 100 results | 100 results per page | Paginate, or adjust Top-K and filters |

### 6.5 A 12-item production checklist

| # | Check |
|---|---|
| 1 | Did you measure object size distribution and access frequency before choosing classes? |
| 2 | Did you account for the 128 KB Lifecycle default and add an `ObjectSizeGreaterThan` filter where needed? |
| 3 | Are the class minimum durations (30, 90, 180 days) consistent with transition schedules within a single rule? |
| 4 | Is there a 7-day abort rule for incomplete multipart uploads, plus periodic checks? |
| 5 | On versioned buckets, are `NoncurrentVersionExpiration` and `NewerNoncurrentVersions` set? |
| 6 | Is One Zone-IA limited to secondary copies, never data that must survive a single AZ loss? |
| 7 | Do applications use conditional writes (`If-None-Match: *`) and conditional deletes (`If-Match`), handling `412`, `409`, and `404`? |
| 8 | When enforcing conditional requests with a bucket policy, did you test the `s3:ObjectCreationOperation` exemption and the `CopyObject` 501 limitation? |
| 9 | Did you enable Bucket Keys on SSE-KMS buckets and update encryption context, key policy, and CloudTrail rules? |
| 10 | Did you scope and cost the `CopyObject` rewrite that applies Bucket Keys to existing objects? |
| 11 | Are Block Public Access, TLS enforcement, Object Lock and versioning, and least-privilege IAM reviewed? |
| 12 | Do Storage Lens, S3 Inventory, and Cost Explorer usage types track monthly storage, request, transition, and early delete charges? |

### 6.6 Wrapping up

Optimizing S3 cost is not about picking the cheapest class on the rate card. You have to compute **object count and size distribution, access frequency, minimum storage duration, and transition, retrieval, and KMS request fees** together. The 128 KB default from September 2024, conditional deletes from September 2025, Bucket Keys, and S3 Metadata, Tables V3, and Vectors each solve a different problem — cost, safety, governance, and AI data — but they share one point: **do not trust defaults; state the policy per bucket explicitly and it stays cheaper and safer.**

Today's work narrows to three things: confirm every bucket has an `AbortIncompleteMultipartUpload` rule, enable Bucket Keys on SSE-KMS buckets and review the key policy, and add `If-None-Match` or `If-Match` to paths that write the same key concurrently.
