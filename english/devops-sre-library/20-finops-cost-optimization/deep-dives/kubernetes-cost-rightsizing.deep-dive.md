# Deep Dive: Kubernetes Cost Right-Sizing

## Why Requests, Not Usage, Drive Cluster Cost

The Kubernetes scheduler makes every bin-packing decision against a pod's **requests**, never its actual real-time usage.

- **"Full" node** — once the sum of scheduled pods' requests reaches the node's allocatable capacity, regardless of how much those pods actually consume.
- **Typical cause of the gap** — requests set once, conservatively, at initial launch, and never revisited.
- **Effect** — the Cluster Autoscaler/Karpenter provisions more nodes than the workload genuinely needs.
- **Cost scaling** — compute spend inflates proportionally to the gap between requested and used resources, not to actual traffic.

> **Key insight:** this single fact is the root cause of the most common Kubernetes cost-optimization target.

```
Node capacity: 8 vCPU allocatable
Scheduled pods' requests sum to: 8 vCPU  -> node shows "full," no more pods schedulable here
Actual aggregate CPU usage of those same pods: 2.1 vCPU (26% of requested)

Result: the autoscaler provisions additional nodes to schedule MORE pods elsewhere,
even though the EXISTING node has ~75% of its capacity sitting idle in practice —
the cluster is paying for ~4x the compute its workloads are actually consuming.
```

---

## Measuring the Gap: VPA Recommender Mode

| VPA mode | Behavior | Production use |
|---|---|---|
| **Recommender-only** (`updateMode: "Off"`) | Observes real usage over a configurable window and produces a recommendation without taking any action | The safe, standard way to gather right-sizing data before adjusting requests manually (or via a controlled process) |
| Auto-apply | Actually mutates running pods' resource specs | Riskier to run unattended in production |

```yaml
apiVersion: autoscaling.k8s.io/v1
kind: VerticalPodAutoscaler
metadata:
  name: payment-service-vpa
spec:
  targetRef:
    apiVersion: "apps/v1"
    kind: Deployment
    name: payment-service
  updatePolicy:
    updateMode: "Off"   # recommender-only — never mutates running pods automatically
```

```bash
kubectl describe vpa payment-service-vpa
# Output includes:
#   Target: cpu: 180m, memory: 310Mi        <- VPA's recommended request, based on observed usage
#   Lower Bound / Upper Bound: a range accounting for usage variability
```

> **Gotcha:** VPA's recommendation is based on *historical* observed usage.
>
> - **Lag** — a recent, permanent step-change in traffic (a new feature launch, a marketing campaign driving a sustained new baseline) isn't reflected until enough new history accumulates.
> - **When it bites** — during genuine, lasting change, not routine variance.
> - **Action** — during/immediately after a known step-change event, weight forward-looking capacity planning (`16-sre-practices` deep-dive) over a VPA recommendation still mostly reflecting pre-change history.

---

## The Request/Limit Gap and Overcommit Ratio

- **Overcommit ratio** — sum of all pods' limits (or, in clusters without limits set, an estimated ceiling) divided by actual node capacity.
- **What it reflects** — how aggressively a platform team bets that not all workloads will simultaneously use their full limit.
- **Same principle elsewhere** — Linux memory overcommit (`01-linux-systems`) and cloud Reserved Instance/Spot pricing models, applied here at the pod-scheduling layer.

| Requests vs Limits relationship | Effect |
|---|---|
| `requests == limits` | No overcommit for that resource — fully reserved (Guaranteed QoS needs this for CPU and memory in every container). CPU is still throttled at the limit, and eviction/OOM kill is less likely but not impossible; no bin-packing gain |
| `requests < limits` | Overcommit — the gap between request and limit is "borrowed" capacity, available if the node has spare room, but reclaimable/throttleable under contention |
| No limits set at all | Maximum flexibility, but removes a safety ceiling — a single runaway pod can consume unbounded node resources, a specific, well-documented "noisy neighbor" failure mode |

**Gotcha — the CPU throttling trap specifically:**

- **Mechanism** — a pod with `requests: 250m` and `limits: 500m` gets throttled (not OOM-killed, since this is CPU not memory) the moment its *actual* usage exceeds the limit within any 100ms CFS scheduling period (see `01-linux-systems` CPU scheduling section).
- **Hidden symptom** — a bursty workload whose *average* usage is comfortably within the limit can still suffer significant tail-latency throttling from short-window bursts.
- **Dashboard mismatch** — "looks fine on an averaged dashboard" vs "is actually being throttled."
- **Not fixed by `requests == limits`** — that reserves the ceiling and can give Guaranteed QoS, but the limit still throttles. To avoid throttling, set the limit above the burst peak, or omit the CPU limit and keep an accurate request.

---

## Worked Example: Right-Sizing a Fleet

Scenario: a platform team notices Kubernetes compute spend has grown 40% quarter-over-quarter while traffic (measured in requests/sec) grew only 12%.

1. **Deploy Kubecost/OpenCost** to attribute cluster spend down to namespace/workload granularity — confirms spend growth is broad-based across many services, not concentrated in one obvious culprit.
2. **Deploy VPA in recommender mode** across the top 20 highest-cost workloads (by Kubecost attribution) and let it observe for 1-2 full business cycles (capturing both peak and trough traffic periods, not just a snapshot).
3. **Compare VPA recommendations against current requests** — the analysis reveals a common pattern:
   - Requests were set once, 18 months ago, based on a load test that significantly overestimated real per-pod resource needs once horizontal pod autoscaling (HPA) was later added.
   - The team originally sized each pod generously assuming fewer, larger pods.
   - HPA's introduction meant more, smaller pods handle the load collectively — but nobody revisited per-pod sizing after that architectural shift.
4. **Apply right-sized requests gradually**, starting with non-critical/batch workloads first (lower blast radius if a recommendation turns out to be wrong), monitoring for any increase in throttling (`container_cpu_cfs_throttled_periods_total`) or OOM kills after each change.
5. **Result**: right-sizing alone (no architecture change, no traffic reduction) reduces aggregate requested CPU/memory by roughly 35%, allowing Karpenter to consolidate onto meaningfully fewer, more densely-packed nodes — directly reducing compute spend back toward alignment with actual traffic growth, without any user-facing change.

> **Key insight:** Kubernetes cost regressions are frequently not one egregious misconfiguration but **sizing decisions becoming stale** as the surrounding architecture (autoscaling behavior, traffic patterns, pod count/shape) evolves around a request value nobody revisited.
>
> - The durable fix is periodic re-measurement, not a one-time right-sizing project.
> - This matches the FinOps "Operate" phase's emphasis on continuous practice over one-off intervention.
