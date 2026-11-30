# Глубокое погружение: продвинутые структуры данных

Структуры ниже — это то, что отличает «крепкий» раунд кодинга от «сильного найма». Каждая запись даёт полную реализацию на C++17, точную сложность и — то, что большинство справочников пропускает — **когда она реально нужна** против случаев, когда её использование — переинжиниринг.

> **Ключевая мысль:** интервьюеры редко просят вас *изобрести* дерево отрезков. Они дают задачу, чьи ограничения делают скан O(n) на запрос фатальным, и смотрят, *распознаёте* ли вы форму. Распознавание паттерна — это оцениваемый навык; реализация — лишь доказательство.

---

## Таблица выбора структуры

Начните отсюда. Выбирайте структуру по сочетанию запрос/обновление, а не по степени знакомства с ней.

| Нужно | Структура | Построение | Запрос | Обновление | Память |
|---|---|---|---|---|---|
| Статический массив, идемпотентный запрос по диапазону (min/max/gcd) | Sparse table | O(n log n) | **O(1)** | ✗ невозможно | O(n log n) |
| Префиксные суммы, точечное обновление | Fenwick (BIT) | O(n) | O(log n) | O(log n) | **O(n)** |
| Произвольный ассоциативный запрос по диапазону, точечное обновление | Дерево отрезков | O(n) | O(log n) | O(log n) | O(4n) |
| Обновление диапазона **и** запрос по диапазону | Ленивое дерево отрезков | O(n) | O(log n) | O(log n) | O(8n) |
| Офлайн-запросы, без обновлений, только суммы | Массив префиксных сумм | O(n) | O(1) | ✗ | O(n) |
| Динамическая связность (только объединение) | DSU | O(n) | O(α(n)) | O(α(n)) | O(n) |
| Связность с откатом (офлайн) | Rollback DSU | O(n) | O(log n) | O(log n) | O(n) |
| Сопоставление по префиксу строки | Trie | O(Σ\|w\|) | O(\|w\|) | O(\|w\|) | O(Σ\|w\|·A) |
| Макс/мин XOR-пара | Битовый trie | O(n·B) | O(B) | O(B) | O(n·B) |
| Экстремум окна, фиксированное k | Монотонная деке | — | O(1) амортизированно | — | O(k) |
| Текущая медиана / k-я порядковая статистика | Две кучи | — | O(1) медиана | O(log n) | O(n) |
| Кэш ограниченной ёмкости с O(1) вытеснением | Hash map + двусвязный список | — | O(1) | O(1) | O(ёмкость) |

**Эмпирические правила компромиссов:**

- **Fenwick вместо дерева отрезков**, когда операция обратима (сумма, xor) и обновления только точечные. Fenwick потребляет ~в 4 раза меньше памяти, имеет ~в 3 раза более быструю константу и занимает 15 строк вместо 60.
- **Дерево отрезков вместо Fenwick** в момент, когда операция необратима (min, max, "сумма максимального подмассива") — вы не можете вычесть префиксный min.
- **Sparse table вместо обоих**, когда обновлений нет вообще и операция идемпотентна (`f(x,x) == x`). Запрос O(1) обгоняет O(log n), когда у вас 10⁶ запросов.
- **Никогда** не стройте дерево отрезков при n ≤ 2000 и запросах ≤ 2000 — brute force O(n·q) — это 4·10⁶ операций и строго менее рискованно написать.

**Сигнал для интервью:** назвать *почему вы отвергли* две другие структуры стоит больше, чем безупречная реализация выбранной.

---

## Дерево отрезков

Сбалансированное бинарное дерево поверх диапазонов массива. Узел `v` покрывает `[lo, hi]`; дети покрывают половины. Любой диапазон раскладывается на **O(log n)** канонических узлов.

```
            [0,7]
          /       \
      [0,3]       [4,7]
      /   \       /   \
   [0,1] [2,3] [4,5] [6,7]
    / \   / \   / \   / \
   0  1  2  3  4  5  6  7

query(2,6) разлагается на: [2,3] + [4,5] + [6,6]   -> 3 узла, не 5 листьев
```

### Точечное обновление, сумма по диапазону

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

- **Почему `4n`, а не `2n`** — дерево идеально сбалансировано только когда n — степень двойки. Для произвольного n рекурсивная раскладка может достичь индекса `4n`. Выделение `2n` — самый частый тихий выход за границы в этой структуре.
- **Важен нейтральный элемент** — возвращайте `0` для суммы, `LLONG_MAX` для min, `LLONG_MIN` для max, `0` для xor, `1` для произведения. Возврат `0` из min-дерева — классический неверный ответ.
- **Меняйте операцию, сохраняйте скелет** — замените `+` в трёх местах (build, update, query) и нейтральный элемент в одном. Больше ничего не меняется.

