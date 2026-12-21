# Deep Dive: PostgreSQL Troubleshooting Playbook

Справочник по инцидентам, построенный от симптомов. Каждая запись: симптом → что он означает → точные команды → вероятные причины → решение.

Формат повторяет `../../06-kubernetes/deep-dives/kubernetes-troubleshooting.deep-dive.md` — сначала определите *уровень*, и только потом хватайтесь за команды.

---

## Схема триажа

```
                      "The database is slow / down"
                                  |
                    +-------------+-------------+
                    | Can you connect at all?   |
                    +------+--------------+-----+
                           | NO           | YES
                           v              v
            +--------------------+   +--------------------------------+
            | FATAL message?     |   | Is CPU high?                   |
            | - too many clients |   +---+------------------------+---+
            | - no space left    |       | YES                    | NO
            | - not accepting    |       v                        v
            |   commands (XID)   |  +-----------+      +---------------------------+
            | - auth failed      |  | Section 3 |      | Is I/O wait high?         |
            +---------+----------+  | high CPU  |      +----+-----------------+----+
                      |             +-----------+           | YES             | NO
          +-----------+-----------+                         v                 v
          v           v           v                  +-----------+   +------------------+
      Section 1   Section 6   Section 8             | Section 4 |   | Anything WAITING? |
      conn        disk full   XID wraparound        | high I/O  |   | pg_stat_activity  |
      exhaustion                                    +-----------+   | wait_event_type   |
                                                                    +---+----------+---+
                                                                        | Lock     | none
                                                                        v          v
                                                                 +-----------+ +-----------+
                                                                 | Section 9 | | Section 2 |
                                                                 | blocking  | | plan /    |
                                                                 | chains    | | stats     |
                                                                 +-----------+ +-----------+

  Always in parallel:  is this host-level?  ->  df -h, free -g, dmesg -T | tail,
                                                iostat -x 1, systemctl status postgresql
```

---

## Первые 5 запросов при любом инциденте PostgreSQL

Запускайте их по порядку, каждый раз, до того как строить гипотезу. Занесите их в `~/.psqlrc` как `\set`-сокращения.

```sql
-- 1. КТО ЧТО ДЕЛАЕТ И КТО ЗАБЛОКИРОВАН
SELECT pid, usename, application_name, client_addr, state,
       wait_event_type || ':' || wait_event        AS waiting_on,
       now() - xact_start                          AS xact_age,
       now() - query_start                         AS query_age,
       now() - state_change                        AS state_age,
       pg_blocking_pids(pid)                       AS blocked_by,
       left(regexp_replace(query, '\s+', ' ', 'g'), 80) AS query
FROM pg_stat_activity
WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()
ORDER BY xact_age DESC NULLS LAST
LIMIT 30;
```

```sql
-- 2. БЮДЖЕТ СОЕДИНЕНИЙ
SELECT count(*) AS total,
       count(*) FILTER (WHERE state = 'active')              AS active,
       count(*) FILTER (WHERE state = 'idle')                AS idle,
       count(*) FILTER (WHERE state = 'idle in transaction') AS idle_in_txn,
       count(*) FILTER (WHERE state = 'idle in transaction (aborted)') AS idle_aborted,
       count(*) FILTER (WHERE wait_event_type = 'Lock')      AS lock_waiting,
       current_setting('max_connections')::int               AS max_conn
FROM pg_stat_activity WHERE backend_type = 'client backend';
```

```sql
-- 3. ДАВЛЕНИЕ НА ДИСК И WAL
SELECT pg_size_pretty(sum(size)) AS pg_wal_size, count(*) AS segments FROM pg_ls_waldir();
SELECT slot_name, slot_type, active, wal_status,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained
FROM pg_replication_slots;
SELECT archived_count, failed_count, last_archived_time, last_failed_wal,
       now() - last_archived_time AS since_archive
FROM pg_stat_archiver;
```

```sql
-- 4. ГОРИЗОНТ XID (тот самый, что переводит базу в read-only)
SELECT datname, age(datfrozenxid) AS xid_age,
       round(100.0*age(datfrozenxid)/2147483648, 1) AS pct_to_wraparound
FROM pg_database ORDER BY xid_age DESC LIMIT 5;
```

```sql
-- 5. ГЛАВНЫЕ ПОТРЕБИТЕЛИ ПРЯМО СЕЙЧАС
SELECT round(total_exec_time::numeric/1000,1) AS total_sec, calls,
       round(mean_exec_time::numeric,2) AS mean_ms,
       round(stddev_exec_time::numeric,2) AS sd_ms,
       substr(regexp_replace(query,'\s+',' ','g'),1,70) AS query
FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 10;
```

Сторона хоста, во втором терминале:

```bash
df -h /var/lib/postgresql /var/lib/postgresql/*/main/pg_wal
free -g
iostat -x 1 5
dmesg -T | grep -iE 'oom|killed process|blocked for more than'
tail -200 /var/log/postgresql/postgresql-*-main.log
```

**Подводный камень:** `pg_stat_activity.query` для сессии в состоянии `idle` показывает *последний* запрос, а не выполняющийся. Читать это как «что эта сессия делает сейчас» — самая частая ошибка интерпретации самого используемого view. Всегда читайте рядом `state` и `state_change`.

---

## 1. Исчерпание соединений — "too many clients already"

```
FATAL:  sorry, too many clients already
FATAL:  remaining connection slots are reserved for non-replication superuser connections
```

**Что это значит:** достигнут `max_connections`. Обратите внимание на второе сообщение — именно благодаря `superuser_reserved_connections` (по умолчанию 3) вы всё ещё можете зайти суперпользователем, когда приложения уже не могут.

```sql
-- Откуда приходят соединения?
SELECT usename, application_name, client_addr, state, count(*)
FROM pg_stat_activity
GROUP BY 1,2,3,4 ORDER BY count(*) DESC LIMIT 20;

-- Распределение возраста idle-сессий
SELECT state, count(*),
       max(now() - state_change) AS oldest,
       percentile_cont(0.5) WITHIN GROUP (ORDER BY now() - state_change) AS median_age
FROM pg_stat_activity WHERE backend_type='client backend' GROUP BY state;
```

| Причина | Отличительный признак | Решение |
|---|---|---|
| **Нет connection pooler** | Сотни `idle`-сессий с множества разных `client_addr` | Развернуть PgBouncer в transaction mode |
| **Пул по размеру больше, чем выдерживает БД** | `sum(pool_size)` по всем экземплярам приложения > `max_connections` | Рассчитать размер пула: `(cores × 2) + effective_spindles`, обычно 20–100 |
| **Утечка соединений** | Число `idle` монотонно растёт и никогда не падает | Исправить приложение; временная мера — `idle_session_timeout` (PG14+) |
| **Затор на блокировках** | Много сессий `active` с `wait_event_type = 'Lock'` | → Раздел 9. **Соединения — это симптом, а не причина** |
| **Шквал медленных запросов** | Много `active` с большим `query_age` | → Раздел 2/3 |
| **Утечка `idle in transaction`** | Высокое значение `idle_in_txn` | → Раздел 10 |

