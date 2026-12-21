# Deep Dive: Kafka Streams Internals

Kafka Streams is a **library**, not a cluster — there is no Streams server to operate. An
application embedding it is a plain JVM process that happens to be a Kafka consumer, a Kafka
producer, and a local RocksDB host at the same time. Nearly every operational surprise comes
from that third role. Consumer-group mechanics are assumed here; see
`13-messaging-streaming/deep-dives/kafka-internals-partitions-offsets.deep-dive.md`.

---

## Topology: The Execution Graph

A topology is a DAG of three node kinds, compiled from the DSL or declared directly with the
Processor API.

| Node type | Reads from | Writes to | Example |
|---|---|---|---|
| **Source** | A Kafka topic | Downstream processors | `builder.stream("orders")` |
| **Processor** | Upstream node | Downstream node(s), optionally a state store | `filter`, `map`, `aggregate`, `join` |
| **Sink** | Upstream node | A Kafka topic | `.to("enriched-orders")` |

```
         SOURCE: orders              SOURCE: customers
              |                             |
         KSTREAM-FILTER                KTABLE-SOURCE
              |                             |
              +------> KSTREAM-KTABLE-JOIN <+
                              |
                       KSTREAM-AGGREGATE ----> [STATE STORE: order-totals]
                              |                         |
                              |                    (changelog)
                              v                         v
                       SINK: order-summary    app-id-order-totals-changelog
```

```java
Topology topology = builder.build();
System.out.println(topology.describe());   // print this before every deploy
```

- **`topology.describe()` output is the contract** — it names every internal topic and store.
  Diff it between releases; an unexpected rename means data loss on upgrade.
- **Sub-topologies** are the unit that matters. The topology splits into sub-topologies at every
  point where data must be **repartitioned** (a `through`/`repartition` node, or any key-changing
  operation followed by an aggregation or join).
- **Each sub-topology is independently parallelised** — tasks are allocated per sub-topology,
  so a two-sub-topology app over 12 partitions yields 24 tasks, not 12.

> **Key insight:** a key-changing operation (`selectKey`, `map`, `flatMap`, `groupBy`) followed by
> a stateful operation silently inserts an internal **repartition topic**. That is a full extra
> round-trip through the broker — produce, replicate, re-consume — and it is the largest hidden
> cost in most Streams applications. `groupByKey` (no re-key) avoids it; `groupBy` does not.

**Gotcha:** internal topic names embed `application.id`. Changing `application.id` to "reset the
app" orphans every changelog and repartition topic and starts from an empty state store — not
a reset, a silent full-state loss plus permanent disk leakage of the old topics.

---

## Threads, Tasks and Partitions

```
application.id = order-processor      3 instances x num.stream.threads=2 = 6 stream threads
input topic "orders" = 12 partitions, single sub-topology  -> 12 tasks (0_0 .. 0_11)

  Instance A                Instance B                Instance C
  +---------------+         +---------------+         +---------------+
  | thread-1      |         | thread-1      |         | thread-1      |
  |  task 0_0     |         |  task 0_4     |         |  task 0_8     |
  |  task 0_1     |         |  task 0_5     |         |  task 0_9     |
  | thread-2      |         | thread-2      |         | thread-2      |
  |  task 0_2     |         |  task 0_6     |         |  task 0_10    |
  |  task 0_3     |         |  task 0_7     |         |  task 0_11    |
  +---------------+         +---------------+         +---------------+
```

| Concept | Rule |
|---|---|
| **Task count** | `max(partitions)` across the topics of each sub-topology, summed over sub-topologies |
| **Task ID** | `<subtopology>_<partition>` — e.g. `1_7` is sub-topology 1, partition 7 |
| **Thread** | Owns 0..N tasks, runs them **sequentially** in one poll loop. One consumer per thread |
| **Max useful parallelism** | Total tasks. Threads beyond that sit idle |
| **A task is the unit of assignment** | Tasks move between threads/instances on rebalance; partitions never split |

