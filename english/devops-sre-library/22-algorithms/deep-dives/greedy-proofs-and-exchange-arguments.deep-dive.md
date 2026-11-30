# Deep Dive: Greedy Proofs and Exchange Arguments

Writing a greedy algorithm is trivial. Knowing it is *correct* is the entire skill. This file is about rigour: the two standard proof techniques, the structural property that makes greedy work, and — most valuable for interviews — the concrete counterexamples that show when it does not.

> **Key insight:** interviewers do not penalise you for proposing a greedy solution. They penalise you for proposing one **without acknowledging it needs justification**. The sentence "this is greedy, so let me argue why the local choice is safe" converts a risky answer into a strong one.

---

## Why Greedy Needs Proof at All

- **Greedy commits irrevocably** — it makes one locally-optimal choice per step and never reconsiders. DP keeps all options alive; backtracking undoes. Greedy has no safety net.
- **Correctness is therefore a theorem, not a test** — passing 20 test cases proves nothing about a greedy algorithm. The failure mode is usually a carefully structured adversarial input, not a random one.
- **Two properties must both hold:**
  1. **Greedy-choice property** — some optimal solution contains the choice greedy makes first.
  2. **Optimal substructure** — after making that choice, the remaining subproblem is of the same type, and solving it optimally yields a global optimum.

| Paradigm | Explores | Reconsiders | Needs correctness proof | Typical cost |
|---|---|---|---|---|
| Brute force | all | n/a | no | exponential |
| Backtracking | all, pruned | yes (undo) | no | exponential, pruned |
| Dynamic programming | all states, memoised | implicitly | only the recurrence | polynomial |
| **Greedy** | one path | **never** | **yes, always** | usually O(n log n) |

**Interview signal:** naming both properties by name (greedy-choice + optimal substructure) before writing the algorithm is a clear senior marker.

---

## Technique 1 — The Exchange Argument

**The shape of the proof:**

1. Let `G` be the greedy solution and `O` an arbitrary optimal solution.
2. Find the **first position** where they differ.
3. Show you can **swap** (exchange) the element `O` chose for the element `G` chose, without making `O` worse.
4. Conclude: `O'` is still optimal and agrees with `G` one step further.
5. Repeat. By induction, `G` itself is optimal.

```
   G: [ g1  g2  g3  g4  g5 ]
   O: [ g1  g2  o3  o4  o5 ]        first difference at index 3
                 |
          exchange o3 -> g3, repair the rest
                 v
   O':[ g1  g2  g3  o4' o5']        still optimal, matches G one step longer
```

### Fully worked: Interval Scheduling (earliest finish time)

**Problem:** given n intervals `[s_i, f_i)`, select the maximum number of mutually non-overlapping intervals.

**Greedy:** sort by **finish time ascending**; repeatedly take the first interval that starts at or after the last taken finish.

```cpp
#include <algorithm>
#include <limits>
#include <utility>
#include <vector>

int maxNonOverlapping(std::vector<std::pair<int, int>> iv) {   // {start, finish}
    std::sort(iv.begin(), iv.end(),
              [](const auto& a, const auto& b) { return a.second < b.second; });
    int count = 0;
    int lastFinish = std::numeric_limits<int>::min();
    for (const auto& [s, f] : iv) {
        if (s >= lastFinish) { ++count; lastFinish = f; }
    }
    return count;
}
```

**Proof by exchange, in full:**

- Let greedy pick `g1, g2, …, gk` in order of selection. Let `O = o1, o2, …, om` be an optimal solution, sorted by finish time, with `m ≥ k` (assume for contradiction `m > k`).
- **Claim:** for every `j ≤ k`, `finish(g_j) ≤ finish(o_j)`.
- **Base case (j=1):** greedy picks the globally earliest-finishing interval, so `finish(g1) ≤ finish(o1)` by definition.
- **Inductive step:** assume `finish(g_{j-1}) ≤ finish(o_{j-1})`. Since `O` is feasible, `start(o_j) ≥ finish(o_{j-1}) ≥ finish(g_{j-1})`. So `o_j` was **available** to greedy at step `j`. Greedy chose the earliest-finishing available interval, hence `finish(g_j) ≤ finish(o_j)`. ∎
- **Conclusion:** suppose `m > k`. Then `o_{k+1}` exists and `start(o_{k+1}) ≥ finish(o_k) ≥ finish(g_k)`. So `o_{k+1}` was still available after greedy's k-th pick, and greedy would have taken it. Contradiction with greedy terminating at k. Therefore `m = k` and greedy is optimal. ∎