```sql
-- Триаж: завершить idle-сессии старше 10 минут (изменяющая операция; сначала проверьте список).
SELECT pid, usename, application_name, now()-state_change AS idle_for
FROM pg_stat_activity
WHERE state = 'idle' AND state_change < now() - interval '10 min'
  AND backend_type = 'client backend';
-- затем для каждого проверенного pid:
-- SELECT pg_terminate_backend(<pid>);
```

```sql
-- Постоянные меры контроля
ALTER SYSTEM SET idle_in_transaction_session_timeout = '60s';
ALTER SYSTEM SET idle_session_timeout = '30min';        -- PG14+
ALTER SYSTEM SET tcp_keepalives_idle = 60;              -- убирать мёртвые TCP-пиры
ALTER SYSTEM SET tcp_keepalives_interval = 10;
ALTER SYSTEM SET tcp_keepalives_count = 6;
SELECT pg_reload_conf();
```

**Подводный камень:** поднимать `max_connections` — почти всегда неверное исправление. Каждый backend — это процесс стоимостью ~5–10 МБ плюс его выделения `work_mem`, а структуры PostgreSQL в shared memory (lock table, proc array, buffer partitions) растут вместе с этим параметром. Переход с 200 на 1000 обычно *снижает* пропускную способность и повышает риск по памяти. См. `../../12-databases-storage/deep-dives/connection-pooling-internals.deep-dive.md`.

---

## 2. Запрос внезапно стал медленным

**Что это значит:** изменился план — почти всегда потому, что изменилась статистика, объём данных пересёк порог стоимости или был выбран чувствительный к параметрам generic plan.

```sql
-- Это один запрос или вообще всё?
SELECT queryid, calls, round(mean_exec_time::numeric,2) AS mean_ms,
       round(stddev_exec_time::numeric,2) AS sd_ms, rows/NULLIF(calls,0) AS rows_per_call,
       substr(regexp_replace(query,'\s+',' ','g'),1,70) AS query
FROM pg_stat_statements ORDER BY mean_exec_time DESC LIMIT 15;

-- Когда эту таблицу последний раз анализировали и сколько с тех пор изменилось?
SELECT relname, n_live_tup, n_dead_tup, n_mod_since_analyze,
       last_analyze, last_autoanalyze, last_autovacuum
FROM pg_stat_user_tables WHERE relname = 'orders';
```

```sql
-- Получить реальный план с реальными параметрами
EXPLAIN (ANALYZE, BUFFERS, SETTINGS, VERBOSE) <the query>;
```

| Причина | Признак | Решение |
|---|---|---|
| **Устаревшая статистика** | Большой `n_mod_since_analyze`; оценка и факт по строкам различаются более чем в 10× | `ANALYZE <table>;` и снизить `autovacuum_analyze_scale_factor` для этой таблицы |
| **Коррелированные столбцы** | Оценки неверны даже сразу после ANALYZE | `CREATE STATISTICS ... (dependencies, ndistinct) ON a, b FROM t; ANALYZE t;` |
| **Пересечён порог стоимости** | Таблица выросла; planner переключился с index scan на seq scan | Проверить `random_page_cost` / `effective_cache_size` → `postgresql-performance-tuning.deep-dive.md` |
| **Generic plan для prepared statement** | Первые 5 выполнений быстрые, дальше медленно | `SET plan_cache_mode = 'force_custom_plan';` (PG12+) |
| **Индекс стал invalid или раздулся** | `pg_index.indisvalid = false` или низкий `avg_leaf_density` | → Раздел 13 / `REINDEX CONCURRENTLY` |
| **Перекошенное значение параметра** | Большой `stddev_exec_time` относительно `mean_exec_time` | Partial-индексы или `plan_cache_mode` |
| **Слишком низкий statistics target** | Много различных значений, плохая гистограмма | `ALTER TABLE t ALTER COLUMN c SET STATISTICS 1000; ANALYZE t;` |

**Подводный камень:** `pg_stat_statements` усредняет по всем значениям параметров нормализованного запроса. Запрос, у которого `mean_exec_time` удвоился, на деле может не измениться для 99% вызовов — просто появилось новое редкое катастрофическое значение параметра. Сравнивайте `stddev_exec_time` в окнах «до» и «после», а не только среднее. Подробный разбор чтения планов — в `../../12-databases-storage/deep-dives/query-optimization-and-explain-plans.deep-dive.md`.

---

## 3. Высокая загрузка CPU

```bash
top -c -b -n1 | head -25
# сопоставить pid в ОС с backend:
ps -o pid,pcpu,etime,cmd -p <pid>
```

```sql
-- Активные запросы, отсортированные по времени выполнения
SELECT pid, now()-query_start AS run_time, state, wait_event_type, wait_event,
       backend_type, left(regexp_replace(query,'\s+',' ','g'),90) AS query
FROM pg_stat_activity
WHERE state = 'active' AND backend_type = 'client backend'
ORDER BY query_start LIMIT 20;

-- Расползание parallel worker
SELECT backend_type, count(*) FROM pg_stat_activity GROUP BY 1;
```

| Причина | Признак | Решение |
|---|---|---|
| **Seq scan из-за плохих планов** | `pg_stat_user_tables.seq_scan` растёт на больших таблицах | Исправить статистику / `random_page_cost`; добавить индекс |
| **Шторм parallel worker** | Число `backend_type = 'parallel worker'` ≈ `max_parallel_workers` | Снизить `max_parallel_workers_per_gather` |
| **JIT-компиляция** | `EXPLAIN ANALYZE` показывает большой `JIT: Timing` на коротких запросах | `jit = off` для OLTP-роли |
| **Конкуренция за spinlock / LWLock** | `wait_event_type = 'LWLock'`, например `BufferMapping`, `WALWrite` | Снизить конкурентность; проверить размер `shared_buffers` |
| **Множество крошечных запросов (N+1)** | Верхняя запись `pg_stat_statements` по `calls`, среднее меньше миллисекунды | Исправить паттерн запросов приложения; объединять в batch |
| **Autovacuum на полном ходу** | `backend_type = 'autovacuum worker'`, часто после `cost_delay = 0` | Ожидаемо при наверстывании; проверить, что есть прогресс |
| **Hash-агрегаты со spill и повторным чтением** | Высокий CPU + высокий `temp_blks_written` | Поднять `work_mem` для этой роли |

```sql
-- Какие wait events доминируют прямо сейчас (многократная выборка — «профайлер для бедных»)
SELECT coalesce(wait_event_type,'CPU') AS wait_type, coalesce(wait_event,'running') AS event,
       count(*)
FROM pg_stat_activity WHERE state='active' AND backend_type='client backend'
GROUP BY 1,2 ORDER BY 3 DESC;
```

**Подводный камень:** `wait_event_type IS NULL` у активного backend означает, что он **на CPU**, а не что он простаивает. Снимок, где много строк с NULL в wait events, — это подпись насыщения CPU, и его легко прочитать неверно: «никто ничего не ждёт, значит, всё в порядке».

---

## 4. Высокий I/O Wait

```bash
iostat -x 1 5          # %util, await, r/s, w/s, aqu-sz
vmstat 1 5             # колонка wa
pidstat -d 1 5         # I/O по процессам
```

