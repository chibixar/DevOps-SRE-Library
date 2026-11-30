# Deep Dive: Bit Manipulation and Bitmask DP

Bit tricks are a small, finite, memorisable toolkit. Bitmask DP is the single technique that turns "n ≤ 20, try all subsets" from an intractable n! into a tractable 2ⁿ·poly. Both show up in FAANG rounds, and both have sharp undefined-behaviour edges in C++ that interviewers probe.

> **Key insight:** `n ≤ 20` in the constraints is a bitmask DP announcement. `n ≤ 12` suggests permutations may still fit. Reading the constraint and naming the technique within the first minute is most of the value.

---

## Operator Reference

| Op | Name | Example (8-bit) | Result | Primary use |
|---|---|---|---|---|
| `a & b` | AND | `1100 & 1010` | `1000` | test/clear bits, masking |
| `a \| b` | OR | `1100 \| 1010` | `1110` | set bits, union of masks |
| `a ^ b` | XOR | `1100 ^ 1010` | `0110` | toggle, pair-cancellation |
| `~a` | NOT | `~00001100` | `11110011` | complement a mask |
| `a << k` | left shift | `0011 << 2` | `1100` | multiply by 2ᵏ, build `1<<i` |
| `a >> k` | right shift | `1100 >> 2` | `0011` | divide by 2ᵏ (unsigned/non-negative) |

### Single-bit idioms

| Goal | Expression | Why |
|---|---|---|
| Test bit i | `(x >> i) & 1` | shift it to position 0, mask |
| Set bit i | `x \|= (1 << i)` | OR forces a 1 |
| Clear bit i | `x &= ~(1 << i)` | AND with all-ones-except-i |
| Toggle bit i | `x ^= (1 << i)` | XOR with 1 flips |
| Set bit i to v (0/1) | `x = (x & ~(1<<i)) \| (v << i)` | clear then set, branchless |
| Low k bits mask | `(1 << k) - 1` | `1<<3 = 1000`, minus 1 = `0111` |
| Clear all bits above k | `x &= (1 << k) - 1` | truncate |
| Is bit i the only set bit | `x == (1 << i)` | — |

**Gotcha:** `1 << i` has type `int`. For `i ≥ 32` this is UB, and for bit 31 the result is `INT_MIN`: the bit lands in the sign bit. Use `1u << i` or `1LL << i` whenever `i` can reach 31. This is covered in detail below and is the most common C++ bit bug in interviews.

---

## The Trick Toolkit

### Isolate / clear the lowest set bit

```cpp
int lowbit(int x)      { return x & -x; }      // keeps ONLY the lowest set bit
int clearLowest(int x) { return x & (x - 1); } // removes the lowest set bit
```

```
x        = 0101 1000
-x       = 1010 1000      (two's complement: ~x + 1)
x & -x   = 0000 1000      <- the lowest set bit, isolated

x - 1    = 0101 0111      (lowest 1 becomes 0, everything below becomes 1)
x & (x-1)= 0101 0000      <- lowest set bit removed
```

- **Why `x & -x` works** — `-x == ~x + 1`. The `+1` ripples through the trailing zeros and stops at the lowest 1, which is the only position where `x` and `-x` agree on a 1.
- **Use `x & -x`** for Fenwick tree index arithmetic and for iterating set bits one at a time.
- **Use `x & (x-1)`** for Brian Kernighan's popcount and for the power-of-two test.

### Power of two

```cpp
bool isPowerOfTwo(int x) { return x > 0 && (x & (x - 1)) == 0; }
```

- **The `x > 0` guard is mandatory.** `x = 0` gives `0 & -1 == 0` → false positive. Negative `x` can also pass (`INT_MIN` is `1000…0`, and `INT_MIN & (INT_MIN-1)` overflows/evaluates to 0).
- **Round up to the next power of two:** `1u << (32 - __builtin_clz(x - 1))` for `x > 1`, or `std::bit_ceil` in C++20.

