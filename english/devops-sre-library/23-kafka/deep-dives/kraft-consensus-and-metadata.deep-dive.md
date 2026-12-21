# Deep Dive: KRaft Consensus & Cluster Metadata

Kafka's metadata plane — how cluster state is agreed upon, stored and propagated — was replaced
wholesale between Kafka 2.8 (KRaft preview) and Kafka 4.0 (ZooKeeper removed entirely). This file
covers the mechanics of that plane, not the data plane; for partition logs, ISR and offsets see
`13-messaging-streaming/deep-dives/kafka-internals-partitions-offsets.deep-dive.md`.

---

## Two Architectures, Side by Side

```
ZOOKEEPER ERA (<= 3.x)                     KRAFT ERA (>= 3.3 GA, mandatory in 4.0)

  +----------------+                         +------------------------------+
  |  ZK ensemble   |  znodes                 |  Controller quorum (3 or 5)  |
  |  (3 or 5 JVMs) |<-----+                  |  active + N-1 hot standbys   |
  +----------------+      |                  |  Raft over __cluster_metadata|
         ^                |                  +--------------+---------------+
         | watches        |                                 | metadata log records
         |                |                                 | (fetch, not push)
  +------+---------+      |                  +--------------v---------------+
  | ONE broker is  |------+                  |  Brokers (metadata followers)|
  | the controller |  pushes LeaderAndIsr     |  each replays the same log  |
  +----------------+  to all brokers          +------------------------------+
         |
  +------v---------+
  | Other brokers  |
  +----------------+
```

- **ZK era** — truth lives in ZooKeeper znodes; one broker wins a ZK ephemeral-node race and
  becomes *the* controller; it caches all metadata in heap and pushes RPCs to peers.
- **KRaft era** — truth lives in a Kafka topic (`__cluster_metadata`) replicated by Raft; the
  active controller is just the Raft leader; brokers *pull* the log like ordinary replicas.
- **The structural change** — metadata stopped being external state that must be loaded, and
  became an internally replicated, offset-addressable event log.

> **Key insight:** KRaft did not make metadata "faster to read." It made metadata *already
> present everywhere*. Failover cost drops because nothing has to be loaded, not because the
> load got quicker.

**Gotcha:** "KRaft" is not a separate product or process type you install — it is a mode of
`kafka-server-start.sh` selected by `process.roles` in `server.properties`. There is no
`kraft-server-start.sh`.

---

## `__cluster_metadata`: The Metadata Log

A single-partition, replicated-by-Raft internal topic. It is **not** a normal topic: it is
managed by the `KafkaRaftClient`, not by the replica manager, and it is invisible to
`kafka-topics.sh --list`.

| Property | Value / behaviour |
|---|---|
| Topic name | `__cluster_metadata` |
| Partitions | Exactly 1 (`topicId` is a fixed reserved UUID) |
| Replicas | The controller quorum members (`controller.quorum.voters`) |
| Replication | Raft (leader election + log matching), not ISR/fetch-based replication |
| Cleanup | Snapshotted, not time-retained — see `metadata.log.max.record.bytes.between.snapshots` |
| On-disk path | `metadata.log.dir`, else first entry of `log.dirs` |
| Record format | Typed metadata records: `TopicRecord`, `PartitionRecord`, `PartitionChangeRecord`, `RegisterBrokerRecord`, `BrokerRegistrationChangeRecord`, `ProducerIdsRecord`, `AccessControlEntryRecord`, `ConfigRecord` |

```bash
# Inspect the metadata log directly — the single most useful KRaft debugging command
kafka-dump-log.sh --cluster-metadata-decoder \
  --files /var/lib/kafka/metadata/__cluster_metadata-0/00000000000000000000.log | head -40

# Shape of output:
# baseOffset: 0 lastOffset: 2 count: 3 ... isTransactional: false isControl: true
# | offset: 1 CreateTime: 1711... payload: {"type":"REGISTER_BROKER_RECORD","version":0,
#     "data":{"brokerId":1,"incarnationId":"8hT...","brokerEpoch":42,"endPoints":[...],
#     "rack":"eu-west-1a","fenced":true}}
```

