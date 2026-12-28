# Interview: Apache Kafka

Tap a question to reveal the answer. Say your answer out loud first.

Source: [`kafka.md`](../23-kafka/kafka.md)

---

## Warm-up

> [!question]- 1. What is Kafka, and what are its main components?
> Kafka is a partitioned, replicated, append-only commit log. Producers append records to topics, consumers read them at their own pace, and reading does not delete anything; retention policy does.
>
> The main components:
>
> - **Broker**: stores partition replicas and serves produce and fetch requests.
> - **Controller**: owns cluster metadata such as leader election, ISR membership, topics and ACLs.
> - **Partition leader**: the replica that takes all writes and, by default, all reads.
> - **Follower**: pulls from the leader, much like a consumer does.
> - **Group coordinator**: the broker that manages a consumer group and its committed offsets.
> - **Transaction coordinator**: the broker that manages transactional producer state.
>
> The difference from a classic queue is that the broker does not track per-message acknowledgements. A consumer group just stores an offset per partition, so many groups can read the same data independently and replay it.
>
> **Follow-up:** *Does the broker push messages to consumers?* No. Consumers and followers pull, which gives natural backpressure.

> [!question]- 2. How does a client find the right broker, and why does `advertised.listeners` matter?
> The client connects to any server in `bootstrap.servers`, asks for metadata, and gets back the leader of each partition and the address of each broker. It then talks to those brokers directly.
>
> The addresses returned come from `advertised.listeners`. If they do not resolve or route from where the client runs, bootstrap succeeds and then every produce or fetch times out. This is very common with Kubernetes, NAT, VPC peering and load balancers.
>
> ```properties
> listeners=INTERNAL://0.0.0.0:9092,EXTERNAL://0.0.0.0:9093
> advertised.listeners=INTERNAL://b1.internal:9092,EXTERNAL://kafka.example.com:9093
> listener.security.protocol.map=INTERNAL:SASL_SSL,EXTERNAL:SASL_SSL
> ```
>
> Use a separate listener per network, and test from the client's network, not from the broker host. A load balancer is fine as a bootstrap entry point, but each broker still needs its own reachable address.
>
> **Follow-up:** *How would you diagnose it?* Run `kafka-broker-api-versions.sh` from the client network and check whether the advertised host and port for each broker are reachable.

> [!question]- 3. Explain topics, partitions, consumer groups and ordering.
> A topic is split into partitions, and each partition is an ordered log with its own offsets. Kafka guarantees order only **within a partition**, never across a topic.
>
> A keyed record goes to `hash(key) % numPartitions` with the default partitioner, so all records for one key stay in order. Records with a null key are spread across partitions in sticky batches.
>
> Inside a consumer group, each partition is assigned to exactly one member. That makes the partition count the ceiling on parallelism: with 12 partitions, a thirteenth consumer sits idle. Different groups are independent and each receives all the data.
>
> Gotcha: a hot key concentrates load on one partition, and adding consumers does not help. You have to change the key, or salt it and accept weaker ordering for that key.
>
> **Follow-up:** *How do you get total ordering?* Use a single partition, which gives up parallelism. Usually the real requirement is ordering per entity, so choose the entity ID as the key. (For queue-style work without ordering, share groups, production-ready in 4.2, let consumers exceed the partition count.)

> [!question]- 4. What are LEO, high watermark and ISR?
> - **LEO** (log end offset): the next offset to be written on a given replica.
> - **ISR** (in-sync replicas): replicas that have caught up with the leader within `replica.lag.time.max.ms`, 30 seconds by default.
> - **High watermark**: the offset up to which all ISR members have the data. It is the commit point, and consumers never read past it.
>
> ```text
> Leader    LEO=9
> Follower  LEO=8   in ISR
> Follower  LEO=6   in ISR
> High watermark = 6  -> consumers see offsets 0..5
> ```
>
> Only ISR members are eligible for a clean leader election, so committed records survive a failover. A follower that falls behind is removed from the ISR, which keeps writes moving but reduces redundancy.
>
> That is why `min.insync.replicas` exists: without it the ISR can shrink to just the leader and `acks=all` would still succeed with one copy.
>
> **Follow-up:** *What is the last stable offset?* The limit for `read_committed` consumers: they stop before the first still-open transaction.

> [!question]- 5. What is the difference between ZooKeeper mode and KRaft?
> In ZooKeeper mode, cluster metadata lives in an external ZooKeeper ensemble and one broker is elected as controller. In KRaft, a quorum of Kafka controllers stores metadata in an internal Raft log, `__cluster_metadata`.
>
> | | ZooKeeper | KRaft |
> |---|---|---|
> | Systems to run | Kafka and ZK | Kafka only |
> | Metadata delivery | Controller pushes RPCs | Brokers pull the log |
> | Controller failover | Reload all state | Standby is already current |
> | Partition scale | Limited by reload time | Much higher |
>
> KRaft is production-ready since 3.3, and Kafka 4.0 removed ZooKeeper entirely. A ZooKeeper cluster cannot jump straight to 4.0: it must first migrate to KRaft on a 3.x bridge release.
>
> Production setups use 3 or 5 dedicated controllers. Combined broker and controller nodes are for development or small clusters, because data-plane load or a GC pause can stall the metadata quorum.
>
> **Follow-up:** *How many failures do 3 and 5 controllers tolerate?* One and two. An even count adds no tolerance.

> [!question]- 6. What does the producer `acks` setting do?
> It decides when the producer considers a write successful.
>
> - `acks=0`: no response expected. Fastest, and loss is invisible.
> - `acks=1`: the leader has written it locally. If the leader dies before followers copy it, the record is lost.
> - `acks=all`: every replica currently in the ISR has it. This is the default since Kafka 3.0.
>
> `acks=all` on its own is not enough, because the ISR can shrink to one. The usual durable combination is:
>
> ```properties
> # topic
> replication.factor=3
> min.insync.replicas=2
> # producer
> acks=all
> enable.idempotence=true
> ```
>
> Note that "written" means in the leader's and followers' page cache, not fsynced to disk. Durability comes from having copies on several machines, ideally in different racks or zones.
>
> Gotcha: `min.insync.replicas` is enforced only for `acks=all`. A producer on `acks=1` gets no benefit from it.
>
> **Follow-up:** *Does `acks=all` wait for all replicas?* No, only for the current ISR.

> [!question]- 7. How does Kafka retention work? Delete versus compact.
> `cleanup.policy` controls it.
>
> - `delete` (default): removes whole old segments once they pass `retention.ms` (7 days by default) or the partition exceeds `retention.bytes`.
> - `compact`: keeps at least the latest value for each key; older values are eventually removed. A record with a null value, a tombstone, deletes the key.
> - `compact,delete`: compacts, and also drops segments older than the retention time.
>
> Delete suits event streams where you want a time window. Compact suits state: changelogs, configuration, CDC, and `__consumer_offsets`.
>
> Two details interviewers like. Consumption has no effect on retention: data stays whether or not anyone has read it. And the active segment is never deleted by compaction and is not compacted, so on a quiet topic data can live longer than you expect until the segment rolls.
>
> **Follow-up:** *Is `retention.bytes` per topic?* No, per partition. Multiply by partitions and replication factor to get the disk footprint.

> [!question]- 8. What is consumer lag, and what does `auto.offset.reset` do?
> Lag is the log end offset minus the group's committed offset, per partition. It tells you how far behind processing is.
>
> ```bash
> kafka-consumer-groups.sh --bootstrap-server k1:9092 --describe --group orders-svc
> ```
>
> `auto.offset.reset` applies only when the group has no valid committed offset: a new group, expired offsets, or an offset outside the log. `latest` (the default) skips to the end, `earliest` reads from the start, and `none` raises an error.
>
> A production trap: committed offsets of an empty group expire after `offsets.retention.minutes`, 7 days by default. A batch job that runs every two weeks then silently starts from `latest` and skips data.
>
> For alerting, the trend or time lag is more useful than a raw count. Ten thousand records is a fraction of a second on a busy topic and hours on a quiet one.
>
> **Follow-up:** *Can lag be non-zero when nothing is wrong?* Yes. On transactional topics, control markers occupy offsets.

## Core

