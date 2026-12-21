# Deep Dive: внутреннее устройство индексов — B-tree, GIN, GiST, BRIN, Hash

Физическая структура каждого access method, какие формы запросов каждый из них реально обслуживает, механика bloat индексов и разобранный пример выбора по размеру на большой таблице.

> **Ключевая мысль:** выбор типа индекса — это выбор физической структуры данных. «Какой индекс быстрее» — неправильный вопрос; ответ определяется тем, «какую форму имеют мои данные и какую форму имеет мой предикат», ещё до запуска любого бенчмарка.

---

## Физическая структура B-tree

B-tree в PostgreSQL — это B-link-дерево Lehman–Yao: у каждой страницы есть **right-link** на соседа, что позволяет читателям работать параллельно с page split, не блокируя весь уровень.

```
                         META PAGE (block 0)
                         fast root -> block 412
                                  |
                                  v
  level 2 (root)   +----------------------------------------+
                   | [k:100|->p1] [k:500|->p2] [k:900|->p3]  |--right-> (none)
                   +----------------------------------------+
                        /             |              \
  level 1 (internal) +-------+   +-------+      +-------+
                     |  ...  |-->|  ...  |----->|  ...  |-->
                     +-------+   +-------+      +-------+
                       /   \        /   \          /   \
  level 0 (leaf)  +------+ +------+ +------+ +------+ +------+
                  |k,TID |>|k,TID |>|k,TID |>|k,TID |>|k,TID |   <- doubly-linked
                  +------+ +------+ +------+ +------+ +------+
                                                   ^
                                    leaf scan proceeds along right-links
```

**Раскладка страницы** — та же структура страницы 8 КБ, что и в heap, со специальной областью `BTPageOpaqueData`, содержащей `btpo_prev`, `btpo_next`, `btpo_level` и флаги.

| Свойство | Значение |
|---|---|
| Размер страницы | 8 КБ |
| Максимальный размер записи индекса | `~2704 B` (1/3 страницы) — значения больше вызывают ошибку `index row size ... exceeds btree version 4 maximum` |
| Fillfactor по умолчанию | 90 (leaf), внутренние страницы заполняются до 70 |
| Fanout, ключ `bigint` (ключ 8 B + TID 6 B + ItemId 4 B ≈ 20 B) | ~370 записей/страницу |
| Fanout, ключ `text` из 40 символов | ~140 записей/страницу |

**Высота для реалистичного числа строк** (ключ bigint, fanout ~370, заполнение 90% ≈ 333 эффективных):

| Строк | Leaf-страниц | Высота (уровней) | Чтений буферов на точечный поиск |
|---|---|---|---|
| 10 тыс. | 30 | 2 (root + leaf) | 2 индекс + 1 heap = 3 |
| 1 млн | 3,000 | 3 | 3 индекс + 1 heap = 4 |
| 100 млн | 300,000 | 4 | 4 индекс + 1 heap = 5 |
| 10 млрд | 30,000,000 | 5 | 5 индекс + 1 heap = 6 |

> **Ключевая мысль:** B-tree над 10 миллиардами строк всего на один уровень глубже, чем над 1 миллионом. Стоимость поиска по B-tree практически постоянна на реалистичных объёмах данных — поэтому «таблица выросла, и индекс стал медленным» почти всегда означает bloat, долю cache miss или неверный план, а не глубину дерева.

**Как выполняется сканирование:**

```
1. Read the meta page -> fast root block.
2. Descend: at each internal page, binary-search the key, follow the child pointer.
   If the key is greater than the page's high key, follow the RIGHT-LINK instead
   (a concurrent split moved it) -- this is the Lehman-Yao concurrency trick.
3. At the leaf, binary-search to the first matching entry.
4. For a range scan, walk right-links across leaves, emitting TIDs in key order.
5. For each TID: heap fetch (Index Scan), or check the VM and skip (Index Only Scan),
   or accumulate into a bitmap and fetch in physical order (Bitmap Heap Scan).
```

```sql
CREATE EXTENSION IF NOT EXISTS pageinspect;
SELECT * FROM bt_metap('idx_orders_created_at');
--  magic | version | root | level | fastroot | fastlevel | allequalimage
-- 340322 |       4 |  412 |     3 |      412 |         3 | t

SELECT type, live_items, dead_items, avg_item_size, page_size, free_size
FROM bt_page_stats('idx_orders_created_at', 412);
```

**Подводный камень:** `level` из `bt_metap` отсчитывается с 0 для уровня leaf, поэтому `level = 3` означает дерево из **4 уровней**. Ошибка на единицу здесь — частый источник путаницы при оценке I/O на один поиск.

---

## Index-Only Scan и Visibility Map

