# Deep Dive: Cost and Capacity Optimization (Bin-Packing and Scheduling Economics)

> **Scope deliberately narrowed.** Request right-sizing — measuring the request-vs-usage gap,
> VPA recommender workflow, overcommit ratios — is covered in depth in
> `20-finops-cost-optimization/deep-dives/kubernetes-cost-rightsizing.deep-dive.md` and is
> **not repeated here**. This file assumes requests are already approximately correct and asks
> the next question: *given those requests, how much of the hardware you pay for actually gets
> used, and what scheduling and node-shape decisions move that number?*
>
> Related: `autoscaling-hpa-vpa-karpenter.deep-dive.md` (the autoscaler loops),
> `kubernetes-resource-management-qos.deep-dive.md` (allocatable arithmetic),
> `kubernetes-scheduler-internals.deep-dive.md` (placement mechanics).

---

## The Three Numbers and the Two Ratios

Every Kubernetes cost conversation is confused until these are separated.

```
┌─────────────────────────── what you PAY for ────────────────────────────┐
│  NODE CAPACITY                                       16 vCPU / 64 GiB   │
│  ┌────────────────────────────────────────────────────────────────────┐ │
│  │ reserved: kube-reserved + system-reserved + eviction threshold     │ │
│  │                                            ~1.1 vCPU / ~4.2 GiB    │ │
│  ├────────────────────────────────────────────────────────────────────┤ │
│  │ ALLOCATABLE                                14.9 vCPU / 59.8 GiB    │ │
│  │  ┌──────────────────────────────────────────────────────────────┐  │ │
│  │  │ DaemonSet requests                      1.4 vCPU / 3.2 GiB   │  │ │
│  │  ├──────────────────────────────────────────────────────────────┤  │ │
│  │  │ REQUESTED by workload pods             10.2 vCPU / 41 GiB    │  │ │
│  │  │   ┌────────────────────────────────────────────────────────┐ │  │ │
│  │  │   │ ACTUALLY USED                       4.1 vCPU / 29 GiB  │ │  │ │
│  │  │   └────────────────────────────────────────────────────────┘ │  │ │
│  │  ├──────────────────────────────────────────────────────────────┤  │ │
│  │  │ ███ STRANDED: allocatable − requested  3.3 vCPU / 15.6 GiB  │  │ │
│  │  │     unschedulable in practice, 100% paid for                │  │ │
│  │  └──────────────────────────────────────────────────────────────┘  │ │
│  └────────────────────────────────────────────────────────────────────┘ │
└─────────────────────────────────────────────────────────────────────────┘
```

| Ratio | Formula | What it measures | Who fixes it |
|---|---|---|---|
| **Bin-packing / allocation efficiency** | `Σ requests / Σ allocatable` | How much of the hardware the **scheduler** was able to hand out | Platform team — node shapes, scheduling constraints, autoscaler |
| **Utilisation efficiency** | `Σ actual usage / Σ requests` | How honest the requests are | App teams — right-sizing (**the other file**) |
| **True efficiency** | product of the two = `usage / allocatable` | What you actually get for the money | Both |

```
Example: bin-packing 68%  ×  utilisation 40%  =  true efficiency 27%
         You are paying for 3.7× the compute your applications consume.
```

> **Key insight:** These two ratios have **different owners and different fixes**, and
> conflating them produces failed optimisation programmes. Right-sizing a fleet from 40% to 80%
> utilisation while bin-packing stays at 68% leaves a third of the hardware stranded no matter
> how perfect every request becomes. Bin-packing is a **platform** problem, and it is the one
> nobody measures.

**Gotcha:** `kubectl top node` shows the **utilisation** column and nothing about requests.
A platform team staring at `kubectl top` will conclude "the nodes are only 30% busy, we should
cut node count" — and then discover every new pod goes Pending, because the *requested* fraction
was 93%. Always read `kubectl describe node | grep -A5 'Allocated resources'` alongside it.

---

## Measuring Bin-Packing

```bash
# Per-node: requested vs allocatable, sorted by waste
kubectl get nodes -o json | jq -r '.items[].metadata.name' | while read n; do
  kubectl describe node "$n" | awk -v node="$n" '
    /Allocatable:/        {a=1}
    a && /^  cpu:/        {alloc_cpu=$2; a=0}
    /Allocated resources:/{r=1}
    r && /^  cpu /        {req=$2; gsub(/[()m%]/,"",req); r=0}
    END { printf "%-48s alloc=%-8s requested=%s\n", node, alloc_cpu, req }'
done
```

```promql
# Cluster-wide CPU bin-packing ratio
sum(kube_pod_container_resource_requests{resource="cpu", node!=""})
  /
sum(kube_node_status_allocatable{resource="cpu"})

# Cluster-wide memory bin-packing ratio
sum(kube_pod_container_resource_requests{resource="memory", node!=""})
  /
sum(kube_node_status_allocatable{resource="memory"})

# Per-node stranded CPU — the actual waste, in cores
sum by (node) (kube_node_status_allocatable{resource="cpu"})
  -
sum by (node) (kube_pod_container_resource_requests{resource="cpu"})

# The DOMINANT dimension tells you which way to re-shape nodes.
# If CPU ratio is 0.90 and memory ratio is 0.45 → you are CPU-bound → use memory-light
# instance families (c-family). The reverse → r-family.
```

| Bin-packing ratio | Verdict |
|---|---|
| **> 85%** | Excellent. Further gains come from right-sizing, not node shape |
| **70–85%** | Healthy. Normal headroom + fragmentation |
| **50–70%** | Significant stranding. Investigate node shape and scheduling constraints |
| **< 50%** | Something structural: oversized nodes, restrictive affinity, or a huge pod that cannot be packed |