### Counting set bits

```cpp
#include <cstdint>

// 1. Compiler intrinsic — O(1), lowers to the POPCNT instruction on x86-64.
int popcountFast(unsigned x) { return __builtin_popcount(x); }
int popcountFast64(unsigned long long x) { return __builtin_popcountll(x); }

// 2. Brian Kernighan — O(number of set bits), not O(word width).
int popcountKernighan(unsigned x) {
    int c = 0;
    while (x) { x &= x - 1; ++c; }
    return c;
}

// 3. SWAR / parallel bit count — O(1), branchless, portable, no intrinsic.
int popcountSWAR(uint32_t x) {
    x = x - ((x >> 1) & 0x55555555u);
    x = (x & 0x33333333u) + ((x >> 2) & 0x33333333u);
    x = (x + (x >> 4)) & 0x0F0F0F0Fu;
    return static_cast<int>((x * 0x01010101u) >> 24);
}
```

| Method | Cost | Portability | When to use |
|---|---|---|---|
| `__builtin_popcount` | 1 cycle with `-mpopcnt`, ~10 without | GCC/Clang; MSVC uses `__popcnt` | default in interviews |
| `std::popcount` (C++20) | same, standard | C++20 only | if C++20 is allowed |
| Brian Kernighan | O(popcount) | universal | sparse masks, or when asked "no builtins" |
| SWAR | O(1) branchless | universal | when asked for the manual constant-time version |

> **Key insight:** if asked to count bits "without built-ins", give Brian Kernighan first (it is 4 lines and the loop invariant is explainable) and mention SWAR as the branchless O(1) alternative. Writing SWAR from memory with no explanation looks like memorisation.

### Other intrinsics worth knowing

| Intrinsic | Meaning | Precondition |
|---|---|---|
| `__builtin_clz(x)` | count leading zeros | **UB if x == 0** |
| `__builtin_ctz(x)` | count trailing zeros = index of lowest set bit | **UB if x == 0** |
| `__builtin_parity(x)` | popcount mod 2 | none |
| `__builtin_ffs(x)` | 1-based index of lowest set bit, 0 if x==0 | safe on 0 |
| `31 - __builtin_clz(x)` | floor(log2(x)) | x > 0 |

**Gotcha:** `__builtin_clz(0)` and `__builtin_ctz(0)` are **undefined behaviour**, not "return 32". On most hardware they happen to return 32 or garbage depending on the compiler's lowering. Always guard. Interviewers who write C++ daily will ask about this.

### Swap without a temporary

```cpp
void xorSwap(int& a, int& b) {
    if (&a == &b) return;      // MANDATORY: self-swap zeroes the value
    a ^= b;
    b ^= a;
    a ^= b;
}
```

- **Correct but useless in practice.** `std::swap` compiles to the same or better code and is readable. Present it as a party trick, immediately flag the aliasing bug, and say you would never ship it.
- **The aliasing bug** — if `a` and `b` are the same object, `a ^= b` sets it to 0 and the value is destroyed. Spotting this unprompted is the actual signal being tested.

### XOR properties and the "single number" family

| Property | Statement |
|---|---|
| Self-inverse | `x ^ x == 0` |
| Identity | `x ^ 0 == x` |
| Commutative | `a ^ b == b ^ a` |
| Associative | `(a ^ b) ^ c == a ^ (b ^ c)` |
| Involution | `a ^ b ^ b == a` |

Together these mean: **XOR of a multiset cancels every element that appears an even number of times**, regardless of order.

