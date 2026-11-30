# Deep Dive: Backtracking and Combinatorics

Backtracking is DFS over an implicit decision tree with an explicit **undo**. Once you see every enumeration problem as "choose → recurse → un-choose", the entire category collapses into one template with three parameter variations.

> **Key insight:** there are only three shapes — subsets (2ⁿ), permutations (n!), combinations (C(n,k)). Every backtracking interview question is one of these with a constraint bolted on. Identify the shape in the first 30 seconds and the code writes itself.

---

## The Mental Model

```
nums = [1,2,3], build subsets

                          []
            /             |            \
         [1]             [2]           [3]        <- start = i+1 each level
        /    \            |
    [1,2]   [1,3]       [2,3]
      |
   [1,2,3]

Each node = a state of `path`.
Each edge = a decision (append nums[i]).
Descending  = make the choice.
Returning   = UNDO the choice (path.pop_back()).
```

- **The path is shared mutable state** — one vector reused across the whole tree. That is why the undo is mandatory and why the structure is O(depth) memory, not O(nodes).
- **"Record" points differ by shape** — subsets record at *every* node; permutations and fixed-k combinations record only at **leaves**.
- **The loop bound encodes the shape** — `i = start..n` with `start = i+1` gives subsets/combinations; `i = 0..n` with a `used[]` array gives permutations.

### Universal template

```cpp
#include <vector>

template <typename State, typename Choices, typename Record>
void backtrack(State& path, int start, const Choices& choices, Record record) {
    record(path);                       // or: if (isLeaf(path)) record(path);
    for (int i = start; i < static_cast<int>(choices.size()); ++i) {
        if (!isValid(path, choices[i])) continue;   // pruning / dedup
        path.push_back(choices[i]);                 // choose
        backtrack(path, i + 1, choices, record);    // explore
        path.pop_back();                            // UN-choose
    }
}
```

In real answers write it concretely, not as a template — the generic form is for your head, not the whiteboard.

**Interview signal:** saying "this is a decision tree; I'll push, recurse, pop" *before* writing code tells the interviewer you have a model, not a memorised snippet.

---

## Shape 1 — Subsets (2ⁿ)

Each element is independently in or out. The tree has 2ⁿ leaves and 2ⁿ nodes total.

```cpp
#include <vector>

void subsetsDfs(const std::vector<int>& nums, int start,
                std::vector<int>& path, std::vector<std::vector<int>>& out) {
    out.push_back(path);                       // every node is an answer
    for (int i = start; i < static_cast<int>(nums.size()); ++i) {
        path.push_back(nums[i]);
        subsetsDfs(nums, i + 1, path, out);
        path.pop_back();
    }
}

std::vector<std::vector<int>> subsets(const std::vector<int>& nums) {
    std::vector<std::vector<int>> out;
    std::vector<int> path;
    out.reserve(1u << nums.size());
    subsetsDfs(nums, 0, path, out);
    return out;
}
```

**Bitmask alternative** — for n ≤ 20, iterate `mask` from 0 to 2ⁿ-1 and read bits. Same complexity, no recursion, and it is the natural bridge to bitmask DP (see `bit-manipulation-and-bitmask-dp.deep-dive.md`).

```cpp
#include <vector>

std::vector<std::vector<int>> subsetsIterative(const std::vector<int>& nums) {
    int n = static_cast<int>(nums.size());
    std::vector<std::vector<int>> out;
    out.reserve(1u << n);
    for (int mask = 0; mask < (1 << n); ++mask) {
        std::vector<int> cur;
        for (int i = 0; i < n; ++i)
            if (mask & (1 << i)) cur.push_back(nums[i]);
        out.push_back(std::move(cur));
    }
    return out;
}
```

| Metric | Value |
|---|---|
| Time | O(n · 2ⁿ) — 2ⁿ subsets, O(n) to copy each |
| Recursion depth | O(n) |
| Output space | O(n · 2ⁿ) |
| Working space | O(n) excluding output |

**Gotcha:** the time is **not** O(2ⁿ). Copying each subset into the output costs O(n). Stating O(2ⁿ) when the function materialises all subsets is a precision miss interviewers notice.

---

## Shape 2 — Permutations (n!)

Order matters, every element used exactly once. n! leaves.

