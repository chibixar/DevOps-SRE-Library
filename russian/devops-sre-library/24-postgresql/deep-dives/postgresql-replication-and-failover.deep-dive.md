# Deep Dive: репликация и failover в PostgreSQL

Внутреннее устройство streaming replication, replication slot'ы и риск переполнения диска из-за них, компромисс доступности при синхронной репликации, конфликты hot standby, ограничения логической репликации и автоматический failover на Patroni с fencing.

> **Ключевая мысль:** PostgreSQL передаёт байты WAL, а не SQL-операторы. Физическая репликация — это побайтовое воспроизведение блоков, поэтому физический standby является точной копией — и поэтому он не может быть другой мажорной версии, другой архитектуры или выборочно реплицировать одну таблицу.

---

## Внутреннее устройство streaming replication

```
              PRIMARY                                      STANDBY
 +-------------------------------+            +-------------------------------+
 | backends -> WAL buffers       |            |                               |
 |          -> pg_wal/0000...16  |            |  walreceiver (one process)    |
 |                               |            |    |  writes to pg_wal        |
 |  walsender (one per standby)  |<==TCP 5432=|    |  fsyncs per flush        |
 |    reads WAL from disk or     | replication|    v                          |
 |    directly from WAL buffers  |  protocol  |  startup process (recovery)   |
 |                               |            |    replays WAL into           |
 |  tracks: sent/write/flush/    |            |    shared_buffers             |
 |          replay LSN per peer  |            |                               |
 +-------------------------------+            +-------------------------------+
```

**Протокол репликации** — это обычный frontend/backend-протокол с `replication=true` в startup-пакете, после чего он переходит в режим `COPY BOTH`:

| Сообщение | Направление | Содержимое |
|---|---|---|
| `START_REPLICATION <LSN>` | standby → primary | Начать стриминг с этого LSN |
| `XLogData` (`w`) | primary → standby | Диапазон байт WAL + начальный/конечный LSN + часы сервера |
| `Primary keepalive` (`k`) | primary → standby | Текущий конец WAL, флаг «требуется ответ» |
| `Standby status update` (`r`) | standby → primary | `write_lsn`, `flush_lsn`, `apply_lsn`, часы клиента |
| `Hot standby feedback` (`h`) | standby → primary | Самый старый xmin на standby (только при `hot_standby_feedback = on`) |

Как это выглядит с primary:

```sql
SELECT application_name, client_addr, state, sync_state, sync_priority,
       sent_lsn, write_lsn, flush_lsn, replay_lsn,
       pg_size_pretty(pg_wal_lsn_diff(sent_lsn, replay_lsn)) AS replay_behind,
       write_lag, flush_lag, replay_lag
FROM pg_stat_replication;
```

```
 application_name | state     | sync_state | replay_behind | write_lag | flush_lag | replay_lag
------------------+-----------+------------+---------------+-----------+-----------+-------------
 standby-a        | streaming | sync       | 0 bytes       | 00:00:00.001 | 00:00:00.002 | 00:00:00.002
 standby-b        | streaming | async      | 184 MB        | 00:00:00.004 | 00:00:00.005 | 00:04:12.883
```

И со standby:

```sql
SELECT pg_is_in_recovery(),
       pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn(),
       pg_last_xact_replay_timestamp(),
       now() - pg_last_xact_replay_timestamp() AS time_lag;
```

**`wal_keep_size` против replication slot'ов** — два механизма удержания WAL, который ещё нужен standby:

| | `wal_keep_size` (PG13+; раньше `wal_keep_segments`) | Replication slot |
|---|---|---|
| Основа удержания | Фиксированный бюджет в байтах сверх `max_wal_size` | Ровно то, что потребитель ещё не подтвердил |
| Кончится ли диск на primary, если standby лежит? | Нет — удержание ограничено | **Да**, без ограничения, если не задан `max_slot_wal_keep_size` |
| Standby слишком сильно отстал? | Ломается с `requested WAL segment ... has already been removed` | Никогда (в этом и смысл) |
| Переживает рестарт/долгий простой standby | Только в пределах бюджета | Да |
| Рекомендация | Как запас прочности вместе со slot'ом | Основной механизм, **всегда с `max_slot_wal_keep_size`** |

