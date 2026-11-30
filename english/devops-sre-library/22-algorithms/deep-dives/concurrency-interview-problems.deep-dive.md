# Deep Dive: Concurrency Interview Problems

The slice of concurrency that appears in **coding** rounds: small, self-contained synchronisation puzzles judged on correctness under adversarial scheduling. This is distinct from distributed-systems design (consensus, replication, partitioning) — for that see `../../15-architecture-patterns/` and `../../17-system-design/system-design.md`.

> **Key insight:** these problems are not scored on cleverness. They are scored on whether you reach for the *correct* primitive, use the predicate form of `wait`, and can articulate why your code has no race. A plain mutex solution that is obviously correct beats a lock-free solution you cannot justify.

---

## C++ Threading Primitives

| Primitive | Header | Purpose | Interview-critical detail |
|---|---|---|---|
| `std::thread` | `<thread>` | spawn an OS thread | must `join()` or `detach()` before destruction or `std::terminate` fires |
| `std::jthread` (C++20) | `<thread>` | auto-joining thread | RAII join + cooperative `stop_token`; mention if C++20 is allowed |
| `std::mutex` | `<mutex>` | mutual exclusion | **not** recursive; locking twice from one thread is UB |
| `std::recursive_mutex` | `<mutex>` | re-entrant lock | a design smell; usually means your locking boundary is wrong |
| `std::shared_mutex` | `<shared_mutex>` | reader/writer lock | `lock_shared()` for readers; only pays off with long, read-dominant critical sections |
| `std::lock_guard` | `<mutex>` | scoped RAII lock | zero overhead, cannot unlock early, cannot be used with a condvar |
| `std::unique_lock` | `<mutex>` | movable RAII lock | **required** by `condition_variable::wait`; supports deferred/timed/manual unlock |
| `std::scoped_lock` (C++17) | `<mutex>` | lock N mutexes at once | **deadlock-free** multi-lock via an ordering algorithm; the modern answer |
| `std::condition_variable` | `<condition_variable>` | block until a predicate holds | always use the predicate overload of `wait` |
| `std::atomic<T>` | `<atomic>` | lock-free single-object ops | `is_lock_free()`; default ordering is `seq_cst` |
| `std::atomic_flag` | `<atomic>` | guaranteed lock-free bool | the only type the standard *guarantees* is lock-free |
| `std::call_once` + `std::once_flag` | `<mutex>` | run an initialiser exactly once | thread-safe, exception-aware (a throwing initialiser leaves the flag unset) |
| `std::future` / `std::promise` | `<future>` | one-shot value/exception transfer | `future::get()` blocks; exceptions propagate across the thread boundary |
| `std::async` | `<future>` | launch + future in one call | `std::launch::async` is required or it may run lazily on `get()` |
| `std::counting_semaphore` (C++20) | `<semaphore>` | permit counting | pre-C++20 you implement it from mutex + condvar |
| `std::latch` / `std::barrier` (C++20) | `<latch>`, `<barrier>` | phase synchronisation | latch is one-shot, barrier is reusable |

### `lock_guard` vs `unique_lock` vs `scoped_lock`

| | `lock_guard` | `unique_lock` | `scoped_lock` |
|---|---|---|---|
| Overhead | none | one bool (ownership flag) | none |
| Manual `unlock()`/`lock()` | ✗ | ✓ | ✗ |
| Movable | ✗ | ✓ | ✗ |
| Works with `condition_variable` | ✗ | ✓ | ✗ |
| Multiple mutexes, deadlock-free | ✗ | needs `std::lock` + adopt | ✓ natively |
| Default choice | single mutex, simple scope | condvar waits, deferred locking | two or more mutexes |

**Gotcha:** `std::lock_guard<std::mutex> lk;` without naming the variable — `std::lock_guard<std::mutex>(m);` — creates a **temporary that is destroyed immediately**, releasing the lock on the same line. This is a real, silent bug. Always name the guard.

---

## Producer / Consumer with a Bounded Buffer

The canonical problem. Two condition variables (not one), the predicate form of `wait`, and a clean shutdown path.

