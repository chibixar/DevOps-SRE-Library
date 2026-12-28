# Interview: Terraform & Terragrunt

Tap a question to reveal the answer. Say your answer out loud first.

Source: [`terraform-terragrunt.md`](../04-terraform-terragrunt/terraform-terragrunt.md)

---

## Warm-up

> [!question]- 1. What does declarative Infrastructure as Code mean, and why does it matter?
> You describe the desired end state, and the tool works out which actions take you from the current state to that one.
>
> A shell script says "create a VPC, then create a subnet". Run it twice and you get duplicates or errors unless you wrote the existence checks yourself. Terraform says "there should be one VPC with this CIDR". Run it twice and the second run does nothing.
>
> What you get from that:
> - Idempotency comes from the tool, not from the author.
> - `plan` previews changes before they happen.
> - Drift is visible, because the tool compares reality with the declared state.
> - The code is reviewable documentation of what should exist.
>
> The cost is that you must understand the engine: state, the dependency graph, and which changes force replacement. Declarative is also not magic. It is weak at one-off procedural work such as data migrations or ordered failovers, where a script or a pipeline step fits better.
>
> **Follow-up:** *Is Ansible declarative?* — Mostly a mix: many modules are idempotent and describe state, but a playbook runs tasks in order and keeps no state file, so it does not remove things you deleted from the code.

> [!question]- 2. What is the basic Terraform workflow, and what does each step do?
> Write, `init`, `plan`, `apply`.
>
> - `terraform init` downloads providers and modules and configures the backend.
> - `terraform validate` checks syntax and internal consistency without calling cloud APIs.
> - `terraform plan` refreshes state from the real infrastructure and computes the diff against your configuration.
> - `terraform apply` executes that diff.
> - `terraform destroy` plans and applies a full teardown.
>
> In automation, separate planning from applying:
>
> ```bash
> terraform fmt -check -recursive
> terraform init -input=false
> terraform validate
> terraform plan -input=false -out=tfplan
> # review and approval happen here
> terraform apply -input=false tfplan
> ```
>
> A plain `terraform apply` creates a fresh plan at that moment, which may differ from the one somebody reviewed an hour earlier.
>
> **Follow-up:** *What if the state changes between saving the plan and applying it?* — Terraform rejects the plan as stale. You plan again and review again. The saved plan file can contain secrets in clear text, so protect it like state.

> [!question]- 3. What is the difference between a resource and a data source?
> A `resource` is something Terraform creates, updates, destroys and tracks. A `data` source only reads something that already exists.
>
> ```hcl
> data "aws_vpc" "shared" {
>   tags = { Name = "shared" }
> }
>
> resource "aws_subnet" "app" {
>   vpc_id     = data.aws_vpc.shared.id
>   cidr_block = "10.0.1.0/24"
> }
> ```
>
> `terraform destroy` removes the subnet but never the shared VPC.
>
> Data sources are normally read during `plan`. If an argument is not known until apply, or the data source has `depends_on` on something with pending changes, the read is deferred. Then its values show as `(known after apply)`, which can cascade into scary-looking replacements.
>
> A production gotcha: a data source with `most_recent = true`, for example for an AMI, can return a new value on any run. Your plan then changes even though nobody touched the code. Pin the ID when you need stability.
>
> **Follow-up:** *Do data sources appear in state?* — Yes, their results are stored in state, including any sensitive values they returned.

> [!question]- 4. What is a provider, and how do you use two regions or accounts?
> A provider is a plugin that translates HCL resources into API calls for one platform: AWS, GCP, Kubernetes, Datadog and so on.
>
> For several regions or accounts, you declare aliased provider configurations and reference them explicitly:
>
> ```hcl
> provider "aws" {
>   region = "us-east-1"
> }
>
> provider "aws" {
>   alias  = "eu"
>   region = "eu-west-1"
> }
>
> resource "aws_s3_bucket" "logs_eu" {
>   provider = aws.eu
>   bucket   = "example-logs-eu"
> }
>
> module "vpc_eu" {
>   source    = "./modules/vpc"
>   providers = { aws = aws.eu }
> }
> ```
>
> The classic mistake is forgetting `provider =`. There is no error: the resource is silently created with the default configuration, in the wrong region or account. Guard against it with `allowed_account_ids` in the provider block, or by not defining a usable default provider at all.
>
> **Follow-up:** *Should a child module contain its own `provider` block?* — No for shared modules. Such a module cannot be used with `count`, `for_each` or `depends_on`, and removing it can orphan its resources.

> [!question]- 5. What is Terraform state and why is it needed?
> State is a JSON file that maps resource addresses in your code to real object IDs, plus their last known attributes.
>
> Why Terraform needs it:
> - **Identity:** it is how `aws_instance.web` is linked to one specific instance ID.
> - **Deletion:** if you remove a block from the code, only state tells Terraform that something must be destroyed.
> - **Dependencies:** it keeps the ordering information needed for destroy.
> - **Performance:** it caches attributes.
>
> State is not the truth about reality. By default `plan` refreshes it against the provider APIs before computing the diff.
>
> Treat state as a secret. Attribute values, including generated passwords and private keys, are stored in plain text. Use a remote backend with encryption, versioning, locking and tight IAM, and never commit state to Git.
>
> **Follow-up:** *Does `sensitive = true` keep a value out of state?* — No. It only hides it in CLI output. To keep secrets out of state you need ephemeral values (1.10+) or write-only arguments (1.11+), where the provider supports them.

> [!question]- 6. What is the difference between a variable, a local and an output?
> A variable is an input, a local is an internal computed value, and an output is what a module exposes to others.
>
> ```hcl
> variable "environment" {
>   type = string
>   validation {
>     condition     = contains(["dev", "staging", "prod"], var.environment)
>     error_message = "Environment must be dev, staging, or prod."
>   }
> }
>
> locals {
>   name_prefix = "app-${var.environment}"
> }
>
> output "name_prefix" {
>   value = local.name_prefix
> }
> ```
>
> Variables are set by the caller. For the root module, precedence from lowest to highest is: default, `TF_VAR_*` environment variables, `terraform.tfvars`, `*.auto.tfvars`, then `-var` and `-var-file` on the command line.
>
> Use locals to avoid repeating an expression, not to hide every literal. Too many layers of locals make a module hard to read.
>
> **Follow-up:** *Can a variable default reference another variable?* — No. Defaults must be literal; compute derived values in `locals`.

