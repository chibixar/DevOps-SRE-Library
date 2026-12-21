# Deep Dive: Partition Reassignment & Cluster Rebalancing Ops

Moving partition replicas between brokers is the single most common — and most commonly
botched — Kafka operation. This file is the procedure, not the theory; for what a replica *is*
and how ISR works see
`13-messaging-streaming/deep-dives/kafka-internals-partitions-offsets.deep-dive.md`.

---

## What Reassignment Actually Does

```
BEFORE:  topic-a-3   Replicas: [1,2,3]   Leader: 1   ISR: [1,2,3]

  kafka-reassign-partitions.sh --execute  with target [2,3,4]

DURING:  topic-a-3   Replicas: [2,3,4,1] Leader: 1   ISR: [1,2,3]
                     ^ UNION of old and new set — broker 4 is now a follower
                       fetching the ENTIRE partition log from leader 1
         ...broker 4 catches up and joins ISR...
         topic-a-3   Replicas: [2,3,4,1] Leader: 1   ISR: [1,2,3,4]
         ...controller elects a new leader from the target set, drops broker 1...

AFTER:   topic-a-3   Replicas: [2,3,4]   Leader: 2   ISR: [2,3,4]
```

- **It is a full log copy** — adding a replica means transferring the entire retained partition
  log, not a delta. A 200 GB partition means 200 GB over the network.
- **The replica set temporarily widens** to the union of current and target. Disk usage on the
  *source* brokers does not drop until the reassignment completes.
- **Leadership moves last** — a new replica must join ISR before it can be elected, so
  reassignment never sacrifices durability by itself.
- **It is controller-driven and asynchronous** — `--execute` returns immediately; the work runs
  for minutes to hours afterwards.

> **Key insight:** reassignment is a bulk data-transfer job wearing an admin-command costume.
> Budget it like a backfill: estimate bytes, divide by the throttle, get a duration, and only
> then press enter.

**Gotcha:** in KRaft mode the reassignment state lives in the metadata log, not in a ZK znode.
The old "delete `/admin/reassign_partitions` in ZK to cancel" trick does not exist any more —
use `--cancel`.

---

## The Three JSON Shapes

Everything in this tooling speaks one of three JSON documents. Confusing them is the top cause
of "it did nothing."

**1. Topics-to-move file** — input to `--generate`:

```json
{
  "topics": [
    { "topic": "order-events" },
    { "topic": "payment-events" }
  ],
  "version": 1
}
```

**2. Reassignment plan** — output of `--generate`, input to `--execute`/`--verify`/`--cancel`:

```json
{
  "version": 1,
  "partitions": [
    { "topic": "order-events", "partition": 0, "replicas": [2, 3, 4], "log_dirs": ["any","any","any"] },
    { "topic": "order-events", "partition": 1, "replicas": [3, 4, 5], "log_dirs": ["any","any","any"] },
    { "topic": "order-events", "partition": 2, "replicas": [4, 5, 2], "log_dirs": ["any","any","any"] }
  ]
}
```

**3. Preferred-leader election file** — input to `kafka-leader-election.sh`:

```json
{
  "partitions": [
    { "topic": "order-events", "partition": 0 },
    { "topic": "order-events", "partition": 1 }
  ]
}
```

| Field | Meaning |
|---|---|
| `replicas` | Ordered list of broker IDs. **Position 0 is the preferred leader** — order is semantic, not cosmetic |
| `log_dirs` | Per-replica target log directory, parallel to `replicas`. `"any"` = broker chooses. Used for intra-broker JBOD moves |
| `version` | Always `1`; present for forward compatibility |

**Gotcha:** `--generate` produces a *random* assignment that ignores current placement, rack
awareness beyond basic spreading, and partition sizes. Treat its output as a starting draft you
edit, never as a plan to execute blind on a production cluster.

---

## The Command Set