```cpp
#include <vector>

void permuteDfs(std::vector<int>& nums, int k,
                std::vector<std::vector<int>>& out) {
    if (k == static_cast<int>(nums.size())) { out.push_back(nums); return; }
    for (int i = k; i < static_cast<int>(nums.size()); ++i) {
        std::swap(nums[k], nums[i]);          // choose nums[i] for position k
        permuteDfs(nums, k + 1, out);
        std::swap(nums[k], nums[i]);          // undo
    }
}

std::vector<std::vector<int>> permute(std::vector<int> nums) {
    std::vector<std::vector<int>> out;
    permuteDfs(nums, 0, out);
    return out;
}
```

The swap version uses no auxiliary array but **destroys sorted order**, which breaks the duplicate-skip trick. When duplicates exist, use the `used[]` form instead:

```cpp
#include <vector>

void permuteUsedDfs(const std::vector<int>& nums, std::vector<bool>& used,
                    std::vector<int>& path, std::vector<std::vector<int>>& out) {
    if (path.size() == nums.size()) { out.push_back(path); return; }
    for (int i = 0; i < static_cast<int>(nums.size()); ++i) {
        if (used[i]) continue;
        used[i] = true;
        path.push_back(nums[i]);
        permuteUsedDfs(nums, used, path, out);
        path.pop_back();
        used[i] = false;
    }
}
```

| Metric | Value |
|---|---|
| Time | O(n · n!) |
| Recursion depth | O(n) |
| Working space | O(n) for `path` + O(n) for `used` |
| Feasible n | ~10 (10! ≈ 3.6·10⁶); n = 12 is already 4.8·10⁸ |

---

## Shape 3 — Combinations C(n,k)

Choose k of n, order irrelevant. Identical to subsets but record only at depth k.

```cpp
#include <vector>

void combineDfs(int n, int k, int start,
                std::vector<int>& path, std::vector<std::vector<int>>& out) {
    if (static_cast<int>(path.size()) == k) { out.push_back(path); return; }
    int need = k - static_cast<int>(path.size());
    // Prune: stop when fewer than `need` candidates remain.
    for (int i = start; i <= n - need + 1; ++i) {
        path.push_back(i);
        combineDfs(n, k, i + 1, path, out);
        path.pop_back();
    }
}

std::vector<std::vector<int>> combine(int n, int k) {
    std::vector<std::vector<int>> out;
    std::vector<int> path;
    combineDfs(n, k, 1, path, out);
    return out;
}
```

- **The bound `i <= n - need + 1` is the whole optimisation.** Without it the loop runs to `n` and the recursion dies pointlessly at the base case. It does not change the asymptotic O(k·C(n,k)) but typically cuts real node visits by 2–5×.
- **Deriving it** — you need `need` more values from `[i, n]`, so you need `n - i + 1 >= need`, i.e. `i <= n - need + 1`.

**Interview signal:** writing the pruned bound unprompted and *explaining the derivation in one sentence* is a strong-hire micro-signal.

---

## Handling Duplicates — the sort + skip-adjacent trick

The duplicate problem: `[1,1,2]` naively produces `[1,2]` twice, because the two `1`s are distinct *positions* but identical *values*.

### The rule

1. **Sort** the input so equal values are adjacent.
2. At each recursion level, use each distinct value **at most once** as the choice for that position.

### For subsets / combinations: `i > start && nums[i] == nums[i-1]`

```cpp
#include <algorithm>
#include <vector>

void subsetsDupDfs(const std::vector<int>& nums, int start,
                   std::vector<int>& path, std::vector<std::vector<int>>& out) {
    out.push_back(path);
    for (int i = start; i < static_cast<int>(nums.size()); ++i) {
        if (i > start && nums[i] == nums[i - 1]) continue;   // <-- the condition
        path.push_back(nums[i]);
        subsetsDupDfs(nums, i + 1, path, out);
        path.pop_back();
    }
}

std::vector<std::vector<int>> subsetsWithDup(std::vector<int> nums) {
    std::sort(nums.begin(), nums.end());
    std::vector<std::vector<int>> out;
    std::vector<int> path;
    subsetsDupDfs(nums, 0, path, out);
    return out;
}
```

**Why `i > start` and not `i > 0`** — this is the question that gets asked, and the answer is precise:

