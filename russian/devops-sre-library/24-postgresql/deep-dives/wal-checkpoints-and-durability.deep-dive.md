# Глубокое погружение: WAL, checkpoint'ы и надёжность хранения

Write-ahead log — это одновременно механизм crash recovery PostgreSQL, транспорт репликации и источник для PITR. Этот файл разбирает физический путь записи, точную гарантию надёжности каждого уровня `synchronous_commit`, поведение checkpoint'ов и режим сбоя архивации, заполняющий диск.

> **Ключевая мысль:** WAL — единственное, что обязано достичь надёжного хранилища в момент коммита. Страницы данных — нет. Весь тюнинг checkpoint'ов — это торг о том, *когда* разрешено выполнять отложенную запись страниц данных.

---

## Записи WAL и LSN

**LSN (Log Sequence Number)** — это 64-битное смещение в байтах внутри условно бесконечного потока WAL, выводимое двумя шестнадцатеричными половинами:

```
       0/16B3A58
       ^   ^
       |   +-- low 32 bits  (byte offset within the 4 GB segment group)
       +------ high 32 bits
```

```sql
SELECT pg_current_wal_lsn();                              -- 0/16B3A58
SELECT pg_walfile_name(pg_current_wal_lsn());             -- 000000010000000000000016
SELECT pg_wal_lsn_diff('0/17000000','0/16B3A58');         -- 3458472  (байты)
SELECT pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained,
       slot_name FROM pg_replication_slots;
```

**Именование WAL-файлов** — `TTTTTTTTXXXXXXXXYYYYYYYY`, 24 hex-символа: 8 на **timeline**, 8 на старшую половину LSN, 8 на номер сегмента. Размер сегмента по умолчанию 16 МБ (`--wal-segsize` при `initdb` позволяет задать 1 МБ–1 ГБ).

**Структура записи WAL:**

| Часть | Содержимое |
|---|---|
| Заголовок `XLogRecord` | `xl_tot_len`, `xl_xid`, `xl_prev` (обратная ссылка на предыдущую запись), `xl_info`, `xl_rmid` (resource manager), `xl_crc` |
| Ссылки на блоки | На каждую затронутую страницу: relfilenode, fork, номер блока и либо дельта, либо **полный образ страницы** |
| Основные данные | Payload, специфичный для resource manager (сам кортеж, ключ индекса, запись о коммите, …) |

- **`xl_prev` связывает все записи в цепочку назад** — recovery определяет конец валидного WAL по тому, что обратная ссылка или CRC перестают совпадать; так безопасно отбрасывается частично записанная последняя запись.
- **`pg_waldump`** декодирует его и незаменим при диагностике того, что сгенерировало объём WAL:

```bash
pg_waldump -p /var/lib/postgresql/17/main/pg_wal \
  --start 0/16000000 --end 0/17000000 --stats=record
# Type                     N      (%)    Record size   (%)  FPI size   (%)
# Heap/HOT_UPDATE      41203  (38.1)        3,214,634 (21.4) 18,442,240 (61.2)
# Btree/INSERT_LEAF    29884  (27.6)        1,912,576 (12.7)  6,103,040 (20.3)
```

**Подводный камень:** `pg_current_wal_lsn()` на standby вызывает ошибку — вместо неё standby предоставляют `pg_last_wal_receive_lsn()` и `pg_last_wal_replay_lsn()`. Скрипты мониторинга без ветвления по `pg_is_in_recovery()` молча ломаются при failover.

---

## Путь записи

```
 backend: INSERT/UPDATE
      |
      | 1. pin + modify the data page in shared_buffers   (page now DIRTY)
      | 2. build the WAL record, copy into the WAL BUFFER (wal_buffers, shared)
      v
 COMMIT
      |
      | 3. XLogFlush(commit_lsn): write() WAL buffer -> OS page cache
      | 4. fsync()/fdatasync() the WAL segment file  <-- the durability point
      | 5. (if synchronous replication) wait for standby ack
      v
 client receives COMMIT ack
      .
      .  (later, asynchronously)
      .
 bgwriter / checkpointer: write dirty DATA pages to the OS, then fsync at checkpoint
```

