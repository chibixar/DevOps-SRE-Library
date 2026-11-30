# Deep Dive: Dynamic Programming Mastery

Dynamic programming is the single highest-variance topic in algorithmic interviews: candidates either recognize the state space in two minutes or spend forty minutes failing. This file treats DP as a mechanical derivation procedure rather than a flash of insight.

---

## 1. The Formal Structure

DP applies when and only when both of the following hold.

| Property | Definition | How to test it on a candidate problem |
|---|---|---|
| **Optimal substructure** | An optimal solution to the whole contains optimal solutions to subproblems | Cut-and-paste argument: assume a subsolution is suboptimal, swap in the better one, derive a contradiction with the whole being optimal |
| **Overlapping subproblems** | The naive recursion revisits the same subproblem exponentially often | Draw two levels of the recursion tree; if a node repeats, memoization pays |

- **Optimal substructure without overlap** — that is divide and conquer (merge sort, quicksort), not DP.
- **Overlap without optimal substructure** — memoization still helps for counting, but no greedy/optimality claim can be made.
- **Neither** — brute force or a different paradigm entirely.

> **Key insight:** Longest *simple path* in a general graph has overlapping subproblems but **no** optimal substructure — the optimal path from u to v may reuse a vertex needed by the subpath, so the pieces are not independent. This is the canonical counterexample, and a strong answer when an interviewer asks "when does DP break?"

**Gotcha:** Greedy is DP where the transition always has exactly one candidate. If you cannot prove an exchange argument, you need DP, not greedy.

---

## 2. Deriving the State: A Mechanical Procedure

Apply these five steps in order. Do not skip to the recurrence.

| Step | Question to answer | Output |
|---|---|---|
| 1 | What decision does the algorithm make at each step? | The decision variable (take/skip, which index next, which split point) |
| 2 | After making k decisions, what is the *minimum* information needed to make decision k+1 correctly? | The state tuple |
| 3 | What does `dp[state]` *mean* in one sentence, with quantifiers? | The state definition — write it as a comment in your code |
| 4 | How does an optimal answer for a state decompose into smaller states? | The transition |
| 5 | Which states have no smaller states? | The base cases |

### The state-definition sentence

Always write it with explicit quantifiers. Ambiguity here causes every subsequent bug.

| Vague (bad) | Precise (good) |
|---|---|
| `dp[i]` = LIS | `dp[i]` = length of the longest increasing subsequence **ending exactly at index i** |
| `dp[i][w]` = knapsack | `dp[i][w]` = max value using **a subset of the first i items** with total weight **≤ w** |
| `dp[i][j]` = edit distance | `dp[i][j]` = min operations to convert **a[0..i)** into **b[0..j)** |
| `dp[mask]` = TSP cost | `dp[mask][i]` = min cost of a path starting at 0, visiting **exactly the set `mask`**, **currently at i** |

### Prefix vs suffix vs interval

| Shape | State | Use when |
|---|---|---|
| Prefix | `dp[i]` over `a[0..i)` | Decisions are sequential left to right, no future dependency |
| Suffix | `dp[i]` over `a[i..n)` | Natural top-down recursion `solve(i)`, "from here onward" |
| Interval | `dp[l][r]` | Removing/merging elements changes adjacency; last operation splits the range |
| Two-sequence | `dp[i][j]` | Aligning two strings/arrays |
| Subset | `dp[mask]` | n ≤ 20, order of selection matters only through the set |

> **Key insight:** If a greedy left-to-right scan fails because "the right choice depends on what comes later", you need either a suffix state or an extra dimension carrying the deferred information (e.g. `dp[i][holding]` in stock problems).

**Interview signal:** Saying "my state is `dp[i][j]` = … and the answer is `dp[n][m]`" *before* writing any code is the clearest demonstration of DP fluency available in 45 minutes.

---

## 3. Memoization vs Tabulation

| Dimension | Top-down (memoized recursion) | Bottom-up (tabulation) |
|---|---|---|
| Derivation effort | Low — write the brute-force recursion, add a cache | Higher — must determine a valid topological order of states |
| States computed | Only reachable states | All states in the table |
| Constant factor | Higher (call overhead, hash/array lookup) | Lower (tight loops, cache-friendly) |
| Stack depth | O(depth) — risk of overflow at n ≳ 10⁵ | O(1) |
| Space optimization | Hard (full table needed) | Easy (rolling arrays, in-place) |
| Sparse state spaces | Big win — skips unreachable states | Wasteful |
| Debuggability | Natural (print at entry/exit) | Natural (print the table) |
| Best for | Digit DP, tree DP, game DP, irregular states | Knapsack, string DP, anything needing space optimization |

