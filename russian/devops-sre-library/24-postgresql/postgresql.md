# PostgreSQL и администрирование баз данных

Эксплуатация именно PostgreSQL: модель процессов, MVCC и VACUUM, WAL, индексирование, репликация, HA, backup, пулинг, тюнинг, мониторинг, безопасность, обновления, managed- и Kubernetes-развёртывания. Общая теория баз данных (ACID, CAP, аномалии изоляции, шардирование, общий пулинг) изложена в [`12-databases-storage/databases-storage.md`](../12-databases-storage/databases-storage.md) и здесь не повторяется.

> **Ключевая мысль:** почти любой production-инцидент с PostgreSQL сводится к одному из четырёх архитектурных решений — процесс на соединение, MVCC с обновлениями не на месте, WAL как единственный источник durability и cost-based планировщик, питающийся выборочной статистикой. Изучите эти четыре — остальное уже конфигурация.

## Оглавление
- [Архитектура процессов и памяти](#архитектура-процессов-и-памяти)
- [MVCC и изоляция](#mvcc-и-изоляция)
- [VACUUM и Autovacuum](#vacuum-и-autovacuum)
- [WAL, Checkpoints и durability](#wal-checkpoints-и-durability)
- [Индексирование](#индексирование)
- [Планирование запросов и статистика](#планирование-запросов-и-статистика)
- [Репликация](#репликация)
- [HA и failover](#ha-и-failover)
- [Backup и восстановление](#backup-и-восстановление)
- [Управление соединениями](#управление-соединениями)
- [Партиционирование](#партиционирование)
- [Тюнинг конфигурации](#тюнинг-конфигурации)
- [Мониторинг](#мониторинг)
- [Безопасность](#безопасность)
- [Расширения](#расширения)
- [Обновления](#обновления)
- [Managed PostgreSQL и PostgreSQL в Kubernetes](#managed-postgresql-и-postgresql-в-kubernetes)
- [Типичные production-сбои](#типичные-production-сбои)

---

## Архитектура процессов и памяти

PostgreSQL — многопроцессный, а не многопоточный. Один супервизор (`postmaster`) делает fork отдельного процесса ОС на каждое клиентское соединение плюс фиксированный набор вспомогательных процессов; все они разделяют один сегмент shared memory.

```
                 clients (apps, psql, PgBouncer)
                        |  TCP 5432 / unix socket
                        v
  +---------------------------------------------------------------+
  | postmaster — listens, authenticates via fork, supervises,      |
  | restarts all children if any backend crashes                   |
  +---------------------------------------------------------------+
        | fork() per connection              | forked at startup
        v                                    v
  +-----------+ +-----------+   +------------------------------------+
  | backend 1 | | backend N |   | checkpointer     background writer  |
  | private:  | |           |   | walwriter        autovacuum launcher|
  | work_mem, | |           |   |   -> autovacuum workers (N)         |
  | temp_buf, | |           |   | archiver         logical repl launch|
  | catcache  | |           |   | walsender(s)     startup (standby)  |
  +-----------+ +-----------+   | walreceiver      walsummarizer PG17 |
        |             |         +------------------------------------+
        v             v                         |
  +---------------------------------------------------------------+
  | SHARED MEMORY: shared_buffers (8 KB pages) | WAL buffers |     |
  | lock table | proc array (snapshots) | CLOG/pg_xact SLRU |      |
  | cumulative stats (in shmem since PG15; stats collector gone)   |
  +---------------------------------------------------------------+
        |                                      |
        v                                      v
  base/<dboid>/<relfilenode> (1 GB segments)   pg_wal/ (16 MB segments) -> archive
```

| Процесс | Задача | Признак сбоя |
|---|---|---|
| **postmaster** | Принимает соединения, форкает backend'ы, перезапускает кластер после падения backend'а | `SIGKILL` любого backend'а (OOM killer) → postmaster завершает все backend'ы и запускает crash recovery |
| **backend** (`client backend`) | Разбирает, планирует и выполняет запросы одной сессии | Рост памяти из-за `work_mem` × узлы × parallel workers |
| **checkpointer** | Сбрасывает грязные буферы, пишет запись checkpoint | Всплески I/O каждые `checkpoint_timeout` / `max_wal_size` |
| **background writer** | Понемногу сбрасывает грязные буферы, чтобы backend'ам редко приходилось писать самим | Высокий `buffers_backend` (до PG17) / записи `client backend` в `pg_stat_io` |
| **walwriter** | Сбрасывает WAL-буферы для асинхронных коммитов | — |
| **autovacuum launcher / workers** | Планирует и выполняет VACUUM/ANALYZE | Все workers заняты гигантскими таблицами → маленькие горячие таблицы голодают |
| **archiver** | Запускает `archive_command` / `archive_library` на каждый WAL-сегмент | Команда падает → `pg_wal/` растёт до заполнения диска |
| **walsender / walreceiver** | Передают WAL на standby и логическим подписчикам и принимают его | Lag, удержание WAL слотом |
| **startup** | Проигрывает WAL (crash recovery, standby, PITR) | Однопоточный replay → lag standby при write-heavy primary |

**Распределение памяти:**

| Область | Область действия | Чем задаётся размер |
|---|---|---|
| `shared_buffers` | Общая, выделяется при старте | `shared_buffers` (restart) |
| WAL-буферы | Общая | `wal_buffers` (restart) |
| Память sort/hash | На узел плана, на backend, на parallel worker | `work_mem` × `hash_mem_multiplier` для хэшей |
| Maintenance-память | На VACUUM / CREATE INDEX / ALTER ADD FK | `maintenance_work_mem`, `autovacuum_work_mem` |
| Временные таблицы | На backend | `temp_buffers` |
| Page cache ОС | Ядро, общий со всеми | Всё, что осталось — PostgreSQL полагается на двойную буферизацию |

- **Цена модели «backend на соединение»** — каждый backend это полноценный процесс со своим catalog/relcache и приватной памятью; idle backend'ы всё равно стоят RAM, а получение snapshot масштабируется с размером proc array (улучшено в PG14, но всё ещё не бесплатно).
- **Следствие** — тысячи прямых соединений снижают throughput; решение — пулер, а не больший `max_connections` (см. [Управление соединениями](#управление-соединениями)).
- **Background workers** — расширения (`pg_cron`, TimescaleDB, `pg_partman_bgw`) и parallel query используют `max_worker_processes`; parallel query берёт из `max_parallel_workers` внутри этого лимита.

```sql
SELECT backend_type, count(*) FROM pg_stat_activity GROUP BY 1 ORDER BY 2 DESC;
```

> **Подводный камень:** выбор Linux OOM killer'ом одного backend'а убивает сессии всего кластера — postmaster считает любое аварийное завершение дочернего процесса возможным повреждением shared memory и перезапускает всё. На выделенных хостах ставьте `vm.overcommit_memory=2` и рассчитывайте `work_mem` от числа соединений, а не от одного запроса.

---

## MVCC и изоляция

Внутреннее устройство: [`deep-dives/mvcc-and-vacuum-internals.deep-dive.md`](deep-dives/mvcc-and-vacuum-internals.deep-dive.md).

- **Версионирование tuple** — каждая версия строки несёт `xmin` (XID вставки) и `xmax` (XID удаления/блокировки). Snapshot определяет видимость по ним плюс по статусу коммита в `pg_xact`.
- **UPDATE = DELETE + INSERT** — старой версии проставляется `xmax`, новая пишется в другое место; каждый индекс, указывающий на строку, получает новую запись, если только обновление не **HOT**.
- **HOT (heap-only tuple)** — не менялся ни один индексированный столбец *и* на той же странице есть свободное место → записи в индексы нет. Понижайте `fillfactor` (например, 80-90) на таблицах с частыми обновлениями, чтобы место оставалось.
- **Читатели не блокируют писателей, писатели не блокируют читателей** — блокируют друг друга только писатели одной строки (row lock через `xmax`).
- **Bloat** — мёртвые версии остаются на диске, пока их не уберёт VACUUM, а VACUUM может убирать только версии старше самого старого активного snapshot.

```sql
-- Посмотреть скрытые системные столбцы
SELECT xmin, xmax, ctid, * FROM orders WHERE id = 42;

-- Доля HOT по таблицам
SELECT relname, n_tup_upd, n_tup_hot_upd,
       round(100.0 * n_tup_hot_upd / nullif(n_tup_upd, 0), 1) AS hot_pct
FROM pg_stat_user_tables ORDER BY n_tup_upd DESC LIMIT 20;
```

**Изоляция именно в PostgreSQL:**

| Уровень | Поведение PG | Ошибка, требующая retry |
|---|---|---|
| Read Uncommitted | Молча трактуется как Read Committed — грязных чтений не бывает никогда | — |
| Read Committed (по умолчанию) | Новый snapshot **на каждый оператор**; UPDATE перепроверяет последнюю версию строки (EvalPlanQual) | — |
| Repeatable Read | Один snapshot **на транзакцию**; фантомы тоже предотвращаются (snapshot isolation) | `40001 could not serialize access due to concurrent update` |
| Serializable | Snapshot isolation + **SSI** (предикатные блокировки SIREAD обнаруживают циклы rw-зависимостей) | `40001 could not serialize access due to read/write dependencies` |

- **SSI** — блокирующих локов не добавляет; отслеживает read/write-зависимости и прерывает одну транзакцию опасной структуры. Ловит write skew, который RR пропускает.
- **Цена SSI** — ложные срабатывания растут при sequential scan (предикатные блокировки на уровне отношения); настраивайте `max_pred_locks_per_transaction`, если при Serializable видите `out of shared memory`.
- **Явные блокировки** — `SELECT ... FOR UPDATE / FOR NO KEY UPDATE / FOR SHARE / FOR KEY SHARE`; `SKIP LOCKED` для queue workers; `NOWAIT`, чтобы сразу получить отказ.

```sql
-- Паттерн очереди заданий: workers никогда не блокируют друг друга
BEGIN;
SELECT id FROM jobs WHERE state = 'queued'
ORDER BY id LIMIT 10 FOR UPDATE SKIP LOCKED;
-- ... обработка, UPDATE jobs SET state = 'done' WHERE id = ANY(...)
COMMIT;
```

> **Подводный камень:** RR и Serializable корректны, только если приложение делает retry на SQLSTATE `40001` (и `40P01` deadlock). Смена уровня изоляции без добавления retry-цикла превращает тихие аномалии в ошибки, видимые пользователю.

---

## VACUUM и Autovacuum

Внутреннее устройство: [`deep-dives/mvcc-and-vacuum-internals.deep-dive.md`](deep-dives/mvcc-and-vacuum-internals.deep-dive.md).

| Операция | Что делает | Блокировка | Применение |
|---|---|---|---|
| `VACUUM` | Убирает мёртвые tuples, обновляет FSM + visibility map, замораживает старые XID | `SHARE UPDATE EXCLUSIVE` (DML продолжается) | Рутина; это делает autovacuum |
| `VACUUM (FREEZE)` | Агрессивная заморозка всех tuples | Та же | Перед wraparound, после bulk load |
| `VACUUM (ANALYZE)` | Vacuum + обновление статистики планировщика | Та же | После массовых изменений |
| `VACUUM FULL` | Переписывает таблицу компактно, возвращает место ОС | `ACCESS EXCLUSIVE` — блокирует чтения | Почти никогда в prod; используйте `pg_repack` |
| `ANALYZE` | Только выборка строк для статистики | `SHARE UPDATE EXCLUSIVE` | После загрузок, после major upgrade |

- Обычный VACUUM **не уменьшает файл** (кроме отсечения пустых страниц в конце); он делает место пригодным для повторного использования.
- Index-only scan зависит от **visibility map**, которую поддерживает VACUUM — таблицам только со вставками vacuum тоже нужен (PG13+ запускает его по порогам вставок).

**Параметры autovacuum:**

| Параметр | По умолчанию | Смысл / тюнинг |
|---|---|---|
| `autovacuum_max_workers` | 3 | Одновременные workers на весь кластер; до PG18 требует restart |
| `autovacuum_naptime` | 1min | Интервал пробуждения launcher на каждую базу |
| `autovacuum_vacuum_threshold` | 50 | Базовое число мёртвых tuples до vacuum |
| `autovacuum_vacuum_scale_factor` | 0.2 | Доля таблицы — 20% таблицы в 1 млрд строк = 200 млн мёртвых строк до vacuum; понижайте до 0.01-0.05 для каждой крупной таблицы |
| `autovacuum_vacuum_insert_threshold` / `_scale_factor` | 1000 / 0.2 | PG13+: vacuum таблиц только со вставками (visibility map, заморозка) |
| `autovacuum_analyze_threshold` / `_scale_factor` | 50 / 0.1 | Когда запускается ANALYZE |
| `autovacuum_vacuum_cost_limit` | -1 (→ `vacuum_cost_limit` = 200) | I/O-бюджет, **общий** для всех workers; на SSD поднимайте до 1000-2000 |
| `autovacuum_vacuum_cost_delay` | 2ms (PG12+; раньше 20ms) | Пауза после исчерпания бюджета; 0 = без троттлинга |
| `autovacuum_freeze_max_age` | 200M | Принудительный anti-wraparound vacuum (работает даже при autovacuum=off) |
| `vacuum_freeze_min_age` / `vacuum_freeze_table_age` | 50M / 150M | Когда замораживаются tuples / когда vacuum становится агрессивным |
| `vacuum_failsafe_age` | 1.6B | PG14+: отключает троттлинг и очистку индексов, чтобы быстро закончить заморозку |
| `autovacuum_work_mem` | -1 (→ `maintenance_work_mem`) | Память под мёртвые TID; PG17 убрал потолок в 1 ГБ за счёт TID store |

Формула срабатывания: `vacuum when n_dead_tup > threshold + scale_factor × reltuples`.

```sql
-- Переопределение на уровне таблицы для горячей крупной таблицы
ALTER TABLE orders SET (autovacuum_vacuum_scale_factor = 0.01,
                        autovacuum_vacuum_cost_limit = 2000);
```

**XID wraparound:**

- XID 32-битные и сравниваются по модулю 2^32 — любой незамороженный tuple старше ~2.1 млрд транзакций оказался бы «в будущем» и исчез.
- **Заморозка** помечает старые tuples видимыми всем, что позволяет переиспользовать XID.
- Предупреждения начинаются примерно за 40M XID до предела; когда остаётся около 3M (PG14+), сервер отказывается выдавать новые XID, и DML падает до завершения VACUUM.
- Что блокирует заморозку — то же, что вызывает bloat: долгие транзакции, заброшенные replication slots, осиротевшие prepared transactions, `hot_standby_feedback` от standby с долгими запросами.

```sql
-- Возраст XID на уровне баз
SELECT datname, age(datfrozenxid) AS xid_age,
       round(100.0 * age(datfrozenxid) / 2147483647, 1) AS pct_to_wraparound
FROM pg_database ORDER BY xid_age DESC;

-- Самые старые таблицы
SELECT c.oid::regclass AS rel, age(c.relfrozenxid) AS xid_age,
       pg_size_pretty(pg_total_relation_size(c.oid)) AS size
FROM pg_class c
WHERE c.relkind IN ('r', 'm', 't')
ORDER BY age(c.relfrozenxid) DESC LIMIT 20;

-- Что удерживает горизонт xmin (блокирует очистку и заморозку)
SELECT 'backend' AS src, pid::text AS id, coalesce(backend_xmin, backend_xid) AS xmin, greatest(age(backend_xmin), age(backend_xid)) AS age
FROM pg_stat_activity WHERE backend_xmin IS NOT NULL OR backend_xid IS NOT NULL
UNION ALL
SELECT 'slot', slot_name::text, xmin, age(xmin)
FROM pg_replication_slots WHERE xmin IS NOT NULL
UNION ALL
SELECT 'slot_catalog', slot_name::text, catalog_xmin, age(catalog_xmin)
FROM pg_replication_slots WHERE catalog_xmin IS NOT NULL
UNION ALL
SELECT 'prepared_xact', gid, transaction, age(transaction)
FROM pg_prepared_xacts
ORDER BY 4 DESC;

-- Идущие vacuum'ы и их прогресс
SELECT p.pid, p.relid::regclass AS rel, p.phase,
       p.heap_blks_scanned, p.heap_blks_total, p.index_vacuum_count,
       now() - a.xact_start AS running_for
FROM pg_stat_progress_vacuum p JOIN pg_stat_activity a USING (pid);
```

> **Подводный камень:** застрявший autovacuum почти никогда не лечится добавлением workers — сначала найдите, что удерживает горизонт xmin (запрос выше). Убивать autovacuum worker во время anti-wraparound прохода бесполезно: он сразу перезапустится и начнёт таблицу заново.

---

## WAL, Checkpoints и durability

Внутреннее устройство: [`deep-dives/wal-checkpoints-and-durability.deep-dive.md`](deep-dives/wal-checkpoints-and-durability.deep-dive.md).

- **Правило write-ahead** — страница данных может попасть на диск только после сброса WAL-записи, описывающей её изменение. Commit = WAL сброшен (в зависимости от `synchronous_commit`), а не файлы данных записаны.
- **WAL-сегменты** — файлы по 16 МБ в `pg_wal/`, именуются по timeline + LSN; размер сегмента задаётся через `initdb --wal-segsize`.
- **LSN** — байтовая позиция в потоке WAL (`0/3000148`); вся математика lag — это разность LSN.
- **Full-page writes** — первое изменение страницы после checkpoint записывает в WAL всю страницу 8 КБ для защиты от torn pages; поэтому объём WAL подскакивает сразу после каждого checkpoint.

| `wal_level` | Содержит | Даёт возможность |
|---|---|---|
| `minimal` | Только необходимое для crash recovery; часть bulk-операций пропускает WAL | Ничего сверх crash recovery; требует `max_wal_senders = 0` |
| `replica` (по умолчанию с PG10) | + данные для архивирования и physical standby | Streaming replication, PITR, `pg_basebackup` |
| `logical` | + информация об изменениях строк для декодирования | Logical replication, CDC (Debezium), `pg_logical_slot_*` |

**Checkpoints:**

| Параметр | По умолчанию | Эффект |
|---|---|---|
| `checkpoint_timeout` | 5min | Максимум времени между checkpoints; на нагруженных системах обычно 15-30min |
| `max_wal_size` | 1GB | Мягкий потолок; превышение форсирует досрочный checkpoint |
| `min_wal_size` | 80MB | Сколько переиспользуемых сегментов сохранять |
| `checkpoint_completion_target` | 0.9 (PG14+) | Размазать записи по этой доле интервала |
| `checkpoint_warning` | 30s | Логировать, если checkpoints из-за объёма WAL идут чаще этого |

- Более длинные интервалы → меньше full-page writes и I/O, но дольше crash recovery.
- Строка в логе `checkpoints are occurring too frequently` → поднимайте `max_wal_size`.
- Счётчики checkpoint: `pg_stat_checkpointer` (PG17+), раньше `pg_stat_bgwriter` — сравнивайте `num_requested` и `num_timed` (`checkpoints_req` и `checkpoints_timed` до PG17).

**Уровни durability коммита:**

| `synchronous_commit` | Commit возвращается после | Окно потерь при crash/failover |
|---|---|---|
| `off` | WAL записан только в буферы | До ~3× `wal_writer_delay` коммитов; **без corruption**, теряются лишь недавние коммиты |
| `local` | Локальный WAL сброшен | На standby коммита может не быть |
| `remote_write` | Sync standby записал WAL в свою ОС (без fsync) | Теряется, если одновременно падает ОС standby |
| `on` (по умолчанию) | Локальный flush + flush на sync standby (если задан `synchronous_standby_names`) | Нет для закоммиченных транзакций на sync standby |
| `remote_apply` | Sync standby проиграл запись | Нет; read-your-writes на standby |

- `synchronous_commit` можно задавать на транзакцию: `SET LOCAL synchronous_commit = off;` для массовых малоценных записей.
- **Никогда** не ставьте `fsync = off` или `full_page_writes = off` на данных, которые вам важны — это риск corruption, а не просто потери.

**Архивирование:**

```ini
# postgresql.conf
archive_mode = on                          # требует restart
archive_command = 'pgbackrest --stanza=main archive-push %p'
archive_timeout = 60                       # принудительная смена сегмента на простаивающих системах (граница RPO)
```

```sql
SELECT archived_count, failed_count, last_archived_wal, last_failed_wal, last_failed_time
FROM pg_stat_archiver;
```

> **Подводный камень:** падающий `archive_command` никогда не отбрасывает WAL — `pg_wal/` растёт, пока не заполнится диск и primary не уйдёт в PANIC. Алертите на рост `failed_count` и на размер `pg_wal`, а не только на общую занятость диска.

---

## Индексирование

Внутреннее устройство: [`deep-dives/index-internals-btree-gin-brin.deep-dive.md`](deep-dives/index-internals-btree-gin-brin.deep-dive.md). Общая теория индексов: [`12-databases-storage`](../12-databases-storage/databases-storage.md#основы-индексирования).

| Тип | Операторы | Лучше всего для | Примечания |
|---|---|---|---|
| **B-tree** | `= < <= > >= BETWEEN IN`, `LIKE 'abc%'` (C collation или `text_pattern_ops`) | По умолчанию; PK/unique; ORDER BY | Дедупликация дубликатов с PG13+ |
| **Hash** | только `=` | Очень длинные ключи для равенства | Пишется в WAL и crash-safe с PG10 |
| **GIN** | `@> <@ && ?`, полнотекстовый `@@` | jsonb, массивы, tsvector, trigram (`pg_trgm`) | Медленные обновления смягчаются pending list (`fastupdate`) |
| **GiST** | Пересечение, вложенность, nearest-neighbor `<->` | Геометрия (PostGIS), диапазоны, exclusion constraints | Lossy; нужен recheck |
| **SP-GiST** | Разбиваемые пространства поиска | Диапазоны IP, quad-tree, префиксы текста | Нишевый |
| **BRIN** | Сводки по диапазонам блоков | Огромные append-only таблицы, скоррелированные с физическим порядком (timestamps) | Крошечный; бесполезен, если данные физически не упорядочены |

**Формы индексов:**

```sql
-- Partial: индексируются только строки, которые затрагивают запросы
CREATE INDEX idx_orders_pending ON orders (created_at) WHERE status = 'pending';

-- Expression: запрос должен использовать то же выражение
CREATE INDEX idx_users_email_lower ON users (lower(email));
SELECT * FROM users WHERE lower(email) = 'a@example.com';

-- Covering (PG11+): столбцы INCLUDE — это payload, а не ключи поиска -> index-only scan
CREATE INDEX idx_orders_cust_cov ON orders (customer_id) INCLUDE (total, status);

-- Составной: сначала столбцы равенства, столбец диапазона/сортировки последним
CREATE INDEX idx_orders_cust_date ON orders (customer_id, created_at DESC);
```

- **Порядок столбцов в составном индексе** — B-tree применим для префикса из ведущих столбцов. `(customer_id, created_at)` обслуживает `WHERE customer_id = ?` и `WHERE customer_id = ? AND created_at > ?`, но не один `WHERE created_at > ?` (skip scan в PG18 помогает, когда у ведущего столбца мало различных значений).
- **Index-only scan** требует актуальной visibility map — часто обновляемая таблица редко получает его без агрессивного vacuum.

**Построение в production:**

| Команда | Блокировка | Примечания |
|---|---|---|
| `CREATE INDEX` | `SHARE` — блокирует записи на всё время построения | Только на пустых/маленьких таблицах или в окно обслуживания |
| `CREATE INDEX CONCURRENTLY` | `SHARE UPDATE EXCLUSIVE` — DML продолжается | Два прохода по таблице, ждёт все более старые транзакции; нельзя внутри блока транзакции |
| `REINDEX INDEX CONCURRENTLY` (PG12+) | Та же | Строит новый, подменяет, удаляет старый; при сбое тоже оставляет invalid-индекс `_ccnew` |
| `DROP INDEX CONCURRENTLY` | Ждёт конфликтующие транзакции | Не для индексов, обеспечивающих constraints |

```sql
SET lock_timeout = '5s';     -- сразу получить отказ, а не вставать в очередь за долгими транзакциями
CREATE INDEX CONCURRENTLY idx_orders_status ON orders (status);

-- Сбой CIC/REINDEX CONCURRENTLY оставляет INVALID-индекс: поддерживается при записи, но не используется для чтения
SELECT indexrelid::regclass AS index, indrelid::regclass AS tbl
FROM pg_index WHERE NOT indisvalid;

DROP INDEX CONCURRENTLY idx_orders_status;   -- затем повторить построение

-- Прогресс построения (PG12+)
SELECT pid, relid::regclass, index_relid::regclass, phase, blocks_done, blocks_total
FROM pg_stat_progress_create_index;

-- Неиспользуемые индексы с последнего сброса статистики (проверьте и каждую реплику — статистика своя на узле)
SELECT s.schemaname, s.relname AS tbl, s.indexrelname AS index,
       pg_size_pretty(pg_relation_size(s.indexrelid)) AS size, s.idx_scan
FROM pg_stat_user_indexes s
JOIN pg_index i ON i.indexrelid = s.indexrelid
WHERE s.idx_scan = 0 AND NOT i.indisunique AND NOT i.indisprimary
ORDER BY pg_relation_size(s.indexrelid) DESC;
```

> **Подводный камень:** неудачный `CREATE INDEX CONCURRENTLY` сообщает об ошибке, но оставляет `INVALID`-индекс, который по-прежнему замедляет каждую запись. Unique CIC, упавший на дубликате, делает то же самое. Всегда проверяйте `indisvalid` после миграции и удаляйте остаток перед повтором.

---

## Планирование запросов и статистика

Общее чтение EXPLAIN (типы узлов, оценка и фактические строки): [`12-databases-storage/deep-dives/query-optimization-and-explain-plans.deep-dive.md`](../12-databases-storage/deep-dives/query-optimization-and-explain-plans.deep-dive.md). Процесс тюнинга: [`deep-dives/postgresql-performance-tuning.deep-dive.md`](deep-dives/postgresql-performance-tuning.deep-dive.md).

- **Cost model** — абстрактные единицы относительно одного последовательного чтения страницы (`seq_page_cost = 1.0`); total cost = страницы × стоимость страниц + tuples × стоимость CPU.
- **Поиск порядка join** — полный перебор до `join_collapse_limit`/`from_collapse_limit` (8), генетический оптимизатор (GEQO) начиная с `geqo_threshold` (12) таблиц.
- **Generic и custom планы** — prepared statements переходят на generic-план после 5 выполнений, если он не дороже; страдают перекошенные параметры. `plan_cache_mode = force_custom_plan` исправляет это на сессию/роль.

| Параметр стоимости | По умолчанию | Когда менять |
|---|---|---|
| `seq_page_cost` | 1.0 | Редко |
| `random_page_cost` | 4.0 | SSD/NVMe/облачное блочное хранилище → 1.1-1.5 |
| `cpu_tuple_cost` | 0.01 | Редко |
| `cpu_index_tuple_cost` | 0.005 | Редко |
| `cpu_operator_cost` | 0.0025 | Редко |
| `effective_cache_size` | 4GB | Всегда — сообщает планировщику, сколько вероятно закэшировано (ничего не выделяет) |
| `effective_io_concurrency` | 1 (16 в PG18) | SSD → 200; влияет на prefetch при bitmap heap scan |

**Статистика:**

- `ANALYZE` берёт выборку `300 × default_statistics_target` строк на таблицу и сохраняет по столбцам MCV, гистограмму, `n_distinct`, долю null, корреляцию в `pg_statistic` (читается через `pg_stats`).
- `default_statistics_target` = 100; поднимайте на уровне столбца для перекошенных столбцов с высокой кардинальностью, а не глобально (больше target = медленнее ANALYZE и планирование).
- **Коррелированные столбцы** — планировщик предполагает независимость (селективности `city` и `zip` перемножаются → огромная недооценка). Лечится extended statistics.

```sql
ALTER TABLE orders ALTER COLUMN merchant_id SET STATISTICS 1000;
ANALYZE orders;

-- Extended statistics (PG10+; тип mcv с PG12+)
CREATE STATISTICS st_addr_city_zip (ndistinct, dependencies, mcv)
  ON city, zip FROM addresses;
ANALYZE addresses;

-- Когда статистика обновлялась в последний раз
SELECT relname, last_analyze, last_autoanalyze, n_mod_since_analyze
FROM pg_stat_user_tables ORDER BY n_mod_since_analyze DESC LIMIT 20;

-- Всегда измеряйте с buffers
EXPLAIN (ANALYZE, BUFFERS, SETTINGS) SELECT ...;
```

> **Подводный камень:** «запрос внезапно стал медленным без изменений в коде» — обычно это смена плана: статистика пересекла порог или включился generic-план. Сравните оценку и фактические строки в `EXPLAIN ANALYZE`; расхождение в 100× указывает на статистику, а не на недостающие индексы.

---

## Репликация

Внутреннее устройство: [`deep-dives/postgresql-replication-and-failover.deep-dive.md`](deep-dives/postgresql-replication-and-failover.deep-dive.md).

**Streaming (physical) replication** — standby проигрывает WAL primary байт в байт; весь кластер, та же major-версия, только чтение.

```bash
# Клонировать standby, создать слот, записать standby.signal + primary_conninfo
pg_basebackup -h primary.db.internal -U replicator \
  -D /var/lib/postgresql/17/main -X stream -R -C -S standby1 -P
```

| Параметр | Где | Назначение |
|---|---|---|
| `max_wal_senders` | Primary | Максимум одновременных walsender'ов (по умолчанию 10) |
| `max_replication_slots` | Primary | По умолчанию 10 |
| `wal_keep_size` (PG13+) | Primary | WAL, удерживаемый без слота |
| `max_slot_wal_keep_size` (PG13+) | Primary | Потолок WAL, удерживаемого слотом; сверх него слот инвалидируется |
| `primary_conninfo`, `primary_slot_name` | Standby | Подключение к upstream (в `postgresql.conf` с PG12) |
| `hot_standby` | Standby | Разрешить читающие запросы (по умолчанию on) |
| `hot_standby_feedback` | Standby | Сообщать primary xmin standby |
| `max_standby_streaming_delay` | Standby | Сколько replay ждёт конфликтующие запросы (30s) |
| `synchronous_standby_names` | Primary | напр. `'ANY 1 (s1, s2)'` — кворум или `'FIRST 1 (s1, s2)'` — приоритет |

- **Replication slots** — гарантируют, что primary сохранит WAL (а для logical slots — и строки каталога), пока потребитель не подтвердит получение. Мёртвый потребитель с действующим слотом заполняет диск primary.
- **Sync и async** — sync даёт нулевую потерю закоммиченных данных, но добавляет round trip на каждый commit и **блокирует все коммиты**, если пропал единственный sync standby; используйте `ANY 1 (s1, s2)` с двумя кандидатами.
- **Каскадная репликация** — standby может питать другие standby (`primary_conninfo` указывает на standby); разгружает primary от walsender'ов, добавляет lag на каждом hop.
- **Конфликты hot standby** — replay должен удалить строки, которые ещё читает запрос на standby → после `max_standby_streaming_delay` запрос отменяется (`canceling statement due to conflict with recovery`). `hot_standby_feedback = on` прекращает отмены, но переносит bloat на primary.

**Logical replication** — публикует декодированные изменения строк по таблицам.

```sql
-- Publisher (wal_level = logical)
CREATE PUBLICATION app_pub FOR TABLE orders, customers;

-- Subscriber (схема уже должна существовать)
CREATE SUBSCRIPTION app_sub
  CONNECTION 'host=old-primary.db.internal dbname=app user=repl'
  PUBLICATION app_pub;

SELECT subname, received_lsn, latest_end_lsn, last_msg_receipt_time
FROM pg_stat_subscription;
```

| | Physical (streaming) | Logical |
|---|---|---|
| Единица | Весь кластер, байты WAL | Выбранные таблицы, изменения строк |
| Версии | Одна major-версия | Между major (путь обновления) |
| Запись в получателя | Нет (standby только для чтения) | Да |
| DDL | Реплицируется | **Не** реплицируется — изменения схемы применяйте на обеих сторонах |
| Sequences | Реплицируются | Не реплицируются — синхронизируйте значения перед cutover |
| Что нужно для UPDATE/DELETE | — | Replica identity (PK или `REPLICA IDENTITY FULL`) |
| Слоты, переживающие failover | n/a | PG17+ `failover = true` + `sync_replication_slots` на standby |
| Типичное применение | HA, read replicas, база для PITR | Обновления, миграции, CDC, частичная репликация |

```sql
-- Lag в байтах и по времени, на primary
SELECT application_name, client_addr, state, sync_state,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn)) AS replay_lag_bytes,
       write_lag, flush_lag, replay_lag
FROM pg_stat_replication;

-- Удержание WAL слотами (wal_status / safe_wal_size PG13+)
SELECT slot_name, slot_type, active, wal_status,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained_wal,
       pg_size_pretty(safe_wal_size) AS safe_wal_size
FROM pg_replication_slots;
```

> **Подводный камень:** неактивный replication slot — самая частая причина «на primary кончился диск»: задайте `max_slot_wal_keep_size`, алертите на `active = false` и удерживаемый WAL, удаляйте слоты выведенных из эксплуатации потребителей (`SELECT pg_drop_replication_slot('name');`).

---

## HA и failover

PostgreSQL поставляется с репликацией, но без автоматического failover — кто является primary, решает отдельный менеджер. Внутреннее устройство: [`deep-dives/postgresql-replication-and-failover.deep-dive.md`](deep-dives/postgresql-replication-and-failover.deep-dive.md).

| | Patroni | repmgr | pg_auto_failover |
|---|---|---|---|
| Консенсус | Внешний DCS: etcd, Consul, ZooKeeper, Kubernetes API | Нет — голосование узлов + опциональный witness | Узел monitor (один инстанс PG — SPOF для решений о failover) |
| Блокировка лидера | Ключ с TTL в DCS; primary сам себя понижает, если не может продлить | Нет блокировки | State machine монитора |
| Защита от split-brain | Сильная (кворум DCS + самопонижение) | Слабая — опирается на witness и fencing-скрипты | Хорошая для 2-3 узлов |
| Управление конфигурацией | Patroni управляет `postgresql.conf` через DCS | Вручную | Через `pg_autoctl` |
| Kubernetes | Zalando operator, Crunchy PGO, Spilo | Редко | Редко |
| Где уместен | Стандарт де-факто | Legacy / простые установки | Небольшие кластеры, простая эксплуатация |

```
            +---------+   leader key (TTL)  +----------------+
            |  etcd   |<------------------->| Patroni + PG   |  primary
            | 3 nodes |<-------+            +----------------+
            +---------+        |                   | WAL stream
                 ^             |            +----------------+
                 |             +----------->| Patroni + PG   |  replica
                 |                          +----------------+
           HAProxy / Service checks REST :8008 /primary  -> routes writes
```

- **Split-brain** — два узла принимают записи после сетевого разделения; расходящиеся timeline, сверка данных вручную.
- **Fencing** — гарантировать, что старый primary *не может* писать: самопонижение при потере блокировки (Patroni), watchdog (`/dev/watchdog`) для перезагрузки зависшего узла, STONITH или отзыв VIP/endpoint.
- **Маршрутизация** — клиенты попадают на primary через DCS-aware прокси (health check HAProxy по REST Patroni), VIP, Kubernetes Service или multi-host libpq с `target_session_attrs=read-write`.
- **`pg_rewind`** — перематывает разошедшийся старый primary на новый timeline, чтобы он вернулся как standby без полного повторного клонирования. Требует `wal_log_hints = on` или data checksums.

```bash
# Старый primary остановлен чисто; rewind относительно нового primary
pg_rewind --target-pgdata=/var/lib/postgresql/17/main \
  --source-server='host=new-primary.db.internal user=postgres dbname=postgres' \
  --restore-target-wal --progress
```

```bash
patronictl -c /etc/patroni.yml list
patronictl -c /etc/patroni.yml switchover --leader pg1 --candidate pg2   # плановый
```

> **Подводный камень:** async-репликация + автоматический failover = возможная потеря последних коммитов by design. Если бизнес требует нулевых потерь, настройте `synchronous_standby_names` с кворумом и примите задержку; `maximum_lag_on_failover` в Patroni лишь ограничивает, какая потеря допускается.

---

## Backup и восстановление

Внутреннее устройство: [`deep-dives/pitr-and-backup-tooling.deep-dive.md`](deep-dives/pitr-and-backup-tooling.deep-dive.md). Теория RPO/RTO: [`12-databases-storage/deep-dives/backup-restore-strategies.deep-dive.md`](../12-databases-storage/deep-dives/backup-restore-strategies.deep-dive.md).

| | Logical (`pg_dump`, `pg_dumpall`) | Physical (`pg_basebackup`, pgBackRest, …) |
|---|---|---|
| Гранулярность | База, схема, таблица | Весь кластер |
| Между версиями | Да — restore в более новую major | Нет — та же major-версия |
| PITR | Нет — snapshot на момент начала дампа | Да, с архивом WAL |
| Скорость на ТБ | Медленный дамп, ещё более медленный restore (перестроение индексов) | Быстро, параллельно, инкрементально |
| Консистентность | Единый snapshot (опционально `--serializable-deferrable`) | Replay WAL до точки консистентности |
| Применение | Миграции, частичные restore, копии для dev | Production DR |

```bash
# Параллельный логический dump/restore (формат directory)
pg_dump -Fd -j 8 -d app -f /backup/app.dir
pg_restore -j 8 -d app_restore /backup/app.dir
pg_dumpall --globals-only > globals.sql    # ролей и tablespaces в pg_dump нет
```

**PITR** = base backup + непрерывный архив WAL + replay до целевой точки.

```ini
# PG12+: recovery.conf нет; создайте recovery.signal в PGDATA и задайте:
restore_command = 'pgbackrest --stanza=main archive-get %f "%p"'
recovery_target_time = '2026-11-30 10:14:00+08'
recovery_target_action = 'promote'      # или 'pause', чтобы сначала проверить
```

| Инструмент | Сильные стороны | Хранилище | Примечания |
|---|---|---|---|
| **pgBackRest** | Параллельность, full/diff/incr, delta restore, шифрование, backup со standby | POSIX, S3, GCS, Azure | Самый полный; используется в Crunchy PGO |
| **Barman** | Центральный backup-сервер, `barman-cloud-*` для object storage | Локально, S3, Azure, GCS | Используется в CloudNativePG (barman-cloud) |
| **WAL-G** | Лёгкий, delta backups, сжатие, один бинарник | S3, GCS, Azure, Swift | Используется в Zalando/Spilo |
| `pg_basebackup` | Встроенный; PG17+ `--incremental` + `pg_combinebackup` | Локально / tar | Нет управления retention и каталогом |

```bash
pgbackrest --stanza=main --type=full backup
pgbackrest --stanza=main info
pgbackrest --stanza=main check            # проверяет archive_command от начала до конца
pgbackrest --stanza=main --delta --type=time \
  --target="2026-11-30 10:14:00+08" --target-action=promote restore
```

**Тестирование восстановления:**

- Запланируйте автоматические restore во временный инстанс (минимум еженедельно), проигрывайте до недавнего timestamp, выполняйте `SELECT count(*)` по ключевым таблицам и `amcheck` по критичным индексам.
- Измеряйте фактическое время restore — это ваш настоящий RTO, а не длительность backup.
- Проверяйте, что в цепочке WAL нет дыр (`pgbackrest check`, `pg_stat_archiver.failed_count`).

> **Подводный камень:** `pg_dump` не включает роли, а кластер, восстановленный из физического backup, наследует исходные `pg_hba.conf` и пароли. DR-план, ни разу не выполненный от начала до конца, — это гипотеза; результат работы — учебное восстановление с замером времени.

---

## Управление соединениями

Общая механика пулов: [`12-databases-storage/deep-dives/connection-pooling-internals.deep-dive.md`](../12-databases-storage/deep-dives/connection-pooling-internals.deep-dive.md).

**Расчёт `max_connections`:**

- По умолчанию 100; требует restart. Каждое соединение резервирует слоты в shared memory (locks, proc array), даже когда простаивает.
- Стартовая эвристика для активных соединений: `cores × 2 + effective spindles` (PostgreSQL wiki, эвристика, а не закон) — дальше throughput выходит на плато, а latency растёт.
- Резервные слоты: `superuser_reserved_connections` (3) и в PG16+ `reserved_connections` для роли мониторинга/админа.
- Проверка бюджета памяти: `max_connections × work_mem × (узлов на запрос)` должно помещаться рядом с `shared_buffers`.

**Режимы пула PgBouncer:**

| Режим | Когда возвращается серверное соединение | Работает | Ломается |
|---|---|---|---|
| `session` | При отключении клиента | Всё | Мультиплексирования мало — помогает только с накладными расходами на подключение |
| `transaction` | На `COMMIT`/`ROLLBACK` | Большинство OLTP-приложений | Сессионный `SET` (используйте `SET LOCAL`), `LISTEN/NOTIFY`, сессионные advisory locks, курсоры `WITH HOLD`, временные таблицы между транзакциями; протокольные prepared statements до PgBouncer 1.21 (`max_prepared_statements`) |
| `statement` | После каждого оператора | Только autocommit-нагрузки | Транзакции из нескольких операторов отклоняются |

```ini
[databases]
app = host=10.0.1.10 port=5432 dbname=app

[pgbouncer]
listen_port = 6432
pool_mode = transaction
max_client_conn = 5000
default_pool_size = 20
reserve_pool_size = 5
max_prepared_statements = 200
auth_type = scram-sha-256
server_idle_timeout = 600
```

```sql
-- Админ-консоль PgBouncer: psql -p 6432 -U pgbouncer pgbouncer
SHOW POOLS;     -- устойчиво cl_waiting > 0 = пул мал или запросы медленные
SHOW STATS;
```

**Серверные таймауты** (задавайте на роль, а не глобально там, где batch-задачам нужно дольше):

```sql
ALTER ROLE app_rw SET statement_timeout = '30s';
ALTER ROLE app_rw SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE app_rw SET lock_timeout = '10s';
-- PG14+: idle_session_timeout — не использовать за пулером (убивает серверные соединения из пула)
```

> **Подводный камень:** сессии `idle in transaction` хуже активных — они держат блокировки и, если что-то записали или пока держат snapshot (Repeatable Read, открытый cursor), удерживают горизонт xmin (bloat, wraparound). При transaction pooling один забытый `BEGIN` ещё и занимает серверное соединение; `idle_in_transaction_session_timeout` обязателен, а не опционален.

---

## Партиционирование

Декларативное партиционирование с PG10+; default-партиции и PK/FK на партиционированных таблицах с PG11+; `DETACH ... CONCURRENTLY` с PG14+.

| Метод | Ключ | Применение |
|---|---|---|
| `RANGE` | Время, числовые диапазоны | Time-series, retention через удаление старых партиций |
| `LIST` | Дискретные значения | Tenant, регион, статус |
| `HASH` | `MODULUS`/`REMAINDER` | Равномерно распределить нагрузку записи; без pruning по диапазонам |

```sql
CREATE TABLE events (
  id         bigserial,
  created_at timestamptz NOT NULL,
  payload    jsonb,
  PRIMARY KEY (id, created_at)           -- PK обязан включать ключ партиционирования
) PARTITION BY RANGE (created_at);

CREATE TABLE events_2026_11 PARTITION OF events
  FOR VALUES FROM ('2026-11-01') TO ('2026-12-01');
CREATE TABLE events_2026_12 PARTITION OF events
  FOR VALUES FROM ('2026-12-01') TO ('2027-01-01');

-- Retention без DELETE (нет bloat, нет долгого vacuum)
ALTER TABLE events DETACH PARTITION events_2026_11 CONCURRENTLY;   -- PG14+
DROP TABLE events_2026_11;
```

- **Partition pruning** — на этапе планирования и выполнения (PG11+); требует, чтобы запрос фильтровал по ключу партиционирования с сопоставимыми типами.
- **Плюсы** — дешёвый retention (`DROP` вместо `DELETE`), меньшие индексы и vacuum на партицию, обслуживание по партициям.
- **Минусы** — накладные расходы планирования растут с числом партиций (держитесь сотен, не десятков тысяч), unique constraints обязаны включать ключ, обновления между партициями перемещают строки.
- **Автоматизация** — `pg_partman` создаёт будущие партиции и удаляет старые; никогда не полагайтесь на то, что человек создаст партицию на следующий месяц.

> **Подводный камень:** вставки в диапазон без партиции падают (`no partition of relation found for row`), если нет `DEFAULT`-партиции — но default-партиция заставляет `ATTACH` сканировать её на конфликтующие строки и блокирует `DETACH ... CONCURRENTLY`. Создавайте партиции заранее и алертите, когда до самой дальней будущей партиции остаётся меньше N периодов.

---

## Тюнинг конфигурации

Полный метод и разобранные примеры: [`deep-dives/postgresql-performance-tuning.deep-dive.md`](deep-dives/postgresql-performance-tuning.deep-dive.md). Значения ниже предполагают выделенный хост с RAM = R.

| Параметр | По умолчанию | Стартовое значение | Context | Оговорка |
|---|---|---|---|---|
| `shared_buffers` | 128MB | 0.25 × R (на очень крупных хостах обычно потолок ~8-16 ГБ) | restart | Больше — не всегда быстрее: двойная буферизация с кэшем ОС |
| `effective_cache_size` | 4GB | 0.5-0.75 × R | reload | Только подсказка планировщику, ничего не выделяет |
| `work_mem` | 4MB | `(R − shared_buffers) / (max_connections × 2-3)`, затем повышать на роль/запрос | user | **На каждый узел sort/hash, на backend, на parallel worker**; хэши получают × `hash_mem_multiplier` (2.0 с PG15+) |
| `maintenance_work_mem` | 64MB | 1-2 ГБ | user | Используется на каждый VACUUM/CREATE INDEX; × `autovacuum_max_workers`, если не задан `autovacuum_work_mem` |
| `random_page_cost` | 4.0 | 1.1 на SSD/NVMe/EBS | user | Слишком высокий → планировщик избегает index scan |
| `effective_io_concurrency` | 1 (16 PG18) | 200 на SSD | user | Prefetch при bitmap heap scan |
| `wal_buffers` | -1 (= 1/32 от shared_buffers, максимум 16MB) | Оставить -1 или 64MB при очень интенсивной записи | restart | Редко является узким местом |
| `max_wal_size` | 1GB | 4-64 ГБ, так чтобы checkpoints запускались по времени | reload | Дольше crash recovery |
| `checkpoint_timeout` | 5min | 15min | reload | Дольше восстановление |
| `autovacuum_vacuum_cost_limit` | -1 (200) | 1000-2000 на SSD | reload | Делится между workers |
| `autovacuum_max_workers` | 3 | 5-10 на кластерах с множеством таблиц | restart (до PG18) | Без повышения cost_limit каждый worker просто станет медленнее |
| `max_parallel_workers_per_gather` | 2 | 2-4 для OLTP, выше для аналитики | user | У каждого worker свой `work_mem` |
| `huge_pages` | try | `on` с настроенными hugepages в ОС при большом `shared_buffers` | restart | Снижает накладные расходы page table |

**Применение изменений:**

```sql
ALTER SYSTEM SET work_mem = '32MB';           -- пишет в postgresql.auto.conf (перекрывает postgresql.conf)
SELECT pg_reload_conf();                      -- вступают в силу параметры context sighup/user

SELECT name, setting, unit, context, source, pending_restart
FROM pg_settings WHERE name IN ('shared_buffers', 'work_mem', 'max_connections');

SELECT name FROM pg_settings WHERE pending_restart;      -- изменено, но нужен restart
SELECT sourcefile, sourceline, name, error FROM pg_file_settings WHERE error IS NOT NULL;

ALTER SYSTEM RESET work_mem;                  -- убрать переопределение из auto.conf
```

| `pg_settings.context` | Когда вступает в силу |
|---|---|
| `internal` | Никогда (задаётся при сборке/initdb) |
| `postmaster` | Перезапуск сервера |
| `sighup` | Reload (`pg_reload_conf()`, `pg_ctl reload`, `SIGHUP`) |
| `superuser` / `user` | Reload, либо `SET` на сессию / `ALTER ROLE ... SET` / `ALTER DATABASE ... SET` |
| `backend` / `superuser-backend` | Новые соединения после reload |

> **Подводный камень:** глобальный `work_mem = 1GB` «потому что один отчёт тормозил» — классический триггер OOM: 200 соединений × несколько hash-узлов в каждом могут запросить сотни ГБ. Повышайте его на уровне роли или через `SET LOCAL` внутри отчётной транзакции.

---

## Мониторинг

Runbook'и для инцидентов (первые пять запросов, сценарии по симптомам): [`deep-dives/postgresql-troubleshooting-playbook.deep-dive.md`](deep-dives/postgresql-troubleshooting-playbook.deep-dive.md).

| View | Показывает | Замечания по версиям |
|---|---|---|
| `pg_stat_activity` | Сессии, состояние, ожидания, начало транзакции/запроса | `backend_type` PG10+ |
| `pg_locks` | Удерживаемые/ожидаемые блокировки | `waitstart` PG14+ |
| `pg_stat_user_tables` / `_indexes` | Сканы, tuples, мёртвые tuples, последний (auto)vacuum/analyze | `last_seq_scan`, `last_idx_scan` PG16+ |
| `pg_stat_database` | Коммиты, откаты, blks hit/read, временные файлы, deadlocks | Статистика сессий PG14+ |
| `pg_stat_statements` | Время, вызовы, строки, I/O по нормализованным запросам | Расширение; `total_exec_time` PG13+ (раньше `total_time`) |
| `pg_stat_replication` / `pg_replication_slots` | Lag, удержание WAL слотами | `wal_status` PG13+ |
| `pg_stat_io` | I/O по типу backend, объекту, контексту | PG16+ |
| `pg_stat_wal` | WAL-записи, FPI, байты | PG14+ |
| `pg_stat_checkpointer` | Число и тайминги checkpoint | PG17+ (раньше в `pg_stat_bgwriter`) |
| `pg_stat_progress_*` | VACUUM, ANALYZE, CREATE INDEX, CLUSTER, COPY, basebackup | Разные, PG12-14 |
| `pg_stat_archiver` | Успехи/сбои архивирования WAL | — |
| `pg_stat_database_conflicts` | Отмены запросов на standby по причинам | Имеет смысл на standby |

```sql
-- Долгие и idle-in-transaction сессии
SELECT pid, usename, application_name, state,
       now() - xact_start  AS xact_age,
       now() - query_start AS query_age,
       wait_event_type, wait_event, left(query, 100) AS query
FROM pg_stat_activity
WHERE backend_type = 'client backend'
  AND state <> 'idle'
  AND xact_start < now() - interval '5 minutes'
ORDER BY xact_start;

-- Дерево блокировок (pg_blocking_pids, PG9.6+): корни — блокирующие, которые сами не заблокированы
WITH RECURSIVE blk AS (
  SELECT pid, unnest(pg_blocking_pids(pid)) AS blocker
  FROM pg_stat_activity
  WHERE cardinality(pg_blocking_pids(pid)) > 0
),
tree AS (
  SELECT DISTINCT b.blocker AS pid, 0 AS depth, ARRAY[b.blocker] AS path
  FROM blk b
  WHERE b.blocker NOT IN (SELECT pid FROM blk)
  UNION ALL
  SELECT blk.pid, t.depth + 1, t.path || blk.pid
  FROM blk JOIN tree t ON blk.blocker = t.pid
  WHERE NOT blk.pid = ANY (t.path)
)
SELECT repeat('  ', t.depth) || t.pid AS pid_tree,
       a.usename, a.state, a.wait_event_type, a.wait_event,
       now() - a.xact_start AS xact_age, left(a.query, 60) AS query
FROM tree t JOIN pg_stat_activity a ON a.pid = t.pid
ORDER BY t.path;

-- Cache hit ratio по базам (цель для OLTP > 99%)
SELECT datname,
       round(100.0 * blks_hit / nullif(blks_hit + blks_read, 0), 2) AS hit_pct,
       temp_files, pg_size_pretty(temp_bytes) AS temp_bytes, deadlocks
FROM pg_stat_database WHERE datname IS NOT NULL;

-- Оценка bloat по мёртвым tuples (точно: CREATE EXTENSION pgstattuple; SELECT * FROM pgstattuple_approx('orders');)
SELECT relname, n_live_tup, n_dead_tup,
       round(100.0 * n_dead_tup / nullif(n_live_tup + n_dead_tup, 0), 1) AS dead_pct,
       pg_size_pretty(pg_total_relation_size(relid)) AS total_size,
       last_autovacuum
FROM pg_stat_user_tables ORDER BY n_dead_tup DESC LIMIT 20;

-- Топ запросов по суммарному времени
SELECT queryid, calls,
       round(total_exec_time::numeric, 0) AS total_ms,
       round(mean_exec_time::numeric, 2)  AS mean_ms,
       rows, shared_blks_read, left(query, 80) AS query
FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 20;

-- Сторона реплики: задержка replay (вводит в заблуждение при простаивающем primary — нечего проигрывать)
SELECT pg_is_in_recovery(), now() - pg_last_xact_replay_timestamp() AS replay_delay;
```

`pg_cancel_backend(pid)` отменяет текущий запрос; `pg_terminate_backend(pid)` убивает сессию (с откатом её транзакции).

**Базовый набор алертов:**

| Алерт | Условие (стартовый порог) | Зачем |
|---|---|---|
| Насыщение соединений | `numbackends / max_connections > 0.8` | Дальше — «too many clients» |
| Долгая транзакция | Любой `xact_age > 15min` (не batch-роли) | Bloat, скопление блокировок |
| Idle in transaction | Любая > 5min | То же плюс занятые слоты пула |
| Lag репликации | Байты > N ГБ или `replay_lag > 60s` | Потеря данных при failover, устаревшие чтения |
| Неактивный слот / удерживаемый WAL | `active = false` или удерживается > 20% диска | Заполнение диска |
| Сбои архивирования | Растёт `failed_count` | PITR сломан, растёт `pg_wal` |
| Возраст XID | `age(datfrozenxid) > 1B` warn, `> 1.5B` page | Остановка из-за wraparound |
| Свободное место | `< 20%` на томах данных и WAL | PANIC при заполненном томе WAL |
| Deadlocks / откаты | Изменение темпа относительно baseline | Баги приложения, порядок блокировок |
| Доля requested checkpoints | `requested / (requested + timed) > 0.2` | `max_wal_size` слишком мал |

> **Подводный камень:** счётчики `pg_stat_*` накапливаются с последнего сброса и свои на каждом узле — скорости получаются из дельт между scrape'ами (postgres_exporter + Prometheus), а индекс, не используемый на primary, может быть горячим на реплике.

---

## Безопасность

Более общие вопросы IAM и работы с секретами: `11-security`, `18-identity-access`.

**Роли и привилегии:**

- Пользователи и группы — это роли; `LOGIN` делает роль пользователем. Выдавайте права через групповые роли, никогда не лично.
- Встроенные роли: `pg_read_all_data`, `pg_write_all_data` (PG14+), `pg_monitor`, `pg_signal_backend`, `pg_checkpoint` (PG15+), `pg_maintain` (PG17+).
- PG15+ отзывает `CREATE` на схеме `public` у `PUBLIC`; на старых версиях сделайте это сами.
- `ALTER DEFAULT PRIVILEGES` распространяется на таблицы, созданные позже — иначе новые таблицы невидимы для read-only ролей.

```sql
CREATE ROLE app_ro NOLOGIN;
GRANT CONNECT ON DATABASE app TO app_ro;
GRANT USAGE ON SCHEMA app TO app_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA app TO app_ro;
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA app GRANT SELECT ON TABLES TO app_ro;

CREATE ROLE reporting LOGIN IN ROLE app_ro;   -- пароль задавать через \password, а не в истории SQL
REVOKE CREATE ON SCHEMA public FROM PUBLIC;   -- кластеры до PG15
```

**`pg_hba.conf`** — проверяется **сверху вниз, побеждает первое совпадение**; нет совпадения = отказ. Для применения нужен reload.

```
# TYPE    DATABASE     USER        ADDRESS         METHOD
local     all          postgres                    peer
hostssl   replication  replicator  10.0.1.0/24     scram-sha-256
hostssl   app          app_rw      10.0.0.0/16     scram-sha-256
hostssl   all          all         10.0.0.0/8      cert
host      all          all         0.0.0.0/0       reject
```

| Метод | Применение | Примечание |
|---|---|---|
| `scram-sha-256` | Стандарт для парольной аутентификации | `password_encryption` по умолчанию с PG14 |
| `md5` | Legacy | Принимает и пароли, сохранённые в SCRAM; MD5-пароли deprecated в PG18 |
| `peer` | Локальный сокет, пользователь ОС = пользователь БД | Админский доступ на хосте |
| `cert` | CN клиентского TLS-сертификата = роль | Надёжно, без паролей |
| `ldap` / `radius` / `gss` | Центральный каталог / Kerberos | `gss` для Kerberos в AD |
| `trust` | Без аутентификации | Никогда вне одноразового локального dev |
| `reject` | Явный запрет | Ставьте catch-all в самом низу |

**TLS:** `ssl = on`, `ssl_cert_file`, `ssl_key_file`, `ssl_min_protocol_version = 'TLSv1.2'`; используйте строки `hostssl`, чтобы нешифрованные соединения отклонялись; клиенты ставят `sslmode=verify-full` (всё более слабое допускает MITM).

**Row-level security:**

```sql
ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoices FORCE ROW LEVEL SECURITY;      -- применять и к владельцу таблицы
CREATE POLICY tenant_isolation ON invoices
  USING (tenant_id = current_setting('app.tenant_id')::bigint);

-- на транзакцию (безопасно при transaction pooling)
BEGIN;
SET LOCAL app.tenant_id = '42';
SELECT * FROM invoices;
COMMIT;
```

- Superuser'ы и роли с `BYPASSRLS` обходят политики; владельцы тоже обходят, если не задан `FORCE`.

**Функции `SECURITY DEFINER`** выполняются с привилегиями владельца — атакующий, управляющий `search_path`, может заставить их вызвать вредоносную функцию.

```sql
CREATE FUNCTION app.rotate_token(p_user bigint) RETURNS void
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$ UPDATE app.users SET token = gen_random_uuid() WHERE id = p_user $$;
REVOKE EXECUTE ON FUNCTION app.rotate_token(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.rotate_token(bigint) TO app_rw;
```

**Аудит:** `pgaudit` (`shared_preload_libraries`, `pgaudit.log = 'ddl, role, write'`) для session/object audit-логов; `log_connections`, `log_disconnections`, `log_line_prefix = '%m [%p] %q%u@%d %h '`.

> **Подводный камень:** `log_statement = 'all'` или `pgaudit.log = 'all'` пишут bind-параметры — пароли и персональные данные оказываются в логах. Ограничивайте классы аудита и проверяйте вывод `log_min_duration_statement` на секреты перед отправкой логов с хоста.

---

## Расширения

| Расширение | Назначение | Нужен preload | Эксплуатационная заметка |
|---|---|---|---|
| `pg_stat_statements` | Статистика по нормализованным запросам | Да | Ставьте везде; `pg_stat_statements.max` (5000) вытесняет записи при большой вариативности запросов |
| `pgcrypto` | Хэширование, симметричное/PGP-шифрование | Нет | `gen_random_uuid()` в ядре с PG13 |
| `PostGIS` | Геопространственные типы, GiST-индексы | Нет | Для major upgrade нужны совместимые версии PostGIS на обеих сторонах |
| `TimescaleDB` | Hypertables, сжатие, continuous aggregates | Да | Версия привязана к major PG; расширение обновляйте раньше PG |
| `pg_partman` | Автоматизация создания и retention партиций | Опционально (`pg_partman_bgw`) | Либо запускайте `run_maintenance_proc()` из `pg_cron` |
| `postgres_fdw` | Запросы к таблицам удалённого PostgreSQL | Нет | Pushdown бывает разным; учётные данные в user mappings |
| `pgvector` | Тип vector, ANN-индексы HNSW/IVFFlat | Нет | Построение HNSW прожорливо по памяти — поднимайте `maintenance_work_mem` |
| `pg_repack` | Онлайн-перестроение таблиц/индексов без долгих блокировок | Нет | Нужен PK/unique key и ~2× места под таблицу |
| `pgaudit` | Audit-логирование | Да | См. [Безопасность](#безопасность) |
| `pg_cron` | Cron внутри базы | Да | Работает в одной базе (`cron.database_name`) |
| `amcheck` | Проверки corruption B-tree/heap | Нет | CLI `pg_amcheck` PG14+ |

```sql
-- postgresql.conf: shared_preload_libraries = 'pg_stat_statements,pgaudit'  (restart)
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
SELECT extname, extversion FROM pg_extension;
SELECT name, default_version, installed_version FROM pg_available_extensions WHERE installed_version IS NOT NULL;
ALTER EXTENSION pg_stat_statements UPDATE;
```

> **Подводный камень:** расширения — самая частая причина провала `pg_upgrade --check`: каждое должно существовать в версии, совместимой с новой major. Проинвентаризируйте `pg_extension` по всем базам до планирования обновления, особенно на managed-сервисах с фиксированным allow-list.

---

## Обновления

| | Minor (17.2 → 17.4) | Major (16 → 17) |
|---|---|---|
| Формат на диске | Не меняется | Меняется |
| Метод | Установить бинарники, restart (сначала реплики, потом switchover) | `pg_upgrade`, dump/restore или logical replication |
| Downtime | Один restart / один switchover | От минут (`--link`) до часов (dump/restore) или почти ноль (logical) |
| Риск | Низкий; читайте release notes на предмет пост-шагов (например, REINDEX затронутых индексов) | Расширения, изменения планировщика, удалённые возможности |
| Периодичность | Каждый квартальный релиз | Каждая major поддерживается ~5 лет |

**Режимы `pg_upgrade`:**

| Режим | Скорость | Старый кластер после запуска нового |
|---|---|---|
| copy (по умолчанию) | Медленно — копирует каждый файл | Цел; rollback = запустить старый |
| `--link` | Секунды — hard links | **Непригоден** после старта нового кластера (общие файлы изменены) |
| `--clone` | Быстро на файловых системах с reflink (XFS, Btrfs, APFS) | Цел |
| `--swap` (PG18+) | Самый быстрый — перемещает каталоги | Непригоден |

```bash
# Всегда сначала --check; оба кластера остановлены
/usr/lib/postgresql/17/bin/pg_upgrade \
  --old-bindir=/usr/lib/postgresql/16/bin --new-bindir=/usr/lib/postgresql/17/bin \
  --old-datadir=/var/lib/postgresql/16/main --new-datadir=/var/lib/postgresql/17/main \
  --link --check

# После настоящего запуска и первого старта
vacuumdb --all --analyze-in-stages
```

- **Статистика** — до PG18 `pg_upgrade` не переносит статистику планировщика: новый кластер планирует вслепую, пока не закончится ANALYZE. PG18 переносит большую часть статистики; extended statistics всё равно требуют ANALYZE (`vacuumdb --analyze-in-stages --missing-stats-only`).
- **Standby** — после `--link` standby пересобирают или обновляют документированной процедурой `rsync --hard-links`, а не просто переподключают.
- **Путь через logical replication** — кластер новой major подписывается на старый; переключение, когда lag равен нулю:

```
old primary (16) --publication--> new cluster (17)
1. copy schema: pg_dump --schema-only | psql      4. stop writes / drain pool
2. CREATE SUBSCRIPTION (initial copy + stream)   5. sync sequences (setval)
3. wait for lag ~0, validate counts              6. repoint app, keep old for rollback
```

- **Обновление ОС/glibc** — это скрытое major-изменение: смена collation (glibc 2.28) молча портит текстовые индексы. Используйте ICU или делайте reindex текстовых индексов, проверяйте через `amcheck`.

> **Подводный камень:** `--link` без запасного пути — дверь в одну сторону. Перед запуском сделайте backup или оставьте нетронутый standby на старой версии и отрепетируйте всю последовательность — включая обновление расширений и время ANALYZE — на клоне production-размера.

---

## Managed PostgreSQL и PostgreSQL в Kubernetes

Внутреннее устройство RDS/Aurora: [`03-cloud-aws/deep-dives/rds-aurora-internals.deep-dive.md`](../03-cloud-aws/deep-dives/rds-aurora-internals.deep-dive.md). Основы storage/StatefulSet в Kubernetes: `06-kubernetes`.

**Managed-сервисы — что меняется для DBA:**

| Область | Self-managed | RDS for PostgreSQL | Aurora PostgreSQL |
|---|---|---|---|
| Superuser | Да | Нет — `rds_superuser` | Нет — `rds_superuser` |
| Конфигурация | `postgresql.conf` | Parameter groups (статические параметры требуют reboot) | Parameter groups кластера и инстанса |
| Хранилище | Ваши диски | EBS; storage autoscaling опционально | Общее распределённое хранилище, 6 копий в 3 AZ |
| HA | Patroni и т.п. | Multi-AZ standby (не читаемый) или Multi-AZ DB cluster (читаемые standby) | Readers на общем хранилище; failover повышает reader |
| Lag реплики | Replay WAL | Replay WAL (возможны секунды) | Обычно низкий (инвалидация кэша, без копирования данных) |
| Backups/PITR | Ваши инструменты | Автоматические snapshots + WAL, PITR в новый инстанс | Непрерывно в S3, PITR в новый кластер |
| Major upgrade | `pg_upgrade` | In-place (использует `pg_upgrade`) или blue/green deployment | То же |
| Расширения | Любые | Фиксированный allow-list для версии | Фиксированный allow-list для версии |

- Всё ещё ваша проблема в managed: тюнинг autovacuum, bloat, XID wraparound, слоты, индексы, планы запросов, число соединений (managed-пулер — RDS Proxy).
- `pg_hba.conf` не редактируется — сетевой доступ управляется security groups и `rds.force_ssl`.

**Kubernetes-операторы:**

| | CloudNativePG | Zalando postgres-operator | Crunchy PGO |
|---|---|---|---|
| HA-движок | Свой instance manager, Kubernetes API как источник истины | Patroni (образ Spilo) | Patroni |
| Backups | Barman Cloud в object storage (plugin-модель в новых релизах) | WAL-G / WAL-E | pgBackRest |
| Пулинг | CRD `Pooler` (PgBouncer) | Встроенная опция PgBouncer | PgBouncer как sidecar/deployment |
| Pod'ы | Pod'ы и PVC управляются напрямую (без StatefulSet) | StatefulSet | StatefulSet |
| Где уместен | Kubernetes-native, проект CNCF | Зрелый, большие парки | Enterprise-возможности, глубина pgBackRest |

- **Хранилище** — используйте локальный NVMe или блочное хранилище с высоким IOPS и `volumeBindingMode: WaitForFirstConsumer`; latency сетевого хранилища становится latency коммита.
- **Планирование** — pod anti-affinity по узлам/зонам, PodDisruptionBudget, чтобы drain не выселял primary и реплику одновременно.
- **Память** — ставьте requests = limits для QoS Guaranteed; OOM kill backend'а со стороны cgroup перезапускает инстанс так же, как OOM на хосте.
- **Обновления** — minor операторы делают через rolling restart + switchover; с major по-разному (CloudNativePG в недавних версиях поддерживает offline in-place major upgrade; иначе import/logical replication).

> **Подводный камень:** в Kubernetes доменов отказа становится больше — привязка PVC к зоне, drain узлов и баги оператора. Проверьте drain узла, потерю зоны и восстановление из backup на той версии оператора, которую используете, прежде чем доверять ей production-данные.

---

## Типичные production-сбои

Runbook'и по симптомам: [`deep-dives/postgresql-troubleshooting-playbook.deep-dive.md`](deep-dives/postgresql-troubleshooting-playbook.deep-dive.md). Изменения схемы без опасных блокировок: [`deep-dives/lock-contention-and-zero-downtime-migrations.deep-dive.md`](deep-dives/lock-contention-and-zero-downtime-migrations.deep-dive.md).

| Симптом | Вероятная причина | Первая проверка | Исправление |
|---|---|---|---|
| `FATAL: sorry, too many clients already` | Нет пулера, утечка соединений, медленные запросы держат соединения | `pg_stat_activity` с группировкой по `state`, `application_name` | PgBouncer, таймауты, починить утечку — а не увеличивать `max_connections` |
| Все запросы к таблице зависают после деплоя | DDL, ждущий `ACCESS EXCLUSIVE`, ставит за собой в очередь все последующие запросы | Запрос дерева блокировок | `lock_timeout` в миграциях, retry-цикл |
| Диск primary заполнен | Неактивный слот, падающий archiver, огромные временные файлы | `pg_replication_slots`, `pg_stat_archiver`, `temp_bytes` | Удалить слот / починить архивирование / ограничить `temp_file_limit` |
| Таблица и индексы всё растут | Долгая транзакция или слот удерживают xmin; autovacuum слишком медленный | Запрос горизонта xmin, `n_dead_tup` | Убить держателя, настройки autovacuum на таблицу, `pg_repack` |
| `database is not accepting commands that assign new transaction IDs` | Защита от XID wraparound | `age(datfrozenxid)` | Убрать держателей xmin, обычный `VACUUM (VERBOSE)` (не `FULL`/`FREEZE`) самых старых таблиц |
| Внезапная деградация плана | Устаревшая статистика, generic-план, перекос параметров | `EXPLAIN (ANALYZE, BUFFERS)`: оценка против факта | ANALYZE, extended stats, `plan_cache_mode` |
| Весь кластер случайно перезапускается | OOM killer убивает backend | `dmesg`, в логе сервера `terminated by signal 9` | Бюджет `work_mem`, настройки overcommit, лимиты памяти |
| Запросы на реплике отменяются | Конфликты hot standby | `pg_stat_database_conflicts` | Выделенная реплика для отчётов с feedback или большей задержкой |
| Lag реплики растёт только под нагрузкой | Однопоточный replay, standby упирается в I/O, долгие запросы на standby | Lag в `pg_stat_replication`, I/O standby | Более быстрое хранилище standby, меньше FPI (реже checkpoints) |
| Записи замедлились после миграции индекса | Оставшийся `INVALID`-индекс после неудачного CIC | `pg_index WHERE NOT indisvalid` | `DROP INDEX CONCURRENTLY`, перестроить |
| Медленно после major upgrade | Ещё нет статистики | `last_analyze` равен null | `vacuumdb --all --analyze-in-stages` |
| Два primary после сетевого сбоя | Failover без fencing | Timeline на обоих узлах | Fencing, выбрать победителя, `pg_rewind` проигравшего |

**Чек-лист безопасного DDL** (подробности в deep-dive про lock contention):

- Задавайте `lock_timeout` (например, `3s`) и делайте retry, чтобы заблокированный DDL никогда не выстраивал трафик в очередь за собой.
- `ADD COLUMN` с константным default — только метаданные начиная с PG11; volatile default (`now()` на каждую строку, `random()`) переписывает таблицу.
- Добавляйте constraints как `NOT VALID`, затем `VALIDATE CONSTRAINT` (более слабая блокировка, сканирует без блокировки записи).
- Смена типа столбца обычно переписывает таблицу — используйте добавление нового столбца + backfill порциями + подмену.
- Индексы всегда `CONCURRENTLY`; после этого проверяйте `indisvalid`.

```sql
SET lock_timeout = '3s';
ALTER TABLE orders ADD CONSTRAINT orders_customer_fk
  FOREIGN KEY (customer_id) REFERENCES customers (id) NOT VALID;
ALTER TABLE orders VALIDATE CONSTRAINT orders_customer_fk;
```

> **Подводный камень:** большинство простоев PostgreSQL вызваны собственной рутинной операцией — миграцией без `lock_timeout`, забытым слотом, глобальным повышением `work_mem`, непротестированным failover. Защитные ограничения (таймауты, лимиты слотов, алерты на возраст xmin) предотвращают больше инцидентов, чем любой тюнинг.
