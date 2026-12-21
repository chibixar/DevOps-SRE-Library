# Deep Dive: внутреннее устройство MVCC и VACUUM

Как PostgreSQL реализует multi-version concurrency control на уровне физических кортежей (tuple), почему накапливаются мёртвые кортежи, что на самом деле делает с ними VACUUM, и про сбой из-за wraparound идентификаторов транзакций, способный перевести базу в read-only.

> **Ключевая мысль:** PostgreSQL никогда не обновляет строку на месте. `UPDATE` записывает *новую* версию кортежа и помечает старую мёртвой. Все проблемы этого файла — производительность, bloat и wraparound — вытекают из одного этого проектного решения.

---

## Heap-страница и заголовок кортежа

Таблица («heap») — это массив страниц по 8 КБ. У каждой страницы фиксированная структура:

```
                      8 KB heap page
+--------------------------------------------------------------+
| PageHeaderData (24 B): pd_lsn, pd_checksum, pd_lower,         |
|                        pd_upper, pd_special, pd_prune_xid     |
+--------------------------------------------------------------+
| ItemId array (line pointers, 4 B each) ->  grows downward     |
|   [1][2][3][4] ...                                            |
+--------------------------------------------------------------+
|                      FREE SPACE                               |
+--------------------------------------------------------------+
|   ... tuple 4 | tuple 3 | tuple 2 | tuple 1   <- grows upward |
+--------------------------------------------------------------+
| Special space (unused for heap, used by index AMs)            |
+--------------------------------------------------------------+
```

Каждый кортеж несёт перед пользовательскими данными 23-байтовый `HeapTupleHeaderData` (с выравниванием до 24):

| Поле | Размер | Значение |
|---|---|---|
| `t_xmin` | 4 B | XID транзакции, которая **вставила** эту версию кортежа |
| `t_xmax` | 4 B | XID транзакции, которая **удалила/обновила** его; `0`, если он ещё жив |
| `t_cid` / `t_xvac` | 4 B | Command ID внутри транзакции (видимость внутри транзакции) |
| `t_ctid` | 6 B | `(block, offset)` — указатель на себя либо на **более новую** версию после UPDATE |
| `t_infomask2` | 2 B | Число атрибутов + флаги (`HEAP_HOT_UPDATED`, `HEAP_ONLY_TUPLE`, `HEAP_KEYS_UPDATED`) |
| `t_infomask` | 2 B | Биты статуса: `HEAP_XMIN_COMMITTED`, `HEAP_XMIN_FROZEN`, `HEAP_XMAX_COMMITTED`, `HEAP_XMAX_INVALID`, `HEAP_HASNULL`, … |
| `t_hoff` | 1 B | Смещение до пользовательских данных (заголовок + null bitmap) |

Их можно запрашивать как системные колонки, а для «сырого» доступа есть расширение `pageinspect`:

```sql
SELECT ctid, xmin, xmax, * FROM accounts WHERE id = 42;

CREATE EXTENSION IF NOT EXISTS pageinspect;
SELECT lp, lp_off, t_xmin, t_xmax, t_ctid, t_infomask::bit(16)
FROM heap_page_items(get_raw_page('accounts', 0)) LIMIT 5;
```

- **`xmin`/`xmax` — это и есть весь механизм MVCC** — нет ни undo log, ни rollback segment; старые версии живут в самой таблице.
- **`ctid` не является стабильным идентификатором строки** — он меняется при каждом не-HOT update и при `VACUUM FULL`/`CLUSTER`. Никогда не сохраняйте его.
- **Hint bits в `infomask` — это кэш** — первый читатель кортежа обращается к `pg_xact` (commit log), затем проставляет `HEAP_XMIN_COMMITTED`, чтобы следующие читатели пропускали эту проверку. Поэтому обычный `SELECT` может делать страницы dirty и порождать связанный с WAL I/O.

**Подводный камень:** первый `SELECT` после большой bulk-загрузки часто оказывается кардинально медленнее второго и пишет dirty-буферы, хотя запрос только читает, — это установка hint bits, а не аномалия кэширования. Бенчмарки, измеряющие после загрузки только «холодный прогон», систематически неверно объясняют эту стоимость.

