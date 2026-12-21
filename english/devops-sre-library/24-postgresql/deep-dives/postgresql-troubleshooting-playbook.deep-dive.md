# Deep Dive: PostgreSQL Troubleshooting Playbook

Symptom-driven incident reference. Each entry: symptom → what it means → exact commands → likely causes → resolution.

Format mirrors `../../06-kubernetes/deep-dives/kubernetes-troubleshooting.deep-dive.md` — identify the *layer* before reaching for commands.

---

## Triage Flowchart

```
                      "The database is slow / down"
                                  |
                    +-------------+-------------+
                    | Can you connect at all?   |
                    +------+--------------+-----+
                           | NO           | YES
                           v              v
            +--------------------+   +--------------------------------+
            | FATAL message?     |   | Is CPU high?                   |
            | - too many clients |   +---+------------------------+---+
            | - no space left    |       | YES                    | NO
            | - not accepting    |       v                        v
            |   commands (XID)   |  +-----------+      +---------------------------+
            | - auth failed      |  | Section 3 |      | Is I/O wait high?         |
            +---------+----------+  | high CPU  |      +----+-----------------+----+
                      |             +-----------+           | YES             | NO
          +-----------+-----------+                         v                 v
          v           v           v                  +-----------+   +------------------+
      Section 1   Section 6   Section 8             | Section 4 |   | Anything WAITING? |
      conn        disk full   XID wraparound        | high I/O  |   | pg_stat_activity  |
      exhaustion                                    +-----------+   | wait_event_type   |
                                                                    +---+----------+---+
                                                                        | Lock     | none
                                                                        v          v
                                                                 +-----------+ +-----------+
                                                                 | Section 9 | | Section 2 |
                                                                 | blocking  | | plan /    |
                                                                 | chains    | | stats     |
                                                                 +-----------+ +-----------+

  Always in parallel:  is this host-level?  ->  df -h, free -g, dmesg -T | tail,
                                                iostat -x 1, systemctl status postgresql
```

---

## The First 5 Queries on Any PostgreSQL Incident

Run these in order, every time, before forming a hypothesis. Copy them into a `~/.psqlrc` as `\set` shortcuts.

```sql
-- 1. WHO IS DOING WHAT, AND WHO IS BLOCKED
SELECT pid, usename, application_name, client_addr, state,
       wait_event_type || ':' || wait_event        AS waiting_on,
       now() - xact_start                          AS xact_age,
       now() - query_start                         AS query_age,
       now() - state_change                        AS state_age,
       pg_blocking_pids(pid)                       AS blocked_by,
       left(regexp_replace(query, '\s+', ' ', 'g'), 80) AS query
FROM pg_stat_activity
WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()
ORDER BY xact_age DESC NULLS LAST
LIMIT 30;
```

```sql
-- 2. CONNECTION BUDGET
SELECT count(*) AS total,
       count(*) FILTER (WHERE state = 'active')              AS active,
       count(*) FILTER (WHERE state = 'idle')                AS idle,
       count(*) FILTER (WHERE state = 'idle in transaction') AS idle_in_txn,
       count(*) FILTER (WHERE state = 'idle in transaction (aborted)') AS idle_aborted,
       count(*) FILTER (WHERE wait_event_type = 'Lock')      AS lock_waiting,
       current_setting('max_connections')::int               AS max_conn
FROM pg_stat_activity WHERE backend_type = 'client backend';
```

```sql
-- 3. DISK AND WAL PRESSURE
SELECT pg_size_pretty(sum(size)) AS pg_wal_size, count(*) AS segments FROM pg_ls_waldir();
SELECT slot_name, slot_type, active, wal_status,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained
FROM pg_replication_slots;
SELECT archived_count, failed_count, last_archived_time, last_failed_wal,
       now() - last_archived_time AS since_archive
FROM pg_stat_archiver;
```

```sql
-- 4. XID HORIZON (the one that turns the database read-only)
SELECT datname, age(datfrozenxid) AS xid_age,
       round(100.0*age(datfrozenxid)/2147483648, 1) AS pct_to_wraparound
FROM pg_database ORDER BY xid_age DESC LIMIT 5;
```

```sql
-- 5. TOP CONSUMERS RIGHT NOW
SELECT round(total_exec_time::numeric/1000,1) AS total_sec, calls,
       round(mean_exec_time::numeric,2) AS mean_ms,
       round(stddev_exec_time::numeric,2) AS sd_ms,
       substr(regexp_replace(query,'\s+',' ','g'),1,70) AS query
FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 10;
```

Host side, in a second terminal:

```bash
df -h /var/lib/postgresql /var/lib/postgresql/*/main/pg_wal
free -g
iostat -x 1 5
dmesg -T | grep -iE 'oom|killed process|blocked for more than'
tail -200 /var/log/postgresql/postgresql-*-main.log
```

**Gotcha:** `pg_stat_activity.query` shows the *last* query for an `idle` session, not a running one. Reading it as "what this session is doing now" is the most common misinterpretation of the most-used view. Always read `state` and `state_change` alongside it.

---

## 1. Connection Exhaustion — "too many clients already"

```
FATAL:  sorry, too many clients already
FATAL:  remaining connection slots are reserved for non-replication superuser connections
```

**What it means:** `max_connections` is reached. Note the second message — `superuser_reserved_connections` (default 3) is why you can still get in as superuser when applications cannot.

```sql
-- Where are the connections coming from?
SELECT usename, application_name, client_addr, state, count(*)
FROM pg_stat_activity
GROUP BY 1,2,3,4 ORDER BY count(*) DESC LIMIT 20;

-- Age distribution of idle sessions
SELECT state, count(*),
       max(now() - state_change) AS oldest,
       percentile_cont(0.5) WITHIN GROUP (ORDER BY now() - state_change) AS median_age
FROM pg_stat_activity WHERE backend_type='client backend' GROUP BY state;
```

| Cause | Distinguishing signal | Resolution |
|---|---|---|
| **No connection pooler** | Hundreds of `idle` sessions from many distinct `client_addr` | Deploy PgBouncer in transaction mode |
| **Pool sized larger than the DB** | `sum(pool_size)` across app instances > `max_connections` | Size the pool: `(cores × 2) + effective_spindles`, typically 20–100 |
| **Connection leak** | `idle` count grows monotonically and never falls | Fix the app; stopgap `idle_session_timeout` (PG14+) |
| **Lock pile-up** | Many sessions `active` with `wait_event_type = 'Lock'` | → Section 9. **The connections are a symptom, not the cause** |
| **A slow query storm** | Many `active` with high `query_age` | → Section 2/3 |
| **`idle in transaction` leak** | High `idle_in_txn` count | → Section 10 |

