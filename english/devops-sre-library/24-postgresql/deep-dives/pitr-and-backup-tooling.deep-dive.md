# Deep Dive: PITR & PostgreSQL Backup Tooling

The exact mechanism of point-in-time recovery, every recovery target option, the timeline consequence that breaks subsequent backups, and a tooling comparison across pgBackRest, Barman and WAL-G.

The generic strategy layer — RPO/RTO definition, crash- vs application-consistent snapshots, encryption key lifecycle, cross-region DR — is covered in `../../12-databases-storage/deep-dives/backup-restore-strategies.deep-dive.md`. **This file does not repeat it**; it covers what is PostgreSQL-specific.

> **Key insight:** PITR is not a backup feature; it is a *replay* feature. The base backup only provides a starting page image for redo. Everything about PITR correctness reduces to whether the WAL chain from that base backup to the target LSN is unbroken.

---

## The PITR Mechanism

```
  t0                    t1                    t2            t3
  |                     |                     |             |
  [BASE BACKUP]=========|=====================|=============|
      |                 |                     |             |
      | WAL archive: 000000010000000000000012 ... 0000000100000000000000FF
      |   continuous, segment by segment, to object storage
      |                 |                     |             |
      |              [bad DELETE              |          [disaster
      |               at 02:14:33]            |           noticed]
      v                 v                     v             v
RESTORE: 1. copy base backup to an empty data dir
         2. write recovery settings + recovery.signal
         3. start postgres -> it replays WAL from the backup's start LSN
         4. STOP at recovery_target_time = '02:14:32'
         5. recovery_target_action decides: pause / promote / shutdown
```

**Three required components:**

| Component | Provided by | Failure consequence |
|---|---|---|
| A consistent **base backup** | `pg_basebackup`, pgBackRest, Barman, WAL-G, or a coordinated volume snapshot | Nothing to start from |
| **Continuous WAL archive** from before the backup started | `archive_command` / `archive_library` | Recovery cannot reach consistency, or stops short of the target |
| A **recovery target** | `recovery_target_*` in `postgresql.conf` (PG12+) | Recovery runs to the end of available WAL |

**Minimum RPO** is bounded by `archive_timeout` — the forced segment switch interval. A 16 MB WAL segment on a low-traffic database could sit unarchived for hours otherwise.

```ini
archive_mode = on
archive_timeout = 60          # RPO floor: at most 60 s of WAL unarchived
wal_level = replica
```

**Gotcha:** `archive_timeout = 60` on a low-write database produces 1,440 mostly-empty 16 MB segments per day = 23 GB/day of archive for a few MB of actual change. Compression in the backup tool handles this (an empty segment compresses to a few KB), but a naive `cp`-based `archive_command` to EBS/S3 does not. Choose the archive tool before choosing `archive_timeout`.

---

## Recovery Target Options

All of these go in `postgresql.conf` (PG12+; in `recovery.conf` for PG ≤ 11) alongside a `recovery.signal` file.

| Parameter | Value | Semantics |
|---|---|---|
| `recovery_target_time` | `'2026-06-14 02:14:32+08'` | Stop at the first commit **after** this timestamp (exclusive behaviour controlled by `_inclusive`). Uses commit-record timestamps |
| `recovery_target_xid` | `'918204771'` | Stop when this transaction ID's commit record is reached |
| `recovery_target_lsn` | `'0/7A41C880'` | Stop at this exact WAL position. The most precise option |
| `recovery_target_name` | `'pre-migration-v42'` | Stop at a named restore point created by `SELECT pg_create_restore_point('pre-migration-v42')` |
| `recovery_target` | `'immediate'` | Stop as soon as a **consistent** state is reached — i.e. the end of the base backup. The fastest possible restore |
| `recovery_target_inclusive` | `on` (default) / `off` | `on` = include the transaction *at* the target; `off` = stop just before it |
| `recovery_target_timeline` | `'latest'` (default PG12+) / `'current'` / a number | Which timeline branch to follow through the archive |
| `recovery_target_action` | `'pause'` (default) / `'promote'` / `'shutdown'` | What to do on reaching the target |

