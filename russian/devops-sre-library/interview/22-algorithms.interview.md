# Собеседование: Алгоритмы и структуры данных

Нажмите на вопрос, чтобы увидеть ответ. Сначала ответьте вслух.

Источник: [`algorithms.md`](../22-algorithms/algorithms.md)

---

## Разминка

> [!question]- 1. Чем отличаются O, Ω и Θ, а также worst-case, average, amortized и expected cost?
> O — верхняя граница роста, Ω — нижняя, Θ — обе сразу. На собеседованиях говорят «O», обычно имея в виду Θ.
>
> Второй набор описывает, **какую стоимость** мы ограничиваем:
>
> | Термин | Значение | Пример |
> |---|---|---|
> | Worst case | максимум по всем входам размера n | quicksort O(n²) |
> | Average case | по распределению входов | quicksort на случайном порядке, O(n log n) |
> | Expected | по случайности самого алгоритма, для любого входа | quicksort со случайным pivot |
> | Amortized | на операцию по худшей последовательности | `vector::push_back` O(1) |
>
> Amortized — не вероятностная оценка: это гарантия для суммы m операций. Про отдельный вызов она ничего не говорит, он всё ещё может стоить O(n).
>
> Константы выпадают из нотации, но не из реальности: cache-friendly O(n²) по `vector` может обогнать O(n log n) с прыжками по указателям при малых n.
>
> **Уточняющий вопрос:** *Поиск в hash map — это O(1)?* — Expected O(1), worst case O(n) при коллизиях.

> [!question]- 2. Почему `vector::push_back` работает за amortized O(1) и когда это не помогает?
> Когда capacity заканчивается, vector выделяет буфер в геометрически большее число раз (множитель 1.5 или 2, зависит от реализации) и переносит все элементы. Этот один вызов стоит O(n), но случается так редко, что n вставок в сумме стоят O(n): при удвоении копирований 1 + 2 + 4 + ... + n < 2n.
>
> Рост должен быть **мультипликативным**. Рост на фиксированные 100 ячеек даёт O(n²) в сумме.
>
> Где это важно:
>
> - **Чувствительные к latency участки** — одна реаллокация даёт всплеск. Вызывайте `reserve()`, если размер известен.
> - **Инвалидация** — реаллокация инвалидирует все указатели, ссылки и итераторы на элементы.
> - **Move-семантика** — при реаллокации элементы перемещаются, только если move-конструктор объявлен `noexcept` (или тип нельзя копировать); иначе копируются.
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
> **Уточняющий вопрос:** *Поможет ли `reserve` внутри цикла?* — Вызов `reserve(size() + 1)` на каждом шаге вреден: он может вызывать реаллокацию на каждый push и сделать цикл квадратичным.

> [!question]- 3. Что входит в space complexity и что значит «in-place»?
> Считается всё, что алгоритм выделяет **сверх входных данных**, включая стек рекурсии. «In-place» — это O(1) дополнительной памяти, а не просто «изменяет вход».
>
> - Hash map и вспомогательные массивы считаются полным размером.
> - Рекурсия стоит O(глубины): O(log n) на сбалансированном дереве, O(n) на вырожденном.
> - Выходной буфер по соглашению обычно не учитывают, но это надо сказать: «O(n) auxiliary плюс O(n·2ⁿ) на вывод».
> - Quicksort называют in-place, хотя в среднем он тратит O(log n) стека; наивная версия может тратить O(n).
>
> Production gotcha: рекурсивный DFS по графу-цепочке из 10⁵–10⁶ вершин может переполнить стек потока. По умолчанию это часто 8 MB у главного потока в Linux и 1 MB в Windows, а в некоторых thread pool намного меньше. Переходите на явный стек в куче.
>
> **Уточняющий вопрос:** *Рекурсивный inorder traversal — это O(1) памяти?* — Нет, O(высоты). O(1) даёт Morris traversal за счёт временной перестройки указателей.

> [!question]- 4. Как по ограничениям на вход выбрать алгоритм?
> Считайте примерно 10⁸ простых операций в секунду в C++ и найдите наибольшую сложность, которая укладывается при данном n.
>
> | n | Цель | Типичная техника |
> |---|---|---|
> | ≤ 10-12 | O(n!) | перестановки (12! ≈ 4.8·10⁸ уже впритык) |
> | ≤ 20 | O(2ⁿ·n) или O(2ⁿ·n²) | bitmask DP |
> | ≤ 40 | O(2^(n/2)) | meet in the middle |
> | ≤ 500 | O(n³) | Floyd-Warshall, interval DP |
> | ≤ 5 000 | O(n²) | DP по двум последовательностям |
> | ≤ 10⁵-10⁶ | O(n log n) или O(n) | сортировка, heap, sliding window |
> | ≥ 10⁹ | O(log n) или O(1) | binary search по ответу, математика |
>
> Произнесите вслух: «n равно 10⁵, значит O(n²) — это 10¹⁰ операций, слишком медленно; целюсь в O(n log n)».
>
> Другие подсказки: модуль вроде 10⁹+7 намекает на подсчёт; «вернуть все» означает перебор, зависящий от размера вывода; малый второй параметр (k ≤ 10) обычно входит в состояние DP.
>
> Это эвристика. Память, поведение кэша и аллокации могут доминировать: 2²⁰ × 20 int — это уже около 80 MB.

> [!question]- 5. Когда использовать `vector`, `deque` или `list` и что инвалидирует итераторы?
> `vector` — выбор по умолчанию: непрерывная память и cache locality в реальных задачах важнее асимптотики. `deque` — когда нужны O(1) с обоих концов и индексация. `list` — когда нужны стабильные итераторы и splice за O(1).
>
> | Контейнер | Индекс | Вставка в начало | Вставка в конец | Вставка в середину |
> |---|---|---|---|---|
> | `vector` | O(1) | O(n) | O(1) amortized | O(n) |
> | `deque` | O(1) | O(1) | O(1) | O(n) |
> | `list` | O(n) | O(1) | O(1) | O(1) при наличии итератора |
>
> Инвалидация:
>
> - `vector`: реаллокация инвалидирует всё; иначе insert/erase инвалидируют всё начиная с этой позиции.
> - `deque`: вставка на любом конце инвалидирует итераторы, но не ссылки; удаление на конце инвалидирует только удалённое (плюс end-итератор при удалении с конца); операции в середине инвалидируют всё.
> - `list`, `map`, `set`: только удалённый элемент.
> - `unordered_*`: rehash инвалидирует итераторы, ссылки остаются.
>
> **Уточняющий вопрос:** *Почему linked list часто медленный, несмотря на вставку за O(1)?* — Поиск позиции стоит O(n) с cache miss на каждом узле, плюс аллокация на каждый элемент.

> [!question]- 6. `unordered_map` или `map`: как выбрать и какие тут ловушки?
> `unordered_map` — для проверки наличия и подсчёта (expected O(1)). `map` — когда нужен порядок: predecessor/successor, обход диапазона, сортированная итерация (гарантированные O(log n), в распространённых реализациях red-black tree).
>
> Ловушки:
>
> - **`m[key]` вставляет** значение по умолчанию, если ключа нет. Для чтения используйте `find`, `count` или C++20 `contains`.
> - **Worst case — O(n)** на операцию. `std::hash<int>` обычно тождественный, поэтому специально подобранные ключи вызывают коллизии.
> - **`std::lower_bound(s.begin(), s.end(), x)` по `set` работает за O(n)**: итераторы не random-access. Используйте метод `s.lower_bound(x)`.
> - **Малые плотные ключи** (буквы, 0..k): обычный `array` или `vector` лучше обоих.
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

> [!question]- 7. Как устроен binary heap и почему его построение стоит O(n)?
> Heap — это complete binary tree в массиве: родитель `i` — `(i-1)/2`, дети — `2i+1` и `2i+2`. Каждый родитель ≥ детей (max-heap); соседи-братья не упорядочены.
>
> `top` — O(1); `push` делает sift up, `pop` — sift down, обе O(log n). Построение из n элементов через sift down начиная с последнего родителя стоит O(n): половина узлов — листья и ничего не делает, четверть спускается максимум на уровень и так далее; сумма n/2^(h+1)·h сходится к O(n).
>
> `std::priority_queue` — это **max**-heap; с `greater<>` становится min-heap. Decrease-key нет, поэтому кладут дубликаты и пропускают устаревшие.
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
> **Уточняющий вопрос:** *Есть ли способ быстрее для разового top-k в памяти?* — `nth_element`, O(n) в среднем. Heap выигрывает на потоках.

