# Deep Dive: Lock Contention & Zero-Downtime Migrations

PostgreSQL's lock modes and conflict matrix, the lock-queue behaviour that turns a one-millisecond DDL into a full-table outage, and a per-operation migration safety reference.

> **Key insight:** the danger of a DDL statement is almost never how long it runs. It is how long it *waits*, and what piles up behind it while it waits. An `ALTER TABLE` that would execute in 0.3 ms can take a table offline for 40 minutes.

---

## Table-Level Lock Modes

Eight modes, from weakest to strongest. The names are historical and misleading — `ROW EXCLUSIVE` is a *table*-level lock, and `SHARE UPDATE EXCLUSIVE` is weaker than `SHARE`.

| Mode | Acquired by |
|---|---|
| **ACCESS SHARE** | `SELECT` |
| **ROW SHARE** | `SELECT ... FOR UPDATE / FOR SHARE / FOR NO KEY UPDATE / FOR KEY SHARE` |
| **ROW EXCLUSIVE** | `INSERT`, `UPDATE`, `DELETE`, `MERGE`, `COPY ... FROM` |
| **SHARE UPDATE EXCLUSIVE** | `VACUUM` (non-FULL), `ANALYZE`, `CREATE INDEX CONCURRENTLY`, `REINDEX CONCURRENTLY`, `CREATE STATISTICS`, most `ALTER TABLE ... SET (storage param)`, `ALTER TABLE ... VALIDATE CONSTRAINT`, `ALTER TABLE DETACH PARTITION CONCURRENTLY` |
| **SHARE** | `CREATE INDEX` (non-concurrent) |
| **SHARE ROW EXCLUSIVE** | `CREATE TRIGGER`, `ALTER TABLE ... ADD FOREIGN KEY` (on **both** the altered and the referenced table), some `ALTER TABLE` forms |
| **EXCLUSIVE** | `REFRESH MATERIALIZED VIEW CONCURRENTLY` |
| **ACCESS EXCLUSIVE** | `DROP TABLE`, `TRUNCATE`, `REINDEX`, `CLUSTER`, `VACUUM FULL`, `ALTER TABLE` (most forms), `LOCK TABLE` default |

### The conflict matrix

`X` = conflicts (the requester must wait). Blank = compatible.

| Held ↓ \ Requested → | ACCESS SHARE | ROW SHARE | ROW EXCL | SHARE UPD EXCL | SHARE | SHARE ROW EXCL | EXCL | ACCESS EXCL |
|---|---|---|---|---|---|---|---|---|
| **ACCESS SHARE** | | | | | | | | **X** |
| **ROW SHARE** | | | | | | | **X** | **X** |
| **ROW EXCLUSIVE** | | | | | **X** | **X** | **X** | **X** |
| **SHARE UPDATE EXCLUSIVE** | | | | **X** | **X** | **X** | **X** | **X** |
| **SHARE** | | | **X** | **X** | | **X** | **X** | **X** |
| **SHARE ROW EXCLUSIVE** | | | **X** | **X** | **X** | **X** | **X** | **X** |
| **EXCLUSIVE** | | **X** | **X** | **X** | **X** | **X** | **X** | **X** |
| **ACCESS EXCLUSIVE** | **X** | **X** | **X** | **X** | **X** | **X** | **X** | **X** |

Three readings that matter operationally:

- **ACCESS EXCLUSIVE conflicts with everything, including plain `SELECT`.** This is the only mode that blocks readers.
- **SHARE UPDATE EXCLUSIVE is self-conflicting** — two `VACUUM`s, or a `VACUUM` and a `CREATE INDEX CONCURRENTLY`, serialise against each other on the same table.
- **ROW EXCLUSIVE does not conflict with itself** — concurrent writers never block each other at the *table* level; row-level locks handle that separately.

**Gotcha:** all locks are held until the **end of the transaction**, never released early. `BEGIN; ALTER TABLE t ADD COLUMN x int; <10 minutes of other work>; COMMIT;` holds `ACCESS EXCLUSIVE` on `t` for the full 10 minutes, even though the DDL itself took 1 ms. Migration tools that wrap an entire changeset in one transaction do exactly this.

---

## The Lock Queue Problem

This is the single most important operational fact about PostgreSQL locking.

