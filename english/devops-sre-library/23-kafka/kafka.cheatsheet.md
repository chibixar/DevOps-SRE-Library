# Apache Kafka — Cheatsheet

## Core Concepts

| Term | Meaning |
|---|---|
| Broker | Hosts partition replicas, serves produce/fetch, runs group and transaction coordinators |
| Controller | Owns cluster metadata — leader election, ISR changes, topic/config/ACL state |
| Partition leader | Only replica that accepts produce and (by default) serves fetch |
| Follower | Pulls from leader via `Fetch`, exactly like a consumer |
| LEO | Log end offset — next offset to be written on a replica |
| High watermark (HW) | Min LEO across the ISR; consumers never read past it |
| ISR | Replicas caught up within `replica.lag.time.max.ms` (30 s); only ones eligible for clean election |
| Leader epoch | Counter per leadership change; followers truncate to epoch boundary on rejoin |
| LSO | Last stable offset — `read_committed` consumers stop at the first open transaction |
| Group coordinator | Broker owning the group's `__consumer_offsets` partition; runs rebalances, stores commits |
| Share group | Queue-style consumption (4.2+): consumers may exceed partitions, per-record ack, 30 s lock, 5 attempts, no ordering |
| Transaction coordinator | Broker owning the `__transaction_state` partition for a `transactional.id` |
| `advertised.listeners` | Addresses returned in metadata — must resolve/route from the client network |
| `__cluster_metadata` | KRaft single-partition Raft log holding all cluster metadata |
| Control records | Commit/abort markers in partitions — offsets are not contiguous |
| Tombstone | `null` value on a compacted topic — deletes the key after `delete.retention.ms` |

## ZooKeeper vs KRaft

| Aspect | ZooKeeper | KRaft |
|---|---|---|
| Metadata store | External ZK ensemble | `__cluster_metadata` on controllers |
| Propagation | Controller pushes RPCs | Brokers pull log deltas |
| Failover | Reload full state — minutes at 100k+ partitions | Standby already caught up — seconds |
| Partition ceiling | ~200k | Millions (project claim) |
| Status | Deprecated 3.x, removed 4.0 | Production since 3.3; only mode 4.0+ |
| Quorum | — | 3 tolerates 1 loss, 5 tolerates 2; even numbers add nothing |
| Prod shape | — | Dedicated controllers; combined only for dev/small |

## Producer Configs

| Config | Default (3.x) | What | When to change |
|---|---|---|---|
| `acks` | `all` (3.0+) | `0` / `1` leader / `all` ISR | Never below `all` for data you can't lose |
| `enable.idempotence` | `true` (3.0+) | PID + per-partition sequence; broker drops dups | Keep on; `acks=1` silently disables it |
| `retries` | `2147483647` | Retry count | Leave; bound with `delivery.timeout.ms` |
| `delivery.timeout.ms` | 120000 | `send()` → final success/failure incl. retries | Must be ≥ `linger.ms` + `request.timeout.ms` |
| `request.timeout.ms` | 30000 | Per-request broker wait | Slow brokers / cross-region |
| `max.in.flight.requests.per.connection` | 5 | Unacked requests per connection | > 5 with idempotence = `ConfigException` |
| `linger.ms` | 0 (5 in 4.0) | Wait to fill a batch | 5–50 for throughput; often lowers p99 under load |
| `batch.size` | 16384 | Per-partition batch bytes | 64–512 KiB for throughput |
| `buffer.memory` | 33554432 | Accumulator total; full → `send()` blocks | After fixing broker-side slowness |
| `max.block.ms` | 60000 | Max block in `send()`/metadata | Fail-fast apps |
| `compression.type` | `none` | Batch codec | `lz4` default choice, `zstd` cross-region |
| `transactional.id` | — | Stable identity, zombie fencing | Exactly-once read-process-write |
| `max.request.size` | — | Max request size | Raise together with broker `message.max.bytes` |

## Ordering vs In-Flight

| Idempotence | In-flight | Ordering per partition |
|---|---|---|
| false | 1 | Preserved, low throughput |
| false | > 1 | Can reorder on retry |
| true | ≤ 5 | Preserved — broker rejects out-of-sequence |
| true | > 5 | `ConfigException` |

## Consumer Configs