```cpp
#include <vector>

// I. Every element appears twice except one. O(n) time, O(1) space.
int singleNumber(const std::vector<int>& nums) {
    int acc = 0;
    for (int v : nums) acc ^= v;
    return acc;
}

// II. Every element appears twice except TWO. O(n) time, O(1) space.
std::vector<int> singleNumberTwoDistinct(const std::vector<int>& nums) {
    unsigned xorAll = 0;
    for (int v : nums) xorAll ^= static_cast<unsigned>(v);
    unsigned diffBit = xorAll & (~xorAll + 1);     // lowest set bit, overflow-safe
    unsigned a = 0, b = 0;
    for (int v : nums) {
        if (static_cast<unsigned>(v) & diffBit) a ^= static_cast<unsigned>(v);
        else                                     b ^= static_cast<unsigned>(v);
    }
    return {static_cast<int>(a), static_cast<int>(b)};
}

// III. Every element appears THREE times except one. Bit-by-bit mod 3.
int singleNumberThrice(const std::vector<int>& nums) {
    int ones = 0, twos = 0;
    for (int v : nums) {
        ones = (ones ^ v) & ~twos;    // seen once, not twice
        twos = (twos ^ v) & ~ones;    // seen twice, not once
    }
    return ones;                      // seen three times -> cleared from both
}

// IV. Missing number from 0..n. XOR indices against values.
int missingNumber(const std::vector<int>& nums) {
    int n = static_cast<int>(nums.size());
    int acc = n;
    for (int i = 0; i < n; ++i) acc ^= i ^ nums[i];
    return acc;
}
```

- **Why II works** — `xorAll` is `a ^ b`, and any set bit in it is a position where `a` and `b` differ. Partitioning on that bit puts `a` and `b` in different buckets while keeping every duplicate pair together. Each bucket then reduces to case I.
- **Why `~xorAll + 1` instead of `-xorAll`** — identical for unsigned, but avoids `-INT_MIN` signed overflow UB if you keep the value signed.
- **Why III works** — `ones`/`twos` form a 2-bit counter per bit position, incrementing mod 3. A bit seen three times is cleared from both accumulators; the unique element's bits survive in `ones`.
- **The general "appears k times except one" solution** — count set bits per position across all numbers, take each count mod k. O(32n), always correct, and the one to state if you cannot derive the mod-3 trick live.

**Interview signal:** the first XOR question is a warm-up. The real test is whether you can explain *why* XOR cancellation makes order irrelevant — that is the associativity + commutativity + self-inverse argument in one sentence.

---

## Enumerating Subsets and Submasks

### All subsets of an n-element set

```cpp
#include <vector>

void enumerateAllSubsets(int n) {
    for (int mask = 0; mask < (1 << n); ++mask) {
        for (int i = 0; i < n; ++i) {
            if (mask & (1 << i)) { /* element i is in this subset */ }
        }
    }
}

// Faster inner loop: visit only the set bits, O(popcount) instead of O(n).
void enumerateSetBits(int mask) {
    for (int m = mask; m; m &= m - 1) {
        int i = __builtin_ctz(static_cast<unsigned>(m));   // index of lowest set bit
        (void)i;
    }
}
```

Total cost: **O(n · 2ⁿ)** for the naive inner loop, **O(2ⁿ · average popcount) = O(n · 2ⁿ / 2)** for the set-bits-only version — same asymptotics, 2× constant improvement.

### All SUBMASKS of a given mask

This is the idiom that unlocks subset-partition DP.

```cpp
void enumerateSubmasks(int m) {
    for (int s = m; s; s = (s - 1) & m) {
        /* s ranges over every non-empty submask of m */
    }
    // the empty submask (s == 0) is excluded by the loop condition; handle separately
}
```

**How `(s - 1) & m` works:**

```
m = 1 0 1 1 0        (bits 1, 2, 4 set)

s = 10110            start at m itself
s-1=10101            borrow propagates through the low zeros
(s-1)&m = 10100      -> next submask (bits 2, 4)

s = 10100
s-1=10011
(s-1)&m = 10010      -> (bit 1, 4)

s = 10010 -> 10000 -> 00110 -> 00100 -> 00010 -> 0 (loop ends)
```

