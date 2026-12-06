# Deep Dive: Distributed Transactions & Two-Phase Commit

(Tier 1's Replication/CAP section and the dedicated `replication-consistency-cap-theorem.deep-dive.md` cover consistency trade-offs for a single data store's replicas — 2PC addresses a related but distinct problem: committing a single logical transaction atomically across *multiple independent* data stores/services. See `15-architecture-patterns/architecture-patterns.md` for the Saga pattern this deep-dive contrasts 2PC against.)

---

## The Protocol: Prepare Phase and Commit Phase

2PC coordinates an atomic commit decision across N participants (separate databases, or separate services each owning their own database) via a designated coordinator, in two strict phases:

```
PHASE 1 (Prepare / Vote):
  Coordinator -> every participant: "can you commit this transaction?"
  Each participant: performs all the work, acquires all necessary locks, writes
    everything to its own durable transaction log (but does NOT actually commit/release
    locks yet) -- then responds "YES, I can commit" or "NO, abort".

PHASE 2 (Commit / Abort):
  IF all participants voted YES:
    Coordinator -> every participant: "COMMIT" -> each participant finalizes the
      transaction, releases locks, becomes visible to other readers.
  IF ANY participant voted NO (or didn't respond within a timeout):
    Coordinator -> every participant: "ABORT" -> each participant rolls back,
      releases locks, as if the transaction never happened.
```

```
Timeline example, 3 participants (DB-A, DB-B, DB-C):

T0: Coordinator sends PREPARE to A, B, C
T1: A votes YES (locked rows, logged intent, awaiting final decision)
T2: B votes YES (locked rows, logged intent, awaiting final decision)
T3: C votes YES (locked rows, logged intent, awaiting final decision)
T4: Coordinator, having received all YES votes, sends COMMIT to A, B, C
T5: A, B, C each commit, release locks, transaction is now durably, atomically applied
    across all three
```

**Why this genuinely solves the atomicity problem in theory:**
- Every participant that votes YES has *already* durably logged enough information to either commit or abort on its own.
- After the prepare phase, the only outstanding question is which of those two outcomes the coordinator will announce.
- Every participant is contractually bound (by having voted YES) to honor whichever decision arrives.

> **Key insight:** this is a real, correct solution to distributed atomicity — the issue with 2PC in practice isn't correctness, it's availability, covered next.

---

## The Blocking Failure Mode: Coordinator Crash After Prepare

The protocol has exactly one structurally dangerous window: between a participant voting YES (phase 1 complete, locks held, transaction logged but not yet committed) and that same participant receiving the coordinator's final COMMIT/ABORT decision (phase 2).

If the coordinator crashes inside that window — after collecting votes but before (or during) broadcasting the final decision — every participant that already voted YES is stuck:

| Unilateral action | Why it's unsafe |
|---|---|
| Commit | It doesn't know if every *other* participant also voted YES — maybe one voted NO and the coordinator was about to send ABORT |
| Abort | Maybe every other participant voted YES and the coordinator was about to send COMMIT — aborting now would violate the atomicity guarantee the others rely on |

```
T4 (coordinator about to send the final decision): COORDINATOR CRASHES.

Participant A: voted YES, holding locks, has NO idea what the final decision was/would
  have been -- cannot safely proceed in either direction.
Participant B: same situation.
Participant C: same situation.

Result: locks held by A, B, C remain held INDEFINITELY (or until some external timeout/
  recovery mechanism intervenes), blocking any other transaction that needs those same
  rows, until the coordinator recovers and either remembers its decision (if it
  persisted the decision before crashing) or the system falls back to a manual/
  administrative resolution process.
```

**Gotcha:** this is precisely why 2PC is formally classified as a **blocking** protocol.
- **The block** — a single coordinator failure at exactly the wrong moment leaves participants holding locks with no safe, unilateral way to proceed, for as long as the coordinator remains unavailable — seconds, or considerably longer, depending on how the coordinator's own failure/recovery is handled.
- **Clash with resilience patterns** — the availability-oriented patterns in `15-architecture-patterns/architecture-patterns.md` (circuit breakers, timeouts, bulkheads) exist specifically to *avoid* indefinite resource tie-up on a hung dependency.
- **Why it sits awkwardly** — 2PC's blocking window is exactly the indefinite-tie-up scenario those patterns are designed to prevent.

---

## Why 2PC Is Rarely Used Across Service Boundaries in Modern Microservices

