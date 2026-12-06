# Deep Dive: Backup & Restore Strategies

---

## RPO and RTO: The Two Numbers That Define a Backup Strategy

Every backup strategy decision should be explicitly anchored to two business-defined targets, not chosen based on technical convenience alone:

- **RPO (Recovery Point Objective)**: the maximum acceptable amount of data loss, measured in time — "we can tolerate losing up to 15 minutes of data" directly dictates how frequently backups (or continuous replication/WAL shipping) must occur.
- **RTO (Recovery Time Objective)**: the maximum acceptable time to actually restore service after a failure — "we must be back online within 1 hour" dictates how fast the restore process itself must be, which in turn constrains backup *type* choices (a restore requiring replaying days of incremental backups may not meet a tight RTO, even if the RPO is satisfied).

```
Example: RPO = 5 minutes, RTO = 30 minutes

Implication for RPO: need continuous WAL/binlog shipping (not just periodic full backups every
                      few hours, which would imply a much larger potential data loss window)
Implication for RTO: need either a warm standby already running (near-instant failover) or
                      a restore process proven to complete well within 30 minutes at current
                      data volume — a full restore of a multi-terabyte database from cold
                      storage might not meet this RTO even with WAL shipping ensuring minimal
                      data loss, if the restore process itself is slow
```

> **Key insight:** RPO and RTO are somewhat independent axes — satisfying a tight RPO (minimal data loss) doesn't automatically satisfy a tight RTO (fast recovery), and vice versa.

- **Example** — a system can have excellent RPO (continuous replication, essentially zero data loss) but terrible RTO (if the actual failover/restore mechanism is slow or manual).
- **Consequence** — design for each independently, and test both numbers against reality rather than assuming them from the theoretical backup frequency/mechanism.

---

## Point-in-Time Recovery (PITR): The Mechanics

PITR combines a periodic full base backup with continuous write-ahead log (WAL, PostgreSQL terminology) or binary log (binlog, MySQL terminology) archiving, enabling restoration to **any specific timestamp**, not just the discrete moments when full backups happened to be taken.

```
Timeline:
[Full backup at 00:00] --- WAL segments continuously archived --- [Point of failure at 14:37]

Restore process:
1. Restore the full backup (00:00) as a starting point
2. Replay archived WAL segments sequentially from 00:00 forward
3. Stop replay at the EXACT target recovery point (e.g. 14:35, just before a bad transaction
   that corrupted data at 14:36, rather than replaying all the way to 14:37 and including
   the corruption)
```

```ini
# PostgreSQL 12+: recovery settings in postgresql.conf, plus an empty recovery.signal file
restore_command = 'cp /archive/%f %p'
recovery_target_time = '2026-10-31 14:35:00'
recovery_target_action = 'promote'
```

**Why PITR is specifically valuable for human-error scenarios, not just infrastructure failure:**

| | Periodic full backups only | PITR (continuous WAL archiving) |
|---|---|---|
| Restore targets | One of a few discrete past points (whenever backups happened to run) | The *exact moment before* the mistake, regardless of the full backup schedule |
| Bad migration / `DELETE` without `WHERE` between backup windows | "Lose everything since the last backup" or nothing at all | Recover with minimal data loss |

> **Key insight:** PITR is essential for any production database, not a nice-to-have — the most common real-world data-loss trigger is human/application error (a bad migration, a mistaken bulk operation), not hardware failure, and only PITR-style continuous archiving handles that scenario with minimal data loss.

---

## Backup Consistency: Why a Naive File Copy Is Dangerous

Simply copying a database's underlying data files while it's running (without coordination) risks capturing an internally inconsistent snapshot — some files reflecting data as of one moment, others reflecting a slightly different moment, because the database was actively writing to multiple files concurrently during the copy operation.

**Mechanisms for consistent backups**:
- **Filesystem/volume snapshots** (LVM snapshots, cloud block storage snapshots like EBS):
  - Rely on copy-on-write at the block level, capturing an instantaneous, atomic point-in-time view of the entire volume.
  - The database must still be told to flush its own internal buffers and reach a consistent on-disk state immediately before the snapshot.
  - Most databases provide a specific command for this — e.g. PostgreSQL's `pg_backup_start()`/`pg_backup_stop()` bracketing a backup window — or require the WAL to capture whatever was in-flight at snapshot time and be replayed during restore to reach full consistency.
- **Database-native backup tools** (`pg_dump`, `pg_basebackup`, `mysqldump`, `mysqlbackup`): these understand the database's internal consistency requirements directly and coordinate with the running database to produce a guaranteed-consistent backup, at the cost of needing database-specific tooling rather than generic filesystem-level snapshot tools.

