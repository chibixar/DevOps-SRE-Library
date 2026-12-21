# Deep Dive: тюнинг производительности PostgreSQL

Расчёт памяти с обоснованием каждого числа, параметры стоимости планировщика, параллельные запросы и JIT, а также методика на основе `pg_stat_statements`.

Этот файл — про **конфигурацию и анализ нагрузки**. Чтение отдельных планов разобрано в `../../12-databases-storage/deep-dives/query-optimization-and-explain-plans.deep-dive.md`.

> **Ключевая мысль:** почти ни одна production-проблема PostgreSQL не решается увеличением числа в `postgresql.conf`. Настоящая ценность тюнинга — найти *тот самый* параметр, который катастрофически неверен (обычно `work_mem`, `max_wal_size` или `random_page_cost`), исправить его и перейти к работе над запросами и схемой.

---

## Архитектура памяти

```
+---------------------------------------------------------------+
|  HOST RAM (e.g. 64 GB)                                        |
|                                                               |
|  +---------------------------------------------------------+  |
|  | OS page cache  (~40 GB)  <- effective_cache_size tells   |  |
|  |                             the planner this exists      |  |
|  +---------------------------------------------------------+  |
|                                                               |
|  +----------------------------+  SHARED (allocated at start) |
|  | shared_buffers     16 GB   |                              |
|  | wal_buffers        64 MB   |                              |
|  | CLOG/SLRU caches   ~ 10 MB |                              |
|  +----------------------------+                              |
|                                                               |
|  +----------------------------+  PER-BACKEND (allocated on   |
|  | work_mem          x N ops  |  demand, per operation!)     |
|  | maintenance_work_mem x M   |                              |
|  | temp_buffers       8 MB    |                              |
|  | catalog/plan caches ~5 MB  |                              |
|  +----------------------------+                              |
+---------------------------------------------------------------+
```

| Параметр | Область действия | Когда выделяется | По умолчанию |
|---|---|---|---|
| `shared_buffers` | Весь кластер | При старте, фиксированно | 128 MB |
| `work_mem` | **На каждый узел sort/hash/CTE, на каждый backend** | По требованию | 4 MB |
| `maintenance_work_mem` | На каждую операцию обслуживания | По требованию | 64 MB |
| `autovacuum_work_mem` | На каждый autovacuum worker | По требованию | `-1` (= `maintenance_work_mem`) |
| `temp_buffers` | На backend, для временных таблиц | По требованию, не освобождается до отключения | 8 MB |
| `effective_cache_size` | **Только подсказка планировщику — ничего не выделяет** | Никогда | 4 GB |
| `wal_buffers` | Весь кластер | При старте | `-1` (1/32 от `shared_buffers`, максимум 16 MB) |

---

## `shared_buffers`

Собственный буферный кэш PostgreSQL, управляемый алгоритмом вытеснения clock-sweep со счётчиками использования.

**Стандартная отправная точка: 25% RAM.** Обоснование — и почему «чем больше, тем лучше» неверно:

| Фактор | Эффект увеличения `shared_buffers` |
|---|---|
| **Двойная буферизация** | Страницы живут *и* в `shared_buffers`, и в page cache ОС. Память, отданная одному, отнимается у другого, и при больших значениях одна и та же страница кэшируется дважды |
| **Стоимость checkpoint** | Checkpoint обязан записать каждый грязный буфер. Буферный пул 48 GB при 40% грязных — это 19 GB записи на каждый checkpoint |
| **Стоимость clock-sweep** | Поиск буфера-жертвы требует обхода; очень большой пул с плохой локальностью увеличивает длину обхода |
| **Конкуренция за lock `BufferMapping`** | Партиционированная хеш-таблица, отображающая relation/block → buffer, имеет фиксированные `NUM_BUFFER_PARTITIONS = 128` партиций; очень высокая конкурентность на огромном пуле может вызывать contention |
| **Fork/запуск backend** | Большая shared memory делает запуск процесса чуть дороже; важно без пулера |

| Нагрузка | Рекомендуемый `shared_buffers` |
|---|---|
| Обычный OLTP, 64 GB RAM | **16 GB** (25%) |
| Рабочий набор меньше RAM, много записи | 25%, но сначала настройте checkpoint'ы |
| Рабочий набор намного больше RAM (аналитика по таблицам в TB) | 15–20% — кэш ОС с readahead лучше обслуживает последовательные сканы |
| Выделенный хост, в основном чтение, рабочий набор помещается в 40% RAM | До **40%** может помочь; измеряйте, а не предполагайте |
| Что угодно > 50% RAM | **Практически никогда не бывает правильным** |
| Контейнеры / Kubernetes | 25% от **лимита памяти cgroup**, а не RAM хоста |

