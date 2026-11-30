# Глубокое погружение: мастерство графовых алгоритмов

Полные реализации на C++17, анализ сложности и критерии выбора для графовых алгоритмов, встречающихся на интервью FAANG. Каждый алгоритм здесь предполагает `adj` как `vector<vector<int>>` или `vector<vector<pair<int,int>>>` для взвешенных графов.

---

## 1. Выбор представления

| Представление | Память | Поиск ребра | Перебор соседей | Когда использовать |
|---|---|---|---|---|
| Список смежности | O(V+E) | O(deg) | O(deg) | По умолчанию — разреженные графы, почти всегда |
| Матрица смежности | O(V²) | O(1) | O(V) | V ≤ ~1000, плотный граф, Флойд–Уоршелл, частые запросы рёбер |
| Список рёбер | O(E) | O(E) | — | Беллман–Форд, Краскал, разбор входных данных |
| Неявное (сетка / пространство состояний) | O(1) | O(1) | O(4) или O(8) | BFS по сетке, состояния головоломки, word ladder |

```cpp
// Weighted adjacency list, the workhorse form
using Edge = pair<int, int>;                 // {neighbour, weight}
vector<vector<Edge>> adj(n);
adj[u].push_back({v, w});
adj[v].push_back({u, w});                    // omit for directed graphs
```

**Подводный камень:** разреженный граф означает E ≈ V; плотный — E ≈ V². Матрица смежности при V = 10⁵ требует 10¹⁰ ячеек — выбор представления часто является всей разницей между TLE/MLE и принятым решением.

---

## 2. BFS и DFS

### BFS — итеративный, единственная разумная форма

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

> **Ключевая мысль:** отмечайте посещённость при **постановке в очередь**, а не при извлечении. Отметка при извлечении позволяет одной и той же вершине попасть в очередь по одному разу за каждое входящее ребро, деградируя до O(V·E) и порождая дублирующиеся раскрытия.

### Послойный BFS (когда важна граница слоя)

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

### Многоисточниковый BFS

Поместите все источники в очередь с расстоянием 0 до начала цикла. Вычисляет для каждой вершины расстояние до *ближайшего* источника за один проход O(V+E) — а не |S| отдельных запусков BFS.

```cpp
for (int s : sources) { dist[s] = 0; q.push(s); }
```

### 0-1 BFS (веса в {0, 1})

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

### DFS — рекурсивный и итеративный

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
| Находит | Кратчайший путь (невзвешенный граф) | Любой путь, структурные свойства |
| Память | O(ширина) — может быть огромной на широких графах | O(глубина) |
| Естественен для | Слои, кратчайшее число шагов, заливка кольцами | Циклы, SCC, топологический порядок, мосты, перебор с возвратом |
| Очередь/стек | `queue` | `stack` / рекурсия |
| Сложность | O(V+E) | O(V+E) |

**Сигнал на интервью:** фраза «BFS, потому что рёбра невзвешенные и мне нужно минимальное число шагов» — связывание выбора с моделью стоимости задачи, а не с привычкой.

---

## 3. Топологическая сортировка и обнаружение циклов

### Алгоритм Кана (на основе BFS) — обнаружение циклов как побочный продукт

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

> **Ключевая мысль:** `order.size() < n` в точности эквивалентно «существует цикл». Вершины внутри цикла никогда не достигают входящей степени 0, так что они никогда не выводятся. Отдельная проверка на цикл не нужна.

Для **лексикографически наименьшего** топологического порядка замените `queue` на `priority_queue<int, vector<int>, greater<int>>`, что повышает стоимость до O(V log V + E).

### Топологическая сортировка на DFS с явным трёхцветным обнаружением циклов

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

| | Кан | DFS-основанный |
|---|---|---|
| Обнаружение цикла | `order.size() != n` | Встречена серая вершина (обратное ребро) |
| Производимый порядок | Естественное послойное разбиение, поддерживает лексикографический контроль | Обратный пост-порядок |
| Риск переполнения стека | Отсутствует | Глубина рекурсии O(V) |
| Дополнительный вывод | Послойное разбиение по длиннейшему пути получить легко | Времена завершения, нужны для Косарайю SCC |

