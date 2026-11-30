# Deep Dive: CQRS & Event Sourcing

## CQRS: Separating the Write Model From the Read Model

Command Query Responsibility Segregation splits a service's data model into two distinct paths: a **write model** (the "command" side — validates and applies state-changing operations) and a **read model** (the "query" side — optimized purely for serving reads, often denormalized, often in a completely different data store than the write model).

```
Traditional (single model):
  Application -> [single schema, serves both reads AND writes] -> one database

CQRS:
  Write path:  Application -> Command Handler -> Write Model (normalized, transactional)
  Read path:   Application -> Query Handler   -> Read Model (denormalized, read-optimized)
  Write Model's changes are propagated to the Read Model asynchronously (a "projection").
```

**Why this matters:** a single shared model forces one schema design to simultaneously serve two workloads with often sharply conflicting needs:

| Side | Wants | Why |
|---|---|---|
| Write | Normalization | Avoiding update anomalies, enforcing referential integrity, minimizing the surface area a transaction must touch |
| Read | Denormalization | Pre-joined, pre-aggregated, shaped exactly to a specific UI's or API's query pattern, avoiding expensive joins at read time |

> **Key insight:** CQRS is the explicit acknowledgment that these are different optimization problems — forcing one schema to serve both is a compromise that gets worse as read and write scaling/shape needs diverge.

- **Example** — a reporting dashboard needing complex cross-entity aggregates and a transactional order-placement flow needing strict consistency on a handful of rows are not well served by the same table structure at high scale.

**Gotcha:** CQRS does not require two different physical databases.

- **Simpler form** — the same database with different schemas/views (materialized views, read replicas with denormalized projection tables) for the two sides.
- **Optional further step** — "two separate data stores, possibly different technologies entirely"; not a defining requirement of CQRS itself.
- **Common misunderstanding** — conflating "CQRS" with "must use Event Sourcing and a NoSQL read store" overstates the pattern's minimum complexity.

---

## Event Sourcing: Events as the Source of Truth

Event Sourcing is a complementary but genuinely separable pattern: instead of persisting the current state of an entity (a row that gets overwritten on each update), persist the full, ordered sequence of **events** that led to that state — the event log itself is the source of truth, and current state is always a derived, rebuildable projection of that log.

```
Traditional state storage:
  accounts table: account_id=42, balance=350.00   (overwritten on every transaction)

Event Sourcing:
  events table (append-only, never updated/deleted):
    event_id=1, account_id=42, type=AccountOpened, amount=0.00,    ts=2026-01-10T09:00:00Z
    event_id=2, account_id=42, type=Deposited,     amount=500.00,  ts=2026-01-12T14:30:00Z
    event_id=3, account_id=42, type=Withdrawn,     amount=150.00,  ts=2026-02-03T11:15:00Z

  Current balance is NOT stored directly -- it's derived by replaying:
  0.00 + 500.00 - 150.00 = 350.00
```

**Rebuilding state by replay**: to answer "what is account 42's current balance," the system reads every event for that account in order and folds them into a current-state value via a deterministic reducer function (`apply(state, event) -> new_state`). This is the mechanical core of Event Sourcing — current state is never the primary stored artifact, it's always a computation over the event log.

```python
def rebuild_account_state(events):
    state = {"balance": 0.0, "status": "closed"}
    for event in events:
        if event.type == "AccountOpened":
            state["status"] = "open"
        elif event.type == "Deposited":
            state["balance"] += event.amount
        elif event.type == "Withdrawn":
            state["balance"] -= event.amount
    return state
```

**Why this matters:**

- **Audit trail for free** — every historical state transition is explicitly recorded, not inferred or lost on overwrite.
- **Temporal queries** — answers questions a current-state-only model structurally cannot: "what was the balance on February 1st, before the withdrawal" requires replaying only events up to that timestamp.
- **Contrast** — trivial with an event log; effectively impossible with an overwritten-in-place state table unless you separately built temporal/versioning infrastructure on top of it.

---

## Snapshotting: Bounding Replay Time

Replaying every event from the beginning of time becomes a genuine performance problem as an entity accumulates a long history — an account with 50,000 historical transactions requires folding 50,000 events every single time its current state is needed, unless this is mitigated.

```
Snapshot mechanism:
  Periodically (e.g. every 500 events, or on a time-based schedule), persist the
  CURRENT computed state alongside the event_id it was computed as-of:

  snapshot: account_id=42, as_of_event_id=49500, state={balance: 18420.00, status: open}

  Rebuilding state then only requires:
  1. Load the most recent snapshot (as_of_event_id=49500)
  2. Replay only events AFTER event_id=49500 (not from event_id=1)
```

**Gotcha:** a snapshot is a derived, disposable optimization artifact, not a second source of truth — it must always be re-derivable from the event log alone.

- **Wrong snapshot (reducer bug)** — delete the snapshot and recompute it from the authoritative event log; never hand-edit the snapshot directly.
- **Why it matters** — treating a snapshot as independently authoritative, even briefly, undermines the entire reason Event Sourcing is trustworthy as an audit mechanism.

> **Key insight:** the event log's status as the single, append-only source of truth is the whole point — snapshots exist purely for replay-time performance, never for storing information the log doesn't already contain.

---

## The Specific Complexity Cost: Eventual Consistency Between Write and Read Models