**Подводный камень:** `wal_keep_size` не заменяет архивирование WAL. Standby, выпавший за окно удержания при отсутствии архива и slot'а, придётся пересоздавать с нуля (`pg_basebackup`) — на базе в несколько терабайт это часы уязвимости с одной репликой меньше.

---

## Replication slot'ы подробно

Slot — это серверная, переживающая сбой запись «этот потребитель подтвердил получение до LSN X». Primary не удалит WAL дальше этой точки.

```sql
-- Физический
SELECT pg_create_physical_replication_slot('standby_a', true);  -- true = зарезервировать WAL сразу
-- Логический
SELECT pg_create_logical_replication_slot('cdc_orders', 'pgoutput');

SELECT slot_name, slot_type, plugin, active, active_pid,
       xmin, catalog_xmin, restart_lsn, confirmed_flush_lsn,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS wal_retained,
       wal_status, safe_wal_size            -- PG13+
FROM pg_replication_slots;
```

| Колонка | Физический slot | Логический slot |
|---|---|---|
| `restart_lsn` | Самый старый WAL, который может ещё понадобиться потребителю | То же, плюс точка начала декодирования |
| `xmin` | Сдерживает VACUUM на пользовательских таблицах (только с `hot_standby_feedback`) | Обычно NULL |
| `catalog_xmin` | NULL | **Сдерживает VACUUM на системных каталогах** — нужно для декодирования старых кортежей |
| `confirmed_flush_lsn` | NULL | Последний LSN, подтверждённый подписчиком |
| `wal_status` | `reserved` / `extended` / `unreserved` / `lost` | то же |

**Риск переполнения диска из-за брошенного slot'а:**

```
standby decommissioned / subscriber deleted / CDC consumer crashed
        |
        v
  slot remains, active = false, restart_lsn frozen
        |
        v
  primary retains EVERY WAL segment since restart_lsn, forever
        |   (max_wal_size does NOT apply -- slots override it)
        v
  pg_wal grows until the filesystem is full
        |
        v
  PANIC: could not write to file ... No space left on device  -> primary DOWN
```

**Предохранительный клапан (PG13+):**

```sql
ALTER SYSTEM SET max_slot_wal_keep_size = '64GB';
SELECT pg_reload_conf();
```

- Когда удержание для slot'а превысило бы это значение, primary **инвалидирует slot** (`wal_status = 'lost'`) и переиспользует WAL.
- Потребитель после этого ломается и должен быть пересоздан — осознанный и правильный размен: **одна сломанная реплика лучше мёртвого primary**.
- `safe_wal_size` показывает оставшийся запас до инвалидации; алертите, когда он приближается к нулю.

```sql
-- Запрос для алерта: неактивные slot'ы и slot'ы, близкие к инвалидации
SELECT slot_name, slot_type, active, wal_status,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained,
       pg_size_pretty(safe_wal_size) AS headroom
FROM pg_replication_slots
WHERE NOT active OR wal_status <> 'reserved';

-- Удалить slot, который точно мёртв (изменяющее действие — проверьте перед запуском):
SELECT pg_drop_replication_slot('old_standby_c');
```

**Подводный камень:** *логический* slot также удерживает `catalog_xmin`, который блокирует VACUUM на системных каталогах по всему кластеру. Поэтому брошенный логический slot вызывает bloat каталогов и со временем добавляет давления к XID wraparound — в дополнение к заполнению `pg_wal`. Физические slot'ы бьют только по диску, если не включён `hot_standby_feedback`.

---

## Синхронная репликация

```ini
# postgresql.conf на PRIMARY
synchronous_standby_names = 'ANY 2 (standby_a, standby_b, standby_c)'
synchronous_commit = on
```

