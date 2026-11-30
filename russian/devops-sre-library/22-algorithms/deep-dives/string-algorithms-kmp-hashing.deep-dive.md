# Deep Dive: строковые алгоритмы — KMP, хеширование и не только

Точный поиск образца, rolling hash, палиндромы и структуры для множества образцов. Везде далее: `n = |text|`, `m = |pattern|`, размер алфавита `σ`.

---

## 1. Наивный поиск и почему он O(n·m)

```cpp
vector<int> naiveSearch(const string& text, const string& pat) {
    vector<int> hits;
    int n = text.size(), m = pat.size();
    if (m == 0 || m > n) return hits;
    for (int i = 0; i + m <= n; ++i) {
        int j = 0;
        while (j < m && text[i + j] == pat[j]) ++j;
        if (j == m) hits.push_back(i);
    }
    return hits;
}
```

- **Лучший случай** — O(n), когда первый символ почти никогда не совпадает (случайный текст, случайный образец).
- **Худший случай** — O(n·m). Возникает при `text = "aaaa…a"`, `pat = "aaa…ab"`: каждое выравнивание совпадает на m−1 символов и только потом проваливается.
- **Потери** — после несовпадения при смещении `i` алгоритм начинает заново с `i+1` и перечитывает уже сравненные символы, выбрасывая всё, что узнал.

```
  text = a a a a a a a a a     pat = a a a b
  i=0:  a a a b          3 chars matched, then mismatch
  i=1:    a a a b        3 chars matched, then mismatch   <- re-reading
  i=2:      a a a b      3 chars matched, then mismatch   <- re-reading
  ...  n-m+1 alignments x m comparisons = O(n*m)
```

> **Ключевая мысль:** любое улучшение наивного поиска в сторону сублинейности использует один и тот же факт — частичное совпадение уже что-то говорит о тексте. KMP кодирует это в самоперекрытии образца; Rabin-Karp — в инкрементально обновляемом хеше; Boyer-Moore — в таблицах пропусков.

**Подводный камень:** `text.substr(i, m) == pat` внутри цикла — это скрытые аллокация O(m) и копирование на каждой итерации. Чтобы этого избежать, используйте `text.compare(i, m, pat) == 0` или `string_view`.

---

## 2. KMP — failure (prefix) function

### Что на самом деле означает prefix function

Для строки `s` определим:

> `pi[i]` = длина самого длинного **собственного** префикса `s[0..i]`, который одновременно является **суффиксом** `s[0..i]`.

«Собственный» означает, что он не может быть всей `s[0..i]`, поэтому всегда `pi[0] = 0`.

Практически: если вы сопоставили `pi[i]` символов и затем потерпели неудачу, `pi[i-1]` говорит, сколько символов в конце вашего совпадения *уже* являются корректным префиксом, — значит, можно продолжить оттуда, а не с нуля.

### Построение таблицы — ASCII-трассировка

Образец: `A B A B C A B A B`  (индексы 0–8)

```
 i  s[i]  compare against            pi[i]  reasoning
 -  ----  -------------------------  -----  --------------------------------------
 0   A    (definition)                 0    proper prefix cannot be the whole string
 1   B    s[1]='B' vs s[0]='A'  no     0    no overlap
 2   A    s[2]='A' vs s[0]='A'  yes    1    "A" is both prefix and suffix
 3   B    s[3]='B' vs s[1]='B'  yes    2    "AB"
 4   C    s[4]='C' vs s[2]='A'  no
          fall back: k = pi[1] = 0
          s[4]='C' vs s[0]='A'  no     0    no overlap at all
 5   A    s[5]='A' vs s[0]='A'  yes    1    "A"
 6   B    s[6]='B' vs s[1]='B'  yes    2    "AB"
 7   A    s[7]='A' vs s[2]='A'  yes    3    "ABA"
 8   B    s[8]='B' vs s[3]='B'  yes    4    "ABAB"

 Final table:
     index :  0  1  2  3  4  5  6  7  8
     char  :  A  B  A  B  C  A  B  A  B
     pi    :  0  0  1  2  0  1  2  3  4
```

