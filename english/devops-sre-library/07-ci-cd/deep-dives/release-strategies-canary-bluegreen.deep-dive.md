# Deep Dive: Release Strategies — Canary & Blue-Green

## Rolling Update: The Baseline Mechanism

A rolling update incrementally replaces old instances with new ones, maintaining some minimum availability throughout — Kubernetes' Deployment controller implements this natively via `maxUnavailable`/`maxSurge`:

```yaml
strategy:
  type: RollingUpdate
  rollingUpdate:
    maxUnavailable: 1     # at most 1 pod below desired count during the rollout
    maxSurge: 1           # at most 1 pod above desired count during the rollout
```

**Worked numbers** — with `replicas: 10`, `maxUnavailable: 1`, `maxSurge: 1`:

- **Ceiling** — up to 11 pods total during rollout (10 desired + 1 surge).
- **Floor** — never fewer than 9 ready (10 - 1 unavailable).
- **Loop** — create one new pod, wait for it to become Ready, then terminate one old pod, repeating until all pods are the new version.

This provides zero full-service downtime but means, for the duration of the rollout, **both old and new versions are simultaneously serving live traffic**.

> **Key insight:** the new version must be backward/forward compatible with the old version at every interface it shares (database schema, API contracts with other services, shared cache formats) for the entirety of the rollout window, not just at the final state.

**Why this compatibility requirement is frequently violated in practice:**

