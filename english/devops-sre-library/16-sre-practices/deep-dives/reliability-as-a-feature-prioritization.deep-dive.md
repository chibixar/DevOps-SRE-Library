# Deep Dive: Reliability-as-a-Feature Prioritization

(Builds on `error-budget-policy-design.deep-dive.md`'s policy mechanics — this deep-dive is specifically about the upstream problem of getting reliability work onto a roadmap at all, in organizations where product/eng leadership weighs reliability investment against feature investment as a genuine, contested trade-off rather than an automatic, pre-agreed policy trigger.)

## The Anti-Pattern: Reliability Work Perpetually Deprioritized

| | Feature work | Reliability work |
|---|---|---|
| Prioritization story | Built-in, intuitive: a named customer-facing capability, often tied to a specific revenue opportunity, a sales commitment, or a visible roadmap item stakeholders already expect | Structurally lacking: "reduce p99 latency variance" or "fix the connection-pool exhaustion risk under peak load" has no equivalently vivid, individually-attributable story |
| Expected-value impact | Usually stated | Often unstated — even when it (prevented incidents, prevented revenue loss, prevented customer churn) may be larger than many features competing for the same roadmap slot |

```
Typical roadmap review, reliability item framed abstractly:
  "We should invest in improving database connection pool resilience,
   because it's a known risk area and good engineering practice."

Typical roadmap review, a feature item framed concretely:
  "This feature unlocks selling to Segment X customers, representing an
   estimated $400,000 in new annual contract value, requested by name by
   3 specific prospective customers currently in the sales pipeline."
```

**Why this matters:** reliability work pitched in the first, abstract register loses essentially every roadmap-prioritization conversation against a feature pitched in the second, concrete register.

- **Not irrationality** — leadership isn't irrational and does value reliability.
- **The mechanism** — the prioritization method most organizations actually use (compare concrete, quantified impact across competing options) structurally disadvantages anything presented only qualitatively.

> **Key insight:** this is the single most common reason mature-sounding reliability concerns ("we really should fix this") get repeatedly deprioritized quarter after quarter even when everyone nominally agrees they matter.

---

## The Fix: Quantify the Cost of Inaction, Not Just the Value of Action

The effective technique is not to argue reliability work is *important* in the abstract — it's to project the **current trend forward** and translate it into the same concrete, business-consequence language feature proposals already use, specifically quantifying what continued inaction costs by a specific future date.

```
Projection framework:
1. Identify the current trend (e.g. error-budget burn rate, a specific
   recurring incident pattern's frequency, a specific resource utilization
   trend approaching a known limit).
2. Project forward at the CURRENT rate to a specific future date/threshold.
3. Translate that future threshold crossing into a CONCRETE business
   consequence with a number attached (a contractual SLA penalty, an
   estimated revenue-impact-per-hour-of-outage figure, a specific customer
   contract's reliability clause).
4. Present the choice as: "cost of the reliability work" vs "cost of
   projected inaction by [specific date]" -- the same comparative framing
   feature proposals already implicitly use (cost of building vs value gained).
```

**Gotcha:** this requires genuinely having the underlying data — an actual measured burn-rate trend, an actual SLA contract term, an actual historical incident-cost estimate.

- **Fabricated number** — a hand-waved "big number" undermines credibility the first time it's scrutinized.
- **Lasting damage** — once a projection is shown to be unfounded even once, subsequent genuinely well-founded proposals from the same source face a much higher bar of skepticism.

> **Key insight:** the power comes from the projection being as rigorously sourced as a feature's revenue-impact estimate — not a rhetorical trick, but holding reliability proposals to the same evidentiary standard the organization already applies to features, which is usually the actual missing ingredient.

---

## Worked Example: Two Attempts at the Same Underlying Proposal

**Attempt 1 (unsuccessful, purely qualitative):**

```
Proposal presented to roadmap review, Q1:
  "Our payment-processing service's error rate has been creeping up over
   the last few months. We think we should prioritize investigating and
   fixing the underlying causes before it becomes a bigger problem."

Roadmap review outcome: deprioritized behind three named feature items,
  each with an attached revenue estimate. Reliability proposal rescheduled
  "for next quarter's planning" -- a soft deferral with no specific
  commitment attached.
```

**Attempt 2 (successful, quantified), presented the following quarter after the underlying trend continued:**

```
Proposal presented to roadmap review, Q2, by the SAME team, same underlying
issue, now with concrete data gathered over the intervening quarter:

Data presented:
  - Error-budget burn rate for the payment-processing service's 99.9%
    availability SLO has averaged 2.3x sustainable over the last 8 weeks
    (measured, not estimated -- pulled directly from the existing burn-rate
    dashboard, see slo-error-budget-math.deep-dive.md for the underlying math).
  - At 2.3x, a 30-day error budget lasts about 13 days (30 / 2.3). After 8
    weeks at that rate the rolling 30-day budget is already overspent (about
    230% consumed), and availability is about 99.77% -- below the 99.9% SLA
    today, not at some vague point "eventually."
  - The company's three largest enterprise customers' contracts include an
    explicit 99.9% uptime SLA clause with a defined service-credit penalty:
    5% of monthly contract value per 0.1% of SLA breach, up to a maximum
    of 30% of monthly contract value.
  - Combined monthly contract value across those three customers: $210,000.
  - Projected consequence if the current burn rate continues unaddressed:
    99.77% is 0.13 points below the SLA, i.e. one full 0.1% step of breach,
    so 5% of monthly contract value in service credits across those three
    customers = $10,500/month in contractually OWED credits, recurring
    every month the breach condition persists. A slide to 99.7% would be
    two steps (10%, $21,000/month), and each further 0.1% adds another
    $10,500, up to the 30% cap.
  - Estimated engineering cost to address the root cause (identified via
    the existing postmortem history as a specific, well-understood
    connection-pool exhaustion pattern under peak load): 3 engineers,
    4 weeks = roughly 480 engineer-hours.

Roadmap review outcome: approved for the NEXT sprint (not deferred),
  specifically because the proposal now presented a concrete, dated,
  dollar-quantified cost-of-inaction figure directly comparable to the
  revenue-impact figures competing feature proposals were already using
  in the same review -- the decision-making FRAMEWORK didn't need to
  change, only the reliability proposal's own framing needed to match it.
```

**Why this matters:** the underlying engineering problem and its difficulty were essentially identical between Q1 and Q2.

- **What didn't change** — the problem's actual severity; arguably it had simply continued along a trend already measurable in Q1 with slightly less data.
- **What changed** — the **presentation's evidentiary completeness**.

| | Q1 proposal | Q2 proposal |
|---|---|---|
| What it asked of leadership | Trust a qualitative judgment call against competing, rigorously-quantified feature proposals | Compare an equally rigorous, equally dated, equally dollar-denominated projection |
| Asymmetry vs feature proposals | Present | Removed entirely |

> **Key insight:** waiting for a quantifiable trend to fully justify itself before raising the proposal (as effectively, if unintentionally, happened between Q1 and Q2) is not necessary — apply the same quantification rigor at the *first* mention of a concerning trend, not only after enough data has accumulated to make the case obvious in hindsight.

---

## A Note on the Specific Quantities That Make This Work

The technique generalizes beyond this single SLA-penalty example — any of the following can serve as the "concrete cost of inaction" figure, chosen based on what's actually contractually, operationally, or historically grounded for the specific service in question:

```
- Contractual SLA service-credit penalties (as in the worked example above)
- Historical incident cost estimates (engineer-hours spent on past incidents
  from this same root cause, multiplied by a loaded engineering cost rate)
- Estimated revenue-per-minute of outage, for revenue-generating services
  with a directly measurable transaction-to-revenue conversion rate
- Customer churn risk, where historically quantifiable (e.g. "customers who
  experienced 2+ SLA-breaching incidents in a rolling 90-day window have
  historically churned at 3x the baseline rate" -- if this correlation has
  actually been measured from historical data, not merely asserted)
```

**Gotcha:** not every reliability concern has an equally clean, available quantification path.

| Risk type | Right prioritization argument |
|---|---|
| Underlying data exists and is concrete | The quantification technique above — powerful specifically here |
| Genuinely important but hard to quantify (a rare but catastrophic-tail-risk failure mode with no historical precedent to estimate a probability from) | A different argument entirely — e.g. explicit executive risk acceptance / sign-off, rather than a roadmap-competition argument |

> **Key insight:** forcing a fabricated-feeling number onto a genuinely hard-to-quantify risk is worse than presenting it honestly as a qualitative risk-acceptance decision for leadership to make explicitly — don't disguise it as a false quantitative certainty it doesn't actually have.
