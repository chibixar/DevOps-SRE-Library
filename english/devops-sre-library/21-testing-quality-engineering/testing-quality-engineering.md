# Testing & Quality Engineering

## Table of Contents
- [The Testing Pyramid Applied to Infrastructure](#the-testing-pyramid-applied-to-infrastructure)
- [Contract Testing](#contract-testing)
- [Testing Infrastructure as Code](#testing-infrastructure-as-code)
- [Load & Performance Testing](#load--performance-testing)
- [Chaos Engineering](#chaos-engineering)
- [Game Days](#game-days)
- [Feature Flags as a Testing & Release Tool](#feature-flags-as-a-testing--release-tool)
- [Common Production Failure Patterns](#common-production-failure-patterns)

---

## The Testing Pyramid Applied to Infrastructure

```
        /\
       /E2E\        <- few, slow, expensive, high-fidelity, brittle
      /------\
     /  Integ. \    <- moderate count, test real interactions between components
    /------------\
   /     Unit      \ <- many, fast, cheap, test a single unit in isolation
  /------------------\
```

| Layer | What it verifies | Speed | Typical infra-world example |
|---|---|---|---|
| Unit | A single function/module's logic in isolation | Milliseconds, thousands can run per CI build | A Terraform module's variable validation logic, a Python automation script's parsing function |
| Integration | Real interaction between two or more components | Seconds to minutes | A Helm chart renders correctly and passes `kubeconform`/schema validation; an IaC module actually provisions (in a sandbox account) and its outputs are correct |
| End-to-end | The full system behaves correctly from an external, user-facing perspective | Minutes, often the slowest and flakiest tier | A synthetic transaction against a staging environment exercising the real deployed stack |

> **Gotcha:** infrastructure/platform teams frequently invert this pyramid — heavy reliance on slow, manual, or E2E-only validation ("deploy to staging and look at it") — because unit-testing infrastructure code feels unnatural compared to application code.
>
> - **Same economics apply** — a fast, cheap unit test catching a Terraform variable validation bug in CI (seconds) is strictly better than discovering it during a 20-minute `apply` against a shared environment.
> - **Why IaC tooling exists** — this gap is why dedicated IaC testing tooling (see below) exists, rather than relying on "test in the next environment up."

---

## Contract Testing

Contract testing verifies that two independently-deployed services agree on the shape of the interface between them, without either side running the other's full implementation during testing.

- **Consumer** — records the specific requests/responses it actually depends on (a "pact").
- **Provider** — its test suite replays those recorded interactions against its own real implementation to verify it still satisfies them.

```
Consumer-driven contract testing flow:
1. Consumer team writes a test against a mock of the provider, generating a "pact" file
   (the exact request shape expected, and response shape required).
2. Pact file is published to a shared broker.
3. Provider team's CI pipeline fetches all pacts naming it as a provider and replays
   them against the REAL provider implementation (not a mock) — verifying the
   provider actually satisfies every consumer's recorded expectations.
4. A breaking change fails pact verification, even if the consumer team knows nothing about it.
   Blocking the deploy needs a gate: a required verification job plus `can-i-deploy`.
```

Contract testing targets the gap between the other two layers:

| Test type | Proves interoperability? | Downside |
|---|---|---|
| Unit tests | No — each service tests itself in isolation | Proves nothing about actual interoperability |
| Contract tests | Yes, per recorded interaction | Requires cross-team process adoption |
| Full E2E tests | Yes | Slow, require both services deployed together, often owned by neither team specifically |

> **Gotcha:** contract testing is a common, underused middle layer precisely because it requires cross-team process adoption (a shared broker, both teams' CI pipelines participating) — not a technical decision one team can make unilaterally.
>
> - Partial adoption (only the consumer team participates, provider never runs verification) provides none of the safety guarantee.
> - An unverified pact is just documentation, not a tested contract.

---

## Testing Infrastructure as Code

```bash
terraform validate                    # syntax/internal consistency, no provider calls
terraform plan -out=tfplan             # shows the exact diff before apply — the most basic IaC "test"
tflint                                 # linting: unused variables, provider-specific best-practice violations
checkov -d . --framework terraform     # policy/security misconfiguration scanning (see 11-security)
go test -v -timeout 30m ./test/...     # Terratest (a Go library, not a CLI): provisions real infra in a sandbox, asserts, destroys it
```

**Terratest's distinct value** — unlike static analysis (`validate`/`tflint`/`checkov`, which never actually provision anything):

1. Performs a genuine `apply` against a real (typically short-lived, sandboxed) cloud account.
2. Asserts against the *actual* resulting infrastructure, not just the plan's stated intent.
3. Tears it down.

- **Bug class it catches** — a plan looks correct but the provisioned resource behaves differently, e.g. a misconfigured security group that *looks* right in the plan output but doesn't actually permit the intended traffic.

```go
// Simplified Terratest v2 pattern (modules/terraform/v2; the non-Context helpers were removed)
func TestVpcModule(t *testing.T) {
    terraformOptions := &terraform.Options{TerraformDir: "../examples/vpc"}
    defer terraform.DestroyContext(t, t.Context(), terraformOptions)  // runs on assertion failure; NOT on `go test` timeout or a killed runner
    terraform.InitAndApplyContext(t, t.Context(), terraformOptions)
    vpcId := terraform.OutputContext(t, t.Context(), terraformOptions, "vpc_id")
    assert.Regexp(t, "^vpc-", vpcId)
}
```

> **Gotcha:** Terratest-style "really provision it" testing has a real cost — actual cloud spend per run, slower feedback than static analysis, and careful sandbox account isolation to avoid colliding with real infrastructure.
>
> - **Use it for** — the modules/changes that genuinely warrant it: a new, widely-reused module; a change to critical networking logic.
> - **Not a replacement** — fast `validate`/`tflint`/`checkov` checks should still run on every single change.
> - **Principle** — the same fast-cheap-first layering as the general testing pyramid.

---

## Load & Performance Testing

(Full methodology, tool comparison, and a worked example in the dedicated deep-dive.)

```bash
# k6 — scriptable load test, JavaScript-based
k6 run --vus 100 --duration 30s load-test.js
```

```javascript
import http from 'k6/http';
import { check, sleep } from 'k6';

export const options = {
  stages: [
    { duration: '2m', target: 100 },   // ramp up
    { duration: '5m', target: 100 },   // sustained load
    { duration: '2m', target: 0 },     // ramp down
  ],
  thresholds: {
    http_req_duration: ['p(95)<500'],  // fail the test if p95 exceeds 500ms
  },
};

export default function () {
  const res = http.get('https://staging.example.com/api/orders');
  check(res, { 'status is 200': (r) => r.status === 200 });
  sleep(1);
}
```

> **Gotcha:** a load test that only reports average response time hides the tail latency that actually determines real-world user experience (see `09-observability`'s percentile coverage).
>
> - **Gate on percentiles** — p95/p99 thresholds, not averages, should decide whether a load test "passes."
> - **Non-representative staging** — a run against an environment provisioned differently from production (smaller instance sizes, no realistic data volume) can be confidently wrong in either direction, not just imprecise.

---

## Chaos Engineering

(Full principles, tooling comparison, and a worked game-day scenario in the dedicated deep-dive.)

Chaos engineering deliberately injects failure into a system — in a controlled, bounded way — to verify that resilience mechanisms (circuit breakers, retries, failover, autoscaling — see `15-architecture-patterns`) actually work as intended, rather than trusting they do because they were implemented and look correct in a code review.

```yaml
# Chaos Mesh — inject pod-kill chaos targeting a specific label selector
apiVersion: chaos-mesh.org/v1alpha1
kind: Schedule            # recurring runs use Schedule (Chaos Mesh 2.0+)
metadata:
  name: kill-order-service-pod
spec:
  schedule: "@every 10m"
  type: PodChaos
  podChaos:
    action: pod-kill
    mode: one
    selector:
      namespaces: [production]
      labelSelectors:
        app: order-service
```

> **Gotcha:** chaos engineering's value depends entirely on a clearly defined **steady-state hypothesis** before injecting any failure — "the system's error rate stays below X% and p99 latency stays below Yms during this experiment."
>
> - **Without it** — interesting-but-unactionable data ("something changed") instead of a clear pass/fail signal ("the hypothesis held/didn't hold").
> - **Blast radius** — always start with the smallest possible scope (a single pod, a single AZ) in a non-production environment before considering production.
> - **Why production at all** — the practice originated there because staging often fails to reproduce production's actual failure characteristics at realistic scale.

---

## Game Days

A game day is a scheduled, deliberately-run incident simulation — a team collectively responds to a (real or injected) failure scenario as if it were a genuine incident, exercising the actual incident response process (see `10-incident-management`) rather than just the underlying technical resilience.

```
Game day structure:
1. Define the scenario (a specific dependency failure, a region outage, a data corruption event)
2. Define success criteria BEFORE starting (what should happen, what should the team notice/do)
3. Run it live, with real incident roles assigned (IC, technical lead, scribe — 10-incident-management)
4. Debrief immediately after: what matched expectations, what surprised the team, what runbook
   gaps or missing alerts were discovered
5. Track follow-up actions to completion, same discipline as a real postmortem's action items
```

> **Gotcha:** a game day that only tests the *technical* failure misses half of what game days are designed to validate.
>
> | Half | Question |
> |---|---|
> | Technical | Does the system actually fail over? |
> | Human process | Can the on-call engineer find the right dashboard? Does the runbook match reality? Does the escalation policy work? |
>
> Game days are one of the most effective ways to surface `10-incident-management`'s runbook drift before a real incident does.

---

## Feature Flags as a Testing & Release Tool

Feature flags decouple *deployment* (code reaching production servers) from *release* (that code path actually being exercised by users) — code can be deployed dark (flag off, inert in production) and then enabled gradually, for specific user segments, or instantly rolled back without a redeploy, purely by flipping the flag.

| Use case | How flags help |
|---|---|
| Canary/gradual rollout | Enable for 1% of users, observe, ramp up — a release-time equivalent of canary deployment (`07-ci-cd` deep-dive), but controllable without a new deploy |
| Kill switch | Instantly disable a misbehaving feature in production without the delay of a full rollback/redeploy cycle |
| A/B testing | Different user segments see different code paths, measured against business metrics |
| Testing in production | A new code path can be exercised by internal/beta users in the real production environment before general availability, catching environment-specific issues staging can't reproduce |

> **Gotcha:** feature flags left in code indefinitely after a feature fully ships accumulate as permanent, untested conditional complexity.
>
> - **Two paths per flag** — every live flag is effectively two code paths that both need to keep working.
> - **Dead-flag debt** — years of accumulated flags make a codebase harder to reason about and prone to a change breaking a path nobody realized was still flag-gated.
> - **Fix** — flag lifecycle management (a defined process for retiring a flag once a feature is fully rolled out) is as important as using flags in the first place.

---

## Common Production Failure Patterns

- **Inverted testing pyramid relying on slow E2E/manual verification**: see Testing Pyramid gotcha above — infrastructure bugs caught minutes-to-hours later than they could have been with cheap unit/static checks.
- **Partial contract-testing adoption providing false confidence**: see Contract Testing gotcha above — an unverified pact is documentation, not a safety net.
- **Load tests against non-representative environments**: see Load Testing gotcha above — results that look reassuring but don't reflect actual production behavior.
- **Chaos experiments without a steady-state hypothesis**: see Chaos Engineering gotcha above — interesting but unactionable data instead of a clear resilience verdict.
- **Game days testing only technical failover, not human process**: see Game Days gotcha above.
- **Feature flag debt accumulating as untested, permanent complexity**: see Feature Flags gotcha above.