```cpp
// Top-down: brute force + cache. Fastest route from idea to correct code.
vector<vector<int>> memo;                 // -1 = not computed
int solve(int i, int w, const vector<int>& wt, const vector<int>& val) {
    if (i < 0 || w == 0) return 0;
    int& r = memo[i][w];
    if (r != -1) return r;
    r = solve(i - 1, w, wt, val);                              // skip item i
    if (wt[i] <= w)
        r = max(r, val[i] + solve(i - 1, w - wt[i], wt, val)); // take item i
    return r;
}
```

**Gotcha:** `memo` sentinel values must be impossible answers. Using `0` as "not computed" silently breaks any problem whose true answer can be `0`. Use `-1` for non-negative answers, or a separate `vector<bool> seen`.

---

## 4. Space Optimization

| Technique | Applies when | Space |
|---|---|---|
| **Rolling array (2 rows)** | `dp[i][*]` depends only on `dp[i-1][*]` | O(W) |
| **In-place, reverse loop** | 0/1 knapsack: need the *old* row's smaller indices | O(W) |
| **In-place, forward loop** | Unbounded knapsack: need the *new* row's smaller indices | O(W) |
| **Diagonal/prev-variable** | `dp[i][j]` needs `dp[i-1][j-1]` (LCS, edit distance) | O(min(n,m)) |
| **Bitset** | Boolean DP, transitions are shifts/ORs | O(S/64) words |
| **Store only along one dimension** | Answer needs only the final layer | O(one layer) |
| **Hirschberg** | Need the actual LCS/alignment path, not just its length | O(min(n,m)), 2× time |

> **Key insight:** The loop direction in a 1-D knapsack is the entire distinction between 0/1 and unbounded. Descending `w` reads values from the previous item (each item once); ascending `w` reads values already updated by the same item (unlimited copies).

**Gotcha:** Space optimization destroys the ability to reconstruct the solution path. If the problem asks "return the actual subsequence", keep the full table or use Hirschberg's divide-and-conquer.

---

## 5. 0/1 Knapsack

**State:** `dp[i][w]` = maximum value using a subset of the first `i` items with total weight ≤ `w`.

**Transition:** `dp[i][w] = max(dp[i-1][w], val[i-1] + dp[i-1][w - wt[i-1]])` (second term only if `wt[i-1] ≤ w`).

**Base case:** `dp[0][w] = 0` for all `w`.

### ASCII trace

Items (weight, value): A(1,1), B(3,4), C(4,5), D(5,7). Capacity W = 7.

```
            w=0  1   2   3   4   5   6   7
  i=0 {}     0   0   0   0   0   0   0   0
  i=1 +A     0   1   1   1   1   1   1   1     take A whenever w>=1
  i=2 +B     0   1   1   4   5   5   5   5     w=4: max(1, 4+dp[1][1]=5) = 5
  i=3 +C     0   1   1   4   5   6   6   9     w=7: max(5, 5+dp[2][3]=9) = 9
  i=4 +D     0   1   1   4   5   7   8   9     w=6: max(6, 7+dp[3][1]=8) = 8
                                         ^
                                      answer = 9  (items B+C: weight 7, value 9)
```

Cell-by-cell for row i=3 (adding C, weight 4, value 5):

```
  w=0..3 : wt[C]=4 > w        -> copy from above:  0, 1, 1, 4
  w=4    : max(dp[2][4]=5, 5+dp[2][0]=5)  = 5
  w=5    : max(dp[2][5]=5, 5+dp[2][1]=6)  = 6   <- C alone beaten by C+A
  w=6    : max(dp[2][6]=5, 5+dp[2][2]=6)  = 6
  w=7    : max(dp[2][7]=5, 5+dp[2][3]=9)  = 9   <- C+B
```

```cpp
int knapsack01(const vector<int>& wt, const vector<int>& val, int W) {
    vector<int> dp(W + 1, 0);
    for (size_t i = 0; i < wt.size(); ++i)
        for (int w = W; w >= wt[i]; --w)          // DESCENDING: each item once
            dp[w] = max(dp[w], val[i] + dp[w - wt[i]]);
    return dp[W];
}
```

**Complexity:** O(n·W) time, O(W) space. Pseudo-polynomial — `W` is exponential in its bit length, which is why knapsack is NP-hard despite this table.

### Reconstructing the chosen items

