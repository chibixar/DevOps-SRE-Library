# Deep Dive: Tree Algorithms and LCA

Binary tree traversal, BST invariants, lowest common ancestor by four methods, and the balance guarantees that make tree complexity bounds real rather than aspirational.

```cpp
struct TreeNode {
    int val;
    TreeNode* left  = nullptr;
    TreeNode* right = nullptr;
    explicit TreeNode(int v) : val(v) {}
};
```

Reference tree used throughout:

```
                 1
               /   \
              2     3
             / \     \
            4   5     6
               / \
              7   8

  preorder   (root, L, R):  1 2 4 5 7 8 3 6
  inorder    (L, root, R):  4 2 7 5 8 1 3 6
  postorder  (L, R, root):  4 7 8 5 2 6 3 1
  level order            :  1 | 2 3 | 4 5 6 | 7 8
```

---

## 1. Traversals — Recursive

```cpp
void preorder(TreeNode* u, vector<int>& out) {
    if (!u) return;
    out.push_back(u->val);
    preorder(u->left,  out);
    preorder(u->right, out);
}

void inorder(TreeNode* u, vector<int>& out) {
    if (!u) return;
    inorder(u->left, out);
    out.push_back(u->val);
    inorder(u->right, out);
}

void postorder(TreeNode* u, vector<int>& out) {
    if (!u) return;
    postorder(u->left,  out);
    postorder(u->right, out);
    out.push_back(u->val);
}
```

| Traversal | Visit position | Primary use |
|---|---|---|
| Preorder | Before children | Serialization, copying a tree, prefix expression |
| Inorder | Between children | **Sorted order on a BST**, BST validation |
| Postorder | After children | Subtree aggregation, deletion, dependency resolution, postfix expression |
| Level order | By depth | Shortest path in unweighted trees, per-level problems, right-side view |

**Complexity:** O(n) time, O(h) stack for all three — O(log n) balanced, O(n) degenerate.

---

## 2. Traversals — Iterative

```cpp
vector<int> preorderIter(TreeNode* root) {
    vector<int> out;
    if (!root) return out;
    vector<TreeNode*> st{root};
    while (!st.empty()) {
        TreeNode* u = st.back(); st.pop_back();
        out.push_back(u->val);
        if (u->right) st.push_back(u->right);   // push RIGHT first: popped second
        if (u->left)  st.push_back(u->left);
    }
    return out;
}

vector<int> inorderIter(TreeNode* root) {
    vector<int> out;
    vector<TreeNode*> st;
    TreeNode* cur = root;
    while (cur || !st.empty()) {
        while (cur) { st.push_back(cur); cur = cur->left; }   // descend left spine
        cur = st.back(); st.pop_back();
        out.push_back(cur->val);
        cur = cur->right;
    }
    return out;
}

// Postorder via the reverse of a modified preorder (root, right, left).
vector<int> postorderIterTrick(TreeNode* root) {
    vector<int> out;
    if (!root) return out;
    vector<TreeNode*> st{root};
    while (!st.empty()) {
        TreeNode* u = st.back(); st.pop_back();
        out.push_back(u->val);
        if (u->left)  st.push_back(u->left);    // mirrored order
        if (u->right) st.push_back(u->right);
    }
    reverse(out.begin(), out.end());
    return out;
}

// Postorder, true single pass with a lastVisited pointer.
vector<int> postorderIterTrue(TreeNode* root) {
    vector<int> out;
    vector<TreeNode*> st;
    TreeNode* cur = root;
    TreeNode* lastVisited = nullptr;
    while (cur || !st.empty()) {
        while (cur) { st.push_back(cur); cur = cur->left; }
        TreeNode* peek = st.back();
        if (peek->right && lastVisited != peek->right) {
            cur = peek->right;                  // right subtree not yet done
        } else {
            out.push_back(peek->val);
            lastVisited = peek;
            st.pop_back();
        }
    }
    return out;
}

vector<vector<int>> levelOrder(TreeNode* root) {
    vector<vector<int>> levels;
    if (!root) return levels;
    queue<TreeNode*> q;
    q.push(root);
    while (!q.empty()) {
        int sz = q.size();                      // snapshot the current level
        levels.emplace_back();
        for (int i = 0; i < sz; ++i) {
            TreeNode* u = q.front(); q.pop();
            levels.back().push_back(u->val);
            if (u->left)  q.push(u->left);
            if (u->right) q.push(u->right);
        }
    }
    return levels;
}
```

