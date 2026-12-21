# Deep Dive: PostgreSQL Performance Tuning

Memory sizing with the reasoning behind each number, planner cost parameters, parallel query and JIT, and `pg_stat_statements`-driven methodology.

This file is about **configuration and workload analysis**. Reading individual plans is covered in `../../12-databases-storage/deep-dives/query-optimization-and-explain-plans.deep-dive.md`.

> **Key insight:** almost no production PostgreSQL problem is solved by a bigger number in `postgresql.conf`. Tuning's real value is finding the *one* parameter that is catastrophically wrong (usually `work_mem`, `max_wal_size`, or `random_page_cost`), fixing it, and then moving to query and schema work.

---

## Memory Architecture

```
+---------------------------------------------------------------+
|  HOST RAM (e.g. 64 GB)                                        |
|                                                               |
|  +---------------------------------------------------------+  |
|  | OS page cache  (~40 GB)  <- effective_cache_size tells   |  |
|  |                             the planner this exists      |  |
|  +---------------------------------------------------------+  |
|                                                               |
|  +----------------------------+  SHARED (allocated at start) |
|  | shared_buffers     16 GB   |                              |
|  | wal_buffers        64 MB   |                              |
|  | CLOG/SLRU caches   ~ 10 MB |                              |
|  +----------------------------+                              |
|                                                               |
|  +----------------------------+  PER-BACKEND (allocated on   |
|  | work_mem          x N ops  |  demand, per operation!)     |
|  | maintenance_work_mem x M   |                              |
|  | temp_buffers       8 MB    |                              |
|  | catalog/plan caches ~5 MB  |                              |
|  +----------------------------+                              |
+---------------------------------------------------------------+
```

| Parameter | Scope | Allocated when | Default |
|---|---|---|---|
| `shared_buffers` | Cluster-wide | At startup, fixed | 128 MB |
| `work_mem` | **Per sort/hash/CTE node, per backend** | On demand | 4 MB |
| `maintenance_work_mem` | Per maintenance operation | On demand | 64 MB |
| `autovacuum_work_mem` | Per autovacuum worker | On demand | `-1` (= `maintenance_work_mem`) |
| `temp_buffers` | Per backend, for temp tables | On demand, never freed until disconnect | 8 MB |
| `effective_cache_size` | **Planner hint only — allocates nothing** | Never | 4 GB |
| `wal_buffers` | Cluster-wide | At startup | `-1` (1/32 of `shared_buffers`, max 16 MB) |

---

## `shared_buffers`

PostgreSQL's own buffer cache, managed by a clock-sweep replacement algorithm with usage counts.

**The standard starting point: 25% of RAM.** The reasoning, and why "more is always better" is false:

| Factor | Effect of raising `shared_buffers` |
|---|---|
| **Double buffering** | Pages live in *both* `shared_buffers` and the OS page cache. Memory given to one is taken from the other, and at high values you cache the same page twice |
| **Checkpoint cost** | A checkpoint must write out every dirty buffer. A 48 GB buffer pool at 40% dirty is 19 GB of writes per checkpoint |
| **Clock-sweep cost** | Finding a victim buffer requires sweeping; a very large pool with poor locality increases sweep length |
| **`BufferMapping` lock contention** | The partitioned hash table mapping relation/block → buffer has `NUM_BUFFER_PARTITIONS = 128` fixed partitions; very high concurrency on a huge pool can contend |
| **Fork/backend startup** | Larger shared memory makes process startup marginally more expensive; matters with no pooler |

| Workload | Suggested `shared_buffers` |
|---|---|
| General OLTP, 64 GB RAM | **16 GB** (25%) |
| Working set smaller than RAM, write-heavy | 25%, but tune checkpoints first |
| Working set much larger than RAM (analytics on TB tables) | 15–20% — the OS cache with readahead serves sequential scans better |
| Dedicated host, read-mostly, working set fits in 40% of RAM | Up to **40%** can help; measure, don't assume |
| Anything > 50% of RAM | **Essentially never correct** |
| Containers / Kubernetes | 25% of the **cgroup memory limit**, not host RAM |

