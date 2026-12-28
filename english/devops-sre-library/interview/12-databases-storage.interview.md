# Interview: Databases & Storage

Tap a question to reveal the answer. Say your answer out loud first.

Source: [`databases-storage.md`](../12-databases-storage/databases-storage.md)

---

## Warm-up

> [!question]- 1. What is the real difference between relational and NoSQL databases?
> The difference is mainly the trade-off each makes between query flexibility, consistency guarantees and how data is distributed, not "one scales and the other doesn't".
>
> - **Relational** (PostgreSQL, MySQL): enforced schema, joins, ad-hoc SQL, ACID transactions. Sharding is traditionally something you bolt on.
> - **NoSQL** (DynamoDB, MongoDB, Cassandra): flexible schema, modelled around known access patterns, horizontal partitioning built in, consistency often tunable.
>
> "SQL doesn't scale" is an oversimplification: CockroachDB and Spanner are relational and scale horizontally. Also, "schemaless" does not mean there is no schema. It moves into the application, which now has to handle every historical shape of a record.
>
> I'd choose by asking: what are the access patterns, do I need multi-row transactions, and what write volume do I expect? For most new transactional services a relational database is the safe default.
>
> **Follow-up:** *When would NoSQL be the better choice?* — Very high scale with simple, predictable key-based access, such as session storage, event ingestion or a shopping cart.

> [!question]- 2. Explain the ACID properties.
> ACID describes what a transaction guarantees.
>
> - **Atomicity**: all operations apply or none do.
> - **Consistency**: a transaction takes the database from one valid state to another, respecting declared constraints such as foreign keys, unique and check constraints.
> - **Isolation**: concurrent transactions don't interfere, to the degree set by the isolation level.
> - **Durability**: once committed, data survives a crash.
>
> Durability is usually implemented with a write-ahead log: the log record is flushed to disk before the commit is acknowledged, and data pages are written later. Crash recovery replays the log.
>
> Production gotcha: durability is only as good as the settings and the storage underneath. Turning off `fsync`, relaxing `synchronous_commit`, or using a disk that lies about flushes weakens it. Also, durability on one node is not protection against losing that node.
>
> **Follow-up:** *Is ACID consistency the same as CAP consistency?* — No. ACID means integrity constraints hold; CAP means linearizability across replicas.

> [!question]- 3. What types of database index do you know, and when do you use each?
> The default is the B-tree; the others are for specific query shapes.
>
> | Index | Best for |
> |---|---|
> | B-tree | Equality, ranges, sorting, prefix matches |
> | Hash | Equality only, no ranges or ordering |
> | GIN | Full-text search, arrays, JSONB containment (PostgreSQL) |
> | GiST | Geometric data, range overlap, nearest neighbour |
> | Covering | Any index holding all columns the query needs |
>
> "Covering" is a property rather than a structure. It allows an index-only scan that avoids visiting the table. In PostgreSQL you can use `INCLUDE`:
>
> ```sql
> CREATE INDEX idx_orders_cust ON orders (customer_id) INCLUDE (status, total);
> ```
>
> Gotcha: in PostgreSQL an index-only scan still has to visit the heap for pages not marked all-visible, so a badly vacuumed table loses the benefit.
>
> **Follow-up:** *Does column order matter in a composite index?* — Yes. An index on `(a, b)` serves filters on `a` or `a, b` well, but usually not on `b` alone. Put equality columns before range columns.

> [!question]- 4. Why not index every column?
> Because every index makes writes more expensive. Each insert, delete and many updates must maintain every affected index.
>
> The costs:
>
> - More I/O and write-ahead log per write.
> - More disk space and more pressure on the buffer cache.
> - Slower vacuum, backups and restores.
> - In PostgreSQL, an update touching any indexed column can't be a cheap HOT update.
>
> So I index for real query patterns, verify with execution plans, and remove unused indexes:
>
> ```sql
> SELECT relname, indexrelname, idx_scan
> FROM pg_stat_user_indexes
> WHERE idx_scan = 0;
> ```
>
> Gotchas before dropping: statistics are per node, so an index unused on the primary may be heavily used on a replica; the counters may have been reset recently; a monthly report may be the only user; and unique indexes enforce constraints even with zero scans.
>
> **Follow-up:** *How do you create an index on a busy table?* — `CREATE INDEX CONCURRENTLY` in PostgreSQL, so writes aren't blocked.

> [!question]- 5. What is connection pooling and why do you need it?
> A pool keeps a set of already-open connections and reuses them, so requests don't pay the setup cost each time.
>
> Opening a connection involves:
>
> 1. TCP handshake.
> 2. TLS handshake, including asymmetric crypto.
> 3. Database authentication, for example SCRAM challenge-response.
> 4. Backend setup: PostgreSQL forks a whole process per connection; MySQL creates a thread.
>
> Pooling also acts as a concurrency limiter. A database has finite CPU and disk, and a few hundred active queries usually perform worse than a few dozen with the rest waiting in a queue.
>
> Gotcha: a bigger pool is not automatically better. Size it from what the database can execute concurrently, not from how many requests the application receives.
>
> **Follow-up:** *Client-side pool or external pooler?* — A client-side pool saves setup cost inside one instance. An external pooler such as PgBouncer or ProxySQL bounds the total number of backend connections across all instances.

> [!question]- 6. Compare full, incremental, differential and continuous backups.
> They differ in what is copied, which drives restore time and storage cost.
>
> | Type | Copies | Restore | Storage |
> |---|---|---|---|
> | Full | Everything | One step, simple | High |
> | Incremental | Changes since the last backup of any kind | Full plus the whole chain | Low |
> | Differential | Changes since the last full | Full plus one differential | Grows until the next full |
> | Continuous (WAL/binlog) | Every change as a log stream | Base backup plus replay | Proportional to write volume |
>
> A common setup is a weekly full, daily incrementals or differentials, and continuous log archiving for point-in-time recovery.
>
> Gotcha: an incremental chain is only as strong as its weakest link. One corrupt or missing piece makes everything after it unusable.
>
> **Follow-up:** *Is a replica a backup?* — No. Replication copies a `DROP TABLE` or bad `UPDATE` to the replica almost immediately. It protects against node failure, not against mistakes or corruption by the application.

