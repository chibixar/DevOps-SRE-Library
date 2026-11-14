# Deep Dive: Autoscaling — HPA, VPA, Cluster Autoscaler, Karpenter

> **Scope:** the four autoscaling control loops, their algorithms, and how they conflict.
> For *request right-sizing as a cost exercise* see
> `20-finops-cost-optimization/deep-dives/kubernetes-cost-rightsizing.deep-dive.md`. For
> *bin-packing and capacity economics* see
> `kubernetes-cost-and-capacity-optimization.deep-dive.md`. For why a pod is unschedulable in
> the first place, see `kubernetes-scheduler-internals.deep-dive.md`.

---

## The Three Dimensions

```
                    ┌──────────────────────────────────────────┐
                    │              MORE NODES                  │
                    │   Cluster Autoscaler / Karpenter         │
                    │   trigger: unschedulable pods            │
                    └───────────────▲──────────────────────────┘
                                    │  (HPA creates pods CA cannot place)
   ┌────────────────────────────────┼─────────────────────────────────┐
   │        MORE PODS               │          BIGGER PODS            │
   │        HPA                     │          VPA                    │
   │  trigger: metric vs target     │   trigger: observed usage       │
   │  changes .spec.replicas        │   changes .resources.requests   │
   └────────────────────────────────┴─────────────────────────────────┘
                 ▲                                    ▲
                 └────────── CONFLICT ────────────────┘
          both react to CPU → feedback loop → see "HPA+VPA" section
```

| Autoscaler | Scales | Reacts to | Reaction time (typical) | Disruptive? |
|---|---|---|---|---|
| **HPA** | replica count | metric vs target | 15–60s up, 5min+ down | No (adds/removes pods) |
| **VPA** | per-pod requests/limits | historical usage | minutes-hours | **Yes** - evicts pods to resize (unless resized in place) |
| **Cluster Autoscaler** | node group size | pending pods / low utilisation | 30s decision + 1–4min boot | Yes on scale-down |
| **Karpenter** | individual nodes | pending pod *requirements* | 5–15s decision + 30–90s boot | Yes (consolidation/drift) |

**Gotcha:** These four loops do **not** coordinate. They each read the same cluster state and
act independently. Every production autoscaling incident is ultimately an interaction bug
between two of them, not a bug inside one.

---

## HPA: the Control Loop

The HPA controller runs inside `kube-controller-manager`, polling every
`--horizontal-pod-autoscaler-sync-period` (**default 15s**).

```
every 15s:
  1. list pods matching the scaleTargetRef's selector
  2. fetch metrics for those pods (metrics.k8s.io / custom.metrics.k8s.io / external.metrics.k8s.io)
  3. discard pods that are: not Ready, still in the initialization window,
     missing metrics, or currently terminating
  4. compute desiredReplicas
  5. apply behavior (stabilization window + policies)
  6. if changed → write .spec.replicas on the scale subresource
```

### The scaling formula

```
desiredReplicas = ceil( currentReplicas × ( currentMetricValue / desiredMetricValue ) )
```

**Worked arithmetic:**

| currentReplicas | currentMetric (avg CPU util) | target | ratio | raw | ceil → desired |
|---|---|---|---|---|---|
| 4 | 85% | 50% | 1.70 | 6.8 | **7** |
| 7 | 46% | 50% | 0.92 | 6.44 | **7** (within tolerance) |
| 7 | 22% | 50% | 0.44 | 3.08 | **4** |

**The tolerance band.** `--horizontal-pod-autoscaler-tolerance` defaults to **0.1**. If
`|ratio − 1| ≤ 0.1`, the HPA does nothing. This is why a target of 50% actually holds the
workload between **45% and 55%** — not at 50%. In 1.33+ this is configurable per-HPA via
`spec.behavior.scaleUp/scaleDown.tolerance` (alpha 1.33, **GA 1.37**, `HPAConfigurableTolerance`).

**Multiple metrics:** when `spec.metrics` has more than one entry, the HPA computes
`desiredReplicas` for **each independently and takes the maximum**. It never averages them.

