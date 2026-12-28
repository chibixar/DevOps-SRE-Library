# Interview: PostgreSQL & Database Administration

Tap a question to reveal the answer. Say your answer out loud first.

Source: [`postgresql.md`](../24-postgresql/postgresql.md)

---

## Warm-up

> [!question]- 1. Describe the PostgreSQL process architecture.
> PostgreSQL is multi-process, not multi-threaded. A supervisor process, the postmaster, forks one backend per client connection and runs a set of auxiliary processes. All of them share one shared memory segment.
>
> - **checkpointer** flushes dirty buffers and writes checkpoint records.
> - **background writer** writes out buffers that are about to be evicted.
> - **walwriter** flushes WAL in the background.
> - **autovacuum launcher and workers** run VACUUM and ANALYZE.
> - **archiver**, **walsender**, **walreceiver** and **startup** handle archiving, streaming and WAL replay.
>
> The practical consequence: every connection costs a whole process with private memory and catalog caches, so thousands of direct connections hurt throughput. You put a pooler in front instead of raising `max_connections`.
>
> ```sql
> SELECT backend_type, count(*) FROM pg_stat_activity GROUP BY 1 ORDER BY 2 DESC;
> ```
>
> **Follow-up:** *What happens if one backend is killed with SIGKILL?* The postmaster assumes shared memory may be corrupt, terminates all other backends and runs crash recovery.

> [!question]- 2. Which memory areas does PostgreSQL use, and which are shared?
> Shared memory is allocated at startup: `shared_buffers` (the 8 KB page cache), WAL buffers, the lock table, the proc array and the commit log caches. Everything else is private to a backend and allocated on demand.
>
> | Area | Scope |
> |---|---|
> | `shared_buffers`, `wal_buffers` | cluster, restart to change |
> | `work_mem` | per sort or hash node, per backend, per parallel worker |
> | `maintenance_work_mem` | per VACUUM or index build |
> | `temp_buffers` | per backend, for temp tables |
>
> PostgreSQL also relies on the OS page cache, so a page can be cached twice. `effective_cache_size` allocates nothing; it only tells the planner how much caching to expect.
>
> The classic mistake is treating `work_mem` as a per-connection limit. One query with five hash nodes and four workers can use many multiples of it.
>
> **Follow-up:** *What do hash nodes get?* `work_mem × hash_mem_multiplier`, 2.0 by default since PG15.

> [!question]- 3. What is MVCC and how does PostgreSQL implement it?
> Multi-version concurrency control keeps several versions of a row so that readers never block writers and writers never block readers. Only writers to the same row wait for each other.
>
> Each tuple header carries `xmin`, the transaction that inserted the version, and `xmax`, the transaction that deleted or locked it. A snapshot plus the commit status in `pg_xact` decides which version a query sees.
>
> PostgreSQL has no undo log. Old versions stay in the table itself:
>
> - `UPDATE` writes a new version and sets `xmax` on the old one.
> - `DELETE` only sets `xmax`.
> - A rollback leaves dead tuples behind; nothing is undone physically.
>
> ```sql
> SELECT ctid, xmin, xmax, * FROM orders WHERE id = 42;
> ```
>
> The cost of this design is that dead tuples accumulate and VACUUM has to remove them. It also means 32-bit transaction IDs must be frozen before they wrap around.
>
> **Follow-up:** *Can you use `ctid` as a row identifier?* No. It changes on every update and on table rewrites.

> [!question]- 4. What does VACUUM do, and how is VACUUM FULL different?
> Plain `VACUUM` removes dead tuples and their index entries, updates the free space map and visibility map, and freezes old transaction IDs. It runs alongside reads and writes under `SHARE UPDATE EXCLUSIVE`.
>
> It normally does not shrink the file. It makes space reusable and can only truncate empty pages at the end.
>
> `VACUUM FULL` rewrites the whole table and its indexes, returning space to the OS. It holds `ACCESS EXCLUSIVE` for the whole run, which blocks even `SELECT`, and needs extra disk for the copy.
>
> | | `VACUUM` | `VACUUM FULL` |
> |---|---|---|
> | Blocks reads and writes | No | Yes |
> | Returns space to OS | Barely | Yes |
> | Routine use | Yes | Almost never |
>
> For online bloat removal use `pg_repack`, which takes only brief exclusive locks.
>
> **Follow-up:** *Does an insert-only table need VACUUM?* Yes: for the visibility map (index-only scans) and freezing. PG13+ triggers autovacuum on insert volume.

> [!question]- 5. What is the WAL and why does it exist?
> The write-ahead log is a sequential record of every change. The rule is that the WAL record describing a change must be durable before the changed data page reaches disk.
>
> That gives cheap durability: at commit only the WAL has to be flushed, which is a sequential write. Data pages are written later by the checkpointer and background writer. After a crash, PostgreSQL replays WAL from the last checkpoint.
>
> The same stream powers:
>
> - crash recovery
> - physical streaming replication
> - point-in-time recovery from an archive
> - logical decoding, when `wal_level = logical`
>
> WAL is stored in `pg_wal/` as 16 MB segments by default. A position in the stream is an LSN, and replication lag is a difference between LSNs.
>
> ```sql
> SELECT pg_current_wal_lsn(), pg_walfile_name(pg_current_wal_lsn());
> ```
>
> **Follow-up:** *What are the `wal_level` values?* `minimal`, `replica` (default) and `logical`.

> [!question]- 6. Which index types does PostgreSQL offer and when do you use each?
> B-tree is the default; the others exist for data shapes that a total order cannot serve.
>
> | Type | Use for |
> |---|---|
> | B-tree | equality, ranges, `ORDER BY`, uniqueness |
> | Hash | equality only on long keys |
> | GIN | jsonb, arrays, full-text, trigram `LIKE '%x%'` |
> | GiST | geometry, ranges, exclusion constraints, nearest neighbour |
> | SP-GiST | partitioned spaces such as IP ranges or prefixes |
> | BRIN | huge tables whose column follows physical order |
>
> On top of the access method you can build partial indexes (`WHERE status = 'pending'`), expression indexes (`lower(email)`), covering indexes (`INCLUDE`) and multicolumn indexes.
>
> Every index costs write throughput, disk and vacuum time, and an index on a frequently updated column can prevent HOT updates.
>
> **Follow-up:** *Is hash safe to use?* Yes since PG10, when it became WAL-logged. It still cannot enforce uniqueness, sort or serve ranges.

> [!question]- 7. Physical versus logical replication: what is the difference?
> Physical replication ships WAL bytes and replays them block for block. Logical replication decodes WAL into row changes and applies them per table.
>
> | | Physical | Logical |
> |---|---|---|
> | Scope | whole cluster | selected tables |
> | Major versions | must match | can differ |
> | Target writable | no | yes |
> | DDL and sequences | replicated | not replicated |
> | UPDATE/DELETE needs | nothing extra | a replica identity, usually the PK |
>
> Use physical for high availability, read replicas and as a PITR base. Use logical for major upgrades, migrations, change data capture and partial replication.
>
> The logical gotcha: you apply DDL on both sides yourself (subscriber first for additive changes), and you must set sequence values before cutover.
>
> **Follow-up:** *What `wal_level` does logical need?* `logical`, and changing it requires a restart.

> [!question]- 8. Logical versus physical backups: which do you use when?
> A logical backup (`pg_dump`) exports objects and data as SQL or an archive. A physical backup copies the cluster's files and, combined with archived WAL, allows point-in-time recovery.
>
> | | Logical | Physical |
> |---|---|---|
> | Granularity | database, schema, table | whole cluster |
> | Cross-major restore | yes | no |
> | PITR | no | yes |
> | Speed at TB scale | slow, rebuilds indexes | fast, parallel, incremental |
>
> ```bash
> pg_dump -Fd -j 8 -d app -f /backup/app.dir
> pg_restore -j 8 -d app_restore /backup/app.dir
> pg_dumpall --globals-only > globals.sql
> ```
>
> Production disaster recovery should be physical, with a tool such as pgBackRest, Barman or WAL-G. Logical dumps are for migrations, single-table restores and dev copies. Note that `pg_dump` does not include roles or tablespaces.
>
> **Follow-up:** *Is a replica a backup?* No. A bad `DELETE` replicates within seconds.

> [!question]- 9. Why do you need a connection pooler, and what are PgBouncer's pool modes?
> Each PostgreSQL connection is a process. Beyond roughly a few active queries per CPU core, more concurrency only adds contention and memory use. A pooler lets thousands of clients share a few dozen server connections.
>
> | Mode | Server connection returned | Trade-off |
> |---|---|---|
> | session | at client disconnect | everything works, little multiplexing |
> | transaction | at commit or rollback | the usual OLTP choice, session state breaks |
> | statement | after each statement | no multi-statement transactions |
>
> Transaction mode breaks session-level `SET`, `LISTEN`, session advisory locks, `WITH HOLD` cursors and temp tables that span transactions. Protocol-level prepared statements work from PgBouncer 1.21 with `max_prepared_statements`.
>
> In `SHOW POOLS`, sustained `cl_waiting > 0` means the pool is too small or queries are too slow.
>
> **Follow-up:** *Does transaction mode protect against idle-in-transaction?* No. That client keeps its server connection pinned.

