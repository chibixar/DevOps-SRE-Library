# Deep Dive: Resource Management, QoS, Throttling and Eviction

> **Scope:** what requests and limits actually do at the cgroup level, the QoS classes and their
> consequences, CFS throttling, node allocatable arithmetic, and the eviction state machine. For
> cgroup v2 and CFS internals see `01-linux-systems`. For scheduling/preemption mechanics see
> `kubernetes-scheduler-internals.deep-dive.md`. For the cost angle see
> `20-finops-cost-optimization/deep-dives/kubernetes-cost-rightsizing.deep-dive.md`.

---

## Requests and Limits Are Two Unrelated Mechanisms

They are set in the same YAML block and share units. That is where the similarity ends.

| | **`requests`** | **`limits`** |
|---|---|---|
| Consumed by | **kube-scheduler** | **kubelet → container runtime → cgroup** |
| Enforced at | Scheduling time (bin-packing arithmetic) | Runtime, continuously, by the kernel |
| CPU translates to | `cpu.weight` (v2) / `cpu.shares` (v1) — a *relative* share under contention | `cpu.max` quota/period — a *hard ceiling* |
| Memory translates to | `memory.min`/`memory.low` (soft protection, v2) — mostly nothing in practice | `memory.max` (v2) / `memory.limit_in_bytes` (v1) — **hard, OOMKill on breach** |
| If you exceed it | Nothing. You are using idle capacity | CPU: **throttled**. Memory: **killed** |
| Affects your bill | **Yes** — this is what the autoscaler provisions nodes for | No |
| Affects eviction order | **Yes** — via QoS class and usage-above-request | Indirectly |

```yaml
resources:
  requests: { cpu: 500m, memory: 1Gi }
  limits:   { cpu: "2",  memory: 2Gi }
```

What the kubelet writes on a cgroup v2 node:

```bash
$ CG=/sys/fs/cgroup/kubepods.slice/kubepods-burstable.slice/kubepods-burstable-pod<uid>.slice/cri-containerd-<cid>.scope

$ cat $CG/cpu.weight
20            # 500m → shares 512 → weight ≈ 20   (weight = 1 + ((shares-2)*9999)/262142)

$ cat $CG/cpu.max
200000 100000 # 2 CPU: 200ms of quota per 100ms period

$ cat $CG/memory.max
2147483648    # 2Gi hard ceiling

$ cat $CG/memory.min
0             # requests.memory does NOT become memory.min by default
```

> **Key insight:** `requests.memory` is **not enforced or reserved anywhere at runtime**. It is
> purely a scheduling number. A pod requesting 1Gi on a node with 1Gi free can immediately use
> 8Gi if no limit is set, and the kernel will happily let it — right up to the point where the
> *node* runs out and kubelet starts evicting. Memory requests create a *promise* the kernel
> knows nothing about. (`MemoryQoS` is beta since 1.37, but `memory.min`/`memory.low` are set
> only if you configure `memoryReservationPolicy`; the default is `None`.)

### CPU shares under contention — worked arithmetic

Three containers on a node with **4 CPUs**, all trying to use unlimited CPU:

| Container | `requests.cpu` | shares | weight (v2) | Fair share of 4 CPU |
|---|---|---|---|---|
| A | `1000m` | 1024 | 39 | 1024/1792 × 4 = **2.29 CPU** |
| B | `500m` | 512 | 20 | 512/1792 × 4 = **1.14 CPU** |
| C | `250m` | 256 | 10 | 256/1792 × 4 = **0.57 CPU** |

If B goes idle, A and C split B's share proportionally: A gets 1024/1280 × 4 = 3.2, C gets 0.8.
(The weights shown use the linear conversion. runc 1.3.2+ and crun 1.23+ use a non-linear one,
roughly 100 / 59 / 35 here, so real v2 shares are less proportional than the v1 numbers.)
**Shares only matter under contention.** With spare CPU, every container runs as fast as it can
up to its *limit*.

**Gotcha:** `requests.cpu: 0` (or omitted entirely) yields `cpu.shares: 2`, the kernel minimum —
roughly 1/500th of a container requesting `1000m`. A BestEffort pod on a saturated node is not
"deprioritised a bit"; it is **effectively starved**. This is the single biggest practical
difference between BestEffort and Burstable, and it is invisible in `kubectl top`.

---

## The Three QoS Classes

QoS is **derived, not declared**. kubelet computes it at admission and writes it to
`status.qosClass`. You cannot set it directly.

| Class | Exact criteria |
|---|---|
| **Guaranteed** | For **every** container (including init and sidecar containers): CPU and memory **both** have a request **and** a limit, and **request == limit** for both |
| **Burstable** | Not Guaranteed, but **at least one** container has a CPU or memory request **or** limit set |
| **BestEffort** | **No** container in the pod has **any** request or limit set, for any resource |

