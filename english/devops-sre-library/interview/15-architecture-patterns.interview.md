# Interview: Architecture Patterns

Tap a question to reveal the answer. Say your answer out loud first.

Source: [`architecture-patterns.md`](../15-architecture-patterns/architecture-patterns.md)

---

## Warm-up

> [!question]- 1. What makes a distributed system fundamentally harder than a single process?
> Partial failure. Some components fail while others keep running, and no one has a complete, current view of which is which.
>
> A single process crashes or raises an exception, and the failure is obvious. In a distributed system:
> - A node can be down, slow, or unreachable from only some peers.
> - A message can be lost, delayed, duplicated, or reordered.
> - Each node only has its own, possibly stale, opinion about the others.
>
> The practical consequence is uncertainty. When a call times out you don't know whether the request never arrived, is still running, or succeeded and only the reply was lost. That is why we need timeouts, idempotency, quorums and outcome-based monitoring. They don't remove the uncertainty, they make it safe to act despite it.
>
> **Follow-up:** *Which failure is hardest to handle?* — A node that is slow rather than dead. It passes health checks, keeps receiving traffic, and ties up callers' threads and connections.

> [!question]- 2. Name the main failure types in a distributed system.
> Crash, omission, timing and Byzantine failures.
>
> | Type | What happens | Typical handling |
> |---|---|---|
> | Crash | Node stops completely | Heartbeats, timeouts, failover |
> | Omission | A message is sent but never arrives | Retries, acknowledgements |
> | Timing | The response arrives, but too late | Timeouts, deadlines, hedging |
> | Byzantine | Node behaves arbitrarily or maliciously, possibly telling different peers different things | BFT consensus |
>
> Most infrastructure assumes the non-Byzantine model: nodes run trusted code and are honest, just possibly slow or dead. Raft and Paxos make this assumption. Byzantine fault tolerance is much more expensive (classically 3f+1 nodes to tolerate f faulty ones, versus 2f+1 for crash faults) and is mainly used where participants are not trusted, such as blockchains.
>
> **Follow-up:** *Can a bug cause Byzantine behaviour?* — Yes. Corrupted memory or a faulty NIC can make a node send wrong data. We usually handle it with checksums and validation, not a full BFT protocol.

> [!question]- 3. What are the fallacies of distributed computing, and why do they still matter?
> They are eight false assumptions, usually credited to L. Peter Deutsch and colleagues at Sun:
>
> 1. The network is reliable.
> 2. Latency is zero.
> 3. Bandwidth is infinite.
> 4. The network is secure.
> 5. Topology doesn't change.
> 6. There is one administrator.
> 7. Transport cost is zero.
> 8. The network is homogeneous.
>
> They still matter because cloud systems rediscover them all the time:
> - Missing timeouts and retry handling assumes a reliable network.
> - A chatty chain of 20 sequential calls assumes zero latency.
> - Hardcoded IPs assume a stable topology, which Kubernetes pod churn breaks.
> - Plaintext internal traffic assumes a secure network.
> - Ignoring cross-AZ and cross-region data charges assumes transport is free.
>
> They are a useful diagnostic lens: for a production bug, ask which assumption the code silently made.
>
> **Follow-up:** *Which one bites most often?* — In my view "the network is reliable" and "latency is zero", because the code works perfectly in a local test and fails only under real load.

> [!question]- 4. What is a circuit breaker and what are its states?
> It is a wrapper around calls to a dependency that stops calling it once it is clearly failing, and fails fast instead.
>
> ```
> Closed     normal flow, failures are counted
>   -> threshold exceeded
> Open       calls rejected immediately, no network attempt
>   -> cooldown elapses
> Half-Open  a few test calls allowed
>   -> success: Closed
>   -> failure: Open again
> ```
>
> The first benefit is to the caller: it stops spending threads, connections and latency budget on calls that are going to fail. The second is that the struggling dependency gets less load and room to recover.
>
> The caller needs a plan for the open state: a fallback, cached data, a queued operation, or a clean error.
>
> **Follow-up:** *What is a common misconfiguration?* — Tripping on a raw failure count with no minimum request volume or time window, so a low-traffic path opens on a few random errors.

> [!question]- 5. What is the bulkhead pattern?
> Isolating resources per dependency or workload, so that exhaustion in one can't starve the others. The name comes from ship compartments.
>
> Without it, a shared thread pool serves dependency A (healthy) and B (hanging). Calls to B pile up waiting, take every thread, and calls to A start failing although A is fine.
>
> With it, A and B each have their own pool or concurrency limit. B can exhaust only its own.
>
> | | Shared pool | Dedicated pools |
> |---|---|---|
> | Utilisation | Better | Some capacity sits idle |
> | Fault isolation | None | Contained |
>
> Bulkheads can be thread pools, connection pools, semaphores, separate deployments, node pools, or whole cells per group of tenants. Apply them where a cascading failure is a real risk, not to every minor dependency.
>
> **Follow-up:** *Do you need thread pools in async runtimes?* — Not necessarily, but you still need a concurrency limit per dependency, because connections and memory are still finite.

> [!question]- 6. Synchronous versus asynchronous communication: what is the difference?
> With synchronous request-response the caller waits for the answer. With asynchronous messaging it hands off the work and continues.
>
> | | Synchronous (REST, gRPC) | Asynchronous (queue, events) |
> |---|---|---|
> | Caller waits | Yes | No |
> | Latency | Adds up along the chain | Consumer slowness doesn't block the producer |
> | Failure visibility | Immediate | Delayed, must monitor the consumer |
> | Coupling | Callee must be up now | Callee can catch up later |
>
> Use synchronous when the caller needs the result to continue, for example checking a password. Use asynchronous when the work can finish later, such as sending an email or updating analytics.
>
> Async is not free: you get eventual consistency, duplicate delivery, ordering questions, dead-letter handling and harder tracing. You also now depend on the broker being available.
>
> **Follow-up:** *What do you alert on for async consumers?* — Consumer lag, age of the oldest message, and dead-letter queue depth.