С этими именами сопоставляется `application_name` из `primary_conninfo` на standby.

| Синтаксис | Значение |
|---|---|
| `'standby_a'` | Ровно этот один standby; коммиты блокируются, если его нет |
| `'FIRST 2 (a, b, c)'` | Подтвердить должны **первые 2 доступных по приоритету в списке**. Порядок важен |
| `'ANY 2 (a, b, c)'` | **Кворум:** любые 2 из 3. Порядок не важен. Отказоустойчивая форма |
| `'ANY 1 (a, b)'` | Любой один из двух; переживает потерю любого standby |
| `'*'` | Любой подключённый standby (редко то, что нужно) |
| `''` (пусто) | Синхронная репликация отключена |

```sql
SELECT application_name, sync_state, sync_priority FROM pg_stat_replication;
-- sync_state: sync | potential | async | quorum
```

**Компромисс доступности, сформулированный точно:**

| Конфигурация | Durability | Что происходит при гибели sync standby |
|---|---|---|
| `'standby_a'`, 1 standby | Нулевая потеря данных при потере диска primary | **Все коммиты зависают бесконечно.** Primary фактически лежит |
| `'ANY 1 (a, b)'`, 2 standby | Нулевая потеря данных | Переживает потерю одного; зависает, если умерли оба |
| `'ANY 2 (a, b, c)'`, 3 standby | Нулевая потеря данных, переносит 1 отказ | Переживает потерю одного; зависает, если умерли два |
| `''` (async) | Потеря данных до `replay_lag` при потере primary | Ничего — primary не затронут |

> **Ключевая мысль:** если требуется `N` синхронных standby из `M` всего, нужно `M ≥ N + 1`, чтобы пережить отказ любого одного standby без блокировки записи. `synchronous_standby_names = 'standby_a'` ровно с одним standby превращает каждый сбой standby в полный отказ записи, поэтому почти каждая production-конфигурация с синхронной репликацией использует кворумную форму `ANY k (…)` хотя бы с одним запасным.

**Аварийные выходы, когда коммиты зависли:**

```sql
-- Немедленно деградировать до async (открывается окно потери данных; осознанный выбор).
ALTER SYSTEM SET synchronous_standby_names = '';
SELECT pg_reload_conf();     -- достаточно reload, рестарт не нужен

-- Или освободить одну bulk-задачу, не меняя дефолт кластера:
BEGIN;
SET LOCAL synchronous_commit = 'local';
COPY staging FROM '/tmp/bulk.csv';
COMMIT;
```

> **Подводный камень:** отмена запроса, ожидающего синхронной репликации (Ctrl-C / `pg_cancel_backend`), возвращает `WARNING: canceling wait for synchronous replication` — и транзакция **всё равно закоммичена локально**.
>
> - **Взгляд клиента** — видимый сбой для транзакции, которая на самом деле успешна локально и может существовать или не существовать после failover.
> - **Меры** — `synchronous_mode_strict` в Patroni и идемпотентность на уровне приложения существуют именно из-за этого окна.

---

## Конфликты hot standby

Standby непрерывно воспроизводит WAL и одновременно обслуживает запросы на чтение. Эти два процесса могут конфликтовать: replay хочет удалить версию строки, которую выполняющийся на standby запрос ещё должен видеть.

**Типы конфликтов** (`pg_stat_database_conflicts`):

| Колонка | Причина |
|---|---|
| `confl_snapshot` | Воспроизведение очистки VACUUM, удаляющей кортежи, нужные snapshot'у запроса |
| `confl_lock` | Воспроизведение DDL с `ACCESS EXCLUSIVE` на relation, которую читает запрос |
| `confl_tablespace` | Воспроизведение `DROP TABLESPACE`, где лежат временные файлы запроса |
| `confl_bufferpin` | Replay нужен buffer pin, который удерживает запрос |
| `confl_deadlock` | Replay и запрос попали в deadlock на buffer pin'ах |

