
# Deep Dive: Drift Detection & Remediation

## How Drift Actually Happens

Drift is any divergence between Terraform's state (what Terraform believes is true about a resource) and the resource's actual real-world configuration, arising from exactly three root causes:

1. **Manual out-of-band changes**: someone modifies a resource directly via the console, CLI, or another automation tool without going through the Terraform configuration that's supposed to own it — the most common cause, usually during an incident ("just bump the instance size right now, we'll fix the Terraform later") or by an engineer unfamiliar with which resources are Terraform-managed.
2. **Another tool managing (or partially managing) the same resource**: a separate automation system changes attributes Terraform also tracks, outside Terraform's own apply cycle. Typical actors:
   - a Kubernetes operator that mutates an AWS resource via a controller;
   - a security tool that auto-remediates a misconfigured security group;
   - a different team's Terraform configuration that happens to touch an overlapping resource.
3. **Provider-side autonomous/self-healing changes**: the cloud platform itself changes a resource's attributes without any external actor requesting it. Examples:
   - an Auto Scaling Group's own scaling activity changing its `desired_capacity` — the canonical example (covered in the worked example below);
   - an RDS engine minor-version auto-upgrade during a maintenance window;
   - an AMI resolving to a newer ID on a subsequent `data` source read if pinned to a `most_recent` filter rather than a fixed ID.

**Why this matters:** these three causes require different remediation philosophies.

| Cause | Nature of the problem | Remediation |
|---|---|---|
| (1) Manual out-of-band change | Process/discipline | Access restriction and culture |
| (2) Another tool on the same resource | Ownership boundary | Clarify which tool is authoritative for which attributes (or resource altogether) |
| (3) Provider-side autonomous change | Often not a "problem" to prevent at all — expected interaction between Terraform's static desired-state model and a resource type *designed* to change its own state dynamically | Exclude the attribute (see worked example) |

> **Key insight:** conflating (3) with (1)/(2) leads to the common mistake of trying to "lock down" an ASG's capacity via Terraform in a way that fights its own intended scaling behavior.

---

## `terraform plan` as the Detection Mechanism

As established in `state-internals-locking.deep-dive.md`, `plan` performs a refresh step by default — querying the provider's current real-world attributes for every tracked resource — before computing the diff against desired configuration.

- **No separate scanner** — this refresh step is drift detection's actual underlying mechanism; there's no "drift scanner" distinct from `plan` itself.
- **Standard pipeline pattern** — a scheduled CI pipeline running nothing more exotic than `terraform plan` on a cron schedule, with `-detailed-exitcode` to distinguish "no changes" from "changes present" programmatically:

```bash
terraform plan -detailed-exitcode
# exit code 0 = no changes (no drift, no pending config changes)
# exit code 1 = error
# exit code 2 = changes present (drift and/or unapplied config changes — plan alone cannot distinguish which)
```

```yaml
# scheduled CI job (conceptual)
schedule: "0 */6 * * *"
script:
  - terraform init
  - terraform plan -detailed-exitcode -out=drift.tfplan || EXIT=$?
  - if [ "$EXIT" = "2" ]; then notify-slack "Drift or pending changes detected in prod/network"; elif [ -n "$EXIT" ]; then exit "$EXIT"; fi
```

**Gotcha:** exit code 2 conflates two genuinely different situations a scheduled drift-detection job cannot distinguish on its own:

- "the real infrastructure drifted away from an unchanged configuration", vs
- "a legitimate HCL change was merged but simply hasn't been applied yet."

A noisy pipeline that fires on every routine, already-planned-but-not-yet-applied change trains responders to ignore its alerts — precisely the wrong outcome for a tool meant to catch unexpected drift.

> **Key insight:** run drift-detection pipelines against the **currently-deployed, already-applied** branch/ref specifically (not against an arbitrary feature branch with unapplied changes) to keep the signal meaningful.

---

## `-refresh-only`: Inspecting Drift Without Proposing to Fix It

```bash
terraform plan -refresh-only -out=refresh.tfplan
terraform apply refresh.tfplan    # updates STATE to match real-world values; does not touch real infrastructure at all
```

- **What it computes** — exactly what the refresh step alone would change in state, **without** also computing a diff against the HCL configuration.
- **Question it answers** — "what has drifted" in isolation, separate from "what would plan normally propose to do about it."
- **What applying it does** — updates state to match the now-observed real values and nothing else.
- **Role** — the mechanism for the "update state to match reality" branch of the reconciliation decision below, performed explicitly and reviewably rather than as a side effect of an unrelated `apply`.

---

## The Harder Problem: Reconcile State-to-Match-Reality, or Reality-to-Match-Config?

Detecting drift is the easy half; deciding **which direction to reconcile it** is the genuinely hard, context-dependent half, and conflating the two options is a common mistake:

| Reconcile by... | Mechanism | Appropriate when |
|---|---|---|
| Updating state to match reality | `-refresh-only` apply, or occasionally a manual state edit | The out-of-band change was itself correct/intentional and should become the new desired state going forward (requires also updating the HCL to match, or the next normal `plan` will immediately propose reverting it again) |
| Re-applying to force reality back to declared config | Normal `terraform apply` | The out-of-band change was a mistake, an unauthorized/unreviewed change, or a transient condition that should not persist |

**Why this matters:** `-refresh-only` alone only solves half of the "accept the drift" path — updating state without also updating the HCL to describe the same new value creates a trap:

1. State now matches reality.
2. The next ordinary `plan` compares the unchanged HCL with the refreshed values.
3. The HCL still holds the old value, so that very `plan` proposes reverting the change.
4. A routine `apply` then undoes the change you had decided to keep.