**Why "earliest finish" and not the alternatives** — the counterexamples are small and worth memorising:

| Greedy rule | Counterexample | Result |
|---|---|---|
| Earliest **start** time | `[0,10), [1,2), [3,4)` | Picks 1, optimum is 2 |
| **Shortest** duration | `[0,5), [4,6), [5,10)` | Picks `[4,6)` only → 1, optimum is 2 |
| Fewest **conflicts** | known 11-interval construction | Picks 3, optimum is 4 |
| **Earliest finish** | — | Provably optimal |

> **Key insight:** earliest-finish-time wins because finishing early is exactly the resource that matters — it leaves the maximum remaining time for everything else. The greedy criterion should always be "what maximises my remaining freedom", not "what looks locally biggest".

**Gotcha:** `s >= lastFinish` versus `s > lastFinish` depends on whether intervals are half-open `[s,f)` or closed `[s,f]`. Ask. Touching endpoints is the most common hidden requirement in interval problems.

---

## Technique 2 — Greedy Stays Ahead

**The shape of the proof:**

1. Define a **measure** of partial progress (e.g. "how far right we have reached after j steps", "total value packed after j items").
2. Prove by induction on `j` that greedy's measure after j steps is **at least as good** as any other solution's measure after j steps.
3. Conclude greedy reaches the goal in no more steps / achieves no less value.

The difference from the exchange argument: you never modify `O`, you just race against it and show you never fall behind.

### Fully worked: Jump Game II (minimum jumps to the end)

**Problem:** `a[i]` is the maximum jump length from index i. Minimum jumps from 0 to n-1.

**Greedy:** BFS by levels, done in O(n) with two pointers.

```cpp
#include <algorithm>
#include <vector>

int minJumps(const std::vector<int>& a) {
    int n = static_cast<int>(a.size());
    int jumps = 0, currentEnd = 0, farthest = 0;
    for (int i = 0; i < n - 1; ++i) {
        farthest = std::max(farthest, i + a[i]);
        if (i == currentEnd) {           // exhausted the current level
            ++jumps;
            currentEnd = farthest;
            if (currentEnd >= n - 1) break;
        }
    }
    return jumps;
}
```

**Proof that greedy stays ahead:**

- Define `R(j)` = the furthest index reachable using exactly `j` jumps. Define `G(j)` = `currentEnd` after greedy's j-th increment.
- **Claim:** `G(j) = R(j)` for all j — greedy's frontier *is* the true maximum reachable frontier.
- **Base:** `G(0) = 0 = R(0)`. Trivially true.
- **Induction:** assume `G(j-1) = R(j-1)`. Any solution using j jumps must have its (j-1)-th landing at some index `p ≤ R(j-1)`, then jump to at most `p + a[p]`. So `R(j) = max over p ≤ R(j-1) of (p + a[p])`. Greedy computes exactly that maximum: its loop scans every `i` from the previous frontier up to `G(j-1)` and takes `max(i + a[i])`. Hence `G(j) = R(j)`. ∎
- **Conclusion:** greedy's frontier equals the theoretical maximum frontier at every jump count, so the first `j` with `G(j) ≥ n-1` is the minimum possible. ∎

**Complexity:** O(n) time, O(1) space. The naive DP is O(n²); the BFS-on-implicit-graph view is O(n) and conceptually identical to this greedy.

**Interview signal:** calling this "BFS level-by-level, where each level is a jump count" reframes a greedy into a shortest-path argument that is instantly convincing. See `graph-algorithms-mastery.deep-dive.md`.

---

## Matroid Intuition — Why Some Problems Are Provably Greedy

