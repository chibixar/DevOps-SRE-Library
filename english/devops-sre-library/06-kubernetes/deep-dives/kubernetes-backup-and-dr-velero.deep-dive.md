# Deep Dive: Kubernetes Backup and Disaster Recovery with Velero

> **Scope:** what in a cluster is actually at risk, etcd snapshot/restore mechanics, Velero
> architecture and its two volume-backup paths, and realistic cluster RTO. For database-level
> backup theory (PITR, WAL, consistency models) see
> `12-databases-storage/deep-dives/backup-restore-strategies.deep-dive.md`. For Git as the
> source of truth see `08-gitops-delivery`. For CSI snapshot internals see
> `kubernetes-storage-csi-internals.deep-dive.md`.

---

## What Actually Needs Backing Up

A cluster contains four categories of state with completely different recovery properties.

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ 1. DECLARED DESIRED STATE          Deployments, Services, ConfigMaps, CRs     │
│    Source of truth: Git            → REPRODUCIBLE. `git` + `argocd sync`      │
│    Backup value: LOW                                                          │
├──────────────────────────────────────────────────────────────────────────────┤
│ 2. CONTROLLER-GENERATED STATE      ReplicaSets, EndpointSlices, Events,       │
│                                    .status subresources, Leases               │
│    Source of truth: controllers    → REGENERATED automatically                │
│    Backup value: NONE (actively harmful to restore)                           │
├──────────────────────────────────────────────────────────────────────────────┤
│ 3. IMPERATIVE / NON-DECLARED STATE Secrets created by operators (TLS from     │
│                                    cert-manager, DB creds from an operator),  │
│                                    manually-patched objects, PVC↔PV bindings, │
│                                    SA tokens, bootstrap configmaps            │
│    Source of truth: NOWHERE ELSE   → MUST BE BACKED UP                        │
│    Backup value: HIGH — and routinely overlooked                              │
├──────────────────────────────────────────────────────────────────────────────┤
│ 4. PERSISTENT VOLUME DATA          Database files, object stores, queues,     │
│                                    uploaded files, Prometheus TSDB            │
│    Source of truth: the disk       → IRREPLACEABLE                            │
│    Backup value: CRITICAL                                                     │
└──────────────────────────────────────────────────────────────────────────────┘
```

| Category | Lost if the cluster dies? | Recovery mechanism | Realistic RTO |
|---|---|---|---|
| 1 — declared | No | `terraform apply` + GitOps reconcile | 30–90 min |
| 2 — generated | Irrelevant | Controllers rebuild it | seconds |
| 3 — imperative | **Yes** | Velero, or re-issue via the operator | minutes–hours, or a re-bootstrap |
| 4 — PV data | **Yes** | Velero + CSI snapshots, or native DB backup | minutes–hours |

> **Key insight:** With mature GitOps, **an etcd backup is close to worthless for application
> recovery and still essential for cluster recovery.** The objects in etcd are regenerable from
> Git; what is *not* in Git is the thing you need — operator-issued Secrets, PV↔PVC bindings,
> and the data on the volumes. Teams that run GitOps and also run nightly etcd snapshots
> frequently have an untested restore path for exactly the state that matters.

**The honest decision table:**

| Scenario | Correct recovery path |
|---|---|
| Someone deleted a Deployment | `git revert` + sync. No backup involved. |
| Someone deleted a namespace with PVCs | **Velero namespace restore** (objects + volume data) |
| A bad CRD upgrade corrupted custom resources | **Velero selective restore** of that CRD's objects |
| etcd quorum lost, data directory corrupt | **etcd snapshot restore** |
| Entire cluster/region gone | **Rebuild from IaC + GitOps, then Velero-restore PV data** |
| A database table was dropped at 14:03 | **Database PITR** (not Velero — see `12-databases-storage`) |

**Gotcha:** Backing up and restoring category 2 is actively harmful. Restoring stale
`EndpointSlice` objects, old `ReplicaSet`s, or `.status` fields confuses controllers and can
cause traffic to be sent to pods that no longer exist. Velero excludes most of these by
default (`events`, `nodes`, `endpoints` via `--exclude-resources` defaults and the
`velero.io/exclude-from-backup` label) — do not override that without reason.

---

## etcd Snapshot and Restore

### Taking a snapshot

```bash
ETCDCTL_API=3 etcdctl \
  --endpoints=https://127.0.0.1:2379 \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt \
  --key=/etc/kubernetes/pki/etcd/server.key \
  snapshot save /backup/etcd-$(date -u +%Y%m%dT%H%M%SZ).db
