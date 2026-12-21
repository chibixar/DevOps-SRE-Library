# PostgreSQL — Cheatsheet

## Architecture Components

| Component | Role | Failure signature |
|---|---|---|
| postmaster | Listens, forks one backend per connection, supervises | Any backend `SIGKILL` → all sessions dropped + crash recovery |
| client backend | Parses, plans, executes one session | Memory = `work_mem` × nodes × parallel workers |
| checkpointer | Flushes dirty buffers, writes checkpoint record | I/O spikes every `checkpoint_timeout` / `max_wal_size` |
| background writer | Trickles dirty buffers out | Backends writing buffers themselves (`pg_stat_io`) |
| walwriter | Flushes WAL buffers for async commits | — |
| autovacuum launcher / workers | Schedule and run VACUUM/ANALYZE | All workers on giant tables → small hot tables starve |
| archiver | Runs `archive_command` per WAL segment | Failing command → `pg_wal/` fills disk |
| walsender / walreceiver | Stream WAL to/from standbys and subscribers | Lag, slot retention |
| startup | Replays WAL (crash recovery, standby, PITR) | Single-threaded → standby lag on write-heavy primary |
| shared_buffers | Shared 8 KB page cache | Sized at start (restart) |
| WAL buffers | Shared WAL staging | `wal_buffers` (restart) |
| work_mem area | Per sort/hash node, per backend, per worker | OOM under concurrency |
| Data files | `base/<dboid>/<relfilenode>`, 1 GB segments | — |
| WAL files | `pg_wal/`, 16 MB segments | Disk full → PANIC |

## Isolation Levels (PG-specific)

| Level | Snapshot | PG behavior | Retry on |
|---|---|---|---|
| Read Uncommitted | Per statement | Treated as Read Committed — no dirty reads | — |
| Read Committed (default) | Per statement | UPDATE re-checks latest row version (EvalPlanQual) | — |
| Repeatable Read | Per transaction | Snapshot isolation; phantoms prevented | `40001` concurrent update |
| Serializable | Per transaction | SI + SSI (SIREAD predicate locks); catches write skew | `40001` read/write dependencies |

## Key Parameters

| Parameter | Default | Typical value / formula | Restart? |
|---|---|---|---|
| `shared_buffers` | 128MB | 0.25 × RAM (cap ~8-16 GB common) | Yes |
| `effective_cache_size` | 4GB | 0.5-0.75 × RAM (hint only) | No |
| `work_mem` | 4MB | `(RAM − shared_buffers) / (max_connections × 2-3)`; raise per role | No |
| `hash_mem_multiplier` | 2.0 (PG15+) | Hash nodes get `work_mem` × this | No |
| `maintenance_work_mem` | 64MB | 1-2 GB | No |
| `max_connections` | 100 | Active ≈ `cores × 2 + spindles`; pool the rest | Yes |
| `random_page_cost` | 4.0 | 1.1 on SSD/NVMe/EBS | No |
| `effective_io_concurrency` | 1 (16 PG18) | 200 on SSD | No |
| `wal_buffers` | -1 (1/32 shared_buffers, max 16MB) | -1, or 64MB very write-heavy | Yes |
| `wal_level` | replica | `logical` for logical replication/CDC | Yes |
| `max_wal_size` | 1GB | 4-64 GB, checkpoints time-triggered | No |
| `checkpoint_timeout` | 5min | 15-30min | No |
| `checkpoint_completion_target` | 0.9 | 0.9 | No |
| `archive_mode` | off | on | Yes |
| `archive_timeout` | 0 | 60s (RPO bound on idle systems) | No |
| `max_wal_senders` / `max_replication_slots` | 10 / 10 | ≥ consumers + spare | Yes |
| `max_slot_wal_keep_size` | -1 (unlimited) | Cap below free WAL disk | No |
| `max_parallel_workers_per_gather` | 2 | 2-4 OLTP | No |
| `huge_pages` | try | on with OS hugepages | Yes |
| `shared_preload_libraries` | '' | `pg_stat_statements,pgaudit` | Yes |
| `statement_timeout` | 0 | 30s per app role | No |
| `idle_in_transaction_session_timeout` | 0 | 60s per app role | No |
| `lock_timeout` | 0 | 3-10s for migrations | No |

