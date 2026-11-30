# Deep Dive: Back-of-Envelope Estimation

## Why Estimation Skill Is Trainable and Worth Deliberately Practicing

Back-of-envelope estimation isn't about memorizing specific numbers — it's about having a small set of reliable reference constants memorized well enough to combine quickly under time pressure, plus the arithmetic fluency to combine them without a calculator. This deep-dive provides both the reference constants and worked combination examples.

---

## Core Reference Numbers Worth Memorizing

**Time conversions:**
```
1 day = 86,400 seconds (~100,000 for quick mental math — "about 10^5 seconds/day")
1 month = ~2.6 million seconds (~30 days * 86,400)
1 year = ~31.5 million seconds (~3.15 * 10^7)
```

**Latency numbers (the classic "latency numbers every programmer should know," orders of magnitude matter more than exact figures):**

| Operation | Approximate latency |
|---|---|
| L1 cache reference | ~1 ns |
| Branch mispredict | ~5 ns |
| L2 cache reference | ~7 ns |
| Mutex lock/unlock | ~25 ns |
| Main memory reference | ~100 ns |
| Compress 1KB with a fast compressor | ~2,000 ns (2 µs) |
| Send 1KB over 1 Gbps network | ~10,000 ns (10 µs) |
| Read 1MB sequentially from memory | ~250,000 ns (250 µs) |
| Round trip within same datacenter | ~500,000 ns (500 µs) |
| Read 1MB sequentially from SSD | ~1,000,000 ns (1 ms) |
| Disk seek (spinning disk) | ~10,000,000 ns (10 ms) |
| Read 1MB sequentially from spinning disk | ~20,000,000 ns (20 ms) |
| Round trip between continents (e.g. US to Europe) | ~150,000,000 ns (150 ms) |

**Why these specific numbers matter for system design arithmetic**:
- **The span** — roughly 5-6 orders of magnitude between memory access and cross-continent network round trips; the single most important intuition for reasoning about where latency actually comes from in a distributed system.
- **The consequence** — a design that makes even one unnecessary cross-region synchronous call will have that single call dominate total latency over dozens of local memory/cache operations combined.

> **Key insight:** minimizing network hops (especially cross-region ones) in a critical path is almost always higher-leverage than micro-optimizing in-process computation.

**Storage/throughput reference points:**
```
1 character (ASCII) = 1 byte
A typical short text message/tweet = ~100-300 bytes (including metadata)
A compressed JPEG thumbnail = ~10-50 KB
A typical web page's HTML = ~50-100 KB
A standard-definition video, 1 minute = ~10-20 MB (varies hugely with codec/quality)
A high-resolution photo = ~2-5 MB
```

---

## Powers of Two and Powers of Ten: Quick Conversion

```
2^10 ≈ 10^3 (1,024 ≈ 1,000 — "a thousand")
2^20 ≈ 10^6 (1,048,576 ≈ 1,000,000 — "a million")
2^30 ≈ 10^9 (≈ 1,000,000,000 — "a billion")
2^32 ≈ 4.3 * 10^9 (the classic "4 billion," relevant for 32-bit integer overflow / IPv4 address space reasoning)
2^40 ≈ 10^12 (a trillion)
```

This approximation (treating 2^10 as "about 1000") is accurate enough for order-of-magnitude estimation purposes and dramatically speeds up mental arithmetic involving byte sizes, since storage/memory quantities are naturally expressed in binary powers while most people reason more fluently in decimal.

---

## Worked Example 1: Requests Per Second from Daily Active Users

**Scenario**: a service has 100 million daily active users (DAU), each making an average of 10 requests per day. Estimate average and peak requests per second.

```
Total daily requests = 100,000,000 users * 10 requests/user = 1,000,000,000 requests/day

Average requests/second = 1,000,000,000 requests / 86,400 seconds/day
                         ≈ 1,000,000,000 / 100,000 (using the ~10^5 approximation for seconds/day)
                         ≈ 10,000 requests/second (average)

Peak requests/second: traffic is rarely uniform across the day — a common rule of thumb
is peak traffic being 2-3x the average for services with typical daily usage patterns
(higher multipliers, 5-10x, for services with very concentrated usage windows, e.g. a
service primarily used during specific broadcast/event times)

Peak estimate ≈ 10,000 * 3 ≈ 30,000 requests/second
```

**Why the peak multiplier matters more than people initially assume**:
- A system provisioned only for the *average* load (10,000 req/s in this example) would be severely overwhelmed during actual peak hours (30,000 req/s).
- This is precisely why capacity planning (see `16-sre-practices` deep-dive) always designs against peak estimates.
- The specific multiplier is chosen based on the actual traffic pattern shape for that specific service, not a universal constant.

---

## Worked Example 2: Storage Estimation for a Social Media Platform

**Scenario**: a platform has 50 million daily active users, each posting an average of 2 posts/day, each post averaging 280 characters of text plus an optional image (assume 30% of posts include an image, averaging 2MB each). Estimate storage growth per day and per year.