```

```
{"level":"info","msg":"created temporary db file","path":"/backup/etcd-20261129T021500Z.db.part"}
{"level":"info","msg":"fetching snapshot","endpoint":"https://127.0.0.1:2379"}
{"level":"info","msg":"fetched snapshot","took":"4.112s","size":"812 MB"}
Snapshot saved at /backup/etcd-20261129T021500Z.db
```

```bash
# Verify it is readable and note the revision — a snapshot you cannot read is not a backup
$ etcdutl snapshot status /backup/etcd-20261129T021500Z.db --write-out=table
+----------+-----------+------------+------------+
|   HASH   | REVISION  | TOTAL KEYS | TOTAL SIZE |
+----------+-----------+------------+------------+
| c7bd3a19 |  48213776 |     118442 |     812 MB |
+----------+-----------+------------+------------+
```

> **Key insight:** `snapshot save` is a **point-in-time consistent read of the whole keyspace**
> served by a single member. It does not require quorum coordination and does not pause writes.
> It is also **unencrypted on disk unless `EncryptionConfiguration` was in use** — the snapshot
> contains every Secret in the cluster in whatever form etcd stored it. Treat the snapshot file
> as a cluster-admin credential. See `kubernetes-security-hardening-cis.deep-dive.md`.

### Restore — the full, correct procedure

Restoring is **not** "put the file back". `snapshot restore` creates a brand-new data directory
with a **new cluster ID**; this procedure restores a single member first.

```bash
# ── 0. STOP EVERYTHING FIRST ─────────────────────────────────────────────────
# On EVERY control-plane node: stop apiserver so nothing writes during the restore.
sudo mv /etc/kubernetes/manifests/kube-apiserver.yaml /root/
sudo mv /etc/kubernetes/manifests/etcd.yaml           /root/
sudo crictl ps | grep -E 'etcd|apiserver'    # confirm gone

# ── 1. PRESERVE the corrupt data dir (forensics + a second chance) ───────────
sudo mv /var/lib/etcd /var/lib/etcd.broken-$(date -u +%s)

# ── 2. RESTORE to a NEW data directory, SINGLE MEMBER ────────────────────────
sudo etcdutl snapshot restore /backup/etcd-20261129T021500Z.db \
  --name            cp-1 \
  --initial-cluster cp-1=https://10.20.1.11:2380 \
  --initial-advertise-peer-urls https://10.20.1.11:2380 \
  --initial-cluster-token etcd-restored-20261129 \
  --data-dir /var/lib/etcd
```

```
2026-11-29T06:02:11Z  info  restoring snapshot  {"path": "/backup/etcd-20261129T021500Z.db",
  "wal-dir": "/var/lib/etcd/member/wal", "data-dir": "/var/lib/etcd",
  "snap-dir": "/var/lib/etcd/member/snap"}
2026-11-29T06:02:14Z  info  added member  {"cluster-id": "9f1c42b7e8aa1d30",
  "member-id": "8e9e05c52164694d", "added-peer-id": "8e9e05c52164694d"}
2026-11-29T06:02:14Z  info  restored snapshot
```

```bash
# ── 3. Point etcd's static pod at the restored dir, single-member cluster ────
sudo sed -i 's|--initial-cluster=.*|--initial-cluster=cp-1=https://10.20.1.11:2380|' /root/etcd.yaml
sudo sed -i 's|--initial-cluster-state=.*|--initial-cluster-state=new|'              /root/etcd.yaml
sudo sed -i 's|--initial-cluster-token=.*|--initial-cluster-token=etcd-restored-20261129|' /root/etcd.yaml
sudo mv /root/etcd.yaml /etc/kubernetes/manifests/

# ── 4. Verify the single member is healthy BEFORE adding anyone back ─────────
sudo ETCDCTL_API=3 etcdctl --endpoints=https://10.20.1.11:2379 \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt \
  --key=/etc/kubernetes/pki/etcd/server.key \
  endpoint status --write-out=table
# +---------------------------+------------------+---------+---------+-----------+
# |         ENDPOINT          |        ID        | VERSION | DB SIZE | IS LEADER |
# +---------------------------+------------------+---------+---------+-----------+
# | https://10.20.1.11:2379   | 8e9e05c52164694d | 3.5.16  |  812 MB |      true |
# +---------------------------+------------------+---------+---------+-----------+

# ── 5. Bring the apiserver back, confirm the cluster reads ───────────────────
sudo mv /root/kube-apiserver.yaml /etc/kubernetes/manifests/
kubectl get nodes

# ── 6. ONLY NOW scale back to 3 members, one at a time ───────────────────────
# On cp-1: declare the new member BEFORE starting it
sudo etcdctl member add cp-2 --peer-urls=https://10.20.1.12:2380
# → prints ETCD_INITIAL_CLUSTER / ETCD_INITIAL_CLUSTER_STATE=existing

