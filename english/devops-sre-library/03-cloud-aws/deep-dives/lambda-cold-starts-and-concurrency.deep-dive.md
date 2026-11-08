# Deep Dive: Lambda Cold Starts & Concurrency Internals

> **Scope:** the execution environment lifecycle, what a cold start costs and why, the concurrency
> model (unreserved, reserved, provisioned), scaling rates per invocation source, SnapStart, VPC
> networking, and how to measure and debug latency and throttling. Baseline Lambda facts are in
> `../aws.md` (Lambda & Serverless section). Event-source semantics (SQS, SNS, EventBridge) are in
> `eventbridge-sqs-sns-messaging.deep-dive.md`; Lambda observability in
> `aws-observability-cloudwatch-xray.deep-dive.md`; DynamoDB streams in
> `dynamodb-design-patterns.deep-dive.md`.

---

## Table of Contents

- [Execution Environment Lifecycle](#execution-environment-lifecycle)
- [Anatomy of a Cold Start](#anatomy-of-a-cold-start)
- [Runtime and Package Effects](#runtime-and-package-effects)
- [Memory and CPU](#memory-and-cpu)
- [Concurrency Model](#concurrency-model)
- [Scaling Rate](#scaling-rate)
- [Scaling by Invocation Source](#scaling-by-invocation-source)
- [Provisioned Concurrency](#provisioned-concurrency)
- [SnapStart](#snapstart)
- [VPC Networking and Cold Starts](#vpc-networking-and-cold-starts)
- [Init Code Patterns](#init-code-patterns)
- [Measuring Cold Starts](#measuring-cold-starts)
- [Worked Example: Diagnosing a p99 Latency Spike](#worked-example-diagnosing-a-p99-latency-spike)
- [Worked Example: Provisioned Concurrency Cost](#worked-example-provisioned-concurrency-cost)
- [Failure Modes and Debugging](#failure-modes-and-debugging)
- [Operational Reference](#operational-reference)
- [Interview and Review Questions](#interview-and-review-questions)

---

## Execution Environment Lifecycle

Each invocation runs in an **execution environment**: a Firecracker microVM sandbox holding one
runtime process. One environment serves **one request at a time**; concurrency = number of busy
environments.

```
            ┌────────────────────────── INIT (cold start only) ───────────────────────────┐
 request ──►│ download code │ start sandbox │ Extension init │ Runtime init │ Function init│──► INVOKE ──► idle (frozen)
            └───────────────────────────────────────────────────────────────────────────────┘      │        │
                                                                                                   │        ▼ reused
                                                                      next request (warm) ─────────┘   INVOKE
                                                                                                         │
                                                                                     idle long / scale-in / failure
                                                                                                         ▼
                                                                                                    SHUTDOWN
```

| Phase | What runs | Limit | Billed |
|---|---|---|---|
| **Init** | Extensions start, runtime boots, your module-level code | 10 s (then retried inside the invoke, under the function timeout) | Billed for all on-demand functions since 2025-08-01; previously unbilled for managed runtimes with zip packages |
| **Invoke** | Handler | Function timeout, max 1,800 s | Yes, per ms |
| **Shutdown** | `SHUTDOWN` event to extensions | 0 ms (no extensions), 500 ms (internal), 2,000 ms (external) | — |

- **Freeze/thaw** — between invocations the sandbox is frozen; background threads, timers and open
  sockets pause. A socket idle across a freeze may be closed by the peer when thawed.
- **Lifetime** — not guaranteed. Environments are recycled after idle periods (observed minutes to
  roughly an hour) and periodically even when busy (hours).
- **Init billing change** — AWS standardised INIT-phase billing from 2025-08-01; cold-start cost now
  shows in the bill, not just in latency.

> **Key insight:** a cold start is serialised in front of the first request on that environment —
> `download + sandbox + runtime init + your init code + handler`. The caller sees all of it.
> Everything outside the handler runs once per environment, not once per deploy.

**Gotcha:** code that assumes "one process = one request" breaks on reuse — global state mutated in the
handler (a request-ID global, an appended list) leaks into the next invocation on the same environment.

---

## Anatomy of a Cold Start

### Typical breakdown, Node.js 20, 15 MB zip, 1,024 MB, no VPC

| Segment | Approximate time | Controlled by |
|---|---|---|
| Placement + sandbox start | 50–150 ms | AWS |
| Code download/mount | 10–100 ms | Package size, zip vs image |
| Runtime init | 30–80 ms | Runtime choice |
| Function init (imports, SDK clients, config) | 50–800 ms | **You** |
| First handler run (lazy init, JIT, TLS to dependencies) | 20–500 ms | **You** |

- **The part you control usually dominates** — imports and first connections.
- **First-invoke penalty is not in `Init Duration`** — lazily created clients and first TLS
  handshakes land in the first `Duration`.

### When cold starts happen

| Trigger | Why |
|---|---|
| First invoke after deploy / config change | New version, all environments new |
| Concurrency increases | New environments for the extra parallel requests |
| Idle reclaim | Environments recycled after inactivity |
| Periodic recycling | Even busy environments are replaced over time |
| Errors that crash the runtime | Environment discarded |
| Rebalancing across AZs | Platform-driven |

**Gotcha:** "keep-warm" pings (EventBridge every 5 minutes) keep **one** environment warm. Any burst
above concurrency 1 cold-starts anyway. Use provisioned concurrency for a real latency guarantee.

---

## Runtime and Package Effects

| Runtime | Typical cold-start overhead (simple app) | Large app | Why |
|---|---|---|---|
| Go / Rust (`provided.al2023`) | < 100 ms | ~100–200 ms | Native binary, no VM |
| Node.js | 100–300 ms | 300 ms–1 s+ (big `node_modules`) | Module resolution and parse |
| Python | 100–300 ms | 500 ms–2 s (pandas, numpy) | Import cost of heavy packages |
| Java (no SnapStart) | 500 ms–1 s | 3–10 s (Spring) | JVM start, classloading, JIT, DI wiring |
| Java with SnapStart | ~200–400 ms (restore) | ~300–800 ms | Restores snapshot instead of booting |
| .NET (no SnapStart) | 300–800 ms | 1–3 s | CLR start, JIT; Native AOT reduces |

These ranges are field observations, not AWS guarantees; measure your own function.

### Package type

| | Zip | Container image |
|---|---|---|
| Max size | 50 MB zipped upload, 250 MB unzipped (incl. layers) | 10 GB |
| Cold start | Small packages fast | Comparable after AWS's image caching and lazy chunk loading; first cold start after deploy slower |
| Layers | Up to 5 | n/a (bake into image) |
| Good for | Most functions | Large ML deps, existing container tooling |

### Architecture

- **arm64 (Graviton)** — ~20 % cheaper per GB-s; cold starts comparable or slightly faster for most
  runtimes. Native dependencies must be built for arm64.

**Gotcha:** bundling the full AWS SDK v2 in Node.js (or importing `boto3` plus `botocore` data you do not
need) adds hundreds of milliseconds of parse time. Use SDK v3 modular clients and a bundler (esbuild) with
tree-shaking; for Python, import inside the code path that needs heavy modules.

---

## Memory and CPU

CPU and network bandwidth are allocated **proportionally to memory**.

| Memory | vCPU (approximate) | Notes |
|---|---|---|
| 128 MB | ~0.07 | Minimum; JVM init painfully slow |
| 512 MB | ~0.29 | — |
| 1,769 MB | **1 full vCPU** | Documented threshold |
| 3,008 MB | ~1.7 | — |
| 10,240 MB | **6 vCPU** | Maximum |

### Worked trade-off (CPU-bound handler, 1,000,000 invocations/month)

| Memory | Duration | GB-s | Compute cost at USD 0.0000166667/GB-s (x86, us-east-1) |
|---|---|---|---|
| 256 MB | 1,600 ms | 0.25 × 1.6 = 0.40 → 400,000 | ~USD 6.67 |
| 1,024 MB | 400 ms | 1 × 0.4 = 0.40 → 400,000 | ~USD 6.67 |
| 2,048 MB | 220 ms | 2 × 0.22 = 0.44 → 440,000 | ~USD 7.33 |

- **Same cost, 4× faster** — for CPU-bound code, more memory often costs nothing extra until the code
  stops scaling with CPU (single-threaded code stops at ~1,769 MB).
- **Tooling** — AWS Lambda Power Tuning (Step Functions state machine) sweeps memory sizes.

**Gotcha:** memory setting changes init speed too. A JVM function at 128–256 MB can spend seconds in init
that drops below a second at 1,769 MB+. Raising memory is the cheapest cold-start fix to try first.

---

## Concurrency Model

```
 Account / region concurrency quota (default 1,000; new accounts may start lower)
 ┌────────────────────────────────────────────────────────────────────────────────┐
 │ Reserved: fn-checkout 300 │ Reserved: fn-reports 50 │   Unreserved pool 650     │
 │  ┌─ provisioned 100 ─┐    │                         │  (shared by all others;   │
 │  │ always warm        │    │                         │   at least 100 must stay  │
 │  └────────────────────┘    │                         │   unreserved)             │
 └────────────────────────────────────────────────────────────────────────────────┘
```

| Control | Guarantees | Caps | Pre-warms | Billing |
|---|---|---|---|---|
| **Unreserved** (default) | Nothing — shared | Account quota | No | Per request + duration |
| **Reserved** | That many slots always available | **Hard ceiling** for the function | No | No extra charge |
| **Provisioned** | That many environments initialised | No (spills over to on-demand) | **Yes** | Per GB-s provisioned + reduced duration rate |
| **Reserved = 0** | — | Function fully throttled | — | Kill switch |

```bash
aws lambda put-function-concurrency --function-name fn-checkout --reserved-concurrent-executions 300
aws lambda put-function-concurrency --function-name fn-runaway  --reserved-concurrent-executions 0   # kill switch
aws lambda delete-function-concurrency --function-name fn-runaway                                  # revert

aws lambda get-account-settings --query 'AccountLimit.{total:ConcurrentExecutions,unreserved:UnreservedConcurrentExecutions}'
```

### Little's Law

```
concurrency = request rate × average duration

  200 req/s × 0.25 s  =   50
  200 req/s × 2.0 s   =  400
 2000 req/s × 2.0 s   = 4000   ← exceeds the default 1,000 account quota
```

> **Key insight:** reserved concurrency is an **isolation and throttling** control (how much of the pool
> a function may take, and guaranteed to keep). Provisioned concurrency is a **latency** control (how
> many environments are pre-initialised). They are independent and often combined.

**Gotcha:** reserved concurrency on a downstream-protecting function (e.g. cap at 20 to protect an RDS
instance) converts overload into throttles. For synchronous callers that is a 429; for SQS it is
retried messages — both are correct, but alarm on `Throttles` so the cap is visible.

---

## Scaling Rate

### Current model (since 2023-11)

| Property | Value |
|---|---|
| Scaling rate | **1,000 additional concurrent executions every 10 seconds, per function** |
| Independence | Each function scales independently |
| Ceiling | Account concurrency quota (or reserved concurrency) |
| Applies to | Synchronous and asynchronous invocations, and most poll-based sources within their own limits |

### Previous model (before 2023-11)

| Property | Value |
|---|---|
| Initial burst | Region-dependent: 3,000 (us-east-1, us-west-2, eu-west-1), 1,000 (several large regions), 500 (others) — shared across the account's functions |
| After burst | +500 concurrency per minute |

### Ramp example (account quota raised to 10,000)

| Seconds after spike | Max concurrency (current model) | Max concurrency (old model, us-east-1) |
|---|---|---|
| 0 | 1,000 | 3,000 |
| 10 | 2,000 | 3,000 |
| 30 | 4,000 | 3,000 |
| 60 | 7,000 | 3,500 |
| 90 | 10,000 | 3,500 → 4,000 at 120 s |

**Gotcha:** articles, older docs and many interview answers still quote "3,000 burst then 500 per minute".
That is the pre-2023 behaviour. Today the usual binding constraint is the **account quota**, not the ramp.

---

## Scaling by Invocation Source

| Source | Invocation type | Concurrency driver | On throttle |
|---|---|---|---|
| API Gateway / ALB / Function URL | Sync | Request rate × duration | Error to client — 429 or 5xx depending on front door and integration type; confirm in access logs |
| SDK `Invoke` (RequestResponse) | Sync | Caller | `TooManyRequestsException` |
| S3, SNS, EventBridge (async) | Async (internal queue) | Queue drain | Retried up to 6 h (`MaximumEventAgeInSeconds`), then DLQ/destination |
| SQS standard | Poller (ESM) | Pollers scale with backlog; `ScalingConfig.MaximumConcurrency` 2–1,000 | Messages return after visibility timeout |
| SQS FIFO | Poller | One concurrent batch per message group | Group blocked until success |
| Kinesis / DynamoDB Streams | Poller | Shards × `ParallelizationFactor` (1–10) | Retries block the shard until success, expiry or `MaximumRetryAttempts` |
| Kafka (MSK / self-managed) | Poller | Partitions (one consumer per partition) | Retries per batch |

### Async retry controls

```bash
aws lambda put-function-event-invoke-config --function-name fn-thumbs \
  --maximum-retry-attempts 1 \
  --maximum-event-age-in-seconds 3600 \
  --destination-config '{"OnFailure":{"Destination":"arn:aws:sqs:ap-southeast-1:111122223333:thumbs-dlq"}}'
```

### SQS ESM essentials

```bash
aws lambda create-event-source-mapping --function-name fn-worker \
  --event-source-arn arn:aws:sqs:ap-southeast-1:111122223333:jobs \
  --batch-size 10 --maximum-batching-window-in-seconds 2 \
  --function-response-types ReportBatchItemFailures \
  --scaling-config MaximumConcurrency=50
```

- **`MaximumConcurrency` vs reserved concurrency** — set ESM `MaximumConcurrency` to cap pollers; using
  only reserved concurrency makes pollers receive messages they cannot invoke, which causes throttled
  retries and premature DLQ moves.
- **Visibility timeout** — at least 6× the function timeout (AWS guidance) so in-flight retries do not
  duplicate.

**Gotcha:** a Kinesis or DynamoDB stream with a poison record and default retry settings blocks the shard
for up to the record's retention (24 h default for Kinesis) — consumer lag grows while concurrency looks
idle. Set `MaximumRetryAttempts`, `BisectBatchOnFunctionError`, and an on-failure destination.

---

## Provisioned Concurrency

```bash
aws lambda publish-version --function-name fn-checkout          # PC needs a version or alias, not $LATEST
aws lambda update-alias --function-name fn-checkout --name live --function-version 42

aws lambda put-provisioned-concurrency-config \
  --function-name fn-checkout --qualifier live \
  --provisioned-concurrent-executions 200

aws lambda get-provisioned-concurrency-config --function-name fn-checkout --qualifier live
# Status: IN_PROGRESS → READY  (allocation takes minutes for large values)
```

### Auto scaling provisioned concurrency

```bash
aws application-autoscaling register-scalable-target \
  --service-namespace lambda \
  --resource-id function:fn-checkout:live \
  --scalable-dimension lambda:function:ProvisionedConcurrency \
  --min-capacity 50 --max-capacity 500

aws application-autoscaling put-scaling-policy \
  --service-namespace lambda \
  --resource-id function:fn-checkout:live \
  --scalable-dimension lambda:function:ProvisionedConcurrency \
  --policy-name pc-utilisation \
  --policy-type TargetTrackingScaling \
  --target-tracking-scaling-policy-configuration '{
    "TargetValue": 0.7,
    "PredefinedMetricSpecification": {"PredefinedMetricType": "LambdaProvisionedConcurrencyUtilization"}
  }'

aws application-autoscaling put-scheduled-action \
  --service-namespace lambda \
  --resource-id function:fn-checkout:live \
  --scalable-dimension lambda:function:ProvisionedConcurrency \
  --scheduled-action-name flash-sale \
  --schedule "at(2026-12-12T11:30:00)" --timezone "UTC" \
  --scalable-target-action MinCapacity=1500,MaxCapacity=2000
```

- **Spillover** — requests above PC run on-demand with normal cold starts; watch
  `ProvisionedConcurrencySpilloverInvocations`.
- **Init on PC** — init runs at allocation time and periodically on recycle; `Init Duration` does not
  appear in request logs for PC-served invocations.
- **Target 0.7** — target tracking on utilisation reacts in minutes; keep headroom for bursts.
- **Scheduled time** — 11:30 UTC = 19:30 Asia/Manila, 30 minutes before a 20:00 local event.

**Gotcha:** provisioned concurrency counts against reserved concurrency if both are set (PC ≤ reserved),
and against the account quota always. Allocating 2,000 PC on a 1,000-quota account fails.

---

## SnapStart

```
 publish-version ──► Lambda runs INIT once ──► Firecracker snapshot (memory + disk), encrypted, cached
                                                        │
 cold start later ──► restore snapshot ──► afterRestore hooks ──► handler
```

| Property | Value |
|---|---|
| Runtimes | Java 11+ (Nov 2022); Python 3.12+ and .NET 8+ (Nov 2024) |
| Applies to | Published versions (not `$LATEST`) |
| Not compatible with | Provisioned concurrency, EFS, ephemeral storage > 512 MB (per docs at time of writing) |
| Pricing | Java: no extra charge; Python/.NET: snapshot caching + restoration charges |
| Logs | `Restore Duration` instead of `Init Duration` |

```bash
aws lambda update-function-configuration --function-name fn-orders --snap-start ApplyOn=PublishedVersions
aws lambda publish-version --function-name fn-orders
```

### Uniqueness hazards

| State created in init | Hazard after restore | Fix |
|---|---|---|
| Random seed / `SecureRandom` instance | Same sequence in many environments | Re-seed in `afterRestore` (Java CRaC `Resource.afterRestore`) |
| UUID / unique ID generators seeded at init | Duplicate IDs | Generate per request |
| DB connections / TLS sessions | Stale or shared server-side state | Open connections in `afterRestore` or lazily |
| Cached credentials with expiry | Expired after long-lived snapshot | Refresh on restore |
| Timestamps captured at init | Wrong "start time" | Compute per invocation |

```java
public class Handler implements RequestHandler<Map<String,Object>, String>, org.crac.Resource {
  public Handler() { org.crac.Core.getGlobalContext().register(this); }
  @Override public void beforeCheckpoint(org.crac.Context<? extends org.crac.Resource> c) { pool.close(); }
  @Override public void afterRestore(org.crac.Context<? extends org.crac.Resource> c) { pool = newPool(); }
}
```

```python
# Python SnapStart runtime hooks
from snapshot_restore_py import register_before_snapshot, register_after_restore

@register_after_restore
def reconnect():
    global db
    db = connect()
```

**Gotcha:** SnapStart priming improves only what ran during init. A Spring app that lazily initialises
beans on first request still pays that on the first invocation after restore — "prime" by invoking key
code paths in init or `beforeCheckpoint`.

---

## VPC Networking and Cold Starts

| Era | Mechanism | Cold-start impact |
|---|---|---|
| Before 2019 | ENI created per environment at cold start | +several seconds; ENI/IP exhaustion |
| Since 2019 (Hyperplane) | Shared Hyperplane ENIs per subnet + SG combination, created at function config time | Near zero per invoke |

- **Function state** — after config change, a VPC function is `Pending` until Hyperplane ENIs exist;
  invocations during `Pending` wait or fail.
- **Inactive functions** — VPC functions idle for a long period (weeks) become `Inactive`; ENIs are
  reclaimed, and the next invocation fails or waits while they are recreated.
- **Egress** — VPC-attached functions have **no internet access** without NAT Gateway (private subnet) or
  VPC endpoints for AWS APIs. A public subnet does not help — Lambda ENIs never get public IPs.
- **IP consumption** — Hyperplane ENIs are shared; IP use scales with subnet/SG combinations, not with
  concurrency.

```bash
aws lambda get-function-configuration --function-name fn-db \
  --query '{state:State,reason:StateReason,last:LastUpdateStatus,vpc:VpcConfig}'
```

**Gotcha:** remaining "VPC cold start" latency today is almost always **your** init — DNS resolution,
TLS handshake and authentication to RDS or ElastiCache — not ENI setup. Use RDS Proxy for connection
reuse across environments and resolve endpoints once per environment.

---

## Init Code Patterns

| Pattern | Do | Avoid |
|---|---|---|
| SDK clients | Create once at module scope | Creating per invocation |
| Heavy imports used rarely | Import inside the branch that needs them | Top-level import of everything |
| DB connections | Lazily on first use, reuse; RDS Proxy | Pool of 10 per environment (× concurrency = connection storm) |
| Config/secrets | Fetch once, cache with TTL; Parameters and Secrets Extension | Fetch per invocation |
| Frameworks | Lightweight (Powertools, Micronaut/Quarkus for Java) | Full Spring Boot without SnapStart |
| Bundle | esbuild/tree-shake, strip test deps | Shipping `node_modules` wholesale |

```python
import os, boto3

# Module scope: runs once per environment, during INIT
s3 = boto3.client("s3")
TABLE = os.environ["TABLE_NAME"]
_db = None

def db():
    global _db
    if _db is None:                 # lazy: first invocation pays, not INIT
        import psycopg              # heavy import only on this path
        _db = psycopg.connect(os.environ["DB_DSN"], connect_timeout=3)
    return _db

def handler(event, context):
    ...
```

### Connection math

```
connections to DB = concurrency × connections per environment
  300 concurrent × pool size 5 = 1,500 connections  → exceeds a db.r6g.large max_connections
  300 concurrent × 1           =   300 connections  → fits, or use RDS Proxy to multiplex
```

**Gotcha:** init exceeding 10 s is retried as part of the first invoke with the function timeout. A
function with a 3 s timeout and an 8 s init then always times out on cold start — visible as
`Status: timeout` in the `REPORT` line with no handler logs.

---

## Measuring Cold Starts

### The REPORT line

```text
REPORT RequestId: 3f6c... Duration: 102.31 ms Billed Duration: 103 ms Memory Size: 1024 MB Max Memory Used: 141 MB Init Duration: 412.77 ms
```

- **`Init Duration` present** → cold start on on-demand concurrency.
- **`Restore Duration`** → SnapStart restore.
- **Absent** → warm, or provisioned concurrency.

### Logs Insights queries

```sql
-- Cold start rate and init percentiles per hour
filter @type = "REPORT"
| stats count(*) as invocations,
        count(@initDuration) as coldStarts,
        coldStarts * 100 / invocations as coldPct,
        pct(@initDuration, 50) as initP50,
        pct(@initDuration, 99) as initP99,
        pct(@duration, 99) as durP99
  by bin(1h)
```

```sql
-- Latency of cold vs warm requests
filter @type = "REPORT"
| fields ispresent(@initDuration) as cold, @duration + coalesce(@initDuration, 0) as total
| stats pct(total, 50), pct(total, 99), count(*) by cold
```

### Metrics

| Metric | Use |
|---|---|
| `ConcurrentExecutions` (function, account) | Against reserved / account quota |
| `ClaimedAccountConcurrency` | Unreserved usage + reserved + PC allocations — the real headroom |
| `Throttles` | Any non-zero sustained = capacity problem |
| `Duration` p99 | Includes first-invoke effects, not init |
| `ProvisionedConcurrencyUtilization` | PC scaling input |
| `ProvisionedConcurrencySpilloverInvocations` | PC too small |
| `AsyncEventAge`, `AsyncEventsDropped` | Async backlog and loss |
| `IteratorAge` | Stream consumer lag |
| Lambda Insights `init_duration` | Per-environment init timings |

**Gotcha:** CloudWatch `Duration` excludes init. Dashboards built only on `Duration` p99 hide cold starts
entirely; measure client-side latency (API Gateway `IntegrationLatency`/`Latency`, X-Ray `Initialization`
subsegment) for the user-visible number.

---

## Worked Example: Diagnosing a p99 Latency Spike

**Scenario:** checkout function, 50 req/s at 2 s average duration (~100 concurrency steady). A flash sale
drives 2,000 req/s for 3 minutes in `ap-southeast-1`. Account concurrency quota: **1,000** (default).

**Step 1 — required concurrency**

```
2,000 req/s × 2 s = 4,000 concurrent executions
```

**Step 2 — find the binding limit**

| Limit | Value | Binding? |
|---|---|---|
| Scaling rate (since 2023-11) | +1,000 per 10 s → 4,000 within ~30 s | Minor |
| Account quota | 1,000 | **Yes — 3,000 short for the entire event** |
| Reserved concurrency | none | — |

**Step 3 — observed signals**

| Signal | Value during spike | Interpretation |
|---|---|---|
| `ConcurrentExecutions` | Flat at ~1,000 | Quota ceiling |
| `Throttles` | ~1,500 req/s | (4,000 − 1,000) / 2 s |
| API Gateway 429 / 5xx | Spikes | Sync throttles surface to clients |
| `Init Duration` count | ~900 cold starts in first 10–20 s | New environments 100 → 1,000 |
| Other functions | Also throttled | **Shared unreserved pool exhausted** — noisy neighbour |

**Step 4 — remediation**

| Action | Effect |
|---|---|
| Service Quotas increase to 5,000+ (`L-B99A9384`, Concurrent executions) well before the event | Removes the ceiling |
| Reserved concurrency for other critical functions | Isolates them from checkout |
| Scheduled provisioned concurrency 4,000 on alias `live` from 30 min before | Removes ~3,900 cold starts |
| Reduce duration (2 s → 0.5 s) by fixing a slow downstream call | Concurrency need drops 4× to 1,000 |
| SQS buffer for non-interactive parts (emails, receipts) | Removes them from the sync path |

> **Key insight:** the cheapest fix is often **duration**, not concurrency — Little's Law makes required
> concurrency linear in latency. Halving duration halves concurrency, cold starts, throttles and cost.

---

## Worked Example: Provisioned Concurrency Cost

us-east-1 x86 list prices as published in 2024 (check current pricing):

| Item | Price |
|---|---|
| On-demand duration | USD 0.0000166667 per GB-s |
| Provisioned concurrency (allocated) | USD 0.0000041667 per GB-s |
| Duration on PC | USD 0.0000097222 per GB-s |
| Requests | USD 0.20 per 1M |

**Function:** 1,024 MB (1 GB), 100 PC all day, 30 days.

```
PC allocation: 100 × 1 GB × 86,400 s × 30      = 259,200,000 GB-s × 0.0000041667 ≈ USD 1,080
```

**Traffic:** 40 req/s average × 200 ms → average concurrency 8; 103,680,000 requests/month.

```
Duration on PC:  103.68M × 0.2 s × 1 GB = 20,736,000 GB-s × 0.0000097222 ≈ USD 202
Total with PC                                                              ≈ USD 1,282 (+ requests)

Without PC:      20,736,000 GB-s × 0.0000166667                           ≈ USD 346  (+ requests)
```

| Option | Monthly compute | Cold starts |
|---|---|---|
| 100 PC 24/7 | ~USD 1,282 | None below 100 concurrency |
| PC 20 + auto scaling on utilisation 0.7 | ~USD 300–450 | Rare |
| On-demand only | ~USD 346 | Init on scale-up and recycle |

- **Break-even** — PC is cheaper than on-demand only when its utilisation is above ~60 %
  (0.0000041667 + 0.0000097222 ≈ 0.0000138889 vs 0.0000166667 per GB-s used).
- **Right-size** — 100 PC for an average concurrency of 8 is 8 % utilisation: a latency purchase, not a
  saving.

**Gotcha:** PC is billed from allocation even when no traffic arrives. Forgotten PC on a dev alias is a
common line item; tag aliases and alarm on low `ProvisionedConcurrencyUtilization`.

---

## Failure Modes and Debugging

| Symptom | Cause | Check | Fix |
|---|---|---|---|
| 429 `Rate Exceeded` / `TooManyRequestsException` | Account or reserved concurrency reached | `ConcurrentExecutions`, `ClaimedAccountConcurrency` | Quota increase, reserve for critical functions, reduce duration |
| Other functions throttled during one function's spike | Shared unreserved pool | Account-level `ConcurrentExecutions` | Reserved concurrency for the spiking or the critical functions |
| p99 high, `Duration` p99 normal | Cold starts (init excluded from `Duration`) | `@initDuration` query | PC, SnapStart, smaller init |
| Timeouts only on first request after idle | Init > timeout, or VPC `Inactive` | `REPORT` `Status: timeout`, `State` | Raise timeout, reduce init, keep active |
| `Task timed out` reaching AWS API from VPC | No NAT / endpoint | Route table, endpoints | NAT Gateway or interface endpoints |
| Duplicate processing from SQS | Visibility timeout < function time | Queue config | Visibility ≥ 6 × timeout, idempotency |
| Stream consumer stuck, `IteratorAge` growing | Poison record retried | ESM `LastProcessingResult` | `MaximumRetryAttempts`, bisect, destination |
| Async events silently lost | `MaximumEventAgeInSeconds` exceeded under throttling | `AsyncEventsDropped` | On-failure destination, more concurrency |
| Connection storm on RDS during scale-up | Pool per environment × concurrency | DB `DatabaseConnections` | RDS Proxy, pool size 1, reserved concurrency cap |
| Recursive invocations stopped | Recursive loop detection (2023) stops after ~16 loops for SQS/SNS/S3 chains | `RecursiveInvocationsDropped` | Break the loop, separate buckets/queues |
| Duplicate IDs after SnapStart rollout | State frozen in snapshot | Code review of init | `afterRestore` hooks |

### Incident levers

```bash
# Stop a function amplifying a downstream failure (retry storm)
aws lambda put-function-concurrency --function-name fn-sync --reserved-concurrent-executions 0

# Pause an SQS/stream consumer without dropping messages
aws lambda update-event-source-mapping --uuid <esm-uuid> --no-enabled

# Revert — neither change undoes itself
aws lambda delete-function-concurrency --function-name fn-sync
aws lambda update-event-source-mapping --uuid <esm-uuid> --enabled
```

**Gotcha:** reserved concurrency 0 is a full stop, not a soft throttle. Synchronous callers get 429s
immediately, async events queue and age out after `MaximumEventAgeInSeconds`. Write the revert step into
the incident timeline when you pull the lever.

---

## Operational Reference

### Limits and defaults

| Item | Value |
|---|---|
| Account concurrency (default) | 1,000 per region (soft) |
| Minimum unreserved | 100 |
| Scaling rate | 1,000 per 10 s per function (since 2023-11) |
| Memory | 128–10,240 MB (1 MB steps) |
| 1 vCPU at | 1,769 MB |
| Timeout | max 1,800 s (Managed Instances async / ESM: 90 min) |
| Init phase limit | 10 s (then retried in invoke) |
| Sync payload | 6 MB request / response |
| Zip package | 50 MB zipped, 250 MB unzipped |
| Container image | 10 GB |
| `/tmp` ephemeral storage | 512 MB default, up to 10,240 MB |
| Async retries | 0–2 (default 2), max event age 60 s–6 h |
| Kinesis `ParallelizationFactor` | 1–10 |
| SQS ESM `MaximumConcurrency` | 2–1,000 |
| Concurrent executions quota code | `L-B99A9384` |

### Cold-start mitigation ladder (cheapest first)

| Step | Effort | Effect |
|---|---|---|
| Raise memory | Config | Faster init and handler |
| Trim dependencies, bundle, lazy imports | Code | Smaller init |
| arm64 | Config + build | Cheaper, similar or faster |
| Reduce duration | Code | Fewer environments needed |
| SnapStart (Java, Python, .NET) | Config + hooks | Init replaced by restore |
| Provisioned concurrency (scheduled / auto scaled) | Config + cost | No cold starts within PC |
| Different compute (ECS/Fargate) for steady high-throughput | Re-platform | No per-request environments |

---

## Interview and Review Questions

1. **What happens during a Lambda cold start, and which part do you control?** — Sandbox, code
   download, runtime init, function init; you control package size, runtime, memory and init code.
2. **Reserved vs provisioned concurrency?** — Reserved isolates and caps; provisioned pre-initialises
   environments to remove cold starts.
3. **How fast does Lambda scale today?** — 1,000 concurrency per 10 seconds per function, up to the
   account quota (since 2023-11); the old 3,000/500-per-minute burst model is obsolete.
4. **2,000 req/s at 2 s duration — what concurrency, and what breaks first?** — 4,000; with defaults the
   1,000 account quota throttles, and it starves other functions.
5. **Why does `Duration` p99 look fine while users see slow requests?** — Init is excluded from
   `Duration`; check `@initDuration` or client-side latency.
6. **When is provisioned concurrency cheaper than on-demand?** — When utilisation is above roughly 60 %.
7. **What are SnapStart's uniqueness risks?** — Random seeds, IDs, connections and credentials frozen in
   the snapshot; regenerate in after-restore hooks.
8. **Does VPC attachment still cause slow cold starts?** — Not for ENIs since Hyperplane (2019); remaining
   delay is DNS/TLS/auth to dependencies, and egress requires NAT or endpoints.
9. **How do you cap SQS-triggered concurrency correctly?** — ESM `MaximumConcurrency`, not only reserved
   concurrency, to avoid throttled receives and early DLQ moves.
10. **What does reserved concurrency 0 do?** — Fully stops the function; must be reverted manually.
11. **Why can a DB-backed function cause a connection storm?** — Connections = concurrency × pool size;
    use RDS Proxy and pool size 1.
12. **Is INIT billed?** — Since 2025-08-01 yes for on-demand functions; previously not for managed
    runtimes with zip packages.