```sql
-- Какие relation порождают физические чтения?
SELECT schemaname, relname, heap_blks_read, heap_blks_hit,
       round(100.0*heap_blks_hit/NULLIF(heap_blks_hit+heap_blks_read,0),1) AS hit_pct,
       idx_blks_read, seq_scan, seq_tup_read
FROM pg_statio_user_tables JOIN pg_stat_user_tables USING (relid)
ORDER BY heap_blks_read DESC LIMIT 15;

-- Штормы записи, вызванные checkpoint (PG16 и старше; PG17+: pg_stat_checkpointer и pg_stat_io)
SELECT checkpoints_timed, checkpoints_req,
       checkpoint_write_time, checkpoint_sync_time,
       buffers_checkpoint, buffers_clean, buffers_backend, buffers_backend_fsync
FROM pg_stat_bgwriter;
```

| Причина | Признак | Решение |
|---|---|---|
| **Checkpoint-штормы** | `checkpoints_req >> checkpoints_timed`; всплески каждые N минут | Поднять `max_wal_size`, `checkpoint_timeout` → `wal-checkpoints-and-durability.deep-dive.md` |
| **Слишком маленький `shared_buffers`** | Cache hit ratio < 95% на OLTP-нагрузке | Поднять до 25% RAM |
| **Spill во временные файлы** | Растёт `pg_stat_database.temp_bytes` | Поднять `work_mem` для роли-виновника |
| **Sequential scan по большим таблицам** | Высокий `seq_tup_read` | Индекс или исправление модели стоимости planner |
| **Bloat раздувает working set** | Размер таблицы >> объёма живых данных | → Раздел 7 |
| **I/O от autovacuum** | Во время всплеска активен `pg_stat_progress_vacuum` | Притормозить через `autovacuum_vacuum_cost_delay` или смириться |
| **Throttling облачного тома** | Всплески `await` при низких IOPS; исчерпан burst balance | Проверить burst credits EBS / provisioned IOPS у gp3 |
| **Stall из-за компакции THP** | `dmesg` показывает `khugepaged`; всплески latency без причины в БД | Отключить transparent hugepages |

**Подводный камень:** на EBS gp2 и burstable-инстансах I/O wait может появиться, когда база не делает ничего необычного — burst balance закончился несколько часов назад, и том молча опустился до baseline IOPS. Проверьте метрику burst/credit облачного тома до того, как вообще разбираться с базой.

---

## 5. Растёт replication lag

```sql
-- На primary
SELECT application_name, client_addr, state, sync_state,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), sent_lsn))   AS send_behind,
       pg_size_pretty(pg_wal_lsn_diff(sent_lsn, replay_lsn))             AS replay_behind,
       write_lag, flush_lag, replay_lag
FROM pg_stat_replication;

-- На standby
SELECT pg_is_in_recovery(),
       now() - pg_last_xact_replay_timestamp() AS time_lag,
       pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn(),
       pg_size_pretty(pg_wal_lsn_diff(pg_last_wal_receive_lsn(),
                                      pg_last_wal_replay_lsn())) AS unreplayed;
```

> **Ключевое различие:** `receive_lsn` ≫ `replay_lsn` означает, что узкое место — **replay** (сторона standby). Отставание `sent_lsn` от `pg_current_wal_lsn()` означает, что узкое место — **сеть или walsender** (сторона primary/транспорта). Исправляются они совершенно по-разному.

| Причина | Признак | Решение |
|---|---|---|
| **Конфликт replay / пауза** | Растёт `unreplayed`, на standby идёт долгий запрос | Снизить `max_standby_streaming_delay` или задать `statement_timeout` для роли на standby |
| **Слишком медленный диск standby** | `iostat` на standby в насыщении; однопоточный redo упёрся в потолок | Более быстрое хранилище; `recovery_prefetch = try` (PG15+) |
| **Насыщение сети** | `send_behind` большой, `replay_behind` ≈ 0 | Проверить пропускную способность; `wal_compression = lz4` |
| **Всплеск скорости генерации WAL на primary** | Bulk-задача/backfill; WAL/с в 10× выше нормы | Разбить задачу на batch; ограничить скорость |
| **Standby перезапустился и догоняет** | Lag устойчиво падает | Ждать |
| **Задан `recovery_min_apply_delay`** | Lag в точности равен настроенному значению | Так и задумано (delayed standby) |
| **Вместо этого конфликты отменяют запросы** | Растут счётчики `pg_stat_database_conflicts` | Выбрать свой компромисс → `postgresql-replication-and-failover.deep-dive.md` |

```sql
-- Действительно ли replay на паузе?
SELECT pg_is_wal_replay_paused();
SELECT pg_wal_replay_resume();   -- если кто-то поставил на паузу вручную

-- Чего ждёт startup process?
SELECT pid, backend_type, wait_event_type, wait_event, state
FROM pg_stat_activity WHERE backend_type = 'startup';
```

**Подводный камень:** `replay_lag` на **простаивающем** primary не растёт: когда standby всё воспроизвёл, колонка недолго показывает последнее измеренное значение, а затем `NULL`. Растёт при простое `now() - pg_last_xact_replay_timestamp()` на standby, потому что воспроизводить нечего. Алертите по разнице LSN в байтах, а `NULL` в lag считайте «свежего измерения нет», иначе вас будут будить тихими ночами.

---

## 6. Заполнение диска — различаем две причины

```bash
df -h
du -sh /var/lib/postgresql/*/main/* | sort -h | tail
```

```sql
SELECT pg_size_pretty(sum(size)) AS pg_wal, count(*) AS segments FROM pg_ls_waldir();
SELECT count(*) AS ready_to_archive
FROM pg_ls_dir('pg_wal/archive_status') f WHERE f LIKE '%.ready';
```

**Две причины выглядят в `df` одинаково, и их необходимо различить:**

| | **Сбой `archive_command`** | **Брошенный replication slot** |
|---|---|---|
| Диагностика | `pg_stat_archiver.failed_count` растёт; `last_failed_wal` заполнен | Строка в `pg_replication_slots` с `active = false` и старым `restart_lsn` |
| Файлы `.ready` в `archive_status` | **Тысячи, число растёт** | Норма / около нуля |
| Сообщения в логах | `archive command failed with exit code N` | Тишина |
| Исправление | Починить цель архивации; в крайнем случае `archive_command = '/bin/true'` + снять новый base backup | `SELECT pg_drop_replication_slot('<name>');` |
| Предотвращение | Алерт на `pg_stat_archiver.failed_count` и глубину очереди `.ready` | `max_slot_wal_keep_size` |

```sql
-- Обе причины одним запросом:
SELECT 'archiver' AS cause, failed_count::text AS metric,
       last_failed_wal AS detail, last_failed_time AS since
FROM pg_stat_archiver WHERE failed_count > 0
UNION ALL
SELECT 'slot:' || slot_name, wal_status,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)), NULL
FROM pg_replication_slots WHERE NOT active OR wal_status <> 'reserved';
```

**Другие потребители диска:**

```sql
-- Временные файлы от запросов со spill
SELECT pg_size_pretty(sum(size)) FROM pg_ls_tmpdir();
-- Самые большие relation
SELECT c.oid::regclass, pg_size_pretty(pg_total_relation_size(c.oid)) AS total
FROM pg_class c WHERE c.relkind IN ('r','m','i')
ORDER BY pg_total_relation_size(c.oid) DESC LIMIT 15;
```