Читаем `pi[8] = 4`: префикс `ABAB` равен суффиксу `ABAB` строки `ABABCABAB`. Значит, при несовпадении после сопоставления всех 9 символов на новом выравнивании 4 символа уже верны.

### Цепочка откатов

```
  pi[8]=4 -> pi[3]=2 -> pi[1]=0

  These are ALL the borders of "ABABCABAB", longest to shortest:
      "ABAB"  (len 4)
      "AB"    (len 2)
      ""      (len 0)

  The inner while loop in the builder walks exactly this chain.
```

### Реализация

```cpp
// pi[i] = length of the longest proper prefix of s[0..i] that is also a suffix.
vector<int> prefixFunction(const string& s) {
    int n = s.size();
    vector<int> pi(n, 0);
    for (int i = 1; i < n; ++i) {
        int k = pi[i - 1];
        while (k > 0 && s[i] != s[k]) k = pi[k - 1];   // walk the border chain
        if (s[i] == s[k]) ++k;
        pi[i] = k;
    }
    return pi;
}

// All occurrence start indices of pat in text. O(n + m).
vector<int> kmpSearch(const string& text, const string& pat) {
    vector<int> hits;
    int m = pat.size();
    if (m == 0) return hits;
    vector<int> pi = prefixFunction(pat);
    int k = 0;                                          // chars of pat matched so far
    for (int i = 0; i < static_cast<int>(text.size()); ++i) {
        while (k > 0 && text[i] != pat[k]) k = pi[k - 1];
        if (text[i] == pat[k]) ++k;
        if (k == m) { hits.push_back(i - m + 1); k = pi[k - 1]; }  // allow overlaps
    }
    return hits;
}

// Alternative: run the prefix function over pat + '\1' + text. The separator must
// not appear in either string; any pi value == m marks an occurrence.
vector<int> kmpViaConcat(const string& text, const string& pat) {
    int m = pat.size();
    string combined = pat + '\1' + text;
    vector<int> pi = prefixFunction(combined);
    vector<int> hits;
    for (int i = m + 1; i < static_cast<int>(combined.size()); ++i)
        if (pi[i] == m) hits.push_back(i - 2 * m);
    return hits;
}
```

### Почему KMP — это O(n + m), а не O(n·m)

Внутренний цикл `while` выглядит потенциально дорогим, но амортизируется:

| Величина | Поведение |
|---|---|
| Увеличения `k` | Не более одного раза за внешнюю итерацию (`++k`), то есть всего ≤ n увеличений |
| Уменьшения `k` | Каждое `k = pi[k-1]` строго уменьшает `k`, и `k ≥ 0` |
| Следовательно | Всего уменьшений ≤ всего увеличений ≤ n |
| Общая работа | O(n) на поиск, O(m) на таблицу |

Это аргумент через потенциальную функцию: `k` — потенциал, он растёт только по одной единице, поэтому не может уменьшиться больше, чем вырос.

### Применения prefix function помимо поиска

| Задача | Решение через `pi` |
|---|---|
| Кратчайший период `s` | `p = n − pi[n−1]`; `s` периодична с периодом `p` тогда и только тогда, когда `n % p == 0` |
| Подсчёт вхождений каждого префикса | Накопление по `pi` в обратном порядке |
| Кратчайший палиндром дописыванием символов в начало | `prefixFunction(s + '\1' + reverse(s))`, взять `pi.back()` |
| Все border'ы `s` | Пройти `pi[n−1] → pi[pi[n−1]−1] → …` |
| Минимум символов дописать до повтора | Выводится из формулы периода |
| Проверка сжимаемости строки | `n % (n − pi[n−1]) == 0` |

**Подводный камень:** если после полного совпадения сбросить `k = 0` вместо `k = pi[k-1]`, поиск пропустит **перекрывающиеся** вхождения. Поиск `aa` в `aaaa` должен дать индексы 0, 1, 2 — сброс в 0 даёт только 0 и 2.

**Сигнал для интервью:** объяснить `pi` как «самый длинный border» и связать это с формулой кратчайшего периода. Именно эта связь отличает понимание от заученного цикла.

---

## 3. Rolling hash Рабина — Карпа

