
# Deep Dive: Terraform Module Versioning Strategies

## Module Source Addressing: Three Fundamentally Different Resolution Mechanisms

```hcl
module "vpc_local" {
  source = "../modules/vpc"
}

module "vpc_registry" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "5.8.1"
}

module "vpc_git" {
  source = "git::https://github.com/myorg/modules.git//vpc?ref=v2.3.0"
}
```

- **Local path**: resolved directly from the filesystem on every `init`/`plan` — there is no version concept at all; the module's content is whatever's currently on disk.
  - Appropriate for in-repo modules under the same change-review process as the root configuration.
  - Inappropriate for anything meant to be independently versioned and shared across repositories.
- **Registry source**: the only mechanism with a real `version` argument supporting semantic-versioning constraint operators (`=`, `!=`, `>`, `>=`, `<`, `<=`, `~>`), resolved against the Terraform Registry's (public or private) published version list at `init` time.
- **Git source with a `ref`**: resolved by literally checking out the specified git ref (tag, branch, or commit SHA) — there is no constraint-operator support; `ref=v2.3.0` means exactly that tag, nothing else, and there is no equivalent of `~> 2.3` for git-sourced modules without external tooling.

**Why this matters:** only the registry source gets real constraint-based resolution (`~> 5.0` automatically picking up 5.1, 5.2, ... but never 6.0).

- **Git tag = one exact ref, no ranges** — teams using git sources frequently (and incorrectly) believe they have constraint-like flexibility they don't actually have. A tag can also be moved; only a full commit SHA is immutable.
- **Bumping is manual** — a fully manual, explicit edit of the `ref=` string, with zero automatic minor/patch drift.
- **Trade-off** — safer by default, and does not float to new releases (unless someone moves the tag), unlike an unpinned registry constraint that could float.

---

## Semantic Versioning Conventions for Modules