> [!question]- 9. How do replication factor, `min.insync.replicas` and `acks` combine?
> Together they set how many broker losses you survive without losing data or blocking writes. With RF=3:
>
> | `acks` | `min.insync.replicas` | Brokers you can lose and still write | Loss on leader crash |
> |---|---|---|---|
> | `1` | any | 2 | Possible |
> | `all` | 1 | 2 | Possible, ISR may be the leader only |
> | `all` | 2 | 1 | No acknowledged loss with clean election |
> | `all` | 3 | 0 | No, but any restart blocks writes |
>
> The standard choice is RF=3, `min.insync.replicas=2`, `acks=all`, with replicas in three zones. You can lose one broker and keep writing. Lose two and producers get `NotEnoughReplicasException`, which is deliberate: refusing writes is better than keeping a single copy. Consumers can still read committed data from the remaining leader.
>
> Gotcha: broker defaults are `default.replication.factor=1` and `min.insync.replicas=1`, and auto-created topics inherit them. Set both explicitly and disable `auto.create.topics.enable`.
>
> **Follow-up:** *Why not `min.insync.replicas=3`?* A single rolling restart then causes a write outage.

> [!question]- 10. What is unclean leader election?
> It allows a replica that is not in the ISR to become leader. You regain availability, but every record that replica had not copied is permanently lost, including records acknowledged with `acks=all`.
>
> It is disabled by default (`unclean.leader.election.enable=false`). With it off, a partition whose eligible replicas are all down stays offline until one returns.
>
> ```bash
> # last resort, one partition, with the data owner's agreement
> kafka-leader-election.sh --bootstrap-server k1:9092 \
>   --election-type UNCLEAN --topic orders --partition 7
> ```
>
> Symptoms of an unclean election: consumers see offsets go backwards or get `OFFSET_OUT_OF_RANGE`, and new records reuse offsets that previously held different data. Alert on `UncleanLeaderElectionsPerSec`.
>
> Before doing it, check whether the missing broker or disk can be recovered, or whether a mirror cluster has the data. Enabling it cluster-wide "so partitions never go offline" means silent truncation during the next transient failure.
>
> **Follow-up:** *When is it acceptable?* Data where availability matters more than completeness, such as some metrics or logs, set per topic.

> [!question]- 11. How do you choose the number of partitions?
> Start from throughput and required consumer parallelism:
>
> ```text
> partitions >= max(target / per-partition producer rate,
>                   target / per-partition consumer rate)
> ```
>
> For example, 200 MB/s with consumers handling 8 MB/s per partition needs at least 25, so I would pick 32. The consumer side is usually the limit, because of database or API calls. Measure it rather than guess.
>
> Trade-offs of more partitions:
>
> - More consumer parallelism and spread across brokers.
> - More open files, memory maps and metadata.
> - Smaller batches per partition, so worse compression and more requests.
> - More leaders to move when a broker dies, and more replication work.
>
> For keyed topics, over-provision at creation, because adding partitions later breaks key placement. Choose a number that divides nicely by broker and consumer counts, such as 48.
>
> **Follow-up:** *Can you reduce partitions?* No. You create a new topic with fewer partitions and migrate producers and consumers.

> [!question]- 12. What happens when you add partitions to an existing topic?
> Existing data stays where it is, but `hash(key) % numPartitions` changes, so many keys start going to a different partition. Per-key ordering is broken across the change: new records for a key can be consumed before old ones still sitting in the previous partition.
>
> ```bash
> # irreversible
> kafka-topics.sh --bootstrap-server k1:9092 --alter --topic orders --partitions 64
> ```
>
> Other effects: the consumer group rebalances; compacted topics can end up with the latest and stale values of a key in different partitions; stateful processing such as Kafka Streams finds its state in the wrong place; and joins that need co-partitioning stop matching.
>
> For unkeyed, stateless topics it is usually harmless. A consumer with `auto.offset.reset=latest` may miss records written to the new partitions before it discovers them.
>
> The safe migration for keyed topics is a new topic with the target count: either drain the old topic fully before switching, or have a processor copy the data across.
>
> **Follow-up:** *Does it move load off a hot partition?* Not for a single hot key; it still hashes to one partition.

> [!question]- 13. How does the idempotent producer work, and what does it not cover?
> The broker gives the producer a producer ID, and every batch carries a sequence number per partition. If a retry delivers a batch the broker already wrote, it is discarded; out-of-order sequences are rejected. So retries cause neither duplicates nor reordering.
>
> It is on by default since 3.0 and needs `acks=all`, `retries > 0` and `max.in.flight.requests.per.connection <= 5`.
>
> | Idempotence | In-flight | Ordering with retries |
> |---|---|---|
> | off | 1 | Preserved |
> | off | more than 1 | Can reorder |
> | on | up to 5 | Preserved |
>
> Gotcha: if you leave idempotence unset and configure `acks=1`, it is silently disabled. If you set it explicitly with a conflicting value, the producer fails to start.
>
> What it does not cover: a restarted producer gets a new ID; an application that calls `send()` twice produces two records; and it spans no more than a single producer session. Duplicates on the consumer side are also unaffected.
>
> **Follow-up:** *What covers restarts?* A stable `transactional.id` with transactions, or consumer-side deduplication.

> [!question]- 14. Explain producer batching: `linger.ms` and `batch.size`.
> Records are collected per partition in the record accumulator. A batch is sent when it reaches `batch.size` bytes or when `linger.ms` has passed, and sooner if the sender is draining other batches to the same broker.
>
> ```properties
> batch.size=262144
> linger.ms=20
> compression.type=lz4
> ```
>
> Defaults are 16 KB and 0 ms (5 ms in Kafka 4.0). The two work as a pair. At high throughput, raising only `linger.ms` does nothing because 16 KB fills first. At low throughput, raising only `batch.size` does nothing because batches never fill.
>
> Bigger batches mean far fewer requests, much better compression and lower broker CPU. Under load, a few milliseconds of linger often lowers p99 latency, because the broker's request queue stops backing up.
>
> Check `batch-size-avg`, `records-per-request-avg`, `record-queue-time-avg` and `compression-rate-avg` to confirm it works.
>
> **Follow-up:** *What happens when `buffer.memory` is full?* `send()` blocks up to `max.block.ms` and then throws, which can look like the application hanging.

> [!question]- 15. Which compression codec would you use, and where does compression happen?
> The producer compresses each batch, the broker stores it as is, and the consumer decompresses it. That is why the topic setting should stay `compression.type=producer`.
>
> | Codec | Ratio | CPU | When |
> |---|---|---|---|
> | `lz4` | Medium | Very low | General default |
> | `zstd` | High | Medium | Cross-zone or cross-region, storage cost |
> | `snappy` | Low to medium | Low | Legacy setups |
> | `gzip` | High | High | Rarely worth it now |
> | `none` | 1x | None | Already compressed payloads |
>
> Compression pays off several times: less producer traffic, less replication traffic, less disk, and less consumer egress.
>
> If the topic forces a different codec than the producer uses, the broker must recompress every batch, which burns CPU and heap.
>
> Ratio depends more on batch size than on codec, so fix batching first. When benchmarking, use representative payloads through `--payload-file`; synthetic random data gives misleading ratios.
>
> **Follow-up:** *Does the broker ever decompress?* It validates incoming batches, and it must recompress on codec mismatch or convert for old message formats.

> [!question]- 16. How should a producer handle send failures?
> Always check the result of `send()`, through a callback or the returned `Future`. Without that, a record that expires after all retries disappears silently.
>
> ```java
> producer.send(record, (meta, ex) -> {
>     if (ex != null) {
>         log.error("send failed key={}", record.key(), ex);
>         failureCounter.increment();
>     }
> });
> ```
>
> Retries are effectively unlimited by default and bounded by `delivery.timeout.ms` (120 s), which covers batching, all attempts and backoff. It must be at least `linger.ms + request.timeout.ms`. So tune the deadline, not `retries`.
>
> When the deadline passes, the application has to decide: fail the request upstream, write to a local outbox, or route to a dead-letter destination. Also remember that a timeout does not prove the record was not written; the acknowledgement may have been lost.
>
> Call `flush()` or `close()` on shutdown, otherwise buffered records are lost when the process exits.
>
> **Follow-up:** *How do you keep a database write and a Kafka publish consistent?* Use a transactional outbox with CDC, not two independent writes.

