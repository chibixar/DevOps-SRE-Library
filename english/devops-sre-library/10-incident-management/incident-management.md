# Incident Management

## Table of Contents
- [What Counts as an Incident](#what-counts-as-an-incident)
- [Severity Classification](#severity-classification)
- [Incident Roles](#incident-roles)
- [The Incident Lifecycle](#the-incident-lifecycle)
- [On-Call Practices](#on-call-practices)
- [Communication During an Incident](#communication-during-an-incident)
- [Postmortems](#postmortems)
- [Blameless Culture](#blameless-culture)
- [Runbooks](#runbooks)
- [Alert Fatigue & On-Call Sustainability](#alert-fatigue--on-call-sustainability)
- [Common Production Failure Patterns](#common-production-failure-patterns)

---

## What Counts as an Incident

An incident is an unplanned event causing (or risking) a degradation in service that requires a coordinated human response beyond what automated remediation already handles.

The threshold for declaring an incident matters organizationally:

| Declaration bar | Consequence |
|---|---|
| Too high | Real problems get handled ad-hoc without the structure/visibility an incident process provides |
| Too low | Incident fatigue — dilutes the signal of "this is serious" that formal incident declaration should carry |

**Gotcha:** teams without a clear, low-friction incident declaration process often under-declare — engineers quietly fix problems solo rather than invoking a formal process perceived as heavyweight or blame-inviting, losing the benefits of coordinated response, broader visibility, and the postmortem learning loop that formal incident handling provides, even for issues that technically warrant it.

---

## Severity Classification

| Severity | Typical definition | Response expectation |
|---|---|---|
| SEV1 / P1 | Complete outage or severe, widespread user impact | Immediate, all-hands-on-deck, executive visibility |
| SEV2 / P2 | Significant but partial degradation | Immediate response, narrower team involvement |
| SEV3 / P3 | Minor impact, workaround available | Business-hours response acceptable |
| SEV4 / P4 | Cosmetic or negligible impact | Handled as normal work, no incident process needed |

**Gotcha:** severity should be assigned based on **actual or imminent user impact**, not based on how technically interesting or how much effort the underlying fix requires — a trivial one-line config fix causing a complete outage is still SEV1; a fascinating, deep technical bug affecting zero users in production is not an incident at all, regardless of how much engineering attention it might deserve as a non-incident task.

---

## Incident Roles

| Role | Responsibility |
|---|---|
| Incident Commander (IC) | Owns the overall response — coordinates, makes final calls on prioritization, is NOT necessarily the person fixing the technical problem |
| Operations Lead / Technical Lead | Drives the actual technical investigation and mitigation |
| Communications Lead | Manages updates to stakeholders, status pages, customer-facing communication — frees the IC and technical responders from interruption |
| Scribe | Maintains a timestamped log of actions taken, decisions made, and key findings — critical input for the postmortem |

**Gotcha:** the most common incident-command anti-pattern is the IC also trying to personally debug the technical problem.

- **Why it's dangerous** — a single point of failure: if the IC is heads-down in a terminal, who's actually coordinating?
- **Why the role is defined this way** — the IC is a coordination function, distinct from the technical responder role.
- **Small-org exception** — the same person sometimes fills both roles out of necessity; a known trade-off, not an ideal state.

---

## The Incident Lifecycle

```
Detection -> Triage -> Declaration -> Investigation -> Mitigation -> Resolution -> Postmortem -> Follow-up actions
```

- **Detection**: automated (alerting) or human-reported (customer complaint, internal observation).
- **Triage**: initial severity assessment and routing to the right responders.
- **Declaration**: formal incident process invoked (roles assigned, communication channels opened).
- **Investigation**: root cause hypothesis formation, data gathering (this is where the observability three-pillars workflow from `09-observability` is actively exercised).
- **Mitigation**: stopping the bleeding — often distinct from fixing the root cause (rolling back a bad deploy mitigates immediately; understanding *why* the deploy was bad is separate, subsequent work).
- **Resolution**: confirmed return to normal service levels.
- **Postmortem**: structured retrospective analysis (see below).
- **Follow-up actions**: concrete, tracked action items from the postmortem, actually completed (not just written down and forgotten).

**Gotcha — conflating mitigation with root-cause fix:** under pressure, there's a strong pull to find and fix the "real" root cause immediately rather than taking the faster mitigation path (rollback, failover, feature-flag disable).

- **Cost** — prioritizing root-cause investigation over available fast mitigation during an active, ongoing incident prolongs user impact unnecessarily.
- **Rule** — mitigate first, understand deeply afterward (in the postmortem), unless the mitigation path is genuinely unclear or unavailable.

---

## On-Call Practices

```
Escalation policy example:
1. Primary on-call paged, 5-minute ack window
2. No ack -> Secondary on-call paged
3. No ack -> Team lead / manager escalation
4. No ack -> Broader organizational escalation
```

**Gotcha:** the ack window must be tuned, not copied.

| Ack window | Failure mode |
|---|---|
| Too short | False escalations from a responder who's actively working but hasn't formally acknowledged yet |
| Too long | Delays genuine escalation when a responder is actually unavailable (asleep, no signal) |

> **Key insight:** tuning this window based on realistic response-time expectations for the specific service's severity profile matters more than copying a generic industry default.

---

## Communication During an Incident

**Gotcha:** technical responders personally fielding a stream of "any updates?" messages from stakeholders during active investigation is a significant, avoidable drain on focus during exactly the time focus matters most.

- **Fix** — a dedicated communications lead, or a scheduled cadence of updates (e.g. "update every 30 minutes regardless of progress").
- **Effect** — decouples stakeholder communication from the technical investigation: responders focus without interruption, stakeholders still receive timely, predictable updates.

```
Status update template (internal):
[TIME] Current status: <brief, factual>
Impact: <who/what is affected, how severely>
Actions in progress: <what's being done right now>
Next update: <time of next scheduled update, even if no new information>
```

**Gotcha:** promising a specific resolution ETA before genuinely knowing one is a common, understandable pressure-driven mistake that erodes trust when the ETA passes without resolution — "next update in 30 minutes" (a commitment to communicate, not to resolve) is safer and more honest than "should be fixed in 30 minutes" (a commitment to an outcome you don't yet control).

---

## Postmortems

A postmortem is a structured written analysis produced after an incident, focused on understanding contributing factors and generating concrete follow-up actions — not a report assigning individual blame.

```
Postmortem structure (standard sections):
1. Summary (one paragraph, what happened and impact)
2. Timeline (timestamped sequence of detection, key actions, resolution)
3. Root cause(s) (often multiple contributing factors, not a single "root" cause)
4. Impact (quantified: duration, users affected, error budget consumed, revenue if applicable)
5. What went well
6. What went poorly / where we got lucky
7. Action items (specific, owned, tracked to completion)
```

**Gotcha — "5 Whys" producing a single linear root cause:** real incidents are almost always the product of multiple contributing factors interacting — a monitoring gap, a missing safeguard, a process shortcut under time pressure, a genuine code bug.

- **Warning sign** — a postmortem that identifies exactly one "root cause" has usually stopped investigating too early.
- **Goal** — identify the *set* of contributing factors and systemic conditions that allowed the incident to happen and to reach the severity it did, not a single person or single line of code to point at.

---

## Blameless Culture

Blameless postmortems operate from the premise that individuals generally act reasonably given the information, pressures, and incentives available to them at the time — the useful question is "what about our systems/processes allowed this mistake to happen and reach production impact," not "who made the mistake."

**Why this isn't just a nicety — it has a measurable operational effect:**

1. A culture where incidents are followed by blame (explicit or implicit) trains engineers to hide, minimize, or delay reporting problems to avoid personal consequences.
2. That directly degrades the organization's actual ability to detect and learn from issues.
3. Which in turn degrades long-term reliability.

> **Key insight:** blamelessness is an instrumental practice for improving systemic reliability, not merely a cultural/HR preference — organizations that understand this distinction tend to implement it more rigorously than ones treating it as a soft value statement.

**Gotcha:** "blameless" does not mean "no accountability" — individuals and teams remain responsible for *following through on action items* and for genuinely engaging with the retrospective process; blamelessness is specifically about not punishing the honest mistake that caused the incident, not about absolving all forms of accountability for the response and follow-up.

---

## Runbooks

A runbook is a documented, step-by-step procedure for responding to a specific, recurring, known failure mode — designed to let an on-call engineer (potentially unfamiliar with the specific subsystem, at 3am) execute a known-good remediation without needing deep system expertise in the moment.

```markdown
## Runbook: Database Connection Pool Exhaustion

### Symptoms
- Alert: `DatabaseConnectionPoolSaturation` firing
- Application logs show "connection pool exhausted" errors
- API error rate elevated for endpoints hitting the database

### Immediate Mitigation
1. Check current pool utilization: `kubectl exec -it <pod> -- curl localhost:9090/metrics | grep db_pool`
2. If a specific recent deploy correlates, consider rollback first: `kubectl rollout undo deployment/api`
3. If pool size is simply undersized for current load, scale pool size via ConfigMap: ...

### Escalation
If mitigation doesn't resolve within 15 minutes, escalate to database team via #db-oncall
```

**Gotcha:** runbooks that are written once and never validated/updated against the actual current system drift out of accuracy as the system evolves.

- **Worse than none** — a runbook referencing a command, endpoint, or configuration that no longer exists costs time during an actual incident to discover it's wrong, and consumes trust in runbooks generally.
- **Fix** — periodic runbook review/testing, ideally via actual game-day exercises, not just reading through them.

---

## Alert Fatigue & On-Call Sustainability

**Gotcha:** a high volume of low-value pages trains on-call engineers to respond with reduced urgency/attention to every page, including genuine ones.

- **Low-value pages** — alerts that are frequently false-positive, non-actionable, or for conditions that self-resolve before a human could meaningfully intervene.
- **Effect** — a direct, measurable degradation of incident response effectiveness caused purely by alert volume/quality, independent of the on-call engineer's skill or diligence.
- **Technical mitigation** — symptom-based, burn-rate alerting; see `09-observability`'s alerting design section.
- **Organizational response** — treat sustained high page volume as itself an incident-worthy signal requiring investigation and alert-quality remediation, not merely an inconvenience to tolerate.

---

## Common Production Failure Patterns

- **Incident declared too late**: a problem handled informally/solo for an extended period before formal incident process kicks in, losing early-incident time that formal coordination, broader visibility, and communication could have used more effectively.
- **No single IC, or IC also doing hands-on technical work**: see Incident Roles gotcha above.
- **Postmortem action items never completed**: action items tracked in a postmortem document that's never revisited, with no ownership or deadline enforcement, representing a well-understood but unaddressed risk resurfacing in a future, often very similar, incident.
- **Runbook drift**: see Runbooks gotcha above.
- **Repeat incidents from the same root cause**: a strong signal that either the postmortem process isn't producing effective action items, or action items aren't being completed — tracking "repeat incident rate" for the same underlying cause is a useful meta-metric for the health of the incident management process itself, not just individual incidents.

**Gotcha:** most of these patterns are process failures, not technical ones — they recur until the process itself (declaration bar, IC role, action-item tracking) is fixed.
