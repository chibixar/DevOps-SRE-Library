# Deep Dive: ArgoCD Sync & Reconciliation

## The Reconciliation Loop in Detail

ArgoCD's application controller runs a continuous loop per `Application` resource:

1. **Fetch**: retrieve the current manifests from the declared source (Git repo at the specified revision, or render a Helm chart/Kustomize overlay).
2. **Diff**: compare the fetched (desired) manifests against the live cluster state for every resource in the Application's resource tree, using a three-way diff:
   - **Inputs** — desired state from Git, live state from the cluster, and the *last-applied* state ArgoCD itself previously applied (similar in spirit to `kubectl apply`'s own three-way merge strategy).
   - **Purpose** — correctly distinguish genuine drift from fields legitimately managed by other controllers (e.g. a Deployment's `status` subresource, or a field a Horizontal Pod Autoscaler manages).
3. **Determine sync status**: `Synced` if the diff is empty, `OutOfSync` otherwise.
4. **Determine health status**: independently evaluate each resource's health using resource-type-specific logic (a Deployment is `Healthy` once `status.updatedReplicas == spec.replicas` and `status.availableReplicas == spec.replicas`; a Job is `Healthy` once `status.succeeded >= spec.completions`; custom health checks can be defined via Lua scripts for CRDs ArgoCD doesn't natively understand).
5. **Act**: if `syncPolicy.automated` is set, trigger a sync automatically on detecting `OutOfSync`; otherwise, wait for manual `argocd app sync`.

```bash
argocd app get web-app -o json | jq '.status.resources[] | {kind, name, status, health}'
```

---

## The Three-Way Diff: Why It's Necessary

A naive two-way diff (desired manifest vs live object) would flag *any* field the live object has that the manifest doesn't mention as drift — but many fields are legitimately set by the cluster itself or other controllers and were never part of the user's declared intent (`status` fields, defaulted fields the API server fills in, a `replicas` count actively managed by an HPA rather than the GitOps-declared manifest).

ArgoCD's three-way diff (the default "legacy" strategy) reads the `kubectl.kubernetes.io/last-applied-configuration` annotation as the third input, to distinguish:

| Field situation | Classification | ArgoCD action |
|---|---|---|
| Present in the last-applied config but now *different* in live state | Genuine drift — someone/something changed a field ArgoCD is supposed to own | Flag as drift |
| *Never* part of the last-applied config at all | Never ArgoCD's responsibility to manage in the first place | Left alone |

**Why this matters for HPA-managed replica counts specifically:**

- **Setup** — a Deployment managed by both ArgoCD (which declares `replicas: 3` in Git) and an HPA (which actively adjusts `.spec.replicas` based on load).
- **Naive-diff result** — constant `OutOfSync` as the HPA changes the replica count away from Git's declared value.
- **With `selfHeal`** — ArgoCD would fight the HPA by repeatedly resetting it back to 3.
- **Fix** — ArgoCD's `ignoreDifferences` configuration explicitly excludes specific fields/paths from the sync diff for exactly this scenario:

```yaml
spec:
  ignoreDifferences:
    - group: apps
      kind: Deployment
      jsonPointers:
        - /spec/replicas
  syncPolicy:
    syncOptions:
      - RespectIgnoreDifferences=true   # without it, a sync still applies Git's replicas
```

This tells ArgoCD "don't consider `.spec.replicas` drift even if it differs from Git". `ignoreDifferences` alone only affects the diff; with `RespectIgnoreDifferences=true` a sync also leaves the live value alone (for resources that already exist), delegating that field to the HPA while ArgoCD manages every other field normally.

---

## Sync Waves and Sync Phases: Controlling Apply Order

ArgoCD orders a sync by phase, then wave (lower first), then kind (Namespaces first, then other Kubernetes resources, custom resources after them), then name. Health is awaited between waves and phases, not between kinds within one wave.

Some applications have genuine ordering requirements beyond what the API server enforces naturally:

- **A CRD must exist before a custom resource using it.**
- **A migration Job must finish before the new Deployment rolls out** — kind order already puts a ConfigMap before a Deployment, but it cannot express a "finish this first" dependency like this one.

```yaml
metadata:
  annotations:
    argocd.argoproj.io/sync-wave: "-1"     # negative waves apply first
```

Resources are grouped by their `sync-wave` annotation value (default 0) and applied in ascending order, with ArgoCD waiting for all resources in a wave to be in sync and healthy before proceeding to the next wave.

| Wave -1 | Wave 0 |
|---|---|
| CRDs | The custom resources that use them |
| A database migration Job | The application Deployment that depends on the migrated schema |

**Sync phases** (`PreSync`, `Sync`, `PostSync`) are a coarser-grained, hook-based mechanism for running one-off tasks relative to the main sync operation:

```yaml
metadata:
  annotations:
    argocd.argoproj.io/hook: PreSync
    argocd.argoproj.io/hook-delete-policy: HookSucceeded
```

- **`PreSync`** — a hook (commonly a Job running a database migration) that runs and must complete successfully before the main `Sync` phase's resources are applied.
- **`PostSync`** — hooks (smoke tests, cache warm-up, notifications) that run after the main sync completes successfully.
- **`hook-delete-policy: HookSucceeded`** — automatically cleans up the hook resource (e.g. the migration Job) once it succeeds, preventing accumulation of completed one-off Job resources across repeated syncs.

---

## Self-Heal: The Mechanics of Automatic Drift Correction

With `selfHeal: true`, ArgoCD doesn't merely detect drift on its next scheduled reconciliation — it actively watches the live cluster state (via Kubernetes informers/watches on the resources it manages, not just periodic polling) and triggers a corrective sync promptly after detecting an out-of-band change, typically within seconds.

**The interaction with `ignoreDifferences` is critical for avoiding fights with other controllers.** Without properly scoping `ignoreDifferences` (as shown above for the HPA case), `selfHeal` can create a visible, wasteful "fight":

```text
ArgoCD reverts field ──► other actor (controller / human / operator) changes it back
        ▲                                         │
        └─────────────────────────────────────────┘
   repeats indefinitely — continuous sync events + API server load, never stable
```

> **Gotcha:** diagnosing this specific failure mode requires checking `argocd app history` for unusually frequent sync events and cross-referencing what's changing the field ArgoCD keeps reverting.

---

## Resource Hooks and Deletion Ordering

```yaml
metadata:
  annotations:
    argocd.argoproj.io/hook: PreDelete
```

`PreDelete` hooks (recent ArgoCD versions) run only when the whole Application is deleted (e.g. `argocd app delete`), not when a single resource is removed from Git and pruned — useful for graceful cleanup logic (draining connections, exporting final state) that must happen before the resources are deleted, mirroring the `preStop` lifecycle hook concept in individual pods but at the Application level.

---

## Diagnosing a Stuck Sync

```bash
argocd app get web-app --hard-refresh      # force re-fetch from Git, bypassing any caching
argocd app resources web-app               # per-resource sync/health status breakdown
kubectl get events -n <app-namespace> --field-selector involvedObject.kind=Deployment
```

A sync stuck in `Progressing` indefinitely usually traces to one of:

| Cause | Example |
|---|---|
| A resource that will never become `Healthy` per ArgoCD's health check logic | A Deployment whose pods are crash-looping, so `availableReplicas` never reaches `spec.replicas` |
| A blocked sync-wave dependency | An earlier wave's resource never completing, so later waves never get applied |
| A hanging or failing hook | A `PreSync`/`PostSync` hook Job that's hanging or failing |

> **Key insight:** check `argocd app resources` for the per-resource breakdown rather than only the aggregate Application status — it almost always immediately reveals which specific resource is the actual blocker, since the aggregate status alone doesn't indicate which of potentially dozens of resources is the problem.

---

## Repo Server Caching and Why "It Worked Locally But Not in ArgoCD" Happens

ArgoCD's `repo-server` component clones/fetches the Git repository and renders manifests (running `helm template`, `kustomize build`, or plain manifest reading) in an isolated environment separate from a developer's local machine.

Differences between this rendering environment and a developer's local toolchain are a common source of "it rendered correctly when I ran `helm template` locally, but ArgoCD's rendered output is different":

- **Different Helm/Kustomize version installed.**
- **Different plugin availability.**
- **Different environment variables** a templating step might reference.

```bash
argocd app manifests web-app    # shows exactly what ArgoCD's repo-server actually rendered, for direct comparison against local rendering
```

The repo-server also caches rendered manifests for a configurable TTL to avoid re-rendering (potentially expensive for complex Helm charts with many sub-charts) on every single reconciliation pass.

> **Gotcha:** a stale cache can occasionally cause ArgoCD to apply outdated rendered output even after a Git change — usually resolved via `--hard-refresh` forcing cache bypass. Worth knowing specifically when a Git change doesn't appear to be reflected despite ArgoCD showing a recent sync.