### Metric types

| `type` | API served by | Example | Averaged? |
|---|---|---|---|
| `Resource` | `metrics.k8s.io` (metrics-server) | cpu, memory | Yes — per-pod average |
| `ContainerResource` | `metrics.k8s.io` | cpu of one named container (1.30 GA) | Yes |
| `Pods` | `custom.metrics.k8s.io` | `http_requests_per_second` | Yes — per-pod average |
| `Object` | `custom.metrics.k8s.io` | Ingress `requests_per_second` | No — raw value vs target |
| `External` | `external.metrics.k8s.io` | SQS queue depth, Kafka consumer lag | No — raw or `AverageValue` |

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: checkout
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: checkout
  minReplicas: 4
  maxReplicas: 60
  metrics:
    - type: Resource
      resource:
        name: cpu
        target: { type: Utilization, averageUtilization: 60 }
    - type: External
      external:
        metric:
          name: kafka_consumergroup_lag
          selector: { matchLabels: { consumergroup: checkout } }
        target: { type: AverageValue, averageValue: "500" }   # 500 msgs of lag per pod
  behavior:
    scaleUp:
      stabilizationWindowSeconds: 0        # react immediately
      policies:
        - type: Percent
          value: 100                        # at most double
          periodSeconds: 15
        - type: Pods
          value: 10                         # …or at most +10 pods
          periodSeconds: 15
      selectPolicy: Max                     # take the more permissive
    scaleDown:
      stabilizationWindowSeconds: 600       # 10 min of sustained low load before shrinking
      policies:
        - type: Percent
          value: 10
          periodSeconds: 60                 # shed at most 10% per minute
```

### `behavior` semantics precisely

- **`stabilizationWindowSeconds`** — the controller keeps a rolling history of computed
  `desiredReplicas`. For **scale-down** it takes the **maximum** over the window; for
  **scale-up** the **minimum**. Default: `300` for scaleDown, `0` for scaleUp.
- **`policies`** — rate limits. Each is "at most X per `periodSeconds`".
- **`selectPolicy`** — `Max` (default, most permissive), `Min`, or `Disabled`.
  `scaleDown.selectPolicy: Disabled` is the correct way to make an HPA scale-up-only.

> **Key insight:** `Utilization` is computed against **requests, not limits, not node capacity**.
> `averageUtilization: 60` on a pod with `requests.cpu: 100m` means "scale when average usage
> exceeds 60m". If someone lowers the request to 50m without touching the HPA, the effective
> trigger halves and the fleet doubles. HPA targets and resource requests are **coupled
> configuration** and must be reviewed together.

**Gotcha:** `metrics-server` serves a ~15s-resolution, 1-minute-decayed average. The HPA's own
15s loop on top of that means **real end-to-end reaction to a CPU spike is 30–90 seconds**, not
15. For latency-critical scaling, drive the HPA from a request-rate or queue-depth external
metric (leading indicator) rather than CPU (lagging indicator).

---

## VPA: Recommender / Updater / Admission Controller

VPA is **not** built into Kubernetes — it is a separate `autoscaling.k8s.io` deployment from
`kubernetes/autoscaler`, consisting of three components.

| Component | Reads | Writes | Role |
|---|---|---|---|
| **Recommender** | metrics-server history + its own checkpoint CRDs | `VPA.status.recommendation` | Computes target/lowerBound/upperBound/uncappedTarget |
| **Updater** | `VPA.status` vs live pod specs | Pod **evictions** | Decides which pods are mis-sized enough to be worth restarting |
| **Admission Controller** | incoming pod create requests | mutated `resources` | Injects the recommended requests into the pod at admission |

```
 usage samples ──► Recommender ──► VPA.status.recommendation
                                           │
                        ┌──────────────────┴──────────────────┐
                        ▼                                     ▼
                     Updater                        Admission Controller
                   evicts the pod ───────────────►  mutates the NEW pod
                   (respects PDB)                   that replaces it
