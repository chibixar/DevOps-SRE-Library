# Deep Dive: Caching Strategies

## Cache-Aside (Lazy Loading)

The application code explicitly manages both reading from and populating the cache — the cache itself is "dumb," merely a key-value store the application decides when to check and when to populate.

```python
def get_user(user_id):
    cached = cache.get(f"user:{user_id}")
    if cached is not None:
        return cached
    user = db.query("SELECT * FROM users WHERE id = %s", user_id)
    cache.set(f"user:{user_id}", user, ttl=300)
    return user
```

**Characteristics**: the cache is only populated on a read that misses.

- **Upside** — data never read is never cached (no wasted cache space on unused data).
- **Miss cost** — a cache lookup (failed) *plus* the database query *plus* the cache write; a strictly higher latency path than a cache hit.
- **Cold-cache penalty** — meaningful immediately after a cache flush/restart, or for rarely-accessed keys.

**Gotcha — the cache-aside consistency gap**: between the database write and the corresponding cache invalidation/update, there's a window where the cache holds stale data.

- **Failure trigger** — the application updates the database, but the cache invalidation step fails or is delayed (a crash between the two steps, a network partition to the cache).
- **Result** — the cache can serve stale data indefinitely (until the TTL eventually expires), with no automatic correction mechanism.
- **Root cause** — cache-aside places the entire consistency burden on the application remembering to invalidate correctly, with no structural guarantee.

---

## Write-Through

The cache is updated synchronously as part of every write — the application writes to the cache, and the cache itself (or the surrounding write path) is responsible for also writing through to the backing store before considering the write complete.

```
Write path: Application -> Cache (write) -> Backing Store (write) -> Ack to Application
```

**Characteristics**:

- **Write latency** — every write incurs both the cache write and the backing-store write, combined, not parallel (write-through requires the backing-store write to actually succeed before considering the operation durable); higher than cache-aside's simpler "just write to the database" path.
- **Consistency** — no invalidation-gap window on the normal write path, unlike cache-aside, but consistency is **not** guaranteed: the cache and the backing store are two systems that are not updated atomically.
- **How it diverges** — a partial failure, concurrent writers applied in a different order, or a job writing straight to the database; keep a TTL as a safety net.

**Gotcha:** write-through doesn't help with cold-cache reads for keys that have never been written (only ever read from the backing store).

- **Consequence** — a write-through cache still needs a cache-aside-style fallback for genuinely novel reads.
- **In practice** — most real systems combine write-through (for freshness on writes) with cache-aside-style population (for first-time reads of previously un-cached data), not write-through as a complete, standalone strategy.

---

## Write-Behind (Write-Back)

