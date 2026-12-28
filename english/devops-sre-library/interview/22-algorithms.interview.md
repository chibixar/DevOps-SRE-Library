# Interview: Algorithms & Data Structures

Tap a question to reveal the answer. Say your answer out loud first.

Source: [`algorithms.md`](../22-algorithms/algorithms.md)

---

## Warm-up

> [!question]- 1. What is the difference between O, Ω and Θ, and between worst-case, average, amortized and expected cost?
> O is an upper bound on growth, Ω a lower bound, Θ both at once. In interviews people say "O" and usually mean Θ.
>
> The second set describes **which cost** you are bounding:
>
> | Term | Meaning | Example |
> |---|---|---|
> | Worst case | maximum over all inputs of size n | quicksort O(n²) |
> | Average case | over a distribution of inputs | quicksort on random order, O(n log n) |
> | Expected | over the algorithm's own randomness, for any input | random-pivot quicksort |
> | Amortized | per operation over a worst-case sequence | `vector::push_back` O(1) |
>
> Amortized is not probabilistic: it is a guarantee about the total of m operations. It says nothing about one call, which can still be O(n).
>
> Constants drop out of the notation but not out of reality: a cache-friendly O(n²) over a `vector` can beat a pointer-chasing O(n log n) for small n.
>
> **Follow-up:** *Is a hash map lookup O(1)?* — Expected O(1), worst case O(n) when keys collide.

> [!question]- 2. Why is `vector::push_back` amortized O(1), and when does that not help you?
> When capacity runs out, the vector allocates a geometrically larger buffer (factor 1.5 or 2, implementation-defined) and moves every element. That one call is O(n), but it happens so rarely that n pushes cost O(n) in total: with doubling, the copies are 1 + 2 + 4 + ... + n < 2n.
>
> Growth must be **multiplicative**. Growing by a fixed 100 slots gives O(n²) total.
>
> Where it matters:
>
> - **Latency-sensitive paths** — a single reallocation is a spike. Call `reserve()` if the size is known.
> - **Invalidation** — reallocation invalidates all pointers, references and iterators into the vector.
> - **Move semantics** — elements are moved during reallocation only if the move constructor is `noexcept` (or the type cannot be copied); otherwise they are copied.
>
> ```cpp
> vector<int> makeSquares(int n) {          // O(n), exactly one allocation
>     vector<int> v;
>     v.reserve(n);
>     for (int i = 0; i < n; ++i) v.push_back(i * i);
>     return v;
> }
> ```
>
> **Follow-up:** *Does `reserve` inside a loop help?* — Calling `reserve(size() + 1)` each time is harmful: it can force a reallocation per push and make the loop quadratic.

> [!question]- 3. What counts toward space complexity, and what does "in-place" mean?
> Count everything the algorithm allocates **beyond the input**, including the recursion stack. "In-place" means O(1) auxiliary space, not merely "it modifies the input".
>
> - Hash maps and helper arrays count at their full size.
> - Recursion costs O(depth): O(log n) on a balanced tree, O(n) on a skewed one.
> - The output buffer is usually excluded by convention, but say so: "O(n) auxiliary, plus O(n·2ⁿ) output".
> - Quicksort is called in-place although it uses O(log n) stack on average; a naive version can use O(n).
>
> The production gotcha: a recursive DFS on a path-shaped graph with 10⁵ to 10⁶ nodes can overflow the thread stack. The default is often 8 MB for the Linux main thread and 1 MB on Windows, and much less in some thread pools. Convert to an explicit stack on the heap.
>
> **Follow-up:** *Is a recursive inorder traversal O(1) space?* — No, O(height). Morris traversal gets O(1) by temporarily re-wiring pointers.

> [!question]- 4. How do you use the input constraints to pick an algorithm?
> Assume roughly 10⁸ simple operations per second in C++, then find the largest complexity that fits n.
>
> | n | Target | Typical technique |
> |---|---|---|
> | ≤ 10-12 | O(n!) | permutations (12! ≈ 4.8·10⁸ is already tight) |
> | ≤ 20 | O(2ⁿ·n) or O(2ⁿ·n²) | bitmask DP |
> | ≤ 40 | O(2^(n/2)) | meet in the middle |
> | ≤ 500 | O(n³) | Floyd-Warshall, interval DP |
> | ≤ 5,000 | O(n²) | two-sequence DP |
> | ≤ 10⁵-10⁶ | O(n log n) or O(n) | sort, heap, sliding window |
> | ≥ 10⁹ | O(log n) or O(1) | binary search on the answer, math |
>
> Say it aloud: "n is 10⁵, so O(n²) is 10¹⁰ operations and too slow; I am aiming for O(n log n)."
>
> Other hints: a modulus such as 10⁹+7 suggests counting; "return all" means output-sensitive enumeration; a small second parameter (k ≤ 10) usually belongs in the DP state.
>
> It is a heuristic. Memory, cache behaviour and allocations can dominate: 2²⁰ × 20 ints is already about 80 MB.

> [!question]- 5. When would you use `vector`, `deque` or `list`, and what invalidates iterators?
> `vector` is the default: contiguous memory and cache locality beat asymptotics in most real workloads. `deque` when you need O(1) at both ends plus indexing. `list` when you need stable iterators and O(1) splicing.
>
> | Container | Index | Front insert | Back insert | Middle insert |
> |---|---|---|---|---|
> | `vector` | O(1) | O(n) | O(1) amortized | O(n) |
> | `deque` | O(1) | O(1) | O(1) | O(n) |
> | `list` | O(n) | O(1) | O(1) | O(1) with iterator |
>
> Invalidation:
>
> - `vector`: reallocation invalidates everything; otherwise insert/erase invalidates from that point on.
> - `deque`: insert at either end invalidates iterators but not references; erase at an end invalidates only what was erased (plus the end iterator when popping the back); middle operations invalidate everything.
> - `list`, `map`, `set`: only the erased element.
> - `unordered_*`: rehash invalidates iterators, references survive.
>
> **Follow-up:** *Why is a linked list often slow despite O(1) insert?* — Finding the position is O(n) with a cache miss per node, plus one allocation per element.

> [!question]- 6. `unordered_map` or `map`: how do you choose, and what are the traps?
> `unordered_map` for plain membership and counting (expected O(1)). `map` when you need order: predecessor/successor, range scans, sorted iteration (O(log n) guaranteed, red-black tree in mainstream libraries).
>
> Traps:
>
> - **`m[key]` inserts** a default value if the key is missing. Use `find`, `count` or C++20 `contains` for reads.
> - **Worst case is O(n)** per operation. `std::hash<int>` is typically the identity, so crafted keys can force collisions.
> - **`std::lower_bound(s.begin(), s.end(), x)` on a `set` is O(n)** because the iterators are not random-access. Use the member `s.lower_bound(x)`.
> - **Small dense keys** (letters, 0..k): a plain `array` or `vector` beats both.
>
> ```cpp
> // Index of the first character that occurs once, or -1. O(n) time, O(1) space.
> int firstUniqueChar(const string& s) {
>     array<int, 256> cnt{};
>     for (unsigned char c : s) ++cnt[c];
>     for (int i = 0; i < (int)s.size(); ++i)
>         if (cnt[(unsigned char)s[i]] == 1) return i;
>     return -1;
> }
> ```

> [!question]- 7. How does a binary heap work, and why is building one O(n)?
> A heap is a complete binary tree stored in an array: parent of `i` is `(i-1)/2`, children are `2i+1` and `2i+2`. Every parent is ≥ its children (max-heap); siblings are unordered.
>
> `top` is O(1); `push` sifts up and `pop` sifts down, both O(log n). Building from n elements by sifting down from the last parent is O(n), because half the nodes are leaves and do nothing, a quarter move at most one level, and so on: the sum of n/2^(h+1)·h converges to O(n).
>
> `std::priority_queue` is a **max**-heap; `greater<>` makes it a min-heap. It has no decrease-key, so push duplicates and skip stale ones.
>
> ```cpp
> // k largest values, any order. O(n log k) time, O(k) space.
> vector<int> topKLargest(const vector<int>& a, int k) {
>     priority_queue<int, vector<int>, greater<int>> pq;   // min-heap of the best k
>     for (int x : a) {
>         pq.push(x);
>         if ((int)pq.size() > k) pq.pop();
>     }
>     vector<int> out;
>     while (!pq.empty()) { out.push_back(pq.top()); pq.pop(); }
>     return out;
> }
> ```
>
> **Follow-up:** *Is there a faster way for one-off top-k in memory?* — `nth_element`, O(n) on average. The heap wins for streams.

> [!question]- 8. What do `lower_bound` and `upper_bound` return, and why write `lo + (hi - lo) / 2`?
> On a sorted range, `lower_bound(x)` is the first element `>= x`, `upper_bound(x)` the first `> x`. Both return `end()` if there is none. Their difference is the count of `x`.
>
> `(lo + hi) / 2` can overflow a signed `int` when both are large, which is undefined behaviour. `lo + (hi - lo) / 2` cannot overflow for non-negative indices.
>
> ```cpp
> // Occurrences of x in a sorted vector. O(log n).
> int countEqual(const vector<int>& a, int x) {
>     auto range = equal_range(a.begin(), a.end(), x);
>     return (int)(range.second - range.first);
> }
> ```
>
> Derived queries: last element `< x` is `lower_bound - 1`; last element `<= x` is `upper_bound - 1`. Check you are not at `begin()` first.
>
> The range must be ordered by the **same comparator** you search with. Searching a descending array needs `greater<>{}`; omitting it gives garbage without any error.

> [!question]- 9. Which integer overflow and signedness bugs do you watch for in C++?
> Signed overflow is undefined behaviour, not wraparound; `int` tops out around 2.1·10⁹.
>
> - Sum of 10⁵ values of 10⁵ is 10¹⁰: use `long long`.
> - `accumulate(begin, end, 0)` sums in `int`; pass `0LL`.
> - `long long p = a * b;` with `int` operands overflows **before** widening; cast one operand.
> - `v.size() - 1` on an empty vector is a huge unsigned number; `for (size_t i = n - 1; i >= 0; --i)` never ends.
> - `abs(INT_MIN)` is undefined.
> - `%` can be negative: normalise with `((x % m) + m) % m`.
>
> ```cpp
> long long safeProduct(int a, int b) { return 1LL * a * b; }
>
> long long safeSum(const vector<int>& v) { return accumulate(v.begin(), v.end(), 0LL); }
> ```
>
> In practice, compile tests with `-Wall -Wextra -fsanitize=address,undefined`; UBSan reports the overflow at the exact line.

## Core

> [!question]- 10. State the Master Theorem and give an example where it does not apply.
> For `T(n) = a·T(n/b) + f(n)`, compare `f(n)` with `n^(log_b a)`, the cost of the leaves.
>
> | Case | Condition | Result |
> |---|---|---|
> | Leaves dominate | f is polynomially smaller | Θ(n^(log_b a)) |
> | Balanced | f = Θ(n^(log_b a)·log^k n), k ≥ 0 | Θ(n^(log_b a)·log^(k+1) n) |
> | Root dominates | f is polynomially larger (plus regularity) | Θ(f(n)) |
>
> Examples: binary search `T(n/2)+O(1)` gives Θ(log n); merge sort `2T(n/2)+O(n)` gives Θ(n log n); tree traversal `2T(n/2)+O(1)` gives Θ(n); Karatsuba `3T(n/2)+O(n)` gives Θ(n^1.585).
>
> It does **not** apply to unequal splits or subtract-style recurrences: median of medians `T(n/5)+T(7n/10)+O(n)` is Θ(n) (the fractions sum to less than 1), `T(n-1)+O(n)` is Θ(n²), naive Fibonacci is Θ(φⁿ). Use a recursion tree or expansion.
>
> For memoized recursion, skip all of this: cost = number of distinct states × work per state.

