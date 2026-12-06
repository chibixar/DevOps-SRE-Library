# Deep Dive: FIFO Ordering & Partitioning Key Design

Tier 1 (`messaging-streaming.md`) already covers the basic gotcha that ordering is guaranteed only within a partition, and that a low-cardinality key (a boolean, for instance) concentrates load onto a handful of partitions. This deep-dive goes past that into the actual key-design trade-off space — cardinality isn't a single "more is better" dial, it's a spectrum with a real failure mode at both ends.

---

## The Cardinality Spectrum: Two Opposite Failure Modes

```
Low cardinality <-------------------------------------------> High cardinality
(e.g. boolean,     (e.g. customer_id,         (e.g. UUID request_id,
 region code)       order_id)                  trace_id, timestamp-nonce)

Hot partition                                   Perfect load distribution,
problem                                         ZERO cross-message ordering
```

**Low-cardinality key (already covered in Tier 1):** a key like `is_premium_customer` (boolean) or `region` (handful of values) hashes to only as many distinct partitions as there are distinct key values.

- **Example** — 2 values and 12 partitions: at most 2 of the 12 ever receive traffic; 10 sit permanently idle.
- **Effect** — the system's entire throughput ceiling collapses onto 2 consumers' worth of capacity, regardless of how many partitions or consumers the topic nominally has.

**High-cardinality key (the less-discussed opposite failure):** a key like a globally-unique `request_id` (a fresh UUID per message, never repeated).

- **Upside** — essentially perfect load distribution: every message's hash is effectively random relative to every other, so partitions receive near-uniform, well-balanced traffic.
- **Cost** — no two messages for "the same logical thing" share a key, so related messages are never guaranteed to land on the same partition → **zero ordering guarantee between any two messages that are logically related**.
- **Example** — goal "all events for order #482 arrive in the order they were produced": a per-message unique key gives no such guarantee; consecutive events for order #482 are independently, randomly scattered across partitions.

**Gotcha:** "use a partition key, not round-robin" sounds like a complete fix once stated — but *which* key is used still fully determines whether the ordering requirement is met. A frequently-missed interview nuance.

- **Typical mistake** — adding a key purely to "fix the Tier-1-documented ordering gotcha" but picking a unique-per-message key (e.g. accidentally keying by an auto-generated internal message ID instead of the business entity ID).
- **Result** — the team believes ordering is solved; only load distribution is.

> **Key insight:** ordering and load distribution require genuinely different key choices — solving one does not imply solving the other.

---

## The Practical Middle Ground: Composite Keys and Controlled Sub-Partitioning

The usual production answer is a **moderately-cardinality business entity ID** — e.g. `customer_id` or `order_id`.

- **Per-entity ordering** — every event for one entity always hashes the same way and lands on the same partition.
- **Load spread** — across as many partitions as there are distinct entities; for most real businesses (thousands to millions of customers) far higher cardinality than a boolean flag, while still grouping related events together, unlike a per-message unique ID.

**Residual problem:** a single disproportionately large entity (one enterprise customer generating 1000x the event volume of a typical customer) still creates a hot partition for *that one key*, even though aggregate key cardinality looks healthy.

- **Mitigation** — a **composite partitioning key**: entity ID plus a bounded, deterministic sub-partition suffix.
- **Trade** — *global* per-entity ordering is given up for *bounded, acceptable* per-entity-shard ordering:

```python
# Composite key: entity_id + a bounded sub-shard suffix, derived deterministically
# from something that still needs its own internal ordering (e.g. per-session or
# per-order-line grouping), NOT from randomness (randomness would defeat the purpose)
def partition_key(customer_id: str, order_id: str) -> str:
    # order_id groups events for the SAME order together (that's the actual
    # ordering requirement — "order placed" before "order shipped" for THIS order),
    # while different orders from the same high-volume customer can land on
    # different partitions, avoiding concentrating one customer's entire volume
    # onto a single partition
    return f"{customer_id}:{order_id}"
```

**Why this matters:** the real ordering requirement is usually narrower than "all events for this customer, forever, in order".