> [!question]- 7. What is the difference between synchronous and asynchronous replication?
> Synchronous replication waits for a replica to confirm before the commit is acknowledged to the client. Asynchronous acknowledges first and ships changes afterwards.
>
> | | Synchronous | Asynchronous |
> |---|---|---|
> | Commit latency | Adds a network round trip | Local only |
> | Data lost on primary failure | None for acknowledged commits, if you fail over to a synchronous replica | Whatever hadn't been shipped |
> | Replica failure | Can stall writes | Primary unaffected |
>
> The nuance is what "confirmed" means. In PostgreSQL, `synchronous_commit` can wait for the replica to have written to the OS (`remote_write`), flushed to disk (`on`) or applied it (`remote_apply`). `remote_write` survives a PostgreSQL crash on the replica, but not an operating-system crash there. Only `remote_apply` guarantees a read on that replica sees the commit. MySQL semi-synchronous replication can silently fall back to asynchronous after a timeout.
>
> Production setups often use a quorum, so one slow replica doesn't block everything:
>
> ```ini
> synchronous_standby_names = 'ANY 1 (replica_a, replica_b)'
> ```
>
> **Follow-up:** *Why not replicate synchronously across regions?* — Every commit would pay the inter-region round trip.

## Core

> [!question]- 8. Explain the standard isolation levels and the anomalies each prevents.
> Higher levels prevent more concurrency anomalies.
>
> | Level | Dirty read | Non-repeatable read | Phantom |
> |---|---|---|---|
> | Read Uncommitted | Possible | Possible | Possible |
> | Read Committed | Prevented | Possible | Possible |
> | Repeatable Read | Prevented | Prevented | Possible per the standard |
> | Serializable | Prevented | Prevented | Prevented |
>
> - **Dirty read**: seeing uncommitted data.
> - **Non-repeatable read**: re-reading a row gives a different value.
> - **Phantom**: re-running a range query returns a different set of rows.
>
> Implementations differ. PostgreSQL treats Read Uncommitted as Read Committed, and its Repeatable Read is snapshot isolation, which blocks phantom reads but still allows **write skew**. MySQL InnoDB defaults to Repeatable Read; PostgreSQL defaults to Read Committed.
>
> ```sql
> BEGIN ISOLATION LEVEL SERIALIZABLE;
> -- work
> COMMIT;
> ```
>
> **Follow-up:** *What is write skew?* — Two transactions read the same condition, update different rows, and together break an invariant, such as both on-call doctors going off shift.

> [!question]- 9. Why not run everything at Serializable?
> Because it costs throughput and pushes retry logic into the application.
>
> Under Serializable, the database may abort a transaction with a serialization error (SQLSTATE `40001` in PostgreSQL) when it can't prove the concurrent execution is equivalent to some serial order. The application must retry the **whole** transaction, including its reads and decisions. Without that, users see random errors under load. Lock-based implementations show it as more blocking and deadlocks instead.
>
> Most applications run fine at Read Committed, but not automatically. A read-modify-write can lose updates. Targeted fixes are often cheaper than raising the global level:
>
> ```sql
> UPDATE accounts SET balance = balance - 50 WHERE id = 1 AND balance >= 50;
> -- or lock first
> SELECT balance FROM accounts WHERE id = 1 FOR UPDATE;
> ```
>
> Other options are an optimistic version column or a unique or exclusion constraint.
>
> Use Serializable where an invariant spans multiple rows and is hard to protect otherwise.
>
> **Follow-up:** *What must be true for safe retries?* — External side effects, such as sending email or calling a payment API, must be outside the retried block or idempotent.

> [!question]- 10. Compare leader-follower, multi-leader and leaderless replication.
> The difference is who accepts writes, which determines whether you must resolve conflicts.
>
> | | Leader-follower | Multi-leader | Leaderless |
> |---|---|---|---|
> | Writes | One leader | Several nodes | Sent to several replicas, quorum decides |
> | Conflicts | None from concurrent leaders | Yes | Yes |
> | Resolution | Not needed | LWW, vector clocks, app merge, CRDTs | Read repair, anti-entropy, timestamps or version vectors |
> | Examples | PostgreSQL streaming, MySQL, RDS Multi-AZ | Multi-region active-active | Cassandra, Riak, the original Dynamo design |
>
> A subtlety: Amazon **DynamoDB** is not leaderless despite the name's link to the Dynamo paper. Each partition has a leader replica and uses Multi-Paxos. Its global tables in the default eventually consistent mode (MREC) behave as multi-leader across regions with last-writer-wins; there is also a strongly consistent mode (MRSC).
>
> Leader-follower is simplest, but failover is the hard part: detecting failure, promoting the right replica and fencing the old leader to avoid split brain. Multi-leader gives local write latency in each region at the price of conflicts.
>
> **Follow-up:** *What is split brain?* — Two nodes both believe they are leader and accept divergent writes. Prevent it with quorum-based election and fencing.

> [!question]- 11. State the CAP theorem correctly.
> When a network partition happens, a distributed system must choose between consistency and availability.
>
> - **Consistency** means linearizability: the system behaves as if there is a single copy of the data.
> - **Availability** means every request to a non-failed node gets a non-error response.
> - **Partition tolerance** means the system keeps operating when messages between nodes are lost or delayed.
>
> "Pick two of three" is misleading. Partitions are not optional in any system spanning a network, so the real choice is CP or AP, and only while the partition lasts. Without one, you can have both.
>
> It's also not one global setting: many systems let you choose per operation, for example Cassandra consistency levels or DynamoDB strongly versus eventually consistent reads.
>
> Gotcha: CAP's definitions are very strict. Many real databases are neither linearizable nor CAP-available under their default settings, so I treat the label as a starting point and read what the system actually guarantees.
>
> **Follow-up:** *Give a CP example.* — etcd: the minority side of a partition refuses writes and linearizable reads.

> [!question]- 12. What is PACELC and why is it useful?
> PACELC says: if there is a **P**artition, choose **A**vailability or **C**onsistency; **E**lse, choose **L**atency or **C**onsistency.
>
> CAP only covers the failure case. Systems spend most of their life healthy, and there the daily trade-off is latency against consistency.
>
> - Synchronous or quorum replication: every write waits for at least one network round trip, and you get stronger consistency.
> - Asynchronous replication: lower latency, but replicas can be stale even when nothing is wrong.
>
> Examples, with default-style configurations: Cassandra at low consistency levels is PA/EL. etcd or Spanner are PC/EC.
>
> This helps in design reviews. "Should the other region be synchronous?" is really "are we willing to add that round trip, say 80 ms, to every commit to lose no data?"
>
> The label depends on configuration, so the same database can sit in different quadrants for different queries.
>
> **Follow-up:** *Which matters more day to day?* — Usually the "else" half, because partitions are rare while latency is paid on every request.

> [!question]- 13. Compare range-based, hash-based and directory-based sharding.
> They differ in how a key maps to a shard.
>
> | Strategy | Good | Bad |
> |---|---|---|
> | Range | Efficient range scans, easy to reason about | Hot shard with sequential or time-based keys |
> | Hash | Even spread of keys and writes | Range queries fan out to every shard |
> | Directory | Arbitrary placement, move individual tenants | Lookup service is a critical dependency |
>
> The core tension: the property that spreads adjacent keys apart is exactly what makes range scans expensive. One scheme on one key can't give you both.
>
> A common compromise is a compound key: hash on `customer_id` to choose the shard, then order by `created_at` within it. "All recent orders for this customer" stays on one shard.
>
> Gotcha: hashing spreads keys, not load. One enormous customer still creates a hot shard.
>
> **Follow-up:** *Sharding versus partitioning?* — Partitioning splits a table into pieces, often inside one instance, helping pruning and retention. Sharding spreads data across instances to add write and storage capacity.