---

## Видимость: проверка кортежа относительно snapshot

Snapshot — это `(xmin, xmax, xip[])`:

- **`snapshot.xmin`** — наименьший ещё выполняющийся XID. Всё, что ниже, окончательно решено.
- **`snapshot.xmax`** — первый ещё не назначенный XID. Всё, что равно ему или выше, ещё не стартовало на момент снятия snapshot.
- **`xip[]`** — список XID, выполнявшихся (in-flight) в момент snapshot.

```
            Is tuple visible to my snapshot?
                        |
          +-------------+-------------+
          | t_xmin committed AND      |
          | visible to snapshot?      |
          +------+--------------+-----+
                 |no            |yes
                 v              v
            NOT VISIBLE   +-----------------------------+
                          | t_xmax = 0 / invalid?       |
                          +---+---------------------+---+
                              |yes                  |no
                              v                     v
                          VISIBLE          t_xmax committed AND
                                           visible to snapshot?
                                            |yes          |no
                                            v             v
                                       NOT VISIBLE     VISIBLE
```

| Уровень изоляции | Когда снимается snapshot | Следствие |
|---|---|---|
| `READ COMMITTED` (по умолчанию) | В начале **каждого оператора** | Два оператора одной транзакции могут видеть разные данные |
| `REPEATABLE READ` | На первом операторе, удерживается **всю транзакцию** | Стабильное представление; закрепляет старый snapshot — блокирует очистку VACUUM |
| `SERIALIZABLE` | Как в RR + предикатные блокировки SSI | Может прерваться с `could not serialize access` (SQLSTATE 40001) |

**Подводный камень:** отчётная транзакция `REPEATABLE READ`, открытая часами, держит свой snapshot даже в простое — она закрепляет глобальный горизонт xmin и не даёт очищать мёртвые кортежи *во всех таблицах базы*, а не только в тех, которые читает. Утёкшая сессия `idle in transaction` делает то же самое, только если у неё есть snapshot или XID; сессия Read Committed, которая только читала, обычно не держит ни того, ни другого.

---

## HOT: Heap-Only Tuples

Обычный `UPDATE` обязан вставить новую запись в **каждый** индекс таблицы, даже в индексы по неизменённым колонкам. HOT позволяет этого избежать.

**HOT применяется, когда выполнены оба условия:**

1. **Не изменилась ни одна индексированная колонка** — включая колонки в expression-индексах и в предикатах частичных индексов.
2. **Новый кортеж помещается на ту же страницу**, что и старый (поэтому и важен `fillfactor`).

```
Non-HOT update (new page / indexed column changed):
  idx_email ---> (0,1) old           idx_email ---> (5,3) new
  idx_status --> (0,1) old           idx_status --> (5,3) new     <- 2 new index entries

HOT update (same page, no indexed column changed):
  idx_email ---> (0,1) ---+
                          |   page 0: [lp1 REDIRECT -> lp2] -> [lp2 HEAP_ONLY tuple]
  idx_status --> (0,1) ---+
                              ^ indexes still point at lp1; no index write at all
```

- **HOT-цепочка** — `t_ctid` старого кортежа указывает на новый; новый помечен флагом `HEAP_ONLY_TUPLE`, то есть ни одна запись индекса не ссылается на него напрямую.
- **Index scan идёт по цепочке** от исходного line pointer к живой версии.
- **HOT pruning** — любое обращение к странице (даже `SELECT`) может попутно вычистить мёртвую HOT-цепочку, превратив корневой line pointer в `LP_REDIRECT` и освободив место *без* VACUUM и не трогая индексы.
- **`fillfactor`** — его снижение резервирует свободное место на каждой странице, чтобы обновления оставались на той же странице и оставались HOT:

```sql
ALTER TABLE sessions SET (fillfactor = 80);
VACUUM FULL sessions;   -- или CLUSTER, чтобы применить fillfactor к существующим страницам

-- Измерить эффективность HOT:
SELECT relname,
       n_tup_upd,
       n_tup_hot_upd,
       round(100.0 * n_tup_hot_upd / NULLIF(n_tup_upd,0), 1) AS hot_pct
FROM pg_stat_user_tables WHERE n_tup_upd > 0 ORDER BY n_tup_upd DESC LIMIT 10;
```

