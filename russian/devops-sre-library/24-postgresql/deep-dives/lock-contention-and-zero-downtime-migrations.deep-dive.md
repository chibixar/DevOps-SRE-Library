# Deep Dive: конкуренция за блокировки и миграции без простоя

Режимы блокировок PostgreSQL и матрица конфликтов, поведение очереди блокировок, превращающее миллисекундный DDL в полную недоступность таблицы, и справочник безопасности миграций по каждой операции.

> **Ключевая мысль:** опасность DDL-оператора почти никогда не в том, как долго он выполняется. Она в том, как долго он *ждёт*, и что накапливается за ним, пока он ждёт. `ALTER TABLE`, который выполнился бы за 0,3 мс, может вывести таблицу из строя на 40 минут.

---

## Режимы блокировок уровня таблицы

Восемь режимов, от самого слабого к самому сильному. Названия исторические и вводят в заблуждение — `ROW EXCLUSIVE` — это блокировка уровня *таблицы*, а `SHARE UPDATE EXCLUSIVE` слабее, чем `SHARE`.

| Режим | Кем берётся |
|---|---|
| **ACCESS SHARE** | `SELECT` |
| **ROW SHARE** | `SELECT ... FOR UPDATE / FOR SHARE / FOR NO KEY UPDATE / FOR KEY SHARE` |
| **ROW EXCLUSIVE** | `INSERT`, `UPDATE`, `DELETE`, `MERGE`, `COPY ... FROM` |
| **SHARE UPDATE EXCLUSIVE** | `VACUUM` (не FULL), `ANALYZE`, `CREATE INDEX CONCURRENTLY`, `REINDEX CONCURRENTLY`, `CREATE STATISTICS`, большинство `ALTER TABLE ... SET (storage param)`, `ALTER TABLE ... VALIDATE CONSTRAINT`, `ALTER TABLE DETACH PARTITION CONCURRENTLY` |
| **SHARE** | `CREATE INDEX` (не concurrent) |
| **SHARE ROW EXCLUSIVE** | `CREATE TRIGGER`, `ALTER TABLE ... ADD FOREIGN KEY` (на **обеих** таблицах: изменяемой и той, на которую ссылаются), некоторые формы `ALTER TABLE` |
| **EXCLUSIVE** | `REFRESH MATERIALIZED VIEW CONCURRENTLY` |
| **ACCESS EXCLUSIVE** | `DROP TABLE`, `TRUNCATE`, `REINDEX`, `CLUSTER`, `VACUUM FULL`, `ALTER TABLE` (большинство форм), `LOCK TABLE` по умолчанию |

### Матрица конфликтов

`X` = конфликт (запрашивающий должен ждать). Пусто = совместимы.

| Удерживается ↓ \ Запрашивается → | ACCESS SHARE | ROW SHARE | ROW EXCL | SHARE UPD EXCL | SHARE | SHARE ROW EXCL | EXCL | ACCESS EXCL |
|---|---|---|---|---|---|---|---|---|
| **ACCESS SHARE** | | | | | | | | **X** |
| **ROW SHARE** | | | | | | | **X** | **X** |
| **ROW EXCLUSIVE** | | | | | **X** | **X** | **X** | **X** |
| **SHARE UPDATE EXCLUSIVE** | | | | **X** | **X** | **X** | **X** | **X** |
| **SHARE** | | | **X** | **X** | | **X** | **X** | **X** |
| **SHARE ROW EXCLUSIVE** | | | **X** | **X** | **X** | **X** | **X** | **X** |
| **EXCLUSIVE** | | **X** | **X** | **X** | **X** | **X** | **X** | **X** |
| **ACCESS EXCLUSIVE** | **X** | **X** | **X** | **X** | **X** | **X** | **X** | **X** |

Три вывода, важных в эксплуатации:

- **ACCESS EXCLUSIVE конфликтует со всем, включая обычный `SELECT`.** Это единственный режим, блокирующий читателей.
- **SHARE UPDATE EXCLUSIVE конфликтует сам с собой** — два `VACUUM`, или `VACUUM` и `CREATE INDEX CONCURRENTLY`, выстраиваются друг за другом на одной таблице.
- **ROW EXCLUSIVE не конфликтует сам с собой** — параллельные писатели никогда не блокируют друг друга на уровне *таблицы*; этим отдельно занимаются блокировки строк.

