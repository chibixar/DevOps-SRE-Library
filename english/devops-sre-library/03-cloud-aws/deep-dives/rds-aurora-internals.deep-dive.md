
# Deep Dive: RDS vs Aurora Storage Internals

> **Scope:** how RDS and Aurora store, replicate and fail over data, and the operational consequences
> — storage types, HA options, replica lag, endpoints, Global Database, Serverless v2, I/O pricing,
> backups and failure debugging. Engine internals (MVCC, vacuum, WAL, planner) are in
> `24-postgresql` — see [wal-checkpoints-and-durability.deep-dive.md](../../24-postgresql/deep-dives/wal-checkpoints-and-durability.deep-dive.md)
> and [postgresql-replication-and-failover.deep-dive.md](../../24-postgresql/deep-dives/postgresql-replication-and-failover.deep-dive.md).
> Quorum theory: [replication-consistency-cap-theorem.deep-dive.md](../../12-databases-storage/deep-dives/replication-consistency-cap-theorem.deep-dive.md).
> Cross-region DR patterns: [aws-disaster-recovery-patterns.deep-dive.md](aws-disaster-recovery-patterns.deep-dive.md).
> Tier 1 overview: [../aws.md](../aws.md) (RDS).

---

## Table of Contents

- [Two Architectures at a Glance](#two-architectures-at-a-glance)
- [Standard RDS Storage: EBS-Backed Instances](#standard-rds-storage-ebs-backed-instances)
- [RDS High Availability Options](#rds-high-availability-options)
- [RDS Read Replicas](#rds-read-replicas)
- [Aurora Storage Architecture](#aurora-storage-architecture)
- [Write and Read Quorums](#write-and-read-quorums)
- [Aurora Replicas and Replica Lag](#aurora-replicas-and-replica-lag)
- [Endpoints and Connection Routing](#endpoints-and-connection-routing)
- [Failover Mechanics](#failover-mechanics)
- [Worked Example: Tracing an Aurora Writer Failure](#worked-example-tracing-an-aurora-writer-failure)
- [Aurora Global Database](#aurora-global-database)
- [Serverless v2 and I/O-Optimized](#serverless-v2-and-io-optimized)
- [Backups, PITR, Cloning and Backtrack](#backups-pitr-cloning-and-backtrack)
- [Parameter Groups and Connection Limits](#parameter-groups-and-connection-limits)
- [Upgrades and Blue/Green Deployments](#upgrades-and-bluegreen-deployments)
- [Failure Modes and Debugging](#failure-modes-and-debugging)
- [Interview / Review Questions](#interview--review-questions)

---

## Two Architectures at a Glance

| | **RDS (MySQL, PostgreSQL, MariaDB, SQL Server, Oracle, Db2)** | **Aurora (MySQL-, PostgreSQL-compatible)** |
|---|---|---|
| Storage | EBS volume(s) attached to the instance | Distributed, log-structured cluster volume |
| Copies in region | 1 (Single-AZ), 2 (Multi-AZ instance), 3 (Multi-AZ DB cluster) | **6 copies across 3 AZs**, always |
| What crosses the network | Full page writes + WAL/binlog (engine I/O) | **Redo log records only** |
| Replicas | Separate full copies, async replay | Share the same cluster volume |
| Max readers | 15 read replicas (MySQL, MariaDB, PostgreSQL) | 15 Aurora Replicas |
| Typical replica lag | Seconds, unbounded under load | Usually well under 100 ms |
| Failover (typical) | 60–120 s (Multi-AZ instance); under 35 s (Multi-AZ DB cluster) | Usually under 30 s with a replica present |
| Storage growth | Provisioned size; optional autoscaling | Automatic in 10 GiB segments |
| Billing for I/O | Included in volume type (gp3/io2 provisioned IOPS) | Per request (Standard) or bundled (I/O-Optimized) |

> **Key insight:** RDS replicates **instances**; Aurora replicates **storage**. Almost every
> difference in failover time, replica lag, cost model and failure behaviour falls out of that one
> design decision.

**Gotcha:** "Aurora is faster" is a storage/replication statement, not a query-engine one. A query
that is CPU-bound or plan-bound on RDS PostgreSQL is equally slow on Aurora PostgreSQL.

---

## Standard RDS Storage: EBS-Backed Instances

Traditional RDS is, at the storage layer, a managed EC2 instance with EBS volumes running the engine
binary. Every RDS replication mechanism is built on that instance-plus-volume model.

| Volume type | Baseline | Max (RDS) | Notes |
|---|---|---|---|
| **gp2** (legacy) | 3 IOPS/GiB, min 100; burst to 3,000 below 1 TiB | 16,000 IOPS | Burst credits — see worked example |
| **gp3** | 3,000 IOPS / 125 MiB/s below 400 GiB; **12,000 IOPS / 500 MiB/s at ≥ 400 GiB** (MySQL, MariaDB, PostgreSQL; RDS stripes across volumes) | Provision more above the 400 GiB threshold | Default choice; IOPS decoupled from size |
| **io1 / io2** | Provisioned IOPS | io2 Block Express up to 256,000 IOPS | Latency-sensitive OLTP |
| **Magnetic** | — | — | Legacy, do not use |

### Worked example: gp2 burst exhaustion

```text
gp2, 100 GiB:
  baseline        = 100 × 3        = 300 IOPS
  burst           = 3,000 IOPS
  credit bucket   = 5,400,000 I/O credits (full at creation)
  net drain       = 3,000 − 300    = 2,700 credits/s
  time to empty   = 5,400,000 / 2,700 = 2,000 s ≈ 33 min

After that the volume runs at 300 IOPS -> latency cliff, CPU idle, queries queue.
Signal: CloudWatch BurstBalance -> 0, DiskQueueDepth up, ReadLatency/WriteLatency up.
Fix: gp3 (3,000 IOPS baseline at any size) — same size, usually cheaper than gp2.
```

### Storage autoscaling

| Trigger condition (all must hold) | Increase by |
|---|---|
| Free space ≤ 10% of allocated | The greater of 10 GiB, 10% of allocated, or predicted 7 h of growth |
| Low-space condition lasts ≥ 5 min | Up to `MaxAllocatedStorage` |
| Previous storage optimization complete and < 4 storage modifications in the past 24 h | — |

```bash
aws rds modify-db-instance --db-instance-identifier orders-pg \
  --max-allocated-storage 2000 --apply-immediately
aws rds describe-db-instances --db-instance-identifier orders-pg \
  --query 'DBInstances[0].{alloc:AllocatedStorage,max:MaxAllocatedStorage,type:StorageType,iops:Iops}'
```

**Gotcha:** storage can never shrink on RDS, and you get at most **4 storage modifications in 24
hours**, each only after `storage-optimization` for the previous one finishes. A burst of WAL from a
stuck replication slot can fill the disk faster than autoscaling can act — the instance
goes to `storage-full` and stops accepting writes.

---

## RDS High Availability Options

```text
Multi-AZ instance (one standby, not readable):
  Client --> Primary (AZ-a) ==sync block-level replication==> Standby (AZ-b, own EBS)
                 | DNS endpoint flips to standby on failover

Multi-AZ DB cluster (MySQL / PostgreSQL only, two readable standbys):
  Client --> Writer (AZ-a) --semi-sync engine replication--> Reader (AZ-b)
                           \-------------------------------> Reader (AZ-c)
                 commit waits for ACK from at least ONE reader
```

| | **Single-AZ** | **Multi-AZ instance** | **Multi-AZ DB cluster** |
|---|---|---|---|
| Copies | 1 | 2 | 3 |
| Replication | — | Synchronous, **storage-level** (engine-agnostic) | Engine-native **semi-synchronous** |
| Standby readable | — | No | Yes (reader endpoint) |
| RPO on AZ loss | Last backup / PITR (~5 min) | 0 | 0 (commit acked by ≥ 1 reader) |
| Typical failover | Instance recovery, minutes | 60–120 s | Under 35 s |
| Write latency cost | None | Cross-AZ round trip on every write | Cross-AZ round trip to the fastest reader |
| Engines | All | All (SQL Server uses its native mirroring/Always On) | MySQL 8.0+, PostgreSQL 13+ (check supported minors) |

- **Multi-AZ instance** — the standby is invisible to you; it only exists to be promoted. Backups
  are taken from the standby, so there is no I/O freeze on the primary.
- **Multi-AZ DB cluster** — uses instance classes with local NVMe for the transaction log path;
  readers are real replicas, so replica lag exists (bounded by the one-ACK rule only for the
  fastest reader).
- **Forced failover for testing:**

```bash
aws rds reboot-db-instance --db-instance-identifier orders-pg --force-failover
aws rds describe-events --source-type db-instance --source-identifier orders-pg --duration 60
```

**Gotcha:** Multi-AZ instance is HA, not scale-out — the standby takes no reads. Teams that "added
Multi-AZ for read capacity" still need read replicas.

---

## RDS Read Replicas

- **Mechanism** — asynchronous replay of the primary's WAL (PostgreSQL) or binlog (MySQL/MariaDB)
  into a fully separate EBS-backed instance; each replica pays for a full copy of the data.
- **Lag** — unbounded in the worst case (write burst, replica maintenance, long query blocking replay).
- **Cross-region** — supported; adds inter-region data transfer and lag.
- **Promotion** — `promote-read-replica` breaks replication permanently; the promoted instance is
  standalone. Use it for DR or migrations, not as routine failover.

| Engine | Replica lag metric | Common lag cause |
|---|---|---|
| PostgreSQL | `ReplicaLag` (s), `pg_stat_replication.replay_lag` | Query conflicts on replica, replica undersized, `max_standby_streaming_delay` |
| MySQL | `ReplicaLag` (s), `Seconds_Behind_Source` | Single-threaded apply on large transactions; enable parallel replication |

### PostgreSQL replica conflict trade-off

| Setting on replica | Effect | Cost |
|---|---|---|
| `max_standby_streaming_delay = 30s` (default) | Replay waits up to 30 s for conflicting queries, then cancels them | Analytics queries cancelled: `ERROR: canceling statement due to conflict with recovery` |
| `max_standby_streaming_delay = -1` | Replay waits forever | Unbounded lag |
| `hot_standby_feedback = on` | Primary keeps rows the replica still needs | Bloat on the primary, vacuum held back |

**Gotcha:** on the **primary**, a replica or logical slot that stops consuming keeps WAL forever.
Watch `TransactionLogsDiskUsage` and `OldestReplicationSlotLag`; drop abandoned slots
(`SELECT pg_drop_replication_slot('name');`) before they fill the volume.

---

## Aurora Storage Architecture

Aurora decouples compute (the engine process on an RDS-managed instance) from storage (a
purpose-built distributed volume shared by every instance in the cluster).

```text
                      Writer instance                Reader instances (up to 15)
                     +---------------+              +---------------+ +--------+
                     | engine, cache |--redo stream-| cache updates | |  ...   |
                     +-------+-------+   (to readers)+-------+-------+ +---+----+
                             | redo log records only         | page reads   |
            +----------------+-------------------------------+--------------+------+
            |                    Aurora cluster volume                                 |
            |  Protection group 1 (10 GiB):  AZ-a [c1][c2]  AZ-b [c3][c4]  AZ-c [c5][c6] |
            |  Protection group 2 (10 GiB):  AZ-a [c1][c2]  AZ-b [c3][c4]  AZ-c [c5][c6] |
            |  ...                                                                       |
            |  storage nodes: apply redo -> materialize pages, gossip to fill gaps,      |
            |                 continuous backup to S3                                    |
            +----------------------------------------------------------------------------+
```

- **Protection groups** — the volume is split into 10 GiB segments, each replicated 6 ways (2 per AZ).
- **Redo-only writes** — the engine ships log records, never full pages. Storage nodes apply redo to
  build pages lazily in the background and on demand. No double-write buffer, no checkpoint page
  flushes from the engine.
- **Why less network I/O** — log records are far smaller than the full page images plus log that a
  mirrored-EBS design pushes; the Aurora paper (SIGMOD 2017) reports large reductions in I/Os per
  transaction against mirrored MySQL.
- **Backups** — storage nodes stream segments to S3 continuously; snapshots and PITR do not touch
  the writer's I/O path.
- **Size** — grows automatically; the long-standing ceiling is 128 TiB, raised to 256 TiB for
  newer engine versions in 2025 (check your version). Older versions billed the high-water mark;
  newer versions shrink the billed size when data is dropped (dynamic resizing).

> **Key insight:** durability lives in the storage quorum, not in the instance. Losing the writer
> loses only transactions that had not reached 4/6 acknowledgment — and those were never reported
> committed to the client.

**Gotcha:** "Aurora storage I/O" is a billing unit, not EBS IOPS. Reads that miss the buffer cache
and every redo write count; a cold cache after failover or restart temporarily increases both
latency and the I/O bill.

---

## Write and Read Quorums

| Parameter | Value | Tolerates |
|---|---|---|
| N (copies) | 6 (2 per AZ × 3 AZs) | — |
| **Write quorum W** | **4 of 6** | Loss of one full AZ (2 copies) — writes continue |
| **Read quorum R** | **3 of 6** | Loss of one AZ **plus** one more copy (AZ+1) — data still readable/rebuildable |
| Overlap | W + R = 7 > 6 | Any read quorum intersects any write quorum |
| Write availability | W must be achievable | Two AZs down -> writes stop, reads via quorum still possible |

- **Pigeonhole argument** — `W + R > N` guarantees at least one copy in any read set saw the latest
  quorum write. Same rule as Cassandra/DynamoDB tunable consistency.
- **Steady-state reads do not use quorum** — the writer tracks which segments have acknowledged up
  to each log sequence number (the volume durable LSN), so it reads a page from **one** segment
  known to be current. Read quorum is used during crash recovery and repair, not per query.
- **Fast repair** — a 10 GiB segment can be re-replicated in seconds (the paper cites ~10 s on a
  10 Gbps link), which keeps the window of "double fault" exposure small.

### Worked example: failure tolerance

```text
Healthy:            AZ-a [✓✓]  AZ-b [✓✓]  AZ-c [✓✓]   6/6  -> writes OK (≥4), reads OK
AZ-c lost:          AZ-a [✓✓]  AZ-b [✓✓]  AZ-c [  ]   4/6  -> writes OK, reads OK
AZ-c lost + 1 node: AZ-a [✓✓]  AZ-b [✓ ]  AZ-c [  ]   3/6  -> writes STOP (<4), reads OK (=3)
                                                        repair rebuilds copies -> writes resume
```

**Gotcha:** "survives an AZ loss" means storage. Compute still needs a reader in a surviving AZ to
promote — a cluster with one writer and no replicas must create a new instance, which takes minutes.

---

## Aurora Replicas and Replica Lag

- **Shared volume** — readers read pages from the same cluster volume; no data copy per reader.
- **Redo stream to readers** — the writer also sends redo to each reader so it can update or
  invalidate pages already in its buffer cache. Lag = time for a reader to apply that stream.
- **Typical lag** — usually well under 100 ms; spikes under heavy write bursts or when a reader is
  undersized relative to the writer.
- **Read-after-write** — a client writing to the writer and immediately reading from the reader
  endpoint can still see stale data. Read your own writes from the writer, or use session-level
  consistency features where the engine supports them (Aurora MySQL `aurora_replica_read_consistency`
  with write forwarding).

```sql
-- Aurora PostgreSQL: lag per instance
SELECT server_id, session_id, replica_lag_in_msec, durable_lsn, highest_lsn_rcvd
FROM aurora_replica_status();

-- Aurora MySQL
SELECT server_id, session_id, replica_lag_in_milliseconds
FROM information_schema.replica_host_status;
```

| Metric | Meaning |
|---|---|
| `AuroraReplicaLag` | Lag of this reader behind the writer (ms) |
| `AuroraReplicaLagMaximum` / `Minimum` | Across all readers (on the writer) |
| `BufferCacheHitRatio` | Drops after failover/restart — cold cache |
| `VolumeReadIOPs` / `VolumeWriteIOPs` | Billed storage I/O (Standard config) |

**Gotcha:** an Aurora reader that cannot keep up (long queries holding conflicting locks, undersized
class) may be **restarted** by Aurora to resynchronize. Check `describe-events` for reader restarts
before blaming the application for dropped read connections.

---

## Endpoints and Connection Routing

| Endpoint | Resolves to | Use |
|---|---|---|
| **Cluster (writer)** `mycluster.cluster-xxxx.region.rds.amazonaws.com` | Current writer | All writes |
| **Reader** `mycluster.cluster-ro-xxxx...` | DNS round robin across readers | Read scaling |
| **Custom** | A chosen subset of instances | Isolate analytics readers from OLTP readers |
| **Instance** | One specific instance | Diagnostics only — breaks on failover |

- **DNS TTL** — cluster endpoints use a 5-second TTL. Clients that cache DNS longer keep talking to
  the old writer after failover. JVM: set `networkaddress.cache.ttl` (security property) low.
- **Reader endpoint balancing** — per **connection**, not per query, and not load-aware. A pool
  opened during one second can land mostly on one reader.
- **Topology-aware drivers** — the AWS Advanced JDBC Wrapper (and the Python/Node.js equivalents)
  read cluster topology from the database and reconnect to the new writer without waiting for DNS.
- **RDS Proxy** — pools connections, keeps client connections open across failover, and AWS
  documents failover time reductions of up to ~66% for Aurora/RDS Multi-AZ. Adds a hop and per-vCPU cost.

```bash
aws rds describe-db-cluster-endpoints --db-cluster-identifier orders \
  --query 'DBClusterEndpoints[].{type:EndpointType,ep:Endpoint,members:StaticMembers}'
aws rds create-db-cluster-endpoint --db-cluster-identifier orders \
  --db-cluster-endpoint-identifier orders-analytics --endpoint-type READER \
  --static-members orders-r3
```

**Gotcha:** writing to the reader endpoint fails with
`ERROR: cannot execute INSERT in a read-only transaction` (PostgreSQL) or MySQL error 1290
(`--read-only`). After a failover, a pool holding connections to the *old* writer — now a reader —
produces exactly this error. Treat it as a "reconnect" signal, not a code bug.

---

## Failover Mechanics

| Scenario | Typical time | What happens |
|---|---|---|
| Aurora, ≥ 1 replica | Usually under 30 s | Highest-priority reader promoted, cluster endpoint repointed |
| Aurora, no replica | Minutes (new instance created in place) | Same storage, new compute |
| Aurora Serverless v2 with reader | Similar to provisioned | Reader must be in tier 0/1 to scale with writer |
| RDS Multi-AZ instance | 60–120 s | Standby promoted, DNS flipped |
| RDS Multi-AZ DB cluster | Under 35 s | Most current reader promoted |
| RDS read replica promote (manual) | Minutes | Replication broken, standalone instance |

### Promotion tiers

- **Tier 0–15** — 0 is highest priority. Aurora picks the reader with the lowest tier; ties go to the
  **largest instance size**, then arbitrary.
- **Serverless v2 readers in tier 0–1** scale with the writer's capacity, so they are ready to take
  the write load; higher tiers scale independently on their own load.

```bash
aws rds describe-db-clusters --db-cluster-identifier orders \
  --query 'DBClusters[0].DBClusterMembers[].{id:DBInstanceIdentifier,writer:IsClusterWriter,tier:PromotionTier}'
aws rds modify-db-instance --db-instance-identifier orders-r1 --promotion-tier 0 --apply-immediately
aws rds modify-db-instance --db-instance-identifier orders-analytics --promotion-tier 15 --apply-immediately
aws rds failover-db-cluster --db-cluster-identifier orders --target-db-instance-identifier orders-r1
```

**Gotcha:** without explicit tiers, Aurora can promote a small analytics reader to writer, leaving
the full write workload on undersized compute until someone fails back manually.

---

## Worked Example: Tracing an Aurora Writer Failure

**Setup:** 3-instance Aurora PostgreSQL cluster (1 writer, 2 readers), order-processing service,
application on the cluster writer endpoint.

| Time | Event | Data / client impact |
|---|---|---|
| **T+0 s** | Writer's host fails | Transactions not yet at 4/6 ack are lost to the engine — clients never got `COMMIT OK`, must retry. Quorum-acked transactions are durable in storage. |
| **T+~5–10 s** | Cluster management detects failure via health checks, picks target by promotion tier | Writes fail; reads on readers continue |
| **T+~10–15 s** | Reader promoted — a role change, not a data catch-up (it already reads current storage) | Under RDS Multi-AZ this step waits for the standby to be confirmed current |
| **T+~15–25 s** | Writer endpoint DNS (TTL 5 s) repointed | Clients respecting TTL reconnect; pooled TCP connections to the dead IP error out and must be evicted |
| **T+~25–30 s** | Remaining reader serves reads throughout via reader endpoint | Promoted instance's cache is warm for its reads, cold for write-path pages |

> **Key insight:** connection-pool reconnection, not Aurora failover speed, usually dominates
> application-visible downtime. A pool with short validation timeouts or a topology-aware driver
> sees ~15–30 s. A pool relying on OS TCP timeouts (Linux `tcp_retries2` default ≈ 15 min for
> established connections) can be blind for many minutes after Aurora has finished.

### Client-side settings that matter

| Layer | Setting | Target |
|---|---|---|
| JVM DNS | `networkaddress.cache.ttl` | ≤ 5 s |
| HikariCP | `maxLifetime`, `keepaliveTime`, `validationTimeout` | Lifetime below any LB/proxy idle timeout, keepalive 30–60 s |
| PostgreSQL JDBC | `socketTimeout`, `connectTimeout` | Bound hung reads, e.g. 30 s / 5 s |
| libpq | `tcp_user_timeout`, `keepalives_idle` | Detect dead peers in seconds |
| Driver | AWS Advanced JDBC Wrapper `failover` plugin | Topology-based reconnect |

**Gotcha:** retries after failover must be idempotent. A client that timed out on `COMMIT` does not
know whether the commit reached quorum — design writes with idempotency keys. See
[connection-pooling-internals.deep-dive.md](../../12-databases-storage/deep-dives/connection-pooling-internals.deep-dive.md).

---

## Aurora Global Database

```text
Primary region (eu-west-1)                      Secondary region (eu-central-1)
 writer + readers                                readers only (or headless)
 cluster volume  ==storage-level async replication==>  cluster volume
                  typical lag < 1 s, dedicated infrastructure, no engine involvement
```

| | Intra-region (cluster) | Global Database (cross-region) |
|---|---|---|
| Mechanism | 6-way quorum, synchronous | Asynchronous, storage-level |
| RPO | 0 for acked commits | = replication lag at the moment of failure (typically < 1 s) |
| Secondary writes | — | Read-only; optional **write forwarding** sends writes to primary |
| Regions | — | Up to 10 secondary regions |

| Operation | When | RPO | Notes |
|---|---|---|---|
| **Switchover** (formerly managed planned failover) | Planned region move, DR drill | 0 — waits for secondaries to sync | Primary stays healthy throughout |
| **Failover** (formerly managed unplanned failover / detach-and-promote) | Primary region impaired | Lag at failure time | Old primary rejoins as secondary once it recovers |

```bash
aws rds switchover-global-cluster --global-cluster-identifier orders-global \
  --target-db-cluster-identifier arn:aws:rds:eu-central-1:111122223333:cluster:orders-fra
aws rds failover-global-cluster --global-cluster-identifier orders-global \
  --target-db-cluster-identifier arn:aws:rds:eu-central-1:111122223333:cluster:orders-fra \
  --allow-data-loss
aws cloudwatch get-metric-statistics --namespace AWS/RDS --metric-name AuroraGlobalDBReplicationLag \
  --dimensions Name=DBClusterIdentifier,Value=orders-fra --statistics Maximum \
  --start-time 2026-11-30T00:00:00Z --end-time 2026-11-30T01:00:00Z --period 60
```

- **Bounded RPO (Aurora PostgreSQL)** — `rds.global_db_rpo` (seconds) makes the primary pause
  commits if no secondary is within that lag — trading availability for a hard RPO.
- **Endpoints** — each region has its own cluster endpoint; a Global Database writer endpoint that
  follows the primary simplifies cutover where available. Otherwise DNS (Route 53) cutover is yours.

**Gotcha:** don't conflate the two replication layers when stating RPO. Intra-region failover is
near-zero RPO; cross-region failover has a small but real nonzero RPO unless `rds.global_db_rpo`
blocks commits to enforce it.

---

## Serverless v2 and I/O-Optimized

### Serverless v2

| Aspect | Behaviour |
|---|---|
| Unit | ACU ≈ 2 GiB memory with proportional CPU/network |
| Range | Min/max per instance; minimum 0.5 ACU historically, **0 ACU with auto-pause** for supported versions since 2024-11; max raised from 128 to 256 ACU in 2024 |
| Scaling | In fine increments (0.5 ACU), in seconds, while running — no connection drop |
| Mixed clusters | Provisioned and Serverless v2 instances can share a cluster |
| Scale-down limits | Memory held by buffer cache scales down gradually; large `shared_buffers` use slows it |

- **Auto-pause (0 ACU)** — resume takes seconds (AWS cites ~15 s); unsuitable for latency-sensitive
  paths, good for dev/test.
- **Max ACU sizing** — `max_connections` derives from **max** capacity, so a low max limits connections.

### I/O-Optimized vs Standard (since 2023-05)

| | **Aurora Standard** | **Aurora I/O-Optimized** |
|---|---|---|
| Storage I/O | Billed per million requests | Included |
| Instance price | Base | Higher (~30%) |
| Storage price | Base | Higher (~2.25×) |
| Switch | To I/O-Optimized once per 30 days; back to Standard at any time | — |
| AWS rule of thumb | — | Worth it when I/O exceeds ~25% of total Aurora spend |

### Worked example: break-even (approximate list prices, USD per month, check your region)

```text
Cluster: 2 × provisioned instances, compute         = USD 1,500
Storage: 2,000 GB × 0.10                             = USD   200
I/O:     8,000,000,000 requests × 0.20 / 1,000,000   = USD 1,600
Standard total                                       = USD 3,300   (I/O = 48% of spend)

I/O-Optimized:
Compute: 1,500 × 1.30                                = USD 1,950
Storage: 2,000 × 0.225                               = USD   450
I/O:                                                 = USD     0
I/O-Optimized total                                  = USD 2,400   -> saves ~USD 900/month (27%)

At 1,000,000,000 requests/month (I/O = USD 200, 11% of spend): Standard = 1,900 vs 2,400 -> stay Standard.
```

**Gotcha:** measure `VolumeReadIOPs` + `VolumeWriteIOPs` over a full business cycle (month-end batch,
backups of downstream systems) before switching; a quiet-week sample understates I/O.

---

## Backups, PITR, Cloning and Backtrack

| Feature | RDS | Aurora | Notes |
|---|---|---|---|
| Automated backups | Daily snapshot + transaction logs, retention 0–35 days (0 disables) | Continuous to S3, retention 1–35 days | Single-AZ RDS: brief I/O suspension during snapshot |
| **PITR** | To any second within retention; `LatestRestorableTime` usually within last ~5 min | Same | **Always restores to a new instance/cluster** |
| Manual snapshots | Kept until deleted | Same | Copy cross-region/cross-account (re-encrypt with target KMS key) |
| **Fast clone** | — | Copy-on-write clone of the volume in minutes | Pages copied only when changed; ideal for prod-like test data |
| **Backtrack** | — | Aurora **MySQL** only, rewind in place up to 72 h | Must be enabled at creation; not available for PostgreSQL |
| Cross-region automated backups | Supported for many engines | Use Global Database or snapshot copy | — |
| AWS Backup | Supported | Supported | Org backup policies, vault lock |

```bash
aws rds restore-db-cluster-to-point-in-time \
  --source-db-cluster-identifier orders --db-cluster-identifier orders-restore-20261130 \
  --restore-to-time 2026-11-30T02:15:00Z --vpc-security-group-ids sg-0abc --db-subnet-group-name db-private
# Cluster restore creates NO instances — add one:
aws rds create-db-instance --db-instance-identifier orders-restore-20261130-1 \
  --db-cluster-identifier orders-restore-20261130 --engine aurora-postgresql --db-instance-class db.r6g.large

aws rds restore-db-cluster-to-point-in-time --restore-type copy-on-write \
  --use-latest-restorable-time \
  --source-db-cluster-identifier orders --db-cluster-identifier orders-clone-test
```

**Gotcha:** `restore-db-cluster-to-point-in-time` returns success with a cluster that has **zero
instances** — nothing can connect until you `create-db-instance` into it. Restored resources also
get default parameter/security groups unless specified. See
[backup-restore-strategies.deep-dive.md](../../12-databases-storage/deep-dives/backup-restore-strategies.deep-dive.md).

---

## Parameter Groups and Connection Limits

| Group | Scope | Examples |
|---|---|---|
| **DB parameter group** | One instance (RDS, or Aurora instance-level) | `shared_buffers`, `work_mem`, `max_connections` |
| **DB cluster parameter group** | Whole Aurora cluster / Multi-AZ DB cluster | `rds.logical_replication`, `binlog_format`, `timezone` |

| Parameter apply type | Applies | Status |
|---|---|---|
| **Dynamic** | Immediately (or at maintenance window, as requested) | `in-sync` |
| **Static** | Only after reboot | `pending-reboot` until rebooted |

```bash
aws rds describe-db-instances --db-instance-identifier orders-w \
  --query 'DBInstances[0].DBParameterGroups'          # look for ParameterApplyStatus=pending-reboot
aws rds describe-db-parameters --db-parameter-group-name orders-pg16 --source user \
  --query 'Parameters[].{n:ParameterName,v:ParameterValue,apply:ApplyType}'
```

### max_connections defaults

| Engine | Default formula |
|---|---|
| RDS MySQL / MariaDB | `{DBInstanceClassMemory/12582880}` |
| RDS / Aurora PostgreSQL | `LEAST({DBInstanceClassMemory/9531392},5000)` |
| Aurora MySQL | Logarithmic formula on `DBInstanceClassMemory`, with per-class caps |

```text
db.r6g.large, 16 GiB nominal. DBInstanceClassMemory is somewhat below nominal (OS/RDS processes reserved).
PostgreSQL: 17,179,869,184 / 9,531,392 ≈ 1,802  -> real value slightly lower (~1,700)
10 app pods × HikariCP maximumPoolSize 50 = 500 connections -> fine
60 pods  × 50                              = 3,000            -> exceeds; add RDS Proxy / PgBouncer or shrink pools
```

**Gotcha:** raising `max_connections` far above the default does not create memory — each
PostgreSQL backend costs several MB plus `work_mem` per sort/hash. `FreeableMemory` falling and
`SwapUsage` rising after a pool-size increase is this trade-off showing.

---

## Upgrades and Blue/Green Deployments

| Change | Mechanism | Downtime |
|---|---|---|
| Minor version | Maintenance window or immediate; `AutoMinorVersionUpgrade` | Reboot (Multi-AZ: failover-length) |
| Major version | `modify-db-instance --engine-version --allow-major-version-upgrade`, or Blue/Green | Tens of minutes in place |
| Instance class | Modify; Multi-AZ applies to standby first then fails over | Failover-length |
| **Blue/Green** (since 2022-11) | Staging copy kept in sync by logical replication; switchover with guardrails | Typically under a minute of write unavailability |

```bash
aws rds create-blue-green-deployment --blue-green-deployment-name orders-pg17 \
  --source arn:aws:rds:eu-west-1:111122223333:cluster:orders \
  --target-engine-version 17.4 --target-db-cluster-parameter-group-name orders-pg17
aws rds describe-blue-green-deployments --query 'BlueGreenDeployments[].{n:BlueGreenDeploymentName,s:Status}'
aws rds switchover-blue-green-deployment --blue-green-deployment-identifier bgd-0abc \
  --switchover-timeout 300
```

- **Switchover guardrails** — checks replication lag, long-running transactions and DDL; aborts if
  they cannot be met within `--switchover-timeout`.
- **Blue/Green on PostgreSQL** — relies on logical replication: DDL, sequences, large objects and
  tables without a primary key need care (check the current limitations list per version).
- **Endpoints** — names are swapped, so applications keep their connection strings.

**Gotcha:** automatic minor version upgrades can land on an engine version with changed defaults or
planner behaviour during the window — for Aurora this is a common source of IaC drift
(`engine_version` in code vs live). Pin versions in code and disable auto-minor where you need control.

---

## Failure Modes and Debugging

| Symptom | Likely cause | Check | Fix direction |
|---|---|---|---|
| Writes rejected, instance `storage-full` | WAL held by inactive slot, binlog retention, temp files | `FreeStorageSpace`, `TransactionLogsDiskUsage`, `OldestReplicationSlotLag` | Drop slot, raise storage, enable autoscaling |
| Latency cliff after ~30 min of load (gp2) | Burst credits exhausted | `BurstBalance` | Move to gp3 |
| Replica reads stale by seconds/minutes | Async lag | `ReplicaLag` / `AuroraReplicaLag` | Read-your-writes from writer, bigger replica, parallel apply |
| `canceling statement due to conflict with recovery` | PostgreSQL replica conflict | Replica logs | `max_standby_streaming_delay`, `hot_standby_feedback` trade-off |
| App down 5+ min after 30 s Aurora failover | Stale pool / DNS cache | App logs for connection errors timeline vs `describe-events` | TTL, pool validation, topology-aware driver, RDS Proxy |
| `read-only transaction` errors after failover | Pool still connected to demoted writer | Instance role via `aurora_replica_status()` | Evict connections on this error |
| `FATAL: remaining connection slots are reserved` | `max_connections` reached | `DatabaseConnections` | Pooling / proxy, smaller pools |
| Parameter change "not working" | Static parameter, `pending-reboot` | `DBParameterGroups[].ParameterApplyStatus` | Reboot in window |
| Aurora bill jump | I/O spike (full scans, cold cache, batch) | `VolumeReadIOPs`, `VolumeWriteIOPs`, top SQL | Index, cache, consider I/O-Optimized |
| PostgreSQL warns about wraparound | Vacuum blocked by long transaction or slot | `MaximumUsedTransactionIDs` | Kill blockers, vacuum freeze; see [mvcc-and-vacuum-internals.deep-dive.md](../../24-postgresql/deep-dives/mvcc-and-vacuum-internals.deep-dive.md) |
| Unexpected reboot overnight | Maintenance / auto minor upgrade | `describe-events`, `describe-pending-maintenance-actions` | Control windows, pin versions |

```bash
aws rds describe-events --source-type db-cluster --source-identifier orders --duration 1440
aws rds describe-pending-maintenance-actions --filters Name=db-cluster-id,Values=orders
aws rds describe-db-log-files --db-instance-identifier orders-w
aws rds download-db-log-file-portion --db-instance-identifier orders-w \
  --log-file-name error/postgresql.log.2026-11-30-02 --starting-token 0 --output text | tail -100
```

```sql
-- PostgreSQL: slots holding WAL on the primary
SELECT slot_name, slot_type, active,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained
FROM pg_replication_slots ORDER BY 4 DESC;

-- Who is using connections
SELECT usename, application_name, state, count(*)
FROM pg_stat_activity GROUP BY 1,2,3 ORDER BY 4 DESC;
```

- **Performance Insights / Database Insights** — the Performance Insights console was retired in
  2026 in favour of CloudWatch Database Insights (the PI API remains); Standard mode keeps 7 days of
  history, Advanced mode adds longer retention, execution plans and on-demand analysis. See [aws-observability-cloudwatch-xray.deep-dive.md](aws-observability-cloudwatch-xray.deep-dive.md).
- **Enhanced Monitoring** — OS-level metrics (per-process CPU, memory) at 1–60 s granularity; the
  only way to see the OS view since you cannot SSH in.

**Gotcha:** CloudWatch RDS metrics are per instance; after a failover the "writer" metrics move to a
different instance identifier. Dashboards keyed on instance ID show a flat line exactly when you
need them — key writer dashboards on the cluster with `Role=WRITER` dimensions.

---

## Interview / Review Questions

1. Explain why Aurora ships only redo log records to storage and what that removes from the engine's
   write path compared with RDS on EBS.
2. Derive why Aurora uses W=4, R=3, N=6. What does "AZ+1" fault tolerance mean, and which operation
   stops first when it is exceeded?
3. If steady-state Aurora reads do not use a read quorum, how does the writer know which segment to
   read from?
4. Compare RDS Multi-AZ instance, Multi-AZ DB cluster and Aurora on RPO, failover time and readable
   standbys.
5. Aurora finished failover in 25 s but the service was down for 9 minutes. List the client-side
   causes and the settings you would change.
6. When does Aurora I/O-Optimized pay off? Walk through the break-even using CloudWatch metrics.
7. A PostgreSQL RDS primary is filling its disk with no write growth. What do you check first?
8. Why does a PITR restore of an Aurora cluster not accept connections immediately?
9. What decides which reader Aurora promotes? How do you prevent an analytics reader from becoming
   the writer?
10. Aurora Global Database: difference between switchover and failover, and how to bound RPO on
    Aurora PostgreSQL.
11. Your app writes then immediately reads from the reader endpoint and sometimes sees old data. Why,
    and what are your options?
12. What is the risk of `AutoMinorVersionUpgrade` on Aurora in an IaC-managed estate?
13. Why can't you shrink RDS storage, and what does that imply for capacity planning and migrations?
14. How does Blue/Green deployment keep the green environment in sync, and what does that mean for
    tables without primary keys?