```sql
-- Triage: kill idle sessions older than 10 minutes (mutating; review the list first).
SELECT pid, usename, application_name, now()-state_change AS idle_for
FROM pg_stat_activity
WHERE state = 'idle' AND state_change < now() - interval '10 min'
  AND backend_type = 'client backend';
-- then, for each reviewed pid:
-- SELECT pg_terminate_backend(<pid>);
```

```sql
-- Permanent controls
ALTER SYSTEM SET idle_in_transaction_session_timeout = '60s';
ALTER SYSTEM SET idle_session_timeout = '30min';        -- PG14+
ALTER SYSTEM SET tcp_keepalives_idle = 60;              -- reap dead TCP peers
ALTER SYSTEM SET tcp_keepalives_interval = 10;
ALTER SYSTEM SET tcp_keepalives_count = 6;
SELECT pg_reload_conf();
```

**Gotcha:** raising `max_connections` is almost always the wrong fix. Each backend is a process costing ~5–10 MB plus its `work_mem` allocations, and PostgreSQL's shared-memory structures (lock table, proc array, buffer partitions) scale with it. Going from 200 to 1000 typically *reduces* throughput while increasing memory risk. See `../../12-databases-storage/deep-dives/connection-pooling-internals.deep-dive.md`.

---

## 2. A Query Suddenly Became Slow

**What it means:** the plan changed, almost always because statistics changed, data volume crossed a cost threshold, or a parameter-sensitive generic plan was chosen.

```sql
-- Is it one query, or everything?
SELECT queryid, calls, round(mean_exec_time::numeric,2) AS mean_ms,
       round(stddev_exec_time::numeric,2) AS sd_ms, rows/NULLIF(calls,0) AS rows_per_call,
       substr(regexp_replace(query,'\s+',' ','g'),1,70) AS query
FROM pg_stat_statements ORDER BY mean_exec_time DESC LIMIT 15;

-- When was this table last analyzed, and how much has changed since?
SELECT relname, n_live_tup, n_dead_tup, n_mod_since_analyze,
       last_analyze, last_autoanalyze, last_autovacuum
FROM pg_stat_user_tables WHERE relname = 'orders';
```

```sql
-- Get the real plan with real parameters
EXPLAIN (ANALYZE, BUFFERS, SETTINGS, VERBOSE) <the query>;
```

| Cause | Signal | Resolution |
|---|---|---|
| **Stale statistics** | `n_mod_since_analyze` large; estimated vs actual rows differ by > 10× | `ANALYZE <table>;` and lower `autovacuum_analyze_scale_factor` for that table |
| **Correlated columns** | Estimates wrong even right after ANALYZE | `CREATE STATISTICS ... (dependencies, ndistinct) ON a, b FROM t; ANALYZE t;` |
| **Crossed a cost threshold** | Table grew; planner flipped index scan → seq scan | Check `random_page_cost` / `effective_cache_size` → `postgresql-performance-tuning.deep-dive.md` |
| **Generic plan for a prepared statement** | Fast for the first 5 executions, slow after | `SET plan_cache_mode = 'force_custom_plan';` (PG12+) |
| **Index became invalid or bloated** | `pg_index.indisvalid = false`, or low `avg_leaf_density` | → Section 13 / `REINDEX CONCURRENTLY` |
| **Skewed parameter value** | High `stddev_exec_time` vs `mean_exec_time` | Partial indexes, or `plan_cache_mode` |
| **Extended statistics target too low** | Many distinct values, poor histogram | `ALTER TABLE t ALTER COLUMN c SET STATISTICS 1000; ANALYZE t;` |

**Gotcha:** `pg_stat_statements` averages across all parameter values for a normalized query. A query whose `mean_exec_time` doubled may actually be unchanged for 99% of calls with a new, rare, catastrophic parameter value appearing. Compare `stddev_exec_time` across the before/after windows, not just the mean. Detailed plan-reading is in `../../12-databases-storage/deep-dives/query-optimization-and-explain-plans.deep-dive.md`.

---

## 3. High CPU

```bash
top -c -b -n1 | head -25
# map an OS pid to a backend:
ps -o pid,pcpu,etime,cmd -p <pid>
```

```sql
-- Active queries ordered by runtime
SELECT pid, now()-query_start AS run_time, state, wait_event_type, wait_event,
       backend_type, left(regexp_replace(query,'\s+',' ','g'),90) AS query
FROM pg_stat_activity
WHERE state = 'active' AND backend_type = 'client backend'
ORDER BY query_start LIMIT 20;

-- Parallel worker sprawl
SELECT backend_type, count(*) FROM pg_stat_activity GROUP BY 1;
```

| Cause | Signal | Resolution |
|---|---|---|
| **Seq scans from bad plans** | `pg_stat_user_tables.seq_scan` climbing on large tables | Fix statistics / `random_page_cost`; add the index |
| **Parallel worker storm** | `backend_type = 'parallel worker'` count ≈ `max_parallel_workers` | Lower `max_parallel_workers_per_gather` |
| **JIT compilation** | `EXPLAIN ANALYZE` shows large `JIT: Timing` on short queries | `jit = off` for the OLTP role |
| **Spinlock / LWLock contention** | `wait_event_type = 'LWLock'`, e.g. `BufferMapping`, `WALWrite` | Reduce concurrency; check `shared_buffers` sizing |
| **Many tiny queries (N+1)** | `pg_stat_statements` top entry by `calls`, sub-millisecond mean | Fix the application's query pattern; batch |
| **Autovacuum at full throttle** | `backend_type = 'autovacuum worker'`, often after `cost_delay = 0` | Expected during catch-up; check it is making progress |
| **Hash aggregates spilling and re-reading** | High CPU + high `temp_blks_written` | Raise `work_mem` for that role |

```sql
-- Which wait events dominate right now (sample repeatedly for a poor-man's profiler)
SELECT coalesce(wait_event_type,'CPU') AS wait_type, coalesce(wait_event,'running') AS event,
       count(*)
FROM pg_stat_activity WHERE state='active' AND backend_type='client backend'
GROUP BY 1,2 ORDER BY 3 DESC;
```

**Gotcha:** `wait_event_type IS NULL` on an active backend means it is **on CPU**, not that it is idle. A snapshot showing many rows with NULL wait events is the signature of CPU saturation, and it is easy to misread as "nothing is waiting, so nothing is wrong".

---

## 4. High I/O Wait

```bash
iostat -x 1 5          # %util, await, r/s, w/s, aqu-sz
vmstat 1 5             # wa column
pidstat -d 1 5         # per-process I/O
```

