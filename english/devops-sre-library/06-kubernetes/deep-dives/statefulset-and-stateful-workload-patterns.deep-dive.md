# Deep Dive: StatefulSet & Stateful Workload Patterns

> **Scope:** what a StatefulSet guarantees and how its controller enforces it — stable identity,
> headless-Service DNS, ordered and parallel pod management, per-replica storage and its
> retention, update strategies (partition, OnDelete, maxUnavailable), at-most-one semantics on
> node failure, quorum-safe disruption, bootstrap patterns, and when an operator should replace
> a raw StatefulSet. Tier 1 overview: `../kubernetes.md`. Related:
> `kubernetes-storage-csi-internals.deep-dive.md` (attach/mount, topology),
> `custom-resource-definitions-and-operators.deep-dive.md` (operators),
> `kubernetes-backup-and-dr-velero.deep-dive.md` (volume snapshots),
> `kubernetes-upgrade-strategies.deep-dive.md` (drains and PDBs),
> `../../12-databases-storage/deep-dives/replication-consistency-cap-theorem.deep-dive.md`,
> `../../24-postgresql/deep-dives/postgresql-replication-and-failover.deep-dive.md`,
> `../../23-kafka/deep-dives/partition-reassignment-and-rebalancing-ops.deep-dive.md`.

## Table of Contents

