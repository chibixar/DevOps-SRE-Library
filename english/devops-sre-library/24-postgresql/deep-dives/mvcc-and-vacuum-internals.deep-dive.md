# Deep Dive: MVCC & VACUUM Internals

How PostgreSQL implements multi-version concurrency control at the physical tuple level, why dead tuples accumulate, what VACUUM actually does about them, and the transaction-ID wraparound failure mode that can take a database read-only.

> **Key insight:** PostgreSQL never updates a row in place. `UPDATE` writes a *new* tuple version and marks the old one dead. Every performance, bloat, and wraparound problem in this file descends from that one design decision.

---

## The Heap Page and the Tuple Header

A table ("heap") is an array of 8 KB pages. Each page has a fixed layout:

```
                      8 KB heap page
+--------------------------------------------------------------+
| PageHeaderData (24 B): pd_lsn, pd_checksum, pd_lower,         |
|                        pd_upper, pd_special, pd_prune_xid     |
+--------------------------------------------------------------+
| ItemId array (line pointers, 4 B each) ->  grows downward     |
|   [1][2][3][4] ...                                            |
+--------------------------------------------------------------+
|                      FREE SPACE                               |
+--------------------------------------------------------------+
|   ... tuple 4 | tuple 3 | tuple 2 | tuple 1   <- grows upward |
+--------------------------------------------------------------+
| Special space (unused for heap, used by index AMs)            |
+--------------------------------------------------------------+
```

Each tuple carries a 23-byte `HeapTupleHeaderData` (padded to 24) before its user data:

| Field | Width | Meaning |
|---|---|---|
| `t_xmin` | 4 B | XID of the transaction that **inserted** this tuple version |
| `t_xmax` | 4 B | XID of the transaction that **deleted/updated** it; `0` if still live |
| `t_cid` / `t_xvac` | 4 B | Command ID within the transaction (intra-transaction visibility) |
| `t_ctid` | 6 B | `(block, offset)` — self-pointer, or pointer to the **newer** version after an UPDATE |
| `t_infomask2` | 2 B | Attribute count + flags (`HEAP_HOT_UPDATED`, `HEAP_ONLY_TUPLE`, `HEAP_KEYS_UPDATED`) |
| `t_infomask` | 2 B | Status bits: `HEAP_XMIN_COMMITTED`, `HEAP_XMIN_FROZEN`, `HEAP_XMAX_COMMITTED`, `HEAP_XMAX_INVALID`, `HEAP_HASNULL`, … |
| `t_hoff` | 1 B | Offset to user data (header + null bitmap) |

These are queryable as system columns, plus the `pageinspect` extension for raw access:

```sql
SELECT ctid, xmin, xmax, * FROM accounts WHERE id = 42;

CREATE EXTENSION IF NOT EXISTS pageinspect;
SELECT lp, lp_off, t_xmin, t_xmax, t_ctid, t_infomask::bit(16)
FROM heap_page_items(get_raw_page('accounts', 0)) LIMIT 5;
```

- **`xmin`/`xmax` are the whole MVCC mechanism** — no undo log, no rollback segment; old versions live in the table itself.
- **`ctid` is not a stable row identity** — it changes on every non-HOT update and on `VACUUM FULL`/`CLUSTER`. Never store it.
- **`infomask` hint bits are a cache** — the first reader of a tuple consults `pg_xact` (the commit log), then stamps `HEAP_XMIN_COMMITTED` so later readers skip that lookup. This is why a plain `SELECT` can dirty pages and generate WAL-adjacent I/O.

**Gotcha:** the first `SELECT` after a large bulk load is often dramatically slower than the second, and writes dirty buffers despite being read-only — that is hint-bit setting, not a caching anomaly. Benchmarks that only measure "cold run" after a load systematically mis-attribute this cost.

---

## Visibility: Resolving a Tuple Against a Snapshot

A snapshot is `(xmin, xmax, xip[])`:

- **`snapshot.xmin`** — lowest still-running XID. Anything below is definitively settled.
- **`snapshot.xmax`** — first not-yet-assigned XID. Anything at or above was not started when the snapshot was taken.
- **`xip[]`** — the list of XIDs in-flight at snapshot time.

