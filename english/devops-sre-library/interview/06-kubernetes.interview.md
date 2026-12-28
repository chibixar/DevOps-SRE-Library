# Interview: Kubernetes

Tap a question to reveal the answer. Say your answer out loud first.

Source: [`kubernetes.md`](../06-kubernetes/kubernetes.md)

---

## Warm-up

> [!question]- 1. What are the control plane components and what does each do?
> The control plane stores desired state and drives the cluster toward it.
>
> - `kube-apiserver`: the front door. It authenticates, authorizes, admits, validates and persists objects, and serves watches. It is the only component that talks to etcd.
> - `etcd`: a Raft-replicated key-value store holding all cluster state.
> - `kube-scheduler`: picks a node for every pod that has no `spec.nodeName`.
> - `kube-controller-manager`: runs the core control loops (Deployment, ReplicaSet, Node, Job, EndpointSlice, garbage collection).
> - `cloud-controller-manager`: cloud-specific loops such as load balancers, routes and node lifecycle.
>
> The apiserver is stateless and runs active-active behind a load balancer. The scheduler and controller managers run active/standby through a `Lease`.
>
> A useful point to add: if the apiserver goes down, running pods keep running because the kubelet holds what it already has, but nothing can change, reschedule or heal across nodes.
>
> **Follow-up:** *What runs on a worker node?* Kubelet, a CRI runtime such as containerd or CRI-O, a CNI plugin, and kube-proxy or an eBPF replacement.

> [!question]- 2. What happens when you run `kubectl apply` on a Deployment?
> The object is stored first, and then a chain of independent controllers reacts to it.
>
> 1. The apiserver authenticates, authorizes, runs mutating admission, validates the schema, runs validating admission and writes to etcd.
> 2. The Deployment controller sees it through a watch and creates a ReplicaSet.
> 3. The ReplicaSet controller creates Pods.
> 4. The scheduler assigns each pod to a node.
> 5. The kubelet on that node attaches volumes, asks the runtime to create the sandbox (which calls CNI), pulls images and starts containers.
> 6. When readiness passes, the EndpointSlice controller adds the pod to Services.
>
> `apply` returning success only means the Deployment was stored. A quota or Pod Security rejection happens later, when pods are created, and shows up as events on the ReplicaSet.
>
> **Follow-up:** *Do the controllers call each other?* No. They only watch and write objects through the apiserver.

> [!question]- 3. What is a Pod, and why not schedule containers directly?
> A Pod is the smallest deployable unit: one or more containers that are always scheduled together on one node and share a network namespace and volumes.
>
> They have one IP, reach each other over `localhost`, and can share IPC and files. That models tightly coupled helpers: a log shipper, a mesh proxy or an init step that prepares data. Each container still has its own filesystem, image, probes and resource limits.
>
> Pods are disposable. A replaced pod gets a new name, UID and usually a new IP, so you manage them through a controller (Deployment, StatefulSet, DaemonSet, Job) and reach them through a Service. A bare pod is not recreated if its node dies.
>
> The rule of thumb for "one pod or two": put containers together only if they must share a lifecycle and a node. A web app and its database belong in separate pods because they scale and fail independently.
>
> **Follow-up:** *Which container keeps the network namespace alive?* The sandbox, or "pause", container.

> [!question]- 4. When do you use a Deployment, StatefulSet, DaemonSet or Job?
> | Controller | Use for | Key behavior |
> |---|---|---|
> | Deployment | Stateless services | Interchangeable pods, rolling updates, rollback |
> | StatefulSet | Databases, brokers, quorum systems | Stable ordinal names, DNS and one PVC per pod, ordered operations |
> | DaemonSet | Node agents (logging, metrics, CNI, CSI) | One pod per matching node |
> | Job / CronJob | Batch, migrations, scheduled work | Runs to completion with retries and parallelism |
>
> A StatefulSet does not make an application safe to run statefully. It gives identity and storage; replication, failover and backups remain the job of the application or an operator.
>
> A production gotcha with DaemonSets: their resource requests are paid on every node. 200m of CPU across 100 nodes is 20 cores before any workload is scheduled.
>
> **Follow-up:** *Can a Deployment use a persistent volume?* Yes, but all replicas share one claim. With a `ReadWriteOnce` volume, replicas on other nodes cannot attach it.

> [!question]- 5. What Service types exist?
> A Service gives a stable name and virtual IP in front of a changing set of pod IPs.
>
> | Type | Behavior |
> |---|---|
> | `ClusterIP` (default) | Internal virtual IP |
> | `NodePort` | Also opens a port (30000-32767 by default) on every node |
> | `LoadBalancer` | Also provisions an external load balancer |
> | `ExternalName` | A DNS CNAME, no proxying |
> | Headless (`clusterIP: None`) | No VIP; DNS returns pod IPs |
>
> The selector picks pods by label. The EndpointSlice controller tracks which of them are ready, and kube-proxy or an eBPF dataplane programs every node.
>
> The classic mistake is a selector or label typo: DNS still resolves, but there are no endpoints and connections fail. Check `kubectl get endpointslices -l kubernetes.io/service-name=web` before blaming the network.
>
> **Follow-up:** *Is the ClusterIP a real interface somewhere?* Normally not. It exists as dataplane rules; in IPVS mode it is bound to a dummy interface.

> [!question]- 6. What is the difference between liveness, readiness and startup probes?
> | Probe | Question | On failure |
> |---|---|---|
> | Liveness | Is the process stuck? | Container is restarted |
> | Readiness | Can it serve traffic now? | Removed from Service endpoints, no restart |
> | Startup | Has it finished booting? | Other probes are held off; restart after the threshold |
>
> Defaults are `periodSeconds: 10`, `timeoutSeconds: 1`, `failureThreshold: 3`. The startup budget is `failureThreshold × periodSeconds`.
>
> ```yaml
> startupProbe:  { httpGet: { path: /healthz, port: 8080 }, periodSeconds: 10, failureThreshold: 30 }
> livenessProbe: { httpGet: { path: /healthz, port: 8080 }, periodSeconds: 10 }
> ```
>
> The production gotcha is a liveness probe that checks a dependency such as a database. A short database blip then restarts the whole fleet and turns a small problem into an outage. Keep liveness shallow and local.
>
> **Follow-up:** *Should readiness check dependencies?* Carefully. If every replica depends on the same thing, they all become unready together and the Service has no endpoints.

> [!question]- 7. What is the difference between resource requests and limits?
> Requests are used for scheduling; limits are enforced at runtime.
>
> - A **request** is what the scheduler reserves on a node. For CPU it also becomes the cgroup weight, the share a container gets under contention.
> - A **limit** is a ceiling enforced by the kernel. Over the CPU limit the container is throttled. Over the memory limit it is OOM-killed (exit 137).
>
> ```yaml
> resources:
>   requests: { cpu: 250m, memory: 256Mi }
>   limits:   { memory: 512Mi }
> ```
>
> The scheduler never looks at actual usage. A node can be 10% busy and still be "full" because requests have consumed allocatable capacity.
>
> Many teams set CPU requests but no CPU limit for latency-sensitive services, to avoid throttling. In multi-tenant or batch clusters, limits are often still wanted.
>
> **Follow-up:** *What if you set only a limit?* The request defaults to the limit, which can silently reserve far more than you intended.

> [!question]- 8. How do ConfigMaps and Secrets differ? Are Secrets secure?
> Both hold key-value data up to 1 MiB, consumed as environment variables or mounted files. Secrets are meant for sensitive data, but by default they are only base64-encoded, not encrypted.
>
> To protect them:
> - Enable encryption at rest, preferably with a KMS v2 provider.
> - Restrict `get`, `list` and `watch` on secrets through RBAC.
> - Remember that anyone who can create pods in the namespace can mount them.
> - Consider an external store (External Secrets Operator or the Secrets Store CSI Driver).
>
> Update behavior is a common interview point. A mounted ConfigMap or Secret refreshes after the kubelet sync, roughly a minute, but the application must re-read the file. Environment variables and `subPath` mounts never update without a pod restart.
>
> Marking them `immutable: true` prevents accidental edits and reduces apiserver watch load.
>
> **Follow-up:** *Can a pod use a Secret from another namespace?* No, including `imagePullSecrets`.

> [!question]- 9. What is the reconciliation loop?
> A controller repeatedly compares desired state (`spec`) with observed state and acts to close the gap, then records the result in `status`.
>
> It is **level-triggered**: an event only says "something about this object changed". The controller reads the current state and decides what to do, so a missed or merged event is harmless. That requires reconcile logic to be idempotent.
>
> Consequences:
> - Self-healing: delete a pod owned by a ReplicaSet and it is replaced.
> - Eventual consistency: `apply` returns before the world matches the spec.
> - Manual edits to owned objects, such as a Deployment's ReplicaSet, get reverted.
>
> `metadata.generation` increases when the spec changes, and `status.observedGeneration` shows which version the controller has processed. If they differ, the status you are reading is stale.
>
> **Follow-up:** *Edge-triggered versus level-triggered?* Edge-triggered acts on the change itself, so a lost event means lost work. Level-triggered acts on current state.

> [!question]- 10. What do namespaces, ResourceQuota and LimitRange give you?
> A namespace scopes names and is the unit to which RBAC, quotas and policies attach. On its own it isolates nothing: pods in different namespaces can talk to each other and share nodes and the kernel.
>
> | Object | Scope | Effect |
> |---|---|---|
> | `ResourceQuota` | Sum over the namespace | Rejects creates that would exceed it |
> | `LimitRange` | Each container, pod or PVC | Injects defaults, enforces min and max |
>
> Both act at admission time; neither manages runtime contention.
>
> The gotcha: once a quota covers `requests.cpu` or memory, pods that omit those fields are rejected. Ship a LimitRange with default requests in the same change.
>
> Quota rejections for a Deployment are asynchronous: the Deployment is accepted and the ReplicaSet gets a `FailedCreate` event.
>
> **Follow-up:** *What is not namespaced?* Nodes, PersistentVolumes, StorageClasses, CRDs, ClusterRoles, and namespaces themselves.