**PostgreSQL's lock manager is fair and ordered.** A waiting request blocks all *later* requests that conflict with it, even if those later requests would be compatible with the currently-held lock.

```
 t=0    Session A: SELECT ... FROM orders;        -> ACCESS SHARE granted
                   (a reporting query, runs 40 min)

 t=5s   Session B: ALTER TABLE orders ADD COLUMN notes text;
                   -> wants ACCESS EXCLUSIVE
                   -> conflicts with A's ACCESS SHARE
                   -> ENTERS THE QUEUE, waits

 t=6s   Session C: SELECT id FROM orders WHERE id = 42;
                   -> wants ACCESS SHARE
                   -> compatible with A!  but NOT with B, which is AHEAD in the queue
                   -> BLOCKED behind B

 t=6s.. Sessions D..Z, the entire connection pool, every query touching `orders`
                   -> all queue behind B


  LOCK QUEUE on `orders`:
  +--------------------------------------------------------------+
  | GRANTED:  A (ACCESS SHARE)                                    |
  | WAITING:  B (ACCESS EXCLUSIVE)  <-- the plug                  |
  |           C (ACCESS SHARE)                                    |
  |           D (ROW EXCLUSIVE)                                   |
  |           ... 300 more ...                                    |
  +--------------------------------------------------------------+
         Nothing moves until A finishes, 40 minutes from now.
```

| Consequence | Detail |
|---|---|
| **One slow query + one DDL = total table outage** | Neither alone causes a problem |
| **Connection pool exhaustion follows within seconds** | Every blocked query holds a connection. `too many clients already` arrives next |
| **The DDL looks innocent in the migration log** | It never executed; it waited, then the deploy timed out |
| **Cancelling the DDL fixes it instantly** | The queue drains the moment the plug is removed |

**The mitigation: `lock_timeout` plus a retry loop.**

```sql
-- Never run DDL without this.
SET lock_timeout = '3s';
ALTER TABLE orders ADD COLUMN notes text;
-- ERROR:  canceling statement due to lock timeout
```

With a 3-second timeout, the worst case is a 3-second stall for the rest of the workload instead of 40 minutes. Then retry:

```sql
DO $$
DECLARE
  attempt int := 0;
  max_attempts int := 50;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      SET LOCAL lock_timeout = '2s';
      ALTER TABLE orders ADD COLUMN notes text;
      RAISE NOTICE 'succeeded on attempt %', attempt;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt >= max_attempts THEN
        RAISE EXCEPTION 'could not acquire lock after % attempts', attempt;
      END IF;
      RAISE NOTICE 'attempt % blocked, retrying', attempt;
      PERFORM pg_sleep(3);
    END;
  END LOOP;
END $$;
```

| Parameter | Role | Recommended for migrations |
|---|---|---|
| `lock_timeout` | Max time waiting for **a lock** | `2s`–`5s` |
| `statement_timeout` | Max time for the **whole statement**, including execution | Set high or `0` for long DDL like `CREATE INDEX`; **never** combine a short one with `CREATE INDEX` |
| `idle_in_transaction_session_timeout` | Kills sessions idle inside a transaction | `60s` globally; prevents the "plug" scenario from the other side |
| `deadlock_timeout` | How long before deadlock detection runs (also governs `log_lock_waits`) | `1s` default; leave it |
| `log_lock_waits` | Logs any wait exceeding `deadlock_timeout` | **`on`** — this is how you find these incidents after the fact |

**Gotcha:** `statement_timeout` applies to `CREATE INDEX CONCURRENTLY` too. A global `statement_timeout = '30s'` from a `postgresql.conf` or role default will kill a 2-hour index build 30 seconds in, leaving an invalid index behind. Explicitly `SET statement_timeout = 0` (and `lock_timeout` to something small) in index-building sessions.

---

## The Blocking-Tree Diagnostic Query

`pg_blocking_pids(pid)` returns the array of PIDs directly blocking that backend — build everything on top of it rather than joining `pg_locks` to itself.