```ini
restore_command = 'pgbackrest --stanza=main archive-get %f "%p"'
recovery_target_time = '2026-06-14 02:14:32+08'
recovery_target_inclusive = off
recovery_target_action = 'pause'
recovery_target_timeline = 'current'
```

**Only one `recovery_target_*` may be set.** Setting two produces `ERROR: multiple recovery targets specified`.

**`recovery_target_action` decision table:**

| Value | End state | Use when |
|---|---|---|
| `pause` | Recovery stops, server stays **read-only** in recovery. Resume with `pg_wal_replay_resume()` or finish with `pg_promote()` | **Default and correct for incident recovery** — verify the data before committing to the branch |
| `promote` | New timeline created immediately, server opens read-write | Automated restores where the target is known-good |
| `shutdown` | Server stops cleanly, leaving the data dir at the target | You want to inspect files, or chain another tool |

```sql
-- After a 'pause', verify, then decide:
SELECT pg_is_in_recovery(), pg_last_wal_replay_lsn(), pg_last_xact_replay_timestamp();
SELECT count(*) FROM orders WHERE created_at::date = '2026-06-14';

SELECT pg_wal_replay_resume();   -- continue to the next target / end of WAL
SELECT pg_promote(wait => true); -- commit: open read-write on a new timeline
```

> **Gotcha:** `recovery_target_time` matches against **commit record timestamps**, which come from the server clock at commit, in the server's timezone handling.
>
> - **Trap** — a target without an explicit offset is interpreted in the *recovering* server's `timezone` setting, which may differ from the original primary's.
> - **Rule** — always write the offset explicitly (`'2026-06-14 02:14:32+08'`).
> - **Why** — an 8-hour error here recovers to entirely the wrong point and looks like a successful restore.

---

## `pg_basebackup`

The in-core physical backup tool. Adequate for provisioning replicas and small clusters; insufficient as a production backup system (no retention or catalog, no parallel backup or restore; incremental only since PG17, rebuilt with `pg_combinebackup`; verification limited to the manifest via `pg_verifybackup`).

```bash
pg_basebackup \
  --host=db-primary --port=5432 --username=replicator \
  --pgdata=/restore/base \
  --format=tar --gzip --compress=9 \
  --wal-method=stream \
  --checkpoint=fast \
  --slot=backup_slot \
  --progress --verbose \
  --max-rate=100M
```

| Option | Effect |
|---|---|
| `-F p` (plain) / `-F t` (tar) | Plain is directly startable; tar is archivable and compressible |
| `-X stream` (default) | Opens a **second connection** to stream WAL concurrently — guarantees all needed WAL is included. Requires a free `max_wal_senders` slot |
| `-X fetch` | Collects WAL at the end. Fails if segments were recycled during a long backup |
| `-X none` | No WAL. Only valid if you have a separate archive |
| `-c fast` | Issues an immediate checkpoint instead of waiting for a spread one — starts the backup now, at the cost of an I/O spike |
| `-S <slot>` | Uses a replication slot so the primary cannot recycle needed WAL mid-backup |
| `-R` | Writes `standby.signal` + `primary_conninfo` — turns the output straight into a replica |
| `--max-rate` | Throttles to protect the primary's I/O |
| `-Z 9` / `--compress=zstd:3` (PG15+) | Compression; PG15+ supports server-side compression with `--compress=server-zstd` |
| `--manifest-checksums` (PG13+) | Checksum algorithm for the backup manifest that `pg_verifybackup` checks |
| `--incremental=<manifest>` (PG17+) | Incremental backup, combined later with `pg_combinebackup` |

**Gotcha:** `pg_basebackup -X none` with an archive that is *also* broken produces a backup that silently cannot reach consistency. The failure appears only at restore time as `FATAL: could not locate required checkpoint record / WAL ends before end of online backup`. Always use `-X stream` with a slot unless you have *verified* the archive independently.