**Подводный камень:** добавление одного индекса на часто обновляемую колонку может незаметно уничтожить HOT для всей таблицы — таблица с 98% HOT-обновлений может упасть до 0%, потому что теперь каждое обновление меняет индексированную колонку, а возникающий write amplification (одна вставка в индекс на каждый индекс на каждое обновление плюс следующий за этим bloat индексов) проявляется как «база стала медленнее после того, как мы добавили индекс для того самого отчёта».

---

## Free Space Map и Visibility Map

У каждой таблицы помимо основного heap есть два вспомогательных fork'а:

| Fork | Суффикс | Гранулярность | Назначение |
|---|---|---|---|
| Main | *(нет)* | Страницы по 8 КБ | Сами кортежи |
| FSM | `_fsm` | 1 байт на страницу (корзины по ~32 байта) | Где есть место для нового кортежа? |
| VM | `_vm` | **2 бита на страницу** | бит all-visible, бит all-frozen |

- **FSM** — дерево значений свободного места; `INSERT` сверяется с ним, чтобы найти страницу с местом, а не всегда дописывать в конец. Обновляется VACUUM; HOT pruning обновляет его лишь приблизительно.
- **Бит all-visible в VM** — устанавливается, когда *каждый* кортеж на странице виден *каждому* возможному snapshot. Позволяет VACUUM полностью пропускать страницу и делает возможными index-only scan.
- **Бит all-frozen в VM** (PG 9.6+) — устанавливается, когда все кортежи на странице заморожены; это позволяет даже aggressive/anti-wraparound vacuum пропускать страницу. Это главная причина, по которой wraparound-вакуумы больших статичных таблиц стали дешёвыми.

**Index-only scan целиком зависит от VM:**

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT customer_id FROM orders WHERE customer_id BETWEEN 100 AND 200;

-- Index Only Scan using idx_orders_customer on orders
--   Heap Fetches: 0        <-- VM полностью выставлена: без обращения к heap, быстрый случай
-- Index Only Scan using idx_orders_customer on orders
--   Heap Fetches: 41208    <-- VM устарела: для каждой строки всё равно пришлось идти в heap
```

> **Ключевая мысль:** «Index Only Scan» в плане не означает, что обращения к heap удалось избежать. Значение имеет число `Heap Fetches`, и ненулевое значение означает, что visibility map устарела — это чинится обычным `VACUUM`, менять индексы не нужно.

**Подводный камень:** insert-only таблице всё равно нужен VACUUM. Без него биты VM никогда не выставляются, index-only scan деградирует до сплошных обращений к heap, а таблица в итоге попадает под anti-wraparound vacuum в самый неподходящий момент. «Мы никогда не обновляем и не удаляем, поэтому VACUUM нам не нужен» — неверно по обеим причинам.

---

## Как на самом деле работает VACUUM: три фазы

Lazy `VACUUM` (не `VACUUM FULL`) берёт только `SHARE UPDATE EXCLUSIVE` — параллельные чтения *и* записи продолжаются.

```
Phase 1: HEAP SCAN
  Scan pages not marked all-visible in the VM.
  Prune HOT chains, collect dead tuple TIDs into memory
  (maintenance_work_mem; PG17+ uses a TID store that holds far more per byte).
  Freeze tuples older than vacuum_freeze_min_age. Update FSM + VM.
        |
        v
Phase 2: INDEX VACUUM
  For EACH index: scan it and remove every entry whose TID is in the dead list.
  (bulkdelete). Cost is proportional to total index size, not to dead-tuple count.
        |
        v
Phase 3: HEAP VACUUM
  Revisit the collected pages, turn dead line pointers into LP_UNUSED,
  reclaim the space into the page's free space, update FSM.
        |
        v
  If the dead-TID list filled maintenance_work_mem mid-scan, phases 2+3 run,
  the list is emptied, and the heap scan RESUMES -> multiple index passes.
  Finally: truncate trailing all-empty pages (needs a brief ACCESS EXCLUSIVE,
  released immediately if anyone else wants the table).
