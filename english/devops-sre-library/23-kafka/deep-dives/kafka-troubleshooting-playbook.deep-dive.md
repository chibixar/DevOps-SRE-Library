# Deep Dive: Kafka Troubleshooting Playbook

A symptom-indexed diagnostic reference. Each entry follows the same shape: **symptom → what it
actually means → commands → likely causes → resolution**. Structured like
`06-kubernetes/deep-dives/kubernetes-troubleshooting.deep-dive.md`: establish which layer owns
the problem before reaching for a fix.

---

## Top-Level Triage Flowchart

```
                        ALERT / REPORT
                              |
              +---------------+----------------+
              |                                |
     Is the CLUSTER healthy?            Only ONE app affected?
              |                                |
   kafka-topics.sh --describe           -> jump to CLIENT SIDE
     --under-replicated-partitions
     --unavailable-partitions
              |
   +----------+-----------+
   |                      |
 URP > 0 or          all zero
 offline > 0              |
   |                      |
   v                      v
BROKER/REPLICATION   Is the CONTROLLER stable?
   |                 ActiveControllerCount == 1 cluster-wide?
   |                      |
   |            +---------+---------+
   |            |                   |
   |          no (0 or >1)        yes
   |            |                   |
   |            v                   v
   |     CONTROLLER SECTION    CLIENT SIDE
   |                                |
   |                   +------------+-------------+
   |                   |            |             |
   v                 producer     consumer     admin/metadata
BROKER SIDE            |            |             |
 - disk full           |            |             +-> UnknownTopicOrPartition
 - ISR flapping        |            |                 TopicAuthorizationException
 - won't start         |            |
 - high produce        |            +-> lag growing
   latency             |                CommitFailedException
                       |                rebalance storm
                       +-> TimeoutException
                           buffer exhaustion
                           NotEnoughReplicas
```

**The first three commands of any Kafka incident**, in this order, before any theory:

```bash
kafka-topics.sh --bootstrap-server b1:9092 --describe --under-replicated-partitions
kafka-topics.sh --bootstrap-server b1:9092 --describe --unavailable-partitions
kafka-broker-api-versions.sh --bootstrap-server b1:9092 | grep -c "id:"   # live broker count
```

**Gotcha:** `--under-replicated-partitions` with an empty result prints nothing at all, which is
indistinguishable from the command failing silently against an unreachable bootstrap server.
Always check the exit code or run the broker count alongside it.

---

## Symptom: Consumer Lag Growing

**What it means** — the consumer group's commit position is falling behind the log end offset.
Lag is a *rate* problem: consumption rate < production rate. It says nothing about why.

```bash
kafka-consumer-groups.sh --bootstrap-server b1:9092 --describe --group ledger-service
# GROUP          TOPIC   PARTITION  CURRENT-OFFSET  LOG-END-OFFSET  LAG     CONSUMER-ID       HOST
# ledger-service orders  0          88470310        88470312        2       consumer-1-a3f   /10.2.4.1
# ledger-service orders  3          81002114        91883007        10880893 consumer-2-b71  /10.2.4.2
# ledger-service orders  5          88470110        88470310        200     -                 -
```

Read the output shape before reading the numbers:

| Output pattern | Diagnosis |
|---|---|
| Lag high on **all** partitions, evenly | Under-provisioned consumers, or a slow downstream dependency |
| Lag high on **one** partition | **Key skew** — a hot key concentrates traffic on one partition |
| `CONSUMER-ID` is `-` | **No consumer assigned** — group is rebalancing, or has fewer members than partitions |
| `CURRENT-OFFSET` is `-` | Group has never committed for that partition |
| Lag flat and high, not growing | Backlog from a past outage; check the *rate of change*, not the value |
| Lag oscillating sawtooth | Rebalance storm — see that section |

| Likely cause | Confirming evidence | Resolution |
|---|---|---|
| Too few consumers | Members < partitions | Scale consumers up to (not beyond) partition count |
| **Consumers ≥ partitions** | Extra members idle with no assignment | Partitions are the parallelism ceiling — **add partitions**, not consumers |
| Slow downstream (DB, API) | Consumer CPU low, high wait time in app traces | Fix downstream, or batch writes |
| Key skew | One partition's lag dominates | Change the partitioning key, or add a salt |
| `max.poll.records` too high | Long gaps between polls; `poll-latency-max` high | Lower `max.poll.records` |
| Small fetches | `fetch-size-avg` tiny, high fetch rate | Raise `fetch.min.bytes` — see `kafka-performance-tuning.deep-dive.md` |
| Consumer stuck/deadlocked | Lag frozen, member still in group, no progress | Thread dump the consumer; check for a blocking call in the poll loop |

```bash
# Is it a rate problem or a stuck-consumer problem? Sample twice.
for i in 1 2; do
  kafka-consumer-groups.sh --bootstrap-server b1:9092 --describe --group ledger-service \
    | awk 'NR>1 {s+=$6} END {print systime(), "total_lag="s}'
  sleep 60
done
# 1764253330 total_lag=10881295
# 1764253390 total_lag=11204117     -> growing ~5,380/s: consumption rate is genuinely too low
```

> **Key insight:** adding consumer instances beyond the partition count does **nothing**. The
> extra members sit idle holding a group membership slot. If lag is high and every partition
> already has a distinct consumer, the only levers are faster per-record processing or more
> partitions.

**Gotcha:** `kafka-consumer-groups.sh --describe` run against a group using a transactional
producer reports lag inflated by transaction markers, which occupy offsets but are not records.
A `read_committed` consumer that is fully caught up can legitimately show a small, permanent
non-zero lag. Alert on lag *trend*, not on `lag > 0`.

---

## Symptom: Under-Replicated Partitions (URP)

**What it means** — one or more followers have fallen out of the ISR. The partition is still
serving traffic but its durability guarantee is degraded. URP > 0 is the single most important
Kafka health signal.

