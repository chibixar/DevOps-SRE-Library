# Deep Dive: AWS Observability — CloudWatch & X-Ray

> **Scope:** the AWS-native observability stack and its sharp edges. Vendor-neutral theory —
> SLOs and error budgets, cardinality as a general problem, OTel architecture, trace context
> propagation standards, alerting design — lives in `09-observability`, especially
> `09-observability/deep-dives/cardinality-explosion-and-metric-design.deep-dive.md`,
> `09-observability/deep-dives/opentelemetry-architecture.deep-dive.md` and
> `09-observability/deep-dives/distributed-tracing-propagation.deep-dive.md`. This file is
> what those concepts cost and how they behave *on AWS*.

---

## Table of Contents

- [CloudWatch Metrics: Namespaces, Dimensions, Cardinality](#cloudwatch-metrics-namespaces-dimensions-cardinality)
- [Resolution, Retention and Aggregation](#resolution-retention-and-aggregation)
- [Metric Math](#metric-math)
- [Alarms: States, Missing Data, Composite Alarms](#alarms-states-missing-data-composite-alarms)
- [Anomaly Detection](#anomaly-detection)
- [CloudWatch Logs: Structure, Retention, Cost](#cloudwatch-logs-structure-retention-cost)
- [Logs Insights Query Language](#logs-insights-query-language)
- [Metric Filters and Subscription Filters](#metric-filters-and-subscription-filters)
- [Embedded Metric Format (EMF)](#embedded-metric-format-emf)
- [X-Ray: Segments, Sampling, Service Map](#x-ray-segments-sampling-service-map)
- [AWS Distro for OpenTelemetry (ADOT)](#aws-distro-for-opentelemetry-adot)
- [Worked Example: Diagnosing a Latency Regression](#worked-example-diagnosing-a-latency-regression)
- [Operational Reference](#operational-reference)

---

## CloudWatch Metrics: Namespaces, Dimensions, Cardinality

A CloudWatch metric is uniquely identified by the triple **(namespace, metric name, exact dimension set)**.

```
Namespace:  MyApp/Checkout
MetricName: Latency
Dimensions: { Service=checkout, Environment=prod, Endpoint=/v1/orders }
```

> **Key insight:** dimensions are **not tags you filter on**. Each distinct *combination* of dimension values creates a **separate billed custom metric**. `{Service=checkout}` and `{Service=checkout, Environment=prod}` are two different metrics with two separate charges, and querying the first will **not** aggregate the second.

### The cardinality cost, computed

Custom metrics cost **$0.30 per metric per month** (first 10,000; cheaper above).

| Dimensions | Cardinality each | Total metrics | Monthly cost |
|---|---|---|---|
| `Service` | 20 | 20 | $6 |
| `Service` × `Environment` | 20 × 3 | 60 | $18 |
| `Service` × `Environment` × `Endpoint` | 20 × 3 × 40 | 2,400 | $720 |
| `+ StatusCode` | × 15 | 36,000 | **$8,910** |
| `+ CustomerId` | × 5,000 | 180,000,000 | **~$43.7M** |

A single developer adding `CustomerId` "for debugging" — one line of code, no review flag — produces a bill larger than the infrastructure it monitors.

### The rules that prevent this

| Rule | Reason |
|---|---|
| **Never** put an unbounded value in a dimension | user ID, request ID, trace ID, email, session ID, full URL path |
| Bucket high-cardinality values | `/v1/orders/{id}` not `/v1/orders/8831`; `2xx/4xx/5xx` not `200/201/204/400/…` |
| Keep total dimension combinations per metric name under ~1,000 | Beyond that, use logs + Logs Insights instead |
| Put high-cardinality context in **logs**, not metrics | A log line with a customer ID costs ~$0.0000005; a metric dimension costs $0.30/month forever |
| Cap at 30 dimensions per metric | Hard API limit |

The vendor-neutral version of this argument — why cardinality is the fundamental cost driver in every metrics system, not just CloudWatch — is in `09-observability/deep-dives/cardinality-explosion-and-metric-design.deep-dive.md`.

**Gotcha:** CloudWatch metrics **cannot be deleted**: there is no API for it, and data ages out after **15 months**. Charges are prorated by the hour and accrue only for hours in which data is sent, so 500,000 high-cardinality metrics published for one hour cost about 1/730 of their monthly price, but a publisher left running pays in full until someone stops it.

Nothing can be cleaned up after the fact, which is why the review gate must be on the code that *publishes*, not on a dashboard afterwards.

---

## Resolution, Retention and Aggregation

| | **Standard resolution** | **High resolution** |
|---|---|---|
| Granularity | 60 seconds | **1 second** |
| How to set | Default | `StorageResolution=1` on `PutMetricData` |
| Minimum alarm period | 60 s | **10 s** (and 30 s) |
| Alarm cost | $0.10/alarm/month | **$0.30**/alarm/month |
| Metric cost | $0.30/metric/month | Same per metric, but **far more `PutMetricData` calls** |

### Automatic rollup and the data-disappears surprise

| Data point age | Stored at | Retention |
|---|---|---|
| 0 – 3 hours | 1 second (high-res only) | 3 hours |
| 0 – 15 days | 1 minute | 15 days |
| 15 – 63 days | 5 minutes | 63 days |
| 63 – 455 days | 1 hour | **15 months** |
| > 455 days | — | Deleted |

> **Key insight:** a dashboard showing a 1-minute-period graph over a 30-day window silently returns **nothing** for days 16–30, because 1-minute data no longer exists at that age. The graph does not warn you; it just goes flat or blank. Dashboards intended for monthly review must use a period of 5 minutes or coarser, and quarterly reviews need 1 hour.

### Statistics available without extra cost

Every metric supports `Average`, `Sum`, `Minimum`, `Maximum`, `SampleCount`, and percentiles `p0.1`–`p99.9` — but **percentiles are computed from the raw data points**, so they are only available where raw points exist (and are not available at all for metrics published as pre-aggregated `StatisticSet` values).

**Gotcha:** `Average` of a latency metric is nearly always the wrong statistic and it is the console default. A service with p50 = 20 ms and p99 = 4,000 ms has an average around 60 ms, which looks excellent while 1% of users wait four seconds.

Alarm on `p99` (or better, on an SLI burn rate — see `09-observability/deep-dives/alerting-design-burn-rate-multiwindow.deep-dive.md`). Also note that **averaging a percentile across periods is mathematically meaningless** — the console will happily let you do it.

---

## Metric Math

Metric math lets an alarm or graph compute over several metrics.

```json
[
  { "Id": "errors", "MetricStat": {
      "Metric": { "Namespace": "AWS/ApplicationELB", "MetricName": "HTTPCode_Target_5XX_Count",
                  "Dimensions": [{"Name":"LoadBalancer","Value":"app/prod-alb/abc"}] },
      "Period": 60, "Stat": "Sum" }, "ReturnData": false },
  { "Id": "requests", "MetricStat": {
      "Metric": { "Namespace": "AWS/ApplicationELB", "MetricName": "RequestCount",
                  "Dimensions": [{"Name":"LoadBalancer","Value":"app/prod-alb/abc"}] },
      "Period": 60, "Stat": "Sum" }, "ReturnData": false },
  { "Id": "error_rate", "Expression": "100 * (errors / requests)",
    "Label": "5xx error rate %", "ReturnData": true }
]
```

| Function | Use |
|---|---|
| `SEARCH('{Namespace,Dim} MetricName="X"', 'Sum', 300)` | Dynamically match metrics — a dashboard that picks up new instances automatically |
| `FILL(m1, 0)` | Replace missing data points with 0 — essential for sparse error metrics |
| `RATE(m1)` | Per-second rate of change |
| `ANOMALY_DETECTION_BAND(m1, 2)` | The expected band used by anomaly alarms |
| `SUM([m1, m2, m3])` | Combine across metrics |
| `IF(m1 > 100, 1, 0)` | Conditional |
| `SERVICE_QUOTA(m1)` | The quota value for a usage metric — alarm on approaching limits |

```
# Alarm when you are within 20% of a service quota
e1 = m1 / SERVICE_QUOTA(m1) * 100     # m1 = AWS/Usage ResourceCount
```

**Gotcha:** `errors / requests` returns **no data** when `requests` is 0, not a divide-by-zero and not 0. The alarm then goes to `INSUFFICIENT_DATA` rather than `OK` — and if `TreatMissingData` is set to `breaching`, an idle service at 3 a.m. pages someone.

The idiom is `100 * (FILL(errors, 0) / requests)` combined with `TreatMissingData: notBreaching`, plus a **separate** alarm on `requests` dropping to zero, which is the condition you actually care about when traffic disappears.

---

## Alarms: States, Missing Data, Composite Alarms

### States and evaluation

| State | Meaning |
|---|---|
| `OK` | Within threshold |
| `ALARM` | Breaching |
| `INSUFFICIENT_DATA` | Not enough data points to decide |

Key parameters:

| Parameter | Effect |
|---|---|
| `Period` | Length of each evaluation bucket |
| `EvaluationPeriods` | How many recent buckets are considered |
| `DatapointsToAlarm` | **M of N** — alarm if M of the last N buckets breach |
| `TreatMissingData` | `missing` (default) / `notBreaching` / `breaching` / `ignore` |

```bash
# "3 of the last 5 one-minute periods above 1% error rate"
aws cloudwatch put-metric-alarm \
  --alarm-name checkout-5xx-rate \
  --metrics file://metric-math.json \
  --threshold 1 --comparison-operator GreaterThanThreshold \
  --evaluation-periods 5 --datapoints-to-alarm 3 \
  --treat-missing-data notBreaching \
  --alarm-actions arn:aws:sns:eu-west-1:111122223333:pager \
  --ok-actions arn:aws:sns:eu-west-1:111122223333:pager
```

| `TreatMissingData` | Behaviour on a gap |
|---|---|
| `missing` (default) | Gaps are ignored when evaluating; if **all** periods are missing → `INSUFFICIENT_DATA` |
| `notBreaching` | Missing counts as good — right for sparse error counters |
| `breaching` | Missing counts as bad — right for a heartbeat/liveness metric |
| `ignore` | Alarm keeps its current state through the gap |

### Composite alarms

Combine alarms with boolean logic. The primary use is **suppressing downstream noise**.

```bash
aws cloudwatch put-composite-alarm \
  --alarm-name checkout-service-degraded \
  --alarm-rule "(ALARM(checkout-5xx-rate) OR ALARM(checkout-p99-latency)) AND NOT ALARM(rds-maintenance-window)" \
  --actions-suppressor rds-failover-in-progress \
  --actions-suppressor-wait-period 120 \
  --alarm-actions arn:aws:sns:eu-west-1:111122223333:pager
```

| Feature | Effect |
|---|---|
| `AlarmRule` | `ALARM()`, `OK()`, `INSUFFICIENT_DATA()` combined with `AND`/`OR`/`NOT` |
| `ActionsSuppressor` | Name another alarm; while **it** is in `ALARM`, this composite takes no action |
| `ActionsSuppressorWaitPeriod` | Grace period before suppression engages |
| Cost | $0.50/composite alarm/month |

> **Key insight:** composite alarms with an `ActionsSuppressor` are how you stop a single database failover from paging eight service owners. One root-cause alarm (`rds-failover-in-progress`) suppresses the eight symptom alarms. Without this, every multi-service incident generates a page storm that actively impedes the response — see `10-incident-management/deep-dives/sev-escalation-paging-architecture.deep-dive.md`.

**Gotcha:** an alarm whose metric simply **stops being published** (the application crashed, the agent died, the Lambda stopped being invoked) goes to `INSUFFICIENT_DATA`, which by default triggers **no action at all**. The most dangerous failure — total silence — is the one the default configuration ignores.

Either set `TreatMissingData: breaching` on liveness-critical alarms, or add `--insufficient-data-actions` pointing at the same SNS topic. Audit for this: `aws cloudwatch describe-alarms --query 'MetricAlarms[?length(InsufficientDataActions)==\`0\`].AlarmName'`.

---

## Anomaly Detection

CloudWatch trains a model on up to two weeks of history, learning hourly/daily/weekly seasonality, and produces an expected band.

```bash
aws cloudwatch put-anomaly-detector \
  --namespace AWS/ApplicationELB --metric-name TargetResponseTime \
  --dimensions Name=LoadBalancer,Value=app/prod-alb/abc --stat Average \
  --configuration '{"ExcludedTimeRanges":[{"StartTime":"2026-11-27T00:00:00","EndTime":"2026-11-28T23:59:59"}]}'

aws cloudwatch put-metric-alarm --alarm-name latency-anomaly \
  --comparison-operator GreaterThanUpperThreshold \
  --evaluation-periods 3 --datapoints-to-alarm 2 \
  --threshold-metric-id ad1 \
  --metrics '[
    {"Id":"m1","MetricStat":{"Metric":{"Namespace":"AWS/ApplicationELB","MetricName":"TargetResponseTime",
      "Dimensions":[{"Name":"LoadBalancer","Value":"app/prod-alb/abc"}]},"Period":300,"Stat":"Average"},"ReturnData":true},
    {"Id":"ad1","Expression":"ANOMALY_DETECTION_BAND(m1, 2)","ReturnData":true}]'
```

| Comparison operator | Alarms when |
|---|---|
| `GreaterThanUpperThreshold` | Above the band — the usual choice for latency/errors |
| `LessThanLowerThreshold` | Below the band — traffic disappearing |
| `LessThanLowerOrGreaterThanUpperThreshold` | Either side |

`ExcludedTimeRanges` is how you stop a past incident from being learned as normal.

**Gotcha:** anomaly detection needs **three days minimum** of data and works well only on metrics with genuine seasonality. On a metric that is legitimately bursty (batch jobs, marketing campaigns, deploy-driven spikes), the band becomes so wide that real incidents fall inside it — a permanently green alarm that detects nothing.

Anomaly detection is a *supplement* to static SLO-based thresholds, never a replacement, and it should never be the only thing standing between you and a user-visible outage.

---

## CloudWatch Logs: Structure, Retention, Cost

```
Log group    /aws/lambda/checkout-api          <- retention, KMS, metric filters, subscriptions set HERE
  Log stream 2026/11/29/[$LATEST]abc123         <- one per execution environment / instance / container
    Log events  { timestamp, message }
```

### Pricing shape

| Component | Price (eu-west-1, approx) |
|---|---|
| **Ingestion** (Standard) | **$0.57 / GB** |
| Ingestion (Essentials, formerly Infrequent Access) | $0.285 / GB |
| Storage | $0.03 / GB-month (compressed, ~10:1 typical) |
| Logs Insights query | **$0.0057 / GB scanned** |
| Live Tail | $0.01 / minute |
| Data Protection (PII masking) | $0.12 / GB |

> **Key insight:** ingestion dominates. At $0.57/GB, 1 TB/month of logs is **$570 in ingestion** and about **$3 in storage**. Every cost conversation about CloudWatch Logs is really a conversation about *what you are logging*, not about retention — although retention is the one-click fix for the storage half.

### The never-expire trap

> **The default retention on every CloudWatch log group is `Never expire`.**

A log group created in 2019 and forgotten still holds every byte. The account-wide audit:

```bash
# Every log group with no retention set, biggest first
aws logs describe-log-groups \
  --query 'logGroups[?retentionInDays==null].{Name:logGroupName,GB:storedBytes}' \
  --output json | jq 'sort_by(-.GB) | .[:30] | map({Name, GB: (.GB/1073741824 | floor)})'
```

```bash
# Set a sane default across the account
aws logs describe-log-groups --query 'logGroups[?retentionInDays==null].logGroupName' --output text \
  | tr '\t' '\n' | while read lg; do
      aws logs put-retention-policy --log-group-name "$lg" --retention-in-days 30
    done
```

Valid retention values (anything else is rejected): `1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653`.

### Retention policy by log type

| Log type | Retention | Rationale |
|---|---|---|
| Application debug | 7 days | Investigated within the week or never |
| Application info/error | 30 days | Covers a monthly review cycle |
| Access logs | 30 days in CW, then S3 | Volume is high; S3 + Athena is ~20× cheaper to retain |
| VPC Flow Logs | **Send to S3 directly** | Rarely worth CloudWatch ingestion pricing |
| CloudTrail | 90 days in CW, 7 years in S3 | Compliance driven; S3 Glacier for the tail |
| Audit/compliance | Per regulation, in S3 with Object Lock | CloudWatch is not an archive |

### Essentials log class (formerly Infrequent Access)

```bash
aws logs create-log-group --log-group-name /aws/app/verbose-debug --log-group-class INFREQUENT_ACCESS
```

Half-price ingestion. The trade: **no metric filters, no subscription filters, no Live Tail, no alarms** — Logs Insights queries only. Correct for high-volume logs you query occasionally and never alert on.

**Gotcha:** moving logs to S3 to save money works, but the common implementation — a scheduled `create-export-task` — is **asynchronous, one export task per account at a time, and has no built-in scheduling**.

The robust pattern is a **subscription filter → Kinesis Data Firehose → S3** with Parquet conversion, which is continuous, parallel, and produces a format Athena can query efficiently. See `09-observability/deep-dives/log-aggregation-architecture.deep-dive.md`.

---

## Logs Insights Query Language

### Pipeline structure

```
fields | filter | stats | sort | limit | parse | display
```

| Command | Purpose |
|---|---|
| `fields` | Select / compute fields |
| `filter` | Boolean filter (`=`, `!=`, `<`, `like`, `=~`, `in`, `ispresent()`) |
| `stats` | Aggregate, optionally `by` dimension(s) |
| `sort` | Order (`asc` / `desc`) |
| `limit` | Cap results (max 10,000) |
| `parse` | Extract fields from unstructured text, glob or regex |
| `dedup` | Deduplicate on fields |
| `display` | Final output column selection |

### Real queries

**Error rate per minute:**

```sql
fields @timestamp, @message
| filter @message like /ERROR/
| stats count() as errors by bin(1m)
| sort @timestamp desc
```

**Lambda cold starts and their cost:**

```sql
filter @type = "REPORT"
| fields @initDuration, @duration, @billedDuration, @maxMemoryUsed / 1000000 as memUsedMB
| filter ispresent(@initDuration)
| stats count() as coldStarts,
        avg(@initDuration) as avgInitMs,
        pct(@initDuration, 99) as p99InitMs,
        max(@initDuration) as maxInitMs
  by bin(5m)
```

**p50/p90/p99 latency by endpoint from structured JSON logs:**

```sql
fields @timestamp, endpoint, duration_ms, status_code
| filter ispresent(duration_ms)
| stats count() as n,
        pct(duration_ms, 50) as p50,
        pct(duration_ms, 90) as p90,
        pct(duration_ms, 99) as p99,
        max(duration_ms) as worst
  by endpoint
| sort p99 desc
| limit 20
```

**Parsing an unstructured ALB access log:**

```sql
parse @message /^(?<type>\S+) (?<time>\S+) (?<elb>\S+) (?<client>\S+) (?<target>\S+) (?<request_processing_time>\S+) (?<target_processing_time>\S+) (?<response_processing_time>\S+) (?<elb_status_code>\S+) (?<target_status_code>\S+)/
| filter elb_status_code = "502"
| stats count() as n by target, target_status_code
| sort n desc
```

**Find the single slowest requests and their trace IDs:**

```sql
fields @timestamp, @requestId, trace_id, endpoint, duration_ms, customer_id
| filter duration_ms > 3000
| sort duration_ms desc
| limit 50
```

**Cross-log-group correlation by trace ID:**

```bash
aws logs start-query \
  --log-group-names /aws/lambda/checkout-api /aws/ecs/pricing-svc /aws/ecs/inventory-svc \
  --start-time $(date -d '2 hours ago' +%s) --end-time $(date +%s) \
  --query-string 'fields @timestamp, @log, @message
                  | filter trace_id = "1-6929a1b2-3c4d5e6f7a8b9c0d1e2f3a4b"
                  | sort @timestamp asc'
```

The `@log` field identifies which log group each line came from — this is what makes a single query a cross-service timeline.

### System fields

| Field | Present in |
|---|---|
| `@message` | All |
| `@timestamp` | All |
| `@logStream`, `@log` | All |
| `@ingestionTime` | All |
| `@requestId`, `@duration`, `@billedDuration`, `@memorySize`, `@maxMemoryUsed`, `@initDuration` | Lambda `REPORT` lines |

**Gotcha:** Logs Insights bills **$0.0057 per GB scanned**, and it scans **every byte in every log group in the time range** before applying your filter. A query over 30 days across a 2 TB log group costs about **$11.40 — per execution**. An engineer iterating on a query during an incident can run it 30 times.

Always narrow the time range first, always narrow the log group list, and put the most selective `filter` immediately after `fields`. Note also the **15-minute query timeout** and the **10,000-result cap**.

---

## Metric Filters and Subscription Filters

### Metric filters — logs become a metric

```bash
aws logs put-metric-filter \
  --log-group-name /aws/lambda/checkout-api \
  --filter-name payment-declined \
  --filter-pattern '{ $.event = "payment_declined" && $.amount > 100 }' \
  --metric-transformations \
     metricName=PaymentDeclinedHighValue,metricNamespace=MyApp/Checkout,metricValue=1,defaultValue=0,unit=Count
```

| Pattern syntax | Example |
|---|---|
| Plain text | `ERROR` |
| Multiple terms (AND) | `"ERROR" "timeout"` |
| OR | `?ERROR ?WARN` |
| Exclude | `ERROR -debug` |
| JSON field | `{ $.level = "ERROR" }` |
| JSON numeric | `{ $.duration_ms > 1000 }` |
| JSON compound | `{ $.level = "ERROR" && $.service = "checkout" }` |
| Space-delimited | `[ip, user, timestamp, request, status_code=5*, size]` |

**`defaultValue=0` is critical.** Without it the metric publishes **nothing** when no match occurs, so the alarm sits in `INSUFFICIENT_DATA` instead of `OK`, and `Sum` over a quiet period returns no data rather than zero.

### Subscription filters — logs become a stream

```bash
aws logs put-subscription-filter \
  --log-group-name /aws/ecs/checkout \
  --filter-name to-firehose \
  --filter-pattern '' \
  --destination-arn arn:aws:firehose:eu-west-1:111122223333:deliverystream/logs-to-s3 \
  --role-arn arn:aws:iam::111122223333:role/CWLtoFirehose
```

| Destination | Use |
|---|---|
| **Kinesis Data Streams** | Fan-out to multiple consumers, replay |
| **Kinesis Data Firehose** | → S3 / OpenSearch / Splunk / Datadog, with Parquet conversion |
| **Lambda** | Transform, route, alert in real time |
| **Cross-account destination** | Central logging account |

| Limit | Value |
|---|---|
| Subscription filters per log group | **5** |
| Account-level subscription filters | 1 per account |
| Throughput to Lambda destination | Subject to Lambda concurrency |

**Gotcha:** the records delivered by a subscription filter are **base64-encoded and gzip-compressed**, batched in a JSON envelope. Every consumer must decode and decompress before doing anything. Hand-written Lambda consumers that `json.loads(event['awslogs']['data'])` directly fail immediately.

The second-order bug — forgetting that one batch can contain events from **multiple log streams** — produces consumers that silently attribute all lines to the first stream they see.

```python
import base64, gzip, json

def handler(event, context):
    payload = base64.b64decode(event["awslogs"]["data"])
    data = json.loads(gzip.decompress(payload))
    # data["logGroup"], data["logStream"], data["logEvents"][]
    for e in data["logEvents"]:
        process(data["logGroup"], data["logStream"], e["timestamp"], e["message"])
```

---

## Embedded Metric Format (EMF)

EMF lets you emit a **structured log line** that CloudWatch automatically parses into metrics — no `PutMetricData` API call, no extra latency, no throttling.

```json
{
  "_aws": {
    "Timestamp": 1764412923000,
    "CloudWatchMetrics": [{
      "Namespace": "MyApp/Checkout",
      "Dimensions": [["Service"], ["Service", "Endpoint"]],
      "Metrics": [
        { "Name": "Latency",     "Unit": "Milliseconds" },
        { "Name": "ItemCount",   "Unit": "Count" }
      ]
    }]
  },
  "Service": "checkout",
  "Endpoint": "/v1/orders",
  "Latency": 142,
  "ItemCount": 3,
  "customerId": "CUST-1001",
  "orderId": "ORD-9001",
  "traceId": "1-6929a1b2-3c4d5e6f7a8b9c0d1e2f3a4b"
}
```

### Why this is the correct default for custom metrics

| | `PutMetricData` API | **EMF** |
|---|---|---|
| Network call in the request path | **Yes** — adds latency, can fail, can throttle | **No** — just a log line to stdout |
| Throttling | 500 TPS per account per region (default) | None |
| Cost model | $0.30/metric/month + API calls | Log ingestion + $0.30/metric/month |
| High-cardinality context | Impossible (becomes a billed metric) | **Yes** — extra fields are log-only, queryable in Logs Insights, **not billed as metrics** |
| Atomicity with the log line | Separate | Same record |
| Works in Lambda | Yes, but adds cold-start-sensitive SDK calls | Yes, `print()` is enough |

> **Key insight:** the `Dimensions` array is an array **of arrays** — each inner array is a separate dimension *set*, and each set produces its own metric. `[["Service"], ["Service","Endpoint"]]` creates 2 metric families, not 1.
>
> Crucially, **fields present in the JSON but not listed in `Dimensions` are stored as log fields only**: `customerId`, `orderId` and `traceId` above are fully queryable with Logs Insights and cost **nothing** as metrics. This is the clean separation of "aggregate signal" from "high-cardinality context" that pure metrics systems cannot express.

```python
from aws_embedded_metrics import metric_scope

@metric_scope
def handler(event, context, metrics):
    metrics.set_namespace("MyApp/Checkout")
    metrics.set_dimensions({"Service": "checkout", "Endpoint": "/v1/orders"})
    metrics.put_metric("Latency", 142, "Milliseconds")
    metrics.put_metric("ItemCount", 3, "Count")
    # High-cardinality — log-only, zero metric cost
    metrics.set_property("customerId", "CUST-1001")
    metrics.set_property("orderId", "ORD-9001")
    metrics.set_property("traceId", get_trace_id())
```

**Gotcha:** EMF does not exempt you from cardinality discipline. Anything you place in the `Dimensions` array is still a billed custom metric with all the same multiplication. The discipline is: **dimensions = bounded enumerations; everything else = plain properties.** The reason EMF helps is that it makes the cheap option (a log property) as easy to write as the expensive one, rather than requiring a second API.

---

## X-Ray: Segments, Sampling, Service Map

### Data model

```
Trace  (trace_id: 1-5759e988-bd862e3fe1be46a994272793)
  |                        ^^^^^^^^ epoch seconds, hex  ^^^^^^^^ 96-bit random
  +-- Segment    "api-gateway"              (one per service)
  |     +-- Subsegment  "lambda-invoke"     (remote call)
  +-- Segment    "checkout-lambda"
  |     +-- Subsegment  "DynamoDB.GetItem"  (AWS SDK, auto-instrumented)
  |     +-- Subsegment  "pricing-api"       (HTTP downstream)
  |     +-- Subsegment  "render"            (custom, in-process)
  +-- Segment    "pricing-service"
        +-- Subsegment  "RDS.query"
```

| Concept | Definition |
|---|---|
| **Segment** | One service's view of the request — timing, annotations, metadata, errors |
| **Subsegment** | A unit of work inside a segment (downstream call, in-process operation) |
| **Annotation** | Indexed key-value, **filterable**, max **50 per trace** |
| **Metadata** | Non-indexed, not filterable, arbitrary size |
| **Error / Fault / Throttle** | `error` = 4xx, `fault` = 5xx, `throttle` = 429 |

> **Key insight:** annotations are indexed and searchable; metadata is not. If you cannot filter by a value in the X-Ray console, it was put in metadata. Budget your 50 annotations deliberately — `customer_tier`, `feature_flag`, `region`, `deployment_version` are worth annotating; the full request body is metadata.

### Trace header

```
X-Amzn-Trace-Id: Root=1-5759e988-bd862e3fe1be46a994272793;Parent=53995c3f42cd8ad8;Sampled=1
```

| Field | Meaning |
|---|---|
| `Root` | Trace ID — `1-<8 hex epoch seconds>-<24 hex random>` |
| `Parent` | The caller's segment ID |
| `Sampled` | `0` / `1` / `?` (downstream decides) |

### Sampling rules

```bash
aws xray create-sampling-rule --sampling-rule '{
  "RuleName": "checkout-high-rate",
  "Priority": 100,
  "FixedRate": 0.10,
  "ReservoirSize": 5,
  "ServiceName": "checkout-api",
  "ServiceType": "*",
  "Host": "*",
  "HTTPMethod": "POST",
  "URLPath": "/v1/orders*",
  "ResourceARN": "*",
  "Version": 1
}'
```

| Field | Meaning |
|---|---|
| `ReservoirSize` | Trace this many requests **per second** unconditionally |
| `FixedRate` | Sample this fraction of requests **beyond** the reservoir |
| `Priority` | Lower number evaluated first |

The **default rule** is `ReservoirSize=1, FixedRate=0.05` — 1 request/second plus 5% of the rest.

```
At 1,000 req/s with the default rule:
  reservoir   = 1 req/s
  fixed rate  = 0.05 x 999 = ~50 req/s
  total       = ~51 traces/s  (5.1%)
```

**Sampling is decided once at the entry point and propagated** via the `Sampled` flag. A downstream service cannot sample itself in if the edge sampled out — which is why the reservoir exists: it guarantees a floor of traces even on a low-traffic service.

### Service map

The service map is derived from segment relationships. Each node shows request rate, average latency and error/fault/throttle percentage. It is the fastest way to answer "which hop got slow" without reading a single trace.

### Filter expressions

```
service("checkout-api") AND responsetime > 3
annotation.customer_tier = "enterprise" AND error = true
http.status = 502
service("pricing-svc") { fault = true }
duration > 5 AND annotation.deployment = "v2.14.0"
```

### Pricing

| Item | Price |
|---|---|
| Traces recorded | $5.00 per million |
| Traces retrieved / scanned | $0.50 per million |
| Trace retention | **30 days**, fixed |
| Insights | $1.00 per million traces analysed |

**Gotcha:** X-Ray's `ListTraceSummaries`/filter-expression search covers only the **last 6 hours** by default and a maximum of 30 days of retention — there is no long-term trace store. A latency regression noticed on Monday that began the previous month has **no trace data**.

If traces matter for post-hoc analysis, export them continuously (OTel collector → S3) rather than relying on X-Ray retention. Note too that `Sampled=0` traces are not merely unstored — the downstream services were never told to trace, so there is nothing to recover.

---

## AWS Distro for OpenTelemetry (ADOT)

ADOT is AWS's supported build of the OpenTelemetry Collector and SDKs, with AWS-specific exporters and resource detectors.

```
   Application (OTel SDK, W3C traceparent)
          |  OTLP (gRPC 4317 / HTTP 4318)
          v
   ADOT Collector  (sidecar / DaemonSet / EC2 agent / Lambda layer)
     receivers:  otlp, awsxray, prometheus, statsd
     processors: batch, resourcedetection, filter, attributes, tail_sampling
     exporters:  awsxray, awsemf, prometheusremotewrite, otlp
          |
    +-----+-----+--------------+------------------+
    v           v              v                  v
  X-Ray     CloudWatch     Amazon Managed     3rd party
            (via EMF)      Prometheus         (Datadog, …)
```

```yaml
receivers:
  otlp:
    protocols:
      grpc: { endpoint: 0.0.0.0:4317 }
      http: { endpoint: 0.0.0.0:4318 }

processors:
  batch: { timeout: 5s, send_batch_size: 512 }
  resourcedetection:
    detectors: [env, ecs, ec2, eks]
    timeout: 2s
  tail_sampling:
    decision_wait: 10s
    policies:
      - name: errors-always
        type: status_code
        status_code: { status_codes: [ERROR] }
      - name: slow-always
        type: latency
        latency: { threshold_ms: 1000 }
      - name: baseline
        type: probabilistic
        probabilistic: { sampling_percentage: 5 }

exporters:
  awsxray:
    region: eu-west-1
    indexed_attributes: [customer_tier, deployment_version]
  awsemf:
    namespace: MyApp/OTel
    log_group_name: /aws/otel/metrics
    dimension_rollup_option: NoDimensionRollup

service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [resourcedetection, tail_sampling, batch]
      exporters: [awsxray]
    metrics:
      receivers: [otlp, prometheus]
      processors: [resourcedetection, batch]
      exporters: [awsemf]
```

### Why ADOT over the native X-Ray SDK

| | X-Ray SDK | **ADOT / OTel** |
|---|---|---|
| Propagation format | `X-Amzn-Trace-Id` (AWS-proprietary) | **W3C `traceparent`** + X-Ray, both supported |
| Vendor lock-in | Total | None — swap the exporter |
| Sampling | Head-based only | Head **and tail-based** |
| Metrics + traces + logs | Traces only | All three signals |
| Instrumentation ecosystem | AWS-maintained, narrower | The OTel ecosystem |
| Status | Maintenance mode | **The recommended path** |

> **Key insight:** **tail-based sampling** is the single strongest operational reason to put a collector in the path. Head-based sampling decides at the entry point, before you know whether the request will be slow or fail — so you keep 5% of traces and 95% of your errors are untraced.
>
> Tail sampling buffers the complete trace for a few seconds and then keeps **100% of errors, 100% of slow requests, and 5% of the boring ones**. This inverts the economics of tracing: you pay for the traces that matter.

For protocol-level detail on context propagation and the W3C spec, see `09-observability/deep-dives/distributed-tracing-propagation.deep-dive.md`; for collector topology and deployment patterns, `09-observability/deep-dives/opentelemetry-architecture.deep-dive.md`.

**Gotcha:** tail sampling requires **all spans of a trace to reach the same collector instance**. A horizontally scaled collector tier behind a round-robin load balancer splits traces across instances, and each instance makes a sampling decision on a partial trace — producing broken, half-sampled traces that look like instrumentation bugs.

The fix is a two-tier collector: a stateless first tier that routes by trace ID (the `loadbalancing` exporter with `routing_key: traceID`) into a second tier where tail sampling runs.

---

## Worked Example: Diagnosing a Latency Regression

### The report

> "Checkout feels slow since this morning. No errors, nothing's down."

No alarm fired. Error rate is 0.02%, unchanged. This is the hardest class of incident because nothing is broken — it is merely worse.

### Architecture

```
Client -> CloudFront -> ALB -> ECS: checkout-api (Fargate, 12 tasks)
                                  |-- DynamoDB: AppTable
                                  |-- ECS: pricing-svc -> RDS Aurora PostgreSQL
                                  `-- ECS: inventory-svc -> DynamoDB
```

---

### Step 1 — Metrics: confirm it is real and bound the blast radius

```bash
aws cloudwatch get-metric-statistics \
  --namespace AWS/ApplicationELB --metric-name TargetResponseTime \
  --dimensions Name=LoadBalancer,Value=app/prod-alb/abc123 \
  --start-time 2026-11-28T00:00:00Z --end-time 2026-11-29T12:00:00Z \
  --period 3600 --extended-statistics p50 p90 p99 \
  --query 'Datapoints[*].{T:Timestamp,p50:ExtendedStatistics.p50,p90:ExtendedStatistics.p90,p99:ExtendedStatistics.p99}' \
  --output table | sort
```

```
------------------------------------------------------------
|                  GetMetricStatistics                     |
+----------------------+--------+--------+-----------------+
|          T           |  p50   |  p90   |      p99        |
+----------------------+--------+--------+-----------------+
|  2026-11-28T08:00:00Z|  0.082 |  0.210 |      0.455      |
|  2026-11-28T20:00:00Z|  0.079 |  0.205 |      0.441      |
|  2026-11-29T06:00:00Z|  0.081 |  0.208 |      0.449      |
|  2026-11-29T08:00:00Z|  0.084 |  0.390 |      2.980      |   <-- inflection
|  2026-11-29T09:00:00Z|  0.086 |  0.412 |      3.120      |
|  2026-11-29T11:00:00Z|  0.085 |  0.428 |      3.340      |
+----------------------+--------+--------+-----------------+
```

**Findings:**

| Observation | Inference |
|---|---|
| p50 flat at ~82 ms | The common path is untouched |
| p90 up 2× (208 → 428 ms) | A meaningful minority is affected |
| p99 up **7.4×** (449 ms → 3,340 ms) | A specific subset of requests is catastrophically slower |
| Onset between 06:00 and 08:00 | Correlate against the deploy log |

> **Key insight:** p50 unchanged + p99 exploded is the classic signature of a **conditional** path degrading — a cache miss branch, a specific customer segment, a particular query shape — not a global resource problem. A CPU exhaustion or memory pressure issue moves p50 too. This single observation eliminates "scale up the fleet" as the answer before anyone proposes it.

Rule out the obvious infrastructure causes:

```bash
aws cloudwatch get-metric-data --start-time 2026-11-29T05:00:00Z --end-time 2026-11-29T12:00:00Z \
  --metric-data-queries '[
   {"Id":"cpu","MetricStat":{"Metric":{"Namespace":"AWS/ECS","MetricName":"CPUUtilization",
     "Dimensions":[{"Name":"ServiceName","Value":"checkout-api"},{"Name":"ClusterName","Value":"prod"}]},
     "Period":300,"Stat":"Average"}},
   {"Id":"mem","MetricStat":{"Metric":{"Namespace":"AWS/ECS","MetricName":"MemoryUtilization",
     "Dimensions":[{"Name":"ServiceName","Value":"checkout-api"},{"Name":"ClusterName","Value":"prod"}]},
     "Period":300,"Stat":"Average"}},
   {"Id":"req","MetricStat":{"Metric":{"Namespace":"AWS/ApplicationELB","MetricName":"RequestCount",
     "Dimensions":[{"Name":"LoadBalancer","Value":"app/prod-alb/abc123"}]},"Period":300,"Stat":"Sum"}}]'
```

| Metric | Before | After | Verdict |
|---|---|---|---|
| ECS CPU | 34% | 36% | **Not resource-bound** |
| ECS Memory | 51% | 52% | Not memory |
| RequestCount | 1,180/min | 1,205/min | **Not a traffic increase** |
| ALB `TargetConnectionErrorCount` | 0 | 0 | Not connectivity |

The service is doing the same volume of work with the same resources, 7× slower at the tail. Something changed in *what* it does.

---

### Step 2 — Traces: find the hop

X-Ray service map for 08:00–12:00, filtered to slow traces:

```
responsetime > 2
```

```
          [client]
             |
      [ALB]  avg 3.21s   100 traces
             |
   [checkout-api]  avg 3.18s   100 traces
        |        |          |
   [DynamoDB] [pricing-svc] [inventory-svc]
    avg 8ms    avg 3.02s      avg 11ms
                  |
             [Aurora PG]
              avg 2.98s      <-- 93% of total latency
```

```bash
aws xray get-trace-summaries \
  --start-time 2026-11-29T10:00:00Z --end-time 2026-11-29T11:00:00Z \
  --filter-expression 'service("pricing-svc") AND responsetime > 2' \
  --query 'TraceSummaries[0:5].{Id:Id,Dur:Duration,Http:Http.HttpURL}' --output table

aws xray batch-get-traces --trace-ids 1-6929a1b2-3c4d5e6f7a8b9c0d1e2f3a4b \
  --query 'Traces[0].Segments[].Document' --output text | jq -r '.name, .start_time, .end_time'
```

Segment breakdown of one slow trace:

```
checkout-api                   0.000s -> 3.184s   (3184 ms total)
 |- DynamoDB.GetItem           0.004s -> 0.011s   (   7 ms)
 |- pricing-svc HTTP POST      0.012s -> 3.040s   ( 3028 ms)  <-- here
 |   `- (remote segment)
 |      pricing-svc            0.015s -> 3.036s
 |       |- RDS.query          0.019s -> 3.001s   ( 2982 ms)  <-- and here
 |       `- serialize          3.002s -> 3.034s   (  32 ms)
 `- inventory-svc HTTP GET     3.045s -> 3.056s   (  11 ms)
```

**One subsegment accounts for 94% of the request.** `RDS.query` inside `pricing-svc`.

Comparing a *fast* trace from the same window shows `RDS.query` at 14 ms. Same endpoint, same service, 213× difference — so it is not "the database is slow", it is "**some** queries are slow".

---

### Step 3 — Logs: find which queries, and why

```bash
aws logs start-query --log-group-names /aws/ecs/pricing-svc \
  --start-time $(date -d '2026-11-29 05:00' +%s) --end-time $(date -d '2026-11-29 12:00' +%s) \
  --query-string '
    fields @timestamp, query_name, duration_ms, rows_returned, customer_tier, product_count
    | filter ispresent(duration_ms) and query_name = "bulk_price_lookup"
    | stats count() as n,
            pct(duration_ms,50) as p50,
            pct(duration_ms,99) as p99,
            avg(product_count) as avgProducts
      by bin(30m)
    | sort @timestamp asc'
```

```
@timestamp            n      p50     p99      avgProducts
2026-11-29 05:30   1,420   13.2    41.8        6.1
2026-11-29 06:00   1,388   13.8    43.0        6.0
2026-11-29 06:30   1,402   14.1    44.2        6.2
2026-11-29 07:00   1,395   12.9    40.1        6.0
2026-11-29 07:30   1,411   15.0   118.0       11.4     <-- avgProducts rising
2026-11-29 08:00   1,433   18.2  2,940.0      38.7     <-- and p99 explodes
2026-11-29 08:30   1,409   19.1  3,010.0      41.2
2026-11-29 11:30   1,427   19.8  3,180.0      44.0
```

Request **count** is flat. `product_count` per request went from ~6 to ~44.

Now split by the dimension that explains it:

```sql
fields @timestamp, duration_ms, product_count, customer_tier, feature_flags
| filter query_name = "bulk_price_lookup" and @timestamp > 1764403200000
| stats count() as n, pct(duration_ms,99) as p99, avg(product_count) as avgProducts
  by customer_tier, feature_flags
| sort p99 desc
```

```
customer_tier   feature_flags                     n       p99      avgProducts
enterprise      ["bundle_pricing_v2"]           412    3,340.0         61.8
enterprise      []                            1,180       44.1          6.3
standard        ["bundle_pricing_v2"]           ...        ...           ...
standard        []                           18,402       39.8          5.9
```

**Only enterprise customers with the `bundle_pricing_v2` flag are affected.** 412 requests per 30 minutes out of ~20,000 — **2%**. Exactly the shape that leaves p50 untouched and destroys p99.

Confirm the flag's rollout time:

```sql
fields @timestamp, @message
| filter @message like /feature_flag_change/ and @message like /bundle_pricing_v2/
| sort @timestamp asc
| limit 5
```

```
2026-11-29T07:14:02Z  {"event":"feature_flag_change","flag":"bundle_pricing_v2",
                       "from":"off","to":"enterprise","actor":"deploy-pipeline",
                       "release":"pricing-svc@v2.14.0"}
```

**07:14** — matching the 07:30 bucket where `avgProducts` first rose.

Now the query itself:

```sql
fields @timestamp, query_name, duration_ms, sql_plan_hash, rows_examined, rows_returned
| filter query_name = "bulk_price_lookup" and duration_ms > 2000
| stats count() as n, avg(rows_examined) as examined, avg(rows_returned) as returned
  by sql_plan_hash
```

```
sql_plan_hash   n     examined      returned
a3f91c          398   4,820,114        61.8
7b20de            2      18,402         6.0
```

**4.8 million rows examined to return 62.** A sequential scan.

```sql
-- From the application's SQL log
SELECT p.sku, p.base_price, b.bundle_discount
FROM   prices p
LEFT JOIN bundle_rules b ON b.sku = ANY(p.bundle_skus)
WHERE  p.tenant_id = $1 AND p.sku = ANY($2);
```

`bundle_rules` has 180,000 rows and no index usable for `b.sku = ANY(p.bundle_skus)`. For 6 SKUs the planner's nested loop was tolerable; for 62 SKUs it degenerates. The feature flag changed the *shape* of the input, and the query plan tipped.

---

### Step 4 — The complete causal chain

| Layer | Signal | Conclusion |
|---|---|---|
| **Metrics** | p50 flat, p99 ×7.4, CPU/memory/traffic flat | Conditional path, not resource exhaustion. Onset 07:00–08:00. |
| **Service map** | `pricing-svc` → Aurora = 93% of latency | Blame is one hop deep, not in checkout-api |
| **Traces** | `RDS.query` subsegment = 2,982 ms vs 14 ms on fast traces | A subset of queries, not all |
| **Logs (aggregate)** | `product_count` 6 → 44 at 07:30 | Input size changed, request rate did not |
| **Logs (dimensional)** | Only `enterprise` + `bundle_pricing_v2` | 2% of traffic — explains the p50/p99 divergence exactly |
| **Logs (flag audit)** | Flag enabled 07:14 by `pricing-svc@v2.14.0` | Root cause identified with a timestamp and an actor |
| **Logs (query plan)** | `rows_examined` 4.8M for 62 returned | Missing index; plan tipped at higher input cardinality |

**Total elapsed: ~18 minutes.** Each layer narrowed the search space by roughly an order of magnitude.

---

### Step 5 — Remediation

| Horizon | Action |
|---|---|
| **Immediate** | Disable `bundle_pricing_v2`. p99 returns to ~450 ms within one deploy cycle. |
| **Short term** | `CREATE INDEX CONCURRENTLY idx_bundle_rules_sku ON bundle_rules USING GIN (sku);` — validate with `EXPLAIN (ANALYZE, BUFFERS)` before re-enabling. See `12-databases-storage/deep-dives/query-optimization-and-explain-plans.deep-dive.md`. |
| **Short term** | Re-enable the flag for 1% of enterprise traffic, watch p99 per flag combination. |
| **Structural** | Alarm on **p99 per endpoint**, not average per load balancer. The existing alarm was on `Average TargetResponseTime > 1s` and would never have fired. |
| **Structural** | **Tail-based sampling** via ADOT. Head-based sampling at 5% captured these traces only by luck — 412 slow requests per 30 min × 5% = ~20 traces. Tail sampling keeps all of them. |
| **Structural** | Emit `customer_tier`, `feature_flags` and `product_count` as **X-Ray annotations**, so `annotation.feature_flag = "bundle_pricing_v2" AND responsetime > 2` becomes a one-line query instead of a Logs Insights investigation. |
| **Process** | Feature flag changes must appear on the same dashboard as latency. The flag change and the regression were 16 minutes apart and nobody connected them for 40 minutes. |

---

### What each tool was and was not good for

| Tool | Answered | Could not answer |
|---|---|---|
| **CloudWatch metrics** | "Is it real? When did it start? How bad?" | "Where?" |
| **X-Ray service map** | "Which service and which hop?" | "Which requests?" |
| **X-Ray trace detail** | "Which operation inside that hop?" | "Why only some?" |
| **Logs Insights (aggregate)** | "What changed about the input?" | — |
| **Logs Insights (dimensional)** | "Which 2% of requests, and what distinguishes them?" | — |
| **Logs Insights (audit)** | "Who changed what, when?" | — |

> **Key insight:** the metrics→traces→logs order is not a convention, it is a **cost and cardinality gradient**. Metrics are cheap to query and low-cardinality, so they bound the problem in time and magnitude. Traces are medium-cost and show topology, so they localise it to a component.
>
> Logs are expensive per query and arbitrarily high-cardinality, so they explain it — and only once you know which log group and which 30-minute window to scan. Running this sequence backwards means scanning terabytes of logs looking for something you cannot yet describe.

**Gotcha:** this entire investigation depended on the application emitting **structured logs with the right fields** — `duration_ms`, `product_count`, `customer_tier`, `feature_flags`, `rows_examined`, `sql_plan_hash`. None of that is automatic.

With plain-text logs the dimensional breakdown in Step 3 is impossible, and the investigation stalls after the trace points at Aurora with no way to distinguish the 2% from the 98%. Structured logging is not a nice-to-have; it is the difference between an 18-minute diagnosis and a two-day one.

---

## Operational Reference

```bash
# --- Metrics ---
aws cloudwatch list-metrics --namespace MyApp/Checkout
aws cloudwatch put-metric-data --namespace MyApp/Checkout \
  --metric-data 'MetricName=Latency,Value=142,Unit=Milliseconds,StorageResolution=1,Dimensions=[{Name=Service,Value=checkout}]'
aws cloudwatch get-metric-data --metric-data-queries file://q.json \
  --start-time 2026-11-29T10:00:00Z --end-time 2026-11-29T12:00:00Z

# --- Alarms ---
aws cloudwatch describe-alarms --state-value ALARM --output table
aws cloudwatch describe-alarm-history --alarm-name checkout-5xx-rate --max-records 20
aws cloudwatch set-alarm-state --alarm-name checkout-5xx-rate --state-value ALARM \
  --state-reason "game day test"          # test the notification path end to end
# Audit: alarms that ignore the silent-failure case
aws cloudwatch describe-alarms \
  --query 'MetricAlarms[?length(InsufficientDataActions)==`0`].AlarmName' --output text

# --- Logs ---
aws logs tail /aws/ecs/checkout --follow --since 10m --format short
aws logs start-query --log-group-names /aws/ecs/checkout \
  --start-time $(date -d '1 hour ago' +%s) --end-time $(date +%s) \
  --query-string 'fields @timestamp,@message | filter @message like /ERROR/ | limit 50'
aws logs get-query-results --query-id <id>
aws logs put-retention-policy --log-group-name /aws/ecs/checkout --retention-in-days 30
aws logs describe-log-groups --query 'logGroups[?retentionInDays==null].logGroupName'

# --- X-Ray ---
aws xray get-service-graph --start-time 2026-11-29T10:00:00Z --end-time 2026-11-29T12:00:00Z
aws xray get-trace-summaries --start-time ... --end-time ... \
  --filter-expression 'service("pricing-svc") AND responsetime > 2'
aws xray batch-get-traces --trace-ids 1-6929a1b2-3c4d5e6f7a8b9c0d1e2f3a4b
aws xray get-sampling-rules
aws xray get-insight-summaries --start-time ... --end-time ... --states ACTIVE
```

### Numbers worth memorising

| Item | Value |
|---|---|
| Custom metric | $0.30/month (first 10k) |
| Standard alarm / high-res alarm / composite | $0.10 / $0.30 / $0.50 per month |
| Log ingestion (Standard / IA) | $0.57 / $0.285 per GB |
| Log storage | $0.03 per GB-month |
| Logs Insights | $0.0057 per GB scanned |
| X-Ray traces recorded / retrieved | $5.00 / $0.50 per million |
| Metric retention tiers | 1s→3h, 1m→15d, 5m→63d, 1h→15mo |
| Metric data never deleted until | 15 months of no data |
| Default log retention | **Never expire** |
| `PutMetricData` throttle | 500 TPS/account/region (default) |
| Dimensions per metric | 30 max |
| X-Ray annotations per trace | 50 |
| X-Ray trace retention | 30 days |
| X-Ray default sampling | 1 req/s reservoir + 5% |
| Subscription filters per log group | 5 |
| Logs Insights result cap / timeout | 10,000 / 15 min |
| Alarms per account | 5,000 (soft) |

**Gotcha:** CloudWatch metrics are **regional and account-scoped**. A multi-region, multi-account estate has no single pane of glass by default — a dashboard in the tooling account showing production metrics requires either **cross-account observability** (CloudWatch's observability-access-manager links, the modern answer) or metric streams into a central store.

Teams routinely discover this after building 40 dashboards in the wrong account. Set up the monitoring-account link as part of the landing zone, not as a retrofit; see `03-cloud-aws/deep-dives/multi-account-landing-zone-design.deep-dive.md`.