**Gotcha:** A healthy cluster **should not** be at 100% bin-packing. You need headroom for
rolling updates (`maxSurge` creates temporary extra pods), node failure absorption, and burst.
Targeting 100% guarantees pending pods during every deploy. **~80% is the practical ceiling**
for a cluster with rolling deployments.

---

## Node Shape: Few Large vs Many Small

| Dimension | **Few large nodes** (e.g. 8 × `m6a.8xlarge`, 32 vCPU) | **Many small nodes** (e.g. 64 × `m6a.xlarge`, 4 vCPU) |
|---|---|---|
| **Bin-packing efficiency** | ★★★ Large bins absorb odd-sized pods; less per-node rounding waste | ★ A 3-vCPU pod on a 4-vCPU node strands 1 vCPU, every time |
| **System overhead fraction** | ★★★ `kube-reserved` is sublinear — GKE reserves 2% above 128 GiB vs 25% of the first 4 GiB | ★ Reservation can be 20–25% of a small node |
| **DaemonSet tax** | ★★★ One copy of each agent per node, amortised over 32 vCPU | ★ The *same* agent set on 4 vCPU — often 15–25% of the node |
| **Blast radius** | ★ One node loss = 1/8 of the cluster | ★★★ One node loss = 1/64 |
| **Pods-per-node ceiling** | ★ Kubelet default 110; EKS caps by ENI/IP math | ★★★ Rarely binding |
| **IP exhaustion** | ★★★ Fewer ENIs, fewer secondary IPs consumed | ★ Each node burns a chunk of subnet; VPC-CNI prefix delegation becomes mandatory |
| **Scheduling latency / spread** | ★★ Fewer placement options for anti-affinity | ★★★ Easy topology spread |
| **Scale-down granularity** | ★ Draining a 32-vCPU node is a big, slow, disruptive event | ★★★ Fine-grained, cheap |
| **Noisy neighbour** | ★ 60 pods sharing L3 cache and NIC | ★★★ Natural isolation |
| **Per-pod node cost efficiency** | ★★★ | ★ |

### The DaemonSet tax, quantified

A realistic agent set: CNI, kube-proxy, CSI node plugin, log shipper, metrics agent, security
agent, node-problem-detector.

| Agent | CPU request | Memory request |
|---|---|---|
| `aws-node` / CNI | 25m | 64Mi |
| `kube-proxy` | 100m | 64Mi |
| `ebs-csi-node` | 30m | 120Mi |
| `fluent-bit` / vector | 100m | 256Mi |
| `node-exporter` | 50m | 64Mi |
| runtime security agent | 200m | 512Mi |
| `node-problem-detector` | 20m | 80Mi |
| **Total per node** | **525m** | **1160Mi** |

| Node type | vCPU | DaemonSet CPU as % of allocatable |
|---|---|---|
| `m6a.large` (2 vCPU) | 1.93 alloc | **27.2%** |
| `m6a.xlarge` (4) | 3.92 | **13.4%** |
| `m6a.2xlarge` (8) | 7.91 | **6.6%** |
| `m6a.4xlarge` (16) | 15.89 | **3.3%** |
| `m6a.8xlarge` (32) | 31.85 | **1.6%** |

> **Key insight:** Going from `m6a.large` to `m6a.4xlarge` reclaims **24% of every node's CPU**
> from DaemonSet overhead alone — before any bin-packing improvement. On a 200-vCPU fleet that
> is 48 vCPU of pure recovered capacity, for free, with a one-line instance-type change.

### Pod-per-node ceilings

| Platform | Limit | Mechanism |
|---|---|---|
| Kubelet default | 110 | `--max-pods` |
| EKS, VPC-CNI default | `(ENIs × (IPs/ENI − 1)) + 2` | `m6a.xlarge`: 4 ENI × 14 + 2 = **58** |
| EKS, prefix delegation | `(ENIs × ((IPs/ENI − 1) × 16)) + 2`, capped at 110 | `m6a.xlarge` → **110** |
| GKE | 110 default; per-node `/24` alias range | Subnet-driven |

**Gotcha:** Big nodes without prefix delegation are a trap. An `m6a.8xlarge` (32 vCPU) with
default VPC-CNI gets **234 IPs** but kubelet caps at 110 pods — fine. But an `m6a.2xlarge`
(8 vCPU) gets only **58** pods: if your average pod requests 100m CPU, you can only place 58
pods × 100m = 5.8 of 7.9 allocatable vCPU. **You are IP-bound, not CPU-bound**, and 27% of the
node is unreachable. Enable `ENABLE_PREFIX_DELEGATION=true` before sizing up.

### The practical answer

Not "large" or "small" — **heterogeneous, chosen per workload**:

| Workload shape | Node family |
|---|---|
| Many small stateless pods (100–500m) | Medium (8–16 vCPU), high pod density, prefix delegation on |
| JVM / memory-heavy services | `r`-family; memory is the binding dimension |
| CPU-bound encoders / compilers | `c`-family |
| A few huge pods (16 vCPU ML workers) | Large nodes sized to **an exact multiple** of the pod |
| Batch / interruptible | Spot, mixed families, large |
| Singletons with licence costs | Smallest node that fits |

Karpenter makes this nearly free — one NodePool, a broad `instance-category` requirement, and it
picks per-decision. With Cluster Autoscaler the same policy means 15+ hand-maintained ASGs.

---

## Spot Capacity in Kubernetes Specifically