- **The mental model** — restrict attention to the set bits of `m` and treat them as a compressed integer. Subtracting 1 decrements that compressed integer; `& m` re-projects it back onto `m`'s bit positions. The loop is therefore a plain countdown in a smaller number system, visiting every submask exactly once in descending order.
- **Including the empty submask** — the `s != 0` condition excludes it. Either handle `s = 0` before/after the loop, or use `for (int s = m; ; s = (s-1) & m) { …; if (s == 0) break; }`.

**Total cost over all masks:** iterating submasks of every mask of n bits is

```
Σ over all masks m of 2^popcount(m)  =  Σ_{k=0}^{n} C(n,k) · 2^k  =  3^n
```

**O(3ⁿ)**, by the binomial theorem. For n = 16 that is 43M — fast enough. For n = 20 it is 3.5 billion — too slow. Knowing the 3ⁿ bound and the n ≈ 16 cutoff is the memorable number here.

**Gotcha:** writing `for (int s = m; s > 0; s = (s-1) & m)` is correct only because masks are non-negative. If `m` has bit 31 set and is stored as a signed `int`, `s > 0` fails immediately. Use `unsigned` for masks wider than 30 bits.

---

## Bitmask DP

**The pattern:** the state is a subset of items already processed, encoded as an integer. `dp[mask][extra]` where `mask` has n bits.

| Signal in the problem | Technique |
|---|---|
| n ≤ 20, "visit every node/assign every task" | bitmask DP over subsets, O(2ⁿ · n) or O(2ⁿ · n²) |
| n ≤ 16, "partition into groups" | submask enumeration, O(3ⁿ) |
| n ≤ 12, "try every ordering" | plain permutations may suffice, O(n!) |
| n ≤ 40, subset-sum style | meet in the middle, O(2^(n/2)) |

### Travelling Salesman Problem (Held–Karp)

**State:** `dp[mask][i]` = minimum cost of a path that starts at city 0, has visited exactly the cities in `mask`, and currently sits at city `i` (so bit `i` of `mask` is set).

**Transition:** extend to any unvisited `j`: `dp[mask | (1<<j)][j] = min(…, dp[mask][i] + cost[i][j])`.

```cpp
#include <algorithm>
#include <limits>
#include <vector>

// dist is an n x n matrix; returns the minimum Hamiltonian cycle cost from city 0.
long long tsp(const std::vector<std::vector<long long>>& dist) {
    const int n = static_cast<int>(dist.size());
    const long long INF = std::numeric_limits<long long>::max() / 4;
    const int FULL = 1 << n;

    std::vector<std::vector<long long>> dp(FULL, std::vector<long long>(n, INF));
    dp[1][0] = 0;                                  // start at city 0, only it visited

    for (int mask = 1; mask < FULL; ++mask) {
        if (!(mask & 1)) continue;                 // city 0 is always in the path
        for (int i = 0; i < n; ++i) {
            if (!(mask & (1 << i)) || dp[mask][i] == INF) continue;
            // Iterate only over cities NOT yet visited.
            int remaining = ~mask & (FULL - 1);
            for (int r = remaining; r; r &= r - 1) {
                int j = __builtin_ctz(static_cast<unsigned>(r));
                int next = mask | (1 << j);
                dp[next][j] = std::min(dp[next][j], dp[mask][i] + dist[i][j]);
            }
        }
    }

    long long best = INF;
    for (int i = 1; i < n; ++i)
        if (dp[FULL - 1][i] != INF)
            best = std::min(best, dp[FULL - 1][i] + dist[i][0]);   // close the cycle
    return n == 1 ? 0 : best;
}
```

| Aspect | Value |
|---|---|
| States | 2ⁿ · n |
| Transitions per state | O(n) |
| **Time** | **O(2ⁿ · n²)** |
| **Space** | **O(2ⁿ · n)** |
| Feasible n | ~20 (2²⁰·20 = 21M longs ≈ 168 MB — tight; n = 18 is comfortable) |
| vs brute force | O(n!) → n=20 is 2.4·10¹⁸, utterly infeasible |