```

**The recommender's model:** decaying-histogram percentiles, half-life 24h.

- **CPU target** — the **90th percentile** of observed usage.
- **Memory target** — the **90th percentile of per-interval peaks** (interval 24h), plus a safety
  margin (`--recommendation-margin-fraction`, default 0.15).
- **Memory is treated as a hard floor** because exceeding it is an OOMKill, not throttling.
  VPA also bumps memory recommendations directly in response to observed OOM events.

### Update modes

| `updateMode` | Admission mutation | Eviction | Use case |
|---|---|---|---|
| `"Off"` | No | No | **Recommendation-only.** Safe, read-only, the default choice for analysis |
| `"Initial"` | Yes (on create) | No | Right-size at pod creation; never disrupt a running pod |
| `"Recreate"` | Yes | Yes, whenever mis-sized | Apply new values by eviction |
| `"InPlaceOrRecreate"` | Yes | Only if in-place resize fails | Resize running pods with less disruption |
| `"InPlace"` | Yes | No | In-place resize only; **alpha** (VPA 1.7.0, `InPlace` feature gate) |
| `"Auto"` | Yes | Yes | **Deprecated**, currently the same as `Recreate`; use an explicit mode |

```yaml
apiVersion: autoscaling.k8s.io/v1
kind: VerticalPodAutoscaler
metadata:
  name: checkout
spec:
  targetRef: { apiVersion: apps/v1, kind: Deployment, name: checkout }
  updatePolicy:
    updateMode: "Recreate"
    minReplicas: 2            # updater refuses to evict if it would drop below this
  resourcePolicy:
    containerPolicies:
      - containerName: "*"
        minAllowed:  { cpu: 50m,  memory: 128Mi }
        maxAllowed:  { cpu: "4",  memory: 8Gi }
        controlledResources: ["cpu", "memory"]
        controlledValues: RequestsAndLimits   # or RequestsOnly
```

**`controlledValues: RequestsAndLimits`** preserves the original limit:request *ratio* when
scaling. `RequestsOnly` moves only requests — which silently changes a Guaranteed pod into a
Burstable one (see `kubernetes-resource-management-qos.deep-dive.md`).

### In-place resize (the thing that changes VPA's calculus)

`InPlacePodVerticalScaling` (alpha 1.27, beta 1.33, **GA 1.35**, `resize` subresource) lets kubelet
update a running container's cgroup limits without restarting it, gated by
`resizePolicy: [{resourceName: cpu, restartPolicy: NotRequired}]`. CPU resizes in place
reliably; memory **decreases** are allowed since GA but best-effort (refused while usage is above
the new limit). VPA uses it only in in-place modes; `Recreate` still means **pod restarts**.

---

## The HPA + VPA Conflict

> **Key insight:** HPA on CPU and VPA on CPU for the same workload is a **positive feedback
> loop that converges on nonsense**, and it is explicitly unsupported.

The mechanism, step by step:

1. Load rises. Pods run at 90% of their CPU request.
2. **HPA** sees utilisation 90% vs target 60% → adds replicas.
3. More replicas → per-pod utilisation drops to 55%.
4. **VPA** observes that p90 usage is now 55% of request → recommends a *lower* request.
5. Lower request → the *same absolute usage* is now a *higher percentage* of request.
6. **HPA** sees utilisation back at 90% → adds more replicas.
7. Goto 4. The fleet grows while each pod shrinks, indefinitely.

| Combination | Supported? | Notes |
|---|---|---|
| HPA on CPU/memory + VPA on CPU/memory | **No** | The loop above |
| HPA on CPU + VPA on **memory only** (`controlledResources: ["memory"]`) | **Yes** | Standard, safe pattern |
| HPA on a **custom/external** metric (QPS, lag) + VPA on CPU & memory | **Yes** | The recommended combination |
| VPA `updateMode: "Off"` + HPA on anything | Yes | VPA is purely advisory |

```yaml
# The safe combination: HPA drives replicas from queue lag; VPA sizes memory only.
spec:
  resourcePolicy:
    containerPolicies:
      - containerName: "*"
        controlledResources: ["memory"]
