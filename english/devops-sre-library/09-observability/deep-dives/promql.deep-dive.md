# Deep Dive: PromQL

## Data Model Fundamentals

Every Prometheus time series is uniquely identified by a metric name plus a set of label key-value pairs — conceptually, the metric name is itself just a label (`__name__`) under the hood. A query selects a set of time series matching given criteria, and PromQL operators/functions transform that set.

```
http_requests_total{method="GET", status="200", instance="10.0.1.5:8080"}
```

This is one specific time series among potentially many sharing the `http_requests_total` metric name but differing in label values — understanding that a "metric" in casual conversation usually refers to an entire *family* of time series sharing a name but varying by labels is foundational to reading PromQL correctly.

---

## Instant Vectors vs Range Vectors

```promql
http_requests_total                    # instant vector: one value per matching series, at the queried instant
http_requests_total[5m]                # range vector: all samples for each matching series over the last 5 minutes
```

A range vector cannot be displayed/graphed directly or used in most arithmetic — it must be reduced to an instant vector via a function like `rate()`, `increase()`, `avg_over_time()`, etc. This instant-vs-range distinction is the first thing to internalize, since a large fraction of PromQL syntax errors for beginners stem from trying to use a range vector where an instant vector is expected or vice versa.

---

## `rate()` vs `increase()` vs raw counter subtraction

```promql
rate(http_requests_total[5m])        # per-second average rate of increase over the range
increase(http_requests_total[5m])    # total increase over the range (rate() * range duration, extrapolated)
```

**Counter resets** — `rate()` is specifically designed to handle a counter resetting to 0 (typically from a process restart) correctly:

- It detects a decrease between consecutive samples as a reset and adjusts the calculation accordingly, rather than producing a nonsensical negative rate.
- This is why `rate()` (or `increase()`, which is defined in terms of `rate()`) should always be used for counters instead of naive subtraction of raw values, which breaks silently across restarts.

**Why `rate()` needs at least 2 samples within the range, and why range length matters:**

- **Mechanic** — `rate()` computes its result from the first and last samples within the specified range, with extrapolation at the boundaries to estimate the rate across the full window even if samples don't align exactly with the window edges.
- **Too-short range** — shorter than roughly 4x your scrape interval risks having too few samples for a statistically meaningful rate calculation.
- **Zero or one sample** — Prometheus produces `NaN` or simply no result.
- **Rule** — the common guidance "use a range at least 4x your scrape interval" directly follows from this mechanic.

```promql
# WRONG for counters, breaks on restart:
http_requests_total - http_requests_total offset 5m

# CORRECT:
rate(http_requests_total[5m])
```

---

## Aggregation Operators and `by`/`without`

```promql
sum(rate(http_requests_total[5m])) by (status)
avg(rate(http_requests_total[5m])) without (instance)
```

| Clause | Labels kept | Effect |
|---|---|---|
| `sum by (status)` | Only `status` | Groups series by `status`, summing within each group — collapses `instance`, `method`, and any other unlisted label; one output series per unique `status` value |
| `without (instance)` | All labels *except* the listed ones | The inverse — `instance` collapsed, everything else preserved as distinct grouping keys |

**Gotcha — forgetting `by`/`without` entirely collapses to a single series:** `sum(rate(http_requests_total[5m]))` with no `by`/`without` clause aggregates across **every** label, producing exactly one output series.

- **Typical case** — someone wants per-status or per-endpoint breakdowns but forgets the grouping clause.
- **Symptom** — silently getting an aggregate total instead of the intended breakdown, with no error, just a less useful (and easy to miss) result.

---

## Vector Matching: One-to-One vs Many-to-One

```promql
# One-to-one: both sides must have exactly matching label sets (after any `on`/`ignoring` adjustment)
node_filesystem_avail_bytes / node_filesystem_size_bytes

# Many-to-one: use group_left/group_right when one side has a label the other doesn't
http_requests_total * on(instance) group_left(datacenter) node_info
```

- **Default** — binary operations between two instant vectors match series by their label sets, requiring an **exact** label match (one-to-one).
- **When cardinality differs intentionally** — e.g. joining a per-request metric against a per-instance "info" metric that has extra labels like `datacenter` the request metric doesn't.
- **`group_left`/`group_right`** — explicitly tell PromQL which side is the "many" side, and which extra labels from the "one" side should be copied onto the result.

**Why this trips people up:** a vector match fails silently (an empty result, no error) when label sets don't align exactly as expected — e.g. a stray extra label on one side that the other doesn't have, breaking the default exact-match requirement.

| Fix | Meaning |
|---|---|
| `on(...)` | Explicitly specify which labels must match, ignoring all others |
| `ignoring(...)` | Specify which labels to exclude from the matching requirement |

> **Key insight:** this is one of the most common sources of "my PromQL query returns nothing and I can't figure out why" — the fix is almost always `on(...)` or `ignoring(...)`.