```
            Is tuple visible to my snapshot?
                        |
          +-------------+-------------+
          | t_xmin committed AND      |
          | visible to snapshot?      |
          +------+--------------+-----+
                 |no            |yes
                 v              v
            NOT VISIBLE   +-----------------------------+
                          | t_xmax = 0 / invalid?       |
                          +---+---------------------+---+
                              |yes                  |no
                              v                     v
                          VISIBLE          t_xmax committed AND
                                           visible to snapshot?
                                            |yes          |no
                                            v             v
                                       NOT VISIBLE     VISIBLE
```

| Isolation level | Snapshot taken | Consequence |
|---|---|---|
| `READ COMMITTED` (default) | At the start of **each statement** | Two statements in one transaction can see different data |
| `REPEATABLE READ` | At the first statement, held for the **whole transaction** | Stable view; pins an old snapshot — blocks VACUUM cleanup |
| `SERIALIZABLE` | Same as RR + SSI predicate locks | Can abort with `could not serialize access` (SQLSTATE 40001) |

**Gotcha:** a `REPEATABLE READ` reporting transaction that stays open for hours holds its snapshot even while idle — it pins the global xmin horizon and prevents cleanup of dead tuples *across every table in the database*, not just the ones it reads. A leaked `idle in transaction` session does the same only if it holds a snapshot or an XID; a Read Committed one that only read usually holds neither.

---

## HOT: Heap-Only Tuples

A normal `UPDATE` must insert a new index entry in **every** index on the table, even indexes on unchanged columns. HOT avoids that.

**HOT applies when both conditions hold:**

1. **No indexed column changed** — including columns in expression indexes and in partial-index predicates.
2. **The new tuple fits on the same page** as the old one (which is why `fillfactor` matters).

```
Non-HOT update (new page / indexed column changed):
  idx_email ---> (0,1) old           idx_email ---> (5,3) new
  idx_status --> (0,1) old           idx_status --> (5,3) new     <- 2 new index entries

HOT update (same page, no indexed column changed):
  idx_email ---> (0,1) ---+
                          |   page 0: [lp1 REDIRECT -> lp2] -> [lp2 HEAP_ONLY tuple]
  idx_status --> (0,1) ---+
                              ^ indexes still point at lp1; no index write at all
```

- **The HOT chain** — the old tuple's `t_ctid` points to the new one; the new one is flagged `HEAP_ONLY_TUPLE`, meaning no index entry references it directly.
- **Index scans follow the chain** from the original line pointer to the live version.
- **HOT pruning** — any page access (even a `SELECT`) can opportunistically prune a dead HOT chain, converting the root line pointer to `LP_REDIRECT` and freeing space, *without* VACUUM and without touching indexes.
- **`fillfactor`** — lowering it reserves per-page free space so updates stay on-page and stay HOT:

```sql
ALTER TABLE sessions SET (fillfactor = 80);
VACUUM FULL sessions;   -- or CLUSTER, to apply fillfactor to existing pages

-- Measure HOT effectiveness:
SELECT relname,
       n_tup_upd,
       n_tup_hot_upd,
       round(100.0 * n_tup_hot_upd / NULLIF(n_tup_upd,0), 1) AS hot_pct
FROM pg_stat_user_tables WHERE n_tup_upd > 0 ORDER BY n_tup_upd DESC LIMIT 10;
```

**Gotcha:** adding one index on a frequently-updated column can silently destroy HOT for the entire table — a table at 98% HOT updates can drop to 0% because every update now changes an indexed column, and the resulting write amplification (one index insert per index per update, plus the index bloat that follows) shows up as "the database got slower after we added an index for that one report".

---

## The Free Space Map and the Visibility Map

Each table has two auxiliary forks alongside the main heap:

| Fork | Suffix | Granularity | Purpose |
|---|---|---|---|
| Main | *(none)* | 8 KB pages | The tuples themselves |
| FSM | `_fsm` | 1 byte per page (~32-byte buckets) | Where is there room for a new tuple? |
| VM | `_vm` | **2 bits per page** | all-visible bit, all-frozen bit |

- **FSM** — a tree of free-space values; an `INSERT` consults it to find a page with room instead of always appending. Updated by VACUUM; HOT pruning updates it only approximately.
- **VM all-visible bit** — set when *every* tuple on the page is visible to *every* possible snapshot. Lets VACUUM skip the page entirely, and enables index-only scans.
- **VM all-frozen bit** (PG 9.6+) — set when every tuple on the page is frozen, letting even an aggressive/anti-wraparound vacuum skip the page. This is the single biggest reason wraparound vacuums on large static tables got cheap.