- **Why fix city 0 as the start** — a cycle has no distinguished start, so fixing one removes an n-fold symmetry for free. Forgetting this costs a factor of n and signals you have not thought about the structure.
- **Path vs cycle** — for the open-path ("visiting salesman") version, drop the `+ dist[i][0]` and take `min over i of dp[FULL-1][i]`.
- **Memory is the real constraint, not time.** `dp` is 2ⁿ·n entries. Mention that an iterative-over-mask layout is cache-friendly because `mask | (1<<j) > mask` always, so you only ever write forward.
- **`INF/4` not `LLONG_MAX`** — adding a cost to `LLONG_MAX` overflows. Dividing the sentinel gives headroom. This is a correctness detail that catches people.

### Assignment problem — n tasks to n workers

**Observation that halves the state space:** if `mask` has `k` bits set, you have assigned exactly `k` workers, so the worker index is `popcount(mask)` — it does not need to be part of the state.

```cpp
#include <algorithm>
#include <limits>
#include <vector>

// cost[worker][task]; assign each of n workers exactly one distinct task.
long long minAssignmentCost(const std::vector<std::vector<long long>>& cost) {
    const int n = static_cast<int>(cost.size());
    const long long INF = std::numeric_limits<long long>::max() / 4;
    std::vector<long long> dp(1 << n, INF);
    dp[0] = 0;

    for (int mask = 0; mask < (1 << n); ++mask) {
        if (dp[mask] == INF) continue;
        int worker = __builtin_popcount(static_cast<unsigned>(mask));
        if (worker == n) continue;
        for (int task = 0; task < n; ++task) {
            if (mask & (1 << task)) continue;
            int next = mask | (1 << task);
            dp[next] = std::min(dp[next], dp[mask] + cost[worker][task]);
        }
    }
    return dp[(1 << n) - 1];
}
```

- **Time O(2ⁿ · n), space O(2ⁿ).** The popcount trick removes an entire dimension versus the naive `dp[mask][worker]`.
- **Hungarian algorithm is O(n³)** and beats this for n > 20. Mention it exists; do not attempt to write it in 45 minutes.

### Partition into groups (submask DP)

```cpp
#include <algorithm>
#include <limits>
#include <vector>

// groupCost[mask] = cost of putting exactly the elements of `mask` into one group.
// Returns the minimum total cost of partitioning all n elements into groups.
int minPartitionCost(int n, const std::vector<int>& groupCost) {
    const int FULL = 1 << n;
    const int INF = std::numeric_limits<int>::max() / 4;
    std::vector<int> dp(FULL, INF);
    dp[0] = 0;

    for (int mask = 1; mask < FULL; ++mask) {
        // Force the lowest unassigned element into the group -> avoids counting
        // the same partition once per group ordering.
        int lowest = mask & -mask;
        for (int sub = mask; sub; sub = (sub - 1) & mask) {
            if (!(sub & lowest)) continue;
            if (groupCost[sub] >= INF || dp[mask ^ sub] >= INF) continue;
            dp[mask] = std::min(dp[mask], dp[mask ^ sub] + groupCost[sub]);
        }
    }
    return dp[FULL - 1];
}
```

- **O(3ⁿ) time** from the submask bound derived earlier. Practical to n ≈ 16.
- **The `lowest` pin is an optimisation, not a correctness fix** — without it the answer is still right, but each partition is explored `k!` times for k groups. With it, each partition is reached exactly once.

**Gotcha:** `dp` sized `1 << n` with `n = 20` and 8-byte entries is 8 MB — fine. With `n = 25` it is 268 MB — not fine. Always compute the memory out loud: `2ⁿ × sizeof(entry) × extra_dimension`.

