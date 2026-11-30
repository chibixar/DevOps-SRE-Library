# Deep Dive: Graph Algorithms Mastery

Complete C++17 implementations, complexity analysis, and selection criteria for the graph algorithms that appear in FAANG interviews. Every algorithm here assumes `adj` as `vector<vector<int>>` or `vector<vector<pair<int,int>>>` for weighted graphs.

---

## 1. Representation Choice

| Representation | Space | Edge lookup | Neighbour iteration | Use when |
|---|---|---|---|---|
| Adjacency list | O(V+E) | O(deg) | O(deg) | Default — sparse graphs, almost always |
| Adjacency matrix | O(V²) | O(1) | O(V) | V ≤ ~1000, dense, Floyd-Warshall, frequent edge queries |
| Edge list | O(E) | O(E) | — | Bellman-Ford, Kruskal, input parsing |
| Implicit (grid / state space) | O(1) | O(1) | O(4) or O(8) | Grid BFS, puzzle states, word ladder |

```cpp
// Weighted adjacency list, the workhorse form
using Edge = pair<int, int>;                 // {neighbour, weight}
vector<vector<Edge>> adj(n);
adj[u].push_back({v, w});
adj[v].push_back({u, w});                    // omit for directed graphs
```

**Gotcha:** Sparse means E ≈ V; dense means E ≈ V². An adjacency matrix on V = 10⁵ needs 10¹⁰ cells — the representation choice is often the whole difference between TLE/MLE and accepted.

---

## 2. BFS and DFS

### BFS — iterative, the only sane form

```cpp
vector<int> bfs(const vector<vector<int>>& adj, int src) {
    int n = adj.size();
    vector<int> dist(n, -1);
    queue<int> q;
    dist[src] = 0;
    q.push(src);
    while (!q.empty()) {
        int u = q.front(); q.pop();
        for (int v : adj[u])
            if (dist[v] == -1) {             // mark on ENQUEUE, not on dequeue
                dist[v] = dist[u] + 1;
                q.push(v);
            }
    }
    return dist;                              // -1 = unreachable
}
```

> **Key insight:** Mark visited when **enqueuing**, not when dequeuing. Marking on dequeue allows the same vertex to enter the queue once per incoming edge, degrading to O(V·E) and producing duplicate expansions.

### Level-by-level BFS (when the layer boundary matters)

```cpp
int levels = 0;
while (!q.empty()) {
    int sz = q.size();                        // snapshot: current layer size
    for (int i = 0; i < sz; ++i) {
        int u = q.front(); q.pop();
        for (int v : adj[u]) if (!seen[v]) { seen[v] = true; q.push(v); }
    }
    ++levels;
}
```

### Multi-source BFS

Push every source with distance 0 before the loop starts. Computes, for every vertex, the distance to the *nearest* source in one O(V+E) pass — not |S| separate BFS runs.

```cpp
for (int s : sources) { dist[s] = 0; q.push(s); }
```

### 0-1 BFS (weights in {0, 1})

```cpp
vector<int> zeroOneBfs(const vector<vector<Edge>>& adj, int src) {
    vector<int> dist(adj.size(), INT_MAX);
    deque<int> dq;
    dist[src] = 0; dq.push_front(src);
    while (!dq.empty()) {
        int u = dq.front(); dq.pop_front();
        for (auto [v, w] : adj[u])
            if (dist[u] + w < dist[v]) {
                dist[v] = dist[u] + w;
                if (w == 0) dq.push_front(v); else dq.push_back(v);
            }
    }
    return dist;
}
```

### DFS — recursive and iterative

