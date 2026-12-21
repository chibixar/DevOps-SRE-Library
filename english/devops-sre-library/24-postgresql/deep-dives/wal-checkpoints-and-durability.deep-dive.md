# Deep Dive: WAL, Checkpoints & Durability

The write-ahead log is simultaneously PostgreSQL's crash-recovery mechanism, its replication transport, and its PITR source. This file covers the physical write path, the exact durability guarantee of each `synchronous_commit` level, checkpoint behaviour, and the archiving failure mode that fills a disk.

> **Key insight:** WAL is the only thing that must reach durable storage at commit. Data pages do not. Everything about checkpoint tuning is a negotiation over *when* the deferred data-page writes are allowed to happen.

---

## WAL Records and LSNs

A **LSN (Log Sequence Number)** is a 64-bit byte offset into the notional infinite WAL stream, printed as two hex halves:

```
       0/16B3A58
       ^   ^
       |   +-- low 32 bits  (byte offset within the 4 GB segment group)
       +------ high 32 bits
```

```sql
SELECT pg_current_wal_lsn();                              -- 0/16B3A58
SELECT pg_walfile_name(pg_current_wal_lsn());             -- 000000010000000000000016
SELECT pg_wal_lsn_diff('0/17000000','0/16B3A58');         -- 3458472  (bytes)
SELECT pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained,
       slot_name FROM pg_replication_slots;
```

**WAL file naming** — `TTTTTTTTXXXXXXXXYYYYYYYY`, 24 hex chars: 8 for the **timeline**, 8 for the high LSN half, 8 for the segment number. Default segment size is 16 MB (`--wal-segsize` at `initdb` can set 1 MB–1 GB).

**A WAL record's structure:**

| Part | Contents |
|---|---|
| `XLogRecord` header | `xl_tot_len`, `xl_xid`, `xl_prev` (back-link to previous record), `xl_info`, `xl_rmid` (resource manager), `xl_crc` |
| Block references | Per referenced page: relfilenode, fork, block number, and either a delta or a **full page image** |
| Main data | Resource-manager-specific payload (the actual tuple, the index key, the commit record, …) |

- **`xl_prev` chains every record backwards** — recovery detects the end of valid WAL when the back-link or CRC stops matching, which is how a partially written final record is safely discarded.
- **`pg_waldump`** decodes it, invaluable when diagnosing what generated WAL volume:

```bash
pg_waldump -p /var/lib/postgresql/17/main/pg_wal \
  --start 0/16000000 --end 0/17000000 --stats=record
# Type                     N      (%)    Record size   (%)  FPI size   (%)
# Heap/HOT_UPDATE      41203  (38.1)        3,214,634 (21.4) 18,442,240 (61.2)
# Btree/INSERT_LEAF    29884  (27.6)        1,912,576 (12.7)  6,103,040 (20.3)
```

**Gotcha:** `pg_current_wal_lsn()` on a standby raises an error — standbys expose `pg_last_wal_receive_lsn()` and `pg_last_wal_replay_lsn()` instead. Monitoring scripts that do not branch on `pg_is_in_recovery()` break silently at failover.

---

## The Write Path

```
 backend: INSERT/UPDATE
      |
      | 1. pin + modify the data page in shared_buffers   (page now DIRTY)
      | 2. build the WAL record, copy into the WAL BUFFER (wal_buffers, shared)
      v
 COMMIT
      |
      | 3. XLogFlush(commit_lsn): write() WAL buffer -> OS page cache
      | 4. fsync()/fdatasync() the WAL segment file  <-- the durability point
      | 5. (if synchronous replication) wait for standby ack
      v
 client receives COMMIT ack
      .
      .  (later, asynchronously)
      .
 bgwriter / checkpointer: write dirty DATA pages to the OS, then fsync at checkpoint
```

| Rule | Statement |
|---|---|
| **WAL-before-data** | A dirty data page may never reach disk before the WAL record describing its change is flushed. Enforced by comparing the page's `pd_lsn` against the WAL flush position. |
| **Commit = WAL durable** | A commit is acknowledged once the WAL up to the commit LSN is fsynced (and acked by sync standbys). Data pages may still be dirty in memory for minutes. |
| **Recovery = replay** | On crash, redo from the last checkpoint's REDO pointer forward. Data pages lost from memory are reconstructed from WAL. |