```sql
SELECT datname, confl_snapshot, confl_lock, confl_bufferpin,
       confl_deadlock, confl_tablespace
FROM pg_stat_database_conflicts WHERE datname = current_database();
```

Клиент видит:

```
ERROR:  canceling statement due to conflict with recovery
DETAIL: User query might have needed to see row versions that must be removed.
```

**Три взаимоисключающие меры, у каждой своя цена:**

| Настройка | Где | Эффект | Цена |
|---|---|---|---|
| `max_standby_streaming_delay = 30s` (по умолчанию) | standby | Приостановить replay до 30 с, чтобы запрос успел завершиться | **Отставание репликации** до этого значения; `-1` = ждать вечно |
| `max_standby_archive_delay` | standby | То же для WAL, читаемого из архива | То же |
| `hot_standby_feedback = on` | standby | Standby сообщает свой самый старый xmin на primary; VACUUM на primary не удаляет эти строки | **Bloat на primary** |
| `vacuum_defer_cleanup_age` | primary | Глобально отложить очистку на N транзакций | Bloat, менее прицельно (удалён в PG16) |

> **Ключевая мысль:** вы выбираете ровно один из трёх режимов отказа — запросы отменяются, standby отстаёт или primary раздувается. Конфигурации, избегающей всех трёх, не существует, потому что лежащий в основе конфликт физический: primary не может одновременно освободить место и сохранить его.

```sql
-- На primary посмотрите, какой standby сдерживает очистку:
SELECT application_name, backend_xmin, age(backend_xmin) AS xid_age
FROM pg_stat_replication WHERE backend_xmin IS NOT NULL;
```

**Подводный камень:** `hot_standby_feedback = on` плюс аналитик, запустивший 6-часовой запрос на read replica, будут раздувать таблицы *primary* 6 часов — точно так же, как 6-часовая транзакция на самом primary. Команды добавляют read replica, чтобы защитить primary от отчётной нагрузки, а потом этой одной настройкой снова их связывают. Сочетайте её со `statement_timeout` для отчётной роли на реплике.

---

## Внутреннее устройство логической репликации

```
 PRIMARY (publisher)                             SUBSCRIBER
 +---------------------------------+     +-----------------------------------+
 | WAL (wal_level = logical)       |     | logical replication worker        |
 |   |                             |     |   -> applies INSERT/UPDATE/DELETE |
 |   v                             |     |      as regular SQL-level changes |
 | logical decoding                |     |                                   |
 |   reorder buffer: reassembles   |     | tablesync worker (initial COPY,   |
 |   WAL into per-transaction,     |     |   one per table, parallel)        |
 |   commit-order change streams   |     |                                   |
 |   |                             |     |                                   |
 |   v                             |     |                                   |
 | output plugin (pgoutput /       |---->|                                   |
 |   wal2json / decoderbufs)       | slot|                                   |
 +---------------------------------+     +-----------------------------------+
```

```sql
-- Publisher
ALTER SYSTEM SET wal_level = 'logical';   -- требует рестарта
CREATE PUBLICATION orders_pub FOR TABLE public.orders, public.order_items;
ALTER TABLE public.orders REPLICA IDENTITY FULL;   -- если нет PK

-- Subscriber
CREATE SUBSCRIPTION orders_sub
  CONNECTION 'host=primary dbname=app user=repl password=...'
  PUBLICATION orders_pub
  WITH (copy_data = true, streaming = on, origin = 'none');   -- streaming: PG14+, origin: PG16+

-- Мониторинг
SELECT subname, pid, received_lsn, latest_end_lsn, last_msg_receipt_time
FROM pg_stat_subscription;
SELECT * FROM pg_stat_replication_slots;   -- PG14+: spill_txns, spill_bytes, stream_txns
```

**Что логическая репликация НЕ реплицирует:**

