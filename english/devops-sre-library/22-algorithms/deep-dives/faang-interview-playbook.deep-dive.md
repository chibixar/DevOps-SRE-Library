# Deep Dive: FAANG Interview Playbook

The meta-skill file. Algorithmic knowledge is necessary and not sufficient — rounds are lost by candidates who knew the answer but ran the 45 minutes badly. This file is about running the 45 minutes.

> **Key insight:** interviewers do not score your final code against a reference solution. They fill in a rubric: problem-solving, coding, communication, testing. A working optimal solution delivered in silence scores worse than a near-optimal solution with clean reasoning narrated throughout.

---

## The 45-Minute Script

| Minutes | Phase | Goal | Failure mode if skipped |
|---|---|---|---|
| 0–2 | Rapport + problem statement | hear it fully, do not interrupt | solving the wrong problem |
| 2–6 | Clarify + examples | pin down every ambiguity, agree on I/O | 20 minutes wasted on a misread |
| 6–10 | Brute force + complexity | establish a baseline you could code | appearing to have no approach |
| 10–16 | Identify bottleneck → optimal approach | name the pattern and the data structure | jumping to code and getting stuck |
| 16–20 | Agree the approach out loud | get explicit buy-in before coding | coding an approach the interviewer knew was wrong |
| 20–35 | Code it | clean, compiling, narrated | rushed, untested, unexplained |
| 35–40 | Dry run on a small input | find your own bugs | interviewer finds them instead |
| 40–43 | Edge cases + final complexity | demonstrate thoroughness | "did you consider an empty input?" |
| 43–45 | Follow-ups + your questions | show range | flat ending |

### Phase-by-phase, with literal phrasings

**0–2 min — Listen.**

> "Let me make sure I've got it: given an array of integers and a target, return the indices of two numbers that sum to the target. Is that right?"

- Restate in **your own words**, not theirs. Parroting proves nothing; paraphrasing proves comprehension.
- Do not start thinking out loud yet. Finish hearing the problem.

**2–6 min — Clarify.**

> "Before I dive in, a few clarifying questions. How large can the input be? … Can the array contain duplicates? … Are negative values possible? … Is there guaranteed to be exactly one valid answer, or should I handle zero or multiple? … What should I return for an empty input?"

- Ask in a **burst**, not one at a time. It reads as a systematic checklist rather than fishing.
- **Write the answers down** in a comment at the top of the editor. It signals you will not forget them, and it anchors the discussion.

> "Let me write out an example and make sure my understanding matches yours. Input `[2, 7, 11, 15]`, target `9` → output `[0, 1]`. And a trickier one: `[3, 3]`, target `6` → `[0, 1]`, so I can use the same *value* twice but not the same *index*. Correct?"

- **Construct a non-trivial example yourself.** Using the interviewer's example only shows you can read. Constructing the duplicate-value edge case shows you are already probing.

**6–10 min — Brute force.**

> "The obvious approach is a nested loop over every pair — that's O(n²) time, O(1) space. It's correct, and I want it on the table as a baseline. Let me see if I can do better before writing it."

- **Always state the brute force**, even when it is beneath you. It proves the problem is fully understood and gives the interviewer a fallback to accept if you stall.
- **Never code the brute force** unless you are stuck at minute 25 or the interviewer asks. Stating it takes 20 seconds; coding it costs 10 minutes.

**10–16 min — Find the bottleneck.**

> "The bottleneck is the inner loop: for each element I'm doing an O(n) scan to find its complement. If I can make that lookup O(1), the whole thing drops to O(n). That points at a hash map."

- This sentence template is the core of the entire playbook:
  - **"The bottleneck is X."**
  - **"If I could do X in O(better), the total becomes O(better)."**
  - **"The structure that gives me that is Y."**
- **Think out loud, including the rejections.** "I considered sorting plus two pointers — that's O(n log n) and it loses the original indices, which the problem asks for. The hash map is better here." Rejected alternatives are scored.

**16–20 min — Confirm before coding.**

> "So my plan: one pass, and for each element check whether `target - x` is already in the map; if so return the pair, otherwise insert `x` with its index. O(n) time, O(n) space. Does that sound reasonable to start coding?"

- **Explicitly ask for buy-in.** If the interviewer has a concern, this is 10× cheaper than finding out at minute 35. A good interviewer will redirect you here; a silent one has accepted.

**20–35 min — Code.**

> "I'll start with the signature and the edge-case guard, then the main loop."

- **Narrate structure, not syntax.** "Now the main loop" is useful. "Now I type a semicolon" is noise.
- **Meaningful names.** `complement` not `t`. `seen` not `m`. Naming is a scored coding signal.
- **If you notice a bug mid-write, say so and fix it.** "Actually, I need to insert *after* the check, otherwise an element could pair with itself." That is a point scored, not lost.

**35–40 min — Dry run.** (Detailed below; this is the highest-leverage phase.)

**40–43 min — Edge cases and complexity.**

> "Let me enumerate the edge cases: empty array returns empty; a single element returns empty; duplicate values — covered by my `[3,3]` trace; negative numbers work because the hash map doesn't care about sign; integer overflow on `target - x` isn't possible given the stated range, but with 64-bit targets I'd widen the arithmetic."

