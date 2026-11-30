# Algorithms — Cheatsheet

## Container Operation Complexity (C++ STL)

| Container | Index | Search | Insert front | Insert back | Insert middle | Erase | Memory |
|---|---|---|---|---|---|---|---|
| `vector` | O(1) | O(n) | O(n) | O(1) amortized | O(n) | O(n) | Contiguous, cache-friendly |
| `deque` | O(1) | O(n) | O(1) amortized | O(1) amortized | O(n) | O(n) | Chunked blocks |
| `list` | O(n) | O(n) | O(1) | O(1) | O(1) with iterator | O(1) with iterator | Node per element |
| `unordered_map`/`_set` | — | O(1) avg, O(n) worst | — | O(1) avg | — | O(1) avg | Buckets + nodes |
| `map`/`set` (RB-tree) | — | O(log n) | — | O(log n) | O(log n) | O(log n) | Node per element, ordered |
| `priority_queue` | top O(1) | O(n) | — | push O(log n) | — | pop O(log n) | Heap over `vector` |
| `string` | O(1) | O(n) | O(n) | O(1) amortized | O(n) | O(n) | Contiguous + SSO |
| `bitset<N>` | O(1) | O(N/64) | — | — | — | — | N/8 bytes |

---

## Iterator Invalidation

| Container | Invalidated by insert | Invalidated by erase |
|---|---|---|
| `vector` | All, if reallocation; else from insertion point | From erase point onward |
| `deque` | All iterators (refs survive for end insert) | All iterators |
| `list` | None | Only the erased element |
| `map`/`set` | None | Only the erased element |
| `unordered_map`/`_set` | All iterators on rehash; refs survive | Only the erased element |

---

## Sorting Algorithms

| Algorithm | Best | Average | Worst | Space | Stable | In-place |
|---|---|---|---|---|---|---|
| Insertion sort | O(n) | O(n²) | O(n²) | O(1) | Yes | Yes |
| Selection sort | O(n²) | O(n²) | O(n²) | O(1) | No | Yes |
| Bubble sort | O(n) | O(n²) | O(n²) | O(1) | Yes | Yes |
| Merge sort | O(n log n) | O(n log n) | O(n log n) | O(n) | Yes | No |
| Quicksort | O(n log n) | O(n log n) | O(n²) | O(log n) stack | No | Yes |
| Heapsort | O(n log n) | O(n log n) | O(n log n) | O(1) | No | Yes |
| Introsort (`std::sort`) | O(n log n) | O(n log n) | O(n log n) | O(log n) | No | Yes |
| Timsort | O(n) | O(n log n) | O(n log n) | O(n) | Yes | No |
| Counting sort | O(n+k) | O(n+k) | O(n+k) | O(k) | Yes | No |
| Radix sort (LSD) | O(d(n+k)) | O(d(n+k)) | O(d(n+k)) | O(n+k) | Yes | No |
| Bucket sort | O(n+k) | O(n+k) | O(n²) | O(n) | Yes | No |

---

## Sort Selection

| Situation | Choice |
|---|---|
| Default, no constraints | `std::sort` (introsort) |
| Equal keys must keep input order | `std::stable_sort` (merge, O(n) extra) |
| Only top-k needed | `std::nth_element` O(n) or `partial_sort` O(n log k) |
| Keys are small ints in known range | Counting / radix sort, O(n) |
| Nearly sorted data | Insertion sort or Timsort, ~O(n) |
| Hard worst-case guarantee, no extra memory | Heapsort |
| External / data exceeds RAM | k-way external merge sort |

---

## Shortest Path Algorithms

| Algorithm | Complexity | Negative weights | Negative cycle | Scope | Use case |
|---|---|---|---|---|---|
| BFS | O(V+E) | N/A | N/A | 1→all | Unweighted / unit edges |
| 0-1 BFS (deque) | O(V+E) | No | N/A | 1→all | Weights ∈ {0,1} |
| Dijkstra (binary heap) | O((V+E) log V) | No | No | 1→all | Non-negative weights |
| Dijkstra (Fibonacci heap) | O(E + V log V) | No | No | 1→all | Theoretical optimum, dense |
| Bellman-Ford | O(V·E) | Yes | Detects | 1→all | Negative edges, arbitrage |
| SPFA (queue B-F) | O(E) avg, O(V·E) worst | Yes | Detects | 1→all | Sparse graphs, no adversarial input |
| Floyd-Warshall | O(V³), O(V²) space | Yes | Detects (negative diagonal) | all→all | V ≤ ~500, transitive closure |
| Johnson's | O(V·E + V² log V) | Yes | Detects | all→all | Sparse all-pairs with negatives |
| A* | O(E) with good heuristic | No | No | 1→1 | Goal-directed, geometric graphs |
| Bidirectional Dijkstra | ~O(b^(d/2)) | No | No | 1→1 | Single known target |