---

## The Restore Procedure, Step by Step

```bash
# 0. STOP. Confirm you are restoring to the right host and the right data directory.
#    A PITR restore DESTROYS the target data directory.
systemctl stop postgresql@17-main

# 1. Preserve the current data dir rather than deleting it (you may need its WAL).
mv /var/lib/postgresql/17/main /var/lib/postgresql/17/main.broken.$(date +%s)
install -d -o postgres -g postgres -m 0700 /var/lib/postgresql/17/main

# 2. Restore the base backup.
pgbackrest --stanza=main --delta \
  --type=time --target="2026-06-14 02:14:32+08" \
  --target-action=pause \
  --pg1-path=/var/lib/postgresql/17/main \
  restore
#   (pgBackRest writes recovery settings + recovery.signal for you.)

# 2b. Manual equivalent, if restoring a pg_basebackup tarball:
tar -xzf /backups/base.tar.gz -C /var/lib/postgresql/17/main
tar -xzf /backups/pg_wal.tar.gz -C /var/lib/postgresql/17/main/pg_wal
```

```ini
# 3. Recovery settings in postgresql.conf (if doing it manually)
restore_command = 'cp /archive/%f %p'
recovery_target_time = '2026-06-14 02:14:32+08'
recovery_target_inclusive = off
recovery_target_action = 'pause'
recovery_target_timeline = 'current'

# Prevent the restored instance from doing anything dangerous on startup:
archive_mode = off            # do NOT archive into the production archive
port = 5433                   # do NOT take the production port
listen_addresses = 'localhost'
```

```bash
# 4. The trigger file that puts the server into archive recovery (PG12+).
touch /var/lib/postgresql/17/main/recovery.signal
chown postgres:postgres /var/lib/postgresql/17/main/recovery.signal

# 5. Start and watch.
systemctl start postgresql@17-main
tail -f /var/log/postgresql/postgresql-17-main.log
```

```
LOG:  starting point-in-time recovery to 2026-06-14 02:14:32+08
LOG:  restored log file "00000002000000120000004A" from archive
LOG:  redo starts at 12/4A000028
LOG:  consistent recovery state reached at 12/4A0120B8
LOG:  restored log file "00000002000000120000004B" from archive
...
LOG:  recovery stopping before commit of transaction 918204772, time 2026-06-14 02:14:33.112+08
LOG:  pausing at the end of recovery
HINT: Execute pg_wal_replay_resume() to promote.
```

```sql
-- 6. Verify BEFORE promoting.
SELECT pg_is_in_recovery();                       -- t
SELECT pg_last_xact_replay_timestamp();           -- 2026-06-14 02:14:32.887+08
SELECT count(*) FROM orders WHERE created_at >= '2026-06-14';
SELECT count(*) FROM customers;                   -- compare to known pre-incident counts
```

```sql
-- 7. Commit to this recovery point.
SELECT pg_promote(wait => true, wait_seconds => 300);
SELECT pg_is_in_recovery();                       -- f
```

```bash
# 8. Post-promotion hygiene -- all of it mandatory.
psql -c "ANALYZE;"                                 # statistics are from backup time
psql -c "SELECT pg_create_restore_point('post-pitr-20260614');"
# Re-enable archiving ONLY after taking a new base backup on the new timeline.
```

**Gotcha:** leaving `archive_mode = on` during a PITR restore means the recovering instance archives its own WAL into the **production archive** the moment it promotes, on a new timeline. If the original primary is still running and archiving to the same stanza, both write to the same place. The archive becomes ambiguous, and the next restore can pick the wrong branch. Disable archiving during restore; re-enable deliberately.

---

## Timelines After a PITR

Every promotion from recovery creates a new timeline and writes a `.history` file to both `pg_wal` and the archive.

```
  timeline 1 ----A----B----C----D----E----F  (original primary continued to F)
                      \
                       \ PITR recovered to B, promoted
                        +---B'---G---H       timeline 2
                             \
                              \ second PITR from timeline 2, recovered to B', promoted
                               +---I---J     timeline 3
```