> [!question]- 7. What does an API gateway do?
> It is the single front door to a set of backend services and handles cross-cutting concerns in one place.
>
> - TLS termination
> - Authentication and coarse authorization
> - Rate limiting and quotas
> - Routing to the right backend
> - Sometimes response aggregation
> - Access logs, metrics, request IDs
>
> Without it, each service reimplements token validation and limits, and a security fix must be applied many times over.
>
> The costs: it is an extra hop, it must be highly available because everything goes through it, and it can become a coupling point where every team's change competes in one shared configuration. Keep business logic out of it. Fine-grained authorization, such as "may this user see this order", still belongs in the service that owns the data.
>
> **Follow-up:** *Gateway versus service mesh?* — A gateway mainly handles traffic entering the system. A mesh mainly handles service-to-service traffic inside it: mTLS, retries, timeouts and telemetry.

## Core

> [!question]- 8. How do you choose a timeout value?
> From the dependency's measured latency distribution, set somewhat above its normal worst case such as p99 or p99.9, then checked against the caller's own latency budget.
>
> - Too high: little protection, threads and connections stay tied up on a hung call.
> - Too low: healthy but slow requests are reported as failures, and retries add more load.
>
> Other points:
> - Set connect and request timeouts separately. Connect should be short.
> - Check library defaults. Many HTTP clients wait forever or very long.
> - The timeout must cover retries: three attempts of 2 s each plus backoff can't fit in a 5 s budget.
> - Revisit it as latency changes, and use different values per endpoint. A report export and a key lookup shouldn't share one.
>
> ```bash
> curl --connect-timeout 1 --max-time 3 https://api.example.com/health
> ```
>
> **Follow-up:** *Does a client timeout cancel the server's work?* — Not by itself. The server may keep processing and commit, so unless cancellation is propagated you must treat the outcome as unknown.

> [!question]- 9. Explain retries with exponential backoff and jitter.
> Retry transient failures, wait exponentially longer each time, and randomise the wait so clients don't retry in lockstep.
>
> Immediate retries multiply load on an overloaded service. Backoff spreads them over time. But clients that failed together would still retry together, so jitter breaks the synchronisation.
>
> ```python
> # "full jitter": random point between 0 and the capped exponential value
> delay = random.uniform(0, min(cap, base * 2 ** attempt))
> time.sleep(delay)
> ```
>
> Full jitter spreads load much better than adding a small fixed random amount, which becomes irrelevant once the exponential part is large.
>
> Rules that matter as much as the formula:
> - Retry only retryable errors (timeouts, connection resets, 429, 503), not 400 or 403.
> - Only retry idempotent operations.
> - Cap attempts and total time, and honour `Retry-After`.
> - Retry at one layer only. Three layers with three attempts each give 27 calls at the bottom.
>
> **Follow-up:** *What is a retry budget?* — A limit on retries as a share of normal traffic, for example 10%, so retries can't multiply load during a broad outage.

> [!question]- 10. Which failures should trip a circuit breaker, and how do you tune it?
> Count failures that indicate the dependency is unhealthy: timeouts, connection errors and 5xx. Don't count client errors such as 400 or 404, which say nothing about its health.
>
> Settings:
> - Failure-rate threshold over a sliding window, for example 50% over 10 s.
> - Minimum request volume, so two failures out of two don't open it.
> - Slow-call threshold, because a slow dependency is often worse than a failing one.
> - Cooldown before half-open.
> - Number of probe calls allowed in half-open.
>
> Scope is the subtle part. One breaker for a whole service can block healthy endpoints or shards because one is broken. A breaker per endpoint or per host is more precise but sees less traffic each.
>
> Export state changes as metrics and alert on open breakers, otherwise a fallback can hide an outage for hours.
>
> **Follow-up:** *Is each instance's breaker state shared?* — Usually not. Each instance decides locally, which is simpler and avoids a new shared dependency, at the cost of each one learning separately.

> [!question]- 11. How do timeouts, retries, circuit breakers and bulkheads work together?
> They cover different failure shapes, so you combine them.
>
> - Timeout: bounds one attempt.
> - Retry with backoff and jitter: recovers from a brief glitch.
> - Circuit breaker: stops trying when the failure is sustained.
> - Bulkhead: limits how much of the caller one dependency can consume.
> - Fallback: defines what the user gets when all of this fails.
>
> A typical wrapping order, outside in:
>
> ```
> overall deadline
>   -> retry
>     -> circuit breaker
>       -> bulkhead (concurrency limit)
>         -> per-attempt timeout
>           -> remote call
> ```
>
> Libraries differ, so be explicit about whether the breaker counts each attempt or the whole retried operation. Retries must stop as soon as the breaker is open.
>
> Each one misfires alone: retries without a breaker hammer a dead service, timeouts without bulkheads still allow pool exhaustion under high concurrency.
>
> **Follow-up:** *Where would you implement them?* — In a client library or a mesh. Avoid configuring retries in both, or they multiply.

> [!question]- 12. What is rate limiting and how does it differ from load shedding?
> Rate limiting caps how many requests a client, tenant or route may send. Load shedding rejects work because the server itself is overloaded, whoever sent it.
>
> | Algorithm | Behaviour |
> |---|---|
> | Token bucket | Steady rate with bursts up to bucket size |
> | Leaky bucket | Smooths output to a constant rate |
> | Fixed window | Simple, allows double bursts at window edges |
> | Sliding window | More accurate, more state |
>
> Return `429 Too Many Requests` with `Retry-After`. For server overload, `503` is the usual choice.
>
> A distributed limiter needs shared state or a per-instance share of the limit. Decide what happens if that store is down: fail open keeps the service available, fail closed protects the backend.
>
> Load shedding should drop low-priority work first and reject early, before spending CPU on it.
>
> **Follow-up:** *Why also limit concurrency?* — A request rate that is fine at 50 ms latency can overwhelm you at 5 s, because in-flight requests grow with latency.

> [!question]- 13. What is graceful degradation?
> Keeping the core function working, with reduced features, when a non-critical dependency fails.
>
> ```python
> def get_product_page(product_id):
>     product = get_product_details(product_id)      # critical
>     try:
>         recs = get_recommendations(product_id, timeout=0.5)
>     except (TimeoutError, ServiceUnavailableError):
>         recs = []                                  # optional
>     return render_page(product, recs)
> ```
>
> It requires classifying every dependency as critical or optional. The default coding style, letting any exception propagate, makes everything critical.
>
> Fallbacks include empty sections, cached or stale data, defaults, read-only mode, or accepting a write into a queue. Some must not fail open: if the authorization or fraud check is down, quietly allowing everything is not degradation.
>
> Watch out for untested fallbacks. They run rarely, so exercise them with fault injection, and emit a metric whenever one is used.
>
> **Follow-up:** *Why is a short timeout important here?* — An optional call that hangs for 30 s still breaks the page, whatever the exception handler says.