> [!question]- 17. What is the difference between `session.timeout.ms` and `max.poll.interval.ms`?
> They detect two different failures.
>
> - `session.timeout.ms` (45 s): heartbeats from a background thread stopped, so the process or its network is dead.
> - `max.poll.interval.ms` (5 min): the application has not called `poll()`, so it is alive but not making progress.
>
> A consumer stuck in a slow database call keeps heartbeating happily. Only the poll interval catches it: the consumer leaves the group, its partitions move, and its next commit fails with `CommitFailedException`.
>
> `heartbeat.interval.ms` (3 s) should be no more than a third of the session timeout.
>
> The sizing rule I use:
>
> ```text
> max.poll.records x worst-case time per record  <  half of max.poll.interval.ms
> ```
>
> To fix an eviction, first lower `max.poll.records`, then speed up processing, and only then raise the interval.
>
> **Follow-up:** *And for very long tasks?* Process on a worker thread, `pause()` the partitions, keep calling `poll()`, and `resume()` when done. A rebalance does not preserve the pause, so pause again in `onPartitionsAssigned`.

> [!question]- 18. Compare the offset commit strategies.
> | Strategy | Result | Risk |
> |---|---|---|
> | Auto-commit | At-least-once if processing is synchronous in the poll loop | Loss if records go to async workers |
> | `commitSync()` after the batch | At-least-once | Blocks; batch replayed on crash |
> | `commitAsync()` plus `commitSync()` on revoke and shutdown | At-least-once, faster | Failed async commits need care |
> | Commit per record | Minimal replay | Very high request rate |
> | Offsets stored in the sink database transaction | Effectively once | Must `seek()` on assignment |
> | `sendOffsetsToTransaction` | Exactly once, Kafka to Kafka | Transaction overhead |
>
> Commit **after** processing for at-least-once; committing before gives at-most-once.
>
> The committed value is the next offset to read, so it is last processed offset plus one.
>
> With parallel workers, you may only commit up to the highest offset below which everything is finished, otherwise a crash skips the gaps.
>
> Do not blindly retry an async commit: an older offset could overwrite a newer one.
>
> **Follow-up:** *Is at-least-once enough?* Usually yes, if the sink is idempotent, for example an upsert on a unique event ID.

> [!question]- 19. Eager versus cooperative rebalancing, static membership and KIP-848.
> With **eager** assignors (Range, RoundRobin, Sticky), every member gives up all partitions, then receives a new assignment, so the whole group stops. **Cooperative** (`CooperativeStickyAssignor`) revokes only the partitions that have to move; the rest keep processing.
>
> **Static membership** (`group.instance.id`, stable per instance such as a StatefulSet pod name) lets a restarted member reclaim its partitions without a rebalance, if it returns within `session.timeout.ms`. The cost is that a truly dead member's partitions wait for that timeout.
>
> **KIP-848** (`group.protocol=consumer`, GA in 4.0) moves assignment to the broker coordinator and reconciles members incrementally, with no group-wide synchronisation barrier. Clients have to opt in.
>
> ```properties
> partition.assignment.strategy=org.apache.kafka.clients.consumer.CooperativeStickyAssignor
> group.instance.id=orders-consumer-2
> session.timeout.ms=60000
> ```
>
> Migration gotcha: an existing eager-only group needs two rolling restarts: first list both assignors, then remove the eager one. The 3.x default already lists Range and CooperativeSticky, so one roll removing Range is enough there.
>
> **Follow-up:** *What triggers a rebalance?* Members joining or leaving, timeouts, and subscription or partition count changes.

> [!question]- 20. How do you configure at-most-once, at-least-once and exactly-once in Kafka?
> | Guarantee | Producer | Consumer |
> |---|---|---|
> | At-most-once | `acks=0` or no retries | Commit before processing |
> | At-least-once | `acks=all`, idempotence, `min.insync.replicas=2` on the topic | Commit after processing, auto-commit off |
> | Exactly-once, Kafka to Kafka | Transactions with a `transactional.id` | `read_committed`, offsets sent in the transaction |
> | Effectively-once, Kafka to external | At-least-once | Idempotent sink, or offsets stored with the output |
>
> The important boundary: Kafka transactions are atomic only inside Kafka. An HTTP call, an email or a database write is not rolled back when a transaction aborts. There you need idempotency: a unique key, an upsert, or a processed-events table updated in the same database transaction.
>
> In practice most systems run at-least-once with idempotent consumers, because it is simple and works across any sink.
>
> **Follow-up:** *Does the idempotent producer give exactly-once?* No. It only removes duplicates from its own retries within one session.

> [!question]- 21. How do Kafka transactions work?
> A producer with a `transactional.id` registers with a transaction coordinator. It writes to several partitions, adds consumer offsets, and then commits or aborts. The coordinator records state in `__transaction_state` and writes commit or abort markers into every involved partition.
>
> ```java
> producer.initTransactions();
> producer.beginTransaction();
> producer.send(output);
> producer.sendOffsetsToTransaction(offsets, consumer.groupMetadata());
> producer.commitTransaction();
> ```
>
> `initTransactions()` bumps the producer epoch, which fences a zombie instance with the same ID; it gets `ProducerFencedException` and must close. On other abortable errors call `abortTransaction()` and rewind the consumer to the last committed offsets.
>
> Consumers need `isolation.level=read_committed`. The default, `read_uncommitted`, returns aborted records too.
>
> Gotcha: `read_committed` consumers stop at the first open transaction, so a hung producer stalls them until `transaction.timeout.ms` (60 s by default) aborts it.
>
> **Follow-up:** *Why are offsets not contiguous?* Markers occupy offsets.

> [!question]- 22. Why can data stay on disk much longer than `retention.ms`?
> Retention works on whole segments. A segment is deleted only when it is closed and its newest record is older than `retention.ms`. The active segment is not deleted until it rolls.
>
> Segments roll at `segment.bytes` (1 GiB) or `segment.ms` (7 days). So a quiet topic with one day of retention can hold about a week or more of data. Fix it by lowering `segment.ms` or `segment.bytes` on that topic.
>
> ```bash
> kafka-configs.sh --bootstrap-server k1:9092 --entity-type topics --entity-name audit \
>   --alter --add-config retention.ms=86400000,segment.ms=3600000
> ```
>
> Other causes: record timestamps set in the future by a producer keep a segment alive; `retention.bytes` is per partition, so 100 GiB with 64 partitions and RF=3 allows about 19 TiB; and on compacted topics retention does not apply at all.
>
> Do not go to extremes: tiny segments mean many files and memory maps.
>
> **Follow-up:** *How quickly does a lower retention free space?* At the next retention check, every 5 minutes by default, plus the file deletion delay.

> [!question]- 23. Why is Kafka fast?
> It does very little per message on the broker.
>
> - **Sequential append** to segment files, which disks handle well.
> - **OS page cache** instead of a heap cache, so no double caching and no GC cost, and the cache stays warm across a process restart.
> - **Zero-copy** reads with `sendfile()`: data goes from page cache to the network without entering the JVM.
> - **Batching** from end to end, with compressed batches stored and served unchanged.
> - **Horizontal scaling** by partitioning.
>
> Writes are not fsynced per message; durability comes from replication.
>
> Things that break these advantages: TLS on the fetch path (data must be encrypted in user space, so zero-copy is lost), message down-conversion for old clients, broker-side recompression, and consumers reading old data that misses the cache and evicts hot pages.
>
> So a broker usually gets a modest heap, around 6 to 8 GiB, and the rest of RAM is left to the page cache.
>
> **Follow-up:** *Would a bigger heap help?* Usually not. It takes memory away from the cache and can lengthen GC pauses.

> [!question]- 24. What would you monitor and alert on in a Kafka cluster?
> Page on user impact:
>
> - `OfflinePartitionsCount > 0`: partitions unavailable.
> - `UnderMinIsrPartitionCount > 0`: `acks=all` writes are failing.
> - `ActiveControllerCount` summed across controllers not equal to 1.
> - `UncleanLeaderElectionsPerSec > 0`: data loss.
> - Low free disk, producer error rate, consumer time lag growing.
>
> Warn on leading indicators:
>
> - `UnderReplicatedPartitions` for more than a few minutes, ignoring planned restarts.
> - `IsrShrinksPerSec` staying above zero.
> - `RequestHandlerAvgIdlePercent` and `NetworkProcessorAvgIdlePercent` below 0.3.
> - Produce and fetch p99 from `RequestMetrics`.
> - Rebalance rate and Connect task status.
>
> Include client metrics. A healthy broker dashboard does not show a consumer in a rebalance loop or a producer with an exhausted buffer.
>
> Gotcha: a stopped consumer group may stop reporting its own lag metrics, so measure lag externally as well.
>
> **Follow-up:** *Which two commands do you run first in an incident?* `kafka-topics.sh --describe` with `--under-replicated-partitions` and with `--unavailable-partitions`.