> [!question]- 11. Compare quicksort, mergesort and heapsort. What does `std::sort` do, and why can't comparison sorts beat n log n?
> | | Average | Worst | Extra space | Stable |
> |---|---|---|---|---|
> | Quicksort | O(n log n) | O(n²) | O(log n) stack | no |
> | Mergesort | O(n log n) | O(n log n) | O(n) | yes |
> | Heapsort | O(n log n) | O(n log n) | O(1) | no |
> | Insertion | O(n²), O(n) if nearly sorted | O(n²) | O(1) | yes |
>
> `std::sort` is introsort: quicksort, heapsort when recursion gets too deep, insertion sort for small ranges. It is O(n log n) worst case and not stable. `std::stable_sort` is a merge sort that falls back to O(n log² n) if it cannot allocate a buffer.
>
> Lower bound: a comparison sort is a binary decision tree with at least n! leaves, one per permutation, so its height is at least log₂(n!) = Θ(n log n).
>
> Choose mergesort for stability, linked lists and external sorting; heapsort for a hard bound with no extra memory. Quicksort is usually fastest in memory thanks to locality.
>
> **Follow-up:** *What does stability matter for?* — Multi-key sorting: sort by the secondary key, then stable-sort by the primary.

> [!question]- 12. When can you sort faster than O(n log n)?
> When you exploit the structure of the keys instead of only comparing them.
>
> | Sort | Time | Needs |
> |---|---|---|
> | Counting | O(n + k) | integer keys in a small range [0, k) |
> | Radix (LSD) | O(d·(n + b)) | fixed-width keys, d digits in base b; stable inner sort |
> | Bucket | O(n) average, O(n²) worst | roughly uniform distribution |
>
> ```cpp
> // Stable counting sort for values in [0, k). O(n + k) time and space.
> vector<int> countingSort(const vector<int>& a, int k) {
>     vector<int> cnt(k, 0), out(a.size());
>     for (int x : a) ++cnt[x];
>     for (int i = 1; i < k; ++i) cnt[i] += cnt[i - 1];   // end positions
>     for (int i = (int)a.size() - 1; i >= 0; --i)        // backwards keeps stability
>         out[--cnt[a[i]]] = a[i];
>     return out;
> }
> ```
>
> Trigger phrases: "ages 0-120", "scores 0-100", "lowercase letters". The trap: ten values in [0, 10⁹) would allocate a billion counters.
>
> **Follow-up:** *Why must radix sort's inner pass be stable?* — Later (more significant) digits must preserve the order established by earlier ones among ties.

> [!question]- 13. How do you find the k-th largest element, and what is wrong with a `>=` comparator?
> Options: full sort O(n log n); min-heap of size k, O(n log k), works on streams; quickselect, O(n) average. `std::nth_element` is the library selection algorithm and puts the k-th element in place with everything "before" it on the left.
>
> ```cpp
> // 1-based k. O(n) on average. Takes a copy, so the caller's data is unchanged.
> int kthLargest(vector<int> a, int k) {
>     nth_element(a.begin(), a.begin() + (k - 1), a.end(), greater<int>());
>     return a[k - 1];
> }
> ```
>
> Sort comparators must be a **strict weak ordering**: `cmp(a, a)` is false, and both the ordering and "equivalence" are transitive. `>=` or `<=` returns true for equal elements, which is undefined behaviour. In practice `std::sort` may run past the array and segfault, typically only on larger inputs with duplicates, so small tests pass.
>
> **Follow-up:** *`partial_sort` vs `nth_element`?* — `partial_sort` returns the top k **in order** in O(n log k); `nth_element` only partitions.

> [!question]- 14. Write a binary search you can trust. How do you handle a rotated sorted array?
> Think of binary search as finding the first `true` of a monotone predicate `F F F T T T`. Use a half-open range: the answer is always in `[lo, hi]`, `mid` is kept when true and discarded when false.
>
> ```cpp
> // First x in [lo, hi) with pred(x) true, or hi if none. O(log(hi - lo)).
> template <class Pred>
> int firstTrue(int lo, int hi, Pred pred) {
>     while (lo < hi) {
>         int mid = lo + (hi - lo) / 2;
>         if (pred(mid)) hi = mid;
>         else           lo = mid + 1;
>     }
>     return lo;
> }
>
> // Index of the minimum in a rotated sorted array with distinct values.
> int rotatedMinIndex(const vector<int>& a) {   // a must be non-empty
>     return firstTrue(0, (int)a.size() - 1, [&](int i) { return a[i] <= a.back(); });
> }
> ```
>
> To search for a target in a rotated array, at each step one half is sorted; check whether the target lies inside it and discard the other. With duplicates, `a[lo] == a[mid] == a[hi]` gives no information, so the worst case is O(n). Ask whether values are distinct.
>
> Test on 0, 1 and 2 elements. Infinite loops come from `lo = mid` with floor division.

> [!question]- 15. What is "binary search on the answer"? Solve minimum ship capacity for D days.
> When asked for the minimum value that works, and "x works" implies "x+1 works", binary search the value itself and write a feasibility check. Triggers: "minimize the maximum", "smallest capacity/speed such that".
>
> State the monotonicity first: a bigger ship can always follow a smaller ship's schedule. Then bound the space: `lo` = heaviest package, `hi` = total weight.
>
> ```cpp
> // Weights are shipped in order. days >= 1. O(n log(sum)) time, O(1) space.
> long long shipCapacity(const vector<int>& w, int days) {
>     long long lo = *max_element(w.begin(), w.end());
>     long long hi = accumulate(w.begin(), w.end(), 0LL);
>     while (lo < hi) {
>         long long mid = lo + (hi - lo) / 2;
>         long long load = 0;
>         int used = 1;
>         for (int x : w) {
>             if (load + x > mid) { ++used; load = 0; }
>             load += x;
>         }
>         if (used <= days) hi = mid;
>         else              lo = mid + 1;
>     }
>     return lo;
> }
> ```
>
> For weights 1..10 and 5 days the answer is 15.
>
> Same shape: split array largest sum, eating-speed problems. For "maximize the minimum" the predicate is `T T F F`: negate it and find the first true, then subtract one.

> [!question]- 16. Explain fast and slow pointers. How do you find where a linked-list cycle starts?
> Move one pointer by one step and another by two. If there is a cycle they must meet; if not, the fast one reaches null. O(n) time, O(1) space.
>
> For the cycle start: let the tail before the cycle be length a, and the meeting point b steps into a cycle of length c. Slow walked a+b, fast walked 2(a+b), and the difference a+b is a multiple of c. So a ≡ -b (mod c): a pointer from the head and one from the meeting point, both one step at a time, meet at the start.
>
> ```cpp
> struct ListNode { int val; ListNode* next; };
>
> ListNode* cycleStart(ListNode* head) {
>     ListNode *slow = head, *fast = head;
>     while (fast && fast->next) {
>         slow = slow->next;
>         fast = fast->next->next;
>         if (slow == fast) {
>             for (slow = head; slow != fast; slow = slow->next) fast = fast->next;
>             return slow;
>         }
>     }
>     return nullptr;
> }
>
> ListNode* reverseList(ListNode* head) {       // O(n), O(1)
>     ListNode* prev = nullptr;
>     while (head) {
>         ListNode* nxt = head->next;
>         head->next = prev;
>         prev = head;
>         head = nxt;
>     }
>     return prev;
> }
> ```
>
> A dummy head node removes most edge cases in insert/delete/merge problems.

> [!question]- 17. Explain the variable-size sliding window. When does it fail?
> Expand the right edge, shrink the left while the window is invalid, record the best. Each index enters and leaves at most once, so it is O(n) despite the nested loop.
>
> ```cpp
> // Longest substring without repeating characters. O(n) time, O(1) space.
> int longestUnique(const string& s) {
>     array<int, 256> last;
>     last.fill(-1);
>     int best = 0, left = 0;
>     for (int r = 0; r < (int)s.size(); ++r) {
>         unsigned char c = s[r];              // char may be signed
>         left = max(left, last[c] + 1);       // never move left backwards
>         last[c] = r;
>         best = max(best, r - left + 1);
>     }
>     return best;
> }
> ```
>
> Test with `"abba"`: without the `max`, `left` moves back and you get 3 instead of 2.
>
> | Question | Shrink while | Record |
> |---|---|---|
> | longest with property P | P is false | after shrinking |
> | shortest with property P | P is true | inside the loop |
> | count with exactly K | — | atMost(K) − atMost(K−1) |
>
> It requires monotonicity: growing only makes the window "more" of something. "Sum ≥ target" with **negative numbers** breaks that. Use prefix sums with a monotonic deque (shortest subarray) or a map.

> [!question]- 18. What is a monotonic stack or deque, and where do you use it?
> A stack or deque whose values stay sorted because you pop everything the new element dominates. Each index is pushed and popped at most once: O(n) total.
>
> A **stack** answers "next/previous greater or smaller" (daily temperatures, histogram rectangle). A **deque** answers "max/min of every window": the back drops dominated values, the front drops expired ones.
>
> ```cpp
> // Maximum of each window of size k, 1 <= k <= n. O(n) time, O(k) space.
> vector<int> windowMax(const vector<int>& a, int k) {
>     deque<int> dq;                        // indices, values decreasing
>     vector<int> out;
>     for (int i = 0; i < (int)a.size(); ++i) {
>         if (!dq.empty() && dq.front() <= i - k) dq.pop_front();
>         while (!dq.empty() && a[dq.back()] <= a[i]) dq.pop_back();
>         dq.push_back(i);
>         if (i >= k - 1) out.push_back(a[dq.front()]);
>     }
>     return out;
> }
> ```
>
> Store indices, not values, so you can tell when an element expires.
>
> **Follow-up:** *Alternative?* — A `multiset` gives O(n log k) in a few lines; a heap with lazy deletion also works.

> [!question]- 19. How do you count subarrays that sum to k, including with negative numbers?
> Use prefix sums. A subarray `(i, j]` sums to k exactly when `prefix[j] - prefix[i] == k`, so for each j count the earlier prefixes equal to `prefix[j] - k`.
>
> ```cpp
> // O(n) expected time, O(n) space.
> long long countSubarraysWithSum(const vector<int>& a, long long k) {
>     unordered_map<long long, long long> seen{{0, 1}};   // the empty prefix
>     long long sum = 0, count = 0;
>     for (int x : a) {
>         sum += x;
>         auto it = seen.find(sum - k);
>         if (it != seen.end()) count += it->second;
>         ++seen[sum];
>     }
>     return count;
> }
> ```
>
> - The `{0,1}` seed counts subarrays starting at index 0.
> - Query before inserting, otherwise k = 0 counts empty subarrays.
> - `find` avoids inserting keys on lookups.
>
> Related tools: a plain prefix array for O(1) static range sums; a **difference array** for many offline range updates (`d[l] += v; d[r+1] -= v`, then one prefix pass). If updates and queries are interleaved, use a Fenwick tree.