```

| Параметр | Типичное значение по умолчанию | Эффект |
|---|---|---|
| `maintenance_work_mem` | 64 MB | Память под мёртвые TID. Слишком мало → повторные проходы по индексам. 1 GB — распространённая настройка на сервере. |
| `autovacuum_work_mem` | `-1` (используется `maintenance_work_mem`) | Бюджет на один autovacuum-воркер; умножайте на `autovacuum_max_workers`. |
| `vacuum_cost_delay` | `0` (ручной) | Пауза троттлинга на каждую порцию cost limit. |
| `autovacuum_vacuum_cost_delay` | `2 ms` (PG12+) | Троттлинг autovacuum. На быстром хранилище поставьте `0` или поднимите `cost_limit`. |
| `autovacuum_vacuum_cost_limit` | `-1` → 200 | Единицы работы до паузы; общие для всех воркеров. |
| `autovacuum_vacuum_scale_factor` | `0.2` | Срабатывание при 20% мёртвых кортежей — слишком мягко для больших таблиц. |
| `autovacuum_vacuum_threshold` | `50` | Прибавляется к слагаемому со scale factor. |
| `autovacuum_vacuum_insert_scale_factor` | `0.2` (PG13+) | Запускает vacuum на insert-only таблицах. |

Переопределения на уровне таблицы — обычное решение для большой горячей таблицы:

```sql
ALTER TABLE events SET (
  autovacuum_vacuum_scale_factor = 0.01,   -- 1% вместо 20%
  autovacuum_vacuum_threshold    = 1000,
  autovacuum_vacuum_cost_delay   = 0       -- без троттлинга на NVMe
);
```

| Вариант | Блокировка | Переписывает таблицу | Возвращает место ОС | Нужен 2x диск |
|---|---|---|---|---|
| `VACUUM` | SHARE UPDATE EXCLUSIVE | Нет | Только пустые страницы в конце | Нет |
| `VACUUM FULL` | **ACCESS EXCLUSIVE** | Да | Да | Да |
| `CLUSTER` | **ACCESS EXCLUSIVE** | Да (в порядке индекса) | Да | Да |
| `pg_repack` | Короткий AEL в начале/конце | Да | Да | Да |

**Подводный камень:** `VACUUM FULL` — это не «более сильный VACUUM», а полная перезапись таблицы под блокировкой `ACCESS EXCLUSIVE`, которая на всё время блокирует всех читателей и писателей и перестраивает все индексы. На таблице в 500 ГБ это часы полного простоя. Для удаления bloat онлайн используйте `pg_repack` или `pg_squeeze`.

---

## Почему VACUUM не всегда может удалить мёртвые кортежи

VACUUM может удалить только тот кортеж, чей `xmax` старше **глобального горизонта xmin** — самого старого snapshot, который ещё может понадобиться какому-либо backend. Четыре вещи удерживают этот горизонт:

| Блокирующий фактор | Где увидеть | Решение |
|---|---|---|
| **Долгая транзакция** (вкл. `idle in transaction` со snapshot или XID) | `pg_stat_activity.backend_xmin` / `backend_xid`, `xact_start` | `idle_in_transaction_session_timeout`, завершить backend |
| **Заброшенный replication slot** | `pg_replication_slots.xmin` / `catalog_xmin`, `active = false` | `pg_drop_replication_slot()`, `max_slot_wal_keep_size` |
| **Standby с `hot_standby_feedback = on`**, выполняющий долгий запрос | `pg_stat_replication.backend_xmin` | `statement_timeout` на standby, тюнинг запроса или `hot_standby_feedback = off` |
| **Осиротевшая prepared transaction** (2PC) | `pg_prepared_xacts.prepared` | `ROLLBACK PREPARED '<gid>'` |

```sql
-- Один запрос, покрывающий все четыре источника удержания горизонта:
SELECT 'backend' AS kind, pid::text AS id, coalesce(backend_xmin, backend_xid)::text AS xmin,
       now() - xact_start AS age, state, left(query, 60) AS detail
