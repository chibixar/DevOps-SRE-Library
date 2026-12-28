# Interview: Messaging & Streaming

Tap a question to reveal the answer. Say your answer out loud first.

Source: [`messaging-streaming.md`](../13-messaging-streaming/messaging-streaming.md)

---

## Warm-up

> [!question]- 1. What is the difference between a message queue and an event stream?
> A queue hands out work: a message is delivered to one consumer, acknowledged, and then removed. A stream is a retained log: records stay for a configured period whether or not anyone has read them, and each consumer tracks its own position.
>
> | | Queue | Stream |
> |---|---|---|
> | After consumption | Deleted | Retained |
> | Several consumers | Compete for messages | Each reads everything independently |
> | Replay | Generally no | Yes, within retention |
> | Ordering | None, or per FIFO queue/group | Per partition or shard |
>
> Pick a queue for task distribution. Pick a stream when several independent systems need the same events, or when you may need to reprocess history.
>
> The line is not absolute: Kafka with one consumer group behaves much like a queue, and RabbitMQ has a stream type that supports replay.
>
> **Follow-up:** *Why not always use a stream?* — It costs more to operate, and it lacks per-message features such as individual acks, redelivery delay and routing that task processing often needs.

> [!question]- 2. Why put a broker between two services at all?
> To decouple them in time, load and ownership. The producer can carry on when the consumer is slow or down, the broker absorbs bursts, and new consumers can be added without changing the producer.
>
> What you get:
>
> - Load levelling: a spike becomes backlog instead of failed requests.
> - Failure isolation: a consumer outage does not become a producer outage.
> - Fan-out: one event, many subscribers.
> - Independent scaling of each side.
>
> What you pay:
>
> - Eventual consistency: the producer does not know when, or whether, the work finished.
> - Duplicates and ordering problems you now have to design for.
> - Harder debugging, so you need correlation IDs and tracing.
> - One more critical system to run and capacity-plan.
>
> If the caller needs the result immediately to answer a user, a synchronous call is usually the simpler and more honest design.
>
> **Follow-up:** *Does a queue fix a consumer that is permanently too slow?* — No. It only delays the failure. Buffering handles bursts; a sustained rate mismatch needs more capacity or less input.

> [!question]- 3. Explain at-most-once, at-least-once and exactly-once.
> - **At-most-once**: delivered zero or one time. You acknowledge before processing, or never retry. Risk: loss.
> - **At-least-once**: delivered one or more times. You acknowledge after processing and retry until acknowledged. Risk: duplicates.
> - **Exactly-once**: each message takes effect once. Over an unreliable network the transport alone cannot guarantee this end to end, because a lost acknowledgment is indistinguishable from a lost message.
>
> In practice you run at-least-once and make processing idempotent. People call this "effectively-once". Some platforms offer exactly-once inside their own boundary, for example Kafka transactions for read-process-write between Kafka topics, but that does not cover an external API call.
>
> Metrics or log sampling may accept at-most-once. Payments and orders need at-least-once plus deduplication.
>
> **Follow-up:** *Where does the guarantee get decided?* — On both sides: the producer's retry and confirm settings, and the point where the consumer acknowledges relative to doing the work.

> [!question]- 4. What is an idempotent consumer?
> A consumer where processing the same message twice leaves the system in the same state as processing it once. It is required with at-least-once delivery, because redelivery will happen: a crash before the ack, a timeout, a rebalance, a producer retry.
>
> Common techniques:
>
> - **Naturally idempotent operations**: `SET status = 'shipped'` is safe, `balance = balance - 10` is not.
> - **Unique constraint** on a business idempotency key, inserted in the same transaction as the effect.
> - **Version checks**: apply only if the incoming version is newer than the stored one.
> - **Idempotency keys** passed to external APIs that support them.
>
> Use a key that identifies the business event, not the delivery. A broker-assigned message ID may differ when the producer republishes the same event.
>
> **Follow-up:** *How long do you keep processed keys?* — At least as long as a duplicate can arrive: covering retry windows, DLQ redrive and any replay you might run.

> [!question]- 5. What are topics, partitions and offsets?
> A **topic** is a named stream of records. It is split into **partitions**, each an append-only log that is the unit of parallelism and ordering. An **offset** is a record's sequential position within one partition.
>
> Consumers track the offset they have reached per partition, so they can resume after a restart, rewind to replay, or skip ahead.
>
> ```bash
> kafka-topics.sh --create --topic order-events --partitions 6 \
>   --replication-factor 3 --bootstrap-server localhost:9092
> kafka-console-consumer.sh --topic order-events --from-beginning \
>   --bootstrap-server localhost:9092
> ```
>
> Ordering holds only inside a partition. There is no order across partitions, and offsets from different partitions cannot be compared. Records with the same key go to the same partition, as long as the partition count and partitioner stay the same.
>
> **Follow-up:** *What limits consumer parallelism?* — The partition count: in a classic consumer group, extra consumers beyond it sit idle.

> [!question]- 6. What is a consumer group?
> A set of consumers that share the work of reading a topic. Each partition is assigned to exactly one member of the group at a time, so the group processes partitions in parallel without two members handling the same one.
>
> ```
> 6 partitions, 3 consumers
> A: 0,1    B: 2,3    C: 4,5
> ```
>
> - Within a group you get competing consumers, like a queue.
> - Across groups you get publish/subscribe: each group receives the full stream and keeps its own offsets.
>
> When a member joins, leaves or is judged dead, the group **rebalances** and partitions are reassigned, which pauses some or all processing for a moment.
>
> A seventh consumer on a six-partition topic does nothing except act as a standby.
>
> Newer Kafka releases also add share groups, which allow queue-style per-record consumption beyond the partition count, trading away partition ordering.
>
> **Follow-up:** *Two services need the same events. One group or two?* — Two. In one group they would split the events between them and each would miss some.

> [!question]- 7. What is a dead letter queue and why do you need one?
> A separate queue or topic where messages go after failing a set number of times. It stops a bad message from being retried forever or silently dropped, and keeps it for investigation and reprocessing.
>
> ```json
> {
>   "RedrivePolicy": {
>     "deadLetterTargetArn": "arn:aws:sqs:us-east-1:123456789012:my-dlq",
>     "maxReceiveCount": 5
>   }
> }
> ```
>
> SQS and RabbitMQ (dead letter exchanges) support this in the broker. A plain Kafka consumer does not: your code or framework has to publish the failed record to a DLQ topic and then commit.
>
> A DLQ is only useful with an alert on its depth or message age, a named owner, and a tested redrive path. Otherwise it is a slow, quiet way to lose data.
>
> **Follow-up:** *What should the DLQ record carry?* — Original payload and key, source topic or queue, error, attempt count and timestamp, so you can diagnose and replay it.