> [!question]- 20. Describe the backtracking template and the complexity of subsets, combinations and permutations.
> Backtracking is DFS over a decision tree: choose, recurse, un-choose. The undo must mirror the choice exactly.
>
> | Shape | Loop | Recurse with | Record | Time |
> |---|---|---|---|---|
> | Subsets | from `start` | i+1 | every node | O(n·2ⁿ) |
> | Combinations C(n,k) | from `start` | i+1 | at size k | O(k·C(n,k)) |
> | Permutations | all, skip used | depth+1 | leaves | O(n·n!) |
>
> ```cpp
> void subsetsRec(const vector<int>& a, int start, vector<int>& cur,
>                 vector<vector<int>>& out) {
>     out.push_back(cur);
>     for (int i = start; i < (int)a.size(); ++i) {
>         cur.push_back(a[i]);
>         subsetsRec(a, i + 1, cur, out);
>         cur.pop_back();
>     }
> }
> ```
>
> The extra factor n is the cost of copying each result.
>
> Pruning: stop when not enough elements remain (`i <= n - need + 1`), `break` in sorted candidates once one exceeds the remaining target, keep O(1) occupancy masks (N-Queens: column, `r+c`, `r-c+n-1`). Pruning cuts real runtime, not the worst-case bound.
>
> **Follow-up:** *"How many ways" instead of "list all"?* — Usually DP, not backtracking.

> [!question]- 21. How do you avoid duplicate results when the input has duplicate values?
> Sort first so equal values are adjacent, then use each distinct value only once **per decision position**.
>
> - Subsets/combinations: skip if `i > start && a[i] == a[i-1]`. It is `i > start`, not `i > 0`: the first copy at this depth is allowed, so `[1,1]` is still produced.
> - Permutations: skip if `i > 0 && a[i] == a[i-1] && !used[i-1]`. This forces equal copies to be taken left to right.
>
> ```cpp
> void permuteUniqueRec(const vector<int>& a, vector<bool>& used,
>                       vector<int>& cur, vector<vector<int>>& out) {
>     if (cur.size() == a.size()) { out.push_back(cur); return; }
>     for (int i = 0; i < (int)a.size(); ++i) {
>         if (used[i] || (i > 0 && a[i] == a[i - 1] && !used[i - 1])) continue;
>         used[i] = true;
>         cur.push_back(a[i]);
>         permuteUniqueRec(a, used, cur, out);
>         cur.pop_back();
>         used[i] = false;
>     }
> }
>
> vector<vector<int>> permuteUnique(vector<int> a) {   // O(n * n!) worst case
>     sort(a.begin(), a.end());
>     vector<bool> used(a.size(), false);
>     vector<int> cur;
>     vector<vector<int>> out;
>     permuteUniqueRec(a, used, cur, out);
>     return out;
> }
> ```
>
> Collecting into a `set` also works but explores the whole duplicated tree; offer it only as the fallback.

> [!question]- 22. How do you recognise a DP problem, and how do you derive the solution?
> DP needs **optimal substructure** (the best answer is built from best answers to subproblems) and **overlapping subproblems** (the same ones recur). Without overlap it is divide and conquer. Longest simple path in a general graph is the classic failure of substructure.
>
> Derivation:
>
> 1. What decision is made at each step?
> 2. What is the minimum information about the past that the future depends on? That is the state.
> 3. Say it as a sentence: "`dp[i]` = best value using the first i houses".
> 4. Transition, base cases, evaluation order.
>
> ```cpp
> // House robber: no two adjacent. O(n) time, O(1) space.
> long long robLine(const vector<int>& a) {
>     long long prev2 = 0, prev1 = 0;
>     for (int x : a) {
>         long long cur = max(prev1, prev2 + x);
>         prev2 = prev1;
>         prev1 = cur;
>     }
>     return prev1;
> }
> ```
>
> Top-down is quickest to derive and computes only reachable states but risks stack overflow. Bottom-up is faster and allows rolling arrays, which lose the ability to reconstruct the choices.
>
> Gotcha: a memo sentinel must be an impossible answer; `0` as "not computed" breaks when 0 is valid.

> [!question]- 23. What is the difference between 0/1 and unbounded knapsack in code?
> One loop direction. State: `dp[w]` = best value with total weight ≤ w.
>
> - **0/1** (each item once): iterate capacity **descending**, so `dp[w - wt]` still holds the value from before this item.
> - **Unbounded** (unlimited copies): iterate **ascending**, so `dp[w - wt]` may already include this item.
>
> ```cpp
> // Weights must be positive. O(n*W) time, O(W) space.
> long long knapsack01(const vector<int>& wt, const vector<int>& val, int W) {
>     vector<long long> dp(W + 1, 0);
>     for (size_t i = 0; i < wt.size(); ++i)
>         for (int w = W; w >= wt[i]; --w)          // descending: use once
>             dp[w] = max(dp[w], dp[w - wt[i]] + val[i]);
>     return dp[W];
> }
>
> long long knapsackUnbounded(const vector<int>& wt, const vector<int>& val, int W) {
>     vector<long long> dp(W + 1, 0);
>     for (size_t i = 0; i < wt.size(); ++i)
>         for (int w = wt[i]; w <= W; ++w)          // ascending: reuse allowed
>             dp[w] = max(dp[w], dp[w - wt[i]] + val[i]);
>     return dp[W];
> }
> ```
>
> O(n·W) is **pseudo-polynomial**: W is exponential in its number of bits, so this does not contradict NP-hardness.
>
> **Follow-up:** *Which items were chosen?* — Keep the 2-D table and walk back: if `dp[i][w] != dp[i-1][w]`, item i was taken. The 1-D version loses that.

> [!question]- 24. Coin change: minimum coins, number of combinations, number of permutations. What changes?
> For the minimum, loop order does not matter. For counting it does: with coins **outside**, each coin type is processed once, so you count combinations; with the amount **outside**, every coin can be last, so you count ordered sequences.
>
> For coins {1,2} and amount 3: 2 combinations, 3 permutations.
>
> ```cpp
> // Coins are positive. O(n*amount) time, O(amount) space.
> int minCoins(const vector<int>& coins, int amount) {
>     vector<int> dp(amount + 1, amount + 1);       // sentinel = impossible
>     dp[0] = 0;
>     for (int a = 1; a <= amount; ++a)
>         for (int c : coins)
>             if (c <= a) dp[a] = min(dp[a], dp[a - c] + 1);
>     return dp[amount] > amount ? -1 : dp[amount];
> }
>
> unsigned long long coinCombinations(const vector<int>& coins, int amount) {
>     vector<unsigned long long> dp(amount + 1, 0);
>     dp[0] = 1;
>     for (int c : coins)                           // coins outer
>         for (int a = c; a <= amount; ++a) dp[a] += dp[a - c];
>     return dp[amount];                            // wraps if huge: use a modulus
> }
> ```
>
> Swap the two loops in the second function to count permutations.
>
> **Follow-up:** *Why not greedy?* — Coins {1,3,4}, amount 6: greedy gives 4+1+1, optimal is 3+3.

> [!question]- 25. When do you use BFS and when DFS? What is the most common BFS bug?
> BFS explores by distance, so it gives **shortest paths in unweighted graphs**: fewest hops, level order, spread simulation. DFS goes deep and exposes structure: cycles, topological order, SCCs, bridges, backtracking. Both are O(V+E). BFS memory is proportional to frontier width, DFS to depth.
>
> The bug: marking a node visited when it is **dequeued** instead of when it is **enqueued**. The same node then enters the queue many times.
>
> ```cpp
> // Multi-source BFS: distance to the nearest source, -1 if unreachable. O(V+E).
> vector<int> nearestSource(const vector<vector<int>>& g, const vector<int>& sources) {
>     vector<int> dist(g.size(), -1);
>     queue<int> q;
>     for (int s : sources)
>         if (dist[s] == -1) { dist[s] = 0; q.push(s); }
>     while (!q.empty()) {
>         int u = q.front(); q.pop();
>         for (int v : g[u])
>             if (dist[v] == -1) {          // mark on enqueue
>                 dist[v] = dist[u] + 1;
>                 q.push(v);
>             }
>     }
>     return dist;
> }
> ```
>
> Seeding all sources at distance 0 answers "nearest X for every cell" in one pass instead of one BFS per source.
>
> **Follow-up:** *Grids?* — Treat them as implicit graphs; do not build adjacency lists.

> [!question]- 26. How do you do a topological sort and detect a cycle in a directed graph?
> Kahn's algorithm: repeatedly take a node with in-degree 0 and remove its edges. If you emit fewer than n nodes, the rest are on a cycle or downstream of one, so a cycle exists.
>
> ```cpp
> // Returns a topological order, or an empty vector if there is a cycle. O(V+E).
> vector<int> topoOrder(const vector<vector<int>>& g) {
>     int n = g.size();
>     vector<int> indeg(n, 0), order;
>     for (auto& out : g)
>         for (int v : out) ++indeg[v];
>     for (int u = 0; u < n; ++u)
>         if (indeg[u] == 0) order.push_back(u);   // order doubles as the queue
>     for (size_t head = 0; head < order.size(); ++head)
>         for (int v : g[order[head]])
>             if (--indeg[v] == 0) order.push_back(v);
>     return (int)order.size() == n ? order : vector<int>{};
> }
> ```
>
> The DFS alternative uses three colours: unvisited, on the current stack, finished. An edge to an on-stack node is a back edge, which means a cycle; reverse post-order is a topological order. Two states are not enough: the DAG 1→2, 1→3, 2→3 would be reported as cyclic.
>
> For the lexicographically smallest order, use a min-heap instead of the queue: O((V+E) log V).

> [!question]- 27. How does union-find work, and what can it not do?
> Each set is a tree with a representative root. `find` walks to the root and shortens the path; `unite` attaches the smaller tree under the larger. With **both** path compression and union by size or rank, operations are amortized O(α(n)), effectively constant. Either alone gives O(log n).
>
> ```cpp
> struct Dsu {
>     vector<int> parent, sz;
>     int components;
>     explicit Dsu(int n) : parent(n), sz(n, 1), components(n) {
>         iota(parent.begin(), parent.end(), 0);
>     }
>     int find(int x) {                         // iterative path halving
>         while (parent[x] != x) x = parent[x] = parent[parent[x]];
>         return x;
>     }
>     bool unite(int a, int b) {                // false if already connected
>         a = find(a);
>         b = find(b);
>         if (a == b) return false;
>         if (sz[a] < sz[b]) swap(a, b);
>         parent[b] = a;
>         sz[a] += sz[b];
>         --components;
>         return true;
>     }
> };
> ```
>
> Uses: incremental connectivity, component counting, Kruskal, cycle detection in **undirected** graphs.
>
> It cannot split sets. For edge deletions, process queries offline in reverse, or use a rollback DSU (no path compression) or a dynamic connectivity structure.