---

## Constraint → Intended Complexity

| n (or total input size) | Intended complexity | Typical technique |
|---|---|---|
| n ≤ 10 | O(n!) | Full permutations, brute force |
| n ≤ 20 | O(2ⁿ) or O(2ⁿ·n) | Bitmask DP, subset enumeration, meet-in-middle |
| n ≤ 40 | O(2^(n/2)) | Meet in the middle |
| n ≤ 100 | O(n⁴) | 4 nested loops, interval DP over pairs |
| n ≤ 500 | O(n³) | Floyd-Warshall, matrix chain, 3D DP |
| n ≤ 5·10³ | O(n²) | Pairwise DP (LCS, edit distance), n² LIS |
| n ≤ 10⁵ | O(n log n) | Sort, heap, binary search, segment tree, n log n LIS |
| n ≤ 10⁶ | O(n) or O(n log n) | Two pointers, sliding window, prefix sums, counting |
| n ≤ 10⁸ | O(n) tight loop | Sieve, simple scan; avoid allocations |
| n > 10⁹ | O(log n) or O(1) | Binary search on answer, math/closed form, digit DP |

> Rule of thumb: ~10⁸ simple operations per second in C++ for a 1 s limit.

---

## Pattern Recognition

| # | Pattern | Trigger phrase in the problem | Complexity |
|---|---|---|---|
| 1 | Two pointers (opposite ends) | "sorted array", "pair summing to target", "container with most water" | O(n) |
| 2 | Two pointers (same direction) | "remove duplicates in place", "partition array" | O(n) |
| 3 | Sliding window (fixed) | "subarray of size k" | O(n) |
| 4 | Sliding window (variable) | "longest/shortest substring such that…", "at most k distinct" | O(n) |
| 5 | Fast & slow pointers | "cycle in linked list", "find the duplicate number", "middle node" | O(n), O(1) space |
| 6 | Prefix sum / difference array | "range sum query", "subarray sums to k", "range update offline" | O(n) build, O(1) query |
| 7 | Binary search on array | "sorted", "find first/last occurrence", "rotated sorted" | O(log n) |
| 8 | Binary search on answer | "minimize the maximum", "can we do it in X?", "smallest capacity" | O(n log(range)) |
| 9 | Hash map counting | "anagram", "frequency", "two sum unsorted", "first unique" | O(n) |
| 10 | Monotonic stack | "next greater element", "largest rectangle in histogram", "daily temperatures" | O(n) |
| 11 | Monotonic deque | "sliding window maximum" | O(n) |
| 12 | Heap / top-k | "k largest", "k closest", "merge k sorted lists", "median of a stream" | O(n log k) |
| 13 | Intervals (sort by start/end) | "merge intervals", "meeting rooms", "non-overlapping" | O(n log n) |
| 14 | BFS on grid/graph | "shortest path unweighted", "minimum number of steps", "level order", "rotting oranges" | O(V+E) |
| 15 | Multi-source BFS | "nearest X for every cell", "spread simultaneously" | O(V+E) |
| 16 | DFS / backtracking | "all permutations/combinations/subsets", "N-Queens", "word search" | O(branch^depth) |
| 17 | Union-Find (DSU) | "number of connected components", "redundant connection", "accounts merge" | O(α(n)) per op |
| 18 | Topological sort | "course schedule", "build order", "prerequisites", "dependency cycle" | O(V+E) |
| 19 | Dijkstra | "minimum cost path", "network delay time", "cheapest flight" | O(E log V) |
| 20 | MST (Kruskal/Prim) | "connect all points at minimum cost", "minimum spanning" | O(E log E) |
| 21 | Trie | "prefix", "autocomplete", "word dictionary", "maximum XOR pair" | O(L) per word |
| 22 | DP 1-D | "number of ways", "min/max cost to reach end", "can you reach" | O(n) / O(n·k) |
| 23 | DP 2-D on strings | "edit distance", "longest common subsequence", "regex / wildcard match" | O(n·m) |
| 24 | Interval DP | "burst balloons", "matrix chain", "merge stones" | O(n³) |
| 25 | Bitmask DP | "n ≤ 20", "visit all", "assignment problem", "TSP" | O(2ⁿ·n²) |
| 26 | Tree DP / post-order aggregation | "subtree sum", "tree diameter", "house robber III" | O(n) |
| 27 | Greedy + exchange argument | "activity selection", "minimum platforms", "jump game" | O(n log n) |
| 28 | Cyclic sort / index as hash | "numbers 1..n", "find missing/duplicate in place" | O(n), O(1) space |
| 29 | Reservoir sampling | "random pick from stream of unknown length" | O(1) space |
| 30 | Meet in the middle | "n ≤ 40", "subset sum with huge target" | O(2^(n/2)) |

