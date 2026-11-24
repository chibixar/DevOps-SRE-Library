# Deep Dive: Multi-Window, Multi-Burn-Rate Alerting

## Why a Single-Window Burn-Rate Alert Always Fails in One Direction

A burn-rate alert fires when the error budget is being consumed faster than a sustainable rate (see `slo-error-budget-math.deep-dive.md` for the burn-rate formula itself). The naive version of this alert picks one window and one threshold:

```promql
sum(rate(http_requests_total{status=~"5.."}[1h])) / sum(rate(http_requests_total[1h])) > threshold
```

The window length creates an unavoidable trade-off:

| Window | Strength | Weakness |
|---|---|---|
| **Short (e.g. 5 minutes)** | Detects fast, severe problems almost immediately | Highly sensitive to brief, self-resolving noise (a single bad deploy canary, a transient network blip) that doesn't represent a sustained budget-threatening trend |
| **Long (e.g. 6 hours)** | Smooths out noise effectively, only fires for genuinely sustained problems | Detection is slow when the error rate is only just above the threshold (up to the full 6 hours), and the alert keeps firing for hours after recovery |

- **Short window alone** — pages on noise constantly, training on-call to distrust and ignore the alert (see `10-incident-management/incident-management.md`'s alert-fatigue gotcha).
- **Long window alone** — time to fire is roughly `window × threshold / actual error rate`, so a severe outage crosses the threshold in minutes, but the alert then stays on until the bad data ages out of the window, hours after the problem is fixed.

**Why this matters:** no single window length is simultaneously quick to reset after recovery and stable enough to avoid paging on noise — these are fundamentally opposed requirements for a single-threshold, single-window design.

> **Key insight:** the multi-window, multi-burn-rate pattern sidesteps this trade-off by using two windows with two different, deliberately paired jobs rather than trying to find one window that does both.

---

## The Two-Window Combination

Each alert tier actually uses **two windows simultaneously**, combined with AND:

```
Alert condition: burn_rate(long_window) > threshold  AND  burn_rate(short_window) > threshold
```

- The **long window** (e.g. 1 hour) establishes that the elevated burn rate is real and sustained — not a single anomalous minute.
- The **short window** (e.g. 5 minutes) establishes that the problem is still actively happening **right now** — not something that already self-resolved 50 minutes ago but is still dragging the long window's rolling average upward because the bad data hasn't fully aged out of it yet.

Both conditions must hold together: a long window alone would still suffer from the "already resolved but average hasn't decayed yet" stale-alert problem; a short window alone would still suffer from the "brief blip" false-positive problem. Requiring both windows to independently confirm elevated burn is what eliminates both failure modes at once, rather than trading one for the other.

**Gotcha:** teams sometimes implement "multi-window" alerting as two *separate*, independently-firing alerts (one on the long window, one on the short window) rather than a single alert requiring both conditions **together**.

- **Effect** — this reintroduces exactly the single-window failure modes the pattern is designed to prevent, just duplicated across two alert definitions instead of fixed by combining them.
- **Rule** — the AND combination is the entire point, not an optional refinement.

---

## The Burn-Rate Formula and Threshold Table

```
Burn Rate = (actual error rate over window) / (error budget rate implied by SLO)

Error budget rate = 1 - SLO target
```

The standard four-tier scheme (from Google's SRE workbook: its recommended-parameters table lists tiers 1, 2 and 4, and tier 3 appears in the chapter's example rules), pairing a long/short window with a burn-rate threshold calibrated to "what fraction of the monthly budget would this consumption rate burn through in the stated window if sustained":

| Tier | Long window / short window | Burn rate threshold | Budget consumed if sustained | Routing |
|---|---|---|---|---|
| 1 | 1h / 5m | 14.4 | 2% in 1 hour | Page immediately |
| 2 | 6h / 30m | 6 | 5% in 6 hours | Page immediately |
| 3 | 1d / 2h | 3 | 10% in 1 day | Ticket, review same business day |
| 4 | 3d / 6h | 1 | 10% in 3 days | Ticket, review during normal planning |

Each threshold is derived the same way: pick a target "percent of monthly budget consumed within this detection window," then solve for the burn rate that would produce exactly that consumption if sustained for that window's duration.

---

## Worked Example: Deriving All Four Thresholds for a 99.9% SLO, 30-Day Window

```
SLO = 99.9%  ->  Error budget rate = 1 - 0.999 = 0.001 (0.1%)
Window = 30 days = 720 hours = 43,200 minutes
Monthly budget (in time-fraction terms) = 0.001 (i.e. 0.1% of the window may be "bad")
```

The general derivation for any tier:

```
Burn rate needed = (target fraction of monthly budget consumed) / (detection window as a fraction of the full 30-day period)
```

**Tier 1 — target: 2% of monthly budget consumed within 1 hour:**

```
Detection window fraction = 1 hour / 720 hours = 0.00139
Burn rate = 0.02 / 0.00139 ≈ 14.4
```

**Tier 2 — target: 5% of monthly budget consumed within 6 hours:**

```
Detection window fraction = 6 hours / 720 hours = 0.00833
Burn rate = 0.05 / 0.00833 ≈ 6.0
```

**Tier 3 — target: 10% of monthly budget consumed within 1 day (24 hours):**

```
Detection window fraction = 24 hours / 720 hours = 0.0333
Burn rate = 0.10 / 0.0333 ≈ 3.0
```

**Tier 4 — target: 10% of monthly budget consumed within 3 days (72 hours):**

```
Detection window fraction = 72 hours / 720 hours = 0.10
Burn rate = 0.10 / 0.10 = 1.0
```

Converting Tier 1's burn rate back into an actual error-rate threshold for the alert expression:

```
Actual error rate threshold = burn rate * error budget rate = 14.4 * 0.001 = 0.0144 (1.44%)
```

So for this SLO, Tier 1 fires when **both** the 1-hour error rate and the 5-minute error rate exceed 1.44% simultaneously:

```yaml
- alert: ErrorBudgetBurnTier1Page
  expr: |
    (
      sum(rate(http_requests_total{status=~"5.."}[1h])) / sum(rate(http_requests_total[1h])) > 0.0144
      and
      sum(rate(http_requests_total{status=~"5.."}[5m])) / sum(rate(http_requests_total[5m])) > 0.0144
    )
  labels: { severity: page }

- alert: ErrorBudgetBurnTier4Ticket
  expr: |
    (
      sum(rate(http_requests_total{status=~"5.."}[3d])) / sum(rate(http_requests_total[3d])) > 0.001
      and
      sum(rate(http_requests_total{status=~"5.."}[6h])) / sum(rate(http_requests_total[6h])) > 0.001
    )
  labels: { severity: ticket }
```

Note Tier 4's threshold equals the raw error budget rate itself (burn rate of exactly 1.0) — mechanically correct, since "burning at exactly the sustainable rate, confirmed over 3 days" is precisely the definition of a slow, steady trend worth a non-urgent look, not yet an emergency.

**Why this matters:** the four-tier structure deliberately trades detection speed against confirmation window length in a consistent way.

- **Urgent tiers** (higher burn rate, shorter windows) — page aggressively on a shorter confirmation period, because a severe burn rate justifies urgency even with less confirmation time.
- **Less urgent tiers** — use longer confirmation windows precisely because there's no rush, so the alert can afford to wait longer to be sure before even generating a (lower-urgency) ticket.

> **Key insight:** reproducing this table from the formula on demand — not just memorizing "14.4" as a magic constant — is what separates genuine understanding from pattern-matching a commonly-copied YAML snippet.
