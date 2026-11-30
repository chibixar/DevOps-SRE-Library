# Deep Dive: String Algorithms — KMP, Hashing, and Beyond

Exact pattern matching, rolling hashes, palindromes, and multi-pattern structures. Throughout: `n = |text|`, `m = |pattern|`, alphabet size `σ`.

---

## 1. Naive Matching and Why It Is O(n·m)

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

- **Best case** — O(n) when the first character almost never matches (random text, random pattern).
- **Worst case** — O(n·m). Triggered by `text = "aaaa…a"`, `pat = "aaa…ab"`: every alignment matches m−1 characters before failing.
- **The waste** — after a mismatch at offset `i`, the algorithm restarts at `i+1` and re-reads characters it has already compared, discarding everything it learned.

```
  text = a a a a a a a a a     pat = a a a b
  i=0:  a a a b          3 chars matched, then mismatch
  i=1:    a a a b        3 chars matched, then mismatch   <- re-reading
  i=2:      a a a b      3 chars matched, then mismatch   <- re-reading
  ...  n-m+1 alignments x m comparisons = O(n*m)
```

> **Key insight:** Every sub-linear improvement over naive matching exploits the same fact — a partial match already tells you something about the text. KMP encodes it in the pattern's self-overlap; Rabin-Karp encodes it in an incrementally updatable hash; Boyer-Moore encodes it in skip tables.

**Gotcha:** `text.substr(i, m) == pat` inside the loop is a hidden O(m) allocation plus copy per iteration. Use `text.compare(i, m, pat) == 0` or `string_view` to avoid it.

---

## 2. KMP — The Failure (Prefix) Function

### What the prefix function actually means

For a string `s`, define:

> `pi[i]` = the length of the longest **proper** prefix of `s[0..i]` that is also a **suffix** of `s[0..i]`.

"Proper" means it cannot be the whole of `s[0..i]`, so `pi[0] = 0` always.

Operationally: if you have matched `pi[i]` characters and then fail, `pi[i-1]` tells you how many characters at the end of your match are *already* a valid prefix — so you may resume from there instead of from zero.

### Building the table — ASCII trace

Pattern: `A B A B C A B A B`  (indices 0–8)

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

Reading `pi[8] = 4`: the prefix `ABAB` equals the suffix `ABAB` of `ABABCABAB`. So on a mismatch after matching all 9 characters, 4 characters are already correct at the new alignment.

### The fallback chain

```
  pi[8]=4 -> pi[3]=2 -> pi[1]=0

  These are ALL the borders of "ABABCABAB", longest to shortest:
      "ABAB"  (len 4)
      "AB"    (len 2)
      ""      (len 0)

  The inner while loop in the builder walks exactly this chain.
```

### Implementation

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

### Why KMP is O(n + m), not O(n·m)

The inner `while` loop looks like it could be expensive, but amortizes:

| Quantity | Behaviour |
|---|---|
| `k` increases | At most once per outer iteration (`++k`), so ≤ n total increases |
| `k` decreases | Each `k = pi[k-1]` strictly decreases `k`, and `k ≥ 0` |
| Therefore | Total decreases ≤ total increases ≤ n |
| Total work | O(n) for the search, O(m) for the table |

This is the potential-function argument: `k` is the potential, it only grows one unit at a time, so it cannot shrink more than it grew.

### Prefix function applications beyond matching

| Problem | Solution via `pi` |
|---|---|
| Shortest period of `s` | `p = n − pi[n−1]`; `s` is periodic with period `p` iff `n % p == 0` |
| Count occurrences of each prefix | Backward accumulation over `pi` |
| Shortest palindrome by prepending chars | `prefixFunction(s + '\1' + reverse(s))`, take `pi.back()` |
| All borders of `s` | Walk `pi[n−1] → pi[pi[n−1]−1] → …` |
| Minimum characters to append for a repeat | Derived from the period formula |
| String compression check | `n % (n − pi[n−1]) == 0` |

**Gotcha:** After a full match, resetting `k = 0` instead of `k = pi[k-1]` makes the search miss **overlapping** occurrences. Searching for `aa` in `aaaa` must yield indices 0, 1, 2 — resetting to 0 yields only 0 and 2.

**Interview signal:** Explaining `pi` as "longest border" and connecting it to the shortest-period formula. That connection is what distinguishes understanding from a memorized loop.

---

## 3. Rabin-Karp Rolling Hash

### The polynomial hash

For `s = s₀s₁…s_{m−1}` with base `B` and modulus `M`:

```
  H(s) = (s₀·B^(m−1) + s₁·B^(m−2) + … + s_{m−1}·B⁰) mod M
```

Rolling from window `[i, i+m)` to `[i+1, i+m+1)`:

```
  H_new = ((H_old − s_i · B^(m−1)) · B + s_{i+m}) mod M
```

One subtraction, one multiplication, one addition — O(1) per shift.

```
  text = "abcde", m = 3, B = 31

  H("abc") = a*31^2 + b*31 + c
  H("bcd") = (H("abc") - a*31^2) * 31 + d
           = (b*31 + c) * 31 + d
           = b*31^2 + c*31 + d                  <- correct, in O(1)
```

### Implementation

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

### Parameter choice and collision probability

| Parameter | Recommendation | Reason |
|---|---|---|
| Modulus `M` | `2⁶¹ − 1` (Mersenne prime) or a random prime near 10¹⁸ | Collision probability ≈ `q/M` per comparison for q comparisons |
| Modulus `M` = 2⁶⁴ (implicit `unsigned long long` overflow) | **Avoid** | Thue-Morse anti-hash strings break it deterministically |
| Base `B` | Random in `[σ+1, M−1]`, chosen at runtime | A fixed base is vulnerable to crafted adversarial input |
| Character mapping | `c + 1`, never raw `c` | `'a' → 0` makes `"a"`, `"aa"`, `"aaa"` all hash to 0 |
| Double hashing | Two independent (B, M) pairs | Collision probability drops to ≈ `(q/M)²` |

```
  Birthday-bound estimate, single hash, M = 2^61:
     n = 10^6 positions -> ~10^12 pair comparisons
     P(any collision)  ~ 10^12 / 2^61  ~ 4 * 10^-7        acceptable
  With M = 10^9 + 7:
     P ~ 10^12 / 10^9 = 1000                               guaranteed collisions
```

> **Key insight:** A modulus near 10⁹ is **not** safe for hashing 10⁵+ strings — the birthday bound makes collisions near-certain. Either use a 61-bit modulus, or double hashing with two 10⁹-range moduli (effective 10¹⁸).

### Rabin-Karp vs KMP

| | KMP | Rabin-Karp |
|---|---|---|
| Worst case | O(n+m) deterministic | O(n·m) if every hash collides |
| Expected | O(n+m) | O(n+m) |
| Preprocessing | O(m) | O(m) |
| Space | O(m) | O(1) rolling, O(n) with prefix hashes |
| Single pattern | Comparable | Comparable |
| **Multiple patterns, same length** | Needs Aho-Corasick | **Natural** — hash all patterns into a set, one text pass |
| Substring equality queries `(l₁,r₁) vs (l₂,r₂)` | Not supported | **O(1) each** after O(n) prefix hashes |
| 2-D pattern matching | Awkward | Natural (hash rows, then hash the hashes) |
| Adversarial input | Immune | Vulnerable unless the base is randomized |

**Gotcha:** Omitting the verification step turns a correct algorithm into a probabilistic one. On a judge with anti-hash tests, or in production, always verify on hash equality — the cost is O(m) only on actual hits plus rare collisions.

**Interview signal:** Naming hashing for substring-equality queries (not just matching), and randomizing the base when asked about adversarial input.

---

## 4. Z-Algorithm

> `z[i]` = the length of the longest common prefix of `s` and `s[i..]`. By convention `z[0] = n` (or 0, left unused).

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

### Z-box reuse, illustrated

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

**Complexity:** O(n). The `r` pointer is monotonically non-decreasing and bounded by `n`, so the naive extension loop runs O(n) times in total.

| | Z-function | Prefix function (KMP) |
|---|---|---|
| Meaning of entry i | LCP of `s` and `s[i..]` | Longest border of `s[0..i]` |
| Conceptual difficulty | Lower — "how much does position i look like the start?" | Higher — borders and fallback chains |
| Conversion | Mutually convertible in O(n) | Mutually convertible in O(n) |
| Streaming text (one char at a time) | No — needs the full string | **Yes** — KMP is online |
| Typical use | Pattern search, string periodicity, suffix-array LCP helpers | Pattern search, periods, automaton construction |

**Gotcha:** The separator character must not occur in either the pattern or the text. Using `'#'` breaks on inputs containing `'#'`. Use a control byte such as `'\1'`, or an explicit index-based split.

---

## 5. Palindromes

### Expand around centre — O(n²)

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

There are `2n − 1` centres (n character centres plus n−1 gap centres); each expands O(n) at worst.

