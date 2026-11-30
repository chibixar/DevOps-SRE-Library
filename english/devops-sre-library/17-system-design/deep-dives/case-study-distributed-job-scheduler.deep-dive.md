# Deep Dive: Case Study — Distributed Job Scheduler

A fully worked case study for a distributed cron/job scheduler (a simplified Airflow/Temporal-style system) — the hard problems here are leader coordination, exactly-once-trigger guarantees across restarts, and efficiently finding "what's due" at scale.

## Step 1: Clarify Requirements

**Functional**

- Users register jobs with a schedule — a cron-style expression, or a fixed interval.
- The system triggers each job's execution at its scheduled time by invoking some downstream action: an HTTP call, a message published to a queue, a container launched.
- The actual execution mechanism is pluggable and out of scope here — this is explicitly a **trigger-and-dispatch system, not an execution engine**.

**Non-functional**

| Requirement | Detail |
|---|---|
| Exactly-once trigger | Every job triggered **exactly once** per scheduled occurrence — not zero times, not more than once |
| Why not zero | A missed trigger is a correctness failure, often silently damaging for downstream business processes |
| Why not twice | A duplicate trigger can cause duplicate side effects — e.g. double-charging a customer in a billing job |
| Crash survival | Must survive the scheduler process itself crashing/restarting without either skipping the job that was due at that moment or firing it twice |
| Scale | Must scale to a large number of independently-scheduled jobs (see Step 2) without the "find what's due now" check becoming a full-table scan |

---

## Step 2: Estimate Scale

```
Assume: 10,000,000 scheduled jobs total, registered across all users of the system.

Assume schedules skew toward common intervals: a large fraction (say 60%) are
hourly or daily jobs, a smaller fraction (30%) are more frequent (every 1-5 minutes),
and a small fraction (10%) are rare/custom (weekly, monthly).

Rough trigger rate estimate:
- 6,000,000 jobs at ~1 trigger/hour  -> 6,000,000 / 3,600 ≈ 1,670 triggers/second
- 3,000,000 jobs at ~1 trigger/minute -> 3,000,000 / 60    ≈ 50,000 triggers/second
- 1,000,000 jobs at ~1 trigger/day    -> 1,000,000 / 86,400 ≈ 12 triggers/second

Total ≈ 51,700 triggers/second on AVERAGE. The peak is far higher: if the minute-level
jobs share the same :00 boundary, up to 3,000,000 come due within one second -- a
realistic worst case, since cron-style schedules cluster at round-number boundaries
```

**Why the clustering detail matters**

- Unlike a uniformly-distributed request stream, scheduled job triggers are *not* smoothly spread across time.
- Cron-style schedules concentrate heavily at minute/hour boundaries — far more jobs scheduled for "the top of the hour" than for "17 minutes and 34 seconds past the hour".
- The peak trigger rate at a boundary instant can therefore be dramatically higher than the smoothed-out average suggests.

> **Key insight:** a design that only provisions for the averaged 51,700/second figure without accounting for this clustering will be surprised by much sharper, bursty spikes exactly at round-number timestamps.

---

## Step 3: High-Level Design

```
                    +------------------+
Job registration -> |  Job metadata DB | <- stores schedule definitions (see Step 4)
                    +------------------+
                              |
                    +------------------+
                    | Scheduler leader | <- ONE active instance, elected (see Step 5)
                    +------------------+
                              |
                    [polls for due jobs, dispatches triggers]
                              |
                    +------------------+
                    |  Dispatch queue  | -> downstream executors consume and run the job
                    +------------------+
```

A pool of scheduler instances runs for availability, but only the elected leader actively polls and dispatches at any given moment — this avoids every instance independently polling and double-triggering the same jobs, the most basic correctness requirement of this design.

---

## Step 4: Data Model and the "Due Jobs" Query Pattern

```
Job: {
  job_id,
  schedule_expr        (e.g. a cron expression, or an interval),
  next_run_at          (a precomputed, concrete timestamp of the NEXT due trigger --
                         NOT recomputed from schedule_expr on every poll),
  last_triggered_at,
  status                (active / paused / disabled)
}
```

**Why `next_run_at` is precomputed and stored, not derived on every poll**

- Recomputing "when is this job's next occurrence" from a cron expression requires parsing/evaluating that expression — cheap for one job.
- Prohibitively expensive for all 10 million jobs on every single poll cycle, which might run every few seconds.
- Precomputing `next_run_at` once — updated immediately after each trigger, to the *next* occurrence after the one just fired — turns the hot-path query into a **simple range comparison** instead of 10 million schedule-expression evaluations per poll.

```sql
-- The core "what's due" query, run every poll cycle (e.g. every 5-10 seconds):
SELECT job_id, next_run_at
FROM jobs
WHERE status = 'active'
  AND next_run_at <= NOW()                          -- due now, never early
ORDER BY next_run_at
LIMIT 1000;
```

