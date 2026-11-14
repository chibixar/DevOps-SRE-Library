# Deep Dive: Kubernetes Upgrade Strategies

> **Scope:** release cadence and support windows, the version skew policy, control plane and node
> upgrade mechanics (kubeadm, EKS, GKE, Karpenter), API deprecation and removal, stored-version
> migration, add-on compatibility, cluster blue/green, and how upgrades fail. Tier 1 overview:
> `../kubernetes.md`. Related: `etcd-control-plane-internals.deep-dive.md` (etcd backup/restore),
> `kubernetes-api-machinery-and-client-go.deep-dive.md` (API versions, conversion),
> `custom-resource-definitions-and-operators.deep-dive.md` (CRD conversion webhooks),
> `kubernetes-backup-and-dr-velero.deep-dive.md` (pre-upgrade backups),
> `autoscaling-hpa-vpa-karpenter.deep-dive.md` (Karpenter drift and disruption budgets),
> `../../08-gitops-delivery/deep-dives/multi-cluster-fleet-management.deep-dive.md` (fleet rollouts).

## Table of Contents

- [Release Cadence and Support Windows](#release-cadence-and-support-windows)
- [The Version Skew Policy](#the-version-skew-policy)
- [Control Plane Upgrade Order](#control-plane-upgrade-order)
- [Self-Managed Upgrades with kubeadm](#self-managed-upgrades-with-kubeadm)
- [Managed Control Planes EKS GKE AKS](#managed-control-planes-eks-gke-aks)
- [Node Upgrade Strategies](#node-upgrade-strategies)
- [Drain Mechanics and PodDisruptionBudgets](#drain-mechanics-and-poddisruptionbudgets)
- [Deprecated and Removed API Versions](#deprecated-and-removed-api-versions)
- [Stored Versions and CRD Version Migration](#stored-versions-and-crd-version-migration)
- [Add-on and Ecosystem Compatibility](#add-on-and-ecosystem-compatibility)
- [Cluster Blue-Green Upgrades](#cluster-blue-green-upgrades)
- [Rollback Is Mostly Roll-Forward](#rollback-is-mostly-roll-forward)
- [Worked Example Removed API Found Three Weeks Later](#worked-example-removed-api-found-three-weeks-later)
- [Worked Example Node Rollout Timing and a Stuck Drain](#worked-example-node-rollout-timing-and-a-stuck-drain)
- [Failure Modes During Upgrades](#failure-modes-during-upgrades)
- [Practical Upgrade Runbook](#practical-upgrade-runbook)
- [Interview and Review Questions](#interview-and-review-questions)

---

## Release Cadence and Support Windows

- **Cadence** — upstream ships **three minor releases per year** (roughly every 15–17 weeks).
- **Upstream patch support** — each minor gets ~**14 months** of patches (12 months + a 2-month
  upgrade overlap).
- **Consequence** — a cluster that does not upgrade at least ~3 times per year falls out of
  support; skipping is not possible, so a lag compounds into a multi-hop catch-up.

| Platform | Standard support | Extended / LTS | Auto-upgrade behaviour |
|---|---|---|---|
| Upstream | ~14 months per minor | — | none |
| Amazon EKS | 14 months from EKS release | +12 months extended support, billed at a higher per-cluster-hour rate (USD 0.60 vs USD 0.10 standard, check current pricing) | Clusters at end of extended support are upgraded automatically |
| GKE | Release channels: Rapid, Regular, Stable | Extended channel — longer support at extra cost (check current GKE docs for duration) | Auto-upgrade by channel; maintenance windows and exclusions control timing |
| AKS | ~12 months per minor (N-2 supported) | LTS on Premium tier (2 years) | Optional auto-upgrade channels |

### Worked arithmetic — extended support cost

| Item | Value |
|---|---|
| Clusters on an out-of-standard-support version | 12 |
| Extra per cluster-hour (USD 0.60 − USD 0.10) | USD 0.50 |
| Hours per month | 730 |
| Extra cost per month | 12 × 0.50 × 730 = **USD 4,380** |

> **Key insight:** upgrade cadence is a capacity-planning problem, not a project. Budget one
> minor-version upgrade per cluster every ~4 months or pay for extended support.

**Gotcha:** managed providers auto-upgrade control planes at end of support — the "we'll do it
later" cluster gets upgraded on the provider's schedule, possibly across a removed API your
manifests still use.

---

## The Version Skew Policy

All versions are relative to the **oldest** kube-apiserver in an HA control plane.

| Component | Allowed relative to kube-apiserver | Notes |
|---|---|---|
| kube-apiserver (HA peers) | Within **1 minor** of each other | Mixed during rolling CP upgrade |
| kube-controller-manager, kube-scheduler, cloud-controller-manager | **Not newer**; up to **1 minor older** | Clients of the API server |
| kubelet | **Not newer**; up to **3 minors older** (since 1.28; was 2 before) | n-3 needs apiserver ≥1.28 |
| kube-proxy | **Not newer**; up to **3 minors older** (1.28+); may differ from the kubelet on the same node by up to 3 minors | Usually upgraded with the node or as an add-on |
| kubectl | **±1 minor** | Newer kubectl may send fields an older server drops |

```
 apiserver   1.31 ─────────────────────────────── (upgrade first)
 ctrl-mgr    1.31 / 1.30
 scheduler   1.31 / 1.30
 kubelet     1.31 / 1.30 / 1.29 / 1.28             (n-3 allowed)
 kubelet     1.32  ✗ never newer than apiserver
```

- **Why apiserver first** — it is the only component that talks to etcd and defines the served API
  schema. Every other component is a client and must never assume APIs newer than the server.
- **Why kubelet can lag most** — the kubelet API surface it uses (pods, nodes, leases) is GA and
  stable; the wide window lets node fleets roll slowly.
- **What n-3 buys** — with 1.28+ you can upgrade the control plane through three minors and
  roll nodes once, instead of three node rollouts. Each control plane hop is still one minor.

**Gotcha:** n-3 skew is *allowed*, not *tested equally* — features that depend on kubelet support
(new probe types, sidecar containers, in-place resize) silently do nothing on old kubelets. Keep
skew small in production; use n-3 only to batch node rollouts.

---

## Control Plane Upgrade Order

```
 1. etcd snapshot (self-managed) / provider backup        ── safety net
 2. kube-apiserver, one instance at a time                ── API served at both versions briefly
 3. kube-controller-manager, kube-scheduler (+ CCM)       ── follow leader election
 4. Cluster add-ons: CoreDNS, kube-proxy, CNI, CSI        ── version matrix per minor
 5. Worker nodes (kubelet, container runtime)             ── surge / in-place / Karpenter drift
 6. Clients: kubectl, CI images, operators, Helm charts   ── within ±1 skew
```

- **One minor per hop** — 1.28 → 1.31 is three sequential upgrades (1.29, 1.30, 1.31), each
  validated. Skipping is unsupported: migrations (storage, feature defaults) run per release.
- **Between hops** — let controllers settle, run conformance smoke tests, and re-scan for APIs
  removed in the *next* target.

**Gotcha:** a multi-hop catch-up compresses months of deprecation into one change window — read
the "Urgent Upgrade Notes" section of every intermediate release's changelog, not only the target.

---

## Self-Managed Upgrades with kubeadm

```bash
# 0. Repo per minor (pkgs.k8s.io); the legacy apt.kubernetes.io / yum.kubernetes.io repos are frozen
#    /etc/apt/sources.list.d/kubernetes.list:
#    deb [signed-by=/etc/apt/keyrings/kubernetes-apt-keyring.gpg] https://pkgs.k8s.io/core:/stable:/v1.31/deb/ /

# 1. etcd snapshot (on a control plane node)
ETCDCTL_API=3 etcdctl --endpoints=https://127.0.0.1:2379 \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt --key=/etc/kubernetes/pki/etcd/server.key \
  snapshot save /var/backups/etcd-pre-1.31.db

# 2. First control plane node
apt-mark unhold kubeadm && apt-get install -y kubeadm=1.31.4-1.1 && apt-mark hold kubeadm
kubeadm upgrade plan                         # shows target versions, component config changes
kubeadm upgrade apply v1.31.4                # static pod manifests, CoreDNS, kube-proxy, certs renewed

# 3. Other control plane nodes
kubeadm upgrade node

# 4. Kubelet on each control plane node (drain first)
kubectl drain cp-2 --ignore-daemonsets
apt-get install -y kubelet=1.31.4-1.1 kubectl=1.31.4-1.1
systemctl daemon-reload && systemctl restart kubelet
kubectl uncordon cp-2

# 5. Each worker
kubeadm upgrade node                         # updates local kubelet config
# then kubelet package + restart, as above
```

| `kubeadm upgrade` step | What it changes |
|---|---|
| Preflight | Health, skew, etcd reachability |
| Static pod manifests | `/etc/kubernetes/manifests/*.yaml` rewritten; old copies in `/etc/kubernetes/tmp/` |
| Certificates | Renewed automatically (unless `--certificate-renewal=false`) — resets the 1-year expiry |
| Add-ons | CoreDNS and kube-proxy upgraded to bundled versions |
| Config | `kubeadm-config` and `kubelet-config` ConfigMaps updated |

**Gotcha:** `kubeadm upgrade apply` replaces the CoreDNS Deployment and can overwrite a customised
Corefile layout — keep the Corefile in version control and diff after the upgrade.

---

## Managed Control Planes EKS GKE AKS

### EKS

```bash
# Read-only pre-checks
aws eks describe-cluster --name prod --query 'cluster.{v:version,platform:platformVersion}'
aws eks list-insights --cluster-name prod --filter kubernetesVersions=1.31
aws eks describe-insight --cluster-name prod --id <insight-id>      # deprecated API usage, add-on compat
aws eks describe-addon-versions --kubernetes-version 1.31 --addon-name vpc-cni \
  --query 'addons[].addonVersions[?compatibilities[?defaultVersion==`true`]].addonVersion'

# The change itself (one minor at a time, no downgrade)
aws eks update-cluster-version --name prod --kubernetes-version 1.31
aws eks describe-update --name prod --update-id <id>
```

- **Duration** — the control plane upgrade typically takes tens of minutes; API stays available
  (rolling replacement behind the endpoint).
- **No downgrade** — once on 1.31, the cluster cannot go back to 1.30.
- **Upgrade insights** — EKS surfaces deprecated API calls seen in audit logs over a recent window;
  it catches *live callers*, not dormant manifests.
- **Prerequisite** — EKS requires available IPs in the cluster subnets (it needs up to 5 free IPs
  for new control plane ENIs).

### GKE and AKS

| | GKE | AKS |
|---|---|---|
| Control plane upgrade | Auto by release channel; manual `gcloud container clusters upgrade --master` | `az aks upgrade --control-plane-only` |
| Node upgrade | Surge upgrade (`maxSurge`, `maxUnavailable` per pool) or blue-green node pool upgrade | Surge, per node pool `--max-surge` (count or percentage) |
| Timing controls | Maintenance windows, exclusions (no upgrades, no minor upgrades) | Planned maintenance windows |

**Gotcha:** GKE's auto-upgrade and EKS end-of-support auto-upgrade both mean the control plane
can move without your change window — maintain the API-removal scan continuously, not only at
planned upgrade time.

---

## Node Upgrade Strategies

| Strategy | Mechanism | Speed | Spare capacity needed | Drift | Rollback |
|---|---|---|---|---|---|
| **In-place** | `kubeadm upgrade node` + package upgrade on the existing host after drain | Slow (serial) | 1 node's worth | Accumulates host drift | Downgrade packages (risky) |
| **Rolling replacement (surge)** | New node at target version, cordon/drain old, terminate | Medium | `maxSurge` nodes | None (immutable) | Re-point node group to old AMI |
| **Blue-green node pool** | New pool at target, migrate workloads (taints/drain), delete old pool | Fast cut, slow soak | 100% of the pool during migration | None | Uncordon old pool |
| **Karpenter drift** | NodePool/EC2NodeClass AMI change → nodes marked `Drifted` → replaced within disruption budgets | Budget-controlled | Launches replacements first | None | Revert AMI selector |

### EKS managed node group update phases

```
 Setup      new launch template version
 Scale up   ASG max/desired += max(2 × number of AZs, maxUnavailable)   new nodes join at target
 Upgrade    for each old node (up to maxUnavailable in parallel):
              cordon -> evict pods (respects PDBs) -> terminate
            PDB-blocked eviction retried up to 15 min -> PodEvictionFailure (unless --force)
 Scale down ASG back to original sizes
```

```bash
aws eks describe-nodegroup --cluster-name prod --nodegroup-name general \
  --query 'nodegroup.{v:version,ami:releaseVersion,cfg:updateConfig}'
aws eks update-nodegroup-version --cluster-name prod --nodegroup-name general   # add --force to ignore PDBs
```

### Karpenter (v1 API)

```yaml
apiVersion: karpenter.sh/v1
kind: NodePool
spec:
  disruption:
    consolidationPolicy: WhenEmptyOrUnderutilized
    budgets:
      - nodes: "10%"                    # at most 10% of nodes disrupted at once (incl. drift)
      - nodes: "0"                      # freeze during business hours
        schedule: "0 1 * * mon-fri"     # cron in UTC: 01:00 UTC = 09:00 Asia/Manila (UTC+8)
        duration: 10h                   # until 11:00 UTC = 19:00 Asia/Manila
        reasons: ["Drifted", "Underutilized"]
```

- **Drift trigger** — AMI alias change (e.g. `al2023@v20241115` → newer), `amiSelectorTerms`
  matching a newer AMI, or NodePool template change.
- **Version pinning** — `amiSelectorTerms: [{alias: al2023@latest}]` upgrades nodes whenever a new
  AMI ships; pin a version (`al2023@v2024...`) in production to make node upgrades a reviewed change.

**Gotcha:** surge-based node upgrades double-count capacity briefly — if the account is near an
EC2 vCPU service quota or the subnets are near IP exhaustion, the surge nodes fail to launch and
the upgrade stalls at "Scale up".

---

## Drain Mechanics and PodDisruptionBudgets

```
 kubectl drain node
   1. cordon (spec.unschedulable=true)
   2. list pods on node; refuse if: unmanaged pods (no controller) without --force,
      emptyDir data without --delete-emptydir-data, DaemonSet pods without --ignore-daemonsets
   3. POST pods/<p>/eviction for each pod (Eviction API)
        -> API server checks PDBs: allowed -> pod deleted gracefully
                                   not allowed -> 429 Too Many Requests, drain retries every 5 s
   4. wait for pods to terminate (or --timeout)
```

```bash
kubectl drain ip-10-0-3-17 --ignore-daemonsets --delete-emptydir-data --timeout=15m
kubectl drain ip-10-0-3-17 --ignore-daemonsets --pod-selector='app!=batch'   # partial drain
# --disable-eviction uses DELETE instead of Eviction — bypasses PDBs; last resort only
```

| PDB | Replicas healthy | `ALLOWED DISRUPTIONS` | Drain outcome |
|---|---|---|---|
| `minAvailable: 2` | 3 | 1 | One pod at a time |
| `minAvailable: 3` | 3 | **0** | **Blocked forever** |
| `maxUnavailable: 1` | 3 | 1 | One at a time |
| `maxUnavailable: 0` | any | **0** | **Blocked forever** |
| `minAvailable: 50%` | 1 | **0** (rounds up to 1 required) | **Blocked** for single-replica apps |
| `maxUnavailable: 1` | 2 of 3 (one CrashLooping) | 0 | Blocked by an unhealthy pod |

- **`unhealthyPodEvictionPolicy: AlwaysAllow`** (beta 1.27, GA 1.31) — lets eviction remove pods
  that are not Ready even when the budget is exhausted, unblocking drains stuck on a crashlooping
  replica.

```bash
# Pre-flight: every PDB that will block a drain right now
kubectl get pdb -A -o custom-columns='NS:.metadata.namespace,NAME:.metadata.name,ALLOWED:.status.disruptionsAllowed,HEALTHY:.status.currentHealthy,DESIRED:.status.desiredHealthy' \
  | awk 'NR==1 || $3==0'
```

> **Key insight:** a PDB with zero allowed disruptions is a request to never upgrade the nodes
> that pod lands on. Audit PDBs before every node rollout, not during the stuck drain.

**Gotcha:** `terminationGracePeriodSeconds: 3600` on a queue consumer makes each eviction take up
to an hour — drain time is bounded by the slowest pod's grace period, multiplied by how many
nodes you drain serially.

---

## Deprecated and Removed API Versions

### Deprecation policy (upstream)

| API maturity | Minimum lifetime after deprecation |
|---|---|
| GA (`v1`) | Not removed within a major version (practically: never) |
| Beta | 9 months or 3 releases, whichever is longer |
| Alpha | May be removed in any release |

- **Since 1.24** — new beta APIs are **off by default**, reducing future accidental dependencies.

### Removals that broke real clusters

| Release | Removed (served version) | Replacement |
|---|---|---|
| 1.16 | `extensions/v1beta1`, `apps/v1beta1/v1beta2` Deployment, DaemonSet, ReplicaSet | `apps/v1` |
| 1.22 | `networking.k8s.io/v1beta1` + `extensions/v1beta1` Ingress; `apiextensions.k8s.io/v1beta1` CRD; `admissionregistration.k8s.io/v1beta1` webhooks; `certificates.k8s.io/v1beta1` CSR | `v1` of each |
| 1.24 | dockershim (not an API — the Docker Engine runtime integration) | containerd / CRI-O |
| 1.25 | `policy/v1beta1` PodSecurityPolicy (removed entirely); `batch/v1beta1` CronJob; `policy/v1beta1` PDB; `discovery.k8s.io/v1beta1` EndpointSlice | PSA; `batch/v1`; `policy/v1`; `discovery.k8s.io/v1` |
| 1.26 | `autoscaling/v2beta2` HPA; `flowcontrol.apiserver.k8s.io/v1beta1` | `autoscaling/v2`; newer flowcontrol |
| 1.27 | `storage.k8s.io/v1beta1` CSIStorageCapacity | `storage.k8s.io/v1` |
| 1.29 | `flowcontrol.apiserver.k8s.io/v1beta2` | `v1` / `v1beta3` |
| 1.32 | `flowcontrol.apiserver.k8s.io/v1beta3` | `flowcontrol.apiserver.k8s.io/v1` |

### Failure mechanics

- **Existing objects are untouched** — objects are stored in etcd in the *storage* version and
  served through any currently-served version. Removing `v1beta1` does not delete or break a
  running Ingress.
- **The next write breaks** — `kubectl apply`, a Helm upgrade, or a GitOps resync of a manifest
  that still says the removed `apiVersion` fails with
  `no matches for kind "Ingress" in version "networking.k8s.io/v1beta1"`.
- **Helm-specific** — the release Secret stores the old manifest; `helm upgrade` cannot compute a
  diff against an unservable kind. Fix with the `helm-mapkubeapis` plugin before the upgrade.

### Detection — use all three

```bash
# 1. Live callers: API server metric (any cluster, any version ≥1.19)
kubectl get --raw /metrics | grep apiserver_requested_deprecated_apis
# apiserver_requested_deprecated_apis{group="flowcontrol.apiserver.k8s.io",removed_release="1.29",resource="flowschemas",version="v1beta2"} 1

# 2. Live objects
kubent --target-version 1.31.0

# 3. Dormant manifests in Git, rendered Helm, Kustomize output
pluto detect-files -d ./k8s-manifests/ --target-versions k8s=v1.31.0
helm template ./chart | pluto detect - --target-versions k8s=v1.31.0
pluto detect-helm -A --target-versions k8s=v1.31.0          # Helm release Secrets in cluster
```

| Tool | Sees | Misses |
|---|---|---|
| `apiserver_requested_deprecated_apis` / audit annotation `k8s.io/deprecated` | Every client that *called* a deprecated API since API server start | Callers that have not run since restart (monthly CronJobs, CI) |
| `kubent` | Objects and last-applied annotations in the cluster | Manifests never applied |
| `pluto detect-files` | Files in Git, rendered templates | Generated-at-runtime manifests (operators) |
| EKS upgrade insights | Audit-log deprecated calls, add-on compatibility | Dormant files |

### Mechanical migration

```bash
kubectl convert -f ingress-old.yaml --output-version networking.k8s.io/v1 > ingress-new.yaml
```

- **`kubectl convert`** — a separate plugin since 1.20 (not built into kubectl).
- **Not a substitute for review** — schema changes that are not renames need human decisions:
  Ingress `v1` requires `pathType` on every path and renames `serviceName/servicePort` to
  `service.name/service.port.number`; `convert` fills a default `pathType` that may not match
  the intended routing.

**Gotcha:** a scan against the *target* version only finds APIs removed by that version — in a
multi-hop upgrade, scan against every intermediate target, or a removal in an intermediate
release is the one that bites.

---

## Stored Versions and CRD Version Migration

```
 client writes v1beta1 ──> apiserver converts ──> etcd stores in STORAGE version (e.g. v1)
 client reads v1       <── apiserver converts <── etcd
```

- **Built-in types** — the storage version changes over releases; old objects stay encoded in the
  previous storage version until rewritten. Rewriting every object (a no-op update) migrates them.
- **StorageVersionMigration API** (`storagemigration.k8s.io/v1`, GA 1.37; alpha 1.30) automates
  this in-cluster; on older versions, rewrite manually.
- **CRDs** — `status.storedVersions` lists every version that *might* exist in etcd. You cannot
  remove a version from `spec.versions` while it is still listed there.

```bash
kubectl get crd certificates.cert-manager.io -o jsonpath='{.status.storedVersions}'
# ["v1alpha2","v1"]     <- v1alpha2 objects may still be in etcd

# Migration (read, then rewrite every object in the new storage version)
kubectl get certificates.cert-manager.io -A -o json | kubectl replace -f -
# then patch status.storedVersions to ["v1"] (subresource status) before dropping v1alpha2
```

**Gotcha:** removing a CRD version that still has objects stored in it makes those objects
unreadable — operators like cert-manager have shipped release notes requiring exactly this
migration before an operator upgrade. See `custom-resource-definitions-and-operators.deep-dive.md`.

---

## Add-on and Ecosystem Compatibility

| Component | Coupled to | Check |
|---|---|---|
| CoreDNS | k8s minor (bundled version per release) | kubeadm/EKS add-on matrix |
| kube-proxy | Same minor as control plane preferred; skew rules as kubelet | Add-on version |
| CNI (VPC CNI, Cilium, Calico) | Supported k8s range per CNI release | CNI release notes |
| CSI drivers | k8s range; sidecar (provisioner/attacher) versions | Driver compatibility matrix |
| Ingress controllers | `networking.k8s.io/v1`, Gateway API CRD versions | Controller docs |
| Operators with webhooks | k8s range, `admissionregistration.k8s.io/v1` | Operator matrix |
| Policy engines (Kyverno, Gatekeeper) | k8s range; **webhooks on the critical path** | Upgrade before CP |
| Container runtime | containerd 2.x removed deprecated config/features; cgroup v1 in maintenance since 1.31 | Node image notes |
| Client libraries / CI images | kubectl ±1, client-go per minor | Pin per cluster version |

- **Order** — upgrade add-ons that must support the *new* version **before** the control plane
  (policy engines, CNI if its current release does not support the target), and add-ons that
  require the new version **after** it.
- **cgroup v1** — maintenance-only since 1.31; since 1.35 the kubelet refuses cgroup v1 by
  default (`failCgroupV1: true`). Node OS images must be on cgroup v2 before those upgrades.

**Gotcha:** an admission webhook incompatible with the new API server version fails *every* pod
create once the control plane is upgraded — with `failurePolicy: Fail` that is a cluster-wide
deploy freeze, so webhook-bearing add-ons go first.

---

## Cluster Blue-Green Upgrades

```
           DNS / global LB (weighted)
            /                     \
   blue cluster 1.30          green cluster 1.31
   (current prod)             (built from IaC + GitOps)
        |                           |
   shared data stores (RDS, MSK, S3) — outside both clusters
```

| | In-place cluster upgrade | Blue-green cluster |
|---|---|---|
| Version jump per change | 1 minor | Any (new cluster is built at target) |
| Rollback | Nodes only; CP cannot downgrade | Shift traffic back |
| Cost during migration | Surge nodes | ~2× cluster for the soak period |
| Prerequisites | — | Everything in IaC/GitOps; stateless workloads or external state; per-cluster secrets, DNS, IAM (IRSA trust policy has the cluster OIDC issuer) |
| Stateful workloads | Stay in place | Data migration or external stores |
| Typical use | Routine minors | Multi-minor catch-up, CNI/architecture change, untrusted upgrade path |

- **Traffic shift** — weighted Route 53 / global LB, 5% → 25% → 100%, with per-cluster SLO
  dashboards. See `../../03-cloud-aws/deep-dives/route53-and-dns-strategies.deep-dive.md`.
- **Identity** — IRSA roles trust a specific OIDC provider per cluster; the green cluster needs its
  provider added to every role's trust policy (EKS Pod Identity avoids per-cluster trust edits).

**Gotcha:** blue-green only works if the cluster is truly reproducible from code — the first
attempt usually discovers hand-applied resources (secrets, CRDs, a ConfigMap edited in place)
that exist only in blue.

---

## Rollback Is Mostly Roll-Forward

| Layer | Can roll back? | How |
|---|---|---|
| Managed control plane | **No** | Roll forward with fixes; or blue-green to an old-version cluster |
| kubeadm control plane | Unsupported in general | etcd snapshot restore + old static manifests — disaster recovery, not rollback |
| Nodes | **Yes** | Old AMI / launch template / NodePool AMI pin; drain new nodes |
| Add-ons | Usually | Previous add-on version (check CRD changes) |
| Workloads | Yes | GitOps revert |
| API version changes in manifests | Yes | Both old and new served during deprecation window |

- **etcd restore caveat** — restoring a pre-upgrade snapshot rolls back *all* cluster state to
  that moment, not just the version; anything created since is lost.

> **Key insight:** the reversible parts of an upgrade are nodes and add-ons. Design the plan so
> the irreversible step (control plane) is small, early, and preceded by every check you can run.

**Gotcha:** upgrading nodes first is not an escape hatch — kubelets may never be newer than the
API server, so a "nodes first, CP later" plan is outside the skew policy.

---

## Worked Example Removed API Found Three Weeks Later

1. A platform team upgrades a cluster from 1.21 to 1.23, one minor at a time. The upgrade completes
   cleanly; all workloads keep running.
2. Three weeks later a developer adds an annotation to an Ingress and runs `kubectl apply -f
   ingress.yaml` — a file untouched for over a year.
3. The apply fails: `error: unable to recognize "ingress.yaml": no matches for kind "Ingress" in
   version "networking.k8s.io/v1beta1"`.
4. **Root cause** — `networking.k8s.io/v1beta1` Ingress was removed in **1.22**. The 1.21 → 1.22
   hop made the manifest inapplicable; the *running* Ingress was untouched, so nothing broke until
   the dormant file was reapplied. The pre-upgrade checklist verified live workloads only.
5. **Immediate fix** — change `apiVersion` to `networking.k8s.io/v1`, add `pathType` to every path,
   rewrite `backend.serviceName/servicePort` to `backend.service.name/port.number`, re-apply.
6. **Process fix** — `pluto` as a mandatory CI gate on every manifest, rendered chart and Kustomize
   overlay, against every intermediate version; `apiserver_requested_deprecated_apis` alert for
   live callers.

| Check that ran | Would it have caught this? |
|---|---|
| "All workloads Running after upgrade" | No — object was healthy |
| `kubent` live scan | Only via `last-applied-configuration` annotation, if present |
| `pluto detect-files` on the repo | **Yes** |
| Deprecated-API metric | No — the file had not been applied since API server start |

**Gotcha:** GitOps controllers make this failure *faster*, not rarer — Argo CD resyncs the dormant
manifest immediately after the upgrade and the Application goes `SyncFailed` within minutes.

---

## Worked Example Node Rollout Timing and a Stuck Drain

**Setup:** 60-node managed node group across 3 AZs, rolling to a new AMI. Per-node cycle:
launch 3 min, drain 4 min (longest grace period 120 s + rescheduling), terminate 1 min.

| `maxUnavailable` | Parallel nodes | Batches | Time per batch | Total |
|---|---|---|---|---|
| 1 (default) | 1 | 60 | ~8 min | **~8 h** |
| 6 (10%) | 6 | 10 | ~8 min | **~80 min** |
| 15 (25%) | 15 | 4 | ~9 min | **~36 min**, needs 15 nodes of headroom |

**Stuck drain during the run:**

1. Update status stalls at node 23 for 15 minutes, then fails `PodEvictionFailure`.
2. **Hypothesis: PDB blocking.**
   ```bash
   kubectl get pdb -A | awk '$5==0'
   # payments  ledger-pdb  3  N/A  0
   ```
   `ledger` has 3 replicas, `minAvailable: 3`. **CONFIRMED.**
3. **Why it passed before** — the previous AMI rollout ran before the PDB was tightened.
4. **Options:**
   - Change the PDB to `maxUnavailable: 1` (requires the app tolerating 2/3) — the correct fix.
   - Scale `ledger` to 4 temporarily so `minAvailable: 3` allows one disruption.
   - `--force` on the node group update — bypasses all PDBs fleet-wide; not acceptable for
     quorum workloads.
5. **Verification** — `ALLOWED DISRUPTIONS` = 1; rerun the update; drain proceeds.

> **Key insight:** total node rollout time ≈ (nodes ÷ parallelism) × per-node cycle, and the
> per-node cycle is dominated by the slowest grace period plus any PDB waits — measure both
> before choosing a maintenance window.

**Gotcha:** zone-pinned volumes (EBS) mean drained StatefulSet pods can only reschedule onto new
nodes in the *same AZ* — if surge capacity lands in other zones, the drain finishes but the pods
stay Pending.

---

## Failure Modes During Upgrades

| Failure | Symptom | Prevention / debug |
|---|---|---|
| Removed API in a dormant manifest | Apply / sync fails after upgrade | `pluto` against every hop |
| Webhook incompatible or unavailable | All pod creates fail `failed calling webhook` | Upgrade policy engines first; `namespaceSelector` excludes system namespaces |
| PDB with 0 allowed disruptions | Drain hangs, node update fails after 15 min (EKS) | PDB audit pre-flight |
| Surge nodes cannot launch | Update stuck at scale-up | EC2 quotas, subnet free IPs |
| CNI version incompatible with new kubelet | New nodes `NotReady`, `cni plugin not initialized` | Upgrade CNI add-on before nodes |
| Feature default flipped (beta → on) | Behavioural change without a manifest change | Read "Urgent Upgrade Notes"; test cluster soak |
| Certificates expired (kubeadm, not upgraded >1 year) | `x509: certificate has expired` | Regular upgrades renew certs; `kubeadm certs check-expiration` |
| Stored-version not migrated | Operator upgrade fails, CRD version removal blocked | `status.storedVersions` check |
| Client skew (old kubectl/client-go in CI) | Fields silently dropped, unknown-kind errors | Pin client per cluster minor |
| Node OS on cgroup v1 | kubelet refuses to start on newer versions | Move to cgroup v2 images first |

**Gotcha:** upgrades fail most often in the components *around* Kubernetes — webhooks, CNI,
CSI, operators — not in Kubernetes itself. Inventory the add-ons as carefully as the API versions.

---

## Practical Upgrade Runbook

| # | Step | Tool / command | Gate |
|---|---|---|---|
| 1 | Read changelogs for every hop (Urgent Upgrade Notes, deprecations) | CHANGELOG-1.xx.md | Reviewed |
| 2 | Scan live callers | `apiserver_requested_deprecated_apis`, EKS insights | Zero for removed APIs |
| 3 | Scan live objects | `kubent --target-version <hop>` | Clean |
| 4 | Scan Git / Helm / Kustomize | `pluto detect-files`, `pluto detect-helm` | Clean |
| 5 | Check add-on compatibility | Provider add-on matrix, CNI/CSI/policy-engine docs | Compatible with target |
| 6 | Audit PDBs | `kubectl get pdb -A` → `ALLOWED 0` | None blocking |
| 7 | Check capacity for surge | EC2 quotas, subnet free IPs | Headroom ≥ surge |
| 8 | Backup | etcd snapshot (self-managed), Velero (`kubernetes-backup-and-dr-velero.deep-dive.md`) | Restorable |
| 9 | Upgrade in a non-prod cluster of the same shape; soak | — | SLOs stable ≥ 24 h |
| 10 | Upgrade control plane | `kubeadm upgrade apply` / provider CLI via pipeline | `/readyz` green |
| 11 | Upgrade add-ons | Provider add-ons / Helm | Pods Ready |
| 12 | Roll nodes | Surge / Karpenter drift / blue-green pool | All nodes at target |
| 13 | Verify | `kubectl get nodes -o wide`, smoke tests, error budgets | Green |
| 14 | Clean up | Remove old node groups/AMIs, migrate stored versions | — |

**Gotcha:** step 9 only validates what the non-prod cluster contains — a prod-only operator or
webhook that is absent in staging is precisely the component that breaks in production.

---

## Interview and Review Questions

1. State the version skew policy for kube-apiserver, controller-manager, kubelet and kubectl.
   What changed in 1.28?
2. Why must the API server be upgraded before kubelets? Why can kubelets lag the most?
3. A cluster is on 1.27 and must reach 1.31. How many control plane upgrades, and how few node
   rollouts are possible within the skew policy?
4. Explain why a removed API version does not break running objects but breaks the next apply.
5. Compare `kubent`, `pluto` and the `apiserver_requested_deprecated_apis` metric. Which blind spot
   does each have?
6. How does `kubectl drain` interact with PDBs? Give two PDB shapes that block a drain forever.
7. What does `unhealthyPodEvictionPolicy: AlwaysAllow` solve?
8. Walk through the phases of an EKS managed node group update. What happens after 15 minutes of
   PDB-blocked eviction?
9. Estimate the rollout time for 90 nodes at `maxUnavailable: 1` vs 10% with an 8-minute
   per-node cycle.
10. What is `status.storedVersions` on a CRD and why does it gate removing a version?
11. Which add-ons should be upgraded before the control plane, and why are admission webhooks the
    highest risk?
12. When is a blue-green cluster upgrade worth its cost? What breaks with IRSA?
13. Can you roll back an EKS control plane upgrade? What *can* you roll back?
14. Why is skipping minor versions unsupported even when the target API set looks compatible?
15. How does Karpenter perform node upgrades, and how do disruption budgets constrain them?