```bash
kafka-topics.sh --bootstrap-server b1:9092 --describe --under-replicated-partitions
# Topic: orders  Partition: 3  Leader: 2  Replicas: 2,4,6  Isr: 2,4
# Topic: orders  Partition: 7  Leader: 1  Replicas: 1,6,3  Isr: 1,3
# Topic: payments Partition: 0 Leader: 5  Replicas: 5,6,2  Isr: 5,2
```

```bash
# Which broker is missing from the ISRs? Count it.
kafka-topics.sh --bootstrap-server b1:9092 --describe --under-replicated-partitions \
  | sed -E 's/.*Replicas: ([0-9,]+).*Isr: ([0-9,]+).*/\1 \2/' \
  | awk '{n=split($1,r,","); split($2,i,","); for(x in r){f=0; for(y in i) if(r[x]==i[y]) f=1;
          if(!f) print r[x]}}' | sort | uniq -c | sort -rn
#  48 6        <- broker 6 is the common factor in every URP
#   1 4
```

| JMX metric | Meaning |
|---|---|
| `kafka.server:type=ReplicaManager,name=UnderReplicatedPartitions` | Per-broker URP count |
| `kafka.server:type=ReplicaManager,name=IsrShrinksPerSec` / `IsrExpandsPerSec` | **Flapping detector** |
| `kafka.server:type=ReplicaFetcherManager,name=MaxLag,clientId=Replica` | Worst follower lag in records |
| `kafka.server:type=ReplicaManager,name=UnderMinIsrPartitionCount` | **Writes are being rejected** |

| Likely cause | Evidence | Resolution |
|---|---|---|
| A broker is down | Broker count < expected; one broker in every URP | Restart it; URP clears as it catches up |
| Broker alive but slow (disk, GC) | High `LocalTimeMs`, long GC pauses on that broker | Investigate that broker specifically |
| Network saturation between brokers | High `RemoteTimeMs`, NIC at line rate | Check for an unthrottled reassignment |
| **Unthrottled partition reassignment** | A reassignment is in progress | Throttle it — see `partition-reassignment-and-rebalancing-ops.deep-dive.md` |
| Traffic spike exceeding follower fetch | URP across all brokers, correlates with produce rate | Scale out, or raise `num.replica.fetchers` |
| `replica.lag.time.max.ms` too aggressive | Constant shrink/expand with no other symptom | Raise from the 30000 ms default (carefully) |

```properties
replica.lag.time.max.ms=30000      # follower is dropped from ISR after this long without catching up
num.replica.fetchers=4             # fetcher threads per broker; raise for high partition counts
replica.fetch.max.bytes=1048576
```

**Gotcha:** URP = 0 does **not** mean healthy if `min.insync.replicas` is not met somewhere.
`UnderMinIsrPartitionCount > 0` means producers with `acks=all` are being rejected with
`NotEnoughReplicasException` right now — a hard write outage that the URP count alone
under-states. Alert on both.

---

## Symptom: Offline Partitions

**What it means** — the partition has **no leader**. It is completely unavailable for both
produce and fetch. This is a data-plane outage, not a degradation. `Isr` keeps the last member (with Eligible Leader Replicas enabled it may be empty, see `Elr`).

```bash
kafka-topics.sh --bootstrap-server b1:9092 --describe --unavailable-partitions
# Topic: orders  Partition: 3  Leader: none  Replicas: 2,4,6  Isr: 4
```

| JMX metric | Alert threshold |
|---|---|
| `kafka.controller:type=KafkaController,name=OfflinePartitionsCount` | **> 0, page immediately** |
| `kafka.controller:type=KafkaController,name=ActiveControllerCount` | Must sum to exactly 1 cluster-wide |

| Likely cause | Resolution |
|---|---|
| All replicas of the partition are on down brokers | Bring any replica broker back — this is the only lossless fix |
| Replicas concentrated on one rack that failed | Fix placement afterwards: `broker.rack` + RF ≥ racks |
| Controller is down/unstable | See the controller section; offline partitions are a *symptom* |
| Disk failure destroyed the only in-sync replica | Unclean election (lossy) or restore from a mirror |

```bash
# LAST RESORT — elects an out-of-sync replica as leader. THIS LOSES DATA.
cat > unclean.json <<'EOF'
{"partitions":[{"topic":"orders","partition":3}]}
EOF
kafka-leader-election.sh --bootstrap-server b1:9092 --election-type UNCLEAN --path-to-json-file unclean.json
```

> **Key insight:** unclean leader election trades durability for availability and the trade is
> irreversible. The elected replica's log becomes the truth; every record the old leader had
> beyond that replica's high-water mark is gone permanently, including records that were
> acknowledged to producers with `acks=all`. Decide this consciously, with the data owner, never
> reflexively to clear a red dashboard.

```properties
unclean.leader.election.enable=false   # keep false; enable per-topic, deliberately, if ever
```

**Gotcha:** setting `unclean.leader.election.enable=true` cluster-wide "so this never happens
again" means a future transient failure silently truncates data with no human in the loop and no
alert. The correct permanent fix is rack-aware placement and RF ≥ 3, not disabling the safety.

---

## Symptom: Producer `TimeoutException` / Buffer Exhaustion

**What it means** — two different errors that both surface as "the producer is stuck".

```
org.apache.kafka.common.errors.TimeoutException:
  Expiring 43 record(s) for orders-3:120000 ms has passed since batch creation
```
→ Batches sat in the accumulator past `delivery.timeout.ms` without being acknowledged.

```
org.apache.kafka.common.errors.TimeoutException:
  Failed to allocate memory within the configured max blocking time 60000 ms
```
→ `buffer.memory` is full; the send thread is blocked waiting for space.

