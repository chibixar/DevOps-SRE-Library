# Deep Dive: Case Study — Social Media News Feed

A fourth fully worked case study following the Tier 1 framework (`17-system-design/system-design.md`), covering a different hard problem than `case-studies.deep-dive.md`'s three examples (URL shortener, rate limiter, chat). The genuinely hard problem here is **feed generation** — specifically, the fan-out-on-write vs fan-out-on-read trade-off and what happens when that trade-off breaks at the extremes.

## Step 1: Clarify Requirements

**Functional**

- A user follows other users.
- A user's home feed shows posts from everyone they follow, ordered by some combination of recency and relevance.
- A user can post text/media that becomes visible to their followers.
- **Explicitly out of scope** — comments/likes aggregation, content moderation, ads insertion. Mentioned as extension points, not designed here.

**Non-functional**

- **Read-dominated** — feed reads vastly outnumber post writes; a reasonable assumption, since most users read far more than they post.
- **Read latency matters a lot** — a feed that takes seconds to load is a core product failure, not a minor degradation.
- **Eventual consistency is acceptable** — a new post appearing in a follower's feed a few seconds late is fine.
- **Strict consistency is not required** and would be actively harmful to the design: it would force synchronous fan-out on every single post.

---

## Step 2: Estimate Scale

```
Assume: 200 million daily active users (DAU)
Average user posts 0.5 times/day -> 100,000,000 posts/day
       -> 100,000,000 / 86,400 ≈ 1,150 posts/second average, ~3,500/second at 3x peak

Average user has 300 followers (median is much lower, but the distribution has a
long tail -- a small number of "celebrity" accounts have tens of millions of
followers, which is the crux of this case study, addressed in Step 5)

Average user checks their feed 10 times/day, each feed read fetching the latest
~20 posts -> 200,000,000 * 10 = 2,000,000,000 feed reads/day
           -> ≈ 23,000 reads/second average, ~70,000/second peak

Read:write ratio ≈ 23,000 : 1,150 ≈ 20:1 -- read-heavy, but notably less extreme
than the URL shortener case study's 100:1, because EVERY post write potentially
fans out to hundreds of followers' feeds, meaning the WRITE AMPLIFICATION on the
fan-out path is actually the dominant cost driver, not the raw post-write rate itself
```

**Why this estimate's shape matters more than its absolute numbers**

- The key architectural signal isn't "reads > writes" — that's true of almost every social system.
- It's that a single post write, under a naive fan-out design, turns into **hundreds or thousands of downstream writes** (one per follower).
- The *effective* write volume the system must absorb is `posts/second * average follower count`, not just `posts/second`.

> **Key insight:** 1,150 posts/second × 300 followers ≈ **345,000 feed-insertion operations/second** — this number, not the raw post rate, is what actually sizes the fan-out infrastructure.

---

## Step 3: High-Level Design

```
Write path: Client -> API server -> Post storage (durable write) -> Fan-out service
                                                                          |
                                                        [writes to each follower's
                                                         precomputed feed cache]

Read path:  Client -> API server -> Feed cache (read precomputed feed) -> return
                                          |
                                 [cache miss / cold feed -> fall back to
                                  on-the-fly merge from Post storage + Follow graph]
```

A **feed cache** sits between the read path and the raw post/follow data — precomputed, per-user, typically Redis or a similar low-latency store, holding a sorted list of recent post IDs for that user's feed. This is the central design decision that Step 5 digs into: **how that cache gets populated**.

---

## Step 4: Data Model

```
User:   { user_id, username, follower_count, ... }
Post:   { post_id, author_id, content, created_at, media_ref }
Follow: { follower_id, followee_id, created_at }
FeedCache: { user_id -> sorted list of {post_id, score} entries, bounded length (e.g. last 800) }
```

**Access pattern validation** — "get my home feed" costs radically different things depending on population strategy:

| Strategy | Cost of one feed read |
|---|---|
| Fan-out-on-write populated it | A read of exactly one `FeedCache` entry — fast O(1) lookup plus a bounded-length list read |
| Computed on read | A join across `Follow` (find everyone I follow) and `Post` (find their recent posts, merge-sorted by time) |

> **Key insight:** this single access pattern is the entire design tension of this case study.

---

## Step 5: Deep Dive — Fan-Out-on-Write vs Fan-Out-on-Read

### Fan-out-on-write (push model)

```
When User A posts:
1. Post is durably written once to Post storage.
2. Fan-out service looks up A's follower list.
3. For EACH follower, the new post_id is pushed into that follower's FeedCache entry.

Read path becomes trivial: read the recipient's own precomputed FeedCache -- O(1),
no joins, no runtime merging of multiple followees' posts.
```