> [!question]- 14. What is deadline propagation and why is it better than per-hop timeouts?
> The caller sets one overall time budget, and each hop passes the remaining budget to the next.
>
> Suppose A allows 5 s for A to B to C. B spends 3 s before calling C, so C really has about 2 s. If C has its own independent 10 s timeout, A gives up while C keeps working on a result nobody will read. Under load this wasted work makes things worse.
>
> With propagation, C sees 2 s left, sets its downstream timeouts accordingly, and can reject immediately if the work can't finish in time.
>
> gRPC has deadlines built in. In Go, passing the incoming `context` to outgoing calls carries them forward; in other languages check whether it is automatic. Over plain HTTP you need a header convention and code that honours it. Passing a relative remaining time avoids depending on synchronised clocks.
>
> **Follow-up:** *Should a compensation or cleanup use the same deadline?* — No. Cleanup needs its own budget, or it is cancelled exactly when the request times out.

> [!question]- 15. What happens to latency and availability in a long synchronous call chain?
> Latency adds up and availability multiplies down.
>
> For sequential hops, total latency is at least the sum of the hops. For hard serial dependencies with independent failures, availability is the product:
>
> ```
> 0.999 ^ 4 = 0.996
> ```
>
> Four services at 99.9% give about 99.6%, roughly four times the downtime of one. Tail latency compounds too: more hops mean a greater chance that at least one is slow.
>
> Ways to improve:
> - Make work that isn't needed for the response asynchronous.
> - Call independent dependencies in parallel, which helps latency but not availability.
> - Cache or locally replicate the data needed from another service.
> - Make some dependencies optional with a fallback.
> - Remove hops that add nothing.
>
> Real failures are often correlated (same region, same database), so the product formula is a model, not a guarantee.
>
> **Follow-up:** *Does redundancy change the math?* — Yes. Independent replicas fail together with probability (1−a)^n, so availability is 1−(1−a)^n.

> [!question]- 16. What are the benefits and costs of event-driven architecture?
> The benefit is decoupling: a producer publishes a fact and doesn't need to know who consumes it. New consumers are added without changing the producer, and a slow consumer doesn't block it.
>
> Costs:
> - Eventual consistency.
> - No single call stack, so you need correlation IDs and tracing.
> - Duplicate and out-of-order delivery to handle.
> - Event schemas become a public contract.
> - Failures are quiet: a stuck consumer doesn't return an error to anyone.
>
> A classic production trap is the dual write: saving to the database and then publishing to the broker. A crash in between loses the event. The transactional outbox fixes it: write the event to an outbox table in the same transaction, then a relay or CDC publishes it, at least once.
>
> Choose it where the interaction benefits from asynchrony, not as a default everywhere.
>
> **Follow-up:** *Event versus command?* — An event states what happened and may have many consumers. A command asks one specific recipient to do something.

> [!question]- 17. Explain the cache-aside pattern.
> The application checks the cache, and on a miss reads the database and fills the cache. The cache itself knows nothing about the database.
>
> ```python
> def get_user(user_id):
>     key = f"user:{user_id}"
>     user = cache.get(key)
>     if user is None:
>         user = db.get_user(user_id)
>         cache.set(key, user, ttl=300)
>     return user
> ```
>
> Pros: only data that is read gets cached, and a cache outage can be survived if the database can take the load.
>
> Cons: a miss costs a lookup, a query and a write; a cold cache is slow; and consistency is entirely the application's job.
>
> On update, write the database first and then delete the key. If the delete fails or the process crashes between the two, the cache stays stale until the TTL, so always set a TTL as a safety net.
>
> **Follow-up:** *Delete or update the key on write?* — Usually delete. Concurrent updates can write the cache in a different order from the database.

> [!question]- 18. Compare write-through and write-behind caching.
> Write-through writes the cache and the backing store before acknowledging. Write-behind acknowledges after the cache write and persists later.
>
> | | Cache-aside | Write-through | Write-behind |
> |---|---|---|---|
> | Write latency | Database | Cache plus store | Cache only |
> | Staleness | Invalidation gap | Small, if all writes use this path | Store lags the cache |
> | Data-loss risk | None added | None added | Unflushed writes can be lost |
>
> Write-through is often described as always consistent, but two systems aren't updated atomically. Partial failures, concurrent writers or a job writing straight to the database can still cause divergence, so keep a TTL.
>
> Write-behind suits high-volume data where some loss is acceptable, such as view counters, or a cache with real durability and replication. It also allows batching, at the cost of retry and ordering logic.
>
> **Follow-up:** *Does write-through solve cold reads?* — No. Keys that were never written through still need read-miss loading.

> [!question]- 19. What cache invalidation strategies do you know?
> TTL expiry, explicit invalidation, event-driven invalidation and versioned keys.
>
> | Strategy | How it works | Trade-off |
> |---|---|---|
> | TTL | Entry expires after a fixed time | Simple; stale up to the TTL |
> | Explicit | Writer deletes or updates the key | Fresh, but every write path must remember |
> | Event-driven | CDC or events trigger invalidation | Catches all database writes; more infrastructure and some lag |
> | Versioned keys | `user:123:v5`, bump the version | No delete needed; must look up the version, old entries linger until evicted |
>
> In practice I combine them: explicit or CDC invalidation for freshness, plus a TTL as the backstop. Add random jitter to TTLs so keys loaded together don't expire together.
>
> Decide per data type how stale is acceptable. A product description can be minutes old; a permission check or an account balance often can't be.
>
> **Follow-up:** *How do you detect staleness bugs?* — Sample cached values and compare them with the source, and report the mismatch rate as a metric.

> [!question]- 20. What is the saga pattern and how does it compare with two-phase commit?
> A saga splits a business transaction into a sequence of local transactions, each in one service. If a later step fails, compensating transactions undo the completed ones, usually in reverse order.
>
> | | 2PC | Saga |
> |---|---|---|
> | Commit | All participants decide together | Each step commits immediately |
> | Locks | Held until the decision | Only within a local step |
> | Coordinator failure | Participants can block | No distributed locks are held, though the saga must be resumed |
> | Isolation | Stronger | None across steps |
> | Failure handling | Abort | Compensate |
>
> Saga fits long-running workflows across independently deployed services. The price is visible intermediate state: others can see stock reserved but not yet paid. You handle that with explicit states such as `PENDING`, and semantic locks.
>
> **Follow-up:** *When would you still use 2PC or one database?* — When invariants truly need atomicity and isolation. Often the better answer is to keep that data inside one service.

