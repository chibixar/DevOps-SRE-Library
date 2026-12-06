# Messaging & Streaming — Cheatsheet

## Queue vs Stream

| | Message Queue | Event Stream |
|---|---|---|
| Lifecycle | Consumed and gone | Retained per policy |
| Multiple consumers | Competing (one processes) | Independent, each reads full stream |
| Replay | Generally no | Yes, within retention |
| Ordering | None or FIFO-queue-only | Guaranteed per-partition |

---

## Delivery Guarantees

| Guarantee | Risk |
|---|---|
| At-most-once | Message loss |
| At-least-once | Duplicate delivery |
| Exactly-once | Hard; usually = at-least-once + idempotency |

---

## Kafka vs RabbitMQ vs SQS

| | Kafka | RabbitMQ | SQS |
|---|---|---|---|
| Model | Distributed log | AMQP exchange/queue | Managed queue |
| Replay | Yes | Streams only (3.9+) | No |
| Ordering | Per-partition | Per-queue (single consumer) | FIFO queues only |
| Ops complexity | High | Moderate | Minimal (managed) |

---

## RabbitMQ Exchange Types

| Type | Routing |
|---|---|
| Direct | Exact routing key match |
| Topic | Wildcard pattern match |
| Fanout | Broadcast, ignores key |
| Headers | Match on header attributes |

---

## Backpressure Strategies

| Strategy | Mechanism |
|---|---|
| Bounded buffering | Producer blocks/errors once full |
| Load shedding | Drop (lower-priority) messages past threshold |
| Producer rate limiting | Slow production to match consumption |
| Horizontal scaling | More consumers/partitions |

---

## Commands Quick Reference

| Command | Purpose |
|---|---|
| `kafka-consumer-groups.sh --describe --group X` | Check LAG — critical metric |
| `kafka-topics.sh --create --partitions N --replication-factor R` | Create topic |
| `rabbitmqctl list_queues name messages consumers` | Queue depth/consumer count |

---

## Gotchas (one-liners)

- Kafka ordering is per-PARTITION only, never across partitions — route by key for per-entity ordering.
- Consumer lag unmonitored → silent retention-based data loss once backlog ages out.
- Idempotency check-then-write must be atomic (unique constraint) or race conditions still duplicate effects.
- RabbitMQ queues don't retain after ack — no replay (use RabbitMQ Streams for that).
- "Exactly-once" is usually at-least-once + idempotent consumer, not a true transport guarantee.
- DLQ configured but unmonitored = silent accumulating failure, not a real safety net.
- Unbounded in-memory buffering "to avoid drops" converts visible backpressure into a delayed OOM/total-loss failure.
- Hot partitions from low-cardinality keys = bottleneck on a few partitions while others idle.
