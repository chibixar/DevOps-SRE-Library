# Deep Dive: задачи на concurrency на собеседованиях

Тот срез concurrency, который встречается в **coding**-раундах: небольшие самодостаточные задачи на синхронизацию, которые оцениваются по корректности при враждебном планировании. Это не то же самое, что проектирование распределённых систем (консенсус, репликация, партиционирование) — о нём см. `../../15-architecture-patterns/` и `../../17-system-design/system-design.md`.

> **Ключевая мысль:** эти задачи не оцениваются по изощрённости. Их оценивают по тому, берёте ли вы *правильный* примитив, используете ли форму `wait` с предикатом и можете ли объяснить, почему в вашем коде нет гонки. Решение на простом mutex, которое очевидно корректно, лучше lock-free решения, которое вы не можете обосновать.

---

## Примитивы многопоточности C++

| Примитив | Заголовок | Назначение | Критичная для собеседования деталь |
|---|---|---|---|
| `std::thread` | `<thread>` | запустить поток ОС | до разрушения обязателен `join()` или `detach()`, иначе сработает `std::terminate` |
| `std::jthread` (C++20) | `<thread>` | поток с автоматическим join | RAII-join + кооперативный `stop_token`; упомяните, если разрешён C++20 |
| `std::mutex` | `<mutex>` | взаимное исключение | **не** рекурсивный; двойной захват из одного потока — UB |
| `std::recursive_mutex` | `<mutex>` | реентерабельный lock | design smell; обычно значит, что граница блокировки выбрана неверно |
| `std::shared_mutex` | `<shared_mutex>` | reader/writer lock | `lock_shared()` для читателей; окупается только при длинных критических секциях с преобладанием чтения |
| `std::lock_guard` | `<mutex>` | scoped RAII lock | нулевой overhead, нельзя разблокировать досрочно, нельзя использовать с condvar |
| `std::unique_lock` | `<mutex>` | перемещаемый RAII lock | **обязателен** для `condition_variable::wait`; поддерживает отложенный/timed/ручной unlock |
| `std::scoped_lock` (C++17) | `<mutex>` | захват N mutex'ов разом | multi-lock **без deadlock** за счёт алгоритма упорядочивания; современный ответ |
| `std::condition_variable` | `<condition_variable>` | блокировка до выполнения предиката | всегда используйте перегрузку `wait` с предикатом |
| `std::atomic<T>` | `<atomic>` | lock-free операции над одним объектом | `is_lock_free()`; ordering по умолчанию — `seq_cst` |
| `std::atomic_flag` | `<atomic>` | гарантированно lock-free bool | единственный тип, для которого стандарт *гарантирует* lock-free |
| `std::call_once` + `std::once_flag` | `<mutex>` | выполнить инициализатор ровно один раз | thread-safe, учитывает исключения (если инициализатор бросил, флаг остаётся невзведённым) |
| `std::future` / `std::promise` | `<future>` | однократная передача значения/исключения | `future::get()` блокирует; исключения передаются через границу потоков |
| `std::async` | `<future>` | запуск + future одним вызовом | нужен `std::launch::async`, иначе задача может выполниться лениво при `get()` |
| `std::counting_semaphore` (C++20) | `<semaphore>` | учёт разрешений (permits) | до C++20 реализуется вручную из mutex + condvar |
| `std::latch` / `std::barrier` (C++20) | `<latch>`, `<barrier>` | синхронизация фаз | latch одноразовый, barrier переиспользуемый |

### `lock_guard` vs `unique_lock` vs `scoped_lock`

| | `lock_guard` | `unique_lock` | `scoped_lock` |
|---|---|---|---|
| Overhead | нет | один bool (флаг владения) | нет |
| Ручные `unlock()`/`lock()` | ✗ | ✓ | ✗ |
| Перемещаемый | ✗ | ✓ | ✗ |
| Работает с `condition_variable` | ✗ | ✓ | ✗ |
| Несколько mutex'ов без deadlock | ✗ | нужен `std::lock` + adopt | ✓ из коробки |
| Выбор по умолчанию | один mutex, простая область видимости | ожидание на condvar, отложенный захват | два и более mutex'а |

**Подводный камень:** `std::lock_guard<std::mutex> lk;` без имени переменной — `std::lock_guard<std::mutex>(m);` — создаёт **временный объект, который сразу уничтожается**, освобождая lock на той же строке. Это реальный и тихий баг. Всегда давайте guard'у имя.

