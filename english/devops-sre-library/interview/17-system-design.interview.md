# Interview: System Design

Tap a question to reveal the answer. Say your answer out loud first.

Source: [`system-design.md`](../17-system-design/system-design.md)

---

## Warm-up

> [!question]- 1. How do you structure a system design interview?
> I use six steps, in order: clarify requirements, estimate scale, sketch the high-level design, define the data model, deep dive into one or two components, then discuss trade-offs and bottlenecks.
>
> The order matters because each step constrains the next. Requirements decide what to estimate, the estimates decide the architecture, and the access patterns decide the data model. If I start with "microservices and Kafka", I have committed to a design before knowing whether there is any asynchronous work at all.
>
> Rough timing for 45 minutes: about 5 on requirements, 5 on estimates, 10 on design and data model, 20 on the deep dive, 5 on trade-offs. It is a discipline, not a script. If the interviewer pulls me toward a component, I follow.
>
> **Follow-up:** *Which step do candidates under-invest in?* — The deep dive. It is where depth and judgment show, and it often gets squeezed by long early steps.

> [!question]- 2. What is the difference between functional and non-functional requirements?
> Functional requirements say what the system does: post a message, follow a user, redirect a short link. Non-functional requirements say how well it must do it: consistency, availability, latency, durability, scale.
>
> Non-functional requirements usually drive the architecture. "Users see a timeline" can be built many ways. "p99 under 200 ms, and a few seconds of staleness is fine" points to precomputed feeds and caches.
>
> I also state what is out of scope. "No direct messages, no ads, no search" keeps the design focused and shows I can bound a problem.
>
> I try to turn vague words into numbers. "Highly available" becomes "99.9% or 99.99%?", which is about 43 minutes versus about 4 minutes of downtime per 30 days.
>
> **Follow-up:** *What if the interviewer says "you decide"?* — State an assumption with a reason, write it down, and continue. It can be corrected later.

> [!question]- 3. The prompt is "design Twitter". What do you do first?
> I narrow it. "Twitter" contains several different problems: timeline generation, the follow graph, trending topics, media storage, search. Each has a different correct answer.
>
> Questions I ask:
>
> - What are the core user actions? Post, follow, read the home timeline?
> - What is explicitly out of scope?
> - Which part do you care about most?
> - How many daily active users, and what is the follower distribution?
> - Can a new post appear a few seconds late?
> - What latency do we need for reading the feed?
>
> Then I repeat the scope back: "I'll design posting and home timeline reads, eventual consistency is fine, ignoring DMs and ads." This takes a few minutes and protects the other forty.
>
> The two failure modes of skipping it: over-engineering for requirements nobody stated, or missing one that changes everything, such as offline editing with later sync.

> [!question]- 4. Why estimate scale, and how precise should you be?
> The estimate decides the architecture. 100 requests per second and 1 million requests per second need different answers even with identical features.
>
> Order of magnitude is enough. I want to know whether it is thousands, millions or billions per day. Three significant figures waste time.
>
> What I usually estimate:
>
> | Dimension | What it decides |
> |---|---|
> | Average and peak requests/s | Fleet size, sharding |
> | Read:write ratio | Caching, replication, database choice |
> | Data growth | Storage, partitioning, tiering |
> | Bandwidth | CDN, network |
> | Concurrent connections | Connection tier for real-time systems |
>
> I finish each estimate with its consequence: "about 30k reads per second, so a cache in front of the database". A number without a decision attached adds nothing.
>
> **Follow-up:** *Average or peak?* — Size for peak. Peak is often 2-3x average for consumer traffic and 10x or more for event-driven traffic.

> [!question]- 5. Which time and latency numbers should you know by heart?
> Time first: a day is 86,400 seconds (about 10^5), a month about 2.6 million, a year about 31.5 million. So 1 million requests per day is about 12 per second.
>
> Latency, as orders of magnitude:
>
> | Operation | Approximate |
> |---|---|
> | Main memory reference | 100 ns |
> | Round trip inside a datacenter | 0.5 ms |
> | SSD sequential read, 1 MB | about 1 ms or less |
> | Spinning disk seek | 10 ms |
> | Intercontinental round trip | 100-200 ms |
>
> These are the classic teaching figures. Modern memory and NVMe are considerably faster, but the ratios still guide design.
>
> The main lesson: one synchronous cross-region call dominates dozens of local operations. Removing network hops from the critical path usually beats tuning in-process code.

> [!question]- 6. What should a high-level design contain, and what should it leave out?
> It names the major components and the data flow between them, for the write path and the read path. It leaves internals for the deep dive.
>
> ```
> Client -> Load balancer -> API servers (stateless, scaled out)
>                               |
>                   +-----------+-----------+
>                   |                       |
>                 Cache          Database (primary + read replicas)
> ```
>
> Include: entry point, stateless services, data stores, caches, queues and async workers where needed.
>
> Leave out for now: index structures, eviction algorithms, partition key details, library choices.
>
> The goal is a shared mental model. If we disagree about the overall shape, it is cheap to find out now and expensive after ten minutes on one component.
>
> **Follow-up:** *How do you check the sketch works?* — Walk one write and one read through it end to end, out loud.

> [!question]- 7. When do you reach for a cache, a CDN, a message queue or a search index?
> Each answers a specific requirement:
>
> | Building block | Reach for it when |
> |---|---|
> | Load balancer | More than one instance serves traffic |
> | Cache | Reads repeat and the backing store is slow or saturated |
> | CDN | Content is cacheable and users are far away, or bandwidth is large |
> | Queue or stream | Work can be asynchronous, bursts need absorbing, producers and consumers must be decoupled |
> | Search index | Full-text or complex queries the primary database serves poorly |
> | Rate limiter | A service needs protection from excess volume |
> | Circuit breaker | A struggling dependency could cascade |
>
> Each one also adds cost. A cache brings invalidation and stale reads. A queue brings duplicates, ordering questions and lag to monitor. A search index is a second copy that must be kept in sync.
>
> Gotcha: using a block because it is familiar, not because a requirement needs it, is over-engineering.