```sql
-- Who is blocking whom, and for how long.
SELECT
  a.pid,
  pg_blocking_pids(a.pid)                  AS blocked_by,
  a.state,
  a.wait_event_type || ':' || a.wait_event AS waiting_on,
  now() - a.query_start                    AS query_age,
  now() - a.xact_start                     AS xact_age,
  a.usename, a.application_name, a.client_addr,
  left(regexp_replace(a.query, '\s+', ' ', 'g'), 100) AS query
FROM pg_stat_activity a
WHERE cardinality(pg_blocking_pids(a.pid)) > 0
   OR a.pid IN (SELECT unnest(pg_blocking_pids(x.pid)) FROM pg_stat_activity x)
ORDER BY xact_age DESC NULLS LAST;
```

```sql
-- Which relation, which mode, granted or not.
SELECT l.pid, l.locktype, l.relation::regclass AS rel, l.mode, l.granted,
       a.state, now() - a.query_start AS age, left(a.query, 60) AS query
FROM pg_locks l
JOIN pg_stat_activity a USING (pid)
WHERE l.relation IS NOT NULL
ORDER BY l.relation, l.granted DESC, age DESC;
```

```sql
-- The root blockers: sessions that block others but are themselves blocked by nobody.
SELECT b.pid, b.state, now() - b.xact_start AS xact_age,
       count(*) AS sessions_blocked,
       left(regexp_replace(b.query, '\s+', ' ', 'g'), 80) AS query
FROM pg_stat_activity a
CROSS JOIN LATERAL unnest(pg_blocking_pids(a.pid)) AS blocker(pid)
JOIN pg_stat_activity b ON b.pid = blocker.pid
WHERE cardinality(pg_blocking_pids(b.pid)) = 0
GROUP BY b.pid, b.state, b.xact_start, b.query
ORDER BY sessions_blocked DESC;
```

**Intervention (mutating — confirm the target first):**

```sql
SELECT pg_cancel_backend(28841);      -- cancel the query, keep the session. Try this first.
SELECT pg_terminate_backend(28841);   -- kill the session. Use if cancel does nothing.
```

**Gotcha:** `pg_cancel_backend()` does nothing to a session in state `idle in transaction` — there is no running query to cancel. Only `pg_terminate_backend()` removes it. Operators frequently cancel repeatedly, see no change, and conclude the lock system is broken.

---

## Migration Safety Reference

Assume PostgreSQL 12+ unless noted. "Safe" means: acquires its lock briefly and does no table rewrite or full scan while holding a blocking lock.