Spot is a 60–90% discount in exchange for a **2-minute (AWS) / 30-second (GCP) eviction
notice**. The Kubernetes-specific question is how to make that survivable.

### The node-pool shape

```yaml
# Karpenter: two NodePools. Spot preferred, on-demand as the floor.
apiVersion: karpenter.sh/v1
kind: NodePool
metadata: { name: spot }
spec:
  weight: 100                       # higher weight = Karpenter prefers this pool
  template:
    spec:
      taints:
        - key: capacity-type
          value: spot
          effect: NoSchedule        # OPT-IN: only tolerating workloads land here
      requirements:
        - { key: karpenter.sh/capacity-type, operator: In, values: ["spot"] }
        - { key: karpenter.k8s.aws/instance-category, operator: In, values: ["c","m","r"] }
        - { key: karpenter.k8s.aws/instance-generation, operator: Gt, values: ["5"] }
        # BREADTH is the single biggest driver of spot stability.
        # 3 instance types across 3 AZs = 9 pools. 15 types × 3 AZ = 45 pools.
      nodeClassRef: { group: karpenter.k8s.aws, kind: EC2NodeClass, name: default }
  disruption:
    consolidationPolicy: WhenEmptyOrUnderutilized
    budgets:
      - nodes: "20%"
---
apiVersion: karpenter.sh/v1
kind: NodePool
metadata: { name: on-demand }
spec:
  weight: 10
  template:
    spec:
      requirements:
        - { key: karpenter.sh/capacity-type, operator: In, values: ["on-demand"] }
      nodeClassRef: { group: karpenter.k8s.aws, kind: EC2NodeClass, name: default }
```

```yaml
# Workload side: tolerate the taint, PREFER spot, but allow on-demand fallback
spec:
  tolerations:
    - key: capacity-type
      operator: Equal
      value: spot
      effect: NoSchedule
  affinity:
    nodeAffinity:
      preferredDuringSchedulingIgnoredDuringExecution:
        - weight: 100
          preference:
            matchExpressions:
              - { key: karpenter.sh/capacity-type, operator: In, values: ["spot"] }
```

> **Key insight:** Use a **taint on the spot pool plus a toleration on safe workloads**, not a
> `nodeSelector` pinning workloads to spot. The taint makes spot **opt-in** (safe default:
> nothing lands there), while `preferred` affinity keeps on-demand available as automatic
> overflow when spot capacity is unavailable. A hard `nodeSelector` on spot turns a spot
> capacity shortage into a production outage.

### Surviving interruption

| Control | What it does | Configuration |
|---|---|---|
| **PodDisruptionBudget** | Caps concurrent voluntary disruptions during drain | `minAvailable: 60%` — see the trap below |
| **Topology spread across capacity-type** | Prevents all replicas on spot | `topologySpreadConstraints` on `karpenter.sh/capacity-type` |
| **Interruption handling** | Consumes the EC2 rebalance/termination signal and cordons+drains early | Karpenter: `--interruption-queue` (SQS). CA: AWS Node Termination Handler |
| **`terminationGracePeriodSeconds`** | Must be **well under 120s** | 30–60s |
| **preStop hook** | Deregister from LB before SIGTERM | `sleep 10` is the classic, crude, effective fix |
| **Capacity-type spread for stateful** | Keep quorum members off spot entirely | Hard `nodeAffinity` to on-demand |

```yaml
# Guarantee at least half the replicas are on on-demand
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: karpenter.sh/capacity-type
    whenUnsatisfiable: ScheduleAnyway      # never block scheduling over this
    labelSelector:
      matchLabels: { app: checkout }
```

### What is actually safe on spot

| Workload | Spot-safe? | Why |
|---|---|---|
| Stateless HTTP services, ≥3 replicas, behind a LB | **Yes** | Interruption = one pod reschedules |
| CI runners, build agents | **Yes** | Retriable by construction |
| Batch/ETL with checkpointing | **Yes** | Resumes from checkpoint |
| Batch without checkpointing, 6-hour runtime | **No** | A single interruption wastes the whole run |
| Stateful quorum members (etcd, Kafka, Zookeeper) | **No** | Correlated interruption across an instance type = quorum loss |
| Databases with a single writer | **No** | Failover cost exceeds the savings |
| Anything holding an RWO volume with slow detach | **Risky** | 6-min force-detach > 2-min notice |

**Gotcha — the correlated-interruption trap.** Spot interruptions are **not independent**. AWS
reclaims capacity by instance type *and* AZ, so a NodePool restricted to `m5.2xlarge` in one AZ
can lose **every node simultaneously**. Breadth is the mitigation: 15+ instance types across 3
AZs makes a simultaneous full reclaim vanishingly unlikely. A PDB will not save you — it only
governs *voluntary* drains; a spot reclaim that outruns the drain is involuntary.

---

## Scheduler-Side Levers

Every scheduling constraint you add **reduces bin-packing efficiency**. The question is always
whether the availability you buy is worth the capacity you strand.

### Topology spread constraints

```yaml
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: topology.kubernetes.io/zone
    whenUnsatisfiable: DoNotSchedule        # HARD
    labelSelector: { matchLabels: { app: checkout } }
    minDomains: 3                            # 1.27+: require 3 zones to exist
    nodeAffinityPolicy: Honor                # 1.26+: respect nodeAffinity when counting domains
  - maxSkew: 2
    topologyKey: kubernetes.io/hostname
    whenUnsatisfiable: ScheduleAnyway        # SOFT
    labelSelector: { matchLabels: { app: checkout } }
```