> [!question]- 21. Choreography or orchestration?
> In choreography, services react to each other's events with no central coordinator. In orchestration, one component knows the sequence and tells each service what to do.
>
> ```
> Choreography:  OrderCreated -> StockReserved -> PaymentCharged -> ShipmentScheduled
> Orchestration: orchestrator -> reserve -> charge -> schedule
> ```
>
> | | Choreography | Orchestration |
> |---|---|---|
> | Coupling | Services know event schemas | Orchestrator knows all participants |
> | Visibility | Flow scattered across subscribers | Readable in one place |
> | Compensation | Each service reacts to failures | Orchestrator drives it |
> | Risk | Event spaghetti, cycles | A logic-heavy central component |
>
> I'd use choreography for two or three simple steps, and orchestration beyond four or five or when there is branching, timeouts or audit needs.
>
> The orchestrator must persist its state after each step, using a state table or a durable workflow engine, or a crash leaves sagas half done.
>
> **Follow-up:** *Is the orchestrator a single point of failure?* — Not if it is stateless replicas over durable saga state, with safe resume.

> [!question]- 22. What is an idempotency key?
> A unique value the client generates once per logical operation and sends with every attempt, so the server can recognise a retry and not perform the action twice.
>
> ```http
> POST /charges HTTP/1.1
> Idempotency-Key: 7c1a9e34-6f21-4b8a-9d02-5e441a9f0c3e
>
> {"customer_id": "cust-884", "amount": 4500, "currency": "USD"}
> ```
>
> It exists because after a timeout the client can't tell whether the request never arrived, failed, or succeeded with the response lost. With a key it can simply retry.
>
> Rules:
> - The client creates it before the first attempt.
> - The same key is reused for retries, including after a client restart, so persist it.
> - The server stores the key with the result and replays it.
> - A new logical operation gets a new key.
>
> A server-generated request ID, or a new UUID per attempt, gives tracing but no deduplication.
>
> **Follow-up:** *Which HTTP methods are idempotent by definition?* — GET, HEAD, OPTIONS, TRACE, PUT and DELETE. POST and PATCH are not guaranteed to be.

> [!question]- 23. What is CQRS?
> Command Query Responsibility Segregation: separate models for changing data and for reading it.
>
> ```
> write: app -> command handler -> write model (normalised, enforces rules)
> read:  app -> query handler   -> read model  (denormalised, shaped for queries)
> write model -> projection (usually async) -> read model
> ```
>
> It helps when the two sides have very different needs: a transactional order flow versus dashboards with heavy joins and much higher read volume. Each side can be modelled and scaled for its job.
>
> It does not require two databases or event sourcing. Separate code models over one database, or materialised views, already count.
>
> Costs: more moving parts, projections to monitor and rebuild, and staleness if they are asynchronous. For simple CRUD it is over-engineering. Apply it to the parts of a system that need it.
>
> **Follow-up:** *Is a read replica CQRS?* — Not by itself. It splits read traffic but keeps the same model, though it has a similar lag problem.

> [!question]- 24. What is event sourcing?
> Storing every state change as an immutable event, and deriving current state from that log.
>
> ```
> 1 AccountOpened  0
> 2 Deposited      500
> 3 Withdrawn      150
> current balance = 350 (computed by replay)
> ```
>
> ```python
> state = reduce(apply, events, initial_state)
> ```
>
> Benefits: a natural audit trail, "what did it look like on date X" queries, and the ability to build new read models from history.
>
> Costs: event schema versioning forever, replay time (hence snapshots), projections and eventual consistency for queries, and a difficult fit with data-deletion requirements. Deletion usually means keeping personal data outside the log or encrypting it per subject and destroying the key; whether that satisfies a regulation is a legal question.
>
> Concurrency is normally handled by appending with an expected stream version, so two writers can't both act on stale state.
>
> **Follow-up:** *Does CQRS require event sourcing?* — No. They are separate patterns. Event sourcing usually needs CQRS-style read models, not the reverse.

> [!question]- 25. What is the Backend-for-Frontend pattern, and how does it relate to an API gateway?
> A BFF is a backend layer dedicated to one client type, such as mobile or web, that aggregates and shapes data for that client. It usually sits behind a shared gateway rather than replacing it.
>
> ```
> client -> edge gateway (TLS, auth, rate limits)
>             -> mobile BFF / web BFF (aggregation, shaping)
>                  -> domain services
> ```
>
> | | One generic gateway | BFF per client |
> |---|---|---|
> | Operations | One component | Several |
> | Response shape | Superset of everyone's needs | Fits the client |
> | Release coupling | High | Low |
> | Ownership | Often unclear | The client team |
>
> Introduce it when clients measurably differ: payload size, round trips, auth flow or release cadence. Without that evidence it is extra services to secure and monitor.
>
> Keep domain rules in the domain services, or they get duplicated across BFFs and drift.
>
> **Follow-up:** *Alternative to a BFF?* — GraphQL lets clients choose fields, but you must then control query complexity, caching and N+1 calls.

## Deep

> [!question]- 26. Can you tell a slow node from a dead one?
> Not reliably with timeouts alone. A dead node, an overloaded node and a healthy node behind a congested link all look the same: no reply in time.
>
> So failure detection is a trade-off:
> - Short timeout: fast failover, more false positives.
> - Long timeout: fewer false alarms, longer outage.
>
> A false positive can be worse than a slow detection. Failing over an overloaded database moves load to a cold replica, and the old primary may still be writing.
>
> Improvements: require several missed heartbeats, have multiple observers agree, use adaptive detectors such as phi accrual, and watch real request outcomes. None removes the uncertainty, so the action taken must be safe even if the judgement is wrong. That means fencing the old owner, and idempotent retries.
>
> **Follow-up:** *What is fencing?* — Each new lock or leader grant gets a higher token, and the storage rejects requests with an older one, so a paused former leader can't corrupt data.

