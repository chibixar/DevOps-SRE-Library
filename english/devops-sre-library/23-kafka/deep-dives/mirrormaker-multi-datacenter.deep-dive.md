# Deep Dive: MirrorMaker 2 & Multi-Datacenter Kafka

Cross-cluster replication in Kafka is **asynchronous and offset-renumbering**. Those two
properties generate every hard problem in this file: a non-zero RPO by construction, and
consumer offsets that are meaningless in the target cluster. MirrorMaker 2 (MM2) solves the
second; nothing solves the first. For the general backup/DR framing see
`12-databases-storage/deep-dives/backup-restore-strategies.deep-dive.md`.

---

## Why MirrorMaker 1 Was Replaced

| | MirrorMaker 1 | MirrorMaker 2 |
|---|---|---|
| Implementation | A bare consumer→producer loop | Kafka Connect connectors |
| Topic creation | Manual, or auto-create with wrong config | Auto-created, **config + ACLs synced** |
| New partitions | Not detected | Detected and propagated |
| Consumer offsets | **Not replicated at all** | Translated via checkpoints |
| Loop prevention | None — you built it yourself | Built-in via cluster-prefix detection |
| Scaling / HA | Run more processes, hope | Connect's rebalance + task model |
| Monitoring | Consumer lag, approximately | Per-partition `replication-latency-ms`, heartbeats |

> **Key insight:** MM1's fatal flaw was not throughput — it was that a failover had no way to
> tell consumers where to resume. Teams rebuilt offset mapping by hand, badly, under pressure.
> MM2's checkpoint connector exists specifically to make failover a procedure rather than an
> improvisation.

**Gotcha:** MM2 is not a daemon with its own protocol. It is three Kafka Connect **connectors**,
and everything you know about Connect — workers, tasks, `connect-offsets`/`connect-configs`/
`connect-status` topics, rebalances, REST API — applies. Running it in `connect-mirror-maker.sh`
"dedicated" mode hides the Connect layer but does not remove it.

---

## Architecture: Three Connectors

```
        SOURCE CLUSTER (dc1)                    TARGET CLUSTER (dc2)
   +--------------------------+           +----------------------------------+
   | orders                   |           | dc1.orders                       |
   | payments                 |  Mirror   | dc1.payments                     |
   | __consumer_offsets       |  Source   |                                  |
   |                          |---------->|                                  |
   | heartbeats          <----|  Mirror   | dc1.heartbeats                   |
   |                     write|  Heartbeat|                                  |
   |                          |           |                                  |
   | (group offsets read)-----|  Mirror   | dc1.checkpoints.internal         |
   |                          | Checkpoint| __consumer_offsets (optional sync)|
   +--------------------------+           +----------------------------------+
                                   ^
                            MM2 Connect cluster
                      (runs AT the target, consuming remotely)
```

| Connector | Reads | Writes | Purpose |
|---|---|---|---|
| **MirrorSourceConnector** | Source topic partitions | `<alias>.<topic>` on target | The actual data copy; also syncs topic configs, partition counts, ACLs |
| **MirrorCheckpointConnector** | Source `__consumer_offsets` + the offset-sync topic | `<alias>.checkpoints.internal` on target (and optionally target `__consumer_offsets`) | **Offset translation** — maps a source group's committed offset to the equivalent target offset |
| **MirrorHeartbeatConnector** | — | `heartbeats` on source, mirrored to target | Emits a timestamped record periodically; end-to-end liveness and lag measurement independent of data volume |

```
Internal topics MM2 creates:
  mm2-offset-syncs.<target-alias>.internal   <- (upstreamOffset, downstreamOffset) pairs, on the SOURCE
  mm2-configs.<source-alias>.internal        <- Connect config storage
  mm2-status.<source-alias>.internal         <- Connect status
  mm2-offsets.<source-alias>.internal        <- Connect's own source-offset storage
  <source-alias>.checkpoints.internal        <- translated group offsets, on the TARGET
```

- **Run MM2 at the target, not the source.** Remote consume + local produce is more resilient:
  a WAN blip stalls a fetch (retried cheaply) rather than stranding an in-flight produce.
- **One MM2 Connect cluster can drive many flows** — `clusters=dc1,dc2,dc3` plus per-pair
  `enabled` flags, all in one `mm2.properties`.
- **Heartbeats are the only lag signal that works on an idle topic.** Replication lag computed
  from data offsets is undefined when nothing is being produced.