**Why this is the default choice for most users**: it moves cost from the read path (executed constantly, by every user, many times a day) to the write path (executed once per post) — and since reads dominate by roughly 20:1 in our estimate, paying a write-time cost to make every subsequent read cheap is the right trade for the overwhelming majority of accounts.

**Gotcha — the celebrity problem**: fan-out cost scales with follower count, not with post frequency. A user with 300 followers costs ~300 feed-cache writes per post — trivial. A user with 50 million followers (a genuine celebrity/public-figure account) costs **50 million** feed-cache writes for a single post.

### Worked numeric example: the 50-million-follower post

```
Assume: a celebrity account with 50,000,000 followers posts once.
Each feed-cache write (insert one post_id into one follower's sorted feed structure)
takes, conservatively, ~1ms of fan-out-service-side work including the network
round trip to the cache shard holding that follower's entry.

Total fan-out work for this single post = 50,000,000 * 1ms = 50,000,000 ms
                                         = 50,000 seconds ≈ 13.9 hours of
                                           SEQUENTIAL work

Even heavily parallelized across, say, 500 fan-out worker processes running
concurrently: 50,000 seconds / 500 ≈ 100 seconds just to fully propagate ONE post
to every follower's feed cache, with the whole pool busy: 500,000 cache writes/s
on top of the ~345,000/s steady load. A few posts an hour still drain, but once
such posts arrive faster than one per 100 s the backlog grows without bound.
```

**Why this single number forces a design change, not just a tuning adjustment**

- No amount of adding more fan-out workers "fixes" this the way it would fix an ordinary scaling bottleneck.
- **The problem is structural** — work is proportional to follower count, and follower count for this class of account is simply enormous.
- **Parallelism reduces wall-clock time, not total system work.** That total work (50 million cache writes per post) directly translates into real infrastructure cost.
- **Collateral damage** — the cache-write throughput contention degrades the fan-out service for *every other user's* posts sharing that infrastructure, not just the celebrity's own followers.

### Fan-out-on-read (pull model)

```
When a user requests their feed:
1. Look up everyone they follow (Follow table, by follower_id).
2. Fetch each followee's most recent posts (Post table, by author_id, ordered by time).
3. Merge all these posts together (e.g. a k-way merge on timestamp), take the top N.

Write path becomes trivial: a post is just written once to Post storage, no fan-out at all.
```

**Why this is correct specifically for celebrity accounts**

- A post from a 50-million-follower account costs exactly the same **single write** (to Post storage) regardless of follower count.
- The cost that scaled catastrophically with follower count under fan-out-on-write — the fan-out itself — simply doesn't exist here.
- **The cost moves to the read path**: a follower of many celebrities pays a merge cost proportional to how many accounts they follow.
- **Critically, that's bounded by a much smaller number** — a typical user follows hundreds to low thousands of accounts, not tens of millions.

---

## Step 5 (continued) — The Hybrid Approach

```
Hybrid rule (used by essentially every production feed system at this scale):

- Accounts below a follower-count threshold (e.g. under 1 million followers):
  fan-out-on-write, as normal -- the cost is proportional to a manageable number.

- Accounts above that threshold (celebrity/high-follower-count accounts):
  SKIP fan-out-on-write entirely for this account's posts.

- At READ time, every user's feed is assembled as:
  (their precomputed FeedCache, built from fan-out-on-write of regular accounts
   they follow)
  MERGED WITH
  (a fan-out-on-read-style live lookup of recent posts from any celebrity
   accounts they follow -- a short list, since celebrity accounts are a small
   minority of any given user's total follows)
```

**Why this specific threshold-based hybrid is the right design, not a compromise that's merely "good enough"**: it applies each strategy exactly where its respective weakness doesn't matter.

| Strategy | Its weakness | Where the hybrid avoids it |
|---|---|---|
| Fan-out-on-write | Write cost proportional to follower count | Precisely for the accounts where follower count is enormous |
| Fan-out-on-read | Read cost proportional to follow count | For the vast majority of follows — most accounts a typical user follows are NOT celebrities and are served from the cheap precomputed cache |

- **Cost of the merge step** — combining precomputed cache entries with a small number of live celebrity lookups at read time adds some read-path complexity back.
- **Why it stays small** — only in proportion to how many celebrities a given user follows; bounded and small for virtually everyone, even users who follow an unusually large number of public figures.