| Config | Default | What | When to change |
|---|---|---|---|
| `group.id` | — | Group membership | Required for subscribe/commit |
| `max.poll.records` | 500 | Records per `poll()` | Lower first when processing is slow |
| `max.poll.interval.ms` | 300000 | Max gap between polls before eviction | Raise last, after records/processing fixes |
| `session.timeout.ms` | 45000 (3.0+) | Heartbeat liveness timeout | Raise to cover restart time with static membership |
| `heartbeat.interval.ms` | 3000 | Heartbeat cadence | Keep ≤ 1/3 `session.timeout.ms` |
| `enable.auto.commit` | true | Commit on `poll()` | `false` for at-least-once with async processing |
| `auto.commit.interval.ms` | 5000 | Auto-commit cadence | — |
| `auto.offset.reset` | `latest` | Used only with no/out-of-range commit | Set deliberately (`earliest` for batch groups) |
| `fetch.min.bytes` / `fetch.max.wait.ms` | 1 / 500 | Broker holds fetch until bytes or wait | Raise for high fetch latency, low CPU |
| `max.partition.fetch.bytes` | 1048576 | Per-partition fetch cap | Raise with large messages |
| `isolation.level` | `read_uncommitted` | Visibility of transactional records | `read_committed` on transactional input |
| `group.instance.id` | — | Static membership | Pod name of a StatefulSet |
| `partition.assignment.strategy` | `[Range, CooperativeSticky]` | Assignor list | Drop `Range` in a second roll |
| `client.rack` | — | Consumer AZ for follower fetching | Cut cross-AZ transfer cost |

## Broker / Topic Configs

| Config | Scope | Default | Production | Effect |
|---|---|---|---|---|
| `default.replication.factor` | broker | 1 | 3 | RF for auto-created topics |
| `min.insync.replicas` | broker/topic | 1 | 2 (RF=3) | Min ISR for `acks=all` success |
| `unclean.leader.election.enable` | broker/topic | false | false | Non-ISR leader = data loss |
| `replica.lag.time.max.ms` | broker | 30000 | 30000 | Lag before leaving ISR |
| `auto.create.topics.enable` | broker | true | false | Typos create real topics |
| `broker.rack` | broker | — | AZ id | Rack-aware placement |
| `compression.type` | broker/topic | `producer` | `producer` | Any other value recompresses every batch |
| `cleanup.policy` | topic | `delete` | per use | `delete`, `compact`, `compact,delete` |
| `retention.ms` | topic | 7 d | per use | Delete closed segments older; `-1` forever |
| `retention.bytes` | topic | -1 | per use | Per **partition** cap |
| `segment.bytes` / `segment.ms` | topic | 1 GiB / 7 d | lower on low-volume | Retention granularity = segment |
| `min.cleanable.dirty.ratio` | topic | 0.5 | — | Compaction trigger |
| `delete.retention.ms` | topic | 1 d | — | Tombstone lifetime |
| `min.compaction.lag.ms` / `max.compaction.lag.ms` | topic | 0 / ∞ | — | Compaction age bounds |
| `log.cleaner.threads` | broker | 1 | 2+ | Cleaner parallelism |
| `num.network.threads` | broker | — | 6 | Raise if network idle < 0.3 |
| `num.io.threads` | broker | — | 16 (≈ disks × 2–8) | Raise if handler idle < 0.3 |
| `num.replica.fetchers` | broker | — | 4 | Follower fetch parallelism |
| `message.max.bytes` | broker | 1048588 | — | Raise with `replica.fetch.max.bytes` |
| `replica.fetch.max.bytes` | broker | — | 10485760 | Follower fetch size |
| `offsets.retention.minutes` | broker | 7 d | longer for batch groups | Idle group offsets expire |
| `transaction.state.log.replication.factor` / `.min.isr` | broker | — | 3 / 2 | Transaction state durability |
| `allow.everyone.if.no.acl.found` | broker | — | false | Without it, ACLs aren't access control |
| `local.retention.ms` / `remote.storage.enable` | topic | — | per use | Tiered storage (GA 3.9); not for compacted topics |

## Delivery Semantics → Config Combo