---

## C++ Pitfalls

These are the details interviewers with real C++ experience use to separate "knows bit tricks" from "knows C++".

### 1. Shifting by ≥ the width is UB

```cpp
void shiftWidthUB(int k) {
    int x = 1;
    int a = x << 32;   // UNDEFINED BEHAVIOUR for 32-bit int, not "0"
    int b = x << -1;   // UNDEFINED BEHAVIOUR: negative shift count
    long long c = 1LL << 64;   // UNDEFINED BEHAVIOUR for 64-bit long long
    int d = x << k;    // UB whenever k < 0 or k >= 32 -- must be range-checked
    (void)a; (void)b; (void)c; (void)d;
}
```

- On x86 the hardware shift instruction masks the count by 63 (or 31), so `x << 32` often yields `x` — the worst kind of bug, since it "works" inconsistently across `-O0` and `-O2`.
- Standard wording: shifting by an amount `>= ` the promoted operand width is UB in C++17 (and still UB in C++20).

### 2. `1 << 31` overflows signed int

```cpp
int  a = 1 << 31;        // INT_MIN: implementation-defined in C++14/17, defined in C++20
unsigned b = 1u << 31;   // fine: 2147483648u
long long c = 1LL << 31; // fine: 2147483648
long long d = 1 << 31;   // STILL BROKEN: the shift happens in int, THEN widens
```

- **`1 << 31` where you meant `1LL << 31`** is the single most common bit bug in competitive and interview C++. The promotion to `long long` happens *after* the shift.
- **Rule:** if the shift amount can reach 31, write `1LL` (or `1u`). Make it a reflex, not a case-by-case decision.

### 3. Right shift of negative values

```cpp
void shiftRightSignedness() {
    int x = -8;
    int a = x >> 1;   // implementation-defined before C++20; arithmetic
                      // (sign-extending) on every mainstream compiler -> -4.
                      // C++20 made arithmetic shift REQUIRED.
    unsigned u = 0xFFFFFFF8u;
    unsigned b = u >> 1;   // always logical (zero-fill) -> 0x7FFFFFFC
    (void)a; (void)b;
}
```

- **Use `unsigned` for anything that is a bit pattern rather than a number.** Masks, hashes, bit sets: `unsigned` or `uint32_t`.
- **`-1 >> 1 == -1`** with arithmetic shift, so "shift right until zero" loops never terminate on negative inputs. Guard or cast.

### 4. `~0` vs `~0u` and mask sizing

```cpp
unsigned lowBitsMask(int k) {
    int all1 = ~0;             // -1; all bits set, but signed
    unsigned allU = ~0u;       // 0xFFFFFFFF, unambiguous
    int lowK = (1 << k) - 1;   // breaks for k == 31 (UB) and k == 32 (UB)
    (void)all1; (void)allU; (void)lowK;
    return (k >= 32) ? ~0u : ((1u << k) - 1u);   // the safe form
}
```

### 5. `std::vector<bool>` is not a bit container you can address

- It is a bit-packed specialisation, `operator[]` returns a proxy, and you cannot take `&v[i]`. Use `std::bitset<N>` for fixed N (and it supports `count()`, `any()`, `<<`, `&`) or `std::vector<char>` when you need real addressable bools.

### 6. Mixing signed and unsigned in comparisons

```cpp
bool signedUnsignedTrap() {
    int i = -1;
    unsigned u = 1;
    return i < static_cast<int>(u);   // true. Written as `i < u` it is FALSE,
                                      // because i converts to 4294967295.
}
```

- Compile with `-Wall -Wextra -Wsign-compare`. Mentioning that you would enable these warnings is a small professionalism signal.

### Summary table

