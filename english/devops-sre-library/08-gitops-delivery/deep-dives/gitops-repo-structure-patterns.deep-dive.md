# Deep Dive: GitOps Repo Structure Patterns

## The Three Common Layout Families

`gitops-delivery.md` introduces the "app of apps" pattern at a high level; this deep-dive covers the full space of repository layout decisions and their concrete trade-offs — the choice of layout is not a cosmetic preference, it directly determines blast radius, review-process granularity, and how promotion between environments is actually expressed.

| | Monorepo-for-all-manifests | Per-app repo | Per-environment repo |
|---|---|---|---|
| Structure | One repo, all apps and environments in subdirectories | One repo per application, each containing its own environment overlays | One repo per environment, containing every application's manifests for that environment |
| Blast radius of a bad commit | Bounded by directory/path scoping in the Application's `path`, but a repo-wide misconfiguration (e.g. a broken shared base) can affect everything | Naturally scoped to one app, across all its environments | Naturally scoped to one environment, across all apps |
| Cross-app consistency | Easy to enforce (shared bases/helpers visible to every app in one place) | Harder — shared conventions must be duplicated or pulled in via a separate shared-template repo | Easy within an environment, harder across environments |
| Access control granularity | Coarse by default (path-based ACLs needed for per-team scoping, not all Git hosts support this well) | Fine-grained (repo-level permissions map directly to app ownership) | Fine-grained by environment (useful for restricting who can touch prod manifests specifically) |
| Promotion mechanic | A PR changing a path/overlay within the same repo | A PR or tag in the per-app repo, consumed by a separate "deploy manifests" reference | A PR moving a value from one environment's directory to another's |

**Why this matters** — there is no universally correct choice:

- **Monorepo-for-all-manifests** — where a platform team centralizes GitOps for 100 services under central ownership; consistency and review-of-everything-in-one-place dominate.
- **Per-app repos** — where an organization has strong per-team service ownership and a culture of teams managing their own deploy config; ownership boundaries matter more than cross-app consistency.
- **Per-environment repos** — comparatively rare as the sole structure, but common as an *additional* layer (an environment-specific overlay repo referencing per-app repos) in larger organizations needing a distinct access-control boundary specifically around production.

---

## The "App of Apps" Pattern's Actual Directory Structure

The pattern's core idea — a root `Application` that itself manages a set of child `Application` manifests — is usually realized as a directory tree like this:

```
gitops-repo/
├── root-app.yaml                      # the single "app of apps" root Application
├── apps/
│   ├── web-frontend.yaml               # child Application: points at apps/web-frontend's actual source
│   ├── payments-service.yaml           # child Application: points at apps/payments-service's actual source
│   └── notifications-service.yaml
└── manifests/
    ├── web-frontend/
    │   ├── base/
    │   └── overlays/{staging,prod}/
    ├── payments-service/
    │   ├── base/
    │   └── overlays/{staging,prod}/
    └── notifications-service/
        ├── base/
        └── overlays/{staging,prod}/
```

```yaml
# root-app.yaml — points ArgoCD at the apps/ directory itself
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: root-app
  namespace: argocd
spec:
  project: default
  source:
    repoURL: https://github.com/myorg/gitops-repo.git
    targetRevision: main
    path: apps              # this directory contains OTHER Application manifests, not workload manifests
  destination:
    server: https://kubernetes.default.svc
    namespace: argocd
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
```

```yaml
# apps/payments-service.yaml — a child Application, applied as a result of root-app's own sync
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: payments-service
  namespace: argocd
spec:
  project: default
  source:
    repoURL: https://github.com/myorg/gitops-repo.git
    targetRevision: main
    path: manifests/payments-service/overlays/prod
  destination:
    server: https://kubernetes.default.svc
    namespace: payments
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
```

**Why the indirection matters** — adding a brand-new application to the fleet is a single new file under `apps/`:

1. `root-app`'s own sync picks up the new child `Application` manifest and creates it.
2. The child then independently syncs its own target (`manifests/payments-service/overlays/prod`).
3. Two levels of reconciliation, but a single commit (adding one small file) is sufficient to onboard an entirely new application, with `root-app` itself rarely needing modification.

---

## Environment Promotion via Git: The GitOps Equivalent of Artifact Promotion