### Полиномиальный хеш

Для `s = s₀s₁…s_{m−1}` с основанием `B` и модулем `M`:

```
  H(s) = (s₀·B^(m−1) + s₁·B^(m−2) + … + s_{m−1}·B⁰) mod M
```

Сдвиг окна с `[i, i+m)` на `[i+1, i+m+1)`:

```
  H_new = ((H_old − s_i · B^(m−1)) · B + s_{i+m}) mod M
```

Одно вычитание, одно умножение, одно сложение — O(1) на сдвиг.

```
  text = "abcde", m = 3, B = 31

  H("abc") = a*31^2 + b*31 + c
  H("bcd") = (H("abc") - a*31^2) * 31 + d
           = (b*31 + c) * 31 + d
           = b*31^2 + c*31 + d                  <- correct, in O(1)
```

### Реализация

```cpp
struct RollingHash {
    static constexpr unsigned long long MOD = (1ULL << 61) - 1;   // Mersenne prime
    unsigned long long base;
    vector<unsigned long long> pw, h;            // powers of base, prefix hashes

    static unsigned long long mulmod(unsigned long long a, unsigned long long b) {
        __uint128_t r = static_cast<__uint128_t>(a) * b;
        unsigned long long lo = static_cast<unsigned long long>(r & MOD);
        unsigned long long hi = static_cast<unsigned long long>(r >> 61);
        unsigned long long s = lo + hi;
        return s >= MOD ? s - MOD : s;
    }
    static unsigned long long addmod(unsigned long long a, unsigned long long b) {
        unsigned long long s = a + b;
        return s >= MOD ? s - MOD : s;
    }
    static unsigned long long submod(unsigned long long a, unsigned long long b) {
        return addmod(a, MOD - b);
    }

    explicit RollingHash(const string& s, unsigned long long b = 131) : base(b) {
        int n = s.size();
        pw.assign(n + 1, 1);
        h.assign(n + 1, 0);
        for (int i = 0; i < n; ++i) {
            pw[i + 1] = mulmod(pw[i], base);
            // +1 so that '\0'-valued characters do not vanish
            h[i + 1] = addmod(mulmod(h[i], base), static_cast<unsigned char>(s[i]) + 1);
        }
    }

    // Hash of s[l, r)  -- half-open.
    unsigned long long get(int l, int r) const {
        return submod(h[r], mulmod(h[l], pw[r - l]));
    }
};

// Rabin-Karp search with verification. O(n + m) expected.
vector<int> rabinKarp(const string& text, const string& pat) {
    vector<int> hits;
    int n = text.size(), m = pat.size();
    if (m == 0 || m > n) return hits;
    RollingHash ht(text), hp(pat);
    unsigned long long target = hp.get(0, m);
    for (int i = 0; i + m <= n; ++i)
        if (ht.get(i, i + m) == target)
            if (text.compare(i, m, pat) == 0)    // verify: eliminates false positives
                hits.push_back(i);
    return hits;
}
```

### Выбор параметров и вероятность коллизии

| Параметр | Рекомендация | Причина |
|---|---|---|
| Модуль `M` | `2⁶¹ − 1` (простое число Мерсенна) или случайное простое около 10¹⁸ | Вероятность коллизии ≈ `q/M` на сравнение при q сравнениях |
| Модуль `M` = 2⁶⁴ (неявное переполнение `unsigned long long`) | **Избегать** | Anti-hash строки Thue-Morse ломают его детерминированно |
| Основание `B` | Случайное из `[σ+1, M−1]`, выбирается во время выполнения | Фиксированное основание уязвимо к специально подобранному входу |
| Отображение символов | `c + 1`, никогда не голый `c` | При `'a' → 0` строки `"a"`, `"aa"`, `"aaa"` все хешируются в 0 |
| Двойное хеширование | Две независимые пары (B, M) | Вероятность коллизии падает до ≈ `(q/M)²` |

```
  Birthday-bound estimate, single hash, M = 2^61:
     n = 10^6 positions -> ~10^12 pair comparisons
     P(any collision)  ~ 10^12 / 2^61  ~ 4 * 10^-7        acceptable
  With M = 10^9 + 7:
     P ~ 10^12 / 10^9 = 1000                               guaranteed collisions
```

