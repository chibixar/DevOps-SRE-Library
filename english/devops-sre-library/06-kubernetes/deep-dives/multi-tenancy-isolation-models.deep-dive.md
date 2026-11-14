# Deep Dive: Multi-Tenancy Isolation Models

> **Scope:** the isolation spectrum from shared namespaces to dedicated clusters, the control-plane,
> network, compute, kernel, identity and data-plane boundaries each model does or does not
> provide, the noisy-neighbour dimensions beyond CPU, and how tenancy fails. Tier 1 overview:
> `../kubernetes.md`. Related: `pod-security-standards.deep-dive.md` (workload hardening),
> `kubernetes-security-hardening-cis.deep-dive.md` (RBAC escalation paths),
> `kubernetes-resource-management-qos.deep-dive.md` (quota, QoS, eviction),
> `admission-control-webhooks.deep-dive.md` (policy engines),
> `../../11-security/deep-dives/kubernetes-rbac-deep-mechanics.deep-dive.md`,
> `../../05-containers-docker/deep-dives/container-escape-vulnerabilities.deep-dive.md`.

## Table of Contents

- [The Spectrum Not a Binary Choice](#the-spectrum-not-a-binary-choice)
- [Trust Models and Choosing a Point on the Spectrum](#trust-models-and-choosing-a-point-on-the-spectrum)
- [The Isolation Layers](#the-isolation-layers)
- [Namespace-Based Soft Multi-Tenancy](#namespace-based-soft-multi-tenancy)
- [RBAC and Cluster-Scoped Leakage](#rbac-and-cluster-scoped-leakage)
- [Network Isolation](#network-isolation)
- [Resource Isolation and Noisy Neighbours](#resource-isolation-and-noisy-neighbours)
- [Node Isolation with Dedicated Pools](#node-isolation-with-dedicated-pools)
- [The Shared-Kernel Risk and Sandboxed Runtimes](#the-shared-kernel-risk-and-sandboxed-runtimes)
- [Cloud Identity and Metadata](#cloud-identity-and-metadata)
- [Virtual Clusters](#virtual-clusters)
- [Hard Multi-Tenancy with Separate Clusters](#hard-multi-tenancy-with-separate-clusters)
- [Tenancy Frameworks and Policy Enforcement](#tenancy-frameworks-and-policy-enforcement)
- [Worked Example Noisy Neighbour Traced to a Missing ResourceQuota](#worked-example-noisy-neighbour-traced-to-a-missing-resourcequota)
- [Worked Example Tenant Bypasses a Dedicated Node Pool](#worked-example-tenant-bypasses-a-dedicated-node-pool)
- [Failure Modes and How to Debug Them](#failure-modes-and-how-to-debug-them)
- [Tenant Onboarding Checklist](#tenant-onboarding-checklist)
- [Interview and Review Questions](#interview-and-review-questions)

---

## The Spectrum Not a Binary Choice

"Multi-tenant Kubernetes" spans a spectrum; each point trades operational simplicity and cost for
isolation. There is no correct model, only a correct model **for a given trust level between tenants**.

```
 weaker isolation, cheaper                                         stronger isolation, costlier
 ─────────────────────────────────────────────────────────────────────────────────────────────>
 shared ns  │ namespace per    │ + dedicated     │ + sandboxed   │ virtual       │ cluster per
 (labels)   │ tenant (RBAC,    │ node pools      │ runtime       │ cluster       │ tenant
            │ quota, NetPol)   │ (taints)        │ (gVisor/Kata) │ (vcluster)    │ (own account)
```

| Model | Shared | Isolation mechanism | Blast radius of a container escape |
|---|---|---|---|
| **Namespace-based (soft)** | Control plane, kernel, nodes | RBAC + ResourceQuota + NetworkPolicy + PSA | Shared node, co-located tenants, possibly cluster credentials on the node |
| **Namespace + dedicated node pools** | Control plane, cluster-scoped objects | Taints/tolerations + enforced placement | That tenant's nodes; control plane still shared |
| **Sandboxed runtime** | Control plane, nodes (host kernel shielded) | gVisor user-space kernel / Kata micro-VM per pod | Sandbox escape required first |
| **Virtual clusters (vcluster)** | Host nodes, kernel, host scheduling | Per-tenant API server and datastore as pods | Same as soft tenancy at runtime; API isolated |
| **Separate clusters** | Cloud account/region infra only | Separate control planes, often separate accounts | Contained to that cluster |

> **Key insight:** virtual clusters isolate the *API*, dedicated nodes isolate the *runtime*,
> sandboxes isolate the *kernel*. Combine them; no single mechanism covers all three.

**Gotcha:** "one namespace per team" is a **soft** tenancy model even with perfect RBAC — the
kernel and nodes are shared until something explicitly separates them.

---

## Trust Models and Choosing a Point on the Spectrum

| Tenant relationship | Example | Threat | Minimum model |
|---|---|---|---|
| Same team, multiple apps | One product, several services | Mistakes, resource contention | Namespaces + quota |
| Internal teams, one company | Platform serving 30 product teams | Mistakes, accidental access, noisy neighbours | Namespaces + quota + NetPol + PSA baseline/restricted + policy engine |
| Regulated vs non-regulated data | PCI cardholder workloads next to marketing | Compliance scope, lateral movement | Dedicated node pools at least; usually separate cluster/account (confirm scope with Compliance) |
| External customers running your code | SaaS per-customer workers | Adversarial isolation of data | Separate clusters, or sandboxed runtime + dedicated nodes |
| External customers running **their** code | CI-as-a-service, notebooks | Hostile code, kernel exploits | Sandboxed runtime (micro-VM) + dedicated nodes, or VM/cluster per tenant |

- **Compliance boundaries** — whether a shared cluster is acceptable for a regulated workload is a
  Legal/Compliance decision, not an engineering default; separation by cluster and account is the
  common conservative design.
- **Cost reality** — stronger models multiply fixed costs (control planes, add-ons, on-call surface).

**Gotcha:** the tenancy model is set by the **least-trusted** tenant. One team running untrusted
plug-ins in a shared cluster downgrades every tenant's isolation to that team's threat model.

---

## The Isolation Layers

| Layer | Shared by default | Control | Bypass risk |
|---|---|---|---|
| API access | Yes | RBAC per namespace | Escalation verbs, wildcard roles, `create pods` → SA token theft |
| Cluster-scoped objects | Yes | Deny tenants; platform owns CRDs, StorageClasses, IngressClasses | CRD/webhook installs by tenants |
| Admission | Yes | PSA labels, VAP/Kyverno/Gatekeeper | Tenant edits own namespace labels |
| Network | Flat (all pods reach all pods) | NetworkPolicy default-deny + allow | hostNetwork pods ignore NetPol |
| DNS | Yes — all Services resolvable | None upstream | Service discovery across tenants |
| Compute (CPU/memory) | Yes | ResourceQuota, LimitRange, QoS | Missing quota in one namespace |
| PIDs, ephemeral storage, inodes | Yes | `podPidsLimit`, `ephemeral-storage` requests/limits | Fork bombs, log floods |
| Nodes | Yes | Taints + enforced tolerations/affinity | Tenant adds tolerations themselves |
| Kernel | Yes | gVisor/Kata, user namespaces, seccomp | Kernel CVEs |
| Cloud identity | Node role shared | IRSA / EKS Pod Identity / GKE Workload Identity; IMDS block | IMDSv2 hop limit not set |
| Ingress/LB | Shared controller | Hostname ownership policy | Host/path collision, `externalIPs` |
| Observability | Shared Prometheus/Loki | Tenant label enforcement, per-tenant query front-ends | Logs leak secrets across tenants |
| Control plane capacity | Shared API server/etcd | APF FlowSchemas, object-count quotas | One tenant's LIST storm |

**Gotcha:** most tenancy incidents come from a layer nobody listed — DNS, logs, LB hostnames —
not from RBAC.

---

## Namespace-Based Soft Multi-Tenancy

The minimum viable tenant: namespace + RBAC + ResourceQuota + LimitRange + default-deny
NetworkPolicy + PSA labels.

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: tenant-a
  labels:
    tenant: tenant-a
    pod-security.kubernetes.io/enforce: restricted
    pod-security.kubernetes.io/enforce-version: v1.31
---
apiVersion: v1
kind: ResourceQuota
metadata:
  name: tenant-a-quota
  namespace: tenant-a
spec:
  hard:
    requests.cpu: "40"
    requests.memory: 80Gi
    limits.cpu: "80"
    limits.memory: 160Gi
    pods: "100"
    requests.ephemeral-storage: 200Gi
    persistentvolumeclaims: "20"
    requests.storage: 2Ti
    services.loadbalancers: "2"
    services.nodeports: "0"
    count/secrets: "200"
    count/configmaps: "200"
---
apiVersion: v1
kind: LimitRange
metadata:
  name: tenant-a-defaults
  namespace: tenant-a
spec:
  limits:
    - type: Container
      defaultRequest: { cpu: 250m, memory: 256Mi, ephemeral-storage: 1Gi }
      default:        { cpu: 500m, memory: 512Mi, ephemeral-storage: 2Gi }
      max:            { cpu: "4",  memory: 8Gi }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: tenant-a-admins
  namespace: tenant-a
subjects:
  - kind: Group
    name: tenant-a-admins          # from the OIDC groups claim
    apiGroup: rbac.authorization.k8s.io
roleRef:
  kind: ClusterRole
  name: admin                       # built-in aggregated role, namespace-scoped via RoleBinding
  apiGroup: rbac.authorization.k8s.io
```

| Object | Bounds | Does **not** bound |
|---|---|---|
| ResourceQuota | Sum of requests/limits, object counts per namespace | Actual runtime contention on a node |
| LimitRange | Per-container defaults and min/max | Aggregate usage |
| RBAC | API verbs on resources in the namespace | Network, kernel, nodes |
| NetworkPolicy | L3/L4 reachability of pods | DNS discovery, hostNetwork pods |
| PSA | Pod securityContext fields | Runtime behaviour |

- **Quota side-effect** — once a quota covers `requests.cpu`, every pod in the namespace **must**
  set `requests.cpu` or be rejected (`must specify requests.cpu`), unless a LimitRange injects a default.
- **`admin` ClusterRole** — includes creating Roles/RoleBindings within the namespace, but
  escalation prevention stops granting permissions the binder does not hold.

**Gotcha:** a ResourceQuota constrains the **sum** of declared values in a namespace. It says
nothing about contention with other namespaces on the same node — quotas cap promises, not physics.

---

## RBAC and Cluster-Scoped Leakage

| Permission granted to a tenant | Why it breaks tenancy |
|---|---|
| `create pods` in own namespace | Acts as any ServiceAccount and mounts any Secret **in that namespace** — safe only if nothing in the namespace is more privileged than the tenant |
| `create pods` + permissive PSA | `hostPath: /` or `privileged` → node root → every co-located tenant |
| `update namespaces` (own) | Can change PSA labels (`enforce: privileged`) and tenant labels used by NetworkPolicy selectors |
| `create` CRDs / webhooks | Cluster-scoped; a tenant webhook can intercept every tenant's objects |
| `list secrets` cluster-wide | Reads all tenants' credentials |
| `escalate`, `bind`, `impersonate` | Bypasses RBAC escalation prevention |
| `nodes/proxy` | Kubelet API access → exec into any pod on the node |
| `create persistentvolumes` | Can create a PV pointing at another tenant's disk/NFS path |
| `create services` with `externalIPs` | MITM of any IP (CVE-2020-8554); block with the `DenyServiceExternalIPs` admission plugin (1.21+) or a policy; `externalIPs` is deprecated since 1.36 |

```bash
# Audit what a tenant identity can do — run for each tenant group
kubectl auth can-i --list --as=jane@example.com --as-group=tenant-a-admins -n tenant-a
kubectl auth can-i update namespace/tenant-a --as-group=tenant-a-admins --as=x
kubectl auth can-i create validatingwebhookconfigurations --as-group=tenant-a-admins --as=x
```

- **Namespace label protection** — namespace objects are cluster-scoped; the built-in `admin`
  role does not grant `update namespaces`. Keep it that way, and enforce PSA/tenant labels via
  policy so even platform automation cannot drift them.
- **`kubernetes.io/metadata.name`** — immutable label set by the API server on every namespace
  (GA 1.22); use it in NetworkPolicy `namespaceSelector` instead of a mutable custom label.

**Gotcha:** cluster-scoped objects (StorageClass, IngressClass, PriorityClass, RuntimeClass,
CRDs) are a shared global namespace — two tenants needing different versions of the same CRD
cannot coexist in one cluster. That is the strongest argument for virtual clusters.

---

## Network Isolation

```
              tenant-a                         tenant-b
   ┌────────────────────────────┐   ┌────────────────────────────┐
   │ default-deny ingress+egress│   │ default-deny ingress+egress│
   │ allow: same namespace      │   │ allow: same namespace      │
   │ allow: DNS -> kube-system  │   │ allow: DNS -> kube-system  │
   │ allow: from ingress-nginx  │   │ allow: from ingress-nginx  │
   └────────────────────────────┘   └────────────────────────────┘
                  ✗  no path between tenant namespaces  ✗
```

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: default-deny, namespace: tenant-a }
spec:
  podSelector: {}
  policyTypes: ["Ingress", "Egress"]
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: allow-same-ns-and-dns, namespace: tenant-a }
spec:
  podSelector: {}
  policyTypes: ["Ingress", "Egress"]
  ingress:
    - from:
        - podSelector: {}                                  # same namespace
        - namespaceSelector:
            matchLabels: { kubernetes.io/metadata.name: ingress-nginx }
  egress:
    - to: [{ podSelector: {} }]
    - to:
        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: kube-system } }
          podSelector:       { matchLabels: { k8s-app: kube-dns } }
      ports: [{ protocol: UDP, port: 53 }, { protocol: TCP, port: 53 }]
```

| Mechanism | Scope | Who writes it | Status |
|---|---|---|---|
| NetworkPolicy | Namespace | Tenant or platform | GA; enforcement depends on CNI |
| AdminNetworkPolicy / BaselineAdminNetworkPolicy | Cluster, evaluated before/after NetworkPolicy | Platform only | `policy.networking.k8s.io/v1alpha1` CRDs; CNI support varies |
| CiliumClusterwideNetworkPolicy / Calico GlobalNetworkPolicy | Cluster | Platform | CNI-specific, production-grade |
| Service mesh AuthorizationPolicy | L7, identity-based | Platform/tenant | Requires mesh; see `../../19-service-mesh/` |

- **Why platform-owned cluster policies** — tenant-owned NetworkPolicies can be deleted or widened
  by the tenant; a cluster-wide deny-cross-tenant policy cannot.
- **DNS is not isolated** — any pod can resolve `svc.tenant-b.svc.cluster.local`. Names leak
  topology even when connections are blocked.

**Gotcha:** NetworkPolicy does not apply to `hostNetwork: true` pods, and node-local traffic
handling varies by CNI — a tenant allowed `hostNetwork` (PSA privileged) bypasses network
isolation entirely.

---

## Resource Isolation and Noisy Neighbours

| Dimension | Shared resource | Control | Default without control |
|---|---|---|---|
| CPU | Node CPU via CFS weights | `requests` (weight), `limits` (quota) | BestEffort gets `cpu.shares: 2` — starved, but unrequested bursts consume idle CPU |
| Memory | Node RAM | `limits` (`memory.max`), eviction | Node pressure → evictions of other tenants' Burstable pods |
| PIDs | Node PID space | kubelet `podPidsLimit` | Fork bomb exhausts node PIDs → `PIDPressure` |
| Ephemeral storage | Node disk (`nodefs`) | `ephemeral-storage` requests/limits | Log/emptyDir flood → `DiskPressure` evicts neighbours |
| Inodes | Node filesystem | Monitoring only | Millions of small files → `nodefs.inodesFree` eviction |
| Network bandwidth | ENI/NIC | CNI bandwidth plugin annotations (`kubernetes.io/egress-bandwidth`), dedicated nodes | One tenant saturates the NIC |
| Conntrack table | Node netfilter | `nf_conntrack_max` sizing | Connection storm → drops for everyone |
| Pod IPs | Subnet / ENI slots | `pods` quota, prefix delegation | IP exhaustion → `FailedCreatePodSandBox` cluster-wide |
| API server / etcd | Control plane | APF FlowSchemas per tenant, `count/*` quotas | One controller's LIST storm → 429s for all |
| Scheduler priority | Preemption | `PriorityClass` + quota `scopeSelector` | Tenant uses `system-cluster-critical` priority |

```yaml
# Stop tenants from using high PriorityClasses (they would preempt other tenants)
apiVersion: v1
kind: ResourceQuota
metadata: { name: no-high-priority, namespace: tenant-a }
spec:
  hard: { pods: "0" }
  scopeSelector:
    matchExpressions:
      - { scopeName: PriorityClass, operator: In, values: ["system-cluster-critical", "system-node-critical", "platform-high"] }
```

```yaml
# Per-tenant API fairness. The built-in "service-accounts" FlowSchema (precedence 9000) queues
# ByUser; this one matches first (lower number) and fair-queues by namespace instead.
# Control-plane controllers keep their own built-in schemas with even lower precedence numbers.
apiVersion: flowcontrol.apiserver.k8s.io/v1
kind: FlowSchema
metadata: { name: tenant-service-accounts }
spec:
  priorityLevelConfiguration: { name: workload-low }
  matchingPrecedence: 8500
  distinguisherMethod: { type: ByNamespace }      # one noisy namespace cannot crowd out the rest
  rules:
    - subjects: [{ kind: Group, group: { name: system:serviceaccounts } }]
      resourceRules: [{ verbs: ["*"], apiGroups: ["*"], resources: ["*"], namespaces: ["*"] }]
```

### Worked arithmetic — quota sizing against node capacity

| Item | Value |
|---|---|
| Nodes | 20 × m6i.4xlarge (16 vCPU, 64 GiB) |
| Allocatable per node (approx.) | 15.89 vCPU, ~57 GiB |
| Cluster allocatable | ~318 vCPU, ~1140 GiB |
| Platform reserve (DaemonSets, system) | 10% → ~286 vCPU usable |
| Tenants | 8 |
| Sum of `requests.cpu` quotas if each gets 40 | 320 vCPU — **overcommitted by 12%** |

- Quotas that sum above capacity are an *overcommit by design*; fine if autoscaling adds nodes,
  a silent SLO risk if node count is fixed.
- Keep `sum(quota.requests) ≤ capacity × target utilisation` for fixed clusters, or tie quota
  growth to autoscaler `max` limits.

**Gotcha:** `limits.cpu` quotas without `requests.cpu` quotas let a tenant request `1m` and limit
`4` — the scheduler packs dozens onto one node, and they all burst together.

---

## Node Isolation with Dedicated Pools

```yaml
# Node pool for tenant-a: taint + label
#   taint:  tenant=tenant-a:NoSchedule
#   label:  tenant=tenant-a
spec:
  tolerations:
    - { key: tenant, operator: Equal, value: tenant-a, effect: NoSchedule }
  nodeSelector:
    tenant: tenant-a
```

| Mechanism | Keeps others **out** | Keeps tenant **in** |
|---|---|---|
| Taint on tenant nodes | Yes (pods without toleration) | No |
| `nodeSelector` / affinity on tenant pods | No | Yes |
| Both, written by tenant | Yes/Yes — **but tenant controls both fields** | — |
| Both, **injected/enforced by admission** | Yes | Yes, and tenant cannot opt out |

- **Enforcement options** — `PodNodeSelector` + `PodTolerationRestriction` admission plugins
  (namespace annotations `scheduler.alpha.kubernetes.io/node-selector` and
  `scheduler.alpha.kubernetes.io/tolerationsWhitelist`; plugins must be enabled on the API server,
  not available on every managed control plane), or a Kyverno/Gatekeeper mutate + validate policy.
- **Karpenter** — one NodePool per tenant with the taint and label in its template; tenant pods
  can only land there if the policy forces the selector.

**Gotcha:** tolerations are a *permission to land*, not a *requirement to land*. A tenant who can
write their own tolerations can tolerate every taint in the cluster (`operator: Exists` with no
key) and schedule onto any dedicated pool, including the platform's.

---

## The Shared-Kernel Risk and Sandboxed Runtimes

If a pod in `tenant-a` achieves a container escape via a kernel vulnerability, the compromise is
**host-level**:

- It reaches every pod on that node, regardless of namespace, RBAC or NetworkPolicy — all are
  API-level constructs the attacker is now outside of.
- It reads the kubelet's credentials and any mounted Secrets of co-located pods.
- **Namespace isolation is an administrative boundary, not a security boundary** against an
  attacker who has escaped a container.

| Mitigation | Mechanism | Overhead | Version / status |
|---|---|---|---|
| PSA `restricted` + seccomp `RuntimeDefault` | Fewer syscalls, no privilege | ~0 | GA (PSA 1.25) |
| User namespaces (`hostUsers: false`) | Container root ≠ host root | ~0 | GA 1.36, on by default since 1.33 (needs kernel ≥6.3 with idmap mounts and a supporting runtime) |
| gVisor (`runsc`) | User-space kernel intercepts syscalls | CPU on syscall-heavy and I/O workloads; some syscalls unsupported | Mature; GKE Sandbox |
| Kata Containers | Lightweight VM per pod | Memory per pod (tens of MiB), slower start | Mature; needs nested virt or bare metal |
| Dedicated nodes per tenant | Escape reaches only own nodes | Bin-packing loss | — |
| Managed per-pod VM (EKS Fargate, GKE Sandbox) | Provider-run VM or sandbox per pod | Feature limits (no DaemonSets/privileged on Fargate) | Provider-specific |

```yaml
apiVersion: node.k8s.io/v1
kind: RuntimeClass
metadata: { name: gvisor }
handler: runsc
overhead:
  podFixed: { cpu: 100m, memory: 64Mi }      # added to scheduling and quota accounting
scheduling:
  nodeSelector: { sandbox: gvisor }           # only nodes with runsc installed
---
apiVersion: v1
kind: Pod
spec:
  runtimeClassName: gvisor
  hostUsers: false
```

- **EKS Fargate** — each pod runs in its own micro-VM; no DaemonSets, no privileged pods, no
  hostPath — a managed form of per-pod kernel isolation.

**Gotcha:** a sandbox protects the host kernel, not the *network* — a sandboxed pod with no
NetworkPolicy still reaches every other tenant's pods and the cloud metadata endpoint.

---

## Cloud Identity and Metadata

```
 pod ──> 169.254.169.254 (IMDS) ──> node IAM role credentials   ✗ shared by every tenant on the node
 pod ──> projected SA token ──> STS AssumeRoleWithWebIdentity ──> tenant role  ✓ IRSA
 pod ──> EKS Pod Identity agent (169.254.170.23) ──> tenant role               ✓ Pod Identity
```

| Control | Effect |
|---|---|
| IMDSv2 required + hop limit 1 | Pods on the pod network cannot reach IMDS (container adds a hop) |
| NetworkPolicy egress deny `169.254.169.254/32` | Defence in depth; CNI-dependent |
| IRSA / EKS Pod Identity per tenant SA | Least-privilege role per tenant |
| Trust policy condition on `sub` = `system:serviceaccount:<ns>:<sa>` | Another tenant's SA cannot assume the role |

```bash
# Proof from an unprivileged pod in a tenant namespace — should time out
kubectl -n tenant-a run imds-test --rm -it --restart=Never --image=curlimages/curl:8.10.1 -- \
  curl -s -m 3 http://169.254.169.254/latest/meta-data/iam/security-credentials/
```

**Gotcha:** an IRSA trust policy using `StringLike` with `system:serviceaccount:*:app` lets any
tenant who creates an SA named `app` in their namespace assume another tenant's role. Pin the
namespace in the condition.

---

## Virtual Clusters

```
 host cluster
 └── namespace vc-tenant-a
     ├── vcluster control plane pod (API server + controllers + datastore: SQLite/etcd/external DB)
     ├── syncer  ── watches tenant API ──> creates real pods in vc-tenant-a on host
     │               renamed e.g. <pod>-x-<vns>-x-<vcluster>
     └── synced pods (run on shared host nodes, host kernel)
 tenant kubeconfig ──> vcluster API server (not the host API)
```

| Tenant can, inside the vcluster | Without touching host |
|---|---|
| Create namespaces, CRDs, ClusterRoles, webhooks | Yes — stored in the vcluster datastore |
| Choose own Kubernetes minor version | Within vcluster's supported range |
| Run operators that need cluster-admin | Yes, admin of the virtual API only |
| Get a real node, hostPath, privileged pod | Only if host policy allows — host PSA/policies apply to synced pods |

- **What syncs down** — pods, Services, ConfigMaps/Secrets used by pods, PVCs, Ingresses (configurable);
  higher-level objects (Deployments, CRDs) stay virtual.
- **Host-side controls still required** — ResourceQuota, LimitRange, NetworkPolicy, PSA on the
  vcluster's host namespace bound everything that tenant runs.

**Gotcha:** vcluster solves *API/control-plane* multi-tenancy, not *workload execution*
isolation — synced pods share host nodes and kernel. Treat it as an addition to host-side quota,
policy and node isolation, never a substitute.

---

## Hard Multi-Tenancy with Separate Clusters

- **Removes** shared-kernel, shared-node and shared-control-plane risk; residual shared surface is
  the cloud region and account plumbing (or nothing, with account-per-tenant).
- **Costs** N control planes to patch, monitor and upgrade; N × add-on baseline; no cross-tenant
  bin-packing.

### Worked arithmetic — fixed cost of cluster-per-tenant

| Item | Per cluster per month | 50 tenants |
|---|---|---|
| EKS control plane (USD 0.10/h × 730 h) | USD 73 | USD 3,650 |
| Add-on baseline: 3 × m6i.large system nodes (illustrative on-demand ~USD 0.096/h) | ~USD 210 | ~USD 10,500 |
| NAT gateway (1 per AZ × 3, ~USD 0.045/h each, before data) | ~USD 99 | ~USD 4,950 |
| **Fixed total before workloads** | **~USD 382** | **~USD 19,100** |

- Prices are illustrative (us-east-1 list prices; check current regional pricing).
- Shared-cluster equivalent: one control plane and one add-on baseline — the soft-tenancy saving
  is mostly fixed cost, plus bin-packing gains.

| | Namespace tenancy | vcluster | Cluster per tenant |
|---|---|---|---|
| API isolation | Partial (namespaced only) | Full (virtual) | Full |
| Runtime isolation | None by default | None by default | Full |
| Tenant can install CRDs | No | Yes | Yes |
| Fixed cost per tenant | ~0 | 1 small control-plane pod set | Full control plane + add-ons |
| Upgrade surface | 1 cluster | 1 host + N vclusters | N clusters |
| Fleet tooling required | Low | Medium | High (see `../../08-gitops-delivery/deep-dives/multi-cluster-fleet-management.deep-dive.md`) |

**Gotcha:** cluster-per-tenant moves complexity from isolation to fleet management — without
GitOps fleet tooling, 50 clusters drift into 50 different configurations within a quarter.

---

## Tenancy Frameworks and Policy Enforcement

| Tool | Model | What it adds |
|---|---|---|
| Capsule | "Tenant" CRD grouping namespaces | Tenant-owned namespace creation within limits, enforced node selectors, allowed StorageClasses/IngressClasses, quota across a tenant's namespaces |
| vcluster | Virtual control plane per tenant | Full API isolation |
| Kyverno | Policy engine (validate/mutate/generate) | Generate default NetPol/quota per new namespace, inject tolerations, block hostPath |
| OPA Gatekeeper | Policy engine (Rego, ConstraintTemplates) | Validate (mutation via Assign), audit existing objects |
| ValidatingAdmissionPolicy | Built-in CEL validation (GA 1.30) | No webhook availability risk; validate-only |

```yaml
# Kyverno: every new namespace gets a default-deny NetworkPolicy
apiVersion: policies.kyverno.io/v1
kind: GeneratingPolicy
metadata: { name: tenant-default-deny }
spec:
  evaluation:
    synchronize: { enabled: true }        # recreated if the tenant deletes it
  matchConstraints:
    objectSelector: { matchLabels: { tenant-managed: "true" } }
    resourceRules:
      - { apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE"], resources: ["namespaces"] }
  variables:
    - name: netpol
      expression: >-
        [{"apiVersion": dyn("networking.k8s.io/v1"), "kind": dyn("NetworkPolicy"),
          "metadata": dyn({"name": "default-deny"}),
          "spec": dyn({"podSelector": dyn({}), "policyTypes": dyn(["Ingress", "Egress"])})}]
  generate:
    - expression: generator.Apply(object.metadata.name, variables.netpol)
```

**Gotcha:** policy webhooks are on the critical path of every tenant's deploys — a Kyverno outage
with `failurePolicy: Fail` is a multi-tenant outage. Run them HA with PDBs and exclude
`kube-system` and the policy engine's own namespace.

---

## Worked Example Noisy Neighbour Traced to a Missing ResourceQuota

**Incident:** Tenant B's API latency SLO (p99 < 200 ms) is breached repeatedly during business
hours, with no deploy, code change or traffic increase on Tenant B's services.

1. **Hypothesis: Tenant B regressed.** Deploy history and request volume flat versus the prior
   week. **RULED OUT.**
2. **Hypothesis: node-level contention.**
   ```bash
   kubectl get pods -n tenant-b -o wide | awk 'NR>1 {print $7}' | sort -u     # nodes hosting tenant-b
   kubectl top node <node-name>
   kubectl describe node <node-name> | grep -A6 'Allocated resources'
   ```
   Nodes at 95%+ actual CPU, only ~60% of allocatable committed via requests — "scheduler sees
   room, kernel sees contention" (see `kubernetes-scheduler-internals.deep-dive.md`). **CONFIRMED.**
3. **Find the source.**
   ```bash
   kubectl top pods -A --sort-by=cpu | head -20
   kubectl get resourcequota,limitrange -n tenant-a
   ```
   A batch job in `tenant-a` consumes far more CPU than its tiny legacy request; `tenant-a` has
   **no ResourceQuota and no LimitRange**. The pods are Burstable with `requests.cpu: 10m` and no
   limit, so the scheduler packed many onto Tenant B's nodes and nothing throttled them.
4. **Mechanism, numerically** — on a 16-vCPU node under contention, CFS splits CPU by weight:

   | Workload | requests.cpu | Pods on node | Total shares |
   |---|---|---|---|
   | tenant-b api (Guaranteed) | 2000m | 4 | 4 × 2048 = 8192 |
   | tenant-a batch (no limit) | 10m | 40 | 40 × 10 = 400 |

   Shares favour tenant B (8192 vs 400) **only while tenant B uses its full request**. Tenant B's
   pods are latency-sensitive and mostly idle between requests; tenant A's batch soaks up every
   idle cycle, so request bursts from B hit run-queue latency and the node's memory bandwidth
   and cache are saturated — shares do not isolate those.
5. **Root cause** — soft tenancy without quota/LimitRange on *every* namespace provides no
   resource isolation; Tenant B's correct configuration could not protect it from a neighbour's
   unbounded consumption on shared nodes.
6. **Fix:**
   - ResourceQuota and LimitRange on every tenant namespace, generated by policy at namespace creation.
   - `limits.cpu` defaults for batch workloads; or move batch to a dedicated, tainted node pool.
   - Alert on namespaces without a ResourceQuota.

```promql
# Namespaces with running pods but no ResourceQuota
count by (namespace) (kube_pod_info) unless count by (namespace) (kube_resourcequota)
```

**Gotcha:** CPU shares protect *requested* CPU under contention, not latency — shared caches,
memory bandwidth and run-queue delay are not partitioned by cgroups. Latency-sensitive tenants
need node isolation, not just quotas.

---

## Worked Example Tenant Bypasses a Dedicated Node Pool

**Situation:** GPU nodes are tainted `dedicated=ml:NoSchedule` for the ML tenant. Monthly cost
review shows a web team's pods on GPU nodes.

1. **Hypothesis: taint missing.**
   ```bash
   kubectl get nodes -l node-pool=gpu -o custom-columns='N:.metadata.name,T:.spec.taints'
   ```
   Taint present on all GPU nodes. **RULED OUT.**
2. **Hypothesis: web pods tolerate everything.**
   ```bash
   kubectl get pods -n web -o jsonpath='{range .items[*]}{.metadata.name}{" "}{.spec.tolerations}{"\n"}{end}' | grep -i exists
   ```
   Pods carry `tolerations: [{operator: Exists}]` — copied from a DaemonSet example in a shared
   Helm chart. **CONFIRMED.**
3. **Why the scheduler chose GPU nodes** — they were the emptiest, and scoring favours
   least-allocated nodes.
4. **Fix:**
   - Validate policy: tolerations for `dedicated=*` only in namespaces labelled for that pool;
     reject empty-key `Exists` tolerations outside platform namespaces.
   - Mutate policy: inject `nodeSelector` for each tenant's pool.

| Cost impact (illustrative) | Value |
|---|---|
| GPU node cost per hour (e.g. g5.xlarge on-demand) | ~USD 1.006 |
| Nodes kept alive by web pods (consolidation blocked) | 3 |
| Monthly waste | 3 × 1.006 × 730 ≈ **USD 2,203** |

**Gotcha:** a taint without an admission policy is a convention, not a control — it stops only
pods whose authors did not copy a blanket toleration.

---

## Failure Modes and How to Debug Them

| Failure | Symptom | Debug |
|---|---|---|
| Missing quota in one namespace | Other tenants' latency/evictions | Namespaces-without-quota query; `kubectl top pods -A` |
| Quota blocks deploys | `exceeded quota` on ReplicaSet events | `kubectl describe resourcequota -n <ns>` (used vs hard) |
| `must specify requests.cpu` | Pods rejected after quota added | Add LimitRange defaults |
| Cross-tenant traffic still works | Connections succeed across namespaces | `kubectl get netpol -A`; CNI enforcement mode; hostNetwork pods |
| DNS breaks after default-deny | All lookups time out | Egress allow UDP+TCP 53 to kube-dns |
| Tenant on wrong nodes | Pods on dedicated pools | Tolerations audit; admission policy |
| PriorityClass abuse | Other tenants' pods preempted | `kubectl get pods -A -o custom-columns=...priorityClassName`; quota scopeSelector |
| API throttling for all | `429` across tenants | `apiserver_flowcontrol_rejected_requests_total` by flow schema; per-namespace distinguisher |
| IP exhaustion | `FailedCreatePodSandBox ... failed to assign an IP` cluster-wide | Subnet free IPs; `pods` quotas per tenant |
| Ingress hostname hijack | Tenant A's host routed to tenant B | Policy: hostnames allowed per namespace; ingress controller conflict logs |
| Log/metric leak | Tenant sees others' logs | Query front-end tenant enforcement (Loki `X-Scope-OrgID`, Prometheus label proxy) |

**Gotcha:** most tenancy controls fail **open** when absent — no quota means unlimited, no
NetworkPolicy means allow-all, no PSA label means privileged. Audit for the absence of controls,
not only their content.

---

## Tenant Onboarding Checklist

| # | Control | Object / mechanism | Verify |
|---|---|---|---|
| 1 | Namespace with immutable tenant identity | `kubernetes.io/metadata.name`, policy-enforced labels | `kubectl get ns --show-labels` |
| 2 | RBAC via IdP group, namespace-scoped | RoleBinding → `admin`/`edit` | `kubectl auth can-i --list` |
| 3 | PSA | `enforce: restricted` (or baseline + exception namespace) | `kubectl label --dry-run=server` |
| 4 | ResourceQuota (compute, storage, object counts, LBs, NodePorts) | ResourceQuota | `kubectl describe quota` |
| 5 | LimitRange defaults | LimitRange | Pod without resources gets defaults |
| 6 | Default-deny NetworkPolicy + DNS + ingress allow | Generated by policy, `synchronize: true` | Cross-namespace `nc` test fails |
| 7 | PriorityClass restriction | Quota `scopeSelector` | Pod with high priority rejected |
| 8 | Node placement (if dedicated) | Injected selector + toleration | Pods only on tenant nodes |
| 9 | Cloud identity | IRSA/Pod Identity role pinned to `ns:sa` | IMDS test times out |
| 10 | Ingress hostname ownership | Policy on Ingress/HTTPRoute hosts | Foreign host rejected |
| 11 | Observability tenancy | Tenant label/org ID | Tenant cannot query others |
| 12 | Cost attribution | Namespace/tenant labels in cost tool | Tenant line item exists |

**Gotcha:** onboarding by hand drifts — every row above belongs in a template (Kyverno generate,
Capsule Tenant, or a GitOps namespace module) so tenant 31 gets the same controls as tenant 1.

---

## Interview and Review Questions

1. Why is namespace isolation an administrative boundary and not a security boundary?
2. What do vcluster, dedicated node pools and gVisor each isolate? Which combination fits
   untrusted customer code?
3. A ResourceQuota is in place; can a tenant still starve a neighbour? Give two mechanisms.
4. What happens to pods without resource requests after a `requests.cpu` quota is added?
5. Why are taints alone insufficient to dedicate nodes to a tenant? How do you enforce placement?
6. List four shared resources beyond CPU and memory that cause noisy-neighbour incidents.
7. Why should NetworkPolicy namespace selectors use `kubernetes.io/metadata.name`?
8. How can a tenant with `create services` intercept another tenant's traffic, and how is it blocked?
9. How do you stop a tenant from preempting other tenants' pods?
10. What does a container escape on a shared node give an attacker, concretely?
11. Explain the IRSA trust-policy mistake that lets one tenant assume another's role.
12. Estimate the fixed monthly cost of 30 EKS clusters vs one shared cluster.
13. What does API Priority and Fairness provide for multi-tenancy, and what does
    `distinguisherMethod: ByNamespace` change?
14. Which tenancy controls fail open when absent, and how would you audit for that?
15. When would you choose Capsule over vcluster, and vice versa?