```sql
-- Which relations are generating physical reads?
SELECT schemaname, relname, heap_blks_read, heap_blks_hit,
       round(100.0*heap_blks_hit/NULLIF(heap_blks_hit+heap_blks_read,0),1) AS hit_pct,
       idx_blks_read, seq_scan, seq_tup_read
FROM pg_statio_user_tables JOIN pg_stat_user_tables USING (relid)
ORDER BY heap_blks_read DESC LIMIT 15;

-- Checkpoint-driven write storms (PG16 and older; PG17+: pg_stat_checkpointer and pg_stat_io)
SELECT checkpoints_timed, checkpoints_req,
       checkpoint_write_time, checkpoint_sync_time,
       buffers_checkpoint, buffers_clean, buffers_backend, buffers_backend_fsync
FROM pg_stat_bgwriter;
```

| Cause | Signal | Resolution |
|---|---|---|
| **Checkpoint storms** | `checkpoints_req >> checkpoints_timed`; spikes every N minutes | Raise `max_wal_size`, `checkpoint_timeout` → `wal-checkpoints-and-durability.deep-dive.md` |
| **`shared_buffers` too small** | Cache hit ratio < 95% on an OLTP workload | Raise to 25% of RAM |
| **Temp file spills** | `pg_stat_database.temp_bytes` growing | Raise `work_mem` for the offending role |
| **Sequential scans on big tables** | High `seq_tup_read` | Index, or fix the planner's cost model |
| **Bloat inflating the working set** | Table size >> live data | → Section 7 |
| **Autovacuum I/O** | `pg_stat_progress_vacuum` active during the spike | Throttle with `autovacuum_vacuum_cost_delay`, or accept it |
| **Cloud volume throttling** | `await` spikes with low IOPS; burst balance exhausted | Check EBS burst credits / gp3 provisioned IOPS |
| **THP compaction stalls** | `dmesg` shows `khugepaged`; latency spikes with no DB cause | Disable transparent hugepages |

**Gotcha:** on EBS gp2 and burstable instances, I/O wait can appear with the database doing nothing unusual — the burst balance ran out hours earlier and the volume silently dropped to baseline IOPS. Check the cloud volume's burst/credit metric before investigating the database at all.

---

## 5. Replication Lag Growing

```sql
-- On the primary
SELECT application_name, client_addr, state, sync_state,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), sent_lsn))   AS send_behind,
       pg_size_pretty(pg_wal_lsn_diff(sent_lsn, replay_lsn))             AS replay_behind,
       write_lag, flush_lag, replay_lag
FROM pg_stat_replication;

-- On the standby
SELECT pg_is_in_recovery(),
       now() - pg_last_xact_replay_timestamp() AS time_lag,
       pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn(),
       pg_size_pretty(pg_wal_lsn_diff(pg_last_wal_receive_lsn(),
                                      pg_last_wal_replay_lsn())) AS unreplayed;
```

> **Key distinction:** `receive_lsn` ≫ `replay_lsn` means **replay** is the bottleneck (standby-side). `sent_lsn` lagging `pg_current_wal_lsn()` means **network or walsender** is the bottleneck (primary/transport side). These have completely different fixes.

| Cause | Signal | Resolution |
|---|---|---|
| **Replay conflict / pause** | `unreplayed` growing, standby has a long-running query | Lower `max_standby_streaming_delay`, or `statement_timeout` on the standby role |
| **Standby disk too slow** | Standby `iostat` saturated; single-threaded redo pegged | Faster storage; `recovery_prefetch = try` (PG15+) |
| **Network saturation** | `send_behind` large, `replay_behind` ≈ 0 | Check bandwidth; `wal_compression = lz4` |
| **Primary WAL rate spike** | A bulk job/backfill; WAL/s 10× normal | Batch the job; throttle it |
| **Standby restarted and is catching up** | Lag falling steadily | Wait |
| **`recovery_min_apply_delay` set** | Lag is exactly the configured value | Intentional (a delayed standby) |
| **Conflicts cancelling queries instead** | `pg_stat_database_conflicts` counters rising | Choose your trade-off → `postgresql-replication-and-failover.deep-dive.md` |

```sql
-- Is replay actually paused?
SELECT pg_is_wal_replay_paused();
SELECT pg_wal_replay_resume();   -- if someone paused it manually

-- What is the startup process waiting on?
SELECT pid, backend_type, wait_event_type, wait_event, state
FROM pg_stat_activity WHERE backend_type = 'startup';
```

**Gotcha:** `replay_lag` does not grow on an **idle** primary: once the standby has replayed everything it shows the last measured value for a short time, then `NULL`. What does grow while idle is `now() - pg_last_xact_replay_timestamp()` on the standby, because there is nothing new to replay. Alert on the LSN byte difference and treat a `NULL` lag as "no recent measurement", or you will page on quiet nights.

---

## 6. Disk Filling — Distinguishing the Two Causes

```bash
df -h
du -sh /var/lib/postgresql/*/main/* | sort -h | tail
```

```sql
SELECT pg_size_pretty(sum(size)) AS pg_wal, count(*) AS segments FROM pg_ls_waldir();
SELECT count(*) AS ready_to_archive
FROM pg_ls_dir('pg_wal/archive_status') f WHERE f LIKE '%.ready';
```

**The two causes look identical from `df` and must be distinguished:**

| | **Failed `archive_command`** | **Abandoned replication slot** |
|---|---|---|
| Diagnostic | `pg_stat_archiver.failed_count` increasing; `last_failed_wal` set | `pg_replication_slots` row with `active = false` and an old `restart_lsn` |
| `.ready` files in `archive_status` | **Thousands, growing** | Normal / near zero |
| Log messages | `archive command failed with exit code N` | Silent |
| Fix | Repair the archive target; as a last resort `archive_command = '/bin/true'` + take a new base backup | `SELECT pg_drop_replication_slot('<name>');` |
| Prevention | Alert on `pg_stat_archiver.failed_count` and `.ready` depth | `max_slot_wal_keep_size` |

```sql
-- Both, in one query:
SELECT 'archiver' AS cause, failed_count::text AS metric,
       last_failed_wal AS detail, last_failed_time AS since
FROM pg_stat_archiver WHERE failed_count > 0
UNION ALL
SELECT 'slot:' || slot_name, wal_status,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)), NULL
FROM pg_replication_slots WHERE NOT active OR wal_status <> 'reserved';
```

**Other disk consumers:**