**Gotcha:** `mm2-offset-syncs.<target>.internal` lives on the **source** cluster by default. A
hard source loss destroys the sync data MM2 needs to translate offsets. Set
`offset-syncs.topic.location=target` so the mapping survives the event it exists for.

---

## Topic Renaming and Loop Prevention

The `DefaultReplicationPolicy` prefixes every replicated topic with the source cluster alias:

```
dc1: orders   --MM2-->   dc2: dc1.orders
dc2: orders   --MM2-->   dc1: dc2.orders
```

Loop prevention falls directly out of that naming:

```
  dc1.orders arrives at dc2
        |
   MM2 (dc2 -> dc1) considers replicating it back
        |
   topic name starts with a KNOWN cluster alias ("dc1")  ->  SKIP
        |
   no infinite loop
```

| Policy | Target name | Loop-safe | Trade-off |
|---|---|---|---|
| `DefaultReplicationPolicy` | `dc1.orders` | **Yes** — alias prefix is the loop marker | Consumers must subscribe to a different name after failover |
| `IdentityReplicationPolicy` | `orders` | **No** — only safe for strictly unidirectional flows | Consumers keep the same topic name; much simpler failover |
| Custom `ReplicationPolicy` | Anything | Your responsibility | Needed when a legacy naming scheme is mandatory |

```properties
replication.policy.class=org.apache.kafka.connect.mirror.DefaultReplicationPolicy
replication.policy.separator=.
# Consumers can subscribe by regex to catch both local and mirrored copies:
#   subscribe(Pattern.compile("(dc1\\.)?orders"))
```

> **Key insight:** `IdentityReplicationPolicy` makes DR failover trivially simple (same topic
> name everywhere) and makes active-active **structurally impossible** — with no prefix there is
> no way to distinguish a locally-produced record from a mirrored one, so A→B→A loops forever.
> The choice of replication policy is the choice of topology, made at day one.

**Gotcha:** switching replication policy on a running flow is not a config change, it is a
migration. The new policy writes to differently-named topics, so replication restarts from the
configured `auto.offset.reset` into empty topics while the old topics stop being updated and
linger consuming disk.

---

## The Offset Translation Problem

This is the core of MM2 and the most commonly misunderstood part of cross-cluster Kafka.

### Why offsets are not identical

```
SOURCE dc1, topic orders, partition 3
  offset 1000  record A
  offset 1001  record B
  offset 1002  record C   <- retention deleted 0..999 long ago

TARGET dc2, topic dc1.orders, partition 3
  offset 0     record A        <- MM2 started here; target log began empty
  offset 1     record B
  offset 2     record C

Consumer group "ledger" committed offset 1002 on dc1.
Resuming at offset 1002 on dc2 would skip ~1000 records that do not exist there.
```

Offsets diverge for several independent reasons, and they compound:

| Cause | Effect on the mapping |
|---|---|
| Target log started empty after the source already had retention-deleted data | Large constant shift |
| A produce retry on the source created a duplicate batch | Source advances more than target |
| Transaction markers / aborted transactions on the source | Source offsets consumed by markers that are not mirrored as records |
| Compaction on the source removing records before mirroring | Source has gaps, target does not |
| MM2 restart with a different batch boundary | Small shifts |

> **Key insight:** the source→target offset difference is **not a constant** you can compute once
> and add. It drifts per partition over time. Any runbook containing "add N to the offset" is
> wrong, and will silently skip or re-read data at the worst possible moment.

### How checkpoints solve it

```
1. MirrorSourceConnector, while copying, periodically records a correspondence:
      "source offset 1002  ==  target offset 2"
   into mm2-offset-syncs.<target>.internal           [the OFFSET SYNC]

2. MirrorCheckpointConnector periodically reads the SOURCE's __consumer_offsets:
      group "ledger", orders-3, committed = 1002

3. It interpolates against the nearest offset sync and writes to the TARGET:
      <alias>.checkpoints.internal:
        { consumerGroupId: "ledger", topicPartition: dc1.orders-3,
          upstreamOffset: 1002, downstreamOffset: 2, metadata: "..." }

4. At failover, RemoteClusterUtils (or the automatic sync) reads the checkpoint and
   commits downstreamOffset=2 for group "ledger" on dc2.
```

```properties
# Checkpoint behaviour
emit.checkpoints.enabled=true
emit.checkpoints.interval.seconds=60
sync.group.offsets.enabled=true              # write translated offsets straight into target __consumer_offsets
sync.group.offsets.interval.seconds=60
offset-syncs.topic.location=target
groups=.*
groups.exclude=console-consumer-.*,connect-.*,__.*
refresh.groups.enabled=true
refresh.groups.interval.seconds=600
```