**Экстренная мера, когда файловая система заполнена на 100%:** освободите несколько сотен МБ запаса, удалив посторонний файл (логи, заранее положенный ballast-файл), — **никогда** ничего из `pg_wal` или `base/`. Затем устраните первопричину и дайте PostgreSQL переиспользовать сегменты штатно.

```bash
# Держите ballast-файл на каждом томе с данными PostgreSQL именно для такого момента.
fallocate -l 2G /var/lib/postgresql/BALLAST_DELETE_IN_EMERGENCY
```

**Подводный камень:** удаление файлов из `pg_wal` ради освобождения места уничтожает кластер — эти сегменты нужны для crash recovery, и без них при следующем старте вы получите `could not open file "pg_wal/0000...": No such file or directory`, а пути восстановления, кроме restore из бэкапа, не будет. Это самая частая фатальная ошибка оператора во время инцидента с переполнением диска PostgreSQL.

---

## 7. Table Bloat

```sql
SELECT relname, n_live_tup, n_dead_tup,
       round(100.0*n_dead_tup/NULLIF(n_live_tup+n_dead_tup,0),1) AS dead_pct,
       pg_size_pretty(pg_total_relation_size(relid)) AS total_size,
       last_vacuum, last_autovacuum, autovacuum_count
FROM pg_stat_user_tables
WHERE n_dead_tup > 100000
ORDER BY n_dead_tup DESC LIMIT 15;
```

| Причина | Признак | Решение |
|---|---|---|
| **Долгая транзакция удерживает xmin** | Очень старый `pg_stat_activity.backend_xmin`; autovacuum отрабатывает, но ничего не удаляет | Завершить её; задать `idle_in_transaction_session_timeout` |
| **Брошенный slot / `hot_standby_feedback`** | `pg_replication_slots.xmin`, `pg_stat_replication.backend_xmin` | Удалить slot; пересмотреть настройку feedback |
| **Autovacuum не успевает** | `n_dead_tup` растёт между проходами vacuum | Для таблицы `autovacuum_vacuum_scale_factor = 0.01`, `cost_delay = 0` |
| **Осиротевшая prepared transaction** | `pg_prepared_xacts` не пуст | `ROLLBACK PREPARED '<gid>'` |
| **Низкая доля HOT** | `n_tup_hot_upd` ≪ `n_tup_upd` | Снизить `fillfactor`; удалить индексы на часто обновляемых столбцах |

Полный разбор, включая запросы оценки bloat и `pg_repack`, — в `mvcc-and-vacuum-internals.deep-dive.md`.

**Подводный камень:** `VACUUM FULL`, чтобы «быстро исправить bloat» во время инцидента, берёт `ACCESS EXCLUSIVE` и переписывает таблицу целиком — и превращает деградацию в полный отказ, который на большой таблице длится часами. Используйте `pg_repack` или терпите bloat до maintenance window.

---

## 8. Предупреждения о XID Wraparound

```
WARNING:  database "payments" must be vacuumed within 38482910 transactions
HINT:  To avoid a database shutdown, execute a database-wide VACUUM in that database.
```

```
ERROR:  database is not accepting commands that assign new transaction IDs to avoid wraparound data loss in database "payments"
```

Второе сообщение означает, что **база работает только на чтение**. Вы перешли порог «осталось 3 M».

```sql
SELECT datname, age(datfrozenxid) AS xid_age,
       2147483648 - age(datfrozenxid) AS remaining
FROM pg_database ORDER BY xid_age DESC;

-- Таблицы, которые на самом деле держат горизонт
SELECT c.oid::regclass, age(c.relfrozenxid) AS xid_age,
       pg_size_pretty(pg_total_relation_size(c.oid)) AS size,
       mxid_age(c.relminmxid) AS mxid_age
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE c.relkind IN ('r','m','t') AND n.nspname NOT IN ('pg_catalog','information_schema')
ORDER BY age(c.relfrozenxid) DESC LIMIT 20;

-- Идёт ли anti-wraparound vacuum и есть ли у него прогресс?
SELECT p.pid, p.relid::regclass, p.phase, p.heap_blks_scanned, p.heap_blks_total,
       round(100.0*p.heap_blks_scanned/NULLIF(p.heap_blks_total,0),1) AS pct,
       now()-a.query_start AS running_for
FROM pg_stat_progress_vacuum p JOIN pg_stat_activity a USING (pid);
```

| Ситуация | Действие |
|---|---|
| Warning, база ещё принимает запись | Дать anti-wraparound autovacuum отработать. **Не отменять его.** Поднять `autovacuum_vacuum_cost_limit`, задать `autovacuum_vacuum_cost_delay = 0`, чтобы ускорить |
| Autovacuum всё время отменяется | Найти, что его отменяет: конфликт с DDL или мониторинговый скрипт, убивающий долгие запросы. Сначала исправить это |
| Нет прогресса — удерживается горизонт xmin | → Раздел 10. Freezing не может продвинуться дальше самого старого snapshot |
| База в read-only | Оставаться в обычном multi-user режиме: убрать старые prepared transactions, долгие транзакции и брошенные слоты, затем обычный `VACUUM` (не `FULL` и не `FREEZE`), начиная с худших таблиц. Single-user mode только для `DROP`/`TRUNCATE` ненужных таблиц |
| Высокий возраст MultiXact при нормальном возрасте XID | Та же процедура, но по `mxid_age(relminmxid)` и `autovacuum_multixact_freeze_max_age` |

```sql
-- Предотвращение: пороги алертинга
-- WARN при age(datfrozenxid) > 1.0e9  (47% пространства)
-- PAGE при age(datfrozenxid) > 1.5e9  (70%)
ALTER SYSTEM SET autovacuum_freeze_max_age = 200000000;   -- оставить значение по умолчанию; не повышать
ALTER SYSTEM SET vacuum_failsafe_age = 1600000000;        -- PG14+
```

**Подводный камень:** самый частый путь к остановке из-за wraparound — мониторинговый или «уборочный» скрипт, который завершает любой backend, работающий дольше N минут. Anti-wraparound autovacuum на таблице в 2 ТБ законно работает часами; убивая его по кругу, вы гарантируете, что возраст будет расти, хотя каждое отдельное убийство выглядит как правильная гигиена. Исключите `backend_type = 'autovacuum worker'` из любых подобных скриптов.

---

## 9. Блокировки и цепочки блокирующих сессий

```sql
SELECT a.pid, pg_blocking_pids(a.pid) AS blocked_by, a.state,
       a.wait_event_type || ':' || a.wait_event AS waiting,
       now()-a.xact_start AS xact_age,
       left(regexp_replace(a.query,'\s+',' ','g'),70) AS query
FROM pg_stat_activity a
WHERE cardinality(pg_blocking_pids(a.pid)) > 0
ORDER BY xact_age DESC;

-- Корневые блокировщики (блокируют других, сами никем не заблокированы)
SELECT b.pid, b.state, now()-b.xact_start AS xact_age, count(*) AS blocking_n,
       left(regexp_replace(b.query,'\s+',' ','g'),80) AS query
FROM pg_stat_activity a
CROSS JOIN LATERAL unnest(pg_blocking_pids(a.pid)) AS bl(pid)
JOIN pg_stat_activity b ON b.pid = bl.pid
WHERE cardinality(pg_blocking_pids(b.pid)) = 0
GROUP BY 1,2,3,5 ORDER BY blocking_n DESC;
```