```cpp
#include <condition_variable>
#include <mutex>
#include <optional>
#include <queue>
#include <cstddef>

template <typename T>
class BoundedBuffer {
    std::queue<T> q;
    const std::size_t capacity;
    mutable std::mutex m;
    std::condition_variable notFull;    // producers wait here
    std::condition_variable notEmpty;   // consumers wait here
    bool closed = false;

public:
    explicit BoundedBuffer(std::size_t cap) : capacity(cap) {}

    // Returns false if the buffer was closed before the item could be pushed.
    bool push(T item) {
        std::unique_lock<std::mutex> lk(m);
        notFull.wait(lk, [this] { return q.size() < capacity || closed; });
        if (closed) return false;
        q.push(std::move(item));
        lk.unlock();                    // unlock BEFORE notify: avoids hurry-up-and-wait
        notEmpty.notify_one();
        return true;
    }

    // Returns std::nullopt when the buffer is closed AND drained.
    std::optional<T> pop() {
        std::unique_lock<std::mutex> lk(m);
        notEmpty.wait(lk, [this] { return !q.empty() || closed; });
        if (q.empty()) return std::nullopt;        // closed and drained
        T item = std::move(q.front());
        q.pop();
        lk.unlock();
        notFull.notify_one();
        return item;
    }

    void close() {
        {
            std::lock_guard<std::mutex> lk(m);
            closed = true;
        }
        notFull.notify_all();           // wake EVERYONE so they can observe `closed`
        notEmpty.notify_all();
    }

    std::size_t size() const {
        std::lock_guard<std::mutex> lk(m);
        return q.size();
    }
};
```

### Every design decision, justified

- **Two condition variables, not one** — with a single condvar, `notify_one` might wake a producer when you needed a consumer, and the thread goes straight back to sleep. That is a **lost wakeup** that can deadlock a full-buffer/empty-buffer boundary. One condvar per wait *reason*.
- **Predicate form of `wait`** — `wait(lk, pred)` is exactly equivalent to `while (!pred()) wait(lk);`. The loop is mandatory because of:
  - **Spurious wakeups** — POSIX and C++ both permit `wait` to return with no corresponding notify. This is not theoretical; it happens on real systems when a signal interrupts the futex.
  - **Stolen wakeups** — another thread may win the mutex after the notify and consume the item before the woken thread reacquires. The condition that was true at notify time is false at wake time.
- **`if` instead of `while` is the classic bug.** Interviewers specifically look for this. Writing `wait(lk, pred)` makes it structurally impossible.
- **`mutable std::mutex`** — so `size()` can be `const` while still locking.
- **Unlock before notify** — if you notify while holding the lock, the woken thread immediately blocks on that same lock. Not incorrect, but it costs an extra context switch ("hurry up and wait"). Mentioning this is a depth signal.
- **`notify_all` in `close()`** — `notify_one` could wake a single thread that returns, leaving others blocked forever. Shutdown must wake everyone.
- **`std::optional<T>` return** — distinguishes "got an item" from "the stream ended" without a sentinel value or an out-parameter.

### Complexity and liveness

| Property | Guarantee |
|---|---|
| `push` / `pop` | O(1) amortised plus blocking time |
| Mutual exclusion | guaranteed by the mutex |
| Deadlock freedom | yes — a single mutex, never held across another acquisition |
| Starvation freedom | **not** guaranteed — `std::mutex` and condvars are not FIFO-fair |
| Memory | O(capacity) |

**Gotcha:** if the interviewer asks for fairness, note that neither `std::mutex` nor `std::condition_variable` offers FIFO ordering. Fairness requires an explicit ticket mechanism (each waiter takes a ticket number and waits on `now_serving == my_ticket`). Do not claim fairness you do not have.

---

## Classic Interview Problems

### 1. Print "FooBar" alternately with two threads

Two threads, n iterations each, output must be `FooBarFooBar…`.

```cpp
#include <condition_variable>
#include <functional>
#include <mutex>

class FooBar {
    int n;
    std::mutex m;
    std::condition_variable cv;
    bool fooTurn = true;

public:
    explicit FooBar(int count) : n(count) {}

    void foo(const std::function<void()>& printFoo) {
        for (int i = 0; i < n; ++i) {
            std::unique_lock<std::mutex> lk(m);
            cv.wait(lk, [this] { return fooTurn; });
            printFoo();
            fooTurn = false;
            lk.unlock();
            cv.notify_one();
        }
    }

    void bar(const std::function<void()>& printBar) {
        for (int i = 0; i < n; ++i) {
            std::unique_lock<std::mutex> lk(m);
            cv.wait(lk, [this] { return !fooTurn; });
            printBar();
            fooTurn = true;
            lk.unlock();
            cv.notify_one();
        }
    }
};
```