> [!question]- 28. Name the tree traversals and write an iterative inorder.
> | Traversal | Order | Used for |
> |---|---|---|
> | Preorder | node, left, right | serialization, copying |
> | Inorder | left, node, right | sorted output of a BST |
> | Postorder | left, right, node | aggregation, deletion |
> | Level order | by depth (BFS) | per-level answers, minimum depth |
>
> All are O(n) time; the depth-first ones need O(h) space.
>
> ```cpp
> struct TreeNode { int val; TreeNode* left; TreeNode* right; };
>
> vector<int> inorderValues(TreeNode* root) {      // O(n) time, O(h) space
>     vector<int> out;
>     vector<TreeNode*> st;
>     TreeNode* cur = root;
>     while (cur || !st.empty()) {
>         for (; cur; cur = cur->left) st.push_back(cur);
>         cur = st.back();
>         st.pop_back();
>         out.push_back(cur->val);
>         cur = cur->right;
>     }
>     return out;
> }
> ```
>
> Iterative preorder pushes right before left. A neat iterative postorder is "node, right, left" then reverse.
>
> **Follow-up:** *O(1) space?* — Morris traversal: thread each inorder predecessor's right pointer back to the current node and remove it on return. O(n) time, but it mutates the tree, is unsafe with concurrent readers, and must not be aborted midway.

> [!question]- 29. How do you validate a BST, and how do you delete a node?
> Comparing a node only with its children is wrong: a value deep in the right subtree can still be smaller than the root. Pass an allowed open interval down, or check that inorder is strictly increasing.
>
> ```cpp
> // O(n) time, O(h) space. Duplicates are treated as invalid.
> bool isBst(TreeNode* u, long long lo = LLONG_MIN, long long hi = LLONG_MAX) {
>     if (!u) return true;
>     if (u->val <= lo || u->val >= hi) return false;
>     return isBst(u->left, lo, u->val) && isBst(u->right, u->val, hi);
> }
> ```
>
> `long long` bounds matter: with `INT_MIN`/`INT_MAX` a node holding the extreme value is rejected.
>
> Delete has three cases:
>
> - **Leaf** — remove it.
> - **One child** — splice the child into its place.
> - **Two children** — copy the inorder successor (leftmost in the right subtree) into the node, then delete the successor, which has no left child.
>
> All operations are O(h): O(log n) if balanced, O(n) after inserting sorted data into a plain BST.
>
> **Follow-up:** *Lowest common ancestor in a BST?* — Walk down while both values are on the same side; the first split point is the answer, O(h) time, O(1) space.

> [!question]- 30. When is a trie better than a hash set of strings? Implement insert and prefix count.
> A hash set does exact lookup in O(L) and is smaller and simpler. A trie wins when you exploit **shared prefixes**: prefix queries, autocomplete, ordered enumeration, pruning a grid word search, maximum-XOR with a binary trie.
>
> ```cpp
> class PrefixTrie {                              // lowercase a-z only
>     struct Node { array<int, 26> next{}; int passing = 0; };
>     vector<Node> nodes{1};                      // 0 = root and also "no child"
> public:
>     void insert(const string& w) {              // O(L)
>         int cur = 0;
>         ++nodes[0].passing;
>         for (char ch : w) {
>             int c = ch - 'a';
>             if (!nodes[cur].next[c]) {
>                 nodes[cur].next[c] = nodes.size();
>                 nodes.emplace_back();
>             }
>             cur = nodes[cur].next[c];
>             ++nodes[cur].passing;
>         }
>     }
>     int countPrefix(const string& p) const {    // O(L)
>         int cur = 0;
>         for (char ch : p) {
>             cur = nodes[cur].next[ch - 'a'];
>             if (!cur) return 0;
>         }
>         return nodes[cur].passing;
>     }
> };
> ```
>
> Indices into a vector avoid manual memory management. The cost is memory: 26 slots per node; use a map per node for large sparse alphabets.
>
> For exact search, also store a terminal flag.

> [!question]- 31. Which bit tricks should you know? Find the two numbers that appear once while all others appear twice.
> | Goal | Expression |
> |---|---|
> | Test / set / clear bit i | `x>>i & 1`, `x \| (1u<<i)`, `x & ~(1u<<i)` |
> | Lowest set bit | `x & -x` |
> | Clear lowest set bit | `x & (x-1)` |
> | Power of two | `x > 0 && (x & (x-1)) == 0` |
>
> XOR cancels pairs: `x^x = 0`, `x^0 = x`, order is irrelevant. XOR of everything gives `a^b`; any set bit separates a from b.
>
> ```cpp
> // O(n) time, O(1) space.
> pair<int, int> twoSingles(const vector<int>& v) {
>     unsigned all = 0;
>     for (int x : v) all ^= (unsigned)x;
>     unsigned bit = all & (0u - all);         // unsigned: no INT_MIN overflow
>     unsigned a = 0, b = 0;
>     for (int x : v) ((unsigned)x & bit ? a : b) ^= (unsigned)x;
>     return {(int)a, (int)b};
> }
> ```
>
> Traps: `__builtin_ctz(0)` and `__builtin_clz(0)` are undefined; shifting by ≥ the type width is undefined; `1 << 40` is wrong even if assigned to `long long`, write `1LL << 40`. `1 << 31` in a 32-bit `int` was not portable before C++20 (undefined or implementation-defined, depending on the revision) and yields `INT_MIN` in C++20: use `1u`.

> [!question]- 32. What math should you be ready to code: GCD, modular arithmetic, primes?
> Euclid's GCD is O(log min(a,b)); C++17 has `std::gcd` and `std::lcm`. For LCM divide first: `a / gcd(a,b) * b`.
>
> Modular rules: add, subtract and multiply can be reduced at each step; after subtraction add `m` before `%`. **Division** needs a modular inverse: for prime m, `b^(m-2)` by Fermat (b not divisible by m); otherwise extended Euclid, which requires gcd(b,m) = 1.
>
> ```cpp
> // O(log e). e >= 0, mod below about 3e9 so the product fits.
> long long powMod(long long b, long long e, long long mod) {
>     long long r = 1 % mod;
>     b %= mod;
>     if (b < 0) b += mod;
>     for (; e > 0; e >>= 1) {
>         if (e & 1) r = r * b % mod;
>         b = b * b % mod;
>     }
>     return r;
> }
>
> // Primes below n. O(n log log n) time, O(n) space.
> vector<int> primesBelow(int n) {
>     vector<bool> composite(max(n, 0), false);
>     vector<int> primes;
>     for (int i = 2; i < n; ++i) {
>         if (composite[i]) continue;
>         primes.push_back(i);
>         for (long long j = 1LL * i * i; j < n; j += i) composite[j] = true;
>     }
>     return primes;
> }
> ```
>
> Single primality test: trial division to √n. 20! is the largest factorial that fits in signed 64 bits.

## Deep

> [!question]- 33. How does Dijkstra work, and why can it fail with negative edges?
> Repeatedly take the unfinished vertex with the smallest tentative distance and relax its edges. With non-negative weights no later path can improve it, so it is final. With a binary heap: O((V+E) log V).
>
> ```cpp
> // g[u] = {v, w} with w >= 0. LLONG_MAX means unreachable.
> vector<long long> dijkstra(const vector<vector<pair<int, int>>>& g, int src) {
>     vector<long long> dist(g.size(), LLONG_MAX);
>     using State = pair<long long, int>;
>     priority_queue<State, vector<State>, greater<State>> pq;
>     dist[src] = 0;
>     pq.push({0, src});
>     while (!pq.empty()) {
>         auto [d, u] = pq.top();
>         pq.pop();
>         if (d > dist[u]) continue;              // stale entry (lazy deletion)
>         for (auto [v, w] : g[u])
>             if (d + w < dist[v]) {
>                 dist[v] = d + w;
>                 pq.push({dist[v], v});
>             }
>     }
>     return dist;
> }
> ```
>
> Negative edges break finality. Take A→B = 5, A→C = 2, B→C = −4, C→D = 1. Textbook Dijkstra finalises C at 2 and D at 3 before seeing that C is really 1, so D should be 2.
>
> Nuance: the lazy version above has no visited set, so it would re-push C and eventually get correct values without negative cycles, but it loses its complexity bound (it can be exponential). Use Bellman-Ford.

> [!question]- 34. When do you use Bellman-Ford or Floyd-Warshall?
> **Bellman-Ford**: single source with negative edges; O(V·E). After V−1 rounds all shortest paths (at most V−1 edges) are settled; an improvement in round V means a negative cycle.
>
> **Floyd-Warshall**: all pairs, O(V³) time, O(V²) space, practical to about V = 500.
>
> ```cpp
> // edges = {u, v, w}. Returns false if a negative cycle is reachable from src.
> bool bellmanFord(int n, const vector<array<int, 3>>& edges, int src,
>                  vector<long long>& dist) {
>     dist.assign(n, LLONG_MAX);
>     dist[src] = 0;
>     for (int round = 0; round < n; ++round) {
>         bool changed = false;
>         for (auto [u, v, w] : edges)
>             if (dist[u] != LLONG_MAX && dist[u] + w < dist[v]) {
>                 dist[v] = dist[u] + w;
>                 changed = true;
>             }
>         if (!changed) return true;
>     }
>     return false;                        // still improving in round n
> }
>
> // d[i][j]: edge weight, 0 on the diagonal, noEdge if absent. No negative cycles.
> const long long noEdge = LLONG_MAX / 4;
> void floydWarshall(vector<vector<long long>>& d) {
>     int n = d.size();
>     for (int k = 0; k < n; ++k)              // k MUST be the outer loop
>         for (int i = 0; i < n; ++i)
>             for (int j = 0; j < n; ++j)
>                 if (d[i][k] < noEdge && d[k][j] < noEdge)
>                     d[i][j] = min(d[i][j], d[i][k] + d[k][j]);
> }
> ```
>
> Negative cycles show as `d[i][i] < 0`, but values can blow up, so stop early if you expect them. A source-based run misses unreachable cycles; initialise all distances to 0 to find any. Sparse all-pairs with negatives: Johnson's algorithm.

> [!question]- 35. Compare Kruskal and Prim. Why is greedy correct for MST?
> Both rely on the **cut property**: for any split of the vertices, a lightest edge crossing it belongs to some MST.
>
> | | Kruskal | Prim |
> |---|---|---|
> | Idea | sort edges, add if it joins two components | grow one tree by the cheapest outgoing edge |
> | Structure | union-find | priority queue or array |
> | Time | O(E log E) | O(E log V) heap, O(V²) array |
> | Best for | sparse graphs, edge lists | dense graphs |
>
> ```cpp
> // edges = {w, u, v}. Returns -1 if disconnected (assumes non-negative weights).
> long long kruskal(int n, vector<array<int, 3>> edges) {
>     sort(edges.begin(), edges.end());
>     Dsu dsu(n);                       // the union-find from question 27
>     long long total = 0;
>     for (auto [w, u, v] : edges)
>         if (dsu.unite(u, v)) total += w;
>     return dsu.components == 1 ? total : -1;
> }
> ```
>
> For points in a plane the graph is complete (E ≈ V²/2), so O(V²) Prim beats sorting all edges.
>
> With equal weights the MST may not be unique, but its total weight is. Kruskal on a disconnected graph naturally yields a spanning forest.