**Snapshots** replace compaction here. When the log grows past the configured threshold, the
controller writes `checkpoint` files (`00000000000000012345-0000000003.checkpoint`) containing
the full materialised state, then truncates the prefix. A broker joining later loads the newest
snapshot and replays only the tail.

**Gotcha:** `metadata.log.dir` defaults into `log.dirs[0]`. If that directory is a JBOD data disk
that fills up or fails, you lose the metadata log replica on that node too. Put the metadata log
on its own small, reliable volume on controller nodes.

---

## The Controller Quorum

```
controller.quorum.voters = 1@c1:9093, 2@c2:9093, 3@c3:9093
                           ^  ^        ^
                           |  |        +-- controller listener (NOT the broker 9092 listener)
                           |  +----------- host
                           +-------------- node.id, must be globally unique across the cluster
```

| Role | `process.roles` | Runs Raft? | Serves produce/fetch? |
|---|---|---|---|
| Dedicated controller | `controller` | Yes (voter) | No |
| Dedicated broker | `broker` | No (observer — fetches the log) | Yes |
| Combined node | `broker,controller` | Yes (voter) | Yes |

- **Active controller** — the Raft leader; the only node that *writes* metadata records.
- **Standby controllers** — Raft followers; they replay the same log, so their in-memory image
  is continuously current. They are hot, not cold.
- **Brokers** — Raft *observers*. They fetch `__cluster_metadata` but have no vote and cannot
  become controller.

### Why odd quorum sizes

Raft needs a strict majority (`floor(N/2) + 1`) to commit.

| Voters | Majority needed | Failures tolerated | Verdict |
|---|---|---|---|
| 1 | 1 | 0 | Dev/test only |
| 2 | 2 | **0** | Strictly worse than 1 — twice the failure surface, zero tolerance |
| 3 | 2 | 1 | Standard production choice |
| 4 | 3 | **1** | Same tolerance as 3, higher commit latency — never do this |
| 5 | 3 | 2 | Large/critical clusters, 3-AZ + spare |
| 7 | 4 | 3 | Rarely justified; commit latency grows with quorum width |

> **Key insight:** an even quorum buys you nothing. N=4 tolerates exactly as many failures as
> N=3 while requiring one more node to acknowledge every metadata write.

### Combined vs separate nodes

| Dimension | Combined (`broker,controller`) | Separate controllers |
|---|---|---|
| Node count floor | 3 | 3 controllers + N brokers |
| Blast radius | A GC pause / page-cache storm from data traffic can stall Raft | Metadata plane isolated from data plane |
| Rolling restarts | Each restart moves both leadership kinds | Independent restart domains |
| Upgrade path | Harder — ZK migration explicitly forbids combined mode | Required for ZK→KRaft migration |
| Recommended for | Dev, small clusters, edge/single-rack deployments | Anything production-critical |

```properties
# Dedicated controller node
process.roles=controller
node.id=1
controller.quorum.voters=1@c1:9093,2@c2:9093,3@c3:9093
listeners=CONTROLLER://:9093
controller.listener.names=CONTROLLER
metadata.log.dir=/var/lib/kafka/metadata

# Broker node in the same cluster
process.roles=broker
node.id=101
controller.quorum.voters=1@c1:9093,2@c2:9093,3@c3:9093
controller.listener.names=CONTROLLER
listeners=PLAINTEXT://:9092
```

**Gotcha:** `controller.quorum.voters` is static — it must be byte-identical on every node,
including the brokers (they need it to find the quorum). Changing voters on a live cluster
requires the dynamic-quorum path (`controller.quorum.bootstrap.servers` +
`kafka-metadata-quorum.sh add-controller/remove-controller`, KIP-853: new clusters from 3.9,
converting a static quorum needs `kraft.version=1`, Kafka 4.1+); otherwise it is a full-cluster restart.

