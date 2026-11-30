# Deep Dive: Binary Search Patterns

Binary search is over-represented in FAANG interviews and under-executed by candidates. The algorithm is four lines; the bugs are in the boundary semantics. This file fixes the semantics once and then applies them mechanically.

---

## 1. The Real Abstraction

Binary search is not "search a sorted array". It is:

> **Key insight:** Binary search finds the boundary of a **monotonic predicate** over an ordered search space. If there exists a predicate `P(x)` whose values over the space look like `F F F T T T`, binary search locates the first `T` in O(log n) probes. The array being sorted is just the most common way to obtain such a predicate.

| Element | Question to answer before writing code |
|---|---|
| **Search space** | What are `lo` and `hi`, and is the space inclusive or half-open? |
| **Predicate** | What boolean `P(x)` am I evaluating, written as a complete sentence? |
| **Monotonicity** | Is `P` guaranteed `F…F T…T` (or `T…T F…F`)? Prove it, do not assume it. |
| **Target** | Last `F` or first `T`? |
| **Return** | Is `lo` the answer, or `lo - 1`, or an index into the original array? |

Writing those five lines down before coding eliminates essentially every binary search bug.

---

## 2. The Two Templates, and Why They Differ

### Template A — `while (lo < hi)`, half-open, boundary-finding

```cpp
// Finds the smallest x in [lo, hi) with pred(x) == true.
// Requires: pred is monotone F...F T...T over [lo, hi).
// Returns hi if no such x exists.
int findFirstTrue(int lo, int hi, const function<bool(int)>& pred) {
    while (lo < hi) {
        int mid = lo + (hi - lo) / 2;      // floor; mid is always in [lo, hi)
        if (pred(mid)) hi = mid;           // mid may be the answer -> KEEP it
        else           lo = mid + 1;       // mid is definitely not -> DISCARD it
    }
    return lo;                             // lo == hi, the boundary
}
```

**Invariant:** the answer is always in `[lo, hi]`. `lo` is never known to satisfy `pred`; `hi` always does (or is the sentinel past the end). The loop shrinks the range strictly every iteration, because `mid < hi` always holds with floor division.

### Template B — `while (lo <= hi)`, closed, exact-match

```cpp
// Classic exact search. Returns the index of target, or -1.
int findExact(const vector<int>& a, int target) {
    int lo = 0, hi = static_cast<int>(a.size()) - 1;    // CLOSED range
    while (lo <= hi) {                                   // note <=
        int mid = lo + (hi - lo) / 2;
        if (a[mid] == target) return mid;
        if (a[mid] < target) lo = mid + 1;
        else                 hi = mid - 1;
    }
    return -1;
}
```

**Invariant:** the answer, if present, is in the closed range `[lo, hi]`. The loop exits when the range is empty (`lo > hi`).

### Why the variants differ

| | Template A `lo < hi` | Template B `lo <= hi` |
|---|---|---|
| Range semantics | Half-open `[lo, hi)` | Closed `[lo, hi]` |
| Initial `hi` | `n` (one past the end) | `n - 1` |
| Updates | `hi = mid` / `lo = mid + 1` | `hi = mid - 1` / `lo = mid + 1` |
| Exit condition | `lo == hi` | `lo == hi + 1` |
| Answer after loop | `lo` (= `hi`) | `lo` is the insertion point; `hi` is the last `F` |
| Early return on exact hit | No | Yes |
| Natural for | First/last satisfying a predicate, answer-space search | "Is `target` present?" |
| Infinite-loop risk | Only if you write `hi = mid` with `lo = mid` | Low — range always shrinks by ≥ 1 |

> **Key insight:** Mixing them is the bug. `while (lo < hi)` with `hi = mid - 1` can skip the answer. `while (lo <= hi)` with `hi = mid` loops forever when `lo == hi`. Pick one template and keep its update rules intact.

### The `mid` rounding trap

```cpp
int mid = lo + (hi - lo) / 2;      // floor  -> use with  lo = mid + 1
int mid = lo + (hi - lo + 1) / 2;  // ceil   -> use with  hi = mid - 1
```