**Подводный камень:** все блокировки держатся до **конца транзакции** и никогда не освобождаются раньше. `BEGIN; ALTER TABLE t ADD COLUMN x int; <10 минут другой работы>; COMMIT;` держит `ACCESS EXCLUSIVE` на `t` все 10 минут, хотя сам DDL занял 1 мс. Инструменты миграций, оборачивающие весь changeset в одну транзакцию, делают именно это.

---

## Проблема очереди блокировок

Это самый важный эксплуатационный факт о блокировках PostgreSQL.

**Менеджер блокировок PostgreSQL честный и упорядоченный.** Ожидающий запрос блокирует все *более поздние* запросы, конфликтующие с ним, даже если эти поздние запросы были бы совместимы с уже удерживаемой блокировкой.

```
 t=0    Session A: SELECT ... FROM orders;        -> ACCESS SHARE granted
                   (a reporting query, runs 40 min)

 t=5s   Session B: ALTER TABLE orders ADD COLUMN notes text;
                   -> wants ACCESS EXCLUSIVE
                   -> conflicts with A's ACCESS SHARE
                   -> ENTERS THE QUEUE, waits

 t=6s   Session C: SELECT id FROM orders WHERE id = 42;
                   -> wants ACCESS SHARE
                   -> compatible with A!  but NOT with B, which is AHEAD in the queue
                   -> BLOCKED behind B

 t=6s.. Sessions D..Z, the entire connection pool, every query touching `orders`
                   -> all queue behind B


  LOCK QUEUE on `orders`:
  +--------------------------------------------------------------+
  | GRANTED:  A (ACCESS SHARE)                                    |
  | WAITING:  B (ACCESS EXCLUSIVE)  <-- the plug                  |
  |           C (ACCESS SHARE)                                    |
  |           D (ROW EXCLUSIVE)                                   |
  |           ... 300 more ...                                    |
  +--------------------------------------------------------------+
         Nothing moves until A finishes, 40 minutes from now.
```

| Последствие | Подробности |
|---|---|
| **Один медленный запрос + один DDL = полная недоступность таблицы** | По отдельности ни один не вызывает проблем |
| **Исчерпание пула соединений наступает за секунды** | Каждый заблокированный запрос держит соединение. Следом приходит `too many clients already` |
| **DDL выглядит невинно в логе миграции** | Он так и не выполнился; он ждал, а потом deploy упал по таймауту |
| **Отмена DDL мгновенно всё чинит** | Очередь рассасывается, как только вынута «пробка» |

**Средство защиты: `lock_timeout` плюс цикл повторов.**

```sql
-- Никогда не запускайте DDL без этого.
SET lock_timeout = '3s';
ALTER TABLE orders ADD COLUMN notes text;
-- ERROR:  canceling statement due to lock timeout
```

С таймаутом 3 секунды худший случай — 3-секундная задержка остальной нагрузки вместо 40 минут. Затем повторяем:

```sql
DO $$
DECLARE
  attempt int := 0;
  max_attempts int := 50;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      SET LOCAL lock_timeout = '2s';
      ALTER TABLE orders ADD COLUMN notes text;
      RAISE NOTICE 'succeeded on attempt %', attempt;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt >= max_attempts THEN
        RAISE EXCEPTION 'could not acquire lock after % attempts', attempt;
      END IF;
      RAISE NOTICE 'attempt % blocked, retrying', attempt;
      PERFORM pg_sleep(3);
    END;
  END LOOP;
END $$;
```

| Параметр | Роль | Рекомендуется для миграций |
|---|---|---|
| `lock_timeout` | Максимальное время ожидания **блокировки** | `2s`–`5s` |
| `statement_timeout` | Максимальное время на **весь оператор**, включая выполнение | Высокое или `0` для долгих DDL вроде `CREATE INDEX`; **никогда** не сочетайте короткое значение с `CREATE INDEX` |
| `idle_in_transaction_session_timeout` | Убивает сессии, простаивающие внутри транзакции | `60s` глобально; предотвращает сценарий «пробки» с другой стороны |
| `deadlock_timeout` | Через сколько запускается детектор deadlock (также управляет `log_lock_waits`) | `1s` по умолчанию; не трогайте |
| `log_lock_waits` | Логирует любое ожидание дольше `deadlock_timeout` | **`on`** — так вы находите эти инциденты постфактум |

