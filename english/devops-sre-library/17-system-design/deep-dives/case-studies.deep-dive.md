# Deep Dive: System Design Case Studies

Fully worked examples applying the Tier 1 framework end-to-end. Each case study follows the same six-step sequence, with concrete numbers and explicit trade-off discussion, demonstrating what a complete answer actually looks like rather than describing the framework abstractly.

---

## Case Study 1: URL Shortener

### Step 1: Clarify Requirements

**Functional**: given a long URL, generate a short, unique alias; given a short alias, redirect to the original long URL. Explicitly out of scope: user accounts/custom aliases, analytics dashboards (though we'll note where they'd hook in), link expiration (we'll mention it as an extension).

**Non-functional**:
- **Read-heavy** — redirects vastly outnumber creations; assume 100:1 or higher, typical for this kind of system.
- **Low-latency redirects** — users clicking a link expect near-instant redirect.
- **Eventual consistency acceptable for creation** — a few seconds' delay before a brand-new short link is globally available is tolerable.
- **Read availability > write availability** — a temporary inability to create new short links is less damaging than redirects failing for existing links.

### Step 2: Estimate Scale

```
Assume: 100 million new short URLs created per month
       -> ~100,000,000 / (30 * 86,400) ≈ 40 creates/second average

Assume 100:1 read:write ratio -> ~4,000 redirects/second average
Peak (3x average, consumer traffic pattern) -> ~12,000 redirects/second peak

Storage: each mapping record ≈ 500 bytes (short code, long URL, metadata, timestamp)
100M new records/month * 500 bytes ≈ 50 GB/month ≈ 600 GB/year
-- notably small; this system is NOT storage-bound, it's redirect-latency and
   read-throughput bound, which should directly inform where design effort concentrates
```

### Step 3: High-Level Design

```
Write path:  Client -> API server -> [generate short code] -> Database (write) -> return short URL
Read path:   Client -> [short URL request] -> Cache (check first) -> [miss] -> Database -> Cache (populate) -> 302 redirect
```

Given the extreme read:write skew, the design should be read-path-optimized from the outset: a cache layer in front of the database is not an optional add-on here, it's close to load-bearing for the system to function at the estimated read scale without a disproportionately large database fleet.

### Step 4: Data Model

```
ShortURL: { short_code (PK), long_url, created_at, creator_id (nullable), click_count (optional) }
```

Access pattern: redirect lookup is a pure key-value lookup by `short_code` — no joins, no complex queries needed. This directly argues for a NoSQL key-value store (DynamoDB, or even a simpler Redis-backed primary store for extremely hot data) over a relational database, since the relational model's strengths (joins, complex queries, transactions) aren't needed anywhere in this access pattern.

### Step 5: Deep Dive — Short Code Generation

This is the single most interesting design decision in this problem, and the natural deep-dive focus.

**Option A: Random generation + collision check**
```
Generate a random 7-character base62 string (62^7 ≈ 3.5 trillion possible codes).
Check if it already exists in the database; if so, regenerate and retry.

Trade-off: simple, but requires a database uniqueness check on EVERY creation.
A single insert rarely collides (the odds equal the fraction of the space already
used, ~0.003% after 100M codes), but across all inserts collisions are certain
(birthday paradox: likely after only ~2M codes), so check-and-retry is mandatory
-- do it atomically with a unique constraint or conditional put.
```

**Option B: Counter-based encoding**
```
Maintain a globally unique, monotonically increasing counter (e.g. via a dedicated
counter service, or a database auto-increment, or a distributed ID generator like
Twitter's Snowflake). Encode the counter value directly into base62.

Trade-off: NO collision possible by construction (each counter value is used exactly
once), eliminating the collision-check read entirely. Downside: short codes become
SEQUENTIALLY PREDICTABLE (code N+1 is guaranteed to exist right after code N is
created), which leaks information (approximate creation order, approximate total
URL count) and makes enumeration/scraping trivially easy unless the counter value
is obfuscated before encoding (e.g. XOR with a secret, or using a non-sequential
bijective function over the counter space) -- a MUST-ADDRESS follow-up if choosing
this approach, not an optional nicety.
```

**Option C: Pre-generated code pool**
```
A background process continuously generates and stores unused, pre-validated short
codes in a pool; the creation API simply pulls one from the pool (an operation that
can be made very fast and doesn't need a collision check per request, since the pool
is pre-validated as unique).

Trade-off: adds the operational complexity of managing a pool-replenishment background
process and a pool-exhaustion failure mode as a new risk to design around, in exchange
for very fast, collision-free allocation on the hot creation path.
```

**Chosen approach for this case study**: Option C (pre-generated pool), explicitly reasoning through the trade-off:
- The creation path's latency matters less than redirect-path latency (per our stated non-functional requirements).
- We still want to avoid per-request collision-check database round-trips at 40 creates/second sustained.
- A pre-generated pool amortizes the generation/validation cost into a background process, decoupling it from the user-facing creation request's critical path entirely.

### Step 6: Trade-offs & Bottlenecks

- **Bottleneck as scale grows 100x**: the cache layer's hit rate becomes the dominant factor — if hit rate degrades (e.g. due to an extremely long tail of rarely-accessed short URLs that don't stay warm in cache), the database read load could approach the full 400,000 redirects/second, which would require either a much larger database read-replica fleet or accepting a lower cache hit rate's cost explicitly.
- **Single point of failure**: the short-code pool-generation background process — if it fails and the pool is exhausted, new URL creation halts entirely (though existing redirects continue working fine, consistent with our stated priority that redirect availability matters more than creation availability).
- **What we explicitly traded away**: global strong consistency for creation, in exchange for lower write latency and higher availability.
  - A newly created short URL might take a few seconds to propagate to all cache/database replicas in a multi-region deployment.
  - Acceptable given our stated non-functional requirements, but would need revisiting if a requirement like "short URL must be immediately usable worldwide the instant it's created" were introduced.