> [!question]- 25. How do you secure a Kafka cluster?
> Four independent layers: encryption in transit, authentication, authorisation, and quotas.
>
> | `security.protocol` | Encrypted | Authentication |
> |---|---|---|
> | `PLAINTEXT` | No | None |
> | `SSL` | Yes | mTLS only if `ssl.client.auth=required` |
> | `SASL_PLAINTEXT` | No | SASL |
> | `SASL_SSL` | Yes | SASL, the usual production choice |
>
> ```properties
> authorizer.class.name=org.apache.kafka.metadata.authorizer.StandardAuthorizer
> allow.everyone.if.no.acl.found=false
> super.users=User:admin;User:broker
> ```
>
> Secure the inter-broker and controller listeners too. Kafka has no native encryption at rest, so use volume encryption; if brokers themselves must not see payloads, encrypt values in the application, never keys, because keys drive partitioning and compaction.
>
> Common mistake: enabling TLS and assuming the cluster is secured. Without client authentication every connection is `User:ANONYMOUS`. Also monitor certificate expiry, since broker certificates often expire together.
>
> **Follow-up:** *Cost of TLS?* Noticeable CPU and lower fetch throughput, mainly because zero-copy is lost.

> [!question]- 26. How do Kafka ACLs work, and what does a producer or consumer need?
> An ACL says that a principal, from a host, is allowed or denied an operation on a resource, matched literally or by prefix. A matching `Deny` always beats `Allow`.
>
> - Producer: `Write` on the topic (`Describe` is implied).
> - Consumer: `Read` on the topic **and** `Read` on the group.
> - Transactional producer: also `Write` on the `TransactionalId`.
> - Kafka Streams: also rights to create and use internal topics prefixed with `application.id`.
>
> ```bash
> kafka-acls.sh --bootstrap-server k1:9094 --command-config admin.properties \
>   --add --allow-principal User:billing --consumer --topic orders --group billing-svc
>
> kafka-acls.sh --bootstrap-server k1:9094 --command-config admin.properties \
>   --add --allow-principal User:team-pay --operation Write \
>   --topic pay. --resource-pattern-type prefixed
> ```
>
> Forgetting the group grant is the most frequent error and appears as `GroupAuthorizationException`.
>
> Trap: with `allow.everyone.if.no.acl.found=true`, a resource with no ACLs is open to all, and adding the first ACL suddenly locks out everyone not listed.
>
> **Follow-up:** *What are `super.users`?* Principals that bypass authorisation; keep the list minimal.

> [!question]- 27. What is Kafka Connect, and how do you handle errors in it?
> Connect is a framework for moving data between Kafka and external systems using connector plugins. In distributed mode, workers form a group, spread tasks between them, and keep configs, offsets and status in three compacted topics. Converters handle serialisation; simple transforms can modify records.
>
> ```json
> "errors.tolerance": "all",
> "errors.deadletterqueue.topic.name": "dlq.orders-sink",
> "errors.deadletterqueue.context.headers.enable": "true"
> ```
>
> The dead-letter queue works for **sink** connectors and mainly covers conversion and transform failures; errors while writing to the target depend on the connector. `errors.tolerance=all` without a DLQ silently drops bad records, and a DLQ nobody monitors is not much better.
>
> Watch task status, not only connector status, since a connector can be `RUNNING` with a `FAILED` task:
>
> ```bash
> curl -s http://connect:8083/connectors/orders-sink/status
> curl -s -X POST 'http://connect:8083/connectors/orders-sink/restart?includeTasks=true&onlyFailed=true'
> ```
>
> Also monitor lag of the `connect-<name>` group.
>
> **Follow-up:** *What limits sink parallelism?* `tasks.max` and the number of input partitions.

> [!question]- 28. How do you manage schemas and compatibility?
> Brokers treat payloads as bytes. Contracts are enforced by serializers and an external schema registry: the producer writes a schema ID with each message, and consumers fetch and cache the schema.
>
> | Mode | Meaning | Upgrade first |
> |---|---|---|
> | `BACKWARD` | New schema reads old data | Consumers |
> | `FORWARD` | Old schema reads new data | Producers |
> | `FULL` | Both | Either |
> | `*_TRANSITIVE` | Checked against all versions, not only the last | As above |
>
> With Avro, adding a field with a default or removing a field with a default is the safe kind of change. With Protobuf, never reuse field numbers.
>
> In production set `auto.register.schemas=false` and run compatibility checks in CI, so an application cannot publish a new schema by accident. Run the registry highly available and protect its `_schemas` topic.
>
> Gotcha: hard-deleting a schema that retained records still reference makes them unreadable during replay. On compacted topics consider transitive modes, since very old records survive.
>
> **Follow-up:** *Change is incompatible anyway?* Publish to a new versioned topic and migrate.

## Deep

> [!question]- 29. How is metadata stored and propagated in KRaft?
> All metadata is a sequence of records in `__cluster_metadata`, a single-partition log replicated with Raft. Records describe topics, partition changes, broker registrations, configs, ACLs and so on.
>
> The active controller is the Raft leader and the only writer. Other voters replay the log as hot standbys. Brokers are observers: they fetch the log and apply it, without voting.
>
> Instead of letting the log grow forever, nodes write snapshots of the materialised state and truncate older segments. A new or lagging node loads a snapshot and replays the tail.
>
> ```bash
> kafka-metadata-quorum.sh --bootstrap-server k1:9092 describe --status
> kafka-metadata-quorum.sh --bootstrap-server k1:9092 describe --replication
> kafka-dump-log.sh --cluster-metadata-decoder --files <metadata-log-segment>
> ```
>
> Brokers register and start **fenced**; they are unfenced only after catching up on metadata, so a cold broker does not receive leadership.
>
> Put `metadata.log.dir` on a reliable volume, and keep the quorum within one region across zones.
>
> **Follow-up:** *What is in `meta.properties`?* Cluster ID and node ID; a mismatched cluster ID stops the node from starting.

> [!question]- 30. Why is controller failover so much faster in KRaft?
> Because the new controller does not have to load anything.
>
> In ZooKeeper mode the steps were: detect the lost ZK session, elect a controller, read the state of every topic and partition from ZooKeeper, rebuild the cache, then push that state to brokers. The loading and pushing grow with partition count, so large clusters could take a minute or more.
>
> In KRaft, standby controllers have been applying the same log all along. After a Raft election, which takes a few seconds or less depending on timeouts, the new leader is ready. Brokers continue fetching the log and receive only the changes.
>
> This also makes broker restarts cheaper, since a broker resumes from its last metadata offset, and raises the practical partition ceiling.
>
> Two caveats. Partition count per broker is still limited by file handles, memory maps, page cache and replication. And fast metadata failover is not the same as client recovery: clients refresh metadata when a request fails.
>
> **Follow-up:** *Which timeout drives detection?* `controller.quorum.fetch.timeout.ms`, 2 s by default. Too low on a slow network causes election churn.

> [!question]- 31. What happens if the controller quorum loses its majority?
> Metadata freezes. Brokers keep serving produce and fetch for leaders that exist, based on their last metadata, but nothing can change.
>
> - No leader elections: if a broker dies now, its partitions stay unavailable.
> - No ISR changes: if a follower of a live leader fails, the leader cannot get the ISR shrunk, so `acks=all` writes on that partition stall.
> - No topic, config or ACL changes, no reassignment.
> - Restarted brokers cannot rejoin.
>
> So it is not an immediate outage, but the cluster cannot heal itself. Treat it as top severity.
>
> Detect it with `describe --status` (no leader, or the command times out) and `ActiveControllerCount`. Ask controllers directly with `--bootstrap-controller` if brokers cannot answer.
>
> Recovery: bring the failed voters back with their metadata directories intact. That is the clean path. Forced re-formation of a quorum is a last resort that can lose committed metadata, so follow the procedure for your exact version and back up the metadata directories first. Never format with a new cluster ID.
>
> **Follow-up:** *Why not four controllers?* Majority is three, so it still tolerates only one failure.

