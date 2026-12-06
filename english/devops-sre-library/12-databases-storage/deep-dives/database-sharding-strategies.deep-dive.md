# Deep Dive: Database Sharding Strategies

(Tier 1 `12-databases-storage/databases-storage.md` summarizes the three sharding strategies in table form. `17-system-design/deep-dives/consistent-hashing-sharding.deep-dive.md` covers the hashing-ring mechanics that make hash-based resharding operationally tractable in detail — this deep-dive focuses on shard-key selection consequences and the resharding problem specifically at the database-operations layer.)

---

## Range-Based Sharding: Simplicity at the Cost of Hot Shards

Range-based sharding assigns contiguous key ranges to each shard — shard 1 owns keys 1-1,000,000, shard 2 owns 1,000,001-2,000,000, and so on.
- **Strength** — simple to reason about; supports efficient range queries (a query for "all orders between ID 500,000 and 600,000" touches exactly one shard).
- **Weakness** — a specific, severe failure mode for sequential or time-ordered keys.

```
Shard boundaries (auto-incrementing order_id):
Shard 1: 1 - 10,000,000
Shard 2: 10,000,001 - 20,000,000
Shard 3: 20,000,001 - 30,000,000  <- the CURRENT shard, since order_id is monotonically
                                      increasing and we're currently at order ~24,000,000
```

**Why this matters:**
- Every new row has a key *larger* than every existing key (true for auto-incrementing IDs, true for timestamp-based keys like event logs).
- So every new write, for the entire lifetime of the current range, lands on exactly one shard.
- Shards 1 and 2 sit essentially idle for writes (only serving historical reads) while Shard 3 absorbs 100% of write traffic, growing hotter as insert volume increases.

**Gotcha:** splitting the hot shard doesn't end the problem — at that point the *new* current shard inherits the exact same problem.

---

## Hash-Based Sharding: Even Distribution, Expensive Ranges

Hashing the key before assigning a shard (`shard = hash(key) % N` naively, or consistent-hashing-ring-based in production systems — see the system-design deep-dive) scatters sequential keys uniformly across all shards, directly solving the hot-shard problem above: consecutive order IDs land on effectively random shards, spreading write load evenly.

```
order_id=24,000,001 -> hash() -> shard 2
order_id=24,000,002 -> hash() -> shard 7  (adjacent key, unrelated shard)
order_id=24,000,003 -> hash() -> shard 1
```

**The trade-off this creates:**
- A range query ("all orders between ID 24,000,000 and 24,000,100") that was single-shard under range-based sharding now requires querying *every* shard and merging results application-side — the 100 consecutive keys are scattered unpredictably across all N shards.
- This is the direct, unavoidable inverse of the hot-shard fix.

> **Key insight:** you cannot have both perfectly even write distribution *and* cheap range queries over sequential keys with a single sharding scheme — the property that evenly distributes writes (scattering adjacent keys) is exactly the property that makes range scans expensive (adjacent keys are no longer co-located).

---

## Directory-Based Sharding: Flexibility at the Cost of a New Dependency

A directory-based scheme introduces an explicit lookup service — a separate, authoritative mapping from key (or key range/hash bucket) to physical shard, consulted on every request before routing to the actual data shard.

```
Client -> Directory Service: "which shard owns customer_id=48213?"
Directory Service -> returns: "shard-7"
Client -> queries shard-7 directly
```

