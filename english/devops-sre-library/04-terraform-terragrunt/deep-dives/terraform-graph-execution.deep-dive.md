# Deep Dive: Terraform Graph Execution

## Building the Dependency Graph

Terraform parses all `.tf` files in a module into an abstract syntax representation, then constructs a directed acyclic graph (DAG):

- **Nodes** — each resource, data source, module call, variable, output, or provider configuration.
- **Implicit edges** — primarily derived from attribute references (`aws_vpc.main.id` used inside `aws_subnet.public` creates an edge from the VPC to the subnet).
- **Explicit edges** — via `depends_on`.

```bash
terraform graph                        # outputs DOT format
terraform graph | dot -Tsvg > graph.svg  # requires graphviz installed
terraform graph -type=plan              # the plan-specific graph (includes planned create/destroy ordering)
```

The graph has distinct node types beyond resources:

| Node type | Ordering rule |
|---|---|
| `provider` | Must be configured before any resource using it |
| `var` / `local` | Must be evaluated before anything referencing them |
| `output` | Evaluated after all referenced resources |
| `module` boundary | A module call is itself a graph node whose internal graph is a subgraph, connected to the parent graph via the module's input variables and output values |

---

## Walking the Graph: Parallelism and Ordering

Terraform's graph walk uses a worker-pool model (default parallelism of 10, configurable via `-parallelism=n`) — nodes with no unresolved dependencies are eligible to execute concurrently, and as each node completes, any dependent nodes whose dependencies are now all satisfied become eligible.

```
     A (VPC)
    / \
   B   C (two subnets, independent of each other)
    \ /
     D (route table associating both subnets)
```

- **Parallel branches** — B and C have no dependency on each other and are processed in parallel once A completes.
- **Join** — D must wait for both B and C to finish before it can proceed.
- **Speed** — this is why plans/applies with many independent resources complete faster than their naive sequential sum would suggest.
- **Bottleneck** — a single slow-to-provision resource (e.g. an RDS instance taking 15 minutes to become available) can dominate the apply's critical path even if dozens of other unrelated resources complete in seconds.

> **Key insight:** the graph's critical path, not the total resource count, determines wall-clock apply time.

**Destroy ordering is the reverse of create ordering**: when destroying infrastructure, Terraform walks the same dependency graph but in reverse topological order — a VPC's subnets must be destroyed before the VPC itself (since the VPC is a dependency *of* the subnet during creation, but during destruction, dependents must go first, or the provider API would reject deleting a VPC that still has subnets attached to it).

---

## The `plan` Graph vs the `apply` Graph

| | `plan` graph | `apply` graph |
|---|---|---|
| Contents | All resources that *might* need action, computed from a diff of desired vs refreshed-actual state | Derived from the saved plan — only the specific create/update/destroy operations the plan determined are necessary |
| Ordering | Dependency order | Dependency order appropriate to those specific operations |

- **Forced replacement in the apply graph** — includes both a destroy node and a create node for that resource, correctly ordered relative to dependents based on the resource's `create_before_destroy` lifecycle setting.

```hcl
resource "aws_launch_template" "app" {
  lifecycle {
    create_before_destroy = true
  }
  # ...
}
```

`create_before_destroy` changes the graph ordering for a forced-replacement: the new resource is created *before* the old one is destroyed (rather than the default destroy-then-create), critical for resources where a brief absence would cause an outage (e.g. a launch template referenced by an ASG, or any resource that must always have at least one valid instance available to dependents during the transition).

---

## Why Circular Dependencies Fail Fast