Relevant knobs:

| Parameter | Default | Note |
|---|---|---|
| `wal_buffers` | `-1` → 1/32 of `shared_buffers`, capped at 16 MB | Raise to 64 MB on very high-commit-rate systems |
| `wal_writer_delay` | 200 ms | WAL writer's background flush interval |
| `wal_level` | `replica` | `minimal` / `replica` / `logical` |
| `wal_sync_method` | platform | `fdatasync` on Linux; verify with `pg_test_fsync` |
| `fsync` | `on` | **Never turn off in production.** Off = corruption on power loss, not just data loss |
| `full_page_writes` | `on` | See below |
| `wal_compression` | `off` (PG15+ accepts `lz4`/`zstd`) | Compresses full-page images only |

```bash
# Measure what your storage actually gives you — run before choosing fsync settings
pg_test_fsync -f /var/lib/postgresql/17/main/pg_wal/testfile
#  fdatasync            12,431.882 ops/sec      80 usecs/op    <- good NVMe
#  fdatasync               118.402 ops/sec    8446 usecs/op    <- spinning disk / bad EBS
```

**Gotcha:** `fsync = off` is sometimes recommended for "load testing" or "a replica we can rebuild". It does not merely risk losing recent commits — it risks an *unrecoverable, internally inconsistent cluster* after an OS crash or power loss, because data pages can reach disk before their WAL. `synchronous_commit = off` is the safe way to trade durability for speed; `fsync = off` is not.

---

## `synchronous_commit` Levels in Full

```sql
SET synchronous_commit = 'off';            -- per-session
ALTER DATABASE reporting SET synchronous_commit = 'off';
ALTER SYSTEM SET synchronous_commit = 'remote_apply';
```

| Value | Waits for | Survives primary OS crash | Survives primary disk loss | Failure window | Typical use |
|---|---|---|---|---|---|
| `off` | Nothing — commit returns immediately, WAL flushed in background | **No** | No | up to `3 × wal_writer_delay` (≈600 ms) of committed transactions lost | High-volume ingest, audit logs, anything replayable |
| `local` | Local WAL fsync only (ignores sync standbys even if configured) | Yes | No | None locally | Bulk loads on a cluster that is otherwise synchronous |
| `on` (default, no sync standbys) | Local WAL fsync | Yes | No | None locally | Default |
| `on` (with `synchronous_standby_names`) | Local fsync **+** standby has **written to OS** and **fsynced** its WAL | Yes | Yes | None, if the standby's disk survives | Standard synchronous HA |
| `remote_write` | Local fsync + standby has `write()`n WAL to its **OS cache** (not fsynced) | Yes | Yes, unless standby OS also crashes | Loses data only on *simultaneous* primary disk loss + standby OS crash | Cheaper sync replication |
| `remote_apply` | Local fsync + standby fsynced **and replayed** the WAL | Yes | Yes | None | Read-your-writes on a read replica |

```
                 primary                              standby
 off          [buffer]  --ack-->                        n/a
 local        [buffer]->[fsync] --ack-->                n/a
 remote_write [buffer]->[fsync] ----------> [OS cache]  --ack-->
 on           [buffer]->[fsync] ----------> [OS]->[fsync] --ack-->
 remote_apply [buffer]->[fsync] ----------> [OS]->[fsync]->[replay] --ack-->
                 ^                                        ^
                 +--------- latency grows left to right --+
```

- **`off` is per-transaction and safe in a specific sense** — it never causes corruption or torn pages, only loss of the most recent commits. The database always comes back consistent.
- **`remote_apply` adds the standby's replay latency to every commit**, and replay on the standby can be paused by a conflicting query — making primary commit latency hostage to standby query behaviour.
- **Mixed mode is the real-world pattern:** cluster default `on`, with `SET LOCAL synchronous_commit = 'off'` inside bulk-ingest transactions.