| Паттерн | Значение |
|---|---|
| Одна старая `active`-сессия, N заблокированы за ожидающим `ACCESS EXCLUSIVE` | Классический отказ из-за очереди блокировок при DDL → `lock-contention-and-zero-downtime-migrations.deep-dive.md` |
| Блокирует одна сессия `idle in transaction` | → Раздел 10 |
| Взаимная блокировка, разрешаемая автоматически с записью `deadlock detected` в логе | Ошибка порядка захвата блокировок в приложении |
| `wait_event = 'transactionid'` | Конкуренция на уровне строк: две транзакции обновляют одну строку |
| `wait_event = 'tuple'` | Много писателей на одной горячей строке |

```sql
ALTER SYSTEM SET log_lock_waits = on;         -- логирует любое ожидание > deadlock_timeout
ALTER SYSTEM SET deadlock_timeout = '1s';
```

**Подводный камень:** `pg_cancel_backend()` бесполезен против сессии в `idle in transaction` — отменять нечего, statement не выполняется. Работает только `pg_terminate_backend()`. Операторы часто отменяют раз за разом, не видят эффекта и ошибочно заключают, что блокировщик — зависший внутренний процесс.

---

## 10. Сессии Idle-in-Transaction

```sql
SELECT pid, usename, application_name, client_addr,
       now()-xact_start   AS xact_age,
       now()-state_change AS idle_for,
       backend_xmin, age(backend_xmin) AS xmin_age,
       left(regexp_replace(query,'\s+',' ','g'),70) AS last_query
FROM pg_stat_activity
WHERE state IN ('idle in transaction','idle in transaction (aborted)')
ORDER BY xact_start;
```

**Три независимых вида ущерба от одной простаивающей сессии:**

1. **Удерживает все блокировки**, захваченные транзакцией, — бессрочно блокирует DDL и конфликтующий DML.
2. **Часто фиксирует горизонт xmin** — если сессия что-то записала (есть XID) или держит snapshot (Repeatable Read, открытый cursor), VACUUM не может удалять более новые dead tuples *нигде во всей базе*. Сессия Read Committed, которая только читала, обычно ничего не держит.
3. **Занимает слот соединения** — вносит вклад в Раздел 1.

| Причина | Исправление |
|---|---|
| Приложение открывает транзакцию, затем делает HTTP-вызов / ждёт очередь | Вынести внешние вызовы за пределы транзакции |
| У ORM отключён autocommit, а на пути ошибки нет явного commit | Провести аудит жизненного цикла session/unit-of-work |
| Интерактивный `psql` с забытым `BEGIN` | Человеческий фактор; ловится `idle_in_transaction_session_timeout` |
| BI-инструмент (Metabase, Tableau) держит snapshot REPEATABLE READ | Задать таймаут именно для этой роли |
| Вариант `(aborted)` | Statement завершился ошибкой, а приложение так и не выполнило `ROLLBACK` |

```sql
ALTER SYSTEM SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE analytics SET idle_in_transaction_session_timeout = '10s';
SELECT pg_reload_conf();
```

**Подводный камень:** PgBouncer в transaction mode от этого **не** защищает. Клиент, держащий транзакцию открытой, удерживает *серверное* соединение всё это время — transaction pooling мультиплексирует только между транзакциями, поэтому баг приложения, оставляющий транзакцию открытой, полностью обходит pooler и фиксирует серверное соединение, а если она что-то записала или держит snapshot, то и горизонт xmin.

---

## 11. Autovacuum не успевает

```sql
-- Включён ли вообще autovacuum и сколько у него worker?
SELECT name, setting FROM pg_settings
WHERE name LIKE 'autovacuum%' ORDER BY name;

-- Выполняется сейчас
SELECT p.pid, p.relid::regclass, p.phase, p.heap_blks_scanned, p.heap_blks_total,
       p.index_vacuum_count, now()-a.query_start AS running_for
FROM pg_stat_progress_vacuum p JOIN pg_stat_activity a USING (pid);

-- Таблицы, просроченные по собственным порогам
SELECT relname, n_dead_tup, n_live_tup,
       (current_setting('autovacuum_vacuum_threshold')::int
        + current_setting('autovacuum_vacuum_scale_factor')::float * n_live_tup)::bigint
         AS trigger_at,
       last_autovacuum
FROM pg_stat_user_tables
WHERE n_dead_tup > (current_setting('autovacuum_vacuum_threshold')::int
       + current_setting('autovacuum_vacuum_scale_factor')::float * n_live_tup)
ORDER BY n_dead_tup DESC;
```

| Причина | Признак | Исправление |
|---|---|---|
| **Мало worker для такого числа таблиц** | Все 3 worker постоянно заняты; большим таблицам не достаётся | `autovacuum_max_workers = 6` (требует перезапуска) |
| **Throttling по cost limit** | Vacuum часами идёт по таблице, которую должен проходить за минуты | `autovacuum_vacuum_cost_delay = 0` (для отдельной таблицы на быстром хранилище) |
| **Слишком маленький `maintenance_work_mem`** | `index_vacuum_count > 1` — несколько проходов по индексам | Поднять до 1–2 ГБ |
| **Слишком мягкий scale factor** | Таблица на 500 M строк вакуумируется только при 100 M dead tuples | Для таблицы `scale_factor = 0.01` |
| **Удерживается горизонт xmin** | Vacuum завершается и удаляет 0 tuples | → Раздел 10 |
| **Многократно отменяется** | `ERROR: canceling autovacuum task` в логе | Найти конфликтующий DDL или скрипт, убивающий процессы |
| **Insert-only таблица никогда не вакуумируется** | До PG13 или не задан `insert_scale_factor` | PG13+ `autovacuum_vacuum_insert_scale_factor` |

```sql
ALTER TABLE hot_table SET (
  autovacuum_vacuum_scale_factor  = 0.01,
  autovacuum_vacuum_threshold     = 1000,
  autovacuum_analyze_scale_factor = 0.005,
  autovacuum_vacuum_cost_delay    = 0
);
ALTER SYSTEM SET autovacuum_max_workers = 6;        -- требуется перезапуск
ALTER SYSTEM SET autovacuum_vacuum_cost_limit = 2000;
ALTER SYSTEM SET maintenance_work_mem = '2GB';
```

**Подводный камень:** `autovacuum_vacuum_cost_limit` делится между **всеми** worker, а не выдаётся каждому. Если поднять `autovacuum_max_workers` с 3 до 6, не повысив cost limit, каждый worker получит половину бюджета, и шесть worker выполнят ровно тот же суммарный объём работы, что и три, — только медленнее на каждой таблице. Всегда меняйте оба параметра вместе.

---

## 12. OOM Kill backend-процессов

```bash
dmesg -T | grep -iE 'out of memory|killed process|oom_reaper'
# [Sat Jun 14 03:12:44 2026] Out of memory: Killed process 31904 (postgres)
#   total-vm:9812044kB, anon-rss:8412008kB, file-rss:0kB, shmem-rss:1204kB
journalctl -u postgresql@15-main --since '1 hour ago' | grep -i terminat
```

```
LOG:  server process (PID 31904) was terminated by signal 9: Killed
LOG:  terminating any other active server processes
LOG:  all server processes terminated; reinitializing
```

