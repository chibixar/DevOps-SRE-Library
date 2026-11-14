# Deep Dive: Kubernetes Storage & CSI Internals

> **Scope:** the Container Storage Interface machinery itself — plugin split, sidecars, volume
> lifecycle RPCs, StorageClass semantics, snapshots, expansion. For *how stateful workloads
> consume* this (ordinals, `volumeClaimTemplates`, orphaned PVCs on scale-down), see
> `statefulset-and-stateful-workload-patterns.deep-dive.md`. For the scheduler's role in
> topology-aware binding, see `kubernetes-scheduler-internals.deep-dive.md`.

---

## Why CSI Exists at All

Before CSI, storage drivers were **in-tree** — compiled into `kubelet` and
`kube-controller-manager` binaries.

- **Release coupling** — a bug fix in the AWS EBS driver required a Kubernetes patch release.
- **Blast radius** — a panicking storage driver crashed core control-plane components.
- **Dependency pollution** — vendor SDKs were vendored into the Kubernetes tree itself.
- **Credential exposure** — every cloud provider's secrets lived in control-plane config.

CSI moved drivers **out of process** behind a gRPC contract. In-tree drivers are now removed
(`CSIMigration` is complete; in-tree code for EBS and Azure Disk removed in 1.27, GCE PD in
1.28), so even `kubernetes.io/aws-ebs` PVs are silently redirected to `ebs.csi.aws.com`.

> **Key insight:** CSI is not a Kubernetes API. It is a **generic gRPC specification** with
> three services (`Identity`, `Controller`, `Node`). Kubernetes integrates with it entirely
> through *sidecar containers* that translate Kubernetes API objects into CSI RPCs. The driver
> author writes zero Kubernetes-aware code.

**Gotcha:** `CSIMigration` means a PV written years ago with `spec.awsElasticBlockStore` still
works — but all troubleshooting now happens in the CSI driver's pods, not in kubelet logs.
Engineers grep `kubelet` for EBS attach errors and find nothing, because the error lives in
`ebs-csi-controller`'s `csi-attacher` sidecar.

---

## The Two-Plugin Split: Controller vs Node

A CSI driver is deployed as **two distinct workloads** with completely different privileges
and placement.

| | **Controller plugin** | **Node plugin** |
|---|---|---|
| Workload type | `Deployment` (usually 2 replicas + leader election) | `DaemonSet` (one pod per node) |
| Runs where | Anywhere (often control-plane-tainted nodes) | Every node that can host volumes |
| Talks to | The **storage backend API** (AWS EC2 API, SAN controller, NFS server) | The **local kernel** (mount, mkfs, iSCSI/NVMe sessions) |
| Needs cloud credentials | **Yes** — IRSA / workload identity | No (usually) |
| Needs host privileges | No | **Yes** — `privileged: true`, host mount propagation |
| CSI services implemented | `Identity` + `Controller` | `Identity` + `Node` |
| Typical RPCs | `CreateVolume`, `DeleteVolume`, `ControllerPublishVolume`, `CreateSnapshot` | `NodeStageVolume`, `NodePublishVolume`, `NodeGetInfo`, `NodeExpandVolume` |

```
                 ┌──────────────────────── Control plane ─────────────────────────┐
                 │  kube-apiserver  ←→  etcd                                      │
                 └───────▲───────────────────────────▲────────────────────────────┘
                         │ watch/update PVC,PV,VA    │
   ┌─────────────────────┴───────────┐               │
   │  csi-controller Deployment      │               │
   │  ┌───────────────────────────┐  │               │
   │  │ external-provisioner      │  │               │
   │  │ external-attacher         │  │ gRPC over     │
   │  │ external-resizer          │──┼─ UNIX socket ─┼──► CSI driver container
   │  │ external-snapshotter      │  │  /csi/csi.sock│    (Controller service)
   │  └───────────────────────────┘  │               │            │
   └─────────────────────────────────┘               │            ▼
                                                     │     Storage backend API
                         ┌───────────────────────────┴──┐   (EC2 CreateVolume …)
                         │  kubelet (on worker node)    │
                         │        │ gRPC                │
   ┌─────────────────────┴────────▼──────────────────┐  │
   │  csi-node DaemonSet pod (privileged)            │  │
   │  ┌─────────────────────────┐                    │  │
   │  │ node-driver-registrar   │ registers socket   │  │
   │  └─────────────────────────┘ with kubelet       │  │
   │  ┌─────────────────────────┐                    │  │
   │  │ CSI driver (Node svc)   │ mkfs / mount /     │  │
   │  └─────────────────────────┘ bind-mount         │  │
   └─────────────────────────────────────────────────┘  │
```