> **Key insight:** The reversed-preorder postorder trick is three lines and almost always what you want. The `lastVisited` version matters only when you must *act* at the postorder moment (e.g. free the node) rather than just collect values.

**Gotcha:** Iterative preorder pushes right before left. Pushing left first yields `1 3 6 2 5 8 7 4` — a mirrored preorder that looks plausible and passes a symmetric test tree.

---

## 3. Morris Traversal — O(1) Space

Morris traversal threads the tree temporarily: each node's inorder predecessor gets a right pointer back to it, which is removed on the way back up.

```cpp
vector<int> morrisInorder(TreeNode* root) {
    vector<int> out;
    TreeNode* cur = root;
    while (cur) {
        if (!cur->left) {
            out.push_back(cur->val);            // no left subtree: visit, go right
            cur = cur->right;
        } else {
            TreeNode* pred = cur->left;         // rightmost node of the left subtree
            while (pred->right && pred->right != cur) pred = pred->right;
            if (!pred->right) {
                pred->right = cur;              // THREAD: create the return link
                cur = cur->left;
            } else {
                pred->right = nullptr;          // UNTHREAD: restore the tree
                out.push_back(cur->val);        // left subtree done -> visit cur
                cur = cur->right;
            }
        }
    }
    return out;
}

vector<int> morrisPreorder(TreeNode* root) {
    vector<int> out;
    TreeNode* cur = root;
    while (cur) {
        if (!cur->left) { out.push_back(cur->val); cur = cur->right; continue; }
        TreeNode* pred = cur->left;
        while (pred->right && pred->right != cur) pred = pred->right;
        if (!pred->right) {
            out.push_back(cur->val);            // visit BEFORE descending -> preorder
            pred->right = cur;
            cur = cur->left;
        } else {
            pred->right = nullptr;
            cur = cur->right;
        }
    }
    return out;
}
```

### Threading illustrated

```
  Tree:        1              Step: cur = 1, left exists.
              / \                   predecessor of 1 in the left subtree = 3
             2   5                  (rightmost of subtree rooted at 2)
            / \
           ?   3             Thread created:   3.right ---> 1
                             Now descend to 2, and the traversal can return
                             to 1 by simply following right pointers.

                             When we arrive back at 1 via the thread, we detect
                             pred->right == cur, remove the thread (restoring
                             3.right = nullptr), emit 1, and move right to 5.
```

| | Recursive | Iterative (stack) | Morris |
|---|---|---|---|
| Time | O(n) | O(n) | O(n) — each edge traversed ≤ 3 times |
| Space | O(h) stack | O(h) stack | **O(1)** |
| Mutates the tree | No | No | Temporarily (restored) |
| Thread-safe on a shared tree | Yes | Yes | **No** |
| Early exit safe | Yes | Yes | **No** — leaves dangling threads |

**Gotcha:** Aborting a Morris traversal partway (returning early on finding a target) leaves the tree corrupted with live threads. Either always run to completion or restore manually before returning.

**Interview signal:** Morris is the correct answer to "can you do inorder traversal in O(1) space?" — note that O(h) recursion is not O(1), which is exactly what the question is testing.

---

## 4. BST Operations

### Validation

