# Глубокое погружение: бэктрекинг и комбинаторика

Бэктрекинг (backtracking) — это DFS по неявному дереву решений с явным **откатом (undo)**. Как только вы начинаете видеть любую задачу перечисления как «выбрать → рекурсия → отменить выбор», вся категория сворачивается в один шаблон с тремя вариациями параметров.

> **Ключевая мысль:** есть только три формы — подмножества (2ⁿ), перестановки (n!), сочетания (C(n,k)). Любой вопрос на бэктрекинг на собеседовании — это одна из этих форм с добавленным ограничением. Определите форму за первые 30 секунд — и код напишется сам.

---

## Ментальная модель

```
nums = [1,2,3], строим подмножества

                          []
             /             |            \
         [1]             [2]           [3]        <- start = i+1 на каждом уровне
        /    \            |
    [1,2]   [1,3]       [2,3]
      |
   [1,2,3]

Каждый узел = состояние `path`.
Каждое ребро = решение (добавить nums[i]).
Спуск       = сделать выбор.
Возврат     = ОТМЕНИТЬ выбор (path.pop_back()).
```

- **`path` — это общее изменяемое состояние** — один вектор, переиспользуемый по всему дереву. Именно поэтому откат обязателен и почему структура занимает O(depth) памяти, а не O(nodes).
- **Точки «записи» различаются по форме** — подмножества записываются в *каждом* узле; перестановки и сочетания с фиксированным k записываются только в **листьях**.
- **Граница цикла кодирует форму** — `i = start..n` с `start = i+1` даёт подмножества/сочетания; `i = 0..n` с массивом `used[]` даёт перестановки.

### Универсальный шаблон

```cpp
#include <vector>

template <typename State, typename Choices, typename Record>
void backtrack(State& path, int start, const Choices& choices, Record record) {
    record(path);                       // или: if (isLeaf(path)) record(path);
    for (int i = start; i < static_cast<int>(choices.size()); ++i) {
        if (!isValid(path, choices[i])) continue;   // отсечение / дедупликация
        path.push_back(choices[i]);                 // выбрать
        backtrack(path, i + 1, choices, record);    // исследовать
        path.pop_back();                            // ОТМЕНИТЬ выбор
    }
}
```

В реальных ответах пишите его конкретно, а не как шаблон — обобщённая форма нужна в голове, а не на доске.

**Сигнал для интервью:** сказать «это дерево решений; я буду push, рекурсия, pop» *перед* написанием кода говорит интервьюеру, что у вас есть модель, а не заученный фрагмент.

---

## Форма 1 — Подмножества (2ⁿ)

Каждый элемент независимо либо входит, либо нет. Дерево имеет 2ⁿ листьев и 2ⁿ узлов всего.

```cpp
#include <vector>

void subsetsDfs(const std::vector<int>& nums, int start,
                std::vector<int>& path, std::vector<std::vector<int>>& out) {
    out.push_back(path);                       // каждый узел — это ответ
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

**Альтернатива с битовой маской** — для n ≤ 20 итерируйте `mask` от 0 до 2ⁿ-1 и читайте биты. Та же сложность, без рекурсии, и это естественный мостик к bitmask DP (динамическому программированию по битовым маскам) (см. `bit-manipulation-and-bitmask-dp.deep-dive.md`).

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

| Метрика | Значение |
|---|---|
| Время | O(n · 2ⁿ) — 2ⁿ подмножеств, O(n) на копирование каждого |
| Глубина рекурсии | O(n) |
| Пространство вывода | O(n · 2ⁿ) |
| Рабочее пространство | O(n) без учёта вывода |

**Подводный камень:** время **не равно** O(2ⁿ). Копирование каждого подмножества в вывод стоит O(n). Заявить O(2ⁿ), когда функция материализует все подмножества, — это промах в точности, который интервьюеры замечают.

---

## Форма 2 — Перестановки (n!)

Порядок важен, каждый элемент используется ровно один раз. n! листьев.

```cpp
#include <vector>

void permuteDfs(std::vector<int>& nums, int k,
                std::vector<std::vector<int>>& out) {
    if (k == static_cast<int>(nums.size())) { out.push_back(nums); return; }
    for (int i = k; i < static_cast<int>(nums.size()); ++i) {
        std::swap(nums[k], nums[i]);          // выбрать nums[i] для позиции k
        permuteDfs(nums, k + 1, out);
        std::swap(nums[k], nums[i]);          // отменить
    }
}