**Gotcha:** The node plugin's `livenessProbe` failing causes the DaemonSet pod to restart,
which tears down the registration socket. Already-mounted volumes keep working (the mount lives
in the host mount namespace, not the container), but **no new mounts or unmounts can happen** —
pods on that node hang in `ContainerCreating` or `Terminating` with no obvious error until you
look at the node plugin's restart count.

---

## The Sidecars: What Each One Actually Does

These are **community-maintained containers** (`registry.k8s.io/sig-storage/*`), not part of the
vendor driver. Each watches one Kubernetes API object type and translates it to one CSI RPC.

| Sidecar | Watches | Calls CSI RPC | Creates/updates |
|---|---|---|---|
| `external-provisioner` | `PersistentVolumeClaim` (unbound, matching its `provisioner`) | `CreateVolume` / `DeleteVolume` | The `PersistentVolume` object |
| `external-attacher` | `VolumeAttachment` | `ControllerPublishVolume` / `ControllerUnpublishVolume` | `VolumeAttachment.status.attached` |
| `external-resizer` | `PVC` with increased `spec.resources.requests.storage` | `ControllerExpandVolume` | `PVC.status.conditions` → `FileSystemResizePending` |
| `external-snapshotter` | `VolumeSnapshot` / `VolumeSnapshotContent` | `CreateSnapshot` / `DeleteSnapshot` | `VolumeSnapshotContent` |
| `node-driver-registrar` | nothing (runs once) | `NodeGetInfo` | Registers the driver socket with kubelet's plugin-registration dir |
| `livenessprobe` | nothing | `Probe` | Exposes `/healthz` for the driver's own liveness |

**Details that matter in triage:**

- **`external-provisioner`** holds a leader-election lease. Two controller replicas, only one
  acts. If the lease holder is wedged, provisioning stalls cluster-wide with zero events.
- **`external-attacher`** is a **no-op for drivers that set `attachRequired: false`** in their
  `CSIDriver` object (NFS, CephFS, most file-based drivers). Block drivers set it `true`.
- **`node-driver-registrar`** writes to `/var/lib/kubelet/plugins_registry/<driver>-reg.sock`.
  A wrong `--kubelet-registration-path` (common on non-default kubelet root dirs, e.g. EKS
  Bottlerocket or k3s) makes the driver silently invisible to kubelet.
- **`external-resizer`** only handles the *controller* half of expansion. The filesystem resize
  is done by kubelet calling `NodeExpandVolume`.

```yaml
# The CSIDriver object — declares driver capabilities to Kubernetes
apiVersion: storage.k8s.io/v1
kind: CSIDriver
metadata:
  name: ebs.csi.aws.com
spec:
  attachRequired: true            # → VolumeAttachment objects + external-attacher used
  podInfoOnMount: false           # → pass pod name/ns/uid in NodePublishVolume context
  fsGroupPolicy: File             # File | ReadWriteOnceWithFSType | None
  volumeLifecycleModes: [Persistent, Ephemeral]
  storageCapacity: true           # → driver publishes CSIStorageCapacity for the scheduler
```

**Gotcha:** `fsGroupPolicy: None` means Kubernetes will **not** `chown -R` the volume to
`spec.securityContext.fsGroup`. On a multi-TB volume, the default `File` policy means kubelet
recursively chowns every inode at mount time — a documented cause of 10+ minute pod startup
times. `fsGroupChangePolicy: OnRootMismatch` on the pod reduces this to a single stat check.

