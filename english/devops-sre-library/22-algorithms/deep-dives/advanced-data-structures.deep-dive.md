# Deep Dive: Advanced Data Structures

The structures below are the ones that separate a "solid" coding round from a "strong hire" one. Each entry gives a complete C++17 implementation, the exact complexity, and — the part most references skip — **when you actually need it** versus when reaching for it is over-engineering.

> **Key insight:** interviewers rarely ask you to *invent* a segment tree. They ask a problem whose constraints make an O(n) scan per query fatal, and watch whether you *recognise* the shape. Pattern recognition is the scored skill; the implementation is the proof.

---

## Selection Decision Table

Start here. Pick the structure from the query/update mix, not from familiarity.

| Need | Structure | Build | Query | Update | Space |
|---|---|---|---|---|---|
| Static array, idempotent range query (min/max/gcd) | Sparse table | O(n log n) | **O(1)** | ✗ impossible | O(n log n) |
| Prefix sums, point update | Fenwick (BIT) | O(n) | O(log n) | O(log n) | **O(n)** |
| Arbitrary associative range query, point update | Segment tree | O(n) | O(log n) | O(log n) | O(4n) |
| Range update **and** range query | Lazy segment tree | O(n) | O(log n) | O(log n) | O(8n) |
| Offline queries, no updates, sum only | Prefix-sum array | O(n) | O(1) | ✗ | O(n) |
| Dynamic connectivity (union only) | DSU | O(n) | O(α(n)) | O(α(n)) | O(n) |
| Connectivity with undo (offline) | Rollback DSU | O(n) | O(log n) | O(log n) | O(n) |
| Prefix string matching | Trie | O(Σ\|w\|) | O(\|w\|) | O(\|w\|) | O(Σ\|w\|·A) |
| Max/min XOR pair | Bitwise trie | O(n·B) | O(B) | O(B) | O(n·B) |
| Window extremum, fixed k | Monotonic deque | — | O(1) amortised | — | O(k) |
| Running median / k-th order stat | Two heaps | — | O(1) median | O(log n) | O(n) |
| Bounded-capacity cache with O(1) eviction | Hash map + DLL | — | O(1) | O(1) | O(capacity) |

**Trade-off rules of thumb:**

- **Fenwick over segment tree** when the operation is invertible (sum, xor) and updates are point-only. Fenwick is ~4× less memory, ~3× faster constant factor, and 15 lines instead of 60.
- **Segment tree over Fenwick** the moment the operation is non-invertible (min, max, "sum of maximum subarray") — you cannot subtract a prefix min.
- **Sparse table over both** when there are zero updates and the operation is idempotent (`f(x,x) == x`). O(1) query beats O(log n) when you have 10⁶ queries.
- **Never** build a segment tree when n ≤ 2000 and queries ≤ 2000 — O(n·q) brute force is 4·10⁶ ops and strictly less risky to write.

**Interview signal:** naming *why you rejected* the other two structures is worth more than a flawless implementation of the one you chose.

---

## Segment Tree

A balanced binary tree over array ranges. Node `v` covers `[lo, hi]`; children cover the halves. Any range decomposes into **O(log n)** canonical nodes.

```
            [0,7]
          /       \
      [0,3]       [4,7]
      /   \       /   \
   [0,1] [2,3] [4,5] [6,7]
    / \   / \   / \   / \
   0  1  2  3  4  5  6  7

query(2,6) decomposes into: [2,3] + [4,5] + [6,6]   -> 3 nodes, not 5 leaves
```

### Point update, range sum