| Setting | Availability | Cost impact |
|---|---|---|
| `maxSkew: 1` + `DoNotSchedule` on zone | ★★★ Perfect zone balance | **High** — pods go Pending rather than imbalance; forces node provisioning in a specific zone even when another has room |
| `maxSkew: 1` + `ScheduleAnyway` | ★★ Best-effort | **Low** — scoring preference only |
| `maxSkew: 3` + `DoNotSchedule` on hostname | ★★ Prevents clumping | Moderate |
| `podAntiAffinity` `requiredDuringScheduling` on hostname | ★★★ One pod per node | **Very high** — forces `replicas` nodes to exist; replicas > nodes = permanent Pending |
| `podAntiAffinity` `preferredDuringScheduling` | ★★ | Low |

> **Key insight:** `requiredDuringSchedulingIgnoredDuringExecution` pod anti-affinity on
> `kubernetes.io/hostname` is the most expensive single line in Kubernetes. It guarantees one
> node per replica. A 40-replica Deployment with it forces 40 nodes to exist regardless of how
> small the pods are. Use `topologySpreadConstraints` with `maxSkew` instead — it expresses
> "spread out" without "exclusively own a node".

Also note: anti-affinity is **O(pods × nodes)** in the scheduler's filter phase. On large
clusters it is a measurable scheduling-latency regression, not just a cost one.

### The descheduler

The scheduler places a pod **once** and never revisits it. Over hours, placement drifts:
nodes scale in, pods restart unevenly, constraints change. The descheduler evicts pods so the
scheduler can re-place them.

```yaml
apiVersion: descheduler/v1alpha2
kind: DeschedulerPolicy
profiles:
  - name: rebalance
    pluginConfig:
      - name: RemoveDuplicates                   # >1 replica of a RS on the same node
      - name: LowNodeUtilization
        args:
          thresholds:        { cpu: 25, memory: 25, pods: 25 }   # "underutilised" nodes
          targetThresholds:  { cpu: 70, memory: 70, pods: 70 }   # "overutilised" nodes
          # Pods are evicted from OVER-utilised nodes toward UNDER-utilised ones
      - name: HighNodeUtilization                # the COST-oriented strategy:
        args:                                    # evict from UNDER-utilised nodes to
          thresholds: { cpu: 20, memory: 20 }    # consolidate, enabling scale-down
      - name: RemovePodsViolatingTopologySpreadConstraint
      - name: RemovePodsViolatingInterPodAntiAffinity
      - name: RemovePodsHavingTooManyRestarts
        args: { podRestartThreshold: 100, includingInitContainers: true }
    plugins:
      balance:
        enabled: [RemoveDuplicates, HighNodeUtilization, RemovePodsViolatingTopologySpreadConstraint]
      deschedule:
        enabled: [RemovePodsViolatingInterPodAntiAffinity, RemovePodsHavingTooManyRestarts]
```

| Strategy | Goal | Use when |
|---|---|---|
| `LowNodeUtilization` | **Spread** load evenly | Performance/noisy-neighbour concerns |
| `HighNodeUtilization` | **Consolidate** onto fewer nodes | **Cost** — pairs with `MostAllocated` scheduler scoring + CA scale-down |
| `RemoveDuplicates` | Spread replicas off shared nodes | Availability |
| `RemovePodsViolatingTopologySpreadConstraint` | Repair drifted spread | After zone events |

**Pair it with the right scheduler scoring plugin:**

```yaml
# KubeSchedulerConfiguration: bin-pack instead of the default spread
apiVersion: kubescheduler.config.k8s.io/v1
kind: KubeSchedulerConfiguration
profiles:
  - schedulerName: default-scheduler
    pluginConfig:
      - name: NodeResourcesFit
        args:
          scoringStrategy:
            type: MostAllocated        # default is LeastAllocated (spreads!)
            resources:
              - { name: cpu,    weight: 1 }
              - { name: memory, weight: 1 }
```

> **Key insight:** The default `NodeResourcesFit` scoring strategy is **`LeastAllocated`** —
> it actively **spreads** pods across nodes, which is the *opposite* of bin-packing. Switching
> to `MostAllocated` is a single config change that directly improves the bin-packing ratio and
> enables scale-down. It trades per-pod isolation for density; make it a deliberate choice, not
> an accident of defaults.

**Gotcha:** The descheduler has **no awareness of what happens next**. It evicts a pod; the
scheduler may put it back on the same node, and the descheduler evicts it again. Guard with
`maxNoOfPodsToEvictPerNode`, `evictionFailureEventNotification`, a PDB on everything, and the
`--dry-run` mode first. Karpenter users should generally **not** run the descheduler's
utilisation strategies — Karpenter consolidation already does this, and the two will fight.

---

## Karpenter Consolidation Economics

Cluster Autoscaler can only change **counts** within fixed-shape groups. It can never say "these
pods would fit on a cheaper machine". Karpenter can, and that is where the stranded capacity
goes.