```java
// Manual translation — what the automated sync does under the hood
Map<TopicPartition, OffsetAndMetadata> translated =
    RemoteClusterUtils.translateOffsets(mm2Props, "dc1", "ledger", Duration.ofSeconds(30));
// { dc1.orders-3 -> OffsetAndMetadata(2), dc1.orders-7 -> OffsetAndMetadata(1874), ... }
```

**Translation is conservative by design.** The returned offset is the last sync point **at or
before** the committed offset, never after:

```
offset syncs recorded:  src 900 -> tgt 0 ,  src 1500 -> tgt 600
group committed:        src 1002
translated result:      tgt 0+(nothing interpolatable past the sync)  ->  resumes EARLY
consequence:            records between tgt 0 and the true position are REPROCESSED
```

- **Translation never skips; it may duplicate.** That is the correct bias for DR — at-least-once
  on failover is recoverable, data loss is not.
- **Duplication window ≈ `offset.lag.max`** (default 100) **per partition**, plus whatever the
  checkpoint interval adds.
- **`sync.group.offsets.enabled=true` only writes to groups that are inactive on the target.**
  It will not stomp on a group that is actively consuming there — which is why offsets appear
  "not synced" during an active-active test and then appear instantly once consumers stop.

```properties
offset.lag.max=100        # how far the sync may drift before a new sync point is emitted; lower = finer translation, more internal traffic
```

**Gotcha:** `sync.group.offsets.enabled` defaults to **false**. Checkpoints are emitted into
`<alias>.checkpoints.internal`, but nothing writes them into the target's `__consumer_offsets`
unless you enable it or call `RemoteClusterUtils` yourself. Many teams discover at failover that
the translation data exists and was never applied.

---

## Topologies

### Active–Passive (DR)

```
          PRODUCERS                          (no producers)
              |
      +-------v--------+   MM2 one-way   +----------------+
      |   dc1 ACTIVE   |---------------->|  dc2 PASSIVE   |
      |  orders        |                 |  dc1.orders    |
      +----------------+                 +----------------+
              |                                   |
         CONSUMERS                        (consumers idle/stopped,
                                           offsets kept warm by checkpoints)
```

- **Simplest and the default choice.** One writable cluster, no conflict resolution, no loops.
- **Passive side is not idle** — checkpoints keep consumer offsets current so failover is fast.
- **Failback requires reversing the flow** and dealing with the data dc2 accepted while active.

### Active–Active

```
      PRODUCERS(eu)                                     PRODUCERS(us)
           |                                                  |
   +-------v--------+                                 +-------v--------+
   | dc1            |<------------- MM2 ------------->| dc2            |
   | orders  (local)|                                 | orders  (local)|
   | dc2.orders     |                                 | dc1.orders     |
   +----------------+                                 +----------------+
           |                                                  |
   consumers subscribe to                           consumers subscribe to
   Pattern "(dc2\.)?orders"                         Pattern "(dc1\.)?orders"
```

- **Each cluster owns its local topic**; the mirrored copy is read-only by convention — nothing
  in Kafka enforces that.
- **No global ordering.** A record in `orders` and one in `dc2.orders` have unrelated offsets and
  no cross-cluster ordering guarantee whatsoever.
- **Partition the write ownership**, not just the traffic — route a given key's writes to exactly
  one cluster, or you have a conflict-resolution problem Kafka will not solve for you.

### Hub-and-Spoke / Aggregation

```
   dc1 ---\
   dc2 -----> aggregate cluster: dc1.events, dc2.events, dc3.events
   dc3 ---/     (analytics consumers read all three with a regex subscription)
```

| Topology | Write conflicts | Failover complexity | Typical driver |
|---|---|---|---|
| Active–passive | None | Moderate — one cutover procedure | Regulatory DR, RTO in minutes |
| Active–active | **Yours to solve** | High — bidirectional offset state | Latency-local writes in multiple regions |
| Hub-and-spoke | None (read-only hub) | N/A — hub is not an HA target | Centralised analytics, data lake ingest |

**Gotcha:** active–active does **not** give you a geo-distributed single topic. It gives you two
topics that each contain a different subset of the data plus a mirrored copy of the other.
Consumers must read both, and any logic that assumes a single totally-ordered stream per key
breaks the moment a key is written in both regions.

