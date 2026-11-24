# Deep Dive: Severity Escalation & Paging Architecture

## The Technical Pipeline Behind "Someone Gets Paged"

Paging is a multi-stage pipeline, not a single notification — understanding each stage matters for diagnosing both "why didn't anyone get paged" and "why did 40 people get paged for one problem":

```
Alert fires (Prometheus Alertmanager / Sage / similar)
   -> Routing: which service/team owns this alert? (ownership mapping, often by label match)
   -> Deduplication/grouping: does this alert correlate with others already firing?
   -> Escalation policy: who gets notified, in what order, with what ack window?
   -> Notification delivery: push/SMS/phone call via the paging platform
   -> Acknowledgment tracking: did a human confirm receipt within the window?
```

---

## Alert Routing: Ownership Mapping and Follow-the-Sun

Routing determines *which team* (not yet which specific person) an alert belongs to — typically via a label-based mapping maintained alongside the alerting rules themselves:

```yaml
# Alertmanager routing tree (illustrative)
route:
  receiver: catch-all          # the root route must have a default receiver
  routes:
    - matchers: [ team="checkout" ]
      receiver: checkout-pagerduty
    - matchers: [ team="payments" ]
      receiver: payments-pagerduty
      routes:
        - matchers: [ severity="page" ]
          receiver: payments-pagerduty-urgent
```

**Follow-the-sun routing** layers a time-of-day dimension on top of ownership — a global organization with engineers across time zones can route the *same* service's pages to whichever regional team is currently in business hours, falling back to a genuinely 24/7 on-call rotation only for severities that can't wait for the next region to come online.

**Gotcha:** routing rules drift out of sync with actual team ownership as services are re-platformed, renamed, or transferred between teams.