### Ленивое распространение: добавление на диапазон + сумма по диапазону

Без lazy обновление диапазона размера n стоит O(n log n). Lazy откладывает работу: помечает узел «всему этому поддереву +d» и проталкивает пометку вниз только тогда, когда запрос реально спускается в него.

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

- **`push` первым, всегда** — каждая точка входа в узел вызывает `push` перед чтением `sum[v]`. Забудьте это один раз — и вы прочитаете устаревшие данные.
- **`query` не является `const`** — он мутирует дерево через `push`. Попытка пометить его `const` — ошибка компиляции, на которой спотыкаются вживую.
- **Диапазонное *присваивание* — это не диапазонное *добавление*** — для присваивания ленивая пометка должна быть "есть отложенное присваивание" (`std::optional<long long>` или сентинел), потому что присваивания не композируются аддитивно.

**Подводный камень:** объединение двух разных типов ленивых пометок (add *и* assign на одном дереве) требует определения правила их композиции — assign отменяет отложенный add, add поверх отложенного assign сворачивается в значение assign. Интервьюеры почти никогда этого не требуют; если спросят — проговорите правило композиции вслух перед написанием кода.

---

## Fenwick Tree (дерево Фенвика / Binary Indexed Tree)

Дерево Фенвика хранит по индексу `i` сумму `i & -i` элементов, заканчивающихся на `i`. Этот единственный инвариант даёт обе операции в виде трёхстрочных циклов.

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

| Аспект | Fenwick | Дерево отрезков |
|---|---|---|
| Строк кода | ~15 | ~60 |
| Память | n+1 long'ов | 4n long'ов |
| Константа | ~1× | ~3× |
| Необратимые операции (min/max) | ✗ | ✓ |
| Обновление диапазона + запрос диапазона | нужны 2 BIT'а | нативно с lazy |
| Спуск/бинарный поиск по дереву | `lowerBound` выше | естественно |

**2D Fenwick (концептуально):** вложите циклы — `for (i …) for (j …) bit[i][j] += d`. Построение O(nm), обновление и запрос прямоугольного префикса оба **O(log n · log m)**, память O(nm). Запрос для прямоугольника `(r1,c1)-(r2,c2)` — это четыре префиксных вызова через включение-исключение. Используйте для "посчитать точки в прямоугольнике" с координатами, сжатыми до ≤ 10³ на ось; сверх этого память O(nm) убивает подход, и вы переходите к merge-sort tree или офлайн sweep + 1D BIT.

**Сигнал для интервью:** если вы тянетесь к Fenwick, когда операция — `min`, вы показали, что вызубрили код, не поняв инвариант. Скажите: "сумма обратима, поэтому вычитание префикса работает; min — нет, значит нужно дерево отрезков".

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

- **Обратная функция Аккермана** — с обоими — и сжатием пути, и объединением по размеру/рангу — m операций на n элементах стоят **O(m · α(n))** амортизированно. α(n) < 5 для любого n меньше 2^2^65536, то есть она константна для любого ввода, помещающегося во вселенную. Говорите "эффективно константа, формально обратная функция Аккермана" — точность и есть сигнал.
- **Одной оптимизации недостаточно** — только объединение по размеру даёт O(log n); только сжатие пути даёт O(log n) амортизированно. Только пара вместе даёт α(n).
- **Объединение по размеру vs по рангу** — идентичная асимптотика. Размер строго полезнее, потому что `componentSize` достаётся бесплатно, что нужно нескольким задачам (например "самая большая компонента после каждого ребра").

**Rollback DSU (концептуально):** уберите сжатие пути (оно разрушает возможность отката), сохраните объединение по размеру и проталкивайте `(child_root, old_parent, old_size)` в стек при каждом успешном union. `rollback()` извлекает и восстанавливает. Стоимость растёт до **O(log n) на операцию**, но вы получаете откат, что открывает:

- **Офлайн-динамическую связность** — дерево отрезков по оси *времени*, каждое ребро вставляется в O(log T) временных узлов, DFS по этому дереву объединяет при входе и откатывает при выходе.
- **DSU на дереве / слияние small-to-large**, где нужно восстанавливать состояние между ветвями.
- **Backtracking по состояниям графа**, где полная перестройка на каждую ветвь была бы O(n) вместо O(log n).

**Подводный камень:** `find` возвращает *текущий* корень, который меняется после union. Кэширование `find(x)` через union — реальный баг — пересчитывайте его.

---

## Trie

### Стандартный trie по алфавиту нижнего регистра

