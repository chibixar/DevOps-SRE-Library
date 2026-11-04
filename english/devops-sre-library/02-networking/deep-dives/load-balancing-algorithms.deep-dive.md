# Deep Dive: Load Balancing Algorithms

## Why Algorithm Choice Is Not Cosmetic

The choice of load balancing algorithm interacts with request cost variance, backend capacity heterogeneity, connection reuse patterns, and failure modes in ways that can silently degrade a system far below its theoretical capacity if mismatched to the workload. This deep-dive covers the mechanics and failure modes of each major algorithm beyond the Tier 1 summary.

> **Gotcha:** a mismatched algorithm rarely fails loudly — it shows up as uneven backend utilization and tail latency well below theoretical capacity.

---

## Round Robin and Its Failure Mode

Plain round robin cycles through backends in fixed order, one request (or one new connection) at a time, assuming uniform backend capacity and uniform request cost. It fails in two common scenarios:

1. **Heterogeneous backend capacity**: if backends have different capacity (e.g. a mixed fleet during a rolling instance-type migration), round robin sends equal load to unequal-capacity machines, overloading the smaller ones. Weighted round robin addresses this by assigning each backend a weight proportional to its capacity, causing it to receive a proportionally larger share of the rotation.
2. **Connection-level vs request-level round robin**: round robin often operates at connection-establishment time (common for L4 load balancers or any setup with persistent/keep-alive connections) rather than per-request.
   - **Failure** — when requests vary significantly in cost, whichever backend happens to receive a long-lived connection serving a sequence of expensive requests becomes overloaded, while other backends with cheap, short connections sit idle.
   - **Consequence** — this is specifically why L7 (per-request) load balancing with HTTP/2 multiplexing-aware balancers tends to achieve better load distribution for workloads with variable request cost than L4 connection-level round robin.

> **Gotcha:** round robin balances connections or requests, not work — variable request cost defeats it.

---

## Least Connections

Routes each new connection/request to whichever backend currently has the fewest active connections. This adapts automatically to variance in request duration (a backend stuck processing several slow requests naturally receives fewer new ones) without needing to know request cost in advance.

**Failure mode**: least-connections requires the load balancer to maintain accurate, low-latency state about each backend's current connection count.
- **Horizontally scaled LB tier** — multiple LB instances, each independently tracking connection counts without sharing state; each LB only sees its own slice of traffic to each backend.
- **Result** — decisions based on incomplete global state, causing load imbalance that looks like least-connections "not working" when the LB tier's lack of shared state is the real cause.
- **True global least-connections requires** either:
  - A single LB instance — a scalability bottleneck, or
  - A shared, low-latency connection-count store — added complexity and a new potential bottleneck/SPOF.

---

## Weighted Algorithms and Dynamic Weight Adjustment

| Weighting | What it solves |
|---|---|
| Static weights (assigned once, reflecting known relative backend capacity) | Heterogeneous-but-stable capacity differences |
| Dynamic weight adjustment (weights continuously recalculated from live backend health signals — response latency, error rate, CPU utilization reported via health check or sidecar) | Capacity that varies over time (e.g. a backend temporarily slow due to a GC pause or a cold cache), without manual reconfiguration |