- **Trigger** — a database migration that drops a column the *old* code still reads, deployed in the same rollout as code that stops needing that column.
- **Effect** — a window where old-version pods (still running, per the rolling update's overlap) crash or misbehave against the already-migrated schema.
- **Remedy: "expand-contract" migration pattern** — rather than a single atomic schema-and-code change:
  1. Add new schema elements first.
  2. Deploy code that can handle both old and new.
  3. Only then remove old schema elements in a *later*, separate deployment.

---

## Blue-Green: Full Environment Duplication

Blue-green maintains two complete, independent environments (blue = currently live, green = new version being prepared) and switches traffic atomically from one to the other once the new environment is fully validated.

```
                    [Load Balancer]
                    /              \
          [Blue env - v1]    [Green env - v2]
          (currently live)   (being validated, no live traffic yet)

After validation, flip LB target: Green becomes live, Blue becomes the standby/rollback target
```

**Key property distinguishing this from rolling updates** — there is no period where both versions serve live production traffic simultaneously from the user's perspective.

- **Why** — the cutover is (ideally) atomic at the load balancer/routing layer; green never receives real traffic until it's the sole active environment.
- **Consequence** — the compatibility constraint rolling updates impose (both versions must coexist correctly) is relaxed.
- **Best fit** — the safer choice for releases involving backward-incompatible changes that can't be made bidirectionally compatible.

| Cost | Detail |
|---|---|
| Resources | Doubled during the transition — both environments fully provisioned simultaneously |
| Shared stateful resources | Need careful handling — a single shared database both environments write to reintroduces exactly the compatibility problem blue-green otherwise avoids, unless the database itself is also blue-green'd or uses the expand-contract pattern |

```bash
# Kubernetes-native blue-green via Service selector swap
kubectl patch service web -p '{"spec":{"selector":{"version":"green"}}}'
```

**Gotcha — the "atomic" cutover is rarely truly atomic in practice:**

| Cutover mechanism | Why it isn't instant |
|---|---|
| DNS-based | Inherits all the caching/propagation delay issues covered in `02-networking`'s DNS deep-dive — not instant, not uniformly observed by all clients simultaneously |
| Kubernetes Service selector | Brief window where in-flight requests to the old version's pods may still be completing while new requests are already routing to the new version |

> **Gotcha:** "atomic" here means "as close to atomic as the routing layer allows," not a literal instantaneous, globally-consistent switch. Connection draining for in-flight requests on the outgoing (blue) side still needs explicit handling (similar to the graceful shutdown concerns in `01-linux-systems`).

---

## Canary: Gradual, Metrics-Gated Traffic Shift

Canary releases route a small percentage of production traffic to the new version while the majority continues to the stable version, gradually increasing the new version's traffic share as confidence grows (validated by automated metrics comparison, not just time-based progression).

```yaml
# Argo Rollouts canary example
apiVersion: argoproj.io/v1alpha1
kind: Rollout
metadata:
  name: web
spec:
  strategy:
    canary:
      steps:
        - setWeight: 10
        - pause: { duration: 5m }
        - analysis:
            templates:
              - templateName: success-rate-check
        - setWeight: 50
        - pause: { duration: 10m }
        - setWeight: 100
```

**The critical differentiator from blue-green**: canary analysis is ideally **automated and metrics-driven**, not just a timed pause — an `AnalysisTemplate` querying Prometheus for the canary version's error rate/latency compared against the stable version's baseline, automatically rolling back if the canary's metrics degrade beyond a defined threshold, without requiring a human to notice and intervene:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AnalysisTemplate
metadata:
  name: success-rate-check
spec:
  metrics:
    - name: success-rate
      interval: 1m
      count: 5          # without count an interval metric never completes and blocks the step
      failureLimit: 1
      successCondition: result[0] >= 0.95
      provider:
        prometheus:
          address: http://prometheus:9090
          query: |
            sum(rate(http_requests_total{version="canary",status!~"5.."}[5m]))
            /
            sum(rate(http_requests_total{version="canary"}[5m]))
```

> **Key insight:** automated rollback on metric degradation is what elevates canary releases above "just blue-green with extra steps." The blast radius of a bad release is bounded not just by the percentage of traffic exposed, but by the *speed* of automated detection and rollback — often reverting within minutes, affecting only the small canary cohort, before a human would have even finished reading a dashboard.

---

## Comparing Blast Radius and Detection Speed Quantitatively

| | Rolling Update | Blue-Green | Canary |
|---|---|---|---|
| Max % of traffic exposed to a bad release before any detection | Grows with rollout progress (can reach 100% if undetected) | 0% until cutover, then 100% immediately | Bounded by canary weight (e.g. 10%) until promoted |
| Typical detection mechanism | Manual observation, or automated rollout health checks (if configured) | Manual validation in pre-cutover smoke tests, or post-cutover monitoring | Automated metrics analysis, continuous |
| Rollback action | Reverse the rolling update (redeploy old version) | Flip traffic back to blue | Reduce canary weight to 0, no customer-facing impact for the already-stable majority |
| Time-to-rollback | Moderate (new rollout cycle) | Fast (routing change only) | Fast (routing change only), and often fully automated |

---

## Feature Flags as an Orthogonal Risk Mitigation Layer

Feature flags decouple *code deployment* from *feature activation* — code for a new feature can be deployed to 100% of production instances (via any of the above release strategies) while the feature itself remains dark (disabled) for all or most users, controlled by a runtime flag rather than a deployment event.

```
Deploy (code reaches production) -> Release (feature becomes active for some/all users)
```

This separation is what enables trunk-based development's core practice:

- **Merge often** — incomplete or risky code goes to main frequently, hidden behind a flag defaulting to off.
- **No production effect** — that code doesn't affect production behavior until explicitly, independently activated.
- **Gradual flag rollout** — often via percentage-based rollout of the *flag* itself: a form of canary release operating at the application-logic level rather than the infrastructure/routing level.
- **Finer-grained targeting** — e.g. enabling a feature only for internal users first, then beta users, then general availability, all without any additional deployment.

**Why this matters for incident response specifically:**

| Remediation | Speed | Requirement |
|---|---|---|
| Flag flip | Seconds, no deployment needed | The problematic feature was actually gated behind a flag in the first place |
| Code rollback and redeploy | Minutes | The full pipeline |

> **Key insight:** a flag flip is frequently the fastest MTTR lever available for a feature-specific incident — which is why mature engineering organizations treat "is this risky change flag-gated" as a standard pre-deployment review question, not an optional nicety.

---

## Choosing a Strategy: The Practical Decision Framework

- **Rolling update** is the default/baseline for most stateless services with backward-compatible changes and a reasonable tolerance for the "both versions live briefly" constraint — lowest operational complexity.
- **Blue-green** is preferred when a change is not safely bidirectionally compatible (a hard cutover is needed) or when instant, guaranteed-complete rollback capability is a hard requirement (e.g. regulatory/compliance-driven release processes) — at the cost of double resource provisioning during transition.
- **Canary** is preferred for high-traffic, high-risk-tolerance-for-partial-exposure services where automated, metrics-driven detection can catch problems faster and with smaller blast radius than either alternative — at the cost of the most operational/tooling complexity (requires a capable progressive-delivery controller like Argo Rollouts or Flagger, plus reliable, low-latency metrics to drive automated analysis).
- These are not mutually exclusive: a canary release's "promote to 100%" step is itself often implemented as a rolling update, and the stable/canary split during a canary release is conceptually a blue-green-like duplicate-environment setup, just with a continuously-adjustable (rather than binary) traffic split.