```bash
$ kubectl get pods -A -o custom-columns='NS:.metadata.namespace,NAME:.metadata.name,QOS:.status.qosClass' | sort -k3
default  cache-0       BestEffort
shop     api-7d9-x2l   Burstable
payments ledger-0      Guaranteed
```

| Spec | QoS | Why |
|---|---|---|
| `requests{cpu:1,mem:1Gi}` `limits{cpu:1,mem:1Gi}` | **Guaranteed** | Both set, both equal |
| `requests{cpu:1,mem:1Gi}` `limits{cpu:2,mem:1Gi}` | Burstable | CPU request ≠ limit |
| `requests{mem:1Gi}` `limits{mem:1Gi}` (no CPU) | Burstable | CPU missing entirely |
| `limits{cpu:1,mem:1Gi}` only | **Guaranteed** | kubelet **defaults requests := limits** when only limits are set |
| 2 containers: one Guaranteed-shaped, one with nothing | Burstable | QoS is a **pod-level** property; one non-conforming container downgrades the pod |
| nothing set anywhere | BestEffort | — |

### Consequences of the class

| | Guaranteed | Burstable | BestEffort |
|---|---|---|---|
| `oom_score_adj` | **-997** | `1000 - (1000 × memRequest / nodeAllocatableMem)`, clamped to [3, 999] | **1000** |
| Kernel OOM-killer target order | Last | Middle, by request ratio | **First** |
| kubelet eviction order | Last | Middle, ordered by *usage above request* | **First** |
| cgroup parent slice | `kubepods.slice` (top level) | `kubepods-burstable.slice` | `kubepods-besteffort.slice` |
| Eligible for exclusive CPUs (`cpuManagerPolicy: static`) | **Yes**, if `requests.cpu` is a whole integer | No | No |
| Eligible for `memoryManagerPolicy: Static` / NUMA pinning | **Yes** | No | No |
| CPU shares if request omitted | n/a | n/a | 2 (minimum) |

> **Key insight:** `oom_score_adj: -997` for Guaranteed pods means the kernel will kill almost
> *anything else on the node first* — including system daemons with default scores — before a
> Guaranteed container. This is a genuine reliability property, not a cosmetic label, and it is
> the main technical argument for `requests == limits` on tier-1 services.

**Gotcha:** Setting only `limits` and omitting `requests` silently produces a **Guaranteed**
pod with `requests == limits`. Teams do this thinking they are "just capping" a workload and
accidentally reserve the full limit for scheduling purposes — a container with
`limits.memory: 8Gi` and no request consumes 8Gi of schedulable capacity even if it uses 200Mi.
This is one of the most expensive single misconfigurations in a cluster.

---

## CPU Limits and CFS Throttling

A CPU limit is implemented as **CFS bandwidth control**: `quota` microseconds of CPU time per
`period`. The period defaults to **100 ms** (`cpu.cfs_period_us`, kubelet
`--cpu-cfs-quota-period`).

```
limits.cpu: 500m   →  cpu.max = "50000 100000"   (50 ms per 100 ms window)
limits.cpu: 2      →  cpu.max = "200000 100000"  (200 ms per 100 ms — i.e. 2 CPUs in parallel)
```

### Why a bursty app throttles at low average utilisation

```
limits.cpu = 500m  →  50ms of CPU time per 100ms period
A request takes 40ms of CPU. Four requests arrive simultaneously, served by 4 threads.

period n     ┌───────────────────────────────────────────────┐
  0–50ms     │ 4 threads run in parallel, burning 4×12.5ms   │  quota exhausted at t=12.5ms
             │ = 50ms of quota in 12.5ms of wall time        │
 12.5–100ms  │ ████████ THROTTLED — all threads frozen ██████│  87.5ms of stall
             └───────────────────────────────────────────────┘
periods n+1, n+2 repeat; period n+3 runs the last 10ms (2.5ms per thread) → done at t=302.5ms

Wall-clock latency: 302.5ms for requests needing 40ms of CPU each (160ms in total).
Average utilisation over the four periods: 160ms used / 400ms available = 40%.

Dashboard says "40% of CPU limit". Reality: 262.5ms of hard stall, latency over 7x.
```

> **Key insight:** Throttling is driven by **instantaneous parallelism within a 100 ms window**,
> not by average utilisation. Any averaged dashboard will show a comfortable number while the
> workload is being frozen for most of every period. This is the single most commonly
> misdiagnosed Kubernetes latency problem.

### Measuring it correctly

```bash
# Inside the container, cgroup v2:
$ cat /sys/fs/cgroup/cpu.stat
usage_usec 88213441
user_usec 71002110
system_usec 17211331
nr_periods 142881          # scheduling periods elapsed
nr_throttled 51493         # periods in which the quota ran out
throttled_usec 1811290455  # total time frozen: 1811 seconds
```