```cpp
// Recursive: clean, but O(depth) stack. Risky beyond ~10^5 depth.
void dfsRec(int u, const vector<vector<int>>& adj, vector<bool>& seen) {
    seen[u] = true;
    for (int v : adj[u]) if (!seen[v]) dfsRec(v, adj, seen);
}

// Iterative pre-order: direct stack translation.
void dfsIter(int src, const vector<vector<int>>& adj) {
    vector<bool> seen(adj.size(), false);
    vector<int> st{src};
    while (!st.empty()) {
        int u = st.back(); st.pop_back();
        if (seen[u]) continue;                // check on POP: node may be pushed twice
        seen[u] = true;
        for (int v : adj[u]) if (!seen[v]) st.push_back(v);
    }
}

// Iterative with post-order hooks: state machine over (node, child index).
void dfsIterPostOrder(int src, const vector<vector<int>>& adj, vector<int>& order) {
    vector<bool> seen(adj.size(), false);
    vector<pair<int, size_t>> st{{src, 0}};
    seen[src] = true;
    while (!st.empty()) {
        auto& [u, idx] = st.back();
        if (idx < adj[u].size()) {
            int v = adj[u][idx++];
            if (!seen[v]) { seen[v] = true; st.push_back({v, 0}); }
        } else {
            order.push_back(u);               // post-order position
            st.pop_back();
        }
    }
}
```

| | BFS | DFS |
|---|---|---|
| Finds | Shortest path (unweighted) | Any path, structural properties |
| Memory | O(width) — can be huge on wide graphs | O(depth) |
| Natural for | Levels, shortest hops, flood fill by rings | Cycles, SCC, topological order, bridges, backtracking |
| Queue/stack | `queue` | `stack` / recursion |
| Complexity | O(V+E) | O(V+E) |

**Interview signal:** Stating "BFS because edges are unweighted and I need the minimum number of steps" — connecting the choice to the problem's cost model rather than to habit.

---

## 3. Topological Sort and Cycle Detection

### Kahn's algorithm (BFS-based) — cycle detection as a byproduct

```cpp
// Returns a topological order, or an empty vector if the graph has a cycle.
vector<int> topoKahn(const vector<vector<int>>& adj) {
    int n = adj.size();
    vector<int> indeg(n, 0), order;
    for (int u = 0; u < n; ++u) for (int v : adj[u]) ++indeg[v];
    queue<int> q;
    for (int u = 0; u < n; ++u) if (indeg[u] == 0) q.push(u);
    while (!q.empty()) {
        int u = q.front(); q.pop();
        order.push_back(u);
        for (int v : adj[u]) if (--indeg[v] == 0) q.push(v);
    }
    return order.size() == static_cast<size_t>(n) ? order : vector<int>{};
}
```

> **Key insight:** `order.size() < n` is exactly equivalent to "a cycle exists". Vertices inside a cycle never reach in-degree 0, so they are never emitted. No separate cycle check is needed.

For a **lexicographically smallest** topological order, swap `queue` for `priority_queue<int, vector<int>, greater<int>>`, raising the cost to O(V log V + E).

### DFS-based topological sort with explicit 3-colour cycle detection

```cpp
// colour: 0 = white (unvisited), 1 = grey (on stack), 2 = black (finished)
struct TopoDfs {
    const vector<vector<int>>& adj;
    vector<int> colour, order;
    bool hasCycle = false;
    explicit TopoDfs(const vector<vector<int>>& g) : adj(g), colour(g.size(), 0) {}

    void dfs(int u) {
        colour[u] = 1;
        for (int v : adj[u]) {
            if (colour[v] == 1) { hasCycle = true; return; }  // back edge -> cycle
            if (colour[v] == 0) { dfs(v); if (hasCycle) return; }
        }
        colour[u] = 2;
        order.push_back(u);                   // post-order
    }
    vector<int> solve() {
        for (size_t u = 0; u < adj.size(); ++u)
            if (colour[u] == 0) { dfs(u); if (hasCycle) return {}; }
        reverse(order.begin(), order.end());  // reverse post-order = topo order
        return order;
    }
};
```

| | Kahn | DFS-based |
|---|---|---|
| Cycle detection | `order.size() != n` | Grey vertex encountered (back edge) |
| Order produced | Natural layering, supports lexicographic control | Reverse post-order |
| Stack risk | None | O(V) recursion depth |
| Extra output | Longest-path layering is easy | Finish times, needed for Kosaraju SCC |

**Gotcha:** Three colours are mandatory for **directed** cycle detection. A two-state visited flag cannot distinguish a back edge (cycle) from a cross/forward edge to an already-finished vertex, and will report false cycles on a DAG like `1→2, 1→3, 2→3`.