**Index-only scans depend entirely on the VM:**

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT customer_id FROM orders WHERE customer_id BETWEEN 100 AND 200;

-- Index Only Scan using idx_orders_customer on orders
--   Heap Fetches: 0        <-- VM fully set: no heap access, the fast case
-- Index Only Scan using idx_orders_customer on orders
--   Heap Fetches: 41208    <-- VM stale: every row required a heap visit anyway
```

> **Key insight:** "Index Only Scan" in the plan does not mean the heap was avoided. `Heap Fetches` is the number that matters, and a non-zero value means the visibility map is out of date — fixable with a plain `VACUUM`, no index change required.

**Gotcha:** an insert-only table still needs VACUUM. Without it the VM bits are never set, index-only scans degrade to full heap fetches, and the table eventually hits anti-wraparound vacuum at the worst possible moment. "We never update or delete, so we don't need VACUUM" is wrong for both reasons.

---

## How VACUUM Actually Works: The Three Phases

Lazy `VACUUM` (not `VACUUM FULL`) takes only `SHARE UPDATE EXCLUSIVE` — concurrent reads *and* writes continue.

```
Phase 1: HEAP SCAN
  Scan pages not marked all-visible in the VM.
  Prune HOT chains, collect dead tuple TIDs into memory
  (maintenance_work_mem; PG17+ uses a TID store that holds far more per byte).
  Freeze tuples older than vacuum_freeze_min_age. Update FSM + VM.
        |
        v
Phase 2: INDEX VACUUM
  For EACH index: scan it and remove every entry whose TID is in the dead list.
  (bulkdelete). Cost is proportional to total index size, not to dead-tuple count.
        |
        v
Phase 3: HEAP VACUUM
  Revisit the collected pages, turn dead line pointers into LP_UNUSED,
  reclaim the space into the page's free space, update FSM.
        |
        v
  If the dead-TID list filled maintenance_work_mem mid-scan, phases 2+3 run,
  the list is emptied, and the heap scan RESUMES -> multiple index passes.
  Finally: truncate trailing all-empty pages (needs a brief ACCESS EXCLUSIVE,
  released immediately if anyone else wants the table).
```

| Parameter | Typical default | Effect |
|---|---|---|
| `maintenance_work_mem` | 64 MB | Dead-TID memory. Too small → repeated index passes. 1 GB is a common server setting. |
| `autovacuum_work_mem` | `-1` (use `maintenance_work_mem`) | Per-autovacuum-worker budget; multiply by `autovacuum_max_workers`. |
| `vacuum_cost_delay` | `0` (manual) | Throttle sleep per cost-limit batch. |
| `autovacuum_vacuum_cost_delay` | `2 ms` (PG12+) | Autovacuum throttle. Set to `0` or raise `cost_limit` on fast storage. |
| `autovacuum_vacuum_cost_limit` | `-1` → 200 | Work units before sleeping; shared across all workers. |
| `autovacuum_vacuum_scale_factor` | `0.2` | Trigger at 20% dead tuples — far too lax for big tables. |
| `autovacuum_vacuum_threshold` | `50` | Added to the scale-factor term. |
| `autovacuum_vacuum_insert_scale_factor` | `0.2` (PG13+) | Triggers vacuum on insert-only tables. |

Per-table overrides are the normal fix for a large hot table:

```sql
ALTER TABLE events SET (
  autovacuum_vacuum_scale_factor = 0.01,   -- 1% instead of 20%
  autovacuum_vacuum_threshold    = 1000,
  autovacuum_vacuum_cost_delay   = 0       -- no throttling on NVMe
);
```

| Variant | Lock | Rewrites table | Returns space to OS | Needs 2x disk |
|---|---|---|---|---|
| `VACUUM` | SHARE UPDATE EXCLUSIVE | No | Only trailing empty pages | No |
| `VACUUM FULL` | **ACCESS EXCLUSIVE** | Yes | Yes | Yes |
| `CLUSTER` | **ACCESS EXCLUSIVE** | Yes (index order) | Yes | Yes |
| `pg_repack` | Brief AEL at start/end | Yes | Yes | Yes |

**Gotcha:** `VACUUM FULL` is not "a stronger VACUUM" — it is a full table rewrite under an `ACCESS EXCLUSIVE` lock that blocks every reader and writer for the duration, and it rebuilds all indexes. On a 500 GB table that is hours of total outage. Use `pg_repack` or `pg_squeeze` for online bloat removal.

---

## Why VACUUM Cannot Always Remove Dead Tuples

VACUUM may only remove a tuple whose `xmax` is older than the **global xmin horizon** — the oldest snapshot any backend could still need. Four things hold that horizon back:

| Blocker | Where to see it | Fix |
|---|---|---|
| **Long-running transaction** (incl. `idle in transaction` holding a snapshot or XID) | `pg_stat_activity.backend_xmin` / `backend_xid`, `xact_start` | `idle_in_transaction_session_timeout`, kill the backend |
| **Abandoned replication slot** | `pg_replication_slots.xmin` / `catalog_xmin`, `active = false` | `pg_drop_replication_slot()`, `max_slot_wal_keep_size` |
| **`hot_standby_feedback = on` standby** running a long query | `pg_stat_replication.backend_xmin` | `statement_timeout` on the standby, tune the query, or `hot_standby_feedback = off` |
| **Orphaned prepared transaction** (2PC) | `pg_prepared_xacts.prepared` | `ROLLBACK PREPARED '<gid>'` |

```sql
-- One query covering all four horizon holders:
SELECT 'backend' AS kind, pid::text AS id, coalesce(backend_xmin, backend_xid)::text AS xmin,
       now() - xact_start AS age, state, left(query, 60) AS detail
