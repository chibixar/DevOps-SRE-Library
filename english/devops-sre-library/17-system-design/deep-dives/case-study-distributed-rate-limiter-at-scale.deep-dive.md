# Deep Dive: Case Study — Distributed Rate Limiter at Global Scale

- **Already covered** — `case-studies.deep-dive.md`'s Rate Limiter case study covers the single-node algorithm choice (fixed window, sliding window, token bucket) and the "shared Redis counter" baseline design.
- **This deep-dive** — picks up exactly where that one explicitly leaves off, narrowly focused on **enforcing one global limit accurately across many geographically distributed enforcement points** (e.g. hundreds of CDN edge PoPs, or multiple regional API gateway clusters) without either a single bottleneck counter or unbounded inaccuracy.
- **Prerequisite** — read that file first for the algorithm-level mechanics assumed as background here.

---

## The Problem Statement, Precisely

A single shared Redis instance (or cluster) works fine for enforcing a global limit when all enforcement happens from one region/datacenter — every rate-limiter node can reach the same counter store with low, consistent latency.

This breaks down specifically when enforcement points are **globally distributed**:
- a CDN with edge PoPs on multiple continents, or an API gateway deployed per-region for latency reasons;
- each handling a slice of total traffic for the same client/API key;
- needing to jointly enforce one single global limit (e.g. "this API key gets 10,000 requests/minute, in total, across every region combined").

```
Naive centralized approach: every edge PoP, on every request, calls a single
centralized counter store (e.g. one Redis cluster in us-east-1) to check/increment
the global count.

Cost: every request now pays a cross-region round trip to us-east-1 BEFORE being
allowed through -- a request originating in Singapore, destined for a Singapore
edge PoP, pays ~200ms+ round-trip latency to a centralized counter in Virginia,
on EVERY SINGLE REQUEST, entirely defeating the latency benefit of having an
edge PoP in Singapore in the first place.
```

**Why this isn't a tunable trade-off but an architectural non-starter at this scale**:
- **Latency** — the entire reason a CDN deploys edge PoPs is to keep request-handling latency local; routing every request through one centralized counter re-introduces exactly the cross-region latency the edge architecture exists to eliminate.
- **Global SPOF** — that one centralized store becomes a global single point of failure: its outage doesn't just degrade rate limiting, it can take down request handling everywhere if the design fails closed.
- **Higher stakes** — the fail-open/fail-closed discussion in the existing Rate Limiter case study applies here with even higher stakes, given the SPOF is now global, not regional.

---

## Option A: Fully Centralized, Strongly Consistent

```
Every enforcement node synchronously checks/increments one authoritative
counter (or counter cluster, possibly sharded by API key but still centrally
located) before allowing a request through.

Accuracy: perfect -- the limit is never exceeded by even one request, since
every check is against the single source of truth.

Cost: every single request pays the round-trip latency to the (likely distant,
for most PoPs) centralized store; the centralized store's own throughput and
availability become a hard ceiling on the ENTIRE system's request throughput
and availability, globally, for every region, not just its own.
```

This is the baseline the existing case study already describes (a single Redis instance/cluster) — correct and sufficient when all traffic originates near that store, but exactly the design that breaks down under the multi-region/multi-PoP scenario this file is specifically about.

---

## Option B: Local Counting with Periodic Sync (Approximate, Eventually Consistent)

```
Each enforcement node (edge PoP, regional gateway) maintains its OWN local
counter for each rate-limited key, incrementing it locally with NO network
round-trip per request (fast, fully local).

Periodically (e.g. every 2 seconds), each node:
1. Pushes its local increment delta to a central aggregator (or a gossip
   exchange among peer nodes).
2. Receives back the current GLOBAL aggregate count (sum across all nodes).
3. Uses that global count (as of the last sync) to decide whether it's
   still within budget to keep allowing requests locally, until the next sync.

Accuracy: approximate -- between sync intervals, a node is making local
admit/reject decisions based on a global count that's up to one sync
interval STALE, meaning the true global count can overshoot the configured
limit during that window before any node becomes aware and starts rejecting.
```

**Why this trade is usually the right one at genuine global scale, despite accepting some overshoot**:

| Option | Cost imposed | When it applies |
|---|---|---|
| A (centralized) | Hard latency and availability ceiling | On every single request, everywhere, permanently |
| B (local + sync) | Bounded, quantifiable, typically small overshoot risk | Only when a client suddenly bursts right at the limit boundary; the overwhelming majority of requests stay fast and local |

> **Key insight:** for most real-world rate-limiting purposes (protecting backend capacity from abuse, enforcing fair-use tiers) a bounded, small overshoot is an acceptable, explicitly-budgeted cost — not a correctness failure — in exchange for eliminating a global synchronous dependency on every request.

---

## Worked Numeric Example: Quantifying the Overshoot