A **matroid** is the exact algebraic structure for which "sort by weight, take greedily if feasible" is guaranteed optimal. Knowing the definition lets you *recognise* greedy-safe problems instead of guessing.

### Definition

A matroid is a pair `(E, I)` where `E` is a finite ground set and `I` is a family of subsets of `E` (the **independent sets**) satisfying:

| Axiom | Statement | Plain meaning |
|---|---|---|
| **Non-emptiness** | `∅ ∈ I` | The empty selection is always legal. |
| **Hereditary** | If `A ∈ I` and `B ⊆ A`, then `B ∈ I` | Any subset of a legal selection is legal — you can always drop items. |
| **Exchange** | If `A, B ∈ I` and `\|A\| < \|B\|`, then ∃ `x ∈ B \ A` with `A ∪ {x} ∈ I` | A smaller legal set can always be grown using some element from any larger legal set. |

**The theorem (Rado–Edmonds):** for any weight function `w: E → ℝ≥0`, the greedy algorithm — sort `E` by weight descending, add each element if the result stays independent — produces a maximum-weight independent set **if and only if** `(E, I)` is a matroid.

The "only if" half is the powerful direction: if greedy works for *all* weight functions, the structure *must* be a matroid. Greedy failure is therefore always a matroid-axiom failure.

### The exchange axiom is the whole story

```
A = {a, b}        (legal, size 2)
B = {c, d, e}     (legal, size 3)

Exchange axiom guarantees: at least one of c, d, e can be added to A
                           while keeping it legal.

If that fails -> not a matroid -> greedy has a counterexample somewhere.
```

### Worked examples

| Structure | Ground set E | Independent sets I | Matroid? | Greedy result |
|---|---|---|---|---|
| **Graphic matroid** | graph edges | acyclic edge sets (forests) | ✓ | Kruskal's MST is optimal |
| **Uniform matroid** | any set | all subsets of size ≤ k | ✓ | "take the k largest" is optimal |
| **Partition matroid** | items in groups | ≤ cᵢ items from group i | ✓ | greedy per-group cap is optimal |
| **Scheduling matroid** | jobs with deadlines | sets schedulable without lateness | ✓ | job-sequencing-with-deadlines greedy is optimal |
| **Linear matroid** | vectors | linearly independent sets | ✓ | greedy basis selection is optimal |
| **0/1 knapsack** | items | sets with total weight ≤ W | ✗ | greedy fails |
| **Vertex cover** | vertices | — | ✗ | greedy fails (NP-hard) |

### Why 0/1 knapsack is not a matroid — the exact axiom violation

```
Capacity W = 10.   Items with weights: a=6, b=5, c=5

A = {a}        weight 6   -> independent
B = {b, c}     weight 10  -> independent, and |B| = 2 > |A| = 1

Exchange axiom demands: a ∪ {b} or a ∪ {c} must be independent.
   {a,b} weighs 11 > 10  -> NOT independent
   {a,c} weighs 11 > 10  -> NOT independent

EXCHANGE AXIOM FAILS. Therefore not a matroid.
Therefore no weight-sorting greedy can be correct for all weight functions.
```

> **Key insight:** the hereditary axiom almost always holds (dropping items is usually legal). The exchange axiom is where real problems break. When sanity-checking a greedy hypothesis, construct a small legal set A and a larger legal set B and ask: *can I always grow A using something from B?* If not, start hunting for a counterexample.

**Gotcha:** matroids are sufficient but not necessary for *some particular* weight function. Fractional knapsack is not a matroid either (it is a different structure — an LP with a totally-unimodular-ish relaxation), yet its greedy is optimal. Matroid theory tells you greedy works for *every* weight function; absence of matroid structure means a counterexample exists, not that your specific instance fails.

---

## Catalogue of Correct Greedy Algorithms

### Fractional Knapsack

**Greedy:** sort by value density `v/w` descending; take whole items until the capacity runs out, then take a fraction of the next.