```
BEFORE (what fixed node groups converge to)
┌──────────────────┐ ┌──────────────────┐ ┌──────────────────┐
│ m5.2xlarge       │ │ m5.2xlarge       │ │ m5.2xlarge       │
│ 8 vCPU / 32 GiB  │ │ 8 vCPU / 32 GiB  │ │ 8 vCPU / 32 GiB  │
│ requested: 3.1   │ │ requested: 2.4   │ │ requested: 1.2   │
│ ███░░░░░ 39%     │ │ ██░░░░░░ 30%     │ │ █░░░░░░░ 15%     │
│ $0.384/h         │ │ $0.384/h         │ │ $0.384/h         │
└──────────────────┘ └──────────────────┘ └──────────────────┘
  total requested 6.7 vCPU   total paid 24 vCPU   $1.152/h

AFTER consolidation (single-node replacement + multi-node consolidation)
┌───────────────────────────┐
│ m6a.2xlarge               │   8 vCPU / 32 GiB
│ requested: 6.7 + 1×DS tax │   ~7.3 of 7.91 allocatable → fits on one node
│ ███████░ 92%              │
│ $0.3456/h                 │
└───────────────────────────┘
  $1.152/h → $0.3456/h   =  70% reduction on this slice
```

### The three consolidation actions

| Action | Trigger | Effect |
|---|---|---|
| **Empty node deletion** | Node has only DaemonSet pods | Terminate. Pure win |
| **Multi-node consolidation** | Pods from N nodes fit on fewer | Launch replacement(s), drain, terminate. Reduces **count** |
| **Single-node replacement** | One node's pods fit on a **cheaper type** | Launch cheaper, drain onto it, terminate. Reduces **unit price** — CA cannot do this at all |

```yaml
spec:
  disruption:
    consolidationPolicy: WhenEmptyOrUnderutilized   # v1 naming
    consolidateAfter: 1m                            # how long a node must look consolidatable
    budgets:
      - nodes: "15%"                                 # steady state
      - nodes: "0"                                   # freeze during business hours
        schedule: "0 8 * * mon-fri"                  # UTC
        duration: 10h
      - nodes: "3"                                   # cap absolute churn overnight
        reasons: ["Underutilized"]
```

| `consolidationPolicy` | Behaviour |
|---|---|
| `WhenEmpty` | Only deletes nodes with zero workload pods. Conservative; almost no churn |
| `Balanced` (1.14+) | Same candidates as below, but acts only when the savings justify the pod disruption |
| `WhenEmptyOrUnderutilized` | Full consolidation incl. cheaper-type replacement. Maximum savings, maximum churn |

**The churn cost is real and must be priced in:**

- Every consolidation = pod restarts = connection resets, JVM re-warm, cache cold start.
- Replacement nodes pull images again (unless an AMI cache / registry mirror is in place).
- `consolidateAfter: 1m` on a bursty workload produces continuous reshuffling.

**Rules of thumb:**

| Environment | `consolidationPolicy` | `consolidateAfter` | `budgets` |
|---|---|---|---|
| Dev/staging | `WhenEmptyOrUnderutilized` | `30s` | `100%` |
| Production, stateless | `WhenEmptyOrUnderutilized` | `5m`–`15m` | `10%`, zero during business hours |
| Production, stateful | `WhenEmpty` | `5m` | `1` node, plus `karpenter.sh/do-not-disrupt` on the pods |

```yaml
# Pod-level opt-out, for anything that genuinely must not move
metadata:
  annotations:
    karpenter.sh/do-not-disrupt: "true"
```

**Gotcha:** `karpenter.sh/do-not-disrupt` on a **long-running pod with no end** permanently
pins its node. Karpenter will never consolidate it, never apply drift (so it never gets the new
patched AMI), and `expireAfter` will be blocked. Use it on Jobs and migrations, not on
Deployments — for Deployments, use a PDB, which blocks *rate* rather than *ever*.

---

## Namespace Chargeback via ResourceQuota

Showback tells teams what they cost. **ResourceQuota is the only mechanism that makes the number
binding.**

```yaml
apiVersion: v1
kind: ResourceQuota
metadata: { name: team-payments-budget, namespace: payments }
spec:
  hard:
    requests.cpu: "120"              # ← THE budget line. Requests, not usage: this is what
    requests.memory: 480Gi           #   drives node provisioning and therefore the bill
    limits.cpu: "240"
    limits.memory: 960Gi
    requests.storage: 8Ti
    persistentvolumeclaims: "80"
    services.loadbalancers: "3"      # each one is a standing cloud charge
    services.nodeports: "0"
    count/jobs.batch: "40"
    pods: "600"
```

**Translating a quota into money** (`eu-west-1`, `m6a.2xlarge` on-demand $0.3456/h, 7.91 vCPU
and 29.7 GiB allocatable after reservations and DaemonSet tax):

```
120 vCPU of quota ÷ 7.91 allocatable vCPU/node  =  15.2 → 16 nodes
Memory check: 480 GiB ÷ 29.7 GiB/node = 16.2 → 17 nodes   ← memory is the binding dimension
17 nodes × $0.3456/h × 730 h                    =  $4,289/month committed ceiling

At a realistic 80% bin-packing: effective exposure ≈ $5,361/month
```

| Mechanism | Binding? | Attributes shared cost? | Effort |
|---|---|---|---|
| Kubecost / OpenCost showback | No | Yes (idle, system, network split out) | Low |
| Cloud cost-allocation tags on nodes | No | Only per node pool | Low |
| **ResourceQuota** | **Yes** | No — it caps requests, not actual spend | Medium |
| Dedicated node pools per team + taints | Yes | Yes, exactly | High; destroys bin-packing |

> **Key insight:** ResourceQuota caps **requests**, and requests are what drive node
> provisioning. That makes it a *genuine* cost control, unlike showback dashboards which rely on
> goodwill. The honest limitation: it does not attribute shared cost (control plane, system
> DaemonSets, idle headroom, the stranded capacity), so quota totals across all namespaces will
> always sum to **less** than the actual bill. Allocate that residual explicitly rather than
> pretending it isn't there.