> [!question]- 8. What are the most common mistakes in system design interviews?
> Most are skipped steps, not missing knowledge:
>
> - Naming a technology before the requirements are clear.
> - Over-engineering: multi-region sharding for a load one database server handles.
> - Under-engineering: a single server when the stated load clearly exceeds it.
> - Saying nothing about consistency between the database, cache and replicas.
> - Ignoring the interviewer's steer toward a component.
> - Defending the first design instead of improving it.
> - Naming no trade-offs or weaknesses.
>
> My recovery move when stuck is to go back through the six steps and check which one I skipped. It is usually requirements or estimates.
>
> **Follow-up:** *Why is "no trade-offs" a red flag?* — Every real design gives something up. Not seeing it suggests shallow understanding of your own proposal.

---

## Core

> [!question]- 9. 100 million daily users make 10 requests a day each. What is the load?
> About 12,000 requests per second on average and roughly 35,000 at peak with a 3x multiplier.
>
> ```
> 100,000,000 x 10 = 1,000,000,000 requests/day
> / 86,400         ≈ 11,600 req/s average
> x 3              ≈ 35,000 req/s peak
> ```
>
> With the 10^5 shortcut for seconds per day you get 10,000 and 30,000, which is fine at this precision.
>
> I state the assumptions aloud so they can be challenged: the request count, the peak factor, and that traffic follows a normal daily curve. For a service used around live events the factor might be 5-10x.
>
> Then the consequence: tens of thousands of requests per second means a horizontally scaled stateless tier, and the database needs caching or replicas for reads.
>
> Gotcha: always write the unit, "11,600 req/s". A bare number is easy to reuse later as a per-day figure, an error of 86,400x.

> [!question]- 10. Estimate storage growth for 50 million daily users posting twice a day, 280 bytes of text, 30% with a 2 MB image.
> About 60 TB per day and 22 PB per year of logical data. Images dominate completely.
>
> ```
> Text:   50M x 2 x 280 B       = 28 GB/day
> Images: 50M x 2 x 0.3 x 2 MB  = 60 TB/day
> Year:   60 TB x 365           ≈ 22 PB
> ```
>
> The design consequence matters more than the number. Time spent optimising the text schema's storage is wasted. The effort belongs in object storage, a CDN, resizing and compression pipelines, and lifecycle tiering of old media.
>
> This is logical volume. Provisioned capacity also includes replication (3 copies gives about 66 PB a year) or erasure coding (often around 1.3-1.7x), plus thumbnails, metadata, indexes and backups.
>
> **Follow-up:** *Where does the metadata live?* — In a database keyed for the access pattern, holding a reference to the object. Not the image bytes themselves.

> [!question]- 11. How would you size a cache for a 500-million-record dataset of 1 KB records?
> Assuming the hot 20% serves most reads, about 100 GB of data, or 110-130 GB with overhead.
>
> ```
> 500M x 1 KB  = 500 GB
> 20% hot      = 100 GB
> +10-30%      ≈ 110-130 GB of memory
> ```
>
> 80/20 is an assumption, not a law. With heavy skew, such as viral content, 1% of items may get 90% of traffic and a far smaller cache works. With near-uniform access, like batch scans, you need close to the whole dataset or caching is not worth it.
>
> So I check access logs if they exist, then watch the hit rate after launch. I also size the database for what happens when the cache is cold or a node is lost. At 95% hit rate the database sees 5% of reads; at 90% it sees twice that.
>
> Gotcha: with replication, total memory doubles or triples, and Redis needs headroom for persistence forks and fragmentation.

> [!question]- 12. 10 million concurrent viewers at 3 Mbps. What does that tell you?
> Peak egress is 30 Tbps, so a single origin is impossible and a CDN is required.
>
> ```
> 10,000,000 x 3 Mbps = 30,000,000 Mbps = 30 Tbps
> ```
>
> This is a good example of an estimate turning a "best practice" into a necessity. It also shapes the rest of the design:
>
> - Video is cut into segments and served from edge caches.
> - The origin only handles cache misses. At a 99% hit ratio that is still 300 Gbps, so an origin shield tier helps.
> - Multiple renditions per title, with adaptive bitrate on the client.
> - For live events, many viewers request the same new segment at once, so request collapsing at the edge matters.
>
> Watch the units: 30 Tbps is terabits. In bytes it is 3.75 TB per second.
>
> **Follow-up:** *Monthly volume if this were sustained?* — 3.75 TB/s x 2.6M s is about 9.7 EB, which shows that peak bandwidth and average transfer must be estimated separately.

> [!question]- 13. What are the classic unit mistakes in estimation?
> Bits versus bytes, and per-second versus per-day.
>
> Network is quoted in bits, storage in bytes, with a factor of 8 between them. A 10 GB file over 1 Gbps takes about 80 seconds, not 10, because 1 Gbps is 125 MB/s. Real transfers are a bit slower still because of protocol overhead.
>
> Per-second versus per-day is a factor of 86,400, and it is harder to spot because both look like bare numbers in a chain of calculation.
>
> My habits:
>
> - Label every intermediate value with its unit.
> - Say the conversion aloud: "Gbps divided by 8 gives GB/s".
> - Name each multiplier when I apply it: peak, replication, fan-out, region count.
> - Separate monthly from annual when talking about cost.
>
> **Follow-up:** *MB versus MiB?* — About 5% at mega and 7% at giga. Irrelevant for design estimates, relevant for quotas and limits.

> [!question]- 14. A candidate says "we have 500 GB of user data, so we need 500 GB of storage". What is missing?
> Replication, indexes, backups and headroom. Real provisioned storage is often around 5x the logical figure.
>
> ```
> Logical data          500 GB
> x 3 replication     1,500 GB
> x 1.3 indexes       1,950 GB
> x 1.3 backups       2,535 GB
> ```
>
> Treat those factors as rough. Indexes add to every replica. Backups depend on retention and change rate and usually sit in separate, cheaper storage, so I would list them as their own line.
>
> Also missing: free space for compaction or vacuum, temporary space for index builds and migrations, WAL or binlog, and growth until the next capacity review.
>
> Why this error survives: 500 GB sounds like a complete answer. Nothing looks implausible, so nobody checks it until the disk fills.