```sql
CREATE EXTENSION IF NOT EXISTS pg_buffercache;

-- Что реально лежит в буферном пуле, по relation
SELECT c.relname,
       count(*) AS buffers,
       pg_size_pretty(count(*) * 8192::bigint) AS cached,
       pg_size_pretty(pg_relation_size(c.oid)) AS total,
       round(100.0 * count(*) * 8192 / NULLIF(pg_relation_size(c.oid),0), 1) AS pct_cached
FROM pg_buffercache b
JOIN pg_class c ON b.relfilenode = pg_relation_filenode(c.oid)
WHERE b.reldatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
GROUP BY c.oid, c.relname ORDER BY buffers DESC LIMIT 15;

-- Cache hit ratio (главная цифра; цель для OLTP — > 99%)
SELECT datname,
       round(100.0*blks_hit/NULLIF(blks_hit+blks_read,0), 2) AS cache_hit_pct,
       blks_hit, blks_read
FROM pg_stat_database WHERE datname = current_database();
```

**HugePages** — при большом `shared_buffers` страницы по 4 KB означают огромную таблицу страниц. 16 GB `shared_buffers` на 300 backend'ов могут потреблять несколько GB только на таблицы страниц.

```bash
# 1. Спросите у PostgreSQL, сколько huge pages ему нужно (PG15+ печатает и выходит).
postgres -D /var/lib/postgresql/17/main -C shared_memory_size_in_huge_pages
# 8248

# 2. Зарезервируйте их (страницы по 2 MB), закрепите в /etc/sysctl.d/.
sysctl -w vm.nr_hugepages=8300

# 3. Отключите transparent huge pages -- THP вызывает всплески задержек при compaction.
echo never > /sys/kernel/mm/transparent_hugepage/enabled
echo never > /sys/kernel/mm/transparent_hugepage/defrag
```

```ini
huge_pages = try     # 'on' не стартует без них; 'try' молча откатывается
```

| Настройка | Поведение |
|---|---|
| `huge_pages = off` | Никогда не использовать |
| `huge_pages = try` (по умолчанию) | Использовать при наличии, иначе молча откатиться на страницы 4 KB |
| `huge_pages = on` | **Отказаться стартовать**, если недоступны — правильно для настроенного production-хоста, потому что `try` скрывает ошибку конфигурации |

**Подводный камень:** `huge_pages = try` плюс хост, потерявший резервирование hugepage (перезагрузка без закреплённого sysctl), успешно запускают PostgreSQL без hugepages с регрессией пропускной способности 10–20%, которую никто не замечает. Используйте `on` и пусть старт падает громко.

---

## `work_mem`: опасность умножения

`work_mem` — это **не** лимит на соединение. Это бюджет на **каждый узел sort, hash join, hash aggregate, bitmap heap scan, материализации CTE и оконной функции** в плане — независимо и отдельно для каждого parallel worker.

```
Worst-case memory for ONE query:
  work_mem  x  (number of memory-consuming plan nodes)
            x  (1 + max_parallel_workers_per_gather)

Worst case for the SERVER:
  that figure  x  concurrent connections executing such queries
```

### Разобранный расчёт OOM

Отчётный запрос с 4 hash join, 2 сортировками и 1 hash aggregate = **7 узлов, потребляющих память**. Параллелизм включён, `max_parallel_workers_per_gather = 4`.

| Настройка | Худший случай на запрос | При 40 одновременных отчётах | RAM хоста 64 GB |
|---|---|---|---|
| `work_mem = 4MB` (по умолчанию) | 7 × 4 MB × 5 = **140 MB** | 5.6 GB | Нормально |
| `work_mem = 64MB` | 7 × 64 MB × 5 = **2.24 GB** | **89.6 GB** | **OOM** |
| `work_mem = 256MB` | 7 × 256 MB × 5 = **8.96 GB** | 358 GB | Катастрофа |

```
Available for per-backend memory:
   64 GB RAM
 - 16 GB shared_buffers
 -  4 GB OS + filesystem metadata + monitoring agents
 -  2 GB maintenance_work_mem x 3 autovacuum workers (at 512MB each) + headroom
 = 42 GB usable

Target: never exceed 50% of that under peak concurrency  -> 21 GB budget

  21 GB / 40 concurrent queries / 7 nodes / 5 (leader + 4 workers)
    = 15.3 MB  ->  set work_mem = 16MB as the global default
```

**А затем повышайте там, где это действительно важно, а не глобально:**

```sql
-- На уровне роли: отчётности нужно больше, OLTP-приложению — нет.
ALTER ROLE reporting SET work_mem = '256MB';
ALTER ROLE reporting SET max_parallel_workers_per_gather = 2;  -- ограничить множитель
ALTER ROLE app_rw   SET work_mem = '8MB';

-- На уровне сессии, для одной заведомо тяжёлой задачи:
SET LOCAL work_mem = '1GB';

-- PG13+: не страховка, запросы не отменяет; даёт hash-операциям больше памяти до spill.
ALTER SYSTEM SET hash_mem_multiplier = 2.0;   -- hash-узлы получают work_mem * это
```

### Поиск запросов, которым нужно больше `work_mem`