**Gotcha:** Dedicating node pools per team gives perfect attribution and **destroys
bin-packing**. Eight teams × their own node pool = eight separate pools each rounding up to a
whole node and each carrying its own DaemonSet tax and its own headroom. A shared pool with
ResourceQuota consistently costs 25–40% less than per-team pools for the same workloads.
Attribution precision is not free.

---

## Idle and Zombie Resources

These accrue silently and never show up in a utilisation dashboard, because they are not
*running* anything.

### Unbound / unused PVCs

```bash
# PVCs bound to a PV but not mounted by any pod — fully billed, zero use
kubectl get pvc -A -o json | jq -r '
  .items[] | select(.status.phase=="Bound")
  | "\(.metadata.namespace)\t\(.metadata.name)\t\(.spec.resources.requests.storage)"' \
> /tmp/all-pvcs.txt

kubectl get pods -A -o json | jq -r '
  .items[].spec.volumes[]? | select(.persistentVolumeClaim)
  | .persistentVolumeClaim.claimName' | sort -u > /tmp/used-pvcs.txt

awk 'NR==FNR{u[$1];next} !($2 in u)' /tmp/used-pvcs.txt /tmp/all-pvcs.txt
# payments   data-postgres-3     500Gi     ← StatefulSet scaled 4→1; PVCs survive scale-down
# payments   data-postgres-2     500Gi
# analytics  spark-scratch-old   2Ti
```

**Why these exist:** StatefulSet scale-down **never** deletes PVCs (see
`statefulset-and-stateful-workload-patterns.deep-dive.md`). `gp3` at ~$0.088/GiB-month:
`3 TiB × $0.088 = $270/month` for storage attached to nothing.

`StatefulSetAutoDeletePVC` (beta 1.27, GA 1.32) finally offers a declarative fix:

```yaml
spec:
  persistentVolumeClaimRetentionPolicy:
    whenScaled:  Delete      # delete PVCs on scale-down
    whenDeleted: Delete      # delete PVCs when the StatefulSet is deleted
```

### Released PVs

```bash
kubectl get pv --no-headers | awk '$5=="Released" {s+=$2+0; print} END {print "TOTAL:", s}'
# pvc-aa31…  500Gi  RWO  Retain  Released  payments/data-postgres-3
# TOTAL: 3072
```

`reclaimPolicy: Retain` leaves the PV **and the underlying cloud disk** after the PVC is gone.
Correct for safety, expensive if nobody reaps them.

### Orphaned LoadBalancers — the most expensive single class

```bash
# Every LoadBalancer Service in the cluster
kubectl get svc -A --field-selector spec.type=LoadBalancer \
  -o custom-columns='NS:.metadata.namespace,NAME:.metadata.name,IP:.status.loadBalancer.ingress[0].*'

# Cloud-side LBs that no Service claims — these are TRULY orphaned (finalizer removed,
# namespace force-deleted, controller crashed mid-delete)
aws elbv2 describe-load-balancers \
  --query 'LoadBalancers[].{Name:LoadBalancerName,DNS:DNSName,Created:CreatedTime}' --output table
```

| Resource | Base monthly cost (eu-west-1, approximate) |
|---|---|
| Classic ELB | ~$18 + data |
| NLB | ~$16 + NLCU |
| ALB | ~$16 + LCU |
| GCP forwarding rule | ~$18 + data |

**30 orphaned ALBs ≈ $480/month doing literally nothing.** The structural fix is Gateway API or
`alb.ingress.kubernetes.io/group.name` — many routes, one load balancer
(`ingress-gateway-api.deep-dive.md`).

### Other recurring zombies

| Zombie | Detection | Typical cost |
|---|---|---|
| Completed Jobs retained forever | `kubectl get jobs -A \| grep 1/1` with old age | etcd bloat; no direct $ |
| Evicted Failed pods accumulating | `--field-selector status.phase=Failed` | etcd bloat, slow `kubectl` |
| Unused ConfigMaps/Secrets | No pod references them | Negligible $, real etcd cost |
| **Over-requested DaemonSets** | DaemonSet requests × node count | **Large** — see below |
| Orphaned EBS volumes (no PV) | `aws ec2 describe-volumes --filters Name=status,Values=available` | $0.088/GiB-month |
| Idle dev/staging clusters overnight | Node-hours outside business hours | 65% of a dev cluster's bill |
| Unattached Elastic IPs | `aws ec2 describe-addresses` with no association | ~$3.60/month each |

**The DaemonSet multiplier, concretely:** a security agent requesting `500m` CPU "to be safe" on
a 120-node cluster reserves **60 vCPU** permanently — about 8 × `m6a.2xlarge`, ~$2,020/month —
for an agent whose p99 usage is 40m. DaemonSet requests are multiplied by node count and are the
single highest-leverage right-sizing target in any cluster.

```promql
# DaemonSet requested CPU, fleet-wide, ranked
sort_desc(
  sum by (daemonset) (
    kube_pod_container_resource_requests{resource="cpu"}
    * on(namespace,pod) group_left(daemonset)
      label_replace(kube_pod_owner{owner_kind="DaemonSet"}, "daemonset", "$1", "owner_name", "(.*)")
  )
)
```

**Gotcha:** Cleaning up zombies is **unrecoverable** if you get it wrong. A "clearly unused"
PVC may be the only copy of a dataset a quarterly job reads. Always: snapshot first, then
*detach/cordon* rather than delete, wait a full business cycle (a month, for monthly jobs), then
delete. Build the inventory into a recurring report — one-off cleanup sprints regrow within a
quarter.

---

## Worked Example: A Cluster Efficiency Audit