```
nums = [1, 1, 2], consider the call with start = 1 (we already chose nums[0]=1)

  i = 1: i == start  -> condition false -> ALLOWED
         This is the *first* use of value 1 at this level.
         It extends path [1] into [1,1]. We NEED this: [1,1] is a valid subset.

  Now consider the call with start = 0 (path is empty)

  i = 0: i == start  -> allowed -> branch producing [1], [1,1], [1,2], [1,1,2]
  i = 1: i >  start and nums[1]==nums[0] -> SKIPPED
         Starting a branch with the second 1 would re-derive exactly the subsets
         the i=0 branch already produced, because the two 1s are interchangeable.
```

- **`i > 0` would be wrong** — it would also skip `i == start`, forbidding `[1,1]` entirely. You would lose legitimate answers that use a duplicate value multiple times at *different depths*.
- **The invariant being enforced** — "among equal values, consume them left to right." A branch may use `nums[i]` only if every equal value before it in this contiguous run was already consumed by an ancestor, which is exactly what `i == start` certifies.

### For permutations: `!used[i-1]`

Permutations need a different condition because `start` does not exist — every unused index is a candidate at every level.

```cpp
#include <algorithm>
#include <vector>

void permuteDupDfs(const std::vector<int>& nums, std::vector<bool>& used,
                   std::vector<int>& path, std::vector<std::vector<int>>& out) {
    if (path.size() == nums.size()) { out.push_back(path); return; }
    for (int i = 0; i < static_cast<int>(nums.size()); ++i) {
        if (used[i]) continue;
        // Skip duplicate value unless its identical predecessor is already placed.
        if (i > 0 && nums[i] == nums[i - 1] && !used[i - 1]) continue;
        used[i] = true;
        path.push_back(nums[i]);
        permuteDupDfs(nums, used, path, out);
        path.pop_back();
        used[i] = false;
    }
}

std::vector<std::vector<int>> permuteUnique(std::vector<int> nums) {
    std::sort(nums.begin(), nums.end());
    std::vector<std::vector<int>> out;
    std::vector<bool> used(nums.size(), false);
    std::vector<int> path;
    permuteDupDfs(nums, used, path, out);
    return out;
}
```

- **`!used[i-1]` enforces the same left-to-right rule** — the second `1` may only be placed if the first `1` is already in the path. This canonicalises each multiset-permutation to exactly one index ordering.
- **`used[i-1]` (without `!`) also "works"** — it produces the right *count* by a mirrored right-to-left canonical form, but it prunes later and visits more dead nodes. Prefer `!used[i-1]`.

| Shape | Dedup condition | Requires |
|---|---|---|
| Subsets / combinations | `i > start && nums[i] == nums[i-1]` | sorted input |
| Permutations | `i > 0 && nums[i] == nums[i-1] && !used[i-1]` | sorted input + `used[]` |
| Combination sum (reuse allowed) | `i > start && c[i] == c[i-1]`, recurse on `i` not `i+1` | sorted input |

**Gotcha:** a `std::set<std::vector<int>>` to dedupe at the end also produces the correct answer and is a legitimate fallback — but it costs O(n log n) per result and, more importantly, does zero pruning, so the recursion still explores the full duplicated tree. Say this out loud as the "correct but slower" option if you blank on the condition.

---

## Pruning Strategies

Pruning almost never changes the asymptotic bound (the worst case still has an exponential number of valid leaves). It changes the **number of nodes actually visited**, which is what determines whether your solution passes.

| Technique | Mechanism | Typical effect |
|---|---|---|
| **Feasibility bound** | Stop when remaining candidates < remaining slots (`i <= n - need + 1`) | 2–5× fewer nodes |
| **Sorted early exit** | Sort ascending; `break` (not `continue`) when `candidate > remaining target` | 10–100× on combination sum |
| **Constraint propagation** | Maintain O(1) occupancy sets (N-Queens diagonals, Sudoku row/col/box masks) | Turns O(n) validity checks into O(1) |
| **Most-constrained-variable (MRV)** | Pick the cell/slot with the fewest legal options next | Order-of-magnitude on Sudoku |
| **Symmetry breaking** | Fix the first queen to the left half of row 0, double the count | ~2× |
| **Memoisation on state** | Cache by canonical state when subtrees repeat | Converts backtracking to DP — the real win |