```

**Gotcha:** by default the updater skips workloads with fewer than 2 replicas (`--min-replicas`).
Lower it (or set `updatePolicy.minReplicas: 1`) and a single-replica service with
`updateMode: Recreate` and no PDB gets a hard downtime window every time the recommendation
drifts past the eviction threshold (`>10%` difference, or usage outside `[lowerBound, upperBound]`).

---

## Cluster Autoscaler: Scale-Up and the Far Harder Scale-Down

CA operates on **node groups** (ASG / MIG / VMSS). It never creates a node directly — it changes
a node group's desired size and waits for the cloud provider.

### Scale-up

```
every --scan-interval (default 10s):
  1. find pods with .status.phase=Pending and reason=Unschedulable
  2. for each candidate node group:
       build a TEMPLATE node (from an existing node, or from ASG tags if the group is at 0)
       run the scheduler's predicates against the template
  3. if a group's template can host >=1 pending pod → it is a candidate
  4. apply the EXPANDER to choose among candidates
  5. increase desiredCapacity; mark the group "in backoff" if provisioning fails
  6. wait --max-node-provision-time (default 15m) for the node to register
```

| Expander | Picks the group that… | Good for |
|---|---|---|
| `random` | …at random | Uninteresting |
| `most-pods` | …schedules the most pending pods | Batch burst |
| `least-waste` | …leaves the least idle CPU/memory after placing pods | **Default; the usual cost choice** |
| `price` | …is cheapest (GCE, GKE and Equinix Metal only) | Cost, cloud-specific |
| `priority` | …has the highest configured priority (ConfigMap) | Spot-first, on-demand-fallback |
| `grpc` | …an external service selects | Custom policy |

Multiple expanders can be chained: `--expander=priority,least-waste` (priority filters, least-waste breaks ties).

### Scale-down — and everything that blocks it

```
a node is a scale-down candidate if:
  sum(requests of its pods) / allocatable  <  --scale-down-utilization-threshold   (default 0.5)
  AND it has been under that threshold for --scale-down-unneeded-time             (default 10m)
  AND every pod on it can be rescheduled elsewhere (simulated)
then: cordon, drain, terminate — one node at a time by default
```

**The blockers — memorise this list, it is the entire content of "why isn't my cluster
scaling down":**

| Blocker | Detail | Override |
|---|---|---|
| **Pods with local storage** | Any pod with `emptyDir` or `hostPath` | `--skip-nodes-with-local-storage=false`, or annotate the pod `cluster-autoscaler.kubernetes.io/safe-to-evict: "true"` |
| **Pods not backed by a controller** | Bare pods (no ReplicaSet/Job/StatefulSet owner) | Same annotation |
| **kube-system pods without a PDB** | CoreDNS, metrics-server, cloud controllers | `--skip-nodes-with-system-pods=false`, or **add PDBs** (correct fix) |
| **PodDisruptionBudget would be violated** | `minAvailable` already at the edge | Fix the PDB or add replicas |
| **Pods with restrictive affinity/anti-affinity** | Simulation finds no alternative node | Relax to `preferred` |
| **Pod has `safe-to-evict: "false"`** | Explicit opt-out annotation | Remove it |
| **Node annotated `scale-down-disabled: "true"`** | `cluster-autoscaler.kubernetes.io/scale-down-disabled` | Remove it |
| **Node group already at `minSize`** | | Lower the min |
| **Pod's terminationGracePeriodSeconds > `--max-graceful-termination-sec`** (600) | Not a blocker: CA waits at most this long, then removes the node, cutting shutdown short | Shorten grace period or raise the flag |

> **Key insight:** The single most common cause of a cluster that scales up but never down is
> **a kube-system DaemonSet-adjacent Deployment with no PDB** — most often CoreDNS or a metrics
> agent that was deployed as a Deployment rather than a DaemonSet. DaemonSet pods are correctly
> ignored by CA; Deployment pods in `kube-system` are not.

**Gotcha:** CA's scale-down simulation uses the **scheduler predicates**, not the scheduler's
*scoring*. A pod that technically *can* fit elsewhere will be counted as reschedulable even if
moving it violates a `preferred` topology spread or lands it on a node that is about to be
scaled down itself. Thrashing between two half-empty nodes is a known outcome;
`--scale-down-delay-after-add` (10m) and `--max-scale-down-parallelism` exist to damp it.

---

## Karpenter: a Different Model Entirely

CA asks: *"which of my pre-defined node groups should get bigger?"*
Karpenter asks: *"what is the cheapest single instance that satisfies these exact pending pods?"*

```
pending pods ──► Karpenter batches them (--batch-max-duration 10s, idle 1s)
                        │
                        ▼
            aggregate requirements: total cpu/mem, arch, zone constraints,
            taints tolerated, topology spread, hostPort, GPU …
                        │
                        ▼
            query the EC2NodeClass/NodePool's instance-type universe (often 400+ types)
            filter by requirements → score by price → pick
                        │
                        ▼
            create the instance DIRECTLY (CreateFleet) — no ASG, no MIG
            register a NodeClaim; node joins in ~30-60s