---

## Cluster Formation and Identity

```bash
# 1. Mint a cluster ID — ONCE, for the whole cluster
KAFKA_CLUSTER_ID="$(kafka-storage.sh random-uuid)"
echo "$KAFKA_CLUSTER_ID"      # e.g. MkU3OEVBNTcwNTJENDM2Qk

# 2. Format storage on EVERY node with the SAME id
kafka-storage.sh format -t "$KAFKA_CLUSTER_ID" -c /etc/kafka/server.properties

# 3. Verify what got written
cat /var/lib/kafka/metadata/meta.properties
# version=1
# cluster.id=MkU3OEVBNTcwNTJENDM2Qk
# node.id=1
# directory.id=xJ5k...
```

```bash
# Live quorum state — the KRaft equivalent of "who is the controller"
kafka-metadata-quorum.sh --bootstrap-server b1:9092 describe --status
# ClusterId:              MkU3OEVBNTcwNTJENDM2Qk
# LeaderId:               2
# LeaderEpoch:            17
# HighWatermark:          4820193
# MaxFollowerLag:         3
# MaxFollowerLagTimeMs:   12
# CurrentVoters:          [1,2,3]
# CurrentObservers:       [101,102,103,104,105,106]

kafka-metadata-quorum.sh --bootstrap-server b1:9092 describe --replication
# NodeId  LogEndOffset  Lag  LastFetchTimestamp  LastCaughtUpTimestamp  Status
# 2       4820196       0    1711458301234       1711458301234          Leader
# 1       4820196       0    1711458301180       1711458301180          Follower
# 3       4820193       3    1711458301155       1711458301155          Follower
# 101     4820190       6    1711458301101       1711458301101          Observer
```

**Gotcha:** a node formatted with a different `cluster.id` will refuse to start with
`InconsistentClusterIdException`. The usual cause is re-running `random-uuid` per node in a
config-management loop instead of generating it once and templating it in.

---

## Worked Example: Controller Failover at 100,000 Partitions

Scenario: 30 brokers, 10,000 topics, 100,000 partitions, RF=3 → **300,000 partition replicas**.
The active controller node is hard-killed (EC2 instance retirement, no graceful shutdown).

### ZooKeeper-mode timeline

| Phase | What happens | Typical cost |
|---|---|---|
| 1. Detect | ZK session for the controller ephemeral znode must expire. `zookeeper.session.timeout.ms` default **18000** | ~6–18 s |
| 2. Elect | Surviving brokers race to create `/controller`; one wins | < 1 s |
| 3. **Load state** | New controller reads `/brokers/topics/*`, `/brokers/topics/*/partitions/*/state` from ZK — **one znode read per partition**, ~100,000 reads | 15–60 s |
| 4. Build image | Materialise 300,000 replica entries into the controller's in-heap cache | 5–20 s |
| 5. Propagate | Send `UpdateMetadata` + `LeaderAndIsr` to 30 brokers; payloads are *full* topic state, chunked | 10–40 s |
| **Total** | Writes to affected partitions unavailable throughout | **~40–120 s** |

The dominating term is step 3: cost scales **linearly with partition count**, and each read is a
network round-trip to the ZK ensemble.

```
ZK failover cost  ~=  session_timeout  +  (partitions x per_znode_read)  +  full_push
                  ~=  18s             +  (100,000 x ~0.4ms serialised)  +  ~20s
```

### KRaft-mode timeline

| Phase | What happens | Typical cost |
|---|---|---|
| 1. Detect | Raft followers miss heartbeats for `controller.quorum.fetch.timeout.ms` (default **2000**) | ~2 s |
| 2. Elect | Raft election; randomised backoff up to `controller.quorum.election.backoff.max.ms` (1000) | < 1 s |
| 3. **Load state** | **Zero.** The standby already replayed every record; its image is at the high watermark | ~0 s |
| 4. Build image | Already built | 0 s |
| 5. Propagate | Brokers continue fetching the same log; only *delta* records flow, and only for partitions whose leader actually changed | ~1 s |
| **Total** | | **~2–5 s** |