> "Final complexity: O(n) time, one pass. O(n) space worst case when no pair exists and every element is inserted. n is the array length."

**43–45 min — Follow-ups and questions.**

> "A couple of directions this could go: if the array were sorted, I could use two pointers for O(1) space. If it didn't fit in memory, I'd shard by hash of the value. Happy to go into either."

> "Do you have time for a question? What does the team's on-call rotation look like?"

- **Ask one specific question.** Generic questions ("what's the culture like?") are forgettable. A specific technical or operational question is memorable.

**Interview signal:** the candidate who hits the 20-minute mark with an agreed optimal approach almost always passes. The candidate still exploring at minute 25 almost always runs out of time.

---

## The Clarifying-Questions Checklist

Run this mentally in the first three minutes. Ask the 4–6 that actually apply — asking all of them mechanically is worse than asking the relevant ones.

| Category | Question | Why it changes the answer |
|---|---|---|
| **Size** | "What's the maximum n?" | n ≤ 20 → bitmask. n ≤ 10³ → O(n²) fine. n ≤ 10⁵ → need O(n log n). n ≥ 10⁹ → need O(1)/O(log n) or streaming. |
| **Range** | "What's the value range? Do they fit in 32 bits?" | Decides `int` vs `long long`, counting-sort feasibility, overflow risk. |
| **Duplicates** | "Can the input contain duplicates?" | Changes set vs multiset, dedup logic, and whether `std::unique` applies. |
| **Sorted** | "Is the input sorted, or can I sort it?" | Sorted unlocks two pointers and binary search for free. "Can I sort" also asks whether O(n log n) is acceptable. |
| **Negatives** | "Can values be negative or zero?" | Breaks prefix-sum monotonicity, sliding window, and most greedy arguments. |
| **Mutation** | "Can I modify the input array in place?" | Enables O(1)-space tricks (index marking, cyclic sort, in-place partition). |
| **Space** | "Is there a space constraint, or is O(n) auxiliary fine?" | O(1) space is a completely different solution class. |
| **Passes** | "Is a single pass required, or can I make two?" | Two passes are usually fine; stream problems are not. |
| **Empty/invalid** | "What should I return for an empty input or when no answer exists?" | `-1`, empty vector, `std::nullopt`, throw — pick one explicitly. |
| **Multiple answers** | "If several valid answers exist, return any, or a specific one?" | "Any" removes tie-breaking work. "Lexicographically smallest" adds a sort. |
| **Guarantees** | "Is a solution guaranteed to exist?" | Removes an entire branch of error handling. |
| **Types** | "Integers only, or could these be floats/strings?" | Floats break exact equality, hashing, and XOR tricks. |
| **Streaming** | "Do I get the whole input at once, or does it arrive incrementally?" | Streaming forbids sorting and random access. |
| **Concurrency** | "Will this be called from multiple threads?" | Almost never in round one; a common follow-up. |

### Mapping constraints to techniques

| Max n | Acceptable complexity | Likely technique |
|---|---|---|
| ≤ 12 | O(n!) | permutation enumeration |
| ≤ 20 | O(2ⁿ · n) | bitmask DP, subset enumeration |
| ≤ 100 | O(n⁴) | 4 nested loops, Floyd–Warshall, interval DP |
| ≤ 500 | O(n³) | matrix DP, Floyd–Warshall |
| ≤ 5,000 | O(n²) | 2D DP, all-pairs scan |
| ≤ 10⁵ | O(n log n) | sort, heap, binary search, segment tree |
| ≤ 10⁶ | O(n) | hash map, two pointers, sliding window, prefix sums |
| ≥ 10⁹ | O(log n) or O(1) | binary search on the answer, math, bit tricks |

> **Key insight:** the constraint *is* the hint. Stating "n is 10⁵, so I'm targeting O(n log n) — that rules out the O(n²) DP and points me at sorting or a heap" turns the constraint into visible reasoning.

**Gotcha:** do not spend more than four minutes clarifying. Past that it reads as stalling. Six sharp questions, write down the answers, move on.

---

## Driving the Brute-Force → Optimal Conversation

The structure that works every time:

```
1. STATE the brute force and its complexity.          (20 seconds)
2. NAME the bottleneck — the specific operation
   that is too slow and how often it runs.            (30 seconds)
3. ASK "what structure makes that operation faster?"  (thinking out loud)
4. PROPOSE the optimisation with its new complexity.  (30 seconds)
5. CONFIRM before coding.                             (10 seconds)
```

### The bottleneck → structure lookup table

| Bottleneck in the brute force | Structure/technique that removes it | New cost |
|---|---|---|
| Linear scan to check membership | hash set / hash map | O(n) → O(1) |
| Linear scan to find a min/max | heap | O(n) → O(log n) |
| Linear scan over a **sorted** range | binary search | O(n) → O(log n) |
| Recomputing a sum over a range | prefix sums | O(n) → O(1) |
| Recomputing a range min/max (static) | sparse table | O(n) → O(1) |
| Recomputing a range aggregate (dynamic) | segment tree / BIT | O(n) → O(log n) |
| Recomputing the window extremum | monotonic deque | O(k) → O(1) amortised |
| Re-solving an identical subproblem | memoisation / DP | exponential → polynomial |
| Re-scanning for the next greater element | monotonic stack | O(n²) → O(n) |
| Repeated connectivity queries | DSU | O(n) → O(α(n)) |
| Repeated prefix-string lookups | trie | O(n·L) → O(L) |
| Nested loop over pairs with a sorted array | two pointers | O(n²) → O(n) |
| Searching an unbounded monotone answer space | binary search on the answer | O(range) → O(log range) |
| Tracking the k-th largest in a stream | heap of size k | O(n log n) → O(n log k) |
| Finding a cycle with O(n) space | Floyd's tortoise and hare | O(n) → O(1) space |
| Counting with a second traversal | single pass with a running accumulator | 2 passes → 1 |