Плоский `std::vector<Node>` с индексами детей-целыми числами, а не `Node*`. Это быстрее, не течёт и избегает инвалидации указателей.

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

**Когда trie реально нужен** — только когда задача эксплуатирует *общие префиксы*. Для чистой проверки принадлежности `std::unordered_set<std::string>` быстрее и короче. Trie выигрывает при: подсчёте префиксов, перечислении автодополнений, отсечении в поиске слова в сетке и лексикографически упорядоченном обходе.

### Битовый trie — максимальная XOR-пара

Трактуйте каждое целое число как 31-битную строку и вставляйте его в бинарный trie. Чтобы максимизировать `x ^ y`, жадно идите к *противоположному* биту на каждом уровне.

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

- **Сложность** — O(n·B) по времени, O(n·B) узлов, B = 31. Для n = 2·10⁵ это ~6·10⁶ операций: с комфортным запасом по времени.
- **Почему здесь жадность корректна** — старший бит перевешивает все младшие биты вместе взятые (2^b > Σ_{i<b} 2^i). Поэтому взятие противоположного бита, когда он доступен, никогда не может быть побито позже. Это чистый exchange argument; см. `greedy-proofs-and-exchange-arguments.deep-dive.md`.

**Сигнал для интервью:** битовый trie — канонический ответ на "max XOR подмассива/пары", а трюк с hash-set префиксов — альтернатива. Упоминание обоих, и того, что это одна и та же жадная идея с разными структурами поиска, читается как глубина понимания.

---

## Монотонный стек и монотонная деке

Обе структуры поддерживают последовательность, отсортированную по значению; обе амортизируются до O(n), потому что каждый элемент помещается ровно раз и извлекается ровно раз.

| | Монотонный стек | Монотонная деке |
|---|---|---|
| Отвечает на | "следующий/предыдущий больший или меньший элемент" | "экстремум скользящего окна" |
| Извлечение из | одного конца | обоих концов (истекает спереди, доминируется сзади) |
| Классические задачи | наибольший прямоугольник в гистограмме, ежедневные температуры, сбор дождевой воды, stock span | максимум скользящего окна, кратчайший подмассив с суммой ≥ k, переходы DP с ограниченным окном |
| Амортизированная стоимость | O(n) | O(n) |

### Следующий больший элемент (монотонный стек)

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

> **Ключевая мысль:** инвариант стека *и есть* ответ. Всё, что извлекается при появлении `a[i]`, нашло свой следующий больший элемент, и это ровно `i`. Вы никогда не ищете — вы только извлекаете.

### Максимум скользящего окна (монотонная деке)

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

- **Храните индексы, а не значения** — вы не можете проверить истечение без индекса.
- **`<=` против `<` при извлечении сзади** — для максимума извлечение по `<=` отбрасывает равные элементы; это безопасно, потому что более новый индекс переживёт дольше. Сохранение равных тоже корректно, просто немного больше памяти.
- **Почему не multiset** — `std::multiset` решает это за O(n log k) и это 6 строк. Скажите об этом, затем дайте O(n) деке как оптимизацию; показать знание обоих вариантов — это сигнал.

**Подводный камень:** `if` на извлечении спереди достаточен (на каждом шаге может истечь только один элемент); `while` тоже корректен, но подразумевает, что вы не продумали инвариант.

---

## Sparse Table

Предвычислите `st[j][i]` = ответ над `[i, i + 2^j - 1]`. Любой диапазон покрывается **двумя перекрывающимися** блоками степени двойки — именно поэтому операция должна быть **идемпотентной** (`f(x,x) == x`): min, max, gcd, побитовое and/or. Сумма *не* идемпотентна и дважды посчитала бы перекрытие.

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

**Почему она не может делать обновления:** один элемент `a[i]` встречается в O(n) разных записях таблицы — в каждом блоке каждой длины, содержащем `i`. Обновление означает пересчёт всех их, что составляет O(n log n) на обновление, строго хуже, чем перестройка. Неизменяемость — цена, уплачиваемая за запрос O(1).

**Сигнал для интервью:** "без обновлений, идемпотентная операция, 10⁶ запросов" → sparse table, сказанное на одном дыхании, немедленно выигрывает очки. Уточняющий вопрос "а что если я теперь добавлю обновления?" проверяет, правильно ли вы откажетесь от неё в пользу дерева отрезков, вместо того чтобы пытаться её залатать.

---

## Варианты кучи

### Внутреннее устройство бинарной кучи