```sql
-- Сбросы на диск: прямой сигнал.
SELECT datname, temp_files, pg_size_pretty(temp_bytes) AS temp_written
FROM pg_stat_database WHERE datname = current_database();

-- По запросам, из pg_stat_statements (колонки temp_blk есть в PG13+)
SELECT substr(query, 1, 70) AS query, calls,
       round(mean_exec_time::numeric, 1) AS mean_ms,
       temp_blks_written,
       pg_size_pretty(temp_blks_written * 8192::bigint) AS temp_written
FROM pg_stat_statements
WHERE temp_blks_written > 0
ORDER BY temp_blks_written DESC LIMIT 10;
```

```sql
-- Логируйте каждый сброс на диск, чтобы подбирать work_mem по фактам.
ALTER SYSTEM SET log_temp_files = 0;   -- 0 = логировать все temp-файлы любого размера
```

```
LOG:  temporary file: path "base/pgsql_tmp/pgsql_tmp31904.0", size 418316288
STATEMENT:  SELECT merchant_id, date_trunc('day', created_at), sum(amount) ...
```

**Чтение плана, чтобы узнать реальную потребность:**

```sql
EXPLAIN (ANALYZE, BUFFERS) SELECT ... ;
```

```
Sort  (actual time=2841.2..3102.8 rows=4100221 loops=1)
  Sort Key: created_at
  Sort Method: external merge  Disk: 412880kB      <-- сброс на диск; нужно ~403 MB + накладные расходы
  ->  Hash Join (actual time=...)
        Hash Cond: (o.customer_id = c.id)
        Buckets: 65536  Batches: 16  Memory Usage: 4097kB   <-- Batches > 1 == сброс на диск
```

| Текст плана | Значение |
|---|---|
| `Sort Method: quicksort  Memory: 1842kB` | Уместилось в память. Хорошо |
| `Sort Method: external merge  Disk: 412880kB` | Сброс на диск. Нужно примерно столько `work_mem` |
| `Batches: 1` | Hash уместился в память |
| `Batches: 16` | Hash сброшен на диск в 16 batch'ей |
| `Heap Blocks: exact=... lossy=...` | **Lossy**-bitmap означает, что bitmap превысил `work_mem` и деградировал до гранулярности страниц |

**Подводный камень:** увеличение `work_mem` ради устранения сброса на диск — не автоматический выигрыш. Сброс сортировки в 400 MB на локальный NVMe стоит ~0.3 с; выделение 400 MB × 5 parallel workers × 40 одновременных сессий стоит сервера. Сброс на диск — это *мягкая деградация*, и правильный ответ часто — исправить запрос (добавить индекс, чтобы сортировка не требовалась), а не покупать сортировке больше памяти.

---

## `maintenance_work_mem`

Используется `VACUUM` (хранение мёртвых TID), `CREATE INDEX`, `REINDEX`, проверкой `ALTER TABLE ... ADD FOREIGN KEY` и `CLUSTER`.

| Соображение | Рекомендация |
|---|---|
| Базовое значение | **1 GB** на любом сервере с ≥ 32 GB RAM |
| Влияние на VACUUM | Слишком мало → список мёртвых TID заполняется посреди скана → скан heap возобновляется после прохода по индексам → **несколько полных сканов индексов на один vacuum**. Это самая частая причина того, что «autovacuum никогда не заканчивается» |
| Построение индексов | Скорость сортировки `CREATE INDEX` масштабируется с ним напрямую; разовый `SET maintenance_work_mem = '8GB'` перед построением большого индекса — стандартная практика |
| Умножение в autovacuum | `autovacuum_work_mem` по умолчанию `-1`, то есть каждый из `autovacuum_max_workers` (по умолчанию 3) воркеров может использовать весь `maintenance_work_mem`. **Закладывайте 3 × 1 GB = 3 GB** или задайте `autovacuum_work_mem` отдельно |
| PG17+ | Новое хранилище TID вмещает гораздо больше мёртвых кортежей на байт, существенно сокращая многопроходные vacuum при той же настройке |

```sql
ALTER SYSTEM SET maintenance_work_mem = '2GB';
ALTER SYSTEM SET autovacuum_work_mem = '1GB';      -- лимит на каждый autovacuum worker
ALTER SYSTEM SET max_parallel_maintenance_workers = 4;   -- параллельный CREATE INDEX (PG11+)

-- Для разового построения:
SET maintenance_work_mem = '8GB';
SET max_parallel_maintenance_workers = 8;
CREATE INDEX CONCURRENTLY idx_big ON huge_table (col);
```

**Подводный камень:** `max_parallel_maintenance_workers` **не** действует на `CREATE INDEX CONCURRENTLY` до PG 11 и по-прежнему не действует на пути построения GIN/GiST. Настройка «параллельного построения индекса», которая вроде бы ничего не делает, обычно упирается в одно из этих исключений.

---

## `effective_cache_size`: подсказка, а не выделение

Этот параметр выделяет **ноль байт**. Он сообщает планировщику, сколько всего памяти (shared buffers + page cache ОС) правдоподобно доступно под кэш, что напрямую входит в модель стоимости index scan.

