# Deep Dive: SLO & Error Budget Math

## The Core Formula

An error budget is the complement of the SLO target, expressed as an allowed quantity of "bad events" (errors, or time out of SLO) over a measurement window:

```
Error Budget (fraction) = 1 - SLO target

Example: SLO = 99.9% availability
Error Budget = 1 - 0.999 = 0.001 = 0.1%
```

Over a 30-day (43,200 minute) window at 99.9%:

```
Allowed downtime = 43,200 minutes * 0.001 = 43.2 minutes per 30 days
```

This is the standard "nines table" interview question — being able to derive it on the spot (not just recite memorized values) demonstrates real understanding:

| SLO | Error budget | Downtime per 30 days | Downtime per year |
|---|---|---|---|
| 99% | 1% | 7.2 hours | 3.65 days |
| 99.9% | 0.1% | 43.2 minutes | 8.76 hours |
| 99.95% | 0.05% | 21.6 minutes | 4.38 hours |
| 99.99% | 0.01% | 4.32 minutes | 52.56 minutes |
| 99.999% | 0.001% | 25.9 seconds | 5.26 minutes |

---

## Request-Based vs Time-Based SLOs

**Time-based**: the service is either "up" or "down" at any instant, and the SLO measures the proportion of time it was up (the classic "availability percentage" framing above).

**Request-based**: the SLI is the proportion of *requests* that succeeded (met the latency/correctness bar), not proportion of *time* the service was nominally available:

```
SLI = (successful requests) / (total requests), over the measurement window
```

**Why request-based is generally preferred for modern services:**

| Scenario (constant traffic) | Time-based view (binary up/down) | Request-based view |
|---|---|---|
| 100% of traffic failing for 1 minute | 1 minute of downtime | N failed requests |
| 1% of traffic failing for 100 minutes | 0 or 100 minutes, depending on the threshold that marks a minute "bad" | The same N failed requests |

- **Request-based SLI** counts actual failed user interactions, so budget spend follows real impact without an arbitrary up/down threshold. It charges these two outages equally; telling a sharp outage from a slow degradation is the job of burn-rate alerting.
- **Standard recommendation** — per Google's SRE workbook and most modern SRE practice, specifically because request-based SLOs align much more directly with actual user-experienced reliability.

```promql
# Request-based SLI as a PromQL query
sum(rate(http_requests_total{status!~"5.."}[30d])) / sum(rate(http_requests_total[30d]))
```

---

## Burn Rate: The Derivative of Error Budget Consumption

Burn rate measures how fast the error budget is being consumed relative to a sustainable baseline rate — a burn rate of 1.0 means "consuming the budget at exactly the rate that would exhaust it precisely at the end of the measurement window if sustained"; a burn rate of 10 means "consuming it 10x faster than sustainable, which would exhaust the entire window's budget in 1/10th the time."

```
Burn Rate = (actual error rate) / (error budget rate implied by the SLO)

Error budget rate = 1 - SLO target (e.g. 0.001 for 99.9%)

If actual error rate over some window = 0.01 (1%), and SLO implies 0.001 (0.1%):
Burn Rate = 0.01 / 0.001 = 10
```

A burn rate of 10 sustained over a 30-day window would exhaust the *entire monthly* error budget in `30 days / 10 = 3 days` — this is the basis for setting burn-rate alert thresholds tied to "how much of the budget would be consumed in how much time if this rate continues."

---

## Multi-Window, Multi-Burn-Rate Alerting: The Actual Math

