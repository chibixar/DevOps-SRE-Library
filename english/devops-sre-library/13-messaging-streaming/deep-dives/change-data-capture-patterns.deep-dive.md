# Deep Dive: Change Data Capture (CDC) Patterns

## What CDC Is Solving

Change Data Capture turns row-level mutations in a database (inserts, updates, deletes) into a stream of discrete events that downstream systems can consume.

- **Goal** — let other systems react to data changes without polling the database directly or coupling to its internal schema more than necessary.
- **Three strategies** — differ in where they tap into the database, with sharply different overhead and completeness characteristics.

| Strategy | Mechanism | Overhead on source DB | Captures deletes? | Latency |
|---|---|---|---|---|
| **Polling** | Periodically query for rows where `updated_at > last_poll_time` | Repeated query load, scales with poll frequency | No (a deleted row simply disappears from the result set, no event generated) | Bounded by poll interval |
| **Trigger-based** | Database triggers fire on INSERT/UPDATE/DELETE, write to a separate change-log table | Extra write amplification on every mutating statement (each write now does 2x the writes) | Yes | Near-immediate, but adds latency to every write on the source table |
| **Log-based** | Read the database's own write-ahead log (WAL) / binlog — the durability log it already writes for crash recovery | Near-zero — reading an existing log stream the DB produces anyway, not issuing queries or triggers against live tables | Yes (deletes are log entries like anything else) | Near-immediate, decoupled from the original transaction's commit path |

---

## Why Log-Based CDC Is Generally Preferred