### Manacher's algorithm — O(n)

**Transformation trick:** interleave a sentinel character so that every palindrome becomes odd-length, eliminating the odd/even case split entirely.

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

> **Key insight:** `p[i]` in the transformed string equals the **length** of the palindrome in the original string. The radius in `t` and the length in `s` coincide because of the `#` interleaving — this is why the transformation is worth the extra array rather than just an elegance.

### The mirror reuse

```
      ... [ ------- palindrome centred at `centre` ------- ] ...
            mirror            centre             i      right

  Since the big palindrome is symmetric about `centre`, the neighbourhood of i
  mirrors the neighbourhood of `mirror`. So p[i] >= p[mirror], UNLESS the mirror's
  palindrome would extend past the left edge -- hence the min(right - i, p[mirror])
  clamp. Only the portion beyond `right` needs real comparisons, and `right` never
  decreases, giving O(n) total.
```

| Method | Time | Space | Note |
|---|---|---|---|
| Brute force (check every substring) | O(n³) | O(1) | Never acceptable |
| Expand around centre | O(n²) | O(1) | Fine for n ≤ 10⁴; easy to write correctly |
| DP `dp[l][r]` | O(n²) | O(n²) | Only when you need all palindromic substrings flagged |
| **Manacher** | **O(n)** | O(n) | The optimal answer; worth memorizing |
| Hashing + binary search on radius | O(n log n) | O(n) | Easier to derive under pressure than Manacher |
| Eertree (palindromic tree) | O(n·σ) | O(n·σ) | Counts distinct palindromes, richer structure |

**Gotcha:** Forgetting the `'^'` and `'$'` guards forces explicit bounds checks in the inner `while`, and omitting *both* the guards and the checks reads out of bounds. The guards are not cosmetic.

---

## 6. Trie and Aho-Corasick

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

| Operation | Complexity | Note |
|---|---|---|
| Insert word of length L | O(L) | Independent of the dictionary size |
| Search word of length L | O(L) | Independent of the dictionary size |
| Prefix count | O(L) | Requires the `passCount` field |
| Space | O(total chars × σ) with arrays | Use `unordered_map<char,int>` for sparse/large alphabets |

**Binary trie variant:** inserting 32-bit integers bit-by-bit (MSB first) gives O(32) maximum-XOR-pair queries — greedily walk toward the opposite bit at each level.

### Aho-Corasick (conceptual)

Aho-Corasick = trie + KMP failure links, generalized to multiple patterns.

| Component | Analogue in KMP | Meaning |
|---|---|---|
| Trie | — | All patterns stored as a prefix tree |
| **Failure link** `fail(v)` | `pi[i]` | The node representing the longest proper suffix of `v`'s string that is also some pattern's prefix |
| **Output link** | — | Chain to the next shorter pattern ending at this node (one position can end several patterns) |
| **Goto function** | Character transition | `next[v][c]`, with failure links followed until a transition exists |

Construction:

1. Build the trie over all patterns.
2. BFS from the root. The root's children get `fail = root`.
3. For node `v` with parent `u` and edge character `c`: `fail(v) = next[fail(u)][c]`, resolved through the failure chain.
4. Precompute the "automaton" form so every `(node, char)` pair has an O(1) transition — this removes the failure-walk from the matching loop entirely.

| Metric | Value |
|---|---|
| Build | O(Σ\|patternᵢ\| · σ) |
| Match | O(n + total number of occurrences) |
| Space | O(Σ\|patternᵢ\| · σ) |

| Multi-pattern approach | Complexity | Use when |
|---|---|---|
| Run KMP once per pattern | O(k·n + Σm) | k is tiny (≤ 3) |
| Rabin-Karp with a hash set | O(n + Σm) expected | **All patterns are the same length** |
| **Aho-Corasick** | O(n + Σm + occurrences) | Many patterns, varied lengths — spam filters, IDS rules, DNA motifs |
| Suffix automaton of the text | O(n + Σm) | The text is fixed and the pattern set changes |

> **Key insight:** The practical trigger for Aho-Corasick is "match thousands of keywords against a stream in one pass". Running KMP k times is O(k·n), which is fine at k = 5 and hopeless at k = 10⁵.

**Gotcha:** Output links are not optional. Searching for `{"he", "she", "his", "hers"}` in `"ushers"`: arriving at the node for `"shers"`-prefix `"she"` must also report `"he"`, which ends at the same text position via the output chain. Omitting output links silently loses nested matches.

---

## 7. Suffix Arrays (Conceptual)