### Literal phrasings that score

- > "The brute force is O(n²) because for each of n elements I scan n others. The repeated work is the inner scan — I'm asking the same membership question over and over."
- > "If I precompute all the answers to that question once, the inner loop becomes O(1) and the total is O(n). A hash map gives me exactly that."
- > "I could also sort and two-pointer it — O(n log n), O(1) extra space. If space were the binding constraint I'd prefer that. Given no space constraint was mentioned, I'll take the O(n) hash map. Which would you rather see?"

**Interview signal:** the last line is strong. Offering a genuine trade-off and deferring to the interviewer shows judgement and invites collaboration, which is itself a scored dimension.

**Gotcha:** do not announce an optimisation before you can name both the structure *and* the resulting complexity. "I think we can do better with some kind of caching" is a non-statement. "A hash map on value→index makes the lookup O(1), total O(n)" is a plan.

---

## Complexity Communication

### State both, unprompted, every time

- **Time and space, always.** Candidates who state only time get asked for space, which costs them the chance to volunteer it.
- **Define n and m explicitly.** "O(n·m) where n is the number of rows and m the number of columns" — never leave the interviewer inferring your variables.
- **Include the output in space when it is non-constant.** "O(n) auxiliary space, plus O(2ⁿ) for the output itself, which the problem requires."

### Worst, average, amortised — be precise

| Term | Meaning | Canonical example |
|---|---|---|
| **Worst case** | the maximum over all inputs of size n | quicksort O(n²) on adversarial pivots |
| **Average case** | expected over a distribution of inputs | quicksort O(n log n) with random pivots |
| **Amortised** | total over a sequence of m ops, divided by m — a **worst-case** guarantee per sequence, not a probabilistic one | `vector::push_back` is amortised O(1) |
| **Expected** | randomised over the algorithm's own coin flips, for any fixed input | hash map lookup O(1) expected |

- **Amortised ≠ average.** Amortised is a deterministic guarantee over a sequence; average is a statement about an input distribution. Confusing them is a precision miss experienced interviewers catch.
- **Hash maps are O(1) *expected*, O(n) worst case.** Saying "O(1) — though technically O(n) worst case under adversarial collisions, which doesn't apply here" is exactly the right level of hedging.
- **`std::unordered_map` on an adversarial key set** really does degrade; hash-flooding is a real attack class. A one-line mention is good, dwelling on it is not.

### Complexities worth having memorised cold

| Operation | Time |
|---|---|
| `std::sort` | O(n log n) worst case (introsort) |
| `std::unordered_map` insert/find | O(1) expected, O(n) worst |
| `std::map` / `std::set` insert/find | O(log n) worst |
| `std::priority_queue` push/pop | O(log n) |
| Building a heap from a range | **O(n)**, not O(n log n) |
| Binary search | O(log n) |
| BFS / DFS on a graph | O(V + E) |
| Dijkstra with a binary heap | O((V + E) log V) |
| Floyd–Warshall | O(V³) |
| Kruskal MST | O(E log E) |
| KMP preprocessing + search | O(m + n) |
| Trie insert/search | O(L) |
| Segment tree build / query / update | O(n) / O(log n) / O(log n) |
| DSU with both optimisations | O(α(n)) ≈ O(1) |
| Enumerating all subsets | O(n · 2ⁿ) |
| Enumerating all submasks of all masks | O(3ⁿ) |

### Recursion space is not free

> "The recursion depth is O(n) in the worst case — a skewed tree — so stack space is O(n), not O(log n). I'd note that for n = 10⁵ this risks a stack overflow and I'd convert it to an iterative traversal in production."

**Interview signal:** volunteering recursion stack depth as part of the space analysis is a frequently-missed detail and an easy differentiator.

---

## Dry-Running Your Own Code

This is the phase candidates skip, and it is the one that most reliably converts a near-miss into a pass.

### The discipline

1. **Pick a small, non-trivial input.** 3–5 elements. Not the example from the problem statement — one *you* choose that exercises the tricky branch.
2. **Write a state table in the editor** as a comment. Columns: iteration index, the variables that change, and the condition outcome.
3. **Execute mechanically.** Read what the code actually says, not what you intended. This is the entire point.
4. **Say the values out loud** as you go.

```cpp
// Dry run: nums = [2, 7, 11, 15], target = 9
//
// i | nums[i] | complement | seen (before)        | found?
// --+---------+------------+----------------------+--------
// 0 |    2    |     7      | {}                   | no -> insert {2:0}
// 1 |    7    |     2      | {2:0}                | YES -> return [0, 1]
//
// Second trace with duplicates: nums = [3, 3], target = 6
// 0 |    3    |     3      | {}                   | no -> insert {3:0}
// 1 |    3    |     3      | {3:0}                | YES -> return [0, 1]   correct,
//                                                 distinct indices
```