> [!question]- 15. How do errors compound in a chain of estimates, and how do you present the result?
> They multiply. Four inputs that are each only a bit high can give an answer more than twice too large.
>
> ```
> Guess:  100M users x 20 actions x 2.0 KB x 3 = 12 TB/day
> Actual:  80M users x 15 actions x 1.5 KB x 3 = 5.4 TB/day
> Ratio: about 2.2x
> ```
>
> Each input passes a sanity check on its own, so reviewing inputs one by one does not catch it.
>
> I say it plainly: "this is the product of several rough guesses, so treat it as good to within a factor of two or so". Then I check whether the decision changes at half or double the number. If it does not, the precision is irrelevant. If it does, that input is the one to measure.
>
> **Follow-up:** *Do errors always add up in the same direction?* — No. Independent errors partly cancel, but optimistic guesses tend to lean the same way.

> [!question]- 16. How do you sanity-check an estimate?
> Compare it with something of known scale, and recompute it a second way.
>
> Useful anchors, all rough:
>
> - A very large messaging platform: tens to around a hundred billion messages per day.
> - A large social or posting platform: hundreds of millions of posts per day.
> - A large CDN: hundreds of Tbps of capacity.
> - Major cloud object stores: hundreds of exabytes.
>
> If my modest consumer app produces numbers near the largest platforms in the world, something upstream is wrong, usually a unit or a factor of 1,000.
>
> Other quick checks:
>
> - Per user: divide the total back. 5 GB of uploads per user per day is not believable for a photo app.
> - Per machine: how many servers does this imply? 3 or 30,000 should match intuition.
> - Cost: an order-of-magnitude monthly bill often exposes a nonsense figure.
>
> An anchor only catches large errors. A dropped 3x replication factor will pass it, so I still list multipliers explicitly.

> [!question]- 17. How do you design the data model in an interview?
> I start from the queries, then define entities and keys to serve them.
>
> ```
> User   { user_id, username, created_at }
> Post   { post_id, author_id, content, created_at }
> Follow { follower_id, followee_id, created_at }
>
> "My posts, newest first"  -> (author_id, created_at)
> "Whom do I follow"        -> (follower_id, followee_id)
> "Who follows me"          -> (followee_id, follower_id)
> "My home timeline"        -> the hard one: join, or precompute
> ```
>
> Then I choose storage per access pattern: relational for joins and transactions, key-value for lookups by one key at high volume, object storage for blobs.
>
> Gotcha: a neatly normalised schema that needs a large multi-table join for the most frequent, latency-sensitive query is a failed design. Denormalise deliberately, and say how the copies stay consistent.

> [!question]- 18. SQL or NoSQL: how do you decide?
> By access patterns, consistency needs and scale, not by fashion.
>
> | Choose relational when | Choose key-value or wide-column when |
> |---|---|
> | Multi-row transactions and constraints matter | Access is by a known key |
> | Queries are varied or ad hoc | Queries are few and predictable |
> | Data fits one primary plus replicas for a while | Write volume or size needs horizontal partitioning |
>
> "NoSQL scales, SQL does not" is wrong. A single well-run relational primary handles thousands to tens of thousands of simple transactions per second, and relational databases can be sharded. The cost of sharding is losing easy cross-shard joins and transactions.
>
> For a URL shortener, lookups are pure key-value, so a key-value store fits, although a relational database would also serve the stated 40 writes per second comfortably. Saying that shows judgment.
>
> **Follow-up:** *What does NoSQL usually make you give up?* — Query flexibility. A new access pattern may need a new index or a duplicated table. Consistency varies by product and configuration.

> [!question]- 19. Why is modulo sharding a problem?
> With `shard = hash(key) % N`, changing N remaps almost every key.
>
> Going from N to N+1 shards, about N/(N+1) of keys move:
>
> | Change | Keys that move |
> |---|---|
> | 4 -> 5 | 80% |
> | 10 -> 11 | 91% |
> | 100 -> 101 | 99% |
>
> So routine capacity growth becomes a near-total data migration: heavy disk and network load, a long period with two layouts, and a high risk of errors. For a cache it means a sudden mass miss that can overload the database.
>
> Alternatives: consistent hashing, a fixed number of logical partitions mapped to nodes by a table (Redis Cluster uses 16,384 slots), or range partitioning with splits.
>
> **Follow-up:** *Is modulo ever fine?* — Yes, when N is fixed, or N is the number of logical partitions that never changes and only the partition-to-node map changes.

> [!question]- 20. How does consistent hashing work?
> Nodes and keys are hashed onto the same circular space. A key belongs to the first node found clockwise from its position.
>
> ```
> ring: 0 ... 2^32-1, wrapping
> A at 0.5B, B at 1.8B, C at 3.2B
> key at 0.6B -> B
> key at 2.0B -> C
> key at 4.0B -> wraps -> A
> ```
>
> Add D at 2.5B and only the keys between B and D move, from C to D. Everything else stays. On average a change affects about 1/N of the keyspace instead of most of it.
>
> Lookup is a binary search over the sorted node positions, so O(log V) for V positions.
>
> Gotcha: all clients must agree on the ring. If two have different membership views, they send the same key to different nodes. The membership has to come from a coordinated source or converge through gossip.

> [!question]- 21. What problem do virtual nodes solve?
> Uneven load. With one position per node, the arcs are random, so one node can own far more of the ring than another. When a node dies, its whole arc also lands on one neighbour, which may then fail too.
>
> Virtual nodes give each physical node many positions. Benefits:
>
> - Ownership averages out toward even.
> - A failed node's load spreads across many survivors.
> - A new node takes a little from many nodes.
> - Capacity weighting is easy: twice the capacity, twice the virtual nodes.
>
> The cost is more ring metadata and more ranges to stream and repair. Counts of 100-200 per node are typical for client-side hashing rings. Databases may use far fewer with smarter token placement: Cassandra 4.0 lowered the `num_tokens` default from 256 to 16.
>
> **Follow-up:** *Do virtual nodes fix hot keys?* — No. They balance ranges, not traffic to one key. A hot key needs caching, replication of that key, or key splitting.

> [!question]- 22. How do you choose a rate limiting algorithm?
> It depends on whether bursts are allowed and how exact the limit must be.
>
> | Algorithm | Memory per client | Behaviour |
> |---|---|---|
> | Fixed window | One counter | Up to 2x the limit across a window boundary |
> | Sliding log | One timestamp per request | Exact, expensive |
> | Sliding window counter | Two counters | Good approximation |
> | Token bucket | Tokens + last refill time | Allows bursts up to bucket size |
>
> Sliding window counter estimate:
>
> ```
> count = current + previous x (1 - elapsed_fraction)
> ```
>
> It assumes the previous window's traffic was evenly spread, hence the small error.
>
> My default is sliding window counter. If well-behaved clients should be able to burst, token bucket. I ask before choosing, because it is a product decision.
>
> In Redis, make check-and-update atomic with a Lua script. A separate `GET` then `INCR` lets concurrent requests pass the limit.

