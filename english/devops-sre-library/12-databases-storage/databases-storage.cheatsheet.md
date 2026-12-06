# Databases & Storage — Cheatsheet

## Relational vs NoSQL

| | Relational | NoSQL |
|---|---|---|
| Schema | Fixed | Flexible |
| Consistency | Strong (ACID) default | Often tunable/eventual |
| Horizontal scale | Harder traditionally | Often designed-in |

## ACID

| Property | Guarantee |
|---|---|
| Atomicity | All-or-nothing |
| Consistency | Enforces defined integrity constraints |
| Isolation | Concurrent = as if serial |
| Durability | Survives crash after commit |

**ACID Consistency ≠ CAP Consistency** — different meanings of the same word.

## Isolation Levels

| Level | Prevents |
|---|---|
| Read Uncommitted | Nothing |
| Read Committed | Dirty reads |
| Repeatable Read | + Non-repeatable reads |
| Serializable | + Phantom reads (full serial equivalence) |

## Replication: Sync vs Async

| | Sync | Async |
|---|---|---|
| Ack timing | After replica confirms | Immediately |
| Data loss risk | None only if failover goes to a sync replica that flushed the commit | Possible |
| Latency | Higher | Lower |

## Leader-Follower vs Multi-Leader vs Leaderless

| | Leader-follower | Multi-leader | Leaderless |
|---|---|---|---|
| Writes | Single leader | Multiple, conflicts possible | Quorum-based |
| Examples | RDS, Postgres streaming | Multi-region active-active | Cassandra, Riak |

## CAP Theorem

Partition tolerance isn't optional (physical inevitability) → real trade-off is CP vs AP.

| | CP | AP |
|---|---|---|
| During partition | Reject requests, stay consistent | Serve stale data, stay available |
| Example | etcd/Raft | Cassandra, Riak (low consistency levels) |

## Sharding Strategies

| Strategy | Trade-off |
|---|---|
| Range-based | Simple, hot-spot risk on sequential keys |
| Hash-based | Even distribution, inefficient range queries |
| Directory-based | Flexible, lookup service is a new dependency |

## Index Types

| Type | Best for |
|---|---|
| B-tree | Equality + range (general default) |
| Hash | Pure equality only |
| GIN/GiST | Full-text, arrays, geometric (Postgres) |
| Covering | Avoids table lookup entirely |

## PgBouncer Pool Modes

| Mode | Behavior |
|---|---|
| Session | Connection held whole session |
| Transaction | Returned after each transaction |
| Statement | Returned after each statement |

Transaction-mode breaks session-level features (SQL `PREPARE`, advisory locks, SET); protocol-level prepared statements work on PgBouncer 1.21+ with `max_prepared_statements` > 0.

## Backup Types

| Type | Restore speed | Storage cost |
|---|---|---|
| Full | Fast | High |
| Incremental | Slow (replay chain) | Low |
| Differential | Moderate | Moderate |
| Continuous (WAL/binlog) | PITR to any moment | Ongoing |

## Storage Engines

| Engine | Structure | Trait |
|---|---|---|
| B-tree (InnoDB) | Balanced tree | General-purpose balance |
| LSM-tree (RocksDB, Cassandra) | Memtable + SSTables + compaction | Write-optimized, compaction overhead |

## Gotchas (one-liners)

- "NoSQL scales, SQL doesn't" is wrong — it's a consistency/flexibility trade-off, not a scaling ceiling.
- Higher isolation = more aborts/retries — don't default to Serializable "to be safe."
- CAP is tunable per-operation in many systems, not a fixed system-wide choice.
- Shard key must match dominant query pattern, not just look like a natural PK.
- Over-indexing hurts write-heavy tables — every index costs on every write.
- Untested backups are unverified backups — test-restore before you need to.
- LSM-tree compaction falling behind degrades READ latency even while writes stay fast.
- PostgreSQL: `CREATE INDEX` without `CONCURRENTLY` blocks writes; a table-rewriting `ALTER TABLE` blocks reads and writes.
