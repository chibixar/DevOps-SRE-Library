# SRE Practices

## Table of Contents
- [What SRE Actually Is](#what-sre-actually-is)
- [Toil](#toil)
- [The Error Budget as an Operating Philosophy](#the-error-budget-as-an-operating-philosophy)
- [Capacity Planning](#capacity-planning)
- [Change Management](#change-management)
- [Blameless Postmortems as an SRE Pillar](#blameless-postmortems-as-an-sre-pillar)
- [SRE vs DevOps vs Platform Engineering](#sre-vs-devops-vs-platform-engineering)
- [On-Call as a Sustainable Practice](#on-call-as-a-sustainable-practice)
- [Production Readiness Reviews](#production-readiness-reviews)
- [Common Production Failure Patterns](#common-production-failure-patterns)

---

## What SRE Actually Is

Site Reliability Engineering, as originated at Google, is best understood as "what happens when you ask a software engineer to design an operations function" — applying software engineering rigor (automation, measurement, systematic elimination of manual work) to the traditionally more ad-hoc discipline of keeping systems running. The famous formulation: SRE treats operations as a software problem.

**Gotcha:** "SRE" is frequently used as a simple job-title rebrand for what is otherwise a traditional, largely manual ops/sysadmin role — the title alone doesn't confer the practice.

- **Genuine SRE** — characterized by specific, measurable practices: error budgets, toil tracking/reduction, blameless postmortems, capacity planning rigor; not just the name on a business card.
- **Interview probe** — "what distinguishes SRE from traditional ops" expects this practice-based answer, not a title-based one.

---

## Toil

Toil is operational work that is manual, repetitive, automatable, tactical (reactive rather than strategic), has no enduring value (doesn't make the system better after it's done), and scales linearly with service growth.

- **Why the narrow definition** — Google's SRE book defines it deliberately narrowly to distinguish genuine toil from "work I don't enjoy" or "operational work in general."
- **Not all ops work is toil** — some is genuinely engineering work that happens to be operations-related.

| Characteristic | Explanation |
|---|---|
| Manual | Requires a human to execute, not automated |
| Repetitive | The same or similar work recurs |
| Automatable | A machine could, in principle, do this instead |
| Tactical | Reactive, interrupt-driven, not planned strategic work |
| No enduring value | Completing it doesn't leave the system in a permanently better state |
| Scales linearly with growth | Doubling service size/traffic roughly doubles this work, without a corresponding efficiency gain |

**Gotcha:** not all operational work is toil by this definition.

| Work | Toil? | Why |
|---|---|---|
| Responding to a novel incident requiring genuine investigation and judgment | No | Not repetitive/automatable in the same way |
| Manually running the same deployment checklist for the 500th time, unchanged | Yes | Squarely toil |

- **Target** — Google's internal guidance (and common industry practice) keeps toil below roughly 50% of an SRE's time.
- **Not zero** — some irreducible minimum toil is often unavoidable, especially for emerging/evolving systems.
- **The remainder** — deliberately protected for engineering work that *reduces* future toil (automation, tooling, architectural improvements), not just performing it faster.

```
Toil tracking example (categorizing time spent):
- 30% feature/project engineering work
- 25% toil (manual deployment steps, manual capacity adjustments, repetitive investigation of
  known, previously-diagnosed alert patterns)
- 20% on-call (a mix of toil and genuine incident response)
- 15% meetings/collaboration/planning
- 10% other
```

Measuring toil explicitly (even roughly, via self-reported time tracking or categorized ticket analysis) is itself a core SRE practice.

> **Key insight:** without measurement, toil silently grows as a system scales (it scales linearly with growth by definition), crowding out the engineering time that would otherwise reduce it — a self-reinforcing negative spiral that's easy to not notice happening gradually.

---

## The Error Budget as an Operating Philosophy

(Full mathematical treatment in `09-observability`'s deep-dive and `16-sre-practices`' own error-budget-policy-design deep-dive.) The error budget's deepest organizational value is reframing the traditional, often politically-charged "reliability vs feature velocity" tension into an explicit, quantified, pre-agreed trade-off.

| Without an error budget | With an error budget |
|---|---|
| Ongoing, subjective argument between product/engineering leadership — "are we being too conservative" vs "are we moving too fast and breaking things" | A shared, objective number both sides have already agreed matters, with pre-agreed policy consequences of exhausting it |

**Gotcha:** an error budget that's tracked but has no actual enforced policy consequence when exhausted (see the incident-management Tier 1 for the related concept) is a measurement without teeth.

- **The point** — the *policy* it triggers when exhausted (feature freeze, mandatory reliability focus), not merely the retrospective measurement of "how reliable were we last month."
- **Failure shape** — organizations that adopt error budget *tracking* without the corresponding *policy* commitment get the appearance of SRE rigor without its actual behavioral/organizational effect.

---

## Capacity Planning

(Full mathematical treatment in the dedicated deep-dive.) Capacity planning answers "do we have enough resources to handle expected future load, with an appropriate safety margin, before we actually run out."

| Approach | How it differs |
|---|---|
| Capacity planning | Proactive — ahead of load |
| Reactive autoscaling | Responds to load *as it happens*, not ahead of it |
| Over-provisioning indefinitely | Wastes cost |

**Gotcha:** capacity planning based purely on historical peak traffic — without growth trend, seasonality, or planned future events (a marketing campaign, a known seasonal spike) — systematically under-provisions for exactly the events that matter most.

- **Example** — "we handled last year's Black Friday fine" is not evidence of adequate current capacity if traffic has grown 40% since then.
- **Rule** — combine historical data with explicit forward-looking growth projections; don't simply extrapolate the past forward unchanged.

---

## Change Management

The majority of production incidents are correlated with a recent change (deployment, configuration change, infrastructure modification) — not because changes are inherently bad, but because change is the primary mechanism by which new, previously-untested failure modes are introduced into a system that was otherwise in a known-stable state.

```
Progressive rollout + fast, reliable rollback capability (see 07-ci-cd deep-dive on release
strategies) + change correlation tooling (quickly answering "what changed right before this
incident started") are the core change-management levers SRE practice emphasizes — not
preventing change (which would also prevent necessary improvement) but making change SAFE
through structural practices rather than relying purely on pre-deployment review diligence
(which doesn't scale and doesn't catch every issue regardless of how careful).
```

**Gotcha:** "change freeze" periods (common around high-traffic events like Black Friday, intended to reduce incident risk by halting deployments) are a blunt instrument.

| Effect | Detail |
|---|---|
| What it does | Reduces the *rate* of new-change-induced incidents during the freeze window |
| What it doesn't do | Address underlying change-safety practices — if changes are risky, freezing them temporarily doesn't make the *next* unfrozen change any safer |
| Side effect | Post-freeze change pile-up — a large batch of accumulated, now-urgent changes deployed all at once after the freeze lifts, itself a higher-risk pattern than the smaller, more frequent changes the freeze was avoiding |

> **Key insight:** mature SRE practice increasingly favors improving change safety mechanisms (canary analysis, fast rollback, feature flags) over blanket freezes as the primary lever, reserving freezes for genuinely exceptional circumstances rather than routine practice.

---

## Blameless Postmortems as an SRE Pillar

See `10-incident-management` for the full treatment. Included here to note that blamelessness isn't a separate HR/culture initiative bolted onto SRE — it's load-bearing infrastructure *for* SRE's other practices.

- **Dependency** — toil measurement, error budget policy, and capacity planning all depend on honest, complete reporting of what actually happened and why.
- **Mechanism of damage** — people under threat of blame predictably minimize, omit, or reframe inconvenient details.

**Gotcha:** a blame-oriented culture systematically degrades the accuracy of exactly the information these other practices need to function correctly.

---

## SRE vs DevOps vs Platform Engineering

| | DevOps | SRE | Platform Engineering |
|---|---|---|---|
| Core framing | Cultural movement bridging Dev and Ops, broad practices (CI/CD, IaC, collaboration) | A specific, opinionated implementation of DevOps principles with concrete practices (error budgets, toil limits, blameless postmortems) | Building internal developer platforms/tooling as a product, with developers as the "customer" |
| Origin | Grassroots industry movement, no single originating organization | Google, codified in the SRE books | Emerged from scaling DevOps practices, often as a response to "every team doing their own infra" |
| Primary deliverable | Practices and culture | Reliability, via specific engineering practices | Self-service internal tooling/platforms |

**Gotcha:** these three are frequently conflated in casual industry conversation, and job titles are inconsistently applied across companies.

- **Example** — an "SRE" role at one company might be functionally a traditional sysadmin role, while a "DevOps Engineer" role at another might be doing exactly what Google would call SRE.
- **Why know the distinction** — understanding the conceptual differences (even if real-world titles don't map to them) demonstrates depth beyond buzzword-level familiarity.
- **Interview probe** — "how would you distinguish these three terms" is a common, specific question.

---

## On-Call as a Sustainable Practice

**Gotcha:** on-call burden that's consistently high (frequent pages, especially overnight) is a leading indicator of underlying system/process problems, not merely an unavoidable cost of running production systems.

- **Treat as a signal** — a mature SRE practice treats sustained high page volume as itself requiring investigation and remediation (see `10-incident-management`'s alert fatigue coverage).
- **Push back** — explicitly including the option of **pushing back on taking on new on-call responsibility for a service that isn't sufficiently production-ready**.
- **Structural lever** — Google's SRE model explicitly provides it: SRE teams can, in principle, refuse to take over operational ownership of a service that doesn't meet defined production-readiness criteria, shifting operational burden back to the development team until it does.

---

## Production Readiness Reviews

A structured review (often a checklist-driven process) conducted before a new service takes on significant production traffic or before an SRE team accepts operational ownership of a service — verifying the service meets a baseline bar for operability: adequate monitoring/alerting, documented runbooks, appropriate resource limits/capacity planning, a tested rollback mechanism, defined SLOs, and (often) a completed initial capacity/load test.

```
Illustrative Production Readiness checklist categories:
- Monitoring: are the RED/USE metrics (09-observability) instrumented and dashboarded?
- Alerting: are symptom-based (not just resource-based) alerts configured, tested, and
  routed to the correct on-call rotation?
- Capacity: has the service been load-tested to at least N times expected peak traffic?
- Resilience: are timeouts, retries, circuit breakers configured appropriately for
  its dependencies (15-architecture-patterns)? Has it been game-day tested
  (21-testing-quality-engineering)?
- Documentation: do runbooks exist for known/anticipated failure modes?
- Rollback: is there a tested, fast rollback mechanism for a bad deployment?
- Dependencies: are the service's own dependencies' SLOs understood and factored into
  its own achievable SLO (09-observability error-budget-math deep-dive's composite SLO math)?
```

**Gotcha:** production readiness reviews conducted once, at initial launch, and never revisited become stale as a system evolves.

- **Drift** — a service that passed at launch with modest traffic accumulates reliability risk as it scales: new dependencies added without corresponding resilience patterns, growing traffic outpacing the original capacity plan.
- **Fix** — periodic re-review against the same bar keeps the practice meaningful over a service's full lifetime, not just its birth.

---

## Common Production Failure Patterns

- **Toil accumulation crowding out engineering time**: see Toil section above — a slow, often unnoticed degradation of a team's capacity to improve its own systems.
- **Error budget tracked but policy never enforced**: see Error Budget gotcha above.
- **Change freezes creating post-freeze pile-up incidents**: see Change Management gotcha above.
- **On-call burnout from unaddressed high page volume**: see On-Call gotcha above — a sustainability failure that eventually manifests as attrition, degraded incident response quality, or both.
- **Production readiness reviews treated as a one-time gate, not revisited**: see Production Readiness Reviews gotcha above.
- **Capacity planning based on stale historical data**: see Capacity Planning gotcha above.

**Gotcha:** every pattern here is gradual, not a discrete outage — none trips an alert on its own, so they surface only through the explicit measurement (toil tracking, budget policy review, PRR re-review) the sections above describe.
