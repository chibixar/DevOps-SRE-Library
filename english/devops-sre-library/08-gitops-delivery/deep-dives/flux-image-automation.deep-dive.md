# Deep Dive: Flux Image Automation

## What This Actually Automates, and Why It's a Different Risk Category

`gitops-delivery.md` establishes Flux's composable CRD model (`GitRepository`, `Kustomization`) for pulling and applying manifests from Git. Flux's **Image Automation Controllers** are a separate, optional set of CRDs that sit one layer earlier:

1. Rather than a human or a CI pipeline committing an image-tag bump to Git, Flux itself scans a container registry.
2. It decides which new tag qualifies per a declared policy.
3. It **commits that tag bump back into the Git repository autonomously** — no human, no CI run, no pull request by default.

This is a materially different trust model from everything else in a standard GitOps setup:

- **Standard assumption** — every other GitOps mechanic (ArgoCD/Flux reconciling a cluster toward Git) assumes Git changes originate from a reviewed, human-initiated process.
- **What Image Automation changes** — it inserts an autonomous *writer* to Git into that chain.
- **Condition** — the "Git is the reviewed source of truth" assumption only holds if the policy governing what Flux is allowed to autonomously commit is itself tightly scoped.

> **Gotcha:** otherwise, you've built an automated pipeline that deploys new code to production with a human review step that silently doesn't exist — while still looking, superficially, like a normal GitOps repo with normal-looking commits.

---

## The Three Controllers and How They Chain

```yaml
# 1. ImageRepository: scans a registry for available tags
apiVersion: image.toolkit.fluxcd.io/v1
kind: ImageRepository
metadata:
  name: payments-service
spec:
  image: myregistry.example.com/payments-service
  interval: 5m
---
# 2. ImagePolicy: selects which tag, from those scanned, is "the one to use"
apiVersion: image.toolkit.fluxcd.io/v1
kind: ImagePolicy
metadata:
  name: payments-service
spec:
  imageRepositoryRef:
    name: payments-service
  policy:
    semver:
      range: '>=2.0.0 <3.0.0'    # only consider 2.x versions, never auto-jump to 3.x
---
# 3. ImageUpdateAutomation: commits the selected tag back into Git
apiVersion: image.toolkit.fluxcd.io/v1
kind: ImageUpdateAutomation
metadata:
  name: payments-service
spec:
  interval: 5m
  sourceRef:
    kind: GitRepository
    name: gitops-repo
  git:
    checkout:
      ref:
        branch: main
    commit:
      author:
        email: flux@example.com
        name: fluxcdbot
      messageTemplate: 'Automated image update: {{range .Changed.Changes}}{{println .NewValue}}{{end}}'
    push:
      branch: main              # pushes directly to main — no PR, no review gate, by default
  update:
    path: ./manifests/payments-service
    strategy: Setters
```

```yaml
# In the actual manifest, a marker comment tells the ImageUpdateAutomation
# controller which field to rewrite and against which ImagePolicy
image: myregistry.example.com/payments-service:2.3.1 # {"$imagepolicy": "flux-system:payments-service"}
```

**The chain:**

```text
registry ──scan every 5m──► ImageRepository (records every available tag)
                                   │
                                   ▼
                            ImagePolicy (semver >=2.0.0 <3.0.0 → highest match)
                                   │
                                   ▼
                     ImageUpdateAutomation (rewrites marked line, pushes to main)
                                   │
                                   ▼
                     Kustomization reconciliation ──► deployed
```

1. **`ImageRepository`** polls the registry every 5 minutes and records every available tag.
2. **`ImagePolicy`** evaluates the policy (here, semver range `>=2.0.0 <3.0.0`) against that tag list and determines the current "selected" tag (the highest matching semver by default).
3. **`ImageUpdateAutomation`** rewrites the marked line in the target manifest to that selected tag and **pushes a commit directly to the `main` branch** on its own `interval`.
4. **Flux's normal `Kustomization` reconciliation** (already watching that branch) picks up the change exactly as if a human had committed it, and deploys it.

---

## The Specific Risk: Autonomous Deployment Without Human Review

**Why this matters, stated precisely:**

- **Trigger** — with the configuration above, publishing `payments-service:2.4.0` to the registry is sufficient, on its own, to cause that version to reach production.
- **Latency** — within one `ImageRepository` scan interval plus one `ImageUpdateAutomation` interval (worst case here, roughly 10 minutes).
- **Human involvement** — zero between "image pushed to registry" and "image running in prod."
- **Effect** — collapses the review gate that most organizations assume exists somewhere in their deployment pipeline (a PR approval, a manual promotion click) into something that, for this specific class of change, simply does not exist unless explicitly configured to.