```

```yaml
apiVersion: karpenter.sh/v1
kind: NodePool
metadata:
  name: general
spec:
  template:
    metadata:
      labels: { workload-class: general }
    spec:
      nodeClassRef:
        group: karpenter.k8s.aws
        kind: EC2NodeClass
        name: default
      requirements:
        - key: karpenter.sh/capacity-type
          operator: In
          values: ["spot", "on-demand"]
        - key: kubernetes.io/arch
          operator: In
          values: ["amd64", "arm64"]
        - key: karpenter.k8s.aws/instance-category
          operator: In
          values: ["c", "m", "r"]
        - key: karpenter.k8s.aws/instance-generation
          operator: Gt
          values: ["5"]
      taints: []
      expireAfter: 720h                  # force node replacement after 30 days (patching)
      terminationGracePeriod: 48h
  limits:
    cpu: "2000"
    memory: 4000Gi
  disruption:
    consolidationPolicy: WhenEmptyOrUnderutilized   # v1 name (was WhenUnderutilized)
    consolidateAfter: 1m
    budgets:
      - nodes: "10%"                      # at most 10% of nodes disrupted concurrently
      - nodes: "0"                        # …and zero during business hours
        schedule: "0 8 * * mon-fri"       # UTC
        duration: 10h
```

### Karpenter's three disruption reasons

| Reason | Trigger | Controlled by |
|---|---|---|
| **Expiration** | Node older than `expireAfter` | `spec.template.spec.expireAfter` |
| **Drift** | Live node no longer matches the NodePool/EC2NodeClass spec (new AMI, changed userData, changed requirements) | Automatic; `budgets` throttle it |
| **Consolidation** | A cheaper arrangement exists | `consolidationPolicy`, `consolidateAfter` |

**Consolidation does three things**, in priority order:

1. **Empty node deletion** — a node with only DaemonSet pods is terminated.
2. **Multi-node consolidation** — N nodes' pods fit on fewer nodes → replace.
3. **Single-node replacement** — one node's pods fit on a *cheaper instance type* → launch the
   cheaper one, drain onto it, terminate the old one.

Point 3 is the capability CA structurally cannot have: CA can only change *counts* within
fixed-shape groups.

`consolidationPolicy` takes `WhenEmpty`, `Balanced` (Karpenter 1.14+: consolidate only when the
savings justify the pod disruption) or `WhenEmptyOrUnderutilized` (default).

### CA vs Karpenter

| | **Cluster Autoscaler** | **Karpenter** |
|---|---|---|
| Unit of scaling | Node group (ASG/MIG/VMSS) | Individual node (`NodeClaim`) |
| Instance shape | Fixed per group; you pre-define them | Chosen per-decision from the full catalogue |
| Node groups needed for 5 shapes × 3 AZs | 15 ASGs | **1 NodePool** |
| Scale-up latency | ASG API + boot: **2–5 min** typical | Direct `CreateFleet` + boot: **40–90 s** typical |
| Bin-packing quality | Limited by the shapes you defined | Near-optimal; picks the fitting shape |
| Consolidation / re-shaping | No (only count changes) | **Yes** — core feature |
| Spot handling | Via separate spot ASGs + mixed instance policy | Native `capacity-type: spot`, auto price/capacity-optimized, interruption handling built in |
| Portability | All major clouds + many providers | AWS mature; Azure provider GA-ish; others immature |
| Mental model | "Right-size the group" | "Right-size the node" |
| Failure mode | Group at max, pods stuck pending | NodePool `limits` hit, or no instance type satisfies requirements |

**Gotcha:** Karpenter's consolidation respects PDBs and `karpenter.sh/do-not-disrupt: "true"`,
but **not** `cluster-autoscaler.kubernetes.io/safe-to-evict: "false"` — that annotation is
CA-specific. Teams migrating from CA to Karpenter frequently discover their "never evict me"
annotations are silently ignored.

---

## Worked Example 1: Tracing a Scale-Up End to End

**Scenario.** A promotional campaign starts at 10:00:00. Traffic to `checkout` goes from 1,200
rps to 6,000 rps in ~20 seconds. HPA target: CPU 60%, `requests.cpu: 500m`, currently 12
replicas on a cluster with **zero spare capacity** (all nodes at ~95% requested).

### Timeline, measured

| Wall clock | Δ | Event | Where the time goes |
|---|---|---|---|
| `10:00:00` | — | Traffic step. Pod CPU climbs to 480m (96% of request) | — |
| `10:00:28` | +28s | metrics-server scrape cycle completes and the 1-min decayed average reflects most of the step | **metrics pipeline lag ~15–30s** |
| `10:00:35` | +7s | HPA sync loop fires. `ratio = 96/60 = 1.60` → `ceil(12 × 1.60) = 20`. `scaleUp` policy `Percent 100 / 15s` permits up to 24, so 20 stands | **HPA poll interval ≤15s** |
| `10:00:35` | +0s | Deployment `.spec.replicas` 12 → 20. ReplicaSet controller creates 8 pods | <1s |
| `10:00:36` | +1s | Scheduler: 2 pods fit in residual capacity → Running path. **6 pods → `Unschedulable`** (`0/14 nodes are available: 14 Insufficient cpu`) | <1s |
| `10:00:41` | +5s | Karpenter batch window closes. Aggregates 6 pods × 500m = 3 vCPU + 6 × 1Gi. Evaluates instance types, picks `c6a.2xlarge` spot (8 vCPU / 16 GiB) — one node covers all six | **batch window 5–10s** |
| `10:00:43` | +2s | `CreateFleet` returns an instance ID | cloud API ~1–2s |
| `10:01:19` | +36s | EC2 instance reaches `running`; cloud-init / Bottlerocket boot | **VM boot 30–45s** |
| `10:01:48` | +29s | kubelet starts, TLS bootstrap, CNI plugin ready, node `Ready`. DaemonSets (CNI, kube-proxy, log agent, CSI node) scheduled and starting | **node bootstrap 25–40s** |
| `10:01:52` | +4s | Scheduler binds the 6 pending pods to the new node | <1s |
| `10:02:21` | +29s | Image pull (1.1 GiB app image, not cached on a brand-new node) | **image pull 20–60s** |
| `10:02:26` | +5s | Container starts; JVM warm-up | — |
| `10:02:53` | +27s | Readiness probe passes (`initialDelaySeconds: 20` + JVM warmup); pods added to Service endpoints | **readiness 20–40s** |

**Total: 2 minutes 53 seconds from traffic step to serving capacity.**

### Where the latency actually went

| Phase | Duration | % of total | Can you fix it? |
|---|---|---|---|
| Metric observation + HPA decision | 35s | 20% | **Yes** — drive HPA from an external rps/lag metric instead of CPU; cuts to ~10s |
| Node provisioning decision (Karpenter batch) | 6s | 3% | Marginally (`--batch-max-duration`) |
| VM boot + kubelet + CNI | 65s | 38% | **Partly** — minimal OS image (Bottlerocket/Flatcar), pre-baked AMI, fewer DaemonSets |
| Image pull | 29s | 17% | **Yes** — pre-pull via a DaemonSet, smaller image, or an AMI with the image baked in |
| Container start + readiness | 32s | 18% | **Yes** — faster warm-up, CRaC/AppCDS for JVM, honest `initialDelaySeconds` |
| Scheduling | ~2s | 1% | No |

> **Key insight:** Only **3% of scale-up latency is the autoscaler's decision**. ~75% is node
> bootstrap + image pull + application readiness. Teams tune `--scan-interval` and HPA
> `stabilizationWindowSeconds` chasing a problem that lives almost entirely in the image and the
> AMI.

**The actual mitigation for a known traffic step: over-provisioning with pause pods.**

```yaml
# A low-priority placeholder Deployment that reserves warm capacity.
# Real pods preempt it instantly (preemption is sub-second); the autoscaler then
# replaces the evicted pause pods in the background.
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata: { name: overprovisioning }
value: -10                      # NEGATIVE — lower than any real workload
globalDefault: false
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: overprovisioning, namespace: kube-system }
spec:
  replicas: 4
  selector: { matchLabels: { app: overprovisioning } }
  template:
    metadata: { labels: { app: overprovisioning } }
    spec:
      priorityClassName: overprovisioning
      terminationGracePeriodSeconds: 0
      containers:
        - name: pause
          image: registry.k8s.io/pause:3.9
          resources:
            requests: { cpu: "2", memory: 4Gi }   # reserve a real slice
            limits:   { cpu: "2", memory: 4Gi }
