# Deep Dive: Saga Pattern & Compensating Transactions

(See `12-databases-storage/deep-dives/distributed-transactions-two-phase-commit.deep-dive.md` for the full 2PC treatment this pattern is contrasted against.) The short version:

| | 2PC | Saga |
|---|---|---|
| How it reaches the end-to-end outcome | Holds locks across all participants until a single coordinated commit/abort decision | Commits each step locally and immediately, then undoes completed steps via application-defined compensations if a later step fails |
| Blocks on a coordinator | Yes | Never |
| Instantaneous, system-wide atomicity | Yes | Given up |

## The Core Mechanics: A Sequence of Local Transactions

A saga decomposes one logical business transaction (e.g. "place an order") into an ordered sequence of steps, each of which is its own local ACID transaction against a single service's own database:

```
Step 1: Order Service   -- commits locally --> order status = PENDING
Step 2: Inventory Service -- commits locally --> stock reserved
Step 3: Payment Service -- commits locally --> payment charged
Step 4: Shipping Service -- commits locally --> shipment scheduled
```

Each step commits and releases its own locks **immediately** — unlike 2PC, no step holds a lock waiting on any other service's outcome. If every step succeeds, the saga completes normally. If any step fails, the saga runs **compensating transactions** for every already-completed step, in reverse order, to semantically undo their effects.

**Why this matters:**