| Не реплицируется | Последствие | Обходное решение |
|---|---|---|
| **DDL** (`ALTER TABLE`, `CREATE INDEX`, …) | Колонка, добавленная на publisher, не появляется на subscriber; apply ломается на первой же строке, ссылающейся на неё | Применяйте DDL **сначала** на subscriber, потом на publisher. Ядро PostgreSQL не реплицирует DDL, включая PG18; автоматизировать это можно инструментами вроде pgl_ddl_deploy |
| **Sequences** | Состояние `nextval` не передаётся. После switchover sequences на новом primary стартуют с устаревшего значения → ошибки duplicate key | Вручную `setval()` при cutover; это обязательный шаг в любом runbook обновления через логическую репликацию |
| **Large objects** (`pg_largeobject`) | Молча отсутствуют | Мигрировать отдельно |
| **`TRUNCATE`** до PG11 | Построчные удаления реплицировались, truncate — нет | PG11+ реплицирует его при `publish = 'truncate'` |
| **Таблицы без PK или `REPLICA IDENTITY`** | `UPDATE`/`DELETE` падают: `cannot update table ... because it does not have a replica identity` | Добавить PK или `REPLICA IDENTITY FULL` (дорого: вся старая строка в WAL) |

**Варианты `REPLICA IDENTITY`:**

| Настройка | WAL для UPDATE/DELETE содержит | Применение |
|---|---|---|
| `DEFAULT` | Колонки первичного ключа старой строки | Обычный случай |
| `USING INDEX idx` | Колонки этого уникального, не частичного, NOT NULL индекса | Нет PK, но есть пригодный уникальный индекс |
| `FULL` | **Всю старую строку** | Крайнее средство; большой расход WAL и O(n) поиск строки на стороне subscriber |
| `NOTHING` | Ничего | Репликация только вставок |

**Подводный камень:** самый большой эксплуатационный сюрприз логической репликации — забытая sequence. Мажорное обновление через логическую репликацию, прошедшее все проверки сравнения данных, всё равно сломается через секунды после cutover с нарушением первичного ключа на каждой вставке, потому что `setval()` на subscriber не выполнили. Внесите это в cutover-скрипт, а не в текст runbook.

---

## Patroni: каноническая HA-архитектура

```
                     +---------------------------------+
                     |   DCS: etcd / Consul / ZooKeeper|
                     |   /service/mycluster/leader     |  <- TTL key, 30 s
                     |   /service/mycluster/members/*  |
                     |   /service/mycluster/config     |
                     |   /service/mycluster/history    |
                     +---------------------------------+
                        ^            ^             ^
          (renew leader | lock)      | (watch)     |
                        |            |             |
              +---------+--+   +-----+------+  +---+--------+
              | node-1     |   | node-2     |  | node-3     |
              | patroni    |   | patroni    |  | patroni    |
              |  + postgres|   |  + postgres|  |  + postgres|
              |  LEADER    |   |  REPLICA   |  |  REPLICA   |
              |  watchdog  |   |            |  |            |
              |  /dev/wd0  |   |            |  |            |
              +------------+   +------------+  +------------+
                        ^            ^             ^
                        |            |             |
              +---------+------------+-------------+---------+
              | HAProxy / pgbouncer, routed by Patroni's     |
              | REST health endpoints: /primary /replica     |
              +----------------------------------------------+
```

| Компонент | Ответственность |
|---|---|
| **DCS** | Хранит единственный источник истины: кто лидер. У ключа лидера есть TTL, и продлевать его может только лидер |
| **Patroni agent** | Управляет своим локальным PostgreSQL (start/stop/promote/`pg_rewind`/rebuild), продлевает ключ лидера или борется за него, отдаёт REST API |
| **Watchdog** (`/dev/watchdog`) | Аппаратный/softdog таймер, который лидер должен «гладить». Если Patroni перестаёт это делать, **ядро перезагружает узел** — это механизм fencing |
| **Router** (HAProxy/pgbouncer) | Опрашивает `GET /primary` (200 только на лидере) и `GET /replica`, чтобы клиенты всегда попадали на текущего лидера |