> [!question]- 8. Что возвращают `lower_bound` и `upper_bound` и зачем писать `lo + (hi - lo) / 2`?
> На отсортированном диапазоне `lower_bound(x)` — первый элемент `>= x`, `upper_bound(x)` — первый `> x`. Если такого нет, оба возвращают `end()`. Их разность — количество вхождений `x`.
>
> `(lo + hi) / 2` может переполнить знаковый `int`, когда оба велики, а это undefined behaviour. `lo + (hi - lo) / 2` для неотрицательных индексов переполниться не может.
>
> ```cpp
> // Occurrences of x in a sorted vector. O(log n).
> int countEqual(const vector<int>& a, int x) {
>     auto range = equal_range(a.begin(), a.end(), x);
>     return (int)(range.second - range.first);
> }
> ```
>
> Производные запросы: последний элемент `< x` — это `lower_bound - 1`; последний `<= x` — `upper_bound - 1`. Сначала проверьте, что вы не на `begin()`.
>
> Диапазон должен быть упорядочен **тем же компаратором**, которым вы ищете. Для убывающего массива нужен `greater<>{}`; без него получите мусор без всякой ошибки.

> [!question]- 9. За какими ошибками переполнения и знаковости вы следите в C++?
> Переполнение знакового типа — undefined behaviour, а не заворачивание; `int` заканчивается около 2.1·10⁹.
>
> - Сумма 10⁵ значений по 10⁵ равна 10¹⁰: нужен `long long`.
> - `accumulate(begin, end, 0)` суммирует в `int`; передавайте `0LL`.
> - `long long p = a * b;` с операндами `int` переполняется **до** расширения; приведите один операнд.
> - `v.size() - 1` на пустом vector — огромное беззнаковое число; `for (size_t i = n - 1; i >= 0; --i)` не завершается никогда.
> - `abs(INT_MIN)` не определён.
> - `%` может давать отрицательный результат: нормализуйте через `((x % m) + m) % m`.
>
> ```cpp
> long long safeProduct(int a, int b) { return 1LL * a * b; }
>
> long long safeSum(const vector<int>& v) { return accumulate(v.begin(), v.end(), 0LL); }
> ```
>
> На практике собирайте тесты с `-Wall -Wextra -fsanitize=address,undefined`; UBSan покажет переполнение с точной строкой.

## Основы

> [!question]- 10. Сформулируйте Master Theorem и приведите пример, где она неприменима.
> Для `T(n) = a·T(n/b) + f(n)` сравнивают `f(n)` с `n^(log_b a)` — стоимостью листьев.
>
> | Случай | Условие | Результат |
> |---|---|---|
> | Доминируют листья | f полиномиально меньше | Θ(n^(log_b a)) |
> | Баланс | f = Θ(n^(log_b a)·log^k n), k ≥ 0 | Θ(n^(log_b a)·log^(k+1) n) |
> | Доминирует корень | f полиномиально больше (плюс regularity) | Θ(f(n)) |
>
> Примеры: binary search `T(n/2)+O(1)` даёт Θ(log n); merge sort `2T(n/2)+O(n)` — Θ(n log n); обход дерева `2T(n/2)+O(1)` — Θ(n); Karatsuba `3T(n/2)+O(n)` — Θ(n^1.585).
>
> Теорема **не** применима к неравным разбиениям и рекуррентам с вычитанием: median of medians `T(n/5)+T(7n/10)+O(n)` — это Θ(n) (доли в сумме меньше 1), `T(n-1)+O(n)` — Θ(n²), наивный Fibonacci — Θ(φⁿ). Используйте recursion tree или разворачивание.
>
> Для memoized-рекурсии всё это не нужно: стоимость = число различных состояний × работа на состояние.

> [!question]- 11. Сравните quicksort, mergesort и heapsort. Что делает `std::sort` и почему сортировки сравнениями не быстрее n log n?
> | | Average | Worst | Доп. память | Stable |
> |---|---|---|---|---|
> | Quicksort | O(n log n) | O(n²) | O(log n) стек | нет |
> | Mergesort | O(n log n) | O(n log n) | O(n) | да |
> | Heapsort | O(n log n) | O(n log n) | O(1) | нет |
> | Insertion | O(n²), O(n) на почти отсортированных | O(n²) | O(1) | да |
>
> `std::sort` — это introsort: quicksort, heapsort при слишком глубокой рекурсии, insertion sort на малых отрезках. O(n log n) в worst case, не stable. `std::stable_sort` — merge sort, который деградирует до O(n log² n), если не смог выделить буфер.
>
> Нижняя граница: сортировка сравнениями — это бинарное дерево решений минимум с n! листьями, по одному на перестановку, значит высота не меньше log₂(n!) = Θ(n log n).
>
> Mergesort выбирают ради stability, для linked list и внешней сортировки; heapsort — ради жёсткой границы без доп. памяти. В памяти quicksort обычно быстрее всех благодаря locality.
>
> **Уточняющий вопрос:** *Зачем нужна stability?* — Для сортировки по нескольким ключам: сначала по вторичному, затем stable-сортировка по первичному.

> [!question]- 12. Когда можно сортировать быстрее O(n log n)?
> Когда используется структура ключей, а не только сравнения.
>
> | Сортировка | Время | Требуется |
> |---|---|---|
> | Counting | O(n + k) | целые ключи в малом диапазоне [0, k) |
> | Radix (LSD) | O(d·(n + b)) | ключи фиксированной ширины, d разрядов по основанию b; stable внутренняя сортировка |
> | Bucket | O(n) в среднем, O(n²) worst | примерно равномерное распределение |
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
> Фразы-триггеры: «возраст 0-120», «баллы 0-100», «строчные буквы». Ловушка: десять значений из [0, 10⁹) потребуют миллиард счётчиков.
>
> **Уточняющий вопрос:** *Почему внутренний проход radix sort обязан быть stable?* — Старшие разряды должны сохранять при равенстве порядок, заданный младшими.

> [!question]- 13. Как найти k-й по величине элемент и чем плох компаратор с `>=`?
> Варианты: полная сортировка O(n log n); min-heap размера k, O(n log k), работает на потоках; quickselect, O(n) в среднем. `std::nth_element` — библиотечный selection-алгоритм: ставит k-й элемент на место, всё «раньше» него оказывается слева.
>
> ```cpp
> // 1-based k. O(n) on average. Takes a copy, so the caller's data is unchanged.
> int kthLargest(vector<int> a, int k) {
>     nth_element(a.begin(), a.begin() + (k - 1), a.end(), greater<int>());
>     return a[k - 1];
> }
> ```
>
> Компаратор сортировки должен задавать **strict weak ordering**: `cmp(a, a)` равно false, а порядок и «эквивалентность» транзитивны. `>=` или `<=` возвращают true для равных элементов — это undefined behaviour. На практике `std::sort` может выйти за массив и упасть, обычно только на больших входах с дубликатами, так что маленькие тесты проходят.
>
> **Уточняющий вопрос:** *`partial_sort` или `nth_element`?* — `partial_sort` возвращает top k **по порядку** за O(n log k); `nth_element` только разбивает массив.

> [!question]- 14. Напишите binary search, которому можно доверять. Как работать с rotated sorted array?
> Воспринимайте binary search как поиск первого `true` у монотонного предиката `F F F T T T`. Диапазон полуоткрытый: ответ всегда в `[lo, hi]`, `mid` сохраняется при true и отбрасывается при false.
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
> Чтобы искать target в повёрнутом массиве: на каждом шаге одна половина отсортирована; проверьте, лежит ли target в ней, и отбросьте другую. С дубликатами случай `a[lo] == a[mid] == a[hi]` не даёт информации, поэтому worst case — O(n). Спросите, различны ли значения.
>
> Тестируйте на 0, 1 и 2 элементах. Бесконечные циклы возникают из `lo = mid` при делении с округлением вниз.