> [!question]- 7. What do the symbols in plan output mean?
> `+` create, `-` destroy, `~` update in place, `-/+` destroy then create, `+/-` create then destroy (with `create_before_destroy`), and `<=` read a data source during apply.
>
> The one that matters most is replacement. Plan marks the attribute causing it with `# forces replacement`. For a stateless launch template that is usually harmless. For a database, a volume or a bucket it can mean data loss.
>
> Read the summary line, for example `Plan: 1 to add, 3 to change, 1 to destroy`, and investigate any destroy you did not expect.
>
> Machine-readable form for policy checks in CI:
>
> ```bash
> terraform show -json tfplan \
>   | jq '.resource_changes[]
>         | select(.change.actions | index("delete"))
>         | .address'
> ```
>
> **Follow-up:** *What does `(known after apply)` mean?* — The provider cannot know the value until the object exists, such as a generated ID. If it feeds an argument that forces replacement, the plan may show a replacement.

> [!question]- 8. What is a module, and when would you write one?
> A module is a reusable, parameterised group of resources. Every directory of `.tf` files is a module; the one you run is the root module.
>
> Write one when a pattern repeats and you want to enforce standards, for example "every bucket is encrypted, private and tagged".
>
> ```hcl
> module "vpc" {
>   source  = "terraform-aws-modules/vpc/aws"
>   version = "5.1.0"
>
>   name = "main"
>   cidr = "10.0.0.0/16"
> }
> ```
>
> Good modules have a small input surface with sensible defaults, useful outputs, no hardcoded environment values and no provider blocks.
>
> Avoid thin wrappers around a single resource that just re-expose every argument. They add a layer to maintain and give nothing back. Also avoid giant modules that build a whole platform, because their blast radius and variable list become unmanageable.
>
> **Follow-up:** *How do you pin a module from Git?* — With `?ref=` pointing at a tag or, stricter, a commit SHA. Without it you get the default branch at the time of download.

## Core

> [!question]- 9. Local versus remote backend: what changes?
> A backend decides where state is stored. Local keeps `terraform.tfstate` on your disk; remote keeps it in shared storage.
>
> | | Local | Remote |
> |---|---|---|
> | Sharing | Manual and unsafe | Everyone uses one state |
> | Locking | Only on that machine | Across users and CI, if the backend supports it |
> | Durability | Your laptop | Versioned, encrypted storage |
>
> A typical S3 backend:
>
> ```hcl
> terraform {
>   backend "s3" {
>     bucket       = "example-tfstate"
>     key          = "prod/network/terraform.tfstate"
>     region       = "us-east-1"
>     encrypt      = true
>     use_lockfile = true
>   }
> }
> ```
>
> `use_lockfile` is S3 native locking (experimental in 1.10, GA in 1.11). The older `dynamodb_table` approach still appears widely but is deprecated.
>
> Backend blocks cannot use variables, which is one reason people use partial configuration (`-backend-config`) or Terragrunt.
>
> **Follow-up:** *How do you move from local to remote?* — Add the backend block and run `terraform init -migrate-state`, then verify with `terraform plan` that nothing changes.

> [!question]- 10. How does state locking work, and what happens if a run crashes?
> Before an operation that could write state, Terraform takes a lock in the backend. A second run fails immediately with the lock holder, operation and timestamp.
>
> With S3 there are two mechanisms: a `.tflock` object created with a conditional write (`use_lockfile`), or the legacy DynamoDB item, also a conditional write. HCP Terraform handles locking itself. `plan` locks too.
>
> If the process is killed hard, the lock is not released. These S3 locks have no lease or heartbeat, so they stay until removed:
>
> ```bash
> terraform force-unlock <LOCK_ID>
> ```
>
> Before doing that:
> 1. Confirm the original process is really dead, not just slow. Check the CI job and runner.
> 2. Check who holds the lock and since when.
> 3. Afterwards run `plan` to see what the interrupted apply left behind.
>
> Unlocking a live apply gives you two writers and can corrupt or overwrite state.
>
> **Follow-up:** *What if you just want to wait for the other run?* — Use `-lock-timeout=5m`. Do not use `-lock=false` for writes.

> [!question]- 11. How does Terraform decide the order of operations?
> It builds a directed acyclic graph and walks it. References create implicit edges; `depends_on` creates explicit ones.
>
> ```hcl
> resource "aws_subnet" "public" {
>   vpc_id     = aws_vpc.main.id   # implicit edge to the VPC
>   cidr_block = "10.0.1.0/24"
> }
> ```
>
> Nodes whose dependencies are complete run concurrently, 10 at a time by default (`-parallelism=n`). Destroy walks the edges in reverse: subnets go before the VPC.
>
> File order and resource order in the code do not matter.
>
> Because of this, apply time is set by the critical path, not the resource count. One database that takes 15 minutes dominates the run even if everything else takes seconds.
>
> Raising parallelism rarely fixes slowness and often triggers API rate limits. Splitting state usually helps more.
>
> **Follow-up:** *What happens with a cycle?* — Terraform fails while building the graph with a `Cycle` error naming the nodes. You break it, typically by moving an inline block into a separate resource, as with two security groups referencing each other.

> [!question]- 12. When do you need `depends_on`, and why not use it everywhere?
> Use it only when a real dependency exists that no attribute reference expresses.
>
> The standard case: a service needs an IAM policy attached before it starts, but it only references the role, not the attachment.
>
> ```hcl
> resource "aws_ecs_service" "app" {
>   # ... references the role ARN only
>   depends_on = [aws_iam_role_policy_attachment.app]
> }
> ```
>
> Why not sprinkle it around:
> - It serialises work that could run in parallel.
> - It makes plans more conservative. On a module or data source, any pending change in the dependency can defer data reads to apply time, producing many `(known after apply)` values and even phantom replacements.
> - It hides intent, so add a comment explaining why.
>
> Prefer a reference when possible, for example passing an output into an input, which creates a precise edge.
>
> **Follow-up:** *Does `depends_on` fix eventual consistency?* — Only ordering. If the API says "done" before the change has propagated, you still may need provider retries or, as a last resort, an explicit wait.

> [!question]- 13. `count` versus `for_each`: which do you use and why?
> `for_each` for distinct objects, `count` mainly for identical copies or a simple on/off switch.
>
> `count` identifies instances by position: `aws_iam_user.u[0]`, `[1]`, `[2]`. Remove the first name from the list and everything shifts, so Terraform updates or replaces objects that you did not mean to touch.
>
> `for_each` identifies instances by key:
>
> ```hcl
> resource "aws_iam_user" "u" {
>   for_each = toset(["alice", "bob", "carol"])
>   name     = each.key
> }
> ```
>
> Removing `alice` destroys only `aws_iam_user.u["alice"]`.
>
> ```hcl
> count = var.enabled ? 1 : 0   # good use of count
> ```
>
> Limitation: `for_each` keys must be known at plan time. Keys built from resource IDs cause "Invalid for_each argument". Use static keys and put the unknown values in the map values.
>
> **Follow-up:** *How do you convert `count` to `for_each` without recreation?* — Add `moved` blocks from `u[0]` to `u["alice"]` for each instance, and check that the plan shows only moves.