| Правило | Формулировка |
|---|---|
| **WAL-before-data** | Грязная страница данных не может попасть на диск раньше, чем сброшена запись WAL, описывающая её изменение. Обеспечивается сравнением `pd_lsn` страницы с позицией flush WAL. |
| **Commit = WAL надёжно сохранён** | Коммит подтверждается, как только WAL до commit LSN прошёл fsync (и подтверждён sync standby). Страницы данных могут ещё минутами оставаться грязными в памяти. |
| **Recovery = replay** | При падении — redo вперёд от REDO-указателя последнего checkpoint. Потерянные из памяти страницы данных восстанавливаются из WAL. |

Соответствующие настройки:

| Параметр | По умолчанию | Примечание |
|---|---|---|
| `wal_buffers` | `-1` → 1/32 от `shared_buffers`, максимум 16 МБ | Поднимайте до 64 МБ на системах с очень высокой частотой коммитов |
| `wal_writer_delay` | 200 ms | Интервал фонового flush WAL writer |
| `wal_level` | `replica` | `minimal` / `replica` / `logical` |
| `wal_sync_method` | зависит от платформы | `fdatasync` на Linux; проверяйте через `pg_test_fsync` |
| `fsync` | `on` | **Никогда не выключайте в production.** Off = повреждение данных при потере питания, а не просто их потеря |
| `full_page_writes` | `on` | См. ниже |
| `wal_compression` | `off` (PG15+ принимает `lz4`/`zstd`) | Сжимает только полные образы страниц |

```bash
# Измерьте, что реально даёт ваше хранилище, — запускайте до выбора настроек fsync
pg_test_fsync -f /var/lib/postgresql/17/main/pg_wal/testfile
#  fdatasync            12,431.882 ops/sec      80 usecs/op    <- хороший NVMe
#  fdatasync               118.402 ops/sec    8446 usecs/op    <- вращающийся диск / плохой EBS
```

**Подводный камень:** `fsync = off` иногда советуют для «нагрузочного тестирования» или «реплики, которую можно пересобрать». Это не просто риск потерять свежие коммиты — это риск получить *невосстановимый, внутренне несогласованный кластер* после падения ОС или потери питания, потому что страницы данных могут попасть на диск раньше своего WAL. Безопасный способ обменять надёжность на скорость — `synchronous_commit = off`; `fsync = off` таковым не является.

---

## Уровни `synchronous_commit` полностью

```sql
SET synchronous_commit = 'off';            -- на сессию
ALTER DATABASE reporting SET synchronous_commit = 'off';
ALTER SYSTEM SET synchronous_commit = 'remote_apply';
```

| Значение | Чего ждёт | Переживает падение ОС primary | Переживает потерю диска primary | Окно потери | Типичное применение |
|---|---|---|---|---|---|
| `off` | Ничего — коммит возвращается сразу, WAL сбрасывается в фоне | **Нет** | Нет | теряется до `3 × wal_writer_delay` (≈600 мс) закоммиченных транзакций | Высокообъёмный ingest, audit-логи, всё, что можно переиграть |
| `local` | Только локальный fsync WAL (игнорирует sync standby, даже если настроены) | Да | Нет | Локально — нет | Bulk load на кластере, который в остальном синхронный |
| `on` (по умолчанию, без sync standby) | Локальный fsync WAL | Да | Нет | Локально — нет | По умолчанию |
| `on` (с `synchronous_standby_names`) | Локальный fsync **+** standby **записал в ОС** и **сделал fsync** своего WAL | Да | Да | Нет, если диск standby уцелел | Стандартный синхронный HA |
| `remote_write` | Локальный fsync + standby сделал `write()` WAL в **кэш ОС** (без fsync) | Да | Да, если заодно не упала ОС standby | Данные теряются только при *одновременной* потере диска primary и падении ОС standby | Более дешёвая sync-репликация |
| `remote_apply` | Локальный fsync + standby сделал fsync **и проиграл** WAL | Да | Да | Нет | Read-your-writes на read-реплике |