**Gotcha:** `synchronous_commit = on` with `synchronous_standby_names` set and **zero** healthy standbys causes every commit to hang indefinitely. This is intentional (it is what "synchronous" means), but it turns a standby outage into a primary outage. See the quorum configuration in `postgresql-replication-and-failover.deep-dive.md`.

---

## Group Commit

When many backends commit concurrently, PostgreSQL amortises fsyncs: the first backend to reach `XLogFlush` becomes the writer and flushes everything in the WAL buffer, satisfying all concurrent waiters with one fsync.

| Parameter | Default | Behaviour |
|---|---|---|
| `commit_delay` | `0` µs | The leader *sleeps* this long before flushing, to collect more commits |
| `commit_siblings` | `5` | Only apply `commit_delay` if at least this many transactions are active |

- **Group commit happens for free** under concurrency — the explicit `commit_delay` tuning is only worth it on slow-fsync storage with a high commit rate.
- **Rule of thumb for `commit_delay`:** set it to roughly half of a single fsync's measured duration (`pg_test_fsync`), never more. On NVMe (80 µs fsync) it is pointless; on a 8 ms-fsync device with 500 commits/s it can multiply throughput.

**Gotcha:** `commit_delay` adds latency to *every* commit, including the single-transaction case if `commit_siblings` is satisfied by unrelated idle-but-active backends. Measuring p99 commit latency before and after is mandatory, not optional.

---

## Full-Page Writes and Torn Pages

**The problem:** PostgreSQL's page is 8 KB; a storage device's atomic write unit is typically 512 B or 4 KB. A crash mid-write can leave a page with some sectors new and some old — a **torn page**. A WAL record containing only a delta ("change byte 1200 of this page") cannot repair a page whose other half is garbage.

**The solution:** after each checkpoint, the *first* modification of each page writes the **entire 8 KB page image (FPI)** into WAL. Recovery overwrites the page wholesale from the FPI, then applies deltas on top.

```
checkpoint at T0
   |
   |-- first UPDATE touching page 4711 -> WAL record carries FULL 8 KB image
   |-- second UPDATE touching page 4711 -> WAL record carries only the delta (~100 B)
   |-- third  UPDATE touching page 4711 -> delta
   |
checkpoint at T1
   |
   |-- next UPDATE touching page 4711 -> FULL IMAGE AGAIN
```

| Consequence | Detail |
|---|---|
| **WAL volume spikes right after each checkpoint** | A sawtooth in WAL bytes/s that correlates exactly with checkpoint timing |
| **Shorter checkpoint intervals = more FPIs** | Halving `checkpoint_timeout` can nearly double WAL volume on a random-update workload |
| **`wal_compression` mitigates it** | Compresses FPIs only. `lz4` (PG15+) typically 50–65% reduction at ~2% CPU; `pglz` ~40% at higher CPU |
| **Safe to disable only on ZFS/btrfs with CoW, or storage with guaranteed 8 KB atomicity** | On EBS, GCE PD, and most SANs the guarantee does not exist — leave it on |

```sql
ALTER SYSTEM SET wal_compression = 'lz4';   -- PG15+; 'on' (=pglz) on PG9.5-14
SELECT pg_reload_conf();

-- Measure FPI share of your WAL:
SELECT wal_records, wal_fpi, wal_bytes,
       round(100.0*wal_fpi/NULLIF(wal_records,0),1) AS pct_records_with_fpi
FROM pg_stat_wal;   -- PG14+
```

**Gotcha:** turning `full_page_writes` off to reduce WAL volume is the single most dangerous "optimisation" in PostgreSQL tuning. It does not cause data loss on crash — it causes **silent page corruption** that may not surface for weeks, and that no backup taken after the corruption will fix.

---

## Checkpoints

A checkpoint guarantees that every data page dirtied before the checkpoint's REDO point has reached disk, so recovery never needs WAL older than that point.

```
CHECKPOINT SEQUENCE
 1. Record the REDO pointer = current WAL insert position.
 2. Scan all of shared_buffers, mark every currently-dirty buffer BM_CHECKPOINT_NEEDED.
 3. Write those buffers out, SPREAD over checkpoint_completion_target of the interval.
 4. fsync every file that was written (the "sync phase" — historically the latency spike).
 5. Write the checkpoint WAL record; update pg_control.
 6. Recycle/remove WAL segments older than the new REDO point (bounded by max_wal_size,
    wal_keep_size, replication slots, and archive status).
```

