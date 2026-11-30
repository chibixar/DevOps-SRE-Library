# Deep Dive: Multi-Region Active-Active Architecture

(See `12-databases-storage/deep-dives/replication-consistency-cap-theorem.deep-dive.md` for the formal CAP/PACELC foundations this deep-dive builds directly on — active-active multi-region is, mechanically, a sustained, intentional, permanent instance of the AP-system conflict-resolution scenario described there, not an occasional partition event but the system's **normal, everyday operating mode**.)

## Active-Active vs Active-Passive: Why Active-Active Is Fundamentally Harder

**Active-passive (DR)**: one region (the "active" region) serves all live write traffic.

- **Standby** — a second region ("passive"/standby) receives replicated data but serves no live write traffic under normal conditions, only being promoted to active during a failover.
- **One-directional replication** — exactly one writer of record at any given time, so there is never a question of which of two concurrent writes to the same entity should win.

**Active-active**: **every** region accepts live write traffic simultaneously, for the same logical entities.

- **Replication** — bidirectional (or multi-directional across 3+ regions).
- **Why no synchronous coordination** — network latency between regions (often tens to low hundreds of milliseconds) makes synchronously coordinating every write physically impossible without destroying the latency benefit active-active is meant to provide in the first place.
- **Consequence** — two regions can genuinely, legitimately accept concurrent writes to the *same entity* within a window neither region is aware of until replication catches up.

```
Active-passive:        Region A (ACTIVE, all writes) --replicates--> Region B (PASSIVE)
                        Only ONE writer ever exists for a given entity at a given time.

Active-active:          Region A (writes) <--bidirectional replication--> Region B (writes)
                        BOTH regions can accept a write to entity X within the same
                        cross-region replication-lag window, with neither region aware
                        of the other's concurrent write until replication delivers it.
```

**Why this matters:**

| | Active-passive | Active-active |
|---|---|---|
| When conflict can arise | *Only* at the failover event | Continuously, during ordinary, non-failure operation |
| How it's resolved | Typically by discarding writes the old active region accepted but hadn't yet replicated before the failover — a bounded, well-understood loss window | A **permanent, continuously-operating subsystem** the architecture depends on for correctness |
| "Quiet" default state | Yes | None |

> **Key insight:** the answer to "why is active-active harder than DR" — it's not that active-active has a worse failure mode; its normal operating mode *is* the scenario active-passive only encounters during failure.

---

## Conflict Resolution Strategies

**Last-write-wins (LWW) with synchronized clocks**: each write carries a timestamp; when two writes to the same entity are detected (during replication reconciliation), the one with the later timestamp is kept, the earlier one is silently discarded.

```
Region A writes entity X at (wall-clock) T=100.002s
Region B writes entity X at (wall-clock) T=100.001s  (1ms earlier, but possibly
  concurrent in real causal terms -- neither region knew about the other's write)

LWW resolution: Region A's write "wins" (later timestamp), Region B's write is discarded.
```

**Gotcha:** LWW's correctness is entirely dependent on clock synchronization precision across regions (see `distributed-systems-failure-modes.deep-dive.md`'s clock-skew section for the mechanical detail).

- **Failure** — if Region B's clock is even a few milliseconds ahead of Region A's due to ordinary NTP drift, a write that genuinely happened causally *after* another write can be assigned an *earlier* timestamp; the objectively later, correct write is the one silently discarded.
- **Never zero** — cloud time services can keep hosts within microseconds on supported instances, but ordinary or misconfigured NTP hosts can drift by milliseconds or more; design for skew between regions, not for its absence.
- **Bound** — LWW's "accuracy" is bounded by exactly this skew magnitude; a real and often underappreciated source of silent data loss.

**Vector clocks / CRDTs for automatic merge**: rather than picking one write as the "winner" and discarding the other, structure the data type itself so concurrent updates can be deterministically, losslessly combined — a Conflict-free Replicated Data Type guarantees that applying the same set of updates in any order (or any grouping) converges to the same final result.

```
Example CRDT: a G-Counter (grow-only counter), used for e.g. a "like count":
  Region A's local counter: {A: 12, B: 7}
  Region B's local counter: {A: 10, B: 9}   (B has seen fewer of A's increments,
                                              but has 2 MORE of its own increments
                                              than A has seen)

  Merge rule: take the per-region MAXIMUM for each component:
  Merged: {A: max(12,10)=12, B: max(7,9)=9} -> total count = 21

  Both regions converge to the SAME merged state (21) regardless of which
  region performs the merge or in what order updates are observed -- no
  write is ever "discarded," both regions' genuine increments are preserved.
```

**Application-level conflict resolution**: for data where neither LWW nor a generic CRDT structure is appropriate (most business entities with multiple interdependent fields — an e-commerce order, a user profile), the application itself defines domain-specific merge logic.

- **Example** — "if two regions concurrently update a shopping cart, merge by taking the union of items added, never discarding either side's additions."
- **Trade-off** — requires bespoke logic per entity type, but can express merge semantics no generic strategy can.