> [!question]- 27. What is split-brain and how do quorum systems prevent it?
> Two nodes both believe they are leader and accept writes, producing divergent histories.
>
> ```
> [L] | [F1 F2]     partition: F1 and F2 elect a new leader, L doesn't know
> ```
>
> Raft and Paxos prevent divergent *committed* data because every commit needs a majority. Any two majorities overlap, and terms or ballots let nodes reject the old leader. So an isolated L may briefly still think it leads, but it can't commit anything.
>
> CheckQuorum is an extra measure: the leader steps down when it stops hearing from a majority. It limits how long a stale leader lingers, which matters for clients stuck on it and for lease-based reads, but majority commit is what protects writes.
>
> Real split-brain happens with heartbeat-only failover without a majority, such as a two-node primary-standby pair. Use an odd number of voters or a witness, plus fencing of the old primary.
>
> **Follow-up:** *Why not four nodes?* — Majority is three, so it tolerates one failure, the same as three nodes.

> [!question]- 28. Why can't you order events by wall-clock time, and what are the alternatives?
> Clocks on different machines drift, and NTP only bounds the error. If the skew is larger than the gap between two writes, timestamps can put them in the wrong order.
>
> Lamport clock:
>
> ```
> local event:  c = c + 1
> receive:      c = max(c, received) + 1
> ```
>
> If A happened before B, then L(A) < L(B). The reverse is not true: a smaller number doesn't prove causality, and it can't detect concurrency.
>
> Vector clocks keep one counter per node. If neither vector is greater than or equal to the other in all entries, the events are concurrent. The cost is size that grows with the number of participants.
>
> Hybrid logical clocks combine physical time with a logical counter. Some databases bound clock uncertainty explicitly and wait it out, as Spanner does with TrueTime.
>
> For timeouts and durations on one machine, use a monotonic clock, not wall time.
>
> **Follow-up:** *Where does skew also hurt?* — Token and certificate validity, leases, and traces that show a child starting before its parent.

> [!question]- 29. What is the Two Generals' Problem and what does it mean for exactly-once delivery?
> Two parties communicating over a lossy channel can't reach guaranteed common agreement with any finite number of messages.
>
> A sends "attack at dawn" but doesn't know it arrived. B acknowledges but doesn't know the acknowledgement arrived. Every further acknowledgement has the same problem.
>
> For messaging, when a sender gets no acknowledgement it can either not resend (at-most-once, may lose) or resend (at-least-once, may duplicate). The transport alone can't give exactly-once delivery over an unreliable network.
>
> What we build is exactly-once *effect*: at-least-once delivery plus idempotent or deduplicated processing, with the dedup record committed atomically with the state change.
>
> Some platforms advertise exactly-once semantics, for example Kafka transactions. That holds within a defined boundary, such as read-process-write inside Kafka. An external side effect like an email or a card charge still needs its own idempotency.
>
> **Follow-up:** *Does TCP solve this?* — No. It retransmits and deduplicates within one connection, but after a reset you don't know what the application processed.

> [!question]- 30. Why is a compensating transaction not a rollback?
> A rollback discards changes that were never committed or visible. A compensation is a new business action that offsets an already committed one.
>
> A refund doesn't un-charge a card. The statement shows both, the receipt was already sent, and other systems may have acted on the charge.
>
> So compensations:
> - Can fail, and need retries and eventually manual handling.
> - May take days to take effect.
> - Leave visible history.
> - Must be idempotent.
> - Should commute with later changes: release 2 units, don't restore the old stock number.
>
> Sagas also lack isolation. Concurrent sagas can cause dirty reads or lost updates. Countermeasures include pending states as semantic locks, rereading before writing, commutative updates, and ordering risky steps to reduce exposure.
>
> **Follow-up:** *What if compensation keeps failing?* — Keep the saga in an explicit `COMPENSATION_FAILED` state, alert, and give operators a safe way to resume. Never drop it silently.

> [!question]- 31. How do you handle a saga step that can't be undone?
> Put it as late as possible, after every step that can still fail for business reasons.
>
> Sending an SMS, printing a label or calling a third party without a cancel API can't be compensated. If it runs early and a later step fails, the customer has been told something that is no longer true.
>
> A useful way to structure it:
> - Compensatable steps first: reserve stock, authorise payment.
> - A pivot step, the point of no return, for example capturing the payment.
> - Retriable steps after it, which must eventually succeed: send confirmation, update analytics.
>
> Note that placing a step last doesn't remove the need to compensate: if that last step fails, all earlier ones still have to be undone. It only means you never need to undo the irreversible step itself.
>
> Where possible, turn an irreversible action into a two-phase one: authorise then capture, reserve then confirm, with automatic expiry.
>
> **Follow-up:** *What if the irreversible call times out?* — The outcome is unknown. Query its status or retry with an idempotency key before deciding to compensate.

> [!question]- 32. How do you implement server-side idempotency without races?
> Claim the key atomically with a unique constraint, and only the request that wins the claim performs the action.
>
> ```sql
> INSERT INTO idempotency_keys (key, request_hash, status, created_at)
> VALUES ($1, $2, 'in_progress', now())
> ON CONFLICT (key) DO NOTHING
> RETURNING key;
> ```
>
> A returned row means you own it. No row means someone else does: read it, then replay the stored response or report that it is in progress.
>
> A common mistake is relying on `SELECT ... FOR UPDATE` first. In PostgreSQL it locks nothing when the row doesn't exist, so two requests can both see "not found". The primary key is what saves you.
>
> If the side effect is in the same database, do the claim, the change and the result in one transaction. If it is an external call, you can't: commit the claim, call out, then record the result, and pass an idempotency key to the provider too.
>
> Scope keys per client or tenant so one can't read another's response.
>
> **Follow-up:** *Why store a request hash?* — To reject reuse of a key with a different payload instead of returning an unrelated result.

> [!question]- 33. A retry arrives while the original is still running, or the original process crashed. What then?
> Never execute a second time just because the first hasn't finished.
>
> For an in-flight duplicate, two options:
> - Return `409` with `Retry-After`. Simple and holds no resources.
> - Wait and poll for a bounded time, then return the stored result. Friendlier, but ties up threads, especially during a slow dependency.
>
> The harder case is a crash after claiming the key. The row stays `in_progress` forever unless you design recovery:
> - Store a lease such as `locked_until`.
> - When it expires, one worker takes over atomically.
> - Before redoing anything, find out whether the side effect happened: query the provider by your reference, or retry with the same downstream idempotency key.
>
> Blindly re-executing after lease expiry reintroduces the double charge. A reconciliation job that resolves stale rows is worth having.
>
> **Follow-up:** *Should failures be cached?* — Cache final outcomes such as a declined card. For transient errors where nothing happened, release the key so a retry can run.