```cpp
vector<int> knapsackItems(const vector<int>& wt, const vector<int>& val, int W) {
    int n = wt.size();
    vector<vector<int>> dp(n + 1, vector<int>(W + 1, 0));
    for (int i = 1; i <= n; ++i)
        for (int w = 0; w <= W; ++w) {
            dp[i][w] = dp[i - 1][w];
            if (wt[i - 1] <= w)
                dp[i][w] = max(dp[i][w], val[i - 1] + dp[i - 1][w - wt[i - 1]]);
        }
    vector<int> chosen;
    for (int i = n, w = W; i > 0; --i)
        if (dp[i][w] != dp[i - 1][w]) {           // item i-1 was taken
            chosen.push_back(i - 1);
            w -= wt[i - 1];
        }
    reverse(chosen.begin(), chosen.end());
    return chosen;
}
```

**Interview signal:** Volunteering the reverse-loop justification ("descending so each item is used at most once") without being prompted.

---

## 6. Unbounded Knapsack and Coin Change

**State:** `dp[w]` = best value (or min coins) achievable with exact/at-most capacity `w`, unlimited copies.

```cpp
// Max value, unlimited copies, capacity W.
int knapsackUnbounded(const vector<int>& wt, const vector<int>& val, int W) {
    vector<int> dp(W + 1, 0);
    for (int w = 1; w <= W; ++w)
        for (size_t i = 0; i < wt.size(); ++i)
            if (wt[i] <= w) dp[w] = max(dp[w], val[i] + dp[w - wt[i]]);
    return dp[W];
}

// Min number of coins to make exactly `amount`; -1 if impossible.
int coinChangeMin(const vector<int>& coins, int amount) {
    const int INF = 1e9;
    vector<int> dp(amount + 1, INF);
    dp[0] = 0;
    for (int a = 1; a <= amount; ++a)
        for (int c : coins)
            if (c <= a && dp[a - c] != INF) dp[a] = min(dp[a], dp[a - c] + 1);
    return dp[amount] == INF ? -1 : dp[amount];
}

// Number of distinct COMBINATIONS (order irrelevant): coin loop OUTSIDE.
long long coinChangeWays(const vector<int>& coins, int amount) {
    vector<long long> dp(amount + 1, 0);
    dp[0] = 1;
    for (int c : coins)                       // outer = coins -> combinations
        for (int a = c; a <= amount; ++a) dp[a] += dp[a - c];
    return dp[amount];
}

// Number of PERMUTATIONS (order matters): amount loop OUTSIDE.
long long coinChangePerms(const vector<int>& coins, int amount) {
    vector<long long> dp(amount + 1, 0);
    dp[0] = 1;
    for (int a = 1; a <= amount; ++a)         // outer = amount -> permutations
        for (int c : coins) if (c <= a) dp[a] += dp[a - c];
    return dp[amount];
}
```

| Loop order | Counts | Example for coins {1,2}, amount 3 |
|---|---|---|
| Coins outer, amount inner | Combinations | 2: {1,1,1}, {1,2} |
| Amount outer, coins inner | Permutations | 3: {1,1,1}, {1,2}, {2,1} |

**Gotcha:** This loop-order distinction is the most commonly failed DP detail in interviews. For *min coins* the order does not matter (min is order-agnostic); for *counting* it changes the answer.

---

## 7. Longest Increasing Subsequence — Both Versions

### O(n²) version

**State:** `dp[i]` = length of the LIS ending **exactly at** index `i`.

```cpp
int lisQuadratic(const vector<int>& a) {
    int n = a.size();
    if (n == 0) return 0;
    vector<int> dp(n, 1);
    for (int i = 1; i < n; ++i)
        for (int j = 0; j < i; ++j)
            if (a[j] < a[i]) dp[i] = max(dp[i], dp[j] + 1);
    return *max_element(dp.begin(), dp.end());
}
```

### O(n log n) patience / binary-search version

**State:** `tails[k]` = the **smallest possible tail value** of any increasing subsequence of length `k+1` seen so far. `tails` is strictly increasing by construction, which is what permits binary search.

```cpp
// Strictly increasing LIS. For non-decreasing, use upper_bound instead.
int lisNLogN(const vector<int>& a) {
    vector<int> tails;
    for (int x : a) {
        auto it = lower_bound(tails.begin(), tails.end(), x);
        if (it == tails.end()) tails.push_back(x);  // extends the longest run
        else *it = x;                               // lowers a tail: better future
    }
    return static_cast<int>(tails.size());
}
```

### ASCII trace of `tails`

Input: `[10, 9, 2, 5, 3, 7, 101, 18]`

```
  x=10  : lower_bound in []            -> end      tails = [10]
  x=9   : lower_bound in [10] -> idx0  -> replace  tails = [9]
  x=2   : lower_bound in [9]  -> idx0  -> replace  tails = [2]
  x=5   : lower_bound in [2]  -> end   -> append   tails = [2,5]
  x=3   : lower_bound in [2,5]-> idx1  -> replace  tails = [2,3]
  x=7   : lower_bound          -> end  -> append   tails = [2,3,7]
  x=101 : lower_bound          -> end  -> append   tails = [2,3,7,101]
  x=18  : lower_bound          -> idx3 -> replace  tails = [2,3,7,18]

  LIS length = |tails| = 4      (an actual LIS is 2,3,7,18 or 2,3,7,101)
```