> [!question]- 14. Which `lifecycle` options do you use?
> The main ones are `create_before_destroy`, `prevent_destroy`, `ignore_changes` and `replace_triggered_by`, plus preconditions and postconditions.
>
> ```hcl
> resource "aws_db_instance" "main" {
>   # ...
>   lifecycle {
>     prevent_destroy = true
>     ignore_changes  = [engine_version]
>   }
> }
> ```
>
> - `create_before_destroy` builds the replacement first. It fails if the object needs a unique name, so use a name prefix.
> - `prevent_destroy` makes any plan that would destroy the object fail. It does **not** protect you if the whole resource block is deleted, because the setting goes with it. Also use the cloud's deletion protection.
> - `ignore_changes` leaves listed attributes to another owner, such as an autoscaler.
> - `replace_triggered_by` replaces a resource when something else changes.
>
> Avoid `ignore_changes = all`; it hides real drift.
>
> **Follow-up:** *Can these take variables?* — No, `prevent_destroy`, `create_before_destroy` and `ignore_changes` need literal values, because Terraform processes them before evaluating expressions.

> [!question]- 15. What are workspaces, and would you use them for dev, staging and prod?
> A CLI workspace is a separate state for the same configuration and the same backend. I would not use them to separate durable environments.
>
> ```bash
> terraform workspace new pr-1234
> terraform workspace select prod
> terraform workspace show
> ```
>
> Why not for prod:
> - The target is hidden local selection, stored in `.terraform/environment`. Nothing in the code or diff shows it.
> - All workspaces share one backend block, so usually one bucket and one set of access rights.
> - Differences end up as `terraform.workspace` conditionals that get tangled.
>
> Where they fit: parallel, structurally identical, short-lived copies, such as one preview environment per pull request.
>
> For environments, use separate directories (plain root modules or Terragrunt), with separate state and ideally separate cloud accounts and credentials.
>
> Note that HCP Terraform "workspaces" are a different concept: each has its own variables, permissions and run history.
>
> **Follow-up:** *Where is workspace state in S3?* — Under `env:/<workspace>/<key>` for non-default workspaces.

> [!question]- 16. How do you pin provider and Terraform versions, and what is the lock file for?
> Constraints say what is allowed; `.terraform.lock.hcl` records what was actually selected. Commit the lock file.
>
> ```hcl
> terraform {
>   required_version = ">= 1.11.0"
>   required_providers {
>     aws = {
>       source  = "hashicorp/aws"
>       version = "~> 5.0"
>     }
>   }
> }
> ```
>
> The lock file stores the exact provider version and checksums. Later `init` runs reuse it, so your laptop and CI get the same provider. Upgrading is deliberate: `terraform init -upgrade`, then review the lock diff and the plan.
>
> Two gotchas:
> - If people use macOS and CI uses Linux, record hashes for both: `terraform providers lock -platform=linux_amd64 -platform=darwin_arm64`.
> - The lock file covers **providers only**, not modules. Modules must be pinned in the code.
>
> In CI, `terraform init -lockfile=readonly` fails instead of silently changing the lock.
>
> **Follow-up:** *Should a reusable module pin providers exactly?* — No. Set a minimum or compatible range and let the root module decide.

> [!question]- 17. What exactly does `~>` allow?
> It lets only the rightmost component you wrote increase.
>
> | Constraint | Allows | Blocks |
> |---|---|---|
> | `~> 5.8` | `>= 5.8, < 6.0` | 6.0.0 |
> | `~> 5.8.0` | `>= 5.8.0, < 5.9.0` | 5.9.0 |
> | `5.8.1` | only 5.8.1 | everything else |
>
> People often think `~> 5.8` means patches only. It allows every later 5.x minor release.
>
> This matters because semantic versioning for modules is a convention that nothing enforces. An author can ship a resource-replacing change in a minor release.
>
> A reasonable policy: exact or patch-level pins for internal or less mature modules, looser constraints for mature, widely used ones. For providers, `~> major.minor` is fine because the lock file holds the exact version.
>
> Version constraints work for registry modules. Git sources take a `ref`, with no range operators.
>
> **Follow-up:** *Is a Git tag an immutable pin?* — Not strictly. Tags can be moved. A full commit SHA cannot.

> [!question]- 18. How do the three main module source types differ?
> Local path, registry and Git resolve versions in different ways.
>
> ```hcl
> module "a" {
>   source = "../modules/vpc"
> }
>
> module "b" {
>   source  = "terraform-aws-modules/vpc/aws"
>   version = "5.8.1"
> }
>
> module "c" {
>   source = "git::https://example.com/org/modules.git//vpc?ref=v2.3.0"
> }
> ```
>
> - **Local path:** no version at all. You get what is on disk, reviewed together with the caller. Good inside one repository.
> - **Registry:** public or private, with a real `version` argument and constraint operators.
> - **Git:** checks out the `ref` you name. `//vpc` selects a subdirectory. Upgrades are manual edits.
>
> There is no module lock file. With a range constraint, a fresh `init` on a clean CI runner can pick a newer version than the one on your laptop.
>
> With local paths, a change to a shared module affects every environment on its next apply, with no staged rollout. Versioned sources let you promote dev, then staging, then prod.
>
> **Follow-up:** *When must you rerun `init`?* — After changing a module source or version, adding a provider or changing the backend.

> [!question]- 19. How do you bring an existing resource under Terraform management?
> Prefer a declarative `import` block (1.5+), which is reviewed through plan and apply.
>
> ```hcl
> import {
>   to = aws_security_group.app
>   id = "sg-0123456789abcdef0"
> }
> ```
>
> ```bash
> terraform plan -generate-config-out=generated.tf
> terraform apply
> ```
>
> `-generate-config-out` (still marked experimental) writes HCL for import targets that have no configuration yet. Treat it as a draft: replace literals with references and variables, and remove noise.
>
> The goal is a plan that says `1 to import, 0 to add, 0 to change, 0 to destroy`.
>
> The older CLI form `terraform import <addr> <id>` requires the resource block to exist already, writes state immediately and has no review step.
>
> Import is per object. A bucket with versioning and lifecycle rules needs an import for each of those resources.
>
> **Follow-up:** *Can you import many at once?* — Since 1.7 an `import` block supports `for_each`. Config generation does not cover every such case, so you usually write the HCL yourself.