# On cp-2: wipe the old data dir, set --initial-cluster-state=existing, start etcd
sudo rm -rf /var/lib/etcd && sudo mv /root/etcd.yaml /etc/kubernetes/manifests/
# wait for cp-2 to report healthy, THEN repeat for cp-3
```

### The caveats that cause failed restores

| Caveat | What goes wrong | Correct handling |
|---|---|---|
| **New cluster ID** | Surviving members reject the restored member: `cluster ID mismatch` | Every member must be rebuilt from the same restore, with a wiped data dir |
| **Inconsistent multi-member restore** (different snapshots, `--initial-cluster` or token) | Members fail to form one cluster, or their data differs | Restore every member from the **same** snapshot with identical `--initial-cluster` and token (own `--name` and peer URL each), or restore one and `member add` the rest |
| **Not stopping the apiserver first** | Writes land in the old etcd during restore and are lost; clients see flapping state | Remove the static pod manifests first, confirm with `crictl ps` |
| **Not wiping `/var/lib/etcd` on the other members** | They rejoin with stale WAL and the old cluster ID | `rm -rf` the data dir on every non-restored member |
| **`--data-dir` already exists** | `etcdutl` refuses: `data-dir "…" exists` | Move the old one aside; never restore over it |
| **Snapshot older than the current CA / certs rotated since** | Restored objects reference SA tokens signed by a key that no longer exists | Back up `/etc/kubernetes/pki` alongside every etcd snapshot |
| **In-flight changes since the snapshot** | Pods running in the cluster are not in the restored etcd; kubelet reports them as orphans and the controllers delete them | Expect a reconciliation storm; drain workloads if the delta is large |

**Gotcha:** The snapshot is useless without `/etc/kubernetes/pki/`. The service-account signing
key (`sa.key`) signs every ServiceAccount token; the etcd and apiserver CAs sign every component
certificate. Restore etcd with a *different* `sa.key` and **every pod in the cluster**
immediately fails token validation. Back up the PKI directory in the same job, to the same
bucket, with the same retention.

```bash
tar czf /backup/pki-$(date -u +%Y%m%dT%H%M%SZ).tgz -C /etc/kubernetes pki
```

**Managed control planes (EKS/GKE/AKS) do not expose etcd at all.** You cannot snapshot it, and
you cannot restore it. On those platforms, **Velero is not an optimisation — it is the only
cluster-object backup that exists.**

---

## Velero Architecture

```
┌───────────────────────── Kubernetes cluster ──────────────────────────────┐
│                                                                           │
│  ┌──────────────────────────────────────────────────┐                     │
│  │ velero Deployment (ns: velero)                   │                     │
│  │  ├── backup-controller      watches Backup CRs   │                     │
│  │  ├── restore-controller     watches Restore CRs  │                     │
│  │  ├── schedule-controller    cron → Backup CRs    │                     │
│  │  ├── gc-controller          enforces TTL         │                     │
│  │  └── backup-repo-controller kopia repositories   │                     │
│  └────────┬─────────────────────────────────┬───────┘                     │
│           │ discovers + reads ALL API objs  │                             │
│           │ (dynamic client, discovery API) │                             │
│           ▼                                 │                             │
│   kube-apiserver                            │                             │
│           ▲                                 │                             │
│           │ CSI VolumeSnapshot CRs          │                             │
│  ┌────────┴──────────┐                      │                             │
│  │ snapshot-controller│                     │                             │
│  │ + CSI driver       │                     │                             │
│  └───────────────────┘                      │                             │
│                                             │                             │
│  ┌──────────────────────────────────────────▼───────┐                     │
│  │ node-agent DaemonSet (was: restic DaemonSet)     │                     │
│  │  hostPath /var/lib/kubelet/pods                  │                     │
│  │  kopia → file-level upload (restic removed 1.19) │                     │
│  └──────────────────────────────────────────────────┘                     │
└───────────────────────────────────────────┬───────────────────────────────┘
                                            │
   ┌────────────────────────────────────────▼────────────────────────────────┐
   │ BackupStorageLocation   s3://backups/velero/                            │
   │   backups/<name>/                                                       │
   │     velero-backup.json          metadata                                │
   │     <name>.tar.gz               ALL API objects, gzipped JSON tree      │
   │     <name>-logs.gz              backup log                              │
   │     <name>-volumesnapshots.json.gz   CSI snapshot handles               │
   │     <name>-podvolumebackups.json.gz  kopia references                   │
   │   kopia/<ns>/                   content-addressed file-level data       │
   ├─────────────────────────────────────────────────────────────────────────┤
   │ VolumeSnapshotLocation  (cloud-native snapshots live in the CLOUD,      │
   │                          not in the bucket — region-bound!)             │
   └─────────────────────────────────────────────────────────────────────────┘
```

| CRD | Purpose |
|---|---|
| `Backup` | One backup operation + its status |
| `Restore` | One restore operation |
| `Schedule` | Cron spec that creates `Backup` objects |
| `BackupStorageLocation` (BSL) | Where object metadata and kopia data go |
| `VolumeSnapshotLocation` (VSL) | Where cloud volume snapshots go |
| `PodVolumeBackup` / `PodVolumeRestore` | Per-volume file-level work items for the node-agent |
| `DataUpload` / `DataDownload` | Snapshot Data Movement work items (v1.12+) |
| `BackupRepository` | A kopia repository, one per namespace+BSL |
| `DeleteBackupRequest` | Asynchronous deletion incl. remote objects |

---

## The Two Volume-Backup Paths

This is the most important Velero decision, and teams get it wrong routinely.

| | **CSI / cloud snapshot** | **File-system backup (FSB)** — kopia |
|---|---|---|
| Mechanism | `VolumeSnapshot` CR → CSI driver → cloud snapshot API | node-agent reads the mounted filesystem under `/var/lib/kubelet/pods` and uploads files |
| Speed | **Seconds** (copy-on-write at the storage layer) | Minutes–hours (proportional to data size, first time) |
| Incremental | Yes, at the storage layer | **Yes**, content-addressed dedup across backups |
| Where data lands | **The cloud provider's snapshot store, in that region** | **Your object bucket** — the BSL |
| Cross-region restore | Requires an explicit snapshot copy step | **Native** — just point at the bucket |
| Cross-cloud / cross-provider restore | **Impossible** | **Yes** |
| Works with `emptyDir` / NFS / local PV (`hostPath` is not supported) | No | **Yes** |
| Requires a CSI driver with snapshot support | **Yes** | No |
| Application consistency | Crash-consistent only (needs hooks) | Crash-consistent only (needs hooks) |
| Performance impact on the workload | Negligible | **Significant** — reads every file, saturates node I/O |
| Enabled by | `--features=EnableCSI` + a `VolumeSnapshotClass` labelled `velero.io/csi-volumesnapshot-class: "true"` | `--use-node-agent`, plus per-volume opt-in/out annotations |

**Snapshot Data Movement (v1.12+)** is the third option and increasingly the right default: take
a **CSI snapshot**, then have the node-agent mount that snapshot and upload its contents to the
BSL via kopia. You get snapshot speed *and* bucket portability.

```yaml
# Enabled per-backup
spec:
  snapshotMoveData: true
  datamover: velero