**Подводный камень:** `statement_timeout` действует и на `CREATE INDEX CONCURRENTLY`. Глобальный `statement_timeout = '30s'` из `postgresql.conf` или настроек роли по умолчанию убьёт двухчасовое построение индекса на 30-й секунде, оставив invalid-индекс. В сессиях построения индексов явно задавайте `SET statement_timeout = 0` (а `lock_timeout` — небольшим).

---

## Диагностический запрос дерева блокировок

`pg_blocking_pids(pid)` возвращает массив PID, напрямую блокирующих этот backend — стройте всё на нём, а не на join `pg_locks` с самим собой.

```sql
-- Кто кого блокирует и как долго.
SELECT
  a.pid,
  pg_blocking_pids(a.pid)                  AS blocked_by,
  a.state,
  a.wait_event_type || ':' || a.wait_event AS waiting_on,
  now() - a.query_start                    AS query_age,
  now() - a.xact_start                     AS xact_age,
  a.usename, a.application_name, a.client_addr,
  left(regexp_replace(a.query, '\s+', ' ', 'g'), 100) AS query
FROM pg_stat_activity a
WHERE cardinality(pg_blocking_pids(a.pid)) > 0
   OR a.pid IN (SELECT unnest(pg_blocking_pids(x.pid)) FROM pg_stat_activity x)
ORDER BY xact_age DESC NULLS LAST;
```

```sql
-- Какое отношение, какой режим, выдана блокировка или нет.
SELECT l.pid, l.locktype, l.relation::regclass AS rel, l.mode, l.granted,
       a.state, now() - a.query_start AS age, left(a.query, 60) AS query
FROM pg_locks l
JOIN pg_stat_activity a USING (pid)
WHERE l.relation IS NOT NULL
ORDER BY l.relation, l.granted DESC, age DESC;
```

```sql
-- Корневые блокировщики: сессии, которые блокируют других, но сами никем не заблокированы.
SELECT b.pid, b.state, now() - b.xact_start AS xact_age,
       count(*) AS sessions_blocked,
       left(regexp_replace(b.query, '\s+', ' ', 'g'), 80) AS query
FROM pg_stat_activity a
CROSS JOIN LATERAL unnest(pg_blocking_pids(a.pid)) AS blocker(pid)
JOIN pg_stat_activity b ON b.pid = blocker.pid
WHERE cardinality(pg_blocking_pids(b.pid)) = 0
GROUP BY b.pid, b.state, b.xact_start, b.query
ORDER BY sessions_blocked DESC;
```

**Вмешательство (меняет состояние — сначала подтвердите цель):**

```sql
SELECT pg_cancel_backend(28841);      -- отменить запрос, сохранить сессию. Сначала пробуйте это.
SELECT pg_terminate_backend(28841);   -- убить сессию. Если отмена ничего не даёт.
```

**Подводный камень:** `pg_cancel_backend()` ничего не делает с сессией в состоянии `idle in transaction` — нет выполняющегося запроса, который можно отменить. Убрать её может только `pg_terminate_backend()`. Операторы часто отменяют раз за разом, не видят изменений и решают, что система блокировок сломана.

---

## Справочник безопасности миграций

Подразумевается PostgreSQL 12+, если не указано иное. «Безопасно» означает: берёт блокировку ненадолго и не выполняет перезапись таблицы или полное сканирование, удерживая блокирующую блокировку.