```bash
# Generate a candidate plan (prints CURRENT and PROPOSED — save BOTH)
kafka-reassign-partitions.sh --bootstrap-server b1:9092 \
  --topics-to-move-json-file topics.json \
  --broker-list "1,2,3,4,5,6" \
  --generate

# Execute, with a throttle (bytes/sec per broker)
kafka-reassign-partitions.sh --bootstrap-server b1:9092 \
  --reassignment-json-file plan.json \
  --throttle 50000000 \
  --execute

# Raise/lower the throttle on an IN-FLIGHT reassignment (re-run execute, same file)
kafka-reassign-partitions.sh --bootstrap-server b1:9092 \
  --reassignment-json-file plan.json \
  --throttle 100000000 \
  --additional \
  --execute

# Check progress — ALSO the only thing that removes throttle configs when done
kafka-reassign-partitions.sh --bootstrap-server b1:9092 \
  --reassignment-json-file plan.json --verify

# Cancel in-flight reassignments (reverts to the pre-reassignment replica set)
kafka-reassign-partitions.sh --bootstrap-server b1:9092 \
  --reassignment-json-file plan.json --cancel

# List everything currently reassigning, cluster-wide
kafka-reassign-partitions.sh --bootstrap-server b1:9092 --list
```

| Flag | Purpose | Trap |
|---|---|---|
| `--generate` | Draft a plan | Ignores data size and current placement |
| `--execute` | Submit plan to controller | Returns instantly; work is async |
| `--verify` | Report progress **and clean up throttles** | Skipping it leaves throttles applied forever |
| `--cancel` | Roll back in-flight moves | Partially-copied replicas are discarded |
| `--throttle` | Set replication rate limit (B/s) | Applies to *both* leader and follower side |
| `--additional` | Merge with in-flight reassignments instead of rejecting | Without it, a second `--execute` fails |
| `--preserve-throttles` | Keep throttle configs after `--verify` | Only when you have a follow-up batch |
| `--disable-rack-aware` | Let `--generate` ignore `broker.rack` | Almost never correct |

**Gotcha:** `--verify` is not read-only. It is the step that *removes* the
`leader.replication.throttled.rate` / `follower.replication.throttled.rate` broker configs and
the `*.throttled.replicas` topic configs. An operator who executes, watches Grafana until it
looks done, and never runs `--verify` leaves the entire cluster replication-throttled — which
then silently cripples the *next* incident's recovery.

---

## Throttling: The Mechanism

Throttling is implemented as four dynamic configs, two at broker level and two at topic level.
Both halves must be present or the throttle does nothing.

```bash
# Broker-level: rate in bytes/sec, per broker
kafka-configs.sh --bootstrap-server b1:9092 --alter --entity-type brokers --entity-name 4 \
  --add-config 'leader.replication.throttled.rate=50000000,follower.replication.throttled.rate=50000000'

# Topic-level: WHICH replicas are subject to the throttle, as partition:broker pairs
kafka-configs.sh --bootstrap-server b1:9092 --alter --entity-type topics --entity-name order-events \
  --add-config 'leader.replication.throttled.replicas=[0:1,1:2,2:3],follower.replication.throttled.replicas=[0:4,1:5,2:6]'

# Inspect what is currently applied
kafka-configs.sh --bootstrap-server b1:9092 --describe --entity-type brokers --entity-name 4
kafka-configs.sh --bootstrap-server b1:9092 --describe --entity-type topics --entity-name order-events

# Nuclear cleanup if --verify was skipped
kafka-configs.sh --bootstrap-server b1:9092 --alter --entity-type brokers --entity-name 4 \
  --delete-config 'leader.replication.throttled.rate,follower.replication.throttled.rate'
```

| Config | Side | Meaning |
|---|---|---|
| `leader.replication.throttled.rate` | Broker | Max B/s this broker **serves** to throttled followers |
| `follower.replication.throttled.rate` | Broker | Max B/s this broker **fetches** as a throttled follower |
| `leader.replication.throttled.replicas` | Topic | `partition:brokerId` list of throttled leader-side replicas, or `*` |
| `follower.replication.throttled.replicas` | Topic | `partition:brokerId` list of throttled follower-side replicas, or `*` |

