# Kubernetes — Cheatsheet

## Control Plane, Nodes and etcd

| Item | Fact |
|---|---|
| kube-apiserver | Only component touching etcd; authn → authz → mutating → schema → validating → etcd |
| scheduler / controller-manager | Leader-elected via `Lease` in `kube-system` |
| cloud-controller-manager | LBs, node metadata, routes |
| kubelet | Runs pods bound to its node; node lease missing → `NotReady` |
| Pending, no `nodeName` | Scheduler side; bound but not starting = kubelet/CNI/CSI side |
| etcd quorum | floor(n/2)+1 — 3 tolerates 1, 4 tolerates 1, 5 tolerates 2 |
| `--quota-backend-bytes` | 2 GiB default, ~8 GiB max; exceeded → `NOSPACE`, read-only |
| Max request size | ~1.5 MiB |
| WAL fsync / backend commit p99 | < 10 ms / < 25 ms |
| Compaction vs defrag | apiserver compacts every 5 min (logical); `etcdctl defrag` frees disk |

## API Machinery

| Concept | Key fact |
|---|---|
| Stale update | `409 Conflict` → re-GET, retry |
| Expired watch | `410 Gone` → relist |
| Informer | Reflector → DeltaFIFO → Indexer cache → handlers → workqueue |
| Server-side apply | `managedFields`; conflict unless `--force-conflicts` |
| Finalizers | `deletionTimestamp` set; object stays until finalizers empty |
| ownerReferences | GC cascade `background` (default) / `foreground` / `orphan` |
| APF | `FlowSchema` → `PriorityLevelConfiguration`; overflow → `429` |
| Controllers | Level-triggered; `observedGeneration` = spec seen |

## Workloads

| | Deployment | StatefulSet | DaemonSet | Job/CronJob |
|---|---|---|---|---|
| Identity | Interchangeable | Stable ordinal | One per node | Ephemeral |
| Storage | Shared/ephemeral | PVC per ordinal, retained | Varies | Ephemeral |
| Order | Unordered | Sequential by default | Tied to nodes | `parallelism`/`completions` |
| Update | RollingUpdate / Recreate | RollingUpdate (`partition`) / OnDelete | RollingUpdate / OnDelete | New Job per run |
| Use case | Stateless APIs | DBs, quorum systems | Node agents | Batch/scheduled |

| Default / behavior | Value |
|---|---|
| Deployment `maxSurge` / `maxUnavailable` | 25% / 25% |
| `progressDeadlineSeconds` | 600 (no auto-rollback) |
| `revisionHistoryLimit` | 10 |
| `terminationGracePeriodSeconds` | 30, includes `preStop` |
| CrashLoopBackOff cap | 5 min |
| Native sidecar | Init container + `restartPolicy: Always` (GA 1.33) |
| Job `backoffLimit` | 6 |
| CronJob `concurrencyPolicy` | `Allow` — use `Forbid` for backups |
| CronJob with over 100 missed schedules | Warns `TooManyMissedTimes`, still starts the latest run |
| StatefulSet DNS | `<pod>.<headless-svc>.<ns>.svc.cluster.local` |
| StatefulSet `partition: N` | Only ordinals ≥ N updated |
| StatefulSet broken revision | Revert + delete the stuck pod |

## Services, DNS and CNI

| Type / field | Behavior |
|---|---|
| ClusterIP / NodePort / LoadBalancer | Internal VIP / port 30000–32767 on nodes / cloud LB |
| ExternalName / Headless | CNAME, no proxy / DNS returns pod IPs |
| `externalTrafficPolicy: Local` | Keeps source IP; nodes without endpoints fail LB checks |
| `sessionAffinity: ClientIP` | Sticky, 10800 s default |
| `ndots:5` | External FQDN → 4–5 lookups; use trailing dot |
| Empty selector match | Empty EndpointSlice, DNS still resolves |
| Overlay (VXLAN/Geneve) | Any underlay; MTU −50 for VXLAN |
| Native routing / cloud VPC IPs | No encap / pods are VPC IPs, ENI limits cap max pods |
| kube-proxy iptables / IPVS / nftables | Sequential chains / hash O(1) / incremental, GA 1.33 |
| eBPF (Cilium) | Replaces kube-proxy |
| Intermittent timeouts | `conntrack -S` `insert_failed`, DNS UDP races |