```
                 primary                              standby
 off          [buffer]  --ack-->                        n/a
 local        [buffer]->[fsync] --ack-->                n/a
 remote_write [buffer]->[fsync] ----------> [OS cache]  --ack-->
 on           [buffer]->[fsync] ----------> [OS]->[fsync] --ack-->
 remote_apply [buffer]->[fsync] ----------> [OS]->[fsync]->[replay] --ack-->
                 ^                                        ^
                 +--------- latency grows left to right --+
```

- **`off` действует на уровне транзакции и безопасен в определённом смысле** — он никогда не вызывает повреждений или torn pages, только потерю самых свежих коммитов. База всегда поднимается согласованной.
- **`remote_apply` добавляет задержку replay на standby к каждому коммиту**, а replay на standby может быть приостановлен конфликтующим запросом — и тогда задержка коммита на primary становится заложником поведения запросов на standby.
- **Реальный паттерн — смешанный режим:** по умолчанию для кластера `on`, а внутри транзакций массовой загрузки — `SET LOCAL synchronous_commit = 'off'`.

**Подводный камень:** `synchronous_commit = on` с заданным `synchronous_standby_names` и **нулём** здоровых standby приводит к бесконечному зависанию каждого коммита. Это сделано намеренно (это и значит «синхронный»), но превращает отказ standby в отказ primary. См. конфигурацию кворума в `postgresql-replication-and-failover.deep-dive.md`.

---

## Group Commit

Когда много backend'ов коммитят одновременно, PostgreSQL амортизирует fsync: первый backend, дошедший до `XLogFlush`, становится пишущим и сбрасывает всё содержимое WAL-буфера, одним fsync удовлетворяя всех ожидающих.

| Параметр | По умолчанию | Поведение |
|---|---|---|
| `commit_delay` | `0` µs | Лидер *спит* столько перед flush, чтобы собрать больше коммитов |
| `commit_siblings` | `5` | Применять `commit_delay`, только если активно хотя бы столько транзакций |

- **Group commit при конкурентности достаётся бесплатно** — явный тюнинг `commit_delay` оправдан лишь на хранилище с медленным fsync и высокой частотой коммитов.
- **Эмпирическое правило для `commit_delay`:** ставьте примерно половину измеренной длительности одного fsync (`pg_test_fsync`), не больше. На NVMe (fsync 80 µs) это бессмысленно; на устройстве с fsync 8 мс и 500 коммитами/с может кратно поднять пропускную способность.

**Подводный камень:** `commit_delay` добавляет задержку к *каждому* коммиту, включая случай одиночной транзакции, если условие `commit_siblings` выполнено за счёт посторонних простаивающих, но активных backend'ов. Замер p99 задержки коммита до и после обязателен, а не опционален.

---

## Full-Page Writes и torn pages

**Проблема:** страница PostgreSQL — 8 КБ; атомарная единица записи устройства хранения обычно 512 Б или 4 КБ. Падение посреди записи может оставить на странице часть секторов новыми, а часть старыми — **torn page**. Запись WAL, содержащая только дельту («измени байт 1200 этой страницы»), не может починить страницу, вторая половина которой — мусор.

**Решение:** после каждого checkpoint *первое* изменение каждой страницы записывает в WAL **полный 8-килобайтный образ страницы (FPI)**. Recovery целиком перезаписывает страницу из FPI, а затем накатывает поверх дельты.

```
checkpoint at T0
   |
   |-- first UPDATE touching page 4711 -> WAL record carries FULL 8 KB image
   |-- second UPDATE touching page 4711 -> WAL record carries only the delta (~100 B)
   |-- third  UPDATE touching page 4711 -> delta
   |
checkpoint at T1
   |
   |-- next UPDATE touching page 4711 -> FULL IMAGE AGAIN
```