> **Key insight:** `tails` is **not** an LIS. It is a per-length record of best achievable tails. Reconstructing the actual subsequence requires storing, for each input index, the `tails` position it occupied plus a predecessor pointer.

```cpp
vector<int> lisReconstruct(const vector<int>& a) {
    int n = a.size();
    vector<int> tails, tailsIdx, parent(n, -1);
    for (int i = 0; i < n; ++i) {
        auto it = lower_bound(tails.begin(), tails.end(), a[i]);
        int pos = it - tails.begin();
        if (pos > 0) parent[i] = tailsIdx[pos - 1];
        if (it == tails.end()) { tails.push_back(a[i]); tailsIdx.push_back(i); }
        else { *it = a[i]; tailsIdx[pos] = i; }
    }
    vector<int> out;
    for (int cur = tailsIdx.empty() ? -1 : tailsIdx.back(); cur != -1; cur = parent[cur])
        out.push_back(a[cur]);
    reverse(out.begin(), out.end());
    return out;
}
```

| Variant | Comparator | Call |
|---|---|---|
| Strictly increasing | `a[j] < a[i]` | `lower_bound` |
| Non-decreasing | `a[j] <= a[i]` | `upper_bound` |
| Strictly decreasing | — | Negate values, run strictly increasing |
| Longest bitonic | — | LIS from left + LIS from right, combine at each index |

**Interview signal:** Correctly explaining *why* `tails` stays sorted — and that this invariant is what makes binary search legal — separates memorization from understanding.

---

## 8. Edit Distance (Levenshtein)

**State:** `dp[i][j]` = minimum operations to convert `a[0..i)` into `b[0..j)`.

**Transitions:**

| Condition | Value |
|---|---|
| `a[i-1] == b[j-1]` | `dp[i-1][j-1]` (free match) |
| Otherwise | `1 + min(dp[i-1][j-1] /*replace*/, dp[i-1][j] /*delete*/, dp[i][j-1] /*insert*/)` |

**Base cases:** `dp[i][0] = i` (delete all), `dp[0][j] = j` (insert all).

### ASCII trace — "horse" → "ros"

```
            ""   r    o    s
       ""   0    1    2    3
       h    1    1    2    3
       o    2    2    1    2
       r    3    2    2    2
       s    4    3    3    2
       e    5    4    4    3
                            ^ answer = 3
```

Derivation of a few cells:

```
  dp[h][r] : 'h' != 'r' -> 1 + min(diag 0, up 1, left 1) = 1      (replace h->r)
  dp[o][o] : 'o' == 'o' -> diag dp[h][r] = 1                      (free)
  dp[r][r] : 'r' == 'r' -> diag dp[o][""] = 2                    (free)
  dp[s][s] : 's' == 's' -> diag dp[3][2] = 2
  dp[e][s] : 'e' != 's' -> 1 + min(diag 3, up 2, left 4) = 3      (delete e)
```

Optimal edit script: horse → rorse (replace h→r) → rose (delete r) → ros (delete e) = 3 operations.

```cpp
int editDistance(const string& a, const string& b) {
    int n = a.size(), m = b.size();
    vector<int> prev(m + 1), cur(m + 1);
    for (int j = 0; j <= m; ++j) prev[j] = j;
    for (int i = 1; i <= n; ++i) {
        cur[0] = i;
        for (int j = 1; j <= m; ++j)
            cur[j] = (a[i - 1] == b[j - 1])
                   ? prev[j - 1]
                   : 1 + min({prev[j - 1], prev[j], cur[j - 1]});
        swap(prev, cur);
    }
    return prev[m];
}
```

**Complexity:** O(n·m) time, O(min(n,m)) space with the rolling array.

**Gotcha:** The three `min` arguments map to replace / delete-from-a / insert-into-a in that order. Mislabeling them does not change the distance but makes the reconstruction wrong.

---

## 9. Longest Common Subsequence

**State:** `dp[i][j]` = length of the LCS of `a[0..i)` and `b[0..j)`.