> [!question]- 8. What is consumer lag and why does it matter?
> Lag is the latest offset in a partition minus the group's committed offset: how much work is waiting. It is the most important health signal for a stream consumer.
>
> ```bash
> kafka-consumer-groups.sh --describe --group my-group \
>   --bootstrap-server localhost:9092
> # CURRENT-OFFSET  LOG-END-OFFSET  LAG   (per partition)
> ```
>
> - A spike that drains is normal.
> - Steadily growing lag means consumption is slower than production.
> - Lag on one partition only points to a hot key, a stuck record or one slow instance.
>
> The danger is retention: if the backlog gets older than the retention window, data is deleted before it was ever processed.
>
> Alert on trend and on time behind, not only a fixed message count. 100,000 messages may be seconds for one topic and days for another.
>
> **Follow-up:** *What is the queue equivalent?* — Queue depth and age of the oldest message.

## Core

> [!question]- 9. Why is strict exactly-once delivery considered impossible, and what do you do instead?
> Because the sender can never be certain the receiver got the message. If the acknowledgment is lost, the sender must choose: resend and risk a duplicate, or not resend and risk loss. Acknowledging the acknowledgment just moves the problem, which is the Two Generals' Problem.
>
> So you separate **delivery** from **effect**. Delivery is at-least-once; the effect is made exactly-once by deduplication or atomic commit:
>
> - Idempotent writes guarded by a unique key.
> - Storing the consumer offset in the same database transaction as the result, and seeking to it on startup.
> - Broker transactions when both input and output are in the same system.
>
> Kafka's exactly-once semantics is the last case: an idempotent producer prevents duplicates from producer retries, a transaction commits output records and input offsets atomically, and downstream consumers use `isolation.level=read_committed`.
>
> **Follow-up:** *Does that cover sending an email from the processor?* — No. An external side effect is outside the transaction and can repeat on retry. It needs its own idempotency key.

> [!question]- 10. What is wrong with this deduplication code? `if not already_processed(id): process(); mark_processed(id)`
> It is a check-then-act race, and it is not atomic with the effect.
>
> - Two copies processed concurrently can both pass the check and both apply the effect.
> - A crash after `process()` but before `mark_processed()` causes the redelivery to apply it again.
>
> Let the database arbitrate: insert the key first under a unique constraint, in the same transaction as the business write.
>
> ```sql
> BEGIN;
> INSERT INTO processed_events (event_id) VALUES ('evt-123')
>   ON CONFLICT DO NOTHING;
> -- only if the insert affected 1 row:
> INSERT INTO payments (order_id, amount_cents) VALUES (42, 19999);
> COMMIT;
> ```
>
> A concurrent duplicate blocks on the uncommitted key and then does nothing. A rollback removes both rows, so the retry works.
>
> **Follow-up:** *What if the effect is a call to an external payment API?* — A local transaction cannot include it. Send the same idempotency key to the provider, record intent and outcome locally, and reconcile the unknown cases.

> [!question]- 11. How does RabbitMQ route messages? Describe the exchange types.
> Producers publish to an **exchange**, not directly to a queue. The exchange copies the message to the queues whose **bindings** match, and consumers read from queues.
>
> | Exchange | Routing |
> |---|---|
> | Direct | Routing key equals binding key |
> | Topic | Pattern match: `*` is one word, `#` is zero or more |
> | Fanout | Every bound queue, key ignored |
> | Headers | Match on header values |
>
> Example: with a topic exchange, a binding `order.*.eu` receives `order.created.eu`, and `order.#` receives every order event.
>
> The default exchange is a direct exchange that routes by queue name, which is why it can look like you publish straight to a queue.
>
> ```bash
> rabbitmqctl list_exchanges name type
> rabbitmqctl list_queues name messages consumers
> ```
>
> Gotcha: a message that matches no binding is dropped by default. Use the `mandatory` flag or an alternate exchange to catch it.
>
> **Follow-up:** *How do you do pub/sub to three services?* — A fanout or topic exchange with one queue per service.

> [!question]- 12. How do you avoid losing messages in RabbitMQ?
> Cover every hop: producer to broker, broker storage, broker to consumer.
>
> - **Publisher confirms**: the broker acknowledges that it has taken responsibility. Republish on nack or timeout.
> - **Durable exchanges and queues**, and **persistent messages**. Durable queue alone does not make messages survive a restart.
> - **Quorum queues**: Raft-replicated across nodes. Classic mirrored queues were removed in RabbitMQ 4.0.
> - **Manual consumer acks**, sent after the work is committed. Auto-ack is at-most-once.
> - **Mandatory flag or alternate exchange**, so unroutable messages are not discarded.
> - **Dead letter exchange** for rejected or repeatedly failing messages.
>
> The result is at-least-once, so consumers still need to be idempotent: a lost confirm leads to a republish, and a dropped channel leads to redelivery.
>
> **Follow-up:** *What happens if a consumer requeues a failing message forever?* — It loops and burns CPU. Use the quorum queue delivery limit (20 by default since RabbitMQ 4.0) and configure dead-lettering, otherwise the message is dropped at the limit.

> [!question]- 13. What does prefetch do in RabbitMQ?
> Prefetch (`basic.qos`) caps how many unacknowledged messages the broker will push to a consumer. It is the main consumer-side flow control.
>
> - **Unlimited**: one consumer can take the whole backlog into memory, others sit idle, and a crash triggers a mass redelivery.
> - **1**: fairest distribution and least at risk, but throughput suffers from a round trip per message.
> - **Tens to hundreds**: usually right for short tasks. Tune from processing time and network latency.
>
> ```python
> channel.basic_qos(prefetch_count=50)
> channel.basic_consume(queue="tasks", on_message_callback=handle, auto_ack=False)
> ```
>
> For long or uneven jobs keep it low, so a slow message does not trap others behind it on one consumer.
>
> Symptom of a bad value: a high count of unacked messages on the queue while other consumers are idle. Prefetch has no effect with auto-ack.
>
> **Follow-up:** *Does prefetch above 1 affect ordering?* — Processing order can break if the consumer handles the batch concurrently or if messages are requeued.

> [!question]- 14. Compare Kafka, RabbitMQ and SQS. How do you choose?
> Choose by required properties, not popularity.
>
> | | Kafka | RabbitMQ | SQS |
> |---|---|---|---|
> | Model | Partitioned log | Broker with exchange routing | Managed queue |
> | Replay | Yes, within retention | Not with queues (streams can) | No |
> | Ordering | Per partition | Per queue, weakened by multiple consumers and requeues | FIFO queues, per message group |
> | Operations | High if self-managed | Moderate | Minimal |
> | Strength | High throughput, many independent readers | Flexible routing, per-message handling | Simplicity, elasticity |
>
> My questions would be: Do we need replay? How many independent consumers? What ordering scope? What peak throughput? Do we need routing or delays? Who operates it?
>
> For "run these jobs in the background", SQS is usually enough. For "several teams consume order events and may backfill", a log fits. Running Kafka as a plain work queue buys partition planning and rebalances with no benefit.
>
> **Follow-up:** *Does a managed Kafka remove the complexity?* — It removes much of the broker work, but partitions, keys, lag, schemas and client settings remain yours.