---

## Producer / Consumer с ограниченным буфером

Каноническая задача. Две condition variable (а не одна), форма `wait` с предикатом и чистый путь завершения.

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
    std::condition_variable notFull;    // здесь ждут producer'ы
    std::condition_variable notEmpty;   // здесь ждут consumer'ы
    bool closed = false;

public:
    explicit BoundedBuffer(std::size_t cap) : capacity(cap) {}

    // Возвращает false, если буфер закрыли раньше, чем удалось положить элемент.
    bool push(T item) {
        std::unique_lock<std::mutex> lk(m);
        notFull.wait(lk, [this] { return q.size() < capacity || closed; });
        if (closed) return false;
        q.push(std::move(item));
        lk.unlock();                    // unlock ДО notify: избегаем hurry-up-and-wait
        notEmpty.notify_one();
        return true;
    }

    // Возвращает std::nullopt, когда буфер закрыт И опустошён.
    std::optional<T> pop() {
        std::unique_lock<std::mutex> lk(m);
        notEmpty.wait(lk, [this] { return !q.empty() || closed; });
        if (q.empty()) return std::nullopt;        // закрыт и опустошён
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
        notFull.notify_all();           // будим ВСЕХ, чтобы они увидели `closed`
        notEmpty.notify_all();
    }

    std::size_t size() const {
        std::lock_guard<std::mutex> lk(m);
        return q.size();
    }
};
```

### Обоснование каждого проектного решения

- **Две condition variable, а не одна** — с одной condvar `notify_one` может разбудить producer'а, когда нужен был consumer, и поток сразу снова заснёт. Это **потерянное пробуждение (lost wakeup)**, способное привести к deadlock на границе «буфер полон / буфер пуст». По одной condvar на каждую *причину* ожидания.
- **Форма `wait` с предикатом** — `wait(lk, pred)` в точности эквивалентна `while (!pred()) wait(lk);`. Цикл обязателен из-за:
  - **Spurious wakeups** — и POSIX, и C++ разрешают `wait` вернуться без соответствующего notify. Это не теория: на реальных системах такое происходит, когда сигнал прерывает futex.
  - **Украденные пробуждения (stolen wakeups)** — другой поток может захватить mutex после notify и забрать элемент раньше, чем разбуженный поток вернёт себе lock. Условие, истинное в момент notify, ложно в момент пробуждения.
- **`if` вместо `while` — классический баг.** Интервьюеры ищут именно его. Запись `wait(lk, pred)` делает его структурно невозможным.
- **`mutable std::mutex`** — чтобы `size()` мог быть `const` и всё равно брать lock.
- **Unlock перед notify** — если вызвать notify, удерживая lock, разбуженный поток тут же заблокируется на этом же lock. Это не ошибка, но стоит лишнего переключения контекста («hurry up and wait»). Упоминание этого — признак глубины.
- **`notify_all` в `close()`** — `notify_one` мог бы разбудить один поток, который вернётся, а остальные останутся заблокированными навсегда. При завершении нужно будить всех.
- **Возврат `std::optional<T>`** — отличает «получил элемент» от «поток данных закончился» без sentinel-значения или out-параметра.

### Сложность и liveness

| Свойство | Гарантия |
|---|---|
| `push` / `pop` | O(1) амортизированно плюс время блокировки |
| Взаимное исключение | гарантируется mutex'ом |
| Отсутствие deadlock | да — единственный mutex, никогда не удерживается во время захвата другого |
| Отсутствие starvation | **не** гарантируется — `std::mutex` и condvar не обеспечивают FIFO-справедливость |
| Память | O(capacity) |

**Подводный камень:** если интервьюер просит fairness, отметьте, что ни `std::mutex`, ни `std::condition_variable` не дают FIFO-порядка. Для fairness нужен явный ticket-механизм (каждый ожидающий берёт номер билета и ждёт `now_serving == my_ticket`). Не заявляйте fairness, которой у вас нет.

---

## Классические задачи на собеседованиях

### 1. Печатать "FooBar" по очереди двумя потоками

Два потока, по n итераций каждый, на выходе должно быть `FooBarFooBar…`.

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

- **Здесь достаточно одной condvar**, потому что ожидающих ровно два и их предикаты взаимодополняющие — `notify_one` может разбудить только другой поток, а если тот же поток проснётся spurious, предикат отправит его спать обратно.
- **Обобщение на k потоков по кругу:** замените `bool fooTurn` на `int turn`, предикат — `turn % k == myId`, и используйте `notify_all` (при k > 2 `notify_one` может разбудить не того ожидающего и всё встанет).
- **Почему не два семафора** — два бинарных семафора (`fooSem` инициализирован 1, `barSem` — 0) тоже корректное и, пожалуй, более чистое решение. Упомяните оба: вариант с семафорами показывает, что вы видите, как примитив напрямую ложится на задачу.

### 2. Thread-safe счётчик — и почему `++` не атомарен

```cpp
// СЛОМАНО при конкурентном доступе.
int counter = 0;
void increment() { ++counter; }
```

`++counter` компилируется в три отдельные операции:

```
  mov  eax, [counter]      ; 1. LOAD
  add  eax, 1              ; 2. MODIFY
  mov  [counter], eax      ; 3. STORE