| Operation | Lock taken | Safe? | Why / safe alternative |
|---|---|---|---|
| `ADD COLUMN col type` (nullable, no default) | ACCESS EXCL, instant | **Safe** | Catalog-only since forever |
| `ADD COLUMN col type DEFAULT <constant>` | ACCESS EXCL, instant | **Safe (PG11+)** | PG11 stores the default in `pg_attribute.attmissingval`; existing rows are not touched. **PG ≤10: full table rewrite** |
| `ADD COLUMN col type DEFAULT now()` / `gen_random_uuid()` | ACCESS EXCL, **full rewrite** | **UNSAFE** | Volatile default must be evaluated per row. Alternative: add nullable → backfill in batches → `SET DEFAULT` → `SET NOT NULL` via CHECK |
| `ADD COLUMN col type NOT NULL` (no default) | ACCESS EXCL | **UNSAFE** (fails on a non-empty table) | Add nullable, backfill, then the CHECK trick below |
| `ADD COLUMN ... GENERATED ALWAYS AS (...) STORED` | ACCESS EXCL, **full rewrite** | **UNSAFE** | No online alternative; use a trigger-maintained plain column |
| `DROP COLUMN` | ACCESS EXCL, instant | **Safe** | Catalog-only; the column is marked dropped, space is reclaimed lazily by subsequent updates/VACUUM |
| `ALTER COLUMN TYPE` (e.g. `int` → `bigint`) | ACCESS EXCL, **full rewrite + all indexes rebuilt** | **UNSAFE** | The classic outage. See the safe procedure below |
| `ALTER COLUMN TYPE varchar(50)` → `varchar(100)` | ACCESS EXCL, instant | **Safe (PG9.2+)** | Widening a varchar limit, or `varchar(n)`→`text`, needs no rewrite |
| `ALTER COLUMN TYPE numeric(10,2)` → `numeric(12,2)` | ACCESS EXCL, instant | **Safe** | Increasing precision only, same scale |
| `ALTER COLUMN SET DEFAULT` / `DROP DEFAULT` | ACCESS EXCL, instant | **Safe** | Catalog-only |
| `ALTER COLUMN DROP NOT NULL` | ACCESS EXCL, instant | **Safe** | Catalog-only |
| `ALTER COLUMN SET NOT NULL` | ACCESS EXCL + **full table scan while holding it** | **UNSAFE** on large tables | **PG12+:** add a `CHECK (col IS NOT NULL) NOT VALID`, `VALIDATE`, then `SET NOT NULL` — the planner proves it from the validated CHECK and skips the scan |
| `ADD CONSTRAINT ... CHECK (...)` | ACCESS EXCL + **full scan** | **UNSAFE** | Two-step: `ADD CONSTRAINT ... NOT VALID` (instant), then `VALIDATE CONSTRAINT` (SHARE UPDATE EXCL, scans without blocking writes) |
| `ADD CONSTRAINT ... FOREIGN KEY` | SHARE ROW EXCL on child **and** parent (writes blocked, reads not) + full scan | **UNSAFE** | Same two-step: `NOT VALID` then `VALIDATE CONSTRAINT` |
| `ADD CONSTRAINT ... UNIQUE` / `PRIMARY KEY` | ACCESS EXCL + builds an index | **UNSAFE** | `CREATE UNIQUE INDEX CONCURRENTLY idx; ALTER TABLE t ADD CONSTRAINT c UNIQUE USING INDEX idx;` — the second step is instant |
| `VALIDATE CONSTRAINT` | SHARE UPDATE EXCL | **Safe** | Full scan, but readers *and writers* continue |
| `CREATE INDEX` | **SHARE** — blocks all writes for the whole build | **UNSAFE** | `CREATE INDEX CONCURRENTLY` |
| `CREATE INDEX CONCURRENTLY` | SHARE UPDATE EXCL | **Safe** | 2 table scans + waits for all older transactions. Cannot run in a transaction block. Can leave an invalid index on failure |
| `DROP INDEX` | ACCESS EXCL, instant | Mostly safe | `DROP INDEX CONCURRENTLY` avoids even that brief lock |
| `REINDEX INDEX` | ACCESS EXCL for the duration | **UNSAFE** | `REINDEX INDEX CONCURRENTLY` (PG12+) |
| `RENAME TABLE` / `RENAME COLUMN` | ACCESS EXCL, instant | **Safe locking, UNSAFE deploy** | The lock is instant; the problem is application code referring to the old name. Use expand/contract |
| `ALTER TABLE ... SET (fillfactor = n)` | SHARE UPDATE EXCL | **Safe** | Only affects future pages until a rewrite |
| `ALTER TABLE ... SET LOGGED / UNLOGGED` | ACCESS EXCL, **full rewrite** | **UNSAFE** | |
| `CLUSTER` / `VACUUM FULL` | ACCESS EXCL, full rewrite | **UNSAFE** | `pg_repack` |
| `TRUNCATE` | ACCESS EXCL, instant | Safe lock, destructive | Still blocks readers momentarily |
| `ATTACH PARTITION` | SHARE UPDATE EXCL on parent (PG12+) + scan of the new partition | Mostly safe | Add a matching `CHECK ... NOT VALID` + `VALIDATE` on the partition first to skip the scan |
| `DETACH PARTITION CONCURRENTLY` | SHARE UPDATE EXCL (PG14+) | **Safe** | Plain `DETACH` takes ACCESS EXCL |
| `CREATE TRIGGER` | SHARE ROW EXCLUSIVE | Blocks writes, not reads | Brief; acceptable with `lock_timeout` |
| `ADD COLUMN` to a table with many inheritors/partitions | ACCESS EXCL on **every** partition | **UNSAFE at scale** | Locks are taken on all partitions in one transaction; with 500 partitions this is a long, wide lock |

**Gotcha:** "safe" in this table means *lock*-safe. `DROP COLUMN` is lock-safe and still breaks every application instance still issuing `SELECT col FROM t`. Lock safety and deploy safety are orthogonal; both need the expand/contract pattern.

---

## The Safe Patterns

### `SET NOT NULL` without a blocking scan (PG12+)