- **One condvar is sufficient here** because there are exactly two waiters with complementary predicates — a `notify_one` can only wake the other thread, and if it spuriously wakes the same thread, the predicate sends it back to sleep.
- **Generalising to k threads in round-robin:** replace `bool fooTurn` with `int turn`, predicate `turn % k == myId`, and use `notify_all` (with k > 2, `notify_one` may wake the wrong waiter and stall).
- **Why not two semaphores** — two binary semaphores (`fooSem` initialised to 1, `barSem` to 0) is also a correct and arguably cleaner solution. Mention both; the semaphore version shows you know the primitive maps directly onto the problem.

### 2. Thread-safe counter — and why `++` is not atomic

```cpp
// BROKEN under concurrency.
int counter = 0;
void increment() { ++counter; }
```

`++counter` compiles to three separate operations:

```
  mov  eax, [counter]      ; 1. LOAD
  add  eax, 1              ; 2. MODIFY
  mov  [counter], eax      ; 3. STORE

Interleaving with two threads, counter starts at 0:

  T1: LOAD  -> eax = 0
  T2: LOAD  -> eax = 0
  T1: ADD   -> eax = 1
  T2: ADD   -> eax = 1
  T1: STORE -> counter = 1
  T2: STORE -> counter = 1      <- one increment LOST
```

Worse: concurrent unsynchronised access to a non-atomic `int` is a **data race**, which is undefined behaviour in C++. The compiler may hoist the load out of a loop entirely, producing an infinite loop or a constant-folded result. "It just loses an update sometimes" understates it.

```cpp
#include <atomic>
#include <mutex>

// Option A: atomic. Lock-free on every mainstream platform, single instruction.
class AtomicCounter {
    std::atomic<long long> value{0};
public:
    void increment() { value.fetch_add(1, std::memory_order_relaxed); }
    long long get() const { return value.load(std::memory_order_relaxed); }
};

// Option B: mutex. Necessary once the critical section is more than one operation.
class MutexCounter {
    long long value = 0;
    mutable std::mutex m;
public:
    void increment() { std::lock_guard<std::mutex> lk(m); ++value; }
    long long get() const { std::lock_guard<std::mutex> lk(m); return value; }
};
```

- **`relaxed` is correct for a pure counter** — you need atomicity (no lost updates) but no ordering relationship with other memory. Nothing is published alongside the count.
- **`relaxed` is wrong the moment the counter guards something** — e.g. "when the count hits 0, free the object" needs `acq_rel` on the decrement and an `acquire` fence before the free.
- **`value++` on an `atomic` is `seq_cst`** by default, but on x86 a read-modify-write compiles to the same `lock`-prefixed instruction (`lock xadd` / `lock add`) as `relaxed`, with no extra barrier; on weakly ordered CPUs such as ARM `seq_cst` can cost more. Being explicit with `fetch_add(1, relaxed)` shows intent.

### 3. Implementing a semaphore (pre-C++20)

```cpp
#include <condition_variable>
#include <mutex>

class Semaphore {
    int count;
    std::mutex m;
    std::condition_variable cv;

public:
    explicit Semaphore(int initial = 0) : count(initial) {}

    void acquire() {                       // P / wait / down
        std::unique_lock<std::mutex> lk(m);
        cv.wait(lk, [this] { return count > 0; });
        --count;
    }

    void release(int n = 1) {              // V / signal / up
        {
            std::lock_guard<std::mutex> lk(m);
            count += n;
        }
        if (n == 1) cv.notify_one();
        else        cv.notify_all();
    }

    bool tryAcquire() {
        std::lock_guard<std::mutex> lk(m);
        if (count <= 0) return false;
        --count;
        return true;
    }
};
```

