# Deep Dive: PITR и инструменты бэкапа PostgreSQL

Точный механизм point-in-time recovery, все варианты recovery target, связанное с timeline последствие, ломающее последующие бэкапы, и сравнение инструментов pgBackRest, Barman и WAL-G.

Общий стратегический слой — определение RPO/RTO, crash- и application-consistent снапшоты, жизненный цикл ключей шифрования, cross-region DR — разобран в `../../12-databases-storage/deep-dives/backup-restore-strategies.deep-dive.md`. **Этот файл его не повторяет**; он охватывает то, что специфично для PostgreSQL.

> **Ключевая мысль:** PITR — это не функция бэкапа, а функция *replay*. Base backup лишь даёт начальные образы страниц для redo. Вся корректность PITR сводится к тому, не разорвана ли цепочка WAL от этого base backup до целевого LSN.

---

## Механизм PITR

```
  t0                    t1                    t2            t3
  |                     |                     |             |
  [BASE BACKUP]=========|=====================|=============|
      |                 |                     |             |
      | WAL archive: 000000010000000000000012 ... 0000000100000000000000FF
      |   continuous, segment by segment, to object storage
      |                 |                     |             |
      |              [bad DELETE              |          [disaster
      |               at 02:14:33]            |           noticed]
      v                 v                     v             v
RESTORE: 1. copy base backup to an empty data dir
         2. write recovery settings + recovery.signal
         3. start postgres -> it replays WAL from the backup's start LSN
         4. STOP at recovery_target_time = '02:14:32'
         5. recovery_target_action decides: pause / promote / shutdown
```

**Три обязательных компонента:**

| Компонент | Чем обеспечивается | Последствие отказа |
|---|---|---|
| Консистентный **base backup** | `pg_basebackup`, pgBackRest, Barman, WAL-G или согласованный снапшот тома | Не с чего начинать |
| **Непрерывный архив WAL**, начиная с момента до старта бэкапа | `archive_command` / `archive_library` | Recovery не может достичь консистентности или останавливается, не дойдя до цели |
| **Recovery target** | `recovery_target_*` в `postgresql.conf` (PG12+) | Recovery идёт до конца доступного WAL |

**Минимальный RPO** ограничен `archive_timeout` — интервалом принудительного переключения сегмента. Иначе 16-мегабайтный сегмент WAL на базе с малым трафиком мог бы часами оставаться незаархивированным.

```ini
archive_mode = on
archive_timeout = 60          # нижняя граница RPO: не более 60 с незаархивированного WAL
wal_level = replica
```

**Подводный камень:** `archive_timeout = 60` на базе с малым объёмом записи даёт 1 440 почти пустых 16-мегабайтных сегментов в день = 23 ГБ архива в день на несколько МБ реальных изменений. Сжатие в инструменте бэкапа с этим справляется (пустой сегмент сжимается до нескольких КБ), а наивный `archive_command` на базе `cp` в EBS/S3 — нет. Выбирайте инструмент архивации до выбора `archive_timeout`.

---

## Варианты recovery target

Все они задаются в `postgresql.conf` (PG12+; в `recovery.conf` для PG ≤ 11) вместе с файлом `recovery.signal`.

| Параметр | Значение | Семантика |
|---|---|---|
| `recovery_target_time` | `'2026-06-14 02:14:32+08'` | Остановиться на первом commit **после** этой метки времени (исключающее поведение управляется `_inclusive`). Используются метки времени commit-записей |
| `recovery_target_xid` | `'918204771'` | Остановиться по достижении commit-записи транзакции с этим ID |
| `recovery_target_lsn` | `'0/7A41C880'` | Остановиться ровно на этой позиции WAL. Самый точный вариант |
| `recovery_target_name` | `'pre-migration-v42'` | Остановиться на именованной точке восстановления, созданной через `SELECT pg_create_restore_point('pre-migration-v42')` |
| `recovery_target` | `'immediate'` | Остановиться, как только достигнуто **консистентное** состояние, — то есть в конце base backup. Самое быстрое восстановление из возможных |
| `recovery_target_inclusive` | `on` (по умолчанию) / `off` | `on` = включить транзакцию, находящуюся *на* цели; `off` = остановиться прямо перед ней |
| `recovery_target_timeline` | `'latest'` (по умолчанию PG12+) / `'current'` / число | По какой ветке timeline идти через архив |
| `recovery_target_action` | `'pause'` (по умолчанию) / `'promote'` / `'shutdown'` | Что делать по достижении цели |