> [!question]- 20. What is the difference between `state mv`, `state rm` and `-replace`?
> `state mv` and `state rm` change only Terraform's bookkeeping. `-replace` changes real infrastructure.
>
> | Command | State | Real object |
> |---|---|---|
> | `terraform state mv a b` | Address renamed | Untouched |
> | `terraform state rm a` | Entry removed | Untouched, now unmanaged |
> | `terraform apply -replace=a` | New object recorded | Destroyed and recreated |
>
> Since Terraform identifies objects by address, renaming a resource or moving it into a module without telling Terraform plans a destroy and a create.
>
> Modern declarative equivalents:
> - `moved` block (1.1+) instead of `state mv`.
> - `removed` block with `destroy = false` (1.7+) instead of `state rm`.
> - `-replace` instead of the deprecated `taint`.
>
> The blocks are better for teams because they are reviewed and apply the same way in every environment.
>
> **Follow-up:** *What if you `state rm` but keep the HCL?* — The next apply tries to create it again: either a name collision or, worse, a silent duplicate.

> [!question]- 21. What is Terragrunt and which problem does it solve?
> Terragrunt is a wrapper around Terraform (and OpenTofu) that removes repetition across many root modules and orchestrates them.
>
> With plain Terraform, every environment and region needs a near-identical backend block, provider block and inputs. Those copies drift apart.
>
> ```
> live/
> ├── root.hcl
> ├── prod/us-east-1/vpc/terragrunt.hcl
> └── staging/us-east-1/vpc/terragrunt.hcl
> ```
>
> ```hcl
> include "root" {
>   path = find_in_parent_folders("root.hcl")
> }
>
> terraform {
>   source = "git::https://example.com/org/modules.git//vpc?ref=v1.2.0"
> }
>
> inputs = {
>   cidr_block = "10.0.0.0/16"
> }
> ```
>
> Main features: `include`, `remote_state`, `generate`, `dependency` and running many units at once.
>
> The cost is another tool to version, another layer to debug and its own breaking changes. With a few environments, plain modules with one directory each are often enough.
>
> **Follow-up:** *Why `root.hcl` and not a root `terragrunt.hcl`?* — Current Terragrunt guidance is to use a different name, so the root file is not mistaken for a deployable unit. Older repositories use `terragrunt.hcl`.

> [!question]- 22. How does Terragrunt give every unit its own backend without copy-paste?
> The root configuration defines `remote_state` once, and each unit includes it. The state key comes from the unit's path.
>
> ```hcl
> # live/root.hcl
> remote_state {
>   backend = "s3"
>   generate = {
>     path      = "backend.tf"
>     if_exists = "overwrite_terragrunt"
>   }
>   config = {
>     bucket       = "example-tfstate"
>     key          = "${path_relative_to_include()}/terraform.tfstate"
>     region       = "us-east-1"
>     encrypt      = true
>     use_lockfile = true
>   }
> }
> ```
>
> `path_relative_to_include()` returns, for `live/prod/us-east-1/vpc`, the string `prod/us-east-1/vpc`. So every unit gets a unique, predictable key.
>
> Two cautions:
> - Renaming or moving a directory changes the key. Terraform then sees empty state and plans to create everything again. Migrate the state first.
> - Keep the state bucket's region fixed. It should not follow the region of the resources being deployed.
>
> **Follow-up:** *Who creates the bucket?* — Terragrunt can bootstrap it from `remote_state` (recent versions require an explicit bootstrap option), or you manage it separately.

> [!question]- 23. What do `generate` blocks do, and why not pass those settings as inputs?
> `generate` writes a real `.tf` file into the working directory before Terraform runs.
>
> ```hcl
> generate "provider" {
>   path      = "provider.tf"
>   if_exists = "overwrite_terragrunt"
>   contents  = <<-EOF
>     provider "aws" {
>       region = "${local.aws_region}"
>     }
>   EOF
> }
> ```
>
> Inputs are just Terraform variables (Terragrunt sets them as `TF_VAR_*`). A backend block cannot use variables, and aliases or whole provider blocks cannot be created from an input. So Terragrunt produces source code instead.
>
> `if_exists` matters: `overwrite_terragrunt` replaces only files Terragrunt generated itself and fails on a hand-written file, which is safer than `overwrite`.
>
> A common error is "Duplicate provider configuration": the module already declares a provider and Terragrunt generates another one. Remove it from the module.
>
> **Follow-up:** *Where do I find the generated file?* — In the unit's `.terragrunt-cache` working directory when a `source` is set.

> [!question]- 24. `dependency` versus `dependencies`?
> `dependency` reads another unit's outputs and also orders execution. `dependencies` only orders execution.
>
> ```hcl
> dependency "vpc" {
>   config_path = "../vpc"
> }
>
> dependencies {
>   paths = ["../dns"]
> }
>
> inputs = {
>   vpc_id     = dependency.vpc.outputs.vpc_id
>   subnet_ids = dependency.vpc.outputs.private_subnet_ids
> }
> ```
>
> Outputs are fetched from the dependency's state, so the dependency must have been applied. Each lookup costs time, which adds up in large repositories.
>
> Compared with `terraform_remote_state`, you do not hardcode bucket and key in the module, and the module stays unaware of where its inputs come from.
>
> Use `dependencies` when the ordering is real but no value flows, for example something that must exist before an application is deployed.
>
> **Follow-up:** *Is this ordering enforced if you run only the dependent unit?* — No. It reads whatever outputs exist. Ordering is applied when you run several units together.

> [!question]- 25. What are `mock_outputs`, and what is the risk?
> They are placeholder values used when a dependency has no outputs yet, so that `validate` and `plan` can run in a new environment.
>
> ```hcl
> dependency "vpc" {
>   config_path = "../vpc"
>
>   mock_outputs = {
>     vpc_id             = "vpc-00000000000000000"
>     private_subnet_ids = ["subnet-00000000000000000"]
>   }
>   mock_outputs_allowed_terraform_commands = ["validate", "plan"]
> }
> ```
>
> Always set the allowed commands. Without it, mocks can also be used during `apply`, creating resources that point at fake IDs or failing halfway.
>
> Also remember what a mocked plan is worth: it proves the code evaluates, not that the change is correct. Data sources that look up a fake ID will still fail, and mock values of the wrong type or shape hide real errors.
>
> On first bootstrap, apply runs in dependency order, so real outputs replace the mocks by the time each dependent unit is applied.
>
> **Follow-up:** *Can a saved plan made with mocks be applied?* — It must not be. Re-plan after the dependency is applied.