**Two independent triggers:**

| Trigger | Parameter | `pg_stat_bgwriter` counter (PG16 and older) |
|---|---|---|
| Time elapsed | `checkpoint_timeout` (default **5 min**, commonly set 15–30 min) | `checkpoints_timed` |
| WAL volume since last checkpoint exceeded the budget | `max_wal_size` (default **1 GB**, commonly 16–64 GB) | `checkpoints_req` |
| Explicit | `CHECKPOINT;`, shutdown, `pg_basebackup`, `pg_backup_start` | `checkpoints_req` |

> **Key insight:** `checkpoints_req` substantially exceeding `checkpoints_timed` means `max_wal_size` is too small. The database is being forced into checkpoints by WAL pressure rather than on a predictable schedule, which maximises FPI volume and concentrates I/O.

**Spread checkpoints:** `checkpoint_completion_target` (default **0.9** since PG14, **0.5** before) says what fraction of the interval the write phase should be stretched over.

```
checkpoint_timeout = 15 min, completion_target = 0.9

 |<----------------- 15 min -------------------->|
 |<--------- 13.5 min of spread writes ------->|  |
 [checkpoint start]                          [sync][idle][next checkpoint]
                                               ^
                                   fsync storm still concentrated here
```

**Checkpointer vs background writer:**

| | Checkpointer | Background writer |
|---|---|---|
| Goal | Bound crash-recovery time; make WAL recyclable | Keep clean buffers available so backends don't write their own |
| Writes | All buffers dirty at checkpoint start | A trickle from the clock-sweep's "about to be evicted" end |
| Parameters | `checkpoint_timeout`, `max_wal_size`, `checkpoint_completion_target`, `checkpoint_flush_after` | `bgwriter_delay` (200 ms), `bgwriter_lru_maxpages` (100), `bgwriter_lru_multiplier` (2.0), `bgwriter_flush_after` |
| Failure mode | I/O storm at sync phase | Backends perform their own writes (`buffers_backend`) — the worst case, as it stalls query execution |

```sql
-- PG16 and older. PG17+: pg_stat_checkpointer (num_timed, num_requested); buffers_backend* -> pg_stat_io
SELECT checkpoints_timed, checkpoints_req,
       round(100.0*checkpoints_req/NULLIF(checkpoints_timed+checkpoints_req,0),1) AS pct_forced,
       checkpoint_write_time, checkpoint_sync_time,
       buffers_checkpoint, buffers_clean, buffers_backend, buffers_backend_fsync,
       maxwritten_clean
FROM pg_stat_bgwriter;
```

| Counter | What a bad value means |
|---|---|
| `buffers_backend` high vs `buffers_clean` | bgwriter too timid — raise `bgwriter_lru_maxpages`, lower `bgwriter_delay` |
| `buffers_backend_fsync > 0` | The fsync request queue overflowed; backends fsynced themselves. Always pathological |
| `maxwritten_clean` high | bgwriter hit its per-round page cap repeatedly — raise `bgwriter_lru_maxpages` |
| `checkpoint_sync_time` large | fsync storm; tune `checkpoint_flush_after` and OS dirty ratios |

**Gotcha:** raising `checkpoint_timeout` reduces checkpoint frequency and FPI volume — but it directly increases crash-recovery time, because recovery replays from the last checkpoint. A 30-minute checkpoint interval on a write-heavy system can mean 10+ minutes of redo after a crash. That is an RTO decision, not just a performance one.

---

## Crash Recovery

```
startup:
  read pg_control -> last checkpoint location, REDO pointer, state = "in production"
                     (state != "shut down" ==> crash recovery required)
  |
  v
  REDO: replay every WAL record from the REDO pointer forward
        - for each record, read the page; if page LSN >= record LSN, SKIP (already applied)
        - if the record has an FPI, overwrite the page unconditionally
  |
  v
  reach end of valid WAL (CRC/xl_prev mismatch, or archive exhausted)
  |
  v
  UNDO: none. PostgreSQL has no undo phase -- uncommitted transactions are simply
        never visible, because their XIDs are not marked committed in pg_xact.
  |
  v
  run a checkpoint, open for connections
```