| Semantics | Producer | Consumer | Breaks when |
|---|---|---|---|
| At-most-once | `acks=0` or `retries=0` | Commit before processing / auto-commit + async | Any failure loses data |
| At-least-once | `acks=all`, idempotence on; topic `min.insync.replicas=2` | `enable.auto.commit=false`, commit after processing | Duplicates on crash/rebalance |
| Idempotent produce | as above | — | Producer restart = new PID |
| Exactly-once (Kafka→Kafka) | `transactional.id` + transactions API | `read_committed`, `sendOffsetsToTransaction` | Any side effect outside Kafka |
| Effectively-once (Kafka→external) | at-least-once | Idempotent sink or offsets in sink transaction | Non-idempotent sink |

## acks × min.insync.replicas (RF=3)

| `acks` | `min.insync.replicas` | Broker losses tolerated for writes | Loss on leader crash |
|---|---|---|---|
| `1` | any | 2 | Yes — unreplicated tail |
| `all` | 1 | 2 | Yes — ISR may be leader only |
| `all` | 2 | 1 | No (unless unclean election) |
| `all` | 3 | 0 | No — but any restart blocks writes |

## Commit Strategies

| Strategy | Semantics | Failure mode |
|---|---|---|
| Auto-commit | At-least-once if sync processing | At-most-once with async workers |
| `commitSync()` after batch | At-least-once | Whole batch duplicated on crash |
| `commitAsync()` + sync on revoke/shutdown | At-least-once | Out-of-order callbacks — never blind-retry |
| Per record | At-least-once, minimal replay | Throughput collapse |
| Offsets in DB transaction | Effectively-once | Must seek from store on assignment |
| `sendOffsetsToTransaction` | Exactly-once Kafka→Kafka | Transaction overhead |

## Assignors

| Assignor | Protocol | Behaviour | Use |
|---|---|---|---|
| `RangeAssignor` | Eager | Per-topic ranges, co-locates same-numbered partitions | Co-partitioned joins |
| `RoundRobinAssignor` | Eager | Round-robin all partitions | Even spread |
| `StickyAssignor` | Eager | Minimal movement, still revokes all | Legacy |
| `CooperativeStickyAssignor` | Incremental | Only moved partitions revoked | Default for new apps |
| Server-side (`group.protocol=consumer`, KIP-848) | Broker-driven | No group-wide sync barrier | Kafka 4.0+ |

## Compression Codecs

| Codec | Ratio | Producer CPU | Decompress | Use when |
|---|---|---|---|---|
| `none` | 1× | none | — | Already-compressed payloads |
| `gzip` | High | High | Slow | Bandwidth-bound, idle CPU — rarely best |
| `snappy` | Low-medium | Low | Fast | Legacy client default |
| `lz4` | Medium | Very low | Very fast | Latency-sensitive, general default |
| `zstd` | High | Medium | Fast | Cross-region, storage-bound; clients ≥ 2.1 |

## Metrics → Meaning → Alert

| Metric | Meaning | Alert |
|---|---|---|
| `OfflinePartitionsCount` | No leader — unavailable | `> 0` → page |
| `UnderMinIsrPartitionCount` | `acks=all` writes failing | `> 0` 1 min → page |
| `ActiveControllerCount` (sum) | Exactly one active controller | `!= 1` 1 min → page |
| `UncleanLeaderElectionsPerSec` | Data-loss elections | `> 0` → page + incident |
| `UnderReplicatedPartitions` | ISR < RF | `> 0` 5 min → warn; tolerate during rolls |
| `IsrShrinksPerSec` / `IsrExpandsPerSec` | ISR churn | Sustained outside deploys → warn |
| `RequestHandlerAvgIdlePercent` | I/O thread idle | `< 0.3` 10 min warn; `< 0.1` page |
| `NetworkProcessorAvgIdlePercent` | Network thread idle | `< 0.3` → warn |
| `RequestQueueSize` | Requests waiting for I/O thread | Sustained growth → warn |
| `TotalTimeMs,request=Produce` | Produce latency breakdown | p99 over SLO → warn |
| `BytesInPerSec` / `BytesOutPerSec` | Throughput | % of NIC |
| `LogFlushRateAndTimeMs` | Disk health | p99 spike → investigate |
| Disk free on `log.dirs` | Space left | `< 25%` warn, `< 15%` page |
| Consumer time lag / `records-lag-max` | Seconds/records behind | Rising 15 min and above threshold |
| `rebalance-rate-per-hour` | Rebalance frequency | > N/hour outside deploys → warn |
| Producer `record-error-rate` | Failed sends | `> 0` sustained → page owner |
| Producer `buffer-available-bytes` | Accumulator headroom | Near 0 → warn |
| MM2 replication lag + checkpoint interval | Real DR RPO | Alert continuously |