**Подводный камень:** три цвета обязательны для обнаружения цикла в **ориентированном** графе. Двухсостоятельный флаг посещённости не может отличить обратное ребро (цикл) от поперечного/прямого ребра к уже завершённой вершине и сообщит о ложных циклах на DAG вроде `1→2, 1→3, 2→3`.

**Сигнал на интервью:** «Course Schedule», «порядок сборки», «зависимости задач», «alien dictionary» — всё это топологическая сортировка. Назовите её в первые тридцать секунд.

---

## 4. Алгоритм Дейкстры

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

### Ленивое удаление против decrease-key

| | Ленивое удаление (push дубликатов) | Decrease-key |
|---|---|---|
| Структура данных | `std::priority_queue` (бинарная куча) | Индексированная куча / куча Фибоначчи / `std::set` |
| Размер кучи | До O(E) записей | Ровно O(V) записей |
| Сложность | O(E log E) = O(E log V) | O(E log V) бинарная; O(E + V log V) Фибоначчи |
| Реализация | ~10 строк | Куча с отслеживанием индексов, подвержена ошибкам |
| Практическая скорость | Быстрее почти во всех реальных случаях | Константы кучи Фибоначчи плохие |
| Вердикт | **Используйте это** | Упомяните, но не пишите |

Поскольку E ≤ V², `log E ≤ 2 log V`, так что ленивое удаление асимптотически идентично бинарно-кучевой форме decrease-key. Единственная цена по памяти — куча, которая может вырасти до O(E).

Строка `if (d > dist[u]) continue;` — это и есть ленивое удаление. Без неё устаревшие записи обрабатываются повторно, и алгоритм всё равно завершается с правильными расстояниями — но может выполнить O(E) избыточных проходов релаксации.

### Разобранная трассировка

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

Состояние приоритетной очереди, шаг за шагом:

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

Обратите внимание на шаги 4 и 7: две устаревшие записи отброшены за один запуск на графе с шестью вершинами. На реальных графах устаревшие записи обычны, но дёшевы — одно сравнение на каждую.

> **Ключевая мысль:** доказательство корректности Дейкстры требует, чтобы продление пути никогда не уменьшало его стоимость. Одно отрицательное ребро ломает жадный инвариант: вершина может быть финализирована до того, как найден более дешёвый маршрут через позже обнаруженное отрицательное ребро. Неотрицательность — не удобство, а несущая конструкция.

### Варианты

| Вариант | Изменение |
|---|---|
| Восстановление пути | Храните `parent[v] = u` при каждой успешной релаксации; проходите назад от цели |
| Подсчёт кратчайших путей | `ways[v] += ways[u]` при равенстве, `ways[v] = ways[u]` при строгом улучшении |
| Второй кратчайший путь | Храните два лучших расстояния на вершину; извлекайте, пока оба не финализированы |
| K кратчайших путей | Разрешите извлекать каждую вершину до K раз |
| С ограничением (например, ≤ k остановок) | Состояние становится `(vertex, stopsUsed)`; `dist` двумерный |
| Максимизация узкого места (широчайший путь) | Замените `d + w` на `min(d, w)` и используйте max-кучу |

**Подводный камень:** `dist` как `int` с сторожевым значением `INT_MAX` переполняется на `dist[u] + w`. Используйте `long long` с `LLONG_MAX / 4`, или защитите условием `if (dist[u] == INF) continue;`.

---

## 5. Алгоритм Беллмана–Форда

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

**Почему именно V−1 раундов:** любой кратчайший путь в графе без отрицательных циклов прост и поэтому содержит не более V−1 рёбер. Раунд `k` гарантирует корректность для всех кратчайших путей, использующих ≤ k рёбер. Если V-й раунд всё ещё что-то улучшает, улучшающий путь содержит ≥ V рёбер, то есть повторяет вершину — отрицательный цикл.

### Определение того, какие вершины затронуты отрицательным циклом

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

| Свойство | Значение |
|---|---|
| Сложность | O(V·E); O(V·E) в худшем случае даже с ранним выходом |
| Отрицательные веса | Да |
| Отрицательный цикл | Обнаруживается (и локализуется) |
| Типичные применения | Валютный арбитраж, системы ограничений разности, графы со штрафами |
| Распределённый вариант | Маршрутизация по вектору расстояний (RIP) — это Беллман–Форд |