- **Раскладка** — полное бинарное дерево, развёрнутое в массив: родитель `i` — это `(i-1)/2`, дети — `2i+1` и `2i+2`. Никаких указателей, идеальная локальность кэша.
- **`push`** — добавить в конец, затем просеять вверх, пока меньше родителя. O(log n).
- **`pop`** — переместить последний элемент в корень, просеять вниз. O(log n).
- **Heapify — это O(n), а не O(n log n)** — классический результат: большинство узлов находятся у листьев и просеиваются вниз на O(1) уровней. Σ (n/2^(h+1))·h сходится к n. `std::priority_queue`, построенная из диапазона, использует это.
- **`std::priority_queue` по умолчанию — max-куча** — min-куче нужен `std::priority_queue<T, std::vector<T>, std::greater<T>>`. Забыть об этом — самая частая живая оплошность в задачах на кучи.

### Две кучи — текущая медиана

Держите нижнюю половину в max-куче, а верхнюю половину — в min-куче, с инвариантом размера `lo.size() ∈ {hi.size(), hi.size()+1}`. Медиана тогда лежит на вершинах.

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

- **Почему именно танец push-затем-перенос** — он делает корректность независимой от того, куда `num` попадает относительно текущей медианы. Никаких сравнений, никаких ветвлений, никакого off-by-one.
- **Сложность** — `addNum` O(log n), `findMedian` O(1), память O(n).
- **Вариант с удалением** — "медиана скользящего окна" требует ленивого удаления (`std::unordered_map<int,int>` отложенных удалений, вычищаемых с вершин) или `std::multiset` с итератором на середину. Сначала упомяните версию с multiset; именно её ожидают интервьюеры.

**Подводный камень:** `findMedian` должна возвращать `double`, и сумма должна быть приведена *до* деления. `(lo.top() + hi.top()) / 2` — это целочисленное деление, и для двух больших int она ещё и переполняется.

---

## LRU-кэш

Канонический вопрос "можете ли вы скомпоновать две структуры данных". Требования: `get` и `put` оба **O(1)**, вытеснение наименее недавно использованного при достижении ёмкости.

```
hash map: key -> node*            doubly linked list (recency order)

  10 ─┐
  20 ─┼──►   head <-> [20] <-> [10] <-> [7] <-> tail
   7 ─┘             most recent        least recent
                                          ^ evict here
```

- **Только hash map** — O(1) поиск, но нет порядка недавности.
- **Только связный список** — O(1) перемещение в начало, когда узел уже у вас в руках, но O(n) на то, чтобы *найти* узел.
- **Вместе** — map даёт вам указатель на узел за O(1); список даёт вам O(1) unlink/relink. Ни один не работает без другого; эта композиция *и есть* ответ.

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

### Идиоматичная версия на 20 строк

Production C++ не стал бы вручную реализовывать список. `std::list::splice` — это O(1) и не инвалидирует итераторы — ровно то, что нужно.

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

| Что проверяют интервьюеры | Правильный ответ |
|---|---|
| Почему *двусвязный* список? | Односвязный не может отвязать узел за O(1) без его предшественника. |
| Почему сентинельные head/tail? | Убирает все проверки на null в unlink/pushFront — меньше ветвлений, меньше багов. |
| Почему map хранит узел, а не значение? | Вам нужна позиция в списке, которую даёт только узел. |
| `put` по существующему ключу при полной ёмкости | Не должен вытеснять — это обновление, а не вставка. Классический off-by-one баг. |
| Потокобезопасность | Единый `std::mutex` вокруг обоих методов корректен, но сериализует. Реальные кэши шардируются по хэшу ключа. См. `concurrency-interview-problems.deep-dive.md`. |
| LFU вместо LRU | Нужны корзины частот: `map<freq, list<Node>>` плюс указатель `minFreq`. Намного сложнее; радуйтесь, что это был LRU. |

**Подводный камень:** итераторы `std::unordered_map` инвалидируются при rehash, но итераторы `std::list` *никогда* не инвалидируются (кроме удалённого элемента). Эта асимметрия — ровно причина, почему STL-версия хранит итераторы списка в map, а не наоборот.

---

## Перекрёстные ссылки

- **Древовидные range-структуры поверх реального дерева** (HLD, Euler tour + BIT, LCA) — `tree-algorithms-and-lca.deep-dive.md`
- **Trie для сопоставления подстрок, а не префиксов** (суффиксный автомат, Ахо-Корасик, Z-функция) — `string-algorithms-kmp-hashing.deep-dive.md`
- **DSU как движок MST Крускала** — `graph-algorithms-mastery.deep-dive.md`
- **Бинарный поиск *по* Fenwick/дереву отрезков** (`lowerBound` выше) — `binary-search-patterns.deep-dive.md`
- **Стратегия кэширования в масштабе системы** (write-through vs write-back, вытеснение при перекосе нагрузки) — `../../17-system-design/system-design.md`
