# System Design

## Table of Contents
- [The Interview Framework Overview](#the-interview-framework-overview)
- [Step 1: Clarify Requirements](#step-1-clarify-requirements)
- [Step 2: Estimate Scale](#step-2-estimate-scale)
- [Step 3: High-Level Design](#step-3-high-level-design)
- [Step 4: Data Model](#step-4-data-model)
- [Step 5: Deep Dive on 1-2 Components](#step-5-deep-dive-on-1-2-components)
- [Step 6: Trade-offs & Bottlenecks](#step-6-trade-offs--bottlenecks)
- [Common Building Blocks Reference](#common-building-blocks-reference)
- [Common Interview Pitfalls](#common-interview-pitfalls)

---

## The Interview Framework Overview

System design interviews (and genuine system design work) follow a loose but consistent sequence:

1. **Clarify** what's actually being asked.
2. **Estimate** the scale involved.
3. **Sketch** a high-level architecture.
4. **Define** how data is modeled/stored.
5. **Go deep** on the one or two components that matter most for this specific problem.
6. **Finish** by discussing trade-offs and where the design would break under growth or failure.

- **Scope of this file** — the framework, generically and thoroughly.
- **Worked examples** — a URL shortener, a rate limiter, a chat system, a news feed live in `deep-dives/case-studies.deep-dive.md`; fully worked examples belong there, not duplicated here across every subtopic.

**Why the framework matters beyond interview performance**:
- It mirrors how experienced engineers actually approach a genuinely novel system design problem at work.
- Skipping straight to "let's use microservices and Kafka" without first clarifying requirements and estimating scale produces designs that are either wildly over-engineered for the actual need or missing a critical constraint that reshapes the whole approach.

> **Key insight:** the framework is a discipline for avoiding premature architectural commitment, not merely an interview performance ritual.

**Gotcha:** the steps are a sequence for a reason — jumping ahead to architecture before Steps 1-2 locks in choices that unstated constraints later invalidate.

---

## Step 1: Clarify Requirements

The single most common interview failure mode is diving into design before understanding what's actually being asked — a vaguely-scoped prompt ("design Twitter") has dramatically different correct answers depending on which specific aspect is the actual focus (the timeline/feed generation problem? the follow-graph problem? the trending-topics problem? the media storage problem?).

**Functional requirements** — what must the system actually do:
```
Questions to ask:
- What are the core user-facing actions? (post a tweet, follow a user, view a timeline)
- What's explicitly OUT of scope? (direct messages? ads? search? — explicitly excluding
  scope is as valuable as including it, and demonstrates discipline)
- Are there specific features that are the actual focus of this interview, vs background
  context? (e.g. "design Twitter" might really mean "design the timeline/feed system
  specifically" — ask directly rather than assuming)
```

**Non-functional requirements** — the quality attributes the system must satisfy:
```
- Consistency requirements: can users tolerate eventual consistency (a new post taking a
  few seconds to appear in followers' feeds) or is strong consistency required?
- Availability requirements: what's the acceptable downtime/error rate?
- Latency requirements: what's an acceptable p99 response time for the core user actions?
- Durability requirements: can any data loss be tolerated, or must every write be durable?
```

**Gotcha:** candidates who skip this step and immediately start drawing boxes typically fail one of two ways:

| Failure | What it looks like |
|---|---|
| Over-engineer | Adding complexity for scale/consistency requirements that were never actually stated |
| Miss a stated constraint | A constraint that should have reshaped the entire design — e.g. missing "must support offline editing with eventual sync" and designing a purely online, synchronous system instead |

> **Key insight:** this step should take a genuinely meaningful fraction of the available time (often 10-15% in a 45-minute interview), not be rushed through to "get to the real design work."

---

## Step 2: Estimate Scale

(Full estimation technique and worked numeric examples in `deep-dives/back-of-envelope-estimation.deep-dive.md`.) Before designing, establish rough orders of magnitude for the key scale dimensions — these numbers directly determine architectural choices (a system handling 100 requests/second has fundamentally different correct answers than one handling 1 million requests/second, even for the "same" functional requirements).

```
Dimensions typically worth estimating:
- Daily/Monthly Active Users (DAU/MAU)
- Requests per second (average AND peak — peak often 2-10x average depending on traffic pattern)
- Read:write ratio (many systems are read-heavy, some are write-heavy — this ratio drives
  caching strategy, replication strategy, and database choice significantly)
- Data volume (storage growth per day/month/year)
- Bandwidth (data transfer, especially relevant for media-heavy systems)
```

**Gotcha:** precision doesn't matter here — the goal is correct **order of magnitude**, not an exact number. Spending interview time computing an answer to 3 significant figures when the actual decision only depends on "is this thousands, millions, or billions of requests per day" is a common, time-wasting overcorrection; round aggressively and move on once the order of magnitude is established and its architectural implications are clear.

---

## Step 3: High-Level Design

Sketch the major components and their interactions at a coarse level — this is deliberately a first pass, not the final detailed design; its purpose is establishing a shared mental model (with the interviewer, or with yourself before committing to details) before investing in any one component's specifics.

```
Illustrative high-level sketch for a generic read-heavy web service:

Client -> Load Balancer -> [API servers, horizontally scaled]
                                |
                    +-----------+-----------+
                    |                       |
              [Cache layer]          [Database, primary + read replicas]
                    |
            (cache miss falls through to database)
```

**Gotcha:** a common mistake is including excessive detail at this stage (specific database index structures, specific cache eviction algorithms) before the overall shape of the system is agreed upon — high-level design should name components and their relationships/data flow, deferring "how exactly does component X work internally" to Step 5's deep dive, where it actually belongs and where there's time budgeted for that depth.

---

## Step 4: Data Model

Define the core entities, their relationships, and (at least at a high level) which storage technology fits the access patterns identified in Steps 1-2 — this step directly exercises the relational-vs-NoSQL, consistency, and sharding concepts from `12-databases-storage`.

```
Illustrative data model sketch (simplified social media post system):

User: { user_id, username, created_at, ... }
Post: { post_id, user_id (FK), content, created_at, ... }
Follow: { follower_id, followee_id, created_at }

Key access patterns to validate the model against:
- "Get a user's own posts, most recent first" -> index/partition by user_id + created_at
- "Get a user's home timeline (posts from everyone they follow)" -> this is the HARD
  problem (see deep-dive case study on feed generation — fan-out-on-write vs
  fan-out-on-read trade-off) and is exactly the kind of access pattern that should
  drive the choice of whether a relational join-based approach or a denormalized,
  precomputed approach is more appropriate
```

**Gotcha:** defining a data model purely from an entity-relationship perspective (as you might for a textbook database design exercise) without explicitly validating it against the actual access patterns identified during requirements gathering is a common disconnect.
- **Failure shape** — a schema that's elegantly normalized but requires an expensive multi-table join for the system's single most frequent, latency-sensitive query (like generating a home timeline).
- **Verdict** — that is a design failure regardless of how "clean" the schema looks in isolation.

> **Key insight:** the data model must be derived from and validated against actual query patterns, not designed independently of them.

---

## Step 5: Deep Dive on 1-2 Components

This is where the majority of genuine engineering depth gets demonstrated — picking the 1-2 components that are either (a) the most architecturally interesting/difficult part of this specific problem, or (b) explicitly requested by the interviewer, and going substantially deeper than the high-level sketch.

```
Example deep-dive topics for a "design a URL shortener" prompt:
- How exactly are short codes generated? (random + collision check, vs a counter-based
  encoding scheme, vs a pre-generated pool of available codes — each has different
  collision-handling, distributed-coordination, and predictability trade-offs)
- How is the redirect lookup made fast at scale? (caching strategy, specifically — see
  15-architecture-patterns caching deep-dive for the actual mechanics to reference)
- How is the system protected against abuse (mass URL generation, malicious redirect
  targets)? (rate limiting, URL validation/blocklisting)
```

**Gotcha:** this is the step most candidates under-invest in relative to its actual interview weight.
- **Steps 1-4** — important but comparatively less differentiating, since most competent candidates execute them reasonably similarly.
- **Step 5** — where genuine depth and judgment are actually demonstrated.
- **Failure mode** — spending too much time on Steps 1-4 at the expense of Step 5 is one of the most common reasons an otherwise solid interview performance doesn't fully showcase a candidate's actual engineering depth.

> **Key insight:** deliberately budget time to ensure this step gets real attention, even if it means being more efficient/abbreviated in earlier steps.

---

## Step 6: Trade-offs & Bottlenecks

Every design makes trade-offs — explicitly naming them (rather than presenting the design as if it were the single obviously-correct answer) demonstrates the kind of mature engineering judgment interviews are specifically trying to assess.

```
Questions to proactively address:
- Where does this design break first as scale increases 10x? 100x? (identify the actual
  bottleneck component, not just assert "it scales")
- What did we explicitly trade away for the choices we made? (e.g. "we chose eventual
  consistency for the timeline feed to achieve lower write latency and better availability
  — the cost is that a user might not immediately see their own post reflected in
  followers' feeds for a few seconds")
- What would change if a stated requirement changed? (e.g. "if strong consistency were
  actually required here instead of eventual consistency, we'd need to reconsider the
  caching/fan-out strategy entirely, accepting higher write latency")
- Single points of failure: where are they, and what's the mitigation?
```

**Gotcha:** presenting a design without acknowledging ANY trade-offs or weaknesses — as if the proposed solution were simply, uncontroversially optimal — is itself a red flag in interview evaluation.
- Real systems always involve trade-offs.
- A candidate unable to identify their own design's weaknesses demonstrates either insufficient depth of understanding or an unwillingness to engage critically with their own work.
- Both are concerning signals independent of the design's actual technical merit.

---

## Common Building Blocks Reference

These recur across most system design problems — fluency with when/why to reach for each is more valuable than memorizing any single system's specific architecture.

| Building block | Primary purpose | Relevant library section |
|---|---|---|
| Load balancer | Distribute traffic across multiple backend instances | `02-networking` |
| Cache (Redis/Memcached) | Reduce latency and backing-store load for frequently-accessed data | `15-architecture-patterns` deep-dive |
| CDN | Serve static/cacheable content from edge locations close to users | `03-cloud-aws` (CloudFront) |
| Message queue / event stream | Decouple producers from consumers, enable async processing | `13-messaging-streaming` |
| Relational database | Strong consistency, complex queries/joins, transactional integrity | `12-databases-storage` |
| NoSQL database | Horizontal scale, flexible schema, specific access-pattern optimization | `12-databases-storage` |
| Sharding / consistent hashing | Horizontal scaling of data beyond a single node's capacity | `17-system-design` deep-dive |
| Rate limiter | Protect a service from excessive request volume | `15-architecture-patterns` |
| Circuit breaker | Prevent cascading failure from a struggling dependency | `15-architecture-patterns` |
| Search index (Elasticsearch) | Full-text/complex query capability beyond what a primary database efficiently supports | (not separately covered — specialized topic) |

**Gotcha:** reaching for a building block because it is familiar, not because a stated requirement needs it, is the same over-engineering failure as in Step 1.

---

## Common Interview Pitfalls

- **Jumping to a specific technology before establishing requirements**: "we'll use Kafka" stated before clarifying whether the problem even has an asynchronous-processing need in the first place.
- **Over-engineering for unstated scale**: designing a globally-distributed, multi-region, sharded architecture for a system whose actual estimated scale (Step 2) would comfortably run on a single well-provisioned database server.
- **Under-engineering by ignoring stated scale**: the inverse mistake — proposing a single-server design for a system explicitly stated to need to handle a scale that single server clearly cannot support.
- **Silence on data consistency**: proposing a distributed system with multiple data stores/caches without ever explicitly addressing how/whether they stay consistent, leaving a glaring, unaddressed correctness gap.
- **Ignoring the interviewer's signals**: an interviewer steering toward a specific component ("tell me more about how you'd handle the database sharding here") is a direct signal about where they want depth — continuing to talk about an unrelated part of the system instead of following that signal is a common, avoidable interview misstep.
- **Treating the first design as final**: the best interview performances often involve proposing an initial design, then explicitly revisiting and improving it once a bottleneck or trade-off is identified — this iterative refinement demonstrates real engineering thinking more convincingly than a single, unrevised "final" answer presented from the start.

**Gotcha:** most of these pitfalls are skipped steps of the framework, not knowledge gaps — rerun the six steps when the answer feels stuck.