Because the read model (the CQRS query side, or an Event-Sourcing projection) is updated **asynchronously** after the write model commits, there is an inherent, unavoidable window where the write model has already accepted and recorded a change that the read model has not yet reflected.

```
T0: Write model commits "Deposited $500" event for account 42.
T1: Event is published to the projection pipeline (a queue, a CDC stream).
T2: [some delay -- milliseconds to, under load or during a projection rebuild, much longer]
T3: Read model's materialized "account summary" projection is updated to reflect
    the new $500 balance.

Between T0 and T3, a client reading account 42's balance via the read-model query
path sees the PRE-deposit balance, even though the deposit has already been
durably, irreversibly committed on the write side.
```

**Why this matters:** this is not a bug to be engineered away — it's the structural cost CQRS/Event Sourcing accepts in exchange for decoupling read and write scaling. Any UI or API built on the read-model query path must be designed with this staleness window in mind:

| Approach | Behavior |
|---|---|
| "Optimistic UI" (correct) | Shows the user's own just-submitted change immediately from the command response itself, without waiting for the read-model projection to catch up |
| Naive re-query (wrong) | Re-queries the read model immediately after a write, risking showing stale data back to the very user who just made the change |

---

## Event Schema Versioning: Events Are Immutable and Replayed Forever

Because events are never modified or deleted, and the reducer logic that interprets them may be replayed against events written years in the past, changing an event's schema is a fundamentally harder problem than changing a mutable table's schema — old events on disk cannot be retroactively rewritten to match a new schema without violating the append-only, source-of-truth guarantee the whole pattern depends on.

```
Event schema v1: {type: "Deposited", amount: 500.00}
Event schema v2 (adds a currency field, now required by newer reducer logic):
                 {type: "Deposited", amount: 500.00, currency: "USD"}

A reducer rebuilding state from the full event history must still correctly
interpret millions of OLD v1 events that have no currency field at all --
it cannot assume every event matches the latest schema version.
```

**Mitigation approaches**:

| Approach | Mechanism |
|---|---|
| Upcasting | A translation layer transforms an old-schema event into the new schema's shape at read time — e.g. defaulting `currency` to `"USD"` for any event lacking the field, based on a documented historical assumption |
| Versioned event types | `DepositedV1`, `DepositedV2` as explicitly distinct event types, with the reducer handling both permanently |
| Weak-schema, additive-only evolution | Only ever add optional fields, never rename or repurpose existing ones — old events remain valid under the new schema without any translation needed |

**Gotcha:** this versioning burden is permanent, not a one-time migration cost.

- **Why** — events are replayed indefinitely (a snapshot rebuild, a new projection being added years later, a regulatory audit requiring a full historical replay), so the reducer must correctly interpret every event schema version ever written, forever.
- **Most underestimated cost** — this is the single most underestimated long-term maintenance cost of Event Sourcing.
- **Failure shape** — teams that don't plan for it from the first schema change accumulate increasingly convoluted, special-cased reducer logic (`if event.get("currency") is None: ...`) scattered throughout what should be a clean, declarative state-folding function.

---

## Worked Example: A Read-Model Projection Falling Behind During a Rebuild

A team needs to add a new field to their "customer order history" read-model projection (adding a `total_lifetime_value` rollup column that wasn't previously projected). This requires a full projection rebuild: replaying the entire event history for every customer to backfill the new field.

```
T0: Rebuild job starts, begins replaying events from event_id=1 for all 2.4 million
    customers, writing the new projection table as it goes. Estimated full rebuild
    time at current replay throughput: 6 hours.

T0 to T0+6h: The OLD read-model projection continues serving live production
    traffic throughout the rebuild (it is not taken offline -- the rebuild
    populates a NEW projection table in parallel, to be cut over once complete).

T0+2h: A customer places a new order. This generates new events (OrderPlaced,
    PaymentCharged) that are written to the write-model event log in real time,
    as always.

T0+2h+few seconds: The LIVE projection pipeline (the one feeding the OLD,
    currently-serving table) picks up these new events normally and updates
    the old table -- customers using the live system see their new order
    reflected correctly, with no impact from the rebuild running in the background.

    BUT: the REBUILD job, which started at T0 and is replaying historical events
    in event_id order, has not yet reached T0+2h's events in its replay (it's
    still working through events from months earlier in the customer's history,
    since it started from event_id=1). The new projection table, once the
    rebuild eventually reaches and processes this customer's events, WILL
    correctly include this order -- but only once the replay catches up to it,
    potentially hours later than when the order was actually placed.

T0+6h: Rebuild completes, replay has reached the live event stream's current
    position. Cutover: traffic is switched from the old projection table to
    the new one. From this point, the new table is kept current by the same
    live projection pipeline going forward.
```

**Why this matters:** during the entire 6-hour rebuild window, there are effectively two projections of the same underlying event log, each individually consistent with *some* point-in-time view of the write model but not with each other.

- **Exposure** — any tooling or dashboard that queries the in-progress rebuild table directly (rather than the live, currently-serving one) sees a customer's order history missing recent orders.
- **Cause** — not lost orders; the rebuild simply hadn't replayed that far yet.
- **Generality** — this is the shape of the user-facing staleness risk during any full projection rebuild: a new reporting view, a schema migration, a bug-fix reprocessing of historical events.

> **Key insight:** never expose a rebuild-in-progress projection to live traffic until the replay has fully caught up to the current event-log position — exactly as the worked example's cutover step does.