```
$ cat /archive/00000003.history
1	12/4A0120B8	before 2026-06-14 02:14:32.887+08
2	12/5B881040	no recovery target specified
```

Each line: `<parent timeline> <LSN where it branched> <reason>`.

| Consequence | Detail |
|---|---|
| **WAL filenames encode the timeline** | `00000002000000120000004A` — segments on different timelines never collide |
| **`recovery_target_timeline = 'latest'` is the PG12+ default** | A new restore will follow the *newest* branch it can find, which after a PITR is the recovered branch, **not** the original production line |
| **Your existing backup chain is now on the wrong branch** | A base backup taken on timeline 1 plus WAL from timeline 3 cannot be replayed past the branch point unless `recovery_target_timeline` explicitly names the path |
| **A new base backup is mandatory after promotion** | Not optional hygiene — without it, the first recoverable point on the new timeline is the branch point, and you have no incremental baseline |
| **The `.history` files must be in the archive** | Without them, recovery cannot find the branch path and reports `requested timeline N is not a child of this server's history` |

**The rule, stated as a procedure:**

```
PITR promote
  -> immediately: pgbackrest --stanza=main --type=full backup
  -> then: re-enable archive_mode
  -> then: rebuild every standby (they are on the old timeline;
           pg_rewind only works if the new primary is ahead, which after a
           PITR *backwards* it is not -- full rebuild is usually required)
  -> then: update retention so the old timeline's archive is kept at least
           as long as any backup that depends on it
```

**Gotcha:** teams run a successful PITR, verify the data, promote, celebrate — and discover a week later that no backup has succeeded since, because the backup tool's stanza still expects timeline 1 and the cluster is on timeline 2. pgBackRest fails loudly; a hand-rolled script often does not. Verify the first post-PITR backup explicitly, don't assume the cron job handled it.

---

## Tooling Comparison

| Feature | `pg_basebackup` | **pgBackRest** | **Barman** | **WAL-G** |
|---|---|---|---|---|
| Language / deployment | In-core binary | C, single binary + config | Python, usually a dedicated backup host | Go, single binary |
| Full backup | Yes | Yes | Yes | Yes |
| **Differential** (vs last full) | No | **Yes** | Via rsync hard-links | No |
| **Incremental** (vs last any) | PG17+ only | **Yes** (block-level since 2.x) | Yes (rsync/file-level) | **Yes** (page-level, via LSN) |
| **Parallel backup** | No | **Yes** (`--process-max`) | Limited (`parallel_jobs`) | **Yes** (`WALG_UPLOAD_CONCURRENCY`) |
| **Parallel restore** | No | **Yes** | Partial | **Yes** |
| Repository types | Local filesystem | **Posix, S3, Azure, GCS, SFTP** (+ multi-repo) | Local/NFS, S3 via hooks, cloud scripts | **S3, GCS, Azure, Swift, filesystem, SSH** |
| **Multiple repositories** (e.g. local + S3) | No | **Yes, native, up to 4** | Via custom scripting | One per invocation |
| **Encryption** | No (wrap externally) | **AES-256-CBC native**, or S3 SSE | Via filesystem/S3 | **libsodium / OpenPGP native**, or SSE |
| Compression | gzip, lz4, zstd (PG15+) | gz, **lz4, zst, bz2** | gzip/custom | **lz4 (default), brotli, zstd** |
| **Backup verification / checksums** | PG13+ manifest (`pg_verifybackup`); page checksums during backup | **Yes** (`verify`, per-file SHA1, page checksums during backup) | `barman check`, `barman verify-backup` | `wal-verify` (WAL integrity + timeline) |
| **Delta restore** (only changed files) | No | **Yes** (`--delta`) | Partial | No |
| Retention by count / time | No | **Yes** (`repo-retention-full`, `-diff`, `-archive`) | **Yes** (`retention_policy`) | **Yes** (`delete retain`, `delete before`) |
| Standby-offloaded backup | Manual | **Yes** (`backup-standby`) | Yes | Yes |
| WAL archive push | n/a | `archive-push` (async, parallel) | `barman-wal-archive` | `wal-push` |
| Catalog / backup metadata | None | Internal manifest | **Rich catalog**, `barman list-backup` | `backup-list` |
| Best fit | Replica provisioning, dev | **Large clusters, strict RPO/RTO, multi-repo DR** | **Multi-cluster estates with a central backup host** | **Cloud-native, Kubernetes, object-storage-only** |