FROM pg_stat_activity WHERE backend_xmin IS NOT NULL OR backend_xid IS NOT NULL
UNION ALL
SELECT 'slot', slot_name, xmin::text, NULL, active::text, plugin
FROM pg_replication_slots WHERE xmin IS NOT NULL OR catalog_xmin IS NOT NULL
UNION ALL
SELECT 'prepared_xact', gid, transaction::text, now() - prepared, NULL, database
FROM pg_prepared_xacts
ORDER BY 3;
```

**Подводный камень:** autovacuum может раз за разом успешно отрабатывать, сообщать об успехе и удалять *ноль* мёртвых кортежей, пока bloat продолжает расти. «Autovacuum работает, значит, дело не в bloat» — классический неверный вывод: проверьте горизонт xmin прежде, чем проверять настройки autovacuum.

---

## Transaction ID Wraparound целиком

XID в PostgreSQL **32-битные**: ~4,29 миллиарда значений, используемых как кольцевое пространство, где каждый XID считает 2^31 (≈2,1 миллиарда) XID позади себя «прошлым», а 2^31 впереди — «будущим».

```
             circular 32-bit XID space (4.29e9 slots)
                      current XID = C
       ...  C-2^31  ................  C  ................  C+2^31 ...
           |<---- in the PAST ---->|    |<--- in the FUTURE --->|
                                            (invisible!)

  If a tuple's xmin falls more than 2^31 behind C, it wraps into the
  "future" half and the row SILENTLY DISAPPEARS.
```

**Защита — это freezing.** Замороженный кортеж считается бесконечно старым и не участвует в кольцевом сравнении. Начиная с PG 9.4 это бит `HEAP_XMIN_FROZEN` в infomask, а не перезапись `xmin` на `FrozenTransactionId` (2).

| Параметр | По умолчанию | Роль |
|---|---|---|
| `vacuum_freeze_min_age` | 50 M | Минимальный возраст кортежа, при котором обычный vacuum станет его замораживать |
| `vacuum_freeze_table_age` | 150 M | Возраст таблицы, при котором обычный VACUUM становится **aggressive** (игнорирует бит all-visible в VM, сканирует все не all-frozen страницы) |
| `autovacuum_freeze_max_age` | 200 M | Возраст таблицы, принудительно запускающий **anti-wraparound autovacuum**, даже если autovacuum отключён |
| `vacuum_failsafe_age` (PG14+) | 1.6 B | Vacuum отбрасывает cost delay и пропускает вакуум индексов, чтобы закончить быстрее |
| *(зашито в коде)* | осталось 40 M | `WARNING: database "x" must be vacuumed within N transactions` |
| *(зашито в коде)* | осталось 3 M | **Отказывается принимать новые пишущие транзакции** — `ERROR: database is not accepting commands that assign new transaction IDs to avoid wraparound data loss` |

Запросы мониторинга, которые должны быть в вашем алертинге:

```sql
-- Оставшийся запас по каждой базе
SELECT datname,
       age(datfrozenxid) AS xid_age,
       2^31 - age(datfrozenxid) AS xids_remaining,
       round(100.0 * age(datfrozenxid) / 2147483648, 2) AS pct_to_wraparound
FROM pg_database ORDER BY xid_age DESC;

-- Худшие таблицы (именно они на деле сдерживают datfrozenxid всей базы)
SELECT c.oid::regclass AS table_name,
       age(c.relfrozenxid) AS xid_age,
       pg_size_pretty(pg_total_relation_size(c.oid)) AS size
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r','m','t') AND n.nspname NOT IN ('pg_catalog','information_schema')
ORDER BY age(c.relfrozenxid) DESC LIMIT 20;

-- Выполняется ли прямо сейчас anti-wraparound vacuum?
SELECT p.pid, p.relid::regclass, a.query, p.phase,
       p.heap_blks_scanned, p.heap_blks_total,
       round(100.0*p.heap_blks_scanned/NULLIF(p.heap_blks_total,0),1) AS pct