| Операция | Какая блокировка | Безопасно? | Почему / безопасная альтернатива |
|---|---|---|---|
| `ADD COLUMN col type` (nullable, без default) | ACCESS EXCL, мгновенно | **Безопасно** | Только каталог, так было всегда |
| `ADD COLUMN col type DEFAULT <constant>` | ACCESS EXCL, мгновенно | **Безопасно (PG11+)** | PG11 хранит default в `pg_attribute.attmissingval`; существующие строки не трогаются. **PG ≤10: полная перезапись таблицы** |
| `ADD COLUMN col type DEFAULT now()` / `gen_random_uuid()` | ACCESS EXCL, **полная перезапись** | **НЕБЕЗОПАСНО** | Volatile default должен вычисляться для каждой строки. Альтернатива: добавить nullable → backfill пакетами → `SET DEFAULT` → `SET NOT NULL` через CHECK |
| `ADD COLUMN col type NOT NULL` (без default) | ACCESS EXCL | **НЕБЕЗОПАСНО** (падает на непустой таблице) | Добавить nullable, выполнить backfill, затем трюк с CHECK ниже |
| `ADD COLUMN ... GENERATED ALWAYS AS (...) STORED` | ACCESS EXCL, **полная перезапись** | **НЕБЕЗОПАСНО** | Онлайн-альтернативы нет; используйте обычный столбец, поддерживаемый триггером |
| `DROP COLUMN` | ACCESS EXCL, мгновенно | **Безопасно** | Только каталог; столбец помечается удалённым, место освобождается лениво последующими update/VACUUM |
| `ALTER COLUMN TYPE` (например, `int` → `bigint`) | ACCESS EXCL, **полная перезапись + перестроение всех индексов** | **НЕБЕЗОПАСНО** | Классический инцидент. См. безопасную процедуру ниже |
| `ALTER COLUMN TYPE varchar(50)` → `varchar(100)` | ACCESS EXCL, мгновенно | **Безопасно (PG9.2+)** | Расширение лимита varchar или `varchar(n)`→`text` не требует перезаписи |
| `ALTER COLUMN TYPE numeric(10,2)` → `numeric(12,2)` | ACCESS EXCL, мгновенно | **Безопасно** | Только увеличение precision при том же scale |
| `ALTER COLUMN SET DEFAULT` / `DROP DEFAULT` | ACCESS EXCL, мгновенно | **Безопасно** | Только каталог |
| `ALTER COLUMN DROP NOT NULL` | ACCESS EXCL, мгновенно | **Безопасно** | Только каталог |
| `ALTER COLUMN SET NOT NULL` | ACCESS EXCL + **полное сканирование таблицы под этой блокировкой** | **НЕБЕЗОПАСНО** на больших таблицах | **PG12+:** добавьте `CHECK (col IS NOT NULL) NOT VALID`, `VALIDATE`, затем `SET NOT NULL` — планировщик доказывает это по провалидированному CHECK и пропускает сканирование |
| `ADD CONSTRAINT ... CHECK (...)` | ACCESS EXCL + **полное сканирование** | **НЕБЕЗОПАСНО** | В два шага: `ADD CONSTRAINT ... NOT VALID` (мгновенно), затем `VALIDATE CONSTRAINT` (SHARE UPDATE EXCL, сканирует, не блокируя запись) |
| `ADD CONSTRAINT ... FOREIGN KEY` | SHARE ROW EXCL на дочерней **и** родительской (запись блокируется, чтение нет) + полное сканирование | **НЕБЕЗОПАСНО** | Те же два шага: `NOT VALID`, затем `VALIDATE CONSTRAINT` |
| `ADD CONSTRAINT ... UNIQUE` / `PRIMARY KEY` | ACCESS EXCL + строит индекс | **НЕБЕЗОПАСНО** | `CREATE UNIQUE INDEX CONCURRENTLY idx; ALTER TABLE t ADD CONSTRAINT c UNIQUE USING INDEX idx;` — второй шаг мгновенный |
| `VALIDATE CONSTRAINT` | SHARE UPDATE EXCL | **Безопасно** | Полное сканирование, но читатели *и писатели* продолжают работать |
| `CREATE INDEX` | **SHARE** — блокирует всю запись на время построения | **НЕБЕЗОПАСНО** | `CREATE INDEX CONCURRENTLY` |
| `CREATE INDEX CONCURRENTLY` | SHARE UPDATE EXCL | **Безопасно** | 2 сканирования таблицы + ожидание всех более старых транзакций. Нельзя выполнять в блоке транзакции. При сбое может оставить invalid-индекс |
| `DROP INDEX` | ACCESS EXCL, мгновенно | В основном безопасно | `DROP INDEX CONCURRENTLY` избегает даже этой короткой блокировки |
| `REINDEX INDEX` | ACCESS EXCL на всё время | **НЕБЕЗОПАСНО** | `REINDEX INDEX CONCURRENTLY` (PG12+) |
| `RENAME TABLE` / `RENAME COLUMN` | ACCESS EXCL, мгновенно | **Блокировка безопасна, deploy НЕБЕЗОПАСЕН** | Блокировка мгновенная; проблема в коде приложения, ссылающемся на старое имя. Используйте expand/contract |
| `ALTER TABLE ... SET (fillfactor = n)` | SHARE UPDATE EXCL | **Безопасно** | Влияет только на будущие страницы до перезаписи |
| `ALTER TABLE ... SET LOGGED / UNLOGGED` | ACCESS EXCL, **полная перезапись** | **НЕБЕЗОПАСНО** | |
| `CLUSTER` / `VACUUM FULL` | ACCESS EXCL, полная перезапись | **НЕБЕЗОПАСНО** | `pg_repack` |
| `TRUNCATE` | ACCESS EXCL, мгновенно | Блокировка безопасна, операция разрушительна | Всё же кратковременно блокирует читателей |
| `ATTACH PARTITION` | SHARE UPDATE EXCL на родителе (PG12+) + сканирование новой партиции | В основном безопасно | Сначала добавьте на партицию соответствующий `CHECK ... NOT VALID` + `VALIDATE`, чтобы пропустить сканирование |
| `DETACH PARTITION CONCURRENTLY` | SHARE UPDATE EXCL (PG14+) | **Безопасно** | Обычный `DETACH` берёт ACCESS EXCL |
| `CREATE TRIGGER` | SHARE ROW EXCLUSIVE | Блокирует запись, но не чтение | Кратко; приемлемо с `lock_timeout` |
| `ADD COLUMN` на таблице с множеством наследников/партиций | ACCESS EXCL на **каждой** партиции | **НЕБЕЗОПАСНО на масштабе** | Блокировки берутся на все партиции в одной транзакции; при 500 партициях это долгая и широкая блокировка |