## Core

> [!question]- 10. What is a HOT update and why does it matter?
> A heap-only tuple update writes the new row version on the same page without adding any index entries. Index entries keep pointing at the old line pointer, and scans follow the chain to the live version.
>
> Two conditions must hold:
>
> 1. No indexed column changed, including columns used in expressions or partial index predicates. Since PG16, columns covered only by BRIN indexes do not disqualify it.
> 2. The page has room for the new version.
>
> Without HOT, one update adds an entry to every index, which means more WAL, more bloat and more vacuum work. HOT chains can also be pruned by ordinary page access, without waiting for VACUUM.
>
> To improve the ratio, lower `fillfactor` on update-heavy tables and do not index frequently changing columns.
>
> ```sql
> SELECT relname, n_tup_upd, n_tup_hot_upd,
>        round(100.0 * n_tup_hot_upd / nullif(n_tup_upd, 0), 1) AS hot_pct
> FROM pg_stat_user_tables ORDER BY n_tup_upd DESC LIMIT 20;
> ```
>
> **Follow-up:** *We added one index and writes got much slower. Why?* If it covers a hot-updated column, it likely destroyed HOT for that table.

> [!question]- 11. How do isolation levels behave in PostgreSQL?
> There are effectively three: Read Committed, Repeatable Read and Serializable. Read Uncommitted is accepted but behaves as Read Committed, so dirty reads never happen.
>
> | Level | Snapshot | Notes |
> |---|---|---|
> | Read Committed (default) | per statement | an UPDATE that waited re-checks the newest row version |
> | Repeatable Read | per transaction | snapshot isolation, no phantoms, write skew possible |
> | Serializable | per transaction | adds SSI, which detects dangerous dependency patterns |
>
> Under Repeatable Read, updating a row that someone else changed after your snapshot fails with SQLSTATE `40001`. Serializable also fails with `40001` for read/write dependencies.
>
> That means the application must retry the whole transaction. Raising the isolation level without a retry loop turns silent anomalies into user-facing errors. Deadlocks (`40P01`) need the same treatment.
>
> **Follow-up:** *What is write skew?* Two transactions read overlapping data, each updates a different row, and together they break an invariant, such as "at least one doctor on call". Only Serializable or explicit locking prevents it.

> [!question]- 12. How does Serializable Snapshot Isolation work, and what does it cost?
> SSI runs on top of snapshot isolation and adds no blocking locks. It records what each transaction read using SIREAD predicate locks, tracks read/write dependencies between concurrent transactions, and aborts one when it sees a pattern that could make the result non-serializable.
>
> The guarantee is that committed transactions behave as if they ran one at a time in some order.
>
> Costs:
>
> - **Aborts.** The application must retry on `40001`.
> - **False positives.** SIREAD locks are promoted from tuple to page to relation level. A sequential scan locks the whole relation, so unrelated writes appear to conflict.
> - **Lock table pressure.** You may need a higher `max_pred_locks_per_transaction`.
>
> To keep it healthy: short transactions, good indexes so reads stay narrow, and declaring read-only transactions as `READ ONLY`. All transactions that touch the invariant must be serializable, or the guarantee does not hold for them.
>
> **Follow-up:** *Alternative without Serializable?* `SELECT ... FOR UPDATE` on the rows that guard the invariant, or a constraint such as a unique or exclusion constraint.

> [!question]- 13. How would you build a job queue in PostgreSQL?
> Use row locks with `SKIP LOCKED`, so each worker takes different rows and nobody waits.
>
> ```sql
> BEGIN;
> SELECT id FROM jobs
> WHERE state = 'queued'
> ORDER BY id
> LIMIT 10
> FOR UPDATE SKIP LOCKED;
> -- do the work, then mark the rows done
> COMMIT;
> ```
>
> A partial index keeps the lookup cheap even when the table holds millions of finished jobs:
>
> ```sql
> CREATE INDEX idx_jobs_queued ON jobs (id) WHERE state = 'queued';
> ```
>
> Trade-offs: holding the transaction open while working keeps the recovery simple (a crashed worker releases its rows), but long jobs then pin the xmin horizon. For long jobs, claim the row by setting `state = 'running'` with a lease timestamp, commit, do the work outside the transaction and have a reaper requeue expired leases. Queue tables churn heavily, so give them aggressive per-table autovacuum settings.
>
> **Follow-up:** *What does `NOWAIT` do instead?* It raises an error immediately if a row is locked.

> [!question]- 14. When does autovacuum run, and how do you tune it for a large table?
> Autovacuum vacuums a table when `n_dead_tup > autovacuum_vacuum_threshold + autovacuum_vacuum_scale_factor × reltuples`. Defaults are 50 and 0.2.
>
> On a billion-row table that means about 200 million dead tuples before anything happens. Set per-table overrides:
>
> ```sql
> ALTER TABLE orders SET (
>   autovacuum_vacuum_scale_factor = 0.01,
>   autovacuum_vacuum_cost_limit   = 2000
> );
> ```
>
> Other levers:
>
> - **Throttling:** `autovacuum_vacuum_cost_limit` (effective default 200) and `cost_delay` (2 ms). Raise the budget on SSD.
> - **Workers:** `autovacuum_max_workers`, default 3.
> - **Memory:** `maintenance_work_mem` or `autovacuum_work_mem`, to avoid repeated index passes.
>
> Insert-only tables are triggered by separate insert thresholds (PG13+).
>
> The gotcha: the global cost limit is shared by all workers. Adding workers without raising it just makes each one slower. A table with its own cost settings is excluded from that balancing.
>
> **Follow-up:** *How do you watch a running vacuum?* `pg_stat_progress_vacuum`.

> [!question]- 15. Why might VACUUM run successfully but remove no dead tuples?
> VACUUM can only remove versions that no snapshot could still need. Something is holding the xmin horizon back:
>
> | Holder | Where to look |
> |---|---|
> | long transaction, or open write transaction | `pg_stat_activity.backend_xmin` and `backend_xid` |
> | replication slot | `pg_replication_slots.xmin`, `catalog_xmin` |
> | standby with `hot_standby_feedback` | `pg_stat_replication.backend_xmin` |
> | orphaned prepared transaction | `pg_prepared_xacts` |
>
> ```sql
> SELECT pid, state, age(backend_xmin), age(backend_xid), now() - xact_start
> FROM pg_stat_activity
> WHERE backend_xmin IS NOT NULL OR backend_xid IS NOT NULL
> ORDER BY greatest(age(backend_xmin), age(backend_xid)) DESC;
> ```
>
> Not every idle-in-transaction session holds it. A Read Committed session that only read something and went idle usually has no snapshot left. One that has written (has an XID), uses Repeatable Read or keeps a cursor open does.
>
> Remove the holder first; autovacuum tuning will not help until you do.
>
> **Follow-up:** *Clue in the vacuum log?* A large count of dead tuples "not yet removable" with an old removable cutoff.

> [!question]- 16. Explain transaction ID wraparound and freezing.
> Transaction IDs are 32-bit and compared circularly: about 2 billion are in the past and 2 billion in the future. An old row whose `xmin` fell more than 2^31 behind would look like it came from the future and disappear.
>
> Freezing prevents this. VACUUM marks old tuples as visible to everyone, so their XID no longer matters.
>
> | Setting | Default | Role |
> |---|---|---|
> | `vacuum_freeze_min_age` | 50M | age before a tuple is frozen |
> | `vacuum_freeze_table_age` | 150M | vacuum becomes aggressive |
> | `autovacuum_freeze_max_age` | 200M | forces anti-wraparound vacuum, even if autovacuum is off |
> | `vacuum_failsafe_age` | 1.6B | drops throttling and index cleanup (PG14+) |
>
> Warnings start around 40M XIDs before the limit; with about 3M left the server refuses to assign new XIDs, so writes fail.
>
> ```sql
> SELECT datname, age(datfrozenxid) FROM pg_database ORDER BY 2 DESC;
> ```
>
> Alert well before: around 1B warn, 1.5B page.
>
> **Follow-up:** *Is there another counter like this?* MultiXact IDs, used for shared row locks. Monitor `mxid_age(relminmxid)` too.