> [!question]- 15. Что такое «binary search по ответу»? Найдите минимальную грузоподъёмность корабля на D дней.
> Когда нужно минимальное подходящее значение и из «x подходит» следует «x+1 подходит», ищут само значение binary search и пишут проверку выполнимости. Триггеры: «minimize the maximum», «наименьшая вместимость/скорость, при которой».
>
> Сначала проговорите монотонность: корабль побольше всегда может повторить расписание меньшего. Затем задайте границы: `lo` = самый тяжёлый груз, `hi` = суммарный вес.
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
> Для весов 1..10 и 5 дней ответ 15.
>
> Та же форма: split array largest sum, задачи про скорость поедания. Для «maximize the minimum» предикат имеет вид `T T F F`: инвертируйте его, найдите первый true и вычтите один.

> [!question]- 16. Объясните fast и slow pointers. Как найти начало цикла в linked list?
> Один указатель двигается на шаг, другой на два. Если цикл есть, они обязательно встретятся; если нет, быстрый дойдёт до null. O(n) времени, O(1) памяти.
>
> Начало цикла: пусть хвост до цикла имеет длину a, а точка встречи — на b шагов внутри цикла длиной c. Slow прошёл a+b, fast — 2(a+b), и разность a+b кратна c. Значит a ≡ -b (mod c): указатели из головы и из точки встречи, идущие по одному шагу, встретятся в начале цикла.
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
> Фиктивный головной узел (dummy head) убирает большинство крайних случаев в задачах на вставку/удаление/слияние.

> [!question]- 17. Объясните sliding window переменного размера. Когда он не работает?
> Расширяем правую границу, сужаем левую, пока окно некорректно, запоминаем лучшее. Каждый индекс входит и выходит не более одного раза, поэтому O(n), несмотря на вложенный цикл.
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
> Проверьте на `"abba"`: без `max` указатель `left` уедет назад и получится 3 вместо 2.
>
> | Вопрос | Сужаем, пока | Фиксируем |
> |---|---|---|
> | самый длинный с свойством P | P ложно | после сужения |
> | самый короткий с свойством P | P истинно | внутри цикла |
> | количество ровно с K | — | atMost(K) − atMost(K−1) |
>
> Нужна монотонность: при росте окна «чего-то» становится только больше. «Сумма ≥ target» с **отрицательными числами** это ломает. Используйте prefix sums с monotonic deque (кратчайший подмассив) или map.

> [!question]- 18. Что такое monotonic stack или deque и где они применяются?
> Стек или deque, значения в которых остаются упорядоченными, потому что вы выкидываете всё, что новый элемент «перекрывает». Каждый индекс кладётся и извлекается не более раза: O(n) в сумме.
>
> **Stack** отвечает на «следующий/предыдущий больший или меньший» (daily temperatures, прямоугольник в гистограмме). **Deque** отвечает на «max/min каждого окна»: сзади уходят перекрытые значения, спереди — просроченные.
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
> Храните индексы, а не значения, чтобы понимать, когда элемент вышел из окна.
>
> **Уточняющий вопрос:** *Альтернатива?* — `multiset` даёт O(n log k) в несколько строк; подойдёт и heap с lazy deletion.

> [!question]- 19. Как посчитать подмассивы с суммой k, в том числе при отрицательных числах?
> Prefix sums. Подмассив `(i, j]` имеет сумму k ровно когда `prefix[j] - prefix[i] == k`, поэтому для каждого j считаем более ранние префиксы, равные `prefix[j] - k`.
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
> - Начальное `{0,1}` учитывает подмассивы, начинающиеся с индекса 0.
> - Сначала запрос, потом вставка, иначе при k = 0 посчитаются пустые подмассивы.
> - `find` не вставляет ключи при поиске.
>
> Родственные инструменты: обычный prefix-массив для статических сумм на отрезке за O(1); **difference array** для множества offline-обновлений диапазонов (`d[l] += v; d[r+1] -= v`, затем один проход префиксов). Если обновления и запросы чередуются — Fenwick tree.

> [!question]- 20. Опишите шаблон backtracking и сложность subsets, combinations и permutations.
> Backtracking — это DFS по дереву решений: выбрали, ушли в рекурсию, отменили выбор. Отмена должна точно зеркалить выбор.
>
> | Форма | Цикл | Рекурсия с | Записываем | Время |
> |---|---|---|---|---|
> | Subsets | от `start` | i+1 | в каждом узле | O(n·2ⁿ) |
> | Combinations C(n,k) | от `start` | i+1 | при размере k | O(k·C(n,k)) |
> | Permutations | все, кроме занятых | depth+1 | в листьях | O(n·n!) |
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
> Лишний множитель n — это стоимость копирования каждого результата.
>
> Отсечения: остановиться, когда оставшихся элементов не хватает (`i <= n - need + 1`), делать `break` в отсортированных кандидатах, как только один превысил остаток, держать O(1)-маски занятости (N-Queens: столбец, `r+c`, `r-c+n-1`). Pruning сокращает реальное время, а не worst-case оценку.
>
> **Уточняющий вопрос:** *«Сколько способов» вместо «перечислить все»?* — Обычно это DP, а не backtracking.

> [!question]- 21. Как избежать дубликатов в результатах, если во входе есть повторяющиеся значения?
> Сначала отсортировать, чтобы равные значения стояли рядом, затем использовать каждое значение только раз **на одной позиции решения**.
>
> - Subsets/combinations: пропускать, если `i > start && a[i] == a[i-1]`. Именно `i > start`, а не `i > 0`: первая копия на этой глубине разрешена, поэтому `[1,1]` всё равно получится.
> - Permutations: пропускать, если `i > 0 && a[i] == a[i-1] && !used[i-1]`. Это заставляет брать равные копии слева направо.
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
> Складывать в `set` тоже работает, но обходит всё дублированное дерево; предлагайте это только как запасной вариант.

> [!question]- 22. Как распознать DP-задачу и как вывести решение?
> Для DP нужны **optimal substructure** (лучший ответ собирается из лучших ответов подзадач) и **overlapping subproblems** (одни и те же подзадачи повторяются). Без перекрытия это divide and conquer. Longest simple path в произвольном графе — классический пример отсутствия substructure.
>
> Вывод:
>
> 1. Какое решение принимается на каждом шаге?
> 2. Какой минимум информации о прошлом нужен будущему? Это и есть состояние.
> 3. Проговорите его предложением: «`dp[i]` = лучшее значение по первым i домам».
> 4. Переход, базовые случаи, порядок вычисления.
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
> Top-down быстрее всего вывести, он считает только достижимые состояния, но рискует переполнить стек. Bottom-up быстрее и позволяет rolling array, при котором теряется восстановление выборов.
>
> Gotcha: sentinel в memo должен быть невозможным ответом; `0` в роли «не вычислено» ломается, когда 0 — допустимый ответ.

> [!question]- 23. Чем в коде различаются 0/1 knapsack и unbounded knapsack?
> Одним направлением цикла. Состояние: `dp[w]` = лучшая ценность при суммарном весе ≤ w.
>
> - **0/1** (каждый предмет один раз): вместимость обходят **по убыванию**, чтобы `dp[w - wt]` ещё хранил значение без этого предмета.
> - **Unbounded** (копий сколько угодно): **по возрастанию**, чтобы `dp[w - wt]` мог уже включать этот предмет.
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
> O(n·W) — **pseudo-polynomial**: W экспоненциально от числа бит, так что это не противоречит NP-трудности.
>
> **Уточняющий вопрос:** *Какие предметы выбраны?* — Хранить 2-D таблицу и идти назад: если `dp[i][w] != dp[i-1][w]`, предмет i взят. 1-D версия эту информацию теряет.

> [!question]- 24. Coin change: минимум монет, число комбинаций, число перестановок. Что меняется?
> Для минимума порядок циклов не важен. Для подсчёта важен: если монеты **снаружи**, каждый номинал обрабатывается один раз и считаются комбинации; если **снаружи** сумма, любая монета может быть последней и считаются упорядоченные последовательности.
>
> Для монет {1,2} и суммы 3: 2 комбинации, 3 перестановки.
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
> Поменяйте два цикла во второй функции местами, чтобы считать перестановки.
>
> **Уточняющий вопрос:** *Почему не greedy?* — Монеты {1,3,4}, сумма 6: greedy даёт 4+1+1, оптимум 3+3.

