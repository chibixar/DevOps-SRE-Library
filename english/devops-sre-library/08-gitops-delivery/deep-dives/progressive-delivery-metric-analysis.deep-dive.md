# Deep Dive: Progressive Delivery Metric Analysis

## What Actually Decides Pass/Fail During a Canary

`gitops-delivery.md` covers that Argo Rollouts and Flagger integrate canary analysis into the GitOps reconciliation loop; this deep-dive covers the actual decision mechanics — how a controller determines, programmatically, whether a canary is healthy enough to promote or bad enough to roll back.

> **Key insight:** this is the part that turns "progressive delivery" from a glorified timed pause into a genuine automated safety mechanism (see the release-strategies-canary-bluegreen deep-dive in `07-ci-cd` for the broader canary-vs-blue-green framing).

An `AnalysisTemplate` (Argo Rollouts) or a Flagger `Canary` metric block defines one or more **metric providers** (most commonly Prometheus, also Datadog, New Relic, Kayenta/Wavefront in some setups), each with a query, an evaluation interval, and a success condition. The controller runs these queries repeatedly throughout the canary window and aggregates results into a pass/fail verdict per metric, then an overall verdict per analysis run.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AnalysisTemplate
metadata:
  name: error-rate-check
spec:
  args:
    - name: service-name
  metrics:
    - name: error-rate
      interval: 1m
      count: 5                      # run this query 5 times before concluding
      successCondition: result[0] <= 0.02
      failureLimit: 0                # failures tolerated (default): the first failed measurement aborts
      provider:
        prometheus:
          address: http://prometheus.monitoring:9090
          query: |
            sum(rate(http_requests_total{service="{{args.service-name}}",revision="canary",status=~"5.."}[2m]))
            /
            sum(rate(http_requests_total{service="{{args.service-name}}",revision="canary"}[2m]))
```

**Why this matters** — `count: 5` with `failureLimit: 0` means:

- **Measurements** — the controller takes five separate measurements, one per minute.
- **Abort rule** — it aborts the *entire* canary at the *first* measurement exceeding the 2% error-rate threshold; it does not wait for all five and average.
- **Rationale** — the goal of canary analysis is fast detection and rollback, not statistical smoothing over a bad window; a single bad measurement is treated as sufficient evidence to stop exposing more traffic to a failing version.
- **Trade-off** — some false-positive risk (a single noisy measurement, see below) in exchange for faster true-positive detection.

---

## The Statistical Significance Problem at Low Canary Traffic

A canary step exposing 5% of traffic to a low-throughput service creates a genuine measurement problem independent of whether the new version is actually broken: with too few requests in the measurement window, the computed error rate is dominated by sampling noise rather than reflecting the canary's true underlying behavior.

**Worked numbers:**

| Quantity | Value |
|---|---|
| Total service traffic | 200 requests/minute |
| Canary weight | 5% → ~10 requests/minute to the canary |
| Query window (`[2m]` in the PromQL above) | ~20 requests sampled |
| Canary's *true* error rate | 1% (acceptable, well under a 2% threshold) |
| Errors observed in 20 requests | A binomial random variable with mean 0.2 |
| Plausible by chance alone | 1 error in that window — a 5% observed error rate (`1/20`), **2.5x the 2% threshold** |

- **False positive** — a single unlucky measurement at this sample size can trigger an automated rollback of a perfectly healthy release, despite the canary being genuinely fine.
- **False negative** — conversely, a genuinely broken canary with a true 15% error rate might, by chance, show 0 errors in a particular unlucky-in-the-other-direction 20-request window, delaying detection by one more measurement cycle than the "obviously broken" severity would suggest.

**Why this matters** — statistical significance scales with absolute sample count, not percentage: a 5% canary of a 200 req/min service and a 5% canary of a 200,000 req/min service have wildly different measurement reliability despite an identical "5% traffic" configuration.

Standard mitigations for low-traffic services:

| Mitigation | Trade-off / note |
|---|---|
| Widen the measurement window (`[10m]` instead of `[2m]`) | Trades detection speed for sample size |
| Raise the canary traffic percentage specifically for the analysis phase | A 25% canary for a low-traffic service may be necessary to get a statistically meaningful sample at all |
| Require a minimum absolute request count as a precondition for the analysis to even produce a verdict | Avoids evaluating a ratio computed from a near-empty denominator; neither tool has a minimum-request setting: encode the floor in the metric query (Flagger: `MetricTemplate`), and tune `interval` |

> **Gotcha:** treating every service's canary configuration identically regardless of its traffic volume is a common, avoidable source of false-positive rollbacks specifically on lower-traffic services.

---

## Worked Example: Full AnalysisTemplate Trace With Auto-Rollback

**Setup**: `checkout-service`, baseline throughput ~3,000 requests/minute (high enough that a 10% canary — ~300 req/min — gives reasonably stable sampling even over a 2-minute window, roughly 600 requests per measurement). Rollout configuration:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Rollout
metadata:
  name: checkout-service
spec:
  strategy:
    canary:
      steps:
        - setWeight: 10
        - pause: { duration: 2m }
        - analysis:
            templates:
              - templateName: error-rate-check
            args:
              - name: service-name
                value: checkout-service
        - setWeight: 50
        - pause: { duration: 5m }
        - setWeight: 100
```