The widely-adopted pattern (from Google's SRE workbook) uses two time windows simultaneously (a long window to confirm sustained burn, a short window to confirm the issue is still ongoing right now) and a burn-rate threshold calibrated to a specific "budget consumed" target:

```
Alert condition: burn_rate(1h) > threshold AND burn_rate(5m) > threshold
```

**Deriving the threshold**: a common target is "page immediately if this rate would consume 2% of the monthly budget within 1 hour" — solving for the burn rate that achieves this:

```
Monthly budget = 0.1% (for a 99.9% SLO) over 30 days = 43,200 minutes * 0.001 = 43.2 minutes
2% of monthly budget = 0.864 minutes allowed to be consumed within the 1-hour detection window

Burn rate needed = (budget fraction consumed in window) / (window fraction of total period)
                  = 0.02 / (1 hour / 720 hours in 30 days)
                  = 0.02 / 0.00139
                  ≈ 14.4
```

This is where the commonly-seen "14.4" burn-rate multiplier constant (used in the Tier 1 file's example alert) actually comes from — it's not an arbitrary round number, it's the specific multiplier that corresponds to "a 1-hour sustained burn at this rate would consume 2% of a 30-day budget," chosen as a page-worthy threshold (significant enough to warrant immediate attention, not so sensitive that normal noise triggers it).

**The standard four-tier burn-rate alerting scheme** (the SRE workbook's recommended table lists rows 1, 2 and 4; row 3 comes from its example rules):

| Window pair | Burn rate threshold | Budget consumed if sustained | Severity |
|---|---|---|---|
| 5m / 1h | 14.4 | 2% in 1 hour | Page immediately |
| 30m / 6h | 6 | 5% in 6 hours | Page immediately |
| 2h / 1d | 3 | 10% in 1 day | Ticket, not urgent page |
| 6h / 3d | 1 | 10% in 3 days | Ticket, review during business hours |

Each row's "budget consumed if sustained" is deliberately calibrated:

- **Faster, more severe burns** — paged immediately with short confirmation windows, minimizing detection latency for genuinely urgent problems.
- **Slower, less severe burns** — longer confirmation windows and less urgent routing, avoiding paging someone at 3am for a slow-burning issue that can reasonably wait until business hours without materially affecting the monthly budget outcome.

---

## Why Multi-Window (Not Just Multi-Burn-Rate) Matters

A single-window burn-rate alert (say, just checking the 1-hour window at a 14.4x threshold) has a specific failure mode:

1. A brief, severe spike (a 5-minute total outage) pushes the 1-hour average burn rate above threshold and triggers a page.
2. The issue self-resolves.
3. By the time anyone looks, the 1-hour window's average is already decaying back toward normal as more "normal" minutes get included in the rolling average.
4. It's hard to tell if this is a resolved blip or an ongoing issue.

| Window | Confirms | Failure mode it addresses |
|---|---|---|
| **Long** | The burn is real and sustained, not a single brief anomaly | False positive from a brief blip |
| **Short** | The issue is still actively happening *right now*, not something that resolved 50 minutes ago but still inflates the longer window's average | Stale alert for an already-resolved issue |

> **Key insight:** requiring **both** windows addresses both failure modes simultaneously.

---

## Error Budget Policy: What Happens When the Budget Is Exhausted

The error budget's organizational value comes from a pre-agreed **policy** triggered by exhaustion — without a policy, "we're over budget" is just a number with no operational consequence, defeating the purpose of having an error budget as a decision-making tool in the first place.

```
Example policy (illustrative, varies by organization):
- Error budget remaining > 50%: normal feature velocity, business as usual.
- Error budget remaining 20-50%: increased caution on risky changes (feature flags required for new launches).
- Error budget remaining 0-20%: freeze non-essential feature releases; focus shifts to reliability work.
- Error budget fully exhausted (0% or negative): hard freeze on feature releases until budget recovers
  above a recovery threshold; all engineering effort redirected to reliability until then.
```

This policy is what converts the error budget from a purely retrospective measurement into a genuine forward-looking resource allocation and decision-making mechanism:

- **With a policy** — feature velocity is explicitly traded off against reliability investment based on a quantified, pre-agreed threshold.
- **Without one** — ad-hoc, after-the-fact arguments during/after an incident about whether "we've had too many problems lately" — a notoriously difficult, subjective, and often political discussion without a quantified budget to anchor it.

---

## Aggregating SLOs Across Multiple Dependencies

A service with multiple downstream dependencies, each with their own SLO, has a composite reliability ceiling bounded by the dependencies' SLOs multiplied together (assuming independent failure, a simplifying but commonly-used approximation):

```
If Service A depends on Service B (99.9% SLO) and Service C (99.95% SLO),
and A's own logic contributes negligible additional failure:

A's theoretical maximum achievable SLO ≈ 0.999 * 0.9995 ≈ 0.9985 (99.85%)
```

**Why this matters for setting realistic SLOs:**

- **Ceiling** — a service cannot credibly commit to a 99.99% SLO if it has a hard dependency on another service only providing 99.9%; the downstream dependency's reliability ceiling mathematically caps what's achievable upstream.
- **Exception** — redundancy/fallback mechanisms that reduce the dependency's effective criticality: caching, graceful degradation, or circuit breakers that let the calling service continue operating in a degraded-but-not-failed mode when the dependency is unavailable.

> **Key insight:** composite-SLO reasoning is a frequently underused but highly practical interview and real-world tool for sanity-checking whether a proposed SLO is actually achievable given the service's actual dependency graph, rather than being an aspirational number disconnected from architectural reality.