```cpp
// Range-propagation method: each node must lie strictly within (lo, hi).
bool isValidBST(TreeNode* u, long long lo = LLONG_MIN, long long hi = LLONG_MAX) {
    if (!u) return true;
    if (u->val <= lo || u->val >= hi) return false;
    return isValidBST(u->left, lo, u->val) && isValidBST(u->right, u->val, hi);
}

// Inorder method: a BST's inorder traversal is strictly increasing.
bool isValidBSTInorder(TreeNode* root) {
    vector<TreeNode*> st;
    TreeNode* cur = root;
    TreeNode* prev = nullptr;
    while (cur || !st.empty()) {
        while (cur) { st.push_back(cur); cur = cur->left; }
        cur = st.back(); st.pop_back();
        if (prev && prev->val >= cur->val) return false;
        prev = cur;
        cur = cur->right;
    }
    return true;
}
```

**Gotcha:** Checking only `node->left->val < node->val < node->right->val` locally is the classic wrong answer. It accepts this invalid tree:

```
          5
         / \
        1   7         Locally fine at every node,
           / \        but 4 is in the RIGHT subtree of 5
          4   8       while 4 < 5. The range must propagate
                      down from ancestors, not just parents.
```

**Gotcha:** `INT_MIN` / `INT_MAX` as initial bounds fail on a single-node tree holding exactly `INT_MIN`. Use `long long` bounds or `optional<int>`.

### Insert

```cpp
TreeNode* bstInsert(TreeNode* root, int v) {
    if (!root) return new TreeNode(v);
    if (v < root->val)      root->left  = bstInsert(root->left,  v);
    else if (v > root->val) root->right = bstInsert(root->right, v);
    return root;                                   // duplicates ignored
}
```

### Delete — the three cases

```cpp
TreeNode* bstMin(TreeNode* u) { while (u->left) u = u->left; return u; }

TreeNode* bstDelete(TreeNode* root, int v) {
    if (!root) return nullptr;
    if (v < root->val)      { root->left  = bstDelete(root->left,  v); return root; }
    if (v > root->val)      { root->right = bstDelete(root->right, v); return root; }

    // found the node to delete
    if (!root->left)  { TreeNode* r = root->right; delete root; return r; }  // 0 or 1 child
    if (!root->right) { TreeNode* l = root->left;  delete root; return l; }

    // two children: replace with the INORDER SUCCESSOR (min of the right subtree)
    TreeNode* succ = bstMin(root->right);
    root->val = succ->val;
    root->right = bstDelete(root->right, succ->val);   // delete succ (has no left child)
    return root;
}
```

| Case | Action | Why |
|---|---|---|
| Leaf (0 children) | Delete, return `nullptr` | Nothing to re-link |
| 1 child | Splice the child into the parent's slot | Subtree ordering is already correct |
| **2 children** | Copy the inorder successor's value here, then delete the successor from the right subtree | The successor is the smallest value still greater than everything in the left subtree — the unique value that preserves the BST invariant |

> **Key insight:** The inorder successor is guaranteed to have **no left child** (it is the leftmost node of the right subtree), so the recursive deletion of it always lands in the 0-or-1-child case. The recursion is therefore at most two levels deep in the deletion logic — it cannot cascade.

Using the inorder *predecessor* (max of the left subtree) is equally valid and symmetric; alternating between them across deletions reduces the tree's drift toward left-heaviness.

**Complexity:** O(h) for all three operations — O(log n) if balanced, O(n) if degenerate.

**Gotcha:** Inserting already-sorted data into an unbalanced BST produces a linked list with O(n) operations. This is precisely why AVL and red-black trees exist, and why `std::map` is a red-black tree rather than a plain BST.

---

## 5. Lowest Common Ancestor — Four Methods

### Method 0 — BST special case, O(h) with no preprocessing

```cpp
TreeNode* lcaBST(TreeNode* root, int p, int q) {
    while (root) {
        if (p < root->val && q < root->val)      root = root->left;
        else if (p > root->val && q > root->val) root = root->right;
        else return root;                        // split point = LCA
    }
    return nullptr;
}
```