If a loop ever writes `lo = mid` (keeping `mid` as a candidate on the lower side), floor division makes `mid == lo` when `hi == lo + 1`, and the loop never terminates. Ceiling `mid` is the fix.

```
  lo=3, hi=4, floor mid = 3 + (4-3)/2 = 3
      if pred fails and we set lo = mid = 3  -> state unchanged -> INFINITE LOOP
  lo=3, hi=4, ceil  mid = 3 + (4-3+1)/2 = 4
      lo = mid = 4 -> loop ends. Correct.
```

**Gotcha:** `(lo + hi) / 2` overflows `int` when `lo + hi > 2³¹ − 1`. This is a real, shipped bug (it existed in `java.util.Arrays.binarySearch` for nine years). Always write `lo + (hi - lo) / 2`.

**Interview signal:** Writing `lo + (hi - lo) / 2` unprompted and briefly naming the overflow reason.

---

## 3. `lower_bound` / `upper_bound` Exact Semantics

| Call | Returns the first position where | Equivalent predicate |
|---|---|---|
| `lower_bound(b, e, x)` | `*it >= x` | first `T` of `a[i] >= x` |
| `upper_bound(b, e, x)` | `*it > x` | first `T` of `a[i] > x` |
| `equal_range(b, e, x)` | `{lower_bound, upper_bound}` | the whole run of `x` |

```cpp
// Hand-rolled, matching STL semantics exactly.
int lowerBound(const vector<int>& a, int x) {        // first index with a[i] >= x
    int lo = 0, hi = a.size();
    while (lo < hi) {
        int mid = lo + (hi - lo) / 2;
        if (a[mid] >= x) hi = mid; else lo = mid + 1;
    }
    return lo;                                        // a.size() if all < x
}

int upperBound(const vector<int>& a, int x) {        // first index with a[i] > x
    int lo = 0, hi = a.size();
    while (lo < hi) {
        int mid = lo + (hi - lo) / 2;
        if (a[mid] > x) hi = mid; else lo = mid + 1;
    }
    return lo;
}
```

### Derived queries

| Query | Expression |
|---|---|
| Does `x` exist? | `auto it = lower_bound(b, e, x); it != e && *it == x` |
| Count of `x` | `upper_bound(b,e,x) - lower_bound(b,e,x)` |
| First element `> x` | `upper_bound(b, e, x)` |
| Last element `< x` | `lower_bound(b,e,x) - 1` (check `!= b` first) |
| Last element `<= x` | `upper_bound(b,e,x) - 1` (check `!= b` first) |
| Insertion point keeping sorted order | `upper_bound` (stable, after equals) or `lower_bound` (before equals) |
| Number of elements `< x` | `lower_bound(b,e,x) - b` |
| Number of elements `<= x` | `upper_bound(b,e,x) - b` |

```
  a = [1, 3, 3, 3, 5, 7]           indices 0  1  2  3  4  5

  lower_bound(3) -> index 1   (first >= 3)
  upper_bound(3) -> index 4   (first >  3)
  count of 3     -> 4 - 1 = 3
  lower_bound(4) -> index 4   (first >= 4 is the 5)
  upper_bound(4) -> index 4   (same: no element equals 4)
  lower_bound(0) -> index 0
  lower_bound(9) -> index 6   == a.size(), i.e. end()
```

**Gotcha:** `lower_bound` on `std::list` or any non-random-access iterator still performs O(log n) *comparisons* but O(n) *iterator advances* — total O(n). Use the member functions `std::map::lower_bound` / `std::set::lower_bound` for tree containers; the free function on a `set`'s iterators is O(n).

**Gotcha:** `lower_bound` with a custom comparator requires the range to be partitioned with respect to *that same* comparator. Passing `greater<int>{}` to search a descending-sorted array works; forgetting it silently returns garbage with no error.

---

## 4. Rotated Sorted Array

A rotated sorted array is not globally monotonic, but **at least one half of any split is**. That is enough.