```promql
# Throttled fraction — the number that matters. Alert above ~5%.
rate(container_cpu_cfs_throttled_periods_total{container!=""}[5m])
  /
rate(container_cpu_cfs_periods_total{container!=""}[5m])

# Absolute stall time per second of wall clock
rate(container_cpu_cfs_throttled_seconds_total{container!=""}[5m])
```

### Mitigations, ranked

| Mitigation | Effect | Cost |
|---|---|---|
| **Remove the CPU limit entirely** (keep the request) | No throttling ever; shares still enforce fairness under contention | Noisy-neighbour risk; a runaway can starve co-tenants of *idle* headroom only |
| **Raise the limit** so quota ≥ peak parallelism × per-request CPU | Throttling disappears | Larger overcommit ratio |
| **`requests == limits`** (Guaranteed) | Throttling only if genuinely exceeding the reservation | Zero bin-packing gain; highest cost |
| **Reduce in-app parallelism** (`GOMAXPROCS`, thread pool size) to match the quota | Work serialises instead of bursting | Lower peak throughput per pod |
| **Shorter CFS period** (`--cpu-cfs-quota-period=10ms`) | Finer-grained quota, shorter stalls | Node-wide kubelet flag; more scheduler overhead |

**The runtime-awareness problem:** a runtime that sizes itself from the **node's** CPU count
instead of the cgroup quota starts far too many threads: a Go service built with a toolchain
before 1.25 and given `limits.cpu: 500m` on a 64-core node starts 64 Ps, exhausting the quota
almost at once. Go 1.25+ and JDK 10+ read the cgroup CPU limit (not the request). Fixes for
older runtimes: `automaxprocs` (Go), `-XX:ActiveProcessorCount` (Java), or setting
`GOMAXPROCS` from the limit via the downward API.

```yaml
env:
  - name: GOMAXPROCS
    valueFrom:
      resourceFieldRef:
        resource: limits.cpu      # rounds UP to the nearest integer; 500m → 1
```

**Gotcha:** The "remove CPU limits" advice is correct for latency-sensitive services **and
dangerous for multi-tenant clusters**. Without limits, a pod's only constraint is `cpu.weight`,
which does nothing when the node has idle CPU — so a runaway pod can consume 100% of spare
capacity, inflating `node_load` and degrading everything through cache pressure and run-queue
depth even while every pod's "fair share" is technically honoured. The honest position: drop
CPU limits for trusted first-party latency-sensitive workloads, keep them for untrusted or
batch tenants.

---

## Memory Limits and the Asymmetry

> **Key insight:** **CPU is compressible; memory is not.** Exceeding a CPU limit costs you
> latency. Exceeding a memory limit costs you the process. There is no "memory throttling" —
> the kernel's only tool is to kill something.

```
container RSS + page cache grows toward memory.max
        │
        ├─► kernel first tries to RECLAIM within the cgroup
        │     - drop clean page cache (free)
        │     - write back dirty pages
        │     - swap, IF swap is enabled (NodeSwap, GA 1.34; default `NoSwap`)
        │
        └─► reclaim fails to free enough
              │
              ▼
          cgroup OOM killer fires INSIDE the cgroup
          picks the highest oom_score process in that container
              │
              ├── PID 1 killed  →  container exits 137, restartPolicy applies
              │                    kubectl describe shows:
              │                      Last State: Terminated
              │                      Reason: OOMKilled
              │                      Exit Code: 137
              │
              └── a CHILD killed →  container keeps running, degraded, NO Kubernetes event
                                    (the notorious "silent OOM")
```

### Distinguishing cgroup OOM from node OOM from eviction

| Symptom | Mechanism | Evidence |
|---|---|---|
| `Reason: OOMKilled`, exit 137, pod stays on the node, restart count increments | **cgroup OOM** — the container exceeded its own `limits.memory` | `kubectl describe pod`; `dmesg` shows `Memory cgroup out of memory` |
| Pod `Failed`, `Reason: Evicted`, pod is **removed from the node** and rescheduled | **kubelet eviction** — the *node* crossed a memory threshold | `kubectl get events`; `Reason: Evicted`, message cites `memory.available` |
| Random processes die, including system daemons; node may go `NotReady` | **node-level kernel OOM** — kubelet's eviction didn't keep up | `dmesg`: `Out of memory: Killed process … (kubelet)`; `node_vmstat_oom_kill` |