std::vector<std::vector<int>> permute(std::vector<int> nums) {
    std::vector<std::vector<int>> out;
    permuteDfs(nums, 0, out);
    return out;
}
```

Версия со swap не использует вспомогательный массив, но **разрушает отсортированный порядок**, что ломает трюк пропуска дубликатов. При наличии дубликатов используйте форму с `used[]`:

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

| Метрика | Значение |
|---|---|
| Время | O(n · n!) |
| Глубина рекурсии | O(n) |
| Рабочее пространство | O(n) для `path` + O(n) для `used` |
| Приемлемое n | ~10 (10! ≈ 3.6·10⁶); n = 12 — уже 4.8·10⁸ |

---

## Форма 3 — Сочетания C(n,k)

Выбрать k из n, порядок не важен. Идентично подмножествам, но запись только на глубине k.

```cpp
#include <vector>

void combineDfs(int n, int k, int start,
                std::vector<int>& path, std::vector<std::vector<int>>& out) {
    if (static_cast<int>(path.size()) == k) { out.push_back(path); return; }
    int need = k - static_cast<int>(path.size());
    // Отсечение: остановиться, когда оставшихся кандидатов меньше, чем `need`.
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

- **Граница `i <= n - need + 1` — это и есть вся оптимизация.** Без неё цикл идёт до `n`, и рекурсия бессмысленно «умирает» на базовом случае. Она не меняет асимптотику O(k·C(n,k)), но обычно сокращает реальное число посещённых узлов в 2–5 раз.
- **Как её вывести** — вам нужно `need` ещё значений из `[i, n]`, значит нужно `n - i + 1 >= need`, то есть `i <= n - need + 1`.

**Сигнал для интервью:** написать отсечённую границу без подсказки и *объяснить вывод одним предложением* — это сильный микро-сигнал «брать на работу».

---

## Обработка дубликатов — трюк «сортировка + пропуск соседних»

Проблема дубликатов: `[1,1,2]` наивно порождает `[1,2]` дважды, потому что два `1` — это разные *позиции*, но одинаковые *значения*.

### Правило

1. **Отсортировать** вход так, чтобы равные значения были соседними.
2. На каждом уровне рекурсии использовать каждое отличающееся значение **не более одного раза** как выбор для этой позиции.

### Для подмножеств / сочетаний: `i > start && nums[i] == nums[i-1]`

```cpp
#include <algorithm>
#include <vector>

void subsetsDupDfs(const std::vector<int>& nums, int start,
                   std::vector<int>& path, std::vector<std::vector<int>>& out) {
    out.push_back(path);
    for (int i = start; i < static_cast<int>(nums.size()); ++i) {
        if (i > start && nums[i] == nums[i - 1]) continue;   // <-- условие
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

**Почему `i > start`, а не `i > 0`** — это вопрос, который задают, и ответ точный:

```
nums = [1, 1, 2], рассмотрим вызов с start = 1 (мы уже выбрали nums[0]=1)

  i = 1: i == start  -> условие ложно -> РАЗРЕШЕНО
         Это *первое* использование значения 1 на этом уровне.
         Оно расширяет path [1] до [1,1]. Это НУЖНО: [1,1] — валидное подмножество.

  Теперь рассмотрим вызов с start = 0 (path пуст)

  i = 0: i == start  -> разрешено -> ветка даёт [1], [1,1], [1,2], [1,1,2]
  i = 1: i >  start и nums[1]==nums[0] -> ПРОПУЩЕНО
         Начало ветки со второй 1 заново породило бы ровно те же подмножества,
         что уже дала ветка i=0, потому что эти две 1 взаимозаменяемы.
```

- **`i > 0` было бы неверно** — это также пропустило бы `i == start`, полностью запретив `[1,1]`. Вы потеряли бы законные ответы, использующие дублирующееся значение несколько раз на *разных* глубинах.
- **Какой инвариант обеспечивается** — «среди равных значений потреблять их слева направо». Ветка может использовать `nums[i]` только если каждое равное значение перед ним в этом непрерывном блоке уже было потреблено предком, что ровно и подтверждает `i == start`.

### Для перестановок: `!used[i-1]`

Перестановкам нужно другое условие, потому что `start` не существует — каждый неиспользованный индекс является кандидатом на каждом уровне.

```cpp
#include <algorithm>
#include <vector>

void permuteDupDfs(const std::vector<int>& nums, std::vector<bool>& used,
                   std::vector<int>& path, std::vector<std::vector<int>>& out) {
    if (path.size() == nums.size()) { out.push_back(path); return; }
    for (int i = 0; i < static_cast<int>(nums.size()); ++i) {
        if (used[i]) continue;
        // Пропустить дублирующееся значение, если его идентичный предшественник ещё не размещён.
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

- **`!used[i-1]` обеспечивает то же правило слева направо** — вторая `1` может быть размещена только если первая `1` уже в path. Это канонизирует каждую перестановку мультимножества к ровно одному порядку индексов.
- **`used[i-1]` (без `!`) тоже «работает»** — это даёт верный *счёт* через зеркальную каноническую форму справа налево, но отсекает позже и посещает больше мёртвых узлов. Предпочитайте `!used[i-1]`.

| Форма | Условие дедупликации | Требует |
|---|---|---|
| Подмножества / сочетания | `i > start && nums[i] == nums[i-1]` | отсортированный вход |
| Перестановки | `i > 0 && nums[i] == nums[i-1] && !used[i-1]` | отсортированный вход + `used[]` |
| Сумма сочетаний (переиспользование разрешено) | `i > start && c[i] == c[i-1]`, рекурсия с `i`, не `i+1` | отсортированный вход |

**Подводный камень:** `std::set<std::vector<int>>` для дедупликации в конце тоже даёт верный ответ и является законным запасным вариантом — но стоит O(n log n) на результат и, что важнее, не даёт никакого отсечения, так что рекурсия всё равно обходит всё дублированное дерево. Произнесите это вслух как «правильный, но медленнее» вариант, если забыли условие.

---

## Стратегии отсечения

Отсечение почти никогда не меняет асимптотическую границу (худший случай всё равно даёт экспоненциальное число валидных листьев). Оно меняет **число фактически посещённых узлов**, а именно от этого зависит, пройдёт ли ваше решение.

| Техника | Механизм | Типичный эффект |
|---|---|---|
| **Граница допустимости** | Остановиться, когда оставшихся кандидатов меньше, чем оставшихся слотов (`i <= n - need + 1`) | в 2–5 раз меньше узлов |
| **Ранний выход при сортировке** | Отсортировать по возрастанию; `break` (не `continue`), когда `candidate > remaining target` | в 10–100 раз на сумме сочетаний |
| **Распространение ограничений** | Поддерживать O(1) множества занятости (диагонали N-Queens, маски строк/столбцов/блоков судоку) | превращает O(n) проверки валидности в O(1) |
| **Наиболее ограниченная переменная (MRV)** | Выбирать клетку/слот с наименьшим числом легальных вариантов следующим | порядок величины на судоку |
| **Снятие симметрии** | Зафиксировать первого ферзя в левой половине строки 0, удвоить счёт | ~2× |
| **Мемоизация по состоянию** | Кэшировать по каноническому состоянию, когда поддеревья повторяются | превращает бэктрекинг в DP — настоящий выигрыш |

> **Ключевая мысль:** если мемоизация применима, вы уже не в территории бэктрекинга — вы в DP, и сложность сворачивается с экспоненциальной до полиномиальной (или до 2ⁿ·poly для bitmask DP). Проверка — могут ли разные пути прийти в *одно и то же* состояние. Задачи перечисления («перечислить все подмножества») имеют разные состояния на путь и не могут быть мемоизированы; задачи подсчёта/оптимизации обычно могут.

### `break` против `continue` — деталь, которая имеет значение

```cpp
#include <vector>

// `candidates` отсортирован по возрастанию. `visit` — это рекурсивный спуск.
// НЕПРАВИЛЬНО с точки зрения производительности: продолжает сканирование после первого элемента, вызвавшего переполнение.
void scanSlow(const std::vector<int>& candidates, int start, int remaining,
              void (*visit)(int)) {
    for (int i = start; i < static_cast<int>(candidates.size()); ++i) {
        if (candidates[i] > remaining) continue;   // каждый следующий элемент тоже переполнит
        visit(i);
    }
}

// ПРАВИЛЬНО: сортировка по возрастанию означает, что ничто после i тоже не подойдёт.
void scanFast(const std::vector<int>& candidates, int start, int remaining,
              void (*visit)(int)) {
    for (int i = start; i < static_cast<int>(candidates.size()); ++i) {
        if (candidates[i] > remaining) break;
        visit(i);
    }
}
```

**Сигнал для интервью:** «я отсортировал, чтобы можно было делать `break` вместо `continue`» — это однострочная ремарка, которая демонстрирует, что вы думаете о константных множителях без подсказки.

---

## Разобранная задача: N-Queens (N ферзей)

Наивная проверка валидности — O(n) на размещение. Оптимизация: ферзь в `(row, col)` занимает

- столбец `col`
- диагональ ↘ `row - col` (константа вдоль неё), со сдвигом на `n-1`, чтобы сделать неотрицательной
- антидиагональ ↙ `row + col`

Три булевых массива делают каждую проверку **O(1)**.

```
row - col (сдвинуто на n-1)            row + col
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
    std::vector<int> col;      // размер n
    std::vector<int> diag;     // размер 2n-1, индекс row - col + n - 1
    std::vector<int> anti;     // размер 2n-1, индекс row + col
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
            col[c] = diag[d] = anti[a] = 0;      // отменить все три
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

| Аспект | Значение |
|---|---|
| Верхняя граница | O(n!) — один ферзь на строку, ≤ n вариантов на каждый, убывает |
| Фактические узлы (n=8) | ~2057 посещено для 92 решений |
| Стоимость на узел | O(1) проверка валидности, O(n²) только при выдаче результата |
| Пространство | O(n) состояние + O(n) рекурсия |

- **Один ферзь на строку по построению** — цикл по строкам полностью устранён. Кандидаты, перебирающие все n² клеток, уже потеряли множитель n.
- **Вариант с битовой маской** — замените три вектора на три `int` и итерируйте `available = ~(col|diag|anti) & ((1<<n)-1)`, выбирая `available & -available` на каждом шаге. Примерно в 3 раза быстрее; см. `bit-manipulation-and-bitmask-dp.deep-dive.md`.

**Подводный камень:** смещение `+ n - 1` на главной диагонали. `row - col` пробегает `[-(n-1), n-1]`; индексация массива отрицательным значением — самая частая ошибка в N-Queens.

---

## Разобранная задача: решатель судоку

```cpp
#include <array>
#include <vector>

class Sudoku {
    std::vector<std::vector<char>>* g;
    std::array<int, 9> rowMask{}, colMask{}, boxMask{};

    static int boxOf(int r, int c) { return (r / 3) * 3 + c / 3; }

    void set(int r, int c, int d) {                 // d в 0..8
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
        // MRV: выбрать пустую клетку с наименьшим числом кандидатов.
        int bestR = -1, bestC = -1, bestCount = 10, bestMask = 0;
        for (int r = 0; r < 9; ++r)
            for (int c = 0; c < 9; ++c) {
                if ((*g)[r][c] != '.') continue;
                int m = candidates(r, c);
                int k = __builtin_popcount(static_cast<unsigned>(m));
                if (k == 0) return false;            // тупик, отсечь сейчас
                if (k < bestCount) { bestCount = k; bestR = r; bestC = c; bestMask = m; }
            }
        if (bestR == -1) return true;                // нет пустых клеток -> решено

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

- **MRV — это разница между миллисекундами и минутами.** Поиск лучшей клетки стоит 81 операцию на узел, но сворачивает коэффициент ветвления с ~9 часто до 1–2.
- **`k == 0` — это немедленное отсечение** — клетка с нулём кандидатов означает, что эта ветка уже мертва, обнаружено до спуска.
- **Возвращайте `bool`, а не `void`** — судоку просит *одно* решение, значит нужно остановиться на первом. Возврат `void` и продолжение поиска — это баг корректности (он снимет решённую доску на обратном пути).

**Сигнал для интервью:** три битовые маски + MRV + ранний `return false` — это версия «я действительно подумал об этом». Версия со сканированием 81 клетки с проверкой O(27) — базовый уровень.

---

## Разобранная задача: поиск слова в сетке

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
        (*board)[r][c] = '\0';                      // пометить как посещённую на месте

        static constexpr int dr[] = {1, -1, 0, 0};
        static constexpr int dc[] = {0, 0, 1, -1};
        for (int d = 0; d < 4; ++d)
            if (dfs(r + dr[d], c + dc[d], k + 1)) {
                (*board)[r][c] = saved;             // восстановить перед досрочным возвратом
                return true;
            }

        (*board)[r][c] = saved;                     // отменить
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

- **Сложность** — O(R·C·3^L), где L = длина слова. После первого шага только 3 направления новые (вы никогда не возвращаетесь в клетку, из которой пришли, так как она помечена).
- **Пометка на месте лучше, чем сетка `visited`** — никаких дополнительных выделений памяти, а отмена — это одно присваивание. Сторожевое значение должно быть символом, который не может встретиться в слове.
- **Восстанавливайте и на пути досрочного возврата тоже.** Если забыть об этом, доска останется повреждённой, что важно, когда `exist` вызывается повторно или когда вызывающий код инспектирует доску.
- **Word Search II** (много слов) заменяет сканирование по каждому слову на **бор (trie)** по словарю и один DFS, отсекая мгновенно, как только путь по сетке уходит из бора. См. `advanced-data-structures.deep-dive.md`.

---

## Разобранная задача: разбиение на палиндромы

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
        // Предвычисление O(n^2): расширять по возрастающей длине, чтобы [i+1][j-1] уже было готово.
        for (int i = n - 1; i >= 0; --i)
            for (int j = i; j < n; ++j)
                isPal[i][j] = (str[i] == str[j]) && (j - i < 2 || isPal[i + 1][j - 1]);
        dfs(0);
        return out;
    }
};
```

- **Зачем предвычислять** — без этого каждая проверка палиндрома — O(n) внутри цикла внутри рекурсии, что даёт O(n·2ⁿ). Таблица O(n²) делает каждую проверку O(1), оставляя **O(n·2ⁿ)**, где доминирует копирование вывода, а не проверка.
- **Направление цикла важно** — убывающий `i` гарантирует, что `isPal[i+1][j-1]` уже вычислен. Перепутать направление — значит читать неинициализированные записи.
- **Вариант DP** — «минимальное число разрезов» — это та же таблица `isPal` плюс O(n²) DP, *не* бэктрекинг. Распознать момент, когда вопрос переходит от «перечислить всё» к «оптимизировать по всему» — это переключение от бэктрекинга к DP.

---

## Разобранная задача: сумма сочетаний (Combination Sum)

```cpp
#include <algorithm>
#include <vector>

// Неограниченное переиспользование каждого кандидата. Кандидаты — различные положительные числа.
void combSumDfs(const std::vector<int>& c, int start, int remaining,
                std::vector<int>& path, std::vector<std::vector<int>>& out) {
    if (remaining == 0) { out.push_back(path); return; }
    for (int i = start; i < static_cast<int>(c.size()); ++i) {
        if (c[i] > remaining) break;                 // отсортировано -> ничто позже не подойдёт
        path.push_back(c[i]);
        combSumDfs(c, i, remaining - c[i], path, out);   // `i`, не `i+1`: переиспользование разрешено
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

// Combination Sum II: каждый элемент используется один раз, вход может содержать дубликаты.
void combSum2Dfs(const std::vector<int>& c, int start, int remaining,
                 std::vector<int>& path, std::vector<std::vector<int>>& out) {
    if (remaining == 0) { out.push_back(path); return; }
    for (int i = start; i < static_cast<int>(c.size()); ++i) {
        if (i > start && c[i] == c[i - 1]) continue;     // дедупликация на этом уровне
        if (c[i] > remaining) break;
        path.push_back(c[i]);
        combSum2Dfs(c, i + 1, remaining - c[i], path, out);   // `i+1`: без переиспользования
        path.pop_back();
    }
}
```

| Вариант | Рекурсия с | Нужна дедупликация | Сложность |
|---|---|---|---|
| Combination Sum (переиспользование, различные значения на входе) | `i` | нет | O(n^(T/min)) |
| Combination Sum II (без переиспользования, дубликаты на входе) | `i + 1` | `i > start && c[i]==c[i-1]` | O(2ⁿ · n) |
| Combination Sum III (k чисел из 1..9) | `i + 1` | нет | O(C(9,k) · k) |

> **Ключевая мысль:** *единственное* структурное различие между «переиспользование разрешено» и «использовать один раз» — это рекурсия с `i` или `i+1`. Произнесите это предложение на собеседовании — оно показывает, что вы видите семейство задач, а не единичный случай.

**Подводный камень:** Combination Sum с кандидатом, равным 0, никогда не завершается (`remaining` никогда не уменьшается). Спросите «все ли кандидаты строго положительны?» на этапе уточнения. См. `faang-interview-playbook.deep-dive.md`.

---

## Анализ сложности бэктрекинга

Универсальная формула:

```
Общая работа  ≈  (число узлов в дереве решений)  ×  (работа на узел)

число узлов  ≈  b^d        b = коэффициент ветвления, d = максимальная глубина
работа на узел  =  проверка валидности + (в листьях) стоимость копирования ответа
```

| Задача | b | d | Число узлов | Работа/узел | Всего |
|---|---|---|---|---|---|
| Подмножества | 2 | n | 2ⁿ | O(n) копирование | O(n·2ⁿ) |
| Перестановки | n→1 | n | n! | O(n) копирование | O(n·n!) |
| Сочетания C(n,k) | ≤n | k | C(n,k) | O(k) копирование | O(k·C(n,k)) |
| N-Queens | ≤n | n | ≪ n! | O(1) проверка | O(n!) верхняя граница |
| Судоку | ≤9 | ≤81 | зависит от реализации | O(1) с масками | 9^81 верхняя граница, тривиально мало на практике |
| Поиск слова | 3 (после первого шага) | L | R·C·3^L | O(1) | O(R·C·3^L) |
| Разбиение на палиндромы | ≤n | n | 2^(n-1) позиций разреза | O(n) копирование | O(n·2ⁿ) |
| Сумма сочетаний | n | T/min | n^(T/min) | O(1) | O(n^(T/min)) |

**Как рассуждать об этом вживую, по порядку:**

1. **Что такое решение?** — «для каждого элемента, включать или нет» → b = 2. «какой элемент идёт в слот k» → b = n-k.
2. **Насколько глубоко?** — число решений до полного ответа. Обычно n, или k, или target/min.
3. **Перемножить, затем добавить стоимость вывода.** — `b^d` узлов, затем спросить, стоит ли лист O(1) или O(n) для выдачи.
4. **Заявить, что отсечение не меняет границу.** — «N-Queens — это O(n!) в худшем случае; диагональные маски делают каждый узел O(1) и сильно сокращают константу, но я не могу заявить лучшую асимптотику.»

> **Ключевая мысль:** интервьюеры принимают слабую верхнюю границу, заявленную уверенно, с показанным рассуждением. Они не принимают «это экспоненциально» без названных b или d. Всегда называйте эти два числа.

---

## Справочник: форма → шаблон → сложность

| Форма задачи | Форма цикла | Рекурсия с | Запись при | Сложность |
|---|---|---|---|---|
| Все подмножества | `i = start..n-1` | `i + 1` | каждый узел | O(n·2ⁿ) |
| Подмножества с дубликатами | то же + пропуск `i>start` | `i + 1` | каждый узел | O(n·2ⁿ) |
| Все перестановки | `i = 0..n-1` + `used[]` | глубина + 1 | листья | O(n·n!) |
| Перестановки с дубликатами | то же + пропуск `!used[i-1]` | глубина + 1 | листья | O(n·n!) |
| C(n,k) | `i = start..n-need+1` | `i + 1` | глубина == k | O(k·C(n,k)) |
| Разбиение последовательности | `end = start..n-1` | `end + 1` | `start == n` | O(n·2ⁿ) |
| Размещение по одному в строке (N-Queens) | `c = 0..n-1` + O(1) маски | row + 1 | `row == n` | O(n!) |
| Поиск пути по сетке | 4 направления + пометка на месте | сосед | `k == len` | O(R·C·3^L) |
| Неограниченная сумма (переиспользование) | `i = start..n-1`, `break` при переполнении | `i` | `remaining == 0` | O(n^(T/min)) |
| Подсчёт, а не перечисление | — | — | — | **переключиться на DP** |

**Сигнал для интервью:** последняя строка — это ловушка. Если вопрос звучит как «сколькими способами», а не «перечислить все способы», бэктрекинг почти всегда не тот инструмент — нужен DP (`dynamic-programming-mastery.deep-dive.md`) или, для n ≤ 20 по подмножествам, bitmask DP (`bit-manipulation-and-bitmask-dp.deep-dive.md`).

---

## Перекрёстные ссылки

- **Когда поддерево зависит только от переиспользуемого состояния** → мемоизировать, см. `dynamic-programming-mastery.deep-dive.md`
- **Перечисление подмножеств над ≤20 элементами с подсчётом очков** → `bit-manipulation-and-bitmask-dp.deep-dive.md`
- **DFS/BFS по сетке без бэктрекинга (связные компоненты, заливка)** → `graph-algorithms-mastery.deep-dive.md`
- **Ускоренный бором (trie) поиск многих слов в сетке** → `advanced-data-structures.deep-dive.md`
- **Доказательство того, что жадный выбор делает поиск ненужным** → `greedy-proofs-and-exchange-arguments.deep-dive.md`