> [!question]- 32. How does a ZooKeeper to KRaft migration work?
> It runs on a 3.x release that supports both (3.9 is the last), using dedicated controllers.
>
> 1. Deploy a KRaft controller quorum with `zookeeper.metadata.migration.enable=true` and the ZK connection.
> 2. Roll brokers with the migration flag and the quorum settings, still in ZK mode.
> 3. The controller copies metadata from ZK and enters dual-write: KRaft is in charge and also writes back to ZK.
> 4. Roll brokers into KRaft mode (`process.roles=broker`), removing ZK settings.
> 5. Finalise: remove the migration flag from controllers.
> 6. Decommission ZooKeeper.
>
> Rollback is possible until finalisation, with care and in reverse order. After step 5 there is no way back.
>
> Preconditions: controllers must not be combined nodes, all brokers need a supported inter-broker protocol version, and every broker must be migration-enabled or the copy never starts. Check feature gaps for your version, and tooling that reads or writes ZooKeeper directly has to be replaced.
>
> **Follow-up:** *What do you verify before finalising?* Migration state reports complete, no under-replicated partitions, clients and tooling behave, and a soak period has passed.

> [!question]- 33. What is a leader epoch, and why is it needed?
> A leader epoch is a counter that increases every time a partition gets a new leader. Each batch is stamped with it, and replicas keep a small history of epoch to starting offset.
>
> When a follower restarts or sees a new leader, it asks the leader where its last epoch ended, and truncates its log to that point before fetching again.
>
> The older approach truncated to the follower's own high watermark. Since the follower's high watermark lags behind the leader's, a badly timed pair of failures could truncate committed data or leave two replicas with different records at the same offset. Epochs close that gap.
>
> Epochs also provide fencing: requests carrying a stale epoch are rejected, so an old leader that was partitioned away cannot keep acting as leader. It returns `NOT_LEADER_OR_FOLLOWER` or a fencing error, and clients refresh metadata.
>
> Consumers use epochs as well, to detect truncation after an unclean election instead of silently reading different data at the same offset.
>
> **Follow-up:** *Can acknowledged data still be lost?* Yes: unclean election, `acks=1`, or all replicas losing unflushed page cache at once.

> [!question]- 34. How does log compaction work internally?
> The log has a clean part that has been compacted and a dirty part that has not. The active segment is never compacted.
>
> A cleaner thread picks the partition with the highest dirty ratio above `min.cleanable.dirty.ratio` (0.5), or one that exceeds `max.compaction.lag.ms`, and makes two passes:
>
> 1. Scan the dirty section and build a map from key hash to latest offset.
> 2. Recopy segments from the start of the log, dropping records superseded by a later offset, then swap the new files in.
>
> Offsets are preserved, so compacted logs have gaps.
>
> Operational points:
>
> - The map lives in `log.cleaner.dedupe.buffer.size` (128 MB shared by cleaner threads, about 24 bytes per key). Too small means partial progress per run.
> - Cleaning needs temporary disk space.
> - If a cleaner thread dies, the broker keeps running and disks fill. Watch `max-dirty-percent` and `time-since-last-run-ms`.
> - Records need keys; a compacted topic rejects keyless records.
>
> **Follow-up:** *Is there only one value per key at any time?* No. Compaction only guarantees the latest one is retained; consumers must still handle duplicates.

> [!question]- 35. How do tombstones work, and what is `delete.retention.ms` for?
> A tombstone is a record with a key and a null value. Compaction first removes the older values and keeps the tombstone. Later, after `delete.retention.ms` (24 h), a subsequent run removes the tombstone itself.
>
> The delay exists for consumers. If the tombstone vanished immediately, a consumer that was behind would never learn about the delete and would keep the old value in its local state forever. So set `delete.retention.ms` longer than the longest expected consumer downtime or full rebuild.
>
> The clock does not start when the tombstone is produced but when the cleaner first processes it. On a quiet topic that may be much later.
>
> For a deletion deadline, such as a privacy requirement, you also need `max.compaction.lag.ms` and a small enough `segment.ms`, so cleaning actually happens. Copies in downstream systems and backups need their own handling.
>
> **Follow-up:** *What does `compact,delete` change?* Segments older than `retention.ms` are dropped even if they hold the only value of a key, so never use it for a source-of-truth topic.

> [!question]- 36. What is tiered storage?
> Tiered storage (KIP-405, production-ready in 3.9) keeps recent segments on broker disks and copies closed segments to remote storage such as an object store. Consumers read recent data locally, and old offsets are fetched through the broker from the remote tier.
>
> ```properties
> # broker
> remote.log.storage.system.enable=true
> remote.log.storage.manager.class.name=<plugin class>
> # topic
> remote.storage.enable=true
> local.retention.ms=86400000
> retention.ms=2592000000
> ```
>
> Benefits: local disk is sized for the short window times RF, long retention no longer forces more brokers, and replacing a broker or reassigning partitions moves much less data.
>
> Limits: Apache Kafka provides the framework but you must supply the storage plugin; compacted topics are not supported; reading old data has higher latency and depends on the remote store; and you now monitor copy lag and remote errors. If uploads fail, local segments cannot be deleted and disks fill.
>
> **Follow-up:** *Is it a backup?* No. Deletions and retention apply to the remote data too.

> [!question]- 37. Produce p99 latency is high. How do you break it down on the broker?
> Use the `RequestMetrics` breakdown for `request=Produce`:
>
> | Component | High value points to |
> |---|---|
> | `RequestQueueTimeMs` | I/O threads saturated |
> | `LocalTimeMs` | Slow disk or writeback stalls |
> | `RemoteTimeMs` | Waiting for followers with `acks=all` |
> | `ThrottleTimeMs` | Client quota |
> | `ResponseQueueTimeMs` | Network threads busy |
> | `ResponseSendTimeMs` | Slow network or client |
>
> The fix follows the dominant part. Queue time: add `num.io.threads` or, better, reduce request count with batching. Local time: check disk `await`, dirty-page settings and forced flush configs. Remote time: find the slow follower, consider `num.replica.fetchers`, check the network.
>
> Adding I/O threads when the disk is the problem makes things worse.
>
> Gotcha: switching to `acks=1` makes `RemoteTimeMs` disappear, but the follower lag is still there, and you have given up durability.
>
> **Follow-up:** *Broker numbers are fine but the client sees latency?* Look at client batching and `record-queue-time-avg`, GC pauses in the client, and the network path.

> [!question]- 38. How does partition reassignment work, and why throttle it?
> Reassignment first adds the new replicas, so the replica set is temporarily the union of old and new. They copy the whole retained log from the leader, join the ISR, and only then are the old replicas removed. It is asynchronous and can take hours.
>
> ```bash
> kafka-reassign-partitions.sh --bootstrap-server k1:9092 \
>   --reassignment-json-file plan.json --execute --throttle 50000000
> kafka-reassign-partitions.sh --bootstrap-server k1:9092 \
>   --reassignment-json-file plan.json --verify
> ```
>
> Unthrottled, the copy competes with live traffic and normal replication, and can cause ISR shrinkage and rejected writes. The throttle is per broker, so aggregate traffic is higher. Too low a throttle means the new replica never catches up with incoming writes.
>
> `--verify` also removes the throttle; if you skip it, the limit stays and slows later recovery.
>
> Also: save the current assignment as rollback, review the `--generate` output because it can move far more than necessary, batch the work, and check the temporary extra disk use.
>
> **Follow-up:** *How do you stop it?* `--cancel`, which reverts to the previous replica set.

> [!question]- 39. What does rack awareness give you, and what is follower fetching?
> With `broker.rack` set to the availability zone, Kafka spreads replicas of each partition across zones when they are assigned. With three zones and RF=3, losing one zone costs at most one replica per partition.
>
> It applies at assignment time. Setting it on an existing cluster does not move existing replicas, and a hand-written reassignment plan is not checked for you. So audit placement periodically.
>
> Follower fetching lets consumers read from a replica in their own zone, which reduces cross-zone transfer cost:
>
> ```properties
> # broker
> broker.rack=az-a
> replica.selector.class=org.apache.kafka.common.replica.RackAwareReplicaSelector
> # consumer
> client.rack=az-a
> ```
>
> The follower only serves up to the high watermark it knows, so there is a small extra latency. Producers still write to the leader, and replication traffic still crosses zones.
>
> **Follow-up:** *Can one Kafka cluster stretch across regions?* Only with low, stable latency and careful quorum placement. For distant regions, use separate clusters with asynchronous mirroring.