> [!question]- 11. How does RBAC work?
> RBAC grants verbs on resources to subjects: users, groups and ServiceAccounts. It is allow-only; there are no deny rules.
>
> | Combination | Scope of the grant |
> |---|---|
> | Role + RoleBinding | One namespace |
> | ClusterRole + ClusterRoleBinding | Whole cluster |
> | ClusterRole + RoleBinding | The ClusterRole's rules, limited to the binding's namespace |
>
> The third row is the common way to reuse a standard role such as `view` or `edit`.
>
> ```bash
> kubectl auth can-i --list --as=system:serviceaccount:team-a:ci -n team-a
> ```
>
> Gotchas: `roleRef` is immutable, so repointing a binding means recreating it. Also, `create pods` is far more powerful than it looks, because a new pod can use any ServiceAccount in that namespace and mount its secrets.
>
> **Follow-up:** *How do pods authenticate to the API?* With a short-lived, audience-bound projected ServiceAccount token. Disable automounting where the pod does not call the API.

## Core

> [!question]- 12. How does etcd quorum work, and why use an odd number of members?
> A write commits once a majority, `floor(n/2)+1`, has persisted it.
>
> | Members | Quorum | Failures tolerated |
> |---|---|---|
> | 1 | 1 | 0 |
> | 3 | 2 | 1 |
> | 4 | 3 | 1 |
> | 5 | 3 | 2 |
>
> A fourth member adds no tolerance, only more replication work and one more thing that can fail. Run three, or five if you must survive two failures. More members make writes slower, not faster.
>
> Placement matters: three members over two zones means losing the zone with two members loses quorum. Use three zones.
>
> Without quorum the cluster cannot accept writes. Running workloads continue, but nothing is rescheduled or updated.
>
> **Follow-up:** *Two of three members are permanently dead. What now?* Snapshot or take the data directory from the survivor, restore it as a new single-member cluster, then add members one at a time.

> [!question]- 13. Walk through pod termination. Why can rolling updates drop requests?
> 1. The pod gets a `deletionTimestamp`.
> 2. **In parallel**, it is marked terminating in EndpointSlices, and the kubelet runs `preStop`, then sends SIGTERM.
> 3. When `terminationGracePeriodSeconds` (default 30, including `preStop`) expires, it sends SIGKILL.
>
> Because step 2 is parallel, kube-proxy, ingress controllers and cloud load balancers learn about the removal at their own pace. An app that exits immediately on SIGTERM can still receive new connections and drop in-flight ones.
>
> ```yaml
> terminationGracePeriodSeconds: 40
> containers:
>   - lifecycle:
>       preStop: { exec: { command: ["sleep", "10"] } }
> ```
>
> Also handle SIGTERM properly: stop accepting, drain in-flight requests, close keepalives, exit. Make sure your process is PID 1 or that a wrapper forwards signals; a shell wrapper often does not.
>
> **Follow-up:** *What does exit code 143 versus 137 tell you?* 143 is an exit on SIGTERM; 137 is SIGKILL, from the OOM killer or an expired grace period.

> [!question]- 14. What are init containers and native sidecars?
> Init containers run one after another to completion before app containers start. They are for setup: waiting on a dependency, rendering config, fixing permissions.
>
> A native sidecar is an init container with `restartPolicy: Always`. It starts in init order, keeps running, and is stopped after the app containers. It is GA since 1.33.
>
> ```yaml
> initContainers:
>   - name: migrate-check
>     image: busybox:1.36
>   - name: log-shipper
>     image: fluent/fluent-bit:3.0
>     restartPolicy: Always
> ```
>
> Native sidecars solve two old problems: a proxy that was not ready when the app started, and a Job that never completed because the sidecar kept running.
>
> A hanging init container leaves the pod in `Init:0/1`, often mistaken for an app problem. Read `kubectl logs <pod> -c <init-name>`.
>
> Resource accounting: regular init containers count as a maximum, sidecars add to the pod total.
>
> **Follow-up:** *What is an ephemeral container?* A debug container added to a running pod with `kubectl debug`; it has no ports or probes and is never restarted.

> [!question]- 15. How does a Deployment rolling update work, and how do you control it?
> A change to `.spec.template` creates a new ReplicaSet. The controller scales the new one up and the old one down within two bounds.
>
> | Field | Default | Meaning |
> |---|---|---|
> | `maxSurge` | 25% | Extra pods above desired |
> | `maxUnavailable` | 25% | Pods allowed to be unavailable |
> | `minReadySeconds` | 0 | How long Ready before counted available |
> | `progressDeadlineSeconds` | 600 | When to report the rollout as failed |
> | `revisionHistoryLimit` | 10 | Old ReplicaSets kept |
>
> Exceeding the progress deadline only sets a condition. It does **not** roll back; your pipeline or a progressive delivery tool must do that.
>
> ```bash
> kubectl rollout status deployment/web
> kubectl rollout undo deployment/web --to-revision=2
> ```
>
> `Recreate` kills all old pods first, for apps that cannot run two versions at once, at the price of downtime. The selector is immutable.
>
> **Follow-up:** *Why is readiness important here?* It gates the rollout. Without a meaningful probe, broken pods count as available and the rollout continues.

> [!question]- 16. What should you set on Jobs and CronJobs in production?
> | Field | Why |
> |---|---|
> | `backoffLimit` (default 6) | Bound retries |
> | `activeDeadlineSeconds` | Wall-clock cap; takes precedence over retries |
> | `ttlSecondsAfterFinished` | Clean up finished Jobs and pods |
> | `concurrencyPolicy` | `Allow` (default), `Forbid` or `Replace` |
> | `startingDeadlineSeconds` | How late a run may still start |
> | `timeZone` | Explicit IANA zone |
>
> Use `Forbid` for backups and migrations so a slow run does not overlap the next one. Even then, make jobs idempotent: scheduling is approximately once, and a run can occasionally be duplicated or skipped.
>
> After a long controller outage, more than 100 missed schedules produces a `TooManyMissedTimes` warning; current controllers still start the most recent run, although older versions refused. `startingDeadlineSeconds` bounds the lookback.
>
> For sharded work, `completionMode: Indexed` gives each pod `JOB_COMPLETION_INDEX`. `podFailurePolicy` lets you fail fast on specific exit codes or ignore node disruptions.
>
> **Follow-up:** *`restartPolicy` options in a Job?* `OnFailure` or `Never`; `Never` leaves failed pods for inspection.

> [!question]- 17. What exactly does a StatefulSet guarantee?
> - Stable names: `db-0`, `db-1`, `db-2`, kept across rescheduling.
> - Stable DNS per pod through a headless Service.
> - One PVC per ordinal, reattached to the same ordinal.
> - By default, ordered operations: create 0 upward, each waiting for the previous to be Ready; scale down and update from the highest ordinal.
> - At most one pod per identity.
>
> It does **not** provide replication, leader election, failover or backups. Ordinal 0 is not automatically the primary.
>
> PVCs are retained on scale-down and deletion by default, which protects data but keeps costing money, and a returning member finds its old, possibly stale data. `persistentVolumeClaimRetentionPolicy` changes that.
>
> `podManagementPolicy: Parallel` creates and deletes pods at once, but rolling updates remain ordered. Avoid it for quorum systems.
>
> **Follow-up:** *How do you resize the volumes?* `volumeClaimTemplates` is immutable: patch each PVC, then delete the StatefulSet with `--cascade=orphan` and recreate it with the new size.

> [!question]- 18. What is a headless Service and why do stateful apps need it?
> It is a Service with `clusterIP: None`. There is no virtual IP and no load balancing; DNS returns the pod IPs directly.
>
> With a StatefulSet, each pod also gets its own record:
>
> ```text
> db-0.db-headless.prod.svc.cluster.local
> ```
>
> Clustered systems need that: a replica must connect to the primary specifically, and brokers or quorum members advertise their own addresses. A VIP would send them to a random member.
>
> `publishNotReadyAddresses: true` is often needed. Members may have to resolve each other before they can become Ready; without it you get a bootstrap deadlock, made slower by negative DNS caching.
>
> The StatefulSet references the Service with `serviceName` but does not create it.
>
> **Follow-up:** *How would you expose a single member?* A separate Service selecting the label `statefulset.kubernetes.io/pod-name: db-0`.

> [!question]- 19. What is the `ndots:5` problem?
> A pod's `resolv.conf` has search domains and `options ndots:5`. A name with fewer than five dots is tried against each search domain before being tried as written.
>
> For `api.example.com` from a pod, with three or four search domains, you get several NXDOMAIN lookups, each for both A and AAAA. One external lookup can become eight or ten queries, which loads CoreDNS and adds latency.
>
> Fixes:
> - Use a fully qualified name with a trailing dot: `api.example.com.`
> - Lower it per pod:
>
> ```yaml
> dnsConfig:
>   options: [{ name: ndots, value: "2" }]
> ```
>
> - Run NodeLocal DNSCache, which also reduces conntrack-related UDP problems.
> - Scale CoreDNS with cluster size.
>
> Inside the cluster the setting is what makes short names like `web` or `web.prod` work, so do not lower it blindly below what your service names need.
>
> **Follow-up:** *Why allow TCP 53 as well as UDP in egress policies?* Truncated large responses are retried over TCP.

> [!question]- 20. How does a pod get its network?
> The kubelet asks the container runtime, through CRI, to create a pod sandbox. The runtime creates a network namespace and runs the CNI plugin with `ADD`.
>
> The plugin, usually helped by a node agent:
> 1. Creates a veth pair, one end in the pod.
> 2. Allocates an IP through IPAM.
> 3. Sets routes on both sides, and overlay state if used.
> 4. Programs policy for the endpoint.
>
> The Kubernetes model requires that every pod has its own IP and reaches other pods without NAT. Services are a separate layer, implemented by kube-proxy or eBPF, not by CNI itself. Traffic leaving the cluster is usually SNATed to the node IP.
>
> A CNI failure appears as `FailedCreatePodSandBox` with the pod stuck in `ContainerCreating` and no application logs. Look at the CNI agent on that node and at available IPs.
>
> **Follow-up:** *Which config does the runtime use?* The first file in lexical order in `/etc/cni/net.d/`; leftovers from an old CNI can cause surprises.