```sql
CREATE EXTENSION IF NOT EXISTS pg_buffercache;

-- What is actually in the buffer pool, by relation
SELECT c.relname,
       count(*) AS buffers,
       pg_size_pretty(count(*) * 8192::bigint) AS cached,
       pg_size_pretty(pg_relation_size(c.oid)) AS total,
       round(100.0 * count(*) * 8192 / NULLIF(pg_relation_size(c.oid),0), 1) AS pct_cached
FROM pg_buffercache b
JOIN pg_class c ON b.relfilenode = pg_relation_filenode(c.oid)
WHERE b.reldatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
GROUP BY c.oid, c.relname ORDER BY buffers DESC LIMIT 15;

-- Cache hit ratio (the headline number; > 99% is the target for OLTP)
SELECT datname,
       round(100.0*blks_hit/NULLIF(blks_hit+blks_read,0), 2) AS cache_hit_pct,
       blks_hit, blks_read
FROM pg_stat_database WHERE datname = current_database();
```

**HugePages** — with a large `shared_buffers`, 4 KB pages mean an enormous page table. 16 GB of `shared_buffers` across 300 backends can consume several GB in page tables alone.

```bash
# 1. Ask PostgreSQL how many huge pages it needs (PG15+ prints and exits).
postgres -D /var/lib/postgresql/17/main -C shared_memory_size_in_huge_pages
# 8248

# 2. Reserve them (2 MB pages), persist in /etc/sysctl.d/.
sysctl -w vm.nr_hugepages=8300

# 3. Disable transparent huge pages -- THP causes latency spikes under compaction.
echo never > /sys/kernel/mm/transparent_hugepage/enabled
echo never > /sys/kernel/mm/transparent_hugepage/defrag
```

```ini
huge_pages = try     # 'on' refuses to start without them; 'try' falls back silently
```

| Setting | Behaviour |
|---|---|
| `huge_pages = off` | Never use them |
| `huge_pages = try` (default) | Use if available, fall back to 4 KB pages silently |
| `huge_pages = on` | **Refuse to start** if unavailable — correct for a tuned production host, because `try` hides a misconfiguration |

**Gotcha:** `huge_pages = try` plus a host that lost its hugepage reservation (a reboot without the sysctl persisted) starts PostgreSQL successfully with no hugepages and a 10–20% throughput regression nobody notices. Use `on` and let the start fail loudly.

---

## `work_mem`: The Multiplication Hazard

`work_mem` is **not** a per-connection limit. It is the budget for **each sort, hash join, hash aggregate, bitmap heap scan, CTE materialization, and window function node** in a plan — independently, and separately for each parallel worker.

```
Worst-case memory for ONE query:
  work_mem  x  (number of memory-consuming plan nodes)
            x  (1 + max_parallel_workers_per_gather)

Worst case for the SERVER:
  that figure  x  concurrent connections executing such queries
```

### Worked OOM calculation

A reporting query with 4 hash joins, 2 sorts, and 1 hash aggregate = **7 memory nodes**. Parallelism is on with `max_parallel_workers_per_gather = 4`.

| Setting | Per-query worst case | At 40 concurrent reports | Host RAM 64 GB |
|---|---|---|---|
| `work_mem = 4MB` (default) | 7 × 4 MB × 5 = **140 MB** | 5.6 GB | Fine |
| `work_mem = 64MB` | 7 × 64 MB × 5 = **2.24 GB** | **89.6 GB** | **OOM** |
| `work_mem = 256MB` | 7 × 256 MB × 5 = **8.96 GB** | 358 GB | Catastrophic |

```
Available for per-backend memory:
   64 GB RAM
 - 16 GB shared_buffers
 -  4 GB OS + filesystem metadata + monitoring agents
 -  2 GB maintenance_work_mem x 3 autovacuum workers (at 512MB each) + headroom
 = 42 GB usable

Target: never exceed 50% of that under peak concurrency  -> 21 GB budget

  21 GB / 40 concurrent queries / 7 nodes / 5 (leader + 4 workers)
    = 15.3 MB  ->  set work_mem = 16MB as the global default
```

**Then raise it where it actually matters, not globally:**

```sql
-- Per-role: reporting needs more, the OLTP app does not.
ALTER ROLE reporting SET work_mem = '256MB';
ALTER ROLE reporting SET max_parallel_workers_per_gather = 2;  -- cap the multiplier
ALTER ROLE app_rw   SET work_mem = '8MB';

-- Per-session, for one known-heavy job:
SET LOCAL work_mem = '1GB';

-- PG13+: not a backstop, never cancels a query; lets hashes use more before spilling.
ALTER SYSTEM SET hash_mem_multiplier = 2.0;   -- hash nodes get work_mem * this
```

### Finding queries that need more `work_mem`