> **Key insight:** if memoisation applies, you are not in backtracking territory any more — you are in DP, and the complexity collapses from exponential to polynomial (or to 2ⁿ·poly for bitmask DP). The test is whether distinct paths can reach the *same* state. Enumeration problems ("list all subsets") have distinct states per path and cannot be memoised; counting/optimisation problems usually can.

### `break` vs `continue` — the detail that matters

```cpp
#include <vector>

// `candidates` is sorted ascending. `visit` is the recursive descent.
// WRONG for performance: keeps scanning after the first element that overflows.
void scanSlow(const std::vector<int>& candidates, int start, int remaining,
              void (*visit)(int)) {
    for (int i = start; i < static_cast<int>(candidates.size()); ++i) {
        if (candidates[i] > remaining) continue;   // every later element also overflows
        visit(i);
    }
}

// RIGHT: sorted ascending means nothing after i can fit either.
void scanFast(const std::vector<int>& candidates, int start, int remaining,
              void (*visit)(int)) {
    for (int i = start; i < static_cast<int>(candidates.size()); ++i) {
        if (candidates[i] > remaining) break;
        visit(i);
    }
}
```

**Interview signal:** "I sorted so I can `break` instead of `continue`" is a one-line remark that demonstrates you think about constant factors without being asked.

---

## Worked Problem: N-Queens

Naive validity checking is O(n) per placement. The optimisation: a queen at `(row, col)` occupies

- column `col`
- the ↘ diagonal `row - col` (constant along it), offset by `n-1` to make it non-negative
- the ↙ anti-diagonal `row + col`

Three boolean arrays make every check **O(1)**.

```
row - col (shifted by n-1)            row + col
  3 4 5 6                               0 1 2 3
  2 3 4 5                               1 2 3 4
  1 2 3 4                               2 3 4 5
  0 1 2 3                               3 4 5 6
```

```cpp
#include <string>
#include <vector>

class NQueens {
    int n;
    std::vector<int> col;      // size n
    std::vector<int> diag;     // size 2n-1, index row - col + n - 1
    std::vector<int> anti;     // size 2n-1, index row + col
    std::vector<int> queenAt;  // queenAt[row] = col
    std::vector<std::vector<std::string>> out;

    void place(int row) {
        if (row == n) { emit(); return; }
        for (int c = 0; c < n; ++c) {
            int d = row - c + n - 1, a = row + c;
            if (col[c] || diag[d] || anti[a]) continue;
            col[c] = diag[d] = anti[a] = 1;
            queenAt[row] = c;
            place(row + 1);
            col[c] = diag[d] = anti[a] = 0;      // undo all three
        }
    }

    void emit() {
        std::vector<std::string> board(n, std::string(n, '.'));
        for (int r = 0; r < n; ++r) board[r][queenAt[r]] = 'Q';
        out.push_back(std::move(board));
    }

public:
    explicit NQueens(int size)
        : n(size), col(size, 0), diag(2 * size - 1, 0),
          anti(2 * size - 1, 0), queenAt(size, 0) {}

    std::vector<std::vector<std::string>> solve() { place(0); return out; }
};
```

| Aspect | Value |
|---|---|
| Upper bound | O(n!) — one queen per row, ≤ n choices each, shrinking |
| Actual nodes (n=8) | ~2057 visited for 92 solutions |
| Per-node cost | O(1) validity check, O(n²) only when emitting |
| Space | O(n) state + O(n) recursion |

- **One queen per row by construction** — the row loop is eliminated entirely. Candidates who search all n² cells have already lost a factor of n.
- **Bitmask variant** — replace the three vectors with three `int`s and iterate `available = ~(col|diag|anti) & ((1<<n)-1)`, picking `available & -available` each step. Roughly 3× faster; see `bit-manipulation-and-bitmask-dp.deep-dive.md`.

**Gotcha:** the `+ n - 1` offset on the main diagonal. `row - col` ranges over `[-(n-1), n-1]`; indexing an array with a negative value is the single most common N-Queens bug.

---

## Worked Problem: Sudoku Solver