---

## The Full Volume Lifecycle

CSI deliberately splits mounting into **two stages** — `NodeStageVolume` (global, once per node)
and `NodePublishVolume` (per pod). This exists so that a single RWX volume mounted by five pods
on one node does the expensive work (iSCSI login, `mkfs`, filesystem mount) exactly once.

```
 PVC created
     │
     ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 1. PROVISION    external-provisioner → CreateVolume(name, capacity, params)│
│                 Backend creates the disk. PV object written with volumeHandle│
│                 PVC → Bound                                                 │
└────────────────────────────────────────────────────────────────────────────┘
     │  (scheduler places pod on node-7)
     ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 2. ATTACH       attachdetach-controller creates VolumeAttachment            │
│                 external-attacher → ControllerPublishVolume(volID, nodeID)  │
│                 Backend attaches disk to the VM.  /dev/nvme1n1 appears      │
└────────────────────────────────────────────────────────────────────────────┘
     │
     ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 3. STAGE        kubelet → NodeStageVolume(volID, stagingTargetPath, fsType) │
│                 Driver: mkfs if blank, then mount device → staging dir      │
│                 /var/lib/kubelet/plugins/kubernetes.io/csi/<drv>/<hash>/globalmount│
│                 ONCE PER NODE regardless of pod count                       │
└────────────────────────────────────────────────────────────────────────────┘
     │
     ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 4. PUBLISH      kubelet → NodePublishVolume(volID, staging, targetPath)     │
│                 Driver: bind-mount staging → pod dir                        │
│                 /var/lib/kubelet/pods/<poduid>/volumes/kubernetes.io~csi/…  │
│                 ONCE PER POD                                                │
└────────────────────────────────────────────────────────────────────────────┘
     │
   Pod runs ... Pod deleted
     │
     ▼  NodeUnpublishVolume(targetPath)        ← unbind-mount, per pod
     ▼  NodeUnstageVolume(stagingTargetPath)   ← unmount, when last pod gone
     ▼  ControllerUnpublishVolume(volID,node)  ← detach from VM
     ▼  DeleteVolume(volID)                    ← ONLY if reclaimPolicy: Delete
```

**Teardown ordering is strictly the reverse**, and each step is gated on the previous completing.
This is why a stuck `NodeUnpublishVolume` (e.g. a process holding an open file descriptor inside
a leaked mount namespace) blocks detach, which blocks the volume from ever attaching elsewhere.

**Gotcha:** `ControllerUnpublishVolume` is **not** called if the node object is deleted before
detach completes — the `VolumeAttachment` is force-deleted and the cloud disk stays attached to a
VM that no longer exists in Kubernetes' view. On AWS this manifests as a 6-minute force-detach
timeout, after which the volume is finally reusable. Node termination handlers exist partly to
drain volumes cleanly before the instance disappears.

---

## StorageClass: Every Field That Changes Behavior

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: gp3-retain-wffc
provisioner: ebs.csi.aws.com            # must match CSIDriver.metadata.name
parameters:                              # OPAQUE — passed verbatim to CreateVolume
  type: gp3
  iops: "4000"
  throughput: "250"
  encrypted: "true"
  kmsKeyId: arn:aws:kms:eu-west-1:111122223333:key/abcd-1234
  csi.storage.k8s.io/fstype: xfs
reclaimPolicy: Retain                    # Delete (default) | Retain
allowVolumeExpansion: true
volumeBindingMode: WaitForFirstConsumer  # Immediate (default) | WaitForFirstConsumer
allowedTopologies:
  - matchLabelExpressions:
      - key: topology.ebs.csi.aws.com/zone
        values: [eu-west-1a, eu-west-1b]
