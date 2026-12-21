# PostgreSQL & Database Administration

PostgreSQL-specific operations: process model, MVCC and VACUUM, WAL, indexing, replication, HA, backup, pooling, tuning, monitoring, security, upgrades, managed and Kubernetes deployments. Generic database theory (ACID, CAP, isolation anomalies, sharding, generic pooling) lives in [`12-databases-storage/databases-storage.md`](../12-databases-storage/databases-storage.md) and is not repeated here.

> **Key insight:** almost every PostgreSQL production incident traces back to one of four design choices — process-per-connection, MVCC with out-of-place updates, WAL as the single source of durability, and a cost-based planner fed by sampled statistics. Learn those four and the rest is configuration.

## Table of Contents
- [Process & Memory Architecture](#process--memory-architecture)
- [MVCC & Isolation](#mvcc--isolation)
- [VACUUM & Autovacuum](#vacuum--autovacuum)
- [WAL, Checkpoints & Durability](#wal-checkpoints--durability)
- [Indexing](#indexing)
- [Planning & Statistics](#planning--statistics)
- [Replication](#replication)
- [HA & Failover](#ha--failover)
- [Backup & Recovery](#backup--recovery)
- [Connection Management](#connection-management)
- [Partitioning](#partitioning)
- [Configuration Tuning](#configuration-tuning)
- [Monitoring](#monitoring)
- [Security](#security)
- [Extensions](#extensions)
- [Upgrades](#upgrades)
- [Managed PostgreSQL & PostgreSQL on Kubernetes](#managed-postgresql--postgresql-on-kubernetes)
- [Common Production Failure Patterns](#common-production-failure-patterns)

---

## Process & Memory Architecture

PostgreSQL is multi-process, not multi-threaded. One supervisor (`postmaster`) forks one OS process per client connection plus a fixed set of auxiliary processes; all of them share one shared-memory segment.

```
                 clients (apps, psql, PgBouncer)
                        |  TCP 5432 / unix socket
                        v
  +---------------------------------------------------------------+
  | postmaster — listens, authenticates via fork, supervises,      |
  | restarts all children if any backend crashes                   |
  +---------------------------------------------------------------+
        | fork() per connection              | forked at startup
        v                                    v
  +-----------+ +-----------+   +------------------------------------+
  | backend 1 | | backend N |   | checkpointer     background writer  |
  | private:  | |           |   | walwriter        autovacuum launcher|
  | work_mem, | |           |   |   -> autovacuum workers (N)         |
  | temp_buf, | |           |   | archiver         logical repl launch|
  | catcache  | |           |   | walsender(s)     startup (standby)  |
  +-----------+ +-----------+   | walreceiver      walsummarizer PG17 |
        |             |         +------------------------------------+
        v             v                         |
  +---------------------------------------------------------------+
  | SHARED MEMORY: shared_buffers (8 KB pages) | WAL buffers |     |
  | lock table | proc array (snapshots) | CLOG/pg_xact SLRU |      |
  | cumulative stats (in shmem since PG15; stats collector gone)   |
  +---------------------------------------------------------------+
        |                                      |
        v                                      v
  base/<dboid>/<relfilenode> (1 GB segments)   pg_wal/ (16 MB segments) -> archive
```

| Process | Job | Failure signature |
|---|---|---|
| **postmaster** | Accepts connections, forks backends, restarts the cluster after a backend crash | Any backend `SIGKILL` (OOM killer) → postmaster terminates all backends and runs crash recovery |
| **backend** (`client backend`) | Parses, plans, executes one session's queries | Memory growth from `work_mem` × nodes × parallel workers |
| **checkpointer** | Flushes dirty buffers, writes checkpoint record | I/O spikes every `checkpoint_timeout` / `max_wal_size` |
| **background writer** | Trickles dirty buffers out so backends rarely write themselves | `buffers_backend` high (pre-PG17) / `pg_stat_io` writes by `client backend` |
| **walwriter** | Flushes WAL buffers for async commits | — |
| **autovacuum launcher / workers** | Schedules and runs VACUUM/ANALYZE | Workers all busy on giant tables → small hot tables starve |
| **archiver** | Runs `archive_command` / `archive_library` per WAL segment | Failing command → `pg_wal/` grows until disk full |
| **walsender / walreceiver** | Stream WAL to/from standbys and logical subscribers | Lag, slot retention |
| **startup** | Replays WAL (crash recovery, standby, PITR) | Single-threaded replay → standby lag on write-heavy primaries |

**Memory split:**

| Area | Scope | Sized by |
|---|---|---|
| `shared_buffers` | Shared, allocated at start | `shared_buffers` (restart) |
| WAL buffers | Shared | `wal_buffers` (restart) |
| Sort/hash memory | Per plan node, per backend, per parallel worker | `work_mem` × `hash_mem_multiplier` for hashes |
| Maintenance memory | Per VACUUM / CREATE INDEX / ALTER ADD FK | `maintenance_work_mem`, `autovacuum_work_mem` |
| Temp tables | Per backend | `temp_buffers` |
| OS page cache | Kernel, shared with everything | What's left — PostgreSQL relies on double buffering |

- **Backend-per-connection cost** — each backend is a full process with its own catalog/relcache and private memory; idle backends still cost RAM, and snapshot acquisition scales with the proc array (improved in PG14, still not free).
- **Consequence** — thousands of direct connections degrade throughput; the fix is a pooler, not a larger `max_connections` (see [Connection Management](#connection-management)).
- **Background workers** — extensions (`pg_cron`, TimescaleDB, `pg_partman_bgw`) and parallel query use `max_worker_processes`; parallel query draws from `max_parallel_workers` inside it.

```sql
SELECT backend_type, count(*) FROM pg_stat_activity GROUP BY 1 ORDER BY 2 DESC;
```

> **Gotcha:** the Linux OOM killer choosing one backend kills the whole cluster's sessions — postmaster treats any abnormal child exit as possible shared-memory corruption and restarts everything. Set `vm.overcommit_memory=2` on dedicated hosts and size `work_mem` against connection count, not against one query.

---

## MVCC & Isolation

Deep internals: [`deep-dives/mvcc-and-vacuum-internals.deep-dive.md`](deep-dives/mvcc-and-vacuum-internals.deep-dive.md).

- **Tuple versioning** — every row version carries `xmin` (inserting XID) and `xmax` (deleting/locking XID). A snapshot decides visibility from these plus commit status in `pg_xact`.
- **UPDATE = DELETE + INSERT** — the old version gets `xmax` set, a new version is written elsewhere; every index pointing at the row gets a new entry unless the update is **HOT**.
- **HOT (heap-only tuple)** — no indexed column changed *and* free space exists on the same page → no index writes. Lower `fillfactor` (e.g. 80-90) on update-heavy tables to keep room.
- **Readers never block writers, writers never block readers** — only writers on the same row block each other (row lock via `xmax`).
- **Bloat** — dead versions stay on disk until VACUUM removes them, and VACUUM can only remove versions older than the oldest running snapshot.

```sql
-- See the hidden system columns
SELECT xmin, xmax, ctid, * FROM orders WHERE id = 42;

-- HOT ratio per table
SELECT relname, n_tup_upd, n_tup_hot_upd,
       round(100.0 * n_tup_hot_upd / nullif(n_tup_upd, 0), 1) AS hot_pct
FROM pg_stat_user_tables ORDER BY n_tup_upd DESC LIMIT 20;
```

**Isolation in PostgreSQL specifically:**

| Level | PG behavior | Error to retry |
|---|---|---|
| Read Uncommitted | Silently treated as Read Committed — no dirty reads ever | — |
| Read Committed (default) | New snapshot **per statement**; UPDATE re-checks the latest row version (EvalPlanQual) | — |
| Repeatable Read | One snapshot **per transaction**; phantoms also prevented (snapshot isolation) | `40001 could not serialize access due to concurrent update` |
| Serializable | Snapshot isolation + **SSI** (predicate SIREAD locks detect rw-dependency cycles) | `40001 could not serialize access due to read/write dependencies` |

- **SSI** — no blocking locks added; it tracks read/write dependencies and aborts one transaction of a dangerous structure. Catches write skew that RR misses.
- **SSI cost** — false positives rise with sequential scans (relation-level predicate locks); tune `max_pred_locks_per_transaction` if you see `out of shared memory` with Serializable.
- **Explicit locking** — `SELECT ... FOR UPDATE / FOR NO KEY UPDATE / FOR SHARE / FOR KEY SHARE`; `SKIP LOCKED` for queue workers; `NOWAIT` to fail fast.

```sql
-- Job-queue pattern: workers never block each other
BEGIN;
SELECT id FROM jobs WHERE state = 'queued'
ORDER BY id LIMIT 10 FOR UPDATE SKIP LOCKED;
-- ... process, UPDATE jobs SET state = 'done' WHERE id = ANY(...)
COMMIT;
```

> **Gotcha:** RR and Serializable are only correct if the application retries on SQLSTATE `40001` (and `40P01` deadlock). Switching isolation level without adding a retry loop converts silent anomalies into user-facing errors.

---

## VACUUM & Autovacuum

Deep internals: [`deep-dives/mvcc-and-vacuum-internals.deep-dive.md`](deep-dives/mvcc-and-vacuum-internals.deep-dive.md).

| Operation | What it does | Lock | Use |
|---|---|---|---|
| `VACUUM` | Removes dead tuples, updates FSM + visibility map, freezes old XIDs | `SHARE UPDATE EXCLUSIVE` (DML continues) | Routine; autovacuum does it |
| `VACUUM (FREEZE)` | Aggressive freeze of all tuples | Same | Before wraparound, after bulk load |
| `VACUUM (ANALYZE)` | Vacuum + refresh planner statistics | Same | After bulk changes |
| `VACUUM FULL` | Rewrites table compactly, returns space to OS | `ACCESS EXCLUSIVE` — blocks reads | Almost never in prod; use `pg_repack` |
| `ANALYZE` | Samples rows for statistics only | `SHARE UPDATE EXCLUSIVE` | After loads, after major upgrade |

- Plain VACUUM **does not shrink the file** (except truncating empty pages at the end); it makes space reusable.
- Index-only scans depend on the **visibility map** that VACUUM maintains — insert-only tables need vacuum too (PG13+ triggers it via insert thresholds).

**Autovacuum parameters:**

| Parameter | Default | Meaning / tuning |
|---|---|---|
| `autovacuum_max_workers` | 3 | Concurrent workers cluster-wide; restart required before PG18 |
| `autovacuum_naptime` | 1min | Launcher wake interval per database |
| `autovacuum_vacuum_threshold` | 50 | Base dead tuples before vacuum |
| `autovacuum_vacuum_scale_factor` | 0.2 | Fraction of table — 20% of a 1B-row table = 200M dead rows before vacuum; lower to 0.01-0.05 per large table |
| `autovacuum_vacuum_insert_threshold` / `_scale_factor` | 1000 / 0.2 | PG13+: vacuum insert-only tables (visibility map, freezing) |
| `autovacuum_analyze_threshold` / `_scale_factor` | 50 / 0.1 | When ANALYZE runs |
| `autovacuum_vacuum_cost_limit` | -1 (→ `vacuum_cost_limit` = 200) | I/O budget **shared** across workers; raise to 1000-2000 on SSD |
| `autovacuum_vacuum_cost_delay` | 2ms (PG12+; 20ms before) | Sleep after budget spent; 0 = unthrottled |
| `autovacuum_freeze_max_age` | 200M | Forces anti-wraparound vacuum (runs even if autovacuum=off) |
| `vacuum_freeze_min_age` / `vacuum_freeze_table_age` | 50M / 150M | When tuples are frozen / when a vacuum becomes aggressive |
| `vacuum_failsafe_age` | 1.6B | PG14+: drops throttling and index cleanup to finish freezing fast |
| `autovacuum_work_mem` | -1 (→ `maintenance_work_mem`) | Dead-TID memory; PG17 removed the 1 GB cap via TID store |

Trigger formula: `vacuum when n_dead_tup > threshold + scale_factor × reltuples`.

```sql
-- Per-table override for a hot large table
ALTER TABLE orders SET (autovacuum_vacuum_scale_factor = 0.01,
                        autovacuum_vacuum_cost_limit = 2000);
```

**XID wraparound:**

- XIDs are 32-bit and compared modulo 2^32 — any unfrozen tuple older than ~2.1B transactions would appear to be "in the future" and vanish.
- **Freezing** marks old tuples as visible to everyone, allowing XIDs to be reused.
- Warnings begin about 40M XIDs before the limit; at about 3M remaining (PG14+) the server refuses to assign new XIDs and DML fails until a VACUUM completes.
- Blockers of freezing — same as bloat blockers: long transactions, abandoned replication slots, orphaned prepared transactions, `hot_standby_feedback` from a standby with long queries.

```sql
-- Database-level XID age
SELECT datname, age(datfrozenxid) AS xid_age,
       round(100.0 * age(datfrozenxid) / 2147483647, 1) AS pct_to_wraparound
FROM pg_database ORDER BY xid_age DESC;

-- Oldest tables
SELECT c.oid::regclass AS rel, age(c.relfrozenxid) AS xid_age,
       pg_size_pretty(pg_total_relation_size(c.oid)) AS size
FROM pg_class c
WHERE c.relkind IN ('r', 'm', 't')
ORDER BY age(c.relfrozenxid) DESC LIMIT 20;

-- What holds back the xmin horizon (blocks cleanup and freezing)
SELECT 'backend' AS src, pid::text AS id, coalesce(backend_xmin, backend_xid) AS xmin, greatest(age(backend_xmin), age(backend_xid)) AS age
FROM pg_stat_activity WHERE backend_xmin IS NOT NULL OR backend_xid IS NOT NULL
UNION ALL
SELECT 'slot', slot_name::text, xmin, age(xmin)
FROM pg_replication_slots WHERE xmin IS NOT NULL
UNION ALL
SELECT 'slot_catalog', slot_name::text, catalog_xmin, age(catalog_xmin)
FROM pg_replication_slots WHERE catalog_xmin IS NOT NULL
UNION ALL
SELECT 'prepared_xact', gid, transaction, age(transaction)
FROM pg_prepared_xacts
ORDER BY 4 DESC;

-- Running vacuums and progress
SELECT p.pid, p.relid::regclass AS rel, p.phase,
       p.heap_blks_scanned, p.heap_blks_total, p.index_vacuum_count,
       now() - a.xact_start AS running_for
FROM pg_stat_progress_vacuum p JOIN pg_stat_activity a USING (pid);
```

> **Gotcha:** a stuck autovacuum is almost never fixed by more workers — find what pins the xmin horizon (query above) first. Killing the autovacuum worker on an anti-wraparound run is futile: it restarts immediately and starts the table over.

---

## WAL, Checkpoints & Durability

Deep internals: [`deep-dives/wal-checkpoints-and-durability.deep-dive.md`](deep-dives/wal-checkpoints-and-durability.deep-dive.md).

- **Write-ahead rule** — a data page may reach disk only after the WAL record describing its change is flushed. Commit = WAL flushed (depending on `synchronous_commit`), not data files written.
- **WAL segments** — 16 MB files in `pg_wal/`, named by timeline + LSN; segment size set at `initdb --wal-segsize`.
- **LSN** — byte position in the WAL stream (`0/3000148`); all lag math is LSN diff.
- **Full-page writes** — the first change to a page after a checkpoint logs the whole 8 KB page to defend against torn pages; this is why WAL volume spikes right after each checkpoint.

| `wal_level` | Contains | Enables |
|---|---|---|
| `minimal` | Only what crash recovery needs; some bulk ops skip WAL | Nothing beyond crash recovery; requires `max_wal_senders = 0` |
| `replica` (default since PG10) | + data for archiving and physical standby | Streaming replication, PITR, `pg_basebackup` |
| `logical` | + row-level change info for decoding | Logical replication, CDC (Debezium), `pg_logical_slot_*` |

**Checkpoints:**

| Parameter | Default | Effect |
|---|---|---|
| `checkpoint_timeout` | 5min | Max time between checkpoints; 15-30min common on busy systems |
| `max_wal_size` | 1GB | Soft cap; exceeding it forces a checkpoint early |
| `min_wal_size` | 80MB | Recycled segments kept |
| `checkpoint_completion_target` | 0.9 (PG14+) | Spread writes over this fraction of the interval |
| `checkpoint_warning` | 30s | Log if checkpoints triggered by WAL volume come closer than this |

- Longer intervals → fewer full-page writes and less I/O, but longer crash recovery.
- Log line `checkpoints are occurring too frequently` → raise `max_wal_size`.
- Checkpoint counts: `pg_stat_checkpointer` (PG17+), `pg_stat_bgwriter` before — compare `num_requested` vs `num_timed` (`checkpoints_req` vs `checkpoints_timed` pre-PG17).

**Commit durability levels:**

| `synchronous_commit` | Commit returns after | Loss window on crash/failover |
|---|---|---|
| `off` | WAL written to buffers only | Up to ~3× `wal_writer_delay` of commits; **no corruption**, just lost recent commits |
| `local` | Local WAL flushed | Standby may lack the commit |
| `remote_write` | Sync standby wrote WAL to its OS (not fsynced) | Lost if standby OS crashes simultaneously |
| `on` (default) | Local flush + sync standby flushed (if `synchronous_standby_names` set) | None for committed txns on the sync standby |
| `remote_apply` | Sync standby replayed it | None; read-your-writes on standby |

- `synchronous_commit` can be set per transaction: `SET LOCAL synchronous_commit = off;` for bulk, low-value writes.
- **Never** `fsync = off` or `full_page_writes = off` on data you care about — that risks corruption, not just loss.

**Archiving:**

```ini
# postgresql.conf
archive_mode = on                          # restart required
archive_command = 'pgbackrest --stanza=main archive-push %p'
archive_timeout = 60                       # force segment switch on idle systems (RPO bound)
```

```sql
SELECT archived_count, failed_count, last_archived_wal, last_failed_wal, last_failed_time
FROM pg_stat_archiver;
```

> **Gotcha:** a failing `archive_command` never discards WAL — `pg_wal/` grows until the disk fills and the primary PANICs. Alert on `failed_count` increasing and on `pg_wal` size, not just on overall disk usage.

---

## Indexing

Deep internals: [`deep-dives/index-internals-btree-gin-brin.deep-dive.md`](deep-dives/index-internals-btree-gin-brin.deep-dive.md). Generic index theory: [`12-databases-storage`](../12-databases-storage/databases-storage.md#indexing-fundamentals).

| Type | Operators | Best for | Notes |
|---|---|---|---|
| **B-tree** | `= < <= > >= BETWEEN IN`, `LIKE 'abc%'` (C collation or `text_pattern_ops`) | Default; PK/unique; ORDER BY | Dedup of duplicates PG13+ |
| **Hash** | `=` only | Very long equality keys | WAL-logged and crash-safe since PG10 |
| **GIN** | `@> <@ && ?`, full-text `@@` | jsonb, arrays, tsvector, trigram (`pg_trgm`) | Slow updates mitigated by `fastupdate` pending list |
| **GiST** | Overlap, containment, nearest-neighbor `<->` | Geometry (PostGIS), ranges, exclusion constraints | Lossy; recheck |
| **SP-GiST** | Partitioned search spaces | IP ranges, quad-trees, text prefixes | Niche |
| **BRIN** | Range summaries per block range | Huge append-only tables correlated with physical order (timestamps) | Tiny; useless if data isn't physically ordered |

**Index forms:**

```sql
-- Partial: index only the rows queries touch
CREATE INDEX idx_orders_pending ON orders (created_at) WHERE status = 'pending';

-- Expression: query must use the same expression
CREATE INDEX idx_users_email_lower ON users (lower(email));
SELECT * FROM users WHERE lower(email) = 'a@example.com';

-- Covering (PG11+): INCLUDE columns are payload, not search keys -> index-only scans
CREATE INDEX idx_orders_cust_cov ON orders (customer_id) INCLUDE (total, status);

-- Multicolumn: equality columns first, range/sort column last
CREATE INDEX idx_orders_cust_date ON orders (customer_id, created_at DESC);
```

- **Multicolumn order** — B-tree is usable for a leading-column prefix. `(customer_id, created_at)` serves `WHERE customer_id = ?` and `WHERE customer_id = ? AND created_at > ?`, not `WHERE created_at > ?` alone (PG18 skip scan helps when the leading column has few distinct values).
- **Index-only scans** need the visibility map to be current — a frequently updated table rarely gets them without aggressive vacuum.

**Building in production:**

| Command | Lock | Notes |
|---|---|---|
| `CREATE INDEX` | `SHARE` — blocks writes for the whole build | Fine only on empty/small tables or in maintenance |
| `CREATE INDEX CONCURRENTLY` | `SHARE UPDATE EXCLUSIVE` — DML continues | Two table scans, waits for all older transactions; cannot run in a transaction block |
| `REINDEX INDEX CONCURRENTLY` (PG12+) | Same | Builds new, swaps, drops old; also leaves `_ccnew` invalid index on failure |
| `DROP INDEX CONCURRENTLY` | Waits for conflicting txns | Not for indexes backing constraints |

```sql
SET lock_timeout = '5s';     -- fail fast instead of queueing behind long txns
CREATE INDEX CONCURRENTLY idx_orders_status ON orders (status);

-- CIC/REINDEX CONCURRENTLY failure leaves an INVALID index: still maintained on writes, never used for reads
SELECT indexrelid::regclass AS index, indrelid::regclass AS tbl
FROM pg_index WHERE NOT indisvalid;

DROP INDEX CONCURRENTLY idx_orders_status;   -- then retry the build

-- Build progress (PG12+)
SELECT pid, relid::regclass, index_relid::regclass, phase, blocks_done, blocks_total
FROM pg_stat_progress_create_index;

-- Unused indexes since last stats reset (check every replica too — stats are per node)
SELECT s.schemaname, s.relname AS tbl, s.indexrelname AS index,
       pg_size_pretty(pg_relation_size(s.indexrelid)) AS size, s.idx_scan
FROM pg_stat_user_indexes s
JOIN pg_index i ON i.indexrelid = s.indexrelid
WHERE s.idx_scan = 0 AND NOT i.indisunique AND NOT i.indisprimary
ORDER BY pg_relation_size(s.indexrelid) DESC;
```

> **Gotcha:** a failed `CREATE INDEX CONCURRENTLY` reports an error but leaves an `INVALID` index that still slows every write. A unique CIC that fails on a duplicate does the same. Always check `indisvalid` after a migration and drop the leftover before retrying.

---

## Planning & Statistics

Generic EXPLAIN reading (node types, estimated vs actual rows): [`12-databases-storage/deep-dives/query-optimization-and-explain-plans.deep-dive.md`](../12-databases-storage/deep-dives/query-optimization-and-explain-plans.deep-dive.md). Tuning workflow: [`deep-dives/postgresql-performance-tuning.deep-dive.md`](deep-dives/postgresql-performance-tuning.deep-dive.md).

- **Cost model** — abstract units relative to one sequential page read (`seq_page_cost = 1.0`); total cost = pages × page costs + tuples × CPU costs.
- **Join search** — exhaustive up to `join_collapse_limit`/`from_collapse_limit` (8), genetic optimizer (GEQO) at `geqo_threshold` (12) tables and beyond.
- **Generic vs custom plans** — prepared statements switch to a generic plan after 5 executions if it isn't costlier; skewed parameters suffer. `plan_cache_mode = force_custom_plan` fixes it per session/role.

| Cost parameter | Default | Change when |
|---|---|---|
| `seq_page_cost` | 1.0 | Rarely |
| `random_page_cost` | 4.0 | SSD/NVMe/cloud block storage → 1.1-1.5 |
| `cpu_tuple_cost` | 0.01 | Rarely |
| `cpu_index_tuple_cost` | 0.005 | Rarely |
| `cpu_operator_cost` | 0.0025 | Rarely |
| `effective_cache_size` | 4GB | Always — tells planner how much is likely cached (no allocation) |
| `effective_io_concurrency` | 1 (16 in PG18) | SSD → 200; affects bitmap heap prefetch |

**Statistics:**

- `ANALYZE` samples `300 × default_statistics_target` rows per table and stores per-column MCVs, histogram, `n_distinct`, null fraction, correlation in `pg_statistic` (readable via `pg_stats`).
- `default_statistics_target` = 100; raise per column for skewed, high-cardinality columns rather than globally (higher target = slower ANALYZE and planning).
- **Correlated columns** — the planner assumes independence (`city` and `zip` multiply selectivities → huge under-estimate). Fix with extended statistics.

```sql
ALTER TABLE orders ALTER COLUMN merchant_id SET STATISTICS 1000;
ANALYZE orders;

-- Extended statistics (PG10+; mcv kind PG12+)
CREATE STATISTICS st_addr_city_zip (ndistinct, dependencies, mcv)
  ON city, zip FROM addresses;
ANALYZE addresses;

-- When were stats last refreshed
SELECT relname, last_analyze, last_autoanalyze, n_mod_since_analyze
FROM pg_stat_user_tables ORDER BY n_mod_since_analyze DESC LIMIT 20;

-- Always measure with buffers
EXPLAIN (ANALYZE, BUFFERS, SETTINGS) SELECT ...;
```

> **Gotcha:** a "query suddenly got slow with no code change" is usually a plan flip — statistics crossed a threshold or a generic plan kicked in. Compare estimated vs actual rows in `EXPLAIN ANALYZE`; a 100× mismatch points at statistics, not at missing indexes.

---

## Replication

Deep internals: [`deep-dives/postgresql-replication-and-failover.deep-dive.md`](deep-dives/postgresql-replication-and-failover.deep-dive.md).

**Streaming (physical) replication** — the standby replays the primary's WAL byte-for-byte; whole cluster, same major version, read-only.

```bash
# Clone a standby, create a slot, write standby.signal + primary_conninfo
pg_basebackup -h primary.db.internal -U replicator \
  -D /var/lib/postgresql/17/main -X stream -R -C -S standby1 -P
```

| Parameter | Where | Purpose |
|---|---|---|
| `max_wal_senders` | Primary | Max concurrent walsenders (default 10) |
| `max_replication_slots` | Primary | Default 10 |
| `wal_keep_size` (PG13+) | Primary | WAL retained without a slot |
| `max_slot_wal_keep_size` (PG13+) | Primary | Cap on WAL a slot can retain; slot invalidated beyond it |
| `primary_conninfo`, `primary_slot_name` | Standby | Upstream connection (in `postgresql.conf` since PG12) |
| `hot_standby` | Standby | Allow read queries (default on) |
| `hot_standby_feedback` | Standby | Report standby xmin to primary |
| `max_standby_streaming_delay` | Standby | How long replay waits for conflicting queries (30s) |
| `synchronous_standby_names` | Primary | e.g. `'ANY 1 (s1, s2)'` quorum or `'FIRST 1 (s1, s2)'` priority |

- **Replication slots** — guarantee the primary keeps WAL (and, for logical slots, catalog rows) until the consumer confirms it. A dead consumer with an active slot fills the primary's disk.
- **Sync vs async** — sync gives zero committed-data loss but adds a round trip per commit and **blocks all commits** if the only sync standby disappears; use `ANY 1 (s1, s2)` with two candidates.
- **Cascading** — a standby can feed other standbys (`primary_conninfo` pointing at a standby); offloads walsenders from the primary, adds lag per hop.
- **Hot standby conflicts** — replay needs to remove rows a standby query still reads → after `max_standby_streaming_delay` the query is cancelled (`canceling statement due to conflict with recovery`). `hot_standby_feedback = on` stops cancellations but pushes bloat onto the primary.

**Logical replication** — publishes decoded row changes per table.

```sql
-- Publisher (wal_level = logical)
CREATE PUBLICATION app_pub FOR TABLE orders, customers;

-- Subscriber (schema must already exist)
CREATE SUBSCRIPTION app_sub
  CONNECTION 'host=old-primary.db.internal dbname=app user=repl'
  PUBLICATION app_pub;

SELECT subname, received_lsn, latest_end_lsn, last_msg_receipt_time
FROM pg_stat_subscription;
```

| | Physical (streaming) | Logical |
|---|---|---|
| Unit | Whole cluster, WAL bytes | Selected tables, row changes |
| Versions | Same major version | Cross-major (upgrade path) |
| Target writable | No (read-only standby) | Yes |
| DDL | Replicated | **Not** replicated — apply schema changes on both sides |
| Sequences | Replicated | Not replicated — sync values before cutover |
| UPDATE/DELETE needs | — | Replica identity (PK or `REPLICA IDENTITY FULL`) |
| Failover-safe slots | n/a | PG17+ `failover = true` + `sync_replication_slots` on standby |
| Typical use | HA, read replicas, PITR base | Upgrades, migrations, CDC, partial replication |

```sql
-- Lag in bytes and time, on the primary
SELECT application_name, client_addr, state, sync_state,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn)) AS replay_lag_bytes,
       write_lag, flush_lag, replay_lag
FROM pg_stat_replication;

-- Slot retention (wal_status / safe_wal_size PG13+)
SELECT slot_name, slot_type, active, wal_status,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained_wal,
       pg_size_pretty(safe_wal_size) AS safe_wal_size
FROM pg_replication_slots;
```

> **Gotcha:** an inactive replication slot is the most common cause of "primary disk full" — set `max_slot_wal_keep_size`, alert on `active = false` and retained WAL, and drop slots for decommissioned consumers (`SELECT pg_drop_replication_slot('name');`).

---

## HA & Failover

PostgreSQL ships replication but no automatic failover — a separate manager decides who is primary. Deep internals: [`deep-dives/postgresql-replication-and-failover.deep-dive.md`](deep-dives/postgresql-replication-and-failover.deep-dive.md).

| | Patroni | repmgr | pg_auto_failover |
|---|---|---|---|
| Consensus | External DCS: etcd, Consul, ZooKeeper, Kubernetes API | None — node voting + optional witness | Monitor node (single PG instance — SPOF for failover decisions) |
| Leader lock | TTL key in DCS; primary demotes itself if it can't renew | No lock | Monitor state machine |
| Split-brain protection | Strong (DCS quorum + self-demotion) | Weak — relies on witness and fencing scripts | Good for 2-3 nodes |
| Config management | Patroni owns `postgresql.conf` via DCS | Manual | Managed via `pg_autoctl` |
| Kubernetes | Zalando operator, Crunchy PGO, Spilo | Rare | Rare |
| Fit | De facto standard | Legacy / simple setups | Small clusters, simple ops |

```
            +---------+   leader key (TTL)  +----------------+
            |  etcd   |<------------------->| Patroni + PG   |  primary
            | 3 nodes |<-------+            +----------------+
            +---------+        |                   | WAL stream
                 ^             |            +----------------+
                 |             +----------->| Patroni + PG   |  replica
                 |                          +----------------+
           HAProxy / Service checks REST :8008 /primary  -> routes writes
```

- **Split-brain** — two nodes accepting writes after a partition; divergent timelines, data reconciliation by hand.
- **Fencing** — make sure the old primary *cannot* write: self-demotion on lost lock (Patroni), watchdog (`/dev/watchdog`) to reboot a hung node, STONITH, or revoking the VIP/endpoint.
- **Routing** — clients reach the primary via DCS-aware proxy (HAProxy health check on Patroni REST), a VIP, Kubernetes Service, or libpq multi-host `target_session_attrs=read-write`.
- **`pg_rewind`** — rewinds a diverged old primary to the new timeline so it rejoins as a standby without a full re-clone. Requires `wal_log_hints = on` or data checksums.

```bash
# Old primary stopped cleanly; rewind against the new primary
pg_rewind --target-pgdata=/var/lib/postgresql/17/main \
  --source-server='host=new-primary.db.internal user=postgres dbname=postgres' \
  --restore-target-wal --progress
```

```bash
patronictl -c /etc/patroni.yml list
patronictl -c /etc/patroni.yml switchover --leader pg1 --candidate pg2   # planned
```

> **Gotcha:** async replication + automatic failover = possible loss of the last commits by design. If the business requires zero loss, configure `synchronous_standby_names` with a quorum and accept the latency; Patroni's `maximum_lag_on_failover` only limits how much loss is tolerated.

---

## Backup & Recovery

Deep internals: [`deep-dives/pitr-and-backup-tooling.deep-dive.md`](deep-dives/pitr-and-backup-tooling.deep-dive.md). RPO/RTO theory: [`12-databases-storage/deep-dives/backup-restore-strategies.deep-dive.md`](../12-databases-storage/deep-dives/backup-restore-strategies.deep-dive.md).

| | Logical (`pg_dump`, `pg_dumpall`) | Physical (`pg_basebackup`, pgBackRest, …) |
|---|---|---|
| Granularity | Database, schema, table | Whole cluster |
| Cross-version | Yes — restore into newer major | No — same major version |
| PITR | No — snapshot at dump start | Yes, with WAL archive |
| Speed at TB scale | Slow dump, slower restore (index rebuilds) | Fast, parallel, incremental |
| Consistency | Single snapshot (`--serializable-deferrable` optional) | WAL replay to consistency point |
| Use | Migrations, partial restores, dev copies | Production DR |

```bash
# Parallel logical dump/restore (directory format)
pg_dump -Fd -j 8 -d app -f /backup/app.dir
pg_restore -j 8 -d app_restore /backup/app.dir
pg_dumpall --globals-only > globals.sql    # roles + tablespaces are not in pg_dump
```

**PITR** = base backup + continuous WAL archive + replay to a target.

```ini
# PG12+: no recovery.conf; create recovery.signal in PGDATA and set:
restore_command = 'pgbackrest --stanza=main archive-get %f "%p"'
recovery_target_time = '2026-11-30 10:14:00+08'
recovery_target_action = 'promote'      # or 'pause' to inspect first
```

| Tool | Strengths | Storage | Notes |
|---|---|---|---|
| **pgBackRest** | Parallel, full/diff/incr, delta restore, encryption, backup from standby | POSIX, S3, GCS, Azure | Most complete; used by Crunchy PGO |
| **Barman** | Central backup server, `barman-cloud-*` for object storage | Local, S3, Azure, GCS | Used by CloudNativePG (barman-cloud) |
| **WAL-G** | Lightweight, delta backups, compression, single binary | S3, GCS, Azure, Swift | Used by Zalando/Spilo |
| `pg_basebackup` | Built in; PG17+ `--incremental` + `pg_combinebackup` | Local / tar | No retention or catalog management |

```bash
pgbackrest --stanza=main --type=full backup
pgbackrest --stanza=main info
pgbackrest --stanza=main check            # verifies archive_command end to end
pgbackrest --stanza=main --delta --type=time \
  --target="2026-11-30 10:14:00+08" --target-action=promote restore
```

**Restore testing:**

- Schedule automated restores into a scratch instance (weekly minimum), replay to a recent timestamp, run `SELECT count(*)` on key tables and `amcheck` on critical indexes.
- Measure the restore wall-clock time — that is your real RTO, not the backup duration.
- Verify the WAL chain has no gaps (`pgbackrest check`, `pg_stat_archiver.failed_count`).

> **Gotcha:** `pg_dump` does not include roles, and a restored cluster from a physical backup inherits the original `pg_hba.conf` and passwords. A DR plan that was never executed end-to-end is a hypothesis — the timed restore drill is the deliverable.

---

## Connection Management

Generic pool mechanics: [`12-databases-storage/deep-dives/connection-pooling-internals.deep-dive.md`](../12-databases-storage/deep-dives/connection-pooling-internals.deep-dive.md).

**`max_connections` sizing:**

- Default 100; restart required. Each connection reserves shared memory slots (locks, proc array) even when idle.
- Starting heuristic for active connections: `cores × 2 + effective spindles` (PostgreSQL wiki, a heuristic not a law) — beyond that, throughput flattens and latency rises.
- Reserve slots: `superuser_reserved_connections` (3) and PG16+ `reserved_connections` for a monitoring/admin role.
- Memory budget check: `max_connections × work_mem × (nodes per query)` must fit beside `shared_buffers`.

**PgBouncer pool modes:**

| Mode | Server connection returned | Works | Breaks |
|---|---|---|---|
| `session` | On client disconnect | Everything | Little multiplexing — only helps with connect overhead |
| `transaction` | At `COMMIT`/`ROLLBACK` | Most OLTP apps | Session `SET` (use `SET LOCAL`), `LISTEN/NOTIFY`, session advisory locks, `WITH HOLD` cursors, temp tables across txns; protocol prepared statements before PgBouncer 1.21 (`max_prepared_statements`) |
| `statement` | After each statement | Autocommit-only workloads | Multi-statement transactions are rejected |

```ini
[databases]
app = host=10.0.1.10 port=5432 dbname=app

[pgbouncer]
listen_port = 6432
pool_mode = transaction
max_client_conn = 5000
default_pool_size = 20
reserve_pool_size = 5
max_prepared_statements = 200
auth_type = scram-sha-256
server_idle_timeout = 600
```

```sql
-- PgBouncer admin console: psql -p 6432 -U pgbouncer pgbouncer
SHOW POOLS;     -- cl_waiting > 0 sustained = pool too small or slow queries
SHOW STATS;
```

**Server-side timeouts** (set per role, not globally where batch jobs need longer):

```sql
ALTER ROLE app_rw SET statement_timeout = '30s';
ALTER ROLE app_rw SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE app_rw SET lock_timeout = '10s';
-- PG14+: idle_session_timeout — avoid behind a pooler (it kills pooled server connections)
```

> **Gotcha:** `idle in transaction` sessions are worse than active ones — they hold locks and, once they have written or while they hold a snapshot (Repeatable Read, open cursor), pin the xmin horizon (bloat, wraparound). Under transaction pooling a single forgotten `BEGIN` also pins a server connection; `idle_in_transaction_session_timeout` is mandatory, not optional.

---

## Partitioning

Declarative partitioning PG10+; default partitions and PK/FK on partitioned tables PG11+; `DETACH ... CONCURRENTLY` PG14+.

| Method | Key | Use |
|---|---|---|
| `RANGE` | Time, numeric ranges | Time-series, retention by dropping old partitions |
| `LIST` | Discrete values | Tenant, region, status |
| `HASH` | `MODULUS`/`REMAINDER` | Spread write load evenly; no pruning on ranges |

```sql
CREATE TABLE events (
  id         bigserial,
  created_at timestamptz NOT NULL,
  payload    jsonb,
  PRIMARY KEY (id, created_at)           -- PK must include the partition key
) PARTITION BY RANGE (created_at);

CREATE TABLE events_2026_11 PARTITION OF events
  FOR VALUES FROM ('2026-11-01') TO ('2026-12-01');
CREATE TABLE events_2026_12 PARTITION OF events
  FOR VALUES FROM ('2026-12-01') TO ('2027-01-01');

-- Retention without DELETE (no bloat, no long vacuum)
ALTER TABLE events DETACH PARTITION events_2026_11 CONCURRENTLY;   -- PG14+
DROP TABLE events_2026_11;
```

- **Partition pruning** — at plan time and at execution time (PG11+); requires the query to filter on the partition key with comparable types.
- **Benefits** — cheap retention (`DROP` instead of `DELETE`), smaller per-partition indexes and vacuums, per-partition maintenance.
- **Costs** — planning overhead grows with partition count (keep to hundreds, not tens of thousands), unique constraints must include the key, cross-partition updates move rows.
- **Automation** — `pg_partman` creates future partitions and drops old ones; never rely on a human to create next month's partition.

> **Gotcha:** inserts for a range with no partition fail (`no partition of relation found for row`) unless a `DEFAULT` partition exists — but a default partition makes `ATTACH` scan it for conflicting rows and blocks `DETACH ... CONCURRENTLY`. Pre-create partitions ahead and alert when the furthest future partition is less than N periods away.

---

## Configuration Tuning

Full method and worked examples: [`deep-dives/postgresql-performance-tuning.deep-dive.md`](deep-dives/postgresql-performance-tuning.deep-dive.md). Values below assume a dedicated host with RAM = R.

| Parameter | Default | Starting point | Context | Caveat |
|---|---|---|---|---|
| `shared_buffers` | 128MB | 0.25 × R (cap ~8-16 GB on very large hosts is common) | restart | Larger is not always faster — double-buffered with OS cache |
| `effective_cache_size` | 4GB | 0.5-0.75 × R | reload | Planner hint only, allocates nothing |
| `work_mem` | 4MB | `(R − shared_buffers) / (max_connections × 2-3)`, then raise per role/query | user | **Per sort/hash node, per backend, per parallel worker**; hashes get × `hash_mem_multiplier` (2.0 PG15+) |
| `maintenance_work_mem` | 64MB | 1-2 GB | user | Used per VACUUM/CREATE INDEX; × `autovacuum_max_workers` unless `autovacuum_work_mem` set |
| `random_page_cost` | 4.0 | 1.1 on SSD/NVMe/EBS | user | Too high → planner avoids index scans |
| `effective_io_concurrency` | 1 (16 PG18) | 200 on SSD | user | Bitmap heap prefetch |
| `wal_buffers` | -1 (= 1/32 of shared_buffers, max 16MB) | Leave -1 or 64MB on very write-heavy | restart | Rarely the bottleneck |
| `max_wal_size` | 1GB | 4-64 GB, sized so checkpoints are time-triggered | reload | Longer crash recovery |
| `checkpoint_timeout` | 5min | 15min | reload | Longer recovery |
| `autovacuum_vacuum_cost_limit` | -1 (200) | 1000-2000 on SSD | reload | Shared among workers |
| `autovacuum_max_workers` | 3 | 5-10 on many-table clusters | restart (pre-PG18) | Without higher cost_limit, each worker just gets slower |
| `max_parallel_workers_per_gather` | 2 | 2-4 OLTP, higher for analytics | user | Each worker has its own `work_mem` |
| `huge_pages` | try | `on` with OS hugepages configured for large `shared_buffers` | restart | Reduces page-table overhead |

**Applying changes:**

```sql
ALTER SYSTEM SET work_mem = '32MB';           -- writes postgresql.auto.conf (overrides postgresql.conf)
SELECT pg_reload_conf();                      -- sighup/user context take effect

SELECT name, setting, unit, context, source, pending_restart
FROM pg_settings WHERE name IN ('shared_buffers', 'work_mem', 'max_connections');

SELECT name FROM pg_settings WHERE pending_restart;      -- changed but needs restart
SELECT sourcefile, sourceline, name, error FROM pg_file_settings WHERE error IS NOT NULL;

ALTER SYSTEM RESET work_mem;                  -- remove the auto.conf override
```

| `pg_settings.context` | Takes effect |
|---|---|
| `internal` | Never (compile/initdb time) |
| `postmaster` | Server restart |
| `sighup` | Reload (`pg_reload_conf()`, `pg_ctl reload`, `SIGHUP`) |
| `superuser` / `user` | Reload, or `SET` per session / `ALTER ROLE ... SET` / `ALTER DATABASE ... SET` |
| `backend` / `superuser-backend` | New connections after reload |

> **Gotcha:** a global `work_mem = 1GB` "because one report was slow" is a classic OOM trigger — 200 connections × several hash nodes each can request hundreds of GB. Raise it per role or with `SET LOCAL` inside the reporting transaction.

---

## Monitoring

Incident runbooks (first five queries, per-symptom playbooks): [`deep-dives/postgresql-troubleshooting-playbook.deep-dive.md`](deep-dives/postgresql-troubleshooting-playbook.deep-dive.md).

| View | Shows | Version notes |
|---|---|---|
| `pg_stat_activity` | Sessions, state, waits, xact/query start | `backend_type` PG10+ |
| `pg_locks` | Held/awaited locks | `waitstart` PG14+ |
| `pg_stat_user_tables` / `_indexes` | Scans, tuples, dead tuples, last (auto)vacuum/analyze | `last_seq_scan`, `last_idx_scan` PG16+ |
| `pg_stat_database` | Commits, rollbacks, blks hit/read, temp files, deadlocks | Session stats PG14+ |
| `pg_stat_statements` | Per-normalized-query time, calls, rows, I/O | Extension; `total_exec_time` PG13+ (was `total_time`) |
| `pg_stat_replication` / `pg_replication_slots` | Lag, slot retention | `wal_status` PG13+ |
| `pg_stat_io` | I/O by backend type, object, context | PG16+ |
| `pg_stat_wal` | WAL records, FPIs, bytes | PG14+ |
| `pg_stat_checkpointer` | Checkpoint counts/timings | PG17+ (was in `pg_stat_bgwriter`) |
| `pg_stat_progress_*` | VACUUM, ANALYZE, CREATE INDEX, CLUSTER, COPY, basebackup | Various, PG12-14 |
| `pg_stat_archiver` | WAL archive success/failure | — |
| `pg_stat_database_conflicts` | Standby query cancellations by cause | Meaningful on standbys |

```sql
-- Long-running and idle-in-transaction sessions
SELECT pid, usename, application_name, state,
       now() - xact_start  AS xact_age,
       now() - query_start AS query_age,
       wait_event_type, wait_event, left(query, 100) AS query
FROM pg_stat_activity
WHERE backend_type = 'client backend'
  AND state <> 'idle'
  AND xact_start < now() - interval '5 minutes'
ORDER BY xact_start;

-- Blocking tree (pg_blocking_pids, PG9.6+): roots are blockers not blocked themselves
WITH RECURSIVE blk AS (
  SELECT pid, unnest(pg_blocking_pids(pid)) AS blocker
  FROM pg_stat_activity
  WHERE cardinality(pg_blocking_pids(pid)) > 0
),
tree AS (
  SELECT DISTINCT b.blocker AS pid, 0 AS depth, ARRAY[b.blocker] AS path
  FROM blk b
  WHERE b.blocker NOT IN (SELECT pid FROM blk)
  UNION ALL
  SELECT blk.pid, t.depth + 1, t.path || blk.pid
  FROM blk JOIN tree t ON blk.blocker = t.pid
  WHERE NOT blk.pid = ANY (t.path)
)
SELECT repeat('  ', t.depth) || t.pid AS pid_tree,
       a.usename, a.state, a.wait_event_type, a.wait_event,
       now() - a.xact_start AS xact_age, left(a.query, 60) AS query
FROM tree t JOIN pg_stat_activity a ON a.pid = t.pid
ORDER BY t.path;

-- Cache hit ratio per database (OLTP target > 99%)
SELECT datname,
       round(100.0 * blks_hit / nullif(blks_hit + blks_read, 0), 2) AS hit_pct,
       temp_files, pg_size_pretty(temp_bytes) AS temp_bytes, deadlocks
FROM pg_stat_database WHERE datname IS NOT NULL;

-- Dead-tuple bloat estimate (exact: CREATE EXTENSION pgstattuple; SELECT * FROM pgstattuple_approx('orders');)
SELECT relname, n_live_tup, n_dead_tup,
       round(100.0 * n_dead_tup / nullif(n_live_tup + n_dead_tup, 0), 1) AS dead_pct,
       pg_size_pretty(pg_total_relation_size(relid)) AS total_size,
       last_autovacuum
FROM pg_stat_user_tables ORDER BY n_dead_tup DESC LIMIT 20;

-- Top queries by total time
SELECT queryid, calls,
       round(total_exec_time::numeric, 0) AS total_ms,
       round(mean_exec_time::numeric, 2)  AS mean_ms,
       rows, shared_blks_read, left(query, 80) AS query
FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 20;

-- Replica side: replay delay (misleading on an idle primary — no new commits to replay)
SELECT pg_is_in_recovery(), now() - pg_last_xact_replay_timestamp() AS replay_delay;
```

`pg_cancel_backend(pid)` cancels the current query; `pg_terminate_backend(pid)` kills the session (rolls back its transaction).

**Alerting baseline:**

| Alert | Condition (starting threshold) | Why |
|---|---|---|
| Connections saturation | `numbackends / max_connections > 0.8` | "too many clients" next |
| Long transaction | Any `xact_age > 15min` (non-batch roles) | Bloat, lock pile-ups |
| Idle in transaction | Any > 5min | Same, plus pinned pool slots |
| Replication lag | Bytes > N GB or `replay_lag > 60s` | Failover data loss, stale reads |
| Inactive slot / retained WAL | `active = false` or retained > 20% of disk | Disk full |
| Archive failures | `failed_count` increasing | PITR broken, `pg_wal` growth |
| XID age | `age(datfrozenxid) > 1B` warn, `> 1.5B` page | Wraparound shutdown |
| Disk free | `< 20%` on data and WAL volumes | PANIC on full WAL volume |
| Deadlocks / rollbacks | Rate change vs baseline | App bugs, lock ordering |
| Checkpoint requested ratio | `requested / (requested + timed) > 0.2` | `max_wal_size` too small |

> **Gotcha:** `pg_stat_*` counters are cumulative since the last reset and per node — rates come from deltas between scrapes (postgres_exporter + Prometheus), and an index unused on the primary may be hot on a replica.

---

## Security

Broader IAM and secret handling: `11-security`, `18-identity-access`.

**Roles and privileges:**

- Users and groups are both roles; `LOGIN` makes a role a user. Grant via group roles, never to individuals.
- Built-in roles: `pg_read_all_data`, `pg_write_all_data` (PG14+), `pg_monitor`, `pg_signal_backend`, `pg_checkpoint` (PG15+), `pg_maintain` (PG17+).
- PG15+ revokes `CREATE` on schema `public` from `PUBLIC`; on older versions do it yourself.
- `ALTER DEFAULT PRIVILEGES` covers tables created later — otherwise new tables are invisible to read-only roles.

```sql
CREATE ROLE app_ro NOLOGIN;
GRANT CONNECT ON DATABASE app TO app_ro;
GRANT USAGE ON SCHEMA app TO app_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA app TO app_ro;
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA app GRANT SELECT ON TABLES TO app_ro;

CREATE ROLE reporting LOGIN IN ROLE app_ro;   -- set the password via \password, not in SQL history
REVOKE CREATE ON SCHEMA public FROM PUBLIC;   -- pre-PG15 clusters
```

**`pg_hba.conf`** — evaluated **top to bottom, first match wins**; no match = reject. Reload to apply.

```
# TYPE    DATABASE     USER        ADDRESS         METHOD
local     all          postgres                    peer
hostssl   replication  replicator  10.0.1.0/24     scram-sha-256
hostssl   app          app_rw      10.0.0.0/16     scram-sha-256
hostssl   all          all         10.0.0.0/8      cert
host      all          all         0.0.0.0/0       reject
```

| Method | Use | Note |
|---|---|---|
| `scram-sha-256` | Password auth default | Default `password_encryption` since PG14 |
| `md5` | Legacy | Accepts SCRAM-stored passwords too; MD5 passwords deprecated in PG18 |
| `peer` | Local socket, OS user = DB user | Admin access on the host |
| `cert` | TLS client certificate CN = role | Strong, no passwords |
| `ldap` / `radius` / `gss` | Central directory / Kerberos | `gss` for AD Kerberos |
| `trust` | No authentication | Never outside throwaway local dev |
| `reject` | Explicit deny | Put a catch-all at the bottom |

**TLS:** `ssl = on`, `ssl_cert_file`, `ssl_key_file`, `ssl_min_protocol_version = 'TLSv1.2'`; use `hostssl` lines so plain connections are refused; clients set `sslmode=verify-full` (anything weaker allows MITM).

**Row-level security:**

```sql
ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoices FORCE ROW LEVEL SECURITY;      -- apply to the table owner too
CREATE POLICY tenant_isolation ON invoices
  USING (tenant_id = current_setting('app.tenant_id')::bigint);

-- per transaction (safe under transaction pooling)
BEGIN;
SET LOCAL app.tenant_id = '42';
SELECT * FROM invoices;
COMMIT;
```

- Superusers and `BYPASSRLS` roles skip policies; owners skip unless `FORCE`.

**`SECURITY DEFINER` functions** run with the owner's privileges — an attacker who controls `search_path` can make them call a malicious function.

```sql
CREATE FUNCTION app.rotate_token(p_user bigint) RETURNS void
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$ UPDATE app.users SET token = gen_random_uuid() WHERE id = p_user $$;
REVOKE EXECUTE ON FUNCTION app.rotate_token(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.rotate_token(bigint) TO app_rw;
```

**Auditing:** `pgaudit` (`shared_preload_libraries`, `pgaudit.log = 'ddl, role, write'`) for session/object audit logs; `log_connections`, `log_disconnections`, `log_line_prefix = '%m [%p] %q%u@%d %h '`.

> **Gotcha:** `log_statement = 'all'` or `pgaudit.log = 'all'` writes bind parameters — passwords and personal data end up in logs. Scope audit classes, and review `log_min_duration_statement` output for secrets before shipping logs off-host.

---

## Extensions

| Extension | Purpose | Preload needed | Ops note |
|---|---|---|---|
| `pg_stat_statements` | Normalized per-query stats | Yes | Install everywhere; `pg_stat_statements.max` (5000) evicts on high query churn |
| `pgcrypto` | Hashing, symmetric/PGP encryption | No | `gen_random_uuid()` is core since PG13 |
| `PostGIS` | Geospatial types, GiST indexes | No | Major upgrades need matching PostGIS on both versions |
| `TimescaleDB` | Hypertables, compression, continuous aggregates | Yes | Version pinned to PG major; upgrade extension before PG |
| `pg_partman` | Partition creation/retention automation | Optional (`pg_partman_bgw`) | Or drive `run_maintenance_proc()` from `pg_cron` |
| `postgres_fdw` | Query remote PostgreSQL tables | No | Pushdown varies; credentials in user mappings |
| `pgvector` | Vector type, HNSW/IVFFlat ANN indexes | No | HNSW build is memory-heavy — raise `maintenance_work_mem` |
| `pg_repack` | Online table/index rebuild without long locks | No | Needs PK/unique key and ~2× table space |
| `pgaudit` | Audit logging | Yes | See [Security](#security) |
| `pg_cron` | In-database cron | Yes | Runs in one database (`cron.database_name`) |
| `amcheck` | B-tree/heap corruption checks | No | `pg_amcheck` CLI PG14+ |

```sql
-- postgresql.conf: shared_preload_libraries = 'pg_stat_statements,pgaudit'  (restart)
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
SELECT extname, extversion FROM pg_extension;
SELECT name, default_version, installed_version FROM pg_available_extensions WHERE installed_version IS NOT NULL;
ALTER EXTENSION pg_stat_statements UPDATE;
```

> **Gotcha:** extensions are the most common `pg_upgrade --check` failure — each one must exist in a compatible version for the new major. Inventory `pg_extension` across all databases before planning an upgrade, especially on managed services with a fixed allow-list.

---

## Upgrades

| | Minor (17.2 → 17.4) | Major (16 → 17) |
|---|---|---|
| On-disk format | Unchanged | Changes |
| Method | Install binaries, restart (replicas first, then switchover) | `pg_upgrade`, dump/restore, or logical replication |
| Downtime | One restart / one switchover | Minutes (`--link`) to hours (dump/restore) or near-zero (logical) |
| Risk | Low; read release notes for post-steps (e.g. REINDEX of affected indexes) | Extensions, planner changes, removed features |
| Cadence | Every quarterly release | Each major supported ~5 years |

**`pg_upgrade` modes:**

| Mode | Speed | Old cluster after start of new |
|---|---|---|
| copy (default) | Slow — copies every file | Intact; rollback = start old |
| `--link` | Seconds — hard links | **Unusable** once the new cluster starts (shared files modified) |
| `--clone` | Fast on reflink filesystems (XFS, Btrfs, APFS) | Intact |
| `--swap` (PG18+) | Fastest — moves directories | Unusable |

```bash
# Always run --check first; both clusters stopped
/usr/lib/postgresql/17/bin/pg_upgrade \
  --old-bindir=/usr/lib/postgresql/16/bin --new-bindir=/usr/lib/postgresql/17/bin \
  --old-datadir=/var/lib/postgresql/16/main --new-datadir=/var/lib/postgresql/17/main \
  --link --check

# After the real run and first start
vacuumdb --all --analyze-in-stages
```

- **Statistics** — before PG18 `pg_upgrade` does not carry planner statistics: the new cluster plans blind until ANALYZE finishes. PG18 carries most statistics; extended statistics still need ANALYZE (`vacuumdb --analyze-in-stages --missing-stats-only`).
- **Standbys** — after `--link`, standbys are rebuilt or upgraded with the documented `rsync --hard-links` procedure, not re-attached.
- **Logical replication path** — new-major cluster subscribes to the old; cut over when lag is zero:

```
old primary (16) --publication--> new cluster (17)
1. copy schema: pg_dump --schema-only | psql      4. stop writes / drain pool
2. CREATE SUBSCRIPTION (initial copy + stream)   5. sync sequences (setval)
3. wait for lag ~0, validate counts              6. repoint app, keep old for rollback
```

- **OS/glibc upgrade** is a hidden major change — collation changes (glibc 2.28) silently corrupt text indexes. Use ICU or reindex text indexes, check with `amcheck`.

> **Gotcha:** `--link` without a fallback is a one-way door. Take a backup or keep an untouched standby on the old version before running it, and rehearse the full sequence — including extension upgrades and ANALYZE time — on a production-size clone.

---

## Managed PostgreSQL & PostgreSQL on Kubernetes

RDS/Aurora internals: [`03-cloud-aws/deep-dives/rds-aurora-internals.deep-dive.md`](../03-cloud-aws/deep-dives/rds-aurora-internals.deep-dive.md). Kubernetes storage/StatefulSet basics: `06-kubernetes`.

**Managed services — what changes for the DBA:**

| Area | Self-managed | RDS for PostgreSQL | Aurora PostgreSQL |
|---|---|---|---|
| Superuser | Yes | No — `rds_superuser` | No — `rds_superuser` |
| Config | `postgresql.conf` | Parameter groups (static params need reboot) | Cluster + instance parameter groups |
| Storage | Your disks | EBS; storage autoscaling optional | Shared distributed storage, 6 copies across 3 AZs |
| HA | Patroni etc. | Multi-AZ standby (not readable) or Multi-AZ DB cluster (readable standbys) | Readers on shared storage; failover promotes a reader |
| Replica lag | WAL replay | WAL replay (seconds possible) | Typically low (cache invalidation, no data copy) |
| Backups/PITR | Your tooling | Automated snapshots + WAL, PITR to a new instance | Continuous to S3, PITR to a new cluster |
| Major upgrade | `pg_upgrade` | In-place (uses `pg_upgrade`) or blue/green deployment | Same |
| Extensions | Anything | Fixed allow-list per version | Fixed allow-list per version |

- Still your problem on managed: autovacuum tuning, bloat, XID wraparound, slots, indexes, query plans, connection counts (RDS Proxy is the managed pooler).
- `pg_hba.conf` is not editable — network access is controlled by security groups and `rds.force_ssl`.

**Kubernetes operators:**

| | CloudNativePG | Zalando postgres-operator | Crunchy PGO |
|---|---|---|---|
| HA engine | Own instance manager, Kubernetes API as source of truth | Patroni (Spilo image) | Patroni |
| Backups | Barman Cloud to object storage (plugin model in newer releases) | WAL-G / WAL-E | pgBackRest |
| Pooling | `Pooler` CRD (PgBouncer) | Built-in PgBouncer option | PgBouncer sidecar/deployment |
| Pods | Pods + PVCs managed directly (no StatefulSet) | StatefulSet | StatefulSet |
| Fit | Kubernetes-native, CNCF project | Mature, large fleets | Enterprise features, pgBackRest depth |

- **Storage** — use local NVMe or high-IOPS block storage with `volumeBindingMode: WaitForFirstConsumer`; network storage latency becomes commit latency.
- **Scheduling** — pod anti-affinity across nodes/zones, PodDisruptionBudgets so drains don't evict the primary and replica together.
- **Memory** — set requests = limits for Guaranteed QoS; cgroup OOM kill of a backend restarts the instance like a host OOM.
- **Upgrades** — operators handle minors by rolling restart + switchover; majors vary (CloudNativePG supports offline in-place major upgrade in recent versions; otherwise import/logical replication).

> **Gotcha:** on Kubernetes the failure domains multiply — PVC zone pinning, node drains, and operator bugs. Test node drain, zone loss, and backup restore on the operator version you run before trusting it with production data.

---

## Common Production Failure Patterns

Per-symptom runbooks: [`deep-dives/postgresql-troubleshooting-playbook.deep-dive.md`](deep-dives/postgresql-troubleshooting-playbook.deep-dive.md). Locking-safe schema changes: [`deep-dives/lock-contention-and-zero-downtime-migrations.deep-dive.md`](deep-dives/lock-contention-and-zero-downtime-migrations.deep-dive.md).

| Symptom | Likely cause | First check | Fix |
|---|---|---|---|
| `FATAL: sorry, too many clients already` | No pooler, connection leak, slow queries holding connections | `pg_stat_activity` grouped by `state`, `application_name` | PgBouncer, timeouts, fix leak — not a bigger `max_connections` |
| All queries on a table hang after a deploy | DDL waiting for `ACCESS EXCLUSIVE` queues every later query behind it | Blocking tree query | `lock_timeout` on migrations, retry loop |
| Primary disk full | Inactive slot, failing archiver, huge temp files | `pg_replication_slots`, `pg_stat_archiver`, `temp_bytes` | Drop slot / fix archiving / cap `temp_file_limit` |
| Table and indexes keep growing | Long transaction or slot pins xmin; autovacuum too slow | xmin-horizon query, `n_dead_tup` | Kill holder, per-table autovacuum settings, `pg_repack` |
| `database is not accepting commands that assign new transaction IDs` | XID wraparound protection | `age(datfrozenxid)` | Remove xmin holders, plain `VACUUM (VERBOSE)` (not `FULL`/`FREEZE`) the oldest tables |
| Sudden plan regression | Stale stats, generic plan, parameter skew | `EXPLAIN (ANALYZE, BUFFERS)` estimate vs actual | ANALYZE, extended stats, `plan_cache_mode` |
| Whole cluster restarts randomly | OOM killer on a backend | `dmesg`, server log `terminated by signal 9` | `work_mem` budget, overcommit settings, memory limits |
| Replica queries cancelled | Hot standby conflicts | `pg_stat_database_conflicts` | Dedicated reporting replica with feedback or higher delay |
| Replica lag grows only under load | Single-threaded replay, I/O-bound standby, long standby queries | `pg_stat_replication` lags, standby I/O | Faster standby storage, reduce FPIs (longer checkpoints) |
| Writes slow after an index migration | Leftover `INVALID` index from failed CIC | `pg_index WHERE NOT indisvalid` | `DROP INDEX CONCURRENTLY`, rebuild |
| Slow after major upgrade | No statistics yet | `last_analyze` null | `vacuumdb --all --analyze-in-stages` |
| Two primaries after network blip | Failover without fencing | Timelines on both nodes | Fence, pick winner, `pg_rewind` the loser |

**Safe DDL checklist** (details in the lock-contention deep-dive):

- Set `lock_timeout` (e.g. `3s`) and retry, so a blocked DDL never queues traffic behind it.
- `ADD COLUMN` with a constant default is metadata-only since PG11; a volatile default (`now()` per row, `random()`) rewrites the table.
- Add constraints as `NOT VALID`, then `VALIDATE CONSTRAINT` (weaker lock, scans without blocking writes).
- Changing a column type usually rewrites the table — use add-new-column + backfill in batches + swap.
- Indexes always `CONCURRENTLY`; check `indisvalid` afterwards.

```sql
SET lock_timeout = '3s';
ALTER TABLE orders ADD CONSTRAINT orders_customer_fk
  FOREIGN KEY (customer_id) REFERENCES customers (id) NOT VALID;
ALTER TABLE orders VALIDATE CONSTRAINT orders_customer_fk;
```

> **Gotcha:** most PostgreSQL outages are self-inflicted by a routine operation — a migration without `lock_timeout`, a forgotten slot, a global `work_mem` bump, an untested failover. Guardrails (timeouts, slot caps, alerting on xmin age) prevent more incidents than any tuning.