> **Ключевая мысль:** модуль около 10⁹ **не** безопасен для хеширования 10⁵+ строк — из-за birthday bound коллизии почти неизбежны. Либо используйте 61-битный модуль, либо двойное хеширование с двумя модулями порядка 10⁹ (эффективно 10¹⁸).

### Rabin-Karp против KMP

| | KMP | Rabin-Karp |
|---|---|---|
| Худший случай | O(n+m) детерминированно | O(n·m), если коллизирует каждый хеш |
| Ожидаемый | O(n+m) | O(n+m) |
| Предобработка | O(m) | O(m) |
| Память | O(m) | O(1) для rolling, O(n) с префиксными хешами |
| Один образец | Сопоставимо | Сопоставимо |
| **Несколько образцов одной длины** | Нужен Aho-Corasick | **Естественно** — хеши всех образцов в set, один проход по тексту |
| Запросы равенства подстрок `(l₁,r₁) vs (l₂,r₂)` | Не поддерживается | **O(1) каждый** после O(n) префиксных хешей |
| Двумерный поиск образца | Неудобно | Естественно (хешировать строки, затем хешировать хеши) |
| Adversarial-вход | Невосприимчив | Уязвим, если основание не рандомизировано |

**Подводный камень:** пропуск шага верификации превращает корректный алгоритм в вероятностный. На judge с anti-hash тестами или в production всегда проверяйте при равенстве хешей — стоимость O(m) платится только на настоящих вхождениях и редких коллизиях.

**Сигнал для интервью:** назвать хеширование для запросов равенства подстрок (а не только для поиска) и рандомизировать основание, когда спрашивают про adversarial-вход.

---

## 4. Z-алгоритм

> `z[i]` = длина наибольшего общего префикса `s` и `s[i..]`. По соглашению `z[0] = n` (или 0, не используется).

```cpp
vector<int> zFunction(const string& s) {
    int n = s.size();
    vector<int> z(n, 0);
    z[0] = n;
    int l = 0, r = 0;                      // [l, r) is the rightmost Z-box found
    for (int i = 1; i < n; ++i) {
        if (i < r) z[i] = min(r - i, z[i - l]);     // reuse a previous computation
        while (i + z[i] < n && s[z[i]] == s[i + z[i]]) ++z[i];   // extend naively
        if (i + z[i] > r) { l = i; r = i + z[i]; }  // new rightmost Z-box
    }
    return z;
}

// Pattern search via a separator-joined string. O(n + m).
vector<int> zSearch(const string& text, const string& pat) {
    int m = pat.size();
    string combined = pat + '\1' + text;
    vector<int> z = zFunction(combined);
    vector<int> hits;
    for (int i = m + 1; i < static_cast<int>(combined.size()); ++i)
        if (z[i] >= m) hits.push_back(i - m - 1);
    return hits;
}
```

### Переиспользование Z-box, наглядно

```
  s = a a b x a a b x c a a b x a a b x a y
  i:  0 1 2 3 4 5 6 7 8 9 ...

  Suppose the Z-box is [l, r) = [4, 12), meaning s[4..12) == s[0..8).
  For i = 6 (inside the box), the corresponding position in the prefix is
  i - l = 2, so z[6] starts at min(r - i, z[2]) = min(6, z[2]) for free.

      prefix :  a a b x a a b x
      box    :  a a b x a a b x
                    ^ i-l=2         ^ i=6
  Only the part beyond the box needs explicit character comparison, which is
  what keeps the total work linear.
```

**Сложность:** O(n). Указатель `r` монотонно не убывает и ограничен `n`, поэтому цикл наивного расширения выполняется в сумме O(n) раз.

| | Z-function | Prefix function (KMP) |
|---|---|---|
| Смысл i-го элемента | LCP строк `s` и `s[i..]` | Самый длинный border `s[0..i]` |
| Концептуальная сложность | Ниже — «насколько позиция i похожа на начало?» | Выше — border'ы и цепочки откатов |
| Преобразование | Взаимно конвертируются за O(n) | Взаимно конвертируются за O(n) |
| Потоковый текст (по одному символу) | Нет — нужна вся строка | **Да** — KMP работает онлайн |
| Типичное применение | Поиск образца, периодичность строк, вспомогательные LCP для suffix array | Поиск образца, периоды, построение автомата |