```cpp
// Distinct elements. Returns the index of target, or -1.
int searchRotated(const vector<int>& a, int target) {
    int lo = 0, hi = static_cast<int>(a.size()) - 1;
    while (lo <= hi) {
        int mid = lo + (hi - lo) / 2;
        if (a[mid] == target) return mid;
        if (a[lo] <= a[mid]) {                      // left half [lo, mid] is sorted
            if (a[lo] <= target && target < a[mid]) hi = mid - 1;
            else                                    lo = mid + 1;
        } else {                                    // right half [mid, hi] is sorted
            if (a[mid] < target && target <= a[hi]) lo = mid + 1;
            else                                    hi = mid - 1;
        }
    }
    return -1;
}
```

### Finding the rotation pivot (minimum element)

```cpp
// Distinct elements. Returns the index of the smallest element.
int findMinRotated(const vector<int>& a) {
    int lo = 0, hi = static_cast<int>(a.size()) - 1;
    while (lo < hi) {
        int mid = lo + (hi - lo) / 2;
        if (a[mid] > a[hi]) lo = mid + 1;           // min is strictly right of mid
        else                hi = mid;               // mid could BE the min
    }
    return lo;
}
```

The predicate here is `P(i) := a[i] <= a[n-1]`, which is monotone `F…F T…T` on a rotated array. Comparing against `a[hi]` rather than `a[lo]` is deliberate: comparing against `a[lo]` fails on a non-rotated array because `a[mid] > a[lo]` is true throughout.

### With duplicates

```cpp
// Duplicates allowed. Worst case degrades to O(n).
bool searchRotatedDup(const vector<int>& a, int target) {
    int lo = 0, hi = static_cast<int>(a.size()) - 1;
    while (lo <= hi) {
        int mid = lo + (hi - lo) / 2;
        if (a[mid] == target) return true;
        if (a[lo] == a[mid] && a[mid] == a[hi]) { ++lo; --hi; continue; }  // ambiguous
        if (a[lo] <= a[mid]) {
            if (a[lo] <= target && target < a[mid]) hi = mid - 1; else lo = mid + 1;
        } else {
            if (a[mid] < target && target <= a[hi]) lo = mid + 1; else hi = mid - 1;
        }
    }
    return false;
}
```

> **Key insight:** With duplicates, `a[lo] == a[mid] == a[hi]` gives zero information about which side is sorted, so no sublinear bound is possible. `[1,1,1,1,0,1,1]` forces an O(n) scan in the worst case. Say this out loud — it is the expected observation.

**Interview signal:** Explicitly asking "are the elements distinct?" before writing rotated-array code. The answer changes the achievable complexity.

---

## 5. Binary Search on the Answer Space

The highest-value pattern. Trigger phrases: *"minimize the maximum"*, *"maximize the minimum"*, *"smallest capacity/speed/size such that…"*, *"can we do it in X?"*.

### The recipe

| Step | Action |
|---|---|
| 1 | Identify the quantity being minimized/maximized — that is the search variable `x` |
| 2 | Write `feasible(x)` — a greedy or linear check answering "is `x` achievable?" |
| 3 | Prove monotonicity: if `x` works, does `x + 1` necessarily work? (For minimization, yes.) |
| 4 | Bound the space: `lo` = weakest plausible value, `hi` = trivially sufficient value |
| 5 | Run Template A; the returned `lo` is the first feasible `x` |

Complexity is `O(cost(feasible) · log(hi − lo))`.

---

### Worked example 1 — Capacity to ship packages within D days

Given package weights in fixed order and D days, find the minimum ship capacity.

- **Search variable:** capacity `c`.
- **Predicate:** `feasible(c)` = "packages can be shipped in ≤ D days with capacity `c`".
- **Monotonicity:** a larger capacity can always replicate a smaller capacity's schedule, so `F…F T…T`. ✔
- **Bounds:** `lo = max(weights)` (must fit the heaviest single package), `hi = sum(weights)` (one day).

```cpp
int shipWithinDays(const vector<int>& weights, int days) {
    auto feasible = [&](long long cap) {
        int used = 1;
        long long cur = 0;
        for (int w : weights) {
            if (cur + w > cap) { ++used; cur = 0; }   // start a new day
            cur += w;
        }
        return used <= days;
    };
    long long lo = *max_element(weights.begin(), weights.end());
    long long hi = accumulate(weights.begin(), weights.end(), 0LL);
    while (lo < hi) {
        long long mid = lo + (hi - lo) / 2;
        if (feasible(mid)) hi = mid; else lo = mid + 1;
    }
    return static_cast<int>(lo);
}
```