```sql
-- Disk spills: the direct signal.
SELECT datname, temp_files, pg_size_pretty(temp_bytes) AS temp_written
FROM pg_stat_database WHERE datname = current_database();

-- Per-query, from pg_stat_statements (PG13+ has the temp_blk columns)
SELECT substr(query, 1, 70) AS query, calls,
       round(mean_exec_time::numeric, 1) AS mean_ms,
       temp_blks_written,
       pg_size_pretty(temp_blks_written * 8192::bigint) AS temp_written
FROM pg_stat_statements
WHERE temp_blks_written > 0
ORDER BY temp_blks_written DESC LIMIT 10;
```

```sql
-- Log every spill so you can size work_mem from evidence.
ALTER SYSTEM SET log_temp_files = 0;   -- 0 = log all temp files, any size
```

```
LOG:  temporary file: path "base/pgsql_tmp/pgsql_tmp31904.0", size 418316288
STATEMENT:  SELECT merchant_id, date_trunc('day', created_at), sum(amount) ...
```

**Reading a plan for the actual requirement:**

```sql
EXPLAIN (ANALYZE, BUFFERS) SELECT ... ;
```

```
Sort  (actual time=2841.2..3102.8 rows=4100221 loops=1)
  Sort Key: created_at
  Sort Method: external merge  Disk: 412880kB      <-- spilled; needs ~403 MB + overhead
  ->  Hash Join (actual time=...)
        Hash Cond: (o.customer_id = c.id)
        Buckets: 65536  Batches: 16  Memory Usage: 4097kB   <-- Batches > 1 == spilled
```

| Plan text | Meaning |
|---|---|
| `Sort Method: quicksort  Memory: 1842kB` | Fit in memory. Good |
| `Sort Method: external merge  Disk: 412880kB` | Spilled. Needs roughly that much `work_mem` |
| `Batches: 1` | Hash fit in memory |
| `Batches: 16` | Hash spilled into 16 batches |
| `Heap Blocks: exact=... lossy=...` | A **lossy** bitmap means the bitmap exceeded `work_mem` and degraded to page granularity |

**Gotcha:** raising `work_mem` to eliminate a spill is not automatically a win. Spilling a 400 MB sort to a local NVMe costs ~0.3 s; allocating 400 MB × 5 parallel workers × 40 concurrent sessions costs the server. Spilling is a *graceful degradation*, and the right response is often to fix the query (add an index so no sort is needed) rather than to buy the sort more memory.

---

## `maintenance_work_mem`

Used by `VACUUM` (dead-TID storage), `CREATE INDEX`, `REINDEX`, `ALTER TABLE ... ADD FOREIGN KEY` validation, and `CLUSTER`.

| Consideration | Guidance |
|---|---|
| Baseline | **1 GB** on any server with ≥ 32 GB RAM |
| VACUUM impact | Too small → the dead-TID list fills mid-scan → the heap scan restarts after an index pass → **multiple full index scans per vacuum**. This is the single most common cause of "autovacuum never finishes" |
| Index builds | `CREATE INDEX` sort speed scales with it directly; a one-off `SET maintenance_work_mem = '8GB'` before a large index build is standard |
| Autovacuum multiplication | `autovacuum_work_mem` defaults to `-1`, meaning each of `autovacuum_max_workers` (default 3) workers can use the full `maintenance_work_mem`. **Budget 3 × 1 GB = 3 GB**, or set `autovacuum_work_mem` separately |
| PG17+ | The new TID store holds vastly more dead tuples per byte, substantially reducing multi-pass vacuums at the same setting |

```sql
ALTER SYSTEM SET maintenance_work_mem = '2GB';
ALTER SYSTEM SET autovacuum_work_mem = '1GB';      -- cap per autovacuum worker
ALTER SYSTEM SET max_parallel_maintenance_workers = 4;   -- parallel CREATE INDEX (PG11+)

-- For a one-off build:
SET maintenance_work_mem = '8GB';
SET max_parallel_maintenance_workers = 8;
CREATE INDEX CONCURRENTLY idx_big ON huge_table (col);
```

**Gotcha:** `max_parallel_maintenance_workers` does **not** apply to `CREATE INDEX CONCURRENTLY` before PG 11 and still does not apply to the GIN/GiST build paths. A "parallel index build" setting that appears to do nothing is usually hitting one of these exclusions.

---

## `effective_cache_size`: A Hint, Not an Allocation

This parameter allocates **zero bytes**. It tells the planner how much total memory (shared buffers + OS page cache) is plausibly available for caching, which feeds directly into the index-scan cost model.