### What to trace specifically

- **The loop boundary.** First iteration and last iteration. Off-by-one lives there.
- **The branch you wrote last.** It has had the least thought.
- **The edge case you identified during clarification.** If you asked about duplicates, trace a duplicate.
- **Any index arithmetic.** `mid`, `i-1`, `n-k`, modular wraparound.

### When you find your own bug mid-trace

This is a **positive** event. Handle it well:

> "Hold on — at i = 1 my `seen` map already contains the current element, so an element could match itself. Let me check… no, I insert *after* the lookup, so that can't happen. Good, the order is correct."

> "Actually, I've found a real bug: if the array is empty, `nums[0]` is accessed before the loop guard. Let me add an early return for `n < 2`."

| Behaviour | How it is scored |
|---|---|
| Finds own bug, states it clearly, fixes it calmly | **Strongly positive** — this is what debugging in the job looks like |
| Finds own bug, panics, rewrites the whole function | Negative — poor composure, wastes 8 minutes |
| Silently edits the code with no explanation | Neutral at best — the interviewer cannot tell if you understood the bug |
| Interviewer finds the bug first | Negative — missed the chance to self-correct |
| Says "it works" without tracing | Negative — the most common cause of a "no hire" on an otherwise correct solution |

> **Key insight:** never say "I think this works." Say "let me verify this works" and then verify it. The claim is worthless; the verification is the signal.

**Gotcha:** do not trace a 10-element input. You will run out of time and make an arithmetic error that costs you credibility. Three to five elements, chosen to hit the interesting branch.

---

## Handling Being Stuck

Being stuck is expected. Being stuck *silently* is fatal. Climb this ladder, out loud, one rung at a time.

| Rung | Action | What to say |
|---|---|---|
| 1 | **Restate the problem** | "Let me re-read the problem — I want to be sure I'm optimising the right thing." |
| 2 | **Shrink the input** | "Let me try n = 2, then n = 3, and see if a pattern emerges." |
| 3 | **Solve it by hand** | "If I do this manually on `[3,1,4,1,5]`, what do I actually do? … I keep looking back for the last smaller element." |
| 4 | **Write the brute force** | "Let me get the O(n²) version on the board — having correct code to point at usually shows me what's redundant." |
| 5 | **Name the bottleneck** | "The repeated work is the backward scan. What makes 'last smaller element' fast?" |
| 6 | **Run the pattern list** | "Let me check this against the patterns I know: two pointers? sliding window? monotonic stack? — monotonic stack fits: I need the last smaller element." |
| 7 | **Relax a constraint** | "If the array were sorted, this is easy. What does sorting cost me here — do I lose the indices?" |
| 8 | **Ask for a hint, gracefully** | "I've been going back and forth between a heap and a monotonic stack. I'm leaning toward the stack because I need the *last* smaller element, not the global minimum. Am I on a productive track?" |

### How to ask for a hint without losing points

- **Show your work first.** "I've considered A and B, rejected A because X, and I'm stuck on how B handles Y."
- **Ask a specific question**, not "I'm stuck." "Is the intended solution closer to O(n log n) or O(n)?" is a good question. "Can you give me a hint?" is weak.
- **Ask at minute 20–25**, not minute 40. A hint at minute 22 leaves time to recover; at minute 40 it is a rescue.
- **Act on it immediately and visibly.** "That's helpful — if I process from the right instead of the left, the stack invariant holds. Let me rework it."

### Pattern checklist to run when blank

| Signal in the problem | Pattern to try |
|---|---|
| sorted array, find a pair/triple | two pointers |
| contiguous subarray/substring with a property | sliding window |
| "k-th largest/smallest" | heap of size k, or quickselect |
| "all combinations / all permutations / all subsets" | backtracking |
| "number of ways" / "minimum cost to" | dynamic programming |
| "can I reach" / "shortest in an unweighted graph" | BFS |
| "shortest with non-negative weights" | Dijkstra |
| "next/previous greater or smaller" | monotonic stack |
| "sliding window maximum" | monotonic deque |
| "minimum maximum" / "maximum minimum" / "smallest feasible x" | binary search on the answer |
| "detect a cycle" | Floyd's algorithm, DFS colouring, or DSU |
| intervals, overlapping, merging | sort by start or end, then sweep |
| prefix/suffix aggregate questions | prefix sums, or prefix+suffix arrays |
| "in-place, O(1) space, values in 1..n" | index marking or cyclic sort |
| "n ≤ 20" with subsets | bitmask DP |
| string matching / repeated substring | KMP, Z-function, rolling hash |
| tree, "lowest common ancestor", path queries | binary lifting, Euler tour |

**Interview signal:** verbalising the pattern checklist ("let me run through the patterns this could be") is itself scored — it demonstrates a systematic approach rather than waiting for inspiration.

---

## Behavioural and Communication Signals

Interviewers fill in a rubric. These are the dimensions and what each end looks like.