## CLI Commands

| Task | Command |
|---|---|
| Format KRaft storage | `kafka-storage.sh format -t "$KAFKA_CLUSTER_ID" -c server.properties` |
| Quorum health | `kafka-metadata-quorum.sh --bootstrap-server k1:9092 describe --status` / `--replication` |
| Create topic | `kafka-topics.sh --create --topic orders --partitions 48 --replication-factor 3 --config min.insync.replicas=2` |
| Describe topic | `kafka-topics.sh --describe --topic orders` |
| URP / offline / under-min-ISR | `kafka-topics.sh --describe --under-replicated-partitions` / `--unavailable-partitions` / `--under-min-isr-partitions` |
| Add partitions (irreversible) | `kafka-topics.sh --alter --topic orders --partitions 64` |
| Topic config | `kafka-configs.sh --entity-type topics --entity-name orders --alter --add-config retention.ms=604800000` |
| Dynamic broker config | `kafka-configs.sh --entity-type brokers --entity-default --alter --add-config log.cleaner.threads=2` |
| Group lag | `kafka-consumer-groups.sh --describe --group orders-svc` |
| Group members | `kafka-consumer-groups.sh --describe --group billing-svc --members` |
| Offset reset (no active members) | `kafka-consumer-groups.sh --group g --topic t --reset-offsets --to-datetime <ISO> --dry-run`, then `--execute` |
| Reset targets | `--to-earliest`, `--to-latest`, `--to-offset`, `--shift-by`, `--by-duration PT2H`, `--export` / `--from-file` |
| Reassign: propose | `kafka-reassign-partitions.sh --topics-to-move-json-file f.json --broker-list "1,2,3" --generate` |
| Reassign: run | `kafka-reassign-partitions.sh --reassignment-json-file r.json --execute --throttle 50000000` |
| Reassign: verify (removes throttle) | `kafka-reassign-partitions.sh --reassignment-json-file r.json --verify` |
| Reassign: abort | `kafka-reassign-partitions.sh --reassignment-json-file r.json --cancel` |
| Preferred leader election | `kafka-leader-election.sh --election-type PREFERRED --all-topic-partitions` |
| Unclean election (data loss) | `kafka-leader-election.sh --election-type UNCLEAN --topic t --partition 7` |
| Broker data on disk | `kafka-log-dirs.sh --describe --broker-list 6` |
| Unregister broker (KRaft) | `kafka-cluster.sh unregister --bootstrap-server k1:9092 --id 6` |
| SCRAM user | `kafka-configs.sh --alter --add-config 'SCRAM-SHA-512=[...]' --entity-type users --entity-name svc` |
| Producer / consumer ACLs | `kafka-acls.sh --add --allow-principal User:svc --producer --topic t` / `--consumer --topic t --group g` |
| Prefixed ACL | `kafka-acls.sh --add ... --topic pay. --resource-pattern-type prefixed` |
| Connect status / restart | `GET /connectors/<n>/status`; `POST /connectors/<n>/restart?includeTasks=true&onlyFailed=true` |
| Streams reset | `kafka-streams-application-reset.sh` |

## Security

| Item | Values |
|---|---|
| `security.protocol` | `PLAINTEXT`, `SSL` (opt. mTLS), `SASL_PLAINTEXT`, `SASL_SSL` |
| SASL `PLAIN` | Password as-is — TLS mandatory |
| SASL `SCRAM-SHA-256/512` | Users added live via `kafka-configs.sh`; no IdP |
| SASL `GSSAPI` | Kerberos/AD; KDC dependency, clock skew |
| SASL `OAUTHBEARER` | OIDC short-lived tokens; IdP outage blocks new logins |
| Authorizer | `StandardAuthorizer` (KRaft), `AclAuthorizer` (ZK) |
| ACL evaluation | Any matching `Deny` wins |
| mTLS principal | Full DN by default; map with `ssl.principal.mapping.rules` |
| Quotas | `producer_byte_rate`, `consumer_byte_rate`, `request_percentage` |