| Следствие | Подробности |
|---|---|
| **Всплески объёма WAL сразу после каждого checkpoint** | «Пила» на графике байт WAL/с, точно коррелирующая с моментами checkpoint |
| **Короче интервал checkpoint = больше FPI** | Уменьшение `checkpoint_timeout` вдвое может почти удвоить объём WAL на нагрузке со случайными обновлениями |
| **`wal_compression` смягчает это** | Сжимает только FPI. `lz4` (PG15+) обычно даёт сокращение на 50–65% при ~2% CPU; `pglz` ~40% при большем расходе CPU |
| **Отключать безопасно только на ZFS/btrfs с CoW или на хранилище с гарантированной атомарностью 8 КБ** | На EBS, GCE PD и большинстве SAN такой гарантии нет — оставляйте включённым |

```sql
ALTER SYSTEM SET wal_compression = 'lz4';   -- PG15+; 'on' (=pglz) на PG9.5-14
SELECT pg_reload_conf();

-- Измерить долю FPI в вашем WAL:
SELECT wal_records, wal_fpi, wal_bytes,
       round(100.0*wal_fpi/NULLIF(wal_records,0),1) AS pct_records_with_fpi
FROM pg_stat_wal;   -- PG14+
```

**Подводный камень:** отключение `full_page_writes` ради сокращения объёма WAL — самая опасная «оптимизация» в тюнинге PostgreSQL. Она приводит не к потере данных при падении, а к **тихому повреждению страниц**, которое может не проявляться неделями и которое не исправит ни один backup, снятый после повреждения.

---

## Checkpoint'ы

Checkpoint гарантирует, что все страницы данных, загрязнённые до REDO-точки checkpoint, достигли диска, поэтому recovery никогда не понадобится WAL старше этой точки.

```
CHECKPOINT SEQUENCE
 1. Record the REDO pointer = current WAL insert position.
 2. Scan all of shared_buffers, mark every currently-dirty buffer BM_CHECKPOINT_NEEDED.
 3. Write those buffers out, SPREAD over checkpoint_completion_target of the interval.
 4. fsync every file that was written (the "sync phase" — historically the latency spike).
 5. Write the checkpoint WAL record; update pg_control.
 6. Recycle/remove WAL segments older than the new REDO point (bounded by max_wal_size,
    wal_keep_size, replication slots, and archive status).
```

**Два независимых триггера:**

| Триггер | Параметр | Счётчик `pg_stat_bgwriter` (PG16 и старше) |
|---|---|---|
| Истекло время | `checkpoint_timeout` (по умолчанию **5 min**, часто ставят 15–30 мин) | `checkpoints_timed` |
| Объём WAL с последнего checkpoint превысил бюджет | `max_wal_size` (по умолчанию **1 GB**, часто 16–64 ГБ) | `checkpoints_req` |
| Явный | `CHECKPOINT;`, shutdown, `pg_basebackup`, `pg_backup_start` | `checkpoints_req` |

> **Ключевая мысль:** если `checkpoints_req` существенно превышает `checkpoints_timed`, значит `max_wal_size` слишком мал. Базу вынуждает делать checkpoint давление WAL, а не предсказуемое расписание, что максимизирует объём FPI и концентрирует I/O.

**Растянутые checkpoint'ы:** `checkpoint_completion_target` (по умолчанию **0.9** с PG14, ранее **0.5**) задаёт, на какую долю интервала нужно растянуть фазу записи.

```
checkpoint_timeout = 15 min, completion_target = 0.9

 |<----------------- 15 min -------------------->|
 |<--------- 13.5 min of spread writes ------->|  |
 [checkpoint start]                          [sync][idle][next checkpoint]
                                               ^
                                   fsync storm still concentrated here
```

**Checkpointer и background writer:**

| | Checkpointer | Background writer |
|---|---|---|
| Цель | Ограничить время crash recovery; сделать WAL пригодным для переиспользования | Держать наготове чистые буферы, чтобы backend'ы не писали свои сами |
| Что пишет | Все буферы, грязные на старте checkpoint | Тонкий поток с конца clock-sweep, где буферы «вот-вот вытеснят» |
| Параметры | `checkpoint_timeout`, `max_wal_size`, `checkpoint_completion_target`, `checkpoint_flush_after` | `bgwriter_delay` (200 ms), `bgwriter_lru_maxpages` (100), `bgwriter_lru_multiplier` (2.0), `bgwriter_flush_after` |
| Режим отказа | I/O-шторм в фазе sync | Backend'ы пишут сами (`buffers_backend`) — худший случай, так как это тормозит выполнение запросов |