```bash
# pgBackRest: the typical production setup
# /etc/pgbackrest/pgbackrest.conf
# [global]
# repo1-path=/var/lib/pgbackrest
# repo1-retention-full=2
# repo2-type=s3
# repo2-s3-bucket=db-backups-apac
# repo2-s3-region=ap-southeast-1
# repo2-retention-full=14
# repo2-cipher-type=aes-256-cbc
# process-max=8
# compress-type=zst
# start-fast=y
# [main]
# pg1-path=/var/lib/postgresql/17/main

pgbackrest --stanza=main --log-level-console=info check
pgbackrest --stanza=main --type=full backup
pgbackrest --stanza=main --type=diff backup
pgbackrest --stanza=main info
pgbackrest --stanza=main --set=20260614-020000F verify
```

```bash
# WAL-G: the typical cloud-native setup (env-driven)
export WALG_S3_PREFIX=s3://db-backups/cluster-main
export WALG_COMPRESSION_METHOD=zstd
export WALG_LIBSODIUM_KEY_PATH=/etc/walg/key
export WALG_UPLOAD_CONCURRENCY=8
wal-g backup-push /var/lib/postgresql/17/main
wal-g backup-list --detail
wal-g backup-fetch /var/lib/postgresql/17/main LATEST
wal-g wal-verify integrity timeline
wal-g delete retain FULL 7 --confirm
```

**Gotcha:** all three tools will happily report a successful backup of a database whose `archive_command` is failing, because backup and archiving are separate paths. `pgbackrest check` is the command that validates both ends (it pushes a test WAL segment and reads it back) — run it on a schedule, not just at setup.

---

## Backup Verification and Restore Testing

| Layer | What it proves | Command |
|---|---|---|
| **Backup job exit code** | A file was written. Nothing more | cron/CI status |
| **Manifest checksum verify** | The stored bytes match what was read from the primary | `pgbackrest verify`, `wal-g wal-verify` |
| **WAL chain continuity** | No gap between the backup's start LSN and now | `wal-g wal-verify integrity`, `barman check` |
| **Restore to a scratch instance** | The backup is startable | Automated restore job |
| **Post-restore query validation** | The data is *correct*, not just present | Row counts, checksums, app smoke tests |

```bash
#!/usr/bin/env bash
# Weekly automated restore test. Run in CI; fail loudly.
set -euo pipefail
TARGET=/restore/verify-$(date +%Y%m%d)
install -d -o postgres -m 0700 "$TARGET"

pgbackrest --stanza=main --pg1-path="$TARGET" --type=immediate \
           --target-action=promote --delta restore

pg_ctl -D "$TARGET" -o "-p 5499 -c archive_mode=off -c listen_addresses=localhost" -w start

psql -p 5499 -At <<'SQL' | tee /tmp/verify.out
SELECT 'row_orders='      || count(*) FROM orders;
SELECT 'row_customers='   || count(*) FROM customers;
SELECT 'sum_amount='      || coalesce(sum(total_amount),0)::numeric(20,2) FROM orders;
SELECT 'max_created='     || max(created_at) FROM orders;
SELECT 'invalid_indexes=' || count(*) FROM pg_index WHERE NOT indisvalid;
SQL

pg_ctl -D "$TARGET" -w stop
rm -rf "$TARGET"
```

