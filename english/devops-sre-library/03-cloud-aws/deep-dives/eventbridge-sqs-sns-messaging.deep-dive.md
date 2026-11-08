# Deep Dive: EventBridge, SQS & SNS — AWS Messaging Internals

> **Scope:** the AWS-managed messaging triad and how to choose between them. Log-style streaming
> (Kinesis, Kafka, MSK), partition/ordering theory and schema evolution live in
> `13-messaging-streaming` — in particular
> `13-messaging-streaming/deep-dives/kinesis-vs-kafka-architecture.deep-dive.md` and
> `13-messaging-streaming/deep-dives/fifo-ordering-and-partitioning-strategies.deep-dive.md`.
> This file is about the queue/topic/bus layer and its durability semantics.

---

## Table of Contents

- [The Decision Table](#the-decision-table)
- [SQS: Standard vs FIFO](#sqs-standard-vs-fifo)
- [Visibility Timeout: The Mechanics and the Trap](#visibility-timeout-the-mechanics-and-the-trap)
- [Polling, Batching and Throughput](#polling-batching-and-throughput)
- [DLQ and Redrive](#dlq-and-redrive)
- [SNS: Fanout and Durability](#sns-fanout-and-durability)
- [EventBridge: Buses, Patterns, Archive, Scheduler](#eventbridge-buses-patterns-archive-scheduler)
- [Worked Example: The Order Pipeline That Loses Events](#worked-example-the-order-pipeline-that-loses-events)
- [Operational Reference](#operational-reference)

---

## The Decision Table

| | **SQS** | **SNS** | **EventBridge** |
|---|---|---|---|
| Model | Queue, point-to-point, pull | Topic, pub-sub, push | Event bus, pub-sub, push, content-routed |
| Consumers per message | Exactly one (per queue) | All subscribers | All matching rules |
| Delivery trigger | Consumer **polls** | SNS **pushes** | EventBridge **pushes** |
| Durability if consumer is down | Message waits up to **14 days** | Retried per delivery policy, then dropped or DLQ'd | Retried **24h**, then dropped or DLQ'd |
| Routing logic | None (queue identity *is* the routing) | Subscription filter policies (attribute- or body-based) | Rich JSON **event patterns** over the whole event |
| Ordering | FIFO queues only, per message-group | FIFO topics only | **None** |
| Max message size | 1 MiB (2 GB via Extended Client + S3) | 256 KiB default, up to 1 MiB | 1 MB |
| Throughput | Standard: ~unlimited; FIFO: 300 msg/s (3000 batched), 70k/s with high-throughput mode | ~unlimited (standard) | 10,000 PutEvents/s default (region-dependent, raisable) |
| Replay | No (DLQ redrive only) | No | **Yes** — archive + replay |
| Schema tooling | None | None | **Schema registry** + discovery + code bindings |
| Third-party / SaaS sources | No | No | **Yes** (partner event sources: Datadog, PagerDuty, Zendesk, Shopify…) |
| AWS service events | No | Some services publish | **Yes** — every CloudTrail-visible API call, plus native service events |
| Scheduling | Delay queues (≤15 min), per-message delay | No | **EventBridge Scheduler** — cron/rate/one-time, 1-min granularity, timezone-aware |
| Latency (typical) | Low ms (short poll) | Low ms | ~0.5s p50, can be seconds p99 |
| Pricing shape | $0.40 / M requests (standard) | $0.50 / M publishes + per-delivery | $1.00 / M events published (AWS-source events free) |

### Choosing in one sentence each

- **SQS** — "a worker must do this exactly once, and I need a buffer that absorbs the consumer being down or slow."
- **SNS** — "N independent parties need to be told, and I own all of them."
- **EventBridge** — "something happened; whoever cares can subscribe, including teams and SaaS tools I don't control, and I want to route by content without the producer knowing the consumers."

> **Key insight:** the real axis is not "queue vs topic" but **who owns the coupling**. SQS couples producer→queue→one consumer. SNS couples producer→topic, with the producer's topic ARN being the contract. EventBridge inverts it entirely: the producer emits a *fact* onto a bus and consumers declare interest via patterns — the producer has no list of consumers anywhere in its code or IaC.

**Gotcha:** the three are routinely used *together*, not instead of each other. The production-grade pattern is almost always `producer → EventBridge or SNS (fanout) → SQS per consumer (durability buffer) → compute`. Treating the decision as exclusive is the most common design error in this space.

---

## SQS: Standard vs FIFO

| | Standard | FIFO (`.fifo` suffix required) |
|---|---|---|
| Ordering | **Best-effort**, not guaranteed | Strict, **per message group ID** |
| Delivery | **At-least-once** (duplicates possible) | Exactly-once *processing* within the dedup window |
| Throughput | Nearly unlimited | 300 msg/s (3,000 with batches of 10); **high-throughput mode**: 70,000 msg/s per queue (region-dependent), 9,000 per message group |
| Dedup | None | `MessageDeduplicationId` (explicit) or content hash, **5-minute** window |
| Parallelism | Unlimited consumers | Bounded by number of distinct message group IDs |
| Delay queue | Yes | Yes, but **per-queue only** — no per-message delay |
| Price | $0.40/M | $0.50/M |

### Message group ID is the parallelism knob

```
MessageGroupId = "customer#1001"  -->  [m1, m2, m3]  strictly ordered, one in flight at a time
MessageGroupId = "customer#1002"  -->  [m4, m5]      strictly ordered, processed in PARALLEL with 1001
MessageGroupId = "ALL"            -->  [everything]  strictly ordered, EFFECTIVELY SINGLE-THREADED
```

> **Key insight:** a FIFO queue is not "a slow queue". It is **N independent ordered queues** multiplexed over one resource, where N is the cardinality of your message group IDs. Choosing `MessageGroupId = order_id` gives massive parallelism with per-order ordering; choosing a constant gives you a single-threaded system.
>
> This is the same partition-key reasoning as Kafka — see `13-messaging-streaming/deep-dives/fifo-ordering-and-partitioning-strategies.deep-dive.md`.

### Deduplication, precisely

```bash
aws sqs send-message \
  --queue-url https://sqs.eu-west-1.amazonaws.com/111122223333/orders.fifo \
  --message-body '{"orderId":"ORD-9001","action":"charge"}' \
  --message-group-id "ORD-9001" \
  --message-deduplication-id "ORD-9001-charge-attempt-1"
```

- If the same `MessageDeduplicationId` is sent again within **5 minutes**, SQS accepts the call, returns success, and **silently discards** the message.
- With `ContentBasedDeduplication=true`, the dedup ID is the SHA-256 of the body — meaning two *legitimately identical* bodies 4 minutes apart are collapsed into one.

**Gotcha:** the 5-minute dedup window is **not configurable**. A retry storm lasting 6 minutes will deliver duplicates despite FIFO. "Exactly-once" in SQS FIFO is exactly-once *within a 5-minute window*, nothing more. Durable idempotency still belongs in your consumer — see `15-architecture-patterns/deep-dives/idempotency-keys-and-exactly-once-apis.deep-dive.md`.

### Why standard SQS duplicates at all

SQS stores each message redundantly across multiple hosts. A `ReceiveMessage` call samples a subset of hosts. If one host is unreachable when a `DeleteMessage` lands, the message can reappear. This is not a bug to tune away; it is the price of the availability model.

**Gotcha:** every SQS consumer must be idempotent, full stop. The number of production incidents caused by "we assumed at-most-once" (duplicate charges, duplicate emails, duplicate inventory decrements) vastly exceeds the number caused by message loss.

---

## Visibility Timeout: The Mechanics and the Trap

When a consumer receives a message, SQS does **not** remove it. It hides it for `VisibilityTimeout` seconds. Only an explicit `DeleteMessage` removes it.

```
t=0    ReceiveMessage -> consumer A gets msg, receipt handle R1
       msg becomes INVISIBLE for VisibilityTimeout (default 30s)
t=30   if no DeleteMessage arrived -> msg becomes VISIBLE again
t=30   consumer B receives the SAME msg, receipt handle R2
       -> msg is now being processed TWICE concurrently
t=55   consumer A finishes, calls DeleteMessage(R1) -> succeeds, msg gone
t=80   consumer B finishes, calls DeleteMessage(R2) -> ReceiptHandleIsInvalid
       (B's side effects already happened)
```

| Parameter | Default | Max |
|---|---|---|
| `VisibilityTimeout` | 30s | 12 hours |
| `MessageRetentionPeriod` | 4 days | 14 days |
| `ReceiveMessageWaitTimeSeconds` (long poll) | 0 (short poll) | 20s |
| `DelaySeconds` | 0 | 900s (15 min) |
| `maxReceiveCount` (redrive) | — | 1,000 |
| In-flight messages (standard) | — | 120,000 |
| In-flight messages (FIFO) | — | 120,000 |

> **Key insight:** the duplicate-processing trap is the single most common SQS bug. It is **not** signalled by an error in the happy path — consumer A succeeds normally. You discover it later as duplicate rows, duplicate emails, or doubled counters. The symptom in metrics is `ApproximateNumberOfMessagesVisible` refusing to drain while workers report success.

### Detecting it

```bash
# ApproximateReceiveCount > 1 on messages that are succeeding = you have this bug
aws sqs receive-message --queue-url $Q \
  --attribute-names ApproximateReceiveCount ApproximateFirstReceiveTimestamp \
  --max-number-of-messages 10
```

CloudWatch: `ApproximateAgeOfOldestMessage` climbing while `NumberOfMessagesDeleted` is healthy and non-zero is the fingerprint.

### The three fixes, in order of preference

**1. Heartbeat — extend visibility while still working.** The correct fix for genuinely variable-duration work.

```python
import boto3, threading
sqs = boto3.client("sqs")

def heartbeat(queue_url, receipt_handle, stop_event, extend_to=60, every=20):
    while not stop_event.wait(every):
        sqs.change_message_visibility(
            QueueUrl=queue_url,
            ReceiptHandle=receipt_handle,
            VisibilityTimeout=extend_to,   # a NEW window starting now, not an addition
        )

def handle(queue_url, msg):
    stop = threading.Event()
    t = threading.Thread(target=heartbeat, args=(queue_url, msg["ReceiptHandle"], stop))
    t.start()
    try:
        do_slow_work(msg["Body"])
        sqs.delete_message(QueueUrl=queue_url, ReceiptHandle=msg["ReceiptHandle"])
    finally:
        stop.set(); t.join()
```

**2. Set the visibility timeout above the p99.9 processing time.** Simple, but a long timeout also means a *crashed* worker's message is stuck invisible for that long — you are trading duplicate risk for recovery latency.

**3. Make the consumer idempotent.** Mandatory regardless; the other two only reduce frequency.

### Lambda event-source mapping specifics

| Rule | Detail |
|---|---|
| Visibility timeout vs function timeout | Queue visibility timeout must be **≥ 6× the function timeout** (AWS's own recommendation, and the console enforces ≥ function timeout) |
| Deletion | Lambda deletes messages **only if the whole batch handler returns successfully** |
| Partial failures | Without `ReportBatchItemFailures`, **one bad message re-delivers the entire batch of 10** |

```yaml
# Partial batch failure — avoids reprocessing the 9 good messages
FunctionResponseTypes:
  - ReportBatchItemFailures
```

```python
def handler(event, context):
    failures = []
    for record in event["Records"]:
        try:
            process(record)
        except Exception:
            failures.append({"itemIdentifier": record["messageId"]})
    return {"batchItemFailures": failures}
```

**Gotcha:** without `ReportBatchItemFailures`, a single poison message in a batch of 10 causes all 10 to be redelivered, all 10 to be reprocessed (9 of them redundantly), and all 10 to increment `ApproximateReceiveCount` — so the 9 healthy messages reach `maxReceiveCount` and land in the DLQ alongside the real failure. A DLQ full of perfectly valid messages is the signature of this misconfiguration.

---

## Polling, Batching and Throughput

| | Short polling (`WaitTimeSeconds=0`) | Long polling (`WaitTimeSeconds=1..20`) |
|---|---|---|
| Behaviour | Samples a subset of hosts, returns immediately — possibly empty even when messages exist | Waits up to N seconds for a message to arrive; queries all hosts |
| Empty receives | Frequent → billed requests for nothing | Rare |
| Latency on an empty queue | Instant empty response, then your loop sleeps | Returns as soon as a message lands |
| Cost | Can be **10–100× higher** on idle queues | Minimal |

```bash
aws sqs set-queue-attributes --queue-url $Q \
  --attributes ReceiveMessageWaitTimeSeconds=20
```

**Gotcha:** short polling is the **default** (`ReceiveMessageWaitTimeSeconds=0`). An idle queue polled in a tight loop by 20 workers generates ~millions of billed empty receives per day. This is one of the most common "why is SQS on my cost report at all" findings — see `20-finops-cost-optimization`.

---

## DLQ and Redrive

A dead-letter queue is an ordinary SQS queue named in the source queue's **redrive policy**. Messages move there after `maxReceiveCount` receive attempts.

```json
{
  "deadLetterTargetArn": "arn:aws:sqs:eu-west-1:111122223333:orders-dlq",
  "maxReceiveCount": 5
}
```

```bash
aws sqs set-queue-attributes --queue-url $ORDERS_Q --attributes '{
  "RedrivePolicy": "{\"deadLetterTargetArn\":\"arn:aws:sqs:eu-west-1:111122223333:orders-dlq\",\"maxReceiveCount\":\"5\"}"
}'

# Redrive back to source (native since Nov 2021 — no custom script needed)
aws sqs start-message-move-task \
  --source-arn arn:aws:sqs:eu-west-1:111122223333:orders-dlq \
  --max-number-of-messages-per-second 50

aws sqs list-message-move-tasks --source-arn arn:aws:sqs:eu-west-1:111122223333:orders-dlq
```

### Rules that bite

- A FIFO queue's DLQ **must also be FIFO**; a standard queue's DLQ must be standard.
- On standard queues the DLQ's `MessageRetentionPeriod` is counted from the **original enqueue time**, not from arrival in the DLQ (FIFO queues reset the timestamp on the move). A standard-queue message that spent 3 days failing in a 4-day-retention source queue has **1 day** left in the DLQ, not 4.
- Set the DLQ retention to the maximum **14 days** always. It costs nothing and it is the difference between investigating a failure and guessing at it.

> **Key insight:** `ApproximateNumberOfMessagesVisible` on the DLQ should alarm at **> 0**, not at some threshold. A DLQ is a binary signal: either your system is handling everything, or a human needs to look. Threshold-based DLQ alarms exist because teams got tired of the noise, which means they turned off the one unambiguous correctness signal they had.

**Gotcha:** a DLQ with `maxReceiveCount=1` converts every transient failure (a 500ms database blip) into a dead letter. A `maxReceiveCount` of 3–5, combined with a visibility timeout long enough to give real backoff between attempts, is the usual balance. Note that SQS gives you **no exponential backoff** between redeliveries — the interval is exactly the visibility timeout, every time.

---

## SNS: Fanout and Durability

### Subscription protocols

| Protocol | Durable? | Retry policy |
|---|---|---|
| **SQS** | **Yes** — message persists in the queue | SNS retries into SQS; SQS itself then holds it up to 14 days |
| **Lambda** | **No** — in-memory delivery attempt | Async Lambda: 2 retries over ~3 min, then the Lambda's own async DLQ / on-failure destination |
| **HTTP/S** | No | 3 retries by default; a custom policy allows up to 100, within 3,600 s in total |
| **Email / Email-JSON** | No | Best effort |
| **SMS** | No | Best effort |
| **Kinesis Data Firehose** | Buffered | Firehose handles its own delivery |
| **Mobile push** | No | Best effort |

### Standard vs FIFO topics

| | Standard topic | FIFO topic |
|---|---|---|
| Ordering | Best effort | Per message group |
| Dedup | No | 5-min window |
| Allowed subscribers | All protocols | **SQS queues only**: FIFO keeps order and dedup; standard is allowed without them |
| Throughput | Nearly unlimited | 300 msg/s (3,000 batched) |

### Filter policies

```json
{
  "eventType":   ["order.created", "order.updated"],
  "totalAmount": [{ "numeric": [">=", 1000] }],
  "region":      [{ "anything-but": ["test-region"] }]
}
```

By default a filter policy inspects **message attributes**. Set `FilterPolicyScope=MessageBody` to filter on the payload itself:

```bash
aws sns set-subscription-attributes --subscription-arn $SUB \
  --attribute-name FilterPolicyScope --attribute-value MessageBody
```

### The canonical durable fanout: SNS → SQS

```
                        +--> SQS: inventory-q   --> inventory worker
PutEvents / Publish     |
  producer --> SNS -----+--> SQS: billing-q     --> billing worker
                        |
                        +--> SQS: analytics-q   --> firehose
                        |
                        +--> SQS: email-q       --> email worker
```

Each subscriber gets its **own buffer**. One consumer being down, slow, or redeploying has zero effect on the others and loses nothing.

Required: the queue's resource policy must allow SNS to send to it, scoped by source ARN.

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Service": "sns.amazonaws.com" },
    "Action": "sqs:SendMessage",
    "Resource": "arn:aws:sqs:eu-west-1:111122223333:billing-q",
    "Condition": { "ArnEquals": { "aws:SourceArn": "arn:aws:sns:eu-west-1:111122223333:order-events" } }
  }]
}
```

Enable **raw message delivery** or every consumer has to unwrap the SNS envelope:

```bash
aws sns set-subscription-attributes --subscription-arn $SUB \
  --attribute-name RawMessageDelivery --attribute-value true
```

**Gotcha:** SNS → Lambda looks simpler and is one fewer resource, which is exactly why it keeps getting chosen. It gives you ~3 minutes of retry and then the event is gone. Any downstream outage longer than 3 minutes is **silent, unrecoverable data loss** — there is nothing to replay from. The worked example below traces this precisely.

---

## EventBridge: Buses, Patterns, Archive, Scheduler

### Bus types

| Bus | Receives |
|---|---|
| `default` | All AWS service events in the account, plus your `PutEvents` calls |
| Custom bus | Only what you `PutEvents` to it, or cross-account/org forwarding |
| Partner event bus | SaaS partner events (Datadog, PagerDuty, Shopify, Auth0, …) |

### Event structure

```json
{
  "version": "0",
  "id": "7bf73129-1428-4cd3-a780-95db273d1602",
  "detail-type": "order.created",
  "source": "com.example.orders",
  "account": "111122223333",
  "time": "2026-11-29T09:14:03Z",
  "region": "eu-west-1",
  "resources": ["arn:aws:dynamodb:eu-west-1:111122223333:table/Orders"],
  "detail": {
    "orderId": "ORD-9001",
    "customerId": "CUST-1001",
    "totalAmount": 1499.00,
    "currency": "EUR",
    "items": [{ "sku": "SKU-7", "qty": 2 }]
  }
}
```

Only `detail-type`, `source` and `detail` are yours. The rest is set by EventBridge.

### Event patterns

Patterns match on **structure**, not on a query language. A field named in the pattern must exist and match; fields not named are ignored.

```json
{
  "source": ["com.example.orders"],
  "detail-type": ["order.created"],
  "detail": {
    "totalAmount": [{ "numeric": [">", 1000] }],
    "currency": ["EUR", "GBP"],
    "customerId": [{ "prefix": "CUST-" }],
    "items": { "sku": [{ "anything-but": { "prefix": "TEST-" } }] },
    "promoCode": [{ "exists": false }]
  }
}
```

| Matcher | Example |
|---|---|
| Exact | `["order.created"]` |
| `prefix` / `suffix` | `[{"prefix": "CUST-"}]` |
| `anything-but` | `[{"anything-but": ["test"]}]` |
| `numeric` | `[{"numeric": [">=", 100, "<", 1000]}]` |
| `exists` | `[{"exists": false}]` |
| `cidr` | `[{"cidr": "10.0.0.0/8"}]` |
| `equals-ignore-case` | `[{"equals-ignore-case": "EUR"}]` |
| `wildcard` | `[{"wildcard": "ORD-*-EU"}]` |
| `$or` | top-level alternation across fields |

```bash
# Test a pattern against a sample event WITHOUT deploying the rule
aws events test-event-pattern \
  --event-pattern file://pattern.json \
  --event file://sample-event.json
```

### Targets, retries and DLQ

- Up to **5 targets per rule**.
- Default retry: **24 hours / 185 attempts** with exponential backoff.
- Per-target DLQ (an SQS queue) catches what exhausts retries.
- **Input transformers** reshape the event before it reaches the target.

```json
{
  "Rule": "high-value-orders",
  "Targets": [{
    "Id": "fraud-review-queue",
    "Arn": "arn:aws:sqs:eu-west-1:111122223333:fraud-review",
    "DeadLetterConfig": { "Arn": "arn:aws:sqs:eu-west-1:111122223333:eb-dlq" },
    "RetryPolicy": { "MaximumRetryAttempts": 20, "MaximumEventAgeInSeconds": 3600 },
    "InputTransformer": {
      "InputPathsMap": { "oid": "$.detail.orderId", "amt": "$.detail.totalAmount" },
      "InputTemplate": "{\"order\":\"<oid>\",\"amount\":<amt>,\"reason\":\"high-value\"}"
    }
  }]
}
```

### Archive and replay — the capability neither SQS nor SNS has

```bash
aws events create-archive \
  --archive-name orders-archive \
  --event-source-arn arn:aws:events:eu-west-1:111122223333:event-bus/orders \
  --retention-days 90 \
  --event-pattern '{"source":["com.example.orders"]}'

aws events start-replay \
  --replay-name backfill-analytics-20261129 \
  --event-source-arn arn:aws:events:eu-west-1:111122223333:archive/orders-archive \
  --event-start-time 2026-11-20T00:00:00Z \
  --event-end-time 2026-11-21T00:00:00Z \
  --destination '{"Arn":"arn:aws:events:eu-west-1:111122223333:event-bus/orders",
                  "FilterArns":["arn:aws:events:eu-west-1:111122223333:rule/orders/analytics-sink"]}'
```

| Replay property | Behaviour |
|---|---|
| Ordering | **Not guaranteed** — replayed events arrive out of order |
| Target scoping | `FilterArns` restricts replay to specific rules — critical, or you re-trigger billing |
| Speed | Faster than real time; no rate control |
| Idempotency | Entirely your problem |

> **Key insight:** archive+replay is why EventBridge is the right choice for a new consumer that needs historical data. Onboarding an analytics service to an SNS fanout gives it only events from today forward. On EventBridge you replay the last 90 days into just that consumer's rule.

### EventBridge Scheduler

A separate service from rules-with-schedules, and strictly better for new work.

| | Rule with `ScheduleExpression` | **EventBridge Scheduler** |
|---|---|---|
| Schedules per account | Limited by rules quota | **1,000,000** |
| Targets | EventBridge target types | **270+ AWS APIs** via universal target |
| One-time schedules | No | **Yes** (`at(...)`) |
| Timezone / DST aware | No (UTC only) | **Yes** |
| Flexible time window | No | Yes — spreads invocations to avoid thundering herd |
| Auto-delete after completion | No | Yes |

```bash
aws scheduler create-schedule \
  --name nightly-reconciliation \
  --schedule-expression "cron(0 2 * * ? *)" \
  --schedule-expression-timezone "Europe/Dublin" \
  --flexible-time-window '{"Mode":"FLEXIBLE","MaximumWindowInMinutes":15}' \
  --target '{"Arn":"arn:aws:lambda:eu-west-1:111122223333:function:reconcile",
             "RoleArn":"arn:aws:iam::111122223333:role/SchedulerInvokeRole",
             "RetryPolicy":{"MaximumRetryAttempts":3}}'
```

### Schema registry

EventBridge can **discover** schemas from traffic on a bus and generate typed code bindings.

```bash
aws schemas create-discoverer --source-arn arn:aws:events:eu-west-1:111122223333:event-bus/orders
aws schemas list-schemas --registry-name discovered-schemas
aws schemas get-code-binding-source \
  --registry-name discovered-schemas \
  --schema-name com.example.orders@order.created \
  --language Python36 --output-file bindings.zip
```

**Gotcha:** EventBridge delivery is **at-least-once with no ordering guarantee whatsoever** — not even best-effort per source. Two events published 500ms apart can arrive in reverse order. Any consumer that depends on sequence must carry a version/timestamp in the payload and reject out-of-order updates itself. Teams migrating from Kafka routinely assume ordering survives the move; it does not.

---

## Worked Example: The Order Pipeline That Loses Events

### The naive v1 design

```
POST /orders
   |
   v
order-service --publish--> SNS topic: order-events
                               |
                               +--> Lambda: update-inventory
                               +--> Lambda: send-confirmation-email
                               +--> Lambda: write-to-analytics
```

Three Lambdas, three SNS subscriptions, no queues. It passes code review because it is small, it passes load testing because nothing fails, and it works for eight months.

### The incident

**Context:** Black Friday. ~400 orders/minute sustained. The `update-inventory` Lambda writes to a DynamoDB table and calls an internal pricing API.

| Time (UTC) | Event |
|---|---|
| 14:02:00 | Pricing API deploy introduces a connection-pool bug. It starts returning `504` after 30s. |
| 14:02:10 | `update-inventory` invocations begin timing out at its 30s Lambda timeout. |
| 14:02:10 | SNS marks the delivery failed. **Async Lambda invocation retry begins: attempt 2 after ~1 min, attempt 3 after ~2 more min.** |
| 14:05:30 | All three attempts for the 14:02:00 cohort are exhausted. No on-failure destination configured. **Those events are gone.** |
| 14:02–14:19 | Pricing API stays broken for 17 minutes. |
| 14:19:00 | Pricing API rolled back. `update-inventory` recovers instantly and starts succeeding for *new* orders. |
| 14:21:00 | Dashboards look green. Error rate zero. Nobody pages. |
| **Next day** | Warehouse reconciliation finds **~6,800 orders** whose inventory was never decremented. Oversold stock on 140 SKUs. |

### The exact failure trace

```
order-service --> SNS.Publish("order.created", ORD-88421)   [SNS returns 200 — producer thinks it's done]
   |
   SNS --> Lambda.Invoke(update-inventory, async)
             attempt 1  14:02:11  -> Task timed out after 30.00 seconds
             attempt 2  14:03:14  -> Task timed out after 30.00 seconds
             attempt 3  14:05:27  -> Task timed out after 30.00 seconds
             DestinationConfig.OnFailure = null
             DeadLetterConfig            = null
             ==> event DISCARDED. No trace anywhere except an Invocations/Errors count.
```

**What made this invisible:**

1. The producer got a `200` from SNS. From the producer's view the event was delivered.
2. `send-confirmation-email` and `write-to-analytics` succeeded — customers got emails for orders that were never inventoried, which is *worse* than a visible outage.
3. There is no durable artifact. No queue depth, no DLQ, no archive. The only evidence is a `Errors` metric spike on one Lambda, and the only way to know *which* orders were lost is to diff the orders table against the inventory ledger after the fact.
4. The one alarm that existed — `Lambda Errors > 0` — fired, was acknowledged as "pricing API issue, rolling back", and closed when errors returned to zero. Nobody connected "errors stopped" to "17 minutes of events were destroyed."

### Quantifying the loss

```
400 orders/min x 17 min            = 6,800 events published
Each reached SNS successfully      = 6,800 SNS deliveries attempted
Each exhausted 3 async attempts    = 20,400 failed invocations
Events recoverable afterwards      = 0
```

### The v2 fix: SNS → SQS → Lambda

```
POST /orders
   |
   v
order-service --publish--> SNS topic: order-events
                               |
          +--------------------+--------------------+
          v                    v                    v
   SQS: inventory-q      SQS: email-q        SQS: analytics-q
   (14d retention)       (14d retention)     (14d retention)
          |                    |                    |
          v                    v                    v
   Lambda update-inventory  Lambda email      Firehose -> S3
          |
          v  after maxReceiveCount=5
   SQS: inventory-dlq (14d)
```

Replaying the same incident against v2:

| Time | v2 behaviour |
|---|---|
| 14:02:00 | SNS delivers to `inventory-q`. Message is **durably stored**. |
| 14:02:11 | Lambda event-source mapping picks it up; the function times out. No `DeleteMessage` is issued. |
| 14:02:11 + visibility timeout (180s) | Message becomes visible again. `ApproximateReceiveCount` = 2. |
| 14:02–14:19 | Retries continue. Messages that exhaust `maxReceiveCount=5` land in `inventory-dlq` — **still durable, still replayable**. Messages still cycling stay in the main queue. |
| 14:02:30 | **`ApproximateAgeOfOldestMessage > 60s` alarm fires.** This is a *backlog* alarm, categorically different from an error-count alarm: it says "work is not getting done", which is the actual user-facing condition. |
| 14:19:00 | Pricing API recovers. Lambda drains the backlog at its configured concurrency. |
| 14:24:00 | Main queue at zero. DLQ holds the ~1,900 messages that exhausted retries. |
| 14:25:00 | `aws sqs start-message-move-task --source-arn <dlq-arn>` replays them. |
| 14:31:00 | **Zero orders lost.** |

Lambda event-source mapping config that makes this work:

```hcl
resource "aws_lambda_event_source_mapping" "inventory" {
  event_source_arn                   = aws_sqs_queue.inventory.arn
  function_name                      = aws_lambda_function.update_inventory.arn
  batch_size                         = 10
  maximum_batching_window_in_seconds = 5
  function_response_types            = ["ReportBatchItemFailures"]

  scaling_config { maximum_concurrency = 50 }  # protects the pricing API from the drain stampede
}

resource "aws_sqs_queue" "inventory" {
  name                       = "inventory-q"
  visibility_timeout_seconds = 180            # >= 6x the 30s function timeout
  message_retention_seconds  = 1209600        # 14 days

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.inventory_dlq.arn
    maxReceiveCount     = 5
  })
}
```

### v3: why EventBridge, if SNS→SQS already works

SNS→SQS fixes durability. It does not fix **coupling** or **retroactive onboarding**.

| Requirement that arrives in month 9 | SNS→SQS | EventBridge |
|---|---|---|
| Fraud team wants only orders > €1,000 | New subscription + filter policy, or filter in their consumer | Rule with a `numeric` pattern — zero producer change |
| Fraud team wants the last 30 days of such orders to backfill their model | **Impossible** — nothing was retained | `start-replay` scoped to their rule |
| Partner team in another AWS account wants the events | Cross-account SNS subscription + topic policy edit | Cross-account bus target, or org-wide rule |
| Datadog should receive order events | Custom Lambda forwarder | Native API destination |
| Someone must document the event shape | A wiki page that goes stale | Schema registry + discovery + generated bindings |

### The three rules this example encodes

1. **A push target without its own durable buffer is a data-loss design.** SNS→Lambda, EventBridge→Lambda, and SNS→HTTP all share this property.
2. **Alarm on backlog age, not on error count.** `ApproximateAgeOfOldestMessage` survives the "errors went back to zero" trap that hid this incident for a full day.
3. **Partial success across fanout branches is worse than total failure.** Emails went out for orders that were never fulfilled. Per-consumer queues make each branch independently recoverable rather than independently lossy.

**Gotcha:** adding SQS between SNS and Lambda changes the ordering and latency profile. You gain durability and lose ~tens-to-hundreds of milliseconds, plus you now have a queue whose depth you must monitor and whose visibility timeout you must keep in sync with the function timeout. That is a real operational cost — and it is unambiguously worth paying for anything whose loss is a business event.

---

## Operational Reference

```bash
# --- SQS ---
aws sqs get-queue-attributes --queue-url $Q --attribute-names All
aws sqs get-queue-attributes --queue-url $Q --attribute-names \
  ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible ApproximateAgeOfOldestMessage
aws sqs purge-queue --queue-url $Q            # 60s cooldown; irreversible
aws sqs start-message-move-task --source-arn $DLQ_ARN

# --- SNS ---
aws sns list-subscriptions-by-topic --topic-arn $T
aws sns get-subscription-attributes --subscription-arn $SUB
aws sns publish --topic-arn $T --message file://msg.json \
  --message-attributes '{"eventType":{"DataType":"String","StringValue":"order.created"}}'

# --- EventBridge ---
aws events put-events --entries file://events.json
aws events list-rules --event-bus-name orders
aws events list-targets-by-rule --rule high-value-orders --event-bus-name orders
aws events test-event-pattern --event-pattern file://p.json --event file://e.json
aws events describe-rule --name high-value-orders --event-bus-name orders
```

### Alarms worth having

| Metric | Namespace | Alarm on |
|---|---|---|
| `ApproximateAgeOfOldestMessage` | `AWS/SQS` | `> SLO` (the real backlog signal) |
| `ApproximateNumberOfMessagesVisible` (DLQ) | `AWS/SQS` | `> 0` |
| `NumberOfMessagesSent` vs `NumberOfMessagesDeleted` | `AWS/SQS` | sustained divergence |
| `NumberOfNotificationsFailed` | `AWS/SNS` | `> 0` |
| `NumberOfNotificationsFilteredOut-InvalidAttributes` | `AWS/SNS` | `> 0` (malformed publishes) |
| `FailedInvocations` | `AWS/Events` | `> 0` |
| `InvocationsSentToDlq` | `AWS/Events` | `> 0` |
| `ThrottledRules` | `AWS/Events` | `> 0` |

### Limits worth memorising

| Limit | Value |
|---|---|
| SQS max message size | 1 MiB (2 GB via Extended Client Library + S3) |
| SQS max retention | 14 days |
| SQS max visibility timeout | 12 hours |
| SQS max delay | 15 minutes |
| SQS long poll max | 20 seconds |
| SQS in-flight (standard / FIFO) | 120,000 / 120,000 |
| SQS FIFO throughput | 300/s, 3,000/s batched; 70,000/s high-throughput mode |
| SNS max message size | 256 KiB default, up to 1 MiB |
| SNS subscriptions per topic | 12,500,000 |
| EventBridge targets per rule | 5 |
| EventBridge rules per bus | 300 (soft) |
| EventBridge max event size | 1 MB |
| EventBridge retry window | 24 hours / 185 attempts |
| EventBridge archive retention | indefinite or N days |
| Scheduler schedules per account | 1,000,000 |

**Gotcha:** SQS (1 MiB), SNS (256 KiB by default) and EventBridge (1 MB) all cap the size of a message. The standard workaround is the **claim-check pattern**: write the payload to S3, publish only the bucket/key plus a correlation ID.

The SQS Extended Client Library does this transparently for Java; every other language implements it by hand — and the hand-rolled versions routinely forget the S3 lifecycle rule, leaving a bucket that grows forever with payloads nobody will ever read again.