#### ASCII pointer trace

`weights = [1,2,3,4,5,6,7,8,9,10]`, `days = 5`. `lo = 10`, `hi = 55`, answer = 15.

```
  search space:  10 ........................................ 55
  predicate:     F F F F F T T T T T T T T T T T T ...
                           ^ first T at 15

 iter  lo   hi   mid  feasible(mid)?                       action
 ----  ---  ---  ---  -----------------------------------  --------------
  1    10   55   32   splits -> 2 days  (<=5)   TRUE        hi = 32
  2    10   32   21   splits -> 3 days  (<=5)   TRUE        hi = 21
  3    10   21   15   [1..5][6,7][8][9][10] = 5 days TRUE   hi = 15
  4    10   15   12   [1,2,3,4][5,6][7][8][9][10]  6d FALSE lo = 13
  5    13   15   14   [1,2,3,4][5,6][7][8][9][10]  6d FALSE lo = 15
  6    15   15   --   lo == hi -> exit

  pointer movement:
      10 ----------------------------------------------- 55
      10 ------------------------- 32
      10 ------------- 21
      10 ------ 15
             13 -- 15
                15 =  answer
```

Five `feasible` calls instead of 46 linear probes: `log2(45) ≈ 5.5`.

**Complexity:** O(n log(sum − max)).

---

### Worked example 2 — Split array largest sum

Split an array into `k` non-empty contiguous subarrays, minimizing the largest subarray sum. Structurally identical to the shipping problem — the same `feasible` with `days → k`.

```cpp
int splitArray(const vector<int>& nums, int k) {
    auto feasible = [&](long long maxSum) {
        int parts = 1;
        long long cur = 0;
        for (int x : nums) {
            if (cur + x > maxSum) { ++parts; cur = x; }
            else                    cur += x;
        }
        return parts <= k;
    };
    long long lo = *max_element(nums.begin(), nums.end());
    long long hi = accumulate(nums.begin(), nums.end(), 0LL);
    while (lo < hi) {
        long long mid = lo + (hi - lo) / 2;
        if (feasible(mid)) hi = mid; else lo = mid + 1;
    }
    return static_cast<int>(lo);
}
```

The DP alternative is `dp[i][j]` = min largest sum splitting the first `i` elements into `j` parts, at O(n²k). Binary search on the answer is O(n log(sum)) — a decisive improvement, and the expected answer.

---

### Worked example 3 — Koko eating bananas

Piles of bananas, `h` hours, eating speed `k` per hour (one pile at a time, partial hour wasted). Minimize `k`.

```cpp
int minEatingSpeed(const vector<int>& piles, int h) {
    auto hoursNeeded = [&](long long k) {
        long long total = 0;
        for (int p : piles) total += (p + k - 1) / k;     // ceil division
        return total;
    };
    long long lo = 1;
    long long hi = *max_element(piles.begin(), piles.end());
    while (lo < hi) {
        long long mid = lo + (hi - lo) / 2;
        if (hoursNeeded(mid) <= h) hi = mid; else lo = mid + 1;
    }
    return static_cast<int>(lo);
}
```

- **Why `hi = max(piles)`** — any speed above the largest pile still costs exactly one hour per pile, so larger values cannot help.
- **Why `lo = 1`** — speed 0 is meaningless and would divide by zero.
- **Ceil division** — `(p + k - 1) / k`, never `ceil(double(p)/k)`; floating point breaks at large values.

---

### Answer-space problem catalogue