- **Tasks are not threads** — one slow task blocks every other task on the same thread, because
  a thread processes its tasks in a single loop. A single hot partition therefore degrades
  unrelated partitions co-located on that thread.
- **`num.stream.threads` vs instances** — threads share the JVM heap and RocksDB native memory;
  instances do not. For large state, prefer more instances over more threads.
- **Over-provisioning threads is pure waste** — 8 threads against 4 tasks leaves 4 threads idle
  while still holding consumer connections and memory.

```properties
application.id=order-processor
num.stream.threads=2
```

```bash
kafka-consumer-groups.sh --bootstrap-server b1:9092 --describe --group order-processor
# TOPIC   PARTITION  CURRENT-OFFSET  LOG-END-OFFSET  LAG   CONSUMER-ID
# orders  0          8847231         8847245         14    order-processor-...-StreamThread-1-consumer
```

**Gotcha:** the Streams consumer group ID **is** `application.id`. Two different applications
sharing an `application.id` silently join the same group, split the partitions between them, and
each sees half the data — with no error anywhere.

---

## State Stores, RocksDB and Changelogs

Every stateful operator (`aggregate`, `count`, `reduce`, windowed ops, table joins) is backed by
a **state store**: an embedded RocksDB instance on local disk, plus a Kafka topic that makes it
fault-tolerant.

```
   record in  --->  [ RocksDB: memtable -> SST files on local disk ]
                              |
                              +---> changelog topic  <app-id>-<store>-changelog
                                    cleanup.policy=compact
                                    key = store key, value = store value
                                    tombstone = key deleted
```

| Property | Detail |
|---|---|
| Store location | `${state.dir}/${application.id}/${task-id}/rocksdb/${store-name}` |
| Default `state.dir` | `/tmp/kafka-streams` — **always override this** |
| Changelog name | `<application.id>-<store-name>-changelog` |
| Changelog policy | `cleanup.policy=compact` (windowed stores: `compact,delete` with retention = window + grace) |
| Write path | Store write → changelog produce, both inside the same transaction under EOS |
| Recovery | Replay the changelog into a fresh RocksDB from the beginning |

- **The changelog is the source of truth, RocksDB is the cache** — losing the local disk costs
  recovery *time*, never correctness.
- **Changelog is compacted**, so its size tends toward the number of distinct keys, not the
  number of updates. See `log-compaction-internals.deep-dive.md`.
- **`in-memory` stores still have a changelog** — `Stores.inMemoryKeyValueStore()` removes the
  disk, not the recovery cost.
- **Disabling logging** (`Materialized.withLoggingDisabled()`) makes the store non-recoverable.
  Only valid for state that can be rebuilt from an external system.

```java
builder.stream("orders", Consumed.with(Serdes.String(), orderSerde))
    .groupByKey()
    .aggregate(
        OrderTotal::new,
        (key, order, total) -> total.add(order.amount()),
        Materialized.<String, OrderTotal, KeyValueStore<Bytes, byte[]>>as("order-totals")
            .withKeySerde(Serdes.String())
            .withValueSerde(orderTotalSerde)
            .withCachingEnabled()            // record cache: dedupes updates before emit
    )
    .toStream()
    .to("order-summary");
```

**RocksDB memory is off-heap and per-store-per-task.** This is the number one cause of
Streams containers being OOMKilled in Kubernetes despite a correctly sized `-Xmx`:

```
per task per store ≈ write_buffer_size × max_write_buffer_number + block_cache_size
default           ≈ 16 MB × 3 + 50 MB = 98 MB  (off-heap, invisible to the JVM)

12 tasks × 2 stores × 98 MB = 2.35 GB off-heap on one instance
```