```

| Path | Speed | Portable | Workload impact |
|---|---|---|---|
| CSI snapshot only | ★★★ | ✗ | ★★★ |
| FSB (kopia) | ★ | ★★★ | ★ |
| **Snapshot Data Movement** | ★★ | ★★★ | ★★★ |

### Opting volumes in/out of FSB

```yaml
# Default is opt-IN: FSB backs up only the volumes named in this annotation.
# (hostPath volumes are not supported in either mode.)
metadata:
  annotations:
    backup.velero.io/backup-volumes: data,wal
---
# Opt-OUT mode (--default-volumes-to-fs-backup): all pod volumes; exclude some explicitly.
metadata:
  annotations:
    backup.velero.io/backup-volumes-excludes: cache,tmp
```

**Gotcha:** `emptyDir` volumes **are** backed up by FSB in opt-out mode. A pod with
a 40 GiB `emptyDir` scratch directory silently adds 40 GiB to every backup, slows the node to a
crawl during the window, and restores garbage. Audit `backup-volumes-excludes` on anything with
scratch space, and check `velero backup describe --details` for volume sizes.

---

## Backup Hooks — Making Backups Application-Consistent

A volume snapshot captures the disk mid-write. For a database that means WAL replay on restore;
a file-by-file copy of a live data directory can be unusable. Hooks run commands **inside a
container** around the volume backup - each hook is a separate exec.

```yaml
metadata:
  annotations:
    # ── PRE: runs BEFORE the snapshot/upload for this pod's volumes ──
    pre.hook.backup.velero.io/container: postgres
    pre.hook.backup.velero.io/command: >-
      ["/bin/bash","-c","psql -U postgres -c CHECKPOINT"]
    pre.hook.backup.velero.io/timeout: 3m
    pre.hook.backup.velero.io/on-error: Fail        # Fail | Continue

    # No pg_backup_start/stop here: that backup session must stay on one connection,
    # and it is aborted as soon as the hook's psql exits.
    # An atomic snapshot of a single volume holding data + WAL is recoverable without it;
    # CHECKPOINT only shortens WAL replay. For multi-volume or file-system copies use
    # a database-native backup (pg_basebackup, WAL archiving, or an operator).
```

Hooks can also be declared **on the Backup object**, selecting pods by label — preferable,
because it keeps backup concerns out of application manifests:

```yaml
apiVersion: velero.io/v1
kind: Backup
spec:
  hooks:
    resources:
      - name: pg-checkpoint
        includedNamespaces: [payments]
        labelSelector:
          matchLabels: { app: postgres, role: primary }
        pre:
          - exec:
              container: postgres
              command: ["/bin/bash","-c","psql -U postgres -c CHECKPOINT"]
              timeout: 3m
              onError: Fail
        # No post hook needed: CHECKPOINT leaves nothing to undo.
        # Post hooks suit reversible steps, such as fsfreeze --unfreeze after
        # a pre hook froze the filesystem, or removing a dump file that a
        # pre hook wrote to the volume. Each exec is a new process.
```

| Hook phase | When | `on-error: Fail` effect |
|---|---|---|
| `pre.hook.backup` | Before this pod's volumes are snapshotted/uploaded | The **whole backup** is marked `PartiallyFailed` and this pod's volumes are skipped |
| `post.hook.backup` | After, unconditionally | Backup marked `PartiallyFailed`; snapshot still exists |
| `post.hook.restore` (`InitRestoreHook` / exec) | After the pod is running post-restore | Restore marked `PartiallyFailed` |

> **Key insight:** A `pre` hook with `on-error: Fail` is the only configuration that gives you a
> *safe* failure mode. With `Continue`, a failed `pg_dump` pre hook produces a backup that looks
> **green in every dashboard** and lacks the consistent copy. Backups that lie about their own
> consistency are worse than no backups, because they displace a real recovery plan.

**Gotcha:** The `exec` hook runs via the pod `exec` subresource, which requires a shell and the
client binary **inside the container**. Distroless images have neither — the hook fails with
`exec: "psql": executable file not found in $PATH`. Either ship a sidecar with the tooling, or
use the database operator's own backup mechanism and let Velero back up only the operator's
metadata.

---

## Schedules, TTL and Retention

```yaml
apiVersion: velero.io/v1
kind: Schedule
metadata:
  name: daily-full
  namespace: velero
spec:
  schedule: "CRON_TZ=Asia/Manila 0 2 * * *"   # time zone goes inside the cron string
  # ScheduleSpec has no time zone field; without CRON_TZ the server's time zone applies
  useOwnerReferencesInBackup: false     # true → deleting the Schedule deletes its Backups
  template:
    ttl: 720h0m0s                       # 30 days — the ONLY retention control Velero has
    includedNamespaces: ["*"]
    excludedNamespaces: [kube-system, velero, kube-node-lease]
    excludedResources:
      - events
      - events.events.k8s.io
      - nodes
      - pods.metrics.k8s.io
    snapshotVolumes: true
    snapshotMoveData: true
    defaultVolumesToFsBackup: false
    storageLocation: s3-primary
    volumeSnapshotLocations: [aws-eu-west-1]
    hooks:
      resources: [ ... ]