```sql
-- 1. Instant: records the constraint without validating it.
ALTER TABLE orders ADD CONSTRAINT orders_tenant_id_not_null
  CHECK (tenant_id IS NOT NULL) NOT VALID;

-- 2. SHARE UPDATE EXCLUSIVE: scans the table, readers and writers continue.
ALTER TABLE orders VALIDATE CONSTRAINT orders_tenant_id_not_null;

-- 3. Instant: the planner proves NOT NULL from the validated CHECK, no scan.
SET lock_timeout = '3s';
ALTER TABLE orders ALTER COLUMN tenant_id SET NOT NULL;

-- 4. Optional: the CHECK is now redundant.
ALTER TABLE orders DROP CONSTRAINT orders_tenant_id_not_null;
```

### `int` → `bigint` on a live table (the expand/contract rewrite)

```sql
-- 1. New column, nullable, no default. Instant.
ALTER TABLE events ADD COLUMN id_new bigint;

-- 2. Keep it in sync for new/changed rows.
CREATE OR REPLACE FUNCTION events_sync_id_new() RETURNS trigger
LANGUAGE plpgsql AS $$ BEGIN NEW.id_new := NEW.id; RETURN NEW; END $$;

CREATE TRIGGER trg_events_sync_id_new
  BEFORE INSERT OR UPDATE ON events
  FOR EACH ROW EXECUTE FUNCTION events_sync_id_new();

-- 3. Backfill in bounded batches, committing each one.
DO $$
DECLARE rows_done int;
BEGIN
  LOOP
    UPDATE events SET id_new = id
    WHERE id IN (SELECT id FROM events WHERE id_new IS NULL LIMIT 10000);
    GET DIAGNOSTICS rows_done = ROW_COUNT;
    EXIT WHEN rows_done = 0;
    COMMIT;                      -- PG11+ allows COMMIT inside a DO block
    PERFORM pg_sleep(0.05);      -- let autovacuum and replicas breathe
  END LOOP;
END $$;

-- 4. Constraints and index, all online.
ALTER TABLE events ADD CONSTRAINT events_id_new_nn CHECK (id_new IS NOT NULL) NOT VALID;
ALTER TABLE events VALIDATE CONSTRAINT events_id_new_nn;
CREATE UNIQUE INDEX CONCURRENTLY events_pkey_new ON events (id_new);

-- 5. The swap: one short transaction, with a lock timeout.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE events ALTER COLUMN id_new SET NOT NULL;
ALTER TABLE events DROP CONSTRAINT events_pkey;
ALTER TABLE events ADD CONSTRAINT events_pkey PRIMARY KEY USING INDEX events_pkey_new;
ALTER TABLE events RENAME COLUMN id TO id_old;
ALTER TABLE events RENAME COLUMN id_new TO id;
-- The default stays with the old column: move it (serial column shown).
ALTER TABLE events ALTER COLUMN id_old DROP DEFAULT, ALTER COLUMN id_old DROP NOT NULL;
ALTER SEQUENCE events_id_seq AS bigint OWNED BY events.id;
ALTER TABLE events ALTER COLUMN id SET DEFAULT nextval('events_id_seq');
-- Identity column instead: DROP IDENTITY and DROP NOT NULL on id_old, then
-- ADD GENERATED BY DEFAULT AS IDENTITY on id and setval() past max(id).
DROP TRIGGER trg_events_sync_id_new ON events;
COMMIT;

-- 6. Later, after the application is confirmed healthy:
ALTER TABLE events DROP COLUMN id_old;
```

### Expand/contract for a rename

| Phase | Database | Application |
|---|---|---|
| **Expand** | `ADD COLUMN new_name`; trigger syncs `old_name` ↔ `new_name` | Deploy code that writes both, reads `old_name` |
| **Migrate** | Backfill `new_name` in batches | — |
| **Switch** | — | Deploy code that reads `new_name`, still writes both |
| **Contract** | Drop trigger, `DROP COLUMN old_name` | Deploy code that only uses `new_name` |

**Gotcha:** the backfill loop above must `COMMIT` per batch. A single `UPDATE events SET id_new = id` on a 400 M-row table holds `ROW EXCLUSIVE` for hours, generates hundreds of GB of WAL in one transaction, pins the xmin horizon (blocking VACUUM cluster-wide), and cannot be cancelled without a full rollback that takes nearly as long. Batched commits are not a nicety.