mountOptions: [noatime]
```

| Field | Semantics | Mutable after creation? |
|---|---|---|
| `provisioner` | Which CSI driver handles this class | **No** — StorageClass is immutable except `allowVolumeExpansion` |
| `parameters` | Driver-specific key/value, Kubernetes never interprets them | No |
| `reclaimPolicy` | What happens to the PV when the PVC is deleted | No (but you can patch the **PV**'s `persistentVolumeReclaimPolicy`) |
| `allowVolumeExpansion` | Gate for `external-resizer` acting on PVC size increases | **Yes** |
| `volumeBindingMode` | `Immediate` = provision at PVC creation; `WaitForFirstConsumer` = provision after scheduling | No |
| `allowedTopologies` | Restricts which topology segments `CreateVolume` may use | No |
| `mountOptions` | Appended to the mount call in `NodeStageVolume` | No |

### `volumeBindingMode` — the single most consequential field

- **`Immediate`** — the PVC binds as soon as it is created. The provisioner picks a zone
  **before any scheduling decision exists**, usually round-robin or from the first topology in
  its list. The scheduler is then *forced* to place the pod in that zone.
- **`WaitForFirstConsumer` (WFFC)** — the PVC stays `Pending` with
  `WaitForFirstConsumer` as the reason until a pod referencing it is scheduled. The scheduler
  runs its full predicate set (taints, affinity, resources, spread), picks a node, and *then* the
  provisioner creates the volume in that node's zone.

> **Key insight:** With `Immediate` binding, **storage dictates scheduling**. With WFFC,
> **scheduling dictates storage**. For any zonal block storage in a multi-AZ cluster, WFFC is
> the correct default, and `Immediate` is a latent outage waiting for a zone to fill up.

**Gotcha:** WFFC also interacts with Cluster Autoscaler. A pod pending on a WFFC PVC *is* an
unschedulable pod, so CA/Karpenter will provision a node for it — correctly. With `Immediate`,
CA must simulate the zone constraint from the already-bound PV, which requires the
`--balance-similar-node-groups` behavior and correct ASG zone labels to work at all.

---

## Access Modes

| Mode | Short | Meaning | Who supports it |
|---|---|---|---|
| `ReadWriteOnce` | RWO | Mountable read-write by **one node** (not one pod) | All block storage: EBS, GCE-PD, Azure Disk, Ceph RBD |
| `ReadOnlyMany` | ROX | Mountable read-only by many nodes | Snapshots-as-volumes, some NFS/object-backed |
| `ReadWriteMany` | RWX | Mountable read-write by many nodes | **File/network storage only**: EFS, Azure Files, CephFS, NFS, Longhorn |
| `ReadWriteOncePod` | RWOP | Mountable read-write by exactly **one pod** cluster-wide (1.22 alpha, 1.27 beta, 1.29 GA) | CSI drivers opting in; enforced by kubelet + scheduler |

> **Key insight:** RWO means **one node**, not one pod. Two pods of the same Deployment landing
> on the *same* node can both write to an RWO volume simultaneously — a silent data-corruption
> vector for any workload that assumes exclusivity (SQLite, LevelDB, a leader-election-free
> single-writer design). `ReadWriteOncePod` exists specifically to close this hole.

**The practical constraint most teams hit:** a `Deployment` with `replicas: 3` and an RWO PVC
either (a) pins all three pods to one node, or (b) leaves two pods stuck in `Pending` with
`node(s) had volume node affinity conflict` / multi-attach errors. RWO + multiple replicas is
almost always a modelling error — use a `StatefulSet` with `volumeClaimTemplates` (one volume per
replica) or move to RWX.

```
Multi-Attach error for volume "pvc-8f2a…"
Volume is already exclusively attached to one node and can't be attached to another
```

**Gotcha:** This error is also the *normal* transient state during a rolling update of an RWO
StatefulSet across nodes — the new pod cannot attach until the old pod's volume is detached.
With `RollingUpdate` and slow detach, it can persist for the full force-detach timeout. The
`recreate`-style ordering of StatefulSets (terminate fully, then create) is what keeps this safe.

---

## Snapshots and Clones

Snapshots require the **snapshot CRDs + snapshot-controller** installed separately — they are
*not* built into Kubernetes, even though the API group looks core-ish.

```yaml
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshotClass
metadata:
  name: ebs-snapclass
