# GitOps & Delivery

## Table of Contents
- [What GitOps Actually Means](#what-gitops-actually-means)
- [Push vs Pull Deployment Models](#push-vs-pull-deployment-models)
- [ArgoCD Core Concepts](#argocd-core-concepts)
- [Flux Core Concepts](#flux-core-concepts)
- [ArgoCD vs Flux](#argocd-vs-flux)
- [Helm Fundamentals](#helm-fundamentals)
- [Kustomize](#kustomize)
- [Helm vs Kustomize](#helm-vs-kustomize)
- [Progressive Delivery Integration](#progressive-delivery-integration)
- [Secrets in GitOps](#secrets-in-gitops)
- [Multi-Cluster & Multi-Tenancy Patterns](#multi-cluster--multi-tenancy-patterns)
- [Common Production Failure Patterns](#common-production-failure-patterns)

---

## What GitOps Actually Means

GitOps is an operating model where a Git repository is the single source of truth for a system's declarative desired state, and an automated agent (not a human, not a CI pipeline in the traditional push sense) continuously reconciles the live system toward whatever is declared in Git.

> **Key insight:** this is a direct application of the same reconciliation-loop pattern underlying Kubernetes controllers (see `06-kubernetes`), applied at the level of "what should be deployed" rather than "what should a single resource's spec be."

The defining properties, beyond just "storing YAML in Git":
- **Declarative**: the repository describes desired end-state, not a sequence of imperative deployment steps.
- **Versioned and immutable**: every change to desired state is a Git commit — full audit history, trivial rollback (revert the commit), and the ability to diff any two points in time.
- **Pulled, not pushed**: an in-cluster agent pulls and applies changes, rather than an external CI system pushing credentials and changes into the cluster (see Push vs Pull below — this is the most interview-relevant distinction).
- **Continuously reconciled**: the agent doesn't just apply once on change — it continuously verifies the live state still matches Git and corrects drift automatically, the same self-healing property native Kubernetes controllers provide for individual resources, now extended to "the entire set of resources this application should have."

---

## Push vs Pull Deployment Models

| | Push (traditional CI/CD) | Pull (GitOps) |
|---|---|---|
| Deployment trigger | CI pipeline runs `kubectl apply`/`helm upgrade` directly against the cluster | An in-cluster agent detects a Git change and applies it itself |
| Cluster credentials | CI system holds cluster-admin-capable credentials, often external to the cluster | No external system needs cluster credentials; the in-cluster agent already has (scoped) access |
| Drift detection | None by default — a manual `kubectl edit` persists until the next deploy | Continuous — the agent detects and can auto-correct drift from the declared state |
| Blast radius of CI compromise | High — compromised CI credentials can directly modify any cluster they're scoped to | Lower — compromising CI only lets an attacker modify the Git repo, which still goes through the agent's own reconciliation (and, ideally, Git branch protection/review) rather than directly executing against the cluster |
| Multi-cluster fan-out | CI pipeline must be configured with credentials/logic for every target cluster | Each cluster runs its own agent pulling from the (shared or per-cluster) Git source — adding a cluster doesn't require touching CI pipeline configuration |

**Why the security argument matters specifically:**

- **Push model** — CI/CD systems (often SaaS-hosted, with broad network reach and historically a common target for supply-chain attacks) need standing, cluster-admin-capable credentials to every environment they deploy to. A compromised CI pipeline is a direct path to compromising production.
- **Pull model** — the CI pipeline's role is reduced to building artifacts and committing a Git change (e.g. updating an image tag in a manifest); it never holds cluster credentials at all.
- **Worst case under pull** — even a fully compromised CI system can at most cause an *unauthorized but auditable* Git commit, which (with proper branch protection requiring review) still requires bypassing a human-reviewed merge gate to actually reach the cluster.

---

## ArgoCD Core Concepts

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: web-app
  namespace: argocd
spec:
  project: default
  source:
    repoURL: https://github.com/myorg/k8s-manifests.git
    targetRevision: main
    path: apps/web
  destination:
    server: https://kubernetes.default.svc
    namespace: web
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
    syncOptions:
      - CreateNamespace=true
```

An `Application` is ArgoCD's core custom resource — it declares a source (a Git repo + path + revision, or a Helm chart repo) and a destination (which cluster and namespace), and ArgoCD's controller continuously compares the rendered manifests from the source against the live state at the destination.

```bash
argocd app get web-app                      # sync status, health status, resource tree
argocd app sync web-app                     # manually trigger a sync
argocd app diff web-app                     # show drift between Git and live state
argocd app history web-app                  # deployment history, tied to Git commits
argocd app rollback web-app <history-id>    # rollback to a synced revision; rejected while automated sync is enabled
```

**Sync status vs Health status — the critical distinction:**

| Dimension | Values | Question it answers |
|---|---|---|
| Sync status | `Synced`/`OutOfSync` | Does the live state match Git? |
| Health status | `Healthy`/`Degraded`/`Progressing` | Are the deployed resources actually functioning correctly (a Deployment's rollout succeeding, a pod passing readiness checks)? |

> **Gotcha:** an application can be `Synced` but `Degraded` — the manifests were applied exactly as declared, but the resulting pods are crashing. This is frequently tested in interviews because it's easy to conflate "deployment succeeded" (Synced) with "the application is actually working" (Healthy); ArgoCD deliberately tracks them as two independent dimensions.

`selfHeal: true` is what makes drift correction automatic rather than merely detected — without it, ArgoCD shows `OutOfSync` on manual cluster changes but waits for a human or scheduled sync to correct it; with it, manual `kubectl edit` changes are reverted automatically on the next reconciliation pass (typically within seconds), enforcing Git as the actual, continuously-true source of state, not just a historical record.

---

## Flux Core Concepts

Flux (specifically Flux v2/Flux CD, built on a set of composable controllers under the GitOps Toolkit) takes a more modular, Kubernetes-native CRD-per-concern approach compared to ArgoCD's more monolithic `Application` resource:

```yaml
apiVersion: source.toolkit.fluxcd.io/v1
kind: GitRepository
metadata:
  name: web-app-source
spec:
  interval: 1m
  url: https://github.com/myorg/k8s-manifests.git
  ref:
    branch: main
---
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
metadata:
  name: web-app
spec:
  interval: 5m
  sourceRef:
    kind: GitRepository
    name: web-app-source
  path: ./apps/web
  prune: true
```

A `GitRepository` resource defines the source (polled on `interval`); a `Kustomization` resource (Flux's, not to be confused with the standalone Kustomize tool, though it uses it internally) defines what to apply from that source and how often to reconcile. This separation of "where does the source come from" from "what do we do with it" is Flux's core architectural difference from ArgoCD's combined `Application` object.

```bash
flux get sources git
flux get kustomizations
flux reconcile kustomization web-app --with-source   # force an immediate sync, bypassing the polling interval
```

---

## ArgoCD vs Flux

| | ArgoCD | Flux |
|---|---|---|
| Architecture | More monolithic (`Application` CR bundles source+destination+sync policy) | Modular, composable CRDs (GitRepository, Kustomization, HelmRelease, etc.) |
| UI | Full-featured web UI built-in | CLI-first, UIs are separate projects (e.g. Capacitor, the Headlamp plugin, Flux Operator), less central to the core experience |
| Multi-tenancy | AppProjects provide tenant isolation within ArgoCD itself | Relies more on standard Kubernetes RBAC/namespace isolation across Flux's CRDs |
| Progressive delivery integration | Argo Rollouts (same project family) | Flagger (separate but commonly paired project) |
| Typical adoption driver | Teams wanting a strong visual interface and a more opinionated, batteries-included experience | Teams wanting tighter, more minimal/composable integration with existing Kubernetes-native tooling and GitOps Toolkit primitives |

**Gotcha:** both tools solve the same core problem and are frequently compared feature-by-feature in interviews, but the *architectural* difference (monolithic Application vs composable CRDs) is more interview-relevant than UI preferences. Being able to articulate *why* demonstrates deeper understanding than a feature checklist comparison:

- **Flux's modularity** — easier to compose with other GitOps Toolkit pieces, cleaner separation of concerns for complex multi-source setups.
- **ArgoCD's cohesion** — single pane of glass, less assembly required.

---

## Helm Fundamentals

Helm is Kubernetes' package manager — a "chart" bundles templated manifests, default values, and metadata into a versioned, distributable, parameterizable unit.

```
mychart/
├── Chart.yaml           # metadata: name, version, dependencies
├── values.yaml           # default configuration values
├── templates/
│   ├── deployment.yaml
│   ├── service.yaml
│   └── _helpers.tpl      # reusable template snippets
└── charts/                # vendored sub-chart dependencies
```

```yaml
# templates/deployment.yaml (templated)
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .Release.Name }}-web
spec:
  replicas: {{ .Values.replicaCount }}
  template:
    spec:
      containers:
        - name: web
          image: "{{ .Values.image.repository }}:{{ .Values.image.tag }}"
```

```bash
helm install myrelease ./mychart -f values-prod.yaml
helm upgrade myrelease ./mychart --set image.tag=v2.0.0
helm rollback myrelease 3                          # rollback to revision 3
helm template ./mychart -f values-prod.yaml          # render manifests locally without applying, for review
helm diff upgrade myrelease ./mychart -f values-prod.yaml   # (plugin) preview changes before upgrading
```

**Gotcha:** Helm tracks release state (a record of what was deployed, for rollback purposes) as a Secret (or ConfigMap, configurable) stored in the cluster itself.

- **Failure** — a cluster or namespace restored from backup without this release-tracking data present can leave Helm believing no release exists even though the actual resources are present.
- **Symptom** — a subsequent `helm install` fails with "already exists" errors for resources Helm no longer has any record of owning.

---

## Kustomize

Kustomize takes the opposite approach from Helm's templating: rather than parameterizing a template with variables, it applies structural, patch-based overlays to plain, valid Kubernetes YAML — no templating language, no `{{ }}` syntax, just YAML patches layered on top of a shared base.

```
base/
├── deployment.yaml
├── service.yaml
└── kustomization.yaml
overlays/
├── staging/
│   ├── kustomization.yaml    # references ../../base, patches replica count
│   └── patch-replicas.yaml
└── prod/
    ├── kustomization.yaml
    └── patch-replicas.yaml
```

```yaml
# overlays/prod/kustomization.yaml
resources:
  - ../../base
patches:
  - path: patch-replicas.yaml
    target:
      kind: Deployment
      name: web
images:
  - name: myapp
    newTag: v2.0.0
```

```bash
kubectl apply -k overlays/prod/            # kubectl has native Kustomize support, no separate tool required
kustomize build overlays/prod/              # render without applying, for review
```

---

## Helm vs Kustomize

| | Helm | Kustomize |
|---|---|---|
| Approach | Templating (variables substituted into templates) | Overlay/patching (structural modification of plain YAML) |
| Base files | Templates, not valid YAML on their own (contain `{{ }}` syntax) | Base is always valid, plain Kubernetes YAML |
| Packaging/distribution | Strong (versioned charts, a package registry ecosystem — Artifact Hub) | Weaker — no standard package/distribution mechanism, more of a local composition tool |
| Logic capability | Can express conditionals, loops, functions within templates (powerful but can become hard to read) | Limited to patches/overlays — less "programming," more "structural diffing" |
| Native kubectl support | No (requires the `helm` binary) | Yes (`kubectl apply -k`) |

**Gotcha:** the two are not mutually exclusive. A common hybrid pattern:

1. **Helm for packaging/distribution** — a reusable chart, e.g. a vendor-provided chart for a database or an internal platform team's standardized service chart.
2. **Kustomize on the *rendered* Helm output** — environment-specific patches applied on top (`helm template web ./mychart > base/rendered.yaml`, then `kustomize build overlays/prod/`; `kustomize build` takes a directory or URL, not stdin).
3. **Result** — Helm's packaging strength combined with Kustomize's templating-free structural patching for final environment customization.

This hybrid approach adds its own complexity and isn't universally recommended as a default.

---

## Progressive Delivery Integration

Both ArgoCD (via Argo Rollouts) and Flux (via Flagger) integrate canary/blue-green progressive delivery (see `07-ci-cd` deep-dive for the mechanics) directly into the GitOps reconciliation model.

- **How** — the progressive delivery controller becomes another resource reconciled by the GitOps agent.
- **Effect** — canary analysis/promotion steps happen as part of the same continuously-reconciled system rather than as a separate, bolted-on pipeline stage.

```yaml
# Argo Rollouts Rollout resource, managed by ArgoCD like any other resource
apiVersion: argoproj.io/v1alpha1
kind: Rollout
metadata:
  name: web
spec:
  strategy:
    canary:
      steps:
        - setWeight: 20
        - pause: {}
```

**Why this integration matters:**

| Model | Who drives canary progression |
|---|---|
| Push-based CI/CD pipeline | The pipeline itself must track and drive canary progression as a stateful, multi-step process — often awkwardly, via pipeline retries/polling |
| GitOps | The Rollout resource's state is just another piece of cluster state the GitOps agent observes; the progressive delivery controller (optionally) independently drives it forward based on live metrics |

> **Key insight:** GitOps cleanly separates "what should the canary process look like" (declared in Git) from "is the canary currently progressing correctly" (driven by the in-cluster controller watching live metrics) — consistent with GitOps' overall separation of desired state (Git) from live reconciliation (in-cluster agents).

---

## Secrets in GitOps

Storing plaintext secrets in Git is a non-starter (full history retention means even a later-deleted secret remains recoverable from Git history indefinitely) — GitOps-compatible secret management requires encrypting secrets before committing, or storing only a *reference* to a secret kept in an external system.

| Approach | Mechanism |
|---|---|
| Sealed Secrets | Encrypts a Secret client-side using a cluster-specific public key; only the in-cluster controller holding the private key can decrypt it — the encrypted form is safe to commit |
| SOPS | Encrypts specific fields within a YAML/JSON file using KMS/PGP/age-backed keys; decrypted at apply time by a Flux/ArgoCD integration or a CI step |
| External Secrets Operator | Commits only a *reference* (e.g. an AWS Secrets Manager ARN) to Git; an in-cluster controller fetches the actual secret value from the external system and materializes it as a native Kubernetes Secret |

```yaml
# Sealed Secret — safe to commit, only decryptable by the target cluster's controller
apiVersion: bitnami.com/v1alpha1
kind: SealedSecret
metadata:
  name: db-credentials
spec:
  encryptedData:
    password: AgBy3i4OJSWK+PiTySYZZA9rO43cGDEq...
```

```yaml
# External Secrets Operator — references, doesn't store, the actual secret
apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata:
  name: db-credentials
spec:
  secretStoreRef:
    name: aws-secrets-manager
    kind: ClusterSecretStore
  target:
    name: db-credentials
  data:
    - secretKey: password
      remoteRef:
        key: prod/db/password
```

**Gotcha:** Sealed Secrets' encryption key is cluster-specific by default — a Sealed Secret encrypted for one cluster cannot be decrypted by a different cluster's controller (even an identically-configured one) unless the private key is explicitly shared/backed up and restored.

| Side | Consequence |
|---|---|
| Security feature | Compromising one cluster's key doesn't expose other clusters' secrets |
| Operational hazard | Losing the controller's private key without a backup makes every previously-sealed secret permanently undecryptable — every secret must be re-sealed from the original plaintext |
| Principle tension | That plaintext must therefore be retained somewhere outside Git as the actual source of truth, somewhat undermining the "Git is the single source of truth" GitOps principle for this specific category of data |

---

## Multi-Cluster & Multi-Tenancy Patterns

```
Git repo structure for multi-cluster, "app of apps" pattern:
clusters/
├── cluster-prod-us-east-1/
│   └── apps/              # Argo CD Applications or Flux Kustomizations targeting this cluster
├── cluster-prod-eu-west-1/
│   └── apps/
└── cluster-staging/
    └── apps/
```

The **"app of apps" pattern** (ArgoCD terminology, conceptually mirrored by Flux's Kustomization-of-Kustomizations) uses a root Application that itself manages a set of child Applications.

- **Fan-out** — a single Git commit (adding a new child Application manifest, or modifying the root) fans out changes across many applications/clusters consistently.
- **Single entry point** — onboarding a new cluster or application doesn't need separate configuration of the GitOps tool's control plane for each one.

**AppProject (ArgoCD) / RBAC-based tenancy (Flux)** — multi-tenant clusters (shared by multiple teams) need isolation preventing one team's Application definitions from being able to target another team's namespaces or use cluster-wide resource types they shouldn't.

| Tool | Isolation mechanism |
|---|---|
| ArgoCD | The `AppProject` resource explicitly scopes which repos, destinations, and resource kinds an Application within that project may use |
| Flux | Primarily standard Kubernetes RBAC — scoping which service accounts can manage which Kustomization/HelmRelease resources in which namespaces |

---

## Common Production Failure Patterns

- **Sync loops from non-idempotent manifests**: a resource whose rendered manifest isn't perfectly stable across renders causes a continuous sync/diff loop.
  - **Causes** — e.g. a Helm chart injecting a timestamp, or a field some admission webhook mutates after apply, which GitOps then sees as "drift" and reapplies, triggering the same mutation again.
  - **Symptom** — the GitOps agent perpetually shows `OutOfSync` and reapplies, visible as unexpected churn and noisy sync events without an actual meaningful change ever stabilizing.
- **Pruning accidents**: `prune: true` (ArgoCD) / equivalent in Flux removes live resources no longer present in Git.
  - **Trigger** — a mistake in Git (a manifest accidentally deleted, or a path misconfigured to point at an incomplete subset of intended resources).
  - **Effect** — the GitOps agent faithfully and correctly deletes resources that were actually still needed, exactly as instructed by the (mistaken) Git state.
  - **Lesson** — a sharp reminder that GitOps' guarantees are only as good as the correctness of what's actually committed.
- **Secret key loss**: see the Sealed Secrets gotcha above — an unrecoverable controller private key loss cascades into needing to regenerate every secret from original plaintext sources.
- **Reconciliation interval vs urgency mismatch**: a long polling interval (Flux's `interval:`, or ArgoCD's default polling behavior absent webhook-triggered syncs) means a Git change isn't picked up for however long that interval is — teams needing faster feedback loops typically configure webhook-triggered immediate reconciliation (Git provider calls the GitOps tool's webhook endpoint on push) rather than relying solely on polling.
- **Helm release state corruption**: see the Helm gotcha above — restoring a cluster from backup without correspondingly restoring Helm's own release-tracking Secrets leaves Helm's bookkeeping out of sync with reality.

> **Gotcha:** most of these failures are the GitOps agent doing exactly what it was told — the defect sits in what was committed (or in state kept outside Git), not in the reconciler.
