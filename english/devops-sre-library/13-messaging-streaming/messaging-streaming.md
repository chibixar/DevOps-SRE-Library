# Messaging & Streaming

> **See also:** Kafka in depth — brokers, KRaft, replication, tuning, security, troubleshooting — lives in the dedicated theme [`23-kafka/kafka.md`](../23-kafka/kafka.md). This file covers messaging concepts and the Kafka basics needed to compare it with queues.

## Table of Contents
- [Message Queues vs Event Streams](#message-queues-vs-event-streams)
- [Delivery Guarantees](#delivery-guarantees)
- [Idempotent Consumers](#idempotent-consumers)
- [Kafka Fundamentals](#kafka-fundamentals)
- [Consumer Groups](#consumer-groups)
- [RabbitMQ Fundamentals](#rabbitmq-fundamentals)
- [Kafka vs RabbitMQ vs SQS](#kafka-vs-rabbitmq-vs-sqs)
- [Dead Letter Queues](#dead-letter-queues)
- [Backpressure & Flow Control](#backpressure--flow-control)
- [Common Production Failure Patterns](#common-production-failure-patterns)

---

## Message Queues vs Event Streams

| | Message Queue (SQS, RabbitMQ) | Event Stream (Kafka, Kinesis) |
|---|---|---|
| Message lifecycle | Consumed and typically removed/acked, then gone | Retained for a configured period regardless of consumption |
| Multiple consumers | Typically one consumer processes and removes each message (competing consumers) | Multiple independent consumers can each read the full stream independently, at their own pace |
| Replay capability | Generally no (once consumed/acked, it's gone) | Yes — a consumer can re-read from any retained offset |
| Ordering guarantee | Often none, or only within a specific queue/group feature (FIFO queues) | Ordering guaranteed within a partition |
| Typical use case | Task queues, work distribution, decoupling request/response | Event sourcing, audit logs, multiple independent downstream consumers of the same event |

**Gotcha:** the distinction is often blurred in casual talk ("just use Kafka as a queue").

- **Kafka as a queue** — possible: one consumer group processes and effectively "consumes" messages.
- **Core Kafka strengths** — replay, multiple independent consumer groups reading the same data for different purposes, long retention. These are event-streaming capabilities a pure queue (SQS standard, RabbitMQ without special configuration) doesn't provide.
- **Cost of the wrong choice** — Kafka purely as a queue replacement, without needing those properties, adds operational complexity (see Kafka Fundamentals) with no benefit over a simpler, purpose-built queue.

---

## Delivery Guarantees

| Guarantee | Meaning | Risk |
|---|---|---|
| At-most-once | Message delivered 0 or 1 times, never retried on failure | Message loss |
| At-least-once | Message delivered 1 or more times, retried until acknowledged | Duplicate delivery |
| Exactly-once | Message delivered exactly 1 time, no loss, no duplication | Hardest to achieve in a truly distributed system; often "effectively-once" via at-least-once + idempotency |

**Gotcha:** strict "exactly-once" delivery is provably difficult/impossible to guarantee purely at the messaging-transport layer across an unreliable network — the Two Generals' Problem is the classic theoretical illustration.

- **How "exactly-once semantics" is really achieved** — e.g. Kafka uses an **idempotent producer** plus **transactions** that commit output records and consumed offsets atomically, read with `isolation.level=read_committed`.
- **Scope** — this covers Kafka-to-Kafka processing; external side effects still need at-least-once delivery plus **idempotent processing** on the consumer side.

> **Key insight:** transport-level guarantee vs application-level idempotency reaching an equivalent practical outcome — a frequently-tested interview nuance.

---

## Idempotent Consumers

At-least-once delivery (the most common, most practically achievable guarantee) can redeliver the same message multiple times. Consumers must be designed so processing the same message twice produces the same end state as processing it once.

```python
def process_payment(event):
    if payment_already_processed(event.idempotency_key):
        return  # already handled, safely ignore
    with db.transaction():
        record_payment(event)
        mark_processed(event.idempotency_key)
```

**Gotcha:** implement idempotency at the actual point of effect (the database write, the external API call) — not as a check at the start of processing that isn't atomic with the write.

- **Race** — two duplicate messages processed concurrently both pass the check before either has recorded completion → duplicate effects.
- **Fix** — make check-and-record atomic, e.g. a unique constraint on the idempotency key enforced by the database itself. The second concurrent attempt then fails cleanly instead of racing past the check.

---

## Kafka Fundamentals

Kafka organizes messages into **topics**, each split into **partitions** — the unit of parallelism and ordering guarantee.

```
Topic: order-events
├── Partition 0: [msg0, msg1, msg2, msg3, ...]   <- ordering guaranteed WITHIN this partition
├── Partition 1: [msg0, msg1, msg2, ...]
└── Partition 2: [msg0, msg1, ...]
```

Messages are appended to a partition's log in order and assigned a monotonically increasing **offset**; consumers track their own position (offset) in each partition independently, allowing replay (resetting to an earlier offset) or skipping ahead.

```bash
kafka-topics.sh --create --topic order-events --partitions 6 --replication-factor 3 --bootstrap-server localhost:9092
kafka-console-consumer.sh --topic order-events --from-beginning --bootstrap-server localhost:9092
kafka-consumer-groups.sh --describe --group my-consumer-group --bootstrap-server localhost:9092
```

**Gotcha:** ordering is guaranteed only **within** a partition, never across partitions of the same topic.

- **Need strict per-entity ordering** (all events for one order ID) — route that entity's events deterministically to the same partition via a partition key (e.g. hash of the order ID).
- **Left to round-robin/random assignment** — ordering for that entity is silently lost.

---

## Consumer Groups

A consumer group is a set of consumers that collectively process a topic's partitions — each partition is assigned to exactly one consumer in the group at a time.

- **Horizontal scaling** — more consumers in the group process more partitions in parallel.
- **Competing consumers** — the queue-like pattern from the comparison above.

```
Topic with 6 partitions, consumer group with 3 consumers:
Consumer A: partitions 0, 1
Consumer B: partitions 2, 3
Consumer C: partitions 4, 5
```

**Rebalancing** occurs when group membership changes (a consumer joins, leaves, misses heartbeats past `session.timeout.ms`, or goes longer than `max.poll.interval.ms` between `poll()` calls) — partitions are reassigned across the now-different set of consumers, which necessarily pauses processing briefly for affected partitions during the rebalance.

```bash
kafka-consumer-groups.sh --describe --group my-group --bootstrap-server localhost:9092
# Shows: CURRENT-OFFSET, LOG-END-OFFSET, LAG (critical operational metric — see gotcha)
```

**Gotcha:** **consumer lag** — latest produced offset minus the group's current committed offset — is the single most important operational metric of a Kafka-based system.

- **Sustained, growing lag** — consumers can't keep up with the production rate.
- **How it manifests** — unlike a queue silently growing in memory, as an ever-larger backlog of unprocessed-but-retained messages.
- **End states** — retention limits hit (older messages age out and are lost before ever being consumed), or an ever-growing processing delay for downstream consumers.
- **Action** — monitor and alert on lag actively; don't discover it after retention-based data loss has already occurred.

---

## RabbitMQ Fundamentals

RabbitMQ implements the AMQP model: producers publish to **exchanges**, which route messages to **queues** based on routing rules (direct, topic, fanout, headers exchange types), and consumers subscribe to queues.

```
Producer -> Exchange (routing logic) -> Queue(s) -> Consumer(s)
```

| Exchange type | Routing behavior |
|---|---|
| Direct | Exact routing key match |
| Topic | Pattern-based routing key match (wildcards) |
| Fanout | Broadcast to all bound queues, ignoring routing key |
| Headers | Routing based on message header attributes rather than routing key |

```bash
rabbitmqctl list_queues name messages consumers
rabbitmqctl list_exchanges name type
```

**Gotcha:** unlike Kafka partitions, RabbitMQ classic and quorum queues don't retain messages after successful consumption/acknowledgment.

- **Consequence** — a queue-based RabbitMQ system cannot replay historical messages the way Kafka can.
- **Exception** — RabbitMQ Streams (3.9+) are append-only logs with non-destructive consumption and replay, but you must declare a stream; an existing queue doesn't gain replay.
- **When it matters** — use cases that might need replay later (event sourcing, reprocessing after a bug fix), even if they don't appear to need it initially.

---

## Kafka vs RabbitMQ vs SQS

| | Kafka | RabbitMQ | SQS |
|---|---|---|---|
| Model | Distributed log, partition-based | AMQP broker, exchange/queue routing | Managed queue service |
| Replay | Yes (within retention) | Not with queues (Streams can) | No (messages deleted after processing, standard queues) |
| Ordering | Per-partition | Per-queue (if single consumer) | FIFO queues only (standard queues: no ordering guarantee) |
| Operational complexity | High (self-managed clusters, ZooKeeper/KRaft, partition management) | Moderate | Minimal (fully managed) |
| Throughput ceiling | Very high (designed for high-throughput streaming) | High, but generally lower ceiling than Kafka at extreme scale | High, but with per-message API overhead at very high throughput |
| Typical use case | Event streaming, log aggregation, multiple independent consumers | Traditional task queues, RPC-style messaging, flexible routing | Simple, managed task queues without needing self-hosted infrastructure |

**Gotcha:** choosing Kafka by default "because it's what everyone uses" — without needing replay, multiple independent consumer groups or extreme throughput — buys substantial operational complexity (partition rebalancing, consumer group coordination, broker capacity planning).

- **Often adequate instead** — a simpler managed queue (SQS), or a managed Kafka offering (MSK/Confluent Cloud) that trades complexity for cost.

> **Key insight:** drive technology choice by which specific properties are actually required, not by popularity.

---

## Dead Letter Queues

A DLQ captures messages that fail processing repeatedly (exceeding a configured retry limit) rather than retrying indefinitely or silently dropping them — preserving failed messages for investigation/reprocessing rather than losing them entirely.

```json
{
  "RedrivePolicy": {
    "deadLetterTargetArn": "arn:aws:sqs:us-east-1:123456789012:my-dlq",
    "maxReceiveCount": 5
  }
}
```

**Gotcha:** a DLQ that is configured but never monitored/alerted on gives no value beyond "at least we didn't lose the message".

- **Failure mode** — messages silently accumulate with no process to investigate and reprocess them: a slow-building, invisible data-processing failure.
- **Discovery** — often only much later, when a downstream consumer/business process notices missing data.
- **Fix** — DLQ depth is an actively monitored metric with defined triage ownership, not a passive safety net nobody checks.

---

## Backpressure & Flow Control

When consumers can't keep up with producer rate, a system needs an explicit strategy rather than unboundedly growing memory/disk usage:

| Strategy | Mechanism |
|---|---|
| Buffering with limits | Bounded queue/buffer size, producer blocks or errors once full |
| Load shedding | Drop messages (or lower-priority messages specifically) once a threshold is exceeded, rather than blocking/crashing |
| Rate limiting the producer | Explicitly slow down production rate to match sustainable consumption rate |
| Horizontal consumer scaling | Add more consumers (if the workload is parallelizable, e.g. more partitions + more consumer group members in Kafka) |

**Gotcha:** an unbounded in-memory buffer "to avoid dropping messages" is a common but dangerous anti-pattern.

- **What it does** — converts a visible, immediate backpressure signal (producer blocked/erroring) into a delayed, far worse failure.
- **Failure** — the consuming process eventually OOMs, losing not just the overflow but potentially the entire in-flight buffer — including messages that would have been processed if backpressure had been applied earlier and more gracefully.

---

## Common Production Failure Patterns

- **Consumer lag going unmonitored until data loss occurs**: see Consumer Groups gotcha above.
- **Non-idempotent consumers causing duplicate side effects**: a payment processed twice, an email sent twice — see Idempotent Consumers above for the correct mitigation pattern.
- **Hot partitions from poor key selection**: a partition key with low cardinality or skewed distribution (e.g. partitioning by a boolean flag) concentrates most messages onto one or a few partitions, creating a throughput bottleneck on those specific partitions/consumers while others sit idle — directly analogous to the database sharding hot-key problem in `12-databases-storage`.
- **Unbounded retry loops without a DLQ**: a message that can never successfully process (a permanently malformed message, a downstream dependency that's actually gone) retried indefinitely without ever reaching a dead-letter path can consume processing capacity indefinitely and potentially block ordered processing of subsequent messages in the same partition/queue.
- **Rebalance storms**: frequent, cascading consumer group rebalances (often triggered by occasionally slow processing that exceeds `max.poll.interval.ms`, so a slow-but-alive consumer leaves the group; missed heartbeats against `session.timeout.ms` are a separate trigger) cause repeated processing pauses and can create a feedback loop where rebalancing itself slows processing further, triggering more rebalances.

**Gotcha:** most of these failures are silent until a downstream symptom appears — lag, DLQ depth, per-partition throughput and rebalance rate all need alerts, not dashboards nobody watches.
