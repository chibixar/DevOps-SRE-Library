# PostgreSQL — Шпаргалка

## Компоненты архитектуры

| Компонент | Роль | Признак сбоя |
|---|---|---|
| postmaster | Слушает, порождает по одному backend на соединение, надзирает | `SIGKILL` любого backend → все сессии сброшены + crash recovery |
| client backend | Разбирает, планирует и выполняет одну сессию | Память = `work_mem` × узлы × параллельные воркеры |
| checkpointer | Сбрасывает грязные буферы, пишет запись checkpoint | Всплески I/O каждые `checkpoint_timeout` / `max_wal_size` |
| background writer | Понемногу записывает грязные буферы | Backend'ы сами пишут буферы (`pg_stat_io`) |
| walwriter | Сбрасывает WAL-буферы для асинхронных коммитов | — |
| autovacuum launcher / workers | Планируют и запускают VACUUM/ANALYZE | Все воркеры на гигантских таблицах → маленькие горячие таблицы голодают |
| archiver | Запускает `archive_command` на каждый WAL-сегмент | Команда падает → `pg_wal/` заполняет диск |
| walsender / walreceiver | Передают WAL на standby и подписчикам и обратно | Лаг, удержание WAL слотом |
| startup | Проигрывает WAL (crash recovery, standby, PITR) | Однопоточный → лаг standby при write-heavy primary |
| shared_buffers | Разделяемый кэш страниц по 8 КБ | Размер задаётся при старте (рестарт) |
| WAL buffers | Разделяемый буфер для WAL | `wal_buffers` (рестарт) |
| work_mem area | На каждый узел sort/hash, на backend, на воркер | OOM при высокой конкурентности |
| Data files | `base/<dboid>/<relfilenode>`, сегменты по 1 ГБ | — |
| WAL files | `pg_wal/`, сегменты по 16 МБ | Диск полон → PANIC |

## Уровни изоляции (специфика PG)

| Уровень | Snapshot | Поведение PG | Retry при |
|---|---|---|---|
| Read Uncommitted | На каждый оператор | Работает как Read Committed — без dirty reads | — |
| Read Committed (по умолчанию) | На каждый оператор | UPDATE перепроверяет последнюю версию строки (EvalPlanQual) | — |
| Repeatable Read | На транзакцию | Snapshot isolation; фантомы исключены | `40001` конкурентное обновление |
| Serializable | На транзакцию | SI + SSI (предикатные блокировки SIREAD); ловит write skew | `40001` read/write-зависимости |

## Ключевые параметры

| Параметр | По умолчанию | Типичное значение / формула | Рестарт? |
|---|---|---|---|
| `shared_buffers` | 128MB | 0.25 × RAM (часто потолок ~8-16 ГБ) | Да |
| `effective_cache_size` | 4GB | 0.5-0.75 × RAM (только подсказка) | Нет |
| `work_mem` | 4MB | `(RAM − shared_buffers) / (max_connections × 2-3)`; повышать по ролям | Нет |
| `hash_mem_multiplier` | 2.0 (PG15+) | Hash-узлы получают `work_mem` × это значение | Нет |
| `maintenance_work_mem` | 64MB | 1-2 ГБ | Нет |
| `max_connections` | 100 | Активных ≈ `cores × 2 + spindles`; остальное — в пул | Да |
| `random_page_cost` | 4.0 | 1.1 на SSD/NVMe/EBS | Нет |
| `effective_io_concurrency` | 1 (16 в PG18) | 200 на SSD | Нет |
| `wal_buffers` | -1 (1/32 shared_buffers, макс. 16MB) | -1 или 64MB при очень интенсивной записи | Да |
| `wal_level` | replica | `logical` для логической репликации/CDC | Да |
| `max_wal_size` | 1GB | 4-64 ГБ, чтобы checkpoint запускались по времени | Нет |
| `checkpoint_timeout` | 5min | 15-30min | Нет |
| `checkpoint_completion_target` | 0.9 | 0.9 | Нет |
| `archive_mode` | off | on | Да |
| `archive_timeout` | 0 | 60s (граница RPO на простаивающих системах) | Нет |
| `max_wal_senders` / `max_replication_slots` | 10 / 10 | ≥ потребители + запас | Да |
| `max_slot_wal_keep_size` | -1 (без лимита) | Ограничить ниже свободного места на диске WAL | Нет |
| `max_parallel_workers_per_gather` | 2 | 2-4 для OLTP | Нет |
| `huge_pages` | try | on при настроенных hugepages в ОС | Да |
| `shared_preload_libraries` | '' | `pg_stat_statements,pgaudit` | Да |
| `statement_timeout` | 0 | 30s на роль приложения | Нет |
| `idle_in_transaction_session_timeout` | 0 | 60s на роль приложения | Нет |
| `lock_timeout` | 0 | 3-10s для миграций | Нет |

