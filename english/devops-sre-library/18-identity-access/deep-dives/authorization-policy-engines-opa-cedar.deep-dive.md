# Deep Dive: Authorization Policy Engines — OPA & Cedar

Tier 1's AuthN vs AuthZ table names RBAC/ABAC/policy evaluation as the mechanisms behind the "what are you allowed to do" question without detailing how that evaluation is actually implemented in modern systems. This deep-dive covers the shift from authorization logic hardcoded inside application code to **externalized policy engines** — Open Policy Agent (OPA) and AWS's Cedar — and traces a concrete policy through evaluation.

---

## The Problem With Hardcoded Authorization Logic

```
Traditional pattern, authorization logic embedded directly in application code:

def can_delete_invoice(user, invoice):
    if user.role == "admin":
        return True
    if user.role == "finance_manager" and invoice.department == user.department:
        return True
    if user.id == invoice.created_by and invoice.status == "draft":
        return True
    return False
```

**Why this scales poorly, specifically, not just "in general"**:

| Problem | Concrete effect |
|---|---|
| Duplicated | Slightly different copies, inevitably drifting, across every service that needs to make a similar decision |
| Untestable independent of the application | You can't audit "what are our actual authorization rules" without reading through business logic scattered across the codebase |
| Coupled to deploys | Can't be changed without a code deployment, even for a purely policy-level change (e.g. "finance managers can now also approve, not just delete, invoices in draft status") that has nothing to do with application logic itself |
| Not centrally auditable | A security/compliance team must read application source code line by line across every service |

---

## The Externalized Policy Model

```
New pattern: application code asks a POLICY ENGINE a yes/no (or structured)
question, supplying context -- the policy engine evaluates a SEPARATE,
independently-maintained, independently-auditable policy definition and
returns a decision. The application never encodes the actual authorization
RULES itself, only the decision point (where to ask) and what to do with
the answer.

Application code becomes simply:
    decision = policy_engine.evaluate(input={"user": user, "action": "delete",
                                              "resource": invoice})
    if not decision.allow:
        raise PermissionDenied()
```

**Why "policy as code, decoupled from application code" is the core value proposition, not merely an architectural preference**: policies become their own versioned, testable, independently-reviewable artifacts.
- **Auditable in one place** — a security team can review, unit-test, and audit the complete set of authorization rules for a system by reading policy files alone, without needing to trace logic scattered across dozens of microservices' source code.
- **Independent release** — a policy change ships independently of an application code deployment, often with its own, faster review/approval pipeline appropriate to policy changes specifically.
- **Why that matters** — a genuine, frequent business need: permission models change far more often than the underlying application logic enforcing them.

---

## Open Policy Agent (OPA) and Rego

OPA is a general-purpose policy engine; **Rego** is its purpose-built declarative query language for expressing policy as logical rules over structured input data. The syntax below is OPA 1.0, where `if` is required before a rule body.

```rego
package invoice.authz

default allow := false

allow if {
    input.user.role == "admin"
}

allow if {
    input.action == "delete"
    input.user.role == "finance_manager"
    input.user.department == input.resource.department
}

allow if {
    input.action == "delete"
    input.user.id == input.resource.created_by
    input.resource.status == "draft"
}
```

**How this evaluates, traced through a specific request**:

```json
{"user": {"id": "u42", "role": "finance_manager", "department": "ops"}, "resource": {"department": "ops", "created_by": "u99", "status": "approved"}, "action": "delete"}
```

Rego evaluates each `allow` rule independently — Rego's rules are effectively OR'd together; any single rule body fully satisfying is sufficient for the overall `allow` to be `true`.

| Rule | Check | Result |
|---|---|---|
| 1 | `role` is `finance_manager`, not `admin` | Fails |
| 2 | `input.action == "delete"` (true) AND `input.user.role == "finance_manager"` (true) AND `input.user.department == input.resource.department` (`"ops" == "ops"`, true) | Rule body fully satisfies — `allow` evaluates to `true` overall |
| 3 | `created_by` is `u99`, not `u42`; `status` is `approved`, not `draft` | Fails — irrelevant, rule 2 already makes `allow` `true` |

**Gotcha — Rego's rules are implicitly OR'd, and this is a common source of unintended-permissive-policy bugs**:
- **Failure shape** — a newly-added `allow` rule, written by someone unfamiliar with this implicit-OR semantics, that's SLIGHTLY too broad (e.g. missing an intended additional condition).
- **Effect** — it doesn't just fail to add a NEW permission narrowly; it can silently widen the EFFECTIVE policy for every request that happens to satisfy that one rule's conditions, regardless of what any other, more carefully-scoped rule intended.
- **Review rule** — reviewing a Rego policy change requires reasoning about the union of all `allow` rule bodies together, not just the diff of the newly-added rule in isolation.

---

## Where OPA Gets Deployed: Sidecar, Centralized Service, or Embedded Library