## Network Policies and Gateway API

| Rule | Meaning |
|---|---|
| No policy selects pod | All allowed in that direction |
| Any policy selects pod | Default-deny for that direction; union of allows |
| `namespaceSelector` + `podSelector` in one item / separate items | AND / OR |
| Default-deny egress | Must allow UDP/TCP 53 to kube-dns |
| CNI without enforcement | Policies are no-ops |

| | Ingress | Gateway API |
|---|---|---|
| Roles | One object | GatewayClass / Gateway / Route |
| Split, header match | Annotations | `backendRefs.weight`, `matches`, `filters` |
| Cross-namespace | Undefined | `allowedRoutes`, `ReferenceGrant` |
| Debug | Controller logs | `Accepted` / `ResolvedRefs` / `Programmed` status |

## Config, Secrets and Storage

| Item | Fact |
|---|---|
| ConfigMap/Secret size | 1 MiB |
| Secret storage | Base64, unencrypted without `EncryptionConfiguration` (KMS v2) |
| Mounted update / env vars, `subPath` | ~1 min / never without restart |
| `imagePullSecrets` | Same namespace as pod |
| CSI controller sidecars | external-provisioner, -attacher, -resizer, -snapshotter |
| CSI node calls | NodeStageVolume (format, global mount) → NodePublishVolume (bind mount) |
| `volumeBindingMode` | `Immediate` default; `WaitForFirstConsumer` for zonal disks |
| `reclaimPolicy` | `Delete` default for dynamic; `Retain` keeps disk |
| Expansion | `allowVolumeExpansion: true`; grow only |
| Snapshot restore / clone | PVC `dataSource` |
| Slow mount of big volume | `fsGroupChangePolicy: OnRootMismatch` |
| `Multi-Attach error` | RWO still attached to dead node, ~6 min |
| RWO / ROX / RWX / RWOP | One NODE rw / many ro / many rw / one POD rw (GA 1.29) |

## Scheduling and Quotas

| Item | Fact |
|---|---|
| Framework | PreFilter → Filter → PostFilter (preempt) → Score → Reserve → Permit → Bind |
| Node affinity vs taints | Pod attracts to node / node repels pod — dedicated nodes need both |
| `NoSchedule` / `PreferNoSchedule` / `NoExecute` | Block new / soft / also evict running |
| Not-ready/unreachable toleration | 300 s default |
| `maxSkew` | Max pod-count difference between domains |
| `matchLabelKeys: [pod-template-hash]` | Spread per rollout revision |
| `IgnoredDuringExecution` | Not re-enforced on running pods |
| Preemption | Sets `nominatedNodeName`; PDBs best-effort |
| ResourceQuota on cpu/memory | Pods without requests rejected — add LimitRange defaults |

## Probes, Resources and QoS

| Item | Fact |
|---|---|
| liveness / readiness / startup | Restart / remove from endpoints / hold off others |
| Probe defaults | period 10 s, timeout 1 s, failureThreshold 3 |
| Startup budget | `failureThreshold × periodSeconds` |
| CPU over limit | Throttled per 100 ms CFS period, never killed |
| Memory over limit | OOM-killed, exit 137 |
| Ephemeral storage over limit | Evicted |
| Allocatable | Capacity − kube-reserved − system-reserved − eviction threshold |
| Hard eviction defaults | `memory.available<100Mi`, `nodefs<10%`, `imagefs<15%`, `inodesFree<5%` |
| In-place resize | GA since 1.35 |

| QoS | Condition | `oom_score_adj` | Evicted |
|---|---|---|---|
| Guaranteed | requests == limits, CPU + mem, all containers | -997 | Last |
| Burstable | Some requests/limits | 3–999 | Middle |
| BestEffort | None | 1000 | First |

## Autoscaling, PDB and Cost

| | HPA | VPA | Cluster Autoscaler | Karpenter |
|---|---|---|---|---|
| Scales | Replicas | Requests | Node groups | Nodes, any instance type |
| Opt-out | — | `updateMode: Off` | `safe-to-evict: "false"` | `karpenter.sh/do-not-disrupt: "true"` |