| `pg_settings.context` | Вступает в силу |
|---|---|
| `internal` | Никогда (initdb/компиляция) |
| `postmaster` | Рестарт |
| `sighup` | `SELECT pg_reload_conf()` |
| `superuser` / `user` | Reload, `SET`, `ALTER ROLE/DATABASE ... SET` |
| `backend` / `superuser-backend` | Новые соединения после reload |

## Типы индексов

| Тип | Операторы | Сценарий |
|---|---|---|
| B-tree | `= < > BETWEEN IN`, `LIKE 'abc%'` (C / `text_pattern_ops`) | По умолчанию, PK/unique, ORDER BY |
| Hash | `=` | Длинные ключи для поиска по равенству (crash-safe с PG10+) |
| GIN | `@> <@ && ? @@` | jsonb, массивы, полнотекстовый поиск, `pg_trgm` |
| GiST | Пересечение, вхождение, `<->` | PostGIS, диапазоны, exclusion constraints |
| SP-GiST | Разбиваемые пространства | Диапазоны IP, quad-trees, префиксы |
| BRIN | Сводки по диапазонам блоков | Огромные append-only, физически упорядоченные (timestamps) |
| Partial | `WHERE status = 'pending'` | Индексировать только строки, которые затрагивают запросы |
| Expression | `(lower(email))` | Запрос должен использовать то же выражение |
| Covering | `INCLUDE (cols)` PG11+ | Index-only scans |
| Multicolumn | Сначала равенство, диапазон/сортировка в конце | Правило ведущего префикса |

| Команда построения | Блокировка | Примечание |
|---|---|---|
| `CREATE INDEX` | SHARE — блокирует запись | Только маленькие таблицы / окно обслуживания |
| `CREATE INDEX CONCURRENTLY` | SHARE UPDATE EXCLUSIVE | Не в блоке транзакции; сбой → INVALID-индекс |
| `REINDEX INDEX CONCURRENTLY` | SHARE UPDATE EXCLUSIVE | PG12+; при сбое остаётся `_ccnew` |
| `DROP INDEX CONCURRENTLY` | Ждёт конфликтующие транзакции | Не для индексов ограничений |

## Запросы мониторинга

