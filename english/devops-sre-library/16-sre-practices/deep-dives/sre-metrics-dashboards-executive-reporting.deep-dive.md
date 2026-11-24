# Deep Dive: SRE Metrics, Dashboards & Executive Reporting

(See `sli-sampling-and-measurement-bias.deep-dive.md` for the underlying measurement-correctness problem this deep-dive assumes is already solved — reporting upward is a *framing* and *selection* problem layered on top of a correctly-measured SLI, not a substitute for getting the measurement right in the first place. A dashboard that beautifully communicates an incorrectly-measured SLI is worse than a plain one communicating a correct one.)

## The Translation Problem: SRE Metrics Are Not Business Metrics

SLOs, error budgets, and toil percentages are precise, specifically SRE-internal constructs — a non-technical executive stakeholder has no inherent reason to know what "43.2 minutes of error budget remaining" means, or why it should matter to them relative to the dozens of other numbers competing for their attention.

```
SRE-internal framing              -> Business-relevant translation
----------------------------------------------------------------------
"99.9% availability SLO"          -> "Our checkout flow is available to
                                      customers 99.9% of the time -- the
                                      remaining 0.1% represents roughly
                                      43 minutes/month of potential
                                      transaction loss"

"Error budget 60% consumed"       -> "We've used 60% of our allowed
                                      monthly 'reliability risk budget' --
                                      we have room for planned feature
                                      releases this month, but reduced
                                      room for additional risk-taking"

"Toil reduced from 45% to 30%"    -> "We freed up the equivalent of
                                      roughly 1.5 engineers' worth of
                                      capacity per month, now redirected
                                      to roadmap feature work instead of
                                      repetitive manual operations"
```

**Why this matters:** uptime percentage, on its own, is an abstraction most executives have learned to nod along to without genuinely internalizing its magnitude.

| Framing | How an executive reads it |
|---|---|
| "99.9%" | Sounds uniformly good regardless of whether it's actually adequate for the business context |
| "43 minutes/month of potential transaction loss on our highest-revenue flow" | A magnitude a non-technical stakeholder can actually reason about and weigh against other business priorities |

> **Key insight:** the translation work — uptime as revenue protection, toil reduction as reclaimed engineering capacity available for roadmap commitments — is what converts an SRE-internal metric into something that informs a business decision, rather than being acknowledged and forgotten.

---

## The Risk of Vanity Reliability Metrics

A metric can look uniformly good on an executive dashboard while reflecting measurement bias that masks genuine user-facing problems — exactly the failure mode detailed in `sli-sampling-and-measurement-bias.deep-dive.md`'s worked example, where a server-side, success-only p99 latency metric looked comfortably healthy while real client-observed latency (including failures and network transit) was dramatically worse.

**Gotcha:** executive-facing dashboards are at *higher*, not lower, risk of presenting vanity metrics than operational SRE dashboards.

| | Executive dashboard | Operational SRE dashboard |
|---|---|---|
| Can the audience interrogate "is this server-side or client-side, does this include failures, is this an averaged-percentile artifact"? | Least equipped to | Far more likely to catch it — close enough to the underlying data and tooling to notice something looks off |
| Likelihood a biased metric is caught | Lower | Higher |
| Likelihood it directly informs a real business decision | Higher — e.g. leadership deciding reliability investment isn't needed, based on a falsely comfortable headline number | Lower |

> **Key insight:** a measurement-biased headline reliability number on an executive dashboard is a more consequential failure than the same bias on an internal ops dashboard.

---

## A Recommended Minimal Executive Dashboard Structure

```
Executive dashboard (recommended structure -- a SMALL number of trend
lines, not a dense operational panel grid):

1. "Overall service health" -- a single, simple trend line (e.g. monthly
   SLO attainment percentage over the trailing 6-12 months), showing
   whether reliability is improving, stable, or degrading over time --
   NOT a real-time, minute-by-minute view.

2. "Error budget status" -- a single gauge/progress indicator per
   business-critical service (not per internal microservice), showing
   remaining budget as a simple percentage, with a brief note on current
   policy tier if relevant (normal / caution / reliability-priority --
   see error-budget-policy-design.deep-dive.md).

3. "Engineering capacity allocation" -- a simple pie or trend showing the
   feature-work vs toil vs reliability-investment split over time,
   framed specifically around capacity available for roadmap commitments.

4. "Notable incidents" -- a short, plain-language list of any incidents
   that materially affected the above numbers in the reporting period,
   with business impact stated in business terms (affected customers,
   estimated revenue impact, SLA consequences if any) -- NOT a technical
   root-cause writeup (that belongs in the full postmortem document,
   linked but not reproduced here).
```