- **Polling** — can never reliably capture deletes (there's no "deleted_at > X" row left to find — the row is simply gone). Freshness is capped by poll interval; query load scales directly with how aggressively you poll.
- **Trigger-based** — solves completeness but inserts itself directly into the original transaction's write path. Every application write also executes trigger logic and a change-log table write — CDC overhead paid synchronously, on every transaction, by an application unaware CDC even exists.
- **Log-based** — reads a log the database is **already writing** for its own crash-recovery/replication purposes. Debezium is the most common open-source implementation: PostgreSQL's logical replication stream via a replication slot, or MySQL's binlog in row-based format.

> **Key insight:** with log-based CDC the application's write path is completely unaffected — consumption happens asynchronously, downstream of the commit, by a separate process reading the log.

```sql
-- PostgreSQL: creating a logical replication slot for Debezium to consume
SELECT pg_create_logical_replication_slot('debezium_slot', 'pgoutput');
```

```properties
# Debezium PostgreSQL connector configuration
connector.class=io.debezium.connector.postgresql.PostgresConnector
database.hostname=prod-db.internal
database.user=debezium
database.dbname=shop
topic.prefix=shop
slot.name=debezium_slot
plugin.name=pgoutput
table.include.list=public.orders,public.order_items
```

**Gotcha:** a logical replication slot that Debezium stops consuming from (connector crashed, misconfigured, decommissioned without cleanup) is not harmless.

- **Mechanism** — PostgreSQL **cannot discard WAL segments that a replication slot still references**, even if no process reads from that slot anymore. The slot's whole purpose is "guarantee this consumer can resume from exactly where it left off."
- **Effect** — an abandoned slot makes WAL accumulate on disk indefinitely. Real production incidents: a forgotten/orphaned CDC slot slowly filled the primary's disk until writes failed entirely.
- **Required monitoring** — replication slot lag: retained WAL, measured from `pg_replication_slots.restart_lsn`; `confirmed_flush_lsn` shows consumer progress, not what WAL is held. Non-optional for any log-based CDC deployment, not a nicety.

---

## Common Use Cases

- **Cache invalidation**: a write to the `products` table emits a CDC event; a cache-invalidation consumer picks it up and evicts/refreshes the corresponding cache entry — removing the need for application code to remember to invalidate the cache on every write path (a common source of stale-cache bugs when a new write path is added and the developer forgets the invalidation call).
- **Search index synchronization**: keeping an Elasticsearch/OpenSearch index in sync with the source-of-truth relational database without dual-writing from the application (see the outbox pattern below for why dual-writing is itself the problem CDC avoids).
- **Transactional outbox pattern**: the specific pattern below, for reliably publishing an event that must be causally tied to a database transaction's actual commit outcome.

---

## The Dual-Write Problem the Outbox Pattern Solves

Naive approach: the application writes to its database, then separately publishes an event to Kafka/a message broker. Two independent systems, no shared transaction — an inherent atomicity gap.

| Failure interleaving | Result |
|---|---|
| DB write commits, event publish fails | Consumers never learn about a change that did happen |
| Event publishes, DB transaction then rolls back | Consumers act on a change that never actually happened |

- **No clean fix at this layer** — a single distributed transaction can't span an arbitrary database and an arbitrary message broker without specialized two-phase-commit support neither system is likely to offer in practice.

```python
# THE DUAL-WRITE ANTI-PATTERN — a classic source of consistency bugs
def place_order(order):
    db.execute("INSERT INTO orders (...) VALUES (...)", order)  # succeeds
    kafka_producer.send("order-events", order.to_event())        # ...then this fails
    # Result: order exists in the DB, but no downstream consumer (fulfillment,
    # notifications, analytics) ever learns about it — silent inconsistency
```

The **transactional outbox pattern** fixes this by writing the event into the *same database transaction* as the business data change, into a dedicated `outbox` table, and letting CDC — reading the database's own WAL, not a second application-level write — pick up that outbox row and actually publish it to the message broker.

```sql
BEGIN;
INSERT INTO orders (id, customer_id, amount_cents) VALUES (42, 7, 19999);
INSERT INTO outbox (aggregate_id, event_type, payload)
  VALUES (42, 'OrderPlaced', '{"order_id":42,"customer_id":7,"amount_cents":19999}');
COMMIT;
-- Both inserts succeed or both roll back together — standard ACID transaction guarantee,
-- no distributed transaction or two-phase commit required
```

A log-based CDC connector (Debezium) watches the `outbox` table specifically and emits a Kafka event for every row inserted into it.

- **Ordering** — the publish to Kafka happens strictly downstream of, and conditional on, the original transaction having genuinely committed.
- **Why it's safe** — the connector only ever sees committed WAL entries; a rolled-back transaction never produces a WAL entry for the outbox row in the first place.

> **Key insight:** it is structurally impossible for an event to be published for a transaction that didn't commit.

---

## Worked Example: The Outbox Pipeline End-to-End

**Scenario:** An e-commerce order service needs to reliably notify a fulfillment service, a notifications service, and an analytics pipeline whenever an order is placed — three independent downstream consumers, all needing to agree on exactly which orders actually happened.

1. Application code executes a single transaction: insert into `orders`, insert a corresponding row into `outbox` with `event_type='OrderPlaced'` and a JSON payload — both within `BEGIN...COMMIT`.
2. If the transaction fails for any reason (a constraint violation, a deadlock, an explicit application-level rollback), **neither** row exists.
   - The outbox entry was never committed, so it never appears in the WAL as a committed insert, and Debezium never sees it — no orphaned event is ever published for an order that doesn't actually exist.
3. If the transaction commits, Debezium's connector (already streaming the WAL) picks up the committed `outbox` insert within milliseconds and transforms it into a Kafka message on the `order-events` topic.
   - Commonly via Debezium's "outbox event router" single message transform — it unwraps the outbox row's `aggregate_id`/`event_type`/`payload` columns into a properly-keyed, properly-typed Kafka message instead of the raw table-row CDC shape. Its default columns are `id`, `aggregatetype`, `aggregateid`, `type`, `payload`; other column names and the target topic are set with `table.field.event.key`, `route.by.field` and `route.topic.replacement`.
4. The three downstream consumers (fulfillment, notifications, analytics) each independently consume from `order-events` as their own consumer group — none of them wrote the event, none of them talked to the order service's database directly, and none of them can receive an event for an order that didn't actually commit.
5. A cleanup job (or the application itself, deleting the row in the inserting transaction, which the router's delete filtering tolerates) removes rows from the `outbox` table, since the table's job is purely to be a durable, transactionally-consistent staging point for CDC to read from, not a permanent event store (that's the Kafka topic's job, per its own retention policy).

**Why this matters:** this pipeline is the standard, interview-ready answer to "how do you reliably publish an event when a database write happens". It avoids the dual-write problem without inventing a distributed transaction:

- **Single-database transaction** — the DB write and the outbox write are trivially atomic together, being the same transaction.
- **Asynchronous log tailing** — CDC only ever sees genuinely-committed state.
- **Scope** — see `15-architecture-patterns` for the broader family (saga, two-phase commit) addressing distributed-consistency problems the outbox pattern sidesteps rather than solves in general.