> [!question]- 23. Should a rate limiter fail open or fail closed?
> For general API protection, usually fail open with alerting. For security or hard cost limits, fail closed or fall back to a stricter local limit.
>
> | Mode | Keeps | Risks |
> |---|---|---|
> | Fail open | Availability | No protection during the outage |
> | Fail closed | Protection | A full API outage caused by a protective component |
>
> A middle option I like: when the shared store is unreachable, each server enforces a local limit of roughly the global limit divided by the number of servers. Protection degrades but does not vanish.
>
> Implementation details that matter: a short timeout on the store call (a few milliseconds), a circuit breaker so requests do not queue behind a dead store, and a metric and alert for "limiter bypassed".
>
> **Follow-up:** *What about login attempts?* — That is a security control. I would not fail it open silently.

> [!question]- 24. How are real-time messages routed to the right connection server in a chat system?
> With a presence registry that maps each user to the server holding their WebSocket.
>
> 1. A sends a message to Server 1.
> 2. Server 1 stores it durably.
> 3. Server 1 looks up B in the registry: Server 7.
> 4. Server 1 forwards it to Server 7 by RPC or a pub/sub channel.
> 5. Server 7 pushes it to B, and B acknowledges.
>
> Entries have a TTL refreshed by heartbeats, so a crashed server does not leave permanent stale routes. If push fails, the message stays undelivered and is synced on reconnect.
>
> I persist before pushing so that a failure in routing never loses the message. Redis pub/sub is at-most-once, so it is only a delivery hint, not the source of truth.
>
> With several devices per user, the registry holds a set of connections, and each device tracks its own sync cursor.

> [!question]- 25. Why split a file sync service into a metadata service and blob storage?
> The two workloads are opposite.
>
> | | Metadata | Blobs |
> |---|---|---|
> | Size | Small records | Large opaque chunks |
> | Pattern | Frequent, latency-sensitive queries | Throughput-bound put and get |
> | Needs | Transactions, folder and permission queries | Durability, cheap capacity |
> | Fit | Relational or document database | Object storage |
>
> ```
> File        { file_id, owner_id, folder_id, name, current_version_id }
> FileVersion { version_id, file_id, chunk_hashes[], device_id }
> Chunk       { chunk_hash, size, ref_count }
> ```
>
> A client uploads only missing chunks directly to blob storage, usually with pre-signed URLs, then commits the new version in the metadata service.
>
> The order matters: chunks first, manifest second. A failed upload then leaves orphan chunks for garbage collection, never a version pointing at missing data. The metadata database is the critical dependency: without it, clients cannot know what to sync.

> [!question]- 26. When is fan-out-on-write better than fan-out-on-read?
> Fan-out-on-write wins when reads far outnumber writes and follower counts are moderate.
>
> | | On write (push) | On read (pull) |
> |---|---|---|
> | Post cost | One insert per follower | One write |
> | Read cost | Read one precomputed list | Fetch and merge posts from all followees |
> | Weak point | Accounts with huge followings | Users who follow many accounts, frequent reads |
> | Wasted work | Feeds for inactive users | Repeated merging on each read |
>
> With about 1,150 posts per second, 23,000 feed reads per second and 300 followers on average, push means about 345,000 feed inserts per second. That is large but makes every read cheap, which meets the latency requirement.
>
> Production systems usually combine them: push for normal accounts, pull for very large ones.
>
> **Follow-up:** *What about inactive users?* — Skip fan-out to them and rebuild their feed on demand when they return.

---

## Deep

> [!question]- 27. How do you replicate data on a consistent hash ring, and what about failure domains?
> Store the key on the first N distinct physical nodes clockwise from its position. Skip further virtual nodes belonging to a node already chosen, or all copies could sit on one machine.
>
> Distinct nodes are not enough. Three nodes in one rack or zone fail together. Topology-aware placement, such as Cassandra's `NetworkTopologyStrategy`, also skips racks already used.
>
> Then decide consistency. With N replicas, W write acknowledgements and R read responses, `R + W > N` makes read and write sets overlap. With N=3, W=2, R=2 you tolerate one replica down for both.
>
> Caveats: overlap alone does not give linearizability. Concurrent writes, last-write-wins with clock skew, and partial write failures still produce surprises. Sloppy quorums weaken the overlap guarantee.
>
> **Follow-up:** *How do replicas converge after an outage?* — Hinted handoff, read repair and periodic anti-entropy repair, often using Merkle trees.

> [!question]- 28. You add a shard to a live cluster. How does rebalancing happen safely?
> Consistent hashing tells you which ranges move. Moving them safely is a separate, rate-limited process.
>
> 1. Add the new node in a joining state.
> 2. Compute the ranges it will own.
> 3. Start sending new writes for those ranges to both old and new owners, or capture changes.
> 4. Copy existing data in the background with a throttle.
> 5. Verify with counts or checksums.
> 6. Switch reads to the new owner.
> 7. Stop writes to the old owner and delete the old copy later.
>
> The traps: a backfill overwriting a newer write with old data (use versions or conditional writes), deletes being resurrected (use tombstones), and clients with a stale ring.
>
> Read-old-on-miss is another option, but it needs care with deletes.
>
> Watch p99 latency, disk and network saturation, and replication lag during the copy. Do not wait until nodes are full: rebalancing itself needs spare I/O and space. Keep the old copy until you are confident, since that is the rollback.

> [!question]- 29. One shard is much hotter than the others. How do you diagnose and fix it?
> First find out whether it is uneven data, uneven ranges or a few hot keys. The fixes differ.
>
> | Finding | Cause | Fix |
> |---|---|---|
> | More data and traffic | Poor ring balance | More virtual nodes, weights, rebalance |
> | Few keys take most traffic | Hot keys | Cache them, replicate reads, split the key |
> | One tenant dominates | Bad partition key | Composite key, or a dedicated shard |
> | Writes go to the newest range | Monotonic key on range sharding | Hash or prefix the key |
>
> I check per-shard QPS, size, CPU and a top-keys sample.
>
> Key splitting for a hot counter: write to `counter:{id}:{0..15}` at random and sum on read. Writes spread out, reads cost more.
>
> Adding shards does not help a single hot key, because one key still lands on one shard.
>
> Prevention: choose a partition key with high cardinality and even access, and monitor skew, not just averages.

