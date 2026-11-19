# Deep Dive: Crossplane and Infrastructure as Data

## The Reframe: Infrastructure as Data vs Infrastructure as Code

**Terraform's model is "Infrastructure as Code"** (see `04-terraform-terragrunt` for Terraform/Terragrunt mechanics in depth):

- **Description** — a declarative configuration language (HCL) describes desired state.
- **Execution** — a separate CLI-driven process (`plan`/`apply`) computes a diff against a state file and executes changes imperatively against cloud provider APIs, run on-demand or from a CI pipeline.
- **Externality** — the state file and the execution are both external to any running system; nothing is continuously reconciling.
- **Drift** — if someone changes a resource out-of-band, Terraform doesn't notice until someone next runs `plan`.

**Crossplane's model is "Infrastructure as Data"** — cloud infrastructure resources (an RDS instance, an S3 bucket, a VPC) are represented as **Kubernetes Custom Resources**:

- **Storage** — ordinary Kubernetes objects, stored in etcd like any Pod or Deployment.
- **Reconciliation** — continuously watched and reconciled by a controller running inside the cluster, using exactly the same reconciliation-loop pattern that drives every native Kubernetes controller (see `06-kubernetes`).
- **No apply step, no external state** — there is no separate "run apply" step and no separate state file outside the cluster's own etcd; the live Kubernetes object *is* the state.
- **Drift** — corrected continuously and automatically, the same way a Deployment controller continuously corrects pod-count drift.

```yaml
apiVersion: rds.aws.upbound.io/v1beta1
kind: Instance
metadata:
  name: payments-db
spec:
  forProvider:
    region: us-east-1
    engine: postgres
    engineVersion: "17.12"
    instanceClass: db.r6g.large
    allocatedStorage: 100
  writeConnectionSecretToRef:
    name: payments-db-conn
    namespace: payments
```

Applying this YAML via `kubectl apply` (or, more typically in a GitOps setup, via ArgoCD/Flux reconciling it from Git):

1. Crossplane's AWS provider controller calls the AWS RDS API to create an actual RDS instance — a real, billed, external cloud resource.
2. The controller continuously watches both the Kubernetes object's spec and the actual RDS instance's live state.
3. Drift is corrected — someone manually resizing the instance via the AWS console gets reverted on the next reconciliation, the same way ArgoCD's `selfHeal` reverts manual `kubectl edit` drift.

**Why this matters** — this is the single most important conceptual difference to articulate precisely:

| Tool | Reconciliation | Analogy |
|---|---|---|
| Terraform | *Episodic* — triggered by a human/pipeline running `apply` | A cron-job-based health check — checks periodically |
| Crossplane | *Continuous* — a controller loop, always running, always comparing desired vs actual | A Kubernetes liveness probe — a standing, always-on guarantee |

---

## Composite Resources (XRs): Building a Platform Abstraction

A raw `Instance` resource (above) still exposes the full provider-specific API surface (every RDS parameter) directly to whoever writes the YAML.

- **Fine for** — a platform team.
- **Too much for** — an application team that just wants "a database" without needing to know or decide every underlying RDS parameter.
- **Crossplane's answer** — the **Composite Resource** (XR) mechanism lets a platform team define a higher-level, custom abstraction that *fans out* into the provider-specific resources underneath.

> **Version:** the XRD and claim below use `apiextensions.crossplane.io/v1`, which Crossplane v2 still serves as a legacy cluster-scoped XR with claims. New `apiextensions.crossplane.io/v2` XRDs are namespaced by default and have no claims: the application team creates the composite resource itself. v2 also removed inline patch-and-transform, so the Composition below is a function pipeline.