> [!question]- 40. How does Kafka Streams parallelise work?
> A topology is split into sub-topologies, and each gets one task per input partition. Tasks are spread across stream threads in all instances that share `application.id`, which is also the consumer group ID.
>
> With 12 partitions and one sub-topology there are 12 tasks. Three instances with two threads each give six threads, two tasks per thread. Threads beyond the task count sit idle. Tasks on the same thread are processed in one loop, so one slow or hot task delays its neighbours.
>
> A key-changing operation such as `selectKey` or `groupBy` followed by an aggregation or join creates an internal **repartition topic**. That is another round trip through the brokers and often the largest hidden cost. Use `groupByKey()` when the key is already right.
>
> ```java
> System.out.println(builder.build().describe());
> ```
>
> Review that output before deploying: internal topic and store names are effectively part of your upgrade contract, so name operators explicitly.
>
> **Follow-up:** *What if you change `application.id`?* It becomes a new application with empty state, leaving the old internal topics behind.

> [!question]- 41. How is state managed and recovered in Kafka Streams?
> Stateful operators keep a local store, usually RocksDB under `state.dir`, and write every change to a compacted **changelog topic**. The changelog is the source of truth; the local store can be rebuilt from it.
>
> On failover without local state, the new owner replays the changelog before processing that task, which can take minutes for large stores. To shorten it:
>
> - `num.standby.replicas=1` keeps a warm copy on another instance.
> - Keep `state.dir` on persistent storage, not the default under `/tmp`.
> - Use static membership to avoid moving tasks on restarts.
>
> RocksDB memory is off-heap and grows with stores and tasks, so containers get OOM-killed even with a sensible `-Xmx`. Bound it with a `RocksDBConfigSetter` that shares a block cache and write buffer manager.
>
> Standbys cost extra disk and changelog fetch traffic.
>
> Gotcha: closing a Streams instance does not by default leave the consumer group, so tasks may wait for the session timeout before moving.
>
> **Follow-up:** *What is the record cache for?* It deduplicates updates per key before emitting, so you see fewer intermediate results.

> [!question]- 42. Explain KStream, KTable, GlobalKTable, co-partitioning and windows.
> - **KStream**: every record is an independent event.
> - **KTable**: latest value per key; null deletes. Partitioned across tasks.
> - **GlobalKTable**: a full copy on every instance, good only for small reference data.
>
> Stream-stream, stream-table and table-table joins on the primary key need **co-partitioned** inputs: same partition count and same partitioning of the key. Different counts fail at startup; different partitioners produce silently missing matches. GlobalKTable joins and foreign-key table joins do not have that requirement.
>
> A stream-table join is triggered only by stream records and looks up the table as it currently is (versioned stores can do timestamp-based lookups), so replays may give different results.
>
> Windows: **tumbling** (fixed, no overlap), **hopping** (overlapping, multiplies writes), **sliding** (based on time difference between records), **session** (gap of inactivity). Stream-stream joins require a window.
>
> Records arriving after window end plus **grace** are dropped. Watch `dropped-records-total`, because nothing fails.
>
> **Follow-up:** *Which time is used?* Event time from the record timestamp, unless the topic or extractor says otherwise.

> [!question]- 43. What does `exactly_once_v2` do in Kafka Streams?
> It puts the whole cycle into one Kafka transaction: changelog updates, output records and input offsets. Either all are committed or none, so a crash does not double-count.
>
> ```properties
> processing.guarantee=exactly_once_v2
> # default commit interval becomes 100 ms
> commit.interval.ms=100
> ```
>
> v2 uses one producer per stream thread instead of one per task, which scales much better than the first version. It needs brokers 2.5 or later and a healthy `__transaction_state` topic (RF=3, min ISR 2). Downstream consumers must use `read_committed`.
>
> Costs: frequent commits add marker writes and coordinator load, and downstream sees results only after commit. Raising `commit.interval.ms` trades latency for throughput.
>
> After an unclean failure under EOS, a task may have to wipe and restore its local state, so standbys matter even more.
>
> Limit: external side effects, such as calling an API from a processor, are not covered.
>
> **Follow-up:** *Is it on by default?* No, the default is `at_least_once`.

> [!question]- 44. How does MirrorMaker 2 work, and why do offsets need translation?
> MM2 is built on Kafka Connect and has three connectors: **Source** copies data, topic configs and topic ACLs; **Checkpoint** translates consumer group offsets; **Heartbeat** emits records for liveness and lag.
>
> Replication is asynchronous, and target offsets differ from source offsets: the target log may start later, and retention, compaction, transaction markers and retries all shift positions. The difference is not a constant.
>
> MM2 records offset pairs in an offset-syncs topic, and the checkpoint connector uses them to write translated group offsets to `<source>.checkpoints.internal`. Translation is conservative: consumers resume at or before the true position, so you get duplicates rather than gaps.
>
> ```properties
> emit.checkpoints.enabled=true
> sync.group.offsets.enabled=true
> offset-syncs.topic.location=target
> ```
>
> `sync.group.offsets.enabled` is false by default, so nothing is applied to the target's `__consumer_offsets` unless you enable it. It only updates groups that are inactive on the target. Keep offset syncs on the target so they survive losing the source.
>
> **Follow-up:** *Where do you run MM2?* Preferably near the target: consume remotely, produce locally.

> [!question]- 45. Compare active-passive and active-active, and the replication policies.
> | | Active-passive | Active-active |
> |---|---|---|
> | Writes | One cluster | Both |
> | Conflicts | None | Your responsibility |
> | Failover | Repoint clients and offsets | Producers switch region; consumer state is harder |
> | RPO | Replication lag | Replication lag |
>
> `DefaultReplicationPolicy` renames topics with the source alias (`dc1.orders`). That prefix prevents replication loops and makes active-active possible. Consumers need to subscribe to both, for example `(dc1\.)?orders`.
>
> `IdentityReplicationPolicy` keeps names, which simplifies failover, but is only safe for one-way replication.
>
> Active-active gives no global ordering. Route each key to one home region, or design records to merge safely.
>
> A **stretched cluster** across three zones gives synchronous replication and RPO 0 for a zone failure, but it does not protect against region loss, operator error or a corrupting producer.
>
> Alert on MM2 end-to-end latency continuously; during a WAN problem the backlog is your real RPO.
>
> **Follow-up:** *Why is failback hard?* Each side may hold records the other lacks, so you must reconcile, not just reverse the flow.

> [!question]- 46. Compare SASL mechanisms and explain mTLS principals.
> | Mechanism | Credentials | Notes |
> |---|---|---|
> | `PLAIN` | Username and password | Sent as is, TLS mandatory; default file-based store needs restarts |
> | `SCRAM-SHA-256/512` | Salted hashes in cluster metadata | Users added live; good without an identity provider |
> | `GSSAPI` | Kerberos | Fits an AD estate; KDC and clock dependencies |
> | `OAUTHBEARER` | OIDC tokens | Short-lived, central identity; depends on the provider |
>
> ```bash
> kafka-configs.sh --bootstrap-server k1:9094 --command-config admin.properties \
>   --alter --entity-type users --entity-name orders-svc \
>   --add-config 'SCRAM-SHA-512=[password=<secret>]'
> ```
>
> In KRaft, the first inter-broker SCRAM user is seeded with `kafka-storage.sh format --add-scram`.
>
> With mTLS the principal is the full certificate subject DN by default. Map it to something stable, otherwise a reissued certificate with a changed field breaks ACLs:
>
> ```properties
> ssl.principal.mapping.rules=RULE:^CN=([^,]+).*$/$1/,DEFAULT
> ```
>
> Rules are evaluated in order. Certificates need SANs for hostname verification; do not disable `ssl.endpoint.identification.algorithm`.
>
> **Follow-up:** *How to confirm the derived principal?* Check the authorizer log.