| Значение | Поведение планировщика |
|---|---|
| Слишком мало (4 GB по умолчанию на хосте 64 GB) | Считает, что страницы индекса будут перечитываться с диска → завышает стоимость index scan → **предпочитает последовательные сканы** |
| Правильно (~75% RAM) | Считает, что повторный доступ к индексу в основном из кэша → реалистичные стоимости nested loop и index scan |
| Слишком много | Слегка переоценивает index scan; вредит гораздо меньше, чем слишком малое значение |

```sql
ALTER SYSTEM SET effective_cache_size = '48GB';   -- 75% от 64 GB
```

**Подводный камень:** `effective_cache_size` — самый часто не трогаемый важный параметр, потому что он ничего не выделяет и поэтому никогда не всплывает в аудитах памяти. Машина с 512 GB, всё ещё работающая с дефолтными 4 GB, выдаёт планы с систематическим перекосом в seq scan, которые выглядят как проблема «не хватает индекса». Задавайте его на каждом сервере первым делом.

---

## Параметры стоимости планировщика

| Параметр | По умолчанию | Значение | Установить |
|---|---|---|---|
| `seq_page_cost` | 1.0 | Стоимость последовательного чтения страницы (единица измерения) | Оставить 1.0 |
| `random_page_cost` | **4.0** | Стоимость случайного чтения страницы относительно последовательного | **1.1** на NVMe/SSD, **1.1–2.0** на хорошем облачном блочном хранилище, 4.0 на HDD |
| `cpu_tuple_cost` | 0.01 | Обработка одной строки | Не менять |
| `cpu_index_tuple_cost` | 0.005 | Обработка одной записи индекса | Не менять |
| `cpu_operator_cost` | 0.0025 | Один вызов оператора/функции | Не менять |
| `effective_io_concurrency` | **1** (0 до PG13 на некоторых платформах) | Одновременные prefetch-запросы для bitmap heap scan | **200** для NVMe, **100–200** для облачного SSD, 2–8 для RAID из HDD |
| `maintenance_io_concurrency` | 10 | То же для prefetch в vacuum/analyze | 100–200 на SSD |
| `jit_above_cost` | 100000 | Стоимость плана, при которой рассматривается JIT | См. раздел про JIT |
| `parallel_setup_cost` | 1000 | Фиксированная стоимость запуска parallel workers | Повысить, чтобы отбить параллелизм на коротких запросах |
| `parallel_tuple_cost` | 0.1 | Стоимость передачи строки от worker к leader | Не менять |

> **Ключевая мысль:** `random_page_cost = 4.0` кодирует ~40-кратный штраф за seek диска 7200 RPM. На NVMe реальное соотношение близко к 1.0, а на облачном SSD примерно 1.1–1.3. Дефолт на SSD систематически завышает стоимость index scan в ~4 раза, поэтому «планировщик игнорирует мой индекс» так часто оказывается проблемой `random_page_cost`, а не статистики.

```sql
ALTER SYSTEM SET random_page_cost = 1.1;
ALTER SYSTEM SET effective_io_concurrency = 200;
ALTER SYSTEM SET maintenance_io_concurrency = 200;
SELECT pg_reload_conf();

-- Переопределение на уровне tablespace, если хранилища смешанные:
ALTER TABLESPACE archive_hdd SET (random_page_cost = 4.0, seq_page_cost = 1.0);
```

**Подводный камень:** изменение `random_page_cost` меняет планы сразу по *всей* нагрузке. Сделать это в пятницу вечером без проверки регрессий планов — так изменение тюнинга и становится инцидентом. Снимите `pg_stat_statements` до и после и сравните `mean_exec_time` у топ-50 запросов по `total_exec_time`.

---

## Параллельные запросы

```
      Gather  (leader collects)
        |
   +----+----+----+----+
   |    |    |    |    |
  W1   W2   W3   W4   leader also participates
   \    |    |    /
    Parallel Seq Scan on big_table
    (each worker reads a disjoint block range)
```

| Параметр | По умолчанию | Роль |
|---|---|---|
| `max_worker_processes` | 8 | Лимит всех background workers в кластере (вкл. логическую репликацию, расширения) |
| `max_parallel_workers` | 8 | Лимит воркеров для параллельных запросов, берутся из предыдущего пула |
| `max_parallel_workers_per_gather` | **2** | Воркеров на один узел Gather в одном запросе |
| `max_parallel_maintenance_workers` | 2 | Для `CREATE INDEX`, `VACUUM` (PG13+) |
| `min_parallel_table_scan_size` | 8 MB | Таблица должна быть не меньше этого, чтобы рассматриваться |
| `min_parallel_index_scan_size` | 512 kB | Аналог для индексов |
| `parallel_leader_participation` | on | Leader тоже сканирует; отключите, если leader — узкое место при сборе |

```sql
-- Переопределение на уровне таблицы: больше параллелизма на заведомо большой таблице фактов.
ALTER TABLE fact_events SET (parallel_workers = 8);
```