> [!question]- 17. What happens during a checkpoint and how do you tune it?
> A checkpoint flushes all buffers that were dirty when it started, fsyncs the files and records a point from which crash recovery can begin. Older WAL can then be recycled.
>
> It is triggered by `checkpoint_timeout` (default 5 min), by WAL volume approaching `max_wal_size` (default 1 GB) or explicitly. Writes are spread using `checkpoint_completion_target` (0.9).
>
> Tuning goal: checkpoints should be timed, not forced by WAL volume. Typical values are `checkpoint_timeout = 15min` and a `max_wal_size` of several to tens of GB.
>
> Since PG17 the stats live in `pg_stat_checkpointer`:
>
> ```sql
> SELECT num_timed, num_requested, write_time, sync_time, buffers_written
> FROM pg_stat_checkpointer;
> ```
>
> Before PG17 use `checkpoints_timed` and `checkpoints_req` in `pg_stat_bgwriter`. PG17 also removed `buffers_backend` from that view; backend writes are now in `pg_stat_io`.
>
> The trade-off: longer intervals mean less I/O and WAL, but longer crash recovery.
>
> **Follow-up:** *Meaning of "checkpoints are occurring too frequently"?* Raise `max_wal_size`.

> [!question]- 18. What are full-page writes and why does WAL spike after a checkpoint?
> PostgreSQL pages are 8 KB, but storage usually guarantees atomic writes only for 512 bytes or 4 KB. A crash mid-write can leave a torn page, which a small delta record cannot repair.
>
> So the first change to a page after each checkpoint logs the whole page image. Recovery restores that image and then applies the deltas. Right after a checkpoint almost every touched page is "first", which produces a sawtooth in WAL volume.
>
> Ways to reduce it:
>
> - Make checkpoints less frequent.
> - Set `wal_compression = 'lz4'` or `zstd` (PG15+), which compresses page images.
>
> ```sql
> SELECT wal_records, wal_fpi, wal_bytes FROM pg_stat_wal;
> ```
>
> Do not set `full_page_writes = off` unless the storage truly guarantees atomic 8 KB writes. The failure mode is silent corruption that may surface weeks later, after it is already in your backups.
>
> **Follow-up:** *Why is `fsync = off` even worse?* Data pages can hit disk before their WAL, so the cluster can be unrecoverable after an OS crash.

> [!question]- 19. Explain the `synchronous_commit` levels.
> The setting decides what a commit waits for before it returns.
>
> | Value | Waits for | Risk |
> |---|---|---|
> | `off` | nothing flushed | lose up to about 3× `wal_writer_delay` of commits; no corruption |
> | `local` | local WAL flush | standby may lack the commit |
> | `remote_write` | standby wrote to its OS cache | lost if primary is lost and standby OS crashes |
> | `on` | local flush and sync standby flush | none, if a sync standby is configured |
> | `remote_apply` | standby replayed it | none, and reads on that standby see it |
>
> The remote levels only matter when `synchronous_standby_names` is set.
>
> It can be set per transaction, which is the useful part:
>
> ```sql
> BEGIN;
> SET LOCAL synchronous_commit = off;
> INSERT INTO click_events SELECT * FROM staging_events;
> COMMIT;
> ```
>
> `off` is the safe way to trade durability for speed. `fsync = off` is not.
>
> **Follow-up:** *Downside of `remote_apply`?* Commit latency now includes standby replay, which a long query there can delay.

> [!question]- 20. How does WAL archiving work and what happens when it fails?
> With `archive_mode = on`, the archiver runs `archive_command` or `archive_library` for each completed segment. It must report success only when the file is durably stored.
>
> ```ini
> archive_mode = on
> archive_command = 'pgbackrest --stanza=main archive-push %p'
> archive_timeout = 60
> ```
>
> On failure PostgreSQL retries the same segment indefinitely and keeps all WAL. `max_wal_size` is a soft limit, so `pg_wal/` grows until the disk fills and the server PANICs.
>
> ```sql
> SELECT failed_count, last_failed_wal, last_failed_time, last_archived_time
> FROM pg_stat_archiver;
> ```
>
> Alert on increasing `failed_count`, time since last success, count of `.ready` files and size of `pg_wal`.
>
> `archive_timeout` forces a segment switch on quiet systems, which bounds data loss. A hand-written `cp` command should refuse to overwrite an existing file.
>
> **Follow-up:** *Can you delete files in `pg_wal` to free space?* No. That can destroy the cluster.

> [!question]- 21. How does crash recovery work, and why is there no undo phase?
> On startup PostgreSQL reads `pg_control`. If the cluster was not shut down cleanly, it replays WAL from the last checkpoint's redo pointer to the end of valid WAL, detected by CRC and record back-links.
>
> Pages already newer than a record are skipped, using the page LSN. Full-page images overwrite pages outright.
>
> No undo is needed because of MVCC: an uncommitted transaction was never marked committed in `pg_xact`, so its tuples are simply invisible and VACUUM removes them later. This is why rollback is instant even for huge transactions.
>
> Redo is single-threaded, though PG15+ can prefetch. Recovery time grows with the amount of WAL since the last checkpoint.
>
> The operational rule: if startup takes a long time after a crash, do not keep restarting it. Each restart begins redo again. Follow the server log; PG15+ reports startup progress there, since you cannot connect during crash recovery.
>
> **Follow-up:** *How would you estimate recovery time?* WAL bytes since the last checkpoint divided by the measured replay rate.

> [!question]- 22. How do you choose column order in a multicolumn index?
> Put equality columns first and the range or sort column last. A B-tree descends efficiently only on a leading prefix.
>
> For an index on `(customer_id, created_at)`:
>
> | Query | Served |
> |---|---|
> | `customer_id = ?` | yes |
> | `customer_id = ? AND created_at > ?` | yes, one contiguous range |
> | `customer_id = ? ORDER BY created_at DESC LIMIT 10` | yes, no sort |
> | `created_at > ?` alone | poorly |
>
> PG18 adds skip scan, which helps the last case when the leading column has few distinct values.
>
> "Most selective column first" matters little when all predicates are equalities. What matters is which prefixes your other queries need, so one index can serve several shapes.
>
> In `EXPLAIN`, check where the predicate appears: `Index Cond` versus `Filter`. A full index scan can look like index usage while reading everything.
>
> **Follow-up:** *Can the index be read backwards?* Yes, so `DESC` on a single column is rarely needed; it matters for mixed directions.

> [!question]- 23. What are partial, expression and covering indexes?
> They make an index smaller or more useful.
>
> ```sql
> CREATE INDEX ON orders (created_at) WHERE status = 'pending';
> CREATE INDEX ON users (lower(email));
> CREATE INDEX ON orders (customer_id) INCLUDE (total, status);
> ```
>
> - **Partial:** indexes only matching rows. The planner uses it only if it can prove the query predicate implies the index predicate, so a generic plan with `status = $1` cannot. A partial unique index enforces rules like "one active subscription per customer".
> - **Expression:** the query must use the same expression, and the function must be `IMMUTABLE`. ANALYZE also collects statistics on the expression, which improves estimates.
> - **Covering:** `INCLUDE` columns are stored in leaf pages only, to enable index-only scans. They cannot be used for search or ordering.
>
> The gotcha with all of them: referenced columns become indexed columns, so updating them prevents HOT.
>
> **Follow-up:** *Why is an index-only scan still slow?* A high `Heap Fetches` means the visibility map is stale; VACUUM the table.

> [!question]- 24. How do you create an index on a busy table?
> Use `CREATE INDEX CONCURRENTLY`. Plain `CREATE INDEX` takes a `SHARE` lock that blocks all writes for the whole build.
>
> ```sql
> SET statement_timeout = 0;
> SET lock_timeout = '5s';
> CREATE INDEX CONCURRENTLY idx_orders_status ON orders (status);
> ```
>
> The concurrent build scans the table twice and waits for older transactions, so it is slower, and a long-running transaction can stall it. It cannot run inside a transaction block, which matters for migration tools.
>
> If it fails, it leaves an `INVALID` index. Queries ignore it, but writes may still maintain it. Check and clean up:
>
> ```sql
> SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;
> DROP INDEX CONCURRENTLY idx_orders_status;
> ```
>
> Watch progress in `pg_stat_progress_create_index`. Beware that an index currently being built also shows as invalid.
>
> **Follow-up:** *How do you add a unique constraint online?* Build a unique index concurrently, then `ALTER TABLE ... ADD CONSTRAINT ... UNIQUE USING INDEX`.