```bash
$ kubectl describe pod ledger-0 -n payments | sed -n '/Last State/,/Ready/p'
    Last State:     Terminated
      Reason:       OOMKilled
      Exit Code:    137
      Started:      Sun, 29 Nov 2026 04:11:02 +0800
      Finished:     Sun, 29 Nov 2026 06:48:19 +0800
    Restart Count:  9

$ kubectl get --raw /api/v1/nodes/ip-10-20-33-7/proxy/metrics/cadvisor \
  | grep -E 'container_oom_events_total.*ledger'
container_oom_events_total{container="ledger",namespace="payments",pod="ledger-0"} 9
```

**Page cache counts against `memory.max`.** A container doing heavy file I/O accumulates page
cache in its cgroup. The kernel reclaims clean cache before OOM-killing, so this is usually
benign — **but** `container_memory_working_set_bytes` (which kubelet uses for eviction
decisions, and which equals `memory.current` minus *inactive* file cache) can still look alarming,
and a container with a lot of *dirty* or *active* cache genuinely can OOM.

```promql
# The metric to alarm on — matches what kubelet actually evaluates
container_memory_working_set_bytes{container!=""}
  / on(pod,container) group_left
container_spec_memory_limit_bytes{container!=""}  > 0.9
```

**Gotcha:** `container_memory_usage_bytes` includes **all** page cache and is routinely 2–3×
`working_set_bytes`. Dashboards built on `usage_bytes` show every I/O-heavy pod as perpetually
near its limit and generate endless false alerts. Always use `working_set_bytes`.

---

## Node Allocatable — Why 16 GiB Isn't 16 GiB

```
┌─────────────────────────────────────────── Node capacity: 16 GiB, 4 vCPU ──┐
│                                                                             │
│  ┌──────────────┐                                                           │
│  │ kube-reserved│  kubelet, container runtime, node agents                  │
│  │ 1 GiB / 200m │  --kube-reserved=cpu=200m,memory=1Gi,ephemeral-storage=1Gi│
│  └──────────────┘                                                           │
│  ┌──────────────┐                                                           │
│  │system-reserved│ sshd, systemd, journald, kernel daemons                  │
│  │ 512Mi / 100m │  --system-reserved=cpu=100m,memory=512Mi                  │
│  └──────────────┘                                                           │
│  ┌──────────────┐                                                           │
│  │ eviction-hard│  headroom kubelet keeps free; NEVER schedulable           │
│  │ 750Mi        │  --eviction-hard=memory.available<750Mi                   │
│  └──────────────┘                                                           │
│  ┌───────────────────────────────────────────────────────────────────────┐  │
│  │              ALLOCATABLE  =  13.38 GiB / 3.7 CPU                      │  │
│  │              …and DaemonSets eat into this before your pods do        │  │
│  └───────────────────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────────────────┘

allocatable = capacity − kube-reserved − system-reserved − eviction-hard
```

```bash
$ kubectl get node ip-10-20-33-7 -o jsonpath='{.status.capacity}{"\n"}{.status.allocatable}{"\n"}'
{"cpu":"4","ephemeral-storage":"104845292Ki","memory":"16373544Ki","pods":"58"}
{"cpu":"3700m","ephemeral-storage":"95551679124","memory":"14032680Ki","pods":"58"}
```

### Managed-cloud reservation formulas (these are not guesses — they are published)

**EKS** (`bootstrap.sh`, memory):

```
kube-reserved memory = 255Mi + 11Mi × max_pods
```
For an `m5.xlarge` (58 max pods): `255 + 638 = 893 MiB`.

**EKS CPU** (tiered, on total vCPU):

```
6% of the 1st core + 1% of the 2nd + 0.5% of 3rd–4th + 0.25% of everything above
4 vCPU → 60 + 10 + 5 + 5 = 80m
```

**GKE memory** (tiered, on total memory):

```
25% of first 4 GiB + 20% of next 4 GiB + 10% of next 8 GiB
 + 6% of next 112 GiB + 2% above 128 GiB
16 GiB → 1024 + 819 + 819 = 2662 MiB   ← 16% of the node, gone
```

> **Key insight:** On small nodes the reservation is a **large fraction** of the machine. A GKE
> `e2-standard-2` (2 vCPU / 8 GiB) reserves 1843 MiB of memory (23%) plus ~1.1 GiB of eviction
> threshold and DaemonSets — leaving well under 60% of the RAM you pay for for your own pods.
> This is the single strongest arithmetic argument for larger nodes; see
> `kubernetes-cost-and-capacity-optimization.deep-dive.md`.

### `kubeReservedCgroup` — the part most clusters skip

`--kube-reserved` by default only **subtracts from allocatable**. It does **not** enforce
anything. Only with `--kube-reserved-cgroup=/system.slice/kubelet.service` and
`--enforce-node-allocatable=pods,kube-reserved,system-reserved` does the kubelet actually create
cgroups capping those slices.