---

## DP Family Reference

| Family | Recognize by | State | Transition shape | Complexity |
|---|---|---|---|---|
| Linear / Fibonacci | "ways to reach step i" | `dp[i]` | `dp[i] = f(dp[i-1], dp[i-2])` | O(n) |
| 0/1 knapsack | Each item used ≤ once, capacity | `dp[i][w]` | take vs skip | O(n·W) |
| Unbounded knapsack | Unlimited copies, "coin change" | `dp[w]` | forward loop over capacity | O(n·W) |
| Bounded knapsack | ≤ cᵢ copies of item i | `dp[i][w]` | binary splitting / monotone deque | O(n·W log c) |
| Subset sum / partition | "can we hit exactly sum S" | `dp[s]` bool / `bitset` | `dp \|= dp << v` | O(n·S/64) with bitset |
| LCS / edit distance | Two sequences aligned | `dp[i][j]` | match vs insert/delete/replace | O(n·m) |
| LIS | "longest increasing subsequence" | `tails[len]` | binary search for insert point | O(n log n) |
| Interval DP | "merge/remove a range optimally" | `dp[l][r]` | split at k, l<k<r | O(n³) |
| Tree DP | Rooted tree, children independent | `dp[v][state]` | combine children in post-order | O(n·states) |
| Bitmask DP | n ≤ 20, "visit all / assign all" | `dp[mask][i]` | add one unused element | O(2ⁿ·n²) |
| Digit DP | "count numbers in [L,R] with property" | `dp[pos][tight][state]` | iterate digit 0..9 | O(digits·states·10) |
| Probability / expectation | "expected value of…" | `dp[state]` | linearity of expectation | problem-specific |
| Game theory (minimax) | Two players, optimal play | `dp[state][turn]` | max for me / min for them | O(states) |
| DP + convex hull trick | `dp[i] = min(dp[j] + a[j]·b[i])` | `dp[i]` | maintain lower hull of lines | O(n log n) |

---

## C++ STL Quick Reference

| Need | Call |
|---|---|
| First element `>= x` | `auto it = lower_bound(v.begin(), v.end(), x);` |
| First element `> x` | `auto it = upper_bound(v.begin(), v.end(), x);` |
| Count of `x` in sorted range | `auto [a,b] = equal_range(v.begin(), v.end(), x); b - a;` |
| Exists in sorted range | `binary_search(v.begin(), v.end(), x)` |
| Sort descending | `sort(v.begin(), v.end(), greater<int>{});` |
| Sort by custom key | `sort(v.begin(), v.end(), [](auto& a, auto& b){ return a.c < b.c; });` |
| Stable sort | `stable_sort(v.begin(), v.end());` |
| Top k without full sort | `nth_element(v.begin(), v.begin()+k, v.end());` |
| Min-heap | `priority_queue<int, vector<int>, greater<int>> pq;` |
| Min-heap of pairs | `priority_queue<pair<long long,int>, vector<pair<long long,int>>, greater<>> pq;` |
| Unique after sort | `v.erase(unique(v.begin(), v.end()), v.end());` |
| Sum of range | `accumulate(v.begin(), v.end(), 0LL)` |
| Prefix sums in place | `partial_sum(v.begin(), v.end(), v.begin());` |
| Adjacent differences | `adjacent_difference(v.begin(), v.end(), v.begin());` |
| Max element + index | `int i = max_element(v.begin(), v.end()) - v.begin();` |
| Next permutation | `while (next_permutation(v.begin(), v.end())) { ... }` |
| Reverse a subrange | `reverse(v.begin()+l, v.begin()+r+1);` |
| Rotate left by k | `rotate(v.begin(), v.begin()+k, v.end());` |
| Stable partition by predicate | `stable_partition(v.begin(), v.end(), pred);` |
| Popcount | `__builtin_popcount(x)` / `__builtin_popcountll(x)` |
| Index of lowest set bit | `__builtin_ctz(x)` (undefined for `x == 0`) |
| Leading zeros / floor log2 | `31 - __builtin_clz(x)` for `x > 0` |
| Lowest set bit value | `x & -x` |
| Clear lowest set bit | `x & (x - 1)` |
| Iterate all submasks of `m` | `for (int s = m; s; s = (s-1) & m)` |
| GCD / LCM | `std::gcd(a, b)` / `std::lcm(a, b)` (`<numeric>`) |
| Clamp | `std::clamp(x, lo, hi)` (`<algorithm>`) |
| Safe mid | `int mid = lo + (hi - lo) / 2;` |
| Structured bindings on map | `for (auto& [k, v] : m)` |
| Fast IO | `ios::sync_with_stdio(false); cin.tie(nullptr);` |
| Hash a pair | Custom functor or encode as `(long long)a << 32 \| b` |

