# Deep Dive: Time-Series Database Internals

(`09-observability/observability.md` and its PromQL deep-dive cover Prometheus at the query/alerting layer. This deep-dive covers why time-series databases are architecturally distinct from general-purpose databases at the storage-engine level, and the cardinality-vs-retention trade-offs that dominate operating them at scale.)

---

## The Write Pattern That Shapes Everything Else

| | General-purpose OLTP | Time-series |
|---|---|---|
| Write pattern | Frequent updates and deletes to existing rows (an account balance changes, a customer updates their address) | **Mostly-append, rarely-updated, strictly time-ordered** |
| Old data mutation | In-place value changes | Essentially never updated after the fact (CPU usage at 14:32:07, request latency at 14:32:08) — only deletion (via retention expiry) or aggregation (downsampling) |

**Why this matters architecturally:**
- **Wasted B-tree overhead** — a storage engine optimized for update-heavy, random-access OLTP workloads (B-tree-based, see `12-databases-storage/databases-storage.md`'s Storage Engines section) pays overhead (in-place page modification, MVCC version chains for concurrent-update visibility) that's largely wasted on a workload that never updates existing rows.
- **LSM-style storage instead** — time-series databases lean heavily on append-optimized storage internally: writes go to an in-memory structure, periodically flushed to immutable, sorted-by-time files on disk — exactly the pattern LSM-tree architectures are optimized for.
- **Simpler than general LSM** — the "never update existing rows" property lets time-series engines skip much of the update/compaction complexity a general LSM-tree engine (see `12-databases-storage/databases-storage.md`'s LSM gotcha on compaction cost) needs for genuinely mutable workloads.

---

## Prometheus's Chunking Strategy: The 2-Hour Head Block

Prometheus's TSDB organizes data into fixed-size time blocks, with the most recent, actively-being-written data held separately from older, immutable data:

```
Head block (in-memory + WAL on disk): covers the most recent ~2 hours of samples,
  actively being appended to, held in a mutable in-memory representation for fast
  writes and fast recent-data queries (the overwhelming majority of real-world
  queries/alerts are against very recent data -- "what's CPU doing right now" --
  which is exactly what the head block is optimized to serve quickly).

Persistent blocks: every ~2 hours, the head block is compacted into an immutable,
  on-disk block (compressed, indexed for efficient time-range + label-based lookup)
  and a fresh head block starts accumulating the next ~2 hours of samples.

Compaction: smaller persistent blocks are periodically merged into larger ones in
  the background (similar in spirit to LSM-tree compaction), reducing the total
  number of separate block files that must be consulted to answer a query spanning
  a long time range, and reclaiming space from samples that have aged out of the
  retention window.
```

**Gotcha:** the 2-hour head block is held substantially in memory — Prometheus memory usage is dominated by *recent write volume and cardinality*, not by total historical data size on disk.

| Instance profile | Memory use |
|---|---|
| Huge on-disk retention window, modest current scrape volume/cardinality | Far less |
| Small retention window, cardinality explosion in the current head block | Far more |

> **Key insight:** this is the direct mechanical reason cardinality (not retention duration) is the dominant day-to-day operational risk factor for Prometheus specifically, covered further below.

---

## Cardinality: The Dominant Scaling Constraint, Not Data Point Volume

In a general-purpose database, scaling concerns are usually framed around total row count or total data volume. In a time-series database, the dominant constraint is **cardinality** — the number of *distinct time series* (unique combinations of metric name + label key/value pairs) — not the number of individual data points within those series.

```
Low cardinality, high data-point volume (manageable):
  http_requests_total{service="checkout", status="200"} -- ONE series, scraped every
  15 seconds forever, accumulating millions of data points over time, but still just
  ONE series for the storage engine's indexing/memory-overhead purposes.

High cardinality (the actual danger):
  http_requests_total{service="checkout", status="200", user_id="48213"} -- adding a
  raw user_id label means a NEW, distinct series is created for EVERY unique user_id
  value ever observed -- potentially millions of near-permanent series, each with its
  own per-series memory/indexing overhead, even if each individual series only ever
  receives a handful of data points over its lifetime.
```

**Why this is architecturally different from "more data = more storage, linearly":**
- **Fixed per-series overhead** — each distinct series carries index entries, in-memory head-block bookkeeping and label-set storage *independent* of how many samples it ever receives.
- **Failure shape** — a metric with 10 million distinct label combinations, each receiving exactly one sample ever, can exhaust a time-series database's memory and degrade query performance severely, even though the total *data point* count is trivially small.
- **Opposite of OLTP** — in a general-purpose database, more distinct "rows" (loosely analogous to series here) with less data each is not typically the dominant danger.

> **Key insight:** this is why `09-observability/observability.md`'s cardinality-explosion gotcha (high-cardinality labels like raw user IDs or ephemeral container IDs) is one of the most common self-inflicted production incidents for this database class — not a tuning nuisance, but the primary scaling axis the entire engine is built around.

---

## Downsampling and Rollup Strategies for Long-Term Retention

Keeping every raw sample at full original resolution (e.g. 15-second scrape interval) indefinitely is prohibitively expensive at any meaningful retention horizon — downsampling trades resolution for storage cost as data ages:

```
Typical multi-resolution retention policy:
  Raw resolution (15s intervals):        retained for 15 days  -- supports detailed
                                           recent debugging, alert evaluation, dashboards
  5-minute rollups (min/max/avg/count):  retained for 90 days  -- supports weekly/
                                           monthly trend review without full raw detail
  1-hour rollups:                        retained for 2 years  -- supports long-term
                                           capacity planning, year-over-year comparison
```

Thanos, which extends Prometheus with long-term, object-storage-backed retention (see `09-observability/observability.md`'s federation note), implements this via explicit downsampling compaction jobs; Cortex and Grafana Mimir also offer long-term storage but do not downsample:
- **Mechanism** — jobs read raw-resolution blocks and emit lower-resolution aggregate blocks. In Thanos these are additional blocks, so storage shrinks only when raw data has a shorter retention than the rollups.
- **Multiple aggregates** — they typically store min, max, sum, count per rollup interval, not a single downsampled value.
- **Why** — a single "average" alone loses the ability to answer "what was the peak", a question long-term capacity-planning queries frequently need and a naive average-only downsample would have permanently discarded.

**Gotcha:** downsampling is a one-way, irreversible information loss.
- Once raw 15-second samples age past their raw-retention window and only the 5-minute or 1-hour rollup remains, a transient 15-second spike between rollup boundaries is gone forever from the aggregate record.
- Exception: if the rollup retained a `max` aggregate, a spike *within* that window survives as the rollup's max value — but its exact timing within the window, and its relationship to other metrics at that exact sub-rollup-interval moment, does not.
- Retention/downsampling policy design is therefore an explicit, deliberate trade-off between storage cost and forensic/debugging fidelity for historical incidents, not a purely mechanical storage-optimization decision.

---

## Worked Example: Designing a Retention/Downsampling Policy

**Inputs:**

| Parameter | Value |
|---|---|
| Services | 400, each exposing roughly 150 distinct time series on average |
| Total series | 60,000 |
| Scrape interval | 15 seconds |
| Raw storage cost | Roughly 2 bytes/sample/series after compression (a realistic Prometheus/Gorilla-style compression ratio for typical metric data) |

```
Raw samples per series per day: 86,400 seconds / 15s interval = 5,760 samples/day
Total raw samples per day (all series): 5,760 * 60,000 = 345,600,000 samples/day
Raw storage per day: 345,600,000 * 2 bytes = ~691 MB/day
Raw storage for 15-day retention: ~691 MB * 15 = ~10.4 GB
```

The platform needs: full-resolution data for the standard "debug an incident from the last two weeks" use case, but also wants 2-year trend visibility for capacity planning, without paying full-resolution storage cost for 2 years' worth of data.

```
Design decision 1 -- raw resolution (15s), 15-day retention:
  ~10.4 GB total, as calculated above -- cheap enough to keep on fast local storage
  attached directly to the query-serving Prometheus/Thanos sidecar layer, prioritizing
  LOW QUERY LATENCY for the most common, most recent-incident-focused query pattern.

Design decision 2 -- 5-minute rollups (min/max/avg/count, 4 aggregates per interval),
  retained 90 days:
  Samples per series per day at 5-min resolution: 86,400 / 300 = 288 "rollup points"/day,
  each storing 4 aggregate values instead of 1 raw value -- effectively ~288*4=1,152
  stored values/series/day versus 5,760 raw values/series/day: roughly a 5x reduction
  in stored value count per day, compounded with the much shorter raw-retention window
  it's layered alongside (90 days of 5-min rollups vs 15 days of raw).

Design decision 3 -- 1-hour rollups, retained 2 years:
  86,400 / 3,600 = 24 rollup points/day/series, x4 aggregates = 96 stored values vs
  5,760 raw -- a roughly 60x reduction, making 2-year retention of this tier
  storage-cost-trivial in object storage (Thanos's typical long-term backing store),
  even at a cost-per-GB far higher per-byte-of-recency-value than the fast local tier.
```

**Why this specific tiering is the right trade-off here, explicitly stated:**

| Use case | Tier serving it | Why it's enough |
|---|---|---|
| Incident debugging (highest-frequency, most latency-sensitive query pattern) | Raw, 15 days, fastest storage tier | 15 days covers the overwhelming majority of "why did this happen last week" investigations |
| Capacity planning ("how has p99 latency trended year-over-year," "what's our quarter-over-quarter growth in request volume") | 1-hour rollups, 2 years | Doesn't need 15-second precision — a 1-hour rollup answers these as well as raw data, at a small fraction of the storage cost |
| "Was there ever a sustained spike in this window" | min/max aggregates in rollups | Preserves enough signal even at reduced temporal granularity |

**Gotcha:** the policy fails only for the narrow, less common case of needing fine-grained, second-level forensic detail on an incident older than 15 days — an explicitly accepted trade-off that should be stated when the policy is proposed, rather than discovered as a surprise gap the first time someone needs it and finds it's unavailable.