```sql
-- Temp files from spilling queries
SELECT pg_size_pretty(sum(size)) FROM pg_ls_tmpdir();
-- Largest relations
SELECT c.oid::regclass, pg_size_pretty(pg_total_relation_size(c.oid)) AS total
FROM pg_class c WHERE c.relkind IN ('r','m','i')
ORDER BY pg_total_relation_size(c.oid) DESC LIMIT 15;
```

**Emergency, when the filesystem is at 100%:** create a few hundred MB of slack by removing an unrelated file (logs, a pre-placed ballast file), **never** anything in `pg_wal` or `base/`. Then fix the root cause and let PostgreSQL recycle normally.

```bash
# Keep a ballast file on every PostgreSQL data volume for exactly this moment.
fallocate -l 2G /var/lib/postgresql/BALLAST_DELETE_IN_EMERGENCY
```

**Gotcha:** deleting files from `pg_wal` to free space destroys the cluster — those segments are needed for crash recovery, and removing them produces `could not open file "pg_wal/0000...": No such file or directory` on the next start, with no recovery path short of a restore. This is the single most common fatal operator error during a PostgreSQL disk-full incident.

---

## 7. Table Bloat

```sql
SELECT relname, n_live_tup, n_dead_tup,
       round(100.0*n_dead_tup/NULLIF(n_live_tup+n_dead_tup,0),1) AS dead_pct,
       pg_size_pretty(pg_total_relation_size(relid)) AS total_size,
       last_vacuum, last_autovacuum, autovacuum_count
FROM pg_stat_user_tables
WHERE n_dead_tup > 100000
ORDER BY n_dead_tup DESC LIMIT 15;
```

| Cause | Signal | Resolution |
|---|---|---|
| **Long-running transaction pinning xmin** | `pg_stat_activity.backend_xmin` very old; autovacuum runs but removes nothing | Terminate it; set `idle_in_transaction_session_timeout` |
| **Abandoned slot / `hot_standby_feedback`** | `pg_replication_slots.xmin`, `pg_stat_replication.backend_xmin` | Drop the slot; reconsider the feedback setting |
| **Autovacuum can't keep up** | `n_dead_tup` grows between vacuums | Per-table `autovacuum_vacuum_scale_factor = 0.01`, `cost_delay = 0` |
| **Orphaned prepared transaction** | `pg_prepared_xacts` non-empty | `ROLLBACK PREPARED '<gid>'` |
| **Low HOT ratio** | `n_tup_hot_upd` ≪ `n_tup_upd` | Lower `fillfactor`; drop indexes on hot-updated columns |

Full treatment, including the bloat-estimate queries and `pg_repack`, is in `mvcc-and-vacuum-internals.deep-dive.md`.

**Gotcha:** `VACUUM FULL` to "fix bloat quickly" during an incident takes `ACCESS EXCLUSIVE` and rewrites the whole table — turning a degradation into a hard outage lasting hours on a large table. Use `pg_repack`, or accept the bloat until a maintenance window.

---

## 8. XID Wraparound Warnings

```
WARNING:  database "payments" must be vacuumed within 38482910 transactions
HINT:  To avoid a database shutdown, execute a database-wide VACUUM in that database.
```

```
ERROR:  database is not accepting commands that assign new transaction IDs to avoid wraparound data loss in database "payments"
```

The second message means **the database is read-only**. You are past the 3 M-remaining threshold.

```sql
SELECT datname, age(datfrozenxid) AS xid_age,
       2147483648 - age(datfrozenxid) AS remaining
FROM pg_database ORDER BY xid_age DESC;

-- The tables actually holding it back
SELECT c.oid::regclass, age(c.relfrozenxid) AS xid_age,
       pg_size_pretty(pg_total_relation_size(c.oid)) AS size,
       mxid_age(c.relminmxid) AS mxid_age
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE c.relkind IN ('r','m','t') AND n.nspname NOT IN ('pg_catalog','information_schema')
ORDER BY age(c.relfrozenxid) DESC LIMIT 20;

-- Is an anti-wraparound vacuum running, and is it progressing?
SELECT p.pid, p.relid::regclass, p.phase, p.heap_blks_scanned, p.heap_blks_total,
       round(100.0*p.heap_blks_scanned/NULLIF(p.heap_blks_total,0),1) AS pct,
       now()-a.query_start AS running_for
FROM pg_stat_progress_vacuum p JOIN pg_stat_activity a USING (pid);
```

| Situation | Action |
|---|---|
| Warning, database still writable | Let anti-wraparound autovacuum run. **Do not cancel it.** Raise `autovacuum_vacuum_cost_limit`, set `autovacuum_vacuum_cost_delay = 0` to speed it |
| Autovacuum keeps getting cancelled | Find what cancels it: a DDL conflict, or a monitoring script killing long queries. Fix that first |
| Not progressing — xmin horizon held | → Section 10. Freezing cannot advance past the oldest snapshot |
| Database read-only | Stay in normal multi-user mode: clear old prepared transactions, long transactions and stale slots, then plain `VACUUM` (not `FULL`, not `FREEZE`), worst tables first. Single-user mode only to `DROP`/`TRUNCATE` unneeded tables |
| MultiXact age high, XID age fine | Same procedure, driven by `mxid_age(relminmxid)` and `autovacuum_multixact_freeze_max_age` |

```sql
-- Prevention: alerting thresholds
-- WARN at age(datfrozenxid) > 1.0e9  (47% of the space)
-- PAGE at age(datfrozenxid) > 1.5e9  (70%)
ALTER SYSTEM SET autovacuum_freeze_max_age = 200000000;   -- keep the default; don't raise it
ALTER SYSTEM SET vacuum_failsafe_age = 1600000000;        -- PG14+
```

**Gotcha:** the most common path to a wraparound shutdown is a monitoring or "cleanup" script that terminates any backend running longer than N minutes. Anti-wraparound autovacuum on a 2 TB table legitimately runs for hours; killing it on a loop guarantees the age keeps climbing while every individual kill looks like correct hygiene. Exclude `backend_type = 'autovacuum worker'` from any such script.

---

## 9. Locks and Blocking Chains

```sql
SELECT a.pid, pg_blocking_pids(a.pid) AS blocked_by, a.state,
       a.wait_event_type || ':' || a.wait_event AS waiting,
       now()-a.xact_start AS xact_age,
       left(regexp_replace(a.query,'\s+',' ','g'),70) AS query
FROM pg_stat_activity a
WHERE cardinality(pg_blocking_pids(a.pid)) > 0
ORDER BY xact_age DESC;

-- The root blockers (block others, blocked by nobody)
SELECT b.pid, b.state, now()-b.xact_start AS xact_age, count(*) AS blocking_n,
       left(regexp_replace(b.query,'\s+',' ','g'),80) AS query
FROM pg_stat_activity a
CROSS JOIN LATERAL unnest(pg_blocking_pids(a.pid)) AS bl(pid)
JOIN pg_stat_activity b ON b.pid = bl.pid
WHERE cardinality(pg_blocking_pids(b.pid)) = 0
GROUP BY 1,2,3,5 ORDER BY blocking_n DESC;
```