```java
// Bound it with a SHARED cache and write-buffer manager across all stores in the process
public class BoundedRocksDBConfig implements RocksDBConfigSetter {
    private static final Cache CACHE = new LRUCache(512L * 1024 * 1024);
    private static final WriteBufferManager WBM = new WriteBufferManager(256L * 1024 * 1024, CACHE);
    @Override public void setConfig(String storeName, Options options, Map<String, Object> configs) {
        BlockBasedTableConfig t = (BlockBasedTableConfig) options.tableFormatConfig();
        t.setBlockCache(CACHE);
        t.setCacheIndexAndFilterBlocks(true);
        options.setTableFormatConfig(t);
        options.setWriteBufferManager(WBM);
    }
}
```

```properties
rocksdb.config.setter=com.example.BoundedRocksDBConfig
state.dir=/var/lib/kafka-streams
statestore.cache.max.bytes=10485760
```

**Gotcha:** `statestore.cache.max.bytes` (formerly `cache.max.bytes.buffering`) is the **record
cache**, which is a JVM-heap emit-deduplication buffer — entirely separate from the RocksDB
block cache. Tuning one when you meant the other is a common dead end. The record cache also
changes *output semantics*: a larger cache emits fewer, later intermediate updates downstream.

---

## KStream vs KTable vs GlobalKTable

| | `KStream` | `KTable` | `GlobalKTable` |
|---|---|---|---|
| Semantics | Event stream — each record is a fact | Changelog — each record upserts a key | Changelog, fully replicated |
| Duplicate key | Two independent events | Second replaces first | Second replaces first |
| `null` value | An ordinary record | **Tombstone** — deletes the key | Tombstone |
| Partitioning | Partitioned across tasks | Partitioned across tasks | **Every instance holds all partitions** |
| Co-partitioning required for join | Yes | Yes | **No** |
| Join triggers on | Left side only (stream side) | Either side | Stream side only |
| Memory/disk cost | None (stateless unless aggregated) | 1/N of the data per instance | **Full dataset on every instance** |
| Typical use | Transactions, clicks, telemetry | Current account balance, latest state | Small reference data: currency rates, country codes |

> **Key insight:** a `GlobalKTable` buys you freedom from co-partitioning by paying full
> replication on every instance *and* a full load at startup. It is correct for a 50k-row
> reference table and a disaster for a 50M-row entity table — a 20-instance deployment would
> hold 20 complete copies and each restart reloads the entire topic before processing begins.

**Gotcha:** `GlobalKTable` joins are **not** time-synchronised. The global store is updated by a
separate `GlobalStreamThread` on its own schedule, so a stream record can join against a version
of the reference data that is newer or older than its own timestamp. For anything where temporal
correctness matters, use a co-partitioned `KTable`.

---

## Co-Partitioning: The Hard Requirement

Two topics are co-partitioned when:

1. **Same number of partitions**, and
2. **Same partitioning strategy** on the same key type (identical serialized key bytes → same
   partition number).

```
         orders (12 partitions)        customers (12 partitions)
         key = customerId              key = customerId
                |                              |
         task 0_7 owns orders-7  +  customers-7   <- same customerId lands in both
```

If partition counts differ, Streams fails fast:

```
org.apache.kafka.streams.errors.TopologyException: Invalid topology:
  stream-stream join topics orders (12 partitions) and customers (6 partitions)
  are not co-partitioned
```

```java
// Fix by forcing a repartition to the matching count — costs a full topic round trip
KStream<String, Customer> aligned = customers
    .repartition(Repartitioned.<String, Customer>as("customers-aligned").withNumberOfPartitions(12));
```

**Gotcha:** co-partitioning silently breaks when a producer in another team's service uses a
custom partitioner, or writes `String` keys where Streams expects `byte[]`-identical encoding.
Partition *counts* match, the join compiles, and records simply never match — producing an
output that is quietly incomplete rather than an error.

---

## Joins

| Join | Left | Right | Windowed | Output when right side missing |
|---|---|---|---|---|
| **Stream–Stream** | `KStream` | `KStream` | **Required** (`JoinWindows`) | Inner: nothing. Left: `(l, null)` after window closes |
| **Stream–Table** | `KStream` | `KTable` | No | Inner: nothing. Left: `(l, null)` immediately |
| **Table–Table** | `KTable` | `KTable` | No (foreign-key variant exists) | Inner: tombstone. Left: `(l, null)` |
| **Stream–GlobalTable** | `KStream` | `GlobalKTable` | No | Inner: nothing. Left: `(l, null)` |