| Pitfall | Broken | Correct |
|---|---|---|
| Bit 31 of a 64-bit value | `1 << 31` | `1LL << 31` |
| Shift by variable up to 63 | `1 << k` | `1ULL << k` |
| `clz`/`ctz` on possibly-zero | `__builtin_ctz(x)` | `x ? __builtin_ctz(x) : 32` |
| Right shift as division | `x >> 1` for signed x | `x / 2`, or cast to unsigned |
| Full-width mask | `(1 << 32) - 1` | `~0u` or `0xFFFFFFFFu` |
| Submask loop on bit-31 mask | `for (int s = m; s > 0; …)` | use `unsigned` |
| Negating for lowbit | `-x` on `INT_MIN` | `(~x + 1)` on unsigned |

**Interview signal:** proactively writing `1LL << i` and saying "in case i reaches 31" without being asked is a reliable senior tell in C++ rounds.

---

## Common Bit-Trick Problems — One-Line Solutions

| Problem | Solution |
|---|---|
| Single number (all pairs but one) | `acc ^= v` over all |
| Missing number from 0..n | `acc ^= i ^ nums[i]`, seeded with `n` |
| Find duplicate + missing in 1..n | XOR all + all indices, split on `lowbit` |
| Two single numbers | XOR all, split on `xorAll & -xorAll` |
| Single number, others appear 3× | `ones/twos` mod-3 counter, or per-bit count % 3 |
| Count set bits | `__builtin_popcount(x)` |
| Count bits for 0..n | `dp[i] = dp[i >> 1] + (i & 1)` |
| Power of two | `x > 0 && (x & (x-1)) == 0` |
| Power of four | `x > 0 && (x & (x-1)) == 0 && (x & 0x55555555u)` |
| Next power of two | `1u << (32 - __builtin_clz(x - 1))` |
| Reverse bits of a 32-bit word | 5 SWAR swap-and-mask steps, or loop 32× |
| Swap two values | `std::swap` (XOR trick has an aliasing bug) |
| Sum of two ints without `+` | `while (b) { int c = (a&b)<<1; a ^= b; b = c; }` |
| Multiply by 2ᵏ / divide by 2ᵏ | `x << k` / `x >> k` for non-negative x |
| Absolute value, branchless | `(x ^ (x >> 31)) - (x >> 31)` |
| Min of two, branchless | `b ^ ((a ^ b) & -(a < b))` |
| Check opposite signs | `(a ^ b) < 0` |
| Toggle case of an ASCII letter | `c ^= 32` |
| Turn off the lowest set bit | `x & (x - 1)` |
| Isolate the lowest set bit | `x & -x` |
| Index of lowest set bit | `__builtin_ctz(x)` (guard x != 0) |
| floor(log2(x)) | `31 - __builtin_clz(x)` |
| Gray code of i | `i ^ (i >> 1)` |
| Is x a subset of mask m | `(x & m) == x` |
| Iterate submasks of m | `for (s = m; s; s = (s-1) & m)` |
| Maximum XOR pair in an array | bitwise trie, see `advanced-data-structures.deep-dive.md` |
| Subsets of an array (n ≤ 20) | iterate `mask` from 0 to `2ⁿ-1` |
| Bitwise AND of a number range [m,n] | strip differing low bits: common prefix of m and n |

---

## Cross-references

- **Bitwise trie for max-XOR, and Fenwick's `i & -i` indexing** — `advanced-data-structures.deep-dive.md`
- **Bitmask as the memoisation key over a recursive search** — `dynamic-programming-mastery.deep-dive.md`
- **Subset enumeration as backtracking, and the N-Queens bitmask variant** — `backtracking-and-combinatorics.deep-dive.md`
- **Shortest Hamiltonian path on a weighted graph (TSP's graph framing)** — `graph-algorithms-mastery.deep-dive.md`
- **Rolling hashes and bit-packed string state** — `string-algorithms-kmp-hashing.deep-dive.md`
- **`std::atomic` bit operations and lock-free flag manipulation** — `concurrency-interview-problems.deep-dive.md`