| Назначение | SQL |
|---|---|
| Долгие / idle-in-txn сессии | `SELECT pid, state, now()-xact_start, left(query,100) FROM pg_stat_activity WHERE state <> 'idle' AND xact_start < now()-interval '5 min';` |
| Кто кого блокирует | `SELECT pid, pg_blocking_pids(pid), left(query,60) FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0;` |
| Возраст XID по БД | `SELECT datname, age(datfrozenxid) FROM pg_database ORDER BY 2 DESC;` |
| Самые старые таблицы (freeze) | `SELECT oid::regclass, age(relfrozenxid) FROM pg_class WHERE relkind IN ('r','m','t') ORDER BY 2 DESC LIMIT 20;` |
| Держатели xmin: backend'ы | `SELECT pid, greatest(age(backend_xmin), age(backend_xid)) FROM pg_stat_activity WHERE backend_xmin IS NOT NULL OR backend_xid IS NOT NULL ORDER BY 2 DESC;` |
| Держатели xmin: слоты / 2PC | `SELECT slot_name, age(xmin), age(catalog_xmin) FROM pg_replication_slots;` · `SELECT gid, age(transaction) FROM pg_prepared_xacts;` |
| Мёртвые кортежи | `SELECT relname, n_dead_tup, last_autovacuum FROM pg_stat_user_tables ORDER BY n_dead_tup DESC LIMIT 20;` |
| Доля HOT | `SELECT relname, 100.0*n_tup_hot_upd/nullif(n_tup_upd,0) FROM pg_stat_user_tables;` |
| Прогресс vacuum | `SELECT pid, relid::regclass, phase, heap_blks_scanned, heap_blks_total FROM pg_stat_progress_vacuum;` |
| Cache hit % | `SELECT datname, 100.0*blks_hit/nullif(blks_hit+blks_read,0) FROM pg_stat_database;` |
| Топ запросов | `SELECT queryid, calls, total_exec_time, mean_exec_time FROM pg_stat_statements ORDER BY 3 DESC LIMIT 20;` |
| Лаг репликации (primary) | `SELECT application_name, pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn), replay_lag FROM pg_stat_replication;` |
| Удержание WAL слотами | `SELECT slot_name, active, wal_status, pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn) FROM pg_replication_slots;` |
| Задержка replay (standby) | `SELECT now() - pg_last_xact_replay_timestamp();` |
| Здоровье archiver | `SELECT failed_count, last_failed_wal, last_failed_time FROM pg_stat_archiver;` |
| Невалидные индексы | `SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;` |
| Неиспользуемые индексы | `SELECT indexrelname, idx_scan FROM pg_stat_user_indexes WHERE idx_scan = 0;` |
| Свежесть статистики | `SELECT relname, last_autoanalyze, n_mod_since_analyze FROM pg_stat_user_tables ORDER BY 3 DESC;` |
| Ожидают рестарта | `SELECT name FROM pg_settings WHERE pending_restart;` |
| Ошибки в конфиг-файлах | `SELECT sourcefile, name, error FROM pg_file_settings WHERE error IS NOT NULL;` |
| Отменить / завершить | `SELECT pg_cancel_backend(pid);` · `SELECT pg_terminate_backend(pid);` |

## Мета-команды psql

| Команда | Что делает |
|---|---|
| `\l` / `\c db` | Список БД / подключиться |
| `\conninfo` | Текущее соединение |
| `\dn` / `\dt schema.*` | Схемы / таблицы |
| `\d+ table` | Колонки, индексы, размер, хранение |
| `\di` / `\dv` / `\df` | Индексы / представления / функции |
| `\du` / `\dp` | Роли / привилегии на таблицы |
| `\dx` | Установленные расширения |
| `\sf func` | Показать исходник функции |
| `\x auto` / `\gx` | Расширенный вывод |
| `\timing on` | Время каждого запроса |
| `\watch 5` | Повторять последний запрос каждые 5 с |
| `\copy t TO 'f.csv' CSV HEADER` | COPY на стороне клиента |
| `\i file.sql` / `\e` | Выполнить файл / редактировать в `$EDITOR` |
| `\password role` | Задать пароль без следа в истории SQL |

## Команды backup и restore

| Задача | Команда |
|---|---|
| Параллельный логический дамп | `pg_dump -Fd -j 8 -d app -f /backup/app.dir` |
| Параллельное восстановление | `pg_restore -j 8 -d app_restore /backup/app.dir` |
| Роли + tablespaces | `pg_dumpall --globals-only > globals.sql` |
| Base backup / новый standby | `pg_basebackup -h primary -U replicator -D $PGDATA -X stream -R -C -S standby1 -P` |
| Инкрементальный base backup | `pg_basebackup --incremental` + `pg_combinebackup` (PG17+) |
| pgBackRest full | `pgbackrest --stanza=main --type=full backup` |
| Каталог / проверка pgBackRest | `pgbackrest --stanza=main info` · `pgbackrest --stanza=main check` |
| PITR через pgBackRest | `pgbackrest --stanza=main --delta --type=time --target="<ts>" --target-action=promote restore` |
| Нативный PITR (PG12+) | `recovery.signal` + `restore_command` + `recovery_target_time` + `recovery_target_action` |
| Вернуть старый primary | `pg_rewind --target-pgdata=$PGDATA --source-server='host=new-primary ...'` |