```cpp
#include <algorithm>
#include <vector>

double fractionalKnapsack(std::vector<std::pair<double, double>> items, double cap) {
    // items: {value, weight}
    std::sort(items.begin(), items.end(), [](const auto& a, const auto& b) {
        return a.first * b.second > b.first * a.second;   // v1/w1 > v2/w2, no division
    });
    double total = 0.0;
    for (const auto& [v, w] : items) {
        if (cap <= 0.0) break;
        double take = std::min(w, cap);
        total += v * (take / w);
        cap -= take;
    }
    return total;
}
```

**Proof sketch (exchange):** suppose an optimal solution takes a fraction of a lower-density item `j` while leaving capacity-worth of a higher-density item `i` untaken. Swap an ε of weight from `j` to `i`. Value changes by `ε·(v_i/w_i − v_j/w_j) > 0`, contradicting optimality. Hence optimal takes items in density order. ∎

- **The cross-multiplication comparator avoids floating-point division** — a genuine precision and speed improvement, and a nice detail to mention.
- **Why this works but 0/1 does not** — fractionality restores the exchange property: you can always move an infinitesimal amount, so there is never an "it doesn't fit" dead end.

### Huffman Coding

**Greedy:** repeatedly merge the two lowest-frequency nodes.

```cpp
#include <queue>
#include <vector>
#include <functional>

// Returns the total weighted path length (= bits in the encoded stream).
long long huffmanCost(const std::vector<long long>& freq) {
    std::priority_queue<long long, std::vector<long long>, std::greater<long long>> pq(
        freq.begin(), freq.end());
    long long cost = 0;
    while (pq.size() > 1) {
        long long a = pq.top(); pq.pop();
        long long b = pq.top(); pq.pop();
        cost += a + b;            // each merge adds 1 bit to every symbol beneath
        pq.push(a + b);
    }
    return cost;
}
```

**Proof sketch (exchange):**

1. Let `x, y` be the two lowest-frequency symbols.
2. In any optimal prefix tree, the two **deepest** leaves are siblings (otherwise promote the lone deep leaf and strictly improve).
3. Swap those two deepest leaves with `x` and `y`. The cost change is `(f_deep − f_x)·(d_x − d_deep) ≤ 0` because `f_x ≤ f_deep` and `d_x ≤ d_deep`.
4. So cost does not increase — there exists an optimal tree where `x, y` are deepest siblings. That is exactly greedy's first merge.
5. Recurse on the reduced alphabet with `x+y` as one symbol. ∎

- **Complexity** — O(n log n) with a heap; O(n) if frequencies are pre-sorted (use two queues instead of a heap).
- **Each merge adds `a+b` to the cost** because merging deepens every symbol in both subtrees by exactly one bit. That one-line observation is the whole algorithm.

### Minimum Platforms (interval point-coverage)

**Greedy:** sort arrivals and departures separately, sweep with two pointers, track concurrent occupancy.

```cpp
#include <algorithm>
#include <vector>

int minPlatforms(std::vector<int> arr, std::vector<int> dep) {
    std::sort(arr.begin(), arr.end());
    std::sort(dep.begin(), dep.end());
    int n = static_cast<int>(arr.size());
    int i = 0, j = 0, cur = 0, best = 0;
    while (i < n) {
        if (arr[i] <= dep[j]) { ++cur; ++i; best = std::max(best, cur); }
        else                  { --cur; ++j; }
    }
    return best;
}
```

**Proof sketch:** the answer is exactly the maximum number of intervals overlapping at any instant. **Lower bound:** at the instant of maximum overlap `k`, all k trains are simultaneously present and each needs its own platform. **Upper bound:** the sweep never exceeds `k` concurrent, and a free platform always exists below `k`. Lower = upper, so greedy is exact. ∎

- **Decoupling arrivals from departures is the trick.** You never need to know *which* train departs, only that one did. Sorting them independently is valid precisely because of that.
- **`<=` versus `<`** — if a train arriving exactly when another departs can reuse the platform, use `<`. Clarify this; it changes the answer by 1 on boundary tests.

### Gas Station (circular tour)