### Method 1 — Naive path comparison, O(n) per query

Find the root-to-node path for both nodes, then walk forward comparing.

```cpp
bool findPath(TreeNode* u, int target, vector<TreeNode*>& path) {
    if (!u) return false;
    path.push_back(u);
    if (u->val == target) return true;
    if (findPath(u->left, target, path) || findPath(u->right, target, path)) return true;
    path.pop_back();                             // backtrack
    return false;
}

TreeNode* lcaNaive(TreeNode* root, int p, int q) {
    vector<TreeNode*> pathP, pathQ;
    if (!findPath(root, p, pathP) || !findPath(root, q, pathQ)) return nullptr;
    TreeNode* ans = nullptr;
    for (size_t i = 0; i < pathP.size() && i < pathQ.size(); ++i) {
        if (pathP[i] != pathQ[i]) break;
        ans = pathP[i];                          // last common prefix element
    }
    return ans;
}
```

### Method 1b — Single-pass recursive LCA (the standard interview answer)

```cpp
// Assumes both p and q exist in the tree.
TreeNode* lcaRecursive(TreeNode* root, TreeNode* p, TreeNode* q) {
    if (!root || root == p || root == q) return root;
    TreeNode* L = lcaRecursive(root->left,  p, q);
    TreeNode* R = lcaRecursive(root->right, p, q);
    if (L && R) return root;                     // p and q split here -> this is the LCA
    return L ? L : R;                            // both on one side (or neither)
}
```

**Gotcha:** This returns a non-null node even if only one of `p`/`q` exists in the tree. When existence is not guaranteed, add explicit found-flags and verify both before trusting the result.

### Method 2 — Parent pointers with depth equalization, O(h) per query

```cpp
struct ParentLCA {
    unordered_map<TreeNode*, TreeNode*> parent;
    unordered_map<TreeNode*, int> depth;

    void build(TreeNode* u, TreeNode* par, int d) {
        if (!u) return;
        parent[u] = par;
        depth[u]  = d;
        build(u->left,  u, d + 1);
        build(u->right, u, d + 1);
    }

    TreeNode* query(TreeNode* a, TreeNode* b) {
        while (depth[a] > depth[b]) a = parent[a];   // lift the deeper one
        while (depth[b] > depth[a]) b = parent[b];
        while (a != b) { a = parent[a]; b = parent[b]; }   // rise in lockstep
        return a;
    }
};
```

```
  Equalize, then rise together:

        depth 0          1
        depth 1        2   3
        depth 2      4  5    6
        depth 3        7 8

   LCA(7, 6):  depth[7]=3, depth[6]=2
     step 1 (equalize): 7 -> 5        now both at depth 2
     step 2 (lockstep): 5 -> 2, 6 -> 3   both at depth 1, still different
     step 3 (lockstep): 2 -> 1, 3 -> 1   equal -> LCA = 1
```

### Method 3 — Binary lifting, O(n log n) preprocessing / O(log n) query

The production answer when there are many queries. Works on general rooted trees, not just binary trees.