**Подводный камень:** символ-разделитель не должен встречаться ни в образце, ни в тексте. `'#'` ломается на входах, содержащих `'#'`. Используйте управляющий байт вроде `'\1'` или явное разделение по индексу.

---

## 5. Палиндромы

### Расширение от центра — O(n²)

```cpp
string longestPalindromeExpand(const string& s) {
    if (s.empty()) return "";
    int bestL = 0, bestLen = 1;
    auto expand = [&](int l, int r) {
        while (l >= 0 && r < static_cast<int>(s.size()) && s[l] == s[r]) { --l; ++r; }
        int len = r - l - 1;                         // s[l+1 .. r-1] is the palindrome
        if (len > bestLen) { bestLen = len; bestL = l + 1; }
    };
    for (int i = 0; i < static_cast<int>(s.size()); ++i) {
        expand(i, i);          // odd length, centred on a character
        expand(i, i + 1);      // even length, centred between characters
    }
    return s.substr(bestL, bestLen);
}

int countPalindromicSubstrings(const string& s) {
    int total = 0;
    auto expand = [&](int l, int r) {
        while (l >= 0 && r < static_cast<int>(s.size()) && s[l] == s[r]) {
            ++total; --l; ++r;
        }
    };
    for (int i = 0; i < static_cast<int>(s.size()); ++i) { expand(i, i); expand(i, i+1); }
    return total;
}
```

Всего `2n − 1` центров (n центров на символах плюс n−1 центров в промежутках); каждый в худшем случае расширяется за O(n).

### Алгоритм Манакера — O(n)

**Трюк с преобразованием:** вставить между символами разделитель, чтобы каждый палиндром стал нечётной длины, полностью устранив разбор чётного/нечётного случаев.

```
  s = "abba"
  t = "^ # a # b # b # a # $"
       0 1 2 3 4 5 6 7 8 9 10

  '^' and '$' are distinct guards that stop the expansion loop without bounds checks.
  '#' separators make every palindrome in t odd-length.

  The even-length palindrome "abba" in s becomes the odd-length palindrome
  "#a#b#b#a#" centred on the '#' at index 5 in t.
```

```cpp
// Returns the longest palindromic substring in O(n).
string manacher(const string& s) {
    if (s.empty()) return "";
    string t = "^";
    for (char c : s) { t += '#'; t += c; }
    t += "#$";

    int n = t.size();
    vector<int> p(n, 0);                   // p[i] = radius of the palindrome at i
    int centre = 0, right = 0;             // rightmost palindrome found so far

    for (int i = 1; i < n - 1; ++i) {
        int mirror = 2 * centre - i;
        if (i < right) p[i] = min(right - i, p[mirror]);   // reuse the mirror
        while (t[i + p[i] + 1] == t[i - p[i] - 1]) ++p[i];  // guards stop this loop
        if (i + p[i] > right) { centre = i; right = i + p[i]; }
    }

    int bestLen = 0, bestCentre = 0;
    for (int i = 1; i < n - 1; ++i)
        if (p[i] > bestLen) { bestLen = p[i]; bestCentre = i; }
    int start = (bestCentre - bestLen) / 2;    // map back to the original index
    return s.substr(start, bestLen);
}
```

> **Ключевая мысль:** `p[i]` в преобразованной строке равен **длине** палиндрома в исходной строке. Радиус в `t` и длина в `s` совпадают благодаря чередованию с `#` — поэтому преобразование стоит дополнительного массива, а не является просто изяществом.

### Переиспользование зеркала

```
      ... [ ------- palindrome centred at `centre` ------- ] ...
            mirror            centre             i      right

  Since the big palindrome is symmetric about `centre`, the neighbourhood of i
  mirrors the neighbourhood of `mirror`. So p[i] >= p[mirror], UNLESS the mirror's
  palindrome would extend past the left edge -- hence the min(right - i, p[mirror])
  clamp. Only the portion beyond `right` needs real comparisons, and `right` never
  decreases, giving O(n) total.
```