FROM pg_stat_progress_vacuum p JOIN pg_stat_activity a USING (pid);
```

- **Anti-wraparound autovacuum нельзя отменить в обычном смысле** — `pg_cancel_backend()` срабатывает, но autovacuum тут же запускает его заново. Отмена в цикле — это то, как базы доходят до порога read-only.
- **Он не уступает блокировку** конфликтующему DDL, как это делает обычный autovacuum, поэтому `ALTER TABLE` может часами выглядеть зависшим за ним.
- **`VACUUM FREEZE`** принудительно замораживает все подходящие кортежи независимо от `vacuum_freeze_min_age` — правильно запускать его на таблице сразу после bulk-загрузки, в окно обслуживания, чтобы это никогда не стало аварией позже.

```sql
VACUUM (FREEZE, VERBOSE, ANALYZE) big_archive_table;
-- PG12+: пройти по всему с удобным для прогресса параллельным вакуумом индексов
VACUUM (FREEZE, PARALLEL 4) big_archive_table;
```

**Подводный камень:** у `MultiXactId` есть собственное, отдельное 32-битное пространство со своим wraparound (`autovacuum_multixact_freeze_max_age`, `pg_database.datminmxid`). Нагрузка с обилием `SELECT ... FOR SHARE` / блокировок строк по foreign key может упереться в MultiXact wraparound, когда обычный возраст XID выглядит совершенно здоровым, — мониторьте и `mxid_age(relminmxid)`, а не только `age(relfrozenxid)`.

---

## Разобранный пример: расследование bloat от начала до конца

**Симптом (2026-03-14 09:40 Asia/Manila):** таблица `payments.transactions` занимает на диске 412 ГБ; точечный поиск по `id`, занимавший 0,4 мс, теперь занимает 180 мс. Объём записи не изменился.

### Шаг 1 — убедиться, что это мёртвые кортежи, а не реальный рост

```sql
SELECT relname, n_live_tup, n_dead_tup,
       round(100.0*n_dead_tup/NULLIF(n_live_tup+n_dead_tup,0),1) AS dead_pct,
       last_vacuum, last_autovacuum, autovacuum_count
FROM pg_stat_user_tables WHERE relname = 'transactions';
```

```
   relname    | n_live_tup | n_dead_tup | dead_pct |     last_vacuum     |   last_autovacuum   | autovacuum_count
--------------+------------+------------+----------+---------------------+---------------------+------------------
 transactions |  214883010 |  389240117 |     64.4 |                     | 2026-03-14 09:31:02 |              812
```

- 389 M мёртвых кортежей против 215 M живых — **64% таблицы мертво**.
- `last_autovacuum` был 9 минут назад, а `autovacuum_count` равен 812: autovacuum работает постоянно и ничего не добивается. Такая картина прямо указывает на горизонт xmin.

### Шаг 2 — оценить объём, который можно вернуть

```sql
SELECT c.oid::regclass AS tbl,
       pg_size_pretty(pg_relation_size(c.oid))                       AS heap_size,
       pg_size_pretty(pg_indexes_size(c.oid))                        AS index_size,
       s.n_live_tup, s.n_dead_tup,
       pg_size_pretty(
         (pg_relation_size(c.oid)
          * s.n_dead_tup / NULLIF(s.n_live_tup + s.n_dead_tup,0))::bigint
       ) AS approx_dead_bytes
FROM pg_class c
JOIN pg_stat_user_tables s ON s.relid = c.oid
WHERE c.oid = 'payments.transactions'::regclass;
```

```
          tbl          | heap_size | index_size | n_live_tup | n_dead_tup | approx_dead_bytes
-----------------------+-----------+------------+------------+------------+-------------------
 payments.transactions | 318 GB    | 94 GB      |  214883010 |  389240117 | 204 GB
```

Для точной цифры (медленнее, читает всю таблицу) используйте `pgstattuple`:

```sql
CREATE EXTENSION IF NOT EXISTS pgstattuple;
SELECT * FROM pgstattuple('payments.transactions');
-- tuple_percent | dead_tuple_percent | free_percent
--          31.4 |               61.8 |          5.9
```

### Шаг 3 — найти, что удерживает горизонт xmin

```sql
SELECT pid, usename, application_name, state,
       now() - xact_start AS xact_age,
       backend_xmin, left(query, 70) AS query
FROM pg_stat_activity
WHERE backend_xmin IS NOT NULL OR backend_xid IS NOT NULL
ORDER BY greatest(age(backend_xmin), age(backend_xid)) DESC LIMIT 5;
```

```
  pid  | usename  | application_name |        state        |    xact_age     | backend_xmin |             query