> [!question]- 25. How does the planner decide on a plan?
> It estimates the cost of alternative plans in abstract units, where a sequential page read is 1.0, using table statistics to predict row counts. The cheapest estimate wins.
>
> `ANALYZE` samples `300 × default_statistics_target` rows and stores, per column, most common values, a histogram, distinct count, null fraction and physical correlation, visible in `pg_stats`.
>
> Join order is searched exhaustively within collapse limits of 8; from 12 items the genetic optimizer takes over by default.
>
> When a query is slow, compare estimated and actual rows:
>
> ```sql
> EXPLAIN (ANALYZE, BUFFERS, SETTINGS) SELECT ...;
> ```
>
> A 100× gap points at statistics rather than a missing index. Run ANALYZE, raise the target for a skewed column, or add extended statistics. Remember that `EXPLAIN ANALYZE` really executes the statement, so wrap data changes in a transaction and roll back.
>
> **Follow-up:** *Does PostgreSQL have query hints?* Not in core. You fix statistics, costs, indexes or the query.

> [!question]- 26. When would you create extended statistics?
> When columns are correlated. The planner assumes predicates are independent and multiplies selectivities, so `city = 'X' AND zip = 'Y'` gets a far too small estimate. That can pick a nested loop over millions of rows.
>
> ```sql
> CREATE STATISTICS st_city_zip (ndistinct, dependencies, mcv)
>   ON city, zip FROM addresses;
> ANALYZE addresses;
> ```
>
> - `dependencies` handles functional dependency in equality filters.
> - `ndistinct` improves `GROUP BY` estimates over column combinations.
> - `mcv` (PG12+) stores common value combinations, which also catches impossible or rare pairs.
>
> Nothing happens until ANALYZE runs. They apply to columns of one table and do not fix join selectivity across tables. They cost ANALYZE and planning time, so add them where `EXPLAIN` shows a real misestimate.
>
> For a single skewed column, use a higher per-column target instead:
>
> ```sql
> ALTER TABLE orders ALTER COLUMN merchant_id SET STATISTICS 1000;
> ```
>
> **Follow-up:** *How do you see them?* `pg_stats_ext`.

> [!question]- 27. What are replication slots and what is the main risk?
> A slot is a persistent record on the primary of how far a consumer has confirmed. The primary keeps all WAL the consumer still needs, so a standby can disconnect and catch up later.
>
> The risk: if the consumer disappears, the slot stays and WAL accumulates until the disk is full. A logical slot also holds `catalog_xmin`, which blocks cleanup of system catalogs.
>
> ```sql
> SELECT slot_name, active, wal_status,
>        pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained,
>        safe_wal_size
> FROM pg_replication_slots;
> ```
>
> Protection (PG13+): `max_slot_wal_keep_size`. The default is unlimited. When exceeded, the slot is invalidated and the consumer must be rebuilt, which is better than a dead primary.
>
> `wal_keep_size` is the alternative without a slot: bounded disk, but a standby that falls further behind breaks unless it can read the archive.
>
> **Follow-up:** *When do you drop a slot?* After confirming the consumer is decommissioned: `pg_drop_replication_slot('name')`.

> [!question]- 28. How does synchronous replication affect availability?
> It buys zero loss of committed data at the price of latency and a dependency on the standby. If no eligible sync standby can acknowledge, commits hang.
>
> ```ini
> synchronous_standby_names = 'ANY 1 (s1, s2)'
> ```
>
> | Value | Meaning |
> |---|---|
> | `'s1'` | only s1; losing it blocks all commits |
> | `'FIRST 1 (s1, s2)'` | priority order |
> | `'ANY 1 (s1, s2)'` | quorum, either one |
>
> To require N acknowledgements and survive one failure you need at least N+1 candidates.
>
> Emergency degrade is a reload, not a restart: set `synchronous_standby_names = ''`, knowing you now accept data loss.
>
> A subtle trap: if a client cancels while waiting for the standby, the transaction is already committed locally. You get a warning, not a rollback. The application needs idempotent writes.
>
> **Follow-up:** *Does it give read-your-writes on replicas?* Only with `remote_apply`, and only on the standbys that acknowledged.

> [!question]- 29. Why are queries cancelled on a hot standby?
> WAL replay must apply changes such as vacuum cleanup or an exclusive DDL lock, while a query on the standby still needs the old state. Replay waits up to `max_standby_streaming_delay` (30 s), then cancels the query:
>
> ```text
> ERROR: canceling statement due to conflict with recovery
> ```
>
> See the cause in `pg_stat_database_conflicts`.
>
> | Mitigation | Cost |
> |---|---|
> | raise `max_standby_streaming_delay` | replica lag |
> | `hot_standby_feedback = on` | bloat on the primary |
> | shorter queries, retries | application work |
>
> `hot_standby_feedback` only prevents snapshot conflicts. It does nothing for lock conflicts from DDL or `TRUNCATE`.
>
> A common design is two replica types: an HA standby with a short delay, and a reporting replica with a long delay. Cap query time with `statement_timeout` on the reporting role.
>
> **Follow-up:** *Why can feedback hurt?* A six-hour report on the replica holds back cleanup on the primary for six hours.

> [!question]- 30. PostgreSQL has no built-in automatic failover. How does Patroni provide it?
> Patroni runs an agent next to each PostgreSQL instance and uses a distributed store (etcd, Consul, ZooKeeper or the Kubernetes API) as the source of truth.
>
> - The primary holds a leader key with a TTL and must keep renewing it.
> - If it cannot renew, it demotes itself.
> - When the key expires, eligible replicas race for it atomically; the winner promotes.
> - Others follow the new leader, and the old one can be rejoined with `pg_rewind`.
> - A proxy such as HAProxy routes writes by checking the REST endpoint `/primary`.
>
> ```bash
> patronictl -c /etc/patroni.yml list
> patronictl -c /etc/patroni.yml switchover --leader pg1 --candidate pg2
> ```
>
> `maximum_lag_on_failover` excludes replicas that are too far behind; it limits data loss but does not remove it. For no loss, use synchronous mode.
>
> Alternatives are repmgr (no external consensus) and pg_auto_failover (a monitor node).
>
> **Follow-up:** *What if the store is down?* By default the primary demotes, so run it with quorum across failure domains. Failsafe mode can relax this.

## Deep

> [!question]- 31. Walk through the three phases of a vacuum.
> 1. **Heap scan.** Skip pages the visibility map allows, prune HOT chains, collect dead tuple IDs, freeze old tuples.
> 2. **Index vacuum.** Scan every index and remove entries pointing at the collected IDs.
> 3. **Heap vacuum.** Revisit those pages and mark the line pointers reusable.
>
> It then updates the free space and visibility maps and may truncate empty pages at the end, which briefly needs `ACCESS EXCLUSIVE`.
>
> The dead ID list lives in `maintenance_work_mem` or `autovacuum_work_mem`. If it fills, phases 2 and 3 run, the list is cleared and the heap scan continues. Each extra cycle scans every index completely.
>
> Check `index_vacuum_count` in `pg_stat_progress_vacuum`: above 1 means memory is too small. Before PG17 vacuum could use at most 1 GB; PG17's TID store removes that cap and is much more compact.
>
> Index cost scales with index size, not dead tuple count, so unused indexes make vacuum slower. PG13+ can vacuum indexes in parallel for manual vacuums, not autovacuum.
>
> **Follow-up:** *What are the VM bits?* All-visible and all-frozen, two bits per page.

> [!question]- 32. Why can a plain SELECT write to disk?
> Mostly because of hint bits. A tuple's header stores only XIDs, so the first reader must look up in `pg_xact` whether that transaction committed. It then caches the answer in the tuple's `infomask`, which dirties the page.
>
> A second reason is HOT pruning: a read can opportunistically clean dead versions on a page.
>
> So after a bulk load the first scan can be much slower than the second and can generate write I/O. With data checksums or `wal_log_hints`, the first hint-bit change to a page after a checkpoint also logs a full-page image, so even reads generate WAL.
>
> The fix is to do that work on purpose after bulk loads:
>
> ```sql
> VACUUM (FREEZE, ANALYZE) big_table;
> ```
>
> This sets hint bits, freezes the rows, sets the visibility map and collects statistics, so a later anti-wraparound vacuum does not surprise you.
>
> A query can also write temp files when sorts or hashes spill, which is a separate cause; check `temp_blks_written`.
>
> **Follow-up:** *Benchmark implication?* Warm up and vacuum before measuring.

> [!question]- 33. What is inside a PostgreSQL B-tree, and why does size rarely make lookups slow?
> It is a Lehman-Yao B-link tree. A meta page points to the root, internal pages route by key, and leaf pages hold keys with tuple IDs and are linked to their neighbours.
>
> The right-links are the concurrency trick: if a page split moved your key while you were descending, you follow the link to the right instead of locking the tree.
>
> Fanout is high, hundreds of entries per page for a `bigint`, so depth grows very slowly: around three levels for a million rows and four or five for billions. The upper levels stay cached.
>
> So "the table got big and the index got slow" is usually bloat, cache misses on leaf and heap pages, or a different plan, not tree depth.
>
> ```sql
> CREATE EXTENSION pageinspect;
> SELECT * FROM bt_metap('idx_orders_created_at');
> ```
>
> `level` there counts from 0 at the leaves. Entries are limited to about one third of a page, roughly 2.7 KB, so very long values need a hash or expression index.
>
> **Follow-up:** *What did PG13 add?* Deduplication: one key with a list of tuple IDs. Existing `pg_upgrade`d indexes need a REINDEX to benefit.