```java
// Stream-stream: both sides buffered in windowed state stores for the window duration
orders.join(shipments,
    (order, shipment) -> new Fulfilled(order, shipment),
    JoinWindows.ofTimeDifferenceAndGrace(Duration.ofMinutes(30), Duration.ofMinutes(5)),
    StreamJoined.with(Serdes.String(), orderSerde, shipmentSerde));

// Stream-table: lookup only, no buffering of the stream side
orders.join(customerTable, (order, customer) -> order.withCustomer(customer));
```

- **Stream–stream joins are the expensive one** — both sides are materialised into windowed
  stores for the full window + grace period, each with its own changelog. A 30-minute window on
  two 100 MB/min streams buffers ~6 GB of state.
- **Stream–table joins are asymmetric** — only a stream-side record triggers output. A table
  update does not retroactively emit joins for stream records that already passed.
- **Table–table joins emit on either side** — a single update to a widely-referenced row on the
  right can produce a burst of output records.

**Gotcha:** the stream–table join looks up the table's *current* value, not the value as of the
stream record's timestamp. Replaying historical data through a stream–table join therefore joins
old events against today's table, producing results that differ from what the live run produced.
This makes stream–table joins non-reproducible on reprocessing unless the table is also replayed.

---

## Windowing

| Type | Advances by | Overlapping | A record belongs to | Store cost |
|---|---|---|---|---|
| **Tumbling** | Window size | No | Exactly 1 window | 1× |
| **Hopping** | `advanceBy` < size | Yes | `size / advance` windows | **`size / advance`×** |
| **Sliding** | Event-driven | Yes | Windows where a pair is within the difference | Moderate |
| **Session** | Inactivity gap | No (merges) | A dynamically-sized session | Variable; merges on late arrival |

```java
TimeWindows.ofSizeAndGrace(Duration.ofMinutes(5), Duration.ofMinutes(1));            // tumbling
TimeWindows.ofSizeAndGrace(Duration.ofMinutes(5), Duration.ofMinutes(1))
           .advanceBy(Duration.ofMinutes(1));                                        // hopping: 5x writes
SlidingWindows.ofTimeDifferenceAndGrace(Duration.ofMinutes(5), Duration.ofMinutes(1));
SessionWindows.ofInactivityGapAndGrace(Duration.ofMinutes(10), Duration.ofMinutes(2));
```

- **Grace period is the late-arrival allowance.** After `window end + grace`, a late record is
  dropped and counted in `dropped-records-total`. Default grace was 24 hours in older versions
  and is `0` with the `...WithNoGrace` builders (`...AndGrace` sets it explicitly) — an easily-missed change.
- **Hopping windows multiply writes** — a 5-minute window advancing by 1 minute writes every
  record into 5 windows, with 5× the changelog traffic and 5× the store size.
- **Window retention must exceed size + grace**, or Streams rejects the topology.
- **Session windows merge retroactively** — a record arriving between two sessions merges them,
  emitting a tombstone for both old sessions and one record for the merged session.

**Gotcha:** windows are driven by **event time** (`timestamp.extractor`), which by default is the
record's embedded timestamp. If the topic has `message.timestamp.type=LogAppendTime` (broker default:
`log.message.timestamp.type`), every record carries broker-arrival time, and event-time windowing degrades into
processing-time windowing without any error — making out-of-order handling and grace periods
meaningless.

---

## Standby Replicas and the Restore Process

```
num.standby.replicas=1

  Instance A (ACTIVE task 0_3)          Instance B (STANDBY task 0_3)
  RocksDB  <--- changelog ---+          RocksDB <--- changelog (continuous tail read)
  processes records          |                  does NOT process records
                             +------------------+

  Instance A dies -> B's store is already ~current -> restore is seconds, not minutes
```