| Метод | Время | Память | Примечание |
|---|---|---|---|
| Brute force (проверить каждую подстроку) | O(n³) | O(1) | Неприемлем никогда |
| Расширение от центра | O(n²) | O(1) | Подходит для n ≤ 10⁴; легко написать правильно |
| DP `dp[l][r]` | O(n²) | O(n²) | Только когда нужно пометить все палиндромные подстроки |
| **Manacher** | **O(n)** | O(n) | Оптимальный ответ; стоит выучить |
| Хеширование + бинарный поиск по радиусу | O(n log n) | O(n) | Под давлением вывести проще, чем Манакера |
| Eertree (палиндромное дерево) | O(n·σ) | O(n·σ) | Считает различные палиндромы, более богатая структура |

**Подводный камень:** если забыть guard'ы `'^'` и `'$'`, во внутреннем `while` понадобятся явные проверки границ, а без *обоих* — и guard'ов, и проверок — будет чтение за пределами. Guard'ы не косметика.

---

## 6. Trie и Aho-Corasick

### Trie

```cpp
struct Trie {
    struct Node {
        array<int, 26> next;
        bool terminal = false;
        int  passCount = 0;               // words passing through this node
        Node() { next.fill(-1); }
    };
    vector<Node> nodes{Node{}};           // node 0 is the root

    void insert(const string& w) {
        int cur = 0;
        for (char ch : w) {
            int c = ch - 'a';
            if (nodes[cur].next[c] == -1) {
                nodes[cur].next[c] = nodes.size();
                nodes.emplace_back();
            }
            cur = nodes[cur].next[c];
            ++nodes[cur].passCount;
        }
        nodes[cur].terminal = true;
    }

    bool contains(const string& w) const {
        int cur = 0;
        for (char ch : w) {
            int c = ch - 'a';
            if (nodes[cur].next[c] == -1) return false;
            cur = nodes[cur].next[c];
        }
        return nodes[cur].terminal;
    }

    bool startsWith(const string& p) const {
        int cur = 0;
        for (char ch : p) {
            int c = ch - 'a';
            if (nodes[cur].next[c] == -1) return false;
            cur = nodes[cur].next[c];
        }
        return true;
    }

    int countWithPrefix(const string& p) const {
        int cur = 0;
        for (char ch : p) {
            int c = ch - 'a';
            if (nodes[cur].next[c] == -1) return 0;
            cur = nodes[cur].next[c];
        }
        return nodes[cur].passCount;
    }
};
```

```
  Trie over {"cat", "car", "card", "dog"}:

            (root)
            /    \
           c      d
           |      |
           a      o
          / \     |
         t*  r*   g*
             |
             d*

  * = terminal node.  "car" and "card" share the prefix path c-a-r.
```

| Операция | Сложность | Примечание |
|---|---|---|
| Вставка слова длины L | O(L) | Не зависит от размера словаря |
| Поиск слова длины L | O(L) | Не зависит от размера словаря |
| Подсчёт по префиксу | O(L) | Требует поле `passCount` |
| Память | O(всего символов × σ) с массивами | Для разреженных/больших алфавитов используйте `unordered_map<char,int>` |

**Вариант binary trie:** вставка 32-битных целых бит за битом (начиная с MSB) даёт запросы пары с максимальным XOR за O(32) — на каждом уровне жадно идти в сторону противоположного бита.

### Aho-Corasick (концептуально)

Aho-Corasick = trie + failure links из KMP, обобщённые на несколько образцов.

| Компонент | Аналог в KMP | Смысл |
|---|---|---|
| Trie | — | Все образцы, хранимые как префиксное дерево |
| **Failure link** `fail(v)` | `pi[i]` | Узел, соответствующий самому длинному собственному суффиксу строки `v`, который также является префиксом какого-то образца |
| **Output link** | — | Цепочка к следующему более короткому образцу, заканчивающемуся в этом узле (в одной позиции может заканчиваться несколько образцов) |
| **Goto function** | Переход по символу | `next[v][c]`, с проходом по failure links, пока не найдётся переход |