### Choosing a throttle value

```
available_bw   = NIC capacity, minus live produce/consume, minus normal replication
                 e.g. 10 Gbps NIC = 1250 MB/s
                      live traffic 400 MB/s in + 600 MB/s out  -> ~250 MB/s headroom
safe_throttle  = 50-60% of headroom       -> ~125 MB/s  -> 125000000
duration       = bytes_to_move / (throttle * parallel_destination_brokers)
```

> **Key insight:** the throttle is **per broker**, not per reassignment. Moving onto 3 empty
> brokers at a 50 MB/s throttle consumes up to 150 MB/s of aggregate cluster egress, not 50.

**Gotcha:** a throttle set too *low* is its own outage mode. If the follower cannot keep up with
the live produce rate plus backlog, the new replica never joins ISR and `--verify` reports
"in progress" forever. In-sync replicas are exempt from the throttle on both sides, so healthy
followers are not slowed, but a listed replica that has dropped out of ISR is throttled while it
catches up, which prolongs under-replication. Floor the throttle at roughly 1.5× the
partition's steady-state produce rate.

---

## Rack Awareness

```properties
# Per broker, set at startup — cannot be changed dynamically
broker.rack=eu-west-1a
```

When every broker has `broker.rack` set, Kafka's replica placement switches from
round-robin-over-brokers to **rack-alternating** round-robin: consecutive replicas of a
partition are placed in different racks before reusing a rack.

```
6 brokers, 3 racks, RF=3

  rack a: broker 1, broker 2
  rack b: broker 3, broker 4
  rack c: broker 5, broker 6

Without broker.rack:  p0=[1,2,3]  <- two replicas in rack a: one AZ loss leaves 1 copy
With broker.rack:     p0=[1,3,5]  p1=[3,5,2]  p2=[5,2,4]   <- one replica per rack
                      p3=[2,4,6]  p4=[4,6,1]  p5=[6,1,3]      as long as racks >= RF
(illustrative: the real placer starts at a random broker)
```

| Condition | Placement behaviour |
|---|---|
| `racks >= replication.factor` | Every replica in a distinct rack. One AZ loss = at most 1 replica lost per partition |
| `racks < replication.factor` | Spread as evenly as possible, then double up. RF=3 over 2 racks = 2+1 |
| **Some brokers lack `broker.rack`** | KRaft treats all of them as one extra "rack", skewing placement — silently (ZK mode disabled rack awareness) |
| Reassignment plan written by hand | Rack awareness is **not enforced**. You own correctness |

```bash
# Audit: which brokers have a rack?
kafka-broker-api-versions.sh --bootstrap-server b1:9092 | grep ' (id: '   # "rack: null" = not set
# 4.4+ deprecates this script in favour of kafka-cluster.sh api-versions.
# The static value is broker.rack in each server.properties:
grep -H '^broker.rack' /etc/kafka/server.properties
```

Rack awareness also feeds **follower fetching** (`client.rack` on the consumer +
`replica.selector.class=org.apache.kafka.common.replica.RackAwareReplicaSelector` on the
broker), which lets consumers read from a same-AZ follower and avoids cross-AZ transfer cost —
a material line item in cloud bills, see `20-finops-cost-optimization`.

**Gotcha:** adding `broker.rack` to an existing cluster changes placement only for *newly
created* partitions. Existing partitions stay wherever they were, often with two replicas in one
AZ. You must reassign explicitly to realise the durability benefit — and must hand-write or
verify the plan, because `--generate` refuses to run when only some of the listed brokers report
a rack (unless you pass `--disable-rack-aware`).

---

## Preferred Leader Election & Leader Skew

- **Preferred leader** — the broker at index 0 of the `replicas` list. Kafka *prefers* to make
  it the leader so that leadership is distributed as evenly as the replica list is.