> [!question]- 25. Когда использовать BFS, а когда DFS? Какой самый частый баг в BFS?
> BFS обходит по расстоянию, поэтому даёт **кратчайшие пути в невзвешенном графе**: минимум переходов, level order, моделирование распространения. DFS идёт вглубь и раскрывает структуру: циклы, topological order, SCC, мосты, backtracking. Оба O(V+E). Память BFS пропорциональна ширине фронта, DFS — глубине.
>
> Баг: помечать вершину посещённой при **извлечении** из очереди, а не при **добавлении**. Тогда одна вершина попадает в очередь много раз.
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
> Если положить все источники с расстоянием 0, задача «ближайший X для каждой клетки» решается за один проход вместо BFS из каждого источника.
>
> **Уточняющий вопрос:** *А сетки?* — Это неявные графы; списки смежности строить не нужно.

> [!question]- 26. Как сделать topological sort и найти цикл в ориентированном графе?
> Алгоритм Кана: раз за разом берём вершину с in-degree 0 и убираем её рёбра. Если выдано меньше n вершин, остальные лежат на цикле или ниже него, значит цикл есть.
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
> Вариант через DFS использует три цвета: не посещена, в текущем стеке, завершена. Ребро в вершину из стека — это back edge, то есть цикл; обратный post-order даёт топологический порядок. Двух состояний мало: DAG 1→2, 1→3, 2→3 был бы объявлен циклическим.
>
> Для лексикографически наименьшего порядка вместо очереди берут min-heap: O((V+E) log V).

> [!question]- 27. Как работает union-find и чего он не умеет?
> Каждое множество — дерево с корнем-представителем. `find` идёт к корню и укорачивает путь; `unite` подвешивает меньшее дерево под большее. С **обеими** оптимизациями (path compression и union by size/rank) операции amortized O(α(n)), то есть практически константа. Любая одна из них даёт O(log n).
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
> Применения: инкрементальная связность, подсчёт компонент, Kruskal, поиск цикла в **неориентированном** графе.
>
> Он не умеет разделять множества. Для удаления рёбер обрабатывают запросы offline в обратном порядке либо берут rollback DSU (без path compression) или структуру dynamic connectivity.

> [!question]- 28. Назовите обходы дерева и напишите итеративный inorder.
> | Обход | Порядок | Для чего |
> |---|---|---|
> | Preorder | узел, левый, правый | сериализация, копирование |
> | Inorder | левый, узел, правый | отсортированный вывод BST |
> | Postorder | левый, правый, узел | агрегация, удаление |
> | Level order | по глубине (BFS) | ответы по уровням, минимальная глубина |
>
> Все за O(n) времени; обходам в глубину нужно O(h) памяти.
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
> Итеративный preorder кладёт правого ребёнка раньше левого. Изящный итеративный postorder: «узел, правый, левый», затем reverse.
>
> **Уточняющий вопрос:** *А за O(1) памяти?* — Morris traversal: правый указатель inorder-предшественника временно направляется на текущий узел и убирается на обратном пути. O(n) времени, но он изменяет дерево, небезопасен при параллельном чтении и не должен прерываться на середине.

> [!question]- 29. Как проверить, что дерево — BST, и как удалить узел?
> Сравнивать узел только с детьми неверно: значение глубоко в правом поддереве всё равно может быть меньше корня. Передавайте вниз допустимый открытый интервал или проверяйте, что inorder строго возрастает.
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
> Границы `long long` важны: с `INT_MIN`/`INT_MAX` узел с крайним значением будет отвергнут.
>
> Удаление — три случая:
>
> - **Лист** — просто удалить.
> - **Один ребёнок** — поставить ребёнка на его место.
> - **Два ребёнка** — скопировать в узел inorder successor (самый левый в правом поддереве), затем удалить successor, у которого нет левого ребёнка.
>
> Все операции O(h): O(log n) в сбалансированном, O(n) после вставки отсортированных данных в обычный BST.
>
> **Уточняющий вопрос:** *LCA в BST?* — Спускаемся, пока оба значения по одну сторону; первая точка расхождения и есть ответ, O(h) времени, O(1) памяти.

> [!question]- 30. Когда trie лучше hash set строк? Напишите insert и подсчёт по префиксу.
> Hash set делает точный поиск за O(L), он меньше и проще. Trie выигрывает, когда используются **общие префиксы**: запросы по префиксу, autocomplete, упорядоченный перебор, отсечения в поиске слов на сетке, maximum XOR через binary trie.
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
> Индексы в vector избавляют от ручного управления памятью. Цена — память: 26 слотов на узел; для большого разреженного алфавита используйте map в узле.
>
> Для точного поиска добавьте ещё флаг конца слова.

> [!question]- 31. Какие битовые приёмы нужно знать? Найдите два числа, встречающиеся по разу, когда остальные — дважды.
> | Задача | Выражение |
> |---|---|
> | Проверить / установить / сбросить бит i | `x>>i & 1`, `x \| (1u<<i)`, `x & ~(1u<<i)` |
> | Младший установленный бит | `x & -x` |
> | Сбросить младший установленный бит | `x & (x-1)` |
> | Степень двойки | `x > 0 && (x & (x-1)) == 0` |
>
> XOR уничтожает пары: `x^x = 0`, `x^0 = x`, порядок не важен. XOR всех элементов даёт `a^b`; любой его установленный бит разделяет a и b.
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
> Ловушки: `__builtin_ctz(0)` и `__builtin_clz(0)` не определены; сдвиг на ≥ ширины типа не определён; `1 << 40` неверно, даже если присваивается в `long long`, пишите `1LL << 40`. `1 << 31` в 32-битном `int` до C++20 был непереносим (undefined или implementation-defined в зависимости от ревизии), а в C++20 даёт `INT_MIN`: используйте `1u`.

> [!question]- 32. Какую математику надо уметь кодить: GCD, модульная арифметика, простые числа?
> GCD по Евклиду — O(log min(a,b)); в C++17 есть `std::gcd` и `std::lcm`. Для LCM сначала делите: `a / gcd(a,b) * b`.
>
> Правила по модулю: сложение, вычитание и умножение можно редуцировать на каждом шаге; после вычитания прибавьте `m` перед `%`. Для **деления** нужен обратный по модулю: для простого m это `b^(m-2)` по Ферма (b не делится на m); иначе расширенный алгоритм Евклида, которому нужно gcd(b,m) = 1.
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
> Проверка одного числа на простоту — пробное деление до √n. 20! — наибольший факториал, помещающийся в знаковые 64 бита.

## Глубже

> [!question]- 33. Как работает Dijkstra и почему он может ошибаться на отрицательных рёбрах?
> Раз за разом берём незавершённую вершину с наименьшим предварительным расстоянием и релаксируем её рёбра. При неотрицательных весах никакой более поздний путь её не улучшит, поэтому она финальна. С binary heap: O((V+E) log V).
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
> Отрицательные рёбра ломают финальность. Пусть A→B = 5, A→C = 2, B→C = −4, C→D = 1. Классический Dijkstra финализирует C со значением 2 и D со значением 3 раньше, чем увидит, что C на самом деле 1, а значит D должно быть 2.
>
> Нюанс: в ленивой версии выше нет visited set, поэтому она заново положит C и в итоге получит верные значения, если нет отрицательных циклов, но потеряет оценку сложности (может стать экспоненциальной). Используйте Bellman-Ford.

> [!question]- 34. Когда использовать Bellman-Ford или Floyd-Warshall?
> **Bellman-Ford**: из одной вершины при отрицательных рёбрах; O(V·E). После V−1 раундов все кратчайшие пути (не более V−1 рёбер) найдены; улучшение в раунде V означает отрицательный цикл.
>
> **Floyd-Warshall**: все пары, O(V³) времени, O(V²) памяти, практично примерно до V = 500.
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
> Отрицательные циклы видны как `d[i][i] < 0`, но значения могут разрастись, поэтому при их возможности останавливайтесь раньше. Запуск из источника пропускает недостижимые циклы; чтобы найти любые, инициализируйте все расстояния нулями. Все пары в разреженном графе с отрицательными весами — алгоритм Johnson.