Запись индекса хранит ключ и TID, но **не** то, видима ли строка. Чтобы избежать обращения к heap, PostgreSQL сверяется с visibility map: если страница этого TID помечена all-visible, одного index tuple достаточно.

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT created_at FROM orders WHERE created_at >= '2026-01-01';
```

```
Index Only Scan using idx_orders_created_at on orders
  (cost=0.57..8412.33 rows=412044 width=8) (actual time=0.031..84.2 rows=411980 loops=1)
  Index Cond: (created_at >= '2026-01-01'::date)
  Heap Fetches: 0                       <-- the fast path
  Buffers: shared hit=2184
```

```
  Heap Fetches: 388201                  <-- VM stale: an Index Only Scan that isn't
  Buffers: shared hit=2184 read=191044
```

| Требование для настоящего index-only scan | Проверка |
|---|---|
| Каждый упомянутый столбец (список SELECT, WHERE, ORDER BY) есть в индексе | Используйте `INCLUDE` для payload-столбцов (PG11+) |
| Visibility map актуальна для затронутых страниц | `VACUUM` таблицы; проверьте `Heap Fetches` |
| Access method это поддерживает | B-tree, а также GiST/SP-GiST для некоторых opclass. **GIN — никогда** |

```sql
-- Покрывающий индекс: ключи для сортировки/фильтрации, INCLUDE для payload (PG11+).
CREATE INDEX idx_orders_cover ON orders (customer_id, created_at) INCLUDE (total_amount, status);
```

- **Столбцы `INCLUDE` живут только в leaf-страницах** — они не раздувают внутренние страницы и не уменьшают fanout, и их нельзя использовать для `Index Cond` или сортировки.
- **`INCLUDE` на unique-индексе** добавляет payload, не влияя на ограничение уникальности.

**Подводный камень:** `Heap Fetches` на интенсивно обновляемой таблице никогда не остаётся нулевым надолго, потому что каждый update сбрасывает бит all-visible страницы. Index-only scan — это оптимизация для нагрузок с преобладанием чтения; на горячей OLTP-таблице они незаметно деградируют в обычные index scan с избыточным оптимизмом планировщика.

---

## Дедупликация в B-tree (PG13+)

До PG13 тысяча строк с одинаковым ключом хранила тысячу полных index tuple. PG13 хранит один tuple с **posting list**: ключ один раз плюс массив TID.

```
Pre-PG13 leaf page:            PG13+ with deduplication:
 [k='active' | TID1]            [k='active' | TID1,TID2,TID3,...,TID187]   <- one tuple
 [k='active' | TID2]            [k='pending'| TID1,...,TID42]
 [k='active' | TID3]
 ... 187 entries
```

| Аспект | Подробности |
|---|---|
| Включается | `deduplicate_items = on` (по умолчанию), storage-параметр отдельного индекса |
| Применяется к | Неуникальным индексам с низкой кардинальностью; **а также unique-индексам**, где она уплотняет накопление версий от update |
| Требует | Поддержки `allequalimage` в opclass — равные значения должны быть побайтно идентичны (не работает для `numeric`, `float` с `-0`, некоторых collation) |
| Типичный выигрыш | Сокращение размера в 2–5× на столбцах с низкой кардинальностью; радикально смягчает проблему «bloat unique-индекса из-за постоянных UPDATE» |
| Как получить на существующем индексе | `REINDEX` после обновления до PG13+ — задним числом не применяется |

```sql
SELECT indexrelid::regclass, bt_metap.allequalimage
FROM pg_index JOIN LATERAL bt_metap(indexrelid::regclass::text) ON true
WHERE indrelid = 'orders'::regclass;

ALTER INDEX idx_orders_status SET (deduplicate_items = off);  -- редко бывает полезно
```

**Подводный камень:** обновление до PG13+ через `pg_upgrade` **не** перестраивает индексы, поэтому эффекта дедупликации не будет, пока вы не выполните `REINDEX CONCURRENTLY`. Команды сообщают «PG13 вообще не уменьшил наши индексы» и делают вывод, что функция не работает.

---

## Bloat индексов и REINDEX

Страницы индекса не объединяются при удалении записей. VACUUM удаляет мёртвые записи индекса (фаза 2) и помещает полностью пустые страницы в список свободных страниц индекса для повторного использования — но **никогда не уменьшает файл индекса** и не перебалансирует частично пустые страницы.

```
After a large DELETE + VACUUM:
  [leaf 90% full][leaf 4% full][leaf 2% full][leaf 95% full][leaf 3% full]
                      ^^^^ reusable only for keys in THAT key range ^^^^