---

## Worked Example: An `ALTER TABLE` Takes Down the Payments API

**Environment:** PostgreSQL 15, `payments` database, `transactions` table (218 GB, 1.4 B rows), PgBouncer in transaction mode with `max_client_conn = 4000`, `default_pool_size = 80`, PostgreSQL `max_connections = 200`.

**Deploy at 14:02 Asia/Manila** runs a Flyway migration:

```sql
ALTER TABLE transactions ADD COLUMN settlement_ref text;
```

### 14:02:41 — symptoms

- API p99 goes from 24 ms to timeout (30 s) across **every** endpoint touching `transactions`.
- PgBouncer `SHOW POOLS` shows `cl_waiting = 3817`, `sv_active = 80`.
- CPU on the database host: **4%**. I/O wait: **0.1%**. The database is doing nothing.
- No slow-query alerts — the queries never *start*.

> A database at 4% CPU with a completely stalled application is the signature of lock contention, not resource exhaustion. That single observation should route the investigation immediately.

### 14:04:12 — the blocking tree

```sql
SELECT a.pid, pg_blocking_pids(a.pid) AS blocked_by, a.state,
       a.wait_event_type || ':' || a.wait_event AS waiting,
       now() - a.xact_start AS xact_age,
       left(regexp_replace(a.query,'\s+',' ','g'), 70) AS query
FROM pg_stat_activity a
WHERE a.datname = 'payments' AND a.backend_type = 'client backend'
ORDER BY xact_age DESC NULLS LAST LIMIT 10;
```

```
  pid  | blocked_by | state  |    waiting     |    xact_age     |                query
-------+------------+--------+----------------+-----------------+--------------------------------------
 18422 | {}         | active |                | 00:52:17.882104 | SELECT t.merchant_id, sum(t.amount) F
 31904 | {18422}    | active | Lock:relation  | 00:01:31.004112 | ALTER TABLE transactions ADD COLUMN s
 32011 | {31904}    | active | Lock:relation  | 00:01:29.771203 | SELECT * FROM transactions WHERE id =
 32014 | {31904}    | active | Lock:relation  | 00:01:29.664881 | SELECT * FROM transactions WHERE id =
 32019 | {31904}    | active | Lock:relation  | 00:01:29.441028 | INSERT INTO transactions (id, amount,
 32022 | {31904}    | active | Lock:relation  | 00:01:28.998712 | SELECT status FROM transactions WHERE
 ...   (194 more rows, all blocked_by {31904})
```

```sql
SELECT l.pid, l.mode, l.granted, l.relation::regclass
FROM pg_locks l WHERE l.relation = 'transactions'::regclass
ORDER BY l.granted DESC, l.pid;
```

```
  pid  |        mode         | granted |   relation
-------+---------------------+---------+--------------
 18422 | AccessShareLock     | t       | transactions    <- the root blocker
 31904 | AccessExclusiveLock | f       | transactions    <- the plug
 32011 | AccessShareLock     | f       | transactions
 32014 | AccessShareLock     | f       | transactions
 ... 194 more, all granted = f
```

**CONFIRMED.** The chain is exactly the queue scenario:

```
  18422  monthly merchant settlement report, started 13:12, ACCESS SHARE, GRANTED
     ^
  31904  the migration, ACCESS EXCLUSIVE, WAITING  <-- blocks everything behind it
     ^
  196 application queries, ACCESS SHARE / ROW EXCLUSIVE, all WAITING
     ^
  3817 PgBouncer clients queued behind those 196 server connections
```

- Session 18422 would have been compatible with every one of the 196 blocked queries.
- The migration itself would execute in **under a millisecond** — `ADD COLUMN` with no default is catalog-only on PG15.
- The outage is caused entirely by *ordering*, not by work.

### 14:05:03 — resolution

```sql
-- Remove the plug. The 196 queries behind it drain immediately.
SELECT pg_cancel_backend(31904);
```

```
-- 14:05:04  cl_waiting: 3817 -> 112
-- 14:05:06  cl_waiting: 0, API p99 back to 26 ms
```