| `pg_settings.context` | Takes effect |
|---|---|
| `internal` | Never (initdb/compile) |
| `postmaster` | Restart |
| `sighup` | `SELECT pg_reload_conf()` |
| `superuser` / `user` | Reload, `SET`, `ALTER ROLE/DATABASE ... SET` |
| `backend` / `superuser-backend` | New connections after reload |

## Index Types

| Type | Operators | Use case |
|---|---|---|
| B-tree | `= < > BETWEEN IN`, `LIKE 'abc%'` (C / `text_pattern_ops`) | Default, PK/unique, ORDER BY |
| Hash | `=` | Long equality keys (crash-safe PG10+) |
| GIN | `@> <@ && ? @@` | jsonb, arrays, full-text, `pg_trgm` |
| GiST | Overlap, containment, `<->` | PostGIS, ranges, exclusion constraints |
| SP-GiST | Partitioned spaces | IP ranges, quad-trees, prefixes |
| BRIN | Block-range summaries | Huge append-only, physically ordered (timestamps) |
| Partial | `WHERE status = 'pending'` | Index only rows queries touch |
| Expression | `(lower(email))` | Query must use the same expression |
| Covering | `INCLUDE (cols)` PG11+ | Index-only scans |
| Multicolumn | Equality first, range/sort last | Leading-prefix rule |

| Build command | Lock | Note |
|---|---|---|
| `CREATE INDEX` | SHARE — blocks writes | Small tables / maintenance only |
| `CREATE INDEX CONCURRENTLY` | SHARE UPDATE EXCLUSIVE | Not in a txn block; failure → INVALID index |
| `REINDEX INDEX CONCURRENTLY` | SHARE UPDATE EXCLUSIVE | PG12+; failure leaves `_ccnew` |
| `DROP INDEX CONCURRENTLY` | Waits for conflicting txns | Not for constraint indexes |

## Monitoring Queries

| Purpose | SQL |
|---|---|
| Long / idle-in-txn sessions | `SELECT pid, state, now()-xact_start, left(query,100) FROM pg_stat_activity WHERE state <> 'idle' AND xact_start < now()-interval '5 min';` |
| Who blocks whom | `SELECT pid, pg_blocking_pids(pid), left(query,60) FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0;` |
| XID age per DB | `SELECT datname, age(datfrozenxid) FROM pg_database ORDER BY 2 DESC;` |
| Oldest tables (freeze) | `SELECT oid::regclass, age(relfrozenxid) FROM pg_class WHERE relkind IN ('r','m','t') ORDER BY 2 DESC LIMIT 20;` |
| xmin holders: backends | `SELECT pid, greatest(age(backend_xmin), age(backend_xid)) FROM pg_stat_activity WHERE backend_xmin IS NOT NULL OR backend_xid IS NOT NULL ORDER BY 2 DESC;` |
| xmin holders: slots / 2PC | `SELECT slot_name, age(xmin), age(catalog_xmin) FROM pg_replication_slots;` · `SELECT gid, age(transaction) FROM pg_prepared_xacts;` |
| Dead tuples | `SELECT relname, n_dead_tup, last_autovacuum FROM pg_stat_user_tables ORDER BY n_dead_tup DESC LIMIT 20;` |
| HOT ratio | `SELECT relname, 100.0*n_tup_hot_upd/nullif(n_tup_upd,0) FROM pg_stat_user_tables;` |
| Vacuum progress | `SELECT pid, relid::regclass, phase, heap_blks_scanned, heap_blks_total FROM pg_stat_progress_vacuum;` |
| Cache hit % | `SELECT datname, 100.0*blks_hit/nullif(blks_hit+blks_read,0) FROM pg_stat_database;` |
| Top queries | `SELECT queryid, calls, total_exec_time, mean_exec_time FROM pg_stat_statements ORDER BY 3 DESC LIMIT 20;` |
| Replication lag (primary) | `SELECT application_name, pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn), replay_lag FROM pg_stat_replication;` |
| Slot retention | `SELECT slot_name, active, wal_status, pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn) FROM pg_replication_slots;` |
| Replay delay (standby) | `SELECT now() - pg_last_xact_replay_timestamp();` |
| Archiver health | `SELECT failed_count, last_failed_wal, last_failed_time FROM pg_stat_archiver;` |
| Invalid indexes | `SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;` |
| Unused indexes | `SELECT indexrelname, idx_scan FROM pg_stat_user_indexes WHERE idx_scan = 0;` |
| Stats freshness | `SELECT relname, last_autoanalyze, n_mod_since_analyze FROM pg_stat_user_tables ORDER BY 3 DESC;` |
| Pending restart | `SELECT name FROM pg_settings WHERE pending_restart;` |
| Config file errors | `SELECT sourcefile, name, error FROM pg_file_settings WHERE error IS NOT NULL;` |
| Cancel / kill | `SELECT pg_cancel_backend(pid);` · `SELECT pg_terminate_backend(pid);` |