| Deployment model | Latency | Availability dependency | Typical use |
|---|---|---|---|
| Sidecar (per-pod, e.g. alongside each service in Kubernetes) | Lowest — local, in-cluster-network or even localhost call | None beyond the sidecar itself, which shares the pod's own lifecycle | High request-rate services needing policy decisions on every request |
| Centralized service (one shared OPA deployment, called over the network) | Higher — a network round trip per decision, same category of cost as the token-introspection trade-off in `oauth2-oidc-flows.deep-dive.md` | The centralized service becomes a hard dependency for every caller — its outage blocks every authorization decision across every consuming service | Policies needing a single, globally-consistent, frequently-updated source of truth across many heterogeneous services |
| Embedded library (compiled/linked directly into the application process) | Lowest possible — no network call, no even a sidecar hop | None at all — fully in-process | Latency-critical paths where even a sidecar hop's overhead is unacceptable, at the cost of needing the application's own deploy cycle to pick up policy/engine updates |

**Why this is the same latency/availability trade-off recurring across the library, not a new one specific to authorization**: structurally identical to the self-contained-JWT-validation-vs-introspection trade-off already covered in `oauth2-oidc-flows.deep-dive.md` and the cache-vs-backing-store trade-offs in `15-architecture-patterns/deep-dives/caching-strategies.deep-dive.md`.

| Evaluation location | Strength | Weakness |
|---|---|---|
| Local, in-process or co-located | Fast, no new availability dependency | Risks staleness if the policy itself updates and the local copy lags |
| Centralized | Always current | A network round trip and a new hard dependency on every single request path |

- **OPA's staleness fix — the bundle mechanism** — the policy engine periodically polls a central bundle server for updated policy.
- **Effect** — decouples "policy is centrally authored and distributed" from "every evaluation requires a live network call to a central service."

---

## Cedar: A Different Set of Design Goals

AWS's Cedar language targets the same general problem (externalized authorization policy) but with an explicit design emphasis on **human-readable policy analysis and formal verifiability** rather than Rego's general-purpose logical query expressiveness.

```cedar
permit(
    principal,
    action == Action::"delete",
    resource
)
when {
    principal.role == "finance_manager" &&
    principal.department == resource.department
};
```

**The key design difference, precisely**:

| | Rego (OPA) | Cedar |
|---|---|---|
| Language shape | General-purpose logic/query language | Deliberately more restrictive and structured — a smaller, purpose-built grammar specifically for permit/forbid authorization statements |
| Expressiveness | Arbitrarily complex policy logic, including things that are difficult to statically reason about (deeply nested conditionals over arbitrary external data) | Trades away some of Rego's general-purpose expressiveness |
| Analyzability | Exhaustive automated analysis of "what does this policy set allow, in total" is genuinely hard for complex rule sets | Analyzable by automated tooling — ships with a formally-verified analysis engine |
| Questions answerable by formal methods, not just testing | — | "Is this new policy strictly more permissive than the old one," "can these two policies ever conflict" |

**Why this trade-off matters for choosing between them in a real system**:
- **Choose OPA/Rego** — primary need is maximum expressiveness for complex, highly contextual authorization logic (arbitrary attribute combinations, external data lookups, complex business rules).
- **Choose Cedar** — primary need is confidently answering "exactly what access does this policy change grant, and can we PROVE it doesn't accidentally grant more than intended"; particularly valuable in regulated/high-compliance environments where auditors want more than "we tested it."

> **Key insight:** neither is universally "better" — they optimize for different points on the expressiveness-vs-analyzability spectrum.

---

## ABAC: Why This Model Fits Attribute-Based Access Control Specifically Well

Both the Rego and Cedar examples above are ABAC (Attribute-Based Access Control), not pure RBAC — the decision depends on comparing *attributes* of the principal and resource (`department` matching on both sides) rather than solely checking a fixed role name.

**Why externalized policy engines and ABAC are a particularly natural fit, specifically**:
- **Pure RBAC** — a check like "is this user's role in the allowed-roles list for this action" is simple enough to express as a lookup table, needing little more than `11-security`'s Kubernetes RBAC mechanics (see `11-security/deep-dives/kubernetes-rbac-deep-mechanics.deep-dive.md`) or a similar role-binding model.
- **ABAC** — combinatorial attribute comparisons (department matching, ownership checks, status/state conditions, time-of-day or request-context conditions) quickly become unwieldy to express as hardcoded conditionals scattered through application code.
- **The link** — exactly that complexity motivates moving the logic into a dedicated, declarative policy language purpose-built for expressing these comparisons clearly and auditably.

> **Key insight:** that is precisely why ABAC adoption and externalized policy engine adoption tend to happen together in practice, not as a coincidence.

---

## Gotcha: Policy Engine Failure Mode — Fail Open vs Fail Closed

**Why this decision deserves the same explicit scrutiny given to the rate limiter's fail-open/fail-closed choice in `17-system-design/deep-dives/case-studies.deep-dive.md`**: if the policy engine (particularly in the centralized-service deployment model) is unreachable, what does the calling application do?

| Mode | Behavior | Cost |
|---|---|---|
| Fail closed | Deny all access — safe | An availability outage for a component whose job was supposed to be "just" authorization |
| Fail open | Allow all access — available | A potentially severe security regression precisely during an incident, when attention and scrutiny may already be elsewhere |

- **Different from the rate limiter** — there, fail-open is a commonly-accepted default, since rate limiting is a best-effort protection; authorization is frequently a genuine security boundary, not merely a best-effort protection.
- **Production default** — most production deployments of centralized policy services therefore favor fail-closed, specifically accepting the availability risk in exchange for never silently granting unauthorized access during an outage.
- **Availability mitigation** — through the sidecar/embedded deployment models (reducing the chance of the policy engine being unreachable at all), rather than through accepting fail-open as a workaround.
