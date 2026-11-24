# Deep Dive: Postmortem Facilitation

## Why Facilitation Technique Matters as Much as Template Structure

A postmortem document's structure (summary, timeline, root causes, action items) is necessary but not sufficient:

- **Process decides quality** — who's in the room, how the conversation is facilitated, and what questions get asked determine whether the output is genuinely useful or a superficial exercise that checks a box without surfacing real systemic insight.
- **Poor facilitation output** — postmortems that are technically complete but analytically shallow: accurate timelines with underdeveloped "root cause" sections that stop at the first plausible-sounding explanation.

---

## Timeline Reconstruction: Sourcing From Evidence, Not Memory

Human memory of a stressful incident reconstructed days later is unreliable and prone to post-hoc rationalization (unconsciously constructing a narrative that makes past actions seem more logical/inevitable than they felt in the moment — hindsight bias). A rigorous timeline is built from evidence sources, cross-referenced:

```
Evidence sources, roughly in order of reliability for exact timing:
1. Monitoring/alerting system logs (exact timestamps, automatically recorded)
2. Chat/incident channel logs (timestamped messages, if the team communicated in a persistent channel during the incident)
3. Deployment/CI system logs (exact timestamps for any deploys/changes during the window)
4. Version control history (commit timestamps for any emergency fixes pushed during the incident)
5. Human recollection (least reliable for exact timing, most valuable for capturing reasoning/context behind decisions)
```

**The scribe role** (see Tier 1) exists specifically to capture timestamped actions *during* the incident, precisely because post-hoc reconstruction from memory alone is known to be unreliable.

- **Memory-only postmortem** — built days after the fact without a contemporaneous scribe record, it systematically underestimates how much uncertainty and trial-and-error actually occurred.
- **Why** — memory tends to compress and rationalize the messy middle of an investigation into a cleaner narrative than what was actually experienced.

---

## The "Five Whys" Technique: Correct Use and Common Misuse

The Five Whys technique (repeatedly asking "why" to drill from a surface symptom to underlying causes) is genuinely useful when applied as a **branching** exploration rather than a **linear chain**:

```
MISUSE (linear, stops at first plausible answer per level):
Why did the service go down? -> Database connection pool exhausted.
Why was the pool exhausted? -> A traffic spike.
Why was there a traffic spike? -> A marketing campaign launched.
[Conclusion: "root cause" = marketing campaign timing wasn't coordinated with engineering]

CORRECT (branching, multiple contributing "whys" explored at each level):
Why did the service go down? -> Database connection pool exhausted.
  Why was the pool exhausted?
    -> A traffic spike (external trigger)
    -> AND the pool size was configured for average, not peak, load (capacity planning gap)
    -> AND there was no circuit breaker to shed load gracefully when the pool neared exhaustion (missing resilience pattern)
    -> AND the alert for pool utilization approaching capacity had a threshold set too close to 100%,
       giving no lead time to react before actual exhaustion (alerting design gap)
```

- **What branching surfaces** — *four* independent, individually addressable contributing factors (capacity planning, missing circuit breaker, alert threshold tuning, and the external trigger itself) rather than one, each generating its own potential action item.
- **Link to Tier 1** — a direct, concrete illustration of the Tier 1 gotcha about multiple contributing factors.
- **The tool isn't flawed** — Five Whys is a *tool* for surfacing them systematically; the common failure is using it as if only one branch at each level exists, stopping at the first plausible-sounding chain rather than exploring what else contributed in parallel.

---

## Facilitating the "What Went Well" / "Where We Got Lucky" Sections

These sections are frequently treated as perfunctory (a brief, generic "the team responded quickly" filler) but are genuinely valuable when facilitated well:

**"What went well"** should capture specific, replicable practices worth reinforcing — not vague praise.

| Example | Useful? |
|---|---|
| "The on-call engineer correctly used the database runbook within 5 minutes of the page, which directly shortened time-to-mitigation" | Yes — identifies a specific practice to continue/reinforce |
| "The team worked well together" | No — too vague to act on or replicate deliberately |

**"Where we got lucky"** is a distinct and often-skipped category — identifying moments where the outcome could plausibly have been much worse if a specific condition had been slightly different, *even though* that worse outcome didn't actually occur this time.

- **Example** — "If this had happened during our peak traffic window instead of 2am, the impact would have been 10x larger."
- **Example** — "If the on-call engineer hadn't happened to have recently worked on this exact subsystem, diagnosis would likely have taken much longer."
- **Why it matters** — these counterfactuals represent genuine systemic risk that a postmortem focused purely on "what actually happened" would miss entirely.
- **The trap** — the bad outcome didn't materialize this time, but the underlying fragility that would have produced it under slightly different circumstances absolutely did exist, and remains unaddressed unless explicitly called out.

---

## Action Item Quality: SMART Criteria Applied to Postmortems

A postmortem's long-term value is almost entirely a function of whether its action items actually get completed — vague, unowned, or unrealistic action items are the single most common reason postmortem processes degrade into box-checking exercises over time.

```
WEAK: "Improve monitoring for the database layer." (no owner, no specific scope, no completion criteria)

STRONG: "Add an alert for connection pool utilization exceeding 70% (current threshold is 95%,
too close to actual exhaustion to provide useful lead time), owned by @database-team,
target completion by 2026-11-15." (specific, owned, measurable, deadlined)
```

**Gotcha — action items that are actually just "write a runbook" or "add more monitoring" as a catch-all for every postmortem:**

- **Symptom** — these generic action items, repeated across many postmortems without ever meaningfully changing in specificity, are a sign the postmortem process has become ritualistic rather than genuinely diagnostic.
- **Healthy process** — produces a *mix* of action item types (monitoring improvements, yes, but also architectural changes, process changes, capacity adjustments, training needs) proportional to what the actual contributing-factor analysis surfaced.
- **Unhealthy process** — a reflexive default pair of generic suggestions attached to every incident regardless of its actual causes.

---

## Facilitator Role: Keeping the Discussion Productive

A dedicated facilitator (ideally not the person most directly involved in causing or responding to the incident, to reduce defensiveness and bias) actively manages the discussion to avoid two common failure patterns:

1. **Premature closure**: the group converges on a plausible-sounding explanation quickly and stops probing further, especially under social pressure to "wrap up" a potentially uncomfortable discussion.
   - Counter — the facilitator explicitly asks "what else contributed to this" and "are we sure this is the full picture" even after a seemingly satisfying explanation has been offered.
2. **Litigating blame indirectly**: even in nominally blameless cultures, discussion can drift into implicit blame-assignment through phrasing.
   - Blame-oriented — "why didn't you check X before deploying."
   - Systems-oriented — "what would have made it easier to catch X before this deployment reached production."
   - Counter — the facilitator actively reframes blame-oriented questions into systems-oriented ones in real time, modeling the blameless framing rather than simply asserting it as a stated value at the start of the meeting and hoping it holds.

---

## Postmortem Review and Organizational Learning Beyond a Single Incident

**Gotcha — postmortems as isolated documents, never aggregated or cross-referenced:** an individual postmortem's value is necessarily limited to the specific incident it covers.

- **Aggregate question** — are the same systemic gaps (a particular service's alerting being chronically inadequate, a particular class of deployment risk recurring) showing up across multiple, seemingly unrelated incidents?
- **Different activity** — this cross-incident pattern recognition is explicitly a different activity from writing any single postmortem well.
- **What's missed without it** — systemic patterns that only become visible when looking across many incidents at once.
- **Practice** — sometimes called a "postmortem of postmortems," conducted quarterly or after some threshold number of incidents, specifically to surface this class of insight.