```promql
# Explicit: match only on 'instance', ignore all other label differences
sum by (instance) (rate(http_requests_total{status="200"}[5m])) / on(instance) sum by (instance) (rate(http_requests_total[5m]))
```

---

## Histogram Quantile Calculation

```promql
histogram_quantile(0.99, sum(rate(http_request_duration_seconds_bucket[5m])) by (le))
```

`histogram_quantile()` performs **linear interpolation within the bucket** containing the target quantile — it does NOT give you the exact p99 value, but an estimate whose accuracy depends entirely on bucket boundary granularity near the quantile of interest.

- **Example** — buckets `[0.1, 0.5, 1, 5, +Inf]`, actual p99 latency 0.3s: `histogram_quantile` interpolates *within* the `0.1-0.5` bucket, assuming a uniform distribution of observations within that bucket.
- **Where it goes wrong** — if the real distribution is skewed within that bucket (e.g. most observations near 0.1, a long tail toward 0.5), the interpolated estimate can be meaningfully wrong.

**Practical implication for instrumentation**: bucket boundaries should be chosen with enough resolution near your actual SLO thresholds specifically — if your SLO is "p99 under 300ms," having a bucket boundary near 300ms (not just coarse buckets at 100ms/1s/10s) is essential for `histogram_quantile` to produce a trustworthy estimate near the threshold that actually matters for your alerting.

```promql
# Aggregating histograms across instances BEFORE computing the quantile — this is why histograms (not summaries) are needed
histogram_quantile(0.99, sum(rate(http_request_duration_seconds_bucket[5m])) by (le, service))
```

**Order of operations** — critical:

1. `sum by (le, ...)` happens **before** `histogram_quantile` is applied.
2. It must preserve the `le` (less-than-or-equal, the bucket boundary label) dimension.
3. You're summing the *raw bucket counts* across instances first — a valid operation, since counts are additive.
4. The quantile is then computed once from the combined, aggregated bucket counts.

> **Key insight:** this is the mechanical reason histograms aggregate correctly across instances while summaries don't.

---

## Subqueries

```promql
max_over_time(rate(http_requests_total[5m])[1h:1m])
```

- **What it does** — a subquery (`[range:resolution]`) evaluates the inner expression repeatedly at the given resolution over the given range, producing a range vector of the *results* of that inner expression.
- **This example** — evaluates the 5-minute `rate(...)` every 1 minute over the last hour, then takes the max of those values.
- **Cost** — powerful but computationally expensive (effectively re-running the inner query many times).

**Gotcha:** subqueries are a common source of slow dashboard queries or even query timeout/OOM issues on a Prometheus server if used carelessly on high-cardinality or long-range queries — use them deliberately, not as a default pattern.

---

## Common Query Patterns for SRE Work

```promql
# Error rate as a percentage
100 * sum(rate(http_requests_total{status=~"5.."}[5m])) / sum(rate(http_requests_total[5m]))

# Apdex-style satisfaction score (requires appropriately bucketed histogram)
(sum(rate(http_request_duration_seconds_bucket{le="0.3"}[5m])) + sum(rate(http_request_duration_seconds_bucket{le="1.2"}[5m]))) / 2 / sum(rate(http_request_duration_seconds_count[5m]))

# Predict disk full time (linear regression over the last 6 hours, projected 4 hours forward)
predict_linear(node_filesystem_avail_bytes[6h], 4 * 3600) < 0

# Detecting a restart (the start timestamp changed; resets() only sees decreases)
changes(process_start_time_seconds[1h]) > 0
```

`predict_linear()` is specifically useful for proactive capacity alerting (disk filling up, memory trending toward exhaustion) — it fits a linear regression to the range vector's samples and projects forward, letting you alert on "will breach threshold within N hours at current trend" rather than only "has already breached threshold," providing lead time for a human (or automation) to intervene before an actual outage.

---

## Performance Considerations: Cardinality and Query Cost

Every unique label combination is a distinct time series Prometheus must track in memory and on disk — query cost (and memory usage for the Prometheus server itself) scales with the number of series a query must touch, not just the time range.

- **Unfiltered query** — `sum(rate(http_requests_total[5m]))` with no label filter touches every series for that metric name across every instance/label combination ever scraped (within the retention window).
- **Filtered query** — adding specific label filters (`{service="checkout"}`) before aggregation dramatically reduces the working set the query engine must process.
- **Double benefit** — a correctness practice (avoiding accidental over-aggregation) and a performance practice (avoiding unnecessarily expensive queries) simultaneously.

```bash
curl http://localhost:9090/api/v1/status/tsdb    # shows cardinality statistics: top metrics by series count, top labels by cardinality contribution
```

This endpoint is the standard first stop when diagnosing "why is my Prometheus server using so much memory / why are my queries slow" — it directly identifies which specific metrics or labels are contributing disproportionately to overall series cardinality, letting you target the actual source of a cardinality problem rather than guessing.