| `--enforce-node-allocatable` value | Effect |
|---|---|
| `pods` (default) | `kubepods.slice` is capped at allocatable. System daemons are unbounded |
| `pods,kube-reserved` | Also caps the kubelet/runtime cgroup — kubelet can be OOM-killed by its own limit |
| `""` | Nothing enforced; allocatable is purely advisory arithmetic |

**Gotcha:** With the default `pods`-only enforcement, a leaking system daemon (a log shipper
installed via the AMI rather than as a DaemonSet, say) consumes memory that was *accounted for*
as system-reserved but is not *limited* to it. It eats into the eviction headroom, kubelet
starts evicting **pods** that are well within their requests, and every diagnostic points at
the innocent pods. `node_memory_MemAvailable_bytes` minus the sum of pod working sets is the
check that exposes it.

---

## Eviction

kubelet polls eviction signals every `--housekeeping-interval` (10s) and acts on thresholds.

### Signals

| Signal | Computed as |
|---|---|
| `memory.available` | `node capacity − working_set of the root cgroup` (**not** `/proc/meminfo` MemFree) |
| `nodefs.available` | Free bytes on the filesystem backing `--root-dir` (emptyDir, logs, writable layers) |
| `nodefs.inodesFree` | Free inodes on that filesystem |
| `imagefs.available` | Free bytes on the image/container-layer filesystem (if separate) |
| `imagefs.inodesFree` | Free inodes there |
| `pid.available` | Free PIDs on the node |

### Hard vs soft

| | **Hard** | **Soft** |
|---|---|---|
| Flag | `--eviction-hard` | `--eviction-soft` + `--eviction-soft-grace-period` |
| Grace period before acting | **None** | Threshold must hold for the grace period |
| Pod termination grace | **0 seconds — SIGKILL immediately** | `min(pod.terminationGracePeriodSeconds, --eviction-max-pod-grace-period)` |
| Default | `memory.available<100Mi`, `nodefs.available<10%`, `imagefs.available<15%`, `nodefs.inodesFree<5%` | none configured by default |

```yaml
# KubeletConfiguration — a production-sane pair of tiers
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
evictionHard:
  memory.available:  "750Mi"
  nodefs.available:  "10%"
  nodefs.inodesFree: "5%"
  imagefs.available: "15%"
evictionSoft:
  memory.available:  "1.5Gi"
  nodefs.available:  "15%"
evictionSoftGracePeriod:
  memory.available:  "2m"
  nodefs.available:  "2m"
evictionMaxPodGracePeriod: 60
evictionPressureTransitionPeriod: "5m"   # anti-flapping on the NodeCondition
```

### Eviction ordering — the exact algorithm

For **memory** pressure, kubelet ranks pods by, in order:

1. **Whether the pod's memory usage exceeds its `requests.memory`.** Pods under their request
   are sorted *after* (i.e. protected from) pods over it, regardless of QoS.
2. **Pod Priority** (`priorityClassName` → `spec.priority`), ascending — lower priority evicted
   first.
3. **Memory usage *above* request**, descending — the biggest overshoot goes first.

```
Node under memory pressure. Candidates:

pod        QoS         request  usage   over-request  priority
────────────────────────────────────────────────────────────────
cache-0    BestEffort    0Mi    1400Mi    +1400Mi         0     ← evicted 1st
batch-9    Burstable   512Mi     900Mi     +388Mi         0     ← evicted 2nd
api-3      Burstable   512Mi     780Mi     +268Mi      1000     ← higher priority, 3rd
ledger-0   Guaranteed    2Gi     1.9Gi        0 (under)  2000   ← protected
```

> **Key insight:** QoS class does not appear *explicitly* in the ranking — it falls out of
> criterion 1. BestEffort pods have `requests.memory: 0`, so **any** usage is "over request" and
> they sort first automatically. A Guaranteed pod can never exceed its request without first
> hitting its own `memory.max` and being cgroup-OOM-killed, so it never reaches criterion 3.

### Node conditions and taints

```bash
$ kubectl get node ip-10-20-33-7 -o jsonpath='{range .status.conditions[*]}{.type}={.status} {end}'
MemoryPressure=True DiskPressure=False PIDPressure=False Ready=True
```

| Condition | Auto-applied taint | Scheduler effect |
|---|---|---|
| `MemoryPressure=True` | `node.kubernetes.io/memory-pressure:NoSchedule` | **BestEffort pods** are not scheduled here |
| `DiskPressure=True` | `node.kubernetes.io/disk-pressure:NoSchedule` | **No new pods** scheduled; kubelet also garbage-collects images |
| `PIDPressure=True` | `node.kubernetes.io/pid-pressure:NoSchedule` | No new pods |

