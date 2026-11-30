# Deep Dive: Estimation Pitfalls & Sanity Checks

`back-of-envelope-estimation.deep-dive.md` covers the methodology and reference numbers for doing back-of-envelope estimation correctly. This deep-dive covers the specific, recurring ways that methodology goes wrong in practice — the mistakes are rarely arithmetic errors; they're almost always unit confusion, missing a multiplier, or an uncaught compounding error across a chain of individually-reasonable steps.

---

## Pitfall 1: Bits vs Bytes Confusion

```
A network link advertised as "1 Gbps" is 1 GIGABIT per second, not 1 gigaBYTE
per second -- dividing by 8 gives the byte-equivalent throughput:
1 Gbps = 1,000,000,000 bits/second / 8 = 125,000,000 bytes/second = 125 MB/second

Common error: estimating "how long to transfer a 10 GB file over a 1 Gbps link"
as 10 seconds (treating 1 Gbps as if it meant 1 GB/s) when the correct answer
is 10,000 MB / 125 MB/s = 80 seconds -- an 8x underestimate, entirely from
conflating bits and bytes.
```

**Why this specific confusion is so persistent**:

| Quantity | Conventional unit | Why |
|---|---|---|
| Network/bandwidth | Bits | A historical telecom convention |
| Storage/file size | Bytes | Storage convention |

- **The trap** — the two units share a visually similar unit prefix (`Gb` vs `GB`, differing only in capitalization, easy to misread or mistype) describing fundamentally different quantities that differ by a factor of 8.
- **The rule** — any estimation involving both a network transfer rate and a data volume should explicitly convert one into the other's unit before combining them.
- **Make it auditable** — explicitly stating "converting Gbps to GB/s by dividing by 8" in the estimation walkthrough itself is a cheap, effective way to make the conversion step auditable rather than silently (and riskily) assumed.

---

## Pitfall 2: Per-Second vs Per-Day Rate Confusion

```
A system estimated at "50,000 requests/second" is NOT the same number as
"50,000 requests/day" -- converting between them requires multiplying/dividing
by 86,400 (seconds/day), a factor most people underestimate the impact of
when working quickly under time pressure.

Common error: a candidate correctly computes "10,000 requests/second average"
in one part of an estimation, then later in the SAME estimation exercise
accidentally reuses that number as if it were a daily figure when computing
a DIFFERENT downstream quantity (e.g. monthly storage growth), silently
UNDER-estimating by a factor of ~86,400 without noticing, because the
numbers "10,000" and "10,000" look identical regardless of which time unit
they're actually denominated in.
```

**Why this specific pitfall is dangerous precisely because it's invisible**:
- **Contrast with Pitfall 1** — in a bits/bytes mistake the units are at least visually distinct (`Gb` vs `GB`).
- **Here** — a per-second figure and a per-day figure are often just bare numbers in a chain of calculation, with the time unit only implicitly tracked in the estimator's head.
- **Fix** — explicit, disciplined unit-labeling at every single step of a multi-step estimation (writing "10,000 req/s", never just "10,000," at every intermediate step), not just at the final answer.
- **Why every step** — so a reused intermediate value's actual unit is always visible and checkable rather than silently assumed from memory partway through a longer calculation chain.

---

## Pitfall 3: Forgetting the Replication/Overhead Multiplier

```
A naive storage estimate computes only the LOGICAL data volume (e.g. "500 GB
of actual unique user data") and stops there -- but production storage
systems virtually never store data with a replication factor of 1:

- Database replication factor of 3 (common default for distributed systems
  like Cassandra, or a primary + 2 read replicas setup): 500 GB -> 1,500 GB
- Backup retention overhead (daily snapshots retained for 30 days, even with
  incremental-only storage after the first full snapshot, still typically
  adds another 20-50% beyond the live replicated volume)
- Index overhead (secondary indexes on a dataset commonly add 10-30%
  additional storage beyond the base table data, depending on how many
  indexes and their selectivity)

A DILIGENT estimate accounting for all of these might reasonably land at
500 GB logical -> ~500 * 3 (replication) * 1.3 (indexes) * 1.3 (backup
overhead) ≈ 2,535 GB actual provisioned storage -- roughly 5x the naive
"just the logical data" figure.
```

**Why forgetting this multiplier is the single most common storage-estimation mistake, specifically because the naive number isn't obviously wrong on its face**:
- 500 GB sounds like a complete, sensible answer to "how much storage does this need."
- There's no obvious red flag prompting a second look, unlike (for instance) an obviously-implausible requests/second figure.
- That makes this error easy to carry forward into real capacity planning and purchasing decisions without anyone noticing until an actual provisioning shortfall occurs in production.

---

## Pitfall 4: Compounding Error Across a Chain of Estimates

```
Each of the following four estimated inputs is individually a REASONABLE,
defensible rough guess, each perhaps only 25-33% off from the true value --
but when multiplied together in a chained estimation, the errors compound
MULTIPLICATIVELY, not additively:

Estimated input          Reasonable guess   Plausible true value   Error
Daily active users       100,000,000        80,000,000             +25%
Avg actions/user/day     20                 15                     +33%
Avg payload size/action  2 KB               1.5 KB                 +33%
Replication factor       3                  3                      0%

Naive estimate: 100M * 20 * 2KB * 3 = 12,000,000,000 KB = 12 TB/day
True value:      80M * 15 * 1.5KB * 3 =  5,400,000,000 KB = 5.4 TB/day

The chained estimate is off by a factor of ~2.2x (12 TB vs 5.4 TB) -- even
though EVERY SINGLE INPUT was individually only 25-33% off, a seemingly
modest and defensible margin of error for any one rough guess in isolation.
```