**Это перезапускает весь кластер** — postmaster не может доверять shared memory после того, как backend был убит некорректно.

| Причина | Проверка | Исправление |
|---|---|---|
| **`work_mem` × конкурентность** | Посчитать `work_mem × nodes × (1+workers) × connections` | Снизить глобальный `work_mem`; повышать по ролям → `postgresql-performance-tuning.deep-dive.md` |
| **`maintenance_work_mem` × autovacuum worker** | `autovacuum_work_mem = -1` при большом `maintenance_work_mem` | Задать `autovacuum_work_mem` явно |
| **`shared_buffers` + overcommit** | `shared_buffers` > 40% RAM | Уменьшить |
| **Нет swap и `vm.overcommit_memory = 0`** | Ядро оптимистично делает overcommit, затем срабатывает OOM | `vm.overcommit_memory = 2`, `vm.overcommit_ratio = 80` |
| **Лимит памяти контейнера** | Лимит cgroup < RAM хоста; PostgreSQL настроен под RAM хоста | Рассчитывать всё от лимита cgroup |
| **Один патологический запрос** | Один backend с RSS в несколько ГБ | `SET work_mem` для этой сессии; исправить запрос |

```bash
# Защитить postmaster от OOM killer; дочерние backend оставить доступными для убийства.
# В systemd unit:
#   OOMScoreAdjust=-900
#   Environment=PG_OOM_ADJUST_FILE=/proc/self/oom_score_adj
#   Environment=PG_OOM_ADJUST_VALUE=0

sysctl -w vm.overcommit_memory=2
sysctl -w vm.overcommit_ratio=80
```

**Подводный камень:** в Kubernetes OOM kill контейнера выглядит как exit code 137, при этом внутри пода *не* видно никакой записи `dmesg` и нет строки в логе PostgreSQL — процесс просто исчезает. Проверьте `memory.events` cgroup / `lastState.terminated.reason` пода, вместо того чтобы решать, что PostgreSQL упал сам по себе. См. `../../06-kubernetes/deep-dives/kubernetes-troubleshooting.deep-dive.md`.

---

## 13. `CREATE INDEX CONCURRENTLY` оставил invalid-индекс

```sql
SELECT i.indexrelid::regclass AS index_name,
       i.indrelid::regclass   AS table_name,
       i.indisvalid, i.indisready, i.indislive,
       pg_size_pretty(pg_relation_size(i.indexrelid)) AS size
FROM pg_index i WHERE NOT i.indisvalid OR NOT i.indisready;
```

```
      index_name       | table_name | indisvalid | indisready | indislive |  size
-----------------------+------------+------------+------------+-----------+--------
 idx_orders_created_at | orders     | f          | t          | t         | 4188 MB
 orders_pkey_ccnew     | orders     | f          | t          | t         | 2104 MB
```

**Что это значит:** построение упало, было отменено или наткнулось на `statement_timeout`/deadlock. Такой индекс:

- **Не используется запросами** (invalid).
- **По-прежнему обновляется при каждом INSERT/UPDATE/DELETE** — чистый overhead на запись.
- **По-прежнему занимает диск**.
- Мешает повторить построение под тем же именем.

| Причина | Предотвращение |
|---|---|
| `statement_timeout` из настроек роли или значения по умолчанию в `postgresql.conf` | `SET statement_timeout = 0` в сессии, строящей индекс |
| Сессия отключилась / deploy job завершился по таймауту | Запускать через `nohup`/`screen` или job runner, а не из интерактивной оболочки |
| Deadlock с параллельной транзакцией | Повторить; CIC ждёт завершения всех более старых транзакций |
| Нарушение уникальности, обнаруженное на втором проходе | Сначала исправить дублирующиеся данные |
| Суффикс `_ccnew` / `_ccold` | Неудачный `REINDEX CONCURRENTLY` — очистка такая же |

```sql
-- Очистка (изменяющая операция; сначала подтвердите имя)
DROP INDEX CONCURRENTLY idx_orders_created_at;

-- Правильный повтор
SET statement_timeout = 0;
SET lock_timeout = '5s';
SET maintenance_work_mem = '4GB';
SET max_parallel_maintenance_workers = 4;
CREATE INDEX CONCURRENTLY idx_orders_created_at ON orders (created_at DESC);

-- Проверка
SELECT indexrelid::regclass, indisvalid FROM pg_index
WHERE indexrelid = 'idx_orders_created_at'::regclass;
```

**Подводный камень:** в PostgreSQL ничто и никогда не убирает invalid-индекс. Он будет лежать годами, молча облагая налогом каждую запись в таблицу и занимая гигабайты, и ни один запрос «неиспользуемых индексов» на основе `idx_scan` не отличит его от просто неиспользуемого валидного индекса. Добавьте `WHERE NOT indisvalid` в постоянный мониторинг.

---

## 14. Подозрение на повреждение данных

```
ERROR:  invalid page in block 41882 of relation base/16384/24601
WARNING: page verification failed, calculated checksum 41882 but expected 18204
PANIC:  could not read block 4188 in file "base/16384/24601": read only 0 of 8192 bytes
ERROR:  index "orders_pkey" contains unexpected zero page at block 1204
```

```sql
-- Включены ли вообще checksums? (Нельзя обнаружить то, что не проверяется.)
SHOW data_checksums;
SELECT checksum_failures, checksum_last_failure, datname
FROM pg_stat_database WHERE checksum_failures > 0;
```

```bash
# Offline-проверка (кластер должен быть остановлен)
pg_checksums --check -D /var/lib/postgresql/15/main --progress

# Логическая проверка на работающем кластере
psql -c "CREATE EXTENSION IF NOT EXISTS amcheck;"
```

```sql
-- Структурная проверка индекса (SHARE lock; безопасна на живой системе)
SELECT bt_index_check(index => c.oid, heapallindexed => false)
FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
WHERE c.relkind = 'i' AND i.indisvalid AND c.relname = 'orders_pkey';

-- Строже: проверить, что у каждого heap tuple есть соответствующая запись в индексе (медленнее, больше блокировок)
SELECT bt_index_parent_check(index => 'orders_pkey'::regclass, heapallindexed => true);

-- Проверка heap (PG14+)
SELECT * FROM verify_heapam(relation => 'orders', on_error_stop => false) LIMIT 20;
```

| Масштаб | Реакция |
|---|---|
| **Только индекс** | `REINDEX INDEX CONCURRENTLY <idx>` — данные целы; индекс производен от них |
| **Heap, одна таблица** | Восстановить эту таблицу из бэкапа или извлечь читаемые строки: `SELECT ... WHERE ctid NOT IN (<bad blocks>)` |
| **Heap, массово** | **Полное PITR-восстановление** → `pitr-and-backup-tooling.deep-dive.md` |
| **Растут checksum failures** | Железо. Проверить `smartctl`, логи ECC, уровень гипервизора/хранилища. Сделать failover на standby и вывести хост из работы |

```sql
-- КРАЙНЯЯ МЕРА, инструмент с потерей данных. Позволяет SELECT пропускать повреждённые страницы вместо ошибки.
-- Только суперпользователь. Используйте, чтобы извлечь читаемое, затем восстановитесь как следует.
SET zero_damaged_pages = on;
SELECT * FROM orders;     -- повреждённые страницы обнуляются В ПАМЯТИ и логируются
SET zero_damaged_pages = off;
```

