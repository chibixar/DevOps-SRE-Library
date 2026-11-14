# Deep Dive: Kubernetes Scheduler Internals

> **Scope:** kube-scheduler's queues, the Scheduling Framework extension points and default
> plugins, filtering and scoring math, topology spread, affinity, taints, preemption, sampling
> at scale, configuration/profiles, multiple schedulers, and how to debug Pending pods. Tier 1
> context: [`../kubernetes.md`](../kubernetes.md#scheduling). Requests/limits, QoS and node
> allocatable: [`kubernetes-resource-management-qos.deep-dive.md`](kubernetes-resource-management-qos.deep-dive.md).
> Node provisioning for unschedulable pods (Cluster Autoscaler, Karpenter):
> [`autoscaling-hpa-vpa-karpenter.deep-dive.md`](autoscaling-hpa-vpa-karpenter.deep-dive.md).
> Volume topology: [`kubernetes-storage-csi-internals.deep-dive.md`](kubernetes-storage-csi-internals.deep-dive.md).
> Bin-packing for cost: [`kubernetes-cost-and-capacity-optimization.deep-dive.md`](kubernetes-cost-and-capacity-optimization.deep-dive.md).

## Table of Contents

- [What the Scheduler Does and Does Not Do](#what-the-scheduler-does-and-does-not-do)
- [Scheduling Queues](#scheduling-queues)
- [The Scheduling Framework Pipeline](#the-scheduling-framework-pipeline)
- [Default Plugins](#default-plugins)
- [Resource Fit and Why Insufficient CPU Can Mislead](#resource-fit-and-why-insufficient-cpu-can-mislead)
- [Scoring Math](#scoring-math)
- [Node Affinity, Taints and Tolerations](#node-affinity-taints-and-tolerations)
- [Inter-Pod Affinity and Anti-Affinity](#inter-pod-affinity-and-anti-affinity)
- [Pod Topology Spread Constraints](#pod-topology-spread-constraints)
- [Volume-Aware Scheduling](#volume-aware-scheduling)
- [Priority and Preemption](#priority-and-preemption)
- [Scheduling Gates and Gang Scheduling](#scheduling-gates-and-gang-scheduling)
- [Scheduler Performance at Scale](#scheduler-performance-at-scale)
- [Configuration and Profiles](#configuration-and-profiles)
- [Multiple Schedulers](#multiple-schedulers)
- [Observability](#observability)
- [Debugging a Pending Pod](#debugging-a-pending-pod)
- [Edge Cases](#edge-cases)
- [Interview / Review Questions](#interview--review-questions)

---

## What the Scheduler Does and Does Not Do

kube-scheduler watches pods with an empty `spec.nodeName` and `spec.schedulerName` matching
its profile, picks a node, and writes a `Binding`. That is all.

```
           watch: pods (nodeName="")         watch: nodes, PVs, PVCs, CSINodes, ...
                    │                                   │
                    ▼                                   ▼
            ┌──────────────┐   pop    ┌───────────────────────────────┐   POST pods/<p>/binding
 informer → │ SchedulingQ  │ ───────► │ scheduling cycle (serial)     │ ─► binding cycle (async)
            └──────────────┘          │ filter → score → reserve      │       │
                    ▲  requeue        └───────────────────────────────┘       ▼
                    └──────── unschedulable / bind failure ─────────── kubelet sees nodeName, starts pod
```

| Does | Does not |
|---|---|
| Choose a node for each unbound pod | Move running pods (that's the descheduler) |
| Account by **requests** in its cache | Look at actual CPU/memory usage |
| Preempt lower-priority pods if allowed | Create nodes (Cluster Autoscaler/Karpenter react to Unschedulable pods) |
| Respect affinity, taints, spread, volumes | Re-check placement after binding ("IgnoredDuringExecution") |

- **Bypass** — setting `spec.nodeName` directly skips the scheduler entirely (no taint, resource
  or affinity checks beyond kubelet admission). Kubelet can then reject with `OutOfcpu` /
  `OutOfmemory`.
- **DaemonSets** — scheduled by the default scheduler since 1.12 (GA 1.17) via a node affinity
  `matchFields: metadata.name` term injected by the DaemonSet controller.

**Gotcha:** "IgnoredDuringExecution" means changing a node's labels never evicts pods already
running there. Relabelling nodes to drain a workload does nothing until pods are recreated.

---

## Scheduling Queues

| Sub-queue | Contents | Leaves when |
|---|---|---|
| `activeQ` (heap) | Pods ready to be tried, ordered by QueueSort | Popped by the scheduling cycle |
| `backoffQ` | Pods that failed recently | Backoff expires: 1s initial, doubling, max 10s (`podInitialBackoffSeconds`, `podMaxBackoffSeconds`) |
| `unschedulablePods` | Pods that no node fits | A relevant cluster event (node added, pod deleted, PV bound...) or 5 min flush (`podMaxInUnschedulablePodsDuration`) |
| gated | Pods with `schedulingGates` | All gates removed |

- **Event-driven requeue** — when a node is added or a pod deleted, the scheduler moves
  unschedulable pods that might now fit back to `activeQ`/`backoffQ`.
- **QueueingHints** (beta 1.28, on by default from 1.32, GA 1.34) — each plugin
  declares which events can make its rejection go away, so a pod rejected for a taint isn't
  retried on every unrelated pod deletion.
- **QueueSort** — default `PrioritySort`: higher `spec.priority` first, then FIFO by enqueue
  time.

**Worked example — retry cadence:** a pod fails 5 times in a row while still in `backoffQ`
churn: 1s, 2s, 4s, 8s, 10s, 10s... If it lands in `unschedulablePods` and nothing relevant
happens, it is retried at the latest after 5 minutes.

**Gotcha:** a flood of high-priority unschedulable pods doesn't block lower-priority ones —
unschedulable pods leave `activeQ`. But a flood of high-priority *schedulable* pods does: the
queue is strictly ordered and lower-priority pods wait.

---

## The Scheduling Framework Pipeline

Since 1.19 scheduling is a plugin pipeline. One pod at a time goes through the **scheduling
cycle** (serial); the **binding cycle** runs asynchronously so the next pod can start.

```
PreEnqueue → QueueSort
──────────────── scheduling cycle (one pod at a time) ────────────────
PreFilter → Filter (parallel over nodes) → PostFilter (only if 0 nodes fit: preemption)
          → PreScore → Score (parallel) → NormalizeScore → pick highest
          → Reserve  (assume pod on node in cache)
          → Permit   (approve / deny / wait)
──────────────── binding cycle (async goroutine) ─────────────────────
WaitOnPermit → PreBind (e.g. bind PVCs) → Bind (POST binding) → PostBind
failure anywhere after Reserve → Unreserve → pod back to queue
```

| Extension point | Purpose | Example plugin |
|---|---|---|
| PreEnqueue (1.26+) | Keep pod out of activeQ | SchedulingGates |
| QueueSort | Order pending pods | PrioritySort |
| PreFilter | Precompute pod-level state, early reject | NodeResourcesFit, PodTopologySpread, InterPodAffinity |
| Filter | Hard constraints per node | TaintToleration, NodeAffinity, NodeResourcesFit, VolumeBinding |
| PostFilter | React to "no node fits" | DefaultPreemption |
| PreScore / Score | Rank feasible nodes 0–100 per plugin | NodeResourcesFit, BalancedAllocation, ImageLocality |
| NormalizeScore | Rescale plugin scores to 0–100 | TaintToleration, NodeAffinity |
| Reserve / Unreserve | Claim node-local resources in cache | VolumeBinding, DynamicResources |
| Permit | Delay/deny binding | Coscheduling (out-of-tree) |
| PreBind | Work before binding | VolumeBinding (binds PVs) |
| Bind | Write the binding | DefaultBinder |
| PostBind | Informational | — |

- **Assume** — after Reserve, the scheduler's cache treats the pod as running on the node, so
  the next pod in the scheduling cycle already sees reduced capacity, before the API write.
- **Filter is parallel** across nodes (`parallelism`, default 16 goroutines).

```bash
kubectl get events -A --field-selector reason=FailedScheduling
kubectl describe pod <pending-pod>    # "0/5 nodes are available: 3 Insufficient memory, 2 node(s) had untolerated taint ..."
```

**Gotcha:** Reserve + assume makes the scheduler's view optimistic. If binding later fails
(API error, PreBind volume failure), Unreserve rolls back — but the next few pods were already
placed against the reduced capacity, so a bind-failure storm can leave nodes under-filled
briefly.

---

## Default Plugins

| Plugin | Points | Rejects when / scores by |
|---|---|---|
| `SchedulingGates` | PreEnqueue | `spec.schedulingGates` non-empty |
| `PrioritySort` | QueueSort | — |
| `NodeUnschedulable` | Filter | `spec.unschedulable` (cordon) and no matching toleration |
| `NodeName` | Filter | `spec.nodeName` mismatch |
| `NodePorts` | PreFilter, Filter | `hostPort` already used on node |
| `NodeResourcesFit` | PreFilter, Filter, Score | Requests exceed allocatable − requested; score by strategy |
| `NodeResourcesBalancedAllocation` | Score | Prefers balanced CPU/memory fractions |
| `NodeAffinity` | Filter, Score | `nodeSelector`, required/preferred node affinity |
| `TaintToleration` | Filter, Score | Untolerated `NoSchedule`/`NoExecute`; fewer `PreferNoSchedule` scores higher |
| `InterPodAffinity` | PreFilter, Filter, Score | Required (anti-)affinity; preferred terms scored |
| `PodTopologySpread` | PreFilter, Filter, Score | `DoNotSchedule` skew violations; spread score |
| `VolumeBinding` | PreFilter, Filter, Reserve, PreBind | PVC unbound/unbindable, PV node affinity |
| `VolumeRestrictions` | Filter | Conflicting volume use (e.g. RWOP) |
| `VolumeZone` | Filter | PV zone labels vs node zone |
| `NodeVolumeLimits` | Filter | CSI attach limit (`CSINode.spec.drivers[].allocatable.count`) |
| `ImageLocality` | Score | Node already has the images (size-weighted) |
| `DynamicResources` | many | DRA ResourceClaims (GA 1.34) |
| `DefaultPreemption` | PostFilter | — |
| `DefaultBinder` | Bind | — |

Default Score weights (multiPoint, recent versions): **TaintToleration 3, NodeAffinity 2,
PodTopologySpread 2, InterPodAffinity 2, NodeResourcesFit 1, NodeResourcesBalancedAllocation
1, ImageLocality 1**.

**Gotcha:** `PreferNoSchedule` is only a score input with weight 3 against a total of ~12 —
when the cluster is busy, pods still land on those nodes. It's a hint, not a fence.

---

## Resource Fit and Why Insufficient CPU Can Mislead

NodeResourcesFit compares a pod's **requests** with the node's **allocatable** minus the sum of
**requests** of pods already assigned (including assumed pods) — purely request accounting,
independent of actual usage.

```
allocatable = capacity − kube-reserved − system-reserved − eviction hard threshold
fits  ⇔  Σ requests(on node) + request(pod) ≤ allocatable     (per resource: cpu, memory,
                                                              ephemeral-storage, pods, extended)
pod request = max( max(regular initContainers), Σ containers + Σ sidecar initContainers ) + overhead
```

- **Consequence 1** — a node at 90% actual utilisation (`kubectl top node`) can still accept
  pods if running pods under-request (BestEffort, or Burstable bursting above request).
- **Consequence 2** — a node at 10% actual utilisation refuses pods if existing pods have
  *requested* most of allocatable.
- **Sidecars** (`initContainers` with `restartPolicy: Always`, beta on by default 1.29, GA
  1.33) — their requests add to the running sum, unlike regular init containers.
- **`spec.overhead`** — RuntimeClass overhead (Kata, gVisor) is added to requests.
- **Extended resources** (`nvidia.com/gpu`) — integer, never overcommitted, requests must
  equal limits.
- **`pods`** — `maxPods` (kubelet default 110; on EKS VPC CNI derived from ENI limits) is a
  resource too: `Too many pods`.

```bash
kubectl describe node <node> | grep -A10 "Allocated resources:"   # Σ requests/limits vs allocatable
kubectl top node <node>                                            # actual usage — a separate question
kubectl get pods -A --field-selector spec.nodeName=<node> \
  -o custom-columns='NS:.metadata.namespace,POD:.metadata.name,CPU_REQ:.spec.containers[*].resources.requests.cpu'
```

> **Key insight:** "the node isn't busy, why won't it schedule?" and "the node is at 95% CPU,
> why does the scheduler keep adding pods?" are the same answer: the scheduler sees requests,
> not usage.

**Gotcha:** a pod with no requests (BestEffort) fits on any node with pod slots left — it
counts as zero. A namespace without a `LimitRange` default can pack hundreds of BestEffort pods
onto one node, which then thrashes. See the resource-management deep-dive.

---

## Scoring Math

Each Score plugin returns 0–100 per node; final score = Σ (plugin weight × normalized score).
Ties are broken randomly among top nodes.

| `NodeResourcesFit.scoringStrategy.type` | Score per resource | Effect |
|---|---|---|
| `LeastAllocated` (default) | `(allocatable − requested) / allocatable × 100` | Spread across nodes |
| `MostAllocated` | `requested / allocatable × 100` | Bin-pack (pairs well with autoscalers scaling down empty nodes) |
| `RequestedToCapacityRatio` | User-defined piecewise function of utilisation | Custom curves |

Resources are weighted (default `cpu: 1`, `memory: 1`) and averaged. BalancedAllocation scores
`(1 − stddev(fractions)) × 100`.

**Worked example — pod requests 500m CPU, 2 Gi memory:**

| | Node A | Node B |
|---|---|---|
| Allocatable | 4000m, 16 Gi | 8000m, 32 Gi |
| Already requested | 1000m, 4 Gi | 6000m, 8 Gi |
| After placement (fraction used) | CPU 1500/4000 = 0.375; mem 6/16 = 0.375 | CPU 6500/8000 = 0.8125; mem 10/32 = 0.3125 |
| LeastAllocated | ((0.625 + 0.625)/2) × 100 = **62** | ((0.1875 + 0.6875)/2) × 100 = **43** |
| BalancedAllocation | stddev 0 → **100** | stddev 0.25 → **75** |
| Weighted sum (1 + 1) | **162** | **118** |

Node A wins. With `MostAllocated`, Node B scores (0.8125 + 0.3125)/2 × 100 = 56 vs A's 37, but
the balance term (100 vs 75) still decides it: A 137 vs B 131. Bin-packing profiles often
disable BalancedAllocation for that reason — then B wins 56 vs 37.

```yaml
apiVersion: kubescheduler.config.k8s.io/v1
kind: KubeSchedulerConfiguration
profiles:
  - schedulerName: bin-packing
    pluginConfig:
      - name: NodeResourcesFit
        args:
          scoringStrategy:
            type: MostAllocated
            resources:
              - { name: cpu, weight: 1 }
              - { name: memory, weight: 1 }
    plugins:
      score:
        disabled:
          - name: NodeResourcesBalancedAllocation
```

**Gotcha:** scoring only ranks among nodes that passed Filter *and* were sampled (see
performance section). "Why didn't it pick the obviously best node?" on a large cluster is often
"that node was never scored".

---

## Node Affinity, Taints and Tolerations

```yaml
spec:
  nodeSelector: { kubernetes.io/arch: arm64 }             # simple AND of equalities
  affinity:
    nodeAffinity:
      requiredDuringSchedulingIgnoredDuringExecution:
        nodeSelectorTerms:                                # terms are ORed
          - matchExpressions:                             # expressions within a term are ANDed
              - { key: topology.kubernetes.io/zone, operator: In, values: [eu-west-1a, eu-west-1b] }
              - { key: node.kubernetes.io/instance-type, operator: NotIn, values: [t3.small] }
      preferredDuringSchedulingIgnoredDuringExecution:
        - weight: 50                                      # 1-100, summed then normalized
          preference:
            matchExpressions:
              - { key: karpenter.sh/capacity-type, operator: In, values: [spot] }
  tolerations:
    - { key: dedicated, operator: Equal, value: gpu, effect: NoSchedule }
    - { key: node.kubernetes.io/unreachable, operator: Exists, effect: NoExecute, tolerationSeconds: 60 }
```

| Taint effect | New pods | Running pods |
|---|---|---|
| `NoSchedule` | Rejected unless tolerated | Unaffected |
| `PreferNoSchedule` | Score penalty | Unaffected |
| `NoExecute` | Rejected unless tolerated | Evicted unless tolerated; `tolerationSeconds` delays eviction |

| Built-in taint | Set by | Default toleration |
|---|---|---|
| `node.kubernetes.io/not-ready` / `unreachable` (NoExecute) | Node lifecycle controller | 300s, added by `DefaultTolerationSeconds` admission |
| `node.kubernetes.io/unschedulable` (NoSchedule) | `kubectl cordon` | DaemonSet pods tolerate |
| `node.kubernetes.io/memory-pressure`, `disk-pressure`, `pid-pressure` | Kubelet conditions | DaemonSets tolerate some |
| `node.kubernetes.io/network-unavailable` | CNI / cloud routes not ready | DaemonSets with hostNetwork |
| `node-role.kubernetes.io/control-plane` (NoSchedule) | kubeadm | none |

> **Key insight:** taints *repel*, affinity *attracts*. Dedicated nodes need both: a taint so
> other pods stay off, and node affinity so the dedicated pods don't land elsewhere.

**Gotcha:** the 300s default `unreachable` toleration means a dead node's pods stay
`Running`/`Terminating` in the API for ~5 minutes plus `node-monitor-grace-period` before
replacements are created. Latency-sensitive stateless workloads often lower `tolerationSeconds`
to 30–60s.

---

## Inter-Pod Affinity and Anti-Affinity

```yaml
affinity:
  podAntiAffinity:
    requiredDuringSchedulingIgnoredDuringExecution:
      - labelSelector: { matchLabels: { app: web } }
        topologyKey: kubernetes.io/hostname       # at most one web pod per node
  podAffinity:
    preferredDuringSchedulingIgnoredDuringExecution:
      - weight: 100
        podAffinityTerm:
          labelSelector: { matchLabels: { app: redis } }
          topologyKey: topology.kubernetes.io/zone
```

- **Cost** — for each candidate node the scheduler must consider existing pods matching the
  selector in that topology domain; historically the most expensive plugin, and upstream
  guidance warned against it on clusters beyond several hundred nodes. PreFilter precomputation
  has improved it, but it still scales with matching pods.
- **Symmetry** — required anti-affinity is enforced in both directions: an existing pod's
  anti-affinity can reject the incoming pod even if the incoming pod has no rules.
- **`namespaceSelector` / `namespaces`** — terms default to the pod's own namespace.
- **`matchLabelKeys`** (GA 1.33) — e.g. `pod-template-hash`, scoping the rule to the same
  ReplicaSet revision.

**Gotcha:** required anti-affinity per hostname with `replicas` > node count leaves the extra
replicas Pending forever — and during a rolling update with `maxSurge`, the surge pod can't
fit. Prefer topology spread with `maxSkew: 1`.

---

## Pod Topology Spread Constraints

```yaml
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: topology.kubernetes.io/zone
    whenUnsatisfiable: DoNotSchedule       # hard (Filter); ScheduleAnyway = soft (Score)
    labelSelector:
      matchLabels: { app: web }
    matchLabelKeys: [pod-template-hash]    # beta 1.27: count only pods of the same revision
    minDomains: 3                          # GA 1.30: treat missing domains as having 0 pods
    nodeAffinityPolicy: Honor              # GA 1.33: only count nodes the pod could land on
    nodeTaintsPolicy: Ignore
```

**Definition:** skew for domain *d* = matching pods in *d* − **global minimum** across eligible
domains. With `DoNotSchedule`, a placement is rejected if it makes skew > `maxSkew`.

**Worked example — 3 zones, `maxSkew: 1`, current a=3, b=2, c=2, one new pod:**

| Place in | New counts | max − min | Allowed? |
|---|---|---|---|
| a | 4 / 2 / 2 | 2 | No |
| b | 3 / 3 / 2 | 1 | Yes |
| c | 3 / 2 / 3 | 1 | Yes |

**Worked example — `minDomains`:** a cluster currently has nodes in only 2 of 3 zones (zone c
scaled to zero). Without `minDomains`, the min is computed over a and b only and pods keep
landing there. With `minDomains: 3`, the global minimum is treated as 0 while fewer than 3
domains exist, so a/b fill to `maxSkew` and further pods go Pending — which is what makes
Cluster Autoscaler/Karpenter provision a node in zone c.

| | Topology spread | Pod anti-affinity |
|---|---|---|
| Expresses | Proportional spread (`maxSkew`) | Binary "avoid co-location" |
| Scale | Counts per domain | Per-pod-pair matching |
| Soft mode | `ScheduleAnyway` | `preferred...` terms |
| Typical use | Spread replicas across zones/nodes | Strict one-per-node for quorum systems |

- **Cluster defaults** — when a pod specifies no constraints, the scheduler applies system
  defaults: `kubernetes.io/hostname` maxSkew 3 and `topology.kubernetes.io/zone` maxSkew 5,
  both `ScheduleAnyway`, using the pod's owning Service/ReplicaSet selector.
- **Only at scheduling time** — spread degrades after scale-down or node loss; rebalancing
  needs the descheduler (`RemovePodsViolatingTopologySpreadConstraint`).

**Gotcha:** nodes missing the `topologyKey` label are excluded for `DoNotSchedule`
constraints — a node pool without `topology.kubernetes.io/zone` (some bare-metal setups) is
invisible to zone-spread pods, which then go Pending with `node(s) didn't match pod topology
spread constraints (missing required label)`.

---

## Volume-Aware Scheduling

| StorageClass `volumeBindingMode` | When the PV is chosen/provisioned | Risk |
|---|---|---|
| `Immediate` | At PVC creation, before any pod | Volume created in zone X, pod must then go to X — may conflict with affinity/capacity |
| `WaitForFirstConsumer` | During scheduling (VolumeBinding PreBind) | Scheduler picks the node, provisioner creates the volume in that node's zone |

- **Zonal block storage** (EBS, PD) — an existing PV carries node affinity for its zone; a pod
  using it can only go to nodes in that zone: `node(s) had volume node affinity conflict`.
- **Attach limits** — NodeVolumeLimits uses `CSINode` allocatable counts (e.g. EBS attachments
  per Nitro instance type); exceeding gives `node(s) exceed max volume count`.

```bash
kubectl get pv <pv> -o jsonpath='{.spec.nodeAffinity}' | jq
kubectl get csinode <node> -o jsonpath='{.spec.drivers[*].allocatable}'
```

**Gotcha:** a StatefulSet pod whose PV is in zone a, after zone a loses capacity, stays
Pending forever — the scheduler cannot move the volume. Capacity per zone, not per cluster,
matters for stateful workloads.

---

## Priority and Preemption

```yaml
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: high-priority
value: 1000000                          # user classes ≤ 1,000,000,000
globalDefault: false
preemptionPolicy: PreemptLowerPriority  # or Never
description: "customer-facing APIs"
```

| Built-in class | Value |
|---|---|
| `system-node-critical` | 2,000,001,000 |
| `system-cluster-critical` | 2,000,000,000 |
| default (no class, no globalDefault) | 0 |

**Preemption flow (DefaultPreemption, PostFilter):**

1. Only runs when Filter rejected **every** node.
2. For each node where removing lower-priority pods could help (nodes rejected for reasons
   preemption can't fix — taints, affinity, node selector — are skipped: `Preemption is not
   helpful for scheduling`), simulate removing all lower-priority pods, then re-add as many as
   possible (highest priority first) while the pending pod still fits → minimal victim set.
3. PodDisruptionBudgets are respected **best-effort** — victims violating PDBs are avoided if
   possible, not guaranteed.
4. Pick a node by, in order: fewest PDB violations → lowest highest-victim priority → lowest
   sum of victim priorities → fewest victims → latest start time of victims.
5. Set `status.nominatedNodeName` on the pending pod, delete victims (graceful, honouring
   `terminationGracePeriodSeconds`).
6. The pod returns to the queue and binds once capacity is actually free — possibly to a
   *different* node if one frees up first.

**Worked example — preemption latency:** victims have `terminationGracePeriodSeconds: 60`
and a `preStop` sleep of 20s. The high-priority pod waits ~20–60s after nomination, plus image
pull — preemption is not instantaneous.

- **`preemptionPolicy: Never`** — jumps the queue (priority order) but never evicts; good for
  important batch work that must not disrupt services.
- **Cascade risk** — a misconfigured `globalDefault` high class makes every new pod a
  preemptor; evicted pods recreate, and the cluster churns.

**Gotcha:** preemption does not consider pods on *other* nodes being freed by scale-up.
Karpenter/Cluster Autoscaler and preemption can both act: low-priority pods are evicted even
though a new node would have arrived in 60s. Use `Never` or lower priorities for workloads you
would rather wait than preempt.

---

## Scheduling Gates and Gang Scheduling

```yaml
spec:
  schedulingGates:            # GA 1.30
    - name: example.com/quota-check
```

- **Gates** — pods are created but stay out of `activeQ` (`SchedulingGated` status) until a
  controller removes all gates; no scheduler cycles wasted, no autoscaler reaction.
- **Gang (all-or-nothing) scheduling** — the default scheduler places pods one by one; a
  distributed training job of 8 pods may get 6 placed and deadlock waiting for capacity while
  holding GPUs.

| Approach | Mechanism |
|---|---|
| Kueue | Job queueing/quota; admits whole workloads by lifting gates/suspension when quota allows |
| Coscheduling plugin (scheduler-plugins) | `PodGroup` + Permit wait until `minMember` pods are reservable |
| Volcano | Separate batch scheduler with gang, queues, fair share |

**Gotcha:** gated pods are invisible to Cluster Autoscaler/Karpenter as demand — if the
gate-removing controller is broken, pods sit gated forever without any scale-up or
`FailedScheduling` event. Monitor `scheduler_pending_pods{queue="gated"}`.

---

## Scheduler Performance at Scale

Filter cost ∝ pending pods × candidate nodes × filter plugins. For large clusters the
scheduler stops searching once it has found **enough feasible nodes** and only scores those.

**Adaptive default (`percentageOfNodesToScore` unset or 0):**

```
pct  = max(5, 50 − numNodes/125)          # percent
find = max(100, numNodes × pct / 100)      # feasible nodes to find before stopping
(clusters ≤ 100 nodes: all nodes are evaluated)
```

| Cluster size | pct | Feasible nodes to find |
|---|---|---|
| 100 | — | all 100 |
| 500 | 46% | 230 |
| 1,000 | 42% | 420 |
| 5,000 | 10% | 500 |
| 10,000 | 5% (floor) | 500 |

- **Round-robin start** — each cycle starts the search where the last one stopped, so all nodes
  get considered over time.
- **Throughput levers** — `parallelism` (default 16), `percentageOfNodesToScore`, client QPS to
  the API server (`clientConnection.qps` 50 / `burst` 100 defaults in scheduler config), and
  avoiding expensive plugins (required inter-pod affinity).

```yaml
apiVersion: kubescheduler.config.k8s.io/v1
kind: KubeSchedulerConfiguration
percentageOfNodesToScore: 50
parallelism: 32
clientConnection: { qps: 100, burst: 200 }
```

**Gotcha:** throughput limits often aren't the scheduler at all — binding writes go through the
API server and etcd, and admission webhooks on Pod creation (upstream of the scheduler) can
dominate. Check `scheduler_scheduling_attempt_duration_seconds` before tuning.

---

## Configuration and Profiles

```yaml
apiVersion: kubescheduler.config.k8s.io/v1      # v1 GA since 1.25
kind: KubeSchedulerConfiguration
leaderElection: { leaderElect: true }
profiles:
  - schedulerName: default-scheduler
    pluginConfig:
      - name: PodTopologySpread
        args:
          defaultingType: List
          defaultConstraints:
            - { maxSkew: 1, topologyKey: topology.kubernetes.io/zone, whenUnsatisfiable: ScheduleAnyway }
      - name: DefaultPreemption
        args: { minCandidateNodesPercentage: 10, minCandidateNodesAbsolute: 100 }
  - schedulerName: batch-binpack
    plugins:
      multiPoint:
        disabled: [{ name: PodTopologySpread }]
    pluginConfig:
      - name: NodeResourcesFit
        args: { scoringStrategy: { type: MostAllocated } }
```

```bash
kube-scheduler --config=/etc/kubernetes/scheduler-config.yaml
kubectl -n kube-system get lease kube-scheduler -o jsonpath='{.spec.holderIdentity}'
```

- **Profiles** — one scheduler process, several `schedulerName`s, shared cache and queue; no
  race between them.
- **Managed control planes** — EKS/GKE/AKS don't let you change the default scheduler config
  (GKE offers an `optimize-utilization` autoscaling profile that switches to bin-packing);
  custom profiles there mean running a second scheduler.

**Gotcha:** the config API version matters — `v1beta2`/`v1beta3` were removed in 1.28/1.29.
Upgrading the control plane with an old config file makes kube-scheduler crash-loop on start.

---

## Multiple Schedulers

```yaml
spec:
  schedulerName: my-custom-scheduler
```

- **Custom scheduler** — another controller watching unscheduled pods with its name; usually
  built from the Framework (scheduler-plugins) for specialised logic: gang scheduling, GPU
  topology awareness, cost-tuned bin-packing.
- **Separate processes have separate caches** — two schedulers placing pods on the same nodes
  don't see each other's assumed pods; both can decide a node has room, and kubelet admission
  rejects the loser (`OutOfcpu`) after binding.

| | Profiles (one process) | Separate schedulers |
|---|---|---|
| Cache | Shared | Separate (race on capacity) |
| Use | Different scoring/plugin sets | Different codebase (Volcano, custom) |
| Managed clusters | Not configurable for default | Deploy your own |

**Gotcha:** if two schedulers both act on the same pod (misconfiguration), the API server's
binding precondition prevents double-binding — the loser gets a conflict and must treat it as
non-fatal. Pods with a typo in `schedulerName` simply stay Pending with **no events**, since no
scheduler claims them.

---

## Observability

| Metric | Labels | Use |
|---|---|---|
| `scheduler_pending_pods` | `queue` = active, backoff, unschedulable, gated | Backlog by reason class |
| `scheduler_schedule_attempts_total` | `result` = scheduled, unschedulable, error; `profile` | Success/failure rate |
| `scheduler_scheduling_attempt_duration_seconds` | `result`, `profile` | Per-attempt latency |
| `scheduler_pod_scheduling_sli_duration_seconds` | `attempts` | End-to-end from first enqueue (1.29+; replaces deprecated `pod_scheduling_duration_seconds`) |
| `scheduler_framework_extension_point_duration_seconds` | `extension_point`, `status` | Which phase is slow |
| `scheduler_plugin_execution_duration_seconds` | `plugin`, `extension_point` | Which plugin is slow (sampled) |
| `scheduler_preemption_attempts_total` / `scheduler_preemption_victims` | — | Preemption churn |
| `scheduler_unschedulable_pods` | `plugin` | Which plugin is rejecting |

**Gotcha:** on managed clusters scheduler metrics are often not scraped by default; enable
control plane metrics/logging (EKS `scheduler` log type, GKE control plane metrics) to see
`FailedScheduling` reasons beyond events, which expire after 1h.

---

## Debugging a Pending Pod

```bash
kubectl get pod <pod> -o jsonpath='{.spec.nodeName}{"\n"}{.status.conditions[?(@.type=="PodScheduled")]}{"\n"}'
kubectl describe pod <pod>                                         # Events: FailedScheduling message
kubectl get events -n <ns> --field-selector involvedObject.name=<pod>,reason=FailedScheduling
kubectl get pod <pod> -o jsonpath='{.status.nominatedNodeName}'    # preemption in progress?
kubectl get pod <pod> -o jsonpath='{.spec.schedulingGates}'        # gated?
```

1. **Is `nodeName` set?** If yes, it's a kubelet/runtime problem, not the scheduler.
2. **No events at all?** Check `schedulerName`, scheduling gates, and that the scheduler is
   running (`kubectl -n kube-system get lease kube-scheduler`).
3. **Read the FailedScheduling breakdown** — per-reason node counts tell you which plugin
   rejected how many nodes.
4. **Cross-check the expected nodes** — `kubectl describe node`: allocatable vs requested,
   taints, labels, conditions.
5. **Preemption section** — `No preemption victims found` or `Preemption is not helpful`
   means priority won't fix it.
6. **Autoscaler view** — is CA/Karpenter refusing to add nodes (NodePool limits, instance type
   filters, no matching node group)? See the autoscaling deep-dive.

**Message decoder:**

| Message fragment | Plugin | Fix direction |
|---|---|---|
| `Insufficient cpu` / `Insufficient memory` | NodeResourcesFit | Lower requests, add capacity, check other pods' requests |
| `Too many pods` | NodeResourcesFit (`pods`) | maxPods / VPC CNI IP limits |
| `node(s) had untolerated taint {k: v}` | TaintToleration | Toleration or other nodes |
| `node(s) didn't match Pod's node affinity/selector` | NodeAffinity | Labels vs selector |
| `node(s) didn't match pod anti-affinity rules` | InterPodAffinity | Replicas vs topology domains |
| `node(s) didn't match pod topology spread constraints` | PodTopologySpread | Skew, missing labels, `minDomains` |
| `node(s) had volume node affinity conflict` | VolumeBinding | PV zone vs node zones |
| `pod has unbound immediate PersistentVolumeClaims` | VolumeBinding | PVC/provisioner/StorageClass |
| `node(s) exceed max volume count` | NodeVolumeLimits | Attach limits |
| `node(s) didn't have free ports for the requested pod ports` | NodePorts | `hostPort` conflict |
| `node(s) were unschedulable` | NodeUnschedulable | Cordoned nodes |

**Example:**

```
0/12 nodes are available: 3 node(s) had untolerated taint {node-role.kubernetes.io/control-plane: },
4 Insufficient memory, 5 node(s) had volume node affinity conflict.
preemption: 0/12 nodes are available: 4 No preemption victims found for incoming pod,
8 Preemption is not helpful for scheduling.
```

Reading: the PV pins the pod to one zone (5 nodes elsewhere are out); of the remaining 4
worker nodes in that zone all lack memory; nothing lower-priority to evict. Fix: capacity in
that zone, or smaller memory request.

**Gotcha:** the counts are per **first** failing filter per node in plugin order, not every
reason. A node reported as `Insufficient memory` may also fail affinity — fixing memory
alone may surface the next reason.

---

## Edge Cases

- **`nodeName` set by hand** — bypasses scheduler, taints (except `NoExecute` eviction),
  resource fit and affinity; kubelet admission may then reject with `OutOfcpu`, leaving a
  `Failed` pod.
- **Node added while pod in `unschedulablePods`** — moved back by the NodeAdd event; if the
  node's taint (e.g. `not-ready`) is still present, it fails again until the taint clears.
- **Resized pods** (in-place resize, GA 1.35) - the scheduler accounts using the larger of
  desired and actual allocated resources while a resize is in progress.
- **Static pods** — never scheduled; their requests still count in node accounting via mirror
  pods.
- **Terminating pods** still hold their requests in the scheduler cache until deleted — mass
  `terminationGracePeriodSeconds: 600` rollouts temporarily need double capacity.
- **Pod deletion cost / ReplicaSet scale-down** is the controller's choice, not the
  scheduler's — spread degrades on scale-in.
- **Node labels from kubelet are restricted** — with `NodeRestriction`, kubelet
  `--node-labels` cannot set most `kubernetes.io`/`k8s.io`-prefixed labels (e.g.
  `node-role.kubernetes.io/*`); an admin or provisioner must apply them, so affinity on such
  labels fails on freshly joined nodes until they are labelled.

---

## Interview / Review Questions

1. Walk through the Scheduling Framework extension points. Which run in the scheduling cycle
   vs the binding cycle, and why is the split there?
2. What are activeQ, backoffQ and unschedulablePods? What moves a pod between them?
3. A node shows 15% CPU usage but pods won't schedule with `Insufficient cpu`. Explain and give
   the commands to prove it.
4. Compute LeastAllocated and BalancedAllocation scores for two given nodes and a pod. When
   would you switch to MostAllocated?
5. Explain `maxSkew`, global minimum and `minDomains` with a 3-zone example. Why does
   `minDomains` matter for autoscaling?
6. Topology spread vs pod anti-affinity — trade-offs, and the rolling-update trap with
   required anti-affinity.
7. Describe the preemption algorithm, the victim-selection order, and why preemption isn't
   instantaneous. How do PDBs factor in?
8. What does `preemptionPolicy: Never` give you, and when would you use it?
9. How does `percentageOfNodesToScore` work by default on a 5,000-node cluster, and what does it
   imply about placement optimality?
10. Two schedulers vs two profiles in one scheduler — what race exists in one and not the other?
11. A pod is Pending with no events. List the possible causes.
12. Decode: `0/9 nodes are available: 3 node(s) had volume node affinity conflict, 6 Insufficient
    memory. preemption: ... 6 No preemption victims found`. What do you do?