The CI/CD "build once, promote everywhere" principle (see the dedicated deep-dive in `07-ci-cd`) has a direct GitOps analog: promoting a *version* (typically an image tag, sometimes an overlay's entire parameter set) from staging to prod is expressed as a Git change — specifically, a PR that bumps the staging overlay's validated value into the prod overlay — not as a separate build or a separate deployment pipeline run.

```yaml
# manifests/payments-service/overlays/staging/kustomization.yaml
images:
  - name: payments-service
    newTag: v2.4.1        # currently deployed to staging, validated

# manifests/payments-service/overlays/prod/kustomization.yaml
images:
  - name: payments-service
    newTag: v2.3.9        # still the previous validated version, pending promotion
```

A promotion PR simply changes `prod/kustomization.yaml`'s `newTag` from `v2.3.9` to `v2.4.1`:

- **Nothing is rebuilt** — no new pipeline executes beyond CI validation of the PR itself (linting the overlay, perhaps a `kustomize build` dry-run diff check).
- **Deployment** — happens via ArgoCD/Flux's normal reconciliation once the PR merges.
- **Audit** — a single diffable commit showing exactly which version moved from which environment to which.

> **Key insight:** this is, structurally, exactly build-once-promote-everywhere applied to the GitOps layer — the artifact (`v2.4.1`) was built once; what moves between environments is a Git-tracked reference to it.

> **Gotcha:** promotion-via-PR is only as trustworthy as the review actually applied to it.
>
> - **Failure** — a promotion PR that's auto-merged without requiring a human (or an automated gate checking the staging deployment's actual health/metrics first) reintroduces exactly the risk "build once, promote everywhere" is supposed to mitigate.
> - **Consequence** — nothing stops a staging version that silently failed its own validation from being promoted to prod anyway, if the promotion mechanism is purely mechanical and not gated on an actual staging-health signal.

---

## Worked Example: Accidental Prod Deployment From an Ambiguous `path`

**Setup**: unlike the overlay layout above, this service is kept as plain rendered manifests in per-environment directories with no `metadata.namespace` set (`directory.recurse` works on plain manifests only and does not run Kustomize). The intended staging `Application`:

```yaml
# INTENDED: match only manifests/payments-service/staging
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: payments-service-staging
spec:
  source:
    repoURL: https://github.com/myorg/gitops-repo.git
    path: manifests/payments-service/staging
    directory:
      recurse: true
```

This particular `Application` is scoped correctly — but the incident actually originated in a *different*, older `Application` still present in the same repo from an earlier migration, whose `path` pointed at `manifests/payments-service` (the parent directory, not a specific environment), with `directory.recurse: true` set:

```yaml
# The actual culprit, a leftover Application nobody noticed still existed
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: payments-service-legacy
spec:
  source:
    repoURL: https://github.com/myorg/gitops-repo.git
    path: manifests/payments-service      # recurses into BOTH staging/ and prod/ subdirectories
    directory:
      recurse: true
  destination:
    namespace: payments
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
```

**What happened:**

```text
manifests/payments-service/          ◄── payments-service-legacy (recurse: true)
├── staging/  ◄── payments-service-staging
└── prod/     ◄── also picked up by legacy ──► applied into namespace "payments"
```

- **Mechanism** — `directory.recurse: true` with a `path` pointing at the parent directory causes ArgoCD to apply *every* plain manifest found recursively under `manifests/payments-service/`, which includes both `staging/` and `prod/`.
- **Result** — this legacy `Application`, still active and still auto-syncing, was applying the **prod manifests** (including, in this case, a prod-scoped Secret reference and a higher replica count config) into the same `payments` namespace that the properly-scoped staging `Application` was also targeting.
- **Why it collided** — the destination namespace was identical across both.

**The trigger:**

1. A routine prod promotion PR (bumping the image tag in `prod/deployment.yaml`, intended only to affect the actual prod cluster/namespace) was picked up by this legacy `Application`.
2. It was applied into what was supposed to be the staging namespace — staging began running the prod image tag and prod-scoped configuration unexpectedly.
3. This confused the staging validation process for an unrelated release the same day: staging tests failed against what looked like a completely different, untested version.

**Diagnosis**:

| Command | Finding |
|---|---|
| `argocd app list` | Two separate `Application` resources both targeting overlapping underlying manifests |
| `argocd app resources payments-service-legacy` | It had applied resources from both the staging and prod paths |
| `git log -- manifests/payments-service/` cross-referenced against `argocd app history` for both Applications | The legacy Application's sync timestamps lined up exactly with the "unexpected" changes appearing in the staging namespace |

**Fix**:

1. **Delete the legacy `Application`** — its continued existence was an artifact of an incomplete earlier repo-structure migration, not an intentional current configuration.
2. **Structural fix** — avoid `directory.recurse: true` pointed at any path that is an ancestor of more than one logically-distinct environment; scope every `Application`'s `path` to the most specific, leaf-level directory it actually needs.
3. **CI check** — a script asserting no two `Application` manifests in the repo have overlapping effective `path` + `destination` combinations, to prevent this specific class of silent overlap from recurring undetected.

**Why this matters** — this incident required no malicious action and no obviously wrong single commit:

- **Latent cause** — a structural ambiguity (`recurse: true` over an ancestor path) that was correct, if dormant, for a long time.
- **Surfacing event** — it caused damage only once a routine, otherwise-correct promotion PR happened to touch a path the stale Application was also watching.

> **Gotcha:** `path`/`destination` scoping correctness in a GitOps repo is itself a thing that needs periodic auditing, not a one-time setup decision that stays safe indefinitely.