```

| Field | Effect |
|---|---|
| `ttl` | After this, the gc-controller deletes the Backup CR **and** its remote data |
| `includedNamespaces: ["*"]` | All namespaces, including ones created later |
| `excludedResources` | Removes noise and category-2 state |
| `includeClusterResources` | `null` = include only if backing up all namespaces; `true`/`false` to force |
| `orLabelSelectors` | Multiple selectors OR-ed (v1.10+) |
| `snapshotVolumes: false` | Objects only — fast, useful for a pre-change safety backup |

**Velero has no GFS retention.** There is only a flat TTL per backup. Grandfather-father-son
requires multiple Schedules:

```yaml
# Three schedules, three TTLs
daily-full    "0 2 * * *"      ttl: 168h    # 7 days
weekly-full   "0 3 * * 0"      ttl: 1440h   # 60 days
monthly-full  "0 4 1 * *"      ttl: 8760h   # 365 days
```

**Gotcha:** `kubectl delete backup` removes only the `Backup` CR; the data stays in object
storage and the sync controller re-creates the CR. `velero backup delete` (a
`DeleteBackupRequest`) is what removes the **remote data**. Deleting the whole `velero`
namespace, or restoring from an old etcd snapshot, does not delete remote data either: backup
sync (every `--backup-sync-period`, default 1m) re-discovers it. Set an
**object-lock / immutability policy on the bucket** so a compromised cluster cannot delete its
own backups.

---

## Restore Semantics

```bash
velero restore create prod-ns-restore \
  --from-backup daily-full-20261129020013 \
  --include-namespaces payments \
  --namespace-mappings payments:payments-dr \
  --existing-resource-policy update \
  --wait
```

| Flag / field | Behaviour |
|---|---|
| `--namespace-mappings old:new` | Restore into a **different namespace**. Rewrites `metadata.namespace` on every object |
| `--existing-resource-policy` | `none` (default — skip existing objects) or `update` (patch them) |
| `--include-resources` / `--exclude-resources` | Selective restore by kind |
| `--selector` | Label-based subset |
| `--restore-volumes=false` | Objects only; PVCs bind to nothing |
| `--status-include-resources` | Restore `.status` for specific kinds (rare; usually wrong) |

**What Velero always rewrites or drops on restore:**

- `metadata.uid`, `resourceVersion`, `selfLink`, `creationTimestamp` — stripped.
- `spec.clusterIP` on Services — **cleared** (a new one is allocated), unless headless.
- `spec.nodeName` on Pods — cleared.
- `PersistentVolume.spec.claimRef.uid` — rewritten to match the new PVC.
- NodePorts — preserved by default; `--preserve-nodeports=false` to reallocate.

### Restore ordering

Velero restores in a **fixed priority order** so dependencies exist before their dependents:

```
CustomResourceDefinition → Namespace → StorageClass → VolumeSnapshotClass
  → VolumeSnapshotContent → VolumeSnapshot → PersistentVolume → PersistentVolumeClaim
  → ServiceAccount → Secret → ConfigMap → LimitRange → Pod
  → ReplicaSet → Clusters/ClusterResourceSet → …everything else alphabetically
```

**Gotcha:** `--namespace-mappings` rewrites `metadata.namespace` but **does not rewrite
references inside object bodies**. A ConfigMap containing
`host: postgres.payments.svc.cluster.local`, an Ingress host, an ArgoCD `destination.namespace`,
or a ServiceAccount annotation with an IAM role ARN scoped to the old namespace — all survive
unchanged and all break. Namespace remapping is a *mechanical* rename, not a semantic one;
budget time to grep the restored manifests for the old namespace name.

---

## Cluster Migration with Velero

Velero's object-level model makes cross-cluster migration a first-class use case — with
constraints.

```bash
# On the SOURCE cluster
velero backup create migrate-2026q4 \
  --include-namespaces payments,shop,data \
  --snapshot-move-data \
  --wait

# On the TARGET cluster: install Velero pointing at the SAME bucket, READ-ONLY first
velero install \
  --provider aws --plugins velero/velero-plugin-for-aws:v1.15.0 \
  --bucket prod-velero-backups --backup-location-config region=eu-west-1 \
  --use-node-agent --features=EnableCSI
velero backup-location set default --access-mode=ReadOnly   # never let the new cluster GC the source's backups

velero backup get          # the sync controller discovers migrate-2026q4 within ~1 min
velero restore create --from-backup migrate-2026q4 --wait
```

| Requirement | Why |
|---|---|
| Target has the **same CRDs installed** (or they are in the backup) | Custom resources are undecodable otherwise |
| Target Kubernetes version within **one minor** of source | API versions must still be served |
| `--snapshot-move-data` or FSB if crossing region/cloud | Cloud snapshots are region- and provider-bound |
| StorageClass names match, or a **restore item action** remaps them | PVCs reference a class by name |
| BSL on the target set to `ReadOnly` | Prevents the new cluster's gc-controller from deleting the source's backups |

**Gotcha:** Restoring into a cluster with a **different default StorageClass** silently
reprovisions volumes on different storage — a gp3 workload landing on `standard` HDD, or an
RWX workload landing on an RWO class and never scheduling. Use a `ConfigMap` with the
`velero.io/change-storage-class` plugin label to remap explicitly:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: change-storage-class-config
  namespace: velero
  labels:
    velero.io/plugin-config: ""
    velero.io/change-storage-class: RestoreItemAction
data:
  gp2: gp3-wffc            # old class name → new class name
  premium-rwo: ssd-csi
```