```
BUFFER EXHAUSTION CHAIN

  app.send() -> [ RecordAccumulator: buffer.memory=32MB ] -> sender thread -> broker
                           ^                                      |
                           |                        broker slow / unreachable
                           |                                      |
                  batches accumulate <-------------------- acks not returning
                           |
             buffer full -> send() BLOCKS for max.block.ms
                           |
             then throws TimeoutException -> looks like "Kafka is down"
```

```bash
# The producer's own metrics tell you which of the two it is
# JMX: kafka.producer:type=producer-metrics,client-id=*
#   buffer-available-bytes   -> near 0 = exhaustion
#   record-queue-time-avg    -> high = batches waiting on the broker
#   request-latency-avg      -> high = broker side is slow
#   record-error-rate        -> actual failures

kafka-topics.sh --bootstrap-server b1:9092 --describe --topic orders | head -3
kafka-configs.sh --bootstrap-server b1:9092 --describe --entity-type brokers --entity-name 1
```

| Likely cause | Evidence | Resolution |
|---|---|---|
| Broker unreachable (network/DNS/LB) | `request-latency-avg` → timeout; connection errors in log | Fix connectivity; check `advertised.listeners` |
| `min.insync.replicas` not met | `NotEnoughReplicasException` in logs | Restore ISR — this is a URP problem |
| Broker overloaded | `RequestQueueTimeMs` high on broker | See `kafka-performance-tuning.deep-dive.md` |
| Producer throughput > cluster capacity | `buffer-available-bytes` ~0, brokers healthy-but-busy | Raise `buffer.memory`, or throttle the app, or scale the cluster |
| Quota throttling | `produce-throttle-time-avg` > 0 | Raise the quota — see `kafka-security-hardening.deep-dive.md` |
| Leader election in progress | Transient, resolves in seconds | Retries handle it; raise `delivery.timeout.ms` if too tight |

```properties
buffer.memory=67108864        # default 33554432
max.block.ms=60000            # how long send() blocks before throwing
delivery.timeout.ms=120000    # total deadline; must be >= linger.ms + request.timeout.ms
request.timeout.ms=30000
retries=2147483647            # default in modern clients; bounded by delivery.timeout.ms
```

**Gotcha:** raising `buffer.memory` to stop `TimeoutException` converts a fast failure into a
slow one. The buffer is a shock absorber for *bursts*, not a fix for a sustained rate mismatch —
if production exceeds what the cluster accepts, a bigger buffer only extends the time before the
same exception, while increasing the amount of in-flight data lost if the process dies.

---

## Symptom: `CommitFailedException` and Rebalance-During-Processing

**What it means** — the consumer tried to commit offsets for partitions it no longer owns. It
was evicted from the group mid-batch and a rebalance reassigned its partitions.

```
org.apache.kafka.clients.consumer.CommitFailedException: Offset commit cannot be completed
since the consumer is not part of an active group for auto partition assignment; it is likely
that the consumer was kicked out of the group.
```

```
THE max.poll.interval.ms EVICTION

  poll() returns 500 records ----+
                                 | app processes them: 500 x 700ms = 350s
  coordinator expects another    |
  poll() within 300s ------------+
                                 |
  300s elapses -> coordinator evicts this member
                                 |
  app finishes, calls commitSync() -> CommitFailedException
                                 |
  partitions already reassigned -> the OTHER consumer reprocesses the batch -> DUPLICATES
```

| Likely cause | Evidence | Resolution |
|---|---|---|
| Processing slower than `max.poll.interval.ms` | `poll-latency-max` near the limit | **Lower `max.poll.records`** first |
| A single pathological record (huge, or triggers a slow path) | Eviction correlates with specific offsets | Add a per-record timeout; dead-letter the record |
| Blocking call in the poll loop (sync HTTP, lock) | Thread dump shows the poll thread blocked | Move work off the poll thread |
| GC pause exceeding `session.timeout.ms` | GC log shows multi-second pauses | Tune heap — see `kafka-performance-tuning.deep-dive.md` |
| `session.timeout.ms` too tight for the network | Evictions during network jitter | Raise `session.timeout.ms` (within broker `group.max.session.timeout.ms`) |

```properties
max.poll.records=100           # the first and usually the correct knob
max.poll.interval.ms=300000
session.timeout.ms=45000
heartbeat.interval.ms=3000     # keep at ~1/3 of session.timeout.ms
```

> **Key insight:** `session.timeout.ms` and `max.poll.interval.ms` detect two different failures.
> Heartbeats run on a **background thread**, so a consumer stuck in a slow `processRecords()` keeps
> heartbeating happily — `session.timeout.ms` will never catch it. Only `max.poll.interval.ms`
> detects a live-but-not-progressing consumer. Tuning the wrong one is the most common wasted fix.

```java
// Sizing rule, applied explicitly
// max.poll.records x p99_processing_time_per_record < 0.5 x max.poll.interval.ms
// 100 records x 700 ms = 70 s  <  150 s   -> safe margin

// For genuinely long processing: pause, work on another thread, keep polling
consumer.pause(consumer.assignment());
Future<?> work = executor.submit(() -> doLongWork());
while (!work.isDone()) consumer.poll(Duration.ofMillis(100));  // stays in group; a rebalance drops pause state, so re-pause in onPartitionsAssigned
consumer.resume(consumer.paused());
```

**Gotcha:** catching `CommitFailedException` and retrying the commit is always wrong — the
partitions are gone and the retry cannot succeed. The only valid handling is to abort the current
batch's side effects (or rely on idempotency) and let the rebalance complete. Code that retries
in a loop here produces an infinitely-looping consumer that never processes anything.

---

## Symptom: Rebalance Storms

**What it means** — the group rebalances repeatedly, spending more time rebalancing than
processing. Lag shows a sawtooth; throughput collapses.

