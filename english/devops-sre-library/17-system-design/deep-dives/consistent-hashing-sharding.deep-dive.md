# Deep Dive: Consistent Hashing & Sharding

(Core consistent-hashing ring mechanics are also covered in `02-networking/deep-dives/load-balancing-algorithms.deep-dive.md` for the load-balancing application of this technique — this deep-dive focuses specifically on its application to data sharding/distribution, with worked numeric examples.)

---

## The Resharding Problem Consistent Hashing Solves

Naive modulo-based sharding (`shard = hash(key) % N`) ties every key's shard assignment to the current total shard count `N` — adding or removing even a single shard changes `N`, which changes the modulo result for nearly every key, requiring nearly the entire dataset to be reshuffled across shards simultaneously.

**Worked numeric illustration**:
- With `N=4` shards, key `K` with `hash(K)=17` maps to shard `17 % 4 = 1`.
- Adding a 5th shard changes this to `17 % 5 = 2` — a different shard entirely.
- This isn't a coincidence specific to this one key; changing the modulus essentially randomizes the mapping for the vast majority of keys — roughly `N/(N+1)` of all keys change shard assignment when going from `N` to `N+1` shards, which for reasonably large `N` approaches "almost everything moves."

```
N=4 -> N=5 resharding with naive modulo: ~80% of keys change shard assignment
N=10 -> N=11: ~91% of keys change shard assignment
N=100 -> N=101: ~99% of keys change shard assignment
```

This makes naive modulo-based resharding operationally catastrophic at any meaningful scale — a single shard addition (routine capacity scaling) would require moving nearly the entire dataset, which is both enormously expensive (network/IO cost) and risky (extended inconsistency window during the mass migration).

---

## Consistent Hashing: The Ring Construction in Detail

Map both shards (or nodes, servers — the technique applies identically regardless of what's being distributed) and data keys onto the same circular hash space (conventionally visualized as a ring, typically using a hash function producing a fixed-size output, e.g. a 32-bit or 160-bit hash truncated/mapped onto the ring's position space).

```
Hash space: 0 to 2^32 - 1 (conceptually a circle, wrapping from max back to 0)

Shard A -> hash("ShardA") = position 500,000,000
Shard B -> hash("ShardB") = position 1,800,000,000
Shard C -> hash("ShardC") = position 3,200,000,000

Key K1 -> hash(K1) = position 600,000,000  -> walks clockwise, first shard found: Shard B
Key K2 -> hash(K2) = position 2,000,000,000 -> walks clockwise, first shard found: Shard C
Key K3 -> hash(K3) = position 4,000,000,000 -> wraps around past the max, first shard
                                                 found going clockwise from 0: Shard A
```

**Resharding with the ring approach**: adding a new Shard D at position `2,500,000,000`:
- **Affected** — only keys that previously mapped to the *next* shard clockwise from D's new position (Shard C, in this example, since D now sits between B and C).
- **Specifically** — only keys whose hash falls between B's position and D's new position (previously routed all the way to C) now route to D instead.
- **Unaffected** — every other key (those between A and B, or between D and C, or between C and A wrapping around).

```
Before adding D: keys between B (1.8B) and C (3.2B) -> all route to C
After adding D at 2.5B: keys between B (1.8B) and D (2.5B) -> now route to D (NEW)
                         keys between D (2.5B) and C (3.2B) -> still route to C (UNCHANGED)

Only the keys in the (B, D) range moved — everything in (D, C), (C, A), and (A, B) is untouched.
```

This is the core mathematical property that makes consistent hashing valuable: adding or removing one shard affects, on average, only `1/N` of the total keyspace (where `N` is the number of shards), not a number approaching the entire dataset — a dramatic, qualitative improvement over naive modulo hashing's near-total-reshuffle behavior.

---

## Virtual Nodes: Solving the Uneven Distribution Problem

A raw ring with only a few physical shards, each occupying exactly one position, can suffer from poor load distribution purely due to the arbitrary nature of where each shard's hash happens to land — one shard might, by chance, "own" a disproportionately large arc of the ring (responsible for a much larger fraction of keys) than another.

**Worked illustration of the problem**: with 3 shards randomly placed on a ring, it's entirely plausible (not even unlikely) for one shard to end up owning 60% of the ring's circumference while another owns only 10% — purely due to where their hash values happened to fall, with no relation to their actual intended capacity.

**The virtual nodes solution**: instead of each physical shard occupying one position on the ring, each physical shard is assigned **many** virtual positions (commonly 100-200+ per physical shard), each independently hashed to a different point on the ring.

```
Physical Shard A -> virtual nodes at positions: 500M, 1.2B, 2.1B, 2.9B, 3.7B, ... (150 total)
Physical Shard B -> virtual nodes at positions: 300M, 900M, 1.8B, 2.5B, 3.3B, ... (150 total)
Physical Shard C -> virtual nodes at positions: 100M, 700M, 1.5B, 2.3B, 4.0B, ... (150 total)
```