- **Restore *duration* is itself a metric** — record it every run. It is your actual measured RTO, and it grows silently with the database.
- **Test the PITR path, not just the full restore.** `--type=immediate` validates the base backup; a target-time restore validates the WAL chain as well. Alternate between them.

**Gotcha:** a restore test that uses `--type=immediate` only ever exercises the base backup. The WAL archive can be broken for months without that test noticing, and the WAL archive is what PITR depends on. At least one scheduled test must use an explicit `--type=time` target in the recent past.

---

## Retention Policy Design

| Retention dimension | Parameter (pgBackRest) | Driver |
|---|---|---|
| Full backups to keep | `repo1-retention-full=2` | Local disk budget; fastest-restore tier |
| Differentials per full | `repo1-retention-diff=6` | RTO — fewer WAL segments to replay |
| **WAL retention** | `repo1-retention-archive=2`, `repo1-retention-archive-type=full` | **This is what defines the PITR window**, not the backup count |
| Long-term / cloud tier | `repo2-retention-full=14` | Compliance, ransomware recovery horizon |

```
PITR window = [oldest retained full backup] .. [now]
  ... but ONLY if WAL is retained continuously across that whole span.

  repo-retention-full=2, repo-retention-archive=1
     -> you keep 2 full backups but WAL for only the most recent one
     -> the older backup can ONLY be restored with --type=immediate
     -> your actual PITR window is from the LAST full backup, not the oldest
```

> **Key insight:** `retention-full` and `retention-archive` are independent, and the *smaller* one determines your real PITR window. Keeping 30 days of base backups with 2 days of WAL gives you a 2-day PITR window plus 28 days of whole-backup-only restore points. Many teams believe they have the former when they have the latter.

**A worked retention design for a 2 TB OLTP database:**

| Tier | Contents | Retention | Restore capability | Cost driver |
|---|---|---|---|---|
| repo1, local NVMe | 2 full + 6 diff + WAL | 7 days | PITR to any second in 7 days, fastest restore | 6 TB local disk |
| repo2, S3 Standard-IA | Weekly full + WAL | 35 days | PITR to any second in 35 days | ~18 TB object storage |
| repo3, S3 Glacier IR (manual sync) | Monthly full, **no WAL** | 7 years | Restore to the monthly point only | Compliance |

**Gotcha:** ransomware and malicious-insider scenarios defeat retention policies that the database host can write to. The S3 tier needs **object lock / versioning with a separate credential**, so that `pgbackrest expire` running on a compromised host cannot delete history. A retention policy is not a protection boundary; an immutability policy is.

---

## Worked Example: PITR After an Accidental `DELETE`

**Incident timeline (Asia/Manila, UTC+8):**

| Time | Event |
|---|---|
| 02:14:33 | A data-cleanup script runs `DELETE FROM orders WHERE status = 'draft'` — but `status` was backfilled that morning and 4.1 M live orders now carry `'draft'`. All are deleted and committed |
| 02:31 | Alerts fire on the order-count metric dropping 38% |
| 02:44 | On-call confirms the deletion; application is put into read-only mode |
| 02:52 | PITR decision made. Target: **just before the DELETE commit** |

**Known-good state:** `pgbackrest` stanza `main`, full backup at 2026-06-14 00:00, WAL archived to S3 with `archive_timeout = 60`.

### Step 1 — identify the exact target

```sql
-- On the still-running (damaged) primary: find the offending transaction.
-- The commit timestamp is available only if track_commit_timestamp = on.
SHOW track_commit_timestamp;   -- on
SELECT pg_xact_commit_timestamp(xmin) FROM orders LIMIT 1;
```

Not usable here (the rows are gone). Instead, read the WAL directly:

