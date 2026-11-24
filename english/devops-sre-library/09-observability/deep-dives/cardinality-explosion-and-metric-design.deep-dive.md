# Deep Dive: Cardinality Explosion & Metric Design

## How Cardinality Is Actually Computed

The cardinality of a metric is not the number of labels it has — it's the **product of the number of distinct values each label can take**, across every label attached to the metric:

```
cardinality = |values(label_1)| * |values(label_2)| * ... * |values(label_n)|
```

**Example:** `http_requests_total{method, status, service, instance}`

| Label | Distinct values |
|---|---|
| `method` | 4 |
| `status` | 6 |
| `service` | 20 |
| `instance` | 50 |
| **Theoretical maximum** | `4 * 6 * 20 * 50 = 24,000` distinct time series — with only four labels |

- **Adding a fifth label with only 3 distinct values** multiplies the total by 3, not by "one more label's worth" of anything fixed.
- **Consequence** — the multiplication is why cardinality growth is almost always far more dramatic than the number of labels added would naively suggest.

**Why this matters:** engineers reviewing a metric addition for cardinality risk routinely eyeball "how many labels does this have" rather than "what's the value-space of each label and what's the product."

- A single new label with unbounded or very high-cardinality values (a user ID, a request ID, a raw path) can multiply total series by orders of magnitude.
- The label *count* only went from four to five — the change looks trivial in a code review that doesn't explicitly reason about the multiplicative effect.

---

## The Specific Anti-Patterns

| Anti-pattern | Why it explodes cardinality | Correct alternative |
|---|---|---|
| Raw user ID / account ID as a label value | Unbounded, grows with every new user — millions of distinct values over the metric's lifetime | Keep user ID out of metrics entirely; attach it as a trace attribute or a structured log field |
| Request ID / trace ID as a label value | By definition unique per request — cardinality equals total request volume | Never label metrics with per-request identifiers; use exemplars (see `distributed-tracing-propagation.deep-dive.md`) to link a specific aggregated bucket to one representative trace instead |
| Raw URL path (including query string or path parameters) as a label value | `/orders/48213`, `/orders/48214`, ... each becomes a distinct label value — cardinality tracks total distinct resources ever requested | Normalize to a route template (`/orders/:id`) before attaching as a label — a routing-layer concern, not a per-resource one |
| Container/pod ID as a label value in a long-retention metric | Churns on every restart/rescheduling — cardinality grows unboundedly over time even if the *logical* service identity never changes | Label by stable logical identity (`service`, `deployment`) and let instance-level labels (`pod`, `instance`) exist only transiently, scoped to short retention where the churn is tolerable |
| Free-text error message as a label value | Effectively unbounded distinct strings, including ones with embedded dynamic data (a stack trace line number, an interpolated value) | Label by a small, enumerated `error_type` / `error_code` field; put the full message in a log line correlated by trace/request ID |

**Gotcha:** the underlying instinct behind all of these anti-patterns is usually good — wanting to debug a specific failing request quickly — but metrics are the wrong pillar for that granularity.

| Pillar | Designed for |
|---|---|
| Logs / traces | High-cardinality, per-entity detail — queried by filtering down to one entity at a time |
| Metrics | Pre-aggregation across *many* entities cheaply — the design assumption breaks down exactly when cardinality approaches request volume |

---

## The Operational Consequence

Every unique label-value combination is a distinct time series the TSDB must track in memory (for the active "head" block) and eventually persist to disk. The practical failure sequence:

1. **Memory growth**: each active series carries a fixed per-series overhead (series metadata, label set, in-memory chunk buffer) — commonly cited at roughly 1–3 KB resident per series depending on the TSDB and chunk encoding. A cardinality explosion directly multiplies memory consumption by however many new series were introduced.
2. **Query latency degradation**: queries that must scan more series (even ones ultimately aggregated away by `sum by (...)`) do more work per query — a query that used to touch 24,000 series now touches millions, even if the final output is the same handful of aggregated lines.
3. **Ingestion/WAL pressure**: more active series means more samples appended per scrape interval, increasing write-ahead-log volume and compaction cost.
4. **Full backend outage**: if memory growth exceeds the instance's configured limit (a Kubernetes pod memory limit, a host's available RAM), the process OOM-kills.
   - Blast radius — metrics ingestion and querying go down for **every** team sharing that Prometheus instance, not just the team that introduced the offending metric.
   - A cardinality explosion is one of the most common single-team-caused, whole-platform-impacting incidents in observability stacks precisely because metrics backends are typically shared infrastructure.