The cache is updated immediately (fast, synchronous from the application's perspective), but the write to the backing store is deferred, batched, and performed asynchronously in the background.

```
Write path: Application -> Cache (write, ack immediately) -- [async, batched] --> Backing Store (eventually)
```

**Characteristics**: lowest write latency of the three patterns — the application only waits for the cache write, not the backing store.

- **Data loss window** — if the cache itself fails/crashes before the deferred backing-store write completes, that write is lost entirely, with no record of it ever having been intended; the backing store (the traditionally "durable" layer) was never actually reached.
- **Risk profile** — a meaningfully different and generally riskier durability trade-off than the other two patterns.

Appropriate only when one of these holds:

| Condition | Example / note |
|---|---|
| Loss-on-cache-failure risk is genuinely acceptable | Analytics event buffering where occasional loss is tolerable |
| The cache layer has its own independent durability guarantee | Some caching systems support persistence/replication specifically to mitigate this exact risk — at which point it resembles a database with a cache-like access pattern more than a pure ephemeral cache |

| | Cache-aside | Write-through | Write-behind |
|---|---|---|---|
| Write latency | Database write only | Cache + backing store, sequential | Cache only (lowest) |
| Consistency after write | Invalidation-gap window | Small gap, if all writes use this path | Backing store lags |
| Durability risk | None added | None added | Data loss window on cache failure |

---

## Cache Invalidation Strategies

| Strategy | Mechanism | Trade-off |
|---|---|---|
| TTL-based expiry | Entry automatically expires after a fixed duration | Simple, bounded staleness, but staleness up to the full TTL duration is always possible |
| Explicit invalidation on write | Application (or write-through logic) actively removes/updates the cache entry when the source changes | No staleness window if done correctly, but requires every write path to remember to invalidate (easy to miss a code path) |
| Event-driven invalidation | A change-data-capture stream or event bus notifies the cache layer of changes, decoupled from the write path itself | More robust than relying on every write path remembering to invalidate, but adds infrastructure complexity (CDC pipeline, event bus) |
| Versioned/generation-based keys | Each cache key includes a version number that's bumped on change (e.g. `user:123:v5`), making the "old" version naturally unreachable (not explicitly deleted, just never looked up again) | Avoids race conditions in explicit deletion, but requires a way to track/distribute the current version number, and old entries linger (wasting cache space) until naturally evicted by the cache's own memory-pressure eviction policy |

---

## Thundering Herd: The Cache-Expiry Stampede Problem

When a popular cache entry expires, and many concurrent requests arrive for that same key before any of them has repopulated it, **all** of those concurrent requests can simultaneously miss the cache and simultaneously hit the backing store.

- **Spike size** — a sudden, synchronized spike of backing-store load exactly proportional to how popular that specific key was.
- **Why it hurts** — it can overwhelm the backing store even though, under normal steady-state cache-hit conditions, that same backing store easily handles the actual (much lower) cache-miss rate.

**Mitigation: request coalescing (single-flight)**: ensure that when multiple concurrent requests miss the cache for the *same* key simultaneously, only **one** of them actually queries the backing store — the others wait for that single in-flight query to complete and then all receive the same result, rather than each independently hitting the backing store.

```python
import threading

_locks = {}
_locks_guard = threading.Lock()

def get_with_coalescing(key, fetch_fn):
    cached = cache.get(key)
    if cached is not None:
        return cached

    with _locks_guard:
        lock = _locks.setdefault(key, threading.Lock())

    with lock:
        # Re-check cache after acquiring the lock — another thread may have already populated it
        cached = cache.get(key)
        if cached is not None:
            return cached
        value = fetch_fn()
        cache.set(key, value, ttl=300)
        return value
```

This "double-checked locking" pattern (check cache, acquire a per-key lock, re-check cache, only then fetch) ensures that even under a thundering-herd scenario, exactly one request per key actually reaches the backing store, while all other concurrent requests for that same key wait briefly and then receive the freshly-cached result, rather than each independently stampeding the backing store.

**Mitigation: probabilistic early expiration**: rather than a hard TTL cutoff, probabilistically recompute/refresh a cache entry **before** its actual expiry, with increasing probability as the entry approaches its TTL.

- **Load spreading** — recomputation load is spread over a window of time rather than concentrated at the exact expiry instant.
- **Proactive refresh** — a small number of "early" requests refresh the cache before the hard expiry would otherwise cause a synchronized stampede among all remaining concurrent requesters.

```python
import math, random
import time

def get_with_probabilistic_early_expiry(key, fetch_fn, ttl=300, beta=1.0):
    entry = cache.get_with_metadata(key)  # returns (value, computed_at, computation_duration)
    if entry is None:
        value, duration = time_fetch(fetch_fn)
        cache.set(key, value, ttl=ttl, metadata={"computed_at": time.time(), "duration": duration})
        return value

    value, computed_at, duration = entry
    elapsed = time.time() - computed_at
    # XFetch algorithm: probabilistically treat the entry as "expired early"
    # with growing likelihood as elapsed time approaches ttl, scaled by how
    # long recomputation itself takes (duration) — this biases earlier
    # refresh for expensive-to-compute entries specifically.
    if elapsed - duration * beta * math.log(1.0 - random.random()) >= ttl:  # log <= 0, so this adds time
        value, duration = time_fetch(fetch_fn)
        cache.set(key, value, ttl=ttl, metadata={"computed_at": time.time(), "duration": duration})
    return value
```

This specific algorithm is a simplified version of the "XFetch" approach, originally described in a widely-cited paper on probabilistic cache expiration. It deliberately weights early-refresh probability by how expensive the entry is to recompute (`duration`):

| Entry type | Refresh behavior | Why |
|---|---|---|
| Expensive to recompute | Refreshed earlier/more conservatively | Avoids a late, synchronized expensive-recomputation stampede |
| Cheap to recompute | Can safely wait closer to its actual TTL | Even a stampede on a cheap computation is less damaging |

---

## Cache Stampede from Cold Starts: A Related But Distinct Problem

Distinct from the "popular key expires" thundering herd above: a **cold cache** (freshly deployed cache instance, or one that was just flushed/restarted) has zero entries.

- **Miss pattern** — the very first wave of traffic after a cache restart experiences a 100% miss rate simultaneously across potentially many different keys.
- **Not a single hot key** — the entire traffic volume hits the backing store at once.
- **Why it hurts** — the backing store may not be provisioned for it; it normally only sees the much smaller cache-miss fraction of traffic, not the full unfiltered volume.

**Mitigation: cache warming**: proactively populate a new/restarted cache instance with known-hot keys *before* directing live production traffic at it.

1. **Replay** — run a recorded sample of recent production traffic against the new cache instance, or
2. **Pre-load** — explicitly load a known list of frequently-accessed keys from a snapshot/export of the previous cache's contents.

> **Key insight:** warming ensures the cache is already substantially populated by the time it receives genuine production load, avoiding the full-volume backing-store exposure a cold start would otherwise cause.
