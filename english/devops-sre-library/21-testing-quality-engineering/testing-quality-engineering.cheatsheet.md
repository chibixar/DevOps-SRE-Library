# Testing & Quality Engineering — Cheatsheet

## Testing Pyramid

| Layer | Speed | Example |
|---|---|---|
| Unit | ms, many | Terraform variable validation logic |
| Integration | s-min | Helm chart renders + schema validation |
| E2E | min, slow/brittle | Synthetic transaction against staging |

---

## IaC Testing Tools

| Tool | Checks | Provisions real infra? |
|---|---|---|
| `terraform validate` | Syntax/internal consistency | No |
| `tflint` | Linting/best practices | No |
| `checkov` | Policy/security misconfig | No |
| Terratest | Actual behavior via real apply | Yes (sandboxed, then destroyed) |

---

## Contract Testing Flow

1. Consumer writes test against mock -> generates pact
2. Pact published to broker
3. Provider CI replays pact against real implementation
4. Breaking change fails verification; a `can-i-deploy` gate blocks the release

---

## Load Testing (k6)

```bash
k6 run --vus 100 --duration 30s load-test.js
```
Gate on p95/p99 thresholds, not averages.

---

## Chaos Engineering

- Define steady-state hypothesis BEFORE injecting failure.
- Start with smallest blast radius (single pod/AZ), non-prod first.

---

## Feature Flags Use Cases

| Use case | Mechanism |
|---|---|
| Canary rollout | Enable for % of users, no redeploy |
| Kill switch | Instant disable, no rollback delay |
| A/B testing | Segment-based code paths |
| Testing in production | Internal/beta users exercise real prod env |

---

## Gotchas (one-liners)

- Inverted pyramid (heavy E2E/manual) catches bugs far later than cheap unit/static checks would.
- Partial contract-testing adoption (consumer only) = documentation, not a safety net.
- Load test against non-representative staging = confidently wrong result.
- Chaos experiment with no steady-state hypothesis = data, not a verdict.
- Game day testing only tech failover (not human process) misses half the point.
- Feature flags never retired = permanent untested conditional complexity.
