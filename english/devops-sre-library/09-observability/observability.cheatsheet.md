# Observability — Cheatsheet

## Three Pillars

| Pillar | Answers | Cardinality |
|---|---|---|
| Metrics | How much/fast over time | Low-moderate |
| Logs | What exactly happened | Unbounded |
| Traces | Where time went, cross-service | High (per-request) |

## Metric Types

| Type | Behavior | Example |
|---|---|---|
| Counter | Monotonic increase | Total requests |
| Gauge | Up or down | Current memory, queue depth |
| Histogram | Bucketed, aggregatable quantiles | Latency distribution |
| Summary | Client-side quantiles, NOT aggregatable | Per-instance latency (rarely preferred) |

**Histogram > Summary for fleet-wide aggregation** — bucket counts sum correctly; summary quantiles don't.

## Pull vs Push Metrics

| | Pull (Prometheus) | Push (StatsD) |
|---|---|---|
| Discovery | Needed on collector side | Not needed |
| Target-down signal | Implicit (scrape failure) | Must infer separately |
| Short-lived jobs | Needs Pushgateway | Natural fit |

## SLI / SLO / SLA / Error Budget

| Term | Definition |
|---|---|
| SLI | Measured metric of user experience |
| SLO | Target for an SLI over a window |
| SLA | Contractual, looser than SLO, has consequences |
| Error budget | 100% - SLO target |

## RED vs USE Method

| Method | For | Metrics |
|---|---|---|
| RED | Services | Rate, Errors, Duration |
| USE | Resources | Utilization, Saturation, Errors |

## Trace Context (W3C traceparent)

```
00-<trace-id>-<parent-span-id>-<flags>
```

## OpenTelemetry Pipeline

```
App (OTel SDK) -> OTel Collector -> [Prometheus | Tempo/Jaeger | Loki]
```

Instrument once, route via Collector config — avoids vendor lock-in.

## Commands Quick Reference

| Command | Purpose |
|---|---|
| `promtool check config` | Validate Prometheus config |
| `promtool query instant ... 'up==0'` | Find down targets |

## Gotchas (one-liners)

- Summary quantiles can't be aggregated across instances — use Histograms for fleet-wide latency.
- Pushgateway is for short-lived batch jobs ONLY, not general push-metrics.
- Unstructured logs need fragile regex parsing — structured logging moves parsing to write-time.
- Missing/dropped correlation IDs break cross-service log/trace pivoting at that boundary.
- Alert on symptoms (SLO burn rate), not raw causes (CPU%) — ties alerts to real user impact.
- Single-window burn-rate alerts are either noisy (short) or slow to reset (long) — use multi-window.
- High-cardinality labels (user ID, full URL, ephemeral container ID) → cardinality explosion, can crash Prometheus.
- Dashboards with dozens of panels are often LESS useful during incidents than a curated RED/USE view.
- Head-based sampling can systematically miss rare severe/slow requests — tail-based sampling mitigates this.