| Config | Effect |
|---|---|
| `num.standby.replicas` | Warm copies per task. `1` is the standard production value |
| `acceptable.recovery.lag` (default 10000) | A standby this close to the end is treated as "caught up" and may take the task immediately |
| `max.warmup.replicas` (default 2) | Cap on concurrent warm-up tasks, to bound restore-induced broker load |
| `probing.rebalance.interval.ms` (default 10 min) | How often Streams re-checks whether a warm-up is ready to be promoted |
| `task.assignor.class` | `HighAvailabilityTaskAssignor` (default) keeps tasks on lagging-but-live instances rather than moving them |

**Restore time estimation** — this is the number that determines your recovery SLO:

```
restore_seconds = changelog_bytes / effective_restore_throughput

effective throughput: 30-80 MB/s per task-thread, bounded by RocksDB bulk-write, not network.
Parallelism = number of restoring threads on the instance.
```

> **Key insight:** the High Availability assignor deliberately leaves a task on an instance whose
> state is *stale* while a warm-up copy catches up elsewhere, then migrates. This trades brief
> staleness for availability — the opposite of the older "move immediately, block on restore"
> behaviour. If you need strict freshness over availability, this is the knob to understand.

```java
// Observe restores — without this you are blind during recovery
streams.setGlobalStateRestoreListener(new StateRestoreListener() {
    public void onRestoreStart(TopicPartition tp, String store, long start, long end) {
        log.info("restore start {} {} records={}", store, tp, end - start);
    }
    public void onRestoreEnd(TopicPartition tp, String store, long totalRestored) {
        log.info("restore end {} {} restored={}", store, tp, totalRestored);
    }
    public void onBatchRestored(TopicPartition tp, String s, long end, long n) { }
});
```

**Gotcha:** standby replicas consume broker fetch bandwidth continuously and hold a full second
copy of the state on disk. `num.standby.replicas=1` doubles the cluster's Streams disk footprint
and adds steady changelog fetch traffic — budget for it rather than discovering it when the
disks fill.

---

## Exactly-Once v2

`exactly_once_v2` (EOSv2, Kafka 2.5+, the only supported EOS mode in 4.x) makes the
consume → update-state → produce → commit-offset cycle atomic.

| | `at_least_once` (default) | `exactly_once_v2` |
|---|---|---|
| Producers | One per thread | **One per thread** (v1 used one per *task*) |
| Commit interval default | 30000 ms | **100 ms** |
| Throughput cost | Baseline | ~5–15% typical |
| Latency cost | Baseline | +commit interval for downstream readers |
| On failure | Replays may duplicate output and double-count state | State and output roll back together |
| Downstream requirement | None | Consumers must set `isolation.level=read_committed` |

```properties
processing.guarantee=exactly_once_v2
commit.interval.ms=100
transaction.timeout.ms=60000
# broker-side, required:
transaction.state.log.replication.factor=3
transaction.state.log.min.isr=2
```

- **EOSv2 reduced producers from per-task to per-thread**, which is why it scales to large
  partition counts where v1 collapsed under transaction-coordinator load.
- **`read_committed` is mandatory downstream** — without it a reader sees aborted records and
  exactly-once was pointless.
- **`transaction.timeout.ms` must exceed the longest time a transaction stays open** (commit
  interval plus the slowest processing stall), or the coordinator aborts it under the thread.
- **EOS does not cover external side effects** — same boundary as the raw transactional API,
  covered in `13-messaging-streaming/deep-dives/kafka-internals-partitions-offsets.deep-dive.md`.

**Gotcha:** EOS forces `commit.interval.ms=100`, so each task commits a transaction ~10×/second,
writing a marker to every output partition each time. On a topology with many output topics this
multiplies small writes dramatically and is a frequent cause of "EOS made our cluster slow" —
raising `commit.interval.ms` to 1000 ms recovers most of the throughput at the cost of 1 s of
downstream visibility latency.