```cpp
#include <vector>
#include <algorithm>

class SegmentTree {
    int n;
    std::vector<long long> tree;   // 1-indexed; node v has children 2v, 2v+1

    void build(const std::vector<long long>& a, int v, int lo, int hi) {
        if (lo == hi) { tree[v] = a[lo]; return; }
        int mid = lo + (hi - lo) / 2;
        build(a, 2 * v,     lo,      mid);
        build(a, 2 * v + 1, mid + 1, hi);
        tree[v] = tree[2 * v] + tree[2 * v + 1];
    }

    void update(int v, int lo, int hi, int idx, long long val) {
        if (lo == hi) { tree[v] = val; return; }
        int mid = lo + (hi - lo) / 2;
        if (idx <= mid) update(2 * v,     lo,      mid, idx, val);
        else            update(2 * v + 1, mid + 1, hi,  idx, val);
        tree[v] = tree[2 * v] + tree[2 * v + 1];
    }

    long long query(int v, int lo, int hi, int l, int r) const {
        if (r < lo || hi < l) return 0;              // disjoint -> identity
        if (l <= lo && hi <= r) return tree[v];      // fully covered
        int mid = lo + (hi - lo) / 2;
        return query(2 * v, lo, mid, l, r)
             + query(2 * v + 1, mid + 1, hi, l, r);
    }

public:
    explicit SegmentTree(const std::vector<long long>& a)
        : n(static_cast<int>(a.size())), tree(4 * a.size() + 4, 0) {
        if (n > 0) build(a, 1, 0, n - 1);
    }
    void update(int idx, long long val) { update(1, 0, n - 1, idx, val); }
    long long query(int l, int r) const { return query(1, 0, n - 1, l, r); }
};
```

- **Why `4n` and not `2n`** — the tree is only perfectly balanced when n is a power of two. For arbitrary n the recursive layout can reach index `4n`. Allocating `2n` is the single most common silent out-of-bounds in this structure.
- **Identity element matters** — return `0` for sum, `LLONG_MAX` for min, `LLONG_MIN` for max, `0` for xor, `1` for product. Returning `0` from a min-tree is a classic wrong answer.
- **Swap the operation, keep the skeleton** — replace `+` in three places (build, update, query) and the identity in one. Nothing else changes.

### Lazy propagation: range add + range sum

Without lazy, a range update of size n costs O(n log n). Lazy defers the work: mark a node "this whole subtree gets +d" and only push the mark down when a query actually descends into it.

```cpp
#include <vector>

class LazySegmentTree {
    int n;
    std::vector<long long> sum, lazy;

    void build(const std::vector<long long>& a, int v, int lo, int hi) {
        if (lo == hi) { sum[v] = a[lo]; return; }
        int mid = lo + (hi - lo) / 2;
        build(a, 2 * v, lo, mid);
        build(a, 2 * v + 1, mid + 1, hi);
        sum[v] = sum[2 * v] + sum[2 * v + 1];
    }

    // Apply this node's pending add to its own sum, then hand the mark to children.
    void push(int v, int lo, int hi) {
        if (lazy[v] == 0) return;
        sum[v] += lazy[v] * (hi - lo + 1);
        if (lo != hi) {
            lazy[2 * v]     += lazy[v];
            lazy[2 * v + 1] += lazy[v];
        }
        lazy[v] = 0;
    }

    void update(int v, int lo, int hi, int l, int r, long long add) {
        push(v, lo, hi);
        if (r < lo || hi < l) return;
        if (l <= lo && hi <= r) { lazy[v] += add; push(v, lo, hi); return; }
        int mid = lo + (hi - lo) / 2;
        update(2 * v, lo, mid, l, r, add);
        update(2 * v + 1, mid + 1, hi, l, r, add);
        sum[v] = sum[2 * v] + sum[2 * v + 1];   // children already pushed
    }

    long long query(int v, int lo, int hi, int l, int r) {
        push(v, lo, hi);
        if (r < lo || hi < l) return 0;
        if (l <= lo && hi <= r) return sum[v];
        int mid = lo + (hi - lo) / 2;
        return query(2 * v, lo, mid, l, r)
             + query(2 * v + 1, mid + 1, hi, l, r);
    }

public:
    explicit LazySegmentTree(const std::vector<long long>& a)
        : n(static_cast<int>(a.size())),
          sum(4 * a.size() + 4, 0), lazy(4 * a.size() + 4, 0) {
        if (n > 0) build(a, 1, 0, n - 1);
    }
    void rangeAdd(int l, int r, long long d) { update(1, 0, n - 1, l, r, d); }
    long long rangeSum(int l, int r)         { return query(1, 0, n - 1, l, r); }
};
```

- **`push` first, always** — every entry point to a node calls `push` before reading `sum[v]`. Forget it once and you read stale data.
- **`query` is non-const** — it mutates the tree via `push`. Trying to mark it `const` is a compile error that trips people up live.
- **Range *assign* is not range *add*** — for assignment the lazy mark must be "has-pending-assign" (a `std::optional<long long>` or a sentinel), because assigns do not compose additively.

**Gotcha:** combining two different lazy types (add *and* assign on the same tree) requires defining how the marks compose — an assign cancels a pending add, an add on top of a pending assign folds into the assign value. Interviewers almost never require this; if asked, state the composition rule out loud before writing code.