```ini
restore_command = 'pgbackrest --stanza=main archive-get %f "%p"'
recovery_target_time = '2026-06-14 02:14:32+08'
recovery_target_inclusive = off
recovery_target_action = 'pause'
recovery_target_timeline = 'current'
```

**Можно задать только один `recovery_target_*`.** Если задать два, получите `ERROR: multiple recovery targets specified`.

**Таблица выбора `recovery_target_action`:**

| Значение | Конечное состояние | Когда использовать |
|---|---|---|
| `pause` | Recovery останавливается, сервер остаётся в режиме recovery **только на чтение**. Продолжить — `pg_wal_replay_resume()`, завершить — `pg_promote()` | **По умолчанию и правильный выбор при восстановлении после инцидента** — проверьте данные, прежде чем фиксировать ветку |
| `promote` | Сразу создаётся новый timeline, сервер открывается на чтение и запись | Автоматизированные восстановления, где цель заведомо корректна |
| `shutdown` | Сервер корректно останавливается, оставляя data dir на целевой точке | Хотите изучить файлы или передать их другому инструменту |

```sql
-- После 'pause' проверьте, затем принимайте решение:
SELECT pg_is_in_recovery(), pg_last_wal_replay_lsn(), pg_last_xact_replay_timestamp();
SELECT count(*) FROM orders WHERE created_at::date = '2026-06-14';

SELECT pg_wal_replay_resume();   -- продолжить до следующей цели / конца WAL
SELECT pg_promote(wait => true); -- зафиксировать: открыть на чтение и запись на новом timeline
```

> **Подводный камень:** `recovery_target_time` сравнивается с **метками времени commit-записей**, которые берутся из часов сервера в момент commit с учётом обработки часовых поясов сервера.
>
> - **Ловушка** — цель без явного смещения интерпретируется в настройке `timezone` *восстанавливающегося* сервера, которая может отличаться от настройки исходного primary.
> - **Правило** — всегда указывайте смещение явно (`'2026-06-14 02:14:32+08'`).
> - **Почему** — ошибка в 8 часов здесь восстанавливает совершенно не ту точку и выглядит как успешный restore.

---

## `pg_basebackup`

Встроенный инструмент физического бэкапа. Достаточен для развёртывания реплик и маленьких кластеров; недостаточен как production-система бэкапа (нет retention и каталога, нет параллельного бэкапа и восстановления; инкрементальность только с PG17, сборка через `pg_combinebackup`; верификация ограничена манифестом через `pg_verifybackup`).

```bash
pg_basebackup \
  --host=db-primary --port=5432 --username=replicator \
  --pgdata=/restore/base \
  --format=tar --gzip --compress=9 \
  --wal-method=stream \
  --checkpoint=fast \
  --slot=backup_slot \
  --progress --verbose \
  --max-rate=100M
```

| Опция | Эффект |
|---|---|
| `-F p` (plain) / `-F t` (tar) | Plain можно сразу запускать; tar удобно архивировать и сжимать |
| `-X stream` (по умолчанию) | Открывает **второе соединение** для параллельного стриминга WAL — гарантирует, что весь нужный WAL будет включён. Требует свободного слота `max_wal_senders` |
| `-X fetch` | Собирает WAL в конце. Падает, если сегменты были переиспользованы за время долгого бэкапа |
| `-X none` | Без WAL. Допустимо только при наличии отдельного архива |
| `-c fast` | Выполняет немедленный checkpoint вместо ожидания растянутого — бэкап стартует сразу ценой всплеска I/O |
| `-S <slot>` | Использует replication slot, чтобы primary не мог переиспользовать нужный WAL во время бэкапа |
| `-R` | Записывает `standby.signal` + `primary_conninfo` — превращает результат сразу в реплику |
| `--max-rate` | Троттлинг для защиты I/O primary |
| `-Z 9` / `--compress=zstd:3` (PG15+) | Сжатие; PG15+ поддерживает сжатие на стороне сервера через `--compress=server-zstd` |
| `--manifest-checksums` (PG13+) | Алгоритм контрольных сумм в backup manifest, который проверяет `pg_verifybackup` |
| `--incremental=<manifest>` (PG17+) | Инкрементальный бэкап, позже объединяется через `pg_combinebackup` |