Ключевая конфигурация:

```yaml
scope: mycluster
namespace: /service/
name: node-1

restapi:
  listen: 0.0.0.0:8008
  connect_address: node-1:8008

etcd3:
  hosts: [etcd-1:2379, etcd-2:2379, etcd-3:2379]

bootstrap:
  dcs:
    ttl: 30                      # время жизни ключа лидера
    loop_wait: 10                # цикл агента
    retry_timeout: 10            # таймаут операций DCS/PG
    maximum_lag_on_failover: 1048576   # 1 MB: реплики с большим отставанием нельзя продвигать
    synchronous_mode: true
    synchronous_mode_strict: false     # true = отказывать в записи вместо деградации до async
    postgresql:
      use_pg_rewind: true
      use_slots: true
      parameters:
        wal_level: replica
        hot_standby: 'on'
        max_wal_senders: 10
        max_replication_slots: 10

postgresql:
  listen: 0.0.0.0:5432
  data_dir: /var/lib/postgresql/17/main
  pg_hba:
    - host replication replicator 10.0.0.0/8 scram-sha-256
  authentication:
    replication: {username: replicator, password: '***'}

watchdog:
  mode: required                 # отказаться работать лидером без рабочего watchdog
  device: /dev/watchdog
  safety_margin: 5
```

**Временной инвариант, делающий fencing безопасным:**

```
ttl (30) >= loop_wait (10) + 2 * retry_timeout (10)
watchdog timeout = ttl - safety_margin = 25 s

  => the old leader's kernel reboots it at T+25 s
  => the new leader cannot acquire the DCS key before T+30 s
  => the two windows never overlap => no split brain
```

**Подводный камень:** `watchdog: mode: automatic` молча продолжает работу без fencing, если `/dev/watchdog` недоступен (нет модуля `softdog`, контейнер без устройства). Используйте `mode: required` в production — кластер Patroni, который *считает*, что защищён fencing, но не защищён, имеет строго худшие свойства безопасности, чем заведомо незащищённый, потому что оператор перестаёт проектировать с оглядкой на split brain.

---

## Timeline'ы и `pg_rewind`

Каждый promotion увеличивает **timeline ID**, создавая точку ветвления, записанную в файле `.history` в `pg_wal` и в архиве:

```
$ cat /archive/00000003.history
1       0/3000098       no recovery target specified
2       0/5A12F40       no recovery target specified
```

```
            timeline 1
  ...---A---B---C---D---E      <- старый primary продолжал писать D, E после сетевого разделения
             \
              \ promotion at B
               +---C'---D'---F   timeline 2 (new primary)
```

- D и E старого primary существуют только в timeline 1 и **потеряны** — они так и не были реплицированы.
- Чтобы вернуться в кластер, старый primary должен отбросить всё после точки расхождения B.

**`pg_rewind`** делает именно это, без полного base backup:

```bash
# Старый primary должен быть остановлен (PG13+ сам восстановит некорректно остановленный), и на нём должно быть
# wal_log_hints = on ИЛИ включены data checksums (initdb -k).
pg_ctl -D /var/lib/postgresql/17/main stop -m fast

pg_rewind --target-pgdata=/var/lib/postgresql/17/main \
          --source-server='host=new-primary port=5432 user=postgres dbname=postgres' \
          --progress --restore-target-wal
```

| Шаг | Что делает `pg_rewind` |
|---|---|
| 1 | Читает оба `pg_control`, находит по истории timeline последний общий checkpoint |
| 2 | Сканирует WAL целевого узла с этой точки, составляя список **всех блоков, изменённых** на разошедшейся ветке |
| 3 | Копирует с источника только эти блоки (плюс все конфиги, clog и прочие не-relation файлы) |
| 4 | Оставляет целевой узел в состоянии, где обычное воспроизведение WAL с источника доделывает работу |