```sql
-- PG16 и старше. PG17+: pg_stat_checkpointer (num_timed, num_requested); buffers_backend* -> pg_stat_io
SELECT checkpoints_timed, checkpoints_req,
       round(100.0*checkpoints_req/NULLIF(checkpoints_timed+checkpoints_req,0),1) AS pct_forced,
       checkpoint_write_time, checkpoint_sync_time,
       buffers_checkpoint, buffers_clean, buffers_backend, buffers_backend_fsync,
       maxwritten_clean
FROM pg_stat_bgwriter;
```

| Счётчик | Что означает плохое значение |
|---|---|
| `buffers_backend` велик относительно `buffers_clean` | bgwriter слишком робок — поднимите `bgwriter_lru_maxpages`, уменьшите `bgwriter_delay` |
| `buffers_backend_fsync > 0` | Переполнилась очередь запросов fsync; backend'ы делали fsync сами. Всегда патология |
| `maxwritten_clean` велик | bgwriter раз за разом упирался в лимит страниц за проход — поднимите `bgwriter_lru_maxpages` |
| `checkpoint_sync_time` велик | fsync-шторм; настраивайте `checkpoint_flush_after` и dirty ratios ОС |

**Подводный камень:** увеличение `checkpoint_timeout` снижает частоту checkpoint и объём FPI — но напрямую увеличивает время crash recovery, потому что recovery проигрывает всё от последнего checkpoint. 30-минутный интервал на write-heavy системе может означать 10+ минут redo после падения. Это решение об RTO, а не только о производительности.

---

## Crash Recovery

```
startup:
  read pg_control -> last checkpoint location, REDO pointer, state = "in production"
                     (state != "shut down" ==> crash recovery required)
  |
  v
  REDO: replay every WAL record from the REDO pointer forward
        - for each record, read the page; if page LSN >= record LSN, SKIP (already applied)
        - if the record has an FPI, overwrite the page unconditionally
  |
  v
  reach end of valid WAL (CRC/xl_prev mismatch, or archive exhausted)
  |
  v
  UNDO: none. PostgreSQL has no undo phase -- uncommitted transactions are simply
        never visible, because their XIDs are not marked committed in pg_xact.
  |
  v
  run a checkpoint, open for connections
```

- **Отсутствие фазы undo** — прямое следствие MVCC: прерванные транзакции оставляют мёртвые кортежи, которые позже уберёт VACUUM, вместо отката во время recovery.
- **Recovery однопоточен** при применении redo (помогает prefetch: `recovery_prefetch = try`, PG15+). Пропускная способность recovery обычно составляет от 1/3 до 1/2 скорости записи, породившей этот WAL.
- **Оценивайте время recovery** как `байты WAL с последнего checkpoint ÷ измеренная скорость redo`. Скорость redo измеряйте на standby, где она наблюдаема напрямую.

> **Подводный камень:** база, которая стартует 20 минут после OOM kill, почти никогда не «повреждена» — она выполняет redo.
>
> - **Не перезапускайте её** — многократные убийства и перезапуски («она же зависла») каждый раз начинают redo с того же checkpoint и гарантируют, что он никогда не закончится.
> - **Как следить за прогрессом** — во время crash recovery подключения не принимаются, поэтому представления недоступны; следите в логе за `redo starts at`, `redo in progress` (PG15+) и `redo done`. `pg_last_wal_replay_lsn()` помогает только на hot standby.

---

## Механика архивации WAL

```ini
# postgresql.conf
wal_level = replica
archive_mode = on
archive_timeout = 60              # принудительно переключать сегмент не реже этого (нижняя граница RPO)
archive_command = 'test ! -f /archive/%f && cp %p /archive/%f'
# PG15+: archive_library = 'pgbackrest' как альтернатива через shared library (без fork на каждый сегмент)
```