| Pattern | Meaning |
|---|---|
| One old `active` session, N blocked behind an `ACCESS EXCLUSIVE` waiter | The classic DDL lock-queue outage → `lock-contention-and-zero-downtime-migrations.deep-dive.md` |
| One `idle in transaction` session blocking | → Section 10 |
| Mutual blocking, resolved automatically with a `deadlock detected` log line | Application lock-ordering bug |
| `wait_event = 'transactionid'` | Row-level contention: two transactions updating the same row |
| `wait_event = 'tuple'` | Many writers on one hot row |

```sql
ALTER SYSTEM SET log_lock_waits = on;         -- logs any wait > deadlock_timeout
ALTER SYSTEM SET deadlock_timeout = '1s';
```

**Gotcha:** `pg_cancel_backend()` is ineffective against a session in `idle in transaction` — there is no statement to cancel. Only `pg_terminate_backend()` works. Operators often cancel repeatedly, observe nothing, and wrongly conclude the blocker is a stuck internal process.

---

## 10. Idle-in-Transaction Sessions

```sql
SELECT pid, usename, application_name, client_addr,
       now()-xact_start   AS xact_age,
       now()-state_change AS idle_for,
       backend_xmin, age(backend_xmin) AS xmin_age,
       left(regexp_replace(query,'\s+',' ','g'),70) AS last_query
FROM pg_stat_activity
WHERE state IN ('idle in transaction','idle in transaction (aborted)')
ORDER BY xact_start;
```

**Three independent damages from one idle session:**

1. **Holds every lock** the transaction acquired — blocks DDL and conflicting DML indefinitely.
2. **Often pins the xmin horizon** — if it has written (has an XID) or holds a snapshot (Repeatable Read, open cursor), VACUUM cannot remove newer dead tuples *anywhere in the database*. A Read Committed session that only read usually pins nothing.
3. **Occupies a connection slot** — contributes to Section 1.

| Cause | Fix |
|---|---|
| App opens a transaction then does an HTTP call / waits on a queue | Move external calls outside the transaction |
| ORM autocommit disabled with no explicit commit on an error path | Audit the session/unit-of-work lifecycle |
| Interactive `psql` with a forgotten `BEGIN` | Human; `idle_in_transaction_session_timeout` catches it |
| BI tool (Metabase, Tableau) holding a REPEATABLE READ snapshot | Set the timeout on that role specifically |
| `(aborted)` variant | A statement errored and the app never issued `ROLLBACK` |

```sql
ALTER SYSTEM SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE analytics SET idle_in_transaction_session_timeout = '10s';
SELECT pg_reload_conf();
```

**Gotcha:** PgBouncer in transaction mode does **not** protect against this. A client that holds a transaction open holds the *server* connection for the whole duration — transaction pooling only multiplexes between transactions, so an application bug that leaves a transaction open defeats the pooler entirely and pins a server connection and, if it has written or holds a snapshot, the xmin horizon.

---

## 11. Autovacuum Not Keeping Up

```sql
-- Is autovacuum even on, and how many workers?
SELECT name, setting FROM pg_settings
WHERE name LIKE 'autovacuum%' ORDER BY name;

-- Currently running
SELECT p.pid, p.relid::regclass, p.phase, p.heap_blks_scanned, p.heap_blks_total,
       p.index_vacuum_count, now()-a.query_start AS running_for
FROM pg_stat_progress_vacuum p JOIN pg_stat_activity a USING (pid);

-- Tables overdue by their own thresholds
SELECT relname, n_dead_tup, n_live_tup,
       (current_setting('autovacuum_vacuum_threshold')::int
        + current_setting('autovacuum_vacuum_scale_factor')::float * n_live_tup)::bigint
         AS trigger_at,
       last_autovacuum
FROM pg_stat_user_tables
WHERE n_dead_tup > (current_setting('autovacuum_vacuum_threshold')::int
       + current_setting('autovacuum_vacuum_scale_factor')::float * n_live_tup)
ORDER BY n_dead_tup DESC;
```

| Cause | Signal | Fix |
|---|---|---|
| **Too few workers for the table count** | All 3 workers always busy; big tables starved | `autovacuum_max_workers = 6` (requires restart) |
| **Cost-limit throttling** | Vacuum takes hours on a table it should clear in minutes | `autovacuum_vacuum_cost_delay = 0` (per-table on fast storage) |
| **`maintenance_work_mem` too small** | `index_vacuum_count > 1` — multiple index passes | Raise to 1–2 GB |
| **Scale factor too lax** | A 500 M-row table only vacuums at 100 M dead tuples | Per-table `scale_factor = 0.01` |
| **xmin horizon held** | Vacuum completes and removes 0 tuples | → Section 10 |
| **Repeatedly cancelled** | `ERROR: canceling autovacuum task` in the log | Find the conflicting DDL or the kill script |
| **Insert-only table never vacuumed** | Pre-PG13, or `insert_scale_factor` unset | PG13+ `autovacuum_vacuum_insert_scale_factor` |

```sql
ALTER TABLE hot_table SET (
  autovacuum_vacuum_scale_factor  = 0.01,
  autovacuum_vacuum_threshold     = 1000,
  autovacuum_analyze_scale_factor = 0.005,
  autovacuum_vacuum_cost_delay    = 0
);
ALTER SYSTEM SET autovacuum_max_workers = 6;        -- restart required
ALTER SYSTEM SET autovacuum_vacuum_cost_limit = 2000;
ALTER SYSTEM SET maintenance_work_mem = '2GB';
```

**Gotcha:** `autovacuum_vacuum_cost_limit` is shared across **all** workers, not per worker. Raising `autovacuum_max_workers` from 3 to 6 without also raising the cost limit gives each worker half the budget, so six workers do exactly the total work three did — only slower per table. Always change both together.

---

## 12. OOM Kills of Backends

```bash
dmesg -T | grep -iE 'out of memory|killed process|oom_reaper'
# [Sat Jun 14 03:12:44 2026] Out of memory: Killed process 31904 (postgres)
#   total-vm:9812044kB, anon-rss:8412008kB, file-rss:0kB, shmem-rss:1204kB
journalctl -u postgresql@15-main --since '1 hour ago' | grep -i terminat
```

```
LOG:  server process (PID 31904) was terminated by signal 9: Killed
LOG:  terminating any other active server processes
LOG:  all server processes terminated; reinitializing
```