**Trace, minute by minute, after the canary deploy at weight 10%**:

| Minute | Canary requests (window) | Canary 5xx count | Observed error rate | Threshold | Verdict |
|---|---|---|---|---|---|
| 2 (window 0–2) | 600 | 3 | 0.5% | ≤2% | Pass (measurement 1 of 5) |
| 3 (window 1–3) | 600 | 4 | 0.67% | ≤2% | Pass (measurement 2 of 5) |
| 4 (window 2–4) | 600 | 31 | 5.2% | ≤2% | **Fail** (measurement 3 of 5, `failureLimit: 0` exceeded) |

During minutes 2–4, a newly-deployed database connection-pool exhaustion bug in the canary version (triggered only once connection count crosses a threshold that happens to be reached as traffic accumulates against the canary pods specifically) starts producing elevated 5xx responses.

The third measurement's 5.2% observed rate immediately exceeds the 2% threshold, and `failureLimit: 0` means this single failed measurement is sufficient to fail the entire `AnalysisRun` — no need to wait for measurements 4 and 5.

**Controller action on analysis failure:**

1. The Rollout controller immediately sets the canary weight back to 0% (or, depending on `abortScaleDownDelaySeconds` configuration, scales down the canary ReplicaSet after a brief grace period).
2. It marks the Rollout as `Degraded`, halting further step progression.
3. All 3,000 req/min of production traffic is back on the stable version within roughly one reconciliation cycle (typically under a minute) of the failed measurement.
4. The roughly 1,200 requests the canary served in those 4 minutes are the *total* blast radius of this bug ever reaching production, not the full user base.

```bash
kubectl argo rollouts get rollout checkout-service
# Shows: Degraded, AnalysisRun error-rate-check failed at step 2, canary weight reverted to 0
kubectl argo rollouts abort checkout-service   # or let the automated abort stand, if further manual investigation needed
```

**Gotcha** — detection here took exactly 3 measurements (4 minutes of canary traffic) because of the pause, `interval` and query window, not because the bug itself was subtle.

| `interval` | Third measurement at | Sample per measurement (set by `[2m]`) | Risk |
|---|---|---|---|
| `1m` (as configured) | minute 4 | 600 requests | Slower detection |
| `30s` | minute 3 | 600 requests | Windows overlap more, so consecutive results are less independent |

> **Gotcha:** tuning `interval` and `count` is fundamentally a trade-off between detection speed and measurement stability, and the "correct" values are a function of the specific service's traffic volume, not a universal default. A configuration copy-pasted from a high-traffic service's AnalysisTemplate onto a low-traffic service (or vice versa) is a common, easy-to-miss misconfiguration.

---

## Rollback Is Not Free: What Automated Rollback Does and Doesn't Undo

Automated rollback reverts *traffic routing* (new requests stop reaching the canary) essentially immediately, but it does not retroactively undo the effects of requests the canary already served during the failure window.

- **Already failed** — the 31 failed requests in the worked example above already failed, from the perspective of whatever users/callers made them.
- **Partial writes** — if the canary's bug involved partial writes (a database row updated inconsistently before the failing request errored out) rather than a clean failure, those effects may require separate remediation (a reconciliation job, a manual data fix).
- **Outside the controller's scope** — that remediation is entirely outside what the progressive-delivery controller is aware of or responsible for.

**Why this matters:**

| Signal | Question it answers |
|---|---|
| "The rollback worked, the system is back to Synced/Healthy" (observable in ArgoCD/the Rollout status) | Is new traffic safe again? |
| Not answered by rollback status | Did the already-affected requests leave the system in a consistent state? |

> **Key insight:** a canary analysis catching a bug quickly bounds the blast radius in *traffic volume* terms, but doesn't automatically guarantee the handful of already-affected transactions are safe to ignore — exactly the kind of distinction worth surfacing explicitly during incident review rather than assuming "automated rollback" means "fully resolved."