Чередование двух потоков, counter изначально 0:

  T1: LOAD  -> eax = 0
  T2: LOAD  -> eax = 0
  T1: ADD   -> eax = 1
  T2: ADD   -> eax = 1
  T1: STORE -> counter = 1
  T2: STORE -> counter = 1      <- один инкремент ПОТЕРЯН
```

Хуже того: конкурентный несинхронизированный доступ к неатомарному `int` — это **data race**, то есть undefined behaviour в C++. Компилятор вправе вообще вынести загрузку из цикла, получив бесконечный цикл или свёрнутый в константу результат. Формулировка «просто иногда теряет обновление» это преуменьшает.

```cpp
#include <atomic>
#include <mutex>

// Вариант A: atomic. Lock-free на всех распространённых платформах, одна инструкция.
class AtomicCounter {
    std::atomic<long long> value{0};
public:
    void increment() { value.fetch_add(1, std::memory_order_relaxed); }
    long long get() const { return value.load(std::memory_order_relaxed); }
};

// Вариант B: mutex. Нужен, как только в критической секции больше одной операции.
class MutexCounter {
    long long value = 0;
    mutable std::mutex m;
public:
    void increment() { std::lock_guard<std::mutex> lk(m); ++value; }
    long long get() const { std::lock_guard<std::mutex> lk(m); return value; }
};
```

- **`relaxed` корректен для чистого счётчика** — нужна атомарность (без потерянных обновлений), но не нужна связь по порядку с остальной памятью. Вместе со счётчиком ничего не публикуется.
- **`relaxed` неверен, как только счётчик что-то защищает** — например, «когда счётчик дошёл до 0, освободить объект» требует `acq_rel` на декременте и `acquire` fence перед освобождением.
- **`value++` на `atomic` — это `seq_cst`** по умолчанию, но на x86 read-modify-write компилируется в ту же инструкцию с префиксом `lock` (`lock xadd` / `lock add`), что и `relaxed`, без дополнительного барьера; на слабо упорядоченных CPU, например ARM, `seq_cst` может стоить дороже. Явный `fetch_add(1, relaxed)` показывает намерение.

### 3. Реализация семафора (до C++20)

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

- **Бинарный семафор — это не mutex.** У mutex есть владелец, и освободить его должен захвативший поток; у семафора владения нет, и освободить его может любой поток. Это различие по владению и есть ответ на собеседовании.
- **C++20** даёт `std::counting_semaphore<N>` и `std::binary_semaphore`. Скажите об этом, а затем покажите самописную версию, поскольку на большинстве собеседований всё ещё предполагают C++17.
- **`release(n)` требует `notify_all`** — если разбудить один поток, когда освободилось n разрешений, n-1 из них пропадут впустую.

### 4. Обедающие философы — избежание deadlock через порядок захвата

Пять философов, пять вилок, каждому нужны вилки с обеих сторон. Наивное «взять левую, потом правую» приводит к deadlock, когда все пятеро одновременно хватают левую.

```
      P0
   F0    F4
P1          P4          Каждому Pi нужны вилки F(i) и F((i+1) % 5).
   F1    F3             Все разом берут левую -> circular wait -> deadlock.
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

        // Иерархия ресурсов: всегда сначала берём вилку с меньшим номером.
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

**Корректные решения и условие Коффмана, которое нарушает каждое из них:**