```cpp
#include <array>
#include <vector>

class Sudoku {
    std::vector<std::vector<char>>* g;
    std::array<int, 9> rowMask{}, colMask{}, boxMask{};

    static int boxOf(int r, int c) { return (r / 3) * 3 + c / 3; }

    void set(int r, int c, int d) {                 // d in 0..8
        (*g)[r][c] = static_cast<char>('1' + d);
        rowMask[r] |= 1 << d;
        colMask[c] |= 1 << d;
        boxMask[boxOf(r, c)] |= 1 << d;
    }
    void unset(int r, int c, int d) {
        (*g)[r][c] = '.';
        rowMask[r] &= ~(1 << d);
        colMask[c] &= ~(1 << d);
        boxMask[boxOf(r, c)] &= ~(1 << d);
    }
    int candidates(int r, int c) const {
        return ~(rowMask[r] | colMask[c] | boxMask[boxOf(r, c)]) & 0x1FF;
    }

    bool solve() {
        // MRV: pick the empty cell with the fewest candidates.
        int bestR = -1, bestC = -1, bestCount = 10, bestMask = 0;
        for (int r = 0; r < 9; ++r)
            for (int c = 0; c < 9; ++c) {
                if ((*g)[r][c] != '.') continue;
                int m = candidates(r, c);
                int k = __builtin_popcount(static_cast<unsigned>(m));
                if (k == 0) return false;            // dead end, prune now
                if (k < bestCount) { bestCount = k; bestR = r; bestC = c; bestMask = m; }
            }
        if (bestR == -1) return true;                // no empty cells -> solved

        for (int m = bestMask; m; m &= m - 1) {
            int d = __builtin_ctz(static_cast<unsigned>(m));
            set(bestR, bestC, d);
            if (solve()) return true;
            unset(bestR, bestC, d);
        }
        return false;
    }

public:
    void solveSudoku(std::vector<std::vector<char>>& board) {
        g = &board;
        rowMask.fill(0); colMask.fill(0); boxMask.fill(0);
        for (int r = 0; r < 9; ++r)
            for (int c = 0; c < 9; ++c)
                if (board[r][c] != '.') {
                    int d = board[r][c] - '1';
                    rowMask[r] |= 1 << d;
                    colMask[c] |= 1 << d;
                    boxMask[boxOf(r, c)] |= 1 << d;
                }
        solve();
    }
};
```

- **MRV is the difference between milliseconds and minutes.** Scanning for the best cell costs 81 ops per node but collapses the branching factor from ~9 to often 1–2.
- **`k == 0` is an immediate prune** — a cell with zero candidates means this branch is already dead, detected before descending.
- **Return `bool`, not `void`** — Sudoku asks for *one* solution, so you must stop at the first. Returning `void` and continuing to search is a correctness bug (it will unset the solved board on the way out).

**Interview signal:** three bitmasks + MRV + early `return false` is the "I have actually thought about this" version. The 81-cell-scan-with-O(27)-validation version is the baseline.

---

## Worked Problem: Word Search in a Grid

```cpp
#include <string>
#include <vector>

class WordSearch {
    std::vector<std::vector<char>>* board;
    const std::string* word;
    int rows = 0, cols = 0;

    bool dfs(int r, int c, int k) {
        if (k == static_cast<int>(word->size())) return true;
        if (r < 0 || r >= rows || c < 0 || c >= cols) return false;
        if ((*board)[r][c] != (*word)[k]) return false;

        char saved = (*board)[r][c];
        (*board)[r][c] = '\0';                      // mark visited in place

        static constexpr int dr[] = {1, -1, 0, 0};
        static constexpr int dc[] = {0, 0, 1, -1};
        for (int d = 0; d < 4; ++d)
            if (dfs(r + dr[d], c + dc[d], k + 1)) {
                (*board)[r][c] = saved;             // restore before early return
                return true;
            }

        (*board)[r][c] = saved;                     // undo
        return false;
    }

public:
    bool exist(std::vector<std::vector<char>>& b, const std::string& w) {
        board = &b; word = &w;
        rows = static_cast<int>(b.size());
        cols = rows ? static_cast<int>(b[0].size()) : 0;
        if (w.empty()) return true;
        for (int r = 0; r < rows; ++r)
            for (int c = 0; c < cols; ++c)
                if (dfs(r, c, 0)) return true;
        return false;
    }
};
```

- **Complexity** — O(R·C·3^L) where L = word length. After the first step only 3 directions are new (you never go back into the cell you came from, since it is marked).
- **In-place marking beats a `visited` grid** — no extra allocation, and the undo is a single assignment. The sentinel must be a character that cannot appear in the word.
- **Restore on the early-return path too.** Forgetting it leaves the board corrupted, which matters when `exist` is called repeatedly or when the caller inspects the board.
- **Word Search II** (many words) replaces the per-word scan with a **trie** over the dictionary and one DFS, pruning the instant the grid path leaves the trie. See `advanced-data-structures.deep-dive.md`.