> [!question]- 34. How do indexes bloat and how do you fix it?
> VACUUM removes dead index entries and recycles completely empty pages, but it does not merge half-empty pages or shrink the file.
>
> Typical causes:
>
> - non-HOT updates adding new entries everywhere
> - large deletes leaving sparse key ranges
> - delete-oldest patterns on monotonically increasing keys
> - a long-held xmin horizon preventing cleanup
>
> Measure it:
>
> ```sql
> CREATE EXTENSION pgstattuple;
> SELECT avg_leaf_density, leaf_fragmentation
> FROM pgstatindex('idx_orders_created_at');
> ```
>
> A fresh B-tree is around 90% dense. Below about 50% a rebuild is worthwhile:
>
> ```sql
> REINDEX INDEX CONCURRENTLY idx_orders_created_at;
> ```
>
> It needs disk for a second copy and waits for older transactions. A failure leaves an invalid `_ccnew` index to drop. Plain `REINDEX` blocks writes, and reads that need the index.
>
> Before rebuilding, check whether the index is used at all with `idx_scan`, on the primary and every replica.
>
> **Follow-up:** *What else helps?* PG14 bottom-up deletion reduces version-churn bloat automatically.

> [!question]- 35. How does a GIN index work and what is the pending list?
> GIN is an inverted index: it indexes the elements inside a value, such as array items, jsonb keys and values, or lexemes. Each element maps to a list, or a separate tree, of tuple IDs.
>
> One row can produce many entries, so inserts are expensive. With `fastupdate = on` new entries go into an unsorted pending list, merged later by vacuum or when it exceeds `gin_pending_list_limit` (4 MB).
>
> Searches must scan that list too, so latency grows with it, and whichever insert triggers a flush pays for it. For predictable latency:
>
> ```sql
> ALTER INDEX idx_doc_gin SET (fastupdate = off);
> SELECT gin_clean_pending_list('idx_doc_gin');
> ```
>
> For jsonb choose the operator class:
>
> | Class | Operators | Size |
> |---|---|---|
> | `jsonb_ops` | `@>`, `?`, `?&`, `?\|`, jsonpath | larger |
> | `jsonb_path_ops` | `@>`, jsonpath | much smaller |
>
> GIN never supports index-only scans or ordered output.
>
> **Follow-up:** *How do you index `ILIKE '%term%'`?* A GIN index with `gin_trgm_ops` from `pg_trgm`.

> [!question]- 36. When is BRIN the right choice, and how does it fail?
> BRIN stores a summary, normally min and max, for each range of blocks (128 pages by default). A query skips ranges that cannot match and rechecks rows in the rest.
>
> It can be thousands of times smaller than a B-tree and costs almost nothing on insert. It only works when column values follow physical order:
>
> ```sql
> SELECT attname, correlation FROM pg_stats WHERE tablename = 'events';
> ```
>
> Correlation near ±1, such as an append-only timestamp, is ideal. Near 0, every range spans everything and nothing is skipped.
>
> ```sql
> CREATE INDEX ON events USING brin (created_at)
>   WITH (pages_per_range = 32, autosummarize = on);
> ```
>
> It fails silently: backfills, updates or a rewrite in a different order destroy correlation, and the query just becomes slow. Monitor correlation.
>
> PG14 added `minmax_multi` for occasional outliers and `bloom` for equality on uncorrelated data.
>
> **Follow-up:** *Can BRIN enforce uniqueness or serve point lookups efficiently?* No uniqueness, and a lookup always reads at least a whole block range.

> [!question]- 37. What are generic versus custom plans in prepared statements?
> A custom plan is built for the actual parameter values. A generic plan is built once without them and reused, saving planning time.
>
> With the default `plan_cache_mode = auto`, the first five executions use custom plans. After that PostgreSQL uses a generic plan if its estimated cost is not higher than the average custom cost.
>
> The problem is skew. If one tenant owns half the table and most own a few rows, a plan that is good on average can be terrible for some values. A generic plan also cannot use a partial index whose predicate depends on the parameter.
>
> Symptoms: fast when run manually with literals, slow from the application, often only after a connection has been used a while.
>
> ```sql
> ALTER ROLE app_rw SET plan_cache_mode = 'force_custom_plan';
> ```
>
> Check with `EXPLAIN EXECUTE`; a generic plan shows `$1` in the conditions. PG16 also has `EXPLAIN (GENERIC_PLAN)`. `pg_prepared_statements` counts both kinds (PG14+).
>
> **Follow-up:** *Cost of forcing custom plans?* Planning on every execution, noticeable for tiny frequent queries.

> [!question]- 38. Which planner cost settings do you change on SSD storage?
> Mainly `random_page_cost` and `effective_cache_size`.
>
> ```sql
> ALTER SYSTEM SET random_page_cost = 1.1;
> ALTER SYSTEM SET effective_cache_size = '48GB';  -- for a 64 GB host
> ALTER SYSTEM SET effective_io_concurrency = 200;
> SELECT pg_reload_conf();
> ```
>
> `random_page_cost = 4.0` assumes spinning disks. On SSD it overprices index access, so the planner picks sequential scans and people blame a missing index.
>
> `effective_cache_size` defaults to 4 GB. It allocates nothing; too low makes repeated index access look expensive. Set it around 50-75% of RAM.
>
> `effective_io_concurrency` controls prefetch, mainly for bitmap heap scans.
>
> These changes can flip plans across the whole workload at once. Capture `pg_stat_statements` before and after, test on one session first with `SET`, and do not roll it out before a quiet weekend.
>
> **Follow-up:** *Mixed storage?* Set the costs per tablespace with `ALTER TABLESPACE`.

> [!question]- 39. When do parallel query and JIT help, and when do they hurt?
> Both help large analytical queries and hurt short OLTP ones.
>
> Parallel query splits scans, joins and aggregates across workers (`max_parallel_workers_per_gather`, default 2, within `max_parallel_workers`). Each worker has its own `work_mem` and startup cost. Under concurrency you may see fewer workers launched than planned:
>
> ```text
> Workers Planned: 4
> Workers Launched: 1
> ```
>
> The plan was costed for more help than it got.
>
> JIT compiles expression evaluation with LLVM when the **estimated** cost exceeds `jit_above_cost`. If the estimate is inflated, for example by many partitions, a few milliseconds of work can carry hundreds of milliseconds of compilation. `EXPLAIN ANALYZE` shows a `JIT:` block with timings.
>
> ```sql
> ALTER ROLE app_rw SET jit = off;
> ```
>
> For mixed workloads, set these per role rather than globally.
>
> **Follow-up:** *A common post-upgrade surprise?* Slower queries with identical plans because JIT is on by default since PG12; compare with `jit = off`.

> [!question]- 40. How do you size `work_mem` safely?
> Budget from the whole server, not from one query. Worst case is roughly `work_mem × memory-hungry nodes × (1 + workers) × concurrent queries`, with hash nodes further multiplied by `hash_mem_multiplier`.
>
> Example: 64 MB, 7 nodes, 5 processes and 40 concurrent reports is about 90 GB.
>
> So keep the global value modest and raise it where needed:
>
> ```sql
> ALTER ROLE reporting SET work_mem = '256MB';
> BEGIN; SET LOCAL work_mem = '1GB'; SELECT ...; COMMIT;
> ```
>
> Find spills from evidence: `log_temp_files`, `temp_blks_written` in `pg_stat_statements`, and `Sort Method: external merge` or `Batches: 16` in `EXPLAIN ANALYZE`.
>
> Spilling to fast disk is graceful degradation; running out of memory is not. Often the better fix is an index that removes the sort. Note there is no hard per-query memory cap: `hash_mem_multiplier` allows hashes more memory, it does not protect you. `temp_file_limit` limits disk, not RAM.
>
> **Follow-up:** *What limits multiplication?* Pool size per role and parallelism settings.

> [!question]- 41. How do you size `shared_buffers`, and what are huge pages for?
> Start at about 25% of RAM, or of the container memory limit, and measure.
>
> Bigger is not automatically better:
>
> - pages are cached twice, here and in the OS cache
> - checkpoints may have more dirty data to flush
> - less memory remains for `work_mem` and the page cache
>
> Up to 40% can help when the working set fits; beyond half of RAM is rarely right. Changing it needs a restart. `pg_buffercache` shows what occupies it.
>
> Huge pages shrink page tables, which matters with a large buffer pool and many backends:
>
> ```bash
> # PG15+, server stopped
> postgres -D $PGDATA -C shared_memory_size_in_huge_pages
> sysctl -w vm.nr_hugepages=8300
> ```
>
> With `huge_pages = try` PostgreSQL silently falls back to normal pages if the reservation is lost after a reboot. With `on` it refuses to start, which exposes the problem. Persist the sysctl, and disable transparent huge pages, which can cause latency stalls.
>
> **Follow-up:** *Is cache hit ratio enough to size it?* No; a "miss" may still come from the OS cache.