```cpp
struct BinaryLiftingLCA {
    int n, LOG;
    vector<vector<int>> up;        // up[k][v] = the 2^k-th ancestor of v (-1 if none)
    vector<int> depth;
    const vector<vector<int>>& adj;

    explicit BinaryLiftingLCA(const vector<vector<int>>& g, int root = 0)
        : n(g.size()), LOG(1), depth(g.size(), 0), adj(g) {
        while ((1 << LOG) < n) ++LOG;
        ++LOG;
        up.assign(LOG, vector<int>(n, -1));
        dfs(root, -1);
        for (int k = 1; k < LOG; ++k)                // sparse-table style doubling
            for (int v = 0; v < n; ++v) {
                int mid = up[k - 1][v];
                up[k][v] = (mid == -1) ? -1 : up[k - 1][mid];
            }
    }

    void dfs(int u, int par) {                        // iterative to avoid stack overflow
        vector<pair<int,int>> st{{u, par}};
        while (!st.empty()) {
            auto [v, p] = st.back(); st.pop_back();
            up[0][v] = p;
            for (int w : adj[v])
                if (w != p) { depth[w] = depth[v] + 1; st.push_back({w, v}); }
        }
    }

    int kthAncestor(int v, int k) const {
        for (int b = 0; b < LOG && v != -1; ++b)
            if (k >> b & 1) v = up[b][v];
        return v;
    }

    int lca(int a, int b) const {
        if (depth[a] < depth[b]) swap(a, b);
        a = kthAncestor(a, depth[a] - depth[b]);      // equalize depths
        if (a == b) return a;                          // b was an ancestor of a
        for (int k = LOG - 1; k >= 0; --k)             // rise as far as still DIFFERENT
            if (up[k][a] != up[k][b]) { a = up[k][a]; b = up[k][b]; }
        return up[0][a];                               // parent of the split point
    }

    int dist(int a, int b) const {
        return depth[a] + depth[b] - 2 * depth[lca(a, b)];
    }
};
```

> **Key insight:** The descending loop `for (k = LOG-1; k >= 0; --k)` with the condition `up[k][a] != up[k][b]` is the crux. It jumps as high as possible *while still not having merged*, which leaves `a` and `b` as the two distinct children of the LCA. Then `up[0][a]` is the answer. Using `==` instead of `!=` overshoots past the LCA.

```
  Depth equalization is a binary decomposition:

    need to lift 13 levels   ->  13 = 1101b  ->  jump 8, then 4, then 1
       v --8--> x --4--> y --1--> ancestor

    Each jump is one O(1) table lookup -> O(log n) total.
```

### Method 4 — Euler tour + sparse table RMQ, O(n log n) / O(1) query

The LCA of `u` and `v` is the minimum-depth node in the Euler tour between any occurrence of `u` and any occurrence of `v`. That makes LCA a range-minimum query.

```cpp
struct EulerLCA {
    vector<int> euler, depthOfEuler, firstOccur;
    vector<vector<int>> sparse;                   // stores Euler-array INDICES
    vector<int> logTable;

    void dfs(int u, int par, int d, const vector<vector<int>>& adj) {
        firstOccur[u] = euler.size();
        euler.push_back(u);
        depthOfEuler.push_back(d);
        for (int v : adj[u])
            if (v != par) {
                dfs(v, u, d + 1, adj);
                euler.push_back(u);               // re-enter u on the way back up
                depthOfEuler.push_back(d);
            }
    }

    explicit EulerLCA(const vector<vector<int>>& adj, int root = 0)
        : firstOccur(adj.size()) {
        dfs(root, -1, 0, adj);
        int m = euler.size();
        logTable.assign(m + 1, 0);
        for (int i = 2; i <= m; ++i) logTable[i] = logTable[i / 2] + 1;
        int K = logTable[m] + 1;
        sparse.assign(K, vector<int>(m));
        for (int i = 0; i < m; ++i) sparse[0][i] = i;
        for (int k = 1; k < K; ++k)
            for (int i = 0; i + (1 << k) <= m; ++i) {
                int l = sparse[k - 1][i], r = sparse[k - 1][i + (1 << (k - 1))];
                sparse[k][i] = (depthOfEuler[l] <= depthOfEuler[r]) ? l : r;
            }
    }

    int lca(int u, int v) const {
        int l = firstOccur[u], r = firstOccur[v];
        if (l > r) swap(l, r);
        int k = logTable[r - l + 1];
        int a = sparse[k][l], b = sparse[k][r - (1 << k) + 1];   // overlapping halves
        return euler[(depthOfEuler[a] <= depthOfEuler[b]) ? a : b];
    }
};
```