```bash
pgbackrest --stanza=main --output=json info | jq '.[0].backup[-1].archive'
# { "start": "00000002000000120000003F", "stop": "000000020000001200000041" }

# Fetch the segments around 02:14 and decode them.
for f in 000000020000001200000049 00000002000000120000004A; do
  pgbackrest --stanza=main archive-get "$f" "/tmp/$f"
done

pg_waldump /tmp/00000002000000120000004A | grep -i 'COMMIT' | head
# rmgr: Transaction len (rec/tot): 46/46, tx: 918204772, lsn: 12/4A118C40,
#   desc: COMMIT 2026-06-14 02:14:33.112861+08
# rmgr: Transaction len (rec/tot): 46/46, tx: 918204791, lsn: 12/4A118D20,
#   desc: COMMIT 2026-06-14 02:14:41.004213+08
```

**Target chosen: `recovery_target_xid = '918204772'` with `recovery_target_inclusive = off`.**

> Using the XID rather than a timestamp eliminates all timezone and clock-skew ambiguity. `inclusive = off` means "replay everything up to but **not including** this transaction's commit".

### Step 2 — restore to a scratch instance, not over production

```bash
install -d -o postgres -g postgres -m 0700 /restore/pitr
chown -R postgres:postgres /restore

sudo -u postgres pgbackrest \
  --stanza=main \
  --pg1-path=/restore/pitr \
  --type=xid --target='918204772' --target-exclusive \
  --target-action=pause \
  --process-max=8 \
  --log-level-console=info \
  restore
```

```
P00 INFO: restore command begin 2.51
P00 INFO: repo1: restore backup set 20260614-000000F, recovery will start at 2026-06-14 00:00:04
P00 INFO: write updated /restore/pitr/postgresql.auto.conf
P00 INFO: restore size = 2.1TB, file total = 41882
P00 INFO: restore command end: completed successfully (1174.882s)
```

Verify what pgBackRest wrote, and neutralise the instance:

```ini
# /restore/pitr/postgresql.auto.conf  (written by pgbackrest)
restore_command = 'pgbackrest --stanza=main archive-get %f "%p"'
recovery_target_xid = '918204772'
recovery_target_inclusive = 'off'
recovery_target_action = 'pause'
recovery_target_timeline = 'current'

# appended manually BEFORE first start:
archive_mode = off
port = 5433
listen_addresses = 'localhost'
max_connections = 20
```

```bash
ls -l /restore/pitr/recovery.signal     # pgbackrest created it
sudo -u postgres pg_ctl -D /restore/pitr -l /tmp/pitr.log -w start
```

```
LOG:  starting point-in-time recovery to XID 918204772
LOG:  restored log file "000000020000001200000040" from archive
LOG:  redo starts at 12/40000060
LOG:  consistent recovery state reached at 12/40014A88
...
LOG:  restored log file "00000002000000120000004A" from archive
LOG:  recovery stopping before commit of transaction 918204772, time 2026-06-14 02:14:33.112861+08
LOG:  pausing at the end of recovery
LOG:  database system is ready to accept read only connections
```

### Step 3 — verify before promoting

```sql
\c "port=5433 dbname=app" 
SELECT pg_is_in_recovery(), pg_last_xact_replay_timestamp();
--  t | 2026-06-14 02:14:33.098241+08

SELECT count(*) AS total,
       count(*) FILTER (WHERE status = 'draft') AS drafts,
       max(created_at) AS newest
FROM orders;
--   total    | drafts  |         newest
-- -----------+---------+------------------------
--  41882004  | 4108221 | 2026-06-14 02:14:32.98+08
```

Compare against the pre-incident baseline from monitoring: 41,882,0xx total, ~4.1 M drafts. **Match.**

### Step 4 — extract rather than cut over

Full cutover would discard the 5,912 legitimate orders written between 02:14:33 and 02:44 (when the app was stopped). The cheaper, lower-risk path is to extract the deleted rows and reinsert them.

```bash
# From the recovered instance, dump only the rows that were wrongly deleted.
pg_dump "port=5433 dbname=app" \
  --table=public.orders --data-only --no-owner \
  --column-inserts=false --format=custom \
  --file=/restore/orders_recovered.dump

# More surgical: a COPY of exactly the affected set.
psql "port=5433 dbname=app" -c \
  "\copy (SELECT * FROM orders WHERE status = 'draft') TO '/restore/drafts.csv' CSV"
wc -l /restore/drafts.csv    # 4108221
```