| Parameter | Value |
|---|---|
| HPA formula | `ceil(current × currentMetric / target)`, % of request |
| HPA sync / tolerance / scale-down window | 15 s / 0.1 / 300 s |
| CA scale-down | < 50% requested for 10 min |
| Karpenter consolidation | `WhenEmptyOrUnderutilized` / `Balanced` (1.14+) / `WhenEmpty`, `consolidateAfter` |
| HPA + VPA same metric | Conflict — VPA `Off` or HPA on custom metrics |
| PDB scope | Eviction API only; `kubectl delete pod` bypasses |
| `ALLOWED DISRUPTIONS = 0` | Drains block |
| Allocation / request efficiency | requests ÷ allocatable / usage ÷ requests |
| Bill follows | Requests, not usage |
| Spot notice (AWS) | 2 min |

## Security, Admission and Tenancy

| Item | Fact |
|---|---|
| ClusterRole + RoleBinding | ClusterRole rules, one namespace; `roleRef` immutable |
| Escalation-grade permissions | `create pods`, `list secrets`, `escalate`, `bind`, `impersonate`, `nodes/proxy` |
| PSS baseline / restricted | No host namespaces, privileged, hostPath / + runAsNonRoot, drop ALL, seccomp |
| PSA modes | `enforce` rejects pods (not Deployments), `audit`, `warn`; PSP removed 1.25 |
| Admission order | Mutating → schema → validating |
| Webhook `failurePolicy` / `timeoutSeconds` | `Fail` / 10 s (max 30) |
| ValidatingAdmissionPolicy | CEL, GA 1.30, needs a Binding |
| Webhook deadlock | `Fail` webhook matching its own namespace |
| kubelet hardening | Anonymous off, `authorization.mode: Webhook`, port 10255 off |
| Tenancy spectrum | Namespace → RuntimeClass sandbox → vcluster → node pools → cluster per tenant |

## CRDs, Backup and Upgrades

| Item | Fact |
|---|---|
| CRD versions | Many served, one `storage`; conversion `None` / `Webhook` |
| CRD without controller / delete CRD | Stored, inert / deletes all its CRs |
| etcd snapshot | Whole cluster, self-managed only |
| Velero objects / CSI / FS (Kopia) | Any cluster / fast same-provider / portable, slower |
| Velero default TTL | 720h |
| Velero restore existing | Skipped unless `--existing-resource-policy=update` |
| App-consistent backup | `pre.hook.backup.velero.io/command` |
| kubelet skew | Same to −3 minor (1.28+), never newer |
| controller-manager / kubectl skew | Same or −1 / ±1 |
| Removed 1.16 / 1.22 / 1.25 | `extensions/v1beta1` / Ingress + CRD `v1beta1` / PSP, CronJob + PDB `v1beta1` |
| Detect deprecated | `apiserver_requested_deprecated_apis`, pluto, kubent |

## Troubleshooting and kubectl

| Symptom / code | First check / meaning |
|---|---|
| `Pending` | `FailedScheduling` reasons, quota, PVC binding, autoscaler logs |
| `ContainerCreating` | CNI IPs, CSI attach/mount events |
| `CreateContainerConfigError` | Missing ConfigMap/Secret/key |
| `CrashLoopBackOff` | `logs --previous`, `lastState`, probes |
| Stuck `Terminating` | Finalizer with no controller |
| Exit 126 / 127 / 137 / 143 | Not executable / not found / SIGKILL (OOM) / SIGTERM |

| Command | Purpose |
|---|---|
| `kubectl describe pod <pod>` | Events, conditions — first step |
| `kubectl logs <pod> --previous` | Prior crashed instance |
| `kubectl events --for pod/<pod> --watch` | Live events |
| `kubectl get endpointslices -l kubernetes.io/service-name=<svc>` | Service backends |
| `kubectl auth can-i --list --as=<sa>` | RBAC check |
| `kubectl debug <pod> -it --image=busybox:1.36 --target=<c>` | Ephemeral container (distroless) |
| `kubectl apply -f x.yaml --dry-run=server` | Full admission, no persist |
| `kubectl rollout undo deployment/x --to-revision=N` | Rollback |
| `kubectl get --raw='/readyz?verbose'` | apiserver + etcd checks |