| Signal | What good looks like | What bad looks like |
|---|---|---|
| **Problem comprehension** | restates in own words; constructs own examples; probes ambiguity | starts coding from the first sentence |
| **Communication cadence** | continuous narration of *reasoning*, pausing to think is announced | long silences, or narrating syntax instead of logic |
| **Structured approach** | visible phases: clarify → brute force → optimise → code → test | random exploration, no plan |
| **Handling hints** | incorporates immediately, says what changed in their model | ignores the hint, or needs it repeated |
| **Code quality** | meaningful names, small functions, no magic numbers, consistent style | single-letter names, 60-line function, dead code left in |
| **Complexity fluency** | states time and space unprompted, correct and precise | "it's pretty fast", wrong bound stated confidently |
| **Testing instinct** | dry-runs unprompted, enumerates edge cases | "that should work" |
| **Bug response** | calm, isolates, explains the fix | panics, rewrites everything, blames the problem |
| **Receptiveness** | "good point, that breaks on X — here's the fix" | defensive, argues with a correct correction |
| **Trade-off reasoning** | compares two valid approaches on real axes | presents one option as obviously the only one |
| **Honesty** | "I don't remember the exact API, I'd look it up; semantically it does X" | bluffs an API or a complexity bound |
| **Time management** | optimal approach agreed by minute 20 | still exploring at minute 30 |
| **Pressure response** | steady pace, composed when corrected | speeds up, voice tightens, skips verification |
| **Collaboration** | treats the interviewer as a colleague, asks for input at decision points | treats it as an exam, never engages |

### The silence problem

- **Thinking silently for 60+ seconds reads as being stuck**, even when you are making progress. The interviewer cannot see your thoughts and must mark what they observe.
- **Announce the silence:** "Let me think about this for thirty seconds — I want to check whether the sliding window invariant survives negative numbers." Now the silence is a visible, deliberate action.
- **Narrate dead ends too.** "I tried framing this as a greedy, but I can construct a counterexample where taking the largest first blocks two better choices — so greedy is out, which points at DP."

### Honesty specifically

- **"I don't know" is a complete and acceptable answer** when followed by "here's how I'd find out" or "here's the closest thing I do know."
- **Bluffing a complexity bound is the single worst thing you can do.** Interviewers check, and one caught bluff contaminates everything else you said.
- **Admitting you have seen the problem before is correct.** "I've seen this one — do you want me to solve it anyway, or would you prefer a different problem?" Nearly every interviewer respects this, and some will keep the problem anyway.

**Gotcha:** "communication" is not "talking constantly." It is making your *reasoning* observable. Filler narration of syntax actively hurts — it is noise that buries the signal.

---

## System-Design-Adjacent Follow-Ups

Strong candidates finish early and get a scaling follow-up. These are scored, and they are where a "hire" becomes a "strong hire".

### "Now make it work for 10⁹ elements that don't fit in memory"

The expected shape of the answer:

- **Streaming / one-pass** — can the algorithm run with O(1) or O(k) state? Counters, running max, reservoir sampling, Misra–Gries for heavy hitters.
- **External sort** — read in chunks that fit in RAM, sort each, write out as runs, then k-way merge with a heap. O(n log n) I/O-bounded. This is the standard answer for "sort 10⁹ records".
- **Sharding / map-reduce** — partition by hash of the key so all records for a key land on one worker; reduce per shard; combine. Say explicitly which step is the map and which is the reduce.
- **Probabilistic structures, with their error bounds:**

| Structure | Answers | Error | Space |
|---|---|---|---|
| Bloom filter | "definitely absent / probably present" | false positives only | ~10 bits/element at 1% FPR |
| Count–Min Sketch | approximate frequency | overestimates only | O(1/ε · log(1/δ)) |
| HyperLogLog | approximate cardinality | ~0.8% standard error | ~12 KB for billions |
| Reservoir sampling | uniform sample of size k | exact uniformity | O(k) |

> "For exact top-k over 10⁹ items I'd shard by hash of the key, compute a local top-k per shard with a size-k heap, then merge the shard results. If approximate is acceptable, a Count–Min Sketch gives me frequencies in constant memory with a one-sided error bound."

See `../../17-system-design/system-design.md` for the full treatment and `../../12-databases-storage/` for external-sort and I/O mechanics.

### "Now make it thread-safe"

- **Start with the simplest correct thing:** one mutex around the mutating operations. State that it serialises and is the correctness baseline.
- **Then improve granularity:** shard the structure by key hash into N independently-locked segments; `std::shared_mutex` if reads dominate and critical sections are long.
- **Then mention lock-free** only if you can actually justify it: atomics with acquire/release for a simple counter or flag, and acknowledge the ABA problem for anything pointer-based.
- **Name the testing approach:** ThreadSanitizer plus stress testing, and note that races are argued correct rather than tested correct.

Full detail in `concurrency-interview-problems.deep-dive.md`.

### "Now make it distributed"

- **Partitioning** — consistent hashing so adding a node moves ~1/N of the keys instead of rehashing everything.
- **Replication and consistency** — quorum reads/writes, and what you give up per CAP. State explicitly which you are choosing and why.
- **Failure handling** — timeouts, retries with exponential backoff and jitter, idempotency keys so retries are safe.
- **Coordination** — if you need a distributed lock, name the lease/fencing-token requirement; a lock without a fencing token is not safe.

See `../../15-architecture-patterns/` and `../../17-system-design/system-design.md`.

### "What if the input is adversarial?"

