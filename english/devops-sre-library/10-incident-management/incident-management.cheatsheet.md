# Incident Management — Cheatsheet

## Severity Classification

| Severity | Definition | Response |
|---|---|---|
| SEV1/P1 | Complete outage, severe widespread impact | Immediate, all-hands, exec visibility |
| SEV2/P2 | Significant partial degradation | Immediate, narrower team |
| SEV3/P3 | Minor impact, workaround exists | Business-hours OK |
| SEV4/P4 | Cosmetic/negligible | Normal work, no incident process |

Severity = actual/imminent USER IMPACT, not technical interestingness or fix effort.

## Incident Roles

| Role | Responsibility |
|---|---|
| Incident Commander (IC) | Coordinates — NOT the one debugging |
| Technical Lead | Drives investigation/mitigation |
| Communications Lead | Stakeholder updates, status page |
| Scribe | Timestamped action/decision log |

## Incident Lifecycle

```
Detection -> Triage -> Declaration -> Investigation -> Mitigation -> Resolution -> Postmortem -> Follow-up
```

Mitigate first (rollback/failover/flag-off), understand root cause afterward.

## Postmortem Structure

1. Summary
2. Timeline
3. Root cause(s) — plural, usually multiple contributing factors
4. Impact (quantified)
5. What went well
6. What went poorly / where we got lucky
7. Action items (owned, tracked)

## Blameless Culture

Blameless = don't punish the honest mistake. NOT the same as no accountability — follow-through on action items still matters.

## Status Update Template

```
[TIME] Status: <factual>
Impact: <who/what affected>
Actions in progress: <what's happening now>
Next update: <time, even if nothing new>
```

Commit to communication cadence, not unverified resolution ETAs.

## Gotchas (one-liners)

- Too-high a declaration bar → real incidents handled informally, losing coordination/visibility benefits.
- IC debugging personally = single point of failure in coordination.
- "5 Whys" → single linear root cause is usually stopping too early; most incidents have multiple contributing factors.
- Runbooks not validated against current system drift into actively harmful inaccuracy.
- High page volume trains responders to under-react even to genuine pages — treat as its own incident.
- Repeat incidents from the same cause = signal the postmortem/action-item process itself is failing.