> [!question]- 21. Compare the kube-proxy modes.
> | Mode | Mechanism | Notes |
> |---|---|---|
> | iptables | NAT chains with random probability | Long-standing default; linear Service matching |
> | IPVS | Kernel L4 balancer with hash lookup | Several algorithms; deprecated in recent releases |
> | nftables | Maps with incremental atomic updates | GA in 1.33; the successor |
> | eBPF (Cilium, Calico) | Service lookup in BPF maps | Replaces kube-proxy entirely |
>
> Balancing is per **connection**, not per request. Long-lived HTTP/2 or gRPC connections stick to one pod, so scaling out may not rebalance. You need client-side balancing or an L7 proxy.
>
> In iptables mode, endpoint rules use probabilities 1/n, 1/(n-1), ... 1 to give each backend an equal share, and `ping` to a ClusterIP does not work because rules match only Service ports.
>
> With socket-level eBPF balancing, `tcpdump` in the pod shows the backend IP, never the VIP.
>
> **Follow-up:** *What is conntrack's role?* It remembers the chosen backend. A full table drops packets for every pod on the node.

> [!question]- 22. How do NetworkPolicies work?
> By default all traffic is allowed. Once any policy selects a pod for a direction (ingress or egress), that direction becomes default-deny except for the union of all allow rules. Core NetworkPolicy has no deny rules.
>
> ```yaml
> spec:
>   podSelector: {}
>   policyTypes: ["Ingress", "Egress"]
> ```
>
> The YAML trap:
> - `namespaceSelector` and `podSelector` in **one** list item means AND.
> - As **two** items it means OR.
>
> Other gotchas:
> - Default-deny egress without allowing DNS (UDP and TCP 53) breaks everything.
> - Rules match the pod's port (`targetPort`), not the Service port.
> - Enforcement belongs to the CNI. If it does not support policies, the objects are accepted and silently ignored, so test with real traffic.
> - `hostNetwork` pods are generally not covered.
>
> Both sides must allow a connection: egress on the source and ingress on the destination.
>
> **Follow-up:** *Need L7 or FQDN rules?* Use CNI extensions such as `CiliumNetworkPolicy`, or a service mesh.

> [!question]- 23. How does Gateway API differ from Ingress?
> Ingress is a small HTTP routing spec; anything beyond host, path and TLS lives in controller-specific annotations. Gateway API splits it by role and makes common features first-class.
>
> | Object | Owner |
> |---|---|
> | `GatewayClass` | Infrastructure provider |
> | `Gateway` (listeners, TLS, who may attach) | Platform team |
> | `HTTPRoute`, `GRPCRoute` | Application team |
>
> It offers weighted splitting, header and method matching, redirects, rewrites, header modification and detailed status, without annotations. Cross-namespace access needs explicit consent.
>
> It is installed as CRDs and needs an implementation, just as Ingress needs a controller. Features such as authentication or rate limiting are still often implementation-specific policy resources.
>
> Ingress is not being removed, but it is frozen. Separately, the community `ingress-nginx` controller was retired, with best-effort maintenance ending in March 2026, so migration is a real task.
>
> **Follow-up:** *How do you migrate safely?* Run both side by side, test against the new address with `curl --resolve`, then move DNS and keep the old one for rollback.

> [!question]- 24. Explain PV, PVC and StorageClass, and `volumeBindingMode`.
> - **PV**: a cluster-scoped object representing real storage.
> - **PVC**: a namespaced request for storage; binds one-to-one to a PV.
> - **StorageClass**: a template for dynamic provisioning through a CSI driver.
>
> `volumeBindingMode` decides when the volume is created:
> - `Immediate` (default): as soon as the PVC exists, before anyone knows where the pod will run.
> - `WaitForFirstConsumer`: after the scheduler has picked a node.
>
> With zonal block storage, `Immediate` can create a disk in a zone where the pod cannot run, leaving it Pending with `volume node affinity conflict`. Use `WaitForFirstConsumer`.
>
> ```yaml
> volumeBindingMode: WaitForFirstConsumer
> allowVolumeExpansion: true
> reclaimPolicy: Retain
> ```
>
> A PVC staying Pending with this mode until a pod uses it is normal. Changing the class later does not move existing volumes; you need snapshot and restore or application replication.
>
> **Follow-up:** *Can you shrink a PVC?* Not as a normal operation; expansion only.

> [!question]- 25. What are access modes and reclaim policies?
> | Access mode | Meaning |
> |---|---|
> | `ReadWriteOnce` | Read-write by one **node** |
> | `ReadOnlyMany` | Read-only by many nodes |
> | `ReadWriteMany` | Read-write by many nodes (file or network storage) |
> | `ReadWriteOncePod` | Read-write by one **pod** (GA 1.29) |
>
> The key subtlety: `ReadWriteOnce` allows several pods on the same node to write at once. If your app assumes a single writer, use `ReadWriteOncePod`.
>
> Reclaim policy decides what happens to the PV after the PVC is deleted:
> - `Delete`: the default for dynamic provisioning; the cloud disk is destroyed.
> - `Retain`: the PV becomes `Released` and the disk stays until someone cleans it up.
>
> Use `Retain` for important data, and report on `Released` volumes because they keep billing. You can patch the policy on an existing PV.
>
> **Follow-up:** *Why does a Deployment with an RWO volume get `Multi-Attach error` on update?* The surge pod lands on another node while the old pod still holds the volume. Use `Recreate` or a StatefulSet.

> [!question]- 26. How does the scheduler choose a node?
> It takes one pod at a time from a priority queue and runs two main phases, then binds.
>
> 1. **Filter**: remove nodes that cannot run the pod: insufficient requested resources, untolerated taints, affinity mismatch, volume zone, spread constraints.
> 2. **Score**: rank the remaining nodes, for example by free capacity, preferred affinity, spread and image locality.
> 3. **Bind**: write the node name.
>
> If nothing passes filtering, the PostFilter stage may preempt lower-priority pods.
>
> It works on requests, never on live usage. By default it favors less allocated nodes, which spreads load; `MostAllocated` scoring packs instead. On large clusters it scores only a sample of feasible nodes.
>
> Setting `spec.nodeName` yourself bypasses the scheduler.
>
> **Follow-up:** *Does it move running pods when the cluster changes?* No. That is the descheduler's or node autoscaler's job.

> [!question]- 27. Node affinity versus taints and tolerations?
> Affinity is the pod choosing nodes. A taint is the node rejecting pods.
>
> | Taint effect | Behavior |
> |---|---|
> | `NoSchedule` | New pods without a toleration are rejected |
> | `PreferNoSchedule` | Soft preference |
> | `NoExecute` | Also evicts running pods without a toleration |
>
> A toleration only **permits** a pod on a tainted node; it does not attract it. For dedicated nodes you need both: a taint to keep others out and node affinity to keep your pods in.
>
> `requiredDuringSchedulingIgnoredDuringExecution` is checked only at scheduling. Removing a label later does not evict anything.
>
> For real isolation, enforce this with admission policy, since any user who writes pod specs can add `tolerations: [{operator: Exists}]` and land anywhere.
>
> **Follow-up:** *What happens when a node becomes unreachable?* It is tainted `NoExecute`, and pods are evicted after the default 300 s toleration.

> [!question]- 28. How do you spread replicas? Topology spread versus anti-affinity.
> Anti-affinity says "do not put these together". Topology spread says "keep the counts balanced".
>
> ```yaml
> topologySpreadConstraints:
>   - maxSkew: 1
>     topologyKey: topology.kubernetes.io/zone
>     whenUnsatisfiable: DoNotSchedule
>     labelSelector: { matchLabels: { app: web } }
>     matchLabelKeys: ["pod-template-hash"]
> ```
>
> Required anti-affinity on hostname allows one replica per node. With more replicas than nodes the extras stay Pending, surge pods can block rollouts, and it wastes capacity. Spread with `maxSkew` is usually better.
>
> Details worth knowing:
> - `ScheduleAnyway` makes it a preference.
> - `matchLabelKeys` balances each rollout revision separately.
> - `minDomains` stops all pods piling into the zones that currently have nodes.
> - It applies only at scheduling; scale-down can unbalance it later.
>
> **Follow-up:** *Why might a zone constraint leave a pod Pending?* The required zone has no capacity, or a volume pins the pod elsewhere.

> [!question]- 29. What are the QoS classes and why do they matter?
> QoS is derived from requests and limits.
>
> | Class | Condition | Under memory pressure |
> |---|---|---|
> | Guaranteed | Every container has CPU and memory requests equal to limits | Most protected |
> | Burstable | Something set, not Guaranteed | Middle |
> | BestEffort | No requests or limits at all | First to go |
>
> The class sets `oom_score_adj` (about -997, between 3 and 999, and 1000), which influences the kernel OOM killer.
>
> Kubelet eviction does not sort by class name. It ranks by whether usage exceeds requests, then pod priority, then how far above requests. BestEffort goes first naturally because any usage exceeds zero.
>
> For critical services, set memory request equal to limit so scheduling matches reality. Guaranteed with integer CPUs can also get exclusive cores under the static CPU manager.
>
> **Follow-up:** *Two containers, one fully specified and one empty: what class?* Burstable; class is a property of the whole pod.

> [!question]- 30. How does the HPA calculate the number of replicas?
> ```text
> desired = ceil(currentReplicas × currentMetric / targetMetric)
> ```
>
> With 4 replicas at 85% and a 50% target: `ceil(6.8) = 7`.
>
> Details:
> - It syncs every 15 s and ignores changes within a 10% tolerance.
> - CPU utilization is a percentage of the **request**, not the limit or node.
> - With several metrics, it takes the highest result.
> - Scale-down has a 300 s stabilization window by default; scale-up has none.
> - `behavior` lets you limit the rate of change.
>
> Missing CPU requests make utilization impossible to compute. Lowering requests without revisiting the target increases the replica count.
>
> CPU is a lagging signal. For queues or request-driven services, use custom or external metrics, or KEDA, which can also scale to zero.
>
> **Follow-up:** *A Git manifest sets `replicas` and there is an HPA. Problem?* The GitOps tool and HPA fight. Remove `replicas` from the manifest.