Total outage: **2 minutes 23 seconds**. The report (18422) was left running; it finished at 14:19 of its own accord.

### The rewritten migration

```sql
-- Flyway: V0042__add_settlement_ref.sql
-- Run OUTSIDE a transaction (flyway: executeInTransaction=false) so that each
-- retry releases cleanly and no other DDL shares the lock window.

DO $$
DECLARE attempt int := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      SET LOCAL lock_timeout = '2s';
      -- statement_timeout set here cannot bound this: its timer starts with the DO.
      ALTER TABLE transactions ADD COLUMN settlement_ref text;
      RAISE NOTICE 'applied on attempt %', attempt;
      EXIT;
    EXCEPTION
      WHEN lock_not_available THEN
        IF attempt >= 40 THEN
          RAISE EXCEPTION 'could not acquire ACCESS EXCLUSIVE on transactions after % attempts; '
                          'a long-running transaction is holding it', attempt;
        END IF;
        PERFORM pg_sleep(5);
      WHEN duplicate_column THEN
        RAISE NOTICE 'column already exists, nothing to do';
        EXIT;
    END;
  END LOOP;
END $$;
```

With `lock_timeout = '2s'`, the worst case per attempt is a 2-second stall of the table. Over 40 attempts spread across ~4 minutes, the application sees 2-second latency blips rather than a hard outage, and the migration either succeeds in a gap between long queries or fails loudly with an actionable message.

### Preventive controls added

```sql
-- 1. Nothing may sit idle in a transaction holding locks.
ALTER SYSTEM SET idle_in_transaction_session_timeout = '60s';

-- 2. Reporting workloads get a hard ceiling and are steered to the replica.
ALTER ROLE reporting SET statement_timeout = '300s';
ALTER ROLE reporting SET default_transaction_read_only = on;

-- 3. Make these incidents visible in the log next time.
ALTER SYSTEM SET log_lock_waits = on;
ALTER SYSTEM SET deadlock_timeout = '1s';
ALTER SYSTEM SET log_min_duration_statement = '1s';

SELECT pg_reload_conf();
```

```yaml
# 4. CI gate: fail the pipeline on unguarded DDL.
#    squawk (https://squawkhq.com) lints migration SQL for exactly these patterns.
migration-lint:
  script:
    - squawk --exclude=prefer-text-field db/migrations/*.sql
  rules:
    - changes: [db/migrations/**]
```

| Metric | This incident | With the rewritten migration |
|---|---|---|
| Max table stall | 143 s | 2 s per attempt |
| Blocked application queries | 196 (all of them) | ≤ a few per attempt |
| PgBouncer queued clients peak | 3,817 | < 50 |
| Failed API requests | ~41,000 | 0 |
| Migration outcome | Cancelled, re-run manually at 22:00 | Applied at 14:06, attempt 3 |

> **Key insight:** the fix was not "run migrations at night" and not "make the report faster". Both are useful, neither is reliable — there will always be some long transaction eventually. `lock_timeout` is the only control that makes the *worst case* bounded, and it is one line.

> **Gotcha:** `lock_timeout` protects against the DDL *waiting* — not against DDL that acquires its lock instantly and then holds it for a long time doing real work.
>
> | DDL category | Example | Control |
> |---|---|---|
> | Waits for the lock | Any DDL queued behind a long transaction | `lock_timeout` bounds it |
> | Holds the lock while working | `ALTER COLUMN TYPE` on a 200 GB table grabs `ACCESS EXCLUSIVE` in microseconds and holds it for 90 minutes while it rewrites | Don't run it — use the expand/contract procedure above |
>
> Know which category each statement falls into before scheduling it.

---

## Cross-References

- `index-internals-btree-gin-brin.deep-dive.md` — `CREATE INDEX CONCURRENTLY` mechanics and the invalid-index aftermath.
- `mvcc-and-vacuum-internals.deep-dive.md` — why batched backfills matter for the xmin horizon; `SHARE UPDATE EXCLUSIVE` and VACUUM.
- `postgresql-troubleshooting-playbook.deep-dive.md` — the blocking-chain and idle-in-transaction symptom entries.
- `../../12-databases-storage/deep-dives/connection-pooling-internals.deep-dive.md` — why a lock queue becomes a pool-exhaustion outage so fast.