```cpp
#include <vector>

int canCompleteCircuit(const std::vector<int>& gas, const std::vector<int>& cost) {
    int total = 0, tank = 0, start = 0;
    for (int i = 0; i < static_cast<int>(gas.size()); ++i) {
        int d = gas[i] - cost[i];
        total += d;
        tank  += d;
        if (tank < 0) { start = i + 1; tank = 0; }   // restart after the failure point
    }
    return total >= 0 ? start : -1;
}
```

**Proof sketch (two parts):**

1. **Feasibility:** a tour exists iff `Σ(gas − cost) ≥ 0`. Necessity is obvious (you cannot create fuel). Sufficiency follows from part 2 producing a valid start.
2. **The restart is safe:** if starting at `s` the tank first goes negative at index `i`, then **no** index in `[s, i]` can be a valid start. For any `p ∈ (s, i]`, the prefix sum from `s` to `p−1` was non-negative (that is why we got past `p−1`), so starting at `p` gives a *smaller or equal* running tank at `i` than starting at `s` did — and starting at `s` already failed. Hence skip the whole block and restart at `i+1`. ∎

- **This single-pass O(n) argument is the entire interview.** The O(n²) try-every-start brute force is the baseline; the "skip the whole failed block" insight is the hire signal.
- **The `total >= 0` check must be global**, not local. Returning `start` without it fails on inputs where no solution exists.

### Jump Game I (reachability)

```cpp
#include <algorithm>
#include <vector>

bool canJump(const std::vector<int>& a) {
    int farthest = 0;
    for (int i = 0; i < static_cast<int>(a.size()); ++i) {
        if (i > farthest) return false;                  // unreachable gap
        farthest = std::max(farthest, i + a[i]);
    }
    return true;
}
```

**Proof sketch (stays ahead):** `farthest` after processing prefix `[0..i]` is exactly the maximum index reachable from 0 using only positions in `[0..i]`. Reachability is monotone — if index `i` is reachable, so is every index below it. Therefore a single forward scan maintaining the maximum frontier is complete. ∎

---

## Greedy Failures — With Counterexamples

This section is the highest-value part of the file. The ability to *break* your own greedy in 20 seconds is what distinguishes a careful candidate.

### Failure 1 — 0/1 Knapsack

**The tempting greedy:** sort by value density `v/w`, take whole items while they fit.

```
Capacity W = 10

  item   value   weight   density
   A       60      6        10.0     <- highest density
   B       50      5        10.0
   C       50      5        10.0

Greedy by density: take A (w=6, v=60). Remaining capacity 4.
                   B doesn't fit (5 > 4). C doesn't fit.
Greedy total = 60

Optimal: B + C = weight 10, value 100.

Greedy loses by 40%.
```

- **Missing structural property:** the exchange axiom (shown earlier). Indivisibility means a "better" item can block two items that together are worth more.
- **Correct approach:** DP over capacity, O(n·W). See `dynamic-programming-mastery.deep-dive.md`.
- **The tell:** the word "items cannot be split". Any time divisibility is removed, re-examine greedy immediately.

### Failure 2 — Coin Change with Arbitrary Denominations

**The tempting greedy:** always take the largest coin that fits.

```
Coins = {1, 3, 4}   Target = 6

Greedy: 4  -> remaining 2
        1  -> remaining 1
        1  -> remaining 0
        = 3 coins

Optimal: 3 + 3 = 2 coins.
```