FROM pg_stat_activity WHERE backend_xmin IS NOT NULL OR backend_xid IS NOT NULL
UNION ALL
SELECT 'slot', slot_name, xmin::text, NULL, active::text, plugin
FROM pg_replication_slots WHERE xmin IS NOT NULL OR catalog_xmin IS NOT NULL
UNION ALL
SELECT 'prepared_xact', gid, transaction::text, now() - prepared, NULL, database
FROM pg_prepared_xacts
ORDER BY 3;
```

**Gotcha:** autovacuum can run successfully, report success, and remove *zero* dead tuples, over and over, while bloat keeps growing. "Autovacuum is running, so bloat isn't the problem" is the classic wrong conclusion — check the xmin horizon before checking autovacuum settings.

---

## Transaction ID Wraparound in Full

PostgreSQL XIDs are **32-bit**: ~4.29 billion values, used as a circular space where each XID considers the 2^31 (≈2.1 billion) XIDs behind it as "past" and the 2^31 ahead as "future".

```
             circular 32-bit XID space (4.29e9 slots)
                      current XID = C
       ...  C-2^31  ................  C  ................  C+2^31 ...
           |<---- in the PAST ---->|    |<--- in the FUTURE --->|
                                            (invisible!)

  If a tuple's xmin falls more than 2^31 behind C, it wraps into the
  "future" half and the row SILENTLY DISAPPEARS.
```

**Freezing is the defence.** A frozen tuple is treated as infinitely old, outside the circular comparison. Since PG 9.4 this is the `HEAP_XMIN_FROZEN` infomask bit rather than rewriting `xmin` to `FrozenTransactionId` (2).

| Parameter | Default | Role |
|---|---|---|
| `vacuum_freeze_min_age` | 50 M | Minimum tuple age before a normal vacuum bothers freezing it |
| `vacuum_freeze_table_age` | 150 M | Table age at which a normal VACUUM becomes **aggressive** (ignores the VM all-visible bit, scans all non-all-frozen pages) |
| `autovacuum_freeze_max_age` | 200 M | Table age that forces an **anti-wraparound autovacuum**, even if autovacuum is disabled |
| `vacuum_failsafe_age` (PG14+) | 1.6 B | Vacuum drops cost delays and skips index vacuuming to finish faster |
| *(hardcoded)* | 40 M remaining | `WARNING: database "x" must be vacuumed within N transactions` |
| *(hardcoded)* | 3 M remaining | **Refuses new write transactions** — `ERROR: database is not accepting commands that assign new transaction IDs to avoid wraparound data loss` |

Monitoring queries you should have in your alerting:

```sql
-- Per-database remaining headroom
SELECT datname,
       age(datfrozenxid) AS xid_age,
       2^31 - age(datfrozenxid) AS xids_remaining,
       round(100.0 * age(datfrozenxid) / 2147483648, 2) AS pct_to_wraparound
FROM pg_database ORDER BY xid_age DESC;

