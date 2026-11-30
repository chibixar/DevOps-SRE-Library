# Architecture Patterns — Cheatsheet

## Distributed Failure Modes

| Mode | Characteristic |
|---|---|
| Crash | Node stops completely, detectable via timeout |
| Omission | Message lost (sent, never arrives) |
| Timing | Message arrives, later than expected |
| Byzantine | Node behaves arbitrarily/maliciously |

Most infra engineering handles crash+timing; Byzantine tolerance is for blockchain/consensus specifically.

---

## Fallacies of Distributed Computing

1. Network is reliable
2. Latency is zero
3. Bandwidth is infinite
4. Network is secure
5. Topology doesn't change
6. One administrator
7. Transport cost is zero
8. Network is homogeneous

---

## Resilience Patterns

| Pattern | Solves |
|---|---|
| Circuit breaker | Repeated calls to a known-failing dependency |
| Bulkhead | One dependency's exhaustion starving others |
| Retry+backoff | Transient failures without retry storms |
| Timeout | Indefinite resource tie-up on hung dependency |
| Rate limiting | Overload protection |

---

## Circuit Breaker States

```
Closed (normal) -> [threshold exceeded] -> Open (fail fast)
-> [cooldown] -> Half-Open (test calls) -> Closed or back to Open
```

---

## Sync vs Async Communication

| | Synchronous | Asynchronous |
|---|---|---|
| Caller blocks | Yes | No |
| Latency chain | Sums across hops | Decoupled |
| Failure visibility | Immediate | Delayed/indirect |
| Coupling | Tight | Loose |

Long sync chains: latency = SUM of hops, availability = PRODUCT of hops' availability.

---

## Gotchas (one-liners)

- Circuit breakers protect the CALLER's own resources, not just "being nice" to the dependency.
- Bulkheads cost resource efficiency for fault isolation — don't over-apply to low-risk deps.
- Retries without backoff+jitter can cause retry storms that worsen an outage.
- Retrying non-idempotent operations duplicates side effects — pair with idempotency.
- Timeout too high = weak protection; too low = spurious failures. Base on p99/p99.9, not average.
- Deadline propagation > independently-configured per-hop timeouts in multi-hop chains.
- Graceful degradation requires explicitly classifying critical vs non-critical dependencies.
- Thundering herd on cache expiry: many concurrent misses hit the backing store simultaneously.