| Value | Planner behaviour |
|---|---|
| Too low (default 4 GB on a 64 GB host) | Assumes index pages will be re-read from disk → overestimates index scan cost → **prefers sequential scans** |
| Correct (~75% of RAM) | Assumes repeated index access is mostly cached → realistic nested-loop and index-scan costs |
| Too high | Mildly over-favours index scans; far less damaging than too low |

```sql
ALTER SYSTEM SET effective_cache_size = '48GB';   -- 75% of 64 GB
```

**Gotcha:** `effective_cache_size` is the most commonly-untouched important parameter, because it allocates nothing and therefore never shows up in memory audits. A 512 GB machine still running the 4 GB default produces systematically seq-scan-biased plans that look like a "missing index" problem. Set it on every server, first.

---

## Planner Cost Parameters

| Parameter | Default | Meaning | Set to |
|---|---|---|---|
| `seq_page_cost` | 1.0 | Cost of a sequential page fetch (the unit) | Leave at 1.0 |
| `random_page_cost` | **4.0** | Cost of a random page fetch, relative to sequential | **1.1** on NVMe/SSD, **1.1–2.0** on good cloud block storage, 4.0 on spinning disks |
| `cpu_tuple_cost` | 0.01 | Per-row processing | Leave |
| `cpu_index_tuple_cost` | 0.005 | Per-index-entry processing | Leave |
| `cpu_operator_cost` | 0.0025 | Per-operator/function call | Leave |
| `effective_io_concurrency` | **1** (0 before PG13 on some platforms) | Concurrent prefetch requests for bitmap heap scans | **200** for NVMe, **100–200** for cloud SSD, 2–8 for a RAID of spinning disks |
| `maintenance_io_concurrency` | 10 | Same, for vacuum/analyze prefetch | 100–200 on SSD |
| `jit_above_cost` | 100000 | Plan cost at which JIT is considered | See JIT section |
| `parallel_setup_cost` | 1000 | Fixed cost of launching parallel workers | Raise to discourage parallelism on short queries |
| `parallel_tuple_cost` | 0.1 | Cost of transferring a row from worker to leader | Leave |

> **Key insight:** `random_page_cost = 4.0` encodes the ~40× seek penalty of a 7200 RPM disk. On NVMe the real ratio is close to 1.0, and on cloud SSD roughly 1.1–1.3. Leaving the default on SSD systematically inflates index-scan cost by ~4×, which is why "the planner ignores my index" is so often a `random_page_cost` problem and not a statistics problem.

```sql
ALTER SYSTEM SET random_page_cost = 1.1;
ALTER SYSTEM SET effective_io_concurrency = 200;
ALTER SYSTEM SET maintenance_io_concurrency = 200;
SELECT pg_reload_conf();

-- Per-tablespace override if you have mixed storage:
ALTER TABLESPACE archive_hdd SET (random_page_cost = 4.0, seq_page_cost = 1.0);
```

**Gotcha:** changing `random_page_cost` changes plans across the *entire* workload simultaneously. Doing it on a Friday afternoon with no plan-regression check is how a tuning change becomes an incident. Capture `pg_stat_statements` before and after, and compare `mean_exec_time` for the top 50 queries by `total_exec_time`.

---

## Parallel Query

```
      Gather  (leader collects)
        |
   +----+----+----+----+
   |    |    |    |    |
  W1   W2   W3   W4   leader also participates
   \    |    |    /
    Parallel Seq Scan on big_table
    (each worker reads a disjoint block range)
```

| Parameter | Default | Role |
|---|---|---|
| `max_worker_processes` | 8 | Cluster-wide cap on all background workers (incl. logical replication, extensions) |
| `max_parallel_workers` | 8 | Cap on workers used for parallel query, drawn from the above |
| `max_parallel_workers_per_gather` | **2** | Workers per Gather node in a single query |
| `max_parallel_maintenance_workers` | 2 | For `CREATE INDEX`, `VACUUM` (PG13+) |
| `min_parallel_table_scan_size` | 8 MB | Table must be at least this big to be considered |
| `min_parallel_index_scan_size` | 512 kB | Index equivalent |
| `parallel_leader_participation` | on | Leader also scans; turn off if the leader is a bottleneck in collecting |

```sql
-- Per-table override: force more parallelism on a known-large fact table.
ALTER TABLE fact_events SET (parallel_workers = 8);
```

| Parallelism **helps** | Parallelism **hurts** |
|---|---|
| Large sequential scans (> 1 GB) with selective filters | Short OLTP queries — worker startup is ~1–5 ms of pure overhead |
| Hash joins and hash aggregates over large inputs | High-concurrency workloads: 50 clients × 4 workers = 200 processes competing for the same CPUs |
| `CREATE INDEX` on large tables | Queries bound by random I/O rather than CPU |
| Analytics / reporting with few concurrent users | Anything where `work_mem` is already the constraint — each worker gets its own `work_mem` |

