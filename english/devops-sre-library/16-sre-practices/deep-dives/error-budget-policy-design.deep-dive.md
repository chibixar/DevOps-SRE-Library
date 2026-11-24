# Deep Dive: Error Budget Policy Design

## Beyond the Basic Freeze: Designing a Graduated Policy

A naive error-budget policy ("100% budget remaining = normal, 0% = freeze everything") is a blunt binary that doesn't capture the nuance real organizations need — a graduated, multi-tier policy tied to specific budget-remaining thresholds, with specific, pre-agreed actions at each tier, provides much more actionable and proportionate guidance.

```
Tier 1 (Budget > 50% remaining): Normal operations.
  - No additional process overhead.
  - Standard release cadence and risk tolerance.

Tier 2 (Budget 20-50% remaining): Heightened caution.
  - New releases require canary analysis before full rollout (if not already standard practice).
  - Risky/high-blast-radius changes require additional review sign-off.
  - Team begins prioritizing a backlog of known reliability improvements for the next planning cycle.

Tier 3 (Budget 5-20% remaining): Reliability priority.
  - Non-essential feature releases are deferred.
  - Active reliability work (addressing root causes from recent postmortems) becomes the team's
    primary focus for the remainder of the budget period.
  - Daily/frequent budget-burn monitoring by the team lead.

Tier 4 (Budget < 5% remaining, or fully exhausted): Hard freeze.
  - All non-emergency changes halted.
  - All available engineering capacity redirected to reliability work specifically.
  - Freeze lifts only once budget recovers above a defined re-entry threshold (often NOT the
    same as the tier boundary — see hysteresis discussion below) or the measurement window resets.
```

**Gotcha — this policy must be defined and agreed upon BEFORE it's ever needed**:

| Policy agreed | Likely outcome |
|---|---|
| For the first time *during* an actual budget-exhaustion crisis | Contested, watered down under business pressure, or simply ignored |
| Calmly in advance, when no specific release is being blocked by it yet | Holds |

> **Key insight:** a pre-agreed policy removes the in-the-moment negotiation between engineering and product/business stakeholders about whether "this specific case" should be an exception — exceptions negotiated under pressure, repeated often enough, make the policy meaningless.

---

## Hysteresis: Avoiding Policy Flapping

A policy that triggers a freeze exactly at a threshold (say, 20% budget remaining) and lifts the freeze exactly when budget crosses back above that same threshold is vulnerable to **flapping**.

- **Trigger** — burn rate hovering right around the threshold makes the system rapidly oscillate between frozen and unfrozen states.
- **Cost** — each transition carries its own overhead (communicating the freeze, ramping work back up, context-switching) without providing genuine stability in either state.

```
WITHOUT hysteresis: freeze triggers at 20%, lifts at 20% (same threshold)
  -> burn rate hovering near 20% causes the system to flap in and out of freeze
     repeatedly, each time briefly, providing no real stabilization benefit

WITH hysteresis: freeze triggers at 20%, but only LIFTS once budget recovers to 40%
  -> requires a more substantial, sustained recovery before resuming normal operations,
     avoiding rapid oscillation and providing a genuine "we've actually stabilized" signal
     before declaring the reliability-priority period over
```

This is directly analogous to hysteresis in control systems generally (a thermostat that turns heating on at 68°F and off at 72°F, rather than both at exactly 70°F, to avoid rapid on/off cycling) — applying the same principle to error-budget policy transitions prevents the operational churn of a policy that's technically well-defined but practically unstable at its boundary.

---

## Budget Reset Timing: Rolling Window vs Calendar Period

```
Calendar-period reset: budget resets to 100% on the 1st of each month (or each quarter)
  -> PROBLEM: an incident occurring on the 28th of the month consumes budget right before
     a "fresh start" just days later — the policy's teeth are blunted right when the
     incident's lessons are freshest, since the team is about to get a clean slate regardless

Rolling window (e.g. trailing 30 days): budget is calculated over the PREVIOUS 30 days,
continuously, not reset to a fixed calendar boundary
  -> an incident keeps counting in full until it is 30 days old, then drops out of the
     window: the budget recovers as bad events leave, not at an arbitrary calendar boundary
```