| Подстановка | Раскрывается в |
|---|---|
| `%p` | Путь к архивируемому WAL-файлу относительно data directory |
| `%f` | Имя WAL-файла без пути |

**Контракт:** `archive_command` должен возвращать exit 0, **только если** сегмент надёжно сохранён. При ненулевом коде PostgreSQL бесконечно повторяет *тот же* сегмент и больше ничего не архивирует.

```
archive_command fails (bad credentials / S3 outage / full archive disk)
        |
        v
  pg_wal/archive_status/<seg>.ready files accumulate
        |
        v
  WAL segments are NOT recycled or removed, regardless of max_wal_size
        |              (max_wal_size is a SOFT target, not a hard cap)
        v
  pg_wal grows without bound
        |
        v
  PANIC: could not write to file "pg_wal/xlogtemp.NNN": No space left on device
        |
        v
  *** DATABASE SHUTS DOWN ***
```

```sql
-- Запрос мониторинга, обязательный для любой инсталляции PostgreSQL:
SELECT archived_count, failed_count, last_archived_wal, last_archived_time,
       last_failed_wal, last_failed_time,
       now() - last_archived_time AS since_last_success
FROM pg_stat_archiver;

-- Глубина очереди напрямую:
SELECT count(*) AS ready_segments
FROM pg_ls_dir('pg_wal/archive_status') f WHERE f LIKE '%.ready';

-- Общий размер pg_wal:
SELECT pg_size_pretty(sum(size)) FROM pg_ls_waldir();
```

| Алерт | Порог | Почему |
|---|---|---|
| Растёт `failed_count` | любой прирост за 5 мин | Архивация сломана *прямо сейчас* |
| `now() - last_archived_time` | > 5 × `archive_timeout` | RPO молча деградирует |
| Число `.ready`-файлов | > 50 | Копится очередь, начался обратный отсчёт до заполнения диска |
| Размер `pg_wal` | > 70% его файловой системы | Жёсткий отказ неминуем |

**Экстренные действия, когда pg_wal заполняется:** никогда не удаляйте файлы из `pg_wal` через `rm` — это уничтожает кластер. Вместо этого:
1. Почините или временно нейтрализуйте приёмник архива.
2. Если архив потерян безвозвратно, `ALTER SYSTEM SET archive_command = '/bin/true'; SELECT pg_reload_conf();` — это *отказ от непрерывности PITR*, требующий немедленного нового base backup, зато база будет спасена.
3. Проверьте также брошенные replication slots (`pg_replication_slots.active = false`) — они вызывают идентичный симптом; см. таблицу различий в `postgresql-troubleshooting-playbook.deep-dive.md`.

**Подводный камень:** `archive_command = 'cp %p /archive/%f'` без защиты `test ! -f` спокойно перезапишет уже заархивированный сегмент. После расхождения timeline это может незаметно повредить архив, и повреждение обнаружится только при восстановлении — в самый дорогой из возможных моментов.

---

## Разобранный пример: периодические всплески задержки из-за I/O checkpoint'ов

**Симптом:** у платёжного API на PostgreSQL 15 p99 задержки подскакивает с 18 мс до 1,400 мс. Всплески **регулярные, примерно каждые 4 минуты**, видны и в метриках приложения, и в средних временах `pg_stat_statements`. CPU ровный, 35%. Первая гипотеза DBA — «медленный запрос» — отвергнута: замедляются одновременно *все* запросы.

### Шаг 1 — сопоставить с checkpoint'ами

```bash
grep -E 'checkpoint (starting|complete)' /var/log/postgresql/postgresql-15-main.log | tail -4
```