> [!question]- 34. How long should idempotency keys be kept?
> At least as long as any client might retry, with a margin. 24 hours is a common default, not a law.
>
> If the server expires keys after 24 hours while a client or queue keeps retrying for 48, the late retry is treated as new and can charge twice.
>
> Think about every source of replay:
> - Client retry policies
> - Offline mobile queues
> - Dead-letter queue redrives days later
> - Manual replays during incident recovery
>
> Document the window as part of the API contract and have clients stop retrying, or check status, beyond it. For money, also keep a permanent business-level uniqueness constraint, for example on the order ID, as a second line of defence.
>
> Manage growth with TTL or time-partitioned tables, and drop old partitions instead of large deletes.
>
> **Follow-up:** *Can a Redis TTL key be the store?* — For low-risk operations yes. For payments, eviction or failover can lose the key, and it isn't atomic with the database change.

> [!question]- 35. Can cache-aside serve stale data even if every write invalidates the key?
> Yes, through a race between a reader and a writer.
>
> ```
> 1. Reader misses, reads value v1 from the database
> 2. Writer commits v2
> 3. Writer deletes the cache key
> 4. Reader, delayed, writes v1 into the cache
> ```
>
> The cache now holds v1 until the TTL expires. Reading from a lagging replica makes it much more likely.
>
> Mitigations:
> - A TTL on every entry to bound the damage.
> - Version the value and set it only if newer, using a Lua script or compare-and-set.
> - Leases: the cache gives the missing reader a token, and a delete invalidates that token.
> - Delayed second delete shortly after the write, which narrows the window but doesn't close it.
> - CDC-driven invalidation, which also covers writers that forget.
>
> For data that must be correct, such as balance checks before a debit, don't decide from the cache. Read the source inside the transaction.
>
> **Follow-up:** *Why not delete before writing the database?* — A reader can then refill the old value before the commit, which is an even easier race.

> [!question]- 36. What is a cache stampede and how do you prevent it?
> A hot key expires, many concurrent requests miss at once, and all of them hit the database.
>
> The main fix is request coalescing, or single-flight: one caller recomputes and the rest wait for it.
>
> ```python
> value = cache.get(key)
> if value is None:
>     with lock_for(key):
>         value = cache.get(key)      # re-check
>         if value is None:
>             value = fetch()
>             cache.set(key, value, ttl=300)
> ```
>
> A process-local lock still allows one fetch per instance. With many instances that may be fine; otherwise use a distributed lock with a short expiry. Local lock maps also need cleanup.
>
> Other options:
> - Serve stale while revalidating in the background.
> - Probabilistic early refresh.
> - TTL jitter, for many keys expiring together.
> - Background refresh of known hot keys.
> - Negative caching for keys that don't exist.
>
> **Follow-up:** *What if the fetch fails?* — Don't let every waiter retry in turn. Share the error briefly or serve the stale value.

> [!question]- 37. How does probabilistic early expiration (XFetch) work?
> Each read may decide to refresh slightly before expiry, with a probability that rises as expiry approaches, so one early request refreshes while others still get hits.
>
> ```python
> # delta = how long recomputation took, beta = 1.0 by default
> early = delta * beta * -math.log(1.0 - random.random())   # >= 0
> if time.time() + early >= expiry:
>     value = recompute_and_store()
> ```
>
> The sign matters. The random term must push the current time *forward* towards expiry. If it is subtracted, refresh happens after the TTL, or never when the cache has already dropped the entry, and you keep the stampede.
>
> Properties:
> - Expensive items (large `delta`) start refreshing earlier.
> - `beta > 1` refreshes more eagerly, `< 1` less.
> - No locks or coordination.
>
> Limits: it helps keys with steady traffic. A rarely read key still expires, and more than one request can refresh, so combine it with single-flight for very expensive values.
>
> **Follow-up:** *What must the cache entry store?* — The value, the recompute duration and the expiry time.

> [!question]- 38. How do you version events in an event-sourced system?
> Old events are immutable and get replayed for years, so the code must understand every version ever written.
>
> | Approach | How | Note |
> |---|---|---|
> | Additive changes | Only add optional fields with defaults | Cheapest, preferred |
> | Upcasting | Convert old shapes to the latest at read time | Keeps the reducer clean |
> | New event types | `DepositedV2` alongside `Deposited` | Explicit, handlers accumulate |
> | Copy and transform | Migrate into a new stream or store | Heavy, needs audit care |
>
> Example: v2 adds `currency`. The upcaster fills in `USD` for old events only if that is documented historical truth. If it is a guess, you are inventing data.
>
> Never change the meaning of an existing field. Changing `amount` from units to cents under the same name corrupts balances silently.
>
> Keep a test that replays fixtures of every historical version, and check producer compatibility in CI with a schema registry.
>
> **Follow-up:** *How do you fix a wrong event?* — Append a correcting event. Don't edit history.

> [!question]- 39. What are snapshots in event sourcing?
> A saved copy of computed state at a given stream version, so loading doesn't replay the whole history.
>
> ```
> snapshot: account 42, version 49500, balance 18420
> load = snapshot + events with version > 49500
> ```
>
> Take one every N events or on a schedule, typically asynchronously.
>
> A snapshot is a disposable cache, not a second source of truth. If the reducer had a bug, delete the snapshots and rebuild them from events. Never patch one by hand. Store the reducer or schema version with it, so a code change can invalidate old snapshots.
>
> Test that replaying from zero and from a snapshot give the same state.
>
> Don't add snapshots before measuring. Short streams replay quickly. Very long streams often suggest the stream boundary is wrong, for example one stream per account per period would be better.
>
> **Follow-up:** *Do snapshots let you delete old events?* — Technically you can archive them, but deleting gives up audit history and the ability to rebuild new projections.

> [!question]- 40. Why is active-active multi-region much harder than active-passive?
> Active-passive has one writer at a time. Active-active lets every region accept writes to the same data, so conflicts happen in normal operation, not only during failover.
>
> Synchronous coordination across regions costs tens to hundreds of milliseconds. With asynchronous replication, two regions can update one entity before either sees the other.
>
> | | Active-passive | Active-active |
> |---|---|---|
> | Writers | One region | All |
> | Conflicts | Around failover | Continuous |
> | Failover | Promotion, unreplicated writes may be lost | Shift traffic, in-flight replication may still be lost or delayed |
> | Capacity | Standby partly idle | Each must absorb a lost region |
>
> Alternatives: give each entity a home region (read locally, write at home), which avoids most conflicts; or use a globally consistent database with quorum commit, which avoids conflicts but pays cross-region latency on writes.
>
> Also plan global uniqueness, ID generation, schema changes and data residency.
>
> **Follow-up:** *When is full active-active justified?* — When you measurably need local write latency and write availability, and the data can tolerate or merge conflicts.

