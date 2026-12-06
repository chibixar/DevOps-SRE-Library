# Databases & Storage

## Table of Contents
- [Relational vs NoSQL](#relational-vs-nosql)
- [ACID Properties](#acid-properties)
- [Isolation Levels](#isolation-levels)
- [Replication Models](#replication-models)
- [CAP Theorem in Practice](#cap-theorem-in-practice)
- [Sharding & Partitioning](#sharding--partitioning)
- [Indexing Fundamentals](#indexing-fundamentals)
- [Connection Pooling](#connection-pooling)
- [Backup & Restore Strategy](#backup--restore-strategy)
- [Storage Engines Overview](#storage-engines-overview)
- [Caching Layers](#caching-layers)
- [Common Production Failure Patterns](#common-production-failure-patterns)

---

## Relational vs NoSQL

> **PostgreSQL in depth:** this theme stays engine-neutral — MVCC/VACUUM, WAL and replication, PgBouncer, query planning and PostgreSQL operations have a dedicated theme: see [`24-postgresql/postgresql.md`](../24-postgresql/postgresql.md).

| | Relational (PostgreSQL, MySQL) | NoSQL (DynamoDB, MongoDB, Cassandra) |
|---|---|---|
| Schema | Fixed, enforced at write time | Flexible/schemaless (enforcement, if any, is application-side) |
| Consistency model | Strong by default (ACID transactions) | Varies — often tunable consistency, eventual by default in many designs |
| Query flexibility | Rich (joins, arbitrary ad-hoc queries via SQL) | Typically optimized for specific access patterns, joins often discouraged/unsupported |
| Horizontal scaling | Harder (traditionally vertical-first, sharding is non-trivial) | Often designed for horizontal scaling from the outset |
| Typical use case | Transactional systems, complex relationships, strong consistency requirements | High-scale, simple access-pattern workloads, flexible/evolving schemas |

**Gotcha:** "NoSQL is for scale, SQL doesn't scale" is an oversimplification that doesn't hold up under scrutiny — modern relational databases (and distributed SQL systems like CockroachDB, Google Spanner) scale horizontally quite effectively; the real distinguishing factor is the **consistency/query-flexibility trade-off** each system makes, not an inherent scaling ceiling in relational systems specifically.

---

## ACID Properties

| Property | Guarantee |
|---|---|
| Atomicity | A transaction's operations either all succeed or all fail — no partial application |
| Consistency | A transaction moves the database from one valid state to another, respecting all defined constraints |
| Isolation | Concurrent transactions behave as if executed serially (to a degree determined by isolation level — see below) |
| Durability | Once committed, a transaction's effects survive subsequent crashes (via WAL, see `01-linux-systems` for the filesystem-level durability mechanics this ultimately relies on) |

**Gotcha:** "Consistency" in ACID is a different concept from "Consistency" in CAP theorem — ACID consistency means the database enforces its own defined integrity constraints (foreign keys, unique constraints, check constraints); CAP consistency means all nodes see the same data at the same time. Conflating these two uses of the same word is an extremely common interview stumble worth explicitly guarding against.

---

## Isolation Levels

| Level | Prevents | Allows |
|---|---|---|
| Read Uncommitted | Nothing | Dirty reads, non-repeatable reads, phantom reads |
| Read Committed | Dirty reads | Non-repeatable reads, phantom reads |
| Repeatable Read | Dirty reads, non-repeatable reads | Phantom reads (though some implementations, e.g. PostgreSQL, prevent phantoms too at this level via MVCC snapshot semantics) |
| Serializable | All of the above | Nothing — fully serial-equivalent execution |

```sql
BEGIN TRANSACTION ISOLATION LEVEL SERIALIZABLE;
-- ...
COMMIT;
```

**Gotcha:** higher isolation levels reduce anomalies but increase contention/abort rates — Serializable transactions can fail with serialization errors requiring application-level retry.
- Defaulting to the strictest level "to be safe" without considering the throughput/retry-handling cost is a common over-engineering mistake.
- Most applications function correctly at Read Committed (the default in PostgreSQL and many systems) because their actual access patterns don't trigger the anomalies higher isolation levels would prevent.

---

## Replication Models

(Full CAP-theorem treatment in the dedicated deep-dive.)

| | Synchronous | Asynchronous |
|---|---|---|
| Write acknowledgment | Waits for replica confirmation before acknowledging to the client | Acknowledges immediately, replicates in the background |
| Data loss risk on primary failure | None for acknowledged commits, if failover goes to a synchronous replica that had durably flushed them (PostgreSQL `synchronous_commit = on` or `remote_apply`) | Possible (replica may be behind) |
| Write latency | Higher (waits for network round-trip to replica) | Lower |
| Typical use | Financial/critical-consistency systems, or specific synchronous replicas in a mixed setup | Read replicas for scaling, most general-purpose replication |

**Comparison — leader-follower vs multi-leader vs leaderless:**

| | Leader-follower | Multi-leader | Leaderless (quorum-based) |
|---|---|---|---|
| Write path | All writes go through a single leader | Writes accepted at multiple nodes, conflicts possible | Writes sent to multiple nodes, quorum determines success |
| Conflict handling | N/A (single write path) | Required (last-write-wins, vector clocks, application-level merge) | Required (read-repair, vector clocks) |
| Typical use | Most RDBMS replication (RDS Multi-AZ, standard Postgres streaming replication) | Multi-region active-active setups | Cassandra, Riak |

**Gotcha:** asynchronous replicas can be behind the primary — reading from one right after a write to the primary returns stale data unless reads are routed for read-your-writes (see Common Production Failure Patterns).

---

## CAP Theorem in Practice

(Full treatment with worked examples in the dedicated deep-dive.) The theorem states a distributed system can only provide two of Consistency, Availability, Partition tolerance simultaneously.
- **Partition tolerance isn't optional** — network partitions are a physical inevitability in any real distributed system.
- **The real-world trade-off** — CP (consistent, but may reject requests during a partition) vs AP (available, but may serve stale/inconsistent data during a partition).

```
CP example: a system that refuses writes to a minority partition during a network split
            (e.g. etcd/Raft-based systems — see 06-kubernetes etcd deep-dive)
AP example: a system that accepts writes on both sides of a partition and reconciles
            conflicts afterward (e.g. Cassandra or Riak at low consistency levels)
```

**Gotcha:** CAP is frequently oversimplified into "pick 2 of 3 permanently".
- **Tunable per-operation** — DynamoDB lets you choose strongly-consistent or eventually-consistent reads per request; Cassandra's quorum settings are configurable per-query — not a single fixed system-wide choice.
- **Only during a partition** — the theorem technically only describes behavior *during* an actual partition; outside of partition conditions, a well-designed system can provide both consistency and availability simultaneously, which is a frequently-missed nuance.

---

## Sharding & Partitioning

(Full consistent-hashing mechanics in `17-system-design/deep-dives/consistent-hashing-sharding`.) Sharding distributes data across multiple database instances based on a partition key, enabling horizontal write scaling beyond what a single instance can handle.

| Sharding strategy | Mechanism | Trade-off |
|---|---|---|
| Range-based | Contiguous key ranges per shard | Simple, but risks hot-spotting on sequential keys |
| Hash-based | Hash of the key determines shard | Even distribution, but range queries become inefficient (scattered across shards) |
| Directory-based | A lookup service maps keys to shards | Flexible, but the lookup service becomes a critical dependency/potential bottleneck |

**Gotcha:** choosing a shard key that doesn't align with the application's actual query patterns forces expensive cross-shard queries/joins for common operations — shard key selection should be driven by the dominant access pattern (what's the most common "give me everything related to X" query), not by what seems like a natural primary key choice in isolation.

---

## Indexing Fundamentals

| Index type | Best for |
|---|---|
| B-tree (default in most RDBMS) | Equality and range queries, the general-purpose default |
| Hash index | Pure equality lookups only, no range query support |
| GIN/GiST (PostgreSQL) | Full-text search, array containment, geometric data |
| Covering index | Includes all columns a query needs, avoiding a lookup back to the main table entirely |

```sql
EXPLAIN ANALYZE SELECT * FROM orders WHERE customer_id = 123;
CREATE INDEX idx_orders_customer ON orders(customer_id);
```

**Gotcha:** an index speeds up reads but adds overhead to every write (the index itself must be updated) — over-indexing a write-heavy table is a common performance anti-pattern.
- `EXPLAIN ANALYZE` shows actual execution time and row counts; plain `EXPLAIN` shows only the planned query path without execution statistics.
- The planner's theoretical intent is not enough — its cost estimates can be wrong (stale statistics, skewed data distribution).

---

## Connection Pooling

Database connections are expensive to establish (TCP handshake, TLS handshake if encrypted, authentication) — a connection pool maintains a set of ready, reusable connections rather than establishing a new one per request.

```
Application -> Connection Pool (e.g. PgBouncer) -> Database
```

| Pool mode (PgBouncer terminology) | Behavior |
|---|---|
| Session | Connection held for the client's entire session | 
| Transaction | Connection returned to the pool after each transaction completes — higher reuse efficiency |
| Statement | Connection returned after each individual statement — most aggressive reuse, least compatible with features needing session state |

**Gotcha:** `transaction`-mode pooling (the most common choice for high-concurrency workloads) is incompatible with session-level features some applications rely on.
- **Affected features** — SQL-level `PREPARE` (protocol-level prepared statements work with PgBouncer 1.21+ and `max_prepared_statements` > 0), session-level advisory locks, `SET` statements affecting session configuration.
- **Symptom** — they can behave unexpectedly or fail silently.
- **Cause** — the underlying physical connection can change between transactions, even within what the application believes is a single continuous session.

---

## Backup & Restore Strategy

(Full RPO/RTO mechanics in the dedicated deep-dive.)

| Backup type | Mechanism | Restore speed | Storage cost |
|---|---|---|---|
| Full | Complete data copy | Fast (single restore operation) | High (full size, every time) |
| Incremental | Changes since last backup (full or incremental) | Slower (must replay a chain of increments) | Low |
| Differential | Changes since last FULL backup only | Moderate (one full + one differential) | Moderate |
| Continuous (WAL/binlog shipping) | Continuous streaming of the write-ahead log | Enables point-in-time recovery to any moment, not just discrete backup points | Ongoing, proportional to write volume |

**Gotcha:** a backup that has never been test-restored is not a verified backup — a backup process that silently fails to capture complete/consistent data (a corrupted backup file, a backup taken mid-transaction without proper consistency guarantees) often isn't discovered until an actual restore is attempted during a real incident, which is the worst possible time to discover a backup strategy has been broken, possibly for a long time.

---

## Storage Engines Overview

| Engine | Structure | Characteristics |
|---|---|---|
| B-tree-based (InnoDB, most traditional RDBMS) | Balanced tree structure | Good general-purpose read/write balance, mature, well-understood |
| LSM-tree-based (RocksDB, Cassandra, many time-series/NoSQL DBs) | Log-structured merge tree — writes go to an in-memory structure (memtable) first, periodically flushed to immutable sorted files (SSTables) on disk, merged/compacted over time | Write-optimized (sequential writes, no in-place update cost), read path can require checking multiple SSTable levels (mitigated by bloom filters) |

**Gotcha:** LSM-tree-based systems' write optimization comes with a corresponding **compaction** cost.
- **What compaction does** — background merging of SSTable files to maintain read performance and reclaim space from overwritten/deleted data; consumes I/O and CPU continuously.
- **Failure mode** — a system falling behind on compaction (write rate exceeding compaction throughput) shows degrading read latency over time even though writes remain fast.
- **Why it matters** — a failure mode distinct from B-tree systems, worth knowing as a specific LSM-tree operational characteristic when reasoning about a system's storage engine choice.

---

## Caching Layers

(Full strategy taxonomy in `15-architecture-patterns/deep-dives/caching-strategies`.) A database-adjacent cache (Redis, Memcached) sits between the application and the database, absorbing read load for frequently-accessed, infrequently-changing data.

**Gotcha:** cache invalidation correctness (ensuring a cache entry is updated/removed exactly when the underlying data changes) is frequently harder than it first appears.

| Invalidation approach | Staleness after a change |
|---|---|
| Time-based only (TTL expiry) | Can serve stale data for up to the TTL duration |
| Explicit invalidation on write | Updated/removed when the underlying data changes |

> **Key insight:** whether TTL-bounded staleness is acceptable depends on the specific data's staleness tolerance — make that judgment explicitly per use case, not by defaulting to "add a cache" without considering the staleness implications.

---

## Common Production Failure Patterns

- **Replication lag causing stale reads**: an application reading from a replica immediately after writing to the primary (without read-your-writes routing) can see stale data — a frequent source of "I just saved this, why doesn't it show up yet" bugs.
- **Connection pool exhaustion**: an application leaking connections (not properly returning them to the pool, often from unhandled exceptions bypassing cleanup code) gradually exhausts the pool, causing new requests to queue or fail — see `01-linux-systems`/`02-networking` for the broader connection-exhaustion pattern this is a specific instance of.
- **Untested backups**: see Backup & Restore gotcha above.
- **Lock contention cascades**: a long-running transaction holding locks (even unintentionally, e.g. an ORM leaving a transaction open longer than necessary) blocks other transactions, which queue, consuming connections and threads, which can cascade into application-wide unavailability from what was originally a single slow query.
- **Schema migration locking production tables**: in PostgreSQL, adding an index without `CONCURRENTLY` blocks writes (not reads) for the whole build, and an `ALTER TABLE` that rewrites the table (volatile column default, many type changes) blocks all reads and writes; adding a column with a constant default is metadata-only since PostgreSQL 11. Either can last a long time on large tables — a frequent, avoidable self-inflicted outage during deployments that modify schema.

**Gotcha:** several of these (lock cascades, migration locks, pool exhaustion) present as application-wide unavailability while the root cause is one transaction or one DDL statement — check active locks and long-running transactions before scaling the application.