> [!question]- 31. Cluster Autoscaler versus Karpenter?
> Both add nodes for unschedulable pods, not for high CPU usage.
>
> | | Cluster Autoscaler | Karpenter |
> |---|---|---|
> | Unit | Node groups you define | Individual nodes |
> | Instance type | Fixed per group | Chosen per batch of pending pods |
> | Scale-down | Removes underused nodes | Consolidates, including replacing with cheaper types |
> | Also handles | | Drift and node expiry |
>
> CA removes a node when requests are below 50% of allocatable for 10 minutes and its pods fit elsewhere. Blockers include restrictive PDBs, bare pods, local storage and system pods without a PDB.
>
> Karpenter is more flexible and faster, but creates more churn. Control it with disruption budgets, PDBs and `karpenter.sh/do-not-disrupt`. CA's `safe-to-evict` annotation does not apply to Karpenter.
>
> Its cloud provider support is narrower than CA's.
>
> **Follow-up:** *How do you get instant headroom?* Low-priority placeholder "pause" pods that real pods preempt.

> [!question]- 32. What does a PodDisruptionBudget protect against?
> It limits **voluntary** disruptions that go through the eviction API: node drains, upgrades, autoscaler scale-down.
>
> It does not protect against node crashes, OOM kills, kubelet pressure eviction, direct `kubectl delete pod`, or a Deployment or StatefulSet's own rolling update.
>
> ```yaml
> spec:
>   maxUnavailable: 1
>   unhealthyPodEvictionPolicy: AlwaysAllow
>   selector: { matchLabels: { app: web } }
> ```
>
> The classic mistake is a budget that allows zero disruptions: `minAvailable` equal to replicas, or one replica with `minAvailable: 1`. Drains then hang forever.
>
> `AlwaysAllow` lets drains evict pods that are already unready, so one crashlooping replica does not block node maintenance.
>
> Audit before upgrades with `kubectl get pdb -A` and look for `ALLOWED DISRUPTIONS 0`.
>
> **Follow-up:** *Why prefer `maxUnavailable`?* It keeps working sensibly as replica counts change.

> [!question]- 33. What are Pod Security Standards and Pod Security Admission?
> PodSecurityPolicy was removed in 1.25. The replacement is three fixed profiles, enforced per namespace with labels.
>
> | Profile | Meaning |
> |---|---|
> | `privileged` | No restrictions |
> | `baseline` | Blocks privileged, host namespaces, hostPath, host ports, extra capabilities |
> | `restricted` | Also requires non-root, no privilege escalation, drop `ALL`, seccomp, limited volume types |
>
> Modes are `enforce`, `warn` and `audit`, set independently.
>
> ```bash
> kubectl label ns team-a pod-security.kubernetes.io/enforce=restricted \
>   --dry-run=server --overwrite
> ```
>
> The dry run lists existing pods that would violate the profile.
>
> The gotcha: `enforce` rejects **pods**, not Deployments. The Deployment is accepted and no pods appear. Always set `warn` too. PSA never mutates, so manifests must carry the fields explicitly.
>
> **Follow-up:** *Need custom rules such as allowed registries?* Use ValidatingAdmissionPolicy, Kyverno or Gatekeeper.

> [!question]- 34. Describe admission control.
> After authentication and authorization, and before persistence, writes pass through admission:
>
> ```text
> mutating admission -> schema validation -> validating admission -> etcd
> ```
>
> - Mutating: built-in plugins, mutating policies and webhooks can change the object (sidecar injection, defaults).
> - Validating: built-ins such as ResourceQuota and PodSecurity, CEL `ValidatingAdmissionPolicy`, and validating webhooks can only accept or reject.
>
> Mutation runs first so validation sees the final object. Mutating webhooks run serially; validating webhooks run in parallel.
>
> Reads never go through admission.
>
> Prefer `ValidatingAdmissionPolicy` (GA 1.30) for simple rules: it runs in the apiserver, with no extra pods, TLS or network call. Use webhooks or a policy engine when you need external data, mutation or generation.
>
> **Follow-up:** *Can a webhook grant access RBAC denied?* No. Authorization runs first.

> [!question]- 35. What is a CRD, and what is an operator?
> A CustomResourceDefinition adds a new API type with a schema, RBAC and storage. By itself it does nothing: objects are stored and sit there.
>
> An operator is a controller for those types that encodes operational knowledge, such as provisioning, failover, backups and upgrades. It runs the same reconcile loop as built-in controllers.
>
> Good CRD design includes:
> - A structural schema (required; unknown fields are pruned).
> - CEL rules in `x-kubernetes-validations`.
> - A `status` subresource and `conditions`.
> - Printer columns.
>
> Not everything needs an operator. Templating is Helm or Kustomize; one-off provisioning is a Job or IaC. Write an operator when you need continuous drift correction or Day-2 lifecycle logic.
>
> Deleting a CRD deletes all its custom resources in all namespaces, so treat CRD lifecycle carefully.
>
> **Follow-up:** *Objects are accepted but nothing happens?* The controller is down, lacks RBAC or watches another namespace.

> [!question]- 36. What is CrashLoopBackOff, and how do exit codes help?
> CrashLoopBackOff is the kubelet waiting before restarting a container that keeps exiting. The delay doubles from 10 s up to 5 minutes and resets after 10 minutes of successful running.
>
> | Exit code | Meaning |
> |---|---|
> | 0 | Clean exit; the process should not be finishing |
> | 1 | Application error |
> | 126 / 127 | Not executable / command not found |
> | 137 | SIGKILL: OOM or killed after grace period |
> | 139 | Segfault |
> | 143 | SIGTERM |
>
> ```bash
> kubectl logs <pod> -c <container> --previous
> kubectl describe pod <pod>
> ```
>
> `--previous` is essential: current logs belong to the new instance and are often empty. Check `lastState.terminated.reason` to separate `OOMKilled` from other causes, and events for failed liveness probes.
>
> **Follow-up:** *How do you debug if it dies too fast to exec into?* `kubectl debug <pod> --copy-to=dbg --container=app -it -- sh` with a different command or image.

## Deep

> [!question]- 37. Trace a write through etcd. How are reads kept consistent?
> The apiserver sends a transaction: "write this key only if its mod revision is still X". The leader appends it to its write-ahead log and fsyncs, replicates to followers, and commits once a majority has persisted it. It then applies it to the database and replies with the new revision, which becomes the `resourceVersion`.
>
> Disk sync latency dominates. Healthy guidance is WAL fsync p99 under 10 ms and backend commit p99 under 25 ms. A slow disk delays heartbeats, triggers elections and slows every write in the cluster.
>
> Linearizable reads do not append to the log: the leader notes its commit index, confirms leadership with a heartbeat round, waits until that index is applied and then answers. Serializable reads come from local state and may be stale.
>
> Pre-vote stops a rejoining partitioned member from disrupting the leader; CheckQuorum makes an isolated leader step down.
>
> **Follow-up:** *Why avoid stretching etcd across regions?* Every commit pays the round trip to a quorum.

> [!question]- 38. What is the difference between etcd compaction and defragmentation?
> etcd keeps a history of revisions (MVCC). **Compaction** discards old revisions, freeing pages inside the database file. **Defragmentation** rewrites the file and actually returns the space to disk.
>
> The apiserver requests compaction every 5 minutes by default. Defrag is an operator task.
>
> The backend quota (2 GiB default, about 8 GiB suggested maximum) is checked against the **physical** file size. So a fragmented file can raise a `NOSPACE` alarm even with little live data.
>
> ```bash
> etcdctl endpoint status --cluster -w table
> etcdctl defrag --endpoints=https://etcd-2:2379
> ```
>
> Defrag blocks the member while it runs: do followers one at a time and the leader last. Avoid `--cluster`, which hits all members.
>
> Common space consumers are Events, many old ReplicaSets, Helm release Secrets and oversized custom resources. The single object limit is about 1.5 MiB.
>
> **Follow-up:** *How can you protect the main store from event storms?* Put Events in a separate etcd with `--etcd-servers-overrides`.

> [!question]- 39. How do watches, `resourceVersion` and `410 Gone` work?
> A client LISTs, gets a `resourceVersion`, then WATCHes from it over a long-lived stream of `ADDED`, `MODIFIED`, `DELETED` and `BOOKMARK` events.
>
> The apiserver keeps a **watch cache**, fed by one etcd watch per resource type, so thousands of clients do not each hit etcd.
>
> If a client falls behind what the cache and compacted etcd can replay, it gets `410 Gone` ("too old resource version") and must relist. Bookmarks keep quiet watchers' versions fresh to make that rarer.
>
> Relist storms are dangerous: they happen when the system is already stressed, for example after all apiservers restart, and add more load. Roll apiservers one at a time.
>
> Treat `resourceVersion` as opaque. `resourceVersion=0` means "any cached version is fine", which is cheap but possibly stale. Unset means consistent, which newer releases can serve from the cache after confirming freshness.
>
> **Follow-up:** *What does a relist imply for controllers?* Every object may be reprocessed, so reconcile must be idempotent.

> [!question]- 40. Explain the client-go informer and workqueue design.
> ```text
> LIST+WATCH -> Reflector -> DeltaFIFO -> Indexer (cache)
>                                     \-> handlers -> workqueue -> workers
> ```
>
> The shared informer keeps one watch and one cache per type per process. Handlers enqueue only the key, `namespace/name`. Workers read the latest object from the cache and reconcile.
>
> Why keys: rapid updates collapse into one item, the worker always sees fresh state, and create, update and delete share one code path. The same key is never processed by two workers at once.
>
> Failures are requeued with per-item exponential backoff plus an overall rate limit. Call `Forget` on success and always `Done`; without `Done` the key is never processed again.
>
> Wait for the cache to sync before reconciling, otherwise existing objects look missing and a cleanup controller may delete real resources.
>
> The cache is eventually consistent: reading right after writing may return the old object.
>
> **Follow-up:** *Why might an operator run out of memory only in production?* It caches every Secret or Pod cluster-wide. Scope the cache with namespaces or selectors.