| Strategy | Mechanism | Trade-off |
|---|---|---|
| LWW | Compare timestamps, discard the "earlier" write | Simple, but silently loses data under clock skew or genuinely concurrent legitimate writes |
| Vector clocks | Detect true concurrency vs causal ordering, surface genuine conflicts | Correctly identifies conflicts but still requires SOME resolution policy once a conflict is detected (doesn't resolve by itself) |
| CRDTs | Data structure designed for automatic, lossless, order-independent merge | No data loss, fully automatic — but only works for data types that fit a CRDT's structural constraints (counters, sets, certain map types), not arbitrary business objects |
| Application-level merge | Domain-specific logic defines what "merge" means for this entity | Most flexible/correct for complex entities, but highest implementation and maintenance cost, bespoke per entity type |

---

## Read-Locality vs Write-Consistency: The Trade-off Active-Active Is Chasing

The entire motivation for active-active is **read and write locality**: a user in Singapore writing to a Singapore-region endpoint experiences dramatically lower latency than if every write had to round-trip to a single active region in, say, Virginia.

- **Value** — real and substantial for latency-sensitive, globally-distributed user bases.
- **Price** — the conflict-resolution complexity above.
- **Doesn't scale down** — the cost stays for entities that are rarely actually written concurrently from two regions; the machinery must exist and function correctly for the rare case even if 99.9% of writes never actually conflict in practice.

**Why this matters:** teams frequently adopt active-active purely for its *read*-locality benefit (a legitimate, often dominant use case — most systems are read-heavy) without separating out which entities genuinely need *write* locality too.

| Design | Reads | Writes | Write conflicts |
|---|---|---|---|
| Full active-active | Nearest region | Any region | Must be resolved continuously |
| Hybrid (read-local, single home region per entity) | Nearest region | Routed to the entity's home region | Avoided entirely for entities that don't need globally-distributed writes |

> **Key insight:** the hybrid captures most of the read-latency benefit; defaulting straight to full active-active without this analysis is a common case of adopting a harder architecture than the actual requirement justifies.

---

## Worked Example: A Last-Write-Wins Silent Data Loss Incident

```
Entity: customer profile, customer_id=cust-9910, field being updated: shipping_address

T0 (14:32:10.100 US-East wall clock, replicated region clock reads 14:32:10.097
    due to ~3ms clock skew): Customer updates their shipping address via the
    US-East region endpoint (closest to their actual current location):
    new address = "140 Elm St, Hartford CT"

T0+40ms (14:32:10.140 EU-West wall clock, actually occurring ~37ms AFTER the
    US-East write in real causal/wall-clock terms, but EU-West's own clock
    is running 2ms fast relative to true UTC): A SEPARATE, stale mobile-app
    session (the customer's phone, which had cached an old session and queued
    an address update from BEFORE they moved) re-submits an update via the
    EU-West endpoint (the phone happened to be routed there due to a VPN):
    new address = "22 Baker St, London" (an OLD address, from months earlier,
    queued by the phone app before the customer updated it to the Hartford
    address -- the phone's offline queue didn't know about the newer update)

Replication reconciliation between regions compares timestamps:
  US-East write:  14:32:10.097 (clock-adjusted)
  EU-West write:  14:32:10.140 (clock-adjusted)

LWW resolution: EU-West's write has the LATER timestamp -> EU-West's write WINS.
  Result: customer_id=cust-9910's shipping_address is silently set back to
  "22 Baker St, London" -- the customer's genuine, intentional, more recent
  Hartford address update is DISCARDED without any error, warning, or
  conflict notification to the customer or to any monitoring system.

T0+2 days: Customer's order ships to the WRONG address (London), because
  by the time the order was placed, the profile had already been silently
  reverted by this LWW resolution days earlier -- the incident is only
  discovered when the customer contacts support asking why their package
  went to an address they hadn't lived at in months.
```

**Why this matters:** the root cause here is not clock skew: the stale write really did happen later (by far more than the skew), so perfectly synchronised clocks would give the same result.

- **Real root cause** — LWW treats "later timestamp" as synonymous with "more correct/intended."
- **When that's false** — whenever a write's timestamp reflects *when a stale client finally got around to submitting a queued update* rather than *when the user actually made the decision*.
- **How common** — a realistic, common failure mode specifically for mobile clients with offline queues, not just a clock-skew edge case.

**What a CRDT-based approach would have done differently**: a plain LWW register is structurally the wrong CRDT choice for this field. A more appropriate design uses a CRDT that incorporates **causal context** — each write carries a vector clock or a monotonic per-client sequence number reflecting what state the client *believed* it was updating from.

The merge logic can then detect that the EU-West write was based on stale causal context (derived from an address the client hadn't refreshed in months), and either:

| Option | Behavior |
|---|---|
| (a) Flag as a genuine conflict | Requires explicit resolution — surface it to the customer ("we found two different recent address updates, which is correct?") rather than silently picking one |
| (b) "Last known good causal version" check | Rejects a write attempting to overwrite a version it never actually observed |

- **Neither eliminates** the fundamental need for *some* resolution decision.
- **Both avoid** LWW's specific failure mode of conflating wall-clock recency with actual user intent.

> **Key insight:** LWW is appropriate only where "most recent wall-clock write is authoritative" is actually true of the domain (e.g. a last-seen-heartbeat timestamp) — not for arbitrary business fields where staleness of the writing client itself can produce a technically-later but semantically-wrong write.