```
Text storage per day:
50,000,000 users * 2 posts/user * 280 bytes/post ≈ 28,000,000,000 bytes ≈ 28 GB/day

Image storage per day:
50,000,000 users * 2 posts/user * 0.30 (fraction with images) * 2,000,000 bytes/image
= 50,000,000 * 2 * 0.3 * 2,000,000
= 60,000,000,000,000 bytes
= 60 TB/day

Total storage growth per day ≈ 28 GB (text) + 60 TB (images) ≈ 60 TB/day (images dominate completely)

Per year: 60 TB/day * 365 ≈ 21,900 TB/year ≈ ~22 PB/year
```

**The key insight this calculation surfaces**: text storage is completely negligible compared to media storage.
- **Backwards priorities** — a design discussion that spends significant time optimizing the text-post database schema's storage efficiency while treating image storage as an afterthought.
- **Where attention belongs** — the actual storage cost and corresponding architectural decisions: CDN usage, image compression/resizing pipelines, storage tier selection per `03-cloud-aws`'s S3 storage classes.

> **Key insight:** a general, broadly-applicable lesson — back-of-envelope estimation often reveals which component of a system actually dominates a specific resource dimension, redirecting design attention toward where it has the most leverage.

---

## Worked Example 3: Cache Sizing

**Scenario**: a service wants to cache the "hot" 20% of its data (the 80/20 rule — a common, reasonable starting assumption for many real-world access-pattern distributions, though it should be validated against actual access logs where possible rather than assumed blindly) to serve the majority of read traffic from cache. Total dataset is 500 million records, each averaging 1 KB.

```
Total dataset size = 500,000,000 records * 1,000 bytes/record = 500,000,000,000 bytes = 500 GB

Hot subset (20%) = 500 GB * 0.20 = 100 GB

Required cache size ≈ 100 GB (plus some overhead for cache metadata/indexing structures,
typically add 10-20% overhead as a rough allowance: ≈ 110-120 GB)
```

**Why validating the 80/20 assumption matters**: this specific ratio is a commonly-cited heuristic, not a universal law.

| Access distribution | Example | Cache size needed |
|---|---|---|
| Extreme skew | 1% of content receiving 90% of traffic — common for viral/trending-content-driven systems | Much smaller cache for similar hit-rate benefits |
| 80/20 (assumed) | Many real-world access patterns | ~20% of dataset + overhead |
| Near-uniform | Less common, but possible for certain analytical/batch-processing workloads | Approaching the full dataset size for meaningful hit rates |

> **Key insight:** stating the 80/20 assumption explicitly, and being ready to discuss how the answer changes if that assumption doesn't hold, demonstrates the kind of critical engagement with assumptions that distinguishes a strong estimation exercise from simply plugging into a formula.

---

## Worked Example 4: Bandwidth for a Video Streaming Service

**Scenario**: a video platform has 10 million concurrent viewers at peak, each streaming at an average bitrate of 3 Mbps (a typical standard-definition-to-HD streaming bitrate). Estimate total peak bandwidth required.

```
Total peak bandwidth = 10,000,000 concurrent viewers * 3 Mbps/viewer
                      = 30,000,000 Mbps
                      = 30,000 Gbps
                      = 30 Tbps (terabits per second)
```

**Why this number matters for architecture, not just a trivia calculation**:
- **Rules out a single origin** — no realistic single-location internet uplink provides 30 Tbps, so serving all traffic from a single origin/datacenter is off the table.
- **Forces a CDN** — this single estimation result directly justifies and necessitates a CDN-based architecture (see `03-cloud-aws` CloudFront coverage), distributing load across many geographically-distributed edge locations, each handling a manageable fraction of the total.
- **Grounding vs intuition** — the alternative is a decision made purely on "CDNs are generally a good practice" intuition, without quantitative grounding.

> **Key insight:** the numbers themselves make the *necessity* (not just the benefit) of a CDN concrete and obviously justified.

---

## Practical Estimation Technique: Round Aggressively, State Assumptions Explicitly

```
Good estimation practice:
"I'll assume roughly 100 million daily active users, since the problem didn't specify
an exact number — let's say each makes about 20 requests per day on average, giving
us roughly 2 billion requests per day, or about 23,000 requests per second on average,
and I'll assume a 3x peak multiplier given this looks like a consumer-facing app with
typical daily usage patterns, so around 70,000 requests per second at peak."
```

Note the explicit statement of every assumption (100M users, 20 requests/user, 3x peak multiplier) — this serves two purposes:
1. **Auditable/correctable reasoning** — an interviewer can immediately push back on any specific assumption if it seems unreasonable, redirecting the estimate without requiring a full do-over.
2. **Visible process** — it demonstrates the estimation is a deliberate, reasoned process rather than a memorized or guessed final number pulled from nowhere, which is precisely the skill this exercise is meant to assess.