- **Hash flooding** — `std::unordered_map` with attacker-controlled keys degrades to O(n) per operation. Use a randomly-seeded hash, or a `std::map` with its O(log n) worst case.
- **Quicksort pivots** — `std::sort` is introsort and falls back to heapsort, so it is O(n log n) worst case. A hand-rolled quicksort is not.
- **Recursion depth** — adversarial input can produce O(n) depth and blow the stack. Convert to iterative.

**Interview signal:** answering a scaling follow-up with a *named* technique and its *cost* ("consistent hashing, so adding a node remaps 1/N of keys") separates candidates who have operated systems from those who have only read about them.

---

## A Worked Mock Interview

**Problem given:** *Longest Substring Without Repeating Characters.* Given a string `s`, return the length of the longest substring with no repeated characters.

This transcript shows the complete ideal behaviour. Commentary in italics explains what each move earns.

---

**[00:30] Interviewer:** Given a string, return the length of the longest substring without repeating characters.

**Candidate:** Let me make sure I have it. I'm given a string, and I need the length — not the substring itself — of the longest *contiguous* run where every character is distinct. So for `"abcabcbb"` the answer is 3, from `"abc"`.

> *Restates in own words and immediately pins the two ambiguities that matter: contiguous vs subsequence, and length vs the substring. Constructs an example unprompted.*

**Interviewer:** That's right.

**[01:15] Candidate:** A few clarifying questions before I think about approach. What's the character set — ASCII, lowercase only, or full Unicode? What's the maximum length of the string? Can it be empty? And just to confirm — substring means contiguous, not a subsequence?

> *A burst of four questions, each one of which would change the solution. The character-set question in particular signals they are already thinking about the auxiliary space bound.*

**Interviewer:** Assume extended ASCII, so 256 possible characters. Length up to 10⁵. Yes, it can be empty. And yes, contiguous.

**[01:50] Candidate:** Good. Let me write those down.

```cpp
// charset: extended ASCII, 256 values
// n <= 1e5  -> O(n log n) or better; O(n^2) would be 1e10, too slow
// empty string -> return 0
// substring = contiguous
```

Two things follow immediately. n is 10⁵, so an O(n²) approach at 10¹⁰ operations is out — I'm targeting O(n). And the character set being bounded at 256 means any per-character auxiliary structure is O(1) space, not O(n).

> *Writing constraints into the editor is a strong organisational signal. Converting n = 10⁵ into "10¹⁰ operations, too slow" shows arithmetic, not just pattern-matching. Noticing that a bounded alphabet makes the space O(1) is a genuinely senior observation and will be worth a point later.*

**[02:40] Candidate:** Let me do one more example to check an edge case. `"bbbbb"` → answer 1, since every single character is itself a valid substring of distinct characters. And `"pwwkew"` → 3, from `"wke"` — note that `"pwke"` is a longer *subsequence* but isn't contiguous, so it doesn't count.

**Interviewer:** Both correct.

> *The `"pwwkew"` example is exactly the one that catches candidates who mentally solved the subsequence problem. Choosing it deliberately shows active probing.*

**[03:20] Candidate:** Let me start with the brute force to establish a baseline. I could enumerate every start index, extend to the right, and maintain a set of seen characters — stopping when I hit a repeat. That's O(n²) time with O(min(n, 256)) space. It's clearly correct, and I want it on the table, but at n = 10⁵ it's too slow, so let me look for the bottleneck before writing anything.

> *Brute force stated in 20 seconds, complexity given, and explicitly not coded. The phrase "let me look for the bottleneck" announces the next phase.*

**[04:00] Candidate:** The bottleneck is the restart. When the window starting at index `i` hits a repeat, I throw everything away and start over at `i+1` — but most of that work is still valid. Specifically, if `s[i..j]` has all distinct characters, then every substring inside it does too. So I shouldn't be rebuilding from scratch.

That's the signature of a **sliding window**: a left and a right pointer, where the right pointer only ever moves forward and the left pointer only ever moves forward. Each index is visited at most twice, so the whole thing is O(n).

> *This is the central move of the interview. The candidate names the redundant work precisely, explains why it is redundant, and derives the technique from the redundancy rather than pattern-matching to a memorised label. The "each index visited at most twice" phrase pre-justifies the O(n) claim.*

**[05:00] Candidate:** The question is how the left pointer moves. Two options:

- **Option A:** keep a set of characters currently in the window. When `s[right]` is already in the set, advance `left` one step at a time, removing characters, until the duplicate is gone. Still O(n) amortised since `left` only moves forward in total.
- **Option B:** keep a map from character to its *last seen index*. When `s[right]` was seen at index `p` and `p >= left`, jump `left` straight to `p + 1`. This is a single jump instead of a loop.

Both are O(n). Option B has a smaller constant and, I think, fewer places to get the bookkeeping wrong — there's no removal step. I'll go with B. Since the alphabet is 256, I'll use a flat `std::array<int, 256>` instead of a hash map; it's faster and the space is O(1).

**Interviewer:** Sounds good, go ahead.

> *Two genuine alternatives, compared on real axes, with a stated preference and a reason. Then the array-over-hash-map choice, justified by the constraint they established at minute 1:50. This is the trade-off-reasoning rubric row, fully earned. And they asked for buy-in before coding.*

