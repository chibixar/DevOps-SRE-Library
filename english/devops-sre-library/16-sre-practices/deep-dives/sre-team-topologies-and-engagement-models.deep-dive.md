# Deep Dive: SRE Team Topologies & Engagement Models

(Tier 1's "SRE vs DevOps vs Platform Engineering" section distinguishes SRE conceptually from adjacent disciplines. This deep-dive is about a different axis entirely: given that an organization has decided to run an SRE function, *how* does that function's people actually interface with product/development teams day to day — a structural/organizational question independent of which conceptual definition of SRE the company subscribes to.)

## The Embedded Model

SREs are assigned directly into a product team, sitting alongside its feature developers, attending the same planning meetings, sharing the same backlog.

```
Product Team "Checkout":
  - 6 feature engineers
  - 2 embedded SREs (report into the team's own engineering manager, or
    into a separate SRE reporting line but physically/organizationally
    co-located with this team full-time)
```

**Strength:** deep, specific context — the embedded SRE genuinely understands this one service's architecture, its specific failure history, its specific dependency graph, in a depth a rotating or centralized engineer never accumulates. Trust with the product team tends to be high, since the SRE is a known, permanent colleague, not an outside auditor.

**Gotcha — the core risk is gradual absorption into pure feature work**:

- **Gravity** — the embedded SRE sits inside a team whose primary incentive structure (sprint velocity, feature delivery deadlines) is feature-focused, and is a scarce, capable engineer sitting right there in planning; there's constant pull onto feature tickets "just this sprint."
- **How it erodes** — rarely a single dramatic decision; a slow accumulation of reasonable-seeming exceptions ("we're behind on the Q3 roadmap, can the SRE help with this one feature just this once").
- **End state** — unaddressed, the embedded SRE becomes a second feature engineer in practice, losing the SRE-specific practices (toil tracking, error-budget enforcement, capacity planning rigor) that justified the dedicated role.
- **Countermeasure** — mature embedded-model organizations explicitly protect SRE time allocation, e.g. a hard floor on SRE-specific project time, enforced by someone outside the immediate product team's own management chain.

---

## The Centralized / Platform Model

A single SRE team serves many product teams, typically by building and operating shared infrastructure/platform capabilities (a common deployment pipeline, a shared observability stack, a shared incident-response on-call rotation for platform-level concerns) rather than being embedded in any one team.

```
Central SRE Platform Team (12 engineers) serves:
  Product Team A, Product Team B, Product Team C, ... Product Team N

  Interaction model: product teams consume the platform's self-service
  tooling/APIs; the central team is NOT in each product team's daily
  planning meetings, and generally does not carry operational on-call
  responsibility for any individual product team's specific service logic.
```

**Strength:** economies of scale — a single, well-built piece of shared infrastructure (a deployment pipeline, a standardized SLO-tracking dashboard template) serves every product team at once, avoiding the duplicated effort of N embedded SREs each separately reinventing similar tooling for their own team.

**Gotcha — the core risk is becoming an under-resourced bottleneck**: a fixed-size central team serving a growing number of product teams faces linearly increasing demand against a team size that does not automatically grow in proportion.

- **Demand sources** — more teams needing platform onboarding, filing requests for new platform features, needing help debugging platform-level issues.
- **Nature** — a structural capacity mismatch, not a performance or prioritization failing of the central team itself.

| Symptom | Effect |
|---|---|
| Growing queue times for platform requests | Slower delivery for every team |
| Product teams building their own workarounds outside the platform | Defeats the platform's whole purpose |
| Central team perceived as unresponsive | Even while working at full capacity |

---

## The Consulting / Embedded-Temporarily Model

SREs temporarily engage with a specific product team for a bounded period (weeks to a few months), with an explicit goal of uplifting that team's own reliability practices (instrumenting proper SLIs, building out runbooks, establishing an error-budget policy, closing specific resilience gaps) — then leave, handing ongoing operational ownership back to the product team itself.

```
Engagement lifecycle (illustrative):
  Week 0: Kickoff -- SRE consultant(s) assess the team's current practices
    against a baseline (production-readiness-review-style checklist).
  Weeks 1-6: Active engagement -- implement missing SLIs/SLOs, pair with the
    team's own engineers on resilience patterns, build initial runbooks,
    establish the team's own toil-tracking and error-budget mechanisms.
  Weeks 6-8: Handoff -- the PRODUCT TEAM's own engineers (not the SRE
    consultants) take ownership of maintaining everything built during
    the engagement, with the consulting SREs available for a short
    follow-up/support tail, then fully disengaging.
```

**Strength:** scales further than the embedded model (a small consulting team can sequentially uplift many product teams over time, rather than being permanently tied to just one) while leaving genuine, durable capability behind (unlike a purely centralized model's shared tooling, the consulting model specifically builds the product team's own practice maturity, not just access to shared infrastructure).

**Gotcha:** the model's value is entirely contingent on genuine, sustained adoption after the consulting engagement ends.