---

## Worked Example: Aggregation, Changelog, and a Rebalance Costed

**Application:** `order-processor`, 3 instances × 2 threads, input `orders` with 12 partitions,
`num.standby.replicas=0` initially, `processing.guarantee=exactly_once_v2`.

### Step 1 — Trace one record through the topology

```java
builder.stream("orders", Consumed.with(Serdes.String(), orderSerde))   // key = customerId
    .groupByKey()
    .aggregate(OrderTotal::new,
        (k, order, total) -> total.add(order.amount()),
        Materialized.as("order-totals"))
    .toStream().to("order-summary");
```

Record `key="cust-8841", value={amount: 42.50}` arrives on `orders-7`, owned by task `0_7`:

| # | Action | Where | Observable |
|---|---|---|---|
| 1 | `poll()` returns the record | StreamThread-1, Instance B | `records-consumed-total` +1 |
| 2 | `get("cust-8841")` | RocksDB `0_7/rocksdb/order-totals` | block-cache hit or SST read |
| 3 | Aggregator runs: 310.00 + 42.50 = 352.50 | heap | `process-rate` +1 |
| 4 | `put("cust-8841", 352.50)` | RocksDB memtable | — |
| 5 | Produce to changelog | `order-processor-order-totals-changelog-7` | key `cust-8841`, value `352.50` |
| 6 | Record cache holds the emit | heap (`statestore.cache.max.bytes`) | downstream **not yet** emitted |
| 7 | Cache flush or commit tick | — | `order-summary-7` gets `cust-8841 → 352.50` |
| 8 | Commit: offsets + changelog + output in one transaction | transaction coordinator | `commit-rate` +1 |

> **Key insight:** step 6 is why "my aggregation output is delayed/missing records" is almost
> always the record cache, not a bug. With caching on, downstream sees the *latest* value per key
> per flush, not every intermediate value. `withCachingDisabled()` emits every update — correct
> for change-data feeds, ruinous for high-update-rate counters.

```bash
kafka-console-consumer.sh --bootstrap-server b1:9092 \
  --topic order-processor-order-totals-changelog --from-beginning \
  --property print.key=true --property print.offset=true | head -4
# offset:4410221  cust-8841  {"total":310.00,"count":7}
# offset:4410222  cust-9003  {"total":88.10,"count":2}
# offset:4410223  cust-8841  {"total":352.50,"count":8}   <- our record; offset 4410221 now compactable
```

### Step 2 — Size the state

| Quantity | Value |
|---|---|
| Distinct customers (keys) | 18,000,000 |
| Serialized key + value | ~96 bytes |
| Logical store size | 18M × 96 B ≈ **1.73 GB** |
| Partitions / tasks | 12 |
| State per task | ~144 MB |
| Per instance (4 tasks) | ~576 MB RocksDB + ~390 MB off-heap RocksDB buffers |
| Changelog size post-compaction | ~1.9 GB (compacted tail + uncompacted head) |
| Changelog per partition | ~160 MB |

### Step 3 — Instance B dies. Cost the recovery.

```
t+0s     Instance B (threads 1-2, tasks 0_4..0_7) is SIGKILLed
t+0s     No clean close -> no LeaveGroup sent
t+45s    session.timeout.ms (45000) expires; coordinator declares B dead
t+45s    Rebalance: tasks 0_4..0_7 assigned across A and C
t+46s    A and C open EMPTY RocksDB dirs for the new tasks, enter RESTORING
t+46s    Restore consumers read each changelog partition from offset 0
...
t+?      RUNNING
```

Restore arithmetic, no standbys:

```
state to restore      = 4 tasks x 144 MB  = 576 MB
split across          = 2 surviving instances, 2 restoring threads each
per restoring thread  = 144 MB
throughput            = ~45 MB/s per thread (RocksDB bulk write bound)

restore               = 144 MB / 45 MB/s  = ~3.2 s (4 moved tasks, 4 surviving threads: one each)
total unavailability  = 45 s (detection) + 1 s (rebalance) + ~3 s (restore)
                      = ~49 s, of which 92% is DETECTION, not restore
```

