# Deep Dive: Multi-Cluster Fleet Management

## The Scaling Problem Beyond a Handful of Clusters

`gitops-delivery.md` covers the "app of apps" pattern for multi-cluster GitOps at a conceptual level; this deep-dive covers what happens once "multi-cluster" means dozens or hundreds of clusters rather than three or four.

- **What breaks** — manually authoring one `Application`/`Kustomization` per cluster per app (even templated via copy-paste) becomes an unmanageable source of drift between near-identical definitions.
- **What the need becomes** — shifts from "deploy this app to these clusters" to "deploy this app to whatever clusters match this criteria, automatically, including clusters that don't exist yet."

---

## ArgoCD ApplicationSet: Templating Applications From a Generator

An `ApplicationSet` is a controller-managed resource that generates many `Application` resources from a single template plus a **generator** — a data source describing the set of things to template over (a static list, a cluster list, a Git directory structure, a pull-request list, a matrix combining several generators).

```yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: web-app-fleet
spec:
  generators:
    - clusters:
        selector:
          matchLabels:
            env: production     # targets every registered cluster with this label
  template:
    metadata:
      name: 'web-app-{{name}}'
    spec:
      project: default
      source:
        repoURL: https://github.com/myorg/k8s-manifests.git
        targetRevision: main
        path: apps/web
      destination:
        server: '{{server}}'
        namespace: web
      syncPolicy:
        automated:
          prune: true
          selfHeal: true
```

The `clusters` generator queries ArgoCD's own registered-cluster list (clusters added via `argocd cluster add` or an equivalent automation, each tagged with labels) and produces one `Application` per matching cluster, substituting `{{name}}`/`{{server}}` template variables per cluster — a single `ApplicationSet` resource, committed once, is the entire fleet-wide deployment definition, regardless of whether the fleet is 3 clusters or 300.

**Why this matters**: this inverts the earlier manual model's failure mode — instead of "forgetting to add a new cluster's Application manifest" being a silent gap (a cluster simply doesn't get the app, and nothing flags this), a correctly-labeled new cluster is picked up automatically the moment it's registered, with no separate Git commit required per cluster onboarding at all.

---

## Flux's Equivalent: Generators via `Kustomization` Fan-Out and `Cluster` Inventories

Flux doesn't have a single resource exactly equivalent to `ApplicationSet`, but achieves comparable fleet templating through a combination of patterns:

- **Directory-per-cluster** — a `GitRepository` + `Kustomization` per cluster generated from a directory-per-cluster convention (`clusters/<cluster-name>/`).
- **Post-build variable substitution** — often combined with Flux's support for `Kustomization` **post-build variable substitution** to parameterize a shared base per cluster.
- **Hub-and-spoke** — a management cluster's `Kustomization`/`HelmRelease` can apply to remote clusters via `spec.kubeConfig`.

The architectural difference mirrors the broader ArgoCD-vs-Flux distinction covered in `gitops-delivery.md`:

| | ArgoCD | Flux |
|---|---|---|
| Fleet templating | Centralized into one declarative generator resource, with a controller actively watching a cluster inventory | Convention-driven directory structure plus Kustomize's own overlay mechanics |
| Trade-off | A dedicated fleet-templating primitive | Tighter alignment with plain Kustomize concepts already familiar to Flux users |

---

## Cluster Registration and Bootstrapping Automation

A new cluster must be registered with the GitOps control plane (for ArgoCD: added to its known-clusters list with credentials, typically a ServiceAccount token scoped to what ArgoCD needs; for Flux's hub-and-spoke variants: the spoke cluster's agent configured to pull from the correct Git source) before any `ApplicationSet` generator or Kustomization fan-out can target it.

```bash
# ArgoCD: register a new cluster, typically scripted as part of cluster provisioning
argocd cluster add new-cluster-context --name prod-ap-southeast-1 --label env=production
```

**Gotcha — registration and labeling are the actual trust/scoping boundary, not an afterthought:**

- **Mechanism** — an `ApplicationSet`'s `clusters` generator with `matchLabels: {env: production}` will immediately and automatically deploy to *any* cluster registered with that label.
- **Real control point** — the moment of cluster registration (and the label applied at that moment) determines what gets deployed where, not the `ApplicationSet` definition itself, which is static and trusts the cluster inventory implicitly.
- **Failure** — a cluster mistakenly registered with `env: production` (a copy-pasted bootstrap script, a staging cluster provisioned from a template that defaulted to the production label) will silently receive every production `ApplicationSet`'s workloads, with no separate review step at the point the actual damage occurs.

> **Gotcha:** the review/safety burden sits entirely on cluster-registration tooling and process, which is frequently under-scrutinized compared to the `ApplicationSet` templates themselves.

---

## Hub-and-Spoke vs Per-Cluster Full Agent: The Topology Trade-off