---

## RPO / RTO Analysis

```
RPO = asynchronous replication lag at the instant of failure
      = (produce ack on source) -> (record durable on target)

      source batch linger + MM2 consumer fetch + WAN RTT + target produce + target replication
          ~5 ms          +    ~50-500 ms     +  ~80 ms  +    ~5 ms      +     ~10 ms
      = hundreds of milliseconds under healthy conditions
      = whatever the backlog is when the WAN is degraded  <- the number that actually matters

RTO = detect + decide + repoint producers + translate offsets + start consumers
```

| Factor | Effect on RPO |
|---|---|
| WAN bandwidth < peak produce rate | MM2 falls behind during peaks; RPO = backlog duration, can be minutes–hours |
| `emit.checkpoints.interval.seconds` | Offset staleness, independent of data staleness → extra reprocessing, not loss |
| `offset.lag.max` | Translation granularity → size of the duplicate window |
| MM2 worker outage | RPO grows linearly with outage duration |
| Source `acks` setting | `acks=1` can lose data *before* MM2 ever sees it — an RPO term MM2 cannot help with |

```bash
# The only trustworthy RPO measurement: compare heartbeat timestamps, not offsets
kafka-console-consumer.sh --bootstrap-server dc2-b1:9092 --topic dc1.heartbeats --partition 0 --max-messages 1 \
  --property print.timestamp=true --offset $(($(kafka-get-offsets.sh --bootstrap-server dc2-b1:9092 --topic dc1.heartbeats | cut -d: -f3) - 1))
# CreateTime:1764412800123  dc1  1764412800123
# Compare against now() on the target -> end-to-end replication lag in ms
```

| JMX metric (`kafka.connect.mirror:type=MirrorSourceConnector`) | Meaning |
|---|---|
| `replication-latency-ms-avg` / `-max` | Record timestamp → target append time. **The RPO metric** |
| `record-age-ms-max` | Age of records being mirrored right now |
| `byte-rate`, `record-rate` | Throughput; compare against source produce rate |
| `checkpoint-latency-ms-max` (CheckpointConnector) | Offset-translation staleness |

**Gotcha:** consumer lag of the MM2 source connector on the source cluster is a *partial* RPO
signal — it stops counting once MM2 has fetched a record but before the target has it durable.
Under a target-side slowdown, lag looks fine while real RPO climbs. Use `replication-latency-ms`
or heartbeat age, both of which are measured end-to-end.

---

## Baseline Configuration

```properties
# mm2.properties — run with: connect-mirror-maker.sh mm2.properties
clusters=dc1,dc2
dc1.bootstrap.servers=dc1-b1:9092,dc1-b2:9092,dc1-b3:9092
dc2.bootstrap.servers=dc2-b1:9092,dc2-b2:9092,dc2-b3:9092

dc1->dc2.enabled=true
dc1->dc2.topics=orders,payments,customers\..*
dc1->dc2.topics.exclude=.*\.internal,__.*,.*-changelog
dc1->dc2.groups=.*
dc1->dc2.groups.exclude=console-consumer-.*,connect-.*

dc2->dc1.enabled=false            # active-passive

# Replication fidelity
sync.topic.configs.enabled=true
sync.topic.acls.enabled=true
refresh.topics.enabled=true
refresh.topics.interval.seconds=300
replication.factor=3
checkpoints.topic.replication.factor=3
heartbeats.topic.replication.factor=3
offset-syncs.topic.replication.factor=3
offset-syncs.topic.location=target

# Offsets
emit.checkpoints.enabled=true
emit.checkpoints.interval.seconds=30
sync.group.offsets.enabled=true
sync.group.offsets.interval.seconds=30
offset.lag.max=50

# Throughput over a WAN
tasks.max=16
dc1->dc2.producer.override.compression.type=zstd
dc1->dc2.producer.override.batch.size=524288
dc1->dc2.producer.override.linger.ms=100
dc1->dc2.producer.override.acks=all
dc1->dc2.consumer.receive.buffer.bytes=10485760          # MirrorSource reads consumer.*, not consumer.override.*
dc1->dc2.consumer.fetch.min.bytes=1048576
dc1->dc2.consumer.max.partition.fetch.bytes=10485760
```

- **`tasks.max` caps parallelism at the partition level** — a flow with 400 partitions and
  `tasks.max=4` gives 100 partitions per task and will not keep up on a busy WAN.