```cpp
int lcsLength(const string& a, const string& b) {
    int n = a.size(), m = b.size();
    vector<vector<int>> dp(n + 1, vector<int>(m + 1, 0));
    for (int i = 1; i <= n; ++i)
        for (int j = 1; j <= m; ++j)
            dp[i][j] = (a[i - 1] == b[j - 1]) ? dp[i - 1][j - 1] + 1
                                              : max(dp[i - 1][j], dp[i][j - 1]);
    return dp[n][m];
}

string lcsString(const string& a, const string& b) {
    int n = a.size(), m = b.size();
    vector<vector<int>> dp(n + 1, vector<int>(m + 1, 0));
    for (int i = 1; i <= n; ++i)
        for (int j = 1; j <= m; ++j)
            dp[i][j] = (a[i - 1] == b[j - 1]) ? dp[i - 1][j - 1] + 1
                                              : max(dp[i - 1][j], dp[i][j - 1]);
    string out;
    for (int i = n, j = m; i > 0 && j > 0; ) {
        if (a[i - 1] == b[j - 1]) { out += a[i - 1]; --i; --j; }
        else if (dp[i - 1][j] >= dp[i][j - 1]) --i;
        else --j;
    }
    reverse(out.begin(), out.end());
    return out;
}
```

### ASCII trace — "ABCBDAB" vs "BDCABA"

```
          ""  B   D   C   A   B   A
     ""   0   0   0   0   0   0   0
     A    0   0   0   0   1   1   1
     B    0   1   1   1   1   2   2
     C    0   1   1   2   2   2   2
     B    0   1   1   2   2   3   3
     D    0   1   2   2   2   3   3
     A    0   1   2   2   3   3   4
     B    0   1   2   2   3   4   4
                                   ^ LCS length = 4  ("BCBA" or "BDAB")
```

| Related problem | Reduction |
|---|---|
| Longest common substring | Same table but `dp[i][j] = dp[i-1][j-1]+1` on match, **0 on mismatch**; answer is the table max |
| Shortest common supersequence | `n + m − LCS(a,b)` |
| Min deletions to make strings equal | `(n − LCS) + (m − LCS)` |
| Longest palindromic subsequence | `LCS(s, reverse(s))` |
| LCS when one string has distinct chars | Map to indices, reduces to LIS in O(n log n) |

**Interview signal:** Naming the LCS↔LIS reduction when one string is a permutation of distinct elements — it drops O(n·m) to O(n log n).

---

## 10. Matrix Chain Multiplication (Interval DP)

**Setup:** matrices `A₁…Aₙ` where `Aᵢ` has dimensions `p[i-1] × p[i]`. Multiplying `(a×b)·(b×c)` costs `a·b·c` scalar multiplications.

**State:** `dp[l][r]` = minimum scalar multiplications to fully parenthesize `A_l … A_r`.

**Transition:** `dp[l][r] = min over k in [l, r-1] of dp[l][k] + dp[k+1][r] + p[l-1]·p[k]·p[r]`.

**Base case:** `dp[i][i] = 0`.

```cpp
// p.size() == n+1 ; matrices are 1-indexed A_1..A_n
int matrixChain(const vector<int>& p) {
    int n = p.size() - 1;
    vector<vector<int>> dp(n + 2, vector<int>(n + 2, 0));
    for (int len = 2; len <= n; ++len)              // increasing interval length
        for (int l = 1; l + len - 1 <= n; ++l) {
            int r = l + len - 1;
            dp[l][r] = INT_MAX;
            for (int k = l; k < r; ++k)
                dp[l][r] = min(dp[l][r],
                               dp[l][k] + dp[k + 1][r] + p[l - 1] * p[k] * p[r]);
        }
    return dp[1][n];
}
```

### ASCII trace — dimensions p = [10, 30, 5, 60]

Matrices: A₁ = 10×30, A₂ = 30×5, A₃ = 5×60.

```
  len=1:  dp[1][1]=0   dp[2][2]=0   dp[3][3]=0

  len=2:  dp[1][2] = p0*p1*p2 = 10*30*5  = 1500
          dp[2][3] = p1*p2*p3 = 30*5*60  = 9000

  len=3:  dp[1][3] = min over k:
            k=1: dp[1][1] + dp[2][3] + p0*p1*p3 = 0 + 9000 + 10*30*60 = 27000
            k=2: dp[1][2] + dp[3][3] + p0*p2*p3 = 1500 + 0 + 10*5*60  =  4500  <-- min

  Table (row = l, col = r):
            r=1    r=2     r=3
      l=1    0     1500    4500
      l=2    -      0      9000
      l=3    -      -       0

  Optimal parenthesization: ((A1 A2) A3), cost 4500.
```

> **Key insight:** Interval DP always iterates by increasing length, never by increasing `l`. Both subintervals of any split are strictly shorter, so length is the correct topological order of the state DAG.

**Gotcha:** Burst Balloons inverts the usual interval framing — iterate over the **last** balloon burst in the interval, not the first, because the last one's neighbours are the fixed interval boundaries. Getting this backwards yields a wrong recurrence that still compiles and runs.