The overlapping-window trick is legal because min is **idempotent** — covering an element twice does not change the minimum.

```
  Euler tour of the reference tree (rooted at 1):

     1 2 4 2 5 7 5 8 5 2 1 3 6 3 1
  d: 0 1 2 1 2 3 2 3 2 1 0 1 2 1 0

  LCA(7, 6): firstOccur[7]=5, firstOccur[6]=12
             min depth in euler[5..12] -> depth 0 at index 10 -> node 1
```

### LCA method comparison

| Method | Preprocess | Query | Space | Use when |
|---|---|---|---|---|
| BST property | O(1) | O(h) | O(1) | The tree is a BST |
| Naive path compare | O(1) | O(n) | O(h) | One-off query, clarity over speed |
| Single-pass recursive | O(1) | O(n) | O(h) | The standard interview answer for one query |
| Parent pointers + depth | O(n) | O(h) | O(n) | Few queries, h is small, simple to reason about |
| **Binary lifting** | O(n log n) | O(log n) | O(n log n) | **Many queries** — also gives k-th ancestor and distance for free |
| Euler tour + sparse table | O(n log n) | **O(1)** | O(n log n) | Query-dominated workloads |
| Tarjan's offline LCA | O(n α(n)) | — | O(n) | All queries known in advance, DSU-based |
| Heavy-light decomposition | O(n) | O(log n) | O(n) | Already building HLD for path queries |

**Interview signal:** Asking "how many LCA queries will there be?" before choosing. A single query does not justify O(n log n) preprocessing; 10⁵ queries absolutely do.

---

## 6. Tree Diameter

### Two-BFS method (unweighted, or non-negative weights)

```cpp
// Returns {farthest vertex, its distance} from src.
pair<int,int> bfsFarthest(const vector<vector<int>>& adj, int src) {
    vector<int> dist(adj.size(), -1);
    queue<int> q;
    dist[src] = 0; q.push(src);
    int best = src;
    while (!q.empty()) {
        int u = q.front(); q.pop();
        if (dist[u] > dist[best]) best = u;
        for (int v : adj[u]) if (dist[v] == -1) { dist[v] = dist[u] + 1; q.push(v); }
    }
    return {best, dist[best]};
}

int diameterTwoBfs(const vector<vector<int>>& adj) {
    if (adj.empty()) return 0;
    auto [a, _]    = bfsFarthest(adj, 0);     // a is guaranteed to be an endpoint
    auto [b, dist] = bfsFarthest(adj, a);
    return dist;
}
```

**Why it works:** the vertex farthest from *any* starting vertex is provably an endpoint of some diameter. Proof sketch: suppose the farthest vertex `a` from `s` is not a diameter endpoint; the path from `s` to `a` must intersect the diameter path, and a cut-and-paste exchange produces a path longer than the diameter — contradiction.

**Gotcha:** The two-BFS method is valid on **trees only** and only with non-negative weights. It fails on general graphs (the "farthest vertex" argument relies on path uniqueness) and on trees with negative edge weights.

### Single-DFS method (works on general weighted trees)

```cpp
struct Diameter {
    const vector<vector<pair<int,int>>>& adj;     // {neighbour, weight}
    long long best = 0;
    explicit Diameter(const vector<vector<pair<int,int>>>& g) : adj(g) {}

    long long dfs(int u, int par) {               // returns the max downward distance
        long long top1 = 0, top2 = 0;
        for (auto [v, w] : adj[u]) {
            if (v == par) continue;
            long long d = dfs(v, u) + w;
            if (d > top1) { top2 = top1; top1 = d; }
            else if (d > top2) { top2 = d; }
        }
        best = max(best, top1 + top2);            // the path BENDS at u
        return top1;
    }
    long long solve() { best = 0; if (!adj.empty()) dfs(0, -1); return best; }
};
```