Terraform validates the graph is acyclic before attempting any execution — a circular reference (resource A's attribute depends on resource B's attribute, which depends back on A's) is detected at graph-construction time and fails immediately with a clear "cycle" error, rather than attempting execution and deadlocking.

This is a deliberate design choice contrasted with some imperative tools where circular logic might only manifest as a runtime hang or an infinite loop.

The most common real-world source of accidental cycles is cross-referencing two resources' attributes in both directions through indirect means:

- **Typical case** — `terraform_remote_state` data sources across two configurations that each read the other's outputs.
- **Detection gap** — raw Terraform cannot detect cycles that span separate state files/configurations the way it detects cycles within a single configuration's graph.

| Cycle scope | How it surfaces |
|---|---|
| Within one configuration | Graph-validation-time "cycle" error |
| Across state files/configurations | Runtime failure (an output referenced before it exists) — considerably harder to diagnose |

---

## `-target` and Partial Graph Execution

```bash
terraform apply -target=aws_instance.web
```

`-target` restricts the graph walk to the specified resource and its dependencies (not its dependents).

- **Useful for** — recovering from a partially-failed apply, or iterating quickly on one resource during development.
- **Why discouraged for routine use** — it can leave the overall configuration inconsistent with what a full `plan` would produce: resources that depend on the targeted resource, but weren't targeted themselves, are left unevaluated and potentially out of sync.
- **HashiCorp's guidance** — a break-glass tool for exceptional circumstances (recovering from a broken apply), not a routine workflow optimization.

> **Key insight:** regular `-target` use suggests the configuration should be split into smaller, independently-applicable units instead (the same principle motivating state-splitting, see the state-internals deep-dive).

---

## Provider Graph Nodes and Multi-Provider Ordering

Provider configuration blocks are graph nodes too — resources using a given provider configuration have an implicit edge from that provider's configuration node. This matters for provider configurations whose arguments themselves depend on resources:

```hcl
resource "aws_eks_cluster" "main" {
  # ...
}

data "aws_eks_cluster_auth" "main" {
  name = aws_eks_cluster.main.name
}

provider "kubernetes" {
  host                   = aws_eks_cluster.main.endpoint
  cluster_ca_certificate = base64decode(aws_eks_cluster.main.certificate_authority[0].data)
  token                  = data.aws_eks_cluster_auth.main.token
}

resource "kubernetes_namespace" "app" {
  metadata { name = "app" }
}
```

**How the graph sequences it**:

```
aws_eks_cluster.main ──▶ data.aws_eks_cluster_auth.main ──▶ provider "kubernetes" ──▶ kubernetes_namespace.app
```

- The `kubernetes` provider's configuration depends on the `aws_eks_cluster` resource's attributes.
- Terraform correctly sequences cluster creation before any `kubernetes_*` resource — the provider can't be configured (so no resource using it can be planned/applied) until its own dependency (the cluster) exists.

**The chicken-and-egg limitation** of provisioning a cluster and deploying resources into it in the same Terraform run (common, but well-known):

| Situation | Behavior |
|---|---|
| First run, cluster doesn't exist yet | `terraform plan` cannot query the Kubernetes API to refresh any existing `kubernetes_*` resources' state (nothing to query yet) — generally works fine for initial creation |
| Cluster destroyed and recreated within the same configuration | The `kubernetes` provider configuration becomes invalid/unreachable mid-graph-walk until the new cluster's endpoint is available — confusing behavior on subsequent applies, requiring careful two-phase apply in some edge cases |

> **Key insight:** this is a commonly cited reason to split cluster provisioning and in-cluster resource management into separate Terraform configurations/state files entirely, communicating via remote state or Terragrunt dependencies instead of a single combined graph.

---

## Practical Debugging: Reading a Confusing Plan

```bash
terraform plan -out=tfplan
terraform show -json tfplan | jq '.resource_changes[] | select(.change.actions != ["no-op"])'
```

When a `plan` shows unexpected changes to resources you didn't touch, the graph-based mental model gives a structured diagnostic:

1. Which resource's attribute did I actually change?
2. What does the dependency graph say depends on that attribute (directly or transitively)?
3. Trace the attribute reference chain from the resource you intentionally modified to the one showing the surprising diff.

- **Propagation rule** — attribute changes propagate through the graph exactly along the edges derived from references; an unexpected downstream change is almost always explainable this way rather than being a Terraform bug.
- **Common exception** — forced-replacement attributes with non-obvious provider-side semantics are a frequent source of "I didn't expect this part to change too" surprises, worth checking the provider's documentation for.