```

| Причина bloat | Механизм |
|---|---|
| **Вставки со случайными ключами + удаления** | Page split оставляют полупустые страницы, разбросанные по всему пространству ключей |
| **Не-HOT update** | Каждый update вставляет новую запись индекса; старая остаётся мёртвой до вакуумирования |
| **Массовые удаления** | Оставляют широкие, редко заполненные диапазоны ключей, которые могут заполнить только похожие ключи |
| **Монотонный ключ + удаление старого** | Классический худший случай: вставка всегда на правом краю, удаление всегда слева — левые страницы навсегда пустеют, но файл не уменьшается |

```sql
-- Точное измерение (читает весь индекс):
CREATE EXTENSION IF NOT EXISTS pgstattuple;
SELECT * FROM pgstatindex('idx_orders_created_at');
--  version | tree_level | index_size  | root_block_no | internal_pages | leaf_pages |
--  avg_leaf_density | leaf_fragmentation
--        4 |          3 | 4294967296  |           412 |           1204 |     519000 |
--              31.44   |              62.8

-- Дешёвый прокси: неиспользуемые индексы (удалите их, прежде чем тратить силы на reindex)
SELECT s.relname AS table, s.indexrelname AS index,
       pg_size_pretty(pg_relation_size(s.indexrelid)) AS size, s.idx_scan
FROM pg_stat_user_indexes s
JOIN pg_index i ON i.indexrelid = s.indexrelid
WHERE s.idx_scan = 0 AND NOT i.indisunique AND NOT i.indisprimary
ORDER BY pg_relation_size(s.indexrelid) DESC;
```

| `avg_leaf_density` | Интерпретация |
|---|---|
| > 80% | Здоров |
| 50–80% | Обычный churn, действовать не стоит |
| < 50% | Значительный bloat; reindex уменьшит размер примерно вдвое |
| < 30% | Тяжёлый случай; reindex однозначно стоит усилий |

```sql
-- PG12+: онлайн, без ACCESS EXCLUSIVE на основную часть работы.
REINDEX INDEX CONCURRENTLY idx_orders_created_at;
REINDEX TABLE CONCURRENTLY orders;
```

**Подводный камень:** упавший или отменённый `REINDEX CONCURRENTLY` оставляет **invalid**-индекс с именем `<original>_ccnew`, который занимает диск и обслуживается при каждой записи, но никогда не используется для чтения. Найдите такие через `SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;` и удалите явно — автоматически их ничто не убирает.

---

## GIN: Generalized Inverted Index

GIN индексирует **элементы внутри значения**, а не само значение: одна запись на элемент массива, на ключ/значение JSONB, на лексему.

```
         GIN structure
  entry tree (B-tree over KEYS/elements)
       |
       +-- key 'postgres' -> posting LIST  (few TIDs, inline in the entry)
       +-- key 'database' -> posting TREE  (many TIDs: a separate B-tree of TIDs)
       +-- key 'index'    -> posting LIST
                                |
  pending list (fastupdate=on): unsorted, appended-to buffer of new entries
       [new entry][new entry][new entry]...  flushed into the main tree by
                                             VACUUM or when it exceeds gin_pending_list_limit
```

| Свойство | Подробности |
|---|---|
| **Хорош для** | `@>`, `<@`, `?`, `?&`, `?\|` на массивах/JSONB; полнотекстовый поиск `@@`; триграммный `LIKE '%x%'` через `pg_trgm` |
| **Плох для** | Диапазонных запросов и сортировки; всего, что требует отсортированного вывода; index-only scan (**не** поддерживаются никогда) |
| **Стоимость построения** | Высокая; перед построением существенно увеличьте `maintenance_work_mem` |
| **Стоимость обновления** | Вставка одной строки может затронуть много записей (по одной на элемент) — это и смягчает `fastupdate` |
| **Размер** | Обычно меньше эквивалентного набора B-tree, но на порядки больше BRIN |

**Для JSONB классы операторов имеют огромное значение:**

```sql
-- jsonb_ops по умолчанию: индексирует каждый ключ И каждое значение. Поддерживает ? ?& ?| @> <@
CREATE INDEX idx_doc_gin ON documents USING gin (payload);

-- jsonb_path_ops: индексирует только хеши полных ПУТЕЙ ключ->значение. Поддерживает только @>.
-- Обычно в 3-5 раз меньше и быстрее для containment-запросов.
CREATE INDEX idx_doc_gin_path ON documents USING gin (payload jsonb_path_ops);

