# Deep Dive: Replication, Consistency & CAP Theorem

---

## Formalizing CAP: What Each Letter Actually Means

- **Consistency** (in CAP, distinct from ACID consistency — see Tier 1 gotcha): every read receives either the most recent write or an error — specifically, this is **linearizability**, the strongest practical consistency model, meaning the system behaves as if there's a single copy of the data and all operations happen atomically in some global order consistent with real time.
- **Availability**: every request to a non-failed node receives a (non-error) response — note this says nothing about the response being *correct* or *current*, only that the system responds rather than timing out or erroring.
- **Partition tolerance**: the system continues operating despite arbitrary message loss/delay between nodes (a network partition).

**The actual theorem (Gilbert & Lynch's formalization):**
- In the presence of a network partition, a system must choose between Consistency and Availability — it cannot provide both simultaneously *during* the partition.
- Outside of an actual partition, a well-designed distributed system absolutely can provide both C and A.

> **Key insight:** the frequently-overlooked nuance — CAP is a statement about behavior *during partitions specifically*, not a permanent, always-active trade-off a system makes at all times.

---

## Why "Partition Tolerance Is Not Optional" Is the Correct Framing

Early popular explanations of CAP presented it as "pick any 2 of 3," implying a system could choose to be "CA" (consistent and available, sacrificing partition tolerance). In practice, this framing is misleading:
- **Partitions are physical reality** — any distributed system spanning more than one node over a real network *will* eventually experience one (a network link fails, a switch misbehaves, a cross-region link degrades); partition tolerance isn't a feature you can opt out of by design choice.
- **"CA" systems** — really just systems that haven't yet experienced a partition, or that become fully unavailable on both sides when one occurs instead of making an explicit, deliberate CP-vs-AP choice.
- **No escape** — that full-unavailability behavior is itself just a (poorly handled) instance of the AP-vs-CP decision.

**Gotcha:** this is why modern treatments of CAP (including the original authors' later clarifications) frame the real-world choice as CP vs AP specifically, not a genuine 3-way selection.

---

## Worked Example: A CP System Under Partition

Consider a 5-node Raft-based system (like etcd, see `06-kubernetes` deep-dive) experiencing a network partition that splits it into a 3-node majority partition and a 2-node minority partition:

```
Before partition: [N1, N2, N3, N4, N5] - N1 is leader, all nodes communicating normally

Partition occurs: [N1, N2, N3] | [N4, N5]
                   (majority)     (minority)
```

- The majority partition (`N1, N2, N3`) can still achieve quorum (needs 3 of 5) — it continues operating normally: accepting writes, committing them to a majority, serving consistent reads.
- The minority partition (`N4, N5`) cannot achieve quorum (only has 2 of 5) — per Raft's design (see the etcd deep-dive's "checkquorum" mechanism), nodes in the minority partition will step down from leadership if they held it, and will refuse to serve linearizable reads or accept writes, instead returning an error or timing out.

**A textbook CP choice:**
- The minority partition sacrifices **availability** (it refuses to serve requests) to preserve **consistency** (it never serves a potentially-stale or conflicting answer).
- Clients connected to the minority partition experience the system as "down" during the partition, even though the majority partition is fully healthy and operating normally.
- This is the deliberate, correct, designed-for trade-off a CP system makes.

---

## Worked Example: An AP System Under Partition

Consider a Dynamo-style leaderless system (conceptually similar to Cassandra or Riak; Amazon DynamoDB itself is not leaderless — each partition has a leader replica) with the same partition:

```
Partition occurs: [N1, N2, N3] | [N4, N5]
```

Both partitions continue accepting writes and serving reads independently:
- A client connected to `N1, N2, N3` can write a new value for key `K`.
- A different client connected to `N4, N5` can simultaneously write a *different* value for the same key `K`.
- Both writes succeed locally within their respective partition — assuming the configured quorum/consistency requirement (like `W=1` or `W=2` within a smaller effective replica set during the partition) can still be satisfied on each side independently.

When the partition heals, the system now has a **conflict**: two different values written to the same key during the partition, with no inherent way to know which "should" win without additional conflict resolution logic:

```
Conflict resolution strategies:
1. Last-write-wins (LWW): compare timestamps, keep the later one — simple, but can silently discard
   a legitimate concurrent write if clocks are even slightly skewed between the two partition sides
   (see 01-linux-systems / 09-observability on clock skew risks generally)
2. Vector clocks: track causal history per replica, detect TRUE concurrent writes (neither
   causally depends on the other) vs sequential writes, surfacing genuine conflicts to the
   application layer for resolution rather than silently picking one via LWW
3. Application-level merge (CRDTs - Conflict-free Replicated Data Types): data structures
   specifically designed so concurrent updates can always be merged deterministically and
   losslessly without conflict (e.g. a counter that merges by summing increments from each
   replica, rather than overwriting)
```

**The fundamental cost of choosing AP:**
- The system remains available during the partition (both sides keep serving requests), but **consistency is sacrificed**.
- The system (or the application built on it) must have an explicit strategy for reconciling the resulting conflicts once connectivity is restored.

**Gotcha:** "eventual consistency" only guarantees that, given no further writes and enough time for conflict resolution/anti-entropy processes to run, all replicas eventually converge to the same value — it says nothing about *which* value that will be or how long "eventually" actually takes.

---

## Quorum Systems: Tuning the C/A Trade-off Continuously

Many real systems (Cassandra, Riak) don't force a single fixed CP-or-AP choice but instead expose tunable quorum parameters per-operation:

```
N = total replicas for a given key
W = number of replicas that must acknowledge a write for it to succeed
R = number of replicas that must respond to a read for it to return a result

If W + R > N: the read and write sets are guaranteed to overlap by at least one replica,
              guaranteeing the read sees at least one copy reflecting the most recent write
              (strong only with strict quorums and completed, non-concurrent writes)

If W + R <= N: no overlap is guaranteed — a read might miss the most recent write entirely,
               returning stale data (eventual consistency, favoring availability/latency)
```

**Worked numeric example** (`N=3`, 3 replicas):

| Setting | `W+R` vs `N` | Consistency | Failure tolerance | Latency |
|---|---|---|---|---|
| `W=2, R=2` | `4 > 3` — overlap guaranteed (at least one replica is in both the write and read quorum) | Strong for completed, non-concurrent writes (overlap alone is not linearizability) | Exactly one replica failure (only 2 of 3 need to respond for a read or write) | Waits for 2 replicas |
| `W=1, R=1` | `2 <= 3` — no overlap guaranteed | Guarantee sacrificed entirely | 2 simultaneous replica failures (only 1 of 3 needs to be reachable) | Lower — waits only for the single fastest replica |

> **Key insight:** this tunability is why CAP, applied to real systems like Cassandra, is better understood as a continuous, per-operation dial rather than a single fixed architectural decision baked into the system at design time.

```sql
-- Cassandra: setting consistency level per-query
CONSISTENCY QUORUM;
SELECT * FROM orders WHERE order_id = 123;
```

---

## PACELC: Extending CAP Beyond Partition Behavior

CAP only describes behavior *during* a partition — the PACELC theorem (Abadi's extension) makes explicit that even in the **absence** of a partition, a system still faces a trade-off between **Latency** and **Consistency**:

```
PACELC: if Partition, choose between Availability and Consistency (as in CAP);
        Else (no partition), choose between Latency and Consistency.
```

This is the more complete practical framing:

| Replication mode | Everyday (non-partitioned) trade-off |
|---|---|
| Synchronous (waits for a replica acknowledgment before confirming a write, see Tier 1) | Chooses **consistency over latency** — pays a continuous latency cost (every write waits for a network round-trip to a replica) for stronger consistency at all times, not just during partitions |
| Asynchronous | The opposite trade-off — lower latency, weaker consistency — even when everything is operating normally with no partition in sight |

> **Key insight:** PACELC is frequently the more interview-relevant framing — most of a system's operational time is spent in the non-partitioned state, where the Latency-vs-Consistency trade-off (not Availability-vs-Consistency) governs day-to-day system behavior and design choices.