> [!question]- 26. Which checks do you run on Terraform code before merge?
> Layer them from cheap to expensive.
>
> ```bash
> terraform fmt -check -recursive
> terraform validate
> tflint
> checkov -d .
> terraform test
> terraform plan -out=tfplan
> ```
>
> - `fmt` and `validate`: style and consistency. `validate` needs `init` but no cloud access.
> - `tflint`: provider-specific mistakes such as invalid instance types.
> - `checkov` or Trivy: security misconfigurations such as public buckets.
> - `terraform test` (1.6+): `run` blocks with assertions; 1.7 added provider mocking.
> - Plan review, optionally with policy as code (OPA, Sentinel) on the plan JSON.
>
> ```hcl
> run "vpc_cidr" {
>   command = plan
>   assert {
>     condition     = aws_vpc.main.cidr_block == "10.0.0.0/16"
>     error_message = "Unexpected VPC CIDR"
>   }
> }
> ```
>
> A test with `command = apply` creates real resources, so use a sandbox account.
>
> **Follow-up:** *Why is static analysis not enough?* — It cannot see API limits, permissions, name collisions or replacements. Those appear in plan or only at apply.

## Deep

> [!question]- 27. Walk me through what happens during `terraform plan`.
> Terraform loads the configuration and state, asks providers for their schemas, builds the graph, refreshes, and diffs.
>
> 1. Acquire the state lock.
> 2. Start provider processes and fetch schemas.
> 3. Parse configuration, evaluate variables and locals, and build the graph.
> 4. For each resource in state, call the provider to read the current object.
> 5. Compare the configuration with that refreshed view; the provider plans each change and says whether it requires replacement.
> 6. Output actions, optionally saved with `-out`.
>
> The refreshed values are held in memory and in the plan; a plain `plan` does not rewrite the stored state.
>
> So a plan can show changes with no code change: drift, a data source returning something new, or a provider upgrade.
>
> `-refresh=false` skips step 4. It is much faster on big states and fine for iteration, but blind to drift, so not for the final pre-apply review.
>
> **Follow-up:** *Does plan have side effects?* — It should not change infrastructure, but it runs code such as `external` data sources and uses real credentials. Treat plans from untrusted pull requests as untrusted execution.

> [!question]- 28. What is inside a state file, and what are `serial` and `lineage`?
> It is JSON (format version 4) with metadata, outputs and resources with their instances and attributes.
>
> ```json
> {
>   "version": 4,
>   "terraform_version": "1.11.0",
>   "serial": 42,
>   "lineage": "a1b2c3d4-0000-0000-0000-000000000000",
>   "outputs": {},
>   "resources": []
> }
> ```
>
> - `serial` increases each time state changes. It identifies the newer of two copies.
> - `lineage` is a unique ID given when the state is created. It identifies which history a copy belongs to.
>
> They protect `terraform state push` and saved plans: a push with a different lineage, or an older serial, is refused unless you force it.
>
> They do not protect you from pointing the backend `key` at another project's state. Terraform has no expected lineage in your code, so it reads that state and may plan to destroy everything in it.
>
> ```bash
> terraform state pull > backup.tfstate
> ```
>
> **Follow-up:** *Can you edit state by hand?* — Only as a last resort: back up, lock the pipeline, edit a pulled copy, increase `serial`, push, then verify with a plan.

> [!question]- 29. How and why would you split a large state?
> Split along ownership and change frequency, to reduce blast radius, lock contention and plan time.
>
> A common layering: network, then data stores, then cluster, then applications. Networking changes rarely and breaks everything; applications change daily.
>
> Ways to share values between states:
>
> ```hcl
> data "terraform_remote_state" "network" {
>   backend = "s3"
>   config = {
>     bucket = "example-tfstate"
>     key    = "prod/network/terraform.tfstate"
>     region = "us-east-1"
>   }
> }
> ```
>
> - `terraform_remote_state` requires read access to the **whole** state, including secrets.
> - Alternatives: provider data sources looked up by tag, or values published to a parameter store.
> - Terragrunt `dependency` blocks.
>
> Costs: cross-cutting changes need several ordered applies, and renaming an output breaks consumers only at their next plan.
>
> Keep dependencies one-directional. Two states reading each other form a cycle Terraform cannot detect, and it cannot be bootstrapped from scratch.
>
> **Follow-up:** *How do you move existing resources?* — `removed` in the old configuration plus `import` in the new one, or `state mv` on pulled state files.

> [!question]- 30. How does the plugin architecture work?
> A provider is a separate executable. Terraform core starts it as a child process and talks to it over local gRPC.
>
> ```
> terraform core ──launch──▶ provider process
>        ◀── handshake on stdout (protocol version, address)
>        ══ gRPC: schema / configure / read / plan / apply ══▶ cloud API
> ```
>
> Core knows the graph, state and planning flow. It has no built-in knowledge of `aws_instance`; it learns every resource type from the provider's schema (protocol 5 or 6).
>
> Consequences:
> - Providers are released independently of Terraform.
> - The same HCL can validate or plan differently across provider versions.
> - A provider panic appears as a plugin crash with a Go stack trace, not as a core bug. That tells you where to search for the issue.
> - Each provider configuration, including each alias, runs as its own instance, which costs memory and startup time.
>
> `init` downloads the right binary for your OS and architecture and verifies checksums and signatures.
>
> **Follow-up:** *How do you speed up `init` in CI?* — Cache plugins with `TF_PLUGIN_CACHE_DIR` or use a provider mirror.

> [!question]- 31. Who decides that a change forces replacement?
> The provider, not Terraform core. During planning it tells core which attribute changes require replacement, usually because the API cannot update that field.
>
> In the older SDK this is declared as `ForceNew`; in the plugin framework it is a plan modifier such as `RequiresReplace`. Some are conditional, depending on the old and new values.
>
> Practical results:
> - Harmless-looking edits can replace a resource: `availability_zone` on an EC2 instance, or `storage_encrypted` on an RDS instance.
> - Behaviour can change between provider versions.
> - The schema output from `terraform providers schema -json` does not reliably tell you this. The plan does: look for `# forces replacement`.
>
> Protect stateful resources with several layers: review the plan, `prevent_destroy`, cloud deletion protection, a CI policy that blocks deletes without approval, and backups.
>
> **Follow-up:** *The replacement value shows as unknown. Why?* — An upstream value is only known after apply, so the provider must assume it may differ.

> [!question]- 32. What happens at the protocol level when Terraform creates one resource?
> Core launches the provider, configures it, asks it to plan, then asks it to apply, and records the result.
>
> 1. Start the provider process and complete the handshake.
> 2. Get the schema and validate the configuration.
> 3. `ConfigureProvider`: region, credentials, assume-role.
> 4. `PlanResourceChange`: with no prior state, the provider marks computed values as unknown. That is your `(known after apply)`.
> 5. `ApplyResourceChange`: the provider calls the cloud API and returns the full new attributes.
> 6. Core records the object in state.
>
> State is persisted as the apply progresses and at the end, so an interrupted run usually keeps what already succeeded.
>
> To see the calls:
>
> ```bash
> TF_LOG=TRACE TF_LOG_PATH=trace.log terraform apply
> ```
>
> `TF_LOG_PROVIDER` and `TF_LOG_CORE` narrow it down. Trace logs can contain secrets, so clean them before sharing.
>
> **Follow-up:** *What is "Provider produced inconsistent result after apply"?* — The provider returned values that contradict its own plan. It is a provider bug; upgrade or report it.

