# FinOps & Cost Optimization — Cheatsheet

## FinOps Lifecycle

| Phase | Question | Activities |
|---|---|---|
| Inform | What are we spending, on what? | Tagging, dashboards, anomaly detection |
| Optimize | Where can we cut without losing value? | Right-sizing, commitments, waste removal |
| Operate | How do we sustain this? | Automated policy, cadence, culture |

---

## Cost Allocation

| Mechanism | Effect |
|---|---|
| Showback | Visibility only, no budget impact |
| Chargeback | Real budget debit — needs trusted allocation data first |

---

## Compute Levers

| Lever | Discount | Trade-off |
|---|---|---|
| Reserved/Savings Plans | ~30-70% | Commitment risk if architecture changes |
| Spot/Preemptible | up to ~90% | Only for interruption-tolerant workloads |
| Right-sizing | Varies | Needs ongoing re-measurement |
| Scheduled shutdown (non-prod) | ~up to 65% (nights/weekends) | Needs automation + override path |

---

## Kubernetes Cost

| Tool | Role |
|---|---|
| VPA (recommender) | Suggests accurate request values |
| Cluster Autoscaler / Karpenter | Add nodes for pending pods, remove underused ones; Karpenter consolidates more aggressively |
| Kubecost / OpenCost | Allocates spend to namespace/workload |

---

## Commands Quick Reference

| Command | Purpose |
|---|---|
| `aws ce get-cost-and-usage --group-by Type=TAG,Key=team` | Cost by tag |
| `aws ce get-rightsizing-recommendation --service AmazonEC2` | Right-sizing candidates |

---

## Gotchas (one-liners)

- Cost optimization as a one-time project regresses silently between audits — must be continuous.
- Chargeback on bad allocation data destroys trust — fix "Inform" before "Optimize."
- Shared/unallocatable cost needs an explicit split policy, not silence or arbitrary distribution.
- Reserved capacity committed against an architecture that later changes = wasted spend.
- Cross-AZ/region data transfer is the most commonly underestimated line item.
- K8s requests >> actual usage inflates node count — requests, not usage, drive bin-packing.
- Rising raw spend is only bad relative to unit economics — check cost-per-unit before cutting.
