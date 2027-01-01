---
layout: post
title: "AWS CloudWatch in Practice: Log Cost, Essentials, Field Indexes, OTel Metrics, Alarms, S3 Tables, and Omni"
summary: "CloudWatch log classes, Intelligent Tiering, field indexes, OTel metrics, alarms, Transaction Search, S3 Tables, and Omni, verified against late-2026 AWS docs."
image: /img/og/aws-cloudwatch-logs-metrics-alarms-omni-design-en.png
image_alt: "AWS CloudWatch in Practice: Log Cost, Essentials, Field Indexes, OTel Metrics, Alarms, S3 Tables, and Omni"
category: Dev
lang: en
ref: aws-cloudwatch-logs-metrics-alarms-omni-design
permalink: /en/posts/aws-cloudwatch-logs-metrics-alarms-omni-design/
---

<dl class="facts">
  <div><dt>Standard ingest</dt><dd>$0.50</dd></div>
  <div><dt>Essentials ingest</dt><dd>$0.25</dd></div>
  <div><dt>Insights scan</dt><dd class="long">$0.005</dd></div>
  <div><dt>OTel metrics</dt><dd>$0.50</dd></div>
</dl>

The biggest line on most CloudWatch bills is log ingestion. But from late 2025 through late 2026, much of how you collect logs and metrics changed. The Infrequent Access class was renamed to **Essentials**, and on July 15, 2026, **Intelligent Tiering** arrived to lower storage rates based on access patterns. On November 9, account-level **retention policies** were added, while **unified data management** (December 2, 2025), **S3 Tables** integration, and direct delivery of **S3 server access logs** to CloudWatch (June 29, 2026) broadened what "logs" means.

On the metrics side, OpenTelemetry (OTLP) metrics with PromQL became the recommended path for new workloads. Alarms gained **wall clock evaluation windows** (July 2026) and **warm-up periods** (August 2026). On September 23, **CloudWatch Omni** went generally available with AI agent evaluation built in, and on October 19 it reached eight more Regions.