> [!question]- 42. How do you use `pg_stat_statements` to tune a workload?
> It aggregates statistics per normalized query. It needs `shared_preload_libraries`, a restart and `CREATE EXTENSION`.
>
> Sort by total time first:
>
> ```sql
> SELECT queryid, calls, total_exec_time, mean_exec_time, stddev_exec_time,
>        shared_blks_read, temp_blks_written, left(query, 80)
> FROM pg_stat_statements
> ORDER BY total_exec_time DESC LIMIT 20;
> ```
>
> A 2 ms query run millions of times matters more than a rare 60 s report.
>
> Other views of the same data: `calls` finds N+1 patterns, `shared_blks_read` I/O offenders, `temp_blks_written` spills, `wal_bytes` write amplification.
>
> Method: reset, collect a representative window, take the top entry, run `EXPLAIN (ANALYZE, BUFFERS)` with realistic values, change one thing, compare the same window.
>
> Caveat: constants are merged, so a fast value and a slow value share one average. A large standard deviation relative to the mean is the clue; `auto_explain` captures the slow plans.
>
> **Follow-up:** *Are failed or cancelled statements counted?* No, so timeouts hide there; check the logs.

> [!question]- 43. What does logical replication not replicate, and what is replica identity?
> It does not replicate schema changes, sequence values or large objects. The target schema must exist already.
>
> | Gap | Handling |
> |---|---|
> | DDL | apply on both sides, additive changes on the subscriber first |
> | Sequences | `setval()` on the subscriber at cutover |
> | Large objects | migrate separately |
>
> Replica identity says how the subscriber finds the row for an UPDATE or DELETE:
>
> - `DEFAULT`: the primary key
> - `USING INDEX`: a suitable unique, non-partial index on NOT NULL columns
> - `FULL`: the whole old row, more WAL and slow apply without a usable index
> - `NOTHING`: none
>
> Without one, updates and deletes on a published table **fail on the publisher**, which surprises people right after `CREATE PUBLICATION`.
>
> Apply also stops on conflicts such as a duplicate key, while the slot keeps retaining WAL. Monitor `pg_stat_subscription` and `pg_stat_subscription_stats` (PG15+).
>
> **Follow-up:** *Can logical slots survive failover?* PG17+, with `failover = true` and slot synchronization to the standby.

> [!question]- 44. Why is fencing needed, and how does Patroni's watchdog help?
> A partitioned primary may still accept writes after a new one is promoted. That is split brain: both acknowledge commits, and later one side's writes are thrown away with no error.
>
> Self-demotion is a software promise, and the agent itself can hang, be OOM-killed or be paused by the hypervisor. A watchdog is independent: Patroni must keep resetting a kernel or hardware timer, and if it stops, the node is reset.
>
> ```yaml
> watchdog:
>   mode: required
>   device: /dev/watchdog
>   safety_margin: 5
> ```
>
> The timing must satisfy `loop_wait + 2 × retry_timeout <= ttl`, and the watchdog fires `safety_margin` seconds before the leader key can expire.
>
> With `mode: automatic`, Patroni continues without protection if the device is missing, which is common in containers. `required` refuses to lead without it.
>
> Other fencing options: power off the node through an API (STONITH) or cut its network or endpoint access.
>
> **Follow-up:** *Is a load balancer health check fencing?* No. It redirects new clients but does not stop writes on existing connections or direct access.

> [!question]- 45. What are timelines and what does `pg_rewind` do?
> Each promotion, after a failover or PITR, starts a new timeline, so WAL from diverged histories does not collide. A `.history` file records where each branched.
>
> An old primary may contain WAL the new one never received, so it cannot simply follow. `pg_rewind` finds the divergence point, reads which blocks the old node changed since then, and copies those blocks from the new primary. That is far faster than a full base backup.
>
> ```bash
> pg_rewind --target-pgdata=$PGDATA \
>   --source-server='host=new-primary user=postgres dbname=postgres' \
>   --restore-target-wal --progress
> ```
>
> Requirements: data checksums or `wal_log_hints = on`, the same cluster lineage and major version, and the target's WAL back to the divergence (or an archive). The target server must be stopped; since PG13 the tool runs crash recovery itself if the shutdown was unclean.
>
> The diverged transactions are discarded. If they matter, extract them before rewinding. Afterwards configure it as a standby, because copied config files may need correction.
>
> **Follow-up:** *Default enabled checksums?* For new clusters from PG18.

> [!question]- 46. Which backup tools would you consider, and what can `pg_basebackup` not do?
> | Tool | Strength |
> |---|---|
> | pgBackRest | parallel, full/differential/incremental, delta restore, encryption, several repositories |
> | Barman | central backup server with a catalog for many clusters |
> | WAL-G | single binary, object storage, delta backups |
> | `pg_basebackup` | built in, good for creating standbys |
>
> `pg_basebackup` has no retention, catalog or scheduling. It gained incremental backups in PG17, combined with `pg_combinebackup`, which needs WAL summarization enabled.
>
> ```bash
> pg_basebackup -h primary -U replicator -D /restore/base \
>   -X stream -C -S backup_slot --checkpoint=fast -P
> ```
>
> Whatever the tool: back up from a standby if primary I/O matters, encrypt, keep a copy in another region or account, and make it immutable so a compromised database host cannot delete history.
>
> A successful backup job does not prove the WAL archive works. With pgBackRest run `check` regularly.
>
> **Follow-up:** *Are volume snapshots valid?* Yes if atomic across all volumes, including WAL and tablespaces; otherwise use the backup start/stop API.

> [!question]- 47. How do point-in-time recovery targets work?
> PITR restores a base backup and replays archived WAL up to a chosen point. Since PG12 you create `recovery.signal` and set parameters in the configuration.
>
> ```ini
> restore_command = 'pgbackrest --stanza=main archive-get %f "%p"'
> recovery_target_time = '2026-06-14 02:14:32+08'
> recovery_target_action = 'pause'
> ```
>
> Only one target type may be set: time, XID, LSN, named restore point or `immediate`. `recovery_target_inclusive = off` stops just before an XID, time or LSN target.
>
> With `pause` you can inspect read-only, then call `pg_promote()` or move the target later (which needs a restart). You cannot go backwards without restoring again.
>
> Gotchas:
>
> - Always include the time zone offset.
> - The target must be after the base backup finished.
> - Disable archiving on a scratch restore so it cannot write into the production archive.
> - After promoting a real recovery, take a new full backup and rebuild or rewind standbys.
>
> **Follow-up:** *How do you find the XID of a bad DELETE?* Inspect the WAL with `pg_waldump` around the incident time.

> [!question]- 48. How do you detect and handle data corruption?
> Detection first: data checksums verify pages when read.
>
> ```sql
> SHOW data_checksums;
> SELECT datname, checksum_failures FROM pg_stat_database;
> ```
>
> Also use `amcheck` (`pg_amcheck` from PG14) for B-trees and heaps, and `pg_checksums --check` on a stopped cluster.
>
> Response:
>
> | Damage | Action |
> |---|---|
> | index only | `REINDEX INDEX CONCURRENTLY` |
> | one table | restore it from a backup to another instance and copy it back |
> | widespread | fail over to a verified standby or do PITR |
>
> First preserve evidence: stop writing if possible and take a file-level copy. Then find the cause: storage, memory, a kernel bug or, for indexes, a collation change.
>
> `zero_damaged_pages` is a last resort for salvaging readable rows. It discards data in memory, so use it on a copy.
>
> Checksums off means corruption flows into every backup unnoticed. Clusters created before PG18 defaulted to off; `pg_checksums --enable` needs downtime.
>
> **Follow-up:** *Does a physical standby share the corruption?* Storage-level damage on the primary usually not, logical or software-caused corruption may. Verify it.

## Scenario