> [!question]- 35. Сравните Kruskal и Prim. Почему greedy корректен для MST?
> Оба опираются на **cut property**: для любого разбиения вершин на две части самое лёгкое пересекающее ребро входит в некоторый MST.
>
> | | Kruskal | Prim |
> |---|---|---|
> | Идея | отсортировать рёбра, добавлять, если соединяет две компоненты | растить одно дерево самым дешёвым выходящим ребром |
> | Структура | union-find | priority queue или массив |
> | Время | O(E log E) | O(E log V) с heap, O(V²) с массивом |
> | Лучше для | разреженных графов, списка рёбер | плотных графов |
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
> Для точек на плоскости граф полный (E ≈ V²/2), поэтому Prim за O(V²) лучше сортировки всех рёбер.
>
> При равных весах MST может быть не единственным, но суммарный вес один. Kruskal на несвязном графе естественно даёт остовный лес.

> [!question]- 36. Что такое SCC, мосты и точки сочленения и как их найти?
> **Strongly connected component** — максимальное множество взаимно достижимых вершин ориентированного графа. **Bridge** — ребро, а **articulation point** — вершина, удаление которых разрывает неориентированный граф сильнее: single points of failure.
>
> Всё строится на времени входа DFS `tin` и `low` — самом раннем времени, достижимом из поддерева не более чем по одному back edge. Tarjan для SCC держит стек вершин; `low[u] == tin[u]` отмечает корень. Kosaraju делает два прохода DFS, второй по транспонированному графу. Всё за O(V+E).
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
> Запускайте из каждой непосещённой вершины. Пропуск по id ребра корректно обрабатывает кратные рёбра.
>
> Articulation: некорневая u с ребёнком, у которого `low[v] >= tin[u]`, или корень с двумя и более детьми в DFS.
>
> **Уточняющий вопрос:** *Зачем нужны SCC?* — После их стягивания получается DAG, на котором можно делать DP или topological sort.

> [!question]- 37. Чем 0-1 BFS и A* улучшают Dijkstra?
> **0-1 BFS**: при весах только 0 или 1 берут deque: push front для 0, push back для 1. Deque остаётся упорядоченным по расстоянию без heap: O(V+E).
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
> **A\*** упорядочивает очередь по `g(n) + h(n)`, где h оценивает оставшуюся стоимость, чтобы дойти до одной цели, раскрывая меньше вершин.
>
> - **Admissible** (никогда не переоценивает): результат оптимален при условии, что вершины можно открывать повторно.
> - **Consistent** (`h(u) ≤ w(u,v) + h(v)`, h(goal)=0): каждая вершина раскрывается один раз.
> - h = 0 — это Dijkstra; переоценка быстрее, но может дать неоптимальный путь.
>
> Эвристики для сеток: Manhattan при 4 направлениях, Chebyshev при 8 с единичной стоимостью диагонали.

> [!question]- 38. Объясните longest increasing subsequence за O(n log n).
> Храним `tails[k]` = наименьшее возможное последнее значение возрастающей подпоследовательности длины k+1. Массив всегда отсортирован, поэтому для нового x место ищется binary search: заменить первый tail `>= x` или добавить в конец. Длина `tails` — это ответ.
>
> `tails` — **не** сама подпоследовательность. Для восстановления запоминают предков:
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
> Для **неубывающей** используйте `upper_bound`. Простое DP за O(n²): `dp[i] = 1 + max dp[j]` по `j < i`, `a[j] < a[i]`.
>
> Замаскированные варианты: вложенные конверты (ширина по возрастанию, высота по убыванию при равной ширине), самая длинная цепочка пар, минимум удалений до отсортированности.

> [!question]- 39. Объясните edit distance и LCS. Сколько им нужно памяти?
> Обе задачи — DP по префиксам двух последовательностей: `dp[i][j]` относится к `a[0..i)` и `b[0..j)`.
>
> - LCS: при совпадении `dp[i-1][j-1] + 1`, иначе `max(dp[i-1][j], dp[i][j-1])`.
> - Edit distance: при совпадении `dp[i-1][j-1]`, иначе `1 + min(replace = диагональ, delete = сверху, insert = слева)`.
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
> Передавайте более короткую строку как `b`, чтобы получить O(min(n,m)) памяти. Rolling rows теряют скрипт правок; храните полную таблицу или используйте divide and conquer Хиршберга с линейной памятью.
>
> Родственное: longest palindromic subsequence — это LCS(s, reverse s); longest common **substring** при несовпадении сбрасывается в 0.

> [!question]- 40. Что такое interval DP? Решите «burst balloons».
> Состояние — отрезок `[l, r]`, переход выбирает точку разбиения, считают по возрастанию длины, чтобы меньшие отрезки были готовы. Примеры: matrix chain multiplication, объединение камней, разбиение на палиндромы.
>
> Burst balloons: лопнув шар, получаем произведение его и текущих соседей. Если выбирать шар, лопающийся **первым**, половины зависят друг от друга. Выбирайте **последний** в открытом интервале (l, r): тогда его соседи — ровно l и r, и половины независимы.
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
> Обычный потолок — n около 500.
>
> **Уточняющий вопрос:** *Почему обход по длине, а не по l?* — Все зависимости — это более короткие отрезки, поэтому порядок по длине является топологическим.

> [!question]- 41. Когда использовать bitmask DP? Решите задачу о назначениях и назовите сложность TSP.
> Когда n порядка 20 или меньше, а состояние — «какие элементы уже использованы». Обход масок по возрастанию — корректный порядок, так как переходы только добавляют биты.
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
> Для TSP нужен ещё текущий город: `dp[mask][i]`, O(2ⁿ·n²) времени, O(2ⁿ·n) памяти. При n = 20 это около 4·10⁸ операций и 21 миллион ячеек, так что реальным ограничением часто становится память.
>
> Разбиение на группы перебирает подмаски: `for (s = m; s; s = (s-1) & m)`. По всем маскам это O(3ⁿ), применимо до n ≈ 16.
>
> **Уточняющий вопрос:** *Что лучше для больших задач о назначениях?* — Венгерский алгоритм, O(n³).

> [!question]- 42. Что такое digit DP? Посчитайте числа до X без двух одинаковых соседних цифр.
> Считает числа в диапазоне со свойством на уровне цифр, не перебирая их: `count(R) - count(L-1)`. Цифры строятся слева направо, состояние: позиция, **tight** (пока равны префиксу X), **started** (прошли ведущие нули) плюс состояние задачи.
>
> Повторяются только свободные состояния (не tight, уже started), поэтому кэшируются только они.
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
> Стоимость O(цифры × состояния × 10). Классические баги: считать ведущие нули настоящими цифрами и забыть, что путь из одних нулей означает число 0.

> [!question]- 43. Prefix sums, sparse table, Fenwick tree или segment tree: как выбрать?
> | Нужно | Структура | Построение | Запрос | Обновление |
> |---|---|---|---|---|
> | статические суммы | prefix sums | O(n) | O(1) | O(n) перестройка |
> | статические min/max/gcd | sparse table | O(n log n) | O(1) | нет |
> | точечное обновление + суммы | Fenwick | O(n) | O(log n) | O(log n) |
> | любая ассоциативная операция | segment tree | O(n) | O(log n) | O(log n) |
> | обновление диапазона + запрос диапазона | lazy segment tree | O(n) | O(log n) | O(log n) |
>
> Sparse table отвечает двумя **перекрывающимися** блоками, поэтому операция должна быть идемпотентной; сумма такой не является. Fenwick считает отрезок вычитанием префиксов, поэтому подходит обратимым операциям; для общего range min с обновлениями нужен segment tree.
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
> Типичное применение Fenwick: подсчёт инверсий после сжатия координат.
>
> При n и q около 2000 перебор надёжнее всего этого.

> [!question]- 44. Как работает lazy propagation в segment tree?
> Обновление диапазона останавливается на узлах, целиком лежащих в диапазоне: обновляет их агрегат и записывает **отложенное** изменение для детей. Оно проталкивается вниз, только когда более поздней операции нужно спуститься глубже, поэтому и update, и query остаются O(log n).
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
> Для такой рекурсивной раскладки выделяйте 4n, а не 2n. Range **assign** требует флага «есть отложенное значение», а смешивание assign с add — заданного порядка композиции. Запрос изменяет дерево, поэтому параллельные читатели небезопасны.

