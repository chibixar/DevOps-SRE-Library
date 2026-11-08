# Terraform & Terragrunt — Cheatsheet

## Declarative vs Imperative

| | Declarative (Terraform) | Imperative (scripts) |
|---|---|---|
| Idempotency | Built-in | Must engineer yourself |
| Drift detection | Native (`plan`) | Needs separate tooling |

## Resource vs Data Source

| | `resource` | `data` |
|---|---|---|
| Manages lifecycle | Yes | No, read-only |

## Local vs Remote Backend

| | Local | Remote (S3, HCP Terraform) |
|---|---|---|
| Collaboration | Unsafe | Safe, supports locking |
| Locking | None | S3 `use_lockfile` (DynamoDB deprecated) / native (HCP Terraform) |

## CLI Commands

| Command | Purpose |
|---|---|
| `terraform init` | Download providers/modules, configure backend |
| `terraform validate` | Syntax check, no API calls |
| `terraform plan -out=tfplan` | Compute + save plan |
| `terraform apply tfplan` | Apply exact saved plan |
| `terraform destroy` | Full teardown |
| `terraform import` | Bring existing resource under management |
| `terraform state list` / `show` | Inspect state |
| `terraform state rm` | Remove from tracking (doesn't destroy real resource) |
| `terraform apply -replace=<addr>` | Force recreation (modern `taint`) |
| `terraform force-unlock <id>` | Remove stuck state lock (careful!) |
| `terraform graph` | Dependency graph (dot format) |
| `terraform fmt -recursive` | Canonical formatting |
| `terraform plan -detailed-exitcode` | Exit 2 = changes present (CI drift check) |

## Plan Output Symbols

| Symbol | Meaning |
|---|---|
| `+` | Create |
| `-` | Destroy |
| `~` | Update in-place |
| `-/+` | Destroy and recreate |

## Terragrunt Blocks

| Block | Purpose |
|---|---|
| `include` | Inherit parent `root.hcl` config |
| `generate` | Dynamically write a `.tf` file before running |
| `dependency` | Fetch another module's outputs automatically |
| `dependencies` | Declare ordering without consuming outputs |
| `locals` | Terragrunt-level computed values |

## Terragrunt Commands

| Command | Purpose |
|---|---|
| `terragrunt plan` / `apply` | Run in current directory's context |
| `terragrunt run --all plan/apply` | Run across all modules, respecting dependency order |

## Validation/Security Tools

| Tool | Purpose |
|---|---|
| `tflint` | Linting, deprecated syntax, provider best practices |
| `checkov` | Security/policy scanning |
| Native `terraform test` (1.6+) | `run` blocks with `assert` conditions |

## Numbers Worth Memorizing

| Item | Value |
|---|---|
| Dependency lock file | `.terraform.lock.hcl` (commit this!) |
| Native test framework since | Terraform 1.6 |
| Module source without `?ref=` | Unpinned — can silently change |

## Gotchas (one-liners)

- `sensitive = true` hides CLI output only — state still stores plaintext values.
- `terraform state rm` doesn't destroy the real resource — next apply may try to recreate it.
- Commit `.terraform.lock.hcl` to stop provider drift; it does not cover modules, so pin those with `version`/`ref`.
- Workspaces share backend + credentials — weaker isolation than separate directories.
- `apply` without `-out` re-plans immediately before applying — can diverge from reviewed plan.
- `dependency` blocks need the target already applied — use `mock_outputs` for first-time bootstrap.
- Manual console changes cause drift on next `plan` — enforce "all changes through Terraform."
- Some attribute changes force destroy+recreate — always check `-/+` before applying to stateful resources.