---

## Memorized Numbers

| Quantity | Value |
|---|---|
| `INT_MAX` | 2 147 483 647 (≈ 2.1·10⁹) |
| `LLONG_MAX` | ≈ 9.22·10¹⁸ |
| Safe "infinity" for int sums | `0x3f3f3f3f` ≈ 1.06·10⁹ (doubles without overflow) |
| Common modulus | 1 000 000 007 and 998 244 353 |
| 2²⁰ / 2³⁰ | ≈ 10⁶ / ≈ 10⁹ |
| log2(10⁶) / log2(10⁹) | ≈ 20 / ≈ 30 |
| Max recursion depth (1 MB stack) | ~10⁴–10⁵ frames |
| Ops/second in C++ (rule of thumb) | ~10⁸ |

---

## Amortized vs Worst Case

| Structure/op | Amortized | Worst single op | Why |
|---|---|---|---|
| `vector::push_back` | O(1) | O(n) | Doubling reallocation |
| `unordered_map::insert` | O(1) | O(n) | Rehash / adversarial collisions |
| DSU find (path compression + rank) | O(α(n)) | O(log n) | α(n) ≤ 4 for all practical n |
| Monotonic stack scan | O(n) total | O(n) one step | Each element pushed/popped once |
| Splay tree access | O(log n) | O(n) | Self-adjusting restructure |

---

## Interview Timeline (45 minutes)

| Minutes | Phase | What to do | Failure mode if skipped |
|---|---|---|---|
| 0–3 | Clarify | Restate the problem, ask about input ranges, duplicates, empty input, return format | Solving the wrong problem |
| 3–6 | Examples | Work one normal case + one edge case by hand on the board | Missed requirement surfaces at minute 35 |
| 6–12 | Brute force + target | State the naive solution and its complexity; read n from constraints to name the target complexity | Jumping into code, no complexity anchor |
| 12–18 | Optimize out loud | Name the pattern, justify the data structure, confirm approach with the interviewer | Coding an approach the interviewer already knew was wrong |
| 18–33 | Code | Write it cleanly; narrate invariants, not syntax | Silent coding reads as guessing |
| 33–40 | Trace | Dry-run your own code on the example; fix bugs before being told | Interviewer finds the bug = signal loss |
| 40–45 | Complexity + extensions | Time/space, then "what changes if the input is streamed / doesn't fit in memory" | Missed senior-level signal |

---

## Edge Case Checklist

| Category | Cases to state out loud |
|---|---|
| Size | Empty input, single element, two elements |
| Values | All equal, all distinct, already sorted, reverse sorted |
| Sign | Negatives, zero, mixed signs |
| Overflow | Sum of n·max values, `mid` computation, product of two ints |
| Strings | Empty string, single char, all same char, Unicode/case sensitivity |
| Arrays | Duplicates present, target absent, target at boundary index |
| Linked lists | Empty list, one node, cycle present, delete head/tail |
| Trees | Null root, single node, skewed (linked-list shaped), complete |
| Graphs | Disconnected, self-loop, parallel edges, single node, cycle |
| Search space | Answer at `lo`, answer at `hi`, no valid answer |
| Recursion | Depth > 10⁴ → convert to iterative |
| Modular | Negative modulo: `((a % m) + m) % m` |

---

## Complexity Pitfalls

| Written as | Actual cost | Fix |
|---|---|---|
| `s = s + c` in a loop | O(n²) in some languages; fine in C++ with amortized append | Use `push_back` / `+=`, `reserve` |
| `v.erase(v.begin())` in a loop | O(n²) | Use `deque` or index pointer |
| `substr` inside a loop | O(n) copy each call → O(n²) | Compare by index / use `string_view` |
| Passing containers by value | O(n) copy per call | Pass `const&` |
| `map` where `unordered_map` suffices | log n factor | Use `unordered_map` unless ordering needed |
| Recomputing `v.size()` on signed/unsigned mix | Wraparound on empty container | Cast to `int` or use `ssize` |
| `unordered_map<long long,...>` with crafted keys | O(n) per op | Add a random hash salt |