With enough virtual nodes per physical shard (the law of large numbers working in your favor as the virtual node count increases), the *statistical* distribution of ring ownership converges toward proportional to each physical shard's actual virtual node count:
- **Equal virtual node counts** — ownership converges toward roughly equal.
- **Shard A provisioned with twice the capacity of B and C** — giving it twice as many virtual nodes achieves a correspondingly weighted, proportional distribution.

```
Rule of thumb: more virtual nodes per physical shard -> smoother, more even distribution,
at the cost of more ring metadata to maintain/distribute (position -> physical shard
mapping for every virtual node, not just one entry per physical shard)

Client-side hashing rings often use 100-300 virtual nodes per physical node; databases with
smarter token placement use far fewer (Cassandra 4.0 cut the num_tokens default from 256 to 16).
```

---

## Weighted Consistent Hashing: Heterogeneous Shard Capacity

Extending virtual nodes naturally handles heterogeneous shard capacity (some physical shards with more storage/throughput capacity than others, e.g. after a rolling hardware upgrade introduces larger instances alongside older smaller ones): simply assign virtual node counts proportional to each physical shard's relative capacity.

```
Shard A (standard capacity): 100 virtual nodes
Shard B (standard capacity): 100 virtual nodes
Shard C (2x capacity, newer/larger hardware): 200 virtual nodes

Expected long-run key distribution: A ≈ 25%, B ≈ 25%, C ≈ 50% (proportional to virtual node count)
```

This is a direct, elegant generalization of the basic technique — no new algorithm is needed, just proportionally more virtual node assignments for higher-capacity shards, achieving load distribution proportional to actual capacity rather than naive equal distribution across heterogeneous hardware.

---

## Replication on Top of Consistent Hashing

Many systems (Cassandra, DynamoDB) combine consistent hashing for primary placement with a replication strategy that also uses the ring structure:
- **Placement** — a key's data is stored not just on the first shard found walking clockwise from its hash position, but on the next `N` **distinct physical shards** encountered continuing clockwise.
- **Skip rule** — additional virtual nodes belonging to the same physical shard already counted are skipped, to ensure genuine physical diversity, not just counting more virtual-node "hits" on the same physical machine.

```
Key K hashes to a ring position between virtual nodes belonging to physical Shard B.
With replication factor 3, continuing clockwise from that position, the system finds
the next 3 DISTINCT physical shards it encounters (which might be B, then C, then A,
skipping over any additional virtual nodes that also belong to B or C that it passes
along the way) -- K's data is replicated across physical shards B, C, and A.
```

**Why this provides natural failure-domain awareness, with an important caveat**:
- **What you get** — because replicas are physical-shard-distinct by construction, losing any single physical shard still leaves the data available on the remaining replicas.
- **The caveat** — a naive implementation doesn't automatically account for *correlated* failure domains (e.g. multiple physical shards happening to reside in the same datacenter rack, or the same availability zone).
- **Production fix** — implementations such as Cassandra's "rack-aware" and "datacenter-aware" replication strategies extend the basic ring-walk algorithm to explicitly skip over replicas that would land in the same already-represented failure domain.
- **Result** — replicas are spread not just across distinct physical shards but across distinct physical *failure domains* (racks, AZs).

> **Key insight:** the same failure-domain-diversity reasoning covered in `03-cloud-aws`'s multi-AZ architecture discussions, applied here at the data-replication-placement layer specifically.

---

## Rebalancing in Practice: Bounded, Gradual Data Movement

When a shard is added to (or removed from) a consistent-hashing-based cluster, the actual data movement (not just the theoretical key-remapping calculation) must physically copy the affected key range's data to its new owning shard.
- **How** — typically a background, rate-limited process, not an instantaneous cutover.
- **Why rate-limited** — to avoid overwhelming the cluster's I/O/network capacity with a sudden migration burst.
- **Serving during transition** — the system continues serving both old and new mappings correctly during the transition window, often via a brief dual-write or redirect-on-miss mechanism (reading from the old location if not yet found at the new one) until the migration for that specific range completes.

```
Rebalancing process (conceptual):
1. New shard D is added to the ring's metadata/configuration.
2. The specific key range affected (previously owned by C, now owned by D per the
   ring calculation) is identified.
3. A background migration process copies that specific key range's data from C to D,
   at a controlled, rate-limited pace (to avoid saturating network/disk I/O and
   impacting live traffic).
4. During migration, reads/writes for keys in the affected range may be routed to
   EITHER C or D depending on the specific system's chosen consistency strategy during
   transition (some systems accept brief inconsistency, others coordinate more strictly).
5. Once migration completes and is verified, C's copy of that range's data is deleted,
   and the ring's authoritative mapping is fully transitioned to D.
```

This bounded, incremental rebalancing process (data movement proportional to `1/N` of the dataset, not the whole dataset, per the core consistent-hashing property) is what makes the technique operationally practical for live, continuously-scaling production systems.

> **Key insight:** the theoretical "only 1/N of keys move" property translates directly into "only 1/N of the data needs to be physically copied during a rebalance" — a dramatically more manageable operation than the near-total-reshuffle a naive modulo scheme would require for the same shard-count change.