- **A binary semaphore is not a mutex.** A mutex has an owner and must be released by the locking thread; a semaphore has no ownership and can be released by any thread. That ownership distinction is the interview answer.
- **C++20** provides `std::counting_semaphore<N>` and `std::binary_semaphore`. Say so, then show the hand-rolled version, since most interviews still assume C++17.
- **`release(n)` needs `notify_all`** — waking one thread when n permits became available wastes n-1 of them.

### 4. Dining Philosophers — deadlock avoidance by lock ordering

Five philosophers, five forks, each needs both neighbours' forks. Naive "pick up left, then right" deadlocks when all five grab left simultaneously.

```
      P0
   F0    F4
P1          P4          Each Pi needs forks F(i) and F((i+1) % 5).
   F1    F3             All grab left at once -> circular wait -> deadlock.
      P2  F2  P3
```

```cpp
#include <algorithm>
#include <array>
#include <functional>
#include <mutex>

class DiningPhilosophers {
    std::array<std::mutex, 5> forks;

public:
    void wantsToEat(int philosopher,
                    const std::function<void()>& pickLeftFork,
                    const std::function<void()>& pickRightFork,
                    const std::function<void()>& eat,
                    const std::function<void()>& putLeftFork,
                    const std::function<void()>& putRightFork) {
        int left  = philosopher;
        int right = (philosopher + 1) % 5;

        // Resource hierarchy: always acquire the lower-numbered fork first.
        int first  = std::min(left, right);
        int second = std::max(left, right);

        std::lock_guard<std::mutex> lk1(forks[first]);
        std::lock_guard<std::mutex> lk2(forks[second]);

        pickLeftFork();
        pickRightFork();
        eat();
        putRightFork();
        putLeftFork();
    }
};
```

**Correct solutions and the Coffman condition each one breaks:**

| Solution | Mechanism | Coffman condition broken |
|---|---|---|
| **Resource hierarchy** (above) | always lock the lower-indexed fork first | **circular wait** |
| **Asymmetry** | odd philosophers take right-then-left | **circular wait** |
| **Waiter / arbitrator** | a semaphore permitting only 4 diners at once | **circular wait** (pigeonhole: with 4 diners and 5 forks someone always eats) |
| **`std::scoped_lock`** | all-or-nothing multi-acquire | **hold and wait** |
| **`try_lock` + backoff** | release the first fork on failure, retry | **no preemption** |

The idiomatic C++17 version:

```cpp
#include <array>
#include <mutex>

void eatIdiomatic(std::array<std::mutex, 5>& forks, int left, int right) {
    // std::scoped_lock uses a deadlock-avoidance algorithm internally.
    std::scoped_lock lk(forks[left], forks[right]);   // order-independent, deadlock-free
    // ... eat ...
}
```

- **`std::scoped_lock` is the answer an experienced C++ engineer gives.** It implements the equivalent of `std::lock` (try-and-back-off), so argument order does not matter.
- **`try_lock` + backoff risks livelock** — all philosophers retry in lockstep forever. Randomised backoff fixes it probabilistically but has no hard bound; say this if you propose it.

### 5. Thread-safe singleton

```cpp
#include <mutex>

struct Config { int value = 0; };

// WRONG: double-checked locking without atomics. Classic broken pattern.
Config* getInstanceBroken() {
    static Config* inst = nullptr;
    static std::mutex m;
    if (!inst) {                            // unsynchronised read -> data race
        std::lock_guard<std::mutex> lk(m);
        if (!inst) inst = new Config();     // the store may be published before
    }                                       // the constructor finishes
    return inst;
}
```

- **Why it is broken** — `inst = new Singleton()` is allocate, construct, assign. Without a release store, the compiler or CPU may publish the pointer *before* the constructor completes. Another thread passes the first `if` and uses a half-constructed object. The unsynchronised read is also a data race, i.e. UB, regardless of reordering.

```cpp
#include <mutex>
#include <memory>

class Singleton {
    Singleton() = default;

public:
    Singleton(const Singleton&)            = delete;
    Singleton& operator=(const Singleton&) = delete;

    // BEST: Meyers singleton. C++11 guarantees thread-safe static-local init.
    static Singleton& instance() {
        static Singleton inst;      // "magic statics": exactly-once, race-free
        return inst;
    }
};

// Alternative when the object must be heap-allocated or lazily configured.
class LazySingleton {
    static std::once_flag flag;
    static std::unique_ptr<LazySingleton> inst;
    LazySingleton() = default;

public:
    static LazySingleton& instance() {
        std::call_once(flag, [] { inst.reset(new LazySingleton()); });
        return *inst;
    }
};

std::once_flag LazySingleton::flag;
std::unique_ptr<LazySingleton> LazySingleton::inst;
```

