
# Deep Dive: Import & State Migration

## `terraform import` (Legacy): State-Only, Blind to Configuration

The classic `terraform import <address> <id>` workflow does exactly one thing: it queries the provider for the real-world resource identified by `<id>`, and writes a corresponding entry into state under `<address>`.

- **It does not generate, validate against, or modify any HCL.**
- **Engineer's job** — write the HCL resource block for `<address>` first (the command fails without one), then make its arguments match the real resource's actual configuration closely enough.
- **Failure mode** — otherwise the very next `plan` shows a large, unwanted diff trying to "correct" the real resource back toward whatever the (possibly incomplete or wrong) HCL says.

```bash
terraform import aws_security_group.app sg-0123456789abcdef0
terraform plan   # now reveals every argument mismatch between your HCL guess and the resource's real configuration
```

**Why this matters:** the legacy import workflow is fundamentally a two-step, trial-and-error process:

1. Import first.
2. Iteratively adjust HCL to match `plan`'s diff output until it shows no changes.

Every intermediate `plan` can show a mix of real pending changes and artifacts purely from an incomplete HCL guess, indistinguishable from each other without careful manual review.

> **Key insight:** this is the single biggest practical weakness the modern `import` block was designed to fix.

---

## The Modern `import` Block: Plannable, Reviewable

Since Terraform 1.5, an `import` block declares an intended import as part of the configuration itself, processed during `plan` rather than as an imperative, separate CLI invocation.

- **Config generation** — it can be paired with `terraform plan -generate-config-out=generated.tf` to have Terraform **generate a best-effort HCL resource block automatically** from the real resource's current attributes, rather than requiring the engineer to hand-write a guess.

```hcl
# imports.tf
import {
  to = aws_security_group.app
  id = "sg-0123456789abcdef0"
}
```

```bash
terraform plan -generate-config-out=generated.tf
# review generated.tf, move/rename its content into the real module structure as appropriate
terraform apply   # the import block's plan step both writes the generated resource into state AND the plan reflects it in one reviewable operation
```

**Why this matters:**

| | Legacy `terraform import` | `import` block |
|---|---|---|
| When state is written | The instant it's run — no plan/approve step | Through the normal plan-review-apply cycle like any other change |
| HCL | Manual, error-prone guess | `-generate-config-out` removes the manual-guessing step for straightforward resources |
| Team workflows requiring plan review before any state-affecting action | Unreviewable, immediate, stateful side-effect | Real, meaningful safety improvement |

- **Limits** — complex resources with many computed/interdependent attributes may still need manual cleanup of the generated HCL, but the starting point is accurate rather than a blind guess.

**Gotcha:** `-generate-config-out` generates HCL reflecting the resource's *current* attribute values verbatim.

- **What it misses** — values that would be better expressed as a variable, a reference to another resource, or a computed expression in a well-structured configuration.
- **What it is** — a correct literal snapshot, not idiomatic, reusable HCL.
- **Trap** — treating generated config as a final deliverable rather than a draft to refactor is a common quality shortcut that reintroduces exactly the kind of HCL-drift-from-real-infra that importing was meant to eliminate.

---

## `state mv` / `state rm`: Surgery Without Destroy/Recreate

Both commands manipulate **only** the state file's bookkeeping — neither touches real infrastructure, a distinction worth restating precisely because the consequences of getting either wrong manifest entirely on the *next* plan/apply, not immediately:

```bash
terraform state mv aws_instance.web module.app.aws_instance.web     # re-address within the same state
terraform state mv -state-out=other.tfstate aws_instance.web aws_instance.web   # move into another local state file
terraform state rm aws_instance.web                                  # stop tracking; resource keeps existing, now unmanaged
```

How `state mv` works:

- **Mechanism** — rewrites the resource's address field in the state JSON while **preserving its full set of tracked attributes**.
- **Pure local bookkeeping** — Terraform doesn't need to re-query the provider or verify anything about the real resource.
- **Why it avoids destroy/recreate** — when a resource's address changes (e.g. during a refactor into a module), Terraform would otherwise plan destroy/recreate.
- **Root cause** — address is the only identity key Terraform uses to correlate HCL against state entries; without `state mv`, Terraform has no way to know the "new" and "old" address refer to the same underlying real resource.

---

## Worked Example: Manual Resource → Terraform Management → Module Refactor, Without Destroy/Recreate

**Scenario**: a production S3 bucket (`legacy-uploads-prod`) was created manually in the console years ago and has never been under Terraform management. The platform team wants it:

1. brought under Terraform management, and then
2. refactored into the team's standard `s3-bucket` module alongside every other bucket,

all without a single second of the bucket's actual existence being disrupted (it holds live production data with strict availability requirements).

**Step 1 — bring it under management with the `import` block, letting Terraform generate the starting HCL**:

```hcl
# imports.tf
import {
  to = aws_s3_bucket.legacy_uploads
  id = "legacy-uploads-prod"
}
```