**[06:10] Candidate:** One design decision first: I'll initialise the array to `-1` to mean "never seen", rather than 0, because index 0 is a legitimate position. Using 0 as the sentinel is a classic off-by-one here.

> *Pre-empting a bug before writing it. Interviewers notice this disproportionately.*

```cpp
#include <array>
#include <string>
#include <algorithm>

int lengthOfLongestSubstring(const std::string& s) {
    // lastSeen[c] = most recent index of character c, or -1 if never seen.
    std::array<int, 256> lastSeen;
    lastSeen.fill(-1);

    int best = 0;
    int left = 0;                     // window is [left, right], all distinct

    for (int right = 0; right < static_cast<int>(s.size()); ++right) {
        unsigned char c = static_cast<unsigned char>(s[right]);

        // Only jump forward. A stale occurrence before `left` is already excluded.
        if (lastSeen[c] >= left) {
            left = lastSeen[c] + 1;
        }

        lastSeen[c] = right;
        best = std::max(best, right - left + 1);
    }
    return best;
}
```

**[09:30] Candidate:** Let me walk through what I wrote, because two lines carry all the subtlety.

The `lastSeen[c] >= left` guard is the important one. Without it, a character that appeared *before* the current window would drag `left` backwards, and the window would stop being valid. The window must only ever grow or shift right, never left.

The `static_cast<unsigned char>` matters because `char` is signed on most platforms, so a byte above 127 would become a negative index into the array. That's an out-of-bounds read.

> *Explaining the two non-obvious lines without being asked. The signed-char point is a real C++ bug that most candidates ship — flagging it proactively is a strong coding-quality signal.*

**[10:40] Candidate:** Now let me dry-run it. I'll use `"abba"`, because that's the input that specifically breaks the version without the `>= left` guard.

```
// s = "abba"
//
// right | c | lastSeen[c] before | left before | jump? | left after | lastSeen[c] | window | best
// ------+---+--------------------+-------------+-------+------------+-------------+--------+-----
//   0   | a |        -1          |      0      |  no   |     0      |      0      | "a"    |  1
//   1   | b |        -1          |      0      |  no   |     0      |      1      | "ab"   |  2
//   2   | b |         1          |      0      |  YES  |     2      |      2      | "b"    |  2
//   3   | a |         0          |      2      |  no   |     2      |      3      | "ba"   |  2
//                                               ^^^^
//        0 >= 2 is false -> correctly does NOT jump left backwards to 1
```

At `right = 3` the character `'a'` was last seen at index 0, but `left` is already at 2. Without the guard, `left` would jump to 1 — moving *backwards* — and the answer would come out as 3 for `"abba"`, which is wrong. The guard holds.

> *This is the highest-value 90 seconds of the interview. The candidate chose an input specifically to stress the subtle line, traced it mechanically in a table, and demonstrated the invariant holds. They did not trace `"abcabcbb"`, which would have exercised nothing interesting.*

**[12:30] Candidate:** Edge cases:

- Empty string — the loop body never executes, `best` stays 0. Correct.
- Single character — one iteration, `best` becomes 1. Correct.
- All identical, `"bbbb"` — `left` tracks one behind `right` the whole way, `best` stays 1. Correct.
- All distinct, `"abcd"` — never jumps, `best` reaches 4. Correct.
- Non-ASCII bytes — handled by the `unsigned char` cast.

Complexity: **O(n) time**, where n is the string length — `right` advances exactly n times and `left` only moves forward, so the total pointer movement is bounded by 2n. **O(1) space** — the array is 256 entries regardless of input size. If the alphabet were unbounded Unicode, I'd switch to a hash map and the space would become O(min(n, alphabet size)).

> *Five edge cases enumerated and each resolved, not just listed. Complexity stated with n defined, with the justification for O(n), and with the conditional branch for how the space bound would change. Volunteering the Unicode variant without being asked shows range.*

**[14:00] Interviewer:** Nice. What if I asked you to return the substring itself rather than its length?

**Candidate:** I'd track the start index alongside the best length — when I update `best`, also record `bestStart = left`. Then return `s.substr(bestStart, best)` at the end. Same complexity, O(k) extra for the returned string where k is the answer length. I wouldn't store the substring during the loop, only the indices, to avoid O(n) copies on every improvement.

> *Correct, and the "indices not copies" detail answers the performance follow-up before it is asked.*

**[15:20] Interviewer:** And if the string were 10 terabytes, streamed, and didn't fit in memory?

**Candidate:** The good news is the algorithm is already a single forward pass with O(1) state — the 256-entry array and three integers. So it streams natively; I'd just read in buffered chunks and keep the window state across chunk boundaries.

The complication is the window itself — `left` may point into a chunk I've already discarded. But since I only need the *length*, I only need indices, never the characters, so I never have to look back.

If the caller wanted the actual substring, I'd have two options: buffer the last `best` characters, or record the byte offsets and do a second seek-and-read pass. For a 10 TB file I'd take the two-pass version.

Actually, there's a hard bound that settles it: the answer can never exceed 256, because you can't have more than 256 distinct extended-ASCII characters in a row. So the buffer is at most 256 bytes and either option is cheap.

> *The last sentence is the standout moment. The candidate derives a hard bound (the answer can never exceed 256) from a constraint established 14 minutes earlier, and uses it to resolve the buffering question. This is the kind of connection that gets written in the feedback as "strong hire".*