-- Триграммный поиск подстроки
CREATE EXTENSION pg_trgm;
CREATE INDEX idx_name_trgm ON customers USING gin (full_name gin_trgm_ops);
SELECT * FROM customers WHERE full_name ILIKE '%mendoz%';
```

**Компромисс pending list при `fastupdate`:**

| `fastupdate` | Путь записи | Путь чтения |
|---|---|---|
| `on` (по умолчанию) | Дописывает в несортированный pending list — быстро, примерно O(1) | **Каждый запрос обязан линейно просканировать весь pending list** в дополнение к основному дереву |
| `off` | Вставляет сразу в entry/posting trees — запись медленнее | Стабильная latency чтения |

```sql
ALTER INDEX idx_doc_gin SET (fastupdate = off);
ALTER INDEX idx_doc_gin SET (gin_pending_list_limit = '2MB');  -- ограничить стоимость сканирования
SELECT pg_size_pretty(pg_relation_size('idx_doc_gin')), gin_clean_pending_list('idx_doc_gin');
```

**Подводный камень:** `fastupdate = on` даёт пилообразный профиль latency поисковых запросов — быстро сразу после vacuum, всё медленнее по мере роста pending list к `gin_pending_list_limit` (по умолчанию 4 МБ), затем снова быстро. Команды неделями гоняются за «случайными» всплесками p99 в поисковых эндпоинтах, прежде чем находят причину. Для поиска, чувствительного к latency чтения, ставьте `fastupdate = off`.

---

## GiST: Generalized Search Tree

GiST — это *фреймворк* для сбалансированных деревьев над типами без естественного полного порядка. Каждый внутренний узел хранит **предикат, истинный для всего, что находится под ним** (например, bounding box, содержащий все дочерние геометрии).

| Свойство | Подробности |
|---|---|
| **Lossy по замыслу** | Внутренний предикат — приближение сверху. Индекс возвращает кандидатов; executor перепроверяет каждого по фактическому значению (`Recheck Cond` в EXPLAIN) |
| **Используется** | Геометрией PostGIS, `range`-типами, `tsquery`, `point`/`box`, `btree_gist` для exclusion constraint, similarity в `pg_trgm` |
| **Поддерживает** | Пересечение `&&`, containment `@>`, позиционные `<<` / `>>`, **поиск ближайших соседей `ORDER BY geom <-> point` (KNN)** — возможность, которой нет у GIN |
| **против GIN для полнотекста** | GiST меньше и быстрее строится/обновляется, но lossy и медленнее в запросах; GIN больше, медленнее обновляется, быстрее и точен при поиске. **Для `tsvector` по умолчанию берите GIN** |

```sql
CREATE EXTENSION btree_gist;
-- Exclusion constraint: два бронирования одной комнаты не могут пересекаться по времени.
ALTER TABLE bookings ADD CONSTRAINT no_double_booking
  EXCLUDE USING gist (room_id WITH =, during WITH &&);

-- KNN: 10 ближайших магазинов по расстоянию, индекс используется для сортировки
CREATE INDEX idx_stores_geom ON stores USING gist (location);
SELECT name, location <-> ST_Point(121.0, 14.6) AS dist
FROM stores ORDER BY location <-> ST_Point(121.0, 14.6) LIMIT 10;
```

**SP-GiST** — родственный метод с разбиением пространства (quadtree, radix tree): несбалансированные, непересекающиеся разделы. Лучше всего подходит для сопоставления префиксов `inet`/`cidr` и префиксного поиска по `text`.

**Подводный камень:** GiST-индекс, у которого bounding-предикаты сильно перекрываются (например, геометрии вставлены в случайном порядке или очень долгие диапазоны смешаны с короткими), вырождается в подобие sequential scan, потому что поиск спускается по множеству веток. Помогают `gist_buffering` при построении и `CLUSTER` по геометрии; простое «добавить GiST-индекс» без учёта распределения данных часто разочаровывает.

---

## BRIN: Block Range Index

BRIN хранит для каждого **диапазона heap-блоков** (по умолчанию 128 страниц = 1 МБ) крошечную сводку — для `minmax` это просто минимальное и максимальное значение.

```
  heap:  [blocks 0-127] [blocks 128-255] [blocks 256-383] ...
            |                 |                  |
  BRIN:  min=2026-01-01   min=2026-01-03    min=2026-01-06
         max=2026-01-03   max=2026-01-06    max=2026-01-09

  Query: WHERE created_at = '2026-01-07'
    -> range 1: 01-01..01-03  SKIP
    -> range 2: 01-03..01-06  SKIP
    -> range 3: 01-06..01-09  SCAN all 128 blocks, filter row by row
```

| Свойство | Подробности |
|---|---|
| **Размер** | Поразительно маленький. BRIN на таблице 500 ГБ обычно занимает **от нескольких сотен КБ до нескольких МБ** |
| **Стоимость построения/поддержки** | Почти нулевая; вставки лишь расширяют сводку текущего диапазона |
| **Жёсткое требование** | **Физическая корреляция** между значениями столбца и порядком heap-блоков |
| **Возвращает** | Bitmap блоков-кандидатов → всегда `Bitmap Heap Scan` с recheck. Никогда не точечный поиск и не index-only |
| **Opclass** | `minmax` (по умолчанию), `minmax_multi` (PG14+, терпим к выбросам), `bloom` (PG14+, равенство на некоррелированных данных), `inclusion` для диапазонов/геометрии |

```sql
CREATE INDEX idx_events_ts_brin ON events USING brin (created_at) WITH (pages_per_range = 32);