- **`zstd` is the right codec for cross-DC** — WAN bytes cost more than CPU. See the codec table
  in `kafka-performance-tuning.deep-dive.md`.
- **TCP buffers must be raised for a high-BDP link.** A 100 ms RTT at 1 Gbps needs ~12 MB in
  flight; the 64 KB default caps a single connection at ~5 Mbps regardless of link capacity.

**Gotcha:** `sync.topic.configs.enabled=true` copies the source topic's `retention.ms` to the
target. If the DR cluster has smaller disks and you were relying on a shorter local retention,
MM2 silently overwrites it on every refresh cycle and fills the disks.

---

## Worked Example: DR Failover With the Loss Window Quantified

**Setup:** `dc1` active (3 brokers, 240 partitions across 14 topics, ~95 MB/s produce),
`dc2` passive, MM2 running on 3 Connect workers at dc2, `tasks.max=16`,
`sync.group.offsets.enabled=true`, `emit.checkpoints.interval.seconds=30`, `offset.lag.max=50`.
**Incident:** dc1 loses power at **14:22:10 UTC**. Total, immediate, no graceful shutdown.

### T+0 — Establish the actual replication position

```bash
# How stale is dc2? Heartbeat age is the ground truth.
kafka-console-consumer.sh --bootstrap-server dc2-b1:9092 --topic dc1.heartbeats --partition 0 --max-messages 1 \
  --property print.timestamp=true --offset $(($(kafka-get-offsets.sh --bootstrap-server dc2-b1:9092 --topic dc1.heartbeats | cut -d: -f3) - 1))
# CreateTime:1764253316000   dc1   1764253316000
#   = 14:21:56 UTC

date -u +%s%3N
# 1764253330000   = 14:22:10 UTC
```

| Measurement | Value |
|---|---|
| Last heartbeat mirrored | 14:21:56 |
| Failure time | 14:22:10 |
| **Replication gap (RPO)** | **14 seconds** |
| Produce rate at failure | ~95 MB/s |
| **Estimated unreplicated data** | **~1.33 GB** |
| Records at ~1.1 KB avg | **~1.2 million records** |

> **Key insight:** the RPO number must be measured from the *target* before any remediation, and
> it must come from heartbeats. By the time you have restarted MM2 or failed over, the evidence
> of how much was lost is gone. Capturing this in the first five minutes is what lets you answer
> "what did we lose" afterwards.

### T+2min — Confirm checkpoints landed and inspect them

```bash
kafka-console-consumer.sh --bootstrap-server dc2-b1:9092 \
  --topic dc1.checkpoints.internal --from-beginning \
  --formatter org.apache.kafka.connect.mirror.formatters.CheckpointFormatter | tail -3
# Checkpoint{consumerGroupId=ledger, topicPartition=dc1.orders-3,
#   upstreamOffset=88471203, downstreamOffset=88469940, metadata=}
# Checkpoint{consumerGroupId=ledger, topicPartition=dc1.orders-7,
#   upstreamOffset=88402119, downstreamOffset=88400855, metadata=}
# Checkpoint{consumerGroupId=risk-engine, topicPartition=dc1.payments-1,
#   upstreamOffset=12004431, downstreamOffset=12003982, metadata=}

kafka-consumer-groups.sh --bootstrap-server dc2-b1:9092 --describe --group ledger
# GROUP   TOPIC        PARTITION  CURRENT-OFFSET  LOG-END-OFFSET  LAG
# ledger  dc1.orders   3          88469940        88470310        370
# ledger  dc1.orders   7          88400855        88401190        335
```

The `sync.group.offsets` loop already wrote `CURRENT-OFFSET` — the group is positioned and ready.
Note `upstreamOffset ≠ downstreamOffset` (a drift of ~1,263 on partition 3): exactly the
constant-offset-shift assumption that manual translation gets wrong.

### T+5min — Stop the bleeding: fence the dead cluster

```bash
# Prevent a half-recovered dc1 from accepting writes after producers are repointed.
# Done at the DNS/LB layer, NOT by trusting dc1 to stay down.
# (exact command depends on your LB; the point is it happens BEFORE step 4)
```

### T+8min — Repoint producers

```properties
# Producer config — new bootstrap, and the topic name changes if using DefaultReplicationPolicy
bootstrap.servers=dc2-b1:9092,dc2-b2:9092,dc2-b3:9092
```

| Producer writes to | Why |
|---|---|
| `orders` (local, unprefixed) on dc2 | New writes are dc2-local; **do not write into `dc1.orders`** |
| | Writing into a mirrored topic breaks failback and confuses loop detection |