---

## Worked Problem: Palindrome Partitioning

```cpp
#include <string>
#include <vector>

class PalindromePartition {
    std::vector<std::vector<bool>> isPal;           // isPal[i][j]
    std::vector<std::string> path;
    std::vector<std::vector<std::string>> out;
    const std::string* s = nullptr;

    void dfs(int start) {
        int n = static_cast<int>(s->size());
        if (start == n) { out.push_back(path); return; }
        for (int end = start; end < n; ++end) {
            if (!isPal[start][end]) continue;
            path.push_back(s->substr(start, end - start + 1));
            dfs(end + 1);
            path.pop_back();
        }
    }

public:
    std::vector<std::vector<std::string>> partition(const std::string& str) {
        s = &str;
        int n = static_cast<int>(str.size());
        isPal.assign(n, std::vector<bool>(n, false));
        // O(n^2) precompute: expand by increasing length so [i+1][j-1] is ready.
        for (int i = n - 1; i >= 0; --i)
            for (int j = i; j < n; ++j)
                isPal[i][j] = (str[i] == str[j]) && (j - i < 2 || isPal[i + 1][j - 1]);
        dfs(0);
        return out;
    }
};
```

- **Why precompute** — without it, each palindrome check is O(n) inside a loop inside a recursion, giving O(n·2ⁿ). The O(n²) table makes each check O(1), leaving **O(n·2ⁿ)** dominated by output copying rather than checking.
- **Loop direction matters** — `i` descending guarantees `isPal[i+1][j-1]` is already computed. Getting this backwards reads uninitialised entries.
- **The DP variant** — "minimum cuts" is the same `isPal` table plus an O(n²) DP, *not* backtracking. Recognising when the question switches from "enumerate all" to "optimise over all" is the switch from backtracking to DP.

---

## Worked Problem: Combination Sum

```cpp
#include <algorithm>
#include <vector>

// Unlimited reuse of each candidate. Candidates are distinct positives.
void combSumDfs(const std::vector<int>& c, int start, int remaining,
                std::vector<int>& path, std::vector<std::vector<int>>& out) {
    if (remaining == 0) { out.push_back(path); return; }
    for (int i = start; i < static_cast<int>(c.size()); ++i) {
        if (c[i] > remaining) break;                 // sorted -> nothing later fits
        path.push_back(c[i]);
        combSumDfs(c, i, remaining - c[i], path, out);   // `i`, not `i+1`: reuse allowed
        path.pop_back();
    }
}

std::vector<std::vector<int>> combinationSum(std::vector<int> candidates, int target) {
    std::sort(candidates.begin(), candidates.end());
    std::vector<std::vector<int>> out;
    std::vector<int> path;
    combSumDfs(candidates, 0, target, path, out);
    return out;
}

// Combination Sum II: each element usable once, input may contain duplicates.
void combSum2Dfs(const std::vector<int>& c, int start, int remaining,
                 std::vector<int>& path, std::vector<std::vector<int>>& out) {
    if (remaining == 0) { out.push_back(path); return; }
    for (int i = start; i < static_cast<int>(c.size()); ++i) {
        if (i > start && c[i] == c[i - 1]) continue;     // dedup at this level
        if (c[i] > remaining) break;
        path.push_back(c[i]);
        combSum2Dfs(c, i + 1, remaining - c[i], path, out);   // `i+1`: no reuse
        path.pop_back();
    }
}
```

| Variant | Recurse with | Dedup needed | Complexity |
|---|---|---|---|
| Combination Sum (reuse, distinct input) | `i` | no | O(n^(T/min)) |
| Combination Sum II (no reuse, dup input) | `i + 1` | `i > start && c[i]==c[i-1]` | O(2ⁿ · n) |
| Combination Sum III (k numbers from 1..9) | `i + 1` | no | O(C(9,k) · k) |

> **Key insight:** the *only* structural difference between "reuse allowed" and "use once" is whether you recurse with `i` or `i+1`. Say that sentence in the interview — it shows you see the family, not the instance.