> **Подводный камень:** у кластеров, созданных до PG12 без `initdb --data-checksums`, checksums **выключены**, а `pg_checksums --enable` требует остановки кластера для полной перезаписи.
>
> - **Без checksums** — скрытое повреждение необнаруженным расползается во все бэкапы, снятые после него, пока какой-нибудь запрос случайно не обратится к плохой странице.
> - **Сроки** — это может произойти через месяцы, и к тому времени повреждение будет в каждом сохранённом бэкапе.
> - **Правило** — проверяйте `SHOW data_checksums` на каждом доставшемся вам кластере.

---

## Разобранный инцидент A: «API лежит» — исчерпание соединений, которого не было

**2026-07-02 09:14 Asia/Manila.** Order API отдаёт 503 на всех эндпоинтах. Дежурный видит в логах приложения `FATAL: sorry, too many clients already` и собирается поднимать `max_connections`.

### Запросы 1 и 2 из стандартной пятёрки

```sql
SELECT count(*) AS total,
       count(*) FILTER (WHERE state='active') AS active,
       count(*) FILTER (WHERE state='idle') AS idle,
       count(*) FILTER (WHERE state='idle in transaction') AS idle_in_txn,
       count(*) FILTER (WHERE wait_event_type='Lock') AS lock_waiting,
       current_setting('max_connections')::int AS max_conn
FROM pg_stat_activity WHERE backend_type='client backend';
```

```
 total | active | idle | idle_in_txn | lock_waiting | max_conn
-------+--------+------+-------------+--------------+----------
   197 |    191 |    4 |           2 |          188 |      200
```

**188 из 197 соединений ждут блокировку.** Это не исчерпание соединений, а затор на блокировках, который *выглядит* как исчерпание соединений. Повышение `max_connections` добавило бы в ту же очередь ещё 300 сессий и замедлило восстановление.

### Находим корневой блокировщик

```sql
SELECT b.pid, b.state, now()-b.xact_start AS xact_age, count(*) AS blocking_n,
       left(regexp_replace(b.query,'\s+',' ','g'),90) AS query
FROM pg_stat_activity a
CROSS JOIN LATERAL unnest(pg_blocking_pids(a.pid)) AS bl(pid)
JOIN pg_stat_activity b ON b.pid = bl.pid
WHERE cardinality(pg_blocking_pids(b.pid)) = 0
GROUP BY 1,2,3,5 ORDER BY blocking_n DESC;
```

```
  pid  |        state        |    xact_age     | blocking_n |                 query
-------+---------------------+-----------------+------------+---------------------------------------
 14882 | idle in transaction | 00:19:44.118204 |        188 | UPDATE inventory SET reserved = reserv
```

```sql
SELECT pid, usename, application_name, client_addr,
       now()-state_change AS idle_for, backend_xid
FROM pg_stat_activity WHERE pid = 14882;
```

```
  pid  | usename | application_name |  client_addr  |    idle_for     | backend_xid
-------+---------+------------------+---------------+-----------------+--------------
 14882 | app_rw  | order-worker-11  | 10.42.3.118   | 00:19:41.882104 |   1882044117
```

**Диагноз:** `order-worker-11` открыл транзакцию, выполнил `UPDATE inventory`, после чего сделал синхронный HTTP-вызов к платёжному провайдеру, который сейчас отваливается по таймауту в 20 минут. Он удерживает `ROW EXCLUSIVE` на `inventory` плюс блокировки строк, и все остальные order worker блокируются на тех же строках.

```sql
-- Подтверждаем доказательствами со стороны приложения
SELECT pid, wait_event_type, wait_event, count(*) OVER () AS total_waiters
FROM pg_stat_activity WHERE pg_blocking_pids(pid) @> ARRAY[14882] LIMIT 3;
--  pid  | wait_event_type |  wait_event   | total_waiters
-- 31004 | Lock            | transactionid |           188
```

### Решение

```sql
-- 09:19 -- cancel ничего не делает с сессией idle-in-transaction; завершаем.
SELECT pg_cancel_backend(14882);     -- возвращает t, эффекта нет
SELECT pg_terminate_backend(14882);  -- возвращает t
```

```
-- 09:19:08  lock_waiting: 188 -> 11
-- 09:19:12  lock_waiting: 0, API 200s resume
```

**Простой: 5 минут 14 секунд.** База ни разу не упиралась в ресурсы — CPU всё это время был 6%.

### Последующие действия

```sql
ALTER SYSTEM SET idle_in_transaction_session_timeout = '30s';
ALTER SYSTEM SET log_lock_waits = on;
SELECT pg_reload_conf();
```

```
Application change: the payment provider call moved OUTSIDE the database transaction.
  BEFORE: BEGIN; UPDATE inventory ...; call_payment_api(); COMMIT;
  AFTER:  BEGIN; UPDATE inventory ... ; COMMIT;
          call_payment_api();
          BEGIN; UPDATE orders SET payment_status ...; COMMIT;   (compensating on failure)
```

Добавлен алерт: количество в `pg_stat_activity`, где `state = 'idle in transaction' AND now()-xact_start > 30s`, — **будить дежурного немедленно**, потому что одна такая сессия способна положить всю базу, а порождаемый ею симптом указывает не на ту подсистему.

> **Ключевая мысль:** `FATAL: too many clients` — это симптом минимум с пятью разными первопричинами. Запрос 2 из стандартной пятёрки (разбивка по state) различает их за одну секунду, и в этом разница между 5-минутным инцидентом и часом, потраченным на изменение размера connection pool, который никогда не был проблемой.

---

## Разобранный инцидент B: диск primary заполнен на 96% в 02:40

**2026-09-19 02:38 Asia/Manila.** Pager: `postgres_disk_usage_percent > 95` на `db-primary-1`. База всё ещё обслуживает трафик.

### Стандартный запрос 3

```bash
df -h /var/lib/postgresql
# Filesystem      Size  Used Avail Use% Mounted on
# /dev/nvme1n1    2.0T  1.9T   78G  96% /var/lib/postgresql

du -sh /var/lib/postgresql/15/main/* | sort -h | tail -4
# 1.2T    /var/lib/postgresql/15/main/base
# 684G    /var/lib/postgresql/15/main/pg_wal        <-- обычно ~35 GB
```

```sql
SELECT pg_size_pretty(sum(size)) AS pg_wal, count(*) AS segments FROM pg_ls_waldir();
--  pg_wal | segments
-- --------+----------
--  684 GB |    43776

SHOW max_wal_size;   -- 32GB   <-- превышение бюджета в 21 раз
```

`pg_wal` в 21× больше `max_wal_size`. Что-то мешает переиспользованию сегментов. Два кандидата (Раздел 6).

### Различаем две причины

```sql
SELECT archived_count, failed_count, last_archived_wal, last_archived_time,
       last_failed_wal, now()-last_archived_time AS since_archive
FROM pg_stat_archiver;
```

```
 archived_count | failed_count |    last_archived_wal     | last_archived_time  | last_failed_wal | since_archive
----------------+--------------+--------------------------+---------------------+-----------------+---------------
       14882041 |            0 | 0000000100000A4200000071 | 2026-09-19 02:38:12 |                 | 00:00:31
```