---

## Cluster DR: Realistic RTO and the Rebuild-vs-Restore Argument

### What a full cluster rebuild actually costs

| Phase | Mechanism | Realistic duration |
|---|---|---|
| Provision VPC/subnets/IAM/control plane | Terraform/Terragrunt (`04-terraform-terragrunt`) | 15–25 min (EKS control plane alone ~10 min) |
| Node groups reach Ready | ASG/Karpenter + bootstrap | 5–10 min |
| Platform add-ons (CNI, CSI, cert-manager, ingress, mesh, ArgoCD) | GitOps bootstrap | 10–20 min |
| Application objects reconciled | ArgoCD/Flux sync of the app-of-apps | 10–30 min |
| **Non-declared Secrets re-issued** | cert-manager, ESO, operator bootstrap | 5–30 min (or blocked — see below) |
| **PV data restored** | Velero / DB-native restore | **minutes to many hours** — proportional to data |
| DNS cutover + warm-up | Route53/traffic manager + cache fill | 5–30 min |
| **Total RTO (stateless)** | | **45–90 minutes** |
| **Total RTO (stateful, 2 TB)** | | **4–12 hours**, dominated entirely by data |

> **Key insight — "cattle, not pets", applied honestly:** for **stateless** workloads,
> rebuilding from IaC + Git is *faster, safer and better tested* than restoring a cluster. The
> rebuild path is exercised every time you create a dev cluster; the restore path is exercised
> only during the incident. For **stateful** workloads, the argument inverts completely: the
> bottleneck is bytes on disk, and no amount of declarative tooling makes 2 TB move faster.
> **Split your DR plan along that line**, not along cluster boundaries.

### Where rebuild-from-Git quietly fails

| Gap | Symptom during DR | Mitigation |
|---|---|---|
| Secrets exist only in-cluster | Apps CrashLoop on missing credentials; nothing in Git to restore | **External Secrets Operator** / Vault / SOPS-in-Git, so Secrets are declarative too |
| cert-manager must re-issue 400 certs | ACME **rate limit**: 50 certificates per registered domain per week | Velero-restore the cert Secrets; or use a wildcard; or a private CA |
| Operator-bootstrapped state (DB users, replication slots) | Operator reconciles into an empty DB and fails | Document the bootstrap order; keep operator-level backups |
| PVC↔PV bindings | Restored PVCs bind to freshly-provisioned empty volumes | Velero restores PV + claimRef together; never restore PVCs alone |
| Cluster-scoped objects not in Git (manually-created CRDs, webhook configs) | Admission webhooks missing → policy silently not enforced | `velero backup --include-cluster-resources=true` as a safety net |
| Image registry in the same failed region | Nothing can pull | Cross-region registry replication |

**Gotcha:** The ACME rate limit is the single most common DR surprise. A cluster with 400
cert-manager-managed certificates that tries to re-issue them all during a rebuild gets 50 and
then hard-fails for a week. Either back up the `kubernetes.io/tls` Secrets with Velero (they
restore instantly and remain valid), or run a private CA. Discover this during a game day, not
during an outage.

---

## Worked Example: Namespace Restore into a Different Cluster, with a DB Hook

**Scenario.** The `payments` namespace in `prod-eu` must be recovered into `dr-eu-west-2` for a
quarterly DR exercise: 1 Postgres StatefulSet (180 GiB PVC), 1 API Deployment, Secrets issued by
cert-manager and External Secrets, and a ConfigMap-driven migration job.

### Step 0 — Preconditions

```bash
# Source cluster: CSI snapshot class must be labelled for Velero to find it
$ kubectl get volumesnapshotclass -o custom-columns='NAME:.metadata.name,DRIVER:.driver,LABEL:.metadata.labels'
NAME            DRIVER             LABEL
ebs-snapclass   ebs.csi.aws.com    map[velero.io/csi-volumesnapshot-class:true]

$ velero version
Client: v1.19.0
Server: v1.19.0

$ kubectl -n velero get bsl,vsl
NAME                                  PHASE       LAST VALIDATED   AGE
backupstoragelocation/s3-primary      Available   38s              412d
NAME                                              AGE
volumesnapshotlocation/aws-eu-west-1              412d
```

### Step 1 - Backup with a pre-snapshot checkpoint hook

```yaml
# backup-payments.yaml
apiVersion: velero.io/v1
kind: Backup
metadata:
  name: payments-dr-20261129
  namespace: velero
spec:
  includedNamespaces: [payments]
  includeClusterResources: true          # CRDs, ClusterRoles the ns depends on
  excludedResources: [events, events.events.k8s.io]
  storageLocation: s3-primary
  volumeSnapshotLocations: [aws-eu-west-1]
  snapshotVolumes: true
  snapshotMoveData: true                 # CSI snapshot → kopia → bucket (cross-region capable)
  ttl: 168h0m0s
  hooks:
    resources:
      - name: pg-checkpoint
        includedNamespaces: [payments]
        labelSelector:
          matchLabels:
            app.kubernetes.io/name: postgres
            role: primary
        pre:
          - exec:
              container: postgres
              command:
                - /bin/bash
                - -c
                - |
                  set -euo pipefail
                  psql -U postgres -At -c "CHECKPOINT;"
                  echo "checkpoint done, redo LSN: $(psql -U postgres -At -c 'SELECT redo_lsn FROM pg_control_checkpoint()')"
              timeout: 5m
              onError: Fail              # an unhealthy database must fail the backup, not pass silently
```