> [!question]- 41. Compare last-write-wins, vector clocks, CRDTs and application-level merge.
> | Strategy | What it does | Weakness |
> |---|---|---|
> | Last-write-wins | Keeps the higher timestamp | Silently drops writes; sensitive to skew |
> | Vector clocks | Detects whether writes are ordered or concurrent | Doesn't resolve them |
> | CRDT | Data type that always converges | Only some data types; metadata overhead |
> | App merge | Domain rules | Bespoke code and tests |
>
> A G-Counter keeps a count per region and merges by taking the maximum per region:
>
> ```
> A sees {A:12, B:7},  B sees {A:10, B:9}
> merged {A:12, B:9} = 21
> ```
>
> Merge is commutative, associative and idempotent, so order and duplicates don't matter.
>
> Convergence is not the same as business correctness. A counter CRDT can't by itself enforce "stock never below zero". Invariants like that need one authority or pre-allocated quotas per region. A naive union merge for a shopping cart also brings back deleted items unless removals are tracked.
>
> **Follow-up:** *When is LWW fine?* — Where losing the older value is harmless, such as a last-seen timestamp.

## Scenario

> [!question]- 42. One downstream service slows down and suddenly unrelated endpoints of your API fail. What happened and what do you do?
> The likely cause is shared resource exhaustion: requests waiting on the slow dependency occupy all workers or connections.
>
> Diagnosis:
> 1. Look at per-dependency latency. Find the one whose latency rose first.
> 2. Check saturation: thread pool active and queued, connection pool waits, event loop lag, open sockets.
> 3. Take a thread dump or profile. Many stacks blocked in the same client call confirms it.
> 4. Check configured timeouts. Often they are missing or very long.
>
> ```bash
> ss -tan state established | wc -l
> jstack <pid> | grep -c 'PaymentClient'
> ```
>
> Mitigation: shorten the timeout, open the breaker or disable the feature with a flag, and serve a fallback. Restarting only helps briefly, and scaling out may just add more blocked workers.
>
> Prevention: per-dependency concurrency limits or pools, timeouts, breakers, a fallback for optional calls, fault-injection tests with *latency* (not only errors), and alerts on pool saturation.
>
> Also check readiness probes: if they depend on the slow service, every pod can be removed at once.

> [!question]- 43. A dependency had a two-minute blip, but the outage lasted an hour. Why?
> Most likely a retry storm kept it overloaded after the original cause had gone. This is a metastable failure: the system stays broken because of its own reaction.
>
> What I check:
> 1. Request rate at the dependency compared with user traffic. A large ratio means amplification.
> 2. Retry settings at every layer: app, SDK, mesh, gateway, queue consumer, and user refresh.
> 3. Whether the server is doing work for callers that already timed out.
> 4. Whether caches went cold or connections were all re-established at once.
>
> Mitigation: cut the load first. Disable or reduce retries, shed or rate limit at the edge, then ramp traffic back gradually. Adding capacity helps only if the new instances aren't immediately overwhelmed.
>
> Prevention:
> - Backoff with full jitter, few attempts.
> - Retries at one layer, with a retry budget.
> - Circuit breakers.
> - Deadline propagation, so expired work is dropped.
> - Bounded queues that reject early.
> - Load tests that include recovery after a fault, not just steady load.

> [!question]- 44. Customers report being charged twice. How do you investigate and fix it?
> First stop the harm, then find where one intent became two charges.
>
> Immediate: identify affected transactions by reconciling your records with the payment provider, pause any replaying job, and agree refunds with the business.
>
> Trace one duplicate:
> 1. Two requests with the same idempotency key? The server's dedup is broken: non-atomic check, a key expired too soon, or a regional store that isn't shared.
> 2. Different keys for one order? The client generates a new key per attempt, or a double click created two operations.
> 3. One request, two provider calls? Internal retry without a provider-side idempotency key.
> 4. Message redelivered? Consumer not idempotent.
>
> Typical evidence: timestamps about one timeout interval apart, pointing to retry after a lost response.
>
> Fix: client key persisted across retries, atomic claim with a unique constraint, request hash, the key passed to the provider, and a business constraint such as one successful charge per order.
>
> Prevention: a test that drops the response after commit and asserts one charge, plus automated daily reconciliation.

> [!question]- 45. In an active-active setup, a customer's shipping address reverted to an old one. No errors anywhere. What happened?
> I'd suspect last-write-wins silently picking a stale write with a newer timestamp.
>
> Diagnosis:
> 1. Get the write history of that field from audit logs or CDC in both regions: value, region, server time, client, request ID.
> 2. Find which write arrived last and where it came from.
> 3. Check whether it was an offline or queued client replaying an old edit. Then its timestamp reflects when it was sent, not when the user decided. Perfectly synchronised clocks wouldn't help.
> 4. If the writes were close together, check clock offset on both sides.
>
> ```bash
> chronyc tracking
> ```
>
> Fix for the customer: restore the correct value and check affected orders.
>
> Fix for the system: clients send the version they edited, and a stale version is rejected or raised as a conflict. Alternatively give each customer a home region and do conditional writes there. Vector clocks detect concurrency; a policy still has to resolve it.
>
> Prevention: log and count discarded writes, and keep LWW only for fields where dropping the older value is harmless.

> [!question]- 46. Users complain of intermittent slowness, but every health check is green. How do you approach it?
> This looks like a gray failure: something is degraded without being down.
>
> Steps:
> 1. Confirm with real user metrics: p99 and error rate, not averages.
> 2. Break down by instance, node, AZ, shard, version, endpoint and tenant. Look for one outlier.
> 3. Use traces of slow requests to see which span and which instance they share.
> 4. On the suspect, check disk latency, CPU throttling, memory and GC pauses, packet loss and retransmits.
>
> ```bash
> iostat -xz 1
> ss -ti                      # retransmits per connection
> cat /sys/fs/cgroup/cpu.stat # inside the container: nr_throttled
> ```
>
> Mitigation: drain or cordon the suspect and see whether latency recovers, keeping it for analysis.
>
> Why checks missed it: a shallow `/healthz` answers quickly while real queries stall.
>
> Prevention: passive outlier detection in the load balancer or mesh, per-instance latency alerts, and SLO alerts based on request outcomes. Avoid deep liveness probes that check shared dependencies, or one slow database restarts the whole fleet.