**Подводный камень:** `pg_basebackup -X none` при *тоже* сломанном архиве даёт бэкап, который молча не может достичь консистентности. Сбой проявится только при восстановлении как `FATAL: could not locate required checkpoint record / WAL ends before end of online backup`. Всегда используйте `-X stream` со слотом, если вы не *проверили* архив независимо.

---

## Процедура восстановления по шагам

```bash
# 0. СТОП. Убедитесь, что восстанавливаете на нужный хост и в нужный каталог данных.
#    PITR-восстановление УНИЧТОЖАЕТ целевой каталог данных.
systemctl stop postgresql@17-main

# 1. Сохраните текущий data dir вместо удаления (его WAL может понадобиться).
mv /var/lib/postgresql/17/main /var/lib/postgresql/17/main.broken.$(date +%s)
install -d -o postgres -g postgres -m 0700 /var/lib/postgresql/17/main

# 2. Восстановите base backup.
pgbackrest --stanza=main --delta \
  --type=time --target="2026-06-14 02:14:32+08" \
  --target-action=pause \
  --pg1-path=/var/lib/postgresql/17/main \
  restore
#   (pgBackRest сам записывает настройки recovery + recovery.signal.)

# 2b. Ручной эквивалент, если восстанавливается tarball от pg_basebackup:
tar -xzf /backups/base.tar.gz -C /var/lib/postgresql/17/main
tar -xzf /backups/pg_wal.tar.gz -C /var/lib/postgresql/17/main/pg_wal
```

```ini
# 3. Настройки recovery в postgresql.conf (если делаете вручную)
restore_command = 'cp /archive/%f %p'
recovery_target_time = '2026-06-14 02:14:32+08'
recovery_target_inclusive = off
recovery_target_action = 'pause'
recovery_target_timeline = 'current'

# Не дайте восстановленному инстансу сделать при старте что-то опасное:
archive_mode = off            # НЕ архивировать в production-архив
port = 5433                   # НЕ занимать production-порт
listen_addresses = 'localhost'
```

```bash
# 4. Файл-триггер, переводящий сервер в archive recovery (PG12+).
touch /var/lib/postgresql/17/main/recovery.signal
chown postgres:postgres /var/lib/postgresql/17/main/recovery.signal

# 5. Запустите и наблюдайте.
systemctl start postgresql@17-main
tail -f /var/log/postgresql/postgresql-17-main.log
```

```
LOG:  starting point-in-time recovery to 2026-06-14 02:14:32+08
LOG:  restored log file "00000002000000120000004A" from archive
LOG:  redo starts at 12/4A000028
LOG:  consistent recovery state reached at 12/4A0120B8
LOG:  restored log file "00000002000000120000004B" from archive
...
LOG:  recovery stopping before commit of transaction 918204772, time 2026-06-14 02:14:33.112+08
LOG:  pausing at the end of recovery
HINT: Execute pg_wal_replay_resume() to promote.
```

```sql
-- 6. Проверьте ДО promote.
SELECT pg_is_in_recovery();                       -- t
SELECT pg_last_xact_replay_timestamp();           -- 2026-06-14 02:14:32.887+08
SELECT count(*) FROM orders WHERE created_at >= '2026-06-14';
SELECT count(*) FROM customers;                   -- сравните с известными значениями до инцидента
```

```sql
-- 7. Зафиксируйте эту точку восстановления.
SELECT pg_promote(wait => true, wait_seconds => 300);
SELECT pg_is_in_recovery();                       -- f
```

```bash
# 8. Гигиена после promote -- вся обязательна.
psql -c "ANALYZE;"                                 # статистика относится ко времени бэкапа
psql -c "SELECT pg_create_restore_point('post-pitr-20260614');"
# Включайте архивацию ТОЛЬКО после снятия нового base backup на новом timeline.
```

**Подводный камень:** если оставить `archive_mode = on` во время PITR-восстановления, восстанавливающийся инстанс в момент promote начнёт архивировать свой WAL в **production-архив** на новом timeline. Если исходный primary всё ещё работает и архивирует в ту же stanza, оба пишут в одно место. Архив становится неоднозначным, и следующее восстановление может выбрать не ту ветку. Отключайте архивацию на время восстановления; включайте обратно осознанно.

---

## Timeline после PITR

Каждый promote из recovery создаёт новый timeline и записывает файл `.history` и в `pg_wal`, и в архив.

```
  timeline 1 ----A----B----C----D----E----F  (original primary continued to F)
                      \
                       \ PITR recovered to B, promoted
                        +---B'---G---H       timeline 2
                             \
                              \ second PITR from timeline 2, recovered to B', promoted
                               +---I---J     timeline 3
```