```bash
grep -E "\(Re-\)joining group|Successfully joined group" /var/log/app/consumer.log \
  | tail -20
# 14:02:11 (Re-)joining group
# 14:02:14 Successfully joined group with generation 8841
# 14:02:49 (Re-)joining group
# 14:02:52 Successfully joined group with generation 8842
# 14:03:27 (Re-)joining group ...                                <- every ~38s

# Generation number is the storm counter — compare it over a minute
kafka-consumer-groups.sh --bootstrap-server b1:9092 --describe --group ledger-service --state
# GROUP          COORDINATOR  ASSIGNMENT-STRATEGY  STATE                #MEMBERS
# ledger-service b2:9092 (2)  range                PreparingRebalance   11
```

| Likely cause | Evidence | Resolution |
|---|---|---|
| One member repeatedly evicted on `max.poll.interval.ms` | Same member ID keeps rejoining | Fix that consumer's processing time |
| Pods restarting (OOM, liveness probe) | Kubernetes restart count climbing | Fix the pod, not Kafka |
| Eager assignor + frequent scaling | `STATE` cycles, strategy is `range`/`roundrobin` | Switch to `CooperativeStickyAssignor` |
| No static membership during rolling restarts | Every restart triggers two rebalances | Set `group.instance.id` |
| `session.timeout.ms` below network jitter | Evictions with no processing issue | Raise it |

```properties
# 1. Cooperative rebalancing — only affected partitions pause (see 13-messaging-streaming deep dive)
partition.assignment.strategy=org.apache.kafka.clients.consumer.CooperativeStickyAssignor

# 2. Static membership — a restart within session.timeout.ms causes NO rebalance at all
group.instance.id=ledger-service-pod-3          # must be stable across restarts
session.timeout.ms=45000

# 3. Broker-side: batch joining members instead of rebalancing per arrival
group.initial.rebalance.delay.ms=3000
```

```yaml
# Stable identity from a StatefulSet ordinal — the usual Kubernetes pattern
env:
  - name: POD_NAME
    valueFrom: { fieldRef: { fieldPath: metadata.name } }
  - name: KAFKA_GROUP_INSTANCE_ID
    value: "$(POD_NAME)"
```

**Gotcha:** `group.instance.id` makes a *crashed* consumer invisible for the whole
`session.timeout.ms` — the coordinator deliberately waits for it to come back rather than
reassigning. With `session.timeout.ms=300000`, a genuinely dead pod stalls its partitions for
five minutes. Static membership trades fast failure detection for restart stability; size
`session.timeout.ms` to your actual restart duration, not higher.

---

## Symptom: Broker Won't Start

```bash
journalctl -u kafka -n 100 --no-pager
tail -200 /var/log/kafka/server.log
```

| Error in the log | Meaning | Resolution |
|---|---|---|
| `InconsistentClusterIdException: The Cluster ID X doesn't match stored clusterId Y` | Log dir belongs to a different cluster | Confirm which is correct; **never** blindly edit `meta.properties` |
| `InconsistentBrokerIdException` | `node.id` in config ≠ `meta.properties` | Align config with the data dir, not the reverse |
| `No meta.properties found in /var/lib/kafka` (KRaft) | Storage never formatted | `kafka-storage.sh format -t <id> -c server.properties` |
| `CorruptRecordException` / `Found invalid messages during fetch` | Segment corruption, usually unclean shutdown | Let recovery run; if it fails, delete the bad segment (loses that data) |
| `There are no in-flight requests... Timed out waiting to send the call` on startup | Cannot reach the controller quorum | Check `controller.quorum.voters` reachability |
| `Disk error while locking directory` / `Failed to acquire lock on file .lock` | Another broker process is already running | Kill the stale process |
| `java.io.IOException: No space left on device` | Disk full | See the disk-full section |
| `Shutdown broker because all log dirs have failed` | Every data dir errored | Hardware/mount problem; do not restart into the same state |

```bash
# Unclean shutdown recovery uses very few threads by default and can take hours on large logs
grep "Recovering unflushed segment" /var/log/kafka/server.log | wc -l
# 14217
grep -c "Loading producer state" /var/log/kafka/server.log
```

```properties
num.recovery.threads.per.data.dir=8     # default 2 (1 before 4.0) — raise it BEFORE you need it
```

```bash
# Identify a specific corrupt segment
kafka-dump-log.sh --files /var/kafka-logs/orders-3/00000000000088470310.log \
  --verify-index-only --print-data-log 2>&1 | tail -20

# Cluster ID mismatch: inspect, understand, then decide
cat /var/lib/kafka/meta.properties
# cluster.id=MkU3OEVBNTcwNTJENDM2Qk
# node.id=3
# version=1
```

> **Key insight:** an unclean shutdown's recovery time is proportional to the number of segments
> that need checksum verification, not to data size per se. A broker with 4,000 partitions and
> small segments recovers far slower than one with 400 partitions and large segments. Raising
> `num.recovery.threads.per.data.dir` is a free change that only helps during an outage — set it
> on day one, because you cannot set it during the incident without another restart.

**Gotcha:** deleting `meta.properties` to "fix" a cluster ID mismatch makes the broker format
itself as a new, empty member and join with no data. Every partition it hosted becomes
under-replicated and re-replicates from scratch, and if it was the only in-sync replica for
anything, that data is gone. Diagnose which ID is correct before touching the file.

---

## Symptom: Disk Full

**What it means** — the log dir is out of space. Kafka marks the dir failed and takes the broker
offline. The emergency is real; the fix must not make it worse.

```bash
df -h /var/kafka-logs
du -sh /var/kafka-logs/* | sort -rh | head -10
# 412G  /var/kafka-logs/clickstream-11
# 388G  /var/kafka-logs/clickstream-4

kafka-log-dirs.sh --bootstrap-server b1:9092 --describe --broker-list 1,2,3 \
  | tail -1 | jq -r '.brokers[] | .broker, (.logDirs[].partitions[] | "\(.partition) \(.size)")' | head
```