---

## Case Study 2: Rate Limiter

### Step 1: Clarify Requirements

**Functional**: limit the number of requests a client (identified by API key, user ID, or IP) can make within a given time window; reject requests exceeding the limit with an appropriate error response.

**Non-functional**:
- **Fleet-wide correctness** — must work correctly across a horizontally-scaled fleet of API servers; per-server limiting would allow a client to exceed the intended global limit by simply hitting different servers.
- **Minimal added latency** — the rate-limiting check is on the hot path for essentially all traffic.
- **Degradation tolerance** — should tolerate the rate-limiting infrastructure itself being briefly degraded without taking down the entire API; fail open vs fail closed is an explicit design decision to surface.

### Step 2: Estimate Scale

```
Assume the overall API handles 50,000 requests/second across all clients combined.
EVERY one of these requests needs a rate-limit check -- this is not a small subset
of traffic, it's effectively all of it, meaning the rate limiter's own throughput
and latency directly become part of the critical path for the entire API's performance.
```

### Step 3: High-Level Design

```
Client -> API Gateway/Server -> [Rate Limiter check] -> [if within limit] -> Actual API logic
                                       |
                                 Shared counter store (Redis, typically)
```

A **shared, centralized counter store** (not per-server local counting) is necessary to satisfy the "correct limiting across a horizontally-scaled fleet" requirement. Redis is the typical choice here specifically because it offers both:
- **Low latency** — sub-millisecond typical.
- **Atomic increment operations** — needed for correctness under concurrent access from many API server instances simultaneously.

### Step 4: Data Model

```
Key: rate_limit:{client_id}:{window_identifier}
Value: current request count within this window
TTL: set to the window duration, so old window counters automatically expire
```

### Step 5: Deep Dive — Algorithm Choice

**Fixed window counter**:
```
Increment a counter for the current time window (e.g. "requests in the current minute");
reject if it exceeds the limit; counter resets at the window boundary.

Flaw: a client can send up to 2x the intended limit by timing requests around a window
boundary (e.g. limit of 100/minute: send 100 requests in the last second of minute 1,
then immediately another 100 in the first second of minute 2 -- 200 requests in
effectively 2 seconds, despite a nominal "100/minute" limit).
```

**Sliding window log**:
```
Store a timestamp for every individual request; count how many timestamps fall within
the trailing window (e.g. the last 60 seconds) on each check, rejecting if over limit.

Precisely correct (no boundary-gaming flaw), but storage cost scales with request
volume (storing every individual timestamp, not just a counter) -- expensive at
high request rates per client.
```