> [!question]- 15. How does SQS visibility timeout work?
> When a consumer receives a message, SQS does not delete it; it hides it for the visibility timeout. The consumer must call `DeleteMessage` when done. If it does not, the message becomes visible again and is redelivered.
>
> - Default 30 seconds, maximum 12 hours.
> - Too short: a second consumer picks up a message still being processed, so you get duplicate work.
> - Too long: after a crash, the retry is delayed.
>
> Set it above the realistic maximum processing time, and for variable jobs extend it with a heartbeat:
>
> ```bash
> aws sqs change-message-visibility --queue-url "$Q" \
>   --receipt-handle "$RH" --visibility-timeout 300
> ```
>
> Each receive increments `ApproximateReceiveCount`, which the redrive policy compares with `maxReceiveCount`. Use long polling (up to 20 seconds) to avoid paying for empty receives.
>
> Standard queues can deliver duplicates even with a correct timeout, so idempotency is still required.
>
> **Follow-up:** *One message in a batch fails in a Lambda consumer. What happens?* — By default the whole batch returns. Enable partial batch responses to retry only the failures.

> [!question]- 16. What is the difference between SQS standard and FIFO queues?
> Standard queues give very high throughput, at-least-once delivery and best-effort ordering. FIFO queues preserve order per `MessageGroupId` and deduplicate sends.
>
> - **Ordering**: messages in one group are delivered in order, and later ones wait while earlier ones are in flight. Different groups run in parallel.
> - **Deduplication**: a repeated `MessageDeduplicationId` (or content hash) within a 5-minute window is accepted but not delivered again.
> - **Throughput**: without high-throughput mode, 300 API calls per second per action, or 3,000 messages with batching. High-throughput mode raises this a lot, provided there are many groups.
>
> The group ID is both the ordering scope and the parallelism unit. Two groups means at most two ordered lanes, however many consumers you add.
>
> FIFO deduplication is not end-to-end exactly-once: a consumer that does the work and dies before deleting the message will see it again.
>
> **Follow-up:** *What does a failing message do in a group?* — It blocks that group until it succeeds or moves to the DLQ.

> [!question]- 17. What backpressure strategies exist when consumers cannot keep up?
> Decide explicitly what happens to the excess; otherwise memory or disk decides for you.
>
> | Strategy | Mechanism | Cost |
> |---|---|---|
> | Bounded buffer | Producer blocks or gets an error when full | Pressure moves upstream |
> | Load shedding | Drop low-priority messages past a threshold | Data loss by design |
> | Producer rate limiting | Cap input to the sustainable rate | Callers are throttled |
> | Scale consumers | More instances and partitions | Only if work is parallel and downstream can take it |
>
> A durable broker is itself a large buffer, which buys time but not capacity.
>
> Before adding consumers, find the bottleneck. If it is a database, more consumers add connections and make it worse; batching or faster writes help more.
>
> Protect the producer too: decide whether it blocks, fails the request or writes to an outbox when the broker refuses writes.
>
> **Follow-up:** *Which would you use for telemetry versus orders?* — Telemetry can be sampled or shed. Orders must be throttled or buffered durably, never dropped.

> [!question]- 18. Why is an unbounded in-memory buffer dangerous?
> It hides the overload until the process runs out of memory, and then you lose everything in the buffer, not just the overflow.
>
> The sequence is: consumption falls behind, the buffer grows, GC pressure slows processing further, latency climbs, and finally the process is OOM-killed. If messages were acknowledged when they entered the buffer, they are gone for good.
>
> The fix:
>
> - Bound the buffer and block, or reject, when full.
> - Stop pulling from the broker while the workers are busy: RabbitMQ prefetch, or `pause()`/`resume()` on a Kafka consumer while you keep calling `poll()`.
> - Acknowledge or commit only after processing.
> - Export buffer utilisation as a metric and alert before it is full.
>
> Backpressure is a useful signal. A producer that sees errors now is far better than silent loss later.
>
> **Follow-up:** *Why keep polling while paused in Kafka?* — Otherwise `max.poll.interval.ms` expires, the consumer is removed and the group rebalances.

> [!question]- 19. What is a hot partition and how do you detect it?
> One partition receiving much more than its share, so it caps throughput while the others are idle. The usual cause is a skewed or low-cardinality key: a boolean, a country code, or one huge tenant.
>
> With a boolean key on 12 partitions, at most 2 partitions ever get data.
>
> Detection:
>
> - Lag growing on one or two partitions only.
> - Uneven bytes-in or log size per partition.
> - One consumer at high CPU, the rest idle.
>
> ```bash
> kafka-consumer-groups.sh --describe --group my-group \
>   --bootstrap-server localhost:9092
> ```
>
> Fix by choosing a higher-cardinality key that still matches the ordering requirement, or by splitting the one heavy key into bounded sub-keys. Adding consumers does not help, because a partition goes to only one of them.
>
> **Follow-up:** *Is uneven lag always a key problem?* — No. It can be a slow host, a poison record or a slow dependency reached only by that data.

> [!question]- 20. Why do streams need stricter schema management than REST APIs?
> Because producer and consumer are decoupled in time. In a synchronous call, a breaking change fails at once and the caller sees an error. In a stream, the producer gets a successful write, and a consumer may crash hours or weeks later.
>
> - The producer often does not know who consumes.
> - Old records stay in the log, so new code must still read them.
> - Old consumers will receive new records.
> - There is no handshake at read time.
>
> So compatibility has to be checked **before** publication: in CI, and by a schema registry that refuses incompatible versions.
>
> Without it, the typical failure is a deserialization error or a silently `null` field far away from the change that caused it.
>
> Structural checks do not catch changes of meaning. Switching `amount` from dollars to cents passes every registry. Encode units in names and treat such changes as a new field or topic.
>
> **Follow-up:** *How do you ship a truly breaking change?* — Publish to a new versioned topic, run both during migration, then retire the old one.