---

## Label Design Best Practices

- Treat every candidate label as a budget decision: ask "how many distinct values will this have, realistically, at scale" before adding it — not "does this value seem useful to filter by."
- Prefer labels with values from a small, closed, slowly-changing set (environment, region, service name, HTTP method, a small enumerated status/error category) — anything bounded in the tens or low hundreds is generally safe; anything in the thousands or unbounded is a hard stop.
- Push anything genuinely high-cardinality (user ID, request ID, full path, raw error text) to logs or trace attributes, and rely on correlation IDs (see `09-observability/observability.md`'s "Three Pillars Working Together") to pivot from an aggregated metric anomaly to the specific high-cardinality detail when actually debugging.
- Use recording rules to pre-aggregate a high-cardinality raw metric down to a bounded set of dimensions for dashboards/alerting, rather than querying the raw high-cardinality series repeatedly at read time.
- Enforce cardinality limits at the ingestion layer where the TSDB supports it (per-metric series limits, label value length limits) as a backstop against the inevitable case where review misses an anti-pattern before it reaches production.

---

## Worked Example: The Metric Addition That Silently 50x'd Memory Usage

A mid-size Prometheus instance was tracking roughly 183,000 active series company-wide, consuming approximately 550 MB of head-block memory (using the common rule-of-thumb figure of ~3 KB resident memory per active series).

A developer added a `user_id` label to a new `checkout_completed_total` counter, intending to let analytics "slice conversions by user" directly in Grafana. The metric already carried `method` (3 values) and `status` (4 values) — 12 existing combinations. The application had roughly 730,000 distinct active users in the retention window.

```
New series introduced = 12 (existing combos) * 730,000 (distinct user_id values)
                       ≈ 8,760,000 new series

Additional memory ≈ 8,760,000 * 3 KB ≈ 26.3 GB

Total instance memory requirement ≈ 550 MB + 26.3 GB ≈ 26.85 GB
Multiplier vs baseline ≈ 26.85 GB / 550 MB ≈ 49x
```

The Prometheus pod's configured memory limit (8 GB, sized for the previous 550 MB baseline with generous headroom) was exceeded within minutes of the new metric's rollout reaching full traffic, and the pod OOM-killed — taking down metrics ingestion and every dashboard/alert relying on that instance for roughly 40 minutes until the offending metric was identified and the deployment rolled back.

**Diagnosing it, step by step:**

```promql
# Confirm total head series jumped (compare current vs a known-good historical value)
prometheus_tsdb_head_series

# Identify which metric names are contributing the most series — the single highest-value
# diagnostic query for exactly this failure mode
topk(10, count by (__name__)({__name__=~".+"}))

# Symbol table size tracks the memory cost of unique label VALUE strings specifically —
# a sudden jump here (independent of head_series) points at a label with unusually
# long or numerous distinct string values, which is exactly what a raw ID label produces
prometheus_tsdb_symbol_table_size_bytes
```

- **Result** — the `topk` query immediately surfaces `checkout_completed_total` at ~8.76 million series versus every other metric sitting in the hundreds or low thousands.
- **Speed** — the offending metric is identifiable in seconds once the right query is known.
- **First response** — this diagnostic pattern (and the `/api/v1/status/tsdb` endpoint covered in `promql.deep-dive.md`) should be the first response to any "Prometheus memory usage suddenly spiked" page, rather than guessing from recent deploy history alone.

**Why this matters:** the fix (removing the `user_id` label and redirecting that analytics need to a log-based or warehouse-based query instead) is simple once found.

> **Key insight:** the expensive part of this failure mode is almost always detection, not remediation — cardinality-by-metric-name dashboards and alerting on `prometheus_tsdb_head_series` growth rate (not just absolute value) are worth having in place *before* the first cardinality incident, not built reactively during one.