**Interview signal:** "Course Schedule", "build order", "task dependencies", "alien dictionary" are all topological sort. Name it in the first thirty seconds.

---

## 4. Dijkstra

```cpp
// Lazy-deletion Dijkstra: the standard competitive/interview form.
vector<long long> dijkstra(const vector<vector<Edge>>& adj, int src) {
    const long long INF = LLONG_MAX / 4;
    vector<long long> dist(adj.size(), INF);
    using State = pair<long long, int>;                   // {distance, vertex}
    priority_queue<State, vector<State>, greater<State>> pq;
    dist[src] = 0;
    pq.push({0, src});
    while (!pq.empty()) {
        auto [d, u] = pq.top(); pq.pop();
        if (d > dist[u]) continue;                        // stale entry -> discard
        for (auto [v, w] : adj[u])
            if (d + w < dist[v]) {
                dist[v] = d + w;
                pq.push({dist[v], v});                    // push, never decrease-key
            }
    }
    return dist;
}
```

### Lazy deletion vs decrease-key

| | Lazy deletion (push duplicates) | Decrease-key |
|---|---|---|
| Data structure | `std::priority_queue` (binary heap) | Indexed heap / Fibonacci heap / `std::set` |
| Heap size | Up to O(E) entries | Exactly O(V) entries |
| Complexity | O(E log E) = O(E log V) | O(E log V) binary; O(E + V log V) Fibonacci |
| Implementation | ~10 lines | Index-tracking heap, error-prone |
| Practical speed | Faster in almost all real cases | Fibonacci heap constants are bad |
| Verdict | **Use this** | Mention it, do not write it |

Since E ≤ V², `log E ≤ 2 log V`, so lazy deletion is asymptotically identical to the binary-heap decrease-key form. The only memory cost is a heap that can grow to O(E).

The `if (d > dist[u]) continue;` line is the lazy deletion. Without it, stale entries are reprocessed and the algorithm still terminates with correct distances — but may do O(E) redundant relaxation passes.

### Worked trace

```
        Graph (undirected, weights on edges):

              4            8
        (A)-------(B)-------(C)
         |        / \        |
        8|      11   7      2|
         |      /     \      |
        (H)---(I)     (D)---(E)
           7     2       9      ... (simplified: use the subgraph below)

  Concrete small graph, directed, source = A:
        A->B = 4      A->C = 2
        B->C = 5      B->D = 10
        C->B = 1      C->E = 3
        D->F = 11     E->D = 4
```

Priority queue state, step by step:

```
 Step  Pop        dist after relaxation            PQ contents (sorted)
 ----  ---------  -------------------------------  -----------------------------
  0    --         A=0  rest=INF                    [(0,A)]
  1    (0,A)      B=4, C=2                         [(2,C) (4,B)]
  2    (2,C)      B=min(4, 2+1)=3, E=2+3=5         [(3,B) (4,B)stale (5,E)]
  3    (3,B)      C: 3+5=8 > 2 no, D=3+10=13       [(4,B)stale (5,E) (13,D)]
  4    (4,B)      d=4 > dist[B]=3  -> SKIP (stale) [(5,E) (13,D)]
  5    (5,E)      D=min(13, 5+4)=9                 [(9,D) (13,D)stale]
  6    (9,D)      F=9+11=20                        [(13,D)stale (20,F)]
  7    (13,D)     d=13 > dist[D]=9 -> SKIP         [(20,F)]
  8    (20,F)     no outgoing edges                []

  Final: A=0  B=3  C=2  D=9  E=5  F=20
```

Note steps 4 and 7: two stale entries discarded in one run on a six-vertex graph. On real graphs stale entries are common but cheap — a single comparison each.

> **Key insight:** Dijkstra's correctness proof requires that extending a path never decreases its cost. A single negative edge breaks the greedy invariant: a vertex may be finalized before a cheaper route through a later-discovered negative edge is found. Non-negativity is not a convenience, it is load-bearing.

### Variants

