# Deep Dive: Kubernetes RBAC — Evaluation Mechanics

(Core Role/ClusterRole/RoleBinding syntax is covered in `06-kubernetes/kubernetes.md` — this deep-dive focuses on how the authorizer actually evaluates permissions, the specific failure modes that produce over-broad access, and how to audit for them.)

---

## The Additive-Only Permission Model: No Explicit Deny Exists

Kubernetes RBAC has exactly one operator: grant.
- **No deny** — no `deny` rule, no explicit-deny-overrides-allow precedence, no way to carve out an exception within a broader grant.
- **Evaluation** — the authorizer evaluates every applicable RoleBinding/ClusterRoleBinding for the requesting identity, unions the resulting permission sets, and allows the request if *any* binding grants it.
- **No subtraction** — there's no mechanism by which one binding can subtract from or override another.

```
Request: can ServiceAccount X get secrets in namespace "billing"?

Evaluation: union all rules from every Role/ClusterRole bound to X (directly or via its
groups), across every applicable RoleBinding/ClusterRoleBinding. If ANY rule in that
union matches (verb=get, resource=secrets, namespace=billing OR cluster-wide), ALLOW.
If no rule matches, DENY (the default, implicit outcome — not an explicit deny rule).
```

**Gotcha:** this is the single most consequential, frequently-tested nuance in Kubernetes RBAC — you cannot grant a ServiceAccount broad access and then "carve out" a restriction for one sensitive resource via a second binding.
- If any binding anywhere grants access to a resource, that access exists, full stop, regardless of how many more restrictive bindings also apply to the same identity.
- The only ways to *restrict* access:
  - never grant the broader permission in the first place; or
  - use a separate, orthogonal admission-control mechanism — OPA/Gatekeeper, Kyverno (see `06-kubernetes/deep-dives/admission-control-webhooks.deep-dive.md`) — which operates independently of RBAC's allow/deny math and *can* express true conditional denial.

---

## Roles, ClusterRoles, and the Four Binding Combinations

The resource type (`Role` vs `ClusterRole`) and the binding type (`RoleBinding` vs `ClusterRoleBinding`) are independent axes — four combinations exist, and only one of them actually grants cluster-wide access:

| Role definition | Binding type | Effective scope |
|---|---|---|
| `Role` | `RoleBinding` (same namespace) | That one namespace only |
| `Role` | `ClusterRoleBinding` | **Invalid** — a `Role` is namespace-scoped by definition and cannot be referenced by a `ClusterRoleBinding` |
| `ClusterRole` | `RoleBinding` (in namespace N) | The `ClusterRole`'s rules, but scoped to namespace N only — this is the deliberate, common pattern for reusing one permission-set definition across many namespaces without duplicating `Role` objects |
| `ClusterRole` | `ClusterRoleBinding` | Cluster-wide — every namespace, plus any cluster-scoped resources (nodes, PersistentVolumes, namespaces themselves) the rules reference |

**Why this matters:**
- `ClusterRole` existing in a cluster says nothing on its own about scope — scope is determined entirely by *which kind of binding* references it.
- Seeing `ClusterRole` in a manifest is not evidence of cluster-wide access; seeing `ClusterRoleBinding` is.

**Gotcha:** this looks obvious once stated but is routinely missed in a quick manifest review — the natural reading instinct is "ClusterRole = cluster scope," which is only half true.

---

## Aggregated ClusterRoles: Composing Permissions Without a Monolithic Definition

Kubernetes supports building a `ClusterRole` out of the union of other `ClusterRole`s via label selectors, rather than listing every rule in one place — this is how the built-in `admin`/`edit`/`view` ClusterRoles stay extensible as CRDs are installed:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: aggregate-cron-edit
  labels:
    rbac.authorization.k8s.io/aggregate-to-edit: "true"
rules:
  - apiGroups: ["batch"]
    resources: ["cronjobs"]
    verbs: ["get", "list", "watch", "create", "update", "patch", "delete"]
```

Any `ClusterRole` carrying the `rbac.authorization.k8s.io/aggregate-to-edit: "true"` label is automatically folded into the built-in `edit` ClusterRole's rule set by the control plane's aggregation controller — a controller/operator shipping a new CRD can extend what "edit" means cluster-wide simply by applying a correctly-labeled `ClusterRole`, without anyone needing to edit the `edit` ClusterRole directly.

**Gotcha:** aggregation is a silent, ongoing process.
- **Immediate expansion** — a new `ClusterRole` applied with the aggregation label today expands every existing binding to `edit` (across every namespace, for every subject already bound to `edit`) immediately and automatically, with no notification.
- **Audit scope** — "what can someone with `edit` actually do" requires checking not just the static `edit` ClusterRole definition but every currently-labeled aggregating ClusterRole in the cluster.
- **Review trap** — a definition that looks narrow in its own YAML can be part of a much broader effective grant purely by label, which is easy to miss when reviewing a single manifest in isolation.

---

## The Wildcard Danger: verbs: ["*"], resources: ["*"]

```yaml
rules:
  - apiGroups: ["*"]
    resources: ["*"]
    verbs: ["*"]