| Решение | Механизм | Какое условие Коффмана нарушается |
|---|---|---|
| **Иерархия ресурсов** (выше) | всегда сначала захватывать вилку с меньшим индексом | **circular wait** |
| **Асимметрия** | нечётные философы берут сначала правую, потом левую | **circular wait** |
| **Официант / арбитр** | семафор, пускающий за стол только 4 одновременно | **circular wait** (принцип Дирихле: при 4 едоках и 5 вилках кто-то всегда ест) |
| **`std::scoped_lock`** | захват нескольких по принципу «всё или ничего» | **hold and wait** |
| **`try_lock` + backoff** | при неудаче отпустить первую вилку и повторить | **no preemption** |

Идиоматичная версия на C++17:

```cpp
#include <array>
#include <mutex>

void eatIdiomatic(std::array<std::mutex, 5>& forks, int left, int right) {
    // std::scoped_lock внутри использует алгоритм избежания deadlock.
    std::scoped_lock lk(forks[left], forks[right]);   // порядок не важен, без deadlock
    // ... едим ...
}
```

- **`std::scoped_lock` — ответ опытного C++-инженера.** Он реализует эквивалент `std::lock` (try-and-back-off), поэтому порядок аргументов не важен.
- **`try_lock` + backoff рискует livelock'ом** — все философы бесконечно повторяют попытки синхронно. Рандомизированный backoff исправляет это вероятностно, но без жёсткой границы; скажите об этом, если предлагаете такой вариант.

### 5. Thread-safe singleton

```cpp
#include <mutex>

struct Config { int value = 0; };

// НЕВЕРНО: double-checked locking без atomics. Классический сломанный паттерн.
Config* getInstanceBroken() {
    static Config* inst = nullptr;
    static std::mutex m;
    if (!inst) {                            // несинхронизированное чтение -> data race
        std::lock_guard<std::mutex> lk(m);
        if (!inst) inst = new Config();     // запись может быть опубликована раньше,
    }                                       // чем завершится конструктор
    return inst;
}
```

- **Почему это сломано** — `inst = new Singleton()` — это выделение памяти, конструирование, присваивание. Без release store компилятор или CPU могут опубликовать указатель *раньше*, чем конструктор завершится. Другой поток проходит первый `if` и использует недоконструированный объект. Несинхронизированное чтение — это ещё и data race, то есть UB, независимо от переупорядочивания.

```cpp
#include <mutex>
#include <memory>

class Singleton {
    Singleton() = default;

public:
    Singleton(const Singleton&)            = delete;
    Singleton& operator=(const Singleton&) = delete;

    // ЛУЧШЕЕ: Meyers singleton. C++11 гарантирует thread-safe инициализацию static local.
    static Singleton& instance() {
        static Singleton inst;      // "magic statics": ровно один раз, без гонок
        return inst;
    }
};

// Альтернатива, когда объект должен жить в heap или настраиваться лениво.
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

| Подход | Thread-safe | Стоимость на hot path | Вердикт |
|---|---|---|---|
| Наивный `if (!inst)` | ✗ data race | — | неверно |
| Double-checked с raw pointer | ✗ UB | — | неверно |
| Double-checked с `std::atomic` + acquire/release | ✓ | один relaxed/acquire load | корректно, но самописно |
| `std::call_once` | ✓ | один atomic load после инициализации | корректно, явно |
| **Static local (Meyers)** | ✓ начиная с C++11 | один load guard-переменной, обычно устраняется оптимизатором | **современный ответ** |

- **«Magic statics»** — [stmt.dcl]/4 требует, чтобы реализация сериализовала конкурентную инициализацию function-local static и блокировала остальные потоки до её завершения. GCC/Clang/MSVC реализуют это через fast path `__cxa_guard_acquire`, который после первого вызова сводится к одному load.
- **Правильный ответ на собеседовании одним предложением:** «Function-local static — C++11 гарантирует, что его инициализация thread-safe и происходит ровно один раз, поэтому double-checked locking устарел».
- **Назовите и проектную оговорку** — singleton'ы это глобальные переменные с лишними церемониями: они усложняют тестирование и создают скрытые зависимости. Dependency injection обычно лучше. Интервьюеры замечают, когда вы отвечаете на вопрос *и* указываете на проблему дизайна.

**Сигнал на собеседовании:** способность точно объяснить, *почему* double-checked locking был сломан до C++11 (не было memory model, а значит, нечем было выразить release store) и почему теперь это исправлено (C++11 её добавил), — сильное отличие от других кандидатов.

---

## Deadlock — четыре условия Коффмана

Все четыре должны выполняться одновременно. Нарушение **любого одного** предотвращает deadlock.

| # | Условие | Смысл | Как нарушить | Цена нарушения |
|---|---|---|---|---|
| 1 | **Mutual exclusion** | ресурс удерживается не более чем одним потоком | lock-free структуры, immutable-данные или копии на каждый поток | сложно; часто ради этого lock и нужен |
| 2 | **Hold and wait** | поток удерживает один ресурс, запрашивая другой | захватывать все lock'и атомарно (`std::scoped_lock`, `std::lock`) или не брать ни одного и повторять | снижает параллелизм; все ресурсы нужно знать заранее |
| 3 | **No preemption** | ресурс нельзя принудительно отобрать у владельца | `try_lock` с таймаутом + освободить и повторить при неудаче | риск livelock; нужен рандомизированный backoff |
| 4 | **Circular wait** | в wait-for графе есть цикл | ввести **глобальный порядок захвата** (например, по адресу или индексу) | требует дисциплины во всей кодовой базе |

```
Wait-for граф с циклом = deadlock:

   T1 --ждёт--> L2
   ^                  |
   |                  v
   L1 <--ждёт-- T2