- **The point** — removing the single-coordinator blocking window that makes 2PC operationally dangerous across independently-deployed services (see the 2PC deep-dive's blocking-failure-mode section).
- **The cost** — the system passes through genuinely visible intermediate states; other readers can observe "inventory reserved, payment not yet charged" as a real, queryable state, not a hidden implementation detail hidden behind locks.

---

## Choreography vs Orchestration

**Choreography**: there is no central coordinator. Each service publishes a domain event when it completes its step, and the next service(s) in the sequence subscribe to that event and react by performing their own step and publishing their own completion event.

```
OrderService: creates order --> publishes OrderCreated
InventoryService: subscribes to OrderCreated --> reserves stock --> publishes StockReserved
PaymentService: subscribes to StockReserved --> charges payment --> publishes PaymentCharged
ShippingService: subscribes to PaymentCharged --> schedules shipment --> publishes ShipmentScheduled
```

**Orchestration**: a single saga orchestrator component explicitly knows the full sequence and calls each service directly (or sends it a command), waiting for a reply before deciding the next step (including which compensation to invoke on failure).

```python
class OrderSagaOrchestrator:
    def execute(self, order):
        reservation = inventory_client.reserve(order.items)
        try:
            charge = payment_client.charge(order.customer_id, order.total)
        except PaymentFailed:
            inventory_client.release(reservation.id)  # compensate step 1
            raise SagaFailed("payment declined")
        try:
            shipping_client.schedule(order.id, order.address)
        except ShippingUnavailable:
            payment_client.refund(charge.id)           # compensate step 2
            inventory_client.release(reservation.id)    # compensate step 1
            raise SagaFailed("shipping scheduling failed")
```

| | Choreography | Orchestration |
|---|---|---|
| Coupling | Low — services only know event names/schemas, not each other directly | Higher — orchestrator has explicit knowledge of every participant and sequence |
| Visibility of the overall flow | Implicit, scattered across each service's event subscriptions — hard to see "the whole saga" in one place | Explicit, centralized in the orchestrator's code — the sequence is readable in one place |
| Adding a new step | Add a new subscriber to an existing event, no changes to existing services | Modify the orchestrator's sequence logic |
| Failure/compensation logic location | Distributed — each service must know how to react to a failure event and compensate itself | Centralized — the orchestrator explicitly invokes each compensation in the correct reverse order |
| Typical failure mode as complexity grows | "Event chain spaghetti" — tracing the actual path a given order took across many loosely-coupled event subscribers becomes difficult without strong distributed tracing | Orchestrator becomes a complex, business-logic-heavy component that itself needs careful testing and can become a de facto (though not lock-holding) single point of logical complexity |

**Gotcha:** choreography's "no coordinator" simplicity is deceptive at scale.

- **Threshold** — past 4-5 steps, the lack of any single place that enumerates "what is the full sequence, and what compensates what" makes onboarding, debugging, and auditing meaningfully harder than an equivalent orchestrated saga.
- **Whiteboard illusion** — choreography looks architecturally cleaner on a whiteboard with 3 services.
- **Typical migration** — most production systems move from choreography to orchestration once this complexity crosses a threshold; not because choreography is wrong.

> **Key insight:** the implicit coordination choreography hides has to live *somewhere* — distributing it across every participant doesn't make it disappear.

---

## Compensating Transactions Are Not Rollbacks

A database rollback undoes a transaction that **never became durable or externally visible** — no other party ever observed its effects. A compensating transaction, by contrast, semantically reverses a step whose effects have **already committed and may already be externally visible** — potentially already observed, acted upon, or propagated outside the system entirely.

```
Example: Step 3 (Payment Service) charges a customer's card and the charge succeeds.
Step 4 (Shipping Service) then fails (no carrier capacity for the delivery address).

Compensating the payment step means issuing a REFUND, not "un-charging" the card --
the original charge genuinely happened (the customer's bank statement will show BOTH
the charge and the refund as two separate, real transactions), and if the customer
already received an email receipt for the charge, that email was true and correct
at the time it was sent. The compensation does not erase history; it adds a new,
offsetting event to it.
```

**Why this matters:** compensations must be designed as new forward-moving business operations ("issue a refund," "release a reservation," "send a cancellation notice"), not literal reversals of the original database write. Concrete consequences:

- **Can itself fail** — a refund API call can time out or be rejected.
- **Can take time to settle** — a refund might not reflect on the customer's statement for several business days, even though the compensating transaction's own database record commits instantly.
- **Leaves residual, visible traces** — the customer saw a charge, then a refund (not nothing); downstream systems, support agents, and auditors must be able to explain it.

---

## Idempotency of the Compensating Action Itself

Because a saga typically coordinates over an unreliable transport (a message bus, an HTTP call with no delivery guarantee stronger than at-least-once — see `13-messaging-streaming`), the compensating transaction can be triggered more than once: the orchestrator retries a compensation call after a timeout, not knowing whether the first attempt actually completed, or a choreography-based compensating event gets redelivered.

```python
def release_inventory_reservation(reservation_id):
    with db.transaction():
        # Conditional update: only ONE concurrent caller can flip RESERVED -> RELEASED.
        reservation = db.query(
            "UPDATE reservations SET status = 'RELEASED' "
            "WHERE id = %s AND status = 'RESERVED' RETURNING sku, quantity", reservation_id)
        if reservation is None:
            return  # already compensated -- no-op, safe to call again
        db.execute("UPDATE inventory SET available = available + %s WHERE sku = %s",
                   reservation.quantity, reservation.sku)
```

**Gotcha:** a non-idempotent compensation is arguably worse than a non-idempotent forward step — compensations run specifically during already-degraded, already-failing conditions, exactly the circumstances most likely to produce retries, timeouts, and redeliveries.

| Non-idempotent compensation triggered twice | Result |
|---|---|
| Refund (retried orchestrator call) | Double-refunds the customer |
| Stock release | Double-credits inventory that was only ever reserved once |

> **Key insight:** idempotent compensations are not an optional hardening step — they are a structural correctness requirement of the saga pattern itself, exactly analogous to the idempotent-consumer requirement for message processing generally (`13-messaging-streaming`), applied to the undo path.

---

## Worked Example: Order Saga With a Payment Failure

```
T0: Order placed - order_id=70231, items=[sku:A1 x2], customer=cust-884, total=$120.00

T1: OrderService commits order row, status=PENDING.
    Publishes/calls: ReserveInventory(order_id=70231, sku=A1, qty=2)

T2: InventoryService locks and decrements available stock for sku=A1 by 2,
    commits LOCALLY (no cross-service lock held), records reservation_id=RSV-5541
    linked to order_id=70231.
    Publishes/calls: ChargePayment(order_id=70231, customer=cust-884, amount=120.00)

T3: PaymentService attempts the charge against cust-884's card on file.
    The card is declined (insufficient funds) -- PaymentService returns a
    definitive failure (not a transient error; no retry is appropriate here).

T4: Saga must now compensate the ALREADY-COMMITTED Step 2 (inventory reservation),
    since Step 3 failed and no further forward progress is possible.
    Orchestrator (or InventoryService reacting to a PaymentFailed event in the
    choreography case) calls: ReleaseInventoryReservation(reservation_id=RSV-5541)

T5: InventoryService's compensation handler, in one local transaction, flips
    reservation RSV-5541 from RESERVED to RELEASED with a conditional update
    (the idempotency guard) and increments available stock for sku=A1 back by 2.

T6: OrderService's order_id=70231 is marked status=FAILED (payment_declined),
    visible to the customer and to support tooling.
```

**Why this matters for the worked example specifically:**

- **Visible intermediate state (T2–T4)** — any other customer attempting to buy the last 2 units of sku=A1 would have seen it as unavailable (correctly reflecting the live reservation), even though that reservation was never going to result in a real sale. This is the cost the Saga pattern accepts in exchange for never blocking any service's own local database on another service's coordinator.
- **Retried compensation (T4)** — if the orchestrator's compensation call to InventoryService times out and is retried, the idempotency guard in T5 (the conditional update on `reservation.status`) is exactly what prevents a double stock-credit.
- **Without the guard** — a flaky network between orchestrator and InventoryService silently corrupts stock counts under retried-compensation conditions.

> **Key insight:** that failure mode has no single obvious symptom and a slow, confusing root-cause trail — inventory counts "drift" over weeks, not a single discrete incident.

---

## When Saga Compensation Genuinely Cannot Undo Cleanly

Not every forward step has a clean compensating inverse — sending an email, calling a third-party API with no cancellation endpoint, or printing a physical shipping label are all effectively irreversible once executed.

**Gotcha:** this is a design-time constraint, not a runtime problem to solve after the fact — a genuinely irreversible step must be sequenced after every step that can still fail for business reasons (it is the saga's pivot, or follows it).

- **If it fails** — the earlier steps still have to be compensated; only the irreversible step itself never needs undoing.
- **If it succeeds** — only retriable steps may follow; they are retried until they complete, not compensated.
- **Common mistake** — sequencing an irreversible step (e.g. "notify the customer via SMS") in the middle of a saga, ahead of steps that can still plausibly fail; it only surfaces once that exact failure ordering actually occurs in production.