```
Setup:
- Global limit: 10,000 requests/minute for a given API key, enforced jointly
  across 20 edge PoPs worldwide.
- Sync interval: every 2 seconds (30 syncs per minute).
- Each PoP independently allocates itself an even share of the budget between
  syncs: 10,000 / 20 PoPs / 30 syncs-per-minute = ~16.7 requests allowed per
  PoP per 2-second window, based on the MOST RECENTLY KNOWN global count.

Attack/burst scenario: a client sends a sudden burst, submitting requests to
ALL 20 PoPs SIMULTANEOUSLY, right at the instant a new 2-second sync window
has just begun (worst case: maximum staleness before the next sync corrects it).

Within that single 2-second window, each PoP -- unaware of what the OTHER 19
PoPs are concurrently allowing, since they haven't synced yet -- independently
permits up to its own local allowance.

If each PoP's local allowance for this window is set generously (e.g. using
a locally-cached share of 600 requests/minute equivalent, i.e. 20 req/2-sec
window, to avoid being overly conservative), and the client floods all 20
PoPs simultaneously:

Maximum requests admitted in this single window = 20 PoPs * 20 req/window
                                                  = 400 requests

Against a PER-WINDOW target budget of 10,000/30 ≈ 333 requests, this is an
overshoot of (400 - 333) / 333 ≈ 20% for that single 2-second window.

Over a full minute, assuming the sync mechanism corrects course after
detecting the burst (nodes receiving the updated global count and tightening
their local allowance accordingly for subsequent windows), the overshoot is
largely confined to the ONE window where the burst coincided with maximum
staleness -- total overshoot across the full minute is much smaller than 20%,
typically in the low single-digit percent range once averaged, but the
WORST-CASE single-window overshoot (the number that matters for capacity
planning headroom on the backend being protected) is the ~20% figure above. That figure follows from the chosen 20-request allowance, not from the design: it is not a general bound.
```

**Why the worst-case single-window number, not the averaged-over-a-minute number, is the one that should drive backend capacity planning**:
- A backend system being protected by this rate limiter needs to survive the *worst plausible instant*, not merely stay within budget on average.
- Provisioning backend capacity only for the smoothed, averaged overshoot (a low single-digit percent) while the actual worst-case burst window can spike 20% over budget is the same category of estimation mistake as sizing for average load instead of peak load (see `17-system-design/deep-dives/back-of-envelope-estimation.deep-dive.md`'s peak-multiplier worked example).

> **Key insight:** the sync-interval-driven overshoot needs its own explicit "peak multiplier" reasoning, derived from the specific sync interval and node count, not assumed away.

**Gotcha — shortening the sync interval has diminishing returns and a real cost**:

| Change | Effect |
|---|---|
| Halve the sync interval (2s -> 1s) | Roughly halves the worst-case staleness-driven overshoot |
| Same change, cost side | Doubles the aggregation/gossip traffic and central-aggregator load |
| Sub-second intervals at large node count (hundreds of CDN PoPs, not just 20) | Can recreate a meaningful fraction of the latency/throughput burden Option A was trying to avoid — the aggregator now processes and responds to sync requests from every node multiple times per second |

The sync interval is a genuine, bounded-but-nonzero cost dial, not a free parameter to simply crank down arbitrarily.

---

## Option C: Hierarchical / Regional Aggregation (A Practical Middle Ground)

```
Rather than EVERY edge PoP syncing directly with one single global aggregator,
introduce a regional tier:

Edge PoPs (many, per region) -> Regional aggregator (one per region,
    e.g. us-east, eu-west, ap-southeast) -> Global aggregator (one, combining
    regional sums)

Edge-to-regional sync: frequent (sub-second to low-single-second), since
intra-region latency is low.
Regional-to-global sync: less frequent (can tolerate a longer interval,
e.g. 5-10 seconds), since this tier doesn't need to be as tight -- the
regional aggregator ALREADY enforces a reasonably accurate regional sub-budget
locally, with the global sync mainly reconciling cross-region imbalances
(e.g. one region getting an unexpectedly large share of a client's traffic).
```

**Why hierarchical aggregation reduces overshoot without proportionally increasing cross-region traffic**:
- **Regional tier does the tightening** — most of the work of keeping local admission decisions close to accurate happens there, using low-latency intra-region communication.
- **Cross-region sync is coarse** — the expensive, higher-latency sync only happens region-to-global, not PoP-to-global.
- **Participant count is bounded** — one per region, regardless of how many edge PoPs exist within each region, decoupling "total PoP count" from "cross-region sync traffic volume."

> **Key insight:** a direct structural parallel to how a sharded/tiered architecture generally reduces coordination overhead — bound how many participants need to coordinate at the expensive tier, independent of total system size.

---

## Step 6 (Trade-offs) — Choosing Between These Options

- **Choose centralized (Option A)** when all enforcement genuinely happens from one region/datacenter, or when the rate limit protects something where even a small overshoot is unacceptable (e.g. enforcing a hard legal/contractual usage cap with financial penalties for exceeding it).
  - In that case, the latency cost of centralization is the explicitly accepted price for zero-overshoot accuracy.
- **Choose local-with-periodic-sync (Option B)** for genuinely global, latency-sensitive enforcement (CDN-edge-style) where a small, bounded, quantified overshoot is an acceptable cost — which is the common case for abuse protection and fair-use tiering, where the actual goal is "keep usage roughly within budget and prevent runaway abuse," not cryptographic-grade precision.
- **Choose hierarchical aggregation (Option C)** once node count grows large enough (tens to hundreds of enforcement points) that direct per-node syncing with one global aggregator would itself become a throughput bottleneck, independent of the staleness/overshoot concern — this is a scale-driven evolution of Option B, not a fundamentally different philosophy.
- **What's traded away in all non-centralized options**: a mathematically guaranteed hard ceiling.
  - Every approximate approach accepts that the true global count CAN exceed the configured limit, bounded by a quantifiable (and tunable, via sync interval and node count) margin, not an absolute guarantee.
  - State this explicitly to anyone depending on the limit as a hard capacity-protection mechanism: "approximately 10,000/minute, with up to ~20% worst-case burst overshoot in a single short window" (true only while each PoP is capped at 20 requests per 2 s window) is a meaningfully different guarantee than "never more than 10,000/minute."
  - Backend capacity planning must account for the former, not assume the latter.