---

## 11. DP on Trees

Tree DP is post-order aggregation: compute all children, then combine.

### Tree diameter (longest path between any two nodes)

```cpp
struct TreeDiameter {
    vector<vector<int>> adj;
    int best = 0;
    explicit TreeDiameter(int n) : adj(n) {}
    // returns the height (edge count) of the subtree rooted at u
    int dfs(int u, int parent) {
        int top1 = 0, top2 = 0;                  // two deepest child branches
        for (int v : adj[u]) {
            if (v == parent) continue;
            int h = dfs(v, u) + 1;
            if (h > top1) { top2 = top1; top1 = h; }
            else if (h > top2) { top2 = h; }
        }
        best = max(best, top1 + top2);           // path bending at u
        return top1;
    }
    int solve() { best = 0; if (!adj.empty()) dfs(0, -1); return best; }
};
```

```
        Tree:            1
                       / | \
                      2  3  4
                     /       \
                    5         6
                   /
                  7

  dfs(7) -> 0        dfs(5) -> 1 (via 7)     dfs(2) -> 2 (via 5)
  dfs(3) -> 0        dfs(6) -> 0             dfs(4) -> 1 (via 6)
  at node 1: child heights = {3 (via 2), 1 (via 3), 2 (via 4)}
             top1 = 3, top2 = 2  -> diameter candidate = 5
  Longest path: 7-5-2-1-4-6  (5 edges)
```

### House Robber III — DP with a per-node state dimension

**State:** `(withRoot, withoutRoot)` for each subtree — the maximum sum when the node is robbed vs not robbed.

```cpp
struct Node { int val; Node* left; Node* right; };

pair<int,int> robDfs(Node* u) {            // {rob u, skip u}
    if (!u) return {0, 0};
    auto [lRob, lSkip] = robDfs(u->left);
    auto [rRob, rSkip] = robDfs(u->right);
    int robHere  = u->val + lSkip + rSkip;             // children must be skipped
    int skipHere = max(lRob, lSkip) + max(rRob, rSkip);// children free to choose
    return {robHere, skipHere};
}
int rob(Node* root) { auto [a, b] = robDfs(root); return max(a, b); }
```

**Complexity:** O(n) time, O(h) stack for both.

**Gotcha:** Tree DP recursion depth equals tree height. A degenerate 10⁵-node path overflows the default stack — convert to an explicit stack or an iterative post-order over a precomputed BFS ordering reversed.

---

## 12. Bitmask DP (Travelling Salesman)

**State:** `dp[mask][i]` = minimum cost of a path that starts at vertex 0, has visited exactly the vertex set `mask`, and currently sits at vertex `i` (with bit `i` set in `mask`).

**Transition:** `dp[mask | (1<<j)][j] = min(…, dp[mask][i] + cost[i][j])` for every `j` not in `mask`.

**Base case:** `dp[1][0] = 0`.

**Answer:** `min over i of dp[full][i] + cost[i][0]` for a closed tour.

```cpp
int tsp(const vector<vector<int>>& cost) {
    int n = cost.size();
    const int INF = 1e9;
    vector<vector<int>> dp(1 << n, vector<int>(n, INF));
    dp[1][0] = 0;                                     // start at vertex 0
    for (int mask = 1; mask < (1 << n); ++mask)
        for (int i = 0; i < n; ++i) {
            if (dp[mask][i] == INF || !(mask >> i & 1)) continue;
            for (int j = 0; j < n; ++j) {
                if (mask >> j & 1) continue;
                int nxt = mask | (1 << j);
                dp[nxt][j] = min(dp[nxt][j], dp[mask][i] + cost[i][j]);
            }
        }
    int full = (1 << n) - 1, best = INF;
    for (int i = 1; i < n; ++i)
        if (dp[full][i] != INF) best = min(best, dp[full][i] + cost[i][0]);
    return best;
}
```

**Complexity:** O(2ⁿ·n²) time, O(2ⁿ·n) space. Practical ceiling n ≈ 20 (2²⁰·400 ≈ 4·10⁸).

| Bitmask idiom | Expression |
|---|---|
| Is bit `i` set | `mask >> i & 1` |
| Set bit `i` | `mask \| (1 << i)` |
| Clear bit `i` | `mask & ~(1 << i)` |
| Toggle bit `i` | `mask ^ (1 << i)` |
| Popcount | `__builtin_popcount(mask)` |
| Lowest set bit index | `__builtin_ctz(mask)` |
| Iterate all submasks of `mask` | `for (int s = mask; s; s = (s-1) & mask)` |
| Complement within n bits | `mask ^ ((1 << n) - 1)` |