## psql Meta-Commands

| Command | Does |
|---|---|
| `\l` / `\c db` | List databases / connect |
| `\conninfo` | Current connection |
| `\dn` / `\dt schema.*` | Schemas / tables |
| `\d+ table` | Columns, indexes, size, storage |
| `\di` / `\dv` / `\df` | Indexes / views / functions |
| `\du` / `\dp` | Roles / table privileges |
| `\dx` | Installed extensions |
| `\sf func` | Show function source |
| `\x auto` / `\gx` | Expanded output |
| `\timing on` | Per-query time |
| `\watch 5` | Re-run last query every 5s |
| `\copy t TO 'f.csv' CSV HEADER` | Client-side COPY |
| `\i file.sql` / `\e` | Run file / edit in `$EDITOR` |
| `\password role` | Set password without SQL history |

## Backup & Restore Commands

| Task | Command |
|---|---|
| Parallel logical dump | `pg_dump -Fd -j 8 -d app -f /backup/app.dir` |
| Parallel restore | `pg_restore -j 8 -d app_restore /backup/app.dir` |
| Roles + tablespaces | `pg_dumpall --globals-only > globals.sql` |
| Base backup / new standby | `pg_basebackup -h primary -U replicator -D $PGDATA -X stream -R -C -S standby1 -P` |
| Incremental base backup | `pg_basebackup --incremental` + `pg_combinebackup` (PG17+) |
| pgBackRest full | `pgbackrest --stanza=main --type=full backup` |
| pgBackRest catalog / check | `pgbackrest --stanza=main info` · `pgbackrest --stanza=main check` |
| pgBackRest PITR | `pgbackrest --stanza=main --delta --type=time --target="<ts>" --target-action=promote restore` |
| PITR native (PG12+) | `recovery.signal` + `restore_command` + `recovery_target_time` + `recovery_target_action` |
| Rejoin old primary | `pg_rewind --target-pgdata=$PGDATA --source-server='host=new-primary ...'` |

| Logical vs physical | Logical (`pg_dump`) | Physical (pgBackRest etc.) |
|---|---|---|
| Granularity | DB / schema / table | Whole cluster |
| Cross-major | Yes | No |
| PITR | No | Yes (WAL archive) |
| TB-scale speed | Slow (index rebuilds) | Fast, parallel, incremental |

| Tool | Storage | Used by |
|---|---|---|
| pgBackRest | POSIX, S3, GCS, Azure | Crunchy PGO |
| Barman / barman-cloud | Local, S3, Azure, GCS | CloudNativePG |
| WAL-G | S3, GCS, Azure, Swift | Zalando / Spilo |
| `pg_basebackup` | Local / tar | Built in, no retention |

## Physical vs Logical Replication

| | Physical (streaming) | Logical |
|---|---|---|
| Unit | Whole cluster, WAL bytes | Selected tables, row changes |
| `wal_level` | replica | logical |
| Versions | Same major | Cross-major |
| Target writable | No | Yes |
| DDL | Replicated | Not replicated |
| Sequences | Replicated | Not replicated — `setval` before cutover |
| UPDATE/DELETE needs | — | PK or `REPLICA IDENTITY FULL` |
| Failover slots | n/a | PG17+ `failover = true` + `sync_replication_slots` |
| Use | HA, read replicas, PITR base | Upgrades, migrations, CDC |

| `synchronous_commit` | Commit returns after | Loss window |
|---|---|---|
| `off` | WAL in buffers | ~3× `wal_writer_delay`, no corruption |
| `local` | Local flush | Standby may lack commit |
| `remote_write` | Standby wrote to OS | Standby OS crash |
| `on` | Local + sync standby flush | None on sync standby |
| `remote_apply` | Sync standby replayed | None; read-your-writes |

## PgBouncer Modes