| Variant | Change |
|---|---|
| Path reconstruction | Keep `parent[v] = u` on each successful relaxation; walk back from target |
| Count shortest paths | `ways[v] += ways[u]` on tie, `ways[v] = ways[u]` on strict improvement |
| Second shortest path | Keep the two best distances per vertex; pop until both are final |
| K shortest paths | Allow each vertex to be popped up to K times |
| Constrained (e.g. ≤ k stops) | State becomes `(vertex, stopsUsed)`; `dist` is 2-D |
| Maximize bottleneck (widest path) | Replace `d + w` with `min(d, w)` and use a max-heap |

**Gotcha:** `dist` as `int` with `INT_MAX` sentinel overflows on `dist[u] + w`. Use `long long` with `LLONG_MAX / 4`, or guard with `if (dist[u] == INF) continue;`.

---

## 5. Bellman-Ford

```cpp
struct BellmanFordResult {
    vector<long long> dist;
    bool negativeCycle = false;
};

// edges: {u, v, w} directed. V-1 relaxation rounds, then one detection round.
BellmanFordResult bellmanFord(int n, const vector<array<long long,3>>& edges, int src) {
    const long long INF = LLONG_MAX / 4;
    BellmanFordResult r;
    r.dist.assign(n, INF);
    r.dist[src] = 0;
    for (int it = 0; it < n - 1; ++it) {
        bool changed = false;
        for (auto& [u, v, w] : edges) {
            if (r.dist[u] == INF) continue;
            if (r.dist[u] + w < r.dist[v]) { r.dist[v] = r.dist[u] + w; changed = true; }
        }
        if (!changed) break;                    // early exit: already converged
    }
    for (auto& [u, v, w] : edges)               // V-th round: any improvement = cycle
        if (r.dist[u] != INF && r.dist[u] + w < r.dist[v]) { r.negativeCycle = true; break; }
    return r;
}
```

**Why exactly V−1 rounds:** any shortest path in a graph without negative cycles is simple and therefore has at most V−1 edges. Round `k` guarantees correctness for all shortest paths using ≤ k edges. If a V-th round still improves something, the improving path has ≥ V edges, so it repeats a vertex — a negative cycle.

### Identifying which vertices are affected by a negative cycle

```cpp
// After detection: run n more rounds, marking everything reachable from a relaxed vertex.
vector<bool> affectedByNegCycle(int n, const vector<array<long long,3>>& edges,
                                vector<long long>& dist) {
    const long long INF = LLONG_MAX / 4;
    vector<bool> bad(n, false);
    for (int it = 0; it < n; ++it)
        for (auto& [u, v, w] : edges)
            if (dist[u] != INF && (dist[u] + w < dist[v] || bad[u])) {
                dist[v] = dist[u] + w;
                bad[v] = true;
            }
    return bad;
}
```

| Property | Value |
|---|---|
| Complexity | O(V·E); O(V·E) worst even with early exit |
| Negative weights | Yes |
| Negative cycle | Detected (and locatable) |
| Typical uses | Currency arbitrage, difference constraint systems, graphs with penalties |
| Distributed variant | Distance-vector routing (RIP) is Bellman-Ford |

**Gotcha:** A negative cycle that is **unreachable from the source** does not affect any `dist` value and will not be detected by a source-rooted run. To find any negative cycle anywhere, initialize all `dist` to 0 (equivalent to adding a virtual super-source with 0-weight edges to every vertex).

---

## 6. Floyd-Warshall

```cpp
// dist is an n x n matrix: dist[i][j] = weight of edge i->j, INF if absent, 0 on diagonal.
void floydWarshall(vector<vector<long long>>& dist) {
    int n = dist.size();
    const long long INF = LLONG_MAX / 4;
    for (int k = 0; k < n; ++k)                 // k MUST be the outermost loop
        for (int i = 0; i < n; ++i) {
            if (dist[i][k] == INF) continue;
            for (int j = 0; j < n; ++j) {
                if (dist[k][j] == INF) continue;
                dist[i][j] = min(dist[i][j], dist[i][k] + dist[k][j]);
            }
        }
}

bool hasNegativeCycle(const vector<vector<long long>>& dist) {
    for (size_t i = 0; i < dist.size(); ++i) if (dist[i][i] < 0) return true;
    return false;
}
```