```
Reason 1 -- availability coupling: 2PC ties the availability of every participant's
  ability to make forward progress (release its locks) to the availability of a SINGLE
  coordinator -- directly contradicting the core motivation for splitting a system into
  independent services in the first place (that each service's availability should be
  as decoupled from the others' as possible).

Reason 2 -- lock duration under network latency: in a single-datacenter, low-latency
  environment, the prepare-to-commit window might be milliseconds; across
  independently-deployed, independently-scaled microservices (often communicating
  over higher-latency, less-reliable network paths, with their own independent
  deploy/restart cadences), that window -- and therefore the duration locks are held --
  can be meaningfully longer and less predictable, directly increasing contention and
  the blast radius of the blocking failure mode above.

Reason 3 -- heterogeneous data stores: 2PC (or more precisely, the XA standard most
  commonly used to implement it) requires every participant to support the same
  distributed-transaction coordination protocol -- many modern data stores chosen
  specifically for their own strengths (a NoSQL store for one service, a cache for
  another) don't implement XA at all, making 2PC simply unavailable as an option
  regardless of its trade-offs.
```

---

## Contrast: The Saga Pattern's Compensating-Transaction Approach

(Full pattern coverage in `15-architecture-patterns/architecture-patterns.md`.) Rather than holding locks across all participants until a single atomic commit decision:
- **Local steps** — a Saga breaks a multi-service operation into a sequence of independent, LOCAL transactions, each committed immediately and independently.
- **Undo on failure** — if a later step fails, previously-completed steps are undone via explicit, application-defined **compensating transactions** (a semantic "undo," not a database rollback) rather than a coordinator-mediated rollback.

```
2PC approach:           [Lock A] [Lock B] [Lock C] -> single coordinated COMMIT/ABORT
                         (all locks held simultaneously until the final decision)

Saga approach:           [Commit A] -> [Commit B] -> [Commit C]
                         If C fails: -> [Compensate B] -> [Compensate A]
                         (each step's lock is released IMMEDIATELY after its own
                          local commit -- no cross-service lock is ever held)
```

**Gotcha — the trade-off Saga makes in exchange for avoiding 2PC's blocking problem:**
- **No instant, system-wide atomicity** — between step A's commit and step C's failure, the system is in a genuinely, visibly intermediate state: A and B's effects are real and visible to other readers, C's hasn't happened and ultimately won't.
- **Imperfect undo** — the compensating transaction for an already-externally-visible effect (e.g. "cancel a payment that already notified the customer via email") may not be a clean, side-effect-free undo the way a database rollback is.

| | 2PC | Saga |
|---|---|---|
| Guarantee | Blocking-but-atomic | Never-blocking-but-eventually-consistent, application-logic-dependent |
| Correctness rests on | A generic protocol property | Every compensating transaction actually being correctly implemented |

---

## Worked Example: A 2PC Coordinator Crash Locking Two Participant Databases

An order-processing system uses 2PC to atomically debit a customer's account balance (Database 1: `accounts`) and decrement inventory stock (Database 2: `inventory`) for a single order placement, coordinated by an application-level transaction coordinator:

```
T0: Order placed for customer_id=5521, product_id=9981, quantity=2
T1: Coordinator sends PREPARE to accounts-db: "debit $45.00 from customer 5521"
T2: accounts-db locks customer 5521's balance row, writes prepare-log entry, votes YES
T3: Coordinator sends PREPARE to inventory-db: "decrement stock of product 9981 by 2"
T4: inventory-db locks product 9981's stock row, writes prepare-log entry, votes YES
T5: Coordinator has now received YES from BOTH participants -- about to send COMMIT --
    COORDINATOR PROCESS CRASHES (OOM-killed, node failure, deploy restart racing with
    this exact in-flight transaction)
```

**The resulting state** — both locks are held indefinitely, since neither database received the final COMMIT (or an ABORT) and neither can safely decide unilaterally:

| Database | Lock held | Transactions that now block |
|---|---|---|
| `accounts-db` | Row-level lock on customer 5521's balance row | Another concurrent order from the same customer, a balance-check query, a statement-generation batch job |
| `inventory-db` | Row-level lock on product 9981's stock row | Another customer trying to buy the same product, a stock-reconciliation job |

```sql
-- Diagnostic query on accounts-db during the incident, showing the stuck prepared transaction:
SELECT gid, prepared, owner FROM pg_prepared_xacts;
-- gid: 'order-88234-accounts-debit', prepared: 2026-04-11 09:14:02, owner: app_coordinator
-- (PostgreSQL's two-phase commit support surfaces exactly this kind of stuck,
--  prepared-but-not-resolved transaction via this view)
```

**Resolution requires manual or automated coordinator-recovery intervention:**
- **Coordinator recovery** — the coordinator restarts and consults its own durable log of in-flight transactions; if it persisted the decision before crashing, it resends the correct COMMIT/ABORT to any participant that hasn't yet received it.
- **Manual resolution** — if the coordinator's log was lost or never written for this transaction, an operator must inspect both participants' prepared-transaction state and make an explicit COMMIT or ROLLBACK decision for each (`COMMIT PREPARED 'order-88234-accounts-debit';` / `ROLLBACK PREPARED ...`).

> **Key insight:** this operational burden exists specifically because of the blocking window — precisely the category of incident response that motivates most modern microservice architectures to reach for a Saga (always-locally-committed, compensating-transaction-based recovery) instead of cross-service 2PC for this class of multi-service operation.