Same failure, scaled to a 40 GB store:

```
per task              = 40 GB / 12 = 3.33 GB
restore per task      = 3.33 GB / 45 MB/s = ~74 s
one moved task/thread = ~74 s
total                 = 45 + 1 + 74 = ~120 s  -> restore now dominates
```

### Step 4 — Apply the fixes and re-measure

| Change | Mechanism | Effect on the 40 GB case |
|---|---|---|
| `session.timeout.ms=10000`, `heartbeat.interval.ms=3000` | Faster death detection | 45 s → 10 s |
| `num.standby.replicas=1` | Warm store already tailing the changelog | 74 s restore → ~2 s catch-up |
| `acceptable.recovery.lag=10000` | Standby promoted immediately when within lag | avoids a probing round |
| On SIGTERM close and request leave (4.2+: `streams.close(CloseOptions.groupMembershipOperation(GroupMembershipOperation.LEAVE_GROUP))`) | LeaveGroup sent; a plain `close()` does not send it by default | planned restarts: detection → ~0 s |

```
Unplanned kill, after:   10 s detection + 1 s rebalance + ~2 s catch-up  = ~13 s   (was ~120 s)
Planned rolling restart: ~0 s detection + 1 s rebalance + ~2 s catch-up  = ~3 s
```

```java
// Confirm standbys exist. Restore consumers commit no offsets, so kafka-consumer-groups.sh
// does not show changelog partitions; ask the application.
for (ThreadMetadata t : streams.metadataForLocalThreads()) {
    log.info("{} active={} standby={}", t.threadName(), t.activeTasks(), t.standbyTasks());
}
```

> **Key insight:** at small state, recovery time is dominated by **failure detection**
> (`session.timeout.ms`) and standbys barely matter. At large state it is dominated by **restore
> throughput** and standbys are the only effective lever. Measure your store size per task before
> deciding which knob to turn — the two regimes have opposite answers.

**Gotcha:** `kafka-streams-application-reset.sh` deletes internal topics and resets input offsets.
It must only be run while the application is **fully stopped**; running it against a live app
leaves the group in an inconsistent state with orphaned changelogs and tasks restoring from
topics that are being deleted underneath them.

---

## Operational Metric Reference

| Metric (JMX `kafka.streams:type=...`) | Watch for |
|---|---|
| `stream-metrics ... state` | Anything other than `RUNNING` for more than a few seconds |
| `stream-thread-metrics ... process-rate` | Drop to 0 on one thread = that thread is stuck in a slow task |
| `stream-thread-metrics ... commit-latency-avg` | Rising = transaction coordinator or broker pressure |
| `stream-task-metrics ... dropped-records-total` | **Non-zero = late records past grace are being discarded** |
| `stream-state-metrics ... block-cache-hit-ratio` | Below ~0.90 = RocksDB reads hitting disk |
| `stream-thread-metrics ... poll-latency-max` | Approaching `max.poll.interval.ms` = imminent eviction |
| Consumer `records-lag-max` on the `-restore-consumer` | Restore progress during recovery |

**Gotcha:** `dropped-records-total` and a `WARN` log line (`Skipping record for expired window`)
are the only signals that a grace period is discarding data. Nothing fails, and default
dashboards rarely show the metric, so a window misconfiguration can go unnoticed for months.

---

## Related

- `13-messaging-streaming/deep-dives/kafka-internals-partitions-offsets.deep-dive.md` — consumer
  group protocol, cooperative rebalancing, the transactional API underneath EOSv2
- `log-compaction-internals.deep-dive.md` — how changelog topics are compacted
- `kafka-performance-tuning.deep-dive.md` — page cache and fetch sizing that bound restore speed
- `kafka-troubleshooting-playbook.deep-dive.md` — rebalance storms, `CommitFailedException`