## Memorized Numbers

| Item | Value |
|---|---|
| Broker heap | 6–8 GiB, G1GC; rest to page cache |
| `vm.swappiness` | 1 |
| `vm.max_map_count` | 262144 (≥ 2 × segment count) |
| `ulimit -n` | 100000 |
| Files per segment | 3 (`.log`, `.index`, `.timeindex`) |
| `transaction.timeout.ms` | 60000 |
| Connect REST port | 8083 |
| Partition sizing | `≥ max(target / per-partition producer, target / per-partition consumer)` |
| Disk sizing | ingress × retention × RF ÷ 0.70, then N+1 |

## Symptom → Cause → First Check

| Symptom | Likely cause | First check |
|---|---|---|
| Bootstrap OK, then timeouts | Wrong `advertised.listeners` | Resolve/route metadata addresses from client network |
| `NotEnoughReplicasException` on restart | `min.insync.replicas` = RF | Topic config; set RF − 1 |
| `CommitFailedException`, records reprocessed | `max.poll.records` × processing > `max.poll.interval.ms` | Per-record time × `max.poll.records` |
| Group pauses every deploy | Eager assignor, no static membership | `partition.assignment.strategy`, `group.instance.id` |
| `read_committed` consumers stuck, lag never drains | Hung open transaction | LSO vs HW; `transaction.timeout.ms` |
| Restarted consumer jumps to earliest/latest | Offsets expired (`offsets.retention.minutes`) | Group idle time vs 7 d |
| Offsets go backwards, `OFFSET_OUT_OF_RANGE` | Unclean leader election | `UncleanLeaderElectionsPerSec` |
| Per-key ordering broken | Partitions added to keyed topic | Topic partition-count history |
| One broker hot on CPU/network | Leader imbalance | Preferred-leader election |
| Slow ISR recovery long after reassign | Throttle left behind | `*.replication.throttled.*` configs |
| High broker CPU, normal `BytesIn` | Recompression / down-conversion | Broker `compression.type`, old clients |
| `buffer-available-bytes` → 0, producer `TimeoutException` | Broker slow or partitions offline | URP/offline partitions first |
| Log dir offline, URP | Disk full on one broker | `kafka-log-dirs.sh`, cleaner thread alive |
| No elections, leaderless partitions growing | Controller quorum loss | `kafka-metadata-quorum.sh describe --status` |
| Sink lag grows, no app errors | Connect task `FAILED`, connector `RUNNING` | `/connectors/<n>/status` task list |
| Deserialisation exceptions, DLQ flood | Incompatible schema | Registry compatibility for the subject |
| High cross-AZ transfer bill | Consumers fetching remote-AZ leaders | `RackAwareReplicaSelector` + `client.rack` |

## Gotcha One-Liners

| Gotcha | Rule |
|---|---|
| `min.insync.replicas` with `acks=1` | No durability guarantee at all |
| `send()` without callback | Swallows `delivery.timeout.ms` expiries — record silently gone |
| Eager → cooperative in one roll | Mixed protocols can fail the group — two rolls |
| `retention.bytes` | Per partition: 100 GiB × 64 × RF 3 = 18.75 TiB |
| Low-volume topic + 1 GiB segments | Data held far past `retention.ms` |
| Raising `message.max.bytes` alone | Also raise `replica.fetch.max.bytes`, `max.partition.fetch.bytes`, `max.request.size` |
| Offset-lag thresholds | Mean different things per topic — alert on time lag / trend |
| Quorum loss | Freezes metadata, not data — but no failover possible |
| Authn without `allow.everyone.if.no.acl.found=false` | Identity logging, not access control |
| Transactional producer ACLs | Need `Write` + `Describe` on `TransactionalId` |
| `errors.tolerance=all` without DLQ | Bad records silently dropped |
| Streams topology/partition change | Migration with reset tool, not a deploy |
| Hard-deleting a schema subject | Old records undeserializable on replay |
| Reassignment without `--verify` | Throttle stays forever |
| MM2 DR consumers with hard-coded topics | Break on `primary.`-prefixed names |
| MM2 offset translation | Resume slightly behind — duplicates, not loss |
| Sizing on payload size | Size on compressed on-disk bytes |
| First incident command | `--under-replicated-partitions` + `--unavailable-partitions` |