-- Worst tables (this is what actually blocks the database-wide datfrozenxid)
SELECT c.oid::regclass AS table_name,
       age(c.relfrozenxid) AS xid_age,
       pg_size_pretty(pg_total_relation_size(c.oid)) AS size
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r','m','t') AND n.nspname NOT IN ('pg_catalog','information_schema')
ORDER BY age(c.relfrozenxid) DESC LIMIT 20;

-- Is an anti-wraparound vacuum running right now?
SELECT p.pid, p.relid::regclass, a.query, p.phase,
       p.heap_blks_scanned, p.heap_blks_total,
       round(100.0*p.heap_blks_scanned/NULLIF(p.heap_blks_total,0),1) AS pct
FROM pg_stat_progress_vacuum p JOIN pg_stat_activity a USING (pid);
```

- **Anti-wraparound autovacuum is not cancellable in the usual sense** — `pg_cancel_backend()` works, but autovacuum relaunches it immediately. Cancelling in a loop is how databases reach the read-only threshold.
- **It does not yield the lock** for conflicting DDL the way normal autovacuum does, which is why an `ALTER TABLE` can appear to hang behind it for hours.
- **`VACUUM FREEZE`** forces freezing of all eligible tuples regardless of `vacuum_freeze_min_age` — correct to run on a table right after a bulk load, during a maintenance window, so it never becomes an emergency later.

```sql
VACUUM (FREEZE, VERBOSE, ANALYZE) big_archive_table;
-- PG12+: run over everything with a progress-friendly parallel index vacuum
VACUUM (FREEZE, PARALLEL 4) big_archive_table;
```

**Gotcha:** `MultiXactId` has its own, separate 32-bit space with its own wraparound (`autovacuum_multixact_freeze_max_age`, `pg_database.datminmxid`). A workload heavy in `SELECT ... FOR SHARE` / foreign-key row locks can hit MultiXact wraparound while ordinary XID age looks perfectly healthy — monitor `mxid_age(relminmxid)` too, not just `age(relfrozenxid)`.

---

## Worked Example: A Bloat Investigation End to End

**Symptom (2026-03-14 09:40 Asia/Manila):** the `payments.transactions` table is 412 GB on disk; a point lookup by `id` that used to take 0.4 ms now takes 180 ms. Writes are unchanged in volume.

### Step 1 — confirm dead tuples, not real growth

```sql
SELECT relname, n_live_tup, n_dead_tup,
       round(100.0*n_dead_tup/NULLIF(n_live_tup+n_dead_tup,0),1) AS dead_pct,
       last_vacuum, last_autovacuum, autovacuum_count
FROM pg_stat_user_tables WHERE relname = 'transactions';
```

```
   relname    | n_live_tup | n_dead_tup | dead_pct |     last_vacuum     |   last_autovacuum   | autovacuum_count
--------------+------------+------------+----------+---------------------+---------------------+------------------
 transactions |  214883010 |  389240117 |     64.4 |                     | 2026-03-14 09:31:02 |              812
```

- 389 M dead tuples against 215 M live — **64% of the table is dead**.
- `last_autovacuum` is 9 minutes ago and `autovacuum_count` is 812: autovacuum is running constantly and achieving nothing. That pattern points straight at the xmin horizon.

### Step 2 — estimate the reclaimable bytes

```sql
SELECT c.oid::regclass AS tbl,
       pg_size_pretty(pg_relation_size(c.oid))                       AS heap_size,
       pg_size_pretty(pg_indexes_size(c.oid))                        AS index_size,
       s.n_live_tup, s.n_dead_tup,
       pg_size_pretty(
         (pg_relation_size(c.oid)
          * s.n_dead_tup / NULLIF(s.n_live_tup + s.n_dead_tup,0))::bigint
       ) AS approx_dead_bytes
FROM pg_class c
JOIN pg_stat_user_tables s ON s.relid = c.oid
WHERE c.oid = 'payments.transactions'::regclass;
```

```
          tbl          | heap_size | index_size | n_live_tup | n_dead_tup | approx_dead_bytes
-----------------------+-----------+------------+------------+------------+-------------------
 payments.transactions | 318 GB    | 94 GB      |  214883010 |  389240117 | 204 GB