> **Key insight:** the durable fix for "we've decided to accept this change" is always updating the HCL itself to describe the new desired value — `-refresh-only` is a tool for safely inspecting and provisionally aligning state in order to reason about the situation, not a substitute for updating the actual source of truth.

---

## Worked Example: Drift from an Auto-Scaling Action

**Scenario**:

- **Config** — an `aws_autoscaling_group` resource defined in Terraform with `desired_capacity = 4`, `min_size = 2`, `max_size = 10`, plus a CloudWatch-alarm-driven target-tracking scaling policy in the same configuration.
- **Afternoon** — over a traffic-heavy afternoon, the scaling policy correctly drives `desired_capacity` up to 8 to absorb load.
- **Evening** — as load subsides, the policy scales it back down to 3 — a value that happens to differ from the HCL's declared `desired_capacity = 4`.

**Step 1 — the next scheduled drift-detection `plan` run** shows:

```
~ resource "aws_autoscaling_group" "app" {
      ~ desired_capacity = 3 -> 4
    }
```

A naive, purely mechanical interpretation would call this "drift" requiring remediation — but it is not drift in any problematic sense:

- it's the scaling policy doing exactly its designed job;
- the "divergence" from `desired_capacity = 4` is an expected, ongoing, hour-to-hour condition for any ASG with dynamic scaling enabled, not a one-time event to reconcile.

**Step 2 — identify the correct reconciliation approach, which is neither of the two generic options above**:

| Generic option | Why it's wrong here |
|---|---|
| Apply the config (force `desired_capacity` back to 4) | Fights the scaling policy's legitimate decision — potentially under-provisioning if load is still elevated when the pipeline runs, or causing an immediate, pointless scale event back toward 4 followed by the policy scaling it again shortly after — pure churn with no benefit |
| `-refresh-only` apply to "accept" 3 as the new state | Does not help — state records 3, but the HCL still says 4, so the next normal `plan` proposes 3 -> 4 again |

**Step 3 — the actual correct fix is a configuration-level change, not a state-level or apply-level one**:

- `desired_capacity` should not be managed as a Terraform-declared fixed value at all for any ASG with an active dynamic scaling policy.
- The AWS provider's own `aws_autoscaling_group` documentation calls out the `lifecycle { ignore_changes = [desired_capacity] }` pattern for this.
- It excludes that one attribute from the drift comparison entirely, while still fully managing every other attribute of the ASG (min/max size, launch template, subnets, tags) normally:

```hcl
resource "aws_autoscaling_group" "app" {
  min_size         = 2
  max_size         = 10
  desired_capacity = 4   # only meaningful as the INITIAL value when the ASG is first created

  lifecycle {
    ignore_changes = [desired_capacity]
  }
}
```

**Step 4 — verify the fix resolves the false-positive drift permanently**:

- **Diff** — subsequent `plan` runs no longer surface `desired_capacity` changes caused by the scaling policy's normal operation at all.
- **Creation** — the attribute is still set once at resource creation; the HCL's declared value remains meaningful as that initial baseline (useful for e.g. a fresh environment bootstrap where no scaling history yet exists).
- **Ownership** — it is permanently excluded from the ongoing diff/reconciliation comparison, correctly reflecting that its real-time value is intentionally owned by the scaling policy, not by the static configuration.

**Why this matters:** "detect drift, then decide reconcile-to-state vs reconcile-to-config" is an incomplete mental model for a meaningful class of real-world drift.

- **Drift by design** — some attributes drift perpetually and intentionally, because a different control loop (an Auto Scaling policy, here) is the legitimate, ongoing authority over that attribute's real-time value.
- **Correct fix** — neither generic reconciliation direction, but a **configuration-level exclusion** that stops treating the attribute as something Terraform's desired-state model should govern continuously at all.

Attributes that commonly fall into this category:

| Attribute | Legitimate external owner |
|---|---|
| ASG `desired_capacity` | Active scaling policies |
| Security group rules (occasionally) | A separate security-automation tool that legitimately needs to add short-lived rules |
| IAM role's attached policies | A separate access-request workflow that attaches temporary ones |

> **Key insight:** telling these apart from attributes genuinely supposed to be static and Terraform-owned is the core judgment call this entire topic depends on — it requires understanding the full system of tools touching a given resource, not just reading Terraform's diff output in isolation.

---

## Gotchas

- `ignore_changes` is a blunt instrument when set to `all` rather than an explicit attribute list — `ignore_changes = all` silences drift detection for the *entire* resource, not just the one attribute genuinely owned elsewhere, meaning a real, unrelated, unintended manual change to that same resource would also be silently ignored going forward with no alert at all; always prefer the explicit per-attribute list form shown above.
- **Plan-only pipelines decay** — a scheduled drift-detection pipeline that only runs `plan` (never alerting a human to review the specific diff content) tends to decay into noise or blind trust over time.
  - The valuable version pipes the plan's diff into a reviewable notification (not just a binary "drift: yes/no" signal) so a human can apply exactly the Step 2/3 judgment above.
  - Silently auto-applying either direction, blindly automated end to end, risks exactly the fight-the-legitimate-owner outcome the worked example describes.
- **Provider-side auto-upgrades** (e.g. an RDS engine minor version bumping itself during an AWS-initiated maintenance window) produce the same shape of false-positive drift as the ASG example.
  - Standard fix — the same pattern, `ignore_changes` on the specific `engine_version` attribute.
  - Applies only if the team has deliberately opted into AWS-managed minor-version auto-upgrades rather than pinning and manually controlling engine version through Terraform.