The Terraform Registry (and the broader community convention, since it isn't enforced by the tool itself) expects modules to follow semver — `MAJOR.MINOR.PATCH`:

| Bump | Signals | Examples |
|---|---|---|
| MAJOR | Breaking changes to the module's input/output interface | Renamed/removed variables, renamed/removed outputs, resources being replaced in a way that forces destroy/recreate for consumers |
| MINOR | Backward-compatible functionality | New optional variables with defaults, new outputs |
| PATCH | Bug fixes | No interface change |

**Why this matters, and where it differs from provider versioning**:

| | Provider semver | Module semver |
|---|---|---|
| Governs | Its own schema/behavior changes against the cloud API it wraps | The **module author's own interface contract** with consumers |
| Backed by | A company (HashiCorp or the provider vendor) with a real release/testing process | Only the individual module author's discipline — varies enormously, especially for internally-authored, less rigorously tested modules |
| Enforcement | Release/testing process | Convention-only — nothing in Terraform validates that a patch bump didn't introduce a forced-replacement change |

> **Key insight:** this materially different trust level should inform how aggressively a team auto-upgrades module version constraints versus provider version constraints.

---

## Constraint Resolution: What `~>` Actually Permits

```hcl
module "vpc" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "~> 5.8"    # allows 5.8.x and 5.9+, but NOT 6.0.0 — pessimistic constraint, right-most version segment can increment
}
```

The `~>` ("pessimistic constraint," "twiddle-wakka") operator's precise rule: it allows the rightmost specified version component to increment, while holding every component to its left fixed.

| Constraint | Components | Permits | Excludes |
|---|---|---|---|
| `~> 5.8` | Two — only the second (8) may increment | `5.8.0` through anything less than `6.0.0` (`5.9`, `5.10`, etc.) | `6.0.0` |
| `~> 5.8.0` | Three — stricter | Only `5.8.x` patch releases (`>= 5.8.0, < 5.9.0`) | `5.9.0` |

**Gotcha:** this two-segment-vs-three-segment distinction is a frequent, subtle misread.

- **Common assumption** — `~> 5.8` behaves like `~> 5.8.0` (patch-only flexibility); it actually permits the full `5.x` minor-version range from 5.8 upward.
- **Consequence** — a genuinely breaking change released as `5.9.0` (incorrectly, in violation of semver convention, as a MINOR rather than MAJOR bump) would be silently picked up by `~> 5.8` on the next `terraform init -upgrade`, precisely because that constraint is more permissive than many engineers assume at a glance.

---

## Worked Example: A Module Version Bump Introducing a Breaking Change

**Setup**: a platform team maintains an internal `terraform-aws-rds` module, currently pinned across all consuming environments at `version = "~> 3.4"`. The module author releases `3.5.0`, intending it as a minor, backward-compatible addition — adding a new optional variable `enable_performance_insights` defaulting to `false`.

**What actually shipped in 3.5.0**:

- **Hidden change** — alongside the new variable, the author refactored how the module names its underlying `aws_db_parameter_group` resource: the `name` argument changed from a static string to one incorporating a random suffix for uniqueness.
- **Motivation** — fixing an unrelated bug about colliding parameter group names across environments sharing a naming prefix.
- **Why it's breaking** — changing a parameter group's `name` attribute forces replacement of that resource.
- **Operational impact** — replacing a database's parameter group can trigger a dependent-resource reboot depending on the specific parameters and the engine, in some configurations forcing an actual RDS instance reboot during apply.
- **Author's miscategorization** — treated as an internal implementation detail invisible to consumers' input/output interface, not a MAJOR-level change.

> **Key insight:** Terraform's replacement detection operates on actual resource attributes, not on the module's documented input/output contract — a change invisible at the module's interface level can still be a forced-replacement change at the underlying resource level.

**Step 1 — the team runs `terraform init -upgrade`** (routine maintenance, expecting only the new optional variable to appear) across the staging environment first, per their standard rollout practice.

**Step 2 — `terraform plan` surfaces the problem**:

- The plan shows `-/+ module.rds.aws_db_parameter_group.this must be replaced` — unexpected for what was believed to be a routine, additive module bump.
- This is the exact scenario of `terraform-terragrunt.md`'s "destructive replacement from an innocuous-looking attribute change" gotcha, here caused by a module-version bump rather than a direct HCL edit.

**Step 3 — would a tighter pin have prevented this?** Yes — with the stricter three-segment form `~> 3.4.0` (patch-only):

- `terraform init -upgrade` would have resolved only within `3.4.x`, never reaching `3.5.0` — the breaking change would not have been pulled in automatically, fully preventing this incident.
- Cost — an explicit, deliberate constraint-string edit (`~> 3.4.0` → `~> 3.5.0`) is needed to ever adopt the new release.
- Benefit — a human must consciously decide to take the upgrade and read its changelog, rather than absorbing it silently on the next routine `-upgrade` run.

**Step 4 — would an exact pin (`version = "3.4.2"`) have prevented it?** Yes, equally completely, with the same trade-off — zero automatic movement; every bump (patch or otherwise) requires a manual constraint edit.

| Strategy | Safety against this incident class | Cost |
|---|---|---|
| Exact pin | Strictly safer than any `~>` constraint | Also blocks routine, genuinely-safe patch releases (security fixes, bug fixes) without the same manual ceremony |
| `~>` constraint | Permits automatic movement | Can absorb a miscategorized breaking release |

- **Common team policy** — exact pins for **internally-authored** modules (where the authoring team's semver discipline is less proven); looser `~>` constraints for **well-established public registry modules** (e.g. `terraform-aws-modules/*` — a large user base and correspondingly stronger practical pressure toward correct semver discipline, though still not a hard guarantee).

**Step 5 — actual remediation for the team mid-incident**:

1. Pin back to `3.4.x` in the affected environments (`version = "3.4.4"`, the last known-good patch release).
2. Re-run `init -upgrade` to resolve back down.
3. Confirm `plan` now shows no unexpected replacement.
4. Separately evaluate the `3.5.0` parameter-group fix in a non-production sandbox environment.
5. Deliberately adopt it with an explicit, reviewed plan for the parameter-group replacement's operational impact (e.g. scheduling it during a maintenance window given the potential reboot).

**Why this matters:** the core lesson isn't "always use exact pins" — the **specific risk profile differs between module types**, so choose the constraint strategy deliberately per module source rather than one blanket policy:

| Module type | Constraint strategy | Reason |
|---|---|---|
| Internally-authored or less-mature | Exact or narrow patch-level pins | A version bump's actual blast radius is less predictable |
| Mature, widely-used public | Looser minor-level constraints | Missing routine security/bug-fix patches is a real and recurring risk in its own right |

---

## Gotchas

- **`terraform init -upgrade` re-resolves everything** — it silently re-resolves **every** unpinned-to-exact constraint in the configuration simultaneously.
  - A routine upgrade intended to pick up one module's patch release can also pull in an unrelated provider's or module's new minor version if its own constraint permits movement.
  - If something breaks, which dependency's change caused it becomes ambiguous without checking the diff of `.terraform.lock.hcl` and each module's resolved version before and after.
- **No module-level lock file** — there is no module equivalent of `.terraform.lock.hcl`.
  - Provider version resolution is locked and committed automatically; registry module resolution is **not** locked anywhere beyond the `version` constraint string itself.
  - Two engineers running `init` at different times against the same `~>` constraint can resolve to different module versions if a new matching version was published in between, with no lock file to catch or prevent the discrepancy.