```

This converts the 76-second node-provisioning wait into a **sub-second preemption**, at the
cost of permanently paying for 8 vCPU / 16 GiB of idle capacity. That trade-off is the whole
decision — quantify it in money, not in feelings.

**Gotcha:** `priorityClassName` with a negative value is required. A priority of `0` means pause
pods compete equally with default-priority workloads and will not be preempted.

---

## Worked Example 2: A Scale-Down That Never Happens

**Scenario.** Nightly batch finishes at 02:00. Cluster drops from 48 nodes to a workload that
needs ~14. At 09:00 the next morning the cluster still has **41 nodes**. Bill unchanged.

### Step 1 — Is CA even trying?

```bash
$ kubectl -n kube-system logs deploy/cluster-autoscaler --tail=200 | grep -i 'scale.down'
I1129 02:14:31  scale_down.go: Node ip-10-20-41-9 - cpu requested utilization 0.182
I1129 02:14:31  scale_down.go: Node ip-10-20-41-9 is unneeded since 2026-11-29 02:04:28 duration 10m3s
I1129 02:14:31  scale_down.go: Scale-down: node ip-10-20-41-9 cannot be removed:
                pod kube-system/metrics-server-5d4b9c7f8-xz2qp is not replicated and has no PDB
I1129 02:14:31  scale_down.go: Node ip-10-20-52-77 - cpu requested utilization 0.097
I1129 02:14:31  scale_down.go: Scale-down: node ip-10-20-52-77 cannot be removed:
                pod observability/fluent-aggregator-0 has local storage and is not marked safe-to-evict