| Mode | Server conn returned | Breaks |
|---|---|---|
| `session` | Client disconnect | Nothing; little multiplexing |
| `transaction` | COMMIT / ROLLBACK | Session `SET`, LISTEN/NOTIFY, session advisory locks, `WITH HOLD` cursors, temp tables; prepared statements before 1.21 |
| `statement` | Each statement | Multi-statement transactions rejected |

| Setting / command | Typical |
|---|---|
| `listen_port` | 6432 |
| `max_client_conn` / `default_pool_size` | 5000 / 20 |
| `max_prepared_statements` | 200 (1.21+) |
| `SHOW POOLS;` | `cl_waiting > 0` sustained = pool too small / slow queries |

## Lock Modes & Conflicts

| Table lock | Taken by | Conflicts with |
|---|---|---|
| ACCESS SHARE | `SELECT` | ACCESS EXCLUSIVE |
| ROW SHARE | `SELECT ... FOR UPDATE/SHARE` | EXCLUSIVE, ACCESS EXCLUSIVE |
| ROW EXCLUSIVE | `INSERT`, `UPDATE`, `DELETE` | SHARE, SHARE ROW EXCL, EXCLUSIVE, ACCESS EXCL |
| SHARE UPDATE EXCLUSIVE | VACUUM, ANALYZE, CIC, `VALIDATE CONSTRAINT`, `DETACH ... CONCURRENTLY` | Itself, SHARE, SHARE ROW EXCL, EXCLUSIVE, ACCESS EXCL |
| SHARE | `CREATE INDEX` | ROW EXCL, SHARE UPDATE EXCL, SHARE ROW EXCL, EXCLUSIVE, ACCESS EXCL |
| SHARE ROW EXCLUSIVE | `CREATE TRIGGER`, `ADD FOREIGN KEY` | ROW EXCL and above, itself |
| EXCLUSIVE | `REFRESH MATERIALIZED VIEW CONCURRENTLY` | All except ACCESS SHARE |
| ACCESS EXCLUSIVE | DROP, TRUNCATE, VACUUM FULL, CLUSTER, most `ALTER TABLE` | Everything, incl. SELECT |

| Row lock | Conflicts with |
|---|---|
| FOR KEY SHARE | FOR UPDATE |
| FOR SHARE | FOR NO KEY UPDATE, FOR UPDATE |
| FOR NO KEY UPDATE | FOR SHARE, FOR NO KEY UPDATE, FOR UPDATE |
| FOR UPDATE | All row locks |

| Safe DDL | Rule |
|---|---|
| Any DDL | `SET lock_timeout = '3s'` + retry |
| `ADD COLUMN` constant default | Metadata-only PG11+; volatile default rewrites |
| Constraints / FKs | `NOT VALID`, then `VALIDATE CONSTRAINT` |
| Column type change | New column + batched backfill + swap |
| Indexes | `CONCURRENTLY`, then check `indisvalid` |

## Vacuum Parameters

| Parameter | Default | Tuning |
|---|---|---|
| `autovacuum_max_workers` | 3 | 5-10 many tables; restart pre-PG18 |
| `autovacuum_naptime` | 1min | Per-DB wake interval |
| `autovacuum_vacuum_threshold` | 50 | Base dead tuples |
| `autovacuum_vacuum_scale_factor` | 0.2 | 0.01-0.05 per large table |
| `autovacuum_vacuum_insert_threshold` / `_scale_factor` | 1000 / 0.2 | PG13+ insert-only tables |
| `autovacuum_analyze_threshold` / `_scale_factor` | 50 / 0.1 | When ANALYZE runs |
| `autovacuum_vacuum_cost_limit` | -1 (200) | 1000-2000 on SSD; shared by workers |
| `autovacuum_vacuum_cost_delay` | 2ms | 0 = unthrottled |
| `autovacuum_freeze_max_age` | 200M | Forces anti-wraparound vacuum |
| `vacuum_freeze_min_age` / `_table_age` | 50M / 150M | Freeze / aggressive vacuum |
| `vacuum_failsafe_age` | 1.6B | PG14+ drops throttling |
| `autovacuum_work_mem` | -1 (→ maintenance_work_mem) | 1 GB cap removed PG17 |
| Trigger formula | — | `n_dead_tup > threshold + scale_factor × reltuples` |