| Параллелизм **помогает** | Параллелизм **вредит** |
|---|---|
| Большие последовательные сканы (> 1 GB) с селективными фильтрами | Короткие OLTP-запросы — запуск воркеров это ~1–5 мс чистых накладных расходов |
| Hash join и hash aggregate по большим входным данным | Высококонкурентные нагрузки: 50 клиентов × 4 воркера = 200 процессов, борющихся за одни и те же CPU |
| `CREATE INDEX` на больших таблицах | Запросы, упирающиеся в random I/O, а не в CPU |
| Аналитика / отчётность с малым числом одновременных пользователей | Всё, где `work_mem` уже является ограничением — каждый воркер получает свой `work_mem` |

```sql
-- Диагностика: запрошенные воркеры против запущенных
EXPLAIN (ANALYZE) SELECT count(*) FROM fact_events WHERE amount > 1000;
-- Gather  (actual rows=1 loops=1)
--   Workers Planned: 4
--   Workers Launched: 1       <-- голодание: max_parallel_workers исчерпан по всему кластеру
```

**Подводный камень:** `Workers Planned: 4 / Workers Launched: 0` означает, что планировщик оценил запрос в расчёте на 5× пропускную способность, а получил 1×. Итоговое время может быть *хуже*, чем у непараллельного плана, который планировщик отверг. Под конкурентной нагрузкой это обычное дело — мониторьте разрыв и подумайте о снижении `max_parallel_workers_per_gather`, а не о повышении `max_parallel_workers` (что лишь переносит contention на CPU).

---

## JIT-компиляция

Начиная с PG11, PostgreSQL может компилировать через LLVM вычисление выражений и tuple deforming для дорогих планов.

| Параметр | По умолчанию | Значение |
|---|---|---|
| `jit` | `on` (PG12+) | Главный выключатель |
| `jit_above_cost` | 100000 | Стоимость плана, выше которой JIT вообще используется |
| `jit_inline_above_cost` | 500000 | Стоимость, выше которой функции инлайнятся |
| `jit_optimize_above_cost` | 500000 | Стоимость, выше которой запускаются оптимизационные проходы LLVM |

**Проблема:** JIT запускается по *оценочной стоимости*, а компиляция занимает 5–200 мс. Если оценка неверна — обычный случай — запрос, выполняющийся за 8 мс, тратит 120 мс на компиляцию.

```
EXPLAIN (ANALYZE) ...
 Planning Time: 0.412 ms
 JIT:
   Functions: 68
   Options: Inlining true, Optimization true, Expressions true, Deforming true
   Timing: Generation 4.112 ms, Inlining 22.881 ms, Optimization 184.002 ms,
           Emission 91.440 ms, Total 302.435 ms        <-- 302 мс на JIT
 Execution Time: 318.771 ms                            <-- 16 мс реальной работы
```

| Нагрузка | Рекомендация |
|---|---|
| Короткий OLTP (запросы < 100 мс) | **`jit = off`.** Почти всегда чистый убыток |
| Смешанный OLTP + редкие отчёты | `jit = on` с `jit_above_cost = 500000` и `jit_optimize_above_cost = 5000000` |
| Чистая аналитика, запросы на минуты | `jit = on` с дефолтами; JIT окупает свою стоимость |
| Партиционированные таблицы с множеством партиций | Следите внимательно — число партиций раздувает стоимость плана, запуская JIT на дешёвых запросах |

```sql
ALTER ROLE app_rw SET jit = off;                     -- точечно: только OLTP-роль
ALTER SYSTEM SET jit_above_cost = 500000;            -- или поднять планку глобально
```

**Подводный камень:** накладные расходы JIT не видны в `pg_stat_statements.mean_exec_time` отдельной составляющей — они включены во время выполнения. Нагрузка, деградировавшая после обновления на PG11+ без изменения планов и роста данных, очень часто оказывается JIT. Проверьте через `EXPLAIN (ANALYZE)` на репрезентативном запросе или установите `jit = off` для одной сессии и сравните.

---

## Методика работы с `pg_stat_statements`

```sql
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
```

```ini
shared_preload_libraries = 'pg_stat_statements'   # требует рестарта
pg_stat_statements.max = 10000
pg_stat_statements.track = top          # 'all' отслеживает и запросы внутри функций
pg_stat_statements.track_utility = off
compute_query_id = on                   # PG14+, связь с pg_stat_activity.query_id
```

> **Ключевая мысль:** сортируйте по `total_exec_time`, а не по `mean_exec_time`. Запрос на 4 мс, выполняемый 80 миллионов раз в день, потребляет гораздо больше базы, чем 90-секундный отчёт, запущенный дважды. Самый медленный одиночный запрос почти никогда не тот, который стоит чинить первым.

```sql
-- ТОТ САМЫЙ запрос. Запускайте его первым при любом тюнинге.
SELECT
  round(total_exec_time::numeric/1000, 1)                AS total_sec,
  round(100 * total_exec_time / sum(total_exec_time) OVER (), 1) AS pct_total,
  calls,
  round(mean_exec_time::numeric, 2)                      AS mean_ms,
  round(stddev_exec_time::numeric, 2)                    AS stddev_ms,
  rows,
  round(100.0 * shared_blks_hit
        / NULLIF(shared_blks_hit + shared_blks_read, 0), 1) AS hit_pct,
  substr(regexp_replace(query, '\s+', ' ', 'g'), 1, 90)  AS query
FROM pg_stat_statements
WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
ORDER BY total_exec_time DESC
LIMIT 20;
```