> [!question]- 21. What does a schema registry do, step by step?
> It stores versioned schemas, gives each an ID, and enforces a compatibility rule when a new version is registered.
>
> 1. The producer's serializer (or CI) submits the schema under a subject such as `order-events-value`.
> 2. The registry compares it with earlier versions according to the compatibility mode.
> 3. Compatible: it returns an ID. Incompatible: HTTP 409 and the publish fails.
> 4. The message is sent with the schema ID, not the schema. In the common Confluent format that is one magic byte plus a 4-byte ID.
> 5. The consumer reads the ID, fetches the schema once, caches it and decodes.
>
> ```bash
> curl -X POST -H "Content-Type: application/vnd.schemaregistry.v1+json" \
>   --data @schema.json \
>   http://schema-registry:8081/compatibility/subjects/order-events-value/versions/latest
> # {"is_compatible": false}
> ```
>
> In production, disable auto-registration in producers and register from the pipeline.
>
> The registry is not a filter on the broker: a producer that skips the serializer can still write bad bytes unless broker-side validation is enabled.
>
> **Follow-up:** *Registry outage impact?* — Cached schemas keep working; new IDs and uncached lookups fail.

> [!question]- 22. Explain backward, forward and full compatibility.
> They say which reader must cope with which data.
>
> | Mode | Guarantee | Allowed (Avro) | Upgrade first |
> |---|---|---|---|
> | Backward | New reader reads old data | Delete fields; add fields that have a default | Consumers |
> | Forward | Old reader reads new data | Add fields; delete fields that had a default | Producers |
> | Full | Both | Add or delete only fields with defaults | Either |
>
> Why: in backward mode a new reader meeting old data needs a default for any field the data lacks. In forward mode an old reader needs a default for any field the new data no longer has. Extra fields are simply ignored.
>
> Backward is the default in Confluent's registry, largely because it lets a consumer rewind and read older data with the new schema.
>
> The plain modes compare only with the previous version. `BACKWARD_TRANSITIVE` and the other transitive modes compare with all versions, which matters if the topic holds data from several.
>
> **Follow-up:** *Which mode for a topic with long retention and many teams?* — Full transitive: strictest, but safe in any upgrade order.

> [!question]- 23. Why use Avro or Protobuf rather than plain JSON?
> They give you a schema, typed fields, compact binary encoding and defined evolution rules. Plain JSON accepts any shape, so problems appear at runtime in the consumer.
>
> ```json
> {"type": "record", "name": "OrderEvent", "fields": [
>   {"name": "order_id", "type": "string"},
>   {"name": "amount_cents", "type": "long"},
>   {"name": "currency", "type": "string", "default": "USD"}
> ]}
> ```
>
> - **Avro**: the reader needs the writer's schema; fields are matched by name; defaults drive compatibility.
> - **Protobuf**: fields are identified by tag numbers. Never reuse or renumber a tag; mark removed ones `reserved`.
> - **JSON with JSON Schema**: human-readable and can be registry-enforced, but larger on the wire.
>
> The trade-off is tooling: binary messages are harder to inspect and need code or a registry-aware console consumer.
>
> **Follow-up:** *Is adding an Avro field always safe?* — Only with a default, if new readers must read old data.

> [!question]- 24. What is Change Data Capture and what are the main approaches?
> CDC turns inserts, updates and deletes in a database into a stream of events for other systems.
>
> | Approach | How | Deletes | Source cost |
> |---|---|---|---|
> | Polling | `WHERE updated_at > :last` | Missed, unless soft delete | Repeated queries |
> | Triggers | Write to a change table | Yes | Extra write inside every transaction |
> | Log-based | Read WAL or binlog | Yes | Low |
>
> Log-based is normally preferred, for example Debezium on PostgreSQL logical replication or MySQL row-based binlog: no query load, complete change history, commit order, no application changes.
>
> It is not free: it needs log settings and privileges, logical decoding uses CPU, schema changes need care, and a stalled reader affects log retention.
>
> Polling also misses intermediate states between polls, and can skip rows whose transaction commits late with an older timestamp.
>
> Typical uses: cache invalidation, search index sync, warehouse loading and the outbox pattern.
>
> **Follow-up:** *How is the first load done?* — A consistent snapshot, then streaming from the matching log position.

> [!question]- 25. What is the dual-write problem and how does the outbox pattern solve it?
> Writing to a database and then publishing to a broker is two operations with no shared transaction. The commit can succeed and the publish fail, or the event can go out and the transaction roll back.
>
> With an **outbox**, you write the event into a table in the same transaction as the business data. A relay, either CDC or a poller, publishes committed outbox rows.
>
> ```sql
> BEGIN;
> INSERT INTO orders (id, customer_id, amount_cents) VALUES (42, 7, 19999);
> INSERT INTO outbox (aggregate_id, event_type, payload)
>   VALUES (42, 'OrderPlaced', '{"order_id":42,"amount_cents":19999}');
> COMMIT;
> ```
>
> Both rows commit or neither does, so no event exists for a rolled-back order.
>
> Publication is at-least-once: the relay can crash after publishing and before recording its position. Give each event an ID and deduplicate in consumers. Use `aggregate_id` as the message key to keep per-entity order, and purge old outbox rows.
>
> **Follow-up:** *Why not publish inside the DB transaction?* — The broker is not part of it; a later rollback cannot unsend the message.

> [!question]- 26. Kinesis versus Kafka: what are the main differences?
> Both are partitioned, retained logs. The differences are ownership, limits, scaling and retention.
>
> | | Kinesis | Kafka |
> |---|---|---|
> | Unit | Shard | Partition |
> | Operations | AWS runs it | You run it, or a managed provider partly does |
> | Per-unit limit | 1 MB/s or 1,000 records/s in; 2 MB/s out | Set by hardware and configuration |
> | Over the limit | `ProvisionedThroughputExceededException` | Latency and degradation, or configured quotas |
> | Scaling | Split/merge shards, or on-demand | Add partitions, never remove |
> | Retention | 24 h default, up to 365 days | Configurable; 7 days by default |
>
> Kinesis suits an AWS team that wants no cluster to operate. Kafka suits teams that need its ecosystem (Connect, compaction, transactions), portability, or cheaper sustained high volume.
>
> Shared read throughput on a shard is divided among consumers; enhanced fan-out gives each registered consumer its own 2 MB/s per shard.
>
> **Follow-up:** *What does KCL do?* — It assigns shards to workers, stores checkpoints in DynamoDB and handles resharding.

## Deep

> [!question]- 27. How do you choose a partition key?
> Find the narrowest unit that really needs ordering, then check that it has enough distinct values and reasonably even volume.
>
> | Key | Ordering | Distribution |
> |---|---|---|
> | Boolean or region | Broad | Very skewed |
> | `customer_id` | Per customer | Skewed by large customers |
> | `order_id` | Per order | Good |
> | Random UUID per message | None for related events | Excellent |
>
> The two extremes fail in opposite ways: low cardinality creates hot partitions, a unique-per-message key destroys ordering.
>
> Common mistake: keying by an auto-generated message ID. Load looks perfect and the team believes ordering is solved.
>
> Also consider what consumers need locally: if one aggregates per customer, keying by order spreads a customer across instances, so you may need to repartition downstream.
>
> And plan the partition count early, since changing it remaps keys.
>
> **Follow-up:** *No ordering need at all?* — Send no key and let the producer's partitioner balance and batch.