> **Key insight:** The `k` loop is the DP dimension — `dist[i][j]` after iteration `k` is the shortest i→j path using only vertices `{0..k}` as intermediates. Putting `k` inner instead of outer silently produces wrong answers on graphs needing multi-hop improvements, and is the classic Floyd-Warshall bug.

| Property | Value |
|---|---|
| Complexity | O(V³) time, O(V²) space |
| Practical limit | V ≤ ~500 (1.25·10⁸ operations) |
| Negative weights | Yes |
| Negative cycle | `dist[i][i] < 0` for some i |
| Path reconstruction | `next[i][j] = k` updated alongside, then walk the chain |
| Other uses | Transitive closure (replace `min/+` with `or/and`), minimax path (`min/max`) |

**Gotcha:** `INF + INF` overflows `int`. Either use `long long` or guard with the `continue` statements shown above; the guards are also a meaningful speedup on sparse matrices.

---

## 7. Union-Find (Disjoint Set Union)

```cpp
struct DSU {
    vector<int> parent, rank_, size_;
    int components;

    explicit DSU(int n) : parent(n), rank_(n, 0), size_(n, 1), components(n) {
        iota(parent.begin(), parent.end(), 0);
    }

    int find(int x) {                            // iterative, path compression
        int root = x;
        while (parent[root] != root) root = parent[root];
        while (parent[x] != root) { int nxt = parent[x]; parent[x] = root; x = nxt; }
        return root;
    }

    bool unite(int a, int b) {                   // union by rank
        a = find(a); b = find(b);
        if (a == b) return false;                // already connected
        if (rank_[a] < rank_[b]) swap(a, b);
        parent[b] = a;
        size_[a] += size_[b];
        if (rank_[a] == rank_[b]) ++rank_[a];
        --components;
        return true;
    }

    bool connected(int a, int b) { return find(a) == find(b); }
    int  componentSize(int x)    { return size_[find(x)]; }
};
```

| Optimization | Alone | Combined |
|---|---|---|
| Neither | O(n) per operation | — |
| Path compression only | O(log n) amortized | — |
| Union by rank/size only | O(log n) worst case | — |
| Both | — | **O(α(n)) amortized** |

- **α(n)** — the inverse Ackermann function. `α(n) ≤ 4` for every `n` below the number of atoms in the observable universe, so DSU operations are constant time for all practical purposes.
- **Union by rank vs union by size** — rank tracks an upper bound on tree height; size tracks element count. Both give the same asymptotic bound; size is more useful when the problem asks for component sizes.
- **Path compression is not idempotent-free** — it mutates during `find`, so `find` cannot be marked `const`.

### Common DSU applications

| Problem | Reduction |
|---|---|
| Number of connected components | `dsu.components` after processing all edges |
| Redundant connection | First edge where `unite` returns `false` |
| Kruskal's MST | Sort edges; accept an edge iff `unite` succeeds |
| Accounts merge / friend circles | Union by shared key, then group by root |
| Offline dynamic connectivity (additions only) | Process queries in order |
| Cycle detection in an **undirected** graph | `unite` returns `false` |
| DSU with rollback | Skip path compression, keep a union stack, undo by restoring parent/rank |
| Weighted / parity DSU | Store an offset to the parent; maintain it through compression |

**Gotcha:** DSU supports union but **not** split. "Remove an edge, is the graph still connected?" must be processed offline in reverse (turning removals into additions) or with a link-cut tree.

**Interview signal:** Recognizing that DSU is the answer whenever the problem reduces to "group things that are transitively related" — and noting that DSU is strictly cheaper than DFS-per-query when connectivity is queried repeatedly.

---

## 8. Minimum Spanning Tree

### Kruskal's (edge-centric, uses DSU)

