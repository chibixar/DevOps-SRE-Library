# Deep Dive: Dashboard Design Principles

## RED and USE: The Two Canonical Organizing Principles

**RED** (Rate, Errors, Duration) organizes dashboards around request-driven services — anything that handles discrete units of work (HTTP requests, RPC calls, queue messages):

| Signal | Question answered | Example query |
|---|---|---|
| Rate | How much traffic is this service handling right now? | `sum(rate(http_requests_total[5m]))` |
| Errors | What fraction of that traffic is failing? | `sum(rate(http_requests_total{status=~"5.."}[5m])) / sum(rate(http_requests_total[5m]))` |
| Duration | How long is each unit of work taking? | `histogram_quantile(0.99, sum(rate(http_request_duration_seconds_bucket[5m])) by (le))` |

**USE** (Utilization, Saturation, Errors) organizes dashboards around finite resources (CPU, memory, disk, network, connection pools) — a method originally formalized for systems performance analysis (full treatment in `01-linux-systems/linux-systems.md`'s performance troubleshooting methodology section):

| Signal | Question answered |
|---|---|
| Utilization | How busy is this resource, as a fraction of its capacity? |
| Saturation | Is work queuing up waiting for this resource (beyond what utilization alone shows)? |
| Errors | Is the resource itself producing errors (not application-level errors — resource-level: disk I/O errors, dropped network packets)? |

**Why this matters as the organizing split, not just a checklist:**

| Method | Question it answers |
|---|---|
| RED | Is the *service* healthy from the perspective of the work it's doing? |
| USE | Is the *infrastructure underneath* the service running out of room? |

- **Different failure classes** — they require different data, and a dashboard that only covers one can miss the other entirely.
- **Example** — a service can look perfectly healthy on RED metrics (normal rate, low error percentage, acceptable p99 duration) while a critical dependency's CPU utilization is at 95% and about to tip into saturation.
- **Consequence** — RED alone wouldn't surface that until it actually manifests as degraded duration or errors, by which point the incident has already started rather than being caught as a leading indicator.

---

## "One Dashboard Per On-Call Decision" vs the Sprawling Dashboard

**Gotcha:** the most common dashboard anti-pattern is not "too few panels" — it's a single dashboard accumulating 30-50 panels over time as different engineers add "just one more useful graph."

- **End state** — the dashboard requires genuine effort to parse even by someone who built it, let alone an unfamiliar on-call engineer during a 3am page.
- **Why it ratchets** — removing an old panel feels riskier than adding a new one (what if someone still needs it), so dashboards ratchet toward sprawl monotonically unless actively curated.

The corrective design philosophy: build each dashboard around **one specific on-call decision** it needs to support, not around "everything we might ever want to know about this service":

```
Bad: "Checkout Service Dashboard" — 42 panels covering every metric the team has ever
     instrumented, in no particular priority order, requiring scrolling and interpretation
     to find anything relevant during an active incident.

Better: split into purpose-built dashboards —
  - "Checkout Service — Is It Healthy Right Now" (RED, ~6 panels, the first thing opened
    during a page)
  - "Checkout Service — Dependency Health" (USE for each critical downstream: DB connection
    pool, cache hit rate, payment-provider latency)
  - "Checkout Service — Deploy Correlation" (request rate/error rate/duration overlaid with
    deploy markers, used specifically to answer "did the last deploy cause this")
  - "Checkout Service — Capacity Planning" (longer-range trends, growth rate, headroom —
    explicitly NOT an incident-response dashboard, reviewed on a different cadence entirely)
```

Each of these answers one specific question a specific person needs answered in a specific moment — the on-call engineer paged at 3am needs the first dashboard in under 10 seconds of looking at it, not a general-purpose reference requiring active search.

---

## Visual Thresholds: "Is This Bad" Must Be Immediately Legible

A panel showing a raw number or a line graph with no visual reference for "what does bad look like" forces the viewer to supply that judgment from memory, under pressure, which is exactly when judgment is least reliable. Effective panels encode the threshold directly into the visualization:

- A latency panel with a horizontal threshold line at the SLO target (e.g. 300ms) so a line crossing above it is immediately, visually obvious — not something requiring mental comparison against a remembered number.
- Color-coded single-stat panels (green/yellow/red bands tied to actual SLO/alerting thresholds, not arbitrary default color scales) so a glance tells you severity without reading the exact number first.
- Error-rate panels scaled appropriately (a 0-100% y-axis makes a genuine 2% error rate spike visually unremarkable — a y-axis scaled to the SLO's actual error budget range, e.g. 0-1%, makes the same spike visually dramatic and correctly alarming).

**Why this matters:** a dashboard's value during an incident is almost entirely a function of how fast a stressed, possibly-unfamiliar-with-this-specific-service human can extract "is this the problem, yes or no" — a technically complete but visually neutral dashboard (accurate data, no threshold context) forces exactly the kind of careful reading and mental math that incident pressure degrades the most.

---

## Alert-to-Dashboard Linking

An alert that fires with no direct link to the relevant dashboard/panel forces the responder to manually navigate and reconstruct "which dashboard shows this" during the exact moment speed matters most — a solvable, mechanical gap that's nonetheless extremely common in practice.

```yaml
- alert: CheckoutHighErrorRate
  expr: sum(rate(http_requests_total{service="checkout",status=~"5.."}[5m])) / sum(rate(http_requests_total{service="checkout"}[5m])) > 0.05
  annotations:
    summary: "Checkout error rate above 5%"
    dashboard: "https://grafana.internal/d/checkout-health?var-service=checkout&from=now-1h&to=now"
    runbook: "https://wiki.internal/runbooks/checkout-high-error-rate"
```

**Gotcha:** a static dashboard link (no time-range or variable templating) still requires the responder to manually adjust the time window and filter to the right service once they land on the dashboard.

| Link type | What the responder still does by hand |
|---|---|
| Static link | Adjust time window, select service/instance |
| Templated deep link (time range centered on the alert's firing time, service/instance variables pre-selected from the alert's own labels) | Nothing — the manual step is removed entirely |

> **Key insight:** templating is a small implementation detail with outsized value precisely because it's exercised under time pressure, every single time that alert fires.

---

## Worked Example: Critiquing and Redesigning a Bad Dashboard

**The bad dashboard**, as inherited: "API Platform Overview," 38 panels, no sections, ordered roughly by whenever each panel was added over the past two years. Panels include:

- **CPU per pod** — 12 separate panels, one per pod, rather than aggregated.
- **Total request count** — no error breakdown.
- **Raw memory usage in bytes** — no threshold context, no indication of the pod's actual memory limit for comparison.
- **Three latency panels** — three different percentiles added by three different engineers at different times, with no explanation of which one is authoritative.
- **Dead panels** — several reference a metric that was deprecated eight months ago and now render "No data."

**Diagnosis against RED/USE:**

- No clear RED panel set exists — error rate isn't visualized as a percentage anywhere (just a raw error count, which doesn't indicate severity without knowing total traffic volume for context).
- The 12 per-pod CPU panels are a USE utilization signal, but fragmented in a way that prevents answering "is the *service* under CPU pressure" at a glance — a single aggregated CPU-utilization-by-service panel (with per-pod breakdown available via drill-down, not as 12 permanent top-level panels) answers the actual on-call question far faster.
- No saturation signal exists at all for any resource (no connection pool queue depth, no CPU run-queue/throttling metric) — a service could be visibly CPU-throttled (via cgroup CFS throttling, see `01-linux-systems` for the mechanics) with no panel surfacing it.
- Stale panels referencing deprecated metrics are actively harmful, not just unhelpful — a responder seeing "No data" has to independently determine whether that's a real outage signal (the exporting service is down) or simply a dead panel, wasting time on a question the dashboard itself should never have raised.

**Redesign**, applied directly:

```
"API Platform — Health" (RED, incident-response dashboard, opened first):
  - Request rate (sum, by service)
  - Error rate % (not raw count — scaled 0-5% y-axis matching the SLO's actual budget range,
    with a threshold line at the alerting burn-rate threshold)
  - p50/p99 latency (one authoritative pair, histogram-quantile based, with an SLO threshold
    line at 300ms)

"API Platform — Resource Saturation" (USE, dependency/infra-focused, linked from the Health
  dashboard, not merged into it):
  - CPU utilization % by service (aggregated; per-pod available via "view by pod" toggle,
    not as permanent separate panels)
  - CFS throttling events (saturation signal, previously entirely absent)
  - Memory usage as % of configured limit (not raw bytes — percentage against the actual
    limit makes "how close to OOM" immediately legible)
  - DB connection pool utilization and queue depth
```

What the redesign does:

- **Cuts** 38 panels down to roughly 7 across two purpose-built dashboards.
- **Removes** every dead/deprecated panel.
- **Converts** every raw-number panel into a threshold-relative or percentage-relative one.
- **Separates** the RED-incident-response concern from the USE-infrastructure-capacity concern into dashboards serving genuinely different decisions, rather than one undifferentiated dump.

> **Key insight:** this is the "one dashboard per on-call decision" principle applied directly — not dashboard design as "add every metric anyone might want."