-- СНАЧАЛА проверьте корреляцию -- это число решает, применим ли BRIN вообще.
SELECT attname, correlation, n_distinct
FROM pg_stats WHERE tablename = 'events' AND attname IN ('created_at','customer_id');
--   attname   | correlation | n_distinct
-- -------------+-------------+------------
--  created_at  |      0.9998 |         -1     <- BRIN отлично
--  customer_id |      0.0021 |     412880     <- BRIN бесполезен

-- Суммировать диапазоны, добавленные после последнего autovacuum (иначе новые блоки не суммированы):
SELECT brin_summarize_new_values('idx_events_ts_brin');
-- Или, с PG10+, пусть это происходит автоматически:
ALTER INDEX idx_events_ts_brin SET (autosummarize = on);
```

| `correlation` | Вердикт для BRIN |
|---|---|
| > 0.95 (или < −0.95) | Отлично — append-only timestamp, монотонные ID |
| 0.5–0.95 | На грани; рассмотрите `minmax_multi` или меньший `pages_per_range` |
| < 0.5 | **Бесполезен.** Min/max каждого диапазона охватывает весь домен значений, поэтому ни один диапазон не пропускается, и «index scan» читает всю таблицу *плюс* индекс |

> **Подводный камень:** BRIN не падает, а деградирует молча. BRIN на хорошо коррелированном столбце остаётся отличным, пока не случится одно из следующего:
>
> - `UPDATE` перемещают строки.
> - `pg_repack` переписывает таблицу в другом порядке.
> - Backfill вставляет исторические строки в физический конец.
>
> Корреляция — это *свойство текущей физической раскладки*, а не схемы, и ничто не предупредит вас, когда она разрушается, — мониторьте `pg_stats.correlation` для каждого столбца с BRIN.

---

## Hash-индексы

| Эпоха | Статус |
|---|---|
| **До PG10** | **Не писались в WAL.** Не crash-safe, не реплицировались на standby, после любого краха требовали ручного `REINDEX`. Использовать не советовали никому |
| **PG10+** | Полностью пишутся в WAL, crash-safe, реплицируются. Получили single-page vacuum и улучшенные bucket split |

| Аспект | Hash | B-tree |
|---|---|---|
| Поддерживает | только `=` | `=`, `<`, `>`, `BETWEEN`, `ORDER BY`, префиксный `LIKE 'abc%'` |
| Размер на длинных ключах | Меньше — хранит 32-битный хеш, а не значение | Хранит полный ключ |
| Ограничения уникальности | **Не поддерживаются** | Поддерживаются |
| Многоколоночность | **Не поддерживается** | Поддерживается |
| Index-only scan | **Не поддерживаются** (значение не хранится) | Поддерживаются |

```sql
-- Единственный явный выигрыш: поиск по равенству на длинных значениях, например URL или длинных токенах.
CREATE INDEX idx_url_hash ON pages USING hash (url);   -- url в среднем 180 байт
-- Hash-индекс: ~45 МБ.  Эквивалентный B-tree: ~410 МБ.
```

**Подводный камень:** hash-индексы остаются нишевым выбором даже после PG10, потому что как только кому-то понадобится `ORDER BY`, диапазон или ограничение уникальности на этом столбце, B-tree всё равно будет нужен, и в итоге придётся поддерживать оба. Берите hash только когда ключ длинный, нагрузка строго на равенство и разница в размере существенна.

---

## Partial-, expression- и многоколоночные индексы

**Partial-индексы** — индексируют только строки, удовлетворяющие предикату:

```sql
-- Классика: таблица-очередь, где в pending лишь крошечная доля строк.
CREATE INDEX idx_jobs_pending ON jobs (created_at) WHERE status = 'pending';
-- Таблица на 400 млн строк, 8 000 в pending -> индекс ~200 КБ вместо ~12 ГБ.

-- Partial UNIQUE: только одна активная подписка на клиента, отменённых сколько угодно.
CREATE UNIQUE INDEX uq_active_sub ON subscriptions (customer_id) WHERE status = 'active';
```

- Планировщик использует partial-индекс, только если может **доказать**, что предикат запроса влечёт предикат индекса. `WHERE status = 'pending'` подходит; `WHERE status = $1` — **нет** (если только generic plan не отброшен в пользу custom plan с литералом).
- Partial-индексы ломают HOT update для любого столбца из предиката — изменение `status` является изменением индексированного столбца.

**Expression-индексы** — индексируют результат функции:

```sql
CREATE INDEX idx_customers_lower_email ON customers (lower(email));
SELECT * FROM customers WHERE lower(email) = 'a@b.com';   -- должно совпадать ТОЧНО