> [!question]- 33. How does the graph handle forced replacement, and what does `create_before_destroy` change?
> A replacement is a destroy node and a create node. By default destroy happens first; `create_before_destroy` reverses the order.
>
> ```hcl
> resource "aws_launch_template" "app" {
>   name_prefix = "app-"
>   lifecycle {
>     create_before_destroy = true
>   }
> }
> ```
>
> The new order: create the new object, update dependents to point at it, then destroy the old one.
>
> Watch for:
> - **Unique names:** two objects exist at once, so use `name_prefix` or a random suffix.
> - **Quotas:** you temporarily need extra capacity.
> - **Propagation:** resources that this one depends on also get create-before-destroy behaviour, so the graph stays acyclic.
> - **Stateful resources:** a new empty database does not contain the old data.
>
> It is essential for objects that something always needs, such as certificates attached to a load balancer.
>
> **Follow-up:** *What is a "deposed" object in a plan?* — The old object left in state after create-before-destroy when its deletion failed. The next apply tries to delete it.

> [!question]- 34. What is `-target` for, and why is it discouraged?
> It limits an operation to a resource and what it depends on. It is a break-glass tool.
>
> ```bash
> terraform apply -target=module.network.aws_vpc.main
> ```
>
> Dependents are left out, so after a targeted apply the infrastructure may not match the full configuration. Problems elsewhere stay hidden until the next complete plan.
>
> Legitimate uses:
> - Recovering from a broken or partial apply.
> - Unblocking a bootstrap problem, such as `for_each` depending on a value that does not exist yet.
> - Applying an urgent fix when an unrelated resource is failing.
>
> Always follow with a full `terraform plan`.
>
> If a team needs `-target` regularly, that is a design smell: the state is too large or mixes things with different lifecycles. Split it into independently applicable units.
>
> **Follow-up:** *Is there an opposite?* — OpenTofu 1.9+ has `-exclude`. Do not assume Terraform has it; check your version.

> [!question]- 35. What is the problem with creating a Kubernetes cluster and its resources in one configuration?
> The Kubernetes provider's configuration depends on a resource that may not exist, or is about to change.
>
> ```hcl
> provider "kubernetes" {
>   host                   = aws_eks_cluster.main.endpoint
>   cluster_ca_certificate = base64decode(aws_eks_cluster.main.certificate_authority[0].data)
>   exec {
>     api_version = "client.authentication.k8s.io/v1beta1"
>     command     = "aws"
>     args        = ["eks", "get-token", "--cluster-name", aws_eks_cluster.main.name]
>   }
> }
> ```
>
> The graph orders creation correctly, but:
> - When the cluster is replaced, its endpoint becomes unknown and the provider may fall back to defaults or fail to connect.
> - Destroy can fail if access disappears before in-cluster objects are removed.
> - Some resources, such as `kubernetes_manifest`, need a reachable API at plan time.
> - Short-lived tokens can expire during a long apply; `exec` avoids that.
>
> The robust fix is two states: one for the cluster, one for what runs in it. Many teams hand the second part to GitOps.
>
> **Follow-up:** *Is it unsupported?* — It often works on first creation, but HashiCorp advises against configuring a provider from resources in the same apply.

> [!question]- 36. Explain `moved` blocks and a safe module refactor.
> A `moved` block tells Terraform that an object changed address, so it re-addresses state rather than destroying and creating.
>
> ```hcl
> moved {
>   from = aws_s3_bucket.uploads
>   to   = module.uploads.aws_s3_bucket.this
> }
> ```
>
> Process:
> 1. Move the code into the module.
> 2. Add one `moved` block per resource, including companions such as versioning and lifecycle configuration.
> 3. Run `plan`. It should list "has moved to" entries with `0 to add, 0 to destroy`.
> 4. Any change shown means a module input does not match reality. Fix it before applying.
>
> A move handles only the address. Attribute differences are still planned normally and can still force replacement.
>
> In a shared module, keep `moved` blocks for several releases, because consumers upgrade at different times. Removing one early makes an old consumer plan a destroy.
>
> **Follow-up:** *Can `moved` move objects between state files?* — No, only within one state. Across states use `removed` plus `import`.

> [!question]- 37. How does Terragrunt run a remote module, and why does `.terragrunt-cache` matter?
> It downloads the source into a cache, copies your unit's files and generated files into it, and runs Terraform there.
>
> ```
> .terragrunt-cache/<hash>/<hash>/
> ├── main.tf        # from the module
> ├── backend.tf     # generated
> └── provider.tf    # generated
> ```
>
> This happens for any `terraform.source`, local paths included.
>
> Why you care:
> - Error messages point at files in the cache, not in your unit directory.
> - To see what Terraform actually executes, look there.
> - Editing files there is pointless; they get overwritten.
> - It can grow large. It is safe to delete and will be recreated, at the cost of a new download and `init`.
>
> ```bash
> terragrunt plan --log-level debug
> rm -rf .terragrunt-cache
> ```
>
> Older releases use `--terragrunt-log-level`.
>
> Also commit the `.terraform.lock.hcl` that Terragrunt copies back into the unit directory, otherwise provider versions float.
>
> **Follow-up:** *The module tag was moved but I still get the old code. Why?* — The cache is keyed by source and version. Force a fresh download with `--source-update`, and stop moving tags.

> [!question]- 38. How does running all units work, and what happens on partial failure?
> Terragrunt discovers units under the current directory, orders them by their dependency blocks, and runs independent ones in parallel.
>
> ```bash
> terragrunt run --all plan      # older: terragrunt run-all plan
> terragrunt run --all apply
> ```
>
> If one unit fails, units depending on it are not run, while independent branches continue. There is **no transaction and no rollback**, so you can end up half-applied.
>
> Caveats:
> - `run --all apply` runs non-interactively per unit after one confirmation, so you do not review each plan.
> - `run --all plan` computes downstream plans from **current** upstream outputs, not from the pending upstream changes.
> - Ignoring dependency errors applies units on stale inputs; rarely correct.
> - `destroy` across all units runs in reverse order and is extremely destructive from a high directory.
>
> Recover by fixing the failed unit and planning again to see what remains.
>
> **Follow-up:** *How do you limit scope?* — Run from a narrower directory, or use queue include and exclude flags (`--terragrunt-include-dir` in older versions).

