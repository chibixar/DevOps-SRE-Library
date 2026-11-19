# GitOps & Delivery — Cheatsheet

## GitOps Defining Properties

| Property | Meaning |
|---|---|
| Declarative | Desired end-state, not imperative steps |
| Versioned | Git commit history = audit trail, easy rollback |
| Pulled | In-cluster agent pulls, no external push credentials |
| Continuously reconciled | Drift auto-corrected, not just detected once |

---

## Push vs Pull

| | Push (CI/CD) | Pull (GitOps) |
|---|---|---|
| Cluster creds | CI holds them externally | No external system needs them |
| Drift detection | None by default | Continuous |
| CI compromise blast radius | Direct cluster access | Limited to unauthorized Git commit (still gated by review) |

---

## ArgoCD: Sync vs Health Status

| Status pair | Meaning |
|---|---|
| Synced/OutOfSync | Does live state match Git? |
| Healthy/Degraded/Progressing | Is the deployed resource actually working? |

Can be Synced + Degraded simultaneously (applied correctly, but failing).

`selfHeal: true` = auto-revert manual cluster drift. Without it, drift is detected but not corrected automatically.

---

## ArgoCD vs Flux

| | ArgoCD | Flux |
|---|---|---|
| Architecture | Monolithic Application CR | Composable CRDs (GitRepository, Kustomization, etc.) |
| UI | Built-in, full-featured | CLI-first, separate UI product |
| Progressive delivery | Argo Rollouts | Flagger |

---

## Helm vs Kustomize

| | Helm | Kustomize |
|---|---|---|
| Approach | Templating (`{{ }}`) | Overlay/patch on valid YAML |
| Base validity | Not valid YAML alone | Always valid YAML |
| Packaging | Strong (charts, Artifact Hub) | Weak, local composition only |
| Native kubectl | No | Yes (`kubectl apply -k`) |

---

## Secrets in GitOps

| Approach | Mechanism |
|---|---|
| Sealed Secrets | Client-side encrypt with cluster public key; only cluster controller decrypts |
| SOPS | Field-level encryption via KMS/PGP/age |
| External Secrets Operator | Git stores only a reference; controller fetches actual value |

---

## Commands Quick Reference

| Command | Purpose |
|---|---|
| `argocd app diff <app>` | Show drift between Git and live |
| `argocd app rollback <app> <id>` | Rollback to prior synced revision (automated sync must be off) |
| `flux reconcile kustomization <name> --with-source` | Force immediate sync |
| `helm template` | Render without applying |
| `helm diff upgrade` | Preview changes (plugin) |
| `kustomize build overlays/prod/` | Render without applying |

---

## Gotchas (one-liners)

- Synced ≠ Healthy — a resource can apply correctly and still be broken.
- `selfHeal: true` is required for actual auto-drift-correction, not just detection.
- Helm release state lives in a cluster Secret — backup restores without it break `helm upgrade`.
- Sealed Secrets key is cluster-specific — losing it makes all sealed secrets unrecoverable.
- `prune: true` faithfully deletes anything missing from Git — a Git mistake becomes a real deletion.
- Non-idempotent rendered manifests (timestamps, webhook-mutated fields) cause endless sync loops.
- Polling interval delay vs webhook-triggered sync — slow feedback without webhook triggers configured.