**Подводный камень:** отрицательный цикл, **недостижимый из источника**, не влияет ни на одно значение `dist` и не будет обнаружен при запуске от конкретного источника. Чтобы найти любой отрицательный цикл где угодно, инициализируйте все `dist` в 0 (эквивалентно добавлению виртуального супер-источника с рёбрами нулевого веса ко всем вершинам).

---

## 6. Алгоритм Флойда–Уоршелла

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

> **Ключевая мысль:** цикл `k` — это измерение DP — `dist[i][j]` после итерации `k` — это кратчайший путь i→j, использующий только вершины `{0..k}` как промежуточные. Размещение `k` внутри вместо снаружи молча даёт неверные ответы на графах, требующих многошаговых улучшений, и это классический баг Флойда–Уоршелла.

| Свойство | Значение |
|---|---|
| Сложность | O(V³) по времени, O(V²) по памяти |
| Практический предел | V ≤ ~500 (1,25·10⁸ операций) |
| Отрицательные веса | Да |
| Отрицательный цикл | `dist[i][i] < 0` для некоторого i |
| Восстановление пути | `next[i][j] = k` обновляется параллельно, затем проход по цепочке |
| Другие применения | Транзитивное замыкание (замена `min/+` на `or/and`), путь минимакса (`min/max`) |

**Подводный камень:** `INF + INF` переполняет `int`. Либо используйте `long long`, либо защитите операторами `continue`, показанными выше; эти защиты также дают заметное ускорение на разреженных матрицах.

---

## 7. Система непересекающихся множеств (Union-Find / DSU)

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

| Оптимизация | По отдельности | Вместе |
|---|---|---|
| Ни одной | O(n) на операцию | — |
| Только сжатие пути | O(log n) амортизированно | — |
| Только объединение по рангу/размеру | O(log n) в худшем случае | — |
| Обе | — | **O(α(n)) амортизированно** |

- **α(n)** — обратная функция Аккермана. `α(n) ≤ 4` для любого `n` меньше числа атомов в наблюдаемой вселенной, так что операции DSU константны по времени для всех практических целей.
- **Объединение по рангу vs по размеру** — ранг отслеживает верхнюю границу высоты дерева; размер — количество элементов. Оба дают одинаковую асимптотическую оценку; размер полезнее, когда задача спрашивает про размеры компонент.
- **Сжатие пути не свободно от побочных эффектов** — оно мутирует состояние во время `find`, так что `find` нельзя пометить как `const`.

### Распространённые применения DSU

| Задача | Сведение |
|---|---|
| Число компонент связности | `dsu.components` после обработки всех рёбер |
| Избыточное соединение | Первое ребро, для которого `unite` возвращает `false` |
| MST Краскала | Отсортировать рёбра; принимать ребро, если `unite` успешен |
| Слияние аккаунтов / круги друзей | Объединение по общему ключу, затем группировка по корню |
| Офлайн динамическая связность (только добавления) | Обрабатывать запросы по порядку |
| Обнаружение цикла в **неориентированном** графе | `unite` возвращает `false` |
| DSU с откатом | Пропустить сжатие пути, вести стек объединений, отменять, восстанавливая parent/rank |
| Взвешенный / чётностный DSU | Хранить смещение к родителю; поддерживать его через сжатие |

**Подводный камень:** DSU поддерживает объединение, но **не** разделение. «Удалите ребро, остаётся ли граф связным?» нужно обрабатывать офлайн в обратном порядке (превращая удаления в добавления) или с помощью link-cut дерева.

**Сигнал на интервью:** распознавание, что DSU — ответ всегда, когда задача сводится к «сгруппировать вещи, транзитивно связанные» — и отметка, что DSU строго дешевле, чем DFS на каждый запрос, когда связность запрашивается многократно.

---

## 8. Минимальное остовное дерево

### Алгоритм Краскала (реберно-центричный, использует DSU)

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

### Алгоритм Прима (вершинно-центричный, использует приоритетную очередь)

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