> [!question]- 49. The application logs "FATAL: sorry, too many clients already". What do you do?
> Do not start by raising `max_connections`. Connect with a reserved superuser slot and look at what the sessions are doing.
>
> ```sql
> SELECT state, wait_event_type, application_name, count(*)
> FROM pg_stat_activity
> WHERE backend_type = 'client backend'
> GROUP BY 1,2,3 ORDER BY 4 DESC;
> ```
>
> | Picture | Meaning |
> |---|---|
> | mostly `active`, waiting on `Lock` | lock pile-up; find the root blocker |
> | many `idle in transaction` | application holds transactions open |
> | many `idle`, growing | leak or oversized pools |
> | many `active`, no lock waits | slow queries or CPU/I/O saturation |
>
> For a lock pile-up use `pg_blocking_pids()` and remove the root blocker; the queue drains in seconds. For idle sessions, terminate reviewed ones as a stopgap.
>
> Prevention: a transaction-mode pooler, pool sizes that add up to less than the server limit, `idle_in_transaction_session_timeout`, and alerts at 80% usage.
>
> **Follow-up:** *Why not just allow 2000 connections?* More memory and contention; the lock queue would only get longer.

> [!question]- 50. Right after a deploy every query on one table hangs, but CPU is near zero. Diagnose it.
> This looks like a lock queue. A migration wants `ACCESS EXCLUSIVE`, waits behind a long query, and every later query queues behind the migration.
>
> ```sql
> SELECT pid, pg_blocking_pids(pid) AS blocked_by, state,
>        wait_event_type, now() - xact_start AS xact_age, left(query, 70)
> FROM pg_stat_activity
> WHERE datname = current_database()
> ORDER BY xact_start;
> ```
>
> You will see a long transaction with no blocker, the DDL blocked by it, and many sessions blocked by the DDL.
>
> Fix: `pg_cancel_backend()` on the DDL. Traffic resumes immediately and the long query can continue.
>
> Then re-run the migration safely:
>
> ```sql
> SET lock_timeout = '2s';
> ALTER TABLE orders ADD COLUMN notes text;
> ```
>
> Retry with a pause until it gets the lock. Prevention: `lock_timeout` in all migrations, `log_lock_waits = on`, a migration linter and no long reports on the primary. Also make sure the migration tool does not keep the lock open inside a large transaction.
>
> **Follow-up:** *Why did new SELECTs block if the long query only reads?* The lock queue is ordered; they conflict with the waiting DDL ahead of them.

> [!question]- 51. The primary's disk is filling up and `pg_wal` is huge. What do you check?
> Something is preventing WAL recycling. Check the usual suspects.
>
> ```sql
> SELECT pg_size_pretty(sum(size)) FROM pg_ls_waldir();
> SELECT slot_name, active, wal_status,
>        pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn))
> FROM pg_replication_slots;
> SELECT failed_count, last_failed_wal, last_archived_time FROM pg_stat_archiver;
> SHOW wal_keep_size;
> ```
>
> - **Inactive or lagging slot with large retention:** confirm the consumer is gone, then drop it.
> - **Archive failures:** fix credentials, network or target space; WAL drains by itself. As a last resort, set `archive_command = '/bin/true'`, which breaks PITR continuity, so take a full backup immediately afterwards.
> - **Neither:** check `wal_keep_size`, a heavy write job or failing checkpoints.
>
> If the disk is already full, grow the volume or remove a non-database file. Never delete anything in `pg_wal`.
>
> Prevention: `max_slot_wal_keep_size`, alerts on inactive slots, `failed_count` and WAL size, and a slot-removal step in decommissioning.
>
> **Follow-up:** *Disk is full but WAL is normal?* Look at temp files, table and index bloat, and server logs.

> [!question]- 52. A table has grown to several times its live data and queries are slower. Walk me through it.
> First confirm it is bloat:
>
> ```sql
> SELECT n_live_tup, n_dead_tup, last_autovacuum, autovacuum_count
> FROM pg_stat_user_tables WHERE relname = 'transactions';
> SELECT * FROM pgstattuple_approx('transactions');
> ```
>
> Then ask why vacuum is not keeping up.
>
> 1. **Runs often but removes nothing:** an xmin holder. Check backends, slots, standby feedback and prepared transactions.
> 2. **Runs rarely:** thresholds too high; set a per-table scale factor.
> 3. **Runs for days:** throttled or short on memory; raise the cost limit and work memory.
> 4. **Keeps being cancelled:** repeated DDL or a kill script.
>
> After fixing the cause, a normal `VACUUM` makes space reusable. To give it back to the OS use `pg_repack`, which needs a primary key or suitable unique index and free disk for a full copy. `VACUUM FULL` only in an agreed outage window.
>
> Then `ANALYZE`, and alert on xmin age and dead tuples.
>
> **Follow-up:** *Is it always worth reclaiming?* No. If the table will refill the space, leave it.

> [!question]- 53. Logs warn that a database must be vacuumed within 30 million transactions. What now?
> This is urgent but the database is still writable. Find the oldest objects and what holds the horizon.
>
> ```sql
> SELECT datname, age(datfrozenxid) FROM pg_database ORDER BY 2 DESC;
> SELECT oid::regclass, age(relfrozenxid) FROM pg_class
> WHERE relkind IN ('r','m','t') ORDER BY 2 DESC LIMIT 20;
> SELECT slot_name, age(xmin), age(catalog_xmin) FROM pg_replication_slots;
> SELECT gid, age(transaction) FROM pg_prepared_xacts;
> ```
>
> 1. Remove blockers: old transactions, abandoned slots, orphaned prepared transactions.
> 2. Vacuum the oldest tables manually, worst first: `VACUUM (FREEZE, VERBOSE) big_table;` or, faster in an emergency, plain `VACUUM` with `INDEX_CLEANUP off`.
> 3. Do not kill anti-wraparound autovacuum; raise its cost limit instead.
>
> If writes are already refused, do the same in normal multi-user mode, with plain `VACUUM` (not `FULL` or `FREEZE`): VACUUM still works. Current PostgreSQL documentation advises against the old single-user mode procedure.
>
> Prevention: alert on XID and MultiXact age, and exclude autovacuum workers from "kill long queries" scripts.
>
> **Follow-up:** *Why not `VACUUM FULL`?* It needs XIDs, locks the table and is far slower.

> [!question]- 54. A query that was fast yesterday is slow today with no deploy. How do you approach it?
> Separate "one query" from "everything". Check waits, I/O and locks, then focus.
>
> For one query, a plan change is the main suspect:
>
> ```sql
> EXPLAIN (ANALYZE, BUFFERS, SETTINGS) <query with real parameters>;
> SELECT last_analyze, last_autoanalyze, n_mod_since_analyze, n_dead_tup
> FROM pg_stat_user_tables WHERE relname = 'orders';
> ```
>
> | Finding | Fix |
> |---|---|
> | estimates far from actual | `ANALYZE`, statistics target, extended statistics |
> | fast with literals, slow from app | generic plan: `force_custom_plan` |
> | index invalid or missing | rebuild |
> | same plan, more buffers | bloat or data growth |
> | same plan, same buffers, more time | cache cold, I/O or CPU contention, lock waits |
>
> A range query on recently inserted data is a classic: statistics do not yet know the newest dates, so the planner estimates one row. Analyze that table more often.
>
> Prevention: `auto_explain` for slow plans and history of `pg_stat_statements`.
>
> **Follow-up:** *Would you disable `enable_seqscan`?* Only in a session, to compare plan costs, never as the fix.

> [!question]- 55. Latency spikes every few minutes across all queries. What is your hypothesis and how do you test it?
> Periodic spikes that hit everything suggest checkpoints. Correlate before changing anything.
>
> ```text
> log_checkpoints = on  ->  "checkpoint starting: wal"
> "checkpoint complete: ... write=84 s, sync=12.9 s, longest=4.7 s"
> ```
>
> ```sql
> SELECT num_timed, num_requested, write_time, sync_time FROM pg_stat_checkpointer; -- PG17+
> SELECT backend_type, context, writes, fsyncs FROM pg_stat_io;                     -- PG16+
> ```
>
> Mostly requested checkpoints means `max_wal_size` is too small. A long sync time points at the OS flushing a large backlog.
>
> Fix: raise `max_wal_size`, use `checkpoint_timeout = 15min`, enable `wal_compression`, and tune OS dirty-byte limits. State the trade-off: longer crash recovery, which should be tested against the RTO.
>
> If spikes do not line up, check autovacuum, cron jobs, GIN pending list flushes, cloud volume burst exhaustion and transparent huge pages.
>
> **Follow-up:** *Why not just raise `checkpoint_completion_target`?* It is already 0.9; spreading cannot help when the interval itself is too short.

> [!question]- 56. Someone ran a DELETE that removed millions of rows 30 minutes ago. How do you recover?
> First limit the damage: stop the job and, if needed, the writes that depend on that data. Record the time. Do not restore over production.
>
> 1. Restore the latest suitable base backup to a separate host with archiving disabled.
> 2. Recover to just before the bad transaction, using its XID from `pg_waldump` or a timestamp, with `recovery_target_action = 'pause'`.
> 3. Verify row counts, then export only the lost rows.
> 4. Load them into a staging table in production, check conflicts and foreign keys, insert in a transaction.
>
> ```bash
> pgbackrest --stanza=main --pg1-path=/restore/pitr --type=xid \
>   --target=918204772 --target-exclusive --target-action=pause restore
> ```
>
> Extract and reinsert keeps the good writes made since. It suits a contained deletion. Widespread updates or cascades may force a full cutover, losing later transactions unless you replay them.
>
> Prevention: restricted privileges, batch limits, review of data scripts and rehearsed restores.
>
> **Follow-up:** *Can you undo it from dead tuples?* Not supported, and vacuum may already have removed them.