Глобальный порядок захвата (всегда L1 перед L2) делает такой цикл невозможным.
```

- **Иерархия ресурсов (нарушаем №4) — стандартный production-ответ**: задокументируйте глобальный порядок lock'ов и проверяйте его на ревью. Это единственное решение, масштабирующееся на большую кодовую базу.
- **`std::scoped_lock` (нарушаем №2) — стандартный ответ C++** для известного фиксированного набора mutex'ов.
- **Инструменты обнаружения deadlock** — ThreadSanitizer (`-fsanitize=thread`) в runtime находит и data race, и инверсии порядка lock'ов. Упоминание TSan — сильный практический сигнал.

**Подводный камень:** `std::recursive_mutex` не предотвращает deadlock — он предотвращает только self-deadlock при повторном входе того же потока. Два потока с двумя recursive mutex'ами в противоположном порядке зависнут точно так же.

---

## Race condition vs data race

Эти понятия постоянно смешивают. Различие точное, и о нём любят спрашивать.

| | **Data race** | **Race condition** |
|---|---|---|
| Определение | Два потока конкурентно обращаются к одной ячейке памяти, хотя бы один пишет, без синхронизации, и не оба атомарно | Корректность программы зависит от относительного тайминга событий |
| Уровень | Memory model / уровень языка | Уровень логики / семантики |
| В C++ | **Undefined behaviour** | Выполнение определено, ответ неверный |
| Чем обнаруживается | ThreadSanitizer, Helgrind | В общем случае механически не обнаруживается |
| Пример | два потока делают `++counter` на обычном `int` | TOCTOU: `if (!map.count(k)) map[k] = v;` с lock *на каждый вызов* |

```cpp
#include <mutex>
#include <unordered_map>

std::mutex m;
std::unordered_map<int, int> cache;

// Data race НЕТ (каждое обращение под lock), но RACE CONDITION остаётся:
// два потока могут оба увидеть "отсутствует" до того, как кто-то вставит.
void badInsert(int k, int v) {
    bool absent;
    { std::lock_guard<std::mutex> lk(m); absent = (cache.count(k) == 0); }
    // <-- прямо здесь другой поток может вставить k
    if (absent) { std::lock_guard<std::mutex> lk(m); cache[k] = v; }
}

