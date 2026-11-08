
# Deep Dive: Внутреннее устройство хранилища RDS vs Aurora

> **Область охвата:** как RDS и Aurora хранят, реплицируют данные и переключаются на резерв, и
> операционные последствия этого — типы хранилища, варианты HA, отставание реплик, эндпоинты,
> Global Database, Serverless v2, биллинг I/O, бэкапы и отладка сбоев. Внутреннее устройство движка
> (MVCC, vacuum, WAL, planner) — в `24-postgresql` — см.
> [wal-checkpoints-and-durability.deep-dive.md](../../24-postgresql/deep-dives/wal-checkpoints-and-durability.deep-dive.md)
> и [postgresql-replication-and-failover.deep-dive.md](../../24-postgresql/deep-dives/postgresql-replication-and-failover.deep-dive.md).
> Теория кворума: [replication-consistency-cap-theorem.deep-dive.md](../../12-databases-storage/deep-dives/replication-consistency-cap-theorem.deep-dive.md).
> Паттерны cross-region DR: [aws-disaster-recovery-patterns.deep-dive.md](aws-disaster-recovery-patterns.deep-dive.md).
> Обзор Tier 1: [../aws.md](../aws.md) (RDS).

---

## Оглавление

- [Две архитектуры одним взглядом](#две-архитектуры-одним-взглядом)
- [Стандартное хранилище RDS: инстансы на базе EBS](#стандартное-хранилище-rds-инстансы-на-базе-ebs)
- [Варианты высокой доступности RDS](#варианты-высокой-доступности-rds)
- [Read-реплики RDS](#read-реплики-rds)
- [Архитектура хранилища Aurora](#архитектура-хранилища-aurora)
- [Кворумы записи и чтения](#кворумы-записи-и-чтения)
- [Реплики Aurora и отставание реплик](#реплики-aurora-и-отставание-реплик)
- [Эндпоинты и маршрутизация подключений](#эндпоинты-и-маршрутизация-подключений)
- [Механика failover](#механика-failover)
- [Разобранный пример: трассировка сбоя writer'а Aurora](#разобранный-пример-трассировка-сбоя-writerа-aurora)
- [Aurora Global Database](#aurora-global-database)
- [Serverless v2 и I/O-Optimized](#serverless-v2-и-io-optimized)
- [Бэкапы, PITR, клонирование и Backtrack](#бэкапы-pitr-клонирование-и-backtrack)
- [Группы параметров и лимиты подключений](#группы-параметров-и-лимиты-подключений)
- [Обновления и деплои Blue/Green](#обновления-и-деплои-bluegreen)
- [Режимы сбоев и отладка](#режимы-сбоев-и-отладка)
- [Вопросы для собеседования / повторения](#вопросы-для-собеседования--повторения)

---

## Две архитектуры одним взглядом

| | **RDS (MySQL, PostgreSQL, MariaDB, SQL Server, Oracle, Db2)** | **Aurora (совместимая с MySQL, PostgreSQL)** |
|---|---|---|
| Хранилище | Том(а) EBS, прикреплённые к инстансу | Распределённый, log-structured кластерный том |
| Копий в регионе | 1 (Single-AZ), 2 (Multi-AZ инстанс), 3 (Multi-AZ DB cluster) | **6 копий в 3 AZ**, всегда |
| Что пересекает сеть | Полные записи страниц + WAL/binlog (I/O движка) | **Только записи redo-лога** |
| Реплики | Отдельные полные копии, асинхронное воспроизведение | Разделяют тот же кластерный том |
| Макс. читателей | 15 read-реплик (MySQL, MariaDB, PostgreSQL) | 15 Aurora Replicas |
| Типичное отставание реплики | Секунды, неограничено под нагрузкой | Обычно значительно меньше 100 мс |
| Failover (типичный) | 60–120 с (Multi-AZ инстанс); меньше 35 с (Multi-AZ DB cluster) | Обычно меньше 30 с при наличии реплики |
| Рост хранилища | Выделенный размер; опциональное автомасштабирование | Автоматически, сегментами по 10 ГиБ |
| Биллинг за I/O | Включено в тип тома (gp3/io2 provisioned IOPS) | За запрос (Standard) или в комплекте (I/O-Optimized) |

> **Ключевая мысль:** RDS реплицирует **инстансы**; Aurora реплицирует **хранилище**. Почти каждое
> различие во времени failover, отставании реплик, модели стоимости и поведении при сбое вытекает из
> этого одного архитектурного решения.

**Подводный камень:** "Aurora быстрее" — это утверждение о хранилище/репликации, не о движке
запросов. Запрос, упирающийся в CPU или план выполнения на RDS PostgreSQL, одинаково медленный на
Aurora PostgreSQL.

---

## Стандартное хранилище RDS: инстансы на базе EBS

Традиционный RDS на уровне хранилища — это управляемый EC2-инстанс с томами EBS, на котором
работает бинарник движка. Каждый механизм репликации RDS построен на этой модели инстанс-плюс-том.

| Тип тома | Базовый уровень | Макс. (RDS) | Примечания |
|---|---|---|---|
| **gp2** (устаревший) | 3 IOPS/ГиБ, мин. 100; burst до 3 000 ниже 1 ТиБ | 16 000 IOPS | Burst-кредиты — см. разобранный пример |
| **gp3** | 3 000 IOPS / 125 МиБ/с ниже 400 ГиБ; **12 000 IOPS / 500 МиБ/с при ≥ 400 ГиБ** (MySQL, MariaDB, PostgreSQL; RDS полосует по томам) | Выделяйте больше выше порога 400 ГиБ | Выбор по умолчанию; IOPS отделены от размера |
| **io1 / io2** | Provisioned IOPS | io2 Block Express до 256 000 IOPS | Чувствительный к задержке OLTP |
| **Magnetic** | — | — | Устаревший, не используйте |

### Разобранный пример: исчерпание burst-кредитов gp2

```text
gp2, 100 ГиБ:
  базовый уровень = 100 × 3        = 300 IOPS
  burst           = 3 000 IOPS
  корзина кредитов   = 5 400 000 I/O-кредитов (полная при создании)
  чистый расход       = 3 000 − 300    = 2 700 кредитов/с
  время до опустошения   = 5 400 000 / 2 700 = 2 000 с ≈ 33 мин

После этого том работает на 300 IOPS -> обрыв задержки, CPU простаивает, запросы встают в очередь.
Сигнал: CloudWatch BurstBalance -> 0, DiskQueueDepth растёт, ReadLatency/WriteLatency растут.
Исправление: gp3 (базовый уровень 3 000 IOPS при любом размере) — тот же размер, обычно дешевле gp2.
```

### Автомасштабирование хранилища

| Условие триггера (все должны выполняться) | Увеличение на |
|---|---|
| Свободное место ≤ 10% от выделенного | Большее из 10 ГиБ, 10% от выделенного, или прогнозируемого роста за 7 ч |
| Условие нехватки места длится ≥ 5 мин | До `MaxAllocatedStorage` |
| Предыдущая оптимизация хранилища завершена и было < 4 изменений хранилища за 24 ч | — |

```bash
aws rds modify-db-instance --db-instance-identifier orders-pg \
  --max-allocated-storage 2000 --apply-immediately
aws rds describe-db-instances --db-instance-identifier orders-pg \
  --query 'DBInstances[0].{alloc:AllocatedStorage,max:MaxAllocatedStorage,type:StorageType,iops:Iops}'
```

**Подводный камень:** хранилище никогда не может сжаться в RDS, и доступно не более **4 изменений
хранилища за 24 часа**, каждое — только после завершения `storage-optimization` предыдущего.
Всплеск WAL от застрявшего replication slot может заполнить диск быстрее,
чем успеет автомасштабирование — инстанс переходит в `storage-full` и перестаёт
принимать записи.

---

## Варианты высокой доступности RDS

```text
Multi-AZ инстанс (один standby, нечитаемый):
  Клиент --> Primary (AZ-a) ==синхронная репликация на уровне блоков==> Standby (AZ-b, свой EBS)
                  | DNS-эндпоинт переключается на standby при failover

Multi-AZ DB cluster (только MySQL / PostgreSQL, два читаемых standby):
  Клиент --> Writer (AZ-a) --полусинхронная репликация движка--> Reader (AZ-b)
                           \-------------------------------> Reader (AZ-c)
                  commit ждёт ACK как минимум от ОДНОГО reader'а
```

| | **Single-AZ** | **Multi-AZ инстанс** | **Multi-AZ DB cluster** |
|---|---|---|---|
| Копий | 1 | 2 | 3 |
| Репликация | — | Синхронная, **на уровне хранилища** (независимо от движка) | Нативная для движка **полусинхронная** |
| Standby читаем | — | Нет | Да (reader-эндпоинт) |
| RPO при потере AZ | Последний бэкап / PITR (~5 мин) | 0 | 0 (commit подтверждён ≥ 1 reader'ом) |
| Типичный failover | Восстановление инстанса, минуты | 60–120 с | Меньше 35 с |
| Цена задержки записи | Нет | Кросс-AZ round trip на каждую запись | Кросс-AZ round trip до самого быстрого reader'а |
| Движки | Все | Все (SQL Server использует своё нативное зеркалирование/Always On) | MySQL 8.0+, PostgreSQL 13+ (проверьте поддерживаемые минорные версии) |

- **Multi-AZ инстанс** — standby невидим для вас; он существует только для того, чтобы быть
  повышенным (promoted). Бэкапы берутся со standby, так что на primary нет заморозки I/O.
- **Multi-AZ DB cluster** — использует классы инстансов с локальным NVMe для пути транзакционного
  лога; reader'ы — реальные реплики, так что отставание реплик существует (ограничено правилом
  одного ACK только для самого быстрого reader'а).
- **Принудительный failover для тестирования:**

```bash
aws rds reboot-db-instance --db-instance-identifier orders-pg --force-failover
aws rds describe-events --source-type db-instance --source-identifier orders-pg --duration 60
```

**Подводный камень:** Multi-AZ инстанс — это HA, не scale-out — standby не принимает чтения.
Команды, "добавившие Multi-AZ ради мощности чтения", всё равно нуждаются в read-репликах.

---

## Read-реплики RDS

- **Механизм** — асинхронное воспроизведение WAL primary (PostgreSQL) или binlog (MySQL/MariaDB) в
  полностью отдельный инстанс на базе EBS; каждая реплика платит за полную копию данных.
- **Отставание** — неограничено в худшем случае (всплеск записи, обслуживание реплики, долгий
  запрос, блокирующий воспроизведение).
- **Кросс-регион** — поддерживается; добавляет межрегиональную передачу данных и отставание.
- **Повышение (promotion)** — `promote-read-replica` навсегда разрывает репликацию; повышенный
  инстанс автономен. Используйте для DR или миграций, не как рутинный failover.

| Движок | Метрика отставания реплики | Частая причина отставания |
|---|---|---|
| PostgreSQL | `ReplicaLag` (с), `pg_stat_replication.replay_lag` | Конфликты запросов на реплике, недостаточный размер реплики, `max_standby_streaming_delay` |
| MySQL | `ReplicaLag` (с), `Seconds_Behind_Source` | Однопоточное применение больших транзакций; включите параллельную репликацию |

### Компромисс конфликтов реплики PostgreSQL

| Настройка на реплике | Эффект | Цена |
|---|---|---|
| `max_standby_streaming_delay = 30s` (по умолчанию) | Воспроизведение ждёт до 30 с конфликтующих запросов, затем отменяет их | Аналитические запросы отменяются: `ERROR: canceling statement due to conflict with recovery` |
| `max_standby_streaming_delay = -1` | Воспроизведение ждёт бесконечно | Неограниченное отставание |
| `hot_standby_feedback = on` | Primary сохраняет строки, всё ещё нужные реплике | Раздувание (bloat) на primary, vacuum сдерживается |

**Подводный камень:** на **primary** реплика или логический слот, переставший потреблять, хранит
WAL вечно. Следите за `TransactionLogsDiskUsage` и `OldestReplicationSlotLag`; удаляйте заброшенные
слоты (`SELECT pg_drop_replication_slot('name');`) прежде, чем они заполнят том.

---

## Архитектура хранилища Aurora

Aurora отделяет вычисление (процесс движка на управляемом RDS инстансе) от хранилища (специально
построенный распределённый том, разделяемый каждым инстансом в кластере).

```text
                      Writer-инстанс                 Reader-инстансы (до 15)
                      +---------------+              +---------------+ +--------+
                      | движок, кэш   |--redo-поток--| обновления кэша | |  ...   |
                      +-------+-------+   (reader'ам)+-------+-------+ +---+----+
                              | только записи redo-лога        | чтения страниц|
            +----------------+-------------------------------+--------------+------+
            |                    Кластерный том Aurora                               |
            |  Группа защиты 1 (10 ГиБ):  AZ-a [c1][c2]  AZ-b [c3][c4]  AZ-c [c5][c6] |
            |  Группа защиты 2 (10 ГиБ):  AZ-a [c1][c2]  AZ-b [c3][c4]  AZ-c [c5][c6] |
            |  ...                                                                       |
            |  узлы хранилища: применяют redo -> материализуют страницы, "сплетничают"   |
            |                 для заполнения пробелов, непрерывный бэкап в S3            |
            +----------------------------------------------------------------------------+
```

- **Группы защиты (protection groups)** — том разбит на сегменты по 10 ГиБ, каждый реплицирован
  6-кратно (2 на AZ).
- **Записи только redo** — движок отправляет записи лога, никогда полные страницы. Узлы хранилища
  применяют redo, строя страницы лениво в фоне и по требованию. Нет двойного буфера записи, нет
  flush'а страниц checkpoint'а со стороны движка.
- **Почему меньше сетевого I/O** — записи лога намного меньше, чем полные образы страниц плюс лог,
  которые проталкивает дизайн с зеркалированным EBS; статья Aurora (SIGMOD 2017) сообщает о сильном
  сокращении I/O на транзакцию по сравнению с зеркалированным MySQL.
- **Бэкапы** — узлы хранилища непрерывно стримят сегменты в S3; снапшоты и PITR не трогают путь I/O writer'а.
- **Размер** — растёт автоматически; долго стоявший потолок — 128 ТиБ, поднят до 256 ТиБ для более
  новых версий движка в 2025 (проверьте вашу версию). Старые версии билловались по максимуму, новые
  версии сжимают билловаемый размер при удалении данных (динамическое изменение размера).

> **Ключевая мысль:** долговечность живёт в кворуме хранилища, не в инстансе. Потеря writer'а теряет
> только транзакции, не достигшие подтверждения 4/6 — а они никогда не были отрапортованы клиенту как
> зафиксированные.

**Подводный камень:** "I/O хранилища Aurora" — это единица биллинга, не IOPS EBS. Чтения, не
попавшие в буферный кэш, и каждая запись redo считаются; холодный кэш после failover или рестарта
временно увеличивает и задержку, и счёт за I/O.

---

## Кворумы записи и чтения

| Параметр | Значение | Выдерживает |
|---|---|---|
| N (копий) | 6 (2 на AZ × 3 AZ) | — |
| **Кворум записи W** | **4 из 6** | Потерю одной целой AZ (2 копии) — записи продолжаются |
| **Кворум чтения R** | **3 из 6** | Потерю одной AZ **плюс** ещё одна копия (AZ+1) — данные всё ещё читаемы/восстанавливаемы |
| Перекрытие | W + R = 7 > 6 | Любой кворум чтения пересекается с любым кворумом записи |
| Доступность записи | W должен быть достижим | Две AZ упали -> записи останавливаются, чтения через кворум всё ещё возможны |

- **Аргумент принципа Дирихле** — `W + R > N` гарантирует, что хотя бы одна копия в любом наборе
  чтения видела последнюю кворумную запись. То же правило, что в Cassandra/DynamoDB tunable consistency.
- **Чтения в стабильном состоянии не используют кворум** — writer отслеживает, какие сегменты
  подтвердили до какого log sequence number (durable LSN тома), так что он читает страницу из
  **одного** сегмента, заведомо актуального. Кворум чтения используется при восстановлении после сбоя
  и ремонте, не на каждый запрос.
- **Быстрый ремонт** — сегмент 10 ГиБ можно реплицировать заново за секунды (статья цитирует ~10 с
  на канале 10 Гбит/с), что держит окно экспозиции "двойного сбоя" малым.

### Разобранный пример: устойчивость к сбоям

```text
Здоров:              AZ-a [✓✓]  AZ-b [✓✓]  AZ-c [✓✓]   6/6  -> записи OK (≥4), чтения OK
AZ-c потеряна:        AZ-a [✓✓]  AZ-b [✓✓]  AZ-c [  ]   4/6  -> записи OK, чтения OK
AZ-c потеряна + 1 узел: AZ-a [✓✓]  AZ-b [✓ ]  AZ-c [  ]   3/6  -> записи ОСТАНОВЛЕНЫ (<4), чтения OK (=3)
                                                          ремонт восстанавливает копии -> записи возобновляются
```

**Подводный камень:** "выдерживает потерю AZ" означает хранилище. Для вычисления всё ещё нужен
reader в выжившей AZ, чтобы повысить — кластер с одним writer'ом и без реплик должен создать новый
инстанс, что занимает минуты.

---

## Реплики Aurora и отставание реплик

- **Общий том** — reader'ы читают страницы из того же кластерного тома; нет копии данных на каждого
  reader'а.
- **Поток redo к reader'ам** — writer также отправляет redo каждому reader'у, чтобы тот мог
  обновлять или инвалидировать страницы, уже находящиеся в его буферном кэше. Отставание = время
  применения этого потока reader'ом.
- **Типичное отставание** — обычно значительно меньше 100 мс; всплески при тяжёлых всплесках записи
  или когда reader недостаточного размера относительно writer'а.
- **Read-after-write** — клиент, пишущий в writer и немедленно читающий из reader-эндпоинта, всё
  ещё может увидеть устаревшие данные. Читайте свои собственные записи из writer'а, или используйте
  функции консистентности на уровне сессии там, где движок их поддерживает (Aurora MySQL
  `aurora_replica_read_consistency` с write forwarding).

```sql
-- Aurora PostgreSQL: отставание на инстанс
SELECT server_id, session_id, replica_lag_in_msec, durable_lsn, highest_lsn_rcvd
FROM aurora_replica_status();

-- Aurora MySQL
SELECT server_id, session_id, replica_lag_in_milliseconds
FROM information_schema.replica_host_status;
```

| Метрика | Значение |
|---|---|
| `AuroraReplicaLag` | Отставание этого reader'а от writer'а (мс) |
| `AuroraReplicaLagMaximum` / `Minimum` | По всем reader'ам (на writer'е) |
| `BufferCacheHitRatio` | Падает после failover/рестарта — холодный кэш |
| `VolumeReadIOPs` / `VolumeWriteIOPs` | Билловое I/O хранилища (конфигурация Standard) |

**Подводный камень:** reader Aurora, не успевающий за нагрузкой (долгие запросы, держащие
конфликтующие блокировки, недостаточный класс), может быть **перезапущен** Aurora для
ресинхронизации. Проверьте `describe-events` на рестарты reader'ов, прежде чем винить приложение в
сброшенных read-подключениях.

---

## Эндпоинты и маршрутизация подключений

| Эндпоинт | Резолвится в | Использование |
|---|---|---|
| **Cluster (writer)** `mycluster.cluster-xxxx.region.rds.amazonaws.com` | Текущий writer | Все записи |
| **Reader** `mycluster.cluster-ro-xxxx...` | Round robin DNS по reader'ам | Масштабирование чтения |
| **Custom** | Выбранное подмножество инстансов | Изолировать аналитические reader'ы от OLTP reader'ов |
| **Instance** | Один конкретный инстанс | Только диагностика — ломается при failover |

- **TTL DNS** — cluster-эндпоинты используют TTL 5 секунд. Клиенты, кэширующие DNS дольше,
  продолжают говорить со старым writer'ом после failover. JVM: установите `networkaddress.cache.ttl`
  (security property) низко.
- **Балансировка reader-эндпоинта** — на **подключение**, не на запрос, и не осведомлена о нагрузке.
  Пул, открытый в течение одной секунды, может в основном попасть на один reader.
- **Топология-осведомлённые драйверы** — AWS Advanced JDBC Wrapper (и эквиваленты для Python/Node.js)
  читают топологию кластера из базы данных и переподключаются к новому writer'у, не дожидаясь DNS.
- **RDS Proxy** — пулит подключения, держит клиентские подключения открытыми через failover, и AWS
  документирует сокращение времени failover до ~66% для Aurora/RDS Multi-AZ. Добавляет хоп и цену на vCPU.

```bash
aws rds describe-db-cluster-endpoints --db-cluster-identifier orders \
  --query 'DBClusterEndpoints[].{type:EndpointType,ep:Endpoint,members:StaticMembers}'
aws rds create-db-cluster-endpoint --db-cluster-identifier orders \
  --db-cluster-endpoint-identifier orders-analytics --endpoint-type READER \
  --static-members orders-r3
```

**Подводный камень:** запись в reader-эндпоинт падает с
`ERROR: cannot execute INSERT in a read-only transaction` (PostgreSQL) или ошибкой MySQL 1290
(`--read-only`). После failover пул, удерживающий подключения к *старому* writer'у — теперь
reader'у — производит именно эту ошибку. Относитесь к ней как к сигналу "переподключиться", не как
к багу в коде.

---

## Механика failover

| Сценарий | Типичное время | Что происходит |
|---|---|---|
| Aurora, ≥ 1 реплика | Обычно меньше 30 с | Повышается reader с наивысшим приоритетом, cluster-эндпоинт перенаправляется |
| Aurora, без реплики | Минуты (новый инстанс создаётся на месте) | То же хранилище, новое вычисление |
| Aurora Serverless v2 с reader | Похоже на provisioned | Reader должен быть в tier 0/1 для масштабирования вместе с writer'ом |
| RDS Multi-AZ инстанс | 60–120 с | Standby повышается, DNS переключается |
| RDS Multi-AZ DB cluster | Меньше 35 с | Повышается самый актуальный reader |
| RDS read-реплика promote (вручную) | Минуты | Репликация разорвана, автономный инстанс |

### Уровни приоритета повышения (promotion tiers)

- **Tier 0–15** — 0 — наивысший приоритет. Aurora выбирает reader с наименьшим tier; при равенстве
  решает **наибольший размер инстанса**, затем произвольно.
- **Reader'ы Serverless v2 в tier 0–1** масштабируются вместе с мощностью writer'а, так что они
  готовы принять нагрузку записи; более высокие tier'ы масштабируются независимо по своей собственной нагрузке.

```bash
aws rds describe-db-clusters --db-cluster-identifier orders \
  --query 'DBClusters[0].DBClusterMembers[].{id:DBInstanceIdentifier,writer:IsClusterWriter,tier:PromotionTier}'
aws rds modify-db-instance --db-instance-identifier orders-r1 --promotion-tier 0 --apply-immediately
aws rds modify-db-instance --db-instance-identifier orders-analytics --promotion-tier 15 --apply-immediately
aws rds failover-db-cluster --db-cluster-identifier orders --target-db-instance-identifier orders-r1
```

**Подводный камень:** без явных tier'ов Aurora может повысить маленький аналитический reader до
writer'а, оставив всю нагрузку записи на недостаточном вычислении, пока кто-нибудь не откатит вручную.

---

## Разобранный пример: трассировка сбоя writer'а Aurora

**Настройка:** кластер Aurora PostgreSQL из 3 инстансов (1 writer, 2 reader'а), сервис обработки
заказов, приложение на writer-эндпоинте кластера.

| Время | Событие | Влияние на данные / клиента |
|---|---|---|
| **T+0 с** | Хост writer'а падает | Транзакции, ещё не достигшие подтверждения 4/6, теряются для движка — клиенты никогда не получили `COMMIT OK`, должны повторить. Квороум-подтверждённые транзакции долговечны в хранилище. |
| **T+~5–10 с** | Управление кластером обнаруживает сбой через health-проверки, выбирает цель по tier приоритета | Записи падают; чтения на reader'ах продолжаются |
| **T+~10–15 с** | Reader повышается — смена роли, не догонка данных (он уже читает текущее хранилище) | Под RDS Multi-AZ этот шаг ждёт подтверждения актуальности standby |
| **T+~15–25 с** | DNS writer-эндпоинта (TTL 5 с) перенаправлен | Клиенты, уважающие TTL, переподключаются; пуловые TCP-подключения к мёртвому IP падают с ошибкой и должны быть выселены |
| **T+~25–30 с** | Оставшийся reader обслуживает чтения всё это время через reader-эндпоинт | Кэш повышенного инстанса тёплый для его чтений, холодный для страниц пути записи |

> **Ключевая мысль:** переподключение connection-пула, а не скорость failover Aurora, обычно
> доминирует во времени простоя, видимом приложением. Пул с короткими таймаутами валидации или
> топология-осведомлённый драйвер видит ~15–30 с. Пул, полагающийся на таймауты TCP ОС (Linux
> `tcp_retries2` по умолчанию ≈ 15 мин для установленных подключений), может быть слеп многие минуты
> после того, как Aurora уже закончила.

### Клиентские настройки, которые важны

| Уровень | Настройка | Цель |
|---|---|---|
| JVM DNS | `networkaddress.cache.ttl` | ≤ 5 с |
| HikariCP | `maxLifetime`, `keepaliveTime`, `validationTimeout` | Lifetime ниже любого таймаута простоя LB/proxy, keepalive 30–60 с |
| PostgreSQL JDBC | `socketTimeout`, `connectTimeout` | Ограничить зависшие чтения, например 30 с / 5 с |
| libpq | `tcp_user_timeout`, `keepalives_idle` | Обнаружение мёртвых узлов за секунды |
| Драйвер | Плагин `failover` AWS Advanced JDBC Wrapper | Переподключение на основе топологии |

**Подводный камень:** повторы после failover должны быть идемпотентны. Клиент, у которого истёк
таймаут на `COMMIT`, не знает, достиг ли commit кворума — проектируйте записи с ключами идемпотентности.
См. [connection-pooling-internals.deep-dive.md](../../12-databases-storage/deep-dives/connection-pooling-internals.deep-dive.md).

---

## Aurora Global Database

```text
Основной регион (eu-west-1)                     Вторичный регион (eu-central-1)
 writer + readers                                только readers (или безглавый)
 кластерный том  ==асинхронная репликация на уровне хранилища==>  кластерный том
                   типичное отставание < 1 с, выделенная инфраструктура, без участия движка
```

| | Внутри региона (кластер) | Global Database (между регионами) |
|---|---|---|
| Механизм | 6-way кворум, синхронно | Асинхронно, на уровне хранилища |
| RPO | 0 для подтверждённых commit'ов | = отставание репликации на момент сбоя (обычно < 1 с) |
| Записи во вторичный | — | Только чтение; опциональный **write forwarding** отправляет записи в primary |
| Регионы | — | До 10 вторичных регионов |

| Операция | Когда | RPO | Примечания |
|---|---|---|---|
| **Switchover** (ранее managed planned failover) | Плановый переезд региона, учения DR | 0 — ждёт синхронизации вторичных | Primary остаётся здоровым всё время |
| **Failover** (ранее managed unplanned failover / detach-and-promote) | Основной регион повреждён | Отставание на момент сбоя | Старый primary присоединяется обратно как вторичный после восстановления |

```bash
aws rds switchover-global-cluster --global-cluster-identifier orders-global \
  --target-db-cluster-identifier arn:aws:rds:eu-central-1:111122223333:cluster:orders-fra
aws rds failover-global-cluster --global-cluster-identifier orders-global \
  --target-db-cluster-identifier arn:aws:rds:eu-central-1:111122223333:cluster:orders-fra \
  --allow-data-loss
aws cloudwatch get-metric-statistics --namespace AWS/RDS --metric-name AuroraGlobalDBReplicationLag \
  --dimensions Name=DBClusterIdentifier,Value=orders-fra --statistics Maximum \
  --start-time 2026-11-30T00:00:00Z --end-time 2026-11-30T01:00:00Z --period 60
```

- **Ограниченный RPO (Aurora PostgreSQL)** — `rds.global_db_rpo` (секунды) заставляет primary
  приостанавливать commit'ы, если ни один вторичный не в пределах этого отставания — обменивая
  доступность на жёсткий RPO.
- **Эндпоинты** — у каждого региона свой cluster-эндпоинт; writer-эндпоинт Global Database,
  следующий за primary, упрощает cutover там, где доступен. Иначе DNS cutover (Route 53) — ваш.

**Подводный камень:** не путайте два уровня репликации, заявляя RPO. Failover внутри региона —
почти нулевой RPO; failover между регионами имеет малый, но реальный ненулевой RPO, если
`rds.global_db_rpo` не блокирует commit'ы для его обеспечения.

---

## Serverless v2 и I/O-Optimized

### Serverless v2

| Аспект | Поведение |
|---|---|
| Единица | ACU ≈ 2 ГиБ памяти с пропорциональным CPU/сетью |
| Диапазон | Мин/макс на инстанс; минимум 0.5 ACU исторически, **0 ACU с авто-паузой** для поддерживаемых версий с 2024-11; макс поднят со 128 до 256 ACU в 2024 |
| Масштабирование | Мелкими шагами (0.5 ACU), за секунды, во время работы — без разрыва подключения |
| Смешанные кластеры | Provisioned и Serverless v2 инстансы могут разделять кластер |
| Лимиты scale-down | Память, удерживаемая буферным кэшем, масштабируется вниз постепенно; большое использование `shared_buffers` замедляет это |

- **Авто-пауза (0 ACU)** — возобновление занимает секунды (AWS указывает ~15 с); не подходит для
  чувствительных к задержке путей, хорошо для dev/test.
- **Размер макс. ACU** — `max_connections` происходит от **максимальной** мощности, так что низкий
  максимум ограничивает подключения.

### I/O-Optimized vs Standard (с 2023-05)

| | **Aurora Standard** | **Aurora I/O-Optimized** |
|---|---|---|
| I/O хранилища | Биллится за миллион запросов | Включено |
| Цена инстанса | Базовая | Выше (~30%) |
| Цена хранилища | Базовая | Выше (~2.25×) |
| Переключение | На I/O-Optimized раз в 30 дней; обратно на Standard в любое время | — |
| Правило большого пальца AWS | — | Стоит того, когда I/O превышает ~25% общих затрат на Aurora |

### Разобранный пример: точка безубыточности (примерные прайс-листовые цены, USD в месяц, проверьте свой регион)

```text
Кластер: 2 × provisioned инстанса, вычисление         = USD 1 500
Хранилище: 2 000 ГБ × 0.10                             = USD   200
I/O:     8 000 000 000 запросов × 0.20 / 1 000 000     = USD 1 600
Итого Standard                                         = USD 3 300   (I/O = 48% затрат)

I/O-Optimized:
Вычисление: 1 500 × 1.30                               = USD 1 950
Хранилище: 2 000 × 0.225                               = USD   450
I/O:                                                  = USD     0
Итого I/O-Optimized                                   = USD 2 400   -> экономит ~USD 900/месяц (27%)

При 1 000 000 000 запросов/месяц (I/O = USD 200, 11% затрат): Standard = 1 900 vs 2 400 -> оставаться на Standard.
```

**Подводный камень:** измеряйте `VolumeReadIOPs` + `VolumeWriteIOPs` за полный бизнес-цикл
(месячная пакетная обработка, бэкапы нижестоящих систем), прежде чем переключаться; выборка за тихую
неделю занижает I/O.

---

## Бэкапы, PITR, клонирование и Backtrack

| Функция | RDS | Aurora | Примечания |
|---|---|---|---|
| Автоматические бэкапы | Ежедневный снапшот + транзакционные логи, retention 0–35 дней (0 отключает) | Непрерывно в S3, retention 1–35 дней | Single-AZ RDS: краткая приостановка I/O во время снапшота |
| **PITR** | До любой секунды в пределах retention; `LatestRestorableTime` обычно в пределах последних ~5 мин | То же | **Всегда восстанавливает в новый инстанс/кластер** |
| Ручные снапшоты | Хранятся до удаления | То же | Копия кросс-регион/кросс-аккаунт (перешифровка целевым ключом KMS) |
| **Fast clone** | — | Copy-on-write клон тома за минуты | Страницы копируются только при изменении; идеально для prod-подобных тестовых данных |
| **Backtrack** | — | Только Aurora **MySQL**, перемотка на месте до 72 ч | Должен быть включён при создании; недоступен для PostgreSQL |
| Автоматические бэкапы кросс-регион | Поддерживается для многих движков | Используйте Global Database или копию снапшота | — |
| AWS Backup | Поддерживается | Поддерживается | Org-бэкап политики, vault lock |

```bash
aws rds restore-db-cluster-to-point-in-time \
  --source-db-cluster-identifier orders --db-cluster-identifier orders-restore-20261130 \
  --restore-to-time 2026-11-30T02:15:00Z --vpc-security-group-ids sg-0abc --db-subnet-group-name db-private
# Восстановление кластера НЕ создаёт инстансов — добавьте один:
aws rds create-db-instance --db-instance-identifier orders-restore-20261130-1 \
  --db-cluster-identifier orders-restore-20261130 --engine aurora-postgresql --db-instance-class db.r6g.large

aws rds restore-db-cluster-to-point-in-time --restore-type copy-on-write \
  --use-latest-restorable-time \
  --source-db-cluster-identifier orders --db-cluster-identifier orders-clone-test
```

**Подводный камень:** `restore-db-cluster-to-point-in-time` возвращает успех с кластером, у
которого **ноль инстансов** — ничто не может подключиться, пока вы не сделаете `create-db-instance`
в него. Восстановленные ресурсы также получают параметр/security группы по умолчанию, если не
указано иное. См. [backup-restore-strategies.deep-dive.md](../../12-databases-storage/deep-dives/backup-restore-strategies.deep-dive.md).

---

## Группы параметров и лимиты подключений

| Группа | Область | Примеры |
|---|---|---|
| **DB parameter group** | Один инстанс (RDS, или Aurora на уровне инстанса) | `shared_buffers`, `work_mem`, `max_connections` |
| **DB cluster parameter group** | Весь кластер Aurora / Multi-AZ DB cluster | `rds.logical_replication`, `binlog_format`, `timezone` |

| Тип применения параметра | Применяется | Статус |
|---|---|---|
| **Dynamic** | Немедленно (или в окно обслуживания, по запросу) | `in-sync` |
| **Static** | Только после рестарта | `pending-reboot` до рестарта |

```bash
aws rds describe-db-instances --db-instance-identifier orders-w \
  --query 'DBInstances[0].DBParameterGroups'          # ищите ParameterApplyStatus=pending-reboot
aws rds describe-db-parameters --db-parameter-group-name orders-pg16 --source user \
  --query 'Parameters[].{n:ParameterName,v:ParameterValue,apply:ApplyType}'
```

### Дефолты max_connections

| Движок | Формула по умолчанию |
|---|---|
| RDS MySQL / MariaDB | `{DBInstanceClassMemory/12582880}` |
| RDS / Aurora PostgreSQL | `LEAST({DBInstanceClassMemory/9531392},5000)` |
| Aurora MySQL | Логарифмическая формула от `DBInstanceClassMemory`, с потолками на класс |

```text
db.r6g.large, номинально 16 ГиБ. DBInstanceClassMemory несколько ниже номинала (резервировано для ОС/процессов RDS).
PostgreSQL: 17 179 869 184 / 9 531 392 ≈ 1 802  -> реальное значение чуть ниже (~1 700)
10 pod'ов приложения × HikariCP maximumPoolSize 50 = 500 подключений -> нормально
60 pod'ов  × 50                              = 3 000            -> превышает; добавьте RDS Proxy / PgBouncer или уменьшите пулы
```

**Подводный камень:** поднятие `max_connections` далеко выше дефолта не создаёт память — каждый
бэкенд PostgreSQL стоит несколько МБ плюс `work_mem` на сортировку/хэш. Падение `FreeableMemory` и
рост `SwapUsage` после увеличения размера пула — проявление этого компромисса.

---

## Обновления и деплои Blue/Green

| Изменение | Механизм | Простой |
|---|---|---|
| Минорная версия | Окно обслуживания или немедленно; `AutoMinorVersionUpgrade` | Рестарт (Multi-AZ: длительность failover) |
| Мажорная версия | `modify-db-instance --engine-version --allow-major-version-upgrade`, или Blue/Green | Десятки минут на месте |
| Класс инстанса | Modify; Multi-AZ применяется к standby сначала, затем failover | Длительность failover |
| **Blue/Green** (с 2022-11) | Staging-копия поддерживается синхронной через логическую репликацию; switchover с guardrails | Обычно меньше минуты недоступности записи |

```bash
aws rds create-blue-green-deployment --blue-green-deployment-name orders-pg17 \
  --source arn:aws:rds:eu-west-1:111122223333:cluster:orders \
  --target-engine-version 17.4 --target-db-cluster-parameter-group-name orders-pg17
aws rds describe-blue-green-deployments --query 'BlueGreenDeployments[].{n:BlueGreenDeploymentName,s:Status}'
aws rds switchover-blue-green-deployment --blue-green-deployment-identifier bgd-0abc \
  --switchover-timeout 300
```

- **Guardrails switchover** — проверяет отставание репликации, долго работающие транзакции и DDL;
  прерывает, если их нельзя выполнить в пределах `--switchover-timeout`.
- **Blue/Green на PostgreSQL** — полагается на логическую репликацию: DDL, последовательности,
  большие объекты и таблицы без первичного ключа требуют осторожности (проверяйте актуальный список
  ограничений на версию).
- **Эндпоинты** — имена меняются местами, так что приложения сохраняют свои строки подключения.

**Подводный камень:** автоматические обновления минорных версий могут приземлиться на версию движка
с изменёнными дефолтами или поведением planner'а во время окна — для Aurora это частый источник
дрейфа IaC (`engine_version` в коде vs живой). Фиксируйте версии в коде и отключайте
auto-minor там, где вам нужен контроль.

---

## Режимы сбоев и отладка

| Симптом | Вероятная причина | Проверка | Направление исправления |
|---|---|---|---|
| Записи отклоняются, инстанс `storage-full` | WAL удерживается неактивным слотом, retention binlog, временные файлы | `FreeStorageSpace`, `TransactionLogsDiskUsage`, `OldestReplicationSlotLag` | Удалить слот, увеличить хранилище, включить автомасштабирование |
| Обрыв задержки после ~30 мин нагрузки (gp2) | Burst-кредиты исчерпаны | `BurstBalance` | Переход на gp3 |
| Чтения реплики устарели на секунды/минуты | Асинхронное отставание | `ReplicaLag` / `AuroraReplicaLag` | Чтение-свои-записи из writer'а, реплика побольше, параллельное применение |
| `canceling statement due to conflict with recovery` | Конфликт реплики PostgreSQL | Логи реплики | Компромисс `max_standby_streaming_delay`, `hot_standby_feedback` |
| Приложение недоступно 5+ мин после 30-секундного failover Aurora | Устаревший пул / кэш DNS | Логи приложения на хронологию ошибок подключения vs `describe-events` | TTL, валидация пула, топология-осведомлённый драйвер, RDS Proxy |
| Ошибки `read-only transaction` после failover | Пул всё ещё подключён к понижённому writer'у | Роль инстанса через `aurora_replica_status()` | Выселить подключения на этой ошибке |
| `FATAL: remaining connection slots are reserved` | Достигнут `max_connections` | `DatabaseConnections` | Пулинг / proxy, меньшие пулы |
| Изменение параметра "не работает" | Static-параметр, `pending-reboot` | `DBParameterGroups[].ParameterApplyStatus` | Рестарт в окне |
| Скачок счёта Aurora | Всплеск I/O (полные сканы, холодный кэш, batch) | `VolumeReadIOPs`, `VolumeWriteIOPs`, топ SQL | Индекс, кэш, рассмотреть I/O-Optimized |
| PostgreSQL предупреждает о wraparound | Vacuum заблокирован долгой транзакцией или слотом | `MaximumUsedTransactionIDs` | Убить блокирующих, vacuum freeze; см. [mvcc-and-vacuum-internals.deep-dive.md](../../24-postgresql/deep-dives/mvcc-and-vacuum-internals.deep-dive.md) |
| Неожиданный рестарт ночью | Обслуживание / авто обновление минорной версии | `describe-events`, `describe-pending-maintenance-actions` | Контролируйте окна, фиксируйте версии |

```bash
aws rds describe-events --source-type db-cluster --source-identifier orders --duration 1440
aws rds describe-pending-maintenance-actions --filters Name=db-cluster-id,Values=orders
aws rds describe-db-log-files --db-instance-identifier orders-w
aws rds download-db-log-file-portion --db-instance-identifier orders-w \
  --log-file-name error/postgresql.log.2026-11-30-02 --starting-token 0 --output text | tail -100
```

```sql
-- PostgreSQL: слоты, удерживающие WAL на primary
SELECT slot_name, slot_type, active,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained
FROM pg_replication_slots ORDER BY 4 DESC;

-- Кто использует подключения
SELECT usename, application_name, state, count(*)
FROM pg_stat_activity GROUP BY 1,2,3 ORDER BY 4 DESC;
```

- **Performance Insights / Database Insights** — консоль Performance Insights в 2026 году выведена
  из эксплуатации в пользу CloudWatch Database Insights (API PI остаётся); режим Standard хранит 7
  дней истории, Advanced добавляет долгое хранение, планы выполнения и анализ по запросу. См. [aws-observability-cloudwatch-xray.deep-dive.md](aws-observability-cloudwatch-xray.deep-dive.md).
- **Enhanced Monitoring** — метрики уровня ОС (CPU по процессам, память) с гранулярностью 1–60 с;
  единственный способ увидеть представление ОС, так как вы не можете SSH-подключиться.

**Подводный камень:** метрики CloudWatch RDS — на инстанс; после failover метрики "writer"
переходят к другому идентификатору инстанса. Дашборды, завязанные на ID инстанса, показывают плоскую
линию именно тогда, когда они нужны — завязывайте writer-дашборды на кластер с измерениями `Role=WRITER`.

---

## Вопросы для собеседования / повторения

1. Объясните, почему Aurora отправляет в хранилище только записи redo-лога, и что это убирает из
   пути записи движка по сравнению с RDS на EBS.
2. Выведите, почему Aurora использует W=4, R=3, N=6. Что означает устойчивость "AZ+1", и какая
   операция останавливается первой, когда она превышена?
3. Если чтения Aurora в стабильном состоянии не используют кворум чтения, как writer узнаёт, из
   какого сегмента читать?
4. Сравните RDS Multi-AZ инстанс, Multi-AZ DB cluster и Aurora по RPO, времени failover и читаемым standby.
5. Aurora завершила failover за 25 с, но сервис был недоступен 9 минут. Перечислите клиентские
   причины и настройки, которые вы бы изменили.
6. Когда Aurora I/O-Optimized окупается? Пройдите через точку безубыточности, используя метрики CloudWatch.
7. PostgreSQL RDS primary заполняет диск без роста данных записи. Что вы проверяете первым делом?
8. Почему восстановление PITR кластера Aurora не принимает подключения немедленно?
9. Что решает, какого reader'а Aurora повышает? Как предотвратить, чтобы аналитический reader стал writer'ом?
10. Aurora Global Database: разница между switchover и failover, и как ограничить RPO на Aurora PostgreSQL.
11. Ваше приложение пишет, затем сразу читает из reader-эндпоинта и иногда видит старые данные.
    Почему, и каковы ваши варианты?
12. Каков риск `AutoMinorVersionUpgrade` на Aurora в парке, управляемом IaC?
13. Почему нельзя сжать хранилище RDS, и что это подразумевает для планирования мощностей и миграций?
14. Как деплой Blue/Green поддерживает green-окружение синхронным, и что это значит для таблиц без
    первичных ключей?