> [!question]- 41. How does Kubernetes handle concurrent writes? What does server-side apply add?
> There are no locks. An `Update` carries `resourceVersion`; if the object changed, you get `409 Conflict`. Re-read and reapply, usually with `retry.RetryOnConflict`. Retrying with the same stale object never succeeds.
>
> A `Patch` without a version does not conflict but the last writer wins per field.
>
> **Server-side apply** records in `managedFields` which manager owns each field. Applying a different value to another manager's field conflicts. Dropping a field you previously owned removes it. `--force-conflicts` takes ownership.
>
> ```bash
> kubectl apply --server-side --field-manager=ci -f app.yaml
> ```
>
> It also avoids the 256 KiB annotation limit that breaks client-side apply of large CRDs.
>
> A typical case: SSA conflicts on `.spec.replicas` owned by the HPA. The right fix is to remove `replicas` from your manifest, not to force.
>
> **Follow-up:** *How are list items merged?* By key for lists declared as maps; atomic lists are replaced and owned as a whole.

> [!question]- 42. How do finalizers and ownerReferences work?
> A **finalizer** blocks removal. Deleting such an object sets `deletionTimestamp`; it remains until each controller finishes cleanup and removes its own finalizer. Cleanup must be idempotent.
>
> An **ownerReference** links a dependent to its owner by UID, so the garbage collector can delete it.
>
> | Cascade | Behavior |
> |---|---|
> | `background` (kubectl default) | Delete owner, then dependents |
> | `foreground` | Delete blocking dependents first |
> | `orphan` | Keep dependents |
>
> Owners cannot be in another namespace, and a cluster-scoped object cannot have a namespaced owner.
>
> A stuck `Terminating` object usually means the controller is gone or its cleanup keeps failing. Removing a finalizer by hand **skips** the cleanup, leaving cloud resources orphaned. Do it only after cleaning up yourself.
>
> `--force --grace-period=0` does not bypass finalizers.
>
> **Follow-up:** *Uninstall order for an operator?* Delete its custom resources first, wait, then remove the operator.

> [!question]- 43. What is API Priority and Fairness?
> It protects the apiserver from noisy clients. A `FlowSchema` classifies a request by subject, verb and resource into a `PriorityLevelConfiguration`, which has its own share of concurrency and queues. When queues are full the client gets `429`.
>
> Shuffle sharding spreads flows across queues, so one heavy client is unlikely to starve all others at the same level. Leader election and node traffic have separate levels.
>
> ```bash
> kubectl get flowschemas,prioritylevelconfigurations
> kubectl get --raw /metrics | grep apiserver_flowcontrol_rejected_requests_total
> ```
>
> The rejection metric is labelled by flow schema, which leads you to the offender. The usual culprit is a controller doing repeated unpaginated LISTs instead of using informers.
>
> Requests from `system:masters` are exempt, so a debug script using admin credentials can overload the server unthrottled.
>
> **Follow-up:** *Is this the same as client-side throttling?* No. client-go also limits itself by `QPS` and `Burst`; "client-side throttling" log lines come from that.

> [!question]- 44. How does leader election work for controllers?
> Replicas compete for a `Lease` object. The holder renews it periodically; others take over if renewal stops longer than the lease duration. Common defaults are 15 s lease, 10 s renew deadline and 2 s retry.
>
> ```bash
> kubectl -n kube-system get lease kube-controller-manager kube-scheduler
> ```
>
> A leader that cannot renew within the deadline exits and restarts. So controller-manager or scheduler restarts with `leaderelection lost` usually point to apiserver or etcd latency, not a bug in them.
>
> Leader election is not strict fencing. A paused process can resume believing it still leads, so external side effects should be idempotent.
>
> Failover has a cost: the new leader must sync caches and reprocess all objects.
>
> Node heartbeats also use Leases (every 10 s in `kube-node-lease`), which is much cheaper than rewriting whole Node objects.
>
> **Follow-up:** *Does the apiserver need leader election?* No. All replicas serve.

> [!question]- 45. Why is a container throttled when average CPU is well below its limit?
> CPU limits are CFS bandwidth quotas per period, normally 100 ms. `500m` means 50 ms of CPU time in each 100 ms window.
>
> Four threads running at once burn those 50 ms in about 12.5 ms and are then frozen for the rest of the window. A request needing 40 ms of CPU can take well over 100 ms, while dashboards averaged over minutes show low usage.
>
> ```promql
> rate(container_cpu_cfs_throttled_periods_total[5m])
>   / rate(container_cpu_cfs_periods_total[5m])
> ```
>
> Fixes:
> - Remove or raise the CPU limit, keeping the request.
> - Match runtime parallelism to the quota: `GOMAXPROCS`, JVM `ActiveProcessorCount`, thread pools. Some runtimes (including newer Go) read cgroup limits; many libraries still see all node CPUs.
> - Use Guaranteed QoS with static CPU manager for dedicated cores.
>
> Removing limits is not free in shared clusters: a runaway can consume all idle CPU.
>
> **Follow-up:** *Is memory similar?* No. CPU is compressible; memory overflow kills.

> [!question]- 46. What is node allocatable, and how does kubelet eviction work?
> ```text
> allocatable = capacity - kube-reserved - system-reserved - hard eviction threshold
> ```
>
> The kubelet watches signals and evicts pods when they cross thresholds. Linux defaults include `memory.available<100Mi`, `nodefs.available<10%`, `imagefs.available<15%`, `nodefs.inodesFree<5%`.
>
> Hard thresholds act immediately with no grace period. Soft thresholds wait and allow graceful termination.
>
> Memory ranking: pods using more than their request first, then lower priority, then largest overshoot.
>
> Important details:
> - `memory.available` counts active page cache as used, so it can disagree with `free`.
> - Reservations are only subtracted unless you enforce them with cgroups.
> - 100 MiB is a very thin margin on a big node; the kernel OOM killer may act first.
> - Evicted pods stay as `Failed` objects until cleaned up.
>
> **Follow-up:** *OOMKilled versus Evicted?* OOMKilled is a cgroup or kernel kill, usually the container's own limit. Evicted is the kubelet relieving node pressure.

> [!question]- 47. How do priority and preemption work?
> A `PriorityClass` gives pods a numeric priority. It orders the scheduling queue, affects eviction ranking, and allows preemption.
>
> When no node fits a pod, the scheduler looks for nodes where removing lower-priority pods would make room, picks a minimal victim set, sets `status.nominatedNodeName` and deletes the victims. PodDisruptionBudgets are respected only on a best-effort basis.
>
> Preemption is not instant: victims get their grace period. It also cannot fix taint or affinity mismatches.
>
> `preemptionPolicy: Never` gives queue priority without evicting anyone, which suits important batch work.
>
> Built-ins `system-cluster-critical` and `system-node-critical` should be restricted; in shared clusters use quota scopes so tenants cannot claim high priority.
>
> Be careful with `globalDefault: true`: existing pods stay at 0 while new ones outrank them.
>
> **Follow-up:** *A practical use of negative priority?* Overprovisioning pause pods that provide instantly reclaimable headroom.

> [!question]- 48. Explain the CSI architecture and volume lifecycle.
> A CSI driver has two parts:
> - **Controller plugin** (Deployment): talks to the storage API. Sidecars translate objects into calls: provisioner, attacher, resizer, snapshotter.
> - **Node plugin** (DaemonSet): formats and mounts on each node; `node-driver-registrar` registers it with the kubelet.
>
> ```text
> CreateVolume -> ControllerPublish (attach) -> NodeStage (format, mount once per node)
>   -> NodePublish (bind mount into each pod)
> ```
>
> Teardown is the reverse, so a stuck unmount blocks detach and therefore attachment elsewhere.
>
> For troubleshooting: provisioning problems are in PVC events and provisioner logs; attach problems in `VolumeAttachment` and attacher logs; mount problems in pod events, kubelet and node plugin logs.
>
> If the node plugin is down, existing mounts keep working but new mounts and unmounts hang.
>
> A large volume with `fsGroup` may be recursively chowned on mount; `fsGroupChangePolicy: OnRootMismatch` helps.
>
> **Follow-up:** *Does every driver need attach?* No. NFS-like drivers set `attachRequired: false`.

> [!question]- 49. How do volume snapshots and expansion work?
> Snapshots need the snapshot CRDs, the snapshot controller and a capable driver. Objects mirror storage: `VolumeSnapshotClass`, `VolumeSnapshot`, `VolumeSnapshotContent`.
>
> Restore by creating a PVC with `dataSource` pointing at the snapshot:
>
> ```yaml
> dataSource:
>   apiGroup: snapshot.storage.k8s.io
>   kind: VolumeSnapshot
>   name: pg-data-snap
> ```
>
> A snapshot is at best crash-consistent. For databases, rely on their native backup tooling or a proper quiesce. With `deletionPolicy: Delete`, deleting the namespace can delete the real snapshots.
>
> Expansion: the class needs `allowVolumeExpansion`; raise the PVC request. The controller grows the device, then the node grows the filesystem. If `FileSystemResizePending` persists, a pod restart may be needed. Volumes cannot shrink, and some clouds rate-limit modifications, so leave headroom.
>
> **Follow-up:** *Generic ephemeral volume?* A PVC created and deleted with the pod, for provisioned scratch space.

> [!question]- 50. In Gateway API, how are cross-namespace access, precedence and status handled?
> Consent comes from the side being referenced:
> - Route to Gateway: the listener's `allowedRoutes`.
> - Route to a Service in another namespace, or Gateway to a Secret elsewhere: a `ReferenceGrant` in the target namespace.
>
> This prevents someone from exposing another team's internal service.
>
> After hostname specificity, HTTPRoute precedence is: exact path, then longest prefix, then method match, then most header matches, then most query matches; ties go to the oldest route, then name order.
>
> Status conditions:
> - `Accepted`: the controller took the object.
> - `ResolvedRefs`: backends and certificates resolve.
> - `Programmed`: the dataplane is configured.
>
> ```bash
> kubectl describe httproute api -n team-a
> ```
>
> A missing `ReferenceGrant` gives `ResolvedRefs=False` with `RefNotPermitted`, and requests to that backend return 500, although `apply` succeeded.
>
> **Follow-up:** *What is GAMMA?* Using routes with a Service as `parentRef` for mesh east-west traffic.