| | Hub-and-spoke | Per-cluster full agent |
|---|---|---|
| Where the GitOps controller runs | Centralized (one ArgoCD/Flux instance manages many remote clusters) | Each cluster runs its own full ArgoCD/Flux installation |
| Blast radius of a control-plane bug/outage | High — a hub outage or bug affects reconciliation across the entire fleet simultaneously | Low — a bug/outage in one cluster's agent only affects that cluster |
| Operational overhead | Lower (one control plane to upgrade/monitor/secure) | Higher (N installations to upgrade/monitor/secure, version-drift risk across them) |
| Network requirement | Hub needs network reachability (or a reverse-tunnel agent) to every spoke cluster's API server | Each cluster is self-sufficient, only needs outbound access to the Git source |
| Air-gapped/restricted-network clusters | Harder — hub needs inbound reachability, often requiring a dedicated low-privilege agent proxy per cluster | Naturally fits — no inbound connectivity to the cluster required at all, only outbound Git polling |

**Why this matters** — the hub-and-spoke model is operationally simpler to manage day-to-day (one place to look, one thing to upgrade) but concentrates risk:

- **Hub risk** — a bad hub upgrade, a hub-side bug in diffing/health-check logic, or a hub outage affects every spoke cluster's reconciliation simultaneously.
- **Per-cluster contrast** — the same bug class is contained to whichever single cluster's agent is actually running the affected version at the time.
- **Regulated orgs** — organizations with regulatory segmentation requirements (clusters in different compliance boundaries, different cloud accounts with intentionally no cross-account trust) frequently lean toward per-cluster agents specifically to avoid the hub becoming a single point of both failure and privileged cross-boundary access.

---

## Worked Example: New Cluster, Automatic Deployment, and the Blast-Radius Risk of a Bad Template Change

**Setup**: a fleet of 40 production clusters across 4 regions, each labeled `env: production, region: <region>`, managed by a single `ApplicationSet` using the `clusters` generator shown earlier, deploying `web-app` to every matching cluster.

### Scenario A — correct automatic onboarding

1. A platform team provisions cluster #41 (`prod-sa-east-1`), running a standard bootstrap script that registers it with ArgoCD and applies `env: production, region: sa-east-1` labels as its final step.
2. Almost immediately, because the controller watches cluster Secrets (the cluster generator has no polling interval), the `ApplicationSet` controller detects the new cluster entry matching its selector.
3. It automatically creates `web-app-prod-sa-east-1`, deploying the exact same `web-app` manifests already running on the other 40 clusters.
4. Zero manual Application authoring is required, and the new cluster converges to full fleet parity automatically.

### Scenario B — the fan-out risk, same mechanism

1. A platform engineer updates the shared `apps/web` path referenced by the `ApplicationSet` template — intending a minor resource-limit tweak — but introduces a typo in a ConfigMap key that the application reads at startup and treats as fatal if missing.
2. Because the `ApplicationSet` generates one `Application` per matching cluster from the *same* template, this single Git commit is, by construction, immediately applied (assuming `selfHeal`/automated sync, as is typical for a mature fleet setup) across **all 41 production clusters simultaneously**.
3. There is no inherent per-cluster staging/canary gate in the `ApplicationSet` model itself.
4. Within minutes, `web-app` pods across the entire fleet begin crash-looping on the missing config key — a global outage caused by a single commit with no intervening validation step.

```text
one commit to apps/web ──► ApplicationSet template ──► 41 Applications ──► 41 clusters at once
```

**Mitigation for Scenario B's structural risk** — fan-out blast radius is addressed by layering progressive rollout *onto* the `ApplicationSet` pattern, not by abandoning it:

| Approach | How it stages rollout |
|---|---|
| `matrix` generator + rollout-wave label | Combine the cluster list with an explicit rollout-wave label: deploy to a `wave: canary` subset of clusters first, require manual or automated validation, then expand the selector to `wave: production` |
| `ApplicationSet` `strategy: RollingSync` | Explicitly supports staged rollout across the generated Applications rather than applying a template change to every matched cluster atomically |

```yaml
spec:
  strategy:
    type: RollingSync
    rollingSync:
      steps:
        - matchExpressions:
            - key: wave
              operator: In
              values: [canary]
          maxUpdate: 100%
        - matchExpressions:
            - key: wave
              operator: In
              values: [production]
          maxUpdate: 25%    # even within the production wave, update a quarter of clusters at a time
```

> **Gotcha:** `RollingSync` (Progressive Syncs, must be explicitly enabled) waits for every Application in a step to become `Healthy` before the next step, and disables auto-sync on the generated Applications. But ArgoCD health is not metric analysis; that needs the progressive-delivery layer *within* each cluster's own Rollout.
>
> - **What the health gate catches** — crash loops and failed rollouts stop the progression at the canary step.
> - **What it misses** — a release that is `Healthy` but returns errors to users keeps advancing unless a metric check or soak gate stops it.