**Архивация исправна** — `failed_count = 0`, последний успех 31 секунду назад. ИСКЛЮЧЕНО.

```sql
SELECT slot_name, slot_type, plugin, active, active_pid, wal_status,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained,
       pg_size_pretty(safe_wal_size) AS headroom
FROM pg_replication_slots;
```

```
    slot_name    | slot_type | plugin   | active | active_pid | wal_status | retained | headroom
-----------------+-----------+----------+--------+------------+------------+----------+----------
 standby_a       | physical  |          | t      |      11204 | reserved   | 142 MB   | 31 GB
 standby_b       | physical  |          | t      |      11208 | reserved   | 188 MB   | 31 GB
 debezium_orders | logical   | pgoutput | f      |            | extended   | 681 GB   |
```

**ПОДТВЕРЖДЕНО.** Неактивный logical slot `debezium_orders` удерживает 681 GB.

```sql
SELECT slot_name, xmin, catalog_xmin,
       age(catalog_xmin) AS catalog_xmin_age,
       confirmed_flush_lsn, pg_current_wal_lsn()
FROM pg_replication_slots WHERE slot_name = 'debezium_orders';
--     slot_name    | xmin | catalog_xmin | catalog_xmin_age | confirmed_flush_lsn | pg_current_wal_lsn
--  debezium_orders |      |    891204118 |        214882041 | A41/88104200        | A42/71C04880
```

`catalog_xmin` отстаёт на 215 M транзакций — значит, этот slot блокирует ещё и VACUUM каталога: это вторая, скрытая проблема.

### Восстанавливаем историю

```bash
grep -i 'debezium' /var/log/postgresql/postgresql-15-main.log* | tail -3
# 2026-09-05 11:42:08 LOG: terminating walsender process due to replication timeout
# 2026-09-05 11:42:08 LOG: could not receive data from client: Connection reset by peer
```

```bash
kubectl --context prod-apac -n cdc get deploy debezium-orders
# NAME              READY   UP-TO-DATE   AVAILABLE   AGE
# debezium-orders   0/0     0            0           412d
```

Коннектор Debezium был **масштабирован в ноль 2026-09-05** во время миграции CDC-платформы. Slot так и не удалили. 14 дней × ~48 GB WAL в день = 681 GB.

### Решение и действие

| Вариант | Эффект | Выбран |
|---|---|---|
| Удалить slot | Сразу освобождает 681 GB; CDC-консьюмеру понадобится новый snapshot, если его когда-нибудь оживят | **Да** — команда данных подтвердила, что коннектор выведен из эксплуатации |
| Задать `max_slot_wal_keep_size` | Инвалидирует slot при следующей записи WAL; тот же результат, но медленнее | Тоже, в качестве превентивной меры |
| Расширить том | Даёт несколько часов, проблему не решает | Нет |

```sql
-- 02:51 -- перед запуском владелец платформы данных подтвердил вывод из эксплуатации.
SELECT pg_drop_replication_slot('debezium_orders');
```

```bash
# 02:51:40 -- переиспользование WAL возобновляется на следующем checkpoint
psql -c "CHECKPOINT;"
```

```
02:52  pg_wal: 684 GB
02:56  pg_wal:  412 GB
03:04  pg_wal:   88 GB
03:11  pg_wal:   33 GB   <- back to max_wal_size budget
df -h: 1.2T used, 62% -- 651 GB reclaimed
```

### Вторая, скрытая проблема

```sql
-- Bloat каталога, накопившийся за 14 дней заблокированного VACUUM каталога
SELECT c.oid::regclass, age(c.relfrozenxid) AS xid_age,
       pg_size_pretty(pg_total_relation_size(c.oid)) AS size
FROM pg_class c WHERE c.oid::regclass::text LIKE 'pg_catalog.%'
ORDER BY pg_total_relation_size(c.oid) DESC LIMIT 5;
-- pg_catalog.pg_attribute | 214882041 | 8841 MB    <- обычно ~40 MB
```

```sql
VACUUM (VERBOSE, ANALYZE) pg_catalog.pg_attribute;
VACUUM (VERBOSE, ANALYZE) pg_catalog.pg_class;
VACUUM (VERBOSE, ANALYZE) pg_catalog.pg_depend;
```

### Предотвращение

```sql
-- 1. Жёсткий предохранитель: primary скорее инвалидирует slot, чем умрёт.
ALTER SYSTEM SET max_slot_wal_keep_size = '96GB';
SELECT pg_reload_conf();
```

```sql
-- 2. Алерт: любой slot, неактивный дольше 1 часа или удерживающий больше 32 GB.
SELECT slot_name, slot_type, active, wal_status,
       pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn) AS retained_bytes
FROM pg_replication_slots
WHERE NOT active
   OR pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn) > 32::bigint*1024*1024*1024;
```

```
3. Process change: decommissioning a CDC/replication consumer now REQUIRES
   pg_drop_replication_slot() as an explicit, checklist-gated step. Scaling the
   consumer to zero is not decommissioning it.
```

| Метрика | Значение |
|---|---|
| Время до первопричины | **7 минут** (стандартный запрос 3 указал на неё напрямую) |
| Время до устранения | 13 минут от page |
| Освобождено на диске | 651 GB |
| Время от момента, когда slot бросили, до инцидента | **14 дней** незаметного накопления |
| Время до полного отказа, если бы алерт не сработал | ~1.6 дня при 48 GB/день |

> **Ключевая мысль:** две причины неконтролируемого роста `pg_wal` — сбой `archive_command` и брошенный replication slot — в `df` выглядят одинаково и различаются двумя запросами, которые выполняются за секунду. `pg_stat_archiver.failed_count = 0` однозначно исключает одну из них, и именно поэтому этот запрос входит в стандартную первую пятёрку, а не достаётся только тогда, когда уже подозревают WAL.

**Подводный камень:** настоящий сбой здесь был организационным, а не техническим. `max_slot_wal_keep_size` доступен начиная с PG13 и просто не был задан, потому что ничто не заставляет его задавать, а значение по умолчанию (без ограничения) бьёт по вам лишь однажды. Проверьте этот параметр на каждом кластере PostgreSQL 13+; незаданное значение — это отложенный отказ primary с таймером, длительность которого вы не контролируете.

---

## Перекрёстные ссылки

- `mvcc-and-vacuum-internals.deep-dive.md` — bloat, горизонт xmin, XID wraparound в полном объёме.
- `wal-checkpoints-and-durability.deep-dive.md` — I/O от checkpoint, механика архивации WAL.
- `postgresql-replication-and-failover.deep-dive.md` — replication lag, slots, failover.
- `lock-contention-and-zero-downtime-migrations.deep-dive.md` — очередь блокировок и безопасный DDL.
- `postgresql-performance-tuning.deep-dive.md` — бюджеты памяти, стоимости planner, `pg_stat_statements`.
- `pitr-and-backup-tooling.deep-dive.md` — восстановление, когда ответ — «restore».
- `../../06-kubernetes/deep-dives/kubernetes-troubleshooting.deep-dive.md` — многоуровневый формат триажа, которому следует этот файл; диагностика OOM контейнеров.
- `../../12-databases-storage/deep-dives/connection-pooling-internals.deep-dive.md` — расчёт размера пула, на котором основан Раздел 1.