Построение:

1. Построить trie по всем образцам.
2. BFS от корня. Дети корня получают `fail = root`.
3. Для узла `v` с родителем `u` и символом ребра `c`: `fail(v) = next[fail(u)][c]`, разрешается по цепочке failure.
4. Предвычислить форму «автомата», чтобы у каждой пары `(node, char)` был переход за O(1), — это полностью убирает проход по failure из цикла поиска.

| Метрика | Значение |
|---|---|
| Построение | O(Σ\|patternᵢ\| · σ) |
| Поиск | O(n + общее число вхождений) |
| Память | O(Σ\|patternᵢ\| · σ) |

| Подход для нескольких образцов | Сложность | Когда использовать |
|---|---|---|
| KMP по одному разу на образец | O(k·n + Σm) | k крошечное (≤ 3) |
| Rabin-Karp с hash set | O(n + Σm) в среднем | **Все образцы одной длины** |
| **Aho-Corasick** | O(n + Σm + вхождения) | Много образцов разной длины — спам-фильтры, правила IDS, мотивы ДНК |
| Suffix automaton по тексту | O(n + Σm) | Текст фиксирован, а набор образцов меняется |

> **Ключевая мысль:** практический триггер для Aho-Corasick — «сопоставить тысячи ключевых слов с потоком за один проход». Запуск KMP k раз — это O(k·n), что нормально при k = 5 и безнадёжно при k = 10⁵.

**Подводный камень:** output links не опциональны. Поиск `{"he", "she", "his", "hers"}` в `"ushers"`: придя в узел `"she"` (префикс `"shers"`), нужно сообщить и о `"he"`, который заканчивается в той же позиции текста, — через output-цепочку. Без output links вложенные совпадения молча теряются.

---

## 7. Suffix array (концептуально)

**Suffix array** — это отсортированный порядок начальных индексов всех суффиксов строки.

```
  s = "banana$"     ($ is a sentinel smaller than every other character)

  index  suffix        sorted ->  SA   suffix       LCP with previous
    0    banana$                   6   $             -
    1    anana$                    5   a$            0
    2    nana$                     3   ana$          1
    3    ana$                      1   anana$        3
    4    na$                       0   banana$       0
    5    a$                        4   na$           0
    6    $                         2   nana$         2

  SA  = [6, 5, 3, 1, 0, 4, 2]
  LCP = [-, 0, 1, 3, 0, 0, 2]
```

### Способы построения

| Метод | Сложность | Примечание |
|---|---|---|
| Сортировка всех суффиксов через `std::sort` | O(n² log n) | Каждое сравнение O(n) — только для крошечных входов |
| Prefix doubling + `std::sort` | O(n log² n) | ~30 строк; стандартная реализация для контестов |
| Prefix doubling + radix sort | O(n log n) | Заменяет сортировку сравнениями на counting sort |
| DC3 / skew-алгоритм | O(n) | Линейный, но замысловатый; руками пишут редко |
| SA-IS | O(n) | То, что используют production-библиотеки (например, `libdivsufsort`) |

**Идея prefix doubling:** сортировать суффиксы по первым 2ᵏ символам. Массив рангов с шага `k` позволяет сравнить любые два суффикса по `2^(k+1)` символам за O(1) как пару имеющихся рангов. После `log n` раундов удвоения все суффиксы полностью различены.

### Массив LCP и алгоритм Касаи

`LCP[i]` = длина наибольшего общего префикса `SA[i-1]` и `SA[i]`. Алгоритм Касаи вычисляет его за O(n), обрабатывая суффиксы в *порядке исходной строки*, а не в порядке SA, и используя то, что `lcp` уменьшается не более чем на 1 при переходе от суффикса `i` к суффиксу `i+1`.

### Сценарии применения