- **Checkbox failure** — a team implements what's asked during the engagement, then lets the practices atrophy once the consultants are gone and no longer maintain social/organizational pressure.
- **Outcome** — none of the lasting benefit; reverts to its pre-engagement state within a few quarters.
- **Fix** — an explicit, tracked follow-up check (a re-review some months later) to verify the uplift actually stuck; don't assume knowledge transfer alone guarantees durable behavior change.

---

## Comparison Table

| | Embedded | Centralized/Platform | Consulting |
|---|---|---|---|
| Scales with number of product teams | Poorly — linear SRE headcount growth required per team | Poorly past a certain team count — fixed team size, growing demand | Well — sequential engagements, doesn't require permanent 1:1 team coverage |
| Depth of context per team | Very high | Low (platform-level, not team-specific) | High during the engagement, decays after handoff if not reinforced |
| Risk of losing SRE-specific focus | High (absorbed into feature work) | Low (platform team's own mandate is inherently SRE-specific) | Low during engagement, but depends on post-handoff sustainment |
| Primary bottleneck risk | None structurally, but individual-team quality varies | Becomes a reliability bottleneck for every team it serves | Engagement capacity (how many teams can be uplifted per quarter) |

---

## Worked Example: A Centralized Team Becoming a Bottleneck at Scale

```
Year 1: Company has 10 product teams. A centralized SRE platform team of 6
  engineers builds and operates: a shared CI/CD pipeline, a shared
  observability stack, a shared on-call escalation/paging system, and
  provides consultative support for SLO definition to any team that asks.

  Ratio: 6 SRE engineers : 10 product teams = genuinely manageable; the
  central team can respond to most platform requests within days, and
  has enough slack capacity to proactively improve the shared platform
  itself, not just react to incoming requests.

Year 3: Company has grown to 40 product teams. The central SRE platform
  team has grown to 9 engineers (a 50% headcount increase) while the
  number of teams it serves has grown 300%.

  Ratio: 9 SRE engineers : 40 product teams -- a 2.7x worse per-team
  ratio than Year 1.

  Observed symptoms:
  - Platform onboarding requests for new services have a 3-week queue
    (versus same-week in Year 1).
  - Several product teams, frustrated by the queue, have begun building
    their OWN bespoke deployment scripts outside the shared pipeline,
    specifically to avoid waiting on the central team -- directly
    undermining the standardization the platform model was meant to provide,
    and creating a growing long-tail of non-standard, now-unsupported
    tooling the central team has no visibility into.
  - The central team, already at capacity just handling the request queue,
    has near-zero remaining time to proactively improve the shared platform
    itself -- the team has shifted from "building the platform forward" to
    "purely triaging an ever-growing backlog," a qualitatively different
    and much less sustainable mode of operating.
  - On-call burden on the 9 central engineers has grown roughly proportional
    to the 40-team surface area they're now nominally responsible for
    supporting platform-level issues across, while the rotation grew only
    from 6 to 9 people -- 4x the surface over 1.5x the people means about
    2.7x the on-call load per engineer compared with Year 1.
```

**The organizational change that resolved it: a platform-plus-embedded hybrid.**

```
Resolution: the central platform team's mandate was explicitly narrowed to
  building and operating genuinely SHARED, horizontal capabilities (the CI/CD
  pipeline itself, the observability stack's core infrastructure, the paging
  system) -- NOT providing ongoing, team-specific consultative support for
  every individual product team's SLO definition or resilience review.

  A NEW, smaller pool of "embedded-rotating" SREs (effectively a lightweight
  version of the consulting model above) was created specifically to handle
  the team-specific uplift work the central team could no longer absorb --
  these engineers rotate through product teams for bounded engagements
  (similar to the Consulting Model's lifecycle), closing team-specific gaps,
  while the central platform team focuses exclusively on the shared
  infrastructure every team then consumes self-service, without needing
  direct central-team involvement per request.

  Result after one further year: platform onboarding queue dropped back to
  under a week (self-service, not request-queued), the bespoke-workaround
  tooling sprawl stopped growing (teams had a faster supported path again,
  removing their incentive to build around the platform), and the central
  team regained enough slack capacity to resume proactive platform
  investment rather than pure request triage.
```

**Why this matters:** the Year 3 bottleneck was not a failure of the central team's competence or effort — it was a structural mismatch between a model (centralized, request-driven, team-specific support) that scales sub-linearly with organizational growth and an organization growing faster than that model's capacity curve.

| Diagnosis | Fix | Outcome |
|---|---|---|
| *Topology* problem (correct) | Change the engagement model itself as the organization scales | Resolves the structural mismatch |
| *Staffing* problem (naive) | "Just hire more central SREs" — unsustainable linear SRE-to-product-team hiring | Only delays the next scale threshold at which the same bottleneck reappears |

> **Key insight:** this is a commonly probed interview scenario precisely because the naive staffing fix looks reasonable and doesn't work.