> [!question]- 28. Orders must be processed in sequence, but one enterprise customer produces 15% of them. Which key?
> Key by `order_id`. The requirement is that `OrderPlaced`, `PaymentAuthorized` and `OrderShipped` for **one order** stay in order. Nothing says all of a customer's orders must be ordered against each other.
>
> - `customer_id`: ordering holds, but the big customer's whole volume goes to one partition.
> - Random UUID per event: even load, but `OrderShipped` can be processed before `OrderPlaced`.
> - `order_id`: events of one order share a partition, and the big customer's orders spread over all partitions.
>
> If a composite key such as `customer_id:order_id` is used, it is hashed as a whole, so it spreads much like `order_id` while keeping the customer visible in the key.
>
> Then check the rest of the pipeline: a consumer that processes a partition with several threads must still serialise per order, and a retry topic must not let a later event overtake a failed one.
>
> **Follow-up:** *What if the business does require per-customer order?* — Then that customer is inherently serial. Make processing faster or give them a dedicated topic; you cannot split them without giving up the guarantee.

> [!question]- 29. What happens to ordering when you add partitions to a Kafka topic?
> Keyed routing changes. The partition is derived from `hash(key)` modulo the partition count, so many keys map somewhere else after the increase. Existing records do not move.
>
> A key's old events sit in partition 3 while new ones go to partition 9. Two different consumers can then process them concurrently, and the newer may be applied first.
>
> Kafka only allows increases:
>
> ```bash
> kafka-topics.sh --alter --topic order-events --partitions 12 \
>   --bootstrap-server localhost:9092
> ```
>
> It also breaks co-partitioning for stream joins and changes where compacted keys live.
>
> Safer options:
>
> - Over-provision partitions moderately at creation.
> - Create a new topic with the new count, and cut over: stop producers, drain the old topic, switch consumers, then resume.
> - Accept it if nothing depends on key order.
>
> **Follow-up:** *Do consumers get the new partitions at once?* — After a metadata refresh and rebalance. A new group starting at `latest` can miss records written to a new partition before assignment.

> [!question]- 30. How does resharding work in Kinesis, and is it safer than adding Kafka partitions?
> In provisioned mode you split one shard into two, or merge two adjacent shards, while the stream stays writable. Each shard owns a contiguous hash-key range, so a split only divides that range.
>
> ```bash
> # midpoint of shard 3's range in an evenly split 8-shard stream
> aws kinesis split-shard --stream-name order-events \
>   --shard-to-split shardId-000000000003 \
>   --new-starting-hash-key 148873535527910577765226390751398592512
> ```
>
> The parent shard is closed for writes but remains readable until its data expires.
>
> A key does move from the parent to one child, so order is preserved only if the consumer finishes the parent before starting the child. KCL does this from the shard lineage. A hand-written consumer must do it itself.
>
> That is safer than Kafka's modulo remap, where there is no lineage and only the affected range is not isolated: keys can move between any partitions.
>
> Limits: resharding takes time, has quotas, and does not help a single hot partition key, which always lands in one shard.
>
> **Follow-up:** *Fix for a hot key in Kinesis?* — Change the key design, for example bounded suffixes, accepting weaker ordering.

> [!question]- 31. When is Kinesis on-demand better than provisioned, and what are its limits?
> On-demand suits spiky or unknown traffic and teams that do not want to manage shard counts. Provisioned is usually cheaper for steady, predictable load that keeps shards well used.
>
> ```bash
> aws kinesis create-stream --stream-name order-events \
>   --stream-mode-details StreamMode=ON_DEMAND
> ```
>
> On-demand is not infinite. It scales from the observed peak of the last 30 days and accommodates roughly double that peak. A jump of more than 2x within about 15 minutes can still be throttled.
>
> So:
>
> - Producers need retries with backoff and jitter, and a bounded local buffer.
> - For a known event such as a sale, pre-scale: switch to provisioned with enough shards, or warm the stream where supported.
> - Watch `WriteProvisionedThroughputExceeded` and consumer `IteratorAgeMilliseconds`.
>
> Neither mode fixes a hot key, since one key maps to one shard. Check current pricing and quotas before deciding; both change.
>
> **Follow-up:** *`PutRecords` returns 200. All stored?* — Not necessarily. Check `FailedRecordCount` and retry the failed entries.

> [!question]- 32. How does Apache Pulsar's architecture differ from Kafka's?
> Pulsar separates serving from storage. **Brokers** handle clients but keep no durable data; **BookKeeper** nodes, called bookies, store it. A Kafka broker does both and owns partition logs on its own disks.
>
> A Pulsar topic (or partition) is a *managed ledger*: a sequence of BookKeeper ledgers replicated across bookies, controlled by:
>
> - **Ensemble size**: how many bookies the ledger is striped over.
> - **Write quorum**: copies of each entry.
> - **Ack quorum**: acknowledgments needed before success.
>
> "Stateless broker" means no durable state is lost if it dies. It still caches recent entries and tracks subscriptions in memory.
>
> Metadata lives in ZooKeeper or another supported metadata store.
>
> The benefit is scaling and recovering brokers without copying data, and adding storage independently. The cost is another distributed system to operate, more network hops and a smaller ecosystem.
>
> Kafka's tiered storage narrows the gap for old data, although brokers still own recent segments.
>
> **Follow-up:** *Pulsar's subscription types?* — Exclusive, failover, shared and key-shared, covering both stream and queue behaviour.

> [!question]- 33. Compare broker failure handling in Kafka and Pulsar.
> In Kafka, a new leader is elected from the in-sync replicas, which already hold the data. Recovery of service is quick. Restoring full redundancy means copying partition data to another broker if the failed one does not return, and that time grows with data size.
>
> In Pulsar, the failed broker had no durable data. Its topics are reassigned to other brokers. The new owner fences the old ledger, recovers its last entries and opens a new ledger for writes. No bulk data moves.
>
> | Step | Kafka | Pulsar |
> |---|---|---|
> | Serve again | Leader election | Ownership transfer |
> | Restore redundancy | Re-replicate partitions | Not a broker task |
> | Add capacity | Reassign and copy partitions | Rebalance topic ownership |
>
> Pulsar still has to handle **bookie** failure: under-replicated ledger fragments are re-replicated, so the data-movement cost exists, in a different layer.
>
> Fencing matters: it prevents the old broker, if it is only partitioned away, from continuing to write.
>
> **Follow-up:** *Where does Pulsar's advantage matter most?* — Frequent broker scaling and large retained topics.

