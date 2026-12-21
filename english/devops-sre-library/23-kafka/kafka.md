# Apache Kafka

Operator-level reference for Apache Kafka 3.x–4.x. Generic queue-vs-stream, delivery-guarantee
vocabulary, idempotent-consumer and DLQ concepts live in
`13-messaging-streaming/messaging-streaming.md` — this file assumes them and goes one level down
into Kafka's own mechanics, configs and operations.

## Table of Contents

- [Architecture Overview](#architecture-overview)
- [ZooKeeper vs KRaft](#zookeeper-vs-kraft)
- [Topics, Partitions and Replication](#topics-partitions-and-replication)
- [Producer Mechanics](#producer-mechanics)
- [Consumer Mechanics](#consumer-mechanics)
- [Delivery Semantics and Transactions](#delivery-semantics-and-transactions)
- [Retention, Compaction and Storage](#retention-compaction-and-storage)
- [Capacity Sizing Worked Example](#capacity-sizing-worked-example)
- [Performance Tuning](#performance-tuning)
- [Monitoring and Alerting](#monitoring-and-alerting)
- [Security](#security)
- [Kafka Connect](#kafka-connect)
- [Kafka Streams and ksqlDB](#kafka-streams-and-ksqldb)
- [Schema Management](#schema-management)
- [Operations Runbook](#operations-runbook)
- [Multi-DC and Disaster Recovery](#multi-dc-and-disaster-recovery)
- [Common Production Failure Patterns](#common-production-failure-patterns)

---

## Architecture Overview

Kafka is a partitioned, replicated, append-only commit log. Brokers store partition replicas on
local disk and serve them over a binary TCP protocol; clients do the routing.

```
                         ┌──────────── Controller quorum (KRaft) ───────────┐
                         │  C1 (leader)      C2 (follower)    C3 (follower) │
                         │        __cluster_metadata (Raft log)             │
                         └───────────────┬──────────────────────────────────┘
                                         │ metadata deltas (fetch)
          ┌──────────────────────────────┼──────────────────────────────┐
          ▼                              ▼                              ▼
   ┌─────────────┐               ┌─────────────┐               ┌─────────────┐
   │  Broker 1   │               │  Broker 2   │               │  Broker 3   │
   │ orders-0 (L)│◄─replica fetch│ orders-0 (F)│               │ orders-0 (F)│
   │ orders-1 (F)│               │ orders-1 (L)│──────────────►│ orders-1 (F)│
   │ orders-2 (F)│               │ orders-2 (F)│               │ orders-2 (L)│
   └──────▲──────┘               └──────▲──────┘               └──────▲──────┘
          │ produce/fetch to leader     │                             │
   ┌──────┴───────┐                     │                      ┌──────┴───────┐
   │  Producers   │─────────────────────┘                      │ Consumer grp │
   │ (partitioner)│                                            │ (coordinator │
   └──────────────┘                                            │  on a broker)│
                                                               └──────────────┘
```

| Component                   | Role                                                                                             |
| --------------------------- | ------------------------------------------------------------------------------------------------ |
| **Broker**                  | Hosts partition replicas, serves produce/fetch, runs group and transaction coordinators          |
| **Controller**              | Owns cluster metadata — leader election, ISR changes, topic/config/ACL state                     |
| **Partition leader**        | The only replica that accepts produce and (by default) serves fetch                              |
| **Follower**                | Pulls from leader via `Fetch` requests exactly like a consumer                                   |
| **Group coordinator**       | Broker owning the `__consumer_offsets` partition for a group; runs rebalances and stores commits |
| **Transaction coordinator** | Broker owning the `__transaction_state` partition for a `transactional.id`                       |

- **Client-side routing** — clients fetch metadata (topic → partition → leader) from any bootstrap broker, then talk directly to each leader. `bootstrap.servers` is only the entry point.
- **Pull model** — consumers and followers pull; the broker never pushes. Backpressure is implicit.
- **Page cache, not heap** — brokers write to the OS page cache and rely on sequential I/O plus `sendfile()` zero-copy for reads. A 6 GiB heap on a 64 GiB box is normal.
- **Advertised listeners** — `advertised.listeners` is what metadata returns to clients. A wrong value is the #1 cause of "bootstrap connects, then everything times out".

```properties
# Broker listener basics (KRaft combined-role node shown for a lab; split roles in prod)
process.roles=broker,controller
node.id=1
controller.quorum.voters=1@k1:9093,2@k2:9093,3@k3:9093
listeners=PLAINTEXT://:9092,CONTROLLER://:9093
advertised.listeners=PLAINTEXT://k1.example.internal:9092
controller.listener.names=CONTROLLER
listener.security.protocol.map=PLAINTEXT:PLAINTEXT,CONTROLLER:PLAINTEXT
log.dirs=/var/lib/kafka/data
```

> **Key insight:** Kafka's throughput comes from doing almost nothing per message on the broker — batches arrive compressed, are written as-is, and are served back as-is. Anything that forces the broker to open batches (down-conversion, broker-side recompression, TLS on the fetch path) costs real CPU.

**Gotcha:** `advertised.listeners` must resolve and route from wherever the client runs — inside Kubernetes, across a VPC peering, through a NAT. Clients will happily bootstrap against a load balancer and then fail on the per-broker addresses it returns.

---

## ZooKeeper vs KRaft

KRaft replaces the external ZooKeeper ensemble with a Raft quorum of Kafka controllers that
store metadata in the `__cluster_metadata` topic. ZooKeeper mode is removed in Kafka 4.0.

| Aspect                            | ZooKeeper mode                                                          | KRaft mode                                                    |
| --------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------- |
| Metadata store                    | External ZK ensemble (znodes)                                           | `__cluster_metadata` single-partition Raft log on controllers |
| Controller                        | One broker elected via ZK ephemeral node                                | Active controller = Raft leader of the quorum                 |
| Metadata propagation              | Controller pushes `UpdateMetadata`/`LeaderAndIsr` RPCs                  | Brokers fetch metadata log deltas (pull, offset-tracked)      |
| Controller failover               | New controller reloads full state from ZK — minutes at 100k+ partitions | Standby controllers already have the log in memory — seconds  |
| Partition ceiling (rule of thumb) | ~200k per cluster                                                       | Millions per cluster claimed by the project                   |
| Systems to operate                | Kafka + ZK (separate auth, TLS, upgrades)                               | Kafka only                                                    |
| Cluster identity                  | `cluster.id` in ZK                                                      | `kafka-storage.sh format --cluster-id` on every node          |
| Version status                    | Deprecated in 3.x, removed in 4.0                                       | Production-ready since 3.3; only mode in 4.0+                 |

```bash
# Format storage on a new KRaft node (once per node, same cluster id everywhere)
KAFKA_CLUSTER_ID="$(kafka-storage.sh random-uuid)"
kafka-storage.sh format -t "$KAFKA_CLUSTER_ID" -c /etc/kafka/server.properties

# Quorum health: leader, epoch, high watermark, follower lag
kafka-metadata-quorum.sh --bootstrap-server k1:9092 describe --status
kafka-metadata-quorum.sh --bootstrap-server k1:9092 describe --replication
```

| Deployment shape | When |
|---|---|
| **Combined** (`process.roles=broker,controller`) | Dev, small clusters — a broker GC pause also stalls the controller |
| **Dedicated controllers** (3 or 5 nodes) | Production — isolates metadata from data-plane load |

- **Quorum size** — 3 controllers tolerate 1 failure, 5 tolerate 2. Even numbers add no tolerance.
- **Migration** — ZK → KRaft runs through a dual-write bridge release (3.x), then finalizes. You cannot jump straight to 4.0 from a ZK cluster.

> **Key insight:** KRaft turns metadata into a log brokers replay — the same abstraction as user data. Failover becomes "promote a follower that is already caught up" instead of "reload everything from an external store".

**Gotcha:** losing quorum (2 of 3 controllers) freezes metadata, not data — existing leaders keep serving produce/fetch, but no leader election, ISR change, topic create or ACL change can happen. A broker dying during quorum loss leaves its partitions leaderless.

Full treatment: `deep-dives/kraft-consensus-and-metadata.deep-dive.md`

---

## Topics, Partitions and Replication

The partition/offset basics are in `13-messaging-streaming/messaging-streaming.md` (Kafka
Fundamentals) and `13-messaging-streaming/deep-dives/kafka-internals-partitions-offsets.deep-dive.md`.
This section covers the replication contract.

```
Partition orders-0, RF=3, min.insync.replicas=2

Leader  (b1): [0 1 2 3 4 5 6 7 8]        LEO=9
Follower(b2): [0 1 2 3 4 5 6 7]          LEO=8   in ISR
Follower(b3): [0 1 2 3 4 5]              LEO=6   in ISR (within replica.lag.time.max.ms)
                          ▲
                  High watermark = 6  → consumers see offsets 0..5 only
```

- **LEO** (log end offset) — next offset to be written on a replica.
- **High watermark (HW)** — min LEO across the ISR; the commit point. Consumers never read past it.
- **ISR** (in-sync replicas) — replicas that have caught up to the leader's LEO within `replica.lag.time.max.ms` (default 30 s). Only ISR members are eligible for clean leader election.
- **Leader epoch** — monotonic counter per leadership change; followers truncate to the epoch boundary on rejoin, preventing divergent logs.

| Config | Scope | Default | Production value | Effect |
|---|---|---|---|---|
| `default.replication.factor` | broker | 1 | 3 | RF for auto-created topics |
| `min.insync.replicas` | broker/topic | 1 | 2 (with RF=3) | Minimum ISR size for an `acks=all` write to succeed |
| `unclean.leader.election.enable` | broker/topic | false | false | Allow a non-ISR replica to become leader (data loss) |
| `replica.lag.time.max.ms` | broker | 30000 | 30000 | Time a follower may lag before leaving ISR |
| `auto.create.topics.enable` | broker | true | false | Typos in topic names create real topics |
| `broker.rack` | broker | — | AZ id | Rack-aware replica placement |

**Durability matrix (RF=3):**

| `acks` | `min.insync.replicas` | Brokers down tolerated for writes | Data loss on leader crash |
|---|---|---|---|
| `1` | any | 2 | Yes — unreplicated tail lost |
| `all` | 1 | 2 | Yes — ISR may have shrunk to the leader alone |
| `all` | 2 | 1 | No (unless unclean election) |
| `all` | 3 | 0 | No — but any single broker restart blocks writes |

**Partition count trade-offs:**

| More partitions | Fewer partitions |
|---|---|
| Higher max consumer parallelism (1 consumer per partition per group) | Less metadata, faster controller failover |
| More aggregate throughput across brokers | Fewer open file handles (3 files per segment: `.log`, `.index`, `.timeindex`) |
| Smaller per-partition batches → worse compression, more requests | Larger batches, better compression |
| More end-to-end latency at `acks=all` (more replication work per broker) | Lower replication overhead |
| Longer unavailability when a broker with many leaders dies | Hot partitions if key distribution is skewed |

```text
partitions ≥ max(target_throughput / per_partition_producer_throughput,
                 target_throughput / per_partition_consumer_throughput)
Example: 200 MB/s target, consumer handles 8 MB/s per partition → ≥ 25 → pick 32
```

> **Key insight:** partitions can be added but never removed, and adding them changes `hash(key) % numPartitions` — every keyed producer starts routing existing keys to different partitions. Over-provision at creation for keyed topics.

**Gotcha:** `min.insync.replicas` only bites with `acks=all`. A topic set to `min.insync.replicas=2` with producers on `acks=1` has no durability guarantee at all.

---

## Producer Mechanics

```
send() → serializer → partitioner → RecordAccumulator (per-partition batches, buffer.memory)
                                            │ batch full (batch.size) or linger.ms elapsed
                                            ▼
                                   Sender thread → ProduceRequest per broker
                                            │ up to max.in.flight.requests.per.connection
                                            ▼
                                   ack (per acks) → callback / Future
```

| Config | Default (3.x) | Notes |
|---|---|---|
| `acks` | `all` (since 3.0) | `0` fire-and-forget, `1` leader only, `all` full ISR |
| `enable.idempotence` | `true` (since 3.0) | PID + per-partition sequence numbers; broker drops duplicates |
| `retries` | `2147483647` | Bounded in practice by `delivery.timeout.ms` |
| `delivery.timeout.ms` | 120000 | Upper bound from `send()` to success/failure, including retries |
| `request.timeout.ms` | 30000 | Per-request wait for broker response |
| `max.in.flight.requests.per.connection` | 5 | Unacked requests per broker connection |
| `linger.ms` | 0 (5 in 4.0) | Wait to fill a batch |
| `batch.size` | 16384 | Per-partition batch cap in bytes |
| `buffer.memory` | 33554432 | Total accumulator memory; full → `send()` blocks |
| `max.block.ms` | 60000 | Max block in `send()`/metadata fetch before `TimeoutException` |
| `compression.type` | `none` | `gzip`, `snappy`, `lz4`, `zstd` |
| `partitioner.class` | — (built-in) | Keyed → murmur2 hash; null key → sticky partitioning (KIP-480, KIP-794) |

**Ordering vs in-flight requests:**

| `enable.idempotence` | `max.in.flight...` | Retries | Ordering within partition |
|---|---|---|---|
| false | 1 | on | Preserved, low throughput |
| false | >1 | on | **Can reorder** — batch 2 succeeds, batch 1 retries after it |
| true | ≤5 | on | Preserved — broker rejects out-of-sequence batches, producer resequences |
| true | >5 | — | Config error (`ConfigException`) |

- **Idempotence requirements** — `acks=all`, `retries > 0`, `max.in.flight.requests.per.connection ≤ 5`. Explicit `enable.idempotence=true` with `acks=1` fails at startup; with idempotence left at default, setting `acks=1` silently disables it.
- **Idempotence scope** — per producer session and per partition. A restarted producer gets a new PID; duplicates across restarts need transactions or consumer-side dedup.

**Compression codecs:**

| Codec | Ratio | Producer CPU | Decompress speed | Use when |
|---|---|---|---|---|
| `none` | 1× | none | — | Already-compressed payloads (images, encrypted blobs) |
| `gzip` | High | High | Slow | Bandwidth-bound, CPU idle — rarely the best choice now |
| `snappy` | Low-medium | Low | Fast | Legacy default in many clients |
| `lz4` | Medium | Very low | Very fast | Latency-sensitive, general default |
| `zstd` | High | Medium | Fast | Cross-region links, storage-bound clusters; needs clients ≥ 2.1 |

```properties
# High-throughput, durable producer
acks=all
enable.idempotence=true
linger.ms=20
batch.size=262144
compression.type=lz4
buffer.memory=67108864
delivery.timeout.ms=120000
```

- **Broker-side `compression.type`** — default `producer` keeps the producer's codec. Any other value forces the broker to decompress and recompress every batch.
- **`delivery.timeout.ms` ≥ `linger.ms` + `request.timeout.ms`** — enforced at startup.

> **Key insight:** `linger.ms` is a throughput knob disguised as a latency knob — 5–20 ms of linger usually *lowers* p99 under load, because fewer, fuller requests stop the broker's request queue from backing up.

**Gotcha:** a `send()` without a callback (or an unchecked `Future`) swallows `delivery.timeout.ms` expiries. The application logs nothing and the record is gone — always handle the callback exception.

Full treatment: `deep-dives/kafka-performance-tuning.deep-dive.md` (Producer Batching Math)

---

## Consumer Mechanics

```java
consumer.subscribe(List.of("orders"));
while (running) {
    ConsumerRecords<String, Order> records = consumer.poll(Duration.ofMillis(500));
    for (ConsumerRecord<String, Order> r : records) {
        process(r);                       // must finish all records within max.poll.interval.ms
    }
    consumer.commitSync();                // commit after processing → at-least-once
}
```

- **Single-threaded** — `KafkaConsumer` is not thread-safe. Parallelise by partition (more instances) or hand records to a worker pool and manage commits manually.
- **Two liveness checks** — the background heartbeat thread proves the process is alive (`session.timeout.ms`); `poll()` cadence proves the processing loop is alive (`max.poll.interval.ms`).

| Config | Default | Notes |
|---|---|---|
| `group.id` | — | Required for subscribe/commit |
| `max.poll.records` | 500 | Records returned per `poll()` |
| `max.poll.interval.ms` | 300000 | Max gap between `poll()` calls before the member is evicted |
| `session.timeout.ms` | 45000 (since 3.0) | Heartbeat-based liveness timeout |
| `heartbeat.interval.ms` | 3000 | ≤ 1/3 of `session.timeout.ms` |
| `enable.auto.commit` | true | Commits on `poll()` every `auto.commit.interval.ms` |
| `auto.commit.interval.ms` | 5000 | — |
| `auto.offset.reset` | `latest` | Applies only when no committed offset exists (or it is out of range) |
| `fetch.min.bytes` / `fetch.max.wait.ms` | 1 / 500 | Broker holds fetch until bytes or wait reached |
| `max.partition.fetch.bytes` | 1048576 | Per-partition fetch cap |
| `isolation.level` | `read_uncommitted` | `read_committed` for transactional input |
| `group.instance.id` | — | Enables static membership |

**The `max.poll.interval.ms` trap:**

```text
max.poll.records=500, per-record processing = 800 ms (slow downstream API)
500 × 0.8 s = 400 s > 300 s max.poll.interval.ms
→ consumer leaves group → rebalance → partition reassigned → batch reprocessed
→ commitSync() throws CommitFailedException → loop repeats forever
```

Fix in order — reduce `max.poll.records`, make processing faster/async, then raise `max.poll.interval.ms`.

**Commit strategies:**

| Strategy | Semantics | Cost | Failure mode |
|---|---|---|---|
| Auto-commit | At-least-once if processing is synchronous inside the loop | None | At-most-once if records are handed to async workers before the next `poll()` commits them |
| `commitSync()` after batch | At-least-once | Blocking round-trip per batch | Duplicates of the whole batch on crash |
| `commitAsync()` + `commitSync()` on shutdown/revoke | At-least-once | Non-blocking | Out-of-order async commit callbacks — never retry async commits blindly |
| Commit per record | At-least-once, minimal replay | Very high request rate | Throughput collapse |
| Offsets stored with output (DB transaction) | Effectively-once | App complexity | Must seek on assignment from external store |
| Transactional (`sendOffsetsToTransaction`) | Exactly-once Kafka→Kafka | Transaction overhead | See next section |

**Partition assignors:**

| Assignor | Protocol | Behaviour | Use |
|---|---|---|---|
| `RangeAssignor` | Eager | Per-topic contiguous ranges; co-locates same-numbered partitions across topics | Co-partitioned joins; uneven with many topics |
| `RoundRobinAssignor` | Eager | Round-robin across all partitions | Even spread, ignores previous assignment |
| `StickyAssignor` | Eager | Balanced, minimises movement — but still revokes everything first | Legacy |
| `CooperativeStickyAssignor` | Cooperative (incremental) | Only moved partitions are revoked; others keep processing | Default choice for new apps |
| Server-side (`group.protocol=consumer`, KIP-848) | Broker-driven | Coordinator computes assignment; no group-wide sync barrier | Kafka 4.0+ clients and brokers |

- **Default list** — `partition.assignment.strategy=[RangeAssignor, CooperativeStickyAssignor]` since 3.0, so existing groups can roll to cooperative by removing `RangeAssignor` in a second rolling restart.
- **Static membership** — set `group.instance.id` per instance (e.g. pod name of a StatefulSet). A restart within `session.timeout.ms` rejoins with the same assignment and triggers no rebalance. Raise `session.timeout.ms` to cover restart time.
- **Share groups (KIP-932, production-ready in 4.2)** — queue-style alternative: consumers of one share group can exceed the partition count, records are locked (`share.record.lock.duration.ms`, 30 s) and acknowledged individually, delivery attempts are capped (`share.delivery.count.limit`, 5), and there is no per-key ordering; 4.4 adds a dead-letter queue.

```properties
partition.assignment.strategy=org.apache.kafka.clients.consumer.CooperativeStickyAssignor
group.instance.id=orders-consumer-2
session.timeout.ms=60000
max.poll.records=100
```

> **Key insight:** eager rebalancing is a stop-the-world barrier for the whole group; cooperative + static membership turns most deploys and pod restarts into zero-rebalance or single-partition events.

**Gotcha:** switching directly from an eager assignor to `CooperativeStickyAssignor` in one rolling restart mixes protocols and can fail the group. Do two rolls: first list both (cooperative first), then drop the eager one.

Full treatment: `deep-dives/kafka-troubleshooting-playbook.deep-dive.md` (CommitFailedException, Rebalance Storms)

---

## Delivery Semantics and Transactions

Generic definitions are in `13-messaging-streaming/messaging-streaming.md` (Delivery
Guarantees). The table below is the exact Kafka config for each.

| Semantics | Producer | Consumer | Notes |
|---|---|---|---|
| At-most-once | `acks=0` or `retries=0` | `enable.auto.commit=true` with async processing, or commit *before* processing | Loss on any failure |
| At-least-once | `acks=all`, `enable.idempotence=true`, retries default; topic `min.insync.replicas=2` | `enable.auto.commit=false`, commit *after* processing | Duplicates on consumer crash/rebalance |
| Idempotent produce | as above | — | No producer-retry duplicates within one producer session |
| Exactly-once (Kafka→Kafka) | `transactional.id=<stable-unique>`; transactions API | `isolation.level=read_committed`; offsets committed via `sendOffsetsToTransaction` | Read-process-write atomic within Kafka |
| Effectively-once (Kafka→external) | at-least-once | Idempotent sink (upsert, unique key) or offsets stored in sink transaction | Kafka transactions do not cover external systems |

```java
producer.initTransactions();                       // fences older producers with same transactional.id
while (running) {
    ConsumerRecords<K, V> in = consumer.poll(Duration.ofMillis(200));
    producer.beginTransaction();
    try {
        for (ConsumerRecord<K, V> r : in) producer.send(transform(r));
        producer.sendOffsetsToTransaction(offsetsOf(in), consumer.groupMetadata());
        producer.commitTransaction();
    } catch (ProducerFencedException e) {
        producer.close(); break;                    // a newer instance owns this transactional.id
    } catch (KafkaException e) {
        producer.abortTransaction();                // consumer must seek back to last committed
    }
}
```

| Element | Purpose |
|---|---|
| `transactional.id` | Stable identity across restarts; enables zombie fencing via producer epoch |
| `transaction.timeout.ms` (default 60000) | Coordinator aborts a transaction open longer than this |
| `__transaction_state` | Internal topic storing transaction coordinator state |
| Control records (commit/abort markers) | Written into each partition; occupy offsets — offsets are not contiguous |
| LSO (last stable offset) | `read_committed` consumers read only up to the first open transaction |

- **`read_uncommitted`** (default) — reads aborted and in-flight transactional records.
- **`read_committed`** — filters aborted records, blocks at the LSO. A hung transaction stalls every `read_committed` consumer on that partition until `transaction.timeout.ms`.
- **Broker side** — `transaction.state.log.replication.factor=3`, `transaction.state.log.min.isr=2`.

> **Key insight:** Kafka exactly-once is a closed-world guarantee — input offsets and output records commit atomically *inside Kafka*. The moment a side effect leaves Kafka (DB write, HTTP call), you are back to at-least-once plus idempotency.

**Gotcha:** consumer lag computed as `LEO − committed offset` overstates lag on transactional topics (control markers, aborted records) and a stuck open transaction shows up as lag that never drains while the consumer looks idle — check LSO vs HW.

Full treatment: `deep-dives/kafka-streams-internals.deep-dive.md` (Exactly-Once v2)

---

## Retention, Compaction and Storage

```
/var/lib/kafka/data/orders-0/
├── 00000000000000000000.log        ← closed segment (eligible for deletion/compaction)
├── 00000000000000000000.index      ← sparse offset → byte position
├── 00000000000000000000.timeindex  ← timestamp → offset
├── 00000000000005242880.log        ← active segment (never deleted or compacted)
├── leader-epoch-checkpoint
└── partition.metadata
```

| Config (topic / broker default) | Default | Meaning |
|---|---|---|
| `cleanup.policy` / `log.cleanup.policy` | `delete` | `delete`, `compact`, or `compact,delete` |
| `retention.ms` / `log.retention.hours` | 7 days (168 h) | Delete closed segments older than this; `-1` = forever |
| `retention.bytes` / `log.retention.bytes` | -1 | Per-**partition** size cap |
| `segment.bytes` / `log.segment.bytes` | 1 GiB | Segment roll size |
| `segment.ms` / `log.roll.hours` | 7 days | Segment roll time |
| `min.cleanable.dirty.ratio` | 0.5 | Compaction trigger: dirty / total bytes |
| `delete.retention.ms` | 86400000 (1 d) | How long tombstones survive after compaction |
| `min.compaction.lag.ms` | 0 | Minimum age before a record may be compacted |
| `max.compaction.lag.ms` | ∞ | Force compaction of a record after this age |
| `log.cleaner.threads` | 1 | Cleaner threads per broker |

- **Retention granularity is the segment** — a segment is deleted only when its *newest* record exceeds `retention.ms`. Low-volume topics with 1 GiB segments can hold data far beyond retention; set `segment.ms` accordingly.
- **Compaction** — keeps the latest value per key; a `null` value (tombstone) deletes the key after `delete.retention.ms`. Used for changelogs, `__consumer_offsets`, Connect config/offset topics, CDC snapshots.
- **`compact,delete`** — compacted *and* time-bounded; good for windowed state.

**Tiered storage (KIP-405, GA in 3.9):**

```
 Producers ─► Leader local log (hot, local.retention.ms) ──copy closed segments──► Remote store
                                                                                   (S3/GCS/HDFS via
 Consumers ◄─ recent offsets from local disk                                        RemoteStorageManager
 Consumers ◄─ old offsets fetched from remote ◄───────────────────────────────────  plugin)
```

```properties
# Broker
remote.log.storage.system.enable=true
remote.log.storage.manager.class.name=<plugin RemoteStorageManager class>
remote.log.metadata.manager.class.name=org.apache.kafka.server.log.remote.metadata.storage.TopicBasedRemoteLogMetadataManager

# Topic
remote.storage.enable=true
local.retention.ms=86400000       # 1 day on broker disk
retention.ms=2592000000           # 30 days total (local + remote)
```

| Without tiered storage | With tiered storage |
|---|---|
| Disk = full retention × RF | Disk = local retention × RF; remote holds one copy |
| Broker replacement re-replicates full history | Re-replicates only the local window |
| Long retention forces more brokers | Retention decoupled from broker count |

- **Plugin required** — Apache Kafka ships the framework and metadata manager, not an S3/GCS `RemoteStorageManager`; use a vendor or open-source plugin.
- **Not supported** — compacted topics cannot use tiered storage.

> **Key insight:** retention is a disk-sizing decision before it is a data-policy decision — every extra day multiplies by ingress × RF. Tiered storage is the only lever that breaks that multiplication.

**Gotcha:** `retention.bytes` is per partition, not per topic. Setting it to 100 GiB on a 64-partition RF=3 topic allows 18.75 TiB of disk usage.

Full treatment: `deep-dives/log-compaction-internals.deep-dive.md`

---

## Capacity Sizing Worked Example

**Inputs:**

| Parameter | Value |
|---|---|
| Average ingress (compressed, on-wire) | 50 MB/s |
| Peak ingress | 100 MB/s |
| Retention | 3 days |
| Replication factor | 3 |
| Consumer groups reading the full stream | 3 |
| Broker disk (usable, after RAID/JBOD) | 12 TB |
| Broker NIC | 10 Gbit/s ≈ 1,250 MB/s |
| Target max disk utilisation | 70% |

**Disk:**

```text
Daily ingress        = 50 MB/s × 86,400 s            = 4,320,000 MB ≈ 4.32 TB/day
Retained (1 copy)    = 4.32 TB × 3 days              = 12.96 TB
Replicated           = 12.96 TB × RF 3               = 38.88 TB
With 70% ceiling     = 38.88 TB / 0.70               = 55.5 TB raw needed
Brokers for disk     = 55.5 TB / 12 TB               = 4.6 → 5
N+1 (survive 1 loss) = 6 brokers → 72 TB raw
Utilisation          = 38.88 / 72 = 54% normal, 38.88 / 60 = 65% with one broker down
```

**Network (cluster-wide, at peak):**

```text
Inbound  = producer 100 MB/s + replication (RF−1) × 100 = 300 MB/s
Outbound = replication 200 MB/s + consumers 3 × 100       = 500 MB/s
Per broker (6) = 50 MB/s in, ~83 MB/s out → ~7% of a 10 Gbit NIC
```

**Disk write throughput:** 300 MB/s ÷ 6 = 50 MB/s sequential per broker — trivial for NVMe,
acceptable for gp3 provisioned to ≥ 250 MB/s.

**Partitions:**

```text
Peak 100 MB/s, slowest consumer processes 5 MB/s per partition → ≥ 20 partitions
Keyed topic, growth headroom ×2 → 48 partitions (divisible by 6 brokers and 3/4/6/8/12/16/24 consumers)
```

**Result:**

| Dimension | Requirement | 6 brokers provide | Binding? |
|---|---|---|---|
| Disk | 55.5 TB | 72 TB | **Yes** |
| Network | 800 MB/s total | 7,500 MB/s | No |
| Disk write | 300 MB/s total | ≥ 1,500 MB/s | No |
| Page cache | Last ~5 min of hot data: 100 MB/s × 300 s × 3 ≈ 90 GB cluster | 6 × ~50 GB free RAM | Comfortable |

> **Key insight:** for retention-heavy clusters disk is the binding constraint and tiered storage changes the answer; for fan-out-heavy clusters (10+ consumer groups) network egress binds first.

**Gotcha:** size on compressed bytes as they land on disk, not on application payload size — and recheck after a codec change. Lag-replay events (a consumer reading 3 days of backlog) add page-cache misses and disk reads the steady-state math ignores.

---

## Performance Tuning

**Symptom → knob:**

| Symptom | Likely cause | Knob / action |
|---|---|---|
| Low producer throughput, many tiny requests | Batches not filling | Raise `linger.ms` (5–50), `batch.size` (64–512 KiB) |
| Producer `TimeoutException`, `buffer-available-bytes` → 0 | Accumulator full; broker slow or partitions offline | Fix broker side first; then `buffer.memory`, `max.block.ms` |
| High produce p99 at `acks=all` | Slow follower / cross-AZ replication | `num.replica.fetchers`, check ISR, `replica.fetch.max.bytes` |
| `RequestHandlerAvgIdlePercent` < 0.3 | I/O threads saturated | `num.io.threads` (≈ disks × 2–8), check disk latency |
| `NetworkProcessorAvgIdlePercent` < 0.3 | Network threads saturated (TLS, many connections) | `num.network.threads` |
| High broker CPU, `BytesIn` normal | Broker recompression or down-conversion | Broker `compression.type=producer`, upgrade old clients |
| Consumer fetch latency high, low CPU | Fetch too small | `fetch.min.bytes`, `fetch.max.wait.ms`, `max.partition.fetch.bytes` |
| Page cache misses on consumer reads | Lagging consumers reading cold data | More RAM, tiered storage, isolate replay consumers |
| GC pauses on broker | Oversized heap | 6–8 GiB heap, G1GC; leave RAM to page cache |
| Leader imbalance after restarts | Preferred leaders not restored | `auto.leader.rebalance.enable=true` or run preferred election |
| Cross-AZ data-transfer bill | Consumers fetching from remote-AZ leaders | `replica.selector.class=org.apache.kafka.common.replica.RackAwareReplicaSelector` + consumer `client.rack` |

**Broker baseline:**

```properties
num.network.threads=6
num.io.threads=16
num.replica.fetchers=4
socket.send.buffer.bytes=1048576
socket.receive.buffer.bytes=1048576
replica.fetch.max.bytes=10485760
message.max.bytes=1048588
log.flush.interval.messages=9223372036854775807   # leave flushing to the OS (default)
```

**OS baseline:**

```bash
sysctl -w vm.swappiness=1
sysctl -w vm.dirty_background_ratio=5
sysctl -w vm.dirty_ratio=60
sysctl -w vm.max_map_count=262144      # ≥ 2 × total segment count (each .index/.timeindex is mmapped)
ulimit -n 100000                        # file handles: 3 per segment + sockets
# XFS or ext4, mounted noatime; one log.dirs entry per disk for JBOD
```

> **Key insight:** tune from the broker request path outward — idle-percent and request-queue metrics tell you whether the broker or the client is the bottleneck before any client knob is touched.

**Gotcha:** raising `message.max.bytes` on the broker without raising `replica.fetch.max.bytes`, consumer `max.partition.fetch.bytes` and producer `max.request.size` produces records that are accepted but cannot be replicated or consumed efficiently.

Full treatment: `deep-dives/kafka-performance-tuning.deep-dive.md`

---

## Monitoring and Alerting

**Broker JMX (MBean → meaning → alert):**

| MBean | Meaning | Alert shape |
|---|---|---|
| `kafka.server:type=ReplicaManager,name=UnderReplicatedPartitions` | Partitions whose ISR < RF on this broker as leader | `> 0` for 5 min → warn; tolerate during rolling restarts |
| `kafka.server:type=ReplicaManager,name=UnderMinIsrPartitionCount` | Partitions below `min.insync.replicas` — `acks=all` writes failing | `> 0` for 1 min → page |
| `kafka.controller:type=KafkaController,name=OfflinePartitionsCount` | Partitions with no leader — unavailable | `> 0` → page immediately |
| `kafka.controller:type=KafkaController,name=ActiveControllerCount` | 1 on the active controller, 0 elsewhere | Cluster sum `!= 1` for 1 min → page |
| `kafka.server:type=ReplicaManager,name=IsrShrinksPerSec` / `IsrExpandsPerSec` | ISR membership churn | Sustained shrink rate > 0 outside deploys → warn (ISR flapping) |
| `kafka.server:type=KafkaRequestHandlerPool,name=RequestHandlerAvgIdlePercent` | Fraction of time I/O threads are idle (0–1) | `< 0.3` for 10 min → warn; `< 0.1` → page |
| `kafka.network:type=SocketServer,name=NetworkProcessorAvgIdlePercent` | Network thread idle fraction | `< 0.3` → warn |
| `kafka.network:type=RequestChannel,name=RequestQueueSize` | Requests waiting for an I/O thread | Sustained growth → warn |
| `kafka.network:type=RequestMetrics,name=TotalTimeMs,request=Produce` | Produce latency breakdown (also `RequestQueueTimeMs`, `LocalTimeMs`, `RemoteTimeMs`) | p99 over SLO → warn |
| `kafka.controller:type=ControllerStats,name=UncleanLeaderElectionsPerSec` | Unclean elections (data loss) | `> 0` → page + incident |
| `kafka.server:type=BrokerTopicMetrics,name=BytesInPerSec` / `BytesOutPerSec` | Throughput | Capacity dashboards; alert on % of NIC |
| `kafka.log:type=LogFlushStats,name=LogFlushRateAndTimeMs` | Flush latency (disk health) | p99 spike → investigate disk |
| Disk free on `log.dirs` (node exporter) | Remaining space | `< 25%` warn, `< 15%` page |

**Client metrics:**

| Metric | Side | Meaning | Alert shape |
|---|---|---|---|
| `kafka.consumer:type=consumer-fetch-manager-metrics,client-id=*` → `records-lag-max` | Consumer | Max lag across assigned partitions | Per group: lag rising for 15 min *and* above threshold |
| Group lag via `kafka-consumer-groups.sh` / Burrow / exporter | External | Committed offset vs LEO per partition | Prefer **time lag** (seconds behind) over offset count |
| `kafka.consumer:type=consumer-coordinator-metrics` → `rebalance-rate-per-hour` | Consumer | Rebalance frequency | > N/hour outside deploys → warn |
| `kafka.producer:type=producer-metrics` → `record-error-rate` | Producer | Failed sends | `> 0` sustained → page owning team |
| `kafka.producer:type=producer-metrics` → `buffer-available-bytes` | Producer | Accumulator headroom | Near 0 → warn |
| `request-latency-avg` / `request-latency-max` | Producer | Broker response time from client view | p99 over SLO |

```bash
# Offset lag per partition for one group
kafka-consumer-groups.sh --bootstrap-server k1:9092 --describe --group orders-svc
# GROUP  TOPIC   PARTITION  CURRENT-OFFSET  LOG-END-OFFSET  LAG    CONSUMER-ID  HOST  CLIENT-ID

# All under-replicated / unavailable partitions cluster-wide
kafka-topics.sh --bootstrap-server k1:9092 --describe --under-replicated-partitions
kafka-topics.sh --bootstrap-server k1:9092 --describe --unavailable-partitions
kafka-topics.sh --bootstrap-server k1:9092 --describe --under-min-isr-partitions
```

> **Key insight:** alert on user impact — `OfflinePartitionsCount`, `UnderMinIsrPartitionCount`, producer error rate, consumer time-lag. URP and idle-percent are leading indicators for dashboards and warnings, not pages.

**Gotcha:** an offset-lag threshold means different things per topic — 10,000 records is 0.1 s on a firehose and a day on an audit topic. Alert on lag trend or time lag, and on consumers that have *stopped committing* (lag flat but non-zero, no members).

Full treatment: `deep-dives/kafka-troubleshooting-playbook.deep-dive.md`

---

## Security

Four layers — encryption in transit (TLS), authentication (mTLS or SASL), authorisation (ACLs),
quotas. Each listener has its own `security.protocol`.

| `security.protocol` | Encryption | Authentication |
|---|---|---|
| `PLAINTEXT` | No | No |
| `SSL` | TLS | Optional mTLS (`ssl.client.auth=required`) |
| `SASL_PLAINTEXT` | No | SASL — credentials in clear for PLAIN |
| `SASL_SSL` | TLS | SASL |

**SASL mechanisms:**

| Mechanism | Credential store | Strengths | Weaknesses |
|---|---|---|---|
| `PLAIN` | JAAS file or custom callback | Simple | Password sent as-is — TLS mandatory; static file needs rolling restart to change |
| `SCRAM-SHA-256` / `SCRAM-SHA-512` | Cluster metadata (KRaft) / ZK | Salted challenge-response; users added live with `kafka-configs.sh` | No central IdP integration |
| `GSSAPI` (Kerberos) | KDC / Active Directory | Enterprise SSO, ticket-based | KDC dependency, clock skew, operational weight |
| `OAUTHBEARER` | External IdP (OIDC) | Short-lived tokens, central identity | Needs token endpoint config/callbacks; IdP outage blocks new logins |

```properties
# Broker listener: SASL_SSL with SCRAM
listeners=SASL_SSL://:9094,CONTROLLER://:9093
listener.security.protocol.map=SASL_SSL:SASL_SSL,CONTROLLER:SSL
sasl.enabled.mechanisms=SCRAM-SHA-512
sasl.mechanism.inter.broker.protocol=SCRAM-SHA-512
inter.broker.listener.name=SASL_SSL
ssl.keystore.location=/etc/kafka/tls/broker.p12
ssl.keystore.type=PKCS12
ssl.truststore.location=/etc/kafka/tls/truststore.p12
ssl.endpoint.identification.algorithm=https
authorizer.class.name=org.apache.kafka.metadata.authorizer.StandardAuthorizer
allow.everyone.if.no.acl.found=false
super.users=User:admin
```

```bash
# Create a SCRAM user
kafka-configs.sh --bootstrap-server k1:9094 --command-config admin.properties \
  --alter --add-config 'SCRAM-SHA-512=[iterations=8192,password=<from-secret-store>]' \
  --entity-type users --entity-name orders-svc

# Producer ACLs (Write + Describe + Create on topic; cluster IdempotentWrite not needed since 2.8, KIP-679)
kafka-acls.sh --bootstrap-server k1:9094 --command-config admin.properties \
  --add --allow-principal User:orders-svc --producer --topic orders

# Consumer ACLs (Read on topic + Read on group)
kafka-acls.sh --bootstrap-server k1:9094 --command-config admin.properties \
  --add --allow-principal User:billing-svc --consumer --topic orders --group billing-svc

# Prefixed ACL for a team namespace
kafka-acls.sh --bootstrap-server k1:9094 --command-config admin.properties \
  --add --allow-principal User:team-pay --operation All \
  --topic pay. --resource-pattern-type prefixed

kafka-acls.sh --bootstrap-server k1:9094 --command-config admin.properties --list --topic orders
```

| ACL concept | Values |
|---|---|
| Resource types | `Topic`, `Group`, `Cluster`, `TransactionalId`, `DelegationToken`, `User` |
| Pattern types | `literal`, `prefixed` (`match` for queries) |
| Operations | `Read`, `Write`, `Create`, `Delete`, `Alter`, `Describe`, `ClusterAction`, `DescribeConfigs`, `AlterConfigs`, `IdempotentWrite`, `All` |
| Evaluation | Any matching `Deny` wins over `Allow` |

- **Authorizer** — `StandardAuthorizer` in KRaft; `kafka.security.authorizer.AclAuthorizer` in ZK mode.
- **mTLS principal** — default is the full certificate DN; map it with `ssl.principal.mapping.rules` (e.g. extract CN).
- **Quotas** — `producer_byte_rate`, `consumer_byte_rate`, `request_percentage` per user/client-id via `kafka-configs.sh --entity-type users|clients`.

> **Key insight:** authentication without `allow.everyone.if.no.acl.found=false` is identity logging, not access control — every authenticated principal can still read every topic with no ACL.

**Gotcha:** transactional producers need `Write` + `Describe` on `TransactionalId`, and Kafka Streams apps need `Create` on internal topics with their `application.id` prefix — missing these surfaces as `TransactionalIdAuthorizationException` or startup failures, not as clear ACL errors.

Full treatment: `deep-dives/kafka-security-hardening.deep-dive.md`

---

## Kafka Connect

Framework for moving data between Kafka and external systems with pluggable connectors — no
custom producer/consumer code.

```
            ┌──────────────── Connect cluster (group.id=connect-prod) ──────────────┐
 Source DB ─┤ Worker 1: [jdbc-source task0] [s3-sink task1]                         │
            │ Worker 2: [jdbc-source task1] [s3-sink task0]   REST :8083            │
            │ Worker 3: [s3-sink task2]                                             │
            └───────┬───────────────────────────────┬───────────────────────────────┘
                    │ configs / offsets / status    │ data
                    ▼                               ▼
        connect-configs  connect-offsets  connect-status        Kafka topics ──► S3
        (compacted, RF=3)
```

| Mode | State | Scaling | Use |
|---|---|---|---|
| Standalone | Local offset file | Single process | Dev, edge agents |
| Distributed | Three compacted Kafka topics | Workers form a group; tasks rebalance across workers | Production |

```properties
# connect-distributed.properties
bootstrap.servers=k1:9092,k2:9092,k3:9092
group.id=connect-prod
config.storage.topic=connect-configs
offset.storage.topic=connect-offsets
status.storage.topic=connect-status
config.storage.replication.factor=3
offset.storage.replication.factor=3
status.storage.replication.factor=3
key.converter=org.apache.kafka.connect.storage.StringConverter
value.converter=io.confluent.connect.avro.AvroConverter
value.converter.schema.registry.url=http://schema-registry:8081
plugin.path=/opt/connect/plugins
```

**Converters:**

| Converter | Wire format | Schema | Notes |
|---|---|---|---|
| `org.apache.kafka.connect.json.JsonConverter` | JSON | Inline envelope if `schemas.enable=true` | Envelope bloats every message; `false` loses types |
| `org.apache.kafka.connect.storage.StringConverter` | UTF-8 string | None | Keys |
| `org.apache.kafka.connect.converters.ByteArrayConverter` | Raw bytes | None | Pass-through |
| Avro / Protobuf / JSON Schema converters | Binary + schema id | Schema registry | Production default for typed data |

**Sink connector with DLQ:**

```json
{
  "name": "orders-s3-sink",
  "config": {
    "connector.class": "<sink connector class>",
    "tasks.max": "6",
    "topics": "orders",
    "errors.tolerance": "all",
    "errors.deadletterqueue.topic.name": "dlq.orders-s3-sink",
    "errors.deadletterqueue.topic.replication.factor": "3",
    "errors.deadletterqueue.context.headers.enable": "true",
    "errors.log.enable": "true",
    "errors.retry.timeout": "300000",
    "transforms": "route",
    "transforms.route.type": "org.apache.kafka.connect.transforms.RegexRouter",
    "transforms.route.regex": "(.*)",
    "transforms.route.replacement": "archive-$1"
  }
}
```

```bash
curl -s -X PUT -H 'Content-Type: application/json' \
  --data @orders-s3-sink.config.json http://connect:8083/connectors/orders-s3-sink/config
curl -s http://connect:8083/connectors/orders-s3-sink/status
curl -s -X POST 'http://connect:8083/connectors/orders-s3-sink/restart?includeTasks=true&onlyFailed=true'
curl -s -X PUT http://connect:8083/connectors/orders-s3-sink/pause
```

- **DLQ scope** — `errors.deadletterqueue.*` applies to **sink** connectors and covers converter/transform failures; errors inside the connector's `put()` depend on the connector.
- **`tasks.max`** — upper bound; a sink cannot use more tasks than input partitions.
- **Connector status vs task status** — connector `RUNNING` with a task `FAILED` is common; always check tasks.

> **Key insight:** Connect is a consumer group of workers — rebalances, lag and `max.poll.interval.ms` problems all apply. Monitor sink lag on the `connect-<connector-name>` consumer group like any other consumer.

**Gotcha:** `errors.tolerance=all` without monitoring the DLQ topic converts failures into silent data loss — and without `errors.deadletterqueue.topic.name` it simply drops bad records.

---

## Kafka Streams and ksqlDB

| | Kafka Streams | ksqlDB |
|---|---|---|
| Form | Java library embedded in your app | Server cluster executing SQL-like queries (built on Streams) |
| Deployment | Your app's pods/instances | Separate ksqlDB servers |
| Scaling unit | Stream task = input partition; app instances share `application.id` | Same, managed by server |
| State | Local RocksDB + compacted changelog topics | Same |
| Language | Java/Scala DSL or Processor API | SQL dialect |
| Licence | Apache 2.0 | Confluent Community Licence |
| Use when | Logic belongs in a service; full control | Analysts/ops need streaming queries without a codebase |

```
input topic (12 partitions) ──► 12 stream tasks ──► state store (RocksDB) ──► output topic
                                       │                    │
                                       │                    └─► <app-id>-<store>-changelog (compacted)
                                       └─► repartition topic (<app-id>-...-repartition) on key change
```

| Concept | Meaning |
|---|---|
| **KStream** | Record stream — every record is an event |
| **KTable** | Changelog view — latest value per key, partitioned |
| **GlobalKTable** | Full copy of a table on every instance — joins without co-partitioning |
| **Co-partitioning** | Join inputs must have the same partition count and key partitioning |
| **Standby replicas** | `num.standby.replicas` — warm state copies for fast failover |
| **EOS** | `processing.guarantee=exactly_once_v2` |

```properties
application.id=orders-enricher
bootstrap.servers=k1:9092
processing.guarantee=exactly_once_v2
num.standby.replicas=1
replication.factor=3
state.dir=/var/lib/kstreams
```

```sql
-- ksqlDB: windowed count from a stream
CREATE STREAM orders (order_id VARCHAR KEY, amount DOUBLE, country VARCHAR)
  WITH (KAFKA_TOPIC='orders', VALUE_FORMAT='AVRO');

CREATE TABLE orders_per_country AS
  SELECT country, COUNT(*) AS cnt
  FROM orders WINDOW TUMBLING (SIZE 1 MINUTE)
  GROUP BY country
  EMIT CHANGES;
```

> **Key insight:** a Streams app is stateful infrastructure disguised as a stateless service — restarting a pod without persistent `state.dir` or standbys triggers a full changelog restore that can take longer than the outage you were fixing.

**Gotcha:** changing the number of input partitions or the topology of a running Streams app (renamed operators, new repartition step) breaks state-store and internal-topic mapping; plan it as a migration with `kafka-streams-application-reset.sh`, not a deploy.

Full treatment: `deep-dives/kafka-streams-internals.deep-dive.md`

---

## Schema Management

Kafka brokers treat payloads as opaque bytes. Schema contracts are enforced by client
serializers and an external schema registry.

```
Producer ─ serialize(record) ─► registry: register/lookup subject "orders-value" → id 42
         ─ send [magic 0x0][id 42][avro bytes] ─► Kafka
Consumer ◄─ read id 42 ─► registry: fetch schema 42 (cached) ─► deserialize
```

| Compatibility mode | Allowed change | Upgrade order |
|---|---|---|
| `BACKWARD` (common default) | New schema reads old data — delete fields, add optional fields | Consumers first |
| `FORWARD` | Old schema reads new data — add fields, delete optional fields | Producers first |
| `FULL` | Both | Either |
| `*_TRANSITIVE` | Check against all previous versions, not just the latest | As above |
| `NONE` | Anything | Breakage is on you |

| Format | Schema evolution | Size | Tooling |
|---|---|---|---|
| Avro | Strong; defaults drive compatibility | Compact | Mature registry support |
| Protobuf | Field numbers; never reuse | Compact | Strong cross-language codegen |
| JSON Schema | Weakest semantics | Large | Easy debugging |

- **Subject naming** — `TopicNameStrategy` (`<topic>-value`) by default; `RecordNameStrategy` allows multiple event types per topic.
- **CI gate** — run compatibility checks against the registry in the pipeline before deploy; set `auto.register.schemas=false` in production producers.

> **Key insight:** the schema registry is a hard runtime dependency of every typed producer and of every consumer seeing a new schema id — run it highly available and back up its `_schemas` topic.

**Gotcha:** deleting a subject (soft delete) does not remove ids already embedded in retained messages; a hard delete can make old records undeserializable for replays and new consumer groups.

Full treatment: `13-messaging-streaming/deep-dives/schema-evolution-and-registry.deep-dive.md`

---

## Operations Runbook

All commands run against a client config with credentials; examples omit
`--command-config admin.properties` for brevity.

**Topics and configs:**

```bash
kafka-topics.sh --bootstrap-server k1:9092 --create --topic orders \
  --partitions 48 --replication-factor 3 \
  --config min.insync.replicas=2 --config retention.ms=259200000

kafka-topics.sh --bootstrap-server k1:9092 --describe --topic orders
kafka-topics.sh --bootstrap-server k1:9092 --alter --topic orders --partitions 64   # irreversible; remaps keys

kafka-configs.sh --bootstrap-server k1:9092 --entity-type topics --entity-name orders \
  --alter --add-config retention.ms=604800000
kafka-configs.sh --bootstrap-server k1:9092 --entity-type topics --entity-name orders --describe
kafka-configs.sh --bootstrap-server k1:9092 --entity-type brokers --entity-default \
  --alter --add-config log.cleaner.threads=2                                         # dynamic broker config
```

**Partition reassignment:**

```json
// topics-to-move.json
{ "version": 1, "topics": [ { "topic": "orders" } ] }
```

```bash
# 1. Generate a proposal (does not move anything)
kafka-reassign-partitions.sh --bootstrap-server k1:9092 \
  --topics-to-move-json-file topics-to-move.json --broker-list "1,2,3,4,5" --generate
# Save "Current partition replica assignment" as rollback.json
# Save "Proposed partition reassignment configuration" as reassign.json
```

```json
// reassign.json (edited/explicit form)
{
  "version": 1,
  "partitions": [
    { "topic": "orders", "partition": 0, "replicas": [1, 2, 3], "log_dirs": ["any", "any", "any"] },
    { "topic": "orders", "partition": 1, "replicas": [2, 3, 4], "log_dirs": ["any", "any", "any"] }
  ]
}
```

```bash
# 2. Execute with a replication throttle (bytes/s per broker)
kafka-reassign-partitions.sh --bootstrap-server k1:9092 \
  --reassignment-json-file reassign.json --execute --throttle 50000000

# 3. Poll; --verify also removes the throttle once complete
kafka-reassign-partitions.sh --bootstrap-server k1:9092 \
  --reassignment-json-file reassign.json --verify

# Abort an in-progress reassignment
kafka-reassign-partitions.sh --bootstrap-server k1:9092 \
  --reassignment-json-file reassign.json --cancel
```

**Leader election:**

```bash
# Move leadership back to preferred (first) replicas after restarts
kafka-leader-election.sh --bootstrap-server k1:9092 --election-type PREFERRED --all-topic-partitions

# Last resort for an offline partition with no live ISR member — accepts data loss
kafka-leader-election.sh --bootstrap-server k1:9092 --election-type UNCLEAN \
  --topic orders --partition 7
```

**Consumer offset reset** (group must have no active members):

```bash
kafka-consumer-groups.sh --bootstrap-server k1:9092 --group billing-svc --describe --members

# Always dry-run first (default when neither --dry-run nor --execute is given)
kafka-consumer-groups.sh --bootstrap-server k1:9092 --group billing-svc --topic orders \
  --reset-offsets --to-datetime 2026-11-30T00:00:00.000Z --dry-run

kafka-consumer-groups.sh --bootstrap-server k1:9092 --group billing-svc --topic orders \
  --reset-offsets --to-datetime 2026-11-30T00:00:00.000Z --execute

# Other targets
#   --to-earliest | --to-latest | --to-offset 12345 | --shift-by -1000 | --by-duration PT2H
#   --topic orders:0,3 (specific partitions) | --all-topics
#   --export > offsets.csv  then  --from-file offsets.csv --execute   (save + restore)
```

**Broker decommission (KRaft):**

```text
1. Generate reassignment excluding the broker:  --broker-list "1,2,3,4,5" (broker 6 removed)
2. Execute with --throttle; --verify until complete
3. Confirm empty:  kafka-log-dirs.sh --bootstrap-server k1:9092 --describe --broker-list 6
4. Stop the broker process (controlled shutdown)
5. kafka-cluster.sh unregister --bootstrap-server k1:9092 --id 6
6. Remove from monitoring, DNS, advertised endpoints
```

**Rolling restart (one broker at a time):**

```bash
for b in k1 k2 k3 k4 k5 k6; do
  ssh "$b" 'sudo systemctl restart kafka'            # SIGTERM → controlled shutdown migrates leaders first
  # Wait until the restarted broker is back in every ISR
  # exit status matters: an unreachable bootstrap also prints nothing on stdout
  until out=$(kafka-topics.sh --bootstrap-server k1:9092,k2:9092,k3:9092 --describe --under-replicated-partitions) && [ -z "$out" ]; do
    sleep 10
  done
done
kafka-leader-election.sh --bootstrap-server k1:9092 --election-type PREFERRED --all-topic-partitions
```

| Pre-flight check | Command / condition |
|---|---|
| No URP before starting | `--describe --under-replicated-partitions` is empty |
| No offline partitions | `--describe --unavailable-partitions` is empty |
| Controller quorum healthy | `kafka-metadata-quorum.sh describe --status` shows all voters, low lag |
| `controlled.shutdown.enable=true` | Default; leaders move before the process exits |
| Not the active controller last (dedicated controllers) | Restart followers first, leader last |

> **Key insight:** every disruptive operation has the same shape — check URP empty, change one thing, wait for URP empty, then rebalance leaders. Skipping the wait is how a routine roll becomes an `UnderMinIsr` outage.

**Gotcha:** forgetting `--verify` after a throttled reassignment leaves `leader.replication.throttled.rate` / `follower.replication.throttled.rate` in place indefinitely — later broker recovery replicates at the throttled rate.

Full treatment: `deep-dives/partition-reassignment-and-rebalancing-ops.deep-dive.md`

---

## Multi-DC and Disaster Recovery

| Pattern | Mechanism | RPO | RTO | Trade-off |
|---|---|---|---|---|
| Stretched cluster (3 AZs, one region) | `broker.rack` per AZ, RF=3, `min.insync.replicas=2` | 0 | Seconds (auto leader election) | Cross-AZ latency on `acks=all`; not viable across distant regions |
| Active-passive (MM2) | Async replication primary → DR | Replication lag (seconds–minutes) | Minutes — repoint clients, translate offsets | Data in flight lost; DR mostly idle |
| Active-active (MM2 both ways) | Each region produces locally, mirrors to the other | Replication lag | Near zero for producers | Consumers must handle prefixed remote topics and duplicate/merge semantics |
| Stretched across regions (2.5 DC) | Synchronous replicas in two DCs + tiebreaker controller | 0 | Seconds | Requires low-latency inter-DC links |

**MirrorMaker 2 (Connect-based):**

| Connector | Job |
|---|---|
| `MirrorSourceConnector` | Replicates topic data and topic configs; emits offset syncs |
| `MirrorCheckpointConnector` | Translates consumer-group offsets into `<source>.checkpoints.internal` on the target |
| `MirrorHeartbeatConnector` | Emits heartbeats for end-to-end liveness and topology discovery |

```properties
# mm2.properties — run with connect-mirror-maker.sh mm2.properties
clusters=primary,dr
primary.bootstrap.servers=p1:9092,p2:9092,p3:9092
dr.bootstrap.servers=d1:9092,d2:9092,d3:9092

primary->dr.enabled=true
primary->dr.topics=orders|payments|.*-events
primary->dr.groups=.*
dr->primary.enabled=false

replication.factor=3
sync.topic.configs.enabled=true
sync.group.offsets.enabled=true
sync.group.offsets.interval.seconds=30
emit.checkpoints.interval.seconds=30
offset-syncs.topic.location=target
# Default DefaultReplicationPolicy renames to "primary.orders"; IdentityReplicationPolicy keeps names
replication.policy.class=org.apache.kafka.connect.mirror.DefaultReplicationPolicy
```

```
primary: orders  ──MirrorSource──►  dr: primary.orders
primary: group billing-svc @ offset 10,500
          └──MirrorCheckpoint──►  dr: primary.checkpoints.internal  (billing-svc → primary.orders @ 10,480)
                                   sync.group.offsets.enabled → written into dr __consumer_offsets
```

- **Offset translation** — source and target offsets differ (retention, compaction, transactions). Checkpoints are approximate and lag by the checkpoint interval; consumers resume slightly *behind* → duplicates, not loss.
- **Loop prevention** — `DefaultReplicationPolicy` prefixes with the source alias and never re-mirrors a topic whose prefix is the target. `IdentityReplicationPolicy` disables this — do not use it for active-active.
- **Group sync safety** — MM2 writes translated offsets only for groups with no active members on the target.

**DR failover checklist:**

| Step | Action |
|---|---|
| 1 | Record MM2 replication lag at the moment of failure — this is the RPO you actually got |
| 2 | Stop producers to primary (or confirm primary is down) |
| 3 | Confirm translated group offsets exist on DR (`kafka-consumer-groups.sh --describe` on DR) |
| 4 | Repoint consumers to DR — `primary.<topic>` names unless identity policy |
| 5 | Repoint producers to DR topics |
| 6 | Plan failback: reverse MM2 direction, resync, then cut back during a window |

> **Key insight:** RPO for MM2-based DR equals replication lag plus checkpoint interval — measure both continuously and alert on them, or the first real failover is where you discover the number.

**Gotcha:** consumers on the DR side that hard-code topic names break on `primary.`-prefixed topics; subscribe by pattern (`(primary\.)?orders`) or plan the naming policy before go-live.

Full treatment: `deep-dives/mirrormaker-multi-datacenter.deep-dive.md`

---

## Common Production Failure Patterns

Generic messaging failures (unmonitored lag, non-idempotent consumers, hot keys, unbounded
retries) are listed in `13-messaging-streaming/messaging-streaming.md`. Kafka-specific ones:

| Pattern | Trigger | Symptom | Prevention / fix |
|---|---|---|---|
| **`max.poll.interval.ms` eviction loop** | Slow processing × large `max.poll.records` | `CommitFailedException`, same records reprocessed, lag sawtooth | Lower `max.poll.records`; async processing with paused partitions |
| **Rebalance storm on deploy** | Eager assignor, no static membership, rolling restart | Group-wide pauses every pod restart | `CooperativeStickyAssignor` + `group.instance.id`; KIP-848 protocol on 4.0 |
| **`acks=all` outage from a single broker** | `min.insync.replicas` = RF | `NotEnoughReplicasException` during any restart | `min.insync.replicas = RF − 1` |
| **Silent loss with `acks=1`** | Leader crash before followers fetch | Gaps in downstream data, no errors | `acks=all` + `min.insync.replicas=2` |
| **Unclean election data loss** | `unclean.leader.election.enable=true` or manual UNCLEAN election | Offsets go backwards, consumers see `OFFSET_OUT_OF_RANGE` | Keep false; alert on `UncleanLeaderElectionsPerSec` |
| **Disk full on one broker** | Skewed partitions, retention change, stuck compaction | Broker marks log dir offline, partitions go under-replicated | Alert at 75%; rebalance; check `kafka-log-dirs.sh`; cleaner thread alive |
| **Key remap after partition increase** | `--alter --partitions` on keyed topic | Per-key ordering broken across old/new partitions | Over-provision; or migrate to a new topic |
| **Hung transaction blocks consumers** | Producer crashed mid-transaction | `read_committed` consumers stuck at LSO | Short `transaction.timeout.ms`; stable `transactional.id` so restart fences/aborts |
| **Wrong `advertised.listeners`** | NAT/K8s/LB in path | Bootstrap OK, then timeouts on produce/fetch | Per-network listener; test from the client network |
| **Consumer offsets expired** | Group idle longer than `offsets.retention.minutes` (7 d) | Restarted consumer jumps to `auto.offset.reset` | Raise retention for batch groups; set `auto.offset.reset` deliberately |
| **Leader imbalance** | Restarts without preferred election | One broker hot on CPU/network | `auto.leader.rebalance.enable=true`; run preferred election after rolls |
| **Throttle left behind** | Reassignment without `--verify` | Slow ISR recovery months later | Always `--verify`; audit `*.replication.throttled.*` configs |
| **Controller quorum loss** | 2 of 3 controllers down | No elections; leaderless partitions accumulate | Dedicated controllers in 3 AZs; alert on `ActiveControllerCount` |
| **Schema break** | Incompatible schema deployed | Consumer deserialisation exceptions, DLQ floods | Registry compatibility checks in CI; `auto.register.schemas=false` |
| **Connect task silently failed** | Task `FAILED` while connector `RUNNING` | Sink lag grows, no errors in app | Alert on task status via REST/JMX and on sink group lag |

> **Key insight:** most Kafka incidents are configuration contracts violated between parties that never talked — producer `acks` vs topic `min.insync.replicas`, consumer processing time vs `max.poll.interval.ms`, partition count vs key ordering. Write the contract per topic and check it in review.

**Gotcha:** the first command in any Kafka incident is `kafka-topics.sh --describe --under-replicated-partitions` plus `--unavailable-partitions` — it separates "cluster problem" from "client problem" in seconds.

Full treatment: `deep-dives/kafka-troubleshooting-playbook.deep-dive.md`