| Problem | Search variable | `feasible(x)` |
|---|---|---|
| Ship packages in D days | Capacity | Greedy day packing ≤ D |
| Split array largest sum | Max subarray sum | Greedy partition count ≤ k |
| Koko eating bananas | Speed | `Σ ceil(pᵢ/x) ≤ h` |
| Minimum days to make m bouquets | Day | Count consecutive-bloomed runs ≥ m |
| Aggressive cows / max min distance | Distance | Greedy placement fits ≥ c cows |
| Magnetic force between balls | Distance | Same greedy placement |
| Kth smallest in a sorted matrix | Value | `count(≤ x) >= k` |
| Kth smallest pair distance | Distance | Two-pointer count of pairs ≤ x |
| Median of two sorted arrays | Partition index | Left partition sizes/values valid |
| Minimum time to complete trips | Time | `Σ floor(t/busᵢ) >= trips` |
| Smallest divisor given a threshold | Divisor | `Σ ceil(aᵢ/x) <= threshold` |
| Max average subarray of length ≥ k | Average (float) | Prefix sums of `aᵢ − x` have a valid positive window |

> **Key insight:** When the direction flips to "maximize the minimum", the predicate becomes `T…T F…F`. Either find the last `T` (use ceil `mid` with `lo = mid`), or negate the predicate and reuse the first-`T` template. The second option reuses tested code and is safer under time pressure.

**Gotcha:** `feasible` must be a *total* function over `[lo, hi]`. If `feasible(0)` divides by zero or `feasible(hi)` overflows, the search crashes on an input it should never have probed. Set bounds so every probed value is legal.

---

## 6. Searching a 2-D Sorted Matrix

Two distinct problems, routinely conflated.

### Case A — fully sorted when flattened (row-major, each row starts after the previous ends)

Treat the matrix as a single sorted array of length `m·n`.

```cpp
bool searchMatrixFlat(const vector<vector<int>>& mat, int target) {
    if (mat.empty() || mat[0].empty()) return false;
    int m = mat.size(), n = mat[0].size();
    int lo = 0, hi = m * n - 1;
    while (lo <= hi) {
        int mid = lo + (hi - lo) / 2;
        int val = mat[mid / n][mid % n];              // index -> (row, col)
        if (val == target) return true;
        if (val < target) lo = mid + 1; else hi = mid - 1;
    }
    return false;
}
```

**Complexity:** O(log(m·n)).

### Case B — rows sorted and columns sorted, but rows do not chain

```cpp
// Staircase search from the top-right corner.
bool searchMatrixStaircase(const vector<vector<int>>& mat, int target) {
    if (mat.empty() || mat[0].empty()) return false;
    int r = 0, c = static_cast<int>(mat[0].size()) - 1;
    while (r < static_cast<int>(mat.size()) && c >= 0) {
        if (mat[r][c] == target) return true;
        if (mat[r][c] > target) --c;                  // whole column below is larger
        else                    ++r;                  // whole row left is smaller
    }
    return false;
}
```

```
  Matrix (rows and cols sorted), target = 5, start top-right:

        1   4   7  11  15
        2   5   8  12  19
        3   6   9  16  22
       10  13  14  17  24
       18  21  23  26  30

   start (0,4)=15 > 5  -> c=3
         (0,3)=11 > 5  -> c=2
         (0,2)= 7 > 5  -> c=1
         (0,1)= 4 < 5  -> r=1
         (1,1)= 5 == 5 -> FOUND after 5 probes
```

**Complexity:** O(m + n). Binary search per row would be O(m log n) — worse when m ≈ n, and the staircase is simpler.

**Gotcha:** The top-right (or bottom-left) corner is the only valid start. From the top-left, both "move right" and "move down" increase the value, so there is no decision rule that eliminates a row or column.

---

## 7. Floating-Point Binary Search

```cpp
// Fixed iteration count: deterministic, no termination surprises.
// pred is monotone false...true on [lo, hi]; returns the boundary.
double findFirstTrueReal(double lo, double hi, const function<bool(double)>& pred) {
    for (int iter = 0; iter < 100; ++iter) {          // 100 halvings exhaust a double
        double mid = lo + (hi - lo) / 2;
        if (pred(mid)) hi = mid;                      // mid may be the boundary
        else           lo = mid;                      // boundary is strictly above
    }
    return hi;
}

// Mirror image: pred is monotone true...false; returns the last true value.
double findLastTrueReal(double lo, double hi, const function<bool(double)>& pred) {
    for (int iter = 0; iter < 100; ++iter) {
        double mid = lo + (hi - lo) / 2;
        if (pred(mid)) lo = mid; else hi = mid;
    }
    return lo;
}
```