> [!question]- 47. How do quotas work?
> Quotas limit how much a user or client ID may use, to contain noisy neighbours.
>
> | Quota | Limits |
> |---|---|
> | `producer_byte_rate` | Produce bytes per second |
> | `consumer_byte_rate` | Fetch bytes per second |
> | `request_percentage` | Time on network and I/O threads |
> | `controller_mutation_rate` | Topic and partition create or delete rate |
>
> ```bash
> kafka-configs.sh --bootstrap-server k1:9092 --alter \
>   --entity-type users --entity-name batch-loader \
>   --add-config 'producer_byte_rate=20971520,request_percentage=200'
> ```
>
> Byte quotas are **per broker**, so a 20 MB/s quota on six brokers allows up to 120 MB/s if load is spread. `request_percentage=100` means one thread's worth of time, not the whole broker.
>
> Enforcement is by delaying the client, not by errors. So a throttled application just looks slow; check `produce-throttle-time-avg` and `fetch-throttle-time-avg`.
>
> Request quotas matter because a client spamming tiny requests can overload a broker while using little bandwidth.
>
> **Follow-up:** *Set a default?* Yes, with `--entity-default`, so unknown clients are bounded.

## Scenario

> [!question]- 48. Consumer lag keeps growing. Walk me through it.
> First check whether it is the cluster or the application: under-replicated and unavailable partitions. Then look at the group:
>
> ```bash
> kafka-consumer-groups.sh --bootstrap-server k1:9092 --describe --group ledger
> kafka-consumer-groups.sh --bootstrap-server k1:9092 --describe --group ledger --state
> ```
>
> Read the pattern:
>
> - **Lag on all partitions**: not enough capacity or a slow dependency. Check processing time, CPU, downstream latency, and whether produce rate jumped.
> - **Lag on one partition**: hot key, a slow broker, or one stuck instance. Sample keys and check which member owns it.
> - **No consumer ID**: members are gone or the group is rebalancing.
> - **Offset frozen**: poison record, deadlock, or an open transaction.
>
> Sample twice to see whether lag is growing or draining.
>
> Fixes: add consumers only up to the partition count; speed up or batch downstream writes; process in parallel per key; change the partition key for skew; dead-letter poison records. Add partitions only after considering key ordering.
>
> Also check retention: if lag in time approaches `retention.ms`, data is about to be lost, so extend retention first.
>
> Prevention: alert on time lag and its trend.

> [!question]- 49. A consumer group rebalances every few minutes and reprocesses the same records. What is wrong?
> The classic cause is a member exceeding `max.poll.interval.ms`: it is removed, its partitions move, its commit fails with `CommitFailedException`, and the new owner reprocesses the batch.
>
> Check, in order:
>
> 1. `--describe --state` shows whether the group is stable and which assignor it uses.
> 2. Consumer and coordinator logs: which member leaves and why.
> 3. Is it always the same member? Then look at its partition: skew or a slow record.
> 4. Pod restarts, OOM kills, liveness probes, long GC pauses.
>
> Example: 500 records times 700 ms is 350 s, over the 300 s limit.
>
> Fix in order:
>
> ```properties
> max.poll.records=100
> partition.assignment.strategy=org.apache.kafka.clients.consumer.CooperativeStickyAssignor
> group.instance.id=${POD_NAME}
> ```
>
> Lowering `max.poll.records` stops the eviction. Cooperative assignment and static membership reduce the blast radius; roll the assignor change in two steps if the group is eager-only.
>
> Do not retry a failed commit: the partition is no longer yours. Make processing idempotent so replays are harmless.
>
> Prevention: put timeouts on downstream calls and monitor `poll` interval and rebalance rate.

> [!question]- 50. You get an under-replicated partitions alert. What do you do?
> URP means some followers are out of the ISR: still serving, but with less redundancy. Check whether it is also under min ISR or offline, which is far more urgent.
>
> ```bash
> kafka-topics.sh --bootstrap-server k1:9092 --describe --under-replicated-partitions
> kafka-topics.sh --bootstrap-server k1:9092 --describe --under-min-isr-partitions
> ```
>
> Find the pattern. Compare `Replicas` with `Isr`:
>
> - **One broker missing everywhere**: it is down or sick. Check the process, logs, disk, GC, network.
> - **Spread across brokers**: overload, network saturation, or an unthrottled reassignment.
> - **ISR shrinking and expanding repeatedly**: periodic stalls, GC, one slow disk, traffic bursts.
>
> In ISR shrink log lines, the leader writes the message, but the replica listed as out of sync is the one with the problem.
>
> Also rule out planned work such as a rolling restart or reassignment.
>
> Fix the cause and watch URP return to zero, then run a preferred leader election if leadership is skewed. Do not restart more brokers while URP is non-zero.
>
> Prevention: capacity headroom, throttled reassignments, alerts on ISR shrink rate. Raising `replica.lag.time.max.ms` only hides a real problem.

> [!question]- 51. Partitions are offline after several brokers disappeared. How do you respond?
> Offline means no leader: producers and consumers for those partitions are failing. It is an incident.
>
> ```bash
> kafka-topics.sh --bootstrap-server k1:9092 --describe --unavailable-partitions
> ```
>
> 1. List the replicas of the offline partitions and match them to the missing brokers and their racks.
> 2. Check the controller quorum: without it, no elections happen even if good replicas exist.
> 3. Check why brokers are gone: zone outage, disk full, bad configuration rollout, certificate expiry.
>
> The lossless fix is to bring back a broker that was in the ISR, with its disk. Reassignment cannot help if no live replica has the data.
>
> Unclean election is possible only if some out-of-sync replica is alive, and it loses data. It is a business decision with the data owner, with a time limit agreed up front. If there is a mirror cluster, failover may be better.
>
> Afterwards, ask why all replicas shared a failure domain: missing `broker.rack`, a manual reassignment, or topics placed while a zone was down. Audit every topic's placement and fix it with a throttled reassignment.
>
> Alert: `OfflinePartitionsCount > 0` pages immediately.

> [!question]- 52. During a rolling restart, producers get `NotEnoughReplicasException`. Why?
> A partition had fewer in-sync replicas than `min.insync.replicas` while a broker was down.
>
> Two usual causes:
>
> - **Configuration**: `min.insync.replicas` equals the replication factor, or the topic has RF=2 with min ISR 2. Any single restart blocks writes.
> - **Procedure**: the next broker was restarted before the previous one had rejoined the ISRs.
>
> Diagnose:
>
> ```bash
> kafka-topics.sh --bootstrap-server k1:9092 --describe --topic orders
> kafka-configs.sh --bootstrap-server k1:9092 --entity-type topics \
>   --entity-name orders --describe
> ```
>
> Fix: use RF=3 with min ISR 2. Stop the rollout until replicas catch up. The error is retriable, so producers with a sensible `delivery.timeout.ms` ride through short gaps.
>
> A safe rolling restart:
>
> 1. Confirm no under-replicated or offline partitions.
> 2. Restart one broker with controlled shutdown.
> 3. Wait until under-replicated partitions are zero.
> 4. Repeat, then run a preferred leader election.
>
> Do not lower min ISR to 1 as a habit: it silently trades away durability.

> [!question]- 53. A producer reports `TimeoutException`. How do you diagnose it?
> Read the message first, because there are different timeouts.
>
> - "Expiring N record(s) ... since batch creation": not acknowledged within `delivery.timeout.ms`.
> - "Failed to allocate memory within max blocking time": `buffer.memory` is full.
> - "Topic not present in metadata": topic missing, not authorised, or no connectivity.
>
> Then check:
>
> 1. Cluster health: offline, under-min-ISR, under-replicated partitions.
> 2. Connectivity to every advertised broker address, plus TLS and SASL errors.
> 3. Is it one partition or broker? That points to a specific leader.
> 4. Producer metrics: `buffer-available-bytes`, `record-queue-time-avg`, `request-latency-avg`, `produce-throttle-time-avg`.
> 5. Broker request time breakdown.
>
> Fix the root cause: broker or network problem, ISR, quota, or real capacity shortage. Better batching and compression often restore headroom.
>
> Increasing `buffer.memory` or timeouts absorbs short bursts but only delays failure if production permanently exceeds what the cluster accepts.
>
> Prevention: handle callback errors, alert on `record-error-rate`, and decide what the application does when Kafka is unavailable, such as an outbox or load shedding.