**Interviewer:** That's a good observation. We're about out of time — any questions for me?

**[17:00] Candidate:** Yes — how much of the team's work is greenfield versus evolving existing services, and what does the on-call rotation look like day to day?

> *Specific, answerable, and signals interest in the actual job rather than the brand.*

---

### Why this transcript scores well — the summary

| Move | Minute | Rubric dimension earned |
|---|---|---|
| Restated the problem, disambiguated substring vs subsequence | 0:30 | comprehension |
| Four targeted clarifying questions in one burst | 1:15 | structured approach |
| Converted n = 10⁵ into "10¹⁰ ops, too slow" | 1:50 | complexity fluency |
| Noticed bounded alphabet ⇒ O(1) space | 1:50 | depth; paid off at 15:20 |
| Chose `"pwwkew"` as the disambiguating example | 2:40 | active probing |
| Stated brute force, explicitly declined to code it | 3:20 | time management |
| Named the redundant work, derived the technique from it | 4:00 | **problem-solving — the core signal** |
| Compared two valid window-advance strategies | 5:00 | trade-off reasoning |
| Asked for buy-in before coding | 5:00 | collaboration |
| Pre-empted the sentinel off-by-one | 6:10 | coding quality |
| Flagged the signed-`char` out-of-bounds unprompted | 9:30 | language depth |
| Dry-ran `"abba"` — the input that stresses the subtle line | 10:40 | **testing instinct — the second core signal** |
| Enumerated and resolved five edge cases | 12:30 | thoroughness |
| Stated time and space with n defined and a variant | 12:30 | complexity communication |
| Answered the scaling follow-up with a derived bound | 15:20 | range, seniority |
| Asked a specific closing question | 17:00 | engagement |

> **Key insight:** the candidate never did anything clever. The algorithm is a standard sliding window. Everything that earned the strong-hire signal came from *process*: clarifying, deriving instead of recalling, comparing options, choosing the adversarial trace input, and connecting a minute-1 constraint to a minute-15 follow-up.

---

## Post-Interview Self-Evaluation

Do this within an hour, while the detail is fresh. Keep a running file.

### The debrief template

| Question | Record |
|---|---|
| What was the problem, in one line? | — |
| Did I reach the optimal approach? At what minute? | — |
| Did I get there alone, or with a hint? Which hint? | — |
| Was my code compiling-correct, or did it have bugs? | — |
| Did **I** find the bugs, or did the interviewer? | — |
| Did I state time and space unprompted? | — |
| Did I dry-run before being asked? | — |
| What was the longest silence? | — |
| What question did I fail to ask during clarification? | — |
| What would I do differently with the same problem? | — |

### Diagnosing the failure mode

| Symptom | Root cause | Fix |
|---|---|---|
| Solved it, but at minute 42 | too long clarifying, or over-explored approaches | hard-cap clarification at 4 min; commit to an approach by minute 16 |
| Knew the pattern, botched the code | insufficient repetition of the implementation | drill the template until it is muscle memory, not derivation |
| Code was right, interviewer found the bug | skipped the dry run | make the dry run non-negotiable, always, at minute 35 |
| Got a hint and still struggled | the hint was not integrated into the model | after any hint, restate the whole approach from the top |
| Correct but got "no hire" | silence; the reasoning was never observable | narrate reasoning, not syntax; announce deliberate thinking pauses |
| Froze completely | no escalation ladder | memorise the 8-rung ladder; rung 1 is always "restate the problem" |
| Complexity was wrong | guessed instead of counting | count loops and recursion branches explicitly before stating a bound |

### Calibration over time

- **Track the minute you reached the optimal approach**, across every practice problem. That single number predicts outcomes better than solve rate.
- **Keep a counterexample notebook.** Every time a greedy or a window idea was wrong, write the input that broke it. Reread before interviews.
- **Review the patterns you *failed to try*,** not just the one that worked. The gap is in the checklist, not the knowledge.
- **Practise out loud, always.** Solving silently trains a skill you will not be scored on. Narration under time pressure is a separate, trainable skill.

**Gotcha:** do not over-index on a single rejection. Interview outcomes have high variance — problem fit, interviewer calibration, and the day all matter. Three data points showing the same failure mode is a signal; one is noise.

---

## Cross-references

- **Technique depth behind the pattern checklist** — `dynamic-programming-mastery.deep-dive.md`, `graph-algorithms-mastery.deep-dive.md`, `binary-search-patterns.deep-dive.md`, `tree-algorithms-and-lca.deep-dive.md`, `string-algorithms-kmp-hashing.deep-dive.md`
- **Structures to name when removing a bottleneck** — `advanced-data-structures.deep-dive.md`
- **Proving a greedy before committing to it** — `greedy-proofs-and-exchange-arguments.deep-dive.md`
- **The "now make it thread-safe" follow-up** — `concurrency-interview-problems.deep-dive.md`
- **The "now make it distributed / 10⁹ elements" follow-up** — `../../17-system-design/system-design.md` and `../../17-system-design/deep-dives/case-studies.deep-dive.md`
- **Operational and on-call framing for behavioural rounds** — `../../16-sre-practices/` and `../../10-incident-management/`