**Gotcha — `LIMIT 1000` is a batch size, not a throughput plan:** one batch per 5-10 s poll dispatches at most 100-200 jobs/s, far below the ~52k/s from Step 2. Drain due rows in a loop until a batch comes back short, and split the table into partitions, each with its own leased scheduler (see Step 6).

**The index that makes this query cheap at 10 million rows**: a composite index on `(status, next_run_at)`.

- **Why it works** — the query's `WHERE` clause filters on exactly these two columns, letting the database use an index range scan, touching only the rows actually due soon.
- **The alternative** — a sequential scan of all 10 million rows on every single poll cycle.
- **The cost without it** — at a poll interval of even 10 seconds, that's 10 million rows scanned every 10 seconds indefinitely, scaling linearly (and expensively) with total job count regardless of how few jobs are actually due at any given moment.

**Gotcha — a naive single-column index on `next_run_at` alone is insufficient.**

| Index | Behavior |
|---|---|
| `(next_run_at)` only | DB must additionally filter out paused/disabled jobs *after* the index lookup |
| `(status, next_run_at)` | Equality-filtered column leads, range-filtered column follows — full selectivity retained |

- Filtering after the lookup is fine if few jobs are paused — but a system with a large fraction of paused jobs loses much of the index's selectivity benefit. This is common: users frequently pause jobs temporarily rather than deleting them.
- Leading with the equality-filtered column (`status`) before the range-filtered column (`next_run_at`) is the standard, correct pattern per `12-databases-storage`'s indexing guidance.
- It matters more here than it might in a smaller table precisely because of the 10-million-row scale.

---

## Step 5: Deep Dive — Leader Election and Exactly-Once Triggering

### Leader election

Only one scheduler instance should actively poll and dispatch at any time — if two instances both believed themselves the leader simultaneously (split-brain), every due job would be triggered twice.

```
Leader election mechanism (via a consensus-backed coordination service, e.g. etcd --
see 06-kubernetes/deep-dives/etcd-control-plane-internals.deep-dive.md for the
underlying Raft mechanics this relies on):

1. Every scheduler instance attempts to acquire a time-bounded lease/lock
   (e.g. etcd's lease mechanism: "hold key /scheduler/leader with a 15-second TTL").
2. The instance that successfully acquires it becomes leader; it must renew
   (heartbeat) the lease before it expires, or it loses leadership automatically.
3. All non-leader instances remain on standby, periodically re-attempting to
   acquire the lease (succeeding only if the current leader fails to renew in time).
```

**Why a TTL-based lease (not a permanent lock released only on graceful shutdown) is essential**

- A scheduler instance that crashes ungracefully — process killed, node failure — never gets the chance to explicitly release a lock.
- A permanent-lock design would leave the system **leaderless forever** after any ungraceful crash, requiring manual intervention.
- A TTL-based lease self-heals: if the leader stops renewing because it crashed, the lease simply expires on its own after the TTL window, and another instance can then acquire leadership without any manual step.

**Gotcha — the TTL window directly creates a trigger-accuracy/failover-speed trade-off.**

| TTL | Failover speed | Downside |
|---|---|---|
| Short (e.g. 5s) | New leader takes over within ~5s of the old one crashing | Requires frequent lease-renewal heartbeats, adding load; more sensitive to transient network blips causing an unnecessary, disruptive leadership change |
| Long (e.g. 60s) | Up to 60s of scheduling downtime after a genuine crash — no jobs triggered at all during it | More tolerant of transient blips |
| Middle (10-15s) | Balanced | — |

> **Key insight:** the middle ground is a deliberate, explicit choice, not a default to leave unexamined.

### Exactly-once triggering across failover

Leader election alone prevents *concurrent* double-triggering, but doesn't by itself guarantee exactly-once across a leadership handoff — the new leader needs to know precisely what the old leader had already triggered before it died.

```
Worked incident walkthrough:

T0: Leader A polls, finds Job X due at 10:00:00, begins dispatching it to the
    dispatch queue.
T1: Leader A successfully writes to the dispatch queue (Job X is now
    guaranteed to execute), but CRASHES before it can update Job X's
    last_triggered_at / next_run_at fields in the Job metadata DB.
T2: Lease expires; Leader B takes over.
T3: Leader B polls using the SAME "what's due" query -- Job X's next_run_at
    is STILL the 10:00:00 timestamp (never updated, since A crashed before
    that write), so Job X appears due AGAIN.

WITHOUT a safeguard: Leader B dispatches Job X a second time -- a duplicate
trigger, violating exactly-once.
```

**The fix: make the dispatch-and-update a single atomic operation, not two separate steps.**

Rather than "dispatch to queue, THEN separately update `next_run_at`":