```
$ cat /archive/00000003.history
1	12/4A0120B8	before 2026-06-14 02:14:32.887+08
2	12/5B881040	no recovery target specified
```

Каждая строка: `<родительский timeline> <LSN точки ветвления> <причина>`.

| Последствие | Подробности |
|---|---|
| **Имена файлов WAL кодируют timeline** | `00000002000000120000004A` — сегменты разных timeline никогда не конфликтуют |
| **`recovery_target_timeline = 'latest'` — значение по умолчанию с PG12** | Новое восстановление пойдёт по *самой новой* ветке, какую найдёт, а после PITR это восстановленная ветка, а **не** исходная production-линия |
| **Ваша существующая цепочка бэкапов теперь на неправильной ветке** | Base backup, снятый на timeline 1, плюс WAL с timeline 3 нельзя проиграть дальше точки ветвления, если `recovery_target_timeline` явно не задаёт путь |
| **После promote обязателен новый base backup** | Это не необязательная гигиена — без него первая точка восстановления на новом timeline — это точка ветвления, и нет базы для инкрементов |
| **Файлы `.history` должны быть в архиве** | Без них recovery не может найти путь по веткам и сообщает `requested timeline N is not a child of this server's history` |

**Правило в виде процедуры:**

```
PITR promote
  -> immediately: pgbackrest --stanza=main --type=full backup
  -> then: re-enable archive_mode
  -> then: rebuild every standby (they are on the old timeline;
           pg_rewind only works if the new primary is ahead, which after a
           PITR *backwards* it is not -- full rebuild is usually required)
  -> then: update retention so the old timeline's archive is kept at least
           as long as any backup that depends on it
```

**Подводный камень:** команды проводят успешный PITR, проверяют данные, делают promote, празднуют — и через неделю обнаруживают, что с тех пор не прошёл ни один бэкап, потому что stanza инструмента бэкапа всё ещё ожидает timeline 1, а кластер на timeline 2. pgBackRest падает громко; самописный скрипт часто — нет. Проверьте первый бэкап после PITR явно, не предполагайте, что cron-задача с ним справилась.

---

## Сравнение инструментов

| Возможность | `pg_basebackup` | **pgBackRest** | **Barman** | **WAL-G** |
|---|---|---|---|---|
| Язык / развёртывание | Встроенный бинарник | C, один бинарник + конфиг | Python, обычно выделенный backup-хост | Go, один бинарник |
| Full backup | Да | Да | Да | Да |
| **Differential** (относительно последнего full) | Нет | **Да** | Через hard-link'и rsync | Нет |
| **Incremental** (относительно последнего любого) | Только PG17+ | **Да** (на уровне блоков с 2.x) | Да (rsync/на уровне файлов) | **Да** (на уровне страниц, по LSN) |
| **Параллельный бэкап** | Нет | **Да** (`--process-max`) | Ограниченно (`parallel_jobs`) | **Да** (`WALG_UPLOAD_CONCURRENCY`) |
| **Параллельное восстановление** | Нет | **Да** | Частично | **Да** |
| Типы репозиториев | Локальная файловая система | **Posix, S3, Azure, GCS, SFTP** (+ multi-repo) | Локальный/NFS, S3 через hooks, cloud-скрипты | **S3, GCS, Azure, Swift, файловая система, SSH** |
| **Несколько репозиториев** (например, локальный + S3) | Нет | **Да, нативно, до 4** | Через собственные скрипты | Один на запуск |
| **Шифрование** | Нет (оборачивать снаружи) | **Нативный AES-256-CBC** или S3 SSE | Средствами файловой системы/S3 | **Нативно libsodium / OpenPGP** или SSE |
| Сжатие | gzip, lz4, zstd (PG15+) | gz, **lz4, zst, bz2** | gzip/custom | **lz4 (по умолчанию), brotli, zstd** |
| **Верификация бэкапа / контрольные суммы** | Манифест PG13+ (`pg_verifybackup`); контрольные суммы страниц во время бэкапа | **Да** (`verify`, SHA1 на файл, контрольные суммы страниц во время бэкапа) | `barman check`, `barman verify-backup` | `wal-verify` (целостность WAL + timeline) |
| **Delta restore** (только изменённые файлы) | Нет | **Да** (`--delta`) | Частично | Нет |
| Retention по количеству / времени | Нет | **Да** (`repo-retention-full`, `-diff`, `-archive`) | **Да** (`retention_policy`) | **Да** (`delete retain`, `delete before`) |
| Бэкап с выносом нагрузки на standby | Вручную | **Да** (`backup-standby`) | Да | Да |
| Отправка WAL в архив | n/a | `archive-push` (async, параллельно) | `barman-wal-archive` | `wal-push` |
| Каталог / метаданные бэкапов | Нет | Внутренний manifest | **Богатый каталог**, `barman list-backup` | `backup-list` |
| Лучше всего подходит | Развёртывание реплик, dev | **Большие кластеры, жёсткие RPO/RTO, multi-repo DR** | **Парк из многих кластеров с центральным backup-хостом** | **Cloud-native, Kubernetes, только object storage** |