| Логический и физический | Логический (`pg_dump`) | Физический (pgBackRest и др.) |
|---|---|---|
| Гранулярность | БД / схема / таблица | Весь кластер |
| Между major-версиями | Да | Нет |
| PITR | Нет | Да (архив WAL) |
| Скорость на масштабе ТБ | Медленно (перестроение индексов) | Быстро, параллельно, инкрементально |

| Инструмент | Хранилище | Кто использует |
|---|---|---|
| pgBackRest | POSIX, S3, GCS, Azure | Crunchy PGO |
| Barman / barman-cloud | Локально, S3, Azure, GCS | CloudNativePG |
| WAL-G | S3, GCS, Azure, Swift | Zalando / Spilo |
| `pg_basebackup` | Локально / tar | Встроен, без retention |

## Физическая и логическая репликация

| | Физическая (streaming) | Логическая |
|---|---|---|
| Единица | Весь кластер, байты WAL | Выбранные таблицы, изменения строк |
| `wal_level` | replica | logical |
| Версии | Одна major | Между major-версиями |
| Запись в приёмник | Нет | Да |
| DDL | Реплицируется | Не реплицируется |
| Sequences | Реплицируются | Не реплицируются — `setval` перед cutover |
| Для UPDATE/DELETE нужно | — | PK или `REPLICA IDENTITY FULL` |
| Failover-слоты | n/a | PG17+ `failover = true` + `sync_replication_slots` |
| Применение | HA, read-реплики, база для PITR | Апгрейды, миграции, CDC |

| `synchronous_commit` | Commit возвращается после | Окно потери |
|---|---|---|
| `off` | WAL в буферах | ~3× `wal_writer_delay`, без повреждений |
| `local` | Локальный flush | На standby коммита может не быть |
| `remote_write` | Standby записал в ОС | Падение ОС standby |
| `on` | Flush локально + на sync standby | Нет на sync standby |
| `remote_apply` | Sync standby проиграл | Нет; read-your-writes |

## Режимы PgBouncer

| Режим | Серверное соединение возвращается | Что ломается |
|---|---|---|
| `session` | При отключении клиента | Ничего; мультиплексирования мало |
| `transaction` | COMMIT / ROLLBACK | Сессионный `SET`, LISTEN/NOTIFY, сессионные advisory locks, курсоры `WITH HOLD`, temp-таблицы; prepared statements до 1.21 |
| `statement` | После каждого оператора | Транзакции из нескольких операторов отклоняются |

| Настройка / команда | Типично |
|---|---|
| `listen_port` | 6432 |
| `max_client_conn` / `default_pool_size` | 5000 / 20 |
| `max_prepared_statements` | 200 (1.21+) |
| `SHOW POOLS;` | Устойчиво `cl_waiting > 0` = мал пул / медленные запросы |

## Режимы блокировок и конфликты

| Табличная блокировка | Кто берёт | Конфликтует с |
|---|---|---|
| ACCESS SHARE | `SELECT` | ACCESS EXCLUSIVE |
| ROW SHARE | `SELECT ... FOR UPDATE/SHARE` | EXCLUSIVE, ACCESS EXCLUSIVE |
| ROW EXCLUSIVE | `INSERT`, `UPDATE`, `DELETE` | SHARE, SHARE ROW EXCL, EXCLUSIVE, ACCESS EXCL |
| SHARE UPDATE EXCLUSIVE | VACUUM, ANALYZE, CIC, `VALIDATE CONSTRAINT`, `DETACH ... CONCURRENTLY` | Сама с собой, SHARE, SHARE ROW EXCL, EXCLUSIVE, ACCESS EXCL |
| SHARE | `CREATE INDEX` | ROW EXCL, SHARE UPDATE EXCL, SHARE ROW EXCL, EXCLUSIVE, ACCESS EXCL |
| SHARE ROW EXCLUSIVE | `CREATE TRIGGER`, `ADD FOREIGN KEY` | ROW EXCL и выше, сама с собой |
| EXCLUSIVE | `REFRESH MATERIALIZED VIEW CONCURRENTLY` | Все, кроме ACCESS SHARE |
| ACCESS EXCLUSIVE | DROP, TRUNCATE, VACUUM FULL, CLUSTER, большинство `ALTER TABLE` | Всё, включая SELECT |