| Likely cause | Resolution (safe order) |
|---|---|
| Retention too long / never set | **Reduce `retention.ms` on the biggest topic** — space frees as segments roll out |
| A consumer stalled; compaction can't proceed past it | Fix the consumer; cleaner resumes |
| Reassignment doubled a partition's footprint temporarily | Wait, or cancel the reassignment |
| Log cleaner thread died | `grep -i "cleaner" server.log`; restart broker to restart the cleaner |
| Unbalanced partition placement | Reassign — see `partition-reassignment-and-rebalancing-ops.deep-dive.md` |

```bash
# SAFEST first action: shorten retention on the largest topic. Takes effect on the next
# retention check (log.retention.check.interval.ms, default 300000).
kafka-configs.sh --bootstrap-server b1:9092 --alter --entity-type topics \
  --entity-name clickstream --add-config retention.ms=21600000

# Revert once recovered
kafka-configs.sh --bootstrap-server b1:9092 --alter --entity-type topics \
  --entity-name clickstream --delete-config retention.ms
```

```properties
log.retention.check.interval.ms=300000
log.cleaner.enable=true
log.cleaner.threads=2
```

**Gotcha:** never `rm` segment files from a running broker's log dir. The broker holds open file
handles and in-memory index state; deleting files underneath it produces `CorruptRecordException`
on fetch and an offset index that points at bytes that no longer exist. Always change retention
and let Kafka delete, or stop the broker first.

---

## Symptom: High Produce Latency

**What it means** — p99 produce latency is up. The broker's request-time breakdown tells you
exactly which stage owns it; there is no need to guess.

```
Produce request total time = RequestQueueTime + LocalTime + RemoteTime
                           + ThrottleTime + ResponseQueueTime + ResponseSendTime
```

| JMX `kafka.network:type=RequestMetrics,request=Produce,name=...` | High means |
|---|---|
| `RequestQueueTimeMs` | **Request handler threads saturated** → raise `num.io.threads` |
| `LocalTimeMs` | Disk write / page-cache flush slow → disk, or `flush.messages` set |
| `RemoteTimeMs` | **Waiting for follower acks** → replication is the bottleneck, or ISR is degraded |
| `ThrottleTimeMs` | Quota throttling → check client quotas |
| `ResponseQueueTimeMs` / `ResponseSendTimeMs` | Network threads or client-side slow consumption of responses |

```bash
# Read the breakdown rather than theorising
java -jar jmxterm.jar -l localhost:9999 -n <<'EOF'
get -b kafka.network:type=RequestMetrics,name=TotalTimeMs,request=Produce 99thPercentile
get -b kafka.network:type=RequestMetrics,name=RequestQueueTimeMs,request=Produce 99thPercentile
get -b kafka.network:type=RequestMetrics,name=LocalTimeMs,request=Produce 99thPercentile
get -b kafka.network:type=RequestMetrics,name=RemoteTimeMs,request=Produce 99thPercentile
get -b kafka.server:type=KafkaRequestHandlerPool,name=RequestHandlerAvgIdlePercent OneMinuteRate
EOF
```

| Stage dominant | Resolution |
|---|---|
| `RequestQueueTime` | `num.io.threads` up; or reduce request rate with producer batching |
| `LocalTime` | Check disk `await`; remove any `flush.messages`/`flush.ms` override |
| `RemoteTime` with `acks=all` | Fix follower lag, `num.replica.fetchers`, or reconsider `acks` |
| `ThrottleTime` | Quota is intentional — raise it or fix the client |
| None dominant, all elevated | GC pause; check the broker's GC log |

Full tuning methodology, including the batching math, is in
`kafka-performance-tuning.deep-dive.md`.

**Gotcha:** `RemoteTimeMs` is zero for `acks=0` and `acks=1` by definition, because the broker
does not wait for followers. Teams "fix" high produce latency by dropping to `acks=1`, see the
metric go to zero, and conclude they solved a replication problem — they removed the durability
guarantee and the underlying follower lag is still there, now invisible.

---

## Symptom: ISR Flapping

**What it means** — replicas repeatedly leave and rejoin the ISR. Distinct from steady URP: the
replicas *do* catch up, repeatedly, which points at a periodic stall.

```bash
grep -E "Shrinking ISR|Expanding ISR" /var/log/kafka/server.log | tail -10
# [14:02:11] INFO [Partition orders-3 broker=2] Shrinking ISR from 2,4,6 to 2,4.
#   Leader: (highWatermark: 88470310, endOffset: 88470980). Out of sync replicas: (brokerId: 6,
#   endOffset: 88470110, lastCaughtUpTimeMs: 1764253301000).
# [14:02:19] INFO [Partition orders-3 broker=2] Expanding ISR from 2,4 to 2,4,6
# [14:03:44] INFO [Partition orders-3 broker=2] Shrinking ISR from 2,4,6 to 2,4.
```

| Likely cause | Evidence | Resolution |
|---|---|---|
| GC pauses on the follower | Flap period matches GC frequency; pause > `replica.lag.time.max.ms` | Fix heap/GC; brokers want a **small** heap (6–8 GB) |
| Periodic IO stall (fsync, snapshot, backup, AV scan) | Flaps at a fixed interval | Find and reschedule the periodic job |
| Traffic bursts exceeding fetch capacity | Flaps correlate with produce spikes | Raise `num.replica.fetchers`, `replica.fetch.max.bytes` |
| Network microbursts / cross-AZ congestion | Packet loss or retransmits on the follower's NIC | Network-level fix |
| One slow disk in a JBOD array | Only partitions on that dir flap | Replace the disk; move partitions off it |
| `replica.lag.time.max.ms` too tight | No other symptom at all | Raise cautiously |

```bash
# Is it GC? Correlate directly.
grep -E "Pause Full|Pause Young" /var/log/kafka/gc.log | awk '{print $NF}' | sort -rn | head -5
# 4821ms       <- longer than replica.lag.time.max.ms=30000? no. but 4.8s pauses are already bad
```