> [!question]- 51. Which RBAC permissions amount to privilege escalation?
> | Permission | Why it is dangerous |
> |---|---|
> | `create pods` or workload controllers | Run as any ServiceAccount in the namespace; node access if admission allows |
> | `get`/`list`/`watch` secrets | Read tokens and credentials |
> | `pods/exec` | Take over a running workload |
> | `escalate`, `bind` | Grant rights you do not hold |
> | `impersonate` | Act as another identity, including admin groups |
> | `serviceaccounts/token` create | Mint tokens |
> | `nodes/proxy` | Reach the kubelet API, even `get` can be enough to exec |
> | Write webhooks or admission policies | Rewrite or disable admission |
>
> A realistic chain: leaked CI token with `create pods` in one namespace, then a pod with `hostPath: /`, then the node's kubelet credentials and every secret on it. The namespace boundary did not help; Pod Security enforcement would have.
>
> Review wildcards and ClusterRoleBindings, and test with `kubectl auth can-i --list --as=...`.
>
> **Follow-up:** *Why disable token automounting on the default ServiceAccount?* A later binding to it would silently apply to every pod.

> [!question]- 52. How would you harden the control plane and kubelet?
> Apiserver:
> - No anonymous access beyond health endpoints; `--authorization-mode=Node,RBAC`.
> - `NodeRestriction` admission, audit logging with a sensible policy.
> - Encryption at rest with KMS; private endpoint.
>
> etcd: client and peer mTLS, its own CA, not exposed to the network, snapshots treated as secrets.
>
> Kubelet:
> ```yaml
> authentication: { anonymous: { enabled: false } }
> authorization: { mode: Webhook }
> readOnlyPort: 0
> ```
>
> Encryption subtleties: the **first** provider in `EncryptionConfiguration` encrypts writes, so `identity` first means nothing is encrypted. Existing Secrets stay plaintext until rewritten. Local keys sit on the same node; KMS separates them. It does not protect against someone with `get secrets`.
>
> CIS tools such as `kube-bench` check configuration, not who holds admin or whether NetworkPolicies work. Use the matching profile on managed clusters.
>
> **Follow-up:** *What can you control on managed clusters?* RBAC, workloads, network policy, admission, audit export; not most apiserver flags.

> [!question]- 53. How do you secure the supply chain and detect runtime attacks?
> Supply chain:
> - Scan in CI and generate SBOMs.
> - Sign images (cosign/Sigstore) and verify signature and builder identity **at admission**.
> - Pin by digest and allowlist registries.
>
> CI scanning alone is a quality gate: anyone who can push or edit the pipeline can bypass it. Admission checks apply to every pod creation.
>
> Workload baseline: non-root, read-only root filesystem, drop all capabilities, `allowPrivilegeEscalation: false`, seccomp `RuntimeDefault`, no service account token unless needed. Block the cloud metadata endpoint from pods.
>
> Runtime:
> - Falco or Tetragon for shells in containers, unexpected mounts, sensitive file reads.
> - Audit logs for `pods/exec`, RBAC changes, new cluster-admin bindings, 403 spikes.
>
> Log Secrets at `Metadata` level only, or the audit log will contain secret values. Start with a few well-owned alerts; untuned rules get ignored.
>
> **Follow-up:** *What do user namespaces add?* `hostUsers: false` maps container root to an unprivileged host user, reducing escape impact.

> [!question]- 54. Which multi-tenancy models exist, and how do you choose?
> | Model | Isolates | Weakness |
> |---|---|---|
> | Namespace + RBAC, quota, NetworkPolicy, PSA | API and policy | Shared kernel and cluster-scoped objects |
> | Dedicated node pools | Compute | Shared control plane |
> | Sandboxed runtime (gVisor, Kata) | Kernel | Overhead, shared control plane |
> | Virtual cluster | API, CRDs | Shared nodes unless also isolated |
> | Cluster per tenant | Nearly everything | Cost and fleet operations |
>
> Choose by trust level. Internal teams usually fit namespaces with a strong baseline. Running untrusted customer code needs sandboxing plus dedicated nodes, or separate clusters.
>
> Often-missed shared resources: PIDs, ephemeral disk, conntrack, pod IPs, API server capacity, DNS names, ingress hostnames, cloud node identity.
>
> Controls mostly fail open: no quota means unlimited, no policy means allow-all, no PSA label means privileged. Generate them automatically for every new namespace and audit for their absence.
>
> **Follow-up:** *Are namespaces a security boundary?* Administrative, not against container escape.

> [!question]- 55. How do CRD versioning and storage versions work?
> A CRD can serve several versions, but exactly one is the storage version. The apiserver converts on read and write, using strategy `None` (only `apiVersion` changes) or a conversion webhook for real schema changes.
>
> Changing the storage version does not rewrite existing objects. `status.storedVersions` lists versions that may still be in etcd.
>
> Safe removal:
> 1. Add the new version and make it storage.
> 2. Move clients to it.
> 3. Rewrite all objects (storage version migration or a no-op replace).
> 4. Remove the old entry from `status.storedVersions`.
> 5. Stop serving, then delete the version.
>
> A conversion webhook outage breaks reads and watches too, not only writes, so informers cannot sync. It is a critical dependency while more than one version is served.
>
> For built-in APIs, removed versions do not damage stored objects; only clients still using the old version fail.
>
> **Follow-up:** *Why the status subresource?* It separates spec and status writers, and status writes do not bump `generation`.

> [!question]- 56. How do you run an admission webhook without causing an outage?
> Understand `failurePolicy`: `Fail` (default) rejects requests when the webhook is unreachable; `Ignore` lets them through unchecked.
>
> The classic deadlock: a `Fail` webhook matches pods in its own namespace, all its pods die, and the replacements cannot be admitted.
>
> Protections:
> - Exclude its own namespace and `kube-system` with `namespaceSelector`.
> - Narrow `rules` and use `matchConditions`; never match `*/*`.
> - `timeoutSeconds` 2-5 (default 10, max 30).
> - Several replicas, PDB, spread, high priority.
> - Idempotent mutation (it may be reinvoked).
> - Monitor latency, rejections and certificate expiry.
>
> Break-glass works because webhooks are not called for webhook configuration objects:
>
> ```bash
> kubectl delete validatingwebhookconfiguration my-policy
> ```
>
> Pause GitOps self-heal first. `objectSelector` is not a security boundary, since users control object labels.
>
> **Follow-up:** *Where can latency add up?* Mutating webhooks are serial, so their latencies sum.

> [!question]- 57. What is the version skew policy, and in which order do you upgrade?
> | Component | Allowed versus apiserver |
> |---|---|
> | HA apiservers | Within 1 minor of each other |
> | Controller manager, scheduler | Same or 1 older |
> | Kubelet, kube-proxy | Up to 3 older (1.28+), never newer |
> | kubectl | ±1 |
>
> Order: back up, control plane one minor at a time, compatible add-ons (CNI, CSI, CoreDNS, kube-proxy, autoscaler), then nodes. Add-ons that must already support the new version, especially admission webhooks, go **before** the control plane.
>
> Kubelet skew lets you do several control plane hops and roll nodes once, though keeping skew small is safer.
>
> Treat a control plane upgrade as not reversible; managed providers generally do not offer a simple downgrade. Nodes and add-ons can be rolled back.
>
> Node strategies: surge replacement, blue-green node pools, or in-place upgrades.
>
> **Follow-up:** *When use blue-green clusters?* Large version jumps or architecture changes, when everything is reproducible from code.

> [!question]- 58. Can HPA and VPA work together? How does VPA apply changes?
> Not on the same CPU or memory metric. VPA changes the request, which is the denominator of HPA utilization, so the two feed back into each other.
>
> Safe patterns: HPA on an external or custom metric with VPA on resources; HPA on CPU with VPA only on memory; or VPA `Off` for recommendations only.
>
> VPA has a recommender, an updater that evicts pods, and an admission controller that sets requests on new ones. Modes are `Off`, `Initial` and `Recreate`; `Auto` is deprecated in recent VPA releases, and `InPlaceOrRecreate` uses in-place resize where possible; `InPlace` (alpha, VPA 1.7.0) never evicts.
>
> In-place pod resize uses the `resize` subresource. It was beta in 1.33 and GA in 1.35. `resizePolicy` says whether a container must restart; shrinking memory needs particular care.
>
> Gotchas: a single replica can be evicted by VPA, and recommendations without `maxAllowed` may exceed node size, leaving pods Pending.
>
> **Follow-up:** *What does `controlledValues: RequestsOnly` change?* Limits stay, which can change the QoS class.

> [!question]- 59. Overlay or native routing? What MTU and IP planning issues follow?
> Overlay (VXLAN, Geneve, IPIP) wraps pod packets in node-to-node packets: works over any network, but adds overhead and hides pod IPs from the underlay. Native routing (BGP, cloud routes, VPC IPs) has no encapsulation but the network must route pod addresses.
>
> VXLAN costs about 50 bytes, so a 1500 underlay means pod MTU 1450. A wrong MTU gives the classic symptom: handshakes and small requests work, large transfers hang.
>
> ```bash
> ping -M do -s 1422 <pod-ip>
> ```
>
> Ensure firewalls allow the encapsulation: VXLAN UDP (4789 or 8472), IPIP is IP protocol 4.
>
> IP planning: a `/16` pod CIDR with `/24` per node caps you at 256 nodes. Pod and Service ranges must not overlap with connected networks. VPC-native CNIs can exhaust subnets, and instance interface limits cap pods per node; prefix delegation helps on AWS.
>
> **Follow-up:** *Symptom of a blocked encapsulation port?* Same-node traffic works, cross-node fails.