```

For an exact figure (slower, reads the whole table) use `pgstattuple`:

```sql
CREATE EXTENSION IF NOT EXISTS pgstattuple;
SELECT * FROM pgstattuple('payments.transactions');
-- tuple_percent | dead_tuple_percent | free_percent
--          31.4 |               61.8 |          5.9
```

### Step 3 — find what is pinning the xmin horizon

```sql
SELECT pid, usename, application_name, state,
       now() - xact_start AS xact_age,
       backend_xmin, left(query, 70) AS query
FROM pg_stat_activity
WHERE backend_xmin IS NOT NULL OR backend_xid IS NOT NULL
ORDER BY greatest(age(backend_xmin), age(backend_xid)) DESC LIMIT 5;
```

```
  pid  | usename  | application_name |        state        |    xact_age     | backend_xmin |             query
-------+----------+------------------+---------------------+-----------------+--------------+-------------------------------
 28841 | analytics| metabase         | idle in transaction | 4 days 06:12:55 |    918204771 | BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT 1
 31002 | app      | api-worker-7     | active              | 00:00:00.214    |   1104882930 | SELECT * FROM transactions ...
```

```sql
-- How many dead tuples is that one session protecting?
SELECT txid_current() - 918204771 AS xids_held_open;
--  xids_held_open
-- ----------------
--       186678159
```

**CONFIRMED:** a Metabase connection opened a `REPEATABLE READ` transaction four days ago, issued `SELECT 1`, and went idle. Its snapshot pins xmin at XID 918,204,771; every row deleted or updated by the ~187 M transactions since then is **undeletable**. Autovacuum has been scanning 318 GB every few minutes and removing nothing.

### Step 4 — resolution

```sql
-- 1. Release the horizon (read-only session, safe to terminate).
SELECT pg_terminate_backend(28841);

-- 2. Prevent recurrence, globally and for the offending role.
ALTER SYSTEM SET idle_in_transaction_session_timeout = '15min';
SELECT pg_reload_conf();
ALTER ROLE analytics SET idle_in_transaction_session_timeout = '2min';

-- 3. Let VACUUM actually reclaim space into the FSM.
VACUUM (VERBOSE, PARALLEL 4) payments.transactions;

-- 4. Make autovacuum keep up on this table from now on.
ALTER TABLE payments.transactions SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_vacuum_threshold    = 5000,
  autovacuum_vacuum_cost_delay   = 0,
  fillfactor                     = 90
);
```

```bash
# 5. Reclaim the 204 GB back to the filesystem WITHOUT an ACCESS EXCLUSIVE outage.
pg_repack -h db-primary -d payments -t payments.transactions --jobs 4 --no-kill-backend
```

### Outcome

| Metric | Before | After VACUUM | After pg_repack |
|---|---|---|---|
| Heap size | 318 GB | 318 GB | 112 GB |
| Index size | 94 GB | 94 GB | 31 GB |
| `dead_tuple_percent` | 61.8 | 0.3 | 0.1 |
| Point lookup by `id` | 180 ms | 22 ms | 0.5 ms |
| Buffer cache hit ratio | 71% | 88% | 99.4% |

> **Key insight:** plain `VACUUM` fixed the *correctness* of the free space map immediately but returned nothing to the OS, because the dead space was interleaved throughout the heap rather than at the end. Reclaiming disk required a rewrite — and the only reason the bloat existed at all was one idle BI session. The parameter tuning in step 4 is insurance; step 1 was the actual fix.

**Gotcha:** after `pg_repack` or `VACUUM FULL`, run `ANALYZE` explicitly. The rewrite resets the physical correlation of the table, which invalidates BRIN indexes' usefulness assumptions and changes planner cost estimates — see `index-internals-btree-gin-brin.deep-dive.md`. Statistics are *not* automatically recomputed by the rewrite.

---

## Cross-References

- `wal-checkpoints-and-durability.deep-dive.md` — VACUUM's WAL volume, and why freezing is expensive during a checkpoint.
- `index-internals-btree-gin-brin.deep-dive.md` — index bloat, which VACUUM's phase 2 cannot fully reclaim.
- `postgresql-replication-and-failover.deep-dive.md` — `hot_standby_feedback` and its bloat-on-primary consequence.
- `postgresql-troubleshooting-playbook.deep-dive.md` — the symptom-driven entries for bloat and XID wraparound alerts.
- `../../12-databases-storage/deep-dives/query-optimization-and-explain-plans.deep-dive.md` — how bloat distorts planner cost estimates via inflated `relpages`.