**Sliding window counter (approximation)**:
```
Combine the current fixed window's count with a weighted portion of the previous
window's count, weighted by how far into the current window we are:

estimated_count = current_window_count + previous_window_count * (1 - elapsed_fraction_of_current_window)

This approximates the sliding window log's accuracy at a fraction of its storage cost
(just two counters per client, not a timestamp per request), with a small, generally
acceptable margin of estimation error.
```

**Token bucket**:
```
Each client has a "bucket" that refills with tokens at a steady rate (e.g. 100
tokens/minute, refilling continuously or in small increments rather than all-at-once),
up to a maximum bucket capacity (allowing some burst above the steady-state rate).
Each request consumes one token; requests are rejected if the bucket is empty.

Naturally allows bursting (a client that hasn't made requests recently has a full
bucket and can burst), which the fixed/sliding window approaches don't inherently
support without additional logic -- a genuine behavioral difference, not just an
implementation detail, and worth explicitly asking the interviewer/stakeholder
whether bursting should be allowed, since it changes which algorithm is actually
the right fit.
```

**Chosen approach**: sliding window counter (the approximation variant) as the default recommendation, explicitly noting the trade-off:

| Algorithm | When it is the right fit |
|---|---|
| Sliding window counter (default) | Good-enough accuracy for most real-world rate-limiting needs (preventing abuse, protecting backend capacity) without the storage cost of a full sliding window log |
| Token bucket | Burst-tolerance is an explicit product requirement — common for APIs wanting to allow occasional legitimate spikes from well-behaved clients, rather than strictly flat-rate limiting |

### Step 6: Trade-offs & Bottlenecks

- **Fail open vs fail closed**: if the Redis counter store becomes unavailable, should requests be allowed through unchecked or rejected entirely?

  | Mode | Prioritizes | Cost |
  |---|---|---|
  | Fail open | Availability | An abuse window during the outage |
  | Fail closed | Protection | A full API outage for legitimate traffic too, caused by a problem in a component that's nominally "just" a protective measure |

  - This should be an explicit, discussed decision, not a default left unexamined.
  - Most production rate limiters fail open for short outages — treating rate limiting as a best-effort protection, not a hard security boundary — while using separate, more strictly-enforced mechanisms (WAF rules, authentication) for genuine security-critical limits.