> **Key insight:** Iterating `mask` in increasing numeric order is automatically a valid topological order, because every transition only sets additional bits and therefore strictly increases the integer value of the mask.

**Interview signal:** Recognizing "n ≤ 20" in the constraints and immediately naming bitmask DP. The constraint is the hint; there is no other reason for a bound that small.

---

## 13. Digit DP

**Problem shape:** count integers in `[L, R]` satisfying a digit-local property. Reduce to `f(R) − f(L−1)`, where `f(X)` counts valid integers in `[0, X]`.

**State:** `dp[pos][tight][started][extra]`

| Dimension | Meaning |
|---|---|
| `pos` | Current digit index, left to right |
| `tight` | Whether the prefix built so far equals the prefix of `X` (bounds the next digit) |
| `started` | Whether a non-zero digit has appeared (handles leading zeros) |
| `extra` | Problem-specific carried state (digit sum, last digit, remainder, mask of used digits) |

Only `(pos, extra)` states are memoized; `tight` and `started` are rarely worth caching because tight-paths are O(digits) in total.

### Worked example: count integers in [L, R] with no two equal adjacent digits

```cpp
struct DigitDP {
    string s;                                  // the upper bound, as digits
    // memo[pos][lastDigit+1] for the non-tight, already-started branch
    vector<array<long long, 11>> memo;
    vector<array<bool, 11>> seen;

    long long go(int pos, int last, bool tight, bool started) {
        if (pos == (int)s.size()) return 1;   // not started = the number 0
        if (!tight && started && seen[pos][last + 1]) return memo[pos][last + 1];

        int hi = tight ? s[pos] - '0' : 9;
        long long total = 0;
        for (int d = 0; d <= hi; ++d) {
            if (started && d == last) continue;          // adjacent equal -> reject
            bool nStarted = started || d != 0;
            int  nLast    = nStarted ? d : -1;
            total += go(pos + 1, nLast, tight && d == hi, nStarted);
        }
        if (!tight && started) { seen[pos][last + 1] = true; memo[pos][last + 1] = total; }
        return total;
    }

    long long countUpTo(long long x) {
        if (x < 0) return 0;
        s = to_string(x);
        memo.assign(s.size(), {});
        seen.assign(s.size(), {});
        return go(0, -1, true, false);
    }
};

long long countInRange(long long L, long long R) {
    DigitDP a, b;
    return a.countUpTo(R) - b.countUpTo(L - 1);
}
```

### Why `tight` matters

```
  X = 352,  building digits left to right:

  pos=0, tight=true  -> d may be 0,1,2,3
          d=3  -> still tight (prefix "3" == "3")
          d<3  -> tight becomes FALSE, every later digit is free 0..9

  pos=1, tight=true (prefix "3") -> d may be 0..5
          d=5  -> still tight
          d<5  -> free thereafter

  Only ONE path stays tight at each level -> O(len) tight states total,
  so caching them buys nothing; caching the free states is the whole win.
```

**Complexity:** O(digits · states · 10). For a 64-bit bound with a 10-value `extra`, that is ~2000 operations — effectively instant.

**Gotcha:** `started` is not optional. Without it, the number `7` is processed as `0000007` and a "no equal adjacent digits" check falsely rejects it because of the leading zero run.

---

## 14. Converting Top-Down to Bottom-Up Mechanically

A five-step procedure that works for any finite-state DP.

| Step | Action |
|---|---|
| 1 | Enumerate the memo key's dimensions and their ranges → declare the table with exactly those dimensions |
| 2 | Translate each recursion base case into a direct table initialization |
| 3 | Determine the dependency direction: if `solve(i)` calls `solve(i-1)`, iterate `i` ascending; if it calls `solve(i+1)`, iterate descending |
| 4 | Replace every recursive call `solve(args)` with a table read `dp[args]` |
| 5 | The return value of `solve(initial_args)` becomes `dp[initial_args]` |

### Side-by-side

```cpp
// --- TOP-DOWN ---
int go(int i, int w) {
    if (i == n) return 0;                        // base
    if (memo[i][w] != -1) return memo[i][w];
    int r = go(i + 1, w);                        // calls i+1 -> iterate i DESCENDING
    if (wt[i] <= w) r = max(r, val[i] + go(i + 1, w - wt[i]));
    return memo[i][w] = r;
}
// answer: go(0, W)

// --- BOTTOM-UP (same indices, same transitions) ---
vector<vector<int>> dp(n + 1, vector<int>(W + 1, 0));   // step 1 + base case i==n is 0
for (int i = n - 1; i >= 0; --i)                        // step 3: descending
    for (int w = 0; w <= W; ++w) {
        dp[i][w] = dp[i + 1][w];                        // step 4
        if (wt[i] <= w) dp[i][w] = max(dp[i][w], val[i] + dp[i + 1][w - wt[i]]);
    }
// answer: dp[0][W]                                     // step 5
```