| Approach | Thread-safe | Cost on the hot path | Verdict |
|---|---|---|---|
| Naive `if (!inst)` | ✗ data race | — | wrong |
| Double-checked with raw pointer | ✗ UB | — | wrong |
| Double-checked with `std::atomic` + acquire/release | ✓ | one relaxed/acquire load | correct but hand-rolled |
| `std::call_once` | ✓ | one atomic load after init | correct, explicit |
| **Static local (Meyers)** | ✓ since C++11 | one guard-variable load, usually elided | **the modern answer** |

- **"Magic statics"** — [stmt.dcl]/4 requires the implementation to serialise concurrent initialisation of a function-local static and to block other threads until it completes. GCC/Clang/MSVC all implement this with a `__cxa_guard_acquire` fast path that is a single load after the first call.
- **The right interview answer in one sentence:** "A function-local static — C++11 guarantees its initialisation is thread-safe and happens exactly once, so double-checked locking is obsolete."
- **Say the design caveat too** — singletons are globals with extra ceremony: they complicate testing and create hidden dependencies. Dependency injection is usually better. Interviewers notice when you answer the question *and* flag the design issue.

**Interview signal:** being able to say precisely *why* double-checked locking was broken pre-C++11 (no memory model, so no way to express the release store) and why it is fixed now (C++11 added one) is a strong differentiator.

---

## Deadlock — the Four Coffman Conditions

All four must hold simultaneously. Breaking **any one** prevents deadlock.

| # | Condition | Meaning | How to break it | Cost of breaking |
|---|---|---|---|---|
| 1 | **Mutual exclusion** | a resource is held by at most one thread | use lock-free structures, immutable data, or per-thread copies | hard; often the whole point of the lock |
| 2 | **Hold and wait** | a thread holds one resource while requesting another | acquire all locks atomically (`std::scoped_lock`, `std::lock`), or acquire none and retry | reduces concurrency; needs all resources known upfront |
| 3 | **No preemption** | a resource cannot be forcibly taken from its holder | `try_lock` with timeout + release-and-retry on failure | livelock risk; needs randomised backoff |
| 4 | **Circular wait** | a cycle exists in the wait-for graph | impose a **global lock ordering** (e.g. by address or index) | requires discipline across the whole codebase |

```
Wait-for graph with a cycle = deadlock:

   T1 --waits for--> L2
   ^                  |
   |                  v
   L1 <--waits for-- T2

Global lock ordering (always L1 before L2) makes this cycle unconstructible.
```