**Why this matters:** the deliberate constraint to a small number of trend lines is itself the key design decision, not an afterthought.

- **The executive dashboard's job** — answer "is reliability trending in the right direction, and does anything here require my attention or a decision from me."
- **Operational dashboard** — dense and many-panel, correctly, for its own different audience; it does not optimize for that question at all.
- **"More transparency" trap** — adding more panels generally makes an executive dashboard *less* effective; the audience will not scan ten trend lines looking for the one that matters.

> **Key insight:** present the one or two lines that matter already selected, front and center.

---

## Worked Example: The Same Underlying Data, Two Dashboards

**The operational SRE dashboard (correct for its own audience):**

```
Panel 1: Request rate by endpoint, broken out by region, 5-minute resolution
Panel 2: p50/p95/p99 latency by endpoint, by region, by status code
Panel 3: Error rate by endpoint, by error type (4xx breakdown, 5xx breakdown)
Panel 4: Burn-rate alert status, all four tiers (5m/1h, 30m/6h, 2h/1d, 6h/3d)
Panel 5: Database connection pool utilization, per shard
Panel 6: Per-instance CPU/memory/disk, with outlier highlighting
Panel 7: Deployment markers overlaid on all of the above (correlating
         recent changes with metric shifts)
Panel 8: On-call page volume and MTTA/MTTR trend, last 90 days
Panel 9: Toil ticket category breakdown, trailing 30 days
Panel 10: Active error-budget consumption, broken out by SLO (availability,
          latency, correctness), trailing 30-day rolling window
```

**The executive-summary version of the SAME underlying data:**

```
Panel 1: "Checkout service reliability" -- single trend line, monthly SLO
         attainment %, trailing 12 months.
Panel 2: "Reliability budget remaining this month" -- single gauge, 68%
         remaining, status: Normal.
Panel 3: "Engineering time: features vs. operational work" -- simple
         pie chart, this quarter: 62% feature/project work, 24% toil,
         14% reliability investment, with a one-line note: "toil down
         from 38% two quarters ago, freeing roughly 2 engineers' worth
         of capacity for roadmap work."
Panel 4: "Notable incidents this quarter" -- 2 bullet points, plain
         language, each with a one-sentence business-impact statement
         and a link to the full postmortem for anyone who wants detail.
```

**What was deliberately omitted, and why:**

```
- Per-endpoint/per-region breakdowns: omitted because the executive
  audience needs to know "is the service healthy," not WHICH specific
  endpoint in WHICH specific region is contributing -- that level of
  detail is exactly what the SRE team needs for diagnosis, but provides
  no additional DECISION-RELEVANT information to an executive, only noise.
- Raw percentile panels (p50/p95/p99 as separate numbers): omitted in
  favor of a single "SLO attainment %" figure that ALREADY incorporates
  the latency threshold the organization agreed mattered -- showing the
  raw percentiles separately would require the executive to re-derive
  the same "is this good or bad" judgment the SLO threshold was
  specifically designed to answer for them already.
- Burn-rate alert tier detail (the four-tier 5m/1h through 6h/3d scheme):
  omitted because this is purely an OPERATIONAL alerting-sensitivity
  mechanism (determining who gets paged and how urgently) -- it has no
  independent business-decision relevance once collapsed into the single
  "budget remaining + policy tier" figure already shown in Panel 2.
- Infrastructure-level panels (CPU/memory/disk, connection pools): omitted
  entirely -- these are diagnostic tools for the SRE team investigating
  a SPECIFIC problem, not status indicators meaningful to a business
  stakeholder, who has no actionable response available even if shown
  that a specific shard's connection pool were at 85% utilization.
```

**Why this matters:** every omission above is a deliberate choice, not a simplification driven by laziness or lack of detail available. Each omitted panel either:

- **Required SRE-specific context** to interpret correctly — making it actively confusing, not just unnecessary, for the executive audience; or
- **Added no information** beyond what the retained, aggregated panels already communicated at the correct level of abstraction — for a decision-maker deciding *whether to allocate more reliability investment*, not *which specific shard to look at next*.

**Common mistake** — reflexively reusing the operational dashboard's panels (perhaps with slightly reduced detail) for executive reporting, rather than deliberately redesigning around the different audience's different actual question.

> **Key insight:** the two dashboards should look meaningfully different in structure, not just in panel count — they answer genuinely different questions for genuinely different decision-making needs.
