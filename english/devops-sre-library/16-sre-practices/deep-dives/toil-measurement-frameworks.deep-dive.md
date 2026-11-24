# Deep Dive: Toil Measurement Frameworks

(Tier 1's Toil section establishes the definition — manual, repetitive, automatable, tactical, no enduring value, scales linearly with growth — and the ~50% target. This deep-dive is about the much harder practical problem: actually measuring toil accurately enough for the number to be trustworthy and actionable.)

## Measurement Methodology 1: Time-Tracking Surveys

The simplest approach: periodically ask engineers to self-report how they spent their time, categorized into buckets (feature work, toil, on-call/incident response, meetings, other).

```
Weekly self-report example (per engineer):
- Feature/project engineering: 18 hours
- Toil (manual deploys, manual scaling adjustments, repetitive investigation): 9 hours
- On-call/incident response: 7 hours
- Meetings/planning: 6 hours
```

**Gotcha — self-reported toil estimates are systematically biased, not just noisy**: engineers tend to under-report toil for structural reasons, not random error.

| Bias | Mechanism |
|---|---|
| Recall failure (not dishonesty) | Toil is interleaved in small fragments throughout a day (a 10-minute manual config push here, a 15-minute manual log grep there) that don't register as a distinct, memorable block the way a 3-hour feature-coding session does — retrospective self-reporting (end of day or week) systematically undercounts it |
| Social desirability | Toil is, by definition, the less prestigious, less "engineering" category; engineers filling out their own allocation have a mild but real incentive to round toward the more flattering "project work" bucket, consciously or not |

---

## Measurement Methodology 2: Ticket-Category Tagging and Analysis

A more structurally robust approach: every operational ticket/task (in whatever tracking system the team uses) is tagged at creation or resolution time with a category, and toil percentage is computed from **actual recorded ticket volume and time-to-resolution**, not retrospective human memory.

```
Ticket tagging scheme example:
- category: toil        (manual, repetitive, matches the Tier 1 definition exactly)
- category: incident     (novel investigation/response, not automatable by definition)
- category: project      (planned engineering work with enduring value)
- category: investigation (ambiguous -- see the measurement-error section below)
```

**Why this matters:**

| | Time-tracking surveys | Ticket-category tagging |
|---|---|---|
| Recall-failure bias | Susceptible | Less susceptible — a ticket exists as a discrete, timestamped artifact regardless of how fragmented the work felt |
| Distinct risk | Self-report bias (above) | The taxonomy itself can be wrong or too coarse; accuracy depends entirely on whoever triages/closes the ticket applying the category correctly and consistently |

**Gotcha:** an ambiguous "investigation" bucket in particular invites exactly the kind of miscategorization the worked example below walks through.

---

## Distinguishing Toil From Valuable-But-Uncomfortable Engineering Work

A common measurement error: work that is unpleasant, interrupt-driven, or operationally adjacent gets reflexively tagged "toil," even when it fails the Tier 1 definition's "automatable" and "no enduring value" criteria.

```
NOT toil (despite feeling similar): a novel, never-seen-before production incident
  requiring genuine investigation and judgment to diagnose -- this is high-value,
  non-repetitive engineering work, even though it's reactive/tactical in the moment,
  because it's not automatable BY DEFINITION (if it were automatable, it wouldn't
  have required novel investigation) and often DOES leave enduring value (the
  postmortem's action items genuinely improve the system).

GENUINELY toil: re-running the SAME manual diagnostic runbook for the SAME
  previously-diagnosed, well-understood alert pattern for the 40th time, with
  no automation ever built despite it recurring identically every time.
```

**Gotcha:** the line between these two is not always sharp in practice — precisely where measurement error creeps in.

- **Hidden toil** — an "investigation" category that doesn't distinguish "genuinely novel, unprecedented investigation" from "manually re-diagnosing a known, previously-solved pattern because nobody has automated the diagnostic yet" hides toil inside what looks like legitimate non-toil engineering work.
- **Consequence** — a framework that doesn't force this specific distinction will reliably under-count real toil, often substantially.

---

## The Toil Budget as an Operating Mechanism

Analogous to the error budget (`error-budget-policy-design.deep-dive.md`), a toil budget treats the ~50% target not as an aspirational guideline but as a ceiling with an explicit, pre-agreed organizational response when breached.

```
Toil budget policy (illustrative):
- Toil < 40% of team capacity: normal operations, no specific intervention needed.
- Toil 40-50%: flagged in the team's regular planning review; automation backlog
  items get prioritized ahead of an equivalent amount of new feature work.
- Toil > 50% (budget breached): the team's NEXT planning cycle must allocate a
  fixed minimum percentage (e.g. 25%) of total capacity specifically to toil-
  reduction automation work, tracked and reviewed explicitly, until toil
  measurement falls back under 50% for two consecutive measurement periods.
```

**Why this matters:** exactly as with the error budget, a toil percentage measured and reported with no attached organizational consequence when it exceeds target is a measurement without teeth.

- **Drift** — teams that "track toil" purely as an informational metric, without a pre-agreed policy response, see the number quietly drift upward indefinitely; nothing structurally forces a correction.
- **Late detection** — by the time it's noticed as a genuine problem (chronic on-call fatigue, missed project deadlines attributed vaguely to "being busy"), it has often compounded well past the point a modest automation investment could have addressed cheaply.

---

## Worked Example: 20% Measured Toil Masking a Real 45%

```
Initial measurement (quarterly time-tracking survey, self-reported, aggregated
across an 8-engineer SRE team):
  Toil: 20% of total team capacity
  Project engineering: 45%
  On-call/incident response: 20%
  Meetings/other: 15%

Conclusion drawn at the time: "comfortably under the 50% target, no action needed."
```

```
A deeper audit is prompted six months later, not because the 20% number raised
suspicion on its own, but because the team's actual felt experience (persistent
sense of being "too busy for project work," frequent complaints about repetitive
on-call pages) didn't match a comfortable 20% toil figure. The audit re-examines
the underlying ticket data directly, rather than relying on the quarterly survey:

Ticket category breakdown (re-tagged by an independent reviewer, not the
original ticket-closer, specifically checking the "investigation" bucket):
  - Tickets originally tagged "toil": 20% of total ticket-hours (matches the
    survey number -- this part was accurate)
  - Tickets originally tagged "investigation": 31% of total ticket-hours

  Of that 31% "investigation" bucket, the reviewer examined the actual ticket
  content and found:
  - 60% of "investigation" tickets were resolving the SAME five recurring
    alert patterns, each with an IDENTICAL, previously-documented diagnostic
    procedure already written up in a runbook from a prior incident -- this
    is not novel investigation, it is UN-AUTOMATED, REPETITIVE toil that was
    simply mistagged because "investigation" felt like the more accurate-
    sounding category to whoever closed each individual ticket, without
    anyone checking whether this specific alert pattern had already been
    seen and diagnosed before.
  - The remaining 40% of "investigation" tickets were genuinely novel,
    first-time-seen issues -- correctly non-toil.

Recomputed toil percentage:
  Original toil (20%) + reclassified toil from investigation bucket
  (60% of 31% = 18.6%) = approximately 38.6%. A further reclassification
  of a subset of "on-call" tickets that showed the same repeated-pattern
  characteristic adds another 6.4 points, bringing the team's corrected
  figure to approximately 45%.
```

**Why this matters:** the original 20% figure was not fabricated or carelessly measured — it was an honest tally of a taxonomy with a structural blind spot: an "investigation" category broad enough to absorb genuinely repetitive, automatable work under a label that sounded like legitimate non-toil engineering.

| | Original 20% | Corrected ~45% |
|---|---|---|
| Position vs 50% target | Comfortably under | Still technically under, but just barely |
| Planning conversation | "No action needed" | "We are one bad quarter away from breaching budget, and we have a specific, identified, automatable cause (five recurring alert patterns with zero automation investment) ready to address" |

> **Key insight:** any toil measurement framework needs a periodic, independent audit specifically targeting its own ambiguous/catch-all categories, not just a one-time taxonomy design — blind spots don't announce themselves; they quietly accumulate miscategorized toil exactly where the category names sound most legitimate.