**Подводный камень:** «безопасно» в этой таблице означает безопасно по *блокировкам*. `DROP COLUMN` безопасен по блокировкам и всё равно ломает каждый экземпляр приложения, который ещё выполняет `SELECT col FROM t`. Безопасность блокировок и безопасность deploy ортогональны; обе требуют паттерна expand/contract.

---

## Безопасные паттерны

### `SET NOT NULL` без блокирующего сканирования (PG12+)

```sql
-- 1. Мгновенно: фиксирует constraint без валидации.
ALTER TABLE orders ADD CONSTRAINT orders_tenant_id_not_null
  CHECK (tenant_id IS NOT NULL) NOT VALID;

-- 2. SHARE UPDATE EXCLUSIVE: сканирует таблицу, читатели и писатели продолжают работать.
ALTER TABLE orders VALIDATE CONSTRAINT orders_tenant_id_not_null;

-- 3. Мгновенно: планировщик доказывает NOT NULL по провалидированному CHECK, без сканирования.
SET lock_timeout = '3s';
ALTER TABLE orders ALTER COLUMN tenant_id SET NOT NULL;

-- 4. Необязательно: CHECK теперь избыточен.
ALTER TABLE orders DROP CONSTRAINT orders_tenant_id_not_null;
```

### `int` → `bigint` на живой таблице (перезапись через expand/contract)