**Why this compounding effect is the specific failure mode worth naming, not just "estimates have error bars"**:
- **False confidence** — each individual input's error being "reasonable" creates false confidence in the final answer.
- **Invisible to per-input review** — a reviewer sanity-checking any ONE input in isolation ("is 100 million DAU a reasonable guess? sure, plausible") won't catch the problem, because the issue only emerges from the MULTIPLICATION of several individually-plausible-but-imperfect inputs.
- **Mitigation** — explicitly flag, out loud, when an estimate chains three or more independently-uncertain inputs multiplicatively: "this is now the product of four rough guesses, so treat the final figure as good to within roughly a factor of 2, not a precise number."
- **Anti-pattern** — presenting a multi-step estimate's final output with the same implied confidence as any single one of its inputs.

---

## Sanity-Check Technique: Compare Against a Known Reference Point

The single most effective, fastest way to catch an estimation error of either kind above (a unit-confusion error or a compounding-error blowup) is comparing the final result against a known, memorized real-world reference figure for a comparable system.
- **Not an exact match** — the reference figure doesn't need to match exactly.
- **The signal** — a result that's off by an order of magnitude or more from a known comparable system is a strong, immediate signal that something upstream went wrong.

```
Useful reference points worth having memorized (approximate, order-of-magnitude,
not exact — exact current figures for any specific company change over time
and aren't the point; having A plausible anchor matters more than precision):

- A very large global messaging platform: tens to around a hundred billion
  messages per day; large posting platforms: hundreds of millions of posts
- A very large video platform: more than a billion hours of video watched
  per day, globally
- A large cloud object storage provider: hundreds of exabytes (1 EB = 10^18
  bytes) of stored data across all customers combined
- A large CDN: hundreds of terabits per second of global capacity
```

**Why "is this more or less than [known reference system]'s roughly known scale" is such a powerful, fast check**:
- **Converts intuition into comparison** — an abstract "does this number feel right" judgment (notoriously unreliable for numbers spanning many orders of magnitude, which humans are demonstrably bad at intuiting directly) becomes a concrete, anchored comparison.
- **Example red flag** — an estimation exercise for a moderately-sized consumer app produces a daily data volume estimate that EXCEEDS a known reference point for one of the largest platforms in the world.
- **Result** — an immediate, actionable red flag demanding a re-check of the estimation chain, rather than something that would otherwise just feel like "a big number" with no obvious signal that anything is wrong.

---

## Worked Example: A Storage Estimate Off by Two Orders of Magnitude, Caught by a Sanity Check

```
Scenario: estimating total provisioned storage for a new photo-sharing
service's first year, projected at 20 million users, each uploading an
average of 5 photos/day at 3 MB/photo.

Step 1 (logical data volume):
20,000,000 users * 5 photos/day * 3 MB/photo = 300,000,000 MB/day = 300 TB/day
300 TB/day * 365 days ≈ 109,500 TB ≈ 109.5 PB for the first year (logical only)

Step 2 (the mistake): the estimator computes a REPLICATION FACTOR of 3 for
durability, but in writing up the final answer, accidentally reports only
the LOGICAL figure (109.5 PB) as the "total storage to provision," forgetting
to apply the 3x multiplier at all in the final stated number, despite having
correctly reasoned about replication being necessary earlier in the same
discussion.

Reported (WRONG) answer: "we need to provision roughly 109.5 PB of storage
for year one."
Correct answer (with the 3x replication factor actually applied):
109.5 PB * 3 ≈ 328.5 PB

That's only a 3x understatement so far (not yet two orders of magnitude) --
but suppose the estimator ALSO mis-stated MB as GB somewhere upstream in a
rushed verbal calculation (a bits/bytes-ADJACENT unit slip, structurally
identical in kind to Pitfall 1 above, just between MB and GB rather than
bits and bytes) -- e.g. mistakenly using "3 GB/photo" instead of "3 MB/photo"
at some point when re-deriving the figure under time pressure. That single
1,000x-magnitude unit slip compounding with the missed 3x replication factor
produces a reported answer about 333x too high (1,000x up from the slip, 3x
down from the missed replication) -- more than two orders of magnitude from
the correct figure, while every individual step, examined in isolation
immediately after being spoken, sounded locally plausible.

Sanity check that catches it: "a large cloud object storage provider holds
hundreds of exabytes (1 EB = 1,000,000 PB) of total data across ALL of its
customers combined. The slipped figure is 109.5 PB * 1,000 = about 110 EB.
Is it plausible that ONE photo-sharing app's FIRST YEAR for 20 million users
should be a double-digit PERCENTAGE of everything a major cloud provider
stores? Clearly not." This single comparison immediately flags that such a
figure for a single first-year consumer app is almost certainly the product
of a compounded error, prompting a re-derivation that catches both the missed
replication multiplier and the MB/GB slip. The correct 328.5 PB is around
0.1% of that total, which is plausible for a very large photo service.
```

**Why this worked example's lesson generalizes beyond storage specifically**: the pattern — individually plausible-sounding intermediate steps, a silently dropped or mis-applied multiplier, compounding with an unrelated unit slip — is not specific to storage estimation.

| Estimate type | Dropped multiplier | Unit slip |
|---|---|---|
| Storage (this example) | Replication factor | MB vs GB |
| Bandwidth | Peak multiplier | Mbps vs MBps |
| Cost | Multi-region multiplier | Monthly vs annual billing figures |
| Request rate | Fan-out multiplier | Per-second vs per-day (Pitfall 2) |

The specific numbers differ every time, but the generalizable discipline is the same:
1. Label every unit explicitly at every step.
2. State every multiplier out loud as it's applied — not just reasoned about and then silently dropped.
3. Always close an estimation exercise with a reference-point sanity check before presenting the final number with any real confidence.