> [!question]- 14. How do you choose a shard key?
> Start from the dominant access pattern, not from what looks like the natural primary key.
>
> I check:
>
> 1. **Query locality**: what is the most common "give me everything about X" query? It should hit one shard.
> 2. **Cardinality**: enough distinct values to spread across many shards.
> 3. **Distribution**: no single value holding a big share of data or traffic.
> 4. **Write pattern**: avoid monotonically increasing values with range sharding.
> 5. **Transaction boundary**: rows that must change atomically should share a shard.
> 6. **Stability**: the value shouldn't change, or the row has to move.
>
> For a multi-tenant SaaS, `tenant_id` is often right. For a marketplace it's harder: sharding orders by buyer makes seller queries fan out. You then maintain a second view keyed by seller, usually updated asynchronously.
>
> Changing the key later means rewriting placement for all data, so validate it against real query logs first. Also consider whether you need to shard at all: better indexes, a bigger instance, read replicas, caching or partitioning are much cheaper.
>
> **Follow-up:** *What about cross-shard uniqueness?* — A unique constraint only holds per shard unless it includes the shard key; otherwise you need a separate lookup structure.

> [!question]- 15. Why does resharding hurt, and how does consistent hashing help?
> Because data has to move physically while the system stays live, and the mapping scheme decides how much.
>
> - **Naive modulo** (`hash(key) % N`): changing N remaps almost every key. Going from 10 to 11 shards moves about 91%.
> - **Consistent hashing** or fixed hash buckets: adding a node moves only about 1/N of the data.
> - **Range**: splitting a shard moves about half of that one shard.
> - **Directory**: you can move one key or tenant at a time.
>
> The mechanics are the risky part: bulk copy under a rate limit, keep the copy up to date (change data capture or dual write), verify counts and checksums, then cut over with a brief write pause or routing switch, and keep a rollback path.
>
> Gotcha: the copy adds I/O load to a shard that is often already overloaded, so reshard before you reach the limit. Naive application-level dual writes can diverge if one write fails; log-based replication is safer.
>
> **Follow-up:** *What are virtual shards?* — Create many more logical shards than physical nodes, then move whole logical shards without rehashing keys.

> [!question]- 16. What are PgBouncer's pool modes?
> They define when a server connection goes back to the pool.
>
> | Mode | Returned | Trade-off |
> |---|---|---|
> | Session | When the client disconnects | Fully compatible, little multiplexing |
> | Transaction | After each transaction | High reuse, loses session state |
> | Statement | After each statement | Most aggressive, multi-statement transactions not allowed |
>
> Transaction mode is the usual choice for web workloads, because clients are idle between transactions most of the time, so thousands of client connections can share tens of server connections.
>
> ```ini
> [pgbouncer]
> pool_mode = transaction
> default_pool_size = 20
> max_client_conn = 2000
> ```
>
> Note that `default_pool_size` applies per user and database pair, so the total server connections can be far higher than 20. Cap it with `max_db_connections`, and count every PgBouncer replica.
>
> **Follow-up:** *What do you monitor?* — `SHOW POOLS`: waiting clients (`cl_waiting`) and `maxwait` show the pool is saturated.

> [!question]- 17. What breaks under transaction-mode pooling?
> Anything that relies on state living on one server connection across transactions.
>
> - Session `SET` commands, such as `statement_timeout` or (before PostgreSQL 18) `search_path`.
> - Session advisory locks (`pg_advisory_lock`).
> - `LISTEN`.
> - Temporary tables kept across transactions, and `WITH HOLD` cursors.
> - SQL-level `PREPARE`, and protocol-level prepared statements on older PgBouncer.
>
> The last one is version-dependent: PgBouncer 1.21 and later can track protocol-level named prepared statements in transaction mode when `max_prepared_statements` is non-zero.
>
> The nasty part is that failures can be silent. A `SET` applies to whatever connection ran it; your next transaction runs without it, and another client may inherit it.
>
> Fixes:
>
> ```sql
> BEGIN;
> SET LOCAL statement_timeout = '5s';
> SELECT pg_advisory_xact_lock(42);
> COMMIT;
> ```
>
> Or set defaults on the role (`ALTER ROLE app SET ...`), or give the few workloads that need sessions a separate session-mode pool.
>
> **Follow-up:** *Where do migrations connect?* — Usually directly or through a session-mode pool, because migration tools often take session advisory locks.

> [!question]- 18. What is point-in-time recovery and how does it work?
> PITR restores a database to any chosen moment by restoring a base backup and replaying the archived transaction log up to a target.
>
> You need a physical base backup plus an unbroken WAL (PostgreSQL) or binlog (MySQL) archive from that backup onwards.
>
> PostgreSQL 12 and later: put the settings in `postgresql.conf` and create an empty `recovery.signal` file (the old `recovery.conf` is gone).
>
> ```ini
> restore_command = 'cp /archive/%f %p'
> recovery_target_time = '2026-10-31 14:35:00+00'
> recovery_target_action = 'pause'
> ```
>
> I use `pause` so I can inspect the data, then promote. Always state the time zone.
>
> Why it matters: the most common data-loss cause is human or application error. PITR lets you stop just before the bad `DELETE`.
>
> Gotcha: a single missing WAL segment stops replay at that point, so monitor archiving (`pg_stat_archiver`). And restore to a new instance, never over the damaged one.
>
> **Follow-up:** *Does PITR work with `pg_dump`?* — No. A logical dump is one snapshot; you can't replay WAL on top of it.

> [!question]- 19. Define RPO and RTO and explain how they shape a backup design.
> **RPO** is how much data you can afford to lose, measured in time. **RTO** is how long you can take to restore service. The business sets both.
>
> Take RPO 5 minutes and RTO 30 minutes:
>
> - RPO rules out "nightly full backup". You need continuous log archiving or replication. In PostgreSQL, a quiet system may not fill a WAL segment for a long time, so set `archive_timeout` or stream WAL.
> - RTO rules out slow restores. A multi-terabyte restore from object storage plus replay may take hours, so you need a warm standby or storage snapshots.
>
> They are independent: continuous replication gives near-zero RPO, but if failover is manual and untested, RTO can still be awful.
>
> RTO includes detection, decision, restore, replay, validation and repointing applications, not just copying files. And a scenario matters: a standby covers node loss, but logical corruption replicates to it, so that case has a different, usually much longer, RTO.
>
> **Follow-up:** *How do you prove them?* — Timed restore drills on production-sized data.

