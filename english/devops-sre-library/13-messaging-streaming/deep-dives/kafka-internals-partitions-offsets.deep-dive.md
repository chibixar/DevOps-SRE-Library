# Deep Dive: Kafka Internals — Partitions, Offsets & Consumer Groups

## The Partition Log: Physical Structure

Each partition is physically stored as an ordered, append-only sequence of **segment files** on disk — not one giant file, but a series of segments (rolled over based on size or time configuration) that can be independently managed (deleted once fully aged out per retention policy, without needing to rewrite a massive single file).

```
Partition 0 directory structure (simplified):
00000000000000000000.log       <- segment starting at offset 0
00000000000000000000.index     <- offset -> physical file position index
00000000000000000000.timeindex <- timestamp -> offset index
00000000000005368709.log       <- next segment, starting at offset 5368709
00000000000005368709.index
```

| File | Maps | Used for |
|---|---|---|
| `.index` | Logical offset → physical byte position in the `.log` segment, O(log n) lookup | Finding "the message at offset 12345" without a linear scan of the log file, which doesn't scale |
| `.timeindex` | Timestamp → offset | Time-based seeks ("first message at or after this timestamp") — consumers starting from a point in time rather than a specific offset |

```bash
kafka-dump-log.sh --files /var/kafka-logs/order-events-0/00000000000000000000.log --print-data-log
```

---

## Why Append-Only Sequential Writes Are Fast

- **Sequential I/O** — Kafka relies almost entirely on appending to the end of the current segment file rather than random-access reads/writes. Sequential I/O on both spinning disks and SSDs achieves dramatically higher throughput than random I/O (see `01-linux-systems` for the general disk I/O characteristics).
- **Deliberate design** — avoids the random-access patterns a traditional "update records in place" message store would need.
- **Zero-copy** — the `sendfile()` syscall transfers data directly from the filesystem page cache to the network socket buffer, bypassing a copy through user-space application memory entirely. Brokers serve reads at close to the network's raw throughput limit for data still resident in the page cache.
- **RAM for page cache** — brokers benefit enormously from enough RAM for the OS page cache to hold recently-written data: not necessarily the entire retained log, but at least the "hot" recent portion most consumers actively read.

> **Key insight:** a page-cache hit avoids an actual disk read entirely — broker RAM sizing is page-cache sizing.

---

## Replication: In-Sync Replica Sets (ISR)

Each partition has one **leader** replica (handling all reads/writes for that partition) and zero or more **follower** replicas that continuously fetch from the leader to stay caught up. The **In-Sync Replica set (ISR)** is the subset of replicas (including the leader) that are considered sufficiently caught-up to be eligible for leader election if the current leader fails.

```bash
kafka-topics.sh --describe --topic order-events --bootstrap-server localhost:9092
# Output shows: Leader, Replicas, Isr (in-sync replica set) per partition
```

**`acks` configuration determines the durability/latency trade-off for producers**:

| `acks` setting | Behavior | Durability | Latency |
|---|---|---|---|
| `acks=0` | Producer doesn't wait for any acknowledgment | Weakest — message can be lost if the leader fails before even persisting it | Lowest |
| `acks=1` | Producer waits for the leader to persist the message locally | Message is lost if the leader fails before followers replicate it | Moderate |
| `acks=all` (or `-1`) | Producer waits for all **in-sync replicas** to acknowledge | Strongest — message survives as long as at least one ISR member survives | Highest |

**The `min.insync.replicas` interaction with `acks=all`:**

- **`acks=all` alone** — only guarantees the message reached whatever the *current* ISR set is.
- **Degraded case** — ISR shrunk to just the leader (all followers fell behind and were removed): `acks=all` with ISR size 1 gives the same durability as `acks=1`, despite the producer requesting the strongest setting.
- **`min.insync.replicas` sets a floor** — if ISR size is below it, the broker rejects writes entirely (error to the producer) instead of silently accepting weaker-than-intended durability.
- **Why it matters** — this is the actual mechanism that makes `acks=all` meaningful in practice: refuse to proceed rather than silently degrade.

**Gotcha:** setting `acks=all` without an appropriate `min.insync.replicas` doesn't provide the durability guarantee engineers often assume — a frequently-missed configuration detail.

```properties
# Broker/topic configuration
min.insync.replicas=2
# Producer configuration
acks=all
```

With `replication.factor=3` and `min.insync.replicas=2`, the system tolerates **one** broker failure while continuing to accept writes with the strong durability guarantee — losing a second broker (dropping ISR below 2) causes writes to be rejected rather than silently proceeding with weaker guarantees, a deliberate, explicit availability-vs-durability trade-off point.

---

## Consumer Group Rebalancing: The Protocol in Detail

When consumer group membership changes, a **group coordinator** (one specific broker, elected per consumer group) orchestrates a rebalance. The classic protocol (still the client default, `group.protocol=classic`) has two phases; with the KIP-848 `consumer` protocol (GA in Kafka 4.0) the coordinator computes assignments itself and `partition.assignment.strategy` cannot be set:

1. **JoinGroup phase**: every consumer in the group sends a JoinGroup request to the coordinator; the coordinator selects one consumer as the **group leader** (not to be confused with a partition leader — this is a role within the consumer group's rebalance protocol specifically) and sends it the full membership list.
2. **SyncGroup phase**: the group leader computes the actual partition assignment (using a configurable assignment strategy — range, round-robin, sticky, or cooperative-sticky) and sends the computed assignment back to the coordinator, which distributes each consumer's specific assignment to it via the SyncGroup response.

**Why "sticky" assignment strategies matter operationally:**

- **Naive strategies (range, round-robin)** — recompute the *entire* assignment from scratch on every rebalance, potentially moving partitions to *different* consumers even when only one consumer joined/left.
- **Cost of movement** — each consumer flushes in-memory state tied to previously-assigned partitions; a newly-assigned consumer rebuilds state (local caches, in-memory aggregation windows) for partitions it didn't own.
- **Sticky assignor** — minimizes partition movement: keeps existing assignments stable where possible and reassigns only partitions that must move (e.g. the departed consumer's) — directly reducing rebalance disruption.

**Cooperative rebalancing (incremental cooperative rebalancing, via the `CooperativeStickyAssignor`)** goes further:

| Rebalance style | During a rebalance |
|---|---|
| Traditional "stop-the-world" (eager) | Every consumer pauses processing on ALL its partitions for the entire rebalance, even partitions that won't be reassigned |
| Cooperative | Consumers keep processing partitions not changing hands; only the partitions affected by the membership change pause/move |

- **Where it pays off** — large consumer groups, where one consumer joining/leaving used to pause the *entire* group even though only a small fraction of partitions typically need to move.

```properties
partition.assignment.strategy=org.apache.kafka.clients.consumer.CooperativeStickyAssignor
```

---

## Offset Management: `__consumer_offsets`

Consumer group offsets (which offset has been successfully processed, per partition, per consumer group) are themselves stored in a special internal Kafka topic, `__consumer_offsets` — not in an external database, and not (in modern Kafka) in ZooKeeper, which was the older pre-0.9 mechanism.

```bash
kafka-console-consumer.sh --topic __consumer_offsets --bootstrap-server localhost:9092 \
  --formatter org.apache.kafka.tools.consumer.OffsetsMessageFormatter --from-beginning
```

**Auto-commit vs manual commit, and the at-least-once implication:**

| Mode | When offsets commit | Guarantee |
|---|---|---|
| `enable.auto.commit=true` (the default in many client configurations) | Periodically on a timer, **independent of whether processing finished** up to that offset | At-least-once if each `poll()` batch is fully processed before the next `poll()`; records can be **lost** if processing is handed off and offsets are committed first |
| `enable.auto.commit=false` + explicit `commitSync()`/`commitAsync()` | Only after processing genuinely completes | True at-least-once |

- **Failure scenario** — records go to a worker thread, the next `poll()` auto-commits their offsets, the consumer crashes before the worker finishes: they are not re-read — effectively lost.

**Gotcha:** auto-commit is convenient, but its safety depends on the processing model — manual commit makes the point of commit explicit.

```java
// Manual commit AFTER processing completes — genuine at-least-once semantics
ConsumerRecords<String, String> records = consumer.poll(Duration.ofMillis(100));
for (ConsumerRecord<String, String> record : records) {
    processRecord(record);  // if this throws, we haven't committed yet — message will be redelivered
}
consumer.commitSync();  // only commit after the whole batch is successfully processed
```

---

## Exactly-Once Semantics: Kafka's Transactional API

Kafka's transactional producer/consumer API (`transactional.id`, idempotent producers) achieves what's marketed as "exactly-once" processing for Kafka-to-Kafka pipelines (consume from one topic, process, produce to another topic) specifically, by making the combination of "commit the consumer offset" and "produce the output message" **atomic** — either both happen, or neither does, even across a consumer failure mid-processing.

```properties
# Producer configuration for exactly-once semantics
enable.idempotence=true
transactional.id=my-transactional-processor
```

```java
producer.initTransactions();
producer.beginTransaction();
producer.send(outputRecord);
producer.sendOffsetsToTransaction(offsetsMap, consumerGroupMetadata);  // commit input offset AS PART of the same transaction
producer.commitTransaction();
```

**The scope limitation worth knowing explicitly:**

- **Covered** — the Kafka-internal read-process-write cycle.
- **Not covered** — external side effects during processing (writing to an external database, calling an external API), unless that system is separately brought into the same transactional boundary — which Kafka's API alone cannot do for an arbitrary external system.
- **Meaning of the marketing term** — "exactly-once" = "exactly-once for Kafka-to-Kafka data flow".

> **Key insight:** genuine exactly-once *end-to-end* behavior, including external side effects, still requires the idempotent-consumer pattern (Tier 1).