A **suffix array** is the sorted order of all suffix starting indices of a string.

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

### Construction methods

| Method | Complexity | Note |
|---|---|---|
| Sort all suffixes with `std::sort` | O(n² log n) | Each comparison is O(n) — only for tiny inputs |
| Prefix doubling + `std::sort` | O(n log² n) | ~30 lines; the standard contest implementation |
| Prefix doubling + radix sort | O(n log n) | Replaces the comparison sort with counting sort |
| DC3 / skew algorithm | O(n) | Linear but intricate; rarely hand-written |
| SA-IS | O(n) | What production libraries use (e.g. `libdivsufsort`) |

**Prefix doubling idea:** sort suffixes by their first 2ᵏ characters. The rank array from step `k` lets any two suffixes be compared on `2^(k+1)` characters in O(1), as a pair of existing ranks. After `log n` doubling rounds every suffix is fully distinguished.

### The LCP array and Kasai's algorithm

`LCP[i]` = length of the longest common prefix of `SA[i-1]` and `SA[i]`. Kasai's algorithm computes it in O(n) by processing suffixes in *original string order* rather than SA order, exploiting the fact that `lcp` drops by at most 1 when moving from suffix `i` to suffix `i+1`.

### Use cases

| Problem | Solution via SA + LCP |
|---|---|
| Count distinct substrings | `n(n+1)/2 − Σ LCP[i]` |
| Longest repeated substring | `max(LCP)` |
| Longest common substring of two strings | Concatenate with a separator, find max LCP spanning both origins |
| Pattern search | Binary search over SA, O(m log n) |
| k-th lexicographic substring | Walk SA with LCP-adjusted counts |
| Burrows-Wheeler Transform (bzip2) | Last column derived directly from SA |
| Longest palindromic substring | SA over `s + '#' + reverse(s)` plus LCP range queries |

| | Suffix array | Suffix tree | Suffix automaton |
|---|---|---|---|
| Space | O(n) ints | O(n·σ) nodes, large constants | O(n·σ) transitions |
| Build | O(n) with SA-IS | O(n) with Ukkonen | O(n) online |
| Ease of implementation | Moderate | Hard | Moderate |
| Substring queries | O(m log n) | O(m) | O(m) |
| Practical preference | **Default choice** | Rarely worth it | Best for counting distinct substrings online |

**Gotcha:** The `$` sentinel must compare *strictly smaller* than every real character and appear exactly once. Without it, a suffix that is a prefix of another sorts ambiguously, and many LCP-based formulas break.

---

## 8. String Matching Algorithm Comparison

| Algorithm | Preprocessing | Matching | Space | Worst case | Prefer when |
|---|---|---|---|---|---|
| Naive | O(1) | O(n·m) | O(1) | O(n·m) | m is tiny, code size matters more than speed |
| **KMP** | O(m) | O(n) | O(m) | O(n+m) | Deterministic guarantee needed; streaming text |
| **Z-algorithm** | O(n+m) | — | O(n+m) | O(n+m) | Same as KMP but easier to derive from scratch |
| **Rabin-Karp** | O(m) | O(n) expected | O(1) | O(n·m) | Multiple equal-length patterns; substring equality queries; 2-D matching |
| Boyer-Moore | O(m+σ) | O(n/m) best | O(m+σ) | O(n·m) | Long patterns, large alphabets — what `grep` uses |
| Boyer-Moore-Horspool | O(m+σ) | O(n) avg, sublinear typical | O(σ) | O(n·m) | Simplified BM; excellent practical constant |
| Two-way (`memmem`) | O(m) | O(n) | O(1) | O(n+m) | glibc's choice: linear worst case, O(1) space |
| **Aho-Corasick** | O(Σm·σ) | O(n + occ) | O(Σm·σ) | O(n + occ) | Many patterns, one text pass |
| Suffix automaton | O(n·σ) | O(m) | O(n·σ) | O(n·σ) | Fixed text, many different pattern queries |
| Suffix array + binary search | O(n) to O(n log n) | O(m log n) | O(n) | — | Fixed text, plus distinct-substring and LCS queries |
| `std::string::find` | — | implementation-defined | O(1) | typically O(n·m) | Prototyping only — no linear guarantee in the standard |

### Selection flowchart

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

**Interview signal:** Asking whether the *text* or the *pattern* is the fixed, reused side. Preprocessing the pattern (KMP) and preprocessing the text (suffix structures) are opposite strategies, and picking the wrong one is a design error that no amount of constant-factor tuning recovers.