> [!question]- 20. How do you know your backups work?
> Only by restoring them. A green backup job proves a file was written, not that it can be used.
>
> Failures that appear only at restore time:
>
> - Corrupt or truncated files.
> - Version or tool incompatibility.
> - Missing credentials, configuration or encryption keys.
> - Not enough disk on the target.
> - Gaps in the WAL archive.
>
> I automate a scheduled job that:
>
> 1. Fetches the latest backup and logs.
> 2. Restores into an isolated, temporary instance.
> 3. Validates: the server starts, row counts are in range, recent timestamps exist, application smoke queries pass.
> 4. Records the duration, which is the measured RTO.
> 5. Destroys the instance and alerts on failure.
>
> Also alert if the drill hasn't succeeded recently, so a silently disabled job is noticed. Treat the restored copy as production data for access control.
>
> Tool checks like `pg_verifybackup` are useful but don't replace a real restore.
>
> **Follow-up:** *How do you protect backups from ransomware or a compromised account?* — Immutable or object-locked copies in a separate account with separate credentials.

> [!question]- 21. Compare B-tree and LSM-tree storage engines.
> B-trees update pages in place; LSM-trees buffer writes and write immutable sorted files.
>
> **B-tree** (InnoDB, PostgreSQL indexes): a balanced tree of pages. Reads are predictable. Writes are random I/O, plus write-ahead logging and page splits.
>
> **LSM** (RocksDB, Cassandra): writes go to a commit log and an in-memory memtable, which is flushed to immutable SSTables. Background **compaction** merges them and removes overwritten and deleted data. Reads may check several levels; bloom filters skip files that can't contain the key.
>
> The trade-off is usually described as three amplifications: write, read and space. LSM tends to win on write throughput and compression, B-tree on predictable reads. Compaction strategy moves you around that triangle: leveled favours reads and space, size-tiered favours writes.
>
> Gotcha: in LSM, a delete writes a **tombstone**. Workloads that delete heavily, like queues in Cassandra, can make reads scan large numbers of tombstones.
>
> **Follow-up:** *Do LSM engines rewrite data?* — Yes, compaction rewrites it many times, so write amplification still matters for SSD wear.

> [!question]- 22. What is hard about caching in front of a database?
> Invalidation: keeping the cache correct when the underlying data changes.
>
> - **TTL only**: simple, stale for up to the TTL.
> - **Explicit invalidation on write**: fresher, but you must cover every write path, including batch jobs and manual SQL.
>
> The common pattern is cache-aside: read cache, on miss read the database and populate; on write, update the database, then delete the key.
>
> Even that has a race: a reader misses and loads the old value, a writer updates and deletes the key, then the reader stores the old value. Keep a TTL as a safety net, or use versioned values or log-based invalidation.
>
> Other production problems:
>
> - **Stampede**: a hot key expires and many requests hit the database. Use request coalescing and TTL jitter.
> - **Cold cache**: a cache restart sends full load to a database sized for the hit rate.
>
> Decide the acceptable staleness per data type. A product description can be minutes old; a permission check or balance usually can't.
>
> **Follow-up:** *Why delete instead of update the key?* — Concurrent writers can apply cache updates out of order.

> [!question]- 23. Your service reads from replicas. How do you give users read-your-writes consistency?
> Route reads that must reflect a user's own write to somewhere that is guaranteed to have it.
>
> Options, from simplest:
>
> 1. Read from the primary for critical flows.
> 2. After a write, pin that user's reads to the primary for a short window. Simple, but assumes lag stays under the window.
> 3. Track the log position: capture the primary's LSN after commit and use a replica only once it has replayed past it.
> 4. Use `synchronous_commit = remote_apply` for the relevant transactions, paying latency.
>
> ```sql
> -- on primary after commit
> SELECT pg_current_wal_lsn();
> -- on replica
> SELECT pg_last_wal_replay_lsn() >= '0/3000148'::pg_lsn;
> ```
>
> The typical symptom without this is "I saved it, but it's not there", which then disappears on refresh.
>
> Gotcha: pinning everything to the primary after any write can quietly remove the whole benefit of replicas.
>
> **Follow-up:** *What are monotonic reads?* — A user never sees data go backwards in time, which can happen when consecutive reads hit replicas with different lag. Sticky replica selection helps.

> [!question]- 24. What production risks come with schema migrations?
> A migration that takes a strong lock, or waits for one, can stop an application.
>
> PostgreSQL specifics:
>
> - Plain `CREATE INDEX` blocks **writes** for the whole build, but not reads.
> - Many `ALTER TABLE` forms take `ACCESS EXCLUSIVE`, blocking reads and writes.
> - Since PostgreSQL 11, adding a column with a constant default is metadata-only. A volatile default or many type changes still rewrite the table.
> - Even a fast DDL can wait behind a long transaction, and every later query queues behind the waiting DDL.
>
> Safe habits:
>
> ```sql
> SET lock_timeout = '3s';
> ALTER TABLE orders ADD COLUMN note text;
> CREATE INDEX CONCURRENTLY idx_orders_note ON orders (note);
> ```
>
> `CONCURRENTLY` can't run inside a transaction block, and if it fails it leaves an invalid index to drop.
>
> Use expand and contract: add nullable column, deploy code writing both, backfill in small batches, switch reads, then remove the old one.
>
> **Follow-up:** *How do you add a foreign key safely?* — Add it `NOT VALID`, then `VALIDATE CONSTRAINT` separately, which takes a weaker lock.

## Deep

> [!question]- 25. What are sequential scans, index scans and bitmap heap scans, and why might the planner ignore your index?
> They are three ways to fetch rows, and the planner picks the one it estimates is cheapest.
>
> - **Seq Scan**: reads the whole table. Best when a large share of rows match, or the table is small.
> - **Index Scan**: walks the index, fetches each matching row from the table. Best for very selective filters.
> - **Bitmap Heap Scan**: collects matching locations first, then reads table pages in physical order. Best for the middle ground, and can combine indexes with AND/OR.
>
> So ignoring an index is often correct: many random fetches cost more than one sequential read.
>
> When it really should use it, I check:
>
> - Stale statistics.
> - A function or cast on the column (`WHERE lower(email) = ...` needs an expression index).
> - Wrong column order in a composite index.
> - Leading wildcard `LIKE '%x'`.
> - `random_page_cost` still at the spinning-disk-oriented default of 4 on SSD.
>
> **Follow-up:** *Would you force the index?* — Only to test, for example `SET enable_seqscan = off` in a session, to compare real costs. Not as a fix.