CREATE INDEX idx_orders_month ON orders (date_trunc('month', created_at));
CREATE INDEX idx_payload_status ON events ((payload->>'status'));
```

- Функция должна быть `IMMUTABLE`. `now()`, `to_char(ts, ...)` с сессионным timezone и большинство приведений `timestamptz`→`date` таковыми не являются.
- **`ANALYZE` собирает отдельную статистику по выражению**, и это часто недооценённая вторичная польза — исправляется оценка для этого выражения, а не только доступ.

**Порядок столбцов в многоколоночном индексе:**

```
Index on (a, b, c) can serve:
   WHERE a = ?                        YES (prefix)
   WHERE a = ? AND b = ?              YES (prefix)
   WHERE a = ? AND b = ? AND c = ?    YES (full)
   WHERE a = ? AND c = ?              PARTIAL - descends on a, filters c in the leaves
   WHERE b = ?                        NO useful descent (full index scan at best)
   ORDER BY a, b                      YES (ordered output, no sort node)
   ORDER BY b                         NO
```

| Правило | Обоснование |
|---|---|
| **Сначала столбцы с равенством, столбец с диапазоном последним** | `WHERE a = 1 AND b > 5` на `(a, b)` — это один непрерывный диапазон leaf; на `(b, a)` — много |
| **Располагайте столбцы `ORDER BY` в порядке индекса после столбцов с равенством** | Полностью устраняет узел Sort |
| **«Самый селективный — первым» — миф**, когда речь о равенстве | Когда все предикаты на равенство, любой порядок даёт тот же диапазон leaf; важно, какие *префиксы* нужны другим запросам |
| **Один индекс может обслуживать много запросов за счёт префиксов** | `(tenant_id, status, created_at)` обслуживает 3 формы запросов — предпочтите его трём отдельным индексам |

**Подводный камень:** `(a, b)` и `(b, a)` *не* взаимозаменяемы, но планировщик всё равно может использовать `(a, b)` для запроса `WHERE b = ?` как полный index scan, когда индекс намного меньше таблицы, — получается план, который в EXPLAIN выглядит индексным, но читает весь индекс. Сверяйте `Index Cond:` и `Filter:` в выводе плана: предикат под `Filter` не использовался для спуска.

---

## Таблица решений: форма данных → тип индекса

| Форма данных / запроса | Индекс | Почему |
|---|---|---|
| Равенство или диапазон по скаляру, умеренная кардинальность | **B-tree** | Выбор по умолчанию. Сортировка, уникальность, index-only scan |
| `ORDER BY col LIMIT n` | **B-tree** по `col` | Упорядоченный leaf scan, без сортировки |
| Высокоселективное подмножество огромной таблицы (`status='pending'`) | **Partial B-tree** | Индекс на порядки меньше |
| `lower(x) = ?`, `payload->>'k' = ?` | **Expression B-tree** | Заодно исправляет статистику по выражению |
| `=` по длинному тексту/URL, сортировка никогда не нужна | **Hash** (PG10+) | 32-битный хеш против полного ключа |
| Containment массивов `tags @> ARRAY['x']` | **GIN** | Одна запись на элемент |
| Containment JSONB `payload @> '{"a":1}'` | **GIN `jsonb_path_ops`** | В 3–5× меньше, чем `jsonb_ops` |
| Наличие ключа JSONB `payload ? 'k'` | **GIN `jsonb_ops`** | `path_ops` не поддерживает `?` |
| Полнотекст `tsvector @@ tsquery` | **GIN** | Точный и быстрый; GiST только если преобладает частота обновлений |
| `LIKE '%substring%'` | **GIN `gin_trgm_ops`** | Единственный индекс, обслуживающий LIKE с ведущим wildcard |
| Пересечение геометрий / ближайшие соседи | **GiST** | Дерево bounding box, поддержка KNN |
| Пересечение диапазонов `&&`, exclusion constraint | **GiST** (+ `btree_gist`) | Единственный AM с поддержкой `EXCLUDE` |
| Разбиение по IP-префиксам / префиксам текста | **SP-GiST** | Непересекающееся разбиение пространства |
| Огромная append-only таблица, диапазонный запрос по монотонному столбцу | **BRIN** | Мегабайты вместо гигабайтов |
| Равенство по *некоррелированному* столбцу огромной таблицы, ложные срабатывания допустимы | **BRIN `bloom`** (PG14+) | Крошечный, вероятностный |
| Append-only, но с редкими вставками не по порядку | **BRIN `minmax_multi`** (PG14+) | Терпим к выбросам, которые погубили бы обычный minmax |

---

## Разобранный пример: индексирование таблицы событий на 1,4 миллиарда строк

**Таблица:** `telemetry.device_events`, append-only приём данных от IoT-устройств.

```sql
\d+ telemetry.device_events
--  Column      | Type                     | Notes
-- -------------+--------------------------+----------------------------
--  event_id    | bigint                   | PK, identity
--  device_id   | uuid                     | 2,1 млн уникальных устройств
--  recorded_at | timestamptz              | монотонно растёт при вставке
--  event_type  | text                     | 14 уникальных значений
--  payload     | jsonb                    | в среднем ~340 байт
--
-- 1 418 000 000 строк, heap = 612 ГБ, скорость вставки 24 000 строк/с, ноль UPDATE.
```

```sql
SELECT attname, correlation, n_distinct, avg_width
FROM pg_stats WHERE schemaname='telemetry' AND tablename='device_events';
--   attname    | correlation | n_distinct  | avg_width
-- -------------+-------------+-------------+-----------
--  event_id    |      1.0000 |          -1 |         8
--  recorded_at |      0.9997 |    -0.42    |         8
--  device_id   |      0.0008 |     2100000 |        16
--  event_type  |      0.0412 |          14 |         9
--  payload     |     -0.0021 |          -1 |       341
```

**Три формы запросов, которые нужно обслуживать:**

| # | Запрос | Частота | SLO |
|---|---|---|---|
| Q1 | `WHERE recorded_at BETWEEN a AND b` (окна час/сутки, дашборды) | 400/мин | < 2 с |
| Q2 | `WHERE device_id = ? ORDER BY recorded_at DESC LIMIT 100` (страница устройства) | 1,200/мин | < 50 мс |
| Q3 | `WHERE payload @> '{"alarm":"overheat"}'` за последние 7 дней | 20/мин | < 5 с |

### Анализ кандидатов

| Кандидат | Оценка размера | Время построения | Накладные расходы на вставку | Обслуживает |
|---|---|---|---|---|
| B-tree по `recorded_at` | **31 ГБ** | ~70 мин | ~8% | Q1 отлично, Q2 частично |
| BRIN по `recorded_at`, `pages_per_range=128` | **1,1 МБ** | ~4 мин | ~0% | Q1 |
| B-tree по `(device_id, recorded_at DESC)` | **58 ГБ** | ~130 мин | ~15% | Q2 |
| BRIN по `device_id` | 1,1 МБ | 4 мин | 0% | **Ничего** — корреляция 0.0008 |
| GIN `jsonb_ops` по `payload` | **212 ГБ** | ~6 ч | ~35% | Q3 и наличие ключей |
| GIN `jsonb_path_ops` по `payload` | **61 ГБ** | ~3 ч | ~20% | только Q3 (`@>`) |
| Partial GIN `jsonb_path_ops` WHERE недавние | **1,2 ГБ** | ~4 мин | ~1% | Q3 для окна в 7 дней |

### Рассуждения по каждому запросу

**Q1 → BRIN, а не B-tree.** Корреляция `recorded_at` — 0.9997 (чистый append). Окно в 1 час — это ~86 млн строк на непрерывном участке блоков ~37 ГБ.

```sql
CREATE INDEX idx_de_recorded_brin ON telemetry.device_events
  USING brin (recorded_at) WITH (pages_per_range = 32, autosummarize = on);