| Строковая блокировка | Конфликтует с |
|---|---|
| FOR KEY SHARE | FOR UPDATE |
| FOR SHARE | FOR NO KEY UPDATE, FOR UPDATE |
| FOR NO KEY UPDATE | FOR SHARE, FOR NO KEY UPDATE, FOR UPDATE |
| FOR UPDATE | Все строковые блокировки |

| Безопасный DDL | Правило |
|---|---|
| Любой DDL | `SET lock_timeout = '3s'` + retry |
| `ADD COLUMN` с константным default | С PG11+ только метаданные; volatile default переписывает таблицу |
| Constraints / FK | `NOT VALID`, затем `VALIDATE CONSTRAINT` |
| Смена типа колонки | Новая колонка + backfill батчами + подмена |
| Индексы | `CONCURRENTLY`, затем проверить `indisvalid` |

## Параметры vacuum

| Параметр | По умолчанию | Тюнинг |
|---|---|---|
| `autovacuum_max_workers` | 3 | 5-10 при множестве таблиц; до PG18 нужен рестарт |
| `autovacuum_naptime` | 1min | Интервал пробуждения на БД |
| `autovacuum_vacuum_threshold` | 50 | Базовое число мёртвых кортежей |
| `autovacuum_vacuum_scale_factor` | 0.2 | 0.01-0.05 для каждой большой таблицы |
| `autovacuum_vacuum_insert_threshold` / `_scale_factor` | 1000 / 0.2 | PG13+, insert-only таблицы |
| `autovacuum_analyze_threshold` / `_scale_factor` | 50 / 0.1 | Когда запускается ANALYZE |
| `autovacuum_vacuum_cost_limit` | -1 (200) | 1000-2000 на SSD; делится между воркерами |
| `autovacuum_vacuum_cost_delay` | 2ms | 0 = без троттлинга |
| `autovacuum_freeze_max_age` | 200M | Принудительный anti-wraparound vacuum |
| `vacuum_freeze_min_age` / `_table_age` | 50M / 150M | Freeze / агрессивный vacuum |
| `vacuum_failsafe_age` | 1.6B | PG14+ снимает троттлинг |
| `autovacuum_work_mem` | -1 (→ maintenance_work_mem) | Потолок 1 ГБ убран в PG17 |
| Формула срабатывания | — | `n_dead_tup > threshold + scale_factor × reltuples` |

| Операция | Блокировка | Применение |
|---|---|---|
| `VACUUM` | SHARE UPDATE EXCLUSIVE | Рутина, место переиспользуется, файл не сжимается |
| `VACUUM (FREEZE)` | SHARE UPDATE EXCLUSIVE | Перед wraparound, после bulk load |
| `VACUUM FULL` | ACCESS EXCLUSIVE | Почти никогда — используйте `pg_repack` |
| `ANALYZE` | SHARE UPDATE EXCLUSIVE | После загрузок и major-апгрейдов |

| Значение XID | Смысл |
|---|---|
| ~2.1B | Горизонт wraparound (2^31) |
| ~40M до лимита | Начинаются предупреждения |
| ~3M до лимита | Новые XID не выдаются (PG14+) |
| > 1B / > 1.5B | Алерт warn / page |

## Симптом → Причина → Первый запрос

