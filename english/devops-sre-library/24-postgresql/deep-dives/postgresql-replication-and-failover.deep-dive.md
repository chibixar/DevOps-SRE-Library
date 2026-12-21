# Deep Dive: PostgreSQL Replication & Failover

Streaming replication internals, replication slots and their disk-fill hazard, synchronous replication's availability trade-off, hot standby conflicts, logical replication's limits, and Patroni-based automated failover with fencing.

> **Key insight:** PostgreSQL ships WAL bytes, not SQL statements. Physical replication is byte-for-byte block replay, which is why a physical standby is an exact copy — and why it cannot be a different major version, a different architecture, or selectively replicate one table.

---

## Streaming Replication Internals

```
              PRIMARY                                      STANDBY
 +-------------------------------+            +-------------------------------+
 | backends -> WAL buffers       |            |                               |
 |          -> pg_wal/0000...16  |            |  walreceiver (one process)    |
 |                               |            |    |  writes to pg_wal        |
 |  walsender (one per standby)  |<==TCP 5432=|    |  fsyncs per flush        |
 |    reads WAL from disk or     | replication|    v                          |
 |    directly from WAL buffers  |  protocol  |  startup process (recovery)   |
 |                               |            |    replays WAL into           |
 |  tracks: sent/write/flush/    |            |    shared_buffers             |
 |          replay LSN per peer  |            |                               |
 +-------------------------------+            +-------------------------------+
```

**The replication protocol** is the normal frontend/backend protocol with `replication=true` in the startup packet, after which it speaks `COPY BOTH`:

| Message | Direction | Content |
|---|---|---|
| `START_REPLICATION <LSN>` | standby → primary | Begin streaming from this LSN |
| `XLogData` (`w`) | primary → standby | WAL byte range + start/end LSN + server clock |
| `Primary keepalive` (`k`) | primary → standby | Current end-of-WAL, reply-requested flag |
| `Standby status update` (`r`) | standby → primary | `write_lsn`, `flush_lsn`, `apply_lsn`, client clock |
| `Hot standby feedback` (`h`) | standby → primary | Standby's oldest xmin (only if `hot_standby_feedback = on`) |

Observed from the primary:

```sql
SELECT application_name, client_addr, state, sync_state, sync_priority,
       sent_lsn, write_lsn, flush_lsn, replay_lsn,
       pg_size_pretty(pg_wal_lsn_diff(sent_lsn, replay_lsn)) AS replay_behind,
       write_lag, flush_lag, replay_lag
FROM pg_stat_replication;
```

```
 application_name | state     | sync_state | replay_behind | write_lag | flush_lag | replay_lag
------------------+-----------+------------+---------------+-----------+-----------+-------------
 standby-a        | streaming | sync       | 0 bytes       | 00:00:00.001 | 00:00:00.002 | 00:00:00.002
 standby-b        | streaming | async      | 184 MB        | 00:00:00.004 | 00:00:00.005 | 00:04:12.883
```

And from the standby:

```sql
SELECT pg_is_in_recovery(),
       pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn(),
       pg_last_xact_replay_timestamp(),
       now() - pg_last_xact_replay_timestamp() AS time_lag;
```

**`wal_keep_size` vs replication slots** — the two mechanisms for retaining WAL a standby still needs:

| | `wal_keep_size` (PG13+; `wal_keep_segments` before) | Replication slot |
|---|---|---|
| Retention basis | Fixed byte budget beyond `max_wal_size` | Exactly what the consumer has not confirmed |
| Primary runs out of disk if standby is down? | No — retention is bounded | **Yes**, unbounded unless `max_slot_wal_keep_size` is set |
| Standby falls too far behind? | Breaks with `requested WAL segment ... has already been removed` | Never (that's the point) |
| Survives standby restart/long outage | Only within the budget | Yes |
| Recommended | As a safety margin alongside a slot | Primary mechanism, **always with `max_slot_wal_keep_size`** |

**Gotcha:** `wal_keep_size` is not a substitute for WAL archiving. A standby that falls outside the keep window with no archive and no slot must be rebuilt from scratch (`pg_basebackup`) — on a multi-terabyte database that is hours of exposure with one fewer replica.

---

## Replication Slots in Depth

A slot is a server-side, crash-persistent record of "this consumer has confirmed up to LSN X". The primary will not remove WAL beyond that point.

```sql
-- Physical
SELECT pg_create_physical_replication_slot('standby_a', true);  -- true = reserve WAL immediately
-- Logical
SELECT pg_create_logical_replication_slot('cdc_orders', 'pgoutput');

SELECT slot_name, slot_type, plugin, active, active_pid,
       xmin, catalog_xmin, restart_lsn, confirmed_flush_lsn,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS wal_retained,
       wal_status, safe_wal_size            -- PG13+
FROM pg_replication_slots;
```

| Column | Physical slot | Logical slot |
|---|---|---|
| `restart_lsn` | Oldest WAL the consumer may still need | Same, plus decoding start point |
| `xmin` | Holds back VACUUM on user tables (only with `hot_standby_feedback`) | Usually NULL |
| `catalog_xmin` | NULL | **Holds back VACUUM on system catalogs** — needed to decode old tuples |
| `confirmed_flush_lsn` | NULL | Last LSN the subscriber confirmed |
| `wal_status` | `reserved` / `extended` / `unreserved` / `lost` | same |

**The abandoned-slot disk-fill hazard:**

```
standby decommissioned / subscriber deleted / CDC consumer crashed
        |
        v
  slot remains, active = false, restart_lsn frozen
        |
        v
  primary retains EVERY WAL segment since restart_lsn, forever
        |   (max_wal_size does NOT apply -- slots override it)
        v
  pg_wal grows until the filesystem is full
        |
        v
  PANIC: could not write to file ... No space left on device  -> primary DOWN
```

**The safety valve (PG13+):**

```sql
ALTER SYSTEM SET max_slot_wal_keep_size = '64GB';
SELECT pg_reload_conf();
```

- When retention for a slot would exceed this, the primary **invalidates the slot** (`wal_status = 'lost'`) and recycles the WAL.
- The consumer then breaks and must be rebuilt — a deliberate, correct trade: **one broken replica beats a dead primary**.
- `safe_wal_size` reports remaining headroom before invalidation; alert when it approaches zero.

```sql
-- Alert query: inactive slots, and slots approaching invalidation
SELECT slot_name, slot_type, active, wal_status,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained,
       pg_size_pretty(safe_wal_size) AS headroom
FROM pg_replication_slots
WHERE NOT active OR wal_status <> 'reserved';

-- Remove a confirmed-dead slot (a mutating action — review before running):
SELECT pg_drop_replication_slot('old_standby_c');
```

**Gotcha:** a *logical* slot also holds `catalog_xmin`, which blocks VACUUM on system catalogs cluster-wide. An abandoned logical slot therefore causes catalog bloat and eventually contributes to XID wraparound pressure — in addition to filling `pg_wal`. Physical slots only do the disk part unless `hot_standby_feedback` is on.

---

## Synchronous Replication

```ini
# postgresql.conf on the PRIMARY
synchronous_standby_names = 'ANY 2 (standby_a, standby_b, standby_c)'
synchronous_commit = on
```

`application_name` from the standby's `primary_conninfo` is what matches these names.

| Syntax | Meaning |
|---|---|
| `'standby_a'` | Exactly that one standby; commits block if it is gone |
| `'FIRST 2 (a, b, c)'` | The **first 2 available by list priority** must ack. Priority order matters |
| `'ANY 2 (a, b, c)'` | **Quorum:** any 2 of the 3. Order irrelevant. The resilient form |
| `'ANY 1 (a, b)'` | Either one; survives losing either standby |
| `'*'` | Any connected standby (rarely what you want) |
| `''` (empty) | Synchronous replication disabled |

```sql
SELECT application_name, sync_state, sync_priority FROM pg_stat_replication;
-- sync_state: sync | potential | async | quorum
```

**The availability trade-off, stated precisely:**

| Configuration | Durability | What happens when a sync standby dies |
|---|---|---|
| `'standby_a'`, 1 standby | Zero data loss if primary disk is lost | **All commits hang indefinitely.** Primary is effectively down |
| `'ANY 1 (a, b)'`, 2 standbys | Zero data loss | Survives losing one; hangs if both die |
| `'ANY 2 (a, b, c)'`, 3 standbys | Zero data loss, tolerates 1 failure | Survives losing one; hangs if two die |
| `''` (async) | Up to `replay_lag` of data loss on primary loss | Nothing — primary unaffected |

> **Key insight:** `N` synchronous standbys required out of `M` total means you need `M ≥ N + 1` to survive any single standby failure without blocking writes. Running `synchronous_standby_names = 'standby_a'` with exactly one standby converts every standby outage into a full write outage, which is why nearly every production synchronous setup uses the `ANY k (…)` quorum form with at least one spare.

**Escape hatches when commits are hanging:**

```sql
-- Degrade to async immediately (data-loss window opens; a deliberate choice).
ALTER SYSTEM SET synchronous_standby_names = '';
SELECT pg_reload_conf();     -- reload is enough, no restart

-- Or exempt one bulk job without changing the cluster default:
BEGIN;
SET LOCAL synchronous_commit = 'local';
COPY staging FROM '/tmp/bulk.csv';
COMMIT;
```

> **Gotcha:** cancelling a query that is waiting for synchronous replication (Ctrl-C / `pg_cancel_backend`) returns `WARNING: canceling wait for synchronous replication` — and the transaction **is still locally committed**.
>
> - **Client view** — an apparent failure for a transaction that actually succeeded locally and may or may not exist after a failover.
> - **Mitigations** — Patroni's `synchronous_mode_strict` and application-level idempotency exist precisely because of this window.

---

## Hot Standby Conflicts

A standby replays WAL continuously while also serving read queries. These two can conflict: replay wants to remove a row version that a running standby query still needs to see.

**Conflict types** (`pg_stat_database_conflicts`):

| Column | Cause |
|---|---|
| `confl_snapshot` | Replay of a VACUUM cleanup removing tuples the query's snapshot needs |
| `confl_lock` | Replay of an `ACCESS EXCLUSIVE` DDL on a relation the query is reading |
| `confl_tablespace` | Replay of `DROP TABLESPACE` holding the query's temp files |
| `confl_bufferpin` | Replay needs a buffer pin the query holds |
| `confl_deadlock` | Replay and query deadlocked on buffer pins |

```sql
SELECT datname, confl_snapshot, confl_lock, confl_bufferpin,
       confl_deadlock, confl_tablespace
FROM pg_stat_database_conflicts WHERE datname = current_database();
```

The client sees:

```
ERROR:  canceling statement due to conflict with recovery
DETAIL: User query might have needed to see row versions that must be removed.
```

**Three mutually exclusive mitigations, each with a cost:**

| Setting | Where | Effect | Cost |
|---|---|---|---|
| `max_standby_streaming_delay = 30s` (default) | standby | Pause replay up to 30 s to let a query finish | **Replication lag** up to that value; `-1` = wait forever |
| `max_standby_archive_delay` | standby | Same, for WAL read from archive | Same |
| `hot_standby_feedback = on` | standby | Standby reports its oldest xmin to the primary; primary's VACUUM does not remove those rows | **Bloat on the primary** |
| `vacuum_defer_cleanup_age` | primary | Delay cleanup by N transactions globally | Bloat, less targeted (removed in PG16) |

> **Key insight:** you choose exactly one of three failure modes — queries get cancelled, the standby lags, or the primary bloats. There is no configuration that avoids all three, because the underlying conflict is physical: the primary cannot both reclaim space and preserve it.

```sql
-- On the primary, see which standby is holding back cleanup:
SELECT application_name, backend_xmin, age(backend_xmin) AS xid_age
FROM pg_stat_replication WHERE backend_xmin IS NOT NULL;
```

**Gotcha:** `hot_standby_feedback = on` plus an analyst running a 6-hour query on the read replica will bloat the *primary's* tables for 6 hours, exactly as a 6-hour transaction on the primary would. Teams add read replicas to protect the primary from reporting load and then re-couple them with this one setting. Pair it with `statement_timeout` on the replica's reporting role.

---

## Logical Replication Internals

```
 PRIMARY (publisher)                             SUBSCRIBER
 +---------------------------------+     +-----------------------------------+
 | WAL (wal_level = logical)       |     | logical replication worker        |
 |   |                             |     |   -> applies INSERT/UPDATE/DELETE |
 |   v                             |     |      as regular SQL-level changes |
 | logical decoding                |     |                                   |
 |   reorder buffer: reassembles   |     | tablesync worker (initial COPY,   |
 |   WAL into per-transaction,     |     |   one per table, parallel)        |
 |   commit-order change streams   |     |                                   |
 |   |                             |     |                                   |
 |   v                             |     |                                   |
 | output plugin (pgoutput /       |---->|                                   |
 |   wal2json / decoderbufs)       | slot|                                   |
 +---------------------------------+     +-----------------------------------+
```

```sql
-- Publisher
ALTER SYSTEM SET wal_level = 'logical';   -- requires restart
CREATE PUBLICATION orders_pub FOR TABLE public.orders, public.order_items;
ALTER TABLE public.orders REPLICA IDENTITY FULL;   -- if no PK

-- Subscriber
CREATE SUBSCRIPTION orders_sub
  CONNECTION 'host=primary dbname=app user=repl password=...'
  PUBLICATION orders_pub
  WITH (copy_data = true, streaming = on, origin = 'none');   -- streaming: PG14+, origin: PG16+

-- Monitor
SELECT subname, pid, received_lsn, latest_end_lsn, last_msg_receipt_time
FROM pg_stat_subscription;
SELECT * FROM pg_stat_replication_slots;   -- PG14+: spill_txns, spill_bytes, stream_txns
```

**What logical replication does NOT replicate:**

| Not replicated | Consequence | Workaround |
|---|---|---|
| **DDL** (`ALTER TABLE`, `CREATE INDEX`, …) | A column added on the publisher is never added on the subscriber; apply breaks on the first row referencing it | Apply DDL to subscriber **first**, then publisher. Core PostgreSQL does not replicate DDL, PG18 included; tools such as pgl_ddl_deploy can automate it |
| **Sequences** | `nextval` state is not shipped. After a switchover, the new primary's sequences restart from a stale value → duplicate key errors | Manually `setval()` at cutover; this is a mandatory step in every logical-replication upgrade runbook |
| **Large objects** (`pg_largeobject`) | Silently absent | Migrate separately |
| **`TRUNCATE`** before PG11 | Row-level deletes replicate, truncate did not | PG11+ replicates it if `publish = 'truncate'` |
| **Tables without a PK or `REPLICA IDENTITY`** | `UPDATE`/`DELETE` fail: `cannot update table ... because it does not have a replica identity` | Add a PK, or `REPLICA IDENTITY FULL` (expensive: full old row in WAL) |

**`REPLICA IDENTITY` options:**

| Setting | WAL contains for UPDATE/DELETE | Use |
|---|---|---|
| `DEFAULT` | Primary key columns of the old row | Normal |
| `USING INDEX idx` | Columns of that unique, non-partial, NOT NULL index | No PK but a usable unique index |
| `FULL` | **The entire old row** | Last resort; large WAL cost and O(n) subscriber-side row matching |
| `NOTHING` | Nothing | Insert-only replication |

**Gotcha:** logical replication's single biggest operational surprise is the forgotten sequence. A major-version upgrade via logical replication that passes every data-comparison check will still fail within seconds of cutover, with primary-key violations on every insert, because `setval()` was never run on the subscriber. Put it in the cutover script, not the runbook prose.

---

## Patroni: The Canonical HA Architecture

```
                     +---------------------------------+
                     |   DCS: etcd / Consul / ZooKeeper|
                     |   /service/mycluster/leader     |  <- TTL key, 30 s
                     |   /service/mycluster/members/*  |
                     |   /service/mycluster/config     |
                     |   /service/mycluster/history    |
                     +---------------------------------+
                        ^            ^             ^
          (renew leader | lock)      | (watch)     |
                        |            |             |
              +---------+--+   +-----+------+  +---+--------+
              | node-1     |   | node-2     |  | node-3     |
              | patroni    |   | patroni    |  | patroni    |
              |  + postgres|   |  + postgres|  |  + postgres|
              |  LEADER    |   |  REPLICA   |  |  REPLICA   |
              |  watchdog  |   |            |  |            |
              |  /dev/wd0  |   |            |  |            |
              +------------+   +------------+  +------------+
                        ^            ^             ^
                        |            |             |
              +---------+------------+-------------+---------+
              | HAProxy / pgbouncer, routed by Patroni's     |
              | REST health endpoints: /primary /replica     |
              +----------------------------------------------+
```

| Component | Responsibility |
|---|---|
| **DCS** | Holds the single source of truth: who is leader. Leader key has a TTL that only the leader may renew |
| **Patroni agent** | Manages its local PostgreSQL (start/stop/promote/`pg_rewind`/rebuild), renews or contends for the leader key, serves a REST API |
| **Watchdog** (`/dev/watchdog`) | Hardware/softdog timer the leader must pet. If Patroni stops petting it, the **kernel reboots the node** — this is the fencing mechanism |
| **Router** (HAProxy/pgbouncer) | Polls `GET /primary` (200 only on the leader) and `GET /replica` so clients always reach the current leader |

Key configuration:

```yaml
scope: mycluster
namespace: /service/
name: node-1

restapi:
  listen: 0.0.0.0:8008
  connect_address: node-1:8008

etcd3:
  hosts: [etcd-1:2379, etcd-2:2379, etcd-3:2379]

bootstrap:
  dcs:
    ttl: 30                      # leader key lifetime
    loop_wait: 10                # agent cycle
    retry_timeout: 10            # DCS/PG operation timeout
    maximum_lag_on_failover: 1048576   # 1 MB: replicas lagging more are not promotable
    synchronous_mode: true
    synchronous_mode_strict: false     # true = refuse writes rather than degrade to async
    postgresql:
      use_pg_rewind: true
      use_slots: true
      parameters:
        wal_level: replica
        hot_standby: 'on'
        max_wal_senders: 10
        max_replication_slots: 10

postgresql:
  listen: 0.0.0.0:5432
  data_dir: /var/lib/postgresql/17/main
  pg_hba:
    - host replication replicator 10.0.0.0/8 scram-sha-256
  authentication:
    replication: {username: replicator, password: '***'}

watchdog:
  mode: required                 # refuse to run as leader without a working watchdog
  device: /dev/watchdog
  safety_margin: 5
```

**The timing invariant that makes fencing safe:**

```
ttl (30) >= loop_wait (10) + 2 * retry_timeout (10)
watchdog timeout = ttl - safety_margin = 25 s

  => the old leader's kernel reboots it at T+25 s
  => the new leader cannot acquire the DCS key before T+30 s
  => the two windows never overlap => no split brain
```

**Gotcha:** `watchdog: mode: automatic` silently continues without fencing if `/dev/watchdog` is unavailable (missing `softdog` module, container without the device). Use `mode: required` in production — a Patroni cluster that *believes* it is fenced but isn't has strictly worse safety properties than one known to be unfenced, because the operator stops designing around split brain.

---

## Timelines and `pg_rewind`

Every promotion increments the **timeline ID**, creating a branch point recorded in a `.history` file in `pg_wal` and the archive:

```
$ cat /archive/00000003.history
1       0/3000098       no recovery target specified
2       0/5A12F40       no recovery target specified
```

```
            timeline 1
  ...---A---B---C---D---E      <- old primary kept writing D, E after the network partition
             \
              \ promotion at B
               +---C'---D'---F   timeline 2 (new primary)
```

- The old primary's D and E exist only on timeline 1 and are **lost** — they were never replicated.
- To rejoin, the old primary must discard everything after the divergence point B.

**`pg_rewind`** does exactly that, without a full base backup:

```bash
# Old primary must be stopped (PG13+ recovers an unclean one itself), and must have
# wal_log_hints = on OR data checksums enabled (initdb -k).
pg_ctl -D /var/lib/postgresql/17/main stop -m fast

pg_rewind --target-pgdata=/var/lib/postgresql/17/main \
          --source-server='host=new-primary port=5432 user=postgres dbname=postgres' \
          --progress --restore-target-wal
```

| Step | What `pg_rewind` does |
|---|---|
| 1 | Reads both `pg_control`s, finds the last common checkpoint from the timeline history |
| 2 | Scans target WAL from that point, building the list of **every block modified** on the diverged branch |
| 3 | Copies just those blocks (plus all config/clog/other non-relation files) from the source |
| 4 | Leaves the target in a state where normal WAL replay from the source finishes the job |

| Requirement | Why |
|---|---|
| `wal_log_hints = on` **or** data checksums | Hint-bit-only page changes must be WAL-logged, or the block list is incomplete |
| Target server stopped | It must end up cleanly shut down; PG13+ runs crash recovery itself after an unclean stop (`--no-ensure-shutdown` disables that) |
| Same major version, same system identifier | It is a physical operation |
| Source is ahead on the new timeline | Otherwise there is nothing to rewind to |

Patroni invokes `pg_rewind` automatically when `use_pg_rewind: true`, falling back to `pg_basebackup` (full rebuild) if it fails.

**Gotcha:** `pg_rewind` copies blocks but does **not** verify the result against the source. If the source is itself subtly inconsistent, or if `wal_log_hints` was off at any point in the target's history, you get a silently divergent replica. Running `pg_checksums --check` and a row-count comparison after a rewind is cheap insurance.

---

## Worked Example: A Patroni Failover, Step by Step

**Setup:** 3 nodes (`node-1` leader, `node-2`/`node-3` replicas), etcd 3-node, `ttl: 30`, `loop_wait: 10`, `retry_timeout: 10`, `synchronous_mode: true`, `maximum_lag_on_failover: 1MB`, watchdog `required`. HAProxy routes port 5000 → `/primary`, 5001 → `/replica`.

**Trigger at `T+0`:** `node-1` loses its network uplink entirely. PostgreSQL on it is still running and still accepting local connections.

| Time | Node | What happens |
|---|---|---|
| T+0 | node-1 | Uplink down. Clients' TCP connections to it begin to stall |
| T+0 | etcd | Leader key `/service/mycluster/leader = node-1`, TTL 30 s, last renewed at T−3 |
| T+7 | node-1 patroni | `loop_wait` cycle: tries to renew the leader key, times out after `retry_timeout=10` |
| T+17 | node-1 patroni | Second renewal attempt fails. Patroni concludes it has lost DCS quorum and begins **demoting** its PostgreSQL to read-only; stops petting the watchdog |
| T+17 | node-2/3 patroni | Observe the leader key still present but unrenewed; keep running as replicas, no action yet |
| T+25 | node-1 kernel | Watchdog timer (ttl 30 − safety_margin 5) expires → **hard reboot**. PostgreSQL is gone. This is the fence |
| T+30 | etcd | Leader key **expires**. The slot is now vacant |
| T+30 | node-2, node-3 | Both detect the vacancy and start the leader race |
| T+31 | node-2/3 | Each queries the other's REST `/patroni` for `xlog.received_location`. node-2: `0/7A41C880`; node-3: `0/7A41C880` (both sync standbys, identical). node-2 wins on `maximum_lag_on_failover` tie-break + first-to-CAS |
| T+31 | node-2 | Atomic compare-and-swap creates `/service/mycluster/leader = node-2` — etcd guarantees only one winner |
| T+32 | node-2 | Runs `pg_ctl promote`. PostgreSQL finishes replaying received WAL, writes `00000004.history`, bumps to **timeline 4**, opens for writes |
| T+32 | node-2 | Patroni rewrites `synchronous_standby_names` to `'node-3'`, updates DCS `/sync` key |
| T+33 | node-3 | Sees the new leader; rewrites `primary_conninfo` to `host=node-2`, reloads, reconnects its walreceiver, follows timeline 4 |
| T+34 | HAProxy | Next health check: `GET node-2:8008/primary` → 200, `node-1` → connection refused. Writes now route to node-2 |
| T+41 | clients | Reconnect (pool-dependent). **Total write outage: ~34–45 s** |
| T+95 | node-1 | Finishes rebooting. Patroni starts, sees leader = node-2 and its own timeline 3 diverged |
| T+97 | node-1 | `use_pg_rewind: true` → runs `pg_rewind` against node-2, discards its diverged WAL, starts as a replica on timeline 4 |
| T+140 | cluster | Back to 1 leader + 2 replicas, synchronous quorum restored |

```bash
patronictl -c /etc/patroni.yml list
# + Cluster: mycluster (7362...) -----+----+-----------+
# | Member | Host   | Role    | State     | TL | Lag in MB |
# +--------+--------+---------+-----------+----+-----------+
# | node-1 | node-1 | Replica | streaming |  4 |         0 |
# | node-2 | node-2 | Leader  | running   |  4 |           |
# | node-3 | node-3 | Sync    | streaming |  4 |         0 |
# +--------+--------+---------+-----------+----+-----------+
```

### Counterfactual: the same event without fencing

If `watchdog: mode: off` and `node-1`'s uplink is only *partially* broken — it cannot reach etcd, but application servers on a different path can still reach it:

| Time | Without fencing |
|---|---|
| T+17 | node-1 Patroni begins demoting — but demotion requires stopping/reconfiguring PostgreSQL, which can hang on a busy shutdown, or Patroni's own process can be stalled (I/O wait, OOM, a paused container) |
| T+30 | node-2 promotes. **Two PostgreSQL instances now accept writes** |
| T+30…T+N | Orders written to node-1 on timeline 3; orders written to node-2 on timeline 4. Both assign the same sequence values. Both acknowledge to clients |
| T+N | Network heals. node-1's Patroni finally notices and runs `pg_rewind` |
| T+N | **`pg_rewind` discards every transaction node-1 accepted during the split.** They are gone, permanently, with no error anywhere — the clients that wrote them received successful commits |

> **Key insight:** split brain in PostgreSQL does not produce a merge conflict or a visible error. It produces *silently discarded, already-acknowledged commits* at the moment the cluster re-converges. The watchdog exists because "Patroni will demote itself" is a software promise, and software can be stalled; a kernel watchdog timer cannot.

> **Gotcha:** `maximum_lag_on_failover` is evaluated against the candidate's **received** LSN, not its replayed LSN.
>
> - **Scenario** — an async replica has received 900 KB of WAL but is 10 minutes behind on *replay* (blocked by a long query or slow disk); under a 1 MB threshold it is still promotable.
> - **Effect** — it promotes, then takes ten minutes to finish replaying before it can serve traffic, turning a 35-second failover into a 10-minute one.
> - **Rule** — monitor `replay_lag` separately; treat `maximum_lag_on_failover` as a data-loss bound, not an availability bound.

---

## Cross-References

- `wal-checkpoints-and-durability.deep-dive.md` — `synchronous_commit` levels, WAL mechanics the replication protocol ships.
- `mvcc-and-vacuum-internals.deep-dive.md` — why `hot_standby_feedback` causes bloat (the xmin horizon).
- `pitr-and-backup-tooling.deep-dive.md` — timeline history files in the archive, and `pg_basebackup` for replica provisioning.
- `postgresql-troubleshooting-playbook.deep-dive.md` — symptom entries for replication lag and slot-driven disk fill.
- `../../12-databases-storage/deep-dives/replication-consistency-cap-theorem.deep-dive.md` — the generic consistency/availability framing this file instantiates.