**Cluster.** `prod-eu-west-1`, EKS 1.31, 64 nodes, all `m5.2xlarge` on-demand, one ASG,
Cluster Autoscaler with `--expander=random`. Monthly compute: **$17,940**.
Finance asks why spend grew 22% while traffic was flat.

### Step 1 — Establish the three numbers

```bash
$ kubectl get nodes --no-headers | wc -l
64

$ kubectl get nodes -o json | jq -r '
  [.items[] | {
     cpu_alloc: (.status.allocatable.cpu | rtrimstr("m") | tonumber / (if test("m") then 1 else 0.001 end)),
     mem_alloc: (.status.allocatable.memory | rtrimstr("Ki") | tonumber / 1048576)
  }] | {nodes: length,
        cpu_alloc_total: (map(.cpu_alloc) | add),
        mem_alloc_gib:   (map(.mem_alloc) | add | floor)}'
{ "nodes": 64, "cpu_alloc_total": 505.6, "mem_alloc_gib": 1869 }
```

```promql
# Requested
sum(kube_pod_container_resource_requests{resource="cpu",   node!=""})  →  293.4
sum(kube_pod_container_resource_requests{resource="memory",node!=""})  →  1,081 GiB

# Actually used (avg over 14d)
avg_over_time(sum(rate(container_cpu_usage_seconds_total{container!=""}[5m]))[14d:])  →  132.1
avg_over_time(sum(container_memory_working_set_bytes{container!=""})[14d:])           →  812 GiB
```

| Metric | CPU | Memory |
|---|---|---|
| Node capacity (64 × 8 / 64 × 32) | 512 | 2,048 GiB |
| **Allocatable** | **505.6** | **1,869 GiB** |
| **Requested** | **293.4** | **1,081 GiB** |
| **Used (14d avg)** | **132.1** | **812 GiB** |
| **Bin-packing ratio** | **58.0%** | **57.8%** |
| Utilisation ratio (requests→usage) | 45.0% | 75.1% |
| **True efficiency** | **26.1%** | **43.4%** |

**Stranded: 212.2 vCPU and 788 GiB — allocated to nothing, 100% billed.**

```
212.2 stranded vCPU ÷ 7.9 allocatable vCPU per m5.2xlarge = 26.8 nodes of pure waste
26.8 × $0.384/h × 730h = $7,513/month paying for capacity the scheduler never handed out.
```

### Step 2 — Why is bin-packing only 58%?

```bash
# Per-node requested CPU distribution — is it uniform stranding or a few bad nodes?
$ kubectl get nodes -o name | sed 's|node/||' | while read n; do
    kubectl describe node "$n" | awk -v n="$n" '/Allocated resources/{f=1} f&&/^  cpu /{print n, $2; exit}'
  done | awk '{gsub(/[()%]/,"",$3); print $3}' | sort -n | uniq -c
   4 11
   9 23
  18 38
  21 52
   9 71
   3 88
```

Broad spread from 11% to 88% — **fragmentation, not a few outliers**. Three contributing causes:

```bash
# (a) Scheduler is actively SPREADING — the default scoring strategy
$ kubectl -n kube-system get cm kube-scheduler-config -o yaml 2>/dev/null | grep -i scoringStrategy
# (nothing — managed EKS control plane, default LeastAllocated in effect)

# (b) Required pod anti-affinity forcing one-pod-per-node
$ kubectl get deploy -A -o json | jq -r '
  .items[] | select(.spec.template.spec.affinity.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution)
  | "\(.metadata.namespace)/\(.metadata.name) replicas=\(.spec.replicas)"'
shop/api                 replicas=18
payments/ledger          replicas=12
search/indexer           replicas=9
#  → 39 replicas that cannot share a node with their siblings: at least 18 nodes must stay up for them

# (c) DaemonSet tax on 8-vCPU nodes
$ kubectl get ds -A -o json | jq -r '
  [.items[].spec.template.spec.containers[].resources.requests.cpu // "0"]
  | map(if test("m") then (rtrimstr("m")|tonumber) else (tonumber*1000) end) | add'
610
#  → 610m per node × 64 nodes = 39 vCPU (7.7% of allocatable) before any workload
```

| Cause | Stranded vCPU | Share of the 212 |
|---|---|---|
| (b) `required` anti-affinity on 39 replicas — holding nodes open at low fill | ~123 | 58% |
| (a) `LeastAllocated` spread scoring on the remaining pods | ~50 | 24% |
| (c) DaemonSet tax amplified by small nodes | ~39 | 18% |

### Step 3 — Model an instance-type change

Replace 64 × `m5.2xlarge` with `m6a.4xlarge` (16 vCPU / 64 GiB, $0.6912/h — better price per
vCPU *and* AMD/newer generation).

| | `m5.2xlarge` ×64 | `m6a.4xlarge` ×? |
|---|---|---|
| vCPU per node | 8 | 16 |
| Allocatable vCPU (after EKS reserve) | 7.90 | 15.89 |
| DaemonSet tax per node | 610m (7.7%) | 610m (**3.8%**) |
| **Net workload vCPU per node** | **7.29** | **15.28** |
| Nodes needed for 293.4 requested vCPU at 80% packing | `293.4/(7.29×0.80)` = **50.3 → 51** | `293.4/(15.28×0.80)` = **24.0 → 24** |
| On-demand $/h per node | 0.3840 | 0.6912 |
| **Monthly** | 51 × 0.384 × 730 = **$14,296** | 24 × 0.6912 × 730 = **$12,110** |