| | Краскал | Прим (куча) | Прим (плотный, O(V²)) |
|---|---|---|---|
| Сложность | O(E log E) | O(E log V) | O(V²) |
| Структура данных | DSU + сортировка | Приоритетная очередь | Простой скан массива |
| Лучше для | Разреженные графы, вход в виде списка рёбер | Умеренная плотность | Плотные (E ≈ V²), напр. полные геометрические графы |
| Растёт как | Лес, слияние | Одно связное дерево | Одно связное дерево |
| Несвязный граф | Естественно выдаёт минимальный остовный **лес** | Достигает только одной компоненты | Достигает только одной компоненты |

> **Ключевая мысль:** оба опираются на **свойство разреза** — для любого разбиения вершин минимальное по весу ребро, пересекающее разрез, принадлежит некоторому MST. Краскал применяет это глобально по порядку весов; Прим применяет это локально на границе растущего дерева.

**Подводный камень:** «соединить все точки с минимальной суммарной стоимостью», где можно соединить любую пару, — это *полный* граф: E = V²/2. Построение явного списка рёбер для V = 1000 даёт 5·10⁵ рёбер (нормально), но V = 10⁵ даёт 5·10⁹ (невозможно) — этот вариант требует геометрической структуры, такой как триангуляция Делоне или набор кандидатов, отсортированный по координатам.

---

## 9. Проверка двудольности (2-раскраска)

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

- **Теорема** — граф двудольный ⟺ не содержит цикла нечётной длины ⟺ он 2-раскрашиваем.
- **Сложность** — O(V+E).
- **Применения** — «разделить на две группы без конфликтов», предварительные проверки стабильного паросочетания, максимальное двудольное паросочетание (Хопкрофт–Карп, венгерский алгоритм), графы конфликтов.

**Подводный камень:** запуск BFS только от вершины 0 пропускает несвязные компоненты. Граф двудольный, только если двудолен *каждый* компонент.

---

## 10. SCC Тарьяна и мосты/точки сочленения

Все три используют один и тот же механизм: времена обнаружения DFS (`tin`) плюс наименьшее время обнаружения, достижимое из поддерева (`low`).

### Сильно связные компоненты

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

- **Сложность** — O(V+E), один проход DFS.
- **`onStack` обязателен** — поперечное ребро в уже завершённую SCC не должно понижать `low[u]`, иначе разные SCC сольются.
- **Порядок вывода** — Тарьян выдаёт SCC в *обратном* топологическом порядке DAG конденсации, что достаётся бесплатно и часто является именно тем, что требует задача.
- **Конденсация** — сжатие каждой SCC в одну вершину даёт DAG; большинство задач «циклы в ориентированном графе» сводятся к DP на этом DAG.

### Мосты и точки сочленения (неориентированный граф)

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

| Условие | Значение |
|---|---|
| `low[v] > tin[u]` | Ребро (u,v) — **мост** — ни одно обратное ребро из поддерева v не достигает u или выше |
| `low[v] >= tin[u]`, u не корень | u — **точка сочленения** — поддерево v зависит от u |
| Корень с ≥ 2 детьми DFS | Корень — точка сочленения |
| Корень с 1 ребёнком | Корень **не** является точкой сочленения |

| Концепция | Удаление её | Находится через |
|---|---|---|
| Мост | Увеличивает число компонент | `low[v] > tin[u]` |
| Точка сочленения | Увеличивает число компонент | `low[v] >= tin[u]` |
| Двусвязная компонента | — | Стек рёбер извлекается в точках сочленения |
| SCC | — | Стек вершин Тарьяна при `low[u] == tin[u]` |

**Подводный камень:** при **параллельных рёбрах** между u и v пропуск `v == parent` должен пропускать только одно из них — приём выше (`parent = -2` после первого пропуска) это обрабатывает. Пропуск только по идентичности вершины ошибочно сообщит о кратном ребре как о мосте.

**Сигнал на интервью:** формулировка это как надёжность — «какая единственная связь, если она откажет, разделит сеть» — это мост; «какой единственный узел, если он откажет, разделит сеть» — это точка сочленения. Такое обрамление, близкое к SRE, заходит хорошо.

---

## 11. Алгоритм A*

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