driver: ebs.csi.aws.com
deletionPolicy: Retain                   # Retain | Delete
---
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshot
metadata:
  name: postgres-data-2026-11-29
spec:
  volumeSnapshotClassName: ebs-snapclass
  source:
    persistentVolumeClaimName: data-postgres-0
```

**Object model, three layers:**

- **`VolumeSnapshot`** — namespaced, user-facing. Analogous to a PVC.
- **`VolumeSnapshotContent`** — cluster-scoped, represents the actual backend snapshot.
  Analogous to a PV.
- **`VolumeSnapshotClass`** — how to create it. Analogous to a StorageClass.

**Restore = create a PVC with a `dataSource`:**

```yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: data-postgres-restored
spec:
  storageClassName: gp3-retain-wffc
  dataSource:
    name: postgres-data-2026-11-29
    kind: VolumeSnapshot
    apiGroup: snapshot.storage.k8s.io
  accessModes: [ReadWriteOnce]
  resources:
    requests:
      storage: 100Gi          # must be >= the snapshot's source size
```

**Clone = `dataSource` pointing at a live PVC instead** (`kind: PersistentVolumeClaim`). Requires
`CLONE_VOLUME` controller capability, and source + target must share a StorageClass and namespace.

> **Key insight:** A CSI snapshot is **crash-consistent, not application-consistent**. It
> captures the block device exactly as it is, mid-write. For a database this is equivalent to
> pulling the power cord — recoverable via WAL replay in Postgres/MySQL, but *not* a substitute
> for a logical dump. Application consistency requires quiescing the application (`fsfreeze`,
> `FLUSH TABLES WITH READ LOCK` held open) or its own backup protocol (`pg_backup_start` and
> `pg_backup_stop` in one session) - see the Velero backup-hook pattern in `kubernetes-backup-and-dr-velero.deep-dive.md` and
> `12-databases-storage/deep-dives/backup-restore-strategies.deep-dive.md`.

**Gotcha:** `deletionPolicy: Delete` on a `VolumeSnapshotClass` means deleting the namespaced
`VolumeSnapshot` deletes the actual cloud snapshot. Deleting the whole namespace therefore
destroys your backups. Use `Retain` for anything you'd call a backup.

---

## Volume Expansion

Expansion is a **two-phase operation**, and only phase one is automatic.

| Phase | Actor | RPC | What happens |
|---|---|---|---|
| 1. Controller expansion | `external-resizer` | `ControllerExpandVolume` | Backend grows the block device (EBS `ModifyVolume`) |
| 2. Node expansion | kubelet | `NodeExpandVolume` | `resize2fs` / `xfs_growfs` grows the filesystem to fill the device |

```bash
kubectl patch pvc data-postgres-0 -p '{"spec":{"resources":{"requests":{"storage":"200Gi"}}}}'