```sql
-- 1. Новый столбец, nullable, без default. Мгновенно.
ALTER TABLE events ADD COLUMN id_new bigint;

-- 2. Держим его синхронным для новых/изменённых строк.
CREATE OR REPLACE FUNCTION events_sync_id_new() RETURNS trigger
LANGUAGE plpgsql AS $$ BEGIN NEW.id_new := NEW.id; RETURN NEW; END $$;

CREATE TRIGGER trg_events_sync_id_new
  BEFORE INSERT OR UPDATE ON events
  FOR EACH ROW EXECUTE FUNCTION events_sync_id_new();

-- 3. Backfill ограниченными пакетами с commit каждого.
DO $$
DECLARE rows_done int;
BEGIN
  LOOP
    UPDATE events SET id_new = id
    WHERE id IN (SELECT id FROM events WHERE id_new IS NULL LIMIT 10000);
    GET DIAGNOSTICS rows_done = ROW_COUNT;
    EXIT WHEN rows_done = 0;
    COMMIT;                      -- PG11+ разрешает COMMIT внутри блока DO
    PERFORM pg_sleep(0.05);      -- даём передышку autovacuum и репликам
  END LOOP;
END $$;

-- 4. Constraints и индекс, всё онлайн.
ALTER TABLE events ADD CONSTRAINT events_id_new_nn CHECK (id_new IS NOT NULL) NOT VALID;
ALTER TABLE events VALIDATE CONSTRAINT events_id_new_nn;
CREATE UNIQUE INDEX CONCURRENTLY events_pkey_new ON events (id_new);

-- 5. Подмена: одна короткая транзакция с lock timeout.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE events ALTER COLUMN id_new SET NOT NULL;
ALTER TABLE events DROP CONSTRAINT events_pkey;
ALTER TABLE events ADD CONSTRAINT events_pkey PRIMARY KEY USING INDEX events_pkey_new;
ALTER TABLE events RENAME COLUMN id TO id_old;
ALTER TABLE events RENAME COLUMN id_new TO id;
-- Default остаётся на старой колонке: перенесите его (показан serial).
ALTER TABLE events ALTER COLUMN id_old DROP DEFAULT, ALTER COLUMN id_old DROP NOT NULL;
ALTER SEQUENCE events_id_seq AS bigint OWNED BY events.id;
ALTER TABLE events ALTER COLUMN id SET DEFAULT nextval('events_id_seq');
-- Для identity-колонки: DROP IDENTITY и DROP NOT NULL на id_old, затем
-- ADD GENERATED BY DEFAULT AS IDENTITY на id и setval() выше max(id).
DROP TRIGGER trg_events_sync_id_new ON events;
COMMIT;

-- 6. Позже, когда подтверждено, что приложение здорово:
ALTER TABLE events DROP COLUMN id_old;
```

### Expand/contract для переименования

| Фаза | База данных | Приложение |
|---|---|---|
| **Expand** | `ADD COLUMN new_name`; триггер синхронизирует `old_name` ↔ `new_name` | Выкатить код, пишущий в оба, читающий `old_name` |
| **Migrate** | Backfill `new_name` пакетами | — |
| **Switch** | — | Выкатить код, читающий `new_name`, по-прежнему пишущий в оба |
| **Contract** | Удалить триггер, `DROP COLUMN old_name` | Выкатить код, использующий только `new_name` |

**Подводный камень:** цикл backfill выше обязан делать `COMMIT` после каждого пакета. Один `UPDATE events SET id_new = id` на таблице в 400 млн строк держит `ROW EXCLUSIVE` часами, генерирует сотни ГБ WAL в одной транзакции, удерживает горизонт xmin (блокируя VACUUM во всём кластере) и не может быть отменён без полного rollback, который занимает почти столько же. Пакетные commit — не прихоть.

---

## Разобранный пример: `ALTER TABLE` кладёт Payments API

**Окружение:** PostgreSQL 15, база `payments`, таблица `transactions` (218 ГБ, 1,4 млрд строк), PgBouncer в transaction mode с `max_client_conn = 4000`, `default_pool_size = 80`, PostgreSQL `max_connections = 200`.

**Deploy в 14:02 Asia/Manila** запускает миграцию Flyway:

```sql
ALTER TABLE transactions ADD COLUMN settlement_ref text;
```

### 14:02:41 — симптомы

- p99 API вырастает с 24 мс до таймаута (30 с) на **всех** эндпоинтах, затрагивающих `transactions`.
- PgBouncer `SHOW POOLS` показывает `cl_waiting = 3817`, `sv_active = 80`.
- CPU на хосте базы: **4%**. I/O wait: **0.1%**. База ничего не делает.
- Алертов на медленные запросы нет — запросы так и не *стартуют*.