**Gotcha:** Evicted pods are **not deleted**. They remain as `Failed` objects with
`status.reason: Evicted` forever, accumulating until `--terminated-pod-gc-threshold` (default
12,500 cluster-wide) kicks in. A node with a chronic eviction loop produces thousands of Failed
pods that bloat etcd and make `kubectl get pods` unusable. Clean them explicitly:

```bash
kubectl get pods -A --field-selector=status.phase=Failed -o json \
 | jq -r '.items[] | select(.status.reason=="Evicted") | "\(.metadata.namespace) \(.metadata.name)"' \
 | while read ns p; do kubectl delete pod -n "$ns" "$p" --wait=false; done
```

---

## LimitRange and ResourceQuota

Two different enforcement points, frequently confused.

| | **LimitRange** | **ResourceQuota** |
|---|---|---|
| Scope | **Per object** (pod / container / PVC) | **Aggregate across the namespace** |
| Can set defaults | **Yes** (`default`, `defaultRequest`) | No |
| Can reject | Yes, if min/max violated | Yes, if the namespace total would be exceeded |
| Typical use | "No container may request more than 4 CPU"; "unset requests default to 100m" | "This team gets 40 CPU total" |

```yaml
apiVersion: v1
kind: LimitRange
metadata: { name: defaults, namespace: shop }
spec:
  limits:
    - type: Container
      default:            { cpu: 500m, memory: 512Mi }   # → limits, if unset
      defaultRequest:     { cpu: 100m, memory: 128Mi }   # → requests, if unset
      min:                { cpu: 10m,  memory: 32Mi }
      max:                { cpu: "4",  memory: 8Gi }
      maxLimitRequestRatio: { cpu: 10, memory: 4 }       # limit may be at most 10× request
    - type: PersistentVolumeClaim
      min: { storage: 1Gi }
      max: { storage: 1Ti }
```

```yaml
apiVersion: v1
kind: ResourceQuota
metadata: { name: shop-quota, namespace: shop }
spec:
  hard:
    requests.cpu: "40"
    requests.memory: 80Gi
    limits.cpu: "80"
    limits.memory: 160Gi
    requests.storage: 2Ti
    persistentvolumeclaims: "50"
    count/deployments.apps: "60"
    services.loadbalancers: "2"        # ← cost control: each LB is a cloud bill line
    pods: "400"
---
# Scoped quota: cap what the low-priority tier may consume
apiVersion: v1
kind: ResourceQuota
metadata: { name: shop-batch-quota, namespace: shop }
spec:
  hard:
    requests.cpu: "10"
  scopeSelector:
    matchExpressions:
      - operator: In
        scopeName: PriorityClass
        values: ["batch-low"]
```

> **Key insight:** Once a ResourceQuota in a namespace constrains `requests.cpu`, **every pod in
> that namespace must set a CPU request** or it is rejected outright:
> `must specify requests.cpu`. This is precisely why LimitRange and ResourceQuota are deployed
> together — the LimitRange supplies defaults so existing manifests don't break the moment the
> quota lands.

```
Error from server (Forbidden): error when creating "job.yaml":
pods "nightly-etl-" is forbidden: failed quota: shop-quota:
must specify limits.memory,requests.memory
```

**Gotcha:** ResourceQuota is evaluated **after** mutating admission. A service-mesh sidecar
injected at admission counts against the namespace quota, so a namespace sized for exactly its
workloads will start rejecting pods the day the mesh is enabled — with an error that names the
quota, not the injector. Budget sidecar overhead (Istio default: 100m/128Mi per pod) into every
quota before enabling injection.

---

## PriorityClass and Preemption

```yaml
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata: { name: tier-1 }
value: 1000000
globalDefault: false
preemptionPolicy: PreemptLowerPriority     # or Never
description: "Customer-facing revenue path"
```

| Built-in class | Value | Note |
|---|---|---|
| `system-cluster-critical` | 2000000000 | Control-plane add-ons |
| `system-node-critical` | 2000001000 | Highest; CNI, kube-proxy, CSI node plugins |

- **Scheduling:** higher-priority pending pods are placed earlier in the scheduling queue.
- **Preemption:** if a high-priority pod cannot schedule, the scheduler looks for a node where
  evicting lower-priority pods would make room, and deletes them (honouring PDB *as a
  preference*, not a hard constraint).
- **`preemptionPolicy: Never`** — the pod still gets queue priority but never evicts anyone.
  This is the right setting for most "important" batch work.
- Priority also feeds eviction ranking (criterion 2 above), making it a **dual-purpose** knob.

See `kubernetes-scheduler-internals.deep-dive.md` for the preemption victim-selection algorithm
and the nomination mechanism.

**Gotcha:** `globalDefault: true` on a PriorityClass applies it to every pod **created
afterwards** that doesn't name one — existing pods keep priority 0. The cluster ends up with two
populations at different priorities for no semantic reason, and the old ones get preempted
first. If you set a global default, redeploy everything.