This is the mechanism behind "outlier detection" in modern service mesh data planes (Envoy's outlier detection, for instance): a backend returning errors or behaving as a statistical outlier is ejected from the pool for a cooldown period (longer on each repeat ejection), then returned to it — avoiding both the "one bad backend drags down the whole fleet" problem and the "permanently blacklist a backend that already recovered" problem.

> **Gotcha:** dynamic weighting reacts to the signals it is fed — a latency signal that lags or a health check that is too shallow makes it eject the wrong backends or none at all.

---

## Consistent Hashing for Session Affinity

**Session affinity** ("sticky sessions") — backends need to repeatedly receive requests from the same client, useful when per-connection state like an in-memory cache or a WebSocket session lives only on one backend instance.

**Naive approach** — hash the client identifier (IP, cookie, session token) modulo the number of backends.
- **Fatal flaw** — adding or removing even one backend changes the modulus, remapping nearly every client to a different backend simultaneously.
- **Effect** — a massive cache-invalidation or session-loss event exactly when the backend pool changes (scaling events, deploys, failures).

**Consistent hashing** solves this:
1. Map both backends and keys onto a hash ring — a circular hash space, typically using a well-distributed hash function like MurmurHash or SHA-based hashing truncated to a ring position.
2. Route each key to the first backend found walking clockwise from the key's position on the ring.
3. When a backend is added or removed, only the keys that would have mapped to the ring segment immediately preceding that backend's position are affected — on average, only `1/N` of keys remap when the Nth backend changes, rather than nearly all of them.

```
Ring (simplified, 4 positions shown):
   B1 ---- B2 ---- B3 ---- B4 ---- (wraps to B1)
Key K1 hashes between B1 and B2 -> routes to B2
Key K2 hashes between B3 and B4 -> routes to B4

If B2 is removed:
   B1 ---- [gap] ---- B3 ---- B4 ----
Key K1 now routes to B3 (walks clockwise past the gap) — only keys that were routed to B2 are affected
```

**Virtual nodes**:
- **Problem** — a raw consistent hash ring with few physical backends can distribute keys unevenly; a backend might, by chance, own a disproportionately large or small arc of the ring.
- **Standard fix** — assign each physical backend multiple virtual positions on the ring (e.g. 100-200 virtual nodes per physical backend).
- **Effect** — smooths the distribution to approximate proportional, even load regardless of how unluckily the physical backends happened to hash.

> **Gotcha:** consistent hashing without virtual nodes trades remap storms for permanent hot spots.

(See `17-system-design/deep-dives/consistent-hashing-sharding.deep-dive.md` for the sharding/data-distribution application of this same technique.)

---

## Power of Two Choices (P2C)

Rather than tracking exact global state for every backend (expensive to maintain accurately at scale, as noted under Least Connections above), P2C picks two backends at random and routes to whichever of the two currently has fewer active connections (or lower latency, depending on implementation). 

**The surprising theoretical result** (from randomized load balancing theory):
- **Near least-connections quality** — load distribution close to full least-connections, with dramatically less coordination overhead and no need for globally consistent state.
- **Exponential improvement** — checking just 2 random choices instead of all N backends reduces the maximum load imbalance exponentially compared to pure random selection.
- **Diminishing returns** — rapidly diminishing gains from checking more than 2.

**Where it's used** — P2C (or variants like P2C with weighted/EWMA latency scoring) is the default or recommended algorithm in several modern load balancers and service mesh data planes (Envoy, Linkerd) for high-throughput scenarios where exact global least-connections tracking would be a bottleneck.

> **Key insight:** two random samples beat perfect global state at scale — the coordination cost of "exact" outweighs its accuracy gain.

---

## Health Checking: Active vs Passive

| | Active health checks | Passive health checks |
|---|---|---|
| Mechanism | LB proactively probes a dedicated endpoint on a timer | LB observes real traffic outcomes (errors, timeouts, latency) |
| Detection speed | Bounded by probe interval, independent of real traffic | Immediate on real request failure, but requires actual traffic to detect |
| Overhead | Extra synthetic traffic to every backend continuously | None, piggybacks on real traffic |
| Blind spots | A shallow health endpoint (returns 200 without exercising real dependencies) can be "healthy" while the actual request path is broken | Needs some traffic volume to statistically distinguish a truly unhealthy backend from one bad request |

Production systems typically combine both: active health checks for coarse up/down detection (and to catch problems before real traffic arrives, e.g. right after a deploy), passive health checks (outlier detection) for fine-grained, traffic-pattern-aware ejection of backends that are technically "up" per the shallow check but actually degraded for real requests.

**The "health check doesn't exercise real dependencies" failure mode in depth**:
- **Anti-pattern** — a `/health` endpoint that simply returns `200 OK` unconditionally, or only checks that the process is running, without checking database connectivity, downstream dependency health, or disk space.
- **Failure** — a backend experiencing database connection exhaustion fails essentially all real requests while continuing to report healthy to a shallow check; the load balancer keeps routing traffic to it, worsening the user-facing outage.
- **Proper design** — exercise enough of the real request path's dependencies to be a meaningful signal, while staying cheap enough (and appropriately rate-limited/circuit-broken on the backend side) not to itself become a load problem, or a false-negative source if a *non-critical* dependency has a transient blip.

---

## DSR (Direct Server Return)

In DSR mode, the load balancer only handles inbound request traffic — response traffic flows directly from the backend to the client, bypassing the load balancer entirely.
- **Backend requirement** — respond as if it owns the load balancer's VIP (virtual IP), typically via a loopback interface alias.
- **ARP suppression** — careful suppression so the backend doesn't actually claim the VIP at the network layer in a way that conflicts with the real load balancer.

```text
client --request--> LB (VIP) --request--> backend (VIP on loopback, ARP suppressed)
   ^                                          |
   +---------------- response ----------------+   (bypasses the LB)
```

**Why it matters**: DSR dramatically reduces load balancer throughput requirements for response-heavy workloads (e.g. serving large files or video), since the LB only ever processes the (typically much smaller) request traffic, not the response traffic.

**Trade-offs**:
- **Operational complexity** — backend-side network configuration.
- **No response visibility** — loss of the LB's ability to modify/inspect responses, since it never sees them.
- **L7 incompatibility** — breaks any functionality dependent on seeing the response: response header manipulation, response-based health signals, response caching.

> **Gotcha:** a backend that answers ARP for the VIP steals traffic from the LB — DSR misconfigurations look like random, host-specific connection failures.