- **Actual requirement** — "all events for this *specific order* (or session, or transaction) in order" — a much lower-cardinality-per-unit-of-work requirement than per-customer ordering.
- **Keying by the narrower unit** (`order_id` rather than `customer_id`) — satisfies the real ordering need and avoids concentrating one high-volume customer's entire stream onto one partition, since that customer's many concurrent orders are independently keyed and distributed.

---

## SQS FIFO Queues: Message Group ID as the Queue-Based Equivalent

SQS FIFO queues implement the identical conceptual trade-off via `MessageGroupId` rather than a partition key:

- **Same `MessageGroupId`** — strictly ordered relative to each other; processed by at most one consumer at a time for that group.
- **Different `MessageGroupId` values** — processed fully in parallel by different consumers.

```python
import boto3, json
sqs = boto3.client('sqs')
sqs.send_message(
    QueueUrl='https://sqs.us-east-1.amazonaws.com/123456789012/order-events.fifo',
    MessageBody=json.dumps(event),
    MessageGroupId=f"{order_id}",          # same role as a Kafka partition key
    MessageDeduplicationId=event_id,        # separate concern: content-based dedup
)
```

**Gotcha:** two things surprise engineers coming from Kafka.

| Aspect | SQS FIFO (standard throughput tier) | Kafka |
|---|---|---|
| Throughput cap | 300 messages/sec per API call type across the whole queue without batching; 3000/sec with batching | Scales with partitions/brokers |
| Ordering vs parallelism | Coupled through the *exact same* `MessageGroupId` concept | Two independent dials — partition count (parallelism), partition key (ordering) |

- **Consequence** — a queue with only 2 distinct `MessageGroupId` values behaves like a 2-partition Kafka topic, no matter how much raw queue throughput capacity exists.
- **Why** — SQS enforces strict per-group sequential processing as part of the ordering guarantee itself, not as an incidental side effect of hashing.

---

## Worked Example: Designing a Partition Key for an E-Commerce Order-Event Stream

**Requirement:** events for a given order (`OrderPlaced`, `PaymentAuthorized`, `OrderShipped`, `OrderDelivered`) must be processed in the order they were produced.

- **Correctness reason** — a `OrderShipped` event processed before `OrderPlaced` would attempt to ship an order the downstream system doesn't think exists yet.
- **Volume** — roughly 50,000 orders/day overall; one enterprise B2B customer alone generates 15% (7,500 orders/day), versus a few dozen orders/day for a typical retail customer.
- **Topic** — 30 partitions.

| Option | Ordering | Load distribution | Verdict |
|---|---|---|---|
| Key by `customer_id` | Satisfied — all of a customer's order events land on one partition, processed in commit order | Severe hot partition (below) | Rejected (option 1) |
| Fresh UUID per event | Destroyed | Perfect across all 30 partitions | Rejected (option 2) |
| Key by `order_id` | Satisfied per order | Spread across all 30 partitions | Chosen |

**Rejected option 1 — key by `customer_id`:**

- The enterprise customer's 7,500 orders/day × 4 events = 30,000 events/day all serialize onto a single partition.
- The other 29 partitions split the remaining 42,500 orders/day's events among themselves.
- That one partition's consumer becomes the throughput bottleneck for the entire topic, while 29 partitions have spare capacity.

**Rejected option 2 — fresh UUID per event:**

- `OrderShipped` for order #90210 could be processed by a different consumer, and land before, `OrderPlaced` for the same order — nothing ties the two events' partition assignment together anymore.

**Chosen design — key by `order_id`:**

- **Ordering** — all 4 lifecycle events for order #90210 share the key, hash identically and land on the same partition — per-order ordering preserved exactly as required.
- **Load** — `order_id` is unique per order (not per customer), so the enterprise customer's 7,500 orders/day are each independently hashed across all 30 partitions, not concentrated onto one.
- **Why it works** — key granularity is "one order", not "one customer"; a customer having many orders is exactly the scenario this key choice spreads out.

> **Key insight:** the per-order ordering requirement (the only one that actually existed) is fully satisfied, and load distribution follows as a direct consequence of the correctly-scoped key — not the intuitively-tempting but too-coarse `customer_id`.