```yaml
# CompositeResourceDefinition (XRD): defines the platform-facing abstraction's schema
apiVersion: apiextensions.crossplane.io/v1
kind: CompositeResourceDefinition
metadata:
  name: xdatabases.platform.example.com
spec:
  group: platform.example.com
  names:
    kind: XDatabase
    plural: xdatabases
  claimNames:
    kind: Database
    plural: databases
  versions:
    - name: v1alpha1
      served: true
      referenceable: true
      schema:
        openAPIV3Schema:
          type: object
          properties:
            spec:
              type: object
              properties:
                parameters:
                  type: object
                  properties:
                    storageGB:
                      type: integer
                    tier:
                      type: string
                      enum: [small, medium, large]
```

```yaml
# Composition: the actual fan-out logic — one XDatabase claim becomes
# an RDS Instance plus a Secret plus a security group, as a unit
apiVersion: apiextensions.crossplane.io/v1
kind: Composition
metadata:
  name: xdatabases-aws
spec:
  compositeTypeRef:
    apiVersion: platform.example.com/v1alpha1
    kind: XDatabase
  mode: Pipeline
  pipeline:
    - step: patch-and-transform
      functionRef:
        name: function-patch-and-transform
      input:
        apiVersion: pt.fn.crossplane.io/v1beta1
        kind: Resources
        resources:
          - name: rds-instance
            base:
              apiVersion: rds.aws.upbound.io/v1beta1
              kind: Instance
              spec:
                forProvider:
                  region: us-east-1
                  instanceClass: db.r6g.large
                  engine: postgres
                  engineVersion: "17.12"
            patches:
              - type: FromCompositeFieldPath
                fromFieldPath: spec.parameters.storageGB
                toFieldPath: spec.forProvider.allocatedStorage
          - name: security-group
            base:
              apiVersion: ec2.aws.upbound.io/v1beta1
              kind: SecurityGroup
              # ... security group rules scoped appropriately for a database
```

```yaml
# What an application team actually writes — a Claim, hiding all the above
apiVersion: platform.example.com/v1alpha1
kind: Database
metadata:
  name: payments-db
  namespace: payments
spec:
  parameters:
    storageGB: 100
    tier: large
```

```text
Database claim (app team, a few lines)
        │
        ▼  Composition (platform team)
  ┌─────────────┬────────────────┬──────────────────────────────────────────┐
  RDS Instance   Security group   platform defaults (encryption, backups, tags)
```

An application team commits a short `Database` claim; the platform-team-authored `Composition` expands it into the RDS instance, the security group, and anything else the platform team has decided every database needs (encryption-at-rest settings, a standard backup window, mandatory tags for cost allocation).

None of that is something the application team needs to know about, decide, or risk misconfiguring, because the abstraction's author controls that surface entirely.

**Why this matters** — conceptually the same value proposition as a well-designed Terraform module (hide provider complexity behind a smaller, opinionated interface — see the module-design patterns in `04-terraform-terragrunt`), but implemented as a live, continuously-reconciled Kubernetes API type rather than a code-generation-time module invocation. That means the abstraction itself:

- **Is discoverable** — via `kubectl get databases`.
- **Has native Kubernetes RBAC applicable to it** — who can create a `Database` claim is a standard Kubernetes RBAC rule, not a separate Terraform Cloud/Enterprise permission system.
- **Participates in GitOps** — the same GitOps reconciliation as everything else in the cluster.

---

## How This Overlaps With GitOps: Crossplane Resources Are Just Kubernetes Objects

Because every Crossplane resource — `Instance`, `XDatabase`, `Database` claims — is an ordinary Kubernetes custom resource, ArgoCD and Flux require **zero special integration** to manage them. A `Database` claim committed to a GitOps repo is reconciled by ArgoCD exactly like a Deployment or a ConfigMap, subject to:

- **The same sync-wave ordering.**
- **The same health-check mechanics** — with a custom Lua health check defined for Crossplane's status conditions, following the same pattern covered in the ArgoCD sync-reconciliation deep-dive.
- **The same `selfHeal`/drift-correction behavior.**

```yaml
# ArgoCD Application managing cloud infrastructure claims exactly like any other resource
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: payments-infra
spec:
  project: default
  source:
    repoURL: https://github.com/myorg/gitops-repo.git
    path: infra/payments
  destination:
    server: https://kubernetes.default.svc
    namespace: payments
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
```