> [!question]- 54. A broker's disk is almost full. What do you do?
> Act before it fills: a full log directory goes offline and can take the broker with it.
>
> ```bash
> df -h /var/lib/kafka
> kafka-log-dirs.sh --bootstrap-server k1:9092 --describe --broker-list 3
> ```
>
> Find the biggest topics and the reason: traffic growth, a retention change, skewed placement, a dead cleaner on compacted topics, a leftover reassignment, or failing uploads with tiered storage.
>
> Safest quick relief for `delete` topics is shorter retention, after confirming with the owner that consumers do not need the data:
>
> ```bash
> kafka-configs.sh --bootstrap-server k1:9092 --entity-type topics \
>   --entity-name clickstream --alter --add-config retention.ms=21600000
> ```
>
> It applies at the next retention check, and you should revert it afterwards. It does nothing for compact-only topics.
>
> Alternatives: expand the volume, or move partitions between disks or brokers, remembering that moves need temporary space and time.
>
> Never delete segment files by hand under a running broker.
>
> Prevention: alert early on free space and growth rate, set retention explicitly, size with headroom for one broker failure.

> [!question]- 55. How do you decommission a broker safely?
> Move every replica off it first; stopping it alone leaves partitions under-replicated forever.
>
> 1. Pre-check: no under-replicated or offline partitions, no reassignment in progress, and remaining brokers have disk and network headroom.
> 2. Make sure the broker count still satisfies RF and rack spread.
> 3. Build a plan covering **all** topics on the broker, including internal ones such as `__consumer_offsets`. Move only the affected replicas. Save the current assignment for rollback.
> 4. Execute in batches with a throttle.
>
> ```bash
> kafka-reassign-partitions.sh --bootstrap-server k1:9092 \
>   --reassignment-json-file batch1.json --execute --throttle 50000000
> kafka-reassign-partitions.sh --bootstrap-server k1:9092 \
>   --reassignment-json-file batch1.json --verify
> ```
>
> 5. Watch produce latency, ISR and consumer lag.
> 6. Confirm the broker holds no partitions, then stop it.
> 7. In KRaft, unregister it:
>
> ```bash
> kafka-cluster.sh unregister --bootstrap-server k1:9092 --id 6
> ```
>
> 8. Run preferred leader election and remove it from monitoring and client configs.
>
> Adding a broker is the reverse: it gets no existing partitions until you reassign them.

> [!question]- 56. You need to raise producer throughput several times over. How do you approach it?
> Measure first and find the bottleneck before adding brokers.
>
> ```bash
> kafka-producer-perf-test.sh --topic perf-test --num-records 5000000 \
>   --payload-file sample.txt --throughput -1 \
>   --producer-props bootstrap.servers=k1:9092 acks=all linger.ms=20 batch.size=262144   # 4.2+: --command-property
> ```
>
> Check records per request, broker thread idle ratios, request time breakdown, disk and network use, and partition skew.
>
> Then, in order:
>
> 1. **Batching**: larger `batch.size` and some `linger.ms`. Tiny requests are the most common limit.
> 2. **Compression**: lz4 or zstd, which also shrinks replication and storage.
> 3. **Partitions and keys**: enough leaders spread across brokers, no hot key.
> 4. **Broker**: `num.io.threads`, `num.network.threads`, `num.replica.fetchers`, guided by metrics.
> 5. **OS**: `vm.swappiness=1`, dirty page ratios, `noatime`, XFS, file and map limits.
> 6. **Scale out**, then reassign partitions.
>
> Change one thing at a time and keep durability settings fixed, so the comparison is fair. Also test with consumers running and with one broker down.
>
> Prevention: capacity plan from measured per-broker limits with headroom.

> [!question]- 57. How would you move a PLAINTEXT cluster to SASL_SSL with ACLs without downtime?
> Run old and new listeners side by side.
>
> 1. Add a `SASL_SSL` listener next to `PLAINTEXT` with a rolling restart. Include certificates and broker SASL configuration.
> 2. Create users and inventory every client's topics and groups.
> 3. Enable the authorizer permissively: `allow.everyone.if.no.acl.found=true`, with `User:ANONYMOUS` temporarily a super user so plaintext clients keep working.
> 4. Add ACLs. Be careful: once a resource has an ACL, authenticated users not listed are **denied**, so add grants for every user of that resource together.
> 5. Migrate clients team by team and watch connections on the old port.
> 6. Move inter-broker (and controller) traffic to secure listeners with another roll.
> 7. When old-port connections are measured at zero, remove `PLAINTEXT`, remove `ANONYMOUS` from super users, and set `allow.everyone.if.no.acl.found=false`.
>
> Each step is reversible until the last. Gate the last one on measurement, not on a date. Before flipping the fallback, verify every live principal has explicit ACLs, including brokers, Connect, Streams and admin tools.
>
> Never add a listener and switch inter-broker traffic to it in the same roll.

> [!question]- 58. The primary datacentre is lost. How do you fail over with MirrorMaker 2?
> This should be a rehearsed runbook.
>
> 1. Declare the incident and decide to fail over; this decision is often the longest part of RTO.
> 2. **Fence** the primary so a partial recovery cannot accept writes and split the data.
> 3. Record the last replication lag and heartbeat timestamps; that estimates your RPO.
> 4. Verify translated group offsets on the DR cluster:
>
> ```bash
> kafka-consumer-groups.sh --bootstrap-server dr1:9092 --describe --group ledger
> ```
>
> 5. Start consumers, subscribed to both the mirrored topic `primary.orders` and local `orders`.
> 6. Repoint producers to the local topic `orders`, not the mirrored one.
> 7. Verify lag, error rates and business checks.
>
> Expect some records lost (not yet mirrored) and some duplicated (checkpoint lag), so consumers must be idempotent.
>
> Failback: the old primary may contain records the DR never received, while DR has new ones. Keep it fenced, extract and reconcile the difference, replicate DR back, then switch in a planned window.
>
> Prevention: check ACLs, schemas, quotas, capacity and DNS on DR beforehand, and run drills.

> [!question]- 59. A `read_committed` consumer is stuck although producers are writing. Why?
> Most likely an open transaction. The consumer can read only up to the last stable offset, which is pinned by the oldest unfinished transaction on that partition.
>
> Checks:
>
> 1. Is it only `read_committed` readers? A test consumer with `read_uncommitted` that sees newer data points to a transaction.
> 2. Is the consumer otherwise healthy, polling and in the group?
> 3. Find the open transaction:
>
> ```bash
> kafka-transactions.sh --bootstrap-server k1:9092 list
> kafka-transactions.sh --bootstrap-server k1:9092 find-hanging --broker-id 1
> ```
>
> 4. Identify the producer and check whether it is hung, crashed or committing very slowly.
>
> Normally the coordinator aborts it after `transaction.timeout.ms`, or a restarted producer with the same `transactional.id` fences it. A truly hanging transaction, unknown to the coordinator, can be aborted with `kafka-transactions.sh abort` for that partition; do it carefully, with the owner.
>
> Do not switch the consumer to `read_uncommitted` as a fix: it will process aborted data.
>
> Prevention: stable `transactional.id`, short transactions, sensible timeout, alerts on the gap between high watermark and last stable offset, and current broker versions.

> [!question]- 60. Size a cluster for 50 MB/s average and 100 MB/s peak, 3 days retention, RF=3, three consumer groups.
> State assumptions: rates are compressed bytes on the wire, and brokers have 12 TB usable disk and 10 GbE.
>
> ```text
> Daily data   = 50 MB/s x 86400 = 4.32 TB
> 3 days x RF3 = 38.9 TB
> At 70% max   = 55.5 TB  -> 5 brokers, plus 1 spare = 6
> Peak in      = 100 producer + 200 replication = 300 MB/s
> Peak out     = 200 replication + 300 consumers = 500 MB/s
> Per broker   = about 50 in, 83 out: far below 10 GbE
> ```
>
> So disk is the binding constraint. With six brokers, usage is about 54% normally and 65% if the data is re-replicated onto five.
>
> Partitions: if a consumer handles 5 MB/s per partition, peak needs at least 20; choose 48 for keyed growth.
>
> Then spread across three zones with `broker.rack`, run three controllers, and plan RF=3, min ISR 2.
>
> Check what steady-state math misses: replay reads from disk, recovery traffic after a broker loss, traffic growth, index overhead and cross-zone cost. If retention grows, consider tiered storage. Validate with a load test.