```properties
# Broker JVM — large heaps cause long pauses; Kafka wants RAM in the PAGE CACHE, not the heap
# KAFKA_HEAP_OPTS="-Xms6g -Xmx6g"
# KAFKA_JVM_PERFORMANCE_OPTS="-XX:+UseG1GC -XX:MaxGCPauseMillis=20 -XX:InitiatingHeapOccupancyPercent=35"
num.replica.fetchers=4
replica.lag.time.max.ms=30000
```

**Gotcha:** ISR flapping is frequently blamed on the *leader* because the leader logs the
shrink message. The broker named in `Out of sync replicas: (brokerId: 6, ...)` is the one with
the problem. Reading the log line's subject instead of its author sends teams investigating a
healthy broker.

---

## Symptom: `UnknownTopicOrPartitionException`

**What it means** — the client asked about a topic/partition the broker does not know or host. A
missing `Describe` ACL looks different: it returns `TopicAuthorizationException`.

```
org.apache.kafka.common.errors.UnknownTopicOrPartitionException:
  This server does not host this topic-partition.
```

| Likely cause | Check | Resolution |
|---|---|---|
| Topic genuinely does not exist | `kafka-topics.sh --list \| grep orders` | Create it, or fix the typo |
| **ACL denies `Describe`** (shows as `TopicAuthorizationException`; the topic is also missing from `--list`) | `kafka-acls.sh --list --topic orders`; authorizer log | Grant `Describe` |
| Auto-create disabled and the app assumed otherwise | `auto.create.topics.enable` | Create explicitly; keep auto-create **off** in production |
| Stale client metadata after a reassignment | Transient, self-heals in `metadata.max.age.ms` | Usually retried automatically |
| Wrong cluster in `bootstrap.servers` | Compare topic lists | Fix the config |
| Topic deleted while clients still subscribed | `grep "Deleting topic" controller.log` | Expected; fix the client |
| **Replication-policy prefix mismatch** (MM2) | Topic is `dc1.orders`, client asks for `orders` | See `mirrormaker-multi-datacenter.deep-dive.md` |

```bash
kafka-topics.sh --bootstrap-server b1:9092 --list | grep -i orders
grep "is Denied Operation = Describe" /var/log/kafka/kafka-authorizer.log | tail -5
# Principal = User:ledger-consumer is Denied Operation = Describe from host = 10.2.7.33
#   on resource = Topic:LITERAL:orders for request = Metadata with resourceRefCount = 1
```

> **Key insight:** without `Describe`, a request for a named topic gets `TOPIC_AUTHORIZATION_FAILED`
> whether or not the topic exists, so existence is not disclosed. A request for all topics silently
> omits unauthorized ones, so `--list` run with the application's credentials can make an existing
> topic look missing. Check the authorizer log before concluding a topic is missing.

**Gotcha:** `auto.create.topics.enable=true` turns a typo into a silently-created topic with
default partitions and RF=1. The producer succeeds, the consumer of the correctly-spelled topic
sees nothing, and you now have an unreplicated topic nobody owns. Disable it in production.

---

## Symptom: Controller Instability

**What it means** — the cluster has no active controller, or more than one broker believes it is
the controller. Metadata operations (topic creation, leader election, reassignment) stall or
behave inconsistently.

```bash
# MUST sum to exactly 1 across all brokers
for b in b1 b2 b3; do
  echo -n "$b: "
  java -jar jmxterm.jar -l $b:9999 -n -v silent <<< \
    'get -b kafka.controller:type=KafkaController,name=ActiveControllerCount Value'
done
# b1: 0
# b2: 1
# b3: 0

# KRaft: inspect the quorum directly
kafka-metadata-quorum.sh --bootstrap-server b1:9092 describe --status
# ClusterId:              MkU3OEVBNTcwNTJENDM2Qk
# LeaderId:               3
# LeaderEpoch:            47
# HighWatermark:          2847193
# CurrentVoters:          [1,2,3]
# CurrentObservers:       [4,5,6]

kafka-metadata-quorum.sh --bootstrap-server b1:9092 describe --replication
# NodeId  LogEndOffset  Lag  LastFetchTimestamp  LastCaughtUpTimestamp  Status
# 3       2847193       0    1764253330000       1764253330000          Leader
# 1       2847193       0    1764253329800       1764253329800          Follower
# 2       2102847       744346  1764252100000   1764252100000           Follower   <- lagging badly
```

| Symptom | Cause | Resolution |
|---|---|---|
| `ActiveControllerCount` sums to 0 | No quorum leader elected | KRaft: quorum lost — see `kraft-consensus-and-metadata.deep-dive.md` |
| Sums to > 1 | Split brain (ZK era) or stale metric scrape | Verify scrape freshness before acting; ZK session issues |
| Leader epoch incrementing rapidly | Controller election thrashing | Check controller node GC, disk, network |
| `ControllerEventManager` queue growing | Controller overloaded | Usually very high partition count + a mass failure event |
| Topic creation hangs | No active controller | Fix the quorum first; nothing else will work |

| JMX metric | Healthy |
|---|---|
| `kafka.controller:type=KafkaController,name=ActiveControllerCount` | Sums to 1 |
| `kafka.controller:type=ControllerEventManager,name=EventQueueSize` | Near 0 |
| `kafka.controller:type=ControllerEventManager,name=EventQueueTimeMs` | Low p99 |
| `kafka.controller:type=KafkaController,name=OfflinePartitionsCount` | 0 |

**Gotcha:** with KRaft, a lagging *voter* is far more dangerous than a lagging broker — a 3-voter
quorum with one voter badly behind has no fault tolerance left, because losing one more voter
loses quorum entirely. `kafka-metadata-quorum.sh describe --replication` is the only place this
is visible, and it is absent from most default dashboards.

---

## Worked Incident 1: "Kafka Is Down" at 02:14

**Page:** `OfflinePartitionsCount = 37`, producer error rate spiking. Six brokers, RF=3,
`min.insync.replicas=2`, rack-aware across three AZs.