| Задача | Решение через SA + LCP |
|---|---|
| Подсчёт различных подстрок | `n(n+1)/2 − Σ LCP[i]` |
| Самая длинная повторяющаяся подстрока | `max(LCP)` |
| Наибольшая общая подстрока двух строк | Склеить через разделитель, найти максимальный LCP, охватывающий оба источника |
| Поиск образца | Бинарный поиск по SA, O(m log n) |
| k-я лексикографическая подстрока | Проход по SA с подсчётом с поправкой на LCP |
| Преобразование Burrows-Wheeler (bzip2) | Последний столбец выводится напрямую из SA |
| Самая длинная палиндромная подстрока | SA по `s + '#' + reverse(s)` плюс range-запросы по LCP |

| | Suffix array | Suffix tree | Suffix automaton |
|---|---|---|---|
| Память | O(n) int'ов | O(n·σ) узлов, большие константы | O(n·σ) переходов |
| Построение | O(n) с SA-IS | O(n) с Ukkonen | O(n) онлайн |
| Простота реализации | Средняя | Сложно | Средняя |
| Запросы подстрок | O(m log n) | O(m) | O(m) |
| Практическое предпочтение | **Выбор по умолчанию** | Редко того стоит | Лучший для онлайн-подсчёта различных подстрок |

**Подводный камень:** sentinel `$` должен быть *строго меньше* любого реального символа и встречаться ровно один раз. Без него суффикс, являющийся префиксом другого, сортируется неоднозначно, и многие формулы на основе LCP ломаются.

---

## 8. Сравнение алгоритмов поиска в строках

| Алгоритм | Предобработка | Поиск | Память | Худший случай | Когда предпочесть |
|---|---|---|---|---|---|
| Наивный | O(1) | O(n·m) | O(1) | O(n·m) | m крошечное, размер кода важнее скорости |
| **KMP** | O(m) | O(n) | O(m) | O(n+m) | Нужна детерминированная гарантия; потоковый текст |
| **Z-algorithm** | O(n+m) | — | O(n+m) | O(n+m) | То же, что KMP, но проще вывести с нуля |
| **Rabin-Karp** | O(m) | O(n) в среднем | O(1) | O(n·m) | Несколько образцов равной длины; запросы равенства подстрок; двумерный поиск |
| Boyer-Moore | O(m+σ) | O(n/m) в лучшем | O(m+σ) | O(n·m) | Длинные образцы, большие алфавиты — то, что использует `grep` |
| Boyer-Moore-Horspool | O(m+σ) | O(n) в среднем, обычно сублинейно | O(σ) | O(n·m) | Упрощённый BM; отличная практическая константа |
| Two-way (`memmem`) | O(m) | O(n) | O(1) | O(n+m) | Выбор glibc: линейный худший случай, O(1) памяти |
| **Aho-Corasick** | O(Σm·σ) | O(n + occ) | O(Σm·σ) | O(n + occ) | Много образцов, один проход по тексту |
| Suffix automaton | O(n·σ) | O(m) | O(n·σ) | O(n·σ) | Фиксированный текст, много разных запросов образцов |
| Suffix array + бинарный поиск | от O(n) до O(n log n) | O(m log n) | O(n) | — | Фиксированный текст плюс запросы различных подстрок и LCS |
| `std::string::find` | — | implementation-defined | O(1) | обычно O(n·m) | Только прототипирование — стандарт не гарантирует линейность |

### Блок-схема выбора

```
  One pattern, one search, m small
      -> std::string::find  (or naive)

  One pattern, adversarial input or guaranteed-linear requirement
      -> KMP   (streaming-capable)  or  Z-algorithm  (simpler to derive)

  Many patterns, all the same length
      -> Rabin-Karp, all pattern hashes in an unordered_set

  Many patterns, varied lengths
      -> Aho-Corasick

  One fixed text, many later pattern queries
      -> Suffix automaton  or  suffix array + binary search

  Need O(1) "are these two substrings equal?"
      -> Prefix polynomial hashes

  Longest palindrome
      -> Manacher  (or expand-around-centre if n <= 10^4)
```

**Сигнал для интервью:** спросить, что является фиксированной, переиспользуемой стороной — *текст* или *образец*. Предобработка образца (KMP) и предобработка текста (суффиксные структуры) — противоположные стратегии, и выбор не той — ошибка проектирования, которую не компенсирует никакая оптимизация константных множителей.