> [!question]- 34. How does multi-tenancy differ between Pulsar and Kafka?
> Pulsar has it in the resource model. Kafka leaves you to build it from conventions.
>
> ```
> persistent://my-tenant/my-namespace/order-events
> ```
>
> A **tenant** is the administrative boundary; a **namespace** groups topics and carries retention, quotas, replication and permissions.
>
> ```bash
> pulsar-admin tenants create my-tenant --admin-roles my-tenant-admin
> pulsar-admin namespaces create my-tenant/my-namespace
> pulsar-admin namespaces set-retention my-tenant/my-namespace --size 10G --time 7d
> ```
>
> In Kafka you combine topic name prefixes, prefixed ACLs and client or user quotas, and apply topic settings one by one, normally through infrastructure-as-code or an operator.
>
> Kafka can be run multi-tenant perfectly well. The difference is how much you must design and enforce yourself.
>
> Neither gives hard isolation by itself: tenants still share disks, network and metadata, so noisy neighbours need quotas, monitoring and sometimes dedicated clusters.
>
> **Follow-up:** *First Kafka guardrail you would add?* — Disable automatic topic creation and enforce naming, ACLs and quotas from code.

> [!question]- 35. What do `acks` and `min.insync.replicas` give you?
> They define when a write counts as successful.
>
> | `acks` | Producer waits for | Loss window |
> |---|---|---|
> | 0 | Nothing | Any failure |
> | 1 | Leader only | Leader dies before followers copy |
> | all | All current in-sync replicas | Smallest |
>
> `acks=all` alone is not enough: if the ISR shrinks to just the leader, "all" means one copy. `min.insync.replicas` sets the floor, and below it writes are rejected.
>
> ```properties
> # topic
> min.insync.replicas=2
> # producer
> acks=all
> enable.idempotence=true
> ```
>
> With replication factor 3 and minimum 2, one broker can fail and writes continue; with two replicas out of sync, producers get errors. That is a deliberate choice of durability over availability, so producers need a plan for those errors.
>
> Also keep unclean leader election disabled, or a stale replica can become leader and discard data.
>
> **Follow-up:** *Why not minimum 3 of 3?* — Any single broker restart would stop writes.

> [!question]- 36. When should a consumer commit its offset?
> After the work is durably done. Committing earlier gives at-most-once; committing later gives at-least-once.
>
> ```java
> ConsumerRecords<String, String> records = consumer.poll(Duration.ofMillis(100));
> for (ConsumerRecord<String, String> r : records) {
>     process(r);          // must be idempotent
> }
> consumer.commitSync();   // after the batch succeeds
> ```
>
> Auto-commit (`enable.auto.commit=true`) commits from within the client on a timer. With simple synchronous processing in the poll loop it is still roughly at-least-once. It loses data when records are handed to another thread and the next `poll()` commits them before they finish.
>
> On errors, do not just skip: if you catch an exception and keep polling, a later commit passes the failed record. Retry, seek back, or publish it to a DLQ first.
>
> Committing per record is safest and slow; per batch is the usual compromise, with more duplicates after a crash. Offsets are stored in the internal `__consumer_offsets` topic.
>
> **Follow-up:** *Rebalance in the middle of a batch?* — Commit in the revocation callback, and expect duplicates anyway.

> [!question]- 37. What triggers a consumer group rebalance and how do you reduce the disruption?
> Membership or subscription changes: a consumer joins or leaves, misses heartbeats past `session.timeout.ms`, takes longer than `max.poll.interval.ms` between polls, or the partition count changes.
>
> With eager rebalancing, every member gives up all partitions and processing stops until reassignment.
>
> To reduce impact:
>
> - **Cooperative sticky** assignment: only the partitions that move are paused.
> - **Static membership** (`group.instance.id`): a quick restart does not trigger a rebalance.
> - Keep per-poll work small: lower `max.poll.records`.
> - Shut down cleanly with `close()`.
> - Avoid aggressive autoscaling that keeps changing membership.
>
> ```properties
> partition.assignment.strategy=org.apache.kafka.clients.consumer.CooperativeStickyAssignor
> ```
>
> Newer Kafka versions also offer a redesigned, broker-driven group protocol that makes rebalances more incremental.
>
> **Follow-up:** *Heartbeats or poll interval for slow processing?* — Poll interval. Heartbeats come from a background thread, so a busy consumer still looks alive until that limit.

> [!question]- 38. How do you design retries without breaking ordering or blocking the queue?
> Separate transient failures from permanent ones first.
>
> - **Permanent** (bad payload, validation error): send straight to the DLQ.
> - **Transient** (timeout, dependency down): retry with exponential backoff, jitter and a limit.
>
> Then choose what matters more:
>
> | Approach | Ordering | Throughput |
> |---|---|---|
> | Retry in place (pause the partition) | Preserved | Everything behind waits |
> | Retry topic or delay queue | Broken for that key | Others continue |
> | Park the key | Preserved per key | Others continue, more state |
>
> Parking means: once a record for order 42 fails, divert all later records for order 42 too, until it is resolved.
>
> If a whole dependency is down, do not push millions of messages into the DLQ. Stop consuming with a circuit breaker and resume when it recovers; the broker holds the backlog.
>
> Watch Kafka's `max.poll.interval.ms` when retrying in place.
>
> **Follow-up:** *Why jitter?* — Without it, all consumers retry together and knock the recovering dependency over again.

> [!question]- 39. Why can an idle replication slot take down a PostgreSQL primary?
> A slot guarantees that its consumer can resume, so PostgreSQL keeps all WAL the slot still needs. If the CDC connector is stopped or forgotten, WAL accumulates until the disk fills and writes stop.
>
> ```sql
> SELECT slot_name, active,
>        pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained
> FROM pg_replication_slots;
> ```
>
> Prevention:
>
> - Alert on retained WAL size and inactive slots, plus free disk.
> - Set `max_slot_wal_keep_size` (PostgreSQL 13+). It protects the primary, but an overrun slot is invalidated and CDC needs a new snapshot.
> - Make slot removal part of decommissioning: `SELECT pg_drop_replication_slot('debezium_slot');`
>
> A subtle variant: the connector is healthy, but its captured tables are quiet while other databases on the same instance are busy, so the confirmed position never advances. Debezium heartbeats address this.
>
> **Follow-up:** *Safe to drop the slot during an incident?* — It frees WAL, but changes not yet consumed are lost to CDC, so plan a resnapshot or backfill.