```sql
-- Diagnose: workers requested vs launched
EXPLAIN (ANALYZE) SELECT count(*) FROM fact_events WHERE amount > 1000;
-- Gather  (actual rows=1 loops=1)
--   Workers Planned: 4
--   Workers Launched: 1       <-- starved: max_parallel_workers exhausted cluster-wide
```

**Gotcha:** `Workers Planned: 4 / Workers Launched: 0` means the planner costed the query assuming 5× the throughput and got 1×. The resulting runtime can be *worse* than the non-parallel plan the planner rejected. Under concurrency this is common — monitor the gap, and consider lowering `max_parallel_workers_per_gather` rather than raising `max_parallel_workers` (which just moves the contention to CPU).

---

## JIT Compilation

Since PG11, PostgreSQL can LLVM-compile expression evaluation and tuple deforming for expensive plans.

| Parameter | Default | Meaning |
|---|---|---|
| `jit` | `on` (PG12+) | Master switch |
| `jit_above_cost` | 100000 | Plan cost above which JIT is used at all |
| `jit_inline_above_cost` | 500000 | Cost above which functions are inlined |
| `jit_optimize_above_cost` | 500000 | Cost above which LLVM optimization passes run |

**The problem:** JIT is triggered by *estimated cost*, and compilation takes 5–200 ms. If the estimate is wrong — the usual case — a query that executes in 8 ms spends 120 ms compiling.

```
EXPLAIN (ANALYZE) ...
 Planning Time: 0.412 ms
 JIT:
   Functions: 68
   Options: Inlining true, Optimization true, Expressions true, Deforming true
   Timing: Generation 4.112 ms, Inlining 22.881 ms, Optimization 184.002 ms,
           Emission 91.440 ms, Total 302.435 ms        <-- 302 ms of JIT
 Execution Time: 318.771 ms                            <-- 16 ms of actual work
```

| Workload | Recommendation |
|---|---|
| Short OLTP (< 100 ms queries) | **`jit = off`.** Nearly always a net loss |
| Mixed OLTP + occasional reports | `jit = on` with `jit_above_cost = 500000` and `jit_optimize_above_cost = 5000000` |
| Pure analytics, queries running minutes | `jit = on` with defaults; JIT earns its cost |
| Partitioned tables with many partitions | Watch carefully — partition counts inflate plan cost, triggering JIT on cheap queries |

```sql
ALTER ROLE app_rw SET jit = off;                     -- surgical: OLTP role only
ALTER SYSTEM SET jit_above_cost = 500000;            -- or raise the bar globally
```

**Gotcha:** JIT overhead does not appear in `pg_stat_statements.mean_exec_time` as a separate component — it is folded into execution time. A workload that regressed after a PG11+ upgrade, with no plan changes and no data growth, is very often JIT. Check with `EXPLAIN (ANALYZE)` on a representative query, or set `jit = off` for one session and compare.

---

## `pg_stat_statements` Methodology

```sql
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
```

```ini
shared_preload_libraries = 'pg_stat_statements'   # requires restart
pg_stat_statements.max = 10000
pg_stat_statements.track = top          # 'all' also tracks statements inside functions
pg_stat_statements.track_utility = off
compute_query_id = on                   # PG14+, links to pg_stat_activity.query_id
```

> **Key insight:** sort by `total_exec_time`, not `mean_exec_time`. A 4 ms query executed 80 million times per day consumes far more of the database than a 90-second report run twice. The slowest single query is almost never the one worth fixing first.

```sql
-- THE query. Run this first on any tuning engagement.
SELECT
  round(total_exec_time::numeric/1000, 1)                AS total_sec,
  round(100 * total_exec_time / sum(total_exec_time) OVER (), 1) AS pct_total,
  calls,
  round(mean_exec_time::numeric, 2)                      AS mean_ms,
  round(stddev_exec_time::numeric, 2)                    AS stddev_ms,
  rows,
  round(100.0 * shared_blks_hit
        / NULLIF(shared_blks_hit + shared_blks_read, 0), 1) AS hit_pct,
  substr(regexp_replace(query, '\s+', ' ', 'g'), 1, 90)  AS query
FROM pg_stat_statements
WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
ORDER BY total_exec_time DESC
LIMIT 20;
```

Other angles on the same data:

| Goal | Order by |
|---|---|
| Biggest total consumer | `total_exec_time DESC` |
| Worst I/O offender | `shared_blks_read DESC` |
| Most inconsistent (plan instability, parameter sensitivity) | `stddev_exec_time DESC` |
| Chattiest (N+1 query patterns) | `calls DESC` |
| Memory pressure | `temp_blks_written DESC` |
| Worst WAL generator (PG13+) | `wal_bytes DESC` |

```sql
-- Workflow, in order:
SELECT pg_stat_statements_reset();            -- 1. baseline at a known moment
-- ... let a representative workload run for 1-24 hours ...
-- 2. run the ranking query above
-- 3. for the top entry, get a real plan:
EXPLAIN (ANALYZE, BUFFERS, SETTINGS, WAL) <the query with realistic parameters>;
-- 4. change ONE thing
-- 5. SELECT pg_stat_statements_reset(); and compare the same window
```

**Gotcha:** `pg_stat_statements` normalizes constants, so `WHERE status = 'A'` and `WHERE status = 'B'` share one entry with one averaged `mean_exec_time` — even if one is a 0.1 ms index lookup and the other a 40 s seq scan. A high `stddev_exec_time` relative to `mean_exec_time` is the signal that an entry hides two very different behaviours, and averaging it is actively misleading.

---

## Worked Example: Tuning an Order-Management Workload

**Environment:** PostgreSQL 15, 64 GB RAM, 16 vCPU, NVMe (gp3, 16000 IOPS). ~900 GB database. Mixed workload: 92% OLTP (order placement, status lookups), 8% reporting. PgBouncer transaction mode, `default_pool_size = 60`.

**Complaint:** "Everything is slow since we grew. p99 on the order-placement API is 840 ms, target is 100 ms."

### Step 1 — baseline the configuration

```sql
SELECT name, setting, unit, source FROM pg_settings
WHERE name IN ('shared_buffers','work_mem','maintenance_work_mem','effective_cache_size',
               'random_page_cost','effective_io_concurrency','max_parallel_workers_per_gather',
               'jit','max_wal_size','huge_pages')
ORDER BY name;
```

```
             name              | setting | unit |       source
-------------------------------+---------+------+--------------------
 effective_cache_size          | 524288  | 8kB  | default      <- 4 GB on a 64 GB host
 effective_io_concurrency      | 1       |      | default
 huge_pages                    | try     |      | default
 jit                           | on      |      | default
 maintenance_work_mem          | 65536   | kB   | default      <- 64 MB
 max_parallel_workers_per_gath | 2       |      | default
 max_wal_size                  | 1024    | MB   | default
 random_page_cost              | 4       |      | default      <- NVMe!
 shared_buffers                | 1048576 | 8kB  | configuration file  <- 8 GB
 work_mem                      | 4096    | kB   | default
```

**Essentially an untuned server.** Four parameters are wrong for this hardware.

### Step 2 — find where the time actually goes

```sql
SELECT pg_stat_statements_reset();
-- 4 hours of production traffic later:
```

```sql
SELECT round(total_exec_time::numeric/1000,1) AS total_sec,
       round(100*total_exec_time/sum(total_exec_time) OVER (),1) AS pct,
       calls, round(mean_exec_time::numeric,2) AS mean_ms,
       round(stddev_exec_time::numeric,2) AS sd_ms,
       shared_blks_read, temp_blks_written,
       substr(regexp_replace(query,'\s+',' ','g'),1,60) AS query
FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 6;
```

```
 total_sec |  pct | calls    | mean_ms | sd_ms  | shared_blks_read | temp_blks_written |                query
-----------+------+----------+---------+--------+------------------+-------------------+---------------------------------
   18442.3 | 61.4 | 12408812 |    1.49 |  14.88 |        882014117 |                 0 | SELECT o.*, c.name FROM orders o
    4112.8 | 13.7 |   388012 |   10.60 |   2.11 |         41208841 |                 0 | INSERT INTO orders (...) VALUES
    3884.1 | 12.9 |      412 | 9427.42 |8841.02 |         18820041 |          41288014 | SELECT merchant_id, date_trunc('
    1204.4 |  4.0 |  8841204 |    0.14 |   0.08 |            41882 |                 0 | SELECT 1
     882.6 |  2.9 |   412008 |    2.14 |   1.02 |          8820041 |                 0 | UPDATE orders SET status = $1 WH
     641.2 |  2.1 |      204 | 3141.88 |  41.22 |          4120084 |                 0 | SELECT count(*) FROM order_items
```