```

```
EXPLAIN (ANALYZE, BUFFERS)
SELECT count(*) FROM telemetry.device_events
WHERE recorded_at >= '2026-06-01 00:00' AND recorded_at < '2026-06-01 01:00';

Aggregate  (actual time=1284.3..1284.3 rows=1 loops=1)
  ->  Bitmap Heap Scan on device_events (actual time=12.1..1102.8 rows=86412004 loops=1)
        Recheck Cond: ((recorded_at >= ...) AND (recorded_at < ...))
        Rows Removed by Index Recheck: 412881         <- BRIN's block granularity
        Heap Blocks: lossy=4788224
        Buffers: shared hit=4788228 read=4
        ->  Bitmap Index Scan on idx_de_recorded_brin (actual time=11.9..11.9 rows=47882240 loops=1)
              Buffers: shared hit=4                   <- FOUR buffer reads for the whole index
Execution Time: 1284.9 ms
```

- **1,1 МБ индекса, 4 чтения буферов, 1,28 с** при SLO 2 с.
- B-tree на 31 ГБ отработал бы за ~1,1 с — улучшение на 14% ценой **в 28 000× большего индекса** и налога 8% на пропускную способность записи при приёме 24 тыс. строк/с. Оно того не стоит.

**Q2 → B-tree, обязательно.** Корреляция `device_id` — 0.0008; BRIN не может пропустить ни одного диапазона. Поиск 100 строк требует точечного спуска.

```sql
CREATE INDEX CONCURRENTLY idx_de_device_recorded
  ON telemetry.device_events (device_id, recorded_at DESC);