Другие ракурсы на те же данные:

| Цель | Сортировать по |
|---|---|
| Крупнейший суммарный потребитель | `total_exec_time DESC` |
| Главный нарушитель по I/O | `shared_blks_read DESC` |
| Самый нестабильный (нестабильность планов, чувствительность к параметрам) | `stddev_exec_time DESC` |
| Самый «болтливый» (паттерны N+1) | `calls DESC` |
| Давление на память | `temp_blks_written DESC` |
| Главный генератор WAL (PG13+) | `wal_bytes DESC` |

```sql
-- Порядок работы:
SELECT pg_stat_statements_reset();            -- 1. точка отсчёта в известный момент
-- ... дайте репрезентативной нагрузке поработать 1-24 часа ...
-- 2. выполните ранжирующий запрос выше
-- 3. для верхней записи получите реальный план:
EXPLAIN (ANALYZE, BUFFERS, SETTINGS, WAL) <the query with realistic parameters>;
-- 4. измените ОДНУ вещь
-- 5. SELECT pg_stat_statements_reset(); и сравните то же окно
```

**Подводный камень:** `pg_stat_statements` нормализует константы, поэтому `WHERE status = 'A'` и `WHERE status = 'B'` делят одну запись с одним усреднённым `mean_exec_time` — даже если один — это поиск по индексу за 0.1 мс, а другой — seq scan на 40 с. Высокий `stddev_exec_time` относительно `mean_exec_time` — сигнал, что запись скрывает два очень разных поведения, и усреднение активно вводит в заблуждение.

---

## Разобранный пример: тюнинг нагрузки управления заказами

**Окружение:** PostgreSQL 15, 64 GB RAM, 16 vCPU, NVMe (gp3, 16000 IOPS). База ~900 GB. Смешанная нагрузка: 92% OLTP (оформление заказов, проверка статусов), 8% отчётность. PgBouncer в transaction mode, `default_pool_size = 60`.

**Жалоба:** «С ростом всё стало тормозить. p99 API оформления заказа — 840 мс, цель — 100 мс».

### Шаг 1 — зафиксировать исходную конфигурацию

```sql
SELECT name, setting, unit, source FROM pg_settings
WHERE name IN ('shared_buffers','work_mem','maintenance_work_mem','effective_cache_size',
               'random_page_cost','effective_io_concurrency','max_parallel_workers_per_gather',
               'jit','max_wal_size','huge_pages')
ORDER BY name;
```

```
             name              | setting | unit |       source
-------------------------------+---------+------+--------------------
 effective_cache_size          | 524288  | 8kB  | default      <- 4 GB на хосте с 64 GB
 effective_io_concurrency      | 1       |      | default
 huge_pages                    | try     |      | default
 jit                           | on      |      | default
 maintenance_work_mem          | 65536   | kB   | default      <- 64 MB
 max_parallel_workers_per_gath | 2       |      | default
 max_wal_size                  | 1024    | MB   | default
 random_page_cost              | 4       |      | default      <- NVMe!
 shared_buffers                | 1048576 | 8kB  | configuration file  <- 8 GB
 work_mem                      | 4096    | kB   | default
```

**По сути ненастроенный сервер.** Четыре параметра неверны для этого железа.

### Шаг 2 — найти, куда реально уходит время

```sql
SELECT pg_stat_statements_reset();
-- спустя 4 часа production-трафика:
```

```sql
SELECT round(total_exec_time::numeric/1000,1) AS total_sec,
       round(100*total_exec_time/sum(total_exec_time) OVER (),1) AS pct,
       calls, round(mean_exec_time::numeric,2) AS mean_ms,
       round(stddev_exec_time::numeric,2) AS sd_ms,
       shared_blks_read, temp_blks_written,
       substr(regexp_replace(query,'\s+',' ','g'),1,60) AS query
FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 6;
```

```
 total_sec |  pct | calls    | mean_ms | sd_ms  | shared_blks_read | temp_blks_written |                query
-----------+------+----------+---------+--------+------------------+-------------------+---------------------------------
   18442.3 | 61.4 | 12408812 |    1.49 |  14.88 |        882014117 |                 0 | SELECT o.*, c.name FROM orders o
    4112.8 | 13.7 |   388012 |   10.60 |   2.11 |         41208841 |                 0 | INSERT INTO orders (...) VALUES
    3884.1 | 12.9 |      412 | 9427.42 |8841.02 |         18820041 |          41288014 | SELECT merchant_id, date_trunc('
    1204.4 |  4.0 |  8841204 |    0.14 |   0.08 |            41882 |                 0 | SELECT 1
     882.6 |  2.9 |   412008 |    2.14 |   1.02 |          8820041 |                 0 | UPDATE orders SET status = $1 WH
     641.2 |  2.1 |      204 | 3141.88 |  41.22 |          4120084 |                 0 | SELECT count(*) FROM order_items
```