> [!question]- 47. The cache cluster restarted and the database fell over. How do you recover and prevent it?
> A cold cache sent the full read volume to a database sized only for the miss fraction. At a 95% hit ratio, losing the cache means about 20 times the normal database reads.
>
> Recovery:
> 1. Reduce load: rate limit at the edge, disable non-essential features.
> 2. Cap concurrent database queries so it can make progress instead of thrashing.
> 3. Kill long-running piled-up queries if safe.
> 4. Warm the hottest keys.
> 5. Ramp traffic up gradually while watching hit ratio and database latency.
>
> Just removing all limits once the cache is up usually repeats the collapse.
>
> Prevention:
> - Replicated or multi-node cache, so one restart doesn't lose everything.
> - Rolling restarts that wait for the hit ratio to recover.
> - Cache warming from a key list or replayed traffic.
> - Single-flight and TTL jitter.
> - Serve stale or a degraded response when the database is saturated.
> - Know, and test, what the database can handle with a low hit ratio.

> [!question]- 48. A user saves a change, the page reloads and shows the old value. The system uses CQRS. What do you do?
> Almost certainly the read model hasn't caught up with the write yet. The data is committed; the query side is behind.
>
> Check:
> 1. The write store has the new value.
> 2. Projection lag: age of the last processed event, consumer lag.
> 3. Whether the projector is stuck on a poison event, throwing errors, or slowed by a rebuild.
> 4. Whether a cache in front of the read model is stale.
>
> If lag is small and normal, fix it in the design:
> - Update the UI from the command response.
> - Return the new version or position, and have the query wait until the projection reaches it, with a timeout.
> - Read that user's own entity from the write model for a short period.
>
> If lag is large: fix or dead-letter the bad event, scale the projector (partitioned by entity to keep order), and reprocess. Mind that skipping an event can leave the projection wrong.
>
> Prevention: an SLO on projection lag, idempotent projectors, and building rebuilds into a new table that is switched in only after catching up.

> [!question]- 49. Inventory counts slowly drift upward over weeks. The system uses a saga for orders. Where do you look?
> Upward drift suggests stock is being released more than once, or released when it was never reserved.
>
> Steps:
> 1. Reconcile: compare available stock with initial stock, sales and active reservations, per SKU.
> 2. In the logs, group release operations by reservation ID and look for more than one effect.
> 3. Correlate with timeouts, broker redeliveries and consumer rebalances.
> 4. Read the compensation code. "Read status, then update" isn't safe under concurrency.
>
> Make the state change the guard, in one transaction:
>
> ```sql
> UPDATE reservations SET status = 'RELEASED'
>  WHERE id = $1 AND status = 'RESERVED';
> -- only if exactly 1 row changed:
> UPDATE stock SET available = available + $2 WHERE sku = $3;
> ```
>
> Also handle a compensation that arrives before the forward step: record the cancellation so a late reserve is refused.
>
> Repair the counts with auditable adjustment entries, not silent overwrites. Prevent with duplicate and reorder tests and a scheduled reconciliation with an alert.

> [!question]- 50. A mobile product list is slow on cellular but fine on the web. What do you do?
> Measure first: payload size, number of requests, server time and transfer time on a throttled network.
>
> ```bash
> curl -so /dev/null -H 'Accept-Encoding: gzip' \
>   -w '%{size_download} %{time_starttransfer} %{time_total}\n' \
>   https://api.example.com/products/9981
> ```
>
> A typical finding: the list calls a generic product endpoint built for the web detail page. It needs name, thumbnail and price, but gets descriptions, reviews and stock, about 14 KB instead of 150 bytes per item, once per product.
>
> Fixes, cheapest first:
> - Enable compression.
> - Add a batch endpoint to avoid 20 round trips.
> - Allow field selection, or return a summary representation.
> - Add a mobile BFF if several screens have the same mismatch.
> - Paginate, cache, and serve correctly sized images.
>
> Behind a BFF, make sure it doesn't just move the N+1 calls server side, though that is cheaper than over cellular.
>
> Prevention: a payload and latency budget per screen, checked in CI and monitored by client type.

> [!question]- 51. The business asks for active-active in three regions for an order system. How do you respond?
> I'd start with requirements, not topology.
>
> Questions:
> - Is the goal lower read latency, lower write latency, or surviving a region loss?
> - What RTO and RPO are required?
> - Which data is written from several regions at once?
> - Which invariants must never break, such as no overselling or double payment?
> - Residency constraints and budget?
>
> Then classify data:
>
> | Data | Approach |
> |---|---|
> | Catalogue | Replicate everywhere, one writer |
> | Orders | Home region per customer |
> | Payments, stock | Single authority or quorum writes; per-region stock quotas |
> | Counters, carts | CRDT or merge |
>
> Often the answer is local reads plus home-region writes, with tested failover. That gives most of the benefit without conflict handling for everything.
>
> Also cover: routing and failover criteria, fencing a failed home region, idempotency across regions, spare capacity to lose one region, and regular failover drills. An untested failover path shouldn't be counted on.

> [!question]- 52. An order saga is stuck halfway: stock reserved, payment unknown, and the orchestrator pod was restarted. What do you do?
> Establish the true state of each step before moving the saga either way.
>
> 1. Read the persisted saga state and the last step attempted.
> 2. Ask the payment provider for the status by our reference or idempotency key.
> 3. If charged, resume forward. If definitely declined, release the stock. If still unknown, retry with the *same* key or wait; don't assume failure.
>
> Compensating on a guess can give the customer a charge with no order.
>
> If there is no persisted state, that is the real bug: an in-memory `try/except` orchestrator loses its place on every deploy.
>
> Prevention:
> - Persist state before and after each step, or use a durable workflow engine.
> - Idempotent steps and compensations.
> - A recovery worker that claims sagas past their deadline.
> - Reservation expiry, coordinated so it can't release stock for a paid order.
> - Metrics for sagas by state and age, with an alert on stuck ones.
> - A documented, safe manual resume.