- **Leader skew** — when failures or reassignments leave leadership concentrated on a subset of
  brokers. Leaders do all produce and (usually) all consume work, so skew means a few brokers
  carry most of the CPU, network and page-cache load while others idle.

```bash
# Measure skew: count leaders per broker
kafka-topics.sh --bootstrap-server b1:9092 --describe | \
  grep -oP 'Leader: \K[0-9]+' | sort -n | uniq -c
#  142 1
#  139 2
#  141 3
#   12 4      <- broker 4 just restarted; it owns almost nothing
#  144 5
#  142 6

# How many partitions are NOT led by their preferred replica?
# JMX: kafka.controller:type=KafkaController,name=PreferredReplicaImbalanceCount

# Trigger preferred election for everything
kafka-leader-election.sh --bootstrap-server b1:9092 --election-type PREFERRED --all-topic-partitions

# ...or only for a specified set
kafka-leader-election.sh --bootstrap-server b1:9092 --election-type PREFERRED \
  --path-to-json-file prefer.json
```

| Broker config | Default | Effect |
|---|---|---|
| `auto.leader.rebalance.enable` | `true` | Controller periodically runs preferred election automatically |
| `leader.imbalance.check.interval.seconds` | `300` | How often it checks |
| `leader.imbalance.per.broker.percentage` | `10` | Only acts if a broker's imbalance exceeds this percentage |

`--election-type UNCLEAN` is the other mode: it elects an out-of-sync replica as leader. That
discards every record the old leader had beyond the new leader's log end offset.

**Gotcha:** `auto.leader.rebalance.enable=true` can fire *during* your reassignment and during
a rolling restart, shifting leadership at exactly the moment you were trying to keep it stable.
On large clusters with latency-sensitive producers it is common to disable it and run
`kafka-leader-election.sh` deliberately at the end of each maintenance step.

---

## Worked Example: Decommissioning Broker 6 from a 6-Broker Cluster