```
2026-05-08 11:02:14 UTC LOG:  checkpoint starting: wal
2026-05-08 11:03:51 UTC LOG:  checkpoint complete: wrote 184203 buffers (70.3%);
    0 WAL file(s) added, 0 removed, 61 recycled; write=84.112 s, sync=12.904 s,
    total=97.388 s; sync files=218, longest=4.771 s, average=0.059 s;
    distance=998412 kB, estimate=1021744 kB
2026-05-08 11:06:09 UTC LOG:  checkpoint starting: wal
2026-05-08 11:07:48 UTC LOG:  checkpoint complete: wrote 191044 buffers (72.9%); ...
```

Сразу бросаются в глаза три факта:
- **`checkpoint starting: wal`** — запущен по `max_wal_size`, а не по таймауту.
- **Каждые ~4 минуты** при `checkpoint_timeout` 5 минут — то есть давление WAL побеждает почти всегда.
- **`sync=12.904 s`, `longest=4.771 s`** — один fsync занял 4.8 с. Это и есть всплеск задержки.

### Шаг 2 — прочитать счётчики

```sql
SELECT checkpoints_timed, checkpoints_req,
       checkpoint_write_time/1000 AS write_s, checkpoint_sync_time/1000 AS sync_s,
       buffers_checkpoint, buffers_clean, buffers_backend, buffers_backend_fsync,
       maxwritten_clean, stats_reset
FROM pg_stat_bgwriter;
```

```
 checkpoints_timed | checkpoints_req | write_s  | sync_s  | buffers_checkpoint | buffers_clean | buffers_backend | buffers_backend_fsync | maxwritten_clean
-------------------+-----------------+----------+---------+--------------------+---------------+-----------------+-----------------------+------------------
                41 |            2884 | 242891.4 | 37204.9 |         528_410_033 |    11_204_881 |     182_994_120 |                  1047 |           88_412
```

| Наблюдение | Как читать |
|---|---|
| `checkpoints_req` 2884 против `checkpoints_timed` 41 | **98.6% checkpoint'ов вызваны объёмом WAL.** `max_wal_size` катастрофически мал |
| `buffers_backend` 183 M против `buffers_clean` 11 M | Backend'ы пишут свои буферы в 16 раз чаще, чем это делает bgwriter, — при текущих настройках bgwriter бесполезен |
| `buffers_backend_fsync` = 1047 | Очередь запросов fsync переполнялась 1047 раз. Патология |
| `maxwritten_clean` = 88 K | bgwriter постоянно упирался в лимит 100 страниц за проход |

### Шаг 3 — текущая конфигурация

```sql
SELECT name, setting, unit FROM pg_settings
WHERE name IN ('max_wal_size','min_wal_size','checkpoint_timeout',
               'checkpoint_completion_target','shared_buffers','bgwriter_delay',
               'bgwriter_lru_maxpages','bgwriter_lru_multiplier','wal_compression',
               'checkpoint_flush_after','wal_buffers');
```

```
          name                | setting | unit
------------------------------+---------+------
 bgwriter_delay               | 200     | ms
 bgwriter_lru_maxpages        | 100     |
 bgwriter_lru_multiplier      | 2       |
 checkpoint_completion_target | 0.9     |
 checkpoint_flush_after       | 32      | 8kB
 checkpoint_timeout           | 300     | s
 max_wal_size                 | 1024    | MB     <-- default, never tuned
 min_wal_size                 | 80      | MB
 shared_buffers               | 32768   | 8kB    <-- 256 MB on a 64 GB machine
 wal_buffers                  | 2048    | 8kB
 wal_compression              | off     |
```

**Гипотеза ПОДТВЕРЖДЕНА:** `max_wal_size = 1 GB` на нагрузке, генерирующей ~250 МБ WAL в минуту, принуждает к checkpoint каждые ~4 минуты. Каждый принудительный checkpoint (а) вываливает 70% shared buffers в sync-шторме и (б) заставляет каждое последующее изменение страницы порождать full-page image, что раздувает объём WAL, а это приближает следующий checkpoint — самоусиливающаяся петля.

### Шаг 4 — изменения