Three things stand out:

- **Entry 1 is 61% of all database time** at only 1.49 ms mean — but `sd_ms = 14.88` is 10× the mean, meaning it is bimodal. And `shared_blks_read = 882 M` is enormous for a query this cheap.
- **Entry 3** writes 41 M temp blocks (≈ 320 GB over 4 hours) — a classic `work_mem` spill.
- **Entry 4 (`SELECT 1`)** is 8.8 M calls — a connection-pool health check, harmless but noisy.

### Step 3 — plan the dominant query

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT o.*, c.name FROM orders o JOIN customers c ON c.id = o.customer_id
WHERE o.merchant_id = 4812 AND o.status = 'pending'
ORDER BY o.created_at DESC LIMIT 50;
```

```
Limit  (actual time=812.4..812.5 rows=50 loops=1)
  ->  Sort  (actual time=812.4..812.4 rows=50 loops=1)
        Sort Key: o.created_at DESC
        Sort Method: top-N heapsort  Memory: 41kB
        ->  Hash Join  (actual time=3.1..808.2 rows=18204 loops=1)
              Hash Cond: (o.customer_id = c.id)
              ->  Seq Scan on orders o  (actual time=0.9..782.1 rows=18204 loops=1)
                    Filter: ((merchant_id = 4812) AND (status = 'pending'))
                    Rows Removed by Filter: 412881796
                    Buffers: shared hit=1204 read=4188204
              ->  Hash  (actual time=2.1..2.1 rows=8841 loops=1)
Execution Time: 812.9 ms
```

A **sequential scan over 412 M rows** to find 18 K. An index exists:

```sql
\d orders
-- Indexes:
--   "orders_pkey" PRIMARY KEY, btree (id)
--   "idx_orders_merchant_status" btree (merchant_id, status)
```

The index exists and is **not being used**. With `random_page_cost = 4.0` and `effective_cache_size = 4GB`, the planner costs 18,204 random heap fetches at 4× sequential and assumes almost nothing is cached — making the seq scan look cheaper.

### Step 4 — the changes, one category at a time

```sql
-- (a) Planner: tell it the truth about the hardware. No restart needed.
ALTER SYSTEM SET random_page_cost = 1.1;
ALTER SYSTEM SET effective_cache_size = '48GB';
ALTER SYSTEM SET effective_io_concurrency = 200;
ALTER SYSTEM SET maintenance_io_concurrency = 200;
SELECT pg_reload_conf();
```

Re-plan immediately:

```
Limit  (actual time=38.6..38.7 rows=50 loops=1)
  ->  Sort  (actual time=38.6..38.6 rows=50 loops=1)
        Sort Key: o.created_at DESC
        Sort Method: top-N heapsort  Memory: 41kB
        ->  Hash Join  (actual time=4.2..34.9 rows=18204 loops=1)
              Hash Cond: (o.customer_id = c.id)
              ->  Index Scan using idx_orders_merchant_status on orders o  (actual time=0.05..27.8 rows=18204 loops=1)
                    Index Cond: ((merchant_id = 4812) AND (status = 'pending'))
              ->  Hash  (actual time=2.1..2.1 rows=8841 loops=1)
Execution Time: 38.9 ms
```

**812.9 ms → 38.9 ms**, from planner settings alone and no schema change. The `Sort` remains: the index does not return rows in `created_at` order.

```sql
-- (b) Index: remove the remaining Sort by covering the ORDER BY.
CREATE INDEX CONCURRENTLY idx_orders_merchant_status_created
  ON orders (merchant_id, status, created_at DESC);
DROP INDEX CONCURRENTLY idx_orders_merchant_status;
```

Re-plan after the index:

```
Limit  (actual time=0.084..0.312 rows=50 loops=1)
  ->  Nested Loop  (actual time=0.082..0.301 rows=50 loops=1)
        ->  Index Scan using idx_orders_merchant_status_created on orders o
              (actual time=0.041..0.118 rows=50 loops=1)
              Index Cond: ((merchant_id = 4812) AND (status = 'pending'))
        ->  Index Scan using customers_pkey on customers c (actual time=0.003..0.003 rows=1 loops=50)
        Buffers: shared hit=214