| Симптом | Вероятная причина | Первый запрос / проверка |
|---|---|---|
| `too many clients already` | Нет пулера, утечка, медленные запросы | `pg_stat_activity` с группировкой по `state`, `application_name` |
| Таблица зависает после деплоя | DDL стоит в очереди за ACCESS EXCLUSIVE | Дерево блокировок `pg_blocking_pids()` |
| Диск primary полон | Неактивный слот, падающий archiver, временные файлы | `pg_replication_slots`, `pg_stat_archiver`, `temp_bytes` |
| Таблица/индексы всё растут | xmin удерживается, autovacuum слишком медленный | Запросы по держателям xmin, `n_dead_tup` |
| `not accepting commands that assign new transaction IDs` | Защита от XID wraparound | `age(datfrozenxid)` |
| Внезапная регрессия плана | Устаревшая статистика, generic plan, перекос | `EXPLAIN (ANALYZE, BUFFERS)`: оценка и факт |
| Кластер случайно перезапускается | OOM killer убил backend | `dmesg`, в логе `terminated by signal 9` |
| Запросы на реплике отменяются | Конфликты hot standby | `pg_stat_database_conflicts` |
| Лаг реплики под нагрузкой | Однопоточный replay, медленный I/O на standby | Колонки лага в `pg_stat_replication` |
| Запись замедлилась после миграции индекса | Остался INVALID-индекс | `pg_index WHERE NOT indisvalid` |
| Тормоза после major-апгрейда | Нет статистики | `last_analyze IS NULL` → `vacuumdb --all --analyze-in-stages` |
| Два primary | Failover без fencing | Timeline на обоих → fence, проигравшему `pg_rewind` |
| Слишком частые checkpoint | Мал `max_wal_size` | `pg_stat_checkpointer`: requested и timed |
| `no partition of relation found for row` | Нет будущей партиции | Граница самой дальней партиции против now |

## Подводные камни одной строкой

| Область | Подводный камень |
|---|---|
| Модель процессов | Один убитый по OOM backend перезапускает все сессии — планируйте бюджет `work_mem`, `vm.overcommit_memory=2` |
| Изоляция | RR/Serializable требуют retry в приложении на `40001` и `40P01` |
| Autovacuum | Vacuum застрял → сначала найти держателя xmin; убивать anti-wraparound vacuum бесполезно |
| WAL | Падающий `archive_command` никогда не отбрасывает WAL — алерт на `failed_count` и размер `pg_wal` |
| Надёжность | Никогда `fsync = off` / `full_page_writes = off` |
| Индексы | Упавший CIC оставляет INVALID-индекс, который всё равно замедляет запись |
| Планировщик | Расхождение оценки и факта в 100× = статистика, а не отсутствующий индекс |
| Репликация | Неактивный слот = главная причина заполнения диска primary — задайте `max_slot_wal_keep_size` |
| Синхронная репликация | Падение единственного sync standby блокирует все коммиты — используйте `ANY 1 (s1, s2)` |
| HA | Async + авто-failover = потеря последних коммитов заложена в дизайн |
| Backup | `pg_dump` пропускает роли; непроверенный DR — это гипотеза |
| Пулинг | Idle-in-transaction удерживает блокировки, слот пула и (при наличии XID или snapshot) xmin — задайте таймаут |
| Пулинг | `idle_session_timeout` за пулером убивает серверные соединения из пула |
| Партиционирование | DEFAULT-партиция блокирует `DETACH ... CONCURRENTLY` и замедляет `ATTACH` |
| Тюнинг | Глобальный `work_mem = 1GB` = OOM; повышайте по ролям или через `SET LOCAL` |
| Мониторинг | `pg_stat_*` кумулятивны и свои на каждом узле — берите дельты, проверяйте реплики |
| Безопасность | `log_statement = 'all'` сливает bind-параметры в логи |
| Расширения | Главная причина провала `pg_upgrade --check` — проведите инвентаризацию `pg_extension` в каждой БД |
| Апгрейды | `--link` — в одну сторону; до PG18 статистика не переносится → ANALYZE |
| Апгрейд ОС | Смена collation в glibc 2.28 повреждает текстовые индексы — ICU или reindex |
| Kubernetes | Requests = limits; тестируйте drain, потерю зоны, restore на своей версии оператора |
