# Deep Dive: Incident Metrics — MTTA/MTTR Analysis

## The Standard Definitions

```
MTTA (Mean Time To Acknowledge) = average time from alert firing to a human acknowledging it
MTTR (Mean Time To Recovery/Resolution) = average time from incident start to confirmed resolution
```

Both are computed as simple arithmetic means over some population of incidents within a reporting period (a month, a quarter) — and it is precisely this "simple arithmetic mean" framing that produces most of the practical problems with these metrics as commonly reported.

---

## Why MTTR as a Single Aggregate Number Is a Weak Signal

**Problem 1 — it blends genuinely different incident types together.**

| Incident | Typical profile |
|---|---|
| Fleet-wide database failover | Fast to detect and fast to mitigate via automated failover — minutes of impact |
| Subtle data-corruption bug | Days of forensic investigation to fully resolve |

- Both are "incidents" and contribute equally to the same aggregate MTTR — despite fundamentally different failure classes with different achievable recovery-time floors.
- An upward-trending aggregate MTTR could mean either:
  - "our typical incidents are taking longer to resolve" — a genuine regression worth investigating, or
  - "we had more of the slow, inherently-hard-to-resolve category this month than usual" — a mix-shift artifact, not a process regression.
- The single number cannot distinguish between these without segmentation.

**Problem 2 — the mean is heavily skewed by long-tail outliers.**

- **Distribution shape** — incident durations are typically right-skewed (many short incidents, a few very long ones).
- **Sensitivity** — a mean is far more sensitive to a handful of extreme outliers than a median or percentile would be; the same statistical issue covered for latency metrics in `09-observability/observability.md`'s histogram/percentile treatment.
- **Example** — a single 14-hour incident in an otherwise-typical month of 20 incidents averaging 25 minutes each can single-handedly drag the reported mean MTTR up across the entire population.
- **Result** — the aggregate tells a story ("MTTR got worse this month") that doesn't reflect what happened to the *typical* incident at all.

```
20 incidents at 25 minutes each + 1 outlier at 840 minutes (14 hours):
Mean MTTR = (20*25 + 840) / 21 ≈ 63.8 minutes

Median MTTR (same data) = 25 minutes

The mean overstates "typical" incident duration by more than 2.5x purely due to one outlier.
```

**Why this matters:**

| Statistic | Good for |
|---|---|
| Median or p90 incident duration | A far more honest picture of what a "typical" incident actually looks like |
| Mean (or a separately reported "total incident-minutes" sum) | Tracking aggregate organizational impact |

**Gotcha:** neither alone is sufficient — treating the mean as *the* incident-health metric, the way many dashboards and quarterly reports default to, systematically overweights rare catastrophic incidents and underrepresents the much larger population of routine ones.

---

## Decomposing MTTR Into Sub-Phases

A single end-to-end MTTR number also hides *where* time is actually being spent — the lifecycle stages from `incident-management.md` (Detection -> Triage -> Investigation -> Mitigation -> Resolution) each contribute their own duration, and the bottleneck is rarely uniform across incidents or stable over time:

```
MTTR = time(detect) + time(triage) + time(investigate) + time(mitigate) + time(confirm resolved)
```

| Sub-phase | What it measures | Typical bottleneck cause if elevated |
|---|---|---|
| Detect | Time from actual failure onset to an alert firing | Missing/inadequate alerting coverage, alert thresholds too insensitive, symptom not yet instrumented |
| Triage | Time from alert firing to severity assessed and correctly routed | Unclear ownership mapping, ambiguous severity criteria, alert routed to the wrong team initially |
| Investigate | Time from triage to root cause (or at least a viable mitigation path) identified | Inadequate observability (see `09-observability`'s three-pillars correlation workflow), unfamiliar system, missing runbook |
| Mitigate | Time from mitigation path identified to user impact actually stopped | Mitigation mechanism itself slow (a lengthy rollback process, no feature-flag kill switch) |
| Confirm resolved | Time from apparent mitigation to confirmed, sustained recovery | Insufficiently cautious confirmation, or genuinely needing an extended bake period to be sure |

**Why this matters:** two incidents with identical total MTTR (say, 60 minutes each) can have completely different underlying stories.

| Incident | Where the 50 of 60 minutes went | Correct fix |
|---|---|---|
| A | Detection — a genuine alerting gap | New instrumentation |
| B | Mitigation — a genuine process/tooling gap | Faster rollback automation |

> **Key insight:** reporting only the aggregate 60-minute MTTR makes both look identical and actionable in the same way — decomposition is what turns MTTR from a scorekeeping number into an actual diagnostic tool pointing at a specific, addressable bottleneck.

---

## Worked Example: A Flat Aggregate MTTR Hiding a Growing Detection Gap

A team's quarterly incident report shows aggregate MTTR holding steady at approximately 42 minutes for three consecutive quarters — read at face value, this looks like a stable, healthy incident-response process with nothing requiring attention.

Decomposing the same incidents by sub-phase tells a different story:

```
Quarter 1:  detect ≈ 4 min  | triage ≈ 3 min  | investigate ≈ 20 min | mitigate ≈ 12 min | confirm ≈ 3 min  | Total ≈ 42 min
Quarter 2:  detect ≈ 9 min  | triage ≈ 3 min  | investigate ≈ 15 min | mitigate ≈ 12 min | confirm ≈ 3 min  | Total ≈ 42 min
Quarter 3:  detect ≈ 15 min | triage ≈ 3 min  | investigate ≈ 10 min | mitigate ≈ 11 min | confirm ≈ 3 min  | Total ≈ 42 min
```

**What happened:**

- **Detection regressed** — nearly quadrupled, 4 minutes to 15 minutes across the three quarters.
- **Investigation improved** — shrank almost exactly in proportion, because the team's growing familiarity with recurring failure modes let them diagnose root cause faster once an alert *did* eventually fire.
- **Net effect** — the detection regression was masked inside a flat-looking total.

**Root cause** (uncovered only after the decomposed view prompted investigation):

1. A service's alert thresholds had been tuned progressively looser over several incident postmortems.
2. Each change was individually reasonable — "let's raise this threshold to reduce false positives" (see `09-observability`'s alert-fatigue gotcha).
3. Nobody tracked the cumulative effect on time-to-first-alert.
4. Three successive, individually-justifiable threshold relaxations quietly added 11 minutes of pure detection latency — fully offset in the aggregate number by an unrelated, genuinely positive trend (faster investigation from accumulated team experience).

**Why this matters:** the aggregate MTTR number was, in this case, actively misleading — not wrong exactly, but hiding a real and worsening problem (detection latency) behind an unrelated real improvement (investigation speed) that happened to cancel it out numerically.

- **Headline-only team** — would have had no indication anything needed attention.
- **Phase-level decomposition** — revealed the growing detection gap in time to address it.
- **Remediation options** — revert the threshold relaxations, or replace them with the multi-window burn-rate approach from `09-observability/deep-dives/alerting-design-burn-rate-multiwindow.deep-dive.md`, which reduces false positives without simply widening thresholds and sacrificing detection speed.
