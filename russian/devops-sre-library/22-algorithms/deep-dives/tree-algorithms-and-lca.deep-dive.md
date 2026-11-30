# Deep Dive: алгоритмы на деревьях и LCA

Обход бинарного дерева, инварианты BST, наименьший общий предок четырьмя методами и гарантии балансировки, которые делают оценки сложности на деревьях реальными, а не желаемыми.

```cpp
struct TreeNode {
    int val;
    TreeNode* left  = nullptr;
    TreeNode* right = nullptr;
    explicit TreeNode(int v) : val(v) {}
};
```

Эталонное дерево, используемое во всём документе:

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

## 1. Обходы — рекурсивные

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

| Обход | Момент посещения | Основное применение |
|---|---|---|
| Preorder | До потомков | Сериализация, копирование дерева, префиксное выражение |
| Inorder | Между потомками | **Отсортированный порядок на BST**, валидация BST |
| Postorder | После потомков | Агрегация по поддеревьям, удаление, разрешение зависимостей, постфиксное выражение |
| Level order | По глубине | Кратчайший путь в невзвешенных деревьях, задачи по уровням, вид справа |

**Сложность:** O(n) по времени, O(h) стека для всех трёх — O(log n) в сбалансированном, O(n) в вырожденном.

---

## 2. Обходы — итеративные