```cpp
struct WEdge { int u, v; long long w; };

// Returns {total weight, chosen edges}. Weight is -1 if the graph is disconnected.
pair<long long, vector<WEdge>> kruskal(int n, vector<WEdge> edges) {
    sort(edges.begin(), edges.end(), [](const WEdge& a, const WEdge& b){ return a.w < b.w; });
    DSU dsu(n);
    long long total = 0;
    vector<WEdge> mst;
    for (const auto& e : edges)
        if (dsu.unite(e.u, e.v)) { total += e.w; mst.push_back(e); }
    if (static_cast<int>(mst.size()) != n - 1) return {-1, {}};   // disconnected
    return {total, mst};
}
```

### Prim's (vertex-centric, uses a priority queue)

```cpp
long long prim(const vector<vector<Edge>>& adj) {
    int n = adj.size();
    vector<bool> inMst(n, false);
    using State = pair<long long, int>;                 // {edge weight, vertex}
    priority_queue<State, vector<State>, greater<State>> pq;
    pq.push({0, 0});
    long long total = 0;
    int taken = 0;
    while (!pq.empty() && taken < n) {
        auto [w, u] = pq.top(); pq.pop();
        if (inMst[u]) continue;                         // lazy deletion again
        inMst[u] = true;
        total += w;
        ++taken;
        for (auto [v, ew] : adj[u]) if (!inMst[v]) pq.push({ew, v});
    }
    return taken == n ? total : -1;                     // -1 = disconnected
}
```

| | Kruskal | Prim (heap) | Prim (dense, O(V²)) |
|---|---|---|---|
| Complexity | O(E log E) | O(E log V) | O(V²) |
| Data structure | DSU + sort | Priority queue | Plain array scan |
| Best for | Sparse graphs, edge list input | Moderate density | Dense (E ≈ V²), e.g. complete geometric graphs |
| Grows | Forest, merging | A single connected tree | A single connected tree |
| Disconnected graph | Produces a minimum spanning **forest** naturally | Only reaches one component | Only reaches one component |

> **Key insight:** Both rest on the **cut property** — for any partition of the vertices, the minimum-weight edge crossing the cut belongs to some MST. Kruskal applies it globally by weight order; Prim applies it locally at the growing tree's frontier.

**Gotcha:** "Connect all points with minimum total cost" where any pair can be connected is a *complete* graph: E = V²/2. Building the explicit edge list for V = 1000 means 5·10⁵ edges (fine), but V = 10⁵ means 5·10⁹ (impossible) — that variant requires geometric structure such as a Delaunay triangulation or a coordinate-sorted candidate set.

---

## 9. Bipartite Checking (2-Colouring)

```cpp
// Returns the colouring (0/1 per vertex), or an empty vector if not bipartite.
vector<int> twoColour(const vector<vector<int>>& adj) {
    int n = adj.size();
    vector<int> colour(n, -1);
    for (int s = 0; s < n; ++s) {
        if (colour[s] != -1) continue;                  // handle every component
        colour[s] = 0;
        queue<int> q; q.push(s);
        while (!q.empty()) {
            int u = q.front(); q.pop();
            for (int v : adj[u]) {
                if (colour[v] == -1) { colour[v] = colour[u] ^ 1; q.push(v); }
                else if (colour[v] == colour[u]) return {};   // odd cycle
            }
        }
    }
    return colour;
}
```

- **Theorem** — a graph is bipartite ⟺ it contains no odd-length cycle ⟺ it is 2-colourable.
- **Complexity** — O(V+E).
- **Applications** — "divide into two groups with no conflicts", stable matching pre-checks, maximum bipartite matching (Hopcroft-Karp, Hungarian algorithm), conflict graphs.

**Gotcha:** Starting BFS only from vertex 0 misses disconnected components. A graph is bipartite only if *every* component is.

---

## 10. Tarjan's SCC and Bridges/Articulation Points

All three share the same machinery: DFS discovery times (`tin`) plus the lowest discovery time reachable from the subtree (`low`).

### Strongly connected components

