# Observability

## Table of Contents
- [The Three Pillars](#the-three-pillars)
- [Metrics](#metrics)
- [Prometheus Architecture](#prometheus-architecture)
- [Logs](#logs)
- [Structured Logging](#structured-logging)
- [Distributed Tracing](#distributed-tracing)
- [The Three Pillars Working Together](#the-three-pillars-working-together)
- [SLIs, SLOs, and Error Budgets](#slis-slos-and-error-budgets)
- [Alerting Design](#alerting-design)
- [Dashboards](#dashboards)
- [OpenTelemetry](#opentelemetry)
- [Common Production Failure Patterns](#common-production-failure-patterns)

---

## The Three Pillars

| Pillar | Answers | Cardinality | Storage cost |
|---|---|---|---|
| Metrics | "How much / how many / how fast, over time?" | Low-moderate (aggregated) | Low per-datapoint, compounds with cardinality |
| Logs | "What exactly happened, in detail?" | Unbounded (full event detail) | High per-event |
| Traces | "Where did time go across this specific request, across services?" | High (per-request) | High per-trace |

**Gotcha:** treating these as independent, siloed tools (separate dashboards, no correlation) loses most of their combined value — the real power is correlation: a metric anomaly (latency spike) should let you pivot to traces for that time window (which specific requests were slow, across which services) and from a specific trace to the exact logs for that request — see "Three Pillars Working Together" below.

---

## Metrics

A metric is a numeric measurement aggregated over time, typically with associated labels/dimensions (tags).

| Metric type | Behavior | Example |
|---|---|---|
| Counter | Monotonically increasing, resets only on restart | Total HTTP requests served |
| Gauge | Can go up or down, represents a current value | Current memory usage, queue depth |
| Histogram | Buckets observations into configurable ranges, enables percentile estimation | Request latency distribution |
| Summary | Similar to histogram but computes quantiles client-side, not aggregatable across instances the same way | Request latency (less commonly preferred over histogram for aggregation reasons) |

```
# Prometheus exposition format
http_requests_total{method="GET",status="200"} 15420
http_request_duration_seconds_bucket{le="0.1"} 9200
http_request_duration_seconds_bucket{le="0.5"} 14800
http_request_duration_seconds_bucket{le="+Inf"} 15420
```

**Gotcha — Histogram vs Summary, the interview-relevant distinction:**

| | Summary | Histogram |
|---|---|---|
| Where quantiles are computed | Client side, per instance | Server side, from bucket counts |
| Aggregatable across instances | **No** — averaging multiple p99s does not produce a correct overall p99 | **Yes** — sum the bucket counts, then compute the quantile from the aggregated buckets |
| Per-instance precision | Sometimes more precise | Bounded by bucket layout |

> **Key insight:** histograms are strongly preferred for any metric you'll need to aggregate across a fleet — virtually all production latency monitoring.

---

## Prometheus Architecture

Prometheus uses a **pull-based** model: the Prometheus server scrapes HTTP endpoints exposing metrics in its text-based exposition format, rather than applications pushing metrics to a central collector.

```yaml
scrape_configs:
  - job_name: 'web-app'
    kubernetes_sd_configs:
      - role: pod
    relabel_configs:
      - source_labels: [__meta_kubernetes_pod_annotation_prometheus_io_scrape]
        action: keep
        regex: true
```

**Comparison — pull vs push metrics models:**

| | Pull (Prometheus) | Push (StatsD, some cloud-native metrics) |
|---|---|---|
| Discovery | Prometheus needs to know what to scrape (service discovery) | Targets push to a known collector endpoint, no discovery needed on the collector side |
| Target liveness signal | Implicit — a scrape failure is itself a health signal ("target down") | Must be inferred separately (absence of expected pushes) |
| Short-lived jobs | Problematic (job may finish before being scraped) — mitigated via Pushgateway | Natural fit — job pushes its result and exits |
| Network direction | Monitoring system reaches into the target's network | Target reaches out to the monitoring system (easier through NAT/firewalls in some topologies) |

**Gotcha:** the Prometheus Pushgateway is explicitly NOT a general solution for making push-based metrics work with Prometheus' pull model — it's narrowly intended for short-lived batch jobs that would otherwise never be scraped before completing; using it as a general-purpose push gateway for long-running services defeats Prometheus' target-liveness-via-scrape-failure signal and is explicitly discouraged by Prometheus' own documentation.

```bash
promtool check config prometheus.yml
promtool query instant http://localhost:9090 'up == 0'    # currently-down targets
curl http://localhost:9090/api/v1/targets                  # scrape target health
```

**Federation and long-term storage:**

- **Limit** — a single Prometheus instance's local storage isn't designed for very long retention or global multi-cluster aggregation.
- **Thanos, Cortex, Mimir** — extend Prometheus with long-term object-storage-backed retention and global query federation across many Prometheus instances.
- **What stays the same** — the core scrape/PromQL model that applications and dashboards already depend on; only the single-instance scalability/durability limits are addressed.

---

## Logs

Raw log lines (unstructured) vs structured (JSON or key-value) logging represents a fundamental trade-off between human readability at the terminal and machine queryability at scale.

```
# Unstructured
2026-10-31 14:23:01 ERROR Failed to process order 12345 for user 67890: connection timeout

# Structured (JSON)
{"timestamp":"2026-10-31T14:23:01Z","level":"error","event":"order_processing_failed","order_id":12345,"user_id":67890,"error":"connection timeout"}
```

**Gotcha:** unstructured logs require regex-based parsing at the log aggregation layer to extract queryable fields — fragile, and it breaks silently on format changes.

| | Unstructured | Structured |
|---|---|---|
| When parsing happens | Read time — fields reverse-engineered from text | Write time — where the context for correct field extraction is actually available |
| Terminal readability | Pleasant to eyeball | Less pleasant |
| Queryability at scale | Fragile regex | Reliable fields |

> **Key insight:** moving parsing to write time is the single biggest reason structured logging has become close to universal practice in modern systems.

---

## Structured Logging

```python
import structlog
log = structlog.get_logger()
log.info("order_processed", order_id=12345, user_id=67890, duration_ms=45)
```

Key design principles:

- **Consistent field naming** — an `order_id` field should always be named and typed identically everywhere it appears in the codebase, enabling reliable cross-cutting queries.
- **Correlation IDs on every line** — propagated through every log line in a request's lifecycle, enabling "show me every log line for this one request" queries across services.
- **No high-cardinality unbounded fields as indexed dimensions** — logging a full stack trace is fine as log content, but don't make it a separate indexed field the way you would an `order_id`.

**Correlation/trace ID propagation** is the critical link between logs and traces (see Three Pillars Working Together) — every log statement within a request's processing should include the same trace ID, enabling direct pivoting from "I see this trace is slow" to "show me every log line associated with that exact trace ID, across every service it touched."

**Gotcha:** one service that logs without the trace ID breaks the "every log line for this request" query for its whole segment of the request path.

---

## Distributed Tracing

A trace represents a single request's journey across a distributed system, composed of **spans** — each span representing one unit of work (an API call, a database query, a function call) with a start time, duration, and parent-child relationship to other spans.

```
Trace: checkout-request-abc123
├── span: api-gateway (50ms)
│   └── span: order-service.create_order (45ms)
│       ├── span: order-service -> inventory-service (RPC) (20ms)
│       │   └── span: inventory-service.check_stock (18ms)
│       │       └── span: inventory-service -> postgres query (12ms)
│       └── span: order-service -> payment-service (RPC) (22ms)
│           └── span: payment-service.charge (20ms)
```

**Context propagation** — what stitches spans from independently-instrumented services into a single coherent trace:

- **What is passed** — a trace ID and parent span ID across process/network boundaries.
- **How** — typically via HTTP headers like `traceparent` in the W3C Trace Context standard.
- **Where it must happen** — every hop, including through message queues, not just synchronous RPC calls.
- **Failure mode** — miss one boundary and the trace breaks into disconnected fragments at that point.

```
traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
             ^^ version  ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^ trace-id  ^^^^^^^^^^^^^^^^ parent-span-id  ^^ flags
```

**Sampling** is necessary at scale — tracing every single request at full detail in a high-throughput system is often cost-prohibitive (storage, processing overhead) — see the dedicated deep-dive for head-based vs tail-based sampling trade-offs.

**Gotcha:** async hops (queues, background jobs) are the most common place propagation is silently dropped.

---

## The Three Pillars Working Together

```
1. A latency SLO alert fires (metrics) for the checkout service.
2. You query metrics further: is this a specific endpoint, a specific region, correlated with a deploy?
3. You pivot to traces: filter traces for the checkout service in the affected time window,
   sorted by duration, to find the slowest representative traces.
4. A specific trace shows the bulk of latency is in a single span: "inventory-service -> postgres query."
5. You pivot to logs: using the trace ID from that specific trace, fetch every log line
   tagged with that trace ID, revealing the actual query being run and an unexpected
   lock-wait warning logged by the database driver.
6. Root cause identified: a lock contention issue on a specific table, visible only by
   correlating all three pillars — metrics flagged WHEN, traces narrowed down WHERE,
   logs revealed WHAT exactly happened.
```

This workflow — metrics for detection, traces for localization, logs for detailed root cause — is the practical reason mature observability platforms (Grafana with Loki+Tempo+Mimir, Datadog, Honeycomb) invest heavily in cross-pillar correlation (shared trace IDs/exemplars linking metrics directly to the traces that contributed to a given data point) rather than treating the three pillars as separate tools requiring manual correlation by a human.

**Gotcha:** the pivot chain only works if trace IDs are present in both exemplars and log lines — one missing link forces manual correlation.

---

## SLIs, SLOs, and Error Budgets

(Full mathematical treatment in the dedicated deep-dive.) 

| Term | Definition |
|---|---|
| SLI (Service Level Indicator) | A measured metric representing user-experienced service behavior (e.g. the proportion of requests served successfully within 300ms) |
| SLO (Service Level Objective) | A target value/range for an SLI over a time window (e.g. 99.9% of requests succeed within 300ms, measured over 28 days) |
| SLA (Service Level Agreement) | A contractual commitment, typically with financial/business consequences for breach, usually set looser than the internal SLO to provide margin |
| Error budget | The allowed amount of "unreliability" implied by the SLO (100% - SLO target) — a 99.9% SLO allows a 0.1% error budget over the measurement window |

```promql
# Example SLI query: proportion of successful requests over 5 minutes
sum(rate(http_requests_total{status!~"5.."}[5m])) / sum(rate(http_requests_total[5m]))
```

**Gotcha:** choosing an SLI that doesn't actually reflect user experience (e.g. server-side average latency when the user-impacting metric is actually client-perceived latency including network/CDN time) produces an SLO that can look perfectly healthy while users are actually unhappy — SLIs should be measured as close to the user's actual experience as practically possible, not merely what's easiest to instrument server-side.

---

## Alerting Design

**Alert on symptoms (user-facing impact), not causes** — alerting directly on "CPU is at 85%" produces noise (CPU might be fine at 85% for this workload) and misses real problems (a service can be failing user requests while all underlying resource metrics look nominal, e.g. a downstream dependency timing out). Alerting on SLO burn rate (how fast the error budget is being consumed) directly ties alerts to actual user impact.

```yaml
# Multi-window burn rate alert (reduces both false positives and detection latency)
- alert: HighErrorBudgetBurn
  expr: |
    (
      sum(rate(http_requests_total{status=~"5.."}[1h])) / sum(rate(http_requests_total[1h])) > (14.4 * 0.001)
      and
      sum(rate(http_requests_total{status=~"5.."}[5m])) / sum(rate(http_requests_total[5m])) > (14.4 * 0.001)
    )
  for: 2m
```

**Gotcha:** a single-window burn-rate alert has to trade one weakness for another — a short window is noisy from brief blips, a long window (e.g. 1 hour) still catches severe outages quickly but keeps firing long after recovery — multi-window alerting (requiring both a long window AND a short window to simultaneously show elevated burn rate) is the standard pattern (popularized by Google's SRE workbook) balancing fast detection of severe issues against false-positive suppression for transient noise.

---

## Dashboards

**Gotcha:** dashboards with dozens of panels showing every conceivable metric are frequently *less* useful during an incident than a small, curated set:

- **RED method** — Rate, Errors, Duration — for request-driven services.
- **USE method** — Utilization, Saturation, Errors — for resources, see `01-linux-systems`.
- **Test** — a dashboard someone has to hunt through during a 2am incident wasn't actually designed for incident response, just for general visibility.

| Method | Applies to | Metrics |
|---|---|---|
| RED | Services/request-driven workloads | Rate, Errors, Duration |
| USE | Resources (CPU, disk, network) | Utilization, Saturation, Errors |

---

## OpenTelemetry

OpenTelemetry (OTel) is a vendor-neutral instrumentation standard and set of SDKs/APIs unifying metrics, logs, and traces under one specification and one set of client libraries — addressing the historical fragmentation where each observability vendor required its own proprietary instrumentation SDK, locking applications into a specific backend.

```
Application (instrumented with OTel SDK)
   -> OTel Collector (receives, processes, batches, routes telemetry)
       -> Backend A (Prometheus, for metrics)
       -> Backend B (Tempo/Jaeger, for traces)
       -> Backend C (Loki, for logs)
```

The **OTel Collector** acts as a vendor-agnostic intermediary — applications instrument once against the OTel API/SDK, and the Collector's configuration (not application code) determines where telemetry actually ends up, enabling backend migration (switching observability vendors) without re-instrumenting application code, a significant reduction in vendor lock-in compared to the pre-OTel landscape of proprietary agent SDKs.

```yaml
# OTel Collector config excerpt
receivers:
  otlp:
    protocols: { grpc: {}, http: {} }
exporters:
  prometheus: { endpoint: "0.0.0.0:8889" }
  otlp_grpc/tempo: { endpoint: "tempo:4317", tls: { insecure: true } }   # TLS is required by default
processors:
  batch: {}
service:
  pipelines:
    metrics: { receivers: [otlp], processors: [batch], exporters: [prometheus] }
    traces: { receivers: [otlp], processors: [batch], exporters: [otlp_grpc/tempo] }
```

**Gotcha:** a component defined under `receivers`/`processors`/`exporters` but not listed in a `service.pipelines` entry is inactive — telemetry silently goes nowhere.

---

## Common Production Failure Patterns

- **Cardinality explosions** — adding a high-cardinality label to a metric (a raw user ID, a full URL with query parameters, a container ID that changes on every restart) can multiply the number of unique time series by orders of magnitude.
  - Effect: Prometheus memory usage and query latency degrade severely, or the server crashes outright.
  - One of the most common self-inflicted Prometheus production incidents — most Prometheus-compatible systems provide cardinality-limiting safeguards specifically because of how common this mistake is.
- **Alert fatigue from poorly tuned thresholds**: alerts that fire frequently for non-actionable conditions train on-call engineers to ignore or snooze alerts reflexively, directly undermining incident detection when a genuine issue occurs — see `10-incident-management` for the organizational dimension of this problem.
- **Missing correlation IDs breaking cross-service debugging**: a service that doesn't propagate (or worse, doesn't even accept/forward) an incoming trace/correlation ID breaks the chain described in "Three Pillars Working Together" at exactly that service boundary, forcing manual, time-consuming correlation during incidents.
- **Dashboard/alert drift from actual SLOs**: dashboards and alerts configured once and never revisited as the system evolves (new endpoints, changed traffic patterns, deprecated metrics still being alerted on) accumulate stale, misleading, or simply broken monitoring over time — periodic review of alerting/dashboard relevance is as important as initial setup.
- **Sampling bias hiding rare but severe issues**: aggressive head-based trace sampling (sampling decided before knowing the outcome) can systematically under-sample exactly the rare, severe, slow requests that matter most for debugging tail-latency issues — see the distributed-tracing-propagation deep-dive for tail-based sampling as the mitigation.

**Gotcha:** every pattern above is silent at first — none of them page until the damage is done, so they need periodic review, not just alerts.