> **Key insight:** Every path in a tree has a unique highest node. The single-DFS method enumerates all paths by considering, at each node, the two deepest downward branches — which is exactly the best path bending at that node. Taking the maximum over all nodes covers every path exactly once.

| | Two-BFS | Single-DFS |
|---|---|---|
| Passes | 2 | 1 |
| Weighted edges | Only non-negative (needs BFS→Dijkstra for weights) | Yes, natively |
| Returns endpoints | Yes, directly | Needs extra bookkeeping |
| General graphs | No | No (tree-only either way) |
| Complexity | O(n) | O(n) |

---

## 7. Serialize and Deserialize

```cpp
class Codec {
public:
    // Preorder with explicit null markers. Format: "1,2,#,#,3,#,#,"
    string serialize(TreeNode* root) {
        string out;
        serializeRec(root, out);
        return out;
    }

    TreeNode* deserialize(const string& data) {
        size_t pos = 0;
        return deserializeRec(data, pos);
    }

private:
    void serializeRec(TreeNode* u, string& out) {
        if (!u) { out += "#,"; return; }
        out += to_string(u->val);
        out += ',';
        serializeRec(u->left,  out);
        serializeRec(u->right, out);
    }

    string nextToken(const string& s, size_t& pos) {
        size_t comma = s.find(',', pos);
        string tok = s.substr(pos, comma - pos);
        pos = comma + 1;
        return tok;
    }

    TreeNode* deserializeRec(const string& s, size_t& pos) {
        string tok = nextToken(s, pos);
        if (tok == "#") return nullptr;
        TreeNode* u = new TreeNode(stoi(tok));
        u->left  = deserializeRec(s, pos);
        u->right = deserializeRec(s, pos);
        return u;
    }
};
```

| Encoding | Reconstructable alone? | Note |
|---|---|---|
| Preorder **with** null markers | Yes | The standard choice — nulls make the structure explicit |
| Postorder with null markers | Yes | Consume tokens in reverse |
| Level order with null markers | Yes | Natural for a BFS-shaped wire format |
| Inorder with null markers | **No** | Ambiguous — many distinct trees share an inorder sequence |
| Preorder + inorder (no nulls) | Yes, if values are distinct | Classic "construct from two traversals" problem |
| Preorder alone, **BST** | Yes | BST ordering substitutes for null markers |

**Gotcha:** Inorder with nulls is genuinely ambiguous. `#,1,#,2,#` can be a root `1` with right child `2`, or a root `2` with left child `1`. Preorder works because the root is always the first token, anchoring the recursion.

---

## 8. Subtree Aggregation (Post-Order)

Any "per-subtree" quantity is one post-order pass: compute children, combine, return.

```cpp
// Count nodes, sum values, and compute height in a single traversal.
struct SubtreeInfo { int count = 0; long long sum = 0; int height = -1; };

SubtreeInfo aggregate(TreeNode* u) {
    if (!u) return {};
    SubtreeInfo L = aggregate(u->left);
    SubtreeInfo R = aggregate(u->right);
    return { L.count + R.count + 1,
             L.sum + R.sum + u->val,
             max(L.height, R.height) + 1 };
}

// Count subtrees whose sum equals a target.
int countSubtreesWithSum(TreeNode* root, long long target) {
    int found = 0;
    function<long long(TreeNode*)> go = [&](TreeNode* u) -> long long {
        if (!u) return 0;
        long long s = go(u->left) + go(u->right) + u->val;
        if (s == target) ++found;
        return s;
    };
    go(root);
    return found;
}

// Balanced check in O(n): return -1 to short-circuit once imbalance is found.
int heightOrFail(TreeNode* u) {
    if (!u) return 0;
    int L = heightOrFail(u->left);
    if (L == -1) return -1;
    int R = heightOrFail(u->right);
    if (R == -1) return -1;
    if (abs(L - R) > 1) return -1;
    return max(L, R) + 1;
}
bool isBalanced(TreeNode* root) { return heightOrFail(root) != -1; }

// Maximum path sum (path may bend at any node, need not touch the root).
int maxPathSum(TreeNode* root) {
    int best = INT_MIN;
    function<int(TreeNode*)> go = [&](TreeNode* u) -> int {
        if (!u) return 0;
        int L = max(0, go(u->left));          // clamp at 0: a negative branch is skipped
        int R = max(0, go(u->right));
        best = max(best, u->val + L + R);     // path bending at u
        return u->val + max(L, R);            // only ONE branch can continue upward
    };
    go(root);
    return best;
}
```

