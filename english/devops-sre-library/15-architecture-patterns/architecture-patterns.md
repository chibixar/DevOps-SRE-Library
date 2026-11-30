# Architecture Patterns

## Table of Contents
- [Distributed Systems Failure Modes](#distributed-systems-failure-modes)
- [The Fallacies of Distributed Computing](#the-fallacies-of-distributed-computing)
- [Resilience Patterns](#resilience-patterns)
- [Circuit Breakers](#circuit-breakers)
- [Bulkheads](#bulkheads)
- [Retries & Backoff](#retries--backoff)
- [Timeouts](#timeouts)
- [Caching Strategies Overview](#caching-strategies-overview)
- [Event-Driven Architecture](#event-driven-architecture)
- [Synchronous vs Asynchronous Communication](#synchronous-vs-asynchronous-communication)
- [Graceful Degradation](#graceful-degradation)
- [Common Production Failure Patterns](#common-production-failure-patterns)

---

## Distributed Systems Failure Modes

(Full treatment in the dedicated deep-dive.) Unlike a single-process program, a distributed system's components can fail **independently and partially** — one node down while others are healthy, a network partition isolating a subset of nodes, a message delayed but not lost, a node that's slow rather than fully failed (the hardest failure mode to detect and handle correctly).

| Failure mode | Characteristics |
|---|---|
| Crash failure | A node stops completely, cleanly detectable (eventually) via timeout/heartbeat |
| Omission failure | A message is lost (sent but never arrives) |
| Timing failure | A message/response arrives, but later than expected |
| Byzantine failure | A node behaves arbitrarily/maliciously, potentially sending conflicting information to different observers |

**Gotcha:** most practical infrastructure engineering focuses on crash and timing failures — the common, "honest but potentially slow or dead" failure model.

- **Byzantine fault tolerance** — handling nodes that might actively lie; a much stronger, more expensive guarantee.
- **Where it belongs** — blockchain/consensus systems explicitly designed to tolerate malicious participants.
- **Where it doesn't** — typical internal infrastructure, where all nodes are assumed to run trusted code, just potentially failed or slow.

---

## The Fallacies of Distributed Computing

A classic list (originally from L. Peter Deutsch and others at Sun Microsystems) of assumptions engineers new to distributed systems often make, each of which is false:

1. The network is reliable.
2. Latency is zero.
3. Bandwidth is infinite.
4. The network is secure.
5. Topology doesn't change.
6. There is one administrator.
7. Transport cost is zero.
8. The network is homogeneous.

**Gotcha:** these aren't historical curiosities — modern cloud-native systems rediscover these fallacies constantly in subtly new forms:

| Fallacy | Modern manifestation |
|---|---|
| The network is reliable | Unhandled timeout/retry logic for inter-service calls |
| Latency is zero | Synchronous call chains that compound latency unexpectedly across many hops (see Synchronous vs Asynchronous below) |
| Topology doesn't change | Hardcoded IPs/endpoints that break under Kubernetes' inherently dynamic pod IP churn |

> **Key insight:** recognizing which fallacy underlies a given production bug is a genuinely useful diagnostic lens, not just trivia.

---

## Resilience Patterns

Resilience patterns are techniques for preventing a failure in one component from cascading into a failure of the entire system — the core engineering response to the failure modes above.

| Pattern | Problem it solves |
|---|---|
| Circuit breaker | Prevents repeatedly calling a known-failing dependency, wasting resources and prolonging recovery |
| Bulkhead | Prevents one dependency's resource exhaustion from exhausting shared resources needed by other, unrelated operations |
| Retry with backoff | Handles transient failures without either giving up too early or overwhelming a struggling dependency with immediate retries |
| Timeout | Bounds how long a caller waits for a response, preventing indefinite resource tie-up on a hung dependency |
| Rate limiting | Protects a service from being overwhelmed by excessive request volume, from any source (legitimate traffic spike or a misbehaving client) |

**Gotcha:** each pattern covers one failure shape — they are combined (timeout + retry with backoff + circuit breaker + bulkhead), not chosen between; see the sections below for how each misfires alone.

---

## Circuit Breakers

A circuit breaker tracks the failure rate of calls to a dependency and, once failures exceed a threshold, "opens" — immediately failing subsequent calls (without even attempting the actual call) for a cooldown period, then periodically allowing a small number of test calls through ("half-open" state) to check if the dependency has recovered before fully "closing" (resuming normal call flow) again.

```
States: Closed (normal) -> [failure threshold exceeded] -> Open (fail fast) 
        -> [cooldown elapses] -> Half-Open (test calls) 
        -> [test calls succeed] -> Closed
        -> [test calls fail] -> Open (reset cooldown)
```

**Gotcha:** a circuit breaker's primary value is protecting the **calling** service from wasting its own resources (threads, connections, latency budget) on calls doomed to fail/timeout against an already-struggling dependency.

- **Self-protection** — it's as much about the caller as about reducing load on the failing dependency.
- **Common misreading** — it's not purely an altruistic "be nice to the downstream service" mechanism; this distinction is easy to miss when first learning the pattern.

---

## Bulkheads

Named after ship compartmentalization (a hull breach floods one compartment without sinking the whole ship) — isolating resources (thread pools, connection pools, even entire service instances) per dependency or per use case, so that one dependency's slowness/failure exhausting its allocated resource pool doesn't also exhaust resources needed for calls to unrelated, healthy dependencies.

```
WITHOUT bulkheads: a single shared thread pool serves calls to both Dependency A (healthy)
and Dependency B (slow/hanging) — B's calls occupy threads waiting on slow responses,
eventually exhausting the shared pool, causing calls to A to fail too (A is healthy,
but there are no threads left to serve its calls) — this is called "resource starvation
cascading" and is one of the most common real-world cascading failure mechanisms.

WITH bulkheads: Dependency A and Dependency B each have their OWN dedicated thread/connection
pool — B's pool exhausting due to B's slowness has zero effect on A's separately-allocated pool.
```

**Gotcha:** bulkheading has a real resource cost — a deliberate trade of some resource efficiency for fault isolation.

| | Shared pool | Dedicated pools per dependency |
|---|---|---|
| Total allocated resources | Lower, more efficiently utilized | Higher, potentially under-utilized most of the time |
| Fault isolation | None — one slow dependency starves all | Failure contained to one pool |

- **Over-applying** — bulkheading every possible dependency, even low-risk ones, can waste meaningful resources without a correspondingly meaningful resilience benefit.
- **Rule** — apply where cascading-failure risk is real and significant, not reflexively everywhere.

---

## Retries & Backoff

```
Naive retry (no backoff): immediately retry on failure
  -> if the dependency is struggling due to overload, immediate retries from EVERY
     failed caller simultaneously can actually worsen the overload (a "retry storm"),
     making recovery slower or preventing it entirely

Exponential backoff: wait progressively longer between retries (1s, 2s, 4s, 8s, ...)
  -> reduces retry pressure on a struggling dependency, giving it room to recover

Exponential backoff WITH jitter: add randomness to the wait time
  -> prevents many callers that failed at the same moment (e.g. all callers of a service
     that just crashed) from retrying in lockstep at exactly the same recalculated intervals,
     which would otherwise recreate periodic synchronized load spikes even with backoff
```

```python
import random
import time

def retry_with_jitter(func, max_attempts=5, base_delay=1.0):
    for attempt in range(max_attempts):
        try:
            return func()
        except TransientError:
            if attempt == max_attempts - 1:
                raise
            delay = random.uniform(0, min(30.0, base_delay * (2 ** attempt)))  # full jitter, capped
            time.sleep(delay)
```

**Gotcha:** retrying a non-idempotent operation (see `13-messaging-streaming`'s idempotency coverage) can cause duplicate side effects identical to the at-least-once-delivery duplication problem — retry logic must be paired with idempotency guarantees on the operation being retried, or retries themselves become a source of data corruption rather than purely a resilience improvement.

---

## Timeouts

| Timeout setting | Failure |
|---|---|
| Too high | Little protection — the caller still waits a long time before giving up, tying up its own resources (see Circuit Breaker's self-protection point above) |
| Too low | Spurious failures for operations that are simply naturally slow sometimes — not failed, just slower than an overly aggressive timeout allows |

**Gotcha:** tune timeouts from actual observed latency distributions (p99, p99.9 of the dependency's real response time), not an arbitrary round number — set them somewhat above the dependency's own expected worst-case latency, not its average.

### Timeout budget propagation

In a multi-hop call chain (A calls B calls C calls D), each hop's timeout should account for the cumulative time already spent.

- **Example** — A sets a 5-second timeout for the whole operation; B takes 3 seconds internally before calling C; C effectively has only ~2 seconds of budget remaining.
- **Uncoordinated failure** — C's own independently-configured timeout might be larger, so A times out and gives up while C/D are still actively (and uselessly — the result will never reach the original caller) working.
- **Fix: deadline propagation** — explicitly pass the remaining time budget through the call chain, as done natively in gRPC's context deadlines or similar mechanisms.

> **Key insight:** deadline propagation is a more correct, holistic approach than independently-configured, uncoordinated per-hop timeouts.

---

## Caching Strategies Overview

(Full taxonomy in the dedicated deep-dive.) Caching improves latency and reduces load on backing systems, but introduces a fundamental new problem class: cache invalidation (famously one of the "two hard problems in computer science," along with naming things and off-by-one errors) — ensuring cached data doesn't diverge from the source of truth in ways that matter for correctness.

**Gotcha:** many concurrent requests missing a just-expired entry all fall through to the backing store at once (thundering herd) — see Common Production Failure Patterns below and the caching-strategies deep-dive.

---

## Event-Driven Architecture

Services communicate by publishing and reacting to events (state changes) rather than direct synchronous request/response calls — see `13-messaging-streaming` for the underlying transport mechanics.

- **Decoupling** — a producer doesn't need to know who's listening, or even if anyone currently is.
- **Extensibility** — a new consumer can be added without modifying the producer at all.

**Gotcha:** event-driven architectures trade direct-call simplicity (a synchronous call's failure is immediately visible to the caller) for two costs:

- **Debugging complexity** — tracing a causal chain of effects across asynchronously-triggered events requires correlation IDs and distributed tracing (see `09-observability`), since there's no single call stack to inspect.
- **Eventual consistency** — a consumer reacting to an event does so at some point after the event was published, not instantaneously.

> **Key insight:** this is a genuine architectural trade-off, not a strictly superior replacement for synchronous communication — choose it where the specific interaction genuinely benefits from decoupling and asynchrony, not as a default architectural style everywhere.

---

## Synchronous vs Asynchronous Communication

| | Synchronous (REST/gRPC request-response) | Asynchronous (event/message-based) |
|---|---|---|
| Caller blocks waiting for a response | Yes | No (fire-and-forget, or poll/callback later) |
| Latency compounding across a call chain | Direct — each hop's latency adds to the total | Decoupled — a slow downstream consumer doesn't block the original producer |
| Failure visibility | Immediate, to the caller | Delayed/indirect (requires monitoring the consumer side separately) |
| Coupling | Tighter (caller needs the callee available NOW) | Looser (callee can process whenever it's ready) |

**Gotcha:** a long synchronous call chain (A calls B calls C calls D, all synchronously) compounds weaknesses:

- **Latency** — at minimum the **sum** of every hop's latency.
- **Availability** — the **product** of every hop's availability (see the SLO aggregation math in `09-observability`'s deep-dive).
- **Fix** — convert even one or two hops to asynchronous where architecturally appropriate (e.g. D's work doesn't need to complete before A can return a meaningful response to its own caller); this can dramatically improve both perceived latency and overall availability.

> **Key insight:** synchronous chains inherit the compounding weaknesses of every link; asynchronous boundaries break that compounding at exactly the point they're introduced.

---

## Graceful Degradation

Rather than failing entirely when a non-critical dependency is unavailable, a well-designed system continues operating with reduced functionality — serving a product page without personalized recommendations (if the recommendation service is down) rather than failing the entire page load, for instance.

```python
def get_product_page(product_id):
    product = get_product_details(product_id)  # critical path, must succeed
    try:
        recommendations = get_recommendations(product_id, timeout=0.5)
    except (TimeoutError, ServiceUnavailableError):
        recommendations = []  # degrade gracefully, don't fail the whole page
    return render_page(product, recommendations)
```

**Gotcha:** graceful degradation requires explicitly classifying every dependency:

| Class | Behavior without it |
|---|---|
| Genuinely critical | Page fails |
| Enhancing-but-non-critical | Page degrades but still functions |

- **Default trap** — treating every dependency as equally critical (the common, simpler-to-write pattern of letting any exception propagate and fail the whole request) forfeits this resilience benefit entirely, even with well-implemented circuit breakers and timeouts.

> **Key insight:** graceful degradation is as much an application-logic design decision as an infrastructure pattern.

---

## Common Production Failure Patterns

- **Cascading failures from missing bulkheads**: see Bulkheads section above — one of the most common real-world causes of "why did an unrelated service go down when only Service X had a problem."
- **Retry storms amplifying an outage**: see Retries & Backoff gotcha above — retries without backoff/jitter can transform a recoverable transient issue into a prolonged, self-reinforcing outage.
- **Thundering herd on cache expiry**: many concurrent requests all missing a just-expired cache entry simultaneously, all falling through to the backing store/database at once — see the caching-strategies deep-dive for mitigation patterns (request coalescing, staggered TTLs, probabilistic early expiration).
- **Unbounded timeout chains causing resource exhaustion**: a caller with no timeout (or an excessively long one) waiting on a hung dependency ties up its own threads/connections indefinitely, which can itself cascade into resource exhaustion for the caller — see Timeouts above.
- **Synchronous call chains amplifying latency/availability degradation**: see Synchronous vs Asynchronous gotcha above.

**Gotcha:** most of these compound each other in a real incident — a missing timeout feeds a retry storm that exhausts a shared pool; trace the chain rather than fixing only the first symptom.