**This restarts the entire cluster** — the postmaster cannot trust shared memory after a backend is killed uncleanly.

| Cause | Check | Fix |
|---|---|---|
| **`work_mem` × concurrency** | Compute `work_mem × nodes × (1+workers) × connections` | Lower the global `work_mem`; raise per-role → `postgresql-performance-tuning.deep-dive.md` |
| **`maintenance_work_mem` × autovacuum workers** | `autovacuum_work_mem = -1` with a large `maintenance_work_mem` | Set `autovacuum_work_mem` explicitly |
| **`shared_buffers` + overcommit** | `shared_buffers` > 40% of RAM | Reduce it |
| **No swap and `vm.overcommit_memory = 0`** | Kernel optimistically overcommits, then OOMs | `vm.overcommit_memory = 2`, `vm.overcommit_ratio = 80` |
| **Container memory limit** | cgroup limit < host RAM; PostgreSQL sized for host RAM | Size everything against the cgroup limit |
| **A single pathological query** | One backend with multi-GB RSS | `SET work_mem` for that session; fix the query |

```bash
# Protect the postmaster from the OOM killer; let child backends be killable.
# In the systemd unit:
#   OOMScoreAdjust=-900
#   Environment=PG_OOM_ADJUST_FILE=/proc/self/oom_score_adj
#   Environment=PG_OOM_ADJUST_VALUE=0

sysctl -w vm.overcommit_memory=2
sysctl -w vm.overcommit_ratio=80
```

**Gotcha:** in Kubernetes, a container OOM kill shows as exit code 137 with *no* `dmesg` entry visible inside the pod and no PostgreSQL log line — the process simply vanishes. Check the cgroup's `memory.events` / the pod's `lastState.terminated.reason` rather than concluding PostgreSQL crashed on its own. See `../../06-kubernetes/deep-dives/kubernetes-troubleshooting.deep-dive.md`.

---

## 13. `CREATE INDEX CONCURRENTLY` Left an Invalid Index

```sql
SELECT i.indexrelid::regclass AS index_name,
       i.indrelid::regclass   AS table_name,
       i.indisvalid, i.indisready, i.indislive,
       pg_size_pretty(pg_relation_size(i.indexrelid)) AS size
FROM pg_index i WHERE NOT i.indisvalid OR NOT i.indisready;
```

```
      index_name       | table_name | indisvalid | indisready | indislive |  size
-----------------------+------------+------------+------------+-----------+--------
 idx_orders_created_at | orders     | f          | t          | t         | 4188 MB
 orders_pkey_ccnew     | orders     | f          | t          | t         | 2104 MB
```

**What it means:** the build failed, was cancelled, or hit a `statement_timeout`/deadlock. The index is:

- **Not used for queries** (invalid).
- **Still maintained on every INSERT/UPDATE/DELETE** — pure write overhead.
- **Still consuming disk**.
- Blocking a retry under the same name.

| Cause | Prevention |
|---|---|
| `statement_timeout` from a role or `postgresql.conf` default | `SET statement_timeout = 0` in the index-building session |
| Session disconnected / deploy job timed out | Run it with `nohup`/`screen` or a job runner, not an interactive shell |
| Deadlock with a concurrent transaction | Retry; CIC waits for all older transactions to finish |
| Unique violation discovered during the second pass | Fix the duplicate data first |
| `_ccnew` / `_ccold` suffix | A failed `REINDEX CONCURRENTLY` — the same cleanup applies |

```sql
-- Cleanup (mutating; confirm the name first)
DROP INDEX CONCURRENTLY idx_orders_created_at;

-- Retry correctly
SET statement_timeout = 0;
SET lock_timeout = '5s';
SET maintenance_work_mem = '4GB';
SET max_parallel_maintenance_workers = 4;
CREATE INDEX CONCURRENTLY idx_orders_created_at ON orders (created_at DESC);

-- Verify
SELECT indexrelid::regclass, indisvalid FROM pg_index
WHERE indexrelid = 'idx_orders_created_at'::regclass;
```

**Gotcha:** nothing in PostgreSQL ever cleans up an invalid index. It will sit there for years, silently taxing every write to the table and occupying gigabytes, and it does not appear in any "unused index" query based on `idx_scan` in a way that distinguishes it from a merely-unused valid index. Add `WHERE NOT indisvalid` to your standing monitoring.

---

## 14. Suspected Corruption

```
ERROR:  invalid page in block 41882 of relation base/16384/24601
WARNING: page verification failed, calculated checksum 41882 but expected 18204
PANIC:  could not read block 4188 in file "base/16384/24601": read only 0 of 8192 bytes
ERROR:  index "orders_pkey" contains unexpected zero page at block 1204
```

```sql
-- Are checksums even on? (You cannot detect what you do not check.)
SHOW data_checksums;
SELECT checksum_failures, checksum_last_failure, datname
FROM pg_stat_database WHERE checksum_failures > 0;
```

```bash
# Offline verification (cluster must be stopped)
pg_checksums --check -D /var/lib/postgresql/15/main --progress

# Logical verification while running
psql -c "CREATE EXTENSION IF NOT EXISTS amcheck;"
```

```sql
-- Index structural check (SHARE lock; safe on a live system)
SELECT bt_index_check(index => c.oid, heapallindexed => false)
FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
WHERE c.relkind = 'i' AND i.indisvalid AND c.relname = 'orders_pkey';

-- Stronger: verify every heap tuple has a matching index entry (slower, more locking)
SELECT bt_index_parent_check(index => 'orders_pkey'::regclass, heapallindexed => true);

-- Heap check (PG14+)
SELECT * FROM verify_heapam(relation => 'orders', on_error_stop => false) LIMIT 20;
```

| Scope | Response |
|---|---|
| **Index only** | `REINDEX INDEX CONCURRENTLY <idx>` — the data is intact; the index is derived |
| **Heap, single table** | Restore that table from backup, or extract readable rows: `SELECT ... WHERE ctid NOT IN (<bad blocks>)` |
| **Heap, widespread** | **Full PITR restore** → `pitr-and-backup-tooling.deep-dive.md` |
| **Checksum failures climbing** | Hardware. Check `smartctl`, ECC logs, the hypervisor/storage layer. Fail over to a standby and take the host out |

```sql
-- LAST RESORT, data-loss tool. Lets a SELECT skip corrupt pages instead of erroring.
-- Superuser only. Use to extract what is readable, then restore properly.
SET zero_damaged_pages = on;
SELECT * FROM orders;     -- corrupt pages are zeroed IN MEMORY and logged
SET zero_damaged_pages = off;
```