> [!question]- 36. What are SCCs, bridges and articulation points, and how do you find them?
> A **strongly connected component** is a maximal set of mutually reachable vertices in a directed graph. A **bridge** is an edge, and an **articulation point** a vertex, whose removal disconnects more of an undirected graph: single points of failure.
>
> All use DFS discovery time `tin` and `low`, the earliest time reachable from the subtree via at most one back edge. Tarjan's SCC keeps a vertex stack; `low[u] == tin[u]` marks a root. Kosaraju uses two DFS passes, the second on the reversed graph. All O(V+E).
>
> ```cpp
> // g[u] = {v, edgeId}; both directions of an edge share the id.
> void bridgeDfs(const vector<vector<pair<int, int>>>& g, int u, int parentEdge,
>                int& timer, vector<int>& tin, vector<int>& low, vector<int>& out) {
>     tin[u] = low[u] = timer++;
>     for (auto [v, id] : g[u]) {
>         if (id == parentEdge) continue;        // skip the edge, not the vertex
>         if (tin[v] != -1) { low[u] = min(low[u], tin[v]); continue; }
>         bridgeDfs(g, v, id, timer, tin, low, out);
>         low[u] = min(low[u], low[v]);
>         if (low[v] > tin[u]) out.push_back(id);
>     }
> }
> ```
>
> Start it from every unvisited vertex. Skipping by edge id handles parallel edges correctly.
>
> Articulation: non-root u with a child where `low[v] >= tin[u]`, or a root with two or more DFS children.
>
> **Follow-up:** *Why are SCCs useful?* — Contracting them gives a DAG you can run DP or topological sort on.

> [!question]- 37. How do 0-1 BFS and A* improve on Dijkstra?
> **0-1 BFS**: with weights only 0 or 1, use a deque: push front for 0, back for 1. The deque stays ordered by distance without a heap: O(V+E).
>
> ```cpp
> // g[u] = {v, w} with w in {0, 1}.
> vector<int> zeroOneBfs(const vector<vector<pair<int, int>>>& g, int src) {
>     vector<int> dist(g.size(), INT_MAX);
>     deque<int> dq{src};
>     dist[src] = 0;
>     while (!dq.empty()) {
>         int u = dq.front();
>         dq.pop_front();
>         for (auto [v, w] : g[u])
>             if (dist[u] + w < dist[v]) {
>                 dist[v] = dist[u] + w;
>                 if (w == 0) dq.push_front(v);
>                 else        dq.push_back(v);
>             }
>     }
>     return dist;
> }
> ```
>
> **A\*** orders the queue by `g(n) + h(n)`, where h estimates the remaining cost, to reach one target while expanding fewer nodes.
>
> - **Admissible** (never overestimates): optimal, provided nodes can be re-opened.
> - **Consistent** (`h(u) ≤ w(u,v) + h(v)`, h(goal)=0): each node is expanded once.
> - h = 0 is Dijkstra; an overestimate is faster but may be suboptimal.
>
> Grid heuristics: Manhattan for 4 directions, Chebyshev for 8 with unit diagonal cost.

> [!question]- 38. Explain the O(n log n) longest increasing subsequence.
> Keep `tails[k]` = the smallest possible last value of an increasing subsequence of length k+1. It is always sorted, so each new x binary-searches its slot: replace the first tail `>= x`, or append. The length of `tails` is the answer.
>
> `tails` is **not** the subsequence itself. To reconstruct, remember predecessors:
>
> ```cpp
> // One longest strictly increasing subsequence. O(n log n) time, O(n) space.
> vector<int> longestIncreasing(const vector<int>& a) {
>     vector<int> tails, tailIdx, prev(a.size(), -1);
>     for (int i = 0; i < (int)a.size(); ++i) {
>         int p = lower_bound(tails.begin(), tails.end(), a[i]) - tails.begin();
>         if (p > 0) prev[i] = tailIdx[p - 1];
>         if (p == (int)tails.size()) {
>             tails.push_back(a[i]);
>             tailIdx.push_back(i);
>         } else {
>             tails[p] = a[i];
>             tailIdx[p] = i;
>         }
>     }
>     vector<int> out;
>     for (int i = tailIdx.empty() ? -1 : tailIdx.back(); i != -1; i = prev[i])
>         out.push_back(a[i]);
>     reverse(out.begin(), out.end());
>     return out;
> }
> ```
>
> For **non-decreasing** use `upper_bound`. The simple O(n²) DP is `dp[i] = 1 + max dp[j]` over `j < i`, `a[j] < a[i]`.
>
> Disguises: envelope nesting (sort width ascending, height descending for equal widths), longest chain of pairs, minimum removals to sort.

> [!question]- 39. Explain edit distance and LCS. How much memory do they need?
> Both are two-sequence DP over prefixes: `dp[i][j]` concerns `a[0..i)` and `b[0..j)`.
>
> - LCS: on a match `dp[i-1][j-1] + 1`, else `max(dp[i-1][j], dp[i][j-1])`.
> - Edit distance: on a match `dp[i-1][j-1]`, else `1 + min(replace = diagonal, delete = up, insert = left)`.
>
> ```cpp
> // Levenshtein distance. O(n*m) time, O(m) space.
> int editDistance(const string& a, const string& b) {
>     vector<int> prev(b.size() + 1), cur(b.size() + 1);
>     iota(prev.begin(), prev.end(), 0);                 // dp[0][j] = j
>     for (size_t i = 1; i <= a.size(); ++i) {
>         cur[0] = i;                                    // dp[i][0] = i
>         for (size_t j = 1; j <= b.size(); ++j)
>             cur[j] = a[i - 1] == b[j - 1]
>                          ? prev[j - 1]
>                          : 1 + min({prev[j - 1], prev[j], cur[j - 1]});
>         swap(prev, cur);
>     }
>     return prev[b.size()];
> }
> ```
>
> Pass the shorter string as `b` for O(min(n,m)) space. Rolling rows lose the edit script; keep the full table, or use Hirschberg's divide and conquer for linear space.
>
> Related: longest palindromic subsequence is LCS(s, reverse s); longest common **substring** resets to 0 on mismatch.

> [!question]- 40. What is interval DP? Solve "burst balloons".
> The state is a range `[l, r]`, the transition picks a split point, and you compute by increasing length so smaller ranges are ready. Examples: matrix chain multiplication, merging stones, palindrome partitioning.
>
> Burst balloons: bursting a balloon earns the product of it and its current neighbours. Choosing the **first** balloon leaves dependent halves. Choose the **last** one in the open interval (l, r): its neighbours are then exactly l and r, and the halves are independent.
>
> ```cpp
> // O(n^3) time, O(n^2) space.
> long long maxBalloonCoins(vector<int> a) {
>     a.insert(a.begin(), 1);
>     a.push_back(1);                               // sentinels
>     int n = a.size();
>     vector<vector<long long>> dp(n, vector<long long>(n, 0));
>     for (int len = 2; len < n; ++len)
>         for (int l = 0; l + len < n; ++l) {
>             int r = l + len;
>             for (int k = l + 1; k < r; ++k)       // k bursts last
>                 dp[l][r] = max(dp[l][r],
>                                dp[l][k] + dp[k][r] + 1LL * a[l] * a[k] * a[r]);
>         }
>     return dp[0][n - 1];
> }
> ```
>
> n around 500 is the usual ceiling.
>
> **Follow-up:** *Why iterate by length, not by l?* — Every dependency is a shorter interval, so length order is a valid topological order.

> [!question]- 41. When do you use bitmask DP? Solve the assignment problem and give the TSP complexity.
> When n is about 20 or less and the state is "which items have been used". Iterating masks in increasing order is a valid order, since transitions only set bits.
>
> ```cpp
> // cost[worker][task], square matrix, n <= ~20. O(n * 2^n) time, O(2^n) space.
> long long minAssignment(const vector<vector<int>>& cost) {
>     int n = cost.size();
>     vector<long long> dp(1 << n, LLONG_MAX);
>     dp[0] = 0;
>     for (int mask = 0; mask + 1 < (1 << n); ++mask) {
>         int worker = __builtin_popcount(mask);      // next worker is implied
>         for (int t = 0; t < n; ++t)
>             if (!(mask >> t & 1))
>                 dp[mask | 1 << t] = min(dp[mask | 1 << t], dp[mask] + cost[worker][t]);
>     }
>     return dp.back();
> }
> ```
>
> TSP needs the current city too: `dp[mask][i]`, O(2ⁿ·n²) time, O(2ⁿ·n) memory. For n = 20 that is about 4·10⁸ operations and 21 million entries, so memory is often the real limit.
>
> Partitioning into groups iterates submasks: `for (s = m; s; s = (s-1) & m)`. Over all masks that totals O(3ⁿ), usable to n ≈ 16.
>
> **Follow-up:** *Better for large assignment?* — The Hungarian algorithm, O(n³).