- **Example** — a `team: checkout` label routing to a Slack channel and on-call rotation that was disbanded eight months ago silently fails (or routes to whoever happens to still be subscribed to that legacy channel).
- **Why it's silent** — no error is surfaced anywhere, since the routing rule itself is syntactically valid even when organizationally stale.
- **Rule** — routing configuration needs the same periodic review discipline as runbooks (see `incident-management.md`'s runbook-drift gotcha); it is exactly as perishable.

---

## Escalation Policy Engines: Layered Ack Windows

An escalation policy defines what happens when the first-notified person doesn't acknowledge within a bounded window — a layered structure, not a single notification attempt:

```
Layer 1: Primary on-call paged. Ack window: 5 minutes.
Layer 2 (no ack): Secondary on-call paged. Ack window: 5 minutes.
Layer 3 (no ack): Team lead paged directly (phone call, not just push notification).
Layer 4 (no ack): Broader organizational escalation (engineering manager, secondary team).
```

**Why ack-window tuning is a real engineering decision, not an arbitrary default:**

| Window | Failure mode |
|---|---|
| Too short (60-90 seconds) | False escalations against a responder who is actively investigating but hasn't formally tapped "acknowledge" yet — doubling up notifications and confusing an otherwise fine response |
| Too long (20+ minutes) | Delays genuine escalation when the primary responder is actually unreachable (asleep, phone on silent, no signal), extending user-facing impact for no benefit |

> **Key insight:** calibrate the window against the *realistic* time for a woken, context-switching human to reach for their phone and tap acknowledge for this specific severity tier — not copied wholesale from a vendor's default template without considering the actual team and service profile.

---

## Deduplication and Grouping: Why 200 Alerts Should Produce One Page

A single underlying failure (a shared database cluster going down, a core network path failing) routinely causes *every* downstream consumer's health checks and SLO alerts to fire simultaneously — without grouping, this produces one page per alert per affected service, which for a sufficiently central dependency can mean dozens or hundreds of individual pages for what is, from a human responder's perspective, exactly one problem.

```yaml
# Alertmanager grouping config
route:
  receiver: catch-all
  group_by: ['alertname', 'cluster']
  group_wait: 30s
  group_interval: 5m
  repeat_interval: 4h
```

- `group_by` determines which alerts are bundled into a single notification — alerts sharing the listed label values are grouped together rather than each generating an independent page.
- `group_wait` is a short buffer after the *first* alert in a group fires, during which Alertmanager waits to see if more related alerts arrive before sending the (now potentially larger) grouped notification — trading a small amount of initial delay for a much more complete, less fragmented first notification.
- `inhibition rules` (a related, distinct mechanism) explicitly suppress lower-severity alerts entirely when a higher-severity alert covering the same root cause is already firing.
  - Example — suppress every individual service's "elevated latency" alert when a "database cluster down" alert for the same cluster is already active.
  - Distinction — grouping bundles related alerts into one notification; inhibition prevents some alerts from generating a notification at all.

---

## Worked Example: 150 Pages Without Grouping, One Page With It

**The incident:** a shared Redis cluster used for session storage and caching by 12 independent product services fails over unexpectedly, and the failover briefly drops all existing connections.

- **Per service** — its own SLO-based burn-rate alert (see `09-observability/deep-dives/alerting-design-burn-rate-multiwindow.deep-dive.md`) plus a separate Redis-connectivity health-check alert.
- **Total** — 24 distinct alert rules across the full set of 12 services.
- **Timing** — each rule independently crosses threshold within the same 90-second window as connections drop across the fleet.

```
Without grouping/inhibition:
  24 alert rules * roughly 6 escalation-policy notification attempts each
  (accounting for some alerts needing a second escalation layer before ack)
  ≈ 144-150 individual page/SMS/call notifications fired within about 3 minutes,
  landing on the primary and secondary on-call for all 12 affected teams simultaneously.
```

**Human result:** twelve different on-call engineers, each paged for what looks like an isolated problem in their own service, independently begin investigating their own service's logs and metrics.

- None of them initially has visibility that this is a single shared-dependency failure.
- Several begin drafting separate incident declarations for what they each believe is their own service's unique outage.

**With grouping and inhibition correctly configured:**

```yaml
route:
  receiver: catch-all
  group_by: ['cluster']
  group_wait: 30s
  routes:
    - matchers: [ dependency="redis-shared-sessions" ]
      receiver: platform-oncall
      continue: false   # do not also fall through to each service's individual routing

inhibit_rules:
  - source_matchers: [ alertname="RedisClusterDown" ]
    target_matchers: [ alertname=~".*(HighErrorBudgetBurn|RedisConnectivityFailed)" ]
    equal: ['cluster']
```

- **The `inhibit_rule`** suppresses every individual service's burn-rate and Redis-connectivity alert specifically when `RedisClusterDown` (the actual root-cause signal, fired from monitoring the Redis cluster directly) is already active and shares the same `cluster` label.
- **Result** — what would have been 150 notifications collapses into a single page to the platform on-call team.
- **Blast-radius context** — inhibited alerts are not included in the notification, so the `RedisClusterDown` annotation must list (or link to) the 12 dependent services, giving the responder that context on the one page rather than needing to reconstruct it from 12 separate incident threads after the fact.

**Why this matters:** the fix here isn't "page fewer people" as a goal in itself — the *correct* response to this incident is a single coordinated investigation of the shared Redis cluster.

| | 12 independent investigations of 12 symptom services | 1 correctly-scoped investigation |
|---|---|---|
| Resolution speed | Worse — 12 engineers duplicating root-cause analysis on the same underlying problem | Better |
| Responder fatigue | 12 people paged and context-switched out of other work for a problem only one of them needed to act on | One responder |

> **Key insight:** alert grouping and inhibition are the specific mechanism that converts "100 symptoms" into "1 correctly diagnosed cause" at the paging layer itself, before any human coordination effort is even needed — see `multi-team-incident-coordination.deep-dive.md` for what happens when this technical layer fails to collapse the signal and human coordination has to compensate for it instead.