**Direction cheat table:**

| Recursion calls | Bottom-up loop |
|---|---|
| `solve(i-1)` | `for (i = 1; i <= n; ++i)` |
| `solve(i+1)` | `for (i = n-1; i >= 0; --i)` |
| `solve(l, k)` and `solve(k+1, r)` | `for (len = 2..n) for (l = ...)` |
| `solve(mask \| bit)` | `for (mask = 0; mask < (1<<n); ++mask)` |
| `solve(child)` in a tree | Reverse BFS order, or post-order DFS |

**Interview signal:** Writing top-down first for correctness, then stating "and this converts to bottom-up by iterating `i` descending, which lets me drop to O(W) space" — correctness first, optimization second, both articulated.

---

## 15. Reference Table — 14 Classic DP Problems

| Problem | State | Transition | Base case | Complexity |
|---|---|---|---|---|
| Climbing stairs | `dp[i]` = ways to reach step i | `dp[i] = dp[i-1] + dp[i-2]` | `dp[0]=dp[1]=1` | O(n) / O(1) |
| House robber (linear) | `dp[i]` = max loot from first i houses | `dp[i] = max(dp[i-1], dp[i-2]+a[i])` | `dp[0]=0, dp[1]=a[0]` | O(n) / O(1) |
| 0/1 knapsack | `dp[i][w]` = max value, first i items, weight ≤ w | `max(dp[i-1][w], v[i]+dp[i-1][w-wt[i]])` | `dp[0][*]=0` | O(nW) / O(W) |
| Unbounded knapsack | `dp[w]` = max value at capacity w | `max over i of v[i]+dp[w-wt[i]]` | `dp[0]=0` | O(nW) / O(W) |
| Coin change (min) | `dp[a]` = min coins for amount a | `min over c of dp[a-c]+1` | `dp[0]=0`, else ∞ | O(nA) / O(A) |
| Coin change (count) | `dp[a]` = combinations making a | `dp[a] += dp[a-c]`, coins outer | `dp[0]=1` | O(nA) / O(A) |
| LIS | `tails[k]` = min tail of length-k+1 IS | binary-search insert | `tails` empty | O(n log n) / O(n) |
| LCS | `dp[i][j]` = LCS of prefixes | match: `dp[i-1][j-1]+1`; else `max(up,left)` | row/col 0 = 0 | O(nm) / O(m) |
| Edit distance | `dp[i][j]` = ops to convert a[0..i) → b[0..j) | match: diag; else `1+min(diag,up,left)` | `dp[i][0]=i, dp[0][j]=j` | O(nm) / O(m) |
| Longest palindromic subseq | `dp[l][r]` = LPS in s[l..r] | match: `dp[l+1][r-1]+2`; else `max(dp[l+1][r], dp[l][r-1])` | `dp[i][i]=1` | O(n²) / O(n) |
| Matrix chain | `dp[l][r]` = min mults for A_l..A_r | `min over k: dp[l][k]+dp[k+1][r]+p[l-1]p[k]p[r]` | `dp[i][i]=0` | O(n³) / O(n²) |
| Burst balloons | `dp[l][r]` = max coins strictly inside (l,r) | `max over k: dp[l][k]+dp[k][r]+a[l]a[k]a[r]` | `dp[i][i+1]=0` | O(n³) / O(n²) |
| Tree diameter | `h[u]` = height of subtree u | `h[u]=1+max(h[child])`; answer `top1+top2` | leaf `h=0` | O(n) / O(h) |
| TSP (bitmask) | `dp[mask][i]` = min cost visiting mask, at i | `dp[mask\|1<<j][j] = dp[mask][i]+c[i][j]` | `dp[1][0]=0` | O(2ⁿn²) / O(2ⁿn) |
| Stock with k transactions | `dp[t][i][hold]` | buy/sell/hold at day i | `dp[0][*][0]=0` | O(nk) / O(k) |
| Digit DP (count in range) | `dp[pos][tight][started][extra]` | iterate digit 0..hi | `pos==len` → validity | O(len·S·10) |

> **Key insight:** Every row of this table is the same four-part answer — state, transition, base case, complexity. Rehearse producing those four lines for any new problem *before* writing code; it is both the correctness check and the interview script.

**Gotcha:** The most common DP interview failure is not a wrong recurrence — it is an underspecified state that silently conflates two situations (e.g. forgetting the `hold` dimension in stock problems, or `started` in digit DP). When the recurrence "looks right" but the answer is off, suspect a missing state dimension before suspecting the transition.