// Корректно: проверка и действие внутри ОДНОЙ критической секции.
void goodInsert(int k, int v) {
    std::lock_guard<std::mutex> lk(m);
    cache.emplace(k, v);              // атомарно относительно других обращений под lock
}
```

> **Ключевая мысль:** каждый data race — это race condition, но не каждый race condition — это data race. Устранение data race (блокировкой каждого обращения) **не** устраняет race condition (для этого нужно сделать атомарной правильную *группу* обращений). Атомарность должна охватывать весь инвариант, а не каждое обращение по отдельности.

**Сигнал на собеседовании:** фраза «здесь нет data race, потому что все обращения под lock, но всё равно есть race condition, потому что проверка и действие находятся в разных критических секциях» — почти гарантированно высокая оценка по этой теме.

---

## Atomics и memory ordering

Глубина, уместная на собеседовании: знать три семейства, знать, что гарантирует каждое, и знать, когда подходит значение по умолчанию.

| Ordering | Гарантия | Типичное применение |
|---|---|---|
| `memory_order_relaxed` | только атомарность; **никакого** порядка относительно других операций с памятью | чистые счётчики, статистика, номера поколений |
| `memory_order_acquire` | на **load**: никакое последующее чтение/запись в этом потоке не может быть переупорядочено раньше него | принимающая сторона пары publish/subscribe |
| `memory_order_release` | на **store**: никакое предшествующее чтение/запись в этом потоке не может быть переупорядочено позже него | публикующая сторона |
| `memory_order_acq_rel` | и то и другое, для read-modify-write операций | `fetch_sub` на refcount, push/pop lock-free стека |
| `memory_order_seq_cst` | acquire+release **плюс** единый глобальный полный порядок всех seq_cst операций | **по умолчанию**; обязателен для алгоритмов в стиле Деккера |
| `memory_order_consume` | acquire, упорядоченный по зависимостям | фактически deprecated; все компиляторы повышают его до `acquire` |

### Паттерн публикации release/acquire

```cpp
#include <atomic>
#include <cassert>

int payload = 0;                      // обычный, неатомарный
std::atomic<bool> ready{false};

void producer() {
    payload = 42;                                        // (A) обычная запись
    ready.store(true, std::memory_order_release);        // (B) release store
}

void consumer() {
    while (!ready.load(std::memory_order_acquire)) { }   // (C) acquire load
    assert(payload == 42);                               // (D) ГАРАНТИРОВАННО выполняется
}
```

```
Thread A                       Thread B
--------                       --------
payload = 42      (A)
   | sequenced-before
ready.store(release) (B) ---sync-with--> (C) ready.load(acquire)
                                            | sequenced-before
                                         (D) read payload  -> видит 42
```

- **Release store «публикует» всё записанное до него.** Парный acquire load «подписывается» на всё это. Это самый важный паттерн в lock-free коде.
- **Почему `relaxed` всё сломал бы** — при relaxed с обеих сторон `payload = 42` может быть переупорядочен после записи флага, или consumer может прочитать устаревший `payload`. Assert вправе сработать.
- **Неатомарный `payload` — это нормально**, потому что пара release/acquire создаёт ребро happens-before; data race нет.

### Когда `seq_cst` — правильный ответ?

- **По умолчанию берите `seq_cst`**, если нет измеренной проблемы с производительностью. Это единственный ordering с интуитивной семантикой «ведёт себя как чередование порядка из исходного кода», и именно его будет предполагать любой читатель.
- **На x86 стоимость для load и acquire/release почти нулевая**; только `seq_cst` *store* требует `mfence`/`xchg`. На ARM/POWER разница реальна.
- **Скажите это на собеседовании:** «Я бы по умолчанию использовал `seq_cst`, потому что о нём проще всего рассуждать, и ослаблял бы до acquire/release только после того, как профилирование покажет, что fence имеет значение».

### Compare-and-swap

```cpp
#include <atomic>