```

Bound through a `ClusterRoleBinding`, this single rule is operationally identical to `cluster-admin`; bound through a `RoleBinding`, it is full control of that one namespace.
- It is the most common way a well-intentioned "give the CI pipeline enough access to deploy things" request turns into a full cluster compromise vector.
- Because RBAC is additive-only (above), a wildcard rule bound anywhere cannot be narrowed by any other binding — within the scope of its binding it simply *is* full access, for as long as that binding exists.

**Gotcha:** wildcards are especially dangerous combined with `resources: ["secrets"]` or no resource restriction at all plus `verbs: ["get", "list"]` on `secrets`.
- Read access to all Secrets in a namespace (or cluster, if cluster-scoped) is frequently equivalent to compromising every credential that namespace's workloads use — Secrets routinely hold database passwords, API tokens, and TLS private keys.
- A ServiceAccount legitimately needing broad *read* access for a dashboard or CI tool should not get a wildcard resource grant at all: RBAC cannot exclude `secrets` from `resources: ["*"]`, so list the needed resources explicitly and leave `secrets` out.

---

## Verifying With `kubectl auth can-i`

`kubectl auth can-i` evaluates the same authorizer logic the API server itself uses, making it the authoritative verification tool rather than a best-effort approximation:

```bash
kubectl auth can-i get secrets --as=system:serviceaccount:billing:ci-deployer -n billing
kubectl auth can-i '*' '*' --as=system:serviceaccount:billing:ci-deployer --all-namespaces
kubectl auth can-i list secrets --as=system:serviceaccount:billing:ci-deployer --all-namespaces
```

```bash
# Comprehensive audit: list every RoleBinding/ClusterRoleBinding referencing a given ServiceAccount
kubectl get rolebindings,clusterrolebindings --all-namespaces -o json \
  | jq '.items[] | select(.subjects[]? | .name=="ci-deployer" and .namespace=="billing")'
```

**Gotcha:** a plain `kubectl auth can-i` call answers only for the exact verb/resource/namespace you ask; `kubectl auth can-i --list` enumerates the allowed actions, but for one namespace at a time.

| Audit approach | Coverage |
|---|---|
| Check every sensitive verb/resource combination explicitly | Complete for the combinations listed |
| Dedicated RBAC tools (`rbac-lookup` by subject, `kubectl-who-can` by verb/resource) | Walks the bindings from either side |
| A handful of spot-check `can-i` calls | False confidence if the over-broad grant is for a resource/verb combination nobody thought to check |

---

## Worked Example: Auditing a RoleBinding With Unintended Cluster-Wide Scope

A platform team defines a `ClusterRole` named `namespace-operator` intended to let each team's CI ServiceAccount manage Deployments, ConfigMaps, and Secrets — but only within that team's own namespace:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: namespace-operator
rules:
  - apiGroups: ["apps"]
    resources: ["deployments"]
    verbs: ["get", "list", "watch", "create", "update", "patch", "delete"]
  - apiGroups: [""]
    resources: ["configmaps", "secrets"]
    verbs: ["get", "list", "watch", "create", "update", "patch", "delete"]
```

During onboarding, an engineer copies a template intended for a different, genuinely-cluster-wide controller and applies this instead:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding   # <-- should have been a namespaced RoleBinding
metadata:
  name: billing-ci-operator
subjects:
  - kind: ServiceAccount
    name: ci-deployer
    namespace: billing
roleRef:
  kind: ClusterRole
  name: namespace-operator
  apiGroup: rbac.authorization.k8s.io
```

**The actual blast radius**: `ci-deployer` in namespace `billing` can now read, create, update, and delete Secrets — including database credentials and TLS keys — in every namespace in the cluster (`payments`, `auth`, `platform-system`, all of them), not just `billing`. Verification:

```bash
kubectl auth can-i get secrets --as=system:serviceaccount:billing:ci-deployer -n payments
# yes   <- confirms the unintended cross-namespace access
kubectl auth can-i get secrets --as=system:serviceaccount:billing:ci-deployer -n platform-system
# yes   <- including platform-system, which holds cluster-critical credentials
```

**The fix**: replace the `ClusterRoleBinding` with a namespaced `RoleBinding` of the same name referencing the same `ClusterRole` (this is exactly the "ClusterRole bound via RoleBinding" pattern from the table above — no change to the `ClusterRole` itself is needed, since the rules were correctly scoped; only the binding type was wrong):

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: billing-ci-operator
  namespace: billing
subjects:
  - kind: ServiceAccount
    name: ci-deployer
    namespace: billing
roleRef:
  kind: ClusterRole
  name: namespace-operator
  apiGroup: rbac.authorization.k8s.io
```

**After the fix:**

| Check | Result |
|---|---|
| `kubectl auth can-i get secrets --as=system:serviceaccount:billing:ci-deployer -n payments` | `no` |
| Same check against `-n billing` | `yes` |

The ServiceAccount retains exactly the access it needed and loses everything it shouldn't have had.

> **Key insight:** the root cause wasn't a bad permission *definition* — the `ClusterRole`'s rules were correctly scoped to be namespace-appropriate — it was purely a binding-type mistake.

**Why this matters:** a binding-type audit is a distinct, necessary check from reviewing `ClusterRole`/`Role` rule definitions alone — `kubectl get clusterrolebindings -o json | jq` scanning for subjects that look like namespace-scoped CI/application ServiceAccounts rather than genuinely cluster-wide controllers.
