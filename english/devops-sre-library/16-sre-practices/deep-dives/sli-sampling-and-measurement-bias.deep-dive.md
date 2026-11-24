# Deep Dive: SLI Sampling & Measurement Bias

(`09-observability/deep-dives/slo-error-budget-math.deep-dive.md` covers the arithmetic of error budgets and burn rates once you have a correctly-measured SLI. This deep-dive is about the prior, more fundamental problem: whether the SLI you're computing that math on is actually measuring what you think it's measuring.)

## Sampling Bias 1: Measuring Only Successful Requests

A latency SLI computed as "p99 latency of successful requests" silently excludes failed requests from the latency distribution entirely. Failures are very often at the extremes:

- **Slowest** — a request that times out waiting on a hung downstream dependency before finally erroring.
- **Fastest** (occasionally) — a request rejected instantly at the load balancer with a 503 before even reaching the application.

Either way, excluding them distorts the picture of what users actually experienced.

```
Raw request log for a 1-minute window, 1000 total requests:
  950 requests: succeeded, latency distribution has p99 = 180ms
  50 requests:  FAILED after a 30-second timeout each (a downstream dependency
                was hung) -- these are excluded from the "successful requests"
                latency calculation entirely

Reported SLI: "p99 latency = 180ms" -- looks healthy.

Reality experienced by the 5% of users who hit the failing path: a 30-SECOND
wait before receiving an error, which happened to 50 out of 1000 real users
in this window and is completely invisible in the reported metric.
```

**Why this matters:** a latency SLI that only considers successful requests is structurally blind to exactly the failure mode most likely to generate user complaints and support tickets.

- **Symptom** — "the page just hangs" is a direct symptom of the excluded 50 requests above.
- **False reassurance** — a dashboard showing a comfortable 180ms p99 reassures precisely while this is happening.

**Correct practice** (Google's SRE book: track error latency instead of just filtering errors out): account for **all** requests, using one of:

| Option | How failures are handled |
|---|---|
| Single latency SLI | Treat a failure as an infinite/maximum latency value |
| Two separate SLIs (more common) | Availability and latency both tracked, each subject to its own error budget |

> **Key insight:** never silently drop failures from the latency calculation.

---

## Sampling Bias 2: Client-Side vs Server-Side Measurement

**Server-side latency** measures from when the server receives a request to when it sends a response — it structurally excludes network transit time (the time for the request to travel from the client to the server, and the response back) and any client-side queueing (the request sitting in the client's own outbound queue before being sent at all, common under client-side connection-pool exhaustion or retry backoff).

```
True end-to-end latency the USER experiences:
  [client-side queueing] + [network transit to server] + [server processing]
  + [network transit back] + [client-side rendering/processing of the response]

Server-side-only measurement captures ONLY the middle "server processing"
segment -- potentially a small fraction of the user's actual experienced delay,
especially for geographically distant users or users on degraded network
connections (mobile, high-latency regions).
```

**Gotcha:** server-side latency is almost always what's easiest to instrument — no client-side code changes, no RUM (real user monitoring) pipeline, just existing server-side request logging.

- **Why it's the default** — that ease is exactly why most teams measure it first and often exclusively.
- **Tension** — "easiest to measure" and "actually represents user experience" are frequently in direct conflict.
- **Evidence gap** — a team reporting only server-side latency, never validated against client-side/RUM data, has no actual evidence its SLO reflects genuine user-perceived reliability — only a structurally partial proxy for it.

---

## Sampling Bias 3: You Cannot Average Percentiles

A subtle but common statistical error: averaging p99 values computed independently across multiple instances or multiple time windows does **not** produce a valid aggregate p99 — percentiles are not linear, additive statistics the way a mean or a sum is.

```
Instance A: 1000 requests, p99 latency = 100ms
Instance B: 1000 requests, p99 latency = 500ms

INCORRECT: "aggregate p99 = average(100, 500) = 300ms"

CORRECT approach: combine the full underlying latency distributions (or
sufficiently fine-grained histogram buckets) from BOTH instances into a
single 2000-request dataset, and compute the p99 of THAT combined dataset
directly -- which could be considerably different from either instance's
individual p99, or from the naive 300ms average, depending on the actual
shape of each instance's distribution.
```

**Why this matters:** this exact error appears constantly in dashboarding tools that compute per-instance percentiles and then apply a simple average/mean aggregation across instances to produce a "fleet-wide p99" panel — the result looks like a percentile but has no valid statistical interpretation as one.

**Correct approach** — supported natively by histogram-based metrics systems, e.g. Prometheus's `histogram_quantile()` operating over aggregated histogram buckets (covered in `09-observability`'s PromQL deep-dive):

1. Aggregate the underlying bucketed distribution data first.
2. Compute the percentile **once**, over the combined data.

> **Key insight:** never average pre-computed percentiles across instances or time windows, regardless of how intuitive that averaging feels.

---

## Worked Example: An SLO That Looked Healthy But Wasn't

```
Reported SLO status (dashboard, server-side-only, success-only measurement):
  SLI: p99 latency of successful requests, measured server-side
  Target: p99 < 300ms
  Measured (30-day window): p99 = 210ms
  Status: WITHIN SLO, comfortable margin.
```

```
Independent audit introduces client-side RUM instrumentation and recomputes
the SAME 30-day window using END-TO-END (client-observed) latency, INCLUDING
failed/retried requests in the distribution:

  Total requests in window: 42,000,000
  Successful (server-side definition): 40,320,000 (96%)
  Failed/timed-out: 1,680,000 (4%)

  Of the "successful" 40,320,000:
    Server-side p99: 210ms (matches the original dashboard -- this part was
      measured correctly for what it was measuring)
    CLIENT-OBSERVED p99 for the SAME successful requests: 540ms -- because
      a meaningful fraction of the client base is on mobile networks with
      80-150ms of additional round-trip transit time NOT captured by
      server-side timing, plus client-side rendering/JS-execution time
      the server has no visibility into at all.

  Of the 1,680,000 FAILED requests (4% of total, entirely excluded from the
  original SLI): the majority had experienced a FULL client-side retry cycle
  before ultimately failing -- initial request timeout at 8 seconds, one
  retry attempt also timing out at 8 seconds, totaling roughly 16 seconds
  of user-perceived wait before an error was finally shown. This 16-second
  figure appears NOWHERE in the original "p99 of successful requests,
  server-side" metric.

Recomputed TRUE end-to-end SLI, all requests, client-observed:
  - 96% of requests: experienced roughly 540ms (client-observed, successful)
  - 4% of requests: experienced roughly 16,000ms before failing
  - True p99 across the FULL combined distribution: approximately 16,000ms
    (since the 99th percentile falls within the ~4% failure tail once
    failures are correctly included, rather than within the much faster
    success-only distribution the original metric was drawn from)
```

**Why this matters:** the original dashboard was not lying — 210ms genuinely was the server-side p99 of successful requests. But every one of the three biases above compounded in the same direction:

| Bias | What it hid |
|---|---|
| Excluding failures | A 16-second tail, entirely |
| Server-side-only measurement | 300+ ms of real client-side/network latency, even for the "successful" majority |
| Aggregate reporting | Gave leadership a false sense of comfortable SLO headroom that a genuine client-perceived measurement would have immediately flagged as a serious, budget-consuming reliability problem |

- **Organizational consequence** — the error-budget policy (`error-budget-policy-design.deep-dive.md`) never triggered any tier of response.
- **Why** — the SLI feeding it measured something materially easier to satisfy than what users actually experienced.

> **Key insight:** a graphically "healthy" SLO can be, in the metric that actually matters, badly breached the entire time.