This guide cross-checks the official docs as of late December 2026 and early January 2027 (the CloudWatch and CloudWatch Logs user guides, the pricing page, the Price List API, and What's New) and walks through six decisions you meet in order. Dollar amounts and quotas are for US East (N. Virginia, `us-east-1`) unless stated, and prices vary by Region.

1. Log classes: Standard, Essentials, Delivery, Intelligent Tiering, and account-level retention policies
2. Query and cost: unified data management, S3 Tables, field indexes, and Logs Insights scan cost
3. Metrics: Classic vs OTel (OTLP) vs Metric Streams, EMF, and high cardinality
4. Alarms: M-of-N, missing data, wall clock and warm-up, composite alarms, and anomaly detection
5. Application observability: Transaction Search, Application Signals, and CloudWatch Omni
6. Anti-patterns, diagnostic commands, a 13-row troubleshooting table, and a 12-item checklist

## 1. Log classes: Standard, Essentials, Delivery, and the 2026 cost model

### 1.1 Three classes and a rename

The `logGroupClass` you pick when creating a log group is one of three values, and **it cannot be changed later**. Pick the class first; if you need a feature later, you create a new log group and move producers.

| Class | Purpose and traits |
|---|---|
| Standard | The default. For real-time monitoring and frequent querying. Supports metric filters, subscription filters, field indexes, Live Tail, EMF, and anomaly detection |
| Essentials (formerly Infrequent Access) | Cost-effective consolidated storage. Half the ingestion price. Query mainly with Logs Insights, PPL, and SQL; real-time filtering features are missing |
| Delivery | Only for sending Lambda logs to S3 or Amazon Data Firehose. Short fixed retention, no Logs Insights and similar features |

The rename has a practical edge. AWS says the **Infrequent Access class was renamed to Essentials**; create APIs accept both `INFREQUENT_ACCESS` and `ESSENTIALS` and will keep supporting both indefinitely. However, **from December 2026, read APIs such as `DescribeLogGroups` and `ListLogGroups` return `ESSENTIALS`** in `logGroupClass`. Functionality and pricing are unchanged. If your code compares against the literal string `INFREQUENT_ACCESS`, or your IaC only allows that value, the rename alone can break validation, so accept both.

One documentation conflict to note: the Log classes page says Delivery class logs are kept for **two days**, while the `CreateLogGroup` API reference says **one day**. Both agree it is fixed, so check the actual retention in the console if you use this class.

### 1.2 Feature differences: what Essentials drops

Essentials is not "cheap ingestion, everything else the same." Most of the ingredients for building alarms are missing. Grouping the official feature table by practical concern:

| Feature | Standard and Essentials |
|---|---|
| Logs Insights QL commands | Most supported; `pattern`, `diff`, `filterIndex`, and `unmask` excluded |
| PPL and SQL, scheduled queries, S3 export, S3 Tables, Pipelines, data protection masking | Both support |
| Facets, natural language query assist, compare to previous period | Standard only |
| Log anomaly detection, Live Tail, field indexing | Standard only |
| Metric filters, subscription filters, Container Insights and Lambda Insights ingestion, EMF | Standard only |
| `GetLogEvents` and `FilterLogEvents` | Standard only. Essentials uses Logs Insights to view events |

In short, Essentials is an after-the-fact warehouse. Logs that need live alarms, metric extraction for dashboards, streaming to other systems, or Live Tail must live in Standard. Since the class is one-way, get the call right once. For Lambda logs, compare the delivery options covered in [AWS Lambda in Practice](/en/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/) (the Delivery class, S3, and Firehose).

### 1.3 Pricing: ingest, store, query

CloudWatch Logs pricing has three parts: ingest, store, and query. Standard and Essentials differ **only in ingestion price**; storage and Logs Insights scan rates are the same.

| Item | Rate (us-east-1) |
|---|---|
| Standard log ingestion | `$0.50`/GB |
| Essentials log ingestion | `$0.25`/GB |
| Storage (Standard tier) | `$0.03`/GB-month on compressed bytes |
| Storage (Intelligent Tiering, 30 days idle) | `$0.018`/GB-month |
| Storage (Intelligent Tiering, 90 days idle) | `$0.006`/GB-month |
| Logs Insights scan | `$0.005`/GB |
| Live Tail | `$0.01`/minute, 1,800 minutes per month free |
| Data protection (scan and mask sensitive data) | `$0.12`/GB scanned |
| Centralization extra copy (cross-account or cross-Region) | `$0.05`/GB, first copy free |

AWS pricing examples commonly assume a **0.15 compression ratio** (30 GB compresses to 6 GB); the Omni pricing example also computes 4,000 GB × 0.15 × `$0.03`. The free tier covers 5 GB of logs (ingestion, archive storage, and Insights scan combined) and 1,800 Live Tail minutes per month.

**Vended logs** that AWS services deliver for you use volume-tiered pricing. Lambda logs joined vended logs on May 1, 2025, and the tiers are **consolidated per payer account, Region, and month**, resetting monthly rather than applied per service.

| Monthly volume tier | Standard | Essentials |
|---|---|---|
| First 10 TB | `$0.50`/GB | `$0.25`/GB |
| Next 20 TB | `$0.25`/GB | `$0.15`/GB |
| Next 20 TB | `$0.10`/GB | `$0.075`/GB |
| Over 50 TB | `$0.05`/GB | `$0.05`/GB |

Even with several vended log sources such as VPC Flow Logs or Route 53 Resolver query logs ([AWS Route 53 in Practice](/en/posts/aws-route53-dns-routing-health-checks-resolver-design/)), the consolidated volume drives the tier. AWS's example of 72 TB of vended logs in Standard is `$13,414.40` (delivery) + `$921.60` (30 TB compressed storage) = `$14,336`.

### 1.4 Storage cost: Intelligent Tiering (July 15, 2026)

A log class is a per-log-group **ingestion** decision; a storage tier is an account-and-Region **storage** optimization. Intelligent Tiering, launched July 15, 2026, watches access patterns and moves data among three tiers automatically.

| Storage tier | Rate | When data sits here |
|---|---|---|
| Standard (default) | `$0.030`/GB-month | Newly ingested, or accessed within 30 days |
| Infrequent Access | `$0.018`/GB-month | No access for 30 days (31 to 90 days since access) |
| Archive Instant Access | `$0.006`/GB-month | No access for 90 days (91+ days since access) |

Query latency is the same across all three tiers. When one of the actions below reads data, that data is promoted back to Standard for **30 days**, and the timer resets on every access.

- `StartQuery` or `CreateScheduledQuery` (Logs Insights queries, log alarms)
- `FilterLogEvents` or `GetLogEvents` to read events
- `CreateExportTask` to export to S3

An important distinction: the **Infrequent Access storage tier and the Infrequent Access (now Essentials) log class are different things**. The class is set at creation and affects ingestion price; the storage tier applies automatically account-wide, independent of class. Enabling it is one Region-level account policy line, with no fee for enabling or transitions. The Middle East (Bahrain) and UAE Regions are excluded. For monitoring, the `AWS/Logs` `StoredBytes` metric is published once a day with a `StorageType` dimension (`Standard`, `Infrequent_Access`, `Archival_Instant_Access`).

```bash
aws logs put-storage-tier-policy --storage-tier INTELLIGENT_TIERING
aws logs get-storage-tier-policy
aws logs put-storage-tier-policy --storage-tier STANDARD   # revert
```

### 1.5 Retention: never expire by default, enforced by account policy

A new log group defaults to **Never Expire**. That is the most common reason a CloudWatch bill quietly grows. Per group, `put-retention-policy` accepts 1 day to 10 years (3,653 days): 1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, and 3653 days.

On November 9, 2026, **account-level retention policies** arrived (`PutAccountPolicy` with `RETENTION_POLICY`). You scope by the whole account or a log group name prefix, and either apply retroactively (`RETROACTIVE`) or to new groups only (`NEW_ONLY`). Rules that matter:

- Up to 20 policies per account and Region. Unlike other account policies, selection criteria **can overlap**. When several match, the **longest retention wins**, and `NEVER_EXPIRE` is the longest.
- The minimum is **30 days**. Values are 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653 days, or `NEVER_EXPIRE`.
- An account policy overrides the retention set on the log group. Put a 90-day policy on a group set to 10 years and data older than 90 days is **deleted**.
- It takes **24 hours** to take effect, and `dryRun` previews how many log groups would change. There is no extra charge.

So in practice: ① set retention in the code that creates log groups, ② add an account-level policy as a baseline (long exceptions by prefix), and ③ catch drift with the Config rule `cw-loggroup-retention-period-check`, or have [EventBridge](/en/posts/aws-eventbridge-step-functions-orchestration-design/) invoke a Lambda on `CreateLogGroup`.

```bash
# Create an Essentials log group and set retention right away
aws logs create-log-group --log-group-name /app/orders --log-group-class ESSENTIALS
aws logs put-retention-policy --log-group-name /app/orders --retention-in-days 30

# Account-wide 90-day baseline, applied retroactively
aws logs put-account-policy --policy-name baseline-90d --policy-type RETENTION_POLICY \
  --policy-document '{"retentionInDays":90,"enforcementMode":"RETROACTIVE"}'

# Longer for audit groups (longest wins on overlap)
aws logs put-account-policy --policy-name audit-1y --policy-type RETENTION_POLICY \
  --selection-criteria 'LogGroupNamePrefix=/security' \
  --policy-document '{"retentionInDays":365,"enforcementMode":"RETROACTIVE"}'
```

### 1.6 Class selection flowchart

```mermaid
flowchart TB
  S["Need real-time alarms?"] -->|"Yes"| ST["Standard"]
  S -->|"No"| D{"S3 or Firehose only?"}
  D -->|"Yes"| DL["Delivery"]
  D -->|"No"| E["Essentials"]
```

## 2. Query and cost: unified data management, S3 Tables, field indexes

### 2.1 Managing by data source: Unified Data Management (December 2, 2025)

Unified data management, announced December 2, 2025, treats logs by **data source name and type** rather than by log group name. The console's Log Management view categorizes AWS service logs (CloudTrail, VPC Flow, WAF, Route 53 Resolver, and more) and third-party sources (Okta, CrowdStrike, O365, GitHub, and others), and you apply field index policies, pipelines, and S3 Tables associations per data source. Query languages are no longer a single choice: alongside Logs Insights QL, you can run OpenSearch **PPL** and **SQL** in the same place, and narrow with the Facets panel by source, account, Region, and log type (natural language query assist is Standard only).

The part that hits cost directly is **CloudWatch pipelines**: a fully managed collector that transforms and routes telemetry, normalizing to OCSF, parsing with Grok, deleting fields, or renaming them.

- A pipeline has one source, processors applied in order, and sinks. A logs pipeline allows **up to 100 processors** (the launch material said 19; current docs say 100), and up to 10 ordered `cloudwatch_logs` sinks for conditional routing. A metrics pipeline allows 20 processors and one sink, on the OTLP path only.
- Per account: 330 logs pipelines (300 from CloudWatch Logs sources, 30 from other sources) and 300 metrics pipelines. An event over 512 KB after a processor is not transformed; the original passes through unchanged.
- **Processing has no extra charge**; standard ingestion and storage rates apply. Metering depends on the source: AWS service sources and logs already in CloudWatch Logs are metered on arrival at the original volume; third-party sources after processing at vended log rates; S3 custom sources after processing at custom log rates. Writing to several log groups is metered once.
- Because processors mutate events, **the raw log is not retained**. Pipeline definitions are not encrypted with your KMS key, so the docs warn against putting secrets or PII in them. Available in Seoul and other Regions.

### 2.2 S3 Tables integration and S3 server access logs (June 29, 2026)

**S3 Tables integration** delivers CloudWatch Logs data into a managed table bucket named `aws-cloudwatch` as **Apache Iceberg** tables. You can run SQL from Athena, Redshift, SageMaker Unified Studio, Spark, or Trino and join logs with data outside CloudWatch.

- One managed table bucket per account. Associating a data source name and type delivers only events received after the association: **no backfill (forward-only)**.
- **No extra storage or table maintenance charge** beyond CloudWatch ingestion and storage; you pay for queries at S3 Tables pricing. Compaction and other maintenance are handled for you.
- Retention mirrors the log group policy. Deleting a log group deletes the Iceberg data, so the S3 Tables copy is **not an independent archive**.
- Read access is separate: enable the S3 Tables analytics integration in the S3 console, then grant `SELECT` and `DESCRIBE` in Lake Formation to the principals that query it.
- With a customer managed KMS key, the key policy must allow `systemtables.cloudwatch.amazonaws.com` and `maintenance.s3tables.amazonaws.com`, and the service role needs `logs:integrateWithS3Table`.

**S3 server access logs** have been deliverable directly to CloudWatch Logs as a vended log source since June 29, 2026. The existing free delivery of space-delimited text to an S3 bucket remains. Delivered to CloudWatch Logs, records are parsed into structured JSON, queryable in Logs Insights within seconds, and gain KMS encryption, cross-account and cross-Region aggregation, metric filters, and alarms. Organization-wide telemetry enablement rules can turn it on across accounts and buckets. Note that server access logs are still **best effort** and can take hours to arrive. S3 storage classes and lifecycle are covered in [AWS S3 in Practice](/en/posts/aws-s3-storage-classes-lifecycle-security-optimization/).

### 2.3 Field indexes: 20 fields, exact case, forward only

A field index serves **equality comparisons** such as `=` and `IN`. When a query uses an indexed field, CloudWatch Logs skips events known not to contain that value, reducing scanned volume. Only **JSON and service log structured formats** are supported, and matching is **case-sensitive** (`requestId` does not match `RequestId`). Only events ingested **after** the policy is created are indexed, and each stays indexed for **30 days** from ingestion. That makes indexes useless for hunting only old data.

- Up to **20 fields** per policy, each field name up to 100 characters. To index a custom field starting with `@`, double it: `@@userId`.
- Up to **40 account-level policies** (20 by log group name prefix, 20 by data source name and type); prefixes cannot overlap. A log group-level policy (`PutIndexPolicy`) overrides account policies that match at the group level.
- **Default indexes** exist free for every Standard log group and do not count toward the quota: `@logStream`, `@aws.region`, `@aws.account`, `@source.log`, `@data_source_name`, `@data_source_type`, `@data_format`, `traceId`, `severityText`, `attributes.session.id`. Data source defaults add VPC Flow (`action`, `logStatus`, `region`, `flowDirection`, `type`), Route 53 Resolver (`query_type`, `transport`, `rcode`), WAF (`action`, `httpRequest.country`), and CloudTrail (`eventSource`, `eventName`, `awsRegion`, `userAgent`, `errorCode`, and others).
- Since September 29, 2026, **auto-indexing** watches your queries: fields you frequently filter with `=` and `IN` are indexed automatically, do not count toward the 20, and last 30 days. Promote a field to a policy to keep it permanently.
- **`filterIndex`** scans only log groups indexed on the field. One query can cover up to **15,000 log groups** in commercial Regions, selected by up to five name prefixes or 50 log group names. If more than 15,000 match, the query does not fail; it runs on the **first 15,000** found, so check what was included with `ListLogGroupsForQuery`. Essentials has no field indexing.
- With `FieldsV2`, a field can be a **FACET**, letting the console show value distributions without a query (Facets in the Standard class).

```bash
aws logs put-index-policy --log-group-identifier /app/orders \
  --policy-document '{"Fields":["requestId","tenantId"],"FieldsV2":{"statusCode":{"type":"FACET"},"route":{"type":"FACET"}}}'
```

```sql
-- Scan only log groups that have the index
fields @timestamp, @message
| filterIndex requestId = "req-7f3c2a"
| filter severityText = "ERROR"
| sort @timestamp desc
| limit 50
```

### 2.4 Logs Insights cost and limits: you pay for GB scanned

Logs Insights bills the **data scanned**, not the rows returned: `$0.005`/GB, the same for Standard and Essentials. Cutting ingestion with Essentials does not lower query cost. The limits:

| Item | Value |
|---|---|
| Scan price | `$0.005`/GB (same in both classes) |
| Rows returned | 10,000 by default; up to 100,000 with `limit` (QL only) |
| `limit any N` | Stops scanning as soon as N matches are found |
| Query timeout | 60 minutes |
| Concurrency | 100 QL queries; 15 each for PPL and SQL |
| Result retention | 7 days |
| Log groups per query | Up to 15,000 in commercial Regions; 50 names or 5 prefixes |
| Query string | Up to 10,000 characters; up to 10 data sources |

Put the habits in this order: narrow the time range first, filter with `filterIndex` and default fields (`traceId`, `severityText`, `@logStream`), project only needed fields, cut rows before sorting, and use `limit any` when a sample is enough. On July 22, 2026, an **`estimate` command** was added to return the bytes a query would scan without running it, free of charge. Comparing two time ranges and `pattern` or `diff` are Standard only and incur scan charges themselves. A 1 TB scan costs `1,024 × $0.005 = $5.12`; once a day for 30 days is `$153.60`. If you need that on tens of TB, move analytics to Athena over S3 Tables.

```sql
-- 5xx count and p99 latency per route (filter before aggregating)
fields @timestamp, route, statusCode, durationMs
| filter statusCode >= 500
| stats count() as errors, pct(durationMs, 99) as p99 by route
| sort errors desc
| limit 20
```

## 3. Metrics: Classic vs OTel (OTLP) vs Metric Streams

### 3.1 Two metric models: OTel is the recommended path

CloudWatch supports both metric models, but the docs now recommend **OpenTelemetry (OTLP) metrics** for new workloads. The biggest differences are open standards for names, labels, and query language, and a billing unit of GB ingested instead of series count.

| Item | OTel metrics (recommended) | Classic metrics |
|---|---|---|
| Identity | Metric name plus up to 150 labels | Namespace, name, up to 30 dimensions |
| Types | Gauge, Sum, Histogram, Exponential Histogram | Single values, statistic sets |
| Ingestion | OTLP endpoint (SDK or Collector) | `PutMetricData`, EMF |
| Query | PromQL API | `GetMetricData`, Metrics Insights |
| Alarms | PromQL-based alarms | Standard alarms |
| Pricing | `$0.50`/GB ingested | From `$0.30` per metric-month |
| Storage | 15 months included | Up to 15 months with rollup |

One hard limit: `GetMetricData`, `GetMetricStatistics`, `ListMetrics`, and Metrics Insights work **only on Classic metrics**, while OTel metrics are queried via the PromQL API and Query Studio. If existing dashboards, alarms, and integrations are tied to the Classic API, leave them and send new services to OTel.

### 3.2 Classic pricing: metric count plus API requests

Classic custom metrics are **billed per metric-month**, and CloudWatch counts **each unique combination of dimensions as a separate metric** even when the name is identical. Charges are prorated by the hour and incurred only in hours when a metric is published. The free tier covers 10 custom or detailed monitoring metrics and 1 million API requests.

| Monthly tier | Per metric |
|---|---|
| First 10,000 | `$0.30` |
| Next 240,000 | `$0.10` |
| Next 750,000 | `$0.05` |
| Over 1,000,000 | `$0.02` |

`PutMetricData` requests are billed on top. Here the **official sources disagree**. The pricing page prose says `PutMetricData` incurs "`$0.01/M requests`", but the worked Example 6 on the same page computes `439,640,000/1,000 × $0.01 = $4,396.40`, i.e. **`$0.01` per 1,000 requests**, and the Price List API item `CW:Requests` reads `$0.01 per 1,000 requests`. Treat the prose `/M` as a typo and budget at `$0.01` per 1,000. In AWS's example, 51,000 instances publishing 5 metrics every 5 minutes bill `$27,250` for 255,000 metrics plus `$4,396.40` in requests, or `$31,646.40` a month.

The high-cardinality trap is easy to compute. One metric with 100 pods × 3 routes × 20 tenants in its dimensions is 6,000 series, which at the first tier is **`$1,800` a month**. Sending the same data as OTel bills the byte size of labeled data points, so more labels raise cost gradually instead of jumping in steps by series count. Logging and metric design continue in [Structured Logging and Metrics in Practice](/en/posts/structured-logging-and-metrics-design/).

**EMF (Embedded Metric Format)** embeds an `_aws` block in a log event so CloudWatch extracts metrics. It needs only `logs:PutLogEvents`, not `cloudwatch:PutMetricData`. Delivery is asynchronous and at least once, so duplicate metric values can occur; an event can define up to 100 metrics, and timestamps must be within 14 days past and 2 hours future. You pay for **log ingestion and storage plus a custom metric per dimension combination** (`MetricStorage:AWS/Logs-EMF` in Cost Explorer). Essentials does not support EMF. Metric filters (`MetricStorage:AWS/CloudWatchLogs`) work the same way, up to 100 per log group.

```json
{
  "_aws": {
    "Timestamp": 1798765200000,
    "CloudWatchMetrics": [
      {
        "Namespace": "OrdersApi",
        "Dimensions": [["Service", "Env", "Route"]],
        "Metrics": [{ "Name": "RequestLatency", "Unit": "Milliseconds", "StorageResolution": 60 }]
      }
    ]
  },
  "Service": "orders-api",
  "Env": "prod",
  "Route": "POST /orders",
  "RequestLatency": 142
}
```

The point of the example is what is absent: no `requestId` or `userId` dimension. Add one and dimension combinations grow with request count. Events whose extraction fails show up as metrics in the `AWS/Logs` namespace.

### 3.3 OTel metrics: per GB, no series charge, 15 months included

OTel metrics cost `$0.50`/GB on the **uncompressed OTLP payload**, include **15 months of storage**, and have no per-series, API-call, or separate storage charges. A data point can carry up to 150 labels. A typical data point with 10 to 15 attributes is **300 to 600 bytes**, so a million data points are roughly 0.3 to 0.6 GB. At the same volume this is usually cheaper than Classic custom metrics, but **halving the export interval roughly doubles the volume**, so 60 seconds is the baseline.

- Endpoint: `https://monitoring.{region}.amazonaws.com/v1/metrics` (for example `monitoring.ap-northeast-2.amazonaws.com`)
- Auth: AWS SigV4 (service name `monitoring`, needs `cloudwatch:PutMetricData`) or a bearer token. Private VPCs use the interface endpoint `com.amazonaws.{region}.monitoring`.
- First data appears in Query Studio in 1 to 2 minutes. Histograms are stored natively, so `histogram_quantile` works on the metric name without `_bucket` or `le`.
- Query: PromQL in the console (Query Studio, dashboards) is free; the **PromQL API costs `$0.01` per million samples scanned**, where a sample is one series at one timestamp. **PromQL alarms pay the base alarm cost plus query charges per evaluation.**
- **Vended metric enrichment** converts AWS metrics like EC2, RDS, and ELB into OTel format, attaches resource tags and account metadata, and makes them queryable via PromQL for `$0.50`/GB. More tags mean more bytes.
- Container Insights with OTel for EKS collects at 30-second granularity with up to 150 labels for `$0.08`/GB, with no API, storage, or series charges. For the EKS side, see [AWS EKS in Practice](/en/posts/aws-eks-auto-mode-pod-identity-access-entries-design/).

```yaml
receivers:
  otlp:
    protocols:
      grpc:
        endpoint: 0.0.0.0:4317
      http:
        endpoint: 0.0.0.0:4318
processors:
  batch:
    send_batch_size: 200
    timeout: 10s
exporters:
  otlphttp:
    metrics_endpoint: https://monitoring.ap-northeast-2.amazonaws.com/v1/metrics
    auth:
      authenticator: sigv4auth
extensions:
  sigv4auth:
    service: monitoring
    region: ap-northeast-2
service:
  extensions: [sigv4auth]
  pipelines:
    metrics:
      receivers: [otlp]
      processors: [batch]
      exporters: [otlphttp]
```

The `sigv4auth` authenticator comes from the AWS auth component (`awsauth`) of the OpenTelemetry Collector. From Spring Boot and Micrometer, register the OTLP registry and set `management.otlp.metrics.export.url` to the same endpoint; auth follows the default AWS credentials chain. Trace setup is covered in [OpenTelemetry Distributed Tracing in Practice](/en/posts/opentelemetry-distributed-tracing-design/).

```promql
# Requests per second by route
sum by (route) (rate(http_server_request_duration_seconds_count[5m]))

# p95 latency: native histogram, no _bucket or le
histogram_quantile(0.95, sum by (service) (rate(http_server_request_duration_seconds[5m])))

# 5xx ratio
sum(rate(http_server_request_duration_seconds_count{http_response_status_code=~"5.."}[5m]))
  / sum(rate(http_server_request_duration_seconds_count[5m]))
```

### 3.4 Metric Streams: pushing metrics out

Metric Streams continuously delivers CloudWatch metrics to a Firehose delivery stream, in **JSON, OpenTelemetry 1.0.0, or OpenTelemetry 0.7.0** format. The 0.7.0 and 1.0.0 formats differ in attribute encoding (`StringKeyValue` vs `KeyValue`), so parsers must be rebuilt when switching.

- Up to **1,000 filters** per stream, and you cannot mix `Include` and `Exclude`. Metrics created later that match the filters are included automatically. There is no limit on the number of streams or updates.
- Always sends `Minimum`, `Maximum`, `SampleCount`, and `Sum`. Additional statistics can be configured for up to 100 metrics per stream, up to 20 statistics each, billed as one extra metric update per five statistics. With OTel formats, only percentile statistics like `p90` and `p99` are allowed.
- Billing is **`$0.003` per 1,000 metric updates**, plus Firehose charges (ingestion, optional Parquet conversion, cross-Region transfer). At 10,000 updates per minute that is 432 million a month, or `$1,296`.
- In practice, querying and alarms belong inside CloudWatch on OTel metrics; treat Metric Streams as a live replica for an external store.

```bash
aws cloudwatch put-metric-stream \
  --name prod-ec2-metrics \
  --firehose-arn arn:aws:firehose:ap-northeast-2:111122223333:deliverystream/obs-metrics \
  --role-arn arn:aws:iam::111122223333:role/CWStreamRole \
  --output-format opentelemetry1.0 \
  --include-filters Namespace=AWS/EC2
```

### 3.5 Choosing a metric path

```mermaid
flowchart TB
  Q{"New workload using PromQL?"} -->|"Yes"| O["OTel metrics (OTLP)"]
  Q -->|"No"| Q2{"Send AWS metrics outside?"}
  Q2 -->|"Yes"| MS["Metric Streams + Firehose"]
  Q2 -->|"No"| Q3{"Metrics from logs?"}
  Q3 -->|"Yes"| EMF["EMF (Standard class)"]
  Q3 -->|"No"| CL["Classic PutMetricData"]
```

## 4. Alarms: M-of-N, missing data, wall clock and warm-up, composite, anomaly detection

### 4.1 Evaluation settings: Period, Evaluation Periods, Datapoints to Alarm

An alarm produces one data point per `Period`, and goes to `ALARM` when **Datapoints to Alarm (M)** of the latest **Evaluation Periods (N)** breach the threshold. When M and N differ it is an **M-of-N** alarm, and the breaching points need not be consecutive. With `Period` 1 minute, N 5, and M 3, any 3 breaching minutes in the 5-minute window fires.

| Setting | Meaning |
|---|---|
| Period | Length of one data point. High resolution is 10, 20, or 30 seconds; standard starts at 60 seconds |
| Evaluation Periods (N) | Number of recent data points evaluated |
| Datapoints to Alarm (M) | How many of them must breach. Not required to be consecutive |
| Evaluation interval | Period × N |
| High-resolution price | Period under 60 seconds costs `$0.30` per alarm metric (`$0.10` standard) |

M-of-N is the cheapest way to filter single spikes and one-off gaps. Lowering the resolution to 10 seconds detects faster but triples the alarm price, and high-resolution alarms cannot use wall clock windows.

### 4.2 Missing data: the default `missing` causes quiet failures

When metrics stop or arrive intermittently, the alarm interprets gaps in one of four ways. The default is `missing`.

| Setting | How gaps are treated | Good for |
|---|---|---|
| `missing` (default) | If every point in the evaluation range is missing, `INSUFFICIENT_DATA` | State-like alarms. AWS recommends it for EC2 metric alarms |
| `notBreaching` | Treated as within threshold | Metrics emitted only on error (for example DynamoDB `ThrottledRequests`) |
| `breaching` | Treated as violating the threshold | Metrics that must keep reporting; silence means trouble, like rollback alarms |
| `ignore` | Keep the current alarm state | Default for alarms on the `AWS/DynamoDB` namespace |

Knowing the mechanics reveals the traps. A default sliding-window alarm retrieves a **wider evaluation range** than N points and backfills gaps with real older data; if at least N real points exist, the missing-data setting is not used and gaps are filled only as little as possible. Also, if the oldest breaching point is as old as M and everything newer is breaching or missing, the alarm goes to `ALARM` even with fewer than M real data points. Right after a metric stream stops, the last window can be re-evaluated and re-fire; shorter periods reduce this. For EC2, which occasionally misses points while healthy, AWS recommends `missing` and acting only on `ALARM`.

In August and September 2026, **warm-up periods** (`WarmUpConfiguration`) were added. When CI/CD creates a service and its alarms together, missing data would otherwise trip the alarm before metrics arrive. Specifying 1 to 2,880 minutes (2 days) keeps the alarm in `INSUFFICIENT_DATA` with evaluation state `IN_WARM_UP`, running no actions. By default warm-up ends as soon as the evaluation window fills with data; set `OnlyStartEvaluatingAfterWarmUpPeriodEnds` to `true` to wait the full duration. It works for metric and log alarms at no extra charge.

```bash
aws cloudwatch put-metric-alarm \
  --alarm-name orders-5xx-high \
  --namespace OrdersApi --metric-name Http5xx --statistic Sum \
  --period 60 --evaluation-periods 5 --datapoints-to-alarm 3 \
  --threshold 10 --comparison-operator GreaterThanThreshold \
  --treat-missing-data breaching \
  --warm-up-configuration '{"WarmUpPeriodDurationInMinutes":60,"OnlyStartEvaluatingAfterWarmUpPeriodEnds":false}' \
  --alarm-actions arn:aws:sns:ap-northeast-2:111122223333:ops-alerts
```

### 4.3 Sliding vs wall clock windows (July to August 2026)

`EvaluationWindow` on `PutMetricAlarm` chooses where the evaluation window falls. The default is `SlidingWindow`; `WallClockWindow` arrived in July 2026 (What's New August 7). A wall clock window cuts at **calendar boundaries**: top of the hour, midnight, or the start of the ISO week (Monday 00:00). Set a time zone as an IANA identifier (`Asia/Seoul`, `America/New_York`) or a UTC offset in multiples of five minutes; the default is UTC, and IANA zones handle daylight saving automatically.

| Item | SlidingWindow (default) | WallClockWindow |
|---|---|---|
| Window boundary | Rolls at each evaluation | Aligned to 1 minute, 5 minutes, 1 hour, 1 day, or 1 week |
| Granularity limits | None | Only 1m, 5m, 1h, 1d, 1w. No high-resolution, composite, or PromQL alarms |
| Detection timing | Fires as soon as data breaches | Reflected only **after** the period ends |
| Best for | Latency, performance, Auto Scaling | Daily backups, batch jobs, weekly reports, compliance |

For example, a nightly backup alarm on a sliding window fires when a backup slips 30 minutes later, leaving the 24-hour window empty. A wall clock window evaluates each day independently and avoids that false alarm. Because the value appears only after the period ends, the docs advise against wall clock windows for Auto Scaling. Evaluation frequency is unchanged (a 1-hour window is still evaluated every minute, looking at the most recent completed hour). Metrics Insights alarms lose one evaluation period to the 3-hour cap when using wall clock windows.

### 4.4 Composite alarms: AND, OR, NOT, AT_LEAST

Composite alarms combine other alarms with boolean rules into an aggregate service health signal. Rules use `ALARM()`, `OK()`, `INSUFFICIENT_DATA()`, `TRUE`, `FALSE`, the operators `AND`, `OR`, `NOT`, and the **`AT_LEAST`** function added November 11, 2025: `AT_LEAST(M, STATE_CONDITION, (alarm1, alarm2, ...))`, where M can be a count or a percentage like `50%`, and the state can be `ALARM`, `OK`, `INSUFFICIENT_DATA`, or `NOT ...`.

- A composite alarm can watch **up to 100 underlying alarms**, and one alarm can be referenced by **up to 150 composite alarms**. A rule can have up to 500 elements and 10,240 characters.
- Underlying alarms must be in the same account and Region, except for a composite alarm in a cross-account observability monitoring account.
- Composite alarms can take only four actions: **SNS notification, Lambda invocation, Systems Manager OpsCenter OpsItem, and Incident Manager incident**. No EC2 or Auto Scaling actions.
- The standard way to cut noise is to leave **underlying alarms without actions** and attach on-call actions only to the composite. Pricing is `$0.50` per composite alarm-month, and children are billed as usual: AWS's example of four standard alarms plus one composite is `$0.40 + $0.50 = $0.90`.

```bash
aws cloudwatch put-composite-alarm \
  --alarm-name orders-service-down \
  --alarm-rule 'AT_LEAST(2, ALARM, (orders-az1-5xx, orders-az2-5xx, orders-az3-5xx)) AND NOT ALARM(deploy-in-progress)' \
  --alarm-actions arn:aws:sns:ap-northeast-2:111122223333:oncall-pager
```

That rule declares a service incident only when 2 of 3 Availability Zone 5xx alarms fire and no deployment is in progress. Team-level aggregation and multi-window burn-rate SLO alerting continue in [SLO and Alerting in Practice](/en/posts/slo-alerting-burn-rate-alertmanager-design/).

### 4.5 Anomaly detection: two weeks of training and band width

For metrics without a good static threshold, use **anomaly detection**. CloudWatch learns hourly and daily patterns from history and draws a "normal" band; the alarm fires when the value goes above, below, or outside the band.

- Training uses up to **two weeks** of data, though you can enable it with less. A new model's band can take up to **3 hours** to appear (up to 15 minutes for an existing one) and sharpens as training continues.
- Band width is the second argument of `ANOMALY_DETECTION_BAND(m1, 2)`, the number of standard deviations; the default is 2 and decimals are allowed. A model is specific to a metric and a statistic (such as `Average`).
- An anomaly detection alarm's Period must be **at least 1 minute**. You can exclude periods (deployments, outages, holidays) from training and set a model time zone for daylight saving.
- After a sudden level shift, the model takes hours to adapt and may keep alarming. Widen the band or exclude the period afterward.
- Billing is the metric plus upper and lower band metrics: **three standard alarm metrics, `$0.30`**.

```bash
aws cloudwatch put-anomaly-detector --single-metric-anomaly-detector \
  '{"Namespace":"OrdersApi","MetricName":"RequestLatency","Stat":"p95"}'

aws cloudwatch put-metric-alarm --alarm-name orders-latency-anomaly \
  --comparison-operator LessThanLowerOrGreaterThanUpperThreshold \
  --evaluation-periods 2 --datapoints-to-alarm 2 --threshold-metric-id ad1 \
  --metrics '[
    {"Id":"m1","MetricStat":{"Metric":{"Namespace":"OrdersApi","MetricName":"RequestLatency"},"Period":300,"Stat":"p95"},"ReturnData":true},
    {"Id":"ad1","Expression":"ANOMALY_DETECTION_BAND(m1, 3)","ReturnData":true}
  ]' \
  --alarm-actions arn:aws:sns:ap-northeast-2:111122223333:ops-alerts
```

### 4.6 Alarm pricing and a design flowchart

| Alarm type | Price (us-east-1, monthly) |
|---|---|
| Standard metric alarm | `$0.10` per alarm metric |
| High resolution (under 60 seconds) | `$0.30` per alarm metric |
| Composite alarm | `$0.50` per alarm |
| Anomaly detection alarm | Three metrics' worth (`$0.30` standard) |
| Log query alarm | Base alarm plus `$0.005`/GB scanned |
| PromQL alarm | Base alarm plus `$0.01` per million samples scanned |
| Metrics Insights alarm | Base alarm plus each analyzed metric |
| Free tier | 10 standard alarm metrics (alarms listing metrics directly only) |

```mermaid
flowchart TB
  A["Metric exists"] --> B{"Known threshold?"}
  B -->|"Yes"| C{"Calendar boundary matters?"}
  C -->|"Yes"| D["WallClockWindow + missing"]
  C -->|"No"| E["M-of-N + TreatMissingData"]
  B -->|"No"| F["Anomaly detection band"]
  E --> G{"Group alarms to cut noise?"}
  F --> G
  D --> G
  G -->|"Yes"| H["Composite alarm (AT_LEAST)"]
  G -->|"No"| I["Single alarm to SNS"]
  H --> J["SNS to on-call"]
```

## 5. Application observability: Transaction Search, Application Signals, CloudWatch Omni

### 5.1 Transaction Search: every span as a log

Transaction Search stores **every span** sent to X-Ray as structured log events in the `aws/spans` log group, in OpenTelemetry semantic convention format with W3C trace IDs. With head sampling at 100%, every request's span is kept, and because spans are logs, you can search and aggregate span attributes and events with Logs Insights. A single trace can display **up to 10,000 spans**.

- Indexing: **1% of ingested spans are indexed free** as X-Ray trace summaries; beyond that, `$0.75` per million spans indexed. Raise the rate with `aws xray update-indexing-rule --name "Default" --rule '{"Probabilistic": {"DesiredSamplingPercentage": 5}}'` (account-wide rule).
- Span ingestion: `$0.35`/GB for the first 10 TB, `$0.20`/GB for the next 20 TB, `$0.15`/GB over 30 TB. Spans ingested as logs do not incur log ingestion pricing. The free trial is 3 months or 100 GB and 1 million indexed spans, whichever comes first.
- The OTLP traces endpoint is `https://xray.{region}.amazonaws.com/v1/traces`. Limits include 10,000 spans per request, 20 MB uncompressed per request (5 MB in some Regions), and span timestamps within 2 hours ahead and 14 days behind.
- In `aws/spans`, metric filters, subscriptions, log anomaly detection, and Contributor Insights are available, but you cannot send spans with `PutLogEvents` or enrich or transform span data.
- After enabling Transaction Search, spans take about **10 minutes** to appear. The `aws/spans` group is encrypted by default; a customer managed KMS key is applied automatically only when the group does not yet exist, so existing groups need the key associated after enabling.

### 5.2 Application Signals: golden signals and SLOs

Application Signals uses CloudWatch Agent or ADOT auto-instrumentation to build golden signals (latency, errors, throughput, saturation), a dependency map, and SLOs. Pricing differs between the span-based mode and the signal-based (request and SLO) mode.

| Item | Price (us-east-1) |
|---|---|
| Application Signals (golden signals, SLOs) | `$1.50` per million signals for the first 100 million; `$0.75` next 900 million; `$0.30` over 1 billion |
| Transaction Search mode (all spans) | Spans from `$0.35`/GB (tiered) |
| SLO signals | Two signals per SLI period per SLO (a 1-minute SLO generates 2 per minute) |
| Default X-Ray sampling | 5% when Application Signals is enabled |
| Free trial | 3 months or 100 GB and 100 million signals |

When estimating SLO cost, remember each SLO produces **two** signals per SLI period, not one. Ten SLOs with a 1-minute SLI produce `10 × 2 × 43,800 / 1 = 876,000` signals a month just for SLOs. AWS's example (25,000 inbound requests per minute plus two outbound dependencies = 3.285 billion signals) costs `$1,510.84` in signal charges alone.

### 5.3 CloudWatch Omni: AI observability off the console (GA September 23, 2026)

**CloudWatch Omni** is an evolution of CloudWatch into an AI-powered experience for observing applications and AI agents together. It is built on OpenTelemetry and has two surfaces.

- **Standalone web UI**: open an organization-specific URL and sign in with SSO. It runs outside the AWS Management Console, which is not needed.
- **IDE extension**: free for VS Code, Cursor, and Kiro. Instrument, debug, and evaluate agents locally; **local mode needs no AWS account** (model credentials are separate). Connecting to the cloud lets you compare local traces with production traces.

Feature-wise: ① spaces pull telemetry from many AWS accounts and Regions, and other clouds (Azure and GCP), into one place, stored in the space's Region; ② services, dependency topology, and golden (RED) metrics are discovered automatically; ③ you query by chat, natural language, point-and-click, or your own tool via Agent Toolkit for AWS; ④ root cause is aided by **AWS DevOps Agent**; ⑤ agent observability offers an eval-driven workflow for LangGraph, CrewAI, OpenAI Agents SDK, Vercel AI SDK, and Strands, with **17 built-in evaluators** (correctness, coherence, retrieval quality, tool selection, and more), side-by-side prompt comparison, datasets built from production traffic, experiments, and regression detection.

Regions started with us-east-1, us-west-2, and eu-west-1. On **October 19, 2026, eight more Regions were added**, for 12 total (including Ohio, Canada Central, São Paulo, Mumbai, Singapore, Sydney, Tokyo, Frankfurt, and London). **Seoul is not included yet.** Telemetry from other Regions can be centralized into a supported space Region. Observations is in preview and available in all 12 Regions.

Ingestion and storage keep standard CloudWatch rates; only analysis adds charges.

| Dimension | Price |
|---|---|
| Ingest | Standard CloudWatch rates: app logs `$0.50`/GB, OTel metrics `$0.50`/GB, spans from `$0.35`/GB, vended log tiers |
| Store | Compressed bytes; with Intelligent Tiering `$0.030`, `$0.018`, `$0.006`/GB-month |
| Log and trace queries | `$0.005`/GB scanned. Free up to **5× your monthly log and span ingestion** |
| PromQL | Free in the Omni UI; `$0.01` per million samples via API |
| Dashboards, alerts, investigation agent | Included within quotas |
| Agent evaluations | Amazon Bedrock AgentCore Evaluations rates |
| Free trial | `$1,000` in credits for 30 days, OTLP ingestion only, up to 10 accounts per organization |

The query allowance multiplies **combined eligible log and span ingestion across all accounts under the payer account** by five; metrics and centralized copies do not count. With 10 TB of logs and 2 TB of spans, up to 60 TB of queries is free each month. AWS's example (3 TB app logs, 1 TB OTel metrics, 1 TB spans, one month retained) comes to `$1,500 + $500 + $350 + $18 + $25 = $2,393`.

### 5.4 What to use when

| What you need | Tool |
|---|---|
| Search every span like a log and view traces up to 10,000 spans | Transaction Search (`aws/spans`) |
| Golden signals, SLOs, and a dependency map automatically | Application Signals |
| Observe apps and agents together with topology, chat, and evaluation | CloudWatch Omni |
| Score and regress-test agent response quality | Omni evaluators (plus AgentCore Evaluations billing) |

```mermaid
sequenceDiagram
  participant App as OTel SDK or Collector
  participant CW as CloudWatch
  participant TS as Transaction Search and Signals
  participant OM as CloudWatch Omni
  App->>CW: OTLP metrics /v1/metrics
  App->>CW: OTLP logs
  App->>TS: OTLP traces (X-Ray endpoint)
  TS->>CW: Store spans in aws/spans
  CW->>OM: Same telemetry, no copy
  OM->>OM: Topology, golden metrics, evals
  OM-->>App: Findings and eval scores
```

## 6. Anti-patterns, diagnostic commands, troubleshooting, checklist

### 6.1 Anti-patterns common in 2026

- **Applying Essentials to all application logs**: metric filters, subscription filters, field indexes, Live Tail, and EMF disappear, alarms become impossible, and the class is one-way. Use it for forensic and debug logs only.
- **Log groups without retention**: the default is Never Expire. Set retention in the code that creates groups and back it up with an account policy.
- **Scanning tens of TB with `filter` and no index**: index up to 20 equality fields and query with `filterIndex`. A plain `filter` scans unindexed groups in full.
- **Expecting old logs to be indexed**: only data ingested after the policy, for 30 days.
- **Indexing the wrong case**: index `requestId` while logs carry `RequestId` and nothing happens.
- **Request IDs or user IDs as Classic dimensions**: every combination costs `$0.30` a month. Keep label cardinality in check with OTel too.
- **Trusting the `$0.01/M` prose for `PutMetricData`**: the Price List API and worked example say `$0.01` per 1,000. Use the Price List.
- **Expecting EMF or metric filters in Essentials**: unsupported. EMF bills both log ingestion and storage and a custom metric per dimension combination.
- **Error-only metrics with the default `missing`**: they stay in `INSUFFICIENT_DATA` and never notify. Use `notBreaching`.
- **New service alarms without warm-up**: alerts fire on missing data right after deploy. Put `WarmUpConfiguration` in the CI/CD template.
- **Expecting PromQL alarms to be free like the console**: every evaluation scans samples that are billed. Only console and dashboard queries are free.
- **Enabling Transaction Search and forgetting the index rate**: indexing over 1% costs `$0.75` per million spans and ingestion starts at `$0.35`/GB. Budget it together with 100% head sampling.

### 6.2 Diagnostic commands

```bash
# Class, retention, and stored bytes at a glance
aws logs describe-log-groups \
  --query 'logGroups[].[logGroupName,logGroupClass,retentionInDays,storedBytes]' --output table

# Account policies and storage tier
aws logs describe-account-policies --policy-type RETENTION_POLICY
aws logs describe-index-policies --log-group-identifiers /app/orders
aws logs get-storage-tier-policy

# Alarm state and history
aws cloudwatch describe-alarms --state-value ALARM \
  --query 'MetricAlarms[].[AlarmName,StateReason]' --output table
aws cloudwatch describe-alarm-history --alarm-name orders-5xx-high \
  --history-item-type StateUpdate --max-items 10

# Transaction Search indexing rules
aws xray get-indexing-rules

# Log groups a recent Logs Insights query actually included
aws logs list-log-groups-for-query --query-id "$QUERY_ID"
```

### 6.3 Troubleshooting by symptom

| Symptom | Cause | Fix |
|---|---|---|
| `GetLogEvents` fails on an Essentials group | API not supported in the class | Query with Logs Insights QL, PPL, or SQL |
| Cannot create a metric filter in Essentials | Feature unsupported | Move to a new Standard group or publish via OTel or EMF from the app |
| `filterIndex` returns nothing after indexing | Data predates policy, case mismatch, or Essentials | Only data after the policy is indexed. Match field case, check class |
| `filterIndex` misses some log groups | 15,000 log groups per query cap | Narrow to five prefixes or split queries; check `ListLogGroupsForQuery` |
| Retention differs from the account policy | Account policy overrides group setting; 24-hour lag | Preview with `dryRun`, check `retentionPolicyName` |
| Storage cost higher than expected | Intelligent Tiering off, or queries keep promoting data to Standard | `put-storage-tier-policy`, inspect `StoredBytes` `StorageType` |
| Alarm stuck in `INSUFFICIENT_DATA` | Gaps with default `missing`, or warm-up | Adjust `TreatMissingData`, check evaluation state `IN_WARM_UP` |
| Alarm fires late | `WallClockWindow` reflects only after the period ends | Use sliding windows for detection and Auto Scaling |
| Composite alarm does not fire | Different Region or account, child state, `AT_LEAST` syntax | Same account and Region; check `AT_LEAST(M, ALARM, (...))` |
| Anomaly alarm keeps firing after a spike | Model adapts over hours, new band up to 3 hours | Exclude a period, adjust band width |
| Custom metric bill is large | Dimension explosion | Cut dimensions or move to OTel; check `MetricMonitorUsage` in Cost Explorer |
| EMF metrics missing | Essentials, over 100 metrics per event, timestamp out of range | Check class, payload, and `AWS/Logs` failure metrics |
| Spans missing after enabling Transaction Search | 10-minute wait, or index rate 0 | Recheck after 10 minutes; inspect `aws/spans` and indexing rules |

### 6.4 A 12-item production checklist

- [ ] Every log group has a documented class (Standard, Essentials, Delivery) fixed in IaC
- [ ] Retention is set at creation, and an account-level retention policy was reviewed with `dryRun` and applied
- [ ] Intelligent Tiering is enabled per Region to lower 30-day and 90-day storage rates
- [ ] Frequently filtered fields are in an index policy (or account policy) of 20 or fewer fields
- [ ] Queries use `filterIndex`, narrow time ranges, and `limit any`, with scan size checked via `estimate`
- [ ] For S3 Tables, the data source association, Lake Formation `SELECT`, and KMS key policy are confirmed
- [ ] New workloads use OTel (OTLP and PromQL); Classic metric and request counts are in the budget
- [ ] Log groups using EMF or metric filters are Standard class
- [ ] Every alarm specifies `TreatMissingData`, `WarmUpConfiguration`, and M-of-N
- [ ] Daily and weekly batch alarms use `WallClockWindow` with a time zone
- [ ] On-call alerts are grouped by composite alarm (`AT_LEAST`, `NOT`), and child alarms have no actions
- [ ] Transaction Search indexing, sampling, Application Signals, and Omni adoption were costed before rollout

### 6.5 Wrapping up

CloudWatch in 2026 moved from "collect logs and alarm on metrics" to "manage logs by data source, and layer alarms and AI investigation on open-standard metrics and spans." It looks like a lot changed, but the order in practice is simple. Pin log group class and retention in IaC first, control query cost with indexes and scan scope, send new metrics over OTel, and give alarms their missing-data, warm-up, and composite rules. Then add Transaction Search and Omni once the cost math supports them.