**Gotcha:** Combination Sum with a candidate equal to 0 never terminates (`remaining` never decreases). Ask "are all candidates strictly positive?" during clarification. See `faang-interview-playbook.deep-dive.md`.

---

## Complexity Analysis of Backtracking

The universal formula:

```
Total work  ≈  (number of nodes in the decision tree)  ×  (work per node)

number of nodes  ≈  b^d        b = branching factor, d = maximum depth
work per node    =  validity check + (at leaves) cost of copying the answer
```

| Problem | b | d | Node count | Work/node | Total |
|---|---|---|---|---|---|
| Subsets | 2 | n | 2ⁿ | O(n) copy | O(n·2ⁿ) |
| Permutations | n→1 | n | n! | O(n) copy | O(n·n!) |
| Combinations C(n,k) | ≤n | k | C(n,k) | O(k) copy | O(k·C(n,k)) |
| N-Queens | ≤n | n | ≪ n! | O(1) check | O(n!) upper bound |
| Sudoku | ≤9 | ≤81 | implementation-dependent | O(1) with masks | 9^81 upper, trivially small in practice |
| Word search | 3 (after first) | L | R·C·3^L | O(1) | O(R·C·3^L) |
| Palindrome partition | ≤n | n | 2^(n-1) cut positions | O(n) copy | O(n·2ⁿ) |
| Combination sum | n | T/min | n^(T/min) | O(1) | O(n^(T/min)) |

**How to reason about it live, in order:**

1. **What is a decision?** — "for each element, in or out" → b = 2. "which element goes in slot k" → b = n-k.
2. **How deep?** — the number of decisions before a complete answer. Usually n, or k, or target/min.
3. **Multiply, then add output cost.** — `b^d` nodes, then ask whether leaves cost O(1) or O(n) to emit.
4. **State that pruning does not change the bound.** — "N-Queens is O(n!) in the worst case; the diagonal masks make each node O(1) and cut the constant hugely, but I can't claim a better asymptotic."

> **Key insight:** interviewers accept a loose upper bound stated confidently with the reasoning shown. They do not accept "it's exponential" with no b or d named. Always produce the two numbers.

---

## Shape → Template → Complexity Reference

| Problem shape | Loop form | Recurse with | Record at | Complexity |
|---|---|---|---|---|
| All subsets | `i = start..n-1` | `i + 1` | every node | O(n·2ⁿ) |
| Subsets with duplicates | same + `i>start` skip | `i + 1` | every node | O(n·2ⁿ) |
| All permutations | `i = 0..n-1` + `used[]` | depth + 1 | leaves | O(n·n!) |
| Permutations with duplicates | same + `!used[i-1]` skip | depth + 1 | leaves | O(n·n!) |
| C(n,k) | `i = start..n-need+1` | `i + 1` | depth == k | O(k·C(n,k)) |
| Partition a sequence | `end = start..n-1` | `end + 1` | `start == n` | O(n·2ⁿ) |
| Place-one-per-row (N-Queens) | `c = 0..n-1` + O(1) masks | row + 1 | `row == n` | O(n!) |
| Grid path search | 4 directions + in-place mark | neighbour | `k == len` | O(R·C·3^L) |
| Unbounded sum (reuse) | `i = start..n-1`, `break` on overflow | `i` | `remaining == 0` | O(n^(T/min)) |
| Counting, not listing | — | — | — | **switch to DP** |

**Interview signal:** the final row is the trap. If the question says "how many ways" rather than "list all ways", backtracking is almost always the wrong tool — you want DP (`dynamic-programming-mastery.deep-dive.md`) or, for n ≤ 20 over subsets, bitmask DP (`bit-manipulation-and-bitmask-dp.deep-dive.md`).

---

## Cross-references

- **When the subtree depends only on a reusable state** → memoise, see `dynamic-programming-mastery.deep-dive.md`
- **Subset enumeration over ≤20 elements with scoring** → `bit-manipulation-and-bitmask-dp.deep-dive.md`
- **Grid DFS/BFS without backtracking (connected components, flood fill)** → `graph-algorithms-mastery.deep-dive.md`
- **Trie-accelerated multi-word grid search** → `advanced-data-structures.deep-dive.md`
- **Proving that a greedy choice makes the search unnecessary** → `greedy-proofs-and-exchange-arguments.deep-dive.md`