```

CA **is** evaluating and **is** rejecting. This is the good case — the reasons are printed.

### Step 2 — The authoritative per-node answer

```bash
# CA writes a status ConfigMap; also check the node annotation it maintains
$ kubectl -n kube-system get configmap cluster-autoscaler-status -o jsonpath='{.data.status}' | head -40
Cluster-autoscaler status at 2026-11-29 09:02:11:
Cluster-wide:
  Health:      Healthy (ready=41 unready=0 notStarted=0 registered=41)
  ScaleUp:     NoActivity
  ScaleDown:   CandidatesPresent (candidates=27)
NodeGroups:
  Name: eks-general-20260612-abc
    Health: Healthy (ready=41 ... minSize=3 maxSize=80)
    ScaleDown: CandidatesPresent (candidates=27)
```

27 candidates, 0 removals. Classic blocked scale-down.

### Step 3 — Classify every blocker at once

```bash
# Which non-DaemonSet pods on underutilised nodes lack a controller or a PDB?
$ for n in $(kubectl get nodes -o name | sed 's|node/||'); do
    kubectl get pods -A --field-selector spec.nodeName=$n --no-headers \
      -o custom-columns='NS:.metadata.namespace,POD:.metadata.name,OWNER:.metadata.ownerReferences[0].kind'
  done | grep -v DaemonSet | awk '{print $3}' | sort | uniq -c | sort -rn
    612 ReplicaSet
     41 <none>          # ← bare pods, every one blocks its node
     18 StatefulSet
      6 Job