---

## Fenwick Tree (Binary Indexed Tree)

A Fenwick tree stores, at index `i`, the sum of the `i & -i` elements ending at `i`. That single invariant yields both operations as 3-line loops.

```
i      binary    covers
1      0001      [1,1]
2      0010      [1,2]
3      0011      [3,3]
4      0100      [1,4]
6      0110      [5,6]
8      1000      [1,8]
```

```cpp
#include <vector>

class Fenwick {
    int n;
    std::vector<long long> bit;   // 1-indexed internally

public:
    explicit Fenwick(int size) : n(size), bit(size + 1, 0) {}

    explicit Fenwick(const std::vector<long long>& a)
        : n(static_cast<int>(a.size())), bit(a.size() + 1, 0) {
        for (int i = 1; i <= n; ++i) {               // O(n) build
            bit[i] += a[i - 1];
            int parent = i + (i & -i);
            if (parent <= n) bit[parent] += bit[i];
        }
    }

    void add(int i, long long delta) {               // 0-indexed caller
        for (++i; i <= n; i += i & -i) bit[i] += delta;
    }

    long long prefix(int i) const {                  // sum of a[0..i]
        long long s = 0;
        for (++i; i > 0; i -= i & -i) s += bit[i];
        return s;
    }

    long long range(int l, int r) const {
        return prefix(r) - (l > 0 ? prefix(l - 1) : 0);
    }

    // Smallest idx with prefix(idx) >= target, for non-negative values. O(log n).
    int lowerBound(long long target) const {
        int pos = 0;
        for (int pw = 1 << (31 - __builtin_clz(n > 0 ? n : 1)); pw > 0; pw >>= 1) {
            if (pos + pw <= n && bit[pos + pw] < target) {
                pos += pw;
                target -= bit[pos];
            }
        }
        return pos;   // 0-indexed answer
    }
};
```

| Aspect | Fenwick | Segment tree |
|---|---|---|
| Lines of code | ~15 | ~60 |
| Memory | n+1 longs | 4n longs |
| Constant factor | ~1× | ~3× |
| Non-invertible ops (min/max) | ✗ | ✓ |
| Range update + range query | needs 2 BITs | native with lazy |
| Descend/binary-search on tree | `lowerBound` above | natural |

**2D Fenwick (conceptual):** nest the loops — `for (i …) for (j …) bit[i][j] += d`. Build O(nm), update and prefix-rectangle query both **O(log n · log m)**, space O(nm). The query for rectangle `(r1,c1)-(r2,c2)` is four prefix calls via inclusion–exclusion. Use it for "count points in rectangle" with coordinates compressed to ≤ 10³ per axis; beyond that the O(nm) memory kills it and you move to a merge-sort tree or offline sweep + 1D BIT.

**Interview signal:** if you reach for a Fenwick when the operation is `min`, you have shown you memorised the code without understanding the invariant. Say "sum is invertible so prefix subtraction works; min is not, so this needs a segment tree."

---

## Union-Find (DSU)

```cpp
#include <vector>
#include <numeric>
#include <algorithm>

class DSU {
    std::vector<int> parent, sz;
    int comps;

public:
    explicit DSU(int n) : parent(n), sz(n, 1), comps(n) {
        std::iota(parent.begin(), parent.end(), 0);
    }

    // Iterative path halving: same asymptotics as full compression, no recursion.
    int find(int x) {
        while (parent[x] != x) {
            parent[x] = parent[parent[x]];
            x = parent[x];
        }
        return x;
    }

    bool unite(int a, int b) {                 // union by size
        a = find(a); b = find(b);
        if (a == b) return false;
        if (sz[a] < sz[b]) std::swap(a, b);
        parent[b] = a;
        sz[a] += sz[b];
        --comps;
        return true;
    }

    bool connected(int a, int b) { return find(a) == find(b); }
    int  componentSize(int x)    { return sz[find(x)]; }
    int  components() const      { return comps; }
};
```

- **Inverse Ackermann** — with both path compression and union by size/rank, m operations on n elements cost **O(m · α(n))** amortised. α(n) < 5 for any n below 2^2^65536, so it is constant for every input that fits in the universe. Say "effectively constant, formally inverse Ackermann" — the precision is the signal.
- **One optimisation alone is not enough** — union by size alone gives O(log n); path compression alone gives O(log n) amortised. Only the pair gives α(n).
- **Union by size vs by rank** — identical asymptotics. Size is strictly more useful because `componentSize` falls out for free, which several problems need (e.g. "largest component after each edge").