| Operation | Lock | Use |
|---|---|---|
| `VACUUM` | SHARE UPDATE EXCLUSIVE | Routine, space reusable, file not shrunk |
| `VACUUM (FREEZE)` | SHARE UPDATE EXCLUSIVE | Pre-wraparound, after bulk load |
| `VACUUM FULL` | ACCESS EXCLUSIVE | Almost never — use `pg_repack` |
| `ANALYZE` | SHARE UPDATE EXCLUSIVE | After loads and major upgrades |

| XID number | Meaning |
|---|---|
| ~2.1B | Wraparound horizon (2^31) |
| ~40M before limit | Warnings start |
| ~3M before limit | New XIDs refused (PG14+) |
| > 1B / > 1.5B | Alert warn / page |

## Symptom → Cause → First Query

| Symptom | Likely cause | First query / check |
|---|---|---|
| `too many clients already` | No pooler, leak, slow queries | `pg_stat_activity` group by `state`, `application_name` |
| Table hangs after deploy | DDL queued for ACCESS EXCLUSIVE | `pg_blocking_pids()` blocking tree |
| Primary disk full | Inactive slot, failing archiver, temp files | `pg_replication_slots`, `pg_stat_archiver`, `temp_bytes` |
| Table/indexes keep growing | xmin pinned, autovacuum too slow | xmin-holder queries, `n_dead_tup` |
| `not accepting commands that assign new transaction IDs` | XID wraparound protection | `age(datfrozenxid)` |
| Sudden plan regression | Stale stats, generic plan, skew | `EXPLAIN (ANALYZE, BUFFERS)` estimate vs actual |
| Cluster restarts randomly | OOM killer on a backend | `dmesg`, log `terminated by signal 9` |
| Replica queries cancelled | Hot standby conflicts | `pg_stat_database_conflicts` |
| Replica lag under load | Single-threaded replay, slow standby I/O | `pg_stat_replication` lag columns |
| Writes slow after index migration | Leftover INVALID index | `pg_index WHERE NOT indisvalid` |
| Slow after major upgrade | No statistics | `last_analyze IS NULL` → `vacuumdb --all --analyze-in-stages` |
| Two primaries | Failover without fencing | Timelines on both → fence, `pg_rewind` loser |
| Checkpoints too frequent | `max_wal_size` too small | `pg_stat_checkpointer` requested vs timed |
| `no partition of relation found for row` | Missing future partition | Furthest partition bound vs now |

## Gotcha One-Liners

| Area | Gotcha |
|---|---|
| Process model | One OOM-killed backend restarts every session — budget `work_mem`, `vm.overcommit_memory=2` |
| Isolation | RR/Serializable need app retries on `40001` and `40P01` |
| Autovacuum | Stuck vacuum → find xmin holder first; killing anti-wraparound vacuum is futile |
| WAL | Failing `archive_command` never discards WAL — alert on `failed_count` and `pg_wal` size |
| Durability | Never `fsync = off` / `full_page_writes = off` |
| Indexing | Failed CIC leaves INVALID index that still slows writes |
| Planner | 100× estimate/actual mismatch = statistics, not a missing index |
| Replication | Inactive slot = top cause of primary disk full — set `max_slot_wal_keep_size` |
| Sync replication | Single sync standby down blocks all commits — use `ANY 1 (s1, s2)` |
| HA | Async + auto failover = last commits lost by design |
| Backup | `pg_dump` skips roles; untested DR is a hypothesis |
| Pooling | Idle-in-transaction pins locks, pool slot and (with an XID or snapshot) xmin — set the timeout |
| Pooling | `idle_session_timeout` behind a pooler kills pooled server connections |
| Partitioning | DEFAULT partition blocks `DETACH ... CONCURRENTLY` and slows `ATTACH` |
| Tuning | Global `work_mem = 1GB` = OOM; raise per role or `SET LOCAL` |
| Monitoring | `pg_stat_*` cumulative and per node — use deltas, check replicas |
| Security | `log_statement = 'all'` leaks bind parameters into logs |
| Extensions | Top `pg_upgrade --check` failure — inventory `pg_extension` in every DB |
| Upgrades | `--link` is one-way; pre-PG18 no stats carried → ANALYZE |
| OS upgrade | glibc 2.28 collation change corrupts text indexes — ICU or reindex |
| Kubernetes | Requests = limits; test drain, zone loss, restore on your operator version |