- **No undo phase** is a direct consequence of MVCC: aborted transactions leave dead tuples that VACUUM cleans up later, rather than being rolled back at recovery time.
- **Recovery is single-threaded** for redo apply (prefetch helps: `recovery_prefetch = try`, PG15+). Recovery throughput is typically 1/3 to 1/2 of the write throughput that generated the WAL.
- **Estimate recovery time** as `WAL bytes since last checkpoint ÷ measured redo rate`. Measure the redo rate on a standby, where it is directly observable.

> **Gotcha:** a database that takes 20 minutes to start after an OOM kill is almost never "corrupted" — it is doing redo.
>
> - **Don't restart it** — killing and restarting repeatedly (because "it's hung") restarts redo from the same checkpoint each time and guarantees it never finishes.
> - **How to watch progress** — no connections are accepted during crash recovery, so no views; watch the log for `redo starts at`, `redo in progress` (PG15+) and `redo done`. `pg_last_wal_replay_lsn()` helps only on a hot standby.

---

## WAL Archiving Mechanics

```ini
# postgresql.conf
wal_level = replica
archive_mode = on
archive_timeout = 60              # force a segment switch at least this often (RPO floor)
archive_command = 'test ! -f /archive/%f && cp %p /archive/%f'
# PG15+: archive_library = 'pgbackrest' as a shared-library alternative (no fork per segment)
```

| Placeholder | Expands to |
|---|---|
| `%p` | Path to the WAL file to archive, relative to the data directory |
| `%f` | Bare filename of the WAL file |

**The contract:** `archive_command` must return exit 0 **only if** the segment is durably stored. On non-zero, PostgreSQL retries the *same* segment forever and archives nothing further.

```
archive_command fails (bad credentials / S3 outage / full archive disk)
        |
        v
  pg_wal/archive_status/<seg>.ready files accumulate
        |
        v
  WAL segments are NOT recycled or removed, regardless of max_wal_size
        |              (max_wal_size is a SOFT target, not a hard cap)
        v
  pg_wal grows without bound
        |
        v
  PANIC: could not write to file "pg_wal/xlogtemp.NNN": No space left on device
        |
        v
  *** DATABASE SHUTS DOWN ***
```

```sql
-- The monitoring query every PostgreSQL deployment must have:
SELECT archived_count, failed_count, last_archived_wal, last_archived_time,
       last_failed_wal, last_failed_time,
       now() - last_archived_time AS since_last_success
FROM pg_stat_archiver;

-- Backlog depth, directly:
SELECT count(*) AS ready_segments
FROM pg_ls_dir('pg_wal/archive_status') f WHERE f LIKE '%.ready';

-- Total pg_wal size:
SELECT pg_size_pretty(sum(size)) FROM pg_ls_waldir();
```

| Alert | Threshold | Why |
|---|---|---|
| `failed_count` increasing | any increase over 5 min | Archiving is broken *now* |
| `now() - last_archived_time` | > 5 × `archive_timeout` | RPO is silently degrading |
| `.ready` file count | > 50 | Backlog building, disk-fill countdown started |
| `pg_wal` size | > 70% of its filesystem | Hard outage imminent |

**Emergency response when pg_wal is filling:** never `rm` files from `pg_wal` — that destroys the cluster. Instead:
1. Fix or temporarily neutralise the archive target.
2. If the archive is permanently lost, `ALTER SYSTEM SET archive_command = '/bin/true'; SELECT pg_reload_conf();` — this *abandons PITR continuity* and forces an immediate new base backup, but it saves the database.
3. Check for abandoned replication slots too (`pg_replication_slots.active = false`) — they cause the identical symptom; see the distinction table in `postgresql-troubleshooting-playbook.deep-dive.md`.

**Gotcha:** `archive_command = 'cp %p /archive/%f'` without the `test ! -f` guard will happily overwrite an existing archived segment. After a timeline divergence this can silently corrupt the archive, and the corruption is only discovered during a restore — the single most expensive moment to discover it.