### Quantified delta

```
ZK mode   : 40–120 s of metadata-plane unavailability
KRaft mode:   2–5  s
Improvement: roughly 10x–30x, and the gap WIDENS with partition count
             because KRaft's path has no per-partition term at all.
```

Secondary effects of the same change:

- **Partition ceiling** — ZK-mode practical limits were ~4,000 partitions/broker and ~200,000
  per cluster, bounded by controller reload time and the size of a full `LeaderAndIsr` push.
  KRaft moves this to the order of ~1,000,000 partitions per cluster; per-broker guidance rises
  toward ~10,000–20,000 (still bounded by file handles, page cache and replication fan-out —
  see `kafka-performance-tuning.deep-dive.md`).
- **Broker restart** — a restarting broker resumes fetching `__cluster_metadata` from its last
  offset rather than receiving a full metadata push, so restart time stops scaling with cluster
  size.
- **Deterministic ordering** — every metadata change has a metadata offset, so "which happened
  first" is answerable after the fact by dumping the log. In ZK mode this required correlating
  controller logs across brokers.

**Gotcha:** the KRaft number above is *metadata-plane* recovery. Clients still have to notice,
bounded by `metadata.max.age.ms` (default 300000 = 5 min) unless a request fails first and
forces a refresh. Fast controller failover does not help a producer that is cheerfully sending
to a stale leader until it gets `NOT_LEADER_OR_FOLLOWER` — which it will, and then refreshes.

---

## Key Tunables

| Config | Default | Effect |
|---|---|---|
| `controller.quorum.fetch.timeout.ms` | 2000 | Follower waits this long without a leader fetch response before starting an election. Lower = faster failover, higher false-positive risk |
| `controller.quorum.election.timeout.ms` | 1000 | Candidate waits this long for votes before retrying |
| `controller.quorum.election.backoff.max.ms` | 1000 | Randomised backoff ceiling; prevents split-vote livelock |
| `controller.quorum.request.timeout.ms` | 2000 | Per-request timeout on Raft RPCs |
| `controller.quorum.append.linger.ms` | 25 | Batching window before the leader flushes/replicates metadata records. Raising it trades metadata write latency for throughput |
| `metadata.log.segment.bytes` | 1 GiB | Segment roll size for the metadata log |
| `metadata.max.retention.bytes` / `.ms` | 100 MiB / 7 d | Retention of pre-snapshot metadata log segments |
| `metadata.log.max.record.bytes.between.snapshots` | 20 MiB | Snapshot trigger threshold |
| `broker.heartbeat.interval.ms` | 2000 | Broker → controller liveness heartbeat |
| `broker.session.timeout.ms` | 9000 | Controller fences a broker after this long with no heartbeat |

**Gotcha:** `controller.quorum.fetch.timeout.ms=2000` is aggressive for controllers separated by
a WAN link. Stretching a controller quorum across regions with >50 ms RTT causes election churn;
quorums belong inside one region, spread across AZs. Cross-region goes through MirrorMaker 2 —
see `mirrormaker-multi-datacenter.deep-dive.md`.

---

## Broker Lifecycle Under KRaft

```
         kafka-storage.sh format
                  |
                  v
          +---------------+   registers via BrokerRegistration RPC
          |   FENCED      |-------------------------------------+
          | (not serving) |                                     |
          +-------+-------+                                     v
                  | caught up to metadata high watermark   controller writes
                  | AND heartbeat says "want to unfence"   RegisterBrokerRecord
                  v                                        (fenced=true)
          +---------------+
          |    ACTIVE     |  eligible for leadership, serves clients
          +-------+-------+
                  |
     controlled shutdown RPC  |  OR  missed heartbeats > broker.session.timeout.ms
                  v
          +---------------+
          | CONTROLLED_   |  leaders moved off first, then
          | SHUTDOWN /    |  BrokerRegistrationChange(fenced=true)
          | FENCED        |
          +---------------+
```

