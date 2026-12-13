# Deep Dive: Load & Performance Testing Methodology

## The Taxonomy: What Each Test Type Actually Answers

Different "performance testing" terms get used loosely/interchangeably in casual conversation but answer genuinely distinct questions — conflating them is a common source of a test suite that technically runs but doesn't actually validate what the team believes it validates.

| Test type | Question it answers | Typical duration/pattern |
|---|---|---|
| Load test | Does the system meet its latency/error-rate targets at *expected* production traffic levels? | Sustained load at expected peak, held for minutes |
| Stress test | Where does the system actually break, and how does it fail (gracefully degrading vs catastrophically)? | Load increased progressively beyond expected peak until failure |
| Soak test | Does the system remain stable over a *long* duration at sustained load (memory leaks, connection pool exhaustion, slow resource leaks that only manifest over hours)? | Sustained moderate load for many hours/days |
| Spike test | Does the system survive a sudden, sharp traffic increase (not a gradual ramp)? | Near-instantaneous jump from baseline to high load |

**Gotcha:** a team that only ever runs "load tests" (sustained expected-peak traffic) has validated nothing about failure mode (stress test's job), long-running stability (soak test's job), or sudden-spike resilience (spike test's job) — each answers a genuinely different production question, and a single test type run repeatedly provides false confidence about the other failure classes it was never designed to surface.

---

## Open-Loop vs Closed-Loop Load Generation

This is a frequently-missed methodological detail that can silently invalidate test results:

```
Closed-loop model (naive, common default in many tools):
  A fixed number of virtual users (VUs) each wait for a response before sending
  the next request — if the system under test slows down, each VU naturally sends
  FEWER requests per second, meaning the load generator inadvertently reduces
  offered load exactly when the system is struggling, masking the true behavior
  under sustained target load.

Open-loop model (more representative of real internet traffic):
  Requests are generated at a fixed target RATE regardless of how quickly previous
  requests completed — if the system slows down, requests QUEUE UP (or the request
  rate stays constant while latency grows), correctly reproducing what actually
  happens when real, independent users hit a slow system (they don't collectively
  and automatically slow down their arrival rate just because the system is struggling).
```

**Why this matters concretely:**

- **False pass** — a closed-loop test can report "the system handled 1000 VUs with acceptable p99 latency" while never subjecting the system to sustained 1000 req/s.
- **Mechanism** — as latency crept up, each VU's request rate dropped, silently reducing offered load and self-correcting the test away from the failure condition it was supposed to probe.

| Tool | Open-loop support |
|---|---|
| k6, Gatling | Support open-loop (arrival-rate-based) configurations specifically to avoid this trap |
| `wrk2` | Built specifically to fix this exact flaw in the original `wrk` |

```javascript
// k6 — open-loop, constant ARRIVAL RATE (not VU-count-driven)
export const options = {
  scenarios: {
    constant_request_rate: {
      executor: 'constant-arrival-rate',
      rate: 500,                 // 500 requests per timeUnit, regardless of response time
      timeUnit: '1s',
      duration: '5m',
      preAllocatedVUs: 100,      // VU pool large enough to sustain the rate even if responses are slow
      maxVUs: 500,
    },
  },
};
```

> **Gotcha:** a VU count is not a request rate — always check the achieved req/s in the test output, not just the configured VU number.

---

## Percentile Reporting and Why Averages Actively Mislead

(See `09-observability` for the general percentile/SLI treatment — this section covers the load-testing-specific application.)

A load test reporting only mean/average latency can "pass" while a meaningful fraction of real requests experience unacceptable latency.

- **Classic production distribution** — a tight cluster of fast responses plus a long tail of slow ones (garbage collection pauses, lock contention, occasional slow downstream dependency calls).
- **What averaging does** — produces a number dominated by the large fast cluster, hiding the tail that p95/p99 specifically exists to surface.

```
Example distribution from a load test:
  p50: 45ms    <- half of requests feel instant
  p95: 180ms   <- still probably fine
  p99: 1,450ms <- 1% of users experience a 1.4 SECOND wait
  mean: 72ms   <- this number alone would have shown a comfortably "passing" result,
                   completely hiding the p99 problem that 1% of real users actually feel
```

> **Gotcha:** "1% of requests" sounds small until translated to absolute user impact at realistic scale.
>
> - A service handling 10,000 requests/second has 100 requests/second (not total, *per second*) experiencing that p99 latency.
> - At any meaningful traffic volume that is a continuous, substantial population of bad user experiences the mean completely conceals.
> - Load test pass/fail thresholds should always be defined against a percentile, never a mean.

---

## Worked Example: A Load Test That Passed But Shouldn't Have

Scenario:

- **Test** — a pre-launch load test ahead of an expected traffic increase, using a closed-loop tool configured for "500 virtual users."
- **Result** — p99 latency of 220ms, comfortably under the 500ms SLO target; the team ships confidently.
- **Outcome** — production traffic the following week causes a significant, unexpected latency incident at a load level the "passing" test supposedly validated.

1. **Post-incident investigation of the original test**:
   - The system under test *did* slow down during the test, just not enough to trigger an obvious failure.
   - Under the closed-loop VU model, each of the 500 VUs waited for its response and then paused (think time) before the next request, so it issued well under 1 req/s, and fewer still as latency rose.
   - The *actual* sustained rate, measured after the fact from test logs, was only ~340 req/s (about 1.5 s per VU iteration) — not the ~500 req/s the team believed they'd validated, because a VU count is not a request rate.
2. **Root cause of the gap**: the production incident occurred at genuine, sustained 500+ req/s (real users don't slow their own request rate just because the service is struggling) — a load level the original test never actually subjected the system to, despite superficially appearing to simulate "500 concurrent users."
3. **Corrective action**: the team re-ran the test using an open-loop, constant-arrival-rate configuration explicitly targeting 500 req/s regardless of response time.
   - p99 latency at sustained 500 req/s came back at 1.8 seconds — correctly reproducing (pre-emptively, this time) the production incident's actual failure signature.
   - The team got an accurate, actionable result ahead of the next traffic event instead of after it.

> **Key insight:** the open-loop/closed-loop distinction isn't a minor tooling detail — it's the difference between genuine confidence and false confidence from a test that appears, by every superficial measure (a specific VU count, a specific duration, a reported percentile that looks fine), to have done its job.