```bash
terraform plan -generate-config-out=generated_bucket.tf
```

The generated file holds a flat `aws_s3_bucket` resource. Generation covers only resources that have an `import` block, so versioning, lifecycle rules and the bucket policy (separate resource types in modern AWS provider versions, such as `aws_s3_bucket_versioning`) each need their own `import` block.

**Step 2 — apply the import, confirming zero infrastructure change**:

- `terraform apply` on this plan performs only the state-write side of the import — no real API calls that modify the bucket (reads only, to populate state and the generated config's accuracy).
- `terraform plan` run again immediately afterward should show no further changes, confirming the generated HCL faithfully matches reality before proceeding to any refactor.

**Step 3 — refactor into the standard module, address by address**:

- The team's `s3-bucket` module wraps the same set of underlying resource types under a `module` block.
- Each individual resource must be moved from its flat root-level address to its new address nested under the module.
- Use `moved` blocks — the modern, declarative, version-controlled alternative to running `terraform state mv` imperatively on the CLI (available since Terraform 1.1; `import` blocks arrived later, in 1.5):

```hcl
moved {
  from = aws_s3_bucket.legacy_uploads
  to   = module.uploads_bucket.aws_s3_bucket.this
}
moved {
  from = aws_s3_bucket_versioning.legacy_uploads
  to   = module.uploads_bucket.aws_s3_bucket_versioning.this
}
```

```hcl
module "uploads_bucket" {
  source      = "./modules/s3-bucket"
  bucket_name = "legacy-uploads-prod"
  # ... remaining inputs matching the resource's actual current configuration, confirmed in step 2
}
```

**Step 4 — plan and verify**:

- **Order** — `terraform plan` processes the `moved` blocks first, re-addressing the state entries exactly as `state mv` would, **before** computing the diff against the module's HCL.
- **Clean result** — no destroy/recreate; the plan lists each move (`# aws_s3_bucket.legacy_uploads has moved to module.uploads_bucket.aws_s3_bucket.this`), and the JSON plan records it as `previous_address`.
- **Mismatch result** — any attribute mismatch between the module's expected inputs and the bucket's actual current state **would** show up here as an in-place update (or, worse, a forced replacement if a mismatched attribute happens to be one that forces replacement).
- **Why this step matters** — an imprecise module input (e.g. a module default that doesn't match this bucket's actual existing lifecycle configuration) is caught here, before any real change is applied.

**Step 5 — apply, and clean up**:

- Once the plan shows only the expected moves and no destructive changes, `apply` commits the re-addressed state permanently.
- The `moved` blocks can remain in the configuration indefinitely (they're idempotent no-ops once the move has already happened) or be removed later for cleanliness.
- Terraform does not need to re-process an already-applied move on every subsequent run beyond the cost of evaluating the (by-then-trivial) block.

**Why this matters:** the entire exercise happened with **zero** destroy/recreate operations against the real S3 bucket, despite its Terraform-visible address changing twice:

```
(nothing) ──import──▶ aws_s3_bucket.legacy_uploads ──moved──▶ module.uploads_bucket.aws_s3_bucket.this
```

- **Payoff** — treating state-address identity as the deliberate, explicit thing it is, rather than something Terraform infers from resource similarity.

> **Key insight:** `moved`/`import` blocks (declarative, reviewable, version-controlled) are the modern preferred mechanism over imperative `terraform state mv`/`terraform import` CLI invocations for any migration a team wants to be reproducible and peer-reviewable rather than a one-off manual operation performed once by whoever happened to run the commands.

---

## Gotchas

- **`state rm` without adjusting HCL** — a classic self-inflicted incident.
  - The next `plan` sees HCL describing a resource with no corresponding state entry and plans to **create** it.
  - If the real resource still exists (the entire point of `state rm` — stop tracking without destroying), this can produce a naming/uniqueness collision error at apply time.
  - Worse, it can actually succeed in creating a *second*, duplicate resource if the provider's resource type doesn't enforce a uniqueness constraint that would have caught the collision.
- **`moved` blocks only handle re-addressing**; they do not handle attribute value changes between the old and new definitions — if a module refactor also changes an attribute's value (not just the address), that attribute-level diff is layered independently on top of the address move and must be reviewed on its own merits, same as any other HCL edit.
- **Cross-state moves** (`state mv -state-out=`) work on local state files only; `-state-out` is a legacy option of the local backend.
  - With a remote backend, `state pull` both states, move between the local copies (`-state`/`-state-out`), then `state push` each; nothing locks the two remote states together, so freeze other runs.
  - A failure between the two pushes can leave the resource in both states or in neither (though, critically, never affecting the real underlying infrastructure).
  - Always take a `terraform state pull` backup of both state files immediately before a cross-state move, independent of backend-provided versioning — the fastest manual recovery path if the move itself goes wrong.