- **Preferred** — write the job's updated `next_run_at`/`last_triggered_at` to the metadata DB **within the same transaction** as recording the intent to dispatch: insert a row into an outbox table read by a separate, idempotent dispatch worker (the transactional outbox pattern).
- **At minimum** — update `next_run_at` *before* considering the trigger complete, with the actual downstream dispatch made idempotent.
- **Idempotency key** — a unique `(job_id, scheduled_time)` dispatch token that downstream consumers deduplicate against, so even a genuine double-dispatch from a race is harmlessly absorbed rather than causing a duplicate side effect.

```
Corrected sequence:
1. BEGIN TRANSACTION
2. UPDATE jobs SET next_run_at = <next occurrence>, last_triggered_at = NOW()
   WHERE job_id = X AND next_run_at = <the due timestamp just evaluated>
   -- the WHERE clause's next_run_at check is a compare-and-swap: if another
   -- instance already advanced this job's next_run_at, this UPDATE affects
   -- zero rows, and this instance knows NOT to dispatch (someone else already did)
3. IF the UPDATE affected exactly 1 row: INSERT a dispatch record (outbox table)
4. COMMIT TRANSACTION
5. (separate, idempotent process reads the outbox and actually dispatches)
```

**Why the compare-and-swap `WHERE next_run_at = <expected value>` clause is the crucial detail**

- It converts "update this job's schedule" into an operation that's safe under concurrent/duplicate attempts.
- If Leader B's crash-recovery poll races against a still-alive Leader A (possible, but by design prevented) also attempting to process the same occurrence, only one of them actually succeeds in advancing `next_run_at`.
- The loser's `UPDATE` affects zero rows, because the expected old value no longer matches.

> **Key insight:** this gives a natural, database-enforced exactly-once guarantee without needing a separate distributed lock per job.

---

## Step 5 (continued) — Overlap Policy for Long-Running Jobs

A job scheduled every 5 minutes whose actual execution sometimes takes 8 minutes creates an overlap: the next scheduled trigger time arrives before the previous run has finished.

```
Overlap policies, as an explicit per-job configuration (not a single global rule):

SKIP: if the previous occurrence is still running when the next one comes due,
  skip this occurrence entirely, log it, and wait for the next one after that.
  Appropriate for jobs where running concurrent instances would corrupt shared
  state (e.g. a job that rebuilds a report by fully truncating and repopulating
  a table -- two concurrent runs would race destructively).

QUEUE: let the next occurrence wait, running immediately once the current one
  finishes (rather than skipping it) -- appropriate when every occurrence's
  work genuinely must happen, just not simultaneously, and some delay is
  acceptable (e.g. a billing reconciliation job).

CONCURRENT: allow multiple instances to run simultaneously, no restriction.
  Appropriate only when the job's work is naturally safe under concurrency
  (e.g. processing a disjoint shard of data per invocation) -- the least safe
  default and should require explicit opt-in, not be a system default.
```

**Why SKIP, not QUEUE, should be the system's default for newly-registered jobs**

- **QUEUE's trap** — its seemingly safer "don't lose any occurrence" behavior has a dangerous failure mode under sustained overload.
- **How it compounds** — if a job's execution time grows to consistently exceed its scheduled interval (e.g. due to growing data volume), QUEUE causes an ever-growing backlog of queued-but-not-yet-run occurrences that can never catch up: silently consuming more resources and falling further behind over time, with no natural stabilization point.
- **SKIP fails safe** in exactly this scenario: occurrences are dropped, not accumulated.
- **Visibility** — SKIP surfaces the underlying "this job is too slow for its schedule" problem immediately via the explicit skip log, rather than masking it behind a silently growing, eventually catastrophic backlog.

---

## Step 6: Trade-offs & Bottlenecks

**The metadata DB becomes the critical shared dependency**

- Every poll cycle, every compare-and-swap update, and every leader's "what's due" query goes through it.
- At 10 million jobs and a 5-10 second poll interval, this is a sustained, non-trivial query load.
- **Next evolution** — shard the Job table by `job_id` hash (per `17-system-design/deep-dives/consistent-hashing-sharding.deep-dive.md`), with each shard polled by a dedicated, still singly-leader-elected per-shard scheduler, once a single DB instance's poll-query throughput becomes the bottleneck.

**What we traded away: strict, sub-second trigger-time precision**

- The poll-interval-based design means a job's actual trigger can lag its scheduled time by up to the poll interval — 5-10 seconds in this design.
- Acceptable for the stated use case (cron-style job scheduling).
- Sub-second trigger precision as an explicit requirement would need a fundamentally different approach: a dedicated timer wheel or in-memory priority queue, keeping only the single next-due job at the front.

**Single point of coordination risk**

- The leader-election coordination service (etcd or equivalent) itself becomes a dependency whose own availability directly bounds the scheduler's.
- A coordination-service outage means no new leader can be elected if the current one fails during that window.
- Inherent to any leader-election-based design — worth explicitly naming rather than treating the coordination layer as an assumed-infallible primitive.