**Gotcha — the threshold itself needs active management, not a one-time setting**: an account's follower count changes over time — a previously ordinary account can go viral and cross the fan-out threshold within hours.
- **Failure mode** — a design that only evaluates this threshold at account-creation time, or infrequently, will have fan-out silently degrading until the threshold check is re-evaluated:
  - either wastefully fanning out a now-enormous follower list,
  - or failing to pull in posts from an account that's crossed the threshold but is still being read via the stale assumption.
- **Production fix** — re-check follower count on a scheduled basis (or event-driven, on crossing round-number milestones) and migrate an account's fan-out strategy accordingly.
- **Migration step** — includes a one-time backfill/cleanup of that account's already-fanned-out entries when it crosses into celebrity tier.

## Step 5 (continued) — Ranking/Relevance Beyond Pure Recency

A feed ordered by pure recency (newest post first) is the simplest version of this problem, but production feeds almost universally rank by a relevance score, not strict chronological order.

```
Simplified relevance score (illustrative, not a specific company's actual formula):
score = w1 * recency_decay(post_age) + w2 * predicted_engagement_probability
      + w3 * affinity(viewer, author) - w4 * already_seen_penalty

Where predicted_engagement_probability typically comes from a separately-trained
ML model (see this consideration as an architectural boundary, not something this
case study designs in depth) consuming features like the post's early engagement
velocity, content type, and the viewer's historical engagement patterns with
similar content/authors.
```

**Why this changes the fan-out design, not just a post-processing step bolted onto the end**:
- **Trigger** — ranking depends on signals that change *after* a post is created: engagement velocity accumulating over the following hours, the viewer's own evolving affinity scores.
- **Consequence** — a purely precomputed, push-time-fixed feed cache (store the final ordered list once, serve it unchanged) becomes insufficient.
- **New shape** — the precomputed cache increasingly holds *candidates* (a pool of recent posts from followed/relevant accounts) rather than a final ordering, with a separate, comparatively lightweight ranking pass applied at read time over that candidate pool.

```
Post created -> fan-out-on-write -> FeedCache (candidate pool, expensive gathering done ahead of read time)
                                          |
Feed read  -------------------------------+--> ranking pass over bounded candidate set (cheap, fresh every read)
```

> **Key insight:** this candidate-generation-then-ranking split is the direct architectural answer to "how do fan-out-on-write and ML-driven ranking coexist" — fan-out-on-write still does the expensive part (gathering candidates cheaply ahead of read time), while ranking (a cheaper, smaller-scale computation over a bounded candidate set) happens fresh on every read.

## Step 6: Trade-offs & Bottlenecks

- **What we explicitly traded away**: real-time, globally consistent feed ordering.
  - A post can appear for one follower before another — fan-out is not atomic across all recipients simultaneously.
  - Under the hybrid model, a celebrity's post merged in at read time might appear with a slightly different relative position across different reads if ranking signals (engagement velocity) are still accumulating.
  - Acceptable given the stated eventual-consistency tolerance, but would need revisiting for any requirement demanding strict global ordering guarantees.
- **Bottleneck as follower counts grow further**: even with the hybrid threshold, a cluster of simultaneously-posting celebrity accounts (e.g. during a major live event many public figures comment on at once) creates a read-time merge spike.
  - Every active viewer's feed read now needs to pull live from multiple celebrity accounts' recent posts simultaneously.
  - That is why celebrity-tier posts are typically also cached briefly (a short-TTL cache of "this celebrity's most recent N posts," refreshed on write) rather than hitting Post storage directly on every single follower's read.
- **Single point of failure risk**: the fan-out service itself, for the non-celebrity path.
  - If it falls behind or fails, newly posted content from ordinary accounts stops propagating to followers' precomputed caches.
  - A reasonable fallback (not detailed fully here) is the same read-time merge fallback already built for celebrity accounts — degrading gracefully to fan-out-on-read for affected accounts during a fan-out service outage rather than failing reads entirely.
- **Scale-driven redesign trigger**: if DAU grew another 10x, the celebrity threshold itself would likely need lowering — an account with "only" 500,000 followers might become expensive enough at the new overall system scale to warrant pull-model treatment.
  - Explicitly flagging that the hybrid threshold is a scale-relative tuning parameter, not a fixed architectural constant, is itself a sign of the kind of judgment this case study is meant to exercise.

Cross-reference: the virtual-nodes/consistent-hashing technique for distributing the `FeedCache` itself across many cache shards is covered in `17-system-design/deep-dives/consistent-hashing-sharding.deep-dive.md`; this case study assumes that sharding mechanism as a given building block rather than re-deriving it.