-------+----------+------------------+---------------------+-----------------+--------------+-------------------------------
 28841 | analytics| metabase         | idle in transaction | 4 days 06:12:55 |    918204771 | BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT 1
 31002 | app      | api-worker-7     | active              | 00:00:00.214    |   1104882930 | SELECT * FROM transactions ...
```

```sql
-- Сколько мёртвых кортежей защищает эта одна сессия?
SELECT txid_current() - 918204771 AS xids_held_open;
--  xids_held_open
-- ----------------
--       186678159
```

**CONFIRMED:** соединение Metabase открыло транзакцию `REPEATABLE READ` четыре дня назад, выполнило `SELECT 1` и ушло в idle. Его snapshot закрепляет xmin на XID 918 204 771; каждую строку, удалённую или обновлённую за прошедшие с тех пор ~187 M транзакций, **невозможно удалить**. Autovacuum каждые несколько минут сканировал 318 ГБ и ничего не удалял.

### Шаг 4 — решение

```sql
-- 1. Освободить горизонт (read-only сессия, завершать безопасно).
SELECT pg_terminate_backend(28841);

-- 2. Не допустить повторения: глобально и для провинившейся роли.
ALTER SYSTEM SET idle_in_transaction_session_timeout = '15min';
SELECT pg_reload_conf();
ALTER ROLE analytics SET idle_in_transaction_session_timeout = '2min';

-- 3. Дать VACUUM действительно вернуть место в FSM.
VACUUM (VERBOSE, PARALLEL 4) payments.transactions;

-- 4. Сделать так, чтобы впредь autovacuum успевал за этой таблицей.
ALTER TABLE payments.transactions SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_vacuum_threshold    = 5000,
  autovacuum_vacuum_cost_delay   = 0,
  fillfactor                     = 90
);
```

```bash
# 5. Вернуть 204 ГБ файловой системе БЕЗ простоя из-за ACCESS EXCLUSIVE.
pg_repack -h db-primary -d payments -t payments.transactions --jobs 4 --no-kill-backend
```

### Результат

| Метрика | До | После VACUUM | После pg_repack |
|---|---|---|---|
| Размер heap | 318 GB | 318 GB | 112 GB |
| Размер индексов | 94 GB | 94 GB | 31 GB |
| `dead_tuple_percent` | 61.8 | 0.3 | 0.1 |
| Точечный поиск по `id` | 180 мс | 22 мс | 0,5 мс |
| Buffer cache hit ratio | 71% | 88% | 99.4% |

> **Ключевая мысль:** обычный `VACUUM` сразу восстановил *корректность* free space map, но ничего не вернул ОС, потому что мёртвое пространство было перемешано по всему heap, а не находилось в конце. Чтобы вернуть диск, потребовалась перезапись — а bloat вообще возник только из-за одной простаивающей BI-сессии. Тюнинг параметров на шаге 4 — это страховка; настоящим исправлением был шаг 1.

**Подводный камень:** после `pg_repack` или `VACUUM FULL` явно запустите `ANALYZE`. Перезапись сбрасывает физическую корреляцию таблицы, что подрывает предпосылки полезности BRIN-индексов и меняет оценки стоимости планировщика — см. `index-internals-btree-gin-brin.deep-dive.md`. Статистика при перезаписи автоматически *не* пересчитывается.

---

## Перекрёстные ссылки

- `wal-checkpoints-and-durability.deep-dive.md` — объём WAL от VACUUM и почему freezing дорог во время checkpoint.
- `index-internals-btree-gin-brin.deep-dive.md` — bloat индексов, который фаза 2 VACUUM не может полностью вернуть.
- `postgresql-replication-and-failover.deep-dive.md` — `hot_standby_feedback` и его следствие в виде bloat на primary.
- `postgresql-troubleshooting-playbook.deep-dive.md` — разделы по симптомам для алертов о bloat и XID wraparound.
- `../../12-databases-storage/deep-dives/query-optimization-and-explain-plans.deep-dive.md` — как bloat искажает оценки стоимости планировщика через раздутый `relpages`.
