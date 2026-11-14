# Kubernetes

## Table of Contents
- [Control Plane Architecture](#control-plane-architecture)
- [etcd](#etcd)
- [API Machinery and client-go](#api-machinery-and-client-go)
- [Worker Node Components](#worker-node-components)
- [The Reconciliation Loop Pattern](#the-reconciliation-loop-pattern)
- [Pods](#pods)
- [Deployments](#deployments)
- [StatefulSets](#statefulsets)
- [DaemonSets](#daemonsets)
- [Jobs and CronJobs](#jobs-and-cronjobs)
- [Workload Comparison](#workload-comparison)
- [Services and DNS](#services-and-dns)
- [Cluster Networking CNI and kube-proxy](#cluster-networking-cni-and-kube-proxy)
- [Network Policies](#network-policies)
- [Ingress and Gateway API](#ingress-and-gateway-api)
- [ConfigMaps and Secrets](#configmaps-and-secrets)
- [Storage PV PVC and CSI](#storage-pv-pvc-and-csi)
- [Namespaces and Resource Quotas](#namespaces-and-resource-quotas)
- [Scheduling](#scheduling)
- [Health Probes](#health-probes)
- [Resource Requests Limits and QoS](#resource-requests-limits-and-qos)
- [Autoscaling HPA VPA and Node Autoscalers](#autoscaling-hpa-vpa-and-node-autoscalers)
- [Pod Disruption Budgets](#pod-disruption-budgets)
- [Cost and Capacity Optimization](#cost-and-capacity-optimization)
- [RBAC](#rbac)
- [Pod Security Standards and Admission](#pod-security-standards-and-admission)
- [Admission Control and Policy Engines](#admission-control-and-policy-engines)
- [Security Hardening and CIS](#security-hardening-and-cis)
- [Multi-Tenancy Isolation Models](#multi-tenancy-isolation-models)
- [Custom Resources and Operators](#custom-resources-and-operators)
- [Backup and Disaster Recovery](#backup-and-disaster-recovery)
- [Cluster Upgrades](#cluster-upgrades)
- [kubectl Essentials](#kubectl-essentials)
- [Troubleshooting Framework](#troubleshooting-framework)
- [Common Production Failure Patterns](#common-production-failure-patterns)

---

## Control Plane Architecture

The control plane holds desired state and makes scheduling/orchestration decisions. Managed offerings (EKS, GKE, AKS) run it in provider infrastructure; kubeadm clusters run it as static pods on control-plane nodes.

| Component | Responsibility |
|---|---|
| `kube-apiserver` | Only component that talks to etcd; authenticates, authorizes, admits, validates, persists; serves REST + watch |
| `etcd` | Raft-replicated, strongly consistent key-value store holding all cluster state |
| `kube-scheduler` | Binds unscheduled pods (`spec.nodeName` empty) to nodes via filter → score |
| `kube-controller-manager` | Core control loops — Deployment, ReplicaSet, Node, EndpointSlice, Job, GC, namespace |
| `cloud-controller-manager` | Cloud-specific loops — load balancers, node metadata, node lifecycle, routes — kept out of core |

```text
   kubectl / controllers / kubelets
               | HTTPS + watch
               v
       +----------------+       +------+
       | kube-apiserver | <---> | etcd |
       +----------------+       +------+
          ^           ^
          |           |
  +-----------+  +--------------------------+
  | scheduler |  | controller-manager / CCM |
  +-----------+  +--------------------------+
```

- **HA** — apiserver is stateless, scaled behind a load balancer; scheduler and controller-manager run active/passive via a `Lease` in `kube-system`.
- **Health** — `kubectl get --raw='/readyz?verbose'` lists apiserver checks including etcd; `kubectl get lease -n kube-system kube-scheduler` shows the leader.

> **Key insight:** every component except the apiserver reaches cluster state only through the apiserver's REST/watch interface — apiserver availability is the single most critical dependency.

**Gotcha:** etcd can be healthy while the cluster is dead — with the apiserver down, nothing reads or writes state; running pods survive only because kubelets keep what they already have.

---

## etcd

etcd stores every object under `/registry/<resource>/<namespace>/<name>`. Writes go through Raft: the leader appends to its WAL, replicates, and commits once a quorum has fsynced. Deep-dive: [etcd and control plane internals](deep-dives/etcd-control-plane-internals.deep-dive.md).

| Members | Quorum | Failures tolerated |
|---|---|---|
| 1 | 1 | 0 |
| 3 | 2 | 1 |
| 4 | 3 | 1 (no gain over 3) |
| 5 | 3 | 2 |

| Limit / metric | Value | Effect |
|---|---|---|
| `--quota-backend-bytes` | 2 GiB default, ~8 GiB suggested max | Exceeded → `NOSPACE` alarm, cluster read-only |
| Max request size | ~1.5 MiB | Huge ConfigMaps/CRs rejected |
| `etcd_disk_wal_fsync_duration_seconds` p99 | < 10 ms | Slow disk → leader elections, apiserver latency |
| `etcd_disk_backend_commit_duration_seconds` p99 | < 25 ms | Slow commits back up the write path |
| `etcd_server_leader_changes_seen_total` | ~flat | Frequent changes = disk or network trouble |

```bash
etcdctl --endpoints=https://127.0.0.1:2379 --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt --key=/etc/kubernetes/pki/etcd/server.key \
  endpoint status --cluster -w table     # leader, DB size, raft index per member
etcdctl alarm list                        # NOSPACE?
etcdctl defrag --cluster                  # reclaim disk after compaction; blocks a member briefly
```

- **Compaction vs defrag** — apiserver compacts old revisions every 5 min (logical free); defrag returns disk space.
- **Watch cache** — apiserver keeps one etcd watch per resource type and fans events out to clients from its cache.
- **Disk** — etcd is fsync-bound; dedicated low-latency SSD, never shared with noisy workloads.

**Gotcha:** an even member count adds failure probability without tolerance; event-spamming controllers can push the DB past quota, which shows up as "cluster read-only," not a gradual slowdown.

---

## API Machinery and client-go

Every request — `kubectl`, controller, kubelet — follows one pipeline. Deep-dive: [API machinery and client-go](deep-dives/kubernetes-api-machinery-and-client-go.deep-dive.md).

```text
request -> authentication -> authorization (RBAC) -> mutating admission
        -> schema validation -> validating admission -> etcd write -> watch events
```

- **GVR / GVK** — Group/Version/Resource is the REST path (`/apis/apps/v1/namespaces/x/deployments`); Group/Version/Kind is the body type.
- **Storage version** — one version per resource is stored in etcd; the apiserver converts on read/write, so `v1` and `v1beta1` are views of one object.
- **resourceVersion** — etcd revision on every object; basis for watches and optimistic concurrency.

```text
apiserver --LIST+WATCH--> Reflector --> DeltaFIFO --> Indexer (local cache)
                                                  \--> handlers --> workqueue --> reconcile()
```

| Mechanism | What it does | Failure mode |
|---|---|---|
| LIST + WATCH | Snapshot, then stream from that `resourceVersion` | Too old → `410 Gone` → relist |
| Watch bookmarks | Periodic RV updates with no object change | Without them, more relists after reconnect |
| Shared informer | One cache per type per process | Cache reads may be stale |
| Workqueue | Dedups keys, rate-limited retries | Hot loop if reconcile always errors |
| Optimistic concurrency | Update carries `resourceVersion` | Stale → `409 Conflict`; re-GET and retry |
| Server-side apply | `managedFields` records each field's manager | Conflict with another manager; `--force-conflicts` takes ownership |
| Finalizers | Delete sets `deletionTimestamp`; object stays until `metadata.finalizers` empty | Missing controller → stuck `Terminating` |
| ownerReferences | GC deletes dependents (`--cascade=background/foreground/orphan`) | Orphans left with `orphan` |
| API Priority and Fairness | `FlowSchema` → `PriorityLevelConfiguration`; queue, then `429` | One chatty client starves its level |

```bash
kubectl api-resources --verbs=list -o wide
kubectl apply --server-side --field-manager=ci -f app.yaml   # no 256 KiB last-applied annotation limit
kubectl get deploy web -o yaml --show-managed-fields
kubectl get flowschemas,prioritylevelconfigurations
```

> **Key insight:** controllers are level-triggered — they reconcile current state from the cache, not the event; a missed event is harmless, a stale cache is not.

**Gotcha:** a controller doing unbounded LISTs without informers can saturate etcd and trip APF for the whole cluster.

---

## Worker Node Components

| Component | Responsibility |
|---|---|
| `kubelet` | Watches pods bound to its node; drives the runtime via CRI; runs probes; reports status; enforces eviction |
| `kube-proxy` | Implements Services via iptables/IPVS/nftables (or replaced by an eBPF dataplane like Cilium) |
| Container runtime | containerd/CRI-O; pulls images, creates containers via CRI |
| CNI plugin | Invoked by the runtime on sandbox create/delete; IP, routes, interfaces |
| Node lease | `Lease` in `kube-node-lease` renewed ~every 10 s; missing renewals → `NotReady` |

```bash
kubectl describe node <node>     # capacity, allocatable, conditions, taints, pods
journalctl -u kubelet -f         # on the node — runtime, mount, eviction errors
crictl ps -a; crictl logs <id>   # runtime view
```

- **Node conditions** — `Ready`, `MemoryPressure`, `DiskPressure`, `PIDPressure`, `NetworkUnavailable`.
- **Not-ready eviction** — taints `node.kubernetes.io/not-ready` / `unreachable` with default `tolerationSeconds: 300`.

**Gotcha:** `Pending` with no `spec.nodeName` is a scheduler problem; assigned but not starting is kubelet/runtime/CNI/CSI — the first branch in any pod-startup triage.

---

## The Reconciliation Loop Pattern

Every controller — built-in or operator — watches objects, compares observed state to `spec`, and acts to converge, continuously and idempotently.

```text
watch(object) -> compare(actual, desired) -> reconcile() -> update status -> repeat
```

- **Self-healing** — a deleted pod owned by a ReplicaSet is replaced on the next pass, usually within seconds.
- **Eventual consistency** — `kubectl apply` returns when the object is stored, not when the world matches it.
- **generation / observedGeneration** — spec change bumps `metadata.generation`; the controller writes `status.observedGeneration` once it has acted on it.

> **Key insight:** this is the most load-bearing mental model for any Kubernetes behavior — [CRDs and operators](deep-dives/custom-resource-definitions-and-operators.deep-dive.md) apply the same loop to custom types.

**Gotcha:** hand-editing a resource another controller owns (a Deployment's ReplicaSet, an operator's StatefulSet) is reverted on the next reconcile.

---

## Pods

A Pod is the smallest deployable unit — containers sharing network namespace (one IP, `localhost`), IPC and volumes. Sidecars carry auxiliary concerns such as log shippers and mesh proxies (see `19-service-mesh`).

```yaml
apiVersion: v1
kind: Pod
metadata: { name: my-pod }
spec:
  terminationGracePeriodSeconds: 30
  initContainers:
    - { name: init-setup, image: busybox:1.36, command: ["sh", "-c", "echo setup"] }
    - { name: log-shipper, image: fluent/fluent-bit:3.0, restartPolicy: Always }  # native sidecar
  containers:
    - name: app
      image: myapp:1.0
      ports: [{ containerPort: 8080 }]
      lifecycle: { preStop: { exec: { command: ["sleep", "5"] } } }
```

| Phase / status | Meaning |
|---|---|
| `Pending` | Accepted; scheduling, image pull or init not finished |
| `Running` | Bound, at least one container running |
| `Succeeded` / `Failed` | All containers terminated, exit 0 / non-zero |
| `Init:0/1` | Init containers running or failing |
| `CrashLoopBackOff` | Restarts with exponential back-off, capped at 5 min |

**Termination sequence:**

1. Pod gets `deletionTimestamp`; it is removed from EndpointSlices in parallel with step 2.
2. kubelet runs `preStop`, then sends SIGTERM to PID 1.
3. After `terminationGracePeriodSeconds` (default 30, includes `preStop`), SIGKILL.

- **Native sidecars** — init containers with `restartPolicy: Always` start before and stop after app containers (GA in 1.33).
- **Ephemeral containers** — added by `kubectl debug`, never restarted, no ports or probes.

**Gotchas:**
- Regular init containers run sequentially to completion first — a hanging one keeps the pod in `Init:0/1`, often misread as an app problem.
- Endpoint removal races SIGTERM — without a short `preStop` sleep, rollouts drop in-flight requests.

---

## Deployments

A Deployment manages ReplicaSets, which manage Pods — rolling updates, rollback and scaling for stateless workloads.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata: { name: web }
spec:
  replicas: 3
  minReadySeconds: 10
  strategy: { type: RollingUpdate, rollingUpdate: { maxUnavailable: 1, maxSurge: 1 } }
  selector: { matchLabels: { app: web } }
  template:
    metadata: { labels: { app: web } }
    spec:
      containers: [{ name: web, image: "myapp:2.0" }]
```

| Field | Default | Effect |
|---|---|---|
| `maxSurge` / `maxUnavailable` | 25% / 25% | Extra pods allowed / pods allowed missing during rollout |
| `minReadySeconds` | 0 | Ready time before a pod counts as available |
| `progressDeadlineSeconds` | 600 | Marks `Progressing=False`; does not auto-rollback |
| `revisionHistoryLimit` | 10 | Old ReplicaSets kept for rollback |
| `strategy.type` | `RollingUpdate` | `Recreate` kills all old pods first |

```bash
kubectl rollout status deployment/web
kubectl rollout history deployment/web
kubectl rollout undo deployment/web --to-revision=2
kubectl rollout restart deployment/web     # template annotation change → fresh pods
```

**Gotcha:** any `.spec.template` change (not only the image) creates a new ReplicaSet — old ones stay at 0 up to `revisionHistoryLimit`; `selector` is immutable after creation.

---

## StatefulSets

StatefulSets give pods stable identity, stable storage and ordered lifecycle — databases, Kafka, quorum systems. Deep-dive: [StatefulSet and stateful workload patterns](deep-dives/statefulset-and-stateful-workload-patterns.deep-dive.md).

```yaml
apiVersion: apps/v1
kind: StatefulSet
metadata: { name: postgres }
spec:
  serviceName: postgres-headless
  replicas: 3
  podManagementPolicy: OrderedReady            # or Parallel
  updateStrategy: { type: RollingUpdate, rollingUpdate: { partition: 0 } }
  persistentVolumeClaimRetentionPolicy: { whenDeleted: Retain, whenScaled: Retain }
  selector: { matchLabels: { app: postgres } }
  template:
    metadata: { labels: { app: postgres } }
    spec:
      containers:
        - name: postgres
          image: postgres:16
          volumeMounts: [{ name: data, mountPath: /var/lib/postgresql/data }]
  volumeClaimTemplates:
    - metadata: { name: data }
      spec: { accessModes: ["ReadWriteOnce"], resources: { requests: { storage: 10Gi } } }
```

| Property | Behavior |
|---|---|
| Names | `postgres-0`, `postgres-1` … stable across rescheduling |
| DNS | `postgres-0.postgres-headless.<ns>.svc.cluster.local` via headless Service (`clusterIP: None`) |
| Ordering | Create 0→N, each waits for previous `Running and Ready`; scale-down N→0 |
| Storage | One PVC per ordinal (`data-postgres-1`), reattached to the same ordinal |
| Scale-down | PVCs retained by default — data and cost stay |
| Updates | `RollingUpdate` highest ordinal first; `partition` for canaries; `OnDelete` for manual control |

- **Partition canary** — `partition: 2` on 3 replicas updates only `postgres-2`; lower to 0 to finish.
- **Quorum safety** — PDB `maxUnavailable: 1` plus readiness that reflects real cluster membership.

**Gotchas:**
- With `OrderedReady`, a broken revision stalls the rollout; reverting the template is not enough — delete the stuck pod so it picks up the reverted spec.
- Readiness that passes before the member rejoins lets the next ordinal roll — two members down on a 3-node quorum is quorum loss.

---

## DaemonSets

One pod per node (or per selected node) — log collectors, node_exporter, CNI agents, CSI node plugins, security agents.

```yaml
apiVersion: apps/v1
kind: DaemonSet
metadata: { name: node-exporter }
spec:
  updateStrategy: { type: RollingUpdate, rollingUpdate: { maxUnavailable: 1 } }
  selector: { matchLabels: { app: node-exporter } }
  template:
    metadata: { labels: { app: node-exporter } }
    spec:
      priorityClassName: system-node-critical
      tolerations: [{ operator: Exists }]        # run on every node, including tainted ones
      containers: [{ name: node-exporter, image: "prom/node-exporter:v1.8.1" }]
```

- **Scheduling** — DaemonSet pods go through the default scheduler with an implicit node affinity to one node; taints, tolerations and selectors apply normally.
- **One per node** — enforced by the DaemonSet controller's reconciliation, not a separate scheduling path.

**Gotcha:** DaemonSet requests are paid on every node — 200m/256Mi on 100 small nodes is 20 cores of overhead before any workload lands.

---

## Jobs and CronJobs

A Job runs pods to completion with retry and parallelism control; a CronJob creates Jobs on a schedule.

```yaml
apiVersion: batch/v1
kind: CronJob
metadata: { name: nightly-backup }
spec:
  schedule: "0 2 * * *"
  timeZone: "Asia/Manila"
  concurrencyPolicy: Forbid
  startingDeadlineSeconds: 300
  successfulJobsHistoryLimit: 3
  failedJobsHistoryLimit: 3
  jobTemplate:
    spec:
      backoffLimit: 3
      activeDeadlineSeconds: 600
      ttlSecondsAfterFinished: 3600
      template:
        spec:
          restartPolicy: OnFailure
          containers: [{ name: backup, image: "myapp:backup" }]
```

| Field | Default | Note |
|---|---|---|
| `backoffLimit` | 6 | Retries before Job `Failed` |
| `activeDeadlineSeconds` | none | Wall-clock cap; wins over `backoffLimit` |
| `ttlSecondsAfterFinished` | none | Auto-delete finished Job and pods |
| `completions` / `parallelism` | 1 / 1 | Total successes needed / concurrent pods |
| `completionMode: Indexed` | `NonIndexed` | Pods get `JOB_COMPLETION_INDEX` for sharded work |
| `podFailurePolicy` | none | Fail fast or ignore by exit code / disruption condition |
| `concurrencyPolicy` | `Allow` | `Forbid` skips, `Replace` kills the running Job |
| `timeZone` | controller TZ | IANA name |

**Gotchas:**
- `Allow` stacks overlapping runs when a job outlasts its interval — set `Forbid` for backups and migrations.
- A run late by more than `startingDeadlineSeconds` is skipped; without it, over 100 missed schedules (controller outage) raise a `TooManyMissedTimes` warning, but the latest run still starts.

---

## Workload Comparison

| | Deployment | StatefulSet | DaemonSet | Job/CronJob |
|---|---|---|---|---|
| Pod identity | Interchangeable, random names | Stable, ordinal names | One per node | Ephemeral, run-to-completion |
| Storage | Shared/ephemeral | Dedicated PVC per pod, persists | Varies, often hostPath | Ephemeral |
| Scaling order | Unordered, parallel | Ordered by default | Tied to node count | `parallelism` / `completions` |
| Update strategy | RollingUpdate / Recreate | RollingUpdate (partition) / OnDelete | RollingUpdate / OnDelete | New Job per run |
| Use case | Stateless APIs | Databases, quorum systems | Node agents | Batch, scheduled, migrations |

**Gotcha:** a StatefulSet does not make an app safe to run stateful — replication, failover and backups remain the app's or an operator's job.

---

## Services and DNS

A Service gives a stable virtual IP and DNS name over changing pod IPs; kube-proxy or eBPF programs the load balancing.

| Service type | Behavior |
|---|---|
| ClusterIP (default) | Internal virtual IP |
| NodePort | Static port (30000–32767) on every node |
| LoadBalancer | Cloud LB via cloud-controller-manager or an LB controller |
| ExternalName | DNS CNAME, no proxying |
| Headless (`clusterIP: None`) | No VIP; DNS returns pod IPs — StatefulSets, client-side LB |

```yaml
apiVersion: v1
kind: Service
metadata: { name: web }
spec:
  type: ClusterIP
  selector: { app: web }
  ports: [{ name: http, port: 80, targetPort: 8080 }]
```

| Field | Effect |
|---|---|
| `externalTrafficPolicy: Local` | Keeps client source IP, no second hop; nodes without endpoints fail LB health checks |
| `internalTrafficPolicy: Local` | Routes only to endpoints on the same node |
| `sessionAffinity: ClientIP` | Sticky by client IP (default timeout 10800 s) |
| `publishNotReadyAddresses` | Headless DNS includes unready pods (peer discovery) |

| DNS name (CoreDNS) | Resolves to |
|---|---|
| `<svc>.<ns>.svc.cluster.local` | ClusterIP, or pod IPs if headless |
| `<pod>.<svc>.<ns>.svc.cluster.local` | Pod IP (headless + StatefulSet/`subdomain`) |
| `_<port>._<proto>.<svc>.<ns>.svc.cluster.local` | SRV record |

```bash
kubectl get endpointslices -l kubernetes.io/service-name=web
kubectl run dnstest --rm -it --image=busybox:1.36 --restart=Never -- nslookup web.default
```

- **ndots:5** — default pod `resolv.conf`; names with fewer than 5 dots walk search domains first, so an external FQDN costs 4–5 lookups. Use a trailing dot or `dnsConfig.options`.

**Gotcha:** a selector matching zero pods yields an empty EndpointSlice silently — DNS resolves, connections fail; check endpoints before blaming the network.

---

## Cluster Networking CNI and kube-proxy

Kubernetes mandates a flat network; CNI plugins implement it and kube-proxy (or eBPF) implements Services. Deep-dive: [networking, CNI and kube-proxy](deep-dives/kubernetes-networking-cni-kubeproxy.deep-dive.md).

1. Pods reach all pods on any node without NAT.
2. Node agents reach all pods on that node.
3. A pod sees its own IP as others see it.
4. Services provide stable virtual IPs (kube-proxy/eBPF, not CNI).

```text
kubelet -> CRI RunPodSandbox -> netns created
        -> CNI ADD (config in /etc/cni/net.d) -> IPAM allocates IP -> veth + routes
```

| Model | Examples | Trade-off |
|---|---|---|
| Overlay (VXLAN/Geneve) | Flannel, Calico VXLAN, Cilium tunnel | Any underlay; encap overhead, lower MTU |
| Native routing (BGP/cloud routes) | Calico BGP, Cilium native | No encap; underlay must route pod CIDRs |
| Cloud VPC IPs | AWS VPC CNI, Azure CNI | Pods are VPC IPs; subnet exhaustion, ENI/IP limits cap max pods |

| kube-proxy mode | Mechanics | Scale behavior |
|---|---|---|
| iptables | `KUBE-SERVICES` → `KUBE-SVC-*` → `KUBE-SEP-*` with random probability | Sequential match, full rewrites; slow at thousands of Services |
| IPVS | Kernel L4 LB, hash lookup, several algorithms (deprecated since 1.35) | O(1) lookup |
| nftables | Sets/maps, incremental updates (GA in 1.33) | Successor to iptables mode |
| eBPF (Cilium) | Service lookup in BPF maps at socket/TC | Replaces kube-proxy entirely |

```bash
iptables-save -t nat | grep KUBE-SVC | head    # iptables mode, on a node
ipvsadm -Ln                                     # IPVS mode
cilium status; cilium service list              # Cilium
conntrack -S                                    # insert_failed / drop counters
```

- **AWS VPC CNI** — pods take secondary IPs/prefixes from ENIs; max pods depends on instance type; prefix delegation raises density.
- **MTU** — overlay must subtract encap (VXLAN 50 bytes); mismatch → small requests work, large ones hang.

**Gotcha:** conntrack exhaustion and DNS UDP races (`insert_failed`) cause intermittent timeouts that look like app bugs — check `conntrack -S` and CoreDNS latency first.

---

## Network Policies

Networking is flat by default — any pod reaches any pod across namespaces. NetworkPolicy objects are inert unless the CNI enforces them (Calico, Cilium, AWS VPC CNI with policy enabled).

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: deny-all, namespace: team-a }
spec: { podSelector: {}, policyTypes: ["Ingress", "Egress"] }
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: allow-from-web, namespace: team-a }
spec:
  podSelector: { matchLabels: { app: api } }
  policyTypes: ["Ingress"]
  ingress:
    - from: [{ podSelector: { matchLabels: { app: web } } }]
      ports: [{ protocol: TCP, port: 8080 }]
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: allow-dns-egress, namespace: team-a }
spec:
  podSelector: {}
  policyTypes: ["Egress"]
  egress:
    - to:
        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: kube-system } }
          podSelector: { matchLabels: { k8s-app: kube-dns } }
      ports: [{ protocol: UDP, port: 53 }, { protocol: TCP, port: 53 }]
```

| Rule shape | Meaning |
|---|---|
| `- namespaceSelector` + `podSelector` in one item | AND — matching pods in matching namespaces |
| Two separate list items | OR — any pod in those namespaces, or matching pods in own namespace |
| `ipBlock` | CIDRs for external traffic; pod IPs behind SNAT may not match |
| No policy selects the pod | All traffic allowed in that direction |

- **CNI extensions** — `CiliumNetworkPolicy` (L7, FQDN egress), Calico `GlobalNetworkPolicy` (cluster-wide, ordered, explicit deny).
- **Enforcement point** — iptables/ipsets (Calico) or BPF programs on the pod veth (Cilium).

**Gotcha:** policies are allow-lists — once any policy selects a pod for a direction, that direction is default-deny except the union of allows; default-deny egress without the DNS rule breaks every lookup.

---

## Ingress and Gateway API

Ingress is an HTTP(S) routing spec with no built-in implementation — a controller (ingress-nginx, Traefik, AWS Load Balancer Controller) implements it. Gateway API is its role-oriented successor. Deep-dive: [Ingress and Gateway API](deep-dives/ingress-gateway-api.deep-dive.md).

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: web-ingress
  annotations: { nginx.ingress.kubernetes.io/rewrite-target: / }
spec:
  ingressClassName: nginx
  tls: [{ hosts: [app.example.com], secretName: app-tls }]
  rules:
    - host: app.example.com
      http:
        paths:
          - path: /api
            pathType: Prefix
            backend: { service: { name: api-service, port: { number: 80 } } }
```

```text
GatewayClass (infra provider) -> Gateway (cluster operator: listeners, TLS, allowedRoutes)
                                     ^ parentRefs
                 HTTPRoute / GRPCRoute / TLSRoute (app team, own namespace)
                                     -> backendRefs (Services, weighted)
```

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata: { name: api, namespace: team-a }
spec:
  parentRefs: [{ name: public-gw, namespace: infra }]
  hostnames: ["app.example.com"]
  rules:
    - matches: [{ path: { type: PathPrefix, value: /api } }]
      backendRefs:
        - { name: api-v1, port: 80, weight: 90 }
        - { name: api-v2, port: 80, weight: 10 }
```

| | Ingress | Gateway API |
|---|---|---|
| Roles | One object, one owner | GatewayClass / Gateway / Route split by persona |
| Protocols | HTTP(S) | HTTP, gRPC, TLS passthrough; TCP/UDP (Standard since v1.6) |
| Split, header match, rewrites | Controller annotations | Native fields and `filters` |
| Cross-namespace | Undefined | `parentRefs` + `allowedRoutes`; backends need `ReferenceGrant` |
| Status | Minimal `loadBalancer` field | Per-parent `Accepted` / `ResolvedRefs` / `Programmed` conditions |
| Portability | Low (annotation dialects) | High for core features |

- **Precedence** — exact path > longest prefix > method > header count > query params; ties go to the oldest Route.
- **TLS** — cert-manager issues certs for Ingress `tls` or Gateway listener `certificateRefs`.
- **Mesh (GAMMA)** — Routes with a `Service` as `parentRef` for east-west traffic.
- **ingress-nginx** - the community project is retired (best-effort maintenance ended in March 2026, no further fixes); migrate to Gateway API or another controller.

```bash
kubectl get gatewayclass,gateway,httproute,referencegrant -A
kubectl describe httproute api -n team-a     # status.parents[].conditions first
```

**Gotcha:** an HTTPRoute that does nothing usually shows `Accepted=False` (listener `allowedRoutes` excludes its namespace) or `ResolvedRefs=False` (missing `ReferenceGrant`) — read status before touching the controller.

---

## ConfigMaps and Secrets

| | ConfigMap | Secret |
|---|---|---|
| Purpose | Non-confidential config | Credentials, tokens, keys, TLS |
| Storage in etcd | Plaintext | Base64 — NOT encrypted unless encryption at rest is configured |
| Size limit | 1 MiB | 1 MiB |
| Consumption | Env vars, mounted files | Env vars, mounted files, `imagePullSecrets` |
| `immutable: true` | Supported | Supported — kubelet stops watching, less apiserver load |

```yaml
# kube-apiserver --encryption-provider-config
apiVersion: apiserver.config.k8s.io/v1
kind: EncryptionConfiguration
resources:
  - resources: ["secrets"]
    providers:
      - kms: { apiVersion: v2, name: cloud-kms, endpoint: unix:///var/run/kms.sock }
      - identity: {}
```

```bash
kubectl create secret generic db-credentials --from-literal=password=mysecret
kubectl get secret db-credentials -o jsonpath='{.data.password}' | base64 -d
```

- **External stores** — External Secrets Operator or Secrets Store CSI Driver sync from Vault, AWS Secrets Manager, GCP Secret Manager.

**Gotchas:**
- Base64 is encoding — anyone with `get secret` or etcd access reads it; enable encryption at rest (KMS v2) and restrict `list secrets`.
- Mounted ConfigMaps/Secrets refresh in ~1 min (kubelet sync), but the app must re-read; env vars and `subPath` mounts never update without a restart.
- `imagePullSecrets` must live in the pod's namespace.

---

## Storage PV PVC and CSI

Deep-dive: [storage and CSI internals](deep-dives/kubernetes-storage-csi-internals.deep-dive.md).

| Concept | Role |
|---|---|
| Volume | Pod-level storage definition (`emptyDir`, `configMap`, PVC reference …) |
| PersistentVolume (PV) | Cluster-scoped representation of real storage |
| PersistentVolumeClaim (PVC) | Namespaced request (size, mode, class); binds 1:1 to a PV |
| StorageClass | Template for dynamic provisioning via a CSI driver |
| VolumeAttachment | Volume attached to a node (CSI controller publish) |

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata: { name: gp3 }
provisioner: ebs.csi.aws.com
parameters: { type: gp3 }
reclaimPolicy: Delete
volumeBindingMode: WaitForFirstConsumer
allowVolumeExpansion: true
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata: { name: data-claim }
spec:
  accessModes: ["ReadWriteOnce"]
  storageClassName: gp3
  resources: { requests: { storage: 20Gi } }
```

```text
Controller plugin (Deployment)               Node plugin (DaemonSet)
  external-provisioner -> CreateVolume         NodeStageVolume   (format + global mount)
  external-attacher    -> ControllerPublish    NodePublishVolume (bind-mount into pod)
  external-resizer     -> ControllerExpand     NodeExpandVolume  (grow filesystem)
  external-snapshotter -> CreateSnapshot       node-driver-registrar -> kubelet
```

Lifecycle: PVC → provision PV → bind → pod scheduled → attach → stage → publish → container starts; teardown reverses it.

| StorageClass field | Values | Effect |
|---|---|---|
| `volumeBindingMode` | `Immediate` (default) / `WaitForFirstConsumer` | WFFC provisions in the zone where the pod lands |
| `reclaimPolicy` | `Delete` (dynamic default) / `Retain` | Whether deleting the PVC deletes the disk |
| `allowVolumeExpansion` | bool | PVC size increase allowed (never shrink) |
| `allowedTopologies` | zone labels | Restrict where volumes are created |
| `mountOptions` | list | Passed to mount on the node |

| Access mode | Meaning |
|---|---|
| ReadWriteOnce (RWO) | Read-write by one node — several pods on that node can share it |
| ReadOnlyMany (ROX) | Read-only by many nodes |
| ReadWriteMany (RWX) | Read-write by many nodes — NFS/EFS/CephFS; most block storage cannot |
| ReadWriteOncePod (RWOP) | Read-write by a single pod (GA 1.29) |

- **Snapshots** — `VolumeSnapshotClass` / `VolumeSnapshot` / `VolumeSnapshotContent`; restore or clone via PVC `dataSource`.
- **Expansion** — raise `spec.resources.requests.storage`; watch the `FileSystemResizePending` condition.
- **Ephemeral** — `emptyDir` (counts against ephemeral-storage), generic ephemeral volumes (PVC tied to pod lifetime), CSI inline volumes.
- **fsGroup** — recursive chown on each mount slows big volumes; `fsGroupChangePolicy: OnRootMismatch` avoids it.

```bash
kubectl describe pvc data-claim     # ProvisioningFailed, WaitForFirstConsumer events
kubectl get volumeattachments,csidrivers,csinodes
```

**Gotchas:**
- `Immediate` binding creates a zonal disk before scheduling — the pod can then only run in that zone (`volume node affinity conflict`); use `WaitForFirstConsumer`.
- RWO moves wait for detach; a dead node holding the attachment gives `Multi-Attach error` for ~6 min until force-detach.

---

## Namespaces and Resource Quotas

Namespaces scope names, RBAC, quotas, LimitRanges and policies — on their own they are not an isolation boundary (see [Multi-Tenancy Isolation Models](#multi-tenancy-isolation-models)).

```yaml
apiVersion: v1
kind: ResourceQuota
metadata: { name: team-quota, namespace: team-a }
spec:
  hard:
    requests.cpu: "20"
    requests.memory: 40Gi
    limits.memory: 80Gi
    pods: "50"
    requests.storage: 500Gi
    services.loadbalancers: "2"
---
apiVersion: v1
kind: LimitRange
metadata: { name: defaults, namespace: team-a }
spec:
  limits:
    - type: Container
      defaultRequest: { cpu: 100m, memory: 128Mi }
      default: { memory: 256Mi }
      max: { cpu: "4", memory: 8Gi }
```

| Object | Scope | Enforced at |
|---|---|---|
| ResourceQuota | Sum over a namespace | Admission — rejects the create |
| LimitRange | Per container/pod/PVC | Admission — injects defaults, checks min/max |

**Gotcha:** once a quota covers `requests.cpu`/`memory`, pods without those fields are rejected — ship a LimitRange with `defaultRequest` in the same change.

---

## Scheduling

The scheduler runs each queued pod through the scheduling framework — filter (feasibility), score (ranking), bind. Deep-dive: [scheduler internals](deep-dives/kubernetes-scheduler-internals.deep-dive.md).

```text
PreEnqueue -> QueueSort -> PreFilter -> Filter -> PostFilter (preemption if nothing fits)
           -> PreScore -> Score -> NormalizeScore -> Reserve -> Permit -> PreBind -> Bind
```

| Filter plugin | Rejects node when |
|---|---|
| `NodeResourcesFit` | Requests exceed allocatable minus already-requested |
| `TaintToleration` | Untolerated `NoSchedule`/`NoExecute` taint |
| `NodeAffinity` | Required affinity / `nodeSelector` mismatch |
| `VolumeBinding` / `VolumeZone` | PV topology does not match the node's zone |
| `PodTopologySpread` | `DoNotSchedule` constraint would exceed `maxSkew` |
| `InterPodAffinity` | Required (anti-)affinity violated |

```yaml
spec:
  affinity:
    nodeAffinity:
      requiredDuringSchedulingIgnoredDuringExecution:
        nodeSelectorTerms:
          - matchExpressions: [{ key: node-type, operator: In, values: ["compute-optimized"] }]
    podAntiAffinity:
      preferredDuringSchedulingIgnoredDuringExecution:
        - weight: 100
          podAffinityTerm:
            labelSelector: { matchLabels: { app: web } }
            topologyKey: kubernetes.io/hostname
  topologySpreadConstraints:
    - maxSkew: 1
      topologyKey: topology.kubernetes.io/zone
      whenUnsatisfiable: DoNotSchedule
      labelSelector: { matchLabels: { app: web } }
      matchLabelKeys: ["pod-template-hash"]
  tolerations: [{ key: dedicated, operator: Equal, value: gpu, effect: NoSchedule }]
  priorityClassName: high-priority
```

| | Node Affinity | Taints + Tolerations |
|---|---|---|
| Direction | Pod requires/prefers node properties | Node repels pods that do not tolerate it |
| Default | Pods without affinity go anywhere | Pods without toleration cannot land on the tainted node |
| Typical use | "Run on nodes with label X" | "Reserve these nodes for workload Y" |
| Dedicated nodes | Attracts the owner | Repels everyone else — use both |

| Taint effect | Effect |
|---|---|
| `NoSchedule` | New pods without toleration not scheduled |
| `PreferNoSchedule` | Soft version |
| `NoExecute` | Also evicts running pods without toleration (after `tolerationSeconds`) |

- **Topology spread** — `maxSkew` caps the difference in matching pods between domains; `matchLabelKeys: [pod-template-hash]` spreads each rollout revision on its own.
- **Preemption** — if nothing fits, PostFilter evicts lower-priority pods (PDBs best-effort) and sets `status.nominatedNodeName`.
- **Scale** — `percentageOfNodesToScore` stops filtering early on large clusters; `spec.schedulerName` selects another scheduler or profile.

```bash
kubectl get events -A --field-selector reason=FailedScheduling
# "0/12 nodes are available: 3 Insufficient cpu, 9 node(s) had untolerated taint ..."
```

**Gotcha:** required affinity is checked only at scheduling — removing a node label does not evict running pods; and "Insufficient cpu" counts per-node reasons, not proof that the cluster is full.

---

## Health Probes

| Probe | Purpose | Failure consequence |
|---|---|---|
| `livenessProbe` | Is the process functional? | Container restarted |
| `readinessProbe` | Can it serve traffic now? | Removed from EndpointSlices, not restarted |
| `startupProbe` | Has startup finished? | Holds off liveness/readiness; failing past threshold kills the container |

```yaml
livenessProbe:  { httpGet: { path: /healthz, port: 8080 }, periodSeconds: 10, failureThreshold: 3 }
readinessProbe: { httpGet: { path: /ready, port: 8080 }, periodSeconds: 5 }
startupProbe:   { httpGet: { path: /healthz, port: 8080 }, periodSeconds: 10, failureThreshold: 30 }  # 300 s budget
```

- **Defaults** — `periodSeconds` 10, `timeoutSeconds` 1, `failureThreshold` 3, `successThreshold` 1 (must be 1 for liveness/startup).
- **Handlers** — `httpGet`, `tcpSocket`, `exec`, `grpc`.

**Gotchas:**
- Liveness that checks dependencies, or reuses readiness's endpoint with tight timing, causes restart storms under load — liveness = "deadlocked?", readiness = "can serve well now?".
- Without a `startupProbe`, slow starters (JVM warm-up, cache preload) are killed by liveness before they finish.

---

## Resource Requests Limits and QoS

Requests and limits are unrelated mechanisms — requests drive scheduling and CPU weight; limits are runtime caps enforced by cgroups. Deep-dive: [resource management and QoS](deep-dives/kubernetes-resource-management-qos.deep-dive.md).

```yaml
resources:
  requests: { cpu: 250m, memory: 256Mi, ephemeral-storage: 1Gi }
  limits:   { memory: 512Mi }      # CPU limit omitted on purpose — see gotcha
```

| Resource | Request does | Limit does | Exceeding the limit |
|---|---|---|---|
| CPU | Scheduler reservation + `cpu.weight` share | CFS quota per 100 ms period | Throttled (latency), never killed |
| Memory | Scheduler reservation, eviction ranking | cgroup `memory.max` | OOM-killed (exit 137, `OOMKilled`) |
| Ephemeral storage | Scheduler reservation | kubelet monitors usage | Pod evicted |

| QoS class | Condition | `oom_score_adj` | Eviction order |
|---|---|---|---|
| Guaranteed | requests == limits for CPU and memory on every container | -997 | Last |
| Burstable | Some request/limit set, not Guaranteed | 3–999 (by request size) | Middle |
| BestEffort | No requests/limits | 1000 | First |

```text
Allocatable = Capacity - kube-reserved - system-reserved - eviction-threshold
```

| kubelet hard eviction default | Value |
|---|---|
| `memory.available` | < 100Mi |
| `nodefs.available` | < 10% |
| `imagefs.available` | < 15% |
| `nodefs.inodesFree` | < 5% |

- **Eviction ranking** — pods using more than their request first, then by PriorityClass, then by usage above request.
- **PriorityClass** — `value` sets preemption and eviction order; built-ins `system-cluster-critical`, `system-node-critical`; `preemptionPolicy: Never` queue-jumps without evicting.
- **LimitRange / ResourceQuota** — defaults and namespace totals, see [Namespaces and Resource Quotas](#namespaces-and-resource-quotas).
- **In-place resize** - `resize` subresource changes requests/limits without restart (GA 1.35), per `resizePolicy`.

```bash
kubectl get pod <pod> -o jsonpath='{.status.qosClass}'
kubectl describe node <node> | grep -A8 "Allocated resources"
# PromQL throttle ratio: container_cpu_cfs_throttled_periods_total / container_cpu_cfs_periods_total
```

**Gotchas:**
- Low CPU limits throttle multi-threaded apps within a 100 ms period even at low average usage — many teams set CPU requests and no CPU limit.
- Memory limit far above the request lets the node overcommit — pods are OOM-killed or evicted while `kubectl top node` looks half empty.

---

## Autoscaling HPA VPA and Node Autoscalers

Three dimensions — replicas (HPA/KEDA), per-pod size (VPA), node count (Cluster Autoscaler/Karpenter). Deep-dive: [autoscaling HPA, VPA, Karpenter](deep-dives/autoscaling-hpa-vpa-karpenter.deep-dive.md).

| | HPA | VPA | Cluster Autoscaler | Karpenter |
|---|---|---|---|---|
| Scales | Replica count | Requests/limits | Node groups (ASG/MIG) | Individual nodes, any instance type |
| Trigger | Metric vs target | Usage history | Unschedulable pods; underused nodes | Unschedulable pods; consolidation |
| Shape choice | — | — | Pre-defined per group | Best-fit per pending batch |
| Restart needed | No | Yes (except in-place resize) | — | — |

```text
desiredReplicas = ceil(currentReplicas * currentMetricValue / targetValue)
```

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata: { name: web-hpa }
spec:
  scaleTargetRef: { apiVersion: apps/v1, kind: Deployment, name: web }
  minReplicas: 2
  maxReplicas: 10
  metrics:
    - type: Resource
      resource: { name: cpu, target: { type: Utilization, averageUtilization: 70 } }  # % of REQUEST
  behavior:
    scaleDown:
      stabilizationWindowSeconds: 300
      policies: [{ type: Percent, value: 50, periodSeconds: 60 }]
```

| HPA parameter | Default |
|---|---|
| Sync period | 15 s |
| Tolerance | 0.1 (no action within ±10%) |
| Scale-down / scale-up stabilization | 300 s / 0 s |
| Metric types | `Resource`, `ContainerResource`, `Pods`, `Object`, `External` |

- **KEDA** — event-driven (queue depth, Kafka lag), feeds HPA via External metrics, can scale to zero.
- **VPA** - recommender (usage histograms) → updater (evicts) → admission controller (rewrites requests); `updateMode` `Off` / `Initial` / `Recreate` / `InPlaceOrRecreate` / `InPlace` (alpha) (`Auto` is deprecated).

| Cluster Autoscaler behavior | Default / trigger |
|---|---|
| Scale-up | Pending pods that would fit a simulated node of some group |
| Scale-down candidate | Node requests < 50% of allocatable (`--scale-down-utilization-threshold`) |
| Unneeded time | 10 min (`--scale-down-unneeded-time`) |
| Blockers | PDB violation, bare pods, local storage, `cluster-autoscaler.kubernetes.io/safe-to-evict: "false"`, kube-system pods without PDB |

```yaml
apiVersion: karpenter.sh/v1
kind: NodePool
metadata: { name: default }
spec:
  template:
    spec:
      nodeClassRef: { group: karpenter.k8s.aws, kind: EC2NodeClass, name: default }
      requirements:
        - { key: karpenter.sh/capacity-type, operator: In, values: ["spot", "on-demand"] }
      expireAfter: 720h
  disruption:
    consolidationPolicy: WhenEmptyOrUnderutilized
    consolidateAfter: 1m
    budgets: [{ nodes: "10%" }]
  limits: { cpu: "1000" }
```

- **Karpenter disruption** — consolidation, drift (NodePool/NodeClass changed), expiration; blocked per pod by `karpenter.sh/do-not-disrupt: "true"` and by PDBs.
- **Spot interruption** — drained ahead of reclaim when the interruption queue is configured.

```bash
kubectl describe hpa web-hpa      # ScalingActive, AbleToScale, metric errors
kubectl -n kube-system logs deploy/cluster-autoscaler | grep -i scale
kubectl get nodepools,nodeclaims
```

**Gotchas:**
- HPA and VPA on the same CPU/memory metric fight — VPA changes the request HPA divides by; use VPA `Off` beside HPA, or HPA on custom metrics.
- Pods without requests make HPA utilization undefined (`missing request for cpu`) and let node autoscalers pack blindly.

---

## Pod Disruption Budgets

A PDB limits simultaneous voluntary disruptions through the eviction API — drains, autoscaler scale-down, Karpenter consolidation. It does not cover node crashes, OOM kills or hardware failure.

```yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata: { name: web-pdb }
spec:
  maxUnavailable: 1                          # or minAvailable: 2
  unhealthyPodEvictionPolicy: AlwaysAllow
  selector: { matchLabels: { app: web } }
```

| Setting | Effect |
|---|---|
| `minAvailable` | Pods that must stay available (number or %) |
| `maxUnavailable` | Pods that may be down; scales with replicas — preferred |
| `unhealthyPodEvictionPolicy: AlwaysAllow` | Drains may evict pods that are already unhealthy |
| `kubectl delete pod` | Bypasses PDB — only the eviction API honors it |
| `kubectl get pdb -A` | `ALLOWED DISRUPTIONS = 0` means drains will block |

**Gotcha:** `minAvailable` equal to replicas, or a single replica with `minAvailable: 1`, blocks every drain and upgrade with "cannot evict pod as it would violate the pod's disruption budget."

---

## Cost and Capacity Optimization

Track three numbers per resource — allocatable, requested, used — and two ratios. Deep-dive: [cost and capacity optimization](deep-dives/kubernetes-cost-and-capacity-optimization.deep-dive.md).

| Ratio | Formula | Waste it reveals |
|---|---|---|
| Allocation (bin-packing) | sum(requests) / sum(allocatable) | Stranded node capacity nobody reserved |
| Request efficiency | sum(usage) / sum(requests) | Over-requested pods — reserved but idle |

| Lever | Mechanism | Trade-off |
|---|---|---|
| Rightsize requests | VPA recommendations, p95 usage | Too tight → throttling/OOM |
| Node shape | Fewer, larger nodes = less per-node overhead | Bigger blast radius, slower drains |
| Spot capacity | Diverse instance types, PDBs, interruption handling | Reclaimed with short notice (2 min on AWS) |
| Consolidation | Karpenter `WhenEmptyOrUnderutilized`, CA scale-down | Pod churn |
| Scheduler scoring | `NodeResourcesFit` with `MostAllocated` | Less headroom per node |
| Chargeback | Quota + ownership labels; cost by requests (OpenCost) | Teams optimize requests, not usage |
| Zombie cleanup | Released PVs, orphaned LBs, idle namespaces | Needs ownership labels to act safely |

```bash
kubectl get pv | grep -E "Released|Available"              # paid disks with no claim
kubectl get svc -A --field-selector spec.type=LoadBalancer
```

> **Key insight:** the bill follows requests, not usage — a node is full when requests fill it, even at 10% CPU.

**Gotcha:** blanket `do-not-disrupt` / `safe-to-evict: "false"` annotations and strict PDBs silently disable consolidation — cost grows while utilization dashboards look fine.

---

## RBAC

RBAC binds subjects (users, groups, ServiceAccounts) to verbs on resources — namespaced (Role/RoleBinding) or cluster-wide (ClusterRole/ClusterRoleBinding). It is allow-only; there are no deny rules.

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: { namespace: team-a, name: pod-reader }
rules:
  - { apiGroups: [""], resources: ["pods", "pods/log"], verbs: ["get", "list", "watch"] }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: read-pods, namespace: team-a }
subjects: [{ kind: ServiceAccount, name: ci-deployer, namespace: team-a }]
roleRef: { kind: Role, name: pod-reader, apiGroup: rbac.authorization.k8s.io }
```

| Binding | Scope of granted rules |
|---|---|
| Role + RoleBinding | That namespace |
| ClusterRole + ClusterRoleBinding | Whole cluster, incl. cluster-scoped resources |
| ClusterRole + RoleBinding | ClusterRole's rules, limited to the RoleBinding's namespace |

- **Aggregated ClusterRoles** — `aggregationRule` merges roles labelled e.g. `rbac.authorization.k8s.io/aggregate-to-view: "true"`.
- **ServiceAccount tokens** — projected, audience-bound, time-limited (`kubectl create token <sa>`); legacy Secret tokens are no longer auto-created.

```bash
kubectl auth can-i create deployments --as=system:serviceaccount:team-a:ci-deployer -n team-a
kubectl auth can-i --list --as=system:serviceaccount:team-a:ci-deployer -n team-a
kubectl auth whoami
```

**Gotcha:** `roleRef` is immutable — repointing a binding means delete and recreate; and binding a ClusterRole is not cluster-wide unless it is a ClusterRoleBinding.

---

## Pod Security Standards and Admission

PodSecurityPolicy was removed in 1.25; built-in Pod Security Admission (PSA) enforces the Pod Security Standards (PSS) per namespace via labels. Deep-dive: [Pod Security Standards](deep-dives/pod-security-standards.deep-dive.md).

| Profile | Intent | Key checks |
|---|---|---|
| `privileged` | No restrictions | — |
| `baseline` | Block known escalations | No `privileged`, hostNetwork/PID/IPC, hostPath, hostPorts, dangerous added caps |
| `restricted` | Hardened | baseline + `runAsNonRoot: true`, `allowPrivilegeEscalation: false`, drop `ALL` (only `NET_BIND_SERVICE` addable), seccomp `RuntimeDefault`/`Localhost`, restricted volume types |

| Namespace label | Effect |
|---|---|
| `pod-security.kubernetes.io/enforce: restricted` | Reject violating pods |
| `pod-security.kubernetes.io/audit: restricted` | Audit-log annotation only |
| `pod-security.kubernetes.io/warn: restricted` | Client warning only |
| `pod-security.kubernetes.io/enforce-version: v1.31` | Pin the check set to a version |

```yaml
securityContext:                 # container-level, passes "restricted"
  runAsNonRoot: true
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  capabilities: { drop: ["ALL"] }
  seccompProfile: { type: RuntimeDefault }
```

```bash
kubectl label ns team-a pod-security.kubernetes.io/enforce=restricted --dry-run=server --overwrite
# server dry-run lists existing pods that would violate the profile
```

- **Scope** — enforce applies to pods; warn and audit also evaluate workload templates (Deployments, Jobs).
- **Exemptions** — usernames, runtimeClasses, namespaces in the apiserver `AdmissionConfiguration`.

**Gotcha:** enforce rejects pods, not Deployments — the Deployment is accepted and its ReplicaSet silently fails to create pods; roll out `warn` + `audit` first.

---

## Admission Control and Policy Engines

Admission runs after authn/authz and before persistence — mutating, then schema validation, then validating. Deep-dive: [admission control and webhooks](deep-dives/admission-control-webhooks.deep-dive.md).

| Mechanism | Language | Typical use |
|---|---|---|
| Built-in plugins | Compiled in | `NamespaceLifecycle`, `LimitRanger`, `ResourceQuota`, `PodSecurity` |
| MutatingAdmissionWebhook | Any HTTPS service | Sidecar injection, defaults |
| ValidatingAdmissionWebhook | Any HTTPS service | Custom deny rules |
| ValidatingAdmissionPolicy | CEL, in-process (GA 1.30) | Simple validations without a webhook |
| OPA Gatekeeper | Rego (`ConstraintTemplate` + Constraint) | Org policy, audit of existing objects |
| Kyverno | CEL policies in YAML | Validating / Mutating / Generating / ImageValidating policy types |

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingWebhookConfiguration
metadata: { name: policy-webhook }
webhooks:
  - name: validate.policy.example.com
    failurePolicy: Fail
    timeoutSeconds: 5
    sideEffects: None
    admissionReviewVersions: ["v1"]
    namespaceSelector:
      matchExpressions:
        - { key: kubernetes.io/metadata.name, operator: NotIn, values: ["kube-system", "policy-system"] }
    rules:
      - { apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE", "UPDATE"], resources: ["pods"] }
    clientConfig: { service: { name: policy-webhook, namespace: policy-system, path: /validate } }
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata: { name: require-team-label }
spec:
  failurePolicy: Fail
  matchConstraints:
    resourceRules:
      - { apiGroups: ["apps"], apiVersions: ["v1"], operations: ["CREATE", "UPDATE"], resources: ["deployments"] }
  validations:
    - expression: "has(object.metadata.labels) && 'team' in object.metadata.labels"
      message: "label 'team' is required"
```

A `ValidatingAdmissionPolicyBinding` with `validationActions: [Deny]` (or `Warn`, `Audit`) activates the policy.

| Webhook field | Default | Why it matters |
|---|---|---|
| `failurePolicy` | `Fail` | Webhook down → matching requests rejected |
| `timeoutSeconds` | 10 (max 30) | Adds directly to request latency |
| `namespaceSelector` / `objectSelector` | Match all | Exclude the webhook's own namespace and kube-system |
| `reinvocationPolicy` | `Never` | `IfNeeded` re-runs mutators after later mutations |
| `matchPolicy` | `Equivalent` | Also catches the resource via other API versions |

```bash
kubectl get validatingwebhookconfigurations,mutatingwebhookconfigurations
kubectl get validatingadmissionpolicies,validatingadmissionpolicybindings
```

**Gotcha:** a `failurePolicy: Fail` webhook matching pods in its own namespace deadlocks — its pods die, no replacement can be admitted, and pod creation stops until the configuration is removed.

---

## Security Hardening and CIS

The CIS Kubernetes Benchmark is the common checklist; tooling automates it. Deep-dive: [security hardening and CIS](deep-dives/kubernetes-security-hardening-cis.deep-dive.md).

| Surface | Controls |
|---|---|
| Control plane | `--anonymous-auth=false`, RBAC + Node authorizer, audit policy, encryption at rest, etcd mTLS, private API endpoint |
| kubelet | `authentication.anonymous.enabled: false`, `authorization.mode: Webhook`, read-only port 10255 off, cert rotation |
| RBAC | Least privilege, no wildcards, review the dangerous verbs below |
| Workloads | PSA `restricted`, non-root, read-only rootfs, drop caps, seccomp, `automountServiceAccountToken: false` |
| Network | Default-deny NetworkPolicies; block instance metadata (169.254.169.254) or enforce IMDSv2 hop limit |
| Supply chain | Signed images (cosign/Sigstore), digest pinning, allowed registries via admission, SBOM + scanning |
| Runtime | Falco/Tetragon detections, audit-log alerting |

| Permission | Why it is effectively escalation |
|---|---|
| `create pods` (or workloads) | Mount any ServiceAccount in the namespace; hostPath/privileged if PSA allows |
| `get/list secrets` | Read every SA token and credential in scope |
| `escalate`, `bind` on roles | Grant permissions you do not hold |
| `impersonate` | Act as any user/group, incl. `system:masters` |
| `nodes/proxy` | Direct kubelet API — exec into any pod on the node |
| `patch` webhook configurations | Intercept or disable admission |

```bash
kube-bench run --targets node        # CIS node checks
trivy k8s --report summary           # misconfig + vulnerability scan
```

**Gotcha:** `create pods` in a namespace is close to "every secret its ServiceAccounts can reach" — treat it as privileged, not a developer default.

---

## Multi-Tenancy Isolation Models

Isolation is a spectrum from shared namespaces to separate clusters. Deep-dive: [multi-tenancy isolation models](deep-dives/multi-tenancy-isolation-models.deep-dive.md).

| Model | Isolation | Cost / ops | Weak point |
|---|---|---|---|
| Namespace per tenant (soft) | RBAC, quota, LimitRange, NetPol, PSA | Lowest | Shared kernel and cluster-scoped objects (CRDs, webhooks) |
| + sandboxed runtime | gVisor/Kata via `RuntimeClass` | Medium; perf overhead | Shared control plane |
| Virtual cluster (vcluster) | Own apiserver per tenant, pods synced to host | Medium | Shared nodes unless combined with node isolation |
| Dedicated node pools | Taints + affinity per tenant | Medium; worse bin-packing | Shared control plane |
| Cluster per tenant (hard) | Full | Highest; fleet tooling needed | Sprawl, upgrade burden |

**Soft multi-tenancy baseline per namespace:**

1. RoleBinding to the tenant group only — no ClusterRoleBinding.
2. ResourceQuota + LimitRange defaults.
3. Default-deny NetworkPolicy + explicit allows.
4. PSA `restricted` (or `baseline`) enforce label.
5. Admission policy for registries, required labels, no `hostPath`.

**Gotcha:** one namespace without a ResourceQuota is enough for a noisy neighbor to starve the rest — and namespaces never protect against a container escape on a shared kernel.

---

## Custom Resources and Operators

A CRD extends the API with a schema; an operator is a controller with domain logic (failover, backups, upgrades) for that type. Deep-dive: [CRDs and operators](deep-dives/custom-resource-definitions-and-operators.deep-dive.md).

```yaml
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata: { name: backups.example.com }
spec:
  group: example.com
  scope: Namespaced
  names: { plural: backups, singular: backup, kind: Backup, shortNames: [bk] }
  versions:
    - name: v1
      served: true
      storage: true
      subresources: { status: {} }
      additionalPrinterColumns: [{ name: Phase, type: string, jsonPath: .status.phase }]
      schema:
        openAPIV3Schema:
          type: object
          properties:
            spec:
              type: object
              required: [schedule]
              properties:
                schedule: { type: string }
                retentionDays: { type: integer, minimum: 1 }
            status: { type: object, x-kubernetes-preserve-unknown-fields: true }
```

| Concept | Mechanics |
|---|---|
| Structural schema | Required in `apiextensions.k8s.io/v1`; unknown fields pruned |
| CEL validation | `x-kubernetes-validations` rules inside the schema |
| `status` subresource | Spec and status written separately; only spec changes bump `generation` |
| Versions | Many `served`, exactly one `storage`; conversion `None` or `Webhook` |
| Conditions | `status.conditions[]` with `type`, `status`, `reason`, `observedGeneration` |
| Frameworks | controller-runtime / kubebuilder, Operator SDK |

- **Reconcile rules** — idempotent, level-triggered, write status not spec, set ownerReferences, use finalizers for external cleanup.
- **Concurrent reconciles** — writers race on `resourceVersion`; the loser gets `409 Conflict` and requeues.
- **Operator vs controller** — operator when the domain has Day-2 logic; a plain controller for glue.

```bash
kubectl get crds
kubectl explain backups.spec --api-version=example.com/v1
```

**Gotcha:** a CRD without a running controller is inert — objects store, nothing happens; deleting a CRD deletes every resource of that type cluster-wide.

---

## Backup and Disaster Recovery

Back up cluster state (objects) and data (volumes) separately. GitOps rebuilds most objects; data needs real backups. Deep-dive: [backup and DR with Velero](deep-dives/kubernetes-backup-and-dr-velero.deep-dive.md).

| What | How | Restores |
|---|---|---|
| etcd snapshot | `etcdctl snapshot save` (self-managed only) | Whole cluster to a point in time, same cluster |
| Velero object backup | Reads via apiserver, JSON to object storage | Namespaces/resources into same or another cluster |
| Velero CSI snapshots | `VolumeSnapshot` via CSI driver | Fast; same region/provider |
| Velero file-system backup | Kopia via node agent | Portable across providers; slower |
| GitOps repo | Argo CD / Flux re-sync | Manifests, not data or runtime state |

```bash
etcdctl snapshot save /backup/etcd-2026-11-30.db --endpoints=https://127.0.0.1:2379 \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt --cert=/etc/kubernetes/pki/etcd/server.crt \
  --key=/etc/kubernetes/pki/etcd/server.key
etcdutl snapshot status /backup/etcd-2026-11-30.db -w table
velero backup create ns-team-a --include-namespaces team-a --snapshot-volumes --ttl 720h
velero schedule create daily --schedule="0 3 * * *" --include-namespaces team-a --ttl 168h
velero restore create --from-backup ns-team-a --namespace-mappings team-a:team-a-restore
```

```yaml
metadata:                         # pod annotations: app-consistent backup
  annotations:
    pre.hook.backup.velero.io/container: postgres
    pre.hook.backup.velero.io/command: '["/bin/sh","-c","psql -c CHECKPOINT"]'
    backup.velero.io/backup-volumes: data      # opt-in file-system backup
```

| Velero object | Role |
|---|---|
| `BackupStorageLocation` | Bucket for object JSON and FS backups |
| `VolumeSnapshotLocation` | Provider snapshot config |
| `Backup` / `Schedule` | One-off / cron backups; default TTL 720h |
| `Restore` | Skips existing objects by default; `--existing-resource-policy=update` overwrites |

- **RTO** — GitOps rebuild + data restore is usually faster and cleaner than a full etcd restore; managed control planes give no etcd access anyway.
- **Test** — restore into a scratch cluster on a schedule; an unrestored backup is unverified.

**Gotcha:** crash-consistent snapshots of a running database can be unrestorable — use pre-hooks (freeze/checkpoint) or the database's own backup tooling.

---

## Cluster Upgrades

Upgrade one minor version at a time — control plane first, then add-ons, then nodes. Deep-dive: [upgrade strategies](deep-dives/kubernetes-upgrade-strategies.deep-dive.md).

| Component | Allowed skew vs kube-apiserver |
|---|---|
| kube-apiserver (HA peers) | ±1 minor during upgrade |
| controller-manager, scheduler | Same or 1 minor older |
| kubelet, kube-proxy | Same or up to 3 minor older (1.28+), never newer |
| kubectl | ±1 minor |

1. Back up (etcd snapshot / Velero); read the changelog "Urgent Upgrade Notes".
2. Find deprecated APIs in use; migrate manifests, Helm charts, CRs.
3. Upgrade control plane — etcd (self-managed), apiserver, then controller-manager/scheduler.
4. Upgrade version-bound add-ons — CNI, CSI, CoreDNS, kube-proxy, autoscaler.
5. Upgrade node pools — surge/replace or blue-green.

| Node strategy | Mechanics | Trade-off |
|---|---|---|
| Surge / rolling replace | New node up, cordon + drain old, delete | Needs headroom; PDBs gate pace |
| Blue-green node group | New group, move workloads, delete old | Fast rollback; double capacity briefly |
| In-place | Upgrade kubelet on existing nodes | No extra capacity; drift, snowflakes |

| Removed in | APIs |
|---|---|
| 1.16 | `extensions/v1beta1` Deployments/DaemonSets/ReplicaSets |
| 1.22 | `networking.k8s.io/v1beta1` Ingress, `apiextensions.k8s.io/v1beta1` CRD, admissionregistration `v1beta1` |
| 1.25 | PodSecurityPolicy, `batch/v1beta1` CronJob, `policy/v1beta1` PDB |

```bash
kubectl get --raw /metrics | grep apiserver_requested_deprecated_apis
pluto detect-helm -o wide                                  # or kubent
kubectl drain <node> --ignore-daemonsets --delete-emptydir-data
kubectl convert -f old.yaml --output-version apps/v1       # kubectl-convert plugin
```

**Gotcha:** removed APIs break what the cluster no longer shows — Helm release secrets still referencing a removed version block `helm upgrade` even after live objects were converted.

---

## kubectl Essentials

```bash
kubectl get pods -o wide --watch
kubectl describe pod <pod>                                # events, conditions — first diagnostic
kubectl logs <pod> -c <container> --previous              # previous crashed instance
kubectl logs -l app=web --all-containers --since=10m
kubectl debug <pod> -it --image=busybox:1.36 --target=<container>   # ephemeral container, distroless-safe
kubectl debug node/<node> -it --image=busybox:1.36        # node shell, host fs at /host
kubectl events --for pod/<pod> --watch
kubectl get events -A --sort-by=.lastTimestamp
kubectl top pods --containers; kubectl top nodes          # needs metrics-server
kubectl apply -f manifest.yaml --dry-run=server           # full admission chain, nothing persisted
kubectl diff -f manifest.yaml
kubectl get pods -A --field-selector=status.phase!=Running
kubectl explain deployment.spec.strategy --recursive
```

| Flag / pattern | Use |
|---|---|
| `-o jsonpath=` / `-o custom-columns=` | Extract fields without jq |
| `--field-selector` | Server-side filter (`status.phase`, `spec.nodeName`) |
| `-l` / `--selector` | Label filter |
| `--as=` / `--as-group=` | Impersonate to test RBAC |
| `-v=6` … `-v=9` | Show HTTP calls to the apiserver |

**Gotcha:** `kubectl exec` fails on distroless images — use `kubectl debug --target` to share the container's process namespace.

---

## Troubleshooting Framework

Work bottom-up and stop at the first layer with evidence of failure. Deep-dive: [troubleshooting](deep-dives/kubernetes-troubleshooting.deep-dive.md).

| Layer | Symptom | First check |
|---|---|---|
| 1. Scheduling | `Pending`, no node | `FailedScheduling` reasons; quota; PVC binding |
| 2. Capacity | `Pending`, autoscaler idle | CA/Karpenter logs, group max, instance availability |
| 3. Start | `ContainerCreating`, `ImagePullBackOff`, `CreateContainerConfigError` | Events: image auth, CNI IPs, CSI attach/mount, missing ConfigMap/Secret |
| 4. Run | `CrashLoopBackOff`, `OOMKilled` | `logs --previous`, `lastState.terminated.reason`, probes |
| 5. Pod network | Pod→pod timeouts | NetworkPolicy, CNI agent, MTU, conntrack |
| 6. Service/DNS | Resolves but no connection; NXDOMAIN | EndpointSlices, selector, `targetPort`, CoreDNS, `ndots` |
| 7. App | Errors behind healthy infra | Dependencies, config, readiness semantics |

| Exit code / reason | Meaning |
|---|---|
| 0 | Clean exit — check `restartPolicy` and command |
| 1 | Application error |
| 126 / 127 | Command not executable / not found |
| 137 | SIGKILL — OOM kill or kill after grace period |
| 143 | SIGTERM — normal termination |
| `CreateContainerConfigError` | Referenced ConfigMap/Secret/key missing |

**Cluster-wide triage:**

1. `kubectl get nodes` — NotReady, pressure conditions.
2. `kubectl get pods -n kube-system` — CoreDNS, CNI, CSI, kube-proxy.
3. `kubectl get --raw='/readyz?verbose'` — apiserver and etcd checks.
4. Recent changes — webhooks, NetworkPolicies, node pool or add-on upgrades.

**Gotcha:** many "network" failures are an empty EndpointSlice, a wrong `targetPort` or a failing readiness probe — confirm endpoints before walking CNI layers.

---

## Common Production Failure Patterns

| Pattern | Cause | Fix / prevention |
|---|---|---|
| CrashLoopBackOff from probes | Aggressive liveness on a slow or loaded app | `startupProbe`; separate liveness/readiness semantics |
| Pending from fragmentation | Aggregate capacity exists, no single node fits | Larger nodes, autoscaler, smaller requests |
| ImagePullBackOff | Missing/expired `imagePullSecrets`, registry rate limits | Pull-through cache, authenticated pulls |
| Service to nothing | Selector typo / label mismatch | Check EndpointSlices early |
| Stuck `Terminating` | Finalizer whose controller is gone | Reinstall controller; last resort `kubectl patch ... -p '{"metadata":{"finalizers":[]}}' --type=merge` |
| Cluster-wide slowness | etcd disk latency or DB size; APF throttling | etcd fsync metrics, defrag, find chatty clients |
| Drains hang | PDB with 0 allowed disruptions, `do-not-disrupt` | `maxUnavailable` PDBs, fix unhealthy pods |
| No pods admitted | Webhook down with `failurePolicy: Fail` | Exclude own namespace + kube-system; HA webhook |
| Latency at low CPU | Tight CPU limits, CFS throttling | Remove/raise CPU limits, watch throttle ratio |
| Evictions on "half-empty" node | Burstable pods above requests, memory pressure | Realistic requests, memory limit = request |
| Zonal PV stuck | `Immediate` binding, zone mismatch | `WaitForFirstConsumer` StorageClass |
| Upgrade breaks deploys | Removed API in charts/Helm release state | Pre-upgrade deprecated-API scan |
| Intermittent DNS timeouts | conntrack races, `ndots:5`, under-scaled CoreDNS | NodeLocal DNSCache, trailing-dot FQDNs, scale CoreDNS |

**Gotcha:** most cluster-wide incidents trace to a shared dependency — etcd, a webhook, CoreDNS or the CNI — so check those before individual workloads.