```

```bash
$ kubectl get pdb -A
NAMESPACE        NAME              MIN AVAILABLE   ALLOWED DISRUPTIONS   AGE
payments         payments-pdb      2               1                     220d
kube-system      coredns-pdb       1               0                     400d     # ← 0 allowed
```

`coredns-pdb` shows `ALLOWED DISRUPTIONS: 0`. CoreDNS has `replicas: 2`, `minAvailable: 1`, and
one replica is **already unavailable** (CrashLoopBackOff after a ConfigMap change at 01:50).
With zero allowed disruptions, **CA refuses to drain any node hosting a CoreDNS pod**, and
CoreDNS's anti-affinity spreads it across the fleet.

### Step 4 — The three root causes, ranked

| # | Cause | Nodes blocked | Fix |
|---|---|---|---|
| 1 | `coredns-pdb` at 0 allowed disruptions (one replica crashlooping) | all nodes hosting CoreDNS | Fix the crashlooping replica; raise CoreDNS replicas to 3 so `minAvailable: 1` leaves slack |
| 2 | 41 bare pods (`ownerReferences: <none>`) left behind by a `kubectl run` debugging session and a broken Job cleanup | 19 | Delete them; add `ttlSecondsAfterFinished` to the Jobs |
| 3 | `fluent-aggregator-0` uses `emptyDir` for its buffer | 1 | Annotate `cluster-autoscaler.kubernetes.io/safe-to-evict: "true"` (buffer is replayable) or move to a PVC |

### Step 5 — Remediation and result

```bash
# 2 — bare pods
kubectl get pods -A -o json \
  | jq -r '.items[] | select(.metadata.ownerReferences==null)
           | "\(.metadata.namespace) \(.metadata.name)"' \
  | while read ns p; do kubectl delete pod -n "$ns" "$p" --wait=false; done

# 3 — local-storage opt-in
kubectl -n observability patch statefulset fluent-aggregator --type=merge -p \
 '{"spec":{"template":{"metadata":{"annotations":{"cluster-autoscaler.kubernetes.io/safe-to-evict":"true"}}}}}'

# 1 — CoreDNS headroom
kubectl -n kube-system scale deploy coredns --replicas=3
```

```bash
# 22 minutes later
$ kubectl get nodes --no-headers | wc -l
16
```

**41 → 16 nodes.** At `c6a.2xlarge` on-demand (~$0.306/h), 25 reclaimed nodes ≈ **$5,580/month**.

> **Key insight:** Blocked scale-down is almost never an autoscaler bug. It is **PDBs with zero
> allowed disruptions, bare pods, and `emptyDir`** — in that order of frequency. The three
> commands above (CA logs grep, `kubectl get pdb -A`, and the bare-pod `jq` filter) resolve the
> overwhelming majority of cases in under five minutes.

**Gotcha:** `ALLOWED DISRUPTIONS: 0` on a PDB is *also* what you get from a perfectly healthy
Deployment with `replicas: 1` and `minAvailable: 1`. Teams add PDBs to "protect" singletons and
thereby pin a node permanently. A PDB on a single-replica workload is a scale-down deadlock by
construction — either run 2 replicas or accept the disruption.