```bash
$ kubectl apply -f backup-payments.yaml
$ velero backup describe payments-dr-20261129 --details
Name:         payments-dr-20261129
Phase:        Completed
Namespaces:   Included: payments
Started:      2026-11-29 02:00:13 +0800
Completed:    2026-11-29 02:07:41 +0800

Resource List:
  apps/v1/Deployment:          payments/payments-api
  apps/v1/StatefulSet:         payments/postgres
  v1/PersistentVolumeClaim:    payments/data-postgres-0
  v1/PersistentVolume:         pvc-3f91ad22-...
  v1/Secret:                   payments/pg-superuser, payments/payments-tls, payments/stripe-key
  v1/ConfigMap:                payments/migration-scripts, payments/kube-root-ca.crt
  v1/Service:                  payments/postgres-headless, payments/payments-api
  v1/ServiceAccount:           payments/payments-api
  batch/v1/Job:                payments/db-migrate-v41

Backup Volumes:
  CSI Snapshots:
    payments/data-postgres-0:
      Snapshot: snap-0d4f219a8c3b7e215
      Data Movement:
        Operation ID: du-9f21ac...
        Data Mover:   velero
        Uploader Type: kopia
        Snapshot Size: 180 GiB  (transferred: 41.2 GiB after dedup/compression)

HooksAttempted:  1
HooksFailed:     0
```

```bash
# Prove the hook actually ran — this is the verification step teams skip
$ velero backup logs payments-dr-20261129 | grep -iE 'hook|checkpoint'
time="..." level=info msg="running exec hook" hookName=pg-checkpoint hookPhase=pre pod=payments/postgres-0
time="..." level=info msg="stdout: checkpoint done, redo LSN: 7F/2A1C0480" hookPhase=pre
```

### Step 2 — Prepare the target cluster

```bash
$ kubectl config use-context dr-eu-west-2

# Install Velero against the SAME bucket, read-only, so DR cannot GC prod's backups
velero install \
  --provider aws \
  --plugins velero/velero-plugin-for-aws:v1.15.0 \
  --bucket prod-velero-backups \
  --prefix velero \
  --backup-location-config region=eu-west-1 \
  --snapshot-location-config region=eu-west-2 \
  --use-node-agent \
  --features=EnableCSI \
  --namespace velero

velero backup-location set default --access-mode=ReadOnly

# StorageClass names differ between the two clusters — remap explicitly
kubectl apply -f - <<'EOF'
apiVersion: v1
kind: ConfigMap
metadata:
  name: change-storage-class-config
  namespace: velero
  labels:
    velero.io/plugin-config: ""
    velero.io/change-storage-class: RestoreItemAction
data:
  gp3-prod: gp3-dr
EOF
```

```bash
$ velero backup get
NAME                      STATUS      CREATED                         EXPIRES   STORAGE LOCATION
payments-dr-20261129      Completed   2026-11-29 02:00:13 +0800       6d        default
```

### Step 3 — Restore into a remapped namespace

```bash
velero restore create payments-dr-test \
  --from-backup payments-dr-20261129 \
  --include-namespaces payments \
  --namespace-mappings payments:payments-dr \
  --existing-resource-policy none \
  --wait
```

```
Restore request "payments-dr-test" submitted successfully.
Waiting for restore to complete.
...........................................................
Restore completed with status: PartiallyFailed.
```

```bash
$ velero restore describe payments-dr-test --details
Phase:  PartiallyFailed (run `velero restore logs payments-dr-test` for more information)

Errors:
  Namespaces:
    payments-dr:
      error restoring jobs.batch/payments-dr/db-migrate-v41: Job.batch "db-migrate-v41"
        is invalid: spec.selector: Invalid value: ... field is immutable

Warnings:
  Cluster:  could not restore, CustomResourceDefinition "externalsecrets.external-secrets.io"
            already exists and is different
  Namespaces:
    payments-dr:
      could not restore, Secret "payments-tls" already exists. Warning: the in-cluster version is different

Restore Item Operations:
  Operation for persistentvolumeclaims payments-dr/data-postgres-0:
    Restore Item Action Plugin:  velero.io/csi-pvc-restorer
    Operation ID:                dd-1a7f...
    Phase:                       Completed
    Progress:                    193273528320 of 193273528320 complete (Bytes)
    Progress description:        Completed
```

### Step 4 — Triage the two failures

| Problem | Cause | Action |
|---|---|---|
| `Job db-migrate-v41` — immutable `spec.selector` | Velero restored the Job *including* the controller-generated `controller-uid` selector. Jobs are **not** meaningfully restorable | Exclude Jobs: `--exclude-resources jobs.batch`. The migration will re-run from the GitOps manifest |
| `Secret payments-tls` already exists and differs | cert-manager in the DR cluster already issued its own cert for the DR hostname | **Correct behaviour.** `--existing-resource-policy none` preserved the DR-valid cert rather than overwriting it with a prod cert for the wrong hostname |

