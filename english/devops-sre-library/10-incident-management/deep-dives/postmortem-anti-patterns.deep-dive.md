# Deep Dive: Postmortem Anti-Patterns

## Beyond the Single-Root-Cause Gotcha: A Fuller Taxonomy

The Tier 1 file's gotcha covers "5 Whys producing a single linear root cause" — a real and common failure, but only one of several distinct ways a postmortem process degrades over time without anyone deciding to let it degrade. Each anti-pattern below is a *different* failure mode, with a different underlying cause and a different fix — treating them as one generic "bad postmortems happen" problem misses that the interventions don't overlap much.

---

## Anti-Pattern 1: Pure Historical Record, No Forward-Looking Action

A postmortem that thoroughly documents what happened (accurate timeline, correct technical explanation of the failure) but generates no concrete action items — or generates them but with no mechanism connecting them to actual engineering work getting prioritized and done — captures organizational memory without producing organizational change. The document is historically accurate and operationally inert.

**Why this happens:**

| Section | Nature | What happens |
|---|---|---|
| "What happened" | Naturally satisfying — a clear endpoint, you know when the timeline is complete | Done well |
| "What should change" | Harder, more contestable judgment calls about priority, ownership, and trade-offs against other work | Trails off into vague aspirational statements that never get tracked anywhere real |

**Fix:** action items must land in the same tracking system as all other engineering work — a ticket in the team's actual sprint board, not a markdown checklist inside the postmortem document itself that nobody revisits.

- **Why** — action items that exist only inside the postmortem document, disconnected from wherever the team actually tracks and prioritizes work, have a structurally low completion rate purely because they're invisible during normal planning.

---

## Anti-Pattern 2: Vague, Unowned, Undated Action Items