// Lock-free "обновить до максимального из увиденных".
void updateMax(std::atomic<int>& target, int candidate) {
    int current = target.load(std::memory_order_relaxed);
    while (candidate > current &&
           !target.compare_exchange_weak(current, candidate,
                                         std::memory_order_release,
                                         std::memory_order_relaxed)) {
        // compare_exchange_weak записывает увиденное значение обратно в `current`
    }
}
```

- **`compare_exchange_weak` может spurious завершаться неудачей** на архитектурах LL/SC (ARM, POWER), но дешевле внутри retry-цикла. `_strong` используйте только когда цикла нет.
- **CAS при неудаче записывает фактическое значение обратно в параметр expected** — поэтому циклу не нужен явный повторный load.
- **Проблема ABA** — значение меняется A→B→A между вашим чтением и CAS; CAS проходит успешно, но мир уже изменился. Смягчается tagged pointers (счётчик версий, упакованный рядом) или hazard pointers / epoch reclamation. Один раз назвать ABA по имени — достаточная глубина для coding-раунда.

**Подводный камень:** `std::atomic<T>` для большого `T` **не** lock-free — реализация откатывается на скрытый mutex. Проверяйте `std::atomic<T>::is_always_lock_free`. `std::atomic<std::shared_ptr<T>>` (C++20) не lock-free почти ни на одной платформе.

---

## Что на самом деле проверяют интервьюеры

| Вопрос | Слабый ответ | Сильный ответ |
|---|---|---|
| «Зачем цикл `while` вокруг `wait`?» | «Так принято». | «Spurious wakeups разрешены, а другой поток может украсть условие между notify и моим повторным захватом — поэтому предикат нужно перепроверять». |
| «`++counter` атомарен?» | «Нет, нужен lock». | «Нет — это load-modify-store. Без синхронизации это data race, а значит UB, а не просто потерянное обновление. `std::atomic` с `fetch_add(1, relaxed)` это исправляет». |
| «Как сделать это thread-safe?» | оборачивает всё в один глобальный mutex | определяет инвариант, подбирает под него размер критической секции, обсуждает гранулярность lock'ов и contention |
| «Что не так с double-checked locking?» | «Всё нормально, я им пользовался». | «До C++11 не было memory model, поэтому публикующая запись могла быть переупорядочена раньше конструирования. C++11 это исправил; сегодня function-local static проще и корректен». |
| «Может ли здесь быть deadlock?» | «Наверное, нет». | называет задействованное условие Коффмана и правило порядка, которое его нарушает |
| «Зачем две condition variable?» | «Одной показалось мало». | «Разные причины ожидания; с одной condvar есть риск уведомить поток с ложным предикатом и потерять пробуждение, нужное другой стороне». |
| «Какой memory ordering?» | «`relaxed`, он быстрее». | «`seq_cst` по умолчанию; `relaxed` только для счётчика, потому что с ним ничего не публикуется». |
| «Как бы вы это тестировали?» | «Запустил бы несколько раз». | «ThreadSanitizer для data race, стресс со множеством потоков и случайными sleep, а логику лучше доказывать рассуждением, чем тестами — гонки воспроизводятся ненадёжно». |

### Red flags, заканчивающие раунд

- **Busy-wait spin-циклы** без `std::this_thread::yield()` или backoff — жгут ядро и на одноядерном планировщике могут никогда не продвинуться.
- **`volatile` для синхронизации потоков** — `volatile` в C++ означает «не оптимизируй это обращение прочь» для memory-mapped I/O. Он не даёт **ни атомарности, ни упорядочивания**. Использовать его для многопоточности — привычка из Java, в C++ она просто неверна.
- **Захват lock в деструкторе или поверх callback** — напрашивается на deadlock и инверсию порядка lock'ов.
- **Заявление «работает, я проверил»** — гонка, воспроизводящаяся в 1 из 10⁶ запусков, всё равно баг. Корректность здесь доказывают, а не наблюдают.
- **`std::thread` без join** — уничтожение joinable потока вызывает `std::terminate`. В 45-минутном раунде это «скомпилировалось и упало», а не тонкость.

### Чек-лист перед тем, как сказать «готово»

1. Каждое разделяемое изменяемое поле защищено mutex'ом или является `std::atomic`.
2. Каждый `cv.wait` использует перегрузку с предикатом.
3. Каждый lock управляется через RAII и **имеет имя**.
4. Несколько lock'ов захватываются в глобальном порядке или через `std::scoped_lock`.
5. Завершение будит всех ожидающих (`notify_all`), и у каждого блокирующего вызова есть путь выхода.
6. Каждый запущенный поток присоединён через join (или это `std::jthread`).
7. Критическая секция охватывает весь инвариант, а не только каждое отдельное обращение.

**Сигнал на собеседовании:** проговорить этот чек-лист вслух в конце — «проверю разделяемое состояние, предикаты wait, порядок lock'ов и путь завершения» — ровно то поведение, которое отличает ответ senior-уровня, и стоит оно 30 секунд.

---

## Перекрёстные ссылки

- **Распределённая координация, консенсус, leader election, распределённые блокировки** — `../../15-architecture-patterns/` и `../../17-system-design/system-design.md`
- **Как сделать LRU cache thread-safe (шардирование против одного mutex)** — `advanced-data-structures.deep-dive.md`
- **Атомарные битовые операции и lock-free работа с флагами** — `bit-manipulation-and-bitmask-dp.deep-dive.md`
- **Как отвечать на follow-up «а теперь сделайте это thread-safe» в coding-раунде** — `faang-interview-playbook.deep-dive.md`
- **Стратегия тестирования concurrency, TSan в CI, детерминированный replay** — `../../21-testing-quality-engineering/`