> [!question]- 30. How do you generate short codes for a URL shortener?
> Three options, each with a different cost.
>
> | Approach | Good | Bad |
> |---|---|---|
> | Random + uniqueness check | Simple, unpredictable | Check on each insert, rare retry |
> | Counter in base62 | No collisions | Sequential, so enumerable |
> | Pre-generated pool | Fast allocation | Replenishment job, pool exhaustion, double hand-out risk |
>
> Seven base62 characters give 62^7, about 3.5 trillion codes. At 100 million a month, that is nearly 3,000 years.
>
> For random codes, do not do read-then-write. Use a unique constraint or conditional put and retry on conflict, which is atomic and costs one operation normally. At 40 creates per second this is my choice.
>
> A pool is reasonable at higher rates: servers lease batches atomically, and losing an unused batch is harmless.
>
> For counters, lease ID ranges to each server and apply a keyed permutation to hide order. Plain XOR with a constant is weak obfuscation.

> [!question]- 31. 301 or 302 for the redirect, and how do you make redirects fast?
> 302 (or 307) if I want control and analytics. 301 if I want browsers to cache and reduce load.
>
> A 301 is cached by browsers, often for a long time, so later visits may never reach the service. That means lost click data and no way to change or block the target for those users. `Cache-Control` headers can bound either choice.
>
> Read path:
>
> ```
> GET /abc1234
>   -> edge or CDN cache (optional, short TTL)
>   -> Redis lookup
>   -> database on miss, then populate
>   -> 302 Location: <long url>
> ```
>
> Details that matter at 12,000 redirects per second peak:
>
> - Cache negative results briefly, so scans for random codes do not hit the database.
> - Coalesce concurrent misses for one popular key.
> - Record clicks asynchronously through a queue, never on the request path.
> - Check destinations against a blocklist and rate-limit creation, since shorteners attract phishing.

> [!question]- 32. What is the celebrity problem and how does the hybrid feed solve it?
> Fan-out cost grows with follower count. One post by an account with 50 million followers means 50 million feed writes.
>
> At 1 ms each that is about 13.9 hours of sequential work, or about 100 seconds across 500 workers. It delays delivery and competes with everyone else's fan-out. Batching lowers the per-write cost, but the total work stays proportional to followers.
>
> Hybrid:
>
> - Below a threshold, push to followers' feed caches.
> - Above it, do not push. Keep a short cache of that author's recent posts.
> - At read time, merge the precomputed feed with recent posts from the large accounts the user follows.
>
> The merge stays cheap because each user follows only a few such accounts.
>
> The threshold needs management. Accounts cross it, so re-evaluate on follower milestones, add hysteresis to avoid flapping, and deduplicate by `post_id` during the switch.
>
> **Follow-up:** *Separate queues?* — Yes. Isolate large fan-outs so they cannot starve normal ones.

> [!question]- 33. How does relevance ranking change a fan-out design?
> The precomputed feed stops being the final answer and becomes a candidate pool.
>
> Ranking depends on signals that change after posting: engagement velocity, viewer affinity, whether the post was already seen. A list ordered at write time goes stale.
>
> ```
> write: post -> fan-out -> candidate list (bounded, e.g. last 800)
> read:  candidates + pulled celebrity posts
>          -> filter (blocked, deleted, seen)
>          -> score -> top 20
> ```
>
> Gathering candidates stays cheap and ahead of time. Scoring runs on a few hundred items per request, within a latency budget, with a fallback to chronological order if the ranking service is slow.
>
> Pagination gets harder because scores move between requests. Common answers are a cursor over a snapshot of the ranked list, or tracking seen IDs.
>
> Also apply deletions and privacy changes at read time, because cached IDs can point at content the viewer may no longer see.

> [!question]- 34. Why does fixed-size chunking fail for delta sync, and how does content-defined chunking fix it?
> With fixed offsets, inserting a few bytes near the start shifts every later boundary, so every hash changes and the whole file is re-uploaded.
>
> Content-defined chunking places boundaries based on the data. A rolling hash, such as Rabin or Gear, runs over a sliding window and cuts where the hash matches a pattern. The low 13 bits being zero gives an average of about 8 KB.
>
> ```
> before: [A][B][C][D]
> after insert in A: [A'][B][C][D]
> ```
>
> Boundaries after the edit realign, so usually only one or two chunks change.
>
> Practical settings: minimum and maximum chunk sizes, to avoid tiny or huge chunks. Average size is a trade-off: small chunks deduplicate better but create more metadata. A 2 GB file at 8 KB is about 260,000 chunks, so sync products often use averages of hundreds of KB to several MB.
>
> Gotcha: compression or encryption of the whole file before chunking destroys this property. Chunk first, then compress and encrypt each chunk.

> [!question]- 35. What are the security risks of cross-user deduplication?
> It can leak whether someone else already has a given piece of content.
>
> With content-addressed storage, identical chunks are stored once. If a client can observe that an upload was skipped, it can test for a file's existence. This matters for low-entropy content, such as a form letter where only one field differs and can be guessed.
>
> Convergent encryption derives the key from the plaintext, so identical content still deduplicates when encrypted. It has the same weakness: anyone who can guess the plaintext can derive the key and confirm it.
>
> Also, knowing a hash must never be enough to download a chunk. Require proof of possession and check authorisation through the manifest.
>
> Mitigations: deduplicate only within a user or tenant, do it server-side so the client cannot observe it, or give up dedup for sensitive data. It is a trade between storage cost and privacy, and it should be a written decision.
>
> **Follow-up:** *How are chunks deleted?* — Reference counting or mark-and-sweep, with a grace period so a concurrent upload cannot reference a chunk being removed.