> **Gotcha:** clusters created before PG12 without `initdb --data-checksums` have checksums **off**, and `pg_checksums --enable` requires the cluster to be stopped for a full rewrite.
>
> - **Without checksums** — silent corruption propagates into every backup taken after it, undetected, until a query happens to touch the bad page.
> - **Timescale** — that can be months later, by which time every retained backup contains it.
> - **Rule** — verify `SHOW data_checksums` on every cluster you inherit.

---

## Worked Incident A: "The API Is Down" — Connection Exhaustion That Wasn't

**2026-07-02 09:14 Asia/Manila.** Order API returns 503 across all endpoints. On-call sees `FATAL: sorry, too many clients already` in application logs and prepares to raise `max_connections`.

### Query 1 and 2 of the standard five

```sql
SELECT count(*) AS total,
       count(*) FILTER (WHERE state='active') AS active,
       count(*) FILTER (WHERE state='idle') AS idle,
       count(*) FILTER (WHERE state='idle in transaction') AS idle_in_txn,
       count(*) FILTER (WHERE wait_event_type='Lock') AS lock_waiting,
       current_setting('max_connections')::int AS max_conn
FROM pg_stat_activity WHERE backend_type='client backend';
```

```
 total | active | idle | idle_in_txn | lock_waiting | max_conn
-------+--------+------+-------------+--------------+----------
   197 |    191 |    4 |           2 |          188 |      200
```

**188 of 197 connections are waiting on a lock.** This is not connection exhaustion; it is a lock pile-up that *presents* as connection exhaustion. Raising `max_connections` would have added 300 more sessions to the same queue and made the recovery slower.

### Find the root blocker

```sql
SELECT b.pid, b.state, now()-b.xact_start AS xact_age, count(*) AS blocking_n,
       left(regexp_replace(b.query,'\s+',' ','g'),90) AS query
FROM pg_stat_activity a
CROSS JOIN LATERAL unnest(pg_blocking_pids(a.pid)) AS bl(pid)
JOIN pg_stat_activity b ON b.pid = bl.pid
WHERE cardinality(pg_blocking_pids(b.pid)) = 0
GROUP BY 1,2,3,5 ORDER BY blocking_n DESC;
```

```
  pid  |        state        |    xact_age     | blocking_n |                 query
-------+---------------------+-----------------+------------+---------------------------------------
 14882 | idle in transaction | 00:19:44.118204 |        188 | UPDATE inventory SET reserved = reserv
```

```sql
SELECT pid, usename, application_name, client_addr,
       now()-state_change AS idle_for, backend_xid
FROM pg_stat_activity WHERE pid = 14882;
```

```
  pid  | usename | application_name |  client_addr  |    idle_for     | backend_xid
-------+---------+------------------+---------------+-----------------+--------------
 14882 | app_rw  | order-worker-11  | 10.42.3.118   | 00:19:41.882104 |   1882044117
```

**Diagnosis:** `order-worker-11` opened a transaction, issued an `UPDATE inventory`, then made a synchronous HTTP call to a payment provider that is currently timing out at 20 minutes. It holds `ROW EXCLUSIVE` on `inventory` plus row locks, and every other order worker blocks on the same rows.

```sql
-- Confirm with the application-side evidence
SELECT pid, wait_event_type, wait_event, count(*) OVER () AS total_waiters
FROM pg_stat_activity WHERE pg_blocking_pids(pid) @> ARRAY[14882] LIMIT 3;
--  pid  | wait_event_type |  wait_event   | total_waiters
-- 31004 | Lock            | transactionid |           188
```

### Resolution

```sql
-- 09:19 -- cancel does nothing on an idle-in-transaction session; terminate.
SELECT pg_cancel_backend(14882);     -- returns t, no effect
SELECT pg_terminate_backend(14882);  -- returns t
```

```
-- 09:19:08  lock_waiting: 188 -> 11
-- 09:19:12  lock_waiting: 0, API 200s resume
```

**Outage: 5 minutes 14 seconds.** The database was never resource-constrained — CPU was 6% throughout.

### Follow-ups

```sql
ALTER SYSTEM SET idle_in_transaction_session_timeout = '30s';
ALTER SYSTEM SET log_lock_waits = on;
SELECT pg_reload_conf();
```

```
Application change: the payment provider call moved OUTSIDE the database transaction.
  BEFORE: BEGIN; UPDATE inventory ...; call_payment_api(); COMMIT;
  AFTER:  BEGIN; UPDATE inventory ... ; COMMIT;
          call_payment_api();
          BEGIN; UPDATE orders SET payment_status ...; COMMIT;   (compensating on failure)
```

Alert added: `pg_stat_activity` count where `state = 'idle in transaction' AND now()-xact_start > 30s` — **page immediately**, because one such session can take the whole database down and the symptom it produces points at the wrong subsystem.

> **Key insight:** `FATAL: too many clients` is a symptom with at least five distinct root causes. Query 2 of the standard five (the state breakdown) distinguishes them in one second, and is the difference between a 5-minute incident and an hour spent resizing a connection pool that was never the problem.

---

## Worked Incident B: Disk at 96% on the Primary at 02:40

**2026-09-19 02:38 Asia/Manila.** Pager: `postgres_disk_usage_percent > 95` on `db-primary-1`. Database still serving traffic.

### Standard query 3

```bash
df -h /var/lib/postgresql
# Filesystem      Size  Used Avail Use% Mounted on
# /dev/nvme1n1    2.0T  1.9T   78G  96% /var/lib/postgresql

du -sh /var/lib/postgresql/15/main/* | sort -h | tail -4
# 1.2T    /var/lib/postgresql/15/main/base
# 684G    /var/lib/postgresql/15/main/pg_wal        <-- normally ~35 GB
```

```sql
SELECT pg_size_pretty(sum(size)) AS pg_wal, count(*) AS segments FROM pg_ls_waldir();
--  pg_wal | segments
-- --------+----------
--  684 GB |    43776

SHOW max_wal_size;   -- 32GB   <-- 21x over budget
```

`pg_wal` is 21× `max_wal_size`. Something is preventing recycling. Two candidates (Section 6).

### Distinguish the two causes

```sql
SELECT archived_count, failed_count, last_archived_wal, last_archived_time,
       last_failed_wal, now()-last_archived_time AS since_archive
FROM pg_stat_archiver;
```

```
 archived_count | failed_count |    last_archived_wal     | last_archived_time  | last_failed_wal | since_archive
----------------+--------------+--------------------------+---------------------+-----------------+---------------
       14882041 |            0 | 0000000100000A4200000071 | 2026-09-19 02:38:12 |                 | 00:00:31
```