Выделяются три вещи:

- **Запись 1 — это 61% всего времени базы** при среднем всего 1.49 мс — но `sd_ms = 14.88` в 10 раз больше среднего, то есть распределение бимодальное. А `shared_blks_read = 882 M` огромно для такого дешёвого запроса.
- **Запись 3** пишет 41 M temp-блоков (≈ 320 GB за 4 часа) — классический сброс на диск из-за `work_mem`.
- **Запись 4 (`SELECT 1`)** — 8.8 M вызовов — health check пула соединений, безвредно, но шумно.

### Шаг 3 — получить план доминирующего запроса

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT o.*, c.name FROM orders o JOIN customers c ON c.id = o.customer_id
WHERE o.merchant_id = 4812 AND o.status = 'pending'
ORDER BY o.created_at DESC LIMIT 50;
```

```
Limit  (actual time=812.4..812.5 rows=50 loops=1)
  ->  Sort  (actual time=812.4..812.4 rows=50 loops=1)
        Sort Key: o.created_at DESC
        Sort Method: top-N heapsort  Memory: 41kB
        ->  Hash Join  (actual time=3.1..808.2 rows=18204 loops=1)
              Hash Cond: (o.customer_id = c.id)
              ->  Seq Scan on orders o  (actual time=0.9..782.1 rows=18204 loops=1)
                    Filter: ((merchant_id = 4812) AND (status = 'pending'))
                    Rows Removed by Filter: 412881796
                    Buffers: shared hit=1204 read=4188204
              ->  Hash  (actual time=2.1..2.1 rows=8841 loops=1)
Execution Time: 812.9 ms
```

**Последовательный скан по 412 M строк** ради 18 K. Индекс существует:

```sql
\d orders
-- Indexes:
--   "orders_pkey" PRIMARY KEY, btree (id)
--   "idx_orders_merchant_status" btree (merchant_id, status)
```

Индекс есть и **не используется**. При `random_page_cost = 4.0` и `effective_cache_size = 4GB` планировщик оценивает 18 204 случайных чтения heap по 4× от последовательных и считает, что почти ничего не в кэше — из-за чего seq scan выглядит дешевле.

### Шаг 4 — изменения, по одной категории за раз

```sql
-- (a) Планировщик: сообщить ему правду о железе. Рестарт не нужен.
ALTER SYSTEM SET random_page_cost = 1.1;
ALTER SYSTEM SET effective_cache_size = '48GB';
ALTER SYSTEM SET effective_io_concurrency = 200;
ALTER SYSTEM SET maintenance_io_concurrency = 200;
SELECT pg_reload_conf();
```

Сразу перепланируем:

```
Limit  (actual time=38.6..38.7 rows=50 loops=1)
  ->  Sort  (actual time=38.6..38.6 rows=50 loops=1)
        Sort Key: o.created_at DESC
        Sort Method: top-N heapsort  Memory: 41kB
        ->  Hash Join  (actual time=4.2..34.9 rows=18204 loops=1)
              Hash Cond: (o.customer_id = c.id)
              ->  Index Scan using idx_orders_merchant_status on orders o  (actual time=0.05..27.8 rows=18204 loops=1)
                    Index Cond: ((merchant_id = 4812) AND (status = 'pending'))
              ->  Hash  (actual time=2.1..2.1 rows=8841 loops=1)
Execution Time: 38.9 ms
```

**812.9 мс → 38.9 мс** за счёт одних настроек планировщика, без изменения схемы. `Sort` остаётся: индекс не отдаёт строки в порядке `created_at`.

```sql
-- (b) Индекс: убрать оставшийся Sort, покрыв ORDER BY.
CREATE INDEX CONCURRENTLY idx_orders_merchant_status_created
  ON orders (merchant_id, status, created_at DESC);
DROP INDEX CONCURRENTLY idx_orders_merchant_status;
```

Перепланируем после создания индекса:

```
Limit  (actual time=0.084..0.312 rows=50 loops=1)
  ->  Nested Loop  (actual time=0.082..0.301 rows=50 loops=1)
        ->  Index Scan using idx_orders_merchant_status_created on orders o
              (actual time=0.041..0.118 rows=50 loops=1)
              Index Cond: ((merchant_id = 4812) AND (status = 'pending'))
        ->  Index Scan using customers_pkey on customers c (actual time=0.003..0.003 rows=1 loops=50)
        Buffers: shared hit=214