**Rollback DSU (conceptual):** drop path compression (it destroys the ability to undo), keep union by size, and push `(child_root, old_parent, old_size)` onto a stack on every successful union. `rollback()` pops and restores. Cost rises to **O(log n) per op** but you gain undo, which unlocks:

- **Offline dynamic connectivity** — a segment tree over the *time* axis, each edge inserted into O(log T) time-nodes, DFS over that tree uniting on entry and rolling back on exit.
- **DSU on tree / small-to-large** merging where you must restore state between branches.
- **Backtracking over graph states** where a full rebuild per branch would be O(n) instead of O(log n).

**Gotcha:** `find` returns the *current* root, which changes after unions. Caching `find(x)` across a union is a real bug — recompute it.

---

## Trie

### Standard lowercase-alphabet trie

Flat `std::vector<Node>` with integer child indices, not `Node*`. This is faster, leak-free, and avoids pointer invalidation.

```cpp
#include <array>
#include <string>
#include <vector>

class Trie {
    struct Node {
        std::array<int, 26> next;
        bool terminal = false;
        int  passing  = 0;          // how many words pass through -> prefix counts
        Node() { next.fill(-1); }
    };
    std::vector<Node> nodes;

    int childIndex(char c) const { return c - 'a'; }

public:
    Trie() { nodes.emplace_back(); }                // node 0 is the root

    void insert(const std::string& word) {
        int cur = 0;
        for (char ch : word) {
            int c = childIndex(ch);
            if (nodes[cur].next[c] == -1) {
                nodes[cur].next[c] = static_cast<int>(nodes.size());
                nodes.emplace_back();
            }
            cur = nodes[cur].next[c];
            ++nodes[cur].passing;
        }
        nodes[cur].terminal = true;
    }

    int walk(const std::string& s) const {          // -1 if the path dies
        int cur = 0;
        for (char ch : s) {
            cur = nodes[cur].next[childIndex(ch)];
            if (cur == -1) return -1;
        }
        return cur;
    }

    bool search(const std::string& word) const {
        int node = walk(word);
        return node != -1 && nodes[node].terminal;
    }

    bool startsWith(const std::string& prefix) const { return walk(prefix) != -1; }

    int countWordsWithPrefix(const std::string& prefix) const {
        int node = walk(prefix);
        return node == -1 ? 0 : nodes[node].passing;
    }
};
```

**When you actually need a trie** — only when the problem exploits *shared prefixes*. For pure membership testing, `std::unordered_set<std::string>` is faster and shorter. A trie wins at: prefix counting, autocomplete enumeration, word-search-in-grid pruning, and lexicographically-ordered traversal.

### Bitwise trie — maximum XOR pair

Treat each integer as a 31-bit string and insert it into a binary trie. To maximise `x ^ y`, greedily walk toward the *opposite* bit at every level.

```cpp
#include <array>
#include <vector>

class XorTrie {
    static constexpr int BITS = 30;                 // values < 2^31
    std::vector<std::array<int, 2>> next;

public:
    XorTrie() { next.push_back({{-1, -1}}); }

    void insert(int x) {
        int cur = 0;
        for (int b = BITS; b >= 0; --b) {
            int bit = (x >> b) & 1;
            if (next[cur][bit] == -1) {
                next[cur][bit] = static_cast<int>(next.size());
                next.push_back({{-1, -1}});
            }
            cur = next[cur][bit];
        }
    }

    // Requires at least one prior insert.
    int maxXorWith(int x) const {
        int cur = 0, res = 0;
        for (int b = BITS; b >= 0; --b) {
            int bit  = (x >> b) & 1;
            int want = bit ^ 1;
            if (next[cur][want] != -1) { res |= (1 << b); cur = next[cur][want]; }
            else                        { cur = next[cur][bit]; }
        }
        return res;
    }
};

int findMaximumXOR(const std::vector<int>& nums) {
    XorTrie t;
    int best = 0;
    t.insert(nums[0]);
    for (std::size_t i = 1; i < nums.size(); ++i) {
        best = std::max(best, t.maxXorWith(nums[i]));
        t.insert(nums[i]);
    }
    return best;
}
```