```bash
# Re-run cleanly with Jobs excluded
velero restore create payments-dr-test-2 \
  --from-backup payments-dr-20261129 \
  --include-namespaces payments \
  --namespace-mappings payments:payments-dr \
  --exclude-resources jobs.batch,events,events.events.k8s.io \
  --wait
# Restore completed with status: Completed.
```

### Step 5 — Verification, in the order that actually proves recovery

```bash
# ── 5a. Objects exist and volumes bound ──────────────────────────────────────
$ kubectl -n payments-dr get pvc,pod,sts,deploy
NAME                                   STATUS   VOLUME        CAPACITY   STORAGECLASS
persistentvolumeclaim/data-postgres-0  Bound    pvc-ba77c1…   180Gi      gp3-dr      # ← remapped class

NAME                       READY   STATUS    RESTARTS   AGE
pod/postgres-0             1/1     Running   0          3m12s
pod/payments-api-6f9b-k2x  1/1     Running   0          3m10s

# -- 5b. Postgres recovered from the crash-consistent snapshot (ordinary WAL replay) --
$ kubectl -n payments-dr logs postgres-0 | grep -iE 'interrupted|recovery|redo|ready'
LOG:  database system was interrupted; last known up at 2026-11-29 02:00:41 +08
LOG:  database system was not properly shut down; automatic recovery in progress
LOG:  redo starts at 7F/2A1C0480
LOG:  redo done at 7F/2C884A18
LOG:  database system is ready to accept connections

# ^^^ Expected for a snapshot of a running server. The CHECKPOINT hook keeps the replay
#     short: redo starts at the LSN that the pre hook printed.

# ── 5c. DATA verification — row counts and a business-level invariant ────────
$ kubectl -n payments-dr exec postgres-0 -c postgres -- \
    psql -U postgres -d payments -At -c "
      SELECT 'ledger_entries', count(*) FROM ledger_entries
      UNION ALL SELECT 'accounts', count(*) FROM accounts
      UNION ALL SELECT 'max_entry_ts', max(created_at)::text FROM ledger_entries
      UNION ALL SELECT 'balance_sum', sum(amount)::text FROM ledger_entries;"
ledger_entries|48211903
accounts|112884
max_entry_ts|2026-11-29 01:59:47.113+08
balance_sum|0.00                        # ← double-entry invariant holds: not corrupt

# Compare against the SOURCE at backup time
$ kubectl --context prod-eu -n payments exec postgres-0 -c postgres -- \
    psql -U postgres -d payments -At -c \
    "SELECT count(*) FROM ledger_entries WHERE created_at <= '2026-11-29 02:00:13+08';"
48211903                                 # ← exact match

# ── 5d. APPLICATION verification — the only test that matters ────────────────
$ kubectl -n payments-dr port-forward svc/payments-api 8080:8080 >/dev/null 2>&1 &
$ curl -s localhost:8080/healthz/deep | jq
{ "db": "ok", "migrations": "41", "replica_lag_bytes": 0, "status": "healthy" }

$ curl -s localhost:8080/v1/accounts/112884/balance | jq
{ "account_id": 112884, "balance": "4218.55", "currency": "PHP", "as_of": "2026-11-29T01:59:47+08:00" }

# ── 5e. Measure the RTO and write it down ────────────────────────────────────
# backup completed      02:07:41
# restore started       06:14:02
# postgres Ready        06:19:38
# app healthcheck green 06:21:11
#   → data-restore RTO: 7m09s for 180 GiB (41 GiB on the wire, kopia dedup)
#   → RPO: 7m28s (backup start → backup completion window)
```

### Step 6 — What the exercise actually taught

| Finding | Severity | Fix |
|---|---|---|
| Jobs are unrestorable (immutable selector) | Low | Add `jobs.batch` to `excludedResources` in the Schedule template |
| 180 GiB restored as 41 GiB on the wire in 7 min | — | Confirms Snapshot Data Movement + kopia dedup is viable for this dataset |
| cert-manager Secrets collided; `none` policy saved us | **Design validated** | Keep `--existing-resource-policy none` as the default |
| `payments-api` ConfigMap still said `postgres.payments.svc` | **High** | Namespace remapping does not rewrite references. Use the service's *short* name, or template the namespace |
| ServiceAccount IRSA annotation pointed at the prod IAM role | **High** | Role ARN is namespace-scoped in its trust policy; DR needs its own. Exclude the annotation or post-patch it |
| No one had run this before | **Highest** | Schedule it quarterly; the two High findings above would both have been outages |

> **Key insight:** The restore *completing* proved almost nothing. The findings that mattered —
> the hard-coded namespace in a ConfigMap and the IRSA role ARN — were found at step 5d, by
> exercising the **application**, not the backup tool. A DR test that stops at
> `Phase: Completed` validates Velero. A DR test that ends with a successful business
> transaction validates recovery.

**Gotcha:** This whole exercise restored into a namespace in a *different* cluster. Restoring
into the **same** namespace on the **same** cluster while the workload is running is a different
and far more dangerous operation: Velero skips existing objects by default
(`--existing-resource-policy none`), so you get a half-old, half-new namespace with a restored
PV bound to nothing. For in-place recovery, **delete the namespace first**, confirm the PVs are
released, then restore — and accept that this is a hard downtime, not a hot repair.