**Gotcha — `prune: true` on infrastructure claims is a materially higher-stakes setting than on a typical workload manifest:**

| Pruned object (accidentally removed from Git) | Consequence |
|---|---|
| A Deployment | Recreates a pod in seconds, with no data loss |
| A `Database` claim (a bad merge, an overly broad path deletion) | Triggers Crossplane's own deletion reconciliation, which — unless the underlying `Composition`/provider resource has an explicit deletion policy set to retain the actual cloud resource — can genuinely delete the live RDS instance and its data |

- **Context** — this is the GitOps pruning-accident failure mode described generally in `gitops-delivery.md`'s Common Production Failure Patterns, but with cloud-infrastructure-claim stakes rather than workload-manifest stakes.
- **Safeguard** — Crossplane's `deletionPolicy: Orphan` (leave the actual cloud resource intact, only remove Crossplane's own tracking object; on v2 namespaced managed resources, leave `Delete` out of `managementPolicies` instead) is the standard safeguard for exactly this scenario, analogous to Terraform's `prevent_destroy` lifecycle guard.

---

## Worked Example: Provisioning an RDS Instance, Terraform-in-Pipeline vs Crossplane Claim

**Path A — Terraform in a CI pipeline** (the conventional IaC model):

```hcl
resource "aws_db_instance" "payments" {
  identifier        = "payments-db"
  engine            = "postgres"
  engine_version    = "17.12"
  instance_class    = "db.r6g.large"
  allocated_storage = 100
}
```

1. An engineer opens a PR changing `allocated_storage` from 100 to 200.
2. CI runs `terraform plan` (showing the diff, a modify-in-place storage increase), posts the plan as a PR comment for review.
3. A reviewer approves; merge triggers `terraform apply` (via the pipeline's manual gate per this library's general policy on apply steps) against the state file.
4. Terraform calls the RDS `ModifyDBInstance` API, state file is updated to reflect the new value. Nothing watches for drift again until the next `plan` run (scheduled or on the next PR).

**Path B — Crossplane Composite Resource Claim via the GitOps repo**:

1. An engineer opens a PR changing the `Database` claim's `spec.parameters.storageGB` from 100 to 200, in the same GitOps repo already managing application deployments.
2. CI runs a `kubectl diff`-equivalent or an ArgoCD `app diff` dry-run (depending on pipeline setup) showing the same underlying change, for the same review step.
3. A reviewer approves; merge triggers ArgoCD's normal sync — the `Database` claim's updated spec flows through the `Composition` to the underlying `Instance` resource, and Crossplane's AWS provider controller calls the same underlying RDS `ModifyDBInstance` API.
4. Unlike Path A, Crossplane's controller **continues watching** this resource indefinitely afterward — if someone manually changes the instance's storage via the AWS console next week, Crossplane detects and reverts the drift on its next reconciliation (seconds to minutes later, depending on controller configuration), with no human needing to run anything.

**The actual difference, stated precisely** — both paths reach the identical end state via the identical underlying cloud API call, and both go through an equivalent human-reviewed PR gate. The difference is entirely in what happens *after* the change applies:

| | Terraform | Crossplane |
|---|---|---|
| What the state is | A point-in-time record, correct until the next plan/apply cycle notices drift | A continuously-enforced desired state |
| Drift correction | Requires a separate pipeline run to rediscover | An always-on property |

**The trade-off is operational:**

- **Extra infrastructure** — Crossplane requires running and maintaining provider controllers inside (or alongside) the cluster, with their own failure modes.
- **Provider maturity** — the ecosystem of provider coverage/maturity is generally less complete than Terraform's provider ecosystem for less-common cloud services.
- **Decision** — "which resources Crossplane can manage well today" is itself a practical constraint worth checking before committing to it as a full Terraform replacement, versus adopting it selectively for resources that benefit most from continuous reconciliation and tight GitOps integration.