**Why rolling windows are generally preferred in mature SRE practice**: a calendar-period reset creates two distortions.

| Distortion | Calendar reset | Rolling window |
|---|---|---|
| Perverse incentive near the boundary | A team that's already blown its budget with only a few days left has little incentive to be cautious — a fresh budget is coming regardless | No "free" period where burning budget has no consequence |
| Arbitrary "all clear" | Exactly at the reset point, even if the underlying reliability problem that caused the burn hasn't been fixed | Recovery has to be earned: bad events leave only when they are a full window old, not on an administrative calendar date |

---

## Multiple SLOs and Policy Interaction

A service typically has several distinct SLOs (availability, latency, perhaps a data-freshness or correctness SLO) — a complete error-budget policy must define how these interact, since they can be independently exhausted at different times, or in combination.

```
Policy interaction options:
1. Most-restrictive-wins: if ANY SLO's error budget is exhausted, the most restrictive
   applicable tier (across all SLOs) applies — simple, conservative, but can trigger a
   full freeze from a single SLO's issue even if others are healthy.
2. Weighted/composite: define a single composite reliability score combining multiple
   SLOs (e.g. weighted by business impact), and apply policy tiers to the composite score
   rather than each SLO independently — more nuanced, but adds complexity and requires
   agreeing on relative weights in advance (itself a potentially contentious negotiation).
```

**Gotcha:** teams sometimes define numerous SLOs without thinking through this interaction in advance, discovering only during an actual multi-SLO-breach scenario that there's no agreed answer for "which policy applies when both latency AND availability budgets are simultaneously exhausted, but not from the same underlying incident" — this ambiguity should be resolved as part of initial policy design, not improvised during an actual incident.

---

## Exemptions and Emergency Changes During a Freeze

Even a hard freeze typically needs an explicit, narrow exemption path for genuinely urgent changes (a security patch for an actively-exploited vulnerability, a fix for the very issue that caused the budget exhaustion in the first place) — without this, a rigid freeze can itself become a reliability/security risk by blocking changes that would actually *improve* the situation.

```
Illustrative exemption criteria (must ALL be true):
1. The change directly addresses an active security vulnerability OR is a fix for the
   specific root cause currently consuming the error budget (not an unrelated feature).
2. The change has gone through an expedited but non-zero review (not bypassing review
   entirely, just compressing its timeline).
3. Explicit sign-off from [defined role, e.g. the SRE lead or incident commander if one
   is still active] is obtained and documented.
4. The change itself is deployed via the safest available mechanism (canary, not a
   full-fleet simultaneous rollout) specifically BECAUSE it's happening during an
   already-elevated-risk period.
```

**Why over-restricting exemptions is also a failure mode**: a freeze policy with no exemption path at all incentivizes workarounds.

- **Workaround shape** — an engineer convinced their fix is "obviously fine" deploys it outside the normal process entirely, bypassing the freeze's own safety mechanisms like canary analysis specifically because the official change path is blocked.
- **Exemption as safety feature** — a well-designed, narrow-but-real exemption path is a *safety* feature of the policy, not a loophole weakening it.
- **Condition** — the criteria must be genuinely restrictive and require real accountability (explicit sign-off, documentation), not be trivially self-granted.

---

## Communicating Policy State: Making the Budget Visible

A policy that depends on a specific budget-remaining number is only actionable if that number is genuinely visible and understood by the people whose decisions it's meant to influence (not just the SRE team, but product managers and engineering leadership deciding what to prioritize).

```promql
# Example: a dashboard panel showing remaining error budget as a percentage
100 * (1 - (
  sum(increase(http_requests_total{status=~"5.."}[30d]))
  /
  sum(increase(http_requests_total[30d]))
) / (1 - 0.999))
```

**Gotcha:** a budget number buried in a dashboard nobody outside the SRE team actually looks at provides none of the cross-functional decision-making value the framework is designed for.

- **Source of power** — a shared, visible, mutually-understood number that both engineering and product stakeholders reference in the same planning/prioritization conversations.
- **Required effort** — active communication (regular reporting, inclusion in planning meetings), beyond merely having the number technically calculated and available somewhere.