```sql
-- Давление checkpoint'ов: бюджет ~30 минут WAL между checkpoint'ами.
ALTER SYSTEM SET max_wal_size = '32GB';
ALTER SYSTEM SET min_wal_size = '4GB';          -- сохранять переиспользуемые сегменты, избегать постоянных create/unlink
ALTER SYSTEM SET checkpoint_timeout = '15min';
ALTER SYSTEM SET checkpoint_completion_target = 0.9;
ALTER SYSTEM SET checkpoint_flush_after = '256kB';   -- подсказать ОС сбрасывать на диск постепенно

-- Сократить объём FPI, который теперь доминирует в WAL.
ALTER SYSTEM SET wal_compression = 'lz4';
ALTER SYSTEM SET wal_buffers = '64MB';

-- Заставить bgwriter реально делать свою работу.
ALTER SYSTEM SET bgwriter_delay = '50ms';
ALTER SYSTEM SET bgwriter_lru_maxpages = 1000;
ALTER SYSTEM SET bgwriter_lru_multiplier = 4.0;

-- Buffer cache был абсурдно мал для 64 ГБ RAM (требует рестарта).
ALTER SYSTEM SET shared_buffers = '16GB';
```

```bash
# Сторона ОС: не давать ядру копить огромный хвост грязных страниц, который обрушивается одним fsync.
sysctl -w vm.dirty_background_bytes=67108864   # 64 MB
sysctl -w vm.dirty_bytes=268435456             # 256 MB
# сохранить в /etc/sysctl.d/30-postgresql.conf

# изменение shared_buffers требует рестарта:
systemctl restart postgresql@15-main
```

```sql
SELECT pg_stat_reset_shared('bgwriter');   -- обнулить счётчики как точку отсчёта после изменения
```

### Шаг 5 — результат через 24 часа

| Метрика | До | После |
|---|---|---|
| Интервал checkpoint | ~4 мин (по объёму WAL) | 15 мин (по таймеру) |
| `checkpoints_req` / всего | 98.6% | 1.2% |
| `checkpoint_sync_time` на checkpoint | 12.9 с (самый долгий fsync 4.77 с) | 1.4 с (самый долгий 0.21 с) |
| Отношение `buffers_backend` / `buffers_clean` | 16.3 | 0.08 |
| `buffers_backend_fsync` | 1047 | 0 |
| Генерация WAL в час | 14.8 ГБ | 5.1 ГБ (`lz4` на FPI + в 4 раза меньше checkpoint'ов) |
| p99 задержки API | всплески 1,400 мс каждые 4 мин | 31 мс, периодических всплесков нет |
| Оценка времени crash recovery | ~40 с | ~5 мин (**принятый компромисс**) |

> **Ключевая мысль:** решающим исправлением был `max_wal_size`, а не `checkpoint_completion_target`. Растягивание checkpoint на 90% четырёхминутного интервала не поможет, если сам интервал принудительно равен 4 минутам из-за давления WAL: `completion_target` лишь формирует I/O *внутри* интервала, тогда как `max_wal_size` определяет, как часто интервал вообще наступает, и именно он управляет объёмом full-page writes.

**Подводный камень:** 15-минутный интервал checkpoint обменял проблему задержки на более долгое время восстановления. Этот компромисс нужно явно сопоставить с RTO сервиса и проверить — измерьте реальную длительность redo, уронив staging-реплику под нагрузкой, а не оценивайте на глаз. О том, как тот же объём WAL влияет на время restore, см. `pitr-and-backup-tooling.deep-dive.md`.

---

## Перекрёстные ссылки

- `pitr-and-backup-tooling.deep-dive.md` — для чего на самом деле *нужен* заархивированный WAL, и recovery targets.
- `postgresql-replication-and-failover.deep-dive.md` — walsender/walreceiver, слоты и синтаксис `synchronous_standby_names`.
- `mvcc-and-vacuum-internals.deep-dive.md` — freezing при VACUUM как источник объёма WAL.
- `postgresql-performance-tuning.deep-dive.md` — выбор размера `shared_buffers` и его взаимодействие с checkpoint'ами.
- `../../12-databases-storage/deep-dives/backup-restore-strategies.deep-dive.md` — общая рамка RPO/RTO, которую реализуют настройки checkpoint и архивации.