### 02:14 — Triage

```bash
kafka-topics.sh --bootstrap-server b1:9092 --describe --unavailable-partitions | head -4
# Topic: clickstream  Partition: 11  Leader: none  Replicas: 4,5,6  Isr: 4
# Topic: clickstream  Partition: 23  Leader: none  Replicas: 5,6,4  Isr: 5
# Topic: sessions     Partition: 2   Leader: none  Replicas: 6,4,5  Isr: 6

kafka-broker-api-versions.sh --bootstrap-server b1:9092 | grep -c "id:"
# 3        <- expected 6. Brokers 4, 5, 6 are ALL gone.
```

**Observation:** every offline partition has its replicas on exactly {4,5,6}, and those are
exactly the missing brokers. Not a Kafka problem — an infrastructure problem.

### 02:16 — Confirm the hypothesis

> **Hypothesis:** brokers 4, 5, 6 share a failure domain.

```bash
kafka-configs.sh --bootstrap-server b1:9092 --describe --entity-type brokers --entity-name 1 \
  | grep rack
# Dynamic configs for broker 1 are:
# (rack is a static config; read from server.properties)
grep broker.rack /etc/kafka/server.properties          # on b1
# broker.rack=eu-central-1a
```

| Broker | Rack | State |
|---|---|---|
| 1, 2, 3 | `eu-central-1a` | **Up** |
| 4, 5, 6 | `eu-central-1b` | **Down** |

**CONFIRMED** — AZ `eu-central-1b` is gone. But RF=3 with rack awareness should have spread
replicas across racks. Why did `clickstream-11` have all three replicas in one AZ?

### 02:19 — The root cause behind the root cause

```bash
grep -i "clickstream" /var/log/kafka/controller.log | grep -i "created" | head -2
# [2026-11-14 09:41:02] Created topic clickstream with 48 partitions, replication factor 3
```

The topic was created on 2026-11-14, during a previous incident when brokers 1–3 were down for
maintenance. The automatic replica assigner placed all replicas on the only brokers available —
all in `eu-central-1b`. Rack awareness applies **at assignment time only**; it does not
retroactively rebalance.

### 02:22 — Decision

| Option | Outcome | Chosen |
|---|---|---|
| Wait for the AZ to recover | Zero data loss, unknown duration | **Yes**, with a 30-min deadline |
| Unclean leader election | Impossible — no replica exists outside the AZ to elect | No |
| Reassign to live brokers | Impossible — no replica has the data | No |

> There was no Kafka-side remediation available. The only lever was the cloud provider. That
> determination took 8 minutes and was the correct outcome of the triage.

### 02:51 — Recovery and the real fix

```bash
kafka-topics.sh --bootstrap-server b1:9092 --describe --unavailable-partitions | wc -l
# 0
kafka-topics.sh --bootstrap-server b1:9092 --describe --under-replicated-partitions | wc -l
# 0
```

```bash
# Post-incident: find EVERY topic with a single-rack replica set
kafka-topics.sh --bootstrap-server b1:9092 --describe \
  | awk '/Replicas:/ {print $2, $4, $8}' > /tmp/placement.txt
# then cross-reference broker -> rack and flag any partition whose replicas span < 2 racks

# Fix via reassignment, throttled — see partition-reassignment deep dive
kafka-reassign-partitions.sh --bootstrap-server b1:9092 \
  --topics-to-move-json-file topics.json --broker-list 1,2,3,4,5,6 --generate
```

| Timeline | Elapsed |
|---|---|
| Page → identified all-replicas-in-one-AZ | 2 min |
| → confirmed AZ outage, no Kafka remedy exists | 8 min |
| → AZ restored, URP cleared | 37 min |
| **RTO** | **37 min, entirely bounded by the cloud provider** |

**Lesson:** rack awareness is enforced only at creation time. Topics created while a rack is down
are permanently mis-placed and silently carry zero AZ fault tolerance. Add a scheduled audit for
replica sets spanning fewer than two racks.

---

## Worked Incident 2: Lag Sawtooth With Healthy Brokers

**Report:** "`ledger-service` lag spikes to 2M then drops to near zero, every ~4 minutes. Kafka
dashboards are all green."

### Step 1 — Verify the cluster really is healthy

```bash
kafka-topics.sh --bootstrap-server b1:9092 --describe --under-replicated-partitions | wc -l
# 0
kafka-topics.sh --bootstrap-server b1:9092 --describe --unavailable-partitions | wc -l
# 0
```

**CONFIRMED: cluster-side is fine.** This is a client-side problem. Per the triage flowchart,
go to the consumer branch.

### Step 2 — Characterise the sawtooth

```bash
kafka-consumer-groups.sh --bootstrap-server b1:9092 --describe --group ledger-service --state
# GROUP          COORDINATOR  ASSIGNMENT-STRATEGY  STATE                #MEMBERS
# ledger-service b2:9092 (2)  range                PreparingRebalance   12
```

`PreparingRebalance`, not `Stable`. Sample again 30 s later:

```bash
# STATE: Stable, then PreparingRebalance, then Stable ... -> it is a rebalance storm,
# and the lag sawtooth is the SYMPTOM, not the problem.
```

> **Hypothesis 1:** consumers are crashing. → RULED OUT: pod restart count is unchanged over 6h.

> **Hypothesis 2:** a member is being evicted on `max.poll.interval.ms`.

### Step 3 — Find the evicted member

```bash
grep "Member .* has left the group" /var/log/kafka/server.log | tail -5
# [14:02:49] Member consumer-ledger-service-7-9f2c1 in group ledger-service has left the group
#   during Stable; removing it from the group
# [14:06:31] Member consumer-ledger-service-7-9f2c1 in group ledger-service has left the group
# [14:10:12] Member consumer-ledger-service-7-9f2c1 in group ledger-service has left the group
```

**Always the same member**, every ~3.7 minutes. On that pod:

