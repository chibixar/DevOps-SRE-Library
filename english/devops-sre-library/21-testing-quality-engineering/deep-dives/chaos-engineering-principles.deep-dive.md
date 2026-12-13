# Deep Dive: Chaos Engineering Principles & a Worked Game Day

## The Formal Principles (Principles of Chaos Engineering)

Chaos engineering, as formalized by the practitioners who originated the term (Netflix's resilience engineering team), rests on a specific set of principles, not merely "break things on purpose":

1. **Build a hypothesis around steady-state behavior.** Define, in measurable terms, what "normal" looks like (error rate, latency percentiles, throughput) *before* any experiment runs — without this, there's no baseline to detect a deviation against.
2. **Vary real-world events.** Experiments should model failures that actually occur in production (a dependency timing out, an AZ losing connectivity, a spike in resource contention) — not arbitrary, unrealistic failure injection disconnected from genuine production risk.
3. **Run experiments in production** (eventually — not as a mandatory first step). Staging environments frequently fail to reproduce production's actual traffic patterns, data volume, and infrastructure heterogeneity, meaning a resilience mechanism that works in staging doesn't necessarily behave identically against production's actual scale and complexity.
4. **Automate experiments to run continuously.** A one-off chaos experiment validates resilience at a single point in time — since systems constantly change (new deploys, new dependencies, new traffic patterns), continuous automated chaos (not just periodic manual game days) catches resilience regressions introduced by subsequent, unrelated changes.
5. **Minimize blast radius.** Every experiment should be scoped to affect the smallest population necessary to get a statistically meaningful result, with an automated abort mechanism if the steady-state hypothesis is violated beyond an acceptable threshold *during* the experiment, not just evaluated after the fact.

> **Gotcha:** principle 3 ("run in production") is frequently the most misunderstood and most resisted in organizations new to chaos engineering.
>
> - **What it does NOT mean** — "skip staging and start with production."
> - **What it means** — staging-only validation is insufficient *on its own*, because staging can't fully replicate production's scale/heterogeneity.
> - **Correct adoption path** — staging first (prove the experiment tooling and hypothesis methodology work safely), then production, with progressively increasing blast radius and automated abort conditions at every stage.
> - **Not binary** — not a "chaos in prod, yes or no" decision made on day one.

---

## Failure Injection Taxonomy

| Category | Examples | What it validates |
|---|---|---|
| Infrastructure | Kill a pod/instance, drop an AZ's network connectivity, exhaust disk space | Failover, autoscaling, redundancy actually work as designed |
| Network | Inject latency, packet loss, DNS resolution failure between specific services | Timeout/retry/circuit-breaker configuration (`15-architecture-patterns`) is correctly tuned for real-world network degradation, not just total failure |
| Application | Force a dependency to return errors/malformed responses, exhaust a connection pool deliberately | Graceful degradation logic, error-handling paths that are otherwise rarely exercised in normal operation |
| Resource | CPU/memory pressure injection on a specific container | Resource limit behavior (cgroup throttling/OOM — `01-linux-systems`) under genuine contention, not just theoretical limit configuration |

```yaml
# Chaos Mesh — network latency injection between specific services
apiVersion: chaos-mesh.org/v1alpha1
kind: Schedule            # recurring runs use Schedule (Chaos Mesh 2.0+)
metadata:
  name: payment-service-latency
spec:
  schedule: "@every 2h"
  type: NetworkChaos
  networkChaos:
    action: delay
    mode: all
    selector:
      namespaces: [production]
      labelSelectors: {app: payment-service}
    direction: to
    target:
      mode: all
      selector:
        namespaces: [production]
        labelSelectors: {app: ledger-service}
    delay:
      latency: "200ms"
      jitter: "50ms"
    duration: "10m"
```

---

## Worked Game Day: Simulated Primary Database Failover

**Scenario setup**: an on-call team runs a scheduled game day simulating an unplanned primary database failure during business hours, with all real incident-response roles assigned (`10-incident-management`) as if it were a genuine incident, despite everyone knowing in advance it's a planned exercise.

**Steady-state hypothesis defined in advance**: "Application error rate stays below 1% and p99 API latency stays below 800ms throughout the failover, and total time-to-recovery (database accepting writes again via the new primary) stays under 90 seconds."

```
Timeline of the exercise:
T+0:00   Facilitator (pre-briefed, not the on-call team) forcibly terminates the
         primary database instance via its cloud provider console.
T+0:08   Alerting fires: `DatabaseConnectionErrors` and `ReplicationLagCritical`
         — on-call engineer acknowledges within the expected ack window.
T+0:12   Incident formally declared, IC assigned, scribe begins timestamped log
         — exactly per the real incident process, not a shortcut because
         "it's just an exercise."
T+0:19   On-call engineer attempts to follow the documented failover runbook —
         DISCOVERS the runbook references a command-line flag that was removed
         in a database client upgrade six months ago. Runbook is stale
         (see 10-incident-management's runbook-drift gotcha).
T+0:31   Engineer improvises the corrected command, manually promotes the
         standby replica to primary. Application reconnects.
T+0:34   Application metrics confirm: error rate peaked at 4.2% (hypothesis
         violated — target was <1%), total recovery time 34 minutes (hypothesis
         violated — target was <90 SECONDS, not minutes — a ~23x miss).
T+0:40   Facilitator ends the exercise, team moves directly into debrief.
```

**Debrief findings** (the actual value of the exercise):
1. **Runbook drift was the single largest contributor to the extended recovery time** — the *documented* procedure, had it worked as written, was designed to complete in under 2 minutes; of the 34-minute recovery, 12 minutes (T+0:19 to T+0:31) went to debugging the stale runbook under time pressure, the largest single block, on top of 8 minutes before the first alert; none of it came from inherent difficulty in the failover procedure itself.
2. **The automated failover mechanism the team believed was configured (and had never actually tested) turned out to require a manual trigger** — a gap between assumed and actual automation level that had never surfaced because no genuine primary failure had occurred since that automation was supposedly configured months earlier.
3. **Error rate during the gap exceeded the hypothesis threshold** specifically because the application's connection pool didn't retry against the new primary quickly enough once promoted — a specific, previously-unknown application-level resilience gap (`15-architecture-patterns`'s retry/circuit-breaker coverage) that only became visible under an actual simulated failure, not from code review alone.

**Action items generated** (tracked to completion with the same rigor as a real postmortem, per `10-incident-management`):

| Action | Deadline / rule |
|---|---|
| Update the runbook | Immediately, not "eventually" |
| Explicitly test the automated failover mechanism in a controlled follow-up exercise | Within two weeks — don't assume it now works because it was fixed |
| Connection-pool reconnection-speed improvement | Next sprint's backlog |

**Why this worked example matters:**

- **Invisible otherwise** — all three findings were invisible to code review, architecture review, or monitoring dashboards under normal operation.
- **How they surfaced** — only by actually inducing the failure and observing the full, real response (technical and human) under realistic conditions.
- **Untested alternative** — otherwise each stays an untested belief, first checked during a genuine, unplanned production incident.

> **Key insight:** chaos engineering's and game days' core value is converting an assumption ("our failover works," "our runbook is accurate," "our retry logic handles this") into a tested, verified fact — or into a concretely falsified assumption with a specific, actionable fix.
