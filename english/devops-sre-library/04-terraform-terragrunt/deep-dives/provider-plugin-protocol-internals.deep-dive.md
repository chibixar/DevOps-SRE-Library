
# Deep Dive: Provider Plugin Protocol Internals

## A Provider Is a Separate Binary, Not Library Code

A Terraform provider is a standalone, compiled executable (e.g. `terraform-provider-aws_v5.31.0_x5`) — it is not linked into the Terraform core binary at all.

- **No direct SDK calls** — when Terraform core needs to perform an operation against AWS, it launches the provider binary as a **child process** and communicates with it over a local **gRPC** connection.
- **Protocol history** — net/rpc in Terraform 0.11 and earlier; gRPC since the plugin protocol version 5/6 era in modern Terraform.
- **Shared architecture** — the same core design HashiCorp uses across its plugin-based tools (Vault plugins, Packer plugins).

| Design benefit | Effect |
|---|---|
| Language-agnostic | Providers can be written in any language with gRPC support |
| Independent release | Versioned and released entirely independently of Terraform core's own release cadence |
| Crash isolation | A provider panic doesn't crash Terraform core itself — it surfaces as an RPC error |

```
terraform (core) ──launch──▶ terraform-provider-aws (child process)
       ◀──── handshake line on stdout (protocol version, socket/port)
       ════ gRPC ════▶ schema / configure / plan / apply RPCs ──▶ AWS API
```

**Why this matters:**

- **Real executables** — `terraform init` produces a `.terraform/providers/` directory containing actual downloaded binaries; `file .terraform/providers/registry.terraform.io/hashicorp/aws/5.31.0/*/terraform-provider-aws_v5.31.0_x5` reports a real ELF/PE/Mach-O binary.
- **Distinct crash signature** — a provider crash during `apply` shows up as a separate-process-style error (sometimes literally a Go panic stack trace from the provider's own binary), not a Terraform-core stack trace.

> **Key insight:** recognizing this distinction quickly during an incident (Terraform core bug or provider bug?) decides whether the next step is the Terraform core changelog or the specific provider's GitHub issues.

---

## Schema Negotiation at Startup

When Terraform core launches a provider process, the very first RPC exchange is a **schema request**. The provider responds with a complete, machine-readable description of every resource type, data source, and its own configuration block:

- every attribute's name and type;
- whether it's required/optional/computed;
- whether it is sensitive, deprecated or write-only.

Terraform core has **no built-in knowledge of `aws_instance`'s attributes** baked into its own binary; it learns the entire shape of every resource type dynamically, at the start of each run, by asking the provider. The schema does not say which changes force replacement.

```bash
terraform providers schema -json | jq '.provider_schemas."registry.terraform.io/hashicorp/aws".resource_schemas.aws_instance.block.attributes.instance_type'
```

**Gotcha:** HCL's static-looking resource blocks (`resource "aws_instance" "web" { instance_type = "t3.micro" }`) are not statically validated against a compiled-in schema.

- `terraform validate`'s knowledge of what attributes `aws_instance` accepts depends entirely on which provider version is currently installed.
- Validation and plan output can differ across provider versions for the *exact same HCL* if an attribute was renamed, deprecated, or had its required/optional status change between releases.
- This is the practical reason provider version pinning (`required_providers` with a version constraint, plus a committed `.terraform.lock.hcl`) matters for reproducibility, independent of any actual infrastructure change.

---

## Why `terraform init` Downloads Provider Binaries

`terraform init`, for each `required_providers` entry:

1. Resolves it against the Terraform Registry (or a configured private/mirror registry).
2. Selects a specific version satisfying the configured constraint.
3. Downloads the OS/architecture-matched binary.
4. Verifies its cryptographic signature against HashiCorp's (or the publisher's) published public key.
5. Records the exact resolved version and checksums in `.terraform.lock.hcl`.

```hcl
# .terraform.lock.hcl (generated, should be committed)
provider "registry.terraform.io/hashicorp/aws" {
  version     = "5.31.0"
  constraints = "~> 5.0"
  hashes = [
    "h1:abc123...",
    "zh:def456...",
  ]
}
```

**Why this matters:** the lock file pins the *exact resolved version* separately from the *constraint* expressed in `required_providers`.

- **Without a committed lock file** — two engineers both satisfying `~> 5.0` could resolve to different patch versions (5.1.0 vs 5.31.0) released weeks apart, each potentially carrying provider-level bug fixes or behavior changes that produce a different plan for identical HCL.
- **Same problem as modules** — functionally identical in spirit to the module-versioning drift problem in `terraform-module-versioning-strategies.deep-dive.md`.

| | Providers | Modules |
|---|---|---|
| Built-in lock mechanism | Yes — `.terraform.lock.hcl` | None — no equivalent automatic lock file for module source pinning |
| Pinning discipline | Automatic once the lock file is committed | Manual — explicit `ref=`/`version=` pins |

---

## CRUD Operations: What a Provider Actually Implements

Each resource type a provider exposes implements (at minimum) four lifecycle functions the provider's internal SDK (the modern `terraform-plugin-framework`, or the older `terraform-plugin-sdk/v2`) maps onto the gRPC protocol's operations:

| Function | Invoked when | Responsibility |
|---|---|---|
| Create | A planned resource doesn't yet exist in state | Call the target API to create the resource, return the full set of resulting attributes (including API-computed ones like generated IDs) |
| Read | Refresh step of `plan`, and after Create/Update | Call the target API to fetch current real-world attributes for a resource already in state, used to detect drift |
| Update | A planned in-place attribute change | Call the target API's update operation(s); some providers must perform several underlying API calls (e.g. one per changed attribute) to satisfy a single Terraform-level Update |
| Delete | A planned destroy | Call the target API to remove the resource |

The provider also decides, per attribute, whether a change **forces replacement** (`ForceNew` in SDKv2, a `RequiresReplace` plan modifier in the plugin framework) and reports it in the `PlanResourceChange` response, not in the schema:

- **Provider-authored metadata** — not something Terraform core infers generically.
- **Why an author marks it** — the underlying API has no update operation for that specific field.
- **Consequence** — the root cause behind `terraform-terragrunt.md`'s gotcha about unexpected destroy+recreate from seemingly innocuous attribute changes.

> **Key insight:** replacement behavior is a provider decision made in that resource's code by its author, not something Terraform core decides generically per attribute type.

---

## Worked Example: Tracing `terraform apply` for One Resource at the Protocol Level

**Setup**: a single new `aws_security_group_rule` resource added to otherwise-unchanged HCL, applied via `terraform apply`.

**Step 1 — process launch and handshake**:

- Terraform core launches `terraform-provider-aws` as a subprocess (already downloaded from a prior `init`).
- The provider writes a handshake line to its stdout with the negotiated plugin protocol version and the local gRPC socket/port it's listening on.
- Terraform core reads this line and establishes the gRPC connection.

**Step 2 — `ConfigureProvider` RPC**:

- Terraform core sends the provider's own configuration block (region, credentials-related settings, assume-role config if present) as a single RPC call.
- An invalid region string or a credentials problem (if detectable at configure time rather than lazily on first real API call) surfaces here as a provider configuration error, before any resource-level RPC is attempted.

**Step 3 — `PlanResourceChange` RPC for the new resource**:

- Terraform core sends the proposed resource's HCL-derived configuration (no prior state exists, since it's new).
- The provider's plan logic marks any computed/unknown attributes (e.g. the rule's own generated ID, not yet known pre-creation) as "unknown until apply" in its RPC response.
- This unknown-value marking is exactly what produces the `(known after apply)` placeholder in human-readable `plan` output.

**Step 4 — `ApplyResourceChange` RPC (Create path)**:

- During the actual `apply`, Terraform core sends an `ApplyResourceChange` RPC for this resource.
- The provider's Create function translates the HCL-derived attributes into an actual AWS SDK call (`ec2:AuthorizeSecurityGroupIngress` under the hood for an ingress rule).
- It receives the API response and returns the fully-resolved attribute set (including the now-known rule identifier) back over the RPC response.

**Step 5 — state write**:

- Terraform core writes the resulting attributes into the in-memory state representation.
- That state is persisted to the backend periodically during the apply (remote backends: no more often than every 20 seconds by default, see `TF_STATE_PERSIST_INTERVAL`) and at the end — not necessarily after every single resource.
- Logically, each resource's post-apply state is tracked incrementally as the graph walk proceeds — which is why a `Ctrl+C`-interrupted apply can leave already-applied resources correctly reflected in state even though the overall `apply` never "completed".

**Why this matters:** every step above is a real, inspectable RPC boundary.

- `TF_LOG=trace terraform apply` shows the RPC calls and the provider's own logs; providers built on `terraform-plugin-go` also dump the raw request/response payloads to files when `TF_LOG_SDK_PROTO_DATA_DIR` is set (they can contain secrets).
- It is the correct escalation path when a plan/apply looks like a provider bug (an attribute silently reverting, an unexpected forced replacement) rather than a configuration mistake.
- Comparing the HCL-derived request payload against the provider's actual response definitively locates whether the discrepancy originates in Terraform core's graph/diff logic or in the provider's own Create/Read/Update implementation.

```bash
TF_LOG=trace TF_LOG_PATH=trace.log terraform apply
grep -A5 "PlanResourceChange" trace.log   # find the plan RPC for a specific resource in the log
```

---

## Gotchas

- **Provider panic under Terragrunt** — a crash during a long `run --all apply` (see `terragrunt-dry-dependency-patterns.deep-dive.md`) surfaces as a failure of that one module's apply, not a crash of the overall Terragrunt process.
  - Consistent with the per-resource RPC isolation described above.
  - Easy to misread as "Terragrunt broke" rather than "this one provider process crashed for this one module."
- **Aliased providers are separate processes** — multiple provider configurations (aliasing, per `terraform-terragrunt.md`'s gotcha) correspond to **multiple independent launched instances of the same provider binary**, each with its own `ConfigureProvider` call and its own gRPC connection.
  - Aliasing is not a lightweight in-process context switch — it's genuinely N separate provider processes for N provider configurations.
  - Hence a configuration with many aliased providers has a real (if usually small) added process-startup overhead on every `init`/`plan`/`apply`.