```
[14:02:48] WARN  consumer poll interval exceeded: time between subsequent calls to poll()
  was longer than the configured max.poll.interval.ms (300000). offset commit will fail.
[14:02:49] ERROR CommitFailedException: Offset commit cannot be completed since the consumer
  is not part of an active group...
```

**CONFIRMED.** Member 7 processes a batch for > 300 s, is evicted, and its eviction triggers a
`range`-assignor stop-the-world rebalance that pauses all 12 consumers.

### Step 4 — Why only member 7?

```bash
kafka-consumer-groups.sh --bootstrap-server b1:9092 --describe --group ledger-service \
  | awk 'NR>1 {print $2"-"$3, $6}' | sort -k2 -rn | head -4
# orders-7  1884201      <- 60x everything else
# orders-3  31104
# orders-0  29887
```

```bash
# Key skew: dump a sample and count keys
kafka-console-consumer.sh --bootstrap-server b1:9092 --topic orders --partition 7 \
  --offset latest --max-messages 2000 --property print.key=true --timeout-ms 20000 \
  | awk '{print $1}' | sort | uniq -c | sort -rn | head -3
#  1847 merchant-00042      <- 92% of partition 7
#    88 merchant-01193
```

**Root cause chain:**

```
one merchant (00042) generates 92% of partition 7's traffic
       |
member 7 gets a 500-record batch that is nearly all merchant-00042 records
       |
those records hit a slow enrichment path: 500 x ~640 ms = 320 s > max.poll.interval.ms = 300 s
       |
member 7 evicted -> CommitFailedException -> range assignor -> STOP-THE-WORLD rebalance
       |
all 12 consumers pause ~8 s -> lag climbs across every partition -> sawtooth
```

### Step 5 — Fix, in order of leverage

| # | Change | Effect | Risk |
|---|---|---|---|
| 1 | `max.poll.records: 500 → 100` | 100 × 640 ms = 64 s, well under 300 s. **Stops the eviction** | None |
| 2 | `CooperativeStickyAssignor` | A future eviction pauses only the moved partitions | Needs a two-phase rolling upgrade |
| 3 | `group.instance.id` per pod | Restarts stop causing rebalances | Slower genuine-failure detection |
| 4 | Add a salt to the partition key for high-volume merchants | Removes the skew at source | Changes ordering guarantees per merchant |

```properties
max.poll.records=100
partition.assignment.strategy=org.apache.kafka.clients.consumer.CooperativeStickyAssignor
group.instance.id=${POD_NAME}
session.timeout.ms=45000
```

### Step 6 — Verify

```bash
kafka-consumer-groups.sh --bootstrap-server b1:9092 --describe --group ledger-service --state
# GROUP          COORDINATOR  ASSIGNMENT-STRATEGY  STATE   #MEMBERS
# ledger-service b2:9092 (2)  cooperative-sticky   Stable  12

for i in 1 2 3; do
  kafka-consumer-groups.sh --bootstrap-server b1:9092 --describe --group ledger-service \
    | awk 'NR>1 {s+=$6} END {print "total_lag="s}'
  sleep 120
done
# total_lag=4412
# total_lag=3980
# total_lag=4107      <- flat. sawtooth gone.
```

| Metric | Before | After |
|---|---|---|
| Rebalances/hour | ~16 | 0 |
| Peak lag | 2.1M | 4.4k |
| p99 end-to-end latency | 240 s | 1.8 s |
| Effective throughput | ~61% of capacity | ~99% |

> **Key insight:** the alert fired on lag, the cause was a rebalance storm, the trigger was one
> slow consumer, and the root cause was key skew in a producer owned by a different team. Four
> layers. Stopping at "lag is high, add consumers" would have added members to a group that was
> already at its partition-count ceiling and changed nothing.

**Gotcha:** switching to `CooperativeStickyAssignor` requires a **two-phase rolling upgrade** —
first deploy with both assignors listed (`[CooperativeStickyAssignor, RangeAssignor]`), then a
second roll with only the cooperative one. Jumping straight to cooperative-only while old members
still advertise `range` leaves the group unable to agree on a strategy and it will not stabilise.

---

## Quick Reference: Symptom → First Command

| Symptom | First command |
|---|---|
| "Kafka is down" | `kafka-topics.sh --describe --unavailable-partitions` |
| Lag growing | `kafka-consumer-groups.sh --describe --group X` |
| Lag sawtooth | `kafka-consumer-groups.sh --describe --group X --state` |
| Producer timeouts | Producer JMX `buffer-available-bytes`, `request-latency-avg` |
| URP alert | `kafka-topics.sh --describe --under-replicated-partitions` |
| Writes rejected | `UnderMinIsrPartitionCount` + ISR state |
| Broker won't start | `tail -200 /var/log/kafka/server.log` |
| Disk full | `kafka-log-dirs.sh --describe --broker-list N` |
| Topic "missing" | `kafka-acls.sh --list --topic X` **before** `--list` on topics |
| Metadata ops hanging | `kafka-metadata-quorum.sh describe --status` |
| High produce latency | `RequestMetrics` breakdown for `request=Produce` |

---

## Related

- `13-messaging-streaming/deep-dives/kafka-internals-partitions-offsets.deep-dive.md` — ISR,
  `acks`, rebalance protocol fundamentals assumed throughout
- `kafka-performance-tuning.deep-dive.md` — the tuning methodology behind latency triage
- `partition-reassignment-and-rebalancing-ops.deep-dive.md` — throttled reassignment, decommission
- `kraft-consensus-and-metadata.deep-dive.md` — quorum loss and controller recovery
- `kafka-security-hardening.deep-dive.md` — authorization errors that masquerade as missing topics
- `kafka-streams-internals.deep-dive.md` — Streams-specific rebalance and restore behaviour
- `06-kubernetes/deep-dives/kubernetes-troubleshooting.deep-dive.md` — the layered format this
  playbook follows