kubectl get pvc data-postgres-0 -o jsonpath='{.status.conditions}' | jq
# [{"type":"FileSystemResizePending",
#   "status":"True",
#   "message":"Waiting for user to (re-)start a pod to finish file system resize of volume on node."}]
```

- **Online expansion** — supported when the driver sets `ExpandVolume` *node* capability and the
  filesystem supports online growth (ext4 and xfs both do). No pod restart needed; kubelet runs
  `NodeExpandVolume` against the live mount.
- **Offline expansion** — if the driver lacks online node expansion, the PVC sits in
  `FileSystemResizePending` until the pod is deleted and recreated. This is the condition above.
- **Shrinking is never supported.** The API server rejects a decrease outright.

**Gotcha — the cloud cooldown:** AWS EBS enforces a **6-hour minimum between volume
modifications**. A failed expansion (e.g. you requested a size exceeding the gp3 max) leaves the
PVC in a retry loop that cannot succeed for six hours, with `external-resizer` logging
`VolumeModificationRateExceeded`. There is no Kubernetes-side fix; you wait.

---

## Ephemeral Volumes

Two distinct mechanisms, frequently confused:

| | **CSI ephemeral inline** | **Generic ephemeral volume** |
|---|---|---|
| API | `spec.volumes[].csi` | `spec.volumes[].ephemeral.volumeClaimTemplate` |
| Since | 1.15 (GA 1.25) | 1.21 (GA 1.23) |
| Creates a PVC? | **No** | **Yes** — named `<pod>-<volumeName>`, owned by the pod |
| Driver must declare | `volumeLifecycleModes: [Ephemeral]` | Nothing special — any provisioner works |
| Lifecycle RPCs | **`NodePublishVolume` only** (no provision, no attach, no stage) | Full normal lifecycle |
| Use case | Secrets-store CSI, config injection, scratch from a local driver | Per-pod scratch disk that needs real provisioning |

```yaml
# Generic ephemeral: a real, provisioned 50Gi scratch disk, deleted with the pod
volumes:
  - name: scratch
    ephemeral:
      volumeClaimTemplate:
        spec:
          accessModes: [ReadWriteOnce]
          storageClassName: gp3-retain-wffc
          resources: { requests: { storage: 50Gi } }
```

```yaml
# CSI inline: secrets-store driver, no PVC/PV objects at all
volumes:
  - name: secrets
    csi:
      driver: secrets-store.csi.k8s.io
      readOnly: true
      volumeAttributes:
        secretProviderClass: app-vault-secrets
```

**Gotcha:** Generic ephemeral volumes are counted against the namespace's `ResourceQuota` for
`persistentvolumeclaims` and `requests.storage` — a Job that fans out to 500 parallel pods each
with a 50Gi ephemeral volume will silently stop scheduling at the quota boundary, surfacing as
`Pending` pods with a quota-exceeded event on the *PVC*, not the pod.

---

## Worked Example: `Pending` Forever Across an AZ Boundary

**Scenario.** A 3-AZ EKS cluster, `eu-west-1a/b/c`. The `analytics` team deploys a new
`StatefulSet` with a 500Gi `gp3` volume. The pod never starts.

### Step 1 — Observe

```bash
$ kubectl get pod analytics-0 -n analytics
NAME          READY   STATUS    RESTARTS   AGE
analytics-0   0/1     Pending   0          11m

$ kubectl describe pod analytics-0 -n analytics
...
Events:
  Type     Reason            Age                From               Message
  ----     ------            ----               ----               -------
  Warning  FailedScheduling  56s (x3 over 11m)  default-scheduler  0/9 nodes are available:
           3 node(s) had untolerated taint, 6 node(s) had volume node affinity conflict.
```

### Step 2 — Confirm the mismatch numerically

```bash
$ kubectl get pv $(kubectl get pvc data-analytics-0 -n analytics -o jsonpath='{.spec.volumeName}') \
    -o jsonpath='{.spec.nodeAffinity}' | jq
{
  "required": {
    "nodeSelectorTerms": [
      { "matchExpressions": [
          { "key": "topology.ebs.csi.aws.com/zone", "operator": "In", "values": ["eu-west-1a"] } ] }
    ]
  }
}