| Свойство эвристики | Определение | Следствие |
|---|---|---|
| **Допустимая (admissible)** | `h(n) ≤ истинная стоимость от n до цели` для всех n | A* возвращает оптимальный путь |
| **Согласованная (монотонная)** | `h(u) ≤ w(u,v) + h(v)` для каждого ребра | Каждый узел раскрывается не более одного раза; повторное открытие не нужно |
| `h ≡ 0` | Тривиально допустима | A* вырождается точно в Дейкстру |
| `h` = точное расстояние | Допустима и согласована | A* раскрывает только узлы на оптимальном пути |
| `h` переоценивает | Недопустима | Быстрее, но возвращённый путь может быть неоптимальным |

| Движение по сетке | Допустимая эвристика |
|---|---|
| 4-направленное, единичная стоимость | Манхэттенская: `\|dx\| + \|dy\|` |
| 8-направленное, единичная стоимость | Чебышёвская: `max(\|dx\|, \|dy\|)` |
| Любой угол / евклидова стоимость | Евклидова: `sqrt(dx² + dy²)` |
| Взвешенная местность, мин. стоимость c | `c · Манхэттенская` |

> **Ключевая мысль:** согласованность влечёт допустимость, но не наоборот. С просто допустимой, но несогласованной эвристикой A* должен допускать повторное открытие закрытых узлов, чтобы оставаться оптимальным — иначе он может зафиксироваться на неоптимальном пути.

**Подводный камень:** использование евклидова расстояния как эвристики на 4-направленной сетке с единичной стоимостью допустимо (оно недооценивает), но слабо — Манхэттенская эвристика доминирует над ней и раскрывает гораздо меньше узлов. Более точная допустимая эвристика всегда не хуже.

---

## 12. Таблица решений для выбора алгоритма

| Форма задачи | Алгоритм | Сложность |
|---|---|---|
| Кратчайший путь, невзвешенный | BFS | O(V+E) |
| Кратчайший путь, веса ∈ {0,1} | 0-1 BFS (дек) | O(V+E) |
| Кратчайший путь, неотрицательные веса | Дейкстра | O(E log V) |
| Кратчайший путь, разрешены отрицательные веса | Беллман–Форд | O(V·E) |
| Кратчайший путь, обнаружение отрицательного цикла | V-й раунд Беллмана–Форда | O(V·E) |
| Все пары, V ≤ 500 | Флойд–Уоршелл | O(V³) |
| Все пары, разреженный с отрицательными | Джонсона | O(V·E + V² log V) |
| Одна цель, геометрический граф | A* | ≪ Дейкстра с хорошей h |
| Ближайший источник для каждой ячейки | Многоисточниковый BFS | O(V+E) |
| Зависимости / порядок сборки | Топологическая сортировка | O(V+E) |
| Цикл в ориентированном графе | Проверка размера у Кана, или 3-цветный DFS | O(V+E) |
| Цикл в неориентированном графе | DSU, или DFS с отслеживанием родителя | O(E·α(n)) |
| Компоненты связности (статично) | DFS/BFS или DSU | O(V+E) |
| Запросы связности с инкрементальными рёбрами | DSU | O(α(n)) на запрос |
| Соединить всё с минимальной стоимостью | Краскал (разреженный) / Прим (плотный) | O(E log E) / O(V²) |
| Разбиение на две группы без конфликтов | BFS с 2-раскраской | O(V+E) |
| Взаимно достижимые группы (ориентированный граф) | SCC Тарьяна | O(V+E) |
| Критические связи / единые точки отказа | Мосты / точки сочленения | O(V+E) |
| Макс. поток / мин. разрез | Диница | O(V²E), O(E√V) при единичной пропускной способности |
| Двудольное паросочетание | Хопкрофт–Карп, или Диниц на двудольном графе | O(E√V) |
| Число путей по модулю p в DAG | DP по топологическому порядку | O(V+E) |
| Длиннейший путь в DAG | DP по топологическому порядку (инверсия весов) | O(V+E) |
| Длиннейший путь в общем графе | NP-трудно — DP по битовой маске при V ≤ 20 | O(2ⱽ·V²) |

**Сигнал на интервью:** первый вопрос при виде любой графовой задачи должен быть: ориентированный или неориентированный, взвешенный или невзвешенный, могут ли веса быть отрицательными, и разреженный граф или плотный. Эти четыре ответа механически выбирают алгоритм из таблицы выше.