### T+12min — Start consumers against translated offsets

```bash
# If sync.group.offsets was NOT enabled, apply the translation explicitly BEFORE starting consumers:
kafka-consumer-groups.sh --bootstrap-server dc2-b1:9092 --group ledger \
  --reset-offsets --to-offset 88469940 --topic dc1.orders:3 --execute
```

Consumers must now read **both** topics — the mirrored history and the new local writes:

```java
consumer.subscribe(Pattern.compile("(dc1\\.)?orders"));
```

### T+20min — Verify and quantify

```bash
kafka-consumer-groups.sh --bootstrap-server dc2-b1:9092 --describe --group ledger | head -5
# GROUP   TOPIC        PARTITION  CURRENT-OFFSET  LOG-END-OFFSET  LAG
# ledger  dc1.orders   3          88470310        88470310        0
# ledger  orders       3          4471            4471            0
```

| Outcome | Value |
|---|---|
| **RPO (data permanently lost with dc1)** | ~14 s ≈ 1.2M records |
| **Duplicates reprocessed** (checkpoint conservatism) | ~370 records/partition × 240 ≈ **~89,000** |
| **RTO (failure → consumers caught up)** | **~20 minutes**, of which ~8 min was the decision to fail over |
| Dominant RTO term | Human decision latency, not any technical step |

### The failback problem

```
dc1 returns at T+6h with 1.2M records that dc2 never received,
AND dc2 now holds 6 hours of records dc1 never received.

  dc1.orders[...] : unreplicated tail, offsets 88470310+
  dc2.orders      : 6h of new local writes

Neither cluster is a superset. There is no "just reverse MM2" that merges them.
```

| Failback step | Action |
|---|---|
| 1 | **Do not** let dc1 accept producer traffic. Keep it fenced |
| 2 | Extract dc1's unreplicated tail to an offline topic/file for manual reconciliation |
| 3 | Enable `dc2->dc1` replication; dc1 receives `dc2.orders` and catches up |
| 4 | Wait for `dc1.heartbeats`-equivalent (`dc2.heartbeats` on dc1) age to drop to < 1 s |
| 5 | Scheduled maintenance window: stop producers, drain, repoint to dc1, reverse the flow |
| 6 | Reconcile the step-2 tail through the application's idempotent-ingest path, never by raw replay |

**Gotcha:** the biggest failover risk is not data loss, it is **split-brain**. If dc1 partially
recovers while producers are being repointed, both clusters accept writes for the same logical
topic and MM2 happily mirrors both directions. Fencing dc1 at the network/LB layer must happen
*before* producers are repointed, and must not depend on dc1 cooperating.

---

## Operational Checklist

| Check | Command / metric | Healthy |
|---|---|---|
| Flow is alive | `curl -s dc2-connect:8083/connectors \| jq` | All three connectors `RUNNING` |
| Task failures | `curl -s dc2-connect:8083/connectors/MirrorSourceConnector/status` | No `FAILED` tasks |
| End-to-end lag | Age of newest `<src>.heartbeats` record | < 5 s |
| Replication latency | `replication-latency-ms-max` | Within RPO budget |
| New topics picked up | Compare source topic list vs `<alias>.*` on target | No missing topics |
| New partitions picked up | `kafka-topics.sh --describe` both sides | Counts match |
| Offset translation fresh | Newest record age in `<alias>.checkpoints.internal` | < 2× checkpoint interval |
| Target headroom | Target disk + produce capacity | Can absorb a backlog burst after a WAN outage |

**Gotcha:** `refresh.topics.interval.seconds` (default 600) means a topic created on the source
is not mirrored for up to 10 minutes, and a partition expansion likewise. A failover inside that
window finds the newest topics simply absent on the target — not lagging, absent. Lower the
interval on clusters where topic creation is self-service.

---

## Related

- `12-databases-storage/deep-dives/backup-restore-strategies.deep-dive.md` — RPO/RTO framing,
  why async replication is not a backup, failback and reconciliation patterns
- `kafka-performance-tuning.deep-dive.md` — compression codecs and TCP buffer sizing for WAN links
- `kafka-security-hardening.deep-dive.md` — cross-cluster credentials and the ACL sync MM2 performs
- `13-messaging-streaming/deep-dives/kafka-internals-partitions-offsets.deep-dive.md` —
  `__consumer_offsets` mechanics underlying offset translation