Execution Time: 0.361 ms
```

**38.9 мс → 0.36 мс**: строки теперь приходят уже отсортированными, поэтому `LIMIT` останавливается после 50.

```sql
-- (c) Память: глобально скромно, роли отчётности щедро.
ALTER SYSTEM SET work_mem = '16MB';
ALTER ROLE reporting SET work_mem = '512MB';
ALTER ROLE reporting SET max_parallel_workers_per_gather = 4;
ALTER SYSTEM SET maintenance_work_mem = '2GB';
ALTER SYSTEM SET autovacuum_work_mem = '1GB';
```

Проверка бюджета при новых значениях: OLTP-роль 60 соединений × 3 узла × 16 MB = **2.8 GB**; отчётность 4 одновременных × 7 узлов × 512 MB × 5 (leader + 4 workers) = **71 GB** — слишком много. Ограничиваем конкурентность отчётности на пулере (`pool_size = 2` на reporting-пуле) → **35 GB** в худшем случае, всё ещё много, поэтому снижаем до `256MB`:

```sql
ALTER ROLE reporting SET work_mem = '256MB';   -- худший случай 17.9 GB, в пределах бюджета 21 GB
```

```sql
-- (d) JIT: запросам по 1.49 мс он не помогает.
ALTER ROLE app_rw SET jit = off;
ALTER SYSTEM SET jit_above_cost = 500000;
```

```sql
-- (e) Checkpoint'ы и буферы (нужен рестарт). Обоснование — в deep-dive про WAL.
ALTER SYSTEM SET shared_buffers = '16GB';
ALTER SYSTEM SET max_wal_size = '32GB';
ALTER SYSTEM SET min_wal_size = '4GB';
ALTER SYSTEM SET checkpoint_timeout = '15min';
ALTER SYSTEM SET wal_compression = 'lz4';
ALTER SYSTEM SET huge_pages = 'on';
```

```bash
postgres -D /var/lib/postgresql/15/main -C shared_memory_size_in_huge_pages   # 8248
echo 'vm.nr_hugepages = 8300' > /etc/sysctl.d/30-postgresql.conf && sysctl --system
echo never > /sys/kernel/mm/transparent_hugepage/enabled
systemctl restart postgresql@15-main
```

### Шаг 5 — снова измерить то же окно

```sql
SELECT pg_stat_statements_reset();
-- ещё 4 часа сопоставимого production-трафика
```

| | До | После | Изменение |
|---|---|---|---|
| **Суммарное время БД (4 ч)** | 30,042 s | 2,884 s | **−90.4%** |
| Среднее топ-запроса | 1.49 ms | 0.38 ms | −74% |
| `shared_blks_read` топ-запроса | 882 M | 1.2 M | **−99.9%** |
| Среднее отчётного запроса | 9,427 ms | 1,882 ms | −80% |
| `temp_blks_written` | 41.3 M | 0.4 M | −99% |
| Cache hit ratio | 88.2% | 99.6% | |
| p99 API (оформление заказа) | 840 ms | **42 ms** | −95% |
| Загрузка CPU | 71% | 22% | |
| Checkpoint'ы, вызванные WAL | 97% | 2% | |

### Вклад каждого изменения в улучшение

| Изменение | Доля выигрыша | Почему |
|---|---|---|
| `random_page_cost` + `effective_cache_size` | **~75%** | Переключили доминирующий запрос с seq scan на index scan |
| `shared_buffers` 8 → 16 GB | ~10% | Рабочий набор теперь помещается; hit ratio 88% → 99.6% |
| Покрывающий индекс для `ORDER BY` | ~6% | Убрал оставшийся узел сортировки |
| `work_mem` для отчётности | ~5% | Устранил 320 GB записи temp-файлов |
| Тюнинг checkpoint | ~3% | Убрал периодические провалы I/O |
| `jit = off` для OLTP | ~1% | ~0.4 мс на запрос при 12 M вызовов |

> **Ключевая мысль:** два параметра, вообще не выделяющие память — `random_page_cost` и `effective_cache_size` — дали три четверти улучшения, исправив модель стоимости, описывавшую железо 2005 года. Дорогие изменения (больше `shared_buffers`, больше `work_mem`) дали гораздо меньше. Всегда чините представление планировщика о машине, прежде чем покупать машине больше памяти.

**Подводный камень:** весь этот результат — одна нагрузка в один момент времени. Повторяйте ранжирование `pg_stat_statements` после любого заметного роста данных, изменения схемы или мажорного обновления версии — доминирующий запрос меняется, и параметр, верный при 400 M строк, может быть неверен при 4 B. Тюнинг — это цикл, и цикл такой: `reset → измерить → изменить одну вещь → измерить`.

---

## Перекрёстные ссылки

- `../../12-databases-storage/deep-dives/query-optimization-and-explain-plans.deep-dive.md` — чтение планов, алгоритмы join, ошибки оценок.
- `wal-checkpoints-and-durability.deep-dive.md` — обоснование checkpoint и `max_wal_size`, упомянутое в шаге (e).
- `index-internals-btree-gin-brin.deep-dive.md` — выбор покрывающего индекса в шаге (b).
- `mvcc-and-vacuum-internals.deep-dive.md` — `maintenance_work_mem` и многопроходные vacuum.
- `../../12-databases-storage/deep-dives/connection-pooling-internals.deep-dive.md` — почему ограничение размера пула — часть бюджета `work_mem`.