> База с 4% CPU при полностью вставшем приложении — это сигнатура конкуренции за блокировки, а не исчерпания ресурсов. Одно это наблюдение должно сразу направить расследование.

### 14:04:12 — дерево блокировок

```sql
SELECT a.pid, pg_blocking_pids(a.pid) AS blocked_by, a.state,
       a.wait_event_type || ':' || a.wait_event AS waiting,
       now() - a.xact_start AS xact_age,
       left(regexp_replace(a.query,'\s+',' ','g'), 70) AS query
FROM pg_stat_activity a
WHERE a.datname = 'payments' AND a.backend_type = 'client backend'
ORDER BY xact_age DESC NULLS LAST LIMIT 10;
```

```
  pid  | blocked_by | state  |    waiting     |    xact_age     |                query
-------+------------+--------+----------------+-----------------+--------------------------------------
 18422 | {}         | active |                | 00:52:17.882104 | SELECT t.merchant_id, sum(t.amount) F
 31904 | {18422}    | active | Lock:relation  | 00:01:31.004112 | ALTER TABLE transactions ADD COLUMN s
 32011 | {31904}    | active | Lock:relation  | 00:01:29.771203 | SELECT * FROM transactions WHERE id =
 32014 | {31904}    | active | Lock:relation  | 00:01:29.664881 | SELECT * FROM transactions WHERE id =
 32019 | {31904}    | active | Lock:relation  | 00:01:29.441028 | INSERT INTO transactions (id, amount,
 32022 | {31904}    | active | Lock:relation  | 00:01:28.998712 | SELECT status FROM transactions WHERE
 ...   (194 more rows, all blocked_by {31904})
```

```sql
SELECT l.pid, l.mode, l.granted, l.relation::regclass
FROM pg_locks l WHERE l.relation = 'transactions'::regclass
ORDER BY l.granted DESC, l.pid;
```

```
  pid  |        mode         | granted |   relation
-------+---------------------+---------+--------------
 18422 | AccessShareLock     | t       | transactions    <- the root blocker
 31904 | AccessExclusiveLock | f       | transactions    <- the plug
 32011 | AccessShareLock     | f       | transactions
 32014 | AccessShareLock     | f       | transactions
 ... 194 more, all granted = f
```

**CONFIRMED.** Цепочка в точности соответствует сценарию очереди:

```
  18422  monthly merchant settlement report, started 13:12, ACCESS SHARE, GRANTED
     ^
  31904  the migration, ACCESS EXCLUSIVE, WAITING  <-- blocks everything behind it
     ^
  196 application queries, ACCESS SHARE / ROW EXCLUSIVE, all WAITING
     ^
  3817 PgBouncer clients queued behind those 196 server connections
```

- Сессия 18422 была бы совместима с каждым из 196 заблокированных запросов.
- Сама миграция выполнилась бы **меньше чем за миллисекунду** — `ADD COLUMN` без default на PG15 затрагивает только каталог.
- Инцидент целиком вызван *порядком в очереди*, а не объёмом работы.

### 14:05:03 — устранение

```sql
-- Вынимаем «пробку». 196 запросов за ней рассасываются немедленно.
SELECT pg_cancel_backend(31904);
```

```
-- 14:05:04  cl_waiting: 3817 -> 112
-- 14:05:06  cl_waiting: 0, API p99 back to 26 ms
```

Общая длительность простоя: **2 минуты 23 секунды**. Отчёт (18422) оставили работать; он сам завершился в 14:19.

### Переписанная миграция

```sql
-- Flyway: V0042__add_settlement_ref.sql
-- Запускать ВНЕ транзакции (flyway: executeInTransaction=false), чтобы каждый
-- повтор чисто освобождал блокировки и никакой другой DDL не делил окно блокировки.

DO $$
DECLARE attempt int := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      SET LOCAL lock_timeout = '2s';
      -- statement_timeout, заданный здесь, это не ограничит: таймер стартует вместе с DO.
      ALTER TABLE transactions ADD COLUMN settlement_ref text;
      RAISE NOTICE 'applied on attempt %', attempt;
      EXIT;
    EXCEPTION
      WHEN lock_not_available THEN
        IF attempt >= 40 THEN
          RAISE EXCEPTION 'could not acquire ACCESS EXCLUSIVE on transactions after % attempts; '
                          'a long-running transaction is holding it', attempt;
        END IF;
        PERFORM pg_sleep(5);
      WHEN duplicate_column THEN
        RAISE NOTICE 'column already exists, nothing to do';
        EXIT;
    END;
  END LOOP;
END $$;
```