Execution Time: 0.361 ms
```

**38.9 ms → 0.36 ms**: rows now arrive already ordered, so `LIMIT` stops after 50.

```sql
-- (c) Memory: global modest, reporting role generous.
ALTER SYSTEM SET work_mem = '16MB';
ALTER ROLE reporting SET work_mem = '512MB';
ALTER ROLE reporting SET max_parallel_workers_per_gather = 4;
ALTER SYSTEM SET maintenance_work_mem = '2GB';
ALTER SYSTEM SET autovacuum_work_mem = '1GB';
```

Budget check at the new values: OLTP role 60 connections × 3 nodes × 16 MB = **2.8 GB**; reporting 4 concurrent × 7 nodes × 512 MB × 5 (leader + 4 workers) = **71 GB** — too much. Cap reporting concurrency at the pooler (`pool_size = 2` on the reporting pool) → **35 GB** worst case, still high, so reduce to `256MB`:

```sql
ALTER ROLE reporting SET work_mem = '256MB';   -- worst case 17.9 GB, within the 21 GB budget
```

```sql
-- (d) JIT: 1.49 ms queries do not benefit.
ALTER ROLE app_rw SET jit = off;
ALTER SYSTEM SET jit_above_cost = 500000;
```

```sql
-- (e) Checkpoints and buffers (requires restart). See the WAL deep-dive for the reasoning.
ALTER SYSTEM SET shared_buffers = '16GB';
ALTER SYSTEM SET max_wal_size = '32GB';
ALTER SYSTEM SET min_wal_size = '4GB';
ALTER SYSTEM SET checkpoint_timeout = '15min';
ALTER SYSTEM SET wal_compression = 'lz4';
ALTER SYSTEM SET huge_pages = 'on';
```

```bash
postgres -D /var/lib/postgresql/15/main -C shared_memory_size_in_huge_pages   # 8248
echo 'vm.nr_hugepages = 8300' > /etc/sysctl.d/30-postgresql.conf && sysctl --system
echo never > /sys/kernel/mm/transparent_hugepage/enabled
systemctl restart postgresql@15-main
```

### Step 5 — measure the same window again

```sql
SELECT pg_stat_statements_reset();
-- another 4 hours of comparable production traffic
```

| | Before | After | Change |
|---|---|---|---|
| **Total DB time (4 h)** | 30,042 s | 2,884 s | **−90.4%** |
| Top query mean | 1.49 ms | 0.38 ms | −74% |
| Top query `shared_blks_read` | 882 M | 1.2 M | **−99.9%** |
| Reporting query mean | 9,427 ms | 1,882 ms | −80% |
| `temp_blks_written` | 41.3 M | 0.4 M | −99% |
| Cache hit ratio | 88.2% | 99.6% | |
| API p99 (order placement) | 840 ms | **42 ms** | −95% |
| CPU utilisation | 71% | 22% | |
| Checkpoints forced by WAL | 97% | 2% | |

### Attribution of the improvement

| Change | Share of the win | Why |
|---|---|---|
| `random_page_cost` + `effective_cache_size` | **~75%** | Flipped the dominant query from seq scan to index scan |
| `shared_buffers` 8 → 16 GB | ~10% | Working set now fits; hit ratio 88% → 99.6% |
| Covering index for `ORDER BY` | ~6% | Removed the remaining sort node |
| `work_mem` for reporting | ~5% | Eliminated 320 GB of temp file writes |
| Checkpoint tuning | ~3% | Removed periodic I/O stalls |
| `jit = off` for OLTP | ~1% | ~0.4 ms per query at 12 M calls |

> **Key insight:** two parameters that allocate no memory at all — `random_page_cost` and `effective_cache_size` — produced three quarters of the improvement, by correcting a cost model that was describing 2005 hardware. The expensive changes (more `shared_buffers`, more `work_mem`) were worth far less. Always fix the planner's model of the machine before buying the machine more memory.

**Gotcha:** this entire result is one workload at one moment. Re-run the `pg_stat_statements` ranking after any significant data growth, schema change, or major-version upgrade — the dominant query changes, and a parameter that was right at 400 M rows may be wrong at 4 B. Tuning is a loop, and the loop is `reset → measure → change one thing → measure`.

---

## Cross-References

- `../../12-databases-storage/deep-dives/query-optimization-and-explain-plans.deep-dive.md` — reading plans, join algorithms, misestimation.
- `wal-checkpoints-and-durability.deep-dive.md` — the checkpoint and `max_wal_size` reasoning referenced in step (e).
- `index-internals-btree-gin-brin.deep-dive.md` — choosing the covering index in step (b).
- `mvcc-and-vacuum-internals.deep-dive.md` — `maintenance_work_mem` and multi-pass vacuums.
- `../../12-databases-storage/deep-dives/connection-pooling-internals.deep-dive.md` — why capping pool size is part of the `work_mem` budget.