---

## Worked Example: Evictions on a Node That Looks Half Empty

**Alert.** `KubePodEvicted` firing on `ip-10-20-41-88`, 11 pods evicted in 20 minutes. The
on-call engineer checks the node and sees apparently abundant free memory.

### Step 1 — The confusing observation

```bash
$ kubectl describe node ip-10-20-41-88 | sed -n '/Conditions:/,/Addresses:/p'
Conditions:
  Type             Status  LastTransitionTime  Reason                 Message
  MemoryPressure   True    2026-11-29 05:41    KubeletHasInsufficientMemory  kubelet has insufficient memory available
  DiskPressure     False   ...
  Ready            True    ...

$ kubectl debug node/ip-10-20-41-88 -it --image=busybox -- free -m
              total        used        free      shared  buff/cache   available
Mem:          15993       12763          40          18        3190        2900
```

**`free` reports 2.8 GiB available. kubelet says MemoryPressure.** Both are correct.

### Step 2 — The allocatable arithmetic

```bash
$ kubectl get node ip-10-20-41-88 -o json | jq '{cap:.status.capacity, alloc:.status.allocatable}'
{
  "cap":   { "cpu": "4", "memory": "16376952Ki", "pods": "58" },
  "alloc": { "cpu": "3920m", "memory": "15360120Ki", "pods": "58" }
}
```

| Line | MiB | Note |
|---|---|---|
| Node capacity | **15,993** | `m5.xlarge`, 16 GiB nominal |
| − `kube-reserved` memory | −893 | EKS formula: `255 + 11 × 58` |
| − `system-reserved` memory | −0 | **not configured on this AMI** |
| − `eviction-hard` `memory.available<100Mi` | −100 | the EKS default, never raised |
| **= allocatable** | **15,000** | matches `15360120Ki` |

Allocatable already excludes the threshold: kubelet evicts when node working set exceeds **15,993 − 100 = 15,893 MiB**.

### Step 3 — Where the memory actually is

```bash
$ kubectl get pods -A --field-selector spec.nodeName=ip-10-20-41-88 \
    -o custom-columns='NS:.metadata.namespace,POD:.metadata.name,QOS:.status.qosClass,REQ:.spec.containers[*].resources.requests.memory'
NS             POD                       QOS          REQ
shop           api-5f7c8-{a..f}          Burstable    512Mi   (×6)
observability  loki-ingester-2           Burstable    2Gi
observability  vector-xk22               Burstable    256Mi
data           spark-exec-{1..4}         BestEffort   <none>  (×4)
kube-system    aws-node-9kq2             Burstable    10Mi
kube-system    kube-proxy-ttl8           Burstable    100Mi
...
```

```bash
$ kubectl top pods -A --sort-by=memory | head -8
NAMESPACE       NAME                 CPU    MEMORY
data            spark-exec-3         940m   2512Mi
observability   loki-ingester-2      310m   2402Mi
data            spark-exec-1         880m   2298Mi
data            spark-exec-4         770m   1886Mi
data            spark-exec-2         610m   1555Mi
shop            api-5f7c8-a          120m    604Mi
```

### Step 4 — The full numeric breakdown

| Consumer | Requested | Actual working set | Over-request |
|---|---|---|---|
| 4 × `spark-exec` (**BestEffort**, no requests) | **0 MiB** | **8,251 MiB** | **+8,251** |
| `loki-ingester-2` (Burstable, 2Gi) | 2,048 | 2,402 | +354 |
| 6 × `shop/api` (Burstable, 512Mi) | 3,072 | 3,510 | +438 |
| DaemonSets (`aws-node`, `kube-proxy`, `vector`, CSI node) | 466 | 610 | +144 |
| **Pod total** | **5,586 MiB** | **14,773 MiB** | **+9,187** |
| kube-reserved (kubelet + containerd, *unenforced*) | 893 | 1,140 | +247 |

```
Scheduler's view:   5,586 MiB requested of 15,000 MiB allocatable  =  37% full
                    → "this node is half empty, schedule more here"

kubelet's view:     node working set ≈ 15,913 MiB  vs  threshold 15,893 MiB
                    → MemoryPressure=True, start evicting
```

### Step 5 — Why `free` disagreed

`free` reported 3,190 MiB in `buff/cache` and 2,900 "available". kubelet does **not** use
`MemAvailable`. Its `memory.available` signal is:

```
memory.available = node capacity − root cgroup working_set
working_set      = memory.current − inactive_file
```

Of the 3,190 MiB of page cache, only the **inactive** portion is subtracted. The Spark executors
were actively re-reading a shuffle spill directory on local disk, keeping ~3.1 GiB of that cache
**active**. Active file cache counts fully into working set.