> [!question]- 45. Как найти lowest common ancestor? Объясните binary lifting.
> | Метод | Препроцессинг | Запрос | Когда |
> |---|---|---|---|
> | Рекурсивное расхождение | нет | O(n) | один запрос |
> | Указатели на родителя | O(n) | O(h) | просто, мало запросов |
> | Binary lifting | O(n log n) | O(log n) | много запросов |
> | Euler tour + sparse table | O(n log n) | O(1) | преобладают запросы |
> | Tarjan offline | почти линейно в сумме | - | все запросы известны |
>
> Binary lifting хранит 2^k-го предка каждой вершины. Поднимаем более глубокую до равной глубины, затем прыгаем обеими, пока предки **различаются**.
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
> Расстояние между вершинами: `depth[a] + depth[b] - 2*depth[lca]`. Для произвольного дерева заполняйте вершины в порядке BFS.

> [!question]- 46. Что такое паттерн tree DP «вернуть одно значение, записать другое»?
> В post-order каждый узел возвращает родителю то, что родитель может **продлить** (одну ветку вниз), а в глобальный максимум пишет то, что **заканчивается** в этом узле (возможно, обе ветки).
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
> Тот же шаблон даёт диаметр (вернуть высоту, записать левую + правую) и проверку сбалансированности (вернуть высоту или −1, избегая O(n²) «вызывать height в каждом узле»).
>
> Когда у узла есть выбор, возвращают кортеж: «house robber на дереве» возвращает {лучшее, если ограбить, лучшее, если пропустить}.
>
> Для ответа при **каждом** корне используйте rerooting: два прохода, O(n). Для очень глубоких деревьев замените рекурсию явным порядком.

> [!question]- 47. AVL и red-black: что они гарантируют и почему `std::map` обычно red-black?
> Оба держат высоту O(log n) и не дают обычному BST выродиться в список.
>
> | | AVL | Red-black |
> |---|---|---|
> | Инвариант | высоты поддеревьев различаются на ≤ 1 | нет двух красных подряд; равное число чёрных на каждом пути |
> | Граница высоты | около 1.44 log₂ n | 2 log₂(n+1) |
> | Поиск | чуть быстрее | чуть медленнее |
> | Повороты при вставке | не более 2 | не более 2 |
> | Повороты при удалении | до O(log n) | не более 3 |
>
> Red-black меньше перестраивается при записи, поэтому распространённые реализации `std::map`/`std::set` используют именно его. Сам стандарт требует только сложность, а не структуру.
>
> Что ещё стоит назвать: B/B+ trees (большой fan-out, минимум дискового I/O: индексы БД), treap и skip list (рандомизированные, expected O(log n); skip list проще сделать конкурентным), splay tree (amortized).
>
> Практический момент: каждый узел `map` — это аллокация, а каждый уровень — вероятный cache miss. Для статических данных отсортированный `vector` с `lower_bound` обычно в разы быстрее при той же асимптотике.
>
> **Уточняющий вопрос:** *Когда всё же нужен `map`?* — Упорядоченный доступ вместе с частыми изменениями и стабильными итераторами.

> [!question]- 48. Объясните KMP и failure function.
> `pi[i]` — длина самого длинного собственного префикса `p[0..i]`, который является и его суффиксом (самый длинный border). После несовпадения KMP откатывается на эту длину, а не начинает заново, так что индекс в тексте не идёт назад: O(n+m).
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
> Линейность: k растёт не более чем на один за символ, поэтому откатов в сумме не больше n.
>
> Бонус: наименьший период равен `m - pi[m-1]`; строка целиком состоит из повторов, если m делится на него и он меньше m.
>
> **Z-function** (общий префикс s с каждым суффиксом) решает те же задачи и часто проще выводится, но KMP работает на потоке.

> [!question]- 49. Как работает rolling hash и чем опасны коллизии?
> Строка рассматривается как число по основанию B по модулю M. Сдвиг окна убирает старший член и добавляет новый: O(1) на сдвиг. С prefix hashes любые две подстроки сравниваются за O(1).
>
> - Модуль около 10⁹ слишком мал: среди 10⁵ разных строк коллизия вероятна (birthday bound). Берите 2⁶¹−1 или два модуля.
> - Переполнение по модулю 2⁶⁴ ломается входами Thue-Morse при любом основании.
> - Выбирайте основание случайно против adversarial-входа и проверяйте совпадения, когда нужна точность.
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
> Сравнивать хэши можно, только если оба построены с одним основанием. Поиск Rabin-Karp — expected O(n+m), worst case O(n·m) с проверкой. Он хорош для множества шаблонов одной длины и 2-D matching.

> [!question]- 50. Как найти самую длинную палиндромную подстроку? Объясните Manacher.
> Расширяться из каждого из 2n−1 центров (символы и промежутки): O(n²) времени, O(1) памяти — ожидаемый ответ. Если забыть чётные центры, `"abba"` не найдётся.
>
> Manacher работает за O(n). Вставляем разделители, чтобы каждый палиндром имел нечётную длину. Храним самый правый найденный палиндром; позиция внутри него стартует с радиуса своего зеркала, обрезанного по границе. Сравниваются только символы за границей, а она никогда не идёт назад.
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
> Радиус в преобразованной строке равен длине палиндрома в исходной.
>
> DP-таблица `isPal[i][j]` требует O(n²) памяти и нужна, только если нужны отметки для всех подстрок, например для разбиения.

> [!question]- 51. Как доказать корректность greedy-алгоритма?
> Greedy-выбор никогда не пересматривается, поэтому тесты не доказательство. Покажите **greedy-choice property** (какой-то оптимум содержит первый выбор) и **optimal substructure**.
>
> - **Exchange argument** — берём любое оптимальное решение, подменяем на greedy-выбор без ухудшения, повторяем.
> - **Stays ahead** — по индукции: после k шагов прогресс greedy не хуже любого другого.
> - **Структура** — cut property для MST; matroids (hereditary плюс exchange axiom), где greedy по весу оптимален при любых неотрицательных весах.
>
> Interval scheduling: берём самое раннее **окончание**. Первый интервал оптимального решения кончается не раньше, значит замена его на наш не создаёт конфликтов. У «раннего начала» и «кратчайшей длительности» есть маленькие контрпримеры.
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
> Прежде чем доказывать, минуту атакуйте алгоритм: один привлекательный элемент, блокирующий два скромных. 0/1 knapsack нарушает exchange axiom именно так; fractional knapsack по удельной ценности корректен.
>
> Спросите, пересекаются ли касающиеся интервалы: от этого зависит `>=` или `>`.

> [!question]- 52. Что означают memory orderings в C++ и что такое compare-and-swap?
> | Ordering | Гарантия | Применение |
> |---|---|---|
> | `relaxed` | только атомарность | счётчики статистики |
> | `release` (store) | предыдущие записи публикуются | флаг producer |
> | `acquire` (load) | видит то, что опубликовал соответствующий release | флаг consumer |
> | `acq_rel` | и то и другое на read-modify-write | декремент reference count |
> | `seq_cst` | плюс единый глобальный порядок | по умолчанию |
>
> Acquire load, прочитавший значение из release store, создаёт happens-before, поэтому обычные данные, записанные до store, можно безопасно читать. С `relaxed` это data race.
>
> CAS записывает новое значение, только если текущее всё ещё то, что вы прочитали; при неудаче обновляет ожидаемое значение, и вы повторяете.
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
> `weak` может ложно не сработать, поэтому используется в цикле. **ABA**: значение меняется A→B→A, и CAS проходит, хотя структура изменилась; помогают version tags, hazard pointers или epochs.
>
> Lock-free не быстрее автоматически: retry-циклы под contention жгут CPU и гоняют cache line. По умолчанию — mutex или `seq_cst`, оптимизация только по измерениям. `volatile` не даёт потокам ни атомарности, ни упорядочивания.

