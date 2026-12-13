# FinOps & Cost Optimization

## Table of Contents
- [FinOps as an Engineering Discipline](#finops-as-an-engineering-discipline)
- [The FinOps Lifecycle](#the-finops-lifecycle)
- [Cost Allocation: Tagging, Showback, Chargeback](#cost-allocation-tagging-showback-chargeback)
- [Compute Cost Levers](#compute-cost-levers)
- [Storage & Data Transfer Cost Levers](#storage--data-transfer-cost-levers)
- [Kubernetes-Specific Cost Levers](#kubernetes-specific-cost-levers)
- [Unit Economics](#unit-economics)
- [Common Production Failure Patterns](#common-production-failure-patterns)

---

## FinOps as an Engineering Discipline

FinOps (Cloud Financial Operations — see glossary) treats cloud cost as an engineering concern with the same rigor as reliability or security — not a finance-team-only afterthought discovered via a monthly invoice.

| Old model | FinOps model |
|---|---|
| Quarterly surprise, reconciled after the fact | First-class signal engineers see and act on continuously |
| Reconciled by someone not involved in the architectural decisions that drove it | Ideally near real-time, in the same tooling/workflow as other operational metrics |

> **Gotcha:** treating cost optimization as a one-time cleanup project ("let's do a cost audit this quarter") rather than an ongoing practice means costs silently regress between audits.
>
> - **Regression drivers** — new services launch, traffic grows, old optimizations get undone by subsequent changes (a right-sized instance type reverted during an unrelated migration, a lifecycle policy forgotten on a new bucket).
> - **The FinOps framing** — continuous practice, not periodic intervention, for the same reason continuous monitoring beats periodic manual log review for reliability.

---

## The FinOps Lifecycle

The standard FinOps Foundation framing describes a continuous, iterating three-phase loop:

| Phase | Core question | Typical activities |
|---|---|---|
| **Inform** | What are we spending, and on what? | Cost allocation/tagging, dashboards, anomaly detection, forecasting |
| **Optimize** | Where can we reduce spend without reducing value delivered? | Right-sizing, commitment purchases (Reserved/Savings Plans), architectural changes, waste elimination |
| **Operate** | How do we make this continuous, not a one-off project? | Automated policies (auto-shutdown of dev environments, enforced tagging at resource-creation time), cost-aware culture, recurring review cadence |

```
Inform -> Optimize -> Operate -> (loop back to Inform, since spend patterns
                                   shift as the architecture and traffic evolve)
```

> **Gotcha:** teams frequently jump straight to "Optimize" (buying Reserved Instances, right-sizing) without a solid "Inform" foundation (accurate, granular cost attribution).
>
> - Optimizing spend you can't attribute to a specific team/service/feature means you can't tell whether an optimization helped the thing that mattered.
> - It may just move cost around so the aggregate looks better, while a specific wasteful workload stays untouched because nobody could see it was theirs.

---

## Cost Allocation: Tagging, Showback, Chargeback

```
Mandatory tagging schema (enforced at resource creation via policy, not convention):
  team: <owning-team>
  environment: <prod|staging|dev>
  cost-center: <finance-cost-center-id>
  service: <logical-service-name>
```

| Mechanism | What it does | Organizational effect |
|---|---|---|
| Showback | Reports cost attribution to teams without actually charging their budget | Visibility/awareness without direct financial consequence — a common, lower-friction first step |
| Chargeback | Actually debits the cost against the owning team's budget | Creates real financial incentive to optimize, but requires accurate, trusted allocation data (see gotcha) and organizational buy-in on the model |

> **Gotcha:** chargeback built on incomplete or inaccurate allocation data actively damages trust in the entire FinOps practice.
>
> - **How it breaks** — a team is charged for cost caused by a shared resource misattributed to them, or untagged/unallocatable "shared cost" is dumped disproportionately onto whichever team has the most easily-identifiable usage.
> - **Consequence** — the team reasonably disputes the model; repeated disputes erode willingness to engage with cost data at all.
> - **Rule** — showback with high-quality attribution is a necessary trust-building prerequisite before chargeback, not something to skip.

```bash
# AWS Cost Explorer — cost grouped by tag
aws ce get-cost-and-usage \
  --time-period Start=2026-10-01,End=2026-11-01 \
  --granularity MONTHLY \
  --metrics UnblendedCost \
  --group-by Type=TAG,Key=team
```

**Gotcha — untagged/unallocatable resources:** a meaningful fraction of real-world spend resists clean per-team attribution — shared networking/NAT Gateway cost, a shared Kubernetes control plane, a shared observability stack. Mature FinOps practice explicitly defines a "shared cost" policy instead of ignoring it or distributing it arbitrarily:

| Shared-cost policy option | Note |
|---|---|
| Evenly split | Simple, but ignores usage differences |
| Split by proportional usage | Fairer, needs a usage metric |
| Allocated to a platform team's own budget | Rather than silently distributed |

> **Key insight:** an inconsistent or undefined shared-cost policy is a common, specific source of chargeback disputes.

---

## Compute Cost Levers

| Lever | Mechanism | Trade-off |
|---|---|---|
| Reserved Instances / Savings Plans | Commit to a usage baseline (1 or 3 years) for a significant (~30-70%) discount vs on-demand | Reduced flexibility — a commitment sized for the wrong future baseline (overestimated growth, an architecture migration reducing instance need) becomes wasted spend on unused commitment |
| Spot / Preemptible instances | Use spare capacity at the current Spot price (no bidding) at a steep discount (up to ~90% off), reclaimable by the provider with short notice | Only suitable for interruption-tolerant workloads (stateless, checkpoint-able, or already redundant across many instances) — see `03-cloud-aws` autoscaling deep-dive for interruption handling mechanics |
| Right-sizing | Match provisioned instance size to actual observed utilization, not a conservatively-large guess made at initial launch | Requires ongoing measurement (utilization drifts as workload changes) — a one-time right-sizing exercise decays in accuracy over time |
| Scheduled shutdown (non-prod) | Stop dev/staging/test environments outside working hours — they don't need to run 24/7 | Requires tooling/automation discipline (a manually-remembered shutdown is unreliable) and occasionally inconveniences out-of-hours work, which needs an explicit override path |

```bash
# Identify right-sizing candidates: compare provisioned vs actual utilization
aws ce get-rightsizing-recommendation --service AmazonEC2
```

> **Gotcha:** a Savings Plan/Reserved Instance commitment is a *financial* bet on future usage shape, not merely a technical optimization.
>
> - Committing on today's footprint without accounting for a planned migration within the term (e.g. to serverless, or to a different instance family) can leave you paying for capacity you no longer use.
> - Size commitments against the architecture roadmap, not just current-state usage snapshots.

---

## Storage & Data Transfer Cost Levers

| Lever | Mechanism |
|---|---|
| Storage lifecycle tiering | Automatically move aging, infrequently-accessed data to cheaper storage classes (see `03-cloud-aws` S3 deep-dive for the consistency/retrieval-latency trade-offs of each tier) |
| Snapshot/backup retention policy | Unbounded snapshot retention silently accumulates cost indefinitely — explicit retention policies (see `12-databases-storage` backup-restore deep-dive) bound this |
| Data transfer awareness | Cross-AZ and cross-region data transfer is frequently the single most underestimated cost line item in a cloud bill — architecting for data locality (co-locating chatty services in the same AZ where latency/cost trade-offs allow) directly reduces it |

> **Gotcha:** cross-AZ data transfer is easy to miss in architecture review — it has no distinct, obviously-named line item like "EC2 compute" or "S3 storage"; it's billed as generic "data transfer."
>
> - **Cause** — a chatty microservices architecture spread across multiple AZs for availability (a *correct* reliability decision) accumulates substantial cross-AZ transfer cost as a direct side effect.
> - **Trade-off, not a bug** — single-AZ is cheaper but less available; don't "fix" it by sacrificing availability.
> - **Action** — be deliberate about it rather than discovering it accidentally on an invoice.

---

## Kubernetes-Specific Cost Levers

(Full mechanics, including worked right-sizing example, in the dedicated deep-dive.)

```yaml
resources:
  requests:
    cpu: 250m
    memory: 256Mi
  limits:
    cpu: 500m
    memory: 256Mi
```

The gap between a pod's **requests** (what the scheduler reserves/bin-packs against) and its **actual usage** is the core Kubernetes cost-optimization target — a fleet of pods requesting far more than they actually use forces the cluster autoscaler to provision more nodes than genuinely necessary, since bin-packing decisions are made against requests, not real-time usage.

| Tool/mechanism | Role |
|---|---|
| Vertical Pod Autoscaler (recommender mode) | Observes actual usage over time, recommends (without auto-applying, in recommender-only mode) more accurate request values |
| Cluster Autoscaler / Karpenter | Adds nodes for pending/unschedulable pods and removes underutilized ones — Karpenter consolidates more aggressively and supports more flexible instance-type selection |
| Kubecost / OpenCost | Allocates cluster-level cloud spend down to namespace/workload/label granularity — the Kubernetes-specific instantiation of the "Inform" phase |

> **Gotcha:** setting requests == limits (common "for predictability") trades cost efficiency for scheduling simplicity.
>
> - A pod that only occasionally needs its full limit, but requests (and therefore reserves) it permanently, blocks the scheduler from bin-packing other workloads into that reserved-but-unused capacity.
> - requests == limits can suit latency-sensitive workloads that want their ceiling reserved and Guaranteed QoS, but it does not prevent CPU throttling at the limit (per `01-linux-systems`'s cgroup throttling coverage).
> - Full right-sizing trade-off analysis is in the dedicated deep-dive.

---

## Unit Economics

(Full worked methodology in the dedicated deep-dive.)

- **What it is** — translates aggregate infrastructure spend into a cost per meaningful business unit: cost per customer, per API request, per transaction.
- **What it answers** — "is our infrastructure cost scaling sustainably relative to the value/revenue it supports?" — which aggregate spend alone cannot answer.
- **When a rising bill is a problem** — only if it's growing *faster* than the business activity driving it.

> **Gotcha:** reporting raw spend trending upward without unit-economics context invites an unproductive "just cut costs" reaction.
>
> - **The useful question** — is cost-per-unit improving, flat, or worsening relative to growth?
> - **Example** — a 30% cost increase alongside 50% user growth is a *unit-economics improvement* (each unit got cheaper to serve), even though the raw bill went up.
> - **Failure** — conflating the two in a budget conversation leads to the wrong conclusion and potentially harmful blanket cost-cutting applied to a genuinely healthy trend.

---

## Common Production Failure Patterns

- **Forgotten dev/test resources accumulating indefinitely**: a temporary environment, a one-off load-testing cluster, a proof-of-concept database — spun up for a specific purpose and never torn down, silently accruing cost with zero ongoing value, often discovered only during a periodic cost audit (see the FinOps-as-ongoing-practice gotcha above for why audits alone aren't sufficient prevention).
- **Chargeback disputes from poor allocation data**: see Cost Allocation gotcha above.
- **Reserved capacity committed against a since-changed architecture**: see Compute Cost Levers gotcha above.
- **Cross-AZ/cross-region data transfer surprise**: see Storage & Data Transfer gotcha above.
- **Kubernetes requests far exceeding actual usage, inflating node count**: see Kubernetes-Specific Cost Levers gotcha above — a very common, high-leverage optimization target precisely because it's invisible without dedicated tooling (Kubecost/VPA) and tends to compound across every workload in a cluster.
- **Unbounded snapshot/log/backup retention**: a policy gap (not an explicit decision) that silently grows storage cost linearly over time with zero corresponding benefit past the genuinely-needed retention window.
- **Raw spend panic without unit-economics context**: see Unit Economics gotcha above — leads to indiscriminate cost-cutting that can damage a genuinely healthy, scaling-appropriately system.

> **Gotcha:** most of these patterns are invisible until someone looks — each needs an automated detection or policy, not a reminder.