$ kubectl get nodes -L topology.kubernetes.io/zone
# 3 nodes in eu-west-1a (all tainted NoSchedule), 3 in eu-west-1b, 3 in eu-west-1c
```

**The volume is in `eu-west-1a`. The only usable nodes are in `eu-west-1b` and `eu-west-1c`.**

### Step 3 - Why can no node take the pod?

```bash
$ kubectl get sc gp3-default -o yaml | grep -E 'volumeBindingMode|provisioner'
provisioner: ebs.csi.aws.com
volumeBindingMode: Immediate            # ← root cause
```

Sequence of events, reconstructed:

| T | Event |
|---|---|
| T+0s | PVC `data-analytics-0` created by the StatefulSet controller |
| T+1s | `external-provisioner` sees an unbound PVC on an `Immediate` class — **does not wait for a pod** |
| T+1s | Calls `CreateVolume` with no topology preference; the driver picks `eu-west-1a` (first zone in its `NodeGetInfo` topology cache) |
| T+4s | PV created with `nodeAffinity` hard-pinned to `eu-west-1a`; PVC → `Bound` |
| T+5s | Pod created. The scheduler must honour the PV's `nodeAffinity` - a hard filter |
| T+5s | ...but `eu-west-1a` has no schedulable nodes (an earlier ASG scale-in plus a `NoSchedule` taint from a node-problem-detector) |
| T+6s | `VolumeBinding` rejects every node in 1b and 1c, `TaintToleration` rejects the 1a nodes. There is no fallback that ignores PV affinity |
| T+10s | The pod stays `Pending`; the scheduler retries until a usable 1a node appears |

> **Key insight:** With `Immediate` binding, the volume's zone is chosen **before the scheduler
> has any say**, and is then an immovable constraint. If that zone has no capacity, the pod cannot
> be scheduled - and it looks like a capacity problem on a cluster with plenty of free nodes
> elsewhere.

### Step 4 — The fix

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: gp3-wffc
provisioner: ebs.csi.aws.com
parameters:
  type: gp3
  encrypted: "true"
reclaimPolicy: Delete
allowVolumeExpansion: true
volumeBindingMode: WaitForFirstConsumer   # ← the fix
```

Remediation sequence (the existing PV cannot be moved between zones — it must be recreated):

```bash
# 1. New StorageClass, and make it the default
kubectl apply -f gp3-wffc.yaml
kubectl annotate sc gp3-default storageclass.kubernetes.io/is-default-class=false --overwrite
kubectl annotate sc gp3-wffc   storageclass.kubernetes.io/is-default-class=true  --overwrite

# 2. Snapshot the orphaned volume first if it holds data (it does not here — pod never started)
# 3. Delete the StatefulSet (keep nothing), its PVC, and let it recreate against the new class
kubectl delete statefulset analytics -n analytics --cascade=orphan
kubectl delete pod analytics-0 -n analytics
kubectl delete pvc data-analytics-0 -n analytics
# 4. Patch the StatefulSet's volumeClaimTemplate storageClassName and re-apply
kubectl apply -f analytics-statefulset.yaml
```

### Step 5 — Verify

```bash
$ kubectl get pvc data-analytics-0 -n analytics
NAME               STATUS    VOLUME   CAPACITY   STORAGECLASS   AGE
data-analytics-0   Pending                       gp3-wffc       3s
# Reason: WaitForFirstConsumer  ← correct, this is the desired intermediate state

$ kubectl get pvc data-analytics-0 -n analytics -w
data-analytics-0   Pending   ...
data-analytics-0   Bound     pvc-aa71… 500Gi RWO gp3-wffc   18s

$ kubectl get pv pvc-aa71… -o jsonpath='{.spec.nodeAffinity.required.nodeSelectorTerms[0].matchExpressions[0].values}'
["eu-west-1c"]      # ← provisioned in the zone the scheduler actually chose
```

**Generalisable lesson:**

- `Immediate` is the **default** `volumeBindingMode`, and it is the wrong default for any
  zonal block storage in a multi-AZ cluster. Audit every StorageClass for it.
- The symptom (`Pending`, `volume node affinity conflict`) points at scheduling; the root cause is a
  **scheduling-order inversion** in volume provisioning. The diagnostic that collapses it immediately is comparing
  `PV.spec.nodeAffinity` against the node's `topology.kubernetes.io/zone` label.
- `allowedTopologies` on the StorageClass is a *complement*, not a substitute — it narrows which
  zones may be used but still does not couple the choice to the scheduler's decision.

**Gotcha:** Converting a StorageClass to WFFC does **not** retroactively fix existing bound PVs.
They keep their hard zone affinity forever. Migration requires snapshot → restore into a new PVC,
or application-level replication to a new replica set. Plan for this before flipping a cluster's
default class.