- **Complexity** — O(n·B) time, O(n·B) nodes, B = 31. For n = 2·10⁵ that is ~6·10⁶ operations: comfortably fast.
- **Why greedy is correct here** — a higher bit outweighs every lower bit combined (2^b > Σ_{i<b} 2^i). So taking the opposite bit whenever available is never beatable later. This is a clean exchange argument; see `greedy-proofs-and-exchange-arguments.deep-dive.md`.

**Interview signal:** the bitwise trie is the canonical answer to "max XOR subarray/pair" and the hash-set-of-prefixes trick is the alternative. Mentioning both, and that they are the same greedy idea with different lookup structures, reads as depth.

---

## Monotonic Stack and Monotonic Deque

Both maintain a sequence that is sorted by value; both amortise to O(n) because each element is pushed once and popped once.

| | Monotonic stack | Monotonic deque |
|---|---|---|
| Answers | "next/previous greater or smaller element" | "extremum of a sliding window" |
| Pops from | one end | both ends (front expires, back dominated) |
| Classic problems | largest rectangle in histogram, daily temperatures, trapping rain water, stock span | sliding window maximum, shortest subarray with sum ≥ k, bounded-window DP transitions |
| Amortised cost | O(n) | O(n) |

### Next greater element (monotonic stack)

```cpp
#include <stack>
#include <vector>

// res[i] = index of the first j > i with a[j] > a[i], else -1.
std::vector<int> nextGreaterIndex(const std::vector<int>& a) {
    int n = static_cast<int>(a.size());
    std::vector<int> res(n, -1);
    std::stack<int> st;                          // indices, values strictly decreasing
    for (int i = 0; i < n; ++i) {
        while (!st.empty() && a[st.top()] < a[i]) {
            res[st.top()] = i;
            st.pop();
        }
        st.push(i);
    }
    return res;
}
```

> **Key insight:** the stack invariant *is* the answer. Anything popped when `a[i]` arrives has found its next-greater element, and that is exactly `i`. You never search — you only pop.

### Sliding window maximum (monotonic deque)

```cpp
#include <deque>
#include <vector>

std::vector<int> maxSlidingWindow(const std::vector<int>& a, int k) {
    std::deque<int> dq;                          // indices, values non-increasing
    std::vector<int> out;
    if (k <= 0 || a.size() < static_cast<std::size_t>(k)) return out;
    out.reserve(a.size() - k + 1);

    for (int i = 0; i < static_cast<int>(a.size()); ++i) {
        if (!dq.empty() && dq.front() <= i - k) dq.pop_front();     // expired
        while (!dq.empty() && a[dq.back()] <= a[i]) dq.pop_back();  // dominated
        dq.push_back(i);
        if (i >= k - 1) out.push_back(a[dq.front()]);
    }
    return out;
}
```

- **Store indices, not values** — you cannot test expiry without the index.
- **`<=` vs `<` on the back pop** — for maximum, popping on `<=` discards equal elements; this is safe because the newer index survives longer. Keeping equals is also correct, just slightly more memory.
- **Why not a multiset** — `std::multiset` solves it in O(n log k) and is 6 lines. State that, then give the O(n) deque as the optimisation; showing you know both is the signal.

**Gotcha:** the `if` on the front pop is sufficient (only one element can expire per step); a `while` is also correct but implies you have not reasoned about the invariant.

---

## Sparse Table

Precompute `st[j][i]` = the answer over `[i, i + 2^j - 1]`. Any range is covered by **two overlapping** power-of-two blocks — which is why the operation must be **idempotent** (`f(x,x) == x`): min, max, gcd, bitwise and/or. Sum is *not* idempotent and would double-count the overlap.

```
query(l, r), len = r-l+1, j = floor(log2(len))

  l ─────────────── r
  [──── 2^j ────]
        [──── 2^j ────]
        ^^^^^^^^^ overlap double-counted -> fine for min, fatal for sum
```

```cpp
#include <vector>
#include <algorithm>

class SparseTable {
    std::vector<std::vector<int>> st;
    std::vector<int> lg;

public:
    explicit SparseTable(const std::vector<int>& a) {
        int n = static_cast<int>(a.size());
        lg.assign(n + 1, 0);
        for (int i = 2; i <= n; ++i) lg[i] = lg[i / 2] + 1;
        int K = (n > 0 ? lg[n] : 0) + 1;
        st.assign(K, std::vector<int>(n));
        st[0] = a;
        for (int j = 1; j < K; ++j)
            for (int i = 0; i + (1 << j) <= n; ++i)
                st[j][i] = std::min(st[j - 1][i], st[j - 1][i + (1 << (j - 1))]);
    }

    int query(int l, int r) const {              // inclusive, O(1)
        int j = lg[r - l + 1];
        return std::min(st[j][l], st[j][r - (1 << j) + 1]);
    }
};
```