- [What a StatefulSet Guarantees](#what-a-statefulset-guarantees)
- [Stable Network Identity and the Headless Service](#stable-network-identity-and-the-headless-service)
- [Ordered Creation and Termination](#ordered-creation-and-termination)
- [Controller Internals and Revisions](#controller-internals-and-revisions)
- [Per-Replica Storage](#per-replica-storage)
- [PVC Retention and the Scale-Down Gotcha](#pvc-retention-and-the-scale-down-gotcha)
- [Resizing Volumes](#resizing-volumes)
- [Update Strategies](#update-strategies)
- [Partition-Based Rolling Updates](#partition-based-rolling-updates)
- [Worked Example a Rolling Update Causing Quorum Loss](#worked-example-a-rolling-update-causing-quorum-loss)
- [Node Failure and At-Most-One Semantics](#node-failure-and-at-most-one-semantics)
- [Quorum Math and Disruption Budgets](#quorum-math-and-disruption-budgets)
- [Bootstrap and Peer Discovery Patterns](#bootstrap-and-peer-discovery-patterns)
- [StatefulSet vs Operator](#statefulset-vs-operator)
- [Worked Example Rollout Time and Orphaned Storage Cost](#worked-example-rollout-time-and-orphaned-storage-cost)
- [Failure Modes and How to Debug Them](#failure-modes-and-how-to-debug-them)
- [Interview and Review Questions](#interview-and-review-questions)

---

## What a StatefulSet Guarantees

| Property | StatefulSet | Deployment |
|---|---|---|
| Pod names | `<sts>-0 … <sts>-(N-1)`, stable across reschedules | Random suffix, new each time |
| DNS per pod | `<pod>.<svc>.<ns>.svc.cluster.local` via headless Service | None |
| Storage | One PVC per ordinal from `volumeClaimTemplates`, re-attached to the same ordinal | Shared PVC or none |
| Start/stop order | Ordered by default (`OrderedReady`) | Unordered |
| Rollout order | Highest ordinal → 0, one at a time | Surge/unavailable across any pods |
| Identity uniqueness | **At most one** pod per ordinal exists at a time | Surge creates extra pods |
| Application consistency | **Not provided** — replication, failover, quorum are the app's job | — |

```
 StatefulSet "pg" (replicas: 3, serviceName: pg-headless)
   ├── pg-0 ── PVC data-pg-0 ── PV (zone a)   DNS pg-0.pg-headless.db.svc.cluster.local
   ├── pg-1 ── PVC data-pg-1 ── PV (zone b)   DNS pg-1.pg-headless.db.svc.cluster.local
   └── pg-2 ── PVC data-pg-2 ── PV (zone c)   DNS pg-2.pg-headless.db.svc.cluster.local
```

> **Key insight:** a StatefulSet gives *stable identity and storage*, not *correct state*. It will
> happily restart a primary as a primary on stale data — who is primary is the application's or
> operator's decision.

**Gotcha:** ordinal 0 is not special to Kubernetes. Topologies that assume `pod-0` is the primary
break after the first failover unless the application or operator tracks the real primary.

---

## Stable Network Identity and the Headless Service

```yaml
apiVersion: v1
kind: Service
metadata: { name: postgres-headless, namespace: team-a }
spec:
  clusterIP: None                     # headless: no VIP, no kube-proxy load balancing
  publishNotReadyAddresses: true      # publish DNS for pods before they are Ready (peer discovery)
  selector: { app: postgres }
  ports: [{ name: pg, port: 5432 }]
---
apiVersion: apps/v1
kind: StatefulSet
metadata: { name: postgres, namespace: team-a }
spec:
  serviceName: postgres-headless      # must exist; StatefulSet does not create it
  replicas: 3
  selector: { matchLabels: { app: postgres } }
  template:
    metadata: { labels: { app: postgres } }
    spec:
      containers:
        - name: pg
          image: postgres:16.4
```

| Lookup | ClusterIP Service | Headless Service |
|---|---|---|
| `postgres.team-a.svc` | One VIP; kube-proxy picks a backend per connection | A records for **every** ready pod IP |
| `postgres-0.postgres-headless.team-a.svc` | Does not exist | The IP of `postgres-0` |
| SRV `_pg._tcp.postgres-headless.team-a.svc` | Port of the VIP | One SRV per pod with its hostname |

- **Per-pod hostname** — the pod gets `spec.hostname=<pod>` and `spec.subdomain=<serviceName>`;
  CoreDNS synthesises the per-pod record from the EndpointSlice.
- **Why it matters** — a replica connecting specifically to the primary, Kafka brokers advertising
  their own address, etcd/ZooKeeper peers in a static member list: all need addressability of a
  specific member, which a VIP hides.
- **Pod labels** — `statefulset.kubernetes.io/pod-name: postgres-0` (select one pod with a
  per-pod Service), and `apps.kubernetes.io/pod-index: "0"` (beta 1.28, GA 1.32).

```bash
kubectl run -n team-a dns-test --rm -it --restart=Never --image=busybox:1.36 -- \
  nslookup postgres-0.postgres-headless.team-a.svc.cluster.local
kubectl get endpointslices -n team-a -l kubernetes.io/service-name=postgres-headless -o wide
```

**Gotcha:** without `publishNotReadyAddresses: true`, a pod's DNS name does not exist until it is
Ready — but many clustered systems need peers resolvable *to become* Ready. The resolver then
caches the NXDOMAIN (the default CoreDNS `cache 30` caps it at 30 s), so bootstrap stalls in
30-second steps.

---

## Ordered Creation and Termination

```bash
kubectl get pods -l app=postgres -w
# postgres-0   0/1   ContainerCreating
# postgres-0   1/1   Running
# postgres-1   0/1   ContainerCreating   <- only after postgres-0 is Running AND Ready
# postgres-1   1/1   Running
# postgres-2   0/1   ContainerCreating
```

| `podManagementPolicy` | Scale up | Scale down | Rolling update |
|---|---|---|---|
| `OrderedReady` (default) | 0 → N-1, each waits for predecessor Running + Ready | N-1 → 0, one at a time, each fully terminated before the next | Ordered (unaffected by policy) |
| `Parallel` | All at once | All at once | Still ordered highest → lowest |

- **Why ordered** — joining a replica set or quorum often requires a fully initialised
  predecessor (a replica needs the primary up to take a base backup).
- **Why reverse order on scale-down** — a quorum system shrinks one member at a time, never
  dropping below quorum through simultaneous departures.
- **Blocked scale** — under `OrderedReady`, if any pod is not Running and Ready, the controller
  stops creating or deleting further pods until it recovers.
- **`spec.ordinals.start`** (GA 1.31) — start numbering at a value other than 0; used to split or
  migrate a StatefulSet across clusters/namespaces ordinal-by-ordinal.

**Gotcha:** `Parallel` removes the safety property StatefulSets exist to provide — use it only for
independent shards that need stable names but not sequential join (e.g. per-ordinal workers).
Applying it to a quorum system lets a scale-down remove several voters at once.

---

## Controller Internals and Revisions

```
 StatefulSet controller reconcile (per StatefulSet):
  1. compute updateRevision = hash(spec.template)   (volumeClaimTemplates not included)
      store as ControllerRevision <sts>-<hash>
   2. for each ordinal 0..replicas-1:
        missing pod  -> create (if OrderedReady: only if all lower ordinals Running+Ready)
        failed pod   -> delete and recreate (same name, same PVC)
   3. for each ordinal >= replicas (scale down, highest first): delete
   4. rolling update: pick highest ordinal >= partition whose revision != updateRevision,
        delete it, wait for replacement Running+Ready (+ minReadySeconds), repeat
   5. status: currentRevision, updateRevision, readyReplicas, updatedReplicas, availableReplicas
```

```bash
kubectl get sts postgres -o jsonpath='{.status.currentRevision}{"  "}{.status.updateRevision}{"\n"}'
kubectl get controllerrevisions -l app=postgres
kubectl get pods -l app=postgres -L controller-revision-hash
kubectl rollout history sts/postgres
kubectl rollout status sts/postgres --timeout=20m
```

| Status field | Meaning |
|---|---|
| `currentRevision` | Revision of pods considered current (ordinals below partition / not yet updated) |
| `updateRevision` | Revision of the latest template |
| `updatedReplicas` | Pods at `updateRevision` |
| `availableReplicas` | Ready for at least `minReadySeconds` (GA 1.25) |

**Gotcha:** `currentRevision == updateRevision` only after *every* pod is updated — with a
`partition` set, they stay different indefinitely, and `kubectl rollout status` never completes.

---

## Per-Replica Storage

```yaml
spec:
  volumeClaimTemplates:
    - metadata: { name: data }
      spec:
        accessModes: ["ReadWriteOnce"]
        storageClassName: gp3-wffc
        resources: { requests: { storage: 100Gi } }
---
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata: { name: gp3-wffc }
provisioner: ebs.csi.aws.com
volumeBindingMode: WaitForFirstConsumer   # provision in the zone the pod is scheduled to
allowVolumeExpansion: true
reclaimPolicy: Retain                      # PV survives PVC deletion — data safety for stateful sets
parameters: { type: gp3 }
```

- **PVC naming** — `<template-name>-<sts>-<ordinal>` → `data-postgres-0`. Recreating the
  StatefulSet with the same name reuses the existing PVCs.
- **Topology pinning** — a zonal volume (EBS, PD) pins its ordinal to that zone forever. The PV
  carries `nodeAffinity` on `topology.kubernetes.io/zone`; the scheduler must place the pod there.
- **Spread** — use `topologySpreadConstraints` on zone at first creation; after that, the volumes
  dictate placement.

```yaml
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: topology.kubernetes.io/zone
          whenUnsatisfiable: DoNotSchedule
          labelSelector: { matchLabels: { app: postgres } }
```

- **`fsGroup` on large volumes** — kubelet recursively chowns the volume on every mount; on
  millions of files this delays start by minutes. Set `fsGroupChangePolicy: OnRootMismatch`.

**Gotcha:** `volumeBindingMode: Immediate` provisions the volume before scheduling, in an arbitrary
zone — the pod then may be unschedulable (`volume node affinity conflict`) if that zone has no
capacity or the spread constraint points elsewhere.

---

## PVC Retention and the Scale-Down Gotcha

By default, **scaling down does not delete the departed ordinals' PVCs** — deliberate: a scale-down
may be temporary, and the data may need inspection.

```bash
kubectl scale statefulset postgres --replicas=1
kubectl get pvc
# data-postgres-0   Bound
# data-postgres-1   Bound    <- still provisioned and billed; pod is gone
# data-postgres-2   Bound
```

- **Scale back up** — `postgres-1` re-attaches to its **original** PVC with its old data — not an
  empty volume. For a database replica that data may be stale by weeks.
- **Explicit policy** (`persistentVolumeClaimRetentionPolicy`: beta and on by default 1.27, GA 1.32):

```yaml
spec:
  persistentVolumeClaimRetentionPolicy:
    whenDeleted: Retain     # StatefulSet deleted: keep PVCs (default)
    whenScaled: Delete      # scaled down: delete PVCs of removed ordinals after their pods terminate
```

| `whenDeleted` / `whenScaled` | Use case |
|---|---|
| `Retain` / `Retain` (default) | Databases — never lose data implicitly |
| `Retain` / `Delete` | Caches/brokers where a re-added member must start clean |
| `Delete` / `Delete` | Ephemeral test clusters |
| `Delete` / `Retain` | Rare — keep data across temporary scale-downs, clean up on teardown |

- **Interaction with `reclaimPolicy`** — `Delete` here removes the **PVC**; whether the cloud disk is
  destroyed depends on the PV's `reclaimPolicy` (`Delete` destroys, `Retain` keeps the PV `Released`).

**Gotcha:** a replica re-added onto a retained PVC with stale data may rejoin with a divergent
history (Postgres timeline mismatch, Kafka log truncation) — decide per system whether a returning
member should be wiped first.

---

## Resizing Volumes

`volumeClaimTemplates` is **immutable** on an existing StatefulSet (upstream work to allow template
storage changes is in progress; check your version's release notes).

```bash
# 1. StorageClass must allow expansion
kubectl get sc gp3-wffc -o jsonpath='{.allowVolumeExpansion}'           # true

# 2. Expand each PVC (online expansion supported by EBS CSI and most cloud drivers)
for i in 0 1 2; do
  kubectl patch pvc data-postgres-$i -p '{"spec":{"resources":{"requests":{"storage":"200Gi"}}}}'
done
kubectl get pvc -l app=postgres -o custom-columns='N:.metadata.name,REQ:.spec.resources.requests.storage,CAP:.status.capacity.storage'

# 3. Recreate the StatefulSet object with the new template, keeping pods and PVCs
kubectl delete sts postgres --cascade=orphan
kubectl apply -f postgres-sts.yaml       # template now says 200Gi; pods re-adopted by labels
```

| Step | Failure | Debug |
|---|---|---|
| PVC patch | `forbidden: only dynamically provisioned pvc can be resized and the storageclass that provisions the pvc must support resize` | StorageClass `allowVolumeExpansion` |
| Controller expand | PVC condition `Resizing` stuck | CSI resizer sidecar logs |
| Filesystem expand | `FileSystemResizePending` | Requires pod restart for drivers without online FS resize |
| Second resize soon after | EBS: one modification per volume per 6 hours | Wait, or plan size headroom |

**Gotcha:** `--cascade=orphan` is mandatory — a plain `kubectl delete sts` deletes every pod of a
production database at once.

---

## Update Strategies

| Strategy | Behaviour | Use when |
|---|---|---|
| `RollingUpdate` (default) | Controller deletes pods highest → lowest ordinal, one at a time, waiting for Running + Ready (+ `minReadySeconds`) | App tolerates one member at a time and readiness is meaningful |
| `RollingUpdate` + `partition: N` | Only ordinals ≥ N are updated | Canary on high ordinals, staged rollout |
| `RollingUpdate` + `maxUnavailable: K` | Up to K pods updated in parallel | Large, tolerant clusters; alpha 1.24, beta 1.35 (`MaxUnavailableStatefulSet`; off by default in 1.35.4–1.36, on again in 1.37) |
| `OnDelete` | Template change does nothing until you delete pods yourself | Operators, or manual primary-last orchestration |

```yaml
spec:
  minReadySeconds: 30                 # pod must stay Ready 30 s before the next ordinal is touched
  updateStrategy:
    type: RollingUpdate
    rollingUpdate:
      partition: 0
```

### Broken rollouts need manual intervention

1. A new template with a bad image or config is applied; `postgres-2` goes `CrashLoopBackOff`.
2. Under `OrderedReady`, the rollout halts — `postgres-1` and `postgres-0` are untouched.
3. The template is reverted. **The controller does not replace `postgres-2` automatically**: it
   waits for the broken pod to become Ready, which never happens.
4. Fix — after reverting, delete the broken pod (`kubectl delete pod postgres-2`); it is recreated
   at the reverted revision.

**Gotcha:** "revert the commit and Argo CD will fix it" is false for StatefulSets in this state —
the revert updates the template, but the stuck pod needs a manual delete (documented upstream as
"forced rollback").

---

## Partition-Based Rolling Updates

```yaml
spec:
  updateStrategy:
    type: RollingUpdate
    rollingUpdate:
      partition: 2
```

- **Semantics** — only pods with ordinal **≥ partition** receive the new revision; lower ordinals
  stay on `currentRevision` indefinitely, even if deleted (they are recreated at the *old* revision).
- **Example** — `partition: 2` on 5 replicas updates `postgres-4`, `postgres-3`, `postgres-2`;
  `postgres-0` and `postgres-1` keep the old version.

```
 partition: 4  -> update ordinal 4              (canary, soak)
 partition: 2  -> update ordinals 3, 2          (observe replication/lag)
 partition: 0  -> update ordinals 1, 0          (often the primary last)
```

```bash
kubectl patch sts postgres -p '{"spec":{"updateStrategy":{"rollingUpdate":{"partition":4}}}}'
kubectl get pods -l app=postgres -L controller-revision-hash
```

> **Key insight:** partition turns a StatefulSet rollout into explicit checkpoints — each lowering
> of the number is a go/no-go decision backed by application metrics, not only pod readiness.

**Gotcha:** a pod below the partition that is deleted (node drain, eviction) comes back at the
**old** revision — expected, but surprising when someone "restarts pod-0 to pick up the fix".

---

## Worked Example a Rolling Update Causing Quorum Loss

**Scenario:** a 5-member etcd-style quorum cluster (quorum = 3 of 5) as a StatefulSet. An operator
bumps the image for a patch release, assuming "rolling update, one at a time, safe".

1. The controller terminates `node-4` and starts its replacement. The readiness probe reports
   `Ready` as soon as the port listens — **a shallow TCP check, not a quorum-membership check**.
   The new `node-4` is Ready before it has rejoined the Raft group and caught up.
2. The controller immediately terminates `node-3`. Effective voting members: nodes 0, 1, 2 — the
   bare minimum. **Zero margin.**
3. Any additional hiccup — a network blip on one of the three, `node-4` catching up slower — drops
   the cluster below quorum. **The whole cluster stops accepting writes**: a full outage caused by
   rollout pacing faster than real rejoin time.
4. **Root cause** — the controller only understands Kubernetes readiness. The probe reported
   readiness too early; nothing in `RollingUpdate` paces on application-level membership.
5. **Fix — two complementary changes:**
   - **Readiness reflects membership** — an endpoint reporting "caught-up voting member of the
     current quorum", not a generic `/healthz`. The controller already waits for Ready; it was
     being lied to.
   - **Partition-paced first rollout** — lower `partition` one ordinal at a time, confirm rejoin via
     application metrics (raft index lag, member list) before the next step.
   - **Add `minReadySeconds`** — a 60 s Ready soak absorbs flapping right after rejoin.

| Timeline (shallow probe) | Voting members up |
|---|---|
| t=0 node-4 terminated | 4 |
| t=15 s node-4 "Ready" (still catching up) | 4 (not voting) → effectively 4 |
| t=16 s node-3 terminated | **3** (0, 1, 2) |
| t=20 s network blip on node-2 | **2 → quorum lost** |

> **Key insight:** a StatefulSet rollout is only as safe as its readiness probe is truthful.
> Kubernetes readiness is a proxy for application health; for quorum systems it must encode
> membership.

**Gotcha:** a PDB does not protect against this — PDBs gate *voluntary evictions* (drains), not the
StatefulSet controller's own rolling-update deletions.

---

## Node Failure and At-Most-One Semantics

```
 node NotReady / unreachable
   -> pods on it: Ready=Unknown, status stays "Running"/"Terminating" (kubelet cannot confirm)
   -> taint-based eviction after tolerationSeconds (300 s): pod gets deletionTimestamp
   -> pod object NOT removed: kubelet never confirms termination
   -> StatefulSet controller will NOT create a replacement with the same name
   => ordinal is down until: node returns, node object deleted, or out-of-service taint
```

- **Why** — StatefulSets guarantee at most one pod per identity. If the node is merely
  partitioned, the old pod may still be writing to its volume; a second `postgres-1` would be
  split-brain.

| Recovery action | Effect | Risk |
|---|---|---|
| Wait for node to return | Kubelet confirms termination, pod recreated | Downtime for that ordinal |
| Delete the Node object (cloud node truly gone) | Pod GC removes pods; replacement created | Safe only if the instance is really terminated |
| Taint `node.kubernetes.io/out-of-service=nodeshutdown:NoExecute` (GA 1.28) | Force-deletes pods **and** force-detaches volumes immediately | Must be certain the node is powered off |
| `kubectl delete pod --force --grace-period=0` | API object removed; container may still run | **Split-brain** if node is alive |

```bash
kubectl get pods -l app=postgres -o wide                    # Terminating on a NotReady node
kubectl get volumeattachments | grep <pv-name>              # still attached to the old node
kubectl describe pod postgres-1 | grep -A3 'Multi-Attach'
# Warning FailedAttachVolume Multi-Attach error for volume "pvc-..." Volume is already exclusively attached to one node
```

- **Volume release** — without the out-of-service taint, the attach-detach controller force-detaches
  only after `maxWaitForUnmountDuration` (6 min) and only once the node is known to be shut down.

**Gotcha:** a zonal outage strands every ordinal whose volume lives in that zone — StatefulSets do
not fail over storage across zones. Cross-zone survival must come from application replication
(one replica per zone), not from Kubernetes rescheduling.

---

## Quorum Math and Disruption Budgets

| Members (n) | Quorum ⌊n/2⌋+1 | Failures tolerated | Safe `maxUnavailable` in PDB |
|---|---|---|---|
| 1 | 1 | 0 | 0 (cannot drain without downtime) |
| 2 | 2 | 0 | 0 — two members are *less* available than one |
| 3 | 2 | 1 | 1 |
| 4 | 3 | 1 | 1 — no gain over 3 |
| 5 | 3 | 2 | 1 (keep one failure in reserve during maintenance) |
| 7 | 4 | 3 | 2 |

```yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata: { name: etcd-pdb }
spec:
  maxUnavailable: 1
  selector: { matchLabels: { app: etcd } }
  unhealthyPodEvictionPolicy: IfHealthyBudget   # default; AlwaysAllow (GA 1.31) unblocks drains on crashlooping pods
```

- **Maintenance reserve** — for n=5, `maxUnavailable: 1` keeps one unplanned failure tolerable
  during a planned drain; `maxUnavailable: 2` spends the whole failure budget on maintenance.
- **Spread** — one member per zone (3 zones → n=3 or n=5 with 2/2/1) so a zone loss costs at most
  ⌈n/3⌉ members.

**Gotcha:** `minAvailable: 100%` or `maxUnavailable: 0` makes every node hosting a member
undrainable — node upgrades stall (see `kubernetes-upgrade-strategies.deep-dive.md`).

---

## Bootstrap and Peer Discovery Patterns

```bash
# Derive the ordinal from the hostname (works on every version)
ORDINAL="${HOSTNAME##*-}"
# Or from the downward API label apps.kubernetes.io/pod-index (1.28+)
```

```yaml
      initContainers:
        - name: init-config
          image: busybox:1.36
          command: ["sh", "-c"]
          args:
            - |
              ORD="${HOSTNAME##*-}"
              if [ "$ORD" = "0" ]; then
                echo "role=bootstrap" > /config/role
              else
                echo "role=join peer=postgres-0.postgres-headless" > /config/role
              fi
          volumeMounts: [{ name: config, mountPath: /config }]
      containers:
        - name: app
          env:
            - name: POD_INDEX
              valueFrom: { fieldRef: { fieldPath: "metadata.labels['apps.kubernetes.io/pod-index']" } }
```

| Pattern | Mechanism | Pitfall |
|---|---|---|
| Static peer list | `peer-0.svc,peer-1.svc,peer-2.svc` from replicas count | Scaling requires config change + rolling restart |
| DNS SRV discovery | Query headless SRV records | Needs `publishNotReadyAddresses` |
| Ordinal-0 bootstraps | Init logic on `ORDINAL == 0` | After failover, pod-0 rejoining as "bootstrap" can fork the cluster — check existing data first |
| Operator-managed membership | Operator adds/removes members via app API | Operator availability |
| Per-pod external access | One Service per pod via `statefulset.kubernetes.io/pod-name` selector | N LoadBalancers = N costs |

**Gotcha:** "pod-0 bootstraps if its data directory is empty" is the safe form — "pod-0 always
bootstraps" re-initialises a new cluster whenever pod-0's PVC is lost or replaced.

---

## StatefulSet vs Operator

| Need | Raw StatefulSet | Operator |
|---|---|---|
| Stable names, storage, ordered start | ✓ | ✓ (uses StatefulSet or own pod management) |
| Leader election / failover | App-native only | ✓ promotes replicas, updates Services |
| Backup / PITR | External | Usually built in |
| Primary-last, replica-first upgrades | Manual (partition/OnDelete) | ✓ |
| Membership changes on scale | Manual | ✓ |
| Per-member config differences | Awkward | ✓ |
| Blast radius of a bug | Your manifests | Operator's code across every cluster it manages |

| System | Common operator | Pod management |
|---|---|---|
| PostgreSQL | CloudNativePG | Manages Pods and PVCs directly (no StatefulSet) |
| PostgreSQL | Zalando postgres-operator | StatefulSet + Patroni |
| Kafka | Strimzi | Own `StrimziPodSet` resource (replaced StatefulSets) |
| Redis | various | Usually StatefulSet |
| Elasticsearch | ECK | StatefulSet per node set |

- **Why some operators drop StatefulSets** — they need per-member differences, arbitrary member
  removal (not only the highest ordinal), and their own rollout order (replicas first, primary last).

**Gotcha:** running a production database as a raw StatefulSet means *you* are the operator —
failover, backup verification, and upgrade ordering are runbooks you must own and test.

---

## Worked Example Rollout Time and Orphaned Storage Cost

### Rollout time

| Parameter | Value |
|---|---|
| Replicas | 5 |
| Graceful shutdown (actual, of 60 s grace) | 20 s |
| Start + WAL/log replay to Ready (truthful probe) | 180 s |
| `minReadySeconds` | 30 s |
| Per-ordinal cycle | 20 + 180 + 30 = **230 s** |
| Full rollout | 5 × 230 s = **1,150 s ≈ 19 min** |
| Same with a shallow probe (Ready at 15 s) | 5 × 65 s ≈ 5.4 min — faster and unsafe |

- **Drain impact** — a node drain hitting one member costs one cycle (~4 min) of reduced redundancy;
  schedule drains so two members are never out simultaneously.

### Orphaned PVC cost after a scale-down

| Item | Value |
|---|---|
| Kafka scaled 6 → 4 brokers, retention policy default (`Retain`) | 2 orphaned PVCs |
| Size per PVC | 1 TiB (1,024 GiB) gp3 |
| Price (illustrative, us-east-1 gp3) | USD 0.08 per GB-month |
| Monthly cost | 2 × 1,024 × 0.08 = **USD 163.84** |
| Over 6 months unnoticed | **≈ USD 983** |

```bash
# PVCs whose ordinal is >= current replicas (orphan candidates) for one StatefulSet
REPL=$(kubectl get sts kafka -o jsonpath='{.spec.replicas}')
kubectl get pvc -l app=kafka -o name | awk -F- -v r="$REPL" '{ if ($NF+0 >= r) print }'
```

**Gotcha:** deleting orphaned PVCs only frees cloud storage if the PV `reclaimPolicy` is `Delete`;
with `Retain`, the PV goes `Released` and the disk keeps billing until the PV and the cloud volume
are removed.

---

## Failure Modes and How to Debug Them

| Symptom | Cause | Debug |
|---|---|---|
| Only `pod-0` exists, stuck not Ready | `OrderedReady` blocks the rest | `kubectl describe pod <sts>-0`, readiness probe |
| Peers cannot resolve each other at bootstrap | DNS only for Ready pods; NXDOMAIN cached | `publishNotReadyAddresses: true` |
| Pod Pending `volume node affinity conflict` | PV in a zone with no schedulable node | `kubectl get pv -o yaml` → `nodeAffinity`; node zones |
| `Multi-Attach error` | RWO volume attached to the old node | `kubectl get volumeattachments`; node state |
| Ordinal down for hours after node loss | At-most-one: old pod never confirmed deleted | Node status; out-of-service taint procedure |
| Rollout stuck, revert did nothing | Broken pod never Ready; forced rollback needed | `kubectl rollout status sts`; delete broken pod after revert |
| `rollout status` never completes | `partition` > 0 | `kubectl get sts -o jsonpath='{.spec.updateStrategy}'` |
| Template change rejected `Forbidden: updates to statefulset spec for fields other than ...` | Immutable fields (`volumeClaimTemplates`, `selector`, `serviceName`, `podManagementPolicy`) | Orphan-delete + recreate |
| Storage bill did not drop after scale-down | Retained PVCs | Orphan PVC query; retention policy |
| Slow start on large volume | Recursive `fsGroup` chown | `fsGroupChangePolicy: OnRootMismatch` |
| Re-added member corrupts/diverges | Stale retained PVC rejoined | Wipe-on-rejoin logic or `whenScaled: Delete` |
| Drain hangs on stateful node | PDB `ALLOWED 0` (member already unhealthy) | `kubectl get pdb`; `unhealthyPodEvictionPolicy` |

**Gotcha:** most StatefulSet incidents are correct Kubernetes behaviour meeting an application
assumption — "pod-0 is primary", "Ready means caught up", "scale-down cleans up" — so debug the
assumption, not the controller.

---

## Interview and Review Questions

1. What exactly does a StatefulSet guarantee, and what does it explicitly not guarantee?
2. How does a headless Service change DNS resolution? Why is `publishNotReadyAddresses` common
   for StatefulSets?
3. Compare `OrderedReady` and `Parallel`. Does `Parallel` change rolling-update order?
4. Why does a StatefulSet not replace a pod from an unreachable node? What are the safe ways to
   recover that ordinal?
5. What happens to PVCs on scale-down by default, and how does
   `persistentVolumeClaimRetentionPolicy` change it?
6. How do you grow the volumes of an existing StatefulSet when `volumeClaimTemplates` is immutable?
7. Explain `partition`. What happens if a pod below the partition is deleted?
8. A bad image is rolled out and reverted, but the StatefulSet stays stuck. Why, and what is the fix?
9. Walk through how a shallow readiness probe can cause quorum loss during a rollout.
10. Why are 4-member quorum clusters no better than 3? What PDB fits a 5-member cluster?
11. Does a PodDisruptionBudget limit the StatefulSet controller's own rolling update?
12. Why does `WaitForFirstConsumer` matter for StatefulSets on zonal storage?
13. Why do operators like CloudNativePG or Strimzi avoid StatefulSets?
14. Estimate the rollout time of a 7-member StatefulSet with a 3-minute catch-up and 30 s
    `minReadySeconds`.
15. How would you make "pod-0 bootstraps the cluster" safe against PVC loss and failover?