```bash
# pgBackRest: типичная production-конфигурация
# /etc/pgbackrest/pgbackrest.conf
# [global]
# repo1-path=/var/lib/pgbackrest
# repo1-retention-full=2
# repo2-type=s3
# repo2-s3-bucket=db-backups-apac
# repo2-s3-region=ap-southeast-1
# repo2-retention-full=14
# repo2-cipher-type=aes-256-cbc
# process-max=8
# compress-type=zst
# start-fast=y
# [main]
# pg1-path=/var/lib/postgresql/17/main

pgbackrest --stanza=main --log-level-console=info check
pgbackrest --stanza=main --type=full backup
pgbackrest --stanza=main --type=diff backup
pgbackrest --stanza=main info
pgbackrest --stanza=main --set=20260614-020000F verify
```

```bash
# WAL-G: типичная cloud-native конфигурация (через переменные окружения)
export WALG_S3_PREFIX=s3://db-backups/cluster-main
export WALG_COMPRESSION_METHOD=zstd
export WALG_LIBSODIUM_KEY_PATH=/etc/walg/key
export WALG_UPLOAD_CONCURRENCY=8
wal-g backup-push /var/lib/postgresql/17/main
wal-g backup-list --detail
wal-g backup-fetch /var/lib/postgresql/17/main LATEST
wal-g wal-verify integrity timeline
wal-g delete retain FULL 7 --confirm
```

**Подводный камень:** все три инструмента спокойно отчитаются об успешном бэкапе базы, у которой падает `archive_command`, потому что бэкап и архивация — раздельные пути. `pgbackrest check` — команда, проверяющая оба конца (она отправляет тестовый сегмент WAL и читает его обратно), — запускайте её по расписанию, а не только при настройке.

---

## Верификация бэкапов и тестирование восстановления

| Уровень | Что доказывает | Команда |
|---|---|---|
| **Exit code backup-задачи** | Файл был записан. Не более того | Статус cron/CI |
| **Проверка контрольных сумм по manifest** | Сохранённые байты совпадают с прочитанными с primary | `pgbackrest verify`, `wal-g wal-verify` |
| **Непрерывность цепочки WAL** | Нет разрыва между start LSN бэкапа и текущим моментом | `wal-g wal-verify integrity`, `barman check` |
| **Восстановление на временный инстанс** | Бэкап можно запустить | Автоматизированная restore-задача |
| **Проверка запросами после восстановления** | Данные *корректны*, а не просто присутствуют | Число строк, контрольные суммы, smoke-тесты приложения |

```bash
#!/usr/bin/env bash
# Еженедельный автоматический тест восстановления. Запускать в CI; падать громко.
set -euo pipefail
TARGET=/restore/verify-$(date +%Y%m%d)
install -d -o postgres -m 0700 "$TARGET"

pgbackrest --stanza=main --pg1-path="$TARGET" --type=immediate \
           --target-action=promote --delta restore

pg_ctl -D "$TARGET" -o "-p 5499 -c archive_mode=off -c listen_addresses=localhost" -w start

psql -p 5499 -At <<'SQL' | tee /tmp/verify.out
SELECT 'row_orders='      || count(*) FROM orders;
SELECT 'row_customers='   || count(*) FROM customers;
SELECT 'sum_amount='      || coalesce(sum(total_amount),0)::numeric(20,2) FROM orders;
SELECT 'max_created='     || max(created_at) FROM orders;
SELECT 'invalid_indexes=' || count(*) FROM pg_index WHERE NOT indisvalid;
SQL

pg_ctl -D "$TARGET" -w stop
rm -rf "$TARGET"
```