- **Bottleneck at extreme scale**: the shared Redis instance(s) themselves become a potential bottleneck/SPOF at sufficiently high request volume.
  - **Fix** — shard the rate-limit keyspace across multiple Redis instances (using consistent hashing, directly applying the technique from this theme's other deep-dive).
  - **Cost** — handling the edge case of a client's requests being counted against slightly different shard instances if the sharding key (client ID) and request routing aren't perfectly aligned.

---

## Case Study 3: Chat / Messaging System

### Step 1: Clarify Requirements

**Functional**: users can send direct messages to other users; messages should be delivered in real-time if the recipient is online, and delivered upon next connection if offline; message history should be retrievable.

**Non-functional**: low latency for real-time delivery (sub-second ideally); message delivery should be reliable (not silently lost); must scale to a large number of concurrent connections (this is explicitly a connection-scaling problem, distinct from a pure request/response API scaling problem).

### Step 2: Estimate Scale

```
Assume 10 million concurrent connected users (not total users -- CONCURRENTLY connected,
which is the figure that matters for connection-handling capacity planning)

Assume average 5 messages sent per user per minute during active use
-> 10,000,000 * 5 / 60 ≈ 833,000 messages/second at this (admittedly high) assumed
   concurrent engagement level -- worth explicitly flagging this as a high-end
   estimate and discussing how the design would differ at a more modest 10,000
   messages/second, since the connection-handling architecture matters more at
   extreme concurrent-connection scale specifically, not just message throughput
```

### Step 3: High-Level Design

```
Client <--WebSocket (persistent connection)--> Connection/Gateway servers
                                                        |
                                              Message routing/queue layer
                                                        |
                                              Message storage (for history + offline delivery)
```

**The core architectural decision this problem forces**: a traditional request/response HTTP model doesn't support server-initiated, real-time push to a client — this is precisely why WebSockets (or a similar persistent-connection technology, long-polling as an older fallback) are necessary here, representing a genuinely different connection model from most other system design problems in this file, which are largely stateless-request-oriented.

### Step 4: Data Model

```
Message: { message_id, sender_id, recipient_id, content, sent_at, delivered_at (nullable) }
Conversation: { conversation_id, participant_ids[], last_message_at }

Access patterns to validate against:
- "Get a user's conversation list, sorted by recency" -> index by participant + last_message_at
- "Get message history for a specific conversation" -> index by conversation_id + sent_at
- "Deliver a message to an online recipient immediately" -> NOT a database query at all in
  the hot path -- this is a routing problem (which connection server currently holds this
  user's WebSocket connection), addressed below in the deep dive
```

### Step 5: Deep Dive — Online Presence & Message Routing

The hard problem here isn't storage (a reasonably standard database handles message history fine) — it's **knowing which specific connection-server instance currently holds a given user's live WebSocket connection**, out of potentially thousands of connection-server instances in a horizontally-scaled fleet, so an incoming message for that user can be routed to the correct server for immediate push delivery.

```
Presence registry (typically Redis, for its speed and native pub/sub support):
Key: user_id -> Value: connection_server_id (which specific server instance holds
                        this user's active WebSocket connection right now)

Message send flow:
1. User A sends a message to User B via their connected server (Server 1).
2. Server 1 looks up User B's current connection server in the presence registry -> Server 7.
3. Server 1 publishes the message to Server 7 (via a pub/sub channel, or a direct
   internal RPC call) specifically.
4. Server 7, holding User B's actual live WebSocket connection, pushes the message
   to User B's client immediately.
5. (In parallel) the message is also durably written to the message-history store,
   regardless of whether real-time delivery succeeded, ensuring it's retrievable
   later even if step 3/4 somehow failed or User B was actually offline by the
   time delivery was attempted.
```

**Handling disconnection/reconnection**:
- **Cleanup** — when a user disconnects, their connection server must promptly remove (or let expire via TTL) their presence registry entry.
- **Stale-entry failure** — an entry pointing to a server the user is no longer connected to would cause messages to be routed to a server that can't actually deliver them.
- **Fallback** — if real-time push fails (the target server reports "I don't actually have a connection for this user," perhaps because of a race between disconnection and the stale registry entry), fall back to simply storing the message for delivery on next reconnection, rather than treating delivery failure as an unrecoverable error.

### Step 6: Trade-offs & Bottlenecks

- **The presence registry is a critical, high-throughput dependency**: every message send requires a lookup against it.
  - At the estimated 833,000 messages/second, this registry's own throughput and latency directly bound the entire system's message-delivery latency.
  - That makes it a natural candidate for deep operational scrutiny (sharding, replication, the CAP-theorem trade-offs from `12-databases-storage`) — this specific component deserves disproportionate design attention relative to other, less critical-path components.
- **What we traded away**: strict message ordering guarantees across a user's multiple simultaneous connections (if a user is logged in on both a phone and a laptop simultaneously) would require additional coordination not detailed here.
  - Explicitly flagging this as a known gap/extension point, rather than silently ignoring it, demonstrates the kind of honest trade-off disclosure the framework's Step 6 is meant to elicit.
- **Scale-driven redesign trigger**: if concurrent connections grew another 10x, the single-presence-registry design would likely need sharding (by user ID range, via consistent hashing) across multiple registry instances — worth proactively mentioning as the next evolution, even without fully designing it, to demonstrate awareness of where this specific design's ceiling is.

---

## Meta-Lesson Across All Three Case Studies

Notice the pattern: in each case study, Step 5's deep dive concentrated on the **one specific sub-problem that was genuinely hard and specific to that system**:

| Case study | The genuinely hard sub-problem |
|---|---|
| URL shortener | Short code generation's collision/predictability trade-off |
| Rate limiter | Algorithm choice |
| Chat / messaging | Presence-registry-based message routing |

- **Not the deep dive** — re-explaining generic concepts like "we'll use a load balancer" or "we'll add a cache"; important to mention in Step 3 but they don't warrant deep-dive-level time, since they're not what's actually differentiating or difficult about that specific problem.

> **Key insight:** identifying correctly *which* part of a given system design problem is the genuinely hard, interesting part — and having the judgment to spend disproportionate time there rather than spreading effort evenly across every component — is itself one of the most important, transferable skills this entire exercise is designed to develop and assess.