```bash
$ kubectl debug node/ip-10-20-41-88 -it --image=busybox -- \
    grep -E '^(inactive_file|active_file) ' /sys/fs/cgroup/memory.stat
active_file   3284140032     # 3132 MiB — counted AGAINST the eviction threshold
inactive_file   41943040     #   40 MiB — excluded
```

So: `free`'s "available" (2,900 MiB) counts reclaimable cache. kubelet's
`memory.available` (~80 MiB) counts only inactive cache. **The 3.1 GiB of active page cache is
nearly the entire discrepancy.**

### Step 6 — Root cause, stated precisely

Three compounding faults, none of which is "the node is too small":

1. **The Spark executors are BestEffort.** With no memory request, they contribute **zero** to
   the scheduler's bin-packing arithmetic while consuming 8.1 GiB — 52% of the node. The
   scheduler believed the node was 37% full and kept placing pods on it.
2. **`system-reserved` is unset and `kube-reserved` is unenforced.** containerd + kubelet used
   1,140 MiB against an 893 MiB allowance, with no cgroup cap to stop them. The 247 MiB overrun
   came straight out of the eviction headroom.
3. **`eviction-hard: memory.available<100Mi` is far too tight for a 16 GiB node.** 100 MiB is
   0.6% of capacity — less than the working set a single container can allocate between two
   10-second housekeeping polls. kubelet had no time to evict gracefully before the node
   approached kernel OOM.

### Step 7 — The fix, in priority order

```yaml
# 1. BestEffort is the root cause. Give Spark executors real requests.
#    (Spark on K8s: spark.kubernetes.executor.request.memory)
resources:
  requests: { cpu: 800m, memory: 3Gi }
  limits:   { memory: 3584Mi }        # limit > request: Burstable, bounded blast radius
```

```yaml
# 2. Make the namespace structurally incapable of producing BestEffort pods.
apiVersion: v1
kind: LimitRange
metadata: { name: no-besteffort, namespace: data }
spec:
  limits:
    - type: Container
      defaultRequest: { cpu: 200m, memory: 512Mi }
      default:        { cpu: "2",  memory: 4Gi }
      min:            { memory: 64Mi }
```

```yaml
# 3. Realistic reservations and a real eviction tier (KubeletConfiguration / nodeadm)
systemReserved: { cpu: 100m, memory: 512Mi, ephemeral-storage: 1Gi }
kubeReserved:   { cpu: 200m, memory: 1Gi,   ephemeral-storage: 2Gi }
enforceNodeAllocatable: ["pods", "kube-reserved", "system-reserved"]
kubeReservedCgroup:   "/runtime.slice"
systemReservedCgroup: "/system.slice"
evictionSoft:            { memory.available: "1.5Gi" }
evictionSoftGracePeriod: { memory.available: "90s"  }
evictionHard:            { memory.available: "750Mi" }
evictionMaxPodGracePeriod: 60
```

New allocatable: `15,993 − 1,024 − 512 − 750 = 13,707 MiB` — **1,293 MiB less schedulable
capacity than before**, which is the honest number and the point of the exercise.

### Step 8 — Verification

```bash
$ kubectl get node ip-10-20-41-88 -o jsonpath='{.status.allocatable.memory}{"\n"}'
14035968Ki        # ≈ 13,707 MiB

$ kubectl get events -A --field-selector reason=Evicted --sort-by=.lastTimestamp | tail -3
# (no events in the last 24h)

# Requested vs used now tell the same story
$ kubectl describe node ip-10-20-41-88 | grep -A4 'Allocated resources'
Allocated resources:
  Resource           Requests      Limits
  cpu                3450m (88%)   7200m (183%)
  memory             12800Mi (93%) 17408Mi (127%)
```

Requested memory is now **93%** of allocatable, matching the ~95% actually in use. The scheduler
and reality finally agree.

> **Key insight, generalised:** An eviction incident on a node that "looks empty" is almost
> always **BestEffort or heavily under-requested pods** — they are invisible to the scheduler's
> arithmetic and fully visible to the kernel. The diagnostic that collapses it immediately is
> comparing `kubectl describe node | grep Allocated` (requests) against
> `kubectl top node` (actual). A large gap in the *wrong* direction — actual ≫ requested — means
> the scheduler is flying blind, and no amount of adding nodes will fix it, because the new
> nodes will be mis-filled the same way.

**Gotcha:** Raising `evictionHard` reduces schedulable capacity, so the immediate effect of the
fix is **pods becoming unschedulable** until the autoscaler adds nodes. Roll this change through
a node pool gradually (new launch template, drain-and-replace) rather than flipping kubelet
config fleet-wide, or you will trade an eviction incident for a pending-pod incident.