> [!question]- 26. Explain nested loop, hash and merge joins.
> They are the three physical join algorithms.
>
> | Join | How | Good when |
> |---|---|---|
> | Nested loop | For each outer row, look up matches in the inner side | Small outer side, indexed inner side |
> | Hash | Build a hash table on the smaller input, probe with the larger | Large unsorted inputs, equality joins |
> | Merge | Walk two sorted inputs together | Inputs already sorted on the join key |
>
> Nested loop cost is outer rows times inner lookup cost, so it collapses if the outer side is much larger than expected. It's also excellent for returning the first rows quickly.
>
> Hash join is roughly linear, but needs memory. If the hash table exceeds its budget (`work_mem` times `hash_mem_multiplier` in newer PostgreSQL), it spills to disk in batches.
>
> Merge join is cheap if an index provides the order; otherwise it pays for sorting first.
>
> The choice rests on estimated row counts, so bad estimates produce bad join choices.
>
> **Follow-up:** *Why not just raise `work_mem` globally?* — It's allocated per sort or hash node, per query, per connection, so it can exhaust memory. Set it per role or transaction.

> [!question]- 27. How do you read `EXPLAIN ANALYZE` output?
> Compare what the planner expected with what happened.
>
> ```sql
> EXPLAIN (ANALYZE, BUFFERS)
> SELECT * FROM orders WHERE customer_id = 48213 AND status = 'shipped';
> ```
>
> `EXPLAIN` alone shows the estimated plan. `ANALYZE` **executes the query** and adds actual time, rows and loops.
>
> What I look for:
>
> 1. **Estimated versus actual rows.** 12 estimated against 48,000 actual is a statistics problem, and every decision above that node is suspect.
> 2. **Loops.** Actual time and rows are per-loop averages; multiply by `loops`.
> 3. The node where time is really spent (parent times include children).
> 4. `Rows Removed by Filter`: reading much to return little suggests a missing or poor index.
> 5. Buffers: many reads mean I/O; temp blocks mean spills.
>
> Gotcha: running it on an `UPDATE` or `DELETE` really changes data. Wrap it:
>
> ```sql
> BEGIN;
> EXPLAIN ANALYZE DELETE FROM orders WHERE created_at < '2020-01-01';
> ROLLBACK;
> ```
>
> It still takes locks and generates load.
>
> **Follow-up:** *Where do you find which queries to explain?* — `pg_stat_statements`, the slow query log or `auto_explain`.

> [!question]- 28. Why are planner estimates wrong, and how do you fix correlated columns?
> Estimates come from sampled statistics and simplifying assumptions, and both can be off.
>
> Common causes:
>
> - **Stale statistics** after bulk loads or changing distributions.
> - **Skew** the sample doesn't capture.
> - **Correlated columns**: the planner assumes independence and multiplies selectivities.
>
> Example: `city = 'New York' AND zip_code = '10001'`. The zip already implies the city, so multiplying them badly underestimates the row count.
>
> Running `ANALYZE` more often doesn't help correlation. You need extended statistics:
>
> ```sql
> CREATE STATISTICS city_zip_stats (dependencies, mcv)
>   ON city, zip_code FROM addresses;
> ANALYZE addresses;
> ```
>
> `CREATE STATISTICS` exists from PostgreSQL 10; the `mcv` kind from 12. It covers columns of one table, not correlations across joins.
>
> For skew, raise the column's statistics target with `ALTER TABLE ... ALTER COLUMN ... SET STATISTICS 1000` and re-analyze.
>
> **Follow-up:** *Doesn't autovacuum analyze automatically?* — Yes, after roughly 10% of a table changes by default. On huge tables that's millions of rows, so lower the scale factor per table, and analyze explicitly after bulk loads.

> [!question]- 29. Walk me through two-phase commit.
> 2PC makes several independent participants either all commit or all abort, using a coordinator.
>
> **Phase 1, prepare:** the coordinator asks each participant to prepare. Each does the work, holds its locks, durably records that it can commit, and votes yes or no.
>
> **Phase 2, commit or abort:** if all vote yes, the coordinator durably records "commit" and tells everyone. If anyone votes no or times out during voting, it tells everyone to abort.
>
> The key idea: a yes vote is a promise. The participant can no longer abort on its own and must be able to commit even after a crash and restart.
>
> In PostgreSQL:
>
> ```sql
> PREPARE TRANSACTION 'order-88234';
> COMMIT PREPARED 'order-88234';   -- or ROLLBACK PREPARED
> ```
>
> It's disabled by default (`max_prepared_transactions = 0`) and intended for an external transaction manager.
>
> Note that it gives atomic outcome, not simultaneous visibility: participants commit at slightly different times, so an outside reader can briefly see one updated and not another.
>
> **Follow-up:** *What standard implements it?* — XA.

> [!question]- 30. Why is 2PC called a blocking protocol?
> Because a participant that voted yes cannot decide alone if the coordinator disappears.
>
> After voting yes it is "in doubt":
>
> - Committing is unsafe: another participant may have voted no.
> - Aborting is unsafe: the coordinator may have decided to commit and already told others.
>
> So it keeps its locks until it learns the decision. Participants can sometimes ask each other, but if all of them are in doubt, only the coordinator, or a human, can resolve it.
>
> The impact spreads: transactions needing those rows wait, connections pile up, and in PostgreSQL the prepared transaction also holds back vacuum. It survives a server restart.
>
> Mitigations: the coordinator must persist its decision before sending it and recover automatically; replicate the coordinator with consensus; alert on old prepared transactions. Spanner runs 2PC over Paxos-replicated groups, so a single node failure doesn't leave the protocol stuck.
>
> A participant timeout with automatic abort after voting yes is **not** safe; XA calls such unilateral decisions "heuristic" and they can break atomicity.
>
> **Follow-up:** *Does three-phase commit solve it?* — Only under timing assumptions that real networks don't guarantee, so it's rarely used.

> [!question]- 31. 2PC or Saga for an operation spanning several services?
> For microservices I'd usually choose a Saga; 2PC where all participants are tightly controlled and need atomicity.
>
> A Saga is a sequence of local transactions, each committed immediately. If a later step fails, **compensating transactions** undo the earlier ones semantically.
>
> | | 2PC | Saga |
> |---|---|---|
> | Atomic | Yes | Eventually, by compensation |
> | Locks across services | Held until decision | None |
> | Intermediate state visible | Essentially locked | Yes |
> | Failure risk | Blocking | Bugs in compensation |
>
> Why not 2PC across services: it couples availability to every participant and the coordinator, holds locks across network calls, and many stores or APIs don't support XA at all.
>
> Saga costs: no isolation, so design states like `PENDING`; steps and compensations must be idempotent and retried; some actions can't be undone, so put them last. Compensation for a sent email is another email.
>
> **Follow-up:** *How do you publish the next step reliably?* — Transactional outbox: write the state change and the event in one local transaction, then relay the event.