> [!question]- 42. What is digit DP? Count numbers up to X with no two equal adjacent digits.
> It counts numbers in a range with a digit-level property without enumerating them: `count(R) - count(L-1)`. Build digits left to right with state: position, **tight** (still equal to X's prefix), **started** (past leading zeros), plus problem state.
>
> Only the free (not tight, started) states repeat, so only they are cached.
>
> ```cpp
> long long digitGo(const string& s, int pos, int last, bool tight,
>                   vector<array<long long, 10>>& memo) {
>     if (pos == (int)s.size()) return 1;
>     bool started = last >= 0;
>     if (!tight && started && memo[pos][last] >= 0) return memo[pos][last];
>     long long total = 0;
>     int hi = tight ? s[pos] - '0' : 9;
>     for (int d = 0; d <= hi; ++d) {
>         if (started && d == last) continue;
>         int next = (!started && d == 0) ? -1 : d;      // still leading zeros
>         total += digitGo(s, pos + 1, next, tight && d == hi, memo);
>     }
>     if (!tight && started) memo[pos][last] = total;
>     return total;
> }
>
> // Counts valid integers in [0, x]; the number 0 is included.
> long long countNoRepeat(long long x) {
>     if (x < 0) return 0;
>     string s = to_string(x);
>     vector<array<long long, 10>> memo(s.size());
>     for (auto& row : memo) row.fill(-1);
>     return digitGo(s, 0, -1, true, memo);
> }
> ```
>
> Cost is O(digits × states × 10). The classic bugs: treating leading zeros as real digits, and forgetting that the all-zero path represents the number 0.

> [!question]- 43. Prefix sums, sparse table, Fenwick tree or segment tree: how do you choose?
> | Need | Structure | Build | Query | Update |
> |---|---|---|---|---|
> | static sums | prefix sums | O(n) | O(1) | O(n) rebuild |
> | static min/max/gcd | sparse table | O(n log n) | O(1) | none |
> | point update + sums | Fenwick | O(n) | O(log n) | O(log n) |
> | any associative op | segment tree | O(n) | O(log n) | O(log n) |
> | range update + range query | lazy segment tree | O(n) | O(log n) | O(log n) |
>
> A sparse table answers with two **overlapping** blocks, so the operation must be idempotent; sum is not. Fenwick range queries subtract prefixes, so it suits invertible operations; general range min with updates needs a segment tree.
>
> ```cpp
> struct Fenwick {
>     vector<long long> t;                        // 1-indexed inside
>     explicit Fenwick(int n) : t(n + 1, 0) {}
>     void add(int i, long long d) {              // 0-indexed i
>         for (++i; i < (int)t.size(); i += i & -i) t[i] += d;
>     }
>     long long prefix(int i) const {             // sum of [0, i]; i = -1 gives 0
>         long long s = 0;
>         for (++i; i > 0; i -= i & -i) s += t[i];
>         return s;
>     }
>     long long range(int l, int r) const { return prefix(r) - prefix(l - 1); }
> };
> ```
>
> Typical Fenwick use: counting inversions after coordinate compression.
>
> For n and q around 2000, brute force is safer than any of these.

> [!question]- 44. How does lazy propagation work in a segment tree?
> A range update stops at nodes fully inside the range, updates their aggregate and records a **pending** change for the children. It is pushed down only when a later operation needs to go deeper, so both update and query stay O(log n).
>
> ```cpp
> class RangeAddSum {                                   // requires n >= 1
>     int n;
>     vector<long long> sum, lazy;
>     void apply(int v, int len, long long d) { sum[v] += d * len; lazy[v] += d; }
>     long long run(int v, int lo, int hi, int l, int r, long long d) {
>         if (r < lo || hi < l) return 0;
>         if (l <= lo && hi <= r) {
>             apply(v, hi - lo + 1, d);
>             return sum[v];
>         }
>         int mid = lo + (hi - lo) / 2;
>         apply(2 * v, mid - lo + 1, lazy[v]);          // push down
>         apply(2 * v + 1, hi - mid, lazy[v]);
>         lazy[v] = 0;
>         long long res = run(2 * v, lo, mid, l, r, d)
>                       + run(2 * v + 1, mid + 1, hi, l, r, d);
>         sum[v] = sum[2 * v] + sum[2 * v + 1];
>         return res;
>     }
> public:
>     explicit RangeAddSum(int size) : n(size), sum(4 * size), lazy(4 * size) {}
>     void add(int l, int r, long long d) { run(1, 0, n - 1, l, r, d); }
>     long long query(int l, int r) { return run(1, 0, n - 1, l, r, 0); }
> };
> ```
>
> Allocate 4n, not 2n, for this recursive layout. Range **assign** needs a "has pending value" flag, and mixing assign with add requires a defined composition order. The query mutates the tree, so concurrent readers are not safe.

> [!question]- 45. How do you find the lowest common ancestor? Explain binary lifting.
> | Method | Preprocess | Query | Use |
> |---|---|---|---|
> | Recursive split | none | O(n) | one query |
> | Parent pointers | O(n) | O(h) | simple, few queries |
> | Binary lifting | O(n log n) | O(log n) | many queries |
> | Euler tour + sparse table | O(n log n) | O(1) | query-heavy |
> | Tarjan offline | near-linear total | - | all queries known |
>
> Binary lifting stores the 2^k-th ancestor of each node. Lift the deeper node to equal depth, then jump both while their ancestors **differ**.
>
> ```cpp
> struct Lifting {
>     static constexpr int LOG = 20;                 // up to about 10^6 nodes
>     vector<array<int, LOG>> up;
>     vector<int> depth;
>     // parent[root] == root, and parent[v] < v for every other v.
>     explicit Lifting(const vector<int>& parent)
>         : up(parent.size()), depth(parent.size(), 0) {
>         for (int v = 0; v < (int)parent.size(); ++v) {
>             up[v][0] = parent[v];
>             if (parent[v] != v) depth[v] = depth[parent[v]] + 1;
>             for (int k = 1; k < LOG; ++k) up[v][k] = up[up[v][k - 1]][k - 1];
>         }
>     }
>     int lca(int a, int b) const {
>         if (depth[a] < depth[b]) swap(a, b);
>         for (int k = 0, d = depth[a] - depth[b]; k < LOG; ++k)
>             if (d >> k & 1) a = up[a][k];
>         if (a == b) return a;
>         for (int k = LOG - 1; k >= 0; --k)
>             if (up[a][k] != up[b][k]) { a = up[a][k]; b = up[b][k]; }
>         return up[a][0];
>     }
> };
> ```
>
> Distance between nodes is `depth[a] + depth[b] - 2*depth[lca]`. For a general tree, fill nodes in BFS order.

> [!question]- 46. What is the "return one value, record another" tree DP pattern?
> In post-order, each node returns to its parent something a parent can **extend** (one downward branch), while updating a global best with something that **ends** at this node (possibly both branches).
>
> ```cpp
> // Maximum path sum, any start and end, non-empty tree. O(n) time, O(h) stack.
> long long pathGain(TreeNode* u, long long& best) {
>     if (!u) return 0;
>     long long L = max(0LL, pathGain(u->left, best));    // drop negative branches
>     long long R = max(0LL, pathGain(u->right, best));
>     best = max(best, u->val + L + R);                   // path bending here
>     return u->val + max(L, R);                          // only one side goes up
> }
>
> long long maxPathSum(TreeNode* root) {
>     long long best = LLONG_MIN;
>     pathGain(root, best);
>     return best;
> }
> ```
>
> The same template gives the diameter (return height, record left + right) and balance checking (return height or −1, avoiding the O(n²) "call height at every node").
>
> When a node has choices, return a tuple: "house robber on a tree" returns {best if robbed, best if skipped}.
>
> For an answer at **every** root, use rerooting: two passes, O(n). For very deep trees, replace recursion with an explicit order.

> [!question]- 47. AVL vs red-black trees: what do they guarantee and why does `std::map` usually use red-black?
> Both keep height O(log n), preventing the linked-list degeneration of a plain BST.
>
> | | AVL | Red-black |
> |---|---|---|
> | Invariant | subtree heights differ by ≤ 1 | no red-red; equal black count on every path |
> | Height bound | about 1.44 log₂ n | 2 log₂(n+1) |
> | Lookups | slightly faster | slightly slower |
> | Insert rotations | at most 2 | at most 2 |
> | Delete rotations | up to O(log n) | at most 3 |
>
> Red-black trees do less restructuring on write, which is why mainstream `std::map`/`std::set` implementations use them. The standard itself only requires the complexity, not the structure.
>
> Others worth naming: B/B+ trees (high fan-out, minimise disk I/O: database indexes), treaps and skip lists (randomised, expected O(log n); skip lists are easier to make concurrent), splay trees (amortized).
>
> Practical point: every `map` node is an allocation and every level a likely cache miss. For static data, a sorted `vector` with `lower_bound` is usually several times faster with the same asymptotics.
>
> **Follow-up:** *When do you still want `map`?* — Ordered access combined with frequent mutation and stable iterators.

> [!question]- 48. Explain KMP and the failure function.
> `pi[i]` is the length of the longest proper prefix of `p[0..i]` that is also its suffix (its longest border). After a mismatch, KMP falls back to that length instead of restarting, so the text index never moves backwards: O(n+m).
>
> ```cpp
> vector<int> prefixFunction(const string& p) {      // O(m)
>     vector<int> pi(p.size(), 0);
>     for (size_t i = 1; i < p.size(); ++i) {
>         int k = pi[i - 1];
>         while (k > 0 && p[i] != p[k]) k = pi[k - 1];
>         pi[i] = k + (p[i] == p[k]);
>     }
>     return pi;
> }
>
> vector<int> kmpFind(const string& text, const string& p) {   // O(n + m)
>     vector<int> hits;
>     if (p.empty()) return hits;
>     vector<int> pi = prefixFunction(p);
>     int k = 0;
>     for (int i = 0; i < (int)text.size(); ++i) {
>         while (k > 0 && text[i] != p[k]) k = pi[k - 1];
>         if (text[i] == p[k]) ++k;
>         if (k == (int)p.size()) {
>             hits.push_back(i - k + 1);
>             k = pi[k - 1];                         // keeps overlapping matches
>         }
>     }
>     return hits;
> }
> ```
>
> Linear because k rises at most once per character, so total fallbacks cannot exceed n.
>
> Bonus: the smallest period is `m - pi[m-1]`; the string is a whole repetition if m is divisible by it and it is smaller than m.
>
> The **Z-function** (common prefix of s with each suffix) solves the same problems and is often easier to derive, but KMP works on a stream.

> [!question]- 49. How does a rolling hash work, and how do collisions bite you?
> Treat the string as a number in base B modulo M. Moving a window removes the leading term and appends one: O(1) per shift. With prefix hashes, any two substrings compare in O(1).
>
> - Modulus near 10⁹ is too small: among 10⁵ distinct strings a collision is likely (birthday bound). Use 2⁶¹−1 or two moduli.
> - Overflow modulo 2⁶⁴ is breakable with Thue-Morse inputs for any base.
> - Randomise the base against adversarial input, and verify hits when you need exactness.
>
> ```cpp
> struct SubHash {                                // GCC/Clang (__uint128_t)
>     static constexpr uint64_t M = (1ULL << 61) - 1;
>     static uint64_t mul(uint64_t a, uint64_t b) {
>         __uint128_t r = (__uint128_t)a * b;
>         uint64_t x = (uint64_t)(r & M) + (uint64_t)(r >> 61);
>         return x >= M ? x - M : x;
>     }
>     vector<uint64_t> h, pw;
>     SubHash(const string& s, uint64_t base) : h(s.size() + 1), pw(s.size() + 1, 1) {
>         for (size_t i = 0; i < s.size(); ++i) {
>             pw[i + 1] = mul(pw[i], base);
>             h[i + 1] = (mul(h[i], base) + (unsigned char)s[i] + 1) % M;
>         }
>     }
>     uint64_t get(int l, int r) const {          // hash of s[l, r)
>         return (h[r] + M - mul(h[l], pw[r - l])) % M;
>     }
> };
> ```
>
> Compare hashes only if both were built with the same base. Rabin-Karp search is O(n+m) expected, O(n·m) worst case with verification. It shines for many equal-length patterns and 2-D matching.

> [!question]- 50. How do you find the longest palindromic substring? Explain Manacher.
> Expand around each of the 2n−1 centres (characters and gaps): O(n²) time, O(1) space, the expected answer. Forgetting even centres makes `"abba"` fail.
>
> Manacher is O(n). Insert separators so every palindrome has odd length. Keep the rightmost palindrome found; a position inside it starts with its mirror's radius, clipped to the boundary. Only characters beyond the boundary are compared, and the boundary never moves back.
>
> ```cpp
> string longestPalindrome(const string& s) {        // O(n) time and space
>     string t = "|";
>     for (char c : s) { t += c; t += '|'; }
>     int n = t.size(), center = 0, right = 0, best = 0;
>     vector<int> p(n, 0);
>     for (int i = 0; i < n; ++i) {
>         if (i < right) p[i] = min(right - i, p[2 * center - i]);
>         while (i - p[i] - 1 >= 0 && i + p[i] + 1 < n &&
>                t[i - p[i] - 1] == t[i + p[i] + 1])
>             ++p[i];
>         if (i + p[i] > right) { center = i; right = i + p[i]; }
>         if (p[i] > p[best]) best = i;
>     }
>     return s.substr((best - p[best]) / 2, p[best]);
> }
> ```
>
> The radius in the transformed string equals the palindrome length in the original.
>
> A DP table `isPal[i][j]` costs O(n²) memory and is useful only if you need all substrings flagged, for example for partitioning.

> [!question]- 51. How do you prove a greedy algorithm correct?
> A greedy choice is never revisited, so tests are not proof. Show the **greedy-choice property** (some optimum contains the first choice) and **optimal substructure**.
>
> - **Exchange argument** — take any optimal solution, swap in the greedy choice without making it worse, repeat.
> - **Stays ahead** — by induction, after k steps greedy's progress is at least as good as anyone's.
> - **Structure** — the cut property for MST; matroids (hereditary plus exchange axiom), where greedy by weight is optimal for every non-negative weighting.
>
> Interval scheduling: pick the earliest **finish**. An optimal solution's first interval finishes no earlier, so replacing it with ours creates no conflict. Earliest start and shortest duration both have small counterexamples.
>
> ```cpp
> // Max number of non-overlapping half-open intervals {start, end}. O(n log n).
> int maxNonOverlapping(vector<pair<int, int>> iv) {
>     sort(iv.begin(), iv.end(),
>          [](const auto& a, const auto& b) { return a.second < b.second; });
>     int count = 0, lastEnd = INT_MIN;
>     for (auto [s, e] : iv)
>         if (s >= lastEnd) { ++count; lastEnd = e; }
>     return count;
> }
> ```
>
> Before proving, spend a minute attacking it: one attractive item that blocks two modest ones. 0/1 knapsack violates the exchange axiom exactly that way; fractional knapsack by value density is correct.
>
> Ask whether touching intervals overlap; it changes `>=` to `>`.

> [!question]- 52. What do the C++ memory orderings mean, and what is compare-and-swap?
> | Ordering | Guarantee | Use |
> |---|---|---|
> | `relaxed` | atomicity only | statistics counters |
> | `release` (store) | earlier writes are published | producer flag |
> | `acquire` (load) | sees what the matching release published | consumer flag |
> | `acq_rel` | both, on read-modify-write | reference count decrement |
> | `seq_cst` | plus one global order | default |
>
> An acquire load that reads a value from a release store creates happens-before, so plain data written before the store can be read safely. With `relaxed` it is a data race.
>
> CAS writes a new value only if the current one is still what you read; on failure it updates your expected value and you retry.
>
> ```cpp
> void updateMax(atomic<int>& target, int value) {
>     int cur = target.load(memory_order_relaxed);
>     while (value > cur &&
>            !target.compare_exchange_weak(cur, value, memory_order_relaxed)) {
>     }
> }
> ```
>
> `weak` may fail spuriously, so use it in loops. **ABA**: a value goes A→B→A and CAS succeeds although the structure changed; use version tags, hazard pointers or epochs.
>
> Lock-free is not automatically faster: contended retry loops burn CPU and cache-line transfers. Default to a mutex or `seq_cst` and optimise only with measurements. `volatile` gives neither atomicity nor ordering for threads.

> [!question]- 53. When do you need Aho-Corasick, a suffix array or a suffix automaton?
> Ask which side is fixed and reused.
>
> - **Fixed patterns, streaming text** — preprocess the patterns. One: KMP. Many: **Aho-Corasick**, a trie with failure links (the multi-pattern version of the KMP table), O(n + matches) search after building.
> - **Fixed text, many queries** — preprocess the text. A **suffix array** is the sorted list of suffix start positions: substring search O(m log n). A **suffix automaton** answers in O(m) and is built in O(n) for a fixed alphabet.
>
> With the LCP array (Kasai, O(n)) a suffix array also gives:
>
> | Question | Answer |
> |---|---|
> | longest repeated substring | max LCP |
> | distinct substrings | n(n+1)/2 − ΣLCP |
> | longest common substring of two strings | max LCP across the two sources in the concatenation |
>
> Construction: sorting suffixes naively is O(n² log n) worst case; prefix doubling is O(n log² n), or O(n log n) with radix sort; SA-IS is O(n).
>
> Suffix trees answer similar questions with much larger memory constants and are rarely hand-written.
>
> **Follow-up:** *What is the classic Aho-Corasick bug?* — Missing output links: searching {"he","she"} must report "he" when "she" matches.

## Scenario

> [!question]- 54. You get an unfamiliar problem in a 45-minute interview. Walk through how you run it.
> | Minutes | Step | What I do |
> |---|---|---|
> | 0-5 | Clarify | restate; ask n, value range, duplicates, negatives, empty input, return format |
> | 3-8 | Examples | one normal, one edge case, by hand |
> | 6-10 | Brute force | state it with complexity; derive the target from n |
> | 10-18 | Optimise | name the bottleneck and the structure that removes it; get agreement |
> | 18-33 | Code | clear names, explain invariants |
> | 33-40 | Trace | dry-run an input that hits the tricky branch |
> | 40-45 | Wrap up | time and space, edge cases, follow-ups |
>
> The key sentence: "The bottleneck is X; if I could do X in O(...), the total becomes O(...); the structure that does that is Y."
>
> | Bottleneck | Replacement |
> |---|---|
> | membership scan | hash set |
> | repeated min/max | heap, monotonic deque |
> | repeated range sums | prefix sums, Fenwick |
> | recomputing subproblems | memoization |
> | repeated connectivity checks | union-find |
>
> Prevention of failure: do not code before agreeing the approach, and do not go silent. If I spot my own bug in the trace, I say it and fix it calmly. If I have seen the problem before, I say so.
>
> **Follow-up:** *What do you trace?* — Not the happy path: the first and last iteration, duplicates, the branch written last.

> [!question]- 55. Ten minutes in, you have no idea how to solve it. What do you do?
> I make the thinking visible and move up a ladder:
>
> 1. Restate the problem; check I am optimising the right thing.
> 2. Work n = 2, 3, 4 by hand and watch what I actually do.
> 3. Write down the brute force. Correct code is something to improve.
> 4. Name the repeated work.
> 5. Run the pattern list: sorted input → two pointers or binary search; contiguous range → window or prefix sums; "minimum feasible" → search on the answer; "number of ways" → DP; dependencies → topological sort; n ≤ 20 → bitmask.
> 6. Relax a constraint: what if it were sorted, or all positive?
> 7. Ask a **specific** question: "I have O(n²) and suspect the inner scan can be replaced by a heap or a monotonic stack. Is O(n log n) the target?"
>
> Ask for a hint around minute 20, not 40, and act on it visibly.
>
> If only the brute force is possible, I code it cleanly, say its complexity and explain where the improvement would be. A working O(n²) solution beats half of an optimal one.
>
> What not to do: freeze silently, bluff a complexity, or rewrite everything after one bug.
>
> **Follow-up:** *How to announce silence?* — "Give me thirty seconds to check whether the window invariant survives negative numbers."

> [!question]- 56. Your solution passes small tests but times out at n = 10⁵. How do you diagnose it?
> 1. **Compute the budget.** 10⁵ squared is 10¹⁰; if any path is quadratic, that is the cause.
> 2. **Look for hidden quadratics**, which are more common than obvious nested loops:
>
> | Code | Real cost | Fix |
> |---|---|---|
> | `v.erase(v.begin())` in a loop | O(n) each | `deque` or a head index |
> | passing a container by value into recursion | O(n) copy per call | `const&` |
> | `substr` per iteration | O(length) allocation | indices or `string_view` |
> | `std::lower_bound` on a `set` | O(n) | member `lower_bound` |
> | BFS marking on dequeue | duplicate entries | mark on enqueue |
> | missing `if (d > dist[u]) continue` | repeated expansions | skip stale entries |
> | recursion without memo | exponential | cache states |
>
> 3. **Check adversarial structure**: colliding hash keys, sorted input into a naive quicksort or unbalanced BST.
> 4. **Measure**, do not guess: time n = 10⁴, 2·10⁴, 4·10⁴. Doubling ratios near 4 mean O(n²). Then profile.
> 5. Only then optimise constants: contiguous arrays instead of node containers, `reserve`, fast I/O (`ios::sync_with_stdio(false); cin.tie(nullptr);`), no `endl` in loops.
>
> Prevention: state the complexity from the constraints **before** coding, and keep a maximum-size test.

> [!question]- 57. Your code returns wrong results or crashes only on large inputs. Where do you look?
> Large inputs expose range, depth and bounds problems.
>
> 1. **Reproduce** with the smallest failing size, then build with `-g -fsanitize=address,undefined -D_GLIBCXX_DEBUG`. The sanitizer usually points at the line.
> 2. **Negative or nonsense numbers** → overflow: `int` sums, `a*b` before widening, `INF + w`, `(lo+hi)/2`.
> 3. **Segfault in deep recursion** → stack overflow on a skewed tree or long path. Convert to an explicit stack.
> 4. **Segfault inside `sort`** → comparator using `<=` or `>=`.
> 5. **Out of bounds** → segment tree sized 2n, `size() - 1` on an empty vector, negative index from signed `char`.
> 6. **Memory blow-up** → a 2ⁿ·n or n² table that no longer fits.
> 7. **Intermittent** → uninitialised variables or, with threads, a race (use TSan).
>
> When sanitizers are clean but answers differ, do differential testing: a brute force plus a random generator, compare thousands of tiny cases, and keep the first mismatch.
>
> ```cpp
> long long addCapped(long long a, long long b) {          // for a, b >= 0
>     return a > LLONG_MAX - b ? LLONG_MAX : a + b;        // never overflows
> }
> ```
>
> Prevention: `long long` for accumulators, iterative traversal when depth can reach 10⁵, sanitizers in CI.

> [!question]- 58. You proposed "earliest finish first", then the interviewer adds that each job has a value. What now?
> The greedy proof covered **count**, not value. Counterexample: one job [0,10) worth 1000 against three short jobs worth 40 each: earliest finish earns 120.
>
> I say that, then switch to DP. Sort by end time; for job i, either skip it, or take it and add the best result among jobs ending at or before its start. That predecessor is found by binary search.
>
> ```cpp
> struct Job { int start, end; long long value; };
>
> // Half-open intervals [start, end). O(n log n) time, O(n) space.
> long long bestSchedule(vector<Job> jobs) {
>     sort(jobs.begin(), jobs.end(),
>          [](const Job& a, const Job& b) { return a.end < b.end; });
>     vector<int> ends;
>     vector<long long> dp{0};                       // dp[i]: first i jobs
>     for (const Job& j : jobs) {
>         int p = upper_bound(ends.begin(), ends.end(), j.start) - ends.begin();
>         dp.push_back(max(dp.back(), dp[p] + j.value));
>         ends.push_back(j.end);
>     }
>     return dp.back();
> }
> ```
>
> Check: `upper_bound` counts earlier jobs with `end <= start`, so touching intervals are compatible.
>
> To return the chosen jobs, walk dp backwards: where `dp[i] != dp[i-1]`, job i was taken; jump to its p.
>
> The lesson to state: any change to the objective or constraints invalidates the greedy proof until re-checked.

> [!question]- 59. Design an LRU cache with O(1) get and put. Then make it thread-safe.
> A hash map finds the entry in O(1); a doubly linked list keeps recency order with O(1) move and eviction. `std::list::splice` moves a node without invalidating the iterator stored in the map.
>
> ```cpp
> class LruCache {
>     size_t cap;
>     list<pair<int, int>> order;                       // front = most recent
>     unordered_map<int, list<pair<int, int>>::iterator> pos;
>     mutex m;
> public:
>     explicit LruCache(size_t capacity) : cap(capacity) {}
>
>     optional<int> get(int key) {
>         lock_guard<mutex> lk(m);                      // get mutates the order
>         auto it = pos.find(key);
>         if (it == pos.end()) return nullopt;
>         order.splice(order.begin(), order, it->second);
>         return it->second->second;
>     }
>
>     void put(int key, int value) {
>         lock_guard<mutex> lk(m);
>         auto it = pos.find(key);
>         if (it != pos.end()) {                        // update must not evict
>             it->second->second = value;
>             order.splice(order.begin(), order, it->second);
>             return;
>         }
>         if (cap == 0) return;
>         if (pos.size() == cap) {
>             pos.erase(order.back().first);
>             order.pop_back();
>         }
>         order.emplace_front(key, value);
>         pos[key] = order.begin();
>     }
> };
> ```
>
> A `shared_mutex` with shared `get` would be wrong, because `get` reorders the list. Under contention, shard by key hash into independent caches (LRU becomes approximate globally), or use CLOCK-style approximation.
>
> Production gotchas: cache stampede on a popular miss, no TTL, unbounded value sizes.

> [!question]- 60. Latencies arrive as a stream and you need the running median. How?
> Keep two heaps: a max-heap with the lower half and a min-heap with the upper half, sizes differing by at most one. Insert O(log n), median O(1), memory O(n).
>
> ```cpp
> class MedianStream {
>     priority_queue<int> low;                                // lower half
>     priority_queue<int, vector<int>, greater<int>> high;    // upper half
> public:
>     void add(int x) {
>         low.push(x);
>         high.push(low.top());          // keeps every low <= every high
>         low.pop();
>         if (high.size() > low.size()) {
>             low.push(high.top());
>             high.pop();
>         }
>     }
>     double median() const {            // call only after at least one add
>         if (low.size() > high.size()) return low.top();
>         return ((double)low.top() + high.top()) / 2.0;
>     }
> };
> ```
>
> Cast before adding, or two large ints overflow.
>
> Then I challenge the requirement. An unbounded stream makes O(n) memory impossible to sustain.
>
> - **Sliding window median** — a `multiset` with a middle iterator, or heaps with lazy deletion: O(log w).
> - **Bounded integer values** — a histogram or Fenwick tree over values: O(log range), fixed memory.
> - **Approximate percentiles (p50/p99) at scale** — a mergeable sketch such as t-digest, DDSketch or histograms.
>
> Gotcha: medians from several hosts cannot be averaged into a global median; merge histograms or sketches instead.

> [!question]- 61. You must find the top 100 most frequent keys in a 10⁹-record log that does not fit in memory.
> First ask: exact or approximate, how many distinct keys, one machine or many.
>
> - **Distinct keys fit in RAM** — one streaming pass with a hash map of counts, then a size-100 heap: O(n + d log 100).
> - **They do not, exact answer** — partition by `hash(key) % P` into files, so all occurrences of a key land in one partition. Count each partition, keep its top 100, merge the candidates. Correct because each key's full count is in one place.
> - **Approximate** — Count-Min Sketch (overestimates only) plus a candidate heap, or Space-Saving/Misra-Gries for heavy hitters: fixed memory.
>
> ```cpp
> // Top k from a partition's counts. O(d log k).
> vector<pair<long long, string>> topFrequent(
>         const unordered_map<string, long long>& counts, size_t k) {
>     priority_queue<pair<long long, string>, vector<pair<long long, string>>,
>                    greater<>> pq;
>     for (auto& [key, n] : counts) {
>         pq.push({n, key});
>         if (pq.size() > k) pq.pop();
>     }
>     vector<pair<long long, string>> out;
>     for (; !pq.empty(); pq.pop()) out.push_back(pq.top());
>     return out;                                   // ascending by count
> }
> ```
>
> Gotcha: a hot key skews one partition. That is harmless for counting one key, but a partition with too many distinct keys must be re-split with a different hash. Local top-k per arbitrary shard, without key partitioning, can miss the true winner.
>
> For **sorting** the data: external merge sort, sorted runs then a k-way merge with a heap.

> [!question]- 62. A deploy tool must order services by dependency, run independent ones in parallel, and reject cycles. Design it.
> It is a directed graph with an edge from dependency to dependent. Kahn's algorithm processed level by level yields "waves": everything in a wave can start together. Leftover nodes mean a cycle. O(V+E).
>
> ```cpp
> // g[u] lists services that depend on u. Returns false if there is a cycle.
> bool deployWaves(const vector<vector<int>>& g, vector<vector<int>>& waves) {
>     int n = g.size(), done = 0;
>     vector<int> indeg(n, 0), current;
>     for (auto& out : g)
>         for (int v : out) ++indeg[v];
>     for (int u = 0; u < n; ++u)
>         if (!indeg[u]) current.push_back(u);
>     while (!current.empty()) {
>         done += current.size();
>         vector<int> next;
>         for (int u : current)
>             for (int v : g[u])
>                 if (--indeg[v] == 0) next.push_back(v);
>         waves.push_back(current);
>         current = move(next);
>     }
>     return done == n;
> }
> ```
>
> Details that matter:
>
> - **Actionable errors**: report the actual cycle. Run a three-colour DFS and print the stack at the back edge. Kahn's leftovers also include nodes merely downstream of the cycle.
> - **Validate** unknown dependency names; keep output deterministic by sorting each wave.
> - **Better throughput**: do not wait for whole waves; start a task as soon as its own in-degree reaches 0.
> - **Failures**: skip all transitive dependents, continue unrelated branches.
> - **Priority**: schedule the longest remaining path first (longest path in a DAG is O(V+E)).

> [!question]- 63. Implement a bounded producer-consumer queue with clean shutdown.
> One mutex, two condition variables (not full, not empty), waits with a predicate, and a closed flag that wakes everyone.
>
> ```cpp
> template <class T>
> class BoundedQueue {
>     queue<T> q;
>     const size_t cap;                                  // must be > 0
>     mutex m;
>     condition_variable notFull, notEmpty;
>     bool closed = false;
> public:
>     explicit BoundedQueue(size_t c) : cap(c) {}
>     bool push(T item) {
>         unique_lock<mutex> lk(m);
>         notFull.wait(lk, [&] { return closed || q.size() < cap; });
>         if (closed) return false;
>         q.push(std::move(item));
>         lk.unlock();
>         notEmpty.notify_one();
>         return true;
>     }
>     optional<T> pop() {
>         unique_lock<mutex> lk(m);
>         notEmpty.wait(lk, [&] { return closed || !q.empty(); });
>         if (q.empty()) return nullopt;                 // closed and drained
>         T item = std::move(q.front());
>         q.pop();
>         lk.unlock();
>         notFull.notify_one();
>         return item;
>     }
>     void close() {
>         { lock_guard<mutex> lk(m); closed = true; }
>         notFull.notify_all();
>         notEmpty.notify_all();
>     }
> };
> ```
>
> Why: the predicate form handles spurious wakeups and the case where another thread took the item first. `unique_lock` is required because `wait` unlocks. Unlocking before notifying avoids waking a thread straight into a held lock.
>
> The bound provides backpressure; an unbounded queue just turns overload into an out-of-memory kill. Join all workers after `close`. `std::mutex` gives no fairness guarantee.

> [!question]- 64. Every access to a shared cache is locked, yet the same expensive item is sometimes built twice. Why?
> It is a **race condition without a data race**. The check and the insert are in separate critical sections:
>
> ```
> T1: lock, lookup -> miss, unlock
> T2: lock, lookup -> miss, unlock
> T1: build, lock, insert
> T2: build, lock, insert
> ```
>
> A data race is unsynchronised conflicting access (undefined behaviour in C++; TSan finds it). A race condition is correctness depending on timing; TSan will not flag this one.
>
> Diagnosis: find the invariant ("built once per key") and check that one critical section covers it. Fix without holding the global lock during the slow build, using a per-key once-object:
>
> ```cpp
> class BuildOnceCache {
>     struct Slot { once_flag once; string value; };
>     mutex m;
>     unordered_map<int, shared_ptr<Slot>> slots;
> public:
>     string get(int key, const function<string(int)>& build) {
>         shared_ptr<Slot> slot;
>         {
>             lock_guard<mutex> lk(m);
>             auto& ref = slots[key];
>             if (!ref) ref = make_shared<Slot>();
>             slot = ref;
>         }
>         call_once(slot->once, [&] { slot->value = build(key); });
>         return slot->value;
>     }
> };
> ```
>
> If `build` throws, the flag stays unset and another caller retries. This cache never evicts; add that for real use. Across processes you need a distributed lock or an idempotent write.
>
> **Follow-up:** *Is `++counter` on a plain int safe?* — No: a data race and lost updates. Use `atomic` or the mutex.

> [!question]- 65. A service hangs under load, CPU near zero. You suspect deadlock. What do you do?
> 1. **Capture before restarting**: thread stacks with `gdb -p <pid> -batch -ex "thread apply all bt"` or a core dump. Attaching pauses the process, so take it out of traffic first if possible.
> 2. **Read the stacks**: several threads blocked in `lock`. For each, which mutex does it wait for and which does it hold? A cycle confirms it.
> 3. **No cycle?** Look for a lock held across blocking I/O, a condition variable nobody signals, or a full pool whose tasks wait on tasks in the same pool.
>
> Deadlock needs all four Coffman conditions: mutual exclusion, hold-and-wait, no preemption, circular wait. Break one. The usual bug is `transfer(a,b)` and `transfer(b,a)` locking in opposite orders:
>
> ```cpp
> struct Account { mutex m; long long balance = 0; };
>
> bool transfer(Account& from, Account& to, long long amount) {
>     if (&from == &to) return true;               // same mutex twice is undefined
>     scoped_lock lk(from.m, to.m);                // deadlock-free multi-lock
>     if (from.balance < amount) return false;
>     from.balance -= amount;
>     to.balance += amount;
>     return true;
> }
> ```
>
> Other fixes: a documented global lock order, `try_lock` with randomised backoff (livelock risk), never calling unknown callbacks under a lock. A recursive mutex does not fix ordering.
>
> Prevention: TSan in CI (it reports lock-order inversions), small critical sections, and a watchdog with stack dumps.

> [!question]- 66. A request handler gets slow when a client sends crafted keys or deeply nested input. Explain and fix.
> This is **algorithmic complexity attack** territory: average-case assumptions fail on chosen input.
>
> Diagnosis: profile. Time concentrated in hash bucket walking means collisions; a crash in a recursive parser means depth.
>
> | Weakness | Worst case | Mitigation |
> |---|---|---|
> | `unordered_map` with predictable hash | O(n) per op, O(n²) total | random seeded hash, or `map` |
> | hand-written quicksort | O(n²) | `std::sort` |
> | recursive parsing/DFS | stack overflow | depth limit, explicit stack |
> | backtracking regex | exponential | linear-time engine (RE2), input limits |
> | polynomial hash with fixed base | forced collisions | random base |
>
> ```cpp
> struct SeededHash {
>     size_t operator()(uint64_t x) const {
>         static const uint64_t seed =
>             chrono::steady_clock::now().time_since_epoch().count();
>         x += seed + 0x9e3779b97f4a7c15ULL;          // splitmix64 mixing
>         x = (x ^ (x >> 30)) * 0xbf58476d1ce4e5b9ULL;
>         x = (x ^ (x >> 27)) * 0x94d049bb133111ebULL;
>         return x ^ (x >> 31);
>     }
> };
> // unordered_map<uint64_t, int, SeededHash> counts;
> ```
>
> A clock seed stops precomputed inputs, not a determined attacker; where that matters, use a keyed hash such as SipHash with a random key.
>
> Prevention: cap request size, element count and nesting depth; set timeouts; fuzz with worst-case shapes.