That alone is **$5,830/month** against the current $17,940 — but it assumes 80% packing, which
the anti-affinity rules currently make impossible.

### Step 4 — Fix the scheduling constraints first

```yaml
# BEFORE — forces exactly one pod per node
affinity:
  podAntiAffinity:
    requiredDuringSchedulingIgnoredDuringExecution:
      - labelSelector: { matchLabels: { app: api } }
        topologyKey: kubernetes.io/hostname
```

```yaml
# AFTER — express "spread out" without "own the node"
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: topology.kubernetes.io/zone
    whenUnsatisfiable: DoNotSchedule        # zone balance IS worth the cost
    labelSelector: { matchLabels: { app: api } }
  - maxSkew: 2
    topologyKey: kubernetes.io/hostname
    whenUnsatisfiable: ScheduleAnyway       # host spread is a PREFERENCE, not a demand
    labelSelector: { matchLabels: { app: api } }
```

The availability property that actually mattered — survive an AZ loss — is preserved by the
zone constraint. The one being paid for — survive a single *node* loss with 18 replicas, where
the probability of losing a meaningful fraction is already negligible — is downgraded to a
preference.

### Step 5 — Migrate to Karpenter with consolidation

```yaml
apiVersion: karpenter.sh/v1
kind: NodePool
metadata: { name: general }
spec:
  template:
    spec:
      nodeClassRef: { group: karpenter.k8s.aws, kind: EC2NodeClass, name: default }
      requirements:
        - { key: karpenter.sh/capacity-type, operator: In, values: ["on-demand"] }
        - { key: karpenter.k8s.aws/instance-category, operator: In, values: ["c","m","r"] }
        - { key: karpenter.k8s.aws/instance-generation, operator: Gt, values: ["5"] }
        - { key: karpenter.k8s.aws/instance-cpu, operator: In, values: ["8","16","32"] }
      expireAfter: 720h
  limits: { cpu: "600" }
  disruption:
    consolidationPolicy: WhenEmptyOrUnderutilized
    consolidateAfter: 10m
    budgets:
      - nodes: "10%"
      - nodes: "0"
        schedule: "0 9 * * mon-fri"
        duration: 9h
```

Plus prefix delegation, so larger nodes are not IP-capped:

```bash
kubectl -n kube-system set env ds/aws-node ENABLE_PREFIX_DELEGATION=true WARM_PREFIX_TARGET=1
```

### Step 6 — Measured result, four weeks later

```promql
sum(kube_pod_container_resource_requests{resource="cpu",node!=""})
  / sum(kube_node_status_allocatable{resource="cpu"})
# 0.825
```

```bash
$ kubectl get nodes -L node.kubernetes.io/instance-type --no-headers | awk '{print $6}' | sort | uniq -c
      4 c6a.4xlarge
     16 m6a.4xlarge
      5 r6a.2xlarge
# 25 nodes, heterogeneous — Karpenter chose r-family for the memory-heavy namespace
```

| | Before | After | Δ |
|---|---|---|---|
| Nodes | 64 | 25 | −61% |
| Instance types | 1 | 4 | — |
| Total allocatable vCPU | 505.6 | 357.4 | −29% |
| Requested vCPU | 293.4 | 294.8 | +0.5% (same workload) |
| **Bin-packing ratio** | **58.0%** | **82.5%** | **+24.5 pts** |
| DaemonSet tax | 39 vCPU (7.7%) | 15.3 vCPU (4.3%) | −61% |
| **Monthly compute** | **$17,940** | **$11,516** | **−$6,424 (−35.8%)** |

### Step 7 — Attributing the savings

| Lever | Monthly saving | Share | Effort |
|---|---|---|---|
| Removing `required` host anti-affinity (→ topology spread) | $3,020 | 47% | Low — a YAML change on 3 Deployments |
| Larger / heterogeneous instance types (DaemonSet tax + packing) | $1,930 | 30% | Medium — Karpenter migration |
| Karpenter consolidation (ongoing reshaping) | $1,474 | 23% | Included above |
| **Total (compute)** | **$6,424** | 100% | |
| Also: deleting 9 orphaned ALBs + 2.5 TiB of released PVs (non-compute, on top) | $378 | — | Low — one afternoon |

### Step 8 — What was deliberately *not* done

Utilisation efficiency remained ~45% on CPU: requests are still roughly double real usage. That
is a **separate programme** — VPA recommender, per-team request review, the whole method in
`20-finops-cost-optimization/deep-dives/kubernetes-cost-rightsizing.deep-dive.md`.

```
Current state after this audit:  bin-packing 82% × utilisation 45% = 37% true efficiency
If right-sizing then reaches 75%: 82% × 75% = 62% true efficiency
  → requested CPU would fall 295 → ~177, Karpenter consolidates 25 → ~15 nodes
  → a further ~$4,600/month, on top of the $6,424 already banked
```

> **Key insight:** Bin-packing and right-sizing **compound multiplicatively**, and the order
> matters. Doing bin-packing first was correct here: it required no application-team
> coordination, carried no risk of under-provisioning a service, and delivered 36% in four
> weeks. Right-sizing is slower, needs per-team negotiation, and risks throttling and OOMKills
> if done badly. **Platform-owned levers first, application-owned levers second.**

**Gotcha:** The single biggest line item — $3,020/month — came from deleting four lines of YAML
that nobody could justify. The `required` pod anti-affinity had been copied from a blog post
into a template three years earlier and inherited by every new service. Before any
instance-type analysis or autoscaler migration, **audit scheduling constraints and ask who
asked for each one.** The expensive constraints are almost never the ones someone deliberately
chose.
