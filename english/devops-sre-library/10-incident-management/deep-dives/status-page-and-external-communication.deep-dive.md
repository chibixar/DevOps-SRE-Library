# Deep Dive: Status Pages & External Communication

## The Internal-to-External Declaration Lag

Internal incident declaration (roles assigned, communication channel opened, see `incident-management.md`'s lifecycle) and external status-page publication are two distinct events, separated by a gap that is itself a deliberate (or accidentally neglected) design decision.

```
T+0:00  Alert fires, internal incident declared, responders paged
T+0:0?  <- the gap: how long until something appears on the public status page?
T+0:10  (well-handled) Status page updated: "Investigating elevated error rates"
T+0:45  (poorly-handled) Status page updated, only after a surge of customer support tickets
        forces someone to notice no external communication has happened yet
```

**Why this gap matters for customer trust, specifically** — customers experiencing a problem and finding no acknowledgment on the status page draw one of two conclusions, both bad:

| Customer conclusion | What it implies |
|---|---|
| "They don't know yet" | Inadequate internal monitoring |
| "They know and aren't telling us" | A trust-eroding lack of transparency |

- **Neither read is accurate** during the legitimate triage window — but the *absence* of any public signal doesn't communicate "we're triaging," it communicates nothing, and silence defaults to the worse interpretation in the customer's mind.
- **Better** — a short, deliberately vague-but-honest initial post ("We are investigating reports of elevated error rates. Updates to follow.") posted quickly.
- **Worse** — a more detailed, accurate post delayed by 30+ minutes while the internal team gathers full certainty before saying anything publicly.

> **Key insight:** speed of acknowledgment matters more than completeness of the first message.

**Gotcha:** the common organizational failure mode is not "the team doesn't care about external communication" — it's that no one owns the explicit *decision* of when to post externally during the first few minutes of an active internal incident, because attention is (correctly) on mitigation.

- **Why the Communications Lead role exists** (see `incident-management.md`) — as a distinct, assigned responsibility from the moment of declaration.
- **Without an owner** — "post to the status page" is nobody's first instinct under pressure; it gets forgotten until customer-support ticket volume forces it back onto someone's radar.
- **By then** — the trust cost of the silence gap has already been paid.

---

## Component-Level vs Service-Level Granularity

A status page's structural granularity is a genuine trade-off, not a solved problem:

| | Service-level (one status per overall product) | Component-level (status per sub-feature/region/API) |
|---|---|---|
| Customer clarity when their specific feature is unaffected | Poor — a single "degraded" badge for the whole product makes an unaffected customer unnecessarily worried about functionality that's actually fine | Good — a customer checking "Checkout API" status specifically sees it's green even while, say, "Reporting Dashboard" is degraded |
| Noise / maintenance burden | Low — one status to maintain, simple to update under pressure | Higher — someone must correctly map the incident's actual blast radius onto specific components in real time, which can itself be wrong or incomplete early in an incident when scope isn't yet fully understood |
| Risk of under-communicating | Lower — a broad "degraded" status errs toward over-inclusion | Higher — an incident that turns out to affect more components than initially scoped can leave some genuinely-affected components incorrectly shown as healthy until the mapping is corrected |

**Why this matters:**

- **Too coarse** — hides that a customer's actually-unaffected workflow is fine, generating unnecessary support load and unnecessary customer anxiety.
- **Too fine** — risks components being incorrectly marked healthy during the early, still-being-scoped phase of an incident, when the actual blast radius genuinely isn't fully known yet — appearing *more* precise than the team's actual certainty justifies.

**The practical resolution** most mature status pages converge on:

1. Component-level granularity for steady-state.
2. Early in an incident, default to marking a **broader** set of plausibly-affected components as "investigating."
3. Narrow the affected-component list down as scope becomes clearer.

> **Key insight:** err toward over-inclusion during uncertainty rather than under-inclusion.

---

## Subscriber Notification Mechanics and Their Own Failure Modes

Status pages typically offer subscription (email, SMS, webhook, RSS) so customers don't need to manually poll the page — but the notification fan-out system has its own infrastructure, and that infrastructure can itself be affected by the same incident it's meant to communicate about.

**The specific failure mode**: if the status-page/notification platform shares underlying infrastructure with the affected production system (a self-hosted status page running in the same cloud account/region as the outage, or an email-sending service that depends on the same database cluster that's currently down), a sufficiently severe incident can degrade the *communication* channel at exactly the moment it's needed most.

**Why this matters as a design requirement, not just a theoretical risk:**

- **Standard mitigation** — host the status page and its notification pipeline on genuinely independent infrastructure from the production system it reports on.
- **Why SaaS exists here** — most third-party status-page SaaS products (Statuspage, Instatus, and similar) exist specifically to provide this independence by default.
- **Self-hosted risk** — a self-hosted status page sharing infrastructure with the monitored system reintroduces the exact single-point-of-failure risk a status page's own core purpose is meant to route around.

**Gotcha:** a team evaluating "should we build our own status page" should treat this infrastructure-independence requirement as a hard constraint, not an afterthought — a status page that goes down together with the service it's reporting on has failed at its one job in exactly the scenario it exists for.

---

## Worked Example: Well-Handled vs Poorly-Handled Communication Timeline

Same hypothetical incident for both timelines: a checkout service outage causing roughly 80% of purchase attempts to fail, lasting 95 minutes total.

**Poorly-handled:**

```
T+0:00   Internal incident declared. No one explicitly owns external communication.
T+0:38   First status page update appears — "Investigating an issue with checkout" —
         prompted only after customer support escalates a spike in complaint tickets.
T+1:15   Second update — "Issue identified, fix in progress" — vague, no detail on
         scope or expected timeline, posted 37 minutes after the first update with
         no interim "still working on it" message in between.
T+1:35   Resolution posted — "Issue resolved." No root-cause summary, no acknowledgment
         of the duration or impact, no indication a postmortem will follow.
```

**Customer-facing cost:**

- **First silent gap** — 38 minutes where affected customers had no public acknowledgment at all.
- **Second silent gap** — 37 minutes during active mitigation.
- **Tone mismatch** — a closing message that doesn't match the actual severity customers experienced (an 80%, 95-minute outage described in a single terse sentence); the mismatch between message tone and lived customer experience is itself a trust cost, read as dismissiveness even if unintentional.

**Well-handled:**

```
T+0:04   Status page: "We are investigating reports of checkout failures. Updates
         every 15 minutes." (Communications Lead posts immediately upon declaration,
         before full scope is even known — honest about uncertainty, not about
         premature detail.)
T+0:19   "Confirmed: checkout is failing for a majority of users. Our team has
         identified a likely cause and is working on mitigation. Next update by T+0:34."
T+0:34   "Mitigation is in progress; we expect to see recovery within the next
         15-20 minutes. Next update by T+0:49."
T+0:49   "Recovery is taking longer than estimated; mitigation continues.
         Next update by T+1:04."
T+1:04   "Still working on mitigation. Next update by T+1:19."
T+1:19   "A further fix is being rolled out. Next update by T+1:34."
T+1:34   "Checkout has been restored and we're monitoring to confirm full recovery.
         Impact: approximately 95 minutes, affecting most checkout attempts during
         that window. A detailed postmortem will be published within 5 business days."
T+1:50   "Confirmed stable. Incident closed."
```

**What makes it work:**

- **Predictable cadence** — every update arrives on a pre-committed interval, matching the internal discipline described in `incident-management.md`'s "next update: time of next scheduled update, even if no new information" template.
- **No unexplained silence** — customers never experience a gap longer than the pre-committed interval.
- **Honest close** — the closing message explicitly matches the actual severity and commits to a concrete postmortem follow-up.

> **Key insight:** a genuinely bad outage becomes one where the *handling* of it did not compound the damage with an additional, avoidable trust cost.