> [!question]- 36. Two devices edit the same file offline. How do you resolve it?
> Detect it with the base version, then keep both.
>
> Each upload says "my change is based on version 7". The server commits it only if the current version is still 7, a compare-and-swap. The first device wins and creates version 8. The second is rejected because its base is stale, and its content is saved as a conflicted copy.
>
> | Strategy | Result |
> |---|---|
> | Last write wins | Simple, silently loses work |
> | Keep both | No loss, user reconciles |
> | Three-way merge | Good for structured text, format-specific |
>
> Keep-both is the right default for arbitrary binary files, because no generic safe merge exists.
>
> Do not order edits by client timestamps. Device clocks are wrong often enough to destroy data.
>
> Real-time co-editing of one document is a different problem, needing operational transforms or CRDTs, and I would keep it out of scope.

> [!question]- 37. Why can't a globally distributed rate limiter just use one central counter?
> Because every request would pay a cross-region round trip, and one store would become a global dependency.
>
> A request served at a Singapore edge but checked in Virginia adds around 200 ms or more, which defeats the edge. If that store fails, every region is affected.
>
> Options:
>
> | Design | Accuracy | Cost |
> |---|---|---|
> | Central synchronous counter | Exact | Latency, global SPOF |
> | Local counting + periodic sync | Approximate | Overshoot between syncs |
> | Regional aggregators, then global | Approximate | More moving parts, less cross-region traffic |
> | Static or leased quota per node | Bounded | Unused quota stranded on quiet nodes |
>
> For abuse protection I take approximation. For a hard contractual cap I keep strong consistency and pay the latency, or lease tokens in batches from a central authority: a node spends only what it was granted, so the total cannot exceed the limit.
>
> **Follow-up:** *Another option?* — Give each API key a home region that owns its counter. Exact, but only low-latency for traffic near home.

> [!question]- 38. How much can a locally counted, periodically synced limiter overshoot?
> It depends on how much each node may admit between syncs. That is what you must bound, not just the sync interval.
>
> Setup: 10,000 per minute, 20 edge locations, sync every 2 s. The budget per window is about 333 requests.
>
> | Local rule | Worst case in one window |
> |---|---|
> | Each node gets 1/20 share, about 16 | At most about 333, but uneven traffic is rejected early |
> | Generous 20 per node | 400, about 20% over the window budget |
> | Each node admits anything under the stale global total | Up to 20x the remaining budget |
>
> So the 20% figure is a property of that allowance, not of the algorithm. With no per-node cap, a burst to all locations can blow far past the limit before the first sync.
>
> Halving the sync interval roughly halves rate-driven overshoot but doubles sync traffic.
>
> I tell consumers the real guarantee, "about 10,000 per minute with bounded bursts above", and size the backend for the worst window, not the average.

> [!question]- 39. How does a distributed scheduler find due jobs efficiently?
> Store a precomputed `next_run_at` and index it, so the poll is a range scan instead of evaluating millions of cron expressions.
>
> ```sql
> CREATE INDEX jobs_due ON jobs (next_run_at) WHERE status = 'active';
>
> SELECT job_id, next_run_at
> FROM jobs
> WHERE status = 'active' AND next_run_at <= now()
> ORDER BY next_run_at
> LIMIT 1000
> FOR UPDATE SKIP LOCKED;
> ```
>
> A composite `(status, next_run_at)` index also works: equality column first, range column second. The partial index is smaller where the database supports it.
>
> Do the throughput arithmetic. One batch of 1,000 every 10 seconds is only 100 jobs per second. The loop must keep fetching while batches are full, with several workers claiming rows via `SKIP LOCKED`, or partitioned schedulers.
>
> Cron schedules cluster on round boundaries, so add jitter where exact timing is not required. Also store the job's time zone and decide what happens at daylight saving changes.

> [!question]- 40. How does lease-based leader election work, and why is it not enough on its own?
> An instance acquires a key with a TTL in a consensus store such as etcd and renews it. If it stops renewing, the lease expires and a standby takes over.
>
> A TTL is needed because a crashed process never releases a lock. A short TTL gives fast failover but reacts to network blips. A long TTL is calm but leaves a scheduling gap. 10-15 seconds is a common compromise.
>
> The limit: a lease cannot guarantee only one actor. A leader paused by GC or VM stall can wake up after its lease expired and still act as leader.
>
> Protect the data itself:
>
> - Fencing token: a monotonically increasing epoch that the database checks on writes.
> - Or a compare-and-swap on the job row.
> - Idempotency downstream.
>
> **Follow-up:** *What if etcd loses quorum?* — No renewals or new elections. A well-behaved leader stops when it cannot renew, so scheduling pauses. That is consistency chosen over availability.

> [!question]- 41. Can you guarantee exactly-once job triggering?
> Not end to end across a network. You get at-least-once dispatch plus idempotent processing, which gives an effectively-once result.
>
> The crash window: publish to the queue, then die before updating `next_run_at`, and the job fires again. Update first and then publish, and a crash loses it.
>
> Transactional outbox closes the database side:
>
> ```sql
> BEGIN;
> UPDATE jobs SET next_run_at = :next, last_triggered_at = now()
>  WHERE job_id = :id AND next_run_at = :due;
> -- only if 1 row was updated:
> INSERT INTO outbox (job_id, scheduled_time) VALUES (:id, :due);
> COMMIT;
> ```
>
> The compare-and-swap lets only one instance record an occurrence. A relay publishes outbox rows and may publish twice after a crash.
>
> So the consumer deduplicates on `(job_id, scheduled_time)`, ideally in the same transaction as its side effect. For an external payment API, pass that pair as the idempotency key.

---

## Scenario

> [!question]- 42. Design a URL shortener.
> **1. Requirements.** Create a short alias and redirect to the original. Out of scope: accounts, custom aliases, analytics dashboard. Redirects need low latency and higher availability than creation.
>
> **2. Estimate.** 100M new links a month is about 40 writes/s. At 100:1 reads, about 4,000 redirects/s, 12,000 peak. At 500 bytes per record, 50 GB a month, about 3 TB in five years before replication. So it is read-bound, not storage-bound.
>
> **3. Design.**
>
> ```
> create:   client -> API -> code generator -> KV store
> redirect: client -> API -> cache -> (miss) KV store -> 302
> ```
>
> **4. Data.** `short_code (PK), long_url, created_at, expires_at, owner`. Pure key lookup, so a key-value store partitioned by code.
>
> **5. Deep dive: codes.** 7 base62 characters. Random code with a conditional insert: atomic, unpredictable, a retry is very rare. A pre-generated pool is the alternative if creation rate grows.
>
> Cache: cache-aside with LRU. 20% of one month's records is only about 10 GB.
>
> **6. Trade-offs.**
>
> - Cache loss sends 12,000 reads/s to the store, so replicate the cache and size the store for degraded mode.
> - Multi-region async replication means a new link may briefly 404 elsewhere. Fall back to the home region on a miss.
> - At 100x, hit rate and hot links dominate. Push popular redirects to the edge.
> - Abuse: rate-limit creation and block malicious targets.