| Требование | Почему |
|---|---|
| `wal_log_hints = on` **или** data checksums | Изменения страниц только из-за hint bits должны попадать в WAL, иначе список блоков неполон |
| Целевой сервер остановлен | Он должен быть остановлен корректно; после некорректной остановки PG13+ сам выполняет crash recovery (`--no-ensure-shutdown` это отключает) |
| Та же мажорная версия, тот же system identifier | Это физическая операция |
| Источник впереди на новом timeline | Иначе откатываться не к чему |

Patroni вызывает `pg_rewind` автоматически при `use_pg_rewind: true` и откатывается на `pg_basebackup` (полное пересоздание), если тот не сработал.

**Подводный камень:** `pg_rewind` копирует блоки, но **не** проверяет результат по источнику. Если источник сам слегка неконсистентен или `wal_log_hints` был выключен в какой-то момент истории целевого узла, вы получите молча разошедшуюся реплику. Запуск `pg_checksums --check` и сравнение количества строк после rewind — дешёвая страховка.

---

## Разобранный пример: failover в Patroni по шагам

**Исходные данные:** 3 узла (`node-1` — лидер, `node-2`/`node-3` — реплики), etcd из 3 узлов, `ttl: 30`, `loop_wait: 10`, `retry_timeout: 10`, `synchronous_mode: true`, `maximum_lag_on_failover: 1MB`, watchdog `required`. HAProxy направляет порт 5000 → `/primary`, 5001 → `/replica`.

**Триггер в `T+0`:** `node-1` полностью теряет сетевой uplink. PostgreSQL на нём всё ещё работает и принимает локальные соединения.

| Время | Узел | Что происходит |
|---|---|---|
| T+0 | node-1 | Uplink упал. TCP-соединения клиентов с ним начинают зависать |
| T+0 | etcd | Ключ лидера `/service/mycluster/leader = node-1`, TTL 30 с, последнее продление в T−3 |
| T+7 | node-1 patroni | Цикл `loop_wait`: пытается продлить ключ лидера, таймаут по `retry_timeout=10` |
| T+17 | node-1 patroni | Вторая попытка продления не удаётся. Patroni заключает, что потерял кворум DCS, и начинает **демотировать** свой PostgreSQL в read-only; перестаёт гладить watchdog |
| T+17 | node-2/3 patroni | Видят, что ключ лидера ещё есть, но не продлевается; продолжают работать репликами, пока без действий |
| T+25 | node-1 kernel | Таймер watchdog (ttl 30 − safety_margin 5) истекает → **жёсткая перезагрузка**. PostgreSQL больше нет. Это и есть fence |
| T+30 | etcd | Ключ лидера **истекает**. Место вакантно |
| T+30 | node-2, node-3 | Оба обнаруживают вакансию и начинают гонку за лидерство |
| T+31 | node-2/3 | Каждый запрашивает у другого REST `/patroni` ради `xlog.received_location`. node-2: `0/7A41C880`; node-3: `0/7A41C880` (оба sync standby, идентичны). node-2 побеждает в tie-break по `maximum_lag_on_failover` + первым выполнив CAS |
| T+31 | node-2 | Атомарный compare-and-swap создаёт `/service/mycluster/leader = node-2` — etcd гарантирует только одного победителя |
| T+32 | node-2 | Выполняет `pg_ctl promote`. PostgreSQL доигрывает полученный WAL, пишет `00000004.history`, переходит на **timeline 4**, открывается на запись |
| T+32 | node-2 | Patroni переписывает `synchronous_standby_names` в `'node-3'`, обновляет ключ `/sync` в DCS |
| T+33 | node-3 | Видит нового лидера; переписывает `primary_conninfo` на `host=node-2`, делает reload, переподключает walreceiver, следует за timeline 4 |
| T+34 | HAProxy | Следующий health check: `GET node-2:8008/primary` → 200, `node-1` → connection refused. Запись теперь идёт на node-2 |
| T+41 | клиенты | Переподключаются (зависит от пула). **Общий простой записи: ~34–45 с** |
| T+95 | node-1 | Заканчивает перезагрузку. Patroni стартует, видит, что лидер = node-2, а его собственный timeline 3 разошёлся |
| T+97 | node-1 | `use_pg_rewind: true` → запускает `pg_rewind` против node-2, отбрасывает свой разошедшийся WAL, стартует репликой на timeline 4 |
| T+140 | кластер | Снова 1 лидер + 2 реплики, синхронный кворум восстановлен |