- **Fenced** is the important new state: a broker that is up and replaying metadata but not yet
  caught up never receives leadership. In ZK mode there was no equivalent gate, so a
  just-restarted broker could be handed leadership while still cold.
- **Unfencing is pull-driven** — the broker asks to be unfenced in its heartbeat once its
  metadata offset is close enough to the controller's; the controller decides.

```bash
# Is a broker fenced? Registration state is visible in the metadata log
kafka-dump-log.sh --cluster-metadata-decoder --files .../__cluster_metadata-0/*.log \
  | grep -E 'REGISTER_BROKER_RECORD|BROKER_REGISTRATION_CHANGE_RECORD'
```

**Gotcha:** a broker stuck in FENCED with no obvious error is almost always failing to reach the
controller listener (`controller.listener.names` / firewall on 9093) or lagging the metadata log
because its disk is saturated. Check `MaxFollowerLag` in `describe --status` before suspecting
anything more exotic.

---

## ZooKeeper → KRaft Migration

Conceptually: run a KRaft controller quorum in **migration mode**, have it *import* the ZK state
into `__cluster_metadata`, then flip brokers one at a time, then finalise and drop ZK.

```
Phase 0  ZK ensemble + ZK-mode brokers                       [normal ZK cluster]
           |
Phase 1  Provision controller quorum with
         zookeeper.metadata.migration.enable=true
         + ZK connection details                             [controllers idle, waiting]
           |
Phase 2  Rolling-restart brokers with
         zookeeper.metadata.migration.enable=true
         + controller.quorum.voters + controller.listener.names
         (still process.roles unset = ZK mode)               [brokers register with KRaft]
           |
Phase 3  Controller detects ALL brokers are migration-ready,
         copies ZK state -> __cluster_metadata               [DUAL WRITE: both ZK and KRaft]
           |
Phase 4  Rolling-restart brokers as process.roles=broker,
         remove all zookeeper.* config                       [brokers now pure KRaft]
           |
Phase 5  Rolling-restart controllers removing
         zookeeper.metadata.migration.enable                 [MIGRATION FINALISED]
           |
Phase 6  Decommission ZK ensemble
```

| Phase | Rollback to ZK possible? | Why |
|---|---|---|
| 1–3 | **Yes** | Dual-write keeps ZK authoritative-compatible |
| 4 (partially rolled) | **Yes**, broker-by-broker | Still in dual-write |
| 5 onward | **No** | Finalisation stops ZK writes; ZK state is now stale |

```properties
# Phase 1 — controller in migration mode
process.roles=controller
node.id=3000
controller.quorum.voters=3000@c1:9093,3001@c2:9093,3002@c3:9093
controller.listener.names=CONTROLLER
listeners=CONTROLLER://:9093
zookeeper.metadata.migration.enable=true
zookeeper.connect=zk1:2181,zk2:2181,zk3:2181
inter.broker.protocol.version=3.7

# Phase 2 — existing broker, still ZK mode, migration-enabled
broker.id=1
zookeeper.metadata.migration.enable=true
zookeeper.connect=zk1:2181,zk2:2181,zk3:2181
controller.quorum.voters=3000@c1:9093,3001@c2:9093,3002@c3:9093
controller.listener.names=CONTROLLER
inter.broker.protocol.version=3.7
```

```bash
# Confirm migration actually completed before touching Phase 5
grep -i "Completed migration of metadata from ZooKeeper to KRaft" /var/log/kafka/controller.log
# Metric: kafka.controller:type=KafkaController,name=ZkMigrationState
#   0=NONE 1=MIGRATION 2=PRE_MIGRATION 3=POST_MIGRATION 4=ZK   (note the order of 1 and 2)
```