С `lock_timeout = '2s'` худший случай на попытку — 2-секундная задержка таблицы. За 40 попыток, растянутых примерно на 4 минуты, приложение видит 2-секундные всплески latency вместо полного простоя, а миграция либо проходит в промежутке между долгими запросами, либо громко падает с понятным, пригодным для действий сообщением.

### Добавленные превентивные меры

```sql
-- 1. Никто не должен простаивать в транзакции, удерживая блокировки.
ALTER SYSTEM SET idle_in_transaction_session_timeout = '60s';

-- 2. Отчётные нагрузки получают жёсткий потолок и направляются на реплику.
ALTER ROLE reporting SET statement_timeout = '300s';
ALTER ROLE reporting SET default_transaction_read_only = on;

-- 3. Чтобы в следующий раз такие инциденты были видны в логе.
ALTER SYSTEM SET log_lock_waits = on;
ALTER SYSTEM SET deadlock_timeout = '1s';
ALTER SYSTEM SET log_min_duration_statement = '1s';

SELECT pg_reload_conf();
```

```yaml
# 4. CI-гейт: валить пайплайн на незащищённом DDL.
#    squawk (https://squawkhq.com) проверяет SQL миграций ровно на эти паттерны.
migration-lint:
  script:
    - squawk --exclude=prefer-text-field db/migrations/*.sql
  rules:
    - changes: [db/migrations/**]
```

| Метрика | Этот инцидент | С переписанной миграцией |
|---|---|---|
| Максимальная задержка таблицы | 143 с | 2 с на попытку |
| Заблокированные запросы приложения | 196 (все) | ≤ нескольких на попытку |
| Пик клиентов в очереди PgBouncer | 3,817 | < 50 |
| Неуспешные запросы API | ~41,000 | 0 |
| Исход миграции | Отменена, перезапущена вручную в 22:00 | Применена в 14:06, попытка 3 |

> **Ключевая мысль:** исправлением было не «запускать миграции ночью» и не «ускорить отчёт». И то и другое полезно, но ненадёжно — рано или поздно какая-нибудь долгая транзакция всегда найдётся. `lock_timeout` — единственный контроль, который делает *худший случай* ограниченным, и это одна строка.

> **Подводный камень:** `lock_timeout` защищает от *ожидания* DDL — но не от DDL, который получает блокировку мгновенно, а затем долго держит её, выполняя реальную работу.
>
> | Категория DDL | Пример | Мера контроля |
> |---|---|---|
> | Ждёт блокировку | Любой DDL в очереди за долгой транзакцией | `lock_timeout` ограничивает ожидание |
> | Держит блокировку во время работы | `ALTER COLUMN TYPE` на таблице 200 ГБ захватывает `ACCESS EXCLUSIVE` за микросекунды и держит 90 минут, пока переписывает | Не запускайте — используйте процедуру expand/contract выше |
>
> Прежде чем планировать оператор, знайте, к какой категории он относится.

---

## Перекрёстные ссылки

- `index-internals-btree-gin-brin.deep-dive.md` — механика `CREATE INDEX CONCURRENTLY` и последствия в виде invalid-индекса.
- `mvcc-and-vacuum-internals.deep-dive.md` — почему пакетный backfill важен для горизонта xmin; `SHARE UPDATE EXCLUSIVE` и VACUUM.
- `postgresql-troubleshooting-playbook.deep-dive.md` — статьи о симптомах: цепочка блокировок и idle-in-transaction.
- `../../12-databases-storage/deep-dives/connection-pooling-internals.deep-dive.md` — почему очередь блокировок так быстро превращается в инцидент с исчерпанием пула.