**Why this is more flexible than fixed range or hash schemes:**
- The mapping is just data in the directory service.
- Rebalancing (moving a specific customer's data to a different shard, e.g. for tenant isolation, load rebalancing, or migrating a specific high-value customer to dedicated hardware) is a targeted update to one directory entry.
- It is not a structural recomputation affecting a wide swath of keys the way range-boundary changes or hash-function changes would be.

**Gotcha:** this flexibility comes at the direct cost of a new critical-path dependency and potential single point of failure.
- **Hard floor** — every data access first requires successfully querying the directory service, so its availability and latency bound the availability/latency of literally every downstream query.
- **Outage impact** — a directory service outage doesn't degrade the sharded database's availability, it *fully* removes it (no client can determine where to even send its query).
- **Mitigation** — make the directory service itself highly available and heavily cached client-side (with a cache-invalidation strategy for when mappings change).
- **Residual cost** — the dependency doesn't disappear, it's just made more resilient; it remains an additional moving part that pure range- or hash-based schemes don't require at all.

---

## Resharding Mechanics: Why Changing Shard Count After the Fact Is Hard

All three strategies face the same underlying operational problem once a shard needs to be added (to absorb growth) after data already exists:
- **Existing data must physically move** to honor whatever new mapping is introduced.
- The three schemes differ dramatically in how much data a resharding event actually requires moving.

```
Range-based resharding: splitting a hot shard's range in two means migrating roughly
  half of that shard's data to the new shard -- a large, single-shard-scoped but still
  substantial migration, and importantly, affects ONLY the shard being split, not every
  shard in the cluster (an advantage over naive hash-modulo, see below).

Naive hash-modulo resharding: changing N (total shard count) changes `key % N` for
  nearly every key simultaneously -- see the consistent-hashing deep-dive's worked
  numeric example (N=10 -> N=11 moves ~91% of all keys). This is why production
  hash-based sharding schemes use consistent hashing specifically, not naive modulo,
  to bound resharding cost to ~1/N of the dataset instead of near-total reshuffle.

Directory-based resharding: moving any single key's data to a new shard is just
  migrating that one key's data plus updating one directory entry -- the smallest-
  granularity, most incremental resharding operation of the three, precisely because
  the mapping itself is arbitrary and explicit rather than derived from a formula
  that must stay globally consistent.
```

**Gotcha:** resharding is never purely a metadata operation regardless of scheme — the actual bytes of data must be copied from old shard to new shard.
- **In-flight keys** — during the copy window, the system must decide how reads/writes for migrating keys are handled: dual-write, redirect-on-miss, or a brief availability gap for just that key range.
- **Two costs** — the *theoretical* cost (how many keys move) is only half the story; the *mechanical* migration process (rate-limited background copy, verification, cutover) determines how long and how risky the event is in practice.
- **Every scheme pays it** — the mechanical cost exists for every scheme, just scaled by how much data each scheme's resharding event requires moving.

---

## Worked Example: An Auto-Incrementing ID Creating a Hot Shard

An e-commerce platform shards its `orders` table by `order_id`, range-based, across 4 shards, each initially provisioned to handle 2,000 writes/second:

```
Shard 1: order_id 1 - 25,000,000           (historical, effectively write-idle)
Shard 2: order_id 25,000,001 - 50,000,000  (historical, effectively write-idle)
Shard 3: order_id 50,000,001 - 75,000,000  (historical, effectively write-idle)
Shard 4: order_id 75,000,001 - 100,000,000 (CURRENT -- every new order lands here)
```

**What happens under load:**

| Phase | Write volume | Effect |
|---|---|---|
| Baseline | 1,800 new orders/second sustained | Approaching Shard 4's 2,000/sec provisioned capacity |
| Seasonal sales spike | 3,500 orders/second sustained | Shard 4 alone absorbs the full 3,500/sec — nearly double its provisioned capacity |
| Shards 1-3 during the spike | Essentially idle | Serving only occasional historical-order read queries; hardware almost entirely unused |
| Shard 4 during the spike | Overloaded | Write latency degrades sharply — queueing, lock contention on the table's own insert hot-page, replication lag to Shard 4's own read replicas |

**Gotcha:** scaling out by adding a 5th shard does not fix this — the new Shard 5 simply becomes the new "current" shard and inherits the identical 100%-of-writes problem the moment order_id crosses its lower boundary. The fundamental mismatch (sequential key, range-based shard assignment) is unaffected by adding more shards of the same kind.

**The fix**: re-shard using a hash of `order_id` (or a hash of `customer_id` if customer-scoped range queries — "all of this customer's orders" — are the dominant access pattern worth preserving co-location for) rather than the raw sequential value, distributing new writes evenly across all shards regardless of insertion order.
- **Migration cost** — a full resharding migration; moving from range-based to hash-based placement is not incremental, since every row's shard assignment changes under the new scheme.
- **Gain** — permanently removes the structural hot-shard problem; no future shard addition will concentrate write load onto a single "current" shard again.
- **Loss** — cheap range-scoped queries by `order_id`, which must be weighed against whichever access pattern (if any) actually depended on that ordering.

> **Key insight:** this is the general shard-key-selection principle from Tier 1 — shard key choice should be driven by dominant access pattern, not by whichever column looks like the natural primary key in isolation.