```cpp
struct TarjanSCC {
    const vector<vector<int>>& adj;
    vector<int> tin, low, comp, stk;
    vector<bool> onStack;
    int timer = 0, sccCount = 0;

    explicit TarjanSCC(const vector<vector<int>>& g)
        : adj(g), tin(g.size(), -1), low(g.size(), 0),
          comp(g.size(), -1), onStack(g.size(), false) {}

    void dfs(int u) {
        tin[u] = low[u] = timer++;
        stk.push_back(u);
        onStack[u] = true;
        for (int v : adj[u]) {
            if (tin[v] == -1) { dfs(v); low[u] = min(low[u], low[v]); }
            else if (onStack[v]) low[u] = min(low[u], tin[v]);   // back edge: use tin
        }
        if (low[u] == tin[u]) {                 // u is an SCC root
            while (true) {
                int w = stk.back(); stk.pop_back();
                onStack[w] = false;
                comp[w] = sccCount;
                if (w == u) break;
            }
            ++sccCount;
        }
    }
    void solve() { for (size_t u = 0; u < adj.size(); ++u) if (tin[u] == -1) dfs(u); }
};
```

- **Complexity** — O(V+E), single DFS pass.
- **`onStack` is essential** — a cross edge into an already-completed SCC must not lower `low[u]`, otherwise distinct SCCs merge.
- **Output order** — Tarjan emits SCCs in *reverse* topological order of the condensation DAG, which is free and often exactly what the problem needs.
- **Condensation** — contracting each SCC to a single node yields a DAG; most "cycles in a directed graph" problems reduce to DP on that DAG.

### Bridges and articulation points (undirected)

```cpp
struct BridgesAP {
    const vector<vector<int>>& adj;
    vector<int> tin, low;
    vector<bool> isAP;
    vector<pair<int,int>> bridges;
    int timer = 0;

    explicit BridgesAP(const vector<vector<int>>& g)
        : adj(g), tin(g.size(), -1), low(g.size(), 0), isAP(g.size(), false) {}

    void dfs(int u, int parent) {
        tin[u] = low[u] = timer++;
        int children = 0;
        for (int v : adj[u]) {
            if (v == parent) { parent = -2; continue; }   // skip ONE parent edge only
            if (tin[v] != -1) { low[u] = min(low[u], tin[v]); continue; }  // back edge
            dfs(v, u);
            low[u] = min(low[u], low[v]);
            if (low[v] > tin[u]) bridges.push_back({u, v});       // strict > : bridge
            if (low[v] >= tin[u] && parent != -1) isAP[u] = true; // >= : articulation
            ++children;
        }
        if (parent == -1 && children > 1) isAP[u] = true;         // root special case
    }
    void solve() { for (size_t u = 0; u < adj.size(); ++u) if (tin[u] == -1) dfs(u, -1); }
};
```

| Condition | Meaning |
|---|---|
| `low[v] > tin[u]` | Edge (u,v) is a **bridge** — no back edge from v's subtree reaches u or above |
| `low[v] >= tin[u]`, u not root | u is an **articulation point** — v's subtree depends on u |
| Root with ≥ 2 DFS children | Root is an articulation point |
| Root with 1 child | Root is **not** an articulation point |

| Concept | Removal of it | Found by |
|---|---|---|
| Bridge | Increases the component count | `low[v] > tin[u]` |
| Articulation point | Increases the component count | `low[v] >= tin[u]` |
| Biconnected component | — | Edge stack popped at articulation points |
| SCC | — | Tarjan vertex stack at `low[u] == tin[u]` |

**Gotcha:** With **parallel edges** between u and v, the `v == parent` skip must only skip one of them — the trick above (`parent = -2` after the first skip) handles it. Skipping by vertex identity alone wrongly reports a multi-edge as a bridge.

**Interview signal:** Framing it as reliability — "which single link, if it fails, partitions the network" is a bridge; "which single node, if it fails, partitions the network" is an articulation point. SRE-adjacent framing lands well.

---

## 11. A*

```cpp
// h must be ADMISSIBLE (never overestimates the true remaining cost).
vector<long long> astar(const vector<vector<Edge>>& adj, int src, int goal,
                        const function<long long(int)>& h) {
    const long long INF = LLONG_MAX / 4;
    vector<long long> g(adj.size(), INF);
    using State = pair<long long, int>;             // {f = g + h, vertex}
    priority_queue<State, vector<State>, greater<State>> open;
    g[src] = 0;
    open.push({h(src), src});
    while (!open.empty()) {
        auto [f, u] = open.top(); open.pop();
        if (u == goal) break;                       // goal popped => optimal
        if (f - h(u) > g[u]) continue;              // stale entry
        for (auto [v, w] : adj[u])
            if (g[u] + w < g[v]) {
                g[v] = g[u] + w;
                open.push({g[v] + h(v), v});
            }
    }
    return g;
}
```