**Archiving is healthy** — `failed_count = 0`, last success 31 seconds ago. RULED OUT.

```sql
SELECT slot_name, slot_type, plugin, active, active_pid, wal_status,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained,
       pg_size_pretty(safe_wal_size) AS headroom
FROM pg_replication_slots;
```

```
    slot_name    | slot_type | plugin   | active | active_pid | wal_status | retained | headroom
-----------------+-----------+----------+--------+------------+------------+----------+----------
 standby_a       | physical  |          | t      |      11204 | reserved   | 142 MB   | 31 GB
 standby_b       | physical  |          | t      |      11208 | reserved   | 188 MB   | 31 GB
 debezium_orders | logical   | pgoutput | f      |            | extended   | 681 GB   |
```

**CONFIRMED.** An inactive logical slot, `debezium_orders`, retaining 681 GB.

```sql
SELECT slot_name, xmin, catalog_xmin,
       age(catalog_xmin) AS catalog_xmin_age,
       confirmed_flush_lsn, pg_current_wal_lsn()
FROM pg_replication_slots WHERE slot_name = 'debezium_orders';
--     slot_name    | xmin | catalog_xmin | catalog_xmin_age | confirmed_flush_lsn | pg_current_wal_lsn
--  debezium_orders |      |    891204118 |        214882041 | A41/88104200        | A42/71C04880
```

`catalog_xmin` is 215 M transactions old — so this slot is also blocking catalog VACUUM, a second, silent problem.

### Establish the history

```bash
grep -i 'debezium' /var/log/postgresql/postgresql-15-main.log* | tail -3
# 2026-09-05 11:42:08 LOG: terminating walsender process due to replication timeout
# 2026-09-05 11:42:08 LOG: could not receive data from client: Connection reset by peer
```

```bash
kubectl --context prod-apac -n cdc get deploy debezium-orders
# NAME              READY   UP-TO-DATE   AVAILABLE   AGE
# debezium-orders   0/0     0            0           412d
```

The Debezium connector was **scaled to zero on 2026-09-05** during a CDC platform migration. The slot was never dropped. 14 days × ~48 GB/day of WAL = 681 GB.

### Decision and action

| Option | Effect | Chosen |
|---|---|---|
| Drop the slot | Frees 681 GB immediately; the CDC consumer would need a fresh snapshot if ever revived | **Yes** — confirmed with the data team that the connector is decommissioned |
| Set `max_slot_wal_keep_size` | Invalidates the slot at the next WAL write; same outcome, slower | Also, as prevention |
| Extend the volume | Buys hours, does not fix it | No |

```sql
-- 02:51 -- confirmed decommissioned with the data platform owner before running.
SELECT pg_drop_replication_slot('debezium_orders');
```

```bash
# 02:51:40 -- WAL recycling resumes on the next checkpoint
psql -c "CHECKPOINT;"
```

```
02:52  pg_wal: 684 GB
02:56  pg_wal:  412 GB
03:04  pg_wal:   88 GB
03:11  pg_wal:   33 GB   <- back to max_wal_size budget
df -h: 1.2T used, 62% -- 651 GB reclaimed
```

### The second, hidden problem

```sql
-- Catalog bloat accrued over 14 days of blocked catalog VACUUM
SELECT c.oid::regclass, age(c.relfrozenxid) AS xid_age,
       pg_size_pretty(pg_total_relation_size(c.oid)) AS size
FROM pg_class c WHERE c.oid::regclass::text LIKE 'pg_catalog.%'
ORDER BY pg_total_relation_size(c.oid) DESC LIMIT 5;
-- pg_catalog.pg_attribute | 214882041 | 8841 MB    <- normally ~40 MB
```

```sql
VACUUM (VERBOSE, ANALYZE) pg_catalog.pg_attribute;
VACUUM (VERBOSE, ANALYZE) pg_catalog.pg_class;
VACUUM (VERBOSE, ANALYZE) pg_catalog.pg_depend;
```

### Prevention

```sql
-- 1. Hard safety valve: the primary will invalidate a slot rather than die.
ALTER SYSTEM SET max_slot_wal_keep_size = '96GB';
SELECT pg_reload_conf();
```

```sql
-- 2. Alert: any slot inactive for more than 1 hour, or retaining more than 32 GB.
SELECT slot_name, slot_type, active, wal_status,
       pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn) AS retained_bytes
FROM pg_replication_slots
WHERE NOT active
   OR pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn) > 32::bigint*1024*1024*1024;
```

```
3. Process change: decommissioning a CDC/replication consumer now REQUIRES
   pg_drop_replication_slot() as an explicit, checklist-gated step. Scaling the
   consumer to zero is not decommissioning it.
```

| Metric | Value |
|---|---|
| Time to root cause | **7 minutes** (standard query 3 pointed directly at it) |
| Time to resolution | 13 minutes from page |
| Disk reclaimed | 651 GB |
| Time from slot abandonment to incident | **14 days** of silent accumulation |
| Time to a full outage had it not paged | ~1.6 days at 48 GB/day |

> **Key insight:** the two causes of runaway `pg_wal` — a failed `archive_command` and an abandoned replication slot — look identical in `df` and are distinguished by two queries that take one second. `pg_stat_archiver.failed_count = 0` rules out one of them definitively, which is why that query belongs in the standard first five rather than being reached for only when WAL is suspected.

**Gotcha:** the real failure here was organisational, not technical. `max_slot_wal_keep_size` had been available since PG13 and was simply never set, because nothing forces you to set it and the default (unlimited) only hurts you once. Audit every PostgreSQL 13+ cluster for this parameter; an unset value is a latent primary outage with a timer whose length you do not control.

---

## Cross-References

- `mvcc-and-vacuum-internals.deep-dive.md` — bloat, the xmin horizon, XID wraparound in full.
- `wal-checkpoints-and-durability.deep-dive.md` — checkpoint I/O, WAL archiving mechanics.
- `postgresql-replication-and-failover.deep-dive.md` — replication lag, slots, failover.
- `lock-contention-and-zero-downtime-migrations.deep-dive.md` — the lock queue and safe DDL.
- `postgresql-performance-tuning.deep-dive.md` — memory budgets, planner costs, `pg_stat_statements`.
- `pitr-and-backup-tooling.deep-dive.md` — recovery when the answer is "restore".
- `../../06-kubernetes/deep-dives/kubernetes-troubleshooting.deep-dive.md` — the layered triage format this file follows; container OOM diagnosis.
- `../../12-databases-storage/deep-dives/connection-pooling-internals.deep-dive.md` — pool sizing behind Section 1.