Covered at the Tier 1 level with the SMART-criteria contrast (see `postmortem-facilitation.deep-dive.md`'s action-item-quality section) — worth restating as its own named anti-pattern because it's the single most common postmortem failure in practice:

- **Examples** — "improve monitoring," "add more tests," "update the runbook," attached to no owner and no date.
- **Effect** — functionally indistinguishable from not writing an action item at all, except that it *looks* like follow-through happened.

**Gotcha:** a postmortem process can look healthy by volume (every incident produces 3-5 action items, consistently) while being completely hollow by this measure.

| Metric | What it tells you |
|---|---|
| Action item *count* | Nothing about improvement — an apparently thriving postmortem culture can produce near-zero actual systemic improvement |
| Action item *completion rate within a committed timeframe* | The metric that actually matters |

---

## Anti-Pattern 3: Stale Learning From Slow Postmortem Production

A postmortem that takes three weeks to produce and circulate has a specific, under-discussed cost beyond "the action items start late":

- **Participants forget** — by three weeks out, the people involved have naturally lost some of the situational detail and reasoning-in-the-moment context that made the investigation valuable in the first place.
- **Same dynamic, different phase** — the memory-degradation dynamic covered in `postmortem-facilitation.deep-dive.md`'s timeline-reconstruction section, applied to the *write-up and review* process, not just the initial timeline.
- **Audience moved on** — the broader team that would benefit from the lesson has often moved on to a different set of active concerns by the time a three-week-old postmortem circulates.
- **Net effect** — reduces both the quality of the retrospective discussion and the organizational attention it receives.

**Fix:** a committed postmortem SLA — a draft circulated within a specific number of business days, commonly 3-5 for a moderate-severity incident — tied to the same urgency the incident itself received.

- **Mismatch signal** — a SEV1 that triggered immediate, all-hands response but whose postmortem isn't drafted for three weeks reveals that the *learning* phase is prioritized far less than the *response* phase, despite both nominally being part of the same incident-management discipline.

---

## Anti-Pattern 4: The Hero-Narrative Postmortem

This is the most subtle and most under-recognized anti-pattern of the group.

- **Example language** — "thanks to Priya's deep knowledge of the legacy billing system, she was able to manually patch the running process in production and avert a much longer outage."
- **How it reads** — positive, grateful, even a form of deserved recognition.
- **Hidden cost** — it frames a risky, improvised, undocumented manual intervention as the *successful resolution* of the incident, rather than as evidence of a gap that forced that improvisation to be necessary in the first place.

**Why this is harmful, specifically:** praising the heroics normalizes the conditions that required them.

1. "Someone with deep tribal knowledge manually patching production under pressure" is narrated as the good outcome.
2. The actual systemic problem gets buried under the positive framing of the save — no documented, tested, safe procedure existed for this failure mode; recovery depended entirely on one specific person's undocumented knowledge being available and awake at the time.
3. Next time this failure mode occurs, if that same person isn't available, there is no equivalent path to resolution.
4. By celebrating the individual intervention rather than flagging the systemic fragility, the postmortem actively discourages the follow-up work that would actually reduce future risk — documenting the procedure, building a safer/faster/less tribal-knowledge-dependent path.

**Gotcha:** this anti-pattern is seductive precisely because it comes from a genuinely well-intentioned impulse (recognizing someone's real, valuable contribution under pressure). The fix is not to stop acknowledging good individual work, but to separate the two:

| Concern | Where it belongs |
|---|---|
| *Personal recognition* | Appropriate — ideally given directly and warmly outside the postmortem document itself |
| *Systemic analysis* | The postmortem — treats the need for that heroic intervention as itself a finding requiring an action item, not as the resolution |

---

## Worked Example: Rewriting a Hero-Narrative Excerpt Into a Systemic One

**Original (hero-narrative) excerpt, as actually drafted:**

> "The billing reconciliation job began silently corrupting records at 02:14. Thanks to Priya's
> deep familiarity with the legacy reconciliation codebase from her time maintaining it directly,
> she was able to identify the exact corrupting code path within 20 minutes and manually patch
> the running process in production to halt further corruption, preventing what would otherwise
> have been several more hours of accumulating bad data. Her quick thinking under pressure saved
> the day."

Read at face value, this looks like a successful, well-handled incident — fast diagnosis, fast mitigation, positive outcome. The systemic risk is entirely invisible in this framing.

**Rewritten (systemic, blameless) version:**

> "The billing reconciliation job began silently corrupting records at 02:14. Diagnosis required
> deep, specific familiarity with the legacy reconciliation codebase — familiarity that exists in
> this organization in only one person currently. That person was available and reachable at the
> time, which shortened time-to-mitigation to 20 minutes; had they not been reachable, no
> documented procedure or secondary expert existed to diagnose this failure mode, and mitigation
> time would likely have been measured in hours rather than minutes.
>
> This represents a single-point-of-failure risk in our incident-response capability, not just in
> the reconciliation system's code: our ability to respond to this specific failure mode currently
> depends entirely on one individual's availability and undocumented knowledge.
>
> Action items:
> 1. Document the corrupting code path and the manual mitigation steps taken, as a runbook,
>    owned by @billing-team, due 2026-12-12.
> 2. Identify and begin onboarding a second engineer with working familiarity with the
>    reconciliation codebase, owned by @billing-team-lead, due 2027-01-15.
> 3. Evaluate adding an automated guard (a data-integrity check that halts the reconciliation
>    job automatically on the specific anomaly pattern observed, rather than requiring manual
>    diagnosis to even detect corruption was occurring) as a longer-term structural fix,
>    owned by @billing-team, due 2027-01-30."

**What the rewrite changes:**

| | Original | Rewrite |
|---|---|---|
| Facts | Priya's expertise was real, her intervention genuinely effective, fast diagnosis genuinely limited impact | Every one of those true facts preserved |
| The *finding* | "An individual saved the day" | "The organization currently has a single-point-of-failure dependency on one individual's undocumented knowledge, which happened to not cause additional delay this time" |
| Output | Closes with gratitude | Three concrete, owned, dated action items addressing the actual systemic gap |

> **Key insight:** closing with gratitude implicitly signals "this is fine as long as Priya keeps being available," which is not an acceptable long-term reliability posture regardless of how well this particular incident turned out.