> [!question]- 53. Когда нужны Aho-Corasick, suffix array или suffix automaton?
> Спросите, какая сторона фиксирована и переиспользуется.
>
> - **Фиксированные шаблоны, потоковый текст** — препроцессинг шаблонов. Один: KMP. Много: **Aho-Corasick**, trie с failure links (многошаблонная версия таблицы KMP), поиск O(n + совпадения) после построения.
> - **Фиксированный текст, много запросов** — препроцессинг текста. **Suffix array** — отсортированный список начал суффиксов: поиск подстроки за O(m log n). **Suffix automaton** отвечает за O(m) и строится за O(n) для фиксированного алфавита.
>
> С LCP-массивом (Kasai, O(n)) suffix array даёт ещё:
>
> | Вопрос | Ответ |
> |---|---|
> | самая длинная повторяющаяся подстрока | max LCP |
> | число различных подстрок | n(n+1)/2 − ΣLCP |
> | самая длинная общая подстрока двух строк | max LCP между суффиксами разных источников в конкатенации |
>
> Построение: наивная сортировка суффиксов — O(n² log n) в worst case; prefix doubling — O(n log² n), или O(n log n) с radix sort; SA-IS — O(n).
>
> Suffix tree отвечает на похожие вопросы с гораздо большими константами по памяти и руками пишется редко.
>
> **Уточняющий вопрос:** *Классический баг Aho-Corasick?* — Нет output links: при поиске {"he","she"} совпадение "she" должно также сообщать о "he".

## Сценарии

> [!question]- 54. На 45-минутном собеседовании дали незнакомую задачу. Как вы её ведёте?
> | Минуты | Шаг | Что делаю |
> |---|---|---|
> | 0-5 | Уточнение | пересказываю; спрашиваю n, диапазон значений, дубликаты, отрицательные, пустой вход, формат ответа |
> | 3-8 | Примеры | один обычный и один крайний, вручную |
> | 6-10 | Brute force | называю с оценкой сложности; вывожу цель из n |
> | 10-18 | Оптимизация | называю узкое место и структуру, которая его убирает; получаю согласие |
> | 18-33 | Код | понятные имена, объясняю инварианты |
> | 33-40 | Прогон | dry run на входе, задевающем коварную ветку |
> | 40-45 | Итог | время и память, edge cases, follow-up |
>
> Ключевая фраза: «Узкое место — X; если делать X за O(...), всё станет O(...); это даёт структура Y».
>
> | Узкое место | Замена |
> |---|---|
> | проверка наличия перебором | hash set |
> | повторный min/max | heap, monotonic deque |
> | повторные суммы на отрезке | prefix sums, Fenwick |
> | пересчёт подзадач | memoization |
> | повторные проверки связности | union-find |
>
> Как не провалиться: не писать код до согласования подхода и не молчать. Если на прогоне нахожу свой баг, говорю о нём и спокойно чиню. Если задача мне знакома, говорю об этом.
>
> **Уточняющий вопрос:** *Что прогонять?* — Не happy path: первую и последнюю итерацию, дубликаты, ветку, написанную последней.

> [!question]- 55. Прошло десять минут, а идей нет. Что делаете?
> Делаю мышление видимым и иду по лестнице:
>
> 1. Переформулирую задачу; проверяю, что оптимизирую то, что нужно.
> 2. Решаю вручную n = 2, 3, 4 и смотрю, что я реально делаю.
> 3. Записываю brute force. Корректный код есть что улучшать.
> 4. Называю повторяющуюся работу.
> 5. Прохожу список паттернов: отсортированный вход → two pointers или binary search; непрерывный отрезок → window или prefix sums; «минимальное подходящее» → поиск по ответу; «сколько способов» → DP; зависимости → topological sort; n ≤ 20 → bitmask.
> 6. Ослабляю ограничение: а если бы массив был отсортирован или все числа положительны?
> 7. Задаю **конкретный** вопрос: «У меня O(n²), и кажется, внутренний проход можно заменить heap или monotonic stack. Цель — O(n log n)?»
>
> Подсказку прошу примерно на 20-й минуте, а не на 40-й, и заметно её использую.
>
> Если получается только brute force, пишу его чисто, называю сложность и объясняю, где было бы улучшение. Работающее O(n²) лучше половины оптимального.
>
> Чего не делать: молча замирать, блефовать про сложность, переписывать всё после одного бага.
>
> **Уточняющий вопрос:** *Как обозначить паузу?* — «Дайте тридцать секунд, проверю, сохраняется ли инвариант окна при отрицательных числах».

> [!question]- 56. Решение проходит маленькие тесты, но не укладывается по времени при n = 10⁵. Как диагностируете?
> 1. **Посчитать бюджет.** 10⁵ в квадрате — 10¹⁰; если где-то есть квадратичный путь, причина в нём.
> 2. **Искать скрытую квадратичность** — она встречается чаще явных вложенных циклов:
>
> | Код | Реальная цена | Исправление |
> |---|---|---|
> | `v.erase(v.begin())` в цикле | O(n) каждый | `deque` или индекс головы |
> | передача контейнера по значению в рекурсию | O(n) копия на вызов | `const&` |
> | `substr` на каждой итерации | аллокация O(длины) | индексы или `string_view` |
> | `std::lower_bound` по `set` | O(n) | метод `lower_bound` |
> | пометка в BFS при извлечении | дубликаты в очереди | помечать при добавлении |
> | нет `if (d > dist[u]) continue` | повторные раскрытия | пропускать устаревшие |
> | рекурсия без memo | экспонента | кэшировать состояния |
>
> 3. **Проверить adversarial-структуру**: коллизии ключей, отсортированный вход для наивного quicksort или несбалансированного BST.
> 4. **Измерять**, а не гадать: замерить n = 10⁴, 2·10⁴, 4·10⁴. Отношение около 4 при удвоении означает O(n²). Затем профилировать.
> 5. Только потом оптимизировать константы: непрерывные массивы вместо узловых контейнеров, `reserve`, быстрый I/O (`ios::sync_with_stdio(false); cin.tie(nullptr);`), без `endl` в циклах.
>
> Профилактика: назвать сложность по ограничениям **до** написания кода и держать тест максимального размера.

> [!question]- 57. Код выдаёт неверный результат или падает только на больших входах. Где искать?
> Большие входы вскрывают проблемы диапазона, глубины и границ.
>
> 1. **Воспроизвести** на наименьшем падающем размере, затем собрать с `-g -fsanitize=address,undefined -D_GLIBCXX_DEBUG`. Sanitizer обычно показывает строку.
> 2. **Отрицательные или бессмысленные числа** → переполнение: суммы в `int`, `a*b` до расширения, `INF + w`, `(lo+hi)/2`.
> 3. **Segfault в глубокой рекурсии** → stack overflow на вырожденном дереве или длинном пути. Переходите на явный стек.
> 4. **Segfault внутри `sort`** → компаратор с `<=` или `>=`.
> 5. **Выход за границы** → segment tree размером 2n, `size() - 1` на пустом vector, отрицательный индекс из знакового `char`.
> 6. **Взрыв памяти** → таблица 2ⁿ·n или n², которая больше не помещается.
> 7. **Плавающая ошибка** → неинициализированные переменные или, при потоках, гонка (TSan).
>
> Если sanitizers молчат, а ответы расходятся, делаю differential testing: brute force плюс генератор случайных входов, сравниваю тысячи крошечных случаев и сохраняю первое расхождение.
>
> ```cpp
> long long addCapped(long long a, long long b) {          // for a, b >= 0
>     return a > LLONG_MAX - b ? LLONG_MAX : a + b;        // never overflows
> }
> ```
>
> Профилактика: `long long` для аккумуляторов, итеративный обход, когда глубина может достичь 10⁵, sanitizers в CI.

> [!question]- 58. Вы предложили «раньше всех заканчивающийся», а интервьюер добавил, что у каждой работы есть ценность. Что дальше?
> Доказательство greedy было про **количество**, а не про ценность. Контрпример: одна работа [0,10) ценой 1000 против трёх коротких по 40: правило раннего окончания даёт 120.
>
> Говорю об этом и перехожу к DP. Сортирую по времени окончания; работу i либо пропускаю, либо беру и прибавляю лучший результат среди работ, закончившихся не позже её начала. Этот предшественник находится binary search.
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
> Проверка: `upper_bound` считает более ранние работы с `end <= start`, так что касающиеся интервалы совместимы.
>
> Чтобы вернуть сами работы, идём по dp назад: где `dp[i] != dp[i-1]`, работа i взята; переходим к её p.
>
> Вывод, который стоит произнести: любое изменение цели или ограничений отменяет доказательство greedy, пока оно не перепроверено.