> [!question]- 43. Design a rate limiter for an API fleet.
> **1. Requirements.** Limit per API key across all servers, return `429` with `Retry-After`. Add only a millisecond or two. Ask: are bursts allowed? How exact? What if the limiter is down?
>
> **2. Estimate.** 50,000 requests/s, and every one is checked, so the limiter is on the critical path. With 1M active keys and about 100 bytes of state each, around 100 MB plus overhead: memory is easy, throughput is the issue.
>
> **3. Design.**
>
> ```
> client -> gateway [limiter] -> service
>                      |
>              Redis (sharded by key)
> ```
>
> **4. Data.** `rl:{client}` holds tokens and last refill time, with a TTL.
>
> **5. Deep dive.** Token bucket in a Lua script, so it is atomic:
>
> ```
> tokens = min(capacity, tokens + elapsed * rate)
> if tokens >= 1: tokens -= 1; allow
> else: reject
> ```
>
> Use the Redis server time, not each gateway's clock. Shard by client key so one client's state lives in one place. Limit rules are configuration, cached in the gateway.
>
> **6. Trade-offs.**
>
> - Redis down: fail open with a local fallback limit, a short timeout and an alert.
> - Async replication can lose recent counts at failover, allowing a little extra.
> - A single huge client makes a hot key: lease token batches to gateways, accepting some inaccuracy.
> - Multi-region needs a different design: regional budgets or periodic sync.

> [!question]- 44. Design a chat system.
> **1. Requirements.** One-to-one messages, real time when online, delivered later if offline, history. No silent loss. Out of scope: group calls, end-to-end encryption.
>
> **2. Estimate.** 10M concurrent connections. At 5 messages per user per minute, about 830k messages/s, which is a deliberately high bound. At 300 bytes each that is about 250 MB/s, so history needs a horizontally partitioned store. Assuming 100k connections per gateway, at least 100 gateways plus headroom.
>
> **3. Design.**
>
> ```
> client <-WebSocket-> gateway -> chat service -> message store
>                         ^            |
>                         +-- route <- presence registry
>                                      offline -> push notification
> ```
>
> **4. Data.** `message (conversation_id, seq, message_id, sender, body, sent_at)`, partitioned by conversation, ordered by `seq`.
>
> **5. Deep dive: delivery.**
>
> 1. Client sends with its own `client_msg_id`.
> 2. Server deduplicates, assigns a per-conversation sequence, persists, then acknowledges the sender.
> 3. Looks up the recipient's gateway and forwards.
> 4. Recipient acknowledges. On reconnect it asks for everything after its last `seq`.
>
> Order by server sequence, not client clocks.
>
> **6. Trade-offs.**
>
> - Gateway crash causes a reconnect storm: clients use backoff with jitter.
> - The registry is high-throughput: shard it and use TTLs.
> - Deploys drop connections, so drain gradually.
> - Groups change the fan-out cost; large groups may need pull.

> [!question]- 45. Design a social news feed.
> **1. Requirements.** Post, follow, read the home feed. Feed reads must be fast, a few seconds of staleness is fine. Out of scope: comments, ads, moderation.
>
> **2. Estimate.** 200M DAU, 0.5 posts a day: about 1,150 posts/s, 3,500 peak. 10 feed reads a day: about 23,000 reads/s, 70,000 peak. At 300 average followers, fan-out is about 345,000 inserts/s. That number sizes the system.
>
> **3. Design.**
>
> ```
> post -> post store -> queue -> fan-out workers -> feed cache
> read -> feed service -> feed cache + celebrity posts -> rank -> hydrate
> ```
>
> **4. Data.** `post`, `follow` indexed both directions, `feed[user] = bounded list of post_id + score`. Store IDs, not post bodies.
>
> **5. Deep dive: hybrid fan-out.** Push for ordinary accounts, pull for very large ones, merge at read time. Treat the cached list as candidates and rank on read. Fan-out workers are idempotent, keyed by `post_id` in a sorted set.
>
> Feed memory: 200M users x 800 entries x about 20 bytes is 3.2 TB before overhead and replicas. So keep feeds only for active users and shard with consistent hashing.
>
> **6. Trade-offs.**
>
> - Followers see posts at different times.
> - Fan-out backlog: monitor queue lag; degrade to pull for affected authors.
> - Cold or lost feed cache: rebuild on demand, with request coalescing to avoid a stampede.
> - Deletes and blocks are filtered at read time.

> [!question]- 46. Design a file sync service like Dropbox.
> **1. Requirements.** Sync files across devices, share them, handle multi-GB files, resume after disconnects, never silently lose edits. Out of scope: co-editing.
>
> **2. Estimate.** 50M users x 15 GB is 750 PB logical. 20 changes a day per user is 1B events/day, about 11,600/s average. Storage efficiency is a first-class concern.
>
> **3. Design.**
>
> ```
> client -> metadata service -> metadata DB
>    |             |
>    |             +-> notification service -> other devices
>    +-> object storage (chunks, pre-signed URLs)
> ```
>
> **4. Data.** `file`, `file_version` with an ordered chunk hash list, `chunk` with reference information. A per-user change journal with a cursor.
>
> **5. Deep dive: upload.**
>
> 1. Client splits with content-defined chunking and hashes.
> 2. Asks which hashes are missing.
> 3. Uploads only those; retries are safe because the key is the content hash.
> 4. Commits the version with `base_version`.
> 5. Stale base means a conflicted copy.
> 6. Other devices are notified, then pull changes since their cursor.
>
> **6. Trade-offs.**
>
> - Metadata DB limits availability: shard by owner or namespace, replicate, test restores.
> - Shared folders may cross shards.
> - Dedup scope versus privacy.
> - Garbage collection needs a grace period.
> - Erasure coding saves capacity over 3x copies but costs more to rebuild.