- **Missing structural property:** the denomination system is not **canonical**. Greedy is correct for canonical systems (USD/EUR coins, `{1,5,10,25}`), and verifying canonicity is itself a non-trivial algorithm (Pearson's test, O(n³)).
- **Why `{1,5,10,25}` works** — each coin is at least double the previous in a way that makes the greedy remainder provably minimal. This is a property of *those specific numbers*, not of greedy.
- **Correct approach:** unbounded knapsack DP, O(target · #coins).
- **The tell:** "arbitrary denominations", or any denomination set that is not a familiar currency. Construct a test immediately.

### Failure 3 — Longest Path in a Graph

**The tempting greedy:** from the current node, always walk to the neighbour with the heaviest edge.

```
   X                                  X is a dead end (degree 1)
   |
  100
   |
   A --1-- B --90-- C --90-- D

Greedy from A: heaviest incident edge is A-X (100). Move to X.
               X has no unvisited neighbours. Path A-X, total = 100. Stuck.

Optimal:       A-B-C-D = 1 + 90 + 90 = 181.

Greedy loses 45% because the fat edge led into a cul-de-sac.
```

- **Missing structural property:** no optimal substructure. The longest path to a node does **not** decompose into longest paths to its predecessors, because the "no repeated vertex" constraint is global, not local.
- **Hardness:** longest simple path is NP-hard in general graphs (it contains Hamiltonian path as the special case where all edges have weight 1 and you ask for length n−1). No polynomial greedy or DP exists unless P = NP.
- **The exception that proves the rule:** in a **DAG**, longest path *is* solvable in O(V+E) by topological-order DP — because acyclicity restores optimal substructure. See `graph-algorithms-mastery.deep-dive.md`.

### Failure 4 — Activity Selection by Value (weighted interval scheduling)

```
Intervals with values:
   [0, 10)  value 100
   [0, 3)   value 40
   [4, 7)   value 40
   [8, 10)  value 40

Greedy by earliest finish: picks [0,3), [4,7), [8,10) -> value 120. 
Greedy by highest value:   picks [0,10) -> value 100, blocks everything.

Here earliest-finish wins, but flip the numbers:
   [0, 10)  value 1000
   [0, 3)   value 40
   [4, 7)   value 40
   [8, 10)  value 40

Earliest-finish greedy: 120.   Optimal: 1000. Greedy loses 8x.
```

- **Missing structural property:** the greedy-choice property. Maximising *count* and maximising *value* are different objectives, and the earliest-finish exchange argument only establishes the count version.
- **Correct approach:** sort by finish time, binary-search the last compatible interval, DP: `dp[i] = max(dp[i-1], value[i] + dp[p(i)])`. O(n log n). This is the single most common "greedy looks right but is wrong" interview trap.

### Failure 5 — Minimum Vertex Cover by Highest Degree

```
A subdivided-star construction (k >= 3):

Centre u is joined to r1..rk.
Each ri is also joined to its own leaf li.

Greedy picks u first (highest degree k), then still needs one vertex
for each edge (ri, li): total k + 1. Optimal is {r1..rk}: k.
With a layered construction (the classic log-factor example),
greedy's cover grows as OPT * H(n) ≈ OPT * ln(n).
```

- **Missing structural property:** vertex cover is NP-hard; greedy by degree has a provable Θ(log n) approximation ratio and no better.
- **The correct interview answer:** 2-approximation by picking **both** endpoints of an arbitrary maximal matching — which is both simpler *and* has a better ratio than the "smarter" degree greedy. Mentioning that the dumber algorithm has the better guarantee is a memorable signal.

### Summary of failures

| Problem | Tempting greedy | Why it fails | Correct tool |
|---|---|---|---|
| 0/1 knapsack | by density | exchange axiom fails (indivisible) | DP over capacity |
| Coin change, arbitrary coins | largest coin first | denomination set non-canonical | unbounded knapsack DP |
| Longest simple path | heaviest edge | no optimal substructure; NP-hard | DP on DAG only |
| Weighted interval scheduling | earliest finish | wrong objective; greedy-choice fails | sort + binary search + DP |
| Minimum vertex cover | highest degree | NP-hard; Θ(log n) ratio | 2-approx via maximal matching |
| Task scheduling w/ precedence + weights | heaviest task first | precedence breaks exchange | topological DP / flow |

**Interview signal:** "Let me check whether greedy actually holds here" followed by a 20-second counterexample attempt is scored as *rigour*, not hesitation. Silently coding a wrong greedy is scored as a correctness failure.

---

## The Interview Checklist: Testing a Greedy Hypothesis in 60 Seconds

Run these in order the moment you think "greedy".

| # | Test | What to do | Red flag |
|---|---|---|---|
| 1 | **State the rule precisely** | "At each step I take the X with the smallest/largest Y." | Cannot state it in one sentence → it is not greedy, it is DP. |
| 2 | **Divisibility check** | Can the chosen item be split or partially taken? | "Indivisible" + "capacity" → 0/1 knapsack family → DP. |
| 3 | **Objective check** | Am I maximising *count* or *weighted value*? | Weights present → the count-greedy proof does not transfer. |
| 4 | **Three-element adversary** | Build an input with exactly 3 items where the greedy pick blocks two better ones. | If you can build it in 30 s, greedy is dead. |
| 5 | **The "blocking" question** | Does my choice ever make a *strictly larger set* of later choices infeasible? | Yes → exchange axiom suspect. |
| 6 | **Exchange rehearsal** | "If an optimal solution differs from mine at step 1, can I swap my choice in without loss?" | Cannot articulate the swap → no proof. |
| 7 | **Monotonicity** | Does the greedy criterion maximise *remaining freedom* (earliest finish, lowest cost-so-far)? | Criterion maximises immediate gain only → suspicious. |
| 8 | **Fall back cleanly** | If 2–7 fail, say: "greedy breaks on \<counterexample\>, so I'll do DP, O(…)." | Persisting with a broken greedy. |

### The three-element adversary, concretely

```
Most greedy counterexamples have this shape:

   one "attractive" item   A   that greedy grabs
   two "modest" items      B,C that together beat A
   a constraint            such that A and {B,C} are mutually exclusive

Knapsack:  A=(60,w6), B=(50,w5), C=(50,w5), W=10
Coins:     A=4,       B=3,       C=3,       target 6
Intervals: A=[0,10) v1000, B=[0,3) v40, C=[4,7) v40

Build this template first. It breaks most false greedies immediately.
```

> **Key insight:** the memorable one-liner is *"greedy fails when taking the best thing now destroys access to two good things later."* Every counterexample above is an instance of that sentence.

**Gotcha:** passing the checklist is not a proof. It is a filter that removes obviously-wrong greedies fast. For the survivor, you still owe the interviewer an exchange argument or a stays-ahead induction — one or two sentences is enough, but they must be present.

---

## Sorting Criterion Reference

Greedy problems are overwhelmingly "sort by the right key, then sweep". The key *is* the algorithm.

| Problem | Sort key | Justification pattern |
|---|---|---|
| Max non-overlapping intervals | finish ascending | exchange: earliest finish maximises remaining time |
| Minimum rooms/platforms | arrivals and departures independently | sweep = max concurrent overlap |
| Merge intervals | start ascending | adjacency in sorted order ⇒ adjacency in overlap |
| Minimum arrows to burst balloons | end ascending | same exchange as interval scheduling |
| Fractional knapsack | value/weight descending | exchange an ε of weight |
| Huffman | frequency ascending (heap) | two rarest are deepest siblings |
| Job sequencing with deadlines | profit descending + DSU for slots | partition matroid |
| Minimum spanning tree (Kruskal) | edge weight ascending | graphic matroid |
| Task scheduler / cooldown | frequency descending | fill the most-constrained first |
| Two-city scheduling | cost difference `(a−b)` ascending | exchange: swapping any mis-ordered pair improves |
| Queue reconstruction by height | height desc, then k asc, insert at index k | taller people already placed are invisible to shorter |
| Gas station | no sort; prefix-sum sweep | failed-block skip argument |
| Minimum number of jumps | no sort; frontier sweep | greedy stays ahead on reachability |

**Interview signal:** when you identify the sort key and can state *in one sentence* why that key is the one that matters, you have effectively presented the proof. "Sort by finish time, because finishing early maximises the time left for everything else" is a complete, acceptable justification in a 45-minute round.

---

## Cross-references

- **When greedy fails and you need the full state space** — `dynamic-programming-mastery.deep-dive.md`
- **Kruskal, Prim, Dijkstra as matroid/greedy instances; why Dijkstra breaks on negative edges** — `graph-algorithms-mastery.deep-dive.md`
- **DSU as the feasibility oracle for job-sequencing greedy** — `advanced-data-structures.deep-dive.md`
- **Binary search on the answer as an alternative when greedy only verifies feasibility** — `binary-search-patterns.deep-dive.md`
- **Articulating trade-offs and proof sketches under time pressure** — `faang-interview-playbook.deep-dive.md`