- **Resource hierarchy (break #4) is the standard production answer** — document a global lock order and enforce it in review. It is the only solution that scales to a large codebase.
- **`std::scoped_lock` (break #2) is the standard C++ answer** for a known, fixed set of mutexes.
- **Deadlock detection tooling** — ThreadSanitizer (`-fsanitize=thread`) detects both data races and lock-order inversions at runtime. Naming TSan is a strong practical signal.

**Gotcha:** `std::recursive_mutex` does not prevent deadlock — it only prevents self-deadlock on re-entry by the same thread. Two threads with two recursive mutexes in opposite orders still deadlock identically.

---

## Race Condition vs Data Race

These are routinely conflated. The distinction is precise and is a favourite probe.

| | **Data race** | **Race condition** |
|---|---|---|
| Definition | Two threads access the same memory location concurrently, at least one writes, with no synchronisation and not both atomic | Program correctness depends on the relative timing of events |
| Level | Memory model / language-level | Logic / semantics-level |
| In C++ | **Undefined behaviour** | Well-defined execution, wrong answer |
| Detectable by | ThreadSanitizer, Helgrind | Not mechanically detectable in general |
| Example | two threads doing `++counter` on a plain `int` | TOCTOU: `if (!map.count(k)) map[k] = v;` under a lock *per call* |

```cpp
#include <mutex>
#include <unordered_map>

std::mutex m;
std::unordered_map<int, int> cache;

// NO data race (every access is locked) but a RACE CONDITION remains:
// two threads can both observe "absent" before either inserts.
void badInsert(int k, int v) {
    bool absent;
    { std::lock_guard<std::mutex> lk(m); absent = (cache.count(k) == 0); }
    // <-- another thread can insert k right here
    if (absent) { std::lock_guard<std::mutex> lk(m); cache[k] = v; }
}

// Correct: check and act inside ONE critical section.
void goodInsert(int k, int v) {
    std::lock_guard<std::mutex> lk(m);
    cache.emplace(k, v);              // atomic with respect to other locked accesses
}
```

> **Key insight:** every data race is a race condition, but not every race condition is a data race. Eliminating data races (by locking every access) does **not** eliminate race conditions (by making the right *group* of accesses atomic). Atomicity must span the whole invariant, not each individual access.

**Interview signal:** the sentence "this has no data race because all accesses are locked, but it still has a race condition because the check and the act are in different critical sections" is close to a guaranteed strong mark on this topic.

---

## Atomics and Memory Ordering

Interview-appropriate depth: know the three families, know what each guarantees, and know when the default is right.

| Ordering | Guarantee | Typical use |
|---|---|---|
| `memory_order_relaxed` | atomicity only; **no** ordering relative to other memory operations | pure counters, statistics, generation numbers |
| `memory_order_acquire` | on a **load**: no subsequent read/write in this thread can be reordered before it | consuming side of a publish/subscribe pair |
| `memory_order_release` | on a **store**: no prior read/write in this thread can be reordered after it | publishing side |
| `memory_order_acq_rel` | both, for read-modify-write ops | `fetch_sub` on a refcount, lock-free stack push/pop |
| `memory_order_seq_cst` | acquire+release **plus** a single global total order over all seq_cst ops | **the default**; required for Dekker-style algorithms |
| `memory_order_consume` | dependency-ordered acquire | effectively deprecated; every compiler promotes it to `acquire` |

### The release/acquire publish pattern

```cpp
#include <atomic>
#include <cassert>

int payload = 0;                      // plain, non-atomic
std::atomic<bool> ready{false};

void producer() {
    payload = 42;                                        // (A) ordinary write
    ready.store(true, std::memory_order_release);        // (B) release store
}

void consumer() {
    while (!ready.load(std::memory_order_acquire)) { }   // (C) acquire load
    assert(payload == 42);                               // (D) GUARANTEED to hold
}
```

```
Thread A                       Thread B
--------                       --------
payload = 42      (A)
   | sequenced-before
ready.store(release) (B) ---sync-with--> (C) ready.load(acquire)
                                            | sequenced-before
                                         (D) read payload  -> sees 42
```

- **The release store "publishes" everything written before it.** The matching acquire load "subscribes" to all of it. This is the single most important pattern in lock-free code.
- **Why `relaxed` would break it** — with relaxed on both sides, `payload = 42` may be reordered after the flag store, or the consumer may read a stale `payload`. The assert can legitimately fire.
- **`payload` being non-atomic is fine** because the release/acquire pair creates a happens-before edge; there is no data race.

### When is `seq_cst` the right answer?

- **Default to `seq_cst`** unless you have a measured performance problem. It is the only ordering with intuitive "it behaves like an interleaving of the source order" semantics, and it is what every reader will assume.
- **x86 cost is near-zero for loads and acquire/release**; only `seq_cst` *stores* need an `mfence`/`xchg`. On ARM/POWER the difference is real.
- **Say this in the interview:** "I'd use `seq_cst` by default because it's the easiest to reason about, and only relax to acquire/release after profiling shows the fence matters."

### Compare-and-swap

```cpp
#include <atomic>

// Lock-free "update to the maximum seen so far".
void updateMax(std::atomic<int>& target, int candidate) {
    int current = target.load(std::memory_order_relaxed);
    while (candidate > current &&
           !target.compare_exchange_weak(current, candidate,
                                         std::memory_order_release,
                                         std::memory_order_relaxed)) {
        // compare_exchange_weak writes the observed value back into `current`
    }
}
```

- **`compare_exchange_weak` may fail spuriously** on LL/SC architectures (ARM, POWER) but is cheaper inside a retry loop. Use `_strong` only when there is no loop.
- **CAS writes the actual value back into the expected parameter on failure** — that is why the loop needs no explicit re-load.
- **The ABA problem** — a value changes A→B→A between your read and your CAS; the CAS succeeds but the world moved. Mitigated with tagged pointers (a version counter packed alongside) or hazard pointers / epoch reclamation. Mentioning ABA by name, once, is enough depth for a coding round.

**Gotcha:** `std::atomic<T>` for a large `T` is **not** lock-free — the implementation falls back to a hidden mutex. Check `std::atomic<T>::is_always_lock_free`. `std::atomic<std::shared_ptr<T>>` (C++20) is lock-free on almost no platform.

---

## What Interviewers Actually Probe

| Probe | Weak answer | Strong answer |
|---|---|---|
| "Why a `while` loop around `wait`?" | "It's the convention." | "Spurious wakeups are permitted, and another thread can steal the condition between the notify and my reacquire — so the predicate must be rechecked." |
| "Is `++counter` atomic?" | "No, you need a lock." | "No — it's load-modify-store. Unsynchronised, it's a data race and therefore UB, not just a lost update. `std::atomic` with `fetch_add(1, relaxed)` fixes it." |
| "How do you make this thread-safe?" | wraps everything in one global mutex | identifies the invariant, sizes the critical section to it, discusses lock granularity and contention |
| "What's wrong with double-checked locking?" | "It's fine, I've used it." | "Pre-C++11 there was no memory model, so the publishing store could be reordered before construction. C++11 fixed it; today a function-local static is simpler and correct." |
| "Can you deadlock here?" | "Probably not." | names the Coffman condition in play and the ordering rule that breaks it |
| "Why two condition variables?" | "One felt too few." | "Distinct wait reasons; one condvar risks notifying a thread whose predicate is false, losing the wakeup the other side needed." |
| "Which memory ordering?" | "`relaxed`, it's faster." | "`seq_cst` by default; `relaxed` only for the counter because nothing is published with it." |
| "How would you test this?" | "Run it a few times." | "ThreadSanitizer for data races, stress with many threads and randomised sleeps, and the logic is better proven by argument than by testing — races are not reliably reproducible." |

### Red flags that end the round

- **Busy-wait spin loops** without `std::this_thread::yield()` or a backoff — burns a core and may never make progress on a single-core scheduler.
- **`volatile` for thread synchronisation** — `volatile` in C++ means "do not optimise this access away" for memory-mapped I/O. It provides **no atomicity and no ordering**. Using it for threading is a Java habit that is simply wrong in C++.
- **Locking in a destructor or across a callback** — invites deadlock and lock-order inversion.
- **Claiming "it works, I tested it"** — a race that reproduces 1 in 10⁶ runs is still a bug. Correctness here is argued, not observed.
- **Unjoined `std::thread`** — destroying a joinable thread calls `std::terminate`. In a 45-minute round this is a compile-and-crash, not a subtlety.

### Checklist before you say "done"

1. Every shared mutable field is either guarded by a mutex or is `std::atomic`.
2. Every `cv.wait` uses the predicate overload.
3. Every lock is RAII-managed and **named**.
4. Multiple locks are either acquired in a global order or via `std::scoped_lock`.
5. Shutdown wakes all waiters (`notify_all`) and every blocking call has an exit path.
6. Every spawned thread is joined (or `std::jthread`).
7. The critical section spans the whole invariant, not just each individual access.

**Interview signal:** running this checklist out loud at the end — "let me verify the shared state, the wait predicates, the lock ordering, and the shutdown path" — is exactly the behaviour that distinguishes a senior answer, and it costs 30 seconds.

---

## Cross-references

- **Distributed coordination, consensus, leader election, distributed locks** — `../../15-architecture-patterns/` and `../../17-system-design/system-design.md`
- **Making the LRU cache thread-safe (sharding vs a single mutex)** — `advanced-data-structures.deep-dive.md`
- **Atomic bit operations and lock-free flag manipulation** — `bit-manipulation-and-bitmask-dp.deep-dive.md`
- **How to handle "now make it thread-safe" as a coding-round follow-up** — `faang-interview-playbook.deep-dive.md`
- **Concurrency testing strategy, TSan in CI, deterministic replay** — `../../21-testing-quality-engineering/`