> **Key insight:** The recurring tree-DP shape is "return one value upward, record another globally". In `maxPathSum`, the returned value is a *straight* downward path (one branch only), while the globally recorded value is a *bent* path (both branches). Conflating them is the most common bug in this family.

**Gotcha:** The naive `isBalanced` that calls a separate `height()` at every node is O(n²) on a skewed tree. The `-1` sentinel version computes height and balance in one pass at O(n).

**Interview signal:** Recognizing the "return one thing, record another" pattern on the spot — it covers max path sum, tree diameter, house robber III, and longest univalue path with a single mental template.

---

## 9. Balanced Tree Guarantees

| | AVL | Red-Black |
|---|---|---|
| Invariant | For every node, `\|height(L) − height(R)\| ≤ 1` | (1) nodes are red or black; (2) the root and all leaves (NIL) are black; (3) a red node's children are black; (4) every root→leaf path has the same number of black nodes |
| Height bound | `≤ 1.44 log₂(n+2)` | `≤ 2 log₂(n+1)` |
| Lookup | Faster (strictly shorter trees) | Slightly slower |
| Insert rotations | ≤ 2 | ≤ 2 |
| Delete rotations | **O(log n)** | **≤ 3** |
| Rebalance frequency | Higher | Lower |
| Best for | Read-heavy workloads | Write-heavy / mixed workloads |
| Real implementations | In-memory indices, some DB indices | `std::map`/`std::set`, Java `TreeMap`, Linux CFS scheduler, ext3 HTree |

> **Key insight:** Red-black trees are the default in standard libraries because the **delete** cost differs. AVL deletions can cascade O(log n) rotations up the tree; red-black deletions need at most three. A looser height bound is a good trade for bounded rebalancing work.

### Why red-black height is bounded by 2 log₂(n+1)

```
  Let bh(v) = black height (black nodes on any path from v down to a NIL).

  1. No two reds in a row  ->  at most half the nodes on any path are red
                           ->  height(v) <= 2 * bh(v)
  2. A subtree with black height bh contains >= 2^bh - 1 internal nodes
                           ->  n >= 2^bh(root) - 1
                           ->  bh(root) <= log2(n + 1)
  3. Combining:  height <= 2 * log2(n + 1)
```

### Other balanced structures worth naming

| Structure | Balance mechanism | Niche |
|---|---|---|
| B-tree / B+tree | High fan-out, all leaves at the same depth | Disk and SSD indices — minimizes I/O, not comparisons |
| Treap | Randomized heap priorities | Simple to implement, expected O(log n) |
| Splay tree | Move-accessed-node-to-root | Amortized O(log n), excellent locality, bad worst case per operation |
| Skip list | Probabilistic levels | Lock-free concurrency is far simpler than tree rebalancing |
| Scapegoat tree | Rebuild an entire subtree when too unbalanced | No per-node balance metadata |

**Gotcha:** `std::map` guarantees O(log n) but with a node allocation and a pointer chase per level. For a static dataset, a sorted `vector` plus `lower_bound` is typically 3–10× faster from cache locality alone, while matching the asymptotics. Reach for `std::map` when you need ordered iteration *and* mutation, not merely ordered lookup.

**Interview signal:** Answering "why is `std::map` a red-black tree and not an AVL tree?" with the delete-rotation bound. It shows you have read about the implementation, not just the interface.
