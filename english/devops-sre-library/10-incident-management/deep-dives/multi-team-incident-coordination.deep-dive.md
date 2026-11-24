# Deep Dive: Multi-Team Incident Coordination

## Why Cross-Cutting Incidents Are Structurally Different

Most incident command guidance (see `incident-command-system.deep-dive.md`) assumes a single incident with a single IC coordinating responders who, even if drawn from multiple sub-teams, are all ultimately working one agreed-upon problem within one team's ownership boundary.

**A cross-cutting incident breaks that assumption at the root:**

- **Shape** — a shared platform dependency (a service mesh control plane, a shared database cluster, a core authentication service) failing in a way that simultaneously affects several independently-owned product teams.
- **No single owner** — no team's on-call rotation "owns" the actual failing component from every affected team's perspective.
- **No single channel** — no pre-existing incident channel that all affected teams would naturally gravitate toward.

---

## The Specific Coordination Failure Modes

**1. Independent incident declaration for the same root cause.**

- Each affected team's own alerting fires independently (their own SLO burn-rate alerts, their own health checks).
- Without an explicit mechanism connecting these, each team's on-call engineer reasonably concludes "my service is having an incident" and declares separately.
- Result — a separate channel, a separate IC, and a separate investigation into what is, underneath, one single root cause.

**2. Duplicated or directly conflicting mitigation attempts.**

- Multiple teams independently diagnosing the same shared dependency can arrive at different, incompatible mitigation strategies and execute them simultaneously with no visibility into each other's actions.
- The canonical and genuinely common version:
  - One team rolls back the shared service to a last-known-good version.
  - Another team (believing the same shared service needs *more* capacity, not a rollback) simultaneously scales it up.
  - Neither action is coordinated against the other, and each can interfere with or mask the effect of the other.

**3. No single point of coordination across the team boundary.**

- Even when teams do recognize they're looking at the same underlying problem, without an established cross-team incident protocol there's often no natural authority structure for *whose* IC should take overall coordination.
- Normal org-chart deference doesn't cleanly apply across peer teams with no shared manager in the incident response path.
- Result — the exact authority-ambiguity problem ICS's single-IC principle exists to solve at the individual level, reproduced at the team level.

**Gotcha:** all three failure modes stem from the same root issue — the incident response structure was designed around team-scoped ownership boundaries, and a genuinely cross-cutting failure doesn't respect those boundaries.

- **Paradox** — the *default* behavior (each team's own on-call process kicking in independently, correctly, per its own design) is exactly the wrong behavior in aggregate for this specific incident shape.
- **Fix** — not "better individual on-call processes" (each team's process worked exactly as designed), but a structural layer above individual team processes specifically for incidents that span them.

---

## The "Incident Commander of Incident Commanders" Pattern

For genuinely cross-cutting incidents, the structural fix mirrors ICS's Area Command concept — one authority over several incidents, each with its own IC (not Unified Command, which is joint command of a single incident; see `incident-command-system.deep-dive.md`) — adapted for a single-organization, multi-team context: a designated cross-cutting coordination role — sometimes called a "major incident commander" or "duty manager."

| Role | Authority |
|---|---|
| Major incident commander | Recognizes when multiple team-level incidents share a root cause, merges them into a single coordinated response, and acts as the single point of authority *across* the individually-declared team incidents — owns overall sequencing/prioritization decisions affecting the shared dependency |
| Each team's own IC | Continues leading their own team's specific mitigation actions; defers shared-dependency decisions to the cross-cutting coordinator |

```
Normal (single-team) incident:
  IC -> Operations Lead -> Responders

Cross-cutting incident, correctly structured:
  Major Incident Commander (cross-team coordination authority)
  ├── Team A's IC (leads Team A's specific mitigation actions)
  ├── Team B's IC (leads Team B's specific mitigation actions)
  └── Platform team's IC (leads investigation/mitigation of the actual shared root cause)
```

**Why this matters:** this structure explicitly reserves "who gets final say on actions affecting the shared dependency" for one role.

- **Team ICs keep** authority over actions genuinely scoped to just their team — communicating to their own stakeholders, adjusting their own service's configuration in response to the shared outage.
- **Avoids chaos** — no overall coordination.
- **Avoids overreach** — a single IC trying to directly command engineers across teams they have no established relationship or technical context with.

---

## Worked Example: Conflicting Mitigations From Missing Cross-Visibility

A shared internal feature-flag/config service begins returning stale data intermittently after a bad deploy, affecting every service that queries it for runtime configuration. Two teams are independently paged by their own downstream symptoms:

```
Team A (Recommendations service): sees a spike in its own 5xx rate, traces it to
  the config service returning malformed flag values, and — believing the config
  service is simply overloaded — decides to roll the config service back to its
  previous deployed version to restore known-good behavior.

Team B (Pricing service): independently sees its own latency SLO burn-rate alert
  fire, traces it to the same config service, and — believing the config service
  is under-provisioned for current load (a plausible but, in this case, wrong
  diagnosis) — scales the config service's replica count up, expecting more
  capacity to resolve what it interprets as a load-related slowdown.
```

**What happened next:**

1. Both teams act within roughly four minutes of each other, with no shared channel and no visibility into the other's in-flight action.
2. The rollback (Team A) and the scale-up (Team B) execute against the same underlying deployment, producing a confusing intermediate state.
3. The scale-up briefly spins up new replicas still running the *bad* version — the rollback hadn't yet fully propagated when the scale-up's new replicas started.
4. The malformed-data symptom reappears intermittently even after Team A's rollback appeared to have resolved it.
5. The incident looks like it "came back," hiding the actual cause: two uncoordinated changes landing on the same system within the same few-minute window.

**The coordination practice that would have prevented it:**

```
1. Either team's on-call engineer, upon identifying the config service as the shared
   suspected root cause, posts that finding immediately to a wide-visibility channel
   (not just their own team's incident channel) — the specific trigger phrase worth
   normalizing: "this looks like it's actually [shared service], not just us."
2. A major incident coordinator role (whoever is designated/on-call for that function,
   or whoever is first to recognize the cross-cutting pattern, explicitly announcing
   they're taking that role) merges Team A's and Team B's separately-declared incidents
   into one shared channel/doc, with one agreed timeline.
3. Any mitigation action targeting the shared dependency is proposed in the merged
   channel and explicitly confirmed before execution — "I'm about to roll back
   the config service, anyone have an objection or a conflicting in-flight action?" —
   a simple, low-ceremony check that would have surfaced Team B's simultaneous
   scale-up before it executed.
```

- **Not heavyweight** — a single explicit check (propose before executing, in a shared space both teams can see) converts two uncoordinated, independently-reasonable actions into one coordinated decision.
- **Effect** — directly prevents the specific conflicting-mitigation failure mode this example illustrates.

> **Key insight:** the underlying discipline is identical to the single-IC "final say" principle from `incident-command-system.deep-dive.md`, just explicitly extended across a team boundary that a single team's own incident process was never designed to cover.