---

## Worked Example: Periodic Latency Spikes Traced to Checkpoint I/O

**Symptom:** a payments API on PostgreSQL 15 shows p99 latency spiking from 18 ms to 1,400 ms. The spikes are **regular, roughly every 4 minutes**, visible in both application metrics and `pg_stat_statements` mean times. CPU is flat at 35%. The DBA's first hypothesis, "a slow query", is ruled out — *all* queries slow down simultaneously.

### Step 1 — correlate with checkpoints

```bash
grep -E 'checkpoint (starting|complete)' /var/log/postgresql/postgresql-15-main.log | tail -4
```

```
2026-05-08 11:02:14 UTC LOG:  checkpoint starting: wal
2026-05-08 11:03:51 UTC LOG:  checkpoint complete: wrote 184203 buffers (70.3%);
    0 WAL file(s) added, 0 removed, 61 recycled; write=84.112 s, sync=12.904 s,
    total=97.388 s; sync files=218, longest=4.771 s, average=0.059 s;
    distance=998412 kB, estimate=1021744 kB
2026-05-08 11:06:09 UTC LOG:  checkpoint starting: wal
2026-05-08 11:07:48 UTC LOG:  checkpoint complete: wrote 191044 buffers (72.9%); ...
```

Three facts jump out:
- **`checkpoint starting: wal`** — triggered by `max_wal_size`, not by timeout.
- **Every ~4 minutes**, against a `checkpoint_timeout` of 5 minutes — so WAL pressure wins almost every time.
- **`sync=12.904 s`, `longest=4.771 s`** — a single fsync took 4.8 s. That is the latency spike.

### Step 2 — read the counters

```sql
SELECT checkpoints_timed, checkpoints_req,
       checkpoint_write_time/1000 AS write_s, checkpoint_sync_time/1000 AS sync_s,
       buffers_checkpoint, buffers_clean, buffers_backend, buffers_backend_fsync,
       maxwritten_clean, stats_reset
FROM pg_stat_bgwriter;
```

```
 checkpoints_timed | checkpoints_req | write_s  | sync_s  | buffers_checkpoint | buffers_clean | buffers_backend | buffers_backend_fsync | maxwritten_clean
-------------------+-----------------+----------+---------+--------------------+---------------+-----------------+-----------------------+------------------
                41 |            2884 | 242891.4 | 37204.9 |         528_410_033 |    11_204_881 |     182_994_120 |                  1047 |           88_412
```

| Observation | Reading |
|---|---|
| `checkpoints_req` 2884 vs `checkpoints_timed` 41 | **98.6% of checkpoints are WAL-forced.** `max_wal_size` is far too small |
| `buffers_backend` 183 M vs `buffers_clean` 11 M | Backends are writing their own buffers 16× more often than bgwriter does — bgwriter is useless at current settings |
| `buffers_backend_fsync` = 1047 | The fsync request queue overflowed 1047 times. Pathological |
| `maxwritten_clean` = 88 K | bgwriter hit its 100-page round cap constantly |

### Step 3 — current configuration

```sql
SELECT name, setting, unit FROM pg_settings
WHERE name IN ('max_wal_size','min_wal_size','checkpoint_timeout',
               'checkpoint_completion_target','shared_buffers','bgwriter_delay',
               'bgwriter_lru_maxpages','bgwriter_lru_multiplier','wal_compression',
               'checkpoint_flush_after','wal_buffers');
```

```
          name                | setting | unit
------------------------------+---------+------
 bgwriter_delay               | 200     | ms
 bgwriter_lru_maxpages        | 100     |
 bgwriter_lru_multiplier      | 2       |
 checkpoint_completion_target | 0.9     |
 checkpoint_flush_after       | 32      | 8kB
 checkpoint_timeout           | 300     | s
 max_wal_size                 | 1024    | MB     <-- default, never tuned
 min_wal_size                 | 80      | MB
 shared_buffers               | 32768   | 8kB    <-- 256 MB on a 64 GB machine
 wal_buffers                  | 2048    | 8kB
 wal_compression              | off     |
```

