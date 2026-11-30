# System Design — Cheatsheet

## The Framework

1. Clarify requirements (functional + non-functional)
2. Estimate scale (order of magnitude only)
3. High-level design (coarse components + data flow)
4. Data model (validated against actual access patterns)
5. Deep dive on 1-2 components (where real depth is shown)
6. Trade-offs & bottlenecks (explicitly name weaknesses)

---

## Requirements Checklist

| Category | Ask about |
|---|---|
| Functional | Core actions, explicit out-of-scope, actual focus area |
| Non-functional | Consistency, availability, latency, durability needs |

---

## Scale Estimation Dimensions

| Dimension | Why it matters |
|---|---|
| DAU/MAU | Baseline load |
| Requests/sec (avg + peak) | Peak often 2-10x average |
| Read:write ratio | Drives caching/replication/DB choice |
| Data volume growth | Storage planning |
| Bandwidth | Media-heavy systems |

Precision doesn't matter — order of magnitude does.

---

## Common Building Blocks

| Block | Purpose |
|---|---|
| Load balancer | Distribute traffic |
| Cache | Reduce latency/backing-store load |
| CDN | Edge-served static content |
| Message queue/stream | Decouple producer/consumer, async |
| Relational DB | Strong consistency, joins, transactions |
| NoSQL DB | Horizontal scale, flexible schema |
| Sharding/consistent hashing | Scale data beyond one node |
| Rate limiter | Protect from excessive volume |
| Circuit breaker | Prevent cascading failure |
| Search index | Full-text/complex query beyond primary DB |

---

## Common Pitfalls

- Naming a specific technology before establishing requirements.
- Over-engineering for unstated scale.
- Under-engineering by ignoring stated scale.
- Silence on cross-store data consistency.
- Ignoring interviewer's steering signals toward a specific component.
- Presenting the first design as final, never revisited/improved.
- No acknowledged trade-offs at all (red flag — all designs trade something).

---

## Gotchas (one-liners)

- Skipping requirements clarification → over- or under-engineered design from a wrong assumption.
- High-level design step should NOT include index/eviction-algorithm-level detail — defer to deep dive.
- Data model must be validated against actual query patterns, not designed in isolation.
- Deep-dive step is most under-invested relative to its interview weight — budget time for it deliberately.
- A design with zero named trade-offs is itself a red flag.