> [!question]- 40. How do you evolve a schema to remove a required field safely?
> Check who reads it, then make it optional before removing it.
>
> The risk is that old readers require the field. In Avro, deleting a field without a default **passes** a `BACKWARD` check, because new readers can ignore it in old data. It fails `FORWARD` and `FULL`. So a subject left on `BACKWARD` will not protect consumers that have not upgraded.
>
> Safe sequence:
>
> 1. Add a default to the field and register that version.
> 2. Upgrade all consumers to a schema that has the default, or no longer uses the field.
> 3. Verify usage: code search, consumer owners, lineage. Metrics alone rarely prove a field is unread.
> 4. Remove the field from the producer's schema.
>
> Enforce `FULL` or `FULL_TRANSITIVE` if consumers upgrade on their own schedule, and run the compatibility check in CI so it fails the merge, not the deploy.
>
> Remember retained and replayed data: any consumer must still decode versions already in the log.
>
> **Follow-up:** *Protobuf equivalent?* — Delete the field and mark its number and name `reserved`.

> [!question]- 41. How does Debezium-based outbox publishing keep events ordered and deduplicable?
> The connector reads the log in commit order, and the outbox event router turns each inserted row into a clean message.
>
> - The **aggregate ID** becomes the message key, so all events of one order go to one partition.
> - The **event ID** travels as a header, for consumer deduplication.
> - The event type and aggregate type select headers and the destination topic.
>
> So consumers see a domain event, not a raw table-change record with internal columns. The table structure can change without breaking them.
>
> Ordering is per aggregate only. Events for different orders have no guaranteed relative order, and concurrent transactions are seen in commit order.
>
> After a connector restart some events can be published again, so deduplicate on event ID.
>
> Cleanup: since the connector reads the log, rows can be deleted soon after insert, even in the same transaction, or old table partitions can be dropped. Configure the router to ignore delete events.
>
> **Follow-up:** *Outbox or CDC on business tables?* — Outbox for a stable domain contract; raw CDC for replication and analytics.

## Scenario

> [!question]- 42. Consumer lag is growing steadily. How do you investigate?
> 1. **Scope it**: which group, topic and partitions?
>
> ```bash
> kafka-consumer-groups.sh --describe --group my-group \
>   --bootstrap-server localhost:9092
> ```
>
> 2. **Compare rates**: did production rise, or consumption fall? Check deploys and traffic at the start time.
> 3. **Read the pattern**:
>    - All partitions: consumers or a shared dependency are too slow.
>    - One partition: hot key, poison record or bad instance. An offset that never moves suggests stuck; a slow-moving one suggests overload.
>    - Unassigned or changing owners: crashes or rebalances.
> 4. **Look inside the consumer**: processing time per record, dependency latency, GC, CPU throttling, errors.
> 5. **Check the retention deadline**: how long until unprocessed data expires? If close, extend retention first.
> 6. **Fix**: repair the dependency, batch writes, scale consumers up to the partition count, or isolate the bad record.
> 7. **Prevent**: alert on lag in time units, load-test the consumer, keep headroom to drain a backlog.
>
> Do not reset offsets to "clear" lag; that discards data.
>
> **Follow-up:** *Estimate catch-up time?* — Backlog divided by (consume rate minus produce rate).

> [!question]- 43. Your group is in a rebalance storm. What do you do?
> 1. **Confirm**: group state keeps returning to rebalancing, lag grows, logs show members leaving and rejoining.
>
> ```bash
> kafka-consumer-groups.sh --describe --group my-group --state \
>   --bootstrap-server localhost:9092
> ```
>
> 2. **Find why members leave**:
>    - "max.poll.interval.ms exceeded": processing a batch takes too long.
>    - Session timeout or missed heartbeats: long GC pauses, CPU throttling, network.
>    - Pod restarts: OOM kills or a failing liveness probe.
>    - Autoscaler changing replica count on lag.
> 3. **Fix the cause**: lower `max.poll.records`, speed up or add timeouts to downstream calls, raise the relevant interval, fix memory and CPU limits, stabilise autoscaling.
> 4. **Reduce cost**: cooperative sticky assignor and static membership.
>
> The feedback loop is that rebalances cause duplicate reprocessing and backlog, which make batches bigger and slower, which triggers more rebalances.
>
> Raising timeouts blindly hides real death detection, so change the one that matches the evidence.
>
> **Follow-up:** *Switching assignors live?* — Follow the documented two-step rolling upgrade so old and new members stay compatible.

> [!question]- 44. Customers were charged twice. Walk through your response.
> 1. **Contain**: pause the payment consumer or disable the failing path. The broker keeps the backlog.
> 2. **Measure impact**: find payments sharing an order or idempotency key. Start remediation and refunds with the business owners.
> 3. **Locate the duplication**:
>    - Same event ID processed twice: redelivery. Check for rebalances, crashes before commit, visibility timeout shorter than processing, offset resets, DLQ redrive.
>    - Two different message IDs for one order: the producer or an upstream client sent it twice.
>    - One consumption but two provider calls: a retry after a timeout without an idempotency key.
> 4. **Fix**: unique constraint on the business key in the same transaction as the record; pass an idempotency key to the provider; treat timeouts as "unknown" and query before retrying.
> 5. **Test** by delivering the same event twice concurrently, and by killing the consumer after the call and before the ack.
> 6. **Prevent**: reconciliation job, alert on duplicate attempts.
>
> Redelivery is normal behaviour. The defect is a consumer that could not tolerate it.
>
> **Follow-up:** *Is enabling Kafka exactly-once enough?* — No, the provider call is outside the Kafka transaction.

> [!question]- 45. Messages have been piling up in a DLQ for two weeks. What now?
> 1. **Secure them**: check DLQ retention. In SQS standard queues, expiry counts from the original enqueue time, so messages may be close to deletion. Extend retention or copy them out.
> 2. **Sample without destroying**: read errors, payloads and timestamps. Note that receiving from SQS hides messages temporarily and raises receive counts.
> 3. **Group by cause**: bad schema, code bug, dependency outage, missing reference data.
> 4. **Decide per group**: replay, repair then replay, or discard with the data owner's approval.
> 5. **Fix the cause first**, or they just come back.
> 6. **Replay safely**: small batch, rate limited, verify, then the rest.
>
> ```bash
> aws sqs start-message-move-task --source-arn "$DLQ_ARN" \
>   --max-number-of-messages-per-second 10
> ```
>
> Two-week-old events can be stale: a later update may already be applied. Use version checks so replay does not overwrite newer state.
>
> 7. **Prevent**: alert on DLQ depth and oldest age, set DLQ retention longer than the source, assign an owner, write a runbook.
>
> **Follow-up:** *Does redrive keep order?* — No. Order-sensitive data may need to be rebuilt from the source of truth.