**CONFIRMED hypothesis:** `max_wal_size = 1 GB` on a workload generating ~250 MB of WAL/minute forces a checkpoint every ~4 minutes. Each forced checkpoint (a) dumps 70% of shared buffers in a sync storm, and (b) causes every subsequent page modification to emit a full-page image, which inflates WAL volume, which triggers the next checkpoint sooner — a self-reinforcing loop.

### Step 4 — the changes

```sql
-- Checkpoint pressure: budget ~30 min of WAL between checkpoints.
ALTER SYSTEM SET max_wal_size = '32GB';
ALTER SYSTEM SET min_wal_size = '4GB';          -- keep recycled segments, avoid create/unlink churn
ALTER SYSTEM SET checkpoint_timeout = '15min';
ALTER SYSTEM SET checkpoint_completion_target = 0.9;
ALTER SYSTEM SET checkpoint_flush_after = '256kB';   -- hint the OS to write back incrementally

-- Cut FPI volume, which is now the dominant WAL component.
ALTER SYSTEM SET wal_compression = 'lz4';
ALTER SYSTEM SET wal_buffers = '64MB';

-- Make bgwriter actually do its job.
ALTER SYSTEM SET bgwriter_delay = '50ms';
ALTER SYSTEM SET bgwriter_lru_maxpages = 1000;
ALTER SYSTEM SET bgwriter_lru_multiplier = 4.0;

-- Buffer cache was absurdly small for 64 GB RAM (requires restart).
ALTER SYSTEM SET shared_buffers = '16GB';
```

```bash
# OS side: stop the kernel accumulating a huge dirty page backlog that lands in one fsync.
sysctl -w vm.dirty_background_bytes=67108864   # 64 MB
sysctl -w vm.dirty_bytes=268435456             # 256 MB
# persist in /etc/sysctl.d/30-postgresql.conf

# shared_buffers change requires a restart:
systemctl restart postgresql@15-main
```

```sql
SELECT pg_stat_reset_shared('bgwriter');   -- baseline the counters after the change
```

### Step 5 — result after 24 hours

| Metric | Before | After |
|---|---|---|
| Checkpoint interval | ~4 min (WAL-forced) | 15 min (timed) |
| `checkpoints_req` / total | 98.6% | 1.2% |
| `checkpoint_sync_time` per checkpoint | 12.9 s (longest fsync 4.77 s) | 1.4 s (longest 0.21 s) |
| `buffers_backend` / `buffers_clean` ratio | 16.3 | 0.08 |
| `buffers_backend_fsync` | 1047 | 0 |
| WAL generated per hour | 14.8 GB | 5.1 GB (`lz4` on FPIs + 4× fewer checkpoints) |
| API p99 latency | 1,400 ms spikes every 4 min | 31 ms, no periodic spikes |
| Crash-recovery estimate | ~40 s | ~5 min (**accepted trade-off**) |

> **Key insight:** the dominant fix was `max_wal_size`, not `checkpoint_completion_target`. Spreading a checkpoint over 90% of a 4-minute interval cannot help when the interval itself is forced to be 4 minutes by WAL pressure — `completion_target` only shapes I/O *within* an interval, while `max_wal_size` controls how often the interval happens at all, and it is the latter that also governs full-page-write volume.

**Gotcha:** the 15-minute checkpoint interval traded a latency problem for a longer recovery time. That trade must be stated explicitly against the service's RTO and tested — measure actual redo duration by crashing a staging replica mid-load, don't estimate it. See `pitr-and-backup-tooling.deep-dive.md` for how the same WAL volume affects restore time.

---

## Cross-References

- `pitr-and-backup-tooling.deep-dive.md` — what the archived WAL is actually *for*, and recovery targets.
- `postgresql-replication-and-failover.deep-dive.md` — walsender/walreceiver, slots, and `synchronous_standby_names` syntax.
- `mvcc-and-vacuum-internals.deep-dive.md` — VACUUM freezing as a WAL-volume source.
- `postgresql-performance-tuning.deep-dive.md` — `shared_buffers` sizing and its checkpoint interaction.
- `../../12-databases-storage/deep-dives/backup-restore-strategies.deep-dive.md` — the generic RPO/RTO framing that checkpoint and archive settings implement.