- ***Длительность* восстановления — сама по себе метрика** — записывайте её при каждом прогоне. Это ваш реально измеренный RTO, и он незаметно растёт вместе с базой.
- **Тестируйте путь PITR, а не только полное восстановление.** `--type=immediate` проверяет base backup; восстановление до целевого времени проверяет ещё и цепочку WAL. Чередуйте их.

**Подводный камень:** тест восстановления с `--type=immediate` всегда проверяет только base backup. Архив WAL может быть сломан месяцами, а тест этого не заметит, — при этом PITR зависит именно от архива WAL. Хотя бы один тест по расписанию должен использовать явную цель `--type=time` в недавнем прошлом.

---

## Проектирование политики retention

| Измерение retention | Параметр (pgBackRest) | Чем определяется |
|---|---|---|
| Сколько full backup хранить | `repo1-retention-full=2` | Бюджет локального диска; уровень самого быстрого восстановления |
| Differential на каждый full | `repo1-retention-diff=6` | RTO — меньше сегментов WAL для replay |
| **Retention WAL** | `repo1-retention-archive=2`, `repo1-retention-archive-type=full` | **Именно это определяет окно PITR**, а не число бэкапов |
| Долгосрочный / облачный уровень | `repo2-retention-full=14` | Compliance, горизонт восстановления после ransomware |

```
PITR window = [oldest retained full backup] .. [now]
  ... but ONLY if WAL is retained continuously across that whole span.

  repo-retention-full=2, repo-retention-archive=1
     -> you keep 2 full backups but WAL for only the most recent one
     -> the older backup can ONLY be restored with --type=immediate
     -> your actual PITR window is from the LAST full backup, not the oldest
```

> **Ключевая мысль:** `retention-full` и `retention-archive` независимы, и *меньший* из них определяет реальное окно PITR. Хранение 30 дней base backup при 2 днях WAL даёт 2-дневное окно PITR плюс 28 дней точек восстановления только «целым бэкапом». Многие команды считают, что у них первое, а на деле у них второе.

**Разобранный проект retention для OLTP-базы на 2 ТБ:**

| Уровень | Содержимое | Retention | Возможности восстановления | Что определяет стоимость |
|---|---|---|---|---|
| repo1, локальный NVMe | 2 full + 6 diff + WAL | 7 дней | PITR на любую секунду за 7 дней, самое быстрое восстановление | 6 ТБ локального диска |
| repo2, S3 Standard-IA | Еженедельный full + WAL | 35 дней | PITR на любую секунду за 35 дней | ~18 ТБ object storage |
| repo3, S3 Glacier IR (ручная синхронизация) | Ежемесячный full, **без WAL** | 7 лет | Восстановление только на месячную точку | Compliance |

**Подводный камень:** сценарии с ransomware и злонамеренным инсайдером обходят политики retention, на которые хост базы имеет право записи. Уровню S3 нужны **object lock / versioning с отдельными учётными данными**, чтобы `pgbackrest expire`, запущенный на скомпрометированном хосте, не мог удалить историю. Политика retention — не граница защиты; ею является политика неизменяемости (immutability).

---

## Разобранный пример: PITR после случайного `DELETE`

**Хронология инцидента (Asia/Manila, UTC+8):**

| Время | Событие |
|---|---|
| 02:14:33 | Скрипт очистки данных выполняет `DELETE FROM orders WHERE status = 'draft'` — но `status` этим утром был заполнен backfill'ом, и 4,1 M живых заказов теперь имеют `'draft'`. Все удалены и закоммичены |
| 02:31 | Срабатывают алерты: метрика количества заказов упала на 38% |
| 02:44 | Дежурный подтверждает удаление; приложение переводится в режим только для чтения |
| 02:52 | Принято решение о PITR. Цель: **прямо перед commit'ом DELETE** |

**Заведомо исправное состояние:** stanza `pgbackrest` `main`, full backup от 2026-06-14 00:00, WAL архивируется в S3 с `archive_timeout = 60`.

### Шаг 1 — определить точную цель

```sql
-- На всё ещё работающем (повреждённом) primary: найдите виновную транзакцию.
-- Метка времени commit доступна только при track_commit_timestamp = on.
SHOW track_commit_timestamp;   -- on
SELECT pg_xact_commit_timestamp(xmin) FROM orders LIMIT 1;
```

Здесь неприменимо (строк уже нет). Вместо этого читаем WAL напрямую:

```bash
pgbackrest --stanza=main --output=json info | jq '.[0].backup[-1].archive'
# { "start": "00000002000000120000003F", "stop": "000000020000001200000041" }

# Скачайте сегменты в районе 02:14 и декодируйте их.
for f in 000000020000001200000049 00000002000000120000004A; do
  pgbackrest --stanza=main archive-get "$f" "/tmp/$f"
done

pg_waldump /tmp/00000002000000120000004A | grep -i 'COMMIT' | head
# rmgr: Transaction len (rec/tot): 46/46, tx: 918204772, lsn: 12/4A118C40,
#   desc: COMMIT 2026-06-14 02:14:33.112861+08
# rmgr: Transaction len (rec/tot): 46/46, tx: 918204791, lsn: 12/4A118D20,
#   desc: COMMIT 2026-06-14 02:14:41.004213+08
```

**Выбранная цель: `recovery_target_xid = '918204772'` с `recovery_target_inclusive = off`.**

> Использование XID вместо метки времени устраняет всякую неоднозначность из-за часовых поясов и расхождения часов. `inclusive = off` означает «проиграть всё до commit'а этой транзакции, **не включая** его».

### Шаг 2 — восстановить на временный инстанс, а не поверх production

```bash
install -d -o postgres -g postgres -m 0700 /restore/pitr
chown -R postgres:postgres /restore

sudo -u postgres pgbackrest \
  --stanza=main \
  --pg1-path=/restore/pitr \
  --type=xid --target='918204772' --target-exclusive \
  --target-action=pause \
  --process-max=8 \
  --log-level-console=info \
  restore
```

```
P00 INFO: restore command begin 2.51
P00 INFO: repo1: restore backup set 20260614-000000F, recovery will start at 2026-06-14 00:00:04
P00 INFO: write updated /restore/pitr/postgresql.auto.conf
P00 INFO: restore size = 2.1TB, file total = 41882
P00 INFO: restore command end: completed successfully (1174.882s)
```

Проверьте, что записал pgBackRest, и обезвредьте инстанс:

```ini
# /restore/pitr/postgresql.auto.conf  (записано pgbackrest)
restore_command = 'pgbackrest --stanza=main archive-get %f "%p"'
recovery_target_xid = '918204772'
recovery_target_inclusive = 'off'
recovery_target_action = 'pause'
recovery_target_timeline = 'current'

# дописано вручную ДО первого запуска:
archive_mode = off
port = 5433
listen_addresses = 'localhost'
max_connections = 20
```

```bash
ls -l /restore/pitr/recovery.signal     # его создал pgbackrest
sudo -u postgres pg_ctl -D /restore/pitr -l /tmp/pitr.log -w start
```

```
LOG:  starting point-in-time recovery to XID 918204772
LOG:  restored log file "000000020000001200000040" from archive
LOG:  redo starts at 12/40000060
LOG:  consistent recovery state reached at 12/40014A88
...
LOG:  restored log file "00000002000000120000004A" from archive
LOG:  recovery stopping before commit of transaction 918204772, time 2026-06-14 02:14:33.112861+08
LOG:  pausing at the end of recovery
LOG:  database system is ready to accept read only connections
```

### Шаг 3 — проверить до promote

```sql
\c "port=5433 dbname=app" 
SELECT pg_is_in_recovery(), pg_last_xact_replay_timestamp();
--  t | 2026-06-14 02:14:33.098241+08

SELECT count(*) AS total,
       count(*) FILTER (WHERE status = 'draft') AS drafts,
       max(created_at) AS newest
FROM orders;
--   total    | drafts  |         newest
-- -----------+---------+------------------------
--  41882004  | 4108221 | 2026-06-14 02:14:32.98+08
```

Сравните с базовыми значениями из мониторинга до инцидента: 41 882 0xx всего, ~4,1 M черновиков. **Совпадает.**

### Шаг 4 — извлечь, а не переключаться

Полный cutover отбросил бы 5 912 легитимных заказов, записанных между 02:14:33 и 02:44 (когда приложение остановили). Более дешёвый и менее рискованный путь — извлечь удалённые строки и вставить их заново.

```bash
# С восстановленного инстанса выгрузите только ошибочно удалённые строки.
pg_dump "port=5433 dbname=app" \
  --table=public.orders --data-only --no-owner \
  --column-inserts=false --format=custom \
  --file=/restore/orders_recovered.dump

# Более точечно: COPY ровно затронутого набора.
psql "port=5433 dbname=app" -c \
  "\copy (SELECT * FROM orders WHERE status = 'draft') TO '/restore/drafts.csv' CSV"
wc -l /restore/drafts.csv    # 4108221
```