**Cluster:** brokers 1–6, 10 Gbps NICs, 3 racks (`a`:1,4 `b`:2,5 `c`:3,6).
**Topic under test:** `order-events`, 12 partitions, RF=3, 4.2 TB total, ~180 MB/s produce.
**Broker 6 holds:** 6 replicas of `order-events` (~2.1 TB of the topic's replica bytes) plus
other topics; **total 3.4 TB to evacuate**.
**Goal:** remove broker 6 with zero producer errors and no durability dip.

### Step 0 — Pre-flight

```bash
# Nothing else may be in flight
kafka-reassign-partitions.sh --bootstrap-server b1:9092 --list
# No partition reassignments found.

# Baseline health: these MUST be zero before you start
# JMX kafka.server:type=ReplicaManager,name=UnderReplicatedPartitions          -> 0
# JMX kafka.controller:type=KafkaController,name=OfflinePartitionsCount        -> 0
# JMX kafka.controller:type=KafkaController,name=ActiveControllerCount (sum)   -> 1

# Capacity check: can 5 brokers hold 6 brokers' data?
#   current used per broker ~3.4 TB of 8 TB  -> 20.4 TB total
#   after:  20.4 TB / 5 = 4.1 TB per broker of 8 TB  -> 51% full. OK.
#   DURING: destination brokers hold old+new simultaneously -> peak ~4.8 TB. Still OK.
```

> **Key insight:** the transient peak during reassignment is the real capacity constraint, not
> the post-state. Source replicas are deleted only after the move commits.

### Step 1 — Capture current state (your rollback plan)

```bash
cat > topics.json <<'EOF'
{"version":1,"topics":[{"topic":"order-events"},{"topic":"payment-events"},{"topic":"audit-log"}]}
EOF

kafka-reassign-partitions.sh --bootstrap-server b1:9092 \
  --topics-to-move-json-file topics.json \
  --broker-list "1,2,3,4,5" \
  --generate > generate-output.txt

# generate-output.txt contains two blocks:
#   Current partition replica assignment
#   {"version":1,"partitions":[{"topic":"order-events","partition":0,"replicas":[1,2,6],...
#   Proposed partition reassignment configuration
#   {"version":1,"partitions":[{"topic":"order-events","partition":0,"replicas":[3,5,1],...

sed -n '2p' generate-output.txt > rollback.json   # CURRENT — keep this, it is your undo
sed -n '5p' generate-output.txt > plan-draft.json # PROPOSED — needs editing
```

### Step 2 — Fix the generated plan

`--generate` shuffles everything, which would move far more data than necessary. Edit it so that
**only replicas on broker 6 move**, each to the least-loaded broker in a rack that the partition
does not already occupy.

```json
{
  "version": 1,
  "partitions": [
    { "topic": "order-events", "partition": 0,  "replicas": [1, 2, 3], "log_dirs": ["any","any","any"] },
    { "topic": "order-events", "partition": 3,  "replicas": [4, 5, 3], "log_dirs": ["any","any","any"] },
    { "topic": "order-events", "partition": 7,  "replicas": [2, 3, 4], "log_dirs": ["any","any","any"] },
    { "topic": "order-events", "partition": 9,  "replicas": [5, 1, 3], "log_dirs": ["any","any","any"] },
    { "topic": "order-events", "partition": 10, "replicas": [3, 4, 2], "log_dirs": ["any","any","any"] },
    { "topic": "order-events", "partition": 11, "replicas": [1, 3, 5], "log_dirs": ["any","any","any"] }
  ]
}
```

Checks before executing — each has burned someone:

| Check | Why |
|---|---|
| No `6` appears anywhere in `replicas` | Otherwise the broker is not actually evacuated |
| No duplicate broker ID within one `replicas` list | RF=3 on 2 physical brokers = silent durability loss; the API rejects it, but hand-edits miss it in large files |
| Each partition's 3 replicas span 3 racks | `[1,4,3]` is rack a,a,c — survives one AZ loss only by luck |
| Every partition of the topic is listed, or deliberately omitted | Omitted partitions keep their old assignment |
| `len(replicas) == replication.factor` | Reassignment is also how you accidentally change RF |

### Step 3 — Size the throttle

```
Headroom per destination broker:
  10 Gbps NIC            = 1250 MB/s
  live produce in        ~  180 MB/s  (leader ingest share)
  live consume out       ~  420 MB/s
  normal replication     ~  360 MB/s
  --------------------------------------
  headroom               ~  290 MB/s
  take 50%               ~  145 MB/s   -> throttle 100 MB/s, round down for safety

Duration estimate:
  3.4 TB = 3,400,000 MB
  5 destination brokers x 100 MB/s = 500 MB/s aggregate
  3,400,000 / 500 = 6,800 s  ~= 1 h 53 min    (assume 2.5 h with contention)
```

### Step 4 — Execute in batches

Do not submit 3.4 TB as one plan. Batch by partition so each batch is 15–30 minutes and can be
cancelled cheaply.

```bash
kafka-reassign-partitions.sh --bootstrap-server b1:9092 \
  --reassignment-json-file plan-batch1.json \
  --throttle 100000000 \
  --execute

# Output shape:
# Current partition replica assignment
# {"version":1,"partitions":[...]}   <- save this too, printed every time
# Save this to use as the --reassignment-json-file option during rollback
# Successfully started partition reassignments for order-events-0,order-events-3
# Warning: You must run --verify periodically, until the reassignment completes,
# to ensure throttle is removed.
```

### Step 5 — Monitor while it runs

```bash
watch -n 30 'kafka-reassign-partitions.sh --bootstrap-server b1:9092 \
  --reassignment-json-file plan-batch1.json --verify'

# Status: in progress
# Reassignment of partition order-events-0 is still in progress.
# Reassignment of partition order-events-3 is completed.
# Clearing broker-level throttles on brokers 1,2,3,4,5,6
# Throttle was removed.      <- only printed once ALL listed partitions are done
```

Watch simultaneously:

| Metric (JMX) | Expected | Abort if |
|---|---|---|
| `kafka.server:type=ReplicaManager,name=UnderReplicatedPartitions` | Rises (new replicas are URP by definition), then falls | Stops falling for >10 min |
| `kafka.server:type=ReplicaFetcherManager,name=MaxLag,clientId=Replica` | Bounded, trending down per batch | Monotonically growing |
| `kafka.network:type=RequestMetrics,name=TotalTimeMs,request=Produce` p99 | Within normal band | >2× baseline |
| `kafka.server:type=BrokerTopicMetrics,name=BytesInPerSec` | Flat (live traffic unaffected) | Drops — producers are being throttled/erroring |
| Consumer lag (`kafka-consumer-groups.sh --describe`) | Flat | Climbing on healthy consumers |

### Step 6 — Verify and clean up

```bash
# All batches complete
kafka-reassign-partitions.sh --bootstrap-server b1:9092 \
  --reassignment-json-file plan-batch1.json --verify
# Status of partition reassignment:
# Reassignment of partition order-events-0 is completed.
# Reassignment of partition order-events-3 is completed.
# Clearing broker-level throttles on brokers 1,2,3,4,5,6
# Throttle was removed.

# Prove broker 6 holds nothing
kafka-topics.sh --bootstrap-server b1:9092 --describe | grep -E 'Replicas: .*\b6\b'
# (no output = evacuated)

# Prove no throttle configs survive
for b in 1 2 3 4 5 6; do
  kafka-configs.sh --bootstrap-server b1:9092 --describe --entity-type brokers --entity-name $b
done | grep -i throttl
# (no output)

# Rebalance leadership after the churn
kafka-leader-election.sh --bootstrap-server b1:9092 --election-type PREFERRED --all-topic-partitions
```

### Step 7 — Shut down broker 6

```properties
# On broker 6, before stopping — ensures leaders are handed off cleanly
controlled.shutdown.enable=true
# (default true; the retry/backoff settings of ZooKeeper mode no longer exist in 4.x)
# Wait for the process to exit: that is the end of controlled shutdown
```

```bash
systemctl stop kafka            # on broker 6
# In its log, expect:
#   INFO [KafkaServer id=6] Starting controlled shutdown
#   INFO [KafkaServer id=6] Controlled shutdown request returned successfully after 1 retries

# KRaft: unregister so the controller stops tracking it
kafka-cluster.sh unregister --bootstrap-server b1:9092 --id 6
```

### What goes wrong if you skip the throttle

Same cluster, same 3.4 TB, `--execute` with no `--throttle`:

```
t+0s     Reassignment submitted. Five destination brokers each open replica
         fetchers against the source leaders and pull AS FAST AS THE NIC ALLOWS.

t+10s    Replication traffic saturates 10 Gbps on brokers 1-6 simultaneously.
         Measured: BytesOutPerSec jumps 600 MB/s -> 1210 MB/s per broker.

t+30s    Produce requests now queue behind replication fetches in the same
         network threads. Produce p99 latency: 8 ms -> 2,400 ms.
         kafka.network:type=RequestMetrics,name=RequestQueueTimeMs,request=Produce
         climbs from ~1 ms to ~1,900 ms.

t+60s    Ordinary (non-reassignment) followers cannot keep up with their leaders
         because the link is full. replica.lag.time.max.ms (default 30000) expires.
         UnderReplicatedPartitions: 0 -> 847.

t+75s    ISR for many partitions drops to 1. Topics with min.insync.replicas=2
         now REJECT WRITES:
           org.apache.kafka.common.errors.NotEnoughReplicasException:
             Messages are rejected since there are fewer in-sync replicas than required
         Producers with retries exhaust their delivery.timeout.ms and drop records.

t+90s    Page cache on every broker is thrashed by the sequential bulk reads of
         cold historical segments. Consumer fetches that were page-cache hits
         become disk reads. Consumer lag climbs across unrelated topics.

t+120s   Controller sees ISR shrink/expand churn on hundreds of partitions and
         writes a storm of PartitionChangeRecords, adding metadata-plane load.

Outcome: a routine capacity operation became a cluster-wide produce outage.
         Cancelling now still leaves partially-copied replicas and a cluster that
         needs 10-20 minutes to re-form ISR.
```

> **Key insight:** the throttle does not exist to be polite to the network. It exists because
> unthrottled replication competes with *ordinary* replication, and losing ordinary replication
> is what converts a background copy into a `min.insync.replicas` write outage.

**Gotcha:** `--cancel` on a runaway unthrottled reassignment is not instant relief. The in-flight
fetches drain first, and the discarded partial replicas leave disk space consumed until log
cleanup runs. Setting the throttle *before* cancelling (`--additional --execute --throttle`)
often calms the cluster faster than cancelling does.

---

## Adding a Broker and Rebalancing Onto It

A new broker receives **no existing partitions**. It only gets replicas of topics/partitions
created after it joined. Without explicit reassignment it stays nearly idle.

```bash
# 1. Start broker 7, confirm registration
kafka-broker-api-versions.sh --bootstrap-server b7:9092 | head -1
kafka-metadata-quorum.sh --bootstrap-server b1:9092 describe --status | grep Observers

# 2. Generate a plan over the FULL broker list including the new one
kafka-reassign-partitions.sh --bootstrap-server b1:9092 \
  --topics-to-move-json-file topics.json \
  --broker-list "1,2,3,4,5,6,7" \
  --generate > rebalance.txt

# 3. Edit down: move only enough partitions to equalise, not everything
# 4. Execute in batches with a throttle, exactly as in the decommission procedure
```

| Strategy | Data moved | When |
|---|---|---|
| Full `--generate` output | Up to 100% of cluster data | Never on a large production cluster |
| Hand-edited partial plan | ~`1/N` of data for an Nth broker | Default choice |
| Let new topics land naturally | 0 | High topic-churn clusters where imbalance self-corrects |
| Cruise Control / `kafka-rebalance` operator | Goal-driven, incremental, size- and throughput-aware | Clusters >20 brokers; the tool exists for exactly this |

**Gotcha:** adding brokers to fix a *disk space* emergency does not help until reassignment
finishes — and reassignment needs free disk on destinations plus network headroom you do not
have during a disk emergency. Scale out before you are at 85%, not at 97%. The emergency lever
is reducing `retention.ms` on the largest topic, which frees space in one log-cleanup cycle.

---

## Intra-Broker Moves (JBOD)

With multiple `log.dirs`, a single broker can be internally imbalanced — one disk at 95%, another
at 40%. `log_dirs` in the plan handles this without any network transfer.

```json
{
  "version": 1,
  "partitions": [
    { "topic": "order-events", "partition": 4, "replicas": [2],
      "log_dirs": ["/data/disk3/kafka-logs"] }
  ]
}
```

```bash
# Must target the specific broker, not the cluster bootstrap
kafka-reassign-partitions.sh --bootstrap-server b2:9092 \
  --reassignment-json-file move-dir.json --execute

# Inspect per-directory placement and sizes
kafka-log-dirs.sh --bootstrap-server b2:9092 --describe --broker-list 2 | \
  python3 -c 'import sys,json; d=json.loads(sys.stdin.readlines()[-1]);
print([(x["logDir"], sum(p["size"] for p in x["partitions"])) for b in d["brokers"] for x in b["logDirs"]])'
```

**Gotcha:** intra-broker moves still copy the full partition from one disk to the other and are
bounded by disk I/O, not the replication throttle (which is a network-side control). A 200 GB
partition move can saturate both the source and destination spindles for the duration; schedule
these the same way you would schedule a network reassignment.