> [!question]- 39. How would you design a multi-account, multi-region Terragrunt hierarchy?
> Put each fact at the directory level where it is true, and let units inherit it.
>
> ```
> live/
> ├── root.hcl
> ├── prod/
> │   ├── account.hcl
> │   ├── us-east-1/
> │   │   ├── region.hcl
> │   │   ├── vpc/terragrunt.hcl
> │   │   └── eks/terragrunt.hcl
> │   └── eu-west-1/
> │       ├── region.hcl
> │       └── vpc/terragrunt.hcl
> └── staging/
> ```
>
> ```hcl
> # root.hcl
> locals {
>   account = read_terragrunt_config(find_in_parent_folders("account.hcl"))
>   region  = read_terragrunt_config(find_in_parent_folders("region.hcl"))
> }
> ```
>
> The root generates the provider from those values, with `allowed_account_ids` or an assume-role per account, and a state bucket per account in one fixed region.
>
> Adding a region means a new folder with `region.hcl` and unit files. Promotion means bumping a module `ref` in staging first, then prod.
>
> Keep nesting shallow. Heavy layers of merged config become impossible to trace.
>
> **Follow-up:** *Why separate state buckets per account?* — So non-production credentials cannot read or damage production state.

> [!question]- 40. What causes drift, and do all kinds get the same fix?
> No. There are three broad causes, each with its own remedy.
>
> | Cause | Example | Remedy |
> |---|---|---|
> | Manual change | Instance resized in the console during an incident | Restrict write access; codify or revert |
> | Another tool | A controller or security bot edits the same object | Give each object or attribute one owner |
> | Platform behaviour | Autoscaling changes capacity; managed minor upgrades | Stop managing that value continuously |
>
> Detection is just `plan`, which refreshes before diffing.
>
> Limits: Terraform only sees what it manages. A security group rule added by hand is invisible if you use separate rule resources and none describes it, and a completely unmanaged resource never appears. You need cloud inventory or audit logs for that.
>
> To find who made the change, check the audit log, for example CloudTrail. That tells you whether to fix a process or a tool.
>
> **Follow-up:** *Is every non-empty plan drift?* — No. It can also be merged code not yet applied, a new data source result or a provider upgrade.

> [!question]- 41. What does `-refresh-only` do, and when is it useful?
> It compares state with real infrastructure and, if applied, updates state only. It changes no infrastructure and does not propose changes from your HCL.
>
> ```bash
> terraform plan -refresh-only -out=refresh.tfplan
> terraform apply refresh.tfplan
> ```
>
> Useful for:
> - Answering "what changed outside Terraform?" separately from pending code changes.
> - Recording reality after an incident, or after objects were deleted outside Terraform.
> - Picking up new attributes or outputs.
>
> The key trap: it does not change your code. If HCL still says `t3.small` and you accepted `t3.large` into state, the next normal plan proposes going back to `t3.small`. To keep the change, update the HCL. Often updating the HCL and running a normal plan is all you need.
>
> Prefer it to the old `terraform refresh` command, which writes state without any review and can drop resources if credentials or region are wrong.
>
> **Follow-up:** *When is refresh-only unnecessary?* — When you intend to revert the drift; a normal apply does that.

## Scenario

> [!question]- 42. CI was killed mid-apply and now every run fails with "Error acquiring the state lock". What do you do?
> Confirm nothing is still running, unlock, then find out what was left half-done.
>
> 1. Read the error: lock ID, holder, operation, creation time.
> 2. Check that the job and runner are really gone. A cancelled job can leave a process running on a self-hosted runner. If it is alive, wait.
> 3. Check the log for how far the apply got and whether an `errored.tfstate` was written because state could not be saved. If so, it must be preserved and pushed with `terraform state push`.
> 4. Unlock:
>
> ```bash
> terraform force-unlock <LOCK_ID>
> ```
>
> 5. Run `terraform plan`. Objects created but not recorded in state show as `+` and may collide on apply. Import them.
> 6. Check for tainted or half-provisioned resources.
>
> Prevention: graceful termination with enough timeout so Terraform can stop cleanly (the first interrupt lets it finish current operations), serialise applies per state with a CI resource group or concurrency key, and do not auto-cancel apply jobs.
>
> **Follow-up:** *Would `-lock=false` be a workaround?* — No. It removes the protection and risks corrupting state.

> [!question]- 43. A plan shows your production database will be replaced. You only meant to change a tag. What now?
> Do not apply. Find the attribute marked `# forces replacement` and trace why it changed.
>
> ```bash
> terraform plan -out=tfplan
> terraform show -json tfplan \
>   | jq '.resource_changes[] | select(.change.actions | index("delete"))
>         | {address, replace_paths: .change.replace_paths}'
> ```
>
> Likely causes:
> - Someone else's merged change is riding along.
> - A module or provider upgrade changed a name or default.
> - The real resource drifted on an immutable attribute, for example it was restored from a snapshot.
> - A data source or upstream output became unknown or changed.
>
> Fix according to cause: pin back the version, align HCL with reality, use `moved` for an address change, or `ignore_changes` for a value owned elsewhere. Plan again until only the tag update remains.
>
> If replacement is genuinely needed, plan it as a migration: snapshot, tested restore, cutover window.
>
> Prevention: `prevent_destroy`, deletion protection, and a CI gate that requires extra approval for deletes on stateful types.

> [!question]- 44. Someone ran `terraform state rm` on a live resource by mistake. How do you recover?
> The object still exists; Terraform has only forgotten it. Stop applies, then re-attach it.
>
> 1. Pause the pipeline so no apply tries to create a duplicate.
> 2. Find the real object ID in the cloud console or an earlier state version.
> 3. Re-import:
>
> ```hcl
> import {
>   to = aws_instance.web
>   id = "i-0123456789abcdef0"
> }
> ```
>
> 4. Plan. Expect an import and no other changes. Check related entries, because removing a module address drops everything inside it.
>
> Alternative: restore the previous state version from backend versioning. Only do that if no other apply happened since, otherwise you lose those records. It needs `state push` care because the older serial is rejected without `-force`.
>
> If an apply already ran, check for a duplicate object and remove the unwanted one deliberately.
>
> Prevention: use reviewed `removed` blocks instead of CLI removal, restrict direct state access to a break-glass role, keep versioning on.

> [!question]- 45. The state file is corrupted or was deleted. What is your recovery plan?
> Restore the last good version from backend history; rebuild by import only if there is none.
>
> 1. Freeze all applies.
> 2. With S3 versioning:
>
> ```bash
> aws s3api list-object-versions --bucket example-tfstate \
>   --prefix prod/network/terraform.tfstate
> aws s3api get-object --bucket example-tfstate \
>   --key prod/network/terraform.tfstate \
>   --version-id <ID> restored.tfstate
> ```
>
> A deleted object has a delete marker; removing the marker brings it back.
>
> 3. Inspect the copy, then restore it. If you use DynamoDB locking, its digest entry may need updating after restoring the object directly.
> 4. Run `plan`. Differences are changes made since that version; import or reconcile them.
>
> With no backup: inventory the resources from tags, audit logs and the cloud API, then write `import` blocks, one state at a time, until plans are clean.
>
> Prevention: versioning, restricted delete permissions, replication for critical states, small states, and a rehearsed restore.