> [!question]- 59. Спроектируйте LRU cache с get и put за O(1). Затем сделайте его thread-safe.
> Hash map находит запись за O(1); двусвязный список держит порядок свежести с перемещением и вытеснением за O(1). `std::list::splice` перемещает узел, не инвалидируя итератор, хранящийся в map.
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
> `shared_mutex` с разделяемым `get` был бы ошибкой, потому что `get` переупорядочивает список. При contention шардируют по хэшу ключа на независимые кэши (LRU становится глобально приближённым) или используют приближение вроде CLOCK.
>
> Production gotchas: cache stampede на промахе популярного ключа, отсутствие TTL, неограниченный размер значений.

> [!question]- 60. Latency приходят потоком, нужна текущая медиана. Как?
> Два heap: max-heap с нижней половиной и min-heap с верхней, размеры различаются не больше чем на один. Вставка O(log n), медиана O(1), память O(n).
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
> Приводите тип до сложения, иначе два больших int переполнятся.
>
> Затем оспариваю требование. При бесконечном потоке память O(n) не выдержать.
>
> - **Медиана в скользящем окне** — `multiset` с итератором на середину или heaps с lazy deletion: O(log w).
> - **Ограниченные целые значения** — гистограмма или Fenwick tree по значениям: O(log диапазона), фиксированная память.
> - **Приближённые перцентили (p50/p99) в масштабе** — объединяемый sketch: t-digest, DDSketch или гистограммы.
>
> Gotcha: медианы с нескольких хостов нельзя усреднить в глобальную; объединяйте гистограммы или sketches.

> [!question]- 61. Нужно найти 100 самых частых ключей в логе из 10⁹ записей, не помещающемся в память.
> Сначала спрашиваю: точно или приближённо, сколько различных ключей, одна машина или много.
>
> - **Различные ключи помещаются в RAM** — один потоковый проход с hash map счётчиков, затем heap размера 100: O(n + d log 100).
> - **Не помещаются, ответ точный** — партиционирую по `hash(key) % P` в файлы, чтобы все вхождения ключа попали в одну партицию. Считаю каждую партицию, беру её top 100, объединяю кандидатов. Корректно, потому что полный счётчик ключа находится в одном месте.
> - **Приближённо** — Count-Min Sketch (только завышает) плюс heap кандидатов или Space-Saving/Misra-Gries для heavy hitters: фиксированная память.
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
> Gotcha: горячий ключ перекашивает партицию. Для подсчёта одного ключа это безвредно, но партицию со слишком большим числом различных ключей надо разбить повторно другим хэшем. Локальный top-k по произвольным шардам без партиционирования по ключу может упустить настоящего победителя.
>
> Чтобы **отсортировать** такие данные: external merge sort — отсортированные куски, затем k-way merge через heap.

> [!question]- 62. Инструмент деплоя должен упорядочить сервисы по зависимостям, запускать независимые параллельно и отклонять циклы. Спроектируйте.
> Это ориентированный граф с ребром от зависимости к зависящему. Алгоритм Кана по уровням даёт «волны»: всё внутри волны можно запускать одновременно. Оставшиеся вершины означают цикл. O(V+E).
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
> Важные детали:
>
> - **Полезные ошибки**: сообщайте сам цикл. Запустите DFS с тремя цветами и выведите стек в момент back edge. Остаток после Кана содержит и вершины, лежащие просто ниже цикла.
> - **Валидация** неизвестных имён зависимостей; детерминированный вывод за счёт сортировки внутри волны.
> - **Лучшая пропускная способность**: не ждать всю волну; запускать задачу, как только её in-degree стал 0.
> - **Сбои**: пропустить все транзитивно зависящие, независимые ветки продолжить.
> - **Приоритет**: первым запускать то, за чем самый длинный оставшийся путь (longest path в DAG — O(V+E)).

> [!question]- 63. Реализуйте ограниченную producer-consumer очередь с чистым shutdown.
> Один mutex, две condition variables (not full, not empty), ожидание с предикатом и флаг closed, который будит всех.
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
> Почему так: форма с предикатом обрабатывает spurious wakeups и случай, когда другой поток забрал элемент раньше. `unique_lock` обязателен, потому что `wait` отпускает mutex. Unlock перед notify не будит поток прямо на занятый lock.
>
> Ограничение размера даёт backpressure; неограниченная очередь просто превращает перегрузку в OOM kill. После `close` делайте join всех worker. `std::mutex` не гарантирует fairness.

> [!question]- 64. Каждое обращение к общему кэшу под lock, но дорогой объект иногда строится дважды. Почему?
> Это **race condition без data race**. Проверка и вставка находятся в разных критических секциях:
>
> ```
> T1: lock, lookup -> miss, unlock
> T2: lock, lookup -> miss, unlock
> T1: build, lock, insert
> T2: build, lock, insert
> ```
>
> Data race — несинхронизированный конфликтующий доступ (в C++ это undefined behaviour; TSan его находит). Race condition — зависимость корректности от тайминга; эту TSan не отметит.
>
> Диагностика: найти инвариант («строится один раз на ключ») и проверить, что его покрывает одна критическая секция. Чинить, не держа глобальный lock во время медленного построения, через once-объект на каждый ключ:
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
> Если `build` бросит исключение, флаг останется не установлен и другой вызывающий повторит. Этот кэш ничего не вытесняет; для реального использования добавьте вытеснение. Между процессами нужен distributed lock или идемпотентная запись.
>
> **Уточняющий вопрос:** *`++counter` на обычном int безопасен?* — Нет: data race и потерянные обновления. Используйте `atomic` или mutex.

> [!question]- 65. Сервис зависает под нагрузкой, CPU около нуля. Подозрение на deadlock. Что делаете?
> 1. **Собрать данные до перезапуска**: стеки потоков через `gdb -p <pid> -batch -ex "thread apply all bt"` или core dump. Подключение приостанавливает процесс, поэтому по возможности сначала уберите его из трафика.
> 2. **Читать стеки**: несколько потоков стоят в `lock`. Для каждого — какой mutex он ждёт и какой держит? Цикл подтверждает диагноз.
> 3. **Цикла нет?** Искать lock, удерживаемый во время блокирующего I/O, condition variable, которую никто не сигналит, или заполненный pool, задачи которого ждут задачи в нём же.
>
> Для deadlock нужны все четыре условия Коффмана: mutual exclusion, hold-and-wait, no preemption, circular wait. Сломайте одно. Обычный баг — `transfer(a,b)` и `transfer(b,a)` берут lock в противоположном порядке:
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
> Другие решения: задокументированный глобальный порядок lock, `try_lock` со случайным backoff (риск livelock), не вызывать чужие callbacks под lock. Recursive mutex порядок не исправляет.
>
> Профилактика: TSan в CI (он сообщает об инверсиях порядка lock), маленькие критические секции и watchdog со снятием стеков.

> [!question]- 66. Обработчик запросов тормозит, когда клиент шлёт специально подобранные ключи или глубоко вложенные данные. Объясните и исправьте.
> Это **algorithmic complexity attack**: предположения о среднем случае не работают на специально выбранном входе.
>
> Диагностика: профилирование. Время в обходе hash bucket означает коллизии; падение рекурсивного парсера — глубину.
>
> | Слабое место | Worst case | Защита |
> |---|---|---|
> | `unordered_map` с предсказуемым хэшем | O(n) на операцию, O(n²) в сумме | хэш со случайным seed или `map` |
> | самописный quicksort | O(n²) | `std::sort` |
> | рекурсивный парсинг/DFS | stack overflow | лимит глубины, явный стек |
> | backtracking regex | экспонента | движок с линейным временем (RE2), лимиты входа |
> | polynomial hash с фиксированным основанием | принудительные коллизии | случайное основание |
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
> Seed от часов мешает заранее подготовленным входам, но не целеустремлённому атакующему; где это важно, используйте keyed hash вроде SipHash со случайным ключом.
>
> Профилактика: ограничить размер запроса, число элементов и глубину вложенности; ставить таймауты; делать fuzzing входами худшего вида.