> [!question]- 32. Explain quorum reads and writes. Does W + R > N guarantee strong consistency?
> With N replicas, a write waits for W acknowledgements and a read for R responses. If `W + R > N`, every read set overlaps every write set.
>
> With N=3:
>
> | Setting | Overlap | Replicas you can lose |
> |---|---|---|
> | W=2, R=2 | Yes | 1 |
> | W=1, R=1 | No | 2, but reads can be stale |
> | W=3, R=1 | Yes | 0 for writes |
>
> Overlap alone does **not** guarantee linearizability:
>
> - Sloppy quorums with hinted handoff may store writes on nodes outside the replica set.
> - Concurrent writes resolved by timestamps can lose data with clock skew.
> - A write that fails to reach W isn't rolled back; some later reads may see it and others not.
> - A read during an in-progress write can see new and then old.
>
> In Cassandra, `QUORUM` for both reads and writes gives strong practical behaviour; use `LOCAL_QUORUM` to avoid cross-region latency, and lightweight transactions for compare-and-set.
>
> ```sql
> CONSISTENCY QUORUM;  -- cqlsh command; drivers set it per statement
> ```
>
> **Follow-up:** *What converges replicas?* — Read repair, hinted handoff and anti-entropy repair.

> [!question]- 33. A 5-node Raft cluster splits 3/2. What happens? How would an AP system differ?
> In Raft, only the majority side makes progress.
>
> **CP behaviour:** the three-node side elects or keeps a leader and commits writes, because 3 of 5 is a quorum. The two-node side can't commit anything. If the old leader is there, it stops serving once it can't reach a quorum (etcd's CheckQuorum). Linearizable reads fail; etcd can still serve explicitly serializable, possibly stale, reads. Clients stuck on that side see an outage. After healing, the minority catches up from the leader, discarding uncommitted entries.
>
> **AP behaviour** (leaderless, low consistency level): both sides accept writes. The same key can get different values, and on healing the system must reconcile them.
>
> Why odd sizes: 5 nodes tolerate 2 failures, and so do 6, since quorum becomes 4. An even split of 6 into 3/3 leaves no side with quorum.
>
> Gotcha: 2 nodes plus 2 nodes in two data centres can't survive losing either site. You need a third location.
>
> **Follow-up:** *Can a stale leader accept a write?* — It may receive it but can't commit it without a majority.

> [!question]- 34. How are write conflicts resolved in multi-leader or leaderless systems?
> Three main approaches, differing in whether data can be lost.
>
> 1. **Last-write-wins**: highest timestamp wins. Simple, but silently discards a concurrent write, and clock skew can make the "older" write win.
> 2. **Vector clocks or version vectors**: track causality, so the system can tell "B happened after A" from "A and B are concurrent". Concurrent versions are returned to the application.
> 3. **CRDTs**: data types whose merge is deterministic regardless of order, such as counters and sets.
>
> "Eventual consistency" only promises replicas converge once writes stop. It doesn't say which value survives or how long it takes.
>
> The best strategy is often avoiding conflicts: give each user or record a home region that takes its writes, or make data append-only with unique ids.
>
> Gotcha: LWW is fine for a "last seen" field and dangerous for a balance or inventory count. Those need a single writer or consensus.
>
> **Follow-up:** *How does a CRDT counter work?* — Each replica increments its own slot; merge takes the maximum per slot and the value is the sum.

> [!question]- 35. Why are time-series databases built differently from OLTP databases?
> Because the workload is mostly append-only and ordered by time.
>
> OLTP updates and deletes existing rows, with random access. Metrics arrive as new samples, are almost never modified, are queried by label and time range, and are deleted in bulk by retention.
>
> So a TSDB:
>
> - Buffers recent data in memory with a write-ahead log.
> - Flushes immutable, time-partitioned blocks.
> - Uses very effective compression, such as delta-of-delta timestamps and XOR floats (Gorilla), often 1-2 bytes per sample.
> - Keeps an inverted index from labels to series.
> - Expires data by dropping whole blocks instead of deleting rows.
>
> It resembles an LSM-tree, but the lack of updates makes compaction much simpler. A general B-tree with row versioning would carry overhead the workload never uses.
>
> Limits: out-of-order or late samples and backfill are awkward, and deletes of individual series are expensive or deferred.
>
> **Follow-up:** *Can a relational database do time series?* — Yes at moderate scale, with time partitioning or an extension like TimescaleDB.

> [!question]- 36. How does Prometheus store data, and what drives its memory usage?
> New samples go to the in-memory head block, protected by a WAL; older data lives in immutable blocks on disk.
>
> - The head covers roughly the last two hours; in practice it grows to about three before the oldest two hours are cut into a block.
> - Each block has its own chunks and index.
> - Background compaction merges blocks into larger ones.
> - Retention deletes whole expired blocks.
>
> Memory is driven mainly by **active series** and ingestion rate, plus query load, not by how much history is on disk. A long retention with modest cardinality can be cheap; a short retention with a label explosion can OOM.
>
> Restart gotcha: the WAL must be replayed, so a large head means slow startup, and repeated OOMs can become a loop.
>
> ```promql
> prometheus_tsdb_head_series
> rate(prometheus_tsdb_head_samples_appended_total[5m])
> topk(10, count by (__name__)({__name__=~".+"}))
> ```
>
> The last query is expensive on a big server; the TSDB status page is safer.
>
> **Follow-up:** *How do you scale beyond one server?* — Shard scrape targets and use remote write or a long-term system such as Thanos or Mimir.

> [!question]- 37. What is cardinality and why is it the dominant constraint in a TSDB?
> Cardinality is the number of distinct series: each unique combination of metric name and label values.
>
> Each series has a fixed cost in index entries, label storage and in-memory state, however few samples it gets. One series scraped for a year compresses very well; a million series with one sample each is painful.
>
> ```text
> http_requests_total{service="checkout", status="200"}                   # bounded
> http_requests_total{service="checkout", status="200", user_id="48213"}  # unbounded
> ```
>
> Label values multiply: 50 endpoints × 5 statuses × 100 pods is already 25,000 series for one metric, and histograms multiply again by buckets. Pod churn creates new series on every deploy.
>
> Rules: no user ids, request ids, emails or raw URLs as labels; use route templates. Put per-request detail in logs or traces, or use exemplars.
>
> Protection: `sample_limit` per scrape config, `metric_relabel_configs` to drop labels or metrics, and alerts on series growth.
>
> Dropping a label can create duplicate series and fail the scrape, so test it.
>
> **Follow-up:** *Does longer scrape interval fix cardinality?* — No. It cuts samples, not series.

> [!question]- 38. What is downsampling and what do you lose?
> Downsampling replaces raw samples with aggregates over longer intervals so long-range data is cheaper to query and keep.
>
> Good rollups store several aggregates, such as min, max, sum and count, not just an average, or you can never answer "what was the peak?".
>
> A typical policy: raw for 15 days, 5-minute rollups for 90 days, 1-hour for 2 years.
>
> What is lost, irreversibly: the exact time and shape of short spikes, and second-level correlation between metrics. A `max` preserves that a spike happened, not when within the window.
>
> Tooling differs: Prometheus itself doesn't downsample, and Mimir and Cortex don't either. **Thanos** compactor does, to 5-minute and 1-hour resolution. Thanos also has a catch: rollups are extra blocks, so storage only shrinks if you give raw data a shorter retention than the rollups.
>
> ```bash
> thanos compact --retention.resolution-raw=15d \
>   --retention.resolution-5m=90d --retention.resolution-1h=2y ...
> ```
>
> **Follow-up:** *Alternative without downsampling?* — Recording rules that pre-aggregate away high-cardinality labels, kept longer.

## Scenario

> [!question]- 39. During a traffic spike, pods start failing with "sorry, too many clients already". Diagnose and fix.
> I suspect the application's scale-out multiplied its pools past the database limit.
>
> **Check:**
>
> ```sql
> SHOW max_connections;
> SELECT usename, application_name, state, count(*)
> FROM pg_stat_activity GROUP BY 1,2,3 ORDER BY 4 DESC;
> ```
>
> Then correlate with the replica count. For example, 15 connections per pod with about 450 usable slots fails just past 30 pods. With reserved slots the error at that point is `remaining connection slots are reserved for ...`; `too many clients already` means every slot is taken.
>
> - Mostly `idle`: oversized eager pools.
> - Many `idle in transaction`: transactions left open.
> - Mostly `active` with lock waits: slow queries or blocking, and connections are only a symptom.
>
> The failure looks odd: old pods stay healthy until they need to reconnect.
>
> **Mitigate:** cap HPA max or shrink the per-pod pool; terminate clearly abandoned sessions.
>
> **Fix:** put PgBouncer in transaction mode in front, with a bounded server pool such as 80, after checking for session-state features. Run it highly available.
>
> **Prevent:** budget `max pods × pool size` (including rolling-update surge), alert at about 80% of connections, and load test at maximum scale.
>
> **Follow-up:** *Why not raise `max_connections`?* — It needs a restart and each backend costs memory and contention; it moves the cliff.

> [!question]- 40. A query that was fine yesterday now takes 40 seconds. How do you debug it?
> First separate "the query is waiting" from "the query is doing more work".
>
> 1. Check `pg_stat_activity` for `wait_event_type = 'Lock'`. If blocked, find the blocker.
> 2. Otherwise run `EXPLAIN (ANALYZE, BUFFERS)`, safely for a read.
> 3. Compare estimated and actual rows.
>
> A classic result: a nested loop expecting 3 outer rows gets 6,100 and runs the inner index scan 6,100 times. A bulk migration changed the distribution and statistics weren't refreshed.
>
> ```sql
> SELECT relname, last_analyze, last_autoanalyze, n_mod_since_analyze
> FROM pg_stat_user_tables WHERE relname IN ('orders','customers');
> ANALYZE customers;
> ```
>
> Re-run the plan; typically it switches to a hash join with no query change.
>
> If estimates are accurate, look elsewhere: a dropped or invalid index, bloat, cold cache, saturated I/O, data growth pushing sorts to disk, or a generic plan for a prepared statement with skewed parameters.
>
> **Prevent:** `ANALYZE` as a step in bulk-load jobs, per-table autovacuum settings, `auto_explain`, and tracking latency per query in `pg_stat_statements`.
>
> **Follow-up:** *Why not add an index first?* — It doesn't fix a wrong estimate and adds write cost.

> [!question]- 41. The application is completely unresponsive, but database CPU is low. What do you check?
> Low CPU with a hung app points to waiting, usually a lock cascade.
>
> ```sql
> SELECT pid, pg_blocking_pids(pid) AS blocked_by, state,
>        wait_event_type, now() - xact_start AS xact_age, left(query, 100)
> FROM pg_stat_activity
> WHERE state <> 'idle'
> ORDER BY xact_age DESC NULLS LAST;
> ```
>
> Follow `blocked_by` to the **root** blocker. Common culprits:
>
> - A session `idle in transaction` because an ORM or code path held it open across an HTTP call.
> - A DDL statement waiting for `ACCESS EXCLUSIVE`, with everything queued behind it.
> - A huge batch update.
> - An orphaned prepared transaction (`pg_prepared_xacts`).
>
> **Mitigate:** `SELECT pg_cancel_backend(pid);` first; it has no effect on an idle-in-transaction session, so use `pg_terminate_backend(pid)`, knowing its work rolls back.
>
> **Don't** scale the application: more pods mean more waiting connections.
>
> **Prevent:** `idle_in_transaction_session_timeout`, `lock_timeout` for migrations, `statement_timeout` per role, short transactions, batched writes, and alerts on long transaction age and blocked session count.
>
> **Follow-up:** *Deadlock or lock wait?* — PostgreSQL detects deadlocks and aborts one side; a plain wait can last forever.

> [!question]- 42. Users report that changes they just saved don't appear. How do you investigate?
> Likely stale reads from a lagging replica or a cache; I find which layer serves the old value.
>
> 1. Check the primary: is the data there? If not, the write failed or rolled back.
> 2. Check the replica the app reads from.
> 3. Check the cache key and its TTL.
> 4. Check for CDN or browser caching.
>
> Replica lag on the primary:
>
> ```sql
> SELECT application_name, state,
>        pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn) AS lag_bytes,
>        write_lag, flush_lag, replay_lag
> FROM pg_stat_replication;
> ```
>
> Where lag sits matters: send or write lag means network or WAL generation rate; replay lag means the replica can't apply fast enough, or long queries on it are delaying replay.
>
> Causes: a bulk job or migration, an undersized replica, heavy reporting queries.
>
> **Mitigate:** route that flow to the primary, throttle the batch job.
>
> **Fix:** read-your-writes routing, batching of bulk writes, a separate replica for analytics, and removal of replicas from rotation above a lag threshold.
>
> **Follow-up:** *Why can `now() - pg_last_xact_replay_timestamp()` mislead?* — It grows when the primary is idle, although nothing is lagging.

> [!question]- 43. Someone ran a DELETE without a WHERE clause in production. What do you do?
> Stop further damage, preserve the ability to recover, then restore to a separate instance.
>
> 1. **Contain:** pause jobs and writes that depend on the table. Declare an incident.
> 2. **Check the transaction:** if it hasn't committed, `ROLLBACK` and you're done.
> 3. **Protect evidence:** make sure backups and WAL aren't expiring.
> 4. **Find the exact time** or transaction id from logs.
> 5. **PITR** into a new instance, stopping just before it (`recovery_target_time`, or `recovery_target_xid` with `recovery_target_inclusive = false`).
> 6. **Extract** the missing rows and load them back into production, handling foreign keys, cascades, triggers and rows written since.
> 7. **Validate** counts with the application owner.
>
> Don't roll the whole production database back unless you accept losing every later write.
>
> A replica doesn't help, unless it was intentionally delayed (`recovery_min_apply_delay`): then pause replay immediately.
>
> ```sql
> SELECT pg_wal_replay_pause();
> ```
>
> **Prevent:** no routine write access for humans, peer-reviewed scripts run in a transaction with row-count checks, soft delete for critical data, and rehearsed PITR.
>
> **Follow-up:** *What if the archive has a gap?* — You can only recover up to the gap.

> [!question]- 44. Writes on a sharded orders table are saturating one shard while the others are idle. What now?
> This is a hot shard, so I find out whether it comes from the key scheme or from one heavy tenant.
>
> **Check:** per-shard write rate, latency, replication lag, and the top keys on the hot shard.
>
> - All new `order_id`s landing on the last range: range sharding on a sequential key.
> - One `customer_id` dominating: tenant skew.
>
> Example: four range shards at 2,000 writes/s each; new orders all hit shard 4, and a sale pushes 3,500/s there. Adding a fifth range shard just makes it the next hot one.
>
> **Short term:** bigger hardware for that shard, throttle non-essential writes, move read load off, batch inserts.
>
> **Long term:**
>
> - Sequential key: re-shard by hash of `customer_id` (keeps customer queries local) or of `order_id`.
> - Heavy tenant: dedicated shard via a directory, or sub-shard the key.
>
> Migrate with backfill, change capture, verification, then gradual cutover with rollback.
>
> Trade-off: hashing makes order-id range scans fan out, so confirm who depends on them.
>
> **Follow-up:** *Why won't more shards of the same type help?* — The mapping still sends all new keys to one place.

> [!question]- 45. A 2PC coordinator crashed and two databases have rows locked. How do you resolve it?
> Find the in-doubt transactions, determine the decision, and apply the same one everywhere.
>
> ```sql
> SELECT gid, prepared, owner, database
> FROM pg_prepared_xacts ORDER BY prepared;
> ```
>
> Say `accounts-db` and `inventory-db` both show a prepared entry for order 88234.
>
> 1. **Restart the coordinator** and let it recover from its durable log. It resends commit or abort. This is the preferred path.
> 2. If its log is lost, check **every** participant. If any already committed, commit the rest. If any aborted or never prepared, and the coordinator cannot have decided commit, roll back.
> 3. If all are still prepared, make a business decision, record it, and apply it to all:
>
> ```sql
> COMMIT PREPARED 'order-88234-accounts-debit';
> -- or
> ROLLBACK PREPARED 'order-88234-accounts-debit';
> ```
>
> Run it in the database where it was prepared, and make sure the coordinator can't come back and act differently.
>
> **Never** commit one side and roll back the other: money debited without stock reserved.
>
> **Prevent:** durable, highly available coordinator with automatic recovery, alerting on prepared transactions older than a minute or so, drain in-flight work during deploys, or move to a Saga.
>
> **Follow-up:** *Will restarting the database clear them?* — No, prepared transactions survive restarts.

> [!question]- 46. Prometheus keeps getting OOM-killed after a release. Walk me through it.
> A release followed by OOM points to a cardinality explosion.
>
> **Check:**
>
> 1. `prometheus_tsdb_head_series`: a step at release time confirms it.
> 2. Status → TSDB status: top metrics and labels by series count.
> 3. `scrape_samples_post_metric_relabeling` by job: which target grew.
>
> ```promql
> topk(10, sum by (job) (scrape_samples_post_metric_relabeling))
> ```
>
> Typical finding: a new `user_id`, `request_id` or raw `path` label.
>
> If it dies before you can query, use `promtool tsdb analyze <data-dir>` on persisted blocks, or temporarily give it more memory.
>
> **Mitigate:** drop the offending label or metric at scrape time, or roll back the release.
>
> ```yaml
> metric_relabel_configs:
>   - source_labels: [__name__]
>     regex: checkout_requests_by_user_total
>     action: drop
> ```
>
> Existing series stay in the head until it is compacted, and WAL replay reloads them after restart, so allow headroom.
>
> **Fix:** remove the label in code.
>
> **Prevent:** `sample_limit` (note it fails the whole scrape), series-growth alerts, and metric review in code review.
>
> **Follow-up:** *Would shorter retention help?* — No, memory is dominated by the head.

> [!question]- 47. Cassandra writes are fast but read latency keeps climbing. What do you suspect?
> Compaction falling behind, or reads scanning too much: large partitions or tombstones.
>
> **Check:**
>
> ```bash
> nodetool compactionstats
> nodetool tablestats ks.table
> nodetool tablehistograms ks table
> ```
>
> - Growing pending compactions and SSTable count: each read touches more files.
> - Many tombstones per read: heavy deletes, TTLs or writing nulls.
> - Very large partitions: a data-model problem.
>
> Then check disk utilisation, free space (compaction needs headroom), CPU and GC.
>
> **Mitigate:** raise compaction throughput if the disks have room (`nodetool setcompactionthroughput`), or throttle ingest. If disks are saturated, raising it makes reads worse, so add nodes.
>
> **Fix:** pick a suitable strategy (size-tiered for write-heavy, leveled for read-heavy, time-window for TTL time series; newer versions offer unified compaction) and fix the data model.
>
> **Prevent:** alert on pending compactions, SSTables per read and disk headroom, and capacity test sustained writes, not bursts.
>
> **Follow-up:** *Why not force a major compaction?* — It can create huge SSTables that rarely compact again and needs much disk space.

> [!question]- 48. Design backup and disaster recovery for a 5 TB production database with RPO 5 minutes and RTO 1 hour.
> I'd clarify scenarios first: node loss, region loss and logical corruption need different answers.
>
> - **Node or zone failure:** a standby in another zone with automated, fenced failover. Minutes, near-zero loss if synchronous.
> - **Logical corruption:** frequent physical or storage snapshots plus continuous WAL archiving for PITR. A full file-level restore of 5 TB at 500 MB/s is nearly three hours before replay, so it can't meet the RTO; use snapshot-based restore or a delayed replica.
> - **Region loss:** a warm replica in the DR region, plus backups copied cross-region. Cross-region lag is its own RPO: monitor it against the 5 minutes.
>
> Also:
>
> - Copies in a separate account, immutable.
> - Encryption keys available in the DR region and retained as long as the backups; rotating is fine, deleting old key versions is not.
> - Record backup metadata: key version, database version, tool version.
> - Infrastructure as code for the DR environment, plus DNS and application cutover.
> - Snapshots across multiple volumes must be coordinated, or use `pg_backup_start()`/`pg_backup_stop()`.
>
> Finally, automated restore tests and regular failover drills with measured times.
>
> **Follow-up:** *Are storage snapshots safe without quiescing?* — An atomic snapshot of all data and WAL is crash-consistent and recoverable; anything non-atomic needs the backup API.