> [!question]- 46. A scheduled drift job shows an ASG's `desired_capacity` changing from 3 to 4 every few hours. How do you handle it?
> This is the autoscaler doing its job. Stop managing the live value in Terraform.
>
> Diagnosis: the plan shows `desired_capacity = 3 -> 4`, meaning reality is 3 and the code says 4. Scaling activity history confirms the policy changed it.
>
> Both obvious fixes are wrong:
> - Applying forces capacity back to 4 and fights the scaling policy, possibly under load.
> - Accepting 3 into state or code is out of date at the next scaling event.
>
> ```hcl
> resource "aws_autoscaling_group" "app" {
>   min_size         = 2
>   max_size         = 10
>   desired_capacity = 4   # used at creation only
>
>   lifecycle {
>     ignore_changes = [desired_capacity]
>   }
> }
> ```
>
> Then confirm the next plan is empty. Min, max and everything else remain managed.
>
> Use an explicit attribute list, never `all`.
>
> **Follow-up:** *Where else does this apply?* — Kubernetes replicas under an HPA, tags added by a platform tool, and temporary policy attachments owned by an access workflow.

> [!question]- 47. Someone fixed an incident by editing a security group in the console. The next plan wants to revert it. What do you do?
> Do not apply blindly. Decide whether the change should stay, then make the code agree.
>
> 1. Make sure no automatic pipeline will apply and re-trigger the incident.
> 2. Read the diff and confirm with the person or the audit log what was changed and why.
> 3. If the change is correct: add it to HCL, open a review, and check the plan is empty. If the rule was created as a separate object and you manage rules as separate resources, import it.
> 4. If it was temporary or wrong: apply the existing code to revert, after confirming the incident is over.
>
> `-refresh-only` helps you see the drift in isolation, but by itself it does not stop the next plan from reverting.
>
> Note that standalone rule resources will not even show an extra manual rule, so also check the cloud side.
>
> Prevention: read-only console access by default, a logged break-glass role, scheduled drift detection, and a post-incident task to codify every manual change.

> [!question]- 48. Design a CI/CD pipeline for Terraform.
> Check and plan on merge requests, apply the reviewed plan after approval, and serialise per state.
>
> 1. `fmt`, `validate`, `tflint`, security scan, tests.
> 2. `init -lockfile=readonly` and `plan -out=tfplan`; publish a readable summary on the merge request.
> 3. Policy check on the plan JSON; extra approval for destroys.
> 4. Manual approval for production.
> 5. `apply tfplan`.
> 6. Scheduled drift plan against the applied branch with `-detailed-exitcode` (0 no changes, 1 error, 2 changes).
>
> Security:
> - Short-lived credentials through OIDC, no static keys.
> - A read-mostly role for plan and a separate write role for apply, available only on protected branches.
> - Plan files and logs can contain secrets: restrict artifacts and expire them.
> - Plans execute code, so do not give forks privileged credentials.
>
> In monorepos, run only units affected by the change, including units that use a changed module.
>
> **Follow-up:** *Apply before or after merge?* — After is simpler and keeps the main branch as truth; before (Atlantis style) avoids merging code that fails to apply, but needs locking between open requests.

> [!question]- 49. A routine module upgrade produces an unexpected replacement of a database parameter group. Walk me through it.
> Stop, identify the cause in the module, roll back the version, then adopt it deliberately.
>
> Scenario: the constraint is `~> 3.4`, and `init -upgrade` picks 3.5.0. It was meant to add one optional variable, but it also changed how the parameter group is named, and the name forces replacement.
>
> 1. Read the plan: `-/+ ... aws_db_parameter_group ... # forces replacement`.
> 2. Compare module versions and the changelog.
> 3. Assess impact: replacing or reassigning a parameter group can require a database reboot, and deletion fails while it is in use.
> 4. Set `version = "3.4.4"` (the last good release), run `init -upgrade`, and confirm a clean plan.
> 5. Test 3.5.0 in a sandbox, then schedule it in a maintenance window.
>
> `-upgrade` upgrades everything within constraints, so review the lock file diff too.
>
> Prevention: exact pins for internal modules, automated upgrade requests that show a plan, staged promotion, and module authors treating any forced replacement as a major release.

> [!question]- 50. `terragrunt run --all plan` on a brand-new environment fails because VPC outputs do not exist. How do you fix it?
> The EKS unit depends on outputs from a VPC that has never been applied. Either mock them for planning or apply in layers.
>
> ```hcl
> dependency "vpc" {
>   config_path = "../vpc"
>   mock_outputs = {
>     vpc_id             = "vpc-00000000000000000"
>     private_subnet_ids = ["subnet-00000000000000000"]
>   }
>   mock_outputs_allowed_terraform_commands = ["validate", "plan"]
> }
> ```
>
> Checks if it still fails:
> - Are mock keys and types the same as the real outputs?
> - Does the module use a data source that queries the fake ID? Pass the value in instead, or apply the VPC first.
> - Is `config_path` correct?
> - For an existing environment: does the dependency define that output, and was it applied since the output was added?
>
> Then apply in dependency order: VPC first, re-plan EKS with real values, and review.
>
> Never allow mocks for `apply`.

> [!question]- 51. Plan takes 20 minutes. How do you make it faster?
> Measure first, then reduce the number of API calls per run, mainly by splitting state.
>
> Diagnose:
> - How many objects? `terraform state list | wc -l`.
> - Where is time spent? Timestamps with `TF_LOG=DEBUG`; look for throttling and retries.
> - Is it `init`, data sources, refresh, or Terragrunt fetching dependency outputs?
>
> Fixes, biggest first:
> 1. Split the state by layer, service or team.
> 2. Remove unnecessary data sources, especially ones repeated inside every module instance.
> 3. Cache providers and modules in CI.
> 4. Tune `-parallelism` carefully; if the API is already throttling, raising it makes things worse.
> 5. Use `-refresh=false` for local iteration only, keeping a full refresh before apply and in drift jobs.
> 6. In Terragrunt, run only affected units and consider fetching dependency outputs directly from state.
>
> Avoid making `-target` the routine answer. It hides problems and leaves changes unevaluated.
>
> **Follow-up:** *What is a reasonable state size?* — There is no fixed limit; split when plan time, lock contention or blast radius start to hurt.