**Why it cannot do updates:** a single element `a[i]` appears in O(n) different table entries — every block of every length that contains `i`. Updating it means recomputing all of them, which is O(n log n) per update, strictly worse than rebuilding. Mutability is the price paid for O(1) queries.

**Interview signal:** "no updates, idempotent op, 10⁶ queries" → sparse table, said in one breath, immediately rules you in. The follow-up "what if I now add updates?" is testing whether you will correctly abandon it for a segment tree rather than patch it.

---

## Heap Variants

### Binary heap internals

- **Layout** — a complete binary tree flattened into an array: parent of `i` is `(i-1)/2`, children are `2i+1` and `2i+2`. No pointers, perfect cache locality.
- **`push`** — append at the end, then sift-up while smaller than the parent. O(log n).
- **`pop`** — move the last element to the root, sift-down. O(log n).
- **Heapify is O(n), not O(n log n)** — the classic result: most nodes are near the leaves and sift down O(1) levels. Σ (n/2^(h+1))·h converges to n. `std::priority_queue` built from a range uses this.
- **`std::priority_queue` is a max-heap by default** — a min-heap needs `std::priority_queue<T, std::vector<T>, std::greater<T>>`. Forgetting this is the most common live-coding slip in heap problems.

### Two heaps — running median

Keep the lower half in a max-heap and the upper half in a min-heap, with the size invariant `lo.size() ∈ {hi.size(), hi.size()+1}`. The median is then at the tops.

```
        lo (max-heap)          hi (min-heap)
    [ 1  3  5 ]   <- tops ->   [ 7  9 11 ]
            ^                   ^
          median candidates: 5 and 7
```

```cpp
#include <queue>
#include <vector>
#include <functional>

class MedianFinder {
    std::priority_queue<int> lo;                                       // lower half, max-heap
    std::priority_queue<int, std::vector<int>, std::greater<int>> hi;  // upper half, min-heap

public:
    void addNum(int num) {
        lo.push(num);                      // 1. always into lo
        hi.push(lo.top()); lo.pop();       // 2. move lo's max over -> ordering holds
        if (hi.size() > lo.size()) {       // 3. rebalance sizes
            lo.push(hi.top());
            hi.pop();
        }
    }

    double findMedian() const {
        if (lo.size() > hi.size()) return static_cast<double>(lo.top());
        return (static_cast<double>(lo.top()) + hi.top()) / 2.0;
    }
};
```

- **Why the push-then-move dance** — it makes correctness independent of where `num` falls relative to the current median. No comparisons, no branches, no off-by-one.
- **Complexity** — `addNum` O(log n), `findMedian` O(1), space O(n).
- **Deletion variant** — "median of a sliding window" needs lazy deletion (a `std::unordered_map<int,int>` of pending removals, purged from the tops) or a `std::multiset` with an iterator to the middle. Mention the multiset version first; it is what interviewers expect.

**Gotcha:** `findMedian` must return `double` and the sum must be cast *before* division. `(lo.top() + hi.top()) / 2` is integer division, and for two large ints it also overflows.

---

## LRU Cache

The canonical "can you compose two data structures" question. Requirements: `get` and `put` both **O(1)**, evict least-recently-used at capacity.

```
hash map: key -> node*            doubly linked list (recency order)

  10 ─┐
  20 ─┼──►   head <-> [20] <-> [10] <-> [7] <-> tail
   7 ─┘             most recent        least recent
                                          ^ evict here
```

- **Hash map alone** — O(1) lookup, but no recency order.
- **Linked list alone** — O(1) move-to-front once you hold the node, but O(n) to *find* the node.
- **Together** — the map gives you the node pointer in O(1); the list gives you O(1) unlink/relink. Neither works without the other; that composition *is* the answer.