| Termination style | Form | Risk |
|---|---|---|
| **Fixed iterations** | `for (int i = 0; i < 100; ++i)` | None — always terminates; 100 halvings exhaust a `double`'s 52-bit mantissa |
| Absolute epsilon | `while (hi - lo > 1e-9)` | Infinite loop when `lo`,`hi` ≈ 10⁹ and `1e-9` is below representable spacing |
| Relative epsilon | `while (hi - lo > 1e-9 * max(1.0, abs(lo)))` | Safe, but more code than the fixed loop |

### Iteration count arithmetic

| Range | Target absolute precision | Iterations needed |
|---|---|---|
| `[0, 1]` | 10⁻⁹ | `log2(10⁹)` ≈ 30 |
| `[0, 10⁶]` | 10⁻⁶ | `log2(10¹²)` ≈ 40 |
| `[0, 10⁹]` | 10⁻⁹ | `log2(10¹⁸)` ≈ 60 |
| Any `double` range | Machine precision | ~100 (safe universal choice) |

> **Key insight:** Use a fixed iteration count, always. 100 iterations costs 100 predicate calls — negligible — and removes the entire class of "epsilon smaller than the float spacing at this magnitude" infinite loops.

### Worked example — maximum average subarray of length ≥ k

```cpp
// Binary search on the answer average. pred(x): exists a subarray of length >= k
// whose average is >= x, i.e. sum of (a[i] - x) over it is >= 0.
double findMaxAverage(const vector<int>& a, int k) {
    double lo = *min_element(a.begin(), a.end());
    double hi = *max_element(a.begin(), a.end());
    auto feasible = [&](double x) {
        double sum = 0, prevMin = 0;
        for (int i = 0; i < k; ++i) sum += a[i] - x;
        if (sum >= 0) return true;
        double window = 0;
        for (size_t i = k; i < a.size(); ++i) {
            sum    += a[i] - x;
            window += a[i - k] - x;
            prevMin = min(prevMin, window);
            if (sum - prevMin >= 0) return true;
        }
        return false;
    };
    for (int iter = 0; iter < 100; ++iter) {
        double mid = lo + (hi - lo) / 2;
        if (feasible(mid)) lo = mid; else hi = mid;    // maximizing -> keep mid on lo
    }
    return lo;
}
```

**Gotcha:** Never compare floating-point values with `==` in the predicate, and never let the predicate's internal arithmetic accumulate error proportional to `n` without accounting for it. Prefer integer arithmetic whenever the answer can be scaled to an integer — binary searching over `x * 10⁶` as an integer sidesteps the entire problem.

---

## 8. Correctness Checklist

| Check | Why |
|---|---|
| Is the predicate genuinely monotone over the whole search space? | Non-monotone predicate → binary search returns an arbitrary boundary |
| Is `mid` computed as `lo + (hi - lo) / 2`? | Overflow |
| Does the range strictly shrink every iteration? | Infinite loop |
| If any branch writes `lo = mid`, is `mid` ceil-rounded? | Infinite loop at `hi == lo + 1` |
| Does `lo` start at the smallest legal value and `hi` at a provably sufficient one? | Answer outside the range is unreachable |
| Is the no-answer case handled (`lo == n`, or returning `-1`)? | Out-of-bounds read |
| Does the returned value need `-1` adjustment (last `T` vs first `T`)? | Off-by-one |
| For floats: fixed iteration count? | Non-termination |
| Are `n == 0` and `n == 1` correct? | Empty-range crash |
| Does `feasible` ever overflow at `hi`? | UB at the largest probe |

### Manual verification protocol

Run the code by hand on exactly these three inputs before declaring it done:

| Input | Expected behaviour |
|---|---|
| Size 0 | Returns the not-found value without indexing |
| Size 1, element matches | Returns index 0 |
| Size 2, answer at each position in turn | Catches every off-by-one and infinite loop |

The two-element case is the single highest-yield test: almost every binary search bug manifests at `hi - lo == 1`.

**Interview signal:** Dry-running your own binary search on a two-element array, out loud, before the interviewer asks. It takes twenty seconds and demonstrates exactly the discipline the question is probing for.
