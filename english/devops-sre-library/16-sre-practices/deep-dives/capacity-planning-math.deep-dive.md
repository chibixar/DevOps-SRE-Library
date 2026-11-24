# Deep Dive: Capacity Planning Math

## The Core Capacity Equation

At its simplest, capacity planning answers: given expected peak demand and the capacity a single unit (server, pod, instance) provides, how many units are needed, with what safety margin?

```
Required capacity = (Expected peak demand / Capacity per unit) * Safety margin factor
```

**Worked example**: a service expects peak traffic of 50,000 requests/second; load testing shows a single instance reliably handles 2,000 requests/second before latency degrades beyond acceptable bounds; the team wants a 30% safety margin (to handle unexpected spikes above the forecast, and to maintain headroom during a rolling deployment where some capacity is temporarily unavailable):

```
Required instances = (50,000 / 2,000) * 1.3 = 25 * 1.3 = 32.5 -> round up to 33 instances
```

This simple formula hides substantial complexity in each of its three inputs, each worth unpacking.

---

## Forecasting Expected Peak Demand: Beyond Naive Extrapolation

**Linear trend extrapolation** (fitting a simple linear regression to historical traffic growth and projecting forward) is a reasonable starting point but systematically fails to capture two common real-world patterns:

1. **Seasonality**: many services have strong periodic patterns.
   - **Daily** — peak hours.
   - **Weekly** — lower weekend traffic for B2B services, or higher weekend traffic for consumer services.
   - **Annual** — holiday shopping spikes.
   - **Failure** — a pure linear trend fit to raw historical data, without decomposing out seasonal components first, produces forecasts systematically wrong for specific future time windows (predicting "average" growth-adjusted traffic for a date that's actually a known seasonal peak).

```
Seasonal decomposition (conceptual):
Observed traffic = Trend component + Seasonal component + Residual (noise)

A forecast for a specific future date should combine:
- The trend component's projected value at that future date
- PLUS the seasonal component's typical value for that specific time-of-year/day-of-week
  (not just the trend alone, which would miss the expected seasonal uplift/dip)
```

2. **Known future events**: a marketing campaign, a product launch, a press mention — events with no historical precedent in the trend/seasonal data at all.
   - **Input needed** — explicit, separate forecasting input from whoever has visibility into these planned events (marketing, product, business development).
   - **Why a model can't do it** — by definition there's no historical pattern for a genuinely novel future event, so a purely statistical time-series model can't predict it from historical data alone.

**Gotcha:** capacity planning that relies purely on automated statistical forecasting (even sophisticated, trend- and seasonality-aware) without an explicit communication channel from business/marketing teams about planned events systematically under-forecasts for exactly the highest-stakes scenarios (a major launch, a viral marketing moment).

> **Key insight:** the forecasting *process*, not just the forecasting *model*, must include this human input channel.

---

## Translating Demand into Resource Requirements: Beyond a Single Bottleneck Resource

The simple equation above assumes a single bottleneck resource (requests/second per instance). Real systems often have **multiple** potential bottlenecks — CPU, memory, database connections, downstream dependency rate limits, network bandwidth.

- **Task** — identify which resource is the **actual** binding constraint.
- **Wrong bottleneck** — over-provisioning based on it wastes resources.
- **Real bottleneck missed** — under-provisioning it leaves genuine risk unaddressed.

```
Load test results at increasing traffic levels, tracking MULTIPLE resource dimensions:
Traffic (req/s)  CPU%   Memory%   DB connections used   p99 latency
1,000            25%    30%       50                    45ms
2,000            48%    55%       95                    52ms
3,000            72%    78%       145                   68ms
4,000            95%    88%       200 (AT POOL LIMIT)    340ms  <- latency cliff
5,000            98%    90%       200 (POOL EXHAUSTED)   2400ms <- severe degradation
```

Reading the table:

- **CPU and memory** — both approaching but not yet fully saturated at 4,000 req/s.
- **Database connection pool** — the actual binding constraint, hitting its configured limit exactly where the severe latency cliff appears.
- **Trap** — a capacity plan based solely on CPU/memory utilization (common when those are the most readily available metrics) would conclude the system has more headroom than it does, missing the real, already-binding constraint entirely.

> **Key insight:** this is a concrete instantiation of the "requests vs actual usage" and general bottleneck-identification principles in `01-linux-systems`'s USE method and `06-kubernetes`'s scheduler deep-dive, applied to capacity planning rather than real-time troubleshooting.

---

## Little's Law: A Fundamental Queueing Relationship

Little's Law (a foundational result from queueing theory, provable with minimal assumptions) states:

```
L = λ * W

L = average number of requests in the system (being processed or queued)
λ = average arrival rate (requests/second)
W = average time a request spends in the system (service time + any queueing wait)
```

**Practical application to sizing concurrency/connection pools**: if a service processes requests with an average total time-in-system (`W`) of 50ms, and expects an arrival rate (`λ`) of 2,000 requests/second, Little's Law tells us the average number of requests concurrently "in flight" within the system at any instant (`L`) is:

```
L = 2,000 req/s * 0.05 s = 100 concurrent requests, on average
```

This directly informs sizing decisions:

- **Under-sizing** — a thread pool, connection pool, or worker count sized well below this average concurrency figure (say, 20) is chronically under-provisioned, forcing most requests to queue and wait even under perfectly steady, non-spiky average load.
- **Value** — Little's Law gives a principled, calculable lower bound for concurrency-related capacity sizing, rather than guessing or purely empirical trial-and-error tuning under production load.
- **Limit** — empirical validation remains necessary: `W` itself often depends on the degree of queueing/contention, a feedback loop Little's Law alone doesn't capture (see the queueing non-linearity discussion below).

---

## Why Utilization Approaching 100% Causes Non-Linear Latency Growth

A frequently underappreciated queueing-theory result: as a system's utilization approaches 100% of its service capacity, **queueing delay grows non-linearly (toward infinity as utilization approaches 100%)**, not linearly.

> **Key insight:** this is why the "latency cliff" (small increases in load causing disproportionately large increases in latency, as in the worked example table above) is a universal characteristic of resource-constrained systems, not a bug or anomaly specific to any one system.

For a simple M/M/1 queueing model (Poisson arrivals, exponential service times, single server — a simplification, but illustrative of the general non-linear shape even though real systems rarely match these exact assumptions precisely):

```
Average wait time in queue = ρ / (μ * (1 - ρ))

where ρ (rho) = utilization (λ/μ), μ = service rate

As ρ approaches 1 (100% utilization), the denominator (1 - ρ) approaches 0,
causing wait time to approach INFINITY — not linearly increasing, but diverging sharply.
```

```
Illustrative wait-time growth as utilization increases (holding service rate constant):
ρ=0.5 (50% util): relatively short wait
ρ=0.7 (70% util): noticeably longer wait
ρ=0.9 (90% util): wait time roughly 9x longer than at 50% in this simplified model
ρ=0.95 (95% util): wait time roughly 19x longer than at 50%
ρ=0.99 (99% util): wait time roughly 99x longer than at 50% — approaching the cliff
```

**Why this is THE single most important mental model for capacity planning safety margins**: this relationship is the rigorous justification for why capacity plans deliberately target utilization well below 100% (the "safety margin factor" in the original equation).

- **Not a vague buffer** — not merely a conservative "just in case" cushion, but a mathematically grounded recognition that utilization vs latency is sharply non-linear near full capacity.
- **Marginal cost** — each additional percentage point of utilization costs dramatically more latency as you approach saturation.

| Running at | Response to a sudden demand spike |
|---|---|
| 60% utilization | Comfortable — very different latency-sensitivity profile |
| 90% utilization | Already near the cliff — even though technically "below 100% capacity" |

> **Key insight:** experienced capacity planners target utilization ranges (often 60-70% for latency-sensitive systems) well below the naive "100% is the limit" framing — choose the safety margin from this queueing-theory relationship, not an arbitrary round number. Note that the 1.3 multiplier in the worked example above means running at about 77% of tested capacity at peak (1 / 1.3); holding 60-70% needs a multiplier of about 1.4-1.7.

---

## Capacity Planning for Failure Scenarios: N+1, N+2 Redundancy

Beyond planning for expected peak demand, capacity plans must explicitly account for **reduced** capacity during failure scenarios — a cluster sized exactly to meet peak demand with 100% of its nodes healthy has zero spare capacity to absorb even a single node failure without breaching its own capacity margins.

```
N+1 redundancy: provision enough capacity to meet peak demand even with 1 unit failed
N+2 redundancy: provision enough capacity to meet peak demand even with 2 units failed
  simultaneously (relevant for scenarios where failures can correlate, e.g. an entire
  AZ failing takes out multiple units at once, or a rolling deployment temporarily
  removes one unit while an unrelated hardware failure removes another)
```

**Worked example incorporating both peak-demand safety margin AND failure redundancy**: continuing the earlier example (33 instances sized for peak demand with a 30% safety margin).

- **Constraint** — the deployment spans 3 AZs and must tolerate a full single-AZ failure (common for AZ-aware, highly-available architectures) without breaching capacity.
- **N+1 at the AZ level** — not the individual-instance level: after losing one entire AZ's worth of instances (roughly 1/3 of the fleet, if evenly distributed), the remaining 2 AZs' combined capacity must still meet peak demand with the desired safety margin.
- **Result** — the required fleet is larger than the naive 33-instance calculation, by a factor for this AZ-failure redundancy requirement specifically.

```
Surviving 2 AZs must hold 33 instances -> 33 / 2 = 16.5 -> 17 instances per AZ
Total fleet = 17 * 3 AZs = 51 instances (vs 33 without AZ-failure redundancy)
```

> **Key insight:** AZ-failure redundancy is a distinct and additive consideration beyond the peak-demand safety margin already included — don't count the 30% margin as covering it.