> [!question]- 57. Replication lag keeps growing. How do you locate the bottleneck?
> Split the pipeline into send, write, flush and replay.
>
> ```sql
> SELECT application_name, state,
>   pg_wal_lsn_diff(pg_current_wal_lsn(), sent_lsn) AS not_sent,
>   pg_wal_lsn_diff(sent_lsn, flush_lsn)            AS in_transit,
>   pg_wal_lsn_diff(flush_lsn, replay_lsn)          AS not_replayed
> FROM pg_stat_replication;
> ```
>
> | Where bytes pile up | Cause | Fix |
> |---|---|---|
> | not sent | walsender, network or a WAL burst | bandwidth, `wal_compression`, throttle the batch job |
> | in transit | network or standby disk flush | faster link or disk |
> | not replayed | single-threaded replay, slow I/O, query conflicts, paused replay | faster storage, shorter queries, `recovery_prefetch` |
>
> Also check `pg_is_wal_replay_paused()` and `recovery_min_apply_delay`.
>
> Do not alert only on `now() - pg_last_xact_replay_timestamp()`: it grows on an idle primary. Use it together with LSN differences.
>
> **Follow-up:** *Why can a primary outrun replay?* Many backends generate WAL in parallel, one startup process applies it.

> [!question]- 58. PostgreSQL restarts randomly and all connections drop. What is going on?
> Check the server log for the reason:
>
> ```text
> server process (PID 31904) was terminated by signal 9: Killed
> terminating any other active server processes
> ```
>
> Signal 9 usually means the OOM killer. Confirm with `dmesg -T`, or in containers with the cgroup `memory.events` and the pod's last termination reason. Signal 11 instead suggests a crash bug, often an extension.
>
> Then find the memory consumer: the log may show the statement that process ran. Check `work_mem × concurrency`, parallel workers, `autovacuum_work_mem × workers`, huge connection counts with large catalog caches, and `shared_buffers` against the real limit. `pg_log_backend_memory_contexts(pid)` (PG14+) dumps a live backend's usage.
>
> Fixes: lower global `work_mem`, pool connections, set per-role values. On dedicated hosts set `vm.overcommit_memory = 2` so allocations fail with an error instead of a kill, and protect the postmaster with `OOMScoreAdjust`.
>
> **Follow-up:** *Why does one kill restart everything?* Shared memory can no longer be trusted.

> [!question]- 59. You must change a primary key from `int` to `bigint` on a huge live table. Plan it.
> `ALTER COLUMN TYPE` rewrites the table and indexes under `ACCESS EXCLUSIVE`, so use expand and contract.
>
> 1. Add `id_new bigint`, nullable.
> 2. A trigger sets `NEW.id_new := NEW.id` on insert and update.
> 3. Backfill in small batches, committing each, watching lag and dead tuples.
> 4. Add `CHECK (id_new IS NOT NULL) NOT VALID`, then `VALIDATE`.
> 5. `CREATE UNIQUE INDEX CONCURRENTLY` on `id_new`.
> 6. In one short transaction with `lock_timeout`: swap the primary key, rename columns, drop the trigger.
>
> What people forget:
>
> - Move the **sequence default or identity** to the new column and drop `NOT NULL` on the old one, or inserts fail after the swap.
> - Widen the sequence itself to `bigint`.
> - Referencing foreign keys need their columns migrated and constraints recreated (`NOT VALID`, then validate).
> - Views, functions and replication depending on the column.
>
> Rehearse on a production-size copy and define rollback before the swap.
>
> **Follow-up:** *Out of IDs right now?* A stopgap is restarting the sequence in the unused negative range, if the application accepts negative IDs.

> [!question]- 60. How would you run a major version upgrade with minimal downtime?
> Choose by downtime budget:
>
> | Method | Downtime | Rollback |
> |---|---|---|
> | dump and restore | hours | old cluster untouched |
> | `pg_upgrade --link` | minutes | old cluster unusable once the new one starts |
> | `pg_upgrade --clone` or copy | minutes to longer | old cluster intact |
> | logical replication | seconds | keep the old one, needs reverse sync for new writes |
>
> Plan: read release notes, inventory extensions in every database, run `pg_upgrade --check`, rehearse on a full-size clone, take a backup.
>
> ```bash
> vacuumdb --all --analyze-in-stages
> ```
>
> Before PG18 `pg_upgrade` carried no planner statistics, so run this immediately. PG18 carries most but not extended statistics. Rebuild or `rsync` standbys, and take a new backup.
>
> For logical replication: copy the schema, subscribe, wait for zero lag, freeze DDL, stop writes, set sequences, repoint.
>
> A hidden trap is an OS upgrade: changed glibc collations can corrupt text indexes. Reindex affected indexes and verify with `amcheck`.
>
> **Follow-up:** *Minor upgrades?* Same data format: upgrade replicas, switch over, upgrade the old primary.

> [!question]- 61. You inherit a PostgreSQL cluster. How do you review its security?
> Go through access, encryption, privileges and audit.
>
> - **`pg_hba.conf`:** first match wins. No `trust`, use `scram-sha-256` or certificates, `hostssl` for remote clients. Check `pg_hba_file_rules`.
> - **TLS:** clients should use `sslmode=verify-full`.
> - **Roles:** few superusers, group roles, separate owner and application roles, no `CREATE` on `public` (default since PG15 for new databases).
> - **Default privileges:** so new tables get the intended grants.
> - **`SECURITY DEFINER` functions:** pin `search_path` and revoke `EXECUTE` from `PUBLIC`.
> - **Row-level security:** owners bypass it unless `FORCE`; superusers and `BYPASSRLS` always do.
> - **Audit:** connection logging and `pgaudit`, without logging sensitive parameters.
>
> ```sql
> SELECT rolname FROM pg_roles WHERE rolsuper OR rolbypassrls;
> ```
>
> With transaction pooling, set tenant context with `SET LOCAL` inside the transaction, or one tenant's setting can leak to another client.
>
> **Follow-up:** *Built-in monitoring role?* `pg_monitor`, instead of superuser.

> [!question]- 62. Would you partition a large events table? How?
> Partition when retention, maintenance or pruning justify it, not just because it is big.
>
> ```sql
> CREATE TABLE events (
>   id bigint GENERATED ALWAYS AS IDENTITY,
>   created_at timestamptz NOT NULL,
>   PRIMARY KEY (id, created_at)
> ) PARTITION BY RANGE (created_at);
> ```
>
> Benefits: drop old data instantly without bloat, smaller indexes, per-partition vacuum, pruning when queries filter on the key.
>
> Costs: unique constraints must include the partition key, queries without the key touch every partition, and thousands of partitions add planning and lock overhead.
>
> Operations: pre-create future partitions (for example with `pg_partman`) and alert before they run out. Remove with `DETACH PARTITION ... CONCURRENTLY` (PG14+). A default partition prevents that concurrent form and slows attaching.
>
> Autovacuum does not analyze the partitioned parent, so run `ANALYZE` on it yourself.
>
> For an existing table, you can attach it as the first partition after adding and validating a matching `CHECK` constraint.
>
> **Follow-up:** *Hash partitioning use?* Spreading load by key; it gives no time-based retention.

> [!question]- 63. What changes when PostgreSQL is managed or runs on Kubernetes?
> Managed services take over hosts, patching, backups and failover mechanics, but not your workload. Autovacuum, bloat, wraparound, slots, indexes, plans and connection counts remain yours. You lose true superuser and OS access, configuration goes through parameter groups and extensions come from an allow-list.
>
> Know the architecture: some offerings replicate storage underneath rather than shipping WAL to replicas, which changes lag and failover behaviour. Test failover time yourself.
>
> On Kubernetes use a mature operator (CloudNativePG, Zalando, Crunchy PGO), not a hand-written StatefulSet.
>
> - Low-latency storage: disk latency is commit latency.
> - Anti-affinity across zones and a PodDisruptionBudget.
> - Memory requests equal to limits.
> - Backups to object storage outside the cluster.
>
> Test node drain, zone loss, operator upgrade and restore before trusting it with data.
>
> **Follow-up:** *Which extensions matter operationally?* `pg_stat_statements`, `pg_repack`, `pgaudit`, `pg_cron` and `pg_partman`; check availability before choosing a platform.