```bash
# PostgreSQL: a physical backup using pg_basebackup, which handles consistency internally
pg_basebackup -D /backup/location -Fp -Xs -P
```

**Gotcha — "crash-consistent" vs "application-consistent" snapshots:**
- **Crash-consistent** — a filesystem/volume snapshot taken *without* coordinating with the database first; equivalent to what you'd get if the server had simply lost power at that exact instant.
- **Recovery** — most modern databases (with proper WAL/journaling) **can** recover cleanly from this state, the same way they recover from an actual crash — but this assumes the database's own crash-recovery mechanism is itself correct and sufficient.
- **The choice** — relying on crash-consistency alone (versus explicitly coordinating an application-consistent snapshot) is a calculated risk some teams accept for operational simplicity; it should be a deliberate, understood choice, not an accidental consequence of not knowing the distinction exists.

---

## Restore Testing: The Practice That's Always Skipped Until It Isn't

A backup's actual value is entirely contingent on the restore process working — and restore processes have numerous failure modes that only manifest when actually attempted:

```
Common restore-time failures that backup-time validation doesn't catch:
1. Backup file corruption (bit rot in long-term storage, incomplete upload/transfer)
2. Version incompatibility (restoring a backup taken with database version N into version N+2,
   which may have incompatible on-disk formats or require an explicit migration step)
3. Missing dependencies (a restore script referencing credentials/configuration/encryption
   keys that have since been rotated or removed)
4. Insufficient restore-target capacity (disk space, memory) only discovered mid-restore
5. WAL archive gaps (a missing WAL segment in the archive chain breaks PITR replay at
   exactly that gap, silently truncating how far forward recovery can actually proceed)
```

**The standard mitigation — regular, automated restore testing:**
1. Periodically (not just "when we remember to") perform an actual restore of a production backup into an isolated test environment.
2. Verify the restore process completes successfully.
3. Verify the restored data is actually correct/complete — row counts, checksums, or application-level smoke tests against the restored instance.

> **Key insight:** a backup job reporting "success" only confirms the backup *file was written*, not that it's actually restorable — measurably different claims. Restore testing is the only way to have genuine confidence a backup strategy works.

```bash
# Example: automated restore test as a scheduled CI/CronJob
# 1. Fetch the latest production backup
# 2. Restore into an ephemeral test database instance
# 3. Run validation queries (row counts against expected ranges, checksum comparisons)
# 4. Tear down the ephemeral instance, report pass/fail
```

---

## Backup Encryption and Key Management Implications

Encrypted backups introduce a critical dependency: the encryption key used to encrypt a backup must remain available (and correctly identified/versioned) for as long as that backup might need to be restored.
- Losing track of which key encrypted which backup (especially across key rotation events) can render an otherwise-intact backup file permanently unrecoverable.
- This is a specific intersection with the envelope encryption concepts covered in `11-security`'s secrets management deep-dive.

```
Backup metadata that MUST be retained alongside the encrypted backup itself:
- Which specific key (or key version) was used to encrypt this specific backup
- The backup format/tool version (for compatibility with the eventual restore tooling)
- Sufficient access-control configuration to actually retrieve and use that key at restore time
```

**Gotcha**: aggressively rotating/deleting old encryption keys (good practice for *active* data) can inadvertently destroy the ability to restore *old backups* encrypted under those now-deleted keys.

| Key class | Correct retention instinct |
|---|---|
| Actively-used encryption keys | Rotate and retire old keys promptly |
| Backup encryption keys | Deliberately different, longer retention — backups are meant to remain restorable far into the past |

---

## Multi-Region/Disaster Recovery Backup Strategy

For disaster recovery scenarios (an entire region becoming unavailable, not just a single instance/AZ failing), backups must be replicated to a genuinely separate failure domain — a backup stored only within the same region as the primary database provides no protection against a region-wide event, regardless of how robust the backup process is *within* that region.

```
Typical DR-oriented backup architecture:
Primary region: continuous WAL archiving to regional object storage
                        |
                        v (cross-region replication, async)
DR region: replicated backup archive, ready for restore if primary region is unavailable
```

**Gotcha**: cross-region backup replication is itself subject to the same asynchronous-replication RPO considerations as database replication generally (see the CAP theorem deep-dive).
- A strategy claiming "full DR coverage" should state the RPO for the cross-region replication step specifically — how far behind the DR region's archive might be relative to the primary region at the moment of a disaster.
- That is separate from the RPO of the primary region's own backup frequency — two distinct potential sources of data loss that compound rather than substitute for each other.