> [!question]- 60. How do you reason about Kubernetes cost and bin-packing?
> Track allocatable, requested and used.
>
> - Allocation efficiency = requests / allocatable (platform's problem).
> - Request efficiency = usage / requests (application teams' problem).
>
> They multiply: 70% × 40% is only 28% true efficiency. The bill follows requests, not usage.
>
> Levers:
> - Rightsize requests from percentiles or VPA recommendations.
> - Remove unnecessary scheduling constraints, especially required host anti-affinity.
> - Fewer larger nodes reduce DaemonSet and reserved overhead, at the cost of blast radius.
> - Consolidation, `MostAllocated` scoring.
> - Spot with many instance types, PDBs and interruption handling; keep quorum members off it.
> - Clean up unused PVCs, released PVs and orphaned load balancers.
>
> Do not target 100%: rollouts and node failures need headroom. Blanket do-not-evict annotations silently disable consolidation.
>
> **Follow-up:** *Why check requests before removing nodes that look idle?* Low usage with high requests means new pods would go Pending.

> [!question]- 61. etcd snapshot or Velero? What must a DR plan cover?
> | Method | Restores | Limit |
> |---|---|---|
> | etcd snapshot | Entire cluster state to a point in time | Self-managed only; no volume data |
> | Velero objects | Selected namespaces or resources, any cluster | Not volume data by itself |
> | Velero CSI snapshot | Volumes, fast | Usually tied to provider and region |
> | Velero file backup or data movement | Portable volume data | Slower |
> | GitOps | Declared manifests | Not data or generated secrets |
>
> With good GitOps, rebuilding stateless services is often faster than restoring. What Git lacks is volume data, operator-generated Secrets and PV bindings.
>
> Back up the PKI and the encryption key configuration along with etcd snapshots, or they are unusable.
>
> Application consistency needs hooks or, for databases, their native backup and point-in-time recovery.
>
> Protect the backup bucket with immutability, and test restores regularly with RTO and RPO measured.
>
> **Follow-up:** *Default Velero restore behavior for existing objects?* It skips them.

> [!question]- 62. How do StatefulSet update strategies work?
> `RollingUpdate` replaces pods from the highest ordinal down, one at a time, waiting for Ready plus `minReadySeconds`. `OnDelete` updates a pod only when you delete it.
>
> ```yaml
> minReadySeconds: 30
> updateStrategy:
>   type: RollingUpdate
>   rollingUpdate: { partition: 2 }
> ```
>
> `partition: 2` updates only ordinals 2 and above, a built-in canary. A pod below the partition that is deleted returns with the old revision. Lower the value step by step, checking application health.
>
> The known trap: with ordered management, a bad revision stalls, and reverting the template is not enough because the controller is waiting for the broken pod to become Ready. Delete that pod after reverting.
>
> `maxUnavailable` for StatefulSets allows parallel updates; check its feature status in your version.
>
> Some database operators skip StatefulSets to control order (replicas first, primary last) and remove arbitrary members.
>
> **Follow-up:** *Does a PDB pace this rollout?* No.

## Scenario

> [!question]- 63. A pod is Pending with "Insufficient cpu", but nodes show 20% CPU usage. What do you do?
> The scheduler counts requests, not usage, so both facts can be true.
>
> 1. Read the event: `kubectl describe pod`. Note every reason and its node count.
> 2. Compare on nodes: `kubectl describe node <n>`, "Allocated resources". Requests near allocatable confirm it.
> 3. Check the pod's own request. It may be larger than any node can offer.
> 4. Check the autoscaler: logs or events explain why it did not add a node (group at max, limits, no matching instance type, quota).
> 5. Remember other constraints: the message can also list taints, affinity or volume zone that shrink the candidate set.
>
> Fixes, in order of preference: rightsize over-requested workloads; add capacity or fix the autoscaler; lower this pod's request if it is inflated; consider larger nodes if free space is fragmented.
>
> Prevention: track allocation and request efficiency, use VPA recommendations, and alert on pods Pending for more than a few minutes.
>
> **Follow-up:** *No events at all?* Check `schedulerName`, `schedulingGates` and whether the scheduler is running.

> [!question]- 64. `kubectl apply` of a Deployment succeeds, but no pods appear.
> Pod creation is a separate, asynchronous step, so look one level down.
>
> ```bash
> kubectl get deploy,rs -n team-a
> kubectl describe rs -n team-a <rs>
> ```
>
> `DESIRED 3, CURRENT 0` with a `FailedCreate` event means the apiserver rejects the pods. The message tells you which:
> - `violates PodSecurity`: add the required `securityContext` fields.
> - `exceeded quota` or `must specify requests`: adjust quota, requests or add a LimitRange.
> - `admission webhook denied`: read the policy message.
> - `failed calling webhook`: the webhook is down or unreachable.
> - ServiceAccount not found: create it.
>
> No ReplicaSet at all: check the Deployment status, whether it is paused, and whether the controller manager is working.
>
> Prevention: `warn` mode for Pod Security, policy checks at the workload level, server-side dry run in CI, and alerts on unavailable replicas or `FailedCreate`.
>
> **Follow-up:** *Why did the CD tool report success?* It applied the Deployment; wait for rollout health, not just apply.

> [!question]- 65. A Java service goes into CrashLoopBackOff after a release, with no error in its logs.
> 1. `kubectl describe pod`: look at last state, exit code and events.
> 2. Exit 143 or 137 with `Liveness probe failed` events means the kubelet is killing it.
> 3. `OOMKilled` means a memory problem instead: compare heap plus off-heap with the limit.
> 4. Read `kubectl logs --previous`.
>
> A common story: startup now takes 55 s, but liveness allows `10 + 10 × 3 = 40 s`. A low CPU limit makes JVM warm-up slower still, and `timeoutSeconds: 1` fails under throttling.
>
> Fix:
> ```yaml
> startupProbe:
>   httpGet: { path: /healthz, port: 8080 }
>   periodSeconds: 10
>   failureThreshold: 30
> ```
>
> Also check CPU throttling and raise or remove the CPU limit.
>
> Prevention: startup probes for slow starters, liveness that checks only the process, and load testing with production resource settings.
>
> **Follow-up:** *Exit 0 in a loop?* The command finishes; the image or command is wrong for a long-running service.

> [!question]- 66. A Service returns connection refused or timeouts. How do you debug it?
> Go layer by layer.
>
> ```bash
> kubectl get endpointslices -l kubernetes.io/service-name=api -o wide
> kubectl get pods -l app=api -o wide
> ```
>
> 1. No endpoints: selector or label mismatch, or wrong namespace.
> 2. Endpoints not ready: investigate the readiness probe.
> 3. From a debug container, call the **pod IP** and target port. Refused means nothing listens there: wrong port or bound to `127.0.0.1`. Timeout means policy or network.
> 4. Pod IP works but ClusterIP fails: check `targetPort` and kube-proxy or eBPF on the client's node.
> 5. ClusterIP works but name fails: DNS.
> 6. Timeouts: NetworkPolicy on both sides, then same-node versus cross-node, cloud firewalls, MTU.
>
> Compare with a healthy neighbor service at each step.
>
> Prevention: alert on zero ready endpoints, use named ports, and keep NetworkPolicies in the same review as the service.
>
> **Follow-up:** *Distroless image with no shell?* `kubectl debug -it <pod> --image=nicolaka/netshoot --target=app`.

> [!question]- 67. About 1% of requests suddenly take 5 extra seconds after the cluster grew.
> A round number like 5 s suggests a timeout; 5 s is the default DNS resolver timeout.
>
> 1. Traces: confirm the time is spent before the outbound connection, in name resolution.
> 2. Loop lookups from a debug container and count failures.
> 3. Check CoreDNS: replica count, CPU usage, throttling, latency and SERVFAIL metrics. Replicas sized for a small cluster are common.
> 4. On the client node, `conntrack -S`: rising `insert_failed` points to the UDP race between parallel A and AAAA queries.
> 5. Check `ndots:5` amplification of external names, and cloud resolver rate limits.
>
> Fixes: NodeLocal DNSCache, scale CoreDNS with cluster size, remove its CPU limit, use trailing-dot names or lower `ndots`.
>
> Verify with the same lookup loop and p99 latency.
>
> Prevention: autoscale CoreDNS proportionally and alert on DNS error rate and latency.
>
> **Follow-up:** *Does `single-request-reopen` help Alpine images?* No, musl ignores that glibc option.

> [!question]- 68. Pods are being evicted from a node where requested memory is only 37%.
> A big gap between requests and actual usage is the sign.
>
> 1. `kubectl describe node`: confirm `MemoryPressure` and see requests.
> 2. `kubectl top pods -A --sort-by=memory`, filtered to that node.
> 3. Check QoS. BestEffort or badly under-requested pods are invisible to the scheduler and keep landing there.
> 4. Check system daemons: unreserved or unenforced kubelet and runtime memory eats the margin.
> 5. If `free` shows memory available, note that the kubelet counts **active** page cache as used.
>
> Fixes: give the heavy workloads realistic requests (and limits), add a LimitRange so the namespace cannot create BestEffort pods, configure system and kube reservations, and use a more sensible eviction threshold with a soft tier.
>
> Expect less schedulable capacity afterwards; roll node config out gradually so you do not trade evictions for Pending pods.
>
> Prevention: alert when usage greatly exceeds requests.
>
> **Follow-up:** *Why is adding nodes not the fix?* New nodes are mis-filled the same way.

> [!question]- 69. A new stateful pod is stuck with a volume node affinity conflict or `ContainerCreating` across zones.
> Find out which zone the volume is in and which zones can run the pod.
>
> ```bash
> kubectl get pv <pv> -o jsonpath='{.spec.nodeAffinity}'
> kubectl get nodes -L topology.kubernetes.io/zone
> kubectl get sc <class> -o jsonpath='{.volumeBindingMode}'
> ```
>
> A bound zonal PV is a hard scheduling constraint, so the pod normally stays Pending if that zone lacks capacity, has a taint, or conflicts with affinity or spread. If a pod is forced onto a node, for example by setting `nodeName`, attach fails instead.
>
> Root cause is often `Immediate` binding: the zone was chosen before scheduling.
>
> Immediate remedy: restore capacity in the volume's zone. Or, if there is no data, delete the PVC and recreate with a `WaitForFirstConsumer` class. With data, snapshot and restore into the target zone, or rebuild the replica through the application.
>
> Prevention: `WaitForFirstConsumer` by default, and capacity planned per zone.
>
> **Follow-up:** *Does changing the class fix existing volumes?* No.

> [!question]- 70. A node dies. Why is the StatefulSet pod not replaced, and what do you do?
> The kubelet cannot confirm that the old pod stopped. After the node is marked unreachable and the 300 s toleration passes, the pod shows `Terminating`, but the StatefulSet will not create a second pod with the same identity. That avoids two writers on one volume.
>
> Deployments do get replacements, though an RWO volume may then show `Multi-Attach error`.
>
> Steps:
> 1. Establish whether the machine is really powered off, using the cloud console or out-of-band management.
> 2. If it will return, wait.
> 3. If it is confirmed off, apply the out-of-service taint:
>
> ```bash
> kubectl taint node <n> node.kubernetes.io/out-of-service=nodeshutdown:NoExecute
> ```
>
> This force-deletes pods and detaches volumes. Deleting the Node object of a terminated instance also works. Remove the taint when the node is recovered.
>
> Never `kubectl delete pod --force` while the node might still be running: split-brain.
>
> Prevention: application replication across zones.
>
> **Follow-up:** *Can the pod move to another zone?* Not with a zonal volume.

> [!question]- 71. No pods can be created anywhere; errors say "failed calling webhook".
> A `failurePolicy: Fail` webhook is unavailable and its scope is too broad. It may be deadlocking its own recovery.
>
> 1. The error names the webhook.
> 2. Check its Service, EndpointSlices and pods. If pods cannot be recreated because of the webhook itself, that is the deadlock.
> 3. Distinguish other causes: expired or mismatched certificate (`x509`), blocked port from the control plane (timeout).
> 4. Break glass: pause GitOps sync, then set `failurePolicy: Ignore` or delete the configuration.
>
> ```bash
> kubectl get validatingwebhookconfigurations,mutatingwebhookconfigurations
> kubectl delete validatingwebhookconfiguration <name>
> ```
>
> 5. Restore the webhook, re-enable the configuration and review what was admitted unchecked.
>
> Prevention: exclude its own and system namespaces, several replicas with PDB and priority, short timeout, certificate and availability alerts, or replace it with `ValidatingAdmissionPolicy`.
>
> **Follow-up:** *Is deleting safe for a security policy?* It opens a gap; record the window and audit it.

> [!question]- 72. The API rejects writes with "mvcc: database space exceeded".
> etcd hit its backend quota and raised the `NOSPACE` alarm; writes are refused.
>
> 1. Confirm with `etcdctl alarm list` and `endpoint status -w table`.
> 2. Take a snapshot first.
> 3. Find what grew: count keys by resource. Events, ReplicaSets, Secrets or a runaway custom resource are typical. Stop the writer.
> 4. Compact to the current revision.
> 5. Defragment one member at a time, leader last.
> 6. `etcdctl alarm disarm`, then verify writes.
>
> ```bash
> etcdctl compact <revision>
> etcdctl defrag --endpoints=https://etcd-2:2379
> etcdctl alarm disarm
> ```
>
> Raise the quota only after finding the cause. Compaction alone is not enough, because the quota looks at file size.
>
> Prevention: alert at about 80% of quota, watch object counts, limit revision history and set TTLs on finished Jobs.
>
> **Follow-up:** *On a managed cluster?* You cannot run etcdctl: stop the writer, delete objects and contact the provider.

> [!question]- 73. After a nightly batch, the cluster never scales down.
> Ask the autoscaler why before guessing.
>
> ```bash
> kubectl -n kube-system logs deploy/cluster-autoscaler | grep -i scale
> kubectl get pdb -A
> ```
>
> Typical blockers:
> - PDBs with 0 allowed disruptions, often because a replica is already unhealthy.
> - Bare pods with no controller.
> - Pods with local storage such as `emptyDir`.
> - `kube-system` Deployments without a PDB.
> - `safe-to-evict: "false"` or, for Karpenter, `do-not-disrupt`.
> - Requests still above the utilization threshold, even if usage is low.
> - Affinity that leaves nowhere to move pods; node group minimum size.
>
> Fixes: repair the unhealthy replica, leave PDB slack, delete stray pods, set TTL on Jobs, annotate replaceable scratch users as safe to evict.
>
> Prevention: admission rules against bare pods and zero-disruption PDBs, and alerts on low allocation efficiency.
>
> **Follow-up:** *Single replica with `minAvailable: 1`?* It pins the node permanently.

> [!question]- 74. Weeks after a successful upgrade, a deploy fails with `no matches for kind`.
> The manifest uses an API version removed by the upgrade. Running objects were unaffected, so nobody noticed until the next apply.
>
> 1. Read the error for the group and version, and compare with `kubectl api-resources`.
> 2. Update `apiVersion` and any changed fields. For example, `networking.k8s.io/v1` Ingress requires `pathType` and a new backend structure.
> 3. If Helm fails because the stored release references the old version, fix it with the `helm-mapkubeapis` plugin.
> 4. Sweep all repositories and releases for other cases.
>
> ```bash
> pluto detect-files -d ./manifests
> pluto detect-helm -o wide
> kubectl get --raw /metrics | grep apiserver_requested_deprecated_apis
> ```
>
> Each source has blind spots: the metric sees only live callers, live scans miss dormant files.
>
> Prevention: CI checks against the next one or two target versions, and a pre-upgrade gate.
>
> **Follow-up:** *Can you just downgrade?* Usually not for the control plane; roll forward.

> [!question]- 75. A node drain hangs during a maintenance window.
> Find what refuses or delays eviction.
>
> ```bash
> kubectl get pdb -A
> kubectl get pods -A --field-selector spec.nodeName=<node>
> ```
>
> - `Cannot evict pod as it would violate the pod's disruption budget`: allowed disruptions are zero.
> - Pod stuck `Terminating`: long grace period, hanging `preStop`, finalizer or volume unmount problem.
> - Drain refuses to start: DaemonSet pods (`--ignore-daemonsets`), `emptyDir` (`--delete-emptydir-data`), bare pods (`--force`). Understand the data loss before using these.
>
> For a PDB block: repair unhealthy replicas, temporarily scale up so one disruption is allowed, or agree a budget change with the owner. `--disable-eviction` bypasses budgets and is a last resort, never for quorum systems.
>
> Prevention: pre-flight check for zero-disruption PDBs, `maxUnavailable` budgets, `unhealthyPodEvictionPolicy: AlwaysAllow`, and replacement capacity in the right zones.
>
> **Follow-up:** *Estimate rollout time?* Nodes divided by parallelism, times the per-node cycle.

> [!question]- 76. A namespace is stuck in Terminating.
> The namespace controller cannot delete or even list everything inside it.
>
> ```bash
> kubectl get ns old -o jsonpath='{.status.conditions}'
> kubectl get apiservices | grep False
> ```
>
> Conditions tell you which of two classes it is:
> 1. **Discovery failure**: an aggregated `APIService` has no healthy backend. Restore it, or delete the APIService if it is truly abandoned.
> 2. **Remaining objects with finalizers**: identify them and their controller.
>
> ```bash
> kubectl api-resources --verbs=list --namespaced -o name \
>   | xargs -n1 kubectl get -n old --ignore-not-found -o name
> ```
>
> Restore the controller so it can finish cleanup. If that is impossible, clean up the external resources yourself, then remove the finalizer on those objects.
>
> Do not force-finalize the namespace itself as a shortcut: it can orphan objects in etcd and external resources.
>
> Prevention: delete custom resources before uninstalling their operator.
>
> **Follow-up:** *A webhook can cause this?* Yes, one denying or failing on updates or deletes.

> [!question]- 77. Every deployment causes a short burst of 502s.
> 1. Correlate the errors with pod termination and startup.
> 2. Errors at **startup** mean readiness passes too early. Make it reflect real ability to serve.
> 3. Errors at **shutdown** mean the endpoint removal race: the app stops before load balancers stop sending.
> 4. Check SIGTERM handling and whether PID 1 receives the signal.
> 5. Check keepalive and idle timeouts between the proxy and the app, and external load balancer deregistration delay.
> 6. Check capacity: `maxUnavailable` may remove too much at once.
>
> Fix:
> ```yaml
> strategy: { rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } }
> ```
> plus a `preStop` sleep longer than endpoint propagation, graceful draining and a sufficient grace period. For cloud load balancers targeting pod IPs, use readiness gates so a new pod counts only once the balancer sees it healthy.
>
> Prevention: run a load test during a rollout in CI or staging and require zero errors.
>
> **Follow-up:** *Does a PDB help?* No, it does not govern rollouts.

> [!question]- 78. A patch rollout of a 5-member quorum database caused an outage, although pods updated one at a time.
> The controller waits only for Kubernetes readiness. A shallow TCP probe marked each restarted member Ready before it rejoined and caught up, so the next one was stopped too early. With two members effectively unavailable there was no margin, and one more blip lost quorum.
>
> Immediate response: stop the rollout (raise the `partition` to the replica count), let members rejoin, verify membership and data health before continuing. If a bad revision stalled, revert and delete the stuck pod.
>
> Fixes:
> - Readiness that means "caught-up voting member".
> - `minReadySeconds` as a soak.
> - Partitioned rollout with application checks between steps.
> - PDB `maxUnavailable: 1` for drains (it does not pace the rollout).
> - Members spread across three zones.
> - Consider a mature operator that understands membership.
>
> Watch a trap: if readiness depends on quorum, combine it with `publishNotReadyAddresses` for peer discovery.
>
> **Follow-up:** *Should liveness check quorum too?* No; it would restart healthy members during a partition.

> [!question]- 79. Design a disaster recovery test for a stateful namespace.
> Define RTO and RPO first, then prove them.
>
> 1. Back up: objects plus volume data copied off the storage provider or region, with the database's own consistent backup.
> 2. Restore into an isolated cluster, with the backup location read-only so it cannot delete production backups.
> 3. Map StorageClasses, and use a separate namespace if useful.
> 4. Check for things remapping does not rewrite: hostnames in config, cloud IAM role annotations, ingress hosts.
> 5. Block side effects: restored jobs and consumers must not call production systems.
> 6. Verify at the application level: data counts, business invariants, a real transaction, not just `Completed`.
> 7. Record timings and fix gaps; repeat on a schedule.
>
> Think about order: CRDs and operators, secrets, storage, database, then applications.
>
> Gotchas: certificate reissue rate limits, a container registry in the failed region, and database hooks that do not really quiesce. PostgreSQL's `pg_backup_start` and `pg_backup_stop` must run in one session, so separate exec hooks do not work.
>
> **Follow-up:** *Restore over a running namespace?* Existing objects are skipped, giving a mixed state.