This is not a bug in Flux — it's the documented, intended behavior, aimed at a legitimate use case: fully automated patch-level deployment for services where that's an acceptable risk trade-off (e.g. low-risk internal tooling, or organizations with very high confidence in their own CI-driven image-publishing gate upstream of the registry).

> **Key insight:** the risk only materializes when this mechanism is applied to a service where an unreviewed autonomous deploy is *not* an acceptable risk trade-off, without anyone having made that decision explicitly.

---

## Worked Example: Restricting Auto-Deploy to Patch Bumps, Requiring Review for Minor/Major

The fix is not to abandon Image Automation — it's to combine policy scoping (what `ImagePolicy` is allowed to select) with a PR-based push strategy (instead of pushing directly to `main`) for anything beyond the auto-approved risk tier.

**Step 1 — scope the `ImagePolicy` to patch-only auto-selection**:

```yaml
apiVersion: image.toolkit.fluxcd.io/v1
kind: ImagePolicy
metadata:
  name: payments-service-patch
spec:
  imageRepositoryRef:
    name: payments-service
  policy:
    semver:
      range: '>=2.3.0 <2.4.0'   # pinned to the current minor version's patch range only
                                 # e.g. 2.3.1, 2.3.2, 2.3.3 all auto-qualify; 2.4.0 does not
```

With the range pinned to `<2.4.0`:

| New release | `ImageRepository` | `ImagePolicy` | `ImageUpdateAutomation` |
|---|---|---|---|
| `2.3.2` patch | Sees it | Auto-qualifies | Flows through to the autonomous commit path |
| `2.4.0` minor | Visible to the scan | Never selected by this policy at all | Never touches the manifest for it |

The minor-version range itself must be bumped manually (updating `range: '>=2.3.0 <2.4.0'` to `'>=2.4.0 <2.5.0'`) as its own separate, human-authored, reviewed PR — which is precisely the review gate being preserved for minor/major changes.

**Step 2 — route the autonomous patch commits through a PR instead of pushing directly to `main`**, for an additional layer of review even on the auto-selected patch tier:

```yaml
apiVersion: image.toolkit.fluxcd.io/v1
kind: ImageUpdateAutomation
metadata:
  name: payments-service
spec:
  interval: 5m
  sourceRef:
    kind: GitRepository
    name: gitops-repo
  git:
    checkout:
      ref:
        branch: main
    commit:
      author:
        email: flux@example.com
        name: fluxcdbot
    push:
      branch: flux-image-updates   # push to a side branch, not main directly
  update:
    path: ./manifests/payments-service
    strategy: Setters
```

Flux pushes to `flux-image-updates`, not `main`:

- **PR creation** — a separate, lightweight CI job (or a scheduled `gh pr create`/GitLab API call) opens a PR from `flux-image-updates` into `main` if one doesn't already exist.
- **Checkpoint** — gives a human a final, auditable checkpoint (even if, in practice, it's rubber-stamped quickly for the patch tier) before the change actually reaches the branch that drives deployment.
- **Net effect** — converts Flux's default "autonomous push" behavior into "autonomous proposal, human merge," without losing the automation's core value (no one has to manually notice and bump the patch version themselves).

**Resulting behavior, worked through concretely**:

- Registry receives `payments-service:2.3.5` (a patch release) → `ImagePolicy` (range `<2.4.0`) selects it → `ImageUpdateAutomation` commits to `flux-image-updates` → a PR opens automatically → a human (or an automated staging-health check gating auto-merge) approves within minutes → merges to `main` → Flux's `Kustomization` reconciliation deploys it. End-to-end, largely automated, but with an explicit, visible approval point.
- Registry receives `payments-service:2.4.0` (a minor release) → `ImageRepository` sees it, but `ImagePolicy`'s range excludes it entirely → nothing happens automatically.
  - A human must deliberately open a PR updating the `ImagePolicy`'s range *and* separately bump the manifest's tag (or widen the range and let the patch-tier automation pick it up on the next scan).
  - An explicit, deliberate action is required, not a passive approval of something already in motion.

---

## Gotcha: Semver Range Staleness Is a Silent Operational Trap

A pinned range like `>=2.3.0 <2.4.0` requires someone to remember to bump it forward every time a minor version is intentionally adopted.

- **Failure** — if that update is forgotten, the service silently stops receiving *any* further patch automation once `2.3.x` is no longer actively maintained upstream (every subsequent genuine bugfix release lands in `2.4.x`, which the stale range excludes).
- **Discovery** — the team only discovers this when a known CVE's patch release never shows up as auto-deployed, well after the fact.

| Mitigation | How |
|---|---|
| Lifecycle ownership | Treat the `ImagePolicy` range itself like a dependency version in a lockfile — not a configure-once-and-forget setting |
| Alerting | Alert on `ImageRepository`'s scan results showing available tags outside the current `ImagePolicy` range for an extended period, as a signal the range needs deliberate review |