```

```
Limit  (actual time=0.071..0.312 rows=100 loops=1)
  ->  Index Scan using idx_de_device_recorded on device_events
        (actual time=0.069..0.298 rows=100 loops=1)
        Index Cond: (device_id = 'c3f1...'::uuid)
        Buffers: shared hit=104
Execution Time: 0.344 ms
```

- 58 ГБ — реальная цена, но это **единственная** структура, выполняющая SLO 50 мс при 1 200 запросах/мин.
- Порядок столбцов важен: `(device_id, recorded_at DESC)` превращает `LIMIT 100` в непрерывное чтение leaf **без узла Sort**. `(recorded_at, device_id)` потребовал бы сканировать события всех устройств в порядке времени.

**Q3 → partial GIN, ограниченный окном самого запроса.** Полный GIN по `payload` стоит 61–212 ГБ и налога 20–35% на приём данных ради 20 запросов/мин, которые смотрят только на 7 дней назад.

```sql
CREATE INDEX CONCURRENTLY idx_de_payload_recent
  ON telemetry.device_events USING gin (payload jsonb_path_ops)
  WHERE recorded_at > '2026-05-25';
ALTER INDEX idx_de_payload_recent SET (fastupdate = off);  -- предсказуемая latency поиска
```

```
Bitmap Heap Scan on device_events (actual time=88.4..3204.1 rows=1882 loops=1)
  Recheck Cond: (payload @> '{"alarm": "overheat"}'::jsonb)
  Filter: (recorded_at > '2026-05-25'::timestamptz)
  ->  Bitmap Index Scan on idx_de_payload_recent (actual time=84.1..84.1 rows=1882 loops=1)
Execution Time: 3241.7 ms
```

- 1,2 ГБ вместо 61 ГБ; накладные расходы на приём ~1% вместо 20%.
- Partial-предикат нужно **сдвигать вперёд** — плановое задание еженедельно строит индекс с новой границей через `CONCURRENTLY`, затем удаляет старый. Эти эксплуатационные расходы — цена 50-кратной экономии размера.

### Итоговый результат

| | До (B-tree на всём) | После |
|---|---|---|
| Суммарный размер индексов | 301 ГБ | 59,2 ГБ |
| Отношение индексы/heap | 49% | 9,7% |
| Устойчивая скорость приёма | 14,100 строк/с (узким местом были индексы) | 23,800 строк/с |
| Q1 p95 | 0,9 с | 1,3 с |
| Q2 p95 | 0,4 мс | 0,3 мс |
| Q3 p95 | 2,8 с | 3,4 с |
| Длительность ночного `VACUUM` | 4 ч 20 мин | 38 мин |

> **Ключевая мысль:** самый большой выигрыш дала замена B-tree на 31 ГБ на BRIN в 1,1 МБ на единственном столбце с почти идеальной физической корреляцией — и *отказ* делать то же самое с `device_id`, где корреляция 0.0008. Один и тот же тип индекса оказался лучшим и худшим выбором на одной таблице, и решал это исключительно `pg_stats.correlation`.

> **Подводный камень:** вся эта схема держится на том, что таблица остаётся append-only.
>
> - **Цепочка отказа** — backfill-задание вставляет данные 2023 года в физический конец heap → корреляция `recorded_at` рушится → BRIN перестаёт пропускать диапазоны → Q1 деградирует с 1,3 с до sequential scan по 612 ГБ.
> - **Молча** — ни ошибки, ни видимого изменения структуры плана в EXPLAIN, ни алерта.
> - **Правило** — backfill в таблицы с BRIN должен идти либо в отдельную партицию, либо с последующим `CLUSTER`/`pg_repack` по коррелированному столбцу.

---

## Перекрёстные ссылки

- `mvcc-and-vacuum-internals.deep-dive.md` — visibility map, от которой зависят index-only scan, HOT update и write amplification индексов.
- `lock-contention-and-zero-downtime-migrations.deep-dive.md` — блокировки `CREATE INDEX` против `CREATE INDEX CONCURRENTLY`.
- `postgresql-performance-tuning.deep-dive.md` — `random_page_cost` и `effective_cache_size`, которые решают, будет ли планировщик вообще использовать эти индексы.
- `../../12-databases-storage/deep-dives/query-optimization-and-explain-plans.deep-dive.md` — чтение показанных выше планов и ошибки оценки планировщика.