```bash
patronictl -c /etc/patroni.yml list
# + Cluster: mycluster (7362...) -----+----+-----------+
# | Member | Host   | Role    | State     | TL | Lag in MB |
# +--------+--------+---------+-----------+----+-----------+
# | node-1 | node-1 | Replica | streaming |  4 |         0 |
# | node-2 | node-2 | Leader  | running   |  4 |           |
# | node-3 | node-3 | Sync    | streaming |  4 |         0 |
# +--------+--------+---------+-----------+----+-----------+
```

### Контрфактический сценарий: то же событие без fencing

Если `watchdog: mode: off`, а uplink `node-1` сломан лишь *частично* — он не достаёт до etcd, но серверы приложений по другому пути всё ещё достают до него:

| Время | Без fencing |
|---|---|
| T+17 | Patroni на node-1 начинает demotion — но она требует остановки/перенастройки PostgreSQL, которая может зависнуть на загруженном shutdown, или сам процесс Patroni может быть застопорен (I/O wait, OOM, приостановленный контейнер) |
| T+30 | node-2 делает promote. **Теперь два экземпляра PostgreSQL принимают запись** |
| T+30…T+N | Заказы пишутся в node-1 на timeline 3; заказы пишутся в node-2 на timeline 4. Оба выдают одинаковые значения sequence. Оба подтверждают клиентам |
| T+N | Сеть восстанавливается. Patroni на node-1 наконец замечает это и запускает `pg_rewind` |
| T+N | **`pg_rewind` отбрасывает все транзакции, принятые node-1 во время разделения.** Они исчезли навсегда, нигде без единой ошибки — записавшие их клиенты получили успешные коммиты |

> **Ключевая мысль:** split brain в PostgreSQL не порождает merge conflict или видимую ошибку. Он порождает *молча отброшенные, уже подтверждённые коммиты* в момент, когда кластер снова сходится. Watchdog существует потому, что «Patroni сам себя демотирует» — это программное обещание, а программу можно застопорить; таймер watchdog в ядре — нельзя.

> **Подводный камень:** `maximum_lag_on_failover` оценивается по **полученному** LSN кандидата, а не по воспроизведённому.
>
> - **Сценарий** — async-реплика получила 900 KB WAL, но на 10 минут отстаёт по *replay* (заблокирована долгим запросом или медленным диском); при пороге 1 MB её всё ещё можно продвинуть.
> - **Эффект** — она делает promote, а затем десять минут доигрывает WAL, прежде чем сможет обслуживать трафик, превращая 35-секундный failover в 10-минутный.
> - **Правило** — мониторьте `replay_lag` отдельно; считайте `maximum_lag_on_failover` границей потери данных, а не границей доступности.

---

## Перекрёстные ссылки

- `wal-checkpoints-and-durability.deep-dive.md` — уровни `synchronous_commit`, механика WAL, который передаёт протокол репликации.
- `mvcc-and-vacuum-internals.deep-dive.md` — почему `hot_standby_feedback` вызывает bloat (горизонт xmin).
- `pitr-and-backup-tooling.deep-dive.md` — файлы истории timeline в архиве и `pg_basebackup` для создания реплик.
- `postgresql-troubleshooting-playbook.deep-dive.md` — разборы симптомов: отставание репликации и заполнение диска из-за slot'ов.
- `../../12-databases-storage/deep-dives/replication-consistency-cap-theorem.deep-dive.md` — общая постановка consistency/availability, которую конкретизирует этот файл.
