# Deep Dive: Kubernetes Troubleshooting

> **Scope:** a layered diagnostic method for Kubernetes failures — admission, scheduling, kubelet
> and runtime, pod networking, Service/DNS, node health, control plane, application. Tier 1
> overview: `../kubernetes.md`. Related deep-dives: `kubernetes-scheduler-internals.deep-dive.md`
> (Filter/Score), `kubernetes-resource-management-qos.deep-dive.md` (OOM, throttling, eviction),
> `kubernetes-networking-cni-kubeproxy.deep-dive.md` (datapath), `kubernetes-storage-csi-internals.deep-dive.md`
> (attach/mount), `admission-control-webhooks.deep-dive.md` (webhook failures),
> `etcd-control-plane-internals.deep-dive.md` (API server/etcd latency).

## Table of Contents

- [The Layered Diagnostic Model](#the-layered-diagnostic-model)
- [Evidence Sources and How Long They Live](#evidence-sources-and-how-long-they-live)
- [Pod Lifecycle and Status Decoding](#pod-lifecycle-and-status-decoding)
- [Layer 1 Admission and API Rejections](#layer-1-admission-and-api-rejections)
- [Layer 2 Pods Stuck in Pending](#layer-2-pods-stuck-in-pending)
- [Layer 3 Scheduled but Not Starting](#layer-3-scheduled-but-not-starting)
- [CrashLoopBackOff and Exit Codes](#crashloopbackoff-and-exit-codes)
- [Probes That Cause Outages](#probes-that-cause-outages)
- [Layer 4 Pod Networking](#layer-4-pod-networking)
- [Layer 5 Services and DNS](#layer-5-services-and-dns)
- [Node-Level Failures](#node-level-failures)
- [Stuck Terminating and Finalizers](#stuck-terminating-and-finalizers)
- [Control Plane Symptoms](#control-plane-symptoms)
- [Layer 6 Application Issues That Look Like Infrastructure](#layer-6-application-issues-that-look-like-infrastructure)
- [Debugging Without a Shell](#debugging-without-a-shell)
- [Worked Example Intermittent 5s Latency Traced to DNS](#worked-example-intermittent-5s-latency-traced-to-dns)
- [Cluster-Wide Symptom Triage](#cluster-wide-symptom-triage)
- [Interview and Review Questions](#interview-and-review-questions)

---

## The Layered Diagnostic Model

Identify *which layer* owns the failure before reading application logs. A request or rollout
passes the layers in this order:

```
 kubectl apply / controller
        |
        v
 [1] API + admission ........ authn, authz, mutating/validating webhooks, PSA, quota, schema
        |  object persisted in etcd
        v
 [2] Scheduling ............. kube-scheduler Filter/Score -> spec.nodeName set
        |
        v
 [3] Kubelet + runtime ...... image pull, volume attach/mount, sandbox (CNI ADD), container start
        |
        v
 [4] Pod networking ......... pod IP, routes, CNI policy, node-to-node path
        |
        v
 [5] Service + DNS .......... EndpointSlices, kube-proxy/eBPF rules, CoreDNS
        |
        v
 [6] Application ............ process health, dependencies, pools, GC, timeouts
```

- **Rule of thumb** — confirm each lower layer with one cheap read before going higher.
- **Cost of skipping** — "the app returns 502" is frequently layer 5 (empty endpoints) or layer 3
  (half the replicas never started), not application code.
- **Direction** — debug bottom-up for a new rollout, top-down for a regression in a previously
  working service (compare against a known-good peer at every layer).

| Layer | One-command proof it is healthy |
|---|---|
| 1 Admission | `kubectl get <kind> <name>` returns the object; `kubectl get rs` shows `DESIRED == CURRENT` |
| 2 Scheduling | `kubectl get pod <p> -o jsonpath='{.spec.nodeName}'` is non-empty |
| 3 Kubelet | `kubectl get pod <p> -o jsonpath='{.status.containerStatuses[*].state}'` shows `running` |
| 4 Pod network | `kubectl debug` into pod, `ip addr` + reach a peer pod IP |
| 5 Service/DNS | `kubectl get endpointslices -l kubernetes.io/service-name=<svc>` lists ready addresses |
| 6 Application | app metrics/logs, dependency checks, request traces |

> **Key insight:** most wasted incident time comes from debugging layer 6 while a lower layer is
> broken. One read per layer costs seconds; a wrong layer costs the incident.

**Gotcha:** a layer can be *partially* healthy — 2 of 6 replicas Pending still lets the Service
answer, so the symptom is latency or 503 bursts, not a clean outage. Always count, not just check.

---

## Evidence Sources and How Long They Live

| Source | Command | Retention / caveat |
|---|---|---|
| Events | `kubectl events --for pod/<p>` (kubectl ≥1.26) or `kubectl get events --field-selector involvedObject.name=<p>` | Default `--event-ttl=1h` on kube-apiserver; deduplicated with `count`; gone after the TTL |
| Pod status | `kubectl get pod <p> -o yaml` → `status.conditions`, `containerStatuses[].lastState` | Only the **last** terminated state is kept |
| Container logs | `kubectl logs <p> -c <c> [--previous]` | Current + one previous instance; rotated by kubelet (`containerLogMaxSize` 10Mi, `containerLogMaxFiles` 5 defaults) |
| Kubelet journal | `journalctl -u kubelet --since "-30m"` on the node, or `kubectl debug node/<n>` | Node-local; lost with the node |
| Runtime | `crictl ps -a`, `crictl inspect <id>`, `crictl logs <id>` on node | Node-local |
| Control plane | API server/scheduler/controller-manager logs; managed clusters: provider log export (EKS control plane logging to CloudWatch, must be enabled per log type) | Off by default on EKS |
| Audit log | API server audit backend | Only if an audit policy is configured |
| Metrics | Prometheus `kube_pod_container_status_last_terminated_reason`, `container_cpu_cfs_throttled_periods_total` | Scrape interval resolution |

```bash
# Live, cluster-wide, chronological event stream — run in a dedicated terminal during an incident
kubectl get events -A --watch --sort-by=.lastTimestamp

# Only warnings, last hour, newest last
kubectl get events -A --field-selector type=Warning --sort-by=.lastTimestamp | tail -50

# Everything that happened to one object (pods, its ReplicaSet, its PVC)
kubectl events -n shop --for replicaset/api-7d9f8c --watch
```

> **Key insight:** events are the only layer-1-to-3 evidence that does not require node access,
> and they expire after one hour by default. Capture them (`kubectl get events -A -o yaml > ev.yaml`)
> at the start of an incident, before they age out.

**Gotcha:** `--sort-by=.lastTimestamp` misorders events that only populate `eventTime` (events.k8s.io/v1
from newer components); `kubectl events` sorts correctly across both fields.

---

## Pod Lifecycle and Status Decoding

```
 Pending ──(scheduled)──> Pending(ContainerCreating / Init:N/M / PodInitializing)
    │                                   │
    │ unschedulable                     ├─> Running ──> Succeeded (all exited 0, restartPolicy Never/OnFailure)
    ▼                                   │       │
 FailedScheduling event                 │       └─> Failed (non-zero, no restart)
                                        └─> Waiting reason: ImagePullBackOff / CrashLoopBackOff /
                                                            CreateContainerConfigError / RunContainerError
```

- **`STATUS` column is synthesised by kubectl** — it shows the most interesting container
  `waiting.reason` or `terminated.reason`, not `status.phase`.
- **`phase`** has only five values: `Pending`, `Running`, `Succeeded`, `Failed`, `Unknown`.
- **Conditions** — `PodScheduled`, `PodReadyToStartContainers` (GA 1.37), `Initialized`,
  `ContainersReady`, `Ready`; the first `False` condition tells you the stuck stage.

| STATUS shown | Layer | Meaning | First check |
|---|---|---|---|
| `Pending` (no node) | 2 | Not scheduled | `FailedScheduling` event |
| `ContainerCreating` | 3 | Sandbox, CNI, volume or pull in progress | Events: `FailedMount`, `FailedCreatePodSandBox` |
| `Init:0/2` | 3/6 | Init container 1 not finished | `kubectl logs <p> -c <init>` |
| `Init:CrashLoopBackOff` | 6 | Init container failing repeatedly | init logs `--previous` |
| `PodInitializing` | 3 | Init done, main containers starting | image pull of main containers |
| `ErrImagePull` / `ImagePullBackOff` | 3 | Registry, auth, tag | event text |
| `InvalidImageName` | 1/3 | Malformed reference | spec typo |
| `CreateContainerConfigError` | 3 | Missing ConfigMap/Secret or key, `runAsNonRoot` vs root image | event text |
| `CreateContainerError` / `RunContainerError` | 3 | Runtime could not create/start (bad command, mount path) | `crictl` / event text |
| `CrashLoopBackOff` | 6 (usually) | Process exits repeatedly | `logs --previous`, exit code |
| `OOMKilled` | 3/6 | Hit `memory.max` | limits vs working set |
| `Error` | 6 | Exited non-zero, not yet restarted | exit code |
| `Completed` | — | Exited 0 | expected for Jobs only |
| `Evicted` | node | kubelet node-pressure eviction | `status.message` |
| `OutOfcpu` / `OutOfmemory` / `NodeAffinity` | node | Kubelet **admission** rejected the pod after scheduling (race or stale scheduler cache) | node allocatable, static pods |
| `Terminating` (long) | — | Finalizers, unreachable node, hung preStop | see Stuck Terminating |
| `Unknown` | node | Node stopped reporting | node conditions |

**Gotcha:** a pod showing `Running` with `READY 0/1` is a readiness failure, not a crash — it is
removed from EndpointSlices and gets no traffic, which looks like "the Service is broken".

---

## Layer 1 Admission and API Rejections

Synchronous failures return to the caller; asynchronous ones (a controller creating pods from a
template) appear only as **events on the owning controller**.

```
 Deployment accepted ──> ReplicaSet created ──> RS controller POST /pods ──X rejected
                                                      │
                                                      └─> Event on ReplicaSet: FailedCreate
                                                          "Error creating: pods ... is forbidden: ..."
```

```bash
kubectl get rs -n shop -l app=api                 # DESIRED 3, CURRENT 0 => pods never admitted
kubectl describe rs -n shop api-7d9f8c | sed -n '/Events/,$p'
```

| Rejection text fragment | Source | Fix direction |
|---|---|---|
| `exceeded quota: ... requested: requests.cpu=...` | ResourceQuota | Raise quota or right-size requests |
| `must specify requests.cpu` (or `limits.memory`) | ResourceQuota on that resource with no LimitRange default | Add requests or a LimitRange |
| `violates PodSecurity "restricted:latest"` | Pod Security Admission | See `pod-security-standards.deep-dive.md` |
| `failed calling webhook "x": ... context deadline exceeded` | Webhook backend down/slow, `failurePolicy: Fail` | Webhook pods, Service, NetworkPolicy to webhook |
| `admission webhook "x" denied the request: ...` | Policy engine (Kyverno/Gatekeeper) | Read the policy message |
| `is forbidden: User "..." cannot create resource` | RBAC | `kubectl auth can-i create pods --as=system:serviceaccount:ns:sa -n ns` |
| `no matches for kind "X" in version "Y"` | Removed API version / CRD not installed | `kubectl api-resources \| grep -i x` |
| `field is immutable` | Changing selector, StatefulSet `volumeClaimTemplates`, Job template | Recreate object |

```bash
# Who can do what — the authoritative RBAC answer
kubectl auth can-i --list --as=system:serviceaccount:shop:api -n shop

# Which webhooks could be intercepting pods in this namespace
kubectl get validatingwebhookconfigurations,mutatingwebhookconfigurations \
  -o custom-columns='NAME:.metadata.name,FAIL:.webhooks[*].failurePolicy,TIMEOUT:.webhooks[*].timeoutSeconds'

# Server-side dry run runs admission (incl. webhooks with sideEffects None/NoneOnDryRun) without persisting
kubectl apply -f deploy.yaml --dry-run=server
```

> **Key insight:** `kubectl apply` succeeding means only the *Deployment* was admitted. Pod-level
> rejections (quota, PSA enforce, pod webhooks) surface on the ReplicaSet, which nobody watches.

**Gotcha:** a webhook with `failurePolicy: Fail` whose backend runs *in the same cluster* can
deadlock recovery — the webhook pods cannot be recreated because pod creation calls the webhook.
Exclude its own namespace via `namespaceSelector`.

---

## Layer 2 Pods Stuck in Pending

```bash
kubectl get pod <pod> -o jsonpath='{.spec.nodeName}'    # empty = not scheduled
kubectl describe pod <pod> | sed -n '/Events/,$p'        # FailedScheduling with per-reason counts
```

The `FailedScheduling` message aggregates per-node Filter results:

```
0/12 nodes are available: 3 Insufficient cpu, 4 node(s) had untolerated taint {dedicated: gpu},
5 node(s) didn't match Pod's node affinity/selector. preemption: 0/12 nodes are available:
3 No preemption victims found for incoming pod, 9 Preemption is not helpful for scheduling.
```

- **Counts sum to the node total** — every node is rejected by its *first* failing filter only.
- **"Preemption is not helpful"** — the failing filter is not resource-related, so evicting lower
  priority pods would not help.

| Message fragment | Cause | Debug |
|---|---|---|
| `Insufficient cpu` / `memory` | Sum of **requests** exceeds allocatable (usage irrelevant) | `kubectl describe node` → Allocated resources |
| `untolerated taint {k: v}` | Taint without matching toleration | `kubectl get nodes -o custom-columns=N:.metadata.name,T:.spec.taints` |
| `didn't match Pod's node affinity/selector` | Label absent/typo | `kubectl get nodes -L <label>` |
| `didn't match pod affinity/anti-affinity rules` | Required anti-affinity with too few nodes/zones | Count domains vs replicas |
| `didn't match pod topology spread constraints` | `whenUnsatisfiable: DoNotSchedule` with skew violated | `maxSkew`, eligible domains |
| `had volume node affinity conflict` | PV pinned to another zone | `kubectl get pv <pv> -o jsonpath='{.spec.nodeAffinity}'` |
| `pod has unbound immediate PersistentVolumeClaims` | PVC not bound (provisioner, StorageClass) | `kubectl describe pvc` |
| `Too many pods` | Node `maxPods` reached (EKS VPC CNI: ENI/IP-derived) | `kubectl get node -o jsonpath='{.status.allocatable.pods}'` |
| `node(s) were unschedulable` | Cordoned | `kubectl get nodes` → `SchedulingDisabled` |
| No event at all | Wrong `schedulerName`, scheduler down, or pod gated (`schedulingGates`, GA 1.30) | `kubectl get pod -o jsonpath='{.spec.schedulerName} {.spec.schedulingGates}'` |

### Worked arithmetic — "Insufficient cpu" on a node that is 20% busy

| Node | Allocatable CPU | Sum of requests | Actual usage | Free for scheduling |
|---|---|---|---|---|
| m5.xlarge (4 vCPU) | 3920m | 3700m | 800m | **220m** |

- A pod requesting `500m` does not fit: 3700 + 500 > 3920.
- `kubectl top node` shows 20% CPU, so the event looks wrong — it is not; the scheduler counts
  **requests**, never usage.
- Fix options: right-size over-requested pods, add nodes, or lower this pod's request.

```bash
# Requests vs allocatable for every node
kubectl describe nodes | grep -A8 'Allocated resources' | grep -E 'Name:|cpu|memory'
# Autoscaler explanation for not scaling up
kubectl -n kube-system get configmap cluster-autoscaler-status -o yaml
kubectl -n kube-system logs deploy/cluster-autoscaler --since=15m | grep -i 'scale-up\|NotTriggerScaleUp'
# Karpenter
kubectl -n kube-system logs deploy/karpenter --since=15m | grep -i 'could not schedule\|incompatible'
```

- **Cluster Autoscaler `NotTriggerScaleUp`** — no node group template can satisfy the pod (selector
  matches no group, group at `maxSize`, GPU/arch mismatch).
- **Karpenter** — "incompatible with nodepool" lists the requirement that excluded every NodePool
  (instance family filters, `capacity-type`, zone). See `autoscaling-hpa-vpa-karpenter.deep-dive.md`.

**Gotcha:** `WaitForFirstConsumer` StorageClasses delay PVC binding until scheduling, so a PVC
shows `Pending` *by design* until a pod using it is scheduled — not a provisioner failure.

---

## Layer 3 Scheduled but Not Starting

Kubelet start sequence — every arrow can fail independently:

```
 pod bound to node
   -> admit (resources, node affinity re-check, OutOfcpu)
   -> volumes: attach (attach-detach controller / CSI ControllerPublish) -> mount (NodeStage/NodePublish)
   -> RunPodSandbox (pause container) -> CNI ADD (IP allocation)
   -> pull images (init first, then main)
   -> create + start init containers, sequentially
   -> create + start main containers (+ native sidecars, restartPolicy: Always init containers, GA 1.33)
   -> startup probe -> readiness/liveness
```

| Event reason | Typical message | Cause |
|---|---|---|
| `FailedAttachVolume` | `Multi-Attach error for volume "pvc-..." Volume is already exclusively attached to one node` | RWO volume still attached to the old (dead/draining) node |
| `FailedMount` | `MountVolume.SetUp failed ... configmap "x" not found` | Missing ConfigMap/Secret (non-optional) |
| `FailedMount` | `Unable to attach or mount volumes: timed out waiting for the condition` | CSI node plugin down, slow attach |
| `FailedCreatePodSandBox` | `failed to setup network for sandbox ... failed to assign an IP address` | CNI IP exhaustion (EKS: subnet or ENI IPs) |
| `FailedCreatePodSandBox` | `plugin type="calico" failed (add): ... connection refused` | CNI daemon not ready on node |
| `Failed` | `Error: container has runAsNonRoot and image will run as root` | `securityContext.runAsNonRoot: true` + image `USER 0` |
| `Failed` | `Error: couldn't find key DB_URL in Secret shop/db` | Missing key in `secretKeyRef` |
| `BackOff` | `Back-off pulling image` | Pull keeps failing |

### Image pull failures

| Error text | Cause | Fix |
|---|---|---|
| `unauthorized` / `401` / `no basic auth credentials` | Missing/expired `imagePullSecrets` (namespace-scoped), ECR token (12h) expired on a static secret | Credential provider, SA `imagePullSecrets` |
| `manifest unknown` / `not found` | Tag not pushed, typo | `crane ls <repo>` / registry UI |
| `no matching manifest for linux/arm64` | Single-arch image on Graviton/ARM node | Multi-arch build, see `../../05-containers-docker/deep-dives/multi-arch-image-builds.deep-dive.md` |
| `toomanyrequests` | Docker Hub rate limit (anonymous per source IP; NAT gateway concentrates a whole cluster on one IP) | Authenticated pulls, pull-through cache |
| `i/o timeout` / `no route to host` | Egress path to registry (NAT, VPC endpoint, proxy) | Node-level `crictl pull` to isolate |
| `x509: certificate signed by unknown authority` | Private registry CA not trusted by containerd | containerd `hosts.toml` / node CA bundle |

```bash
# On the node (or via kubectl debug node/<n>): isolate registry vs kubelet
crictl pull 123456789012.dkr.ecr.ap-southeast-1.amazonaws.com/api:1.4.2
crictl images | grep api
```

**Multi-Attach after node failure:** the attach-detach controller will not detach a volume from a
node that may still be using it. It force-detaches only after `maxWaitForUnmountDuration`
(6 minutes) once the node is confirmed shut down, or immediately when the node carries the
`node.kubernetes.io/out-of-service` taint (non-graceful node shutdown, GA 1.28).

**Gotcha:** `imagePullPolicy: Always` with a mutable tag (`:latest`) makes every restart a fresh
registry call — a registry outage then turns a routine pod reschedule into `ImagePullBackOff`
across the fleet. Pin digests or immutable tags.

---

## CrashLoopBackOff and Exit Codes

CrashLoopBackOff is **not an error state** — it is kubelet waiting before the next restart.

| Restart # | Back-off before next start (default) |
|---|---|
| 1 | 10 s |
| 2 | 20 s |
| 3 | 40 s |
| 4 | 80 s |
| 5 | 160 s |
| 6+ | **300 s (cap)** |

- **Reset** — the back-off resets after the container runs successfully for 10 minutes.
- **Version note** — `KubeletCrashLoopBackOffMax` (beta, on since 1.35) lets the kubelet config cap
  the delay; `ReduceDefaultCrashLoopBackOffDecay` is alpha. Defaults above hold unless changed.
- **Implication** — after ~6 crashes the pod spends 5 minutes idle between attempts; a fixed
  config may take up to 5 minutes to be retried. Deleting the pod restarts the curve.

```bash
kubectl logs <pod> -c <container> --previous          # the crashed instance — the one with the error
kubectl get pod <pod> -o jsonpath='{range .status.containerStatuses[*]}{.name}{" "}{.lastState.terminated.reason}{" "}{.lastState.terminated.exitCode}{"\n"}{end}'
```

| Exit code | Signal | Meaning | Next step |
|---|---|---|---|
| 0 | — | Clean exit; for a Deployment this still restarts | Why does the process exit? (missing foreground mode, finished script) |
| 1 | — | Generic app error | `logs --previous` |
| 2 | — | Shell misuse / CLI argument error | command/args |
| 126 | — | Command found but not executable | file mode, `noexec` mount |
| 127 | — | Command not found | `command:` path, distroless image without shell |
| 128 | — | Invalid exit argument / runtime-level start failure | `crictl inspect` |
| 134 | SIGABRT (6) | Abort, assertion, JVM fatal error | core dump, hs_err log |
| 137 | SIGKILL (9) | **OOMKilled** if `reason: OOMKilled`; otherwise killed after grace period or by an external actor | `lastState.terminated.reason` |
| 139 | SIGSEGV (11) | Segfault — native code, wrong-arch binary, glibc/musl mismatch | binary/arch |
| 143 | SIGTERM (15) | Graceful termination requested (liveness failure, eviction, rollout) | events for `Killing` |

> **Key insight:** `--previous` is the most-forgotten flag in Kubernetes debugging. After a
> restart, plain `kubectl logs` shows the *new* instance — often empty — while the error is in
> the previous one. Only one previous instance is kept.

- **OOMKilled vs eviction** — OOMKilled is the kernel enforcing the container's `memory.max`;
  eviction is kubelet reclaiming *node* memory (`status.reason: Evicted`). Different fixes:
  limits vs node sizing. Detail in `kubernetes-resource-management-qos.deep-dive.md`.
- **Exit 137 without OOMKilled** — liveness probe kill that exceeded `terminationGracePeriodSeconds`,
  or a node-level OOM killing a process in a pod without limits.

**Gotcha:** a container killed by the kernel OOM-killer for a *child* process (e.g. a worker
forked by the main process) may not show `OOMKilled` if PID 1 survives — check `memory.events`
`oom_kill` counter in the cgroup or `container_oom_events_total`.

---

## Probes That Cause Outages

| Probe | Failure action | Typical misuse |
|---|---|---|
| `startupProbe` | Kill + restart after `failureThreshold × periodSeconds` | Absent → liveness kills slow starters |
| `livenessProbe` | Kill + restart container | Checks a dependency (DB) → DB blip restarts the whole fleet |
| `readinessProbe` | Remove from EndpointSlices | Too shallow → traffic to broken pods; too deep → cascading unready |

### Worked arithmetic — liveness kills a slow-starting JVM

```yaml
livenessProbe:
  httpGet: { path: /healthz, port: 8080 }
  initialDelaySeconds: 10
  periodSeconds: 10
  failureThreshold: 3
```

- Kill happens at ≈ 10 + 10 × 3 = **40 s** after start.
- The app needs 55 s under a 500m CPU limit (throttled during JIT warm-up) → killed every time →
  CrashLoopBackOff with exit 143 and no application error in logs.
- Fix — a startup probe that allows 5 minutes, liveness takes over afterwards:

```yaml
startupProbe:
  httpGet: { path: /healthz, port: 8080 }
  periodSeconds: 10
  failureThreshold: 30          # 300 s budget
livenessProbe:
  httpGet: { path: /healthz, port: 8080 }
  periodSeconds: 10
  failureThreshold: 3
```

```bash
kubectl get events --field-selector reason=Unhealthy -n shop | tail
# "Liveness probe failed: Get http://10.0.3.17:8080/healthz: context deadline exceeded"
```

**Gotcha:** probe `timeoutSeconds` defaults to **1 s**. A CPU-throttled container answering in
1.2 s fails every probe while being perfectly healthy — check throttling before blaming the app.

---

## Layer 4 Pod Networking

Walk the path; mark each hop with evidence before concluding.

```
 pod A netns ──veth──> node A (routes, iptables/eBPF, NetworkPolicy) ──> VPC/underlay (SG, NACL, routes)
   ──> node B ──veth──> pod B netns ──> process listening on port?
```

| Check | Command (from a debug container in the pod) | Healthy result |
|---|---|---|
| Pod has IP and default route | `ip addr; ip route` | IP from pod CIDR, default via gateway |
| DNS config | `cat /etc/resolv.conf` | `nameserver` = kube-dns ClusterIP (or NodeLocal 169.254.20.10) |
| Reach peer pod IP directly | `nc -vz 10.0.5.22 8080` | `succeeded` — proves L3/L4 without Service/DNS |
| Reach Service ClusterIP | `nc -vz 172.20.14.3 80` | Succeeds → kube-proxy rules exist |
| Reach Service by name | `curl -sv http://api.shop.svc.cluster.local` | Resolves + connects |
| Path MTU | `ping -M do -s 1472 <peer>` | No `Frag needed` (overlay reduces MTU by 50 bytes for VXLAN) |

| Symptom | Likely layer | Evidence to collect |
|---|---|---|
| `connection refused` | Target pod reached, nothing listening (wrong port, app bound to `127.0.0.1`) | `ss -ltnp` in target |
| `i/o timeout` to pod IP | Policy drop, SG/NACL, routing | NetworkPolicy list, CNI policy logs (Cilium `hubble observe --verdict DROPPED`) |
| Works from same node, fails cross-node | Underlay, SG between nodes, overlay encapsulation blocked (VXLAN UDP 4789) | Node-to-node test |
| Works to IP, fails to name | DNS (layer 5) | `dig` against CoreDNS IP |
| Large responses hang, small succeed | MTU / PMTUD blackhole | `ping -M do` sizes |

```bash
# NetworkPolicies selecting the target pod — compare with a known-good peer service
kubectl get networkpolicy -n shop -o wide
kubectl get pod api-0 -n shop --show-labels
# Cilium: live drop reasons
kubectl -n kube-system exec ds/cilium -- cilium-dbg monitor --type drop
```

> **Key insight:** testing the pod IP, the ClusterIP and the DNS name separately splits one vague
> "can't connect" into three precise layers in three commands.

**Gotcha:** NetworkPolicy is default-allow until *any* policy selects a pod; adding the first
`Ingress` policy to a namespace silently denies everything not explicitly allowed — including
Prometheus scrapes and traffic from the ingress controller's namespace.

---

## Layer 5 Services and DNS

### Service → endpoints

```bash
kubectl get svc api -n shop -o wide                                # selector, ports, targetPort
kubectl get endpointslices -n shop -l kubernetes.io/service-name=api -o wide
kubectl get pods -n shop -l app=api -o wide --show-labels          # does the selector match anything?
```

| Finding | Cause |
|---|---|
| No EndpointSlice addresses | Selector matches no pods (label typo, wrong namespace) |
| Addresses present, `ready: false` | Readiness failing |
| `targetPort` ≠ container port | Connects to a closed port → `connection refused` |
| Named `targetPort` (`http`) not defined in pod `ports[].name` | Endpoint has no port |
| `externalTrafficPolicy: Local` + LB health checks failing on some nodes | Nodes without local endpoints are deliberately removed from the LB |

- **Endpoints vs EndpointSlices** — v1 `Endpoints` is deprecated since 1.33 (warnings on use);
  kube-proxy reads EndpointSlices by default since 1.19 — debug with slices, not `Endpoints`.

### DNS resolution path

```
 app getaddrinfo("db") ──> /etc/resolv.conf
      search shop.svc.cluster.local svc.cluster.local cluster.local <node search domains>
      options ndots:5
 ──> CoreDNS ClusterIP (DNAT by kube-proxy, UDP 53) ──> CoreDNS pod
      kubernetes plugin answers *.cluster.local from its informer cache
      forward plugin sends everything else to upstream (/etc/resolv.conf of node, VPC resolver)
```

### Worked arithmetic — `ndots:5` query amplification

A pod in `shop` resolves `api.stripe.com` (2 dots < 5, so search list is tried first). With 4
search domains and both A and AAAA lookups:

| Attempt | Name queried | Result |
|---|---|---|
| 1 | `api.stripe.com.shop.svc.cluster.local` | NXDOMAIN |
| 2 | `api.stripe.com.svc.cluster.local` | NXDOMAIN |
| 3 | `api.stripe.com.cluster.local` | NXDOMAIN |
| 4 | `api.stripe.com.ap-southeast-1.compute.internal` | NXDOMAIN |
| 5 | `api.stripe.com.` | answer |

- 5 names × 2 record types = **10 queries** for one external lookup; at 2,000 external lookups/s
  per cluster that is 20,000 qps on CoreDNS.
- Fixes — trailing dot in the hostname (`api.stripe.com.`), `dnsConfig.options: [{name: ndots, value: "2"}]`
  per pod, NodeLocal DNSCache, CoreDNS `autopath` (needs `pods verified`, more memory).

```bash
# From a debug container
dig +search +showsearch api.stripe.com            # shows every search-list attempt
dig @172.20.0.10 api.shop.svc.cluster.local +short
kubectl -n kube-system logs -l k8s-app=kube-dns --since=10m | grep -E 'SERVFAIL|i/o timeout|REFUSED'
kubectl -n kube-system get configmap coredns -o yaml   # Corefile: forward, cache, log plugins
```

| DNS symptom | Likely cause |
|---|---|
| Intermittent exactly-5 s delays | Lost UDP packet, glibc retry timeout 5 s — conntrack DNAT race on parallel A/AAAA |
| `SERVFAIL` for external names only | Upstream resolver failing/throttling (AWS VPC resolver: 1024 packets/s per ENI) |
| Cluster-wide timeouts under load | CoreDNS CPU-throttled or too few replicas |
| Works for some pods, not others | NetworkPolicy egress missing UDP **and** TCP 53 to kube-system |
| Stale answer after a Service change | Client-side caching (JVM `networkaddress.cache.ttl`) |

```bash
kubectl top pod -n kube-system -l k8s-app=kube-dns
# Throttling ratio from cAdvisor metrics (PromQL)
# rate(container_cpu_cfs_throttled_periods_total{pod=~"coredns.*"}[5m])
#   / rate(container_cpu_cfs_periods_total{pod=~"coredns.*"}[5m])
```

**Gotcha:** egress NetworkPolicy that allows only UDP 53 breaks large DNS answers — responses over
512 bytes (or EDNS buffer) are truncated and retried over **TCP 53**. Allow both protocols.

---

## Node-Level Failures

```
 kubelet ──heartbeat──> Lease (kube-node-lease, renew every 10 s)
                  └──> NodeStatus update (on change, or every 5 min)
 node-lifecycle-controller: no Lease renewal for node-monitor-grace-period
      -> Ready=Unknown, taint node.kubernetes.io/unreachable:NoExecute
      -> pods evicted after their tolerationSeconds (default 300 s via DefaultTolerationSeconds)
```

- **`node-monitor-grace-period`** — 40 s default historically; raised to 50 s in 1.32. Check your
  version.
- **Time to reschedule a pod from a dead node** ≈ grace period + 300 s toleration ≈ **5.7–5.8 min**
  for Deployments. StatefulSet pods are **not** replaced until the old pod is confirmed gone (see
  `statefulset-and-stateful-workload-patterns.deep-dive.md`).

| Node condition | Trigger (kubelet hard eviction defaults, Linux) | Effect |
|---|---|---|
| `MemoryPressure` | `memory.available < 100Mi` | Evict BestEffort/Burstable over request; taint `NoSchedule` |
| `DiskPressure` | `nodefs.available < 10%`, `imagefs.available < 15%`, `nodefs.inodesFree < 5%` | Image GC, then evictions |
| `PIDPressure` | `pid.available` below threshold (when configured) | Evictions |
| `Ready=False` | kubelet reports runtime/CNI not ready | `NotReady`, `NoSchedule`/`NoExecute` taints |
| `Ready=Unknown` | Lease not renewed | Unreachable taint |

```bash
kubectl describe node <n> | sed -n '/Conditions/,/Addresses/p'
kubectl get node <n> -o jsonpath='{.spec.taints}'
# Node shell without SSH: host filesystem mounted at /host
kubectl debug node/<n> -it --image=busybox:1.36
chroot /host journalctl -u kubelet --since "-20m" | tail -100
chroot /host crictl ps -a | head
```

**Gotcha:** `DiskPressure` caused by container logs or `emptyDir` evicts pods that are *not* the
culprit (eviction ranks by QoS and usage over request) — find the writer with `du` under
`/var/lib/kubelet/pods` and `/var/log/pods` before evictions cascade.

---

## Stuck Terminating and Finalizers

```
 DELETE pod -> deletionTimestamp set -> preStop hook -> SIGTERM -> wait terminationGracePeriodSeconds
   -> SIGKILL -> kubelet confirms -> API object removed (only if finalizers list empty)
```

| Stuck object | Cause | Read-only diagnosis |
|---|---|---|
| Pod on a dead node | Kubelet cannot confirm termination | `kubectl get pod -o wide` → node `NotReady`/`Unknown` |
| Pod with finalizer | Controller that owns the finalizer is down | `kubectl get pod <p> -o jsonpath='{.metadata.finalizers}'` |
| Namespace `Terminating` | A resource inside cannot be deleted, or an aggregated API (`metrics.k8s.io`) is unavailable | `kubectl get ns <ns> -o jsonpath='{.status.conditions}'` |
| PVC `Terminating` | `kubernetes.io/pvc-protection` — still used by a pod | `kubectl describe pvc` → `Used By` |
| PV `Terminating` | `kubernetes.io/pv-protection` — still bound | PVC status |
| CRD instance | Operator finalizer, operator uninstalled first | owning controller logs |

```bash
# What blocks a namespace from deleting
kubectl get ns team-old -o jsonpath='{range .status.conditions[*]}{.type}{": "}{.message}{"\n"}{end}'
kubectl api-resources --verbs=list --namespaced -o name \
  | xargs -n1 kubectl get -n team-old --ignore-not-found --show-kind -o name
kubectl get apiservices | grep -v True            # unavailable aggregated APIs block namespace GC
```

> **Key insight:** removing a finalizer by hand skips the cleanup it guards (a cloud load balancer,
> an EBS snapshot, a DNS record). Fix or restore the owning controller first; strip finalizers
> only when the external resource is confirmed gone.

**Gotcha:** `kubectl delete pod --force --grace-period=0` removes the API object immediately but
does **not** stop the container on an unreachable node. For StatefulSets this can run two pods
with the same identity and the same volume — split-brain.

---

## Control Plane Symptoms

| Symptom | Likely cause | Evidence |
|---|---|---|
| `kubectl` slow everywhere | etcd latency (disk fsync), API server CPU, large LIST calls | `apiserver_request_duration_seconds`, `etcd_disk_wal_fsync_duration_seconds` p99 > 10 ms |
| `429 Too Many Requests` | API Priority and Fairness queue full | `apiserver_flowcontrol_rejected_requests_total` by `flow_schema` |
| `etcdserver: request timed out` | etcd overloaded or leader elections | `etcd_server_leader_changes_seen_total` |
| `etcdserver: mvcc: database space exceeded` | etcd quota (2 GiB default, 8 GiB recommended max) hit, cluster read-only | defrag + compaction |
| Controllers stop acting (no new pods, no scaling) | controller-manager leader lost lease | `kubectl get lease -n kube-system kube-controller-manager -o yaml` |
| Pods not scheduled, no events | scheduler down / not leader | `kubectl get lease -n kube-system kube-scheduler` |
| `x509: certificate has expired` | kubeadm certs (1 year) not rotated | `kubeadm certs check-expiration` |

```bash
kubectl get --raw='/readyz?verbose' | grep -v '+'      # only failing checks
kubectl get --raw='/livez?verbose'  | grep -v '+'
kubectl get flowschemas,prioritylevelconfigurations
kubectl get --raw /metrics | grep apiserver_flowcontrol_current_inqueue_requests
```

**Gotcha:** an aggregated APIService (metrics-server, custom metrics adapter) that is down makes
`kubectl api-resources` and discovery-heavy tools (Helm, Argo CD) fail or slow down cluster-wide —
it looks like an API server outage but is one broken extension.

---

## Layer 6 Application Issues That Look Like Infrastructure

| Looks like | Actually | Discriminating evidence |
|---|---|---|
| Network flakiness, intermittent timeouts | Application connection pool exhaustion | Pool wait-time metrics; timeouts only on one dependency |
| "The LB is broken", 50% errors | Readiness probe too shallow — pod Ready while dependency is down | Errors per pod; `/ready` returns 200 during failure |
| Random latency spikes | CPU throttling under a tight `limits.cpu` | `container_cpu_cfs_throttled_periods_total` ratio > 20% |
| Slow app after limit change | JVM GC pressure: heap sized from cgroup limit (`MaxRAMPercentage`), limit too close to working set | GC pause logs correlated with latency |
| 502 during every deploy | No `preStop` delay; pod removed from endpoints *after* SIGTERM is processed | Errors aligned with rollout timestamps |
| Connection resets after idle | LB/NAT idle timeout shorter than app keepalive (AWS NLB 350 s TCP idle) | Resets after fixed idle period |

```yaml
# Close the deploy-time 502 window: keep serving while endpoint removal propagates
lifecycle:
  preStop:
    sleep: { seconds: 10 }      # native sleep action: beta 1.30, GA 1.34; older: exec sleep
terminationGracePeriodSeconds: 40
```

**Gotcha:** endpoint removal and SIGTERM happen **in parallel**, not in sequence — kube-proxy,
ingress controllers and cloud LBs each learn about the removal at their own pace, so an app that
exits immediately on SIGTERM drops in-flight and newly-routed requests.

---

## Debugging Without a Shell

Distroless and scratch images have no shell. Use ephemeral containers (GA 1.25):

```bash
# Attach a toolbox sharing the pod's network namespace; --target also joins the process namespace
kubectl debug -it api-0 -n shop --image=nicolaka/netshoot:v0.13 --target=app

# Inside: inspect the target's filesystem through its PID
ls -l /proc/1/root/etc/
cat /proc/1/environ | tr '\0' '\n'

# Copy the pod with a different image/command (original keeps running)
kubectl debug api-0 -n shop -it --copy-to=api-0-dbg --container=app --image=busybox:1.36 -- sh
kubectl debug api-0 -n shop --copy-to=api-0-dbg --set-image=app=api:1.4.2-debug --share-processes

# Node-level shell; host fs at /host
kubectl debug node/ip-10-0-3-17.ap-southeast-1.compute.internal -it --image=busybox:1.36
```

| Mode | Shares with target | Use for | Limits |
|---|---|---|---|
| Ephemeral (`kubectl debug <pod>`) | Network ns; process ns with `--target` | Live network/process inspection | Cannot be removed; no ports/probes; admission (PSA) applies |
| `--copy-to` | Nothing live — new pod | Changing command/image of a crashing pod | Different pod IP, no live traffic |
| `node/<n>` | Host network, PID, `/host` mount | Kubelet, runtime, disk | Needs privileged-capable namespace and RBAC |

- **`--profile`** — newer kubectl offers `general`, `baseline`, `restricted`, `netadmin`, `sysadmin`
  to set the debug container's securityContext; the default changed from `legacy` in recent
  releases (check `kubectl debug --help`).
- **PSA interaction** — in a `restricted` namespace a privileged debug container is rejected; use
  `--profile=restricted` or a non-root image.
- **Gatekeeper/Kyverno** — image-registry policies also apply to debug images; mirror the toolbox
  image into the approved registry.

**Gotcha:** ephemeral containers stay in the pod spec until the pod is deleted and count toward
nothing in resource accounting — leaving a long-running `netshoot` attached to production pods
is invisible to quota and capacity planning.

---

## Worked Example Intermittent 5s Latency Traced to DNS

**Symptom:** p99 latency of `checkout` jumps from 120 ms to 5.1 s for ~1% of requests after the
cluster grew from 40 to 120 nodes. No deploy. Error rate flat.

1. **Hypothesis: application regression.** Traces show the 5 s is spent *before* the outbound HTTP
   connect to `payments`. **RULED OUT** — app code time unchanged.
2. **Hypothesis: DNS.** The gap is almost exactly 5.0 s — glibc resolver default timeout.
   ```bash
   kubectl debug -it checkout-7c9-abc --image=nicolaka/netshoot:v0.13 --target=app
   for i in $(seq 1 200); do dig +tries=1 +time=1 payments.shop.svc.cluster.local >/dev/null || echo fail; done | wc -l
   ```
   7 of 200 lookups time out. **CONFIRMED** — DNS packet loss.
3. **Hypothesis: CoreDNS overloaded.** `kubectl top` shows 2 CoreDNS pods at 180m/200m limit;
   throttled-periods ratio 35%. **CONFIRMED (contributing)** — 2 replicas sized for 40 nodes.
4. **Hypothesis: conntrack race.** On the client node:
   ```bash
   kubectl debug node/<n> -it --image=nicolaka/netshoot:v0.13 -- conntrack -S | grep -o 'insert_failed=[0-9]*'
   ```
   `insert_failed` increments with each timeout — parallel A/AAAA queries from the same socket
   lose the DNAT race. **CONFIRMED (root cause)**.
5. **Fix (proposed, applied via the platform repo):**
   - Deploy NodeLocal DNSCache — pods query a node-local IP over a non-DNATed path; upstream uses TCP.
   - Scale CoreDNS with cluster-proportional-autoscaler (e.g. 1 replica per 16 nodes, min 2).
   - Remove the CoreDNS CPU limit; keep the request.
6. **Verification:** 0 of 2,000 lookups fail; p99 back to 125 ms; `insert_failed` flat for 24 h.

| Signal | Before | After |
|---|---|---|
| Lookup timeout rate | 3.5% | 0% |
| CoreDNS throttling ratio | 35% | 0% (no limit) |
| checkout p99 | 5.1 s | 125 ms |

> **Key insight:** a latency mode at a round number (1 s, 5 s, 30 s) is a timeout of *something*.
> Match the number to a known default before reading code.

**Gotcha:** musl-based images (Alpine) ignore `options single-request-reopen`, the classic glibc
mitigation for the conntrack race — NodeLocal DNSCache fixes it for both libcs.

---

## Cluster-Wide Symptom Triage

| Symptom | Likely layer | First command |
|---|---|---|
| `kubectl` slow or timing out | Control plane (API server/etcd) | `kubectl get --raw='/readyz?verbose'` |
| Many pods Pending at once | Capacity / autoscaler | `kubectl get nodes`; autoscaler status/logs |
| Many pods CrashLoopBackOff after a deploy | Application / config | `kubectl rollout status`; `kubectl logs --previous` |
| New pods not created, existing fine | Admission (webhook, quota, PSA) | `kubectl describe rs` events |
| Intermittent connectivity cluster-wide | DNS / CNI | CoreDNS metrics; CNI agent logs |
| All pods on one node unhealthy | Node | `kubectl describe node`; kubelet journal |
| One namespace broken | Namespace policy (RBAC, NetworkPolicy, quota, webhook `namespaceSelector`) | `kubectl get resourcequota,networkpolicy -n <ns>` |
| Pods in one AZ failing | Zonal dependency (EBS, subnet IPs, zonal LB) | `kubectl get nodes -L topology.kubernetes.io/zone` |
| Everything Terminating forever | Finalizers / unavailable APIService | `kubectl get apiservices` |
| Only new nodes broken | Node bootstrap (AMI, CNI version, IAM) | compare `kubectl get node -o wide` old vs new |

**Gotcha:** "one namespace broken" is frequently an admission webhook whose `namespaceSelector`
matches a label that was just added to that namespace — check webhook scoping before NetworkPolicy.

---

## Interview and Review Questions

1. A pod is `Running` but `0/1 READY` and the Service returns 503. Which layers do you check, and
   in what order?
2. `kubectl apply` of a Deployment succeeds but no pods appear. Where is the error recorded and why
   not in the apply output?
3. `FailedScheduling: 0/10 nodes are available: 10 Insufficient memory`, yet `kubectl top nodes`
   shows 40% memory used. Explain and give three fixes.
4. Walk through the CrashLoopBackOff back-off timeline. When does it reset?
5. Exit code 137 without `OOMKilled` — what else produces it?
6. Why can a liveness probe that checks the database cause a full outage?
7. A pod reaches a peer pod IP but not the Service name. List the next three checks.
8. Explain the `ndots:5` amplification and three ways to reduce it.
9. Why do intermittent DNS failures often show exactly 5 s latency? How do you prove the conntrack
   race?
10. How long does it take for Deployment pods on a crashed node to be rescheduled with defaults?
    Which settings change it?
11. A namespace is stuck `Terminating`. What two classes of cause exist and how do you tell them apart?
12. Why is `kubectl delete pod --force` dangerous for a StatefulSet pod on an unreachable node?
13. How do you debug a distroless container that crashes before you can attach to it?
14. `kubectl` returns `429` intermittently. What mechanism is responsible and how do you find the
    noisy client?
15. Deploys cause a burst of 502s for 2–3 seconds. What is the mechanism and the fix?
