# Algorithms & Data Structures

## Table of Contents
- [How to Use This Theme](#how-to-use-this-theme)
- [Complexity Analysis](#complexity-analysis)
- [Core Data Structures](#core-data-structures)
- [Sorting & Searching](#sorting--searching)
- [Two Pointers & Sliding Window](#two-pointers--sliding-window)
- [Recursion, Backtracking & Pruning](#recursion-backtracking--pruning)
- [Dynamic Programming](#dynamic-programming)
- [Graphs](#graphs)
- [Trees](#trees)
- [Strings](#strings)
- [Greedy Algorithms](#greedy-algorithms)
- [Bit Manipulation](#bit-manipulation)
- [Math for Interviews](#math-for-interviews)
- [Concurrency & Parallelism Problems](#concurrency--parallelism-problems)
- [The Pattern Catalog](#the-pattern-catalog)
- [Interview Execution Framework](#interview-execution-framework)
- [Common Failure Modes in Interviews](#common-failure-modes-in-interviews)
- [Complexity Cheat Table by Constraint](#complexity-cheat-table-by-constraint)

---

## How to Use This Theme

This file assumes you write production code daily and have never systematically studied algorithms. The gap it closes is not "can you program" but "can you recognise a problem shape under time pressure and prove your solution is optimal."

**What "interview ready" actually means** — all four, not any one:

1. **Solve a LeetCode-medium in 20 minutes**, start to finish, including a dry run.
2. **State time and space complexity unprompted**, with a one-line justification.
3. **Handle the follow-up** ("now do it in O(1) space", "now the input is streaming", "now it doesn't fit in memory").
4. **Narrate continuously** — the interviewer scores your reasoning, not your keystrokes.

### Learning path

| Weeks | Focus | Sections here | Target volume |
|---|---|---|---|
| 1 | Complexity, arrays, hash maps, two pointers | 2, 3, 5 | 20 easy |
| 2 | Sorting, binary search (incl. on the answer) | 4 | 15 easy/medium |
| 3 | Linked lists, stacks, queues, monotonic stack | 3 | 20 medium |
| 4 | Recursion, backtracking, subsets/permutations | 6 | 15 medium |
| 5-6 | Trees, BST, traversals, LCA | 9 | 30 medium |
| 7-8 | Graphs: BFS/DFS, topo sort, Dijkstra, union-find | 8 | 30 medium |
| 9-11 | Dynamic programming, all families | 7 | 40 medium + 10 hard |
| 12 | Strings (KMP, rolling hash), greedy, bit tricks | 10, 11, 12 | 20 medium |
| 13 | Heaps, tries, segment trees, Fenwick | 3 | 15 medium/hard |
| 14 | Math, overflow, concurrency problems | 13, 14 | 10 medium |
| 15-16 | Mock interviews under a timer, pattern drilling | 15, 16, 17 | 10 mocks |

> **Key insight:** volume without retrieval practice is wasted. After solving a problem, close the editor and re-derive the solution from the problem statement 48 hours later. Recognition speed, not solution novelty, is what the 45-minute format measures.

### Rules of practice

- **Always use a timer** — a problem you solve in 70 minutes is a problem you failed.
- **Write on a whiteboard or plain editor** — no autocomplete, no compiler, no test runner, because the interview has none.
- **Say the complexity out loud before coding**, every time, until it is automatic.
- **Keep a failure log** — one line per problem: the pattern you missed and why. Review it weekly; it converges on three or four recurring blind spots.
- **Prefer depth over breadth after week 9** — 40 well-understood DP problems beat 200 skimmed ones.

**Interview signal:** an engineer who says "this is the classic 0/1 knapsack shape, state is `dp[i][w]`, O(nW) time, O(W) space with a rolling array" in the first three minutes has already passed the pattern-recognition bar, regardless of what happens in the coding phase.

---

## Complexity Analysis

### The three notations

| Notation | Meaning | Interview usage |
|---|---|---|
| `O(f(n))` | Upper bound — grows no faster than `f` | What you almost always say |
| `Ω(f(n))` | Lower bound — grows at least as fast as `f` | Used for problem lower bounds (comparison sort is `Ω(n log n)`) |
| `Θ(f(n))` | Tight bound — both upper and lower | Technically what you usually mean when you say "O" |

- **Everyone says O when they mean Θ** — this is accepted. Do not correct the interviewer.
- **Constants and lower-order terms drop** — `O(3n² + 500n + 7)` is `O(n²)`.
- **Constants still matter in practice** — a cache-friendly `O(n²)` can beat a pointer-chasing `O(n log n)` for n ≈ 10³.

### Rules for composing complexity

- **Sequential blocks add** — `O(n) + O(n log n)` = `O(n log n)`.
- **Nested loops multiply** — outer `n`, inner `m` → `O(nm)`. Do not assume `m = n`.
- **Independent inputs stay independent** — two arrays of sizes `n` and `m` give `O(n + m)`, never `O(n)`.
- **Recursive calls multiply by depth** — branching factor `b`, depth `d` → `O(b^d)` nodes.

### Amortized analysis

Amortized cost is the average cost per operation over a worst-case sequence — not an average over random inputs.

- **`vector::push_back` is amortized O(1)** — doubling capacity makes the total cost of `n` pushes `O(n)` because `1 + 2 + 4 + ... + n < 2n`.
- **A single `push_back` can be O(n)** — the reallocation one. This matters for latency-sensitive code, which is why you `reserve()`.
- **Union-find is amortized O(α(n))** — inverse Ackermann, below 5 for any `n` you will ever see; treat it as effectively constant.
- **Amortized ≠ average-case** — quicksort's `O(n log n)` is average-case over random pivots, and its worst case is still `O(n²)`.

> **Key insight:** if an interviewer asks "is `push_back` O(1)?", the correct answer is "amortized O(1), worst case O(n) on the reallocating call." That one qualifier is a seniority signal.

### Space complexity

Count everything your algorithm allocates **beyond the input**, including the recursion stack.

| Source | Cost |
|---|---|
| Auxiliary arrays / hash maps | Size of the structure |
| Recursion stack | `O(depth)` — depth of a skewed tree is `O(n)`, of a balanced one `O(log n)` |
| Output buffer | Usually excluded by convention, but say so explicitly |
| In-place swap variables | `O(1)` |

- **"In-place" means O(1) auxiliary space**, not "modifies the input".
- **Recursive DFS on a 10⁵-node path graph stack-overflows** — convert to an explicit stack. This is a real follow-up, not a theoretical one.

### Complexity of common operations

| Operation | `vector` | `deque` | singly linked list | `unordered_map` | `map` (RB tree) | `priority_queue` (binary heap) |
|---|---|---|---|---|---|---|
| Index / random access | O(1) | O(1) | O(n) | — | — | — |
| Search by key/value | O(n) | O(n) | O(n) | O(1) avg, O(n) worst | O(log n) | O(n) |
| Insert at front | O(n) | O(1) amortized | O(1) | — | — | — |
| Insert at back | O(1) amortized | O(1) amortized | O(1) with tail ptr | — | — | — |
| Insert at known middle position | O(n) | O(n) | O(1) given the node | — | — | — |
| Insert arbitrary key | — | — | — | O(1) avg | O(log n) | O(log n) |
| Erase by key | — | — | — | O(1) avg | O(log n) | — |
| Erase min / top | O(n) | O(n) | O(n) | O(n) | O(log n) (`begin()`) | O(log n) |
| Peek min / top | O(n) | O(n) | O(n) | O(n) | O(1) (`begin()`) | O(1) |
| Ordered iteration | O(n) after sort | O(n) after sort | O(n) after sort | **not ordered** | O(n) | **not ordered** |
| Memory overhead per element | lowest | low | pointer per node | buckets + node + hash | 3 pointers + colour | lowest (array-backed) |

**Facts worth memorising:**

- **`unordered_map` worst case is O(n)** — adversarial hash collisions. Mention it; in C++ the hash for `int` is often identity, which is attackable.
- **`map` gives ordered iteration and `lower_bound`**; `unordered_map` gives neither. That, not raw speed, is usually the deciding factor.
- **`priority_queue` has no decrease-key** — the standard workaround is lazy deletion (push duplicates, skip stale entries on pop).
- **`deque` is not contiguous** — pointer arithmetic across its elements is invalid.

### Deriving complexity of recursive algorithms

Write the recurrence, then solve it. Three reliable techniques:

1. **Recursion tree** — sum the work per level, multiply by number of levels.
2. **Master Theorem** — for `T(n) = a·T(n/b) + f(n)`.
3. **Counting distinct states** — for memoized recursion, complexity is `(number of states) × (work per state)`. This is the one that matters most for DP.

```
Merge sort: T(n) = 2T(n/2) + O(n)

level 0:            n                      -> n work
level 1:        n/2   n/2                  -> n work
level 2:      n/4 n/4 n/4 n/4              -> n work
   ...
level log n:  1 1 1 1 ... 1 (n leaves)     -> n work

log n levels x n work per level = O(n log n)
```

### Master Theorem

For `T(n) = a·T(n/b) + f(n)` with `a ≥ 1`, `b > 1`, compare `f(n)` against `n^(log_b a)`:

| Case | Condition | Result | Intuition |
|---|---|---|---|
| 1 | `f(n) = O(n^(log_b a − ε))` | `T(n) = Θ(n^(log_b a))` | Leaves dominate |
| 2 | `f(n) = Θ(n^(log_b a) · log^k n)`, `k ≥ 0` | `T(n) = Θ(n^(log_b a) · log^(k+1) n)` | Every level costs the same |
| 3 | `f(n) = Ω(n^(log_b a + ε))` and regularity holds | `T(n) = Θ(f(n))` | Root dominates |

| Recurrence | `a` | `b` | `n^(log_b a)` | `f(n)` | Case | Result |
|---|---|---|---|---|---|---|
| Binary search: `T(n) = T(n/2) + O(1)` | 1 | 2 | `n⁰ = 1` | `1` | 2 (k=0) | `Θ(log n)` |
| Merge sort: `T(n) = 2T(n/2) + O(n)` | 2 | 2 | `n¹` | `n` | 2 (k=0) | `Θ(n log n)` |
| Binary tree traversal: `T(n) = 2T(n/2) + O(1)` | 2 | 2 | `n¹` | `1` | 1 | `Θ(n)` |
| Karatsuba: `T(n) = 3T(n/2) + O(n)` | 3 | 2 | `n^1.585` | `n` | 1 | `Θ(n^1.585)` |
| Strassen: `T(n) = 7T(n/2) + O(n²)` | 7 | 2 | `n^2.807` | `n²` | 1 | `Θ(n^2.807)` |
| `T(n) = 2T(n/2) + O(n²)` | 2 | 2 | `n¹` | `n²` | 3 | `Θ(n²)` |
| Median of medians: `T(n) = T(n/5) + T(7n/10) + O(n)` | — | — | — | — | **N/A** | `Θ(n)` (unequal splits — Master Theorem does not apply) |

**Gotcha:** the Master Theorem only covers equal-sized subproblems. `T(n) = T(n−1) + O(n)` (quicksort worst case, `Θ(n²)`) and `T(n) = T(n−1) + T(n−2) + O(1)` (naive Fibonacci, `Θ(φⁿ)`) are both outside it — recognise the subtract-a-constant shape and solve it by expansion instead.

---
## Core Data Structures

All snippets are C++17 and use explicit `std::` qualification. Assume the relevant standard headers (`<vector>`, `<unordered_map>`, `<queue>`, `<array>`, `<numeric>`, `<algorithm>`, `<string>`) are included.

### Sequence containers

| Container | Random access | Push front | Push back | Insert middle | Contiguous | Iterator invalidation on growth |
|---|---|---|---|---|---|---|
| `std::vector<T>` | O(1) | O(n) | O(1) amortized | O(n) | yes | all iterators invalidated on realloc |
| `std::deque<T>` | O(1) | O(1) amortized | O(1) amortized | O(n) | no | iterators invalidated, references to existing elements survive push front/back |
| `std::list<T>` (doubly linked) | O(n) | O(1) | O(1) | O(1) given iterator | no | never |
| `std::forward_list<T>` | O(n) | O(1) | O(n) | O(1) given iterator | no | never |

**When each is right:**

- **`std::vector`** — the default. Cache locality beats asymptotics for almost everything under n ≈ 10⁴. Use `reserve()` when the final size is known.
- **`std::deque`** — you need O(1) at both ends *and* indexing. BFS queues, sliding-window deques.
- **Linked list** — only when the interview problem *is* a linked list problem (reversal, cycle detection, merge), or when you hold stable iterators and splice. In real code it is almost always the wrong choice.

```cpp
// Linked list: the three operations every interview expects.
struct ListNode {
    int val;
    ListNode* next;
    explicit ListNode(int v) : val(v), next(nullptr) {}
};

ListNode* reverseList(ListNode* head) {              // O(n) time, O(1) space
    ListNode* prev = nullptr;
    while (head != nullptr) {
        ListNode* nxt = head->next;
        head->next = prev;
        prev = head;
        head = nxt;
    }
    return prev;
}

bool hasCycle(ListNode* head) {                      // Floyd, O(n) time, O(1) space
    ListNode* slow = head;
    ListNode* fast = head;
    while (fast != nullptr && fast->next != nullptr) {
        slow = slow->next;
        fast = fast->next->next;
        if (slow == fast) return true;
    }
    return false;
}

ListNode* middleNode(ListNode* head) {               // second middle for even length
    ListNode* slow = head;
    ListNode* fast = head;
    while (fast != nullptr && fast->next != nullptr) {
        slow = slow->next;
        fast = fast->next->next;
    }
    return slow;
}
```

> **Key insight:** a dummy head node (`ListNode dummy(0); dummy.next = head;`) removes almost every special case in linked-list problems. Reaching for it immediately is a fluency signal.

---

### Hash containers

| Operation | `unordered_map` average | `unordered_map` worst | `map` (red-black tree) |
|---|---|---|---|
| `insert` / `erase` / `find` | O(1) | O(n) | O(log n) |
| `lower_bound` / ordered scan | not supported | — | O(log n) / O(n) |
| Iteration order | unspecified | — | sorted by key |
| Memory per element | bucket + node | — | node + 3 pointers + colour bit |

**When each is right:**

- **`unordered_map` / `unordered_set`** — membership, frequency counting, index lookup. The default for "have I seen this before".
- **`map` / `set`** — you need predecessor/successor queries, ordered iteration, or range queries. `set::lower_bound` is the hidden tool behind many "closest value" problems.
- **`std::vector` as a map** — when keys are small dense integers (`0..k`), a vector beats both. Do this for alphabet-sized counters.

```cpp
// Frequency counting, the single most reused primitive in interviews.
std::unordered_map<int, int> freq;
for (int x : nums) ++freq[x];                       // default-constructs to 0

// Fixed small alphabet: a vector/array is faster and simpler.
std::array<int, 26> cnt{};                           // value-initialised to zero
for (char c : s) ++cnt[c - 'a'];
```

**Gotcha:** `freq[k]` on an `unordered_map` **inserts** a default-constructed value if `k` is absent. Inside a read-only loop that silently grows the map and breaks `size()`-based logic. Use `freq.count(k)` or `freq.find(k) != freq.end()` to test membership, or C++20 `contains`.

---

### Stack and queue

| Structure | Adapter | Underlying default | Core ops | Complexity |
|---|---|---|---|---|
| Stack (LIFO) | `std::stack<T>` | `std::deque` | `push`, `pop`, `top` | O(1) |
| Queue (FIFO) | `std::queue<T>` | `std::deque` | `push`, `pop`, `front` | O(1) |
| Double-ended | `std::deque<T>` directly | — | both ends | O(1) amortized |

- **Stack** — matched-parentheses, expression evaluation, iterative DFS, undo semantics, monotonic stack.
- **Queue** — BFS level order, producer/consumer buffers, rate limiter windows.
- **In practice use `std::vector` as a stack** — `push_back`/`pop_back`/`back()`. It is faster than `std::stack` and lets you index into it, which several problems need.

---

### Monotonic stack and monotonic deque

A **monotonic stack** keeps its elements in sorted order by popping anything that violates the invariant. It answers "nearest greater/smaller element" in O(n) total.

```
nums = [2, 1, 2, 4, 3]   -> next greater element to the right

i=0 val=2   stack(idx)=[0]                res=[-1,-1,-1,-1,-1]
i=1 val=1   1<2, push   stack=[0,1]
i=2 val=2   pop 1 (nums[1]=1<2) res[1]=2  stack=[0]
            nums[0]=2 not < 2, push       stack=[0,2]
i=3 val=4   pop 2 res[2]=4; pop 0 res[0]=4; push  stack=[3]
i=4 val=3   3<4, push                     stack=[3,4]
end: remaining indices get -1             res=[4,2,4,-1,-1]
```

```cpp
// Next strictly greater element to the right; -1 if none. O(n) time, O(n) space.
std::vector<int> nextGreater(const std::vector<int>& nums) {
    int n = static_cast<int>(nums.size());
    std::vector<int> res(n, -1);
    std::vector<int> st;                              // holds indices, values decreasing
    for (int i = 0; i < n; ++i) {
        while (!st.empty() && nums[st.back()] < nums[i]) {
            res[st.back()] = nums[i];
            st.pop_back();
        }
        st.push_back(i);
    }
    return res;
}
```

A **monotonic deque** is the sliding-window analogue: it maintains the window maximum in O(1) amortized per element.

```cpp
// Maximum of every window of size k. O(n) time, O(k) space.
std::vector<int> maxSlidingWindow(const std::vector<int>& nums, int k) {
    std::deque<int> dq;                               // indices, values decreasing
    std::vector<int> res;
    for (int i = 0; i < static_cast<int>(nums.size()); ++i) {
        while (!dq.empty() && dq.front() <= i - k) dq.pop_front();   // expire
        while (!dq.empty() && nums[dq.back()] <= nums[i]) dq.pop_back();
        dq.push_back(i);
        if (i >= k - 1) res.push_back(nums[dq.front()]);
    }
    return res;
}
```

**When this is the right tool:** any problem phrased as "for each element, find the nearest larger/smaller", "largest rectangle", "stock span", "daily temperatures", or "max/min of every sliding window". If your instinct is a nested loop over pairs, test the monotonic-stack hypothesis first.

---

### Heap / priority queue

| Operation | Binary heap | Note |
|---|---|---|
| `push` | O(log n) | sift up |
| `pop` (remove top) | O(log n) | sift down |
| `top` | O(1) | — |
| Build from `n` elements | **O(n)** | `std::make_heap`, not `n` pushes |
| Find arbitrary element | O(n) | no index |
| Decrease-key | not supported in STL | use lazy deletion |

```cpp
// Max-heap by default; min-heap needs the explicit comparator.
std::priority_queue<int> maxHeap;
std::priority_queue<int, std::vector<int>, std::greater<int>> minHeap;

// Top-K largest elements in O(n log k) time, O(k) space.
std::vector<int> topK(const std::vector<int>& nums, int k) {
    std::priority_queue<int, std::vector<int>, std::greater<int>> pq;   // min-heap of size k
    for (int x : nums) {
        pq.push(x);
        if (static_cast<int>(pq.size()) > k) pq.pop();                  // evict the smallest
    }
    std::vector<int> res;
    while (!pq.empty()) { res.push_back(pq.top()); pq.pop(); }
    return res;
}

// Custom comparator over pairs: order by second ascending.
auto cmp = [](const std::pair<int,int>& a, const std::pair<int,int>& b) {
    return a.second > b.second;                       // ">" yields a MIN-heap
};
std::priority_queue<std::pair<int,int>, std::vector<std::pair<int,int>>, decltype(cmp)> pq(cmp);
```

> **Key insight:** `std::priority_queue`'s comparator is inverted relative to `std::sort`. `std::sort` with `>` sorts descending; `priority_queue` with `std::greater` gives a **min**-heap. State this out loud when you write it — it prevents a silent bug and shows you know why.

**When this is the right tool:** top-K, k-way merge, scheduling by earliest deadline, Dijkstra, median maintenance (two heaps), "repeatedly take the largest/smallest remaining".

**Gotcha:** heapifying all `n` elements then popping `k` is `O(n + k log n)`; maintaining a size-`k` heap is `O(n log k)`. For `k ≪ n` the second wins; for `k ≈ n` the first does. Know which one you are proposing and why.

---

### Union-Find (Disjoint Set Union)

Maintains a partition of `0..n-1` under merge and "same set?" queries. With both path compression and union by rank, each operation is **amortized O(α(n))** — effectively constant.

```cpp
class DSU {
    std::vector<int> parent_;
    std::vector<int> rank_;
    int components_;
public:
    explicit DSU(int n) : parent_(n), rank_(n, 0), components_(n) {
        std::iota(parent_.begin(), parent_.end(), 0);
    }

    int find(int x) {                                 // iterative, path halving
        while (parent_[x] != x) {
            parent_[x] = parent_[parent_[x]];
            x = parent_[x];
        }
        return x;
    }

    bool unite(int a, int b) {                        // false if already connected
        int ra = find(a);
        int rb = find(b);
        if (ra == rb) return false;
        if (rank_[ra] < rank_[rb]) std::swap(ra, rb);
        parent_[rb] = ra;
        if (rank_[ra] == rank_[rb]) ++rank_[ra];
        --components_;
        return true;
    }

    bool connected(int a, int b) { return find(a) == find(b); }
    int components() const { return components_; }
};
```

| Variant | Worst case per op | Note |
|---|---|---|
| Naive parent pointers | O(n) | degenerates to a linked list |
| Union by rank only | O(log n) | tree depth bounded |
| Path compression only | O(log n) amortized | — |
| **Both** | **O(α(n))** amortized | the version you always write |

**When this is the right tool:** connectivity queries that arrive incrementally, counting connected components, Kruskal's MST, cycle detection in an **undirected** graph, "accounts merge" / "redundant connection" style problems, offline queries processed in sorted order.

**Gotcha:** DSU supports union but not split. If the problem deletes edges, you cannot use plain DSU — either process the queries in reverse (turning deletions into insertions) or use a different structure. Interviewers probe this with "now edges can be removed."

**Interview signal:** writing `find` iteratively rather than recursively shows you have thought about stack depth on 10⁵-element inputs.

---

### Trie (prefix tree)

Stores strings by shared prefix. `insert`, `search` and `startsWith` are all **O(L)** in the key length, independent of how many keys are stored.

```
insert "cat", "car", "do"

        (root)
        /    \
       c      d
       |      |
       a      o*
      / \
     t*  r*          '*' marks a terminal node
```

```cpp
class Trie {                                          // lowercase a-z
    struct Node {
        std::array<int, 26> next;
        bool terminal = false;
        Node() { next.fill(-1); }
    };
    std::vector<Node> nodes_;                         // index 0 is the root

    int walk(const std::string& s) const {            // -1 if the path does not exist
        int cur = 0;
        for (char ch : s) {
            int c = ch - 'a';
            if (nodes_[cur].next[c] == -1) return -1;
            cur = nodes_[cur].next[c];
        }
        return cur;
    }
public:
    Trie() { nodes_.emplace_back(); }

    void insert(const std::string& word) {            // O(L)
        int cur = 0;
        for (char ch : word) {
            int c = ch - 'a';
            if (nodes_[cur].next[c] == -1) {
                nodes_.emplace_back();
                nodes_[cur].next[c] = static_cast<int>(nodes_.size()) - 1;
            }
            cur = nodes_[cur].next[c];
        }
        nodes_[cur].terminal = true;
    }

    bool search(const std::string& word) const {      // O(L), exact match
        int node = walk(word);
        return node != -1 && nodes_[node].terminal;
    }

    bool startsWith(const std::string& prefix) const { return walk(prefix) != -1; }
};
```

| Aspect | Trie | Hash set of strings |
|---|---|---|
| Exact lookup | O(L) | O(L) to hash, O(1) buckets |
| Prefix queries | **O(L)** | O(n·L) scan |
| Lexicographic enumeration | natural DFS | requires a sort |
| Memory | high — 26 slots per node | lower |

**When this is the right tool:** autocomplete, "words with prefix", word-search-on-a-grid (trie + DFS prunes dead branches immediately), XOR-maximisation over a bit trie, IP longest-prefix match.

**Gotcha:** storing nodes as `std::vector<Node>` and referring to children by index — rather than raw `Node*` — avoids both the allocation churn and the ownership/deletion question. If you use raw pointers, an interviewer may ask about leaks; the array-backed form sidesteps it.

---

### Segment tree

Supports **range query + point update** (and, with lazy propagation, range update) in O(log n). The example below is a sum tree; swap the merge operation for min/max/gcd.

```
array  [5, 2, 7, 1]
                [0..3] = 15
              /            \
       [0..1] = 7        [2..3] = 8
        /     \            /     \
   [0]=5    [1]=2      [2]=7    [3]=1
```

```cpp
class SegTree {
    int n_;
    std::vector<long long> t_;                        // 1-indexed, node k has children 2k, 2k+1

    void build(const std::vector<int>& a, int node, int lo, int hi) {
        if (lo == hi) { t_[node] = a[lo]; return; }
        int mid = lo + (hi - lo) / 2;
        build(a, 2 * node, lo, mid);
        build(a, 2 * node + 1, mid + 1, hi);
        t_[node] = t_[2 * node] + t_[2 * node + 1];
    }

    void update(int node, int lo, int hi, int idx, long long val) {
        if (lo == hi) { t_[node] = val; return; }
        int mid = lo + (hi - lo) / 2;
        if (idx <= mid) update(2 * node, lo, mid, idx, val);
        else            update(2 * node + 1, mid + 1, hi, idx, val);
        t_[node] = t_[2 * node] + t_[2 * node + 1];
    }

    long long query(int node, int lo, int hi, int l, int r) const {
        if (r < lo || hi < l) return 0;               // disjoint -> identity element
        if (l <= lo && hi <= r) return t_[node];      // fully covered
        int mid = lo + (hi - lo) / 2;
        return query(2 * node, lo, mid, l, r) + query(2 * node + 1, mid + 1, hi, l, r);
    }
public:
    explicit SegTree(const std::vector<int>& a)
        : n_(static_cast<int>(a.size())), t_(4 * a.size() + 4, 0) {
        if (n_ > 0) build(a, 1, 0, n_ - 1);
    }
    void set(int idx, long long val) { update(1, 0, n_ - 1, idx, val); }
    long long sum(int l, int r) const { return query(1, 0, n_ - 1, l, r); }   // inclusive
};
```

| Operation | Complexity |
|---|---|
| Build | O(n) |
| Point update | O(log n) |
| Range query | O(log n) |
| Range update **with lazy propagation** | O(log n) |
| Memory | 4n nodes (safe upper bound for the recursive layout) |

**Lazy propagation** (not coded above, but describe it): store a pending modifier per node; on any visit, push the modifier to both children and clear it before recursing. This turns "add `v` to every element in `[l, r]`" from O(n log n) into O(log n). Mentioning it by name and explaining the push-down step is usually enough — a full lazy implementation is rarely required in a 45-minute slot.

**When this is the right tool:** interleaved range queries and updates where a prefix-sum array would need O(n) rebuild per update. If there are no updates, use a prefix-sum array (O(1) query) instead.

---

### Fenwick tree (Binary Indexed Tree)

Same asymptotics as a segment tree for prefix-sum problems, but far shorter and with a much smaller constant. It supports prefix sums with point updates; it does **not** generalise to arbitrary non-invertible operations like a segment tree does.

```cpp
class Fenwick {
    int n_;
    std::vector<long long> bit_;                      // 1-indexed internally
public:
    explicit Fenwick(int n) : n_(n), bit_(n + 1, 0) {}

    void add(int i, long long delta) {                // i is 0-indexed
        for (++i; i <= n_; i += i & (-i)) bit_[i] += delta;
    }

    long long prefix(int i) const {                   // sum of [0, i], 0-indexed
        long long s = 0;
        for (++i; i > 0; i -= i & (-i)) s += bit_[i];
        return s;
    }

    long long range(int l, int r) const {             // inclusive
        return prefix(r) - (l > 0 ? prefix(l - 1) : 0);
    }
};
```

| | Fenwick | Segment tree |
|---|---|---|
| Lines of code | ~15 | ~50 |
| Memory | n+1 | 4n |
| Constant factor | very low | moderate |
| Prefix sum / point update | yes | yes |
| Range min/max | **no** (not invertible) | yes |
| Range update + range query | needs two BITs | lazy propagation |

**When this is the right tool:** counting inversions, "number of smaller elements to the right", order-statistics over a value domain, any prefix-aggregate with point updates. Compress coordinates first if values are sparse.

**Gotcha:** `i & (-i)` isolates the lowest set bit and relies on two's complement. It is well-defined for `int` in practice but write it on unsigned or non-negative values; `-i` on `INT_MIN` is UB.

**Interview signal:** choosing Fenwick over a segment tree when the operation is invertible, and saying *why* ("sum is invertible so I can get a range from two prefixes; for range-min I would need a segment tree"), is exactly the trade-off articulation these questions are testing.

Full treatment: `deep-dives/advanced-data-structures.deep-dive.md`

---
## Sorting & Searching

### Comparison sorts

Any comparison-based sort needs `Ω(n log n)` comparisons in the worst case — the decision tree has `n!` leaves and height `≥ log₂(n!) = Θ(n log n)`. Know this proof sketch; it is a standard follow-up.

| Algorithm | Best | Average | Worst | Space | Stable | In-place | Notes |
|---|---|---|---|---|---|---|---|
| Quicksort | O(n log n) | O(n log n) | **O(n²)** | O(log n) stack | no | yes | fastest in practice; worst case on adversarial/sorted input with a bad pivot |
| Mergesort | O(n log n) | O(n log n) | O(n log n) | **O(n)** | **yes** | no | the choice when stability or worst-case guarantees matter; natural for linked lists (O(1) extra) and external sorting |
| Heapsort | O(n log n) | O(n log n) | O(n log n) | **O(1)** | no | yes | guaranteed bound with no extra memory; poor cache behaviour makes it slower than quicksort in practice |
| Insertion sort | O(n) | O(n²) | O(n²) | O(1) | yes | yes | unbeatable for n ≲ 16 and for nearly-sorted data; used as the base case inside introsort |
| Bubble/selection sort | O(n²) | O(n²) | O(n²) | O(1) | bubble yes / selection no | yes | never the right answer; know them only to reject them |

**What the STL actually does:**

- **`std::sort` is introsort** — quicksort, switching to heapsort when recursion gets too deep (guaranteeing O(n log n)) and to insertion sort for small partitions. Not stable.
- **`std::stable_sort` is a merge sort** — O(n log n) with O(n) memory, degrading to O(n log² n) if allocation fails.
- **`std::partial_sort` is heap-based** — O(n log k) for the top k. This is the right answer to "sort only the first k".
- **`std::nth_element` is quickselect** — **O(n) average** to place the k-th element correctly with everything smaller before it. This is the O(n) answer to "find the k-th largest".

```cpp
std::vector<int> v = {5, 2, 9, 1, 7};

std::sort(v.begin(), v.end());                                  // ascending
std::sort(v.begin(), v.end(), std::greater<int>());             // descending
std::sort(v.begin(), v.end(), [](int a, int b){ return a > b; });

// k-th largest in O(n) average, no full sort.
int k = 2;
std::nth_element(v.begin(), v.begin() + (k - 1), v.end(), std::greater<int>());
int kthLargest = v[k - 1];

// Sort pairs by second descending, breaking ties by first ascending.
std::vector<std::pair<int,int>> p;
std::sort(p.begin(), p.end(), [](const auto& a, const auto& b) {
    if (a.second != b.second) return a.second > b.second;
    return a.first < b.first;
});
```

**Gotcha:** a comparator passed to `std::sort` must be a **strict weak ordering** — `cmp(a, a)` must be `false`. Writing `>=` instead of `>` is undefined behaviour and in practice segfaults inside the sort, because the implementation relies on the invariant to bound its loops. This is a genuine production bug class, not a theoretical one.

---

### Non-comparison sorts

These beat `Ω(n log n)` by exploiting structure in the keys rather than comparing them.

| Algorithm | Time | Space | Requires | Beats O(n log n) when |
|---|---|---|---|---|
| Counting sort | O(n + k) | O(n + k) | integer keys in `[0, k)` | `k = O(n)` — small, dense value range |
| Radix sort (LSD) | O(d·(n + b)) | O(n + b) | fixed-width keys, `d` digits in base `b` | `d` is small — 32-bit ints, fixed-length strings |
| Bucket sort | O(n) average | O(n) | keys uniformly distributed over a known range | distribution really is near-uniform |

```cpp
// Counting sort for values in [0, k). Stable version, O(n + k).
std::vector<int> countingSort(const std::vector<int>& a, int k) {
    std::vector<int> cnt(k, 0);
    for (int x : a) ++cnt[x];
    for (int i = 1; i < k; ++i) cnt[i] += cnt[i - 1];     // prefix sums -> end positions
    std::vector<int> out(a.size());
    for (int i = static_cast<int>(a.size()) - 1; i >= 0; --i) {
        out[--cnt[a[i]]] = a[i];                          // iterate backwards to stay stable
    }
    return out;
}
```

- **Counting sort collapses to garbage if `k ≫ n`** — sorting 10 values in `[0, 10⁹)` allocates a billion counters.
- **Radix sort needs a stable inner sort** — that is why it uses counting sort per digit, and why the LSD order works at all.
- **"Sort ages 0-120" / "sort characters" / "sort scores 0-100"** are the recognisable counting-sort prompts.

> **Key insight:** proposing counting sort when the value range is bounded is a strong signal — it shows you noticed a constraint in the problem statement rather than reaching for the default tool.

---

### Binary search: the canonical template

Off-by-one errors here lose more interviews than any other single bug. Use one template, always, and never improvise.

```cpp
// Finds the first index in [0, n) where pred(i) is true, assuming pred is
// monotone: false,false,...,false,true,true,...,true. Returns n if none.
// Half-open invariant: the answer is always in [lo, hi].
int lowerBoundIdx(int n, const std::function<bool(int)>& pred) {
    int lo = 0;
    int hi = n;                                   // hi is exclusive and is a valid answer
    while (lo < hi) {
        int mid = lo + (hi - lo) / 2;             // never lo+hi: avoids signed overflow
        if (pred(mid)) hi = mid;                  // mid might be the answer; keep it
        else           lo = mid + 1;              // mid is definitely not; discard it
    }
    return lo;                                    // lo == hi
}

// Classic exact search expressed through the same template.
int binarySearch(const std::vector<int>& a, int target) {
    int n = static_cast<int>(a.size());
    int idx = lowerBoundIdx(n, [&](int i) { return a[i] >= target; });
    return (idx < n && a[idx] == target) ? idx : -1;
}
```

**Why this template is safe:**

1. **The loop condition is `lo < hi`**, so the interval shrinks every iteration — no infinite loop.
2. **`mid = lo + (hi - lo) / 2`** cannot overflow and always satisfies `lo ≤ mid < hi`.
3. **Exactly one branch keeps `mid`**, the other excludes it — the invariant is explicit.
4. **The return value is the boundary**, which is what most problems actually want.

### `lower_bound` vs `upper_bound`

| Call | Returns | Mental model |
|---|---|---|
| `std::lower_bound(b, e, x)` | first element `≥ x` | leftmost insertion point preserving order |
| `std::upper_bound(b, e, x)` | first element `> x` | rightmost insertion point preserving order |
| `upper − lower` | count of elements equal to `x` | the standard counting idiom |
| `std::equal_range(b, e, x)` | both at once | one pass |

```cpp
std::vector<int> a = {1, 2, 2, 2, 5};
auto lo = std::lower_bound(a.begin(), a.end(), 2);   // index 1
auto hi = std::upper_bound(a.begin(), a.end(), 2);   // index 4
int countOfTwos = static_cast<int>(hi - lo);          // 3
```

**Gotcha:** `std::lower_bound` on a `std::set` or `std::map` is O(n) because the iterators are not random-access — you must use the **member** `s.lower_bound(x)`, which is O(log n). Calling the free function on a tree-based container compiles fine and silently degrades the complexity. This is a favourite probe question.

---

### Binary search on the answer

The highest-value FAANG pattern in this section. When the problem asks for a **minimum/maximum feasible value**, and feasibility is **monotone** (if `x` works, every larger `x` works), binary search over the *answer space* and write a linear feasibility check.

**Recognise it when the problem says:** "minimum capacity such that...", "minimum days to...", "maximum value such that...", "split the array into k parts minimising the largest sum", "minimise the maximum distance".

**The recipe:**

1. **Define `feasible(x)`** — a boolean, computable in O(n) or O(n log n).
2. **Prove monotonicity** — say out loud: "if capacity `x` works, `x+1` works too."
3. **Bound the search space** — `lo` = a trivially infeasible or minimal value, `hi` = a trivially feasible one.
4. **Run the template** — total complexity is `O(n · log(range))`.

```cpp
// Capacity to ship all packages within `days` shipments, preserving order.
// weights = [1,2,3,4,5,6,7,8,9,10], days = 5  ->  answer 15
bool canShip(const std::vector<int>& w, int days, long long cap) {
    long long cur = 0;
    int used = 1;
    for (int x : w) {
        if (cur + x > cap) { ++used; cur = 0; }    // start a new day
        cur += x;
    }
    return used <= days;
}

int shipWithinDays(const std::vector<int>& w, int days) {
    long long lo = *std::max_element(w.begin(), w.end());      // must fit the heaviest item
    long long hi = std::accumulate(w.begin(), w.end(), 0LL);   // one day, everything
    while (lo < hi) {
        long long mid = lo + (hi - lo) / 2;
        if (canShip(w, days, mid)) hi = mid;
        else                       lo = mid + 1;
    }
    return static_cast<int>(lo);
}
```

```
weights [1..10], days=5     feasibility over capacity:

cap:    14  15  16  17  ...  55
ship?    F   T   T   T  ...   T
             ^
             first feasible = the answer

lo=10 hi=55 -> mid=32 T -> hi=32
lo=10 hi=32 -> mid=21 T -> hi=21
lo=10 hi=21 -> mid=15 T -> hi=15
lo=10 hi=15 -> mid=12 F -> lo=13
lo=13 hi=15 -> mid=14 F -> lo=15
lo=15 hi=15 -> exit, answer 15
```

- **`lo` must be the minimum *possible* answer**, not 0 — here, the heaviest single package, since no capacity below it can ever work.
- **Use `long long` for the sum bound** — the accumulate overflows `int` for large inputs.
- **Complexity is `O(n log(sum))`**, not `O(n log n)`; say it precisely.

**Interview signal:** verbally establishing monotonicity *before* writing the binary search is the differentiator. Candidates who jump straight into the loop often binary-search a non-monotone predicate and get a wrong answer they cannot debug.

Full treatment: `deep-dives/binary-search-patterns.deep-dive.md`

---
## Two Pointers & Sliding Window

Both patterns replace an `O(n²)` nested loop with `O(n)` by exploiting a structural property — sortedness for two pointers, monotone window validity for sliding window.

| Pattern | Precondition | Pointer motion | Typical complexity |
|---|---|---|---|
| **Opposite-direction two pointers** | input is sorted (or symmetric, e.g. palindrome) | `l` forward, `r` backward, converging | O(n) |
| **Same-direction two pointers** | one pointer reads, one writes | both forward, `write ≤ read` | O(n) |
| **Fast/slow pointers** | linked structure with a possible cycle | `fast` 2x the speed of `slow` | O(n), O(1) space |
| **Fixed sliding window** | window size `k` given | add right, remove left, size constant | O(n) |
| **Variable sliding window** | "longest/shortest subarray such that P" | expand right always, shrink left while invalid | O(n), each index enters and leaves once |

### Opposite-direction two pointers

```cpp
// Two-sum on a SORTED array. O(n) time, O(1) space.
std::pair<int,int> twoSumSorted(const std::vector<int>& a, int target) {
    int l = 0;
    int r = static_cast<int>(a.size()) - 1;
    while (l < r) {
        long long sum = static_cast<long long>(a[l]) + a[r];
        if (sum == target) return {l, r};
        if (sum < target) ++l;                       // need a bigger sum
        else              --r;                       // need a smaller sum
    }
    return {-1, -1};
}
```

```
a = [2, 7, 11, 15], target = 18

 l                 r      2 + 15 = 17 < 18  -> move l right
 .  l          r          7 + 15 = 22 > 18  -> move r left
 .  l      r              7 + 11 = 18       -> found (1, 2)
```

> **Key insight:** the correctness argument is an exchange argument — if `a[l] + a[r] < target`, then `a[l]` paired with anything at or below `r` is also too small, so index `l` can be discarded entirely. Say this; it is the proof the interviewer wants.

### Same-direction two pointers (read/write)

```cpp
// Remove duplicates from a sorted array in place; returns the new length.
int dedupeSorted(std::vector<int>& a) {
    if (a.empty()) return 0;
    int write = 1;
    for (int read = 1; read < static_cast<int>(a.size()); ++read) {
        if (a[read] != a[write - 1]) a[write++] = a[read];
    }
    return write;
}
```

### Fixed-size sliding window

```cpp
// Maximum sum of any contiguous subarray of exactly length k. O(n), O(1).
long long maxSumFixedWindow(const std::vector<int>& a, int k) {
    int n = static_cast<int>(a.size());
    if (n < k) return 0;
    long long cur = 0;
    for (int i = 0; i < k; ++i) cur += a[i];
    long long best = cur;
    for (int i = k; i < n; ++i) {
        cur += a[i] - a[i - k];                      // slide: add new, drop old
        best = std::max(best, cur);
    }
    return best;
}
```

### Variable-size sliding window — the universal template

```cpp
// Length of the longest substring with no repeated characters. O(n) time, O(min(n, A)) space.
int longestUniqueSubstring(const std::string& s) {
    std::unordered_map<char, int> count;
    int best = 0;
    int left = 0;
    for (int right = 0; right < static_cast<int>(s.size()); ++right) {
        ++count[s[right]];                            // 1. expand
        while (count[s[right]] > 1) {                 // 2. shrink while invalid
            --count[s[left]];
            ++left;
        }
        best = std::max(best, right - left + 1);      // 3. record
    }
    return best;
}
```

```
s = "abcabcbb"

right=0 'a'  window "a"      left=0  best=1
right=1 'b'  window "ab"     left=0  best=2
right=2 'c'  window "abc"    left=0  best=3
right=3 'a'  dup -> shrink to "bca"  left=1  best=3
right=4 'b'  dup -> shrink to "cab"  left=2  best=3
right=5 'c'  dup -> shrink to "abc"  left=3  best=3
right=6 'b'  dup -> shrink to "cb"   left=5  best=3
right=7 'b'  dup -> shrink to "b"    left=7  best=3
```

**The three-line skeleton applies to almost every variable window problem:**

1. **Expand** `right` unconditionally, updating window state.
2. **Shrink** `left` in a `while` loop as long as the window is invalid (for "longest") or valid (for "shortest, record then shrink").
3. **Record** the answer at the correct point — after shrinking for "longest", inside the shrink loop for "shortest".

| Problem phrasing | Shrink condition | Where to record |
|---|---|---|
| "longest subarray such that P" | while `!P` | after the shrink loop |
| "shortest subarray such that P" | while `P` | inside the shrink loop, before shrinking |
| "count subarrays with at most K ..." | while `> K` | add `right - left + 1` each iteration |
| "count subarrays with exactly K ..." | — | `atMost(K) - atMost(K-1)` |

> **Gotcha:** sliding window requires that shrinking the window can only move it *toward* validity — a monotone property.
>
> - **Breaks on** — negative numbers with the condition "sum ≥ target", because shrinking can increase the sum.
> - **Use instead** — prefix sums plus a monotonic deque or a `map`.
> - **Interview trap** — interviewers add negative numbers specifically to test whether you understood the precondition or just memorised the template.

**Interview signal:** stating "each index is added once and removed at most once, so the total work is O(n) despite the nested `while`" pre-empts the most common complexity misread — candidates who call this O(n²) have not understood the amortisation.

---

## Recursion, Backtracking & Pruning

### Recursion and iteration are interchangeable

- **Every recursion can become iteration** with an explicit stack — the compiler is doing exactly that for you, on a stack you do not control.
- **Tail recursion** (the recursive call is the last operation) converts to a loop with no stack at all; some compilers do it automatically with `-O2`, but never rely on it.
- **The practical reason to convert**: recursion depth `n = 10⁵` overflows a default 1 MB stack. Say "I'd convert this to an explicit stack if the depth could reach 10⁵" and you have pre-empted the follow-up.
- **Recursion depth is space complexity** — a recursive DFS on a skewed tree is O(n) space, not O(1).

### The backtracking template

Backtracking is DFS over a decision tree with explicit undo. Every backtracking solution has the same five parts.

```cpp
void backtrack(State& state, Path& path, std::vector<Path>& results) {
    if (isComplete(state)) { results.push_back(path); return; }   // 1. base case
    for (const auto& choice : candidates(state)) {                // 2. enumerate choices
        if (!isValid(state, choice)) continue;                    // 3. prune
        apply(state, path, choice);                               // 4. choose
        backtrack(state, path, results);                          //    recurse
        undo(state, path, choice);                                // 5. un-choose
    }
}
```

> **Key insight:** the `undo` step must exactly mirror `apply`. The most common backtracking bug is mutating shared state in `apply` and forgetting to restore one field of it in `undo` — the bug then surfaces several branches later and is very hard to find in an interview.

### The three canonical shapes

| Shape | Decision at each step | Count | Typical complexity |
|---|---|---|---|
| **Subsets** | include element `i` or not | 2ⁿ | O(n · 2ⁿ) |
| **Combinations** `C(n, k)` | pick the next index `> last` | C(n,k) | O(k · C(n,k)) |
| **Permutations** | pick any unused element | n! | O(n · n!) |

```cpp
// Subsets: 2^n results. Loop form with a start index (no duplicates in input).
void subsetsDfs(const std::vector<int>& nums, int start,
                std::vector<int>& cur, std::vector<std::vector<int>>& out) {
    out.push_back(cur);                               // every node is an answer
    for (int i = start; i < static_cast<int>(nums.size()); ++i) {
        cur.push_back(nums[i]);
        subsetsDfs(nums, i + 1, cur, out);
        cur.pop_back();                               // undo
    }
}

// Combinations C(n, k).
void combineDfs(int n, int k, int start,
                std::vector<int>& cur, std::vector<std::vector<int>>& out) {
    if (static_cast<int>(cur.size()) == k) { out.push_back(cur); return; }
    int need = k - static_cast<int>(cur.size());
    for (int i = start; i <= n - need + 1; ++i) {     // PRUNE: not enough numbers left
        cur.push_back(i);
        combineDfs(n, k, i + 1, cur, out);
        cur.pop_back();
    }
}

// Permutations with a used[] mask.
void permuteDfs(const std::vector<int>& nums, std::vector<bool>& used,
                std::vector<int>& cur, std::vector<std::vector<int>>& out) {
    if (cur.size() == nums.size()) { out.push_back(cur); return; }
    for (int i = 0; i < static_cast<int>(nums.size()); ++i) {
        if (used[i]) continue;
        used[i] = true;  cur.push_back(nums[i]);
        permuteDfs(nums, used, cur, out);
        cur.pop_back();  used[i] = false;             // undo both
    }
}
```

```
Subsets of [1,2,3] — the decision tree

                     []
         /            |            \
       [1]           [2]           [3]
      /    \          |
   [1,2]  [1,3]    [2,3]
     |
  [1,2,3]

8 nodes = 2^3 subsets; each node is emitted on entry.
```

### Handling duplicates in the input

```cpp
// Subsets of an array WITH duplicates: sort first, then skip equal siblings.
std::sort(nums.begin(), nums.end());
// inside the loop:
//   if (i > start && nums[i] == nums[i - 1]) continue;   // skip duplicate at same depth
```

- **Sort first, always** — duplicate suppression requires equal elements to be adjacent.
- **`i > start`, not `i > 0`** — you skip duplicates among *siblings*, not along the path.

### Pruning strategies

| Strategy | Mechanism | Example |
|---|---|---|
| **Feasibility pruning** | abort when the partial solution can no longer be completed | N-Queens column/diagonal conflict |
| **Bound pruning (branch and bound)** | abort when the best achievable result is worse than the incumbent | TSP with a lower-bound estimate |
| **Counting pruning** | abort when remaining candidates < remaining slots | `i <= n - need + 1` in `combine` |
| **Ordering** | try the most constrained choice first | Sudoku: fill the cell with fewest candidates |
| **Symmetry breaking** | fix an arbitrary choice to collapse equivalent branches | N-Queens: restrict the first row to half the columns |
| **Memoization** | cache results for repeated states | this is the step that turns backtracking into DP |

```cpp
// N-Queens: O(1) conflict checks via three boolean arrays. Counts solutions.
void solveNQueens(int n, int row, std::vector<bool>& col,
                  std::vector<bool>& diag, std::vector<bool>& anti, int& count) {
    if (row == n) { ++count; return; }
    for (int c = 0; c < n; ++c) {
        int d = row + c;                              // "/" diagonal, 0..2n-2
        int a = row - c + n - 1;                      // "\" diagonal, 0..2n-2
        if (col[c] || diag[d] || anti[a]) continue;   // prune
        col[c] = diag[d] = anti[a] = true;
        solveNQueens(n, row + 1, col, diag, anti, count);
        col[c] = diag[d] = anti[a] = false;           // undo
    }
}
```

### Complexity of backtracking

- **Upper bound = number of nodes in the decision tree × work per node.** For permutations that is `O(n · n!)` — `n!` leaves, `O(n)` to copy each result.
- **Pruning does not change the asymptotic bound**, only the practical runtime. State the unpruned bound, then say "pruning cuts this dramatically in practice but the worst case is unchanged."
- **Do not claim an exponential algorithm is "fast because of pruning"** unless you can characterise the pruned search space. Interviewers push back on this.

**Gotcha:** `out.push_back(cur)` copies the whole vector. For `2ⁿ` subsets of `n` elements that copying is `O(n · 2ⁿ)` total and genuinely dominates — it is why the complexity is `O(n · 2ⁿ)` and not `O(2ⁿ)`. Getting that factor of `n` right distinguishes a careful analysis from a hand-waved one.

Full treatment: `deep-dives/backtracking-and-combinatorics.deep-dive.md`

---
## Dynamic Programming

The most feared and most learnable section. DP is not a trick — it is backtracking plus a cache, applied when the search tree revisits states.

### Identifying a DP problem

A problem is DP if **both** hold:

1. **Optimal substructure** — the optimal answer is composed of optimal answers to smaller subproblems.
2. **Overlapping subproblems** — the naive recursion solves the same subproblem many times. (Without this, it is divide and conquer, not DP.)

**Surface signals in the problem statement:**

- **"How many ways to..."** — counting DP.
- **"Minimum / maximum cost, length, value"** with sequential choices — optimisation DP.
- **"Is it possible to..."** over a budget or target — boolean DP.
- **"Longest / shortest subsequence or substring"** — sequence DP.
- **Constraints are small in one dimension** (`n ≤ 100`, `W ≤ 10⁴`, `k ≤ 20`) — the small dimension is usually a DP state axis.
- **Greedy gives a counterexample** — if you can construct a case where the locally best choice loses, DP is the fallback.

### State definition discipline

This is where candidates fail, not in the coding.

1. **Write `dp[...]` as an English sentence first.** "`dp[i][w]` = the maximum value achievable using the first `i` items with capacity exactly `w`." If you cannot say the sentence, you do not have a state.
2. **Decide inclusive or exclusive and never waver.** "first `i` items" (exclusive of index `i`) versus "ending at index `i`" (inclusive) change every index in the recurrence.
3. **The state must be sufficient** — given the state, the future must be independent of how you got there. If it is not, you are missing a dimension.
4. **Write the transition as an equation** before touching code.
5. **Enumerate the base cases explicitly**, including the empty case.
6. **Choose an iteration order** that guarantees every dependency is computed before it is read.

> **Key insight:** the question "what is the smallest piece of information about the past that the future actually depends on?" *is* the state definition. Everything else is bookkeeping.

### Top-down vs bottom-up

| | Top-down (memoization) | Bottom-up (tabulation) |
|---|---|---|
| Form | recursion + cache | loops over a table |
| Written from | the recurrence directly | the recurrence plus an explicit order |
| Computes | only reachable states | all states |
| Speed | slower (call overhead, hashing) | faster, cache-friendly |
| Stack risk | O(depth) — can overflow | none |
| Space optimisation | hard | easy (rolling array) |
| Best when | state space is sparse or irregular; transitions are awkward to order | state space is dense; you need the constant factor or the space saving |
| Interview use | derive here first | convert to this if asked to optimise |

**The recommended interview sequence:** brute-force recursion → add memoization → convert to tabulation → optimise space. Narrating those four steps demonstrates the whole thought process, and you can stop at any point if time runs out.

```cpp
// Same problem, both forms: climbing stairs (1 or 2 steps at a time).

// Top-down.
int climbMemo(int n, std::vector<int>& memo) {
    if (n <= 2) return std::max(n, 1);
    if (memo[n] != -1) return memo[n];
    return memo[n] = climbMemo(n - 1, memo) + climbMemo(n - 2, memo);
}

// Bottom-up, O(n) space.
int climbTab(int n) {
    if (n <= 2) return std::max(n, 1);
    std::vector<int> dp(n + 1);
    dp[1] = 1; dp[2] = 2;
    for (int i = 3; i <= n; ++i) dp[i] = dp[i - 1] + dp[i - 2];
    return dp[n];
}

// Bottom-up, O(1) space — the rolling-variable optimisation.
int climbOpt(int n) {
    if (n <= 2) return std::max(n, 1);
    int prev2 = 1;
    int prev1 = 2;
    for (int i = 3; i <= n; ++i) {
        int cur = prev1 + prev2;
        prev2 = prev1;
        prev1 = cur;
    }
    return prev1;
}
```

### Space optimisation: the rolling array

If `dp[i]` depends only on `dp[i-1]` (and maybe `dp[i-2]`), you never need the full table.

- **Two rows → two vectors**, swapped each iteration.
- **One row, iterated in the right direction** — this is the 0/1 knapsack trick below.
- **Scalar variables** when the dependency is on a constant number of previous cells.
- **You lose reconstruction** — if the problem asks for the actual subsequence, not just its length, keep the full table or store parent pointers. Flag this trade-off when you propose the optimisation.

---

### DP family recognition table

| Family | Recognise it by | Typical state | Transition shape | Complexity |
|---|---|---|---|---|
| **Linear / 1D** | choices along a sequence, each depends on 1-2 predecessors | `dp[i]` = best for prefix ending at/through `i` | `dp[i] = f(dp[i-1], dp[i-2])` | O(n) time, O(1) space |
| **0/1 knapsack** | pick-or-skip each item once, bounded capacity | `dp[i][w]` | `max(skip, take)` | O(nW) time, O(W) space |
| **Unbounded knapsack** | unlimited copies of each item (coin change) | `dp[w]` | `dp[w] = min(dp[w], dp[w-c]+1)` | O(nW) time, O(W) space |
| **LIS** | "longest increasing/decreasing subsequence", chains, Russian dolls | `dp[i]` = best ending at `i`, or a tails array | `dp[i] = max(dp[j])+1` for `j<i` | O(n²) or O(n log n) |
| **Two-sequence (LCS / edit distance)** | two strings/arrays compared | `dp[i][j]` = answer for prefixes | match → diagonal; mismatch → min/max of neighbours | O(nm) time, O(min(n,m)) space |
| **Interval DP** | "merge/burst/remove in some order", answer over `[l, r]` | `dp[l][r]` | split at `k` in `(l, r)` | O(n³) |
| **Tree DP** | tree input, each node's answer depends on children | `dp[node][state]` | combine children in post-order | O(n · states) |
| **Bitmask DP** | `n ≤ 20`, "visit all", assignment/matching, TSP | `dp[mask][i]` | add one unset bit | O(2ⁿ · n²) |
| **Digit DP** | "count numbers in `[L, R]` with property P" | `dp[pos][tight][state]` | digit by digit | O(digits · states · 10) |
| **Grid DP** | path counting/minimising on a matrix | `dp[r][c]` | from top/left | O(rc) time, O(c) space |

---

### 1D DP: house robber

**State:** `dp[i]` = maximum money robbable from the first `i` houses.
**Transition:** `dp[i] = max(dp[i-1], dp[i-2] + nums[i-1])` — skip house `i`, or rob it and add the best from two back.

```cpp
int rob(const std::vector<int>& nums) {               // O(n) time, O(1) space
    int prev2 = 0;                                    // best up to i-2
    int prev1 = 0;                                    // best up to i-1
    for (int x : nums) {
        int cur = std::max(prev1, prev2 + x);
        prev2 = prev1;
        prev1 = cur;
    }
    return prev1;
}
```

```
nums = [2, 7, 9, 3, 1]

i      -    0    1    2    3    4
x      -    2    7    9    3    1
prev2  0    0    2    7   11   11
prev1  0    2    7   11   11   12
            ^    ^    ^    ^    ^
         max(0,  max(2, max(7, max(11, max(11,
         0+2)=2  0+7)=7 2+9)=11 7+3)=11 11+1)=12
answer = 12  (rob houses 0, 2, 4 -> 2+9+1 = 12)
```

---

### 0/1 knapsack

**State:** `dp[i][w]` = maximum value using the first `i` items with total weight `≤ w`.
**Transition:** `dp[i][w] = max(dp[i-1][w], dp[i-1][w - wt[i-1]] + val[i-1])`.

```cpp
// Full 2D table: O(nW) time, O(nW) space.
int knapsack2D(const std::vector<int>& wt, const std::vector<int>& val, int W) {
    int n = static_cast<int>(wt.size());
    std::vector<std::vector<int>> dp(n + 1, std::vector<int>(W + 1, 0));
    for (int i = 1; i <= n; ++i) {
        for (int w = 0; w <= W; ++w) {
            dp[i][w] = dp[i - 1][w];                                   // skip item i
            if (wt[i - 1] <= w) {
                dp[i][w] = std::max(dp[i][w], dp[i - 1][w - wt[i - 1]] + val[i - 1]);
            }
        }
    }
    return dp[n][W];
}

// Rolling 1D: O(nW) time, O(W) space. Capacity loop MUST run backwards.
int knapsack1D(const std::vector<int>& wt, const std::vector<int>& val, int W) {
    std::vector<int> dp(W + 1, 0);
    for (size_t i = 0; i < wt.size(); ++i) {
        for (int w = W; w >= wt[i]; --w) {                             // backwards!
            dp[w] = std::max(dp[w], dp[w - wt[i]] + val[i]);
        }
    }
    return dp[W];
}
```

```
items (wt, val): (1,1) (3,4) (4,5) (5,7),  W = 7

 dp[i][w]    w=0  1  2  3  4  5  6  7
 i=0 (none)    0  0  0  0  0  0  0  0
 i=1 (1,1)     0  1  1  1  1  1  1  1
 i=2 (3,4)     0  1  1  4  5  5  5  5
 i=3 (4,5)     0  1  1  4  5  6  6  9     <- dp[3][7] = max(5, dp[2][3]+5 = 9)
 i=4 (5,7)     0  1  1  4  5  7  8  9

 answer dp[4][7] = 9  (items 2 and 3: weight 3+4=7, value 4+5=9)
```

> **Key insight:** the backwards capacity loop in the 1D version is the entire difference between 0/1 and unbounded knapsack. Backwards reads `dp[w - wt]` from the *previous* item's row (each item used at most once); forwards reads it from the *current* row (each item reusable). Two characters, completely different problem.

### Unbounded knapsack: coin change

```cpp
// Fewest coins summing to `amount`; -1 if impossible. O(n·amount) time, O(amount) space.
int coinChange(const std::vector<int>& coins, int amount) {
    const int INF = amount + 1;
    std::vector<int> dp(amount + 1, INF);
    dp[0] = 0;
    for (int a = 1; a <= amount; ++a) {
        for (int c : coins) {
            if (c <= a) dp[a] = std::min(dp[a], dp[a - c] + 1);
        }
    }
    return dp[amount] >= INF ? -1 : dp[amount];
}
```

| Variant | Loop order | Counts |
|---|---|---|
| Fewest coins | either order | — |
| **Number of combinations** (order-insensitive) | coins **outer**, amount inner | `{1,2}` and `{2,1}` count once |
| **Number of permutations** (order-sensitive) | amount **outer**, coins inner | `{1,2}` and `{2,1}` count twice |

**Gotcha:** the combinations-vs-permutations loop order is the single most common coin-change bug, and interviewers ask for both variants precisely because swapping the loops is a one-line change that most candidates cannot explain. The outer loop is the dimension you are *not* allowed to revisit.

---

### Longest Increasing Subsequence

**O(n²) version — state:** `dp[i]` = length of the LIS **ending at** index `i`.

```cpp
int lisQuadratic(const std::vector<int>& a) {         // O(n^2) time, O(n) space
    int n = static_cast<int>(a.size());
    if (n == 0) return 0;
    std::vector<int> dp(n, 1);
    int best = 1;
    for (int i = 1; i < n; ++i) {
        for (int j = 0; j < i; ++j) {
            if (a[j] < a[i]) dp[i] = std::max(dp[i], dp[j] + 1);
        }
        best = std::max(best, dp[i]);
    }
    return best;
}
```

**O(n log n) version — patience sorting.** `tails[k]` holds the smallest possible tail value of any increasing subsequence of length `k+1`. `tails` is sorted, so each element is placed with a binary search.

```cpp
int lisNLogN(const std::vector<int>& a) {             // O(n log n) time, O(n) space
    std::vector<int> tails;
    for (int x : a) {
        auto it = std::lower_bound(tails.begin(), tails.end(), x);  // strictly increasing
        if (it == tails.end()) tails.push_back(x);                  // extends the LIS
        else                   *it = x;                             // better tail, same length
    }
    return static_cast<int>(tails.size());
}
```

```
a = [10, 9, 2, 5, 3, 7, 101, 18]

x=10   tails = [10]
x=9    replace 10         tails = [9]
x=2    replace 9          tails = [2]
x=5    append             tails = [2, 5]
x=3    replace 5          tails = [2, 3]
x=7    append             tails = [2, 3, 7]
x=101  append             tails = [2, 3, 7, 101]
x=18   replace 101        tails = [2, 3, 7, 18]

length = 4   (an LIS is 2,3,7,18 or 2,3,7,101)
```

- **`tails` is NOT the LIS itself** — only its length is meaningful. Reconstructing the actual subsequence needs parent indices.
- **Strictly increasing uses `lower_bound`; non-decreasing uses `upper_bound`.** One word in the problem statement flips it.
- **"Russian doll envelopes", "max chain of pairs", "minimum removals to make increasing"** are all LIS in disguise.

---

### Two-sequence DP: LCS and edit distance

**LCS state:** `dp[i][j]` = length of the longest common subsequence of `a[0..i)` and `b[0..j)`.

```cpp
int lcs(const std::string& a, const std::string& b) {          // O(nm) time, O(nm) space
    int n = static_cast<int>(a.size());
    int m = static_cast<int>(b.size());
    std::vector<std::vector<int>> dp(n + 1, std::vector<int>(m + 1, 0));
    for (int i = 1; i <= n; ++i) {
        for (int j = 1; j <= m; ++j) {
            if (a[i - 1] == b[j - 1]) dp[i][j] = dp[i - 1][j - 1] + 1;
            else                      dp[i][j] = std::max(dp[i - 1][j], dp[i][j - 1]);
        }
    }
    return dp[n][m];
}
```

```
a = "abcde", b = "ace"      dp[i][j]

          ""   a   c   e
     ""    0   0   0   0
     a     0   1   1   1
     b     0   1   1   1
     c     0   1   2   2
     d     0   1   2   2
     e     0   1   2   3     <- LCS = "ace", length 3

match -> take the diagonal + 1;  mismatch -> max(up, left)
```

**Edit distance (Levenshtein) state:** `dp[i][j]` = minimum operations to turn `a[0..i)` into `b[0..j)`.

```cpp
int editDistance(const std::string& a, const std::string& b) { // O(nm) time, O(m) space
    int n = static_cast<int>(a.size());
    int m = static_cast<int>(b.size());
    std::vector<int> prev(m + 1);
    std::vector<int> cur(m + 1);
    for (int j = 0; j <= m; ++j) prev[j] = j;                  // delete-all baseline
    for (int i = 1; i <= n; ++i) {
        cur[0] = i;
        for (int j = 1; j <= m; ++j) {
            if (a[i - 1] == b[j - 1]) {
                cur[j] = prev[j - 1];                          // free match
            } else {
                cur[j] = 1 + std::min({ prev[j - 1],           // replace
                                        prev[j],               // delete from a
                                        cur[j - 1] });         // insert into a
            }
        }
        std::swap(prev, cur);
    }
    return prev[m];
}
```

| Cell read | Operation | Meaning |
|---|---|---|
| `dp[i-1][j-1]` | replace (or free match) | consume one char from both |
| `dp[i-1][j]` | delete from `a` | consume one char from `a` only |
| `dp[i][j-1]` | insert into `a` | consume one char from `b` only |

**Interview signal:** being able to point at a cell in the table and name which of the three operations produced it — rather than reciting `1 + min(...)` — is how you prove you derived the recurrence rather than memorised it.

---

### Interval DP

**Recognise it when** the answer for a range depends on choosing a split point or a last-removed element inside it: matrix chain multiplication, burst balloons, minimum cost to merge stones, palindromic partitioning.

**State:** `dp[l][r]` = best value for the subarray `[l, r]`.
**Transition:** iterate a split/last point `k` strictly inside, combining `dp[l][k]` and `dp[k][r]`.
**Order:** by increasing interval **length**, so sub-intervals are always ready.

```cpp
// Burst balloons: bursting i gives nums[l]*nums[i]*nums[r] where l,r are the
// surviving neighbours. Think of i as the LAST balloon burst in (l, r).
int maxCoins(std::vector<int> nums) {                 // O(n^3) time, O(n^2) space
    nums.insert(nums.begin(), 1);
    nums.push_back(1);                                // sentinels
    int n = static_cast<int>(nums.size());
    std::vector<std::vector<int>> dp(n, std::vector<int>(n, 0));
    for (int len = 2; len < n; ++len) {               // len = distance between boundaries
        for (int l = 0; l + len < n; ++l) {
            int r = l + len;
            for (int k = l + 1; k < r; ++k) {         // k is burst LAST
                dp[l][r] = std::max(dp[l][r],
                                    dp[l][k] + dp[k][r] + nums[l] * nums[k] * nums[r]);
            }
        }
    }
    return dp[0][n - 1];
}
```

> **Key insight:** the reframing from "which balloon do I burst first" to "which balloon do I burst **last**" is what makes the subproblems independent. First-burst leaves two halves whose neighbours depend on each other; last-burst leaves two halves bounded by fixed sentinels. Recognising when to reverse the decision order is the core interval-DP skill.

---

### DP on trees

**State:** `dp[node][k]` where `k` is a small per-node state (taken/not taken, colour, depth parity).
**Order:** post-order — children before parent.

```cpp
// House robber III: cannot rob a node and its direct child.
// Returns {best if this node is NOT robbed, best if it IS robbed}.
struct TreeNode { int val; TreeNode* left; TreeNode* right; };

std::pair<int,int> robTree(TreeNode* node) {          // O(n) time, O(h) stack
    if (node == nullptr) return {0, 0};
    auto [lSkip, lTake] = robTree(node->left);
    auto [rSkip, rTake] = robTree(node->right);
    int skip = std::max(lSkip, lTake) + std::max(rSkip, rTake);   // children free to choose
    int take = node->val + lSkip + rSkip;                         // children must be skipped
    return {skip, take};
}
// answer: std::max(robTree(root).first, robTree(root).second)
```

- **Returning a tuple from the recursion is the idiom** — one post-order pass, no global table.
- **Rerooting technique** (compute answers for all roots in O(n)) is the advanced follow-up; name it if asked for "answer for every node as root".

---

### Bitmask DP

**Recognise it when** `n ≤ 20` and the problem is "visit/assign/cover all elements" — travelling salesman, task assignment, minimum set cover over a small universe.

**State:** `dp[mask][i]` = best cost having visited exactly the set `mask`, currently at `i`.

```cpp
// TSP: minimum cost Hamiltonian path starting at 0 and visiting all n nodes.
// O(2^n * n^2) time, O(2^n * n) space. Practical up to n ~ 20.
int tsp(const std::vector<std::vector<int>>& cost) {
    int n = static_cast<int>(cost.size());
    const int INF = 1e9;
    std::vector<std::vector<int>> dp(1 << n, std::vector<int>(n, INF));
    dp[1][0] = 0;                                     // only node 0 visited, standing on it
    for (int mask = 1; mask < (1 << n); ++mask) {
        for (int i = 0; i < n; ++i) {
            if (dp[mask][i] == INF) continue;
            if (!(mask & (1 << i))) continue;
            for (int j = 0; j < n; ++j) {
                if (mask & (1 << j)) continue;        // j already visited
                int nmask = mask | (1 << j);
                dp[nmask][j] = std::min(dp[nmask][j], dp[mask][i] + cost[i][j]);
            }
        }
    }
    int best = INF;
    for (int i = 0; i < n; ++i) best = std::min(best, dp[(1 << n) - 1][i]);
    return best;
}
```

| `n` | `2ⁿ` | `2ⁿ · n²` | Feasible? |
|---|---|---|---|
| 15 | 32,768 | ~7.4 M | comfortably |
| 20 | 1,048,576 | ~4.2 × 10⁸ | borderline, needs a tight loop |
| 25 | 33.5 M | ~2 × 10¹⁰ | no |

**Gotcha:** `1 << n` with `n ≥ 31` is undefined behaviour on a 32-bit `int` — use `1LL << n`, or better, recognise that `n ≥ 31` means bitmask DP was the wrong approach anyway. Also note `dp` for `n = 20` is 20 million ints ≈ 80 MB; mention the memory, because it is often the real constraint rather than time.

**Interview signal:** spotting `n ≤ 20` in the constraints and saying "that cap is there because the intended solution is exponential in `n` — probably bitmask DP over subsets" before analysing the problem at all is the fastest possible demonstration of constraint-reading skill.

Full treatment: `deep-dives/dynamic-programming-mastery.deep-dive.md`

---
## Graphs

### Representations

| | Adjacency list | Adjacency matrix | Edge list |
|---|---|---|---|
| Space | O(V + E) | O(V²) | O(E) |
| "Is `u-v` an edge?" | O(deg(u)) | **O(1)** | O(E) |
| Iterate neighbours of `u` | **O(deg(u))** | O(V) | O(E) |
| Add an edge | O(1) | O(1) | O(1) |
| Best for | sparse graphs — almost everything | dense graphs, Floyd-Warshall, small V | Kruskal, sorting edges by weight |
| C++ type | `vector<vector<int>>` | `vector<vector<int>>` sized V×V | `vector<tuple<int,int,int>>` |

- **Default to the adjacency list.** Real graphs are sparse; `E ≈ V` not `V²`.
- **Use a matrix when `V ≤ 500`** and you need O(1) edge lookups or Floyd-Warshall.
- **Grids are implicit graphs** — do not build an adjacency list for a matrix; the neighbours are `(r±1, c)` and `(r, c±1)`.

```cpp
// Build an adjacency list from an edge list (0-indexed, undirected).
std::vector<std::vector<int>> buildGraph(int n, const std::vector<std::pair<int,int>>& edges) {
    std::vector<std::vector<int>> g(n);
    for (const auto& [u, v] : edges) {
        g[u].push_back(v);
        g[v].push_back(u);                            // drop this line for a directed graph
    }
    return g;
}

// Grid neighbour iteration — the four-direction idiom.
const int DR[4] = {-1, 1, 0, 0};
const int DC[4] = {0, 0, -1, 1};
```

---

### BFS and DFS

| | BFS | DFS |
|---|---|---|
| Structure | queue | stack / recursion |
| Finds | **shortest path in an unweighted graph** | any path; natural for structure |
| Memory | O(width) — can be huge on wide graphs | O(depth) |
| Natural for | level-order, shortest hops, multi-source spread | cycle detection, topological sort, SCC, connected components, backtracking |
| Complexity | O(V + E) | O(V + E) |

```cpp
// BFS with level tracking. O(V + E).
std::vector<int> bfsDistances(const std::vector<std::vector<int>>& g, int src) {
    std::vector<int> dist(g.size(), -1);
    std::queue<int> q;
    dist[src] = 0;
    q.push(src);
    while (!q.empty()) {
        int u = q.front();
        q.pop();
        for (int v : g[u]) {
            if (dist[v] != -1) continue;              // already discovered
            dist[v] = dist[u] + 1;
            q.push(v);
        }
    }
    return dist;
}

// Level-by-level BFS, when you need to act per level (e.g. "minimum rounds").
int bfsLevels(const std::vector<std::vector<int>>& g, int src) {
    std::vector<bool> seen(g.size(), false);
    std::queue<int> q;
    q.push(src);
    seen[src] = true;
    int level = 0;
    while (!q.empty()) {
        int sz = static_cast<int>(q.size());          // snapshot THIS level's size
        for (int i = 0; i < sz; ++i) {
            int u = q.front(); q.pop();
            for (int v : g[u]) {
                if (seen[v]) continue;
                seen[v] = true;
                q.push(v);
            }
        }
        ++level;
    }
    return level;
}

// Iterative DFS — no recursion depth limit.
void dfsIterative(const std::vector<std::vector<int>>& g, int src, std::vector<bool>& seen) {
    std::vector<int> st{src};
    seen[src] = true;
    while (!st.empty()) {
        int u = st.back(); st.pop_back();
        for (int v : g[u]) {
            if (seen[v]) continue;
            seen[v] = true;                           // mark on PUSH, not on pop
            st.push_back(v);
        }
    }
}
```

> **Key insight:** mark a node visited when you **enqueue/push** it, not when you dequeue it. Marking on dequeue allows the same node to be queued many times through different predecessors, turning O(V + E) into something far worse and sometimes into an infinite loop. This is the single most common BFS bug.

**Multi-source BFS** — push every source with distance 0 before the loop starts. It computes, in one O(V+E) pass, the distance from each node to its *nearest* source. The recognisable prompts are "rotting oranges", "walls and gates", "nearest 0 in a matrix".

---

### Topological sort

Defined only for a **directed acyclic graph**. Produces an ordering where every edge `u → v` has `u` before `v`.

```cpp
// Kahn's algorithm (BFS). Returns {} if the graph has a cycle. O(V + E).
std::vector<int> topoKahn(int n, const std::vector<std::vector<int>>& g) {
    std::vector<int> indeg(n, 0);
    for (int u = 0; u < n; ++u) for (int v : g[u]) ++indeg[v];

    std::queue<int> q;
    for (int u = 0; u < n; ++u) if (indeg[u] == 0) q.push(u);

    std::vector<int> order;
    while (!q.empty()) {
        int u = q.front(); q.pop();
        order.push_back(u);
        for (int v : g[u]) {
            if (--indeg[v] == 0) q.push(v);
        }
    }
    return static_cast<int>(order.size()) == n ? order : std::vector<int>{};
}

// DFS variant: reverse post-order. Also detects cycles via a 3-colour state.
bool topoDfs(int u, const std::vector<std::vector<int>>& g,
             std::vector<int>& state, std::vector<int>& out) {
    state[u] = 1;                                     // 1 = in the current recursion stack
    for (int v : g[u]) {
        if (state[v] == 1) return false;              // back edge -> cycle
        if (state[v] == 0 && !topoDfs(v, g, state, out)) return false;
    }
    state[u] = 2;                                     // 2 = fully processed
    out.push_back(u);                                 // post-order
    return true;                                      // caller must std::reverse(out)
}
```

| | Kahn (BFS) | DFS reverse post-order |
|---|---|---|
| Cycle detection | order size < n | grey node revisited |
| Lexicographically smallest order | yes, swap the queue for a `priority_queue` | no |
| Natural output order | already correct | must be reversed |
| Iterative | yes | recursive by default |

**Recognise it when the problem says:** "course prerequisites", "build order", "task dependencies", "alien dictionary", "can all tasks be finished".

---

### Shortest path family

| Algorithm | Graph type | Negative weights | Negative cycle detection | Complexity | Use when |
|---|---|---|---|---|---|
| **BFS** | unweighted | n/a | n/a | O(V + E) | all edges cost the same — do not reach for Dijkstra |
| **0-1 BFS** (deque) | weights ∈ {0, 1} | no | no | O(V + E) | binary edge costs, e.g. "free to move, 1 to break a wall" |
| **Dijkstra** | non-negative weights | **no** | no | O((V + E) log V) | the default weighted single-source |
| **Bellman-Ford** | any | **yes** | **yes** | O(V · E) | negative edges, or you must detect a negative cycle |
| **SPFA** (queue-based BF) | any | yes | yes | O(V·E) worst, fast in practice | pragmatic Bellman-Ford; worst case unchanged |
| **Floyd-Warshall** | any | yes | yes (negative diagonal) | O(V³), O(V²) space | **all pairs**, dense, V ≲ 500 |
| **Johnson** | any | yes | yes | O(V·E + V·E log V) | all pairs on a sparse graph with negative edges |
| **A\*** | weighted + admissible heuristic | no | no | O(E) with a perfect heuristic | single target, good geometric heuristic available |
| **DAG shortest path** | DAG, any weights | yes | n/a (acyclic) | **O(V + E)** | the graph is acyclic — relax in topological order |

```cpp
// Dijkstra with a lazy-deletion priority_queue. O((V + E) log V).
std::vector<long long> dijkstra(int n,
        const std::vector<std::vector<std::pair<int,int>>>& g, int src) {
    const long long INF = std::numeric_limits<long long>::max();
    std::vector<long long> dist(n, INF);
    using Node = std::pair<long long, int>;           // {distance, vertex}
    std::priority_queue<Node, std::vector<Node>, std::greater<Node>> pq;

    dist[src] = 0;
    pq.emplace(0LL, src);

    while (!pq.empty()) {
        auto [d, u] = pq.top();
        pq.pop();
        if (d > dist[u]) continue;                    // stale entry — the lazy-deletion step
        for (const auto& [v, w] : g[u]) {
            long long nd = d + w;
            if (nd < dist[v]) {
                dist[v] = nd;
                pq.emplace(nd, v);                    // push a duplicate instead of decrease-key
            }
        }
    }
    return dist;
}
```

**Why Dijkstra breaks on negative edges:** it finalises a node the first time it is popped, on the assumption that no later path can be shorter. A negative edge violates that assumption, so a finalised node can become wrong and is never revisited.

```
   (A) --5--> (B)
    |          |
    2         -4
    |          v
    +------> (C)

Textbook Dijkstra finalises C at dist 2 before B, missing A->B->C = 5 + (-4) = 1.
```

```cpp
// Bellman-Ford: V-1 relaxation rounds, then one more to detect negative cycles.
bool bellmanFord(int n, const std::vector<std::tuple<int,int,int>>& edges,
                 int src, std::vector<long long>& dist) {
    const long long INF = std::numeric_limits<long long>::max();
    dist.assign(n, INF);
    dist[src] = 0;
    for (int round = 0; round < n - 1; ++round) {
        bool changed = false;
        for (const auto& [u, v, w] : edges) {
            if (dist[u] == INF) continue;
            if (dist[u] + w < dist[v]) { dist[v] = dist[u] + w; changed = true; }
        }
        if (!changed) break;                          // early exit: already converged
    }
    for (const auto& [u, v, w] : edges) {             // one extra round
        if (dist[u] != INF && dist[u] + w < dist[v]) return false;   // negative cycle
    }
    return true;
}

// Floyd-Warshall: all-pairs. dist is V x V, initialised with INF / 0 on the diagonal.
void floydWarshall(std::vector<std::vector<long long>>& dist) {
    int n = static_cast<int>(dist.size());
    const long long INF = std::numeric_limits<long long>::max() / 4;
    for (int k = 0; k < n; ++k) {                     // k MUST be the outermost loop
        for (int i = 0; i < n; ++i) {
            if (dist[i][k] >= INF) continue;
            for (int j = 0; j < n; ++j) {
                if (dist[k][j] >= INF) continue;
                dist[i][j] = std::min(dist[i][j], dist[i][k] + dist[k][j]);
            }
        }
    }
}
```

**Gotcha:** in Floyd-Warshall the intermediate-vertex loop `k` must be the **outermost**. The recurrence is `dp[k][i][j] = min(dp[k-1][i][j], dp[k-1][i][k] + dp[k-1][k][j])`; putting `k` inside means you read a layer that has not been computed yet and silently get wrong answers on some graphs. A negative value on the diagonal after the run means a negative cycle through that vertex.

**A\* in brief:** Dijkstra with the priority changed from `g(n)` to `f(n) = g(n) + h(n)`, where `h` is a heuristic estimate of the remaining distance.

| Property of `h` | Consequence |
|---|---|
| Never overestimates (**admissible**) | Result is optimal |
| Also satisfies the triangle inequality (**consistent**) | No node needs reopening |
| `h = 0` | Degenerates to Dijkstra |
| Perfect `h` | Walks straight to the target |

- **Standard heuristic** — Manhattan distance on a grid is the standard admissible heuristic.

---

### Minimum spanning tree

| | Kruskal | Prim |
|---|---|---|
| Approach | sort all edges, add if it joins two components | grow one tree, always take the cheapest outgoing edge |
| Data structure | **union-find** | **priority queue** |
| Complexity | O(E log E) | O(E log V) with a binary heap |
| Best for | sparse graphs, edge list already available | dense graphs, adjacency matrix (O(V²) without a heap) |
| Handles disconnected input | yields a minimum spanning **forest** | only reaches one component |

```cpp
// Kruskal using the DSU above. Returns total weight, or -1 if disconnected.
long long kruskal(int n, std::vector<std::tuple<int,int,int>> edges) {   // {w, u, v}
    std::sort(edges.begin(), edges.end());
    DSU dsu(n);
    long long total = 0;
    int used = 0;
    for (const auto& [w, u, v] : edges) {
        if (dsu.unite(u, v)) { total += w; ++used; }
    }
    return used == n - 1 ? total : -1;
}
```

- **Both are greedy and both are provably optimal** via the cut property: for any cut of the graph, the lightest crossing edge is in some MST.
- **Ties in edge weights** mean the MST is not unique, but its total weight is.
- **"Minimum cost to connect all points/cities"** is the standard disguised MST prompt; for a complete graph on points, Prim with an O(V²) dense implementation beats Kruskal's O(V² log V) sort.

---

### Cycle detection

| Graph | Method | Key detail |
|---|---|---|
| **Undirected** | DFS with a parent check | ignore the edge back to the immediate parent; any other visited neighbour is a cycle |
| **Undirected** | union-find | an edge whose endpoints are already connected closes a cycle |
| **Directed** | DFS with 3 colours | white = unvisited, **grey = on the current stack**, black = done; an edge to grey is a back edge → cycle |
| **Directed** | Kahn's topological sort | fewer than `n` nodes emitted → cycle |

```cpp
// Undirected cycle detection via DFS.
bool hasCycleUndirected(int u, int parent, const std::vector<std::vector<int>>& g,
                        std::vector<bool>& seen) {
    seen[u] = true;
    for (int v : g[u]) {
        if (v == parent) continue;                    // the edge we arrived on
        if (seen[v]) return true;
        if (hasCycleUndirected(v, u, g, seen)) return true;
    }
    return false;
}
```

**Gotcha:** the parent check works only for simple graphs. With **parallel edges** between `u` and `v`, skipping "the parent" wrongly skips a genuine 2-cycle — track the edge id you arrived on, not the parent vertex. Similarly, a **self-loop** is a cycle that a naive parent check misses.

---

### Bipartite checking (2-colouring)

A graph is bipartite iff it has no odd-length cycle. BFS-colour it: give the source colour 0, every neighbour the opposite colour, and fail if an already-coloured neighbour matches the current node.

```cpp
bool isBipartite(const std::vector<std::vector<int>>& g) {      // O(V + E)
    int n = static_cast<int>(g.size());
    std::vector<int> color(n, -1);
    for (int s = 0; s < n; ++s) {                     // handle disconnected components
        if (color[s] != -1) continue;
        color[s] = 0;
        std::queue<int> q;
        q.push(s);
        while (!q.empty()) {
            int u = q.front(); q.pop();
            for (int v : g[u]) {
                if (color[v] == -1) { color[v] = color[u] ^ 1; q.push(v); }
                else if (color[v] == color[u]) return false;
            }
        }
    }
    return true;
}
```

**Recognise it when the problem says:** "split into two groups", "possible bipartition", "is this scheduling conflict-free", "dislikes between people".

---

### Strongly connected components

An SCC of a directed graph is a maximal set of vertices where every vertex reaches every other.

| Algorithm | Passes | Idea | Complexity |
|---|---|---|---|
| **Kosaraju** | 2 DFS | DFS to get finish order; DFS on the **transposed** graph in reverse finish order — each tree is one SCC | O(V + E) |
| **Tarjan** | 1 DFS | track `disc[u]` (discovery time) and `low[u]` (lowest reachable discovery time via the stack); `low[u] == disc[u]` marks an SCC root | O(V + E) |

- **Kosaraju is easier to explain**, Tarjan is one pass and constant-factor faster.
- **Both produce SCCs in an order useful for condensation** — contracting each SCC to a single node yields a DAG, on which you can run DP or topological sort.
- **Tarjan's `low`-link machinery also gives bridges and articulation points** with a small modification; mention this if asked about "critical connections in a network".

**Interview signal:** for an SCC question, stating "contract the SCCs into a condensation DAG and then run topological-order DP on it" is usually the actual insight being tested — the SCC algorithm itself is a library routine, the condensation is the modelling step.

Full treatment: `deep-dives/graph-algorithms-mastery.deep-dive.md`

---
## Trees

```cpp
struct TreeNode {
    int val;
    TreeNode* left;
    TreeNode* right;
    explicit TreeNode(int v) : val(v), left(nullptr), right(nullptr) {}
};
```

### Traversals

| Traversal | Order | Yields on a BST | Primary use |
|---|---|---|---|
| **Preorder** | node, left, right | — | serialise, copy a tree, top-down propagation |
| **Inorder** | left, node, right | **sorted sequence** | BST validation, k-th smallest |
| **Postorder** | left, right, node | — | free/delete a tree, bottom-up aggregation (height, tree DP) |
| **Level order** | breadth-first by depth | — | shortest path in the tree, per-level answers, right-side view |

All four are O(n) time. Recursive versions are O(h) stack; iterative versions are O(h) or O(w) explicit space.

```cpp
// Recursive — the three depth-first orders differ only in where you emit.
void preorder(TreeNode* r, std::vector<int>& out) {
    if (!r) return;
    out.push_back(r->val);
    preorder(r->left, out);
    preorder(r->right, out);
}

void inorder(TreeNode* r, std::vector<int>& out) {
    if (!r) return;
    inorder(r->left, out);
    out.push_back(r->val);
    inorder(r->right, out);
}

void postorder(TreeNode* r, std::vector<int>& out) {
    if (!r) return;
    postorder(r->left, out);
    postorder(r->right, out);
    out.push_back(r->val);
}
```

```cpp
// Iterative preorder: push right first so left is processed first.
std::vector<int> preorderIter(TreeNode* root) {
    std::vector<int> out;
    if (!root) return out;
    std::vector<TreeNode*> st{root};
    while (!st.empty()) {
        TreeNode* n = st.back(); st.pop_back();
        out.push_back(n->val);
        if (n->right) st.push_back(n->right);
        if (n->left)  st.push_back(n->left);
    }
    return out;
}

// Iterative inorder: walk left, emit, go right.
std::vector<int> inorderIter(TreeNode* root) {
    std::vector<int> out;
    std::vector<TreeNode*> st;
    TreeNode* cur = root;
    while (cur != nullptr || !st.empty()) {
        while (cur != nullptr) { st.push_back(cur); cur = cur->left; }
        cur = st.back(); st.pop_back();
        out.push_back(cur->val);
        cur = cur->right;
    }
    return out;
}

// Iterative postorder: do a modified preorder (node,right,left) and reverse.
std::vector<int> postorderIter(TreeNode* root) {
    std::vector<int> out;
    if (!root) return out;
    std::vector<TreeNode*> st{root};
    while (!st.empty()) {
        TreeNode* n = st.back(); st.pop_back();
        out.push_back(n->val);
        if (n->left)  st.push_back(n->left);
        if (n->right) st.push_back(n->right);
    }
    std::reverse(out.begin(), out.end());
    return out;
}

// Level order with explicit levels.
std::vector<std::vector<int>> levelOrder(TreeNode* root) {
    std::vector<std::vector<int>> out;
    if (!root) return out;
    std::queue<TreeNode*> q;
    q.push(root);
    while (!q.empty()) {
        int sz = static_cast<int>(q.size());
        std::vector<int> level;
        level.reserve(sz);
        for (int i = 0; i < sz; ++i) {
            TreeNode* n = q.front(); q.pop();
            level.push_back(n->val);
            if (n->left)  q.push(n->left);
            if (n->right) q.push(n->right);
        }
        out.push_back(std::move(level));
    }
    return out;
}
```

```
         1
       /   \
      2     3
     / \
    4   5

preorder   1 2 4 5 3
inorder    4 2 5 1 3
postorder  4 5 2 3 1
level      [1] [2,3] [4,5]
```

> **Key insight:** "reverse the postorder trick" (preorder with children swapped, then reversed) is the cleanest iterative postorder. The textbook two-stack version is equivalent; the one-stack-with-last-visited version is where candidates get stuck under time pressure.

---

### BST operations and validation

| Operation | Balanced | Degenerate (sorted insert) |
|---|---|---|
| Search / insert / erase | O(log n) | O(n) |
| Min / max | O(log n) | O(n) |
| Inorder traversal | O(n) | O(n) |
| k-th smallest (with subtree sizes) | O(log n) | O(n) |

```cpp
// Validation: pass down an open interval, NOT just a parent comparison.
bool isValidBST(TreeNode* node, long long lo, long long hi) {
    if (!node) return true;
    if (node->val <= lo || node->val >= hi) return false;
    return isValidBST(node->left,  lo, node->val)
        && isValidBST(node->right, node->val, hi);
}
// call: isValidBST(root, LLONG_MIN, LLONG_MAX);

// Insert (returns the new subtree root).
TreeNode* insertBST(TreeNode* root, int v) {
    if (!root) return new TreeNode(v);
    if (v < root->val) root->left  = insertBST(root->left, v);
    else if (v > root->val) root->right = insertBST(root->right, v);
    return root;
}

// Delete: the three cases — leaf, one child, two children.
TreeNode* deleteBST(TreeNode* root, int key) {
    if (!root) return nullptr;
    if (key < root->val)      root->left  = deleteBST(root->left, key);
    else if (key > root->val) root->right = deleteBST(root->right, key);
    else {
        if (!root->left)  { TreeNode* r = root->right; delete root; return r; }
        if (!root->right) { TreeNode* l = root->left;  delete root; return l; }
        TreeNode* succ = root->right;                 // inorder successor
        while (succ->left) succ = succ->left;
        root->val = succ->val;
        root->right = deleteBST(root->right, succ->val);
    }
    return root;
}
```

**Gotcha:** validating a BST by only comparing each node to its immediate parent is wrong. In the tree below every parent-child pair is locally valid but the tree is not a BST — `6` is in the left subtree of `5` and therefore must be `< 5`. Range propagation (or an inorder walk checking strict increase) is the correct method, and `long long` bounds avoid the `INT_MIN` node edge case.

```
        5
       / \
      3   8
     / \
    1   6        <- 6 > 5 but sits in the left subtree: INVALID
```

---

### Lowest common ancestor

| Method | Preprocess | Query | Space | Use when |
|---|---|---|---|---|
| **Naive recursive DFS** | none | O(n) | O(h) | one or few queries — the standard interview answer |
| **BST property** | none | O(h) | O(1) iterative | the tree is a BST: descend while both targets are on the same side |
| **Parent pointers + depth** | O(n) | O(h) | O(n) | nodes carry parents; lift the deeper node, then step both up |
| **Binary lifting** | O(n log n) | **O(log n)** | O(n log n) | many queries on a static tree |
| **Euler tour + sparse table RMQ** | O(n log n) | **O(1)** | O(n log n) | very many queries |

```cpp
// Naive LCA: the first node from which p and q diverge. O(n).
TreeNode* lca(TreeNode* root, TreeNode* p, TreeNode* q) {
    if (!root || root == p || root == q) return root;
    TreeNode* l = lca(root->left, p, q);
    TreeNode* r = lca(root->right, p, q);
    if (l && r) return root;                          // they split here
    return l ? l : r;                                 // both on one side (or neither)
}

// BST LCA: O(h), no recursion.
TreeNode* lcaBST(TreeNode* root, int p, int q) {
    while (root) {
        if (p < root->val && q < root->val)      root = root->left;
        else if (p > root->val && q > root->val) root = root->right;
        else return root;                             // split point, or equal to one of them
    }
    return nullptr;
}
```

```cpp
// Binary lifting: up[k][v] = the 2^k-th ancestor of v. Preprocess O(n log n), query O(log n).
struct BinaryLifting {
    int LOG;
    std::vector<std::vector<int>> up;
    std::vector<int> depth;

    BinaryLifting(int n, const std::vector<std::vector<int>>& children, int root)
        : LOG(1), depth(n, 0) {
        while ((1 << LOG) < n) ++LOG;
        ++LOG;
        up.assign(LOG, std::vector<int>(n, root));
        dfs(root, root, children);
        for (int k = 1; k < LOG; ++k)
            for (int v = 0; v < n; ++v)
                up[k][v] = up[k - 1][up[k - 1][v]];
    }

    void dfs(int v, int parent, const std::vector<std::vector<int>>& children) {
        up[0][v] = parent;
        for (int c : children[v]) {
            if (c == parent) continue;
            depth[c] = depth[v] + 1;
            dfs(c, v, children);
        }
    }

    int query(int a, int b) const {
        if (depth[a] < depth[b]) std::swap(a, b);
        int diff = depth[a] - depth[b];
        for (int k = 0; k < LOG; ++k)                 // lift a to b's depth
            if (diff & (1 << k)) a = up[k][a];
        if (a == b) return a;
        for (int k = LOG - 1; k >= 0; --k)            // lift both as high as possible
            if (up[k][a] != up[k][b]) { a = up[k][a]; b = up[k][b]; }
        return up[0][a];
    }
};
```

> **Key insight:** binary lifting works because every integer is a sum of distinct powers of two — jumping `13` levels is jumping `8 + 4 + 1`. The same table answers "k-th ancestor", "max edge on the path", and "sum along the path" with one extra array.

---

### Tree diameter

The longest path between any two nodes. Two standard methods:

- **One DFS returning height** — at each node, the longest path *through* it is `height(left) + height(right) + 2` edges; track a global maximum. O(n), works on any tree including weighted ones.
- **Two BFS passes** (unweighted trees only) — BFS from any node to find the farthest node `u`, then BFS from `u`; the farthest node from `u` is the other diameter endpoint. Simpler to explain, but only valid with non-negative weights and no cycles.

```cpp
// Diameter in edges, single post-order pass. Returns height; updates `best`.
int heightAndDiameter(TreeNode* node, int& best) {
    if (!node) return -1;                             // height of an empty subtree, in edges
    int lh = heightAndDiameter(node->left, best);
    int rh = heightAndDiameter(node->right, best);
    best = std::max(best, lh + rh + 2);               // path through this node
    return 1 + std::max(lh, rh);
}
```

**Gotcha:** the "longest path through this node" and "height returned to the parent" are different quantities. Returning the through-path to the parent is the classic bug — the parent can only use one downward branch, so the return value must be `1 + max(lh, rh)`, never the sum. This exact distinction recurs in "maximum path sum" and "longest univalue path".

---

### Serialize and deserialize

```cpp
// Preorder with explicit null markers — the simplest correct scheme.
void serializeHelper(TreeNode* node, std::string& out) {
    if (!node) { out += "#,"; return; }
    out += std::to_string(node->val) + ",";
    serializeHelper(node->left, out);
    serializeHelper(node->right, out);
}

std::string serialize(TreeNode* root) {
    std::string out;
    serializeHelper(root, out);
    return out;
}

TreeNode* deserializeHelper(const std::string& s, size_t& pos) {
    size_t comma = s.find(',', pos);
    std::string token = s.substr(pos, comma - pos);
    pos = comma + 1;
    if (token == "#") return nullptr;
    TreeNode* node = new TreeNode(std::stoi(token));
    node->left  = deserializeHelper(s, pos);
    node->right = deserializeHelper(s, pos);
    return node;
}

TreeNode* deserialize(const std::string& data) {
    size_t pos = 0;
    return deserializeHelper(data, pos);
}
```

- **Null markers are mandatory** — without them, preorder alone is ambiguous. `[1,2]` could be `2` as a left or right child.
- **Inorder alone is never enough**, even with markers, because the root position is unrecoverable.
- **Preorder + inorder** uniquely determines a tree only if all values are distinct — a good follow-up to raise yourself.
- **For a BST, preorder alone suffices** (bounds reconstruct the shape), which is a nice optimisation to mention.

---

### Balanced trees, conceptually

You will not implement these in a 45-minute interview. You must know what they guarantee.

| Tree | Balance invariant | Height bound | Rotations per insert/delete | Characteristic |
|---|---|---|---|---|
| **AVL** | heights of siblings differ by ≤ 1 | ≈ 1.44 log n | O(1) insert / O(log n) delete | strictly balanced → faster lookups |
| **Red-black** | no two consecutive red nodes; equal black-height on all paths | ≤ 2 log n | O(1) amortized | fewer rotations → faster writes; backs `std::map`/`std::set` |
| **B-tree / B+tree** | all leaves at the same depth, high fan-out | log_B n | node splits/merges | disk and page oriented — see `12-databases-storage` for index internals |
| **Treap / skip list** | randomised | O(log n) expected | expected O(1) | simpler to implement, probabilistic guarantee |

- **Red-black trees trade lookup speed for write speed** relative to AVL; that is why the STL chose them.
- **The guarantee you care about** is that the degenerate O(n) case of a plain BST cannot occur.
- **"What happens if you insert sorted data into a BST?"** — it degenerates into a linked list, O(n) per operation. That is the question balanced trees exist to answer.

---

### Heap as an implicit tree

A binary heap is a **complete** binary tree stored in a flat array — no pointers at all.

```
index:   0   1   2   3   4   5   6
value:  [9,  7,  8,  3,  5,  2,  1]

                9 (0)
              /      \
          7 (1)      8 (2)
         /    \      /    \
     3 (3)  5 (4) 2 (5)  1 (6)

parent(i) = (i - 1) / 2
left(i)   = 2i + 1
right(i)  = 2i + 2
```

- **The heap property is local** — every parent ≥ (max-heap) its children. There is no ordering between siblings, which is why a heap cannot do sorted iteration.
- **`make_heap` is O(n), not O(n log n)** — the standard proof sums `Σ n/2^(h+1) · h` over heights, which converges to `O(n)`. This is a classic follow-up.
- **Heapsort = make_heap + repeatedly swap the root to the end and sift down** — O(n log n), O(1) space, unstable.

**Interview signal:** being able to say "a heap is an array, `parent = (i-1)/2`, and building one is O(n) because most nodes are near the bottom and sift down only a short distance" covers nearly every heap-internals question asked at this level.

Full treatment: `deep-dives/tree-algorithms-and-lca.deep-dive.md`

---
## Strings

### String matching

| Algorithm | Preprocess | Search | Space | Use when |
|---|---|---|---|---|
| **Naive** | none | O(n·m) worst | O(1) | `m` tiny, or one-off; `std::string::find` is this plus optimisations |
| **KMP** | O(m) | **O(n + m)** worst-case guaranteed | O(m) | single pattern, adversarial input, streaming |
| **Rabin-Karp** | O(m) | O(n + m) average, O(n·m) worst | O(1) | **multiple patterns of equal length**, 2D matching, substring dedup |
| **Z-algorithm** | O(n + m) | O(n + m) | O(n + m) | simpler to derive than KMP; same guarantee |
| **Aho-Corasick** | O(Σ pattern lengths) | O(n + matches) | O(Σ·nodes) | **many patterns simultaneously** — a trie with failure links |
| **Boyer-Moore** | O(m + Σ) | O(n/m) best | O(m + Σ) | long patterns, large alphabet; what `grep` uses |
| **Suffix automaton / array** | O(n) / O(n log n) | O(m) per query | O(n) | many queries against one fixed text |

### KMP

KMP never re-reads a text character. When a mismatch occurs at pattern position `j`, it shifts the pattern so that the longest proper prefix of `pattern[0..j)` that is also a suffix of it lines up — the **failure function** `lps[]` stores exactly those lengths.

```
pattern = "ababaca"

index:    0  1  2  3  4  5  6
char:     a  b  a  b  a  c  a
lps:      0  0  1  2  3  0  1
                      ^
   lps[4]=3: "ababa" has proper prefix "aba" == its suffix "aba"
   On a mismatch after matching 5 chars, resume at pattern index 3,
   not 0 — the first 3 characters are already known to match.
```

```cpp
// Failure function: lps[i] = length of the longest proper prefix of p[0..i]
// that is also a suffix of p[0..i].
std::vector<int> buildLps(const std::string& p) {
    int m = static_cast<int>(p.size());
    std::vector<int> lps(m, 0);
    int len = 0;                                      // length of the current match
    for (int i = 1; i < m; ) {
        if (p[i] == p[len]) {
            lps[i++] = ++len;
        } else if (len > 0) {
            len = lps[len - 1];                       // fall back, do NOT advance i
        } else {
            lps[i++] = 0;
        }
    }
    return lps;
}

// All occurrence start indices of p in s. O(n + m) time, O(m) space.
std::vector<int> kmpSearch(const std::string& s, const std::string& p) {
    std::vector<int> res;
    if (p.empty() || s.size() < p.size()) return res;
    std::vector<int> lps = buildLps(p);
    int j = 0;                                        // matched length
    for (int i = 0; i < static_cast<int>(s.size()); ++i) {
        while (j > 0 && s[i] != p[j]) j = lps[j - 1]; // fall back on mismatch
        if (s[i] == p[j]) ++j;
        if (j == static_cast<int>(p.size())) {
            res.push_back(i - j + 1);
            j = lps[j - 1];                           // continue for overlapping matches
        }
    }
    return res;
}
```

> **Key insight:** `lps` is useful on its own, independent of searching. `m - lps[m-1]` is the smallest period of the string, which answers "is this string a repetition of a substring?" in O(m). Interviewers like this because it shows you understand the failure function rather than having memorised the loop.

### Rabin-Karp rolling hash

```cpp
// Finds p in s using a polynomial rolling hash with a large prime modulus.
// O(n + m) average; verify on hash match to stay correct under collisions.
std::vector<int> rabinKarp(const std::string& s, const std::string& p) {
    std::vector<int> res;
    int n = static_cast<int>(s.size());
    int m = static_cast<int>(p.size());
    if (m == 0 || n < m) return res;

    const long long BASE = 131;
    const long long MOD  = 1'000'000'007LL;

    long long power = 1;                              // BASE^(m-1) % MOD
    for (int i = 0; i < m - 1; ++i) power = power * BASE % MOD;

    long long hp = 0;
    long long hs = 0;
    for (int i = 0; i < m; ++i) {
        hp = (hp * BASE + p[i]) % MOD;
        hs = (hs * BASE + s[i]) % MOD;
    }

    for (int i = 0; ; ++i) {
        if (hp == hs && s.compare(i, m, p) == 0) res.push_back(i);   // verify!
        if (i + m >= n) break;
        hs = (hs - s[i] * power % MOD + MOD) % MOD;   // drop the leading char
        hs = (hs * BASE + s[i + m]) % MOD;            // append the trailing char
    }
    return res;
}
```

- **Always verify on a hash match** unless the problem explicitly accepts probabilistic answers.
- **Use `long long` for every intermediate product** — `hs * BASE` overflows 32 bits immediately.
- **The `+ MOD` before the final `%`** is required because C++ `%` can return a negative result.
- **Rabin-Karp's real advantage** is matching *many* patterns of the same length in one pass, and 2D pattern matching, which KMP does not do naturally.

---

### Palindrome techniques

| Technique | Complexity | Use when |
|---|---|---|
| Two pointers from the ends | O(n) | "is this a palindrome" |
| **Expand around centre** | O(n²) time, O(1) space | longest palindromic substring — the expected interview answer |
| DP `dp[i][j]` | O(n²) time, O(n²) space | you also need "count all palindromic substrings" or partitioning |
| **Manacher** | **O(n)** time | explicitly asked for linear; rarely required to code |

```cpp
// Longest palindromic substring via expand-around-centre. O(n^2) time, O(1) space.
std::string longestPalindrome(const std::string& s) {
    if (s.empty()) return "";
    int bestL = 0;
    int bestLen = 1;
    auto expand = [&](int l, int r) {
        while (l >= 0 && r < static_cast<int>(s.size()) && s[l] == s[r]) { --l; ++r; }
        int len = r - l - 1;                          // l and r have overshot by one each
        if (len > bestLen) { bestLen = len; bestL = l + 1; }
    };
    for (int i = 0; i < static_cast<int>(s.size()); ++i) {
        expand(i, i);                                 // odd-length centre
        expand(i, i + 1);                             // even-length centre
    }
    return s.substr(bestL, bestLen);
}
```

**Manacher's algorithm, conceptually:**

1. Interleave separators (`"aba"` → `"^#a#b#a#$"`) so every palindrome becomes odd-length.
2. Sweep left to right, maintaining the rightmost palindrome boundary `R` and its centre `C`.
3. For a new position `i < R`, the mirror position `2C - i` already gives a lower bound on the radius at `i` — expand only beyond what is already known.
4. Each expansion step advances `R`, so total work is O(n).

- **Interview depth** — describing this mirror-reuse argument is normally sufficient; coding it is rarely asked.

**Gotcha:** even-length palindromes are the classic miss. `"abba"` has no single-character centre, so a loop that only calls `expand(i, i)` silently returns `"a"`. Always call both.

---

### Trie-based string problems

| Problem | Why a trie wins |
|---|---|
| Autocomplete / prefix search | O(L) regardless of dictionary size |
| Word search II (grid + dictionary) | DFS over the grid, prune the instant the prefix leaves the trie |
| Replace words with their shortest root | walk the trie until the first terminal node |
| Maximum XOR of two numbers | a binary trie over 32 bits; greedily take the opposite bit at each level |
| Longest common prefix of a set | walk down while there is exactly one child and no terminal |
| Design add-and-search with `.` wildcard | DFS branching over all 26 children when the char is `.` |

See the trie implementation in [Core Data Structures](#core-data-structures).

---

### Suffix structures, conceptually

| Structure | Build | Space | Answers |
|---|---|---|---|
| **Suffix array** | O(n log n) typical, O(n) with DC3 | O(n) | substring search in O(m log n); with an LCP array, longest repeated substring and distinct-substring counts |
| **LCP array** (Kasai) | O(n) given the suffix array | O(n) | longest common prefix of adjacent suffixes |
| **Suffix tree** | O(n) (Ukkonen) | O(n) but a large constant | everything a suffix array does, in O(m) |
| **Suffix automaton** | O(n) | O(n) | all distinct substrings, longest common substring of two strings, occurrence counts |

- **The suffix array is the sorted list of all suffix start indices.** Binary searching it finds any substring in O(m log n).
- **Prefer suffix arrays over suffix trees in practice** — same power for most queries, far smaller constant, much easier to implement.
- **These are competitive-programming tools.** In a FAANG interview, naming the right structure and its complexity is the realistic expectation; implementing Ukkonen's algorithm is not.

**Interview signal:** if a string problem has `n ≤ 10⁵` and asks about *all* substrings, the intended solution is almost always a hash, a suffix structure, or a trie — not an O(n²) enumeration. Saying which one and why, before coding, is the whole test.

Full treatment: `deep-dives/string-algorithms-kmp-hashing.deep-dive.md`

---

## Greedy Algorithms

Greedy makes the locally optimal choice at each step and never reconsiders. It is the fastest correct approach when it works and confidently wrong when it does not.

### When greedy is provably correct

| Proof technique | Argument | Example |
|---|---|---|
| **Exchange argument** | Take any optimal solution; show you can swap in the greedy choice without making it worse. Repeat to transform OPT into the greedy solution. | Interval scheduling by earliest finish time |
| **Greedy stays ahead** | By induction, after `k` steps the greedy partial solution is at least as good as any other partial solution. | Minimum number of coins with canonical currency |
| **Matroid structure** | If the feasible sets form a matroid (hereditary + exchange property), the greedy algorithm on weights is optimal. | Kruskal's MST — forests form a graphic matroid |
| **Cut / cycle property** | A structural theorem about which elements must be in the optimum. | MST: the lightest edge crossing any cut is in some MST |

> **Key insight:** "it worked on my three examples" is not a proof, and interviewers know it. State the exchange argument in one sentence — "if an optimal schedule uses an interval finishing later than my greedy pick, I can swap mine in without creating a conflict, so a greedy-first solution is also optimal" — and the greedy claim becomes defensible.

### Classic greedy problems

```cpp
// Interval scheduling: maximum number of non-overlapping intervals.
// Greedy: always take the interval that FINISHES earliest. O(n log n).
int maxNonOverlapping(std::vector<std::pair<int,int>> iv) {    // {start, end}
    std::sort(iv.begin(), iv.end(),
              [](const auto& a, const auto& b) { return a.second < b.second; });
    int count = 0;
    int lastEnd = std::numeric_limits<int>::min();
    for (const auto& [s, e] : iv) {
        if (s >= lastEnd) { ++count; lastEnd = e; }
    }
    return count;
}

// Merge overlapping intervals: sort by START. O(n log n).
std::vector<std::pair<int,int>> mergeIntervals(std::vector<std::pair<int,int>> iv) {
    if (iv.empty()) return {};
    std::sort(iv.begin(), iv.end());
    std::vector<std::pair<int,int>> out{iv[0]};
    for (size_t i = 1; i < iv.size(); ++i) {
        if (iv[i].first <= out.back().second) {
            out.back().second = std::max(out.back().second, iv[i].second);
        } else {
            out.push_back(iv[i]);
        }
    }
    return out;
}

// Jump game: can you reach the last index? Track the furthest reachable point. O(n).
bool canJump(const std::vector<int>& nums) {
    int reach = 0;
    for (int i = 0; i < static_cast<int>(nums.size()); ++i) {
        if (i > reach) return false;                  // a gap we cannot cross
        reach = std::max(reach, i + nums[i]);
    }
    return true;
}

// Gas station: unique starting index, or -1. O(n).
int canCompleteCircuit(const std::vector<int>& gas, const std::vector<int>& cost) {
    int total = 0;
    int tank = 0;
    int start = 0;
    for (int i = 0; i < static_cast<int>(gas.size()); ++i) {
        int diff = gas[i] - cost[i];
        total += diff;
        tank  += diff;
        if (tank < 0) { start = i + 1; tank = 0; }    // no index in [start, i] can work
    }
    return total >= 0 ? start : -1;
}
```

| Problem | Greedy criterion | Why it works |
|---|---|---|
| Max non-overlapping intervals | earliest **finish** time | finishing early leaves the most room for everything after |
| Merge intervals | earliest **start** time | guarantees overlaps are adjacent after sorting |
| Minimum meeting rooms | sweep over sorted start/end events, or a min-heap of end times | the peak concurrent count is the answer by definition |
| Jump game | furthest reachable index | reachability is a prefix-closed property |
| Gas station | reset the start when the tank goes negative | if a prefix fails, no index inside it can be the start |
| Task scheduler | fill with the most frequent task first | the most frequent task determines the idle-slot skeleton |
| Huffman coding | merge the two lowest-frequency nodes | exchange argument on the two deepest leaves |

**The sorting key is the whole problem.** For interval problems, "sort by start" and "sort by end" solve different questions; picking the wrong one produces a plausible but wrong algorithm.

### How to recognise when greedy fails

Greedy fails when a locally suboptimal choice enables a better global outcome — that is, when the choices interact.

| Problem | Greedy attempt | Counterexample | Correct approach |
|---|---|---|---|
| Coin change, arbitrary denominations | always take the largest coin | coins `{1, 3, 4}`, amount `6`: greedy gives `4+1+1 = 3` coins, optimal is `3+3 = 2` | DP (unbounded knapsack) |
| 0/1 knapsack | take the best value/weight ratio | items `(w=1,v=2), (w=3,v=5)`, `W=3`: ratio picks the first for value 2, optimal is 5 | DP |
| Longest path in a graph | always take the heaviest edge | trivially constructible; the problem is NP-hard in general | DP on a DAG, or exponential search |
| Partition into two equal-sum halves | sort descending, greedily assign | `{3,3,2,2,2}` — greedy ends 7/5; the optimum is 6/6 (`{3,3}` / `{2,2,2}`) | subset-sum DP |
| Minimum jumps with costs | always jump furthest | a far jump can land on an expensive cell | BFS / DP |

**The practical test, in order:**

1. **Try to construct a counterexample for 60 seconds.** Small arrays, `{1, 3, 4}`-style adversarial values, a ratio that misleads.
2. **If you find one, greedy is dead** — move to DP and say so explicitly: "greedy fails on `{1,3,4}` with target 6, so this needs DP."
3. **If you cannot find one, state the exchange argument.** If you cannot state one either, flag the uncertainty: "I believe greedy is correct here by an exchange argument on the finish times; I'd want to verify that."
4. **When in doubt under time pressure, DP is the safe answer** — it is never wrong where greedy is right, only slower.

**Gotcha:** the greedy coin-change algorithm is correct for USD/EUR coin systems and wrong in general. Candidates who learned it as "the" coin-change solution produce a confidently incorrect answer. The currency system matters, and the problem statement almost never uses a canonical one.

**Interview signal:** proactively saying "let me check whether greedy is safe here" and spending 30 seconds on a counterexample — then either committing or switching to DP — is a far stronger signal than guessing correctly.

Full treatment: `deep-dives/greedy-proofs-and-exchange-arguments.deep-dive.md`

---
## Bit Manipulation

### Operator toolkit

| Operator | Meaning | Note |
|---|---|---|
| `a & b` | AND | masking, testing bits |
| `a \| b` | OR | setting bits |
| `a ^ b` | XOR | toggling; self-inverse |
| `~a` | NOT | careful with signed types |
| `a << k` | shift left | `a · 2ᵏ`; UB if `k ≥ width` or if it overflows a signed type |
| `a >> k` | shift right | arithmetic (sign-extending) for signed types |

| Idiom | Expression | Result |
|---|---|---|
| Test bit `i` | `(x >> i) & 1` | 0 or 1 |
| Set bit `i` | `x \|= (1 << i)` | — |
| Clear bit `i` | `x &= ~(1 << i)` | — |
| Toggle bit `i` | `x ^= (1 << i)` | — |
| **Lowest set bit (value)** | `x & (-x)` | e.g. `12 & -12 == 4` |
| **Clear lowest set bit** | `x & (x - 1)` | the basis of Brian Kernighan's popcount |
| Is a power of two | `x > 0 && (x & (x - 1)) == 0` | — |
| Round down to a power of two | `1 << (31 - __builtin_clz(x))` | `x > 0` required |
| Population count | `__builtin_popcount(x)` / `__builtin_popcountll(x)` | C++20: `std::popcount` |
| Count trailing zeros | `__builtin_ctz(x)` | **UB on `x == 0`** |
| Count leading zeros | `__builtin_clz(x)` | **UB on `x == 0`** |
| Swap without a temp | `a ^= b; b ^= a; a ^= b;` | fails if `a` and `b` alias; never use in real code |
| Absolute value, branchless | `(x ^ (x >> 31)) - (x >> 31)` | 32-bit int |
| Check same sign | `(a ^ b) >= 0` | — |

### XOR properties

These four identities solve a whole class of problems:

- **`x ^ x = 0`** — a value cancels itself.
- **`x ^ 0 = x`** — zero is the identity.
- **XOR is commutative and associative** — order of operations is irrelevant.
- **`a ^ b ^ b = a`** — XOR is its own inverse, which makes it a reversible "toggle".

```cpp
// Single number: every element appears twice except one. O(n) time, O(1) space.
int singleNumber(const std::vector<int>& nums) {
    int acc = 0;
    for (int x : nums) acc ^= x;
    return acc;
}

// Two single numbers: everything else appears twice. O(n) time, O(1) space.
std::pair<int,int> twoSingleNumbers(const std::vector<int>& nums) {
    long long all = 0;
    for (int x : nums) all ^= x;                      // == a ^ b
    int diffBit = static_cast<int>(all & (-all));     // a bit where a and b differ
    int g0 = 0;
    int g1 = 0;
    for (int x : nums) {                              // partition by that bit
        if (x & diffBit) g1 ^= x;
        else             g0 ^= x;
    }
    return {g0, g1};
}

// Missing number in [0, n] with exactly one absent. XOR indices against values.
int missingNumber(const std::vector<int>& nums) {
    int n = static_cast<int>(nums.size());
    int acc = n;
    for (int i = 0; i < n; ++i) acc ^= i ^ nums[i];
    return acc;
}
```

### Popcount and bit iteration

```cpp
// Brian Kernighan: loops once per SET bit, not once per bit position.
int popcountKernighan(unsigned int x) {
    int c = 0;
    while (x) { x &= (x - 1); ++c; }
    return c;
}

// Iterate over the set bits of a mask.
for (unsigned m = mask; m; m &= (m - 1)) {
    int bit = __builtin_ctz(m);                       // index of the lowest set bit
    // ... use `bit`
}
```

### Enumerating subsets

```cpp
// All 2^n subsets of an n-element set.
for (int mask = 0; mask < (1 << n); ++mask) {
    for (int i = 0; i < n; ++i) {
        if (mask & (1 << i)) { /* element i is in this subset */ }
    }
}

// All SUBMASKS of a given mask, in O(number of submasks) — total 3^n over all masks.
for (int sub = mask; ; sub = (sub - 1) & mask) {
    // ... use `sub`
    if (sub == 0) break;                              // must break here, not in the condition
}
```

> **Key insight:** iterating every submask of every mask is `Σ_mask 2^popcount(mask) = 3ⁿ`, not `4ⁿ`, by the binomial theorem. That `3ⁿ` bound is what makes submask DP (set cover, partition into groups) feasible for `n ≤ 18`.

### Bitmask as a state representation

| Set operation | Bit operation |
|---|---|
| `S ∪ T` | `s \| t` |
| `S ∩ T` | `s & t` |
| `S \ T` | `s & ~t` |
| `S Δ T` (symmetric difference) | `s ^ t` |
| `x ∈ S` | `s & (1 << x)` |
| `S = ∅` | `s == 0` |
| `S` is the full set | `s == (1 << n) - 1` |
| `\|S\|` | `__builtin_popcount(s)` |
| `S ⊆ T` | `(s & t) == s` |

This representation is what makes [bitmask DP](#dynamic-programming) work: a set of up to 20 elements becomes a single integer usable as an array index.

**Gotcha:** `1 << 31` on a signed 32-bit `int` yields `INT_MIN` (implementation-defined in C++14/17, defined in C++20 — not UB, but rarely what you want), while `1 << 32` is always UB. Use `1u << k` or `1LL << k` whenever `k` can reach 31. Likewise `__builtin_ctz(0)` and `__builtin_clz(0)` are UB — they do not return 32, they return garbage. Guard with `if (x)`.

**Interview signal:** using `x & (x - 1)` to clear the lowest set bit, and being able to explain *why* it works (borrowing flips the lowest 1 and all the zeros below it), converts a memorised trick into demonstrated understanding.

Full treatment: `deep-dives/bit-manipulation-and-bitmask-dp.deep-dive.md`

---

## Math for Interviews

### GCD and LCM

```cpp
// Euclid: O(log min(a, b)).
long long gcd(long long a, long long b) {
    while (b != 0) {
        long long t = a % b;
        a = b;
        b = t;
    }
    return a;
}

// LCM: divide FIRST to avoid overflowing on a*b.
long long lcm(long long a, long long b) {
    if (a == 0 || b == 0) return 0;
    return a / gcd(a, b) * b;
}
```

- **C++17 provides `std::gcd` and `std::lcm`** in `<numeric>`. Use them, but be able to write Euclid.
- **Extended Euclid** also yields `x, y` with `ax + by = gcd(a, b)` — the route to modular inverse when the modulus is not prime.
- **`gcd(0, n) = n`** — this base case appears in "gcd of an array" problems.

### Modular arithmetic

| Rule | Identity |
|---|---|
| Addition | `(a + b) % m = ((a % m) + (b % m)) % m` |
| Subtraction | `(a - b) % m = ((a % m) - (b % m) + m) % m` — the `+ m` is mandatory |
| Multiplication | `(a · b) % m = ((a % m) · (b % m)) % m` |
| **Division** | **not** `(a / b) % m` — multiply by the modular inverse of `b` |
| Fermat's little theorem | if `m` is prime and `gcd(b, m) = 1`, then `b⁻¹ ≡ b^(m-2) (mod m)` |

```cpp
// Fast modular exponentiation: O(log e).
long long powMod(long long base, long long exp, long long mod) {
    long long result = 1;
    base %= mod;
    if (base < 0) base += mod;
    while (exp > 0) {
        if (exp & 1) result = result * base % mod;
        base = base * base % mod;
        exp >>= 1;
    }
    return result;
}

// Modular inverse via Fermat — requires `mod` to be PRIME.
long long modInverse(long long a, long long mod) {
    return powMod(a, mod - 2, mod);
}
```

- **`1'000'000'007` and `998'244'353` are the two standard primes.** Both are under 2³⁰, so a product of two residues fits in `long long`.
- **C++ `%` follows the sign of the dividend** — `-7 % 3 == -1`, not `2`. Always normalise with `((x % m) + m) % m`.
- **Fermat's inverse requires a prime modulus.** For composite moduli use extended Euclid.

### Primes

```cpp
// Sieve of Eratosthenes: all primes below n. O(n log log n) time, O(n) space.
std::vector<int> sieve(int n) {
    std::vector<bool> isComposite(n, false);
    std::vector<int> primes;
    for (int i = 2; i < n; ++i) {
        if (isComposite[i]) continue;
        primes.push_back(i);
        if (static_cast<long long>(i) * i >= n) continue;
        for (long long j = static_cast<long long>(i) * i; j < n; j += i) {
            isComposite[j] = true;                    // start at i*i: smaller multiples are done
        }
    }
    return primes;
}

// Single-number primality by trial division: O(sqrt(n)).
bool isPrime(long long n) {
    if (n < 2) return false;
    if (n % 2 == 0) return n == 2;
    for (long long i = 3; i * i <= n; i += 2) {
        if (n % i == 0) return false;
    }
    return true;
}

// Prime factorisation: O(sqrt(n)).
std::vector<std::pair<long long,int>> factorize(long long n) {
    std::vector<std::pair<long long,int>> out;
    for (long long p = 2; p * p <= n; ++p) {
        if (n % p != 0) continue;
        int e = 0;
        while (n % p == 0) { n /= p; ++e; }
        out.emplace_back(p, e);
    }
    if (n > 1) out.emplace_back(n, 1);                // a remaining prime factor > sqrt
    return out;
}
```

- **Sieve when you need many primality queries**, trial division for one.
- **Inner loop starts at `i*i`** — every smaller multiple of `i` already had a smaller prime factor.
- **A linear sieve (O(n)) exists** and also yields smallest-prime-factor for O(log n) factorisation; mention it if asked to factor many numbers.
- **Number of primes below `n` is ≈ `n / ln n`** — about 78,498 below 10⁶. Useful for sizing.

### Combinatorics

| Quantity | Formula | Note |
|---|---|---|
| Permutations of `n` | `n!` | 20! ≈ 2.4 × 10¹⁸ — the last that fits in `long long` |
| Arrangements `P(n, k)` | `n! / (n−k)!` | ordered selection |
| Combinations `C(n, k)` | `n! / (k!(n−k)!)` | unordered selection |
| Pascal's identity | `C(n,k) = C(n−1,k−1) + C(n−1,k)` | the O(n²) DP table, overflow-safe for small `n` |
| Stars and bars | `C(n+k−1, k−1)` | `n` identical items into `k` distinct bins |
| Catalan number | `C(2n,n)/(n+1)` | valid parentheses, distinct BSTs, triangulations |
| Inclusion-exclusion | `\|A∪B\| = \|A\|+\|B\|−\|A∩B\|` | counting with overlapping constraints |

```cpp
// C(n, k) mod p with p prime — precompute factorials once.
struct Binomial {
    long long mod;
    std::vector<long long> fact, inv;
    Binomial(int n, long long m) : mod(m), fact(n + 1), inv(n + 1) {
        fact[0] = 1;
        for (int i = 1; i <= n; ++i) fact[i] = fact[i - 1] * i % mod;
        inv[n] = powMod(fact[n], mod - 2, mod);
        for (int i = n; i > 0; --i) inv[i - 1] = inv[i] * i % mod;
    }
    long long C(int n, int k) const {
        if (k < 0 || k > n) return 0;
        return fact[n] * inv[k] % mod * inv[n - k] % mod;
    }
};
```

### Overflow awareness in C++

| Type | Range | Overflows at roughly |
|---|---|---|
| `int` (32-bit) | ±2,147,483,647 | **2.1 × 10⁹** |
| `unsigned int` | 0 … 4,294,967,295 | 4.2 × 10⁹ |
| `long long` | ±9.22 × 10¹⁸ | 9.2 × 10¹⁸ |
| `unsigned long long` | 0 … 1.84 × 10¹⁹ | 1.8 × 10¹⁹ |
| `double` exact integers | up to 2⁵³ | 9 × 10¹⁵ |

**The overflow situations that actually bite:**

- **Sum of an array** — 10⁵ elements of 10⁵ each is 10¹⁰, which overflows `int`. Accumulate into `long long`.
- **`(lo + hi) / 2` in binary search** — use `lo + (hi - lo) / 2`.
- **`a * b` where both are `int`** — the multiplication happens in `int` and overflows *before* assignment to a `long long`. Cast one operand first: `static_cast<long long>(a) * b`.
- **`abs(INT_MIN)`** is undefined — there is no positive counterpart in two's complement.
- **Signed overflow is undefined behaviour**, not wraparound. The optimiser is allowed to assume it never happens, which produces genuinely surprising generated code.
- **`size_t` is unsigned** — `v.size() - 1` on an empty vector is a huge positive number, and `for (size_t i = v.size() - 1; i >= 0; --i)` never terminates. Use `int` indices or iterate differently.

```cpp
int a = 100000, b = 100000;
long long wrong = a * b;                              // overflow in int, THEN widened
long long right = static_cast<long long>(a) * b;      // 10^10, correct
```

**Gotcha:** the `std::accumulate` default initial value determines the accumulator type. `std::accumulate(v.begin(), v.end(), 0)` accumulates in `int` and overflows silently; `std::accumulate(v.begin(), v.end(), 0LL)` does not. The difference is two characters and it is one of the most frequent silent wrong-answer bugs in C++ interview code.

**Interview signal:** proactively writing `long long` for any accumulator and saying "sums here can reach 10¹⁰ so I'll use `long long`" shows production instincts, not just algorithmic ones.

---
## Concurrency & Parallelism Problems

A small, predictable subset of concurrency appears in FAANG coding rounds — usually as a "design a thread-safe X" follow-up rather than a standalone problem. The distributed-systems equivalents (idempotency, exactly-once delivery, saga compensation, distributed locking) are covered in `15-architecture-patterns`; this section is strictly the single-process, shared-memory subset.

### The primitives

| Primitive | Purpose | Cost |
|---|---|---|
| `std::mutex` | mutual exclusion over shared state | uncontended lock ≈ tens of ns; contended → syscall |
| `std::lock_guard` | RAII lock for a whole scope | zero overhead over `mutex` |
| `std::unique_lock` | RAII lock that can be unlocked/relocked — **required by `condition_variable`** | slightly more state than `lock_guard` |
| `std::condition_variable` | block until a predicate becomes true | avoids busy-waiting |
| `std::atomic<T>` | lock-free single-variable operations | no blocking, but memory ordering must be reasoned about |
| `std::counting_semaphore` (C++20) | permit-based resource limiting | — |
| `std::shared_mutex` (C++17) | many readers or one writer | wins only when reads dominate heavily |

### Bounded buffer / producer-consumer

The single most-asked concurrency interview problem.

```cpp
#include <mutex>
#include <condition_variable>
#include <queue>

template <typename T>
class BoundedBuffer {
    std::queue<T> q_;
    const size_t capacity_;
    mutable std::mutex m_;
    std::condition_variable notFull_;
    std::condition_variable notEmpty_;

public:
    explicit BoundedBuffer(size_t capacity) : capacity_(capacity) {}

    void push(T item) {
        std::unique_lock<std::mutex> lock(m_);
        notFull_.wait(lock, [this] { return q_.size() < capacity_; });   // predicate form
        q_.push(std::move(item));
        lock.unlock();                                 // unlock BEFORE notifying
        notEmpty_.notify_one();
    }

    T pop() {
        std::unique_lock<std::mutex> lock(m_);
        notEmpty_.wait(lock, [this] { return !q_.empty(); });
        T item = std::move(q_.front());
        q_.pop();
        lock.unlock();
        notFull_.notify_one();
        return item;
    }

    size_t size() const {
        std::lock_guard<std::mutex> lock(m_);
        return q_.size();
    }
};
```

**Every line of that is load-bearing:**

1. **`wait` takes a predicate** — the two-argument form is a loop internally, which handles **spurious wakeups**. The bare `wait(lock)` form is a bug unless you write the `while` loop yourself.
2. **Two separate condition variables** — one for "not full", one for "not empty". A single CV with `notify_all` works but wakes threads that cannot proceed (the thundering-herd variant).
3. **`unique_lock`, not `lock_guard`** — `condition_variable::wait` must release and reacquire the mutex, which `lock_guard` cannot do.
4. **Unlock before notify** — otherwise the woken thread immediately blocks on the mutex you still hold (the "hurry up and wait" pattern). A correctness non-issue but a real performance one.
5. **`mutable std::mutex`** — so `size()` can be `const` and still lock.

> **Key insight:** the two things interviewers probe here are spurious wakeups (does the candidate use the predicate form?) and lost wakeups (does the candidate check the condition *before* waiting, which the predicate form does automatically?). Both are handled by the single idiom `cv.wait(lock, pred)`.

### Alternating printers (the FizzBuzz of concurrency)

```cpp
// Two threads printing odd/even numbers in strict alternation.
class AlternatingPrinter {
    std::mutex m_;
    std::condition_variable cv_;
    int next_ = 1;
    const int limit_;
public:
    explicit AlternatingPrinter(int limit) : limit_(limit) {}

    void run(int parity) {                            // parity 0 = even, 1 = odd
        while (true) {
            std::unique_lock<std::mutex> lock(m_);
            cv_.wait(lock, [&] { return next_ > limit_ || next_ % 2 == parity; });
            if (next_ > limit_) break;
            // ... emit next_ ...
            ++next_;
            lock.unlock();
            cv_.notify_all();                         // all: the other thread must wake
        }
        cv_.notify_all();                             // release the peer on exit
    }
};
```

**Gotcha:** the termination condition must be part of the wait predicate. If it is not, the last thread blocks forever waiting for a turn that will never come — a deadlock on shutdown. This "who wakes the last waiter" question is the standard follow-up to any alternation problem.

### Basic lock-free reasoning

| Property | Guarantee |
|---|---|
| **Wait-free** | every thread completes in a bounded number of steps, regardless of other threads |
| **Lock-free** | at least one thread makes progress; individual threads may starve |
| **Obstruction-free** | a thread makes progress if it eventually runs alone |
| **Blocking** | a stalled thread can prevent all others (any mutex) |

```cpp
#include <atomic>

// Lock-free counter: atomic increment, no mutex.
std::atomic<long long> counter{0};
counter.fetch_add(1, std::memory_order_relaxed);      // relaxed is enough for a pure counter

// Compare-and-swap loop — the fundamental lock-free idiom.
std::atomic<int> maxSeen{0};
void updateMax(int value) {
    int cur = maxSeen.load(std::memory_order_relaxed);
    while (value > cur &&
           !maxSeen.compare_exchange_weak(cur, value,
                                          std::memory_order_release,
                                          std::memory_order_relaxed)) {
        // compare_exchange_weak writes the observed value back into `cur` on failure
    }
}
```

**The reasoning points worth knowing:**

- **CAS is the universal primitive** — read the current value, compute a new one, swap only if nothing changed; retry otherwise.
- **`compare_exchange_weak` may fail spuriously** and must be in a loop; `_strong` does not, and is for when you cannot loop.
- **The ABA problem** — a value changes `A → B → A` between your read and your CAS, which succeeds while the underlying structure changed. Mitigated with tagged pointers or hazard pointers.
- **Memory ordering** — `relaxed` for independent counters, `acquire`/`release` to publish data alongside a flag, `seq_cst` (the default) when in doubt.
- **Lock-free is not automatically faster** — under high contention a CAS retry loop can burn more CPU than a mutex that parks the thread. Say this; blanket "lock-free is faster" claims get challenged.

### Common pitfalls

| Pitfall | Symptom | Fix |
|---|---|---|
| Lock ordering inversion | deadlock under load | always acquire locks in a global order, or use `std::scoped_lock` for multiple |
| `cv.wait` without a predicate | random missed/early wakeups | use the two-argument predicate form |
| Notifying while holding the lock | measurable contention | unlock, then notify |
| Data race on a non-atomic flag | UB; works until it does not | `std::atomic<bool>`, not `volatile bool` |
| Returning a reference to guarded state | the caller reads it outside the lock | return by value, or return a guard object |
| `volatile` used for threading | no ordering or atomicity guarantee | `volatile` is for MMIO, not concurrency |

**Interview signal:** `std::scoped_lock(m1, m2)` for acquiring two mutexes is the correct modern C++17 answer to "how do you avoid deadlock with two locks" — it uses a deadlock-avoidance algorithm internally rather than relying on the programmer's discipline.

Full treatment: `deep-dives/concurrency-interview-problems.deep-dive.md`

---

## The Pattern Catalog

The highest-leverage table in this file. Interview success is pattern recognition speed; this maps problem phrasing to technique.

| # | Pattern | Recognize it when the problem says... | Canonical problems | Complexity |
|---|---|---|---|---|
| 1 | **Sliding window (fixed)** | "subarray of size k", "every window of length k" | max average subarray, max sum of k elements, permutation in string | O(n) time, O(1)–O(k) space |
| 2 | **Sliding window (variable)** | "longest/shortest subarray such that...", "at most k distinct" | longest substring without repeats, min window substring, fruit into baskets | O(n) time, O(k) space |
| 3 | **Two pointers (converging)** | input is **sorted**, "pair/triplet summing to", "container with most water" | two sum II, 3sum, trapping rain water, valid palindrome | O(n) or O(n²) with an outer loop |
| 4 | **Two pointers (same direction)** | "remove in place", "partition", "move zeros" | remove duplicates, sort colours (Dutch flag), move zeroes | O(n) time, O(1) space |
| 5 | **Fast & slow pointers** | linked list, "cycle", "middle", "happy number" | cycle detection, cycle start, palindrome linked list, find duplicate number | O(n) time, O(1) space |
| 6 | **Merge intervals** | "overlapping intervals", "meeting rooms", "insert interval" | merge intervals, meeting rooms I/II, employee free time | O(n log n) |
| 7 | **Cyclic sort** | array contains `1..n` or `0..n` with duplicates/missing | find missing number, find all duplicates, first missing positive | O(n) time, O(1) space |
| 8 | **In-place linked-list reversal** | "reverse the list", "reverse in groups of k", "reorder" | reverse linked list, reverse between m and n, reverse k-group | O(n) time, O(1) space |
| 9 | **BFS level order** | "level by level", "minimum steps/hops", "shortest path unweighted" | level order traversal, minimum depth, word ladder, rotting oranges | O(V + E) |
| 10 | **DFS / backtracking** | "all combinations/permutations/paths", "generate every valid..." | subsets, permutations, N-Queens, word search, sudoku | O(2ⁿ) / O(n!) |
| 11 | **Two heaps** | "median of a stream", "balance two halves", "max of one side, min of other" | find median from data stream, sliding window median, IPO | O(log n) per op |
| 12 | **Subsets / powerset** | "all subsets", "all combinations with/without duplicates" | subsets, subsets II, letter case permutation, balanced parentheses | O(n · 2ⁿ) |
| 13 | **Modified binary search** | sorted or **rotated** array, "find the boundary", monotone predicate | search in rotated array, find peak, first/last position, sqrt | O(log n) |
| 14 | **Binary search on the answer** | "minimum capacity/speed/days such that feasible" | ship packages in D days, koko eating bananas, split array largest sum | O(n log(range)) |
| 15 | **Top-K elements** | "k largest/smallest/most frequent/closest" | kth largest, top k frequent, k closest points | O(n log k) heap, or O(n) quickselect |
| 16 | **K-way merge** | "merge k sorted lists/arrays", "smallest range covering k lists" | merge k sorted lists, kth smallest in sorted matrix, smallest range | O(n log k) |
| 17 | **Topological sort** | "prerequisites", "build/task order", "dependencies", "can finish all" | course schedule I/II, alien dictionary, minimum height trees | O(V + E) |
| 18 | **0/1 knapsack DP** | "pick or skip each item once", "subset with a target sum" | partition equal subset sum, target sum, last stone weight II | O(nW) |
| 19 | **Unbounded knapsack DP** | "unlimited copies of each item" | coin change I/II, rod cutting, min cost to reach a target | O(nW) |
| 20 | **LCS / two-sequence DP** | two strings/arrays compared, "edit", "common", "interleaving" | LCS, edit distance, distinct subsequences, regex matching | O(nm) |
| 21 | **LIS family** | "longest increasing/chain", "maximum envelopes/dolls" | LIS, russian doll envelopes, max length of pair chain | O(n²) or O(n log n) |
| 22 | **Monotonic stack** | "next greater/smaller", "largest rectangle", "span", "visible" | daily temperatures, largest rectangle in histogram, trapping rain water | O(n) |
| 23 | **Prefix sums / difference array** | "range sum query", "subarray summing to k", "count subarrays" | subarray sum equals k, range sum query, product of array except self | O(n) build, O(1) query |
| 24 | **Union-find (DSU)** | "connected components", "redundant connection", "accounts merge", "islands" | number of provinces, redundant connection, accounts merge, Kruskal | O(α(n)) per op |
| 25 | **Trie** | "prefix", "autocomplete", "dictionary of words", "maximum XOR" | implement trie, word search II, replace words, maximum XOR of two numbers | O(L) per op |
| 26 | **Bitmask DP** | `n ≤ 20`, "visit all", "assignment", "cover every" | TSP, partition to k equal subsets, shortest path visiting all nodes | O(2ⁿ · n) or O(2ⁿ · n²) |
| 27 | **Matrix / grid traversal** | 2D grid, "islands", "flood fill", "shortest path in a maze" | number of islands, flood fill, rotting oranges, word search | O(rows · cols) |
| 28 | **Interval DP** | "merge/remove in some order", answer over `[l, r]` | burst balloons, matrix chain, min cost to merge stones | O(n³) |
| 29 | **Tree DP** | tree input, answer per node depends on children | house robber III, diameter, max path sum, distribute coins | O(n) |
| 30 | **Greedy + sort** | "maximum number of non-overlapping", "minimum resources" | interval scheduling, task scheduler, minimum platforms, gas station | O(n log n) |

**How to use this table under pressure:**

1. **Read the problem, then scan the "recognize it when" column** — not the pattern names.
2. **Check the constraints** against the [complexity cheat table](#complexity-cheat-table-by-constraint) to narrow candidates.
3. **Name your hypothesis out loud**: "this looks like a variable sliding window because it asks for the longest subarray with a property."
4. **If two patterns fit, say both and pick one** — "this could be a heap or a quickselect; heap is O(n log k) and simpler to get right, so I'll start there."

**Interview signal:** naming the pattern in the first two minutes compresses the whole interview. It signals breadth, gives the interviewer a chance to redirect you early if you are wrong, and leaves far more time for the parts that are actually scored.

---
## Interview Execution Framework

The algorithm is maybe half the score. The other half is whether the interviewer can follow your reasoning well enough to write "would hire" with specific evidence.

> **Key insight:** the interviewer is filling in a scorecard with named competencies — problem solving, coding, communication, testing. Silent brilliance scores zero on three of the four. Narrate deliberately so each box gets filled.

### The 45-minute structure

| Minutes | Phase | What you do | What you literally say |
|---|---|---|---|
| 0–3 | **Clarify** | Restate the problem in your own words; pin down input ranges, duplicates, empty input, return format | "So I'm given an unsorted array and a target, returning indices not values. Can values repeat? Is exactly one answer guaranteed? What's the range of n?" |
| 3–6 | **Examples** | Work one normal case and one edge case by hand, on the board | "Let me do `[2,7,11,15]`, target 9 → indices 0 and 1. Now an edge case: two equal values `[3,3]`, target 6." |
| 6–10 | **Brute force + target** | State the naive solution and its cost, then read the constraints to name the target | "Brute force is every pair, O(n²). With n up to 10⁵ that's 10¹⁰ — too slow. The constraint is telling me O(n) or O(n log n)." |
| 10–16 | **Optimise out loud** | Name the pattern, justify the data structure, get explicit buy-in | "I want O(1) lookup for 'have I seen target − x', so a hash map. That's one pass, O(n) time and O(n) space. Shall I code that?" |
| 16–33 | **Code** | Write it cleanly; narrate invariants, not syntax | "I'll keep the invariant that the map holds every value strictly left of `i`, which is why I check before I insert — that handles the duplicate case." |
| 33–40 | **Trace** | Dry-run your own code on the example from minute 3 | "Let me trace `[3,3]`, target 6. i=0: map empty, no hit, insert 3→0. i=1: looking for 3, found at 0, return [0,1]. Correct." |
| 40–45 | **Complexity + extensions** | State time and space, then invite the follow-up | "O(n) time, O(n) space. If the array were sorted I'd use two pointers for O(1) space. If it didn't fit in memory I'd want an external sort or a distributed hash." |

### The four sentences that carry the interview

- **"Let me make sure I understand the problem"** — buys you clarification without sounding lost.
- **"The brute force is X, which is O(…); the constraints suggest we need O(…)"** — proves you reason from constraints rather than pattern-matching blindly.
- **"Does this approach sound reasonable before I start coding?"** — converts a silent 15-minute wrong turn into a 10-second correction.
- **"Let me trace through my own code"** — finding your own bug scores; having the interviewer find it costs.

### Getting unstuck without losing the room

| Situation | Bad move | Good move |
|---|---|---|
| **No idea after 5 min** | Freeze silently | "Let me try small cases and look for structure" — then actually enumerate n=1,2,3 |
| **Brute force only** | Apologise for it | Code it, say "this is correct but O(n²); let me now attack the redundant work" |
| **Stuck mid-code** | Keep typing hopefully | "My invariant is breaking when the window shrinks — let me re-examine that condition" |
| **Interviewer hints** | Ignore or over-defer | Take it explicitly: "You're pointing at the sorted property — so I can binary search instead of scanning" |
| **Out of time** | Trail off | "With more time I'd handle the empty-input case and add the memo; the approach is O(n log n)" |

### Common follow-ups

| Follow-up | What it is really testing | Typical answer shape |
|---|---|---|
| "Now do it in O(1) space" | In-place manipulation | Two pointers, index-as-hash, rolling DP array, bit tricks |
| "What if the input is streaming?" | Online vs offline algorithms | Heap, reservoir sampling, running counters, sketch structures |
| "What if it doesn't fit in memory?" | External algorithms | External merge sort, chunked processing, k-way merge, sharding |
| "What if it's called a million times?" | Preprocessing trade-off | Build a prefix sum / segment tree / trie once, then O(log n) queries |
| "Make it thread-safe" | Concurrency fundamentals | Mutex scope, immutability, striped locks, atomics |
| "What if the array is sorted?" | Do you exploit structure? | Binary search or two pointers instead of a hash map |
| "Can you return all answers, not one?" | Backtracking vs counting | Switch from a count DP to enumeration; complexity becomes output-sensitive |
| "What about duplicates?" | Edge-case discipline | Sort + skip-adjacent, or a frequency map |
| "Prove your greedy is correct" | Rigor | Exchange argument or greedy-stays-ahead |
| "What's the recurrence, and why is it O(…)?" | Complexity derivation | Master Theorem or a recursion-tree summation |

**Gotcha:** asking "does this sound reasonable?" *after* writing thirty lines of code is not buy-in, it is a sunk cost. The checkpoint only works before the coding phase, when changing direction is still cheap.

**Interview signal:** stating the target complexity *derived from the constraints* before proposing any solution is the single clearest senior marker — it shows you treat `n ≤ 10⁵` as a specification, not decoration.

Full treatment: `deep-dives/faang-interview-playbook.deep-dive.md`

---

## Common Failure Modes in Interviews

These are the failures that sink otherwise competent engineers. Every one is a process error, not a knowledge gap.

| # | Failure mode | What it looks like | Why it costs | The fix |
|---|---|---|---|---|
| 1 | **Coding before agreeing the approach** | Typing at minute 4 | 20 minutes spent on an approach the interviewer already knew was wrong | Explicit buy-in checkpoint before any code |
| 2 | **Not stating complexity** | Finishes, waits | Reads as "doesn't think about cost" | State time *and* space unprompted, every time |
| 3 | **Silent thinking** | 4 minutes of staring | Unscoreable; indistinguishable from being stuck | Narrate hypotheses, including rejected ones |
| 4 | **Not testing** | "I think that's correct" | Interviewer finds the bug instead of you | Always dry-run on the example from minute 3 |
| 5 | **Ignoring edge cases** | Crashes on empty input | Reads as untested production code | Run the edge-case checklist out loud |
| 6 | **Over-engineering** | Class hierarchy for a 15-line problem | Burns the clock, never finishes | Solve the asked problem; mention extensions verbally |

### 1. Coding before agreeing the approach

- **The tell** — you start typing before you have said a complexity target out loud.
- **Why it happens** — silence feels like failure, and typing feels like progress.
- **The fix** — treat "shall I code this?" as a hard gate. One sentence costs ten seconds and saves twenty minutes.

### 2. Not stating complexity

- **Unprompted is the requirement** — being asked costs you the signal even if the answer is right.
- **Justify in one clause** — "O(n log n), dominated by the sort" beats a bare "O(n log n)".
- **Include space** — candidates routinely state time and forget space; recursion stack depth counts.

### 3. Silent thinking

- **Narrate the search, not just the result** — "a hash map gives O(1) lookup but loses ordering, so if I need the k-th smallest I want a heap instead."
- **Say when you are stuck** — "I'm going to try small cases" is information; silence is not.
- **Rejected ideas score** — they demonstrate breadth and prevent the interviewer thinking you missed the option.

### 4. Not testing

```cpp
// Dry-run discipline: pick the smallest input that exercises the tricky branch.
// For a sliding window, that is the moment the window must shrink.
//
//   s = "abba", window = longest substring without repeats
//
//   r=0 'a'  seen{a:0}        l=0  len=1
//   r=1 'b'  seen{a:0,b:1}    l=0  len=2
//   r=2 'b'  dup! l = max(l, seen[b]+1) = 2   seen{b:2}  len=1
//   r=3 'a'  seen[a]=0 but 0 < l, so DO NOT move l back   <-- the bug lives here
//            l stays 2, len=2
//
// The `max` is the entire point. Tracing "abba" is what reveals it.
```

- **Trace the branch that is hard, not the branch that is easy** — a happy-path trace proves nothing.
- **Fix bugs you find out loud** — "my `l` could move backwards here; the `max` prevents that" is a strong moment, not a weak one.

### 5. Ignoring edge cases

| Category | State these out loud |
|---|---|
| **Size** | empty input, one element, two elements |
| **Values** | all equal, all distinct, already sorted, reverse sorted |
| **Sign** | negatives, zero, mixed |
| **Overflow** | `n × max`, `mid` computation, product of two `int`s |
| **Structure** | cycle in a list, null root, skewed tree, disconnected graph |
| **Search space** | answer at `lo`, answer at `hi`, no valid answer |

### 6. Over-engineering

- **No premature abstraction** — no interfaces, factories, or templates unless the problem asks.
- **Helper functions are fine; architecture is not** — a clean `dfs` helper reads well, a `SolverStrategy` hierarchy does not.
- **Say the extension instead of building it** — "in production I'd inject the comparator; here I'll hardcode it" gets the credit at zero time cost.

**Gotcha:** failure modes 1 and 3 compound. A candidate who codes silently from minute 4 gives the interviewer no opening to redirect, so a wrong approach runs unchallenged until the clock makes recovery impossible. Narration is what makes correction cheap.

**Interview signal:** finding and fixing your own bug during a dry run, narrating it calmly, is a *positive* signal — it is the closest thing in a 45-minute window to evidence of how you debug real production code.

Full treatment: `deep-dives/faang-interview-playbook.deep-dive.md`

---

## Complexity Cheat Table by Constraint

Constraints are a specification. The problem setter picked `n` to admit the intended solution and exclude the naive one — read it as a hint before you analyse anything.

| Constraint on n | Intended complexity | Technique | Why that ceiling |
|---|---|---|---|
| **n ≤ 12** | O(n!) | Full permutation enumeration, brute-force TSP | 12! ≈ 4.8·10⁸, right at the 1-second limit |
| **n ≤ 20** | O(2ⁿ · n) | Bitmask DP, subset enumeration, meet-in-the-middle | 2²⁰ ≈ 10⁶ masks × n work |
| **n ≤ 25** | O(2ⁿ) | Subset enumeration | 2²⁵ ≈ 3.4·10⁷ |
| **n ≤ 40** | O(2^(n/2)) | Meet in the middle | 2²⁰ per half, combine with sorting |
| **n ≤ 100** | O(n³)–O(n⁴) | Floyd-Warshall, interval DP, 3 nested loops | 100³ = 10⁶; 100⁴ = 10⁸ |
| **n ≤ 500** | O(n³) | Floyd-Warshall, matrix chain, 3-D DP | 500³ = 1.25·10⁸ |
| **n ≤ 5·10³** | O(n²) | LCS, edit distance, O(n²) LIS, pairwise DP | 5000² = 2.5·10⁷ |
| **n ≤ 10⁵** | O(n log n) | Sort, heap, binary search, segment tree, n log n LIS | 10⁵ × 17 ≈ 1.7·10⁶ |
| **n ≤ 10⁶** | O(n) or O(n log n) | Two pointers, sliding window, prefix sums, counting sort | 10⁶ × 20 = 2·10⁷ |
| **n ≤ 10⁸** | O(n) tight loop | Sieve, single scan, no allocation in the loop | memory bandwidth becomes the limit |
| **n ≤ 10⁹ or more** | O(log n) / O(1) | Binary search on the answer, closed form, digit DP, matrix power | the input cannot even be read in full |

> **Key insight:** the working number is **~10⁸ simple operations per second** in C++. Divide the budget by `n` and the quotient is the complexity you are allowed. That single division turns constraints into a direct answer.

### Reading constraints backwards

```
n ≤ 10^5, and the problem asks for the longest something
    10^8 / 10^5 = 10^3 operations per element
    -> O(n log n) fits easily, O(n^2) = 10^10 does not
    -> sort, heap, binary search, or a sliding window

n ≤ 20, and the problem says "visit every city"
    2^20 = 10^6 subsets
    -> the cap IS the hint: bitmask DP over subsets

n ≤ 10^9, and the problem asks for a minimum feasible value
    cannot even iterate the input
    -> binary search on the answer, or a closed-form derivation
```

### Secondary tells beyond `n`

- **A modulus like `10⁹+7`** — the answer is a huge count, so it is a counting DP, not an enumeration.
- **"Return the number of ways"** — DP or combinatorics, never backtracking, unless `n` is tiny.
- **"Return all the ..."** — output-sensitive; backtracking is expected and the complexity includes the output size.
- **Sum of n over all test cases ≤ 10⁵** — per-test `O(n log n)` is fine even with many tests.
- **`k ≤ 10` alongside a large `n`** — `k` belongs in the state: `O(n · k)` or `O(n · 2ᵏ)`.
- **Values ≤ 10⁶ but `n` ≤ 10⁵** — the *value* range is the DP dimension (knapsack-style), not `n`.

**Gotcha:** the constant factor decides borderline cases. An `O(n log n)` solution with a `std::map` in the inner loop can lose to an `O(n²)` solution over a contiguous `std::vector` at `n = 5000`, because cache locality and allocator traffic dominate at that size. Quote asymptotics, but do not pretend they are the whole cost model.

**Interview signal:** opening with "n is up to 10⁵, so I'm targeting O(n log n) — an O(n²) pass would be 10¹⁰ operations" before discussing any approach immediately frames the rest of the conversation and is the fastest way to demonstrate constraint literacy.

Full treatment: `deep-dives/faang-interview-playbook.deep-dive.md`