| Heuristic property | Definition | Consequence |
|---|---|---|
| **Admissible** | `h(n) ≤ true cost from n to goal` for all n | A* returns an optimal path |
| **Consistent (monotone)** | `h(u) ≤ w(u,v) + h(v)` for every edge | Each node is expanded at most once; no re-opening needed |
| `h ≡ 0` | Trivially admissible | A* degenerates exactly to Dijkstra |
| `h` = exact distance | Admissible and consistent | A* expands only nodes on an optimal path |
| `h` overestimates | Inadmissible | Faster, but the returned path may be suboptimal |

| Grid movement | Admissible heuristic |
|---|---|
| 4-directional, unit cost | Manhattan: `\|dx\| + \|dy\|` |
| 8-directional, unit cost | Chebyshev: `max(\|dx\|, \|dy\|)` |
| Any angle / Euclidean cost | Euclidean: `sqrt(dx² + dy²)` |
| Weighted terrain, min cost c | `c · Manhattan` |

> **Key insight:** Consistency implies admissibility, not the reverse. With a merely admissible but inconsistent heuristic, A* must allow re-opening of closed nodes to stay optimal — otherwise it can lock in a suboptimal path.

**Gotcha:** Using Euclidean distance as the heuristic on a 4-directional unit-cost grid is admissible (it underestimates) but weak — Manhattan dominates it and expands far fewer nodes. A tighter admissible heuristic is always at least as good.

---

## 12. Algorithm Selection Decision Table

| Problem shape | Algorithm | Complexity |
|---|---|---|
| Shortest path, unweighted | BFS | O(V+E) |
| Shortest path, weights ∈ {0,1} | 0-1 BFS (deque) | O(V+E) |
| Shortest path, non-negative weights | Dijkstra | O(E log V) |
| Shortest path, negative weights allowed | Bellman-Ford | O(V·E) |
| Shortest path, detect negative cycle | Bellman-Ford V-th round | O(V·E) |
| All-pairs, V ≤ 500 | Floyd-Warshall | O(V³) |
| All-pairs, sparse with negatives | Johnson's | O(V·E + V² log V) |
| Single target, geometric graph | A* | ≪ Dijkstra with a good h |
| Nearest source for every cell | Multi-source BFS | O(V+E) |
| Dependency / build order | Topological sort | O(V+E) |
| Cycle in a directed graph | Kahn's size check, or 3-colour DFS | O(V+E) |
| Cycle in an undirected graph | DSU, or DFS with parent tracking | O(E·α(n)) |
| Connected components (static) | DFS/BFS or DSU | O(V+E) |
| Connectivity queries with incremental edges | DSU | O(α(n)) per query |
| Connect everything at min cost | Kruskal (sparse) / Prim (dense) | O(E log E) / O(V²) |
| Two-group partition, no conflicts | 2-colouring BFS | O(V+E) |
| Mutually reachable groups (directed) | Tarjan SCC | O(V+E) |
| Critical links / single points of failure | Bridges / articulation points | O(V+E) |
| Max flow / min cut | Dinic's | O(V²E), O(E√V) unit capacity |
| Bipartite matching | Hopcroft-Karp, or Dinic on the bipartite graph | O(E√V) |
| Path count mod p in a DAG | DP over topological order | O(V+E) |
| Longest path in a DAG | DP over topological order (negate weights) | O(V+E) |
| Longest path in a general graph | NP-hard — bitmask DP if V ≤ 20 | O(2ᵛ·V²) |

**Interview signal:** The first question on seeing any graph problem should be: directed or undirected, weighted or unweighted, can weights be negative, and is the graph sparse or dense. Those four answers select the algorithm mechanically from the table above.