> [!question]- 46. One message keeps failing and everything behind it is stuck. What do you do?
> This is a poison message blocking an ordered partition or message group.
>
> 1. **Identify it**: the committed offset is not moving, and logs show the same offset and exception repeating.
> 2. **Inspect it** without committing:
>
> ```bash
> kafka-console-consumer.sh --topic order-events --partition 3 --offset 12345 \
>   --max-messages 1 --bootstrap-server localhost:9092
> ```
>
> 3. **Classify**: malformed data or a code bug, versus a dependency failure that only looks like one.
> 4. **Unblock**: preferably deploy a consumer that routes it to a DLQ and commits. If you must skip manually, stop the group, save the record, preview and then apply:
>
> ```bash
> kafka-consumer-groups.sh --bootstrap-server localhost:9092 --group my-group \
>   --topic order-events:3 --reset-offsets --shift-by 1 --dry-run
> ```
>
> Use `--execute` only after checking the output and confirming the current offset.
>
> 5. **Reconcile** related later events for the same key.
> 6. **Prevent**: bounded retries, DLQ, schema enforcement.
>
> **Follow-up:** *Risk of a deserialization error?* — It can fail inside `poll()` before your handler, so configure an error-handling deserializer.

> [!question]- 47. After a schema change, a downstream consumer started failing. Handle it.
> 1. **Contain**: stop the producer rollout or roll back to the old schema. Stop the consumer from skipping or committing past failures.
> 2. **Identify**: compare the schema ID in a failing record with the previous version.
> 3. **Remember the log**: rollback does not remove bad records already written. The consumer must handle them: deploy a tolerant reader, or divert them to a DLQ and backfill later.
> 4. **Find why it got through**:
>    - Compatibility set to `NONE` or the wrong direction.
>    - Only checked against the latest version, not all.
>    - Producer bypassed the registry or used raw JSON.
>    - Structurally compatible but semantically changed (units, meaning).
>    - Consumer's generated code was stricter than the schema.
> 5. **Recover**: reprocess from the offset before the first bad record, relying on idempotency.
> 6. **Prevent**: compatibility check in CI, auto-registration off, `FULL_TRANSITIVE` for shared topics, consumer contract tests, named owners.
>
> Under `BACKWARD` mode, consumers are expected to upgrade first. A producer deploying first can legally break them.
>
> **Follow-up:** *Truly incompatible change needed?* — New topic version with a migration window.

> [!question]- 48. Orders exist in the database but fulfilment never received some of them. Why?
> The likeliest design flaw is a dual write: commit, then publish, with the publish failing or the process dying between them.
>
> 1. **Quantify**: compare order IDs in the database with events in the topic for the window.
> 2. **Trace the path**:
>    - Never published: producer errors, ignored send callbacks, exit without `flush()`, crash after commit.
>    - Published but not processed: lag, DLQ, offset committed early, retention expiry, filtering bug.
>    - Published to a wrong topic or environment.
> 3. **Recover**: republish missing events from the database with stable event IDs, so consumers deduplicate.
> 4. **Fix**: transactional outbox with a CDC relay; `acks=all` with idempotence; handle send failures.
> 5. **Prevent**: a reconciliation job and alerts on relay lag or unpublished outbox age.
>
> If an outbox already exists, check that the relay is running, its slot position, and whether cleanup removed rows before they were read. A polling relay that tracks "last ID seen" can skip rows that commit late.
>
> **Follow-up:** *Can a distributed transaction solve it?* — Rarely practical across a database and broker; the outbox avoids needing one.

> [!question]- 49. A Kinesis producer is throttled although total traffic is below the stream's capacity. Why?
> Limits are per shard, so one shard can be full while the average is low.
>
> 1. **Check** `WriteProvisionedThroughputExceeded` and enable shard-level metrics to find the hot shard.
> 2. **Check both limits**: 1 MB/s **and** 1,000 records/s. Small records hit the count limit first. For example, 15,000 records/s of 800 bytes is 12 MB/s but needs at least 15 shards, not 12.
> 3. **Check the partition key**: low cardinality or a dominant tenant concentrates writes.
> 4. **Check burstiness**: per-second spikes hide in one-minute averages.
> 5. **Fix**:
>    - Better key, keeping only the ordering you need.
>    - Split the hot shard, which does not help a single hot key.
>    - Aggregate small records (KPL).
>    - Backoff with jitter; retry failed entries from `PutRecords`.
> 6. **Prevent**: size for peak with headroom, load-test with realistic keys.
>
> If the errors are on reads, look at the shared 2 MB/s and 5 `GetRecords` calls per second per shard, and consider enhanced fan-out.
>
> **Follow-up:** *Do retries preserve order?* — `PutRecords` does not guarantee it, so strict order needs sequential `PutRecord` per key.

> [!question]- 50. Design ingestion for 15,000 click events per second of 800 bytes, with 3x sale spikes, fraud scoring and a warehouse loader.
> **Numbers**: 12 MB/s sustained, 36 MB/s and 45,000 records/s at peak.
>
> **Model**: a stream, because two independent consumers read the same data and replay is useful.
>
> **Kinesis**: the record limit dominates: at least 15 shards at baseline and 45 at peak, plus headroom. On-demand reduces management, but a sudden 3x jump above its recent peak can be throttled, so pre-scale for planned sales or aggregate records.
>
> **Kafka**: a good fit if the team already runs it or needs long retention. Partition count comes from measured per-consumer throughput and future peak.
>
> **Design**:
>
> - Key by session or user ID, based on what fraud scoring must order.
> - Bounded buffering and retry at the ingestion edge.
> - Separate consumer groups or applications; the warehouse loader batches and may lag without affecting fraud.
> - Schema with compatibility checks, event ID for deduplication.
> - Retention long enough to survive a weekend outage.
> - Alerts on lag in seconds, throttling, hot partitions and DLQ.
>
> **Follow-up:** *Fraud must block a transaction in real time?* — Use a synchronous scoring call for the decision; the stream feeds features and analysis.

> [!question]- 51. The broker is unavailable for ten minutes. What should happen to the system?
> That behaviour must be designed in advance.
>
> - **Producers**: bounded retries and buffers. Kafka producers buffer in `buffer.memory`, then block up to `max.block.ms`, and records fail after `delivery.timeout.ms`. Handle those failures.
> - **Critical events**: write to an outbox so the business transaction succeeds and publication catches up later.
> - **Low-value events**: drop and count them.
> - **User-facing requests**: do not let threads pile up waiting on the broker.
> - **Consumers**: reconnect with backoff, resume from committed offsets, tolerate duplicates.
>
> After recovery, expect a surge: outbox drain and backlog hit downstream systems together, so rate limit.
>
> During the incident I would check broker health, disk, quorum and under-replicated partitions, network and DNS, certificates, and producer error rates.
>
> Prevent with replicas across zones, correct minimum in-sync settings, capacity headroom and a game day that actually takes the broker away.
>
> **Follow-up:** *Why not fall back to a direct synchronous call?* — It reintroduces coupling and can break ordering; only do it if that path is designed and tested.