```cpp
vector<int> preorderIter(TreeNode* root) {
    vector<int> out;
    if (!root) return out;
    vector<TreeNode*> st{root};
    while (!st.empty()) {
        TreeNode* u = st.back(); st.pop_back();
        out.push_back(u->val);
        if (u->right) st.push_back(u->right);   // ПРАВЫЙ кладём первым: извлечётся вторым
        if (u->left)  st.push_back(u->left);
    }
    return out;
}

vector<int> inorderIter(TreeNode* root) {
    vector<int> out;
    vector<TreeNode*> st;
    TreeNode* cur = root;
    while (cur || !st.empty()) {
        while (cur) { st.push_back(cur); cur = cur->left; }   // спуск по левой ветви
        cur = st.back(); st.pop_back();
        out.push_back(cur->val);
        cur = cur->right;
    }
    return out;
}

// Postorder как разворот изменённого preorder (root, right, left).
vector<int> postorderIterTrick(TreeNode* root) {
    vector<int> out;
    if (!root) return out;
    vector<TreeNode*> st{root};
    while (!st.empty()) {
        TreeNode* u = st.back(); st.pop_back();
        out.push_back(u->val);
        if (u->left)  st.push_back(u->left);    // зеркальный порядок
        if (u->right) st.push_back(u->right);
    }
    reverse(out.begin(), out.end());
    return out;
}

// Postorder, настоящий однопроходный с указателем lastVisited.
vector<int> postorderIterTrue(TreeNode* root) {
    vector<int> out;
    vector<TreeNode*> st;
    TreeNode* cur = root;
    TreeNode* lastVisited = nullptr;
    while (cur || !st.empty()) {
        while (cur) { st.push_back(cur); cur = cur->left; }
        TreeNode* peek = st.back();
        if (peek->right && lastVisited != peek->right) {
            cur = peek->right;                  // правое поддерево ещё не обработано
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
        int sz = q.size();                      // фиксируем размер текущего уровня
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

> **Ключевая мысль:** трюк с postorder через развёрнутый preorder занимает три строки и почти всегда является тем, что вам нужно. Версия с `lastVisited` важна только тогда, когда нужно *действовать* в момент postorder (например, освободить узел), а не просто собрать значения.

**Подводный камень:** итеративный preorder кладёт в стек правого потомка раньше левого. Если положить левого первым, получится `1 3 6 2 5 8 7 4` — зеркальный preorder, который выглядит правдоподобно и проходит тест на симметричном дереве.

---

## 3. Обход Морриса — O(1) памяти

Обход Морриса временно прошивает дерево: inorder-предшественник каждого узла получает правый указатель на этот узел, который удаляется на обратном пути.

```cpp
vector<int> morrisInorder(TreeNode* root) {
    vector<int> out;
    TreeNode* cur = root;
    while (cur) {
        if (!cur->left) {
            out.push_back(cur->val);            // левого поддерева нет: посещаем, идём вправо
            cur = cur->right;
        } else {
            TreeNode* pred = cur->left;         // самый правый узел левого поддерева
            while (pred->right && pred->right != cur) pred = pred->right;
            if (!pred->right) {
                pred->right = cur;              // ПРОШИВКА: создаём обратную ссылку
                cur = cur->left;
            } else {
                pred->right = nullptr;          // СНЯТИЕ ПРОШИВКИ: восстанавливаем дерево
                out.push_back(cur->val);        // левое поддерево готово -> посещаем cur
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
            out.push_back(cur->val);            // посещаем ДО спуска -> preorder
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

### Прошивка на примере

```
  Дерево:      1              Шаг: cur = 1, левый потомок есть.
              / \                   предшественник 1 в левом поддереве = 3
             2   5                  (самый правый в поддереве с корнем 2)
            / \
           ?   3             Прошивка создана:  3.right ---> 1
                             Теперь спускаемся в 2, и обход сможет вернуться
                             в 1, просто следуя по правым указателям.

                             Вернувшись в 1 по прошивке, мы обнаруживаем
                             pred->right == cur, снимаем прошивку (восстанавливая
                             3.right = nullptr), выдаём 1 и идём вправо в 5.
```

| | Рекурсивный | Итеративный (стек) | Моррис |
|---|---|---|---|
| Время | O(n) | O(n) | O(n) — каждое ребро проходится ≤ 3 раз |
| Память | O(h) стека | O(h) стека | **O(1)** |
| Изменяет дерево | Нет | Нет | Временно (восстанавливается) |
| Потокобезопасен на общем дереве | Да | Да | **Нет** |
| Безопасен ранний выход | Да | Да | **Нет** — остаются висячие прошивки |

**Подводный камень:** прерывание обхода Морриса на полпути (ранний возврат после нахождения цели) оставляет дерево повреждённым, с активными прошивками. Либо всегда доводите обход до конца, либо восстанавливайте дерево вручную перед возвратом.

**Сигнал на интервью:** Моррис — правильный ответ на вопрос «можно ли сделать inorder-обход с O(1) памяти?» — заметьте, что O(h) на рекурсию это не O(1), и именно это проверяет вопрос.

---

## 4. Операции с BST

### Валидация

```cpp
// Метод распространения диапазона: каждый узел должен лежать строго внутри (lo, hi).
bool isValidBST(TreeNode* u, long long lo = LLONG_MIN, long long hi = LLONG_MAX) {
    if (!u) return true;
    if (u->val <= lo || u->val >= hi) return false;
    return isValidBST(u->left, lo, u->val) && isValidBST(u->right, u->val, hi);
}

// Inorder-метод: inorder-обход BST строго возрастает.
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

**Подводный камень:** проверять только локально `node->left->val < node->val < node->right->val` — классический неверный ответ. Он принимает такое невалидное дерево:

```
          5
         / \
        1   7         Локально всё в порядке в каждом узле,
           / \        но 4 находится в ПРАВОМ поддереве 5,
          4   8       хотя 4 < 5. Диапазон должен передаваться
                      вниз от всех предков, а не только от родителей.
```

**Подводный камень:** `INT_MIN` / `INT_MAX` в качестве начальных границ ломаются на дереве из одного узла со значением ровно `INT_MIN`. Используйте границы `long long` или `optional<int>`.

### Вставка

```cpp
TreeNode* bstInsert(TreeNode* root, int v) {
    if (!root) return new TreeNode(v);
    if (v < root->val)      root->left  = bstInsert(root->left,  v);
    else if (v > root->val) root->right = bstInsert(root->right, v);
    return root;                                   // дубликаты игнорируются
}
```

### Удаление — три случая

```cpp
TreeNode* bstMin(TreeNode* u) { while (u->left) u = u->left; return u; }

TreeNode* bstDelete(TreeNode* root, int v) {
    if (!root) return nullptr;
    if (v < root->val)      { root->left  = bstDelete(root->left,  v); return root; }
    if (v > root->val)      { root->right = bstDelete(root->right, v); return root; }

    // нашли удаляемый узел
    if (!root->left)  { TreeNode* r = root->right; delete root; return r; }  // 0 или 1 потомок
    if (!root->right) { TreeNode* l = root->left;  delete root; return l; }

    // два потомка: заменяем на INORDER-ПРЕЕМНИКА (минимум правого поддерева)
    TreeNode* succ = bstMin(root->right);
    root->val = succ->val;
    root->right = bstDelete(root->right, succ->val);   // удаляем succ (левого потомка нет)
    return root;
}
```

| Случай | Действие | Почему |
|---|---|---|
| Лист (0 потомков) | Удалить, вернуть `nullptr` | Нечего перевязывать |
| 1 потомок | Вставить потомка на место узла у родителя | Порядок в поддереве уже корректен |
| **2 потомка** | Скопировать сюда значение inorder-преемника, затем удалить преемника из правого поддерева | Преемник — наименьшее значение, всё ещё большее всех в левом поддереве, — единственное значение, сохраняющее инвариант BST |

> **Ключевая мысль:** у inorder-преемника гарантированно **нет левого потомка** (это самый левый узел правого поддерева), поэтому его рекурсивное удаление всегда попадает в случай с 0 или 1 потомком. Следовательно, рекурсия в логике удаления имеет глубину не более двух уровней — каскада быть не может.

Использование inorder-*предшественника* (максимума левого поддерева) столь же корректно и симметрично; чередование между ними при удалениях уменьшает дрейф дерева в сторону перевеса влево.

**Сложность:** O(h) для всех трёх операций — O(log n), если дерево сбалансировано, O(n), если вырождено.

**Подводный камень:** вставка уже отсортированных данных в несбалансированное BST даёт связный список с операциями за O(n). Именно поэтому существуют AVL и красно-чёрные деревья и поэтому `std::map` — это красно-чёрное дерево, а не простое BST.

---

## 5. Наименьший общий предок (LCA) — четыре метода

### Метод 0 — частный случай BST, O(h) без предобработки

```cpp
TreeNode* lcaBST(TreeNode* root, int p, int q) {
    while (root) {
        if (p < root->val && q < root->val)      root = root->left;
        else if (p > root->val && q > root->val) root = root->right;
        else return root;                        // точка расхождения = LCA
    }
    return nullptr;
}
```

### Метод 1 — наивное сравнение путей, O(n) на запрос

Найти путь от корня до каждого из двух узлов, затем идти вперёд, сравнивая.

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
        ans = pathP[i];                          // последний элемент общего префикса
    }
    return ans;
}
```

### Метод 1b — однопроходный рекурсивный LCA (стандартный ответ на интервью)

```cpp
// Предполагается, что и p, и q есть в дереве.
TreeNode* lcaRecursive(TreeNode* root, TreeNode* p, TreeNode* q) {
    if (!root || root == p || root == q) return root;
    TreeNode* L = lcaRecursive(root->left,  p, q);
    TreeNode* R = lcaRecursive(root->right, p, q);
    if (L && R) return root;                     // p и q расходятся здесь -> это LCA
    return L ? L : R;                            // оба с одной стороны (или ни одного)
}
```

**Подводный камень:** функция возвращает ненулевой узел, даже если в дереве есть только один из `p`/`q`. Когда их наличие не гарантировано, добавьте явные флаги «найден» и проверьте оба, прежде чем доверять результату.

### Метод 2 — указатели на родителя с выравниванием глубины, O(h) на запрос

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
        while (depth[a] > depth[b]) a = parent[a];   // поднимаем более глубокий
        while (depth[b] > depth[a]) b = parent[b];
        while (a != b) { a = parent[a]; b = parent[b]; }   // поднимаемся синхронно
        return a;
    }
};
```

```
  Выравниваем, затем поднимаемся вместе:

        depth 0          1
        depth 1        2   3
        depth 2      4  5    6
        depth 3        7 8

   LCA(7, 6):  depth[7]=3, depth[6]=2
     шаг 1 (выравнивание): 7 -> 5      теперь оба на глубине 2
     шаг 2 (синхронно): 5 -> 2, 6 -> 3   оба на глубине 1, всё ещё разные
     шаг 3 (синхронно): 2 -> 1, 3 -> 1   равны -> LCA = 1
```

### Метод 3 — binary lifting, предобработка O(n log n) / запрос O(log n)

Production-ответ, когда запросов много. Работает на произвольных корневых деревьях, а не только на бинарных.

```cpp
struct BinaryLiftingLCA {
    int n, LOG;
    vector<vector<int>> up;        // up[k][v] = 2^k-й предок v (-1, если нет)
    vector<int> depth;
    const vector<vector<int>>& adj;

    explicit BinaryLiftingLCA(const vector<vector<int>>& g, int root = 0)
        : n(g.size()), LOG(1), depth(g.size(), 0), adj(g) {
        while ((1 << LOG) < n) ++LOG;
        ++LOG;
        up.assign(LOG, vector<int>(n, -1));
        dfs(root, -1);
        for (int k = 1; k < LOG; ++k)                // удвоение в стиле sparse table
            for (int v = 0; v < n; ++v) {
                int mid = up[k - 1][v];
                up[k][v] = (mid == -1) ? -1 : up[k - 1][mid];
            }
    }

    void dfs(int u, int par) {                        // итеративно, чтобы не переполнить стек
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
        a = kthAncestor(a, depth[a] - depth[b]);      // выравниваем глубины
        if (a == b) return a;                          // b был предком a
        for (int k = LOG - 1; k >= 0; --k)             // поднимаемся, пока предки РАЗНЫЕ
            if (up[k][a] != up[k][b]) { a = up[k][a]; b = up[k][b]; }
        return up[0][a];                               // родитель точки расхождения
    }

    int dist(int a, int b) const {
        return depth[a] + depth[b] - 2 * depth[lca(a, b)];
    }
};
```

> **Ключевая мысль:** суть — в нисходящем цикле `for (k = LOG-1; k >= 0; --k)` с условием `up[k][a] != up[k][b]`. Он прыгает как можно выше, *но так, чтобы узлы ещё не слились*, оставляя `a` и `b` двумя различными потомками LCA. Тогда `up[0][a]` — это ответ. Если использовать `==` вместо `!=`, вы проскочите выше LCA.

```
  Выравнивание глубины — это двоичное разложение:

    нужно подняться на 13 уровней  ->  13 = 1101b  ->  прыжок на 8, потом 4, потом 1
       v --8--> x --4--> y --1--> ancestor

    Каждый прыжок — одно обращение к таблице за O(1) -> всего O(log n).
```

### Метод 4 — эйлеров обход + RMQ на sparse table, O(n log n) / запрос O(1)

LCA узлов `u` и `v` — это узел минимальной глубины в эйлеровом обходе между любым вхождением `u` и любым вхождением `v`. Это сводит LCA к запросу минимума на отрезке.

```cpp
struct EulerLCA {
    vector<int> euler, depthOfEuler, firstOccur;
    vector<vector<int>> sparse;                   // хранит ИНДЕКСЫ в массиве Эйлера
    vector<int> logTable;

    void dfs(int u, int par, int d, const vector<vector<int>>& adj) {
        firstOccur[u] = euler.size();
        euler.push_back(u);
        depthOfEuler.push_back(d);
        for (int v : adj[u])
            if (v != par) {
                dfs(v, u, d + 1, adj);
                euler.push_back(u);               // повторно записываем u на обратном пути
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
        int a = sparse[k][l], b = sparse[k][r - (1 << k) + 1];   // перекрывающиеся половины
        return euler[(depthOfEuler[a] <= depthOfEuler[b]) ? a : b];
    }
};
```

Трюк с перекрывающимися окнами допустим, потому что min **идемпотентен** — если покрыть элемент дважды, минимум не изменится.

```
  Эйлеров обход эталонного дерева (корень 1):

     1 2 4 2 5 7 5 8 5 2 1 3 6 3 1
  d: 0 1 2 1 2 3 2 3 2 1 0 1 2 1 0

  LCA(7, 6): firstOccur[7]=5, firstOccur[6]=12
             мин. глубина в euler[5..12] -> глубина 0 на индексе 10 -> узел 1
```

### Сравнение методов LCA

| Метод | Предобработка | Запрос | Память | Когда использовать |
|---|---|---|---|---|
| Свойство BST | O(1) | O(h) | O(1) | Дерево является BST |
| Наивное сравнение путей | O(1) | O(n) | O(h) | Разовый запрос, ясность важнее скорости |
| Однопроходный рекурсивный | O(1) | O(n) | O(h) | Стандартный ответ на интервью для одного запроса |
| Указатели на родителя + глубина | O(n) | O(h) | O(n) | Запросов мало, h невелико, легко рассуждать |
| **Binary lifting** | O(n log n) | O(log n) | O(n log n) | **Много запросов** — заодно бесплатно даёт k-го предка и расстояние |
| Эйлеров обход + sparse table | O(n log n) | **O(1)** | O(n log n) | Нагрузки, где преобладают запросы |
| Offline LCA Тарьяна | O(n α(n)) | — | O(n) | Все запросы известны заранее, на основе DSU |
| Heavy-light decomposition | O(n) | O(log n) | O(n) | HLD уже строится для запросов на путях |

**Сигнал на интервью:** спросить «сколько будет запросов LCA?» прежде, чем выбирать. Один запрос не оправдывает предобработку за O(n log n); 10⁵ запросов — безусловно оправдывают.

---

## 6. Диаметр дерева

### Метод двух BFS (невзвешенное дерево или неотрицательные веса)

```cpp
// Возвращает {самая дальняя вершина, расстояние до неё} от src.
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
    auto [a, _]    = bfsFarthest(adj, 0);     // a гарантированно является концом диаметра
    auto [b, dist] = bfsFarthest(adj, a);
    return dist;
}
```

**Почему это работает:** вершина, самая дальняя от *любой* стартовой вершины, доказуемо является концом некоторого диаметра. Набросок доказательства: предположим, что самая дальняя от `s` вершина `a` не является концом диаметра; путь от `s` до `a` обязан пересекать путь диаметра, и перестановка отрезков (cut-and-paste) даёт путь длиннее диаметра — противоречие.

**Подводный камень:** метод двух BFS корректен **только для деревьев** и только при неотрицательных весах. Он не работает на общих графах (аргумент про «самую дальнюю вершину» опирается на единственность пути) и на деревьях с отрицательными весами рёбер.

### Метод одного DFS (работает на любых взвешенных деревьях)

```cpp
struct Diameter {
    const vector<vector<pair<int,int>>>& adj;     // {сосед, вес}
    long long best = 0;
    explicit Diameter(const vector<vector<pair<int,int>>>& g) : adj(g) {}

    long long dfs(int u, int par) {               // возвращает макс. расстояние вниз
        long long top1 = 0, top2 = 0;
        for (auto [v, w] : adj[u]) {
            if (v == par) continue;
            long long d = dfs(v, u) + w;
            if (d > top1) { top2 = top1; top1 = d; }
            else if (d > top2) { top2 = d; }
        }
        best = max(best, top1 + top2);            // путь ПЕРЕГИБАЕТСЯ в u
        return top1;
    }
    long long solve() { best = 0; if (!adj.empty()) dfs(0, -1); return best; }
};
```

> **Ключевая мысль:** у каждого пути в дереве есть единственная самая высокая вершина. Метод одного DFS перебирает все пути, рассматривая в каждом узле две самые глубокие нисходящие ветви, — а это и есть лучший путь с перегибом в этом узле. Взяв максимум по всем узлам, мы покрываем каждый путь ровно один раз.

| | Два BFS | Один DFS |
|---|---|---|
| Проходы | 2 | 1 |
| Взвешенные рёбра | Только неотрицательные (для весов нужна замена BFS→Dijkstra) | Да, изначально |
| Возвращает концы | Да, напрямую | Нужен дополнительный учёт |
| Общие графы | Нет | Нет (в любом случае только деревья) |
| Сложность | O(n) | O(n) |

---

## 7. Сериализация и десериализация

```cpp
class Codec {
public:
    // Preorder с явными null-маркерами. Формат: "1,2,#,#,3,#,#,"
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

| Кодирование | Восстанавливается само по себе? | Примечание |
|---|---|---|
| Preorder **с** null-маркерами | Да | Стандартный выбор — null-ы делают структуру явной |
| Postorder с null-маркерами | Да | Токены читаются в обратном порядке |
| Level order с null-маркерами | Да | Естественен для wire-формата в порядке BFS |
| Inorder с null-маркерами | **Нет** | Неоднозначно — многие разные деревья имеют одну и ту же inorder-последовательность |
| Preorder + inorder (без null) | Да, если значения уникальны | Классическая задача «построить по двум обходам» |
| Только preorder, **BST** | Да | Порядок BST заменяет null-маркеры |

**Подводный камень:** inorder с null действительно неоднозначен. `#,1,#,2,#` может быть и корнем `1` с правым потомком `2`, и корнем `2` с левым потомком `1`. Preorder работает, потому что корень всегда идёт первым токеном, задавая опору рекурсии.

---

## 8. Агрегация по поддеревьям (post-order)

Любая величина «на поддерево» — это один post-order проход: посчитать потомков, объединить, вернуть.

```cpp
// Подсчёт узлов, суммы значений и высоты за один обход.
struct SubtreeInfo { int count = 0; long long sum = 0; int height = -1; };

SubtreeInfo aggregate(TreeNode* u) {
    if (!u) return {};
    SubtreeInfo L = aggregate(u->left);
    SubtreeInfo R = aggregate(u->right);
    return { L.count + R.count + 1,
             L.sum + R.sum + u->val,
             max(L.height, R.height) + 1 };
}

// Подсчёт поддеревьев, сумма которых равна заданной.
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

// Проверка сбалансированности за O(n): -1 обрывает обход, как только найден дисбаланс.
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

// Максимальная сумма пути (путь может перегибаться в любом узле, корень не обязателен).
int maxPathSum(TreeNode* root) {
    int best = INT_MIN;
    function<int(TreeNode*)> go = [&](TreeNode* u) -> int {
        if (!u) return 0;
        int L = max(0, go(u->left));          // отсекаем на 0: отрицательная ветвь пропускается
        int R = max(0, go(u->right));
        best = max(best, u->val + L + R);     // путь с перегибом в u
        return u->val + max(L, R);            // вверх может продолжиться только ОДНА ветвь
    };
    go(root);
    return best;
}
```

> **Ключевая мысль:** повторяющаяся форма DP на деревьях — «одно значение вернуть наверх, другое записать глобально». В `maxPathSum` возвращаемое значение — это *прямой* нисходящий путь (только одна ветвь), а глобально записываемое — путь *с перегибом* (обе ветви). Их смешение — самая частая ошибка в этом семействе задач.

**Подводный камень:** наивный `isBalanced`, вызывающий отдельный `height()` в каждом узле, работает за O(n²) на перекошенном дереве. Версия с сигнальным значением `-1` считает высоту и баланс за один проход за O(n).

**Сигнал на интервью:** сходу распознать паттерн «одно вернуть, другое записать» — он покрывает max path sum, диаметр дерева, house robber III и longest univalue path одним мысленным шаблоном.

---

## 9. Гарантии сбалансированных деревьев

| | AVL | Красно-чёрное |
|---|---|---|
| Инвариант | Для каждого узла `\|height(L) − height(R)\| ≤ 1` | (1) узлы красные или чёрные; (2) корень и все листья (NIL) чёрные; (3) дети красного узла чёрные; (4) на каждом пути корень→лист одинаковое число чёрных узлов |
| Оценка высоты | `≤ 1.44 log₂(n+2)` | `≤ 2 log₂(n+1)` |
| Поиск | Быстрее (деревья строго ниже) | Чуть медленнее |
| Повороты при вставке | ≤ 2 | ≤ 2 |
| Повороты при удалении | **O(log n)** | **≤ 3** |
| Частота перебалансировки | Выше | Ниже |
| Лучше всего для | Нагрузок с преобладанием чтения | Нагрузок с преобладанием записи / смешанных |
| Реальные реализации | In-memory индексы, некоторые индексы БД | `std::map`/`std::set`, Java `TreeMap`, планировщик Linux CFS, ext3 HTree |

> **Ключевая мысль:** красно-чёрные деревья используются по умолчанию в стандартных библиотеках из-за различия в стоимости **удаления**. Удаление в AVL может каскадом вызвать O(log n) поворотов вверх по дереву; удалению в красно-чёрном нужно не более трёх. Более слабая оценка высоты — хорошая цена за ограниченный объём перебалансировки.

### Почему высота красно-чёрного дерева ограничена 2 log₂(n+1)

```
  Пусть bh(v) = чёрная высота (число чёрных узлов на любом пути от v вниз до NIL).

  1. Нет двух красных подряд  ->  не более половины узлов на любом пути красные
                              ->  height(v) <= 2 * bh(v)
  2. Поддерево с чёрной высотой bh содержит >= 2^bh - 1 внутренних узлов
                              ->  n >= 2^bh(root) - 1
                              ->  bh(root) <= log2(n + 1)
  3. Объединяем:  height <= 2 * log2(n + 1)
```

### Другие сбалансированные структуры, которые стоит назвать

| Структура | Механизм балансировки | Ниша |
|---|---|---|
| B-tree / B+tree | Большой fan-out, все листья на одной глубине | Индексы на диске и SSD — минимизирует I/O, а не сравнения |
| Treap | Случайные приоритеты кучи | Прост в реализации, ожидаемое O(log n) |
| Splay tree | Перемещение посещённого узла в корень | Амортизированное O(log n), отличная локальность, плохой худший случай на операцию |
| Skip list | Вероятностные уровни | Lock-free конкурентность намного проще, чем перебалансировка дерева |
| Scapegoat tree | Перестроение всего поддерева при слишком сильном дисбалансе | Никаких метаданных баланса в узлах |

**Подводный камень:** `std::map` гарантирует O(log n), но с выделением памяти на каждый узел и переходом по указателю на каждом уровне. Для статического набора данных отсортированный `vector` плюс `lower_bound` обычно в 3–10× быстрее только за счёт локальности кэша при той же асимптотике. Берите `std::map`, когда нужен упорядоченный обход *и* изменения, а не просто упорядоченный поиск.

**Сигнал на интервью:** ответить на вопрос «почему `std::map` — красно-чёрное дерево, а не AVL?» оценкой на число поворотов при удалении. Это показывает, что вы читали про реализацию, а не только про интерфейс.