Hard preconditions, all of which bite in practice:

- **Combined mode is not supported for migration** — controllers must be dedicated nodes.
- **`inter.broker.protocol.version` must be >= 3.4** on every broker *before* starting.
- **Every broker must be migration-enabled.** One missed node stalls Phase 3 silently; the
  controller just logs that it is still waiting.
- **No ZK-only features may be in use** — notably ZK-stored SCRAM credentials must be migrated,
  and any tooling writing znodes directly must be stopped.

**Gotcha:** Phase 5 is a one-way door with no supported downgrade. Take a full ZK snapshot and
confirm `ZkMigrationState=3 (POST_MIGRATION)` on the active controller before finalising, and
hold the ZK ensemble running (but unused) for at least one full retention period afterwards.

---

## Quorum Loss: What It Actually Means

Losing a *majority* of controller voters is the KRaft equivalent of losing the ZK ensemble.

| Quorum state | Metadata writes | Existing produce/consume | Leader election on broker failure |
|---|---|---|---|
| Majority alive | Work | Work | Works |
| Exactly majority alive | Work (no further tolerance) | Work | Works |
| **Majority lost** | **Blocked** | **Continue** on current leaders | **Blocked** |

What keeps working during quorum loss — this surprises people:

- **Produce and consume continue** against partitions whose current leader is alive. Brokers
  serve from their last-known metadata image; they do not need the controller per request.
- **Consumer group coordination continues** — group coordinators are brokers, and
  `__consumer_offsets` is a normal topic.

What breaks immediately:

- **No topic create/delete/alter**, no config changes, no ACL changes, no partition reassignment.
- **No leader election** — if a broker dies, its leaderships are never moved. Those partitions
  go offline and stay offline.
- **No broker registration** — a restarted broker stays FENCED forever and never rejoins.
- **Producer `ProducerId` allocation** stalls, so new idempotent/transactional producers cannot
  initialise (existing ones with an allocated PID keep going).

> **Key insight:** quorum loss is not an instant outage — it is a **frozen cluster**. It degrades
> into an outage on the *next* broker failure, because nothing can be repaired. Treat it as a
> SEV-1 from the moment it is detected, not when traffic drops.

```bash
# Detect quorum loss
kafka-metadata-quorum.sh --bootstrap-server b1:9092 describe --status
# LeaderId: -1       <-- no leader = no quorum

# JMX, for alerting:
#   kafka.controller:type=KafkaController,name=ActiveControllerCount
#     -> must sum to exactly 1 across the whole cluster
#   kafka.server:type=raft-metrics,name=current-leader  -> -1 when leaderless
#   kafka.server:type=broker-metadata-metrics,name=last-applied-record-lag-ms
#     -> growing on brokers = they are not receiving metadata
```

Recovery is **restore voters, do not rebuild the quorum.** Options in preference order:

1. **Bring the dead voters back** on the same `node.id` with their `metadata.log.dir` intact.
   This is the only clean path and recovers with zero metadata loss.
2. **Replace a voter with an empty disk but the same `node.id`** — it re-replicates the metadata
   log from the surviving leader. Only safe while a majority still exists.
3. **Unclean quorum recovery** (manual rebuild from the most up-to-date surviving metadata log;
   no routine Kafka command does this, so back up that log first) — last resort, only when a majority is permanently gone. Any metadata
   records committed but not present on the surviving node are **lost**, which can mean lost
   topics, lost ACLs or lost reassignment state.

**Gotcha:** never "fix" quorum loss by reformatting a controller with a fresh
`kafka-storage.sh format` and a new cluster ID. That creates a second, empty cluster that your
brokers will reject with `InconsistentClusterIdException` — and if you then reformat the brokers
to match, you have silently discarded all topic metadata while leaving the data segments on
disk orphaned.