```sql
-- На production, внутри транзакции, с предохранителем.
BEGIN;
CREATE TEMP TABLE drafts_recovered (LIKE orders INCLUDING ALL);
\copy drafts_recovered FROM '/restore/drafts.csv' CSV

-- Убедитесь, что нет коллизий со строками, записанными после инцидента.
SELECT count(*) FROM drafts_recovered d JOIN orders o USING (order_id);
--  0

INSERT INTO orders SELECT * FROM drafts_recovered;
-- INSERT 0 4108221

SELECT count(*) FROM orders;    -- 41,887,916  (41,882,004 + 5,912 после инцидента)
COMMIT;

-- Sequence на production не откатывались, поэтому setval() здесь не нужен.
ANALYZE orders;
```

### Шаг 5 — закрытие

```bash
sudo -u postgres pg_ctl -D /restore/pitr -m fast -w stop
rm -rf /restore/pitr                       # вернули 2.1 ТБ
sudo -u postgres pgbackrest --stanza=main --type=full backup   # свежая точка отсчёта
```

```sql
-- Предотвратить повторение на уровне базы.
CREATE ROLE cleanup_job NOLOGIN;
REVOKE DELETE ON orders FROM app_rw;
-- Удаления теперь идут через функцию с жёстким ограничением числа строк:
CREATE OR REPLACE FUNCTION safe_delete_drafts(max_rows int DEFAULT 10000)
RETURNS int LANGUAGE plpgsql AS $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM orders WHERE status = 'draft';
  IF n > max_rows THEN
    RAISE EXCEPTION 'refusing to delete % rows (limit %)', n, max_rows;
  END IF;
  DELETE FROM orders WHERE status = 'draft';
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
```

### Фактически достигнутые RPO и RTO

| Метрика | Цель | Факт | Примечание |
|---|---|---|---|
| **RPO (потеряно данных)** | ≤ 60 с | **0 строк** | Recovery target был точным XID; ни одна закоммиченная транзакция не отброшена. 5 912 заказов после инцидента сохранены благодаря извлечению вместо cutover |
| **RTO (read-only → полноценный сервис)** | ≤ 2 ч | **1 ч 54 мин** | 02:52 решение → 04:46 проверено |
| Время восстановления по часам | — | 19 мин 35 с | 2,1 ТБ, `--process-max=8`, локальный repo1 |
| WAL replay | — | 6 мин 12 с | 2 ч 14 мин WAL, ~9,8 ГБ |
| Проверка | — | 11 мин | Число строк + smoke-тесты приложения |
| Извлечение + повторная вставка | — | 24 мин | 4,1 M строк через COPY |
| Накладные расходы на решения/координацию | — | **53 мин** | Самая крупная отдельная составляющая |

> **Ключевая мысль:** техническое восстановление заняло 26 минут из 114-минутного RTO. Основной затратой было решить, *до чего* восстанавливаться и *как*, — именно это и убирает отрепетированный runbook. Если считать «нашим RTO» только длительность `pgbackrest restore`, он занижается в 4 раза.

> **Подводный камень:** вариант «извлечь и вставить заново» (вместо «promote и cutover») был доступен только потому, что ущерб ограничивался одной таблицей и состоял *только из удалений*.
>
> | Характер инцидента | Безопасная стратегия восстановления |
> |---|---|
> | Одна таблица, только удаления | Извлечь из восстановленного инстанса и вставить заново |
> | `UPDATE` на месте, испортивший значения во многих таблицах, или каскады по foreign key | Полный cutover на восстановленный инстанс — теряются все транзакции после цели |
>
> Определите, какого типа у вас инцидент, *до* выбора стратегии восстановления.

---

## Перекрёстные ссылки

- `../../12-databases-storage/deep-dives/backup-restore-strategies.deep-dive.md` — постановка RPO/RTO, модели консистентности, жизненный цикл ключей шифрования, cross-region DR. **За стратегическим слоем — туда.**
- `wal-checkpoints-and-durability.deep-dive.md` — механика архивации WAL и режим отказа `archive_command`, незаметно ломающий PITR.
- `postgresql-replication-and-failover.deep-dive.md` — timeline, `pg_rewind` и почему standby нужно перестраивать после PITR.
- `postgresql-troubleshooting-playbook.deep-dive.md` — раздел по симптому «диск заполняется из-за сбоя архивации».