```cpp
#include <unordered_map>

class LRUCache {
    struct Node {
        int key, value;
        Node* prev;
        Node* next;
    };

    int capacity;
    std::unordered_map<int, Node*> table;
    Node* head;   // sentinel; head->next is most recent
    Node* tail;   // sentinel; tail->prev is least recent

    void unlink(Node* n) {
        n->prev->next = n->next;
        n->next->prev = n->prev;
    }
    void pushFront(Node* n) {
        n->next = head->next;
        n->prev = head;
        head->next->prev = n;
        head->next = n;
    }

public:
    explicit LRUCache(int cap)
        : capacity(cap),
          head(new Node{0, 0, nullptr, nullptr}),
          tail(new Node{0, 0, nullptr, nullptr}) {
        head->next = tail;
        tail->prev = head;
    }

    ~LRUCache() {
        for (Node* cur = head; cur != nullptr; ) {
            Node* nx = cur->next;
            delete cur;
            cur = nx;
        }
    }

    LRUCache(const LRUCache&)            = delete;   // raw owning pointers
    LRUCache& operator=(const LRUCache&) = delete;

    int get(int key) {
        auto it = table.find(key);
        if (it == table.end()) return -1;
        unlink(it->second);
        pushFront(it->second);
        return it->second->value;
    }

    void put(int key, int value) {
        auto it = table.find(key);
        if (it != table.end()) {
            it->second->value = value;
            unlink(it->second);
            pushFront(it->second);
            return;
        }
        if (static_cast<int>(table.size()) == capacity) {
            Node* lru = tail->prev;
            unlink(lru);
            table.erase(lru->key);
            delete lru;
        }
        Node* n = new Node{key, value, nullptr, nullptr};
        pushFront(n);
        table[key] = n;
    }
};
```

### The idiomatic 20-line version

Production C++ would not hand-roll the list. `std::list::splice` is O(1) and does not invalidate iterators — exactly what is needed.

```cpp
#include <list>
#include <unordered_map>
#include <utility>

class LRUCacheSTL {
    int capacity;
    std::list<std::pair<int, int>> order;                                  // front = MRU
    std::unordered_map<int, std::list<std::pair<int, int>>::iterator> table;

public:
    explicit LRUCacheSTL(int cap) : capacity(cap) {}

    int get(int key) {
        auto it = table.find(key);
        if (it == table.end()) return -1;
        order.splice(order.begin(), order, it->second);   // O(1), iterator stays valid
        return it->second->second;
    }

    void put(int key, int value) {
        auto it = table.find(key);
        if (it != table.end()) {
            it->second->second = value;
            order.splice(order.begin(), order, it->second);
            return;
        }
        if (static_cast<int>(table.size()) == capacity) {
            table.erase(order.back().first);
            order.pop_back();
        }
        order.emplace_front(key, value);
        table[key] = order.begin();
    }
};
```

| Point interviewers probe | Correct answer |
|---|---|
| Why a *doubly* linked list? | Singly linked cannot unlink a node in O(1) without its predecessor. |
| Why sentinel head/tail? | Removes every null check in unlink/pushFront — fewer branches, fewer bugs. |
| Why does the map store the node, not the value? | You need the list position, which only the node gives you. |
| `put` on an existing key at capacity | Must **not** evict — it is an update, not an insertion. Classic off-by-one bug. |
| Thread safety | A single `std::mutex` around both methods is correct but serialises. Real caches shard by key hash. See `concurrency-interview-problems.deep-dive.md`. |
| LFU instead of LRU | Needs frequency buckets: `map<freq, list<Node>>` plus a `minFreq` pointer. Much harder; be glad it was LRU. |

**Gotcha:** `std::unordered_map` iterators are invalidated by rehash, but `std::list` iterators *never* are (except for the erased element). That asymmetry is exactly why the STL version stores list iterators in the map and not the reverse.

---

## Cross-references

- **Tree-shaped range structures over an actual tree** (HLD, Euler tour + BIT, LCA) — `tree-algorithms-and-lca.deep-dive.md`
- **Tries for substring rather than prefix matching** (suffix automaton, Aho–Corasick, Z-function) — `string-algorithms-kmp-hashing.deep-dive.md`
- **DSU as the engine of Kruskal's MST** — `graph-algorithms-mastery.deep-dive.md`
- **Binary search *on* a Fenwick/segment tree** (`lowerBound` above) — `binary-search-patterns.deep-dive.md`
- **Caching strategy at system scale** (write-through vs write-back, eviction under skew) — `../../17-system-design/system-design.md`