> [!question]- 47. A customer API key has a global limit of 10,000 requests per minute across 20 edge locations. The backend was overloaded anyway. Walk through it.
> **Check what actually reached the backend.** Per-second admitted requests for that key, summed across locations. A minute average can look fine while one second carried thousands.
>
> **Then find the cause:**
>
> | Observation | Meaning | Fix |
> |---|---|---|
> | Burst across all locations inside one sync interval | Each admitted against a stale total | Cap per-node allowance between syncs |
> | Sync errors or growing lag | Nodes working on old data | Alert on staleness; fall back to a fixed local share |
> | Some locations admit the full limit | Sync broken or fail-open | Fail to `limit / N`, not unlimited |
> | Spike at the window boundary | Fixed window allows 2x | Sliding window or token bucket |
> | More locations than configured | Static shares too large | Compute shares from live membership |
>
> **Fix design.** Each node gets a leased allowance from a regional aggregator, proportional to its recent traffic. Regions reconcile globally. Bursts are then bounded by outstanding leases.
>
> **Protect the backend independently.** A concurrency limit or load shedding at the service itself. A rate limit per client is not a capacity guarantee: many clients within their limits can still overload it.
>
> **Prevention.** Load-test a simultaneous burst from all locations, export sync age per node, and document the real guarantee with its overshoot bound.

> [!question]- 48. Design a distributed job scheduler for 10 million jobs.
> **1. Requirements.** Register cron or interval jobs, trigger each occurrence without loss or duplicate effect, survive crashes. It triggers; it does not execute.
>
> **2. Estimate.** 6M hourly jobs give about 1,700/s, 3M minutely give 50,000/s, the rest is small: about 52,000/s average. Worse, cron aligns to :00, so 3M minute jobs can be due at the same instant. One database polled by one thread will not do that.
>
> **3. Design.**
>
> ```
> API -> job DB (partitioned) <- scheduler per partition (leased)
>                  |
>                outbox -> relay -> queue -> executors
> ```
>
> **4. Data.** `job (id, partition, schedule, tz, next_run_at, status, overlap_policy)` and `job_run (job_id, scheduled_time, state)` with a unique key.
>
> **5. Deep dive.** Split jobs into, say, 256 logical partitions. Schedulers lease partitions, so work spreads and failover is per partition. Each loads the next minute into an in-memory timer queue, then at fire time does the compare-and-swap update plus outbox insert. Consumers deduplicate on `(job_id, scheduled_time)`.
>
> Overlap policy per job: `skip` by default, since queueing grows without bound when runs exceed the interval; `queue` or `concurrent` by opt-in.
>
> Missed runs after an outage need a policy too: run once, run all, or skip.
>
> **6. Trade-offs.** DB write load, coordination-service dependency, and seconds of lateness at boundaries. Watch schedule lag (`now - next_run_at`), offer jitter, and alert on skips.

> [!question]- 49. A nightly billing job charged some customers twice. How do you investigate?
> **Contain first.** Pause the job, stop retries, record the affected charges. Refunds go through the business process.
>
> **Build a timeline** for one duplicated customer:
>
> | Check | If true |
> |---|---|
> | Two dispatches for the same scheduled time | Scheduler side: two leaders, or crash between publish and update |
> | One dispatch, two executions | Queue redelivery, visibility timeout shorter than the job, consumer crash before ack |
> | One execution, two charges | Retry after a timeout on the payment call without an idempotency key |
> | Two job definitions | Duplicate registration or a migration mistake |
> | Overlapping runs | The previous run was still going and the policy allowed it |
>
> Evidence: scheduler leadership logs, outbox rows, queue delivery counts, payment provider request IDs.
>
> **Fix at the layer that protects money.** A unique constraint or idempotency key per `(customer, billing_period)`, passed to the payment provider. That holds no matter which upstream layer duplicates.
>
> Then fix the cause: compare-and-swap with outbox, visibility timeout extension, `skip` overlap.
>
> **Prevention.** Test by killing the scheduler and consumer at each step and by delivering messages twice. Alert on more than one charge per customer and period.

> [!question]- 50. Your capacity estimate for a photo service says 100 PB for year one. Check it.
> Given: 20M users, 5 photos a day each, 3 MB per photo.
>
> **Recompute with units.**
>
> ```
> 20M x 5          = 100M photos/day
> 100M x 3 MB      = 300 TB/day
> 300 TB x 365     ≈ 110 PB/year, logical
> x 3 replication  ≈ 330 PB provisioned
> ```
>
> So 100 PB is only the logical figure. With three copies the provisioned number is three times larger; with erasure coding at about 1.5x it is about 165 PB. Thumbnails and metadata add more.
>
> **Challenge the assumptions.**
>
> - Are all 20M active daily? If 20% are, divide by five.
> - Is 5 uploads a day per user realistic for this product?
> - Is the user count reached on day one? A linear ramp from zero roughly halves year-one volume.
>
> **Sanity check.** 110 PB / 20M is about 5.5 GB per user per year, which matches 5 x 3 MB x 365 and is plausible. That per-user view would immediately expose an MB/GB slip.
>
> **Present it.** "Between roughly 30 and 170 PB provisioned with erasure coding, depending mostly on the active-user ratio." Then decide what to measure first, and design so capacity can be added in increments.

> [!question]- 51. Ten minutes into the interview your design has a single database, and the interviewer says traffic is now 100x. What do you do?
> I do not restart. I find what breaks first, with numbers, and evolve the design.
>
> Say the start was 500 writes/s and 5,000 reads/s. At 100x that is 50,000 writes/s and 500,000 reads/s.
>
> 1. **Reads.** Add a cache. At 95% hit rate the database still sees 25,000 reads/s, which needs several replicas.
> 2. **Writes.** One primary cannot comfortably take 50,000/s, and replicas do not help writes. Shard.
> 3. **Shard key.** Choose from access patterns, for example `user_id`. Name what gets harder: cross-shard queries, transactions, unique constraints, celebrities.
> 4. **Async work.** Move non-critical work to a queue to absorb bursts.
> 5. **Stateless tier.** Scale horizontally, and check connection counts to the database, adding a pooler.
> 6. **Blast radius.** Multi-AZ, and consider splitting users into cells.
>
> Then migration, which interviewers like: dual-write or change data capture, backfill, verify, switch reads, then writes, with a rollback path.
>
> Finally the trade-off: replication lag means users may not see their own write, so route their reads to the primary briefly after writing.