```sql
-- On production, inside a transaction, with a guard.
BEGIN;
CREATE TEMP TABLE drafts_recovered (LIKE orders INCLUDING ALL);
\copy drafts_recovered FROM '/restore/drafts.csv' CSV

-- Confirm no collisions with rows written after the incident.
SELECT count(*) FROM drafts_recovered d JOIN orders o USING (order_id);
--  0

INSERT INTO orders SELECT * FROM drafts_recovered;
-- INSERT 0 4108221

SELECT count(*) FROM orders;    -- 41,887,916  (41,882,004 + 5,912 post-incident)
COMMIT;

-- Sequences were never rolled back on production, so no setval() is needed here.
ANALYZE orders;
```

### Step 5 — close out

```bash
sudo -u postgres pg_ctl -D /restore/pitr -m fast -w stop
rm -rf /restore/pitr                       # 2.1 TB back
sudo -u postgres pgbackrest --stanza=main --type=full backup   # fresh baseline
```

```sql
-- Prevent recurrence at the database layer.
CREATE ROLE cleanup_job NOLOGIN;
REVOKE DELETE ON orders FROM app_rw;
-- Deletes now go through a function with a hard row-count guard:
CREATE OR REPLACE FUNCTION safe_delete_drafts(max_rows int DEFAULT 10000)
RETURNS int LANGUAGE plpgsql AS $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM orders WHERE status = 'draft';
  IF n > max_rows THEN
    RAISE EXCEPTION 'refusing to delete % rows (limit %)', n, max_rows;
  END IF;
  DELETE FROM orders WHERE status = 'draft';
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
```

### RPO and RTO actually achieved

| Metric | Target | Actual | Note |
|---|---|---|---|
| **RPO (data lost)** | ≤ 60 s | **0 rows** | Recovery target was an exact XID; no committed transaction was discarded. The 5,912 post-incident orders were preserved by extracting rather than cutting over |
| **RTO (read-only → full service)** | ≤ 2 h | **1 h 54 m** | 02:52 decision → 04:46 verified |
| Restore wall-clock | — | 19 m 35 s | 2.1 TB, `--process-max=8`, local repo1 |
| WAL replay | — | 6 m 12 s | 2 h 14 m of WAL, ~9.8 GB |
| Verification | — | 11 m | Row counts + application smoke tests |
| Extract + reinsert | — | 24 m | 4.1 M rows via COPY |
| Decision/coordination overhead | — | **53 m** | The largest single component |

> **Key insight:** the technical restore was 26 minutes of the 114-minute RTO. The dominant cost was deciding *what* to recover to and *how* — which is exactly what a rehearsed runbook removes. Measuring only `pgbackrest restore` duration as "our RTO" understates it by 4×.

> **Gotcha:** extract-and-reinsert (rather than promote-and-cut-over) was only available because the damage was confined to one table and was *deletions only*.
>
> | Incident shape | Safe recovery strategy |
> |---|---|
> | One table, deletions only | Extract from the recovered instance and reinsert |
> | In-place `UPDATE` corrupting values across many tables, or cascaded foreign keys | Full cutover to the recovered instance — loses every transaction after the target |
>
> Decide which shape of incident you have *before* choosing the recovery strategy.

---

## Cross-References

- `../../12-databases-storage/deep-dives/backup-restore-strategies.deep-dive.md` — RPO/RTO framing, consistency models, encryption key lifecycle, cross-region DR. **Read that for the strategy layer.**
- `wal-checkpoints-and-durability.deep-dive.md` — WAL archiving mechanics and the `archive_command` failure mode that silently breaks PITR.
- `postgresql-replication-and-failover.deep-dive.md` — timelines, `pg_rewind`, and why standbys need rebuilding after a PITR.
- `postgresql-troubleshooting-playbook.deep-dive.md` — the disk-filling-from-failed-archive symptom entry.
